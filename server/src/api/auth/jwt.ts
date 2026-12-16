import jwt, { type SignOptions } from 'jsonwebtoken';
import { getEnv } from '../../config/env.js';
import type { UserRole } from '../../domain/enums.js';

export interface AccessTokenPayload {
  sub: string;
  orgId: string;
  role: UserRole;
}

export function signAccessToken(payload: AccessTokenPayload): string {
  const env = getEnv();
  const options: SignOptions = {
    algorithm: 'HS256',
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign(payload, env.JWT_SECRET, options);
}

export function verifyAccessToken(token: string): AccessTokenPayload | null {
  try {
    const env = getEnv();
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'],
    });
    if (typeof decoded !== 'object' || decoded === null) {
      return null;
    }
    const { sub, orgId, role } = decoded as Record<string, unknown>;
    if (
      typeof sub !== 'string' ||
      typeof orgId !== 'string' ||
      (role !== 'HANDLER' && role !== 'ADJUSTER' && role !== 'ADMIN')
    ) {
      return null;
    }
    return { sub, orgId, role };
  } catch {
    return null;
  }
}
