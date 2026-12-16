import type { CoverType, UserRole } from './enums.js';

export const DOB_MASKED_PLACEHOLDER = '••••-••-••';

export interface PolicyRow {
  id: string;
  organisation_id: string;
  policy_number: string;
  policyholder_name: string;
  policyholder_dob: string;
  cover_type: CoverType;
  excess_amount: string;
  created_by_user_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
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

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function normalizeDateOnly(val: Date | string): string {
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10);
  }
  return val.slice(0, 10);
}

/**
 * Central role-aware Policy DTO projection (ADR-013, E1):
 * - HANDLER receives policyholderDob: null and policyholderDobMasked: "••••-••-••"
 * - ADJUSTER and ADMIN receive the real YYYY-MM-DD in policyholderDob
 */
export function toPolicyDto(row: PolicyRow, actorRole: UserRole): PolicyDto {
  const isHandler = actorRole === 'HANDLER';
  return {
    id: row.id,
    organisationId: row.organisation_id,
    policyNumber: row.policy_number,
    policyholderName: row.policyholder_name,
    policyholderDob: isHandler ? null : normalizeDateOnly(row.policyholder_dob),
    policyholderDobMasked: DOB_MASKED_PLACEHOLDER,
    coverType: row.cover_type,
    excessAmount: String(row.excess_amount),
    createdByUserId: row.created_by_user_id,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}
