# System Architecture & Technical Design — Heron Claims

This document defines the complete runtime architecture, Nginx load-balancing topology, 15-table MySQL 8.4 LTS database schema and 200k+ indexes, multi-tenant RBAC security model, REST/Public/WebSocket/BullMQ/Webhook/Email contracts, local `pdfjs-dist` extraction pipeline, and clean-Ubuntu Docker submission design (two standalone projects: `server/` and `client/`).

---

## 1. System & Container Topology

```
                        Browser / Partner API / curl
                                     |
                           HTTP / WS :8080
                                     v
                +-----------------------------------------+
                |  nginx (nginx:stable-alpine)            |
                |  - Serves static React SPA (client/dist)|
                |  - client_max_body_size 12m             |
                |  - /api/, /public/, /openapi.json,      |
                |    /docs, /health/* -> least_conn       |
                |  - /socket.io/ -> ip_hash (WS Upgrade)  |
                +-----------------------------------------+
                         /                     \
                        v                       v
           +--------------------+   +--------------------+
           | api-1 (Express5+IO)|   | api-2 (Express5+IO)|
           | PORT=3000          |   | PORT=3000          |
           | INSTANCE_ID=api-1  |   | INSTANCE_ID=api-2  |
           +--------------------+   +--------------------+
                |      |      \       /      |      |
                |      |       v     v       |      |
                |      |   +-------------+   |      |
                |      |   |   redis:8   |   |      |
                |      |   | - BullMQ    |   |      |
                |      |   | - IO Adapter|   |      |
                |      |   | - Presence  |   |      |
                |      |   | - RateLimit |   |      |
                |      |   +-------------+   |      |
                |      |          ^          |      |
                |      |          |          |      |
           |   +-------------+   |      |  +------------+
           |   | test-runner |   |      |
           |   | (--profile  |   |      |
           |   |  test only) |   |      |
           |   +-------------+   |      |
           |          ^          |      |
           |          |          |      |
           v          |          |      v
          +---------+ |  +-------------+ |  +------------+
          |mysql:8.4|<+--|   worker    |-+->| s3         |
          | (15 tbl)|    | (BullMQ +   |    | (SeaweedFS |
          +---------+    |  pdfjs-dist |    |  S3 API)   |
               ^         |  + 1m cron) |    +------------+
               |         +-------------+          ^
          +---------+           |           +------------+
          | migrate |           v           | s3-init    |
          | (1-shot)|    +-------------+    | (1-shot    |
          +---------+    |   mailpit   |    |  server)   |
                         | :1025/:8025 |    +------------+
                         +-------------+
```

### Container Lifecycle & Startup Dependencies
1. **Infrastructure Health**: `mysql` (`mysql:8.4`, `mysqladmin ping`), `redis` (`redis:8-alpine`, `redis-cli ping`), `s3` (SeaweedFS `chrislusf/seaweedfs` S3 gateway), and `mailpit` start first.
2. **One-Shot Gates**:
   - `migrate` (`server` image) waits for `mysql: service_healthy`, executes Knex schema migrations across all 15 tables, and exits `0`.
   - `s3-init` (`server` image running `node dist/cli/s3-init.js`) waits for `s3: service_healthy`, creates bucket `heron-claims` via `@aws-sdk/client-s3` (`HeadBucketCommand` + `CreateBucketCommand`), and exits `0`.
3. **Stateless Services**: `api-1`, `api-2`, and `worker` (all built from `server/Dockerfile`) start only after `migrate: service_completed_successfully`, `s3-init: service_completed_successfully`, `redis: service_healthy`, and `mailpit: service_started`. Each service configures its `mysql2` pool with `connectionLimit: 12` so combined connections stay safely under MySQL's default `max_connections` (`151`).
4. **Entrypoint**: `nginx` serves the static `client/` React 19 SPA compiled inside its multi-stage Dockerfile (`node:26-alpine` -> `nginx:stable-alpine`) and waits for `api-1` and `api-2` `/health/ready` checks. For AWS S3 + CloudFront static hosting, `client/dist/` also supports an optional runtime `/config.json` (`{ "apiBaseUrl": "..." }`) and Bearer JWT auth against `CORS_ALLOWED_ORIGINS` on `server/`.
5. **Test Runner (`--profile test`)**: Ephemeral `test-runner` container (`server` image) runs Vitest unit, integration, concurrency, and 200k performance suites inside the Docker network (`docker compose --profile test run --rm test-runner`) with zero host Node.js prerequisites.

---

## 2. Nginx Routing & Load Balancer Probes

### Nginx Configuration (`infra/nginx/nginx.conf`)
- **`upstream api_backend`**: `least_conn;` with `server api-1:3000 max_fails=3 fail_timeout=10s;` and `server api-2:3000 max_fails=3 fail_timeout=10s;`.
- **`upstream socket_backend`**: `ip_hash;` with `server api-1:3000 max_fails=3 fail_timeout=10s;` and `server api-2:3000 max_fails=3 fail_timeout=10s;` (guarantees Socket.IO HTTP long-polling handshake stickiness before WebSocket upgrade while still failing over if an instance stops).
- **Upload Limit**: `client_max_body_size 12m;` (allows 10 MB PDFs + multipart headers).
- **Proxy Rules**:
  - `location ~ ^/(api|public|health)/` and `location = /openapi.json` and `location ^~ /docs` -> `proxy_pass http://api_backend;` with `proxy_next_upstream error timeout http_502 http_503;`, `X-Forwarded-For`, `X-Real-IP`, `X-Forwarded-Proto`. Swagger UI / Scalar at `/docs` references relative `/openapi.json` so asset and spec requests resolve cleanly through Nginx `:8080`.
  - `location /socket.io/` -> `proxy_pass http://socket_backend;`, `proxy_http_version 1.1;`, `Upgrade $http_upgrade;`, `Connection "upgrade";`, `proxy_read_timeout 86400s;`.
  - `location /` -> `root /usr/share/nginx/html; try_files $uri $uri/ /index.html;`.
