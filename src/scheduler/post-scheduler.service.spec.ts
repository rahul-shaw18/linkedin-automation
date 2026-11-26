import { Test, TestingModule } from '@nestjs/testing';
import { PostSchedulerService } from './post-scheduler.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { LinkedInPostService } from '../linkedin/linkedin-post.service';
import { SseEventsService } from '../events/sse-events.service';
import { PostStatus, AccountStatus } from '@prisma/client';
import { describe, it, expect, beforeEach, vi } from 'vitest';

describe('PostSchedulerService', () => {
  let service: PostSchedulerService;
  let prisma: {
    scheduledPost: {
      findMany: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
  };
  let authService: {
    getValidAccessToken: ReturnType<typeof vi.fn>;
  };
  let linkedInPostService: {
    publishPostToLinkedIn: ReturnType<typeof vi.fn>;
  };
  let sseEventsService: {
    emitPostEvent: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    prisma = {
      scheduledPost: {
        findMany: vi.fn(),
        updateMany: vi.fn(),
        update: vi.fn(),
      },
    };

    authService = {
      getValidAccessToken: vi.fn(),
    };

    linkedInPostService = {
      publishPostToLinkedIn: vi.fn(),
    };

    sseEventsService = {
      emitPostEvent: vi.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PostSchedulerService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuthService, useValue: authService },
        { provide: LinkedInPostService, useValue: linkedInPostService },
        { provide: SseEventsService, useValue: sseEventsService },
      ],
    }).compile();

    service = module.get<PostSchedulerService>(PostSchedulerService);
  });

  describe('handleCron & publishDuePosts', () => {
    it('should do nothing if no posts are due', async () => {
      prisma.scheduledPost.findMany.mockResolvedValue([]);

      await service.handleCron();

      expect(prisma.scheduledPost.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: PostStatus.PENDING }),
        }),
      );
      expect(prisma.scheduledPost.updateMany).not.toHaveBeenCalled();
    });

    it('should claim and publish due posts successfully', async () => {
      const mockPost = {
        id: 'post_due_1',
        userId: 'user_1',
        accountId: 'acc_1',
        content: 'Exciting automated update!',
        status: PostStatus.PENDING,
        scheduledTime: new Date(Date.now() - 60000),
        account: {
          id: 'acc_1',
          linkedInId: 'li_123',
          status: AccountStatus.ACTIVE,
          accessToken: 'test_token',
        },
      };

      prisma.scheduledPost.findMany.mockResolvedValue([mockPost]);
      // Atomic claim succeeds
      prisma.scheduledPost.updateMany.mockResolvedValue({ count: 1 });
      authService.getValidAccessToken.mockResolvedValue('fresh_token_123');
      linkedInPostService.publishPostToLinkedIn.mockResolvedValue({
        postId: 'urn:li:share:998877',
        responseData: {},
      });
      prisma.scheduledPost.update.mockResolvedValue({
        ...mockPost,
        status: PostStatus.PUBLISHED,
        linkedInPostId: 'urn:li:share:998877',
      });

      await service.handleCron();

      // 1. Claimed atomically
      expect(prisma.scheduledPost.updateMany).toHaveBeenCalledWith({
        where: { id: 'post_due_1', status: PostStatus.PENDING },
        data: { status: PostStatus.PROCESSING },
      });

      // 2. Processing event emitted
      expect(sseEventsService.emitPostEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user_1',
          type: 'POST_PROCESSING',
        }),
      );

      // 3. Published to LinkedIn
      expect(linkedInPostService.publishPostToLinkedIn).toHaveBeenCalledWith(
        mockPost.account,
        mockPost.content,
        'fresh_token_123',
      );

      // 4. DB updated to PUBLISHED
      expect(prisma.scheduledPost.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'post_due_1' },
          data: expect.objectContaining({
            status: PostStatus.PUBLISHED,
            linkedInPostId: 'urn:li:share:998877',
          }),
        }),
      );

      // 5. Published event emitted
      expect(sseEventsService.emitPostEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user_1',
          type: 'POST_PUBLISHED',
        }),
      );
    });

    it('should skip processing if post was already claimed by another worker instance', async () => {
      const mockPost = {
        id: 'post_claimed',
        userId: 'user_1',
        account: { id: 'acc_1' },
      };

      prisma.scheduledPost.findMany.mockResolvedValue([mockPost]);
      // Another worker claimed it first
      prisma.scheduledPost.updateMany.mockResolvedValue({ count: 0 });

      await service.handleCron();

      expect(authService.getValidAccessToken).not.toHaveBeenCalled();
      expect(linkedInPostService.publishPostToLinkedIn).not.toHaveBeenCalled();
      expect(prisma.scheduledPost.update).not.toHaveBeenCalled();
    });

    it('should mark post as FAILED and record error message when publishing fails', async () => {
      const mockPost = {
        id: 'post_fail_1',
        userId: 'user_1',
        content: 'This will fail',
        account: { id: 'acc_1', status: AccountStatus.ACTIVE },
      };

      prisma.scheduledPost.findMany.mockResolvedValue([mockPost]);
      prisma.scheduledPost.updateMany.mockResolvedValue({ count: 1 });
      authService.getValidAccessToken.mockResolvedValue('token_123');
      linkedInPostService.publishPostToLinkedIn.mockRejectedValue(
        new Error('LinkedIn API rate limit exceeded'),
      );
      prisma.scheduledPost.update.mockResolvedValue({
        ...mockPost,
        status: PostStatus.FAILED,
        failureReason: 'LinkedIn API rate limit exceeded',
      });

      await service.handleCron();

      expect(prisma.scheduledPost.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'post_fail_1' },
          data: expect.objectContaining({
            status: PostStatus.FAILED,
            failureReason: 'LinkedIn API rate limit exceeded',
          }),
        }),
      );

      expect(sseEventsService.emitPostEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user_1',
          type: 'POST_FAILED',
        }),
      );
    });
  });
});
