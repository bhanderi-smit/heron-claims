# Heron Claims — Project Progress & Milestone Roadmap (M0–M7)

> **Current Phase**: `All Mandatory Milestones (M0–M7.3) & All Deferred Backlog Items (DEF-1–DEF-5) — Approved by User`
> **Authoritative Inputs**: `docs/ASSIGNMENT.md`, `samples/`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/REQUIREMENTS_TRACEABILITY.md`
> **Rule**: M0 is approved (`2026-12-16`). Every post-M0 feature (`M1.1`–`M7.3`, or approved milestone pair) MUST still stop at Step 4 for Implementation Plan & Dependency Approval before coding.

---

## 1. Independently Designed Milestone Roadmap & Risk-First Rationale

This roadmap is derived directly from `docs/ASSIGNMENT.md` (16 mandatory requirements, 7 technical requirements, clean Ubuntu 24.04 Docker-only evaluation constraints, and submission requirements) and verified inspection of `samples/sample-1.pdf`, `samples/sample-2.pdf`, and `samples/sample-3.pdf`.

### Why This Sequence? (Risk-First Rationale)

1. **M1 first (Infrastructure, Multi-API Compose, Nginx & Migrations)**: `docs/ASSIGNMENT.md` states that submissions are rejected immediately if they fail to start via exact README `docker compose` commands on a clean Ubuntu 24.04 machine with only Docker Engine 27 + Compose v2 (no host Node, no `make`), and mandates `>= 2` API containers behind one load balancer with `/health/live` and `/health/ready`. Validating `docker compose pull` & `up`, multi-stage `client/` SPA serving, Nginx `least_conn` + `ip_hash` WebSocket routing, one-shot `migrate`, `s3-init`, MySQL 8.4, Redis 8, SeaweedFS S3, Mailpit, and `/health/*` probes first eliminates late-stage deployment surprises.
2. **M2 second (Auth, Multi-Tenancy, Org Settings, Users & Policies with DOB Privacy)**: Establishes the strict `organisation_id` tenant boundary (`404` on cross-org access), role RBAC (`HANDLER`, `ADJUSTER`, `ADMIN`), Handler DOB write-only redaction (`E1`), and `audit_logs` foundation before any claim records exist.
3. **M3 third (Claim Upload, S3 Storage & Local PDF Extraction)**: De-risks local `pdfjs-dist` extraction early against `samples/sample-1.pdf`, `sample-2.pdf`, `sample-3.pdf` (including `/WinAnsiEncoding` `\243` -> `£`, missing `Type of loss` inference, unlabeled amounts, `DD Mon YYYY` dates) and synthetic variations (`FlateDecode`, `TJ`/`Tj` arrays, scanned PDFs), plus SeaweedFS S3 multipart upload/streaming.
4. **M4 fourth (Approval Rules, 7-State Workflow & Business-Day Deadlines)**: Delivers the core regulated domain: ordered dynamic rules (`AND`/`OR`, 5 operators, `AUTO_DENY`, default fallback), 7-state machine, settlement-edit approval reset, `approver !== acknowledger`, business-day deadline calculation (`org.timezone`, weekend -> Monday), 1-minute overdue scanner, and all 3 Mailpit email triggers.
5. **M5 fifth (Payments Ledger, Live Multi-API Updates, Presence & Optimistic Locking)**: Adds minor-unit payment concurrency (`SELECT ... FOR UPDATE`), `0`-payable settle, cross-instance Socket.IO fanout via `@socket.io/redis-adapter`, socket-keyed Redis presence cleanup, and `409 VERSION_CONFLICT` optimistic locking.
6. **M6 sixth (Public Partner API, Rate Limiting, OpenAPI, Webhooks & Full Audit)**: Exposes `/public/v1/*` with SHA-256 API keys, cursor pagination (`changedSince`), Redis sliding-window `429` throttling, auto-generated `/openapi.json` + `/docs`, SSRF-safe HMAC-SHA256 webhooks with BullMQ retries, and full Audit History UI.
7. **M7 seventh (200k Bulk Seeder, Reports, Async CSV Export, Clean Ubuntu QA & README)**: Proves production scale (`seed:large` 200,000 Org-1 claims `< 10 min`, fast indexed reports, streaming 200k S3 CSV export) and finalizes clean-Ubuntu fresh-clone verification and `README.md`.

### Milestone Dependency Overview

| Milestone | Scope Summary | Depends On | Independently Testable Features | Key Mandatory Coverage |
|---|---|---|---|---|
| **M0** | Project Discovery, Architecture, ADRs, Traceability, Roadmap, QA/Test Strategy, Skills | — | M0 Documentation & Review | Governance, ADRs 001–015, E1–E12, Req 1–16 trace |
| **M1** | Infrastructure, Multi-API Compose (`api-1`/`api-2`), Nginx SPA/Proxy, `migrate`, `s3-init`, Healthchecks | M0 Approval | `M1.1`, `M1.2` | Tech 1–4, Clean Ubuntu Docker-only base |
| **M2** | Auth, Org Settings, Users CRUD, Policies CRUD + Handler DOB Privacy + Audit Foundation | M1 | `M2.1`, `M2.2` | Req 1, Req 2, Req 15 (partial), Req 16 |
| **M3** | Claim PDF Upload (`<=10MB`), SeaweedFS S3 Storage, Local `pdfjs-dist` Worker & Review/Link UI | M2 | `M3.1`, `M3.2` | Req 3, Req 4, Tech 5 |
| **M4** | Dynamic Approval Rules, 7-State Workflow, Business-Day Deadlines, Overdue & Email Triggers | M3 | `M4.1`, `M4.2`, `M4.3` | Req 5, Req 6, Req 8, Req 9 (partial), Req 13 |
| **M5** | Payments (`SELECT ... FOR UPDATE`), Cross-API Socket.IO Live Updates, Presence & `409` Lock | M4 | `M5.1`, `M5.2` | Req 7, Req 9 (complete), Req 10, Req 15 (payments) |
| **M6** | Public API (`/public/v1/*`), Redis `429`, OpenAPI 3.1, SSRF-Safe Webhooks & Audit UI | M5 | `M6.1`, `M6.2` | Req 11, Req 12, Req 15 (complete) |
| **M7** | Standard & 200k Seeders, Admin Reports, Async 200k CSV Export, Clean Ubuntu QA & README | M6 | `M7.1`, `M7.2`, `M7.3` | Req 14, Tech 6–7, Clean Ubuntu & GitHub Submission |

---

## 2. Detailed Feature-by-Feature Checklist (M0–M7)

### M0: Discovery, Architecture, Governance & Independent Review
- **Status**: `[x]` Deliverables authored; `[x]` Explicit User Approval (Signed off `2026-12-16`)
- **Deliverables**: `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/REQUIREMENTS_TRACEABILITY.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/TEST_STRATEGY.md`, `docs/QA_RUNBOOK.md`, `docs/AGENT_EXECUTION_GUIDE.md`, and 4 skills in `.agents/skills/*/SKILL.md`.
- **Gate**: Zero application code, zero `npm install`, zero Docker containers created; `docs/ASSIGNMENT.md` and `samples/` untouched; independent review & audit passed.

---

### M1: Infrastructure, Multi-API Compose, Nginx & Migrations

#### `M1.1` — Two-Project Skeleton (`server/` + `client/`), Multi-Container Docker Compose, Nginx & Health Probes
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: M0 User Approval
- **Scope**:
  - Two standalone TypeScript projects: `server/` (Node 26 LTS, Express 5.x, TS 5, `src/api/`, `src/worker/`, `src/domain/`, `src/db/`, `src/cli/`, `tests/`) and `client/` (React 19.2.7+, Vite 8.4.4, Tailwind CSS v4 + `@tailwindcss/vite`, `react-router` v8.5.4 `createBrowserRouter`/`RouterProvider`, TanStack Query, TS 5, S3/CloudFront-ready static build with `/config.json`). Pinned lockfiles generated inside `node:26-alpine`.
  - `compose.yaml` + `.env.example`: `mysql:8.4`, `redis:8-alpine`, `s3` (`chrislusf/seaweedfs:4.58`), one-shot `s3-init` (`node dist/cli/s3-init.js`), `mailpit` (`axllent/mailpit:v1.35.1`), one-shot `migrate` (`node dist/cli/migrate.js`), `api-1`, `api-2`, `worker` (`:3001` health probes), `nginx` (`nginx:stable-alpine` on `:8080`, `client_max_body_size 12m`), and `--profile test` `test-runner`.
  - `GET /health/live` (`200 { status: "ok", instanceId }`) and `GET /health/ready` (`200 { status: "ready", checks: { mysql, redis, s3 } }` or `503`).
  - Nginx `upstream api_backend` (`least_conn`, `api-1:3000`, `api-2:3000`, `proxy_next_upstream error timeout http_502 http_503`) and `upstream socket_backend` (`ip_hash` for `/socket.io/`).
- **Measurable Acceptance Criteria**:
  1. `docker compose pull` and `docker compose up -d --build` exit `0` on clean host with zero host Node/make (verifying all pinned images including `chrislusf/seaweedfs:4.58` pull cleanly).
  2. `http://localhost:8080/` and `/claims` serve the React shell (`200 OK`, `text/html`).
  3. `GET http://localhost:8080/health/ready` returns `200` and alternates `X-Instance-Id` across `api-1` and `api-2`.
  4. Stopping `api-1` (`docker compose stop api-1`) keeps `GET /health/ready` returning `200` via `api-2`.
  5. Stopping `mysql` flips `GET /health/ready` to `503` within probe timeout.
  6. `docker compose --profile test run --rm test-runner` executes cleanly inside Docker with zero host Node/make.
