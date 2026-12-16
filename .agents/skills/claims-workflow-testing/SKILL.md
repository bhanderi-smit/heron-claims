---
name: claims-workflow-testing
description: Verify Heron Claims local pdfjs-dist PDF extraction (samples + synthetic variations), 7-state workflow transitions, ordered approval rules, settlement approval reset, approver != acknowledger invariant, business-day deadlines, payments ledger, and Mailpit/webhook notifications.
---

# Claims Workflow Testing Skill

Use this skill when verifying Milestones M3, M4, M5, or M6 (PDF extraction, rules engine, state machine, deadlines, payments, emails, and webhooks).

## Execution Context
Run all tests inside Docker Compose (zero host Node/make required):
```bash
docker compose --profile test run --rm test-runner
```
Or run targeted suites inside the API/worker test container as documented in `README.md`.

---

## 1. Local `pdfjs-dist` PDF Extraction & Confidence Verification

Test against `samples/sample-1.pdf`, `samples/sample-2.pdf`, `samples/sample-3.pdf`, plus synthetic PDFs (FlateDecode compressed streams, `TJ`/`Tj` arrays, multi-line descriptions, missing fields, scanned image-only PDFs, and invalid files).

### Required Sample PDF Assertions
1. **`samples/sample-1.pdf`**:
   - `policyNumber`: `HH-3318402` (confidence `0.95` — explicit label + regex)
   - `policyholderName`: `Helen Marsh` (confidence `0.90`)
   - `dateOfIncident`: `2026-11-22` (confidence `0.95`)
   - `typeOfLoss`: `WATER_DAMAGE` (explicit `Type of loss: Water damage`, confidence `0.95`)
   - `amountClaimed`: `2145.00` (decoded WinAnsi octal `\243` -> `£`, confidence `0.95`)
   - `description`: includes `"pipe under the bathroom sink cracked"` (confidence `0.90`)
2. **`samples/sample-2.pdf`**:
   - `policyNumber`: `CT-4471209` (`Policy no.` without colon, confidence `0.95`)
   - `policyholderName`: `Tom Whitaker` (`Insured:` label, confidence `0.90`)
   - `dateOfIncident`: `2026-11-26` (`Date of loss: 26 Nov 2026`, confidence `0.95`)
   - `typeOfLoss`: `THEFT` (no `Type of loss` line in PDF — inferred from `"bicycle was taken from the locked shed"`, confidence `0.55–0.85`, e.g. `0.80`)
   - `amountClaimed`: `1320.00` (`Total claimed 1,320.00` without colon or currency symbol, confidence `0.85`)
3. **`samples/sample-3.pdf`**:
   - `policyNumber`: `LL-5590034` (confidence `0.95`)
   - `policyholderName`: `Priya Nair` (confidence `0.90`)
   - `dateOfIncident`: `2026-11-29` (confidence `0.95`)
   - `typeOfLoss`: `ACCIDENTAL_DAMAGE` (confidence `0.95`)
   - `amountClaimed`: `785.40` (`\243785.40`, confidence `0.95`)

### Synthetic & Boundary Cases
- **FlateDecode / Print-to-PDF**: Verify `pdfjs-dist` extracts coordinate-sorted text `(page, -y, x)` cleanly from compressed streams.
- **Scanned / Image-Only PDF**: `extractionStatus` completes as `COMPLETED` with `0.00` confidences and `NO_EMBEDDED_TEXT` warning (allows manual Handler entry).
- **Invalid Uploads**: Non-PDF MIME or bad `%PDF-` magic bytes -> synchronous `400`; file `> 10 MB` -> synchronous `400`/`413`; no claim row or S3 object persisted.

---

## 2. 7-State Machine & Workflow Invariants

Verify all valid and invalid state transitions:
`REPORTED` -> `IN_ASSESSMENT` | `DENIED` (via `AUTO_DENY` rule)
`IN_ASSESSMENT` -> `APPROVED` | `DENIED` | `INFORMATION_REQUESTED`
`INFORMATION_REQUESTED` -> `IN_ASSESSMENT` | `DENIED` (via `AUTO_DENY` on re-evaluation)
`APPROVED` -> `PARTLY_PAID` | `SETTLED` (direct `/settle` only when `amountPayable === 0`)
`PARTLY_PAID` -> `SETTLED`
Final states (`DENIED`, `SETTLED`): reject all further transitions with `409`/`422`.

