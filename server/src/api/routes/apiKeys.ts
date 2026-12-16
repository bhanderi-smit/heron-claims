import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { getEnv } from '../../config/env.js';
import { generateApiKey } from '../../domain/apiKeyUtils.js';
import type { ApiKeyAccessLevel } from '../../domain/enums.js';
import { createApiKeySchema } from '../../domain/schemas.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { notFound } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';

interface ApiKeyRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  name: string;
  key_prefix: string;
  access_level: ApiKeyAccessLevel;
  rate_limit_per_min: number;
  last_used_at: Date | string | null;
  revoked_at: Date | string | null;
  created_by_user_id: string;
  created_by_user_name: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ApiKeyDto {
  id: string;
  organisationId: string;
  name: string;
  keyPrefix: string;
  accessLevel: ApiKeyAccessLevel;
  rateLimitPerMin: number;
  lastUsedAt: string | null;
  revokedAt: string | null;
  isActive: boolean;
  createdByUserId: string;
  createdByUserName: string | null;
  createdAt: string;
  updatedAt: string;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function toApiKeyDto(row: ApiKeyRow): ApiKeyDto {
  const revokedAt = row.revoked_at ? toIso(row.revoked_at) : null;
  return {
    id: row.id,
    organisationId: row.organisation_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    accessLevel: row.access_level,
    rateLimitPerMin: Number(row.rate_limit_per_min),
    lastUsedAt: row.last_used_at ? toIso(row.last_used_at) : null,
    revokedAt,
    isActive: revokedAt === null,
    createdByUserId: row.created_by_user_id,
    createdByUserName: row.created_by_user_name ?? null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function createApiKeysRouter(): Router {
  const router = Router();

  router.use(requireAuth, requireRoles('ADMIN'));

  // GET /api/v1/api-keys — List organisation API keys (never returns raw key or hash)
  router.get('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const pool = getDbPool();

    const [rows] = await pool.execute<ApiKeyRow[]>(
      `SELECT
         ak.id, ak.organisation_id, ak.name, ak.key_prefix, ak.access_level,
         ak.rate_limit_per_min, ak.last_used_at, ak.revoked_at,
         ak.created_by_user_id, u.full_name AS created_by_user_name,
         ak.created_at, ak.updated_at
       FROM api_keys ak
       LEFT JOIN users u ON u.id = ak.created_by_user_id
       WHERE ak.organisation_id = ?
       ORDER BY ak.created_at DESC, ak.id DESC`,
      [auth.organisationId],
    );

    res.status(200).json({
      data: rows.map(toApiKeyDto),
    });
  });

  // POST /api/v1/api-keys — Create API key and return raw hc_live_* key ONCE
  router.post('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const input = createApiKeySchema.parse(req.body);
    const env = getEnv();
    const rateLimitPerMin = input.rateLimitPerMin ?? env.PUBLIC_API_RATE_LIMIT_PER_MIN;

    const generated = generateApiKey();
    const id = generateUuidV7();
    const now = new Date();

    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      await conn.execute(
        `INSERT INTO api_keys (
           id, organisation_id, name, key_prefix, key_hash, access_level,
           rate_limit_per_min, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          auth.organisationId,
          input.name,
          generated.keyPrefix,
          generated.keyHash,
          input.accessLevel,
          rateLimitPerMin,
          auth.userId,
          now,
          now,
        ],
      );

      // Never store rawKey or keyHash in audit_logs
      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'API_KEY',
        entityId: id,
        action: 'API_KEY_CREATED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: null,
          after: {
            name: input.name,
            keyPrefix: generated.keyPrefix,
            accessLevel: input.accessLevel,
            rateLimitPerMin,
          },
        },
      });

      await conn.commit();

      const [rows] = await pool.execute<ApiKeyRow[]>(
        `SELECT
           ak.id, ak.organisation_id, ak.name, ak.key_prefix, ak.access_level,
           ak.rate_limit_per_min, ak.last_used_at, ak.revoked_at,
           ak.created_by_user_id, u.full_name AS created_by_user_name,
           ak.created_at, ak.updated_at
         FROM api_keys ak
         LEFT JOIN users u ON u.id = ak.created_by_user_id
         WHERE ak.id = ? AND ak.organisation_id = ?
         LIMIT 1`,
        [id, auth.organisationId],
      );

      res.status(201).json({
        apiKey: toApiKeyDto(rows[0]!),
        rawKey: generated.rawKey,
      });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  // POST /api/v1/api-keys/:id/revoke — Revoke an API key immediately (404 cross-org)
  router.post('/:id/revoke', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const keyId = String(req.params.id ?? '');
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute<ApiKeyRow[]>(
        `SELECT
           ak.id, ak.organisation_id, ak.name, ak.key_prefix, ak.access_level,
           ak.rate_limit_per_min, ak.last_used_at, ak.revoked_at,
           ak.created_by_user_id, u.full_name AS created_by_user_name,
           ak.created_at, ak.updated_at
         FROM api_keys ak
         LEFT JOIN users u ON u.id = ak.created_by_user_id
         WHERE ak.id = ? AND ak.organisation_id = ?
         LIMIT 1
         FOR UPDATE OF ak`,
        [keyId, auth.organisationId],
      );

      const current = rows[0];
      if (!current) {
        throw notFound('API_KEY_NOT_FOUND', 'API key not found');
      }

      if (current.revoked_at === null) {
        const now = new Date();
        await conn.execute(
          `UPDATE api_keys
           SET revoked_at = ?, updated_at = ?
           WHERE id = ? AND organisation_id = ?`,
          [now, now, current.id, auth.organisationId],
        );

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'API_KEY',
          entityId: current.id,
          action: 'API_KEY_REVOKED',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: {
            before: { revokedAt: null },
            after: {
              revokedAt: now.toISOString(),
              name: current.name,
              keyPrefix: current.key_prefix,
            },
          },
        });
      }

      const [updatedRows] = await conn.execute<ApiKeyRow[]>(
        `SELECT
           ak.id, ak.organisation_id, ak.name, ak.key_prefix, ak.access_level,
           ak.rate_limit_per_min, ak.last_used_at, ak.revoked_at,
           ak.created_by_user_id, u.full_name AS created_by_user_name,
           ak.created_at, ak.updated_at
         FROM api_keys ak
         LEFT JOIN users u ON u.id = ak.created_by_user_id
         WHERE ak.id = ? AND ak.organisation_id = ?
         LIMIT 1`,
        [current.id, auth.organisationId],
      );

      await conn.commit();

      res.status(200).json({
        apiKey: toApiKeyDto(updatedRows[0]!),
      });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  return router;
}
