import type { RowDataPacket } from 'mysql2/promise';
import { calculateAcknowledgementDeadline, getLocalDateParts } from '../domain/deadlines.js';
import type {
  ApproverGroupType,
  ClaimPriority,
  ClaimStatus,
  CoverType,
  DecisionType,
  TypeOfLoss,
  UserRole,
} from '../domain/enums.js';
import { calculateAmountPayable, fromMinorUnits, toMinorUnits } from '../domain/money.js';
import { generateUuidV7 } from '../domain/uuid.js';
import { closeDbPool, getDbPool } from '../infra/db.js';
import { closeS3Client } from '../infra/s3.js';
import { runStandardSeed } from './seed.js';
import { ensureSharedSamplePdfsInS3 } from './seedShared.js';

interface OrgRow extends RowDataPacket {
  id: string;
  timezone: string;
  acknowledgement_business_days: number;
}

interface UserRow extends RowDataPacket {
  id: string;
  email: string;
  role: UserRole;
}

interface PolicyRow extends RowDataPacket {
  id: string;
  policy_number: string;
  policyholder_name: string;
  cover_type: CoverType;
  excess_amount: string;
}

interface RuleRow extends RowDataPacket {
  id: string;
  name: string;
}

interface CountRow extends RowDataPacket {
  cnt: number;
}

const ORG1_SLUG = 'heron-home-uk';
const TARGET_BULK_CLAIMS = Math.max(
  1,
  Number.parseInt(process.env.SEED_LARGE_COUNT || '200000', 10) || 200000,
);
const BATCH_SIZE = 2000;

const LOSS_TYPES: TypeOfLoss[] = [
  'WATER_DAMAGE',
  'FIRE',
  'THEFT',
  'STORM',
  'ACCIDENTAL_DAMAGE',
  'OTHER',
];

const FIRST_NAMES = [
  'Oliver', 'Amelia', 'George', 'Isla', 'Arthur', 'Ava', 'Noah', 'Mia', 'Leo', 'Grace',
  'Freya', 'Oscar', 'Sophia', 'Henry', 'Lily', 'Jack', 'Evie', 'Theo', 'Charlotte', 'Alfie',
];

const LAST_NAMES = [
  'Clarke', 'Hughes', 'Edwards', 'Green', 'Hall', 'Wood', 'Harris', 'Lewis', 'Martin', 'Jackson',
  'Turner', 'Hill', 'Scott', 'Cooper', 'Morris', 'Ward', 'Moore', 'King', 'Watson', 'Baker',
];

const COVER_TYPES: CoverType[] = ['HOME', 'CONTENTS', 'LANDLORD'];
const COVER_PREFIXES: Record<CoverType, string> = {
  HOME: 'HH',
  CONTENTS: 'CT',
  LANDLORD: 'LL',
};

const SAMPLE_DESCRIPTIONS: Record<TypeOfLoss, string> = {
  WATER_DAMAGE: 'Internal pipe leak affected kitchen flooring and plaster ceiling.',
  FIRE: 'Localised kitchen appliance fire caused smoke damage to surrounding units.',
  THEFT: 'Forced entry to garden outbuilding; bicycle and power tools stolen.',
  STORM: 'High wind storm displaced roof tiles and damaged garden boundary fence.',
  ACCIDENTAL_DAMAGE: 'Accidental impact damage to glazing and interior flooring.',
  OTHER: 'Unexpected property incident reported for coverage assessment.',
};

// Deterministic fast PRNG (Mulberry32) so bulk seed is reproducible and fast
function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Ensures Org 1 has a realistic pool of 50 policies (`HH-`/`CT-`/`LL-`) for 200k distribution.
 */
