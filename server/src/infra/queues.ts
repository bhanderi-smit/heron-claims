import { Queue } from 'bullmq';
import { getBullMqConnectionOptions } from './redis.js';

export const PDF_EXTRACTION_QUEUE = 'pdf-extraction';
export const EMAIL_NOTIFICATION_QUEUE = 'email-notification';
export const WEBHOOK_DELIVERY_QUEUE = 'webhook-delivery';
export const CSV_EXPORT_QUEUE = 'csv-export';
export const OVERDUE_DEADLINE_SCAN_QUEUE = 'overdue-deadline-scan';
export const OVERDUE_SCAN_SCHEDULER_ID = 'overdue-deadline-scan-every-minute';

/** E12: 5 exponential-backoff retry delays (5s, 30s, 2m, 10m, 30m). */
export const WEBHOOK_RETRY_DELAYS_MS = [
  5_000,
  30_000,
  120_000,
  600_000,
  1_800_000,
] as const;

export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_DELAYS_MS.length + 1; // 1 initial + 5 retries

export interface PdfExtractionJobData {
  claimId: string;
  organisationId: string;
  s3Key: string;
}

export type EmailNotificationJobData =
  | {
      type: 'APPROVAL_REQUIRED';
      organisationId: string;
      claimId: string;
      assessmentCycle: number;
      reason: 'ACKNOWLEDGED' | 'INFO_RESPONDED' | 'REASSIGNED';
      targetUserIds?: string[];
    }
  | {
      type: 'CLAIM_DENIED_OR_INFO_REQUESTED';
      organisationId: string;
      claimId: string;
      outcome: 'DENIED' | 'INFORMATION_REQUESTED';
      reasonOrComment: string;
      actorUserName?: string | null;
      matchedRuleName?: string | null;
    }
  | {
      type: 'ACKNOWLEDGEMENT_OVERDUE';
      organisationId: string;
      claimId: string;
    }
  | {
      type: 'CLAIM_COMMENT_MENTION';
      organisationId: string;
      claimId: string;
      commentId: string;
      authorUserId: string;
      authorUserName: string;
      authorRole: string;
      commentBody: string;
      mentionedUserIds: string[];
    };

export interface OverdueScanJobData {
  source: 'SCHEDULED' | 'MANUAL';
  triggeredAt?: string;
}

export interface WebhookDeliveryJobData {
  deliveryId: string;
  webhookId: string;
  organisationId: string;
  eventType: string;
}

export interface CsvExportJobData {
  exportJobId: string;
  organisationId: string;
  requestedByUserId: string;
}

let pdfExtractionQueue: Queue<PdfExtractionJobData> | null = null;
let emailNotificationQueue: Queue<EmailNotificationJobData> | null = null;
let webhookDeliveryQueue: Queue<WebhookDeliveryJobData> | null = null;
let csvExportQueue: Queue<CsvExportJobData> | null = null;
let overdueDeadlineScanQueue: Queue<OverdueScanJobData> | null = null;

export function getPdfExtractionQueue(): Queue<PdfExtractionJobData> {
  if (!pdfExtractionQueue) {
    pdfExtractionQueue = new Queue<PdfExtractionJobData>(PDF_EXTRACTION_QUEUE, {
      connection: getBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    });
  }
  return pdfExtractionQueue;
}

export function getEmailNotificationQueue(): Queue<EmailNotificationJobData> {
  if (!emailNotificationQueue) {
    emailNotificationQueue = new Queue<EmailNotificationJobData>(EMAIL_NOTIFICATION_QUEUE, {
      connection: getBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    });
  }
  return emailNotificationQueue;
}

export function getOverdueDeadlineScanQueue(): Queue<OverdueScanJobData> {
  if (!overdueDeadlineScanQueue) {
    overdueDeadlineScanQueue = new Queue<OverdueScanJobData>(OVERDUE_DEADLINE_SCAN_QUEUE, {
      connection: getBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: 200,
        removeOnFail: 200,
      },
    });
  }
  return overdueDeadlineScanQueue;
}

export function getWebhookDeliveryQueue(): Queue<WebhookDeliveryJobData> {
  if (!webhookDeliveryQueue) {
    webhookDeliveryQueue = new Queue<WebhookDeliveryJobData>(WEBHOOK_DELIVERY_QUEUE, {
      connection: getBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: WEBHOOK_MAX_ATTEMPTS,
        backoff: {
          type: 'webhook-schedule',
        },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    });
  }
  return webhookDeliveryQueue;
}

