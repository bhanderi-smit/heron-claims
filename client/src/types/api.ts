export type UserRole = 'HANDLER' | 'ADJUSTER' | 'ADMIN';
export type CoverType = 'HOME' | 'CONTENTS' | 'LANDLORD';
export type ClaimStatus =
  | 'REPORTED'
  | 'IN_ASSESSMENT'
  | 'INFORMATION_REQUESTED'
  | 'DENIED'
  | 'APPROVED'
  | 'PARTLY_PAID'
  | 'SETTLED';
export type ClaimPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
export type ExtractionStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
export type TypeOfLoss =
  | 'WATER_DAMAGE'
  | 'FIRE'
  | 'THEFT'
  | 'STORM'
  | 'ACCIDENTAL_DAMAGE'
  | 'OTHER';
export type ApproverGroupType = 'ALL_ADJUSTERS' | 'ALL_ADMINS' | 'NAMED_USERS';
export type ExtractedFieldSource = 'LABELLED' | 'UNLABELLED' | 'INFERRED' | 'FALLBACK' | 'MISSING';
export type RuleCombinator = 'AND' | 'OR';
export type RuleOutcomeType = 'REQUIRE_APPROVAL' | 'AUTO_DENY';
export type RuleOperator =
  | 'EQUALS'
  | 'DOES_NOT_EQUAL'
  | 'GREATER_THAN'
  | 'LESS_THAN'
  | 'IS_ONE_OF';
export type RuleField =
  | 'amount_claimed'
  | 'type_of_loss'
  | 'cover_type'
  | 'days_from_incident_to_receipt';
export type CommentType = 'INFO_REQUEST' | 'INFO_RESPONSE' | 'NOTE';

export interface RuleCondition {
  field: RuleField;
  operator: RuleOperator;
  value: string | number | string[] | number[];
}

export interface NamedApproverSummary {
  id: string;
  fullName: string;
  email: string;
  role: UserRole;
  isActive: boolean;
}