- API responses emit `X-Instance-Id: <INSTANCE_ID>` (`api-1` or `api-2`) to make load distribution directly observable during verification.

### Health Endpoints
- `GET /health/live`: Returns `200 { status: "ok", instanceId }` whenever the Express event loop is responsive.
- `GET /health/ready`: Runs `SELECT 1` on MySQL, `PING` on Redis, and `HeadBucketCommand` on S3 (SeaweedFS / AWS S3), each bounded by a 2-second timeout. Returns `200 { status: "ready", instanceId, checks: { mysql: "ok", redis: "ok", s3: "ok" } }` or `503` with failing check details.
- `worker` exposes the same `/health/live` and `/health/ready` HTTP endpoints on internal port `3001` for Docker Compose healthchecks.

---

## 3. MySQL 8.4 LTS Database Schema, ERD & 200k+ Indexes

Engine: `InnoDB`, Charset: `utf8mb4`, Collation: `utf8mb4_unicode_ci`. Primary keys & foreign keys use `CHAR(36)` UUIDv7 (`CHARACTER SET ascii COLLATE ascii_general_ci`) for compact B-trees and sequential insert locality. All timestamps are UTC `DATETIME(3)`.

### Entity-Relationship Diagram (ASCII)
```
organisations 1──N users
      │         ├──N policies 1──N claims (policy_id nullable until linked)
      │         ├──N approval_rules 1──N claims (matched_rule_id, ON DELETE SET NULL)
      │         ├──N api_keys
      │         ├──N webhooks 1──N webhook_deliveries
      │         ├──N audit_logs
      │         └──N export_jobs
      │
      └── claims 1──N claim_approver_assignments
             ├──N claim_approvals (active_flag virtual column for unique active sign-off)
             ├──N claim_decider_history (PK: claim_id, user_id)
             ├──N claim_comments
             └──N payments
```

### Complete 15-Table Schema

1. **`organisations`**:
   - `id CHAR(36) PK`, `name VARCHAR(150) NOT NULL`, `slug VARCHAR(100) NOT NULL UNIQUE`, `timezone VARCHAR(64) NOT NULL DEFAULT 'Europe/London'`, `currency CHAR(3) NOT NULL DEFAULT 'GBP'`, `acknowledgement_business_days TINYINT UNSIGNED NOT NULL DEFAULT 5`, `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`.
2. **`users`**:
   - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK -> organisations(id)`, `email VARCHAR(255) NOT NULL UNIQUE`, `password_hash VARCHAR(255) NOT NULL`, `full_name VARCHAR(150) NOT NULL`, `role ENUM('HANDLER','ADJUSTER','ADMIN') NOT NULL`, `timezone VARCHAR(64) NOT NULL DEFAULT 'Europe/London'`, `is_active BOOLEAN NOT NULL DEFAULT TRUE`, `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`.
   - Index: `idx_users_org_role_active (organisation_id, role, is_active)`.
3. **`policies`**:
   - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK -> organisations(id)`, `policy_number VARCHAR(64) NOT NULL`, `policyholder_name VARCHAR(200) NOT NULL`, `policyholder_dob DATE NOT NULL`, `cover_type ENUM('HOME','CONTENTS','LANDLORD') NOT NULL`, `excess_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00`, `created_by_user_id CHAR(36) NULL FK -> users(id)`, `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`.
   - Indexes: `UNIQUE idx_policies_org_num (organisation_id, policy_number)`, `idx_policies_org_name (organisation_id, policyholder_name)`.
