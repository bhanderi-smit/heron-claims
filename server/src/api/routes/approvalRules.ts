import { Router, type Request, type Response } from 'express';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  parseApproverUserIdsJson,
  parseConditionsJson,
  toApprovalRuleDto,
  type ApprovalRuleDto,
  type ApprovalRuleRow,
  type NamedApproverSummary,
} from '../../domain/approvalRules.js';
import type { UserRole } from '../../domain/enums.js';
import {
  approvalRuleFullConfigSchema,
  createApprovalRuleSchema,
  reorderApprovalRulesSchema,
  updateApprovalRuleSchema,
} from '../../domain/schemas.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { badRequest, notFound } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import { writeAuditLog } from '../services/audit.js';

type ApprovalRuleQueryRow = ApprovalRuleRow & RowDataPacket;

interface UserSummaryRow extends RowDataPacket {
  id: string;
  full_name: string;
  email: string;
  role: UserRole;
  is_active: number | boolean;
}

interface MaxOrderRow extends RowDataPacket {
  max_order: number | null;
}

interface RuleOrderRow extends RowDataPacket {
  id: string;
  priority_order: number;
}

const RULE_SELECT_COLUMNS = `
  id, organisation_id, name, priority_order, is_active, combinator,
  conditions_json, outcome_type, required_approvals, approver_group_type,
  approver_user_ids_json, priority_level, deny_reason, created_at, updated_at
`;

async function loadNamedApproverMap(
  executor: Pool | PoolConnection,
  organisationId: string,
  rows: ReadonlyArray<ApprovalRuleRow>,
): Promise<Map<string, NamedApproverSummary>> {
  const userIds = new Set<string>();
  for (const row of rows) {
    const ids = parseApproverUserIdsJson(row.approver_user_ids_json);
    if (ids) {
      for (const id of ids) {
        userIds.add(id);
      }
    }
  }

  const map = new Map<string, NamedApproverSummary>();
  if (userIds.size === 0) {
    return map;
  }

  const idList = Array.from(userIds);
  const placeholders = idList.map(() => '?').join(', ');
  const [userRows] = await executor.execute<UserSummaryRow[]>(
    `SELECT id, full_name, email, role, is_active
     FROM users
     WHERE organisation_id = ? AND id IN (${placeholders})`,
    [organisationId, ...idList],
  );

  for (const u of userRows) {
    map.set(u.id, {
      id: u.id,
      fullName: u.full_name,
      email: u.email,
      role: u.role,
      isActive: Boolean(u.is_active),
    });
  }

  return map;
}

async function validateNamedApproverUsers(
  executor: Pool | PoolConnection,
  organisationId: string,
  approverUserIds: string[],
): Promise<Map<string, NamedApproverSummary>> {
  const placeholders = approverUserIds.map(() => '?').join(', ');
  const [userRows] = await executor.execute<UserSummaryRow[]>(
    `SELECT id, full_name, email, role, is_active
     FROM users
     WHERE organisation_id = ?
       AND id IN (${placeholders})
       AND is_active = 1
       AND role IN ('ADJUSTER', 'ADMIN')`,
    [organisationId, ...approverUserIds],
  );

  if (userRows.length !== approverUserIds.length) {
    throw badRequest(
      'INVALID_APPROVER_USERS',
      'All named approvers must be active Adjuster or Admin users in this organisation',
    );
  }

  const map = new Map<string, NamedApproverSummary>();
  for (const u of userRows) {
    map.set(u.id, {
      id: u.id,
      fullName: u.full_name,
      email: u.email,
      role: u.role,
      isActive: Boolean(u.is_active),
    });
  }
  return map;
}

async function fetchOrderedRuleDtos(
  executor: Pool | PoolConnection,
  organisationId: string,
): Promise<ApprovalRuleDto[]> {
  const [rows] = await executor.execute<ApprovalRuleQueryRow[]>(
    `SELECT ${RULE_SELECT_COLUMNS}
     FROM approval_rules
     WHERE organisation_id = ?
     ORDER BY priority_order ASC, id ASC`,
    [organisationId],
  );
  const userMap = await loadNamedApproverMap(executor, organisationId, rows);
  return rows.map((row) => toApprovalRuleDto(row, userMap));
}

