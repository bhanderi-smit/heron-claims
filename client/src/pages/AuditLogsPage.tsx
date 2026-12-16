import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../context/AuthContext';
import { apiFetch } from '../lib/api';
import { formatDateTimeInTz } from '../lib/claims';
import type { AuditEntityType, AuditLogDto, PaginatedAuditLogsResponse } from '../types/api';

const ENTITY_TYPES: AuditEntityType[] = [
  'CLAIM',
  'POLICY',
  'APPROVAL_RULE',
  'API_KEY',
  'PAYMENT',
  'WEBHOOK',
  'ORGANISATION',
];

const ENTITY_BADGE_STYLES: Record<AuditEntityType, string> = {
  CLAIM: 'bg-sky-50 text-sky-800 border-sky-200',
  POLICY: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  APPROVAL_RULE: 'bg-violet-50 text-violet-800 border-violet-200',
  API_KEY: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  PAYMENT: 'bg-amber-50 text-amber-800 border-amber-200',
  WEBHOOK: 'bg-fuchsia-50 text-fuchsia-800 border-fuchsia-200',
  ORGANISATION: 'bg-slate-100 text-slate-700 border-slate-200',
};

export function AuditLogsPage() {
  const { user, organisation } = useAuth();
  const orgTimezone = organisation?.timezone ?? 'Europe/London';
  const displayTz = user?.timezone ?? orgTimezone;

  const [entityType, setEntityType] = useState<string>('');
  const [entityId, setEntityId] = useState<string>('');
  const [fromDate, setFromDate] = useState<string>('');
  const [toDate, setToDate] = useState<string>('');
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

  const currentCursor = cursorStack[cursorStack.length - 1] ?? null;

  const queryParams = new URLSearchParams({ limit: '25' });
  if (entityType) queryParams.set('entityType', entityType);
  if (entityId.trim()) queryParams.set('entityId', entityId.trim());
  if (fromDate) queryParams.set('from', fromDate);
  if (toDate) queryParams.set('to', toDate);
  if (currentCursor) queryParams.set('cursor', currentCursor);

  const { data, isLoading, error, isFetching } = useQuery({
    queryKey: ['audit-logs', entityType, entityId.trim(), fromDate, toDate, currentCursor],
    queryFn: () =>
      apiFetch<PaginatedAuditLogsResponse>(`/api/v1/audit-logs?${queryParams.toString()}`),
  });

  const resetPagination = () => {
    setCursorStack([null]);
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const entries = data?.data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Audit History</h1>
        <p className="mt-1 text-sm text-slate-600">
          Organisation-wide audit trail across claims, policies (including DOB changes), approval rules, payments, API
          keys, webhooks, and settings. Date bounds use organisation timezone ({orgTimezone}).
        </p>
      </div>

      {/* Filters */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div>
            <label htmlFor="audit-entity-type" className="block text-xs font-medium text-slate-700">
              Entity Type
            </label>
            <select
              id="audit-entity-type"
              value={entityType}
              onChange={(e) => {
                setEntityType(e.target.value);
                resetPagination();
              }}
              className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            >
              <option value="">All entities</option>
              {ENTITY_TYPES.map((et) => (
                <option key={et} value={et}>
                  {et}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="audit-entity-id" className="block text-xs font-medium text-slate-700">
              Entity ID (UUID)
            </label>
            <input
              id="audit-entity-id"
              type="text"
              value={entityId}
              onChange={(e) => {
                setEntityId(e.target.value);
                resetPagination();
              }}
              placeholder="Optional UUID…"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-xs"
            />
          </div>

          <div>
            <label htmlFor="audit-from" className="block text-xs font-medium text-slate-700">
              From Date
            </label>
            <input
              id="audit-from"
              type="date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                resetPagination();
              }}
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
            />
          </div>

          <div>
            <label htmlFor="audit-to" className="block text-xs font-medium text-slate-700">
              To Date
            </label>
            <input
              id="audit-to"
              type="date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                resetPagination();
              }}
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
            />
          </div>

          <div className="flex items-end">
            <button
              type="button"
              onClick={() => {
                setEntityType('');
                setEntityId('');
                setFromDate('');
                setToDate('');
                resetPagination();
              }}
              className="w-full cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Reset Filters
            </button>
          </div>
        </div>
      </div>

      {isLoading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Loading audit trail…
        </div>
      ) : error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-700">
          {error instanceof Error ? error.message : 'Unable to load audit logs.'}
        </div>
      ) : entries.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">
          No audit events match the selected filters.
        </div>
      ) : (
        <div className="space-y-3">
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-2xs">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 font-semibold tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-3">Timestamp</th>
                  <th className="px-4 py-3">Entity</th>
                  <th className="px-4 py-3">Action</th>
                  <th className="px-4 py-3">Actor</th>
                  <th className="px-4 py-3 text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {entries.map((entry) => {
                  const isExpanded = expandedIds.has(entry.id);
                  return (
                    <AuditLogRowItem
                      key={entry.id}
                      entry={entry}
                      displayTz={displayTz}
                      isExpanded={isExpanded}
                      onToggle={() => toggleExpand(entry.id)}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Cursor Pagination Controls */}
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500">
              Page {cursorStack.length} {isFetching ? '• Updating…' : ''}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={cursorStack.length <= 1 || isFetching}
                onClick={() => setCursorStack((prev) => prev.slice(0, -1))}
                className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                ← Previous
              </button>
              <button
                type="button"
                disabled={!data?.hasMore || !data.nextCursor || isFetching}
                onClick={() => {
                  if (data?.nextCursor) {
                    setCursorStack((prev) => [...prev, data.nextCursor]);
                  }
                }}
                className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Next →
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function AuditLogRowItem({
  entry,
  displayTz,
  isExpanded,
  onToggle,
}: {
  entry: AuditLogDto;
  displayTz: string;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <tr className="hover:bg-slate-50/70">
        <td className="whitespace-nowrap px-4 py-3 text-slate-600">
          {formatDateTimeInTz(entry.createdAt, displayTz)}
        </td>
        <td className="px-4 py-3">
          <div className="flex flex-col gap-1">
            <span
              className={`inline-flex w-fit rounded-full border px-2 py-0.5 text-[10px] font-semibold ${ENTITY_BADGE_STYLES[entry.entityType]}`}
            >
              {entry.entityType}
            </span>
            {entry.entityType === 'CLAIM' ? (
              <Link
                to={`/claims/${entry.entityId}`}
                className="font-mono text-[11px] text-sky-700 hover:underline"
              >
                {entry.entityId.slice(0, 18)}…
              </Link>
            ) : (
              <span className="font-mono text-[11px] text-slate-500">
                {entry.entityId.slice(0, 18)}…
              </span>
            )}
          </div>
        </td>
        <td className="px-4 py-3 font-mono font-semibold text-slate-900">{entry.action}</td>
        <td className="px-4 py-3">
          <ActorAttribution entry={entry} />
        </td>
        <td className="px-4 py-3 text-right">
          <button
            type="button"
            onClick={onToggle}
            className="cursor-pointer rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
          >
            {isExpanded ? 'Hide Changes' : 'View Changes'}
          </button>
        </td>
      </tr>
      {isExpanded && (
        <tr className="bg-slate-50/80">
          <td colSpan={5} className="px-4 py-3">
            <pre className="max-h-64 overflow-auto rounded-lg border border-slate-200 bg-white p-3 font-mono text-[11px] text-slate-800">
              {JSON.stringify(entry.changes, null, 2)}
            </pre>
          </td>
        </tr>
      )}
    </>
  );
}

function ActorAttribution({ entry }: { entry: AuditLogDto }) {
  if (entry.actorType === 'API_KEY') {
    return (
      <div>
        <span className="inline-flex rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-800">
          API KEY
        </span>
        <div className="mt-0.5 font-medium text-slate-800">
          {entry.actorApiKeyName ?? 'Partner API Key'}
        </div>
        {entry.actorApiKeyPrefix && (
          <div className="font-mono text-[10px] text-slate-400">{entry.actorApiKeyPrefix}…</div>
        )}
      </div>
    );
  }

  if (entry.actorType === 'SYSTEM') {
    return (
      <span className="inline-flex rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
        SYSTEM
      </span>
    );
  }

  return (
    <div>
      <div className="font-medium text-slate-800">{entry.actorUserName ?? 'User'}</div>
      {entry.actorUserEmail && (
        <div className="text-[11px] text-slate-400">{entry.actorUserEmail}</div>
      )}
    </div>
  );
}
