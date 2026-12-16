import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { getApiBaseUrl } from '../config';
import { useAuth } from '../context/AuthContext';
import { ApiError, apiFetch } from '../lib/api';
import { formatDateTimeInTz } from '../lib/claims';
import type { ApiKeyAccessLevel, ApiKeyDto } from '../types/api';

const createApiKeyFormSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120, 'Maximum 120 characters'),
  accessLevel: z.enum(['READ_ONLY', 'READ_WRITE']),
  rateLimitPerMin: z.coerce
    .number()
    .int('Must be a whole number')
    .min(1, 'Must be at least 1')
    .max(10000, 'Maximum 10,000 req/min'),
});

type CreateApiKeyFormInput = z.input<typeof createApiKeyFormSchema>;
type CreateApiKeyFormValues = z.output<typeof createApiKeyFormSchema>;

export function ApiKeysPage() {
  const { user, organisation } = useAuth();
  const queryClient = useQueryClient();
  const displayTz = user?.timezone ?? organisation?.timezone ?? 'Europe/London';
  const apiBase = getApiBaseUrl();

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [revealedKey, setRevealedKey] = useState<{ apiKey: ApiKeyDto; rawKey: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['api-keys'],
    queryFn: () => apiFetch<{ data: ApiKeyDto[] }>('/api/v1/api-keys'),
  });

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<CreateApiKeyFormInput, unknown, CreateApiKeyFormValues>({
    resolver: zodResolver(createApiKeyFormSchema),
    defaultValues: {
      name: '',
      accessLevel: 'READ_ONLY',
      rateLimitPerMin: 120,
    },
  });

  const createMutation = useMutation({
    mutationFn: (values: CreateApiKeyFormValues) =>
      apiFetch<{ apiKey: ApiKeyDto; rawKey: string }>('/api/v1/api-keys', {
        method: 'POST',
        body: values,
      }),
    onSuccess: (res) => {
      setFormError(null);
      setShowCreateModal(false);
      setRevealedKey(res);
      setCopied(false);
      reset({ name: '', accessLevel: 'READ_ONLY', rateLimitPerMin: 120 });
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : 'Failed to create API key.');
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (keyId: string) =>
      apiFetch<{ apiKey: ApiKeyDto }>(`/api/v1/api-keys/${keyId}/revoke`, {
        method: 'POST',
      }),
    onSuccess: () => {
      setActionError(null);
      setConfirmRevokeId(null);
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : 'Failed to revoke API key.');
    },
  });

  const handleCopyKey = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const keys = data?.data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Partner API Keys</h1>
          <p className="mt-1 text-sm text-slate-600">
            Generate scoped Bearer keys (<code className="font-mono text-xs">hc_live_*</code>) for{' '}
            <code className="font-mono text-xs">/public/v1/*</code> partner integrations. Raw keys are displayed once on
            creation and stored only as SHA-256 hashes.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <a
            href={`${apiBase}/docs`}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            Interactive API Docs (/docs) ↗
          </a>
          <a
            href={`${apiBase}/openapi.json`}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            OpenAPI 3.1 JSON ↗
          </a>
          <button
            type="button"
            onClick={() => {
              setFormError(null);
              setShowCreateModal(true);
            }}
            className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
          >
            + Create API Key
          </button>
        </div>
      </div>

      {actionError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {actionError}
        </div>
      )}

      {isLoading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Loading API keys…
        </div>
      ) : error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-700">
          {error instanceof Error ? error.message : 'Unable to load API keys.'}
        </div>
      ) : keys.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <p className="text-sm font-medium text-slate-700">No API keys created yet.</p>
          <p className="mt-1 text-xs text-slate-500">
            Create a READ_ONLY or READ_WRITE key to connect external claim submission or payment systems.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-2xs">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-3">Name &amp; Prefix</th>
                <th className="px-4 py-3">Scope</th>
                <th className="px-4 py-3">Rate Limit</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Last Used</th>
                <th className="px-4 py-3">Created</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {keys.map((key) => (
                <tr key={key.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-900">{key.name}</div>
                    <div className="font-mono text-xs text-slate-500">{key.keyPrefix}••••••••••••••••••••••••</div>
                  </td>
                  <td className="px-4 py-3">
                    <ScopeBadge level={key.accessLevel} />
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-slate-700">
                    {key.rateLimitPerMin}/min
                  </td>
                  <td className="px-4 py-3">
                    {key.isActive ? (
                      <span className="inline-flex rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-800">
                        Active
                      </span>
                    ) : (
                      <span className="inline-flex rounded-full bg-rose-100 px-2.5 py-0.5 text-xs font-semibold text-rose-800">
                        Revoked
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600">
                    {key.lastUsedAt ? formatDateTimeInTz(key.lastUsedAt, displayTz) : 'Never'}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600">
                    <div>{formatDateTimeInTz(key.createdAt, displayTz)}</div>
                    {key.createdByUserName && (
                      <div className="text-[11px] text-slate-400">by {key.createdByUserName}</div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {key.isActive ? (
                      confirmRevokeId === key.id ? (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={revokeMutation.isPending}
                            onClick={() => revokeMutation.mutate(key.id)}
                            className="cursor-pointer rounded-md bg-rose-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
                          >
                            Confirm Revoke
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRevokeId(null)}
                            className="cursor-pointer rounded-md border border-slate-300 px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmRevokeId(key.id)}
                          className="cursor-pointer rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                        >
                          Revoke
                        </button>
                      )
                    ) : (
                      <span className="text-xs text-slate-400">
                        {key.revokedAt ? `Revoked ${formatDateTimeInTz(key.revokedAt, displayTz)}` : 'Revoked'}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Create API Key Modal */}
      {showCreateModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-api-key-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl">
            <h2 id="create-api-key-title" className="text-lg font-semibold text-slate-900">
              Create Partner API Key
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              The generated key will be shown once immediately after creation.
            </p>

            {formError && (
              <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {formError}
              </div>
            )}

            <form
              onSubmit={(e) =>
                void handleSubmit((values) => {
                  setFormError(null);
                  createMutation.mutate(values);
                })(e)
              }
              className="mt-4 space-y-4"
              noValidate
            >
              <div>
                <label htmlFor="api-key-name" className="block text-xs font-medium text-slate-700">
                  Key Name
                </label>
                <input
                  id="api-key-name"
                  type="text"
                  placeholder="e.g. Broker Portal Sync"
                  className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  {...register('name')}
                />
                {errors.name && <p className="mt-1 text-xs text-red-600">{errors.name.message}</p>}
              </div>

              <div>
                <label htmlFor="api-key-scope" className="block text-xs font-medium text-slate-700">
                  Access Level
                </label>
                <select
                  id="api-key-scope"
                  className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                  {...register('accessLevel')}
                >
                  <option value="READ_ONLY">READ_ONLY — List and inspect claims only</option>
                  <option value="READ_WRITE">READ_WRITE — Read claims, submit PDFs, record payments</option>
                </select>
              </div>

              <div>
                <label htmlFor="api-key-rate-limit" className="block text-xs font-medium text-slate-700">
                  Rate Limit (requests per minute)
                </label>
                <input
                  id="api-key-rate-limit"
                  type="number"
                  min={1}
                  max={10000}
                  className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  {...register('rateLimitPerMin')}
                />
                {errors.rateLimitPerMin && (
                  <p className="mt-1 text-xs text-red-600">{errors.rateLimitPerMin.message}</p>
                )}
              </div>

              <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={createMutation.isPending}
                  className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  {createMutation.isPending ? 'Creating…' : 'Create Key'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* One-Time Raw Key Reveal Modal */}
      {revealedKey && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="reveal-api-key-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4"
        >
          <div className="w-full max-w-lg rounded-xl border border-amber-200 bg-white p-6 shadow-xl">
            <h2 id="reveal-api-key-title" className="text-lg font-semibold text-slate-900">
              API Key Created — Copy Now
            </h2>
            <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
              <strong>Important:</strong> This is the only time the full key will be displayed. Store it securely now.
              Only a SHA-256 hash is persisted on the server.
            </div>

            <div className="mt-4">
              <div className="text-xs font-medium text-slate-600">
                {revealedKey.apiKey.name} ({revealedKey.apiKey.accessLevel})
              </div>
              <div className="mt-1.5 flex items-center gap-2">
                <code
                  data-testid="revealed-api-key"
                  className="flex-1 overflow-x-auto rounded-lg border border-slate-300 bg-slate-50 px-3 py-2.5 font-mono text-xs text-slate-900 select-all"
                >
                  {revealedKey.rawKey}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyKey(revealedKey.rawKey)}
                  className="cursor-pointer rounded-lg bg-slate-900 px-3.5 py-2.5 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  {copied ? 'Copied!' : 'Copy'}
                </button>
              </div>
            </div>

            <div className="mt-4 rounded-lg bg-slate-50 p-3 font-mono text-[11px] text-slate-700">
              Authorization: Bearer {revealedKey.rawKey}
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setRevealedKey(null)}
                className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
              >
                I have stored this key
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ScopeBadge({ level }: { level: ApiKeyAccessLevel }) {
  return (
    <span
      className={`inline-flex rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
        level === 'READ_WRITE'
          ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
          : 'border-slate-200 bg-slate-100 text-slate-700'
      }`}
    >
      {level}
    </span>
  );
}
