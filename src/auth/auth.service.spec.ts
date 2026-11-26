import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { LinkedInApiClient } from './linkedin-api.client';
import { AccountStatus } from '@prisma/client';
import { describe, it, expect, beforeEach, vi } from 'vitest';

describe('AuthService', () => {
  let service: AuthService;
  let prisma: {
    linkedInAccount: {
      findUnique: ReturnType<typeof vi.fn>;
      findFirst: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
    scheduledPost: {
      updateMany: ReturnType<typeof vi.fn>;
    };
    $transaction: ReturnType<typeof vi.fn>;
  };
  let linkedInApi: {
    getAuthorizationUrl: ReturnType<typeof vi.fn>;
    exchangeCodeForTokens: ReturnType<typeof vi.fn>;
    fetchUserInfo: ReturnType<typeof vi.fn>;
    refreshAccessToken: ReturnType<typeof vi.fn>;
    revokeToken: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    prisma = {
      linkedInAccount: {
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        findMany: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
      scheduledPost: {
        updateMany: vi.fn(),
      },
      $transaction: vi.fn((cb) => cb(prisma)),
    };

    linkedInApi = {
      getAuthorizationUrl: vi.fn(),
      exchangeCodeForTokens: vi.fn(),
      fetchUserInfo: vi.fn(),
      refreshAccessToken: vi.fn(),
      revokeToken: vi.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: LinkedInApiClient, useValue: linkedInApi },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  describe('getAuthorizationUrl', () => {
    it('should generate an authorization URL and return state', () => {
      const mockResult = {
        url: 'https://www.linkedin.com/oauth/v2/authorization?test=1',
        state: 'encoded-state',
      };
      linkedInApi.getAuthorizationUrl.mockReturnValue(mockResult);

      const result = service.getAuthorizationUrl('user_123', 'https://example.com/callback');

      expect(linkedInApi.getAuthorizationUrl).toHaveBeenCalledWith(
        'user_123',
        'https://example.com/callback',
      );
      expect(result).toEqual(mockResult);
    });

    it('should generate a generated userId if none provided', () => {
      linkedInApi.getAuthorizationUrl.mockReturnValue({
        url: 'https://www.linkedin.com/oauth/v2/authorization',
        state: 'state',
      });

      service.getAuthorizationUrl();

      expect(linkedInApi.getAuthorizationUrl).toHaveBeenCalledWith(
        expect.stringMatching(/^user_\d+_[a-z0-9]+$/),
        undefined,
      );
    });
  });

  describe('handleOAuthCallback', () => {
    it('should exchange code, fetch profile, upsert account and reassign existing posts atomically', async () => {
      const tokenData = {
        access_token: 'new_access_token',
        refresh_token: 'new_refresh_token',
        expires_in: 5184000, // 60 days
      };
      const userInfo = {
        id: 'li_user_999',
        name: 'Rahul Shaw',
        email: 'rahul@example.com',
        picture: 'https://media.licdn.com/dms/image/profile.jpg',
      };
      const createdAccount = {
        id: 'acc_new_01',
        userId: 'user_session_1',
        linkedInId: userInfo.id,
        name: userInfo.name,
        email: userInfo.email,
        pictureUrl: userInfo.picture,
        tokenExpiresAt: new Date(Date.now() + 5184000 * 1000),
        status: AccountStatus.ACTIVE,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      linkedInApi.exchangeCodeForTokens.mockResolvedValue(tokenData);
      linkedInApi.fetchUserInfo.mockResolvedValue(userInfo);
      prisma.linkedInAccount.findFirst.mockResolvedValue(null);
      prisma.linkedInAccount.create.mockResolvedValue(createdAccount);
      prisma.scheduledPost.updateMany.mockResolvedValue({ count: 2 });

      const result = await service.handleOAuthCallback('auth_code_xyz', 'user_session_1');

      expect(linkedInApi.exchangeCodeForTokens).toHaveBeenCalledWith('auth_code_xyz', undefined);
      expect(linkedInApi.fetchUserInfo).toHaveBeenCalledWith('new_access_token');
      expect(prisma.linkedInAccount.create).toHaveBeenCalled();
      expect(prisma.scheduledPost.updateMany).toHaveBeenCalledWith({
        where: { account: { linkedInId: userInfo.id } },
        data: {
          userId: userInfo.id,
          accountId: createdAccount.id,
        },
      });
      expect(result).toEqual(createdAccount);
    });
  });

  describe('getValidAccessToken', () => {
    it('should return existing token when expiry is greater than 24 hours away', async () => {
      const mockAccount = {
        id: 'acc_01',
        accessToken: 'valid_token_123',
        refreshToken: 'refresh_123',
        tokenExpiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000), // 48 hours away
        status: AccountStatus.ACTIVE,
      };

      const token = await service.getValidAccessToken(mockAccount as any);

      expect(token).toBe('valid_token_123');
      expect(linkedInApi.refreshAccessToken).not.toHaveBeenCalled();
      expect(prisma.linkedInAccount.update).not.toHaveBeenCalled();
    });

    it('should silently refresh token when expiry is within 24 hours buffer', async () => {
      const mockAccount = {
        id: 'acc_01',
        accessToken: 'expiring_token_123',
        refreshToken: 'valid_refresh_token',
        tokenExpiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000), // 2 hours away
        status: AccountStatus.ACTIVE,
      };

      linkedInApi.refreshAccessToken.mockResolvedValue({
        access_token: 'refreshed_access_token_456',
        refresh_token: 'new_refresh_token_789',
        expires_in: 5184000,
      });
      prisma.linkedInAccount.update.mockResolvedValue({});

      const token = await service.getValidAccessToken(mockAccount as any);

      expect(token).toBe('refreshed_access_token_456');
      expect(linkedInApi.refreshAccessToken).toHaveBeenCalledWith('valid_refresh_token');
      expect(prisma.linkedInAccount.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'acc_01' },
          data: expect.objectContaining({
            accessToken: 'refreshed_access_token_456',
            refreshToken: 'new_refresh_token_789',
            status: AccountStatus.ACTIVE,
          }),
        }),
      );
    });

    it('should throw UnauthorizedException if account is marked DISCONNECTED', async () => {
      const mockAccount = {
        id: 'acc_disconnected',
        accessToken: 'any_token',
        refreshToken: null,
        tokenExpiresAt: new Date(Date.now() + 100000),
        status: AccountStatus.DISCONNECTED,
      };

      await expect(service.getValidAccessToken(mockAccount as any)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should throw UnauthorizedException and mark account EXPIRED when token is expired and no refresh token is stored', async () => {
      const mockAccount = {
        id: 'acc_expired',
        accessToken: 'old_expired_token',
        refreshToken: null,
        tokenExpiresAt: new Date(Date.now() - 10 * 60 * 1000), // 10 minutes ago
        status: AccountStatus.ACTIVE,
      };
      prisma.linkedInAccount.update.mockResolvedValue({});

      await expect(service.getValidAccessToken(mockAccount as any)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(prisma.linkedInAccount.update).toHaveBeenCalledWith({
        where: { id: 'acc_expired' },
        data: { status: AccountStatus.EXPIRED },
      });
    });

    it('should throw NotFoundException if account ID does not exist in database', async () => {
      prisma.linkedInAccount.findUnique.mockResolvedValue(null);

      await expect(service.getValidAccessToken('non_existent_id')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('disconnectAccount', () => {
    it('should revoke LinkedIn token and update status to DISCONNECTED', async () => {
      const mockAccount = {
        id: 'acc_01',
        accessToken: 'token_to_revoke',
      };
      const updatedAccount = {
        id: 'acc_01',
        status: AccountStatus.DISCONNECTED,
        accessToken: '',
        refreshToken: null,
      };

      prisma.linkedInAccount.findUnique.mockResolvedValue(mockAccount);
      linkedInApi.revokeToken.mockResolvedValue(undefined);
      prisma.linkedInAccount.update.mockResolvedValue(updatedAccount);

      const result = await service.disconnectAccount('acc_01');

      expect(prisma.linkedInAccount.findUnique).toHaveBeenCalledWith({ where: { id: 'acc_01' } });
      expect(linkedInApi.revokeToken).toHaveBeenCalledWith('token_to_revoke');
      expect(prisma.linkedInAccount.update).toHaveBeenCalledWith({
        where: { id: 'acc_01' },
        data: {
          status: AccountStatus.DISCONNECTED,
          accessToken: '',
          refreshToken: null,
        },
        select: expect.any(Object),
      });
      expect(result).toEqual(updatedAccount);
    });

    it('should throw NotFoundException if account to disconnect does not exist', async () => {
      prisma.linkedInAccount.findUnique.mockResolvedValue(null);

      await expect(service.disconnectAccount('missing_acc')).rejects.toThrow(NotFoundException);
    });
  });
});