4. **`approval_rules`**:
   - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK -> organisations(id)`, `name VARCHAR(150) NOT NULL`, `priority_order INT UNSIGNED NOT NULL`, `is_active BOOLEAN NOT NULL DEFAULT TRUE`, `combinator ENUM('AND','OR') NOT NULL DEFAULT 'AND'`, `conditions_json JSON NOT NULL`, `outcome_type ENUM('REQUIRE_APPROVAL','AUTO_DENY') NOT NULL`, `required_approvals TINYINT UNSIGNED NULL`, `approver_group_type ENUM('ALL_ADJUSTERS','ALL_ADMINS','NAMED_USERS') NULL`, `approver_user_ids_json JSON NULL`, `priority_level ENUM('LOW','NORMAL','HIGH','URGENT') NULL`, `deny_reason TEXT NULL`, `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`.
   - Index: `idx_rules_org_active_order (organisation_id, is_active, priority_order)`.
5. **`claims`** (Core 200k+ row table):
   - Columns: `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `claim_reference VARCHAR(32) NOT NULL`, `external_reference VARCHAR(128) NULL`, `policy_id CHAR(36) NULL FK -> policies(id)`, `status ENUM('REPORTED','IN_ASSESSMENT','INFORMATION_REQUESTED','DENIED','APPROVED','PARTLY_PAID','SETTLED') NOT NULL DEFAULT 'REPORTED'`, `priority ENUM('LOW','NORMAL','HIGH','URGENT') NULL`, `received_at DATETIME(3) NOT NULL`, `acknowledgement_deadline_at DATETIME(3) NOT NULL`, `acknowledged_at DATETIME(3) NULL`, `acknowledged_by_user_id CHAR(36) NULL FK -> users(id)`, `overdue_notified_at DATETIME(3) NULL`, `source_pdf_s3_key VARCHAR(512) NOT NULL`, `source_pdf_filename VARCHAR(255) NOT NULL`, `source_pdf_size_bytes INT UNSIGNED NOT NULL`, `extraction_status ENUM('PENDING','PROCESSING','COMPLETED','FAILED') NOT NULL DEFAULT 'PENDING'`, `extraction_error TEXT NULL`, `extracted_text MEDIUMTEXT NULL`, `extracted_fields_json JSON NULL`, `policy_number_value VARCHAR(64) NULL`, `policyholder_name_value VARCHAR(200) NULL`, `incident_date DATE NULL`, `type_of_loss ENUM('WATER_DAMAGE','FIRE','THEFT','STORM','ACCIDENTAL_DAMAGE','OTHER') NULL`, `amount_claimed DECIMAL(12,2) NULL`, `description TEXT NULL`, `matched_rule_id CHAR(36) NULL FK -> approval_rules(id) ON DELETE SET NULL`, `matched_rule_name_snapshot VARCHAR(150) NULL`, `required_approvals_count TINYINT UNSIGNED NOT NULL DEFAULT 0`, `approver_group_type ENUM('ALL_ADJUSTERS','ALL_ADMINS','NAMED_USERS') NULL`, `assessment_cycle INT UNSIGNED NOT NULL DEFAULT 0`, `settlement_amount DECIMAL(12,2) NULL`, `excess_snapshot DECIMAL(12,2) NULL`, `amount_payable DECIMAL(12,2) NULL`, `total_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00`, `approved_at DATETIME(3) NULL`, `denied_reason TEXT NULL`, `denied_by_user_id CHAR(36) NULL FK -> users(id)`, `settled_at DATETIME(3) NULL`, `version INT UNSIGNED NOT NULL DEFAULT 1`, `created_by_type ENUM('USER','API_KEY') NOT NULL`, `created_by_user_id CHAR(36) NULL FK -> users(id)`, `created_by_api_key_id CHAR(36) NULL FK -> api_keys(id)`, `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`.
   - **Tuned Composite Indexes**:
     - `UNIQUE idx_claims_org_ref (organisation_id, claim_reference)`
     - `UNIQUE idx_claims_org_extref (organisation_id, external_reference)`
     - `idx_claims_org_received_id (organisation_id, received_at DESC, id DESC)` (default list & keyset pagination)
     - `idx_claims_org_status_received (organisation_id, status, received_at DESC, id DESC)` (state filter)
     - `idx_claims_org_loss_received (organisation_id, type_of_loss, received_at DESC, id DESC)` (loss-type filter)
     - `idx_claims_org_policy_received (organisation_id, policy_id, received_at DESC)` (policy filter)
     - `idx_claims_org_updated_id (organisation_id, updated_at ASC, id ASC)` (Public API `changedSince` cursor)
     - `idx_claims_org_amount (organisation_id, amount_claimed DESC, id DESC)` (sort by amount)
     - `idx_claims_org_deadline (organisation_id, status, acknowledgement_deadline_at, overdue_notified_at)` (worker per-org 1-min overdue scan & status+overdue filter)
     - `idx_claims_org_ack_deadline (organisation_id, acknowledgement_deadline_at, id)` (sorting claims by acknowledgement deadline without a `status` filter)
     - `idx_claims_org_report_ack (organisation_id, received_at, acknowledged_at, acknowledgement_deadline_at)` (covering monthly SLA report)
     - `idx_claims_org_report_approved (organisation_id, approved_at, status, amount_payable, total_paid)` (covering monthly approved paid vs still payable report)
     - `idx_claims_org_report_settle (organisation_id, status, settled_at, received_at)` (covering average days-to-settle report)
6. **`claim_approver_assignments`**:
   - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `claim_id CHAR(36) NOT NULL FK`, `assessment_cycle INT UNSIGNED NOT NULL`, `user_id CHAR(36) NOT NULL FK`, `is_reassigned BOOLEAN NOT NULL DEFAULT FALSE`, `assigned_by_user_id CHAR(36) NULL FK`, `created_at DATETIME(3) NOT NULL`.
   - Indexes: `UNIQUE idx_caa_claim_cycle_user (claim_id, assessment_cycle, user_id)`, `idx_caa_org_user_cycle (organisation_id, user_id, assessment_cycle)`.
7. **`claim_approvals`**:
   - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `claim_id CHAR(36) NOT NULL FK`, `assessment_cycle INT UNSIGNED NOT NULL`, `approver_user_id CHAR(36) NOT NULL FK`, `settlement_amount_snapshot DECIMAL(12,2) NOT NULL`, `comment TEXT NULL`, `invalidated_at DATETIME(3) NULL`, `invalidation_reason VARCHAR(100) NULL`, `active_flag TINYINT AS (IF(invalidated_at IS NULL, 1, NULL)) VIRTUAL`, `created_at DATETIME(3) NOT NULL`.
   - Indexes: `UNIQUE idx_claim_approvals_active (claim_id, assessment_cycle, approver_user_id, active_flag)` (allows historical invalidated approvals while blocking duplicate active sign-offs in the same cycle), `idx_ca_cycle_valid (claim_id, assessment_cycle, invalidated_at, approver_user_id)`, `idx_ca_org_approver (organisation_id, approver_user_id)`.
