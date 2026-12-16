import fs from 'node:fs';
import path from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/api/auth/password.js';
import type { ClaimDetailDto, ClaimSummaryDto } from '../../src/domain/claimDto.js';
import { calculateAcknowledgementDeadline } from '../../src/domain/deadlines.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import {
  closeQueues,
  enqueueImmediateOverdueScan,
  getOverdueDeadlineScanQueue,
  OVERDUE_SCAN_SCHEDULER_ID,
} from '../../src/infra/queues.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client, deleteObjectQuietly } from '../../src/infra/s3.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';
const MAILPIT_API_URL = process.env.MAILPIT_API_URL ?? 'http://mailpit:8025';

interface S3KeyRow extends RowDataPacket {
  source_pdf_s3_key: string;
}

interface OverdueNotifiedRow extends RowDataPacket {
  overdue_notified_at: Date | string | null;
}

interface AuditActionRow extends RowDataPacket {
  action: string;
  actor_type: string;
}

interface MailpitAddress {
  Name: string;
  Address: string;
}

interface MailpitMessageSummary {
  ID: string;
  Subject: string;
  To: MailpitAddress[];
  Snippet: string;
}

interface MailpitMessageDetail {
  ID: string;
  Subject: string;
  To: MailpitAddress[];
  Text: string;
  Headers: Record<string, string[]>;
}

function resolveSamplePdf(filename: string): Buffer {
  const candidates = [
    path.resolve('/app/samples', filename),
    path.resolve(process.cwd(), '../samples', filename),
    path.resolve(process.cwd(), 'samples', filename),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate);
    }
  }
  throw new Error(`Sample PDF not found: ${filename}`);
}