- **Automated Verification**: Compose pull + multi-stage build + round-robin `X-Instance-Id` check + `api-1` stop failover + `mysql` stop `503` + worker `:3001` probe + Mailpit `:8025` check + `test-runner` integration suite.
- **Evidence Log (`2026-12-16`)**:
  - `docker compose pull` & `docker compose up -d --build` exited `0`; all 8 runtime services `Up (healthy)`, `migrate` & `s3-init` `Exited (0)` (idempotent re-runs exited `0`).
  - 10 requests to `http://localhost:8080/health/ready` alternated `api-1`/`api-2` `200 OK` (`{"mysql":"ok","redis":"ok","s3":"ok"}`).
  - `docker compose stop api-1` -> 6/6 requests returned `200 OK` via `api-2`; after `docker compose start api-1`, both instances resumed alternating.
  - `docker compose stop mysql` -> `/health/live` returned `200`, `/health/ready` returned `503`; after `docker compose start mysql`, `/health/ready` recovered to `200`.
  - Worker `:3001/health/ready` returned `200`; Mailpit `:8025/api/v1/messages` returned `200`; `/`, `/claims` (`200 text/html`), `/config.json` (`200 application/json`), compiled Tailwind CSS v4 bundle verified (`200`, `11,865` bytes).
  - *Note*: Automated Antigravity Browser subagent could not attach to Chrome (`DevToolsActivePort` not enabled on host); HTTP-level SPA/asset/deep-link checks passed and manual browser inspection is included in Step 10.

#### `M1.2` — Knex Schema Migrations (All 15 Tables) & Domain Foundation (`server/src/domain/`)
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M1.1`
- **Scope**:
  - Knex configuration (`server/src/db/knexConfig.ts`) & initial migration (`server/src/db/migrations/20261216000001_initial_schema.ts`) creating all 15 MySQL 8.4 `InnoDB` (`utf8mb4_unicode_ci`) tables, `CHAR(36) ascii_general_ci` PKs/FKs, `claim_approvals.active_flag` virtual column + unique active index, and all 13 composite 200k indexes on `claims`.
  - One-shot `migrate` service runs migrations before `api-1`, `api-2`, and `worker` start (`service_completed_successfully`).
  - `server/src/domain/` foundation: monotonic RFC 9562 UUIDv7 generator (`uuid.ts`), exact integer minor-unit money helpers (`money.ts`), canonical enums (`enums.ts`), and shared Zod schemas (`schemas.ts`).
- **Measurable Acceptance Criteria**:
  1. All 15 tables, foreign keys, `active_flag` virtual column + unique index on `claim_approvals`, and composite 200k indexes exist in MySQL 8.4.
  2. Re-running `migrate` is idempotent (no errors on already-applied migrations).
  3. `server/src/domain/` unit tests pass for UUIDv7 monotonicity/format and minor-unit money conversion (`18450.00` <-> `1845000`).
- **Automated Verification**: `docker compose --profile test run --rm --build test-runner` + MySQL `SHOW TABLES` & `INFORMATION_SCHEMA` checks inside Docker.
- **Evidence Log (`2026-12-16`)**:
  - `SHOW TABLES` confirmed all 15 domain tables + `knex_migrations`/`knex_migrations_lock`; `docker compose run --rm migrate` idempotency check printed `Schema already up to date (batch 1).`
  - `docker compose --profile test run --rm --build test-runner` passed **3 test files, 14/14 tests** in `679ms`: `tests/unit/money.test.ts` (6), `tests/unit/uuid.test.ts` (4), `tests/integration/schema-and-health.test.ts` (4 — including real MySQL `ER_DUP_ENTRY` enforcement on duplicate active `claim_approvals` and permitting fresh approval once `invalidated_at` is set).

---

### M2: Auth, Multi-Tenancy, Org Settings, Users & Policies (DOB Privacy)

#### `M2.1` — JWT Auth, Tenant Middleware, Org Settings & Users CRUD
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M1.2`
- **Scope**:
  - `POST /api/v1/auth/login` (`bcryptjs` cost 10, `HS256` 8h JWT), `GET /api/v1/auth/me`.
  - Auth & tenant middleware deriving `organisationId` exclusively from verified JWT + active user check (`401`/`403`), rejecting Public API keys (`hc_live_*`) on `/api/v1/*`, ignoring client-supplied `organisationId`, returning `404` on cross-tenant `:id` lookups.
  - `GET/PATCH /api/v1/organisation` (`name`, `timezone`, `currency`, `acknowledgementBusinessDays` `1..60`, `ADMIN` only for `PATCH`, writes `audit_logs` `ORGANISATION_UPDATED`).
  - `GET/POST/PATCH /api/v1/users` (`ADMIN` only, user `timezone`, `role`, `isActive`, self-deactivation & last-active-admin guards).
  - Idempotent demo seed foundation (`server/src/cli/seed.ts`): 2 orgs (`Heron Home UK`, `Merlin Property Insurance`), 6 users (`ADMIN`/`HANDLER`/`ADJUSTER` per org), 4 policies.
  - React Login page, `AuthContext`, `RequireAuth`/`RequireRole` guards, `AppShell`, Admin Org Settings & Users management views.
- **Measurable Acceptance Criteria**:
  1. Valid login returns JWT + user (`timezone`, `role`, `organisationId`); invalid credentials & inactive users return `401`.
  2. Non-Admin calling `PATCH /organisation` or `/users` receives `403`.
  3. Updating `acknowledgementBusinessDays` to `0` or `61` returns `400`; valid update (`1..60`) persists and logs `audit_logs` (`ORGANISATION`).
  4. Browser E2E: Login as Admin, update Org timezone/currency/SLA days, create a Handler user, and log in as the new Handler.
- **Automated Verification**: Vitest + Supertest integration suite against real MySQL + Nginx `api-1`/`api-2` + Antigravity Browser check.
- **Evidence Log (`2026-12-16`)**:
  - `docker compose up -d --build` exited `0`; all 8 runtime containers `Up (healthy)`.
  - `docker compose exec -T api-1 node dist/cli/seed.js` succeeded idempotently (`Created 2 orgs, 6 users, 4 policies`, second run `Created 0 orgs, 0 users, 0 policies`).
  - `docker compose --profile test run --rm --build test-runner` passed **5 test files, 27/27 tests** in `1.84s`: `money.test.ts` (6), `uuid.test.ts` (4), `schema-and-health.test.ts` (4), `auth-and-policy-dto.test.ts` (6), `m2-auth-org-users-policies.test.ts` (7 — verifying valid/invalid/inactive login, `hc_live_*` rejection, JWT across `api-1` & `api-2` via Nginx, Admin-only org/users RBAC, SLA `0`/`61` rejection, `audit_logs` `ORGANISATION_UPDATED`, self-deactivation/last-admin guards, immediate deactivation, and cross-org `404`).
  - *Note*: Automated Antigravity Browser subagent could not attach to Chrome (`DevToolsActivePort` ENOENT on host); live HTTP SPA & API smoke checks via `http://localhost:8080` passed and manual browser walkthrough steps are provided for Step 10.

#### `M2.2` — Policies CRUD, Handler Write-Only DOB Redaction & Audit Foundation
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M2.1`
- **Scope**:
  - `GET /api/v1/policies` (search `q`, `coverType`, base64url keyset cursor pagination), `POST /api/v1/policies`, `GET /api/v1/policies/:id`, `PATCH /api/v1/policies/:id`.
  - Central role-aware Policy DTO serializer (`server/src/domain/policyDto.ts`, `E1`): `HANDLER` receives `policyholderDob: null` and `policyholderDobMasked: "••••-••-••"` on all `POST`/`GET`/`PATCH` responses; `ADJUSTER` and `ADMIN` receive `YYYY-MM-DD`.
  - Preserving existing `policyholder_dob` when a `HANDLER` edits other fields (e.g., `excessAmount`) and omits DOB or submits `null`/empty/`"••••-••-••"`; logging `POLICY_CREATED`, `POLICY_UPDATED`, and `POLICY_DOB_UPDATED` in `audit_logs` (Admin-only visibility).
  - React Policies list, create modal, edit modal (enforcing masked/optional-replacement DOB UX for Handlers and clear DOB display for Adjusters/Admins), and detail modal.
- **Measurable Acceptance Criteria**:
  1. `HANDLER` creates policy with `policyholderDob: "1985-04-12"` (`201`), then immediately `GET /policies/:id` returns `policyholderDob: null` and `policyholderDobMasked: "••••-••-••"`.
  2. `ADJUSTER` and `ADMIN` in the same org receive `policyholderDob: "1985-04-12"`.
  3. `HANDLER` updates `excessAmount` omitting DOB -> stored DOB remains `"1985-04-12"`.
  4. `HANDLER` from Org A requesting Org B policy ID receives `404`.
  5. Browser E2E verifies Handler cannot see DOB in UI or network payload, while Adjuster/Admin can.
- **Automated Verification**: Integration RBAC/DOB redaction test suite + cross-org `404` tests + live Nginx smoke check.
- **Evidence Log (`2026-12-16`)**:
  - Verified in `m2-auth-org-users-policies.test.ts` (part of `27/27` passing in Docker `test-runner`): `HANDLER` `POST`/`GET`/`PATCH` responses mask DOB (`null` + `"••••-••-••"`) with zero raw DOB leakage; `ADJUSTER`/`ADMIN` receive `"1985-04-12"`; `ADJUSTER` write attempts return `403`; `HANDLER` partial `PATCH` omitting DOB / passing `null` / passing `"••••-••-••"` leaves MySQL `policyholder_dob` intact with `0` `POLICY_DOB_UPDATED` audits; explicit DOB update logs `POLICY_DOB_UPDATED` with before/after DOB in `audit_logs`; cross-org `GET`/`PATCH` returns `404`; client-supplied `organisationId` is ignored; search, `coverType`, and cursor pagination verified.
  - Verified live via `http://localhost:8080`: SPA routes (`/`, `/login`, `/policies`, `/admin/users`, `/admin/settings`, `/claims`) return `200 text/html`; seeded `HH-3318402` returns masked DOB to `handler@heronhome.test`, `1978-06-14` to `adjuster@heronhome.test` & `admin@heronhome.test`, and `HTTP 404` to `admin@merlinproperty.test`.

