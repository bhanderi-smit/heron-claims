# Heron Claims — Comprehensive Test Strategy

> **Scope**: Unit, Integration (Real MySQL 8.4, Redis 8, SeaweedFS S3, Mailpit, Local HTTP Webhook Receiver), Security/RBAC, Concurrency & Multi-API (`api-1` / `api-2` + Nginx), Browser E2E (Playwright / Antigravity Browser), 200k Performance Benchmarks, and Clean Ubuntu 24.04 x86_64 Deployment Verification.
> **Core Principle**: Zero mocked-only shortcuts for database, queue, S3, SMTP, Socket.IO, or Nginx behavior. All test commands run inside Docker Compose with zero host Node or `make` prerequisites.

---

## 1. Test Pyramid & Execution Model

| Layer | Runner / Tools | Backing Services | Primary Target |
|---|---|---|---|
| **1. Unit Tests** | Vitest (`server/tests/unit/`) | In-memory (pure domain logic + PDF fixture buffers) | PDF extractor (`sample-1/2/3.pdf` + synthetics), deadline/DST math, 5-operator rule engine, minor-unit payment math, SSRF IP/URL validator |
| **2. Integration Tests** | Vitest + Supertest + `mysql2` + `ioredis` + `@aws-sdk/client-s3` | Real MySQL 8.4, Redis 8, SeaweedFS S3, Mailpit (`/api/v1/messages`), local HTTP webhook receiver | Auth/JWT, Org settings, Policy/Claim CRUD, workflow lifecycle, Mailpit triggers, HMAC webhooks + retries, Public API cursor/`429`/OpenAPI, audit logs |
| **3. Security & RBAC Tests** | Vitest + Supertest + Socket.IO client | Real MySQL 8.4 + Redis 8 + API instances | Cross-org `404`, Handler DOB redaction (DTOs, CSV, WS, audit), Adjuster claim scope, `approver !== acknowledger`, SSRF DNS-rebinding checks |
| **4. Concurrency & Multi-API** | Vitest + parallel `Promise.all` + Socket.IO clients + Docker CLI | Real Nginx (`:8080`) -> `api-1` & `api-2`, MySQL 8.4, Redis 8 | Nginx `X-Instance-Id` round-robin & `api-1` failover, cross-instance WS fanout, `409` optimistic lock race, 5-way `SELECT ... FOR UPDATE` payment race |
| **5. Browser E2E** | Playwright / Antigravity Browser | Full Docker Compose stack (`nginx` on `:8080`, `api-1`, `api-2`, `worker`, `mailpit`) | End-to-end multi-role UI journeys, live updates across tabs, presence badges, `409` conflict banner, Reports & CSV download |
| **6. Performance (200k)** | Node timing/benchmark script + `mysql2` `EXPLAIN` | Real MySQL 8.4 + SeaweedFS S3 + BullMQ `worker` with 200,000 Org-1 claims | `seed:large` `< 600s`, claim list filter/sort `p95 < 500ms`, report summary `p95 < 1500ms`, 200k CSV export `< 60s` |
| **7. Clean Ubuntu 24.04 QA** | Fresh `git clone` + Docker Engine 27 + Compose v2 ONLY | Clean Ubuntu 24.04 x86_64 host (zero host `node`, `npm`, `make`) | Exact `README.md` commands end-to-end |

All automated tests execute via Docker Compose (no host Node required):
```bash
docker compose --profile test run --rm test-runner
```

---

## 2. Unit Testing Strategy (Vitest)

