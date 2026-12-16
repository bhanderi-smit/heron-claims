import fs from 'node:fs';
import path from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/api/auth/password.js';
import type { ClaimActiveViewerDto, ClaimDetailDto, ClaimSummaryDto } from '../../src/domain/claimDto.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeQueues } from '../../src/infra/queues.js';
import { closeRedisClient, getRedisClient } from '../../src/infra/redis.js';
import { closeS3Client, deleteObjectQuietly } from '../../src/infra/s3.js';
import { closeRealtimeEmitter, type ClaimEventPayload } from '../../src/realtime/events.js';
import { presenceRedisKey } from '../../src/realtime/presence.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';
const API_1_URL = process.env.API_1_URL ?? 'http://api-1:3000';
const API_2_URL = process.env.API_2_URL ?? 'http://api-2:3000';

interface S3KeyRow extends RowDataPacket {
  source_pdf_s3_key: string;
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

async function login(baseUrl: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

function connectSocket(baseUrl: string, token?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioClient(baseUrl, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      reconnection: false,
      timeout: 5000,
      ...(token ? { auth: { token } } : {}),
    });

    const onConnect = () => {
      cleanup();
      resolve(socket);
    };
    const onError = (err: Error) => {
      cleanup();
      socket.disconnect();
      reject(err);
    };
    const cleanup = () => {
      socket.off('connect', onConnect);
      socket.off('connect_error', onError);
    };

    socket.on('connect', onConnect);
    socket.on('connect_error', onError);
  });
}

function waitForEvent<T>(
  socket: Socket,
  eventName: string,
  predicate: (payload: T) => boolean = () => true,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handler);
      reject(new Error(`Timed out waiting for Socket.IO event "${eventName}"`));
    }, timeoutMs);

    const handler = (payload: T) => {
      if (predicate(payload)) {
        clearTimeout(timer);
        socket.off(eventName, handler);
        resolve(payload);
      }
    };

    socket.on(eventName, handler);
  });
}

function joinClaimRoom(
  socket: Socket,
  claimId: string,
): Promise<{ ok: boolean; error?: string; viewers?: ClaimActiveViewerDto[] }> {
  return new Promise((resolve) => {
    socket.emit(
      'claim:join',
      { claimId },
      (ack: { ok: boolean; error?: string; viewers?: ClaimActiveViewerDto[] }) => {
        resolve(ack);
      },
    );
  });
}

