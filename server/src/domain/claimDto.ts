import type {
  ActorType,
  ApproverGroupType,
  ClaimPriority,
  ClaimStatus,
  CommentType,
  CoverType,
  ExtractionStatus,
  TypeOfLoss,
  UserRole,
} from './enums.js';
import type { ClaimCommentMentionDto } from './mentions.js';
import { toPolicyDto, type PolicyDto, type PolicyRow } from './policyDto.js';

export type ExtractedFieldSource = 'LABELLED' | 'UNLABELLED' | 'INFERRED' | 'FALLBACK' | 'MISSING';

export interface ExtractedFieldResult<T> {
  value: T | null;
  confidence: number;
  source: ExtractedFieldSource;
}

export interface ExtractedFieldsJson {
  policyNumber: ExtractedFieldResult<string>;
  policyholderName: ExtractedFieldResult<string>;
  dateOfIncident: ExtractedFieldResult<string>;
  typeOfLoss: ExtractedFieldResult<TypeOfLoss>;
  amountClaimed: ExtractedFieldResult<string>;
  description: ExtractedFieldResult<string>;
  warnings: string[];
  meta: {
    pageCount: number;
    extractorVersion: string;
  };
}

export interface ClaimJoinedRow {
  id: string;
  organisation_id: string;
  claim_reference: string;
  external_reference: string | null;
  policy_id: string | null;
  status: ClaimStatus;
  priority: ClaimPriority | null;
  received_at: Date | string;
  acknowledgement_deadline_at: Date | string;
  acknowledged_at: Date | string | null;
  acknowledged_by_user_id: string | null;
  overdue_notified_at: Date | string | null;
  source_pdf_s3_key: string;
  source_pdf_filename: string;
  source_pdf_size_bytes: number;
  extraction_status: ExtractionStatus;
  extraction_error: string | null;
  extracted_text: string | null;
  extracted_fields_json: string | ExtractedFieldsJson | null;
  policy_number_value: string | null;
  policyholder_name_value: string | null;
  incident_date: Date | string | null;
  type_of_loss: TypeOfLoss | null;
  amount_claimed: string | null;
  description: string | null;
  matched_rule_id: string | null;
  matched_rule_name_snapshot: string | null;
  required_approvals_count: number;
  approver_group_type: ApproverGroupType | null;
  assessment_cycle: number;
  settlement_amount: string | null;
  excess_snapshot: string | null;
  amount_payable: string | null;
  total_paid: string;
  approved_at: Date | string | null;
  denied_reason: string | null;
  denied_by_user_id: string | null;
  settled_at: Date | string | null;
  version: number;
  created_by_type: 'USER' | 'API_KEY';
  created_by_user_id: string | null;
  created_by_api_key_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;

  // Optional joined user display names
  ack_user_name?: string | null;
  denied_user_name?: string | null;

  // Optional joined policy columns (aliased p_*)
  p_id?: string | null;
  p_organisation_id?: string | null;
  p_policy_number?: string | null;
  p_policyholder_name?: string | null;
  p_policyholder_dob?: Date | string | null;
  p_cover_type?: CoverType | null;
  p_excess_amount?: string | null;
  p_created_by_user_id?: string | null;
  p_created_at?: Date | string | null;
  p_updated_at?: Date | string | null;
}

export interface ClaimAuditRow {
  id: string;
  action: string;
  actor_type: ActorType;
  actor_user_id: string | null;
  actor_api_key_id: string | null;
  actor_user_name: string | null;
  actor_api_key_name?: string | null;
  actor_api_key_prefix?: string | null;
  changes_json: string | Record<string, unknown>;
  created_at: Date | string;
}

export interface ClaimAuditEntryDto {
  id: string;
  action: string;
  actorType: ActorType;
  actorUserId: string | null;
  actorApiKeyId: string | null;
  actorUserName: string | null;
  actorApiKeyName: string | null;
  actorApiKeyPrefix: string | null;
  changes: Record<string, unknown>;
  createdAt: string;
}

export interface ClaimApprovalRow {
  id: string;
  assessment_cycle: number;
  approver_user_id: string;
  approver_name: string;
  approver_email: string;
  approver_role: UserRole;
  settlement_amount_snapshot: string;
  comment: string | null;
  invalidated_at: Date | string | null;
  invalidation_reason: string | null;
  created_at: Date | string;
}