### 2.1 PDF Extraction & Confidence Scoring (`server/src/domain/` & `server/src/worker/`)
- **Provided Sample Fixtures (`samples/`)**:
  - `samples/sample-1.pdf` (`%PDF-1.4`, `/WinAnsiEncoding`, octal `\243` = `£`, `'` operator):
    - Asserts `policyNumber = "HH-3318402"` (`0.95`), `policyholderName = "Helen Marsh"` (`0.90`), `dateOfIncident = "2026-11-22"` (`0.95`), `typeOfLoss = "WATER_DAMAGE"` (`0.95`), `amountClaimed = "2145.00"` (`0.95`), `description` contains `"pipe under the bathroom sink"` (`0.90`).
  - `samples/sample-2.pdf` (`Policy no. CT-4471209`, `Insured: Tom Whitaker`, `Date of loss: 26 Nov 2026`, `What happened:`, `Total claimed 1,320.00`, **missing `Type of loss` line**):
    - Asserts `policyNumber = "CT-4471209"` (`0.95`), `policyholderName = "Tom Whitaker"` (`0.90`), `dateOfIncident = "2026-11-26"` (`0.95`), `amountClaimed = "1320.00"` (`0.85` — explicit label without currency symbol), `typeOfLoss = "THEFT"` (inferred from `"bicycle was taken from the locked shed"` with confidence `0.55–0.85`), `description` (`0.90`).
  - `samples/sample-3.pdf` (`LL-5590034`, `Priya Nair`, `2026-11-29`, `Accidental damage`, `\243785.40`):
    - Asserts `policyNumber = "LL-5590034"`, `policyholderName = "Priya Nair"`, `dateOfIncident = "2026-11-29"`, `typeOfLoss = "ACCIDENTAL_DAMAGE"`, `amountClaimed = "785.40"` (`0.95`), `description` contains `"ceramic hob"`.
- **Synthetic PDF Fixtures (Generated in Test Suite)**:
  - `FlateDecode` compressed stream with `TJ`/`Tj` text arrays and `ToUnicode` CMap (browser print-to-PDF simulation).
  - Multi-line wrapped descriptions and `DD/MM/YYYY` / `D Month YYYY` dates.
  - Missing fields (e.g., no `Policy number` or no `Amount claimed` -> `null` + `0.00` confidence).
  - Keyword inference cases for all 6 `type_of_loss` enums (`WATER_DAMAGE`, `FIRE`, `THEFT`, `STORM`, `ACCIDENTAL_DAMAGE`, `OTHER`).
  - Image-only / empty-text PDF -> `extraction_status = 'COMPLETED'`, all field confidences `0.00`, `NO_EMBEDDED_TEXT` warning flag, zero worker crash.

### 2.2 Business-Day Deadline & DST Calculator (`server/src/domain/`)
- Receipt on Monday–Thursday -> same local receipt date, adds `N` Mon–Fri days, deadline `23:59:59.999` in `org.timezone` converted to UTC.
- Receipt on Friday (e.g. `N = 5`) -> skips Saturday/Sunday -> next Friday `23:59:59.999` local.
- Receipt on Saturday (`+2d` -> Monday) and Sunday (`+1d` -> Monday) in `org.timezone` -> counts `N` business days starting from Monday.
- Late-night UTC edge case: `2026-06-12 23:30:00Z` in `Europe/London` (BST = UTC+1) is Saturday `00:30` local -> treated as Saturday -> rolls to Monday!
- DST transitions: Spring-forward (23-hour day in `Europe/London` & `America/New_York`) and Fall-back (25-hour day) verify local wall-clock `23:59:59.999` converts accurately to UTC.
- Custom `acknowledgementBusinessDays` boundaries (`1` and `60`).

