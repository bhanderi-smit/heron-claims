import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { Worker, type Job } from 'bullmq';
import type { RowDataPacket } from 'mysql2/promise';
import { buildClaimFilterWhere, type ClaimListFilterInput } from '../api/services/claimFilters.js';
import {
  formatClaimCsvLine,
  formatCsvRow,
  getClaimCsvHeaders,
  includePolicyholderDobInCsv,
} from '../domain/csv.js';
import type { UserRole } from '../domain/enums.js';
import { getDbPool } from '../infra/db.js';
import { createChildLogger } from '../infra/logger.js';
import { CSV_EXPORT_QUEUE, type CsvExportJobData } from '../infra/queues.js';
import { getBullMqConnectionOptions } from '../infra/redis.js';
import {
  buildExportCsvS3Key,
  deleteObjectQuietly,
  uploadStreamToS3,
} from '../infra/s3.js';
import { emitExportReady } from '../realtime/events.js';

const KEYSET_CHUNK_SIZE = 2000;

interface ExportJobRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  requested_by_user_id: string;
  filters_json: string | ClaimListFilterInput;
  status: string;
  requester_role: UserRole;
  requester_is_active: number | boolean;
}

interface ClaimExportChunkRow extends RowDataPacket {
  id: string;
  claim_reference: string;
  external_reference: string | null;
  status: string;
  priority: string | null;
  received_at: Date | string;
  acknowledgement_deadline_at: Date | string;
  acknowledged_at: Date | string | null;
  policy_number_value: string | null;
  policyholder_name_value: string | null;
  incident_date: Date | string | null;
  type_of_loss: string | null;
  amount_claimed: string | null;
  settlement_amount: string | null;
  excess_snapshot: string | null;
  amount_payable: string | null;
  total_paid: string;
  approved_at: Date | string | null;
  settled_at: Date | string | null;
  extraction_status: string;
  matched_rule_name_snapshot: string | null;
  denied_reason: string | null;
  description: string | null;
  p_policy_number: string | null;
  p_policyholder_name: string | null;
  p_policyholder_dob?: Date | string | null;
  p_cover_type: string | null;
}

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function toNullableIsoString(val: Date | string | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  return toIsoString(val);
}

function toNullableDateOnly(val: Date | string | null | undefined): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

function parseFiltersJson(raw: string | ClaimListFilterInput): ClaimListFilterInput {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as ClaimListFilterInput;
    } catch {
      return {};
    }
  }
  return raw ?? {};
}

async function writeChunkWithBackpressure(stream: PassThrough, data: string): Promise<void> {
  if (!stream.write(data, 'utf8')) {
    await once(stream, 'drain');
  }
}

