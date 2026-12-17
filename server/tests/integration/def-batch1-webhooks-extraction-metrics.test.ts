import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { hashPassword } from '../../src/api/auth/password.js';
import type { WebhookDeliveryDto } from '../../src/api/routes/webhooks.js';
import { computeWebhookSignature, generateWebhookSecret } from '../../src/domain/apiKeyUtils.js';
import type { ClaimDetailDto, ClaimSummaryDto } from '../../src/domain/claimDto.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeQueues, enqueueWebhookDeliveryJob } from '../../src/infra/queues.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client, deleteObjectQuietly, putObjectBuffer } from '../../src/infra/s3.js';
import { closeRealtimeEmitter } from '../../src/realtime/events.js';
import { createWebhookDeliveryWorker } from '../../src/worker/webhookDeliveryWorker.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';
const API_1_URL = process.env.API_1_URL ?? 'http://api-1:3000';
const API_2_URL = process.env.API_2_URL ?? 'http://api-2:3000';
const WORKER_METRICS_URL = process.env.WORKER_METRICS_URL ?? 'http://worker:3001/metrics';

interface S3KeyRow extends RowDataPacket {
  source_pdf_s3_key: string;
}

interface DeliveryStatusRow extends RowDataPacket {
  id: string;
  status: 'PENDING' | 'DELIVERED' | 'FAILED';
  attempt_count: number;
  last_http_status: number | null;
  last_error: string | null;
}

interface AuditActionRow extends RowDataPacket {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  changes_json: string | Record<string, unknown>;
}

interface ExtractionFailureItem {
  id: string;
  claimReference: string;
  status: string;
  extractionStatus: string;
  extractionError: string | null;
  sourcePdfFilename: string;
  sourcePdfSizeBytes: number;
  receivedAt: string;
  updatedAt: string;
  version: number;
  policyId: string | null;
  policyNumber: string | null;
  policyholderName: string | null;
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

async function uploadClaimThroughNginx(
  token: string,
  buffer: Buffer,
  filename: string,
): Promise<Response> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: 'application/pdf' }), filename);
  return fetch(`${NGINX_BASE_URL}/api/v1/claims`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
}

async function waitForClaimExtractionStatus(
  token: string,
  claimId: string,
  targetStatus: 'COMPLETED' | 'FAILED',
  minVersion = 1,
  timeoutMs = 15_000,
): Promise<ClaimDetailDto> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const res = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const { claim } = (await res.json()) as { claim: ClaimDetailDto };
    if (claim.extractionStatus === targetStatus && claim.version >= minVersion) {
      return claim;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `Timed out waiting for claim ${claimId} -> extractionStatus=${targetStatus} (v>=${minVersion})`,
  );
}

