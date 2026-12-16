# Project State — Heron Claims

**Current Milestone**: `M7.1 + M7.2 — Approved by User (Ready for M7.3)`  
**Last Updated**: `2026-12-16`  
**Repository Path**: `d:\Projects\heron-claims`  
**Git Branch / Baseline Commit**: `main` (M0–M6 + M7.1 + M7.2 approved & committed)

---

## 1. Verified Repository Inventory (M0 + M1–M3 + M4.1–M4.2)

All authoritative inputs remain completely untouched (`git diff docs/ASSIGNMENT.md samples/` clean):

| Artifact | Status | Verified Details |
|---|---|---|
| `docs/ASSIGNMENT.md` | Preserved untouched (`12,617` bytes) | Authoritative brief: 16 mandatory requirements, 5 optional items, Technical Requirements, clean Ubuntu 24.04 + Docker 27 + Compose v2 constraint, README submission requirements. |
| `samples/sample-1.pdf` | Preserved untouched (`897` bytes) | `%PDF-1.4`, uncompressed `/WinAnsiEncoding`, `'` operator; `HH-3318402`, Helen Marsh, `2026-11-22`, Water damage, `£2,145.00` (`\2432,145.00`). |
| `samples/sample-2.pdf` | Preserved untouched (`827` bytes) | `%PDF-1.4`, uncompressed `/WinAnsiEncoding`, `'` operator; `Policy no. CT-4471209`, Insured Tom Whitaker, `26 Nov 2026`, `Total claimed 1,320.00` (no colon/currency, **no Type of loss line** -> `Theft` inferred from bicycle/shed description). |
| `samples/sample-3.pdf` | Preserved untouched (`882` bytes) | `%PDF-1.4`, uncompressed `/WinAnsiEncoding`, `'` operator; `LL-5590034`, Priya Nair, `2026-11-29`, Accidental damage, `£785.40` (`\243785.40`). |
| M0 Documentation & Skills | Created & Approved (`2026-12-16`) | `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/REQUIREMENTS_TRACEABILITY.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/TEST_STRATEGY.md`, `docs/QA_RUNBOOK.md`, `docs/AGENT_EXECUTION_GUIDE.md`, and 4 skills under `.agents/skills/`. |
| M1.1 Compose, Nginx & Two-Project Skeleton | Implemented & Verified (`2026-12-16`) | `compose.yaml`, `.env.example`, `.gitignore`, `.dockerignore`, `infra/nginx/{Dockerfile,nginx.conf}`, `infra/seaweedfs/s3.json`, `server/` (`node:26-alpine`, Express 5, `/health/live`, `/health/ready`, `worker` `:3001`, `s3-init`, `migrate`, `test-runner`), `client/` (React 19.2.7+, Vite 8.4.4, Tailwind CSS v4 + `@tailwindcss/vite`, `react-router` v8.5.4 `createBrowserRouter`/`RouterProvider`, TanStack Query, runtime `/config.json`). |
| M1.2 15-Table Schema & `server/src/domain/` | Implemented & Verified (`2026-12-16`) | `server/src/db/migrations/20261216000001_initial_schema.ts` (all 15 InnoDB `utf8mb4_unicode_ci` tables, `CHAR(36) ascii_general_ci` PKs/FKs, `claim_approvals.active_flag` virtual column + unique active index, all 13 `claims` 200k composite indexes), `server/src/domain/{uuid,money,enums,schemas,index}.ts`, and Vitest unit + real MySQL/Nginx integration tests (`14/14` passing in Docker `test-runner`). |
| M2.1 + M2.2 Auth, Tenant Middleware, Org Settings, Users, Policies & DOB Privacy | Approved by User (`2026-12-16`) | `server/src/domain/{schemas,policyDto,cursor}.ts`, `server/src/api/{errors,app}.ts`, `server/src/api/auth/{password,jwt}.ts`, `server/src/api/middleware/auth.ts`, `server/src/api/services/audit.ts`, `server/src/api/routes/{auth,organisation,users,policies}.ts`, `server/src/cli/seed.ts` (idempotent 2 orgs / 6 users / 4 policies), `client/src/{types/api,lib/api,lib/timezones,context/AuthContext,components/AppShell,components/RouteGuards,pages/LoginPage,pages/OrgSettingsPage,pages/UsersPage,pages/PoliciesPage}.tsx`, and Vitest + Supertest + real MySQL/Nginx suite (`5` files, `27/27` tests passing in Docker `test-runner`). |
| M3.1 + M3.2 Claim PDF Upload (`<=10MB`), SeaweedFS S3 Storage, Local `pdfjs-dist` Worker & Review/Policy-Link UI | Approved by User (`2026-12-16`) | `server/src/domain/{claimReference,claimVisibility,claimDto,pdfExtractor,schemas}.ts`, `server/src/infra/{s3,queues}.ts`, `server/src/api/middleware/upload.ts`, `server/src/api/routes/claims.ts`, `server/src/worker/{pdfExtractionWorker,index}.ts` (`pdfjs-dist@5.7.284` + `multer@2.5.0`), `client/src/{types/api,lib/api,lib/claims,components/ClaimUploadModal,pages/ClaimsListPage,pages/ClaimDetailPage,pages/LoginPage,components/RouteGuards,components/AppShell,router,App}.tsx`, and Vitest unit + real Docker/Nginx/SeaweedFS/BullMQ worker suite (`7` files, `38/38` tests passing in Docker `test-runner`). |
| M4.1 + M4.2 Dynamic Ordered Approval Rules CRUD/Engine & 7-State Claim Workflow Transitions, Approver ≠ Acknowledger & Admin Reassignment | Approved by User (`2026-12-16`) | `server/src/domain/{approvalRules,claimDto,schemas,index}.ts`, `server/src/api/routes/{approvalRules,claims}.ts`, `server/src/api/app.ts`, `client/src/{types/api,lib/claims,components/ApprovalRuleModal,components/ClaimWorkflowBar,components/ReassignApproversModal,pages/ApprovalRulesPage,pages/ClaimDetailPage,pages/ClaimsListPage,components/AppShell,router,App}.tsx`, and Vitest unit + real Docker/MySQL/Nginx suite (`9` files, `50/50` tests passing in `3.35s` inside Docker `test-runner`). Zero new npm packages or DB migrations. |
| M4.3 Business-Day Deadlines (`E6`), 1-Min Overdue Worker & All 3 Mailpit Email Triggers | Approved by User (`2026-12-16`) | `server/src/domain/deadlines.ts`, `server/src/infra/{mailer,queues}.ts`, `server/src/worker/{emailNotificationWorker,overdueDeadlineWorker,index}.ts` (`nodemailer` + `@types/nodemailer`), `server/src/api/routes/claims.ts`, `client/src/{lib/claims,pages/ClaimsListPage,pages/ClaimDetailPage}.tsx`, and Vitest unit + real Docker/Mailpit suite (`11` files, `58/58` tests passing in `5.32s` inside Docker `test-runner`). |
| M5.1 + M5.2 Payments Ledger (`SELECT ... FOR UPDATE`), `0`-Payable Settle, Claim List Completeness & Cross-API Socket.IO Redis Adapter, Presence & `409` Optimistic Locking | Approved by User (`2026-12-16`) | `server/src/domain/{deadlines,schemas,claimDto}.ts`, `server/src/api/services/payments.ts`, `server/src/api/routes/claims.ts`, `server/src/api/index.ts`, `server/src/realtime/{presence,events,socketServer}.ts` (`socket.io`, `@socket.io/redis-adapter`, `@socket.io/redis-emitter`), `server/src/worker/{pdfExtractionWorker,index}.ts`, `client/src/{types/api,context/SocketContext,components/ActiveViewersBar,components/ClaimPaymentsCard,pages/ClaimsListPage,pages/ClaimDetailPage,main}.tsx` (`socket.io-client`), and Vitest unit + real multi-API Docker suite (`14` files, `69/69` tests passing in `4.87s` inside Docker `test-runner`). |
| M6.1 + M6.2 API Keys, Public Partner API `/public/v1/*`, Redis `429` Rate Limit, OpenAPI 3.1 `/openapi.json` & `/docs`, SSRF-Safe HMAC Webhooks & Admin Audit History UI | Approved by User (`2026-12-16`) | `server/src/domain/{apiKeyUtils,ssrf,schemas,claimDto}.ts`, `server/src/infra/{rateLimiter,queues}.ts`, `server/src/api/{openapi,app,errors}.ts`, `server/src/api/middleware/publicApiAuth.ts`, `server/src/api/services/{webhooks,payments}.ts`, `server/src/api/routes/{apiKeys,publicClaims,webhooks,auditLogs,claims}.ts`, `server/src/worker/{webhookDeliveryWorker,index}.ts` (`@asteasolutions/zod-to-openapi@^7.3.0`, `swagger-ui-express@^5.0.1`), `client/src/{types/api,router,App,components/AppShell,pages/ApiKeysPage,pages/WebhooksPage,pages/AuditLogsPage,pages/ClaimDetailPage}.tsx`, and Vitest unit + real Docker/Nginx/Redis/MySQL/Worker suite (`17` files, `82/82` tests passing in `5.39s` inside Docker `test-runner`). |
| M7.1 + M7.2 Standard & 200k Bulk Seed CLIs, Admin Reports (Org-Timezone Monthly Cohorts) & Async 200k S3 Streaming CSV Export | Approved by User (`2026-12-16`) | `compose.yaml` (`./samples:/app/samples:ro` on `api-1`/`api-2`), `server/src/cli/{seedShared,seed,seed-large,benchmark-200k}.ts`, `server/src/domain/{reports,csv,schemas}.ts`, `server/src/api/services/claimFilters.ts`, `server/src/api/routes/{reports,exports,claims}.ts` (incl. `GET /api/v1/claims/count` & index-native `sortBy=amountClaimed`), `server/src/infra/{s3,queues}.ts` (`@aws-sdk/lib-storage@^3.700.0`), `server/src/realtime/events.ts`, `server/src/worker/{csvExportWorker,index}.ts`, `client/src/{types/api,router,App,components/AppShell,pages/ReportsPage,pages/ClaimsListPage}.tsx`, Vitest suite (`19` files, `90/90` passing in `5.92s`), and full 200k benchmark (`seed-large.js` `44.95s`, list `p95 <= 12.18ms`, report `p95 = 562.87ms`, 200k streaming CSV export `3.81s–4.10s`). |