export function createApprovalRulesRouter(): Router {
  const router = Router();

  router.use(requireAuth, requireRoles('ADMIN'));

  // GET /api/v1/approval-rules — List organisation approval rules ordered by priority_order ASC
  router.get('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const pool = getDbPool();
    const rules = await fetchOrderedRuleDtos(pool, auth.organisationId);
    res.status(200).json({ data: rules });
  });

  // POST /api/v1/approval-rules — Create a new ordered approval rule
  router.post('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const input = createApprovalRuleSchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      let userMap = new Map<string, NamedApproverSummary>();
      if (input.outcomeType === 'REQUIRE_APPROVAL' && input.approverGroupType === 'NAMED_USERS') {
        userMap = await validateNamedApproverUsers(
          conn,
          auth.organisationId,
          input.approverUserIds ?? [],
        );
      }

      let priorityOrder = input.priorityOrder;
      if (priorityOrder === undefined) {
        const [maxRows] = await conn.execute<MaxOrderRow[]>(
          `SELECT MAX(priority_order) AS max_order
           FROM approval_rules
           WHERE organisation_id = ?
           FOR UPDATE`,
          [auth.organisationId],
        );
        priorityOrder = Number(maxRows[0]?.max_order ?? 0) + 1;
      }

      const id = generateUuidV7();
      const now = new Date();

      const isAutoDeny = input.outcomeType === 'AUTO_DENY';
      const requiredApprovals = isAutoDeny ? null : (input.requiredApprovals ?? 1);
      const approverGroupType = isAutoDeny ? null : (input.approverGroupType ?? 'ALL_ADJUSTERS');
      const approverUserIdsJson =
        !isAutoDeny && approverGroupType === 'NAMED_USERS'
          ? JSON.stringify(input.approverUserIds ?? [])
          : null;
      const priorityLevel = isAutoDeny ? null : (input.priorityLevel ?? 'NORMAL');
      const denyReason = isAutoDeny ? (input.denyReason?.trim() ?? null) : null;

      await conn.execute(
        `INSERT INTO approval_rules (
           id, organisation_id, name, priority_order, is_active, combinator,
           conditions_json, outcome_type, required_approvals, approver_group_type,
           approver_user_ids_json, priority_level, deny_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          auth.organisationId,
          input.name,
          priorityOrder,
          input.isActive ? 1 : 0,
          input.combinator,
          JSON.stringify(input.conditions),
          input.outcomeType,
          requiredApprovals,
          approverGroupType,
          approverUserIdsJson,
          priorityLevel,
          denyReason,
          now,
          now,
        ],
      );

      const [rows] = await conn.execute<ApprovalRuleQueryRow[]>(
        `SELECT ${RULE_SELECT_COLUMNS}
         FROM approval_rules
         WHERE id = ? AND organisation_id = ?
         LIMIT 1`,
        [id, auth.organisationId],
      );

      const dto = toApprovalRuleDto(rows[0]!, userMap);

      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'APPROVAL_RULE',
        entityId: id,
        action: 'APPROVAL_RULE_CREATED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: null,
          after: dto,
        },
      });

      await conn.commit();
      res.status(201).json({ rule: dto });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  // PUT /api/v1/approval-rules/reorder — Atomically reorder all approval rules in the organisation
  router.put('/reorder', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const input = reorderApprovalRulesSchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [existingRows] = await conn.execute<RuleOrderRow[]>(
        `SELECT id, priority_order
         FROM approval_rules
         WHERE organisation_id = ?
         ORDER BY priority_order ASC, id ASC
         FOR UPDATE`,
        [auth.organisationId],
      );

      const existingIdSet = new Set(existingRows.map((r) => r.id));

      for (const requestedId of input.ruleIds) {
        if (!existingIdSet.has(requestedId)) {
          throw notFound('APPROVAL_RULE_NOT_FOUND', 'One or more approval rules were not found');
        }
      }

      if (input.ruleIds.length !== existingIdSet.size) {
        throw badRequest(
          'INCOMPLETE_RULE_REORDER',
          'ruleIds must include every approval rule in the organisation',
        );
      }

      const beforeOrder = existingRows.map((r) => ({
        id: r.id,
        priorityOrder: Number(r.priority_order),
      }));

      const now = new Date();
      for (let i = 0; i < input.ruleIds.length; i++) {
        await conn.execute(
          `UPDATE approval_rules
           SET priority_order = ?, updated_at = ?
           WHERE id = ? AND organisation_id = ?`,
          [i + 1, now, input.ruleIds[i]!, auth.organisationId],
        );
      }

      const afterOrder = input.ruleIds.map((id, idx) => ({
        id,
        priorityOrder: idx + 1,
      }));

      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'APPROVAL_RULE',
        entityId: input.ruleIds[0]!,
        action: 'APPROVAL_RULES_REORDERED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: { order: beforeOrder },
          after: { order: afterOrder },
        },
      });

      const updatedRules = await fetchOrderedRuleDtos(conn, auth.organisationId);
      await conn.commit();

      res.status(200).json({ data: updatedRules });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  // PATCH /api/v1/approval-rules/:id — Update an approval rule (tenant-scoped 404)
  router.patch('/:id', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const ruleId = String(req.params.id ?? '');
    const patch = updateApprovalRuleSchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [existingRows] = await conn.execute<ApprovalRuleQueryRow[]>(
        `SELECT ${RULE_SELECT_COLUMNS}
         FROM approval_rules
         WHERE id = ? AND organisation_id = ?
         LIMIT 1
         FOR UPDATE`,
        [ruleId, auth.organisationId],
      );

      const existing = existingRows[0];
      if (!existing) {
        throw notFound('APPROVAL_RULE_NOT_FOUND', 'Approval rule not found');
      }

      const beforeUserMap = await loadNamedApproverMap(conn, auth.organisationId, [existing]);
      const beforeDto = toApprovalRuleDto(existing, beforeUserMap);

      const mergedOutcome = patch.outcomeType ?? existing.outcome_type;
      const mergedApproverGroupType =
        mergedOutcome === 'AUTO_DENY'
          ? null
          : patch.approverGroupType !== undefined
            ? patch.approverGroupType
            : existing.approver_group_type;

      const mergedCandidate = {
        name: patch.name ?? existing.name,
        priorityOrder: patch.priorityOrder ?? Number(existing.priority_order),
        isActive: patch.isActive ?? Boolean(existing.is_active),
        combinator: patch.combinator ?? existing.combinator,
        conditions: patch.conditions ?? parseConditionsJson(existing.conditions_json),
        outcomeType: mergedOutcome,
        requiredApprovals:
          mergedOutcome === 'AUTO_DENY'
            ? null
            : patch.requiredApprovals !== undefined
              ? patch.requiredApprovals
              : existing.required_approvals !== null
                ? Number(existing.required_approvals)
                : null,
        approverGroupType: mergedApproverGroupType,
        approverUserIds:
          mergedOutcome === 'AUTO_DENY' || mergedApproverGroupType !== 'NAMED_USERS'
            ? null
            : patch.approverUserIds !== undefined
              ? patch.approverUserIds
              : parseApproverUserIdsJson(existing.approver_user_ids_json),
        priorityLevel:
          mergedOutcome === 'AUTO_DENY'
            ? null
            : patch.priorityLevel !== undefined
              ? patch.priorityLevel
              : existing.priority_level,
        denyReason:
          mergedOutcome === 'AUTO_DENY'
            ? patch.denyReason !== undefined
              ? patch.denyReason
              : existing.deny_reason
            : null,
      };

      // Validate full merged configuration (throws ZodError -> 400 VALIDATION_ERROR on invalid combo)
      const validated = approvalRuleFullConfigSchema.parse(mergedCandidate);

      let afterUserMap = new Map<string, NamedApproverSummary>();
      if (
        validated.outcomeType === 'REQUIRE_APPROVAL' &&
        validated.approverGroupType === 'NAMED_USERS'
      ) {
        afterUserMap = await validateNamedApproverUsers(
          conn,
          auth.organisationId,
          validated.approverUserIds ?? [],
        );
      }

      const now = new Date();
      const isAutoDeny = validated.outcomeType === 'AUTO_DENY';

      await conn.execute(
        `UPDATE approval_rules
         SET name = ?,
             priority_order = ?,
             is_active = ?,
             combinator = ?,
             conditions_json = ?,
             outcome_type = ?,
             required_approvals = ?,
             approver_group_type = ?,
             approver_user_ids_json = ?,
             priority_level = ?,
             deny_reason = ?,
             updated_at = ?
         WHERE id = ? AND organisation_id = ?`,
        [
          validated.name,
          validated.priorityOrder ?? Number(existing.priority_order),
          validated.isActive ? 1 : 0,
          validated.combinator,
          JSON.stringify(validated.conditions),
          validated.outcomeType,
          isAutoDeny ? null : (validated.requiredApprovals ?? 1),
          isAutoDeny ? null : (validated.approverGroupType ?? 'ALL_ADJUSTERS'),
          !isAutoDeny && validated.approverGroupType === 'NAMED_USERS'
            ? JSON.stringify(validated.approverUserIds ?? [])
            : null,
          isAutoDeny ? null : (validated.priorityLevel ?? 'NORMAL'),
          isAutoDeny ? (validated.denyReason?.trim() ?? null) : null,
          now,
          ruleId,
          auth.organisationId,
        ],
      );

      const [updatedRows] = await conn.execute<ApprovalRuleQueryRow[]>(
        `SELECT ${RULE_SELECT_COLUMNS}
         FROM approval_rules
         WHERE id = ? AND organisation_id = ?
         LIMIT 1`,
        [ruleId, auth.organisationId],
      );

      const afterDto = toApprovalRuleDto(updatedRows[0]!, afterUserMap);

      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'APPROVAL_RULE',
        entityId: ruleId,
        action: 'APPROVAL_RULE_UPDATED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: beforeDto,
          after: afterDto,
        },
      });

      await conn.commit();
      res.status(200).json({ rule: afterDto });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  // DELETE /api/v1/approval-rules/:id — Delete an approval rule and compact remaining priority_order
  router.delete('/:id', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const ruleId = String(req.params.id ?? '');
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [existingRows] = await conn.execute<ApprovalRuleQueryRow[]>(
        `SELECT ${RULE_SELECT_COLUMNS}
         FROM approval_rules
         WHERE id = ? AND organisation_id = ?
         LIMIT 1
         FOR UPDATE`,
        [ruleId, auth.organisationId],
      );

      const existing = existingRows[0];
      if (!existing) {
        throw notFound('APPROVAL_RULE_NOT_FOUND', 'Approval rule not found');
      }

      const beforeUserMap = await loadNamedApproverMap(conn, auth.organisationId, [existing]);
      const beforeDto = toApprovalRuleDto(existing, beforeUserMap);

      await conn.execute(
        `DELETE FROM approval_rules WHERE id = ? AND organisation_id = ?`,
        [ruleId, auth.organisationId],
      );

      // Re-compact remaining priority_order values to 1..N
      const [remainingRows] = await conn.execute<RuleOrderRow[]>(
        `SELECT id, priority_order
         FROM approval_rules
         WHERE organisation_id = ?
         ORDER BY priority_order ASC, id ASC
         FOR UPDATE`,
        [auth.organisationId],
      );

      const now = new Date();
      for (let i = 0; i < remainingRows.length; i++) {
        const row = remainingRows[i]!;
        if (Number(row.priority_order) !== i + 1) {
          await conn.execute(
            `UPDATE approval_rules
             SET priority_order = ?, updated_at = ?
             WHERE id = ? AND organisation_id = ?`,
            [i + 1, now, row.id, auth.organisationId],
          );
        }
      }

      await writeAuditLog(conn, {
        organisationId: auth.organisationId,
        entityType: 'APPROVAL_RULE',
        entityId: ruleId,
        action: 'APPROVAL_RULE_DELETED',
        actorType: 'USER',
        actorUserId: auth.userId,
        changes: {
          before: beforeDto,
          after: null,
        },
      });

      await conn.commit();
      res.status(200).json({ deleted: true, id: ruleId });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  });

  return router;
}
