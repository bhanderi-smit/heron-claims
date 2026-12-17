import type { ApiKeyAccessLevel, UserRole } from '../domain/enums.js';

export interface AuthContext {
  userId: string;
  organisationId: string;
  role: UserRole;
  email: string;
  fullName: string;
  timezone: string;
}

export interface PublicApiAuthContext {
  apiKeyId: string;
  organisationId: string;
  name: string;
  keyPrefix: string;
  accessLevel: ApiKeyAccessLevel;
  rateLimitPerMin: number;
}

declare global {
  namespace Express {
    interface Request {
      requestId?: string;
      auth?: AuthContext;
      publicAuth?: PublicApiAuthContext;
    }
  }
}
