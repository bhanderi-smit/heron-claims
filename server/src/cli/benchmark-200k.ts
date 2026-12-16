import type { RowDataPacket } from 'mysql2/promise';
import { closeDbPool, getDbPool } from '../infra/db.js';
import { closeS3Client, deleteObjectQuietly } from '../infra/s3.js';
import type { ExportJobDto } from '../api/routes/exports.js';
import type { ReportSummaryDto } from '../domain/reports.js';

const BASE_URL = process.env.BENCHMARK_BASE_URL || 'http://nginx';
const DEMO_PASSWORD = process.env.SEED_DEMO_PASSWORD || 'HeronDemo123!';

interface OrgRow extends RowDataPacket {
  id: string;
  slug: string;
  name: string;
}

interface OrgCountRow extends RowDataPacket {
  slug: string;
  cnt: number;
}

interface ExplainRow extends RowDataPacket {
  table: string;
  type: string;
  key: string | null;
  rows: number;
  Extra: string | null;
}

interface ExportS3Row extends RowDataPacket {
  s3_key: string | null;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)]! * 100) / 100;
}

async function login(email: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: DEMO_PASSWORD }),
  });
  if (!res.ok) {
    throw new Error(`Login failed for ${email}: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function timedJsonFetch<T>(url: string, token: string): Promise<{ ms: number; data: T }> {
  const t0 = performance.now();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const data = (await res.json()) as T;
  const ms = performance.now() - t0;
  if (!res.ok) {
    throw new Error(`GET ${url} failed with HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  return { ms, data };
}

async function runExportAndMeasure(
  token: string,
  label: string,
): Promise<{
  exportJobId: string;
  elapsedSec: number;
  rowCount: number;
  lineCount: number;
  headerLine: string;
  containsDobSample: boolean;
}> {
  const t0 = performance.now();
  const createRes = await fetch(`${BASE_URL}/api/v1/claims/exports`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  if (createRes.status !== 202) {
    throw new Error(`[${label}] POST /claims/exports returned HTTP ${createRes.status}`);
  }
  const { exportJob } = (await createRes.json()) as { exportJob: ExportJobDto };

  let readyJob: ExportJobDto | null = null;
  while (performance.now() - t0 < 90_000) {
    const statusRes = await fetch(`${BASE_URL}/api/v1/exports/${exportJob.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = (await statusRes.json()) as { exportJob: ExportJobDto };
    if (body.exportJob.status === 'READY') {
      readyJob = body.exportJob;
      break;
    }
    if (body.exportJob.status === 'FAILED') {
      throw new Error(`[${label}] Export failed: ${body.exportJob.errorMessage}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  if (!readyJob || !readyJob.downloadUrl) {
    throw new Error(`[${label}] Export timed out`);
  }
  const elapsedSec = Math.round(((performance.now() - t0) / 1000) * 100) / 100;

  // Stream download line-by-line so benchmark client stays low-memory too
  const dlRes = await fetch(`${BASE_URL}${readyJob.downloadUrl}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!dlRes.ok || !dlRes.body) {
    throw new Error(`[${label}] Download returned HTTP ${dlRes.status}`);
  }

  const reader = dlRes.body.getReader();
  const decoder = new TextDecoder();
  let lineCount = 0;
  let headerLine = '';
  let containsDobSample = false;
  let carry = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = carry + decoder.decode(value, { stream: true });
    const parts = chunk.split('\n');
    carry = parts.pop() ?? '';
    for (const line of parts) {
      if (lineCount === 0) headerLine = line;
      if (line.includes('1978-06-14')) containsDobSample = true;
      lineCount++;
    }
  }
  if (carry.length > 0) {
    if (lineCount === 0) headerLine = carry;
    lineCount++;
  }

  return {
    exportJobId: readyJob.id,
    elapsedSec,
    rowCount: readyJob.rowCount ?? 0,
    lineCount,
    headerLine,
    containsDobSample,
  };
}

async function run(): Promise<void> {
  const pool = getDbPool();
  const createdExportIds: string[] = [];

  try {
    // 1. Verify row counts & tenant isolation
    const [orgRows] = await pool.execute<OrgRow[]>(
      `SELECT id, slug, name FROM organisations ORDER BY slug ASC`,
    );
    const org1 = orgRows.find((o) => o.slug === 'heron-home-uk');
    if (!org1) throw new Error('Org 1 (heron-home-uk) not found; run seed.js & seed-large.js first');

    const [counts] = await pool.execute<OrgCountRow[]>(
      `SELECT o.slug, COUNT(c.id) AS cnt
       FROM organisations o
       LEFT JOIN claims c ON c.organisation_id = o.id
       GROUP BY o.id, o.slug
       ORDER BY o.slug ASC`,
    );
    console.log('\n=== 1. Claim Counts by Organisation ===');
    for (const row of counts) {
      console.log(`  ${row.slug}: ${Number(row.cnt).toLocaleString()} claims`);
    }
    const org1Count = Number(counts.find((c) => c.slug === 'heron-home-uk')?.cnt ?? 0);
    const org2Count = Number(counts.find((c) => c.slug === 'merlin-property-insurance')?.cnt ?? 0);
    if (org1Count < 200_000) {
      throw new Error(`Expected Org 1 >= 200,000 claims, found ${org1Count}`);
    }
    if (org2Count >= 1000) {
      throw new Error(`Org 2 should stay isolated from 200k seed, found ${org2Count}`);
    }

    // 2. MySQL EXPLAIN index plan checks
    console.log('\n=== 2. MySQL EXPLAIN Index Plans (Zero Full Table Scans) ===');
    const explainChecks: Array<{ name: string; sql: string; params: string[] }> = [
      {
        name: 'Default keyset list (idx_claims_org_received_id)',
        sql: `EXPLAIN SELECT id, claim_reference, status, received_at FROM claims WHERE organisation_id = ? ORDER BY received_at DESC, id DESC LIMIT 25`,
        params: [org1.id],
      },
      {
        name: 'Status filter (idx_claims_org_status_received)',
        sql: `EXPLAIN SELECT id, claim_reference, status, received_at FROM claims WHERE organisation_id = ? AND status = 'IN_ASSESSMENT' ORDER BY received_at DESC, id DESC LIMIT 25`,
        params: [org1.id],
      },
      {
        name: 'Loss filter (idx_claims_org_loss_received)',
        sql: `EXPLAIN SELECT id, claim_reference, status, received_at FROM claims WHERE organisation_id = ? AND type_of_loss = 'WATER_DAMAGE' ORDER BY received_at DESC, id DESC LIMIT 25`,
        params: [org1.id],
      },
      {
        name: 'Report byState (idx_claims_org_status_received)',
        sql: `EXPLAIN SELECT status, COUNT(*) FROM claims WHERE organisation_id = ? AND received_at BETWEEN '2026-01-01 00:00:00.000' AND '2026-12-31 23:59:59.999' GROUP BY status`,
        params: [org1.id],
      },
      {
        name: 'Report SLA covering (idx_claims_org_report_ack)',
        sql: `EXPLAIN SELECT COUNT(*), SUM(acknowledged_at <= acknowledgement_deadline_at) FROM claims WHERE organisation_id = ? AND received_at BETWEEN '2026-01-01 00:00:00.000' AND '2026-12-31 23:59:59.999'`,
        params: [org1.id],
      },
      {
        name: 'Report financials covering (idx_claims_org_report_approved)',
        sql: `EXPLAIN SELECT SUM(total_paid), SUM(GREATEST(0, COALESCE(amount_payable, 0) - total_paid)) FROM claims WHERE organisation_id = ? AND approved_at BETWEEN '2026-01-01 00:00:00.000' AND '2026-12-31 23:59:59.999' AND status IN ('APPROVED','PARTLY_PAID','SETTLED')`,
        params: [org1.id],
      },
      {
        name: 'Report avg days to settle covering (idx_claims_org_report_settle)',
        sql: `EXPLAIN SELECT COUNT(*), AVG(TIMESTAMPDIFF(SECOND, received_at, settled_at) / 86400.0) FROM claims WHERE organisation_id = ? AND status = 'SETTLED' AND settled_at BETWEEN '2026-01-01 00:00:00.000' AND '2026-12-31 23:59:59.999'`,
        params: [org1.id],
      },
    ];

    for (const check of explainChecks) {
      const [rows] = await pool.execute<ExplainRow[]>(check.sql, check.params);
      const first = rows[0]!;
      console.log(
        `  ${check.name}: type=${first.type}, key=${first.key ?? 'NULL'}, rows=${first.rows}, extra=${first.Extra ?? ''}`,
      );
      if (first.type === 'ALL') {
        throw new Error(`Full table scan detected for "${check.name}"`);
      }
    }

    // 3. Authenticate Admin, Handler & Adjuster through Nginx
    const [adminToken, handlerToken, adjusterToken] = await Promise.all([
      login('admin@heronhome.test'),
      login('handler@heronhome.test'),
      login('adjuster@heronhome.test'),
    ]);

    // 4. Verify shared S3 PDF download on a bulk-seeded claim
    const firstBulkPage = await timedJsonFetch<{
      data: Array<{ id: string; claimReference: string }>;
      nextCursor: string | null;
    }>(`${BASE_URL}/api/v1/claims?q=CLM-BULK-000001&limit=1`, adminToken);
    const bulkClaim = firstBulkPage.data.data[0];
    if (!bulkClaim) throw new Error('Could not find CLM-BULK-000001');
    const pdfRes = await fetch(`${BASE_URL}/api/v1/claims/${bulkClaim.id}/document`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    if (!pdfRes.ok || !pdfBuf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw new Error(`Bulk claim PDF download failed (status=${pdfRes.status})`);
    }
    console.log(`\n=== 3. Bulk Claim Shared S3 PDF Download ===`);
    console.log(`  ${bulkClaim.claimReference} -> HTTP 200, ${pdfBuf.byteLength} bytes, valid %PDF- header`);

    // 5. Claim list keyset pagination + filtered/sorted + Adjuster list latency (p95 < 500ms)
    console.log('\n=== 4. Claim List Latency Benchmark (Target p95 < 500ms) ===');
    const cursorTimings: number[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const qs: string = cursor ? `?limit=25&cursor=${encodeURIComponent(cursor)}` : '?limit=25';
      const result: { ms: number; data: { data: unknown[]; nextCursor: string | null } } =
        await timedJsonFetch<{ data: unknown[]; nextCursor: string | null }>(
          `${BASE_URL}/api/v1/claims${qs}`,
          adminToken,
        );
      cursorTimings.push(result.ms);
      cursor = result.data.nextCursor;
      if (!cursor) break;
    }

    const filterUrls = [
      `${BASE_URL}/api/v1/claims?status=IN_ASSESSMENT&limit=25`,
      `${BASE_URL}/api/v1/claims?typeOfLoss=WATER_DAMAGE&limit=25`,
      `${BASE_URL}/api/v1/claims?overdueOnly=true&limit=25`,
      `${BASE_URL}/api/v1/claims?sortBy=amountClaimed&sortDir=desc&limit=25`,
      `${BASE_URL}/api/v1/claims?sortBy=acknowledgementDeadlineAt&sortDir=asc&limit=25`,
    ];
    const filterTimings: number[] = [];
    for (const url of filterUrls) {
      for (let i = 0; i < 3; i++) {
        const { ms } = await timedJsonFetch(url, adminToken);
        filterTimings.push(ms);
      }
    }

    const adjusterTimings: number[] = [];
    for (let i = 0; i < 5; i++) {
      const { ms } = await timedJsonFetch(`${BASE_URL}/api/v1/claims?limit=25`, adjusterToken);
      adjusterTimings.push(ms);
    }

    const cursorP95 = percentile(cursorTimings, 95);
    const filterP95 = percentile(filterTimings, 95);
    const adjusterP95 = percentile(adjusterTimings, 95);
    console.log(`  20-page keyset cursor: p50=${percentile(cursorTimings, 50)}ms, p95=${cursorP95}ms`);
    console.log(`  Filtered/sorted combos: p50=${percentile(filterTimings, 50)}ms, p95=${filterP95}ms`);
    console.log(`  Adjuster scoped list:   p50=${percentile(adjusterTimings, 50)}ms, p95=${adjusterP95}ms`);

    if (cursorP95 >= 500 || filterP95 >= 500 || adjusterP95 >= 500) {
      throw new Error(
        `Claim list p95 exceeded 500ms SLA (cursor=${cursorP95}ms, filter=${filterP95}ms, adjuster=${adjusterP95}ms)`,
      );
    }

    // 6. Admin Reports summary latency (10 warm requests, p95 < 1500ms)
    console.log('\n=== 5. Admin Report Summary Latency Benchmark (Target p95 < 1500ms) ===');
    // 1 warmup + 10 timed runs
    await timedJsonFetch<ReportSummaryDto>(
      `${BASE_URL}/api/v1/reports/summary?from=2026-01-01&to=2026-12-31`,
      adminToken,
    );
    const reportTimings: number[] = [];
    let lastReport: ReportSummaryDto | null = null;
    for (let i = 0; i < 10; i++) {
      const { ms, data } = await timedJsonFetch<ReportSummaryDto>(
        `${BASE_URL}/api/v1/reports/summary?from=2026-01-01&to=2026-12-31`,
        adminToken,
      );
      reportTimings.push(ms);
      lastReport = data;
    }
    const reportP95 = percentile(reportTimings, 95);
    console.log(
      `  10 warm requests: p50=${percentile(reportTimings, 50)}ms, p95=${reportP95}ms`,
    );
    console.log(
      `  Report totals: received=${lastReport!.totals.totalClaimsReceived.toLocaleString()}, sla=${lastReport!.totals.slaCompliancePct}%, paid=${lastReport!.totals.totalPaid}, stillPayable=${lastReport!.totals.totalStillPayable}, avgDaysToSettle=${lastReport!.averageDaysToSettle}`,
    );
    if (reportP95 >= 1500) {
      throw new Error(`Report summary p95 (${reportP95}ms) exceeded 1500ms SLA`);
    }

    // 7. Async 200k CSV Export streaming benchmarks (< 60s) + Handler DOB omission + Adjuster scoping
    console.log('\n=== 6. Async 200k S3 Streaming CSV Export Benchmark (Target < 60s) ===');
    const adminExport = await runExportAndMeasure(adminToken, 'Admin-200k');
    createdExportIds.push(adminExport.exportJobId);
    console.log(
      `  Admin export:    ${adminExport.elapsedSec}s, rows=${adminExport.rowCount.toLocaleString()}, lines=${adminExport.lineCount.toLocaleString()}, hasDobHeader=${adminExport.headerLine.includes('policyholder_dob')}, hasDobValue=${adminExport.containsDobSample}`,
    );
    if (adminExport.elapsedSec >= 60) {
      throw new Error(`Admin 200k CSV export took ${adminExport.elapsedSec}s (>= 60s SLA)`);
    }
    if (adminExport.rowCount < 200_000 || adminExport.lineCount !== adminExport.rowCount + 1) {
      throw new Error(
        `Admin export line count mismatch: rows=${adminExport.rowCount}, lines=${adminExport.lineCount}`,
      );
    }

    const handlerExport = await runExportAndMeasure(handlerToken, 'Handler-200k');
    createdExportIds.push(handlerExport.exportJobId);
    console.log(
      `  Handler export:  ${handlerExport.elapsedSec}s, rows=${handlerExport.rowCount.toLocaleString()}, lines=${handlerExport.lineCount.toLocaleString()}, hasDobHeader=${handlerExport.headerLine.includes('policyholder_dob')}, hasDobValue=${handlerExport.containsDobSample}`,
    );
    if (handlerExport.elapsedSec >= 60) {
      throw new Error(`Handler 200k CSV export took ${handlerExport.elapsedSec}s (>= 60s SLA)`);
    }
    if (handlerExport.headerLine.includes('policyholder_dob') || handlerExport.containsDobSample) {
      throw new Error('SECURITY FAILURE: Handler CSV export leaked policyholder DOB!');
    }

    const adjusterExport = await runExportAndMeasure(adjusterToken, 'Adjuster-Scoped');
    createdExportIds.push(adjusterExport.exportJobId);
    console.log(
      `  Adjuster export: ${adjusterExport.elapsedSec}s, rows=${adjusterExport.rowCount.toLocaleString()}, lines=${adjusterExport.lineCount.toLocaleString()}, hasDobHeader=${adjusterExport.headerLine.includes('policyholder_dob')}`,
    );
    if (adjusterExport.rowCount <= 0 || adjusterExport.rowCount >= adminExport.rowCount) {
      throw new Error(
        `Adjuster export scope unexpected: adjusterRows=${adjusterExport.rowCount}, adminRows=${adminExport.rowCount}`,
      );
    }

    console.log('\nALL 200K PERFORMANCE, INDEX & SECURITY SLAs PASSED!\n');
  } finally {
    // Clean up temporary benchmark CSV objects from S3 to keep volume tidy
    if (createdExportIds.length > 0) {
      const placeholders = createdExportIds.map(() => '?').join(', ');
      const [rows] = await pool.execute<ExportS3Row[]>(
        `SELECT s3_key FROM export_jobs WHERE id IN (${placeholders})`,
        createdExportIds,
      );
      for (const r of rows) {
        if (r.s3_key) await deleteObjectQuietly(r.s3_key);
      }
      await pool.execute(`DELETE FROM export_jobs WHERE id IN (${placeholders})`, createdExportIds);
    }
    await closeDbPool();
    closeS3Client();
  }
}

run().catch((err) => {
  console.error('[benchmark-200k] FAILED:', err);
  process.exit(1);
});
