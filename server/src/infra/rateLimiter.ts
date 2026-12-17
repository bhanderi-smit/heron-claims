import crypto from 'node:crypto';
import type { Request } from 'express';
import { getEnv } from '../config/env.js';
import { getLogger } from './logger.js';
import { getReadyRedisClient } from './redis.js';

export const RATE_LIMIT_WINDOW_MS = 60_000;

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetEpochSec: number;
  retryAfterSec: number;
  degraded?: boolean;
}

export interface SlidingWindowOptions {
  key: string;
  limit: number;
  windowMs?: number;
  failOpen?: boolean;
}

/**
 * Atomic sliding-window rate limiter implemented in Redis Lua (ZSET).
 * - Evicts entries older than (nowMs - windowMs).
 * - If ZCARD >= limit, rejects WITHOUT adding a new entry (so throttled retries
 *   never extend the lockout window) and computes Retry-After from oldest entry.
 * - Otherwise inserts `member` at score `nowMs` and refreshes TTL.
 */
const SLIDING_WINDOW_CONSUME_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

local windowStart = nowMs - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)

local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = nowMs
  if oldest and #oldest >= 2 then
    oldestScore = tonumber(oldest[2])
  end
  local resetMs = oldestScore + windowMs
  local retryAfterSec = math.max(1, math.ceil((resetMs - nowMs) / 1000))
  local resetSec = math.ceil(resetMs / 1000)
  return {0, 0, resetSec, retryAfterSec}
end

redis.call('ZADD', key, nowMs, member)
redis.call('PEXPIRE', key, windowMs + 1000)

local oldestAfter = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local oldestScoreAfter = nowMs
if oldestAfter and #oldestAfter >= 2 then
  oldestScoreAfter = tonumber(oldestAfter[2])
end
local resetSecAfter = math.ceil((oldestScoreAfter + windowMs) / 1000)
local remaining = math.max(0, limit - (count + 1))

return {1, remaining, resetSecAfter, 0}
`;

/**
 * Read-only sliding-window check implemented in Redis Lua (ZSET).
 * Evicts expired entries and inspects ZCARD without recording a new attempt —
 * used for failure-only lockout counters (e.g. failed login or invalid API key attempts)
 * so legitimate requests never consume a failure slot.
 */
const SLIDING_WINDOW_PEEK_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])

local windowStart = nowMs - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)

local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = nowMs
  if oldest and #oldest >= 2 then
    oldestScore = tonumber(oldest[2])
  end
  local resetMs = oldestScore + windowMs
  local retryAfterSec = math.max(1, math.ceil((resetMs - nowMs) / 1000))
  local resetSec = math.ceil(resetMs / 1000)
  return {0, 0, resetSec, retryAfterSec}
end

local oldestAfter = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local oldestScoreAfter = nowMs
if oldestAfter and #oldestAfter >= 2 then
  oldestScoreAfter = tonumber(oldestAfter[2])
end
local resetSecAfter = math.ceil((oldestScoreAfter + windowMs) / 1000)
local remaining = math.max(0, limit - count)

return {1, remaining, resetSecAfter, 0}
`;

export function normalizeIp(rawIp: string | undefined | null): string {
  if (!rawIp) {
    return 'unknown';
  }
  const trimmed = rawIp.trim();
  if (!trimmed) {
    return 'unknown';
  }
  // Normalize IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 -> 127.0.0.1)
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    return trimmed.slice('::ffff:'.length);
  }
  return trimmed;
}

export function getClientIp(req: Pick<Request, 'ip' | 'socket'>): string {
  return normalizeIp(req.ip || req.socket?.remoteAddress);
}

/**
 * Hashes sensitive rate-limit identifiers (such as user emails) so raw PII
 * is never stored in Redis key names.
 */
export function hashRateLimitIdentifier(value: string): string {
  return crypto.createHash('sha256').update(value.trim().toLowerCase(), 'utf8').digest('hex').slice(0, 32);
}

