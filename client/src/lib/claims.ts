import type {
  ApproverGroupType,
  ClaimPriority,
  ClaimStatus,
  CommentType,
  CoverType,
  ExtractedFieldResult,
  ExtractionStatus,
  RuleCondition,
  RuleField,
  RuleOperator,
  TypeOfLoss,
} from '../types/api';

export const CLAIM_STATUS_LABELS: Record<ClaimStatus, string> = {
  REPORTED: 'Reported',
  IN_ASSESSMENT: 'In Assessment',
  INFORMATION_REQUESTED: 'Info Requested',
  DENIED: 'Denied',
  APPROVED: 'Approved',
  PARTLY_PAID: 'Partly Paid',
  SETTLED: 'Settled',
};

export const CLAIM_STATUS_STYLES: Record<ClaimStatus, string> = {
  REPORTED: 'bg-sky-100 text-sky-800 border-sky-200',
  IN_ASSESSMENT: 'bg-amber-100 text-amber-800 border-amber-200',
  INFORMATION_REQUESTED: 'bg-orange-100 text-orange-800 border-orange-200',
  DENIED: 'bg-rose-100 text-rose-800 border-rose-200',
  APPROVED: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  PARTLY_PAID: 'bg-indigo-100 text-indigo-800 border-indigo-200',
  SETTLED: 'bg-teal-100 text-teal-800 border-teal-200',
};

export const EXTRACTION_STATUS_LABELS: Record<ExtractionStatus, string> = {
  PENDING: 'Queued',
  PROCESSING: 'Extracting…',
  COMPLETED: 'Extracted',
  FAILED: 'Extraction Failed',
};

export const EXTRACTION_STATUS_STYLES: Record<ExtractionStatus, string> = {
  PENDING: 'bg-slate-100 text-slate-700',
  PROCESSING: 'bg-blue-100 text-blue-800',
  COMPLETED: 'bg-emerald-100 text-emerald-800',
  FAILED: 'bg-red-100 text-red-800',
};

export const TYPE_OF_LOSS_LABELS: Record<TypeOfLoss, string> = {
  WATER_DAMAGE: 'Water Damage',
  FIRE: 'Fire',
  THEFT: 'Theft',
  STORM: 'Storm',
  ACCIDENTAL_DAMAGE: 'Accidental Damage',
  OTHER: 'Other',
};

export const TYPE_OF_LOSS_OPTIONS: TypeOfLoss[] = [
  'WATER_DAMAGE',
  'FIRE',
  'THEFT',
  'STORM',
  'ACCIDENTAL_DAMAGE',
  'OTHER',
];

export const COVER_TYPE_LABELS: Record<CoverType, string> = {
  HOME: 'Home',
  CONTENTS: 'Contents',
  LANDLORD: 'Landlord',
};

export const COVER_TYPE_OPTIONS: CoverType[] = ['HOME', 'CONTENTS', 'LANDLORD'];

export const CLAIM_PRIORITY_LABELS: Record<ClaimPriority, string> = {
  LOW: 'Low',
  NORMAL: 'Normal',
  HIGH: 'High',
  URGENT: 'Urgent',
};

export const CLAIM_PRIORITY_STYLES: Record<ClaimPriority, string> = {
  LOW: 'bg-slate-100 text-slate-700 border-slate-200',
  NORMAL: 'bg-sky-50 text-sky-800 border-sky-200',
  HIGH: 'bg-orange-100 text-orange-800 border-orange-200',
  URGENT: 'bg-rose-100 text-rose-800 border-rose-300',
};

export const APPROVER_GROUP_LABELS: Record<ApproverGroupType, string> = {
  ALL_ADJUSTERS: 'All Adjusters',
  ALL_ADMINS: 'All Admins',
  NAMED_USERS: 'Named Users',
};

export const RULE_FIELD_LABELS: Record<RuleField, string> = {
  amount_claimed: 'Amount Claimed',
  type_of_loss: 'Type of Loss',
  cover_type: 'Cover Type',
  days_from_incident_to_receipt: 'Days from Incident to Receipt',
};

export const RULE_OPERATOR_LABELS: Record<RuleOperator, string> = {
  EQUALS: 'equals',
  DOES_NOT_EQUAL: 'does not equal',
  GREATER_THAN: 'is greater than',
  LESS_THAN: 'is less than',
  IS_ONE_OF: 'is one of',
};

export const COMMENT_TYPE_LABELS: Record<CommentType, string> = {
  INFO_REQUEST: 'Info Requested',
  INFO_RESPONSE: 'Handler Response',
  NOTE: 'Note',
};

