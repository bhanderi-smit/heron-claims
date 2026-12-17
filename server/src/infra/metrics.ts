import { timingSafeEqual } from 'node:crypto';
import type { Worker } from 'bullmq';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';
import { getEnv } from '../config/env.js';
import { getSocketIoServer } from '../realtime/events.js';
import { getQueuesForMetrics, METRICS_QUEUE_NAMES } from './queues.js';
import { getRedisClient } from './redis.js';

export type MetricsServiceRole = 'api' | 'worker';

export const RATE_LIMIT_SCOPES = [
  'public_api',
  'public_invalid_key',
  'auth_login_ip',
  'auth_login_account',
  'app_api',
  'app_api_ip',
  'heavy_export',
  'heavy_upload',
  'heavy_preview',
] as const;

export type RateLimitScope = (typeof RATE_LIMIT_SCOPES)[number];

const WORKER_JOBS_REDIS_KEY = 'metrics:worker:jobs';
const REDIS_SCRAPE_TIMEOUT_MS = 2_000;
const BULLMQ_STATES = ['waiting', 'active', 'delayed', 'failed'] as const;
const WORKER_STATUSES = ['completed', 'failed'] as const;

const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const WORKER_DURATION_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

interface MetricsState {
  service: MetricsServiceRole;
  register: Registry;
  httpRequestsTotal: Counter<'method' | 'route' | 'status_code'>;
  httpRequestDurationSeconds: Histogram<'method' | 'route' | 'status_code'>;
  rateLimitExceededTotal: Counter<'scope'>;
  workerJobsTotal: Counter<'queue' | 'status'>;
  workerJobDurationSeconds: Histogram<'queue' | 'status'>;
}

let state: MetricsState | null = null;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Metrics scrape timed out')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Produces a strictly bounded, low-cardinality route template label for HTTP metrics.
 * Uses `res.locals.metricsBaseUrl` as fallback when Express 5 unwinds `req.baseUrl` on errors.
 * Never returns raw UUIDs, query parameters, or arbitrary 404 paths.
 */
export function normalizeHttpRoute(
  req: Pick<Request, 'baseUrl' | 'path' | 'route'>,
  fallbackBaseUrl?: string,
): string {
  const pathStr = typeof req.path === 'string' ? req.path : '';
  const baseUrl =
    typeof req.baseUrl === 'string' && req.baseUrl.length > 0
      ? req.baseUrl
      : typeof fallbackBaseUrl === 'string'
        ? fallbackBaseUrl
        : '';

  if (pathStr === '/metrics' && baseUrl === '') {
    return '/metrics';
  }
  if (baseUrl === '/docs' || pathStr === '/docs' || pathStr.startsWith('/docs/')) {
    return '/docs';
  }

  const routePathRaw = req.route?.path as unknown;
  if (typeof routePathRaw === 'string') {
    const combined = `${baseUrl}${routePathRaw}`;
    if (combined.length > 1 && combined.endsWith('/')) {
      return combined.slice(0, -1);
    }
    return combined || '/';
  }
  if (Array.isArray(routePathRaw) && routePathRaw.length > 0 && typeof routePathRaw[0] === 'string') {
    const combined = `${baseUrl}${routePathRaw[0]}`;
    if (combined.length > 1 && combined.endsWith('/')) {
      return combined.slice(0, -1);
    }
    return combined || '/';
  }

  if (baseUrl.length > 0) {
    return baseUrl;
  }

  return '__unmatched__';
}

export function withMetricsMount(mountPrefix: string): RequestHandler {
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.locals.metricsBaseUrl = mountPrefix;
    next();
  };
}

/**
 * Constant-time Bearer token check for optional METRICS_AUTH_TOKEN protection.
 * When METRICS_AUTH_TOKEN is empty (default local Compose mode), scraping is open.
 */