---

## 2. Approved M0 Decisions (Signed Off 2026-12-16)

The following architectural decisions, edge-case product rules, and quota-smart execution rules in `docs/DECISIONS.md` and `docs/AGENT_EXECUTION_GUIDE.md` are **approved by the user** as of `2026-12-16`:

- **Architecture Decisions (`ADR-001` through `ADR-015`)**:
  - Runtime & Two-Project Layout: Node.js 26 LTS + TypeScript 5.x + Express 5.x + React 19.x (current stable Vite + TS) organized as two standalone projects (`server/` + `client/`), with OpenAPI-generated client types.
  - Database: MySQL 8.4 LTS (`mysql:8.4`) + `mysql2/promise` + Knex.js + UUIDv7 (`CHAR(36)`) PKs across 15 InnoDB tables with composite 200k+ indexes.
  - Coordination, Entrypoint & S3-Ready Frontend: Redis 8 (`redis:8-alpine`) + Nginx (`nginx:stable-alpine` serving built `client/dist/` SPA + `least_conn` API routing across `api-1`/`api-2` + sticky `ip_hash` `/socket.io/`) + S3/CloudFront-ready `client/` (`config.json` + `CORS_ALLOWED_ORIGINS`).
  - Storage, Mail & PDF: SeaweedFS (`chrislusf/seaweedfs` S3 gateway) + one-shot `s3-init` (`server` image) + `@aws-sdk/client-s3` (with shared `seed/shared/sample-{1,2,3}.pdf` objects for 200k seed), Mailpit + BullMQ `email-notification`, and local `pdfjs-dist` extraction.
  - Concurrency, Public API & Health: Socket.IO Redis Adapter + socket-keyed Redis presence + `claims.version` optimistic lock (`409`), `/public/v1/*` + SHA-256 keys + Redis 120 req/min sliding window + `zod-to-openapi` `/openapi.json` & `/docs`, one-shot `migrate` + `/health/live` & `/health/ready`.
  - Frontend Libraries (`ADR-015`): TanStack Query (server state), React Context (app-only state; no Redux), React Router, React Hook Form + Zod, `socket.io-client`. Any new npm package outside `DECISIONS.md` requires explicit user approval in the feature's Implementation Plan (`AGENTS.md`).
