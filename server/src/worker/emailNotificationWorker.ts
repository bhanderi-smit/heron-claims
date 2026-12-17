import { Worker, type Job } from 'bullmq';
import type { RowDataPacket } from 'mysql2/promise';
import type { ApproverGroupType, ClaimPriority, ClaimStatus, UserRole } from '../domain/enums.js';
import { getDbPool } from '../infra/db.js';
import { createChildLogger } from '../infra/logger.js';
import { sendNotificationEmail } from '../infra/mailer.js';
import { EMAIL_NOTIFICATION_QUEUE, type EmailNotificationJobData } from '../infra/queues.js';
import { getBullMqConnectionOptions } from '../infra/redis.js';

interface ClaimForEmailRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  claim_reference: string;
  status: ClaimStatus;
  priority: ClaimPriority | null;
  received_at: Date | string;
  acknowledgement_deadline_at: Date | string;
  acknowledged_by_user_id: string | null;
  policy_number_value: string | null;
  policyholder_name_value: string | null;
  amount_claimed: string | null;
  matched_rule_name_snapshot: string | null;
  required_approvals_count: number;
  approver_group_type: ApproverGroupType | null;
  assessment_cycle: number;
  org_name: string;
  org_timezone: string;
  org_currency: string;
  policy_number: string | null;
  policy_holder_name: string | null;
}

interface RecipientRow extends RowDataPacket {
  id: string;
  email: string;
  full_name: string;
}

interface MentionRecipientRow extends RowDataPacket {
  id: string;
  email: string;
  full_name: string;
  role: UserRole;
}

interface UserIdRow extends RowDataPacket {
  user_id: string;
}

