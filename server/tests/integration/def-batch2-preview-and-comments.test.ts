import fs from 'node:fs';
import path from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { io as createSocketClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/api/auth/password.js';
import type { ApprovalRulePreviewResponseDto } from '../../src/domain/approvalRules.js';
import type { ClaimCommentDto, ClaimDetailDto, ClaimSummaryDto } from '../../src/domain/claimDto.js';
import type { ExcludedMentionDto, MentionableUserDto } from '../../src/domain/mentions.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeQueues } from '../../src/infra/queues.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client, deleteObjectQuietly } from '../../src/infra/s3.js';
import { closeRealtimeEmitter, type ClaimEventPayload } from '../../src/realtime/events.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';
const API_1_URL = process.env.API_1_URL ?? 'http://api-1:3000';
const API_2_URL = process.env.API_2_URL ?? 'http://api-2:3000';
const MAILPIT_API_URL = process.env.MAILPIT_API_URL ?? 'http://mailpit:8025';

interface S3KeyRow extends RowDataPacket {
  source_pdf_s3_key: string;
}

interface CountRow extends RowDataPacket {
  cnt: number;
}

interface AuditRow extends RowDataPacket {
  action: string;
  changes_json: string | Record<string, unknown>;
}

interface MailpitAddress {
  Name: string;
  Address: string;
}

