import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from '../../domain/cursor.js';
import { toPolicyDto, type PolicyRow } from '../../domain/policyDto.js';
import {
  createPolicySchema,
  listPoliciesQuerySchema,
  updatePolicySchema,
} from '../../domain/schemas.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';

type PolicyQueryRow = PolicyRow & RowDataPacket;

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

function normalizeDateOnly(val: Date | string): string {
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10);
  }
  return val.slice(0, 10);
}

export function createPoliciesRouter(): Router {
  const router = Router();

  router.use(requireAuth);

  // List policies (HANDLER gets masked DOB, ADJUSTER & ADMIN get real YYYY-MM-DD)
  router.get('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const query = listPoliciesQuerySchema.parse(req.query);
    const pool = getDbPool();

    const conditions: string[] = ['organisation_id = ?'];
    const params: Array<string | number | Date | null> = [auth.organisationId];

    if (query.coverType !== undefined) {
      conditions.push('cover_type = ?');
      params.push(query.coverType);
    }

    if (query.q !== undefined) {
      const pattern = `%${escapeLike(query.q)}%`;
      conditions.push('(policy_number LIKE ? ESCAPE "\\\\" OR policyholder_name LIKE ? ESCAPE "\\\\")');
      params.push(pattern, pattern);
    }

    if (query.cursor !== undefined) {
      const decoded = decodeTimestampIdCursor(query.cursor);
      if (!decoded) {
        throw badRequest('INVALID_CURSOR', 'Invalid pagination cursor');
      }
      conditions.push('(created_at < ? OR (created_at = ? AND id < ?))');
      params.push(decoded.timestamp, decoded.timestamp, decoded.id);
    }

    const fetchLimit = query.limit + 1;
    // Inline sanitized integer LIMIT because MySQL prepared statements can reject bound LIMIT on some versions
    const [rows] = await pool.execute<PolicyQueryRow[]>(
      `SELECT
         id, organisation_id, policy_number, policyholder_name, policyholder_dob,
         cover_type, excess_amount, created_by_user_id, created_at, updated_at
       FROM policies
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT ${fetchLimit}`,
      params,
    );

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow ? encodeTimestampIdCursor(lastRow.created_at, lastRow.id) : null;

    res.status(200).json({
      data: pageRows.map((row) => toPolicyDto(row, auth.role)),
      nextCursor,
      hasMore,
    });
  });

  // Get single policy (strict tenant 404, role-aware DOB projection)
  router.get('/:id', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const policyId = String(req.params.id ?? '');
    const pool = getDbPool();

    const [rows] = await pool.execute<PolicyQueryRow[]>(
      `SELECT
         id, organisation_id, policy_number, policyholder_name, policyholder_dob,
         cover_type, excess_amount, created_by_user_id, created_at, updated_at
       FROM policies
       WHERE id = ? AND organisation_id = ?
       LIMIT 1`,
      [policyId, auth.organisationId],
    );

    const row = rows[0];
    if (!row) {
      throw notFound('POLICY_NOT_FOUND', 'Policy not found');
    }

    res.status(200).json({ policy: toPolicyDto(row, auth.role) });
  });

  // Create policy (HANDLER & ADMIN only; response masks DOB immediately for HANDLER)
  router.post('/', requireRoles('HANDLER', 'ADMIN'), async (req: Request, res: Response) => {
    const auth = req.auth!;
    const input = createPolicySchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    const id = generateUuidV7();
    const now = new Date();

    try {
      await conn.beginTransaction();

      await conn.execute(
        `INSERT INTO policies (
           id, organisation_id, policy_number, policyholder_name, policyholder_dob,
           cover_type, excess_amount, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          auth.organisationId,
          input.policyNumber,
          input.policyholderName,
          input.policyholderDob,
          input.coverType,
          input.excessAmount,
          auth.userId,
          now,
          now,
        ],
      );

      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'POLICY',
        entityId: id,
        action: 'POLICY_CREATED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: null,
          after: {
            policyNumber: input.policyNumber,
            policyholderName: input.policyholderName,
            policyholderDob: input.policyholderDob,
            coverType: input.coverType,
            excessAmount: input.excessAmount,
          },
        },
      });

      const [rows] = await conn.execute<PolicyQueryRow[]>(
        `SELECT
           id, organisation_id, policy_number, policyholder_name, policyholder_dob,
           cover_type, excess_amount, created_by_user_id, created_at, updated_at
         FROM policies
         WHERE id = ? AND organisation_id = ?
         LIMIT 1`,
        [id, auth.organisationId],
      );

      await conn.commit();
      res.status(201).json({ policy: toPolicyDto(rows[0]!, auth.role) });
    } catch (err: unknown) {
      await conn.rollback();
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') {
        throw conflict('POLICY_NUMBER_EXISTS', 'A policy with this policy number already exists in this organisation');
      }
      throw err;
    } finally {
      conn.release();
    }
  });

  // Update policy (HANDLER & ADMIN only; preserves existing DOB when omitted/masked per E1)
  router.patch('/:id', requireRoles('HANDLER', 'ADMIN'), async (req: Request, res: Response) => {
    const auth = req.auth!;
    const policyId = String(req.params.id ?? '');
    const input = updatePolicySchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      // Tenant-scoped FOR UPDATE -> returns 404 for cross-org IDs
      const [rows] = await conn.execute<PolicyQueryRow[]>(
        `SELECT
           id, organisation_id, policy_number, policyholder_name, policyholder_dob,
           cover_type, excess_amount, created_by_user_id, created_at, updated_at
         FROM policies
         WHERE id = ? AND organisation_id = ?
         LIMIT 1
         FOR UPDATE`,
        [policyId, auth.organisationId],
      );

      const current = rows[0];
      if (!current) {
        throw notFound('POLICY_NOT_FOUND', 'Policy not found');
      }

      const currentDob = normalizeDateOnly(current.policyholder_dob);
      const setClauses: string[] = [];
      const values: Array<string | number | Date | null> = [];

      const nonDobBefore: Record<string, unknown> = {};
      const nonDobAfter: Record<string, unknown> = {};
      let dobChanged = false;

      if (input.policyNumber !== undefined && input.policyNumber !== current.policy_number) {
        nonDobBefore.policyNumber = current.policy_number;
        nonDobAfter.policyNumber = input.policyNumber;
        setClauses.push('policy_number = ?');
        values.push(input.policyNumber);
      }
      if (input.policyholderName !== undefined && input.policyholderName !== current.policyholder_name) {
        nonDobBefore.policyholderName = current.policyholder_name;
        nonDobAfter.policyholderName = input.policyholderName;
        setClauses.push('policyholder_name = ?');
        values.push(input.policyholderName);
      }
      if (input.coverType !== undefined && input.coverType !== current.cover_type) {
        nonDobBefore.coverType = current.cover_type;
        nonDobAfter.coverType = input.coverType;
        setClauses.push('cover_type = ?');
        values.push(input.coverType);
      }
      if (input.excessAmount !== undefined && input.excessAmount !== String(current.excess_amount)) {
        nonDobBefore.excessAmount = String(current.excess_amount);
        nonDobAfter.excessAmount = input.excessAmount;
        setClauses.push('excess_amount = ?');
        values.push(input.excessAmount);
      }
      // E1: Only overwrite policyholder_dob when a valid non-empty/non-masked YYYY-MM-DD is provided
      if (input.policyholderDob !== undefined && input.policyholderDob !== currentDob) {
        dobChanged = true;
        setClauses.push('policyholder_dob = ?');
        values.push(input.policyholderDob);
      }

      if (setClauses.length > 0) {
        setClauses.push('updated_at = ?');
        values.push(new Date(), current.id, auth.organisationId);

        await conn.execute(
          `UPDATE policies SET ${setClauses.join(', ')} WHERE id = ? AND organisation_id = ?`,
          values,
        );

        if (Object.keys(nonDobAfter).length > 0) {
          await writeAuditLog(conn, {
            organisationId: auth.organisationId,
            entityType: 'POLICY',
            entityId: current.id,
            action: 'POLICY_UPDATED',
            actorType: 'USER',
            actorUserId: auth.userId,
            changes: { before: nonDobBefore, after: nonDobAfter },
          });
        }

        if (dobChanged && input.policyholderDob !== undefined) {
          await writeAuditLog(conn, {
            organisationId: auth.organisationId,
            entityType: 'POLICY',
            entityId: current.id,
            action: 'POLICY_DOB_UPDATED',
            actorType: 'USER',
            actorUserId: auth.userId,
            changes: {
              before: { policyholderDob: currentDob },
              after: { policyholderDob: input.policyholderDob },
            },
          });
        }
      }

      const [updatedRows] = await conn.execute<PolicyQueryRow[]>(
        `SELECT
           id, organisation_id, policy_number, policyholder_name, policyholder_dob,
           cover_type, excess_amount, created_by_user_id, created_at, updated_at
         FROM policies
         WHERE id = ? AND organisation_id = ?
         LIMIT 1`,
        [current.id, auth.organisationId],
      );

      await conn.commit();
      res.status(200).json({ policy: toPolicyDto(updatedRows[0]!, auth.role) });
    } catch (err: unknown) {
      await conn.rollback();
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') {
        throw conflict('POLICY_NUMBER_EXISTS', 'A policy with this policy number already exists in this organisation');
      }
      throw err;
    } finally {
      conn.release();
    }
  });

  return router;
}
