---
name: deployment-verification
description: Verify Heron Claims Docker Compose deployment, Nginx multi-API load balancing and failover, health probes, SeaweedFS S3 bucket initialization, Mailpit email catcher, and clean Ubuntu 24.04 fresh-clone execution without host Node or make.
---

# Deployment Verification Skill

Use this skill when validating Milestone M1 (infrastructure & Compose) or running final pre-submission clean-Ubuntu checks for Heron Claims.

## Scope & Prerequisites
- Target environment assumption: **Ubuntu 24.04 x86_64** with **only Docker Engine 27+ and Docker Compose v2** installed (zero host `node`, `npm`, or `make`).
- All commands below use `docker compose` (never host `npm` or `make`).
- Default Nginx entrypoint port: `${NGINX_PORT:-8080}` (`http://localhost:8080`).

---

## 1. Compose Service Topology & Startup Gate Checklist

Verify `compose.yaml` defines and starts all 10 required services:
1. `mysql` (`mysql:8.4`) — InnoDB, `utf8mb4`, healthy before `migrate`.
2. `redis` (`redis:8-alpine`) — healthy before `api-1`, `api-2`, `worker`.
3. `s3` (`chrislusf/seaweedfs` S3 gateway) — S3-compatible object storage.
4. `s3-init` (`server` image running `node dist/cli/s3-init.js`) — one-shot bucket initialization (`heron-claims`), exits `0` (`service_completed_successfully`) before APIs/worker start.
5. `mailpit` (`axllent/mailpit`) — SMTP catcher (`1025`) + HTTP UI/API (`8025`).
6. `migrate` (`server` image) — one-shot Knex migration runner creating all 15 MySQL tables, exits `0` (`service_completed_successfully`) before `api-1`, `api-2`, `worker` start.
7. `api-1` — Express 5 API + Socket.IO instance 1 (`PORT=3000`).
8. `api-2` — Express 5 API + Socket.IO instance 2 (`PORT=3000`).
9. `worker` — BullMQ worker (`pdf-extraction`, `email-notification`, `webhook-delivery`, `csv-export`, repeatable `overdue-deadline-scan`) + internal HTTP health probe (`:3001`).
10. `nginx` (`nginx:stable-alpine`) — multi-stage build serving `client/dist/` SPA at `/usr/share/nginx/html` and proxying backend traffic on host `:8080`.

### Execution Commands
```bash
docker compose pull
docker compose up -d --build
docker compose ps -a
docker compose logs migrate --tail=50
docker compose logs s3-init --tail=30
```

### Expected Assertions
- `docker compose pull` and `docker compose up -d --build` exit `0`.
- `migrate` and `s3-init` have state `Exited (0)`.
- `mysql`, `redis`, `s3`, `mailpit`, `api-1`, `api-2`, `worker`, and `nginx` show `Up` (and `healthy` where healthchecks are configured).
- `nginx` serves the built React SPA on `http://localhost:8080/` (`HTTP 200` HTML with `try_files $uri /index.html` fallback for client routes like `/claims`).

---

## 2. Health Probes (`/health/live` & `/health/ready`)

### Verification Commands
```bash
# Liveness (process responsiveness + instance identity)
curl -sf http://localhost:8080/health/live

# Readiness (MySQL SELECT 1, Redis PING, S3 HeadBucketCommand with 2s timeout)
curl -sf http://localhost:8080/health/ready

# Worker internal readiness probe
docker compose exec -T worker node -e "fetch('http://127.0.0.1:3001/health/ready').then(async r => { console.log(r.status, await r.text()); process.exit(r.ok ? 0 : 1); })"
```

### Expected Assertions
- `GET /health/live` returns `200` JSON: `{"status":"ok","instanceId":"..."}`.
- `GET /health/ready` returns `200` JSON: `{"status":"ready","checks":{"mysql":"ok","redis":"ok","s3":"ok"}}`.
- Dependency failure test:
  ```bash
  docker compose stop mysql
  curl -i -s http://localhost:8080/health/ready
  docker compose start mysql
  ```
  Must return `503` (not hang indefinitely or return `200`), and recover to `200` after `mysql` is restarted.

---

## 3. Nginx Configuration, Multi-API Load Balancing & Upload Limits

