import crypto from 'node:crypto';
import { getRedisClient } from './redis.js';

export const RATE_LIMIT_WINDOW_MS = 60_000;

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetEpochSec: number;
  retryAfterSec: number;
}

/**
 * Atomic sliding-window rate limiter implemented in Redis Lua (ZSET).
 * - Evicts entries older than (nowMs - windowMs).
 * - If ZCARD >= limit, rejects WITHOUT adding a new entry (so throttled retries
 *   never extend the lockout window) and computes Retry-After from oldest entry.
 * - Otherwise inserts `member` at score `nowMs` and refreshes TTL.
 */
const SLIDING_WINDOW_LUA = `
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

export async function consumeApiKeyRateLimit(
  apiKeyId: string,
  limitPerMin: number,
  windowMs: number = RATE_LIMIT_WINDOW_MS,
): Promise<RateLimitResult> {
  const redis = getRedisClient();
  const key = `ratelimit:apikey:${apiKeyId}`;
  const nowMs = Date.now();
  const member = `${nowMs}:${crypto.randomBytes(6).toString('hex')}`;

  const rawResult = (await redis.eval(
    SLIDING_WINDOW_LUA,
    1,
    key,
    String(nowMs),
    String(windowMs),
    String(limitPerMin),
    member,
  )) as [number, number, number, number];

  const allowed = Number(rawResult[0]) === 1;
  const remaining = Number(rawResult[1] ?? 0);
  const resetEpochSec = Number(rawResult[2] ?? Math.ceil((nowMs + windowMs) / 1000));
  const retryAfterSec = Number(rawResult[3] ?? 0);

  return {
    allowed,
    limit: limitPerMin,
    remaining,
    resetEpochSec,
    retryAfterSec,
  };
}
