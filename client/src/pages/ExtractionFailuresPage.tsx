import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../context/AuthContext';
import { useClaimsSocket } from '../context/SocketContext';
import { ApiError, apiFetch } from '../lib/api';
import {
  CLAIM_STATUS_LABELS,
  CLAIM_STATUS_STYLES,
  formatDateTimeInTz,
  formatFileSize,
} from '../lib/claims';
import type {
  ClaimDetailDto,
  ClaimRealtimeEvent,
  ExtractionFailureDto,
  PaginatedExtractionFailuresResponse,
} from '../types/api';

const NOTICE_AUTO_DISMISS_MS = 6_000;

export function ExtractionFailuresPage() {
  const { user, organisation } = useAuth();
  const { socket, isConnected } = useClaimsSocket();
  const queryClient = useQueryClient();
  const displayTz = user?.timezone ?? organisation?.timezone ?? 'Europe/London';

  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [notice, setNotice] = useState<{
    tone: 'success' | 'warning';
    text: string;
    claimId?: string;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Auto-dismiss transient status banner after 6 seconds
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => {
      setNotice(null);
    }, NOTICE_AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Update the active banner immediately when Socket.IO reports the retried claim's final extraction outcome
  useEffect(() => {
    if (!socket) return;
    const handleExtractionCompleted = (payload: ClaimRealtimeEvent) => {
      setNotice((current) => {
        if (!current || current.claimId !== payload.claimId) {
          return current;
        }
        if (payload.extractionStatus === 'COMPLETED') {
          return {
            tone: 'success',
            text: `PDF extraction completed for ${payload.claimReference}.`,
          };
        }
        if (payload.extractionStatus === 'FAILED') {
          return {
            tone: 'warning',
            text: `PDF extraction failed again for ${payload.claimReference}. Check the failure reason below.`,
          };
        }
        return current;
      });
    };

    socket.on('claim:extraction_completed', handleExtractionCompleted);
    return () => {
      socket.off('claim:extraction_completed', handleExtractionCompleted);
    };
  }, [socket]);

  const currentCursor = cursorStack.length > 0 ? cursorStack[cursorStack.length - 1] : undefined;

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ['extraction-failures', currentCursor ?? 'first'],
    queryFn: () => {
      const params = new URLSearchParams();
      params.set('limit', '25');
      if (currentCursor) params.set('cursor', currentCursor);
      return apiFetch<PaginatedExtractionFailuresResponse>(
        `/api/v1/claims/extraction-failures?${params.toString()}`,
      );
    },
  });

  const retryMutation = useMutation({
    mutationFn: (item: ExtractionFailureDto) =>
      apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${item.id}/retry-extraction`, {
        method: 'POST',
        body: { expectedVersion: item.version },
      }),
    onSuccess: (res) => {
      setActionError(null);
      setNotice({
        tone: 'success',
        claimId: res.claim.id,
        text: `Re-queued PDF extraction for ${res.claim.claimReference}. The list will update live when processing finishes.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['extraction-failures'] });
      void queryClient.invalidateQueries({ queryKey: ['claims'] });
      void queryClient.invalidateQueries({ queryKey: ['claim', res.claim.id] });
    },
    onError: (err) => {
      setNotice(null);
      setActionError(err instanceof ApiError ? err.message : 'Failed to retry PDF extraction.');
      void queryClient.invalidateQueries({ queryKey: ['extraction-failures'] });
    },
  });

  const failures = data?.data ?? [];
  const totalCount = data?.totalCount ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">
              PDF Extraction Failures
            </h1>
            <span
              className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                totalCount > 0 ? 'bg-rose-100 text-rose-800' : 'bg-emerald-100 text-emerald-800'
              }`}
            >
              {totalCount} failed
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                isConnected
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                  : 'border-slate-200 bg-slate-100 text-slate-500'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isConnected ? 'bg-emerald-500' : 'bg-slate-400'
                }`}
              />
              {isConnected ? 'Live updates' : 'Offline'}
            </span>
          </div>
          <p className="mt-1 text-sm text-slate-600">
            Review claims whose local <code className="font-mono text-xs">pdfjs-dist</code> extraction failed and
            re-queue them for processing once the underlying issue is resolved.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void refetch()}
          disabled={isFetching}
          className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          {isFetching ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {notice && (
        <div
          role="status"
          className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
            notice.tone === 'warning'
              ? 'border-amber-200 bg-amber-50 text-amber-900'
              : 'border-emerald-200 bg-emerald-50 text-emerald-800'
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setNotice(null)}
            className="shrink-0 cursor-pointer rounded p-0.5 text-current/70 transition hover:bg-black/5 hover:text-current"
          >
            <svg className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          <span>{actionError}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setActionError(null)}
            className="shrink-0 cursor-pointer rounded p-0.5 text-red-700/70 transition hover:bg-red-100 hover:text-red-900"
          >
            <svg className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </div>
      )}

      {isLoading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Loading PDF extraction failures…
        </div>
      ) : error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-700">
          {error instanceof Error ? error.message : 'Unable to load extraction failures.'}
        </div>
      ) : failures.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <p className="text-sm font-medium text-slate-700">No failed PDF extractions.</p>
          <p className="mt-1 text-xs text-slate-500">
            All uploaded claim forms in your organisation are either queued, processing, or completed.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-2xs">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-3">Claim</th>
                <th className="px-4 py-3">Source PDF</th>
                <th className="px-4 py-3">Policy</th>
                <th className="px-4 py-3">Failure Reason</th>
                <th className="px-4 py-3">Timestamps</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {failures.map((item) => {
                const isRetrying = retryMutation.isPending && retryMutation.variables?.id === item.id;
                return (
                  <tr key={item.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 align-top">
                      <Link
                        to={`/claims/${item.id}`}
                        className="font-mono text-xs font-semibold text-indigo-700 hover:text-indigo-900 hover:underline"
                      >
                        {item.claimReference}
                      </Link>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${CLAIM_STATUS_STYLES[item.status]}`}
                        >
                          {CLAIM_STATUS_LABELS[item.status]}
                        </span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
                          v{item.version}
                        </span>
                      </div>
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="max-w-xs break-all font-mono text-xs text-slate-900">
                        {item.sourcePdfFilename}
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-500">
                        {formatFileSize(item.sourcePdfSizeBytes)} • {item.createdByType === 'API_KEY' ? 'Partner API' : 'Web Upload'}
                      </div>
                    </td>
                    <td className="px-4 py-3 align-top text-xs">
                      {item.policyNumber ? (
                        <div className="font-mono font-medium text-slate-800">{item.policyNumber}</div>
                      ) : (
                        <span className="text-slate-400">Unlinked</span>
                      )}
                      {item.policyholderName && (
                        <div className="mt-0.5 text-[11px] text-slate-500">{item.policyholderName}</div>
                      )}
                    </td>
                    <td className="max-w-sm px-4 py-3 align-top">
                      <div className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 font-mono text-[11px] break-words text-rose-800">
                        {item.extractionError ?? 'Unknown extraction error'}
                      </div>
                    </td>
                    <td className="px-4 py-3 align-top text-xs text-slate-600">
                      <div>Received: {formatDateTimeInTz(item.receivedAt, displayTz)}</div>
                      <div className="mt-0.5 text-[11px] text-slate-400">
                        Updated: {formatDateTimeInTz(item.updatedAt, displayTz)}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right align-top">
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        <Link
                          to={`/claims/${item.id}`}
                          className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          Open Claim
                        </Link>
                        <button
                          type="button"
                          disabled={isRetrying}
                          onClick={() => retryMutation.mutate(item)}
                          className="cursor-pointer rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {isRetrying ? 'Retrying…' : 'Retry Extraction'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {(cursorStack.length > 0 || data?.hasMore) && (
        <div className="flex items-center justify-between">
          <button
            type="button"
            disabled={cursorStack.length === 0 || isFetching}
            onClick={() => setCursorStack((prev) => prev.slice(0, -1))}
            className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
          >
            ← Newer
          </button>
          <span className="text-xs text-slate-500">Page {cursorStack.length + 1}</span>
          <button
            type="button"
            disabled={!data?.hasMore || !data.nextCursor || isFetching}
            onClick={() => {
              if (data?.nextCursor) {
                setCursorStack((prev) => [...prev, data.nextCursor!]);
              }
            }}
            className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
          >
            Older →
          </button>
        </div>
      )}
    </div>
  );
}
