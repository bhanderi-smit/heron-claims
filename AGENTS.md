# AGENTS.md — Heron Claims Project Governance

> **M0 Approved (2026-12-16) — Post-M0 Stop-Gate Active**: M0 is explicitly approved in `docs/PROJECT_STATE.md`. Every post-M0 feature (`M1.1`–`M7.3`, or user-approved milestone pairs) MUST still follow the 10-step workflow below, including explicit Step 4 (Implementation Plan & Dependency Approval) and Step 10 (Manual Testing Approval) stop gates.

This document governs all AI agent sessions working inside `d:\Projects\heron-claims`.

---

## 1. Repository Preservation & Immutable Fixtures

1. **NEVER modify, move, rename, or delete**:
   - `docs/ASSIGNMENT.md` (the authoritative assessment brief)
   - `samples/sample-1.pdf`, `samples/sample-2.pdf`, `samples/sample-3.pdf` (canonical test PDFs)
   - Existing Git commit history (`be80ab1b2c15dcdaa4d083508afedf7b61adea6f` and subsequent approved commits)
2. **Work strictly inside `d:\Projects\heron-claims`**: Never create a second parallel workspace or copy the repository to temporary directories for implementation.
3. **Preserve scope boundaries**: Do NOT implement any of the 5 optional items in the Deferred Backlog (`docs/REQUIREMENTS_TRACEABILITY.md`) until all 16 mandatory requirements, all Technical Requirements, and clean Ubuntu 24.04 verification pass completely.

---

## 2. Mandatory 10-Step Post-M0 Per-Feature Engineering Workflow

Every independently testable feature (`M1.1` through `M7.3` in `docs/PROJECT_PROGRESS.md` and `docs/AGENT_EXECUTION_GUIDE.md`) MUST follow these exact 10 steps in order:

1. **Inspect State & Code**: Read `docs/PROJECT_STATE.md`, `docs/PROJECT_PROGRESS.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, and relevant existing files in `d:\Projects\heron-claims`.
2. **Analyse Feature & Edge Cases**: Confirm schema, API contracts, RBAC rules, optimistic locking, and edge cases (`E1`–`E12`) affected by the feature.
3. **Write Detailed Implementation Plan & Dependency Approval**: Outline exact files to create/edit, database migrations, endpoints, UI components, verification commands, and **any new npm package** (frontend or backend) outside the pre-approved baseline in `docs/DECISIONS.md`. Every proposed new package MUST include **(a) purpose, (b) alternatives considered, and (c) package size & maintenance status**.
4. **STOP — Explicit User Approval Gate (Pre-Implementation)**: Present the plan (including any new dependencies) and wait for explicit user approval before writing feature code or running `npm install` (unless the user explicitly approved executing the feature directly in that prompt). If an unexpected library need arises mid-feature, **STOP and ask the user** before installing it.
5. **Implement Approved Feature**: Write clean, strongly-typed TypeScript code adhering strictly to `docs/ARCHITECTURE.md` and `docs/DECISIONS.md`.
6. **Run Real Backend API, DB & Worker Tests**: Execute real unit, integration, and concurrency tests inside the Docker Compose stack against real MySQL 8.4, Redis 8, SeaweedFS (S3), Mailpit, and `api-1`/`api-2`/`worker` containers.
7. **Run Antigravity Browser Verification (For Frontend Changes)**: Verify every UI flow, live Socket.IO update, presence badge, DOB redaction, and conflict UX in a real browser through Nginx (`http://localhost:8080`).
8. **Fix Issues & Re-Verify**: Resolve all test, lint, build, or browser failures and re-run the affected verification suite end-to-end so evidence reflects the final code.
9. **Deliver Implementation Summary & Update State Docs**:
   - Provide a concise summary containing real command output, test evidence, and exact manual testing instructions for the user.
   - Update **both** `docs/PROJECT_STATE.md` and `docs/PROJECT_PROGRESS.md` after every completed feature.
10. **STOP — Explicit User Approval Gate (Post-Feature)**: Halt and wait for explicit user approval before starting the next feature or milestone.

---

## 3. Non-Negotiable Verification & Integrity Standards

- **Zero Mocked-Only Shortcuts**: Never substitute mocked database/S3/Redis/SMTP tests for real integration verification against MySQL 8.4, Redis 8, SeaweedFS (S3), Mailpit, and Nginx + `api-1`/`api-2`/`worker`.
- **Zero Placeholders or Stubs**: Every endpoint, rule operator, email trigger, webhook event, CSV export, and UI workflow must be genuinely implemented. Never fabricate test counts, timings, or command outputs.
- **Clean Ubuntu 24.04 Compatibility**: All setup, migration, seed, large-seed, and test commands must work inside Docker Compose (`docker compose ...`) with **zero host Node.js, npm, or `make` prerequisites**.
- **Load-Balanced Multi-API Correctness**: All state (sessions/JWT verification, Socket.IO via `@socket.io/redis-adapter`, presence, rate limiting, BullMQ jobs, file storage) must work seamlessly when traffic hits `api-1` and `api-2` concurrently behind `nginx`.

---

## 4. Core Security, Concurrency & Domain Invariants

