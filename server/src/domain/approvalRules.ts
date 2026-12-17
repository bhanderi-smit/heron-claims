import type {
  ApproverGroupType,
  ClaimPriority,
  ClaimStatus,
  CoverType,
  RuleCombinator,
  RuleField,
  RuleOperator,
  RuleOutcomeType,
  TypeOfLoss,
  UserRole,
} from './enums.js';
import { toMinorUnits } from './money.js';

export const DEFAULT_FALLBACK_RULE_NAME = 'Default: 1 Adjuster (Normal)';
export const PREVIEW_SCAN_LIMIT = 10_000;
export const PREVIEW_CHUNK_SIZE = 2_000;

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

export interface ApprovalRulePreviewResponseDto {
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

export interface DraftRuleMatchOutcome {
  matched: boolean;
  wouldWin: boolean;
  shadowedByRule: {
    id: string;
    name: string;
    priorityOrder: number;
  } | null;
}

export type RuleConditionValue = string | number | string[] | number[];

export interface RuleCondition {
  field: RuleField;
  operator: RuleOperator;
  value: RuleConditionValue;
}

export interface NamedApproverSummary {
  id: string;
  fullName: string;
  email: string;
  role: UserRole;
  isActive: boolean;
}

export interface ApprovalRuleRow {
  id: string;
  organisation_id: string;
  name: string;
  priority_order: number;
  is_active: number | boolean;
  combinator: RuleCombinator;
  conditions_json: string | RuleCondition[];
  outcome_type: RuleOutcomeType;
  required_approvals: number | null;
  approver_group_type: ApproverGroupType | null;
  approver_user_ids_json: string | string[] | null;
  priority_level: ClaimPriority | null;
  deny_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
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

export interface EvaluableApprovalRule {
  id: string;
  name: string;
  priorityOrder: number;
  isActive: boolean;
  combinator: RuleCombinator;
  conditions: RuleCondition[];
  outcomeType: RuleOutcomeType;
  requiredApprovals: number | null;
  approverGroupType: ApproverGroupType | null;
  approverUserIds: string[] | null;
  priorityLevel: ClaimPriority | null;
  denyReason: string | null;
}

export interface RuleEvaluationClaimContext {
  amountClaimed: string | number | null;
  typeOfLoss: TypeOfLoss | null;
  coverType: CoverType | null;
  receivedAt: Date;
  incidentDate: string | null;
  orgTimezone: string;
}

export interface RuleEvaluationResult {
  matchedRuleId: string | null;
  matchedRuleNameSnapshot: string;
  outcomeType: RuleOutcomeType;
  requiredApprovalsCount: number;
  approverGroupType: ApproverGroupType | null;
  approverUserIds: string[];
  priority: ClaimPriority | null;
  denyReason: string | null;
  isDefaultFallback: boolean;
}

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

export function parseConditionsJson(raw: string | RuleCondition[] | null | undefined): RuleCondition[] {
  if (!raw) return [];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as RuleCondition[]) : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? raw : [];
}

export function parseApproverUserIdsJson(raw: string | string[] | null | undefined): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as string[]) : null;
    } catch {
      return null;
    }
  }
  return Array.isArray(raw) ? raw : null;
}

export function toApprovalRuleDto(
  row: ApprovalRuleRow,
  userMap?: Map<string, NamedApproverSummary>,
): ApprovalRuleDto {
  const approverUserIds = parseApproverUserIdsJson(row.approver_user_ids_json);
  const namedApprovers: NamedApproverSummary[] = [];
  if (approverUserIds && userMap) {
    for (const uid of approverUserIds) {
      const summary = userMap.get(uid);
      if (summary) {
        namedApprovers.push(summary);
      }
    }
  }

  return {
    id: row.id,
    organisationId: row.organisation_id,
    name: row.name,
    priorityOrder: Number(row.priority_order),
    isActive: Boolean(row.is_active),
    combinator: row.combinator,
    conditions: parseConditionsJson(row.conditions_json),
    outcomeType: row.outcome_type,
    requiredApprovals: row.required_approvals !== null ? Number(row.required_approvals) : null,
    approverGroupType: row.approver_group_type,
    approverUserIds,
    namedApprovers,
    priorityLevel: row.priority_level,
    denyReason: row.deny_reason,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export function toEvaluableApprovalRule(row: ApprovalRuleRow): EvaluableApprovalRule {
  return {
    id: row.id,
    name: row.name,
    priorityOrder: Number(row.priority_order),
    isActive: Boolean(row.is_active),
    combinator: row.combinator,
    conditions: parseConditionsJson(row.conditions_json),
    outcomeType: row.outcome_type,
    requiredApprovals: row.required_approvals !== null ? Number(row.required_approvals) : null,
    approverGroupType: row.approver_group_type,
    approverUserIds: parseApproverUserIdsJson(row.approver_user_ids_json),
    priorityLevel: row.priority_level,
    denyReason: row.deny_reason,
  };
}

const localDateFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getLocalDateFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = localDateFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    if (localDateFormatterCache.size < 128) {
      localDateFormatterCache.set(timeZone, formatter);
    }
  }
  return formatter;
}

