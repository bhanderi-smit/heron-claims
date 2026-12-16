import { useQuery } from '@tanstack/react-query';
import { Link, Outlet, useLocation } from 'react-router';
import { getApiBaseUrl } from './config';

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
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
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
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Heron Claims</h1>
        <p className="mt-1 text-sm text-slate-600">
          Multi-tenant property insurance claims management platform. Infrastructure foundation (M1.1 + M1.2) is active.
        </p>
      </div>
      <StatusCard />
    </div>
  );
}

export function ClaimsPlaceholderView() {
  return (
    <div className="flex flex-col gap-6">
      <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Claims Workspace</h1>
        <p className="mt-1 text-sm text-slate-600">
          SPA deep-link routing via <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">createBrowserRouter</code>{' '}
          is active. Authentication, policies, and claims workflows will be enabled in Milestones M2–M5.
        </p>
      </section>
      <StatusCard />
    </div>
  );
}

export function RootLayout() {
  const location = useLocation();
  const isOverview = location.pathname === '/';
  const isClaims = location.pathname.startsWith('/claims');

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900 antialiased">
      <header className="bg-slate-900 text-white shadow-xs">
        <div className="mx-auto flex w-full max-w-5xl items-center justify-between px-6 py-3.5">
          <Link to="/" className="text-base font-bold tracking-tight text-white">
            Heron Claims
          </Link>
          <nav className="flex items-center gap-2" aria-label="Primary">
            <Link
              to="/"
              className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                isOverview ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
            >
              Overview
            </Link>
            <Link
              to="/claims"
              className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                isClaims ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
            >
              Claims
            </Link>
          </nav>
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-8">
        <Outlet />
      </main>
    </div>
  );
}