8. **`claim_decider_history`** (Fast Adjuster "already decided" lookup at 200k scale):
   - `claim_id CHAR(36) NOT NULL FK`, `organisation_id CHAR(36) NOT NULL FK`, `user_id CHAR(36) NOT NULL FK`, `last_decision ENUM('APPROVED','DENIED','INFO_REQUESTED') NOT NULL`, `decided_at DATETIME(3) NOT NULL`, `PRIMARY KEY(claim_id, user_id)`.
   - Index: `idx_cdh_org_user_decided (organisation_id, user_id, decided_at DESC)`.
9. **`claim_comments`**:
   - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `claim_id CHAR(36) NOT NULL FK`, `author_user_id CHAR(36) NOT NULL FK`, `comment_type ENUM('INFO_REQUEST','INFO_RESPONSE','NOTE') NOT NULL`, `body TEXT NOT NULL`, `created_at DATETIME(3) NOT NULL`.
   - Index: `idx_comments_claim_created (claim_id, created_at ASC)`.
10. **`payments`**:
    - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `claim_id CHAR(36) NOT NULL FK`, `amount DECIMAL(12,2) NOT NULL`, `payment_date DATE NOT NULL`, `payment_reference VARCHAR(120) NOT NULL`, `recorded_by_type ENUM('USER','API_KEY') NOT NULL`, `recorded_by_user_id CHAR(36) NULL FK`, `recorded_by_api_key_id CHAR(36) NULL FK`, `created_at DATETIME(3) NOT NULL`.
    - Indexes: `idx_payments_org_claim_created (organisation_id, claim_id, created_at ASC)`, `idx_payments_org_date (organisation_id, payment_date)`.
11. **`api_keys`**:
    - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `name VARCHAR(120) NOT NULL`, `key_prefix VARCHAR(16) NOT NULL`, `key_hash CHAR(64) NOT NULL UNIQUE`, `access_level ENUM('READ_ONLY','READ_WRITE') NOT NULL`, `rate_limit_per_min INT UNSIGNED NOT NULL DEFAULT 120`, `last_used_at DATETIME(3) NULL`, `revoked_at DATETIME(3) NULL`, `created_by_user_id CHAR(36) NOT NULL FK`, `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`.
12. **`webhooks`**:
    - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `url VARCHAR(2048) NOT NULL`, `secret VARCHAR(128) NOT NULL`, `events_json JSON NOT NULL`, `is_active BOOLEAN NOT NULL DEFAULT TRUE`, `created_by_user_id CHAR(36) NOT NULL FK`, `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`.
13. **`webhook_deliveries`**:
    - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `webhook_id CHAR(36) NOT NULL FK`, `event_type VARCHAR(64) NOT NULL`, `payload_json JSON NOT NULL`, `attempt_count INT UNSIGNED NOT NULL DEFAULT 0`, `status ENUM('PENDING','DELIVERED','FAILED') NOT NULL DEFAULT 'PENDING'`, `last_http_status INT UNSIGNED NULL`, `last_error TEXT NULL`, `next_retry_at DATETIME(3) NULL`, `delivered_at DATETIME(3) NULL`, `created_at DATETIME(3) NOT NULL`.
    - Index: `idx_wd_webhook_created (webhook_id, created_at DESC)`.
14. **`audit_logs`**:
    - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `entity_type ENUM('CLAIM','POLICY','APPROVAL_RULE','API_KEY','PAYMENT','WEBHOOK','ORGANISATION') NOT NULL`, `entity_id CHAR(36) NOT NULL`, `action VARCHAR(64) NOT NULL`, `actor_type ENUM('USER','API_KEY','SYSTEM') NOT NULL`, `actor_user_id CHAR(36) NULL FK`, `actor_api_key_id CHAR(36) NULL FK`, `changes_json JSON NOT NULL`, `created_at DATETIME(3) NOT NULL`.
    - Indexes: `idx_audit_org_entity (organisation_id, entity_type, entity_id, created_at DESC)`, `idx_audit_org_created (organisation_id, created_at DESC)`.
15. **`export_jobs`**:
    - `id CHAR(36) PK`, `organisation_id CHAR(36) NOT NULL FK`, `requested_by_user_id CHAR(36) NOT NULL FK`, `filters_json JSON NOT NULL`, `status ENUM('QUEUED','PROCESSING','READY','FAILED') NOT NULL DEFAULT 'QUEUED'`, `row_count INT UNSIGNED NULL`, `s3_key VARCHAR(512) NULL`, `error_message TEXT NULL`, `created_at DATETIME(3) NOT NULL`, `completed_at DATETIME(3) NULL`.
    - Index: `idx_exports_org_user_created (organisation_id, requested_by_user_id, created_at DESC)`.

---

## 4. Multi-Tenant Security & Role-Permission Matrix

