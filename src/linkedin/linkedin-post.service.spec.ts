import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  LinkedInPostService,
  LINKEDIN_POSTS_ENDPOINT,
} from './linkedin-post.service';
import { AccountStatus, LinkedInAccount } from '@prisma/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

describe('LinkedInPostService', () => {
  let service: LinkedInPostService;
  let configService: {
    get: ReturnType<typeof vi.fn>;
  };
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;

    configService = {
      get: vi.fn((key: string) => {
        if (key === 'LINKEDIN_API_VERSION') return '202610';
        return null;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LinkedInPostService,
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    service = module.get<LinkedInPostService>(LinkedInPostService);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const mockAccount: LinkedInAccount = {
    id: 'acc_li_1',
    userId: 'user_1',
    linkedInId: 'ABCDEF1234',
    name: 'Rahul Shaw',
    email: 'rahul@example.com',
    pictureUrl: null,
    accessToken: 'test_access_token_xyz',
    refreshToken: 'test_refresh_token_abc',
    tokenExpiresAt: new Date(Date.now() + 3600000),
    status: AccountStatus.ACTIVE,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  describe('publishPostToLinkedIn', () => {
    it('should format payload and headers correctly and return postId from x-restli-id header', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 201,
        headers: {
          get: (name: string) => (name.toLowerCase() === 'x-restli-id' ? 'urn:li:share:12345678' : null),
        },
        json: async () => ({ id: 'urn:li:share:12345678' }),
      });
      globalThis.fetch = mockFetch as any;

      const result = await service.publishPostToLinkedIn(
        mockAccount,
        'Hello LinkedIn Network! Automated via NestJS.',
      );

      expect(mockFetch).toHaveBeenCalledWith(
        LINKEDIN_POSTS_ENDPOINT,
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: 'Bearer test_access_token_xyz',
            'LinkedIn-Version': '202610',
            'X-Restli-Protocol-Version': '2.0.0',
            'Content-Type': 'application/json',
          }),
          body: expect.stringContaining('"author":"urn:li:person:ABCDEF1234"'),
        }),
      );
      expect(result.postId).toBe('urn:li:share:12345678');
    });

    it('should throw UnauthorizedException on HTTP 401', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ message: 'Expired access token' }),
      }) as any;

      await expect(
        service.publishPostToLinkedIn(mockAccount, 'Post commentary'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should throw ForbiddenException on HTTP 403', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ message: 'Insufficient scope w_member_social' }),
      }) as any;

      await expect(
        service.publishPostToLinkedIn(mockAccount, 'Post commentary'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw BadRequestException on HTTP 400', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ message: 'Commentary exceeds maximum permitted length' }),
      }) as any;

      await expect(
        service.publishPostToLinkedIn(mockAccount, 'Post commentary'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw HttpException with 429 status code on rate limit exceeded', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        json: async () => ({ message: 'Throttle limit reached' }),
      }) as any;

      const promise = service.publishPostToLinkedIn(mockAccount, 'Post commentary');

      await expect(promise).rejects.toThrow(HttpException);
      await expect(promise).rejects.toSatisfy((err: HttpException) => {
        return err.getStatus() === HttpStatus.TOO_MANY_REQUESTS;
      });
    });
  });
});
