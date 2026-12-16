export const USER_ROLES = ['HANDLER', 'ADJUSTER', 'ADMIN'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const COVER_TYPES = ['HOME', 'CONTENTS', 'LANDLORD'] as const;
export type CoverType = (typeof COVER_TYPES)[number];

export const CLAIM_STATUSES = [
  'REPORTED',
  'IN_ASSESSMENT',
  'INFORMATION_REQUESTED',
  'DENIED',
  'APPROVED',
  'PARTLY_PAID',
  'SETTLED',
] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export const CLAIM_PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export type ClaimPriority = (typeof CLAIM_PRIORITIES)[number];

export const EXTRACTION_STATUSES = ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'] as const;
export type ExtractionStatus = (typeof EXTRACTION_STATUSES)[number];

export const TYPES_OF_LOSS = [
  'WATER_DAMAGE',
  'FIRE',
  'THEFT',
  'STORM',
  'ACCIDENTAL_DAMAGE',
  'OTHER',
] as const;
export type TypeOfLoss = (typeof TYPES_OF_LOSS)[number];

export const APPROVER_GROUP_TYPES = ['ALL_ADJUSTERS', 'ALL_ADMINS', 'NAMED_USERS'] as const;
export type ApproverGroupType = (typeof APPROVER_GROUP_TYPES)[number];

export const RULE_COMBINATORS = ['AND', 'OR'] as const;
export type RuleCombinator = (typeof RULE_COMBINATORS)[number];

export const RULE_OUTCOME_TYPES = ['REQUIRE_APPROVAL', 'AUTO_DENY'] as const;
export type RuleOutcomeType = (typeof RULE_OUTCOME_TYPES)[number];

export const RULE_OPERATORS = [
  'EQUALS',
  'DOES_NOT_EQUAL',
  'GREATER_THAN',
  'LESS_THAN',
  'IS_ONE_OF',
] as const;
export type RuleOperator = (typeof RULE_OPERATORS)[number];

export const RULE_FIELDS = [
  'amount_claimed',
  'type_of_loss',
  'cover_type',
  'days_from_incident_to_receipt',
] as const;
export type RuleField = (typeof RULE_FIELDS)[number];

export const DECISION_TYPES = ['APPROVED', 'DENIED', 'INFO_REQUESTED'] as const;
export type DecisionType = (typeof DECISION_TYPES)[number];

export const COMMENT_TYPES = ['INFO_REQUEST', 'INFO_RESPONSE', 'NOTE'] as const;
export type CommentType = (typeof COMMENT_TYPES)[number];

export const ACTOR_TYPES = ['USER', 'API_KEY', 'SYSTEM'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export const AUDIT_ENTITY_TYPES = [
  'CLAIM',
  'POLICY',
  'APPROVAL_RULE',
  'API_KEY',
  'PAYMENT',
  'WEBHOOK',
  'ORGANISATION',
] as const;
export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];

export const API_KEY_ACCESS_LEVELS = ['READ_ONLY', 'READ_WRITE'] as const;
export type ApiKeyAccessLevel = (typeof API_KEY_ACCESS_LEVELS)[number];

export const WEBHOOK_EVENTS = [
  'claim.status_changed',
  'claim.approved',
  'claim.payment_recorded',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const WEBHOOK_DELIVERY_STATUSES = ['PENDING', 'DELIVERED', 'FAILED'] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

export const EXPORT_JOB_STATUSES = ['QUEUED', 'PROCESSING', 'READY', 'FAILED'] as const;
export type ExportJobStatus = (typeof EXPORT_JOB_STATUSES)[number];
