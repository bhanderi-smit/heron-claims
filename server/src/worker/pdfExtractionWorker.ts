import { UnrecoverableError, Worker, type Job } from 'bullmq';
import type { RowDataPacket } from 'mysql2/promise';
import { writeAuditLog } from '../api/services/audit.js';
import type { ApproverGroupType, ClaimPriority, ClaimStatus, ExtractionStatus } from '../domain/enums.js';
import { extractClaimFromPdfBuffer } from '../domain/pdfExtractor.js';
import { getDbPool } from '../infra/db.js';
import { createChildLogger } from '../infra/logger.js';
import { PDF_EXTRACTION_QUEUE, type PdfExtractionJobData } from '../infra/queues.js';
import { getBullMqConnectionOptions } from '../infra/redis.js';
import { getObjectBuffer } from '../infra/s3.js';
import { emitClaimEvent } from '../realtime/events.js';

interface ClaimSnapshotRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  claim_reference: string;
  status: ClaimStatus;
  extraction_status: ExtractionStatus;
  priority: ClaimPriority | null;
  approver_group_type: ApproverGroupType | null;
  acknowledged_by_user_id: string | null;
  total_paid: string;
  amount_payable: string | null;
  version: number;
  updated_at: Date | string;
}

async function emitExtractionRealtimeEvent(
  claimId: string,
  organisationId: string,
  eventKind: 'EXTRACTION_COMPLETED' | 'EXTRACTION_FAILED',
): Promise<void> {
  const pool = getDbPool();
  const [rows] = await pool.execute<ClaimSnapshotRow[]>(
    `SELECT
       id, organisation_id, claim_reference, status, extraction_status, priority,
       approver_group_type, acknowledged_by_user_id, total_paid, amount_payable,
       version, updated_at
     FROM claims
     WHERE id = ? AND organisation_id = ?
     LIMIT 1`,
    [claimId, organisationId],
  );
  const row = rows[0];
  if (!row) return;

  await emitClaimEvent('claim:extraction_completed', {
    claimId: row.id,
    organisationId: row.organisation_id,
    claimReference: row.claim_reference,
    status: row.status,
    extractionStatus: row.extraction_status,
    priority: row.priority,
    version: Number(row.version),
    approverGroupType: row.approver_group_type,
    acknowledgedByUserId: row.acknowledged_by_user_id,
    totalPaid: String(row.total_paid),
    amountPayable: row.amount_payable !== null ? String(row.amount_payable) : null,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString(),
    eventKind,
  });
}

const PERMANENT_PDF_ERROR_NAMES = new Set([
  'InvalidPDFException',
  'MissingPDFException',
  'PasswordException',
  'FormatError',
]);

async function markExtractionFailed(
  claimId: string,
  organisationId: string,
  errorMessage: string,
): Promise<void> {
  const pool = getDbPool();
  await pool.execute(
    `UPDATE claims
     SET extraction_status = 'FAILED', extraction_error = ?, version = version + 1, updated_at = ?
     WHERE id = ? AND organisation_id = ?`,
    [errorMessage, new Date(), claimId, organisationId],
  );
  await writeAuditLog(pool, {
    organisationId,
    entityType: 'CLAIM',
    entityId: claimId,
    action: 'CLAIM_EXTRACTION_FAILED',
    actorType: 'SYSTEM',
    changes: {
      before: { extractionStatus: 'PROCESSING' },
      after: { extractionStatus: 'FAILED', error: errorMessage },
    },
  });

  await emitExtractionRealtimeEvent(claimId, organisationId, 'EXTRACTION_FAILED');
}

