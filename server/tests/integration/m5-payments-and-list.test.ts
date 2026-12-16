import fs from 'node:fs';
import path from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/api/auth/password.js';
import { AppError } from '../../src/api/errors.js';
import { recordClaimPayment } from '../../src/api/services/payments.js';
import type { ClaimDetailDto, ClaimPaymentDto, ClaimSummaryDto } from '../../src/domain/claimDto.js';
import { getLocalTodayIso } from '../../src/domain/deadlines.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeQueues } from '../../src/infra/queues.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client, deleteObjectQuietly } from '../../src/infra/s3.js';
import { closeRealtimeEmitter } from '../../src/realtime/events.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';

interface S3KeyRow extends RowDataPacket {
  source_pdf_s3_key: string;
}

interface SumCountRow extends RowDataPacket {
  cnt: number;
  sum_amount: string | null;
}

interface AuditRow extends RowDataPacket {
  entity_type: string;
  action: string;
  actor_type: string;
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

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${NGINX_BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function uploadAndWaitExtracted(token: string, sampleFile: string): Promise<ClaimDetailDto> {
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

  const started = Date.now();
  while (Date.now() - started < 10000) {
    const getRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${created.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    const detail = ((await getRes.json()) as { claim: ClaimDetailDto }).claim;
    if (detail.extractionStatus === 'COMPLETED' || detail.extractionStatus === 'FAILED') {
      return detail;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for PDF extraction');
}

async function approveClaimWorkflow(
  handlerToken: string,
  adjusterToken: string,
  policyId: string,
  settlementAmount: string,
): Promise<ClaimDetailDto> {
  const uploaded = await uploadAndWaitExtracted(handlerToken, 'sample-1.pdf');

  const patchRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${uploaded.id}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: uploaded.version, policyId }),
  });
  expect(patchRes.status).toBe(200);
  const patched = ((await patchRes.json()) as { claim: ClaimDetailDto }).claim;

  const ackRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${uploaded.id}/acknowledge`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: patched.version }),
  });
  expect(ackRes.status).toBe(200);
  const acked = ((await ackRes.json()) as { claim: ClaimDetailDto }).claim;

  const settleAmtRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${uploaded.id}/settlement`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adjusterToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: acked.version, settlementAmount }),
  });
  expect(settleAmtRes.status).toBe(200);
  const settledAmt = ((await settleAmtRes.json()) as { claim: ClaimDetailDto }).claim;

  const approveRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${uploaded.id}/approve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adjusterToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: settledAmt.version, comment: 'Approved for M5.1 test' }),
  });
  expect(approveRes.status).toBe(200);
  return ((await approveRes.json()) as { claim: ClaimDetailDto }).claim;
}