export interface ClaimApprovalDto {
  id: string;
  assessmentCycle: number;
  approverUserId: string;
  approverName: string;
  approverEmail: string;
  approverRole: UserRole;
  settlementAmountSnapshot: string;
  comment: string | null;
  invalidatedAt: string | null;
  invalidationReason: string | null;
  isActive: boolean;
  createdAt: string;
}

export interface ClaimAssignedApproverRow {
  user_id: string;
  full_name: string;
  email: string;
  role: UserRole;
  is_active: number | boolean;
  is_reassigned: number | boolean;
  assigned_by_user_id: string | null;
  created_at: Date | string;
}

export interface ClaimAssignedApproverDto {
  userId: string;
  fullName: string;
  email: string;
  role: UserRole;
  isActive: boolean;
  isReassigned: boolean;
  assignedByUserId: string | null;
  createdAt: string;
}

export interface ClaimCommentRow {
  id: string;
  comment_type: CommentType;
  author_user_id: string;
  author_name: string;
  author_role: UserRole;
  body: string;
  created_at: Date | string;
}

export interface ClaimCommentMentionRow {
  comment_id: string;
  mentioned_user_id: string;
  full_name: string;
  email: string;
  role: UserRole;
}

export interface ClaimCommentDto {
  id: string;
  commentType: CommentType;
  authorUserId: string;
  authorName: string;
  authorRole: UserRole;
  body: string;
  mentions: ClaimCommentMentionDto[];
  createdAt: string;
}

export interface ClaimPaymentRow {
  id: string;
  claim_id: string;
  amount: string;
  payment_date: Date | string;
  payment_reference: string;
  recorded_by_type: 'USER' | 'API_KEY';
  recorded_by_user_id: string | null;
  recorded_by_user_name: string | null;
  recorded_by_api_key_id: string | null;
  recorded_by_api_key_name?: string | null;
  created_at: Date | string;
}

export interface ClaimPaymentDto {
  id: string;
  claimId: string;
  amount: string;
  paymentDate: string;
  paymentReference: string;
  recordedByType: 'USER' | 'API_KEY';
  recordedByUserId: string | null;
  recordedByUserName: string | null;
  recordedByApiKeyId: string | null;
  recordedByApiKeyName?: string | null;
  createdAt: string;
}

export interface PublicPolicyDto {
  id: string;
  policyNumber: string;
  policyholderName: string;
  coverType: CoverType;
  excessAmount: string;
}

/**
 * Partner-facing Claim DTO for /public/v1/*.
 * Strictly omits internal policyholderDob and policyholderDobMasked (E1, multi-tenant-security-review §3.4).
 */
