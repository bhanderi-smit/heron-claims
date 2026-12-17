import { describe, expect, it, vi } from 'vitest';
import { getEnv, resetEnvCache } from '../../src/config/env.js';
import { getMetricsPayload, RATE_LIMIT_SCOPES, recordRateLimitExceeded } from '../../src/infra/metrics.js';
import {
  getClientIp,
  hashRateLimitIdentifier,
  normalizeIp,
} from '../../src/infra/rateLimiter.js';
import { applyRateLimitHeaders, formatRetryAfter } from '../../src/api/middleware/rateLimit.js';
import type { Response } from 'express';

describe('Rate Limiter Unit Tests', () => {
  it('normalizes IPv4, IPv4-mapped IPv6, whitespace, and missing IP values', () => {
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeIp('::FFFF:198.51.100.42')).toBe('198.51.100.42');
    expect(normalizeIp(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1');
    expect(normalizeIp('')).toBe('unknown');
    expect(normalizeIp(undefined)).toBe('unknown');
    expect(normalizeIp(null)).toBe('unknown');
  });

  it('extracts normalized client IP from req.ip with socket fallback', () => {
    expect(getClientIp({ ip: '::ffff:10.0.0.5', socket: { remoteAddress: '127.0.0.1' } as never })).toBe('10.0.0.5');
    expect(getClientIp({ ip: undefined, socket: { remoteAddress: '::ffff:172.18.0.2' } as never })).toBe('172.18.0.2');
    expect(getClientIp({ ip: undefined, socket: {} as never })).toBe('unknown');
  });

  it('hashes identifiers case-insensitively and hides raw PII', () => {
    const h1 = hashRateLimitIdentifier('Admin@Org1.Test');
    const h2 = hashRateLimitIdentifier('  admin@org1.test  ');
    const h3 = hashRateLimitIdentifier('other@org1.test');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toHaveLength(32);
    expect(h1).not.toContain('admin');
  });

  it('formats retry durations in whole minutes for >= 60s or alwaysMinutes=true, and seconds otherwise', () => {
    expect(formatRetryAfter(890, true)).toBe('15 minutes');
    expect(formatRetryAfter(900, true)).toBe('15 minutes');
    expect(formatRetryAfter(580, true)).toBe('10 minutes');
    expect(formatRetryAfter(285, true)).toBe('5 minutes');
    expect(formatRetryAfter(60, true)).toBe('1 minute');
    expect(formatRetryAfter(45, true)).toBe('1 minute');
    expect(formatRetryAfter(890, false)).toBe('15 minutes');
    expect(formatRetryAfter(61, false)).toBe('2 minutes');
    expect(formatRetryAfter(60, false)).toBe('1 minute');
    expect(formatRetryAfter(45, false)).toBe('45 seconds');
    expect(formatRetryAfter(1, false)).toBe('1 second');
  });

  it('sets X-RateLimit-* headers and omits Retry-After when allowed, includes Retry-After when blocked', () => {
    const setHeaderAllowed = vi.fn();
    applyRateLimitHeaders(
      { setHeader: setHeaderAllowed } as unknown as Response,
      {
        allowed: true,
        limit: 300,
        remaining: 299,
        resetEpochSec: 1_800_000_000,
        retryAfterSec: 0,
      },
    );
    expect(setHeaderAllowed).toHaveBeenCalledWith('X-RateLimit-Limit', '300');
    expect(setHeaderAllowed).toHaveBeenCalledWith('X-RateLimit-Remaining', '299');
    expect(setHeaderAllowed).toHaveBeenCalledWith('X-RateLimit-Reset', '1800000000');
    expect(setHeaderAllowed).not.toHaveBeenCalledWith('Retry-After', expect.anything());

    const setHeaderBlocked = vi.fn();
    applyRateLimitHeaders(
      { setHeader: setHeaderBlocked } as unknown as Response,
      {
        allowed: false,
        limit: 10,
        remaining: 0,
        resetEpochSec: 1_800_000_060,
        retryAfterSec: 42,
      },
    );
    expect(setHeaderBlocked).toHaveBeenCalledWith('X-RateLimit-Limit', '10');
    expect(setHeaderBlocked).toHaveBeenCalledWith('X-RateLimit-Remaining', '0');
    expect(setHeaderBlocked).toHaveBeenCalledWith('X-RateLimit-Reset', '1800000060');
    expect(setHeaderBlocked).toHaveBeenCalledWith('Retry-After', '42');
  });

  it('defaults rate-limiting env variables safely including RATE_LIMIT_FAIL_OPEN=true', () => {
    const prev = process.env.RATE_LIMIT_FAIL_OPEN;
    try {
      delete process.env.RATE_LIMIT_FAIL_OPEN;
      resetEnvCache();
      const env = getEnv();
      expect(env.RATE_LIMIT_FAIL_OPEN).toBe(true);
      expect(env.AUTH_LOGIN_FAIL_LIMIT).toBe(10);
      expect(env.AUTH_LOGIN_FAIL_WINDOW_SEC).toBe(900);
      expect(env.AUTH_LOGIN_IP_LIMIT_PER_MIN).toBe(120);
      expect(env.APP_API_RATE_LIMIT_PER_MIN).toBe(300);
      expect(env.APP_API_IP_RATE_LIMIT_PER_MIN).toBe(600);
      expect(env.EXPORT_RATE_LIMIT_PER_MIN).toBe(10);
      expect(env.UPLOAD_RATE_LIMIT_PER_MIN).toBe(30);
      expect(env.PREVIEW_RATE_LIMIT_PER_MIN).toBe(30);
      expect(env.PUBLIC_API_INVALID_KEY_LIMIT_PER_MIN).toBe(30);

      process.env.RATE_LIMIT_FAIL_OPEN = 'false';
      resetEnvCache();
      expect(getEnv().RATE_LIMIT_FAIL_OPEN).toBe(false);
    } finally {
      if (prev === undefined) {
        delete process.env.RATE_LIMIT_FAIL_OPEN;
      } else {
        process.env.RATE_LIMIT_FAIL_OPEN = prev;
      }
      resetEnvCache();
    }
  });

  it('registers and increments heron_claims_rate_limit_exceeded_total across all bounded scopes', async () => {
    recordRateLimitExceeded('auth_login_account');
    const { body } = await getMetricsPayload('api');
    expect(body).toContain('heron_claims_rate_limit_exceeded_total');
    for (const scope of RATE_LIMIT_SCOPES) {
      expect(body).toContain(`scope="${scope}"`);
    }
  });
});