---

### M3: Claim Upload, S3 Storage & Local PDF Extraction

#### `M3.1` — Multipart PDF Upload (`<=10MB`) to SeaweedFS S3 & `Reported` Claim Creation
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M2.2`
- **Scope**:
  - `POST /api/v1/claims` (`HANDLER`/`ADMIN` only, `multipart/form-data`, field `file`, `<= 10 MB`, MIME + `%PDF-` magic-byte check).
  - Uploads PDF to SeaweedFS/S3 via `@aws-sdk/client-s3` (`S3_ENDPOINT`, `S3_FORCE_PATH_STYLE`, env-driven for AWS S3 parity).
  - Creates `claims` row in `REPORTED` with `received_at = UTC_NOW()`, temporary `+5d` placeholder `acknowledgement_deadline_at` (until `M4.3` replaces it with the full org-timezone/weekend/business-day calculator `E6`), `extraction_status = 'PENDING'`, and enqueues BullMQ `pdf-extraction` job.
  - `GET /api/v1/claims/:id/document` streams original PDF from S3 (tenant + Adjuster visibility enforced).
  - `GET /api/v1/claims` (initial list with state/deadline/overdue flags) and `GET /api/v1/claims/:id`.
- **Measurable Acceptance Criteria**:
  1. Uploading `sample-1.pdf` as `HANDLER` returns `201` in `REPORTED` state, stores object in S3 bucket `heron-claims`, and `GET /claims/:id/document` streams valid `%PDF-` bytes.
  2. Uploading non-PDF (`.txt` renamed `.pdf` without `%PDF-` header) returns `400`; uploading `> 10 MB` returns `413`.
  3. `ADJUSTER` calling `POST /api/v1/claims` receives `403`.
- **Automated Verification**: Integration multipart + SeaweedFS S3 object + magic-byte/size rejection tests.
- **Evidence Log (`2026-12-16`)**:
  - `docker compose up -d --build` exited `0`; all 8 runtime services `Up (healthy)` (`api-1`, `api-2`, `worker`, `nginx`, `mysql`, `redis`, `s3`, `mailpit`).
  - Verified in `server/tests/integration/m3-claims-upload-extraction.test.ts` (part of **7 files, 38/38 tests** passing in `2.24s` inside Docker `test-runner`): `HANDLER` upload of `sample-1/2/3.pdf` via Nginx returns `201` (`REPORTED`, `CLM-YYYYMMDD-*`), `HeadObjectCommand` confirms SeaweedFS S3 persistence in `heron-claims`, and `GET /api/v1/claims/:id/document` streams byte-identical `%PDF-` contents; bad MIME & spoofed non-`%PDF-` return `400`, `> 10 MB` returns `413` with `0` rows persisted, and `ADJUSTER` upload returns `403`.

#### `M3.2` — Local `pdfjs-dist` Extraction Worker, Confidence Scoring & Claim Review UI
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M3.1`
- **Scope**:
  - `server/src/worker/` `pdf-extraction` consumer using `pdfjs-dist` (Node legacy build) with `(page, -y, x)` coordinate sorting, `/WinAnsiEncoding` (`\243` -> `£`), `FlateDecode`, and `TJ`/`Tj` decoding.
  - Deterministic field extractor (`policyNumber`, `policyholderName`, `dateOfIncident`, `amountClaimed`, `description`, `typeOfLoss` + keyword inference) and `[0.00, 1.00]` confidence scorer (`E8`).
  - Graceful fallback for scanned/no-text PDFs (`COMPLETED` with `0.00` confidences + `NO_EMBEDDED_TEXT`).
  - Emits `claim:extraction_completed` (wired for M5 Socket.IO; DB status polls cleanly in M3).
  - `PATCH /api/v1/claims/:id` (`HANDLER`/`ADMIN` in `REPORTED`/`INFORMATION_REQUESTED`) to correct extracted values and link `policyId`.
  - React Claim Upload modal/page, extraction status indicator, confidence badges, side-by-side PDF viewer/download + editable extraction form + policy selector.
- **Measurable Acceptance Criteria**:
  1. `sample-1.pdf` extracts `HH-3318402`, `Helen Marsh`, `2026-11-22`, `WATER_DAMAGE`, `2145.00`.
  2. `sample-2.pdf` extracts `CT-4471209`, `Tom Whitaker`, `2026-11-26`, `1320.00`, and infers `THEFT` (`0.55–0.85` confidence) from `"bicycle was taken from the locked shed"`.
  3. `sample-3.pdf` extracts `LL-5590034`, `Priya Nair`, `2026-11-29`, `ACCIDENTAL_DAMAGE`, `785.40`.
  4. Synthetic compressed (`FlateDecode`), multi-line, missing-field, and image-only/empty-text PDFs extract deterministically without crashing the worker, and `pdfjs-dist` ESM / legacy Node build loads cleanly inside the `node:26-alpine` `worker` and `test-runner` containers.
  5. Browser E2E: Handler uploads `sample-2.pdf`, sees `Theft` suggestion + confidence scores, edits/links policy, and saves.
- **Automated Verification**: Vitest unit tests on `sample-1/2/3.pdf` + synthetic PDFs + real worker/S3 (`node:26-alpine`) integration test + live Nginx SPA check.
- **Evidence Log (`2026-12-16`)**:
  - `docker compose --profile test run --rm --build test-runner` passed **7 test files, 38/38 tests** in `2.24s`:
    - `tests/unit/pdf-extractor.test.ts` (7 tests): verified `sample-1.pdf` (`HH-3318402`, `Helen Marsh`, `2026-11-22`, `WATER_DAMAGE`, `2145.00` via `\243` -> `£`), `sample-2.pdf` (`CT-4471209`, `Tom Whitaker`, `2026-11-26`, `1320.00` `0.85`, inferred `THEFT` `0.80`), `sample-3.pdf` (`LL-5590034`, `Priya Nair`, `2026-11-29`, `ACCIDENTAL_DAMAGE`, `785.40`), `FlateDecode` + `TJ` + out-of-order `(x, y)` + `DD/MM/YYYY` + `STORM` inference, unlabelled/missing fields, scanned `NO_EMBEDDED_TEXT` (`0.00` confidences), and corrupted PDF error handling.
    - `tests/integration/m3-claims-upload-extraction.test.ts` (4 tests): verified live `worker-1` (`pdfjs-dist@5.7.284`) completing extraction on all 3 samples + scanned PDF + corrupted PDF (`FAILED` without crashing worker `/health/ready` `200`), `PATCH /api/v1/claims/:id` policy linking + `409 VERSION_CONFLICT` + `422 CLAIM_NOT_EDITABLE` in `IN_ASSESSMENT`, Handler DOB redaction (`null` + `"••••-••-••"`) vs Admin/Adjuster real DOB, full Adjuster visibility predicate (incl. self-acknowledged exclusion & `claim_decider_history`), and cross-org `404`.
  - Live Nginx (`http://localhost:8080`): `/`, `/claims`, `/claims/:id` all return `200 text/html`; `git diff docs/ASSIGNMENT.md samples/` clean.
  - *Note*: Automated Antigravity Browser subagent could not attach to Chrome (`DevToolsActivePort` ENOENT on host); manual browser walkthrough instructions are included for Step 10.

---

### M4: Approval Rules, Workflow State Machine & Business-Day Deadlines