export interface ClaimPublicDto {
  id: string;
  claimReference: string;
  externalReference: string | null;
  status: ClaimStatus;
  priority: ClaimPriority | null;
  receivedAt: string;
  acknowledgementDeadlineAt: string;
  isOverdue: boolean;
  acknowledgedAt: string | null;
  extractionStatus: ExtractionStatus;
  policyId: string | null;
  policy: PublicPolicyDto | null;
  policyNumberValue: string | null;
  policyholderNameValue: string | null;
  incidentDate: string | null;
  typeOfLoss: TypeOfLoss | null;
  amountClaimed: string | null;
  description: string | null;
  settlementAmount: string | null;
  excessSnapshot: string | null;
  amountPayable: string | null;
  totalPaid: string;
  approvedAt: string | null;
  deniedReason: string | null;
  settledAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimActiveViewerDto {
  userId: string;
  fullName: string;
  role: UserRole;
}

export interface ClaimSummaryDto {
  id: string;
  organisationId: string;
  claimReference: string;
  externalReference: string | null;
  policyId: string | null;
  policy: PolicyDto | null;
  status: ClaimStatus;
  priority: ClaimPriority | null;
  receivedAt: string;
  acknowledgementDeadlineAt: string;
  isOverdue: boolean;
  acknowledgedAt: string | null;
  acknowledgedByUserId: string | null;
  acknowledgedByUserName: string | null;
  sourcePdfFilename: string;
  sourcePdfSizeBytes: number;
  extractionStatus: ExtractionStatus;
  extractionError: string | null;
  extractedFields: ExtractedFieldsJson | null;
  policyNumberValue: string | null;
  policyholderNameValue: string | null;
  incidentDate: string | null;
  typeOfLoss: TypeOfLoss | null;
  amountClaimed: string | null;
  description: string | null;
  matchedRuleId: string | null;
  matchedRuleNameSnapshot: string | null;
  requiredApprovalsCount: number;
  approverGroupType: ApproverGroupType | null;
  assessmentCycle: number;
  settlementAmount: string | null;
  excessSnapshot: string | null;
  amountPayable: string | null;
  totalPaid: string;
  approvedAt: string | null;
  deniedReason: string | null;
  deniedByUserId: string | null;
  deniedByUserName: string | null;
  settledAt: string | null;
  version: number;
  createdByType: 'USER' | 'API_KEY';
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PossibleDuplicateMatchReason =
  | 'POLICY_INCIDENT_AMOUNT'
  | 'RECENT_IDENTICAL_PDF';

export interface PossibleDuplicateClaimDto {
  id: string;
  claimReference: string;
  status: ClaimStatus;
  receivedAt: string;
  incidentDate: string | null;
  amountClaimed: string | null;
  policyNumber: string | null;
  matchReason: PossibleDuplicateMatchReason;
}

export interface ClaimDetailDto extends ClaimSummaryDto {
  extractedText: string | null;
  history: ClaimAuditEntryDto[];
  approvals: ClaimApprovalDto[];
  assignedApprovers: ClaimAssignedApproverDto[];
  payments: ClaimPaymentDto[];
  comments: ClaimCommentDto[];
  activeViewers: ClaimActiveViewerDto[];
  possibleDuplicates: PossibleDuplicateClaimDto[];
}

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function toNullableIsoString(val: Date | string | null | undefined): string | null {
  if (val === null || val === undefined) {
    return null;
  }
  return toIsoString(val);
}

function toNullableDateOnly(val: Date | string | null | undefined): string | null {
  if (val === null || val === undefined) {
    return null;
  }
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10);
  }
  return String(val).slice(0, 10);
}

function parseExtractedFields(
  raw: string | ExtractedFieldsJson | null | undefined,
): ExtractedFieldsJson | null {
  if (!raw) {
    return null;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as ExtractedFieldsJson;
    } catch {
      return null;
    }
  }
  return raw;
}

function parseJsonObject(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return raw;
}

function extractNestedPolicy(row: ClaimJoinedRow, actorRole: UserRole): PolicyDto | null {
  if (!row.p_id || !row.p_organisation_id || !row.p_policy_number || !row.p_policyholder_name) {
    return null;
  }
  const policyRow: PolicyRow = {
    id: row.p_id,
    organisation_id: row.p_organisation_id,
    policy_number: row.p_policy_number,
    policyholder_name: row.p_policyholder_name,
    policyholder_dob:
      row.p_policyholder_dob instanceof Date
        ? row.p_policyholder_dob.toISOString().slice(0, 10)
        : String(row.p_policyholder_dob ?? ''),
    cover_type: row.p_cover_type!,
    excess_amount: String(row.p_excess_amount ?? '0.00'),
    created_by_user_id: row.p_created_by_user_id ?? null,
    created_at: row.p_created_at ?? row.created_at,
    updated_at: row.p_updated_at ?? row.updated_at,
  };
  return toPolicyDto(policyRow, actorRole);
}

/**
 * Projects a claim row + optional joined policy into a role-aware ClaimSummaryDto.
 * Policyholder DOB redaction for HANDLER is enforced via toPolicyDto (E1).
 */
