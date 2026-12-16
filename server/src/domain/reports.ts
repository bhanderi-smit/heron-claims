import { getLocalDayBoundsUtc, getLocalTodayIso, localWallClockToUtc } from './deadlines.js';
import type { ClaimStatus, TypeOfLoss } from './enums.js';

export const MAX_REPORT_MONTHS = 60;

export interface OrgMonthBucket {
  month: string; // YYYY-MM
  startDate: string; // YYYY-MM-DD (clamped to [from, to])
  endDate: string; // YYYY-MM-DD (clamped to [from, to])
  startUtc: Date;
  endUtc: Date;
}

export interface ResolvedReportRange {
  from: string;
  to: string;
  fromStartUtc: Date;
  toEndUtc: Date;
  months: OrgMonthBucket[];
}

export interface ReportByStateItem {
  status: ClaimStatus;
  count: number;
}

export interface ReportByTypeOfLossItem {
  typeOfLoss: TypeOfLoss;
  count: number;
}

export interface ReportAcknowledgementSlaMonth {
  month: string; // YYYY-MM
  totalReceived: number;
  metSlaCount: number;
  missedSlaCount: number;
  evaluatedCount: number;
  pendingWithinSlaCount: number;
  slaCompliancePct: number | null;
}

export interface ReportFinancialsMonth {
  month: string; // YYYY-MM
  approvedClaimsCount: number;
  totalPaid: string;
  totalStillPayable: string;
}

export interface ReportSummaryDto {
  range: {
    from: string;
    to: string;
    timezone: string;
    currency: string;
    fromStartUtc: string;
    toEndUtc: string;
  };
  totals: {
    totalClaimsReceived: number;
    unclassifiedLossCount: number;
    slaMetCount: number;
    slaMissedCount: number;
    slaEvaluatedCount: number;
    slaPendingWithinSlaCount: number;
    slaCompliancePct: number | null;
    approvedClaimsCount: number;
    totalPaid: string;
    totalStillPayable: string;
    settledClaimsCount: number;
    averageDaysToSettle: number | null;
  };
  byState: ReportByStateItem[];
  byTypeOfLoss: ReportByTypeOfLossItem[];
  acknowledgementSlaByMonth: ReportAcknowledgementSlaMonth[];
  financialsByMonth: ReportFinancialsMonth[];
  averageDaysToSettle: number | null;
  settledClaimsCount: number;
}

function parseIsoDateParts(dateStr: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    throw new RangeError(`Expected YYYY-MM-DD date string, received: "${dateStr}"`);
  }
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

function formatIsoDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function firstDayOfMonthOffset(year: number, month: number, deltaMonths: number): string {
  const zeroBased = year * 12 + (month - 1) + deltaMonths;
  const targetYear = Math.floor(zeroBased / 12);
  const targetMonth = (zeroBased % 12 + 12) % 12 + 1;
  return formatIsoDateParts(targetYear, targetMonth, 1);
}

/**
 * Resolves optional `from`/`to` YYYY-MM-DD bounds in `orgTimezone`, defaulting to a
 * trailing 12-calendar-month window ending today in `orgTimezone`.
 */
export function resolveReportDateRange(
  fromInput: string | undefined,
  toInput: string | undefined,
  orgTimezone: string,
  now: Date = new Date(),
): ResolvedReportRange {
  const todayLocal = getLocalTodayIso(orgTimezone, now);
  const to = toInput ?? todayLocal;
  const toParts = parseIsoDateParts(to);
  const from = fromInput ?? firstDayOfMonthOffset(toParts.year, toParts.month, -11);

  if (from > to) {
    throw new RangeError('from date must be on or before to date');
  }

  const months = buildOrgTimezoneMonthBuckets(from, to, orgTimezone);
  const { startUtc: fromStartUtc } = getLocalDayBoundsUtc(from, orgTimezone);
  const { endUtc: toEndUtc } = getLocalDayBoundsUtc(to, orgTimezone);

  return {
    from,
    to,
    fromStartUtc,
    toEndUtc,
    months,
  };
}

/**
 * Builds exact DST-safe UTC [startUtc, endUtc] boundaries for every YYYY-MM calendar month
 * overlapped by `[fromDateStr, toDateStr]` in `orgTimezone` — zero MySQL named-zone CONVERT_TZ.
 */
export function buildOrgTimezoneMonthBuckets(
  fromDateStr: string,
  toDateStr: string,
  orgTimezone: string,
): OrgMonthBucket[] {
  if (fromDateStr > toDateStr) {
    throw new RangeError('from date must be on or before to date');
  }

  const start = parseIsoDateParts(fromDateStr);
  const end = parseIsoDateParts(toDateStr);

  const startIndex = start.year * 12 + (start.month - 1);
  const endIndex = end.year * 12 + (end.month - 1);
  const monthCount = endIndex - startIndex + 1;

  if (monthCount > MAX_REPORT_MONTHS) {
    throw new RangeError(
      `Report date range cannot span more than ${MAX_REPORT_MONTHS} calendar months (requested ${monthCount})`,
    );
  }

  const buckets: OrgMonthBucket[] = [];

  for (let idx = startIndex; idx <= endIndex; idx++) {
    const year = Math.floor(idx / 12);
    const month = (idx % 12) + 1;
    const monthKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;

    const firstDay = idx === startIndex ? start.day : 1;
    const finalDay = idx === endIndex ? end.day : lastDayOfMonth(year, month);

    const startDate = formatIsoDateParts(year, month, firstDay);
    const endDate = formatIsoDateParts(year, month, finalDay);

    const startUtc = localWallClockToUtc(year, month, firstDay, 0, 0, 0, 0, orgTimezone);
    const endUtc = localWallClockToUtc(year, month, finalDay, 23, 59, 59, 999, orgTimezone);

    buckets.push({
      month: monthKey,
      startDate,
      endDate,
      startUtc,
      endUtc,
    });
  }

  return buckets;
}

/**
 * Exact arbitrary-precision minor-unit parser for SQL SUM(DECIMAL(12,2)) strings (never IEEE-754 float).
 */
export function decimalStringToBigIntMinorUnits(value: string | number | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;
  const raw = String(value).trim();
  if (!raw) return 0n;
  const match = /^(-)?(\d+)(?:\.(\d{1,2})\d*)?$/.exec(raw);
  if (!match) {
    throw new RangeError(`Invalid decimal amount string: "${raw}"`);
  }
  const negative = match[1] === '-';
  const whole = BigInt(match[2]!);
  const frac = BigInt((match[3] ?? '').padEnd(2, '0'));
  const absMinor = whole * 100n + frac;
  return negative && absMinor !== 0n ? -absMinor : absMinor;
}

export function formatBigIntMinorUnits(minor: bigint): string {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = abs / 100n;
  const frac = String(abs % 100n).padStart(2, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

export function sumDecimalStringsExact(values: Array<string | number | null | undefined>): string {
  let total = 0n;
  for (const val of values) {
    total += decimalStringToBigIntMinorUnits(val);
  }
  return formatBigIntMinorUnits(total);
}

export function roundPercentage(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10000) / 100;
}
