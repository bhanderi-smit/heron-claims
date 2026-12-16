import type { NextFunction, Request, Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { API_KEY_PREFIX, hashApiKey } from '../../domain/apiKeyUtils.js';
import type { ApiKeyAccessLevel } from '../../domain/enums.js';
import { getDbPool } from '../../infra/db.js';
import { consumeApiKeyRateLimit } from '../../infra/rateLimiter.js';
import { getRedisClient } from '../../infra/redis.js';
import { forbidden, tooManyRequests, unauthorized } from '../errors.js';

interface ApiKeyAuthRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  name: string;
  key_prefix: string;
  access_level: ApiKeyAccessLevel;
  rate_limit_per_min: number;
  last_used_at: Date | string | null;
  revoked_at: Date | string | null;
}

function touchApiKeyLastUsedNonBlocking(apiKeyId: string, hadLastUsed: boolean): void {
  const updateDb = () => {
    const pool = getDbPool();
    void pool
      .execute(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`, [new Date(), apiKeyId])
      .catch(() => {
        // Non-blocking telemetry update; never fail partner requests
      });
  };

  if (!hadLastUsed) {
    updateDb();
    return;
  }

  // Throttle DB writes to at most once per 60s across api-1/api-2 via Redis SET NX EX
  const redis = getRedisClient();
  void redis
    .set(`apikey:lastused:${apiKeyId}`, '1', 'EX', 60, 'NX')
    .then((acquired) => {
      if (acquired === 'OK') {
        updateDb();
      }
    })
    .catch(() => {
      // Ignore transient Redis throttle error
    });
}

export async function requirePublicApiKey(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw unauthorized('UNAUTHORIZED', 'Missing or invalid Authorization Bearer API key');
  }

  const rawKey = header.slice('Bearer '.length).trim();
  if (!rawKey || !rawKey.startsWith(API_KEY_PREFIX)) {
    throw unauthorized('INVALID_API_KEY', 'Invalid API key format');
  }

  const keyHash = hashApiKey(rawKey);
  const pool = getDbPool();
  const [rows] = await pool.execute<ApiKeyAuthRow[]>(
    `SELECT
       id, organisation_id, name, key_prefix, access_level,
       rate_limit_per_min, last_used_at, revoked_at
     FROM api_keys
     WHERE key_hash = ?
     LIMIT 1`,
    [keyHash],
  );

  const keyRow = rows[0];
  if (!keyRow) {
    throw unauthorized('INVALID_API_KEY', 'Invalid API key');
  }

  if (keyRow.revoked_at !== null) {
    throw unauthorized('API_KEY_REVOKED', 'API key has been revoked');
  }

  const limitPerMin = Math.max(1, Number(keyRow.rate_limit_per_min));
  const rateLimit = await consumeApiKeyRateLimit(keyRow.id, limitPerMin);

  res.setHeader('X-RateLimit-Limit', String(rateLimit.limit));
  res.setHeader('X-RateLimit-Remaining', String(rateLimit.remaining));
  res.setHeader('X-RateLimit-Reset', String(rateLimit.resetEpochSec));

  if (!rateLimit.allowed) {
    res.setHeader('Retry-After', String(rateLimit.retryAfterSec));
    throw tooManyRequests(
      'RATE_LIMIT_EXCEEDED',
      `Rate limit of ${rateLimit.limit} requests per minute exceeded. Retry after ${rateLimit.retryAfterSec}s.`,
    );
  }

  req.publicAuth = {
    apiKeyId: keyRow.id,
    organisationId: keyRow.organisation_id,
    name: keyRow.name,
    keyPrefix: keyRow.key_prefix,
    accessLevel: keyRow.access_level,
    rateLimitPerMin: limitPerMin,
  };

  touchApiKeyLastUsedNonBlocking(keyRow.id, keyRow.last_used_at !== null);

  next();
}

export function requireApiKeyScope(requiredScope: ApiKeyAccessLevel) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.publicAuth) {
      throw unauthorized();
    }
    if (requiredScope === 'READ_WRITE' && req.publicAuth.accessLevel !== 'READ_WRITE') {
      throw forbidden(
        'INSUFFICIENT_API_KEY_SCOPE',
        'This endpoint requires a READ_WRITE API key',
      );
    }
    next();
  };
}