async function ensureOrg1PolicyPool(
  orgId: string,
  adminUserId: string,
): Promise<Array<{ id: string; policyNumber: string; policyholderName: string; coverType: CoverType; excessMinor: number }>> {
  const pool = getDbPool();
  const [existing] = await pool.execute<PolicyRow[]>(
    `SELECT id, policy_number, policyholder_name, cover_type, excess_amount
     FROM policies
     WHERE organisation_id = ?
     ORDER BY policy_number ASC`,
    [orgId],
  );

  const existingNumbers = new Set(existing.map((p) => p.policy_number));
  const toInsert: unknown[][] = [];
  const now = new Date();

  for (let i = 1; i <= 47; i++) {
    const coverType = COVER_TYPES[i % COVER_TYPES.length]!;
    const prefix = COVER_PREFIXES[coverType];
    const policyNumber = `${prefix}-70${String(i).padStart(5, '0')}`;
    if (existingNumbers.has(policyNumber)) continue;

    const first = FIRST_NAMES[i % FIRST_NAMES.length]!;
    const last = LAST_NAMES[(i * 7) % LAST_NAMES.length]!;
    const birthYear = 1955 + (i % 40);
    const birthMonth = String((i % 12) + 1).padStart(2, '0');
    const birthDay = String((i % 27) + 1).padStart(2, '0');
    const excessMinor = [10000, 15000, 25000, 35000, 50000][i % 5]!;

    toInsert.push([
      generateUuidV7(),
      orgId,
      policyNumber,
      `${first} ${last}`,
      `${birthYear}-${birthMonth}-${birthDay}`,
      coverType,
      fromMinorUnits(excessMinor),
      adminUserId,
      now,
      now,
    ]);
  }

  if (toInsert.length > 0) {
    await pool.query(
      `INSERT INTO policies (
         id, organisation_id, policy_number, policyholder_name, policyholder_dob,
         cover_type, excess_amount, created_by_user_id, created_at, updated_at
       ) VALUES ?`,
      [toInsert],
    );
  }

  const [allPolicies] = await pool.execute<PolicyRow[]>(
    `SELECT id, policy_number, policyholder_name, cover_type, excess_amount
     FROM policies
     WHERE organisation_id = ?
     ORDER BY policy_number ASC`,
    [orgId],
  );

  return allPolicies.map((p) => ({
    id: p.id,
    policyNumber: p.policy_number,
    policyholderName: p.policyholder_name,
    coverType: p.cover_type,
    excessMinor: toMinorUnits(p.excess_amount),
  }));
}