Every change to backend, worker, shared domain logic, or frontend MUST uphold these invariants:

1. **Strict Multi-Tenant Scoping (`organisation_id`)**:
   - Derive `organisationId` exclusively from verified JWT (`req.auth.organisationId`) for App endpoints and from `api_keys.organisation_id` for Public API endpoints. Never trust `organisationId` from request body, params, or query strings.
   - Cross-organisation resource access by `:id` MUST return `404 Not Found` (never `403`, preventing cross-tenant UUID enumeration).
2. **Adjuster Claim Visibility Predicate**:
   - `ADJUSTER` users can ONLY list, view, subscribe via Socket.IO, or export claims in their organisation where:
     - `(status = 'IN_ASSESSMENT' AND acknowledged_by_user_id <> user.id AND (approver_group_type = 'ALL_ADJUSTERS' OR EXISTS (SELECT 1 FROM claim_approver_assignments caa WHERE caa.claim_id = claims.id AND caa.assessment_cycle = claims.assessment_cycle AND caa.user_id = user.id)))`
     - `OR EXISTS (SELECT 1 FROM claim_decider_history cdh WHERE cdh.claim_id = claims.id AND cdh.user_id = user.id)`.
3. **Handler Policyholder DOB Write-Only Redaction**:
   - `policyholder_dob` is write-only for `HANDLER`. Server-side DTO projection, nested claim-policy responses, claim audit history (`audit_logs`), CSV export serializers, and Socket.IO broadcasts MUST omit/mask DOB (`policyholderDob: null`, `policyholderDobMasked: "••••-••-••"`) whenever the recipient role is `HANDLER` (and omit DOB on Public Partner API DTOs).
   - Updating a policy as a Handler without supplying a new valid `policyholderDob` MUST preserve the stored DOB intact.
4. **Approver ≠ Acknowledger Invariant**:
   - `actor.id !== claim.acknowledgedByUserId` MUST be enforced strictly on claim approval—even for `ADMIN` users and even if explicitly listed in `NAMED_USERS`—returning `403 FORBIDDEN` (`APPROVER_CANNOT_BE_ACKNOWLEDGER`).
5. **Optimistic Concurrency Control (`claims.version`)**:
   - Every claim mutation (`PATCH`, `acknowledge`, `settlement`, `approve`, `deny`, `request-info`, `respond-info`, `reassign`, `payments`, `settle`) MUST validate `expectedVersion` using `UPDATE claims ... WHERE id = ? AND organisation_id = ? AND version = ?` (incrementing `version = version + 1`) and return `409 Conflict` (`VERSION_CONFLICT` + `currentClaim`) on mismatch.
6. **Minor-Unit Financial Arithmetic & Payment Locking**:
   - All financial calculations (`settlementAmount`, `excessSnapshot`, `amountPayable`, `totalPaid`, payment `amount`) MUST execute in integer minor units (e.g., pence/cents) inside `server/` (`src/domain/` & `src/api/` / `src/worker/`)—never IEEE-754 floats—and format as `DECIMAL(12,2)` at DB/JSON boundaries.
   - Payment creation (`POST /api/v1/claims/:id/payments` and `POST /public/v1/claims/:id/payments`) MUST lock the claim row with `SELECT ... FOR UPDATE` inside a MySQL transaction, enforce `amount > 0` (`422`), and enforce `totalPaid + amount <= amountPayable` (`422 PAYMENT_EXCEEDS_PAYABLE`).
7. **SSRF Protection on Webhooks**:
   - Validate webhook URLs as `http:`/`https:`, block loopback/link-local/RFC1918/private/Docker-internal IPs by default (`WEBHOOK_ALLOW_PRIVATE_NETWORKS=true` opt-in for local Docker integration tests only), and re-validate resolved DNS IPs immediately before HTTP dispatch in the worker.

---

## 5. Agent Skills & State Maintenance

Always consult and follow the domain-specific checklists in `.agents/skills/` before and during verification:
- `.agents/skills/deployment-verification/SKILL.md` — Compose stack, Nginx `least_conn` + `/socket.io/` `ip_hash`, `/health/live` & `/health/ready`, SeaweedFS S3 + `s3-init`, Mailpit, clean Ubuntu 24.04 checks.
- `.agents/skills/claims-workflow-testing/SKILL.md` — Local `pdfjs-dist` extraction (`sample-1/2/3.pdf` + variations), 7-state machine, rule engine, settlement reset, approver ≠ acknowledger, business-day deadlines, payments, emails, webhooks.
- `.agents/skills/multi-tenant-security-review/SKILL.md` — Tenant `404` boundary, Adjuster visibility predicate, Handler DOB redaction, API key SHA-256 + `429` rate limit, webhook HMAC + SSRF, audit log attribution.
- `.agents/skills/performance-testing/SKILL.md` — `seed:large` (`200,000` Org-1 claims `< 10 min`), `EXPLAIN` index usage, keyset pagination, monthly reports aggregation, and async 200k S3 CSV export.

After every feature is verified and summarized, update `docs/PROJECT_STATE.md` and `docs/PROJECT_PROGRESS.md` with exact status, commit/file references, and real verification results before requesting user sign-off.
