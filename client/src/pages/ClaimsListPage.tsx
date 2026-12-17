import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ClaimUploadModal } from '../components/ClaimUploadModal';
import { useAuth } from '../context/AuthContext';
import { useClaimsSocket } from '../context/SocketContext';
import { apiFetch, apiFetchBlob } from '../lib/api';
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
import type {
  ExportJobDto,
  ExportReadyEvent,
  PaginatedClaimsResponse,
  PaginatedPoliciesResponse,
  UserDto,
} from '../types/api';

export function ClaimsListPage() {
  const { user, organisation } = useAuth();
  const { socket, isConnected: isSocketConnected } = useClaimsSocket();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [approverFilter, setApproverFilter] = useState('');
  const [lossFilter, setLossFilter] = useState('');
  const [policyFilter, setPolicyFilter] = useState('');
  const [extractionFilter, setExtractionFilter] = useState('');
  const [receivedFrom, setReceivedFrom] = useState('');
  const [receivedTo, setReceivedTo] = useState('');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [sortBy, setSortBy] = useState<'receivedAt' | 'amountClaimed' | 'acknowledgementDeadlineAt'>(
    'receivedAt',
  );
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [paginationMode, setPaginationMode] = useState<'cursor' | 'page'>('cursor');
  const [pageNumber, setPageNumber] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [activeExportJob, setActiveExportJob] = useState<ExportJobDto | null>(null);
  const [exportDownloadError, setExportDownloadError] = useState<string | null>(null);
  const [isDownloadingCsv, setIsDownloadingCsv] = useState(false);

  const canUpload = user?.role === 'HANDLER' || user?.role === 'ADMIN';
  const isAdmin = user?.role === 'ADMIN';
  const isAdjuster = user?.role === 'ADJUSTER';
  const currency = organisation?.currency ?? 'GBP';
  const orgTimezone = organisation?.timezone ?? 'Europe/London';
  const displayTz = user?.timezone ?? orgTimezone;

  const approverUsersQuery = useQuery({
    queryKey: ['users', 'active-approvers'],
    enabled: isAdmin,
    queryFn: () => apiFetch<{ data: UserDto[] }>('/api/v1/users?isActive=true'),
  });
  const approverOptions = (approverUsersQuery.data?.data ?? []).filter(
    (u) => u.role === 'ADJUSTER' || u.role === 'ADMIN',
  );

  const policiesFilterQuery = useQuery({
    queryKey: ['policies', 'filter-dropdown'],
    queryFn: () => apiFetch<PaginatedPoliciesResponse>('/api/v1/policies?limit=100'),
  });
  const policyOptions = policiesFilterQuery.data?.data ?? [];

  const dateRangeInvalid = Boolean(receivedFrom && receivedTo && receivedFrom > receivedTo);

  const buildFilterParams = () => {
    const params = new URLSearchParams({
      sortBy,
      sortDir,
    });
    if (search.trim()) params.set('q', search.trim());
    if (statusFilter) params.set('status', statusFilter);
    if (approverFilter) params.set('approverId', approverFilter);
    if (lossFilter) params.set('typeOfLoss', lossFilter);
    if (policyFilter) params.set('policyId', policyFilter);
    if (extractionFilter) params.set('extractionStatus', extractionFilter);
    if (receivedFrom) params.set('receivedFrom', receivedFrom);
    if (receivedTo) params.set('receivedTo', receivedTo);
    if (overdueOnly) params.set('overdueOnly', 'true');
    return params;
  };

  const resetToFirstPage = () => setPageNumber(1);

  const filterKey = [
    search.trim(),
    statusFilter,
    approverFilter,
    lossFilter,
    policyFilter,
    extractionFilter,
    receivedFrom,
    receivedTo,
    overdueOnly,
    sortBy,
    sortDir,
    pageSize,
  ] as const;

  const cursorQuery = useInfiniteQuery({
    queryKey: ['claims', 'cursor', ...filterKey],
    enabled: paginationMode === 'cursor' && !dateRangeInvalid,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = buildFilterParams();
      params.set('limit', String(pageSize));
      if (pageParam) params.set('cursor', pageParam);
      return apiFetch<PaginatedClaimsResponse>(`/api/v1/claims?${params.toString()}`);
    },
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
    refetchInterval: (query) => {
      const allClaims = query.state.data?.pages.flatMap((p) => p.data) ?? [];
      const hasInFlight = allClaims.some(
        (c) => c.extractionStatus === 'PENDING' || c.extractionStatus === 'PROCESSING',
      );
      if (!hasInFlight) return false;
      return isSocketConnected ? 5000 : 2000;
    },
  });

  const numberedPageQuery = useQuery({
    queryKey: ['claims', 'page', pageNumber, ...filterKey],
    enabled: paginationMode === 'page' && !dateRangeInvalid,
    queryFn: () => {
      const params = buildFilterParams();
      params.set('page', String(pageNumber));
      params.set('pageSize', String(pageSize));
      return apiFetch<PaginatedClaimsResponse>(`/api/v1/claims?${params.toString()}`);
    },
    refetchInterval: (query) => {
      const rows = query.state.data?.data ?? [];
      const hasInFlight = rows.some(
        (c) => c.extractionStatus === 'PENDING' || c.extractionStatus === 'PROCESSING',
      );
      if (!hasInFlight) return false;
      return isSocketConnected ? 5000 : 2000;
    },
  });

  const totalCountQuery = useQuery({
    queryKey: [
      'claims',
      'count',
      search.trim(),
      statusFilter,
      approverFilter,
      lossFilter,
      policyFilter,
      extractionFilter,
      receivedFrom,
      receivedTo,
      overdueOnly,
    ],
    enabled: !dateRangeInvalid,
    queryFn: () => {
      const params = new URLSearchParams();
      if (search.trim()) params.set('q', search.trim());
      if (statusFilter) params.set('status', statusFilter);
      if (approverFilter) params.set('approverId', approverFilter);
      if (lossFilter) params.set('typeOfLoss', lossFilter);
      if (policyFilter) params.set('policyId', policyFilter);
      if (extractionFilter) params.set('extractionStatus', extractionFilter);
      if (receivedFrom) params.set('receivedFrom', receivedFrom);
      if (receivedTo) params.set('receivedTo', receivedTo);
      if (overdueOnly) params.set('overdueOnly', 'true');
      const qs = params.toString();
      return apiFetch<{ totalCount: number }>(`/api/v1/claims/count${qs ? `?${qs}` : ''}`);
    },
  });

  const totalCount = totalCountQuery.data?.totalCount ?? null;

  const claims =
    paginationMode === 'cursor'
      ? (cursorQuery.data?.pages.flatMap((p) => p.data) ?? [])
      : (numberedPageQuery.data?.data ?? []);

  const isLoading =
    paginationMode === 'cursor' ? cursorQuery.isLoading : numberedPageQuery.isLoading;
  const error = paginationMode === 'cursor' ? cursorQuery.error : numberedPageQuery.error;
  const pageMeta = numberedPageQuery.data?.pagination;

  const hasActiveFilters = Boolean(
    search.trim() ||
      statusFilter ||
      approverFilter ||
      lossFilter ||
      policyFilter ||
      extractionFilter ||
      receivedFrom ||
      receivedTo ||
      overdueOnly,
  );

  const clearFilters = () => {
    setSearch('');
    setStatusFilter('');
    setApproverFilter('');
    setLossFilter('');
    setPolicyFilter('');
    setExtractionFilter('');
    setReceivedFrom('');
    setReceivedTo('');
    setOverdueOnly(false);
    setPageNumber(1);
  };

  const buildExportFilterPayload = () => {
    const payload: Record<string, unknown> = {};
    if (search.trim()) payload.q = search.trim();
    if (statusFilter) payload.status = statusFilter;
    if (approverFilter) payload.approverId = approverFilter;
    if (lossFilter) payload.typeOfLoss = lossFilter;
    if (policyFilter) payload.policyId = policyFilter;
    if (extractionFilter) payload.extractionStatus = extractionFilter;
    if (receivedFrom) payload.receivedFrom = receivedFrom;
    if (receivedTo) payload.receivedTo = receivedTo;
    if (overdueOnly) payload.overdueOnly = true;
    return payload;
  };

  const createExportMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ exportJob: ExportJobDto }>('/api/v1/claims/exports', {
        method: 'POST',
        body: buildExportFilterPayload(),
      }),
    onSuccess: (res) => {
      setExportDownloadError(null);
      setActiveExportJob(res.exportJob);
    },
    onError: (err) => {
      setExportDownloadError(err instanceof Error ? err.message : 'Failed to start CSV export');
    },
  });

  const exportInFlight =
    activeExportJob !== null &&
    (activeExportJob.status === 'QUEUED' || activeExportJob.status === 'PROCESSING');

  const exportPollQuery = useQuery({
    queryKey: ['export-job', activeExportJob?.id],
    enabled: exportInFlight,
    queryFn: () => apiFetch<{ exportJob: ExportJobDto }>(`/api/v1/exports/${activeExportJob!.id}`),
    refetchInterval: exportInFlight ? 2000 : false,
  });

  useEffect(() => {
    if (exportPollQuery.data?.exportJob) {
      setActiveExportJob(exportPollQuery.data.exportJob);
    }
  }, [exportPollQuery.data]);

  useEffect(() => {
    if (!socket || !activeExportJob) return;
    const handleExportReady = (payload: ExportReadyEvent) => {
      if (payload.exportJobId !== activeExportJob.id) return;
      setActiveExportJob((prev) =>
        prev
          ? {
              ...prev,
              status: payload.status,
              rowCount: payload.rowCount,
              downloadUrl: payload.downloadUrl,
              errorMessage: payload.errorMessage,
              completedAt: payload.completedAt,
            }
          : prev,
      );
    };
    socket.on('export:ready', handleExportReady);
    return () => {
      socket.off('export:ready', handleExportReady);
    };
  }, [socket, activeExportJob?.id]);

  const handleDownloadExportCsv = async () => {
    if (!activeExportJob?.downloadUrl) return;
    setIsDownloadingCsv(true);
    setExportDownloadError(null);
    try {
      const blob = await apiFetchBlob(activeExportJob.downloadUrl);
      const url = window.URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `claims-export-${activeExportJob.id.slice(0, 8)}.csv`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setExportDownloadError(err instanceof Error ? err.message : 'Failed to download CSV export');
    } finally {
      setIsDownloadingCsv(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">Claims</h1>
            <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700">
              {totalCountQuery.isLoading
                ? 'Counting…'
                : totalCount !== null
                  ? `${totalCount.toLocaleString()} ${hasActiveFilters ? 'matching' : 'total'}`
                  : '—'}
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
              <span
                className={`h-2 w-2 rounded-full ${isSocketConnected ? 'bg-emerald-500' : 'bg-amber-400'}`}
                aria-hidden="true"
              />
              {isSocketConnected ? 'Live' : 'Connecting…'}
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-600">
            {user?.role === 'ADJUSTER'
              ? 'Showing claims assigned to you for assessment and claims you have previously decided.'
              : 'Upload claim PDFs, review locally extracted fields with confidence scores, link policies, and track payments.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={dateRangeInvalid || createExportMutation.isPending || exportInFlight}
            onClick={() => createExportMutation.mutate()}
            className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-slate-800 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {createExportMutation.isPending
              ? 'Queuing export…'
              : exportInFlight
                ? 'Exporting CSV…'
                : 'Export CSV'}
          </button>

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
      </div>

      {/* Live Async CSV Export Status Banner */}
      {(activeExportJob || exportDownloadError) && (
        <div
          role="status"
          className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
            activeExportJob?.status === 'READY'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : activeExportJob?.status === 'FAILED' || exportDownloadError
                ? 'border-red-200 bg-red-50 text-red-800'
                : 'border-sky-200 bg-sky-50 text-sky-900'
          }`}
        >
          <div className="flex items-center gap-2.5">
            {exportInFlight && (
              <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-sky-600" aria-hidden="true" />
            )}
            <div>
              {activeExportJob?.status === 'QUEUED' && (
                <span>CSV export queued for your current filters…</span>
              )}
              {activeExportJob?.status === 'PROCESSING' && (
                <span>Streaming matching claims to CSV in the background…</span>
              )}
              {activeExportJob?.status === 'READY' && (
                <span>
                  CSV export ready:{' '}
                  <strong>{(activeExportJob.rowCount ?? 0).toLocaleString()}</strong> claim row
                  {activeExportJob.rowCount === 1 ? '' : 's'}
                  {user?.role === 'HANDLER' ? ' (policyholder DOB omitted per privacy policy)' : ''}.
                </span>
              )}
              {activeExportJob?.status === 'FAILED' && (
                <span>
                  CSV export failed: {activeExportJob.errorMessage ?? 'Unexpected error'}
                </span>
              )}
              {exportDownloadError && (
                <div className="text-xs font-medium text-red-700">{exportDownloadError}</div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {activeExportJob?.status === 'READY' && activeExportJob.downloadUrl && (
              <button
                type="button"
                disabled={isDownloadingCsv}
                onClick={() => void handleDownloadExportCsv()}
                className="cursor-pointer rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-60"
              >
                {isDownloadingCsv ? 'Downloading…' : 'Download CSV'}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setActiveExportJob(null);
                setExportDownloadError(null);
              }}
              className="cursor-pointer rounded-md border border-slate-300/80 bg-white/80 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-white"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Filters, Date Range & Pagination Controls */}
      <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="flex flex-wrap items-center gap-3">
          <input
            type="search"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              resetToFirstPage();
            }}
            placeholder="Search reference, policy no., policyholder…"
            aria-label="Search claims"
            className="w-full max-w-xs rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
          />

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              resetToFirstPage();
            }}
            aria-label="Filter by status"
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
          >
            <option value="">All states</option>
            {Object.entries(CLAIM_STATUS_LABELS)
              .filter(([key]) => !isAdjuster || key !== 'REPORTED')
              .map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
          </select>

          {isAdmin && (
            <select
              value={approverFilter}
              onChange={(e) => {
                setApproverFilter(e.target.value);
                resetToFirstPage();
              }}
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
            onChange={(e) => {
              setLossFilter(e.target.value);
              resetToFirstPage();
            }}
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
            value={policyFilter}
            onChange={(e) => {
              setPolicyFilter(e.target.value);
              resetToFirstPage();
            }}
            aria-label="Filter by linked policy"
            className="max-w-[220px] rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
          >
            <option value="">All policies</option>
            {policyOptions.map((p) => (
              <option key={p.id} value={p.id}>
                {p.policyNumber} — {p.policyholderName}
              </option>
            ))}
          </select>

          <select
            value={extractionFilter}
            onChange={(e) => {
              setExtractionFilter(e.target.value);
              resetToFirstPage();
            }}
            aria-label="Filter by extraction status"
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900"
          >
            <option value="">All extraction states</option>
            <option value="PENDING">Queued</option>
            <option value="PROCESSING">Extracting</option>
            <option value="COMPLETED">Extracted</option>
            <option value="FAILED">Failed</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 pt-3">
          <div className="flex items-center gap-1.5 text-xs text-slate-600">
            <label htmlFor="claims-received-from" className="font-medium">
              Received from
            </label>
            <input
              id="claims-received-from"
              type="date"
              value={receivedFrom}
              onChange={(e) => {
                setReceivedFrom(e.target.value);
                resetToFirstPage();
              }}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-900"
            />
          </div>

          <div className="flex items-center gap-1.5 text-xs text-slate-600">
            <label htmlFor="claims-received-to" className="font-medium">
              to
            </label>
            <input
              id="claims-received-to"
              type="date"
              value={receivedTo}
              onChange={(e) => {
                setReceivedTo(e.target.value);
                resetToFirstPage();
              }}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-900"
            />
            <span className="text-[11px] text-slate-400">({orgTimezone})</span>
          </div>

          <select
            value={`${sortBy}:${sortDir}`}
            onChange={(e) => {
              const [sb, sd] = e.target.value.split(':') as [
                'receivedAt' | 'amountClaimed' | 'acknowledgementDeadlineAt',
                'asc' | 'desc',
              ];
              setSortBy(sb);
              setSortDir(sd);
              resetToFirstPage();
            }}
            aria-label="Sort claims"
            className="rounded-lg border border-slate-300 bg-white px-3 py-1 text-xs text-slate-900"
          >
            <option value="receivedAt:desc">Newest received</option>
            <option value="receivedAt:asc">Oldest received</option>
            <option value="amountClaimed:desc">Highest amount claimed</option>
            <option value="amountClaimed:asc">Lowest amount claimed</option>
            <option value="acknowledgementDeadlineAt:asc">Soonest SLA deadline</option>
            <option value="acknowledgementDeadlineAt:desc">Latest SLA deadline</option>
          </select>

          {!isAdjuster && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700">
              <input
                type="checkbox"
                checked={overdueOnly}
                onChange={(e) => {
                  setOverdueOnly(e.target.checked);
                  resetToFirstPage();
                }}
                className="h-4 w-4 rounded border-slate-300 text-slate-900"
              />
              Overdue only
            </label>
          )}

          <div className="ml-auto flex flex-wrap items-center gap-2">
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                resetToFirstPage();
              }}
              aria-label="Page size"
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-900"
            >
              <option value={10}>10 / page</option>
              <option value={25}>25 / page</option>
              <option value={50}>50 / page</option>
              <option value={100}>100 / page</option>
            </select>

            <div
              className="inline-flex rounded-lg border border-slate-300 bg-slate-50 p-0.5 text-xs"
              role="group"
              aria-label="Pagination mode"
            >
              <button
                type="button"
                onClick={() => setPaginationMode('cursor')}
                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition ${
                  paginationMode === 'cursor'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Cursor
              </button>
              <button
                type="button"
                onClick={() => {
                  setPaginationMode('page');
                  setPageNumber(1);
                }}
                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium transition ${
                  paginationMode === 'page'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Pages
              </button>
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                Clear filters
              </button>
            )}
          </div>
        </div>

        {dateRangeInvalid && (
          <p role="alert" className="text-xs font-medium text-red-600">
            &ldquo;Received from&rdquo; date must be on or before &ldquo;to&rdquo; date.
          </p>
        )}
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
                <th className="px-4 py-3">Claimed / Paid</th>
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
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${EXTRACTION_STATUS_STYLES[claim.extractionStatus]}`}
                      >
                        {(claim.extractionStatus === 'PENDING' ||
                          claim.extractionStatus === 'PROCESSING') && (
                          <svg
                            className="h-3 w-3 shrink-0 animate-spin"
                            viewBox="0 0 24 24"
                            fill="none"
                            aria-hidden="true"
                          >
                            <circle
                              className="opacity-25"
                              cx="12"
                              cy="12"
                              r="10"
                              stroke="currentColor"
                              strokeWidth="4"
                            />
                            <path
                              className="opacity-75"
                              fill="currentColor"
                              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                            />
                          </svg>
                        )}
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

                  <td className="px-4 py-3 text-xs">
                    <div className="font-semibold text-slate-900">
                      {claim.amountClaimed ? formatCurrencyAmount(claim.amountClaimed, currency) : '—'}
                    </div>
                    {(claim.status === 'APPROVED' ||
                      claim.status === 'PARTLY_PAID' ||
                      claim.status === 'SETTLED') &&
                      claim.amountPayable !== null && (
                        <div className="mt-0.5 text-[11px] text-emerald-700">
                          Paid {formatCurrencyAmount(claim.totalPaid, currency)} /{' '}
                          {formatCurrencyAmount(claim.amountPayable, currency)}
                        </div>
                      )}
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

        {/* Cursor Pagination Footer */}
        {paginationMode === 'cursor' && (claims.length > 0 || cursorQuery.hasNextPage) && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 bg-slate-50/50 px-4 py-3 text-xs text-slate-600">
            <span>
              Showing <strong>{claims.length.toLocaleString()}</strong>
              {totalCount !== null ? (
                <>
                  {' '}
                  of <strong>{totalCount.toLocaleString()}</strong>{' '}
                  {hasActiveFilters ? 'matching claims' : 'claims'}
                </>
              ) : (
                ' claims'
              )}
            </span>
            {cursorQuery.hasNextPage && (
              <button
                type="button"
                onClick={() => void cursorQuery.fetchNextPage()}
                disabled={cursorQuery.isFetchingNextPage}
                className="cursor-pointer rounded-md border border-slate-300 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
              >
                {cursorQuery.isFetchingNextPage ? 'Loading more…' : 'Load more claims'}
              </button>
            )}
          </div>
        )}

        {/* Bounded Numbered Pagination Footer (page <= 100) */}
        {paginationMode === 'page' && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 bg-slate-50/50 px-4 py-3 text-xs text-slate-600">
            <span>
              Page <strong>{pageNumber}</strong>
              {totalCount !== null ? (
                <>
                  {' '}
                  of{' '}
                  <strong>
                    {Math.max(1, Math.min(100, Math.ceil(totalCount / pageSize))).toLocaleString()}
                  </strong>{' '}
                  ({totalCount.toLocaleString()}{' '}
                  {hasActiveFilters ? 'matching claims' : 'total claims'};{' '}
                  {Math.ceil(totalCount / pageSize) > 100
                    ? 'capped at 100 pages — switch to Cursor for deeper browsing'
                    : 'switch to Cursor for infinite scroll'}
                  )
                </>
              ) : (
                ' (max 100; switch to Cursor for deeper browsing)'
              )}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={pageNumber <= 1 || numberedPageQuery.isFetching}
                onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
                className="cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1 font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={!(pageMeta?.hasNext ?? false) || numberedPageQuery.isFetching}
                onClick={() => setPageNumber((p) => Math.min(100, p + 1))}
                className="cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1 font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Next
              </button>
            </div>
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
