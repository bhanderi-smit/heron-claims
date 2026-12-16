import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Queue } from 'bullmq';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/api/auth/password.js';
import type { AuditLogDto } from '../../src/api/routes/auditLogs.js';
import type { WebhookDto } from '../../src/api/routes/webhooks.js';
import { dispatchWebhookEvent } from '../../src/api/services/webhooks.js';
import { computeWebhookSignature, generateWebhookSecret } from '../../src/domain/apiKeyUtils.js';
import type { ClaimDetailDto, ClaimSummaryDto } from '../../src/domain/claimDto.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeQueues, type WebhookDeliveryJobData } from '../../src/infra/queues.js';
import { closeRedisClient, getBullMqConnectionOptions } from '../../src/infra/redis.js';
import { closeS3Client, deleteObjectQuietly } from '../../src/infra/s3.js';
import { closeRealtimeEmitter } from '../../src/realtime/events.js';
import { createWebhookDeliveryWorker } from '../../src/worker/webhookDeliveryWorker.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';

interface S3KeyRow extends RowDataPacket {
  source_pdf_s3_key: string;
}

interface DeliveryRow extends RowDataPacket {
  id: string;
  event_type: string;
  attempt_count: number;
  status: 'PENDING' | 'DELIVERED' | 'FAILED';
  last_http_status: number | null;
  last_error: string | null;
  delivered_at: Date | string | null;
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

async function waitForDeliveryStatus(
  deliveryId: string,
  expectedStatus: 'DELIVERED' | 'FAILED',
  timeoutMs = 8000,
): Promise<DeliveryRow> {
  const pool = getDbPool();
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const [rows] = await pool.execute<DeliveryRow[]>(
      `SELECT id, event_type, attempt_count, status, last_http_status, last_error, delivered_at
       FROM webhook_deliveries
       WHERE id = ?
       LIMIT 1`,
      [deliveryId],
    );
    const row = rows[0];
    if (row && row.status === expectedStatus) {
      return row;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for delivery ${deliveryId} -> ${expectedStatus}`);
}

describe('M6.2 SSRF-Safe HMAC Webhooks, BullMQ Retries & Admin Audit History (Real Docker)', () => {
  const runSuffix = Date.now().toString(36);
  const password = 'M6WebhookPassword123!';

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
        `M6 WH Org A ${runSuffix}`,
        `m6-wh-a-${runSuffix}`,
        now,
        now,
        orgBId,
        `M6 WH Org B ${runSuffix}`,
        `m6-wh-b-${runSuffix}`,
        now,
        now,
      ],
    );

    const users = [
      [adminAId, orgAId, `admin-a-${runSuffix}@m6wh.test`, 'WH Admin A', 'ADMIN'],
      [handlerAId, orgAId, `handler-a-${runSuffix}@m6wh.test`, 'WH Handler A', 'HANDLER'],
      [adjusterAId, orgAId, `adjuster-a-${runSuffix}@m6wh.test`, 'WH Adjuster A', 'ADJUSTER'],
      [adminBId, orgBId, `admin-b-${runSuffix}@m6wh.test`, 'WH Admin B', 'ADMIN'],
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
       VALUES (?, ?, ?, 'Priya Nair', '1985-04-12', 'LANDLORD', 100.00, ?, ?, ?)`,
      [policyAId, orgAId, `LL-M6-${runSuffix}`, adminAId, now, now],
    );

    adminAToken = await login(`admin-a-${runSuffix}@m6wh.test`, password);
    handlerAToken = await login(`handler-a-${runSuffix}@m6wh.test`, password);
    adjusterAToken = await login(`adjuster-a-${runSuffix}@m6wh.test`, password);
    adminBToken = await login(`admin-b-${runSuffix}@m6wh.test`, password);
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

  it('blocks SSRF targets when WEBHOOK_ALLOW_PRIVATE_NETWORKS=false and enforces Admin CRUD + one-time secret + cross-org 404', async () => {
    // Non-admins receive 403
    const hRes = await fetch(`${NGINX_BASE_URL}/api/v1/webhooks`, {
      headers: { Authorization: `Bearer ${handlerAToken}` },
    });
    expect(hRes.status).toBe(403);

    // SSRF targets must all be rejected with 400
    const ssrfUrls = [
      'http://127.0.0.1:9000/hook',
      'http://localhost:8080/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/hook',
      'http://172.16.0.1/hook',
      'http://192.168.1.1/hook',
      'http://[::1]:9000/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://api-1:3000/health/live',
      'ftp://93.184.216.34/hook',
    ];

    for (const url of ssrfUrls) {
      const res = await fetch(`${NGINX_BASE_URL}/api/v1/webhooks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, events: ['claim.status_changed'] }),
      });
      expect(res.status, `Expected SSRF URL ${url} to be blocked with 400`).toBe(400);
    }

    // Valid public IP webhook succeeds and returns signingSecret ONCE
    const createRes = await fetch(`${NGINX_BASE_URL}/api/v1/webhooks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://93.184.216.34/heron-webhook',
        events: ['claim.status_changed', 'claim.approved', 'claim.payment_recorded'],
        isActive: false, // paused so worker doesn't make external internet call
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { webhook: WebhookDto; signingSecret: string };
    expect(created.signingSecret).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(created.webhook.events).toEqual([
      'claim.status_changed',
      'claim.approved',
      'claim.payment_recorded',
    ]);

    // GET /webhooks must never return signingSecret
    const listRes = await fetch(`${NGINX_BASE_URL}/api/v1/webhooks`, {
      headers: { Authorization: `Bearer ${adminAToken}` },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(created.signingSecret);

    // PATCH validates SSRF on URL update
    const badPatch = await fetch(`${NGINX_BASE_URL}/api/v1/webhooks/${created.webhook.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:1234/evil' }),
    });
    expect(badPatch.status).toBe(400);

    // Cross-org PATCH & DELETE return 404
    const crossPatch = await fetch(`${NGINX_BASE_URL}/api/v1/webhooks/${created.webhook.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminBToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: false }),
    });
    expect(crossPatch.status).toBe(404);

    const crossDel = await fetch(`${NGINX_BASE_URL}/api/v1/webhooks/${created.webhook.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminBToken}` },
    });
    expect(crossDel.status).toBe(404);

    // Insert a child webhook_deliveries row and verify DELETE succeeds transactionally
    const pool = getDbPool();
    await pool.execute(
      `INSERT INTO webhook_deliveries (id, organisation_id, webhook_id, event_type, payload_json, attempt_count, status, created_at)
       VALUES (?, ?, ?, 'claim.approved', '{}', 0, 'PENDING', ?)`,
      [generateUuidV7(), orgAId, created.webhook.id, new Date()],
    );

    const delRes = await fetch(`${NGINX_BASE_URL}/api/v1/webhooks/${created.webhook.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminAToken}` },
    });
    expect(delRes.status).toBe(200);
  });

  it('delivers all 3 HMAC-SHA256 signed webhook events and retries automatically after HTTP 500 via BullMQ', async () => {
    const receivedRequests: Array<{
      event: string;
      deliveryId: string;
      signature: string;
      rawBody: string;
      attemptReturnedStatus: number;
    }> = [];

    let failFirstPaymentAttempt = true;

    const receiver = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const event = String(req.headers['x-heron-event'] ?? '');
        const deliveryId = String(req.headers['x-heron-delivery'] ?? '');
        const signature = String(req.headers['x-heron-signature'] ?? '');

        let statusCode = 200;
        if (event === 'claim.payment_recorded' && failFirstPaymentAttempt) {
          failFirstPaymentAttempt = false;
          statusCode = 500;
        }

        receivedRequests.push({
          event,
          deliveryId,
          signature,
          rawBody,
          attemptReturnedStatus: statusCode,
        });

        res.statusCode = statusCode;
        res.end(statusCode === 200 ? 'ok' : 'simulated-failure');
      });
    });

    await new Promise<void>((resolve) => {
      receiver.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = receiver.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind local webhook receiver');
    }
    const receiverUrl = `http://127.0.0.1:${addr.port}/hook`;
    const secret = generateWebhookSecret();
    const webhookId = generateUuidV7();
    const now = new Date();

    const pool = getDbPool();
    await pool.execute(
      `INSERT INTO webhooks (id, organisation_id, url, secret, events_json, is_active, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [
        webhookId,
        orgAId,
        receiverUrl,
        secret,
        JSON.stringify(['claim.status_changed', 'claim.approved', 'claim.payment_recorded']),
        adminAId,
        now,
        now,
      ],
    );

    const testQueueName = `webhook-delivery-test-${runSuffix}`;
    const testQueue = new Queue<WebhookDeliveryJobData>(testQueueName, {
      connection: getBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 6,
        backoff: { type: 'webhook-schedule' },
      },
    });

    const worker = createWebhookDeliveryWorker('test-webhook-worker', {
      queueName: testQueueName,
      allowPrivateNetworks: true,
      retryDelaysMs: [150, 300, 600, 1200, 2400],
    });

    try {
      const [dStatus] = await dispatchWebhookEvent({
        organisationId: orgAId,
        eventType: 'claim.status_changed',
        data: { claimId: generateUuidV7(), previousStatus: 'REPORTED', status: 'IN_ASSESSMENT' },
        customQueue: testQueue,
      });

      const [dApproved] = await dispatchWebhookEvent({
        organisationId: orgAId,
        eventType: 'claim.approved',
        data: { claimId: generateUuidV7(), status: 'APPROVED', amountPayable: '650.00' },
        customQueue: testQueue,
      });

      const [dPayment] = await dispatchWebhookEvent({
        organisationId: orgAId,
        eventType: 'claim.payment_recorded',
        data: { claimId: generateUuidV7(), claimStatus: 'SETTLED', totalPaid: '650.00' },
        customQueue: testQueue,
      });

      const rowStatus = await waitForDeliveryStatus(dStatus!, 'DELIVERED');
      const rowApproved = await waitForDeliveryStatus(dApproved!, 'DELIVERED');
      const rowPayment = await waitForDeliveryStatus(dPayment!, 'DELIVERED');

      expect(Number(rowStatus.attempt_count)).toBe(1);
      expect(Number(rowStatus.last_http_status)).toBe(200);
      expect(Number(rowApproved.attempt_count)).toBe(1);
      expect(Number(rowPayment.attempt_count)).toBe(2); // 1st failed with 500, 2nd succeeded with 200
      expect(Number(rowPayment.last_http_status)).toBe(200);
      expect(rowPayment.delivered_at).toBeTruthy();

      // Verify HMAC-SHA256 signature on every received HTTP request & zero policyholderDob
      expect(receivedRequests.length).toBe(4);
      const eventsReceived = receivedRequests.map((r) => r.event);
      expect(eventsReceived).toContain('claim.status_changed');
      expect(eventsReceived).toContain('claim.approved');
      expect(eventsReceived.filter((e) => e === 'claim.payment_recorded').length).toBe(2);

      for (const req of receivedRequests) {
        const expectedSig = computeWebhookSignature(secret, req.rawBody);
        expect(req.signature).toBe(expectedSig);
        expect(req.rawBody).not.toContain('policyholderDob');
      }
    } finally {
      await worker.close();
      await testQueue.obliterate({ force: true }).catch(() => {});
      await testQueue.close();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
      await pool.execute(`DELETE FROM webhook_deliveries WHERE webhook_id = ?`, [webhookId]);
      await pool.execute(`DELETE FROM webhooks WHERE id = ?`, [webhookId]);
    }
  }, 15_000);

  it('enforces Admin-only GET /api/v1/audit-logs, filters, cursor pagination, API key attribution, and Handler DOB isolation', async () => {
    // Non-admins receive 403
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/audit-logs`, {
          headers: { Authorization: `Bearer ${handlerAToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/audit-logs`, {
          headers: { Authorization: `Bearer ${adjusterAToken}` },
        })
      ).status,
    ).toBe(403);

    // Handler updates policy DOB -> writes POLICY_DOB_UPDATED (visible to ADMIN in /audit-logs, NEVER in claim.history)
    const dobPatchRes = await fetch(`${NGINX_BASE_URL}/api/v1/policies/${policyAId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ policyholderDob: '1986-07-19' }),
    });
    expect(dobPatchRes.status).toBe(200);

    // Create a READ_WRITE API key and submit a claim via Public API so audit_logs has API_KEY attribution
    const keyRes = await fetch(`${NGINX_BASE_URL}/api/v1/api-keys`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Audit Partner Key', accessLevel: 'READ_WRITE' }),
    });
    const { rawKey } = (await keyRes.json()) as { rawKey: string };

    const form = new FormData();
    const sample3 = resolveSamplePdf('sample-3.pdf');
    form.append('file', new Blob([new Uint8Array(sample3)], { type: 'application/pdf' }), 'sample-3.pdf');
    const pubClaimRes = await fetch(`${NGINX_BASE_URL}/public/v1/claims`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rawKey}` },
      body: form,
    });
    expect(pubClaimRes.status).toBe(201);
    const pubClaim = ((await pubClaimRes.json()) as { data: ClaimSummaryDto }).data;

    // Wait for worker PDF extraction to settle before PATCH so version doesn't race
    let handlerClaim0: ClaimDetailDto | null = null;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 10_000) {
      const getHandlerRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${pubClaim.id}`, {
        headers: { Authorization: `Bearer ${handlerAToken}` },
      });
      expect(getHandlerRes.status).toBe(200);
      const detail = ((await getHandlerRes.json()) as { claim: ClaimDetailDto }).claim;
      if (detail.extractionStatus === 'COMPLETED' || detail.extractionStatus === 'FAILED') {
        handlerClaim0 = detail;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(handlerClaim0).toBeTruthy();

    const patchClaimRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${pubClaim.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: handlerClaim0!.version, policyId: policyAId }),
    });
    expect(patchClaimRes.status).toBe(200);
    const handlerDetailText = await patchClaimRes.text();
    expect(handlerDetailText).not.toContain('1986-07-19');
    expect(handlerDetailText).not.toContain('POLICY_DOB_UPDATED');
    expect(handlerDetailText).toContain('Audit Partner Key');

    // Admin GET /api/v1/audit-logs?entityType=POLICY sees POLICY_DOB_UPDATED
    const policyAuditsRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/audit-logs?entityType=POLICY&entityId=${policyAId}`,
      { headers: { Authorization: `Bearer ${adminAToken}` } },
    );
    expect(policyAuditsRes.status).toBe(200);
    const policyAudits = (await policyAuditsRes.json()) as { data: AuditLogDto[] };
    expect(policyAudits.data.some((a) => a.action === 'POLICY_DOB_UPDATED')).toBe(true);

    // Admin GET /api/v1/audit-logs?entityType=CLAIM&entityId=... sees API_KEY actor attribution
    const claimAuditsRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/audit-logs?entityType=CLAIM&entityId=${pubClaim.id}`,
      { headers: { Authorization: `Bearer ${adminAToken}` } },
    );
    expect(claimAuditsRes.status).toBe(200);
    const claimAudits = (await claimAuditsRes.json()) as { data: AuditLogDto[] };
    const createdEntry = claimAudits.data.find((a) => a.action === 'CLAIM_CREATED');
    expect(createdEntry).toBeTruthy();
    expect(createdEntry!.actorType).toBe('API_KEY');
    expect(createdEntry!.actorApiKeyName).toBe('Audit Partner Key');
    expect(createdEntry!.actorApiKeyPrefix).toBe(rawKey.slice(0, 16));

    // Cursor pagination over Org A audit logs (limit=2) returns no duplicates
    const p1Res = await fetch(`${NGINX_BASE_URL}/api/v1/audit-logs?limit=2`, {
      headers: { Authorization: `Bearer ${adminAToken}` },
    });
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as {
      data: AuditLogDto[];
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(p1.data.length).toBe(2);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeTruthy();

    const p2Res = await fetch(
      `${NGINX_BASE_URL}/api/v1/audit-logs?limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`,
      { headers: { Authorization: `Bearer ${adminAToken}` } },
    );
    expect(p2Res.status).toBe(200);
    const p2 = (await p2Res.json()) as { data: AuditLogDto[] };
    expect(p2.data.length).toBeGreaterThan(0);
    const p1Ids = new Set(p1.data.map((r) => r.id));
    for (const row of p2.data) {
      expect(p1Ids.has(row.id)).toBe(false);
    }

    // Cross-org isolation: Org B Admin sees zero Org A audit logs
    const orgBAuditsRes = await fetch(`${NGINX_BASE_URL}/api/v1/audit-logs`, {
      headers: { Authorization: `Bearer ${adminBToken}` },
    });
    expect(orgBAuditsRes.status).toBe(200);
    const orgBAudits = (await orgBAuditsRes.json()) as { data: AuditLogDto[] };
    expect(orgBAudits.data.every((a) => a.organisationId === orgBId)).toBe(true);
  });
});
