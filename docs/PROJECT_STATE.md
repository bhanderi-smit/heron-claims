# Project State — Heron Claims

**Current Milestone**: `All Mandatory Milestones (M0–M7.3) & All Deferred Backlog Items (DEF-1–DEF-5) — Approved by User`  
**Last Updated**: `2026-12-17`  
**Repository Path**: `d:\Projects\heron-claims`  
**Git Branch / Baseline Commit**: `main` (M0–M7.3 & Deferred Batches 1–2 approved & committed)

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
| M7.3 Final `README.md`, Synced QA Runbook, TypeScript 7.0.2 Upgrade & Clean-Slate Full QA Sweep | Approved by User (`2026-12-17`) | Root `README.md` (all 5 mandatory submission sections, zero host Node/`make` prerequisites), synchronized `docs/QA_RUNBOOK.md`, upgraded `typescript` to `^7.0.2` in both `server/` and `client/` (`tsc` 0 errors), clean-volume (`docker compose down -v`, zero `.env`) verbatim README execution (`up -d --build --wait` `27s`, `seed.js` ×2 idempotent, `seed-large.js` `43.18s`, `benchmark-200k.js` all SLAs passed, `test-runner` `19/19` files `90/90` tests in `6.83s`), Nginx `api-1`/`api-2` alternation + `api-1` stop failover (`6/6` `200`), MySQL stop `503`/`200` probe check, worker/Mailpit/OpenAPI/Docs/SPA checks, and both-org Partner API key flow verified live. |
| Deferred Batch 1 (`DEF-2`, `DEF-3`, `DEF-4`): Webhook Delivery Log & Replay, Admin PDF Extraction Failures & Retry, Prometheus `/metrics` | Approved by User (`2026-12-17`) | `prom-client@^15.1.3` (`server/`), migration `20261217000002_add_claims_extraction_status_index.ts` (`idx_claims_org_extraction_updated` verified `type=ref`, `rows=1`, `Using index` at `200,009` Org-1 claims), `server/src/infra/{metrics,queues}.ts`, `server/src/api/{app,routes/webhooks,routes/claims}.ts`, `server/src/worker/index.ts`, `server/src/realtime/events.ts`, `infra/nginx/nginx.conf` (`location = /metrics`), `compose.yaml`/`.env.example` (`METRICS_AUTH_TOKEN`), `client/src/{types/api,components/WebhookDeliveryLogPanel,pages/WebhooksPage,pages/ExtractionFailuresPage,pages/ClaimDetailPage,router,components/AppShell,App,context/SocketContext}.tsx`, `README.md`, and Vitest suite (`21` files, `97/97` tests passing in `6.22s`). |
| Deferred Batch 2 (`DEF-1`, `DEF-5`): Live Dry-Run Approval Rule Preview & Claim Comments with `@mentions` | Approved by User (`2026-12-17`) | Zero new npm packages; migration `20261217000003_add_claim_comment_mentions.ts` (`claim_comment_mentions` 16th InnoDB table), `server/src/domain/{approvalRules,mentions,claimDto,schemas}.ts`, `server/src/api/routes/{approvalRules,claims}.ts`, `server/src/infra/queues.ts`, `server/src/worker/emailNotificationWorker.ts`, `server/src/realtime/events.ts`, `client/src/{types/api,components/ApprovalRuleModal,pages/ApprovalRulesPage,components/ClaimCommentsSection,components/ClaimWorkflowBar,pages/ClaimDetailPage}.tsx`, `README.md`, Vitest suite (`23` files, `109/109` tests passing in `6.58s`), and 200k Org-1 preview benchmark (`OPEN` `p95 = 132.3ms`, `ALL` `p95 = 68.6ms–105.7ms`, zero filesorts). |
| Hardening Batch 1 — Multi-Tier Redis Sliding-Window Rate Limiting | Approved by User (`2026-12-17`) | Zero new npm packages; generalized atomic Redis Lua sliding-window (`consume`/`peek`/`reset`, fail-open resilience, cold-start `getReadyRedisClient()`) in `server/src/infra/{rateLimiter,redis,metrics}.ts`, Express middleware factory in `server/src/api/middleware/rateLimit.ts`, wired across `POST /api/v1/auth/login` (`10` failed/15m per IP+hashed-email + `120/min` IP ceiling, whole-minute retry messages), `/api/v1/*` (`300/min` per user + `600/min` outer IP guard), heavy actions (`10/min` exports, `30/min` PDF uploads before Multer, `30/min` rule previews), `/public/v1/*` (`30/min` pre-DB invalid-key IP guard + existing per-key limit), `heron_claims_rate_limit_exceeded_total{scope}` Prometheus counter, `compose.yaml`/`.env.example`, and Vitest suite (`25` files, `120/120` tests passing in `6.96s`). |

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