### Core Security Invariants
1. **Token-Derived Tenant Isolation**: `organisationId` is extracted solely from the verified JWT (`req.auth.organisationId`) or verified `api_keys.organisation_id`. Any cross-organisation `:id` lookup returns `404 Not Found` (never `403`).
2. **Adjuster Claim Visibility Predicate**: Adjusters can read, download PDFs, export, or join Socket.IO rooms **only** for claims in their organisation matching:
   ```sql
   (
     claims.status = 'IN_ASSESSMENT'
     AND claims.acknowledged_by_user_id <> :userId
     AND (
       claims.approver_group_type = 'ALL_ADJUSTERS'
       OR EXISTS (
         SELECT 1 FROM claim_approver_assignments caa
         WHERE caa.claim_id = claims.id
           AND caa.assessment_cycle = claims.assessment_cycle
           AND caa.user_id = :userId
       )
     )
   )
   OR EXISTS (
     SELECT 1 FROM claim_decider_history cdh
     WHERE cdh.claim_id = claims.id AND cdh.user_id = :userId
   )
   ```
3. **Handler Policyholder DOB Write-Only Redaction & Audit Privacy**: Enforced in Policy DTOs, Claim-Policy nested DTOs, Claim `history` sanitizer, CSV export serializer, Public API DTOs, and Socket.IO emitters. Handlers receive `policyholderDob: null` and `policyholderDobMasked: "••••-••-••"`; Adjusters and Admins receive `YYYY-MM-DD`. `POST /api/v1/policies` and `PATCH /api/v1/policies/:id` (when creating or updating DOB) write `audit_logs` rows with `entity_type = 'POLICY'` (`POLICY_CREATED` / `POLICY_DOB_UPDATED`) and `{ before: { policyholderDob }, after: { policyholderDob } }` in `changes_json`, viewable solely via Admin-only `GET /api/v1/audit-logs`; Claim `history` on `GET /api/v1/claims/:id` queries only `entity_type = 'CLAIM'` so policy DOB audit entries never leak to Handlers.

### Role-Permission Matrix

| Capability / Resource | Handler | Adjuster | Admin | Partner API (`READ_ONLY`) | Partner API (`READ_WRITE`) |
|---|---|---|---|---|---|
| Sign in / View own profile (`GET /auth/me`) | Yes | Yes | Yes | N/A | N/A |
| Policies: list / read | Yes (DOB masked) | Yes (DOB visible) | Yes (DOB visible) | No | No |
| Policies: create / update (incl. DOB) | Yes | No | Yes | No | No |
| Claims: list / view detail / download PDF | All org claims | Pending assigned + decided | All org claims | All org claims | All org claims |
| Claims: upload PDF (`REPORTED`) | Yes | No | Yes | No | Yes (`externalReference`) |
| Claims: edit fields / link policy | Yes (`REPORTED`/`INFO_REQ`) | No | Yes (`REPORTED`/`INFO_REQ`) | No | No |
| Claims: acknowledge (`REPORTED` -> assess/deny) | Yes | No | Yes | No | No |
| Claims: set settlement amount | No | Yes (if in approver group) | Yes (if in approver group) | No | No |
| Claims: approve | No | Yes (in group & ≠ acknowledger) | Yes (in group & ≠ acknowledger) | No | No |
| Claims: deny / request info | No | Yes (if in group) | Yes (if in group) | No | No |
| Claims: respond to info request | Yes | No | Yes | No | No |
| Claims: reassign approvals | No | No | Yes | No | No |
| Claims: record payment / settle `0`-payable | No | No | Yes | No | Yes (payment only) |
| Approval Rules: view / CRUD / reorder | No | No | Yes | No | No |
| Org Settings, Users, API Keys, Webhooks | No | No | Yes | No | No |
| Reports & Audit History | No | No | Yes | No | No |
| Async CSV Export (filtered claims) | Yes (no DOB) | Yes (scoped claims) | Yes | No | No |

---

## 5. REST, Public API, OpenAPI, WebSocket & Worker Contracts

