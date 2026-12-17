import { Link } from 'react-router';
import { useAuth } from './context/AuthContext';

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
    </div>
  );
}
