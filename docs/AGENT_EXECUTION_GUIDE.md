# Heron Claims — Agent Execution Guide (Post-M0 Playbook)

> **Purpose**: Defines the mandatory 10-step per-feature engineering workflow and the exact Antigravity mode, model tiering (Gemini & Claude), prompts, manual testing stop gates, approval methods, and context handoffs for every feature from **M1.1 through M7.3**.
> **Governance Rule**: Agents MUST read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md`, and `docs/DECISIONS.md` before planning or coding any feature. Never skip a stop gate.

---

## 1. The 10-Step Post-M0 Per-Feature Engineering Workflow

Every single feature (`M1.1` through `M7.3`) MUST follow this exact 10-step sequence without exception:

1. **Step 1 — Inspect State**: Read `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/DECISIONS.md`, `docs/ARCHITECTURE.md`, and inspect the current codebase/Docker status (`git status`, existing files).
2. **Step 2 — Analyse Feature & Edge Cases**: Cross-check `docs/REQUIREMENTS_TRACEABILITY.md`, Edge-Case Product Rules (`E1`–`E12`), multi-tenant isolation (`404`), DOB redaction, `version` locking, and 200k-row index/performance constraints.
3. **Step 3 — Write Detailed Implementation Plan & Dependency Check**: Present a concrete plan covering exact files to create/edit, DB migrations/queries, API/WS contracts, UI components, automated tests (unit + real integration + browser), and **any new npm package** outside `docs/DECISIONS.md` (with purpose, alternatives considered, and size/maintenance status).
4. **Step 4 — Stop Gate #1 (Explicit User Plan Approval)**: **STOP.** Do not run `npm install`, edit application files, or run mutations until the user explicitly approves the plan (including any proposed new dependencies).
5. **Step 5 — Implement Approved Feature**: Build the approved feature cleanly inside its scoped files following `AGENTS.md` and `docs/DECISIONS.md` (no placeholders, no hardcoded secrets, no skipping error/edge handling).
6. **Step 6 — Run Real Backend API / DB / Worker Tests**: Execute Vitest unit tests and real Docker Compose integration tests (real MySQL 8.4, Redis 8, SeaweedFS S3, Mailpit, Nginx `api-1`/`api-2`, worker). Mocked-only tests are insufficient for DB/S3/SMTP/WS/Nginx paths.
7. **Step 7 — Run Antigravity Browser Verification (Frontend / Full-Stack)**: For any feature with UI or browser behavior, open `http://localhost:8080` in **Antigravity Browser** (or Playwright + Antigravity Browser) and verify rendered views, role-specific UI visibility (e.g. Handler DOB masking), network payloads, zero console/page errors, and live WebSocket updates.
8. **Step 8 — Fix Issues & Rerun Verification**: Fix any test failures, lint/type errors, or browser/API regressions and re-run the affected automated + browser checks until all pass cleanly.
9. **Step 9 — Implementation Summary & State Update**: Present a concise summary containing **real** executed command outputs, test counts, browser verification evidence, and step-by-step **Manual Testing Instructions** for the user; update `docs/PROJECT_STATE.md` and `docs/PROJECT_PROGRESS.md` (check off feature, log evidence, advance next pending gate).
10. **Step 10 — Stop Gate #2 (Explicit User Feature Approval)**: **STOP.** Wait for explicit user confirmation after manual testing before starting the next feature. Never auto-advance from `Mx.y` to `Mx.(y+1)`.

---

## 2. Antigravity Modes & Model Tier Reference

### 2.1 Mode Selection Criteria (Quota-Smart Strategy)

| Antigravity Mode / Command | When to Use in Heron Claims | Why |
|---|---|---|
| **`Normal` (Default for `M1.1`–`M7.3`)** | **Default for every feature `M1.1` through `M7.3`** (and optional milestone pairs in Section 2.3). | Lowest token usage, fastest turnaround for a 10–15 hour budget, clean single-context adherence to Steps 1–10. |
| **`Browser`** | Built-in Step 7 verification inside your `Normal` session for UI features (`M2.1`, `M2.2`, `M3.1`, `M3.2`, `M4.1`–`M4.3`, `M5.1`–`M5.2`, `M6.1`–`M6.2`, `M7.2`–`M7.3`). | Validates real DOM, network payloads, Mailpit UI, `/docs`, and WebSocket behavior in Chromium. |
| **`Boost`** | Optional escalation only when debugging a tricky single-module issue (e.g., `M3.2` `pdfjs-dist` coordinate edge case or `M5.2` race). | Maximizes reasoning depth without spawning multi-agent overhead. |
| **`Teamwork` / `Orchestrator` / `Swarm`** | **Avoid by default**; reserve ONLY if a feature hits a severe multi-surface blocker. | Multi-agent orchestration multiplies token consumption (~4x–8x per feature) and slows down a 10–15 hour schedule. |

