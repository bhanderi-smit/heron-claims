import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { CLAIM_STATUSES, TYPES_OF_LOSS, type ClaimStatus, type TypeOfLoss } from '../../domain/enums.js';
import {
  formatBigIntMinorUnits,
  decimalStringToBigIntMinorUnits,
  resolveReportDateRange,
  roundPercentage,
  type OrgMonthBucket,
  type ReportAcknowledgementSlaMonth,
  type ReportFinancialsMonth,
  type ReportSummaryDto,
} from '../../domain/reports.js';
import { reportSummaryQuerySchema } from '../../domain/schemas.js';
import { getDbPool } from '../../infra/db.js';
import { badRequest, notFound } from '../errors.js';
import { requireAuth, requireRoles } from '../middleware/auth.js';

interface OrgConfigRow extends RowDataPacket {
  id: string;
  timezone: string;
  currency: string;
}

interface StateCountRow extends RowDataPacket {
  status: ClaimStatus;
  cnt: number | string;
}

interface LossCountRow extends RowDataPacket {
  type_of_loss: TypeOfLoss | null;
  cnt: number | string;
}

interface SlaMonthRow extends RowDataPacket {
  month_key: string | null;
  total_received: number | string;
  met_sla_count: number | string;
  missed_sla_count: number | string;
  pending_within_sla_count: number | string;
}

interface FinancialsMonthRow extends RowDataPacket {
  month_key: string | null;
  approved_claims_count: number | string;
  total_paid: string | number | null;
  total_still_payable: string | number | null;
}

interface SettleAvgRow extends RowDataPacket {
  settled_count: number | string;
  avg_days_to_settle: string | number | null;
}

function buildMonthCaseSql(
  columnExpr: string,
  buckets: OrgMonthBucket[],
): { sql: string; params: Date[] } {
  const branches: string[] = [];
  const params: Date[] = [];

  for (const bucket of buckets) {
    // Month key is strictly YYYY-MM generated from integers in buildOrgTimezoneMonthBuckets
    branches.push(`WHEN ${columnExpr} >= ? AND ${columnExpr} <= ? THEN '${bucket.month}'`);
    params.push(bucket.startUtc, bucket.endUtc);
  }

  return {
    sql: `CASE ${branches.join(' ')} ELSE NULL END`,
    params,
  };
}

