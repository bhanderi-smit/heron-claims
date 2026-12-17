import { Router, type Request, type Response } from 'express';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  evaluateApprovalRules,
  toEvaluableApprovalRule,
  type ApprovalRuleRow,
  type RuleEvaluationResult,
} from '../../domain/approvalRules.js';
import {
  groupCommentMentionsByCommentId,
  toClaimCommentDto,
  toClaimDetailDto,
  toClaimSummaryDto,
  type ClaimApprovalRow,
  type ClaimAssignedApproverRow,
  type ClaimAuditRow,
  type ClaimCommentDto,
  type ClaimCommentMentionRow,
  type ClaimCommentRow,
  type ClaimDetailDto,
  type ClaimJoinedRow,
  type ClaimPaymentRow,
  type ClaimSummaryDto,
  type PossibleDuplicateClaimDto,
} from '../../domain/claimDto.js';
import { generateClaimReference } from '../../domain/claimReference.js';
import { buildClaimVisibilityWhere, type ClaimVisibilityActor } from '../../domain/claimVisibility.js';
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from '../../domain/cursor.js';
import { calculateAcknowledgementDeadline } from '../../domain/deadlines.js';
import type { ClaimStatus, CoverType, DecisionType, ExtractionStatus, UserRole } from '../../domain/enums.js';
import {
  extractMentionedUsersFromText,
  type ActiveOrgUserForMention,
  type ExcludedMentionDto,
  type MentionableUserDto,
} from '../../domain/mentions.js';
import { calculateAmountPayable, fromMinorUnits, toMinorUnits } from '../../domain/money.js';
import {
  acknowledgeClaimSchema,
  approveClaimSchema,
  createClaimCommentSchema,
  createClaimExportSchema,
  denyClaimSchema,
  listClaimsQuerySchema,
  listExtractionFailuresQuerySchema,
  mentionableUsersQuerySchema,
  patchClaimSchema,
  reassignApproversSchema,
  recordPaymentSchema,
  requestInfoSchema,
  respondInfoSchema,
  retryExtractionSchema,
  setSettlementSchema,
  settleClaimSchema,
} from '../../domain/schemas.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { getLogger } from '../../infra/logger.js';
import {
  enqueueCsvExportJob,
  enqueueEmailNotificationJob,
  enqueuePdfExtractionJob,
  type EmailNotificationJobData,
} from '../../infra/queues.js';
import {
  buildClaimPdfS3Key,
  deleteObjectQuietly,
  getObjectStream,
  headObjectExists,
  putObjectBuffer,
  sanitizePdfFilename,
} from '../../infra/s3.js';
import {
  emitClaimEvent,
  type ClaimEventKind,
  type ClaimEventPayload,
} from '../../realtime/events.js';
import { getActiveViewers } from '../../realtime/presence.js';
import { badRequest, conflict, forbidden, notFound, unprocessableEntity } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import { exportRateLimit, uploadRateLimit } from '../middleware/rateLimit.js';
import { uploadClaimPdfSingle, validateUploadedPdf } from '../middleware/upload.js';
import { writeAuditLog } from '../services/audit.js';
import { buildClaimFilterWhere } from '../services/claimFilters.js';
import { recordClaimPayment } from '../services/payments.js';
import { dispatchWebhookEventSafely } from '../services/webhooks.js';
import { toExportJobDto, type ExportJobRow } from './exports.js';

type ClaimQueryRow = ClaimJoinedRow & RowDataPacket;
type ClaimAuditQueryRow = ClaimAuditRow & RowDataPacket;
type ClaimApprovalQueryRow = ClaimApprovalRow & RowDataPacket;
type ClaimAssignedApproverQueryRow = ClaimAssignedApproverRow & RowDataPacket;
type ClaimPaymentQueryRow = ClaimPaymentRow & RowDataPacket;
type ClaimCommentQueryRow = ClaimCommentRow & RowDataPacket;
type ClaimCommentMentionQueryRow = ClaimCommentMentionRow & RowDataPacket;
type ApprovalRuleQueryRow = ApprovalRuleRow & RowDataPacket;

interface ActiveOrgUserRow extends RowDataPacket {
  id: string;
  full_name: string;
  email: string;
  role: UserRole;
}

interface ClaimVisibilityMetadata {
  id: string;
  organisation_id: string;
  claim_reference: string;
  status: ClaimStatus;
  acknowledged_by_user_id: string | null;
  approver_group_type: ClaimJoinedRow['approver_group_type'];
  assessment_cycle: number;
}

type ClaimVisibilityMetadataRow = ClaimVisibilityMetadata & RowDataPacket;

interface IdRow extends RowDataPacket {
  id: string;
}

interface CountRow extends RowDataPacket {
  cnt: number;
}

interface ExtractionFailureRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  claim_reference: string;
  external_reference: string | null;
  status: ClaimStatus;
  extraction_status: ExtractionStatus;
  extraction_error: string | null;
  source_pdf_filename: string;
  source_pdf_size_bytes: number;
  received_at: Date | string;
  updated_at: Date | string;
  version: number;
  policy_id: string | null;
  policy_number_value: string | null;
  policyholder_name_value: string | null;
  created_by_type: 'USER' | 'API_KEY';
  p_policy_number: string | null;
  p_policyholder_name: string | null;
}

interface ClaimExtractionCheckRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  extraction_status: ExtractionStatus;
  extraction_error: string | null;
  source_pdf_s3_key: string;
  version: number;
}

interface OrgTimezoneRow extends RowDataPacket {
  timezone: string;
  acknowledgement_business_days?: number;
}

interface PolicyForWorkflowRow extends RowDataPacket {
  id: string;
  cover_type: CoverType;
  excess_amount: string;
}

interface UserRoleActiveRow extends RowDataPacket {
  id: string;
  role: UserRole;
  is_active: number | boolean;
}

interface ApproverUserIdRow extends RowDataPacket {
  approver_user_id: string;
}

interface AssignedUserIdRow extends RowDataPacket {
  user_id: string;
}

interface ClaimListCursorPayload {
  sb: 'receivedAt' | 'amountClaimed' | 'acknowledgementDeadlineAt';
  sd: 'asc' | 'desc';
  v: string | null;
  id: string;
}

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAIM_SELECT_COLUMNS = `
  c.id, c.organisation_id, c.claim_reference, c.external_reference, c.policy_id,
  c.status, c.priority, c.received_at, c.acknowledgement_deadline_at,
  c.acknowledged_at, c.acknowledged_by_user_id, c.overdue_notified_at,
  c.source_pdf_s3_key, c.source_pdf_filename, c.source_pdf_size_bytes,
  c.extraction_status, c.extraction_error, c.extracted_text, c.extracted_fields_json,
  c.policy_number_value, c.policyholder_name_value, c.incident_date, c.type_of_loss,
  c.amount_claimed, c.description, c.matched_rule_id, c.matched_rule_name_snapshot,
  c.required_approvals_count, c.approver_group_type, c.assessment_cycle,
  c.settlement_amount, c.excess_snapshot, c.amount_payable, c.total_paid,
  c.approved_at, c.denied_reason, c.denied_by_user_id, c.settled_at,
  c.version, c.created_by_type, c.created_by_user_id, c.created_by_api_key_id,
  c.created_at, c.updated_at,
  ack_u.full_name AS ack_user_name,
  den_u.full_name AS denied_user_name,
  p.id AS p_id, p.organisation_id AS p_organisation_id,
  p.policy_number AS p_policy_number, p.policyholder_name AS p_policyholder_name,
  p.policyholder_dob AS p_policyholder_dob, p.cover_type AS p_cover_type,
  p.excess_amount AS p_excess_amount, p.created_by_user_id AS p_created_by_user_id,
  p.created_at AS p_created_at, p.updated_at AS p_updated_at
`;

const CLAIM_BASE_JOINS = `
  FROM claims c
  LEFT JOIN policies p
    ON p.id = c.policy_id AND p.organisation_id = c.organisation_id
  LEFT JOIN users ack_u
    ON ack_u.id = c.acknowledged_by_user_id
  LEFT JOIN users den_u
    ON den_u.id = c.denied_by_user_id
`;

const EDITABLE_STATUSES = new Set(['REPORTED', 'INFORMATION_REQUESTED']);

async function enqueueEmailSafely(data: EmailNotificationJobData): Promise<void> {
  try {
    await enqueueEmailNotificationJob(data);
  } catch (err) {
    getLogger().error(
      {
        err,
        event: 'queue.email.enqueue_failed',
        emailType: data.type,
        claimId: data.claimId,
        organisationId: data.organisationId,
      },
      'Failed to enqueue email notification job',
    );
  }
}

function toRealtimeClaimPayload(
  dto: ClaimSummaryDto,
  eventKind: ClaimEventKind,
): ClaimEventPayload {
  return {
    claimId: dto.id,
    organisationId: dto.organisationId,
    claimReference: dto.claimReference,
    status: dto.status,
    extractionStatus: dto.extractionStatus,
    priority: dto.priority,
    version: dto.version,
    approverGroupType: dto.approverGroupType,
    acknowledgedByUserId: dto.acknowledgedByUserId,
    totalPaid: dto.totalPaid,
    amountPayable: dto.amountPayable,
    updatedAt: dto.updatedAt,
    eventKind,
  };
}

function normalizeDateOnly(val: Date | string | null): string | null {
  if (val === null) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

function encodeClaimCursor(payload: ClaimListCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeClaimCursor(
  raw: string,
  expectedSortBy: ClaimListCursorPayload['sb'],
  expectedSortDir: ClaimListCursorPayload['sd'],
): ClaimListCursorPayload | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<ClaimListCursorPayload>;
    if (
      parsed.sb !== expectedSortBy ||
      parsed.sd !== expectedSortDir ||
      typeof parsed.id !== 'string' ||
      !UUID_LIKE_RE.test(parsed.id)
    ) {
      return null;
    }
    if (parsed.v !== null && typeof parsed.v !== 'string') {
      return null;
    }
    return {
      sb: parsed.sb,
      sd: parsed.sd,
      v: parsed.v ?? null,
      id: parsed.id,
    };
  } catch {
    return null;
  }
}

interface DuplicateCandidateRow extends RowDataPacket {
  id: string;
  claim_reference: string;
  status: ClaimStatus;
  received_at: Date | string;
  incident_date: Date | string | null;
  amount_claimed: string | null;
  policy_id: string | null;
  policy_number_value: string | null;
  p_policy_number: string | null;
  source_pdf_filename: string;
  source_pdf_size_bytes: number;
}

const MAX_POSSIBLE_DUPLICATES = 5;
const RECENT_PDF_DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

