import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { WebhookDeliveryLogPanel } from '../components/WebhookDeliveryLogPanel';
import { useAuth } from '../context/AuthContext';
import { ApiError, apiFetch } from '../lib/api';
import { formatDateTimeInTz } from '../lib/claims';
import type { WebhookDto, WebhookEvent } from '../types/api';

const ALL_WEBHOOK_EVENTS: Array<{ value: WebhookEvent; label: string; description: string }> = [
  {
    value: 'claim.status_changed',
    label: 'claim.status_changed',
    description: 'Fires on every workflow state transition (acknowledged, denied, info requested, approved, partly paid, settled).',
  },
  {
    value: 'claim.approved',
    label: 'claim.approved',
    description: 'Fires when a claim receives all required approvals and snapshots its excess and payable amount.',
  },
  {
    value: 'claim.payment_recorded',
    label: 'claim.payment_recorded',
    description: 'Fires whenever a payment is recorded via the App or Public Partner API.',
  },
];

export function WebhooksPage() {
  const { user, organisation } = useAuth();
  const queryClient = useQueryClient();
  const displayTz = user?.timezone ?? organisation?.timezone ?? 'Europe/London';

  const [modalMode, setModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingWebhook, setEditingWebhook] = useState<WebhookDto | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [selectedEvents, setSelectedEvents] = useState<WebhookEvent[]>([
    'claim.status_changed',
    'claim.approved',
    'claim.payment_recorded',
  ]);
  const [isActiveInput, setIsActiveInput] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedWebhookId, setExpandedWebhookId] = useState<string | null>(null);

  const [revealedSecret, setRevealedSecret] = useState<{
    webhook: WebhookDto;
    signingSecret: string;
  } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const { data, isLoading, error } = useQuery({
    queryKey: ['webhooks'],
    queryFn: () => apiFetch<{ data: WebhookDto[] }>('/api/v1/webhooks'),
  });

  const openCreateModal = () => {
    setModalMode('create');
    setEditingWebhook(null);
    setUrlInput('');
    setSelectedEvents(['claim.status_changed', 'claim.approved', 'claim.payment_recorded']);
    setIsActiveInput(true);
    setFormError(null);
  };

  const openEditModal = (wh: WebhookDto) => {
    setModalMode('edit');
    setEditingWebhook(wh);
    setUrlInput(wh.url);
    setSelectedEvents([...wh.events]);
    setIsActiveInput(wh.isActive);
    setFormError(null);
  };

  const toggleEvent = (ev: WebhookEvent) => {
    setSelectedEvents((prev) =>
      prev.includes(ev) ? prev.filter((item) => item !== ev) : [...prev, ev],
    );
  };

  const createMutation = useMutation({
    mutationFn: (payload: { url: string; events: WebhookEvent[]; isActive: boolean }) =>
      apiFetch<{ webhook: WebhookDto; signingSecret: string }>('/api/v1/webhooks', {
        method: 'POST',
        body: payload,
      }),
    onSuccess: (res) => {
      setFormError(null);
      setModalMode(null);
      setRevealedSecret(res);
      setCopiedSecret(false);
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : 'Failed to create webhook.');
    },
  });

  const updateMutation = useMutation({
    mutationFn: (payload: {
      id: string;
      url?: string;
      events?: WebhookEvent[];
      isActive?: boolean;
    }) =>
      apiFetch<{ webhook: WebhookDto }>(`/api/v1/webhooks/${payload.id}`, {
        method: 'PATCH',
        body: {
          ...(payload.url !== undefined ? { url: payload.url } : {}),
          ...(payload.events !== undefined ? { events: payload.events } : {}),
          ...(payload.isActive !== undefined ? { isActive: payload.isActive } : {}),
        },
      }),
    onSuccess: () => {
      setFormError(null);
      setActionError(null);
      setModalMode(null);
      setEditingWebhook(null);
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
    },
    onError: (err) => {
      const msg = err instanceof ApiError ? err.message : 'Failed to update webhook.';
      if (modalMode) {
        setFormError(msg);
      } else {
        setActionError(msg);
      }
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ deleted: boolean }>(`/api/v1/webhooks/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: (_res, deletedId) => {
      setActionError(null);
      setConfirmDeleteId(null);
      if (expandedWebhookId === deletedId) {
        setExpandedWebhookId(null);
      }
      void queryClient.invalidateQueries({ queryKey: ['webhooks'] });
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : 'Failed to delete webhook.');
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedUrl = urlInput.trim();
    if (!trimmedUrl) {
      setFormError('Webhook URL is required.');
      return;
    }
    if (selectedEvents.length === 0) {
      setFormError('Select at least one webhook event.');
      return;
    }

    if (modalMode === 'create') {
      createMutation.mutate({
        url: trimmedUrl,
        events: selectedEvents,
        isActive: isActiveInput,
      });
    } else if (modalMode === 'edit' && editingWebhook) {
      updateMutation.mutate({
        id: editingWebhook.id,
        url: trimmedUrl,
        events: selectedEvents,
        isActive: isActiveInput,
      });
    }
  };

  const handleCopySecret = async (secret: string) => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopiedSecret(true);
    } catch {
      setCopiedSecret(false);
    }
  };

  const webhooks = data?.data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Webhooks</h1>
          <p className="mt-1 text-sm text-slate-600">
            Configure SSRF-validated outbound HTTP endpoints signed with{' '}
            <code className="font-mono text-xs">X-Heron-Signature: sha256=&lt;hmac&gt;</code> and 5-attempt
            exponential backoff (5s, 30s, 2m, 10m, 30m).
          </p>
        </div>

        <button
          type="button"
          onClick={openCreateModal}
          className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
        >
          + Add Webhook
        </button>
      </div>

      {actionError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {actionError}
        </div>
      )}

      {isLoading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Loading webhooks…
        </div>
      ) : error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-700">
          {error instanceof Error ? error.message : 'Unable to load webhooks.'}
        </div>
      ) : webhooks.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <p className="text-sm font-medium text-slate-700">No webhooks configured yet.</p>
          <p className="mt-1 text-xs text-slate-500">
            Add an endpoint to receive real-time HMAC-signed notifications for status changes, approvals, and payments.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-2xs">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-3">Endpoint URL</th>
                <th className="px-4 py-3">Subscribed Events</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Created</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {webhooks.map((wh) => {
                const isDeliveriesOpen = expandedWebhookId === wh.id;
                return (
                  <Fragment key={wh.id}>
                    <tr className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <div className="max-w-md break-all font-mono text-xs font-medium text-slate-900">
                          {wh.url}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                          Secret: {wh.secretHint}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1.5">
                          {wh.events.map((ev) => (
                            <span
                              key={ev}
                              className="inline-flex rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700"
                            >
                              {ev}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {wh.isActive ? (
                          <span className="inline-flex rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-800">
                            Active
                          </span>
                        ) : (
                          <span className="inline-flex rounded-full bg-slate-200 px-2.5 py-0.5 text-xs font-semibold text-slate-700">
                            Paused
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600">
                        <div>{formatDateTimeInTz(wh.createdAt, displayTz)}</div>
                        {wh.createdByUserName && (
                          <div className="text-[11px] text-slate-400">by {wh.createdByUserName}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            aria-expanded={isDeliveriesOpen}
                            onClick={() => setExpandedWebhookId(isDeliveriesOpen ? null : wh.id)}
                            className={`cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                              isDeliveriesOpen
                                ? 'border-indigo-300 bg-indigo-50 text-indigo-800'
                                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            {isDeliveriesOpen ? 'Hide Deliveries' : 'Deliveries'}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              updateMutation.mutate({ id: wh.id, isActive: !wh.isActive })
                            }
                            disabled={updateMutation.isPending}
                            className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            {wh.isActive ? 'Pause' : 'Enable'}
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditModal(wh)}
                            className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            Edit
                          </button>
                          {confirmDeleteId === wh.id ? (
                            <>
                              <button
                                type="button"
                                disabled={deleteMutation.isPending}
                                onClick={() => deleteMutation.mutate(wh.id)}
                                className="cursor-pointer rounded-md bg-rose-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-800"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="cursor-pointer rounded-md border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(wh.id)}
                              className="cursor-pointer rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {isDeliveriesOpen && (
                      <tr>
                        <td colSpan={5} className="border-t border-slate-200 p-0">
                          <WebhookDeliveryLogPanel webhook={wh} displayTz={displayTz} />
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

      {/* Create / Edit Modal */}
      {modalMode && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="webhook-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
        >
          <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl">
            <h2 id="webhook-modal-title" className="text-lg font-semibold text-slate-900">
              {modalMode === 'create' ? 'Add Webhook Endpoint' : 'Edit Webhook Endpoint'}
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Only public <code className="font-mono">https://</code> or{' '}
              <code className="font-mono">http://</code> URLs are accepted; loopback, link-local, and private network
              targets are blocked by SSRF protection.
            </p>

            {formError && (
              <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {formError}
              </div>
            )}

            <form onSubmit={handleSubmit} className="mt-4 space-y-4" noValidate>
              <div>
                <label htmlFor="webhook-url" className="block text-xs font-medium text-slate-700">
                  Target URL
                </label>
                <input
                  id="webhook-url"
                  type="url"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="https://hooks.partner.example/heron-claims"
                  className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs"
                />
              </div>

              <fieldset>
                <legend className="text-xs font-medium text-slate-700">Events</legend>
                <div className="mt-2 space-y-2">
                  {ALL_WEBHOOK_EVENTS.map((ev) => (
                    <label
                      key={ev.value}
                      className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200 p-3 hover:bg-slate-50"
                    >
                      <input
                        type="checkbox"
                        checked={selectedEvents.includes(ev.value)}
                        onChange={() => toggleEvent(ev.value)}
                        className="mt-0.5 rounded border-slate-300"
                      />
                      <div>
                        <div className="font-mono text-xs font-semibold text-slate-900">{ev.label}</div>
                        <div className="text-[11px] text-slate-500">{ev.description}</div>
                      </div>
                    </label>
                  ))}
                </div>
              </fieldset>

              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700">
                <input
                  type="checkbox"
                  checked={isActiveInput}
                  onChange={(e) => setIsActiveInput(e.target.checked)}
                  className="rounded border-slate-300"
                />
                <span>Active (deliver events immediately)</span>
              </label>

              <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
                <button
                  type="button"
                  onClick={() => setModalMode(null)}
                  className="cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={createMutation.isPending || updateMutation.isPending}
                  className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  {createMutation.isPending || updateMutation.isPending
                    ? 'Saving…'
                    : modalMode === 'create'
                      ? 'Create Webhook'
                      : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* One-Time Signing Secret Reveal Modal */}
      {revealedSecret && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="reveal-secret-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4"
        >
          <div className="w-full max-w-lg rounded-xl border border-amber-200 bg-white p-6 shadow-xl">
            <h2 id="reveal-secret-title" className="text-lg font-semibold text-slate-900">
              Webhook Signing Secret — Copy Now
            </h2>
            <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
              <strong>Important:</strong> This signing secret is displayed once. Use it to verify the{' '}
              <code className="font-mono">X-Heron-Signature</code> header (HMAC-SHA256 over the raw JSON request body).
            </div>

            <div className="mt-4">
              <div className="font-mono text-xs text-slate-500">{revealedSecret.webhook.url}</div>
              <div className="mt-1.5 flex items-center gap-2">
                <code
                  data-testid="revealed-webhook-secret"
                  className="flex-1 overflow-x-auto rounded-lg border border-slate-300 bg-slate-50 px-3 py-2.5 font-mono text-xs text-slate-900 select-all"
                >
                  {revealedSecret.signingSecret}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopySecret(revealedSecret.signingSecret)}
                  className="cursor-pointer rounded-lg bg-slate-900 px-3.5 py-2.5 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  {copiedSecret ? 'Copied!' : 'Copy'}
                </button>
              </div>
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setRevealedSecret(null)}
                className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
