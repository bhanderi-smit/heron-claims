import { Router, type Request, type Response } from 'express';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  calculateDaysFromIncidentToReceipt,
  evaluateDraftRuleAgainstClaim,
  parseApproverUserIdsJson,
  parseConditionsJson,
  PREVIEW_CHUNK_SIZE,
  PREVIEW_SCAN_LIMIT,
  toApprovalRuleDto,
  toEvaluableApprovalRule,
  type ApprovalRuleDto,
  type ApprovalRulePreviewClaimDto,
  type ApprovalRulePreviewResponseDto,
  type ApprovalRuleRow,
  type EvaluableApprovalRule,
  type NamedApproverSummary,
} from '../../domain/approvalRules.js';
import type { ClaimStatus, CoverType, TypeOfLoss, UserRole } from '../../domain/enums.js';
import {
  approvalRuleFullConfigSchema,
  createApprovalRuleSchema,
  previewApprovalRuleSchema,
  reorderApprovalRulesSchema,
  updateApprovalRuleSchema,
} from '../../domain/schemas.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { badRequest, notFound } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';
import { previewRateLimit } from '../middleware/rateLimit.js';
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

interface OrgTimezoneRow extends RowDataPacket {
  timezone: string;
}

interface CountRow extends RowDataPacket {
  cnt: number;
}

/**
 * Strictly DOB-free lean projection for DEF-1 draft approval rule dry-run preview.
 */
interface PreviewClaimRow extends RowDataPacket {
  id: string;
  claim_reference: string;
  status: ClaimStatus;
  received_at: Date | string;
  incident_date: Date | string | null;
  type_of_loss: TypeOfLoss | null;
  amount_claimed: string | null;
  policy_id: string | null;
  policy_number_value: string | null;
  policyholder_name_value: string | null;
  p_policy_number: string | null;
  p_policyholder_name: string | null;
  p_cover_type: CoverType | null;
}

const PREVIEW_CLAIM_SELECT = `
  c.id, c.claim_reference, c.status, c.received_at, c.incident_date,
  c.type_of_loss, c.amount_claimed, c.policy_id,
  c.policy_number_value, c.policyholder_name_value,
  p.policy_number AS p_policy_number,
  p.policyholder_name AS p_policyholder_name,
  p.cover_type AS p_cover_type
`;

function toDateObj(val: Date | string): Date {
  return val instanceof Date ? val : new Date(val);
}

function toNullableDateOnly(val: Date | string | null): string | null {
  if (val === null) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

/**
 * Index-native keyset stream over claims for a single status (idx_claims_org_status_received)
 * or all statuses (idx_claims_org_received_id) with ZERO filesort and ZERO policyholder_dob selection.
 */
class PreviewClaimKeysetStream {
  private buffer: PreviewClaimRow[] = [];
  private index = 0;
  private exhausted = false;
  private cursorReceivedAt: Date | null = null;
  private cursorId: string | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly organisationId: string,
    private readonly statusFilter: ClaimStatus | null,
  ) {}

  private async refill(): Promise<void> {
    if (this.exhausted) return;
    const conditions: string[] = ['c.organisation_id = ?'];
    const params: Array<string | Date> = [this.organisationId];

    if (this.statusFilter !== null) {
      conditions.push('c.status = ?');
      params.push(this.statusFilter);
    }

    if (this.cursorReceivedAt !== null && this.cursorId !== null) {
      conditions.push('(c.received_at < ? OR (c.received_at = ? AND c.id < ?))');
      params.push(this.cursorReceivedAt, this.cursorReceivedAt, this.cursorId);
    }

    const indexHint =
      this.statusFilter !== null
        ? 'FORCE INDEX (idx_claims_org_status_received)'
        : 'FORCE INDEX (idx_claims_org_received_id)';

    const [rows] = await this.pool.execute<PreviewClaimRow[]>(
      `SELECT ${PREVIEW_CLAIM_SELECT}
       FROM claims c ${indexHint}
       LEFT JOIN policies p
         ON p.id = c.policy_id AND p.organisation_id = c.organisation_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY c.received_at DESC, c.id DESC
       LIMIT ${PREVIEW_CHUNK_SIZE}`,
      params,
    );

    this.buffer = rows;
    this.index = 0;
    if (rows.length < PREVIEW_CHUNK_SIZE) {
      this.exhausted = true;
    }
    if (rows.length > 0) {
      const last = rows[rows.length - 1]!;
      this.cursorReceivedAt = toDateObj(last.received_at);
      this.cursorId = last.id;
    }
  }

  async peek(): Promise<PreviewClaimRow | null> {
    if (this.index < this.buffer.length) {
      return this.buffer[this.index]!;
    }
    if (this.exhausted) {
      return null;
    }
    await this.refill();
    return this.index < this.buffer.length ? this.buffer[this.index]! : null;
  }

  consume(): PreviewClaimRow | null {
    if (this.index >= this.buffer.length) return null;
    return this.buffer[this.index++] ?? null;
  }
}

