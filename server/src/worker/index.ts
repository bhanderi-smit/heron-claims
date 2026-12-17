import http from 'node:http';
import { getEnv } from '../config/env.js';
import { closeDbPool, getDbPool } from '../infra/db.js';
import { checkReadiness } from '../infra/health.js';
import { initLogger } from '../infra/logger.js';
import { closeMailer } from '../infra/mailer.js';
import {
  attachWorkerMetrics,
  getMetricsPayload,
  initMetrics,
  isMetricsRequestAuthorized,
} from '../infra/metrics.js';
import {
  closeQueues,
  CSV_EXPORT_QUEUE,
  EMAIL_NOTIFICATION_QUEUE,
  OVERDUE_DEADLINE_SCAN_QUEUE,
  PDF_EXTRACTION_QUEUE,
  registerOverdueScanRepeatableJob,
  WEBHOOK_DELIVERY_QUEUE,
} from '../infra/queues.js';
import { closeRedisClient, getRedisClient } from '../infra/redis.js';
import { closeS3Client, getS3Client } from '../infra/s3.js';
import { closeRealtimeEmitter } from '../realtime/events.js';
import { createCsvExportWorker } from './csvExportWorker.js';
import { createEmailNotificationWorker } from './emailNotificationWorker.js';
import { createOverdueDeadlineWorker } from './overdueDeadlineWorker.js';
import { createPdfExtractionWorker } from './pdfExtractionWorker.js';
import { createWebhookDeliveryWorker } from './webhookDeliveryWorker.js';

const env = getEnv();
const logger = initLogger('worker');

// Initialize backing clients, metrics registry, and BullMQ consumers
getDbPool();
getRedisClient();
getS3Client();
initMetrics('worker');

const pdfExtractionWorker = createPdfExtractionWorker(env.INSTANCE_ID);
const emailNotificationWorker = createEmailNotificationWorker(env.INSTANCE_ID);
const overdueDeadlineWorker = createOverdueDeadlineWorker(env.INSTANCE_ID);
const webhookDeliveryWorker = createWebhookDeliveryWorker(env.INSTANCE_ID);
const csvExportWorker = createCsvExportWorker(env.INSTANCE_ID);

attachWorkerMetrics(pdfExtractionWorker, PDF_EXTRACTION_QUEUE);
attachWorkerMetrics(emailNotificationWorker, EMAIL_NOTIFICATION_QUEUE);
attachWorkerMetrics(overdueDeadlineWorker, OVERDUE_DEADLINE_SCAN_QUEUE);
attachWorkerMetrics(webhookDeliveryWorker, WEBHOOK_DELIVERY_QUEUE);
attachWorkerMetrics(csvExportWorker, CSV_EXPORT_QUEUE);

void registerOverdueScanRepeatableJob()
  .then(() => {
    logger.info(
      { event: 'worker.scheduler_registered', queue: OVERDUE_DEADLINE_SCAN_QUEUE, pattern: '* * * * *' },
      'Registered repeatable overdue-deadline-scan scheduler',
    );
  })
  .catch((err) => {
    logger.error(
      { err, event: 'worker.scheduler_register_failed', queue: OVERDUE_DEADLINE_SCAN_QUEUE },
      'Failed to register overdue-deadline-scan scheduler',
    );
  });

const healthServer = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Instance-Id', env.INSTANCE_ID);

  if (req.method === 'GET' && req.url === '/health/live') {
    res.statusCode = 200;
    res.end(JSON.stringify({ status: 'ok', instanceId: env.INSTANCE_ID }));
    return;
  }

  if (req.method === 'GET' && req.url === '/health/ready') {
    void checkReadiness()
      .then((result) => {
        res.statusCode = result.ready ? 200 : 503;
        res.end(JSON.stringify(result.body));
      })
      .catch(() => {
        res.statusCode = 503;
        res.end(
          JSON.stringify({
            status: 'not_ready',
            instanceId: env.INSTANCE_ID,
            checks: { mysql: 'error', redis: 'error', s3: 'error' },
          }),
        );
      });
    return;
  }

  if (req.method === 'GET' && req.url === '/metrics') {
    if (!isMetricsRequestAuthorized(req.headers.authorization)) {
      res.statusCode = 401;
      res.end(
        JSON.stringify({
          error: { code: 'UNAUTHORIZED', message: 'Valid Bearer metrics token required' },
        }),
      );
      return;
    }
    void getMetricsPayload('worker')
      .then(({ contentType, body }) => {
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-store');
        res.statusCode = 200;
        res.end(body);
      })
      .catch(() => {
        res.statusCode = 500;
        res.end(
          JSON.stringify({
            error: { code: 'METRICS_ERROR', message: 'Failed to collect worker metrics' },
          }),
        );
      });
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
});

healthServer.listen(env.WORKER_HEALTH_PORT, '0.0.0.0', () => {
  logger.info(
    {
      event: 'worker.listening',
      port: env.WORKER_HEALTH_PORT,
      queues: [
        PDF_EXTRACTION_QUEUE,
        EMAIL_NOTIFICATION_QUEUE,
        WEBHOOK_DELIVERY_QUEUE,
        CSV_EXPORT_QUEUE,
        OVERDUE_DEADLINE_SCAN_QUEUE,
      ],
    },
    'Worker health server listening and BullMQ consumers active',
  );
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ event: 'worker.shutdown', signal }, 'Received signal; shutting down worker');

  await new Promise<void>((resolve) => {
    healthServer.close(() => resolve());
  });

  await Promise.allSettled([
    pdfExtractionWorker.close(),
    emailNotificationWorker.close(),
    overdueDeadlineWorker.close(),
    webhookDeliveryWorker.close(),
    csvExportWorker.close(),
    closeQueues(),
    closeMailer(),
    closeRealtimeEmitter(),
    closeDbPool(),
    closeRedisClient(),
  ]);
  closeS3Client();
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
