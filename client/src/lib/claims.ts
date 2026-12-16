import type {
  ClaimStatus,
  ExtractedFieldResult,
  ExtractionStatus,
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
