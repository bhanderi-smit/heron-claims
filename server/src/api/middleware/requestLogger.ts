import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getLogger, runWithRequestContext } from '../../infra/logger.js';
import { normalizeHttpRoute } from '../../infra/metrics.js';
import { getClientIp } from '../../infra/rateLimiter.js';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

const QUIET_PROBE_PATHS = new Set(['/health/live', '/health/ready', '/metrics']);

export function resolveRequestId(rawHeader: string | string[] | undefined): string {
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (REQUEST_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return generateUuidV7();
}

export function chooseHttpLogLevel(
  statusCode: number,
  path: string,
): 'error' | 'warn' | 'info' | 'debug' {
  if (statusCode >= 500) {
    return 'error';
  }
  if (statusCode >= 400) {
    return 'warn';
  }
  if (QUIET_PROBE_PATHS.has(path)) {
    return 'debug';
  }
  return 'info';
}

export function createRequestLoggerMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const requestId = resolveRequestId(req.headers['x-request-id']);
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    const startNs = process.hrtime.bigint();

    res.on('finish', () => {
      const durationMs = Math.round((Number(process.hrtime.bigint() - startNs) / 1e6) * 100) / 100;
      const cleanPath = (req.originalUrl || req.path || '/').split('?')[0] || '/';
      const fallbackBase =
        typeof res.locals?.metricsBaseUrl === 'string' ? res.locals.metricsBaseUrl : undefined;
      const route = normalizeHttpRoute(req, fallbackBase);
      const statusCode = res.statusCode;

      const actorFields: Record<string, string> = req.auth
        ? {
            actorType: 'USER',
            organisationId: req.auth.organisationId,
            userId: req.auth.userId,
          }
        : req.publicAuth
          ? {
              actorType: 'API_KEY',
              organisationId: req.publicAuth.organisationId,
              apiKeyId: req.publicAuth.apiKeyId,
            }
          : {
              actorType: 'ANONYMOUS',
            };

      const payload = {
        event: 'http.request.completed',
        requestId,
        method: req.method.toUpperCase(),
        path: cleanPath,
        route,
        statusCode,
        durationMs,
        clientIp: getClientIp(req),
        ...actorFields,
      };

      const level = chooseHttpLogLevel(statusCode, cleanPath);
      const logger = getLogger();
      logger[level](payload, 'HTTP request completed');
    });

    runWithRequestContext(requestId, () => {
      next();
    });
  };
}
