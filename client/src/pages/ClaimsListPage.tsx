import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ClaimUploadModal } from '../components/ClaimUploadModal';
import { useAuth } from '../context/AuthContext';
import { apiFetch } from '../lib/api';
import {
  CLAIM_PRIORITY_LABELS,
  CLAIM_PRIORITY_STYLES,
  CLAIM_STATUS_LABELS,
  CLAIM_STATUS_STYLES,
  EXTRACTION_STATUS_LABELS,
  EXTRACTION_STATUS_STYLES,
  formatDateTimeInTz,
  formatSlaStatus,
  TYPE_OF_LOSS_LABELS,
  TYPE_OF_LOSS_OPTIONS,
} from '../lib/claims';
import { formatCurrencyAmount } from '../lib/timezones';
import type { PaginatedClaimsResponse, UserDto } from '../types/api';

export function ClaimsListPage() {
  const { user, organisation } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [approverFilter, setApproverFilter] = useState('');
  const [lossFilter, setLossFilter] = useState('');
  const [extractionFilter, setExtractionFilter] = useState('');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [sortBy, setSortBy] = useState<'receivedAt' | 'amountClaimed' | 'acknowledgementDeadlineAt'>(
    'receivedAt',
  );
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [showUploadModal, setShowUploadModal] = useState(false);

  const canUpload = user?.role === 'HANDLER' || user?.role === 'ADMIN';
  const isAdmin = user?.role === 'ADMIN';
  const currency = organisation?.currency ?? 'GBP';
  const displayTz = user?.timezone ?? organisation?.timezone ?? 'Europe/London';

  const approverUsersQuery = useQuery({
    queryKey: ['users', 'active-approvers'],
    enabled: isAdmin,
    queryFn: () => apiFetch<{ data: UserDto[] }>('/api/v1/users?isActive=true'),
  });
  const approverOptions = (approverUsersQuery.data?.data ?? []).filter(
    (u) => u.role === 'ADJUSTER' || u.role === 'ADMIN',
  );

  const {
    data,
    isLoading,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    queryKey: [
      'claims',
      search.trim(),
      statusFilter,
      approverFilter,
      lossFilter,
      extractionFilter,
      overdueOnly,
      sortBy,
      sortDir,
    ],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({
        limit: '25',
        sortBy,
        sortDir,
      });
      if (search.trim()) params.set('q', search.trim());
      if (statusFilter) params.set('status', statusFilter);
      if (approverFilter) params.set('approverId', approverFilter);
      if (lossFilter) params.set('typeOfLoss', lossFilter);
      if (extractionFilter) params.set('extractionStatus', extractionFilter);
      if (overdueOnly) params.set('overdueOnly', 'true');
      if (pageParam) params.set('cursor', pageParam);
      return apiFetch<PaginatedClaimsResponse>(`/api/v1/claims?${params.toString()}`);
    },
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
    refetchInterval: (query) => {
      const allClaims = query.state.data?.pages.flatMap((p) => p.data) ?? [];
      const hasInFlight = allClaims.some(
        (c) => c.extractionStatus === 'PENDING' || c.extractionStatus === 'PROCESSING',
      );
      return hasInFlight ? 2000 : false;
    },
  });

  const claims = data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Claims</h1>
          <p className="mt-1 text-sm text-slate-600">
            {user?.role === 'ADJUSTER'
              ? 'Showing claims assigned to you for assessment and claims you have previously decided.'
              : 'Upload claim PDFs, review locally extracted fields with confidence scores, and link policies.'}
          </p>
        </div>

        {canUpload && (
          <button
            type="button"
            onClick={() => setShowUploadModal(true)}
            className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800"
          >
            Upload Claim PDF
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search reference, policy no., policyholder…"
          aria-label="Search claims"
          className="w-full max-w-xs rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
        />

        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          aria-label="Filter by status"
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
        >
          <option value="">All states</option>
          {Object.entries(CLAIM_STATUS_LABELS).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>

        {isAdmin && (
          <select
            value={approverFilter}
            onChange={(e) => setApproverFilter(e.target.value)}
            aria-label="Filter by assigned approver"
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
          >
            <option value="">All approvers</option>
            {approverOptions.map((u) => (
              <option key={u.id} value={u.id}>
                Pending: {u.fullName} ({u.role})
              </option>
            ))}
          </select>
        )}

        <select
          value={lossFilter}
          onChange={(e) => setLossFilter(e.target.value)}
          aria-label="Filter by type of loss"
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
        >
          <option value="">All loss types</option>
          {TYPE_OF_LOSS_OPTIONS.map((opt) => (
            <option key={opt} value={opt}>
              {TYPE_OF_LOSS_LABELS[opt]}
            </option>
          ))}
        </select>

        <select
          value={extractionFilter}
          onChange={(e) => setExtractionFilter(e.target.value)}
          aria-label="Filter by extraction status"
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
        >
          <option value="">All extraction states</option>
          <option value="PENDING">Queued</option>
          <option value="PROCESSING">Extracting</option>
          <option value="COMPLETED">Extracted</option>
          <option value="FAILED">Failed</option>
        </select>

        <select
          value={`${sortBy}:${sortDir}`}
          onChange={(e) => {
            const [sb, sd] = e.target.value.split(':') as [
              'receivedAt' | 'amountClaimed' | 'acknowledgementDeadlineAt',
              'asc' | 'desc',
            ];
            setSortBy(sb);
            setSortDir(sd);
          }}
          aria-label="Sort claims"
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
        >
          <option value="receivedAt:desc">Newest received</option>
          <option value="receivedAt:asc">Oldest received</option>
          <option value="amountClaimed:desc">Highest amount claimed</option>
          <option value="amountClaimed:asc">Lowest amount claimed</option>
          <option value="acknowledgementDeadlineAt:asc">Soonest SLA deadline</option>
        </select>

        <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700">
          <input
            type="checkbox"
            checked={overdueOnly}
            onChange={(e) => setOverdueOnly(e.target.checked)}
            className="h-4 w-4 rounded border-slate-300 text-slate-900"
          />
          Overdue only
        </label>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error instanceof Error ? error.message : 'Failed to load claims.'}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold tracking-wider text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-3">Claim Reference</th>
                <th className="px-4 py-3">State / Extraction</th>
                <th className="px-4 py-3">Policy / Policyholder</th>
                <th className="px-4 py-3">Loss Type</th>
                <th className="px-4 py-3">Claimed</th>
                <th className="px-4 py-3">Ack. Deadline</th>
                <th className="px-4 py-3 text-right">Review</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {isLoading && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                    Loading claims…
                  </td>
                </tr>
              )}
              {!isLoading && claims.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-slate-500">
                    {user?.role === 'ADJUSTER'
                      ? 'No claims are currently assigned to you for assessment.'
                      : 'No claims match your current filters. Upload a claim PDF to get started.'}
                  </td>
                </tr>
              )}
              {claims.map((claim) => (
                <tr key={claim.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-3">
                    <Link
                      to={`/claims/${claim.id}`}
                      className="font-mono text-xs font-semibold text-slate-900 hover:underline"
                    >
                      {claim.claimReference}
                    </Link>
                    <div className="mt-0.5 max-w-[200px] truncate text-xs text-slate-500">
                      {claim.sourcePdfFilename}
                    </div>
                  </td>

                  <td className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${CLAIM_STATUS_STYLES[claim.status]}`}
                      >
                        {CLAIM_STATUS_LABELS[claim.status]}
                      </span>
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${EXTRACTION_STATUS_STYLES[claim.extractionStatus]}`}
                      >
                        {EXTRACTION_STATUS_LABELS[claim.extractionStatus]}
                      </span>
                      {claim.priority && (
                        <span
                          className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${CLAIM_PRIORITY_STYLES[claim.priority]}`}
                        >
                          {CLAIM_PRIORITY_LABELS[claim.priority]}
                        </span>
                      )}
                    </div>
                  </td>

                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-xs font-semibold text-slate-800">
                        {claim.policy?.policyNumber ?? claim.policyNumberValue ?? '—'}
                      </span>
                      {claim.policy ? (
                        <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800">
                          Linked
                        </span>
                      ) : (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                          Unlinked
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-600">
                      {claim.policy?.policyholderName ?? claim.policyholderNameValue ?? 'Pending extraction'}
                    </div>
                  </td>

                  <td className="px-4 py-3 text-xs font-medium text-slate-700">
                    {claim.typeOfLoss ? TYPE_OF_LOSS_LABELS[claim.typeOfLoss] : '—'}
                  </td>

                  <td className="px-4 py-3 text-xs font-semibold text-slate-900">
                    {claim.amountClaimed ? formatCurrencyAmount(claim.amountClaimed, currency) : '—'}
                  </td>

                  <td className="px-4 py-3 text-xs">
                    {(() => {
                      const sla = formatSlaStatus(
                        claim.status,
                        claim.acknowledgementDeadlineAt,
                        claim.acknowledgedAt,
                      );
                      return (
                        <div>
                          <div className="text-slate-700">
                            {formatDateTimeInTz(claim.acknowledgementDeadlineAt, displayTz)}
                          </div>
                          <span
                            className={`mt-1 inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${sla.className}`}
                          >
                            {sla.label}
                          </span>
                        </div>
                      );
                    })()}
                  </td>

                  <td className="px-4 py-3 text-right">
                    <Link
                      to={`/claims/${claim.id}`}
                      className="inline-flex rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-900 transition hover:bg-slate-100"
                    >
                      Open
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {hasNextPage && (
          <div className="border-t border-slate-100 bg-slate-50/50 px-4 py-3 text-center">
            <button
              type="button"
              onClick={() => void fetchNextPage()}
              disabled={isFetchingNextPage}
              className="cursor-pointer rounded-md border border-slate-300 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
            >
              {isFetchingNextPage ? 'Loading more…' : 'Load more claims'}
            </button>
          </div>
        )}
      </div>

      {showUploadModal && (
        <ClaimUploadModal
          onClose={() => setShowUploadModal(false)}
          onUploaded={(claim) => {
            setShowUploadModal(false);
            void queryClient.invalidateQueries({ queryKey: ['claims'] });
            void navigate(`/claims/${claim.id}`);
          }}
        />
      )}
    </div>
  );
}