Inspect `infra/nginx/nginx.conf` (or mounted Nginx config) and test runtime behavior:
1. **`least_conn` API Upstream**: `/api/`, `/public/`, `/openapi.json`, `/docs`, `/health/` route to `upstream api_backend` with `least_conn`, listing `api-1:3000` and `api-2:3000`, and `proxy_next_upstream error timeout http_502 http_503;`.
2. **Sticky Socket.IO Upstream**: `/socket.io/` routes to `upstream socket_backend` with `ip_hash;`, `api-1:3000`, `api-2:3000`, plus `Upgrade` and `Connection "upgrade"` headers.
3. **PDF Upload Size Limit**: `client_max_body_size 12m;` in Nginx (allowing `10MB` PDFs + multipart form overhead to reach the API cleanly, where `multer` enforces the `<= 10MB` application limit).
4. **SPA Fallback**: `try_files $uri /index.html;` for static frontend routes.

### Runtime Checks
```bash
# Verify requests reach both api-1 and api-2
for i in $(seq 1 10); do
  curl -s http://localhost:8080/health/live
  echo ""
done

# Verify OpenAPI JSON & Docs reachable through Nginx
curl -sf http://localhost:8080/openapi.json | head -c 300
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8080/docs
```

### Expected Assertions
- Repeated `/health/live` calls report both `api-1` and `api-2` `instanceId` values (or `X-Instance-Id` response headers).
- `/openapi.json` returns valid OpenAPI 3.1 JSON (`200`); `/docs` returns `200`.

---

## 4. `api-1` Failover Verification

Verify zero-downtime API failover when one API container stops mid-run:
```bash
docker compose stop api-1
for i in $(seq 1 5); do
  curl -sf http://localhost:8080/health/ready
  echo ""
done
docker compose start api-1
```

### Expected Assertions
- Every request while `api-1` is stopped returns `200` served by `api-2` (no `502`/`504` leakage thanks to `proxy_next_upstream` and health checks).
- Once `api-1` is started again, both instances serve `/health/live`.

---

## 5. S3 Bucket, MySQL Schema & Mailpit Checks

```bash
# Confirm 15 MySQL tables exist after migrate
docker compose exec -T mysql sh -c 'mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" -e "SHOW TABLES;"'

# Confirm S3 bucket exists via API container AWS SDK / readiness
curl -sf http://localhost:8080/health/ready

# Confirm Mailpit HTTP API is reachable
curl -sf http://localhost:8025/api/v1/messages | head -c 300
```

### Expected Tables (15)
`organisations`, `users`, `policies`, `approval_rules`, `claims`, `claim_approver_assignments`, `claim_approvals`, `claim_decider_history`, `claim_comments`, `payments`, `api_keys`, `webhooks`, `webhook_deliveries`, `audit_logs`, `export_jobs`.

---

## 6. Clean Ubuntu 24.04 Fresh-Clone Test

Before submission or milestone sign-off:
1. Perform a fresh `git clone` into a clean directory (or clean Ubuntu 24.04 x86_64 VM with only Docker Engine 27 + Compose v2).
2. Run **only** the exact commands documented in `README.md` in order (`cp .env.example .env` if required, `docker compose up -d --build`, standard seed `docker compose exec -T api-1 node dist/cli/seed.js`, test runner `docker compose --profile test run --rm test-runner`).
3. Confirm no host `node_modules`, no host Node/npm invocation, and no manual DB/S3 setup steps are needed.

---

## Failure Diagnostics

| Symptom | Likely Cause | Diagnostic Command / Fix |
|---|---|---|
| `api-1` / `api-2` / `worker` stuck in `Created` | `migrate` or `s3-init` exited non-zero | Run `docker compose logs migrate s3-init` and fix migration SQL or S3 env vars (`S3_BUCKET`, credentials). |
| `/health/ready` returns `503` with `s3: "error"` | Bucket `heron-claims` missing or `S3_FORCE_PATH_STYLE` false | Check `s3-init` logs and confirm `S3_ENDPOINT=http://s3:8333` and `S3_FORCE_PATH_STYLE=true`. |
| Socket.IO polling fails with `400 Session ID unknown` | Missing `ip_hash` in `upstream socket_backend` | Check `infra/nginx/nginx.conf` `/socket.io/` block uses `ip_hash` and `Upgrade`/`Connection` headers. |
| 9–10 MB PDF upload gets `413` from Nginx | Nginx default `1m` body limit | Confirm `client_max_body_size 12m;` in Nginx server/location block. |
| SPA deep-link refresh (`/claims/123`) returns `404` | Missing `try_files $uri /index.html;` | Update Nginx root `location /` to fall back to `/index.html`. |
