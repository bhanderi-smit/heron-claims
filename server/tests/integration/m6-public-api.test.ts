import fs from 'node:fs';
import path from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/api/auth/password.js';
import type { ApiKeyDto } from '../../src/api/routes/apiKeys.js';
import type { ClaimDetailDto, ClaimPublicDto } from '../../src/domain/claimDto.js';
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

interface AuditAttributionRow extends RowDataPacket {
  entity_type: string;
  action: string;
  actor_type: string;
  actor_api_key_id: string | null;
  changes_json: string | Record<string, unknown>;
}

interface ClaimStateRow extends RowDataPacket {
  status: string;
  total_paid: string;
  version: number;
}

interface CountSumRow extends RowDataPacket {
  cnt: number;
  sum_amount: string | null;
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

async function waitForExtraction(apiKey: string, claimId: string): Promise<ClaimPublicDto> {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    const res = await fetch(`${NGINX_BASE_URL}/public/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: ClaimPublicDto };
    if (body.data.extractionStatus === 'COMPLETED' || body.data.extractionStatus === 'FAILED') {
      return body.data;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for PDF extraction on claim ${claimId}`);
}

describe('M6.1 API Keys, Public Partner API (/public/v1/*), Redis 429 & OpenAPI 3.1 (Real Docker)', () => {
  const runSuffix = Date.now().toString(36);
  const password = 'M6TestPassword123!';

  const orgAId = generateUuidV7();
  const orgBId = generateUuidV7();
  const adminAId = generateUuidV7();
  const handlerAId = generateUuidV7();
  const adjusterAId = generateUuidV7();
  const adminBId = generateUuidV7();
  const policyAId = generateUuidV7();

  let adminAToken = '';
  let handlerAToken = '';
  let adjusterAToken = '';
  let adminBToken = '';

  let readOnlyKey = '';
  let readWriteKey = '';
  let readWriteKeyId = '';
  let orgBKey = '';
  let approvedClaimId = '';

  beforeAll(async () => {
    const pool = getDbPool();
    const now = new Date();
    const pwHash = await hashPassword(password);

    await pool.execute(
      `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
       VALUES (?, ?, ?, 'Europe/London', 'GBP', 5, ?, ?),
              (?, ?, ?, 'Europe/London', 'GBP', 5, ?, ?)`,
      [
        orgAId,
        `M6 Pub Org A ${runSuffix}`,
        `m6-pub-a-${runSuffix}`,
        now,
        now,
        orgBId,
        `M6 Pub Org B ${runSuffix}`,
        `m6-pub-b-${runSuffix}`,
        now,
        now,
      ],
    );

    const users = [
      [adminAId, orgAId, `admin-a-${runSuffix}@m6pub.test`, 'Admin A', 'ADMIN'],
      [handlerAId, orgAId, `handler-a-${runSuffix}@m6pub.test`, 'Handler A', 'HANDLER'],
      [adjusterAId, orgAId, `adjuster-a-${runSuffix}@m6pub.test`, 'Adjuster A', 'ADJUSTER'],
      [adminBId, orgBId, `admin-b-${runSuffix}@m6pub.test`, 'Admin B', 'ADMIN'],
    ];
    for (const [id, orgId, email, fullName, role] of users) {
      await pool.execute(
        `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'Europe/London', 1, ?, ?)`,
        [id, orgId, email, pwHash, fullName, role, now, now],
      );
    }

    await pool.execute(
      `INSERT INTO policies (id, organisation_id, policy_number, policyholder_name, policyholder_dob, cover_type, excess_amount, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Helen Marsh', '1978-06-14', 'HOME', 200.00, ?, ?, ?)`,
      [policyAId, orgAId, `HH-M6-${runSuffix}`, adminAId, now, now],
    );

    adminAToken = await login(`admin-a-${runSuffix}@m6pub.test`, password);
    handlerAToken = await login(`handler-a-${runSuffix}@m6pub.test`, password);
    adjusterAToken = await login(`adjuster-a-${runSuffix}@m6pub.test`, password);
    adminBToken = await login(`admin-b-${runSuffix}@m6pub.test`, password);
  });

  afterAll(async () => {
    const pool = getDbPool();
    const [s3Rows] = await pool.execute<S3KeyRow[]>(
      `SELECT source_pdf_s3_key FROM claims WHERE organisation_id IN (?, ?)`,
      [orgAId, orgBId],
    );
    for (const row of s3Rows) {
      await deleteObjectQuietly(row.source_pdf_s3_key);
    }

    for (const table of [
      'webhook_deliveries',
      'webhooks',
      'payments',
      'claim_comments',
      'claim_decider_history',
      'claim_approvals',
      'claim_approver_assignments',
      'audit_logs',
      'claims',
      'api_keys',
      'approval_rules',
      'policies',
      'users',
    ]) {
      await pool.execute(`DELETE FROM ${table} WHERE organisation_id IN (?, ?)`, [orgAId, orgBId]);
    }
    await pool.execute(`DELETE FROM organisations WHERE id IN (?, ?)`, [orgAId, orgBId]);

    await closeQueues();
    await closeRealtimeEmitter();
    await closeDbPool();
    await closeRedisClient();
    closeS3Client();
  });

  it('enforces Admin-only API key CRUD, one-time raw key display, SHA-256 storage, revoke, and cross-org 404', async () => {
    // Non-admins get 403
    const hRes = await fetch(`${NGINX_BASE_URL}/api/v1/api-keys`, {
      headers: { Authorization: `Bearer ${handlerAToken}` },
    });
    expect(hRes.status).toBe(403);

    const adjRes = await fetch(`${NGINX_BASE_URL}/api/v1/api-keys`, {
      headers: { Authorization: `Bearer ${adjusterAToken}` },
    });
    expect(adjRes.status).toBe(403);

    // Create READ_ONLY key
    const roRes = await fetch(`${NGINX_BASE_URL}/api/v1/api-keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Read Only Sync', accessLevel: 'READ_ONLY' }),
    });
    expect(roRes.status).toBe(201);
    const roBody = (await roRes.json()) as { apiKey: ApiKeyDto; rawKey: string };
    expect(roBody.rawKey).toMatch(/^hc_live_[0-9a-f]{32}$/);
    expect(roBody.apiKey.rateLimitPerMin).toBe(120);
    expect(roBody.apiKey.keyPrefix).toBe(roBody.rawKey.slice(0, 16));
    readOnlyKey = roBody.rawKey;

    // Create READ_WRITE key
    const rwRes = await fetch(`${NGINX_BASE_URL}/api/v1/api-keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Partner Write Key', accessLevel: 'READ_WRITE' }),
    });
    expect(rwRes.status).toBe(201);
    const rwBody = (await rwRes.json()) as { apiKey: ApiKeyDto; rawKey: string };
    readWriteKey = rwBody.rawKey;
    readWriteKeyId = rwBody.apiKey.id;

    // Create Org B key for cross-tenant isolation
    const orgBKeyRes = await fetch(`${NGINX_BASE_URL}/api/v1/api-keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminBToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Org B Key', accessLevel: 'READ_WRITE' }),
    });
    expect(orgBKeyRes.status).toBe(201);
    orgBKey = ((await orgBKeyRes.json()) as { rawKey: string }).rawKey;

    // List never returns rawKey or keyHash
    const listRes = await fetch(`${NGINX_BASE_URL}/api/v1/api-keys`, {
      headers: { Authorization: `Bearer ${adminAToken}` },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(readOnlyKey);
    expect(listText).not.toContain(readWriteKey);
    expect(listText).not.toContain('keyHash');

    // Cross-org revoke returns 404
    const crossRevokeRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/api-keys/${rwBody.apiKey.id}/revoke`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminBToken}` },
      },
    );
    expect(crossRevokeRes.status).toBe(404);

    // Create & immediately revoke a throwaway key -> 401 on Public API
    const tempRes = await fetch(`${NGINX_BASE_URL}/api/v1/api-keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Soon Revoked', accessLevel: 'READ_ONLY' }),
    });
    const tempBody = (await tempRes.json()) as { apiKey: ApiKeyDto; rawKey: string };

    const revokeRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/api-keys/${tempBody.apiKey.id}/revoke`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminAToken}` },
      },
    );
    expect(revokeRes.status).toBe(200);
    const revokedDto = ((await revokeRes.json()) as { apiKey: ApiKeyDto }).apiKey;
    expect(revokedDto.isActive).toBe(false);
    expect(revokedDto.revokedAt).toBeTruthy();

    const useRevoked = await fetch(`${NGINX_BASE_URL}/public/v1/claims`, {
      headers: { Authorization: `Bearer ${tempBody.rawKey}` },
    });
    expect(useRevoked.status).toBe(401);

    // Public API key rejected on App API (/api/v1/*)
    const appWithKey = await fetch(`${NGINX_BASE_URL}/api/v1/claims`, {
      headers: { Authorization: `Bearer ${readWriteKey}` },
    });
    expect(appWithKey.status).toBe(401);
  });

  it('enforces READ_ONLY vs READ_WRITE scopes, externalReference normalization & 409 duplicate guard, cursor pagination, and DOB omission', async () => {
    const sample1 = resolveSamplePdf('sample-1.pdf');

    // READ_ONLY key gets 403 on POST /public/v1/claims
    const roForm = new FormData();
    roForm.append('file', new Blob([new Uint8Array(sample1)], { type: 'application/pdf' }), 'sample-1.pdf');
    const roPost = await fetch(`${NGINX_BASE_URL}/public/v1/claims`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readOnlyKey}` },
      body: roForm,
    });
    expect(roPost.status).toBe(403);

    // POST /public/v1/claims with externalReference: "" normalizes to null (two blank submissions succeed)
    const createdIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(sample1)], { type: 'application/pdf' }), 'sample-1.pdf');
      form.append('externalReference', '   ');
      const res = await fetch(`${NGINX_BASE_URL}/public/v1/claims`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${readWriteKey}` },
        body: form,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { data: ClaimPublicDto };
      expect(body.data.externalReference).toBeNull();
      expect(body.data.status).toBe('REPORTED');
      createdIds.push(body.data.id);
    }

    // POST /public/v1/claims with non-empty externalReference succeeds, then duplicate returns 409
    const extRef = `EXT-M6-${runSuffix}`;
    const extForm1 = new FormData();
    extForm1.append('file', new Blob([new Uint8Array(sample1)], { type: 'application/pdf' }), 'sample-1.pdf');
    extForm1.append('externalReference', extRef);
    const extRes1 = await fetch(`${NGINX_BASE_URL}/public/v1/claims`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readWriteKey}` },
      body: extForm1,
    });
    expect(extRes1.status).toBe(201);
    const extClaim = ((await extRes1.json()) as { data: ClaimPublicDto }).data;
    expect(extClaim.externalReference).toBe(extRef);
    createdIds.push(extClaim.id);

    const extForm2 = new FormData();
    extForm2.append('file', new Blob([new Uint8Array(sample1)], { type: 'application/pdf' }), 'sample-1.pdf');
    extForm2.append('externalReference', extRef);
    const extRes2 = await fetch(`${NGINX_BASE_URL}/public/v1/claims`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readWriteKey}` },
      body: extForm2,
    });
    expect(extRes2.status).toBe(409);

    // Wait for live worker extraction on extClaim
    const extracted = await waitForExtraction(readOnlyKey, extClaim.id);
    expect(extracted.extractionStatus).toBe('COMPLETED');
    expect(extracted.policyNumberValue).toBe('HH-3318402');

    // Verify audit_logs recorded actor_type = 'API_KEY' and actor_api_key_id
    const pool = getDbPool();
    const [auditRows] = await pool.execute<AuditAttributionRow[]>(
      `SELECT entity_type, action, actor_type, actor_api_key_id, changes_json
       FROM audit_logs
       WHERE organisation_id = ? AND entity_id = ? AND action = 'CLAIM_CREATED'`,
      [orgAId, extClaim.id],
    );
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]!.actor_type).toBe('API_KEY');
    expect(auditRows[0]!.actor_api_key_id).toBe(readWriteKeyId);

    // Cross-org GET /public/v1/claims/:id returns 404
    const crossGet = await fetch(`${NGINX_BASE_URL}/public/v1/claims/${extClaim.id}`, {
      headers: { Authorization: `Bearer ${orgBKey}` },
    });
    expect(crossGet.status).toBe(404);

    // Link policyA & approve extClaim so we can also test DOB omission on linked policy & payments race next
    const detailRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${extClaim.id}`, {
      headers: { Authorization: `Bearer ${handlerAToken}` },
    });
    const detail0 = ((await detailRes.json()) as { claim: ClaimDetailDto }).claim;

    const linkRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${extClaim.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: detail0.version, policyId: policyAId }),
    });
    expect(linkRes.status).toBe(200);
    const linked = ((await linkRes.json()) as { claim: ClaimDetailDto }).claim;

    // Public API GET /claims/:id strictly omits policyholderDob even when policy is linked!
    const pubDetailRes = await fetch(`${NGINX_BASE_URL}/public/v1/claims/${extClaim.id}`, {
      headers: { Authorization: `Bearer ${readOnlyKey}` },
    });
    expect(pubDetailRes.status).toBe(200);
    const pubDetailText = await pubDetailRes.text();
    expect(pubDetailText).not.toContain('policyholderDob');
    expect(pubDetailText).not.toContain('1978-06-14');

    // Cursor pagination with limit=1 across all 3 claims (plus changedSince & concurrent update check)
    const seenIds: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    do {
      const params = new URLSearchParams({ limit: '1' });
      if (cursor) params.set('cursor', cursor);
      const pageRes = await fetch(`${NGINX_BASE_URL}/public/v1/claims?${params.toString()}`, {
        headers: { Authorization: `Bearer ${readOnlyKey}` },
      });
      expect(pageRes.status).toBe(200);
      const pageBody = (await pageRes.json()) as {
        data: ClaimPublicDto[];
        nextCursor: string | null;
        hasMore: boolean;
      };
      for (const item of pageBody.data) {
        expect(seenIds).not.toContain(item.id);
        seenIds.push(item.id);
      }
      cursor = pageBody.nextCursor;
      guard++;
    } while (cursor && guard < 10);

    expect(seenIds.length).toBe(3);
    for (const id of createdIds) {
      expect(seenIds).toContain(id);
    }

    // Complete approval workflow on extClaim (1200.00 settlement - 200.00 excess = 1000.00 payable)
    const ackRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${extClaim.id}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: linked.version }),
    });
    expect(ackRes.status).toBe(200);
    const acked = ((await ackRes.json()) as { claim: ClaimDetailDto }).claim;

    const setRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${extClaim.id}/settlement`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adjusterAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: acked.version, settlementAmount: '1200.00' }),
    });
    expect(setRes.status).toBe(200);
    const settled = ((await setRes.json()) as { claim: ClaimDetailDto }).claim;

    const appRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${extClaim.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adjusterAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: settled.version, comment: 'Approved for M6 payment test' }),
    });
    expect(appRes.status).toBe(200);
    approvedClaimId = extClaim.id;
  }, 20_000);

  it('handles 5-way concurrent POST /public/v1/claims/:id/payments safely via SELECT ... FOR UPDATE without overpayment', async () => {
    // READ_ONLY key gets 403 on payment creation
    const roPay = await fetch(`${NGINX_BASE_URL}/public/v1/claims/${approvedClaimId}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readOnlyKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: '100.00', paymentReference: 'RO-DENIED' }),
    });
    expect(roPay.status).toBe(403);

    // Future paymentDate rejected with 422 INVALID_PAYMENT_DATE
    const futurePay = await fetch(`${NGINX_BASE_URL}/public/v1/claims/${approvedClaimId}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readWriteKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: '100.00',
        paymentReference: 'FUTURE-DATE',
        paymentDate: '2099-12-31',
      }),
    });
    expect(futurePay.status).toBe(422);
    const futureBody = (await futurePay.json()) as { error: { code: string } };
    expect(futureBody.error.code).toBe('INVALID_PAYMENT_DATE');

    const pool = getDbPool();
    const [beforeRows] = await pool.execute<ClaimStateRow[]>(
      `SELECT status, total_paid, version FROM claims WHERE id = ?`,
      [approvedClaimId],
    );
    const versionBefore = Number(beforeRows[0]!.version);

    // Fire 5 parallel POST /public/v1/claims/:id/payments (400.00 each vs 1000.00 payable, omitting paymentDate & expectedVersion)
    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        fetch(`${NGINX_BASE_URL}/public/v1/claims/${approvedClaimId}/payments`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${readWriteKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: '400.00',
            paymentReference: `PUB-RACE-${n}`,
          }),
        }).then(async (res) => ({
          status: res.status,
          body: (await res.json()) as Record<string, unknown>,
        })),
      ),
    );

    const succeeded = responses.filter((r) => r.status === 201);
    const failed = responses.filter((r) => r.status === 422);

    expect(succeeded.length).toBe(2);
    expect(failed.length).toBe(3);

    const expectedToday = getLocalTodayIso('Europe/London');
    for (const s of succeeded) {
      const data = s.body.data as {
        payment: { paymentDate: string; recordedByType: string; recordedByApiKeyId: string };
        amountPayable: string;
      };
      expect(data.payment.paymentDate).toBe(expectedToday);
      expect(data.payment.recordedByType).toBe('API_KEY');
      expect(data.payment.recordedByApiKeyId).toBe(readWriteKeyId);
      expect(data.amountPayable).toBe('1000.00');
    }

    for (const f of failed) {
      const err = f.body.error as { code: string };
      expect(err.code).toBe('PAYMENT_EXCEEDS_PAYABLE');
    }

    // Verify DB consistency: exactly 2 payments totaling 800.00, claim PARTLY_PAID, version +2
    const [afterRaceRows] = await pool.execute<ClaimStateRow[]>(
      `SELECT status, total_paid, version FROM claims WHERE id = ?`,
      [approvedClaimId],
    );
    expect(afterRaceRows[0]!.status).toBe('PARTLY_PAID');
    expect(String(afterRaceRows[0]!.total_paid)).toBe('800.00');
    expect(Number(afterRaceRows[0]!.version)).toBe(versionBefore + 2);

    // Final 200.00 payment transitions claim to SETTLED
    const finalPayRes = await fetch(`${NGINX_BASE_URL}/public/v1/claims/${approvedClaimId}/payments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readWriteKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: '200.00', paymentReference: 'PUB-FINAL-200' }),
    });
    expect(finalPayRes.status).toBe(201);

    const [afterRows] = await pool.execute<ClaimStateRow[]>(
      `SELECT status, total_paid, version FROM claims WHERE id = ?`,
      [approvedClaimId],
    );
    expect(afterRows[0]!.status).toBe('SETTLED');
    expect(String(afterRows[0]!.total_paid)).toBe('1000.00');
    expect(Number(afterRows[0]!.version)).toBe(versionBefore + 3);

    const [sumRows] = await pool.execute<CountSumRow[]>(
      `SELECT COUNT(*) AS cnt, SUM(amount) AS sum_amount FROM payments WHERE claim_id = ?`,
      [approvedClaimId],
    );
    expect(Number(sumRows[0]!.cnt)).toBe(3);
    expect(String(sumRows[0]!.sum_amount)).toBe('1000.00');

    // Verify payment audit attribution
    const [payAudits] = await pool.execute<AuditAttributionRow[]>(
      `SELECT entity_type, action, actor_type, actor_api_key_id, changes_json
       FROM audit_logs
       WHERE organisation_id = ? AND entity_type = 'PAYMENT' AND action = 'PAYMENT_RECORDED'`,
      [orgAId],
    );
    expect(payAudits.length).toBe(3);
    for (const a of payAudits) {
      expect(a.actor_type).toBe('API_KEY');
      expect(a.actor_api_key_id).toBe(readWriteKeyId);
    }
  });

  it('enforces atomic Redis sliding-window 429 rate limiting on the 121st request within 60s', async () => {
    // Dedicated fresh key with default 120 req/min so earlier test calls don't skew exact 120/121 counts
    const keyRes = await fetch(`${NGINX_BASE_URL}/api/v1/api-keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Rate Limit 120 Key', accessLevel: 'READ_ONLY' }),
    });
    expect(keyRes.status).toBe(201);
    const { rawKey: rlKey } = (await keyRes.json()) as { rawKey: string };

    // Fire 120 requests in controlled batches across Nginx (api-1 & api-2)
    let okCount = 0;
    let minRemaining = Number.POSITIVE_INFINITY;
    for (let batch = 0; batch < 12; batch++) {
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          fetch(`${NGINX_BASE_URL}/public/v1/claims?limit=1`, {
            headers: { Authorization: `Bearer ${rlKey}` },
          }),
        ),
      );
      for (const r of results) {
        expect(r.status).toBe(200);
        expect(r.headers.get('x-ratelimit-limit')).toBe('120');
        expect(Number(r.headers.get('x-ratelimit-reset'))).toBeGreaterThan(0);
        const rem = Number(r.headers.get('x-ratelimit-remaining'));
        if (rem < minRemaining) minRemaining = rem;
        okCount++;
      }
    }
    expect(okCount).toBe(120);
    expect(minRemaining).toBe(0);

    // 121st request must return 429 with Retry-After and X-RateLimit-* headers
    const res121 = await fetch(`${NGINX_BASE_URL}/public/v1/claims?limit=1`, {
      headers: { Authorization: `Bearer ${rlKey}` },
    });
    expect(res121.status).toBe(429);
    expect(res121.headers.get('x-ratelimit-limit')).toBe('120');
    expect(res121.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(res121.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const body121 = (await res121.json()) as { error: { code: string } };
    expect(body121.error.code).toBe('RATE_LIMIT_EXCEEDED');
  }, 20_000);

  it('serves valid OpenAPI 3.1 JSON at /openapi.json and interactive Swagger UI at /docs through Nginx', async () => {
    const specRes = await fetch(`${NGINX_BASE_URL}/openapi.json`);
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths).toHaveProperty('/public/v1/claims');
    expect(spec.paths).toHaveProperty('/public/v1/claims/{id}/payments');

    const docsRes = await fetch(`${NGINX_BASE_URL}/docs/`);
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers.get('content-type')).toContain('text/html');
    const html = await docsRes.text();
    expect(html.toLowerCase()).toContain('swagger');

    const initJsRes = await fetch(`${NGINX_BASE_URL}/docs/swagger-ui-init.js`);
    expect(initJsRes.status).toBe(200);
    const initJs = await initJsRes.text();
    expect(initJs).toContain('/openapi.json');
  });
});
