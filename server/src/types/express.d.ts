import type { UserRole } from '../domain/enums.js';

export interface AuthContext {
  userId: string;
  organisationId: string;
  role: UserRole;
  email: string;
  fullName: string;
  timezone: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}