### Mandatory Workflow Checks
1. **Policy Link Gate on Acknowledge**: `POST /api/v1/claims/:id/acknowledge` without `policyId` returns `422 POLICY_REQUIRED`.
2. **Policy Link Lock**: `PATCH /api/v1/claims/:id` changing `policyId` succeeds in `REPORTED` and `INFORMATION_REQUESTED`, and is rejected once `IN_ASSESSMENT`, `APPROVED`, `PARTLY_PAID`, `DENIED`, or `SETTLED`.
3. **Settlement Edit Invalidates Approvals**:
   - In `IN_ASSESSMENT` with `required_approvals_count = 2`: Approver A approves `settlementAmount = 1000.00`.
   - Any eligible approver calls `POST /api/v1/claims/:id/settlement` with `1200.00`.
   - Assert existing `claim_approvals` row has `invalidated_at IS NOT NULL`, claim stays `IN_ASSESSMENT`, and 2 fresh distinct approvals are required.
4. **`Information requested` Cycle Increment & Re-evaluation**:
   - Adjuster calls `POST /api/v1/claims/:id/request-info` -> status `INFORMATION_REQUESTED`.
   - Handler updates claim/policy fields and calls `POST /api/v1/claims/:id/respond-info`.
   - Assert `assessment_cycle` increments (`+= 1`), prior `settlementAmount` clears to `null`, prior approvals are invalidated, and approval rules re-evaluate from scratch against updated claim/policy values.
5. **Approver != Acknowledger Invariant (Applies to Admins Too)**:
   - User X (even with role `ADMIN` and explicitly listed in `NAMED_USERS`) acknowledges Claim C.
   - User X calls `POST /api/v1/claims/:id/approve` -> MUST return `403 FORBIDDEN` (`APPROVER_CANNOT_BE_ACKNOWLEDGER`).
   - Same user approving twice in the same `assessment_cycle` is blocked (`UNIQUE idx_claim_approvals_active`).
6. **Admin Reassignment**:
   - In `IN_ASSESSMENT`, `ADMIN` calls `POST /api/v1/claims/:id/reassign` with `approverUserIds`.
   - Reject with `400` if `required_approvals_count > approverUserIds.length`.
   - Verify `claim_approver_assignments` updates to `NAMED_USERS` and newly assigned approvers receive `APPROVAL_REQUIRED` email.

---

## 3. Ordered Approval Rule Engine

Verify `server/src/domain/` rule evaluation & `/api/v1/approval-rules` CRUD + reorder:
1. **Priority Ordering**: Only `is_active = true` rules evaluate in ascending `priority_order`; first match wins.
2. **Operators & Combinators**: Test `equals`, `does_not_equal`, `greater_than`, `less_than`, `is_one_of` across `amount_claimed`, `type_of_loss`, `cover_type` (from linked policy), and `days_from_incident_to_receipt`, with both `AND` and `OR`.
3. **`days_from_incident_to_receipt`**: Counts calendar days `(localDate(received_at, org.timezone) - incident_date)` including weekends, clamped `>= 0`. If `incident_date` is `null`, numeric comparisons evaluate to `false`.
4. **`AUTO_DENY` Outcome**: Transitions directly from `REPORTED` (or `INFORMATION_REQUESTED` re-submission) to `DENIED` with `denied_reason`, emits `claim.status_changed`, and emails the acknowledger.
5. **Default Fallback**: When 0 active rules match, sets `required_approvals_count = 1`, `approver_group_type = 'ALL_ADJUSTERS'`, `priority = 'NORMAL'`, `matched_rule_id = null`, `matched_rule_name_snapshot = 'Default: 1 Adjuster (Normal)'`.

---

## 4. Business-Day Acknowledgement Deadline & Overdue Scanner

