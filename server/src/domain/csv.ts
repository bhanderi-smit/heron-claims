import type { UserRole } from './enums.js';

export interface ClaimCsvRowData {
  claimReference: string;
  externalReference: string | null;
  status: string;
  priority: string | null;
  receivedAt: string;
  acknowledgementDeadlineAt: string;
  acknowledgedAt: string | null;
  policyNumber: string | null;
  policyholderName: string | null;
  policyholderDob?: string | null;
  coverType: string | null;
  incidentDate: string | null;
  typeOfLoss: string | null;
  amountClaimed: string | null;
  settlementAmount: string | null;
  excessSnapshot: string | null;
  amountPayable: string | null;
  totalPaid: string;
  approvedAt: string | null;
  settledAt: string | null;
  extractionStatus: string;
  matchedRuleName: string | null;
  deniedReason: string | null;
  description: string | null;
}

const FORMULA_PREFIX_RE = /^[=+@\t\r]|^-(?![0-9.])/;

/**
 * Escapes a single CSV cell per RFC 4180 while:
 * 1. Flattening embedded CR/LF newlines to a single space so every claim occupies strictly
 *    one line (`wc -l === rowCount + 1`) and parses cleanly in spreadsheets/CLI tools.
 * 2. Neutralizing leading spreadsheet formula triggers (`=`, `+`, `@`, `\t`, non-numeric `-`).
 */
export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }

  let str = String(value).replace(/\r\n|\r|\n/g, ' ');
  if (FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }

  if (str.includes(',') || str.includes('"')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatCsvRow(cells: Array<string | number | null | undefined>): string {
  return cells.map(escapeCsvCell).join(',') + '\n';
}

/**
 * Role-aware CSV columns (E1, multi-tenant-security-review §3.5):
 * - HANDLER exports strictly omit `policyholder_dob` from headers & rows.
 * - ADJUSTER and ADMIN exports include `policyholder_dob`.
 */
export function includePolicyholderDobInCsv(role: UserRole): boolean {
  return role === 'ADJUSTER' || role === 'ADMIN';
}

export function getClaimCsvHeaders(role: UserRole): string[] {
  const includeDob = includePolicyholderDobInCsv(role);
  return [
    'claim_reference',
    'external_reference',
    'status',
    'priority',
    'received_at',
    'acknowledgement_deadline_at',
    'acknowledged_at',
    'policy_number',
    'policyholder_name',
    ...(includeDob ? ['policyholder_dob'] : []),
    'cover_type',
    'incident_date',
    'type_of_loss',
    'amount_claimed',
    'settlement_amount',
    'excess_snapshot',
    'amount_payable',
    'total_paid',
    'approved_at',
    'settled_at',
    'extraction_status',
    'matched_rule_name',
    'denied_reason',
    'description',
  ];
}

export function formatClaimCsvLine(row: ClaimCsvRowData, role: UserRole): string {
  const includeDob = includePolicyholderDobInCsv(role);
  const cells: Array<string | number | null | undefined> = [
    row.claimReference,
    row.externalReference,
    row.status,
    row.priority,
    row.receivedAt,
    row.acknowledgementDeadlineAt,
    row.acknowledgedAt,
    row.policyNumber,
    row.policyholderName,
    ...(includeDob ? [row.policyholderDob ?? ''] : []),
    row.coverType,
    row.incidentDate,
    row.typeOfLoss,
    row.amountClaimed,
    row.settlementAmount,
    row.excessSnapshot,
    row.amountPayable,
    row.totalPaid,
    row.approvedAt,
    row.settledAt,
    row.extractionStatus,
    row.matchedRuleName,
    row.deniedReason,
    row.description,
  ];
  return formatCsvRow(cells);
}