### 2.3 Dynamic Approval Rule Engine (`server/src/domain/`)
- **All 5 Operators**: `EQUALS`, `DOES_NOT_EQUAL`, `GREATER_THAN`, `LESS_THAN`, `IS_ONE_OF` across `amount_claimed` (minor-unit numeric), `type_of_loss`, `cover_type`, and `days_from_incident_to_receipt`.
- **Combinators**: `AND` vs `OR`.
- **Priority Ordering & Inactive Rules**: Ascending `priority_order`, first match wins; `is_active = false` skipped.
- **Outcomes**: `REQUIRE_APPROVAL` (`1..3` approvals; `ALL_ADJUSTERS`, `ALL_ADMINS`, `NAMED_USERS`; priorities `LOW`/`NORMAL`/`HIGH`/`URGENT`) and `AUTO_DENY` (with `deny_reason`).
- **Default Fallback**: Zero matching rules -> `1` approval from `ALL_ADJUSTERS` at `NORMAL` priority, `matched_rule_id = null`.
- **Incident-to-Receipt Edge Cases**: Calendar days in `org.timezone` including weekends, clamped to `>= 0` (if `incident_date > localDate(received_at)`), and `incident_date = null` evaluates numeric comparisons to `false`.

### 2.4 Minor-Unit Payment Bounds & State Guards (`server/src/domain/`)
- Integer pence/cents arithmetic prevents floating-point drift (e.g. `19.99 + 0.01 === 20.00`, `18450.00 - 250.00 === 18200.00`).
- `amountPayable = max(0, settlementAmount - excessSnapshot)` tested for `settlement = 0`, `excess > settlement`, `excess === settlement`, and normal positive payable.
- Positive payment bound (`amount <= 0` rejected).

---

## 3. Integration Testing Strategy (Real Services Inside Docker)

All integration tests run against real `mysql`, `redis`, `s3` (SeaweedFS), `mailpit`, and API/worker processes:

1. **Auth, Org Settings & Users**:
   - `POST /api/v1/auth/login` (`bcrypt` + 8h `HS256` JWT) & `GET /api/v1/auth/me`.
   - `PATCH /api/v1/organisation` validates `timezone` (valid IANA), `currency` (3-letter ISO), `acknowledgementBusinessDays` (`1..60`), writes `audit_logs`.
2. **Claim Upload, S3 & Extraction Pipeline**:
   - `POST /api/v1/claims` uploads real `sample-1/2/3.pdf` to SeaweedFS S3, verifies S3 object exists via `HeadObjectCommand`, verifies `GET /api/v1/claims/:id/document` returns exact bytes.
   - Rejects non-PDF (`text/plain` or fake `.pdf` missing `%PDF-` header -> `400`) and rejects a `10.1 MB` PDF upload with `413` **through Nginx** (`:8080`, verifying `client_max_body_size 12m` passes the `10.1 MB` payload to Express/multer for deterministic `413` error handling while valid `<= 10 MB` PDFs succeed).
   - Polls/awaits BullMQ `pdf-extraction` completion and verifies persisted extracted values & confidence JSON (including `pdfjs-dist` running inside `node:26-alpine`).
3. **Full 7-State Workflow & Rules**:
   - `REPORTED` -> `acknowledge` without `policyId` fails `422 POLICY_REQUIRED`.
   - Linking policy + acknowledging evaluates rules: tests `AUTO_DENY` -> `DENIED`, `REQUIRE_APPROVAL` -> `IN_ASSESSMENT`, and 0-rule fallback.
   - Setting `settlementAmount` in `IN_ASSESSMENT`, giving 1 of 2 approvals, then editing `settlementAmount` -> asserts first approval `invalidated_at IS NOT NULL` and 2 fresh approvals are required.
   - `request-info` -> `INFORMATION_REQUESTED` -> `respond-info` increments `assessment_cycle`, clears `settlementAmount`, and re-evaluates rules; also tests `INFORMATION_REQUESTED` -> `respond-info` hitting an `AUTO_DENY` rule transitions directly to `DENIED` (final) and emails the acknowledger.
   - `reassign` (`ADMIN`) switches active approvers to `NAMED_USERS` and rejects `required_approvals_count > approverUserIds.length` (`400`).
   - `0`-payable (`excess >= settlement`) `APPROVED` claim transitions via `POST /api/v1/claims/:id/settle` to `SETTLED`.
