import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useState } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import { formatDateTimeInTz } from '../lib/claims';
import type {
  PaginatedWebhookDeliveriesResponse,
  WebhookDeliveryDto,
  WebhookDeliveryStatus,
  WebhookDto,
  WebhookEvent,
} from '../types/api';

interface WebhookDeliveryLogPanelProps {
  webhook: WebhookDto;
  displayTz: string;
}

const DELIVERY_STATUS_STYLES: Record<WebhookDeliveryStatus, string> = {
  DELIVERED: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  PENDING: 'bg-amber-100 text-amber-800 border-amber-200',
  FAILED: 'bg-rose-100 text-rose-800 border-rose-200',
};

export function WebhookDeliveryLogPanel({ webhook, displayTz }: WebhookDeliveryLogPanelProps) {
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<WebhookDeliveryStatus | ''>('');
  const [eventFilter, setEventFilter] = useState<WebhookEvent | ''>('');
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [expandedPayloadId, setExpandedPayloadId] = useState<string | null>(null);
  const [replayNotice, setReplayNotice] = useState<string | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);

  useEffect(() => {
    if (!replayNotice) return;
    const timer = window.setTimeout(() => {
      setReplayNotice(null);
    }, 6_000);
    return () => window.clearTimeout(timer);
  }, [replayNotice]);

  const currentCursor = cursorStack.length > 0 ? cursorStack[cursorStack.length - 1] : undefined;

  const queryKey = ['webhook-deliveries', webhook.id, statusFilter, eventFilter, currentCursor ?? 'first'];

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey,
    queryFn: () => {
      const params = new URLSearchParams();
      params.set('limit', '15');
      if (statusFilter) params.set('status', statusFilter);
      if (eventFilter) params.set('eventType', eventFilter);
      if (currentCursor) params.set('cursor', currentCursor);
      return apiFetch<PaginatedWebhookDeliveriesResponse>(
        `/api/v1/webhooks/${webhook.id}/deliveries?${params.toString()}`,
      );
    },
    refetchInterval: (query) => {
      const items = query.state.data?.data ?? [];
      return items.some((item) => item.status === 'PENDING') ? 3000 : false;
    },
  });

  const replayMutation = useMutation({
    mutationFn: (deliveryId: string) =>
      apiFetch<{ delivery: WebhookDeliveryDto }>(
        `/api/v1/webhooks/${webhook.id}/deliveries/${deliveryId}/replay`,
        { method: 'POST' },
      ),
    onSuccess: (res) => {
      setReplayError(null);
      setReplayNotice(
        `Queued replay delivery ${res.delivery.id.slice(0, 8)}… (${res.delivery.eventType}). Status will refresh automatically.`,
      );
      setCursorStack([]);
      void queryClient.invalidateQueries({ queryKey: ['webhook-deliveries', webhook.id] });
    },
    onError: (err) => {
      setReplayNotice(null);
      setReplayError(err instanceof ApiError ? err.message : 'Failed to replay webhook delivery.');
    },
  });

  const deliveries = data?.data ?? [];

  const handleFilterChange = (nextStatus: WebhookDeliveryStatus | '', nextEvent: WebhookEvent | '') => {
    setStatusFilter(nextStatus);
    setEventFilter(nextEvent);
    setCursorStack([]);
    setExpandedPayloadId(null);
  };

  return (
    <div className="space-y-3 bg-slate-50/90 px-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
            Delivery Log
          </h3>
          <p className="text-[11px] text-slate-500">
            Recent HMAC-signed attempts for <code className="font-mono">{webhook.url}</code>. Replaying creates a
            fresh delivery record so original attempt history stays auditable.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filter deliveries by status"
            value={statusFilter}
            onChange={(e) => handleFilterChange(e.target.value as WebhookDeliveryStatus | '', eventFilter)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-700"
          >
            <option value="">All statuses</option>
            <option value="DELIVERED">Delivered</option>
            <option value="PENDING">Pending</option>
            <option value="FAILED">Failed</option>
          </select>

          <select
            aria-label="Filter deliveries by event type"
            value={eventFilter}
            onChange={(e) => handleFilterChange(statusFilter, e.target.value as WebhookEvent | '')}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-700"
          >
            <option value="">All events</option>
            <option value="claim.status_changed">claim.status_changed</option>
            <option value="claim.approved">claim.approved</option>
            <option value="claim.payment_recorded">claim.payment_recorded</option>
          </select>

          <button
            type="button"
            onClick={() => void refetch()}
            disabled={isFetching}
            className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {isFetching ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {!webhook.isActive && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          This webhook is currently paused. Enable it above before replaying deliveries.
        </div>
      )}

      {replayNotice && (
        <div
          role="status"
          className="flex items-start justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800"
        >
          <span>{replayNotice}</span>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setReplayNotice(null)}
            className="shrink-0 cursor-pointer rounded p-0.5 text-emerald-800/70 transition hover:bg-emerald-100 hover:text-emerald-900"
          >
            <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </div>
      )}

      {replayError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          <span>{replayError}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setReplayError(null)}
            className="shrink-0 cursor-pointer rounded p-0.5 text-red-700/70 transition hover:bg-red-100 hover:text-red-900"
          >
            <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </div>
      )}

      {isLoading ? (
        <div className="rounded-lg border border-slate-200 bg-white p-5 text-center text-xs text-slate-500">
          Loading delivery history…
        </div>
      ) : error ? (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-xs text-red-700">
          {error instanceof Error ? error.message : 'Unable to load webhook deliveries.'}
        </div>
      ) : deliveries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white p-6 text-center text-xs text-slate-500">
          No webhook deliveries match the current filters.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
              <tr>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Event</th>
                <th className="px-3 py-2">HTTP / Attempts</th>
                <th className="px-3 py-2">Timestamps</th>
                <th className="px-3 py-2">Error Summary</th>
                <th className="px-3 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {deliveries.map((d) => {
                const isPayloadOpen = expandedPayloadId === d.id;
                const replayedFrom =
                  typeof d.payload.replayedFromDeliveryId === 'string'
                    ? d.payload.replayedFromDeliveryId
                    : null;

                return (
                  <Fragment key={d.id}>
                    <tr className="hover:bg-slate-50/70">
                      <td className="px-3 py-2.5 align-top">
                        <span
                          className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${DELIVERY_STATUS_STYLES[d.status]}`}
                        >
                          {d.status}
                        </span>
                        {replayedFrom && (
                          <div className="mt-1 text-[10px] text-indigo-600">
                            Replay of {replayedFrom.slice(0, 8)}…
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <div className="font-mono font-medium text-slate-900">{d.eventType}</div>
                        <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                          {d.id.slice(0, 12)}…
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top text-slate-700">
                        <div className="font-mono">
                          {d.lastHttpStatus !== null ? `HTTP ${d.lastHttpStatus}` : '—'}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {d.attemptCount} attempt{d.attemptCount === 1 ? '' : 's'}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top text-slate-600">
                        <div>Created: {formatDateTimeInTz(d.createdAt, displayTz)}</div>
                        {d.deliveredAt && (
                          <div className="text-[11px] text-emerald-700">
                            Delivered: {formatDateTimeInTz(d.deliveredAt, displayTz)}
                          </div>
                        )}
                        {d.nextRetryAt && d.status === 'PENDING' && (
                          <div className="text-[11px] text-amber-700">
                            Next retry: {formatDateTimeInTz(d.nextRetryAt, displayTz)}
                          </div>
                        )}
                      </td>
                      <td className="max-w-xs px-3 py-2.5 align-top">
                        {d.lastError ? (
                          <div className="break-words text-rose-700">{d.lastError}</div>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right align-top">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setExpandedPayloadId(isPayloadOpen ? null : d.id)}
                            className="cursor-pointer rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                          >
                            {isPayloadOpen ? 'Hide JSON' : 'Payload'}
                          </button>
                          <button
                            type="button"
                            disabled={
                              !webhook.isActive ||
                              (replayMutation.isPending && replayMutation.variables === d.id)
                            }
                            onClick={() => replayMutation.mutate(d.id)}
                            title={
                              webhook.isActive
                                ? 'Send a fresh signed copy of this event'
                                : 'Enable webhook before replaying'
                            }
                            className="cursor-pointer rounded bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {replayMutation.isPending && replayMutation.variables === d.id
                              ? 'Replaying…'
                              : 'Replay'}
                          </button>
                        </div>
                      </td>
                    </tr>
                    {isPayloadOpen && (
                      <tr className="bg-slate-900/5">
                        <td colSpan={6} className="px-3 py-3">
                          <div className="mb-1 text-[10px] font-semibold tracking-wider text-slate-500 uppercase">
                            Sanitized Webhook Payload (DOB-Free)
                          </div>
                          <pre className="max-h-60 overflow-auto rounded-md border border-slate-200 bg-slate-900 p-3 font-mono text-[11px] text-slate-100">
                            {JSON.stringify(d.payload, null, 2)}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {(cursorStack.length > 0 || data?.hasMore) && (
        <div className="flex items-center justify-between pt-1">
          <button
            type="button"
            disabled={cursorStack.length === 0 || isFetching}
            onClick={() => setCursorStack((prev) => prev.slice(0, -1))}
            className="cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
          >
            ← Newer
          </button>
          <span className="text-[11px] text-slate-500">Page {cursorStack.length + 1}</span>
          <button
            type="button"
            disabled={!data?.hasMore || !data.nextCursor || isFetching}
            onClick={() => {
              if (data?.nextCursor) {
                setCursorStack((prev) => [...prev, data.nextCursor!]);
              }
            }}
            className="cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
          >
            Older →
          </button>
        </div>
      )}
    </div>
  );
}
