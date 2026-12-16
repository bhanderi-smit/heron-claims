import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { getEnv } from '../../config/env.js';
import type { UserRole } from '../../domain/enums.js';
import { loginSchema } from '../../domain/schemas.js';
import { getDbPool } from '../../infra/db.js';
import { signAccessToken } from '../auth/jwt.js';
import { verifyPassword } from '../auth/password.js';
import { unauthorized } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';

interface LoginUserOrgRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  email: string;
  password_hash: string;
  full_name: string;
  role: UserRole;
  timezone: string;
  is_active: number | boolean;
  org_name: string;
  org_slug: string;
  org_timezone: string;
  org_currency: string;
  org_ack_days: number;
}

export function createAuthRouter(): Router {
  const router = Router();

  router.post('/login', async (req: Request, res: Response) => {
    const { email, password } = loginSchema.parse(req.body);
    const pool = getDbPool();

    const [rows] = await pool.execute<LoginUserOrgRow[]>(
      `SELECT
         u.id, u.organisation_id, u.email, u.password_hash, u.full_name, u.role, u.timezone, u.is_active,
         o.name AS org_name, o.slug AS org_slug, o.timezone AS org_timezone,
         o.currency AS org_currency, o.acknowledgement_business_days AS org_ack_days
       FROM users u
       INNER JOIN organisations o ON o.id = u.organisation_id
       WHERE u.email = ?
       LIMIT 1`,
      [email],
    );

    const row = rows[0];
    const passwordOk = await verifyPassword(password, row?.password_hash);
    if (!row || !passwordOk) {
      throw unauthorized('INVALID_CREDENTIALS', 'Invalid email or password');
    }

    if (!Boolean(row.is_active)) {
      throw unauthorized('ACCOUNT_INACTIVE', 'User account is inactive');
    }

    const token = signAccessToken({
      sub: row.id,
      orgId: row.organisation_id,
      role: row.role,
    });

    const env = getEnv();

    res.status(200).json({
      token,
      expiresIn: env.JWT_EXPIRES_IN,
      user: {
        id: row.id,
        organisationId: row.organisation_id,
        email: row.email,
        fullName: row.full_name,
        role: row.role,
        timezone: row.timezone,
        isActive: Boolean(row.is_active),
      },
      organisation: {
        id: row.organisation_id,
        name: row.org_name,
        slug: row.org_slug,
        timezone: row.org_timezone,
        currency: row.org_currency,
        acknowledgementBusinessDays: Number(row.org_ack_days),
      },
    });
  });

  router.get('/me', requireAuth, async (req: Request, res: Response) => {
    const auth = req.auth!;
    const pool = getDbPool();

    const [rows] = await pool.execute<LoginUserOrgRow[]>(
      `SELECT
         u.id, u.organisation_id, u.email, u.full_name, u.role, u.timezone, u.is_active,
         o.name AS org_name, o.slug AS org_slug, o.timezone AS org_timezone,
         o.currency AS org_currency, o.acknowledgement_business_days AS org_ack_days
       FROM users u
       INNER JOIN organisations o ON o.id = u.organisation_id
       WHERE u.id = ? AND u.organisation_id = ?
       LIMIT 1`,
      [auth.userId, auth.organisationId],
    );

    const row = rows[0];
    if (!row || !Boolean(row.is_active)) {
      throw unauthorized('UNAUTHORIZED', 'User not found or inactive');
    }

    res.status(200).json({
      user: {
        id: row.id,
        organisationId: row.organisation_id,
        email: row.email,
        fullName: row.full_name,
        role: row.role,
        timezone: row.timezone,
        isActive: Boolean(row.is_active),
      },
      organisation: {
        id: row.organisation_id,
        name: row.org_name,
        slug: row.org_slug,
        timezone: row.org_timezone,
        currency: row.org_currency,
        acknowledgementBusinessDays: Number(row.org_ack_days),
      },
    });
  });

  return router;
}