4. **Mailpit Email Verification (`GET http://mailpit:8025/api/v1/messages`)**:
   - Clears Mailpit inbox (`DELETE /api/v1/messages`) before each test.
   - **Trigger 1 (`APPROVAL_REQUIRED`)**: Claim enters `IN_ASSESSMENT` (or is reassigned) -> queries Mailpit API and asserts email delivered to eligible Adjusters/Admins (excluding acknowledger).
   - **Trigger 2 (`CLAIM_DENIED_OR_INFO_REQUESTED`)**: Claim denied or info requested -> asserts email delivered to `acknowledged_by_user_id` Handler.
   - **Trigger 3 (`ACKNOWLEDGEMENT_OVERDUE`)**: Insert/backdate `REPORTED` claim with past `acknowledgement_deadline_at`, trigger worker `overdue-deadline-scan`, assert email delivered to all active `ADMIN`s in that org **once** (`overdue_notified_at` prevents duplicates on next tick).
5. **Local HTTP Webhook Receiver & SSRF Protection**:
   - Spins up an ephemeral HTTP server inside the Docker test network (`WEBHOOK_ALLOW_PRIVATE_NETWORKS=true` for integration suite).
   - Verifies `claim.status_changed`, `claim.approved`, and `claim.payment_recorded` payloads arrive with valid `X-Heron-Signature: sha256=<hmac>`, explicitly asserting dual-webhook dispatch: final approval emits **both** `claim.approved` and `claim.status_changed`; first partial payment (`APPROVED` -> `PARTLY_PAID`) emits `claim.payment_recorded` + `claim.status_changed`; a subsequent partial payment (staying `PARTLY_PAID`) emits `claim.payment_recorded` only; and final payment (`SETTLED`) emits `claim.payment_recorded` + `claim.status_changed`.
   - Forces receiver to return `500` on attempt 1 and `200` on attempt 2 -> verifies BullMQ retry updates `webhook_deliveries` from `PENDING` to `DELIVERED` with `attempt_count >= 2`.
   - With `WEBHOOK_ALLOW_PRIVATE_NETWORKS=false` (default security behavior), asserts `POST/PATCH /api/v1/webhooks` rejects `127.0.0.1`, `::1`, `169.254.169.254`, `10.0.0.1`, `172.16.0.1`, `192.168.1.1`, and `localhost` with `400`, and verifies worker pre-dispatch DNS check blocks private IPs.
6. **Public Partner API (`/public/v1/*`) & OpenAPI**:
   - Tests `READ_ONLY` (`403` on `POST`), `READ_WRITE` (`POST /claims` with duplicate `externalReference` -> `409`, `POST /payments`), revoked key (`401`).
   - Tests cursor pagination (`changedSince`, `status`, `limit`) across > 2 pages with zero duplicates/gaps.
   - Fires 121 requests in < 60s for one key -> asserts first 120 succeed and 121st returns `429` with `Retry-After` & `X-RateLimit-*` headers.
   - Validates `GET /openapi.json` against OpenAPI 3.1 schema and verifies `/docs` returns `200`.
7. **Audit Logs**:
   - Asserts `audit_logs` records changes for claims, rules, API keys, payments, policy DOB updates (`POLICY_DOB_UPDATED`), and Public API mutations (`actor_type = 'API_KEY'`, `actor_api_key_id`).

---

## 4. Security & RBAC Test Suite

