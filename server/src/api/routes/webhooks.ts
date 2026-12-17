import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { getEnv } from '../../config/env.js';
import { generateWebhookSecret } from '../../domain/apiKeyUtils.js';
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from '../../domain/cursor.js';
import type { WebhookDeliveryStatus, WebhookEvent } from '../../domain/enums.js';
import {
  createWebhookSchema,
  listWebhookDeliveriesQuerySchema,
  updateWebhookSchema,
} from '../../domain/schemas.js';
import { SsrfValidationError, validateWebhookUrl } from '../../domain/ssrf.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { enqueueWebhookDeliveryJob } from '../../infra/queues.js';
import { badRequest, notFound, unprocessableEntity } from '../errors.js';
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

interface WebhookDeliveryRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  webhook_id: string;
  event_type: string;
  payload_json: string | Record<string, unknown>;
  attempt_count: number;
  status: WebhookDeliveryStatus;
  last_http_status: number | null;
  last_error: string | null;
  next_retry_at: Date | string | null;
  delivered_at: Date | string | null;
  created_at: Date | string;
}

export interface WebhookDeliveryDto {
  id: string;
  webhookId: string;
  eventType: string;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  lastHttpStatus: number | null;
  lastError: string | null;
  nextRetryAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  payload: Record<string, unknown>;
}

const SENSITIVE_PAYLOAD_KEYS = new Set(['policyholderDob', 'policyholder_dob']);

/**
 * Recursively strips any policyholder DOB keys from webhook payloads (defense in depth — E1).
 */
export function sanitizeWebhookPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeWebhookPayload(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_PAYLOAD_KEYS.has(k)) {
        continue;
      }
      out[k] = sanitizeWebhookPayload(v);
    }
    return out;
  }
  return value;
}

function parseSanitizedPayload(raw: string | Record<string, unknown>): Record<string, unknown> {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  const sanitized = sanitizeWebhookPayload(parsed);
  return sanitized !== null && typeof sanitized === 'object' && !Array.isArray(sanitized)
    ? (sanitized as Record<string, unknown>)
    : {};
}

function toNullableIso(val: Date | string | null): string | null {
  if (val === null || val === undefined) return null;
  return toIso(val);
}