- **Edge-Case Product Rules (`E1` through `E12`)**:
  - `E1`: Handler write-only DOB masking (`policyholderDob: null`, `policyholderDobMasked: "••••-••-••"`, preserving existing DOB when Handler edits other fields).
  - `E2`: Policy linking permitted in `REPORTED`/`INFORMATION_REQUESTED`; `excess_snapshot` captured on `APPROVED`.
  - `E3`: Editing `settlementAmount` invalidates prior approvals in the current `assessment_cycle`; `0`-payable claims settle directly via `POST /api/v1/claims/:id/settle`.
  - `E4`: Strict `actor.id !== claim.acknowledgedByUserId` (`403`) on approval even for `ADMIN` and `NAMED_USERS`.
  - `E5`: Ordered approval rules (`AND`/`OR`, 5 ops), `AUTO_DENY`, fallback (`1` Adjuster at `NORMAL`), `INFORMATION_REQUESTED` re-evaluation (`assessment_cycle += 1`, clears prior `settlementAmount`), calendar days for `days_from_incident_to_receipt`.
  - `E6`: Business-day acknowledgement deadline in `org.timezone` (Sat/Sun -> Mon + `N` Mon–Fri business days at `23:59:59.999`) + 1-minute worker scan emailing all active `ADMIN`s once.
  - `E7`–`E12`: Admin approval reassignment (`NAMED_USERS`), deterministic PDF confidence formula, `409` optimistic lock & presence, minor-unit payment math with `SELECT ... FOR UPDATE`, 120 req/min API rate limit + audit attribution, and SSRF-protected HMAC-SHA256 webhooks with 5-attempt exponential backoff.