export function toClaimSummaryDto(
  row: ClaimJoinedRow,
  actorRole: UserRole,
  now: Date = new Date(),
): ClaimSummaryDto {
  const deadline =
    row.acknowledgement_deadline_at instanceof Date
      ? row.acknowledgement_deadline_at
      : new Date(row.acknowledgement_deadline_at);

  return {
    id: row.id,
    organisationId: row.organisation_id,
    claimReference: row.claim_reference,
    externalReference: row.external_reference,
    policyId: row.policy_id,
    policy: extractNestedPolicy(row, actorRole),
    status: row.status,
    priority: row.priority,
    receivedAt: toIsoString(row.received_at),
    acknowledgementDeadlineAt: deadline.toISOString(),
    isOverdue: row.status === 'REPORTED' && now.getTime() > deadline.getTime(),
    acknowledgedAt: toNullableIsoString(row.acknowledged_at),
    acknowledgedByUserId: row.acknowledged_by_user_id,
    acknowledgedByUserName: row.ack_user_name ?? null,
    sourcePdfFilename: row.source_pdf_filename,
    sourcePdfSizeBytes: Number(row.source_pdf_size_bytes),
    extractionStatus: row.extraction_status,
    extractionError: row.extraction_error,
    extractedFields: parseExtractedFields(row.extracted_fields_json),
    policyNumberValue: row.policy_number_value,
    policyholderNameValue: row.policyholder_name_value,
    incidentDate: toNullableDateOnly(row.incident_date),
    typeOfLoss: row.type_of_loss,
    amountClaimed: row.amount_claimed !== null ? String(row.amount_claimed) : null,
    description: row.description,
    matchedRuleId: row.matched_rule_id,
    matchedRuleNameSnapshot: row.matched_rule_name_snapshot,
    requiredApprovalsCount: Number(row.required_approvals_count),
    approverGroupType: row.approver_group_type,
    assessmentCycle: Number(row.assessment_cycle),
    settlementAmount: row.settlement_amount !== null ? String(row.settlement_amount) : null,
    excessSnapshot: row.excess_snapshot !== null ? String(row.excess_snapshot) : null,
    amountPayable: row.amount_payable !== null ? String(row.amount_payable) : null,
    totalPaid: String(row.total_paid),
    approvedAt: toNullableIsoString(row.approved_at),
    deniedReason: row.denied_reason,
    deniedByUserId: row.denied_by_user_id,
    deniedByUserName: row.denied_user_name ?? null,
    settledAt: toNullableIsoString(row.settled_at),
    version: Number(row.version),
    createdByType: row.created_by_type,
    createdByUserId: row.created_by_user_id,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export function toClaimAuditEntryDto(row: ClaimAuditRow): ClaimAuditEntryDto {
  return {
    id: row.id,
    action: row.action,
    actorType: row.actor_type,
    actorUserId: row.actor_user_id,
    actorApiKeyId: row.actor_api_key_id,
    actorUserName: row.actor_user_name,
    actorApiKeyName: row.actor_api_key_name ?? null,
    actorApiKeyPrefix: row.actor_api_key_prefix ?? null,
    changes: parseJsonObject(row.changes_json),
    createdAt: toIsoString(row.created_at),
  };
}

export function toClaimApprovalDto(
  row: ClaimApprovalRow,
  currentAssessmentCycle: number,
): ClaimApprovalDto {
  const invalidatedAt = toNullableIsoString(row.invalidated_at);
  const assessmentCycle = Number(row.assessment_cycle);
  return {
    id: row.id,
    assessmentCycle,
    approverUserId: row.approver_user_id,
    approverName: row.approver_name,
    approverEmail: row.approver_email,
    approverRole: row.approver_role,
    settlementAmountSnapshot: String(row.settlement_amount_snapshot),
    comment: row.comment,
    invalidatedAt,
    invalidationReason: row.invalidation_reason,
    isActive: invalidatedAt === null && assessmentCycle === currentAssessmentCycle,
    createdAt: toIsoString(row.created_at),
  };
}

export function toClaimAssignedApproverDto(
  row: ClaimAssignedApproverRow,
): ClaimAssignedApproverDto {
  return {
    userId: row.user_id,
    fullName: row.full_name,
    email: row.email,
    role: row.role,
    isActive: Boolean(row.is_active),
    isReassigned: Boolean(row.is_reassigned),
    assignedByUserId: row.assigned_by_user_id,
    createdAt: toIsoString(row.created_at),
  };
}

export function toClaimCommentDto(
  row: ClaimCommentRow,
  mentions: ClaimCommentMentionDto[] = [],
): ClaimCommentDto {
  return {
    id: row.id,
    commentType: row.comment_type,
    authorUserId: row.author_user_id,
    authorName: row.author_name,
    authorRole: row.author_role,
    body: row.body,
    mentions,
    createdAt: toIsoString(row.created_at),
  };
}

export function groupCommentMentionsByCommentId(
  rows: ReadonlyArray<ClaimCommentMentionRow>,
): Map<string, ClaimCommentMentionDto[]> {
  const map = new Map<string, ClaimCommentMentionDto[]>();
  for (const r of rows) {
    const list = map.get(r.comment_id) ?? [];
    list.push({
      userId: r.mentioned_user_id,
      fullName: r.full_name,
      email: r.email,
      role: r.role,
    });
    map.set(r.comment_id, list);
  }
  return map;
}

export function toClaimPaymentDto(row: ClaimPaymentRow): ClaimPaymentDto {
  return {
    id: row.id,
    claimId: row.claim_id,
    amount: String(row.amount),
    paymentDate: toNullableDateOnly(row.payment_date) ?? '',
    paymentReference: row.payment_reference,
    recordedByType: row.recorded_by_type,
    recordedByUserId: row.recorded_by_user_id,
    recordedByUserName: row.recorded_by_user_name ?? null,
    recordedByApiKeyId: row.recorded_by_api_key_id,
    recordedByApiKeyName: row.recorded_by_api_key_name ?? null,
    createdAt: toIsoString(row.created_at),
  };
}

export function toClaimPublicDto(row: ClaimJoinedRow, now: Date = new Date()): ClaimPublicDto {
  const deadline =
    row.acknowledgement_deadline_at instanceof Date
      ? row.acknowledgement_deadline_at
      : new Date(row.acknowledgement_deadline_at);

  const policy: PublicPolicyDto | null =
    row.p_id && row.p_policy_number && row.p_policyholder_name && row.p_cover_type
      ? {
          id: row.p_id,
          policyNumber: row.p_policy_number,
          policyholderName: row.p_policyholder_name,
          coverType: row.p_cover_type,
          excessAmount: String(row.p_excess_amount ?? '0.00'),
        }
      : null;

  return {
    id: row.id,
    claimReference: row.claim_reference,
    externalReference: row.external_reference,
    status: row.status,
    priority: row.priority,
    receivedAt: toIsoString(row.received_at),
    acknowledgementDeadlineAt: deadline.toISOString(),
    isOverdue: row.status === 'REPORTED' && now.getTime() > deadline.getTime(),
    acknowledgedAt: toNullableIsoString(row.acknowledged_at),
    extractionStatus: row.extraction_status,
    policyId: row.policy_id,
    policy,
    policyNumberValue: row.policy_number_value,
    policyholderNameValue: row.policyholder_name_value,
    incidentDate: toNullableDateOnly(row.incident_date),
    typeOfLoss: row.type_of_loss,
    amountClaimed: row.amount_claimed !== null ? String(row.amount_claimed) : null,
    description: row.description,
    settlementAmount: row.settlement_amount !== null ? String(row.settlement_amount) : null,
    excessSnapshot: row.excess_snapshot !== null ? String(row.excess_snapshot) : null,
    amountPayable: row.amount_payable !== null ? String(row.amount_payable) : null,
    totalPaid: String(row.total_paid),
    approvedAt: toNullableIsoString(row.approved_at),
    deniedReason: row.denied_reason,
    settledAt: toNullableIsoString(row.settled_at),
    version: Number(row.version),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export interface ClaimDetailCollections {
  historyRows: ClaimAuditRow[];
  approvalRows?: ClaimApprovalRow[];
  assignedApproverRows?: ClaimAssignedApproverRow[];
  paymentRows?: ClaimPaymentRow[];
  commentRows?: ClaimCommentRow[];
  commentMentionRows?: ClaimCommentMentionRow[];
  activeViewers?: ClaimActiveViewerDto[];
  possibleDuplicates?: PossibleDuplicateClaimDto[];
}

export function toClaimDetailDto(
  row: ClaimJoinedRow,
  actorRole: UserRole,
  collections: ClaimDetailCollections,
  now: Date = new Date(),
): ClaimDetailDto {
  const currentCycle = Number(row.assessment_cycle);
  const mentionsByCommentId = groupCommentMentionsByCommentId(
    collections.commentMentionRows ?? [],
  );
  return {
    ...toClaimSummaryDto(row, actorRole, now),
    extractedText: row.extracted_text,
    history: collections.historyRows.map(toClaimAuditEntryDto),
    approvals: (collections.approvalRows ?? []).map((r) => toClaimApprovalDto(r, currentCycle)),
    assignedApprovers: (collections.assignedApproverRows ?? []).map(toClaimAssignedApproverDto),
    payments: (collections.paymentRows ?? []).map(toClaimPaymentDto),
    comments: (collections.commentRows ?? []).map((c) =>
      toClaimCommentDto(c, mentionsByCommentId.get(c.id) ?? []),
    ),
    activeViewers: collections.activeViewers ?? [],
    possibleDuplicates: collections.possibleDuplicates ?? [],
  };
}
