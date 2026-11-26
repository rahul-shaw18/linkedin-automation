import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  SessionService,
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
} from './session.service';
import { FastifyReply, FastifyRequest } from 'fastify';
import { describe, it, expect, beforeEach, vi } from 'vitest';

describe('SessionService', () => {
  let service: SessionService;
  let configService: {
    get: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    configService = {
      get: vi.fn((key: string) => (key === 'NODE_ENV' ? 'development' : null)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionService,
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    service = module.get<SessionService>(SessionService);
  });

  describe('setSessionCookie', () => {
    it('should set signed httpOnly session cookie with 30-day maxAge', () => {
      const mockReply = {
        setCookie: vi.fn(),
      } as unknown as FastifyReply;

      service.setSessionCookie(mockReply, 'user_test_123');

      expect(mockReply.setCookie).toHaveBeenCalledWith(
        SESSION_COOKIE_NAME,
        'user_test_123',
        expect.objectContaining({
          httpOnly: true,
          secure: false, // development
          signed: true,
          sameSite: 'lax',
          maxAge: SESSION_MAX_AGE_MS,
          path: '/',
        }),
      );
    });

    it('should set secure=true and sameSite=none in production environment', () => {
      configService.get.mockReturnValue('production');
      const mockReply = {
        setCookie: vi.fn(),
      } as unknown as FastifyReply;

      service.setSessionCookie(mockReply, 'user_prod_456');

      expect(mockReply.setCookie).toHaveBeenCalledWith(
        SESSION_COOKIE_NAME,
        'user_prod_456',
        expect.objectContaining({
          httpOnly: true,
          secure: true,
          signed: true,
          sameSite: 'none',
        }),
      );
    });
  });

  describe('clearSessionCookie', () => {
    it('should clear session cookie with root path', () => {
      const mockReply = {
        clearCookie: vi.fn(),
      } as unknown as FastifyReply;

      service.clearSessionCookie(mockReply);

      expect(mockReply.clearCookie).toHaveBeenCalledWith(
        SESSION_COOKIE_NAME,
        expect.objectContaining({
          path: '/',
        }),
      );
    });
  });

  describe('extractSessionUserId', () => {
    it('should return null if no cookie is present', () => {
      const mockReq = {
        cookies: {},
      } as unknown as FastifyRequest;

      const result = service.extractSessionUserId(mockReq);

      expect(result).toBeNull();
    });

    it('should extract valid unsigned cookie value', () => {
      const mockReq = {
        cookies: {
          [SESSION_COOKIE_NAME]: 'signed_raw_value',
        },
        unsignCookie: vi.fn().mockReturnValue({
          valid: true,
          value: 'user_extracted_789',
        }),
      } as unknown as FastifyRequest;

      const result = service.extractSessionUserId(mockReq);

      expect(mockReq.unsignCookie).toHaveBeenCalledWith('signed_raw_value');
      expect(result).toBe('user_extracted_789');
    });

    it('should fallback to raw cookie if unsigning fails', () => {
      const mockReq = {
        cookies: {
          [SESSION_COOKIE_NAME]: 'plain_user_id',
        },
        unsignCookie: vi.fn().mockReturnValue({
          valid: false,
          value: null,
        }),
      } as unknown as FastifyRequest;

      const result = service.extractSessionUserId(mockReq);

      expect(result).toBe('plain_user_id');
    });
  });
});
