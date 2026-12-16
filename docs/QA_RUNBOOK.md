# Heron Claims — Operational QA Runbook

> **Execution Constraint**: Every command in this runbook uses **ONLY** `docker` and `docker compose` (Docker Engine 27 + Compose v2) plus standard HTTP tools (`curl`). **Zero host Node.js, `npm`, or `make` is required**, matching clean Ubuntu 24.04 x86_64 evaluation conditions.
> **Note**: Operational commands below apply once the corresponding milestones (`M1`–`M7`) are implemented.

---

## 1. Fresh-Clone Setup & Stack Startup

```bash
# 1. Clone and enter repository
git clone <repository-url>
cd heron-claims

# 2. (Optional) Inspect or copy .env if required by compose defaults
# Default .env values work out-of-the-box for local Docker Compose QA.
cp -n .env.example .env 2>/dev/null || true

# 3. Build and start all services in detached mode and wait until healthy
docker compose up -d --build --wait
```

Verify all services are healthy and one-shot init containers (`migrate`, `s3-init`) exited `0`:
```bash
docker compose ps -a
```
Expected state:
- `mysql`, `redis`, `s3`, `mailpit`, `api-1`, `api-2`, `worker`, `nginx`: `Up (healthy)` / `running`
- `migrate`, `s3-init`: `Exited (0)`

---

## 2. Health Probes (`/health/live` & `/health/ready`)

```bash
# Liveness probe (via Nginx on :8080)
curl -i http://localhost:8080/health/live

# Readiness probe (verifies MySQL SELECT 1, Redis PING, S3 HeadBucket)
curl -i http://localhost:8080/health/ready
```
Expected `200 OK` JSON:
- `/health/live`: `{"status":"ok","instanceId":"api-1"}` (or `"api-2"`)
- `/health/ready`: `{"status":"ready","checks":{"mysql":"ok","redis":"ok","s3":"ok"}}`

Check internal worker health inside Docker network:
```bash
docker compose exec -T worker wget -qO- http://localhost:3001/health/ready
```

---

## 3. Standard Seed & Timed 200,000-Claim Large Seed

### 3.1 Standard Seed (`seed:standard`)
Idempotently seeds 2 organisations (`Heron Home UK`, `Merlin Property Insurance`), `>= 1` user per role (`HANDLER`, `ADJUSTER`, `ADMIN`) per org, policies (`HH-`, `CT-`, `LL-`), approval rules, and claims across all 7 states (`REPORTED` through `SETTLED`) backed by `samples/sample-{1,2,3}.pdf` in S3:

```bash
docker compose exec -T api-1 node dist/cli/seed.js
```

Run a second time to verify idempotency (should exit `0` with no duplicate errors):
```bash
docker compose exec -T api-1 node dist/cli/seed.js
```

### 3.2 Large-Data 200k Seed (`seed:large`) — Must Finish `< 10 Minutes`
Uploads/reuses 3 shared sample PDFs in S3 (`seed/shared/sample-{1,2,3}.pdf`) and bulk-inserts **200,000 claims** into Organisation 1 (`Heron Home UK`):

```bash
time docker compose exec -T api-1 node dist/cli/seed-large.js
```
Confirm row counts per organisation in MySQL:
```bash
docker compose exec -T mysql sh -c 'mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" -e "SELECT o.name, COUNT(c.id) AS claim_count FROM organisations o LEFT JOIN claims c ON c.organisation_id = o.id GROUP BY o.id, o.name;"'
```
Expected: `Heron Home UK` has `>= 200,000` claims; `Merlin Property Insurance` retains only its standard seeded claims.

---

## 4. Demo Logins (Both Organisations, All Roles)

Canonical seeded accounts created by `dist/cli/seed.js` (kept synchronized with `README.md`):