Verify deadline calculation in `org.timezone` (default `Europe/London`, default `N = 5` business days):
1. **Weekday Receipt**: Mon–Fri receipt counts from that local date -> `23:59:59.999` on the `N`th Mon–Fri business day in `org.timezone`, stored as UTC `acknowledgement_deadline_at`.
2. **Weekend Shift**: Saturday or Sunday receipt shifts effective receipt date to the following Monday (`+2d` / `+1d`), then adds `N` Mon–Fri business days -> `23:59:59.999` in `org.timezone`.
3. **DST Transitions**: Test clock-forward / clock-backward dates in `Europe/London` and `America/New_York` to ensure `23:59:59.999` local wall-clock time converts accurately to UTC.
4. **Overdue Worker Scan**:
   - Seed/create a `REPORTED` claim with `acknowledgement_deadline_at < NOW()` and `overdue_notified_at IS NULL`.
   - Wait for/trigger repeatable `overdue-deadline-scan` (`* * * * *`).
   - Assert `overdue_notified_at` is set once (idempotent atomic claim) and all active `ADMIN` users in that org receive `ACKNOWLEDGEMENT_OVERDUE` email in Mailpit.

---

## 5. Payments Ledger & Zero-Payable Settlement

1. **Excess Snapshot & Math**: All calculations run in integer minor units (`pence`/`cents`). On `Approved`, `excess_snapshot` is captured; subsequent edits to `policies.excess_amount` do not alter `amount_payable` on already-approved claims.
2. **Payment Validation**: `amount <= 0` returns `422 INVALID_PAYMENT_AMOUNT`. Payment pushing `total_paid > amount_payable` returns `422 PAYMENT_EXCEEDS_PAYABLE`.
3. **Partial -> Settled**: First partial payment sets `PARTLY_PAID`; payment bringing `total_paid === amount_payable` sets `SETTLED` (`settled_at` populated).
4. **Concurrency & App `409` Conflict**:
   - Fire 5 parallel `POST /public/v1/claims/:id/payments` requests (no `expectedVersion`, incrementing `claims.version` inside `SELECT ... FOR UPDATE`) whose sum exceeds `amount_payable`; assert `SELECT ... FOR UPDATE` prevents overpayment across all transactions.
   - Fire 2 concurrent App `POST /api/v1/claims/:id/payments` requests with the same `expectedVersion`; assert one succeeds (`201`) and one returns `409 VERSION_CONFLICT`.
5. **Zero-Payable Settle**: When `settlementAmount = 0` or `excessSnapshot >= settlementAmount` (`amountPayable = 0.00`), `POST /api/v1/claims/:id/settle` marks `APPROVED` -> `SETTLED` without creating a `payments` row.

---

## 6. Mailpit & HMAC Webhook Verification

```bash
# Inspect captured emails in Mailpit
curl -sf http://localhost:8025/api/v1/messages
```
- **3 Email Triggers**:
  1. `APPROVAL_REQUIRED` -> eligible Adjusters/Admins (never the acknowledger).
  2. `CLAIM_DENIED_OR_INFO_REQUESTED` -> `acknowledged_by_user_id` Handler.
  3. `ACKNOWLEDGEMENT_OVERDUE` -> all active `ADMIN` users in the org.
- **Webhook Signing & Events**:
  - Verify `claim.status_changed`, `claim.approved`, `claim.payment_recorded` deliver with header `X-Heron-Signature: sha256=<hex>` matching `HMAC-SHA256(secret, rawBody)`.
  - Verify failed webhook responses schedule up to 5 exponential-backoff retries in `webhook_deliveries` (`5s, 30s, 2m, 10m, 30m`).

---

## Failure Diagnostics

| Symptom | Likely Cause | Check |
|---|---|---|
| `sample-2.pdf` amount or type missing | Raw PDF byte regex used or `\243` encoding broken | Verify `server/src/worker/` uses `pdfjs-dist` + description keyword classifier (`bicycle`/`taken` -> `THEFT`). |
| Approval persists after settlement edit | `claim_approvals.invalidated_at` not updated on `POST /settlement` | Inspect transaction in settlement handler and `active_flag` virtual column. |
| Admin can self-approve own acknowledged claim | Missing `actor.id !== claim.acknowledgedByUserId` guard | Check `/approve` handler before `NAMED_USERS` / `ALL_ADMINS` check. |
| Overdue email sent multiple times per minute | Worker query not atomically setting `overdue_notified_at` | Verify `UPDATE ... WHERE overdue_notified_at IS NULL` or transactional lock in `overdue-deadline-scan`. |
| Floating-point penny mismatch (`0.01` off) | Using JS `Number` floats instead of minor-unit integers | Audit `server/src/domain/` financial helpers for integer minor-unit arithmetic. |