### 2.2 Gemini & Claude Model Tiers & Switching Triggers

Select from the current flagship models available in your Antigravity plan:

| Provider | Heavy Reasoning Tier | Standard / Fast Tier | Exact Trigger to Switch Tiers |
|---|---|---|---|
| **Gemini** | **Gemini Pro / Neon (High)** — use ONLY for the 5 high-complexity features: `M3.2`, `M4.2`, `M5.1`, `M5.2`, `M7.2` | **Gemini Flash** — default for `M1.1`, `M1.2`, `M2.1`, `M2.2`, `M3.1`, `M4.1`, `M4.3`, `M6.1`, `M6.2`, `M7.1`, `M7.3` | **Upgrade `Fast -> Heavy`**: Any test failure surviving 2 fix attempts, cross-container Nginx/Socket.IO race, MySQL `EXPLAIN` regression on 200k rows, or `pdfjs-dist` layout bug.<br>**Downgrade `Heavy -> Fast`**: Plan is already approved and remaining work is repetitive CRUD/UI wiring or deterministic fixture expansion. |
| **Claude** | **Claude Opus (High)** — use ONLY for `M3.2`, `M4.2`, `M5.1`, `M5.2`, `M7.2` or stubborn concurrency/security bugs | **Claude Sonnet** — default for `M1.1`, `M1.2`, `M2.1`, `M2.2`, `M3.1`, `M4.1`, `M4.3`, `M6.1`, `M6.2`, `M7.1`, `M7.3` | **Upgrade `Sonnet -> Opus`**: Persistent concurrency/locking race (`409`/payment/WS presence), complex rule-engine edge case, or multi-service QA blocker.<br>**Downgrade `Opus -> Sonnet`**: Once root cause is isolated and implementation follows a clear approved spec. |

### 2.3 Optional Time-Saver for 10–15 Hours (Milestone Pair Batching)

To save context-reloading tokens and finish comfortably within 10–15 hours, you may batch tightly coupled sibling features in a **single fresh `Normal` session** while still enforcing **Stop Gate #1 (Plan & Dependency Approval before coding)** and **Stop Gate #2 (Manual Testing Approval before moving on)**:

| Batch Pair | Combined Scope | Recommended Mode & Model |
|---|---|---|
| **Pair A: `M1.1 + M1.2`** | Two-project skeleton (`server/` + `client/`), Compose/Nginx/SeaweedFS + 15-table Knex migrations & `server/src/domain/` helpers | `Normal` — `Claude Sonnet` or `Gemini Flash` |
| **Pair B: `M2.1 + M2.2`** | Auth, Org settings, Users CRUD + Policies CRUD & Handler write-only DOB redaction | `Normal` + `Browser` — `Claude Sonnet` or `Gemini Flash` |
| **Pair C: `M6.1 + M6.2`** | API keys, `/public/v1/*`, Redis `429`, OpenAPI 3.1 + SSRF-safe HMAC webhooks & Audit UI | `Normal` + `Browser` — `Claude Sonnet` or `Gemini Flash` |

> **Keep Solo**: Run `M3.2`, `M4.2`, `M5.2`, and `M7.2` in their own fresh `Normal` sessions so context stays focused on their complex invariants.

---

## 3. Feature-by-Feature Execution Playbook (`M1.1` – `M7.3`)

---

### `M1.1` — Two-Project Skeleton (`server/` + `client/`), Multi-Container Docker Compose, Nginx & Health Probes
- **Antigravity Mode**: `Normal`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (upgrade to `Heavy` only if Compose healthchecks or Nginx `api_backend`/`socket_backend` routing hit subtle issues).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (switch to `Opus` if multi-stage Nginx SPA build or Docker healthcheck ordering hits a startup race).
- **Rationale**: De-risks clean Ubuntu 24.04 execution, `docker compose pull` (including SeaweedFS), `api-1`/`api-2` load balancing, `ip_hash` WebSocket routing, and `/health/*` probes at project start.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md` (ADR-001, ADR-003, ADR-004, ADR-005, ADR-006, ADR-008, ADR-014, ADR-015), and `.agents/skills/deployment-verification/SKILL.md`.
  > Follow the 10-step workflow for **M1.1 (Two-Project Skeleton `server/` + `client/`, Multi-Container Docker Compose, Nginx & Health Probes)**.
  > First execute Steps 1–3 only: inspect the repo, verify image pullability (`mysql:8.4`, `redis:8-alpine`, `chrislusf/seaweedfs`, `axllent/mailpit`, `nginx:stable-alpine`, `node:26-alpine`), analyse edge cases (zero host Node/make, `migrate` & `s3-init` startup gates, `client_max_body_size 12m`, `/health/live` & `/health/ready` 2s timeouts, worker internal `:3001` probe, S3/CloudFront-ready `client/`), and present a detailed Implementation Plan including exact npm packages to install. **STOP at Step 4 for my explicit approval before creating any files, running `npm install`, or running `docker compose`.**
- **Manual Testing Stop Gate**: User verifies `docker compose up -d --build`, opens `http://localhost:8080`, checks `curl -i http://localhost:8080/health/ready`, runs `docker compose stop api-1` and confirms `/health/ready` still returns `200` via `api-2`.
- **Approval Method**: User replies `"Approved — proceed with M1.1"` at Step 4, and `"M1.1 accepted — start M1.2"` at Step 10.
- **Context Handoff**: Start fresh conversation for `M1.2`; agent reads `docs/PROJECT_STATE.md` and `docs/PROJECT_PROGRESS.md`.

