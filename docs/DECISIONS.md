# Architectural & Product Decisions — Heron Claims (`DECISIONS.md`)

> **M0 Review Gate**: This document records the **15 Architecture Decision Records (`ADR-001`–`ADR-015`)** and **12 Edge-Case Product Rules (`E1`–`E12`)** derived from `docs/ASSIGNMENT.md` and `samples/sample-1..3.pdf`. Every decision includes a simple explanation for rapid stakeholder review alongside deep engineering rationale and rejected alternatives. Implementation begins only after explicit user sign-off.

---

## Part 1: Architecture Decision Records (`ADR-001`–`ADR-015`)

### ADR-001: Runtime, Framework & Two-Project Structure (`server/` + `client/`)
- **Decision**: **Node.js 26 LTS + TypeScript 5.x + Express 5.x + React 19.x (current stable Vite + TS)** organized as two standalone projects: `server/` and `client/`.
- **Simple Explanation**: Two clean, independent projects—one backend (`server/`) and one frontend (`client/`)—avoiding monorepo tooling overhead while keeping API types synchronized via OpenAPI codegen.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - **Node.js 26 LTS** (`node:26-alpine`) is the current Active LTS release (since Oct 2026); if any critical dependency fails compatibility in `M1.1`, fall back to Node.js 24 Maintenance LTS. Exact patch versions are pinned via `package-lock.json` and image tags in `M1.1`.
  - **Express 5.x** is current stable and natively forwards rejected async route promises to error middleware (removing `express-async-errors`).
  - **`server/`** houses Express API (`src/api/`), BullMQ worker (`src/worker/`), shared domain logic (`src/domain/`: Zod schemas, UUIDv7, minor-unit money helpers, business-day deadlines, rule engine, PDF extractor), Knex migrations (`src/db/migrations/`), CLIs (`migrate.ts`, `s3-init.ts`, `seed.ts`, `seed-large.ts`), and Vitest tests (`tests/`). One `server/Dockerfile` image serves `api-1`, `api-2`, `worker`, `migrate`, `s3-init`, and `test-runner` via different commands.
  - **`client/`** is a standalone React 19 + Vite + TypeScript app whose API types are generated from `server`'s `/openapi.json` (via `openapi-typescript`), preventing client/server drift without a monorepo.
  - *Rejected*: Monorepo workspaces (`apps/*`, `packages/shared`), Express 4.21 / React 18 / Node 22 (superseded by current LTS/stable majors), NestJS (unnecessary DI/decorator boilerplate).

### ADR-002: Database & Data Access Strategy
- **Decision**: **MySQL 8.4 LTS (`mysql:8.4`) + `mysql2/promise` + Knex.js (migrations + query builder) + UUIDv7 (`CHAR(36)`) primary keys**.
- **Simple Explanation**: MySQL 8.4 LTS (since 8.0 reached EOL in April 2026) stores all insurer data reliably; Knex manages versioned schema migrations; time-ordered UUIDv7 IDs keep 200,000-row inserts fast while preventing ID guessing.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - `mysql:8.4` satisfies the brief's MySQL 8 requirement while staying on a supported LTS line; `mysql2` natively supports MySQL 8.4's default `caching_sha256_password` authentication plugin.
  - Knex + `mysql2` avoids heavy native query-engine binaries inside Alpine containers and gives exact control over composite indexes, `SELECT ... FOR UPDATE` row locks on payment creation, keyset pagination (zero `OFFSET` degradation on 200k rows), and multi-row bulk `INSERT`s.
  - Time-ordered UUIDv7 (`ascii_general_ci` on ID/FK columns) avoids InnoDB clustered-index page splitting during 200k seeding while remaining opaque externally.
  - *Rejected*: MySQL 8.0 (EOL April 2026), Prisma (slower bulk inserts, opaque SQL plans on 200k report aggregations, heavy OpenSSL/engine binaries in Alpine), PostgreSQL/MongoDB (violates MySQL 8 technical requirement).