## 4. Deferred Backlog Status

Post-M7.3 optional enhancements (`docs/ASSIGNMENT.md` "If you have time"):
1. **DEF-1** — Draft approval rule live preview against existing claims *(Approved by User `2026-12-17`)*.
2. **DEF-2** — Webhook delivery log UI and manual replay button *(Approved by User `2026-12-17`)*.
3. **DEF-3** — Admin view of PDF processing failures with retry action *(Approved by User `2026-12-17`)*.
4. **DEF-4** — Prometheus `/metrics` endpoint *(Approved by User `2026-12-17`)*.
5. **DEF-5** — Claim comments with `@mentions` *(Approved by User `2026-12-17`)*.

---

## 5. Exact Next Allowed Action

**All Mandatory Milestones (`M0`–`M7.3`) and All 5 Optional Deferred Enhancements (`DEF-1`–`DEF-5`) are Approved by the User (`2026-12-17`) and Committed on `main`!**
- `docker compose up -d --build --wait`: exited `0`; `migrate` applied `20261217000003_add_claim_comment_mentions.ts` cleanly (16 InnoDB tables); all 8 runtime services `Up (healthy)`.
- `docker compose --profile test run --rm --build test-runner`: **23 passed (23), 109/109 tests passed** in `6.58s` (including `tests/unit/def-batch2-preview-and-mentions.test.ts` and real Docker `tests/integration/def-batch2-preview-and-comments.test.ts`).
- 200k Org-1 (`200,011` claims) `DEF-1` preview benchmark & MySQL `EXPLAIN`:
  - `EXPLAIN` page-2 keyset scans: `type=range`, `key=idx_claims_org_status_received` (`OPEN`) / `idx_claims_org_received_id` (`ALL`), `Extra="Using where; Using index"` (zero filesorts).
  - `OPEN` (`WATER_DAMAGE > 1000`): **`p95 = 132.3ms`** (`totalInScope: 30,004`, `scanned: 10,000`, `isTruncated: true`).
  - `ALL` (`WATER_DAMAGE > 1000`): **`p95 = 68.6ms`** (`totalInScope: 200,011`, `scanned: 10,000`, `isTruncated: true`).
  - `ALL` (`OR days_from_incident > 10 OR cover LANDLORD`): **`p95 = 105.7ms`**.
- Live checks verified: `/metrics` has `0` UUIDs with normalized `/api/v1/approval-rules/preview`, `/api/v1/claims/:id/comments`, `/api/v1/claims/:id/mentionable-users` labels; SPA `/admin/approval-rules` & `/claims` return `200`; `git status --short docs/ASSIGNMENT.md samples/` completely clean.
- **Hardening Batch 1 (Rate Limiting) Approved by User (`2026-12-17`)**: `docker compose --profile test run --rm --build test-runner` passed **25 passed (25), 120/120 tests passed** in `6.96s`; live `/metrics` verified `heron_claims_rate_limit_exceeded_total{scope=...}` across all 9 bounded scopes. Next: **Hardening Batch 2 (Structured Logging)** implementation plan awaiting Step 4 approval.