| Security Invariant | Exact Automated Assertions |
|---|---|
| **Cross-Tenant `404` Isolation** | Org A user/API key accessing any Org B `:id` (`/policies/:id`, `/claims/:id`, `/claims/:id/document`, `/approval-rules/:id`, `/api-keys/:id/revoke`, `/webhooks/:id`, `/exports/:id`, `/public/v1/claims/:id`) receives `404` (never `403`). Passing `organisationId: orgB` in request body/query is ignored/rejected. |
| **Handler DOB Redaction (`E1`)** | As `HANDLER`: `GET /policies`, `GET /policies/:id`, `GET /claims/:id` (nested `policy` AND `history`), CSV export download, and Socket.IO `claim:updated` / `claim:created` payloads MUST have `policyholderDob: null` / `"••••-••-••"` and NEVER contain the actual DOB string. `HANDLER` `PATCH /api/v1/policies/:id` updating `excessAmount` while omitting `policyholderDob`, sending `policyholderDob: null`, or sending `policyholderDob: "••••-••-••"` MUST preserve the existing DOB intact in MySQL; `POLICY_DOB_UPDATED` audit log is rejected (`403`) for `HANDLER`. |
| **Adjuster Claim Visibility** | Adjuster A cannot list, view (`404`/`403`), download PDF, export CSV, or join WS room `claim:{id}` for: (a) `REPORTED` claims, (b) `IN_ASSESSMENT` claims where `acknowledged_by_user_id === adjusterA.id`, or (c) `NAMED_USERS` claims excluding Adjuster A unless Adjuster A exists in `claim_decider_history`. |
| **Approver ≠ Acknowledger (`E4`)** | User who acknowledged a claim (including `ADMIN`, and even if explicitly listed in `NAMED_USERS` rule) receives `403 APPROVER_CANNOT_BE_ACKNOWLEDGER` on `POST /approve`. |
| **Role Escalation Guards** | `HANDLER` & `ADJUSTER` receive `403` on `/organisation` `PATCH`, `/users`, `/approval-rules`, `/api-keys`, `/webhooks`, `/reports/summary`, `/audit-logs`, `/payments`, `/settle`, `/reassign`. |

---

## 5. Concurrency & Multi-API Verification

1. **Nginx `api-1` / `api-2` Round-Robin & Failover**:
   - Send 20 sequential requests to `http://localhost:8080/health/ready` and assert both `api-1` and `api-2` appear in `X-Instance-Id` response headers.
   - Run `docker compose stop api-1`; immediately send 20 requests to `http://localhost:8080/health/ready` and authenticated `/api/v1/claims` -> assert 100% `200 OK` served by `api-2`. Restart `api-1` afterwards.
   - Run `docker compose stop mysql`; assert `GET http://localhost:8080/health/ready` returns `503` while `GET /health/live` still returns `200`. Restart `mysql` afterwards.
2. **Cross-Instance Socket.IO Fanout & Presence**:
   - Connect Socket.IO Client A (authenticated as Org 1 Handler) via Nginx (`api-1`), join `claim:{id}`.
   - Connect Socket.IO Client B (authenticated as Org 1 Admin) directly or via `api-2`, join `claim:{id}`.
   - Assert both receive `claim:presence_updated` with 2 viewers.
   - Trigger `PATCH /api/v1/claims/:id` targeting `api-2` -> assert Client A receives `claim:updated` within `1000ms`.
   - Disconnect Client B -> assert Client A receives `claim:presence_updated` with 1 viewer immediately (without waiting 45s for TTL expiry).
3. **Optimistic Locking (`409 VERSION_CONFLICT`)**:
   - Read claim at `version = V`. Fire two concurrent `PATCH /api/v1/claims/:id` requests with `expectedVersion = V` and distinct `description` values via `Promise.all`.
   - Assert exactly one returns `200` (`version = V + 1`) and the other returns `409` with `{ code: "VERSION_CONFLICT", currentClaim }`, and DB retains the winner's edit intact.