export function createReportsRouter(): Router {
  const router = Router();

  router.use(requireAuth, requireRoles('ADMIN'));

  // GET /api/v1/reports/summary?from=&to=
  router.get('/summary', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const query = reportSummaryQuerySchema.parse(req.query);
    const pool = getDbPool();
    const now = new Date();

    const [orgRows] = await pool.execute<OrgConfigRow[]>(
      `SELECT id, timezone, currency FROM organisations WHERE id = ? LIMIT 1`,
      [auth.organisationId],
    );
    const org = orgRows[0];
    if (!org) {
      throw notFound('ORGANISATION_NOT_FOUND', 'Organisation not found');
    }

    let resolved;
    try {
      resolved = resolveReportDateRange(query.from, query.to, org.timezone, now);
    } catch (err) {
      throw badRequest(
        'INVALID_DATE_RANGE',
        err instanceof Error ? err.message : 'Invalid report date range',
      );
    }

    const { from, to, fromStartUtc, toEndUtc, months } = resolved;

    const receivedMonthCase = buildMonthCaseSql('received_at', months);
    const approvedMonthCase = buildMonthCaseSql('approved_at', months);

    // Run all 5 covering-index aggregations (zero MySQL named-zone CONVERT_TZ)
    const [
      [stateRows],
      [lossRows],
      [slaRows],
      [financialRows],
      [settleRows],
    ] = await Promise.all([
      // 1. byState (covering idx_claims_org_status_received)
      pool.execute<StateCountRow[]>(
        `SELECT status, COUNT(*) AS cnt
         FROM claims
         WHERE organisation_id = ?
           AND received_at >= ?
           AND received_at <= ?
         GROUP BY status`,
        [auth.organisationId, fromStartUtc, toEndUtc],
      ),

      // 2. byTypeOfLoss (covering idx_claims_org_loss_received)
      pool.execute<LossCountRow[]>(
        `SELECT type_of_loss, COUNT(*) AS cnt
         FROM claims
         WHERE organisation_id = ?
           AND received_at >= ?
           AND received_at <= ?
         GROUP BY type_of_loss`,
        [auth.organisationId, fromStartUtc, toEndUtc],
      ),

      // 3. acknowledgementSlaByMonth (covering idx_claims_org_report_ack)
      pool.execute<SlaMonthRow[]>(
        `SELECT
           ${receivedMonthCase.sql} AS month_key,
           COUNT(*) AS total_received,
           SUM(CASE WHEN acknowledged_at IS NOT NULL AND acknowledged_at <= acknowledgement_deadline_at THEN 1 ELSE 0 END) AS met_sla_count,
           SUM(CASE WHEN (acknowledged_at IS NOT NULL AND acknowledged_at > acknowledgement_deadline_at)
                     OR (acknowledged_at IS NULL AND ? > acknowledgement_deadline_at) THEN 1 ELSE 0 END) AS missed_sla_count,
           SUM(CASE WHEN acknowledged_at IS NULL AND ? <= acknowledgement_deadline_at THEN 1 ELSE 0 END) AS pending_within_sla_count
         FROM claims
         WHERE organisation_id = ?
           AND received_at >= ?
           AND received_at <= ?
         GROUP BY month_key`,
        [...receivedMonthCase.params, now, now, auth.organisationId, fromStartUtc, toEndUtc],
      ),

      // 4. financialsByMonth (covering idx_claims_org_report_approved, exact SQL DECIMAL fixed-point)
      pool.execute<FinancialsMonthRow[]>(
        `SELECT
           ${approvedMonthCase.sql} AS month_key,
           COUNT(*) AS approved_claims_count,
           COALESCE(SUM(total_paid), 0.00) AS total_paid,
           COALESCE(SUM(GREATEST(0.00, COALESCE(amount_payable, 0.00) - total_paid)), 0.00) AS total_still_payable
         FROM claims
         WHERE organisation_id = ?
           AND approved_at >= ?
           AND approved_at <= ?
           AND status IN ('APPROVED', 'PARTLY_PAID', 'SETTLED')
         GROUP BY month_key`,
        [...approvedMonthCase.params, auth.organisationId, fromStartUtc, toEndUtc],
      ),

      // 5. averageDaysToSettle (covering idx_claims_org_report_settle)
      pool.execute<SettleAvgRow[]>(
        `SELECT
           COUNT(*) AS settled_count,
           AVG(TIMESTAMPDIFF(SECOND, received_at, settled_at) / 86400.0) AS avg_days_to_settle
         FROM claims
         WHERE organisation_id = ?
           AND status = 'SETTLED'
           AND settled_at >= ?
           AND settled_at <= ?`,
        [auth.organisationId, fromStartUtc, toEndUtc],
      ),
    ]);

    // Assemble byState in canonical enum order
    const stateMap = new Map<ClaimStatus, number>();
    let totalClaimsReceived = 0;
    for (const row of stateRows) {
      const cnt = Number(row.cnt);
      stateMap.set(row.status, cnt);
      totalClaimsReceived += cnt;
    }
    const byState = CLAIM_STATUSES.map((status) => ({
      status,
      count: stateMap.get(status) ?? 0,
    }));

    // Assemble byTypeOfLoss in canonical enum order + unclassified count
    const lossMap = new Map<TypeOfLoss, number>();
    let unclassifiedLossCount = 0;
    for (const row of lossRows) {
      const cnt = Number(row.cnt);
      if (row.type_of_loss === null) {
        unclassifiedLossCount += cnt;
      } else {
        lossMap.set(row.type_of_loss, cnt);
      }
    }
    const byTypeOfLoss = TYPES_OF_LOSS.map((typeOfLoss) => ({
      typeOfLoss,
      count: lossMap.get(typeOfLoss) ?? 0,
    }));

    // Assemble acknowledgementSlaByMonth across every month bucket in range
    const slaByMonthMap = new Map<string, SlaMonthRow>();
    for (const row of slaRows) {
      if (row.month_key) {
        slaByMonthMap.set(row.month_key, row);
      }
    }
    let totalSlaMet = 0;
    let totalSlaMissed = 0;
    let totalSlaPending = 0;

    const acknowledgementSlaByMonth: ReportAcknowledgementSlaMonth[] = months.map((bucket) => {
      const row = slaByMonthMap.get(bucket.month);
      const totalReceived = Number(row?.total_received ?? 0);
      const metSlaCount = Number(row?.met_sla_count ?? 0);
      const missedSlaCount = Number(row?.missed_sla_count ?? 0);
      const pendingWithinSlaCount = Number(row?.pending_within_sla_count ?? 0);
      const evaluatedCount = metSlaCount + missedSlaCount;

      totalSlaMet += metSlaCount;
      totalSlaMissed += missedSlaCount;
      totalSlaPending += pendingWithinSlaCount;

      return {
        month: bucket.month,
        totalReceived,
        metSlaCount,
        missedSlaCount,
        evaluatedCount,
        pendingWithinSlaCount,
        slaCompliancePct: roundPercentage(metSlaCount, evaluatedCount),
      };
    });

    // Assemble financialsByMonth with exact BigInt minor-unit aggregation
    const finByMonthMap = new Map<string, FinancialsMonthRow>();
    for (const row of financialRows) {
      if (row.month_key) {
        finByMonthMap.set(row.month_key, row);
      }
    }
    let totalApprovedClaims = 0;
    let totalPaidMinor = 0n;
    let totalStillPayableMinor = 0n;

    const financialsByMonth: ReportFinancialsMonth[] = months.map((bucket) => {
      const row = finByMonthMap.get(bucket.month);
      const approvedClaimsCount = Number(row?.approved_claims_count ?? 0);
      const paidMinor = decimalStringToBigIntMinorUnits(row?.total_paid ?? '0.00');
      const stillPayableMinor = decimalStringToBigIntMinorUnits(
        row?.total_still_payable ?? '0.00',
      );

      totalApprovedClaims += approvedClaimsCount;
      totalPaidMinor += paidMinor;
      totalStillPayableMinor += stillPayableMinor;

      return {
        month: bucket.month,
        approvedClaimsCount,
        totalPaid: formatBigIntMinorUnits(paidMinor),
        totalStillPayable: formatBigIntMinorUnits(stillPayableMinor),
      };
    });

    // Average days to settle
    const settleRow = settleRows[0];
    const settledClaimsCount = Number(settleRow?.settled_count ?? 0);
    const rawAvg = settleRow?.avg_days_to_settle;
    const averageDaysToSettle =
      settledClaimsCount > 0 && rawAvg !== null && rawAvg !== undefined
        ? Math.round(Number(rawAvg) * 100) / 100
        : null;

    const slaEvaluatedCount = totalSlaMet + totalSlaMissed;

    const summary: ReportSummaryDto = {
      range: {
        from,
        to,
        timezone: org.timezone,
        currency: org.currency,
        fromStartUtc: fromStartUtc.toISOString(),
        toEndUtc: toEndUtc.toISOString(),
      },
      totals: {
        totalClaimsReceived,
        unclassifiedLossCount,
        slaMetCount: totalSlaMet,
        slaMissedCount: totalSlaMissed,
        slaEvaluatedCount,
        slaPendingWithinSlaCount: totalSlaPending,
        slaCompliancePct: roundPercentage(totalSlaMet, slaEvaluatedCount),
        approvedClaimsCount: totalApprovedClaims,
        totalPaid: formatBigIntMinorUnits(totalPaidMinor),
        totalStillPayable: formatBigIntMinorUnits(totalStillPayableMinor),
        settledClaimsCount,
        averageDaysToSettle,
      },
      byState,
      byTypeOfLoss,
      acknowledgementSlaByMonth,
      financialsByMonth,
      averageDaysToSettle,
      settledClaimsCount,
    };

    res.status(200).json(summary);
  });

  return router;
}
