---
name: performance-testing
description: Benchmark and verify Heron Claims 200,000-claim Org 1 bulk seeding (<10 min), MySQL 8 EXPLAIN index plans, keyset pagination and filtered/sorted claim list latency (p95 <500ms), Admin report aggregation latency (p95 <1500ms), and async 200k S3 CSV export streaming (<60s).
---

# Performance Testing Skill

Use this skill when verifying Milestone M7 (200,000-claim scale, query plans, report latency, and async CSV export streaming) inside Docker Compose.

## Target SLAs (Canonical `docs/TEST_STRATEGY.md` & `docs/ASSIGNMENT.md`)
| Operation | Target / Limit |
|---|---|
| `seed:large` (`200,000` claims into Org 1) | `< 600s` (10 min hard limit) |
| Claim list filter / sort / keyset pagination (`GET /api/v1/claims`) | `p95 < 500ms` |
| Admin report summary (`GET /api/v1/reports/summary`) | `p95 < 1500ms` |
| Async 200k CSV export (`POST /api/v1/claims/exports` -> `READY`) | `< 60s` |

---

## 1. Timed 200,000-Claim Bulk Seed (`seed:large`)

Ensure standard seed has run first so Org 1, users, policies, and rules exist:
```bash
docker compose exec -T api-1 node dist/cli/seed.js
time docker compose exec -T api-1 node dist/cli/seed-large.js
```

### Verification Checks
1. **Execution Time**: Wall-clock duration MUST be `< 600s` (10 minutes).
2. **Row Count & Tenant Isolation**:
   ```bash
   docker compose exec -T mysql sh -c 'mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" -e "
     SELECT organisation_id, COUNT(*) AS claim_count FROM claims GROUP BY organisation_id;
   "'
   ```
   Org 1 has `>= 200,000` claims; Org 2 claim count remains small (from `seed:standard`).
3. **Shared S3 Object Reuse (ADR-012)**:
   - `seed-large.js` uploads/reuses 3 shared sample PDFs in S3 (`seed/shared/sample-1.pdf`, `sample-2.pdf`, `sample-3.pdf`) rather than writing 200,000 individual S3 objects.
   - Verify `GET /api/v1/claims/:id/document` streams a valid `%PDF-` for a seeded 200k claim.
4. **Batched Inserts & UUIDv7**:
   - Confirm `seed-large.js` uses 2,000-row batched multi-row `INSERT`s via `mysql2` and time-ordered UUIDv7 PKs (preventing InnoDB B-tree page-split degradation).

---

## 2. MySQL `EXPLAIN` Index Plan Verification

Verify MySQL 8 uses the tuned composite indexes on `claims` (no `type = ALL` full table scans on 200k rows):

> **Note on Timezone Aggregation**: Official `mysql:8.4` Docker images ship with empty `mysql.time_zone_name` tables (`CONVERT_TZ(..., 'Europe/London')` returns `NULL`), and `mysql_tzinfo_to_sql` is intentionally avoided for AWS RDS portability. Report queries therefore compute org-timezone UTC month boundaries in Node and execute offset-free UTC range scans on `claims`.

```bash
docker compose exec -T mysql sh -c 'mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" -e "
EXPLAIN SELECT id, claim_reference, status, received_at
FROM claims
WHERE organisation_id = '\''<ORG1_ID>'\''
ORDER BY received_at DESC, id DESC
LIMIT 25;

EXPLAIN SELECT id, claim_reference, status, received_at
FROM claims
WHERE organisation_id = '\''<ORG1_ID>'\'' AND status = '\''IN_ASSESSMENT'\''
ORDER BY received_at DESC, id DESC
LIMIT 25;

EXPLAIN SELECT status, COUNT(*)
FROM claims
WHERE organisation_id = '\''<ORG1_ID>'\''
  AND received_at BETWEEN '\''2026-01-01 00:00:00.000'\'' AND '\''2026-12-31 23:59:59.999'\''
GROUP BY status;

EXPLAIN SELECT SUM(total_paid), SUM(GREATEST(0, amount_payable - total_paid))
FROM claims
WHERE organisation_id = '\''<ORG1_ID>'\''
  AND approved_at BETWEEN '\''2026-01-01 00:00:00.000'\'' AND '\''2026-01-31 23:59:59.999'\''
  AND status IN ('\''APPROVED'\'', '\''PARTLY_PAID'\'', '\''SETTLED'\'');
"'
```

