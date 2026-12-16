import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from '../../domain/cursor.js';
import { getLocalDayBoundsUtc } from '../../domain/deadlines.js';
import type { ActorType, AuditEntityType } from '../../domain/enums.js';
import { listAuditLogsQuerySchema } from '../../domain/schemas.js';
import { getDbPool } from '../../infra/db.js';
import { badRequest } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';

interface OrgTimezoneRow extends RowDataPacket {
  timezone: string;
}

interface AuditLogRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  entity_type: AuditEntityType;
  entity_id: string;
  action: string;
  actor_type: ActorType;
  actor_user_id: string | null;
  actor_user_name: string | null;
  actor_user_email: string | null;
  actor_api_key_id: string | null;
  actor_api_key_name: string | null;
  actor_api_key_prefix: string | null;
  changes_json: string | Record<string, unknown>;
  created_at: Date | string;
}

export interface AuditLogDto {
  id: string;
  organisationId: string;
  entityType: AuditEntityType;
  entityId: string;
  action: string;
  actorType: ActorType;
  actorUserId: string | null;
  actorUserName: string | null;
  actorUserEmail: string | null;
  actorApiKeyId: string | null;
  actorApiKeyName: string | null;
  actorApiKeyPrefix: string | null;
  changes: Record<string, unknown>;
  createdAt: string;
}

function parseChanges(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return raw;
}

function toAuditLogDto(row: AuditLogRow): AuditLogDto {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    action: row.action,
    actorType: row.actor_type,
    actorUserId: row.actor_user_id,
    actorUserName: row.actor_user_name ?? null,
    actorUserEmail: row.actor_user_email ?? null,
    actorApiKeyId: row.actor_api_key_id,
    actorApiKeyName: row.actor_api_key_name ?? null,
    actorApiKeyPrefix: row.actor_api_key_prefix ?? null,
    changes: parseChanges(row.changes_json),
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(row.created_at).toISOString(),
  };
}

export function createAuditLogsRouter(): Router {
  const router = Router();

  // Strictly ADMIN only (403 for HANDLER and ADJUSTER — E1 / multi-tenant-security-review §6.2)
  router.use(requireAuth, requireRoles('ADMIN'));

  // GET /api/v1/audit-logs?entityType=&entityId=&from=&to=&cursor=&limit=
  router.get('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const query = listAuditLogsQuerySchema.parse(req.query);
    const pool = getDbPool();

    const conditions: string[] = ['al.organisation_id = ?'];
    const params: Array<string | number | Date> = [auth.organisationId];

    if (query.entityType !== undefined) {
      conditions.push('al.entity_type = ?');
      params.push(query.entityType);
    }

    if (query.entityId !== undefined) {
      conditions.push('al.entity_id = ?');
      params.push(query.entityId);
    }

    if (query.from !== undefined || query.to !== undefined) {
      const [orgRows] = await pool.execute<OrgTimezoneRow[]>(
        `SELECT timezone FROM organisations WHERE id = ? LIMIT 1`,
        [auth.organisationId],
      );
      const orgTimezone = orgRows[0]?.timezone ?? 'Europe/London';
      if (query.from !== undefined) {
        const { startUtc } = getLocalDayBoundsUtc(query.from, orgTimezone);
        conditions.push('al.created_at >= ?');
        params.push(startUtc);
      }
      if (query.to !== undefined) {
        const { endUtc } = getLocalDayBoundsUtc(query.to, orgTimezone);
        conditions.push('al.created_at <= ?');
        params.push(endUtc);
      }
    }

    if (query.cursor !== undefined) {
      const decoded = decodeTimestampIdCursor(query.cursor);
      if (!decoded) {
        throw badRequest('INVALID_CURSOR', 'Invalid pagination cursor');
      }
      conditions.push('(al.created_at < ? OR (al.created_at = ? AND al.id < ?))');
      params.push(decoded.timestamp, decoded.timestamp, decoded.id);
    }

    const fetchLimit = query.limit + 1;

    const [rows] = await pool.execute<AuditLogRow[]>(
      `SELECT
         al.id, al.organisation_id, al.entity_type, al.entity_id, al.action,
         al.actor_type, al.actor_user_id,
         u.full_name AS actor_user_name,
         u.email AS actor_user_email,
         al.actor_api_key_id,
         ak.name AS actor_api_key_name,
         ak.key_prefix AS actor_api_key_prefix,
         al.changes_json, al.created_at
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.actor_user_id
       LEFT JOIN api_keys ak ON ak.id = al.actor_api_key_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY al.created_at DESC, al.id DESC
       LIMIT ${fetchLimit}`,
      params,
    );

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow ? encodeTimestampIdCursor(lastRow.created_at, lastRow.id) : null;

    res.status(200).json({
      data: pageRows.map(toAuditLogDto),
      nextCursor,
      hasMore,
    });
  });

  return router;
}