export function isMetricsRequestAuthorized(
  authHeader: string | undefined,
  configuredToken: string = getEnv().METRICS_AUTH_TOKEN,
): boolean {
  const expected = configuredToken.trim();
  if (expected.length === 0) {
    return true;
  }
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function initMetrics(service: MetricsServiceRole = 'api'): MetricsState {
  if (state) {
    return state;
  }

  const env = getEnv();
  const register = new Registry();
  register.setDefaultLabels({
    service,
    instance_id: env.INSTANCE_ID,
  });

  collectDefaultMetrics({ register });

  const httpRequestsTotal = new Counter({
    name: 'heron_claims_http_requests_total',
    help: 'Total HTTP requests processed by the API server',
    labelNames: ['method', 'route', 'status_code'] as const,
    registers: [register],
  });

  const httpRequestDurationSeconds = new Histogram({
    name: 'heron_claims_http_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: HTTP_DURATION_BUCKETS,
    registers: [register],
  });

  const rateLimitExceededTotal = new Counter({
    name: 'heron_claims_rate_limit_exceeded_total',
    help: 'Total HTTP requests rejected with 429 due to rate limiting, partitioned by scope',
    labelNames: ['scope'] as const,
    registers: [register],
  });

  if (service === 'api') {
    for (const scope of RATE_LIMIT_SCOPES) {
      rateLimitExceededTotal.inc({ scope }, 0);
    }
  }

  const workerJobsTotal = new Counter({
    name: 'heron_claims_worker_jobs_total',
    help: 'Total BullMQ jobs processed by this worker instance',
    labelNames: ['queue', 'status'] as const,
    registers: [register],
  });

  const workerJobDurationSeconds = new Histogram({
    name: 'heron_claims_worker_job_duration_seconds',
    help: 'BullMQ worker job processing duration in seconds',
    labelNames: ['queue', 'status'] as const,
    buckets: WORKER_DURATION_BUCKETS,
    registers: [register],
  });

  // Pre-seed fixed queue/status series to 0 on worker so Prometheus immediately sees all label pairs
  if (service === 'worker') {
    for (const queue of METRICS_QUEUE_NAMES) {
      for (const status of WORKER_STATUSES) {
        workerJobsTotal.inc({ queue, status }, 0);
      }
    }
  }

  // Drift-free Socket.IO active connections gauge (read live from Socket.IO Engine on scrape)
  if (service === 'api') {
    new Gauge({
      name: 'heron_claims_socketio_connections_active',
      help: 'Current number of active Socket.IO connections on this API instance',
      registers: [register],
      collect() {
        const io = getSocketIoServer();
        const count = io?.engine?.clientsCount ?? 0;
        this.set(count);
      },
    });
  }

  // Shared BullMQ queue depth gauges (bounded to 5 queues x 4 states = 20 series)
  new Gauge({
    name: 'heron_claims_bullmq_queue_jobs',
    help: 'Current number of jobs in BullMQ queues by queue name and state',
    labelNames: ['queue', 'state'] as const,
    registers: [register],
    async collect() {
      const queues = getQueuesForMetrics();
      await Promise.all(
        queues.map(async ({ name, queue }) => {
          try {
            const counts = await withTimeout(
              queue.getJobCounts('waiting', 'active', 'delayed', 'failed'),
              REDIS_SCRAPE_TIMEOUT_MS,
            );
            for (const st of BULLMQ_STATES) {
              this.set({ queue: name, state: st }, Number(counts[st] ?? 0));
            }
          } catch {
            // Keep /metrics responsive even if Redis is temporarily unavailable
          }
        }),
      );
    },
  });

  // Cluster-wide worker job totals read from Redis hash (bounded to 5 queues x 2 statuses = 10 series)
  new Gauge({
    name: 'heron_claims_worker_jobs_cluster_total',
    help: 'Cluster-wide cumulative BullMQ worker job outcomes aggregated across worker instances',
    labelNames: ['queue', 'status'] as const,
    registers: [register],
    async collect() {
      try {
        const redis = getRedisClient();
        const hash = await withTimeout(redis.hgetall(WORKER_JOBS_REDIS_KEY), REDIS_SCRAPE_TIMEOUT_MS);
        for (const queue of METRICS_QUEUE_NAMES) {
          for (const status of WORKER_STATUSES) {
            const raw = hash[`${queue}:${status}`];
            this.set({ queue, status }, raw ? Number(raw) : 0);
          }
        }
      } catch {
        // Keep /metrics responsive even if Redis is temporarily unavailable
      }
    },
  });

  state = {
    service,
    register,
    httpRequestsTotal,
    httpRequestDurationSeconds,
    rateLimitExceededTotal,
    workerJobsTotal,
    workerJobDurationSeconds,
  };

  return state;
}

export function createHttpMetricsMiddleware(): RequestHandler {
  const metrics = initMetrics('api');

  return (req: Request, res: Response, next: NextFunction): void => {
    const startNs = process.hrtime.bigint();

    res.on('finish', () => {
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      const fallbackBase =
        typeof res.locals?.metricsBaseUrl === 'string' ? res.locals.metricsBaseUrl : undefined;
      const route = normalizeHttpRoute(req, fallbackBase);
      const labels = {
        method: req.method.toUpperCase(),
        route,
        status_code: String(res.statusCode),
      };
      metrics.httpRequestsTotal.inc(labels, 1);
      metrics.httpRequestDurationSeconds.observe(labels, Math.max(0, durationSec));
    });

    next();
  };
}

const KNOWN_RATE_LIMIT_SCOPES = new Set<string>(RATE_LIMIT_SCOPES);

export function recordRateLimitExceeded(scope: RateLimitScope): void {
  if (!KNOWN_RATE_LIMIT_SCOPES.has(scope)) {
    return;
  }
  const metrics = initMetrics('api');
  metrics.rateLimitExceededTotal.inc({ scope }, 1);
}

const KNOWN_QUEUE_SET = new Set<string>(METRICS_QUEUE_NAMES);

export function recordWorkerJobOutcome(
  queue: string,
  status: 'completed' | 'failed',
  durationSeconds?: number,
): void {
  if (!KNOWN_QUEUE_SET.has(queue)) {
    return;
  }
  const metrics = initMetrics('worker');
  metrics.workerJobsTotal.inc({ queue, status }, 1);
  if (durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds >= 0) {
    metrics.workerJobDurationSeconds.observe({ queue, status }, durationSeconds);
  }

  // Update cluster-wide Redis counter (best-effort, non-blocking)
  try {
    const redis = getRedisClient();
    void redis.hincrby(WORKER_JOBS_REDIS_KEY, `${queue}:${status}`, 1).catch(() => {});
  } catch {
    // Ignore Redis counter update errors so job processing is unaffected
  }
}

export function attachWorkerMetrics<T>(worker: Worker<T>, queueName: string): void {
  if (!KNOWN_QUEUE_SET.has(queueName)) {
    return;
  }

  worker.on('completed', (job) => {
    const durationSec =
      job?.processedOn && job?.finishedOn
        ? Math.max(0, (job.finishedOn - job.processedOn) / 1000)
        : undefined;
    recordWorkerJobOutcome(queueName, 'completed', durationSec);
  });

  worker.on('failed', (job) => {
    const durationSec =
      job?.processedOn && job?.finishedOn
        ? Math.max(0, (job.finishedOn - job.processedOn) / 1000)
        : undefined;
    recordWorkerJobOutcome(queueName, 'failed', durationSec);
  });
}

export async function getMetricsPayload(
  service: MetricsServiceRole = 'api',
): Promise<{ contentType: string; body: string }> {
  const metrics = initMetrics(service);
  const body = await metrics.register.metrics();
  return {
    contentType: metrics.register.contentType,
    body,
  };
}