---

## 3. Target Runtime Service Topology Summary (Post-M0)

| Service | Image / Build | Purpose |
|---|---|---|
| `nginx` | Multi-stage `node:26-alpine` -> `nginx:stable-alpine` | Port `8080` entrypoint: serves `client/` React 19 SPA static bundle, proxies `/api/`, `/public/`, `/openapi.json`, `/docs`, `/health/` (`least_conn` to `api-1`, `api-2`), and `/socket.io/` (`ip_hash`). |
| `api-1`, `api-2` | `server/` (`node:26-alpine`) | Stateless Express 5 + Socket.IO API instances (`INSTANCE_ID=api-1` / `api-2`). |
| `worker` | `server/` (`node:26-alpine`) | BullMQ processor (`pdf-extraction`, `email-notification`, `webhook-delivery`, `csv-export`, 1-min `overdue-deadline-scan`) + port `3001` health probe. |
| `migrate` | `server/` one-shot | Runs Knex MySQL migrations prior to `api-1`, `api-2`, and `worker` startup. |
| `s3-init` | `server/` one-shot | Runs `node dist/cli/s3-init.js` via `@aws-sdk/client-s3` to create bucket `heron-claims` idempotently. |
| `mysql` | `mysql:8.4` | Primary multi-tenant relational store (15 InnoDB tables). |
| `redis` | `redis:8-alpine` | BullMQ queues, Socket.IO Redis adapter, presence hashes, Public API sliding-window rate limits. |
| `s3` | `chrislusf/seaweedfs:4.58` | S3-compatible PDF/CSV object storage (`heron-claims` bucket initialized by `s3-init` before readiness passes). |
| `mailpit` | `axllent/mailpit:v1.35.1` | Local SMTP catcher (`:1025`) and inspection UI/HTTP API (`:8025`). |
| `test-runner` | `server/` (`test` target, `--profile test`) | Ephemeral Vitest unit & real integration runner inside Docker network (`docker compose --profile test run --rm test-runner`). |

