import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { getEnv } from '../../config/env.js';
import { generateWebhookSecret } from '../../domain/apiKeyUtils.js';
import type { WebhookEvent } from '../../domain/enums.js';
import { createWebhookSchema, updateWebhookSchema } from '../../domain/schemas.js';
import { SsrfValidationError, validateWebhookUrl } from '../../domain/ssrf.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { badRequest, notFound } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';

interface WebhookRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  url: string;
  events_json: string | WebhookEvent[];
  is_active: number | boolean;
  created_by_user_id: string;
  created_by_user_name: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface WebhookDto {
  id: string;
  organisationId: string;
  url: string;
  events: WebhookEvent[];
  isActive: boolean;
  secretHint: string;
  createdByUserId: string;
  createdByUserName: string | null;
  createdAt: string;
  updatedAt: string;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function parseEvents(raw: string | WebhookEvent[]): WebhookEvent[] {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WebhookEvent[]) : [];
  } catch {
    return [];
  }
}

function toWebhookDto(row: WebhookRow): WebhookDto {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    url: row.url,
    events: parseEvents(row.events_json),
    isActive: Boolean(row.is_active),
    secretHint: 'whsec_••••••••',
    createdByUserId: row.created_by_user_id,
    createdByUserName: row.created_by_user_name ?? null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function assertSafeWebhookUrl(url: string): Promise<string> {
  const env = getEnv();
  try {
    const { parsedUrl } = await validateWebhookUrl(url, {
      allowPrivateNetworks: env.WEBHOOK_ALLOW_PRIVATE_NETWORKS,
      requireDnsResolution: false,
    });
    return parsedUrl.toString();
  } catch (err) {
    if (err instanceof SsrfValidationError) {
      throw badRequest(err.code, err.message);
    }
    throw badRequest('INVALID_WEBHOOK_URL', 'Webhook URL is invalid');
  }
}

export function createWebhooksRouter(): Router {
  const router = Router();

  router.use(requireAuth, requireRoles('ADMIN'));

  // GET /api/v1/webhooks — List organisation webhooks (never returns signing secret)
  router.get('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const pool = getDbPool();

    const [rows] = await pool.execute<WebhookRow[]>(
      `SELECT
         w.id, w.organisation_id, w.url, w.events_json, w.is_active,
         w.created_by_user_id, u.full_name AS created_by_user_name,
         w.created_at, w.updated_at
       FROM webhooks w
       LEFT JOIN users u ON u.id = w.created_by_user_id
       WHERE w.organisation_id = ?
       ORDER BY w.created_at DESC, w.id DESC`,
      [auth.organisationId],
    );

    res.status(200).json({
      data: rows.map(toWebhookDto),
    });
  });

  // POST /api/v1/webhooks — Create SSRF-validated webhook and return signing secret ONCE
  router.post('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const input = createWebhookSchema.parse(req.body);
    const validatedUrl = await assertSafeWebhookUrl(input.url);

    const id = generateUuidV7();
    const signingSecret = generateWebhookSecret();
    const now = new Date();
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      await conn.execute(
        `INSERT INTO webhooks (
           id, organisation_id, url, secret, events_json, is_active,
           created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          auth.organisationId,
          validatedUrl,
          signingSecret,
          JSON.stringify(input.events),
          input.isActive ? 1 : 0,
          auth.userId,
          now,
          now,
        ],
      );

      // Never store signing secret in audit_logs
      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'WEBHOOK',
        entityId: id,
        action: 'WEBHOOK_CREATED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: null,
          after: {
            url: validatedUrl,
            events: input.events,
            isActive: input.isActive,
          },
        },
      });

      await conn.commit();

      const [rows] = await pool.execute<WebhookRow[]>(
        `SELECT
           w.id, w.organisation_id, w.url, w.events_json, w.is_active,
           w.created_by_user_id, u.full_name AS created_by_user_name,
           w.created_at, w.updated_at
         FROM webhooks w
         LEFT JOIN users u ON u.id = w.created_by_user_id
         WHERE w.id = ? AND w.organisation_id = ?
         LIMIT 1`,
        [id, auth.organisationId],
      );

      res.status(201).json({
        webhook: toWebhookDto(rows[0]!),
        signingSecret,
      });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  // PATCH /api/v1/webhooks/:id — Update URL (re-validated for SSRF), events, or active state
  router.patch('/:id', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const webhookId = String(req.params.id ?? '');
    const input = updateWebhookSchema.parse(req.body);
    const validatedUrl = input.url !== undefined ? await assertSafeWebhookUrl(input.url) : undefined;

    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute<WebhookRow[]>(
        `SELECT
           w.id, w.organisation_id, w.url, w.events_json, w.is_active,
           w.created_by_user_id, u.full_name AS created_by_user_name,
           w.created_at, w.updated_at
         FROM webhooks w
         LEFT JOIN users u ON u.id = w.created_by_user_id
         WHERE w.id = ? AND w.organisation_id = ?
         LIMIT 1
         FOR UPDATE OF w`,
        [webhookId, auth.organisationId],
      );

      const current = rows[0];
      if (!current) {
        throw notFound('WEBHOOK_NOT_FOUND', 'Webhook not found');
      }

      const setClauses: string[] = [];
      const values: Array<string | number | Date> = [];
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};

      if (validatedUrl !== undefined && validatedUrl !== current.url) {
        before.url = current.url;
        after.url = validatedUrl;
        setClauses.push('url = ?');
        values.push(validatedUrl);
      }

      const currentEvents = parseEvents(current.events_json);
      if (
        input.events !== undefined &&
        JSON.stringify([...currentEvents].sort()) !== JSON.stringify([...input.events].sort())
      ) {
        before.events = currentEvents;
        after.events = input.events;
        setClauses.push('events_json = ?');
        values.push(JSON.stringify(input.events));
      }

      const currentActive = Boolean(current.is_active);
      if (input.isActive !== undefined && input.isActive !== currentActive) {
        before.isActive = currentActive;
        after.isActive = input.isActive;
        setClauses.push('is_active = ?');
        values.push(input.isActive ? 1 : 0);
      }

      if (setClauses.length > 0) {
        const now = new Date();
        setClauses.push('updated_at = ?');
        values.push(now, current.id, auth.organisationId);

        await conn.execute(
          `UPDATE webhooks
           SET ${setClauses.join(', ')}
           WHERE id = ? AND organisation_id = ?`,
          values,
        );

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'WEBHOOK',
          entityId: current.id,
          action: 'WEBHOOK_UPDATED',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: { before, after },
        });
      }

      const [updatedRows] = await conn.execute<WebhookRow[]>(
        `SELECT
           w.id, w.organisation_id, w.url, w.events_json, w.is_active,
           w.created_by_user_id, u.full_name AS created_by_user_name,
           w.created_at, w.updated_at
         FROM webhooks w
         LEFT JOIN users u ON u.id = w.created_by_user_id
         WHERE w.id = ? AND w.organisation_id = ?
         LIMIT 1`,
        [current.id, auth.organisationId],
      );

      await conn.commit();

      res.status(200).json({
        webhook: toWebhookDto(updatedRows[0]!),
      });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  // DELETE /api/v1/webhooks/:id — Tenant-scoped transactional delete (child deliveries first)
  router.delete('/:id', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const webhookId = String(req.params.id ?? '');
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute<WebhookRow[]>(
        `SELECT
           w.id, w.organisation_id, w.url, w.events_json, w.is_active,
           w.created_by_user_id, NULL AS created_by_user_name,
           w.created_at, w.updated_at
         FROM webhooks w
         WHERE w.id = ? AND w.organisation_id = ?
         LIMIT 1
         FOR UPDATE OF w`,
        [webhookId, auth.organisationId],
      );

      const current = rows[0];
      if (!current) {
        throw notFound('WEBHOOK_NOT_FOUND', 'Webhook not found');
      }

      // Delete child deliveries first (fk_wd_webhook has no ON DELETE CASCADE)
      await conn.execute(
        `DELETE FROM webhook_deliveries
         WHERE webhook_id = ? AND organisation_id = ?`,
        [current.id, auth.organisationId],
      );

      await conn.execute(
        `DELETE FROM webhooks
         WHERE id = ? AND organisation_id = ?`,
        [current.id, auth.organisationId],
      );

      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'WEBHOOK',
        entityId: current.id,
        action: 'WEBHOOK_DELETED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: {
            url: current.url,
            events: parseEvents(current.events_json),
            isActive: Boolean(current.is_active),
          },
          after: null,
        },
      });

      await conn.commit();

      res.status(200).json({ deleted: true });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  return router;
}