4. **5-Way Payment Concurrency Race (`SELECT ... FOR UPDATE`) & App `409` Check**:
   - **Public API 5-Way Overpayment Race**: Given an `APPROVED` claim with `amountPayable = 1000.00`, fire 5 concurrent `POST /public/v1/claims/:id/payments` requests (which carry no `expectedVersion`, while incrementing `claims.version` inside the `SELECT ... FOR UPDATE` transaction) each attempting `amount = 400.00`. Assert `SUM(payments.amount) === 800.00 <= 1000.00` (`2 x 201` succeed, `3 x 422 PAYMENT_EXCEEDS_PAYABLE` fail), `claims.total_paid === 800.00`, and `claims.status === 'PARTLY_PAID'`.
   - **App Payment Stale-`expectedVersion` `409` Test**: Fire two concurrent `POST /api/v1/claims/:id/payments` requests with the same `expectedVersion = V` and `amount = 100.00` -> assert one succeeds (`201`, `version = V + 1`) and the second returns `409 VERSION_CONFLICT` with `currentClaim` rather than double-paying.

---

## 6. Browser E2E Verification (Playwright / Antigravity Browser)

Automated Playwright suite + Antigravity Browser verification during each UI milestone covers:
1. **End-to-End Multi-Role Lifecycle**:
   - Handler signs in -> creates/views Policy (verifies DOB masked) -> uploads `samples/sample-2.pdf` -> observes `extraction_status` transition to `COMPLETED` -> verifies `THEFT` suggestion + confidence badges -> links policy -> acknowledges claim.
   - Adjuster signs in -> sees claim in assessment queue -> views real policyholder DOB -> sets `settlementAmount` -> approves.
   - Admin signs in -> records partial payment (`Partly paid`), then final payment (`Settled`) -> checks Reports & Audit History -> exports CSV and downloads file.
2. **Live Updates, Presence & `409` Conflict UX**:
   - Two browser contexts open on the same claim detail page -> viewer badge displays active viewer -> Context B edits and saves -> Context A sees live update; stale edit in Context A triggers `409` conflict prompt with "Reload latest changes" without losing unsaved input silently.

---

## 7. Performance & 200k Scale Verification

Executed after `seed:large` populates 200,000 claims in Organisation 1 (`Heron Home UK`):

| Check | Command / Measurement | Pass Threshold |
|---|---|---|
| **200k Bulk Seed** | `time docker compose exec -T api-1 node dist/cli/seed-large.js` | `< 600s` (mandatory `< 10 min`) |
| **MySQL Index Usage** | `EXPLAIN` on list default sort, status filter, `overdueOnly=true`, `approverId=<id>`, worker per-org `overdue-deadline-scan` (`idx_claims_org_deadline`), Public API `changedSince`, and 3 report queries | Zero full table scans (`type: ref`/`range`/`index`, `Using index` on covering report queries) |
| **Claim List Latency** | 20 paginated/filtered requests (`status`, `typeOfLoss`, `overdueOnly`, `sortBy=amount_claimed`) on 200k rows | `p95 < 500ms` |
| **Report Summary Latency** | `GET /api/v1/reports/summary?from=...&to=...` across 200k rows | `p95 < 1500ms` |
| **200k Async CSV Export** | `POST /api/v1/claims/exports` (all 200k Org-1 rows) -> poll/WS `export:ready` -> stream download | Completes `< 60s`, line count `200,001` (header + 200k rows), worker RSS memory bounded (`< 512MB`) |

---

## 8. Clean Ubuntu 24.04 x86_64 Deployment Verification

To guarantee compliance with `docs/ASSIGNMENT.md` ("How we will run it"):
1. Provision a clean Ubuntu 24.04 (x86_64) environment (VM or clean container/runner) with **ONLY** Docker Engine 27 and Docker Compose v2 installed (`node`, `npm`, `pnpm`, `make` verified absent via `command -v`).
2. Run `git clone <repo-url> && cd heron-claims`.
3. Execute **verbatim** the commands listed in `README.md`:
   - `docker compose up -d --build`
   - `docker compose exec -T api-1 node dist/cli/seed.js`
   - `docker compose exec -T api-1 node dist/cli/seed-large.js` (timed `< 10 min`)
   - `docker compose --profile test run --rm test-runner`
4. Confirm `http://localhost:8080`, `/openapi.json`, `/docs`, `/health/ready`, and Mailpit `:8025` all function without manual intervention.
