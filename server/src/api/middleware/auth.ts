import type { NextFunction, Request, Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import type { UserRole } from '../../domain/enums.js';
import { getDbPool } from '../../infra/db.js';
import { verifyAccessToken } from '../auth/jwt.js';
import { forbidden, unauthorized } from '../errors.js';

interface AuthUserRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  email: string;
  full_name: string;
  role: UserRole;
  timezone: string;
  is_active: number | boolean;
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw unauthorized('UNAUTHORIZED', 'Missing or invalid Authorization header');
  }

  const token = header.slice('Bearer '.length).trim();
  // Explicitly reject Public Partner API keys on App endpoints (multi-tenant-security-review §4.2)
  if (!token || token.startsWith('hc_live_')) {
    throw unauthorized('UNAUTHORIZED', 'Invalid bearer token');
  }

  const payload = verifyAccessToken(token);
  if (!payload) {
    throw unauthorized('INVALID_TOKEN', 'Invalid or expired access token');
  }

  const pool = getDbPool();
  const [rows] = await pool.execute<AuthUserRow[]>(
    `SELECT id, organisation_id, email, full_name, role, timezone, is_active
     FROM users
     WHERE id = ? AND organisation_id = ?
     LIMIT 1`,
    [payload.sub, payload.orgId],
  );

  const user = rows[0];
  if (!user) {
    throw unauthorized('UNAUTHORIZED', 'User not found');
  }
  if (!Boolean(user.is_active)) {
    throw unauthorized('ACCOUNT_INACTIVE', 'User account is inactive');
  }

  req.auth = {
    userId: user.id,
    organisationId: user.organisation_id,
    role: user.role,
    email: user.email,
    fullName: user.full_name,
    timezone: user.timezone,
  };

  next();
}

export function requireRoles(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      throw unauthorized();
    }
    if (!allowedRoles.includes(req.auth.role)) {
      throw forbidden('FORBIDDEN', 'You do not have permission to perform this action');
    }
    next();
  };
}
