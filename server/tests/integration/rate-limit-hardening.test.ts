import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { hashPassword } from '../../src/api/auth/password.js';
import { getEnv, resetEnvCache } from '../../src/config/env.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import {
  consumeSlidingWindowRateLimit,
  hashRateLimitIdentifier,
  peekSlidingWindowRateLimit,
  resetRateLimitKey,
} from '../../src/infra/rateLimiter.js';
import { closeRedisClient, getRedisClient } from '../../src/infra/redis.js';
import { closeS3Client } from '../../src/infra/s3.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';

describe('Rate-Limiting Hardening Integration — Real Redis 8, MySQL 8.4 & Nginx Multi-API', () => {
  const app = createApp();
  const runSuffix = generateUuidV7().slice(-8);

  const orgId = generateUuidV7();
  const userAId = generateUuidV7();
  const userBId = generateUuidV7();
  const userAEmail = `rl-user-a-${runSuffix}@example.test`;
  const userBEmail = `rl-user-b-${runSuffix}@example.test`;
  const password = 'RateLimitTest123!';

  const testRedisKeysToClean: string[] = [];

  beforeAll(async () => {
    const pool = getDbPool();
    const passwordHash = await hashPassword(password);
    const now = new Date();

    await pool.execute(
      `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
       VALUES (?, 'RateLimit Test Org', ?, 'Europe/London', 'GBP', 5, ?, ?)`,
      [orgId, `rl-org-${runSuffix}`, now, now],
    );

    await pool.execute(
      `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
       VALUES
         (?, ?, ?, ?, 'RL Admin A', 'ADMIN', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'RL Admin B', 'ADMIN', 'Europe/London', 1, ?, ?)`,
      [userAId, orgId, userAEmail, passwordHash, now, now, userBId, orgId, userBEmail, passwordHash, now, now],
    );
  });

  afterAll(async () => {
    const redis = getRedisClient();
    const pool = getDbPool();

    // Clean up all Redis keys created by this test suite
    const patternKeys = [
      ...(await redis.keys(`ratelimit:auth_fail:*:${hashRateLimitIdentifier(userAEmail)}`)),
      ...(await redis.keys(`ratelimit:auth_fail:*:${hashRateLimitIdentifier(userBEmail)}`)),
      ...(await redis.keys(`ratelimit:app:user:${userAId}`)),
      ...(await redis.keys(`ratelimit:app:user:${userBId}`)),
      ...(await redis.keys(`ratelimit:heavy:*:${userAId}`)),
      ...(await redis.keys(`ratelimit:heavy:*:${userBId}`)),
      ...testRedisKeysToClean,
    ];
    if (patternKeys.length > 0) {
      await redis.del(...patternKeys);
    }

    await pool.execute('DELETE FROM export_jobs WHERE organisation_id = ?', [orgId]);
    await pool.execute('DELETE FROM audit_logs WHERE organisation_id = ?', [orgId]);
    await pool.execute('DELETE FROM users WHERE organisation_id = ?', [orgId]);
    await pool.execute('DELETE FROM organisations WHERE id = ?', [orgId]);

    await closeS3Client();
    await closeRedisClient();
    await closeDbPool();
  });

  it('supports atomic consume, read-only peek, and reset on real Redis 8 without extending lockout on retries', async () => {
    const key = `ratelimit:test:unit:${runSuffix}`;
    testRedisKeysToClean.push(key);

    // Peek on empty key never consumes
    const peek0 = await peekSlidingWindowRateLimit({ key, limit: 2, windowMs: 60_000 });
    expect(peek0.allowed).toBe(true);
    expect(peek0.remaining).toBe(2);

    const c1 = await consumeSlidingWindowRateLimit({ key, limit: 2, windowMs: 60_000 });
    expect(c1.allowed).toBe(true);
    expect(c1.remaining).toBe(1);

    const peek1 = await peekSlidingWindowRateLimit({ key, limit: 2, windowMs: 60_000 });
    expect(peek1.allowed).toBe(true);
    expect(peek1.remaining).toBe(1);

    const c2 = await consumeSlidingWindowRateLimit({ key, limit: 2, windowMs: 60_000 });
    expect(c2.allowed).toBe(true);
    expect(c2.remaining).toBe(0);

    // 3rd attempt blocked and peek also reports blocked
    const c3 = await consumeSlidingWindowRateLimit({ key, limit: 2, windowMs: 60_000 });
    expect(c3.allowed).toBe(false);
    expect(c3.retryAfterSec).toBeGreaterThanOrEqual(1);

    const peekBlocked = await peekSlidingWindowRateLimit({ key, limit: 2, windowMs: 60_000 });
    expect(peekBlocked.allowed).toBe(false);
    expect(peekBlocked.remaining).toBe(0);

    // Reset clears the bucket immediately
    await resetRateLimitKey(key);
    const peekAfterReset = await peekSlidingWindowRateLimit({ key, limit: 2, windowMs: 60_000 });
    expect(peekAfterReset.allowed).toBe(true);
    expect(peekAfterReset.remaining).toBe(2);
  });

  it('enforces per-(IP + email) failed-login lockout through Nginx multi-API, isolates sibling accounts, and resets on success', async () => {
    // 10 consecutive bad passwords for userA through Nginx (hitting api-1 & api-2)
    for (let i = 0; i < 10; i += 1) {
      const res = await fetch(`${NGINX_BASE_URL}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: userAEmail, password: 'WrongPassword!' }),
      });
      expect(res.status).toBe(401);
    }

    // 11th attempt for userA — even with the CORRECT password — is blocked with 429 before bcrypt
    const lockedRes = await fetch(`${NGINX_BASE_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userAEmail, password }),
    });
    expect(lockedRes.status).toBe(429);
    expect(lockedRes.headers.get('x-ratelimit-limit')).toBe('10');
    expect(lockedRes.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(lockedRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const lockedBody = (await lockedRes.json()) as { error: { code: string; message: string } };
    expect(lockedBody.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(lockedBody.error.message).toMatch(/Please try again in \d+ minutes?\.$/);
    expect(lockedBody.error.message).not.toMatch(/\d+s\b/);

    // Sibling userB on the exact same client IP is NOT affected by userA's lockout
    // Send 2 bad passwords for userB, then 1 valid login -> should succeed and reset userB's streak
    for (let i = 0; i < 2; i += 1) {
      const badB = await fetch(`${NGINX_BASE_URL}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: userBEmail, password: 'WrongPassword!' }),
      });
      expect(badB.status).toBe(401);
    }

    const okB = await fetch(`${NGINX_BASE_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userBEmail, password }),
    });
    expect(okB.status).toBe(200);
    const okBBody = (await okB.json()) as { token: string };
    expect(okBBody.token).toBeTruthy();

    // Verify Redis failed-login key for userB was cleared on success
    const redis = getRedisClient();
    await new Promise((r) => setTimeout(r, 100));
    const userBFailKeys = await redis.keys(
      `ratelimit:auth_fail:*:${hashRateLimitIdentifier(userBEmail)}`,
    );
    expect(userBFailKeys).toHaveLength(0);
  });

  it('emits per-user X-RateLimit-* headers on /api/v1/* and enforces heavy export sub-limit (10/min) per user through Nginx', async () => {
    // Log in userB through Nginx
    const loginRes = await fetch(`${NGINX_BASE_URL}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userBEmail, password }),
    });
    expect(loginRes.status).toBe(200);
    const { token: tokenB } = (await loginRes.json()) as { token: string };

    // Authenticated GET /api/v1/auth/me exposes per-user X-RateLimit-* headers (300/min)
    const meRes = await fetch(`${NGINX_BASE_URL}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get('x-ratelimit-limit')).toBe('300');
    expect(Number(meRes.headers.get('x-ratelimit-remaining'))).toBeLessThan(300);
    expect(Number(meRes.headers.get('x-ratelimit-reset'))).toBeGreaterThan(0);

    // Trigger 10 export jobs (heavy_export limit = 10/min) -> all 10 succeed (202)
    for (let i = 0; i < 10; i += 1) {
      const expRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/exports`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenB}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      expect(expRes.status).toBe(202);
      expect(expRes.headers.get('x-ratelimit-limit')).toBe('10');
    }

    // 11th export for userB within 60s returns 429 RATE_LIMIT_EXCEEDED
    const blockedExp = await fetch(`${NGINX_BASE_URL}/api/v1/claims/exports`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenB}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(blockedExp.status).toBe(429);
    expect(blockedExp.headers.get('x-ratelimit-limit')).toBe('10');
    expect(blockedExp.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(blockedExp.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const blockedExpBody = (await blockedExp.json()) as { error: { code: string } };
    expect(blockedExpBody.error.code).toBe('RATE_LIMIT_EXCEEDED');

    // Health and metrics endpoints remain exempt (no X-RateLimit-* headers) and record 429 metrics
    const liveRes = await fetch(`${NGINX_BASE_URL}/health/live`);
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get('x-ratelimit-limit')).toBeNull();

    const readyRes = await fetch(`${NGINX_BASE_URL}/health/ready`);
    expect(readyRes.status).toBe(200);
    expect(readyRes.headers.get('x-ratelimit-limit')).toBeNull();

    const metricsRes = await fetch(`${NGINX_BASE_URL}/metrics`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get('x-ratelimit-limit')).toBeNull();
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain('heron_claims_rate_limit_exceeded_total');
  });

  it('enforces per-IP login ceiling, per-user general API limit (office NAT isolation), and invalid Public API key IP brute-force guard against real Redis', async () => {
    // Use isolated RFC 5737 TEST-NET-2 IPs via X-Forwarded-For (honored via trust proxy: 1)
    const loginTestIp = `198.51.100.${(parseInt(runSuffix.slice(-2), 16) % 200) + 10}`;
    const natOfficeIp = `198.51.100.${(parseInt(runSuffix.slice(-2), 16) % 200) + 11}`;
    const invalidKeyIp = `198.51.100.${(parseInt(runSuffix.slice(-2), 16) % 200) + 12}`;
    testRedisKeysToClean.push(
      `ratelimit:auth_ip:${loginTestIp}`,
      `ratelimit:app:ip:${natOfficeIp}`,
      `ratelimit:public_invalid_ip:${invalidKeyIp}`,
    );

    const prevLoginIpLimit = process.env.AUTH_LOGIN_IP_LIMIT_PER_MIN;
    const prevAppUserLimit = process.env.APP_API_RATE_LIMIT_PER_MIN;
    const prevInvalidKeyLimit = process.env.PUBLIC_API_INVALID_KEY_LIMIT_PER_MIN;

    try {
      // 1. Login IP ceiling (set to 3/min in-process for deterministic fast verification)
      process.env.AUTH_LOGIN_IP_LIMIT_PER_MIN = '3';
      resetEnvCache();
      expect(getEnv().AUTH_LOGIN_IP_LIMIT_PER_MIN).toBe(3);

      for (let i = 0; i < 3; i += 1) {
        const res = await request(app)
          .post('/api/v1/auth/login')
          .set('X-Forwarded-For', loginTestIp)
          .send({ email: `nonexistent-${i}-${runSuffix}@example.test`, password: 'bad' });
        expect(res.status).toBe(401);
        testRedisKeysToClean.push(
          `ratelimit:auth_fail:${loginTestIp}:${hashRateLimitIdentifier(`nonexistent-${i}-${runSuffix}@example.test`)}`,
        );
      }

      const ipBlocked = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', loginTestIp)
        .send({ email: userBEmail, password });
      expect(ipBlocked.status).toBe(429);
      expect(ipBlocked.headers['x-ratelimit-limit']).toBe('3');
      expect(Number(ipBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // 2. Per-user App API limit with shared office NAT IP:
      // Clear userA/userB buckets first, then enforce 3 req/min per user
      await resetRateLimitKey(`ratelimit:app:user:${userAId}`);
      await resetRateLimitKey(`ratelimit:app:user:${userBId}`);
      await resetRateLimitKey(`ratelimit:auth_fail:${natOfficeIp}:${hashRateLimitIdentifier(userAEmail)}`);
      process.env.AUTH_LOGIN_IP_LIMIT_PER_MIN = '60';
      process.env.APP_API_RATE_LIMIT_PER_MIN = '3';
      resetEnvCache();

      const loginA = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', natOfficeIp)
        .send({ email: userAEmail, password });
      expect(loginA.status).toBe(200);
      const tokenA = (loginA.body as { token: string }).token;

      const loginB = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', natOfficeIp)
        .send({ email: userBEmail, password });
      expect(loginB.status).toBe(200);
      const tokenB = (loginB.body as { token: string }).token;
      testRedisKeysToClean.push(`ratelimit:auth_ip:${natOfficeIp}`);

      // Exhaust userA's 3 req/min quota from natOfficeIp
      for (let i = 0; i < 3; i += 1) {
        const res = await request(app)
          .get('/api/v1/auth/me')
          .set('X-Forwarded-For', natOfficeIp)
          .set('Authorization', `Bearer ${tokenA}`);
        expect(res.status).toBe(200);
        expect(res.headers['x-ratelimit-limit']).toBe('3');
      }

      const userABlocked = await request(app)
        .get('/api/v1/auth/me')
        .set('X-Forwarded-For', natOfficeIp)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(userABlocked.status).toBe(429);
      expect(userABlocked.body.error.code).toBe('RATE_LIMIT_EXCEEDED');

      // userB behind the EXACT SAME office NAT IP still succeeds!
      const userBAllowed = await request(app)
        .get('/api/v1/auth/me')
        .set('X-Forwarded-For', natOfficeIp)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(userBAllowed.status).toBe(200);
      expect(userBAllowed.headers['x-ratelimit-limit']).toBe('3');

      // 3. Public API invalid-key IP brute-force protection (set to 4/min in-process)
      process.env.PUBLIC_API_INVALID_KEY_LIMIT_PER_MIN = '4';
      resetEnvCache();

      for (let i = 0; i < 4; i += 1) {
        const res = await request(app)
          .get('/public/v1/claims')
          .set('X-Forwarded-For', invalidKeyIp)
          .set('Authorization', `Bearer hc_live_0000000000000000000000000000000${i}`);
        expect(res.status).toBe(401);
      }

      const invalidBlocked = await request(app)
        .get('/public/v1/claims')
        .set('X-Forwarded-For', invalidKeyIp)
        .set('Authorization', 'Bearer hc_live_99999999999999999999999999999999');
      expect(invalidBlocked.status).toBe(429);
      expect(invalidBlocked.headers['x-ratelimit-limit']).toBe('4');
      expect(Number(invalidBlocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(invalidBlocked.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    } finally {
      if (prevLoginIpLimit === undefined) delete process.env.AUTH_LOGIN_IP_LIMIT_PER_MIN;
      else process.env.AUTH_LOGIN_IP_LIMIT_PER_MIN = prevLoginIpLimit;

      if (prevAppUserLimit === undefined) delete process.env.APP_API_RATE_LIMIT_PER_MIN;
      else process.env.APP_API_RATE_LIMIT_PER_MIN = prevAppUserLimit;

      if (prevInvalidKeyLimit === undefined) delete process.env.PUBLIC_API_INVALID_KEY_LIMIT_PER_MIN;
      else process.env.PUBLIC_API_INVALID_KEY_LIMIT_PER_MIN = prevInvalidKeyLimit;

      resetEnvCache();
    }
  });
});
