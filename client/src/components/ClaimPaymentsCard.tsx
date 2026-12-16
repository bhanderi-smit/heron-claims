import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import { formatDateTimeInTz } from '../lib/claims';
import { formatCurrencyAmount } from '../lib/timezones';
import type { ClaimDetailDto, ClaimPaymentDto, UserDto } from '../types/api';

interface ClaimPaymentsCardProps {
  claim: ClaimDetailDto;
  user: UserDto | null;
  currency: string;
  orgTimezone: string;
  displayTz: string;
  onClaimUpdated: (claim: ClaimDetailDto, notice: string) => void;
  onVersionConflict: (latestClaim: ClaimDetailDto | null, message: string) => void;
}

function parseMinorUnitsDisplay(val: string | null | undefined): number {
  if (!val) return 0;
  const match = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(val.trim());
  if (!match) return 0;
  const neg = match[1] === '-';
  const whole = Number(match[2] ?? '0');
  const frac = Number((match[3] ?? '').padEnd(2, '0'));
  const minor = whole * 100 + frac;
  return neg ? -minor : minor;
}

function formatMinorUnitsDecimal(minor: number): string {
  const neg = minor < 0;
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

function getLocalTodayInTz(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
    const m = parts.find((p) => p.type === 'month')?.value ?? '01';
    const d = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${y}-${m}-${d}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function ClaimPaymentsCard({
  claim,
  user,
  currency,
  orgTimezone,
  displayTz,
  onClaimUpdated,
  onVersionConflict,
}: ClaimPaymentsCardProps) {
  const isAdmin = user?.role === 'ADMIN';
  const payableMinor = parseMinorUnitsDisplay(claim.amountPayable);
  const totalPaidMinor = parseMinorUnitsDisplay(claim.totalPaid);
  const remainingMinor = Math.max(0, payableMinor - totalPaidMinor);
  const remainingDecimal = formatMinorUnitsDecimal(remainingMinor);
  const orgToday = getLocalTodayInTz(orgTimezone);

  const [amountInput, setAmountInput] = useState(remainingMinor > 0 ? remainingDecimal : '');
  const [paymentReference, setPaymentReference] = useState('');
  const [paymentDate, setPaymentDate] = useState(orgToday);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [paymentNotice, setPaymentNotice] = useState<string | null>(null);

  useEffect(() => {
    setAmountInput(remainingMinor > 0 ? remainingDecimal : '');
    setPaymentError(null);
  }, [claim.id, claim.version, remainingMinor, remainingDecimal]);

  const handleMutationError = (err: unknown, fallback: string) => {
    setPaymentNotice(null);
    if (err instanceof ApiError && err.status === 409 && err.code === 'VERSION_CONFLICT') {
      onVersionConflict(err.currentClaim ?? null, err.message);
      setPaymentError(err.message);
      return;
    }
    setPaymentError(err instanceof ApiError ? err.message : fallback);
  };

  const recordPaymentMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ payment: ClaimPaymentDto; claim: ClaimDetailDto }>(
        `/api/v1/claims/${claim.id}/payments`,
        {
          method: 'POST',
          body: {
            expectedVersion: claim.version,
            amount: amountInput.trim(),
            paymentReference: paymentReference.trim(),
            paymentDate: paymentDate.trim() || undefined,
          },
        },
      ),
    onSuccess: (res) => {
      setPaymentError(null);
      setPaymentReference('');
      const msg =
        res.claim.status === 'SETTLED'
          ? `Payment of ${formatCurrencyAmount(res.payment.amount, currency)} recorded. Claim is now Settled.`
          : `Payment of ${formatCurrencyAmount(res.payment.amount, currency)} recorded (${res.payment.paymentReference}).`;
      setPaymentNotice(msg);
      onClaimUpdated(res.claim, msg);
    },
    onError: (err) => handleMutationError(err, 'Failed to record payment.'),
  });

  const settleZeroMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${claim.id}/settle`, {
        method: 'POST',
        body: { expectedVersion: claim.version },
      }),
    onSuccess: (res) => {
      setPaymentError(null);
      const msg = 'Claim with 0.00 amount payable has been marked Settled.';
      setPaymentNotice(msg);
      onClaimUpdated(res.claim, msg);
    },
    onError: (err) => handleMutationError(err, 'Failed to settle claim.'),
  });

  const canRecordPayment =
    isAdmin && (claim.status === 'APPROVED' || claim.status === 'PARTLY_PAID') && remainingMinor > 0;
  const canSettleZero = isAdmin && claim.status === 'APPROVED' && payableMinor === 0;
  const anyPending = recordPaymentMutation.isPending || settleZeroMutation.isPending;

  return (
    <section
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs"
      aria-label="Payments Ledger"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Payments Ledger</h2>
          <p className="text-xs text-slate-500">
            Exact minor-unit ledger protected by transactional row locking.
            {claim.settledAt && (
              <> Settled {formatDateTimeInTz(claim.settledAt, displayTz)}.</>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5">
            <span className="text-slate-500">Payable: </span>
            <strong className="font-mono text-slate-900">
              {formatCurrencyAmount(claim.amountPayable ?? '0.00', currency)}
            </strong>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5">
            <span className="text-slate-500">Paid: </span>
            <strong className="font-mono text-emerald-800">
              {formatCurrencyAmount(claim.totalPaid, currency)}
            </strong>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5">
            <span className="text-slate-500">Remaining: </span>
            <strong className="font-mono text-slate-900">
              {formatCurrencyAmount(remainingDecimal, currency)}
            </strong>
          </div>
        </div>
      </div>

      {paymentNotice && (
        <div
          role="status"
          className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800"
        >
          {paymentNotice}
        </div>
      )}
      {paymentError && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          {paymentError}
        </div>
      )}

      {/* Zero-Payable Settle Control (ADMIN only, E3) */}
      {canSettleZero && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-teal-200 bg-teal-50 px-4 py-3 text-xs text-teal-900">
          <div>
            <strong>Zero-Payable Settlement:</strong> Excess ({formatCurrencyAmount(claim.excessSnapshot ?? '0.00', currency)}) covers the approved settlement ({formatCurrencyAmount(claim.settlementAmount ?? '0.00', currency)}), leaving {formatCurrencyAmount('0.00', currency)} payable. Mark this claim settled directly without recording a payment row.
          </div>
          <button
            type="button"
            disabled={anyPending}
            onClick={() => {
              setPaymentError(null);
              setPaymentNotice(null);
              settleZeroMutation.mutate();
            }}
            className="cursor-pointer rounded-lg bg-teal-800 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-700 disabled:opacity-50"
          >
            {settleZeroMutation.isPending
              ? 'Settling…'
              : `Settle ${formatCurrencyAmount('0.00', currency)} Claim`}
          </button>
        </div>
      )}

      {/* Record Payment Form (ADMIN only) */}
      {canRecordPayment && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setPaymentError(null);
            setPaymentNotice(null);
            recordPaymentMutation.mutate();
          }}
          className="mt-4 grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4 sm:grid-cols-4"
        >
          <div>
            <label htmlFor="payment-amount" className="block text-xs font-medium text-slate-700">
              Amount ({currency})
            </label>
            <input
              id="payment-amount"
              type="text"
              inputMode="decimal"
              required
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              placeholder={remainingDecimal}
              className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-sm"
            />
          </div>

          <div>
            <label htmlFor="payment-reference" className="block text-xs font-medium text-slate-700">
              Payment Reference
            </label>
            <input
              id="payment-reference"
              type="text"
              required
              maxLength={120}
              value={paymentReference}
              onChange={(e) => setPaymentReference(e.target.value)}
              placeholder="e.g. BACS-2026-001"
              className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            />
          </div>

          <div>
            <label htmlFor="payment-date" className="block text-xs font-medium text-slate-700">
              Payment Date ({orgTimezone})
            </label>
            <input
              id="payment-date"
              type="date"
              required
              max={orgToday}
              value={paymentDate}
              onChange={(e) => setPaymentDate(e.target.value)}
              className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            />
          </div>

          <div className="flex items-end">
            <button
              type="submit"
              disabled={!amountInput.trim() || !paymentReference.trim() || anyPending}
              className="w-full cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {recordPaymentMutation.isPending ? 'Recording…' : 'Record Payment'}
            </button>
          </div>
        </form>
      )}

      {!isAdmin && (claim.status === 'APPROVED' || claim.status === 'PARTLY_PAID') && (
        <p className="mt-3 text-xs text-slate-500">
          Only Admins (or authorized Partner API integrations) can record payments or settle claims.
        </p>
      )}

      {/* Chronological Ledger Table */}
      <div className="mt-4 overflow-x-auto rounded-lg border border-slate-200">
        <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
          <thead className="bg-slate-50 font-semibold tracking-wider text-slate-500 uppercase">
            <tr>
              <th className="px-3.5 py-2.5">Payment Date</th>
              <th className="px-3.5 py-2.5">Reference</th>
              <th className="px-3.5 py-2.5">Amount</th>
              <th className="px-3.5 py-2.5">Recorded By</th>
              <th className="px-3.5 py-2.5">Recorded At</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 bg-white">
            {claim.payments.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3.5 py-5 text-center text-slate-500">
                  {claim.status === 'SETTLED' && payableMinor === 0
                    ? 'Settled directly with 0.00 amount payable (no payment transactions required).'
                    : 'No payments recorded yet.'}
                </td>
              </tr>
            ) : (
              claim.payments.map((pay) => (
                <tr key={pay.id}>
                  <td className="px-3.5 py-2.5 font-mono text-slate-800">{pay.paymentDate}</td>
                  <td className="px-3.5 py-2.5 font-mono font-semibold text-slate-900">
                    {pay.paymentReference}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono font-semibold text-emerald-800">
                    {formatCurrencyAmount(pay.amount, currency)}
                  </td>
                  <td className="px-3.5 py-2.5 text-slate-700">
                    {pay.recordedByType === 'API_KEY'
                      ? 'Partner API Key'
                      : (pay.recordedByUserName ?? 'Admin')}
                  </td>
                  <td className="px-3.5 py-2.5 text-slate-500">
                    {formatDateTimeInTz(pay.createdAt, displayTz)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