### App REST Endpoints (`/api/v1/*`, JWT Bearer)
- **Auth**: `POST /api/v1/auth/login`, `GET /api/v1/auth/me`
- **Organisation & Users** (`ADMIN` writes): `GET/PATCH /api/v1/organisation`, `GET/POST /api/v1/users`, `PATCH /api/v1/users/:id`
- **Policies**: `GET /api/v1/policies?q=&coverType=&cursor=&limit=`, `POST /api/v1/policies`, `GET/PATCH /api/v1/policies/:id` (writes `entity_type = 'POLICY'` `audit_logs` with before/after `policyholderDob` in `changes_json` whenever created or updated).
- **Claims**:
  - `GET /api/v1/claims?status=&approverId=&typeOfLoss=&policyId=&receivedFrom=&receivedTo=&overdueOnly=&sortBy=&sortDir=&cursor=&limit=&page=&pageSize=`:
    - Supports keyset cursor pagination (default, recommended for deep navigation) and bounded numbered pages (`page` capped at `<= 100` to protect `p95 < 500ms` at 200k scale).
    - `approverId` matches claims in `IN_ASSESSMENT` where `acknowledged_by_user_id <> approverId` AND (explicitly assigned in `claim_approver_assignments` for the current `assessment_cycle`, OR (`approver_group_type = 'ALL_ADJUSTERS'` and target user has active role `ADJUSTER`), OR (`approver_group_type = 'ALL_ADMINS'` and target user has active role `ADMIN`)).
  - `POST /api/v1/claims` (`multipart/form-data`, field `file` PDF `<= 10 MB`) -> `201 { claim }`. Generates race-safe `claim_reference` (`CLM-YYYYMMDD-<random6>`) with `ER_DUP_ENTRY` retry (never `COUNT(*) + 1`).
  - `GET /api/v1/claims/:id` -> full detail including extracted values & `[0..1]` confidences, role-aware policy DTO, approvals, payments, comments, sanitized `history` (queried from `audit_logs` where `entity_type = 'CLAIM'` & `entity_id = :id`, never exposing policy DOB), matched rule, deadline, `isOverdue`, `version`, and active viewers.
  - `GET /api/v1/claims/:id/document` -> streams original PDF from S3 (SeaweedFS / AWS S3).
  - `PATCH /api/v1/claims/:id` (`expectedVersion`, `policyId`, `policyNumberValue`, `policyholderNameValue`, `incidentDate`, `typeOfLoss`, `amountClaimed`, `description`)
  - Workflow actions (all require `expectedVersion`): `POST .../acknowledge` (requires `policy_id IS NOT NULL` -> `422 POLICY_REQUIRED`), `POST .../settlement` (no-op if `settlementAmount` equals current stored amount; otherwise invalidates current-cycle approvals), `POST .../approve` (rejects with `422 SETTLEMENT_AMOUNT_REQUIRED` if `settlement_amount IS NULL`), `POST .../deny`, `POST .../request-info`, `POST .../respond-info` (single transaction: increments `assessment_cycle += 1`, invalidates all active prior-cycle `claim_approvals`, clears `settlement_amount = NULL`, creates fresh assignments under the new cycle, and re-evaluates rules -> `IN_ASSESSMENT` or `DENIED`), `POST .../reassign` (rejects if `approverUserIds` includes `acknowledged_by_user_id` or `eligibleNewApprovers + preservedValidApprovals < required_approvals_count`), `POST .../payments` (validates `expectedVersion` -> `409` on mismatch + locks row with `SELECT ... FOR UPDATE`), `POST .../settle` (`amountPayable === 0`).

### Core Domain Rules & Formulas (Cross-Reference: `docs/DECISIONS.md` `E1`–`E12`)
- **Acknowledgement Deadline Formula (`E6`)**:
  - Convert `received_at` (UTC) to the local date `D0 = localDate(received_at, org.timezone)`.
  - Weekend roll: if `D0` is Saturday -> `D_eff = D0 + 2 days` (Monday); if Sunday -> `D_eff = D0 + 1 day` (Monday); if Mon–Fri -> `D_eff = D0`.
  - Add `N = org.acknowledgement_business_days` (default `5`, range `1..60`) Mon–Fri business days after `D_eff` (no public-holiday table) to obtain `D_due`.
  - Deadline is `23:59:59.999` wall-clock time on `D_due` in `org.timezone`, converted to UTC and persisted in `claims.acknowledgement_deadline_at` at creation time (subsequent org setting edits affect new claims only).
  - *Worked examples*: Wed `2026-12-16` with `N=5` -> Wed `2026-12-23 23:59:59.999` local; Sat `2026-12-19` with `N=5` -> counts from Mon `2026-12-21` -> Mon `2026-12-28 23:59:59.999` local (Christmas not skipped); `23:30:00Z` in a `+01:00` zone falls on the next local calendar day, shifting `D0`.
- **Rule `days_from_incident_to_receipt` Formula (`E5`)**:
  - `days_from_incident_to_receipt = max(0, diffCalendarDays(localDate(received_at, org.timezone), incident_date))` using the actual local receipt date (no weekend shift, weekends included). If `incident_date` is `null`, numeric comparisons evaluate to `false`.
- **Default Fallback Rule (`E5`)**:
  - When zero active rules match on `acknowledge` or `respond-info`, the claim defaults to: `required_approvals_count = 1`, `approver_group_type = 'ALL_ADJUSTERS'`, `priority = 'NORMAL'`, `matched_rule_id = NULL`, `matched_rule_name_snapshot = 'Default: 1 Adjuster (Normal)'`.
- **Rules Re-Evaluation on `respond-info` (`E5`)**:
  - Executed inside one transaction: `assessment_cycle += 1`, prior-cycle `claim_approvals` invalidated (`invalidated_at = UTC_NOW()`), `settlement_amount = NULL` (prior amount remains in `audit_logs`), fresh cycle assignments created, and active rules re-evaluated from scratch (including `AUTO_DENY` -> `DENIED`).
