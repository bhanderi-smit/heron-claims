import { zodResolver } from '@hookform/resolvers/zod';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { useAuth } from '../context/AuthContext';
import { ApiError, apiFetch } from '../lib/api';
import { formatCurrencyAmount } from '../lib/timezones';
import type { CoverType, PaginatedPoliciesResponse, PolicyDto } from '../types/api';

const MONEY_REGEX = /^\d+(?:\.\d{1,2})?$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const createPolicyFormSchema = z.object({
  policyNumber: z.string().trim().min(1, 'Policy number is required').max(64),
  policyholderName: z.string().trim().min(1, 'Policyholder name is required').max(200),
  policyholderDob: z.string().regex(DATE_REGEX, 'Select a valid date of birth (YYYY-MM-DD)'),
  coverType: z.enum(['HOME', 'CONTENTS', 'LANDLORD']),
  excessAmount: z
    .string()
    .trim()
    .regex(MONEY_REGEX, 'Enter a valid non-negative amount (up to 2 decimal places)'),
});

type CreatePolicyFormValues = z.infer<typeof createPolicyFormSchema>;

const editPolicyFormSchema = z.object({
  policyNumber: z.string().trim().min(1, 'Policy number is required').max(64),
  policyholderName: z.string().trim().min(1, 'Policyholder name is required').max(200),
  policyholderDob: z
    .string()
    .refine((v) => v === '' || DATE_REGEX.test(v), 'Enter a valid date (YYYY-MM-DD) or leave blank'),
  coverType: z.enum(['HOME', 'CONTENTS', 'LANDLORD']),
  excessAmount: z
    .string()
    .trim()
    .regex(MONEY_REGEX, 'Enter a valid non-negative amount (up to 2 decimal places)'),
});

type EditPolicyFormValues = z.infer<typeof editPolicyFormSchema>;

const COVER_LABELS: Record<CoverType, string> = {
  HOME: 'Home',
  CONTENTS: 'Contents',
  LANDLORD: 'Landlord',
};

const COVER_STYLES: Record<CoverType, string> = {
  HOME: 'bg-sky-100 text-sky-800',
  CONTENTS: 'bg-violet-100 text-violet-800',
  LANDLORD: 'bg-teal-100 text-teal-800',
};