function toWebhookDeliveryDto(row: WebhookDeliveryRow): WebhookDeliveryDto {
  return {
    id: row.id,
    webhookId: row.webhook_id,
    eventType: row.event_type,
    status: row.status,
    attemptCount: Number(row.attempt_count),
    lastHttpStatus: row.last_http_status !== null ? Number(row.last_http_status) : null,
    lastError: row.last_error ?? null,
    nextRetryAt: toNullableIso(row.next_retry_at),
    deliveredAt: toNullableIso(row.delivered_at),
    createdAt: toIso(row.created_at),
    payload: parseSanitizedPayload(row.payload_json),
  };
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

  // GET /api/v1/webhooks/:id/deliveries?status=&eventType=&cursor=&limit=
  router.get('/:id/deliveries', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const webhookId = String(req.params.id ?? '');
    const query = listWebhookDeliveriesQuerySchema.parse(req.query);
    const pool = getDbPool();

    // Strict tenant boundary: cross-org or nonexistent webhook returns 404
    const [whRows] = await pool.execute<RowDataPacket[]>(
      `SELECT id FROM webhooks WHERE id = ? AND organisation_id = ? LIMIT 1`,
      [webhookId, auth.organisationId],
    );
    if (!whRows[0]) {
      throw notFound('WEBHOOK_NOT_FOUND', 'Webhook not found');
    }

    const conditions: string[] = ['wd.webhook_id = ?', 'wd.organisation_id = ?'];
    const params: Array<string | number | Date> = [webhookId, auth.organisationId];

    if (query.status !== undefined) {
      conditions.push('wd.status = ?');
      params.push(query.status);
    }

    if (query.eventType !== undefined) {
      conditions.push('wd.event_type = ?');
      params.push(query.eventType);
    }

    if (query.cursor !== undefined) {
      const decoded = decodeTimestampIdCursor(query.cursor);
      if (!decoded) {
        throw badRequest('INVALID_CURSOR', 'Invalid pagination cursor');
      }
      conditions.push('(wd.created_at < ? OR (wd.created_at = ? AND wd.id < ?))');
      params.push(decoded.timestamp, decoded.timestamp, decoded.id);
    }

    const fetchLimit = query.limit + 1;

    const [rows] = await pool.execute<WebhookDeliveryRow[]>(
      `SELECT
         wd.id, wd.organisation_id, wd.webhook_id, wd.event_type, wd.payload_json,
         wd.attempt_count, wd.status, wd.last_http_status, wd.last_error,
         wd.next_retry_at, wd.delivered_at, wd.created_at
       FROM webhook_deliveries wd
       WHERE ${conditions.join(' AND ')}
       ORDER BY wd.created_at DESC, wd.id DESC
       LIMIT ${fetchLimit}`,
      params,
    );

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow ? encodeTimestampIdCursor(lastRow.created_at, lastRow.id) : null;

    res.status(200).json({
      data: pageRows.map(toWebhookDeliveryDto),
      nextCursor,
      hasMore,
    });
  });

  // POST /api/v1/webhooks/:id/deliveries/:deliveryId/replay — Create fresh replay delivery & enqueue
  router.post('/:id/deliveries/:deliveryId/replay', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const webhookId = String(req.params.id ?? '');
    const deliveryId = String(req.params.deliveryId ?? '');
    const pool = getDbPool();

    const [whRows] = await pool.execute<WebhookRow[]>(
      `SELECT
         w.id, w.organisation_id, w.url, w.events_json, w.is_active,
         w.created_by_user_id, NULL AS created_by_user_name,
         w.created_at, w.updated_at
       FROM webhooks w
       WHERE w.id = ? AND w.organisation_id = ?
       LIMIT 1`,
      [webhookId, auth.organisationId],
    );

    const webhook = whRows[0];
    if (!webhook) {
      throw notFound('WEBHOOK_NOT_FOUND', 'Webhook not found');
    }

    if (!Boolean(webhook.is_active)) {
      throw unprocessableEntity(
        'WEBHOOK_INACTIVE',
        'Webhook is currently paused. Enable it before replaying deliveries.',
      );
    }

    // E12: Re-validate target URL against current SSRF policy before creating replay delivery
    await assertSafeWebhookUrl(webhook.url);

    const [origRows] = await pool.execute<WebhookDeliveryRow[]>(
      `SELECT
         wd.id, wd.organisation_id, wd.webhook_id, wd.event_type, wd.payload_json,
         wd.attempt_count, wd.status, wd.last_http_status, wd.last_error,
         wd.next_retry_at, wd.delivered_at, wd.created_at
       FROM webhook_deliveries wd
       WHERE wd.id = ? AND wd.webhook_id = ? AND wd.organisation_id = ?
       LIMIT 1`,
      [deliveryId, webhook.id, auth.organisationId],
    );

    const original = origRows[0];
    if (!original) {
      throw notFound('WEBHOOK_DELIVERY_NOT_FOUND', 'Webhook delivery not found');
    }

    const newDeliveryId = generateUuidV7();
    const now = new Date();
    const originalPayload = parseSanitizedPayload(original.payload_json);
    const replayPayload: Record<string, unknown> = {
      ...originalPayload,
      id: newDeliveryId,
      event: original.event_type,
      organisationId: auth.organisationId,
      replayedFromDeliveryId: original.id,
      replayedAt: now.toISOString(),
    };

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      await conn.execute(
        `INSERT INTO webhook_deliveries (
           id, organisation_id, webhook_id, event_type, payload_json,
           attempt_count, status, created_at
         ) VALUES (?, ?, ?, ?, ?, 0, 'PENDING', ?)`,
        [
          newDeliveryId,
          auth.organisationId,
          webhook.id,
          original.event_type,
          JSON.stringify(replayPayload),
          now,
        ],
      );

      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'WEBHOOK',
        entityId: webhook.id,
        action: 'WEBHOOK_DELIVERY_REPLAYED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: null,
          after: {
            originalDeliveryId: original.id,
            replayedDeliveryId: newDeliveryId,
            eventType: original.event_type,
          },
        },
      });

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    try {
      await enqueueWebhookDeliveryJob({
        deliveryId: newDeliveryId,
        webhookId: webhook.id,
        organisationId: auth.organisationId,
        eventType: original.event_type,
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message.slice(0, 500) : 'Failed to enqueue webhook replay job';
      await pool.execute(
        `UPDATE webhook_deliveries
         SET status = 'FAILED', last_error = ?
         WHERE id = ? AND organisation_id = ?`,
        [msg, newDeliveryId, auth.organisationId],
      );
      throw err;
    }

    const [createdRows] = await pool.execute<WebhookDeliveryRow[]>(
      `SELECT
         wd.id, wd.organisation_id, wd.webhook_id, wd.event_type, wd.payload_json,
         wd.attempt_count, wd.status, wd.last_http_status, wd.last_error,
         wd.next_retry_at, wd.delivered_at, wd.created_at
       FROM webhook_deliveries wd
       WHERE wd.id = ? AND wd.organisation_id = ?
       LIMIT 1`,
      [newDeliveryId, auth.organisationId],
    );

    res.status(202).json({
      delivery: toWebhookDeliveryDto(createdRows[0]!),
    });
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
