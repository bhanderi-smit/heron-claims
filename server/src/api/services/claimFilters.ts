import type { Pool, RowDataPacket } from 'mysql2/promise';
import { buildClaimVisibilityWhere, type ClaimVisibilityActor } from '../../domain/claimVisibility.js';
import { getLocalDayBoundsUtc } from '../../domain/deadlines.js';
import type { ClaimStatus, ExtractionStatus, TypeOfLoss, UserRole } from '../../domain/enums.js';

interface UserRoleActiveRow extends RowDataPacket {
  id: string;
  role: UserRole;
  is_active: number | boolean;
}

interface OrgTimezoneRow extends RowDataPacket {
  timezone: string;
}

export interface ClaimListFilterInput {
  status?: ClaimStatus;
  approverId?: string;
  typeOfLoss?: TypeOfLoss;
  policyId?: string;
  extractionStatus?: ExtractionStatus;
  receivedFrom?: string;
  receivedTo?: string;
  overdueOnly?: boolean;
  q?: string;
}

export interface BuiltClaimFilterWhere {
  emptyResult: boolean;
  conditions: string[];
  params: Array<string | number | Date | null>;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

/**
 * Shared claim filter + multi-tenant + Adjuster visibility SQL builder.
 * Used identically by `GET /api/v1/claims` and BullMQ `csv-export` worker so exports
 * honor the exact same filters, tenant boundary, and Adjuster visibility predicate.
 */
export async function buildClaimFilterWhere(
  pool: Pool,
  actor: ClaimVisibilityActor,
  filters: ClaimListFilterInput,
  now: Date = new Date(),
  alias = 'c',
): Promise<BuiltClaimFilterWhere> {
  const vis = buildClaimVisibilityWhere(actor, alias);
  const conditions: string[] = [vis.sql];
  const params: Array<string | number | Date | null> = [...vis.params];

  if (filters.status !== undefined) {
    conditions.push(`${alias}.status = ?`);
    params.push(filters.status);
  }

  if (filters.approverId !== undefined) {
    const [targetUserRows] = await pool.execute<UserRoleActiveRow[]>(
      `SELECT id, role, is_active
       FROM users
       WHERE id = ? AND organisation_id = ?
       LIMIT 1`,
      [filters.approverId, actor.organisationId],
    );
    const targetUser = targetUserRows[0];
    if (
      !targetUser ||
      !Boolean(targetUser.is_active) ||
      (targetUser.role !== 'ADJUSTER' && targetUser.role !== 'ADMIN')
    ) {
      return {
        emptyResult: true,
        conditions,
        params,
      };
    }

    conditions.push(`(
      ${alias}.status = 'IN_ASSESSMENT'
      AND ${alias}.acknowledged_by_user_id IS NOT NULL
      AND ${alias}.acknowledged_by_user_id <> ?
      AND (
        EXISTS (
          SELECT 1
          FROM claim_approver_assignments caa_f
          WHERE caa_f.claim_id = ${alias}.id
            AND caa_f.assessment_cycle = ${alias}.assessment_cycle
            AND caa_f.user_id = ?
        )
        OR (${alias}.approver_group_type = 'ALL_ADJUSTERS' AND ? = 'ADJUSTER')
        OR (${alias}.approver_group_type = 'ALL_ADMINS' AND ? = 'ADMIN')
      )
    )`);
    params.push(targetUser.id, targetUser.id, targetUser.role, targetUser.role);
  }

  if (filters.typeOfLoss !== undefined) {
    conditions.push(`${alias}.type_of_loss = ?`);
    params.push(filters.typeOfLoss);
  }

  if (filters.policyId !== undefined) {
    conditions.push(`${alias}.policy_id = ?`);
    params.push(filters.policyId);
  }

  if (filters.extractionStatus !== undefined) {
    conditions.push(`${alias}.extraction_status = ?`);
    params.push(filters.extractionStatus);
  }

  if (filters.receivedFrom !== undefined || filters.receivedTo !== undefined) {
    const [orgRows] = await pool.execute<OrgTimezoneRow[]>(
      `SELECT timezone FROM organisations WHERE id = ? LIMIT 1`,
      [actor.organisationId],
    );
    const orgTimezone = orgRows[0]?.timezone ?? 'Europe/London';
    if (filters.receivedFrom !== undefined) {
      const { startUtc } = getLocalDayBoundsUtc(filters.receivedFrom, orgTimezone);
      conditions.push(`${alias}.received_at >= ?`);
      params.push(startUtc);
    }
    if (filters.receivedTo !== undefined) {
      const { endUtc } = getLocalDayBoundsUtc(filters.receivedTo, orgTimezone);
      conditions.push(`${alias}.received_at <= ?`);
      params.push(endUtc);
    }
  }

  if (filters.overdueOnly === true) {
    conditions.push(`${alias}.status = 'REPORTED' AND ${alias}.acknowledgement_deadline_at < ?`);
    params.push(now);
  }

  if (filters.q !== undefined) {
    const pattern = `%${escapeLike(filters.q)}%`;
    conditions.push(
      `(${alias}.claim_reference LIKE ? ESCAPE "\\\\" OR ${alias}.policy_number_value LIKE ? ESCAPE "\\\\" OR ${alias}.policyholder_name_value LIKE ? ESCAPE "\\\\")`,
    );
    params.push(pattern, pattern, pattern);
  }

  return {
    emptyResult: false,
    conditions,
    params,
  };
}