export async function processCsvExportJob(
  data: CsvExportJobData,
  instanceId = 'worker',
): Promise<{ rowCount: number; s3Key: string }> {
  const pool = getDbPool();
  const startedAt = new Date();

  const [jobRows] = await pool.execute<ExportJobRow[]>(
    `SELECT
       ej.id, ej.organisation_id, ej.requested_by_user_id, ej.filters_json, ej.status,
       u.role AS requester_role, u.is_active AS requester_is_active
     FROM export_jobs ej
     JOIN users u
       ON u.id = ej.requested_by_user_id AND u.organisation_id = ej.organisation_id
     WHERE ej.id = ? AND ej.organisation_id = ?
     LIMIT 1`,
    [data.exportJobId, data.organisationId],
  );

  const exportRow = jobRows[0];
  if (!exportRow) {
    throw new Error(`Export job "${data.exportJobId}" not found in organisation "${data.organisationId}"`);
  }

  // Mark PROCESSING
  await pool.execute(
    `UPDATE export_jobs
     SET status = 'PROCESSING', error_message = NULL
     WHERE id = ? AND organisation_id = ?`,
    [exportRow.id, exportRow.organisation_id],
  );

  const role: UserRole = exportRow.requester_role;
  const includeDob = includePolicyholderDobInCsv(role);
  const filters = parseFiltersJson(exportRow.filters_json);
  const s3Key = buildExportCsvS3Key(exportRow.organisation_id, exportRow.id);

  const passThrough = new PassThrough({ highWaterMark: 256 * 1024 });
  const uploadPromise = uploadStreamToS3(s3Key, passThrough, 'text/csv; charset=utf-8');
  // Prevent unhandled rejection if passThrough fails before uploadPromise is awaited
  uploadPromise.catch(() => {});

  let rowCount = 0;

  try {
    const built = await buildClaimFilterWhere(
      pool,
      {
        organisationId: exportRow.organisation_id,
        userId: exportRow.requested_by_user_id,
        role,
      },
      filters,
      startedAt,
      'c',
    );

    // Always write role-aware header first (omits policyholder_dob for HANDLER)
    await writeChunkWithBackpressure(passThrough, formatCsvRow(getClaimCsvHeaders(role)));

    if (!built.emptyResult) {
      // Strictly omit p.policyholder_dob from SQL projection for HANDLER (E1 defense in depth)
      const dobSelect = includeDob ? ', p.policyholder_dob AS p_policyholder_dob' : '';
      const baseWhereSql = built.conditions.join(' AND ');

      let cursorReceivedAt: Date | null = null;
      let cursorId: string | null = null;

      while (true) {
        const whereSql: string =
          cursorReceivedAt !== null && cursorId !== null
            ? `${baseWhereSql} AND (c.received_at < ? OR (c.received_at = ? AND c.id < ?))`
            : baseWhereSql;

        const queryParams: Array<string | number | Date | null> =
          cursorReceivedAt !== null && cursorId !== null
            ? [...built.params, cursorReceivedAt, cursorReceivedAt, cursorId]
            : built.params;

        const queryResult = await pool.execute<ClaimExportChunkRow[]>(
          `SELECT
             c.id, c.claim_reference, c.external_reference, c.status, c.priority,
             c.received_at, c.acknowledgement_deadline_at, c.acknowledged_at,
             c.policy_number_value, c.policyholder_name_value, c.incident_date,
             c.type_of_loss, c.amount_claimed, c.settlement_amount, c.excess_snapshot,
             c.amount_payable, c.total_paid, c.approved_at, c.settled_at,
             c.extraction_status, c.matched_rule_name_snapshot, c.denied_reason, c.description,
             p.policy_number AS p_policy_number,
             p.policyholder_name AS p_policyholder_name,
             p.cover_type AS p_cover_type${dobSelect}
           FROM claims c
           LEFT JOIN policies p
             ON p.id = c.policy_id AND p.organisation_id = c.organisation_id
           WHERE ${whereSql}
           ORDER BY c.received_at DESC, c.id DESC
           LIMIT ${KEYSET_CHUNK_SIZE}`,
          queryParams,
        );
        const rows: ClaimExportChunkRow[] = queryResult[0];

        if (rows.length === 0) {
          break;
        }

        let chunkBuffer = '';
        for (const row of rows) {
          chunkBuffer += formatClaimCsvLine(
            {
              claimReference: row.claim_reference,
              externalReference: row.external_reference,
              status: row.status,
              priority: row.priority,
              receivedAt: toIsoString(row.received_at),
              acknowledgementDeadlineAt: toIsoString(row.acknowledgement_deadline_at),
              acknowledgedAt: toNullableIsoString(row.acknowledged_at),
              policyNumber: row.p_policy_number ?? row.policy_number_value,
              policyholderName: row.p_policyholder_name ?? row.policyholder_name_value,
              ...(includeDob
                ? { policyholderDob: toNullableDateOnly(row.p_policyholder_dob) }
                : {}),
              coverType: row.p_cover_type,
              incidentDate: toNullableDateOnly(row.incident_date),
              typeOfLoss: row.type_of_loss,
              amountClaimed: row.amount_claimed !== null ? String(row.amount_claimed) : null,
              settlementAmount:
                row.settlement_amount !== null ? String(row.settlement_amount) : null,
              excessSnapshot: row.excess_snapshot !== null ? String(row.excess_snapshot) : null,
              amountPayable: row.amount_payable !== null ? String(row.amount_payable) : null,
              totalPaid: String(row.total_paid),
              approvedAt: toNullableIsoString(row.approved_at),
              settledAt: toNullableIsoString(row.settled_at),
              extractionStatus: row.extraction_status,
              matchedRuleName: row.matched_rule_name_snapshot,
              deniedReason: row.denied_reason,
              description: row.description,
            },
            role,
          );
        }

        await writeChunkWithBackpressure(passThrough, chunkBuffer);
        rowCount += rows.length;

        if (rows.length < KEYSET_CHUNK_SIZE) {
          break;
        }

        const lastRow: ClaimExportChunkRow = rows[rows.length - 1]!;
        cursorReceivedAt =
          lastRow.received_at instanceof Date ? lastRow.received_at : new Date(lastRow.received_at);
        cursorId = lastRow.id;
      }
    }

    passThrough.end();
    await uploadPromise;

    const completedAt = new Date();
    await pool.execute(
      `UPDATE export_jobs
       SET status = 'READY', row_count = ?, s3_key = ?, error_message = NULL, completed_at = ?
       WHERE id = ? AND organisation_id = ?`,
      [rowCount, s3Key, completedAt, exportRow.id, exportRow.organisation_id],
    );

    emitExportReady({
      exportJobId: exportRow.id,
      organisationId: exportRow.organisation_id,
      requestedByUserId: exportRow.requested_by_user_id,
      status: 'READY',
      rowCount,
      downloadUrl: `/api/v1/exports/${exportRow.id}/download`,
      errorMessage: null,
      completedAt: completedAt.toISOString(),
    });

    createChildLogger({ worker: CSV_EXPORT_QUEUE }).info(
      {
        event: 'worker.csv_export.ready',
        exportJobId: exportRow.id,
        organisationId: exportRow.organisation_id,
        rowCount,
        role,
      },
      'CSV export completed',
    );

    return { rowCount, s3Key };
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 1000) : 'CSV export failed';
    passThrough.destroy(err instanceof Error ? err : new Error(message));
    await deleteObjectQuietly(s3Key);

    const completedAt = new Date();
    await pool.execute(
      `UPDATE export_jobs
       SET status = 'FAILED', error_message = ?, completed_at = ?
       WHERE id = ? AND organisation_id = ?`,
      [message, completedAt, exportRow.id, exportRow.organisation_id],
    );

    emitExportReady({
      exportJobId: exportRow.id,
      organisationId: exportRow.organisation_id,
      requestedByUserId: exportRow.requested_by_user_id,
      status: 'FAILED',
      rowCount: null,
      downloadUrl: null,
      errorMessage: message,
      completedAt: completedAt.toISOString(),
    });

    createChildLogger({ worker: CSV_EXPORT_QUEUE }).error(
      {
        err,
        event: 'worker.csv_export.failed',
        exportJobId: exportRow.id,
        organisationId: exportRow.organisation_id,
      },
      'CSV export failed',
    );
    throw err;
  }
}

export function createCsvExportWorker(instanceId: string): Worker<CsvExportJobData> {
  const worker = new Worker<CsvExportJobData>(
    CSV_EXPORT_QUEUE,
    async (job: Job<CsvExportJobData>) => {
      await processCsvExportJob(job.data, instanceId);
    },
    {
      connection: getBullMqConnectionOptions(),
      concurrency: 2,
    },
  );

  const log = createChildLogger({ worker: CSV_EXPORT_QUEUE });

  worker.on('failed', (job, err) => {
    log.error(
      { err, event: 'worker.job_failed', jobId: job?.id ?? 'unknown' },
      'CSV export job failed',
    );
  });

  worker.on('error', (err) => {
    log.error({ err, event: 'worker.error' }, 'CSV export worker error');
  });

  return worker;
}
