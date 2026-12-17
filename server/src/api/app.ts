import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import multer from 'multer';
import swaggerUi from 'swagger-ui-express';
import { ZodError } from 'zod';
import { getEnv } from '../config/env.js';
import { checkReadiness } from '../infra/health.js';
import { getLogger } from '../infra/logger.js';
import {
  createHttpMetricsMiddleware,
  getMetricsPayload,
  isMetricsRequestAuthorized,
  normalizeHttpRoute,
  withMetricsMount,
} from '../infra/metrics.js';
import { AppError } from './errors.js';
import { appApiIpRateLimit } from './middleware/rateLimit.js';
import { createRequestLoggerMiddleware } from './middleware/requestLogger.js';
import { getOpenApiDocument } from './openapi.js';
import { createApiKeysRouter } from './routes/apiKeys.js';
import { createApprovalRulesRouter } from './routes/approvalRules.js';
import { createAuditLogsRouter } from './routes/auditLogs.js';
import { createAuthRouter } from './routes/auth.js';
import { createClaimsRouter } from './routes/claims.js';
import { createExportsRouter } from './routes/exports.js';
import { createOrganisationRouter } from './routes/organisation.js';
import { createPoliciesRouter } from './routes/policies.js';
import { createPublicClaimsRouter } from './routes/publicClaims.js';
import { createReportsRouter } from './routes/reports.js';
import { createUsersRouter } from './routes/users.js';
import { createWebhooksRouter } from './routes/webhooks.js';

export function createApp(): Express {
  const env = getEnv();
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(helmet());

  if (env.CORS_ALLOWED_ORIGINS.length > 0) {
    const allowed = new Set(env.CORS_ALLOWED_ORIGINS);
    app.use(
      cors({
        origin: (origin, callback) => {
          if (!origin || allowed.has(origin)) {
            callback(null, true);
            return;
          }
          callback(null, false);
        },
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
        exposedHeaders: [
          'X-Instance-Id',
          'X-Request-Id',
          'X-RateLimit-Limit',
          'X-RateLimit-Remaining',
          'X-RateLimit-Reset',
          'Retry-After',
          'Content-Disposition',
        ],
      }),
    );
  }

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Instance-Id', env.INSTANCE_ID);
    next();
  });

  app.use(createRequestLoggerMiddleware());
  app.use(createHttpMetricsMiddleware());

  app.use(express.json({ limit: '1mb' }));

  app.get('/health/live', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      instanceId: env.INSTANCE_ID,
    });
  });

  app.get('/health/ready', async (_req: Request, res: Response) => {
    const result = await checkReadiness();
    res.status(result.ready ? 200 : 503).json(result.body);
  });

  // Prometheus text exposition metrics endpoint (DEF-4)
  app.get('/metrics', async (req: Request, res: Response) => {
    if (!isMetricsRequestAuthorized(req.header('authorization'))) {
      res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Valid Bearer metrics token required',
        },
      });
      return;
    }
    const { contentType, body } = await getMetricsPayload('api');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(body);
  });

  // OpenAPI 3.1 JSON spec & self-hosted Swagger UI (references relative /openapi.json via Nginx)
  app.get('/openapi.json', (_req: Request, res: Response) => {
    res.status(200).json(getOpenApiDocument());
  });

  app.use(
    '/docs',
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:",
      );
      next();
    },
    swaggerUi.serve,
    swaggerUi.setup(null, {
      swaggerOptions: {
        url: '/openapi.json',
        persistAuthorization: true,
      },
      customSiteTitle: 'Heron Claims — Public Partner API Docs',
    }),
  );

  // Public Partner REST API (/public/v1/*)
  app.use('/public/v1/claims', withMetricsMount('/public/v1/claims'), createPublicClaimsRouter());

  // App REST API (/api/v1/*) — coarse IP safeguard before per-user & per-action rate limiters
  app.use('/api/v1', appApiIpRateLimit);
  app.use('/api/v1/auth', withMetricsMount('/api/v1/auth'), createAuthRouter());
  app.use('/api/v1/organisation', withMetricsMount('/api/v1/organisation'), createOrganisationRouter());
  app.use('/api/v1/users', withMetricsMount('/api/v1/users'), createUsersRouter());
  app.use('/api/v1/policies', withMetricsMount('/api/v1/policies'), createPoliciesRouter());
  app.use('/api/v1/approval-rules', withMetricsMount('/api/v1/approval-rules'), createApprovalRulesRouter());
  app.use('/api/v1/api-keys', withMetricsMount('/api/v1/api-keys'), createApiKeysRouter());
  app.use('/api/v1/webhooks', withMetricsMount('/api/v1/webhooks'), createWebhooksRouter());
  app.use('/api/v1/audit-logs', withMetricsMount('/api/v1/audit-logs'), createAuditLogsRouter());
  app.use('/api/v1/reports', withMetricsMount('/api/v1/reports'), createReportsRouter());
  app.use('/api/v1/exports', withMetricsMount('/api/v1/exports'), createExportsRouter());
  app.use('/api/v1/claims', withMetricsMount('/api/v1/claims'), createClaimsRouter());

  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Resource not found',
      },
    });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({
          error: {
            code: 'FILE_TOO_LARGE',
            message: 'PDF file exceeds the maximum allowed size of 10 MB',
          },
        });
        return;
      }
      res.status(400).json({
        error: {
          code: 'INVALID_UPLOAD',
          message: err.message,
        },
      });
      return;
    }

    if (err instanceof AppError) {
      const conflictClaim =
        err.code === 'VERSION_CONFLICT' &&
        err.details &&
        typeof err.details === 'object' &&
        'currentClaim' in err.details
          ? (err.details as { currentClaim: unknown }).currentClaim
          : undefined;

      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
        ...(conflictClaim !== undefined ? { currentClaim: conflictClaim } : {}),
      });
      return;
    }

    if (err instanceof ZodError) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: err.issues[0]?.message ?? 'Request validation failed',
          details: err.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      });
      return;
    }

    if (
      err instanceof SyntaxError &&
      'status' in err &&
      (err as { status?: number }).status === 400
    ) {
      res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Request body contains malformed JSON',
        },
      });
      return;
    }

    const fallbackBase =
      typeof res.locals?.metricsBaseUrl === 'string' ? res.locals.metricsBaseUrl : undefined;
    getLogger().error(
      {
        err,
        event: 'http.unhandled_error',
        requestId: req.requestId,
        method: req.method.toUpperCase(),
        route: normalizeHttpRoute(req, fallbackBase),
      },
      'Unhandled server error',
    );
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
      },
    });
  });

  return app;
}
