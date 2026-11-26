import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PostsService, postWithAccountSelect } from './posts.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { LinkedInPostService } from '../linkedin/linkedin-post.service';
import { SseEventsService } from '../events/sse-events.service';
import { AccountStatus, PostStatus } from '@prisma/client';
import { describe, it, expect, beforeEach, vi } from 'vitest';

describe('PostsService', () => {
  let service: PostsService;
  let prisma: {
    scheduledPost: {
      create: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
    };
    linkedInAccount: {
      findUnique: ReturnType<typeof vi.fn>;
    };
  };
  let authService: {
    getValidAccessToken: ReturnType<typeof vi.fn>;
  };
  let linkedInPostService: {
    publishPostToLinkedIn: ReturnType<typeof vi.fn>;
    updatePostOnLinkedIn: ReturnType<typeof vi.fn>;
    deletePostFromLinkedIn: ReturnType<typeof vi.fn>;
  };
  let sseEventsService: {
    emitPostEvent: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    prisma = {
      scheduledPost: {
        create: vi.fn(),
        findMany: vi.fn(),
        findUnique: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      },
      linkedInAccount: {
        findUnique: vi.fn(),
      },
    };

    authService = {
      getValidAccessToken: vi.fn(),
    };

    linkedInPostService = {
      publishPostToLinkedIn: vi.fn(),
      updatePostOnLinkedIn: vi.fn(),
      deletePostFromLinkedIn: vi.fn(),
    };

    sseEventsService = {
      emitPostEvent: vi.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PostsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuthService, useValue: authService },
        { provide: LinkedInPostService, useValue: linkedInPostService },
        { provide: SseEventsService, useValue: sseEventsService },
      ],
    }).compile();

    service = module.get<PostsService>(PostsService);
  });

  describe('createScheduledPost', () => {
    it('should throw BadRequestException if scheduledTime is invalid', async () => {
      await expect(
        service.createScheduledPost({
          userId: 'user_1',
          accountId: 'acc_1',
          content: 'Hello world',
          scheduledTime: 'not-a-valid-date',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException if scheduledTime is > 5 minutes in the past', async () => {
      const pastDate = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      await expect(
        service.createScheduledPost({
          userId: 'user_1',
          accountId: 'acc_1',
          content: 'Hello world',
          scheduledTime: pastDate,
        }),
      ).rejects.toThrow('Cannot schedule a post in the past.');
    });

    it('should throw NotFoundException if account does not exist', async () => {
      prisma.linkedInAccount.findUnique.mockResolvedValue(null);

      await expect(
        service.createScheduledPost({
          userId: 'user_1',
          accountId: 'non_existent_acc',
          content: 'Hello world',
          scheduledTime: new Date(Date.now() + 60000).toISOString(),
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException if account belongs to a different user', async () => {
      prisma.linkedInAccount.findUnique.mockResolvedValue({
        id: 'acc_1',
        userId: 'other_user',
        linkedInId: 'li_other',
        status: AccountStatus.ACTIVE,
      });

      await expect(
        service.createScheduledPost({
          userId: 'user_1',
          accountId: 'acc_1',
          content: 'Hello world',
          scheduledTime: new Date(Date.now() + 60000).toISOString(),
        }),
      ).rejects.toThrow('does not belong to user');
    });

    it('should throw BadRequestException if account is disconnected', async () => {
      prisma.linkedInAccount.findUnique.mockResolvedValue({
        id: 'acc_1',
        userId: 'user_1',
        linkedInId: 'li_user_1',
        status: AccountStatus.DISCONNECTED,
      });

      await expect(
        service.createScheduledPost({
          userId: 'user_1',
          accountId: 'acc_1',
          content: 'Hello world',
          scheduledTime: new Date(Date.now() + 60000).toISOString(),
        }),
      ).rejects.toThrow('Cannot schedule a post for a disconnected LinkedIn account');
    });

    it('should create a scheduled post with PENDING status and emit SSE event', async () => {
      const futureDate = new Date(Date.now() + 3600000);
      const mockAccount = {
        id: 'acc_1',
        userId: 'user_1',
        linkedInId: 'li_user_1',
        name: 'Rahul Shaw',
        status: AccountStatus.ACTIVE,
      };

      const createdPost = {
        id: 'post_123',
        userId: 'user_1',
        accountId: 'acc_1',
        content: 'Launching our MCA Capstone project!',
        scheduledTime: futureDate,
        status: PostStatus.PENDING,
        linkedInPostId: null,
        failureReason: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        account: mockAccount,
      };

      prisma.linkedInAccount.findUnique.mockResolvedValue(mockAccount);
      prisma.scheduledPost.create.mockResolvedValue(createdPost);

      const result = await service.createScheduledPost({
        userId: 'user_1',
        accountId: 'acc_1',
        content: 'Launching our MCA Capstone project!',
        scheduledTime: futureDate.toISOString(),
      });

      expect(prisma.scheduledPost.create).toHaveBeenCalledWith({
        data: {
          userId: 'user_1',
          accountId: 'acc_1',
          content: 'Launching our MCA Capstone project!',
          scheduledTime: futureDate,
          status: PostStatus.PENDING,
        },
        select: postWithAccountSelect,
      });
      expect(result).toEqual(createdPost);
    });
  });

  describe('deletePost', () => {
    it('should throw NotFoundException if post to delete is not found', async () => {
      prisma.scheduledPost.findUnique.mockResolvedValue(null);

      await expect(service.deletePost('missing_post')).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException if post is currently PROCESSING', async () => {
      prisma.scheduledPost.findUnique.mockResolvedValue({
        id: 'post_processing',
        status: PostStatus.PROCESSING,
      });

      await expect(service.deletePost('post_processing')).rejects.toThrow(
        'Cannot delete a post that is currently being processed',
      );
    });

    it('should delete from LinkedIn first if post status is PUBLISHED, then delete from database and emit SSE event', async () => {
      const mockPost = {
        id: 'post_pub_1',
        userId: 'user_1',
        status: PostStatus.PUBLISHED,
        linkedInPostId: 'urn:li:share:12345',
        account: { id: 'acc_1', accessToken: 'token_1' },
      };

      prisma.scheduledPost.findUnique.mockResolvedValue(mockPost);
      authService.getValidAccessToken.mockResolvedValue('valid_token_1');
      linkedInPostService.deletePostFromLinkedIn.mockResolvedValue({ success: true });
      prisma.scheduledPost.delete.mockResolvedValue(mockPost);

      const result = await service.deletePost('post_pub_1');

      expect(authService.getValidAccessToken).toHaveBeenCalledWith(mockPost.account);
      expect(linkedInPostService.deletePostFromLinkedIn).toHaveBeenCalledWith(
        mockPost.account,
        'urn:li:share:12345',
        'valid_token_1',
      );
      expect(prisma.scheduledPost.delete).toHaveBeenCalledWith({ where: { id: 'post_pub_1' } });
      expect(sseEventsService.emitPostEvent).toHaveBeenCalledWith({
        userId: 'user_1',
        type: 'POST_DELETED',
        post: { id: 'post_pub_1' },
      });
      expect(result.success).toBe(true);
    });

    it('should delete pending post directly from DB without calling LinkedIn API', async () => {
      const mockPost = {
        id: 'post_pending_1',
        userId: 'user_1',
        status: PostStatus.PENDING,
        linkedInPostId: null,
        account: { id: 'acc_1' },
      };

      prisma.scheduledPost.findUnique.mockResolvedValue(mockPost);
      prisma.scheduledPost.delete.mockResolvedValue(mockPost);

      const result = await service.deletePost('post_pending_1');

      expect(linkedInPostService.deletePostFromLinkedIn).not.toHaveBeenCalled();
      expect(prisma.scheduledPost.delete).toHaveBeenCalledWith({ where: { id: 'post_pending_1' } });
      expect(sseEventsService.emitPostEvent).toHaveBeenCalledWith({
        userId: 'user_1',
        type: 'POST_DELETED',
        post: { id: 'post_pending_1' },
      });
      expect(result.success).toBe(true);
    });
  });

  describe('updatePost', () => {
    it('should update content and scheduled time for a PENDING post', async () => {
      const mockPost = {
        id: 'post_pend',
        userId: 'user_1',
        status: PostStatus.PENDING,
        account: { id: 'acc_1' },
      };
      const newFutureDate = new Date(Date.now() + 7200000);
      const updatedPost = {
        ...mockPost,
        content: 'Updated content!',
        scheduledTime: newFutureDate,
      };

      prisma.scheduledPost.findUnique.mockResolvedValue(mockPost);
      prisma.scheduledPost.update.mockResolvedValue(updatedPost);

      const result = await service.updatePost('post_pend', {
        content: 'Updated content!',
        scheduledTime: newFutureDate.toISOString(),
      });

      expect(prisma.scheduledPost.update).toHaveBeenCalledWith({
        where: { id: 'post_pend' },
        data: {
          content: 'Updated content!',
          scheduledTime: newFutureDate,
        },
        select: postWithAccountSelect,
      });
      expect(sseEventsService.emitPostEvent).toHaveBeenCalledWith({
        userId: 'user_1',
        type: 'POST_UPDATED',
        post: updatedPost,
      });
      expect(result.content).toBe('Updated content!');
    });

    it('should update commentary on LinkedIn if post is PUBLISHED', async () => {
      const mockPost = {
        id: 'post_pub',
        userId: 'user_1',
        status: PostStatus.PUBLISHED,
        linkedInPostId: 'urn:li:share:999',
        account: { id: 'acc_1', accessToken: 'token_1' },
      };

      prisma.scheduledPost.findUnique.mockResolvedValue(mockPost);
      authService.getValidAccessToken.mockResolvedValue('valid_token_1');
      linkedInPostService.updatePostOnLinkedIn.mockResolvedValue({ success: true });
      prisma.scheduledPost.update.mockResolvedValue({
        ...mockPost,
        content: 'Edited live commentary',
      });

      const result = await service.updatePost('post_pub', {
        content: 'Edited live commentary',
      });

      expect(linkedInPostService.updatePostOnLinkedIn).toHaveBeenCalledWith(
        mockPost.account,
        'urn:li:share:999',
        'Edited live commentary',
        'valid_token_1',
      );
      expect(result.content).toBe('Edited live commentary');
    });

    it('should throw BadRequestException if attempting to modify scheduled time on a PUBLISHED post', async () => {
      const mockPost = {
        id: 'post_pub',
        userId: 'user_1',
        status: PostStatus.PUBLISHED,
        linkedInPostId: 'urn:li:share:999',
        account: { id: 'acc_1' },
      };

      prisma.scheduledPost.findUnique.mockResolvedValue(mockPost);

      await expect(
        service.updatePost('post_pub', {
          scheduledTime: new Date(Date.now() + 100000).toISOString(),
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('retryFailedPost', () => {
    it('should reset a FAILED post to PENDING with immediate execution and cleared failureReason', async () => {
      const mockPost = {
        id: 'post_failed_1',
        status: PostStatus.FAILED,
      };
      const retriedPost = {
        id: 'post_failed_1',
        status: PostStatus.PENDING,
        scheduledTime: new Date(),
        failureReason: null,
      };

      prisma.scheduledPost.findUnique.mockResolvedValue(mockPost);
      prisma.scheduledPost.update.mockResolvedValue(retriedPost);

      const result = await service.retryFailedPost('post_failed_1');

      expect(prisma.scheduledPost.update).toHaveBeenCalledWith({
        where: { id: 'post_failed_1' },
        data: {
          status: PostStatus.PENDING,
          scheduledTime: expect.any(Date),
          failureReason: null,
        },
        select: postWithAccountSelect,
      });
      expect(result.status).toBe(PostStatus.PENDING);
    });

    it('should throw BadRequestException if attempting to retry a non-FAILED post', async () => {
      prisma.scheduledPost.findUnique.mockResolvedValue({
        id: 'post_pending',
        status: PostStatus.PENDING,
      });

      await expect(service.retryFailedPost('post_pending')).rejects.toThrow(
        'Only posts with status FAILED can be retried',
      );
    });
  });
});