function buildDegradedAllowResult(limit: number, windowMs: number, nowMs: number): RateLimitResult {
  return {
    allowed: true,
    limit,
    remaining: limit,
    resetEpochSec: Math.ceil((nowMs + windowMs) / 1000),
    retryAfterSec: 0,
    degraded: true,
  };
}

export async function consumeSlidingWindowRateLimit(
  options: SlidingWindowOptions,
): Promise<RateLimitResult> {
  const safeLimit = Math.max(1, Math.floor(options.limit));
  const windowMs = Math.max(1_000, Math.floor(options.windowMs ?? RATE_LIMIT_WINDOW_MS));
  const failOpen = options.failOpen ?? getEnv().RATE_LIMIT_FAIL_OPEN;
  const nowMs = Date.now();

  try {
    const redis = await getReadyRedisClient();
    const member = `${nowMs}:${crypto.randomBytes(6).toString('hex')}`;
    const rawResult = (await redis.eval(
      SLIDING_WINDOW_CONSUME_LUA,
      1,
      options.key,
      String(nowMs),
      String(windowMs),
      String(safeLimit),
      member,
    )) as [number, number, number, number];

    return {
      allowed: Number(rawResult[0]) === 1,
      limit: safeLimit,
      remaining: Number(rawResult[1] ?? 0),
      resetEpochSec: Number(rawResult[2] ?? Math.ceil((nowMs + windowMs) / 1000)),
      retryAfterSec: Number(rawResult[3] ?? 0),
    };
  } catch (err) {
    if (failOpen) {
      getLogger().warn(
        { err, event: 'ratelimit.redis_fail_open', op: 'consume', key: options.key },
        'Redis unavailable during rate-limit consume; failing open',
      );
      return buildDegradedAllowResult(safeLimit, windowMs, nowMs);
    }
    throw err;
  }
}

export async function peekSlidingWindowRateLimit(
  options: SlidingWindowOptions,
): Promise<RateLimitResult> {
  const safeLimit = Math.max(1, Math.floor(options.limit));
  const windowMs = Math.max(1_000, Math.floor(options.windowMs ?? RATE_LIMIT_WINDOW_MS));
  const failOpen = options.failOpen ?? getEnv().RATE_LIMIT_FAIL_OPEN;
  const nowMs = Date.now();

  try {
    const redis = await getReadyRedisClient();
    const rawResult = (await redis.eval(
      SLIDING_WINDOW_PEEK_LUA,
      1,
      options.key,
      String(nowMs),
      String(windowMs),
      String(safeLimit),
    )) as [number, number, number, number];

    return {
      allowed: Number(rawResult[0]) === 1,
      limit: safeLimit,
      remaining: Number(rawResult[1] ?? 0),
      resetEpochSec: Number(rawResult[2] ?? Math.ceil((nowMs + windowMs) / 1000)),
      retryAfterSec: Number(rawResult[3] ?? 0),
    };
  } catch (err) {
    if (failOpen) {
      getLogger().warn(
        { err, event: 'ratelimit.redis_fail_open', op: 'peek', key: options.key },
        'Redis unavailable during rate-limit peek; failing open',
      );
      return buildDegradedAllowResult(safeLimit, windowMs, nowMs);
    }
    throw err;
  }
}

export async function resetRateLimitKey(key: string): Promise<void> {
  try {
    const redis = await getReadyRedisClient();
    await redis.del(key);
  } catch (err) {
    getLogger().warn(
      { err, event: 'ratelimit.reset_failed', key },
      'Failed to reset rate-limit key in Redis',
    );
  }
}

export async function consumeApiKeyRateLimit(
  apiKeyId: string,
  limitPerMin: number,
  windowMs: number = RATE_LIMIT_WINDOW_MS,
): Promise<RateLimitResult> {
  return consumeSlidingWindowRateLimit({
    key: `ratelimit:apikey:${apiKeyId}`,
    limit: limitPerMin,
    windowMs,
  });
}