#### `M4.1` — Dynamic Approval Rules CRUD, Reordering & Ordered Rule Evaluator
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M3.2`
- **Scope**:
  - `server/src/domain/approvalRules.ts` & `schemas.ts`: deterministic rule engine with `AND`/`OR` combinators, 5 operators (`EQUALS`, `DOES_NOT_EQUAL`, `GREATER_THAN`, `LESS_THAN`, `IS_ONE_OF`), 4 fields (`amount_claimed` in minor units, `type_of_loss`, `cover_type`, `days_from_incident_to_receipt` in `org.timezone` clamped `>= 0` or `false` when `incident_date` is `null`), ascending `priority_order`, first-match-wins, `AUTO_DENY` vs `REQUIRE_APPROVAL` (`1..3` from `ALL_ADJUSTERS`/`ALL_ADMINS`/`NAMED_USERS`, priority `LOW`/`NORMAL`/`HIGH`/`URGENT`), and default fallback (`1` `ALL_ADJUSTERS` `NORMAL`, `Default: 1 Adjuster (Normal)`).
  - `GET/POST/PATCH/DELETE /api/v1/approval-rules` and `PUT /api/v1/approval-rules/reorder` (`ADMIN` only, tenant-scoped `404`, audited in `audit_logs` `entity_type = 'APPROVAL_RULE'`).
  - React Admin Approval Rules builder UI (`/admin/approval-rules`, `ApprovalRulesPage.tsx`, `ApprovalRuleModal.tsx`): list, create/edit modal with dynamic conditions, move up/down reorder, toggle active, delete, and fallback card.
- **Measurable Acceptance Criteria**:
  1. Unit matrix passes for all 5 operators, `AND`/`OR`, missing `incident_date` (`days_from_incident_to_receipt` -> `false`), priority ordering (first match wins), `AUTO_DENY`, and 0-match fallback.
  2. Non-Admin requests to `/approval-rules` return `403`.
  3. Browser E2E: Admin creates 2 ordered rules, reorders them, toggles one off, and verifies persistence + audit entry.
- **Automated Verification**: Exhaustive Vitest rule-engine unit tests (`tests/unit/approval-rules.test.ts`) + real Docker/Nginx/MySQL integration tests (`tests/integration/m4-rules-and-workflow.test.ts`).
- **Evidence Log (`2026-12-16`)**:
  - `docker compose up -d --build` exited `0`; all 8 runtime containers `Up (healthy)`; `server/` & `client/` compiled cleanly inside `node:26-alpine` with zero new npm packages or DB migrations.
  - `docker compose --profile test run --rm --build test-runner` passed **9 test files, 50/50 tests** in `3.35s`, including `tests/unit/approval-rules.test.ts` (5 tests: timezone-aware calendar-day diffs, all 5 operators x 4 fields with minor-unit precision, `null` field/`incident_date` -> `false`, `AND`/`OR`, inactive skipping, ascending priority first-match-wins, `AUTO_DENY`, default fallback, schema validation) and M4.1 integration tests (Admin CRUD, `PUT /reorder`, toggle active, delete + order compaction, `NAMED_USERS` validation, non-Admin `403`, cross-org `404`, `APPROVAL_RULE` audit logs).
  - Live Nginx verified `/admin/approval-rules` -> `200 text/html`; user manual walkthrough completed & approved.

#### `M4.2` — 7-State Workflow Transitions, Approver ≠ Acknowledger & Reassignment
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M4.1`
- **Scope**:
  - Endpoints in `server/src/api/routes/claims.ts`: `/acknowledge` (`422 POLICY_REQUIRED` if no `policy_id`), `/settlement` (identical no-op vs invalidating active cycle approvals), `/approve` (`403 APPROVER_CANNOT_BE_ACKNOWLEDGER`, `422 SETTLEMENT_AMOUNT_REQUIRED`, `409 ALREADY_APPROVED_IN_CYCLE`, minor-unit `excess_snapshot` & `amount_payable`), `/deny`, `/request-info`, `/respond-info` (single transaction: `assessment_cycle += 1`, invalidates active approvals, clears `settlement_amount`, re-evaluates rules), `/reassign` (`ADMIN` only, `NAMED_USERS`, rejects acknowledger & insufficient `eligibleNew + preservedValid < required`).
  - Enriched `GET /api/v1/claims/:id` with live `approvals`, `assignedApprovers`, and `comments`, and added `approverId` filter on `GET /api/v1/claims`, preserving Adjuster visibility SQL predicate (`claim_decider_history`) and Handler DOB redaction (`E1`).
  - React Claim Detail workflow UI (`ClaimWorkflowBar.tsx`, `ReassignApproversModal.tsx`, `ClaimDetailPage.tsx`, `ClaimsListPage.tsx`): workflow actions bar, self-acknowledge warning, settlement input with reset warning, approval progress tracker, comments/info-request thread, financial/denial summary cards, Admin reassignment modal, and Claims List priority badges + Admin approver filter.
- **Measurable Acceptance Criteria**:
  1. Acknowledger (including `ADMIN`) attempting `POST /approve` receives `403 APPROVER_CANNOT_BE_ACKNOWLEDGER`.
  2. Claim requiring 2 approvals stays `IN_ASSESSMENT` after 1 approval; editing `settlementAmount` invalidates that approval (`invalidated_at IS NOT NULL`); 2 fresh approvals from distinct users transition claim to `APPROVED` and snapshot `excess_snapshot` & `amount_payable`.
  3. `request-info` -> `INFORMATION_REQUESTED` -> `respond-info` re-evaluates rules and increments `assessment_cycle`.
  4. Adjuster cannot read claims in `REPORTED` or claims assigned only to other `NAMED_USERS`, unless present in `claim_decider_history`.
- **Automated Verification**: Real Docker/MySQL/Nginx integration suite (`tests/integration/m4-rules-and-workflow.test.ts`).
- **Evidence Log (`2026-12-16`)**:
  - Verified in `tests/integration/m4-rules-and-workflow.test.ts` (part of **9 files, 50/50 tests** passing in `3.35s` inside Docker `test-runner`): `422 POLICY_REQUIRED`, default fallback, `AUTO_DENY` -> final `DENIED`, `422 SETTLEMENT_AMOUNT_REQUIRED`, identical settlement no-op vs settlement edit invalidating current-cycle approvals, `409 ALREADY_APPROVED_IN_CYCLE`, dual approval -> `APPROVED` with immutable `excess_snapshot` and minor-unit `amount_payable` (including `0.00` payable when `settlement < excess`), strict `403 APPROVER_CANNOT_BE_ACKNOWLEDGER` for `ADMIN` in `NAMED_USERS`, `request-info` -> `respond-info` cycle increment/settlement clear/rule re-evaluation, manual `deny`, Admin `reassign` (`400 INVALID_REASSIGNMENT_TARGET`, `400 INSUFFICIENT_APPROVERS`, preserved approval), `409 VERSION_CONFLICT`, `approverId` filter, Adjuster visibility predicate, Handler DOB redaction, and cross-org `404`.
  - User manual walkthrough completed & approved (`2026-12-16`).

#### `M4.3` — Business-Day Deadlines, 1-Min Overdue Worker & All 3 Email Triggers
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M4.2`
- **Scope**:
  - `server/src/domain/deadlines.ts` business-day deadline calculator (`E6`): evaluates `received_at` in `org.timezone`, Saturday -> Monday (`+2d`), Sunday -> Monday (`+1d`), adds `N` Mon–Fri business days (`1..60`), converts `23:59:59.999` org-local -> exact UTC `acknowledgement_deadline_at` across DST transitions via native `Intl.DateTimeFormat`.
  - BullMQ repeatable job `overdue-deadline-scan` (`* * * * *`) in `server/src/worker/overdueDeadlineWorker.ts`: scans per org via `idx_claims_org_deadline`, atomically stamps `overdue_notified_at` (`WHERE overdue_notified_at IS NULL`), writes `SYSTEM` `CLAIM_OVERDUE_NOTIFIED` audit log, and enqueues `ACKNOWLEDGEMENT_OVERDUE` email to all active `ADMIN`s in that org once.
  - BullMQ `email-notification` queue + `nodemailer` (`server/src/infra/mailer.ts`, `server/src/worker/emailNotificationWorker.ts`) -> Mailpit (`:1025`) for all 3 triggers: (1) `APPROVAL_REQUIRED` (on `acknowledge`, `respond-info`, `reassign`, excluding `acknowledged_by_user_id`), (2) `CLAIM_DENIED_OR_INFO_REQUESTED` (on `AUTO_DENY`, `deny`, `request-info` to `acknowledged_by_user_id`), (3) `ACKNOWLEDGEMENT_OVERDUE` (to org `ADMIN`s), strictly omitting `policyholder_dob`.
  - React Claim List & Detail SLA countdown / overdue badges (`formatSlaStatus`) + overdue alert banner.
- **Measurable Acceptance Criteria**:
  1. Unit tests verify Friday/Saturday/Sunday receipt, `Europe/London` & `America/New_York` DST spring-forward/fall-back transitions, and custom `N` (`1..60`).
  2. Integration test against real Mailpit API (`http://mailpit:8025/api/v1/messages`) confirms delivery & recipients for all 3 triggers, and confirms overdue notification fires **once** (`overdue_notified_at` prevents duplicate emails on subsequent 1-min ticks).
- **Automated Verification**: Vitest deadline unit suite (`tests/unit/deadlines.test.ts`) + real Mailpit/worker integration test (`tests/integration/m4-deadlines-and-emails.test.ts`).
- **Evidence Log (`2026-12-16`)**:
  - `docker compose up -d --build` exited `0`; all 8 runtime services `Up (healthy)`; `worker-1` logs confirmed `pdf-extraction`, `email-notification`, `overdue-deadline-scan` workers active and repeatable `* * * * *` scheduler registered.
  - `docker compose --profile test run --rm --build test-runner` passed **11 test files, 58/58 tests** in `5.32s`, including `tests/unit/deadlines.test.ts` (5 tests: weekday, Sat/Sun roll to Mon, local midnight timezone shift, `Europe/London` & `America/New_York` DST spring-forward/fall-back, `1..60` bounds) and `tests/integration/m4-deadlines-and-emails.test.ts` (3 tests against live `nginx`, `worker`, MySQL 8.4, Redis 8, and real Mailpit HTTP API `http://mailpit:8025/api/v1/messages`: exact `E6` deadline persisted on `POST /claims`, `* * * * *` scheduler verified, all 3 email triggers delivered to exact recipients excluding acknowledger & omitting DOB, and second overdue scan sent `0` duplicate emails).

---

### M5: Payments Ledger, Live Multi-API Updates, Presence & Optimistic Locking