### Expected Index Usage
- Default list + keyset pagination -> `idx_claims_org_received_id (organisation_id, received_at DESC, id DESC)`
- Status filter -> `idx_claims_org_status_received (organisation_id, status, received_at DESC, id DESC)`
- Type of loss filter -> `idx_claims_org_loss_received (organisation_id, type_of_loss, received_at DESC, id DESC)`
- Amount sort -> `idx_claims_org_amount (organisation_id, amount_claimed DESC, id DESC)`
- Public API `changedSince` cursor -> `idx_claims_org_updated_id (organisation_id, updated_at ASC, id ASC)`
- Overdue worker scan -> `idx_claims_org_deadline (organisation_id, status, acknowledgement_deadline_at, overdue_notified_at)`
- Monthly SLA report -> `idx_claims_org_report_ack (organisation_id, received_at, acknowledged_at, acknowledgement_deadline_at)` (`Using index`)
- Monthly financials report -> `idx_claims_org_report_approved (organisation_id, approved_at, status, amount_payable, total_paid)`
- Avg days to settle report -> `idx_claims_org_report_settle (organisation_id, status, settled_at, received_at)`

---

## 3. Claim List, Filter/Sort & Report Latency Benchmarks

Run latency checks against `http://localhost:8080` after `seed:large` (authenticated as Org 1 Admin and Adjuster):

1. **Keyset Pagination & Deep Cursor**:
   - Request page 1 (`GET /api/v1/claims?limit=25`) and follow `nextCursor` across 20 iterations -> assert `p95 < 500ms`.
   - Test filtered combinations (`status=IN_ASSESSMENT`, `typeOfLoss=WATER_DAMAGE`, `overdueOnly=true`, `sortBy=amountClaimed&sortDir=desc`, `approverId=<adjusterId>`) -> assert `p95 < 500ms`.
   - Test Adjuster list query (verifies `claim_decider_history` index + `claim_approver_assignments` index remain fast at 200k rows).
2. **Admin Reports (`GET /api/v1/reports/summary?from=2026-01-01&to=2026-12-31`)**:
   - Run 10 warm requests -> assert `p95 < 1500ms` and verify all 5 sections (`byState`, `byTypeOfLoss`, `acknowledgementSlaByMonth`, `financialsByMonth`, `averageDaysToSettle`) return accurate totals.

---

## 4. Async 200k S3 CSV Export Streaming

1. **Trigger Export**:
   - Call `POST /api/v1/claims/exports` (as Org 1 Admin, and separately as Org 1 Handler to verify DOB omission) with broad filter covering all `200,000` Org 1 claims.
   - Assert immediate `202 Accepted` with `{ exportJob }` (`status: "QUEUED"`).
2. **Poll / Socket.IO Completion**:
   - Measure elapsed time until `GET /api/v1/exports/:id` reports `status: "READY"` (and `export:ready` WS event arrives for `user:{userId}`).
   - Assert completion `< 60s` and `rowCount >= 200000`.
3. **Streamed Download & Memory Safety**:
   - Download via `GET /api/v1/exports/:id/download` (proxied from S3 through API — never exposing internal S3 endpoint).
   - Verify CSV header + `wc -l` equals `rowCount + 1`.
   - Confirm `worker` and `api-1` do not OOM (`docker stats --no-stream`) because worker streams 2,000-row keyset chunks via `@aws-sdk/lib-storage` `Upload` rather than buffering 200k rows in memory.

---

## Failure Diagnostics

| Symptom | Likely Cause | Diagnostic / Fix |
|---|---|---|
| `seed:large` exceeds 10 min | Single-row `INSERT`s, per-claim S3 uploads, or random UUIDv4 | Batch 2,000 rows/INSERT, reuse 3 shared S3 PDFs, use UUIDv7, wrap batches without per-row fsync stalls. |
| `GET /api/v1/claims` `p95 > 500ms` | Large SQL `OFFSET` or `OR` predicate bypassing composite index | Use keyset `(received_at, id)` cursor and check `EXPLAIN` for `idx_claims_org_*`. |
| `GET /api/v1/reports/summary` `p95 > 1500ms` | Non-covering query or expression wrapping unindexed datetime column in `WHERE` | Filter `received_at`/`approved_at`/`settled_at` using Node-computed UTC bounds so MySQL uses `idx_claims_org_report_*`. |
| 200k CSV export crashes worker (`OOM`) | `SELECT *` loading 200k rows into JS array | Stream 2,000-row keyset chunks (`WHERE (received_at, id) < (?, ?)`) into Node `PassThrough` -> S3 `Upload`. |
