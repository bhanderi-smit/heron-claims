import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, describe, expect, it } from 'vitest';
import { generateUuidV7 } from '../../src/domain/uuid.js';
import { closeDbPool, getDbPool } from '../../src/infra/db.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client } from '../../src/infra/s3.js';

const EXPECTED_TABLES = [
  'api_keys',
  'approval_rules',
  'audit_logs',
  'claim_approvals',
  'claim_approver_assignments',
  'claim_comment_mentions',
  'claim_comments',
  'claim_decider_history',
  'claims',
  'export_jobs',
  'organisations',
  'payments',
  'policies',
  'users',
  'webhook_deliveries',
  'webhooks',
];

const EXPECTED_CLAIMS_INDEXES = [
  'PRIMARY',
  'idx_claims_org_ref',
  'idx_claims_org_extref',
  'idx_claims_org_received_id',
  'idx_claims_org_status_received',
  'idx_claims_org_loss_received',
  'idx_claims_org_policy_received',
  'idx_claims_org_updated_id',
  'idx_claims_org_amount',
  'idx_claims_org_deadline',
  'idx_claims_org_ack_deadline',
  'idx_claims_org_report_ack',
  'idx_claims_org_report_approved',
  'idx_claims_org_report_settle',
];

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';

afterAll(async () => {
  await Promise.allSettled([closeDbPool(), closeRedisClient()]);
  closeS3Client();
});