describe('M5.1 Integration — Payments Ledger (SELECT ... FOR UPDATE), 0-Payable Settle & Claim List Completeness', () => {
  const runSuffix = generateUuidV7().slice(-8);
  const password = 'TestPassword123!';

  const org1Id = generateUuidV7();
  const org2Id = generateUuidV7();

  const org1AdminId = generateUuidV7();
  const org1HandlerId = generateUuidV7();
  const org1AdjusterId = generateUuidV7();
  const org2AdminId = generateUuidV7();

  const policy1Id = generateUuidV7(); // excess 250.00
  const policy2Id = generateUuidV7(); // excess 500.00

  let org1AdminToken = '';
  let org1HandlerToken = '';
  let org1AdjusterToken = '';
  let org2AdminToken = '';

  beforeAll(async () => {
    const pool = getDbPool();
    const now = new Date();
    const passwordHash = await hashPassword(password);

    await pool.execute(
      `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
       VALUES (?, ?, ?, 'Europe/London', 'GBP', 5, ?, ?),
              (?, ?, ?, 'Europe/London', 'GBP', 5, ?, ?)`,
      [
        org1Id,
        `M51 Org 1 ${runSuffix}`,
        `m51-org1-${runSuffix}`,
        now,
        now,
        org2Id,
        `M51 Org 2 ${runSuffix}`,
        `m51-org2-${runSuffix}`,
        now,
        now,
      ],
    );

    const users: Array<[string, string, string, string, string]> = [
      [org1AdminId, org1Id, `m51-admin1-${runSuffix}@test.local`, 'M51 Admin One', 'ADMIN'],
      [org1HandlerId, org1Id, `m51-handler1-${runSuffix}@test.local`, 'M51 Handler One', 'HANDLER'],
      [org1AdjusterId, org1Id, `m51-adj1-${runSuffix}@test.local`, 'M51 Adjuster One', 'ADJUSTER'],
      [org2AdminId, org2Id, `m51-admin2-${runSuffix}@test.local`, 'M51 Admin Two', 'ADMIN'],
    ];

    for (const [id, oid, email, fullName, role] of users) {
      await pool.execute(
        `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'Europe/London', 1, ?, ?)`,
        [id, oid, email, passwordHash, fullName, role, now, now],
      );
    }

    await pool.execute(
      `INSERT INTO policies (id, organisation_id, policy_number, policyholder_name, policyholder_dob, cover_type, excess_amount, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Alice Pay', '1982-05-10', 'HOME', '250.00', ?, ?, ?),
              (?, ?, ?, 'Bob HighExcess', '1979-08-22', 'CONTENTS', '500.00', ?, ?, ?)`,
      [
        policy1Id,
        org1Id,
        `HH-M51A-${runSuffix}`,
        org1HandlerId,
        now,
        now,
        policy2Id,
        org1Id,
        `CT-M51B-${runSuffix}`,
        org1HandlerId,
        now,
        now,
      ],
    );

    org1AdminToken = await login(`m51-admin1-${runSuffix}@test.local`, password);
    org1HandlerToken = await login(`m51-handler1-${runSuffix}@test.local`, password);
    org1AdjusterToken = await login(`m51-adj1-${runSuffix}@test.local`, password);
    org2AdminToken = await login(`m51-admin2-${runSuffix}@test.local`, password);
  }, 30000);

  afterAll(async () => {
    const pool = getDbPool();
    const [s3Rows] = await pool.execute<S3KeyRow[]>(
      `SELECT source_pdf_s3_key FROM claims WHERE organisation_id IN (?, ?)`,
      [org1Id, org2Id],
    );
    for (const row of s3Rows) {
      await deleteObjectQuietly(row.source_pdf_s3_key);
    }

    await pool.execute(`DELETE FROM payments WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM audit_logs WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_comments WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_decider_history WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_approvals WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_approver_assignments WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claims WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM approval_rules WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM policies WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM users WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM organisations WHERE id IN (?, ?)`, [org1Id, org2Id]);

    await closeRealtimeEmitter();
    await closeQueues();
    await closeDbPool();
    await closeRedisClient();
    closeS3Client();
  });

  it('enforces payment validation, RBAC, cross-org 404, PARTLY_PAID -> SETTLED transitions, and dual audit logs', async () => {
    // Settlement 1250.00 - excess 250.00 = 1000.00 payable
    const approved = await approveClaimWorkflow(org1HandlerToken, org1AdjusterToken, policy1Id, '1250.00');
    expect(approved.status).toBe('APPROVED');
    expect(approved.amountPayable).toBe('1000.00');
    expect(approved.totalPaid).toBe('0.00');

    // Non-Admin (HANDLER / ADJUSTER) forbidden
    for (const token of [org1HandlerToken, org1AdjusterToken]) {
      const forbidRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: approved.version,
          amount: '100.00',
          paymentReference: 'BACS-FORBID',
        }),
      });
      expect(forbidRes.status).toBe(403);
    }

    // Cross-org Admin gets 404 (not 403)
    const crossOrgRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org2AdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: approved.version,
        amount: '100.00',
        paymentReference: 'BACS-CROSS',
      }),
    });
    expect(crossOrgRes.status).toBe(404);

    // Zero & negative amounts -> 422 INVALID_PAYMENT_AMOUNT
    for (const badAmount of ['0.00', '-15.50']) {
      const zeroRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: approved.version,
          amount: badAmount,
          paymentReference: 'BACS-BAD-AMT',
        }),
      });
      expect(zeroRes.status).toBe(422);
      const errBody = (await zeroRes.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe('INVALID_PAYMENT_AMOUNT');
    }

    // Future payment date -> 422 INVALID_PAYMENT_DATE
    const futureRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: approved.version,
        amount: '100.00',
        paymentReference: 'BACS-FUTURE',
        paymentDate: '2099-01-01',
      }),
    });
    expect(futureRes.status).toBe(422);
    const futureErr = (await futureRes.json()) as { error: { code: string } };
    expect(futureErr.error.code).toBe('INVALID_PAYMENT_DATE');

    // Overpayment (> 1000.00) -> 422 PAYMENT_EXCEEDS_PAYABLE
    const overRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: approved.version,
        amount: '1000.01',
        paymentReference: 'BACS-OVER',
      }),
    });
    expect(overRes.status).toBe(422);
    expect(((await overRes.json()) as { error: { code: string } }).error.code).toBe(
      'PAYMENT_EXCEEDS_PAYABLE',
    );

    // Direct /settle on non-zero payable -> 422 CANNOT_SETTLE_NONZERO_PAYABLE
    const badSettleRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/settle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: approved.version }),
    });
    expect(badSettleRes.status).toBe(422);
    expect(((await badSettleRes.json()) as { error: { code: string } }).error.code).toBe(
      'CANNOT_SETTLE_NONZERO_PAYABLE',
    );

    // Partial payment 333.33 -> PARTLY_PAID
    const todayIso = getLocalTodayIso('Europe/London');
    const pay1Res = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: approved.version,
        amount: '333.33',
        paymentReference: 'BACS-P1',
        paymentDate: todayIso,
      }),
    });
    expect(pay1Res.status).toBe(201);
    const pay1Body = (await pay1Res.json()) as { payment: ClaimPaymentDto; claim: ClaimDetailDto };
    expect(pay1Body.payment.amount).toBe('333.33');
    expect(pay1Body.payment.paymentReference).toBe('BACS-P1');
    expect(pay1Body.claim.status).toBe('PARTLY_PAID');
    expect(pay1Body.claim.totalPaid).toBe('333.33');
    expect(pay1Body.claim.settledAt).toBeNull();
    expect(pay1Body.claim.payments).toHaveLength(1);

    // Final payment 666.67 -> SETTLED (exact minor units: 33333 + 66667 = 100000)
    const pay2Res = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: pay1Body.claim.version,
        amount: '666.67',
        paymentReference: 'BACS-P2',
      }),
    });
    expect(pay2Res.status).toBe(201);
    const pay2Body = (await pay2Res.json()) as { payment: ClaimPaymentDto; claim: ClaimDetailDto };
    expect(pay2Body.claim.status).toBe('SETTLED');
    expect(pay2Body.claim.totalPaid).toBe('1000.00');
    expect(pay2Body.claim.settledAt).not.toBeNull();
    expect(pay2Body.claim.payments).toHaveLength(2);
    expect(pay2Body.claim.payments[1]!.recordedByUserName).toBe('M51 Admin One');

    // Further payment on SETTLED claim -> 422 INVALID_STATUS_TRANSITION
    const afterSettledRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: pay2Body.claim.version,
        amount: '1.00',
        paymentReference: 'BACS-EXTRA',
      }),
    });
    expect(afterSettledRes.status).toBe(422);
    expect(((await afterSettledRes.json()) as { error: { code: string } }).error.code).toBe(
      'INVALID_STATUS_TRANSITION',
    );

    // Verify dual audit logs (PAYMENT + CLAIM)
    const pool = getDbPool();
    const [auditRows] = await pool.execute<AuditRow[]>(
      `SELECT entity_type, action, actor_type
       FROM audit_logs
       WHERE organisation_id = ?
         AND ((entity_type = 'PAYMENT' AND entity_id IN (?, ?))
              OR (entity_type = 'CLAIM' AND entity_id = ? AND action IN ('CLAIM_PAYMENT_RECORDED', 'CLAIM_SETTLED_BY_PAYMENT')))`,
      [org1Id, pay1Body.payment.id, pay2Body.payment.id, approved.id],
    );
    expect(auditRows.filter((r) => r.entity_type === 'PAYMENT' && r.action === 'PAYMENT_RECORDED')).toHaveLength(2);
    expect(auditRows.some((r) => r.entity_type === 'CLAIM' && r.action === 'CLAIM_PAYMENT_RECORDED')).toBe(true);
    expect(auditRows.some((r) => r.entity_type === 'CLAIM' && r.action === 'CLAIM_SETTLED_BY_PAYMENT')).toBe(true);
  }, 25000);

  it('prevents overpayment under 5-way SELECT ... FOR UPDATE race and enforces App 409 expectedVersion race', async () => {
    // Settlement 1250.00 - excess 250.00 = 1000.00 payable
    const approved = await approveClaimWorkflow(org1HandlerToken, org1AdjusterToken, policy1Id, '1250.00');
    const initialVersion = approved.version;

    // 1. 5 concurrent internal payment transactions (400.00 each, sum = 2000.00 > 1000.00)
    //    No expectedVersion -> exercises pure MySQL SELECT ... FOR UPDATE row lock serialization
    const raceResults = await Promise.allSettled(
      Array.from({ length: 5 }, (_, idx) =>
        recordClaimPayment({
          organisationId: org1Id,
          claimId: approved.id,
          amount: '400.00',
          paymentReference: `RACE-LOCK-${idx + 1}`,
          actorType: 'USER',
          actorUserId: org1AdminId,
          actorUserName: 'M51 Admin One',
        }),
      ),
    );

    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    for (const rej of rejected) {
      expect(rej.reason).toBeInstanceOf(AppError);
      expect((rej.reason as AppError).statusCode).toBe(422);
      expect((rej.reason as AppError).code).toBe('PAYMENT_EXCEEDS_PAYABLE');
    }

    // Confirm DB totals match exactly (800.00 paid, 2 rows, version +2)
    const pool = getDbPool();
    const [sumRows] = await pool.execute<SumCountRow[]>(
      `SELECT COUNT(*) AS cnt, SUM(amount) AS sum_amount
       FROM payments
       WHERE organisation_id = ? AND claim_id = ?`,
      [org1Id, approved.id],
    );
    expect(Number(sumRows[0]!.cnt)).toBe(2);
    expect(String(sumRows[0]!.sum_amount)).toBe('800.00');

    const getRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}`, {
      headers: { Authorization: `Bearer ${org1AdminToken}` },
    });
    expect(getRes.status).toBe(200);
    const afterRace = ((await getRes.json()) as { claim: ClaimDetailDto }).claim;
    expect(afterRace.status).toBe('PARTLY_PAID');
    expect(afterRace.totalPaid).toBe('800.00');
    expect(afterRace.version).toBe(initialVersion + 2);

    // 2. 2 concurrent App POST /api/v1/claims/:id/payments calls with identical expectedVersion -> 1 x 201 + 1 x 409
    const [appResA, appResB] = await Promise.all([
      fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: afterRace.version,
          amount: '100.00',
          paymentReference: 'APP-RACE-A',
        }),
      }),
      fetch(`${NGINX_BASE_URL}/api/v1/claims/${approved.id}/payments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: afterRace.version,
          amount: '100.00',
          paymentReference: 'APP-RACE-B',
        }),
      }),
    ]);

    const statuses = [appResA.status, appResB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const conflictRes = appResA.status === 409 ? appResA : appResB;
    const conflictBody = (await conflictRes.json()) as {
      error: { code: string };
      currentClaim: ClaimDetailDto;
    };
    expect(conflictBody.error.code).toBe('VERSION_CONFLICT');
    expect(conflictBody.currentClaim.totalPaid).toBe('900.00');
    expect(conflictBody.currentClaim.version).toBe(afterRace.version + 1);
  }, 25000);

  it('settles 0.00-payable APPROVED claims directly via POST /settle without creating a payments row (E3)', async () => {
    // Policy 2 has excess 500.00; settlement 300.00 -> amountPayable = 0.00
    const zeroPayable = await approveClaimWorkflow(org1HandlerToken, org1AdjusterToken, policy2Id, '300.00');
    expect(zeroPayable.status).toBe('APPROVED');
    expect(zeroPayable.excessSnapshot).toBe('500.00');
    expect(zeroPayable.amountPayable).toBe('0.00');

    // Handler forbidden
    const forbidRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${zeroPayable.id}/settle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1HandlerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: zeroPayable.version }),
    });
    expect(forbidRes.status).toBe(403);

    // Stale expectedVersion -> 409
    const staleRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${zeroPayable.id}/settle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: zeroPayable.version + 99 }),
    });
    expect(staleRes.status).toBe(409);

    // Valid Admin /settle -> 200 SETTLED, 0 payments rows, CLAIM_SETTLED_ZERO_PAYABLE audit
    const settleRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${zeroPayable.id}/settle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: zeroPayable.version }),
    });
    expect(settleRes.status).toBe(200);
    const settled = ((await settleRes.json()) as { claim: ClaimDetailDto }).claim;
    expect(settled.status).toBe('SETTLED');
    expect(settled.settledAt).not.toBeNull();
    expect(settled.totalPaid).toBe('0.00');
    expect(settled.payments).toHaveLength(0);

    const pool = getDbPool();
    const [payCount] = await pool.execute<SumCountRow[]>(
      `SELECT COUNT(*) AS cnt, SUM(amount) AS sum_amount FROM payments WHERE claim_id = ?`,
      [zeroPayable.id],
    );
    expect(Number(payCount[0]!.cnt)).toBe(0);

    const [auditRows] = await pool.execute<AuditRow[]>(
      `SELECT entity_type, action, actor_type
       FROM audit_logs
       WHERE organisation_id = ? AND entity_type = 'CLAIM' AND entity_id = ? AND action = 'CLAIM_SETTLED_ZERO_PAYABLE'`,
      [org1Id, zeroPayable.id],
    );
    expect(auditRows).toHaveLength(1);
  }, 25000);

  it('supports receivedFrom/receivedTo org-timezone bounds, policyId filter, sorting, cursor and bounded numbered pagination', async () => {
    const pool = getDbPool();
    // Create 3 distinct claims with controlled received_at dates in Europe/London
    const c1 = await uploadAndWaitExtracted(org1HandlerToken, 'sample-1.pdf');
    const c2 = await uploadAndWaitExtracted(org1HandlerToken, 'sample-2.pdf');
    const c3 = await uploadAndWaitExtracted(org1HandlerToken, 'sample-3.pdf');

    // Link c1 and c2 to policy1, c3 to policy2, and set distinct received_at timestamps
    await pool.execute(
      `UPDATE claims SET policy_id = ?, received_at = '2026-07-10 10:00:00.000' WHERE id = ?`,
      [policy1Id, c1.id],
    );
    // 2026-07-14 23:30:00Z = 2026-07-15 00:30:00 BST (falls on local date 2026-07-15 in Europe/London!)
    await pool.execute(
      `UPDATE claims SET policy_id = ?, received_at = '2026-07-14 23:30:00.000' WHERE id = ?`,
      [policy1Id, c2.id],
    );
    await pool.execute(
      `UPDATE claims SET policy_id = ?, received_at = '2026-07-20 12:00:00.000' WHERE id = ?`,
      [policy2Id, c3.id],
    );

    // Org-timezone date filter: receivedFrom=2026-07-15 & receivedTo=2026-07-15 MUST include c2 (23:30Z on July 14 = 00:30 BST July 15)
    const dateRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims?receivedFrom=2026-07-15&receivedTo=2026-07-15`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(dateRes.status).toBe(200);
    const dateBody = (await dateRes.json()) as { data: ClaimSummaryDto[] };
    expect(dateBody.data.map((c) => c.id)).toContain(c2.id);
    expect(dateBody.data.map((c) => c.id)).not.toContain(c1.id);
    expect(dateBody.data.map((c) => c.id)).not.toContain(c3.id);

    // policyId + date range filter
    const policyRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims?policyId=${policy1Id}&receivedFrom=2026-07-01&receivedTo=2026-07-31&sortBy=receivedAt&sortDir=asc`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(policyRes.status).toBe(200);
    const policyBody = (await policyRes.json()) as { data: ClaimSummaryDto[] };
    expect(policyBody.data.map((c) => c.id)).toEqual([c1.id, c2.id]);

    // Bounded numbered pagination (page=1 & page=2 with pageSize=1)
    const page1Res = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims?receivedFrom=2026-07-01&receivedTo=2026-07-31&sortBy=receivedAt&sortDir=asc&page=1&pageSize=1`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(page1Res.status).toBe(200);
    const page1Body = (await page1Res.json()) as {
      data: ClaimSummaryDto[];
      hasMore: boolean;
      pagination: { mode: string; page: number; pageSize: number; maxPage: number; hasPrevious: boolean; hasNext: boolean };
    };
    expect(page1Body.data.map((c) => c.id)).toEqual([c1.id]);
    expect(page1Body.hasMore).toBe(true);
    expect(page1Body.pagination).toEqual({
      mode: 'page',
      page: 1,
      pageSize: 1,
      maxPage: 100,
      hasPrevious: false,
      hasNext: true,
    });

    const page2Res = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims?receivedFrom=2026-07-01&receivedTo=2026-07-31&sortBy=receivedAt&sortDir=asc&page=2&pageSize=1`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(page2Res.status).toBe(200);
    const page2Body = (await page2Res.json()) as { data: ClaimSummaryDto[] };
    expect(page2Body.data.map((c) => c.id)).toEqual([c2.id]);

    // Keyset cursor pagination matches exact same traversal
    const cursor1Res = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims?receivedFrom=2026-07-01&receivedTo=2026-07-31&sortBy=receivedAt&sortDir=asc&limit=1`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(cursor1Res.status).toBe(200);
    const cursor1Body = (await cursor1Res.json()) as {
      data: ClaimSummaryDto[];
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(cursor1Body.data.map((c) => c.id)).toEqual([c1.id]);
    expect(cursor1Body.nextCursor).not.toBeNull();

    const cursor2Res = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims?receivedFrom=2026-07-01&receivedTo=2026-07-31&sortBy=receivedAt&sortDir=asc&limit=1&cursor=${encodeURIComponent(cursor1Body.nextCursor!)}`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(cursor2Res.status).toBe(200);
    const cursor2Body = (await cursor2Res.json()) as { data: ClaimSummaryDto[] };
    expect(cursor2Body.data.map((c) => c.id)).toEqual([c2.id]);

    // page > 100 rejected with 400
    const badPageRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims?page=101`, {
      headers: { Authorization: `Bearer ${org1AdminToken}` },
    });
    expect(badPageRes.status).toBe(400);

    // combining cursor + page rejected with 400
    const comboRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims?page=1&cursor=${encodeURIComponent(cursor1Body.nextCursor!)}`,
      { headers: { Authorization: `Bearer ${org1AdminToken}` } },
    );
    expect(comboRes.status).toBe(400);
  }, 25000);
});