describe('M5.2 Integration — Cross-API Socket.IO Redis Adapter, Presence, Role Isolation & 409 Optimistic Locking', () => {
  const runSuffix = generateUuidV7().slice(-8);
  const password = 'TestPassword123!';
  const secretDob = '1984-09-17';

  const org1Id = generateUuidV7();
  const org2Id = generateUuidV7();

  const org1AdminId = generateUuidV7();
  const org1HandlerId = generateUuidV7();
  const org1AdjusterId = generateUuidV7();
  const org1InactiveId = generateUuidV7();
  const org2HandlerId = generateUuidV7();

  const policy1Id = generateUuidV7();
  const adminOnlyRuleId = generateUuidV7();

  let org1AdminToken = '';
  let org1HandlerToken = '';
  let org1AdjusterToken = '';
  let org2HandlerToken = '';

  const openSockets: Socket[] = [];
  const trackSocket = (s: Socket): Socket => {
    openSockets.push(s);
    return s;
  };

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
        `M52 Org 1 ${runSuffix}`,
        `m52-org1-${runSuffix}`,
        now,
        now,
        org2Id,
        `M52 Org 2 ${runSuffix}`,
        `m52-org2-${runSuffix}`,
        now,
        now,
      ],
    );

    const users: Array<[string, string, string, string, string, number]> = [
      [org1AdminId, org1Id, `m52-admin1-${runSuffix}@test.local`, 'M52 Admin One', 'ADMIN', 1],
      [org1HandlerId, org1Id, `m52-handler1-${runSuffix}@test.local`, 'M52 Handler One', 'HANDLER', 1],
      [org1AdjusterId, org1Id, `m52-adj1-${runSuffix}@test.local`, 'M52 Adjuster One', 'ADJUSTER', 1],
      [org1InactiveId, org1Id, `m52-inactive-${runSuffix}@test.local`, 'M52 Inactive', 'HANDLER', 0],
      [org2HandlerId, org2Id, `m52-handler2-${runSuffix}@test.local`, 'M52 Org2 Handler', 'HANDLER', 1],
    ];

    for (const [id, oid, email, fullName, role, isActive] of users) {
      await pool.execute(
        `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'Europe/London', ?, ?, ?)`,
        [id, oid, email, passwordHash, fullName, role, isActive, now, now],
      );
    }

    await pool.execute(
      `INSERT INTO policies (id, organisation_id, policy_number, policyholder_name, policyholder_dob, cover_type, excess_amount, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Realtime Holder', ?, 'HOME', '150.00', ?, ?, ?)`,
      [policy1Id, org1Id, `HH-M52-${runSuffix}`, secretDob, org1HandlerId, now, now],
    );

    // Rule routing FIRE claims exclusively to ALL_ADMINS so we can verify Adjuster room isolation
    await pool.execute(
      `INSERT INTO approval_rules (
         id, organisation_id, name, priority_order, is_active, combinator, conditions_json,
         outcome_type, required_approvals, approver_group_type, approver_user_ids_json,
         priority_level, deny_reason, created_at, updated_at
       ) VALUES (?, ?, 'Fire Admin Only', 1, 1, 'AND', ?, 'REQUIRE_APPROVAL', 1, 'ALL_ADMINS', NULL, 'URGENT', NULL, ?, ?)`,
      [
        adminOnlyRuleId,
        org1Id,
        JSON.stringify([{ field: 'type_of_loss', operator: 'EQUALS', value: 'FIRE' }]),
        now,
        now,
      ],
    );

    org1AdminToken = await login(NGINX_BASE_URL, `m52-admin1-${runSuffix}@test.local`, password);
    org1HandlerToken = await login(NGINX_BASE_URL, `m52-handler1-${runSuffix}@test.local`, password);
    org1AdjusterToken = await login(NGINX_BASE_URL, `m52-adj1-${runSuffix}@test.local`, password);
    org2HandlerToken = await login(NGINX_BASE_URL, `m52-handler2-${runSuffix}@test.local`, password);

    // Ensure test-runner's ioredis client (enableOfflineQueue: false) finishes TCP handshake
    const redis = getRedisClient();
    if (redis.status !== 'ready') {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Redis client ready timeout')), 5000);
        redis.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
        redis.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    }
  }, 30000);

  afterAll(async () => {
    for (const s of openSockets) {
      if (s.connected) s.disconnect();
    }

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

  it('rejects unauthenticated, invalid JWT, and Public API key handshakes; connects cleanly via Nginx', async () => {
    await expect(connectSocket(API_1_URL)).rejects.toThrow();
    await expect(connectSocket(API_1_URL, 'not-a-valid-jwt')).rejects.toThrow();
    await expect(connectSocket(API_1_URL, 'hc_live_0123456789abcdef0123456789abcdef')).rejects.toThrow();

    // Valid JWT connects cleanly through Nginx /socket.io/ upgrade
    const nginxSocket = trackSocket(await connectSocket(NGINX_BASE_URL, org1HandlerToken));
    expect(nginxSocket.connected).toBe(true);
    nginxSocket.disconnect();
  }, 15000);

  it('fans out claim:created, worker claim:extraction_completed, and claim:updated from api-2 -> api-1 (< 1s) without leaking DOB', async () => {
    // Client A (Handler) connects directly to api-1
    const handlerOnApi1 = trackSocket(await connectSocket(API_1_URL, org1HandlerToken));
    // Client B (Org 2 Handler) connects to api-1 to verify tenant isolation
    const org2OnApi1 = trackSocket(await connectSocket(API_1_URL, org2HandlerToken));
    const org2Events: unknown[] = [];
    org2OnApi1.on('claim:created', (e) => org2Events.push(e));
    org2OnApi1.on('claim:updated', (e) => org2Events.push(e));
    org2OnApi1.on('claim:extraction_completed', (e) => org2Events.push(e));

    const createdPromise = waitForEvent<ClaimEventPayload>(handlerOnApi1, 'claim:created');
    const extractedPromise = waitForEvent<ClaimEventPayload>(
      handlerOnApi1,
      'claim:extraction_completed',
      () => true,
      10000,
    );

    // Upload PDF directly to api-2
    const form = new FormData();
    const pdfBuf = resolveSamplePdf('sample-1.pdf');
    form.append('file', new Blob([new Uint8Array(pdfBuf)], { type: 'application/pdf' }), 'sample-1.pdf');

    const uploadStart = Date.now();
    const uploadRes = await fetch(`${API_2_URL}/api/v1/claims`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1HandlerToken}` },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    expect(uploadRes.headers.get('x-instance-id')).toBe('api-2');
    const { claim: uploaded } = (await uploadRes.json()) as { claim: ClaimSummaryDto };

    // 1. Cross-API claim:created arrives on api-1 in < 1s
    const createdEvent = await createdPromise;
    expect(Date.now() - uploadStart).toBeLessThan(1500);
    expect(createdEvent.claimId).toBe(uploaded.id);
    expect(createdEvent.eventKind).toBe('CREATED');
    expect(JSON.stringify(createdEvent)).not.toContain('policyholderDob');
    expect(JSON.stringify(createdEvent)).not.toContain(secretDob);

    // 2. Worker emits claim:extraction_completed via @socket.io/redis-emitter -> arrives on api-1
    const extractedEvent = await extractedPromise;
    expect(extractedEvent.claimId).toBe(uploaded.id);
    expect(extractedEvent.extractionStatus).toBe('COMPLETED');
    expect(JSON.stringify(extractedEvent)).not.toContain('policyholderDob');
    expect(JSON.stringify(extractedEvent)).not.toContain(secretDob);

    // 3. PATCH directly on api-2 -> claim:updated arrives on api-1 in < 1s
    const updatedPromise = waitForEvent<ClaimEventPayload>(
      handlerOnApi1,
      'claim:updated',
      (p) => p.claimId === uploaded.id && p.eventKind === 'UPDATED',
    );

    const mutateStart = Date.now();
    const patchRes = await fetch(`${API_2_URL}/api/v1/claims/${uploaded.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${org1HandlerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: extractedEvent.version,
        policyId: policy1Id,
        description: 'Cross-API live update test',
      }),
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.headers.get('x-instance-id')).toBe('api-2');

    const updatedEvent = await updatedPromise;
    expect(Date.now() - mutateStart).toBeLessThan(1000);
    expect(updatedEvent.claimId).toBe(uploaded.id);
    expect(updatedEvent.version).toBe(extractedEvent.version + 1);
    expect(JSON.stringify(updatedEvent)).not.toContain('policyholderDob');
    expect(JSON.stringify(updatedEvent)).not.toContain(secretDob);

    // Org 2 socket must have received zero Org 1 events
    await new Promise((r) => setTimeout(r, 200));
    expect(org2Events).toHaveLength(0);

    handlerOnApi1.disconnect();
    org2OnApi1.disconnect();
  }, 20000);

  it('enforces Adjuster room/join isolation, Redis presence deduplication, immediate HDEL on disconnect, and concurrent PATCH 409', async () => {
    const adminOnApi1 = trackSocket(await connectSocket(API_1_URL, org1AdminToken));
    const handlerOnApi2 = trackSocket(await connectSocket(API_2_URL, org1HandlerToken));
    const handlerSecondTab = trackSocket(await connectSocket(API_1_URL, org1HandlerToken));
    const adjusterOnApi1 = trackSocket(await connectSocket(API_1_URL, org1AdjusterToken));
    const org2OnApi2 = trackSocket(await connectSocket(API_2_URL, org2HandlerToken));

    const adjusterReceivedEvents: ClaimEventPayload[] = [];
    adjusterOnApi1.on('claim:created', (e: ClaimEventPayload) => adjusterReceivedEvents.push(e));
    adjusterOnApi1.on('claim:updated', (e: ClaimEventPayload) => adjusterReceivedEvents.push(e));

    // Create Claim A (FIRE -> ALL_ADMINS rule)
    const formA = new FormData();
    formA.append('file', new Blob([new Uint8Array(resolveSamplePdf('sample-1.pdf'))], { type: 'application/pdf' }), 'sample-1.pdf');
    const upA = await fetch(`${NGINX_BASE_URL}/api/v1/claims`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1HandlerToken}` },
      body: formA,
    });
    expect(upA.status).toBe(201);
    const claimAId = ((await upA.json()) as { claim: ClaimSummaryDto }).claim.id;

    // Wait for extraction to finish on Claim A
    let claimA: ClaimDetailDto;
    while (true) {
      const r = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimAId}`, {
        headers: { Authorization: `Bearer ${org1HandlerToken}` },
      });
      claimA = ((await r.json()) as { claim: ClaimDetailDto }).claim;
      if (claimA.extractionStatus === 'COMPLETED') break;
      await new Promise((res) => setTimeout(res, 150));
    }

    // 1. Adjuster and Org 2 CANNOT join a REPORTED claim
    const adjJoinReported = await joinClaimRoom(adjusterOnApi1, claimA.id);
    expect(adjJoinReported.ok).toBe(false);
    expect(adjJoinReported.error).toBe('CLAIM_NOT_FOUND');

    const org2Join = await joinClaimRoom(org2OnApi2, claimA.id);
    expect(org2Join.ok).toBe(false);
    expect(org2Join.error).toBe('CLAIM_NOT_FOUND');

    // Confirm Redis presence hash was NOT created for rejected joins
    const redis = getRedisClient();
    const rawPresenceAfterReject = await redis.hgetall(presenceRedisKey(claimA.id));
    expect(Object.keys(rawPresenceAfterReject)).toHaveLength(0);

    // 2. Patch Claim A to FIRE + link policy + acknowledge -> routed to ALL_ADMINS
    const patchARes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimA.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${org1HandlerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedVersion: claimA.version,
        policyId: policy1Id,
        typeOfLoss: 'FIRE',
      }),
    });
    expect(patchARes.status).toBe(200);
    const patchedA = ((await patchARes.json()) as { claim: ClaimDetailDto }).claim;

    const ackARes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimA.id}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1HandlerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: patchedA.version }),
    });
    expect(ackARes.status).toBe(200);
    const ackedA = ((await ackARes.json()) as { claim: ClaimDetailDto }).claim;
    expect(ackedA.approverGroupType).toBe('ALL_ADMINS');

    // Adjuster STILL cannot join ALL_ADMINS claim and received 0 events for it
    const adjJoinAdmins = await joinClaimRoom(adjusterOnApi1, claimA.id);
    expect(adjJoinAdmins.ok).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(adjusterReceivedEvents.filter((e) => e.claimId === claimA.id)).toHaveLength(0);

    // 3. Create Claim B (WATER_DAMAGE -> default ALL_ADJUSTERS) and verify presence deduplication & immediate disconnect cleanup
    const formB = new FormData();
    formB.append('file', new Blob([new Uint8Array(resolveSamplePdf('sample-1.pdf'))], { type: 'application/pdf' }), 'sample-1.pdf');
    const upB = await fetch(`${NGINX_BASE_URL}/api/v1/claims`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1HandlerToken}` },
      body: formB,
    });
    const claimBId = ((await upB.json()) as { claim: ClaimSummaryDto }).claim.id;

    let claimB: ClaimDetailDto;
    while (true) {
      const r = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimBId}`, {
        headers: { Authorization: `Bearer ${org1HandlerToken}` },
      });
      claimB = ((await r.json()) as { claim: ClaimDetailDto }).claim;
      if (claimB.extractionStatus === 'COMPLETED') break;
      await new Promise((res) => setTimeout(res, 150));
    }

    // Concurrent PATCH with same expectedVersion -> 1 x 200 + 1 x 409 VERSION_CONFLICT without overwriting
    const [pRace1, pRace2] = await Promise.all([
      fetch(`${API_1_URL}/api/v1/claims/${claimB.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${org1HandlerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: claimB.version,
          policyId: policy1Id,
          description: 'Winner A description',
        }),
      }),
      fetch(`${API_2_URL}/api/v1/claims/${claimB.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${org1AdminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: claimB.version,
          policyId: policy1Id,
          description: 'Winner B description',
        }),
      }),
    ]);

    expect([pRace1.status, pRace2.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const winnerRes = pRace1.status === 200 ? pRace1 : pRace2;
    const loserRes = pRace1.status === 409 ? pRace1 : pRace2;
    const winnerClaim = ((await winnerRes.json()) as { claim: ClaimDetailDto }).claim;
    const loserBody = (await loserRes.json()) as {
      error: { code: string };
      currentClaim: ClaimDetailDto;
    };
    expect(loserBody.error.code).toBe('VERSION_CONFLICT');
    expect(loserBody.currentClaim.version).toBe(winnerClaim.version);
    expect(loserBody.currentClaim.description).toBe(winnerClaim.description);

    // Acknowledge Claim B -> ALL_ADJUSTERS -> Adjuster on api-1 receives live claim:updated!
    const adjEventPromise = waitForEvent<ClaimEventPayload>(
      adjusterOnApi1,
      'claim:updated',
      (e) => e.claimId === claimB.id && e.status === 'IN_ASSESSMENT',
    );
    const ackBRes = await fetch(`${API_2_URL}/api/v1/claims/${claimB.id}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${org1HandlerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion: winnerClaim.version }),
    });
    expect(ackBRes.status).toBe(200);
    const adjEvent = await adjEventPromise;
    expect(adjEvent.approverGroupType).toBe('ALL_ADJUSTERS');

    // Join Claim B with: Admin (api-1), Handler tab 1 (api-2), Handler tab 2 (api-1), and Adjuster (api-1)
    const j1 = await joinClaimRoom(adminOnApi1, claimB.id);
    const j2 = await joinClaimRoom(handlerOnApi2, claimB.id);
    const j3 = await joinClaimRoom(handlerSecondTab, claimB.id);
    const j4 = await joinClaimRoom(adjusterOnApi1, claimB.id);

    expect(j1.ok).toBe(true);
    expect(j2.ok).toBe(true);
    expect(j3.ok).toBe(true);
    expect(j4.ok).toBe(true);
    // 4 sockets, 3 distinct users (Handler deduplicated across 2 tabs!)
    expect(j4.viewers?.map((v) => v.userId).sort()).toEqual(
      [org1AdminId, org1HandlerId, org1AdjusterId].sort(),
    );

    // REST GET /api/v1/claims/:id also returns live activeViewers from Redis
    const detailWithViewersRes = await fetch(`${NGINX_BASE_URL}/api/v1/claims/${claimB.id}`, {
      headers: { Authorization: `Bearer ${org1AdminToken}` },
    });
    expect(detailWithViewersRes.status).toBe(200);
    const detailWithViewers = ((await detailWithViewersRes.json()) as { claim: ClaimDetailDto }).claim;
    expect(detailWithViewers.activeViewers).toHaveLength(3);

    // Disconnect Handler tab 2 -> Handler STILL present via tab 1
    const afterOneTabDisconnect = waitForEvent<{ claimId: string; viewers: ClaimActiveViewerDto[] }>(
      adminOnApi1,
      'claim:presence_updated',
      (p) => p.claimId === claimB.id,
    );
    handlerSecondTab.disconnect();
    const pAfterOne = await afterOneTabDisconnect;
    expect(pAfterOne.viewers).toHaveLength(3);

    // Disconnect Adjuster -> immediately HDEL'd (< 1s, without waiting for 45s TTL) & broadcast to Admin on api-1
    const afterAdjDisconnect = waitForEvent<{ claimId: string; viewers: ClaimActiveViewerDto[] }>(
      adminOnApi1,
      'claim:presence_updated',
      (p) => p.claimId === claimB.id && !p.viewers.some((v) => v.userId === org1AdjusterId),
      2000,
    );
    const discStart = Date.now();
    adjusterOnApi1.disconnect();
    const pAfterAdj = await afterAdjDisconnect;
    expect(Date.now() - discStart).toBeLessThan(1500);
    expect(pAfterAdj.viewers.map((v) => v.userId).sort()).toEqual(
      [org1AdminId, org1HandlerId].sort(),
    );

    // Verify Redis hash has only the 2 remaining sockets (Admin + Handler tab 1)
    const remainingHash = await redis.hgetall(presenceRedisKey(claimB.id));
    expect(Object.keys(remainingHash)).toHaveLength(2);

    adminOnApi1.disconnect();
    handlerOnApi2.disconnect();
    org2OnApi2.disconnect();
  }, 25000);
});