/**
 * Formats a UTC Date into YYYY-MM-DD local calendar date in the given IANA timezone.
 */
export function localDateInTimezone(date: Date, timeZone: string): string {
  const formatter = getLocalDateFormatter(timeZone);
  const parts = formatter.formatToParts(date);
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    if (part.type === 'month') month = part.value;
    if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

function isoDateToUtcMs(dateStr: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return Date.UTC(year, month - 1, day);
}

/**
 * Domain rule (E5):
 * days_from_incident_to_receipt = max(0, diffCalendarDays(localDate(received_at, org.timezone), incident_date))
 * Uses actual local receipt date (weekends included, no weekend roll). Returns null when incidentDate is null.
 */
export function calculateDaysFromIncidentToReceipt(
  receivedAt: Date,
  incidentDate: string | null,
  orgTimezone: string,
): number | null {
  if (!incidentDate) {
    return null;
  }
  const receiptLocal = localDateInTimezone(receivedAt, orgTimezone);
  const receiptMs = isoDateToUtcMs(receiptLocal);
  const incidentMs = isoDateToUtcMs(incidentDate);
  if (receiptMs === null || incidentMs === null) {
    return null;
  }
  const diffDays = Math.round((receiptMs - incidentMs) / 86_400_000);
  return Math.max(0, diffDays);
}

export function evaluateRuleCondition(
  condition: RuleCondition,
  ctx: RuleEvaluationClaimContext,
): boolean {
  const { field, operator, value } = condition;

  if (field === 'amount_claimed') {
    if (ctx.amountClaimed === null || ctx.amountClaimed === undefined) {
      return false;
    }
    let actualMinor: number;
    try {
      actualMinor = toMinorUnits(ctx.amountClaimed);
    } catch {
      return false;
    }

    if (operator === 'IS_ONE_OF') {
      if (!Array.isArray(value)) return false;
      return value.some((item) => {
        try {
          return toMinorUnits(item) === actualMinor;
        } catch {
          return false;
        }
      });
    }

    if (Array.isArray(value)) return false;
    let targetMinor: number;
    try {
      targetMinor = toMinorUnits(value);
    } catch {
      return false;
    }

    switch (operator) {
      case 'EQUALS':
        return actualMinor === targetMinor;
      case 'DOES_NOT_EQUAL':
        return actualMinor !== targetMinor;
      case 'GREATER_THAN':
        return actualMinor > targetMinor;
      case 'LESS_THAN':
        return actualMinor < targetMinor;
      default:
        return false;
    }
  }

  if (field === 'days_from_incident_to_receipt') {
    const actualDays = calculateDaysFromIncidentToReceipt(
      ctx.receivedAt,
      ctx.incidentDate,
      ctx.orgTimezone,
    );
    if (actualDays === null) {
      return false;
    }

    if (operator === 'IS_ONE_OF') {
      if (!Array.isArray(value)) return false;
      return value.some((item) => {
        const num = Number(item);
        return Number.isFinite(num) && actualDays === num;
      });
    }

    if (Array.isArray(value)) return false;
    const targetDays = Number(value);
    if (!Number.isFinite(targetDays)) return false;

    switch (operator) {
      case 'EQUALS':
        return actualDays === targetDays;
      case 'DOES_NOT_EQUAL':
        return actualDays !== targetDays;
      case 'GREATER_THAN':
        return actualDays > targetDays;
      case 'LESS_THAN':
        return actualDays < targetDays;
      default:
        return false;
    }
  }

  if (field === 'type_of_loss' || field === 'cover_type') {
    const actual = field === 'type_of_loss' ? ctx.typeOfLoss : ctx.coverType;
    if (!actual) {
      return false;
    }

    switch (operator) {
      case 'EQUALS':
        return typeof value === 'string' && actual === value;
      case 'DOES_NOT_EQUAL':
        return typeof value === 'string' && actual !== value;
      case 'IS_ONE_OF':
        return Array.isArray(value) && value.some((v) => String(v) === actual);
      case 'GREATER_THAN':
      case 'LESS_THAN':
      default:
        return false;
    }
  }

  return false;
}

/**
 * Evaluates a single rule's conditions + combinator against a claim context.
 * Shared by both live workflow evaluation and DEF-1 draft rule dry-run preview.
 */
export function matchesApprovalRuleConditions(
  combinator: RuleCombinator,
  conditions: ReadonlyArray<RuleCondition>,
  ctx: RuleEvaluationClaimContext,
): boolean {
  if (conditions.length === 0) {
    return false;
  }
  return combinator === 'AND'
    ? conditions.every((cond) => evaluateRuleCondition(cond, ctx))
    : conditions.some((cond) => evaluateRuleCondition(cond, ctx));
}

/**
 * DEF-1 pure dry-run evaluator for a single claim against a draft rule and the
 * pre-sorted list of higher-priority active rules evaluated ahead of it.
 */
export function evaluateDraftRuleAgainstClaim(
  draft: Pick<EvaluableApprovalRule, 'combinator' | 'conditions'>,
  higherPriorityActiveRules: ReadonlyArray<EvaluableApprovalRule>,
  ctx: RuleEvaluationClaimContext,
): DraftRuleMatchOutcome {
  const matched = matchesApprovalRuleConditions(draft.combinator, draft.conditions, ctx);
  if (!matched) {
    return {
      matched: false,
      wouldWin: false,
      shadowedByRule: null,
    };
  }

  for (const earlier of higherPriorityActiveRules) {
    if (matchesApprovalRuleConditions(earlier.combinator, earlier.conditions, ctx)) {
      return {
        matched: true,
        wouldWin: false,
        shadowedByRule: {
          id: earlier.id,
          name: earlier.name,
          priorityOrder: earlier.priorityOrder,
        },
      };
    }
  }

  return {
    matched: true,
    wouldWin: true,
    shadowedByRule: null,
  };
}

/**
 * Pure deterministic ordered rule evaluator (E5):
 * - Considers only isActive = true rules, sorted ascending by priorityOrder (tie-breaker: id asc).
 * - First matching rule wins immediately.
 * - Falls back to DEFAULT_FALLBACK_RULE_NAME (1 Adjuster, ALL_ADJUSTERS, NORMAL) when 0 rules match.
 */
export function evaluateApprovalRules(
  rules: ReadonlyArray<EvaluableApprovalRule>,
  ctx: RuleEvaluationClaimContext,
): RuleEvaluationResult {
  const orderedActive = rules
    .filter((r) => r.isActive && r.conditions.length > 0)
    .sort((a, b) => a.priorityOrder - b.priorityOrder || a.id.localeCompare(b.id));

  for (const rule of orderedActive) {
    if (!matchesApprovalRuleConditions(rule.combinator, rule.conditions, ctx)) {
      continue;
    }

    if (rule.outcomeType === 'AUTO_DENY') {
      return {
        matchedRuleId: rule.id,
        matchedRuleNameSnapshot: rule.name,
        outcomeType: 'AUTO_DENY',
        requiredApprovalsCount: 0,
        approverGroupType: null,
        approverUserIds: [],
        priority: null,
        denyReason: rule.denyReason ?? 'Automatically denied by approval rule',
        isDefaultFallback: false,
      };
    }

    const groupType: ApproverGroupType = rule.approverGroupType ?? 'ALL_ADJUSTERS';
    return {
      matchedRuleId: rule.id,
      matchedRuleNameSnapshot: rule.name,
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovalsCount: rule.requiredApprovals ?? 1,
      approverGroupType: groupType,
      approverUserIds: groupType === 'NAMED_USERS' ? (rule.approverUserIds ?? []) : [],
      priority: rule.priorityLevel ?? 'NORMAL',
      denyReason: null,
      isDefaultFallback: false,
    };
  }

  return {
    matchedRuleId: null,
    matchedRuleNameSnapshot: DEFAULT_FALLBACK_RULE_NAME,
    outcomeType: 'REQUIRE_APPROVAL',
    requiredApprovalsCount: 1,
    approverGroupType: 'ALL_ADJUSTERS',
    approverUserIds: [],
    priority: 'NORMAL',
    denyReason: null,
    isDefaultFallback: true,
  };
}