### ADR-003: Distributed Coordination & Shared State
- **Decision**: **Redis 8 (`redis:8-alpine`, exact tag pinned in `M1.1`)**.
- **Simple Explanation**: A shared in-memory store tying the multiple API containers and worker together for background jobs, live browser updates, viewer presence, and API rate limits.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - With at least two API containers (`api-1`, `api-2`) behind Nginx, in-memory state breaks. Redis solves four distributed concerns cleanly:
    1. BullMQ job queues (`pdf-extraction`, `email-notification`, `webhook-delivery`, `csv-export`, `overdue-deadline-scan`).
    2. `@socket.io/redis-adapter` pub/sub fanout across `api-1` and `api-2`.
    3. Atomic sliding-window rate limiting via Lua/ZSET for `/public/v1/*` API keys.
    4. TTL-backed live claim presence (`presence:claim:{claimId}`).
  - *Rejected*: MySQL polling tables for queues/WS (high DB lock contention and poor real-time latency).

### ADR-004: Reverse Proxy, Multi-Instance Entrypoint & S3-Ready Static Frontend
- **Decision**: **Nginx (`nginx:stable-alpine`, exact tag pinned in `M1.1`)** on host port `8080` (`NGINX_PORT:-8080`) serving the built `client/` React SPA directly and load-balancing `api-1` and `api-2`, with `client/` also built S3/CloudFront-ready.
- **Simple Explanation**: Locally in Docker Compose, Nginx is the single public doorway serving the React web app statically and routing API and WebSocket requests across multiple API containers. The built `client/` static bundle can also be uploaded directly to AWS S3 + CloudFront.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - Satisfies *"at least two API containers behind one entry point"* and clean Ubuntu 24.04 execution.
  - Multi-stage `nginx` Dockerfile builds `client/` in `node:26-alpine` and copies `client/dist/` into `nginx:stable-alpine` (`/usr/share/nginx/html` with SPA fallback `try_files $uri /index.html`), avoiding an unnecessary separate Node frontend server container.
  - REST/health/docs routes (`/api/`, `/public/`, `/openapi.json`, `/docs`, `/health/`) proxy to `upstream api_backend { least_conn; server api-1:3000; server api-2:3000; }` with `proxy_next_upstream error timeout http_502 http_503` for automatic failover.
  - `/socket.io/` proxies to a dedicated sticky `upstream socket_backend { ip_hash; server api-1:3000 max_fails=3 fail_timeout=10s; server api-2:3000 max_fails=3 fail_timeout=10s; }` with WebSocket `Upgrade`/`Connection` headers so Socket.IO HTTP long-polling handshakes never split across instances while preserving failover.
  - `client_max_body_size 12m` accommodates 10 MB PDFs plus multipart boundaries.
  - **AWS S3 + CloudFront Static Hosting Readiness**: `client/` emits pure static assets, uses same-origin relative URLs by default, optionally loads a runtime `/config.json` (`{ "apiBaseUrl": "..." }`) at boot to target a separate API origin without rebuilding, and authenticates via `Authorization: Bearer` headers (no cross-site cookie dependency). `server/` supports env-driven `CORS_ALLOWED_ORIGINS`.

### ADR-005: S3-Compatible Object Storage (SeaweedFS + App-Code `s3-init`)
- **Decision**: **SeaweedFS (`chrislusf/seaweedfs`, exact version tag pinned in `M1.1`) in single-container S3-gateway mode + one-shot `s3-init` (`server` image) + AWS SDK v3 (`@aws-sdk/client-s3` & `@aws-sdk/lib-storage`)**.
- **Simple Explanation**: Open-source, zero-credential local S3-compatible bucket storage for uploaded claim PDFs and large CSV exports using standard AWS SDK code.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE=true`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY` live exclusively in environment variables. Deploying to AWS requires only omitting `S3_ENDPOINT` (or pointing to AWS S3) and attaching IAM credentials—zero application code changes.
  - `s3-init` runs `node dist/cli/s3-init.js` from our `server` image using `@aws-sdk/client-s3` (`HeadBucketCommand` + `CreateBucketCommand`) to create the `heron-claims` bucket idempotently before `api-1`, `api-2`, and `worker` start—eliminating third-party CLI sidecars.
  - In `M1.1`, `docker compose pull` & `up` is verified first; if `chrislusf/seaweedfs` encounters registry issues on clean Ubuntu, `dxflrs/garage` or a pinned community MinIO mirror is a config-only fallback.
  - *Rejected*: Official `minio/minio` & `minio/mc` (Docker Hub repositories removed / pull unauthorized), `localstack/localstack` (requires `LOCALSTACK_AUTH_TOKEN` since March 2026, breaking zero-credential clean-Ubuntu evaluation), and local container disk volumes (breaks stateless multi-API scaling).

