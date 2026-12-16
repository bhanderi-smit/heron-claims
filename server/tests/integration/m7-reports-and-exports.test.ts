import type { RowDataPacket } from 'mysql2/promise';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/api/auth/password.js';
import type { ExportJobDto } from '../../src/api/routes/exports.js';
import { runStandardSeed } from '../../src/cli/seed.js';
import { ensureSharedSamplePdfsInS3 } from '../../src/cli/seedShared.js';
import type { ReportSummaryDto } from '../../src/domain/reports.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeQueues } from '../../src/infra/queues.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client, deleteObjectQuietly } from '../../src/infra/s3.js';
import type { ExportReadyEventPayload } from '../../src/realtime/events.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';

interface S3KeyRow extends RowDataPacket {
  s3_key: string | null;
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

async function connectSocket(token: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const client = io(NGINX_BASE_URL, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      auth: { token },
      reconnection: false,
    });
    const timer = setTimeout(() => {
      client.disconnect();
      reject(new Error('Timed out connecting Socket.IO client'));
    }, 8000);
    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('connect_error', (err) => {
      clearTimeout(timer);
      client.disconnect();
      reject(err);
    });
  });
}

async function pollExportReady(token: string, exportId: string, timeoutMs = 15000): Promise<ExportJobDto> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const res = await fetch(`${NGINX_BASE_URL}/api/v1/exports/${exportId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { exportJob: ExportJobDto };
    if (body.exportJob.status === 'READY' || body.exportJob.status === 'FAILED') {
      return body.exportJob;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for export ${exportId} to complete`);
}

