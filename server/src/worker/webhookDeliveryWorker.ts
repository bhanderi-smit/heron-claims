import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { RowDataPacket } from 'mysql2/promise';
import { getEnv } from '../config/env.js';
import { computeWebhookSignature } from '../domain/apiKeyUtils.js';
import { SsrfValidationError, validateWebhookUrl } from '../domain/ssrf.js';
import { getDbPool } from '../infra/db.js';
import { createChildLogger } from '../infra/logger.js';
import {
  WEBHOOK_DELIVERY_QUEUE,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_DELAYS_MS,
  type WebhookDeliveryJobData,
} from '../infra/queues.js';
import { getBullMqConnectionOptions } from '../infra/redis.js';

export const WEBHOOK_HTTP_TIMEOUT_MS = 10_000;

interface DeliveryWithWebhookRow extends RowDataPacket {
  delivery_id: string;
  organisation_id: string;
  webhook_id: string;
  event_type: string;
  payload_json: string | Record<string, unknown>;
  delivery_status: 'PENDING' | 'DELIVERED' | 'FAILED';
  webhook_url: string | null;
  webhook_secret: string | null;
  webhook_is_active: number | boolean | null;
}

export interface WebhookWorkerOptions {
  queueName?: string;
  allowPrivateNetworks?: boolean;
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
}

function serializePayload(raw: string | Record<string, unknown>): string {
  if (typeof raw === 'string') {
    return raw;
  }
  return JSON.stringify(raw);
}

