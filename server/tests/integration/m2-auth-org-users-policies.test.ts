import type { RowDataPacket } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { hashPassword } from '../../src/api/auth/password.js';
import { DOB_MASKED_PLACEHOLDER } from '../../src/domain/policyDto.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client } from '../../src/infra/s3.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';

interface AuditRow extends RowDataPacket {
  id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  actor_type: string;
  actor_user_id: string | null;
  changes_json: string | Record<string, unknown>;
}

interface PolicyDobRow extends RowDataPacket {
  policyholder_dob: string;
  excess_amount: string;
}

function parseJsonColumn(val: string | Record<string, unknown>): Record<string, unknown> {
  return typeof val === 'string' ? (JSON.parse(val) as Record<string, unknown>) : val;
}

describe('M2.1 + M2.2 Integration — Auth, Tenant Isolation, Org Settings, Users & Policies DOB Redaction', () => {
  const app = createApp();
  const runSuffix = generateUuidV7().slice(-8);

  const org1Id = generateUuidV7();
  const org2Id = generateUuidV7();

  const org1AdminId = generateUuidV7();
  const org1HandlerId = generateUuidV7();
  const org1AdjusterId = generateUuidV7();
  const org1InactiveId = generateUuidV7();

  const org2AdminId = generateUuidV7();
  const org2HandlerId = generateUuidV7();

  const org1AdminEmail = `m2-admin1-${runSuffix}@example.test`;
  const org1HandlerEmail = `m2-handler1-${runSuffix}@example.test`;
  const org1AdjusterEmail = `m2-adjuster1-${runSuffix}@example.test`;
  const org1InactiveEmail = `m2-inactive1-${runSuffix}@example.test`;
  const org2AdminEmail = `m2-admin2-${runSuffix}@example.test`;
  const org2HandlerEmail = `m2-handler2-${runSuffix}@example.test`;
  const password = 'TestPassword123!';

  let org1AdminToken = '';
  let org1HandlerToken = '';
  let org1AdjusterToken = '';
  let org2AdminToken = '';
  let org2HandlerToken = '';

  let org1PolicyId = '';
  let org2PolicyId = '';

  beforeAll(async () => {
    const pool = getDbPool();
    const passwordHash = await hashPassword(password);
    const now = new Date();

    await pool.execute(
      `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
       VALUES
         (?, 'M2 Test Org One', ?, 'Europe/London', 'GBP', 5, ?, ?),
         (?, 'M2 Test Org Two', ?, 'America/New_York', 'USD', 3, ?, ?)`,
      [org1Id, `m2-org1-${runSuffix}`, now, now, org2Id, `m2-org2-${runSuffix}`, now, now],
    );

    await pool.execute(
      `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
       VALUES
         (?, ?, ?, ?, 'Org1 Admin', 'ADMIN', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'Org1 Handler', 'HANDLER', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'Org1 Adjuster', 'ADJUSTER', 'Europe/London', 1, ?, ?),
         (?, ?, ?, ?, 'Org1 Inactive', 'HANDLER', 'Europe/London', 0, ?, ?),
         (?, ?, ?, ?, 'Org2 Admin', 'ADMIN', 'America/New_York', 1, ?, ?),
         (?, ?, ?, ?, 'Org2 Handler', 'HANDLER', 'America/New_York', 1, ?, ?)`,
      [
        org1AdminId, org1Id, org1AdminEmail, passwordHash, now, now,
        org1HandlerId, org1Id, org1HandlerEmail, passwordHash, now, now,
        org1AdjusterId, org1Id, org1AdjusterEmail, passwordHash, now, now,
        org1InactiveId, org1Id, org1InactiveEmail, passwordHash, now, now,
        org2AdminId, org2Id, org2AdminEmail, passwordHash, now, now,
        org2HandlerId, org2Id, org2HandlerEmail, passwordHash, now, now,
      ],
    );
  });

  afterAll(async () => {
    const pool = getDbPool();
    await pool.execute(`DELETE FROM audit_logs WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM policies WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM users WHERE organisation_id IN (?, ?)`, [org1Id, org2Id]);
    await pool.execute(`DELETE FROM organisations WHERE id IN (?, ?)`, [org1Id, org2Id]);

    await Promise.allSettled([closeDbPool(), closeRedisClient()]);
    closeS3Client();
  });

  describe('M2.1 — Auth, JWT, Multi-API & Tenant Middleware', () => {
    it('authenticates valid users, rejects invalid credentials and inactive accounts with 401', async () => {
      const adminRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: org1AdminEmail.toUpperCase(), password });

      expect(adminRes.status).toBe(200);
      expect(typeof adminRes.body.token).toBe('string');
      expect(adminRes.body.user).toMatchObject({
        id: org1AdminId,
        organisationId: org1Id,
        email: org1AdminEmail,
        role: 'ADMIN',
        timezone: 'Europe/London',
        isActive: true,
      });
      expect(adminRes.body.user.passwordHash).toBeUndefined();
      expect(adminRes.body.user.password_hash).toBeUndefined();
      org1AdminToken = adminRes.body.token as string;

      // Sign in other roles
      const h1 = await request(app).post('/api/v1/auth/login').send({ email: org1HandlerEmail, password });
      expect(h1.status).toBe(200);
      org1HandlerToken = h1.body.token as string;

      const a1 = await request(app).post('/api/v1/auth/login').send({ email: org1AdjusterEmail, password });
      expect(a1.status).toBe(200);
      org1AdjusterToken = a1.body.token as string;

      const adm2 = await request(app).post('/api/v1/auth/login').send({ email: org2AdminEmail, password });
      expect(adm2.status).toBe(200);
      org2AdminToken = adm2.body.token as string;

      const h2 = await request(app).post('/api/v1/auth/login').send({ email: org2HandlerEmail, password });
      expect(h2.status).toBe(200);
      org2HandlerToken = h2.body.token as string;

      // Wrong password
      const badPass = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: org1AdminEmail, password: 'WrongPassword!' });
      expect(badPass.status).toBe(401);

      // Unknown email
      const badUser = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'does-not-exist@example.test', password });
      expect(badUser.status).toBe(401);

      // Inactive user
      const inactiveRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: org1InactiveEmail, password });
      expect(inactiveRes.status).toBe(401);
      expect(inactiveRes.body.error.code).toBe('ACCOUNT_INACTIVE');
    });

    it('enforces Bearer JWT on /auth/me, rejects API keys on /api/v1/*, and works across api-1 & api-2 via Nginx', async () => {
      const unauth = await request(app).get('/api/v1/auth/me');
      expect(unauth.status).toBe(401);

      const apiKeyAttempt = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', 'Bearer hc_live_0123456789abcdef0123456789abcdef');
      expect(apiKeyAttempt.status).toBe(401);

      const meRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${org1HandlerToken}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.id).toBe(org1HandlerId);
      expect(meRes.body.organisation.id).toBe(org1Id);

      // Verify JWT works seamlessly across both api-1 and api-2 behind Nginx (concurrent burst exercises least_conn even under parallel Vitest load)
      const seenInstances = new Set<string>();
      for (let wave = 0; wave < 3 && seenInstances.size < 2; wave++) {
        const responses = await Promise.all(
          Array.from({ length: 8 }, () =>
            fetch(`${NGINX_BASE_URL}/api/v1/auth/me`, {
              headers: { Authorization: `Bearer ${org1AdminToken}` },
            }).then(async (res) => ({
              status: res.status,
              instanceId: res.headers.get('x-instance-id'),
              body: (await res.json()) as { user: { id: string } },
            })),
          ),
        );
        for (const r of responses) {
          expect(r.status).toBe(200);
          if (r.instanceId) seenInstances.add(r.instanceId);
          expect(r.body.user.id).toBe(org1AdminId);
        }
      }
      expect(seenInstances.has('api-1')).toBe(true);
      expect(seenInstances.has('api-2')).toBe(true);
    });
  });

  describe('M2.1 — Organisation Settings & Users CRUD', () => {
    it('enforces ADMIN-only writes on PATCH /organisation, validates bounds (1..60), and logs audit_logs', async () => {
      // Non-admin read succeeds, write fails with 403
      const handlerGet = await request(app)
        .get('/api/v1/organisation')
        .set('Authorization', `Bearer ${org1HandlerToken}`);
      expect(handlerGet.status).toBe(200);
      expect(handlerGet.body.organisation.id).toBe(org1Id);

      const handlerPatch = await request(app)
        .patch('/api/v1/organisation')
        .set('Authorization', `Bearer ${org1HandlerToken}`)
        .send({ acknowledgementBusinessDays: 7 });
      expect(handlerPatch.status).toBe(403);

      const adjusterPatch = await request(app)
        .patch('/api/v1/organisation')
        .set('Authorization', `Bearer ${org1AdjusterToken}`)
        .send({ acknowledgementBusinessDays: 7 });
      expect(adjusterPatch.status).toBe(403);

      // Validation boundaries: 0 and 61 must fail with 400
      const zeroDays = await request(app)
        .patch('/api/v1/organisation')
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({ acknowledgementBusinessDays: 0 });
      expect(zeroDays.status).toBe(400);

      const sixtyOneDays = await request(app)
        .patch('/api/v1/organisation')
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({ acknowledgementBusinessDays: 61 });
      expect(sixtyOneDays.status).toBe(400);

      const badTz = await request(app)
        .patch('/api/v1/organisation')
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({ timezone: 'Not/A_Timezone' });
      expect(badTz.status).toBe(400);

      // Valid update persists and writes audit_logs (ORGANISATION)
      const validPatch = await request(app)
        .patch('/api/v1/organisation')
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({
          timezone: 'Europe/Dublin',
          currency: 'eur',
          acknowledgementBusinessDays: 10,
        });
      expect(validPatch.status).toBe(200);
      expect(validPatch.body.organisation).toMatchObject({
        id: org1Id,
        timezone: 'Europe/Dublin',
        currency: 'EUR',
        acknowledgementBusinessDays: 10,
      });

      const pool = getDbPool();
      const [audits] = await pool.execute<AuditRow[]>(
        `SELECT id, entity_type, entity_id, action, actor_type, actor_user_id, changes_json
         FROM audit_logs
         WHERE organisation_id = ? AND entity_type = 'ORGANISATION' AND action = 'ORGANISATION_UPDATED'`,
        [org1Id],
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]?.actor_type).toBe('USER');
      expect(audits[0]?.actor_user_id).toBe(org1AdminId);
      const changes = parseJsonColumn(audits[0]!.changes_json);
      expect(changes).toEqual({
        before: { timezone: 'Europe/London', currency: 'GBP', acknowledgementBusinessDays: 5 },
        after: { timezone: 'Europe/Dublin', currency: 'EUR', acknowledgementBusinessDays: 10 },
      });
    });

    it('enforces ADMIN-only /users CRUD, tenant 404 isolation, self-deactivation guard, and immediate deactivation', async () => {
      // Non-admins get 403
      expect(
        (await request(app).get('/api/v1/users').set('Authorization', `Bearer ${org1HandlerToken}`)).status,
      ).toBe(403);
      expect(
        (await request(app).get('/api/v1/users').set('Authorization', `Bearer ${org1AdjusterToken}`)).status,
      ).toBe(403);

      // Admin creates a new Handler (even if malicious organisationId is supplied, JWT org wins)
      const createdEmail = `m2-newhandler-${runSuffix}@example.test`;
      const createRes = await request(app)
        .post('/api/v1/users')
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({
          organisationId: org2Id, // must be ignored!
          email: createdEmail,
          password: 'NewUserPass123!',
          fullName: 'Created Handler',
          role: 'HANDLER',
          timezone: 'Europe/London',
        });
      expect(createRes.status).toBe(201);
      expect(createRes.body.user.organisationId).toBe(org1Id);
      const newUserId = createRes.body.user.id as string;

      // Duplicate email -> 409
      const dupRes = await request(app)
        .post('/api/v1/users')
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({
          email: createdEmail,
          password: 'NewUserPass123!',
          fullName: 'Dup User',
          role: 'HANDLER',
        });
      expect(dupRes.status).toBe(409);

      // New Handler can log in
      const loginNew = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: createdEmail, password: 'NewUserPass123!' });
      expect(loginNew.status).toBe(200);
      const newUserToken = loginNew.body.token as string;

      // Admin cannot deactivate self
      const selfDeact = await request(app)
        .patch(`/api/v1/users/${org1AdminId}`)
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({ isActive: false });
      expect(selfDeact.status).toBe(400);
      expect(selfDeact.body.error.code).toBe('CANNOT_DEACTIVATE_SELF');

      // Admin cannot demote last active admin
      const demoteLast = await request(app)
        .patch(`/api/v1/users/${org1AdminId}`)
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({ role: 'HANDLER' });
      expect(demoteLast.status).toBe(400);
      expect(demoteLast.body.error.code).toBe('LAST_ACTIVE_ADMIN');

      // Cross-org PATCH /users/:org2AdminId returns 404 (never 403)
      const crossOrgPatch = await request(app)
        .patch(`/api/v1/users/${org2AdminId}`)
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({ fullName: 'Cross Org Hack' });
      expect(crossOrgPatch.status).toBe(404);

      // Admin deactivates new Handler -> existing JWT is immediately rejected with 401
      const deactivateRes = await request(app)
        .patch(`/api/v1/users/${newUserId}`)
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({ isActive: false });
      expect(deactivateRes.status).toBe(200);
      expect(deactivateRes.body.user.isActive).toBe(false);

      const staleTokenMe = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${newUserToken}`);
      expect(staleTokenMe.status).toBe(401);
      expect(staleTokenMe.body.error.code).toBe('ACCOUNT_INACTIVE');
    });
  });

  describe('M2.2 — Policies CRUD, Handler Write-Only DOB Redaction & Cross-Org 404', () => {
    it('enforces Handler write-only DOB redaction on POST/GET and reveals DOB only to Adjuster & Admin', async () => {
      // Adjuster cannot create policies
      const adjCreate = await request(app)
        .post('/api/v1/policies')
        .set('Authorization', `Bearer ${org1AdjusterToken}`)
        .send({
          policyNumber: 'HH-ADJ-NOPE',
          policyholderName: 'No Access',
          policyholderDob: '1980-01-01',
          coverType: 'HOME',
          excessAmount: '100.00',
        });
      expect(adjCreate.status).toBe(403);

      // Handler creates policy with DOB (passing malicious organisationId is ignored)
      const createRes = await request(app)
        .post('/api/v1/policies')
        .set('Authorization', `Bearer ${org1HandlerToken}`)
        .send({
          organisationId: org2Id, // must be ignored
          policyNumber: `HH-M2-${runSuffix}`,
          policyholderName: 'Helen Marsh',
          policyholderDob: '1985-04-12',
          coverType: 'HOME',
          excessAmount: '250.00',
        });
      expect(createRes.status).toBe(201);
      expect(createRes.body.policy.organisationId).toBe(org1Id);
      expect(createRes.body.policy.policyholderDob).toBeNull();
      expect(createRes.body.policy.policyholderDobMasked).toBe(DOB_MASKED_PLACEHOLDER);
      expect(JSON.stringify(createRes.body)).not.toContain('1985-04-12');
      org1PolicyId = createRes.body.policy.id as string;

      // Handler GET /:id and GET / mask DOB
      const handlerGet = await request(app)
        .get(`/api/v1/policies/${org1PolicyId}`)
        .set('Authorization', `Bearer ${org1HandlerToken}`);
      expect(handlerGet.status).toBe(200);
      expect(handlerGet.body.policy.policyholderDob).toBeNull();
      expect(handlerGet.body.policy.policyholderDobMasked).toBe(DOB_MASKED_PLACEHOLDER);
      expect(JSON.stringify(handlerGet.body)).not.toContain('1985-04-12');

      const handlerList = await request(app)
        .get('/api/v1/policies')
        .set('Authorization', `Bearer ${org1HandlerToken}`);
      expect(handlerList.status).toBe(200);
      expect(JSON.stringify(handlerList.body)).not.toContain('1985-04-12');

      // Adjuster & Admin in same org receive real YYYY-MM-DD
      const adjusterGet = await request(app)
        .get(`/api/v1/policies/${org1PolicyId}`)
        .set('Authorization', `Bearer ${org1AdjusterToken}`);
      expect(adjusterGet.status).toBe(200);
      expect(adjusterGet.body.policy.policyholderDob).toBe('1985-04-12');

      const adminGet = await request(app)
        .get(`/api/v1/policies/${org1PolicyId}`)
        .set('Authorization', `Bearer ${org1AdminToken}`);
      expect(adminGet.status).toBe(200);
      expect(adminGet.body.policy.policyholderDob).toBe('1985-04-12');

      // Duplicate policyNumber in Org 1 -> 409
      const dupPolicy = await request(app)
        .post('/api/v1/policies')
        .set('Authorization', `Bearer ${org1AdminToken}`)
        .send({
          policyNumber: `HH-M2-${runSuffix}`,
          policyholderName: 'Duplicate',
          policyholderDob: '1985-04-12',
          coverType: 'HOME',
          excessAmount: '100.00',
        });
      expect(dupPolicy.status).toBe(409);

      // Same policyNumber in Org 2 is permitted (tenant-scoped uniqueness)
      const org2Create = await request(app)
        .post('/api/v1/policies')
        .set('Authorization', `Bearer ${org2HandlerToken}`)
        .send({
          policyNumber: `HH-M2-${runSuffix}`,
          policyholderName: 'Org2 Holder',
          policyholderDob: '1979-03-08',
          coverType: 'CONTENTS',
          excessAmount: '300.00',
        });
      expect(org2Create.status).toBe(201);
      expect(org2Create.body.policy.organisationId).toBe(org2Id);
      org2PolicyId = org2Create.body.policy.id as string;
    });

    it('preserves stored DOB on Handler partial PATCH (omitted/null/masked) and audits POLICY_DOB_UPDATED when explicitly changed (E1)', async () => {
      // Adjuster cannot PATCH policy
      const adjPatch = await request(app)
        .patch(`/api/v1/policies/${org1PolicyId}`)
        .set('Authorization', `Bearer ${org1AdjusterToken}`)
        .send({ excessAmount: '400.00' });
      expect(adjPatch.status).toBe(403);

      // 1. Handler updates excessAmount omitting policyholderDob
      const patchOmitted = await request(app)
        .patch(`/api/v1/policies/${org1PolicyId}`)
        .set('Authorization', `Bearer ${org1HandlerToken}`)
        .send({ excessAmount: '350.00' });
      expect(patchOmitted.status).toBe(200);
      expect(patchOmitted.body.policy.excessAmount).toBe('350.00');
      expect(patchOmitted.body.policy.policyholderDob).toBeNull();

      // 2. Handler updates excessAmount passing masked placeholder ("••••-••-••")
      const patchMasked = await request(app)
        .patch(`/api/v1/policies/${org1PolicyId}`)
        .set('Authorization', `Bearer ${org1HandlerToken}`)
        .send({ excessAmount: '400.00', policyholderDob: DOB_MASKED_PLACEHOLDER });
      expect(patchMasked.status).toBe(200);
      expect(patchMasked.body.policy.excessAmount).toBe('400.00');

      // 3. Handler updates excessAmount passing null DOB
      const patchNull = await request(app)
        .patch(`/api/v1/policies/${org1PolicyId}`)
        .set('Authorization', `Bearer ${org1HandlerToken}`)
        .send({ excessAmount: '450.00', policyholderDob: null });
      expect(patchNull.status).toBe(200);

      // Verify DB still has original DOB intact and ZERO POLICY_DOB_UPDATED audits yet
      const pool = getDbPool();
      const [dbRows] = await pool.execute<PolicyDobRow[]>(
        `SELECT policyholder_dob, excess_amount FROM policies WHERE id = ?`,
        [org1PolicyId],
      );
      expect(dbRows[0]?.policyholder_dob).toBe('1985-04-12');
      expect(dbRows[0]?.excess_amount).toBe('450.00');

      const [noDobAudits] = await pool.execute<AuditRow[]>(
        `SELECT id FROM audit_logs WHERE entity_id = ? AND action = 'POLICY_DOB_UPDATED'`,
        [org1PolicyId],
      );
      expect(noDobAudits).toHaveLength(0);

      // 4. Handler explicitly submits new valid DOB -> updates DB, still masked for Handler, audited
      const patchNewDob = await request(app)
        .patch(`/api/v1/policies/${org1PolicyId}`)
        .set('Authorization', `Bearer ${org1HandlerToken}`)
        .send({ policyholderDob: '1986-07-19' });
      expect(patchNewDob.status).toBe(200);
      expect(patchNewDob.body.policy.policyholderDob).toBeNull();
      expect(patchNewDob.body.policy.policyholderDobMasked).toBe(DOB_MASKED_PLACEHOLDER);
      expect(JSON.stringify(patchNewDob.body)).not.toContain('1986-07-19');

      // Admin sees updated DOB
      const adminVerify = await request(app)
        .get(`/api/v1/policies/${org1PolicyId}`)
        .set('Authorization', `Bearer ${org1AdminToken}`);
      expect(adminVerify.status).toBe(200);
      expect(adminVerify.body.policy.policyholderDob).toBe('1986-07-19');

      // Audit log records POLICY_DOB_UPDATED with before & after
      const [dobAudits] = await pool.execute<AuditRow[]>(
        `SELECT entity_type, entity_id, action, actor_type, actor_user_id, changes_json
         FROM audit_logs
         WHERE organisation_id = ? AND entity_id = ? AND action = 'POLICY_DOB_UPDATED'`,
        [org1Id, org1PolicyId],
      );
      expect(dobAudits).toHaveLength(1);
      expect(dobAudits[0]?.entity_type).toBe('POLICY');
      expect(dobAudits[0]?.actor_user_id).toBe(org1HandlerId);
      expect(parseJsonColumn(dobAudits[0]!.changes_json)).toEqual({
        before: { policyholderDob: '1985-04-12' },
        after: { policyholderDob: '1986-07-19' },
      });
    });

    it('returns 404 (never 403) for cross-org policy GET/PATCH and supports search, coverType filter & cursor pagination', async () => {
      // Org 1 Handler & Admin trying to access Org 2 policy -> 404
      expect(
        (
          await request(app)
            .get(`/api/v1/policies/${org2PolicyId}`)
            .set('Authorization', `Bearer ${org1HandlerToken}`)
        ).status,
      ).toBe(404);
      expect(
        (
          await request(app)
            .patch(`/api/v1/policies/${org2PolicyId}`)
            .set('Authorization', `Bearer ${org1AdminToken}`)
            .send({ excessAmount: '999.00' })
        ).status,
      ).toBe(404);

      // Org 2 Admin trying to access Org 1 policy -> 404
      expect(
        (
          await request(app)
            .get(`/api/v1/policies/${org1PolicyId}`)
            .set('Authorization', `Bearer ${org2AdminToken}`)
        ).status,
      ).toBe(404);

      // Add 2 more policies in Org 1 to verify search, filter & cursor pagination
      for (const [num, name, cover] of [
        [`CT-M2-${runSuffix}`, 'Tom Whitaker', 'CONTENTS'],
        [`LL-M2-${runSuffix}`, 'Priya Nair', 'LANDLORD'],
      ] as const) {
        const res = await request(app)
          .post('/api/v1/policies')
          .set('Authorization', `Bearer ${org1AdminToken}`)
          .send({
            policyNumber: num,
            policyholderName: name,
            policyholderDob: '1982-05-10',
            coverType: cover,
            excessAmount: '200.00',
          });
        expect(res.status).toBe(201);
      }

      // Filter by coverType
      const landlords = await request(app)
        .get('/api/v1/policies?coverType=LANDLORD')
        .set('Authorization', `Bearer ${org1AdminToken}`);
      expect(landlords.status).toBe(200);
      expect(landlords.body.data).toHaveLength(1);
      expect(landlords.body.data[0].policyholderName).toBe('Priya Nair');

      // Search by q
      const searched = await request(app)
        .get('/api/v1/policies?q=Whitaker')
        .set('Authorization', `Bearer ${org1AdminToken}`);
      expect(searched.status).toBe(200);
      expect(searched.body.data).toHaveLength(1);
      expect(searched.body.data[0].policyNumber).toBe(`CT-M2-${runSuffix}`);

      // Cursor pagination (limit=2 over 3 policies)
      const page1 = await request(app)
        .get('/api/v1/policies?limit=2')
        .set('Authorization', `Bearer ${org1AdminToken}`);
      expect(page1.status).toBe(200);
      expect(page1.body.data).toHaveLength(2);
      expect(page1.body.hasMore).toBe(true);
      expect(typeof page1.body.nextCursor).toBe('string');

      const page2 = await request(app)
        .get(`/api/v1/policies?limit=2&cursor=${encodeURIComponent(page1.body.nextCursor as string)}`)
        .set('Authorization', `Bearer ${org1AdminToken}`);
      expect(page2.status).toBe(200);
      expect(page2.body.data).toHaveLength(1);
      expect(page2.body.hasMore).toBe(false);
      expect(page2.body.nextCursor).toBeNull();

      const allIds = new Set([
        ...(page1.body.data as Array<{ id: string }>).map((p) => p.id),
        ...(page2.body.data as Array<{ id: string }>).map((p) => p.id),
      ]);
      expect(allIds.size).toBe(3);
    });
  });
});