- **Approval Rules** (`ADMIN`): `GET/POST /api/v1/approval-rules`, `PATCH/DELETE /api/v1/approval-rules/:id`, `PUT /api/v1/approval-rules/reorder` (`ruleIds[]`).
- **API Keys & Webhooks** (`ADMIN`): `GET/POST /api/v1/api-keys` (raw key shown **once**), `POST /api/v1/api-keys/:id/revoke`; `GET/POST /api/v1/webhooks` (SSRF-validated, signing secret shown **once**), `PATCH/DELETE /api/v1/webhooks/:id`.
- **Reports, Exports & Audit**:
  - `GET /api/v1/reports/summary?from=&to=` (`ADMIN`):
    - **Timezone & Month Bucketing (No MySQL Named-Zone `CONVERT_TZ`)**: Official `mysql:8.4` Docker images ship with empty `mysql.time_zone_name` tables, causing `CONVERT_TZ(..., '+00:00', 'Europe/London')` to return `NULL`. Therefore, Node (`Intl` / `luxon`) computes the exact UTC range `[fromStartUtc, toEndUtc]` and per-month UTC boundaries `[monthStartUtc, monthEndUtc]` for `org.timezone`, and queries MySQL strictly with UTC bounds/explicit UTC interval buckets (never named-zone `CONVERT_TZ` in SQL).
    - `byState` & `byTypeOfLoss`: claims with `received_at` in `[fromStartUtc, toEndUtc]`.
    - `acknowledgementSlaByMonth`: received-date cohort (`received_at` in `[fromStartUtc, toEndUtc]`): denominator = claims where `acknowledged_at IS NOT NULL OR UTC_NOW() > acknowledgement_deadline_at` (overdue unacknowledged claims count as missed; not-yet-due `REPORTED` claims are excluded from denominator and returned as `pendingWithinSlaCount`); numerator = `acknowledged_at IS NOT NULL AND acknowledged_at <= acknowledgement_deadline_at`.
    - `financialsByMonth`: approved-date cohort (`approved_at` in `[fromStartUtc, toEndUtc]` for `APPROVED`/`PARTLY_PAID`/`SETTLED` claims, grouped by `approved_at` month in `org.timezone`): `totalPaid = SUM(total_paid)`, `totalStillPayable = SUM(GREATEST(0, amount_payable - total_paid))` in minor-unit exact math.
    - `averageDaysToSettle`: settled cohort (`status = 'SETTLED'` and `settled_at` in `[fromStartUtc, toEndUtc]`): `AVG(TIMESTAMPDIFF(SECOND, received_at, settled_at) / 86400.0)` rounded to 2 decimal places (`null` if 0).
  - `POST /api/v1/claims/exports` -> `202 { exportJob }`, `GET /api/v1/exports/:id`, `GET /api/v1/exports/:id/download`.
  - `GET /api/v1/audit-logs?entityType=&entityId=&from=&to=&cursor=&limit=` (`ADMIN`).

### Public Partner API (`/public/v1/*`, `Authorization: Bearer <api_key>`, `120 req/min/key`) & OpenAPI 3.1
- Generated via `zod-to-openapi` from runtime Zod schemas: `GET /openapi.json` (OpenAPI 3.1 JSON) and `GET /docs` (interactive Swagger UI / Scalar).
- `GET /public/v1/claims?status=&changedSince=&cursor=&limit=` -> `200 { data: ClaimPublicDTO[], nextCursor, hasMore }` (opaque base64url `(updatedAt, id)` cursor; `limit` 1..100, default 25).
- `GET /public/v1/claims/:id` -> `200 { data: ClaimPublicDTO }` (omits internal DOB).
- `POST /public/v1/claims` (`READ_WRITE`, `multipart/form-data`: `file` PDF `<= 10 MB`, optional `externalReference` where empty `""` is normalized to `null` or rejected via `.min(1)`) -> `201 { data: ClaimPublicDTO }` (`409` on duplicate non-null `externalReference` in org).
- `POST /public/v1/claims/:id/payments` (`READ_WRITE`, `{ amount` `> 0`, `paymentReference`, `paymentDate? }`, **no `expectedVersion`**) -> when `paymentDate` is omitted, defaults to today's local date (`YYYY-MM-DD`) in `org.timezone`; rejects future dates (`paymentDate > localToday(org.timezone)`) with `422 INVALID_PAYMENT_DATE`. Locks claim row with `SELECT ... FOR UPDATE`, enforces `totalPaid + amount <= amountPayable`, increments `claims.version = version + 1` (so open UI tabs detect changes via `409` / WebSocket), and returns `201 { data: { payment, claimStatus, totalPaid, amountPayable } }`.
- Exceeding `rate_limit_per_min` returns `429` with `Retry-After` and `X-RateLimit-Limit` / `X-RateLimit-Remaining` / `X-RateLimit-Reset`.

### WebSocket Events (Socket.IO `/socket.io`, Redis Adapter)
- **Strict Role-Scoped Rooms**:
  - `org:{orgId}:staff` (`HANDLER` & `ADMIN`; summaries never include DOB).
  - `org:{orgId}:all_adjusters` (`ADJUSTER`s; receives `IN_ASSESSMENT` events only when `approver_group_type === 'ALL_ADJUSTERS'`; client ignores if `acknowledgedByUserId === currentUser.id`).
  - `user:{userId}` (targeted `NAMED_USERS`/reassigned updates, `claim_decider_history`, and `export:ready`).
  - `claim:{claimId}` (authorized on `claim:join` via the tenant + Adjuster visibility predicate; rejects unauthorized joins).
- **Presence Cleanup on Disconnect**: Redis hash `presence:claim:{claimId}` stores `socketId -> JSON({ userId, fullName, role })` (45s TTL, 15s heartbeat). On `claim:leave` or Socket.IO `disconnect` (iterating `socket.data.joinedClaims`), the server immediately `HDEL`s `socket.id`, deduplicates remaining viewers by `userId`, and broadcasts `claim:presence_updated { claimId, viewers }` without waiting for TTL expiry.
- **Payloads**: `claim:created`, `claim:updated`, `claim:extraction_completed`, `claim:presence_updated`, `export:ready`.

