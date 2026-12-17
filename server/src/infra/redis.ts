import { Redis } from 'ioredis';
import { getEnv } from '../config/env.js';

let healthRedis: Redis | null = null;

export function getRedisClient(): Redis {
  if (!healthRedis) {
    const env = getEnv();
    healthRedis = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 2000,
      retryStrategy: (times: number) => Math.min(times * 200, 2000),
      lazyConnect: false,
    });
    healthRedis.on('error', () => {
      // Errors are surfaced on individual commands & /health/ready checks
    });
  }
  return healthRedis;
}

/**
 * Returns the shared Redis client once ready. If the client is still completing its
 * initial TCP handshake (`connecting` / `connect` / `wait`), awaits `ready` up to
 * `timeoutMs` so the first request after process boot does not fail with
 * "Stream isn't writeable and enableOfflineQueue options is false".
 */
export async function getReadyRedisClient(timeoutMs = 1500): Promise<Redis> {
  const redis = getRedisClient();
  if (redis.status === 'ready') {
    return redis;
  }
  if (redis.status !== 'connecting' && redis.status !== 'connect' && redis.status !== 'wait') {
    return redis;
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      redis.off('ready', onReady);
      redis.off('error', onError);
      redis.off('end', onEnd);
      if (err) reject(err);
      else resolve();
    };
    const onReady = () => finish();
    const onError = (err: Error) => finish(err);
    const onEnd = () => finish(new Error('Redis connection ended before becoming ready'));
    const timer = setTimeout(
      () => finish(new Error(`Timed out waiting ${timeoutMs}ms for Redis ready`)),
      timeoutMs,
    );

    redis.once('ready', onReady);
    redis.once('error', onError);
    redis.once('end', onEnd);
  });

  return redis;
}

export interface BullMqRedisConnection {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  maxRetriesPerRequest: null;
}

export function getBullMqConnectionOptions(): BullMqRedisConnection {
  const env = getEnv();
  const parsed = new URL(env.REDIS_URL);
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath.length > 0 ? Number.parseInt(dbPath, 10) : undefined;
  return {
    host: parsed.hostname || 'redis',
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: db !== undefined && Number.isInteger(db) ? db : undefined,
    maxRetriesPerRequest: null,
  };
}

export async function closeRedisClient(): Promise<void> {
  if (healthRedis) {
    const current = healthRedis;
    healthRedis = null;
    try {
      await current.quit();
    } catch {
      current.disconnect();
    }
  }
}
