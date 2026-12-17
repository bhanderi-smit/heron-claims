import type { Queue } from 'bullmq';
import type { RowDataPacket } from 'mysql2/promise';
import type { WebhookEvent } from '../../domain/enums.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { getLogger } from '../../infra/logger.js';
import {
  enqueueWebhookDeliveryJob,
  type WebhookDeliveryJobData,
} from '../../infra/queues.js';

interface ActiveWebhookRow extends RowDataPacket {
  id: string;
  events_json: string | string[];
}

export interface DispatchWebhookEventInput {
  organisationId: string;
  eventType: WebhookEvent;
  data: Record<string, unknown>;
  /** Optional BullMQ queue override for isolated integration testing. */
  customQueue?: Queue<WebhookDeliveryJobData>;
}

function parseWebhookEvents(raw: string | string[]): WebhookEvent[] {
  if (Array.isArray(raw)) {
    return raw as WebhookEvent[];
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WebhookEvent[]) : [];
  } catch {
    return [];
  }
}

/**
 * Queries active webhooks in the organisation subscribed to `eventType`, creates
 * persistent `webhook_deliveries` records, and enqueues BullMQ delivery jobs.
 * Payloads are strictly DOB-free.
 */
export async function dispatchWebhookEvent(
  input: DispatchWebhookEventInput,
): Promise<string[]> {
  const pool = getDbPool();
  const [rows] = await pool.execute<ActiveWebhookRow[]>(
    `SELECT id, events_json
     FROM webhooks
     WHERE organisation_id = ? AND is_active = 1`,
    [input.organisationId],
  );

  const matchingWebhooks = rows.filter((row) =>
    parseWebhookEvents(row.events_json).includes(input.eventType),
  );

  if (matchingWebhooks.length === 0) {
    return [];
  }

  const now = new Date();
  const occurredAt = now.toISOString();
  const deliveryIds: string[] = [];

  for (const wh of matchingWebhooks) {
    const deliveryId = generateUuidV7();
    const payload = {
      id: deliveryId,
      event: input.eventType,
      occurredAt,
      organisationId: input.organisationId,
      data: input.data,
    };

    await pool.execute(
      `INSERT INTO webhook_deliveries (
         id, organisation_id, webhook_id, event_type, payload_json,
         attempt_count, status, created_at
       ) VALUES (?, ?, ?, ?, ?, 0, 'PENDING', ?)`,
      [
        deliveryId,
        input.organisationId,
        wh.id,
        input.eventType,
        JSON.stringify(payload),
        now,
      ],
    );

    await enqueueWebhookDeliveryJob(
      {
        deliveryId,
        webhookId: wh.id,
        organisationId: input.organisationId,
        eventType: input.eventType,
      },
      input.customQueue,
    );

    deliveryIds.push(deliveryId);
  }

  return deliveryIds;
}

export async function dispatchWebhookEventSafely(
  input: DispatchWebhookEventInput,
): Promise<void> {
  try {
    await dispatchWebhookEvent(input);
  } catch (err) {
    getLogger().error(
      {
        err,
        event: 'webhook.dispatch_failed',
        eventType: input.eventType,
        organisationId: input.organisationId,
      },
      'Failed to enqueue webhook delivery event',
    );
  }
}