---

### `M1.2` — Knex Schema Migrations (All 15 Tables) & Domain Foundation (`server/src/domain/`)
- **Antigravity Mode**: `Normal`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (escalate to `Heavy` if MySQL 8.4 virtual column `active_flag` or FK index constraints fail).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (escalate to `Opus` for MySQL 8.4 DDL/charset/`ascii_general_ci` FK compatibility errors).
- **Rationale**: All 15 tables and 200k covering indexes must match `docs/ARCHITECTURE.md` exactly so later milestones need zero schema churn.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md` (Section 3 MySQL 8.4 LTS Database Schema, ERD & 200k+ Indexes), and `docs/DECISIONS.md` (ADR-002, ADR-014).
  > Follow the 10-step workflow for **M1.2 (Knex 15-Table Migrations & `server/src/domain/` Foundation)**.
  > Execute Steps 1–3 first: inspect `M1.1` files, design Knex migrations for all 15 tables + 200k composite indexes + `server/src/domain/` UUIDv7 & minor-unit money helpers + Vitest unit tests, and present the detailed Implementation Plan (including any new npm packages). **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User checks `docker compose logs migrate` exited `0` and verifies all 15 tables exist in MySQL (`SHOW TABLES`).
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md` with confirmed schema version; start `M2.1` in a fresh `Normal` session.

---

