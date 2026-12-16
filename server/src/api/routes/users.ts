import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import type { UserRole } from '../../domain/enums.js';
import { createUserSchema, listUsersQuerySchema, updateUserSchema } from '../../domain/schemas.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { hashPassword } from '../auth/password.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';

interface UserRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  email: string;
  full_name: string;
  role: UserRole;
  timezone: string;
  is_active: number | boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

interface OrgTimezoneRow extends RowDataPacket {
  timezone: string;
}

interface CountRow extends RowDataPacket {
  cnt: number;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

function toUserDto(row: UserRow) {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    email: row.email,
    fullName: row.full_name,
    role: row.role,
    timezone: row.timezone,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : new Date(row.updated_at).toISOString(),
  };
}

export function createUsersRouter(): Router {
  const router = Router();

  router.use(requireAuth, requireRoles('ADMIN'));

  router.get('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const query = listUsersQuerySchema.parse(req.query);
    const pool = getDbPool();

    const conditions: string[] = ['organisation_id = ?'];
    const params: Array<string | number | Date | null> = [auth.organisationId];

    if (query.role !== undefined) {
      conditions.push('role = ?');
      params.push(query.role);
    }
    if (query.isActive !== undefined) {
      conditions.push('is_active = ?');
      params.push(query.isActive ? 1 : 0);
    }
    if (query.q !== undefined) {
      const pattern = `%${escapeLike(query.q)}%`;
      conditions.push('(full_name LIKE ? ESCAPE "\\\\" OR email LIKE ? ESCAPE "\\\\")');
      params.push(pattern, pattern);
    }

    const [rows] = await pool.execute<UserRow[]>(
      `SELECT id, organisation_id, email, full_name, role, timezone, is_active, created_at, updated_at
       FROM users
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC`,
      params,
    );

    res.status(200).json({ data: rows.map(toUserDto) });
  });

  router.post('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const input = createUserSchema.parse(req.body);
    const pool = getDbPool();

    let timezone = input.timezone;
    if (!timezone) {
      const [orgRows] = await pool.execute<OrgTimezoneRow[]>(
        `SELECT timezone FROM organisations WHERE id = ? LIMIT 1`,
        [auth.organisationId],
      );
      timezone = orgRows[0]?.timezone ?? 'Europe/London';
    }

    const id = generateUuidV7();
    const passwordHash = await hashPassword(input.password);
    const now = new Date();

    try {
      await pool.execute(
        `INSERT INTO users (
           id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          auth.organisationId,
          input.email,
          passwordHash,
          input.fullName,
          input.role,
          timezone,
          input.isActive ? 1 : 0,
          now,
          now,
        ],
      );
    } catch (err: unknown) {
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') {
        throw conflict('EMAIL_ALREADY_EXISTS', 'A user with this email already exists');
      }
      throw err;
    }

    const [rows] = await pool.execute<UserRow[]>(
      `SELECT id, organisation_id, email, full_name, role, timezone, is_active, created_at, updated_at
       FROM users
       WHERE id = ? AND organisation_id = ?
       LIMIT 1`,
      [id, auth.organisationId],
    );

    res.status(201).json({ user: toUserDto(rows[0]!) });
  });

  router.patch('/:id', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const targetId = String(req.params.id ?? '');
    const input = updateUserSchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      // Strictly scoped by organisation_id -> returns 404 for cross-org IDs (never 403)
      const [rows] = await conn.execute<UserRow[]>(
        `SELECT id, organisation_id, email, full_name, role, timezone, is_active, created_at, updated_at
         FROM users
         WHERE id = ? AND organisation_id = ?
         LIMIT 1
         FOR UPDATE`,
        [targetId, auth.organisationId],
      );

      const target = rows[0];
      if (!target) {
        throw notFound('USER_NOT_FOUND', 'User not found');
      }

      if (target.id === auth.userId && input.isActive === false) {
        throw badRequest('CANNOT_DEACTIVATE_SELF', 'You cannot deactivate your own account');
      }

      const willLoseActiveAdmin =
        target.role === 'ADMIN' &&
        Boolean(target.is_active) &&
        ((input.isActive !== undefined && !input.isActive) ||
          (input.role !== undefined && input.role !== 'ADMIN'));

      if (willLoseActiveAdmin) {
        const [countRows] = await conn.execute<CountRow[]>(
          `SELECT COUNT(*) AS cnt
           FROM users
           WHERE organisation_id = ? AND role = 'ADMIN' AND is_active = 1 AND id <> ?`,
          [auth.organisationId, target.id],
        );
        if (Number(countRows[0]?.cnt ?? 0) === 0) {
          throw badRequest(
            'LAST_ACTIVE_ADMIN',
            'Organisation must retain at least one active Admin user',
          );
        }
      }

      const setClauses: string[] = [];
      const values: Array<string | number | Date | null> = [];

      if (input.fullName !== undefined) {
        setClauses.push('full_name = ?');
        values.push(input.fullName);
      }
      if (input.role !== undefined) {
        setClauses.push('role = ?');
        values.push(input.role);
      }
      if (input.timezone !== undefined) {
        setClauses.push('timezone = ?');
        values.push(input.timezone);
      }
      if (input.isActive !== undefined) {
        setClauses.push('is_active = ?');
        values.push(input.isActive ? 1 : 0);
      }
      if (input.password !== undefined) {
        const passwordHash = await hashPassword(input.password);
        setClauses.push('password_hash = ?');
        values.push(passwordHash);
      }

      if (setClauses.length > 0) {
        setClauses.push('updated_at = ?');
        values.push(new Date(), target.id, auth.organisationId);

        await conn.execute(
          `UPDATE users SET ${setClauses.join(', ')} WHERE id = ? AND organisation_id = ?`,
          values,
        );
      }

      const [updatedRows] = await conn.execute<UserRow[]>(
        `SELECT id, organisation_id, email, full_name, role, timezone, is_active, created_at, updated_at
         FROM users
         WHERE id = ? AND organisation_id = ?
         LIMIT 1`,
        [target.id, auth.organisationId],
      );

      await conn.commit();
      res.status(200).json({ user: toUserDto(updatedRows[0]!) });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  return router;
}
