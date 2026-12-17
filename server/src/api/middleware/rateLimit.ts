import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getEnv } from '../../config/env.js';
import { recordRateLimitExceeded, type RateLimitScope } from '../../infra/metrics.js';
import {
  consumeSlidingWindowRateLimit,
  getClientIp,
  RATE_LIMIT_WINDOW_MS,
  type RateLimitResult,
} from '../../infra/rateLimiter.js';
import { tooManyRequests } from '../errors.js';

export function formatRetryAfter(retryAfterSec: number, alwaysMinutes = false): string {
  const safeSec = Math.max(1, Math.ceil(retryAfterSec));
  if (alwaysMinutes || safeSec >= 60) {
    const mins = Math.max(1, Math.ceil(safeSec / 60));
    return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
  }
  return `${safeSec} ${safeSec === 1 ? 'second' : 'seconds'}`;
}

export function applyRateLimitHeaders(res: Response, result: RateLimitResult): void {
  res.setHeader('X-RateLimit-Limit', String(result.limit));
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));
  res.setHeader('X-RateLimit-Reset', String(result.resetEpochSec));
  if (!result.allowed) {
    res.setHeader('Retry-After', String(result.retryAfterSec));
  }
}

export interface RateLimitMiddlewareOptions {
  scope: RateLimitScope;
  keyGenerator: (req: Request) => string | null;
  limit: number | ((req: Request) => number);
  windowMs?: number | ((req: Request) => number);
  /**
   * When false, X-RateLimit-* headers are only emitted if the limit is exceeded.
   * Useful for coarse outer IP guards so inner per-user / per-action limiters own response headers.
   */
  setHeaders?: boolean;
  message?: (result: RateLimitResult) => string;
  skip?: (req: Request) => boolean;
}

export function createRateLimitMiddleware(options: RateLimitMiddlewareOptions): RequestHandler {
  const emitHeaders = options.setHeaders ?? true;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (options.skip?.(req)) {
      next();
      return;
    }

    const key = options.keyGenerator(req);
    if (!key) {
      next();
      return;
    }

    const limit = typeof options.limit === 'function' ? options.limit(req) : options.limit;
    const windowMs =
      typeof options.windowMs === 'function'
        ? options.windowMs(req)
        : (options.windowMs ?? RATE_LIMIT_WINDOW_MS);

    const result = await consumeSlidingWindowRateLimit({
      key,
      limit,
      windowMs,
    });

    if (emitHeaders || !result.allowed) {
      applyRateLimitHeaders(res, result);
    }

    if (!result.allowed) {
      recordRateLimitExceeded(options.scope);
      const msg =
        options.message?.(result) ??
        `Rate limit of ${result.limit} requests per minute exceeded. Please try again in ${formatRetryAfter(result.retryAfterSec)}.`;
      throw tooManyRequests('RATE_LIMIT_EXCEEDED', msg);
    }

    next();
  };
}

/**
 * Tier 1B: Per-IP ceiling on POST /api/v1/auth/login (credential stuffing & bcrypt DoS guard).
 */
export const loginIpRateLimit: RequestHandler = createRateLimitMiddleware({
  scope: 'auth_login_ip',
  keyGenerator: (req) => `ratelimit:auth_ip:${getClientIp(req)}`,
  limit: () => getEnv().AUTH_LOGIN_IP_LIMIT_PER_MIN,
  windowMs: RATE_LIMIT_WINDOW_MS,
  message: (result) =>
    `Too many login attempts from this IP. Please try again in ${formatRetryAfter(result.retryAfterSec, true)}.`,
});

/**
 * Tier 2A (Outer IP Guard): Coarse per-IP safeguard on /api/v1/* (excluding /api/v1/auth/login,
 * which enforces its own tighter login limiters). Protects unauthenticated routes before DB/JWT work.
 */
export const appApiIpRateLimit: RequestHandler = createRateLimitMiddleware({
  scope: 'app_api_ip',
  skip: (req) => req.method === 'POST' && (req.path === '/auth/login' || req.originalUrl.startsWith('/api/v1/auth/login')),
  keyGenerator: (req) => `ratelimit:app:ip:${getClientIp(req)}`,
  limit: () => getEnv().APP_API_IP_RATE_LIMIT_PER_MIN,
  windowMs: RATE_LIMIT_WINDOW_MS,
  setHeaders: false,
});

/**
 * Tier 2A (Authenticated Per-User): Keyed by verified userId so colleagues behind one office NAT IP
 * never throttle one another.
 */
export const appApiUserRateLimit: RequestHandler = createRateLimitMiddleware({
  scope: 'app_api',
  keyGenerator: (req) => (req.auth ? `ratelimit:app:user:${req.auth.userId}` : null),
  limit: () => getEnv().APP_API_RATE_LIMIT_PER_MIN,
  windowMs: RATE_LIMIT_WINDOW_MS,
  setHeaders: true,
});

/**
 * Tier 2B: Heavy-action sub-limits keyed per authenticated user.
 */
export const exportRateLimit: RequestHandler = createRateLimitMiddleware({
  scope: 'heavy_export',
  keyGenerator: (req) => (req.auth ? `ratelimit:heavy:export:${req.auth.userId}` : `ratelimit:heavy:export:ip:${getClientIp(req)}`),
  limit: () => getEnv().EXPORT_RATE_LIMIT_PER_MIN,
  windowMs: RATE_LIMIT_WINDOW_MS,
  message: (result) =>
    `Export request limit of ${result.limit} per minute exceeded. Please try again in ${formatRetryAfter(result.retryAfterSec)}.`,
});

export const uploadRateLimit: RequestHandler = createRateLimitMiddleware({
  scope: 'heavy_upload',
  keyGenerator: (req) => (req.auth ? `ratelimit:heavy:upload:${req.auth.userId}` : `ratelimit:heavy:upload:ip:${getClientIp(req)}`),
  limit: () => getEnv().UPLOAD_RATE_LIMIT_PER_MIN,
  windowMs: RATE_LIMIT_WINDOW_MS,
  message: (result) =>
    `PDF upload limit of ${result.limit} per minute exceeded. Please try again in ${formatRetryAfter(result.retryAfterSec)}.`,
});

export const previewRateLimit: RequestHandler = createRateLimitMiddleware({
  scope: 'heavy_preview',
  keyGenerator: (req) => (req.auth ? `ratelimit:heavy:preview:${req.auth.userId}` : `ratelimit:heavy:preview:ip:${getClientIp(req)}`),
  limit: () => getEnv().PREVIEW_RATE_LIMIT_PER_MIN,
  windowMs: RATE_LIMIT_WINDOW_MS,
  message: (result) =>
    `Rule preview limit of ${result.limit} per minute exceeded. Please try again in ${formatRetryAfter(result.retryAfterSec)}.`,
});