#### `M5.1` — Payments Ledger (`SELECT ... FOR UPDATE`), `0`-Payable Settle & Claim List Completeness
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M4.3`
- **Scope**:
  - Minor-unit payment calculations (`E10`), shared transactional `recordClaimPayment` (`server/src/api/services/payments.ts`), `POST /api/v1/claims/:id/payments` (`ADMIN` only in App API) inside MySQL transaction with `SELECT ... FOR UPDATE` on `claims` row, rejecting `amount <= 0` (`422 INVALID_PAYMENT_AMOUNT`), future `paymentDate > localToday(org.timezone)` (`422 INVALID_PAYMENT_DATE`), and overpayment (`422 PAYMENT_EXCEEDS_PAYABLE`), transitioning `APPROVED` -> `PARTLY_PAID` -> `SETTLED` (`settled_at`), incrementing `version`, and writing `PAYMENT` + `CLAIM` `audit_logs`.
  - `POST /api/v1/claims/:id/settle` (`ADMIN` only) marks `APPROVED` claims with `amount_payable === 0.00` as `SETTLED` without creating a `payments` row (`CLAIM_SETTLED_ZERO_PAYABLE`).
  - Enriched `GET /api/v1/claims/:id` with live `payments[]` and `activeViewers[]`; completed `GET /api/v1/claims` filters (`receivedFrom`, `receivedTo` via DST-safe org-timezone UTC bounds, `policyId`, `status`, `approverId`, `typeOfLoss`, `overdueOnly`, `q`), sorting, keyset cursor pagination + bounded numbered pagination (`page <= 100`, `pageSize 1..100`), and React `ClaimPaymentsCard` + `ClaimsListPage` filter/pagination controls.
- **Measurable Acceptance Criteria**:
  1. 5 concurrent internal payment transactions (`SELECT ... FOR UPDATE`) totaling `> amount_payable` never exceed `amount_payable` (`2 x success`, `3 x PAYMENT_EXCEEDS_PAYABLE`), and concurrent App `POST /api/v1/claims/:id/payments` calls with the same `expectedVersion` enforce `409 VERSION_CONFLICT` (`VERSION_CONFLICT` + `currentClaim`).
  2. When `excess >= settlementAmount`, `amountPayable === 0.00` and `/settle` transitions directly to `SETTLED`.
  3. All Claim List filters, sorts, and pagination modes work accurately and log payment entries in `audit_logs`.
- **Automated Verification**: Vitest unit (`tests/unit/payments-and-dates.test.ts`) + real Docker/MySQL/Nginx integration (`tests/integration/m5-payments-and-list.test.ts`).
- **Evidence Log (`2026-12-16`)**:
  - `docker compose up -d --build` exited `0`; all 8 runtime services `Up (healthy)`.
  - `docker compose --profile test run --rm --build test-runner` passed **14 test files, 69/69 tests** in `4.87s`, including `tests/unit/payments-and-dates.test.ts` (4 tests) and `tests/integration/m5-payments-and-list.test.ts` (4 tests verifying `422 INVALID_PAYMENT_AMOUNT`, `422 INVALID_PAYMENT_DATE`, `422 PAYMENT_EXCEEDS_PAYABLE`, `422 CANNOT_SETTLE_NONZERO_PAYABLE`, `403` non-Admin, `404` cross-org, `PARTLY_PAID` -> `SETTLED` + dual `audit_logs`, 5-way `SELECT ... FOR UPDATE` race `2 x fulfilled` / `3 x 422 PAYMENT_EXCEEDS_PAYABLE` with exact `800.00` total, App `409 VERSION_CONFLICT` race, `0.00`-payable `/settle` with `0` payment rows, org-timezone `receivedFrom`/`receivedTo`, `policyId`, keyset cursor + bounded numbered `page <= 100` pagination).
  - User manual walkthrough completed & approved (`2026-12-16`).

#### `M5.2` — Socket.IO Redis Adapter Live Updates, Presence & `409` Optimistic Locking
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M5.1`
- **Scope**:
  - Socket.IO server (`socket.io`, `@socket.io/redis-adapter`) attached to `api-1` and `api-2` (`server/src/realtime/{socketServer,events,presence}.ts`), plus `@socket.io/redis-emitter` for `worker` (`claim:extraction_completed`).
  - JWT handshake auth + active DB user check, strict role-scoped rooms (`org:{orgId}:staff`, `org:{orgId}:all_adjusters`, `user:{userId}`, authorized `claim:{claimId}` enforcing tenant + Adjuster visibility SQL predicate on `claim:join`), strictly DOB-free payloads (`E1`).
  - Redis socket-keyed presence hash `presence:claim:{claimId}` (`socketId -> JSON({ userId, fullName, role })`, 45s TTL, 15s client heartbeat, immediate `HDEL` on `claim:leave` and `disconnect` -> emits `claim:presence_updated`).
  - React `SocketProvider`, `useClaimsSocket`, `useClaimPresence`, `ActiveViewersBar`, live TanStack Query invalidation on `ClaimsListPage` & `ClaimDetailPage`, and non-destructive `409 VERSION_CONFLICT` ("Reload Latest Changes") banner using form-hydrated `lastSyncedVersion` across all claim mutations.
- **Measurable Acceptance Criteria**:
  1. Client A connected to `api-1` receives `claim:updated` within `< 1s` when a mutation is submitted to `api-2`.
  2. Handler connected via WS never receives `policyholderDob` in any event payload; Adjuster cannot join `claim:{id}` for unpermitted claims.
  3. Concurrent `PATCH` with stale `expectedVersion` returns `409` without overwriting newer data.
  4. Closing tab / disconnecting removes viewer from `presence:claim:{claimId}` immediately.
- **Automated Verification**: Real multi-API (`api-1` ↔ `api-2`) + Nginx + Redis + Worker integration suite (`tests/integration/m5-realtime-presence-concurrency.test.ts`).
- **Evidence Log (`2026-12-16`)**:
  - `api-1` and `api-2` logs confirmed `API + Socket.IO server listening on port 3000`; `http://localhost:8080/socket.io/?EIO=4&transport=polling` returned `200` with `upgrades: ["websocket"]`; `git diff docs/ASSIGNMENT.md samples/` clean.
  - Verified in `tests/integration/m5-realtime-presence-concurrency.test.ts` (part of **14 files, 69/69 tests** passing in `4.87s` inside Docker `test-runner`): rejected unauthenticated / bad JWT / `hc_live_*` handshakes, verified Nginx `/socket.io/` connection, `api-2` -> `api-1` `< 1s` `claim:created` + `claim:updated` fanout, `worker-1` -> `api-1` `claim:extraction_completed`, zero `policyholderDob` leakage in any Handler WS event, zero cross-org events, Adjuster `claim:join` rejection on `REPORTED`/`ALL_ADMINS`/cross-org without writing Redis presence, 4-socket -> 3-user presence deduplication (`claim:presence_updated` + `GET /claims/:id`), immediate `HDEL` on disconnect (`< 1.5s`), and concurrent `api-1` vs `api-2` `PATCH` `409 VERSION_CONFLICT`.
  - User manual two-window walkthrough (including `409 VERSION_CONFLICT` preservation + clean Reload Latest Changes / Refresh UX) completed & approved (`2026-12-16`).

---

### M6: Public Partner API, Rate Limiting, OpenAPI, Webhooks & Full Audit