### ADR-006: Email Catcher & Asynchronous Delivery
- **Decision**: **Mailpit (`axllent/mailpit`) + Nodemailer via BullMQ `email-notification` queue**.
- **Simple Explanation**: A local SMTP server that captures all outgoing emails in a searchable web UI (`:8025`) and REST API with zero external credentials.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - Decoupling SMTP sends into BullMQ prevents transient SMTP hiccups from failing HTTP mutations and enables automatic retries.
  - Production switches via `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM` environment variables.

### ADR-007: Local PDF Text Extraction & Classification
- **Decision**: **`pdfjs-dist` (Node legacy build) + coordinate-sorted deterministic label/regex/keyword classifier**.
- **Simple Explanation**: Reads text-based PDFs completely locally inside the `worker` container with zero external API keys, extracting fields and `[0..1]` confidence scores.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - Verified inspection of `samples/sample-1..3.pdf` showed `/WinAnsiEncoding` (octal `\243` = `£`), `'` text operators, optional colons/currency symbols (`Total claimed 1,320.00`), `DD Mon YYYY` dates, and missing `Type of loss` lines (`sample-2.pdf`). Real browser/Word print-to-PDF files also use `FlateDecode` streams, `TJ` arrays, and `ToUnicode` CMaps.
  - Raw regex over PDF file bytes fails on compressed streams and encodings. `pdfjs-dist` decodes streams, CMaps, WinAnsi, and item coordinates `(page, -y, x)` deterministically.
  - Image-only/scanned PDFs gracefully yield `COMPLETED` with `0.00` confidences and a `NO_EMBEDDED_TEXT` warning for manual entry.
  - *Rejected*: External LLM/OCR APIs (explicitly prohibited by brief), `pdftotext` binary subprocess (harder per-item coordinate control and error surfacing).

### ADR-008: Background Worker & Overdue Scheduler
- **Decision**: **Dedicated `worker` service (`server/src/worker/`) running BullMQ + internal HTTP health probe (`:3001`)**.
- **Simple Explanation**: A separate container processing PDF extraction, emails, webhooks, CSV exports, and minute-by-minute overdue scans so API containers stay fast.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - Hosts four worker queues (`pdf-extraction`, `email-notification`, `webhook-delivery`, `csv-export`) plus a singleton BullMQ repeatable job (`overdue-deadline-scan`, `* * * * *`).
  - Exposes lightweight `/health/live` and `/health/ready` on internal port `3001` for Docker Compose healthchecks.
  - *Rejected*: Running cron/workers inside `api-1`/`api-2` (duplicates cron execution and starves API event loops during 200k CSV exports).

### ADR-009: Live Updates, Role-Scoped Presence & Optimistic Locking
- **Decision**: **Socket.IO (`transports: ['websocket', 'polling']`) + `@socket.io/redis-adapter` + socket-keyed Redis presence + `claims.version` integer optimistic locking**.
- **Simple Explanation**: Instant UI refreshes across browsers connected to different API containers, live viewer badges that disappear immediately on disconnect, and safe `409` save-conflict detection.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - JWT is verified on Socket.IO handshake; sockets join strictly role-scoped rooms (`org:{orgId}:staff`, `org:{orgId}:all_adjusters`, `user:{userId}`, and authorized `claim:{claimId}`) so Adjuster-restricted claims and Handler-redacted DOB never leak over WebSockets.
  - Redis hash `presence:claim:{claimId}` stores `{socketId: JSON({userId, fullName, role})}` with a 45s TTL and 15s client heartbeat; on `claim:leave` or `disconnect`, `socket.id` is `HDEL`'d immediately and remaining viewers are deduplicated by `userId`.
  - Every claim mutation checks `expectedVersion` via `UPDATE claims ... WHERE id = ? AND organisation_id = ? AND version = ?` (incrementing `version = version + 1`), returning `409 Conflict` with `{ code: 'VERSION_CONFLICT', currentClaim }` on mismatch.