interface MailpitMessageSummary {
  ID: string;
  Subject: string;
  To: MailpitAddress[];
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

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${NGINX_BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function createClaimViaUpload(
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
  while (Date.now() - started < 12_000) {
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

async function fetchMailpitMessages(): Promise<MailpitMessageSummary[]> {
  const res = await fetch(`${MAILPIT_API_URL}/api/v1/messages?limit=100`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { messages?: MailpitMessageSummary[] };
  return body.messages ?? [];
}

async function fetchMailpitMessageDetail(id: string): Promise<MailpitMessageDetail> {
  const [msgRes, hdrRes] = await Promise.all([
    fetch(`${MAILPIT_API_URL}/api/v1/message/${id}`),
    fetch(`${MAILPIT_API_URL}/api/v1/message/${id}/headers`),
  ]);
  expect(msgRes.status).toBe(200);
  expect(hdrRes.status).toBe(200);
  const detail = (await msgRes.json()) as Omit<MailpitMessageDetail, 'Headers'>;
  const headers = (await hdrRes.json()) as Record<string, string[]>;
  return { ...detail, Headers: headers };
}

async function waitForMailpitMessage(
  predicate: (m: MailpitMessageSummary) => boolean,
  timeoutMs = 12_000,
): Promise<MailpitMessageDetail> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const messages = await fetchMailpitMessages();
    const match = messages.find(predicate);
    if (match) {
      return fetchMailpitMessageDetail(match.ID);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for Mailpit message');
}

function connectSocket(baseUrl: string, token: string): Promise<ClientSocket> {
  return new Promise((resolve, reject) => {
    const socket = createSocketClient(baseUrl, {
      path: '/socket.io',
      transports: ['websocket'],
      auth: { token },
      reconnection: false,
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error(`Timed out connecting socket to ${baseUrl}`));
    }, 8_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      socket.disconnect();
      reject(err);
    });
  });
}

describe('Deferred Backlog Batch 2 Integration (DEF-1 Rule Preview & DEF-5 Claim Comments/@mentions)', () => {
  const suffix = Date.now().toString(36);
  const password = 'Batch2TestPassword123!';

  const orgAId = generateUuidV7();
  const orgBId = generateUuidV7();

  const adminAId = generateUuidV7();
  const handlerAId = generateUuidV7();
  const adjusterA1Id = generateUuidV7();
  const adjusterA2Id = generateUuidV7();
  const adminBId = generateUuidV7();

  const adminAEmail = `b2-admin-a-${suffix}@test.local`;
  const handlerAEmail = `b2-handler-a-${suffix}@test.local`;
  const adjusterA1Email = `b2-adj1-a-${suffix}@test.local`;
  const adjusterA2Email = `b2-adj2-a-${suffix}@test.local`;
  const adminBEmail = `b2-admin-b-${suffix}@test.local`;

  const policyAHomeId = generateUuidV7();
  const policyALandlordId = generateUuidV7();
  const secretDob = '1979-08-23';

  let adminAToken = '';
  let handlerAToken = '';
  let adjusterA1Token = '';
  let adjusterA2Token = '';
  let adminBToken = '';

  let orgARule1Id = '';
  let orgBRuleId = '';

  let claimReportedHighWaterId = '';
  let claimReportedNoDateTheftId = '';
  let claimInAssessmentAllAdjId = '';
  let claimInAssessmentAllAdminsId = '';
  let claimOrgBId = '';

  beforeAll(async () => {
    const pool = getDbPool();
    const now = new Date();
    const passwordHash = await hashPassword(password);

    await pool.execute(
      `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
       VALUES (?, ?, ?, 'Europe/London', 'GBP', 5, ?, ?),
              (?, ?, ?, 'America/New_York', 'USD', 5, ?, ?)`,
      [
        orgAId,
        `Batch2 Org A ${suffix}`,
        `batch2-org-a-${suffix}`,
        now,
        now,
        orgBId,
        `Batch2 Org B ${suffix}`,
        `batch2-org-b-${suffix}`,
        now,
        now,
      ],
    );

    await pool.execute(
      `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Alice Admin', 'ADMIN', 'Europe/London', 1, ?, ?),
              (?, ?, ?, ?, 'Henry Handler', 'HANDLER', 'Europe/London', 1, ?, ?),
              (?, ?, ?, ?, 'Ava Adjuster', 'ADJUSTER', 'Europe/London', 1, ?, ?),
              (?, ?, ?, ?, 'Ben Adjuster', 'ADJUSTER', 'Europe/London', 1, ?, ?),
              (?, ?, ?, ?, 'Bob OrgB Admin', 'ADMIN', 'America/New_York', 1, ?, ?)`,
      [
        adminAId,
        orgAId,
        adminAEmail,
        passwordHash,
        now,
        now,
        handlerAId,
        orgAId,
        handlerAEmail,
        passwordHash,
        now,
        now,
        adjusterA1Id,
        orgAId,
        adjusterA1Email,
        passwordHash,
        now,
        now,
        adjusterA2Id,
        orgAId,
        adjusterA2Email,
        passwordHash,
        now,
        now,
        adminBId,
        orgBId,
        adminBEmail,
        passwordHash,
        now,
        now,
      ],
    );

    await pool.execute(
      `INSERT INTO policies (id, organisation_id, policy_number, policyholder_name, policyholder_dob, cover_type, excess_amount, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Helen Marsh', ?, 'HOME', 250.00, ?, ?, ?),
              (?, ?, ?, 'Priya Nair', ?, 'LANDLORD', 500.00, ?, ?, ?)`,
      [
        policyAHomeId,
        orgAId,
        `HH-B2-${suffix}`,
        secretDob,
        adminAId,
        now,
        now,
        policyALandlordId,
        orgAId,
        `LL-B2-${suffix}`,
        secretDob,
        adminAId,
        now,
        now,
      ],
    );

    adminAToken = await login(adminAEmail, password);
    handlerAToken = await login(handlerAEmail, password);
    adjusterA1Token = await login(adjusterA1Email, password);
    adjusterA2Token = await login(adjusterA2Email, password);
    adminBToken = await login(adminBEmail, password);

    // Org A Rule #1: amount_claimed > 3000 -> ALL_ADMINS (1 approval)
    const r1Res = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Rule 1 High Value Admin',
        isActive: true,
        combinator: 'AND',
        conditions: [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: '3000.00' }],
        outcomeType: 'REQUIRE_APPROVAL',
        requiredApprovals: 1,
        approverGroupType: 'ALL_ADMINS',
        priorityLevel: 'HIGH',
      }),
    });
    expect(r1Res.status).toBe(201);
    orgARule1Id = ((await r1Res.json()) as { rule: { id: string } }).rule.id;

    // Org B rule (for cross-org 404 test)
    const rbRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminBToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Org B Rule',
        isActive: true,
        combinator: 'AND',
        conditions: [{ field: 'type_of_loss', operator: 'EQUALS', value: 'FIRE' }],
        outcomeType: 'REQUIRE_APPROVAL',
        requiredApprovals: 1,
        approverGroupType: 'ALL_ADJUSTERS',
        priorityLevel: 'NORMAL',
      }),
    });
    expect(rbRes.status).toBe(201);
    orgBRuleId = ((await rbRes.json()) as { rule: { id: string } }).rule.id;

    // Claim 1 (Org A, REPORTED): HOME, WATER_DAMAGE, £4,500 (matches Rule #1 AND WATER_DAMAGE)
    const c1 = await createClaimViaUpload(handlerAToken, 'sample-1.pdf', {
      policyId: policyAHomeId,
      typeOfLoss: 'WATER_DAMAGE',
      amountClaimed: '4500.00',
      incidentDate: '2026-12-01',
    });
    claimReportedHighWaterId = c1.id;

    // Claim 2 (Org A, REPORTED): LANDLORD, THEFT, £1,200, incidentDate = null
    const c2 = await createClaimViaUpload(handlerAToken, 'sample-2.pdf', {
      policyId: policyALandlordId,
      typeOfLoss: 'THEFT',
      amountClaimed: '1200.00',
      incidentDate: null,
    });
    claimReportedNoDateTheftId = c2.id;

    // Claim 3 (Org A, IN_ASSESSMENT via default fallback ALL_ADJUSTERS): HOME, WATER_DAMAGE, £1,500
    const c3 = await createClaimViaUpload(handlerAToken, 'sample-1.pdf', {
      policyId: policyAHomeId,
      typeOfLoss: 'WATER_DAMAGE',
      amountClaimed: '1500.00',
      incidentDate: '2026-12-05',
    });
    const ack3 = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${c3.id}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: c3.version }),
    });
    expect(ack3.status).toBe(200);
    claimInAssessmentAllAdjId = c3.id;

    // Claim 4 (Org A, IN_ASSESSMENT via Rule #1 -> ALL_ADMINS): LANDLORD, WATER_DAMAGE, £5,000
    const c4 = await createClaimViaUpload(handlerAToken, 'sample-3.pdf', {
      policyId: policyALandlordId,
      typeOfLoss: 'WATER_DAMAGE',
      amountClaimed: '5000.00',
      incidentDate: '2026-12-02',
    });
    const ack4 = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${c4.id}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: c4.version }),
    });
    expect(ack4.status).toBe(200);
    claimInAssessmentAllAdminsId = c4.id;

    // Org B claim (for cross-org 404 tests)
    const cB = await createClaimViaUpload(adminBToken, 'sample-1.pdf');
    claimOrgBId = cB.id;
  }, 45_000);

  afterAll(async () => {
    const pool = getDbPool();
    const orgIds = [orgAId, orgBId];
    const [s3Rows] = await pool.execute<S3KeyRow[]>(
      `SELECT source_pdf_s3_key FROM claims WHERE organisation_id IN (?, ?)`,
      orgIds,
    );
    for (const row of s3Rows) {
      await deleteObjectQuietly(row.source_pdf_s3_key);
    }

    await pool.execute(`DELETE FROM claim_comment_mentions WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM claim_comments WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM claim_decider_history WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM claim_approvals WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM claim_approver_assignments WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM payments WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM audit_logs WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM claims WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM approval_rules WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM policies WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM users WHERE organisation_id IN (?, ?)`, orgIds);
    await pool.execute(`DELETE FROM organisations WHERE id IN (?, ?)`, orgIds);

    await closeRealtimeEmitter();
    await closeQueues();
    await closeRedisClient();
    await closeS3Client();
    await closeDbPool();
  });

  // =========================================================================
  // DEF-1: Live Dry-Run Preview of Draft Approval Rules
  // =========================================================================

  it('DEF-1: previews draft rule matches vs first-match-wins shadowing on OPEN & ALL scopes (read-only, DOB-free)', async () => {
    const pool = getDbPool();
    const [[auditBefore]] = await pool.execute<CountRow[]>(
      `SELECT COUNT(*) AS cnt FROM audit_logs WHERE organisation_id = ?`,
      [orgAId],
    );

    // 1. New draft rule (appended at priority #2, after Rule #1 amount > 3000): type_of_loss = WATER_DAMAGE
    // In ALL scope (4 claims):
    //   - c1 (4500, WATER_DAMAGE, REPORTED) -> matches draft, SHADOWED by Rule #1
    //   - c2 (1200, THEFT, REPORTED) -> no match
    //   - c3 (1500, WATER_DAMAGE, IN_ASSESSMENT) -> matches draft, EFFECTIVE WIN
    //   - c4 (5000, WATER_DAMAGE, IN_ASSESSMENT) -> matches draft, SHADOWED by Rule #1
    const allRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        combinator: 'AND',
        conditions: [{ field: 'type_of_loss', operator: 'EQUALS', value: 'WATER_DAMAGE' }],
        outcomeType: 'REQUIRE_APPROVAL',
        statusScope: 'ALL',
        sampleLimit: 10,
      }),
    });
    expect(allRes.status).toBe(200);
    const allRawText = await allRes.text();
    // Strictly omit policyholder DOB everywhere in preview response
    expect(allRawText).not.toContain(secretDob);
    expect(allRawText).not.toContain('policyholderDob');

    const { preview: allPreview } = JSON.parse(allRawText) as {
      preview: ApprovalRulePreviewResponseDto;
    };
    expect(allPreview.statusScope).toBe('ALL');
    expect(allPreview.totalInScope).toBe(4);
    expect(allPreview.scannedCount).toBe(4);
    expect(allPreview.isTruncated).toBe(false);
    expect(allPreview.draftPriorityOrder).toBe(2);
    expect(allPreview.higherPriorityActiveRulesCount).toBe(1);
    expect(allPreview.matchedCount).toBe(3);
    expect(allPreview.effectiveWinCount).toBe(1);
    expect(allPreview.shadowedCount).toBe(2);
    expect(allPreview.shadowedByRules).toEqual([
      {
        ruleId: orgARule1Id,
        ruleName: 'Rule 1 High Value Admin',
        priorityOrder: 1,
        count: 2,
      },
    ]);
    // Effective wins are prioritized first in sampleClaims
    expect(allPreview.sampleClaims[0]?.id).toBe(claimInAssessmentAllAdjId);
    expect(allPreview.sampleClaims[0]?.wouldWin).toBe(true);

    // 2. Editing Rule #1 in-place (editingRuleId = orgARule1Id) -> must NOT shadow itself!
    const editRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        combinator: 'AND',
        conditions: [{ field: 'type_of_loss', operator: 'EQUALS', value: 'WATER_DAMAGE' }],
        editingRuleId: orgARule1Id,
        statusScope: 'ALL',
      }),
    });
    expect(editRes.status).toBe(200);
    const { preview: editPreview } = (await editRes.json()) as {
      preview: ApprovalRulePreviewResponseDto;
    };
    expect(editPreview.draftPriorityOrder).toBe(1);
    expect(editPreview.higherPriorityActiveRulesCount).toBe(0);
    expect(editPreview.matchedCount).toBe(3);
    expect(editPreview.effectiveWinCount).toBe(3);
    expect(editPreview.shadowedCount).toBe(0);

    // 3. OPEN scope + days_from_incident_to_receipt: c2 has incident_date = null -> evaluates false (E5)
    const openRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        combinator: 'AND',
        conditions: [{ field: 'days_from_incident_to_receipt', operator: 'GREATER_THAN', value: 0 }],
        priorityOrder: 1,
        statusScope: 'OPEN',
      }),
    });
    expect(openRes.status).toBe(200);
    const { preview: openPreview } = (await openRes.json()) as {
      preview: ApprovalRulePreviewResponseDto;
    };
    expect(openPreview.totalInScope).toBe(2);
    expect(openPreview.matchedCount).toBe(1);
    expect(openPreview.sampleClaims.map((c) => c.id)).toEqual([claimReportedHighWaterId]);

    // 4. Verify strictly read-only: zero audit logs written
    const [[auditAfter]] = await pool.execute<CountRow[]>(
      `SELECT COUNT(*) AS cnt FROM audit_logs WHERE organisation_id = ?`,
      [orgAId],
    );
    expect(Number(auditAfter?.cnt)).toBe(Number(auditBefore?.cnt));
  });

  it('DEF-1: enforces ADMIN-only RBAC (403 for Handler/Adjuster) and cross-org 404 on editingRuleId', async () => {
    const payload = {
      combinator: 'AND',
      conditions: [{ field: 'type_of_loss', operator: 'EQUALS', value: 'FIRE' }],
    };

    const handlerRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(handlerRes.status).toBe(403);

    const adjusterRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adjusterA1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(adjusterRes.status).toBe(403);

    const crossOrgRes = await fetch(`${NGINX_BASE_URL}/api/v1/approval-rules/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, editingRuleId: orgBRuleId }),
    });
    expect(crossOrgRes.status).toBe(404);
  });

  // =========================================================================
  // DEF-5: Claim Comments with @mentions, Visibility Guard, Mailpit & Live WS
  // =========================================================================

  it('DEF-5: enforces claim-scoped mentionable-users, keeps /users ADMIN-only, and blocks Adjusters on hidden claims', async () => {
    // /api/v1/users must remain ADMIN-only
    const handlerUsersRes = await fetch(`${NGINX_BASE_URL}/api/v1/users`, {
      headers: { Authorization: `Bearer ${handlerAToken}` },
    });
    expect(handlerUsersRes.status).toBe(403);

    const adjUsersRes = await fetch(`${NGINX_BASE_URL}/api/v1/users`, {
      headers: { Authorization: `Bearer ${adjusterA1Token}` },
    });
    expect(adjUsersRes.status).toBe(403);

    // Handler fetching mentionable users on REPORTED claim: Admin & Handler canViewClaim=true, Adjusters canViewClaim=false
    const repMentRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims/${claimReportedHighWaterId}/mentionable-users`,
      { headers: { Authorization: `Bearer ${handlerAToken}` } },
    );
    expect(repMentRes.status).toBe(200);
    const { data: repUsers } = (await repMentRes.json()) as { data: MentionableUserDto[] };
    expect(repUsers.some((u) => u.id === adminBId)).toBe(false); // zero cross-org leakage
    expect(repUsers.find((u) => u.id === adminAId)?.canViewClaim).toBe(true);
    expect(repUsers.find((u) => u.id === handlerAId)?.canViewClaim).toBe(true);
    expect(repUsers.find((u) => u.id === adjusterA1Id)?.canViewClaim).toBe(false);

    // Adjuster CANNOT access mentionable-users, GET comments, or POST comments on REPORTED or ALL_ADMINS or cross-org claims -> 404
    for (const hiddenClaimId of [claimReportedHighWaterId, claimInAssessmentAllAdminsId, claimOrgBId]) {
      const mRes = await fetch(
        `${NGINX_BASE_URL}/api/v1/claims/${hiddenClaimId}/mentionable-users`,
        { headers: { Authorization: `Bearer ${adjusterA1Token}` } },
      );
      expect(mRes.status).toBe(404);

      const gRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${hiddenClaimId}/comments`, {
        headers: { Authorization: `Bearer ${adjusterA1Token}` },
      });
      expect(gRes.status).toBe(404);

      const pRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${hiddenClaimId}/comments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjusterA1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Unauthorized probe comment' }),
      });
      expect(pRes.status).toBe(404);
    }

    // Cross-org Handler -> 404 on Org B claim
    const crossCommentRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimOrgBId}/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Cross org attempt' }),
    });
    expect(crossCommentRes.status).toBe(404);
  });

  it('DEF-5: posts comment with @mentions, blocks non-visible Adjuster email leakage, sends DOB-free Mailpit email, audits without bumping claim version', async () => {
    // Capture claim version before comment
    const beforeClaimRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims/${claimReportedHighWaterId}`,
      { headers: { Authorization: `Bearer ${handlerAToken}` } },
    );
    expect(beforeClaimRes.status).toBe(200);
    const beforeClaim = ((await beforeClaimRes.json()) as { claim: ClaimDetailDto }).claim;

    // Cross-org mentionedUserIds must fail with uniform 400 INVALID_MENTIONED_USER
    const badMentionRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims/${claimReportedHighWaterId}/comments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: 'Mentioning cross-org user',
          mentionedUserIds: [adminBId],
        }),
      },
    );
    expect(badMentionRes.status).toBe(400);

    // Handler posts NOTE on REPORTED claim mentioning:
    //  - Alice Admin (visible -> stored & emailed)
    //  - Henry Handler (self -> stored, NOT emailed)
    //  - Ava Adjuster (cannot view REPORTED claim -> excluded from mentions & NOT emailed!)
    const uniqueMarker = `B2-NOTE-${suffix}`;
    const postRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims/${claimReportedHighWaterId}/comments`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: `${uniqueMarker} Hey @Alice Admin and @Henry Handler and @${adjusterA1Email}, please check coverage.`,
          mentionedUserIds: [adminAId, adjusterA1Id],
        }),
      },
    );
    expect(postRes.status).toBe(201);
    const { comment, excludedMentions } = (await postRes.json()) as {
      comment: ClaimCommentDto;
      excludedMentions: ExcludedMentionDto[];
    };

    expect(comment.commentType).toBe('NOTE');
    expect(comment.mentions.map((m) => m.userId)).toEqual(
      expect.arrayContaining([adminAId, handlerAId]),
    );
    expect(comment.mentions.some((m) => m.userId === adjusterA1Id)).toBe(false);
    expect(excludedMentions).toEqual([
      expect.objectContaining({
        userId: adjusterA1Id,
        reason: 'NO_CLAIM_VISIBILITY',
      }),
    ]);

    // Verify claim version did NOT bump and GET /claims/:id embeds the comment + mentions
    const afterClaimRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims/${claimReportedHighWaterId}`,
      { headers: { Authorization: `Bearer ${handlerAToken}` } },
    );
    expect(afterClaimRes.status).toBe(200);
    const afterClaim = ((await afterClaimRes.json()) as { claim: ClaimDetailDto }).claim;
    expect(afterClaim.version).toBe(beforeClaim.version);
    const foundComment = afterClaim.comments.find((c) => c.id === comment.id);
    expect(foundComment).toBeDefined();
    expect(foundComment?.mentions.map((m) => m.userId)).toEqual(
      expect.arrayContaining([adminAId, handlerAId]),
    );

    // Verify Mailpit email delivered ONLY to Alice Admin (not Henry self, not Ava restricted Adjuster) and strictly DOB-free
    const mail = await waitForMailpitMessage(
      (m) =>
        m.Subject.includes(beforeClaim.claimReference) &&
        m.Subject.includes('You were mentioned'),
    );
    const recipients = mail.To.map((a) => a.Address.toLowerCase());
    expect(recipients).toEqual([adminAEmail.toLowerCase()]);
    expect(recipients).not.toContain(handlerAEmail.toLowerCase());
    expect(recipients).not.toContain(adjusterA1Email.toLowerCase());
    expect(mail.Text).toContain(uniqueMarker);
    expect(mail.Text).not.toContain(secretDob);
    expect(mail.Headers['X-Heron-Notification-Type']).toContain('CLAIM_COMMENT_MENTION');

    // Verify DOB-free CLAIM_COMMENT_ADDED audit log
    const pool = getDbPool();
    const [auditRows] = await pool.execute<AuditRow[]>(
      `SELECT action, changes_json
       FROM audit_logs
       WHERE organisation_id = ? AND entity_type = 'CLAIM' AND entity_id = ? AND action = 'CLAIM_COMMENT_ADDED'
       ORDER BY created_at DESC LIMIT 1`,
      [orgAId, claimReportedHighWaterId],
    );
    expect(auditRows.length).toBe(1);
    const auditJson = JSON.stringify(auditRows[0]?.changes_json);
    expect(auditJson).toContain(comment.id);
    expect(auditJson).not.toContain(secretDob);
  });

  it('DEF-5: allows visible Adjuster to comment with @Full Name mention and delivers live Socket.IO COMMENT_ADDED across api-1 <-> api-2', async () => {
    // Connect Handler socket to api-1 and join the IN_ASSESSMENT claim room
    const handlerSocket = await connectSocket(API_1_URL, handlerAToken);
    try {
      await new Promise<void>((resolve, reject) => {
        handlerSocket.emit(
          'claim:join',
          { claimId: claimInAssessmentAllAdjId },
          (ack?: { ok?: boolean }) => {
            if (ack?.ok) resolve();
            else reject(new Error('Handler failed to join claim room'));
          },
        );
      });

      const receivedEventPromise = new Promise<ClaimEventPayload>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for COMMENT_ADDED event')), 8_000);
        handlerSocket.on('claim:updated', (payload: ClaimEventPayload) => {
          if (payload.claimId === claimInAssessmentAllAdjId && payload.eventKind === 'COMMENT_ADDED') {
            clearTimeout(timer);
            resolve(payload);
          }
        });
      });

      // Adjuster posts comment directly to api-2 using @Full Name text mention (no explicit mentionedUserIds)
      const adjMarker = `ADJ-WS-${suffix}`;
      const postRes = await fetch(`${API_2_URL}/api/v1/claims/${claimInAssessmentAllAdjId}/comments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adjusterA1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: `${adjMarker} Hi @Henry Handler and @Ben Adjuster, ready for settlement check.`,
        }),
      });
      expect(postRes.status).toBe(201);
      const { comment, excludedMentions } = (await postRes.json()) as {
        comment: ClaimCommentDto;
        excludedMentions: ExcludedMentionDto[];
      };
      expect(excludedMentions).toEqual([]);
      expect(comment.mentions.map((m) => m.userId)).toEqual(
        expect.arrayContaining([handlerAId, adjusterA2Id]),
      );

      // Verify live Socket.IO event crossed api-2 -> Redis -> api-1 -> Handler client, strictly DOB-free
      const wsEvent = await receivedEventPromise;
      expect(wsEvent.eventKind).toBe('COMMENT_ADDED');
      expect(JSON.stringify(wsEvent)).not.toContain(secretDob);
      expect(JSON.stringify(wsEvent)).not.toContain('policyholderDob');

      // Verify Mailpit email delivered to both Handler and Adjuster 2 (both have visibility!)
      const mail = await waitForMailpitMessage(
        (m) =>
          m.Subject.includes('You were mentioned') &&
          m.To.some((a) => a.Address.toLowerCase() === handlerAEmail.toLowerCase()) &&
          m.To.some((a) => a.Address.toLowerCase() === adjusterA2Email.toLowerCase()),
      );
      expect(mail.Text).toContain(adjMarker);
      expect(mail.Text).not.toContain(secretDob);
    } finally {
      handlerSocket.disconnect();
    }
  });
});
