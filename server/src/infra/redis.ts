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