### ADR-010: Public Partner API, Rate Limiting & OpenAPI 3.1
- **Decision**: **`/public/v1/*` + SHA-256 hashed API keys + Redis sliding window (`120 req/min`) + `zod-to-openapi` (`/openapi.json` & `/docs`)**.
- **Simple Explanation**: Partner REST endpoints with hashed API keys, cursor pagination, per-key `429` throttling, and auto-generated OpenAPI docs that never go stale.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - Generating `/openapi.json` directly from the same Zod request/response schemas enforced by Express validation guarantees docs always match runtime contracts.
  - Keys use prefix `hc_live_<32hex>`; the raw key is returned **once** on creation and stored only as `key_prefix` + `SHA-256(rawKey)`.
  - *Rejected*: Hand-written YAML OpenAPI specs (drift risk), `bcrypt` per Public API request (too CPU-expensive under high request rates; `SHA-256` on 128-bit random tokens is fast and secure).

### ADR-011: Large-Scale Asynchronous CSV Export
- **Decision**: **BullMQ `csv-export` + MySQL 2,000-row keyset streaming + `@aws-sdk/lib-storage` multipart S3 upload + authenticated API download proxy**.
- **Simple Explanation**: Exports up to 200,000+ filtered claims in the background without timing out the browser or Nginx, then streams the finished CSV safely through the API.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - `POST /api/v1/claims/exports` returns `202 Accepted` (`exportJobId`). The worker streams rows in 2,000-row keyset chunks (`(received_at, id)` cursor), redacts DOB for `HANDLER`, scopes Adjuster visibility, and uploads via `Upload` to S3, emitting `export:ready` to `user:{userId}`.
  - `GET /api/v1/exports/:id/download` streams from S3 through the API so internal S3 hostnames/ports are never exposed to the browser.

### ADR-012: Standard & 200,000-Claim Bulk Seeding
- **Decision**: **Idempotent `seed:standard` CLI + batched multi-row `INSERT` `seed:large` CLI inside the Docker network reusing 3 shared S3 sample PDFs**.
- **Simple Explanation**: Populates realistic multi-org demo data (`seed:standard`) and loads 200,000 claims into Organisation 1 (`seed:large`) without creating 200,000 duplicate files in S3.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - `seed:large` uploads/reuses 3 shared sample PDFs in S3 (`seed/shared/sample-{1,2,3}.pdf`) and inserts 200,000 Org-1 claims in 2,000-row batched `mysql2` `INSERT`s across realistic statuses, loss types, and monthly dates—designed to complete well under the 10-minute cap (exact timing will be measured and verified in `M7.1`) without `LOAD DATA LOCAL INFILE` privilege issues.
  - *Rejected*: 200,000 sequential HTTP/S3 uploads (would exceed 10 minutes and stress object storage unnecessarily).

### ADR-013: Authentication & Server-Enforced DOB Privacy
- **Decision**: **JWT Bearer (`HS256`, 8h TTL) + `bcrypt` (cost 10) + server-side role DTO projection**.
- **Simple Explanation**: Stateless sign-in across multiple API containers and strict server-side hiding of policyholder dates of birth from Handlers.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - Stateless JWT works across `api-1` and `api-2` with zero DB/Redis session lookups per HTTP call while allowing immediate user deactivation checks where needed.
  - Handler DOB redaction is enforced centrally in Policy DTO, nested Claim-Policy DTO, Claim `history` sanitizer, CSV export serializer, Public API DTO, and Socket.IO emitters—never solely in React components.

