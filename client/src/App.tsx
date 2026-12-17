import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { getApiBaseUrl } from './config';
import { useAuth } from './context/AuthContext';

interface HealthReadyResponse {
  status: string;
  instanceId: string;
  checks: {
    mysql: 'ok' | 'error';
    redis: 'ok' | 'error';
    s3: 'ok' | 'error';
  };
}

async function fetchReadiness(): Promise<HealthReadyResponse> {
  const res = await fetch(`${getApiBaseUrl()}/health/ready`);
  if (!res.ok) {
    throw new Error(`Readiness probe returned HTTP ${res.status}`);
  }
  return (await res.json()) as HealthReadyResponse;
}

function StatusBadge({ value }: { value: string }) {
  const isOk = value === 'ok' || value === 'ready';
  return (
    <span
      className={`inline-flex w-fit items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${
        isOk ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-800'
      }`}
    >
      {value}
    </span>
  );
}

export function StatusCard() {
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['health', 'ready'],
    queryFn: fetchReadiness,
  });

  return (
    <section
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-2xs"
      aria-label="Platform Readiness"
    >
      <div className="mb-4 flex items-center justify-between gap-4">
        <h2 className="text-lg font-semibold text-slate-900">Platform Readiness</h2>
        <button
          type="button"
          className="cursor-pointer rounded-md bg-slate-900 px-3.5 py-1.5 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-default disabled:opacity-60"
          onClick={() => void refetch()}
          disabled={isFetching}
        >
          {isFetching ? 'Checking…' : 'Refresh'}
        </button>
      </div>

      {isLoading && <p className="text-sm text-slate-500">Checking backend readiness…</p>}
      {error && (
        <p className="text-sm font-medium text-red-700" role="alert">
          {error instanceof Error ? error.message : 'Unable to reach backend'}
        </p>
      )}
      {data && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          <div className="flex flex-col gap-1.5 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
            <span className="text-[11px] font-medium tracking-wider text-slate-500 uppercase">Status</span>
            <StatusBadge value={data.status} />
          </div>
          <div className="flex flex-col gap-1.5 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
            <span className="text-[11px] font-medium tracking-wider text-slate-500 uppercase">API Instance</span>
            <code className="text-sm font-semibold text-slate-800">{data.instanceId}</code>
          </div>
          <div className="flex flex-col gap-1.5 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
            <span className="text-[11px] font-medium tracking-wider text-slate-500 uppercase">MySQL 8.4</span>
            <StatusBadge value={data.checks.mysql} />
          </div>
          <div className="flex flex-col gap-1.5 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
            <span className="text-[11px] font-medium tracking-wider text-slate-500 uppercase">Redis 8</span>
            <StatusBadge value={data.checks.redis} />
          </div>
          <div className="flex flex-col gap-1.5 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
            <span className="text-[11px] font-medium tracking-wider text-slate-500 uppercase">S3 Storage</span>
            <StatusBadge value={data.checks.s3} />
          </div>
        </div>
      )}
    </section>
  );
}

export function HomeView() {
  const { user, organisation } = useAuth();

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">
          Welcome back{user ? `, ${user.fullName}` : ''}
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          {organisation
            ? `${organisation.name} • ${organisation.timezone} • ${organisation.currency} • ${organisation.acknowledgementBusinessDays} business-day acknowledgement SLA`
            : 'Multi-tenant property insurance claims management platform.'}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Link
          to="/claims"
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
        >
          <div className="text-sm font-semibold text-slate-900">Claims Workspace</div>
          <p className="mt-1 text-xs text-slate-600">
            Upload PDF claims, inspect local extraction confidence scores, and link policies.
          </p>
        </Link>

        <Link
          to="/policies"
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
        >
          <div className="text-sm font-semibold text-slate-900">Policies Directory</div>
          <p className="mt-1 text-xs text-slate-600">
            Browse policies, cover types, excesses, and role-enforced policyholder DOB privacy.
          </p>
        </Link>

        {user?.role === 'ADMIN' && (
          <>
            <Link
              to="/admin/reports"
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
            >
              <div className="text-sm font-semibold text-slate-900">Reports &amp; Analytics</div>
              <p className="mt-1 text-xs text-slate-600">
                Inspect monthly SLA compliance, approved payouts, loss breakdowns, and settlement speed.
              </p>
            </Link>

            <Link
              to="/admin/approval-rules"
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
            >
              <div className="text-sm font-semibold text-slate-900">Approval Rules</div>
              <p className="mt-1 text-xs text-slate-600">
                Define ordered routing conditions, approval thresholds, and auto-denial rules.
              </p>
            </Link>

            <Link
              to="/admin/api-keys"
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
            >
              <div className="text-sm font-semibold text-slate-900">Partner API Keys</div>
              <p className="mt-1 text-xs text-slate-600">
                Create scoped Bearer keys, inspect OpenAPI 3.1 docs, and revoke credentials.
              </p>
            </Link>

            <Link
              to="/admin/webhooks"
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
            >
              <div className="text-sm font-semibold text-slate-900">Webhooks</div>
              <p className="mt-1 text-xs text-slate-600">
                Manage HMAC-signed outbound webhooks, inspect delivery logs, and replay failed events.
              </p>
            </Link>

            <Link
              to="/admin/extraction-failures"
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
            >
              <div className="text-sm font-semibold text-slate-900">PDF Extraction Failures</div>
              <p className="mt-1 text-xs text-slate-600">
                Inspect failed local PDF extractions and re-queue documents for processing.
              </p>
            </Link>

            <Link
              to="/admin/audit-logs"
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
            >
              <div className="text-sm font-semibold text-slate-900">Audit History</div>
              <p className="mt-1 text-xs text-slate-600">
                Filter organisation-wide audit entries with User, API Key, and System attribution.
              </p>
            </Link>

            <Link
              to="/admin/users"
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
            >
              <div className="text-sm font-semibold text-slate-900">Users Management</div>
              <p className="mt-1 text-xs text-slate-600">
                Create and manage Handlers, Adjusters, and Admins for your organisation.
              </p>
            </Link>

            <Link
              to="/admin/settings"
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-slate-300"
            >
              <div className="text-sm font-semibold text-slate-900">Organisation Settings</div>
              <p className="mt-1 text-xs text-slate-600">
                Configure timezone, currency, and acknowledgement SLA business days.
              </p>
            </Link>
          </>
        )}
      </div>

      <StatusCard />
    </div>
  );
}