| Organisation | Role | Email | Password | Intended QA Focus |
|---|---|---|---|---|
| **Heron Home UK** (Org 1) | `HANDLER` | `handler@heronhome.test` | `HeronDemo123!` | Upload PDFs, verify DOB masked (`••••-••-••`), link policies, acknowledge |
| **Heron Home UK** (Org 1) | `ADJUSTER` | `adjuster@heronhome.test` | `HeronDemo123!` | View real DOB, set settlement, approve/deny/request info |
| **Heron Home UK** (Org 1) | `ADJUSTER` | `adjuster2@heronhome.test` | `HeronDemo123!` | Dual-approval (`requiredApprovals = 2`) & reassignment checks |
| **Heron Home UK** (Org 1) | `ADMIN` | `admin@heronhome.test` | `HeronDemo123!` | Rules, org settings, users, API keys, webhooks, payments, reports, audit |
| **Merlin Property Insurance** (Org 2) | `HANDLER` | `handler@merlinproperty.test` | `HeronDemo123!` | Cross-tenant `404` isolation checks vs Org 1 |
| **Merlin Property Insurance** (Org 2) | `ADJUSTER` | `adjuster@merlinproperty.test` | `HeronDemo123!` | Cross-tenant adjuster isolation checks |
| **Merlin Property Insurance** (Org 2) | `ADMIN` | `admin@merlinproperty.test` | `HeronDemo123!` | Org 2 settings, API key creation, independent SLA/reports |

Quick CLI login verification (returns JWT token):
```bash
ORG1_ADMIN_TOKEN=$(curl -s -X POST http://localhost:8080/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@heronhome.test","password":"HeronDemo123!"}' | grep -o '"token":"[^"]*"' | cut -d'"' -f4)

ORG2_ADMIN_TOKEN=$(curl -s -X POST http://localhost:8080/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@merlinproperty.test","password":"HeronDemo123!"}' | grep -o '"token":"[^"]*"' | cut -d'"' -f4)

echo "Org1 token length: ${#ORG1_ADMIN_TOKEN}, Org2 token length: ${#ORG2_ADMIN_TOKEN}"
```

---

## 5. Creating API Keys for Each Organisation (Public API QA)

Raw API keys (`hc_live_<32hex>`) are displayed **once** upon creation.

### Option A — Via Web UI
1. Open `http://localhost:8080`, sign in as `admin@heronhome.test` (Org 1), navigate to **Admin -> API Keys**, click **Create API Key**, choose `READ_WRITE` (or `READ_ONLY`), and copy the displayed `hc_live_...` secret.
2. Repeat after signing in as `admin@merlinproperty.test` (Org 2).

### Option B — Via `curl`
```bash
# Create READ_WRITE key for Organisation 1
curl -s -X POST http://localhost:8080/api/v1/api-keys \
  -H "Authorization: Bearer $ORG1_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"QA Partner Key Org 1","accessLevel":"READ_WRITE"}'

# Create READ_WRITE key for Organisation 2
curl -s -X POST http://localhost:8080/api/v1/api-keys \
  -H "Authorization: Bearer $ORG2_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"QA Partner Key Org 2","accessLevel":"READ_WRITE"}'
```

Test Public API cursor pagination & rate-limit headers (`120 req/min/key`):
```bash
curl -i "http://localhost:8080/public/v1/claims?limit=5" \
  -H "Authorization: Bearer <ORG1_RAW_API_KEY>"
```
Verify `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `nextCursor`, and `hasMore` appear in response.

---

## 6. OpenAPI Spec & Interactive Docs Verification

```bash
# Machine-readable OpenAPI 3.1 JSON
curl -s http://localhost:8080/openapi.json | head -c 500
echo ""

# Interactive API documentation UI (open in browser)
curl -I http://localhost:8080/docs
```
Open `http://localhost:8080/docs` in a browser and confirm `/public/v1/claims` (`GET`, `POST`), `/public/v1/claims/{id}` (`GET`), and `/public/v1/claims/{id}/payments` (`POST`) render cleanly with Bearer API key security scheme.

---

## 7. Nginx Round-Robin & `api-1` Stop Failover Check

Verify Nginx routes requests across both `api-1` and `api-2`:
```bash
for i in $(seq 1 10); do
  curl -sI http://localhost:8080/health/ready | grep -i "x-instance-id"
done
```
Expected: Both `api-1` and `api-2` appear in output.

Simulate `api-1` container failure mid-flight:
```bash
# Stop api-1
docker compose stop api-1

# Confirm Nginx seamlessly routes all traffic to api-2 with zero 502s
for i in $(seq 1 6); do
  curl -s -o /dev/null -w "HTTP %{http_code}\n" http://localhost:8080/health/ready
  curl -sI http://localhost:8080/health/ready | grep -i "x-instance-id"
done

# Restore api-1
docker compose start api-1
```