describe('M1.1 + M1.2 Infrastructure, Schema & Health Integration', () => {
  it('verifies all 16 InnoDB tables exist in MySQL 8.4', async () => {
    const pool = getDbPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT TABLE_NAME, ENGINE, TABLE_COLLATION
       FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME NOT LIKE 'knex_%'
       ORDER BY TABLE_NAME ASC`,
    );

    const names = rows.map((r) => String(r.TABLE_NAME));
    expect(names).toEqual(EXPECTED_TABLES);
    for (const row of rows) {
      expect(row.ENGINE).toBe('InnoDB');
      expect(row.TABLE_COLLATION).toBe('utf8mb4_unicode_ci');
    }
  });

  it('verifies all 13 composite 200k indexes exist on claims', async () => {
    const pool = getDbPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT DISTINCT INDEX_NAME
       FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'claims'`,
    );

    const indexNames = new Set(rows.map((r) => String(r.INDEX_NAME)));
    for (const expected of EXPECTED_CLAIMS_INDEXES) {
      expect(indexNames.has(expected), `Missing index ${expected} on claims`).toBe(true);
    }
  });

  it('verifies claim_approvals.active_flag VIRTUAL generated column & unique active constraint behavior', async () => {
    const pool = getDbPool();
    const [colRows] = await pool.query<RowDataPacket[]>(
      `SELECT EXTRA, GENERATION_EXPRESSION
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'claim_approvals'
         AND COLUMN_NAME = 'active_flag'`,
    );

    expect(colRows).toHaveLength(1);
    expect(String(colRows[0]?.EXTRA)).toContain('VIRTUAL GENERATED');

    // Real DB test: duplicate active approval fails ER_DUP_ENTRY, invalidating allows a fresh active row
    const conn = await pool.getConnection();
    const orgId = generateUuidV7();
    const userId = generateUuidV7();
    const claimId = generateUuidV7();
    const approval1 = generateUuidV7();
    const approval2 = generateUuidV7();
    const approval3 = generateUuidV7();
    const now = new Date();

    try {
      await conn.beginTransaction();

      await conn.execute(
        `INSERT INTO organisations (id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at)
         VALUES (?, 'Schema Test Org', ?, 'Europe/London', 'GBP', 5, ?, ?)`,
        [orgId, `schema-test-${orgId.slice(-8)}`, now, now],
      );

      await conn.execute(
        `INSERT INTO users (id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at)
         VALUES (?, ?, ?, 'hash', 'Test Adjuster', 'ADJUSTER', 'Europe/London', 1, ?, ?)`,
        [userId, orgId, `adj-${userId.slice(-8)}@example.test`, now, now],
      );

      await conn.execute(
        `INSERT INTO claims (
           id, organisation_id, claim_reference, status, received_at, acknowledgement_deadline_at,
           source_pdf_s3_key, source_pdf_filename, source_pdf_size_bytes,
           extraction_status, required_approvals_count, assessment_cycle, total_paid, version,
           created_by_type, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'IN_ASSESSMENT', ?, ?, 'test/key.pdf', 'test.pdf', 100, 'COMPLETED', 1, 1, 0.00, 1, 'USER', ?, ?, ?)`,
        [claimId, orgId, `CLM-${claimId.slice(-8)}`, now, now, userId, now, now],
      );

      // 1st active approval succeeds
      await conn.execute(
        `INSERT INTO claim_approvals (id, organisation_id, claim_id, assessment_cycle, approver_user_id, settlement_amount_snapshot, created_at)
         VALUES (?, ?, ?, 1, ?, 1000.00, ?)`,
        [approval1, orgId, claimId, userId, now],
      );

      // Duplicate active approval in same cycle MUST fail with ER_DUP_ENTRY
      let dupErrorCode: string | undefined;
      try {
        await conn.execute(
          `INSERT INTO claim_approvals (id, organisation_id, claim_id, assessment_cycle, approver_user_id, settlement_amount_snapshot, created_at)
           VALUES (?, ?, ?, 1, ?, 1000.00, ?)`,
          [approval2, orgId, claimId, userId, now],
        );
      } catch (err: unknown) {
        dupErrorCode = (err as { code?: string }).code;
      }
      expect(dupErrorCode).toBe('ER_DUP_ENTRY');

      // Invalidate 1st approval -> active_flag becomes NULL -> fresh active approval succeeds
      await conn.execute(
        `UPDATE claim_approvals SET invalidated_at = ?, invalidation_reason = 'SETTLEMENT_CHANGED' WHERE id = ?`,
        [now, approval1],
      );
      await conn.execute(
        `INSERT INTO claim_approvals (id, organisation_id, claim_id, assessment_cycle, approver_user_id, settlement_amount_snapshot, created_at)
         VALUES (?, ?, ?, 1, ?, 1200.00, ?)`,
        [approval3, orgId, claimId, userId, now],
      );
    } finally {
      await conn.rollback();
      conn.release();
    }
  });

  it('verifies Nginx routes /health/ready across both api-1 and api-2 and serves SPA shell + deep links', async () => {
    const seenInstances = new Set<string>();
    for (let wave = 0; wave < 5 && seenInstances.size < 2; wave++) {
      const results = await Promise.all(
        Array.from({ length: 8 }, async () => {
          const res = await fetch(`${NGINX_BASE_URL}/health/ready`);
          expect(res.status).toBe(200);
          const headerId = res.headers.get('x-instance-id');
          const body = (await res.json()) as {
            status: string;
            instanceId: string;
            checks: { mysql: string; redis: string; s3: string };
          };
          expect(body.status).toBe('ready');
          expect(body.checks).toEqual({ mysql: 'ok', redis: 'ok', s3: 'ok' });
          expect(headerId).toBe(body.instanceId);
          return body.instanceId;
        }),
      );
      for (const instanceId of results) {
        seenInstances.add(instanceId);
      }
    }

    expect(seenInstances.has('api-1')).toBe(true);
    expect(seenInstances.has('api-2')).toBe(true);

    // SPA root & deep-link route + static config.json
    const rootRes = await fetch(`${NGINX_BASE_URL}/`);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get('content-type')).toContain('text/html');

    const deepLinkRes = await fetch(`${NGINX_BASE_URL}/claims`);
    expect(deepLinkRes.status).toBe(200);
    expect(deepLinkRes.headers.get('content-type')).toContain('text/html');

    const configRes = await fetch(`${NGINX_BASE_URL}/config.json`);
    expect(configRes.status).toBe(200);
    const cfg = (await configRes.json()) as { apiBaseUrl?: string };
    expect(typeof cfg.apiBaseUrl).toBe('string');
  });
});