export async function processPdfExtractionJob(job: Job<PdfExtractionJobData>): Promise<void> {
  const { claimId, organisationId, s3Key } = job.data;
  const pool = getDbPool();

  const [existingRows] = await pool.execute<RowDataPacket[]>(
    `SELECT id FROM claims WHERE id = ? AND organisation_id = ? LIMIT 1`,
    [claimId, organisationId],
  );
  if (!existingRows[0]) {
    // Claim was deleted (e.g. test cleanup); skip safely without retrying
    return;
  }

  await pool.execute(
    `UPDATE claims
     SET extraction_status = 'PROCESSING', extraction_error = NULL, updated_at = ?
     WHERE id = ? AND organisation_id = ?`,
    [new Date(), claimId, organisationId],
  );

  const pdfBuffer = await getObjectBuffer(s3Key);

  let rawText: string;
  let fields: Awaited<ReturnType<typeof extractClaimFromPdfBuffer>>['fields'];
  try {
    const extracted = await extractClaimFromPdfBuffer(pdfBuffer);
    rawText = extracted.rawText;
    fields = extracted.fields;
  } catch (err) {
    const errObj = err instanceof Error ? err : new Error('Failed to parse PDF document');
    const message = errObj.message.slice(0, 1000);
    if (PERMANENT_PDF_ERROR_NAMES.has(errObj.name) || /Invalid PDF/i.test(message)) {
      await markExtractionFailed(claimId, organisationId, message);
      throw new UnrecoverableError(message);
    }
    throw errObj;
  }

  const now = new Date();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Preserve any manual edits a Handler may have already saved while extraction was running (COALESCE)
    await conn.execute(
      `UPDATE claims
       SET
         extraction_status = 'COMPLETED',
         extraction_error = NULL,
         extracted_text = ?,
         extracted_fields_json = ?,
         policy_number_value = COALESCE(policy_number_value, ?),
         policyholder_name_value = COALESCE(policyholder_name_value, ?),
         incident_date = COALESCE(incident_date, ?),
         type_of_loss = COALESCE(type_of_loss, ?),
         amount_claimed = COALESCE(amount_claimed, ?),
         description = COALESCE(description, ?),
         version = version + 1,
         updated_at = ?
       WHERE id = ? AND organisation_id = ?`,
      [
        rawText,
        JSON.stringify(fields),
        fields.policyNumber.value,
        fields.policyholderName.value,
        fields.dateOfIncident.value,
        fields.typeOfLoss.value,
        fields.amountClaimed.value,
        fields.description.value,
        now,
        claimId,
        organisationId,
      ],
    );

    await writeAuditLog(conn, {
      organisationId,
      entityType: 'CLAIM',
      entityId: claimId,
      action: 'CLAIM_EXTRACTION_COMPLETED',
      actorType: 'SYSTEM',
      changes: {
        before: { extractionStatus: 'PROCESSING' },
        after: {
          extractionStatus: 'COMPLETED',
          warnings: fields.warnings,
          confidences: {
            policyNumber: fields.policyNumber.confidence,
            policyholderName: fields.policyholderName.confidence,
            dateOfIncident: fields.dateOfIncident.confidence,
            typeOfLoss: fields.typeOfLoss.confidence,
            amountClaimed: fields.amountClaimed.confidence,
            description: fields.description.confidence,
          },
        },
      },
    });

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  await emitExtractionRealtimeEvent(claimId, organisationId, 'EXTRACTION_COMPLETED');
}

export function createPdfExtractionWorker(instanceId: string): Worker<PdfExtractionJobData> {
  const worker = new Worker<PdfExtractionJobData>(
    PDF_EXTRACTION_QUEUE,
    async (job) => {
      await processPdfExtractionJob(job);
    },
    {
      connection: getBullMqConnectionOptions(),
      concurrency: 4,
    },
  );

  const log = createChildLogger({ worker: PDF_EXTRACTION_QUEUE });

  worker.on('failed', (job, err) => {
    const errorMessage = err?.message ? err.message.slice(0, 1000) : 'PDF extraction failed';
    log.error(
      {
        err,
        event: 'worker.job_failed',
        jobId: job?.id ?? 'unknown',
        claimId: job?.data?.claimId,
        attemptsMade: job?.attemptsMade ?? 0,
      },
      'PDF extraction job failed',
    );

    if (!job || err instanceof UnrecoverableError) return;
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade >= maxAttempts) {
      const { claimId, organisationId } = job.data;
      void markExtractionFailed(claimId, organisationId, errorMessage).catch((dbErr) => {
        log.error(
          { err: dbErr, event: 'worker.pdf_extraction.persist_failed_error', claimId, organisationId },
          'Failed to persist extraction FAILED status',
        );
      });
    }
  });

  worker.on('error', (err) => {
    log.error({ err, event: 'worker.error' }, 'PDF extraction worker error');
  });

  return worker;
}
