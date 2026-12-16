import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { apiFetch } from '../lib/api';
import { CLAIM_STATUS_LABELS, TYPE_OF_LOSS_LABELS } from '../lib/claims';
import { formatCurrencyAmount } from '../lib/timezones';
import type { ClaimStatus, ReportSummaryDto, TypeOfLoss } from '../types/api';

const STATE_BAR_COLORS: Record<ClaimStatus, string> = {
  REPORTED: 'bg-sky-500',
  IN_ASSESSMENT: 'bg-amber-500',
  INFORMATION_REQUESTED: 'bg-orange-500',
  DENIED: 'bg-rose-500',
  APPROVED: 'bg-indigo-500',
  PARTLY_PAID: 'bg-teal-500',
  SETTLED: 'bg-emerald-600',
};

const LOSS_BAR_COLORS: Record<TypeOfLoss, string> = {
  WATER_DAMAGE: 'bg-blue-500',
  FIRE: 'bg-red-500',
  THEFT: 'bg-purple-500',
  STORM: 'bg-cyan-600',
  ACCIDENTAL_DAMAGE: 'bg-amber-500',
  OTHER: 'bg-slate-500',
};

function getTodayIsoInTz(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
    const month = parts.find((p) => p.type === 'month')?.value ?? '01';
    const day = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${year}-${month}-${day}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function shiftIsoDateDays(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function firstOfMonthOffset(isoDate: string, deltaMonths: number): string {
  const [y, m] = isoDate.split('-').map(Number);
  const zeroBased = y! * 12 + (m! - 1) + deltaMonths;
  const targetYear = Math.floor(zeroBased / 12);
  const targetMonth = ((zeroBased % 12) + 12) % 12 + 1;
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-01`;
}

function formatMonthLabel(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  if (!y || !m) return ym;
  const dt = new Date(Date.UTC(y, m - 1, 1));
  return new Intl.DateTimeFormat('en-GB', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(dt);
}

function slaColorClass(pct: number | null): string {
  if (pct === null) return 'bg-slate-300';
  if (pct >= 90) return 'bg-emerald-500';
  if (pct >= 75) return 'bg-amber-500';
  return 'bg-rose-500';
}

function parseAmountNumber(str: string): number {
  const n = Number(str);
  return Number.isFinite(n) ? n : 0;
}

export function ReportsPage() {
  const { organisation } = useAuth();
  const orgTimezone = organisation?.timezone ?? 'Europe/London';
  const defaultToday = useMemo(() => getTodayIsoInTz(orgTimezone), [orgTimezone]);

  const [fromDate, setFromDate] = useState<string>(() => firstOfMonthOffset(defaultToday, -11));
  const [toDate, setToDate] = useState<string>(() => defaultToday);

  const dateRangeInvalid = Boolean(fromDate && toDate && fromDate > toDate);

  const reportQuery = useQuery({
    queryKey: ['reports', 'summary', fromDate, toDate],
    enabled: !dateRangeInvalid,
    queryFn: () => {
      const params = new URLSearchParams();
      if (fromDate) params.set('from', fromDate);
      if (toDate) params.set('to', toDate);
      return apiFetch<ReportSummaryDto>(`/api/v1/reports/summary?${params.toString()}`);
    },
  });

  const data = reportQuery.data;
  const currency = data?.range.currency ?? organisation?.currency ?? 'GBP';
  const activeTimezone = data?.range.timezone ?? orgTimezone;

  const applyPreset = (preset: '30d' | '3m' | 'ytd' | '12m') => {
    const today = getTodayIsoInTz(orgTimezone);
    setToDate(today);
    if (preset === '30d') {
      setFromDate(shiftIsoDateDays(today, -29));
    } else if (preset === '3m') {
      setFromDate(firstOfMonthOffset(today, -2));
    } else if (preset === 'ytd') {
      setFromDate(`${today.slice(0, 4)}-01-01`);
    } else {
      setFromDate(firstOfMonthOffset(today, -11));
    }
  };

  const maxStateCount = useMemo(
    () => Math.max(1, ...(data?.byState.map((s) => s.count) ?? [1])),
    [data],
  );
  const maxLossCount = useMemo(
    () => Math.max(1, ...(data?.byTypeOfLoss.map((l) => l.count) ?? [1])),
    [data],
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Reports &amp; Analytics
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Organisation-timezone monthly cohorts ({activeTimezone}) for claim volumes,
            acknowledgement SLA compliance, approved payouts, and settlement speed.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void reportQuery.refetch()}
          disabled={reportQuery.isFetching || dateRangeInvalid}
          className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-60"
        >
          {reportQuery.isFetching ? 'Refreshing…' : 'Refresh Report'}
        </button>
      </div>

      {/* Date Range Filter & Presets */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 text-xs text-slate-700">
            <label htmlFor="report-from" className="font-semibold">
              From
            </label>
            <input
              id="report-from"
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            />
          </div>

          <div className="flex items-center gap-2 text-xs text-slate-700">
            <label htmlFor="report-to" className="font-semibold">
              To
            </label>
            <input
              id="report-to"
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
            />
            <span className="text-[11px] text-slate-400">({activeTimezone})</span>
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => applyPreset('30d')}
              className="cursor-pointer rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Last 30 days
            </button>
            <button
              type="button"
              onClick={() => applyPreset('3m')}
              className="cursor-pointer rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Last 3 months
            </button>
            <button
              type="button"
              onClick={() => applyPreset('ytd')}
              className="cursor-pointer rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              This year
            </button>
            <button
              type="button"
              onClick={() => applyPreset('12m')}
              className="cursor-pointer rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Last 12 months
            </button>
          </div>
        </div>

        {dateRangeInvalid && (
          <p role="alert" className="mt-2 text-xs font-medium text-red-600">
            &ldquo;From&rdquo; date must be on or before &ldquo;To&rdquo; date.
          </p>
        )}
      </div>

      {reportQuery.error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {reportQuery.error instanceof Error
            ? reportQuery.error.message
            : 'Failed to load summary report.'}
        </div>
      )}

      {reportQuery.isLoading && (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Calculating organisation report cohorts…
        </div>
      )}

      {data && (
        <>
          {/* Summary KPI Cards */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
              <div className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
                Claims Received
              </div>
              <div className="mt-2 text-2xl font-bold text-slate-900">
                {data.totals.totalClaimsReceived.toLocaleString()}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                {data.range.from} to {data.range.to}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
              <div className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
                Acknowledgement SLA
              </div>
              <div className="mt-2 text-2xl font-bold text-slate-900">
                {data.totals.slaCompliancePct !== null
                  ? `${data.totals.slaCompliancePct.toFixed(2)}%`
                  : '—'}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                {data.totals.slaMetCount.toLocaleString()} met /{' '}
                {data.totals.slaEvaluatedCount.toLocaleString()} evaluated
                {data.totals.slaPendingWithinSlaCount > 0
                  ? ` (${data.totals.slaPendingWithinSlaCount.toLocaleString()} pending within SLA)`
                  : ''}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
              <div className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
                Approved Payouts
              </div>
              <div className="mt-2 text-xl font-bold text-emerald-700">
                {formatCurrencyAmount(data.totals.totalPaid, currency)} paid
              </div>
              <div className="mt-1 text-xs text-slate-600">
                {formatCurrencyAmount(data.totals.totalStillPayable, currency)} still payable (
                {data.totals.approvedClaimsCount.toLocaleString()} approved)
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
              <div className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
                Avg Days to Settle
              </div>
              <div className="mt-2 text-2xl font-bold text-slate-900">
                {data.averageDaysToSettle !== null ? `${data.averageDaysToSettle.toFixed(2)} d` : '—'}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                Across {data.settledClaimsCount.toLocaleString()} settled claim
                {data.settledClaimsCount === 1 ? '' : 's'} in range
              </div>
            </div>
          </div>

          {/* Claims by State & Type of Loss */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
              <div className="mb-4 flex items-center justify-between">
                <h2 className="text-base font-semibold text-slate-900">Claims by State</h2>
                <span className="text-xs text-slate-500">Received-date cohort</span>
              </div>
              <div className="space-y-3">
                {data.byState.map((item) => {
                  const pctOfTotal =
                    data.totals.totalClaimsReceived > 0
                      ? ((item.count / data.totals.totalClaimsReceived) * 100).toFixed(1)
                      : '0.0';
                  const barWidth = Math.round((item.count / maxStateCount) * 100);
                  return (
                    <div key={item.status} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-slate-700">
                          {CLAIM_STATUS_LABELS[item.status]}
                        </span>
                        <span className="font-mono text-slate-800">
                          {item.count.toLocaleString()}{' '}
                          <span className="text-slate-400">({pctOfTotal}%)</span>
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                        <div
                          className={`h-full rounded-full transition-all ${STATE_BAR_COLORS[item.status]}`}
                          style={{ width: `${item.count > 0 ? Math.max(2, barWidth) : 0}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
              <div className="mb-4 flex items-center justify-between">
                <h2 className="text-base font-semibold text-slate-900">Claims by Type of Loss</h2>
                <span className="text-xs text-slate-500">Received-date cohort</span>
              </div>
              <div className="space-y-3">
                {data.byTypeOfLoss.map((item) => {
                  const pctOfTotal =
                    data.totals.totalClaimsReceived > 0
                      ? ((item.count / data.totals.totalClaimsReceived) * 100).toFixed(1)
                      : '0.0';
                  const barWidth = Math.round((item.count / maxLossCount) * 100);
                  return (
                    <div key={item.typeOfLoss} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-slate-700">
                          {TYPE_OF_LOSS_LABELS[item.typeOfLoss]}
                        </span>
                        <span className="font-mono text-slate-800">
                          {item.count.toLocaleString()}{' '}
                          <span className="text-slate-400">({pctOfTotal}%)</span>
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                        <div
                          className={`h-full rounded-full transition-all ${LOSS_BAR_COLORS[item.typeOfLoss]}`}
                          style={{ width: `${item.count > 0 ? Math.max(2, barWidth) : 0}%` }}
                        />
                      </div>
                    </div>
                  );
                })}

                {data.totals.unclassifiedLossCount > 0 && (
                  <p className="pt-2 text-xs text-slate-500">
                    Plus {data.totals.unclassifiedLossCount.toLocaleString()} claim
                    {data.totals.unclassifiedLossCount === 1 ? '' : 's'} with type of loss pending
                    extraction or unclassified.
                  </p>
                )}
              </div>
            </section>
          </div>

          {/* Acknowledgement SLA by Month */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
            <div className="border-b border-slate-200 px-5 py-4">
              <h2 className="text-base font-semibold text-slate-900">
                Acknowledgement SLA Compliance by Month
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Grouped by receipt month in {activeTimezone}. Overdue unacknowledged claims count as
                missed; unacknowledged claims still within SLA are excluded from the denominator.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                <thead className="bg-slate-50 font-semibold tracking-wider text-slate-500 uppercase">
                  <tr>
                    <th className="px-4 py-3">Month</th>
                    <th className="px-4 py-3 text-right">Received</th>
                    <th className="px-4 py-3 text-right">Met SLA</th>
                    <th className="px-4 py-3 text-right">Missed SLA</th>
                    <th className="px-4 py-3 text-right">Pending (In SLA)</th>
                    <th className="px-4 py-3 text-right">Evaluated</th>
                    <th className="px-4 py-3">SLA %</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.acknowledgementSlaByMonth.map((row) => (
                    <tr key={row.month} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 font-medium text-slate-900">
                        {formatMonthLabel(row.month)}{' '}
                        <span className="font-mono text-[11px] text-slate-400">({row.month})</span>
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-slate-700">
                        {row.totalReceived.toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-emerald-700">
                        {row.metSlaCount.toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-rose-700">
                        {row.missedSlaCount.toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-slate-500">
                        {row.pendingWithinSlaCount.toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-slate-700">
                        {row.evaluatedCount.toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex min-w-[140px] items-center gap-2.5">
                          <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100">
                            <div
                              className={`h-full rounded-full ${slaColorClass(row.slaCompliancePct)}`}
                              style={{ width: `${row.slaCompliancePct ?? 0}%` }}
                            />
                          </div>
                          <span className="w-14 text-right font-mono font-semibold text-slate-800">
                            {row.slaCompliancePct !== null
                              ? `${row.slaCompliancePct.toFixed(1)}%`
                              : '—'}
                          </span>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Monthly Financials (Approved-Date Cohort) */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
            <div className="border-b border-slate-200 px-5 py-4">
              <h2 className="text-base font-semibold text-slate-900">
                Approved Claim Financials by Month
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Grouped by approval month in {activeTimezone} across Approved, Partly Paid, and
                Settled claims ({currency}).
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                <thead className="bg-slate-50 font-semibold tracking-wider text-slate-500 uppercase">
                  <tr>
                    <th className="px-4 py-3">Approval Month</th>
                    <th className="px-4 py-3 text-right">Approved Claims</th>
                    <th className="px-4 py-3 text-right">Total Paid</th>
                    <th className="px-4 py-3 text-right">Still Payable</th>
                    <th className="px-4 py-3">Settlement Progress</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.financialsByMonth.map((row) => {
                    const paidNum = parseAmountNumber(row.totalPaid);
                    const payableNum = parseAmountNumber(row.totalStillPayable);
                    const totalNum = paidNum + payableNum;
                    const paidPct = totalNum > 0 ? Math.round((paidNum / totalNum) * 100) : 0;
                    return (
                      <tr key={row.month} className="hover:bg-slate-50/70">
                        <td className="px-4 py-2.5 font-medium text-slate-900">
                          {formatMonthLabel(row.month)}{' '}
                          <span className="font-mono text-[11px] text-slate-400">
                            ({row.month})
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-slate-700">
                          {row.approvedClaimsCount.toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono font-semibold text-emerald-700">
                          {formatCurrencyAmount(row.totalPaid, currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-amber-700">
                          {formatCurrencyAmount(row.totalStillPayable, currency)}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="flex min-w-[140px] items-center gap-2.5">
                            <div className="h-2 flex-1 overflow-hidden rounded-full bg-amber-100">
                              <div
                                className="h-full rounded-full bg-emerald-500"
                                style={{ width: `${paidPct}%` }}
                              />
                            </div>
                            <span className="w-12 text-right font-mono text-slate-700">
                              {totalNum > 0 ? `${paidPct}%` : '—'}
                            </span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