export interface ApprovalRuleDto {
  id: string;
  organisationId: string;
  name: string;
  priorityOrder: number;
  isActive: boolean;
  combinator: RuleCombinator;
  conditions: RuleCondition[];
  outcomeType: RuleOutcomeType;
  requiredApprovals: number | null;
  approverGroupType: ApproverGroupType | null;
  approverUserIds: string[] | null;
  namedApprovers: NamedApproverSummary[];
  priorityLevel: ClaimPriority | null;
  denyReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ApprovalRulePreviewScope = 'OPEN' | 'ALL';

export interface ApprovalRulePreviewClaimDto {
  id: string;
  claimReference: string;
  status: ClaimStatus;
  receivedAt: string;
  incidentDate: string | null;
  daysFromIncidentToReceipt: number | null;
  typeOfLoss: TypeOfLoss | null;
  amountClaimed: string | null;
  coverType: CoverType | null;
  policyNumber: string | null;
  policyholderName: string | null;
  wouldWin: boolean;
  shadowedByRuleId: string | null;
  shadowedByRuleName: string | null;
  shadowedByRulePriorityOrder: number | null;
}

export interface ApprovalRulePreviewShadowRuleDto {
  ruleId: string;
  ruleName: string;
  priorityOrder: number;
  count: number;
}

export interface ApprovalRulePreviewDto {
  statusScope: ApprovalRulePreviewScope;
  totalInScope: number;
  scannedCount: number;
  scanLimit: number;
  isTruncated: boolean;
  matchedCount: number;
  effectiveWinCount: number;
  shadowedCount: number;
  estimatedMatchedTotal: number | null;
  estimatedEffectiveWinTotal: number | null;
  draftPriorityOrder: number;
  draftIsActive: boolean;
  draftOutcomeType: RuleOutcomeType;
  higherPriorityActiveRulesCount: number;
  shadowedByRules: ApprovalRulePreviewShadowRuleDto[];
  sampleClaims: ApprovalRulePreviewClaimDto[];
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

export interface ClaimCommentMentionDto {
  userId: string;
  fullName: string;
  email: string;
  role: UserRole;
}

export interface ExcludedMentionDto {
  userId: string;
  fullName: string;
  email: string;
  role: UserRole;
  reason: 'NO_CLAIM_VISIBILITY';
}

export interface MentionableUserDto {
  id: string;
  fullName: string;
  email: string;
  role: UserRole;
  canViewClaim: boolean;
}

export interface ClaimCommentDto {
  id: string;
  commentType: CommentType;
  authorUserId: string;
  authorName: string;
  authorRole: UserRole;
  body: string;
  mentions?: ClaimCommentMentionDto[];
  createdAt: string;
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

export interface ClaimActiveViewerDto {
  userId: string;
  fullName: string;
  role: UserRole;
}

export interface ClaimRealtimeEvent {
  claimId: string;
  organisationId: string;
  claimReference: string;
  status: ClaimStatus;
  extractionStatus: ExtractionStatus;
  priority: ClaimPriority | null;
  version: number;
  approverGroupType: ApproverGroupType | null;
  acknowledgedByUserId: string | null;
  totalPaid: string;
  amountPayable: string | null;
  updatedAt: string;
  eventKind: string;
}

export interface ClaimPresenceUpdatedEvent {
  claimId: string;
  viewers: ClaimActiveViewerDto[];
}

export interface UserDto {
  id: string;
  organisationId: string;
  email: string;
  fullName: string;
  role: UserRole;
  timezone: string;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface OrganisationDto {
  id: string;
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  acknowledgementBusinessDays: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface PolicyDto {
  id: string;
  organisationId: string;
  policyNumber: string;
  policyholderName: string;
  policyholderDob: string | null;
  policyholderDobMasked: string;
  coverType: CoverType;
  excessAmount: string;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LoginResponse {
  token: string;
  expiresIn: string;
  user: UserDto;
  organisation: OrganisationDto;
}

export interface MeResponse {
  user: UserDto;
  organisation: OrganisationDto;
}

export interface PaginatedPoliciesResponse {
  data: PolicyDto[];
  nextCursor: string | null;
  hasMore: boolean;
}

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

export interface ClaimAuditEntryDto {
  id: string;
  action: string;
  actorType: 'USER' | 'API_KEY' | 'SYSTEM';
  actorUserId: string | null;
  actorApiKeyId: string | null;
  actorUserName: string | null;
  actorApiKeyName?: string | null;
  actorApiKeyPrefix?: string | null;
  changes: Record<string, unknown>;
  createdAt: string;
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
  possibleDuplicates?: PossibleDuplicateClaimDto[];
}

export interface PagePaginationMeta {
  mode: 'page';
  page: number;
  pageSize: number;
  maxPage: number;
  hasPrevious: boolean;
  hasNext: boolean;
}

export interface PaginatedClaimsResponse {
  data: ClaimSummaryDto[];
  nextCursor: string | null;
  hasMore: boolean;
  pagination?: PagePaginationMeta;
}

export interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
  currentClaim?: ClaimDetailDto;
}

export type ApiKeyAccessLevel = 'READ_ONLY' | 'READ_WRITE';

export interface ApiKeyDto {
  id: string;
  organisationId: string;
  name: string;
  keyPrefix: string;
  accessLevel: ApiKeyAccessLevel;
  rateLimitPerMin: number;
  lastUsedAt: string | null;
  revokedAt: string | null;
  isActive: boolean;
  createdByUserId: string;
  createdByUserName: string | null;
  createdAt: string;
  updatedAt: string;
}

export type WebhookEvent = 'claim.status_changed' | 'claim.approved' | 'claim.payment_recorded';
export type WebhookDeliveryStatus = 'PENDING' | 'DELIVERED' | 'FAILED';

export interface WebhookDto {
  id: string;
  organisationId: string;
  url: string;
  events: WebhookEvent[];
  isActive: boolean;
  secretHint: string;
  createdByUserId: string;
  createdByUserName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookDeliveryDto {
  id: string;
  webhookId: string;
  eventType: string;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  lastHttpStatus: number | null;
  lastError: string | null;
  nextRetryAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  payload: Record<string, unknown>;
}

export interface PaginatedWebhookDeliveriesResponse {
  data: WebhookDeliveryDto[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ExtractionFailureDto {
  id: string;
  claimReference: string;
  externalReference: string | null;
  status: ClaimStatus;
  extractionStatus: ExtractionStatus;
  extractionError: string | null;
  sourcePdfFilename: string;
  sourcePdfSizeBytes: number;
  receivedAt: string;
  updatedAt: string;
  version: number;
  policyId: string | null;
  policyNumber: string | null;
  policyholderName: string | null;
  createdByType: 'USER' | 'API_KEY';
}

export interface PaginatedExtractionFailuresResponse {
  data: ExtractionFailureDto[];
  totalCount: number;
  nextCursor: string | null;
  hasMore: boolean;
}

export type AuditEntityType =
  | 'CLAIM'
  | 'POLICY'
  | 'APPROVAL_RULE'
  | 'API_KEY'
  | 'PAYMENT'
  | 'WEBHOOK'
  | 'ORGANISATION';

export interface AuditLogDto {
  id: string;
  organisationId: string;
  entityType: AuditEntityType;
  entityId: string;
  action: string;
  actorType: 'USER' | 'API_KEY' | 'SYSTEM';
  actorUserId: string | null;
  actorUserName: string | null;
  actorUserEmail: string | null;
  actorApiKeyId: string | null;
  actorApiKeyName: string | null;
  actorApiKeyPrefix: string | null;
  changes: Record<string, unknown>;
  createdAt: string;
}

export interface PaginatedAuditLogsResponse {
  data: AuditLogDto[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ReportByStateItem {
  status: ClaimStatus;
  count: number;
}

export interface ReportByTypeOfLossItem {
  typeOfLoss: TypeOfLoss;
  count: number;
}

export interface ReportAcknowledgementSlaMonth {
  month: string;
  totalReceived: number;
  metSlaCount: number;
  missedSlaCount: number;
  evaluatedCount: number;
  pendingWithinSlaCount: number;
  slaCompliancePct: number | null;
}

export interface ReportFinancialsMonth {
  month: string;
  approvedClaimsCount: number;
  totalPaid: string;
  totalStillPayable: string;
}

export interface ReportSummaryDto {
  range: {
    from: string;
    to: string;
    timezone: string;
    currency: string;
    fromStartUtc: string;
    toEndUtc: string;
  };
  totals: {
    totalClaimsReceived: number;
    unclassifiedLossCount: number;
    slaMetCount: number;
    slaMissedCount: number;
    slaEvaluatedCount: number;
    slaPendingWithinSlaCount: number;
    slaCompliancePct: number | null;
    approvedClaimsCount: number;
    totalPaid: string;
    totalStillPayable: string;
    settledClaimsCount: number;
    averageDaysToSettle: number | null;
  };
  byState: ReportByStateItem[];
  byTypeOfLoss: ReportByTypeOfLossItem[];
  acknowledgementSlaByMonth: ReportAcknowledgementSlaMonth[];
  financialsByMonth: ReportFinancialsMonth[];
  averageDaysToSettle: number | null;
  settledClaimsCount: number;
}

export type ExportJobStatus = 'QUEUED' | 'PROCESSING' | 'READY' | 'FAILED';

export interface ExportJobDto {
  id: string;
  organisationId: string;
  requestedByUserId: string;
  filters: Record<string, unknown>;
  status: ExportJobStatus;
  rowCount: number | null;
  downloadUrl: string | null;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ExportReadyEvent {
  exportJobId: string;
  organisationId: string;
  requestedByUserId: string;
  status: 'READY' | 'FAILED';
  rowCount: number | null;
  downloadUrl: string | null;
  errorMessage: string | null;
  completedAt: string;
}
