import { Link, Outlet, useLocation, useNavigate } from 'react-router';
import { useAuth } from '../context/AuthContext';
import type { UserRole } from '../types/api';

const ROLE_STYLES: Record<UserRole, string> = {
  ADMIN: 'bg-indigo-500/20 text-indigo-200 border-indigo-400/30',
  ADJUSTER: 'bg-amber-500/20 text-amber-200 border-amber-400/30',
  HANDLER: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/30',
};

export function AppShell() {
  const { user, organisation, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  const handleLogout = () => {
    logout();
    void navigate('/login', { replace: true, state: null });
  };

  const navItems: Array<{ to: string; label: string; active: boolean }> = [
    { to: '/', label: 'Overview', active: location.pathname === '/' },
    { to: '/policies', label: 'Policies', active: location.pathname.startsWith('/policies') },
    { to: '/claims', label: 'Claims', active: location.pathname.startsWith('/claims') },
  ];

  if (user?.role === 'ADMIN') {
    navItems.push(
      {
        to: '/admin/approval-rules',
        label: 'Approval Rules',
        active: location.pathname.startsWith('/admin/approval-rules'),
      },
      { to: '/admin/users', label: 'Users', active: location.pathname.startsWith('/admin/users') },
      {
        to: '/admin/settings',
        label: 'Org Settings',
        active: location.pathname.startsWith('/admin/settings'),
      },
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900 antialiased">
      <header className="border-b border-slate-800 bg-slate-900 text-white shadow-xs">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-4 px-6 py-3">
          <div className="flex items-center gap-6">
            <Link to="/" className="flex items-center gap-2.5 text-base font-bold tracking-tight text-white">
              <span>Heron Claims</span>
              {organisation && (
                <span className="rounded-md bg-slate-800 px-2 py-0.5 text-xs font-medium text-slate-300">
                  {organisation.name}
                </span>
              )}
            </Link>

            <nav className="flex items-center gap-1" aria-label="Primary">
              {navItems.map((item) => (
                <Link
                  key={item.to}
                  to={item.to}
                  className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                    item.active
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                  }`}
                >
                  {item.label}
                </Link>
              ))}
            </nav>
          </div>

          {user && (
            <div className="flex items-center gap-3">
              <div className="hidden text-right sm:block">
                <div className="flex items-center justify-end gap-2">
                  <span className="text-sm font-medium text-white">{user.fullName}</span>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wide uppercase ${ROLE_STYLES[user.role]}`}
                  >
                    {user.role}
                  </span>
                </div>
                <div className="text-xs text-slate-400">{user.timezone}</div>
              </div>
              <button
                type="button"
                onClick={handleLogout}
                className="cursor-pointer rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700 hover:text-white"
              >
                Sign out
              </button>
            </div>
          )}
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
        <Outlet />
      </main>
    </div>
  );
}