function isRowNewer(a: PreviewClaimRow, b: PreviewClaimRow): boolean {
  const aMs = toDateObj(a.received_at).getTime();
  const bMs = toDateObj(b.received_at).getTime();
  if (aMs !== bMs) {
    return aMs > bMs;
  }
  return a.id > b.id;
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

  // POST /api/v1/approval-rules/preview — Read-only dry-run preview of a draft rule against existing org claims (DEF-1)
  router.post('/preview', previewRateLimit, async (req: Request, res: Response) => {
    const auth = req.auth!;
    const input = previewApprovalRuleSchema.parse(req.body);
    const pool = getDbPool();

    // Load org timezone and existing rules in parallel (strictly read-only, zero mutations/audit)
    const [[orgRows], [allRuleRows]] = await Promise.all([
      pool.execute<OrgTimezoneRow[]>(
        `SELECT timezone FROM organisations WHERE id = ? LIMIT 1`,
        [auth.organisationId],
      ),
      pool.execute<ApprovalRuleQueryRow[]>(
        `SELECT ${RULE_SELECT_COLUMNS}
         FROM approval_rules
         WHERE organisation_id = ?
         ORDER BY priority_order ASC, id ASC`,
        [auth.organisationId],
      ),
    ]);

    const orgTimezone = orgRows[0]?.timezone ?? 'Europe/London';

    let editingExistingRule: ApprovalRuleQueryRow | undefined;
    if (input.editingRuleId !== undefined) {
      editingExistingRule = allRuleRows.find((r) => r.id === input.editingRuleId);
      if (!editingExistingRule) {
        throw notFound('APPROVAL_RULE_NOT_FOUND', 'Approval rule not found');
      }
    }

    const maxExistingOrder = allRuleRows.reduce(
      (max, r) => Math.max(max, Number(r.priority_order)),
      0,
    );
    const draftPriorityOrder =
      input.priorityOrder ??
      (editingExistingRule ? Number(editingExistingRule.priority_order) : maxExistingOrder + 1);

    // Higher-priority active rules that evaluate BEFORE this draft rule under first-match-wins (E5)
    const higherPriorityActiveRules: EvaluableApprovalRule[] = allRuleRows
      .filter((r) => {
        if (!Boolean(r.is_active)) return false;
        if (input.editingRuleId && r.id === input.editingRuleId) return false;
        const order = Number(r.priority_order);
        if (order < draftPriorityOrder) return true;
        if (order === draftPriorityOrder && input.editingRuleId && r.id < input.editingRuleId) {
          return true;
        }
        return false;
      })
      .map(toEvaluableApprovalRule)
      .filter((r) => r.conditions.length > 0);

    // Exact covering-index count of claims in scope
    let totalInScope = 0;
    if (input.statusScope === 'OPEN') {
      const [[repRows], [infoRows]] = await Promise.all([
        pool.execute<CountRow[]>(
          `SELECT COUNT(*) AS cnt FROM claims WHERE organisation_id = ? AND status = 'REPORTED'`,
          [auth.organisationId],
        ),
        pool.execute<CountRow[]>(
          `SELECT COUNT(*) AS cnt FROM claims WHERE organisation_id = ? AND status = 'INFORMATION_REQUESTED'`,
          [auth.organisationId],
        ),
      ]);
      totalInScope = Number(repRows[0]?.cnt ?? 0) + Number(infoRows[0]?.cnt ?? 0);
    } else {
      const [allCountRows] = await pool.execute<CountRow[]>(
        `SELECT COUNT(*) AS cnt FROM claims WHERE organisation_id = ?`,
        [auth.organisationId],
      );
      totalInScope = Number(allCountRows[0]?.cnt ?? 0);
    }

    const streams: PreviewClaimKeysetStream[] =
      input.statusScope === 'OPEN'
        ? [
            new PreviewClaimKeysetStream(pool, auth.organisationId, 'REPORTED'),
            new PreviewClaimKeysetStream(pool, auth.organisationId, 'INFORMATION_REQUESTED'),
          ]
        : [new PreviewClaimKeysetStream(pool, auth.organisationId, null)];

    let scannedCount = 0;
    let matchedCount = 0;
    let effectiveWinCount = 0;
    let shadowedCount = 0;

    const shadowedRuleCounts = new Map<
      string,
      { ruleId: string; ruleName: string; priorityOrder: number; count: number }
    >();
    const winningSamples: ApprovalRulePreviewClaimDto[] = [];
    const shadowedSamples: ApprovalRulePreviewClaimDto[] = [];

    const draftEvaluable = {
      combinator: input.combinator,
      conditions: input.conditions,
    };

    while (scannedCount < PREVIEW_SCAN_LIMIT) {
      let bestStream: PreviewClaimKeysetStream | null = null;
      let bestRow: PreviewClaimRow | null = null;

      for (const stream of streams) {
        const candidate = await stream.peek();
        if (!candidate) continue;
        if (!bestRow || isRowNewer(candidate, bestRow)) {
          bestRow = candidate;
          bestStream = stream;
        }
      }

      if (!bestStream || !bestRow) {
        break;
      }

      bestStream.consume();
      scannedCount += 1;

      const receivedAt = toDateObj(bestRow.received_at);
      const incidentDate = toNullableDateOnly(bestRow.incident_date);
      const ctx = {
        amountClaimed: bestRow.amount_claimed,
        typeOfLoss: bestRow.type_of_loss,
        coverType: bestRow.p_cover_type ?? null,
        receivedAt,
        incidentDate,
        orgTimezone,
      };

      const outcome = evaluateDraftRuleAgainstClaim(
        draftEvaluable,
        higherPriorityActiveRules,
        ctx,
      );

      if (!outcome.matched) {
        continue;
      }

      matchedCount += 1;

      if (outcome.wouldWin) {
        effectiveWinCount += 1;
        if (winningSamples.length < input.sampleLimit) {
          winningSamples.push({
            id: bestRow.id,
            claimReference: bestRow.claim_reference,
            status: bestRow.status,
            receivedAt: receivedAt.toISOString(),
            incidentDate,
            daysFromIncidentToReceipt: calculateDaysFromIncidentToReceipt(
              receivedAt,
              incidentDate,
              orgTimezone,
            ),
            typeOfLoss: bestRow.type_of_loss,
            amountClaimed: bestRow.amount_claimed !== null ? String(bestRow.amount_claimed) : null,
            coverType: bestRow.p_cover_type ?? null,
            policyNumber: bestRow.p_policy_number ?? bestRow.policy_number_value ?? null,
            policyholderName: bestRow.p_policyholder_name ?? bestRow.policyholder_name_value ?? null,
            wouldWin: true,
            shadowedByRuleId: null,
            shadowedByRuleName: null,
            shadowedByRulePriorityOrder: null,
          });
        }
      } else {
        shadowedCount += 1;
        const shadower = outcome.shadowedByRule!;
        const existingBucket = shadowedRuleCounts.get(shadower.id);
        if (existingBucket) {
          existingBucket.count += 1;
        } else {
          shadowedRuleCounts.set(shadower.id, {
            ruleId: shadower.id,
            ruleName: shadower.name,
            priorityOrder: shadower.priorityOrder,
            count: 1,
          });
        }

        if (shadowedSamples.length < input.sampleLimit) {
          shadowedSamples.push({
            id: bestRow.id,
            claimReference: bestRow.claim_reference,
            status: bestRow.status,
            receivedAt: receivedAt.toISOString(),
            incidentDate,
            daysFromIncidentToReceipt: calculateDaysFromIncidentToReceipt(
              receivedAt,
              incidentDate,
              orgTimezone,
            ),
            typeOfLoss: bestRow.type_of_loss,
            amountClaimed: bestRow.amount_claimed !== null ? String(bestRow.amount_claimed) : null,
            coverType: bestRow.p_cover_type ?? null,
            policyNumber: bestRow.p_policy_number ?? bestRow.policy_number_value ?? null,
            policyholderName: bestRow.p_policyholder_name ?? bestRow.policyholder_name_value ?? null,
            wouldWin: false,
            shadowedByRuleId: shadower.id,
            shadowedByRuleName: shadower.name,
            shadowedByRulePriorityOrder: shadower.priorityOrder,
          });
        }
      }
    }

    const isTruncated = totalInScope > scannedCount;
    const estimatedMatchedTotal =
      isTruncated && scannedCount > 0
        ? Math.round((matchedCount / scannedCount) * totalInScope)
        : null;
    const estimatedEffectiveWinTotal =
      isTruncated && scannedCount > 0
        ? Math.round((effectiveWinCount / scannedCount) * totalInScope)
        : null;

    // Prioritize effective-win samples first, then fill remaining sample slots with shadowed matches
    const remainingSlots = Math.max(0, input.sampleLimit - winningSamples.length);
    const sampleClaims = [
      ...winningSamples,
      ...shadowedSamples.slice(0, remainingSlots),
    ];

    const shadowedByRules = Array.from(shadowedRuleCounts.values()).sort(
      (a, b) => a.priorityOrder - b.priorityOrder || b.count - a.count,
    );

    const preview: ApprovalRulePreviewResponseDto = {
      statusScope: input.statusScope,
      totalInScope,
      scannedCount,
      scanLimit: PREVIEW_SCAN_LIMIT,
      isTruncated,
      matchedCount,
      effectiveWinCount,
      shadowedCount,
      estimatedMatchedTotal,
      estimatedEffectiveWinTotal,
      draftPriorityOrder,
      draftIsActive: input.isActive,
      draftOutcomeType: input.outcomeType,
      higherPriorityActiveRulesCount: higherPriorityActiveRules.length,
      shadowedByRules,
      sampleClaims,
    };

    res.status(200).json({ preview });
  });

  // POST /api/v1/approval-rules — Create a new ordered approval rule
  router.post('/', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const input = createApprovalRuleSchema.parse(req.body);
    const pool = getDbPool();
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      // Serialize rule ordering per organisation via a PK record lock on the parent org row,
      // avoiding InnoDB gap locks on approval_rules(organisation_id, priority_order).
      await conn.execute(
        `SELECT id FROM organisations WHERE id = ? LIMIT 1 FOR UPDATE`,
        [auth.organisationId],
      );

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
           WHERE organisation_id = ?`,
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

      await conn.execute(
        `SELECT id FROM organisations WHERE id = ? LIMIT 1 FOR UPDATE`,
        [auth.organisationId],
      );

      const [existingRows] = await conn.execute<RuleOrderRow[]>(
        `SELECT id, priority_order
         FROM approval_rules
         WHERE organisation_id = ?
         ORDER BY priority_order ASC, id ASC`,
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

      await conn.execute(
        `SELECT id FROM organisations WHERE id = ? LIMIT 1 FOR UPDATE`,
        [auth.organisationId],
      );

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
         ORDER BY priority_order ASC, id ASC`,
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
