import type { UserRole } from './enums.js';

export interface ClaimVisibilityActor {
  organisationId: string;
  userId: string;
  role: UserRole;
}

export interface SqlPredicate {
  sql: string;
  params: string[];
}

/**
 * Central multi-tenant + Adjuster claim visibility SQL predicate (AGENTS.md §4.2, ARCHITECTURE.md §4).
 *
 * - HANDLER and ADMIN can view all claims within their organisation.
 * - ADJUSTER can ONLY view claims in their organisation where:
 *     (status = 'IN_ASSESSMENT'
 *      AND acknowledged_by_user_id <> :userId
 *      AND (approver_group_type = 'ALL_ADJUSTERS'
 *           OR EXISTS assignment in claim_approver_assignments for current assessment_cycle))
 *     OR EXISTS decision row in claim_decider_history for :userId.
 */
export function buildClaimVisibilityWhere(
  actor: ClaimVisibilityActor,
  alias = 'c',
): SqlPredicate {
  if (actor.role !== 'ADJUSTER') {
    return {
      sql: `${alias}.organisation_id = ?`,
      params: [actor.organisationId],
    };
  }

  return {
    sql: `${alias}.organisation_id = ? AND (
      (
        ${alias}.status = 'IN_ASSESSMENT'
        AND ${alias}.acknowledged_by_user_id IS NOT NULL
        AND ${alias}.acknowledged_by_user_id <> ?
        AND (
          ${alias}.approver_group_type = 'ALL_ADJUSTERS'
          OR EXISTS (
            SELECT 1
            FROM claim_approver_assignments caa
            WHERE caa.claim_id = ${alias}.id
              AND caa.assessment_cycle = ${alias}.assessment_cycle
              AND caa.user_id = ?
          )
        )
      )
      OR EXISTS (
        SELECT 1
        FROM claim_decider_history cdh
        WHERE cdh.claim_id = ${alias}.id
          AND cdh.user_id = ?
      )
    )`,
    params: [actor.organisationId, actor.userId, actor.userId, actor.userId],
  };
}