Test readiness degradation when MySQL goes down:
```bash
docker compose stop mysql
curl -i http://localhost:8080/health/ready   # Expect 503 Service Unavailable
curl -i http://localhost:8080/health/live    # Expect 200 OK
docker compose start mysql
```

---

## 8. Mailpit Verification (All 3 Email Triggers)

- **Web UI**: Open `http://localhost:8025`
- **REST API Check**:
```bash
curl -s http://localhost:8025/api/v1/messages | head -c 600
```
Verify the 3 mandatory notification types appear after executing their triggers:
1. **Approval Needed**: Claim acknowledged into `IN_ASSESSMENT` (or reassigned) -> email sent to eligible Adjusters/Admins (never the acknowledger).
2. **Denied or Information Requested**: Claim denied or info requested by Adjuster -> email sent to the Handler who acknowledged it.
3. **Acknowledgement Overdue**: `REPORTED` claim past `acknowledgement_deadline_at` -> 1-min worker emails all active `ADMIN` users in that org once.

---

## 9. SeaweedFS S3 Object Storage Verification

- Confirm one-shot `s3-init` exited `0` (`docker compose logs s3-init`) and `/health/ready` reports `"s3":"ok"`.
- Confirm uploaded claim PDFs exist under org/claim keys, `seed:large` shared fixtures exist at `seed/shared/sample-{1,2,3}.pdf`, and generated CSV exports appear after running `POST /api/v1/claims/exports`.
- Verify via API download proxy (internal S3 endpoints are never exposed to the browser):
```bash
curl -I "http://localhost:8080/api/v1/claims/<CLAIM_ID>/document" \
  -H "Authorization: Bearer $ORG1_ADMIN_TOKEN"
```

---

## 10. Running the Automated Test Suite & 200k Benchmark (Inside Docker)

```bash
docker compose --profile test run --rm --build test-runner
docker compose exec -T api-1 node dist/cli/benchmark-200k.js
```
Confirms Vitest unit tests (`sample-1/2/3.pdf`, deadline/DST, 5-op rule engine, minor-unit math), real integration tests, RBAC/DOB redaction checks, concurrency races, and performance checks execute inside the Docker network with zero host Node dependencies.

---

## 11. Clean Ubuntu 24.04 Troubleshooting Guide

| Symptom | Likely Cause | Resolution |
|---|---|---|
| `port is already allocated` on `8080`, `3306`, `6379`, `8333`, or `8025` | Another local service or previous stack is binding the port. | Stop the conflicting service or set `NGINX_PORT=8081` (or respective port env var) in `.env`, then re-run `docker compose up -d`. |
| `docker-compose: command not found` | Ubuntu 24.04 with Docker Engine 27 uses the `docker compose` v2 plugin (space, not hyphen). | Always use `docker compose ...` (v2). |
| `api-1` / `api-2` / `worker` fail to start on first boot | `mysql` or `s3-init` not yet healthy/completed. | Check `docker compose logs migrate s3-init mysql`. `compose.yaml` gates APIs on `service_completed_successfully`; run `docker compose up -d --wait` or re-run `docker compose up -d`. |
| `seed:large` hits container OOM or slow disk flush | Low Docker memory limit or small InnoDB buffer pool on constrained VM. | Ensure Docker has `>= 4 GB` RAM allocated; check `docker stats` and `docker compose logs api-1`. |
| Stale DB schema / leftover QA test data | Previous test runs left rows or volumes behind. | Reset completely: `docker compose down -v` followed by `docker compose up -d --build` and `seed.js`. |
| Mailpit shows 0 emails after workflow action | `worker` container stopped or Redis connection failed. | Check `docker compose ps worker` and `docker compose logs -f worker`. |
| WebSocket live updates fail through Nginx | Missing `Upgrade`/`Connection` headers or non-sticky `/socket.io/` upstream. | Verify `nginx.conf` routes `/socket.io/` to `ip_hash` upstream and `api-1`/`api-2` both connect to `redis:6379`. |