async function run(): Promise<void> {
  const startedMs = Date.now();
  const pool = getDbPool();

  try {
    // 1. Ensure Org 1 exists (idempotently invokes standard seed if database is empty)
    let [orgRows] = await pool.execute<OrgRow[]>(
      `SELECT id, timezone, acknowledgement_business_days
       FROM organisations
       WHERE slug = ?
       LIMIT 1`,
      [ORG1_SLUG],
    );

    if (!orgRows[0]) {
      console.log('[seed-large] Org 1 not found; running standard seed first...');
      await runStandardSeed({ closeConnections: false });
      [orgRows] = await pool.execute<OrgRow[]>(
        `SELECT id, timezone, acknowledgement_business_days
         FROM organisations
         WHERE slug = ?
         LIMIT 1`,
        [ORG1_SLUG],
      );
    }

    const org1 = orgRows[0];
    if (!org1) {
      throw new Error(`Organisation "${ORG1_SLUG}" could not be resolved`);
    }

    // 2. Upload/reuse exactly 3 shared sample PDFs in S3 (ADR-012)
    const sharedPdfs = await ensureSharedSamplePdfsInS3();
    console.log(
      `[seed-large] Verified 3 shared S3 PDFs: ${sharedPdfs.map((p) => p.s3Key).join(', ')}`,
    );

    // 3. Check existing bulk-seeded claims in Org 1 for idempotency / resume
    const [countRows] = await pool.execute<CountRow[]>(
      `SELECT COUNT(*) AS cnt
       FROM claims
       WHERE organisation_id = ? AND claim_reference LIKE 'CLM-BULK-%'`,
      [org1.id],
    );
    const existingBulkCount = Number(countRows[0]?.cnt ?? 0);

    if (existingBulkCount >= TARGET_BULK_CLAIMS) {
      console.log(
        `[seed-large] Org 1 already has ${existingBulkCount.toLocaleString()} bulk claims (target ${TARGET_BULK_CLAIMS.toLocaleString()}); skipping.`,
      );
      return;
    }

    // 4. Resolve Org 1 users, rules, and 50-policy pool
    const [userRows] = await pool.execute<UserRow[]>(
      `SELECT id, email, role FROM users WHERE organisation_id = ? AND is_active = 1 ORDER BY created_at ASC`,
      [org1.id],
    );

    const adminUser = userRows.find((u) => u.role === 'ADMIN');
    const handlerUser = userRows.find((u) => u.role === 'HANDLER') ?? adminUser;
    const adjusters = userRows.filter((u) => u.role === 'ADJUSTER');
    if (!adminUser || !handlerUser || adjusters.length === 0) {
      throw new Error('Org 1 must have at least one active ADMIN, HANDLER, and ADJUSTER');
    }

    const [ruleRows] = await pool.execute<RuleRow[]>(
      `SELECT id, name FROM approval_rules WHERE organisation_id = ? ORDER BY priority_order ASC`,
      [org1.id],
    );
    const defaultRule = ruleRows[ruleRows.length - 1] ?? null;

    const policies = await ensureOrg1PolicyPool(org1.id, adminUser.id);
    console.log(
      `[seed-large] Seeding ${ (TARGET_BULK_CLAIMS - existingBulkCount).toLocaleString() } claims into Org 1 (${org1.id}) across ${policies.length} policies in ${BATCH_SIZE}-row batches...`,
    );

    // 5. Time range: 12-month window ending slightly before `now` so reports across Jan–Dec (or trailing 12m) have full coverage
    const now = new Date();
    const windowEndMs = now.getTime() - 60_000;
    const windowStartDate = new Date(Date.UTC(now.getUTCFullYear(), 0, 1, 0, 0, 0, 0));
    // If today is early in the year (< 6 months), use trailing 350 days so multi-month cohorts are rich
    const windowStartMs =
      windowEndMs - windowStartDate.getTime() >= 180 * 86_400_000
        ? windowStartDate.getTime()
        : windowEndMs - 350 * 86_400_000;
    const totalSpanMs = Math.max(86_400_000, windowEndMs - windowStartMs);

    // Cache E6 deadlines by local YYYY-MM-DD (at most ~366 Intl calculations instead of 200,000!)
    const deadlineCache = new Map<string, Date>();
    const orgTz = org1.timezone;
    const orgBusinessDays = Number(org1.acknowledgement_business_days);

    function getCachedDeadline(receivedAt: Date): Date {
      const local = getLocalDateParts(receivedAt, orgTz);
      const key = `${local.year}-${local.month}-${local.day}`;
      let cached = deadlineCache.get(key);
      if (!cached) {
        cached = calculateAcknowledgementDeadline(receivedAt, orgTz, orgBusinessDays);
        deadlineCache.set(key, cached);
      }
      return cached;
    }

    const rng = createRng(20261216 + existingBulkCount);
    const conn = await pool.getConnection();

    try {
      const totalToInsert = TARGET_BULK_CLAIMS - existingBulkCount;
      let insertedClaims = 0;
      let batchNumber = 0;

      for (let offset = 0; offset < totalToInsert; offset += BATCH_SIZE) {
        batchNumber++;
        const chunkLen = Math.min(BATCH_SIZE, totalToInsert - offset);

        const claimRows: unknown[][] = [];
        const assignmentRows: unknown[][] = [];
        const approvalRows: unknown[][] = [];
        const deciderRows: unknown[][] = [];
        const paymentRows: unknown[][] = [];

        for (let j = 0; j < chunkLen; j++) {
          const seqNum = existingBulkCount + offset + j + 1; // 1..200000
          const claimRef = `CLM-BULK-${String(seqNum).padStart(7, '0')}`;
          const claimId = generateUuidV7();

          // Chronological progression across window with light jitter (optimal for InnoDB & received_at index)
          const progress = (seqNum - 1) / TARGET_BULK_CLAIMS;
          const jitterMs = Math.floor((rng() - 0.5) * 3_600_000);
          const receivedMs = Math.min(
            windowEndMs,
            Math.max(windowStartMs, Math.floor(windowStartMs + progress * totalSpanMs) + jitterMs),
          );
          const receivedAt = new Date(receivedMs);
          const ackDeadlineAt = getCachedDeadline(receivedAt);

          const pdf = sharedPdfs[seqNum % sharedPdfs.length]!;
          const policy = policies[seqNum % policies.length]!;
          const lossType = LOSS_TYPES[(seqNum + Math.floor(rng() * 3)) % LOSS_TYPES.length]!;

          // Incident date 1..25 days before receipt
          const incidentOffsetDays = 1 + (seqNum % 25);
          const incidentDate = toIsoDate(new Date(receivedMs - incidentOffsetDays * 86_400_000));

          // Claimed amount between £350.00 and £18,500.00 in exact minor units
          const amountClaimedMinor = 35_000 + Math.floor(rng() * 1_815_000);
          const amountClaimedStr = fromMinorUnits(amountClaimedMinor);

          // Status distribution across all 7 states:
          // 0..9   (10%): REPORTED
          // 10..24 (15%): IN_ASSESSMENT
          // 25..29  (5%): INFORMATION_REQUESTED
          // 30..39 (10%): DENIED
          // 40..54 (15%): APPROVED
          // 55..69 (15%): PARTLY_PAID
          // 70..99 (30%): SETTLED
          const bucket = seqNum % 100;
          let status: ClaimStatus;
          if (bucket < 10) status = 'REPORTED';
          else if (bucket < 25) status = 'IN_ASSESSMENT';
          else if (bucket < 30) status = 'INFORMATION_REQUESTED';
          else if (bucket < 40) status = 'DENIED';
          else if (bucket < 55) status = 'APPROVED';
          else if (bucket < 70) status = 'PARTLY_PAID';
          else status = 'SETTLED';

          // Make recent claims (last 4 days) more likely to be within-SLA REPORTED or IN_ASSESSMENT
          const isWithinSlaNow = now.getTime() <= ackDeadlineAt.getTime();

          let priority: ClaimPriority | null = null;
          let acknowledgedAt: Date | null = null;
          let acknowledgedByUserId: string | null = null;
          let overdueNotifiedAt: Date | null = null;
          let matchedRuleId: string | null = null;
          let matchedRuleNameSnapshot: string | null = null;
          let requiredApprovalsCount = 0;
          let approverGroupType: ApproverGroupType | null = null;
          let assessmentCycle = 0;
          let settlementAmountStr: string | null = null;
          let excessSnapshotStr: string | null = null;
          let amountPayableStr: string | null = null;
          let totalPaidStr = '0.00';
          let approvedAt: Date | null = null;
          let deniedReason: string | null = null;
          let deniedByUserId: string | null = null;
          let settledAt: Date | null = null;

          const primaryAdjuster = adjusters[seqNum % adjusters.length]!;

          if (status === 'REPORTED') {
            // Historical overdue bulk claims get overdue_notified_at stamped so 1-min overdue scanner doesn't flood Mailpit
            if (!isWithinSlaNow) {
              overdueNotifiedAt = new Date(ackDeadlineAt.getTime() + 3_600_000);
            }
          } else {
            // Acknowledged: ~82% within SLA, ~18% late (after deadline) for realistic monthly SLA percentages
            const ackLate = seqNum % 11 === 0 || seqNum % 13 === 0;
            const ackOffsetMs = ackLate
              ? ackDeadlineAt.getTime() - receivedMs + (6 + (seqNum % 48)) * 3_600_000
              : Math.min(
                  Math.max(3_600_000, Math.floor((ackDeadlineAt.getTime() - receivedMs) * (0.2 + rng() * 0.65))),
                  ackDeadlineAt.getTime() - receivedMs - 60_000,
                );
            acknowledgedAt = new Date(Math.min(windowEndMs, receivedMs + Math.max(600_000, ackOffsetMs)));
            acknowledgedByUserId = handlerUser.id;
            assessmentCycle = 1;
            requiredApprovalsCount = 1;
            matchedRuleId = defaultRule?.id ?? null;
            matchedRuleNameSnapshot = defaultRule?.name ?? 'Default: 1 Adjuster (Normal)';
            priority = (['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const)[seqNum % 4]!;

            if (status === 'IN_ASSESSMENT') {
              const groupMod = seqNum % 10;
              if (groupMod < 6) {
                approverGroupType = 'ALL_ADJUSTERS';
              } else if (groupMod < 8) {
                approverGroupType = 'ALL_ADMINS';
              } else {
                approverGroupType = 'NAMED_USERS';
                assignmentRows.push([
                  generateUuidV7(),
                  org1.id,
                  claimId,
                  1,
                  primaryAdjuster.id,
                  0,
                  null,
                  acknowledgedAt,
                ]);
              }
            } else if (status === 'INFORMATION_REQUESTED') {
              approverGroupType = 'ALL_ADJUSTERS';
              const decidedAt = new Date(Math.min(windowEndMs, acknowledgedAt.getTime() + 2 * 86_400_000));
              deciderRows.push([claimId, org1.id, primaryAdjuster.id, 'INFO_REQUESTED' satisfies DecisionType, decidedAt]);
            } else if (status === 'DENIED') {
              approverGroupType = 'ALL_ADJUSTERS';
              deniedReason = 'Claim outside policy cover limits after assessment.';
              deniedByUserId = primaryAdjuster.id;
              const decidedAt = new Date(Math.min(windowEndMs, acknowledgedAt.getTime() + 3 * 86_400_000));
              deciderRows.push([claimId, org1.id, primaryAdjuster.id, 'DENIED' satisfies DecisionType, decidedAt]);
            } else {
              // APPROVED, PARTLY_PAID, SETTLED
              approverGroupType = 'ALL_ADJUSTERS';
              const settlementMinor = Math.max(
                policy.excessMinor + 10_000,
                Math.floor(amountClaimedMinor * (0.75 + rng() * 0.25)),
              );
              const payableMinor = calculateAmountPayable(settlementMinor, policy.excessMinor);
              settlementAmountStr = fromMinorUnits(settlementMinor);
              excessSnapshotStr = fromMinorUnits(policy.excessMinor);
              amountPayableStr = fromMinorUnits(payableMinor);

              const approveDelayDays = 1 + (seqNum % 10);
              approvedAt = new Date(
                Math.min(windowEndMs, acknowledgedAt.getTime() + approveDelayDays * 86_400_000),
              );

              approvalRows.push([
                generateUuidV7(),
                org1.id,
                claimId,
                1,
                primaryAdjuster.id,
                settlementAmountStr,
                null,
                null,
                null,
                approvedAt,
              ]);
              deciderRows.push([claimId, org1.id, primaryAdjuster.id, 'APPROVED' satisfies DecisionType, approvedAt]);

              if (status === 'PARTLY_PAID' && payableMinor > 100) {
                const paidMinor = Math.max(100, Math.floor(payableMinor * (0.35 + rng() * 0.35)));
                totalPaidStr = fromMinorUnits(paidMinor);
                const payAt = new Date(
                  Math.min(windowEndMs, approvedAt.getTime() + (1 + (seqNum % 7)) * 86_400_000),
                );
                paymentRows.push([
                  generateUuidV7(),
                  org1.id,
                  claimId,
                  totalPaidStr,
                  toIsoDate(payAt),
                  `BACS-BLK-${seqNum}`,
                  'USER',
                  adminUser.id,
                  null,
                  payAt,
                ]);
              } else if (status === 'SETTLED') {
                totalPaidStr = amountPayableStr;
                const settleDelayDays = 2 + (seqNum % 20);
                settledAt = new Date(
                  Math.min(windowEndMs, approvedAt.getTime() + settleDelayDays * 86_400_000),
                );
                if (payableMinor > 0) {
                  paymentRows.push([
                    generateUuidV7(),
                    org1.id,
                    claimId,
                    totalPaidStr,
                    toIsoDate(settledAt),
                    `BACS-STL-${seqNum}`,
                    'USER',
                    adminUser.id,
                    null,
                    settledAt,
                  ]);
                }
              }
            }
          }

          const updatedAt = settledAt ?? approvedAt ?? acknowledgedAt ?? receivedAt;

          claimRows.push([
            claimId,
            org1.id,
            claimRef,
            null, // external_reference
            policy.id,
            status,
            priority,
            receivedAt,
            ackDeadlineAt,
            acknowledgedAt,
            acknowledgedByUserId,
            overdueNotifiedAt,
            pdf.s3Key,
            pdf.filename,
            pdf.sizeBytes,
            'COMPLETED',
            null, // extraction_error
            null, // extracted_text (kept compact for 200k storage efficiency)
            null, // extracted_fields_json
            policy.policyNumber,
            policy.policyholderName,
            incidentDate,
            lossType,
            amountClaimedStr,
            SAMPLE_DESCRIPTIONS[lossType],
            matchedRuleId,
            matchedRuleNameSnapshot,
            requiredApprovalsCount,
            approverGroupType,
            assessmentCycle,
            settlementAmountStr,
            excessSnapshotStr,
            amountPayableStr,
            totalPaidStr,
            approvedAt,
            deniedReason,
            deniedByUserId,
            settledAt,
            1, // version
            'USER',
            handlerUser.id,
            null, // created_by_api_key_id
            receivedAt,
            updatedAt,
          ]);
        }

        await conn.beginTransaction();
        try {
          await conn.query(
            `INSERT INTO claims (
               id, organisation_id, claim_reference, external_reference, policy_id,
               status, priority, received_at, acknowledgement_deadline_at,
               acknowledged_at, acknowledged_by_user_id, overdue_notified_at,
               source_pdf_s3_key, source_pdf_filename, source_pdf_size_bytes,
               extraction_status, extraction_error, extracted_text, extracted_fields_json,
               policy_number_value, policyholder_name_value, incident_date, type_of_loss,
               amount_claimed, description, matched_rule_id, matched_rule_name_snapshot,
               required_approvals_count, approver_group_type, assessment_cycle,
               settlement_amount, excess_snapshot, amount_payable, total_paid,
               approved_at, denied_reason, denied_by_user_id, settled_at,
               version, created_by_type, created_by_user_id, created_by_api_key_id,
               created_at, updated_at
             ) VALUES ?`,
            [claimRows],
          );

          if (assignmentRows.length > 0) {
            await conn.query(
              `INSERT INTO claim_approver_assignments (
                 id, organisation_id, claim_id, assessment_cycle, user_id,
                 is_reassigned, assigned_by_user_id, created_at
               ) VALUES ?`,
              [assignmentRows],
            );
          }

          if (approvalRows.length > 0) {
            await conn.query(
              `INSERT INTO claim_approvals (
                 id, organisation_id, claim_id, assessment_cycle, approver_user_id,
                 settlement_amount_snapshot, comment, invalidated_at, invalidation_reason, created_at
               ) VALUES ?`,
              [approvalRows],
            );
          }

          if (deciderRows.length > 0) {
            await conn.query(
              `INSERT INTO claim_decider_history (
                 claim_id, organisation_id, user_id, last_decision, decided_at
               ) VALUES ?`,
              [deciderRows],
            );
          }

          if (paymentRows.length > 0) {
            await conn.query(
              `INSERT INTO payments (
                 id, organisation_id, claim_id, amount, payment_date, payment_reference,
                 recorded_by_type, recorded_by_user_id, recorded_by_api_key_id, created_at
               ) VALUES ?`,
              [paymentRows],
            );
          }

          await conn.commit();
        } catch (err) {
          await conn.rollback();
          throw err;
        }

        insertedClaims += chunkLen;
        if (batchNumber % 10 === 0 || insertedClaims === totalToInsert) {
          const elapsedSec = ((Date.now() - startedMs) / 1000).toFixed(1);
          console.log(
            `[seed-large] Progress: ${(existingBulkCount + insertedClaims).toLocaleString()} / ${TARGET_BULK_CLAIMS.toLocaleString()} claims (${elapsedSec}s elapsed)`,
          );
        }
      }

      // Refresh InnoDB index statistics so EXPLAIN immediately selects optimal composite indexes
      console.log('[seed-large] Running ANALYZE TABLE on claims & supporting tables...');
      await conn.query(
        `ANALYZE TABLE claims, claim_approver_assignments, claim_approvals, claim_decider_history, payments`,
      );
    } finally {
      conn.release();
    }

    const totalSec = ((Date.now() - startedMs) / 1000).toFixed(2);
    console.log(
      `[seed-large] Complete! Seeded ${TARGET_BULK_CLAIMS.toLocaleString()} bulk claims in Org 1 (${ORG1_SLUG}) in ${totalSec}s.`,
    );
  } finally {
    await closeDbPool();
    closeS3Client();
  }
}

run().catch((err) => {
  console.error('[seed-large] Failed:', err);
  process.exit(1);
});