async function loginThroughNginx(email: string, password: string): Promise<string> {
  const res = await fetch(`${NGINX_BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function createClaim(
  token: string,
  sampleFile: string,
  patchFields?: Record<string, unknown>,
): Promise<ClaimDetailDto> {
  const form = new FormData();
  const buf = resolveSamplePdf(sampleFile);
  form.append('file', new Blob([new Uint8Array(buf)], { type: 'application/pdf' }), sampleFile);

  const uploadRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  expect(uploadRes.status).toBe(201);
  const { claim: created } = (await uploadRes.json()) as { claim: ClaimSummaryDto };

  let latest: ClaimDetailDto | null = null;
  const started = Date.now();
  while (Date.now() - started < 10000) {
    const getRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${created.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    latest = ((await getRes.json()) as { claim: ClaimDetailDto }).claim;
    if (latest.extractionStatus === 'COMPLETED' || latest.extractionStatus === 'FAILED') {
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  if (patchFields && Object.keys(patchFields).length > 0) {
    const patchRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: latest!.version, ...patchFields }),
    });
    expect(patchRes.status).toBe(200);
    return ((await patchRes.json()) as { claim: ClaimDetailDto }).claim;
  }

  return latest!;
}

async function listMailpitMessages(): Promise<MailpitMessageSummary[]> {
  const res = await fetch(`${MAILPIT_API_URL}/api/v1/messages?limit=200`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { messages?: MailpitMessageSummary[] };
  return body.messages ?? [];
}

async function getMailpitMessageDetail(id: string): Promise<MailpitMessageDetail> {
  const res = await fetch(`${MAILPIT_API_URL}/api/v1/message/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as MailpitMessageDetail;
}

async function waitForMailpitMessage(
  predicate: (m: MailpitMessageSummary) => boolean,
  timeoutMs = 10000,
): Promise<MailpitMessageDetail> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const messages = await listMailpitMessages();
    const match = messages.find(predicate);
    if (match) {
      return getMailpitMessageDetail(match.ID);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Timed out waiting for expected Mailpit email notification');
}

describe('M4.3 Integration — Business-Day Deadlines, Overdue Worker & All 3 Real Mailpit Email Triggers', () => {
  const runSuffix = generateUuidV7().slice(-8);
  const password = 'TestPassword123!';

  const org1Id = generateUuidV7();
  const org2Id = generateUuidV7();

  const org1Admin1Id = generateUuidV7();
  const org1Admin2Id = generateUuidV7();
  const org1HandlerId = generateUuidV7();
  const org1Adjuster1Id = generateUuidV7();
  const org1Adjuster2Id = generateUuidV7();
  const org2AdminId = generateUuidV7();

  const org1Admin1Email = `m43-admin1-${runSuffix}@example.test`;
  const org1Admin2Email = `m43-admin2-${runSuffix}@example.test`;
  const org1HandlerEmail = `m43-handler-${runSuffix}@example.test`;
  const org1Adjuster1Email = `m43-adj1-${runSuffix}@example.test`;
  const org1Adjuster2Email = `m43-adj2-${runSuffix}@example.test`;
  const org2AdminEmail = `m43-org2-admin-${runSuffix}@example.test`;

  const org1PolicyId = generateUuidV7();
  const secretDob = '1978-06-14';

  let admin1Token = '';
  let handlerToken = '';
  let adjuster1Token = '';

  beforeAll(async () => {
    const pool = getDbPool();
    const passwordHash = await hashPassword(password);
    const now = new Date();

    await pool.execute(
      `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
       VALUES
         (?, 'M43 Mail Org One', ?, 'America/New_York', 'USD', 3, ?, ?),
         (?, 'M43 Mail Org Two', ?, 'Europe/London', 'GBP', 5, ?, ?)`,
      [org1Id, `m43-org1-${runSuffix}`, now, now, org2Id, `m43-org2-${runSuffix}`, now, now],
    );

    const users: Array<[string, string, string, string, string]> = [
      [org1Admin1Id, org1Id, org1Admin1Email, 'M43 Admin One', 'ADMIN'],
      [org1Admin2Id, org1Id, org1Admin2Email, 'M43 Admin Two', 'ADMIN'],
      [org1HandlerId, org1Id, org1HandlerEmail, 'M43 Handler', 'HANDLER'],
      [org1Adjuster1Id, org1Id, org1Adjuster1Email, 'M43 Adjuster One', 'ADJUSTER'],
      [org1Adjuster2Id, org1Id, org1Adjuster2Email, 'M43 Adjuster Two', 'ADJUSTER'],
      [org2AdminId, org2Id, org2AdminEmail, 'M43 Org2 Admin', 'ADMIN'],
    ];

    for (const [id, oid, email, fullName, role] of users) {
      await pool.execute(
        `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'America/New_York', 1, ?, ?)`,
        [id, oid, email, passwordHash, fullName, role, now, now],
      );
    }

    await pool.execute(
      `INSERT INTO policies (id, organisation_id, policy_number, policyholder_name, policyholder_dob, cover_type, excess_amount, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Helen Marsh', ?, 'HOME', 250.00, ?, ?, ?)`,
      [org1PolicyId, org1Id, `HH-M43-${runSuffix}`, secretDob, org1Admin1Id, now, now],
    );

    admin1Token = await loginThroughNginx(org1Admin1Email, password);
    handlerToken = await loginThroughNginx(org1HandlerEmail, password);
    adjuster1Token = await loginThroughNginx(org1Adjuster1Email, password);
  });

  afterAll(async () => {
    const pool = getDbPool();
    const [claimRows] = await pool.execute<S3KeyRow[]>(
      `SELECT source_pdf_s3_key FROM claims WHERE organisation_id IN (?, ?)`,
      [org1Id, org2Id],
    );
    for (const row of claimRows) {
      await deleteObjectQuietly(row.source_pdf_s3_key);
    }

    await pool.execute(`DELETE FROM claim_comments WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_decider_history WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_approvals WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_approver_assignments WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claims WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM approval_rules WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM audit_logs WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM policies WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM users WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM organisations WHERE id IN (?, ?)`, [org1Id, org2Id]);

    await Promise.allSettled([closeQueues(), closeDbPool(), closeRedisClient()]);
    closeS3Client();
  });

  it('persists exact E6 org-timezone business-day deadline on POST /api/v1/claims and registers the 1-min overdue scheduler', async () => {
    const claim = await createClaim(handlerToken, 'sample-1.pdf');

    const expectedDeadline = calculateAcknowledgementDeadline(
      new Date(claim.receivedAt),
      'America/New_York',
      3,
    );
    expect(claim.acknowledgementDeadlineAt).toBe(expectedDeadline.toISOString());

    // Confirm BullMQ repeatable scheduler (* * * * *) is registered by worker
    const queue = getOverdueDeadlineScanQueue();
    const schedulers = await queue.getJobSchedulers();
    const found = schedulers.find((s) => s.key === OVERDUE_SCAN_SCHEDULER_ID || s.id === OVERDUE_SCAN_SCHEDULER_ID);
    expect(found).toBeDefined();
    expect(found?.pattern).toBe('* * * * *');
  });

  it('delivers Trigger 1 (APPROVAL_REQUIRED) to eligible approvers excluding acknowledger, and Trigger 2 (INFO_REQUESTED & DENIED) to acknowledger without DOB', async () => {
    const claim = await createClaim(handlerToken, 'sample-1.pdf', {
      policyId: org1PolicyId,
      amountClaimed: '2145.00',
      incidentDate: '2026-11-22',
    });

    // 1. Acknowledge -> Default Fallback (ALL_ADJUSTERS) -> Trigger 1 APPROVAL_REQUIRED
    const ackRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: claim.version }),
    });
    expect(ackRes.status).toBe(200);
    let current = ((await ackRes.json()) as { claim: ClaimDetailDto }).claim;

    const approvalEmail = await waitForMailpitMessage(
      (m) =>
        m.Subject.includes('Approval Required') && m.Subject.includes(current.claimReference),
    );
    const approvalTo = approvalEmail.To.map((a) => a.Address.toLowerCase()).sort();
    expect(approvalTo).toEqual([org1Adjuster1Email, org1Adjuster2Email].sort());
    expect(approvalTo).not.toContain(org1HandlerEmail);
    expect(approvalEmail.Text).not.toContain(secretDob);

    // 2. Request Info -> Trigger 2 CLAIM_DENIED_OR_INFO_REQUESTED (to acknowledger Handler)
    const reqInfoRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/request-info`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: current.version,
        comment: 'Need contractor receipt for sink repair.',
      }),
    });
    expect(reqInfoRes.status).toBe(200);
    current = ((await reqInfoRes.json()) as { claim: ClaimDetailDto }).claim;

    const infoEmail = await waitForMailpitMessage(
      (m) =>
        m.Subject.includes('Information Requested') && m.Subject.includes(current.claimReference),
    );
    expect(infoEmail.To.map((a) => a.Address.toLowerCase())).toEqual([org1HandlerEmail]);
    expect(infoEmail.Text).toContain('Need contractor receipt for sink repair.');
    expect(infoEmail.Text).not.toContain(secretDob);

    // 3. Respond Info -> back to IN_ASSESSMENT, then Admin Reassigns to Admin 2 (not Admin 1 if Admin 1 had ack'd)
    const respondRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/respond-info`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: current.version,
        comment: 'Attached contractor quote.',
      }),
    });
    expect(respondRes.status).toBe(200);
    current = ((await respondRes.json()) as { claim: ClaimDetailDto }).claim;

    const reassignRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/reassign`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: current.version,
        approverUserIds: [org1Admin2Id],
      }),
    });
    expect(reassignRes.status).toBe(200);
    current = ((await reassignRes.json()) as { claim: ClaimDetailDto }).claim;

    const reassignEmail = await waitForMailpitMessage(
      (m) =>
        m.Subject.includes('Approval Required') &&
        m.Subject.includes(current.claimReference) &&
        m.To.some((a) => a.Address.toLowerCase() === org1Admin2Email),
    );
    expect(reassignEmail.To.map((a) => a.Address.toLowerCase())).toEqual([org1Admin2Email]);
    expect(reassignEmail.Text).toContain('Approval reassigned to you');

    // 4. Admin 1 acknowledges a claim routed to ALL_ADMINS -> email MUST exclude Admin 1 (acknowledger) and go only to Admin 2!
    const adminRuleRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'All Admins High Priority',
        combinator: 'AND',
        conditions: [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: '500.00' }],
        outcomeType: 'REQUIRE_APPROVAL',
        requiredApprovals: 1,
        approverGroupType: 'ALL_ADMINS',
        priorityLevel: 'URGENT',
      }),
    });
    expect(adminRuleRes.status).toBe(201);

    const adminAckClaim = await createClaim(admin1Token, 'sample-3.pdf', {
      policyId: org1PolicyId,
      amountClaimed: '785.40',
    });
    const adminAckRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${adminAckClaim.id}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: adminAckClaim.version }),
    });
    expect(adminAckRes.status).toBe(200);
    const ackedByAdmin1 = ((await adminAckRes.json()) as { claim: ClaimDetailDto }).claim;

    const allAdminsEmail = await waitForMailpitMessage(
      (m) =>
        m.Subject.includes('Approval Required') &&
        m.Subject.includes(ackedByAdmin1.claimReference),
    );
    const adminRecipients = allAdminsEmail.To.map((a) => a.Address.toLowerCase());
    expect(adminRecipients).toEqual([org1Admin2Email]);
    expect(adminRecipients).not.toContain(org1Admin1Email);

    // 5. Manual Deny -> Trigger 2 DENIED email to acknowledger (Admin 1)
    const denyRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${ackedByAdmin1.id}/deny`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: ackedByAdmin1.version,
        reason: 'Policy exclusion applies.',
      }),
    });
    expect(denyRes.status).toBe(200);

    const denyEmail = await waitForMailpitMessage(
      (m) =>
        m.Subject.includes('Claim Denied') && m.Subject.includes(ackedByAdmin1.claimReference),
    );
    expect(denyEmail.To.map((a) => a.Address.toLowerCase())).toEqual([org1Admin1Email]);
    expect(denyEmail.Text).toContain('Policy exclusion applies.');
  });

  it('delivers Trigger 3 (ACKNOWLEDGEMENT_OVERDUE) exactly once to all active org ADMINs via worker scan', async () => {
    const overdueClaim = await createClaim(handlerToken, 'sample-2.pdf');

    // Backdate acknowledgement_deadline_at to 2 hours in the past (still REPORTED, overdue_notified_at IS NULL)
    const pool = getDbPool();
    const pastDeadline = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await pool.execute(
      `UPDATE claims
       SET acknowledgement_deadline_at = ?, overdue_notified_at = NULL
       WHERE id = ? AND organisation_id = ?`,
      [pastDeadline, overdueClaim.id, org1Id],
    );

    // Trigger live worker overdue scan via BullMQ queue
    await enqueueImmediateOverdueScan();

    const overdueEmail = await waitForMailpitMessage(
      (m) =>
        m.Subject.includes('Acknowledgement Overdue') &&
        m.Subject.includes(overdueClaim.claimReference),
    );
    const recipients = overdueEmail.To.map((a) => a.Address.toLowerCase()).sort();
    expect(recipients).toEqual([org1Admin1Email, org1Admin2Email].sort());
    expect(recipients).not.toContain(org2AdminEmail);
    expect(recipients).not.toContain(org1HandlerEmail);
    expect(overdueEmail.Text).not.toContain(secretDob);

    // Verify overdue_notified_at stamped and SYSTEM audit log recorded
    const [claimRows] = await pool.execute<OverdueNotifiedRow[]>(
      `SELECT overdue_notified_at FROM claims WHERE id = ? AND organisation_id = ?`,
      [overdueClaim.id, org1Id],
    );
    expect(claimRows[0]?.overdue_notified_at).not.toBeNull();

    const [auditRows] = await pool.execute<AuditActionRow[]>(
      `SELECT action, actor_type FROM audit_logs WHERE organisation_id = ? AND entity_id = ? AND action = 'CLAIM_OVERDUE_NOTIFIED'`,
      [org1Id, overdueClaim.id],
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.actor_type).toBe('SYSTEM');

    // Trigger a second scan and verify ZERO duplicate overdue emails are sent
    await enqueueImmediateOverdueScan();
    await new Promise((r) => setTimeout(r, 1200));

    const allMessages = await listMailpitMessages();
    const overdueForThisClaim = allMessages.filter(
      (m) =>
        m.Subject.includes('Acknowledgement Overdue') &&
        m.Subject.includes(overdueClaim.claimReference),
    );
    expect(overdueForThisClaim).toHaveLength(1);
  });
});
