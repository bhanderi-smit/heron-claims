import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { updateOrganisationSchema } from '../../domain/schemas.js';
import { getDbPool } from '../../infra/db.js';
import { notFound } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';

interface OrganisationRow extends RowDataPacket {
  id: string;
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  acknowledgement_business_days: number;
  created_at: Date | string;
  updated_at: Date | string;
}

function toOrganisationDto(row: OrganisationRow) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    timezone: row.timezone,
    currency: row.currency,
    acknowledgementBusinessDays: Number(row.acknowledgement_business_days),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : new Date(row.updated_at).toISOString(),
  };
}

export function createOrganisationRouter(): Router {
  const router = Router();

  router.use(requireAuth);

  router.get('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const pool = getDbPool();

    const [rows] = await pool.execute<OrganisationRow[]>(
      `SELECT id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at
       FROM organisations
       WHERE id = ?
       LIMIT 1`,
      [auth.organisationId],
    );

    const org = rows[0];
    if (!org) {
      throw notFound('ORGANISATION_NOT_FOUND', 'Organisation not found');
    }

    res.status(200).json({ organisation: toOrganisationDto(org) });
  });

  router.patch('/', requireRoles('ADMIN'), async (req: Request, res: Response) => {
    const auth = req.auth!;
    const input = updateOrganisationSchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute<OrganisationRow[]>(
        `SELECT id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at
         FROM organisations
         WHERE id = ?
         LIMIT 1
         FOR UPDATE`,
        [auth.organisationId],
      );

      const current = rows[0];
      if (!current) {
        throw notFound('ORGANISATION_NOT_FOUND', 'Organisation not found');
      }

      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      const setClauses: string[] = [];
      const values: Array<string | number | Date | null> = [];

      if (input.name !== undefined && input.name !== current.name) {
        before.name = current.name;
        after.name = input.name;
        setClauses.push('name = ?');
        values.push(input.name);
      }
      if (input.timezone !== undefined && input.timezone !== current.timezone) {
        before.timezone = current.timezone;
        after.timezone = input.timezone;
        setClauses.push('timezone = ?');
        values.push(input.timezone);
      }
      if (input.currency !== undefined && input.currency !== current.currency) {
        before.currency = current.currency;
        after.currency = input.currency;
        setClauses.push('currency = ?');
        values.push(input.currency);
      }
      if (
        input.acknowledgementBusinessDays !== undefined &&
        input.acknowledgementBusinessDays !== Number(current.acknowledgement_business_days)
      ) {
        before.acknowledgementBusinessDays = Number(current.acknowledgement_business_days);
        after.acknowledgementBusinessDays = input.acknowledgementBusinessDays;
        setClauses.push('acknowledgement_business_days = ?');
        values.push(input.acknowledgementBusinessDays);
      }

      if (setClauses.length > 0) {
        const now = new Date();
        setClauses.push('updated_at = ?');
        values.push(now, auth.organisationId);

        await conn.execute(
          `UPDATE organisations SET ${setClauses.join(', ')} WHERE id = ?`,
          values,
        );

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'ORGANISATION',
          entityId: auth.organisationId,
          action: 'ORGANISATION_UPDATED',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: { before, after },
        });
      }

      const [updatedRows] = await conn.execute<OrganisationRow[]>(
        `SELECT id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at
         FROM organisations
         WHERE id = ?
         LIMIT 1`,
        [auth.organisationId],
      );

      await conn.commit();
      res.status(200).json({ organisation: toOrganisationDto(updatedRows[0]!) });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  return router;
}
