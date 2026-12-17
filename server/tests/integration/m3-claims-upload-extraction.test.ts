import fs from 'node:fs';
import path from 'node:path';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/api/auth/password.js';
import { getEnv } from '../../src/config/env.js';
import type { ClaimDetailDto, ClaimSummaryDto } from '../../src/domain/claimDto.js';
import { DOB_MASKED_PLACEHOLDER } from '../../src/domain/policyDto.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeQueues } from '../../src/infra/queues.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client, deleteObjectQuietly, getS3Client } from '../../src/infra/s3.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';

interface S3KeyRow extends RowDataPacket {
  source_pdf_s3_key: string;
}

interface CountRow extends RowDataPacket {
  cnt: number;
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

function buildScannedEmptyPdf(): Buffer {
  const chunks: Buffer[] = [];
  const offsets: number[] = [0];
  let offset = 0;
  const push = (str: string) => {
    const b = Buffer.from(str, 'latin1');
    chunks.push(b);
    offset += b.byteLength;
  };
  push('%PDF-1.4\n');
  const addObj = (id: number, body: string) => {
    offsets[id] = offset;
    push(`${id} 0 obj\n${body}\nendobj\n`);
  };
  addObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  addObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  addObj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>');
  const stream = 'q 0 0 612 792 re f Q';
  addObj(4, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);

  const xrefOffset = offset;
  push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    push(`${String(offsets[i]!).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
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

async function uploadClaimThroughNginx(
  token: string,
  buffer: Buffer,
  filename: string,
  mimeType = 'application/pdf',
): Promise<Response> {
  const form = new FormData();
  const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
  form.append('file', blob, filename);
  return fetch(`${NGINX_BASE_URL}/api/v1/claims`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
}

async function waitForExtractionTerminalState(
  token: string,
  claimId: string,
  timeoutMs = 15000,
): Promise<ClaimDetailDto> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const res = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { claim: ClaimDetailDto };
    if (body.claim.extractionStatus === 'COMPLETED' || body.claim.extractionStatus === 'FAILED') {
      return body.claim;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for extraction to complete for claim ${claimId}`);
}

describe('M3.1 + M3.2 Integration — Multipart S3 Upload, Live BullMQ pdfjs-dist Worker, Review & Security', () => {
  const runSuffix = generateUuidV7().slice(-8);
  const password = 'TestPassword123!';

  const org1Id = generateUuidV7();
  const org2Id = generateUuidV7();

  const org1AdminId = generateUuidV7();
  const org1HandlerId = generateUuidV7();
  const org1AdjusterId = generateUuidV7();
  const org2AdminId = generateUuidV7();

  const org1Policy1Id = generateUuidV7();
  const org2Policy1Id = generateUuidV7();

  const org1AdminEmail = `m3-admin1-${runSuffix}@example.test`;
  const org1HandlerEmail = `m3-handler1-${runSuffix}@example.test`;
  const org1AdjusterEmail = `m3-adjuster1-${runSuffix}@example.test`;
  const org2AdminEmail = `m3-admin2-${runSuffix}@example.test`;

  let org1AdminToken = '';
  let org1HandlerToken = '';
  let org1AdjusterToken = '';
  let org2AdminToken = '';

  const createdClaimIds: string[] = [];
  const createdS3Keys: string[] = [];

  beforeAll(async () => {
    const pool = getDbPool();
    const passwordHash = await hashPassword(password);
    const now = new Date();

    await pool.execute(
      `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
       VALUES
         (?, 'M3 Test Org One', ?, 'Europe/London', 'GBP', 5, ?, ?),
         (?, 'M3 Test Org Two', ?, 'America/New_York', 'USD', 3, ?, ?)`,
      [org1Id, `m3-org1-${runSuffix}`, now, now, org2Id, `m3-org2-${runSuffix}`, now, now],
    );

    await pool.execute(
      `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
       VALUES
         (?, ?, ?, ?, 'M3 Org1 Admin', 'ADMIN', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'M3 Org1 Handler', 'HANDLER', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'M3 Org1 Adjuster', 'ADJUSTER', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'M3 Org2 Admin', 'ADMIN', 'America/New_York', 1, ?, ?)`,
      [
        org1AdminId, org1Id, org1AdminEmail, passwordHash, now, now,
        org1HandlerId, org1Id, org1HandlerEmail, passwordHash, now, now,
        org1AdjusterId, org1Id, org1AdjusterEmail, passwordHash, now, now,
        org2AdminId, org2Id, org2AdminEmail, passwordHash, now, now,
      ],
    );

    await pool.execute(
      `INSERT INTO policies (id, organisation_id, policy_number, policyholder_name, policyholder_dob, cover_type, excess_amount, created_by_user_id, created_at, updated_at)
       VALUES
         (?, ?, 'HH-3318402', 'Helen Marsh', '1978-06-14', 'HOME', '250.00', ?, ?, ?),
         (?, ?, 'HH-9012345', 'Eleanor Vance', '1974-09-28', 'HOME', '300.00', ?, ?, ?)`,
      [org1Policy1Id, org1Id, org1AdminId, now, now, org2Policy1Id, org2Id, org2AdminId, now, now],
    );

    org1AdminToken = await loginThroughNginx(org1AdminEmail, password);
    org1HandlerToken = await loginThroughNginx(org1HandlerEmail, password);
    org1AdjusterToken = await loginThroughNginx(org1AdjusterEmail, password);
    org2AdminToken = await loginThroughNginx(org2AdminEmail, password);
  });

  afterAll(async () => {
    const pool = getDbPool();
    for (const s3Key of createdS3Keys) {
      await deleteObjectQuietly(s3Key);
    }
    await pool.execute(`DELETE FROM claim_decider_history WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claim_approver_assignments WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM audit_logs WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM claims WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM policies WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM users WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM organisations WHERE id IN (?, ?)`, [org1Id, org2Id]);

    await Promise.allSettled([closeQueues(), closeDbPool(), closeRedisClient()]);
    closeS3Client();
  });

  it('rejects non-PDF MIME, bad %PDF- magic bytes, >10MB uploads, and ADJUSTER uploads without persisting claims', async () => {
    const pool = getDbPool();
    const sample1 = resolveSamplePdf('sample-1.pdf');

    // ADJUSTER forbidden -> 403
    const adjusterRes = await uploadClaimThroughNginx(org1AdjusterToken, sample1, 'sample-1.pdf');
    expect(adjusterRes.status).toBe(403);

    // Non-PDF MIME -> 400
    const badMimeRes = await uploadClaimThroughNginx(
      org1HandlerToken,
      Buffer.from('plain text file'),
      'notes.txt',
      'text/plain',
    );
    expect(badMimeRes.status).toBe(400);

    // Spoofed application/pdf MIME without %PDF- magic bytes -> 400
    const spoofedRes = await uploadClaimThroughNginx(
      org1HandlerToken,
      Buffer.from('NOT_A_PDF_HEADER_CONTENT'),
      'fake.pdf',
      'application/pdf',
    );
    expect(spoofedRes.status).toBe(400);

    // > 10 MB upload -> 413
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 256, 0x41);
    Buffer.from('%PDF-1.4\n').copy(oversized, 0);
    const largeRes = await uploadClaimThroughNginx(org1HandlerToken, oversized, 'huge.pdf');
    expect(largeRes.status).toBe(413);

    const [rows] = await pool.execute<CountRow[]>(
      `SELECT COUNT(*) AS cnt FROM claims WHERE organisation_id = ?`,
      [org1Id],
    );
    expect(Number(rows[0]?.cnt ?? 0)).toBe(0);
  });

  it('uploads sample-1/2/3.pdf to SeaweedFS S3, streams exact PDF bytes, and extracts fields via live BullMQ worker', async () => {
    const env = getEnv();
    const s3 = getS3Client();
    const pool = getDbPool();

    const sample1 = resolveSamplePdf('sample-1.pdf');
    const sample2 = resolveSamplePdf('sample-2.pdf');
    const sample3 = resolveSamplePdf('sample-3.pdf');

    const up1 = await uploadClaimThroughNginx(org1HandlerToken, sample1, 'sample-1.pdf');
    expect(up1.status).toBe(201);
    const body1 = (await up1.json()) as { claim: ClaimSummaryDto };
    expect(body1.claim.status).toBe('REPORTED');
    expect(body1.claim.claimReference).toMatch(/^CLM-\d{8}-[A-Z0-9]{6}$/);
    createdClaimIds.push(body1.claim.id);

    const up2 = await uploadClaimThroughNginx(org1HandlerToken, sample2, 'sample-2.pdf');
    expect(up2.status).toBe(201);
    const body2 = (await up2.json()) as { claim: ClaimSummaryDto };
    createdClaimIds.push(body2.claim.id);

    const up3 = await uploadClaimThroughNginx(org1HandlerToken, sample3, 'sample-3.pdf');
    expect(up3.status).toBe(201);
    const body3 = (await up3.json()) as { claim: ClaimSummaryDto };
    createdClaimIds.push(body3.claim.id);

    // Verify S3 object exists in SeaweedFS bucket & GET /document streams exact bytes
    const [keyRows] = await pool.execute<S3KeyRow[]>(
      `SELECT source_pdf_s3_key FROM claims WHERE id IN (?, ?, ?)`,
      [body1.claim.id, body2.claim.id, body3.claim.id],
    );
    for (const r of keyRows) {
      createdS3Keys.push(r.source_pdf_s3_key);
      const head = await s3.send(
        new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: r.source_pdf_s3_key }),
      );
      expect(head.ContentLength).toBeGreaterThan(500);
    }

    const docRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${body1.claim.id}/document`, {
      headers: { Authorization: `Bearer ${org1HandlerToken}` },
    });
    expect(docRes.status).toBe(200);
    expect(docRes.headers.get('content-type')).toContain('application/pdf');
    const streamedBytes = Buffer.from(await docRes.arrayBuffer());
    expect(streamedBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(streamedBytes.equals(sample1)).toBe(true);

    // Wait for live worker container to complete extraction on all 3 samples
    const [detail1, detail2, detail3] = await Promise.all([
      waitForExtractionTerminalState(org1HandlerToken, body1.claim.id),
      waitForExtractionTerminalState(org1HandlerToken, body2.claim.id),
      waitForExtractionTerminalState(org1HandlerToken, body3.claim.id),
    ]);

    expect(detail1).toMatchObject({
      extractionStatus: 'COMPLETED',
      policyNumberValue: 'HH-3318402',
      policyholderNameValue: 'Helen Marsh',
      incidentDate: '2026-11-22',
      typeOfLoss: 'WATER_DAMAGE',
      amountClaimed: '2145.00',
    });
    expect(detail1.extractedFields?.amountClaimed.confidence).toBe(0.95);
    expect(detail1.history.some((h) => h.action === 'CLAIM_EXTRACTION_COMPLETED')).toBe(true);

    expect(detail2).toMatchObject({
      extractionStatus: 'COMPLETED',
      policyNumberValue: 'CT-4471209',
      policyholderNameValue: 'Tom Whitaker',
      incidentDate: '2026-11-26',
      typeOfLoss: 'THEFT',
      amountClaimed: '1320.00',
    });
    expect(detail2.extractedFields?.typeOfLoss.source).toBe('INFERRED');
    expect(detail2.extractedFields?.typeOfLoss.confidence).toBeGreaterThanOrEqual(0.55);
    expect(detail2.extractedFields?.typeOfLoss.confidence).toBeLessThanOrEqual(0.85);
    expect(detail2.extractedFields?.amountClaimed.confidence).toBe(0.85);

    expect(detail3).toMatchObject({
      extractionStatus: 'COMPLETED',
      policyNumberValue: 'LL-5590034',
      policyholderNameValue: 'Priya Nair',
      incidentDate: '2026-11-29',
      typeOfLoss: 'ACCIDENTAL_DAMAGE',
      amountClaimed: '785.40',
    });
  }, 25000);

  it('handles scanned/empty-text PDFs (NO_EMBEDDED_TEXT) and corrupted PDFs (FAILED) without crashing worker', async () => {
    const pool = getDbPool();
    const scannedPdf = buildScannedEmptyPdf();

    const scanUpload = await uploadClaimThroughNginx(org1HandlerToken, scannedPdf, 'scanned.pdf');
    expect(scanUpload.status).toBe(201);
    const scanBody = (await scanUpload.json()) as { claim: ClaimSummaryDto };
    createdClaimIds.push(scanBody.claim.id);

    const corruptUpload = await uploadClaimThroughNginx(
      org1HandlerToken,
      Buffer.from('%PDF-1.4\ncorrupted-invalid-structure\n', 'utf8'),
      'corrupt.pdf',
    );
    expect(corruptUpload.status).toBe(201);
    const corruptBody = (await corruptUpload.json()) as { claim: ClaimSummaryDto };
    createdClaimIds.push(corruptBody.claim.id);

    const [keyRows] = await pool.execute<S3KeyRow[]>(
      `SELECT source_pdf_s3_key FROM claims WHERE id IN (?, ?)`,
      [scanBody.claim.id, corruptBody.claim.id],
    );
    for (const r of keyRows) {
      createdS3Keys.push(r.source_pdf_s3_key);
    }

    const scannedDetail = await waitForExtractionTerminalState(org1HandlerToken, scanBody.claim.id);
    expect(scannedDetail.extractionStatus).toBe('COMPLETED');
    expect(scannedDetail.extractedFields?.warnings).toContain('NO_EMBEDDED_TEXT');
    expect(scannedDetail.extractedFields?.policyNumber.confidence).toBe(0);
    expect(scannedDetail.extractedFields?.amountClaimed.confidence).toBe(0);

    const corruptDetail = await waitForExtractionTerminalState(org1HandlerToken, corruptBody.claim.id);
    expect(corruptDetail.extractionStatus).toBe('FAILED');
    expect(corruptDetail.extractionError).toBeTruthy();
  }, 25000);

  it('enforces PATCH optimistic locking (409), policy linking, Handler DOB redaction, cross-org 404, E2 lock & Adjuster visibility', async () => {
    const pool = getDbPool();
    const claimId = createdClaimIds[0]!;

    const initialRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${org1HandlerToken}` },
    });
    const initialBody = (await initialRes.json()) as { claim: ClaimDetailDto };
    const startVersion = initialBody.claim.version;

    // Cross-org policy link rejected with 404
    const crossPolicyRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${org1HandlerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expectedVersion: startVersion,
        policyId: org2Policy1Id,
      }),
    });
    expect(crossPolicyRes.status).toBe(404);

    // Valid PATCH by Handler linking Org 1 policy + editing amount
    const patchRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${org1HandlerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expectedVersion: startVersion,
        policyId: org1Policy1Id,
        amountClaimed: '2200.00',
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { claim: ClaimDetailDto };
    expect(patchBody.claim.version).toBe(startVersion + 1);
    expect(patchBody.claim.policyId).toBe(org1Policy1Id);
    expect(patchBody.claim.amountClaimed).toBe('2200.00');

    // E1: Handler NEVER receives raw DOB on nested policy or history
    expect(patchBody.claim.policy?.policyholderDob).toBeNull();
    expect(patchBody.claim.policy?.policyholderDobMasked).toBe(DOB_MASKED_PLACEHOLDER);
    expect(JSON.stringify(patchBody.claim)).not.toContain('1978-06-14');

    // Handler GET /api/v1/claims list also redacts nested policy DOB
    const listHandlerRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims?limit=50`, {
      headers: { Authorization: `Bearer ${org1HandlerToken}` },
    });
    expect(listHandlerRes.status).toBe(200);
    const listHandlerText = await listHandlerRes.text();
    expect(listHandlerText).not.toContain('1978-06-14');

    // Admin DOES see real DOB on nested policy
    const adminDetailRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${org1AdminToken}` },
    });
    expect(adminDetailRes.status).toBe(200);
    const adminDetailBody = (await adminDetailRes.json()) as { claim: ClaimDetailDto };
    expect(adminDetailBody.claim.policy?.policyholderDob).toBe('1978-06-14');

    // E9: Stale expectedVersion returns 409 VERSION_CONFLICT with currentClaim
    const staleRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${org1HandlerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expectedVersion: startVersion,
        amountClaimed: '9999.00',
      }),
    });
    expect(staleRes.status).toBe(409);
    const staleBody = (await staleRes.json()) as {
      error: { code: string };
      currentClaim?: ClaimDetailDto;
    };
    expect(staleBody.error.code).toBe('VERSION_CONFLICT');
    expect(staleBody.currentClaim?.version).toBe(startVersion + 1);
    expect(staleBody.currentClaim?.amountClaimed).toBe('2200.00');

    // Cross-org access to Org 1 claim (GET, PATCH, /document) returns 404
    const crossGet = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${org2AdminToken}` },
    });
    expect(crossGet.status).toBe(404);

    const crossDoc = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}/document`, {
      headers: { Authorization: `Bearer ${org2AdminToken}` },
    });
    expect(crossDoc.status).toBe(404);

    const crossPatch = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${org2AdminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expectedVersion: startVersion + 1,
        amountClaimed: '1.00',
      }),
    });
    expect(crossPatch.status).toBe(404);

    // Adjuster visibility: REPORTED claim is NOT visible to Adjuster (404 on detail & doc, absent from list)
    const adjReportedDetail = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${org1AdjusterToken}` },
    });
    expect(adjReportedDetail.status).toBe(404);

    const adjReportedDoc = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}/document`, {
      headers: { Authorization: `Bearer ${org1AdjusterToken}` },
    });
    expect(adjReportedDoc.status).toBe(404);

    const adjReportedList = await fetch(`${NGINX_BASE_URL}/api/v1/claims`, {
      headers: { Authorization: `Bearer ${org1AdjusterToken}` },
    });
    const adjReportedListBody = (await adjReportedList.json()) as { data: ClaimSummaryDto[] };
    expect(adjReportedListBody.data.some((c) => c.id === claimId)).toBe(false);

    // Move claim to IN_ASSESSMENT (ALL_ADJUSTERS, acknowledged by Handler) -> E2 locks PATCH, Adjuster CAN view + see DOB
    await pool.execute(
      `UPDATE claims
       SET status = 'IN_ASSESSMENT',
           acknowledged_at = ?,
           acknowledged_by_user_id = ?,
           approver_group_type = 'ALL_ADJUSTERS',
           assessment_cycle = 1
       WHERE id = ? AND organisation_id = ?`,
      [new Date(), org1HandlerId, claimId, org1Id],
    );

    // E2: PATCH rejected in IN_ASSESSMENT with 422 CLAIM_NOT_EDITABLE
    const lockedPatch = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${org1HandlerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expectedVersion: startVersion + 1,
        policyId: null,
      }),
    });
    expect(lockedPatch.status).toBe(422);

    // Adjuster CAN view IN_ASSESSMENT ALL_ADJUSTERS claim, see real DOB, and download PDF
    const adjAssessDetail = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${org1AdjusterToken}` },
    });
    expect(adjAssessDetail.status).toBe(200);
    const adjAssessBody = (await adjAssessDetail.json()) as { claim: ClaimDetailDto };
    expect(adjAssessBody.claim.policy?.policyholderDob).toBe('1978-06-14');

    const adjAssessDoc = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}/document`, {
      headers: { Authorization: `Bearer ${org1AdjusterToken}` },
    });
    expect(adjAssessDoc.status).toBe(200);

    // Self-acknowledged exclusion: if Adjuster is acknowledged_by_user_id -> 404
    await pool.execute(
      `UPDATE claims SET acknowledged_by_user_id = ? WHERE id = ? AND organisation_id = ?`,
      [org1AdjusterId, claimId, org1Id],
    );
    const adjSelfAck = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${org1AdjusterToken}` },
    });
    expect(adjSelfAck.status).toBe(404);

    // Already-decided via claim_decider_history restores Adjuster read visibility even when status = APPROVED
    await pool.execute(
      `UPDATE claims SET status = 'APPROVED', acknowledged_by_user_id = ? WHERE id = ? AND organisation_id = ?`,
      [org1HandlerId, claimId, org1Id],
    );
    await pool.execute(
      `INSERT INTO claim_decider_history (claim_id, organisation_id, user_id, last_decision, decided_at)
       VALUES (?, ?, ?, 'APPROVED', ?)`,
      [claimId, org1Id, org1AdjusterId, new Date()],
    );
    const adjDecided = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${org1AdjusterToken}` },
    });
    expect(adjDecided.status).toBe(200);
  });

  it('flags possible duplicate claims as a soft non-blocking warning while respecting tenant and Adjuster visibility', async () => {
    const pool = getDbPool();
    const s1 = resolveSamplePdf('sample-1.pdf');

    // Upload the exact same sample-1.pdf twice in Org 1 -> BOTH MUST succeed (soft warning, never hard-blocked)
    const upA = await uploadClaimThroughNginx(org1HandlerToken, s1, 'sample-1.pdf');
    expect(upA.status).toBe(201);
    const bodyA = (await upA.json()) as { claim: ClaimSummaryDto };
    createdClaimIds.push(bodyA.claim.id);

    const upB = await uploadClaimThroughNginx(org1HandlerToken, s1, 'sample-1.pdf');
    expect(upB.status).toBe(201);
    const bodyB = (await upB.json()) as { claim: ClaimSummaryDto };
    createdClaimIds.push(bodyB.claim.id);

    // Upload the same sample-1.pdf in Org 2 -> must never leak into Org 1's possibleDuplicates
    const upOrg2 = await uploadClaimThroughNginx(org2AdminToken, s1, 'sample-1.pdf');
    expect(upOrg2.status).toBe(201);
    const bodyOrg2 = (await upOrg2.json()) as { claim: ClaimSummaryDto };
    createdClaimIds.push(bodyOrg2.claim.id);

    const [keyRows] = await pool.execute<S3KeyRow[]>(
      `SELECT source_pdf_s3_key FROM claims WHERE id IN (?, ?, ?)`,
      [bodyA.claim.id, bodyB.claim.id, bodyOrg2.claim.id],
    );
    for (const r of keyRows) {
      createdS3Keys.push(r.source_pdf_s3_key);
    }

    const [detailA, detailB, detailOrg2] = await Promise.all([
      waitForExtractionTerminalState(org1HandlerToken, bodyA.claim.id),
      waitForExtractionTerminalState(org1HandlerToken, bodyB.claim.id),
      waitForExtractionTerminalState(org2AdminToken, bodyOrg2.claim.id),
    ]);

    expect(detailA.extractionStatus).toBe('COMPLETED');
    expect(detailB.extractionStatus).toBe('COMPLETED');
    expect(detailOrg2.extractionStatus).toBe('COMPLETED');

    // Handler sees sibling duplicate in Org 1 (never Org 2, never self)
    const dupIdsForB = detailB.possibleDuplicates.map((d) => d.id);
    expect(dupIdsForB).toContain(bodyA.claim.id);
    expect(dupIdsForB).not.toContain(bodyB.claim.id);
    expect(dupIdsForB).not.toContain(bodyOrg2.claim.id);
    const matchA = detailB.possibleDuplicates.find((d) => d.id === bodyA.claim.id)!;
    expect(matchA.matchReason).toBe('POLICY_INCIDENT_AMOUNT');
    expect(matchA.claimReference).toBe(bodyA.claim.claimReference);

    // Org 2's single upload has zero Org 1 duplicates
    expect(detailOrg2.possibleDuplicates.map((d) => d.id)).not.toContain(bodyA.claim.id);
    expect(detailOrg2.possibleDuplicates.map((d) => d.id)).not.toContain(bodyB.claim.id);

    // Adjuster visibility: promote claim B to IN_ASSESSMENT while claim A remains REPORTED -> Adjuster must NOT see hidden REPORTED claim A in possibleDuplicates
    await pool.execute(
      `UPDATE claims
       SET status = 'IN_ASSESSMENT',
           acknowledged_at = ?,
           acknowledged_by_user_id = ?,
           approver_group_type = 'ALL_ADJUSTERS',
           required_approvals_count = 1,
           assessment_cycle = 1
       WHERE id = ? AND organisation_id = ?`,
      [new Date(), org1HandlerId, bodyB.claim.id, org1Id],
    );
    const adjRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${bodyB.claim.id}`, {
      headers: { Authorization: `Bearer ${org1AdjusterToken}` },
    });
    expect(adjRes.status).toBe(200);
    const adjBody = (await adjRes.json()) as { claim: ClaimDetailDto };
    expect(adjBody.claim.possibleDuplicates.map((d) => d.id)).not.toContain(bodyA.claim.id);
  }, 25000);
});