export function createWebhookDeliveryWorker(
  instanceId: string,
  options: WebhookWorkerOptions = {},
): Worker<WebhookDeliveryJobData> {
  const env = getEnv();
  const queueName = options.queueName ?? WEBHOOK_DELIVERY_QUEUE;
  const allowPrivateNetworks =
    options.allowPrivateNetworks ?? env.WEBHOOK_ALLOW_PRIVATE_NETWORKS;
  const retryDelaysMs = options.retryDelaysMs ?? WEBHOOK_RETRY_DELAYS_MS;
  const timeoutMs = options.timeoutMs ?? WEBHOOK_HTTP_TIMEOUT_MS;

  const worker = new Worker<WebhookDeliveryJobData>(
    queueName,
    async (job: Job<WebhookDeliveryJobData>) => {
      const { deliveryId, organisationId } = job.data;
      const attemptNumber = job.attemptsMade + 1;
      const maxAttempts = job.opts.attempts ?? WEBHOOK_MAX_ATTEMPTS;
      const hasMoreRetries = attemptNumber < maxAttempts;
      const nextDelayMs = hasMoreRetries
        ? (retryDelaysMs[attemptNumber - 1] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 5_000)
        : null;

      const pool = getDbPool();
      const [rows] = await pool.execute<DeliveryWithWebhookRow[]>(
        `SELECT
           wd.id AS delivery_id,
           wd.organisation_id,
           wd.webhook_id,
           wd.event_type,
           wd.payload_json,
           wd.status AS delivery_status,
           w.url AS webhook_url,
           w.secret AS webhook_secret,
           w.is_active AS webhook_is_active
         FROM webhook_deliveries wd
         LEFT JOIN webhooks w
           ON w.id = wd.webhook_id AND w.organisation_id = wd.organisation_id
         WHERE wd.id = ? AND wd.organisation_id = ?
         LIMIT 1`,
        [deliveryId, organisationId],
      );

      const row = rows[0];
      if (!row) {
        return { skipped: true, reason: 'DELIVERY_NOT_FOUND' };
      }
      if (row.delivery_status === 'DELIVERED') {
        return { skipped: true, reason: 'ALREADY_DELIVERED' };
      }

      if (!row.webhook_url || !row.webhook_secret || !Boolean(row.webhook_is_active)) {
        await pool.execute(
          `UPDATE webhook_deliveries
           SET attempt_count = ?, status = 'FAILED', last_error = ?, next_retry_at = NULL
           WHERE id = ? AND organisation_id = ?`,
          [
            attemptNumber,
            'Webhook endpoint is inactive or deleted',
            deliveryId,
            organisationId,
          ],
        );
        throw new UnrecoverableError('Webhook endpoint is inactive or deleted');
      }

      // E12: Pre-dispatch DNS resolution & IP SSRF validation immediately before HTTP request
      try {
        await validateWebhookUrl(row.webhook_url, {
          allowPrivateNetworks,
          requireDnsResolution: true,
        });
      } catch (err) {
        const msg =
          err instanceof SsrfValidationError
            ? `${err.code}: ${err.message}`
            : err instanceof Error
              ? err.message
              : 'SSRF validation failed';
        await pool.execute(
          `UPDATE webhook_deliveries
           SET attempt_count = ?, status = 'FAILED', last_http_status = NULL,
               last_error = ?, next_retry_at = NULL
           WHERE id = ? AND organisation_id = ?`,
          [attemptNumber, msg.slice(0, 1000), deliveryId, organisationId],
        );
        throw new UnrecoverableError(msg);
      }

      const rawBody = serializePayload(row.payload_json);
      const signature = computeWebhookSignature(row.webhook_secret, rawBody);

      let httpStatus: number | null = null;
      let failureMessage: string | null = null;

      try {
        const response = await fetch(row.webhook_url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'HeronClaims-Webhook/1.0',
            'X-Heron-Event': row.event_type,
            'X-Heron-Delivery': deliveryId,
            'X-Heron-Signature': signature,
          },
          body: rawBody,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });

        httpStatus = response.status;

        if (response.status >= 200 && response.status < 300) {
          const deliveredAt = new Date();
          await pool.execute(
            `UPDATE webhook_deliveries
             SET attempt_count = ?,
                 status = 'DELIVERED',
                 last_http_status = ?,
                 last_error = NULL,
                 next_retry_at = NULL,
                 delivered_at = ?
             WHERE id = ? AND organisation_id = ?`,
            [attemptNumber, response.status, deliveredAt, deliveryId, organisationId],
          );

          return {
            delivered: true,
            deliveryId,
            httpStatus: response.status,
            attemptNumber,
          };
        }

        const bodySnippet = await response
          .text()
          .then((t) => t.slice(0, 200))
          .catch(() => '');
        failureMessage =
          response.status >= 300 && response.status < 400
            ? `Redirect responses (${response.status}) are rejected for webhook security`
            : `HTTP ${response.status}${bodySnippet ? `: ${bodySnippet}` : ''}`;
      } catch (err) {
        failureMessage =
          err instanceof Error ? err.message : 'Webhook HTTP request failed';
      }

      const nextRetryAt =
        hasMoreRetries && nextDelayMs !== null
          ? new Date(Date.now() + nextDelayMs)
          : null;
      const nextStatus = hasMoreRetries ? 'PENDING' : 'FAILED';

      await pool.execute(
        `UPDATE webhook_deliveries
         SET attempt_count = ?,
             status = ?,
             last_http_status = ?,
             last_error = ?,
             next_retry_at = ?
         WHERE id = ? AND organisation_id = ?`,
        [
          attemptNumber,
          nextStatus,
          httpStatus,
          (failureMessage ?? 'Webhook delivery failed').slice(0, 1000),
          nextRetryAt,
          deliveryId,
          organisationId,
        ],
      );

      throw new Error(failureMessage ?? 'Webhook delivery failed');
    },
    {
      connection: getBullMqConnectionOptions(),
      concurrency: 5,
      settings: {
        backoffStrategy: (attemptsMade: number) => {
          const idx = Math.max(0, attemptsMade - 1);
          return retryDelaysMs[idx] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 5_000;
        },
      },
    },
  );

  const log = createChildLogger({ worker: queueName });

  worker.on('failed', (job, err) => {
    if (queueName === WEBHOOK_DELIVERY_QUEUE) {
      log.warn(
        {
          err,
          event: 'worker.webhook_delivery.attempt_failed',
          jobId: job?.id ?? 'unknown',
          deliveryId: job?.data?.deliveryId,
          attemptsMade: job?.attemptsMade ?? 0,
        },
        'Webhook delivery attempt failed',
      );
    }
  });

  worker.on('error', (err) => {
    log.error({ err, event: 'worker.error' }, 'Webhook delivery worker error');
  });

  return worker;
}