describe('M7.1 + M7.2 Integration — Standard Seed Idempotency, Org-Timezone Reports & Async S3 CSV Exports', () => {
  const runSuffix = generateUuidV7().slice(-8);
  const password = 'TestPassword123!';

  const org1Id = generateUuidV7();
  const org2Id = generateUuidV7();

  const org1AdminId = generateUuidV7();
  const org1HandlerId = generateUuidV7();
  const org1AdjusterId = generateUuidV7();
  const org1Adjuster2Id = generateUuidV7();
  const org2AdminId = generateUuidV7();

  const org1AdminEmail = `m7-admin1-${runSuffix}@example.test`;
  const org1HandlerEmail = `m7-handler1-${runSuffix}@example.test`;
  const org1AdjusterEmail = `m7-adj1-${runSuffix}@example.test`;
  const org1Adjuster2Email = `m7-adj2-${runSuffix}@example.test`;
  const org2AdminEmail = `m7-admin2-${runSuffix}@example.test`;

  const policy1Id = generateUuidV7();
  const policy1Dob = '1981-07-19';
  const policy2Id = generateUuidV7();

  let org1AdminToken = '';
  let org1HandlerToken = '';
  let org1AdjusterToken = '';
  let org2AdminToken = '';

  const claimReportedInSlaId = generateUuidV7();
  const claimReportedOverdueId = generateUuidV7();
  const claimInAssessAllAdjId = generateUuidV7();
  const claimInAssessAdminsId = generateUuidV7();
  const claimInAssessNamedOtherId = generateUuidV7();
  const claimApprovedBstBoundaryId = generateUuidV7();
  const claimPartlyPaidId = generateUuidV7();
  const claimSettledId = generateUuidV7();
  const org2ClaimId = generateUuidV7();

  const createdExportIds: string[] = [];

  beforeAll(async () => {
    const pool = getDbPool();
    const passwordHash = await hashPassword(password);
    const now = new Date();
    const sharedPdfs = await ensureSharedSamplePdfsInS3();
    const pdf = sharedPdfs[0]!;

    // Org 1: Europe/London (DST spring forward on 29 Mar 2026 -> BST UTC+1)
    // Org 2: America/New_York (isolated tenant)
    await pool.execute(
      `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
       VALUES
         (?, 'M7 UK Insurer', ?, 'Europe/London', 'GBP', 5, ?, ?),
         (?, 'M7 US Insurer', ?, 'America/New_York', 'USD', 3, ?, ?)`,
      [org1Id, `m7-uk-${runSuffix}`, now, now, org2Id, `m7-us-${runSuffix}`, now, now],
    );

    await pool.execute(
      `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
       VALUES
         (?, ?, ?, ?, 'M7 UK Admin', 'ADMIN', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'M7 UK Handler', 'HANDLER', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'M7 UK Adjuster 1', 'ADJUSTER', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'M7 UK Adjuster 2', 'ADJUSTER', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'M7 US Admin', 'ADMIN', 'America/New_York', 1, ?, ?)`,
      [
        org1AdminId, org1Id, org1AdminEmail, passwordHash, now, now,
        org1HandlerId, org1Id, org1HandlerEmail, passwordHash, now, now,
        org1AdjusterId, org1Id, org1AdjusterEmail, passwordHash, now, now,
        org1Adjuster2Id, org1Id, org1Adjuster2Email, passwordHash, now, now,
        org2AdminId, org2Id, org2AdminEmail, passwordHash, now, now,
      ],
    );

    await pool.execute(
      `INSERT INTO policies (id, organisation_id, policy_number, policyholder_name, policyholder_dob, cover_type, excess_amount, created_by_user_id, created_at, updated_at)
       VALUES
         (?, ?, ?, 'Helen M7', ?, 'HOME', 250.00, ?, ?, ?),
         (?, ?, ?, 'Eleanor US', '1975-03-08', 'HOME', 300.00, ?, ?, ?)`,
      [
        policy1Id, org1Id, `HH-M7-${runSuffix}`, policy1Dob, org1AdminId, now, now,
        policy2Id, org2Id, `HH-US-${runSuffix}`, org2AdminId, now, now,
      ],
    );

    // Seed exact cohort claims in Org 1 across March & April 2026:
    // 1) claimReportedInSlaId: RECEIVED in 2026-04, deadline in future (2099) -> pendingWithinSlaCount = 1 (excluded from SLA denominator)
    // 2) claimReportedOverdueId: RECEIVED in 2026-03, unacknowledged & deadline in past -> missed SLA (overdue unacknowledged)
    // 3) claimInAssessAllAdjId: RECEIVED in 2026-03, acknowledged ON TIME -> met SLA, visible to Adjuster 1 (ALL_ADJUSTERS)
    // 4) claimInAssessAdminsId: RECEIVED in 2026-03, acknowledged LATE -> missed SLA, NOT visible to Adjuster 1 (ALL_ADMINS)
    // 5) claimInAssessNamedOtherId: RECEIVED in 2026-04, acknowledged ON TIME -> met SLA, assigned ONLY to Adjuster 2 (NOT visible to Adjuster 1)
    // 6) claimApprovedBstBoundaryId: RECEIVED at 2026-03-31T23:30:00.000Z (= 2026-04-01 00:30 BST -> MUST bucket into 2026-04!),
    //    approved in 2026-04, amount_payable = 1000.00, total_paid = 0.00, decided by Adjuster 1 (visible via decider_history)
    // 7) claimPartlyPaidId: RECEIVED in 2026-03, approved in 2026-04, amount_payable = 800.00, total_paid = 300.00 (still payable = 500.00)
    // 8) claimSettledId: RECEIVED 2026-03-01T00:00:00Z, approved 2026-03-05T00:00:00Z, settled 2026-03-11T12:00:00Z (exact 10.50 days!),
    //    amount_payable = 500.00, total_paid = 500.00 (still payable = 0.00), description includes newline & quotes for CSV check
    const insertClaim = async (params: {
      id: string;
      orgId: string;
      ref: string;
      policyId: string;
      status: string;
      receivedAt: string;
      deadlineAt: string;
      ackAt: string | null;
      ackBy: string | null;
      loss: string;
      amountClaimed: string;
      groupType: string | null;
      cycle: number;
      settlement: string | null;
      excess: string | null;
      payable: string | null;
      paid: string;
      approvedAt: string | null;
      settledAt: string | null;
      desc: string;
    }) => {
      await pool.execute(
        `INSERT INTO claims (
           id, organisation_id, claim_reference, policy_id, status, priority,
           received_at, acknowledgement_deadline_at, acknowledged_at, acknowledged_by_user_id,
           overdue_notified_at, source_pdf_s3_key, source_pdf_filename, source_pdf_size_bytes,
           extraction_status, policy_number_value, policyholder_name_value, incident_date,
           type_of_loss, amount_claimed, description, required_approvals_count,
           approver_group_type, assessment_cycle, settlement_amount, excess_snapshot,
           amount_payable, total_paid, approved_at, settled_at, version,
           created_by_type, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'NORMAL', ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', 'HH-TEST', 'Helen M7', '2026-02-20', ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'USER', ?, ?, ?)`,
        [
          params.id,
          params.orgId,
          params.ref,
          params.policyId,
          params.status,
          new Date(params.receivedAt),
          new Date(params.deadlineAt),
          params.ackAt ? new Date(params.ackAt) : null,
          params.ackBy,
          params.status === 'REPORTED' && new Date(params.deadlineAt).getTime() < now.getTime()
            ? new Date(params.deadlineAt)
            : null,
          pdf.s3Key,
          pdf.filename,
          pdf.sizeBytes,
          params.loss,
          params.amountClaimed,
          params.desc,
          params.groupType,
          params.cycle,
          params.settlement,
          params.excess,
          params.payable,
          params.paid,
          params.approvedAt ? new Date(params.approvedAt) : null,
          params.settledAt ? new Date(params.settledAt) : null,
          params.orgId === org1Id ? org1HandlerId : org2AdminId,
          new Date(params.receivedAt),
          new Date(params.settledAt ?? params.approvedAt ?? params.ackAt ?? params.receivedAt),
        ],
      );
    };

    await insertClaim({
      id: claimReportedInSlaId,
      orgId: org1Id,
      ref: `CLM-M7-1-${runSuffix}`,
      policyId: policy1Id,
      status: 'REPORTED',
      receivedAt: '2026-04-10T10:00:00.000Z',
      deadlineAt: '2099-04-20T22:59:59.999Z',
      ackAt: null,
      ackBy: null,
      loss: 'WATER_DAMAGE',
      amountClaimed: '1200.00',
      groupType: null,
      cycle: 0,
      settlement: null,
      excess: null,
      payable: null,
      paid: '0.00',
      approvedAt: null,
      settledAt: null,
      desc: 'Pending within SLA claim',
    });

    await insertClaim({
      id: claimReportedOverdueId,
      orgId: org1Id,
      ref: `CLM-M7-2-${runSuffix}`,
      policyId: policy1Id,
      status: 'REPORTED',
      receivedAt: '2026-03-05T10:00:00.000Z',
      deadlineAt: '2026-03-12T23:59:59.999Z',
      ackAt: null,
      ackBy: null,
      loss: 'THEFT',
      amountClaimed: '900.00',
      groupType: null,
      cycle: 0,
      settlement: null,
      excess: null,
      payable: null,
      paid: '0.00',
      approvedAt: null,
      settledAt: null,
      desc: 'Overdue unacknowledged claim',
    });

    await insertClaim({
      id: claimInAssessAllAdjId,
      orgId: org1Id,
      ref: `CLM-M7-3-${runSuffix}`,
      policyId: policy1Id,
      status: 'IN_ASSESSMENT',
      receivedAt: '2026-03-10T10:00:00.000Z',
      deadlineAt: '2026-03-17T23:59:59.999Z',
      ackAt: '2026-03-12T10:00:00.000Z',
      ackBy: org1HandlerId,
      loss: 'WATER_DAMAGE',
      amountClaimed: '2500.00',
      groupType: 'ALL_ADJUSTERS',
      cycle: 1,
      settlement: null,
      excess: null,
      payable: null,
      paid: '0.00',
      approvedAt: null,
      settledAt: null,
      desc: 'Visible to Adjuster 1 via ALL_ADJUSTERS',
    });

    await insertClaim({
      id: claimInAssessAdminsId,
      orgId: org1Id,
      ref: `CLM-M7-4-${runSuffix}`,
      policyId: policy1Id,
      status: 'IN_ASSESSMENT',
      receivedAt: '2026-03-11T10:00:00.000Z',
      deadlineAt: '2026-03-18T23:59:59.999Z',
      ackAt: '2026-03-20T10:00:00.000Z', // late!
      ackBy: org1HandlerId,
      loss: 'FIRE',
      amountClaimed: '15000.00',
      groupType: 'ALL_ADMINS',
      cycle: 1,
      settlement: null,
      excess: null,
      payable: null,
      paid: '0.00',
      approvedAt: null,
      settledAt: null,
      desc: 'Admin-only claim hidden from Adjuster 1',
    });

    await insertClaim({
      id: claimInAssessNamedOtherId,
      orgId: org1Id,
      ref: `CLM-M7-5-${runSuffix}`,
      policyId: policy1Id,
      status: 'IN_ASSESSMENT',
      receivedAt: '2026-04-05T10:00:00.000Z',
      deadlineAt: '2026-04-12T22:59:59.999Z',
      ackAt: '2026-04-06T10:00:00.000Z',
      ackBy: org1HandlerId,
      loss: 'STORM',
      amountClaimed: '4000.00',
      groupType: 'NAMED_USERS',
      cycle: 1,
      settlement: null,
      excess: null,
      payable: null,
      paid: '0.00',
      approvedAt: null,
      settledAt: null,
      desc: 'Assigned only to Adjuster 2',
    });

    await pool.execute(
      `INSERT INTO claim_approver_assignments (id, organisation_id, claim_id, assessment_cycle, user_id, is_reassigned, created_at)
       VALUES (?, ?, ?, 1, ?, 0, ?)`,
      [generateUuidV7(), org1Id, claimInAssessNamedOtherId, org1Adjuster2Id, now],
    );

    // BST boundary claim: 2026-03-31T23:30:00.000Z is 2026-04-01 00:30 BST in Europe/London!
    await insertClaim({
      id: claimApprovedBstBoundaryId,
      orgId: org1Id,
      ref: `CLM-M7-6-${runSuffix}`,
      policyId: policy1Id,
      status: 'APPROVED',
      receivedAt: '2026-03-31T23:30:00.000Z',
      deadlineAt: '2026-04-08T22:59:59.999Z',
      ackAt: '2026-04-02T10:00:00.000Z',
      ackBy: org1HandlerId,
      loss: 'WATER_DAMAGE',
      amountClaimed: '1250.00',
      groupType: 'ALL_ADJUSTERS',
      cycle: 1,
      settlement: '1250.00',
      excess: '250.00',
      payable: '1000.00',
      paid: '0.00',
      approvedAt: '2026-04-04T12:00:00.000Z',
      settledAt: null,
      desc: 'BST boundary claim bucketed into April 2026',
    });

    // Adjuster 1 decided claimApprovedBstBoundaryId -> visible via claim_decider_history
    await pool.execute(
      `INSERT INTO claim_decider_history (claim_id, organisation_id, user_id, last_decision, decided_at)
       VALUES (?, ?, ?, 'APPROVED', ?)`,
      [claimApprovedBstBoundaryId, org1Id, org1AdjusterId, new Date('2026-04-04T12:00:00.000Z')],
    );

    await insertClaim({
      id: claimPartlyPaidId,
      orgId: org1Id,
      ref: `CLM-M7-7-${runSuffix}`,
      policyId: policy1Id,
      status: 'PARTLY_PAID',
      receivedAt: '2026-03-20T10:00:00.000Z',
      deadlineAt: '2026-03-27T23:59:59.999Z',
      ackAt: '2026-03-21T10:00:00.000Z',
      ackBy: org1HandlerId,
      loss: 'ACCIDENTAL_DAMAGE',
      amountClaimed: '1050.00',
      groupType: 'ALL_ADJUSTERS',
      cycle: 1,
      settlement: '1050.00',
      excess: '250.00',
      payable: '800.00',
      paid: '300.00',
      approvedAt: '2026-04-02T12:00:00.000Z',
      settledAt: null,
      desc: 'Partly paid claim approved in April',
    });

    await insertClaim({
      id: claimSettledId,
      orgId: org1Id,
      ref: `CLM-M7-8-${runSuffix}`,
      policyId: policy1Id,
      status: 'SETTLED',
      receivedAt: '2026-03-01T00:00:00.000Z',
      deadlineAt: '2026-03-09T23:59:59.999Z',
      ackAt: '2026-03-02T00:00:00.000Z',
      ackBy: org1HandlerId,
      loss: 'WATER_DAMAGE',
      amountClaimed: '750.00',
      groupType: 'ALL_ADJUSTERS',
      cycle: 1,
      settlement: '750.00',
      excess: '250.00',
      payable: '500.00',
      paid: '500.00',
      approvedAt: '2026-03-05T00:00:00.000Z',
      settledAt: '2026-03-11T12:00:00.000Z', // exact 10.50 days from received_at
      desc: 'Settled water claim\nwith newline, "quotes", and =formula',
    });

    // Org 2 claim — must NEVER appear in Org 1 reports or exports
    await insertClaim({
      id: org2ClaimId,
      orgId: org2Id,
      ref: `CLM-M7-US-${runSuffix}`,
      policyId: policy2Id,
      status: 'SETTLED',
      receivedAt: '2026-03-15T10:00:00.000Z',
      deadlineAt: '2026-03-20T03:59:59.999Z',
      ackAt: '2026-03-16T10:00:00.000Z',
      ackBy: org2AdminId,
      loss: 'FIRE',
      amountClaimed: '99999.00',
      groupType: 'ALL_ADJUSTERS',
      cycle: 1,
      settlement: '99999.00',
      excess: '300.00',
      payable: '99699.00',
      paid: '99699.00',
      approvedAt: '2026-03-17T10:00:00.000Z',
      settledAt: '2026-03-18T10:00:00.000Z',
      desc: 'Isolated Org 2 claim',
    });

    [org1AdminToken, org1HandlerToken, org1AdjusterToken, org2AdminToken] = await Promise.all([
      loginThroughNginx(org1AdminEmail, password),
      loginThroughNginx(org1HandlerEmail, password),
      loginThroughNginx(org1AdjusterEmail, password),
      loginThroughNginx(org2AdminEmail, password),
    ]);
  });

  afterAll(async () => {
    const pool = getDbPool();
    if (createdExportIds.length > 0) {
      const placeholders = createdExportIds.map(() => '?').join(', ');
      const [rows] = await pool.execute<S3KeyRow[]>(
        `SELECT s3_key FROM export_jobs WHERE id IN (${placeholders})`,
        createdExportIds,
      );
      for (const r of rows) {
        if (r.s3_key) await deleteObjectQuietly(r.s3_key);
      }
    }

    await pool.execute(`DELETE FROM export_jobs WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_decider_history WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_approver_assignments WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_approvals WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_comments WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM payments WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM audit_logs WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claims WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM policies WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM users WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM organisations WHERE id IN (?, ?)`, [org1Id, org2Id]);

    await Promise.allSettled([closeQueues(), closeDbPool(), closeRedisClient()]);
    closeS3Client();
  });

  it('runs standard seed idempotently across both demo organisations with all 7 claim states', async () => {
    const first = await runStandardSeed({ closeConnections: false });
    const second = await runStandardSeed({ closeConnections: false });
    expect(second.orgsCreated).toBe(0);
    expect(second.usersCreated).toBe(0);
    expect(second.policiesCreated).toBe(0);
    expect(second.rulesCreated).toBe(0);
    expect(second.claimsCreated).toBe(0);
    expect(first.orgsCreated).toBeGreaterThanOrEqual(0);
  });

  it('enforces ADMIN-only RBAC and computes exact org-timezone monthly cohorts on GET /api/v1/reports/summary', async () => {
    // Non-admins rejected with 403
    const handlerRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/reports/summary?from=2026-03-01&to=2026-04-30`,
      { headers: { Authorization: `Bearer ${org1HandlerToken}` } },
    );
    expect(handlerRes.status).toBe(403);

    const adjusterRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/reports/summary?from=2026-03-01&to=2026-04-30`,
      { headers: { Authorization: `Bearer ${org1AdjusterToken}` } },
    );
    expect(adjusterRes.status).toBe(403);

    // Invalid date range rejected with 400
    const invalidRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/reports/summary?from=2026-05-01&to=2026-04-01`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(invalidRes.status).toBe(400);

    // Admin report for March + April 2026 in Europe/London
    const res = await fetch(
      `${NGINX_BASE_URL}/api/v1/reports/summary?from=2026-03-01&to=2026-04-30`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(res.status).toBe(200);
    const report = (await res.json()) as ReportSummaryDto;

    expect(report.range.timezone).toBe('Europe/London');
    expect(report.range.currency).toBe('GBP');
    expect(report.totals.totalClaimsReceived).toBe(8);

    // Verify byState counts (Org 2 claim completely excluded)
    const byStateMap = Object.fromEntries(report.byState.map((s) => [s.status, s.count]));
    expect(byStateMap).toEqual({
      REPORTED: 2,
      IN_ASSESSMENT: 3,
      INFORMATION_REQUESTED: 0,
      DENIED: 0,
      APPROVED: 1,
      PARTLY_PAID: 1,
      SETTLED: 1,
    });

    // Verify byTypeOfLoss counts
    const byLossMap = Object.fromEntries(report.byTypeOfLoss.map((l) => [l.typeOfLoss, l.count]));
    expect(byLossMap.WATER_DAMAGE).toBe(4);
    expect(byLossMap.THEFT).toBe(1);
    expect(byLossMap.FIRE).toBe(1);
    expect(byLossMap.STORM).toBe(1);
    expect(byLossMap.ACCIDENTAL_DAMAGE).toBe(1);

    // Verify org-timezone BST month bucketing & SLA math:
    // March 2026 (5 received): 3 met (AllAdj, PartlyPaid, Settled), 2 missed (OverdueUnack + LateAdmins), 0 pending -> 60.00%
    // April 2026 (3 received, including 2026-03-31T23:30:00Z BST boundary!): 2 met (NamedOther + BstBoundary), 0 missed, 1 pendingWithinSla -> 100.00%
    expect(report.acknowledgementSlaByMonth).toHaveLength(2);
    expect(report.acknowledgementSlaByMonth[0]).toEqual({
      month: '2026-03',
      totalReceived: 5,
      metSlaCount: 3,
      missedSlaCount: 2,
      evaluatedCount: 5,
      pendingWithinSlaCount: 0,
      slaCompliancePct: 60,
    });
    expect(report.acknowledgementSlaByMonth[1]).toEqual({
      month: '2026-04',
      totalReceived: 3,
      metSlaCount: 2,
      missedSlaCount: 0,
      evaluatedCount: 2,
      pendingWithinSlaCount: 1,
      slaCompliancePct: 100,
    });

    // Verify approved-date cohort financialsByMonth:
    // March 2026: Settled (paid 500.00, still payable 0.00)
    // April 2026: Approved (0.00 / 1000.00) + PartlyPaid (300.00 / 500.00) => paid 300.00, still payable 1500.00
    expect(report.financialsByMonth).toEqual([
      {
        month: '2026-03',
        approvedClaimsCount: 1,
        totalPaid: '500.00',
        totalStillPayable: '0.00',
      },
      {
        month: '2026-04',
        approvedClaimsCount: 2,
        totalPaid: '300.00',
        totalStillPayable: '1500.00',
      },
    ]);
    expect(report.totals.totalPaid).toBe('800.00');
    expect(report.totals.totalStillPayable).toBe('1500.00');

    // Verify averageDaysToSettle = exact 10.50 days
    expect(report.settledClaimsCount).toBe(1);
    expect(report.averageDaysToSettle).toBe(10.5);

    // Verify null averageDaysToSettle when 0 settled claims in range
    const emptySettleRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/reports/summary?from=2026-04-01&to=2026-04-30`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(emptySettleRes.status).toBe(200);
    const aprilReport = (await emptySettleRes.json()) as ReportSummaryDto;
    expect(aprilReport.settledClaimsCount).toBe(0);
    expect(aprilReport.averageDaysToSettle).toBeNull();
  });

  it('streams async CSV exports via worker to S3, emits Socket.IO export:ready, enforces Handler DOB omission, Adjuster visibility, and tenant 404', async () => {
    // Connect Admin Socket.IO client to verify live export:ready push to user:{adminId}
    const adminSocket = await connectSocket(org1AdminToken);
    let receivedExportEvent: ExportReadyEventPayload | null = null;
    const exportEventPromise = new Promise<ExportReadyEventPayload>((resolve) => {
      adminSocket.on('export:ready', (payload: ExportReadyEventPayload) => {
        receivedExportEvent = payload;
        resolve(payload);
      });
    });

    try {
      // 1. Admin export (all 8 Org 1 claims, includes policyholder_dob)
      const adminCreateRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/exports`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${org1AdminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      expect(adminCreateRes.status).toBe(202);
      const { exportJob: adminQueued } = (await adminCreateRes.json()) as {
        exportJob: ExportJobDto;
      };
      createdExportIds.push(adminQueued.id);
      expect(['QUEUED', 'PROCESSING', 'READY']).toContain(adminQueued.status);

      const adminReady = await pollExportReady(org1AdminToken, adminQueued.id);
      expect(adminReady.status).toBe('READY');
      expect(adminReady.rowCount).toBe(8);
      expect(adminReady.downloadUrl).toBe(`/api/v1/exports/${adminQueued.id}/download`);
      expect(adminReady.downloadUrl).not.toContain('s3:8333');

      // Verify Socket.IO export:ready arrived for Admin
      const wsEvent = await Promise.race([
        exportEventPromise,
        new Promise<null>((r) => setTimeout(() => r(null), 3000)),
      ]);
      expect(wsEvent ?? receivedExportEvent).toMatchObject({
        exportJobId: adminQueued.id,
        status: 'READY',
        rowCount: 8,
      });

      const adminCsvRes = await fetch(`${NGINX_BASE_URL}${adminReady.downloadUrl!}`, {
        headers: { Authorization: `Bearer ${org1AdminToken}` },
      });
      expect(adminCsvRes.status).toBe(200);
      expect(adminCsvRes.headers.get('content-type')).toContain('text/csv');
      expect(adminCsvRes.headers.get('content-disposition')).toContain('attachment; filename=');

      const adminCsv = await adminCsvRes.text();
      const adminLines = adminCsv.trimEnd().split('\n');
      expect(adminLines).toHaveLength(9); // header + 8 single-line rows (even with embedded newline in description!)
      expect(adminLines[0]).toContain('policyholder_dob');
      expect(adminCsv).toContain(policy1Dob);
      expect(adminCsv).not.toContain(`CLM-M7-US-${runSuffix}`);
      expect(adminCsv).toContain(`CLM-M7-8-${runSuffix}`);

      // Cross-org 404 & same-org non-Admin 403 checks
      const crossOrgStatus = await fetch(`${NGINX_BASE_URL}/api/v1/exports/${adminQueued.id}`, {
        headers: { Authorization: `Bearer ${org2AdminToken}` },
      });
      expect(crossOrgStatus.status).toBe(404);

      const crossOrgDl = await fetch(`${NGINX_BASE_URL}/api/v1/exports/${adminQueued.id}/download`, {
        headers: { Authorization: `Bearer ${org2AdminToken}` },
      });
      expect(crossOrgDl.status).toBe(404);

      const sameOrgHandlerAccess = await fetch(`${NGINX_BASE_URL}/api/v1/exports/${adminQueued.id}`, {
        headers: { Authorization: `Bearer ${org1HandlerToken}` },
      });
      expect(sameOrgHandlerAccess.status).toBe(403);

      // 2. Handler export (all 8 Org 1 claims, MUST strictly omit policyholder_dob column & values — E1)
      const handlerCreateRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/exports`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${org1HandlerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      expect(handlerCreateRes.status).toBe(202);
      const { exportJob: handlerQueued } = (await handlerCreateRes.json()) as {
        exportJob: ExportJobDto;
      };
      createdExportIds.push(handlerQueued.id);

      const handlerReady = await pollExportReady(org1HandlerToken, handlerQueued.id);
      expect(handlerReady.status).toBe('READY');
      expect(handlerReady.rowCount).toBe(8);

      const handlerCsvRes = await fetch(`${NGINX_BASE_URL}${handlerReady.downloadUrl!}`, {
        headers: { Authorization: `Bearer ${org1HandlerToken}` },
      });
      expect(handlerCsvRes.status).toBe(200);
      const handlerCsv = await handlerCsvRes.text();
      const handlerLines = handlerCsv.trimEnd().split('\n');
      expect(handlerLines).toHaveLength(9);
      expect(handlerLines[0]).not.toContain('policyholder_dob');
      expect(handlerCsv).not.toContain(policy1Dob);

      // 3. Adjuster export (MUST enforce Adjuster visibility predicate: ONLY 2 claims visible — ALL_ADJUSTERS + decider_history!)
      const adjCreateRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/exports`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${org1AdjusterToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      expect(adjCreateRes.status).toBe(202);
      const { exportJob: adjQueued } = (await adjCreateRes.json()) as {
        exportJob: ExportJobDto;
      };
      createdExportIds.push(adjQueued.id);

      const adjReady = await pollExportReady(org1AdjusterToken, adjQueued.id);
      expect(adjReady.status).toBe('READY');
      expect(adjReady.rowCount).toBe(2);

      const adjCsvRes = await fetch(`${NGINX_BASE_URL}${adjReady.downloadUrl!}`, {
        headers: { Authorization: `Bearer ${org1AdjusterToken}` },
      });
      expect(adjCsvRes.status).toBe(200);
      const adjCsv = await adjCsvRes.text();
      expect(adjCsv.trimEnd().split('\n')).toHaveLength(3); // header + 2 visible claims
      expect(adjCsv).toContain('policyholder_dob');
      expect(adjCsv).toContain(policy1Dob);
      expect(adjCsv).toContain(`CLM-M7-3-${runSuffix}`); // IN_ASSESSMENT ALL_ADJUSTERS
      expect(adjCsv).toContain(`CLM-M7-6-${runSuffix}`); // APPROVED in claim_decider_history
      expect(adjCsv).not.toContain(`CLM-M7-1-${runSuffix}`); // REPORTED excluded
      expect(adjCsv).not.toContain(`CLM-M7-4-${runSuffix}`); // ALL_ADMINS excluded
      expect(adjCsv).not.toContain(`CLM-M7-5-${runSuffix}`); // NAMED_USERS for Adjuster 2 excluded

      // 4. Filtered export parity (status=SETTLED & typeOfLoss=WATER_DAMAGE -> exact 1 row)
      const filteredCreateRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/exports`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${org1AdminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status: 'SETTLED', typeOfLoss: 'WATER_DAMAGE' }),
      });
      expect(filteredCreateRes.status).toBe(202);
      const { exportJob: filteredQueued } = (await filteredCreateRes.json()) as {
        exportJob: ExportJobDto;
      };
      createdExportIds.push(filteredQueued.id);

      const filteredReady = await pollExportReady(org1AdminToken, filteredQueued.id);
      expect(filteredReady.status).toBe('READY');
      expect(filteredReady.rowCount).toBe(1);

      // 5. GET /api/v1/claims/count matches exact role visibility, filter parity & tenant boundary
      const [adminCountRes, filteredCountRes, adjusterCountRes, org2CountRes] = await Promise.all([
        fetch(`${NGINX_BASE_URL}/api/v1/claims/count`, {
          headers: { Authorization: `Bearer ${org1AdminToken}` },
        }),
        fetch(`${NGINX_BASE_URL}/api/v1/claims/count?status=SETTLED&typeOfLoss=WATER_DAMAGE`, {
          headers: { Authorization: `Bearer ${org1AdminToken}` },
        }),
        fetch(`${NGINX_BASE_URL}/api/v1/claims/count`, {
          headers: { Authorization: `Bearer ${org1AdjusterToken}` },
        }),
        fetch(`${NGINX_BASE_URL}/api/v1/claims/count`, {
          headers: { Authorization: `Bearer ${org2AdminToken}` },
        }),
      ]);
      expect(adminCountRes.status).toBe(200);
      expect(await adminCountRes.json()).toEqual({ totalCount: 8 });
      expect(filteredCountRes.status).toBe(200);
      expect(await filteredCountRes.json()).toEqual({ totalCount: 1 });
      expect(adjusterCountRes.status).toBe(200);
      expect(await adjusterCountRes.json()).toEqual({ totalCount: 2 });
      expect(org2CountRes.status).toBe(200);
      expect(await org2CountRes.json()).toEqual({ totalCount: 1 });
    } finally {
      adminSocket.disconnect();
    }
  });
});
