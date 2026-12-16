import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { useAuth } from '../context/AuthContext';
import { ApiError, apiFetch } from '../lib/api';
import { getSupportedTimezones } from '../lib/timezones';
import type { OrganisationDto } from '../types/api';

const orgSettingsSchema = z.object({
  name: z.string().trim().min(1, 'Organisation name is required').max(150),
  timezone: z.string().trim().min(1, 'Timezone is required').max(64),
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, 'Must be a 3-letter ISO currency code (e.g. GBP, USD, EUR)'),
  acknowledgementBusinessDays: z
    .number({ invalid_type_error: 'Enter a whole number between 1 and 60' })
    .int('Must be a whole number')
    .min(1, 'Minimum is 1 business day')
    .max(60, 'Maximum is 60 business days'),
});

type OrgSettingsValues = z.infer<typeof orgSettingsSchema>;

export function OrgSettingsPage() {
  const { setOrganisation } = useAuth();
  const queryClient = useQueryClient();
  const timezones = useMemo(() => getSupportedTimezones(), []);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['organisation'],
    queryFn: () => apiFetch<{ organisation: OrganisationDto }>('/api/v1/organisation'),
  });

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isDirty },
  } = useForm<OrgSettingsValues>({
    resolver: zodResolver(orgSettingsSchema),
    defaultValues: {
      name: '',
      timezone: 'Europe/London',
      currency: 'GBP',
      acknowledgementBusinessDays: 5,
    },
  });

  useEffect(() => {
    if (data?.organisation) {
      reset({
        name: data.organisation.name,
        timezone: data.organisation.timezone,
        currency: data.organisation.currency,
        acknowledgementBusinessDays: data.organisation.acknowledgementBusinessDays,
      });
    }
  }, [data, reset]);

  const mutation = useMutation({
    mutationFn: (values: OrgSettingsValues) =>
      apiFetch<{ organisation: OrganisationDto }>('/api/v1/organisation', {
        method: 'PATCH',
        body: values,
      }),
    onSuccess: (res) => {
      setOrganisation(res.organisation);
      queryClient.setQueryData(['organisation'], res);
      reset({
        name: res.organisation.name,
        timezone: res.organisation.timezone,
        currency: res.organisation.currency,
        acknowledgementBusinessDays: res.organisation.acknowledgementBusinessDays,
      });
      setStatusMessage({
        type: 'success',
        text: 'Organisation settings saved and recorded in the audit log.',
      });
    },
    onError: (err) => {
      setStatusMessage({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Failed to update organisation settings.',
      });
    },
  });

  const onSubmit = (values: OrgSettingsValues) => {
    setStatusMessage(null);
    mutation.mutate(values);
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Organisation Settings</h1>
        <p className="mt-1 text-sm text-slate-600">
          Configure your insurer&apos;s timezone, settlement currency, and regulated claim acknowledgement SLA window.
        </p>
      </div>

      {isLoading && <p className="text-sm text-slate-500">Loading organisation settings…</p>}
      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error instanceof Error ? error.message : 'Unable to load organisation settings.'}
        </div>
      )}

      {data?.organisation && (
        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-2xs">
          {statusMessage && (
            <div
              role="status"
              className={`mb-5 rounded-lg border px-4 py-3 text-sm ${
                statusMessage.type === 'success'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-red-200 bg-red-50 text-red-700'
              }`}
            >
              {statusMessage.text}
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(onSubmit)(e)} className="space-y-5" noValidate>
            <div>
              <label htmlFor="org-name" className="block text-sm font-medium text-slate-700">
                Organisation Name
              </label>
              <input
                id="org-name"
                type="text"
                className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
                {...register('name')}
              />
              {errors.name && <p className="mt-1 text-xs text-red-600">{errors.name.message}</p>}
            </div>

            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              <div>
                <label htmlFor="org-timezone" className="block text-sm font-medium text-slate-700">
                  Organisation Timezone (IANA)
                </label>
                <select
                  id="org-timezone"
                  className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
                  {...register('timezone')}
                >
                  {timezones.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
                {errors.timezone && <p className="mt-1 text-xs text-red-600">{errors.timezone.message}</p>}
                <p className="mt-1 text-xs text-slate-500">
                  Used for claim acknowledgement deadlines and monthly report boundaries.
                </p>
              </div>

              <div>
                <label htmlFor="org-currency" className="block text-sm font-medium text-slate-700">
                  Currency (ISO 4217)
                </label>
                <input
                  id="org-currency"
                  type="text"
                  maxLength={3}
                  placeholder="GBP"
                  className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 uppercase focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
                  {...register('currency')}
                />
                {errors.currency && <p className="mt-1 text-xs text-red-600">{errors.currency.message}</p>}
              </div>
            </div>

            <div>
              <label htmlFor="org-ack-days" className="block text-sm font-medium text-slate-700">
                Acknowledgement SLA (Business Days)
              </label>
              <input
                id="org-ack-days"
                type="number"
                min={1}
                max={60}
                step={1}
                className="mt-1 block w-40 rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 focus:outline-none"
                {...register('acknowledgementBusinessDays', { valueAsNumber: true })}
              />
              {errors.acknowledgementBusinessDays && (
                <p className="mt-1 text-xs text-red-600">{errors.acknowledgementBusinessDays.message}</p>
              )}
              <p className="mt-1 text-xs text-slate-500">
                Allowed range: 1 to 60 business days (Monday–Friday). Changes apply to newly received claims.
              </p>
            </div>

            <div className="flex items-center justify-between border-t border-slate-100 pt-4">
              <span className="text-xs text-slate-500">
                Slug: <code className="rounded bg-slate-100 px-1.5 py-0.5">{data.organisation.slug}</code>
              </span>
              <button
                type="submit"
                disabled={mutation.isPending || !isDirty}
                className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-default disabled:opacity-50"
              >
                {mutation.isPending ? 'Saving…' : 'Save Settings'}
              </button>
            </div>
          </form>
        </section>
      )}
    </div>
  );
}