#### `M6.1` — API Keys, `/public/v1/*`, Cursor Pagination, Redis `429` Rate Limit & OpenAPI 3.1
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M5.2`
- **Scope**:
  - `GET/POST /api/v1/api-keys`, `POST /api/v1/api-keys/:id/revoke` (`ADMIN` only; `hc_live_<32hex>` displayed once; SHA-256 hash stored; audited).
  - `/public/v1/*`: `GET /claims` (`status`, `changedSince`, opaque base64url `(updatedAt, id)` cursor, `limit` 1..100), `GET /claims/:id`, `POST /claims` (`READ_WRITE`, PDF `<=10MB`, optional `externalReference` with `409` duplicate guard), `POST /claims/:id/payments` (`READ_WRITE`, `SELECT ... FOR UPDATE`).
  - Atomic Redis Lua sliding-window rate limiter (`120 req/min/key` default) returning `429` + `Retry-After` + `X-RateLimit-*` headers.
  - `GET /openapi.json` (OpenAPI 3.1 generated from shared Zod schemas via `@asteasolutions/zod-to-openapi`) + `GET /docs` (self-hosted `swagger-ui-express`).
  - React Admin API Keys management page (`/admin/api-keys`).
- **Measurable Acceptance Criteria**:
  1. `READ_ONLY` key gets `403` on `POST /public/v1/claims` and `POST /public/v1/claims/:id/payments`; revoked key gets `401`.
  2. 121st request within 60s returns `429` with `Retry-After` header.
  3. Cursor pagination traverses all pages with zero duplicates/gaps even with concurrent updates.
  4. `GET /openapi.json` validates cleanly as OpenAPI 3.1 and `GET /docs` loads in browser.
  5. Audit log records `actor_type = 'API_KEY'` and `actor_api_key_id` for Public API writes.
  6. 5 concurrent `POST /public/v1/claims/:id/payments` requests (no `expectedVersion`, incrementing `claims.version` inside `SELECT ... FOR UPDATE`) totaling `> amount_payable` yield `2 x 201` + `3 x 422 PAYMENT_EXCEEDS_PAYABLE` without exceeding `amount_payable`.
- **Automated Verification**: Public API integration suite (including 5-way `POST /public/v1/claims/:id/payments` concurrency race & 121-req `429`) + OpenAPI 3.1 validation + live Nginx checks.
- **Evidence Log (`2026-12-16`)**:
  - `docker compose up -d --build` exited `0`; all 8 runtime services `Up (healthy)`; `server/` & `client/` compiled cleanly inside `node:26-alpine` with approved `@asteasolutions/zod-to-openapi@^7.3.0` + `swagger-ui-express@^5.0.1` (zero DB migrations, zero new client packages).
  - `docker compose --profile test run --rm --build test-runner` passed **17 test files, 82/82 tests** in `5.39s`, including `tests/unit/m6-ssrf-and-openapi.test.ts` (5) and `tests/integration/m6-public-api.test.ts` (5 — verified Admin-only CRUD, one-time `hc_live_*` display, SHA-256 hash storage, revoke `401`, `hc_live_*` rejected on `/api/v1/*`, `READ_ONLY` `403`, `externalReference: ""` -> `null`, duplicate `externalReference` `409`, worker PDF extraction, base64url `(updatedAt, id)` cursor pagination, `ClaimPublicDTO` DOB omission, 5-way concurrent `POST /public/v1/claims/:id/payments` `2 x 201` + `3 x 422 PAYMENT_EXCEEDS_PAYABLE` + `SETTLED` + `API_KEY` audit attribution, 120 `200` + 121st `429 RATE_LIMIT_EXCEEDED` + `Retry-After` across Nginx, and live `/openapi.json` `3.1.0` + `/docs/`).
  - Live Nginx verified `200` on `/openapi.json`, `/docs`, `/docs/`, `/docs/swagger-ui-init.js`, and `/admin/api-keys`.
  - *Note*: Automated Antigravity Browser subagent could not attach to Chrome (`DevToolsActivePort` ENOENT on host); manual browser walkthrough steps are provided for Step 10.

#### `M6.2` — SSRF-Safe HMAC Webhooks, BullMQ Retries & Admin Audit History UI
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M6.1`
- **Scope**:
  - `GET/POST/PATCH/DELETE /api/v1/webhooks` (`ADMIN` only, returns signing secret once on create, transactional child delivery cleanup on delete).
  - SSRF protection (`E12`): blocks loopback, link-local, RFC1918/ULA/CGNAT/Docker-private IPs, IPv4-mapped IPv6, `localhost`/single-label hosts, and redirects by default (`WEBHOOK_ALLOW_PRIVATE_NETWORKS=true` opt-in for local test receiver), with DNS-resolution re-check in worker prior to HTTP dispatch.
  - BullMQ `webhook-delivery` queue emitting `claim.status_changed`, `claim.approved`, `claim.payment_recorded` signed with `X-Heron-Signature: sha256=<hex>`, 10s timeout, 5-attempt exponential backoff (`5s, 30s, 2m, 10m, 30m`), recording status in `webhook_deliveries`.
  - `GET /api/v1/audit-logs` (`ADMIN` only, filters by `entityType`, `entityId`, `from`, `to` in org timezone, cursor pagination, User & API Key attribution).
  - React Admin Webhooks UI (`/admin/webhooks`) + Admin Audit History page (`/admin/audit-logs`) + Claim Detail `History` tab (strictly `entity_type = 'CLAIM'`).
- **Measurable Acceptance Criteria**:
  1. Local HTTP receiver verifies valid `X-Heron-Signature` HMAC-SHA256 for all 3 event types and verifies retry attempt after simulated `500` response.
  2. Registering `http://127.0.0.1:9000/hook` or `http://169.254.169.254/latest` fails with `400` when `WEBHOOK_ALLOW_PRIVATE_NETWORKS=false`.
  3. Audit History UI displays changes for claims, rules, API keys, payments, and policy DOB updates with API key attribution where applicable.
- **Automated Verification**: Integration webhook + HMAC + SSRF + retry + audit suite + live Nginx checks.
- **Evidence Log (`2026-12-16`)**:
  - Verified in `tests/unit/m6-ssrf-and-openapi.test.ts` (5) and `tests/integration/m6-webhooks-and-audit.test.ts` (3 — part of **17 files, 82/82 tests** passing in `5.39s` inside Docker `test-runner`): live Nginx rejected all 10 SSRF URLs (`127.0.0.1`, `localhost`, `169.254.169.254`, `10.x`, `172.16.x`, `192.168.x`, `[::1]`, `[::ffff:127.0.0.1]`, `api-1`, `ftp:`) with `400`, verified Admin CRUD + one-time `whsec_*` secret + cross-org `404` + transactional delete with child deliveries, verified real local HTTP receiver HMAC-SHA256 signatures across all 3 events (`claim.status_changed`, `claim.approved`, `claim.payment_recorded`) + `500` -> automatic BullMQ retry -> `200` `DELIVERED` (`attempt_count = 2`) with zero `policyholderDob`, verified `worker-1` startup log `webhook-delivery` active, and verified `ADMIN`-only `GET /api/v1/audit-logs` (`403` for Handler/Adjuster, cross-org isolation, filters, cursor pagination, `API_KEY` attribution, `POLICY_DOB_UPDATED` visible to Admin while strictly excluded from `GET /api/v1/claims/:id` `history`).
  - Live Nginx verified `200 text/html` on `/admin/webhooks` and `/admin/audit-logs`; `git status --short docs/ASSIGNMENT.md samples/` clean.

---

### M7: Reports, 200k CSV Export, Standard & 200k Bulk Seeders, Full QA & README

#### `M7.1` — Standard Seed & 200,000-Claim Bulk Seed CLIs
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M6.2`
- **Scope**:
  - `server/src/cli/seed.ts` (`dist/cli/seed.js`) + `seedShared.ts`: idempotently seeds 2 organisations (`Heron Home UK`, `Merlin Property Insurance`), `>=1` user of every role (`HANDLER`, `ADJUSTER`, `ADMIN`) per org (including `adjuster2@heronhome.test` for dual-approval demos), policies (`HH-`/`CT-`/`LL-`), ordered approval rules, and claims across all 7 states backed by real `samples/sample-{1,2,3}.pdf` uploaded to S3 (with `./samples:/app/samples:ro` mounted read-only on `api-1`/`api-2`).
  - `server/src/cli/seed-large.ts` (`dist/cli/seed-large.js`): uploads/reuses 3 shared sample PDFs (`seed/shared/sample-{1,2,3}.pdf`) in S3 and bulk-inserts **200,000 claims** into Org 1 (`Heron Home UK`) via 100 batched 2,000-row multi-row `INSERT` transactions across all 7 states with multi-month `received_at`, `acknowledged_at`, `acknowledgement_deadline_at`, `approved_at`, and `settled_at` timestamps (plus supporting `claim_approver_assignments`, `claim_approvals`, `payments`, and `claim_decider_history` rows) + `ANALYZE TABLE`, leaving Org 2 isolated.
- **Measurable Acceptance Criteria**:
  1. `docker compose exec -T api-1 node dist/cli/seed.js` succeeds idempotently (running twice produces no duplicate errors).
  2. `docker compose exec -T api-1 node dist/cli/seed-large.js` inserts 200,000 claims into Org 1 in **`< 600s`**.
  3. Org 2 (`Merlin Property Insurance`) claim count remains isolated from Org 1's 200k seed.
- **Automated Verification**: Timed CLI run inside Docker + SQL `COUNT(*)` verification per org & status + shared S3 PDF download check.
- **Evidence Log (`2026-12-16`)**:
  - `docker compose exec -T api-1 node dist/cli/seed.js` (×2): exited `0` idempotently (`Created 0 orgs, 0 users, 0 policies, 0 rules, 0 claims` on repeat runs; verified in `m7-reports-and-exports.test.ts`).
  - `docker compose exec -T api-1 node dist/cli/seed-large.js`: uploaded/reused `seed/shared/sample-{1,2,3}.pdf` and inserted **200,000** Org-1 claims + supporting child rows + `ANALYZE TABLE` in **`44.95s`** (`< 600s` SLA); second run idempotently skipped (`Org 1 already has 200,000 bulk claims; skipping.`).
  - Verified Org 1 (`heron-home-uk`) = `200,020` claims vs Org 2 (`merlin-property-insurance`) = `3` claims; `GET /api/v1/claims/:id/document` on `CLM-BULK-0000015` returned `HTTP 200` (`897` bytes, valid `%PDF-`).

#### `M7.2` — Admin Reports (Date-Range Cohorts) & Async 200k S3 CSV Export
- **Status**: `[x]` Approved by User (`2026-12-16`)
- **Dependencies**: `M7.1`
- **Scope**:
  - `GET /api/v1/reports/summary?from=&to=` (`ADMIN` only): `byState`, `byTypeOfLoss`, `acknowledgementSlaByMonth`, `financialsByMonth`, `averageDaysToSettle` using DST-safe Node org-timezone UTC month buckets (`server/src/domain/reports.ts`, zero MySQL named-zone `CONVERT_TZ`), exact `BigInt` minor-unit sums, and covering indexes.
  - `POST /api/v1/claims/exports` (`202 { exportJob }`), BullMQ `csv-export` worker (`server/src/worker/csvExportWorker.ts`) streaming 2,000-row keyset chunks (`(received_at DESC, id DESC)`) directly to S3 via `@aws-sdk/lib-storage` `Upload` and emitting `export:ready` to `user:{userId}`, `GET /api/v1/exports/:id`, `GET /api/v1/exports/:id/download` (API-proxied stream with `X-Accel-Buffering: no`; Handler export omits `policyholder_dob`; Adjuster export enforces Adjuster scope via shared `buildClaimFilterWhere`).
  - Index-native `sortBy=amountClaimed` optimization in `server/src/api/routes/claims.ts` eliminating 200k filesort (`637ms` -> `12.18ms`).
  - React Admin Reports dashboard (`/admin/reports`, linked in `Admin ▾` dropdown, mobile drawer & Overview) + Claim List "Export CSV" button with live Socket.IO `export:ready` + fallback poll and authenticated blob download.
- **Measurable Acceptance Criteria**:
  1. Report metrics match exact SQL/minor-unit expectations across timezone/month boundaries and exclude `pendingWithinSlaCount` from SLA denominator while counting overdue unacknowledged claims as missed.
  2. On 200k claims: claim list filter/sort `p95 < 500ms`, report summary `p95 < 1500ms`, async 200k CSV export finishes in `< 60s` and downloads cleanly with `200,000+` single-line data rows.
  3. Handler CSV export contains zero `policyholder_dob` values; Adjuster CSV export contains only Adjuster-visible claims.
- **Automated Verification**: Vitest unit (`tests/unit/m7-reports-and-csv.test.ts`), real Docker integration (`tests/integration/m7-reports-and-exports.test.ts`), and live 200k benchmark (`node dist/cli/benchmark-200k.js`).
- **Evidence Log (`2026-12-16`)**:
  - `docker compose --profile test run --rm --build test-runner`: **19 test files, 90/90 tests passed** in `5.92s` (including M7 unit + real integration tests verifying DST month bucketing, SLA denominator/pending exclusion, minor-unit financials, `averageDaysToSettle`, live worker streaming CSV export + Socket.IO `export:ready`, Handler DOB omission, Adjuster visibility scoping, cross-org `404`, same-org non-Admin `403`, and `GET /api/v1/claims/count`).
  - `docker compose exec -T api-1 node dist/cli/benchmark-200k.js` at 200,020 Org-1 claims:
    - MySQL `EXPLAIN`: zero `type = ALL` scans; covering indexes (`Using index`) confirmed on `idx_claims_org_report_ack`, `idx_claims_org_report_approved`, `idx_claims_org_report_settle`.
    - Claim list latency: 20-page keyset cursor **`p95 = 8.43ms`**, filtered/sorted combos **`p95 = 12.18ms`**, Adjuster scoped list **`p95 = 10.29ms`** (all `< 500ms`).
    - Admin report summary (10 warm requests, `2026-01-01..2026-12-31`): **`p95 = 562.87ms`** (`< 1500ms`).
    - Async 200k S3 streaming CSV exports (`worker-1` RAM `76.76 MiB`): Admin **`4.10s`** (`200,020` rows / `200,021` lines, DOB included), Handler **`3.81s`** (`200,020` rows / `200,021` lines, `policyholder_dob` absent), Adjuster **`2.81s`** (`98,011` scoped rows / `98,012` lines, DOB included) — all `< 60s`.
  - Live Nginx verified `200 text/html` on `/admin/reports` & `/claims`; `git status --short docs/ASSIGNMENT.md samples/` clean.

#### `M7.3` — Clean Ubuntu 24.04 Fresh-Clone Verification, Full QA Sweep & Final `README.md`
- **Status**: `[x]` Approved by User (`2026-12-17`)
- **Dependencies**: `M7.2`
- **Scope**:
  - Authored root `README.md` with all 5 mandatory submission sections (setup/seed/200k commands with zero host Node/`make`, all 7 demo logins + UI/`curl` API key instructions for both orgs, OpenAPI 3.1 `/openapi.json` & `/docs`, Docker test & benchmark commands, and comprehensive **Notes** covering prioritisation, deferred optional items, SeaweedFS S3 & AWS readiness, and PDF extraction coverage/limitations).
  - Synchronized `docs/QA_RUNBOOK.md` demo logins & commands with `server/src/cli/seed.ts` and `README.md`.
  - Executed clean-volume (`docker compose down -v`, zero `.env`) verbatim README verification, full 90-test suite, 200k benchmark, Nginx failover, MySQL degradation, and Git hygiene checks.
- **Measurable Acceptance Criteria**:
  1. Clean-slate execution running ONLY `README.md` commands via Docker Engine 27 + Compose v2 starts cleanly, seeds standard + 200k data, passes all tests, and serves UI/API/OpenAPI/Mailpit/SeaweedFS S3.
  2. All 16 mandatory requirements (`Req 1`–`Req 16`) and all Technical/Submission constraints verified passing.
- **Automated Verification**: Clean-volume verbatim README run + `test-runner` (`19/19`, `90/90`) + `benchmark-200k.js` + Nginx failover & MySQL probe checks.
- **Evidence Log (`2026-12-17`)**:
  - `docker compose down -v` (zero `.env`) -> `docker compose up -d --build --wait` exited `0` in `27s`; all 8 runtime services `Up (healthy)`, `migrate` & `s3-init` `Exited (0)`.
  - `docker compose exec -T api-1 node dist/cli/seed.js` (×2): Run 1 `Created 2 orgs, 7 users, 6 policies, 4 rules, 12 claims`; Run 2 `Created 0 ... (idempotent)`.
  - `docker compose exec -T api-1 node dist/cli/seed-large.js`: seeded **200,000** Org-1 claims in **`43.18s`** (`< 600s`; Org 1 = `200,009`, Org 2 = `3`).
  - `docker compose exec -T api-1 node dist/cli/benchmark-200k.js`: zero full table scans, cursor **`p95 = 11.41ms`**, filtered/sorted **`p95 = 26.44ms`**, Adjuster **`p95 = 7.88ms`**, report **`p95 = 525.44ms`**, 200k CSV exports Admin **`4.10s`** / Handler **`3.84s`** (zero DOB) / Adjuster **`2.81s`** (`98,007` rows).
  - `docker compose --profile test run --rm --build test-runner` (post TypeScript `7.0.2` upgrade in both `server/` & `client/`): **19 passed (19), 90/90 tests passed** in `6.83s` (`tsc` zero errors on both projects).
  - Failover & probes: Nginx alternated `api-2`/`api-1` (`8/8`), `api-1` stop served `6/6` `200 OK` via `api-2`, `mysql` stop flipped `/health/ready` to `503` while `/health/live` stayed `200` and recovered to `200`, `worker` `:3001/health/ready` `200`, Mailpit `200`, `/openapi.json` `200`, `/docs/` `200`, `/admin/reports` `200`, and both-org README API key creation + `/public/v1/claims` flow passed live.
  - `git diff docs/ASSIGNMENT.md samples/` completely clean; zero `.env` or build artifacts tracked.

---

## 3. README & GitHub Submission Gates (Mandatory Checklist)

Before declaring M7.3 complete, ALL of the following gates from `docs/ASSIGNMENT.md` ("How we will run it" & "What to submit") MUST pass:

- [x] **Clean Ubuntu 24.04 x86_64 Compatibility**: Every command in `README.md` uses ONLY `docker` / `docker compose` (Docker Engine 27 + Compose v2). Zero host `node`, `npm`, `npx`, `pnpm`, or `make` invocations anywhere in setup, migration, seeding, or test commands.
- [x] **README Section 1 — Setup, Seed & Large-Data Commands**: Exact copy-paste commands in order:
  - `docker compose up -d --build --wait`
  - `docker compose exec -T api-1 node dist/cli/seed.js`
  - `docker compose exec -T api-1 node dist/cli/seed-large.js`
- [x] **README Section 2 — Demo Logins & API Key Instructions**:
  - Credentials table for all 7 seeded users (`HANDLER`, `ADJUSTER` ×2, `ADMIN` in `Heron Home UK`; `HANDLER`, `ADJUSTER`, `ADMIN` in `Merlin Property Insurance`).
  - Exact steps to create/obtain an API key for each organisation (via Admin UI and documented `curl` calls).
- [x] **README Section 3 — OpenAPI Description**: Exact URLs (`http://localhost:8080/openapi.json` and interactive UI `http://localhost:8080/docs`).
- [x] **README Section 4 — Running Tests**: Exact `docker compose` command (`docker compose --profile test run --rm --build test-runner`) plus 200k benchmark command (`docker compose exec -T api-1 node dist/cli/benchmark-200k.js`).
- [x] **README Section 5 — Notes**: Documents prioritisation decisions, deferred optional items left out (and why), SeaweedFS S3 & AWS readiness, supported PDF extraction layouts/label variations + limitations (no OCR for scans), and concurrency/200k scaling design highlights.
- [x] **GitHub Repository Gate**: Clean-slate verbatim README dry-run verified; `docs/ASSIGNMENT.md` and `samples/` completely unmodified; no `.env` secrets or build artifacts committed.

---

## 4. Deferred Backlog (Post-M7.3 Optional Enhancements)

Per `docs/ASSIGNMENT.md` ("If you have time"), these 5 optional enhancements were deferred until all mandatory milestones (`M0`–`M7.3`) passed 100%:

| Deferred ID | Optional Enhancement (`docs/ASSIGNMENT.md`) | Status & Verification Evidence |
|---|---|---|
| **DEF-1** | Previewing which existing claims a draft approval rule would match before saving it | `[x]` Approved by User (`2026-12-17`) — `POST /api/v1/approval-rules/preview` (`ADMIN` only, read-only, DOB-free, cross-org `editingRuleId` `404`), shared `matchesApprovalRuleConditions` / `evaluateDraftRuleAgainstClaim` engine with first-match-wins shadowing & in-place edit support, bounded `10,000`-row index-native keyset scans (`FORCE INDEX`, zero filesorts, `OPEN` `p95 = 132.3ms` / `ALL` `p95 = 68.6ms–105.7ms` at `200,011` claims), and interactive Dry-Run Preview panel inside `ApprovalRuleModal.tsx`. |
| **DEF-2** | Webhook delivery log UI with manual replay button | `[x]` Approved by User (`2026-12-17`) — `GET /api/v1/webhooks/:id/deliveries` (status/eventType filters, keyset cursor, recursive DOB sanitization, cross-org `404`), `POST /api/v1/webhooks/:id/deliveries/:deliveryId/replay` (new auditable delivery row, `422 WEBHOOK_INACTIVE` if paused, SSRF re-validation, `WEBHOOK_DELIVERY_REPLAYED` audit, fresh HMAC-SHA256 signing), expandable `WebhookDeliveryLogPanel` on `/admin/webhooks` with auto-dismiss/closeable notices. |
| **DEF-3** | Admin view of PDF processing failures with retry action | `[x]` Approved by User (`2026-12-17`) — migration `20261217000002_add_claims_extraction_status_index.ts` (`idx_claims_org_extraction_updated`, verified `type=ref`, `rows=1`, `Using index` at `200,009` claims), `GET /api/v1/claims/extraction-failures` (`ADMIN` only, DOB-free), `POST /api/v1/claims/:id/retry-extraction` (`409 VERSION_CONFLICT`, `422 EXTRACTION_NOT_FAILED`/`SOURCE_PDF_MISSING`, version-scoped BullMQ `jobId` `pdf-extract-<id>-v<version>`, `CLAIM_EXTRACTION_RETRIED` audit, Socket.IO `claim:updated`), dedicated `/admin/extraction-failures` page (live Socket.IO banner feedback + auto-dismiss/close) + Claim Detail Admin retry button. |
| **DEF-4** | Prometheus `/metrics` endpoint | `[x]` Approved by User (`2026-12-17`) — `prom-client@^15.1.3`, `GET /metrics` via Nginx `location = /metrics` + internal `worker:3001/metrics` (`text/plain; version=0.0.4`), Node runtime metrics, normalized Express 5 route labels (`withMetricsMount`, zero UUIDs), Socket.IO active connections gauge, 5-queue BullMQ depth gauges, worker job counters/histograms + Redis cluster totals, optional `METRICS_AUTH_TOKEN`. |
| **DEF-5** | Claim comments with `@mentions` | `[x]` Approved by User (`2026-12-17`) — migration `20261217000003_add_claim_comment_mentions.ts` (`claim_comment_mentions`), `GET/POST /api/v1/claims/:id/comments`, `GET /api/v1/claims/:id/mentionable-users` (keeping `/api/v1/users` `ADMIN`-only), deterministic `@email`/`@Full Name` + structured `mentionedUserIds` resolution, Adjuster claim-visibility guard (`excludedMentions`, zero email leakage), DOB-free `CLAIM_COMMENT_MENTION` Mailpit email worker, DOB-free `CLAIM_COMMENT_ADDED` audit without bumping `claims.version`, live Socket.IO `COMMENT_ADDED` fanout across `api-1`/`api-2`, and `ClaimCommentsSection.tsx` keyboard/click `@` autocomplete UI. |

- **Batch 1 Verification Log (`2026-12-17`)**:
  - `docker compose up -d --build --wait`: exited `0`; `migrate` applied `20261217000002_add_claims_extraction_status_index.ts`; all 8 runtime services `Up (healthy)`.
  - `docker compose --profile test run --rm --build test-runner`: **21 test files, 97/97 tests passed** in `6.22s` (`tests/unit/def-batch1-metrics-and-schemas.test.ts` + real Docker `tests/integration/def-batch1-webhooks-extraction-metrics.test.ts`).
  - Live 200k `EXPLAIN` (`heron-home-uk`, `200,009` claims): `type=ref`, `key=idx_claims_org_extraction_updated`, `rows=1`, `Extra=Using index`.
  - Live HTTP checks: `/metrics` (`200 text/plain; version=0.0.4`), `worker:3001/metrics` (`200`), `/health/live`, `/health/ready`, `/openapi.json`, `/docs/`, `/admin/webhooks`, `/admin/extraction-failures` all `200`; `docs/ASSIGNMENT.md` and `samples/` untouched.

- **Batch 2 Verification Log (`2026-12-17`)**:
  - `docker compose up -d --build --wait`: exited `0` (`11s`); `migrate` applied `20261217000003_add_claim_comment_mentions.ts` (16 InnoDB tables); all 8 runtime services `Up (healthy)`.
  - `docker compose --profile test run --rm --build test-runner`: **23 test files, 109/109 tests passed** in `6.58s` (`tests/unit/def-batch2-preview-and-mentions.test.ts` + real Docker `tests/integration/def-batch2-preview-and-comments.test.ts`).
  - Live 200k preview benchmark & MySQL `EXPLAIN` (`heron-home-uk`, `200,011` claims): zero filesorts (`type=range`, `Using where; Using index`), `OPEN` `p95 = 132.3ms`, `ALL` `p95 = 68.6ms–105.7ms` (`scanned: 10,000`, `isTruncated: true`).
  - Live `/metrics` verified `0` UUID leaks with exact normalized routes (`/api/v1/approval-rules/preview`, `/api/v1/claims/:id/comments`, `/api/v1/claims/:id/mentionable-users`); SPA routes `/admin/approval-rules` & `/claims` return `200`; `docs/ASSIGNMENT.md` and `samples/` untouched.

---

## 5. Production Hardening Backlog

- **Hardening Batch 1 — Multi-Tier Redis Sliding-Window Rate Limiting** (`[x]` Approved by User `2026-12-17`):
  - **Scope**: Zero new npm packages; generalized atomic Redis Lua sliding-window (`consumeSlidingWindowRateLimit`, read-only `peekSlidingWindowRateLimit`, `resetRateLimitKey`, `RATE_LIMIT_FAIL_OPEN=true`, cold-start `getReadyRedisClient()`) across `server/src/infra/{rateLimiter,redis,metrics}.ts` and `server/src/api/middleware/rateLimit.ts`.
  - **Enforced Tiers**:
    1. `POST /api/v1/auth/login`: `10` failed attempts / `15 min` per `(IP + SHA-256(email))` checked pre-bcrypt & cleared on success + `120/min` per-IP burst ceiling.
    2. `/api/v1/*`: `300/min` per authenticated user (NAT-office safe) + `600/min` coarse per-IP safeguard.
    3. Heavy endpoints: `10/min` exports (`POST /api/v1/claims/exports`), `30/min` PDF uploads (`POST /api/v1/claims`, enforced before Multer), `30/min` rule previews (`POST /api/v1/approval-rules/preview`).
    4. `/public/v1/*`: `30/min` pre-DB invalid-key IP guard + existing per-key `rate_limit_per_min` (`120/min` default).
    5. Exempt: `/health/live`, `/health/ready`, `/metrics`, `/openapi.json`, `/docs`.
    6. Observability: `heron_claims_rate_limit_exceeded_total{scope}` Prometheus counter across all 9 bounded scopes.
  - **Verification Log (`2026-12-17`)**:
    - `docker compose up -d --build --wait` + `docker compose restart nginx`: all 8 runtime containers `Up (healthy)`.
    - `docker compose --profile test run --rm --build test-runner`: **25 test files, 120/120 tests passed** in `6.96s` (`tests/unit/rate-limiter.test.ts` 7/7 + real Docker `tests/integration/rate-limit-hardening.test.ts` 4/4 + full regression).
    - Live `http://localhost:8080/metrics` verified `heron_claims_rate_limit_exceeded_total` reporting exact real 429 counts (`public_api`, `auth_login_account`, `heavy_export`); `git status --short docs/ASSIGNMENT.md samples/` completely clean; committed on `main` (`07e8e70`).
- **Hardening Batch 2 — Production Structured Logging (`pino`) & `X-Request-Id` Propagation** (`[x]` Approved by User `2026-12-17`):
  - **Scope**: Added `pino@^10.4.0` in `server/`, built `server/src/infra/logger.ts` (NDJSON output, ISO timestamps, string log levels, deep redaction of passwords/tokens/API keys/webhook secrets/`policyholderDob`, `AsyncLocalStorage` `requestId` mixin) and `server/src/api/middleware/requestLogger.ts` (single canonical HTTP access log per request, `X-Request-Id` validation/echo/CORS exposure, `/health/*` & `/metrics` `200` downgraded to `debug`), updated `infra/nginx/nginx.conf` to forward `$http_x_request_id`/`$request_id`, added `LOG_LEVEL` config (`env.ts`, `compose.yaml`, `.env.example`), and replaced all 31 runtime `console.*` calls across API, infra, realtime, and all 5 workers (`0` raw `console.*` left outside `src/cli/`).
  - **Verification Log (`2026-12-17`)**:
    - `docker compose up -d --build --wait` + `docker compose restart nginx`: all 8 runtime services `Up (healthy)`.
    - `docker compose --profile test run --rm --build test-runner`: **27 test files, 128/128 tests passed** in `7.01s` (`tests/unit/logger.test.ts` 6/6 + real Docker `tests/integration/logging-and-request-id.test.ts` 2/2 + full regression).
    - Live container log audit (`api-1`, `api-2`, `worker`): `0` invalid JSON lines, `0` `/health/*` or `/metrics` `200` spam lines at `LOG_LEVEL=info`, `0` leaked credentials/DOB; `git status --short docs/ASSIGNMENT.md samples/` clean.
