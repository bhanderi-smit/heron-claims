import http from 'node:http';
import { getEnv } from '../config/env.js';
import { closeDbPool, getDbPool } from '../infra/db.js';
import { checkReadiness } from '../infra/health.js';
import { closeMailer } from '../infra/mailer.js';
import { closeQueues, registerOverdueScanRepeatableJob } from '../infra/queues.js';
import { closeRedisClient, getRedisClient } from '../infra/redis.js';
import { closeS3Client, getS3Client } from '../infra/s3.js';
import { closeRealtimeEmitter } from '../realtime/events.js';
import { createCsvExportWorker } from './csvExportWorker.js';
import { createEmailNotificationWorker } from './emailNotificationWorker.js';
import { createOverdueDeadlineWorker } from './overdueDeadlineWorker.js';
import { createPdfExtractionWorker } from './pdfExtractionWorker.js';
import { createWebhookDeliveryWorker } from './webhookDeliveryWorker.js';

const env = getEnv();

// Initialize backing clients and BullMQ consumers
getDbPool();
getRedisClient();
getS3Client();

const pdfExtractionWorker = createPdfExtractionWorker(env.INSTANCE_ID);
const emailNotificationWorker = createEmailNotificationWorker(env.INSTANCE_ID);
const overdueDeadlineWorker = createOverdueDeadlineWorker(env.INSTANCE_ID);
const webhookDeliveryWorker = createWebhookDeliveryWorker(env.INSTANCE_ID);
const csvExportWorker = createCsvExportWorker(env.INSTANCE_ID);

void registerOverdueScanRepeatableJob()
  .then(() => {
    console.log(
      `[${env.INSTANCE_ID}] Registered repeatable overdue-deadline-scan scheduler (* * * * *)`,
    );
  })
  .catch((err) => {
    console.error(`[${env.INSTANCE_ID}] Failed to register overdue-deadline-scan scheduler:`, err);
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

  res.statusCode = 404;
  res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
});

healthServer.listen(env.WORKER_HEALTH_PORT, '0.0.0.0', () => {
  console.log(
    `[${env.INSTANCE_ID}] Worker health server listening on port ${env.WORKER_HEALTH_PORT} (pdf-extraction, email-notification, webhook-delivery, csv-export, overdue-deadline-scan active)`,
  );
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[${env.INSTANCE_ID}] Received ${signal}; shutting down worker...`);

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