### `M2.1` — JWT Auth, Tenant Middleware, Org Settings & Users CRUD
- **Antigravity Mode**: `Normal` + `Browser` (for Step 7)
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (upgrade to `Heavy` if JWT/tenant middleware or React auth routing hits cross-origin/401 refresh issues).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (upgrade to `Opus` for security middleware edge cases).
- **Rationale**: Standard auth, RBAC, and Org settings CRUD with clear schemas; fast tier handles implementation efficiently with `Browser` verification at Step 7.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md` (ADR-013, ADR-015), and `.agents/skills/multi-tenant-security-review/SKILL.md`.
  > Follow the 10-step workflow for **M2.1 (JWT Auth, Tenant Middleware, Org Settings & Users CRUD)**.
  > Execute Steps 1–3: inspect existing `server/` & `client/` files, plan `/api/v1/auth/*`, `/api/v1/organisation`, `/api/v1/users`, tenant-derived `organisationId` middleware (`404` cross-org), React Login + Admin Org/Users UI, any new npm packages, and real MySQL integration tests. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User signs in via `http://localhost:8080`, updates Org timezone/currency/SLA days, and creates a Handler user.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Record auth helper/test fixtures in `PROJECT_STATE.md`; start `M2.2` in `Normal` + `Browser`.

---

### `M2.2` — Policies CRUD, Handler Write-Only DOB Redaction & Audit Foundation
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (upgrade to `Heavy` if server-side DTO redaction or DOB preservation on partial `PATCH` hits edge cases).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (switch to `Opus` if any DTO/UI/audit leak of Handler DOB is detected).
- **Rationale**: Enforces `Req 2` & `E1` strictly at both API serialization and UI layers, plus `404` cross-org isolation.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/DECISIONS.md` (`E1`, ADR-013), and `.agents/skills/multi-tenant-security-review/SKILL.md`.
  > Follow the 10-step workflow for **M2.2 (Policies CRUD, Handler Write-Only DOB Redaction & Audit Foundation)**.
  > Execute Steps 1–3: plan `/api/v1/policies`, role-aware DTO projection (`policyholderDob: null`, `policyholderDobMasked: "••••-••-••"` for `HANDLER`), DOB preservation on partial `PATCH`, `POLICY_CREATED` / `POLICY_DOB_UPDATED` `audit_logs` (`entity_type = 'POLICY'`), React Policies UI, and RBAC/cross-org `404` integration + Browser tests. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User creates a policy as Handler, confirms DOB is masked immediately on reload/network tab, then signs in as Adjuster/Admin to confirm real `YYYY-MM-DD` DOB is visible.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M3.1` in fresh `Normal` conversation.

---

### `M3.1` — Multipart PDF Upload (`<=10MB`) to SeaweedFS S3 & `Reported` Claim Creation
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (switch to `Heavy` if `multer`/Nginx 12MB limits or S3 streaming headers misbehave).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (switch to `Opus` on S3 stream/magic-byte validation issues).
- **Rationale**: Focused S3 + `multer` + BullMQ job enqueue feature; `Flash`/`Sonnet` builds fast while preserving real SeaweedFS S3 integration verification.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md`, and `docs/DECISIONS.md` (ADR-005, `E8`).
  > Follow the 10-step workflow for **M3.1 (Multipart PDF Upload to SeaweedFS S3 & `Reported` Claim Creation)**.
  > Execute Steps 1–3: plan `POST /api/v1/claims` (`<=10MB`, MIME + `%PDF-` magic-byte check, `REPORTED`, `received_at`, temporary deadline placeholder, BullMQ enqueue), `GET /api/v1/claims/:id/document` S3 proxy, initial Claims list/detail UI, and real S3 integration tests using `samples/sample-1.pdf`. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User uploads `samples/sample-1.pdf` in browser, verifies claim appears in `Reported`, and opens/downloads PDF via `/document`.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M3.2` with `Boost` / `Heavy` due to `pdfjs-dist` parsing complexity.

---

### `M3.2` — Local `pdfjs-dist` Extraction Worker, Confidence Scoring & Claim Review UI
- **Antigravity Mode**: `Normal` + `Browser` (escalate to `Boost` only if `pdfjs-dist` layout parsing hits a tricky edge case)
- **Gemini Tier**: Primary `Gemini Pro / Neon (High)` | Fallback `Gemini Flash` (stay `Heavy` for `pdfjs-dist` coordinate sorting `(page, -y, x)`, `/WinAnsiEncoding`, `FlateDecode`, keyword loss inference, and `E8` confidence formula; `Flash` only for React form styling).
- **Claude Tier**: Primary `Claude Opus (High)` | Fallback `Claude Sonnet` (use `Opus` for parser edge cases across `sample-1/2/3.pdf` and synthetic `FlateDecode`/`TJ` PDFs; `Sonnet` for UI review page).
- **Rationale**: PDF extraction across arbitrary text-based PDFs is algorithmically nuanced (`Req 4`, `E8`). High-reasoning model prevents brittle regex hacks.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/DECISIONS.md` (ADR-007, `E2`, `E8`), `docs/TEST_STRATEGY.md` (Section 2.1), and inspect `samples/sample-1.pdf`, `samples/sample-2.pdf`, `samples/sample-3.pdf`.
  > Follow the 10-step workflow for **M3.2 (Local `pdfjs-dist` Extraction Worker, Confidence Scoring & Claim Review UI)**.
  > Execute Steps 1–3: plan `server/src/worker/` `pdf-extraction` with `pdfjs-dist`, deterministic extraction + `[0..1]` confidence scores + scanned-PDF `NO_EMBEDDED_TEXT` fallback, `PATCH /api/v1/claims/:id` (edit values & link `policyId`), Claim Review UI, and Vitest fixtures (`sample-1/2/3.pdf` + synthetics). **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User uploads `samples/sample-2.pdf` and `samples/sample-3.pdf`, verifies `Theft` inference (`1,320.00`) and `Accidental damage` (`£785.40`) + confidence scores, edits a value, and links a policy.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M4.1` in `Normal` + `Browser`.

---

### `M4.1` — Dynamic Approval Rules CRUD, Reordering & Ordered Rule Evaluator
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (upgrade to `Heavy` if `days_from_incident_to_receipt` null handling or `AND`/`OR` evaluation edge cases fail).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (switch to `Opus` if rule ordering/reordering transaction or condition validation fails).
- **Rationale**: `Req 6` & `E5` rule engine drives all downstream claim routing; exhaustive unit matrix prevents workflow bugs in `M4.2`.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/DECISIONS.md` (`E5`), and `docs/TEST_STRATEGY.md` (Section 2.3).
  > Follow the 10-step workflow for **M4.1 (Dynamic Approval Rules CRUD, Reordering & Ordered Rule Evaluator)**.
  > Execute Steps 1–3: plan `server/src/domain/` rule evaluator, `/api/v1/approval-rules` CRUD + `/reorder` (`ADMIN` only + `audit_logs`), React Rules Builder UI, and exhaustive Vitest condition matrix. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User signs in as Admin, creates 2 rules (`AUTO_DENY` and `REQUIRE_APPROVAL`), reorders them, toggles active flag, and verifies persistence.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M4.2` in `Teamwork` (or `Orchestrator`).

---

### `M4.2` — 7-State Workflow Transitions, Approver ≠ Acknowledger & Reassignment
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Pro / Neon (High)` | Fallback `Gemini Flash` (stay `Heavy` for state machine, `settlementAmount` approval invalidation, `assessment_cycle` re-evaluation, Adjuster visibility SQL, and `approver !== acknowledger`).
- **Claude Tier**: Primary `Claude Opus (High)` | Fallback `Claude Sonnet` (use `Opus` for workflow state/RBAC invariants and `claim_decider_history`; `Sonnet` for React detail panels).
- **Rationale**: Most complex business-logic feature (`Req 5`, `E2`–`E5`, `E7`). Running in a fresh `Normal` session with Heavy tier keeps context tight and avoids multi-agent token overhead.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md` (Sections 4 & 5), `docs/DECISIONS.md` (`E2`, `E3`, `E4`, `E5`, `E7`), and `.agents/skills/claims-workflow-testing/SKILL.md`.
  > Follow the 10-step workflow for **M4.2 (7-State Workflow Transitions, Approver ≠ Acknowledger & Reassignment)**.
  > Execute Steps 1–3: plan `/acknowledge`, `/settlement`, `/approve`, `/deny`, `/request-info`, `/respond-info`, `/reassign`, Adjuster claim visibility SQL, `claim_decider_history`, React Claim Detail workflow actions, and full RBAC/lifecycle tests. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User runs Handler acknowledge -> Adjuster 1 sets settlement & approves -> Adjuster/Admin edits settlement (confirming approval resets) -> requests info -> Handler responds -> fresh approval -> `Approved`. Also tests Admin self-approval blocked (`403`).
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M4.3` in `Orchestrator`.

---

### `M4.3` — Business-Day Deadlines, 1-Min Overdue Worker & All 3 Email Triggers
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (upgrade to `Heavy` if DST boundary tests or atomic `overdue_notified_at` worker locking fail).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (upgrade to `Opus` if DST boundary tests or BullMQ repeatable scan locking fail).
- **Rationale**: Coordinates `server/src/domain/` timezone/DST math, BullMQ repeatable cron, atomic MySQL overdue claim locking, and Mailpit REST verification.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/DECISIONS.md` (ADR-006, ADR-008, `E6`), and `docs/TEST_STRATEGY.md` (Sections 2.2 & 3).
  > Follow the 10-step workflow for **M4.3 (Business-Day Deadlines, 1-Min Overdue Worker & Email Triggers)**.
  > Execute Steps 1–3: plan `server/src/domain/` business-day/DST deadline calculator, BullMQ `email-notification` + `overdue-deadline-scan` (`* * * * *`), overdue UI badges, DST unit tests, and real Mailpit `/api/v1/messages` integration tests for all 3 triggers. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User inspects Mailpit UI at `http://localhost:8025` for approval, denial/info-request, and overdue Admin emails, and verifies overdue badge in the Claim List UI.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M5.1` in `Normal` + `Browser`.

---

### `M5.1` — Payments Ledger (`SELECT ... FOR UPDATE`), `0`-Payable Settle & Claim List Completeness
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Pro / Neon (High)` | Fallback `Gemini Flash` (stay `Heavy` for `SELECT ... FOR UPDATE` transaction locking, minor-unit math, and 200k-safe Claim List filter/sort queries).
- **Claude Tier**: Primary `Claude Opus (High)` | Fallback `Claude Sonnet` (use `Opus` for 5-way payment race concurrency verification; `Sonnet` for React Payments UI).
- **Rationale**: Financial integrity (`Req 7`, `E3`, `E10`) requires zero floating-point drift and airtight MySQL row-level locking under concurrent payments.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/DECISIONS.md` (`E3`, `E10`), and `docs/TEST_STRATEGY.md` (Sections 2.4 & 5).
  > Follow the 10-step workflow for **M5.1 (Payments Ledger, `0`-Payable Settle & Complete Claim List Filters)**.
  > Execute Steps 1–3: plan `POST /api/v1/claims/:id/payments` (`SELECT ... FOR UPDATE`), `POST /api/v1/claims/:id/settle` (`amountPayable === 0`), full `GET /api/v1/claims` filters/sort/pagination, React Payments & Filter UI, and concurrent payment race / `409` tests. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User records partial payment (`Partly paid`), final payment (`Settled`), tests a `0`-payable claim settle, and exercises all Claim List filters/sorts in browser.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M5.2` in `Orchestrator` + `Browser`.

---

### `M5.2` — Socket.IO Redis Adapter Live Updates, Presence & `409` Optimistic Locking
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Pro / Neon (High)` | Fallback `Gemini Flash` (do NOT downgrade to `Flash`; cross-instance Redis Adapter, Nginx `ip_hash`, role-scoped room privacy, and `409` UX require `Heavy`).
- **Claude Tier**: Primary `Claude Opus (High)` | Fallback `Claude Sonnet` (stay `Opus` for multi-API Socket.IO fanout, disconnect presence cleanup, and DOB room privacy).
- **Rationale**: Highest distributed-state complexity (`Req 10`, ADR-009, `E9`) spanning `api-1`, `api-2`, Nginx `ip_hash`, Redis pub/sub, Redis presence hashes, and multi-tab React state.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md` (WebSocket Events), `docs/DECISIONS.md` (ADR-009, `E9`), and `docs/TEST_STRATEGY.md` (Section 5).
  > Follow the 10-step workflow for **M5.2 (Socket.IO Redis Adapter Live Updates, Presence & `409` Optimistic Locking)**.
  > Execute Steps 1–3: plan Socket.IO Redis Adapter + JWT handshake + role-scoped rooms (`org:staff`, `org:all_adjusters`, `user:{id}`, `claim:{id}`), socket-keyed `presence:claim:{id}` immediate `HDEL` on `disconnect`, `expectedVersion` `409` enforcement, React live sync/presence/`409` banner, and `api-1` <-> `api-2` WS fanout + `409` race tests. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User opens two browser windows on the same claim, confirms viewer presence badges update immediately when a tab closes, sees live status updates without reload, and triggers a `409` edit conflict banner cleanly.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M6.1` in `Normal` + `Browser`.

---

### `M6.1` — API Keys, `/public/v1/*`, Cursor Pagination, Redis `429` Rate Limit & OpenAPI 3.1
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (upgrade to `Heavy` if Lua Redis sliding-window rate limiter, `(updatedAt, id)` keyset cursor pagination, or `zod-to-openapi` wiring hits issues).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (upgrade to `Opus` if cursor pagination tie-breaking or OpenAPI 3.1 schema generation diverges).
- **Rationale**: Ensures `/openapi.json` stays 100% synchronized with Zod validators (`ADR-010`) and sliding-window `429` throttling works atomically across `api-1` and `api-2`.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/DECISIONS.md` (ADR-010, `E11`), and `docs/TEST_STRATEGY.md` (Section 3.6).
  > Follow the 10-step workflow for **M6.1 (API Keys, Public API `/public/v1/*`, Redis `429` Rate Limit & OpenAPI 3.1)**.
  > Execute Steps 1–3: plan `/api/v1/api-keys` (SHA-256 hash, raw key shown once), `/public/v1/*` endpoints (`READ_ONLY`/`READ_WRITE`, opaque cursor, `externalReference` `409`, `actor_api_key_id` audit), Redis Lua 120 req/min limiter, `/openapi.json` + `/docs`, Admin API Keys UI, and integration + `429` tests. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User creates a `READ_WRITE` API key in Admin UI, opens `http://localhost:8080/docs`, and tests `GET /public/v1/claims` and `POST /public/v1/claims` via `curl` or `/docs`.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M6.2` in `Swarm` (or `Teamwork`) + `Browser`.

---

### `M6.2` — SSRF-Safe HMAC Webhooks, BullMQ Retries & Admin Audit History UI
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (upgrade to `Heavy` if SSRF IP/DNS-rebinding validation or BullMQ backoff state hits edge cases).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (switch to `Opus` for SSRF DNS-rebinding or BullMQ backoff state bugs).
- **Rationale**: Combines webhook CRUD + SSRF defense (`E12`) + BullMQ retry worker + Audit UI (`Req 15`) cleanly in a single `Normal` session (or batched with `M6.1`).
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/DECISIONS.md` (`E12`), `.agents/skills/multi-tenant-security-review/SKILL.md`, and `docs/TEST_STRATEGY.md` (Section 3.5 & 3.7).
  > Follow the 10-step workflow for **M6.2 (SSRF-Safe HMAC Webhooks, BullMQ Retries & Audit History UI)**.
  > Execute Steps 1–3: plan `/api/v1/webhooks` (SSRF check + `WEBHOOK_ALLOW_PRIVATE_NETWORKS` flag), BullMQ `webhook-delivery` (HMAC-SHA256, 5 retries, `webhook_deliveries`), `/api/v1/audit-logs`, React Webhooks & Audit History UIs, and real local HTTP receiver + SSRF tests. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User registers a webhook (or local test receiver), triggers status/approval/payment events, verifies HMAC signature & payload, and inspects Audit History UI (including API key attribution & DOB change visibility).
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M7.1` in `Normal`.

---

### `M7.1` — Standard Seed & 200,000-Claim Bulk Seed CLIs
- **Antigravity Mode**: `Normal`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (upgrade to `Heavy` if 200k batched MySQL `INSERT`s need throughput tuning to stay well under `< 10 min`).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (upgrade to `Opus` if 200k seed hits MySQL lock/memory/timeout limits).
- **Rationale**: Meets `Tech 6–7` (`< 10 min` mandatory 200k seed) and populates realistic multi-state/multi-org data for `M7.2` & `M7.3`.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/DECISIONS.md` (ADR-012), `docs/QA_RUNBOOK.md` (Sections 3 & 4), and `.agents/skills/performance-testing/SKILL.md`.
  > Follow the 10-step workflow for **M7.1 (Standard Seed & 200,000-Claim Bulk Seed CLIs)**.
  > Execute Steps 1–3: plan `server/src/cli/seed.ts` (idempotent 2 orgs, all roles, policies, rules, 7-state claims with `sample-1/2/3.pdf`) and `seed-large.ts` (shared S3 fixtures + batched 2,000-row `INSERT`s for 200k Org-1 claims `< 10 min`). **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User runs `docker compose exec -T api-1 node dist/cli/seed.js` and `time docker compose exec -T api-1 node dist/cli/seed-large.js`, confirming `< 10 min` completion and 200k rows in Org 1.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M7.2` in `Orchestrator` + `Browser`.

---

### `M7.2` — Admin Reports (Date-Range Cohorts) & Async 200k S3 CSV Export
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Pro / Neon (High)` | Fallback `Gemini Flash` (do NOT downgrade; 200k SQL `EXPLAIN` index tuning, org-timezone cohort math, and streaming S3 `@aws-sdk/lib-storage` CSV export require `Heavy`).
- **Claude Tier**: Primary `Claude Opus (High)` | Fallback `Claude Sonnet` (stay `Opus` for 200k report query performance, SLA denominator accuracy, and bounded-memory streaming export).
- **Rationale**: `Req 14` + `ADR-011` must execute accurately and fast against 200,000 rows without OOM or HTTP timeouts.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md` (Reports & CSV Export), `docs/DECISIONS.md` (ADR-011), and `.agents/skills/performance-testing/SKILL.md`.
  > Follow the 10-step workflow for **M7.2 (Admin Reports & Async 200k S3 CSV Export)**.
  > Execute Steps 1–3: plan `GET /api/v1/reports/summary`, `POST /api/v1/claims/exports`, BullMQ `csv-export` keyset S3 streaming + `export:ready` WS push, `/exports/:id/download` (DOB stripped for Handler, Adjuster scoped), React Reports & Export UI, and 200k `EXPLAIN` + `p95` + export timing benchmarks. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User opens Admin Reports on the 200k dataset, filters by date range, triggers a 200k CSV export, receives `export:ready`, downloads the CSV, and verifies Handler CSV has no DOB.
- **Approval Method**: Explicit user approval at Step 4 and Step 10.
- **Context Handoff**: Update `PROJECT_STATE.md`; start `M7.3` in `Teamwork` + `Browser`.

---

### `M7.3` — Clean Ubuntu 24.04 Fresh-Clone Verification, Full QA Sweep & Final `README.md`
- **Antigravity Mode**: `Normal` + `Browser`
- **Gemini Tier**: Primary `Gemini Flash` | Fallback `Gemini Pro / Neon (High)` (upgrade to `Heavy` only if a cross-requirement audit or clean-clone failure needs deep diagnosis).
- **Claude Tier**: Primary `Claude Sonnet` | Fallback `Claude Opus (High)` (upgrade to `Opus` for any final security/audit blocker).
- **Rationale**: Final acceptance gate verifying every mandatory requirement (`Req 1`–`Req 16`), submission rule, and clean Ubuntu 24.04 Docker-only execution from a fresh `git clone`.
- **Exact Prompt**:
  > Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/REQUIREMENTS_TRACEABILITY.md`, `docs/QA_RUNBOOK.md`, and all 4 skills under `.agents/skills/`.
  > Follow the 10-step workflow for **M7.3 (Clean Ubuntu 24.04 Fresh-Clone Verification, Full QA Sweep & Final `README.md`)**.
  > Execute Steps 1–3: audit any gaps against `Req 1`–`Req 16` + README submission gates, draft `README.md` (Setup, Seed, 200k Seed, Demo Logins, API Key creation, OpenAPI URLs, Test command, Notes incl. SeaweedFS S3 & S3/CloudFront static frontend deployment), and plan full clean-clone + `docker compose --profile test run --rm test-runner` + QA runbook verification. **STOP at Step 4 for approval.**
- **Manual Testing Stop Gate**: User performs a fresh-clone dry run following `README.md` verbatim (`docker compose up -d --build`, `seed.js`, `seed-large.js`, `test-runner`), verifies demo logins, OpenAPI `/docs`, Mailpit, and `api-1` failover, and confirms `git status` / GitHub submission readiness.
- **Approval Method**: Final explicit user sign-off confirming project submission readiness.
- **Context Handoff**: Mark `M7.3` complete in `PROJECT_STATE.md` & `PROJECT_PROGRESS.md`. Only if user explicitly requests optional backlog items (`DEF-1`–`DEF-5`), start a new post-M7 conversation.

---

## 4. Exact Next Action Now That M0 Is Approved (Start `M1.1`)

M0 is approved. Open a **fresh `Normal` chat** (NOT `/teamwork`, to conserve tokens and quota) with **`Claude Sonnet`** or **`Gemini Flash`** and paste **Option A** (single feature) or **Option B** (recommended 10–15 hour batch of `M1.1 + M1.2`):

### Option A — Single Feature (`M1.1` only)

```text
M0 is approved. Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, and `.agents/skills/deployment-verification/SKILL.md`.

Execute Steps 1–3 ONLY of the 10-step engineering workflow for **M1.1 (Two-Project Skeleton `server/` + `client/`, Multi-Container Docker Compose, Nginx & Health Probes)**:
1. Inspect `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, and the current repository state.
2. Analyse all M1.1 requirements and edge cases (two standalone projects `server/` with Node 26 LTS + Express 5 and `client/` with React 19 + Vite; `compose.yaml` with `mysql:8.4`, `redis:8-alpine`, `s3` SeaweedFS, one-shot `s3-init` via `server` image, `mailpit`, one-shot `migrate`, `api-1`, `api-2`, `worker`, `nginx:stable-alpine` on `:8080`; multi-stage Nginx serving built `client/dist/` SPA + `least_conn` API proxy + `ip_hash` `/socket.io/` proxy + `client_max_body_size 12m`; `/health/live` & `/health/ready` with 2s MySQL/Redis/S3 probes; S3/CloudFront-ready `client/` with optional `config.json` and `CORS_ALLOWED_ORIGINS`; zero host Node/make required on clean Ubuntu 24.04).
3. Present a detailed Implementation Plan listing every file to create, exact Compose/Nginx/healthcheck configs, every npm package to install (with purpose, alternatives, size/maintenance), and the automated `docker compose pull` + Nginx failover verification checks you will run.

STOP at Step 4 and wait for my explicit approval before creating any application files, running `npm install`, or starting Docker containers.
```

### Option B — 10–15 Hour Time-Saver Batch (`M1.1 + M1.2` together)

```text
M0 is approved. Read `AGENTS.md`, `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, and `.agents/skills/deployment-verification/SKILL.md`.

Execute Steps 1–3 ONLY of the 10-step engineering workflow for **M1.1 + M1.2 (Two-Project Skeleton `server/` + `client/`, Multi-Container Docker Compose, Nginx, Health Probes, 15-Table Knex Migrations & `server/src/domain/` Foundation)**:
1. Inspect `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, and the current repository state.
2. Analyse all M1.1 & M1.2 requirements and edge cases (standalone `server/` Node 26 LTS + Express 5 and `client/` React 19 + Vite; `compose.yaml` with `mysql:8.4`, `redis:8-alpine`, `s3` SeaweedFS, one-shot `s3-init`, `mailpit`, one-shot `migrate`, `api-1`, `api-2`, `worker`, `nginx:stable-alpine` on `:8080`; `/health/live` & `/health/ready`; S3/CloudFront-ready `client/`; all 15 InnoDB tables + 200k composite indexes + `claim_approvals.active_flag` virtual column; `server/src/domain/` UUIDv7 & minor-unit money helpers + Vitest unit tests; zero host Node/make on clean Ubuntu 24.04).
3. Present a detailed Implementation Plan listing every file to create, exact Compose/Nginx/migration specs, every npm package to install (with purpose, alternatives, size/maintenance), and the automated `docker compose pull` + Nginx failover + `SHOW TABLES` + Vitest verification checks you will run.

STOP at Step 4 and wait for my explicit approval before creating any application files, running `npm install`, or starting Docker containers.
```