### ADR-014: Health Probes, Startup `migrate` Gate & Clean Ubuntu Deployment
- **Decision**: **`/health/live` & `/health/ready` + one-shot `migrate` & `s3-init` containers + zero host prerequisites (`docker compose` only)**.
- **Simple Explanation**: Tells Nginx and Docker when containers are alive and connected to dependencies, prevents migration races between `api-1`/`api-2`, and runs on bare Ubuntu 24.04.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - `migrate` runs Knex migrations once after `mysql` passes `service_healthy`; `api-1`, `api-2`, and `worker` start only after `migrate: service_completed_successfully`, `redis: service_healthy`, and `s3-init: service_completed_successfully`.
  - `/health/ready` checks MySQL `SELECT 1`, Redis `PING`, and S3 `HeadBucketCommand` with a 2-second timeout, returning `503` if any dependency fails.

### ADR-015: Approved Frontend Libraries & State Management (`client/`)
- **Decision**: **TanStack Query (`@tanstack/react-query`)** for server state, **React Context** for app-only client state, **React Router** for routing, **React Hook Form + Zod (`@hookform/resolvers`)** for forms, and **`socket.io-client`** for live updates.
- **Simple Explanation**: Pre-approved frontend toolkit so every screen handles server caching, form validation, routing, and live WebSockets consistently without Redux boilerplate.
- **Deep Engineering Rationale & Rejected Alternatives**:
  - TanStack Query owns server data (claims, policies, rules, reports) and invalidates cleanly on Socket.IO events (`claim:updated`, `export:ready`).
  - React Context handles the small app-only state (signed-in user, auth token, UI modals/toggles); Zustand is deferred unless Context becomes limiting (requiring explicit user approval first).
  - *Rejected*: Redux / Redux Toolkit (unnecessary boilerplate once TanStack Query manages server state).
  - **Governance**: Any additional frontend or backend package outside `DECISIONS.md` MUST be justified in that feature's Implementation Plan and approved by the user before running `npm install`.

---

## Part 2: Edge-Case Product Rules (`E1`–`E12`) — For M0 User Approval

Every potential product ambiguity in `docs/ASSIGNMENT.md` is resolved as a concrete, testable rule below:

| Rule ID | Topic | Proposed Product Rule |
|---|---|---|
| **E1** | **Handler Policyholder DOB Masking (Write-Only)** | Handlers and Admins can submit `policyholderDob` (`YYYY-MM-DD`) on `POST /api/v1/policies` and `PATCH /api/v1/policies/:id`. On all `GET` endpoints (policies, claims with nested policy, exports, audit logs), when `actor.role === 'HANDLER'`, `policyholderDob` is `null` and `policyholderDobMasked` is `"••••-••-••"`. Only `ADJUSTER` and `ADMIN` receive the real date. If a Handler updates a policy (e.g., `excessAmount`) and omits `policyholderDob`, the existing stored DOB is preserved untouched; submitting a new valid date overwrites it and records `POLICY_DOB_UPDATED` in `audit_logs` (visible only to Admins). |
| **E2** | **Policy Linking & Excess Snapshot Timing** | Linking or changing `policyId` on a claim is permitted in `REPORTED` and `INFORMATION_REQUESTED` states, and locked once `IN_ASSESSMENT`, `APPROVED`, `PARTLY_PAID`, `DENIED`, or `SETTLED`. Approval rules evaluate against the linked policy's current `coverType` when acknowledged or returned from `INFORMATION_REQUESTED`. `excess_snapshot` is captured on the claim when `APPROVED` (using the linked policy's `excess_amount` at approval time) so later edits to the master policy's excess never retroactively alter `PARTLY_PAID` or `SETTLED` payment ledgers. |
| **E3** | **Settlement Amount = 0, Approval Prerequisite & Invalidation** | Any user eligible in the claim's current approver group (setting settlement is allowed for any eligible approver-group member) may set `settlementAmount >= 0.00` while `IN_ASSESSMENT`. `POST /api/v1/claims/:id/approve` rejects with `422 SETTLEMENT_AMOUNT_REQUIRED` if `settlement_amount IS NULL`. Re-submitting an identical `settlementAmount` to `POST /settlement` is a no-op (no approval invalidation); changing `settlementAmount` to a different value immediately invalidates all prior approvals in the current `assessment_cycle` (`invalidated_at = NOW()`), requiring fresh approvals from `required_approvals_count` distinct approvers. `amountPayable = max(0.00, settlementAmount - excessSnapshot)`. When `amountPayable === 0.00` (e.g. `settlementAmount = 0` or `excess >= settlement`), an `ADMIN` may mark an `APPROVED` claim `SETTLED` directly via `POST /api/v1/claims/:id/settle` without creating a payment row. |
| **E4** | **Approver ≠ Acknowledger Invariant (Including Admins)** | `actor.id !== claim.acknowledgedByUserId` is strictly enforced on `POST /api/v1/claims/:id/approve`—even for `ADMIN` users and even if named in a `NAMED_USERS` rule—returning `403 FORBIDDEN` (`APPROVER_CANNOT_BE_ACKNOWLEDGER`). One user cannot supply two active approvals in the same `assessment_cycle`. If a rule produces zero eligible non-acknowledger approvers (e.g., a 1-Admin rule where that sole Admin acknowledged the claim), the UI displays a clear warning so an Admin can reassign the claim, adjust rules, or request info. |
| **E5** | **Approval Rule Ordering, Re-evaluation, Fallback & Incident Days** | Active rules (`is_active = true`) evaluate in ascending `priority_order`; first match wins. If zero rules match, fallback applies: `1` approval from `ALL_ADJUSTERS` at `NORMAL` priority (`matched_rule_id = null`, `matched_rule_name_snapshot = 'Default: 1 Adjuster (Normal)'`). `AUTO_DENY` transitions directly from `REPORTED` (or `INFORMATION_REQUESTED` re-submission) to `DENIED` (final), storing `deny_reason` and emailing the acknowledger. Returning from `INFORMATION_REQUESTED` -> `IN_ASSESSMENT` increments `assessment_cycle += 1`, clears prior `settlementAmount` to `null`, invalidates prior-cycle approvals, and re-runs rules from scratch. `days_from_incident_to_receipt` = calendar days `(localDate(received_at, org.timezone) - incident_date)` including weekends, clamped to `>= 0`; if `incident_date` is `null`, numeric comparisons against `days_from_incident_to_receipt` evaluate to `false`. |
| **E6** | **Business-Day Acknowledgement Deadline & Overdue Scan** | Evaluated in `org.timezone` (IANA string, default `Europe/London`). Effective receipt date: Saturday -> Monday (`+2d`), Sunday -> Monday (`+1d`), Mon–Fri -> same local date. Add `N = org.acknowledgement_business_days` (default `5`, range `1..60`) Mon–Fri business days; deadline is `23:59:59.999` on that `N`th business day in `org.timezone`, stored as UTC `acknowledgement_deadline_at`. Claims still `REPORTED` past `acknowledgement_deadline_at` have `isOverdue = true`. Worker scans every 1 minute and atomically claims unnotified overdue rows (`overdue_notified_at IS NULL`) to email all active `ADMIN` users in that org once. |
| **E7** | **Admin Approval Reassignment** | While `IN_ASSESSMENT`, an `ADMIN` may reassign pending approvals to `1..N` active `ADJUSTER` or `ADMIN` users (`POST /api/v1/claims/:id/reassign`), switching the active claim instance's approver group to `NAMED_USERS` with those IDs while preserving `required_approvals_count`. Requests are rejected (`400`/`422`) if `approverUserIds` includes `claim.acknowledged_by_user_id` (`INVALID_REASSIGNMENT_TARGET`) or if `eligibleNewApprovers + preservedValidApprovals < required_approvals_count`. Already-given valid approvals in the current cycle are preserved unless reset, and newly assigned users receive the approval-needed email. |
| **E8** | **Deterministic PDF Extraction Confidence Formula** | Per-field confidence `[0.00..1.00]`: `policyNumber` (`0.95` explicit label + `[A-Z]{2,4}-\d{4,10}`, `0.75` unlabeled pattern, `0.00` missing); `policyholderName` (`0.90` label + 2+ words, `0.65` single token/ambiguous, `0.00` missing); `dateOfIncident` (`0.95` label + ISO/`DD Mon YYYY`/`DD/MM/YYYY`, `0.65` unlabeled date, `0.00` missing); `amountClaimed` (`0.95` label + currency symbol `£/$ /€`, `0.85` label without symbol e.g. `sample-2.pdf`, `0.55` unlabeled currency amount, `0.00` missing); `typeOfLoss` (`0.95` explicit `Type of loss` match, `0.55–0.85` keyword inference from description e.g. `bicycle` + `taken` -> `THEFT` `0.80`, `0.30` fallback `OTHER`); `description` (`0.90` explicit header + `>=10` chars, `0.50` fallback body text, `0.00` empty). Non-PDFs or `> 10 MB` fail synchronously (`400`/`413`) via MIME + `%PDF-` magic bytes; scanned PDFs yield `COMPLETED` with `0.00` confidences and `NO_EMBEDDED_TEXT`. |
| **E9** | **Optimistic Concurrency (`409`) & Presence** | Every claim mutation validates `expectedVersion === claim.version`. Mismatch returns `409 Conflict` (`{ code: "VERSION_CONFLICT", currentClaim }`) so the UI preserves draft context and prompts the user to reload without overwriting another user's changes. Presence displays active viewers via Redis `presence:claim:{claimId}` (45s TTL, 15s heartbeat, immediate `HDEL` on `disconnect`/`claim:leave`). |
| **E10** | **Payment Concurrency, Positive Amounts & Minor-Unit Math** | Payment `amount` must be strictly `> 0` (`422 INVALID_PAYMENT_AMOUNT`). All money math executes in integer minor units (pence/cents) inside `server/` (`src/domain/`, API, worker) and formats as `DECIMAL(12,2)` at DB/JSON boundaries. Both payment endpoints wrap claim read (`SELECT ... FOR UPDATE`), sum check (`totalPaid + amount <= amount_payable`, else `422 PAYMENT_EXCEEDS_PAYABLE`), payment insert, status update (`PARTLY_PAID`/`SETTLED`), and `claims.version = version + 1` in one MySQL transaction. App `POST /api/v1/claims/:id/payments` additionally requires `expectedVersion` (`409 VERSION_CONFLICT` on mismatch), whereas Partner `POST /public/v1/claims/:id/payments` omits `expectedVersion` (relying on `SELECT ... FOR UPDATE` serialization while incrementing `version`), defaults omitted `paymentDate` to today's local date (`YYYY-MM-DD`) in `org.timezone`, and rejects future dates (`paymentDate > localToday(org.timezone)`) with `422 INVALID_PAYMENT_DATE`. |
| **E11** | **Public API Rate Limit & Audit Attribution** | Default `120` requests/minute per API key (configurable via `rate_limit_per_min` / `PUBLIC_API_RATE_LIMIT_PER_MIN=120`) using a Redis sliding window; excess returns `429` with `Retry-After` and `X-RateLimit-*` headers. Public API writes log `actor_type = 'API_KEY'` and `actor_api_key_id` in `audit_logs`. |
| **E12** | **Webhook SSRF Protection, Signing & Retries** | `POST/PATCH /api/v1/webhooks` validates URLs as `http:`/`https:` and blocks loopback (`127.0.0.0/8`, `::1`), link-local (`169.254.0.0/16`, `fe80::/10`), and RFC1918/private/Docker-internal IPs (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`, `localhost`) by default (`WEBHOOK_ALLOW_PRIVATE_NETWORKS=true` opt-in for local Docker integration tests only); worker re-validates resolved DNS IP immediately before dispatch to stop DNS rebinding. Events (`claim.status_changed`, `claim.approved`, `claim.payment_recorded`) are signed with `HMAC-SHA256` (`X-Heron-Signature: sha256=<hex>`), 10s HTTP timeout, 5 BullMQ exponential-backoff attempts (`5s, 30s, 2m, 10m, 30m`), recorded in `webhook_deliveries`. |