function normalizePolicyNumberKey(val: string | null | undefined): string | null {
  if (!val) return null;
  const trimmed = val.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Soft, non-blocking duplicate claim detector.
 * Strictly tenant-scoped, Adjuster-visibility-scoped, DOB-free, and index-backed for 200k+ scale.
 */
async function findPossibleDuplicateClaims(
  executor: Pool | PoolConnection,
  claimRow: ClaimQueryRow,
  actor: ClaimVisibilityActor,
): Promise<PossibleDuplicateClaimDto[]> {
  const vis = buildClaimVisibilityWhere(actor, 'c');
  const resultsById = new Map<string, PossibleDuplicateClaimDto>();
  const currentIncidentDate = normalizeDateOnly(claimRow.incident_date);
  const currentPolicyKey = normalizePolicyNumberKey(
    claimRow.p_policy_number ?? claimRow.policy_number_value,
  );
  const currentAmount = claimRow.amount_claimed !== null ? String(claimRow.amount_claimed) : null;

  // Signal 1: Same amount_claimed + incident_date + policy identity (uses idx_claims_org_amount)
  if (
    currentAmount !== null &&
    currentIncidentDate !== null &&
    (claimRow.policy_id !== null || currentPolicyKey !== null)
  ) {
    const [amountMatches] = await executor.execute<DuplicateCandidateRow[]>(
      `SELECT
         c.id, c.claim_reference, c.status, c.received_at, c.incident_date,
         c.amount_claimed, c.policy_id, c.policy_number_value,
         p.policy_number AS p_policy_number,
         c.source_pdf_filename, c.source_pdf_size_bytes
       FROM claims c
       LEFT JOIN policies p
         ON p.id = c.policy_id AND p.organisation_id = c.organisation_id
       WHERE c.organisation_id = ?
         AND c.amount_claimed = ?
         AND c.incident_date = ?
         AND c.id <> ?
         AND ${vis.sql}
       ORDER BY c.received_at DESC, c.id DESC
       LIMIT 25`,
      [actor.organisationId, currentAmount, currentIncidentDate, claimRow.id, ...vis.params],
    );

    for (const row of amountMatches) {
      if (resultsById.size >= MAX_POSSIBLE_DUPLICATES) break;
      const candidatePolicyKey = normalizePolicyNumberKey(
        row.p_policy_number ?? row.policy_number_value,
      );
      const samePolicy =
        (claimRow.policy_id !== null && row.policy_id === claimRow.policy_id) ||
        (currentPolicyKey !== null && candidatePolicyKey === currentPolicyKey);
      if (!samePolicy) continue;

      const receivedAt =
        row.received_at instanceof Date ? row.received_at.toISOString() : new Date(row.received_at).toISOString();
      resultsById.set(row.id, {
        id: row.id,
        claimReference: row.claim_reference,
        status: row.status,
        receivedAt,
        incidentDate: normalizeDateOnly(row.incident_date),
        amountClaimed: row.amount_claimed !== null ? String(row.amount_claimed) : null,
        policyNumber: row.p_policy_number ?? row.policy_number_value ?? null,
        matchReason: 'POLICY_INCIDENT_AMOUNT',
      });
    }
  }

  // Signal 2: Identical PDF filename & byte size uploaded within ±24h (bounded slice of idx_claims_org_received_id)
  if (resultsById.size < MAX_POSSIBLE_DUPLICATES && claimRow.source_pdf_size_bytes > 0) {
    const receivedMs =
      claimRow.received_at instanceof Date
        ? claimRow.received_at.getTime()
        : new Date(claimRow.received_at).getTime();
    const windowStart = new Date(receivedMs - RECENT_PDF_DUPLICATE_WINDOW_MS);
    const windowEnd = new Date(receivedMs + RECENT_PDF_DUPLICATE_WINDOW_MS);

    const [recentMatches] = await executor.execute<DuplicateCandidateRow[]>(
      `SELECT
         c.id, c.claim_reference, c.status, c.received_at, c.incident_date,
         c.amount_claimed, c.policy_id, c.policy_number_value,
         p.policy_number AS p_policy_number,
         c.source_pdf_filename, c.source_pdf_size_bytes
       FROM claims c
       LEFT JOIN policies p
         ON p.id = c.policy_id AND p.organisation_id = c.organisation_id
       WHERE c.organisation_id = ?
         AND c.received_at >= ?
         AND c.received_at <= ?
         AND c.source_pdf_filename = ?
         AND c.source_pdf_size_bytes = ?
         AND c.id <> ?
         AND ${vis.sql}
       ORDER BY c.received_at DESC, c.id DESC
       LIMIT 25`,
      [
        actor.organisationId,
        windowStart,
        windowEnd,
        claimRow.source_pdf_filename,
        Number(claimRow.source_pdf_size_bytes),
        claimRow.id,
        ...vis.params,
      ],
    );

    for (const row of recentMatches) {
      if (resultsById.size >= MAX_POSSIBLE_DUPLICATES) break;
      if (resultsById.has(row.id)) continue;

      const candidateIncidentDate = normalizeDateOnly(row.incident_date);
      if (currentIncidentDate && candidateIncidentDate && currentIncidentDate !== candidateIncidentDate) {
        continue;
      }
      if (claimRow.policy_id && row.policy_id && claimRow.policy_id !== row.policy_id) {
        continue;
      }

      const receivedAt =
        row.received_at instanceof Date ? row.received_at.toISOString() : new Date(row.received_at).toISOString();
      resultsById.set(row.id, {
        id: row.id,
        claimReference: row.claim_reference,
        status: row.status,
        receivedAt,
        incidentDate: candidateIncidentDate,
        amountClaimed: row.amount_claimed !== null ? String(row.amount_claimed) : null,
        policyNumber: row.p_policy_number ?? row.policy_number_value ?? null,
        matchReason: 'RECENT_IDENTICAL_PDF',
      });
    }
  }

  return Array.from(resultsById.values());
}

async function fetchClaimDetailForActor(
  executor: Pool | PoolConnection,
  claimId: string,
  actor: ClaimVisibilityActor,
): Promise<ClaimDetailDto | null> {
  const vis = buildClaimVisibilityWhere(actor, 'c');

  const [rows] = await executor.execute<ClaimQueryRow[]>(
    `SELECT ${CLAIM_SELECT_COLUMNS}
     ${CLAIM_BASE_JOINS}
     WHERE c.id = ? AND ${vis.sql}
     LIMIT 1`,
    [claimId, ...vis.params],
  );

  const claimRow = rows[0];
  if (!claimRow) {
    return null;
  }

  // Strictly entity_type = 'CLAIM' so policy DOB audits never leak on claim detail (ARCHITECTURE.md §4)
  const [historyRows] = await executor.execute<ClaimAuditQueryRow[]>(
    `SELECT
       al.id, al.action, al.actor_type, al.actor_user_id, al.actor_api_key_id,
       u.full_name AS actor_user_name,
       ak.name AS actor_api_key_name,
       ak.key_prefix AS actor_api_key_prefix,
       al.changes_json, al.created_at
     FROM audit_logs al
     LEFT JOIN users u ON u.id = al.actor_user_id
     LEFT JOIN api_keys ak ON ak.id = al.actor_api_key_id
     WHERE al.organisation_id = ? AND al.entity_type = 'CLAIM' AND al.entity_id = ?
     ORDER BY al.created_at DESC, al.id DESC
     LIMIT 100`,
    [actor.organisationId, claimRow.id],
  );

  const [approvalRows] = await executor.execute<ClaimApprovalQueryRow[]>(
    `SELECT
       ca.id, ca.assessment_cycle, ca.approver_user_id,
       u.full_name AS approver_name, u.email AS approver_email, u.role AS approver_role,
       ca.settlement_amount_snapshot, ca.comment,
       ca.invalidated_at, ca.invalidation_reason, ca.created_at
     FROM claim_approvals ca
     JOIN users u ON u.id = ca.approver_user_id
     WHERE ca.organisation_id = ? AND ca.claim_id = ?
     ORDER BY ca.assessment_cycle DESC, ca.created_at ASC, ca.id ASC`,
    [actor.organisationId, claimRow.id],
  );

  const [assignedApproverRows] = await executor.execute<ClaimAssignedApproverQueryRow[]>(
    `SELECT
       caa.user_id, u.full_name, u.email, u.role, u.is_active,
       caa.is_reassigned, caa.assigned_by_user_id, caa.created_at
     FROM claim_approver_assignments caa
     JOIN users u ON u.id = caa.user_id
     WHERE caa.organisation_id = ? AND caa.claim_id = ? AND caa.assessment_cycle = ?
     ORDER BY caa.created_at ASC, caa.id ASC`,
    [actor.organisationId, claimRow.id, Number(claimRow.assessment_cycle)],
  );

  const [[commentRows], [commentMentionRows]] = await Promise.all([
    executor.execute<ClaimCommentQueryRow[]>(
      `SELECT
         cc.id, cc.comment_type, cc.author_user_id,
         u.full_name AS author_name, u.role AS author_role,
         cc.body, cc.created_at
       FROM claim_comments cc
       JOIN users u ON u.id = cc.author_user_id
       WHERE cc.organisation_id = ? AND cc.claim_id = ?
       ORDER BY cc.created_at ASC, cc.id ASC`,
      [actor.organisationId, claimRow.id],
    ),
    executor.execute<ClaimCommentMentionQueryRow[]>(
      `SELECT
         ccm.comment_id, ccm.mentioned_user_id,
         u.full_name, u.email, u.role
       FROM claim_comment_mentions ccm
       JOIN users u ON u.id = ccm.mentioned_user_id
       WHERE ccm.organisation_id = ? AND ccm.claim_id = ?
       ORDER BY u.full_name ASC, u.id ASC`,
      [actor.organisationId, claimRow.id],
    ),
  ]);

  const [paymentRows] = await executor.execute<ClaimPaymentQueryRow[]>(
    `SELECT
       pay.id, pay.claim_id, pay.amount, pay.payment_date, pay.payment_reference,
       pay.recorded_by_type, pay.recorded_by_user_id,
       u.full_name AS recorded_by_user_name,
       pay.recorded_by_api_key_id,
       ak.name AS recorded_by_api_key_name,
       pay.created_at
     FROM payments pay
     LEFT JOIN users u ON u.id = pay.recorded_by_user_id
     LEFT JOIN api_keys ak ON ak.id = pay.recorded_by_api_key_id
     WHERE pay.organisation_id = ? AND pay.claim_id = ?
     ORDER BY pay.created_at ASC, pay.id ASC`,
    [actor.organisationId, claimRow.id],
  );

  const [activeViewers, possibleDuplicates] = await Promise.all([
    getActiveViewers(claimRow.id),
    findPossibleDuplicateClaims(executor, claimRow, actor),
  ]);

  return toClaimDetailDto(claimRow, actor.role, {
    historyRows,
    approvalRows,
    assignedApproverRows,
    paymentRows,
    commentRows,
    commentMentionRows,
    activeViewers,
    possibleDuplicates,
  });
}

async function loadClaimCommentsWithMentions(
  executor: Pool | PoolConnection,
  organisationId: string,
  claimId: string,
): Promise<ClaimCommentDto[]> {
  const [[commentRows], [commentMentionRows]] = await Promise.all([
    executor.execute<ClaimCommentQueryRow[]>(
      `SELECT
         cc.id, cc.comment_type, cc.author_user_id,
         u.full_name AS author_name, u.role AS author_role,
         cc.body, cc.created_at
       FROM claim_comments cc
       JOIN users u ON u.id = cc.author_user_id
       WHERE cc.organisation_id = ? AND cc.claim_id = ?
       ORDER BY cc.created_at ASC, cc.id ASC`,
      [organisationId, claimId],
    ),
    executor.execute<ClaimCommentMentionQueryRow[]>(
      `SELECT
         ccm.comment_id, ccm.mentioned_user_id,
         u.full_name, u.email, u.role
       FROM claim_comment_mentions ccm
       JOIN users u ON u.id = ccm.mentioned_user_id
       WHERE ccm.organisation_id = ? AND ccm.claim_id = ?
       ORDER BY u.full_name ASC, u.id ASC`,
      [organisationId, claimId],
    ),
  ]);

  const mentionMap = groupCommentMentionsByCommentId(commentMentionRows);
  return commentRows.map((row) => toClaimCommentDto(row, mentionMap.get(row.id) ?? []));
}

async function loadClaimAdjusterAccessSets(
  executor: Pool | PoolConnection,
  claim: ClaimVisibilityMetadata,
): Promise<{ assignedSet: Set<string>; deciderSet: Set<string> }> {
  const [[assignedRows], [deciderRows]] = await Promise.all([
    executor.execute<AssignedUserIdRow[]>(
      `SELECT user_id
       FROM claim_approver_assignments
       WHERE organisation_id = ? AND claim_id = ? AND assessment_cycle = ?`,
      [claim.organisation_id, claim.id, Number(claim.assessment_cycle)],
    ),
    executor.execute<AssignedUserIdRow[]>(
      `SELECT user_id
       FROM claim_decider_history
       WHERE organisation_id = ? AND claim_id = ?`,
      [claim.organisation_id, claim.id],
    ),
  ]);
  return {
    assignedSet: new Set(assignedRows.map((r) => r.user_id)),
    deciderSet: new Set(deciderRows.map((r) => r.user_id)),
  };
}

function canUserViewClaimMetadata(
  claim: ClaimVisibilityMetadata,
  user: Pick<ActiveOrgUserForMention, 'id' | 'role'>,
  sets: { assignedSet: Set<string>; deciderSet: Set<string> },
): boolean {
  if (user.role !== 'ADJUSTER') {
    return true;
  }
  if (sets.deciderSet.has(user.id)) {
    return true;
  }
  if (
    claim.status === 'IN_ASSESSMENT' &&
    claim.acknowledged_by_user_id !== null &&
    claim.acknowledged_by_user_id !== user.id &&
    (claim.approver_group_type === 'ALL_ADJUSTERS' || sets.assignedSet.has(user.id))
  ) {
    return true;
  }
  return false;
}

async function lockClaimForWorkflow(
  conn: PoolConnection,
  pool: Pool,
  claimId: string,
  actor: ClaimVisibilityActor,
  expectedVersion: number,
): Promise<ClaimQueryRow> {
  const vis = buildClaimVisibilityWhere(actor, 'c');

  const [rows] = await conn.execute<ClaimQueryRow[]>(
    `SELECT ${CLAIM_SELECT_COLUMNS}
     ${CLAIM_BASE_JOINS}
     WHERE c.id = ? AND ${vis.sql}
     LIMIT 1
     FOR UPDATE OF c`,
    [claimId, ...vis.params],
  );

  const current = rows[0];
  if (!current) {
    throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
  }

  if (Number(current.version) !== expectedVersion) {
    await conn.rollback();
    const latest = await fetchClaimDetailForActor(pool, claimId, actor);
    throw conflict(
      'VERSION_CONFLICT',
      'Claim was modified by another user. Reload the latest version and try again.',
      { currentClaim: latest },
    );
  }

  return current;
}

async function isActorInApproverGroup(
  conn: PoolConnection,
  claim: ClaimQueryRow,
  actor: ClaimVisibilityActor,
): Promise<boolean> {
  if (actor.role !== 'ADJUSTER' && actor.role !== 'ADMIN') {
    return false;
  }

  if (claim.approver_group_type === 'ALL_ADJUSTERS') {
    return actor.role === 'ADJUSTER';
  }

  if (claim.approver_group_type === 'ALL_ADMINS') {
    return actor.role === 'ADMIN';
  }

  if (claim.approver_group_type === 'NAMED_USERS') {
    const [rows] = await conn.execute<IdRow[]>(
      `SELECT id
       FROM claim_approver_assignments
       WHERE organisation_id = ?
         AND claim_id = ?
         AND assessment_cycle = ?
         AND user_id = ?
       LIMIT 1`,
      [actor.organisationId, claim.id, Number(claim.assessment_cycle), actor.userId],
    );
    return rows.length > 0;
  }

  return false;
}

async function upsertDeciderHistory(
  conn: PoolConnection,
  organisationId: string,
  claimId: string,
  userId: string,
  decision: DecisionType,
  now: Date,
): Promise<void> {
  await conn.execute(
    `INSERT INTO claim_decider_history (
       claim_id, organisation_id, user_id, last_decision, decided_at
     ) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       last_decision = VALUES(last_decision),
       decided_at = VALUES(decided_at)`,
    [claimId, organisationId, userId, decision, now],
  );
}

async function evaluateOrgRulesForClaim(
  conn: PoolConnection,
  organisationId: string,
  claim: ClaimQueryRow,
  policyCoverType: CoverType,
): Promise<RuleEvaluationResult> {
  const [orgRows] = await conn.execute<OrgTimezoneRow[]>(
    `SELECT timezone FROM organisations WHERE id = ? LIMIT 1`,
    [organisationId],
  );
  const orgTimezone = orgRows[0]?.timezone ?? 'Europe/London';

  const [ruleRows] = await conn.execute<ApprovalRuleQueryRow[]>(
    `SELECT
       id, organisation_id, name, priority_order, is_active, combinator,
       conditions_json, outcome_type, required_approvals, approver_group_type,
       approver_user_ids_json, priority_level, deny_reason, created_at, updated_at
     FROM approval_rules
     WHERE organisation_id = ? AND is_active = 1
     ORDER BY priority_order ASC, id ASC`,
    [organisationId],
  );

  const receivedAt =
    claim.received_at instanceof Date ? claim.received_at : new Date(claim.received_at);

  return evaluateApprovalRules(ruleRows.map(toEvaluableApprovalRule), {
    amountClaimed: claim.amount_claimed,
    typeOfLoss: claim.type_of_loss,
    coverType: policyCoverType,
    receivedAt,
    incidentDate: normalizeDateOnly(claim.incident_date),
    orgTimezone,
  });
}

async function insertNamedApproverAssignments(
  conn: PoolConnection,
  organisationId: string,
  claimId: string,
  assessmentCycle: number,
  candidateUserIds: string[],
  isReassigned: boolean,
  assignedByUserId: string | null,
  now: Date,
): Promise<string[]> {
  if (candidateUserIds.length === 0) {
    return [];
  }
  const uniqueIds = Array.from(new Set(candidateUserIds));
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const [activeUsers] = await conn.execute<IdRow[]>(
    `SELECT id
     FROM users
     WHERE organisation_id = ?
       AND id IN (${placeholders})
       AND is_active = 1
       AND role IN ('ADJUSTER', 'ADMIN')`,
    [organisationId, ...uniqueIds],
  );

  const validIds = activeUsers.map((u) => u.id);
  for (const uid of validIds) {
    await conn.execute(
      `INSERT INTO claim_approver_assignments (
         id, organisation_id, claim_id, assessment_cycle, user_id,
         is_reassigned, assigned_by_user_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        generateUuidV7(),
        organisationId,
        claimId,
        assessmentCycle,
        uid,
        isReassigned ? 1 : 0,
        assignedByUserId,
        now,
      ],
    );
  }
  return validIds;
}

export function createClaimsRouter(): Router {
  const router = Router();

  router.use(requireAuth);

  // POST /api/v1/claims — Upload PDF (<= 10 MB), store in SeaweedFS S3, create REPORTED claim & enqueue extraction
  router.post(
    '/',
    requireRoles('HANDLER', 'ADMIN'),
    uploadRateLimit,
    uploadClaimPdfSingle,
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const file = validateUploadedPdf(req.file);

      const claimId = generateUuidV7();
      const safeFilename = sanitizePdfFilename(file.originalname || 'claim.pdf');
      const s3Key = buildClaimPdfS3Key(auth.organisationId, claimId, safeFilename);
      const receivedAt = new Date();

      const pool = getDbPool();
      const [orgRows] = await pool.execute<OrgTimezoneRow[]>(
        `SELECT timezone, acknowledgement_business_days
         FROM organisations
         WHERE id = ?
         LIMIT 1`,
        [auth.organisationId],
      );
      const orgTimezone = orgRows[0]?.timezone ?? 'Europe/London';
      const orgBusinessDays = Number(orgRows[0]?.acknowledgement_business_days ?? 5);
      // E6: Calculate UTC acknowledgement deadline in org.timezone (Mon-Fri, weekend roll -> Mon, 23:59:59.999 local)
      const acknowledgementDeadlineAt = calculateAcknowledgementDeadline(
        receivedAt,
        orgTimezone,
        orgBusinessDays,
      );

      // 1. Upload validated PDF buffer to S3 (SeaweedFS / AWS S3)
      await putObjectBuffer(s3Key, file.buffer, 'application/pdf');

      const conn = await pool.getConnection();
      let inserted = false;
      let claimReference = '';

      try {
        for (let attempt = 0; attempt < 5; attempt++) {
          claimReference = generateClaimReference(receivedAt);
          await conn.beginTransaction();

          try {
            await conn.execute(
              `INSERT INTO claims (
                 id, organisation_id, claim_reference, status,
                 received_at, acknowledgement_deadline_at,
                 source_pdf_s3_key, source_pdf_filename, source_pdf_size_bytes,
                 extraction_status, version, created_by_type, created_by_user_id,
                 created_at, updated_at
               ) VALUES (?, ?, ?, 'REPORTED', ?, ?, ?, ?, ?, 'PENDING', 1, 'USER', ?, ?, ?)`,
              [
                claimId,
                auth.organisationId,
                claimReference,
                receivedAt,
                acknowledgementDeadlineAt,
                s3Key,
                safeFilename,
                file.buffer.byteLength,
                auth.userId,
                receivedAt,
                receivedAt,
              ],
            );

            await writeAuditLog(conn, {
              organisationId: auth.organisationId,
              entityType: 'CLAIM',
              entityId: claimId,
              action: 'CLAIM_CREATED',
              actorType: 'USER',
              actorUserId: auth.userId,
              changes: {
                before: null,
                after: {
                  claimReference,
                  status: 'REPORTED',
                  sourcePdfFilename: safeFilename,
                  sourcePdfSizeBytes: file.buffer.byteLength,
                },
              },
            });

            await conn.commit();
            inserted = true;
            break;
          } catch (err: unknown) {
            await conn.rollback();
            const mysqlErr = err as { code?: string; message?: string };
            if (
              mysqlErr.code === 'ER_DUP_ENTRY' &&
              mysqlErr.message?.includes('idx_claims_org_ref') &&
              attempt < 4
            ) {
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        if (!inserted) {
          await deleteObjectQuietly(s3Key);
        }
        throw err;
      } finally {
        conn.release();
      }

      if (!inserted) {
        await deleteObjectQuietly(s3Key);
        throw conflict('CLAIM_REFERENCE_COLLISION', 'Unable to allocate unique claim reference');
      }

      // 2. Enqueue BullMQ pdf-extraction job
      try {
        await enqueuePdfExtractionJob({
          claimId,
          organisationId: auth.organisationId,
          s3Key,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 500) : 'Failed to enqueue extraction job';
        await pool.execute(
          `UPDATE claims
           SET extraction_status = 'FAILED', extraction_error = ?, updated_at = ?
           WHERE id = ? AND organisation_id = ?`,
          [message, new Date(), claimId, auth.organisationId],
        );
      }

      const [rows] = await pool.execute<ClaimQueryRow[]>(
        `SELECT ${CLAIM_SELECT_COLUMNS}
         ${CLAIM_BASE_JOINS}
         WHERE c.id = ? AND c.organisation_id = ?
         LIMIT 1`,
        [claimId, auth.organisationId],
      );

      const claimDto = toClaimSummaryDto(rows[0]!, auth.role);
      await emitClaimEvent('claim:created', toRealtimeClaimPayload(claimDto, 'CREATED'));

      res.status(201).json({
        claim: claimDto,
      });
    },
  );

  // POST /api/v1/claims/exports — Create async CSV export job honoring active filters & role scope
  router.post('/exports', exportRateLimit, async (req: Request, res: Response) => {
    const auth = req.auth!;
    const rawInput =
      req.body && typeof req.body === 'object' && Object.keys(req.body as Record<string, unknown>).length > 0
        ? req.body
        : req.query;
    const filters = createClaimExportSchema.parse(rawInput);

    const pool = getDbPool();
    const exportJobId = generateUuidV7();
    const now = new Date();

    await pool.execute(
      `INSERT INTO export_jobs (
         id, organisation_id, requested_by_user_id, filters_json, status, created_at
       ) VALUES (?, ?, ?, ?, 'QUEUED', ?)`,
      [exportJobId, auth.organisationId, auth.userId, JSON.stringify(filters), now],
    );

    try {
      await enqueueCsvExportJob({
        exportJobId,
        organisationId: auth.organisationId,
        requestedByUserId: auth.userId,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message.slice(0, 500) : 'Failed to enqueue CSV export job';
      await pool.execute(
        `UPDATE export_jobs
         SET status = 'FAILED', error_message = ?, completed_at = ?
         WHERE id = ? AND organisation_id = ?`,
        [message, new Date(), exportJobId, auth.organisationId],
      );
    }

    const [rows] = await pool.execute<ExportJobRow[]>(
      `SELECT
         id, organisation_id, requested_by_user_id, filters_json,
         status, row_count, s3_key, error_message, created_at, completed_at
       FROM export_jobs
       WHERE id = ? AND organisation_id = ?
       LIMIT 1`,
      [exportJobId, auth.organisationId],
    );

    res.status(202).json({
      exportJob: toExportJobDto(rows[0]!),
    });
  });

  // GET /api/v1/claims/count — Exact total count matching active filters & role visibility
  router.get('/count', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const filters = createClaimExportSchema.parse(req.query);
    const pool = getDbPool();
    const now = new Date();

    const hasExtraFilters =
      filters.status !== undefined ||
      filters.approverId !== undefined ||
      filters.typeOfLoss !== undefined ||
      filters.policyId !== undefined ||
      filters.extractionStatus !== undefined ||
      filters.receivedFrom !== undefined ||
      filters.receivedTo !== undefined ||
      filters.overdueOnly === true ||
      filters.q !== undefined;

    // Fast index-backed UNION count for unfiltered Adjuster view at 200k+ scale
    if (auth.role === 'ADJUSTER' && !hasExtraFilters) {
      const [rows] = await pool.execute<CountRow[]>(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT c.id
           FROM claims c
           WHERE c.organisation_id = ?
             AND c.status = 'IN_ASSESSMENT'
             AND c.acknowledged_by_user_id IS NOT NULL
             AND c.acknowledged_by_user_id <> ?
             AND (
               c.approver_group_type = 'ALL_ADJUSTERS'
               OR EXISTS (
                 SELECT 1 FROM claim_approver_assignments caa
                 WHERE caa.claim_id = c.id
                   AND caa.assessment_cycle = c.assessment_cycle
                   AND caa.user_id = ?
               )
             )
           UNION
           SELECT cdh.claim_id AS id
           FROM claim_decider_history cdh
           WHERE cdh.organisation_id = ?
             AND cdh.user_id = ?
         ) adj_visible`,
        [auth.organisationId, auth.userId, auth.userId, auth.organisationId, auth.userId],
      );
      res.status(200).json({ totalCount: Number(rows[0]?.cnt ?? 0) });
      return;
    }

    const built = await buildClaimFilterWhere(pool, auth, filters, now, 'c');
    if (built.emptyResult) {
      res.status(200).json({ totalCount: 0 });
      return;
    }

    const [rows] = await pool.execute<CountRow[]>(
      `SELECT COUNT(*) AS cnt
       FROM claims c
       WHERE ${built.conditions.join(' AND ')}`,
      built.params,
    );

    res.status(200).json({ totalCount: Number(rows[0]?.cnt ?? 0) });
  });

  // GET /api/v1/claims/extraction-failures?cursor=&limit= (ADMIN only — strictly DOB-free)
  router.get(
    '/extraction-failures',
    requireRoles('ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const query = listExtractionFailuresQuerySchema.parse(req.query);
      const pool = getDbPool();

      const conditions: string[] = [
        'c.organisation_id = ?',
        "c.extraction_status = 'FAILED'",
      ];
      const params: Array<string | number | Date> = [auth.organisationId];

      if (query.cursor !== undefined) {
        const decoded = decodeTimestampIdCursor(query.cursor);
        if (!decoded) {
          throw badRequest('INVALID_CURSOR', 'Invalid pagination cursor');
        }
        conditions.push('(c.updated_at < ? OR (c.updated_at = ? AND c.id < ?))');
        params.push(decoded.timestamp, decoded.timestamp, decoded.id);
      }

      const fetchLimit = query.limit + 1;

      const [[countRows], [rows]] = await Promise.all([
        pool.execute<CountRow[]>(
          `SELECT COUNT(*) AS cnt
           FROM claims
           WHERE organisation_id = ? AND extraction_status = 'FAILED'`,
          [auth.organisationId],
        ),
        pool.execute<ExtractionFailureRow[]>(
          `SELECT
             c.id, c.organisation_id, c.claim_reference, c.external_reference,
             c.status, c.extraction_status, c.extraction_error,
             c.source_pdf_filename, c.source_pdf_size_bytes,
             c.received_at, c.updated_at, c.version,
             c.policy_id, c.policy_number_value, c.policyholder_name_value,
             c.created_by_type,
             p.policy_number AS p_policy_number,
             p.policyholder_name AS p_policyholder_name
           FROM claims c
           LEFT JOIN policies p
             ON p.id = c.policy_id AND p.organisation_id = c.organisation_id
           WHERE ${conditions.join(' AND ')}
           ORDER BY c.updated_at DESC, c.id DESC
           LIMIT ${fetchLimit}`,
          params,
        ),
      ]);

      const hasMore = rows.length > query.limit;
      const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor =
        hasMore && lastRow ? encodeTimestampIdCursor(lastRow.updated_at, lastRow.id) : null;

      res.status(200).json({
        data: pageRows.map((row) => ({
          id: row.id,
          claimReference: row.claim_reference,
          externalReference: row.external_reference ?? null,
          status: row.status,
          extractionStatus: row.extraction_status,
          extractionError: row.extraction_error ?? null,
          sourcePdfFilename: row.source_pdf_filename,
          sourcePdfSizeBytes: Number(row.source_pdf_size_bytes),
          receivedAt:
            row.received_at instanceof Date
              ? row.received_at.toISOString()
              : new Date(row.received_at).toISOString(),
          updatedAt:
            row.updated_at instanceof Date
              ? row.updated_at.toISOString()
              : new Date(row.updated_at).toISOString(),
          version: Number(row.version),
          policyId: row.policy_id ?? null,
          policyNumber: row.p_policy_number ?? row.policy_number_value ?? null,
          policyholderName: row.p_policyholder_name ?? row.policyholder_name_value ?? null,
          createdByType: row.created_by_type,
        })),
        totalCount: Number(countRows[0]?.cnt ?? 0),
        nextCursor,
        hasMore,
      });
    },
  );

  // GET /api/v1/claims — Tenant & Adjuster-scoped list with filters, sorting & keyset pagination
  router.get('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const query = listClaimsQuerySchema.parse(req.query);
    const pool = getDbPool();
    const now = new Date();

    const built = await buildClaimFilterWhere(
      pool,
      auth,
      {
        status: query.status,
        approverId: query.approverId,
        typeOfLoss: query.typeOfLoss,
        policyId: query.policyId,
        extractionStatus: query.extractionStatus,
        receivedFrom: query.receivedFrom,
        receivedTo: query.receivedTo,
        overdueOnly: query.overdueOnly,
        q: query.q,
      },
      now,
      'c',
    );

    if (built.emptyResult) {
      const effectiveSize = query.pageSize ?? query.limit;
      res.status(200).json({
        data: [],
        nextCursor: null,
        hasMore: false,
        ...(query.page !== undefined
          ? {
              pagination: {
                mode: 'page' as const,
                page: query.page,
                pageSize: effectiveSize,
                maxPage: 100,
                hasPrevious: query.page > 1,
                hasNext: false,
              },
            }
          : {}),
      });
      return;
    }

    const { conditions, params } = built;

    const dirSql = query.sortDir === 'asc' ? 'ASC' : 'DESC';
    const op = query.sortDir === 'asc' ? '>' : '<';
    const effectiveLimit = query.pageSize ?? query.limit;
    const isNumberedPage = query.page !== undefined;
    const offset = isNumberedPage ? (query.page! - 1) * effectiveLimit : 0;
    const fetchLimit = effectiveLimit + 1;

    const decodedCursor =
      query.cursor !== undefined
        ? decodeClaimCursor(query.cursor, query.sortBy, query.sortDir)
        : null;
    if (query.cursor !== undefined && !decodedCursor) {
      throw badRequest('INVALID_CURSOR', 'Invalid pagination cursor');
    }

    let rows: ClaimQueryRow[];

    if (query.sortBy === 'amountClaimed') {
      // Index-native sort using idx_claims_org_amount (organisation_id, amount_claimed DESC, id DESC)
      // with NULL amounts always placed last and ZERO filesort on 200k+ rows.
      const baseWhere = conditions.join(' AND ');

      if (!isNumberedPage) {
        if (decodedCursor && decodedCursor.v === null) {
          const [nullRows] = await pool.execute<ClaimQueryRow[]>(
            `SELECT ${CLAIM_SELECT_COLUMNS}
             ${CLAIM_BASE_JOINS}
             WHERE ${baseWhere} AND c.amount_claimed IS NULL AND c.id ${op} ?
             ORDER BY c.id ${dirSql}
             LIMIT ${fetchLimit}`,
            [...params, decodedCursor.id],
          );
          rows = nullRows;
        } else {
          const phase1Conds = [...conditions, 'c.amount_claimed IS NOT NULL'];
          const phase1Params = [...params];
          if (decodedCursor && decodedCursor.v !== null) {
            phase1Conds.push(
              `(c.amount_claimed ${op} ? OR (c.amount_claimed = ? AND c.id ${op} ?))`,
            );
            phase1Params.push(decodedCursor.v, decodedCursor.v, decodedCursor.id);
          }

          const [nonNullRows] = await pool.execute<ClaimQueryRow[]>(
            `SELECT ${CLAIM_SELECT_COLUMNS}
             ${CLAIM_BASE_JOINS}
             WHERE ${phase1Conds.join(' AND ')}
             ORDER BY c.amount_claimed ${dirSql}, c.id ${dirSql}
             LIMIT ${fetchLimit}`,
            phase1Params,
          );

          rows = nonNullRows;
          if (rows.length < fetchLimit) {
            const remaining = fetchLimit - rows.length;
            const [nullRows] = await pool.execute<ClaimQueryRow[]>(
              `SELECT ${CLAIM_SELECT_COLUMNS}
               ${CLAIM_BASE_JOINS}
               WHERE ${baseWhere} AND c.amount_claimed IS NULL
               ORDER BY c.id ${dirSql}
               LIMIT ${remaining}`,
              params,
            );
            rows = [...rows, ...nullRows];
          }
        }
      } else if (query.sortDir === 'desc') {
        // MySQL naturally orders NULLs last on DESC, walking idx_claims_org_amount directly
        const [descRows] = await pool.execute<ClaimQueryRow[]>(
          `SELECT ${CLAIM_SELECT_COLUMNS}
           ${CLAIM_BASE_JOINS}
           WHERE ${baseWhere}
           ORDER BY c.amount_claimed DESC, c.id DESC
           LIMIT ${fetchLimit} OFFSET ${offset}`,
          params,
        );
        rows = descRows;
      } else {
        const [nonNullRows] = await pool.execute<ClaimQueryRow[]>(
          `SELECT ${CLAIM_SELECT_COLUMNS}
           ${CLAIM_BASE_JOINS}
           WHERE ${baseWhere} AND c.amount_claimed IS NOT NULL
           ORDER BY c.amount_claimed ASC, c.id ASC
           LIMIT ${fetchLimit} OFFSET ${offset}`,
          params,
        );
        rows = nonNullRows;
        if (rows.length < fetchLimit) {
          const [cntRows] = await pool.execute<CountRow[]>(
            `SELECT COUNT(*) AS cnt FROM claims c WHERE ${baseWhere} AND c.amount_claimed IS NOT NULL`,
            params,
          );
          const nonNullCount = Number(cntRows[0]?.cnt ?? 0);
          const nullOffset = Math.max(0, offset - nonNullCount);
          const remaining = fetchLimit - rows.length;
          const [nullRows] = await pool.execute<ClaimQueryRow[]>(
            `SELECT ${CLAIM_SELECT_COLUMNS}
             ${CLAIM_BASE_JOINS}
             WHERE ${baseWhere} AND c.amount_claimed IS NULL
             ORDER BY c.id ASC
             LIMIT ${remaining} OFFSET ${nullOffset}`,
            params,
          );
          rows = [...rows, ...nullRows];
        }
      }
    } else {
      const col = query.sortBy === 'receivedAt' ? 'c.received_at' : 'c.acknowledgement_deadline_at';
      const orderBySql = `${col} ${dirSql}, c.id ${dirSql}`;

      if (decodedCursor) {
        const cursorDate = decodedCursor.v ? new Date(decodedCursor.v) : null;
        if (!cursorDate || Number.isNaN(cursorDate.getTime())) {
          throw badRequest('INVALID_CURSOR', 'Invalid cursor timestamp');
        }
        conditions.push(`(${col} ${op} ? OR (${col} = ? AND c.id ${op} ?))`);
        params.push(cursorDate, cursorDate, decodedCursor.id);
      }

      const [stdRows] = await pool.execute<ClaimQueryRow[]>(
        `SELECT ${CLAIM_SELECT_COLUMNS}
         ${CLAIM_BASE_JOINS}
         WHERE ${conditions.join(' AND ')}
         ORDER BY ${orderBySql}
         LIMIT ${fetchLimit}${isNumberedPage ? ` OFFSET ${offset}` : ''}`,
        params,
      );
      rows = stdRows;
    }

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const lastRow = pageRows[pageRows.length - 1];

    let nextCursor: string | null = null;
    if (hasMore && lastRow) {
      let v: string | null;
      if (query.sortBy === 'receivedAt') {
        v =
          lastRow.received_at instanceof Date
            ? lastRow.received_at.toISOString()
            : new Date(lastRow.received_at).toISOString();
      } else if (query.sortBy === 'acknowledgementDeadlineAt') {
        v =
          lastRow.acknowledgement_deadline_at instanceof Date
            ? lastRow.acknowledgement_deadline_at.toISOString()
            : new Date(lastRow.acknowledgement_deadline_at).toISOString();
      } else {
        v = lastRow.amount_claimed !== null ? String(lastRow.amount_claimed) : null;
      }

      nextCursor = encodeClaimCursor({
        sb: query.sortBy,
        sd: query.sortDir,
        v,
        id: lastRow.id,
      });
    }

    res.status(200).json({
      data: pageRows.map((row) => toClaimSummaryDto(row, auth.role, now)),
      nextCursor,
      hasMore,
      ...(isNumberedPage
        ? {
            pagination: {
              mode: 'page' as const,
              page: query.page!,
              pageSize: effectiveLimit,
              maxPage: 100,
              hasPrevious: query.page! > 1,
              hasNext: hasMore && query.page! < 100,
            },
          }
        : {}),
    });
  });

  // GET /api/v1/claims/:id — Full claim detail (tenant + Adjuster visibility 404, role-aware policy DOB redaction)
  router.get('/:id', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const claimId = String(req.params.id ?? '');
    const pool = getDbPool();

    const detail = await fetchClaimDetailForActor(pool, claimId, auth);
    if (!detail) {
      throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
    }

    res.status(200).json({ claim: detail });
  });

  // GET /api/v1/claims/:id/document — Stream original PDF from SeaweedFS/S3 (tenant + Adjuster visibility 404)
  router.get('/:id/document', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const claimId = String(req.params.id ?? '');
    const pool = getDbPool();
    const vis = buildClaimVisibilityWhere(auth, 'c');

    interface DocRow extends RowDataPacket {
      source_pdf_s3_key: string;
      source_pdf_filename: string;
    }

    const [rows] = await pool.execute<DocRow[]>(
      `SELECT c.source_pdf_s3_key, c.source_pdf_filename
       FROM claims c
       WHERE c.id = ? AND ${vis.sql}
       LIMIT 1`,
      [claimId, ...vis.params],
    );

    const doc = rows[0];
    if (!doc) {
      throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
    }

    const { stream, contentLength } = await getObjectStream(doc.source_pdf_s3_key);
    const safeFilename = sanitizePdfFilename(doc.source_pdf_filename);

    res.status(200);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${safeFilename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    if (contentLength !== undefined) {
      res.setHeader('Content-Length', String(contentLength));
    }

    stream.on('error', (streamErr) => {
      if (!res.headersSent) {
        res.status(502).json({
          error: {
            code: 'DOCUMENT_STREAM_ERROR',
            message: 'Failed to read PDF document from storage',
          },
        });
      } else {
        res.destroy(streamErr);
      }
    });

    stream.pipe(res);
  });

  // PATCH /api/v1/claims/:id — Edit extracted fields & link/unlink policy (HANDLER/ADMIN in REPORTED or INFORMATION_REQUESTED)
  router.patch('/:id', requireRoles('HANDLER', 'ADMIN'), async (req: Request, res: Response) => {
    const auth = req.auth!;
    const claimId = String(req.params.id ?? '');
    const input = patchClaimSchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      // Lock claim row inside tenant scope (cross-org -> 404)
      const [rows] = await conn.execute<ClaimQueryRow[]>(
        `SELECT ${CLAIM_SELECT_COLUMNS}
         ${CLAIM_BASE_JOINS}
         WHERE c.id = ? AND c.organisation_id = ?
         LIMIT 1
         FOR UPDATE OF c`,
        [claimId, auth.organisationId],
      );

      const current = rows[0];
      if (!current) {
        throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
      }

      // E2: Policy linking & field editing permitted only in REPORTED or INFORMATION_REQUESTED
      if (!EDITABLE_STATUSES.has(current.status)) {
        throw unprocessableEntity(
          'CLAIM_NOT_EDITABLE',
          `Claim fields and linked policy can only be edited while in REPORTED or INFORMATION_REQUESTED state (current: ${current.status})`,
        );
      }

      // E9: Validate optimistic lock version before applying changes
      if (Number(current.version) !== input.expectedVersion) {
        await conn.rollback();
        const latest = await fetchClaimDetailForActor(pool, claimId, auth);
        throw conflict(
          'VERSION_CONFLICT',
          'Claim was modified by another user. Reload the latest version and try again.',
          { currentClaim: latest },
        );
      }

      // Validate policyId belongs to the same organisation (cross-org policy -> 404)
      if (input.policyId !== undefined && input.policyId !== null) {
        const [policyRows] = await conn.execute<IdRow[]>(
          `SELECT id FROM policies WHERE id = ? AND organisation_id = ? LIMIT 1`,
          [input.policyId, auth.organisationId],
        );
        if (!policyRows[0]) {
          throw notFound('POLICY_NOT_FOUND', 'Policy not found');
        }
      }

      const setClauses: string[] = [];
      const values: Array<string | number | Date | null> = [];
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};

      if (input.policyId !== undefined && input.policyId !== current.policy_id) {
        before.policyId = current.policy_id;
        after.policyId = input.policyId;
        setClauses.push('policy_id = ?');
        values.push(input.policyId);
      }

      if (
        input.policyNumberValue !== undefined &&
        input.policyNumberValue !== current.policy_number_value
      ) {
        before.policyNumberValue = current.policy_number_value;
        after.policyNumberValue = input.policyNumberValue;
        setClauses.push('policy_number_value = ?');
        values.push(input.policyNumberValue);
      }

      if (
        input.policyholderNameValue !== undefined &&
        input.policyholderNameValue !== current.policyholder_name_value
      ) {
        before.policyholderNameValue = current.policyholder_name_value;
        after.policyholderNameValue = input.policyholderNameValue;
        setClauses.push('policyholder_name_value = ?');
        values.push(input.policyholderNameValue);
      }

      const currentIncidentDate = normalizeDateOnly(current.incident_date);
      if (input.incidentDate !== undefined && input.incidentDate !== currentIncidentDate) {
        before.incidentDate = currentIncidentDate;
        after.incidentDate = input.incidentDate;
        setClauses.push('incident_date = ?');
        values.push(input.incidentDate);
      }

      if (input.typeOfLoss !== undefined && input.typeOfLoss !== current.type_of_loss) {
        before.typeOfLoss = current.type_of_loss;
        after.typeOfLoss = input.typeOfLoss;
        setClauses.push('type_of_loss = ?');
        values.push(input.typeOfLoss);
      }

      const currentAmount = current.amount_claimed !== null ? String(current.amount_claimed) : null;
      if (input.amountClaimed !== undefined && input.amountClaimed !== currentAmount) {
        before.amountClaimed = currentAmount;
        after.amountClaimed = input.amountClaimed;
        setClauses.push('amount_claimed = ?');
        values.push(input.amountClaimed);
      }

      if (input.description !== undefined && input.description !== current.description) {
        before.description = current.description;
        after.description = input.description;
        setClauses.push('description = ?');
        values.push(input.description);
      }

      if (setClauses.length > 0) {
        const now = new Date();
        setClauses.push('version = version + 1', 'updated_at = ?');
        values.push(now, current.id, auth.organisationId, input.expectedVersion);

        const [result] = await conn.execute(
          `UPDATE claims
           SET ${setClauses.join(', ')}
           WHERE id = ? AND organisation_id = ? AND version = ?`,
          values,
        );

        const affectedRows = (result as { affectedRows?: number }).affectedRows ?? 0;
        if (affectedRows === 0) {
          await conn.rollback();
          const latest = await fetchClaimDetailForActor(pool, claimId, auth);
          throw conflict(
            'VERSION_CONFLICT',
            'Claim was modified by another user. Reload the latest version and try again.',
            { currentClaim: latest },
          );
        }

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'CLAIM',
          entityId: current.id,
          action: 'CLAIM_UPDATED',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: { before, after },
        });
      }

      const updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
      await conn.commit();

      if (setClauses.length > 0 && updatedDetail) {
        await emitClaimEvent('claim:updated', toRealtimeClaimPayload(updatedDetail, 'UPDATED'), {
          assessmentCycle: updatedDetail.assessmentCycle,
        });
      }

      res.status(200).json({ claim: updatedDetail });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  // ===========================================================================
  // M4.2 — 7-State Workflow Transitions & Admin Reassignment
  // ===========================================================================

  // POST /api/v1/claims/:id/acknowledge (HANDLER / ADMIN, REPORTED only, requires linked policy)
  router.post(
    '/:id/acknowledge',
    requireRoles('HANDLER', 'ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = acknowledgeClaimSchema.parse(req.body);
      const pool = getDbPool();
      const conn = await pool.getConnection();

      try {
        await conn.beginTransaction();

        const current = await lockClaimForWorkflow(conn, pool, claimId, auth, input.expectedVersion);

        if (current.status !== 'REPORTED') {
          throw unprocessableEntity(
            'INVALID_STATUS_TRANSITION',
            `Claim can only be acknowledged while in REPORTED state (current: ${current.status})`,
          );
        }

        if (!current.policy_id) {
          throw unprocessableEntity(
            'POLICY_REQUIRED',
            'A policy must be linked before acknowledging this claim',
          );
        }

        const [policyRows] = await conn.execute<PolicyForWorkflowRow[]>(
          `SELECT id, cover_type, excess_amount
           FROM policies
           WHERE id = ? AND organisation_id = ?
           LIMIT 1`,
          [current.policy_id, auth.organisationId],
        );
        const linkedPolicy = policyRows[0];
        if (!linkedPolicy) {
          throw unprocessableEntity(
            'POLICY_REQUIRED',
            'Linked policy could not be found in this organisation',
          );
        }

        const evaluation = await evaluateOrgRulesForClaim(
          conn,
          auth.organisationId,
          current,
          linkedPolicy.cover_type,
        );

        const now = new Date();

        if (evaluation.outcomeType === 'AUTO_DENY') {
          const [updateRes] = await conn.execute(
            `UPDATE claims
             SET status = 'DENIED',
                 acknowledged_at = ?,
                 acknowledged_by_user_id = ?,
                 matched_rule_id = ?,
                 matched_rule_name_snapshot = ?,
                 required_approvals_count = 0,
                 approver_group_type = NULL,
                 priority = NULL,
                 denied_reason = ?,
                 denied_by_user_id = NULL,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ? AND organisation_id = ? AND version = ?`,
            [
              now,
              auth.userId,
              evaluation.matchedRuleId,
              evaluation.matchedRuleNameSnapshot,
              evaluation.denyReason,
              now,
              current.id,
              auth.organisationId,
              input.expectedVersion,
            ],
          );

          if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
            await conn.rollback();
            const latest = await fetchClaimDetailForActor(pool, claimId, auth);
            throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
              currentClaim: latest,
            });
          }

          await writeAuditLog(conn, {
            organisationId: auth.organisationId,
            entityType: 'CLAIM',
            entityId: current.id,
            action: 'CLAIM_ACKNOWLEDGED_AUTO_DENIED',
            actorType: 'USER',
            actorUserId: auth.userId,
            changes: {
              before: { status: current.status },
              after: {
                status: 'DENIED',
                matchedRuleId: evaluation.matchedRuleId,
                matchedRuleNameSnapshot: evaluation.matchedRuleNameSnapshot,
                deniedReason: evaluation.denyReason,
              },
            },
          });
        } else {
          const nextCycle = 1;
          const [updateRes] = await conn.execute(
            `UPDATE claims
             SET status = 'IN_ASSESSMENT',
                 acknowledged_at = ?,
                 acknowledged_by_user_id = ?,
                 matched_rule_id = ?,
                 matched_rule_name_snapshot = ?,
                 required_approvals_count = ?,
                 approver_group_type = ?,
                 priority = ?,
                 assessment_cycle = ?,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ? AND organisation_id = ? AND version = ?`,
            [
              now,
              auth.userId,
              evaluation.matchedRuleId,
              evaluation.matchedRuleNameSnapshot,
              evaluation.requiredApprovalsCount,
              evaluation.approverGroupType,
              evaluation.priority,
              nextCycle,
              now,
              current.id,
              auth.organisationId,
              input.expectedVersion,
            ],
          );

          if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
            await conn.rollback();
            const latest = await fetchClaimDetailForActor(pool, claimId, auth);
            throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
              currentClaim: latest,
            });
          }

          const assignedIds =
            evaluation.approverGroupType === 'NAMED_USERS'
              ? await insertNamedApproverAssignments(
                  conn,
                  auth.organisationId,
                  current.id,
                  nextCycle,
                  evaluation.approverUserIds,
                  false,
                  null,
                  now,
                )
              : [];

          await writeAuditLog(conn, {
            organisationId: auth.organisationId,
            entityType: 'CLAIM',
            entityId: current.id,
            action: 'CLAIM_ACKNOWLEDGED',
            actorType: 'USER',
            actorUserId: auth.userId,
            changes: {
              before: { status: current.status },
              after: {
                status: 'IN_ASSESSMENT',
                assessmentCycle: nextCycle,
                matchedRuleId: evaluation.matchedRuleId,
                matchedRuleNameSnapshot: evaluation.matchedRuleNameSnapshot,
                requiredApprovalsCount: evaluation.requiredApprovalsCount,
                approverGroupType: evaluation.approverGroupType,
                priority: evaluation.priority,
                assignedApproverUserIds: assignedIds,
              },
            },
          });
        }

        const updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
        await conn.commit();

        if (evaluation.outcomeType === 'AUTO_DENY') {
          await enqueueEmailSafely({
            type: 'CLAIM_DENIED_OR_INFO_REQUESTED',
            organisationId: auth.organisationId,
            claimId: current.id,
            outcome: 'DENIED',
            reasonOrComment: evaluation.denyReason ?? 'Automatically denied by approval rule',
            matchedRuleName: evaluation.matchedRuleNameSnapshot,
          });
        } else {
          await enqueueEmailSafely({
            type: 'APPROVAL_REQUIRED',
            organisationId: auth.organisationId,
            claimId: current.id,
            assessmentCycle: 1,
            reason: 'ACKNOWLEDGED',
          });
        }

        if (updatedDetail) {
          await emitClaimEvent(
            'claim:updated',
            toRealtimeClaimPayload(
              updatedDetail,
              evaluation.outcomeType === 'AUTO_DENY' ? 'DENIED' : 'ACKNOWLEDGED',
            ),
            { assessmentCycle: updatedDetail.assessmentCycle },
          );
          await dispatchWebhookEventSafely({
            organisationId: auth.organisationId,
            eventType: 'claim.status_changed',
            data: {
              claimId: updatedDetail.id,
              claimReference: updatedDetail.claimReference,
              externalReference: updatedDetail.externalReference,
              previousStatus: current.status,
              status: updatedDetail.status,
              matchedRuleName: updatedDetail.matchedRuleNameSnapshot,
              deniedReason: updatedDetail.deniedReason,
              version: updatedDetail.version,
              updatedAt: updatedDetail.updatedAt,
            },
          });
        }

        res.status(200).json({ claim: updatedDetail });
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },
  );

  // POST /api/v1/claims/:id/settlement (Eligible approver-group member while IN_ASSESSMENT)
  router.post(
    '/:id/settlement',
    requireRoles('ADJUSTER', 'ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = setSettlementSchema.parse(req.body);
      const pool = getDbPool();
      const conn = await pool.getConnection();

      try {
        await conn.beginTransaction();

        const current = await lockClaimForWorkflow(conn, pool, claimId, auth, input.expectedVersion);

        if (current.status !== 'IN_ASSESSMENT') {
          throw unprocessableEntity(
            'INVALID_STATUS_TRANSITION',
            `Settlement amount can only be set while in IN_ASSESSMENT state (current: ${current.status})`,
          );
        }

        const eligible = await isActorInApproverGroup(conn, current, auth);
        if (!eligible) {
          throw forbidden(
            'NOT_ELIGIBLE_APPROVER',
            'You are not in the assigned approver group for this claim',
          );
        }

        const newMinor = toMinorUnits(input.settlementAmount);
        const currentMinor =
          current.settlement_amount !== null ? toMinorUnits(current.settlement_amount) : null;

        // E3: Re-submitting identical settlementAmount is a no-op (no approval invalidation)
        if (currentMinor !== null && currentMinor === newMinor) {
          const detail = await fetchClaimDetailForActor(conn, current.id, auth);
          await conn.commit();
          res.status(200).json({ claim: detail, invalidatedApprovalsCount: 0 });
          return;
        }

        const now = new Date();
        const cycle = Number(current.assessment_cycle);

        const [invRes] = await conn.execute(
          `UPDATE claim_approvals
           SET invalidated_at = ?, invalidation_reason = 'SETTLEMENT_AMOUNT_CHANGED'
           WHERE claim_id = ?
             AND organisation_id = ?
             AND assessment_cycle = ?
             AND invalidated_at IS NULL`,
          [now, current.id, auth.organisationId, cycle],
        );
        const invalidatedApprovalsCount =
          (invRes as { affectedRows?: number }).affectedRows ?? 0;

        const [updateRes] = await conn.execute(
          `UPDATE claims
           SET settlement_amount = ?,
               version = version + 1,
               updated_at = ?
           WHERE id = ? AND organisation_id = ? AND version = ?`,
          [input.settlementAmount, now, current.id, auth.organisationId, input.expectedVersion],
        );

        if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
          await conn.rollback();
          const latest = await fetchClaimDetailForActor(pool, claimId, auth);
          throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
            currentClaim: latest,
          });
        }

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'CLAIM',
          entityId: current.id,
          action: 'CLAIM_SETTLEMENT_UPDATED',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: {
            before: { settlementAmount: current.settlement_amount },
            after: {
              settlementAmount: input.settlementAmount,
              invalidatedApprovalsCount,
              assessmentCycle: cycle,
            },
          },
        });

        const updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
        await conn.commit();

        if (updatedDetail) {
          await emitClaimEvent(
            'claim:updated',
            toRealtimeClaimPayload(updatedDetail, 'SETTLEMENT_UPDATED'),
            { assessmentCycle: updatedDetail.assessmentCycle },
          );
        }

        res.status(200).json({ claim: updatedDetail, invalidatedApprovalsCount });
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },
  );

  // POST /api/v1/claims/:id/approve (Eligible approver-group member, strictly != acknowledger)
  router.post(
    '/:id/approve',
    requireRoles('ADJUSTER', 'ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = approveClaimSchema.parse(req.body);
      const pool = getDbPool();
      const conn = await pool.getConnection();

      try {
        await conn.beginTransaction();

        const current = await lockClaimForWorkflow(conn, pool, claimId, auth, input.expectedVersion);

        if (current.status !== 'IN_ASSESSMENT') {
          throw unprocessableEntity(
            'INVALID_STATUS_TRANSITION',
            `Claim can only be approved while in IN_ASSESSMENT state (current: ${current.status})`,
          );
        }

        // E4: Strict Approver != Acknowledger invariant (even for ADMIN & NAMED_USERS)
        if (current.acknowledged_by_user_id && auth.userId === current.acknowledged_by_user_id) {
          throw forbidden(
            'APPROVER_CANNOT_BE_ACKNOWLEDGER',
            'The user who acknowledged a claim cannot approve it',
          );
        }

        const eligible = await isActorInApproverGroup(conn, current, auth);
        if (!eligible) {
          throw forbidden(
            'NOT_ELIGIBLE_APPROVER',
            'You are not in the assigned approver group for this claim',
          );
        }

        // E3: Settlement amount must be set before approving
        if (current.settlement_amount === null) {
          throw unprocessableEntity(
            'SETTLEMENT_AMOUNT_REQUIRED',
            'Settlement amount must be set before approving this claim',
          );
        }

        const cycle = Number(current.assessment_cycle);

        // Block duplicate active approval by same user in current assessment cycle
        const [existingApprovals] = await conn.execute<IdRow[]>(
          `SELECT id
           FROM claim_approvals
           WHERE claim_id = ?
             AND organisation_id = ?
             AND assessment_cycle = ?
             AND approver_user_id = ?
             AND invalidated_at IS NULL
           LIMIT 1`,
          [current.id, auth.organisationId, cycle, auth.userId],
        );

        if (existingApprovals[0]) {
          throw conflict(
            'ALREADY_APPROVED_IN_CYCLE',
            'You have already approved this claim in the current assessment cycle',
          );
        }

        const now = new Date();
        const approvalId = generateUuidV7();

        try {
          await conn.execute(
            `INSERT INTO claim_approvals (
               id, organisation_id, claim_id, assessment_cycle, approver_user_id,
               settlement_amount_snapshot, comment, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              approvalId,
              auth.organisationId,
              current.id,
              cycle,
              auth.userId,
              current.settlement_amount,
              input.comment ?? null,
              now,
            ],
          );
        } catch (err: unknown) {
          if ((err as { code?: string }).code === 'ER_DUP_ENTRY') {
            throw conflict(
              'ALREADY_APPROVED_IN_CYCLE',
              'You have already approved this claim in the current assessment cycle',
            );
          }
          throw err;
        }

        await upsertDeciderHistory(conn, auth.organisationId, current.id, auth.userId, 'APPROVED', now);

        const [countRows] = await conn.execute<CountRow[]>(
          `SELECT COUNT(*) AS cnt
           FROM claim_approvals
           WHERE claim_id = ?
             AND organisation_id = ?
             AND assessment_cycle = ?
             AND invalidated_at IS NULL`,
          [current.id, auth.organisationId, cycle],
        );

        const activeApprovalCount = Number(countRows[0]?.cnt ?? 0);
        const requiredCount = Math.max(1, Number(current.required_approvals_count));

        if (activeApprovalCount >= requiredCount) {
          // E2 & E3: Snapshot linked policy excess_amount at approval time & compute minor-unit payable
          const [policyRows] = await conn.execute<PolicyForWorkflowRow[]>(
            `SELECT id, cover_type, excess_amount
             FROM policies
             WHERE id = ? AND organisation_id = ?
             LIMIT 1`,
            [current.policy_id, auth.organisationId],
          );
          const linkedPolicy = policyRows[0];
          if (!linkedPolicy) {
            throw unprocessableEntity(
              'POLICY_REQUIRED',
              'Linked policy could not be found in this organisation',
            );
          }

          const settlementMinor = toMinorUnits(current.settlement_amount);
          const excessMinor = toMinorUnits(linkedPolicy.excess_amount);
          const payableMinor = calculateAmountPayable(settlementMinor, excessMinor);

          const excessSnapshot = fromMinorUnits(excessMinor);
          const amountPayable = fromMinorUnits(payableMinor);

          const [updateRes] = await conn.execute(
            `UPDATE claims
             SET status = 'APPROVED',
                 excess_snapshot = ?,
                 amount_payable = ?,
                 approved_at = ?,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ? AND organisation_id = ? AND version = ?`,
            [
              excessSnapshot,
              amountPayable,
              now,
              now,
              current.id,
              auth.organisationId,
              input.expectedVersion,
            ],
          );

          if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
            await conn.rollback();
            const latest = await fetchClaimDetailForActor(pool, claimId, auth);
            throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
              currentClaim: latest,
            });
          }

          await writeAuditLog(conn, {
            organisationId: auth.organisationId,
            entityType: 'CLAIM',
            entityId: current.id,
            action: 'CLAIM_APPROVED',
            actorType: 'USER',
            actorUserId: auth.userId,
            changes: {
              before: { status: current.status },
              after: {
                status: 'APPROVED',
                assessmentCycle: cycle,
                approvalCount: activeApprovalCount,
                requiredApprovalsCount: requiredCount,
                settlementAmount: current.settlement_amount,
                excessSnapshot,
                amountPayable,
                comment: input.comment ?? null,
              },
            },
          });
        } else {
          const [updateRes] = await conn.execute(
            `UPDATE claims
             SET version = version + 1,
                 updated_at = ?
             WHERE id = ? AND organisation_id = ? AND version = ?`,
            [now, current.id, auth.organisationId, input.expectedVersion],
          );

          if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
            await conn.rollback();
            const latest = await fetchClaimDetailForActor(pool, claimId, auth);
            throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
              currentClaim: latest,
            });
          }

          await writeAuditLog(conn, {
            organisationId: auth.organisationId,
            entityType: 'CLAIM',
            entityId: current.id,
            action: 'CLAIM_APPROVAL_RECORDED',
            actorType: 'USER',
            actorUserId: auth.userId,
            changes: {
              before: { approvalCount: activeApprovalCount - 1 },
              after: {
                approvalCount: activeApprovalCount,
                requiredApprovalsCount: requiredCount,
                assessmentCycle: cycle,
                settlementAmount: current.settlement_amount,
                comment: input.comment ?? null,
              },
            },
          });
        }

        const updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
        await conn.commit();

        if (updatedDetail) {
          await emitClaimEvent(
            'claim:updated',
            toRealtimeClaimPayload(
              updatedDetail,
              updatedDetail.status === 'APPROVED' ? 'APPROVED' : 'APPROVAL_RECORDED',
            ),
            { assessmentCycle: updatedDetail.assessmentCycle },
          );
          if (updatedDetail.status === 'APPROVED') {
            await dispatchWebhookEventSafely({
              organisationId: auth.organisationId,
              eventType: 'claim.status_changed',
              data: {
                claimId: updatedDetail.id,
                claimReference: updatedDetail.claimReference,
                externalReference: updatedDetail.externalReference,
                previousStatus: current.status,
                status: updatedDetail.status,
                version: updatedDetail.version,
                updatedAt: updatedDetail.updatedAt,
              },
            });
            await dispatchWebhookEventSafely({
              organisationId: auth.organisationId,
              eventType: 'claim.approved',
              data: {
                claimId: updatedDetail.id,
                claimReference: updatedDetail.claimReference,
                externalReference: updatedDetail.externalReference,
                status: 'APPROVED',
                settlementAmount: updatedDetail.settlementAmount,
                excessSnapshot: updatedDetail.excessSnapshot,
                amountPayable: updatedDetail.amountPayable,
                approvedAt: updatedDetail.approvedAt,
                version: updatedDetail.version,
              },
            });
          }
        }

        res.status(200).json({ claim: updatedDetail });
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },
  );

  // POST /api/v1/claims/:id/deny (Eligible approver-group member while IN_ASSESSMENT -> final DENIED)
  router.post(
    '/:id/deny',
    requireRoles('ADJUSTER', 'ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = denyClaimSchema.parse(req.body);
      const pool = getDbPool();
      const conn = await pool.getConnection();

      try {
        await conn.beginTransaction();

        const current = await lockClaimForWorkflow(conn, pool, claimId, auth, input.expectedVersion);

        if (current.status !== 'IN_ASSESSMENT') {
          throw unprocessableEntity(
            'INVALID_STATUS_TRANSITION',
            `Claim can only be denied while in IN_ASSESSMENT state (current: ${current.status})`,
          );
        }

        const eligible = await isActorInApproverGroup(conn, current, auth);
        if (!eligible) {
          throw forbidden(
            'NOT_ELIGIBLE_APPROVER',
            'You are not in the assigned approver group for this claim',
          );
        }

        const now = new Date();
        const [updateRes] = await conn.execute(
          `UPDATE claims
           SET status = 'DENIED',
               denied_reason = ?,
               denied_by_user_id = ?,
               version = version + 1,
               updated_at = ?
           WHERE id = ? AND organisation_id = ? AND version = ?`,
          [input.reason, auth.userId, now, current.id, auth.organisationId, input.expectedVersion],
        );

        if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
          await conn.rollback();
          const latest = await fetchClaimDetailForActor(pool, claimId, auth);
          throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
            currentClaim: latest,
          });
        }

        await upsertDeciderHistory(conn, auth.organisationId, current.id, auth.userId, 'DENIED', now);

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'CLAIM',
          entityId: current.id,
          action: 'CLAIM_DENIED',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: {
            before: { status: current.status },
            after: {
              status: 'DENIED',
              deniedReason: input.reason,
              deniedByUserId: auth.userId,
            },
          },
        });

        const updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
        await conn.commit();

        await enqueueEmailSafely({
          type: 'CLAIM_DENIED_OR_INFO_REQUESTED',
          organisationId: auth.organisationId,
          claimId: current.id,
          outcome: 'DENIED',
          reasonOrComment: input.reason,
          actorUserName: auth.fullName,
        });

        if (updatedDetail) {
          await emitClaimEvent('claim:updated', toRealtimeClaimPayload(updatedDetail, 'DENIED'), {
            assessmentCycle: updatedDetail.assessmentCycle,
          });
          await dispatchWebhookEventSafely({
            organisationId: auth.organisationId,
            eventType: 'claim.status_changed',
            data: {
              claimId: updatedDetail.id,
              claimReference: updatedDetail.claimReference,
              externalReference: updatedDetail.externalReference,
              previousStatus: current.status,
              status: updatedDetail.status,
              deniedReason: updatedDetail.deniedReason,
              version: updatedDetail.version,
              updatedAt: updatedDetail.updatedAt,
            },
          });
        }

        res.status(200).json({ claim: updatedDetail });
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },
  );

  // POST /api/v1/claims/:id/request-info (Eligible approver-group member while IN_ASSESSMENT -> INFORMATION_REQUESTED)
  router.post(
    '/:id/request-info',
    requireRoles('ADJUSTER', 'ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = requestInfoSchema.parse(req.body);
      const pool = getDbPool();
      const conn = await pool.getConnection();

      try {
        await conn.beginTransaction();

        const current = await lockClaimForWorkflow(conn, pool, claimId, auth, input.expectedVersion);

        if (current.status !== 'IN_ASSESSMENT') {
          throw unprocessableEntity(
            'INVALID_STATUS_TRANSITION',
            `Information can only be requested while in IN_ASSESSMENT state (current: ${current.status})`,
          );
        }

        const eligible = await isActorInApproverGroup(conn, current, auth);
        if (!eligible) {
          throw forbidden(
            'NOT_ELIGIBLE_APPROVER',
            'You are not in the assigned approver group for this claim',
          );
        }

        const now = new Date();
        const commentId = generateUuidV7();

        await conn.execute(
          `INSERT INTO claim_comments (
             id, organisation_id, claim_id, author_user_id, comment_type, body, created_at
           ) VALUES (?, ?, ?, ?, 'INFO_REQUEST', ?, ?)`,
          [commentId, auth.organisationId, current.id, auth.userId, input.comment, now],
        );

        await upsertDeciderHistory(
          conn,
          auth.organisationId,
          current.id,
          auth.userId,
          'INFO_REQUESTED',
          now,
        );

        const [updateRes] = await conn.execute(
          `UPDATE claims
           SET status = 'INFORMATION_REQUESTED',
               version = version + 1,
               updated_at = ?
           WHERE id = ? AND organisation_id = ? AND version = ?`,
          [now, current.id, auth.organisationId, input.expectedVersion],
        );

        if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
          await conn.rollback();
          const latest = await fetchClaimDetailForActor(pool, claimId, auth);
          throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
            currentClaim: latest,
          });
        }

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'CLAIM',
          entityId: current.id,
          action: 'CLAIM_INFO_REQUESTED',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: {
            before: { status: current.status },
            after: {
              status: 'INFORMATION_REQUESTED',
              commentId,
              comment: input.comment,
            },
          },
        });

        const updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
        await conn.commit();

        await enqueueEmailSafely({
          type: 'CLAIM_DENIED_OR_INFO_REQUESTED',
          organisationId: auth.organisationId,
          claimId: current.id,
          outcome: 'INFORMATION_REQUESTED',
          reasonOrComment: input.comment,
          actorUserName: auth.fullName,
        });

        if (updatedDetail) {
          await emitClaimEvent(
            'claim:updated',
            toRealtimeClaimPayload(updatedDetail, 'INFO_REQUESTED'),
            { assessmentCycle: updatedDetail.assessmentCycle },
          );
          await dispatchWebhookEventSafely({
            organisationId: auth.organisationId,
            eventType: 'claim.status_changed',
            data: {
              claimId: updatedDetail.id,
              claimReference: updatedDetail.claimReference,
              externalReference: updatedDetail.externalReference,
              previousStatus: current.status,
              status: updatedDetail.status,
              version: updatedDetail.version,
              updatedAt: updatedDetail.updatedAt,
            },
          });
        }

        res.status(200).json({ claim: updatedDetail });
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },
  );

  // POST /api/v1/claims/:id/respond-info (HANDLER / ADMIN while INFORMATION_REQUESTED -> re-evaluate rules)
  router.post(
    '/:id/respond-info',
    requireRoles('HANDLER', 'ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = respondInfoSchema.parse(req.body);
      const pool = getDbPool();
      const conn = await pool.getConnection();

      try {
        await conn.beginTransaction();

        const current = await lockClaimForWorkflow(conn, pool, claimId, auth, input.expectedVersion);

        if (current.status !== 'INFORMATION_REQUESTED') {
          throw unprocessableEntity(
            'INVALID_STATUS_TRANSITION',
            `Can only respond to information request while in INFORMATION_REQUESTED state (current: ${current.status})`,
          );
        }

        if (!current.policy_id) {
          throw unprocessableEntity(
            'POLICY_REQUIRED',
            'A policy must be linked before returning this claim for assessment',
          );
        }

        const [policyRows] = await conn.execute<PolicyForWorkflowRow[]>(
          `SELECT id, cover_type, excess_amount
           FROM policies
           WHERE id = ? AND organisation_id = ?
           LIMIT 1`,
          [current.policy_id, auth.organisationId],
        );
        const linkedPolicy = policyRows[0];
        if (!linkedPolicy) {
          throw unprocessableEntity(
            'POLICY_REQUIRED',
            'Linked policy could not be found in this organisation',
          );
        }

        const now = new Date();
        const commentId = generateUuidV7();

        await conn.execute(
          `INSERT INTO claim_comments (
             id, organisation_id, claim_id, author_user_id, comment_type, body, created_at
           ) VALUES (?, ?, ?, ?, 'INFO_RESPONSE', ?, ?)`,
          [commentId, auth.organisationId, current.id, auth.userId, input.comment, now],
        );

        // E5: Single transaction — invalidate active prior-cycle approvals, increment cycle, clear settlement, re-evaluate rules
        const [invRes] = await conn.execute(
          `UPDATE claim_approvals
           SET invalidated_at = ?, invalidation_reason = 'INFO_REQUEST_RESUBMITTED'
           WHERE claim_id = ? AND organisation_id = ? AND invalidated_at IS NULL`,
          [now, current.id, auth.organisationId],
        );
        const invalidatedApprovalsCount =
          (invRes as { affectedRows?: number }).affectedRows ?? 0;

        const nextCycle = Number(current.assessment_cycle) + 1;

        const evaluation = await evaluateOrgRulesForClaim(
          conn,
          auth.organisationId,
          current,
          linkedPolicy.cover_type,
        );

        if (evaluation.outcomeType === 'AUTO_DENY') {
          const [updateRes] = await conn.execute(
            `UPDATE claims
             SET status = 'DENIED',
                 assessment_cycle = ?,
                 settlement_amount = NULL,
                 matched_rule_id = ?,
                 matched_rule_name_snapshot = ?,
                 required_approvals_count = 0,
                 approver_group_type = NULL,
                 priority = NULL,
                 denied_reason = ?,
                 denied_by_user_id = NULL,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ? AND organisation_id = ? AND version = ?`,
            [
              nextCycle,
              evaluation.matchedRuleId,
              evaluation.matchedRuleNameSnapshot,
              evaluation.denyReason,
              now,
              current.id,
              auth.organisationId,
              input.expectedVersion,
            ],
          );

          if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
            await conn.rollback();
            const latest = await fetchClaimDetailForActor(pool, claimId, auth);
            throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
              currentClaim: latest,
            });
          }

          await writeAuditLog(conn, {
            organisationId: auth.organisationId,
            entityType: 'CLAIM',
            entityId: current.id,
            action: 'CLAIM_INFO_RESPONDED_AUTO_DENIED',
            actorType: 'USER',
            actorUserId: auth.userId,
            changes: {
              before: {
                status: current.status,
                assessmentCycle: Number(current.assessment_cycle),
                settlementAmount: current.settlement_amount,
              },
              after: {
                status: 'DENIED',
                assessmentCycle: nextCycle,
                settlementAmount: null,
                invalidatedApprovalsCount,
                matchedRuleId: evaluation.matchedRuleId,
                matchedRuleNameSnapshot: evaluation.matchedRuleNameSnapshot,
                deniedReason: evaluation.denyReason,
                commentId,
                comment: input.comment,
              },
            },
          });
        } else {
          const [updateRes] = await conn.execute(
            `UPDATE claims
             SET status = 'IN_ASSESSMENT',
                 assessment_cycle = ?,
                 settlement_amount = NULL,
                 matched_rule_id = ?,
                 matched_rule_name_snapshot = ?,
                 required_approvals_count = ?,
                 approver_group_type = ?,
                 priority = ?,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ? AND organisation_id = ? AND version = ?`,
            [
              nextCycle,
              evaluation.matchedRuleId,
              evaluation.matchedRuleNameSnapshot,
              evaluation.requiredApprovalsCount,
              evaluation.approverGroupType,
              evaluation.priority,
              now,
              current.id,
              auth.organisationId,
              input.expectedVersion,
            ],
          );

          if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
            await conn.rollback();
            const latest = await fetchClaimDetailForActor(pool, claimId, auth);
            throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
              currentClaim: latest,
            });
          }

          const assignedIds =
            evaluation.approverGroupType === 'NAMED_USERS'
              ? await insertNamedApproverAssignments(
                  conn,
                  auth.organisationId,
                  current.id,
                  nextCycle,
                  evaluation.approverUserIds,
                  false,
                  null,
                  now,
                )
              : [];

          await writeAuditLog(conn, {
            organisationId: auth.organisationId,
            entityType: 'CLAIM',
            entityId: current.id,
            action: 'CLAIM_INFO_RESPONDED',
            actorType: 'USER',
            actorUserId: auth.userId,
            changes: {
              before: {
                status: current.status,
                assessmentCycle: Number(current.assessment_cycle),
                settlementAmount: current.settlement_amount,
              },
              after: {
                status: 'IN_ASSESSMENT',
                assessmentCycle: nextCycle,
                settlementAmount: null,
                invalidatedApprovalsCount,
                matchedRuleId: evaluation.matchedRuleId,
                matchedRuleNameSnapshot: evaluation.matchedRuleNameSnapshot,
                requiredApprovalsCount: evaluation.requiredApprovalsCount,
                approverGroupType: evaluation.approverGroupType,
                priority: evaluation.priority,
                assignedApproverUserIds: assignedIds,
                commentId,
                comment: input.comment,
              },
            },
          });
        }

        const updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
        await conn.commit();

        if (evaluation.outcomeType === 'AUTO_DENY') {
          await enqueueEmailSafely({
            type: 'CLAIM_DENIED_OR_INFO_REQUESTED',
            organisationId: auth.organisationId,
            claimId: current.id,
            outcome: 'DENIED',
            reasonOrComment: evaluation.denyReason ?? 'Automatically denied by approval rule',
            matchedRuleName: evaluation.matchedRuleNameSnapshot,
          });
        } else {
          await enqueueEmailSafely({
            type: 'APPROVAL_REQUIRED',
            organisationId: auth.organisationId,
            claimId: current.id,
            assessmentCycle: nextCycle,
            reason: 'INFO_RESPONDED',
          });
        }

        if (updatedDetail) {
          await emitClaimEvent(
            'claim:updated',
            toRealtimeClaimPayload(
              updatedDetail,
              evaluation.outcomeType === 'AUTO_DENY' ? 'DENIED' : 'INFO_RESPONDED',
            ),
            { assessmentCycle: updatedDetail.assessmentCycle },
          );
          await dispatchWebhookEventSafely({
            organisationId: auth.organisationId,
            eventType: 'claim.status_changed',
            data: {
              claimId: updatedDetail.id,
              claimReference: updatedDetail.claimReference,
              externalReference: updatedDetail.externalReference,
              previousStatus: current.status,
              status: updatedDetail.status,
              matchedRuleName: updatedDetail.matchedRuleNameSnapshot,
              deniedReason: updatedDetail.deniedReason,
              version: updatedDetail.version,
              updatedAt: updatedDetail.updatedAt,
            },
          });
        }

        res.status(200).json({ claim: updatedDetail });
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },
  );

  // POST /api/v1/claims/:id/reassign (ADMIN only while IN_ASSESSMENT -> NAMED_USERS, preserves valid approvals)
  router.post(
    '/:id/reassign',
    requireRoles('ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = reassignApproversSchema.parse(req.body);
      const pool = getDbPool();
      const conn = await pool.getConnection();

      try {
        await conn.beginTransaction();

        const current = await lockClaimForWorkflow(conn, pool, claimId, auth, input.expectedVersion);

        if (current.status !== 'IN_ASSESSMENT') {
          throw unprocessableEntity(
            'INVALID_STATUS_TRANSITION',
            `Approvers can only be reassigned while in IN_ASSESSMENT state (current: ${current.status})`,
          );
        }

        // E7: Reject if approverUserIds includes acknowledged_by_user_id
        if (
          current.acknowledged_by_user_id &&
          input.approverUserIds.includes(current.acknowledged_by_user_id)
        ) {
          throw badRequest(
            'INVALID_REASSIGNMENT_TARGET',
            'Cannot assign the user who acknowledged this claim as an approver',
          );
        }

        // Validate every target user is active ADJUSTER or ADMIN in this organisation
        const placeholders = input.approverUserIds.map(() => '?').join(', ');
        const [targetUsers] = await conn.execute<UserRoleActiveRow[]>(
          `SELECT id, role, is_active
           FROM users
           WHERE organisation_id = ?
             AND id IN (${placeholders})
             AND is_active = 1
             AND role IN ('ADJUSTER', 'ADMIN')`,
          [auth.organisationId, ...input.approverUserIds],
        );

        if (targetUsers.length !== input.approverUserIds.length) {
          throw badRequest(
            'INVALID_REASSIGNMENT_TARGET',
            'All reassigned approvers must be active Adjuster or Admin users in this organisation',
          );
        }

        const cycle = Number(current.assessment_cycle);
        const requiredCount = Math.max(1, Number(current.required_approvals_count));

        // E7: Preserve valid current-cycle approvals and verify eligibleNewApprovers + preservedValidApprovals >= required_approvals_count
        const [activeApprovalRows] = await conn.execute<ApproverUserIdRow[]>(
          `SELECT approver_user_id
           FROM claim_approvals
           WHERE claim_id = ?
             AND organisation_id = ?
             AND assessment_cycle = ?
             AND invalidated_at IS NULL`,
          [current.id, auth.organisationId, cycle],
        );

        const preservedApproverIds = new Set(activeApprovalRows.map((r) => r.approver_user_id));
        const preservedValidApprovals = preservedApproverIds.size;
        const eligibleNewApprovers = input.approverUserIds.filter(
          (uid) => !preservedApproverIds.has(uid),
        ).length;

        if (eligibleNewApprovers + preservedValidApprovals < requiredCount) {
          throw badRequest(
            'INSUFFICIENT_APPROVERS',
            `This claim requires ${requiredCount} approval(s), with ${preservedValidApprovals} already preserved; assign at least ${Math.max(0, requiredCount - preservedValidApprovals)} additional eligible approver(s)`,
          );
        }

        const [prevAssignedRows] = await conn.execute<AssignedUserIdRow[]>(
          `SELECT user_id
           FROM claim_approver_assignments
           WHERE claim_id = ? AND organisation_id = ? AND assessment_cycle = ?`,
          [current.id, auth.organisationId, cycle],
        );
        const previousAssignedIds = prevAssignedRows.map((r) => r.user_id);

        const now = new Date();

        // Replace current-cycle assignments with the reassigned NAMED_USERS
        await conn.execute(
          `DELETE FROM claim_approver_assignments
           WHERE claim_id = ? AND organisation_id = ? AND assessment_cycle = ?`,
          [current.id, auth.organisationId, cycle],
        );

        await insertNamedApproverAssignments(
          conn,
          auth.organisationId,
          current.id,
          cycle,
          input.approverUserIds,
          true,
          auth.userId,
          now,
        );

        const [updateRes] = await conn.execute(
          `UPDATE claims
           SET approver_group_type = 'NAMED_USERS',
               version = version + 1,
               updated_at = ?
           WHERE id = ? AND organisation_id = ? AND version = ?`,
          [now, current.id, auth.organisationId, input.expectedVersion],
        );

        if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
          await conn.rollback();
          const latest = await fetchClaimDetailForActor(pool, claimId, auth);
          throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
            currentClaim: latest,
          });
        }

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'CLAIM',
          entityId: current.id,
          action: 'CLAIM_APPROVERS_REASSIGNED',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: {
            before: {
              approverGroupType: current.approver_group_type,
              assignedApproverUserIds: previousAssignedIds,
            },
            after: {
              approverGroupType: 'NAMED_USERS',
              assignedApproverUserIds: input.approverUserIds,
              preservedValidApprovals,
            },
          },
        });

        const updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
        await conn.commit();

        const newlyAssigned = input.approverUserIds.filter(
          (uid) => !previousAssignedIds.includes(uid) && !preservedApproverIds.has(uid),
        );
        const fallbackTargets = input.approverUserIds.filter(
          (uid) => !preservedApproverIds.has(uid),
        );
        const targetUserIds = newlyAssigned.length > 0 ? newlyAssigned : fallbackTargets;

        if (targetUserIds.length > 0) {
          await enqueueEmailSafely({
            type: 'APPROVAL_REQUIRED',
            organisationId: auth.organisationId,
            claimId: current.id,
            assessmentCycle: cycle,
            reason: 'REASSIGNED',
            targetUserIds,
          });
        }

        if (updatedDetail) {
          await emitClaimEvent(
            'claim:updated',
            toRealtimeClaimPayload(updatedDetail, 'REASSIGNED'),
            {
              assessmentCycle: updatedDetail.assessmentCycle,
              extraTargetUserIds: [...previousAssignedIds, ...input.approverUserIds],
            },
          );
        }

        res.status(200).json({ claim: updatedDetail });
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },
  );

  // ===========================================================================
  // M5.1 — Payments Ledger (SELECT ... FOR UPDATE) & Zero-Payable Settle
  // ===========================================================================

  // POST /api/v1/claims/:id/payments (ADMIN only in App API; expectedVersion 409 + FOR UPDATE)
  router.post(
    '/:id/payments',
    requireRoles('ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = recordPaymentSchema.parse(req.body);
      const pool = getDbPool();

      const result = await recordClaimPayment({
        organisationId: auth.organisationId,
        claimId,
        amount: input.amount,
        paymentReference: input.paymentReference,
        paymentDate: input.paymentDate,
        expectedVersion: input.expectedVersion,
        actorType: 'USER',
        actorUserId: auth.userId,
        actorUserName: auth.fullName,
        loadLatestClaimOnConflict: () => fetchClaimDetailForActor(pool, claimId, auth),
      });

      const updatedDetail = await fetchClaimDetailForActor(pool, claimId, auth);
      res.status(201).json({
        payment: result.payment,
        claim: updatedDetail,
      });
    },
  );

  // POST /api/v1/claims/:id/settle (ADMIN only; APPROVED with amountPayable === 0.00 -> SETTLED)
  router.post(
    '/:id/settle',
    requireRoles('ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = settleClaimSchema.parse(req.body);
      const pool = getDbPool();
      const conn = await pool.getConnection();

      try {
        await conn.beginTransaction();

        const current = await lockClaimForWorkflow(conn, pool, claimId, auth, input.expectedVersion);

        if (current.status !== 'APPROVED') {
          throw unprocessableEntity(
            'INVALID_STATUS_TRANSITION',
            `Zero-payable settle is only permitted for APPROVED claims (current: ${current.status})`,
          );
        }

        const payableMinor =
          current.amount_payable !== null ? toMinorUnits(current.amount_payable) : null;
        if (payableMinor === null || payableMinor !== 0) {
          throw unprocessableEntity(
            'CANNOT_SETTLE_NONZERO_PAYABLE',
            'Direct settle is only permitted when amount payable is 0.00; record a payment instead',
          );
        }

        const now = new Date();
        const [updateRes] = await conn.execute(
          `UPDATE claims
           SET status = 'SETTLED',
               settled_at = ?,
               version = version + 1,
               updated_at = ?
           WHERE id = ? AND organisation_id = ? AND version = ?`,
          [now, now, current.id, auth.organisationId, input.expectedVersion],
        );

        if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
          await conn.rollback();
          const latest = await fetchClaimDetailForActor(pool, claimId, auth);
          throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
            currentClaim: latest,
          });
        }

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'CLAIM',
          entityId: current.id,
          action: 'CLAIM_SETTLED_ZERO_PAYABLE',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: {
            before: { status: current.status, settledAt: null },
            after: {
              status: 'SETTLED',
              settledAt: now.toISOString(),
              amountPayable: '0.00',
              totalPaid: String(current.total_paid),
            },
          },
        });

        const updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
        await conn.commit();

        if (updatedDetail) {
          await emitClaimEvent('claim:updated', toRealtimeClaimPayload(updatedDetail, 'SETTLED'), {
            assessmentCycle: updatedDetail.assessmentCycle,
          });
          await dispatchWebhookEventSafely({
            organisationId: auth.organisationId,
            eventType: 'claim.status_changed',
            data: {
              claimId: updatedDetail.id,
              claimReference: updatedDetail.claimReference,
              externalReference: updatedDetail.externalReference,
              previousStatus: current.status,
              status: updatedDetail.status,
              totalPaid: updatedDetail.totalPaid,
              amountPayable: updatedDetail.amountPayable,
              settledAt: updatedDetail.settledAt,
              version: updatedDetail.version,
              updatedAt: updatedDetail.updatedAt,
            },
          });
        }

        res.status(200).json({ claim: updatedDetail });
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },
  );

  // POST /api/v1/claims/:id/retry-extraction (ADMIN only — resets FAILED -> PENDING & re-enqueues BullMQ job)
  router.post(
    '/:id/retry-extraction',
    requireRoles('ADMIN'),
    async (req: Request, res: Response) => {
      const auth = req.auth!;
      const claimId = String(req.params.id ?? '');
      const input = retryExtractionSchema.parse(req.body ?? {});
      const pool = getDbPool();

      // 1. Pre-check claim existence (cross-org 404), FAILED status, and S3 object presence outside DB lock
      const [preRows] = await pool.execute<ClaimExtractionCheckRow[]>(
        `SELECT id, organisation_id, extraction_status, extraction_error, source_pdf_s3_key, version
         FROM claims
         WHERE id = ? AND organisation_id = ?
         LIMIT 1`,
        [claimId, auth.organisationId],
      );

      const preClaim = preRows[0];
      if (!preClaim) {
        throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
      }

      if (input.expectedVersion !== undefined && Number(preClaim.version) !== input.expectedVersion) {
        const latest = await fetchClaimDetailForActor(pool, claimId, auth);
        throw conflict(
          'VERSION_CONFLICT',
          'Claim was modified by another user. Reload the latest version and try again.',
          { currentClaim: latest },
        );
      }

      if (preClaim.extraction_status !== 'FAILED') {
        throw unprocessableEntity(
          'EXTRACTION_NOT_FAILED',
          `PDF extraction retry is only permitted when extraction status is FAILED (current: ${preClaim.extraction_status})`,
        );
      }

      const objectExists = await headObjectExists(preClaim.source_pdf_s3_key);
      if (!objectExists) {
        throw unprocessableEntity(
          'SOURCE_PDF_MISSING',
          'Original claim PDF object is missing from S3 storage and cannot be re-extracted',
        );
      }

      // 2. Atomically lock claim row, reset FAILED -> PENDING, increment version, and write audit log
      const conn = await pool.getConnection();
      let newVersion = 0;
      let s3Key = preClaim.source_pdf_s3_key;
      let updatedDetail: ClaimDetailDto | null = null;

      try {
        await conn.beginTransaction();

        const [lockedRows] = await conn.execute<ClaimExtractionCheckRow[]>(
          `SELECT id, organisation_id, extraction_status, extraction_error, source_pdf_s3_key, version
           FROM claims
           WHERE id = ? AND organisation_id = ?
           LIMIT 1
           FOR UPDATE`,
          [claimId, auth.organisationId],
        );

        const current = lockedRows[0];
        if (!current) {
          throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
        }

        const targetVersion = input.expectedVersion ?? Number(current.version);
        if (Number(current.version) !== targetVersion) {
          await conn.rollback();
          const latest = await fetchClaimDetailForActor(pool, claimId, auth);
          throw conflict(
            'VERSION_CONFLICT',
            'Claim was modified by another user. Reload the latest version and try again.',
            { currentClaim: latest },
          );
        }

        if (current.extraction_status !== 'FAILED') {
          throw unprocessableEntity(
            'EXTRACTION_NOT_FAILED',
            `PDF extraction retry is only permitted when extraction status is FAILED (current: ${current.extraction_status})`,
          );
        }

        const now = new Date();
        const [updateRes] = await conn.execute(
          `UPDATE claims
           SET extraction_status = 'PENDING',
               extraction_error = NULL,
               version = version + 1,
               updated_at = ?
           WHERE id = ? AND organisation_id = ? AND extraction_status = 'FAILED' AND version = ?`,
          [now, current.id, auth.organisationId, targetVersion],
        );

        if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
          await conn.rollback();
          const latest = await fetchClaimDetailForActor(pool, claimId, auth);
          throw conflict('VERSION_CONFLICT', 'Claim was modified by another user.', {
            currentClaim: latest,
          });
        }

        newVersion = targetVersion + 1;
        s3Key = current.source_pdf_s3_key;

        await writeAuditLog(conn, {
          organisationId: auth.organisationId,
          entityType: 'CLAIM',
          entityId: current.id,
          action: 'CLAIM_EXTRACTION_RETRIED',
          actorType: 'USER',
          actorUserId: auth.userId,
          changes: {
            before: {
              extractionStatus: 'FAILED',
              extractionError: current.extraction_error,
            },
            after: {
              extractionStatus: 'PENDING',
              extractionError: null,
            },
          },
        });

        updatedDetail = await fetchClaimDetailForActor(conn, current.id, auth);
        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }

      // 3. Enqueue fresh BullMQ job with version-scoped jobId to avoid BullMQ retained failed-job dedup
      try {
        await enqueuePdfExtractionJob(
          {
            claimId,
            organisationId: auth.organisationId,
            s3Key,
          },
          { jobId: `pdf-extract-${claimId}-v${newVersion}` },
        );
      } catch (err) {
        const message =
          err instanceof Error ? err.message.slice(0, 500) : 'Failed to enqueue PDF extraction retry';
        await pool.execute(
          `UPDATE claims
           SET extraction_status = 'FAILED', extraction_error = ?, updated_at = ?
           WHERE id = ? AND organisation_id = ?`,
          [message, new Date(), claimId, auth.organisationId],
        );
        throw err;
      }

      if (updatedDetail) {
        await emitClaimEvent(
          'claim:updated',
          toRealtimeClaimPayload(updatedDetail, 'EXTRACTION_RETRIED'),
          { assessmentCycle: updatedDetail.assessmentCycle },
        );
      }

      res.status(202).json({ claim: updatedDetail });
    },
  );

  // ===========================================================================
  // DEF-5 — Claim Comments with @mentions & Scoped Mentionable User Directory
  // ===========================================================================

  // GET /api/v1/claims/:id/mentionable-users?q= — Claim-scoped active org users for @ autocomplete
  // Keeps /api/v1/users strictly ADMIN-only while preventing cross-org/DOB leakage.
  router.get('/:id/mentionable-users', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const claimId = String(req.params.id ?? '');
    const query = mentionableUsersQuerySchema.parse(req.query);
    const pool = getDbPool();
    const vis = buildClaimVisibilityWhere(auth, 'c');

    const [claimRows] = await pool.execute<ClaimVisibilityMetadataRow[]>(
      `SELECT c.id, c.organisation_id, c.claim_reference, c.status,
              c.acknowledged_by_user_id, c.approver_group_type, c.assessment_cycle
       FROM claims c
       WHERE c.id = ? AND ${vis.sql}
       LIMIT 1`,
      [claimId, ...vis.params],
    );

    const claim = claimRows[0];
    if (!claim) {
      throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
    }

    const userConds: string[] = ['organisation_id = ?', 'is_active = 1'];
    const userParams: string[] = [auth.organisationId];

    if (query.q !== undefined) {
      const escaped = query.q.replace(/[\\%_]/g, '\\$&');
      const pattern = `%${escaped}%`;
      userConds.push('(full_name LIKE ? ESCAPE "\\\\" OR email LIKE ? ESCAPE "\\\\")');
      userParams.push(pattern, pattern);
    }

    const [[userRows], accessSets] = await Promise.all([
      pool.execute<ActiveOrgUserRow[]>(
        `SELECT id, full_name, email, role
         FROM users
         WHERE ${userConds.join(' AND ')}
         ORDER BY full_name ASC, id ASC
         LIMIT 50`,
        userParams,
      ),
      loadClaimAdjusterAccessSets(pool, claim),
    ]);

    const mapped: MentionableUserDto[] = userRows.map((u) => ({
      id: u.id,
      fullName: u.full_name,
      email: u.email,
      role: u.role,
      canViewClaim: canUserViewClaimMetadata(claim, { id: u.id, role: u.role }, accessSets),
    }));

    // For ADJUSTER callers, return only teammates who can view this claim; for HANDLER/ADMIN,
    // return active org users with canViewClaim so UI can clearly indicate non-accessible Adjusters.
    const filtered =
      auth.role === 'ADJUSTER' ? mapped.filter((u) => u.canViewClaim) : mapped;

    res.status(200).json({ data: filtered.slice(0, 20) });
  });

  // GET /api/v1/claims/:id/comments — List all claim comments + resolved mentions (tenant & Adjuster visibility 404)
  router.get('/:id/comments', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const claimId = String(req.params.id ?? '');
    const pool = getDbPool();
    const vis = buildClaimVisibilityWhere(auth, 'c');

    const [claimRows] = await pool.execute<IdRow[]>(
      `SELECT c.id
       FROM claims c
       WHERE c.id = ? AND ${vis.sql}
       LIMIT 1`,
      [claimId, ...vis.params],
    );

    if (!claimRows[0]) {
      throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
    }

    const comments = await loadClaimCommentsWithMentions(pool, auth.organisationId, claimId);
    res.status(200).json({ data: comments });
  });

  // POST /api/v1/claims/:id/comments — Append a NOTE comment with deterministic @mentions,
  // Adjuster visibility guard (no claim-data email leakage), DOB-free audit log, Mailpit email & Socket.IO push
  router.post('/:id/comments', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const claimId = String(req.params.id ?? '');
    const input = createClaimCommentSchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    let createdComment: ClaimCommentDto | null = null;
    let excludedMentions: ExcludedMentionDto[] = [];
    let notifiableMentionUserIds: string[] = [];
    let realtimeSummary: ClaimSummaryDto | null = null;
    let commentId = '';

    try {
      await conn.beginTransaction();

      const vis = buildClaimVisibilityWhere(auth, 'c');
      const [claimRows] = await conn.execute<ClaimQueryRow[]>(
        `SELECT ${CLAIM_SELECT_COLUMNS}
         ${CLAIM_BASE_JOINS}
         WHERE c.id = ? AND ${vis.sql}
         LIMIT 1`,
        [claimId, ...vis.params],
      );

      const claim = claimRows[0];
      if (!claim) {
        throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
      }

      // Load active org users to validate explicit mentionedUserIds and parse @email / @Full Name tokens
      const [orgUserRows] = await conn.execute<ActiveOrgUserRow[]>(
        `SELECT id, full_name, email, role
         FROM users
         WHERE organisation_id = ? AND is_active = 1
         ORDER BY full_name ASC, id ASC`,
        [auth.organisationId],
      );

      const activeOrgUsers: ActiveOrgUserForMention[] = orgUserRows.map((u) => ({
        id: u.id,
        fullName: u.full_name,
        email: u.email,
        role: u.role,
      }));
      const activeUserMap = new Map(activeOrgUsers.map((u) => [u.id, u]));

      // Uniform 400 if any explicitly supplied mentionedUserId is inactive, missing, or cross-org
      for (const uid of input.mentionedUserIds) {
        if (!activeUserMap.has(uid)) {
          throw badRequest(
            'INVALID_MENTIONED_USER',
            'One or more mentioned users are not active members of this organisation',
          );
        }
      }

      const textMentionedIds = extractMentionedUsersFromText(input.body, activeOrgUsers);
      const allCandidateMentionIds = Array.from(
        new Set([...input.mentionedUserIds, ...textMentionedIds]),
      );

      const accessSets =
        allCandidateMentionIds.length > 0
          ? await loadClaimAdjusterAccessSets(conn, {
              id: claim.id,
              organisation_id: claim.organisation_id,
              claim_reference: claim.claim_reference,
              status: claim.status,
              acknowledged_by_user_id: claim.acknowledged_by_user_id,
              approver_group_type: claim.approver_group_type,
              assessment_cycle: Number(claim.assessment_cycle),
            })
          : { assignedSet: new Set<string>(), deciderSet: new Set<string>() };

      const visibleMentionUsers: ActiveOrgUserForMention[] = [];
      excludedMentions = [];

      for (const uid of allCandidateMentionIds) {
        const target = activeUserMap.get(uid);
        if (!target) continue;
        const canView = canUserViewClaimMetadata(
          {
            id: claim.id,
            organisation_id: claim.organisation_id,
            claim_reference: claim.claim_reference,
            status: claim.status,
            acknowledged_by_user_id: claim.acknowledged_by_user_id,
            approver_group_type: claim.approver_group_type,
            assessment_cycle: Number(claim.assessment_cycle),
          },
          target,
          accessSets,
        );
        if (!canView) {
          excludedMentions.push({
            userId: target.id,
            fullName: target.fullName,
            email: target.email,
            role: target.role,
            reason: 'NO_CLAIM_VISIBILITY',
          });
        } else {
          visibleMentionUsers.push(target);
        }
      }

      commentId = generateUuidV7();
      const now = new Date();

      await conn.execute(
        `INSERT INTO claim_comments (
           id, organisation_id, claim_id, author_user_id, comment_type, body, created_at
         ) VALUES (?, ?, ?, ?, 'NOTE', ?, ?)`,
        [commentId, auth.organisationId, claim.id, auth.userId, input.body, now],
      );

      for (const mentioned of visibleMentionUsers) {
        await conn.execute(
          `INSERT INTO claim_comment_mentions (
             comment_id, organisation_id, claim_id, mentioned_user_id, created_at
           ) VALUES (?, ?, ?, ?, ?)`,
          [commentId, auth.organisationId, claim.id, mentioned.id, now],
        );
      }

      const storedMentionIds = visibleMentionUsers.map((u) => u.id);
      notifiableMentionUserIds = storedMentionIds.filter((uid) => uid !== auth.userId);

      // Strictly DOB-free audit log entry; appending a NOTE does not bump claims.version (avoids false 409s)
      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'CLAIM',
        entityId: claim.id,
        action: 'CLAIM_COMMENT_ADDED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: null,
          after: {
            commentId,
            commentType: 'NOTE',
            bodyPreview: input.body.length > 200 ? `${input.body.slice(0, 200)}…` : input.body,
            mentionedUserIds: storedMentionIds,
          },
        },
      });

      createdComment = {
        id: commentId,
        commentType: 'NOTE',
        authorUserId: auth.userId,
        authorName: auth.fullName,
        authorRole: auth.role,
        body: input.body,
        mentions: visibleMentionUsers.map((u) => ({
          userId: u.id,
          fullName: u.fullName,
          email: u.email,
          role: u.role,
        })),
        createdAt: now.toISOString(),
      };

      realtimeSummary = toClaimSummaryDto(claim, auth.role);
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    if (notifiableMentionUserIds.length > 0) {
      await enqueueEmailSafely({
        type: 'CLAIM_COMMENT_MENTION',
        organisationId: auth.organisationId,
        claimId,
        commentId,
        authorUserId: auth.userId,
        authorUserName: auth.fullName,
        authorRole: auth.role,
        commentBody: input.body,
        mentionedUserIds: notifiableMentionUserIds,
      });
    }

    if (realtimeSummary) {
      await emitClaimEvent('claim:updated', toRealtimeClaimPayload(realtimeSummary, 'COMMENT_ADDED'), {
        assessmentCycle: realtimeSummary.assessmentCycle,
      });
    }

    res.status(201).json({
      comment: createdComment,
      excludedMentions,
    });
  });

  return router;
}
