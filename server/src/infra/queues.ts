import { Queue } from 'bullmq';
import { getBullMqConnectionOptions } from './redis.js';

export const PDF_EXTRACTION_QUEUE = 'pdf-extraction';

export interface PdfExtractionJobData {
  claimId: string;
  organisationId: string;
  s3Key: string;
}

let pdfExtractionQueue: Queue<PdfExtractionJobData> | null = null;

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

export async function enqueuePdfExtractionJob(data: PdfExtractionJobData): Promise<string> {
  const queue = getPdfExtractionQueue();
  const job = await queue.add('extract-claim-pdf', data, {
    jobId: `pdf-extract-${data.claimId}`,
  });
  return job.id ?? data.claimId;
}

export async function closeQueues(): Promise<void> {
  if (pdfExtractionQueue) {
    const current = pdfExtractionQueue;
    pdfExtractionQueue = null;
    await current.close();
  }
}
