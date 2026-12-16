import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { getEnv } from '../config/env.js';
import { checkReadiness } from '../infra/health.js';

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
        allowedHeaders: ['Authorization', 'Content-Type'],
        exposedHeaders: ['X-Instance-Id', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Retry-After'],
      }),
    );
  }

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Instance-Id', env.INSTANCE_ID);
    next();
  });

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

  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Resource not found',
      },
    });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error(`[${env.INSTANCE_ID}] Unhandled error:`, err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
      },
    });
  });

  return app;
}