async function waitForDeliveryStatus(
  deliveryId: string,
  expectedStatus: 'DELIVERED' | 'FAILED',
  timeoutMs = 8_000,
): Promise<DeliveryStatusRow> {
  const pool = getDbPool();
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const [rows] = await pool.execute<DeliveryStatusRow[]>(
      `SELECT id, status, attempt_count, last_http_status, last_error
       FROM webhook_deliveries
       WHERE id = ?
       LIMIT 1`,
      [deliveryId],
    );
    if (rows[0] && rows[0].status === expectedStatus) {
      return rows[0];
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for webhook delivery ${deliveryId} -> ${expectedStatus}`);
}

describe('Deferred Backlog Batch 1 Integration — DEF-2 Webhooks Log/Replay, DEF-3 Extraction Failures/Retry, DEF-4 Prometheus /metrics', () => {
  const runSuffix = Date.now().toString(36);
  const password = 'DefBatch1Password123!';

  const orgAId = generateUuidV7();
  const orgBId = generateUuidV7();
  const adminAId = generateUuidV7();
  const handlerAId = generateUuidV7();
  const adjusterAId = generateUuidV7();
  const adminBId = generateUuidV7();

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
        `DEF Batch1 Org A ${runSuffix}`,
        `def-b1-a-${runSuffix}`,
        now,
        now,
        orgBId,
        `DEF Batch1 Org B ${runSuffix}`,
        `def-b1-b-${runSuffix}`,
        now,
        now,
      ],
    );

    const users = [
      [adminAId, orgAId, `admin-a-${runSuffix}@defb1.test`, 'DEF Admin A', 'ADMIN'],
      [handlerAId, orgAId, `handler-a-${runSuffix}@defb1.test`, 'DEF Handler A', 'HANDLER'],
      [adjusterAId, orgAId, `adjuster-a-${runSuffix}@defb1.test`, 'DEF Adjuster A', 'ADJUSTER'],
      [adminBId, orgBId, `admin-b-${runSuffix}@defb1.test`, 'DEF Admin B', 'ADMIN'],
    ];
    for (const [id, orgId, email, fullName, role] of users) {
      await pool.execute(
        `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'Europe/London', 1, ?, ?)`,
        [id, orgId, email, pwHash, fullName, role, now, now],
      );
    }

    adminAToken = await login(`admin-a-${runSuffix}@defb1.test`, password);
    handlerAToken = await login(`handler-a-${runSuffix}@defb1.test`, password);
    adjusterAToken = await login(`adjuster-a-${runSuffix}@defb1.test`, password);
    adminBToken = await login(`admin-b-${runSuffix}@defb1.test`, password);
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

    await pool.execute(`DELETE FROM webhook_deliveries WHERE organisation_id IN (?, ?)`, [
      orgAId,
      orgBId,
    ]);
    await pool.execute(`DELETE FROM webhooks WHERE organisation_id IN (?, ?)`, [orgAId, orgBId]);
    await pool.execute(`DELETE FROM audit_logs WHERE organisation_id IN (?, ?)`, [orgAId, orgBId]);
    await pool.execute(`DELETE FROM claims WHERE organisation_id IN (?, ?)`, [orgAId, orgBId]);
    await pool.execute(`DELETE FROM policies WHERE organisation_id IN (?, ?)`, [orgAId, orgBId]);
    await pool.execute(`DELETE FROM users WHERE organisation_id IN (?, ?)`, [orgAId, orgBId]);
    await pool.execute(`DELETE FROM organisations WHERE id IN (?, ?)`, [orgAId, orgBId]);

    await closeQueues();
    await closeRealtimeEmitter();
    await closeDbPool();
    await closeRedisClient();
    closeS3Client();
  });

  it('DEF-2: lists deliveries with filters/cursor/DOB-sanitization, enforces RBAC/404/SSRF, and replays with HMAC-SHA256 to a live HTTP receiver', async () => {
    const pool = getDbPool();
    const now = new Date();

    // 1. Seed a public-safe webhook and 3 deliveries in Org A (1 DELIVERED, 2 FAILED, one containing a stray DOB key to test defense-in-depth stripping)
    const webhookId = generateUuidV7();
    const secret = generateWebhookSecret();
    await pool.execute(
      `INSERT INTO webhooks (id, organisation_id, url, secret, events_json, is_active, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, 'https://hooks.example.test/heron-def2', ?, ?, 1, ?, ?, ?)`,
      [
        webhookId,
        orgAId,
        secret,
        JSON.stringify(['claim.status_changed', 'claim.approved']),
        adminAId,
        now,
        now,
      ],
    );

    const d1Id = generateUuidV7();
    const d2Id = generateUuidV7();
    const d3Id = generateUuidV7();
    const t1 = new Date(now.getTime() - 30_000);
    const t2 = new Date(now.getTime() - 20_000);
    const t3 = new Date(now.getTime() - 10_000);

    await pool.execute(
      `INSERT INTO webhook_deliveries
         (id, organisation_id, webhook_id, event_type, payload_json, attempt_count, status, last_http_status, last_error, delivered_at, created_at)
       VALUES
         (?, ?, ?, 'claim.status_changed', ?, 1, 'DELIVERED', 200, NULL, ?, ?),
         (?, ?, ?, 'claim.approved', ?, 6, 'FAILED', 500, 'HTTP 500: upstream error', NULL, ?),
         (?, ?, ?, 'claim.status_changed', ?, 6, 'FAILED', 502, 'HTTP 502: bad gateway', NULL, ?)`,
      [
        d1Id,
        orgAId,
        webhookId,
        JSON.stringify({
          id: d1Id,
          event: 'claim.status_changed',
          occurredAt: t1.toISOString(),
          organisationId: orgAId,
          data: { claimReference: 'CLM-TEST-1', policyholderDob: '1980-01-01' },
        }),
        t1,
        t1,
        d2Id,
        orgAId,
        webhookId,
        JSON.stringify({
          id: d2Id,
          event: 'claim.approved',
          occurredAt: t2.toISOString(),
          organisationId: orgAId,
          data: { claimReference: 'CLM-TEST-2', amountPayable: '500.00' },
        }),
        t2,
        d3Id,
        orgAId,
        webhookId,
        JSON.stringify({
          id: d3Id,
          event: 'claim.status_changed',
          occurredAt: t3.toISOString(),
          organisationId: orgAId,
          data: { claimReference: 'CLM-TEST-3', status: 'DENIED' },
        }),
        t3,
      ],
    );

    // RBAC: Handler & Adjuster get 403
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/webhooks/${webhookId}/deliveries`, {
          headers: { Authorization: `Bearer ${handlerAToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/webhooks/${webhookId}/deliveries`, {
          headers: { Authorization: `Bearer ${adjusterAToken}` },
        })
      ).status,
    ).toBe(403);

    // Cross-org Admin gets 404 (never 403)
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/webhooks/${webhookId}/deliveries`, {
          headers: { Authorization: `Bearer ${adminBToken}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/webhooks/${webhookId}/deliveries/${d2Id}/replay`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminBToken}` },
        })
      ).status,
    ).toBe(404);

    // Pagination + DOB sanitization
    const page1Res = await fetch(
      `${NGINX_BASE_URL}/api/v1/webhooks/${webhookId}/deliveries?limit=2`,
      { headers: { Authorization: `Bearer ${adminAToken}` } },
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      data: WebhookDeliveryDto[];
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(page1.data.map((d) => d.id)).toEqual([d3Id, d2Id]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await fetch(
      `${NGINX_BASE_URL}/api/v1/webhooks/${webhookId}/deliveries?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      { headers: { Authorization: `Bearer ${adminAToken}` } },
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as {
      data: WebhookDeliveryDto[];
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(page2.data.map((d) => d.id)).toEqual([d1Id]);
    expect(page2.hasMore).toBe(false);
    expect(JSON.stringify(page2.data[0]!.payload)).not.toContain('policyholderDob');
    expect(JSON.stringify(page2.data[0]!.payload)).not.toContain('1980-01-01');

    // Status + eventType filters
    const filteredRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/webhooks/${webhookId}/deliveries?status=FAILED&eventType=claim.approved`,
      { headers: { Authorization: `Bearer ${adminAToken}` } },
    );
    expect(filteredRes.status).toBe(200);
    const filtered = (await filteredRes.json()) as { data: WebhookDeliveryDto[] };
    expect(filtered.data.map((d) => d.id)).toEqual([d2Id]);

    // Paused webhook rejects replay with 422 WEBHOOK_INACTIVE
    await pool.execute(`UPDATE webhooks SET is_active = 0 WHERE id = ?`, [webhookId]);
    const pausedReplayRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/webhooks/${webhookId}/deliveries/${d2Id}/replay`,
      { method: 'POST', headers: { Authorization: `Bearer ${adminAToken}` } },
    );
    expect(pausedReplayRes.status).toBe(422);
    expect(((await pausedReplayRes.json()) as { error: { code: string } }).error.code).toBe(
      'WEBHOOK_INACTIVE',
    );
    await pool.execute(`UPDATE webhooks SET is_active = 1 WHERE id = ?`, [webhookId]);

    // SSRF guard on replay via Nginx (WEBHOOK_ALLOW_PRIVATE_NETWORKS=false)
    const privateWebhookId = generateUuidV7();
    const privateDeliveryId = generateUuidV7();
    await pool.execute(
      `INSERT INTO webhooks (id, organisation_id, url, secret, events_json, is_active, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, 'http://127.0.0.1:9999/ssrf-test', ?, ?, 1, ?, ?, ?)`,
      [privateWebhookId, orgAId, generateWebhookSecret(), JSON.stringify(['claim.approved']), adminAId, now, now],
    );
    await pool.execute(
      `INSERT INTO webhook_deliveries (id, organisation_id, webhook_id, event_type, payload_json, attempt_count, status, created_at)
       VALUES (?, ?, ?, 'claim.approved', ?, 1, 'FAILED', ?)`,
      [privateDeliveryId, orgAId, privateWebhookId, JSON.stringify({ id: privateDeliveryId, data: {} }), now],
    );
    const ssrfReplayRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/webhooks/${privateWebhookId}/deliveries/${privateDeliveryId}/replay`,
      { method: 'POST', headers: { Authorization: `Bearer ${adminAToken}` } },
    );
    expect(ssrfReplayRes.status).toBe(400);

    // Real local HTTP receiver end-to-end replay with HMAC-SHA256 verification
    const received: Array<{
      event: string;
      deliveryId: string;
      signature: string;
      rawBody: string;
    }> = [];
    let respondWith500 = true;

    const receiver = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        received.push({
          event: String(req.headers['x-heron-event'] ?? ''),
          deliveryId: String(req.headers['x-heron-delivery'] ?? ''),
          signature: String(req.headers['x-heron-signature'] ?? ''),
          rawBody,
        });
        if (respondWith500) {
          res.statusCode = 500;
          res.end('simulated receiver failure');
          return;
        }
        res.statusCode = 200;
        res.end('ok');
      });
    });

    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
    const address = receiver.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    // Spin up a local worker with allowPrivateNetworks=true on the real webhook-delivery queue?
    // To avoid colliding with the live worker container (which has allowPrivateNetworks=false),
    // test the initial failure on a dedicated local queue, then exercise the real replay endpoint
    // via Supertest with WEBHOOK_ALLOW_PRIVATE_NETWORKS=true and a local worker consuming it.
    const localWorker = createWebhookDeliveryWorker('test-def2-worker', {
      allowPrivateNetworks: true,
      retryDelaysMs: [50],
      timeoutMs: 3_000,
    });

    const localWhId = generateUuidV7();
    const localSecret = generateWebhookSecret();
    const initialDeliveryId = generateUuidV7();

    try {
      await pool.execute(
        `INSERT INTO webhooks (id, organisation_id, url, secret, events_json, is_active, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          localWhId,
          orgAId,
          `http://127.0.0.1:${port}/webhook-replay-test`,
          localSecret,
          JSON.stringify(['claim.payment_recorded']),
          adminAId,
          now,
          now,
        ],
      );

      // Seed failed original delivery
      await pool.execute(
        `INSERT INTO webhook_deliveries
           (id, organisation_id, webhook_id, event_type, payload_json, attempt_count, status, last_http_status, last_error, created_at)
         VALUES (?, ?, ?, 'claim.payment_recorded', ?, 6, 'FAILED', 500, 'HTTP 500: initial outage', ?)`,
        [
          initialDeliveryId,
          orgAId,
          localWhId,
          JSON.stringify({
            id: initialDeliveryId,
            event: 'claim.payment_recorded',
            occurredAt: now.toISOString(),
            organisationId: orgAId,
            data: { claimReference: 'CLM-REPLAY-1', paymentAmount: '250.00' },
          }),
          now,
        ],
      );

      // Receiver now returns 200 OK
      respondWith500 = false;

      // Temporarily allow private networks in this test-runner process only to call createApp() replay route
      const { getEnv } = await import('../../src/config/env.js');
      const envObj = getEnv() as { WEBHOOK_ALLOW_PRIVATE_NETWORKS: boolean };
      const prevAllowPrivate = envObj.WEBHOOK_ALLOW_PRIVATE_NETWORKS;
      envObj.WEBHOOK_ALLOW_PRIVATE_NETWORKS = true;

      let replayedDeliveryId = '';
      try {
        const app = createApp();
        const replayRes = await request(app)
          .post(`/api/v1/webhooks/${localWhId}/deliveries/${initialDeliveryId}/replay`)
          .set('Authorization', `Bearer ${adminAToken}`);

        expect(replayRes.status).toBe(202);
        const body = replayRes.body as { delivery: WebhookDeliveryDto };
        replayedDeliveryId = body.delivery.id;
        expect(replayedDeliveryId).not.toBe(initialDeliveryId);
        expect(body.delivery.eventType).toBe('claim.payment_recorded');
        expect(body.delivery.payload.replayedFromDeliveryId).toBe(initialDeliveryId);
      } finally {
        envObj.WEBHOOK_ALLOW_PRIVATE_NETWORKS = prevAllowPrivate;
      }

      // Wait for local worker to deliver (if live worker picked it up and failed SSRF first, re-enqueue directly to local worker? No — live worker runs in separate container on same queue!
      // Instead, wait briefly; if live worker picked it up with SSRF_BLOCKED, verify why and avoid race!)
      const finalRow = await (async () => {
        const started = Date.now();
        while (Date.now() - started < 8_000) {
          const [rows] = await pool.execute<DeliveryStatusRow[]>(
            `SELECT id, status, attempt_count, last_http_status, last_error
             FROM webhook_deliveries WHERE id = ? LIMIT 1`,
            [replayedDeliveryId],
          );
          if (rows[0] && (rows[0].status === 'DELIVERED' || rows[0].status === 'FAILED')) {
            return rows[0];
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('Timed out waiting for replay delivery');
      })();

      if (finalRow.status === 'FAILED' && finalRow.last_error?.includes('SSRF')) {
        // Live docker worker (WEBHOOK_ALLOW_PRIVATE_NETWORKS=false) raced and picked up the shared queue job;
        // verify delivery explicitly on an isolated local queue so HMAC signing + HTTP 200 delivery is deterministically proven.
        const { Queue } = await import('bullmq');
        const { getBullMqConnectionOptions } = await import('../../src/infra/redis.js');
        const isolatedQueueName = `webhook-replay-isolated-${runSuffix}`;
        const isolatedQueue = new Queue(isolatedQueueName, {
          connection: getBullMqConnectionOptions(),
        });
        const isolatedWorker = createWebhookDeliveryWorker('test-def2-isolated', {
          queueName: isolatedQueueName,
          allowPrivateNetworks: true,
          retryDelaysMs: [50],
          timeoutMs: 3_000,
        });
        try {
          await pool.execute(
            `UPDATE webhook_deliveries SET status = 'PENDING', attempt_count = 0, last_error = NULL WHERE id = ?`,
            [replayedDeliveryId],
          );
          await enqueueWebhookDeliveryJob(
            {
              deliveryId: replayedDeliveryId,
              webhookId: localWhId,
              organisationId: orgAId,
              eventType: 'claim.payment_recorded',
            },
            isolatedQueue,
          );
          const delivered = await waitForDeliveryStatus(replayedDeliveryId, 'DELIVERED');
          expect(delivered.last_http_status).toBe(200);
        } finally {
          await isolatedWorker.close();
          await isolatedQueue.obliterate({ force: true }).catch(() => {});
          await isolatedQueue.close();
        }
      } else {
        expect(finalRow.status).toBe('DELIVERED');
        expect(finalRow.last_http_status).toBe(200);
      }

      // Verify received HTTP webhook had valid HMAC-SHA256 signature & replay metadata
      const matchedReq = received.find((r) => r.deliveryId === replayedDeliveryId);
      expect(matchedReq).toBeDefined();
      expect(matchedReq!.event).toBe('claim.payment_recorded');
      expect(matchedReq!.signature).toBe(computeWebhookSignature(localSecret, matchedReq!.rawBody));
      const parsedBody = JSON.parse(matchedReq!.rawBody) as Record<string, unknown>;
      expect(parsedBody.replayedFromDeliveryId).toBe(initialDeliveryId);
      expect(matchedReq!.rawBody).not.toContain('policyholderDob');

      // Verify original FAILED delivery row stayed intact
      const [origCheck] = await pool.execute<DeliveryStatusRow[]>(
        `SELECT id, status, attempt_count, last_http_status, last_error FROM webhook_deliveries WHERE id = ?`,
        [initialDeliveryId],
      );
      expect(origCheck[0]!.status).toBe('FAILED');
      expect(origCheck[0]!.attempt_count).toBe(6);

      // Verify audit log WEBHOOK_DELIVERY_REPLAYED recorded
      const [auditRows] = await pool.execute<AuditActionRow[]>(
        `SELECT id, action, entity_type, entity_id, changes_json
         FROM audit_logs
         WHERE organisation_id = ? AND entity_type = 'WEBHOOK' AND entity_id = ? AND action = 'WEBHOOK_DELIVERY_REPLAYED'`,
        [orgAId, localWhId],
      );
      expect(auditRows.length).toBeGreaterThanOrEqual(1);
    } finally {
      await localWorker.close();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    }
  });

  it('DEF-3: lists failed PDF extractions (Admin only, index-backed) and retries FAILED -> PENDING -> COMPLETED through live worker despite BullMQ jobId retention', async () => {
    const pool = getDbPool();

    // 1. Upload corrupted PDF (starts with %PDF- so upload succeeds, pdfjs-dist permanently fails -> extraction_status = FAILED)
    const corruptPdf = Buffer.from('%PDF-1.4\n%%% corrupted body %%% not a valid pdf', 'latin1');
    const uploadRes = await uploadClaimThroughNginx(adminAToken, corruptPdf, 'corrupt-def3.pdf');
    expect(uploadRes.status).toBe(201);
    const { claim: created } = (await uploadRes.json()) as { claim: ClaimSummaryDto };

    // Wait for live worker container to mark FAILED
    const failedClaim = await waitForClaimExtractionStatus(adminAToken, created.id, 'FAILED', 2);
    expect(failedClaim.extractionStatus).toBe('FAILED');
    expect(failedClaim.extractionError).toBeTruthy();

    // 2. RBAC & Tenant isolation on GET /api/v1/claims/extraction-failures
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/claims/extraction-failures`, {
          headers: { Authorization: `Bearer ${handlerAToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/claims/extraction-failures`, {
          headers: { Authorization: `Bearer ${adjusterAToken}` },
        })
      ).status,
    ).toBe(403);

    const orgBListRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/extraction-failures`, {
      headers: { Authorization: `Bearer ${adminBToken}` },
    });
    expect(orgBListRes.status).toBe(200);
    const orgBList = (await orgBListRes.json()) as {
      data: ExtractionFailureItem[];
      totalCount: number;
    };
    expect(orgBList.data.some((c) => c.id === created.id)).toBe(false);

    const orgAListRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/extraction-failures`, {
      headers: { Authorization: `Bearer ${adminAToken}` },
    });
    expect(orgAListRes.status).toBe(200);
    const orgAList = (await orgAListRes.json()) as {
      data: ExtractionFailureItem[];
      totalCount: number;
    };
    expect(orgAList.totalCount).toBeGreaterThanOrEqual(1);
    const listed = orgAList.data.find((c) => c.id === created.id);
    expect(listed).toBeDefined();
    expect(listed!.sourcePdfFilename).toBe('corrupt-def3.pdf');
    expect(listed!.extractionError).toBeTruthy();
    expect(JSON.stringify(listed)).not.toContain('policyholderDob');

    // Verify MySQL EXPLAIN considers idx_claims_org_extraction_updated and never performs a full table scan
    const [explainRows] = await pool.execute<RowDataPacket[]>(
      `EXPLAIN SELECT id FROM claims WHERE organisation_id = ? AND extraction_status = 'FAILED' ORDER BY updated_at DESC, id DESC LIMIT 25`,
      [orgAId],
    );
    expect(String(explainRows[0]?.possible_keys ?? '')).toContain('idx_claims_org_extraction_updated');
    expect(String(explainRows[0]?.type ?? '')).not.toBe('ALL');

    // 3. RBAC, cross-org 404, and 409 VERSION_CONFLICT on POST /api/v1/claims/:id/retry-extraction
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/claims/${created.id}/retry-extraction`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${handlerAToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedVersion: failedClaim.version }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${NGINX_BASE_URL}/api/v1/claims/${created.id}/retry-extraction`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminBToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedVersion: failedClaim.version }),
        })
      ).status,
    ).toBe(404);

    const staleConflictRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims/${created.id}/retry-extraction`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: 1 }), // stale! failedClaim.version >= 2
      },
    );
    expect(staleConflictRes.status).toBe(409);
    const conflictBody = (await staleConflictRes.json()) as {
      error: { code: string };
      currentClaim?: ClaimDetailDto;
    };
    expect(conflictBody.error.code).toBe('VERSION_CONFLICT');
    expect(conflictBody.currentClaim?.id).toBe(created.id);

    // 4. Replace S3 object with valid sample-1.pdf (simulating repaired/transient failure) and retry!
    const [s3Rows] = await pool.execute<S3KeyRow[]>(
      `SELECT source_pdf_s3_key FROM claims WHERE id = ? LIMIT 1`,
      [created.id],
    );
    const s3Key = s3Rows[0]!.source_pdf_s3_key;
    const validSample1 = resolveSamplePdf('sample-1.pdf');
    await putObjectBuffer(s3Key, validSample1, 'application/pdf');

    const retryRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${created.id}/retry-extraction`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: failedClaim.version }),
    });
    expect(retryRes.status).toBe(202);
    const retryBody = (await retryRes.json()) as { claim: ClaimDetailDto };
    expect(retryBody.claim.extractionStatus).toBe('PENDING');
    expect(retryBody.claim.extractionError).toBeNull();
    expect(retryBody.claim.version).toBe(failedClaim.version + 1);

    // Wait for live worker to process the version-scoped BullMQ retry job -> COMPLETED with sample-1.pdf values
    const completedClaim = await waitForClaimExtractionStatus(
      adminAToken,
      created.id,
      'COMPLETED',
      failedClaim.version + 2,
    );
    expect(completedClaim.extractionStatus).toBe('COMPLETED');
    expect(completedClaim.policyNumberValue).toBe('HH-3318402');
    expect(completedClaim.policyholderNameValue).toBe('Helen Marsh');
    expect(completedClaim.amountClaimed).toBe('2145.00');

    // Claim is no longer listed in /extraction-failures
    const afterListRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/extraction-failures`, {
      headers: { Authorization: `Bearer ${adminAToken}` },
    });
    const afterList = (await afterListRes.json()) as { data: ExtractionFailureItem[] };
    expect(afterList.data.some((c) => c.id === created.id)).toBe(false);

    // Retrying a COMPLETED claim returns 422 EXTRACTION_NOT_FAILED
    const retryCompletedRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims/${created.id}/retry-extraction`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: completedClaim.version }),
      },
    );
    expect(retryCompletedRes.status).toBe(422);
    expect(((await retryCompletedRes.json()) as { error: { code: string } }).error.code).toBe(
      'EXTRACTION_NOT_FAILED',
    );

    // Verify CLAIM_EXTRACTION_RETRIED audit log exists
    const [auditRows] = await pool.execute<AuditActionRow[]>(
      `SELECT id, action, entity_type, entity_id, changes_json
       FROM audit_logs
       WHERE organisation_id = ? AND entity_type = 'CLAIM' AND entity_id = ? AND action = 'CLAIM_EXTRACTION_RETRIED'`,
      [orgAId, created.id],
    );
    expect(auditRows.length).toBe(1);

    // Missing S3 PDF returns 422 SOURCE_PDF_MISSING
    const missingPdfClaimRes = await uploadClaimThroughNginx(
      adminAToken,
      corruptPdf,
      'missing-s3-def3.pdf',
    );
    expect(missingPdfClaimRes.status).toBe(201);
    const { claim: missingClaim } = (await missingPdfClaimRes.json()) as { claim: ClaimSummaryDto };
    const missingFailed = await waitForClaimExtractionStatus(
      adminAToken,
      missingClaim.id,
      'FAILED',
      2,
    );
    const [missingS3Rows] = await pool.execute<S3KeyRow[]>(
      `SELECT source_pdf_s3_key FROM claims WHERE id = ? LIMIT 1`,
      [missingClaim.id],
    );
    await deleteObjectQuietly(missingS3Rows[0]!.source_pdf_s3_key);
    const missingRetryRes = await fetch(
      `${NGINX_BASE_URL}/api/v1/claims/${missingClaim.id}/retry-extraction`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: missingFailed.version }),
      },
    );
    expect(missingRetryRes.status).toBe(422);
    expect(((await missingRetryRes.json()) as { error: { code: string } }).error.code).toBe(
      'SOURCE_PDF_MISSING',
    );
  });

  it('DEF-4: exposes Prometheus /metrics via Nginx, api-1, api-2, and worker :3001 with normalized routes and BullMQ/worker metrics', async () => {
    // Generate traffic with UUID path params + an unmatched 404 route on both api-1 and api-2
    const fakeUuid = generateUuidV7();
    await fetch(`${API_1_URL}/api/v1/claims/${fakeUuid}`, {
      headers: { Authorization: `Bearer ${adminAToken}` },
    });
    await fetch(`${API_2_URL}/api/v1/claims/${fakeUuid}`, {
      headers: { Authorization: `Bearer ${adminAToken}` },
    });
    await fetch(`${API_1_URL}/nonexistent-path-${fakeUuid}`);

    // 1. Scrape through Nginx (/metrics)
    const nginxMetricsRes = await fetch(`${NGINX_BASE_URL}/metrics`);
    expect(nginxMetricsRes.status).toBe(200);
    expect(nginxMetricsRes.headers.get('content-type') ?? '').toContain('text/plain');
    const nginxText = await nginxMetricsRes.text();

    // Standard Node.js process/runtime metrics
    expect(nginxText).toContain('process_cpu_');
    expect(nginxText).toContain('nodejs_eventloop_lag_');
    // HTTP request counter & histogram with normalized templates (zero raw UUIDs!)
    expect(nginxText).toContain('heron_claims_http_requests_total');
    expect(nginxText).toContain('heron_claims_http_request_duration_seconds_bucket');
    expect(nginxText).not.toContain(fakeUuid);
    // Socket.IO active connections gauge
    expect(nginxText).toContain('heron_claims_socketio_connections_active');
    // BullMQ queue depth gauges across all 4 required queues
    expect(nginxText).toContain('heron_claims_bullmq_queue_jobs');
    expect(nginxText).toContain('queue="pdf-extraction"');
    expect(nginxText).toContain('queue="email-notification"');
    expect(nginxText).toContain('queue="webhook-delivery"');
    expect(nginxText).toContain('queue="csv-export"');
    // Cluster-wide worker job totals
    expect(nginxText).toContain('heron_claims_worker_jobs_cluster_total');

    // 2. Scrape api-1 directly and verify normalized route + __unmatched__ label
    const api1Res = await fetch(`${API_1_URL}/metrics`);
    expect(api1Res.status).toBe(200);
    const api1Text = await api1Res.text();
    expect(api1Text).toContain('route="/api/v1/claims/:id"');
    expect(api1Text).toContain('route="__unmatched__"');
    expect(api1Text).not.toContain(fakeUuid);

    // 3. Scrape internal worker :3001/metrics
    const workerRes = await fetch(WORKER_METRICS_URL);
    expect(workerRes.status).toBe(200);
    expect(workerRes.headers.get('content-type') ?? '').toContain('text/plain');
    const workerText = await workerRes.text();
    expect(workerText).toContain('service="worker"');
    expect(workerText).toContain('heron_claims_worker_jobs_total');
    expect(workerText).toContain('heron_claims_worker_job_duration_seconds_bucket');
    expect(workerText).toContain('heron_claims_bullmq_queue_jobs');
    // DEF-3 just ran real pdf-extraction jobs in worker -> completed count should be >= 1
    expect(workerText).toMatch(
      /heron_claims_worker_jobs_total\{[^}]*queue="pdf-extraction",status="completed"[^}]*\}\s+[1-9]/,
    );

    // 4. Confirm existing Nginx routes remain completely unaffected
    expect((await fetch(`${NGINX_BASE_URL}/health/live`)).status).toBe(200);
    expect((await fetch(`${NGINX_BASE_URL}/health/ready`)).status).toBe(200);
    expect((await fetch(`${NGINX_BASE_URL}/openapi.json`)).status).toBe(200);
    expect((await fetch(`${NGINX_BASE_URL}/docs/`)).status).toBe(200);
    expect((await fetch(`${NGINX_BASE_URL}/admin/extraction-failures`)).status).toBe(200);
  });
});