export function getCsvExportQueue(): Queue<CsvExportJobData> {
  if (!csvExportQueue) {
    csvExportQueue = new Queue<CsvExportJobData>(CSV_EXPORT_QUEUE, {
      connection: getBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 2,
        backoff: {
          type: 'exponential',
          delay: 3000,
        },
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    });
  }
  return csvExportQueue;
}

export async function enqueuePdfExtractionJob(
  data: PdfExtractionJobData,
  options: { jobId?: string } = {},
): Promise<string> {
  const queue = getPdfExtractionQueue();
  const job = await queue.add('extract-claim-pdf', data, {
    jobId: options.jobId ?? `pdf-extract-${data.claimId}`,
  });
  return job.id ?? data.claimId;
}

export const METRICS_QUEUE_NAMES = [
  PDF_EXTRACTION_QUEUE,
  EMAIL_NOTIFICATION_QUEUE,
  WEBHOOK_DELIVERY_QUEUE,
  CSV_EXPORT_QUEUE,
  OVERDUE_DEADLINE_SCAN_QUEUE,
] as const;

export function getQueuesForMetrics(): Array<{ name: string; queue: Queue }> {
  return [
    { name: PDF_EXTRACTION_QUEUE, queue: getPdfExtractionQueue() },
    { name: EMAIL_NOTIFICATION_QUEUE, queue: getEmailNotificationQueue() },
    { name: WEBHOOK_DELIVERY_QUEUE, queue: getWebhookDeliveryQueue() },
    { name: CSV_EXPORT_QUEUE, queue: getCsvExportQueue() },
    { name: OVERDUE_DEADLINE_SCAN_QUEUE, queue: getOverdueDeadlineScanQueue() },
  ];
}

export async function enqueueEmailNotificationJob(
  data: EmailNotificationJobData,
): Promise<string> {
  const queue = getEmailNotificationQueue();
  const job = await queue.add(data.type.toLowerCase(), data);
  return job.id ?? '';
}

export async function enqueueWebhookDeliveryJob(
  data: WebhookDeliveryJobData,
  customQueue?: Queue<WebhookDeliveryJobData>,
): Promise<string> {
  const queue = customQueue ?? getWebhookDeliveryQueue();
  const job = await queue.add(data.eventType, data, {
    jobId: `wh-delivery-${data.deliveryId}`,
  });
  return job.id ?? data.deliveryId;
}

export async function enqueueCsvExportJob(data: CsvExportJobData): Promise<string> {
  const queue = getCsvExportQueue();
  const job = await queue.add('export-claims-csv', data, {
    jobId: `csv-export-${data.exportJobId}`,
  });
  return job.id ?? data.exportJobId;
}

export async function registerOverdueScanRepeatableJob(): Promise<void> {
  const queue = getOverdueDeadlineScanQueue();
  await queue.upsertJobScheduler(
    OVERDUE_SCAN_SCHEDULER_ID,
    { pattern: '* * * * *' },
    {
      name: 'scan-overdue-claims',
      data: { source: 'SCHEDULED' },
    },
  );
}

export async function enqueueImmediateOverdueScan(): Promise<string> {
  const queue = getOverdueDeadlineScanQueue();
  const job = await queue.add('scan-overdue-claims', {
    source: 'MANUAL',
    triggeredAt: new Date().toISOString(),
  });
  return job.id ?? '';
}

export async function closeQueues(): Promise<void> {
  const closers: Array<Promise<void>> = [];

  if (pdfExtractionQueue) {
    const current = pdfExtractionQueue;
    pdfExtractionQueue = null;
    closers.push(current.close());
  }
  if (emailNotificationQueue) {
    const current = emailNotificationQueue;
    emailNotificationQueue = null;
    closers.push(current.close());
  }
  if (webhookDeliveryQueue) {
    const current = webhookDeliveryQueue;
    webhookDeliveryQueue = null;
    closers.push(current.close());
  }
  if (csvExportQueue) {
    const current = csvExportQueue;
    csvExportQueue = null;
    closers.push(current.close());
  }
  if (overdueDeadlineScanQueue) {
    const current = overdueDeadlineScanQueue;
    overdueDeadlineScanQueue = null;
    closers.push(current.close());
  }

  await Promise.allSettled(closers);
}
