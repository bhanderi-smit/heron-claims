import { Worker, type Job } from 'bullmq';
import type { RowDataPacket } from 'mysql2/promise';
import { writeAuditLog } from '../api/services/audit.js';
import { getDbPool } from '../infra/db.js';
import { createChildLogger } from '../infra/logger.js';
import {
  enqueueEmailNotificationJob,
  OVERDUE_DEADLINE_SCAN_QUEUE,
  type OverdueScanJobData,
} from '../infra/queues.js';
import { getBullMqConnectionOptions } from '../infra/redis.js';

interface OrgIdRow extends RowDataPacket {
  id: string;
}

interface OverdueCandidateRow extends RowDataPacket {
  id: string;
  claim_reference: string;
  acknowledgement_deadline_at: Date | string;
}

/**
 * Scans all organisations per-org (using idx_claims_org_deadline) for REPORTED claims
 * past acknowledgement_deadline_at with overdue_notified_at IS NULL.
 * Atomically stamps overdue_notified_at so each claim fires ACKNOWLEDGEMENT_OVERDUE at most once.
 */
export async function runOverdueDeadlineScan(
  now: Date = new Date(),
): Promise<{ scannedOrgs: number; notifiedClaims: number }> {
  const pool = getDbPool();
  const [orgs] = await pool.execute<OrgIdRow[]>(`SELECT id FROM organisations`);

  let notifiedClaims = 0;

  for (const org of orgs) {
    const [candidates] = await pool.execute<OverdueCandidateRow[]>(
      `SELECT id, claim_reference, acknowledgement_deadline_at
       FROM claims
       WHERE organisation_id = ?
         AND status = 'REPORTED'
         AND acknowledgement_deadline_at < ?
         AND overdue_notified_at IS NULL
       ORDER BY acknowledgement_deadline_at ASC
       LIMIT 200`,
      [org.id, now],
    );

    for (const claim of candidates) {
      const [updateRes] = await pool.execute(
        `UPDATE claims
         SET overdue_notified_at = ?
         WHERE id = ?
           AND organisation_id = ?
           AND status = 'REPORTED'
           AND overdue_notified_at IS NULL`,
        [now, claim.id, org.id],
      );

      const affected = (updateRes as { affectedRows?: number }).affectedRows ?? 0;
      if (affected !== 1) {
        continue;
      }

      notifiedClaims++;

      const deadlineIso =
        claim.acknowledgement_deadline_at instanceof Date
          ? claim.acknowledgement_deadline_at.toISOString()
          : new Date(claim.acknowledgement_deadline_at).toISOString();

      await writeAuditLog(pool, {
        organisationId: org.id,
        entityType: 'CLAIM',
        entityId: claim.id,
        action: 'CLAIM_OVERDUE_NOTIFIED',
        actorType: 'SYSTEM',
        changes: {
          before: { overdueNotifiedAt: null },
          after: {
            overdueNotifiedAt: now.toISOString(),
            acknowledgementDeadlineAt: deadlineIso,
          },
        },
      });

      await enqueueEmailNotificationJob({
        type: 'ACKNOWLEDGEMENT_OVERDUE',
        organisationId: org.id,
        claimId: claim.id,
      });
    }
  }

  return { scannedOrgs: orgs.length, notifiedClaims };
}

export function createOverdueDeadlineWorker(
  instanceId: string,
): Worker<OverdueScanJobData> {
  const worker = new Worker<OverdueScanJobData>(
    OVERDUE_DEADLINE_SCAN_QUEUE,
    async (_job: Job<OverdueScanJobData>) => runOverdueDeadlineScan(new Date()),
    {
      connection: getBullMqConnectionOptions(),
      concurrency: 1,
    },
  );

  const log = createChildLogger({ worker: OVERDUE_DEADLINE_SCAN_QUEUE });

  worker.on('completed', (job, result) => {
    const r = result as { scannedOrgs?: number; notifiedClaims?: number } | undefined;
    if ((r?.notifiedClaims ?? 0) > 0 || job.data.source === 'MANUAL') {
      log.info(
        {
          event: 'worker.overdue_scan.completed',
          jobId: job.id,
          source: job.data.source,
          scannedOrgs: r?.scannedOrgs ?? 0,
          notifiedClaims: r?.notifiedClaims ?? 0,
        },
        'Overdue deadline scan completed',
      );
    }
  });

  worker.on('failed', (job, err) => {
    log.error(
      { err, event: 'worker.job_failed', jobId: job?.id ?? 'unknown' },
      'Overdue deadline scan job failed',
    );
  });

  return worker;
}