function formatDateTimeInOrgTz(val: Date | string, timeZone: string): string {
  const d = val instanceof Date ? val : new Date(val);
  try {
    return (
      new Intl.DateTimeFormat('en-GB', {
        timeZone,
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(d) + ` (${timeZone})`
    );
  } catch {
    return d.toISOString();
  }
}

async function loadClaimForEmail(
  organisationId: string,
  claimId: string,
): Promise<ClaimForEmailRow | null> {
  const pool = getDbPool();
  // STRICTLY omit policyholder_dob from all notification queries (E1)
  const [rows] = await pool.execute<ClaimForEmailRow[]>(
    `SELECT
       c.id, c.organisation_id, c.claim_reference, c.status, c.priority,
       c.received_at, c.acknowledgement_deadline_at, c.acknowledged_by_user_id,
       c.policy_number_value, c.policyholder_name_value, c.amount_claimed,
       c.matched_rule_name_snapshot, c.required_approvals_count,
       c.approver_group_type, c.assessment_cycle,
       o.name AS org_name, o.timezone AS org_timezone, o.currency AS org_currency,
       p.policy_number AS policy_number, p.policyholder_name AS policy_holder_name
     FROM claims c
     JOIN organisations o ON o.id = c.organisation_id
     LEFT JOIN policies p ON p.id = c.policy_id AND p.organisation_id = c.organisation_id
     WHERE c.id = ? AND c.organisation_id = ?
     LIMIT 1`,
    [claimId, organisationId],
  );
  return rows[0] ?? null;
}

async function resolveApprovalRecipients(
  claim: ClaimForEmailRow,
  targetUserIds?: string[],
): Promise<RecipientRow[]> {
  const pool = getDbPool();
  const ackExclusionSql = claim.acknowledged_by_user_id ? 'AND u.id <> ?' : '';
  const ackParams = claim.acknowledged_by_user_id ? [claim.acknowledged_by_user_id] : [];

  if (targetUserIds && targetUserIds.length > 0) {
    const uniqueIds = Array.from(new Set(targetUserIds));
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const [rows] = await pool.execute<RecipientRow[]>(
      `SELECT u.id, u.email, u.full_name
       FROM users u
       WHERE u.organisation_id = ?
         AND u.is_active = 1
         AND u.role IN ('ADJUSTER', 'ADMIN')
         AND u.id IN (${placeholders})
         ${ackExclusionSql}`,
      [claim.organisation_id, ...uniqueIds, ...ackParams],
    );
    return rows;
  }

  if (claim.approver_group_type === 'ALL_ADJUSTERS') {
    const [rows] = await pool.execute<RecipientRow[]>(
      `SELECT u.id, u.email, u.full_name
       FROM users u
       WHERE u.organisation_id = ?
         AND u.is_active = 1
         AND u.role = 'ADJUSTER'
         ${ackExclusionSql}`,
      [claim.organisation_id, ...ackParams],
    );
    return rows;
  }

  if (claim.approver_group_type === 'ALL_ADMINS') {
    const [rows] = await pool.execute<RecipientRow[]>(
      `SELECT u.id, u.email, u.full_name
       FROM users u
       WHERE u.organisation_id = ?
         AND u.is_active = 1
         AND u.role = 'ADMIN'
         ${ackExclusionSql}`,
      [claim.organisation_id, ...ackParams],
    );
    return rows;
  }

  if (claim.approver_group_type === 'NAMED_USERS') {
    const [rows] = await pool.execute<RecipientRow[]>(
      `SELECT u.id, u.email, u.full_name
       FROM claim_approver_assignments caa
       JOIN users u ON u.id = caa.user_id
       WHERE caa.organisation_id = ?
         AND caa.claim_id = ?
         AND caa.assessment_cycle = ?
         AND u.is_active = 1
         AND u.role IN ('ADJUSTER', 'ADMIN')
         ${ackExclusionSql}`,
      [claim.organisation_id, claim.id, Number(claim.assessment_cycle), ...ackParams],
    );
    return rows;
  }

  return [];
}

export async function processEmailNotificationJob(
  job: Job<EmailNotificationJobData>,
): Promise<{ sent: boolean; recipientCount: number }> {
  const data = job.data;
  const claim = await loadClaimForEmail(data.organisationId, data.claimId);
  if (!claim) {
    return { sent: false, recipientCount: 0 };
  }

  const policyNo = claim.policy_number ?? claim.policy_number_value ?? 'Unlinked';
  const holderName = claim.policy_holder_name ?? claim.policyholder_name_value ?? 'Unknown';
  const amountLine =
    claim.amount_claimed !== null ? `${claim.org_currency} ${claim.amount_claimed}` : 'Not specified';

  if (data.type === 'APPROVAL_REQUIRED') {
    if (claim.status !== 'IN_ASSESSMENT') {
      return { sent: false, recipientCount: 0 };
    }

    const recipients = await resolveApprovalRecipients(claim, data.targetUserIds);
    if (recipients.length === 0) {
      return { sent: false, recipientCount: 0 };
    }

    const priorityLabel = claim.priority ?? 'NORMAL';
    const triggerLabel =
      data.reason === 'REASSIGNED'
        ? 'Approval reassigned to you'
        : data.reason === 'INFO_RESPONDED'
          ? 'Handler responded to information request (re-assessment)'
          : 'Claim acknowledged and ready for assessment';

    const subject = `[Heron Claims] Approval Required: ${claim.claim_reference} (${priorityLabel})`;
    const text = [
      `Organisation: ${claim.org_name}`,
      `Event: ${triggerLabel}`,
      ``,
      `Claim Reference: ${claim.claim_reference}`,
      `Policy Number: ${policyNo}`,
      `Policyholder: ${holderName}`,
      `Amount Claimed: ${amountLine}`,
      `Priority: ${priorityLabel}`,
      `Matched Rule: ${claim.matched_rule_name_snapshot ?? 'Default'}`,
      `Required Approvals: ${claim.required_approvals_count} (Cycle #${data.assessmentCycle})`,
      ``,
      `Please sign in to Heron Claims to review and decide on claim ${claim.claim_reference}.`,
    ].join('\n');

    await sendNotificationEmail({
      to: recipients.map((r) => r.email),
      subject,
      text,
      headers: {
        'X-Heron-Notification-Type': 'APPROVAL_REQUIRED',
        'X-Heron-Claim-Reference': claim.claim_reference,
      },
    });

    return { sent: true, recipientCount: recipients.length };
  }

  if (data.type === 'CLAIM_DENIED_OR_INFO_REQUESTED') {
    if (!claim.acknowledged_by_user_id) {
      return { sent: false, recipientCount: 0 };
    }

    const pool = getDbPool();
    const [ackUsers] = await pool.execute<RecipientRow[]>(
      `SELECT id, email, full_name
       FROM users
       WHERE id = ? AND organisation_id = ? AND is_active = 1
       LIMIT 1`,
      [claim.acknowledged_by_user_id, claim.organisation_id],
    );
    const recipient = ackUsers[0];
    if (!recipient) {
      return { sent: false, recipientCount: 0 };
    }

    const isDenied = data.outcome === 'DENIED';
    const subject = isDenied
      ? `[Heron Claims] Claim Denied: ${claim.claim_reference}`
      : `[Heron Claims] Information Requested: ${claim.claim_reference}`;

    const actorLine = isDenied
      ? data.actorUserName
        ? `Denied By: ${data.actorUserName}`
        : `Automatically Denied By Rule: ${data.matchedRuleName ?? claim.matched_rule_name_snapshot ?? 'Approval Rule'}`
      : `Requested By: ${data.actorUserName ?? 'Assessor'}`;

    const detailLabel = isDenied ? 'Denial Reason' : 'Information Requested';

    const text = [
      `Hello ${recipient.full_name},`,
      ``,
      `Organisation: ${claim.org_name}`,
      `Claim Reference: ${claim.claim_reference}`,
      `Policy Number: ${policyNo}`,
      `Policyholder: ${holderName}`,
      `New Status: ${data.outcome}`,
      actorLine,
      ``,
      `${detailLabel}:`,
      data.reasonOrComment,
      ``,
      `Please sign in to Heron Claims to view claim ${claim.claim_reference}.`,
    ].join('\n');

    await sendNotificationEmail({
      to: [recipient.email],
      subject,
      text,
      headers: {
        'X-Heron-Notification-Type': 'CLAIM_DENIED_OR_INFO_REQUESTED',
        'X-Heron-Claim-Reference': claim.claim_reference,
      },
    });

    return { sent: true, recipientCount: 1 };
  }

  if (data.type === 'CLAIM_COMMENT_MENTION') {
    const candidateIds = Array.from(
      new Set(data.mentionedUserIds.filter((uid) => uid !== data.authorUserId)),
    );
    if (candidateIds.length === 0) {
      return { sent: false, recipientCount: 0 };
    }

    const pool = getDbPool();
    const placeholders = candidateIds.map(() => '?').join(', ');
    const [candidateRows] = await pool.execute<MentionRecipientRow[]>(
      `SELECT id, email, full_name, role
       FROM users
       WHERE organisation_id = ?
         AND is_active = 1
         AND id IN (${placeholders})`,
      [claim.organisation_id, ...candidateIds],
    );

    if (candidateRows.length === 0) {
      return { sent: false, recipientCount: 0 };
    }

    // Defense-in-depth Adjuster visibility guard (AGENTS.md §4.2): never email an Adjuster
    // claim details for a claim they are not permitted to view.
    const hasAdjusters = candidateRows.some((u) => u.role === 'ADJUSTER');
    let assignedSet = new Set<string>();
    let deciderSet = new Set<string>();

    if (hasAdjusters) {
      const [[assignedRows], [deciderRows]] = await Promise.all([
        pool.execute<UserIdRow[]>(
          `SELECT user_id
           FROM claim_approver_assignments
           WHERE organisation_id = ? AND claim_id = ? AND assessment_cycle = ?`,
          [claim.organisation_id, claim.id, Number(claim.assessment_cycle)],
        ),
        pool.execute<UserIdRow[]>(
          `SELECT user_id
           FROM claim_decider_history
           WHERE organisation_id = ? AND claim_id = ?`,
          [claim.organisation_id, claim.id],
        ),
      ]);
      assignedSet = new Set(assignedRows.map((r) => r.user_id));
      deciderSet = new Set(deciderRows.map((r) => r.user_id));
    }

    const eligibleRecipients = candidateRows.filter((u) => {
      if (u.role !== 'ADJUSTER') {
        return true;
      }
      if (deciderSet.has(u.id)) {
        return true;
      }
      if (
        claim.status === 'IN_ASSESSMENT' &&
        claim.acknowledged_by_user_id !== null &&
        claim.acknowledged_by_user_id !== u.id &&
        (claim.approver_group_type === 'ALL_ADJUSTERS' || assignedSet.has(u.id))
      ) {
        return true;
      }
      return false;
    });

    if (eligibleRecipients.length === 0) {
      return { sent: false, recipientCount: 0 };
    }

    const subject = `[Heron Claims] You were mentioned on ${claim.claim_reference}`;
    const excerpt =
      data.commentBody.length > 1000
        ? `${data.commentBody.slice(0, 1000)}…`
        : data.commentBody;

    const text = [
      `Organisation: ${claim.org_name}`,
      `${data.authorUserName} (${data.authorRole}) mentioned you in a comment on claim ${claim.claim_reference}.`,
      ``,
      `Claim Reference: ${claim.claim_reference}`,
      `Status: ${claim.status}`,
      `Policy Number: ${policyNo}`,
      `Policyholder: ${holderName}`,
      ``,
      `Comment:`,
      excerpt,
      ``,
      `Please sign in to Heron Claims to view and reply on claim ${claim.claim_reference}.`,
    ].join('\n');

    await sendNotificationEmail({
      to: eligibleRecipients.map((r) => r.email),
      subject,
      text,
      headers: {
        'X-Heron-Notification-Type': 'CLAIM_COMMENT_MENTION',
        'X-Heron-Claim-Reference': claim.claim_reference,
      },
    });

    return { sent: true, recipientCount: eligibleRecipients.length };
  }

  // ACKNOWLEDGEMENT_OVERDUE -> all active ADMIN users in the organisation
  const pool = getDbPool();
  const [adminRows] = await pool.execute<RecipientRow[]>(
    `SELECT id, email, full_name
     FROM users
     WHERE organisation_id = ? AND is_active = 1 AND role = 'ADMIN'`,
    [claim.organisation_id],
  );
  if (adminRows.length === 0) {
    return { sent: false, recipientCount: 0 };
  }

  const subject = `[Heron Claims] Acknowledgement Overdue: ${claim.claim_reference}`;
  const text = [
    `Organisation: ${claim.org_name}`,
    `Alert: Claim acknowledgement SLA deadline has passed.`,
    ``,
    `Claim Reference: ${claim.claim_reference}`,
    `Status: ${claim.status}`,
    `Policy Number: ${policyNo}`,
    `Policyholder: ${holderName}`,
    `Received At: ${formatDateTimeInOrgTz(claim.received_at, claim.org_timezone)}`,
    `Acknowledgement Deadline: ${formatDateTimeInOrgTz(claim.acknowledgement_deadline_at, claim.org_timezone)}`,
    ``,
    `Please follow up with the claims handling team to acknowledge claim ${claim.claim_reference}.`,
  ].join('\n');

  await sendNotificationEmail({
    to: adminRows.map((a) => a.email),
    subject,
    text,
    headers: {
      'X-Heron-Notification-Type': 'ACKNOWLEDGEMENT_OVERDUE',
      'X-Heron-Claim-Reference': claim.claim_reference,
    },
  });

  return { sent: true, recipientCount: adminRows.length };
}

export function createEmailNotificationWorker(
  instanceId: string,
): Worker<EmailNotificationJobData> {
  const worker = new Worker<EmailNotificationJobData>(
    EMAIL_NOTIFICATION_QUEUE,
    async (job) => processEmailNotificationJob(job),
    {
      connection: getBullMqConnectionOptions(),
      concurrency: 5,
    },
  );

  const log = createChildLogger({ worker: EMAIL_NOTIFICATION_QUEUE });

  worker.on('completed', (job, result) => {
    const r = result as { sent?: boolean; recipientCount?: number } | undefined;
    log.debug(
      {
        event: 'worker.email.completed',
        jobId: job.id,
        emailType: job.data.type,
        claimId: job.data.claimId,
        sent: Boolean(r?.sent),
        recipientCount: r?.recipientCount ?? 0,
      },
      'Email notification job completed',
    );
  });

  worker.on('failed', (job, err) => {
    log.error(
      {
        err,
        event: 'worker.job_failed',
        jobId: job?.id ?? 'unknown',
        emailType: job?.data?.type ?? 'unknown',
        claimId: job?.data?.claimId,
      },
      'Email notification job failed',
    );
  });

  return worker;
}
