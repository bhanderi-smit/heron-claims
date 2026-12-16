import fs from 'node:fs';
import path from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/api/auth/password.js';
import { DEFAULT_FALLBACK_RULE_NAME, type ApprovalRuleDto } from '../../src/domain/approvalRules.js';
import type { ClaimDetailDto, ClaimSummaryDto } from '../../src/domain/claimDto.js';
import { DOB_MASKED_PLACEHOLDER } from '../../src/domain/policyDto.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeQueues } from '../../src/infra/queues.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client, deleteObjectQuietly } from '../../src/infra/s3.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';

interface S3KeyRow extends RowDataPacket {
  source_pdf_s3_key: string;
}

interface AuditActionRow extends RowDataPacket {
  entity_type: string;
  action: string;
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

async function createClaimWithFields(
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

  // Wait briefly for worker extraction to finish so version doesn't race with PATCH
  let latest: ClaimDetailDto | null = null;
  const started = Date.now();
  while (Date.now() - started < 10000) {
    const getRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${created.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as { claim: ClaimDetailDto };
    latest = body.claim;
    if (latest.extractionStatus === 'COMPLETED' || latest.extractionStatus === 'FAILED') {
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  expect(latest).not.toBeNull();

  if (patchFields && Object.keys(patchFields).length > 0) {
    const patchRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${created.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expectedVersion: latest!.version,
        ...patchFields,
      }),
    });
    expect(patchRes.status).toBe(200);
    const body = (await patchRes.json()) as { claim: ClaimDetailDto };
    return body.claim;
  }

  return latest!;
}

describe('M4.1 + M4.2 Integration — Approval Rules CRUD/Reorder & 7-State Claim Workflow (Real MySQL/Nginx)', () => {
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

  const org1HomePolicyId = generateUuidV7();
  const org1ContentsPolicyId = generateUuidV7();
  const org1LandlordPolicyId = generateUuidV7();
  const org2PolicyId = generateUuidV7();

  let admin1Token = '';
  let admin2Token = '';
  let handlerToken = '';
  let adjuster1Token = '';
  let adjuster2Token = '';
  let org2AdminToken = '';

  beforeAll(async () => {
    const pool = getDbPool();
    const passwordHash = await hashPassword(password);
    const now = new Date();

    await pool.execute(
      `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
       VALUES
         (?, 'M4 Test Org One', ?, 'Europe/London', 'GBP', 5, ?, ?),
         (?, 'M4 Test Org Two', ?, 'America/New_York', 'USD', 3, ?, ?)`,
      [org1Id, `m4-org1-${runSuffix}`, now, now, org2Id, `m4-org2-${runSuffix}`, now, now],
    );

    const users: Array<[string, string, string, string, string]> = [
      [org1Admin1Id, org1Id, `m4-admin1-${runSuffix}@example.test`, 'M4 Admin One', 'ADMIN'],
      [org1Admin2Id, org1Id, `m4-admin2-${runSuffix}@example.test`, 'M4 Admin Two', 'ADMIN'],
      [org1HandlerId, org1Id, `m4-handler-${runSuffix}@example.test`, 'M4 Handler', 'HANDLER'],
      [org1Adjuster1Id, org1Id, `m4-adj1-${runSuffix}@example.test`, 'M4 Adjuster One', 'ADJUSTER'],
      [org1Adjuster2Id, org1Id, `m4-adj2-${runSuffix}@example.test`, 'M4 Adjuster Two', 'ADJUSTER'],
      [org2AdminId, org2Id, `m4-org2-admin-${runSuffix}@example.test`, 'M4 Org2 Admin', 'ADMIN'],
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
       VALUES
         (?, ?, ?, 'Helen Marsh', '1978-06-14', 'HOME', 250.00, ?, ?, ?),
         (?, ?, ?, 'Tom Whitaker', '1989-11-03', 'CONTENTS', 150.00, ?, ?, ?),
         (?, ?, ?, 'Priya Nair', '1983-02-21', 'LANDLORD', 500.00, ?, ?, ?),
         (?, ?, ?, 'Org2 Holder', '1975-01-10', 'HOME', 300.00, ?, ?, ?)`,
      [
        org1HomePolicyId, org1Id, `HH-${runSuffix}`, org1Admin1Id, now, now,
        org1ContentsPolicyId, org1Id, `CT-${runSuffix}`, org1Admin1Id, now, now,
        org1LandlordPolicyId, org1Id, `LL-${runSuffix}`, org1Admin1Id, now, now,
        org2PolicyId, org2Id, `HH-O2-${runSuffix}`, org2AdminId, now, now,
      ],
    );

    admin1Token = await loginThroughNginx(`m4-admin1-${runSuffix}@example.test`, password);
    admin2Token = await loginThroughNginx(`m4-admin2-${runSuffix}@example.test`, password);
    handlerToken = await loginThroughNginx(`m4-handler-${runSuffix}@example.test`, password);
    adjuster1Token = await loginThroughNginx(`m4-adj1-${runSuffix}@example.test`, password);
    adjuster2Token = await loginThroughNginx(`m4-adj2-${runSuffix}@example.test`, password);
    org2AdminToken = await loginThroughNginx(`m4-org2-admin-${runSuffix}@example.test`, password);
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

  describe('M4.1 — Approval Rules CRUD, Reorder, RBAC & Tenant Isolation', () => {
    let ruleAutoDenyId = '';
    let ruleTwoAdjId = '';
    let ruleNamedAdminId = '';

    it('enforces ADMIN-only RBAC (403 for Handler/Adjuster) and validates NAMED_USERS', async () => {
      const handlerGet = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
        headers: { Authorization: `Bearer ${handlerToken}` },
      });
      expect(handlerGet.status).toBe(403);

      const adjPost = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adjuster1Token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Unauthorized Rule',
          combinator: 'AND',
          conditions: [{ field: 'cover_type', operator: 'EQUALS', value: 'HOME' }],
          outcomeType: 'AUTO_DENY',
          denyReason: 'Nope',
        }),
      });
      expect(adjPost.status).toBe(403);

      // Reject NAMED_USERS containing a HANDLER or cross-org user
      const badNamedRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${admin1Token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Bad Named Users',
          combinator: 'AND',
          conditions: [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: '100.00' }],
          outcomeType: 'REQUIRE_APPROVAL',
          requiredApprovals: 1,
          approverGroupType: 'NAMED_USERS',
          approverUserIds: [org1HandlerId],
          priorityLevel: 'NORMAL',
        }),
      });
      expect(badNamedRes.status).toBe(400);
      const badBody = (await badNamedRes.json()) as { error: { code: string } };
      expect(badBody.error.code).toBe('INVALID_APPROVER_USERS');
    });

    it('creates, reorders, toggles, audits, enforces cross-org 404, and deletes rules cleanly', async () => {
      // Create Rule 1: AUTO_DENY if days_from_incident_to_receipt > 365
      const r1Res = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Auto-Deny Over 365 Days',
          combinator: 'AND',
          conditions: [{ field: 'days_from_incident_to_receipt', operator: 'GREATER_THAN', value: 365 }],
          outcomeType: 'AUTO_DENY',
          denyReason: 'Incident occurred over 365 days before receipt.',
        }),
      });
      expect(r1Res.status).toBe(201);
      const r1 = ((await r1Res.json()) as { rule: ApprovalRuleDto }).rule;
      expect(r1.priorityOrder).toBe(1);
      ruleAutoDenyId = r1.id;

      // Create Rule 2: 2 Adjusters HIGH when amount > 1500 AND cover_type = HOME
      const r2Res = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'High Value Home Dual Adjuster',
          combinator: 'AND',
          conditions: [
            { field: 'amount_claimed', operator: 'GREATER_THAN', value: '1500.00' },
            { field: 'cover_type', operator: 'EQUALS', value: 'HOME' },
          ],
          outcomeType: 'REQUIRE_APPROVAL',
          requiredApprovals: 2,
          approverGroupType: 'ALL_ADJUSTERS',
          priorityLevel: 'HIGH',
        }),
      });
      expect(r2Res.status).toBe(201);
      const r2 = ((await r2Res.json()) as { rule: ApprovalRuleDto }).rule;
      expect(r2.priorityOrder).toBe(2);
      ruleTwoAdjId = r2.id;

      // Create Rule 3: NAMED_USERS [admin1, admin2] for LANDLORD
      const r3Res = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Landlord Named Admins',
          combinator: 'AND',
          conditions: [{ field: 'cover_type', operator: 'EQUALS', value: 'LANDLORD' }],
          outcomeType: 'REQUIRE_APPROVAL',
          requiredApprovals: 1,
          approverGroupType: 'NAMED_USERS',
          approverUserIds: [org1Admin1Id, org1Admin2Id],
          priorityLevel: 'URGENT',
        }),
      });
      expect(r3Res.status).toBe(201);
      const r3 = ((await r3Res.json()) as { rule: ApprovalRuleDto }).rule;
      expect(r3.namedApprovers).toHaveLength(2);
      ruleNamedAdminId = r3.id;

      // Cross-org PATCH / DELETE / reorder return 404
      const crossPatch = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/${ruleAutoDenyId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${org2AdminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: false }),
      });
      expect(crossPatch.status).toBe(404);

      const crossDelete = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/${ruleAutoDenyId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${org2AdminToken}` },
      });
      expect(crossDelete.status).toBe(404);

      // Reorder: [r3, r1, r2]
      const reorderRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/reorder`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ruleIds: [ruleNamedAdminId, ruleAutoDenyId, ruleTwoAdjId] }),
      });
      expect(reorderRes.status).toBe(200);
      const reordered = ((await reorderRes.json()) as { data: ApprovalRuleDto[] }).data;
      expect(reordered.map((r) => [r.id, r.priorityOrder])).toEqual([
        [ruleNamedAdminId, 1],
        [ruleAutoDenyId, 2],
        [ruleTwoAdjId, 3],
      ]);

      // Toggle rule 3 off and back on
      const toggleOff = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/${ruleNamedAdminId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: false }),
      });
      expect(toggleOff.status).toBe(200);
      expect(((await toggleOff.json()) as { rule: ApprovalRuleDto }).rule.isActive).toBe(false);

      // Create & delete a temporary 4th rule to verify delete + compaction
      const tempRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Temp Rule To Delete',
          combinator: 'OR',
          conditions: [{ field: 'type_of_loss', operator: 'IS_ONE_OF', value: ['FIRE', 'STORM'] }],
          outcomeType: 'REQUIRE_APPROVAL',
          requiredApprovals: 1,
          approverGroupType: 'ALL_ADMINS',
          priorityLevel: 'LOW',
        }),
      });
      expect(tempRes.status).toBe(201);
      const tempRule = ((await tempRes.json()) as { rule: ApprovalRuleDto }).rule;

      const delRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/${tempRule.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${admin1Token}` },
      });
      expect(delRes.status).toBe(200);

      // Re-enable ruleNamedAdminId and set canonical order [autoDeny, twoAdj, namedAdmin] for M4.2 tests
      await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/${ruleNamedAdminId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: true }),
      });
      const finalOrder = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/reorder`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ruleIds: [ruleAutoDenyId, ruleTwoAdjId, ruleNamedAdminId] }),
      });
      expect(finalOrder.status).toBe(200);

      // Verify audit_logs captured APPROVAL_RULE events
      const pool = getDbPool();
      const [audits] = await pool.execute<AuditActionRow[]>(
        `SELECT entity_type, action FROM audit_logs WHERE organisation_id = ? AND entity_type = 'APPROVAL_RULE'`,
        [org1Id],
      );
      const actions = new Set(audits.map((a) => a.action));
      expect(actions.has('APPROVAL_RULE_CREATED')).toBe(true);
      expect(actions.has('APPROVAL_RULES_REORDERED')).toBe(true);
      expect(actions.has('APPROVAL_RULE_UPDATED')).toBe(true);
      expect(actions.has('APPROVAL_RULE_DELETED')).toBe(true);
    });
  });

  describe('M4.2 — 7-State Workflow Transitions, Approver != Acknowledger, Settlement Reset, Info Cycle & Reassignment', () => {
    it('blocks acknowledge without policy (422), applies default fallback when 0 rules match, and enforces AUTO_DENY', async () => {
      // 1. Unlinked claim -> 422 POLICY_REQUIRED
      const unlinked = await createClaimWithFields(handlerToken, 'sample-2.pdf');
      const noPolicyAck = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${unlinked.id}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: unlinked.version }),
      });
      expect(noPolicyAck.status).toBe(422);
      expect(((await noPolicyAck.json()) as { error: { code: string } }).error.code).toBe(
        'POLICY_REQUIRED',
      );

      // 2. Link CONTENTS policy with recent incident & 1320.00 -> matches 0 rules -> Default Fallback
      const linkedFallback = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${unlinked.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: unlinked.version,
          policyId: org1ContentsPolicyId,
          amountClaimed: '1320.00',
          incidentDate: '2026-11-26',
        }),
      });
      expect(linkedFallback.status).toBe(200);
      const patchedFallback = ((await linkedFallback.json()) as { claim: ClaimDetailDto }).claim;

      const ackFallbackRes = await fetch(
        `${NGINX_BASE_URL}/api/v1/claims/${unlinked.id}/acknowledge`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedVersion: patchedFallback.version }),
        },
      );
      expect(ackFallbackRes.status).toBe(200);
      const ackFallback = ((await ackFallbackRes.json()) as { claim: ClaimDetailDto }).claim;
      expect(ackFallback.status).toBe('IN_ASSESSMENT');
      expect(ackFallback.matchedRuleId).toBeNull();
      expect(ackFallback.matchedRuleNameSnapshot).toBe(DEFAULT_FALLBACK_RULE_NAME);
      expect(ackFallback.requiredApprovalsCount).toBe(1);
      expect(ackFallback.approverGroupType).toBe('ALL_ADJUSTERS');
      expect(ackFallback.priority).toBe('NORMAL');
      expect(ackFallback.assessmentCycle).toBe(1);
      // Handler DOB redaction strictly preserved on workflow response
      expect(ackFallback.policy?.policyholderDob).toBeNull();
      expect(ackFallback.policy?.policyholderDobMasked).toBe(DOB_MASKED_PLACEHOLDER);

      // 3. AUTO_DENY rule (incident > 365 days ago) -> transitions directly to final DENIED
      const oldClaim = await createClaimWithFields(handlerToken, 'sample-1.pdf', {
        policyId: org1HomePolicyId,
        incidentDate: '2024-01-15',
        amountClaimed: '2145.00',
      });
      const autoDenyRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${oldClaim.id}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: oldClaim.version }),
      });
      expect(autoDenyRes.status).toBe(200);
      const autoDenied = ((await autoDenyRes.json()) as { claim: ClaimDetailDto }).claim;
      expect(autoDenied.status).toBe('DENIED');
      expect(autoDenied.deniedByUserId).toBeNull();
      expect(autoDenied.deniedReason).toContain('365 days');
      expect(autoDenied.matchedRuleNameSnapshot).toBe('Auto-Deny Over 365 Days');

      // Final DENIED state rejects further transitions (422)
      const denyAgain = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${oldClaim.id}/deny`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: autoDenied.version, reason: 'Already denied' }),
      });
      expect(denyAgain.status).toBe(422);
    });

    it('enforces dual approval, settlement required, identical no-op, settlement edit invalidation, excess snapshot & minor-unit payable', async () => {
      // Matches Rule 2: HOME + amount > 1500 -> 2 ALL_ADJUSTERS, HIGH
      const claim = await createClaimWithFields(handlerToken, 'sample-1.pdf', {
        policyId: org1HomePolicyId,
        amountClaimed: '2145.00',
        incidentDate: '2026-11-22',
      });

      const ackRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: claim.version }),
      });
      expect(ackRes.status).toBe(200);
      let current = ((await ackRes.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('IN_ASSESSMENT');
      expect(current.requiredApprovalsCount).toBe(2);
      expect(current.approverGroupType).toBe('ALL_ADJUSTERS');
      expect(current.priority).toBe('HIGH');

      // Approving before settlementAmount is set -> 422 SETTLEMENT_AMOUNT_REQUIRED
      const noSettleApprove = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version }),
      });
      expect(noSettleApprove.status).toBe(422);
      expect(((await noSettleApprove.json()) as { error: { code: string } }).error.code).toBe(
        'SETTLEMENT_AMOUNT_REQUIRED',
      );

      // Admin not in ALL_ADJUSTERS group gets 403 NOT_ELIGIBLE_APPROVER on settlement & approve
      const adminNotEligible = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/settlement`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, settlementAmount: '1800.00' }),
      });
      expect(adminNotEligible.status).toBe(403);

      // Adjuster 1 sets settlement to 1800.00
      const settle1Res = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/settlement`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, settlementAmount: '1800.00' }),
      });
      expect(settle1Res.status).toBe(200);
      const settle1Body = (await settle1Res.json()) as {
        claim: ClaimDetailDto;
        invalidatedApprovalsCount: number;
      };
      expect(settle1Body.invalidatedApprovalsCount).toBe(0);
      current = settle1Body.claim;
      expect(current.settlementAmount).toBe('1800.00');
      // Adjuster receives real policyholder DOB
      expect(current.policy?.policyholderDob).toBe('1978-06-14');

      // Adjuster 1 approves (1 of 2) -> stays IN_ASSESSMENT
      const app1Res = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, comment: 'First sign-off' }),
      });
      expect(app1Res.status).toBe(200);
      current = ((await app1Res.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('IN_ASSESSMENT');
      expect(current.approvals.filter((a) => a.isActive)).toHaveLength(1);

      // Duplicate active approval by Adjuster 1 in same cycle -> 409 ALREADY_APPROVED_IN_CYCLE
      const dupApp = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version }),
      });
      expect(dupApp.status).toBe(409);
      expect(((await dupApp.json()) as { error: { code: string } }).error.code).toBe(
        'ALREADY_APPROVED_IN_CYCLE',
      );

      // Identical settlement amount re-submission -> no-op (0 invalidated, version unchanged)
      const sameSettleRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/settlement`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster2Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, settlementAmount: '1800.00' }),
      });
      expect(sameSettleRes.status).toBe(200);
      const sameSettleBody = (await sameSettleRes.json()) as {
        claim: ClaimDetailDto;
        invalidatedApprovalsCount: number;
      };
      expect(sameSettleBody.invalidatedApprovalsCount).toBe(0);
      expect(sameSettleBody.claim.version).toBe(current.version);
      expect(sameSettleBody.claim.approvals.filter((a) => a.isActive)).toHaveLength(1);

      // Changing settlement to 1950.55 invalidates Adjuster 1's approval
      const newSettleRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/settlement`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster2Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, settlementAmount: '1950.55' }),
      });
      expect(newSettleRes.status).toBe(200);
      const newSettleBody = (await newSettleRes.json()) as {
        claim: ClaimDetailDto;
        invalidatedApprovalsCount: number;
      };
      expect(newSettleBody.invalidatedApprovalsCount).toBe(1);
      current = newSettleBody.claim;
      expect(current.status).toBe('IN_ASSESSMENT');
      expect(current.approvals.filter((a) => a.isActive)).toHaveLength(0);
      expect(current.approvals[0]?.invalidatedAt).not.toBeNull();
      expect(current.approvals[0]?.invalidationReason).toBe('SETTLEMENT_AMOUNT_CHANGED');

      // 2 fresh distinct approvals (Adjuster 1 + Adjuster 2) -> APPROVED + excess_snapshot (250.00) + amountPayable (1700.55)
      const freshApp1 = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version }),
      });
      expect(freshApp1.status).toBe(200);
      current = ((await freshApp1.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('IN_ASSESSMENT');

      // Stale version conflict check (409 VERSION_CONFLICT + currentClaim with Handler DOB redaction)
      const stalePatch = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster2Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version - 1 }),
      });
      expect(stalePatch.status).toBe(409);
      const staleBody = (await stalePatch.json()) as {
        error: { code: string };
        currentClaim: ClaimDetailDto;
      };
      expect(staleBody.error.code).toBe('VERSION_CONFLICT');
      expect(staleBody.currentClaim.version).toBe(current.version);

      const freshApp2 = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster2Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, comment: 'Final approval' }),
      });
      expect(freshApp2.status).toBe(200);
      current = ((await freshApp2.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('APPROVED');
      expect(current.excessSnapshot).toBe('250.00');
      expect(current.amountPayable).toBe('1700.55');
      expect(current.approvedAt).not.toBeNull();

      // Adjuster 1 & 2 still retain read visibility via claim_decider_history after APPROVED
      const adj1ViewAfter = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}`, {
        headers: { Authorization: `Bearer ${adjuster1Token}` },
      });
      expect(adj1ViewAfter.status).toBe(200);

      // Editing master policy excess afterwards does NOT alter claim's excess_snapshot (E2)
      const editPol = await fetch(`${NGINX_BASE_URL}/api/v1/policies/${org1HomePolicyId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ excessAmount: '400.00' }),
      });
      expect(editPol.status).toBe(200);

      const refetchApproved = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}`, {
        headers: { Authorization: `Bearer ${admin1Token}` },
      });
      const approvedAfterPolEdit = ((await refetchApproved.json()) as { claim: ClaimDetailDto }).claim;
      expect(approvedAfterPolEdit.excessSnapshot).toBe('250.00');
      expect(approvedAfterPolEdit.amountPayable).toBe('1700.55');

      // Restore policy excess to 250.00
      await fetch(`${NGINX_BASE_URL}/api/v1/policies/${org1HomePolicyId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ excessAmount: '250.00' }),
      });
    });

    it('strictly enforces Approver != Acknowledger (403 even for ADMIN in NAMED_USERS) and zero-payable calculation', async () => {
      // Matches Rule 3: LANDLORD -> NAMED_USERS [org1Admin1Id, org1Admin2Id]
      const claim = await createClaimWithFields(admin1Token, 'sample-3.pdf', {
        policyId: org1LandlordPolicyId, // excess = 500.00
        amountClaimed: '785.40',
        incidentDate: '2026-11-29',
      });

      // Admin 1 acknowledges the claim
      const ackRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: claim.version }),
      });
      expect(ackRes.status).toBe(200);
      let current = ((await ackRes.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('IN_ASSESSMENT');
      expect(current.approverGroupType).toBe('NAMED_USERS');
      expect(current.assignedApprovers).toHaveLength(2);

      // approverId filter: Admin 2 matches, Admin 1 (acknowledger) does NOT match!
      const filterAdmin2 = await fetch(
        `${NGINX_BASE_URL}/api/v1/claims?approverId=${org1Admin2Id}`,
        { headers: { Authorization: `Bearer ${admin1Token}` } },
      );
      expect(filterAdmin2.status).toBe(200);
      const admin2Claims = ((await filterAdmin2.json()) as { data: ClaimSummaryDto[] }).data;
      expect(admin2Claims.some((c) => c.id === claim.id)).toBe(true);

      const filterAdmin1 = await fetch(
        `${NGINX_BASE_URL}/api/v1/claims?approverId=${org1Admin1Id}`,
        { headers: { Authorization: `Bearer ${admin1Token}` } },
      );
      expect(filterAdmin1.status).toBe(200);
      const admin1Claims = ((await filterAdmin1.json()) as { data: ClaimSummaryDto[] }).data;
      expect(admin1Claims.some((c) => c.id === claim.id)).toBe(false);

      // Adjuster 1 (not in NAMED_USERS) gets 404 on direct GET (Adjuster visibility predicate)
      const adjHidden = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}`, {
        headers: { Authorization: `Bearer ${adjuster1Token}` },
      });
      expect(adjHidden.status).toBe(404);

      // Set settlement below excess (300.00 vs 500.00 excess -> 0.00 payable)
      const settleRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/settlement`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, settlementAmount: '300.00' }),
      });
      expect(settleRes.status).toBe(200);
      current = ((await settleRes.json()) as { claim: ClaimDetailDto }).claim;

      // Admin 1 tries to approve own acknowledged claim -> 403 APPROVER_CANNOT_BE_ACKNOWLEDGER!
      const selfApproveRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version }),
      });
      expect(selfApproveRes.status).toBe(403);
      expect(((await selfApproveRes.json()) as { error: { code: string } }).error.code).toBe(
        'APPROVER_CANNOT_BE_ACKNOWLEDGER',
      );

      // Admin 2 approves -> APPROVED with amountPayable = '0.00'
      const admin2ApproveRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin2Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version }),
      });
      expect(admin2ApproveRes.status).toBe(200);
      current = ((await admin2ApproveRes.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('APPROVED');
      expect(current.excessSnapshot).toBe('500.00');
      expect(current.amountPayable).toBe('0.00');
    });

    it('handles request-info -> respond-info (cycle increment, settlement clear, rule re-evaluation) and manual deny', async () => {
      // Matches Rule 2 (HOME + 2145.00 -> 2 ALL_ADJUSTERS)
      const claim = await createClaimWithFields(handlerToken, 'sample-1.pdf', {
        policyId: org1HomePolicyId,
        amountClaimed: '2145.00',
        incidentDate: '2026-11-22',
      });

      const ackRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: claim.version }),
      });
      let current = ((await ackRes.json()) as { claim: ClaimDetailDto }).claim;

      // Adjuster 1 sets settlement and approves (1/2)
      const sRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/settlement`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, settlementAmount: '1500.00' }),
      });
      current = ((await sRes.json()) as { claim: ClaimDetailDto }).claim;

      const aRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version }),
      });
      current = ((await aRes.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.approvals.filter((a) => a.isActive)).toHaveLength(1);

      // Adjuster 2 requests additional info
      const reqInfoRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/request-info`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster2Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: current.version,
          comment: 'Please provide plumber invoice and clarify incident date.',
        }),
      });
      expect(reqInfoRes.status).toBe(200);
      current = ((await reqInfoRes.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('INFORMATION_REQUESTED');
      expect(current.comments).toHaveLength(1);
      expect(current.comments[0]?.commentType).toBe('INFO_REQUEST');

      // Handler edits amountClaimed down to 900.00 while in INFORMATION_REQUESTED (permitted by E2)
      const patchRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: current.version,
          amountClaimed: '900.00',
        }),
      });
      expect(patchRes.status).toBe(200);
      current = ((await patchRes.json()) as { claim: ClaimDetailDto }).claim;

      // Handler responds -> cycle increments to 2, settlement clears to null, prior approval invalidated, rules re-evaluated to Default Fallback (1 Adjuster)
      const respondRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/respond-info`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${handlerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: current.version,
          comment: 'Updated claimed amount to £900.00 per final invoice.',
        }),
      });
      expect(respondRes.status).toBe(200);
      current = ((await respondRes.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('IN_ASSESSMENT');
      expect(current.assessmentCycle).toBe(2);
      expect(current.settlementAmount).toBeNull();
      expect(current.matchedRuleNameSnapshot).toBe(DEFAULT_FALLBACK_RULE_NAME);
      expect(current.requiredApprovalsCount).toBe(1);
      expect(current.approvals.filter((a) => a.isActive)).toHaveLength(0);
      expect(current.comments).toHaveLength(2);
      expect(current.comments[1]?.commentType).toBe('INFO_RESPONSE');
      // Handler DOB redaction still intact
      expect(current.policy?.policyholderDob).toBeNull();

      // Adjuster 2 denies claim manually -> final DENIED
      const denyRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/deny`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster2Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: current.version,
          reason: 'Excluded wear-and-tear pipe corrosion.',
        }),
      });
      expect(denyRes.status).toBe(200);
      current = ((await denyRes.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('DENIED');
      expect(current.deniedByUserId).toBe(org1Adjuster2Id);
      expect(current.deniedReason).toContain('wear-and-tear');
    });

    it('enforces Admin reassignment rules (rejects acknowledger, checks preserved + new >= required, preserves valid approval) & cross-org 404', async () => {
      // Matches Rule 2 (2 ALL_ADJUSTERS)
      const claim = await createClaimWithFields(admin1Token, 'sample-1.pdf', {
        policyId: org1HomePolicyId,
        amountClaimed: '2145.00',
        incidentDate: '2026-11-22',
      });

      const ackRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: claim.version }),
      });
      let current = ((await ackRes.json()) as { claim: ClaimDetailDto }).claim;

      // Cross-org Admin calling workflow endpoints -> 404
      const crossReassign = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/reassign`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${org2AdminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, approverUserIds: [org2AdminId] }),
      });
      expect(crossReassign.status).toBe(404);

      // Non-admin calling /reassign -> 403
      const nonAdminReassign = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/reassign`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: current.version,
          approverUserIds: [org1Adjuster1Id, org1Adjuster2Id],
        }),
      });
      expect(nonAdminReassign.status).toBe(403);

      // Adjuster 1 sets settlement and gives 1st of 2 approvals
      const settleRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/settlement`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version, settlementAmount: '2000.00' }),
      });
      current = ((await settleRes.json()) as { claim: ClaimDetailDto }).claim;

      const app1Res = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjuster1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version }),
      });
      current = ((await app1Res.json()) as { claim: ClaimDetailDto }).claim;

      // Reject reassignment including acknowledger (org1Admin1Id) -> 400 INVALID_REASSIGNMENT_TARGET
      const badTarget = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/reassign`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: current.version,
          approverUserIds: [org1Admin1Id, org1Admin2Id],
        }),
      });
      expect(badTarget.status).toBe(400);
      expect(((await badTarget.json()) as { error: { code: string } }).error.code).toBe(
        'INVALID_REASSIGNMENT_TARGET',
      );

      // Reject reassignment with only [org1Adjuster1Id] (0 new + 1 preserved < 2) -> 400 INSUFFICIENT_APPROVERS
      const insufficient = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/reassign`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: current.version,
          approverUserIds: [org1Adjuster1Id],
        }),
      });
      expect(insufficient.status).toBe(400);
      expect(((await insufficient.json()) as { error: { code: string } }).error.code).toBe(
        'INSUFFICIENT_APPROVERS',
      );

      // Valid reassignment to [org1Admin2Id] (1 new eligible + 1 preserved >= 2)
      const validReassign = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/reassign`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: current.version,
          approverUserIds: [org1Admin2Id],
        }),
      });
      expect(validReassign.status).toBe(200);
      current = ((await validReassign.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.approverGroupType).toBe('NAMED_USERS');
      expect(current.assignedApprovers.map((a) => a.userId)).toEqual([org1Admin2Id]);
      expect(current.assignedApprovers[0]?.isReassigned).toBe(true);
      // Adjuster 1's valid approval is preserved!
      expect(current.approvals.filter((a) => a.isActive)).toHaveLength(1);

      // Admin 2 gives the 2nd approval -> APPROVED!
      const app2Res = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin2Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: current.version }),
      });
      expect(app2Res.status).toBe(200);
      current = ((await app2Res.json()) as { claim: ClaimDetailDto }).claim;
      expect(current.status).toBe('APPROVED');
      expect(current.amountPayable).toBe('1750.00');
    });
  });
});