### BullMQ Queues, Webhooks & Email Triggers
1. `pdf-extraction`: downloads PDF from S3 (SeaweedFS / AWS S3) -> runs `pdfjs-dist` + classifier -> updates claim -> emits `claim:extraction_completed`.
2. `email-notification`: sends via Nodemailer to Mailpit (`:1025`) for (a) `APPROVAL_REQUIRED` (eligible Adjusters/Admins excluding acknowledger), (b) `CLAIM_DENIED_OR_INFO_REQUESTED` (`acknowledged_by_user_id`), and (c) `ACKNOWLEDGEMENT_OVERDUE` (all active `ADMIN`s in org, deduplicated via `overdue_notified_at`).
3. `webhook-delivery`: delivers `claim.status_changed`, `claim.approved`, `claim.payment_recorded` signed with `X-Heron-Signature: sha256=<hex>`, 10s timeout, 5 exponential-backoff retries (`5s, 30s, 2m, 10m, 30m`), pre-dispatch DNS IP SSRF re-check, and delivery status tracking in `webhook_deliveries`.
4. `csv-export`: 2,000-row keyset stream -> multipart S3 upload -> `export_jobs.status = 'READY'` -> `export:ready`.
5. Repeatable `overdue-deadline-scan` (`* * * * *`): iterates active organisations (`SELECT id FROM organisations`) and queries per-org (`WHERE organisation_id = ? AND status = 'REPORTED' AND acknowledgement_deadline_at < ? AND overdue_notified_at IS NULL`) so MySQL uses `idx_claims_org_deadline`, stamps `overdue_notified_at` atomically, and enqueues Admin notification emails.

---

## 6. Local PDF Extraction Pipeline (`pdfjs-dist`)

Grounded in direct inspection of `samples/sample-1.pdf`, `sample-2.pdf`, and `sample-3.pdf` plus print-to-PDF variations:

1. **Ingestion**: Synchronous validation (`application/pdf` + `%PDF-` magic bytes + `<= 10 MB`), S3 upload, claim saved as `REPORTED` + `extraction_status = 'PENDING'`, BullMQ job queued.
2. **Text Decoding (`pdfjs-dist`)**: Decodes `FlateDecode` streams, `/WinAnsiEncoding` (e.g., octal `\243` -> `£`), `ToUnicode` CMaps, and `'`/`TJ`/`Tj` operators; reconstructs reading lines by sorting text items `(pageIndex, -round(y, 2), x)`.
3. **Field Normalization & Extraction**:
   - **Policy Number**: Matches `Policy number:`, `Policy no.`, `Policy no:`, `Policy #` (`[A-Z]{2,4}-\d{4,10}`, handling `HH-`, `CT-`, `LL-` and arbitrary prefixes).
   - **Policyholder Name**: Matches `Policyholder:`, `Insured:`, `Claimant:`, `Name:`.
   - **Date of Incident**: Matches `Date of incident:`, `Date of loss:`, `Incident date:` across `YYYY-MM-DD`, `DD Mon YYYY` (`26 Nov 2026`), `DD/MM/YYYY`, and `D Month YYYY`.
   - **Amount Claimed**: Matches `Amount claimed:`, `Total claimed`, `Claim amount:` with optional colon, optional currency (`£`, `$`, `€`, `GBP`), and thousand separators (`2,145.00`, `1,320.00`).
   - **Description**: Multi-line capture following `Description:`, `What happened:`, `Details:`, `Incident description:` until next field label or EOF.
   - **Type of Loss**: Explicit `Type of loss:` value mapped to enum (`WATER_DAMAGE`, `FIRE`, `THEFT`, `STORM`, `ACCIDENTAL_DAMAGE`, `OTHER`); when absent (`sample-2.pdf`), deterministic keyword/phrase scoring over the description infers the type (e.g., `"bicycle was taken from the locked shed"` -> `THEFT`).
4. **Confidence Scoring (`E8`)**: Deterministic `[0.00..1.00]` per-field score stored in `extracted_fields_json`. Scanned/image-only PDFs complete with `0.00` confidences and `NO_EMBEDDED_TEXT` warning so Handlers can key values manually.

---

## 7. README, Seeding, Clean Ubuntu & GitHub Submission Architecture

- **Zero Host Prerequisites**: All commands run via `docker compose` on clean Ubuntu 24.04 x86_64 with only Docker Engine 27 + Compose v2:
  - Start: `docker compose up -d --build`
  - Standard Seed: `docker compose exec -T api-1 node dist/cli/seed.js` (idempotent; 2 orgs, `>=1` user of every role per org, policies, rules, claims across all 7 states backed by `sample-1/2/3.pdf`)
  - 200k Bulk Seed: `docker compose exec -T api-1 node dist/cli/seed-large.js` (uploads/reuses 3 shared sample PDFs in S3 `seed/shared/sample-{1,2,3}.pdf` + 2,000-row batched `mysql2` `INSERT`s -> 200,000 Org-1 claims in `< 10 min`)
  - Automated Tests: `docker compose --profile test run --rm test-runner`
- **`README.md` Contract**: Documents setup/seed/200k commands, demo logins for all seeded users in both orgs, exact steps to create/retrieve an API key per org, OpenAPI URLs (`http://localhost:8080/openapi.json` & `/docs`), test commands, and a **Notes** section detailing prioritization, deferred optional items, SeaweedFS local S3 choice (vs unavailable MinIO / token-gated LocalStack), S3 + CloudFront static frontend deployment (`client/dist/` + `config.json` + `CORS_ALLOWED_ORIGINS`), and supported PDF extraction formats.
- **GitHub Submission**: Evaluator-accessible repository verified from a fresh `git clone` on clean Ubuntu 24.04 before submission.
