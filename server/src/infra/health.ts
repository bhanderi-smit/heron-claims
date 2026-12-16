import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { getEnv } from '../config/env.js';
import { getDbPool } from './db.js';
import { getRedisClient } from './redis.js';
import { getS3Client } from './s3.js';

export type CheckStatus = 'ok' | 'error';

export interface ReadinessResult {
  ready: boolean;
  body: {
    status: 'ready' | 'not_ready';
    instanceId: string;
    checks: {
      mysql: CheckStatus;
      redis: CheckStatus;
      s3: CheckStatus;
    };
  };
}

const PROBE_TIMEOUT_MS = 2000;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Probe timeout after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkMysql(): Promise<CheckStatus> {
  try {
    const pool = getDbPool();
    await withTimeout(pool.query('SELECT 1'), PROBE_TIMEOUT_MS);
    return 'ok';
  } catch {
    return 'error';
  }
}

async function checkRedis(): Promise<CheckStatus> {
  try {
    const redis = getRedisClient();
    const pong = await withTimeout(redis.ping(), PROBE_TIMEOUT_MS);
    return pong === 'PONG' ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

async function checkS3(): Promise<CheckStatus> {
  try {
    const env = getEnv();
    const s3 = getS3Client();
    await withTimeout(
      s3.send(new HeadBucketCommand({ Bucket: env.S3_BUCKET }), {
        abortSignal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      }),
      PROBE_TIMEOUT_MS,
    );
    return 'ok';
  } catch {
    return 'error';
  }
}

export async function checkReadiness(): Promise<ReadinessResult> {
  const env = getEnv();
  const [mysql, redis, s3] = await Promise.all([checkMysql(), checkRedis(), checkS3()]);
  const ready = mysql === 'ok' && redis === 'ok' && s3 === 'ok';
  return {
    ready,
    body: {
      status: ready ? 'ready' : 'not_ready',
      instanceId: env.INSTANCE_ID,
      checks: { mysql, redis, s3 },
    },
  };
}