export const COMMENT_TYPE_STYLES: Record<CommentType, string> = {
  INFO_REQUEST: 'bg-orange-100 text-orange-900 border-orange-200',
  INFO_RESPONSE: 'bg-emerald-100 text-emerald-900 border-emerald-200',
  NOTE: 'bg-slate-100 text-slate-700 border-slate-200',
};

export function formatRuleConditionValue(condition: RuleCondition): string {
  const formatSingle = (v: string | number): string => {
    const s = String(v);
    if (condition.field === 'type_of_loss' && s in TYPE_OF_LOSS_LABELS) {
      return TYPE_OF_LOSS_LABELS[s as TypeOfLoss];
    }
    if (condition.field === 'cover_type' && s in COVER_TYPE_LABELS) {
      return COVER_TYPE_LABELS[s as CoverType];
    }
    if (condition.field === 'days_from_incident_to_receipt') {
      return `${s} day(s)`;
    }
    return s;
  };

  if (Array.isArray(condition.value)) {
    return `[${condition.value.map(formatSingle).join(', ')}]`;
  }
  return formatSingle(condition.value);
}

export function formatConfidenceMeta<T>(field: ExtractedFieldResult<T> | undefined): {
  label: string;
  className: string;
  tooltip: string;
} | null {
  if (!field) return null;
  const pct = Math.round(field.confidence * 100);
  const sourceLabel =
    field.source === 'LABELLED'
      ? 'Labelled'
      : field.source === 'INFERRED'
        ? 'Inferred'
        : field.source === 'UNLABELLED'
          ? 'Unlabelled'
          : field.source === 'FALLBACK'
            ? 'Fallback'
            : 'Missing';

  if (field.confidence >= 0.85) {
    return {
      label: `${pct}% ${sourceLabel}`,
      className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      tooltip: `High confidence (${pct}%, ${sourceLabel.toLowerCase()})`,
    };
  }
  if (field.confidence >= 0.55) {
    return {
      label: `${pct}% ${sourceLabel}`,
      className: 'bg-amber-50 text-amber-800 border-amber-200',
      tooltip: `Review recommended (${pct}%, ${sourceLabel.toLowerCase()})`,
    };
  }
  return {
    label: `${pct}% ${sourceLabel}`,
    className: 'bg-rose-50 text-rose-800 border-rose-200',
    tooltip: `Manual entry required (${pct}%, ${sourceLabel.toLowerCase()})`,
  };
}

export function formatDateTimeInTz(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString();
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface SlaStatusMeta {
  label: string;
  className: string;
  isOverdue: boolean;
}

function formatDurationCompact(diffMs: number): string {
  const absMin = Math.floor(Math.abs(diffMs) / 60_000);
  if (absMin < 1) return '<1m';
  const days = Math.floor(absMin / (60 * 24));
  const hours = Math.floor((absMin % (60 * 24)) / 60);
  const mins = absMin % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/**
 * Formats an intuitive SLA countdown / outcome pill for Claim List and Claim Detail (M4.3).
 */
export function formatSlaStatus(
  status: ClaimStatus,
  deadlineIso: string,
  acknowledgedAtIso: string | null,
  nowMs: number = Date.now(),
): SlaStatusMeta {
  const deadlineMs = new Date(deadlineIso).getTime();

  if (status === 'REPORTED') {
    const diffMs = deadlineMs - nowMs;
    if (diffMs < 0) {
      return {
        label: `Overdue by ${formatDurationCompact(diffMs)}`,
        className: 'bg-rose-100 text-rose-800 border-rose-200',
        isOverdue: true,
      };
    }
    const isUrgent = diffMs < 24 * 60 * 60 * 1000;
    return {
      label: `Due in ${formatDurationCompact(diffMs)}`,
      className: isUrgent
        ? 'bg-amber-100 text-amber-900 border-amber-200'
        : 'bg-sky-50 text-sky-800 border-sky-200',
      isOverdue: false,
    };
  }

  if (acknowledgedAtIso) {
    const ackMs = new Date(acknowledgedAtIso).getTime();
    if (ackMs <= deadlineMs) {
      return {
        label: 'Ack. on time',
        className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
        isOverdue: false,
      };
    }
    return {
      label: 'Ack. late',
      className: 'bg-amber-50 text-amber-800 border-amber-200',
      isOverdue: false,
    };
  }

  return {
    label: 'Closed',
    className: 'bg-slate-100 text-slate-600 border-slate-200',
    isOverdue: false,
  };
}