export function PoliciesPage() {
  const { user, organisation } = useAuth();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState('');
  const [coverFilter, setCoverFilter] = useState<string>('');
  const [showCreate, setShowCreate] = useState(false);
  const [viewingPolicy, setViewingPolicy] = useState<PolicyDto | null>(null);
  const [editingPolicy, setEditingPolicy] = useState<PolicyDto | null>(null);
  const [policyNotice, setPolicyNotice] = useState<string | null>(null);

  const canWritePolicies = user?.role === 'HANDLER' || user?.role === 'ADMIN';
  const isHandler = user?.role === 'HANDLER';
  const currency = organisation?.currency ?? 'GBP';

  const {
    data,
    isLoading,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    queryKey: ['policies', search.trim(), coverFilter],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '25' });
      if (search.trim()) params.set('q', search.trim());
      if (coverFilter) params.set('coverType', coverFilter);
      if (pageParam) params.set('cursor', pageParam);
      return apiFetch<PaginatedPoliciesResponse>(`/api/v1/policies?${params.toString()}`);
    },
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
  });

  const policies = data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Policies</h1>
          <p className="mt-1 text-sm text-slate-600">
            {isHandler
              ? 'Manage policies for your organisation. Policyholder dates of birth are write-only and hidden once saved.'
              : user?.role === 'ADJUSTER'
                ? 'Read-only policy directory with policyholder dates of birth visible for identity verification.'
                : 'Manage policies, cover types, excesses, and policyholder dates of birth.'}
          </p>
        </div>

        {canWritePolicies && (
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800"
          >
            New Policy
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search policy number or policyholder…"
          aria-label="Search policies"
          className="w-full max-w-sm rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
        />
        <select
          value={coverFilter}
          onChange={(e) => setCoverFilter(e.target.value)}
          aria-label="Filter by cover type"
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
        >
          <option value="">All cover types</option>
          <option value="HOME">Home</option>
          <option value="CONTENTS">Contents</option>
          <option value="LANDLORD">Landlord</option>
        </select>
      </div>

      {policyNotice && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
        >
          <span>{policyNotice}</span>
          <button
            type="button"
            onClick={() => setPolicyNotice(null)}
            className="cursor-pointer rounded px-2 py-0.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-100"
          >
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error instanceof Error ? error.message : 'Failed to load policies.'}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold tracking-wider text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-3">Policy Number</th>
                <th className="px-4 py-3">Policyholder</th>
                <th className="px-4 py-3">Date of Birth</th>
                <th className="px-4 py-3">Cover Type</th>
                <th className="px-4 py-3">Excess</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {isLoading && (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    Loading policies…
                  </td>
                </tr>
              )}
              {!isLoading && policies.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                    No policies found.
                  </td>
                </tr>
              )}
              {policies.map((p) => (
                <tr key={p.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-3 font-mono text-xs font-semibold text-slate-900">{p.policyNumber}</td>
                  <td className="px-4 py-3 font-medium text-slate-900">{p.policyholderName}</td>
                  <td className="px-4 py-3">
                    {p.policyholderDob ? (
                      <span className="font-mono text-xs text-slate-800">{p.policyholderDob}</span>
                    ) : (
                      <span
                        title="Hidden for Handler role (write-only)"
                        className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-500"
                      >
                        {p.policyholderDobMasked}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ${COVER_STYLES[p.coverType]}`}
                    >
                      {COVER_LABELS[p.coverType]}
                    </span>
                  </td>
                  <td className="px-4 py-3 font-medium text-slate-800">
                    {formatCurrencyAmount(p.excessAmount, currency)}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="inline-flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setViewingPolicy(p)}
                        className="cursor-pointer rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
                      >
                        View
                      </button>
                      {canWritePolicies && (
                        <button
                          type="button"
                          onClick={() => setEditingPolicy(p)}
                          className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-900 transition hover:bg-slate-100"
                        >
                          Edit
                        </button>
                      )}
                    </div>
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
              {isFetchingNextPage ? 'Loading more…' : 'Load more policies'}
            </button>
          </div>
        )}
      </div>

      {showCreate && (
        <CreatePolicyModal
          currency={currency}
          onClose={() => setShowCreate(false)}
          onCreated={(created) => {
            setShowCreate(false);
            setPolicyNotice(`Policy ${created.policyNumber} created successfully.`);
            void queryClient.invalidateQueries({ queryKey: ['policies'] });
          }}
        />
      )}

      {editingPolicy && (
        <EditPolicyModal
          policy={editingPolicy}
          isHandler={isHandler}
          currency={currency}
          onClose={() => setEditingPolicy(null)}
          onUpdated={(updated) => {
            setEditingPolicy(null);
            setPolicyNotice(`Policy ${updated.policyNumber} updated successfully.`);
            void queryClient.invalidateQueries({ queryKey: ['policies'] });
          }}
        />
      )}

      {viewingPolicy && (
        <PolicyDetailModal
          policy={viewingPolicy}
          currency={currency}
          onClose={() => setViewingPolicy(null)}
        />
      )}
    </div>
  );
}

function CreatePolicyModal({
  currency,
  onClose,
  onCreated,
}: {
  currency: string;
  onClose: () => void;
  onCreated: (policy: PolicyDto) => void;
}) {
  const [serverError, setServerError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<CreatePolicyFormValues>({
    resolver: zodResolver(createPolicyFormSchema),
    defaultValues: {
      policyNumber: '',
      policyholderName: '',
      policyholderDob: '',
      coverType: 'HOME',
      excessAmount: '250.00',
    },
  });

  const mutation = useMutation({
    mutationFn: (values: CreatePolicyFormValues) =>
      apiFetch<{ policy: PolicyDto }>('/api/v1/policies', {
        method: 'POST',
        body: values,
      }),
    onSuccess: (res) => onCreated(res.policy),
    onError: (err) => {
      setServerError(err instanceof ApiError ? err.message : 'Failed to create policy.');
    },
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl" role="dialog" aria-label="New Policy">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-bold text-slate-900">Create Policy</h2>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-md px-2 py-1 text-sm text-slate-500 hover:bg-slate-100"
          >
            Close
          </button>
        </div>

        {serverError && (
          <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {serverError}
          </div>
        )}

        <form
          onSubmit={(e) =>
            void handleSubmit((values) => {
              setServerError(null);
              mutation.mutate(values);
            })(e)
          }
          className="space-y-4"
          noValidate
        >
          <div>
            <label htmlFor="create-policy-number" className="block text-sm font-medium text-slate-700">
              Policy Number
            </label>
            <input
              id="create-policy-number"
              type="text"
              placeholder="HH-4482190"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('policyNumber')}
            />
            {errors.policyNumber && <p className="mt-1 text-xs text-red-600">{errors.policyNumber.message}</p>}
          </div>

          <div>
            <label htmlFor="create-policy-holder" className="block text-sm font-medium text-slate-700">
              Policyholder Name
            </label>
            <input
              id="create-policy-holder"
              type="text"
              placeholder="Margaret Ellis"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('policyholderName')}
            />
            {errors.policyholderName && (
              <p className="mt-1 text-xs text-red-600">{errors.policyholderName.message}</p>
            )}
          </div>

          <div>
            <label htmlFor="create-policy-dob" className="block text-sm font-medium text-slate-700">
              Policyholder Date of Birth
            </label>
            <input
              id="create-policy-dob"
              type="date"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('policyholderDob')}
            />
            {errors.policyholderDob && (
              <p className="mt-1 text-xs text-red-600">{errors.policyholderDob.message}</p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="create-policy-cover" className="block text-sm font-medium text-slate-700">
                Cover Type
              </label>
              <select
                id="create-policy-cover"
                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                {...register('coverType')}
              >
                <option value="HOME">Home</option>
                <option value="CONTENTS">Contents</option>
                <option value="LANDLORD">Landlord</option>
              </select>
            </div>

            <div>
              <label htmlFor="create-policy-excess" className="block text-sm font-medium text-slate-700">
                Excess ({currency})
              </label>
              <input
                id="create-policy-excess"
                type="text"
                inputMode="decimal"
                placeholder="250.00"
                className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                {...register('excessAmount')}
              />
              {errors.excessAmount && <p className="mt-1 text-xs text-red-600">{errors.excessAmount.message}</p>}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={mutation.isPending}
              className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {mutation.isPending ? 'Creating…' : 'Create Policy'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function EditPolicyModal({
  policy,
  isHandler,
  currency,
  onClose,
  onUpdated,
}: {
  policy: PolicyDto;
  isHandler: boolean;
  currency: string;
  onClose: () => void;
  onUpdated: (policy: PolicyDto) => void;
}) {
  const [serverError, setServerError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<EditPolicyFormValues>({
    resolver: zodResolver(editPolicyFormSchema),
    defaultValues: {
      policyNumber: policy.policyNumber,
      policyholderName: policy.policyholderName,
      // E1: Handlers never receive stored DOB; start blank so saving other fields preserves existing DOB
      policyholderDob: isHandler ? '' : (policy.policyholderDob ?? ''),
      coverType: policy.coverType,
      excessAmount: policy.excessAmount,
    },
  });

  const mutation = useMutation({
    mutationFn: (values: EditPolicyFormValues) => {
      const payload: Record<string, unknown> = {
        policyNumber: values.policyNumber,
        policyholderName: values.policyholderName,
        coverType: values.coverType,
        excessAmount: values.excessAmount,
      };
      // Only send policyholderDob when a non-empty date is explicitly entered
      if (values.policyholderDob.trim().length > 0) {
        payload.policyholderDob = values.policyholderDob.trim();
      }
      return apiFetch<{ policy: PolicyDto }>(`/api/v1/policies/${policy.id}`, {
        method: 'PATCH',
        body: payload,
      });
    },
    onSuccess: (res) => onUpdated(res.policy),
    onError: (err) => {
      setServerError(err instanceof ApiError ? err.message : 'Failed to update policy.');
    },
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl" role="dialog" aria-label="Edit Policy">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-bold text-slate-900">Edit Policy</h2>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-md px-2 py-1 text-sm text-slate-500 hover:bg-slate-100"
          >
            Close
          </button>
        </div>

        {serverError && (
          <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {serverError}
          </div>
        )}

        <form
          onSubmit={(e) =>
            void handleSubmit((values) => {
              setServerError(null);
              mutation.mutate(values);
            })(e)
          }
          className="space-y-4"
          noValidate
        >
          <div>
            <label htmlFor="edit-policy-number" className="block text-sm font-medium text-slate-700">
              Policy Number
            </label>
            <input
              id="edit-policy-number"
              type="text"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('policyNumber')}
            />
            {errors.policyNumber && <p className="mt-1 text-xs text-red-600">{errors.policyNumber.message}</p>}
          </div>

          <div>
            <label htmlFor="edit-policy-holder" className="block text-sm font-medium text-slate-700">
              Policyholder Name
            </label>
            <input
              id="edit-policy-holder"
              type="text"
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('policyholderName')}
            />
            {errors.policyholderName && (
              <p className="mt-1 text-xs text-red-600">{errors.policyholderName.message}</p>
            )}
          </div>

          <div>
            <label htmlFor="edit-policy-dob" className="block text-sm font-medium text-slate-700">
              {isHandler ? 'Replace Date of Birth (optional)' : 'Policyholder Date of Birth'}
            </label>
            {isHandler && (
              <p className="mt-1 rounded-md bg-slate-100 px-2.5 py-1.5 text-xs text-slate-600">
                Stored DOB is hidden (<span className="font-mono">{policy.policyholderDobMasked}</span>). Leave blank
                below to keep the existing date of birth unchanged.
              </p>
            )}
            <input
              id="edit-policy-dob"
              type="date"
              className="mt-1.5 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              {...register('policyholderDob')}
            />
            {errors.policyholderDob && (
              <p className="mt-1 text-xs text-red-600">{errors.policyholderDob.message}</p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="edit-policy-cover" className="block text-sm font-medium text-slate-700">
                Cover Type
              </label>
              <select
                id="edit-policy-cover"
                className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                {...register('coverType')}
              >
                <option value="HOME">Home</option>
                <option value="CONTENTS">Contents</option>
                <option value="LANDLORD">Landlord</option>
              </select>
            </div>

            <div>
              <label htmlFor="edit-policy-excess" className="block text-sm font-medium text-slate-700">
                Excess ({currency})
              </label>
              <input
                id="edit-policy-excess"
                type="text"
                inputMode="decimal"
                className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                {...register('excessAmount')}
              />
              {errors.excessAmount && <p className="mt-1 text-xs text-red-600">{errors.excessAmount.message}</p>}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={mutation.isPending}
              className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {mutation.isPending ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function PolicyDetailModal({
  policy,
  currency,
  onClose,
}: {
  policy: PolicyDto;
  currency: string;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl" role="dialog" aria-label="Policy Details">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-bold text-slate-900">Policy {policy.policyNumber}</h2>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-md px-2 py-1 text-sm text-slate-500 hover:bg-slate-100"
          >
            Close
          </button>
        </div>

        <dl className="space-y-3 text-sm">
          <div className="flex justify-between border-b border-slate-100 pb-2">
            <dt className="text-slate-500">Policyholder</dt>
            <dd className="font-medium text-slate-900">{policy.policyholderName}</dd>
          </div>
          <div className="flex justify-between border-b border-slate-100 pb-2">
            <dt className="text-slate-500">Date of Birth</dt>
            <dd className="font-mono text-slate-900">
              {policy.policyholderDob ?? (
                <span className="text-slate-500">{policy.policyholderDobMasked} (write-only)</span>
              )}
            </dd>
          </div>
          <div className="flex justify-between border-b border-slate-100 pb-2">
            <dt className="text-slate-500">Cover Type</dt>
            <dd className="font-medium text-slate-900">{COVER_LABELS[policy.coverType]}</dd>
          </div>
          <div className="flex justify-between border-b border-slate-100 pb-2">
            <dt className="text-slate-500">Excess</dt>
            <dd className="font-medium text-slate-900">{formatCurrencyAmount(policy.excessAmount, currency)}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-slate-500">Last Updated</dt>
            <dd className="text-slate-600">{new Date(policy.updatedAt).toLocaleString()}</dd>
          </div>
        </dl>

        <div className="mt-6 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