---

## 4. Deferred Backlog Boundary

Strictly excluded from Milestones `M1`–`M7` until all 16 mandatory requirements, all Technical Requirements, and clean Ubuntu 24.04 verification pass:
1. Draft approval rule live preview against existing claims.
2. Webhook delivery log UI and manual replay button.
3. Admin view of PDF processing failures with retry action.
4. Prometheus `/metrics` endpoint.
5. Claim comments with `@mentions`.

---

## 5. Exact Next Allowed Action

**`M7.1 + M7.2` is approved by the user (`2026-12-16`).**
- Verified Docker stack: `docker compose up -d --build` exited `0`; all 8 runtime services `Up (healthy)`; `worker-1` confirmed `pdf-extraction, email-notification, webhook-delivery, csv-export, overdue-deadline-scan active`; live Nginx `/admin/reports` & `/claims` returned `200 text/html`; user manual walkthrough passed (including live total/matching count badge & pagination footer via `GET /api/v1/claims/count`); `git status --short docs/ASSIGNMENT.md samples/` completely clean.
- Verified automated tests: `docker compose --profile test run --rm --build test-runner` passed **19 test files, 90/90 tests** in `5.92s` (including `tests/unit/m7-reports-and-csv.test.ts` (5) and `tests/integration/m7-reports-and-exports.test.ts` (3 — verifying standard seed idempotency, ADMIN-only `GET /api/v1/reports/summary` across `Europe/London` BST month boundary, overdue unacknowledged vs `pendingWithinSlaCount`, approved-date minor-unit financials, `averageDaysToSettle`, live worker streaming S3 CSV export + Socket.IO `export:ready`, Handler DOB omission, Adjuster visibility scoping, filter parity, cross-org `404`, same-org non-Admin `403`, and `GET /api/v1/claims/count`)).
- Verified live 200k performance & security benchmark (`node dist/cli/seed.js` ×2 idempotent -> `node dist/cli/seed-large.js` -> `node dist/cli/benchmark-200k.js`):
  - `seed-large.js`: **200,000 claims** + supporting child rows seeded into Org 1 (`heron-home-uk`: `200,020` total; `merlin-property-insurance`: `3` isolated) in **`44.95s`** (`< 600s` SLA), reusing 3 shared S3 PDFs (`seed/shared/sample-{1,2,3}.pdf`); second run idempotently skipped.
  - MySQL `EXPLAIN`: zero `type = ALL` scans across keyset list, status filter, loss filter, and all covering report indexes (`Using index`).
  - Claim list latency at 200k: 20-page keyset cursor **`p95 = 8.43ms`**, filtered/sorted combos (including index-native `sortBy=amountClaimed`) **`p95 = 12.18ms`**, Adjuster scoped list **`p95 = 10.29ms`** (`< 500ms` SLA).
  - Admin report summary at 200k (10 warm requests): **`p95 = 562.87ms`** (`< 1500ms` SLA).
  - Async 200k S3 streaming CSV exports (`worker-1` RAM `76.76 MiB`): Admin **`4.10s`** (`200,020` rows / `200,021` lines, DOB present), Handler **`3.81s`** (`200,020` rows / `200,021` lines, `policyholder_dob` header & values absent), Adjuster **`2.81s`** (`98,011` scoped rows / `98,012` lines, DOB present) — all `< 60s` SLA.
- Next allowed action: open a fresh chat and execute **Steps 1–3 only** for **`M7.3`** (Clean Ubuntu 24.04 Fresh-Clone Verification, Full QA Sweep & Final `README.md`), stopping at **Step 4** for explicit plan approval.
