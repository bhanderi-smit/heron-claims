import { useEffect, useRef, useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router';
import { useAuth } from '../context/AuthContext';
import type { UserRole } from '../types/api';

const ROLE_STYLES: Record<UserRole, string> = {
  ADMIN: 'bg-indigo-500/20 text-indigo-200 border-indigo-400/30',
  ADJUSTER: 'bg-amber-500/20 text-amber-200 border-amber-400/30',
  HANDLER: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/30',
};

interface NavItem {
  to: string;
  label: string;
  description?: string;
  active: boolean;
}

export function AppShell() {
  const { user, organisation, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  const [adminMenuOpen, setAdminMenuOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const adminMenuRef = useRef<HTMLDivElement | null>(null);

  // Close menus on route change
  useEffect(() => {
    setAdminMenuOpen(false);
    setMobileMenuOpen(false);
  }, [location.pathname]);

  // Close desktop Admin dropdown on outside click or Escape
  useEffect(() => {
    if (!adminMenuOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (adminMenuRef.current && !adminMenuRef.current.contains(e.target as Node)) {
        setAdminMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAdminMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [adminMenuOpen]);

  const handleLogout = () => {
    setAdminMenuOpen(false);
    setMobileMenuOpen(false);
    logout();
    void navigate('/login', { replace: true, state: null });
  };

  const primaryItems: NavItem[] = [
    { to: '/', label: 'Overview', active: location.pathname === '/' },
    { to: '/policies', label: 'Policies', active: location.pathname.startsWith('/policies') },
    { to: '/claims', label: 'Claims', active: location.pathname.startsWith('/claims') },
  ];

  const adminGroups: Array<{ heading: string; items: NavItem[] }> = [
    {
      heading: 'Governance',
      items: [
        {
          to: '/admin/reports',
          label: 'Reports',
          description: 'Monthly SLA, financials & settlement KPIs',
          active: location.pathname.startsWith('/admin/reports'),
        },
        {
          to: '/admin/approval-rules',
          label: 'Approval Rules',
          description: 'Ordered routing & auto-deny thresholds',
          active: location.pathname.startsWith('/admin/approval-rules'),
        },
        {
          to: '/admin/extraction-failures',
          label: 'Extraction Failures',
          description: 'Failed PDF reads & manual re-queue',
          active: location.pathname.startsWith('/admin/extraction-failures'),
        },
        {
          to: '/admin/audit-logs',
          label: 'Audit Logs',
          description: 'Organisation-wide activity & attribution',
          active: location.pathname.startsWith('/admin/audit-logs'),
        },
      ],
    },
    {
      heading: 'Integrations',
      items: [
        {
          to: '/admin/api-keys',
          label: 'API Keys',
          description: 'Partner keys & OpenAPI 3.1 docs',
          active: location.pathname.startsWith('/admin/api-keys'),
        },
        {
          to: '/admin/webhooks',
          label: 'Webhooks',
          description: 'HMAC-signed event endpoints',
          active: location.pathname.startsWith('/admin/webhooks'),
        },
      ],
    },
    {
      heading: 'Organisation',
      items: [
        {
          to: '/admin/users',
          label: 'Users',
          description: 'Handlers, Adjusters & Admins',
          active: location.pathname.startsWith('/admin/users'),
        },
        {
          to: '/admin/settings',
          label: 'Org Settings',
          description: 'Timezone, currency & SLA days',
          active: location.pathname.startsWith('/admin/settings'),
        },
      ],
    },
  ];

  const isAdmin = user?.role === 'ADMIN';
  const isAdminRouteActive = location.pathname.startsWith('/admin/');
  const activeAdminItem = adminGroups.flatMap((g) => g.items).find((item) => item.active);

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900 antialiased">
      <header className="sticky top-0 z-40 border-b border-slate-800 bg-slate-900 text-white shadow-xs">
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          {/* Left: Brand + Desktop Navigation */}
          <div className="flex min-w-0 items-center gap-4 lg:gap-6">
            <Link
              to="/"
              className="flex shrink-0 items-center gap-2.5 text-base font-bold tracking-tight whitespace-nowrap text-white"
            >
              <span>Heron Claims</span>
              {organisation && (
                <span className="hidden max-w-[170px] truncate rounded-md border border-slate-700/80 bg-slate-800 px-2 py-0.5 text-xs font-medium text-slate-300 sm:inline-block">
                  {organisation.name}
                </span>
              )}
            </Link>

            <nav className="hidden items-center gap-1 md:flex" aria-label="Primary">
              {primaryItems.map((item) => (
                <Link
                  key={item.to}
                  to={item.to}
                  className={`rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition ${
                    item.active
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                  }`}
                >
                  {item.label}
                </Link>
              ))}

              {isAdmin && (
                <div className="relative" ref={adminMenuRef}>
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={adminMenuOpen}
                    onClick={() => setAdminMenuOpen((prev) => !prev)}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition ${
                      isAdminRouteActive || adminMenuOpen
                        ? 'bg-slate-800 text-white'
                        : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                    }`}
                  >
                    <span>Admin</span>
                    {activeAdminItem && (
                      <span className="hidden rounded bg-indigo-500/25 px-1.5 py-0.5 text-[11px] font-medium text-indigo-200 lg:inline">
                        {activeAdminItem.label}
                      </span>
                    )}
                    <svg
                      className={`h-3.5 w-3.5 text-slate-400 transition-transform ${
                        adminMenuOpen ? 'rotate-180' : ''
                      }`}
                      viewBox="0 0 20 20"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <path
                        fillRule="evenodd"
                        d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
                        clipRule="evenodd"
                      />
                    </svg>
                  </button>

                  {adminMenuOpen && (
                    <div
                      role="menu"
                      aria-label="Admin navigation"
                      className="absolute left-0 mt-2 w-72 origin-top-left rounded-xl border border-slate-700/90 bg-slate-900 p-2 shadow-2xl ring-1 ring-black/20"
                    >
                      {adminGroups.map((group, idx) => (
                        <div
                          key={group.heading}
                          className={idx > 0 ? 'mt-2 border-t border-slate-800 pt-2' : ''}
                        >
                          <div className="px-2.5 py-1 text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
                            {group.heading}
                          </div>
                          <div className="space-y-0.5">
                            {group.items.map((item) => (
                              <Link
                                key={item.to}
                                to={item.to}
                                role="menuitem"
                                className={`block rounded-lg px-2.5 py-2 transition ${
                                  item.active
                                    ? 'bg-indigo-500/20 text-white'
                                    : 'text-slate-200 hover:bg-slate-800 hover:text-white'
                                }`}
                              >
                                <div className="flex items-center justify-between">
                                  <span className="text-sm font-medium">{item.label}</span>
                                  {item.active && (
                                    <span className="h-1.5 w-1.5 rounded-full bg-indigo-400" />
                                  )}
                                </div>
                                {item.description && (
                                  <div className="mt-0.5 text-[11px] text-slate-400">
                                    {item.description}
                                  </div>
                                )}
                              </Link>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </nav>
          </div>

          {/* Right: Desktop User Info + Sign out, and Mobile Hamburger */}
          <div className="flex shrink-0 items-center gap-3">
            {user && (
              <div className="hidden items-center gap-3 md:flex">
                <div className="text-right">
                  <div className="flex items-center justify-end gap-2">
                    <span className="max-w-[160px] truncate text-sm font-medium text-white">
                      {user.fullName}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wide uppercase ${ROLE_STYLES[user.role]}`}
                    >
                      {user.role}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400">{user.timezone}</div>
                </div>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="cursor-pointer rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium whitespace-nowrap text-slate-200 transition hover:bg-slate-700 hover:text-white"
                >
                  Sign out
                </button>
              </div>
            )}

            {/* Mobile Hamburger Button */}
            <button
              type="button"
              aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              className="inline-flex cursor-pointer items-center justify-center rounded-md border border-slate-700 bg-slate-800 p-2 text-slate-200 transition hover:bg-slate-700 hover:text-white md:hidden"
            >
              {mobileMenuOpen ? (
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              ) : (
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
                </svg>
              )}
            </button>
          </div>
        </div>

        {/* Mobile Collapsible Navigation Drawer */}
        {mobileMenuOpen && (
          <div className="border-t border-slate-800 bg-slate-900 px-4 pt-3 pb-4 md:hidden">
            {user && (
              <div className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-800/60 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-white">
                      {user.fullName}
                    </span>
                    <span
                      className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wide uppercase ${ROLE_STYLES[user.role]}`}
                    >
                      {user.role}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-xs text-slate-400">
                    {organisation ? `${organisation.name} • ` : ''}
                    {user.timezone}
                  </div>
                </div>
              </div>
            )}

            <nav aria-label="Mobile navigation" className="space-y-4">
              <div>
                <div className="mb-1.5 px-2 text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
                  Workspace
                </div>
                <div className="space-y-1">
                  {primaryItems.map((item) => (
                    <Link
                      key={item.to}
                      to={item.to}
                      className={`block rounded-lg px-3 py-2 text-sm font-medium transition ${
                        item.active
                          ? 'bg-slate-800 text-white'
                          : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                      }`}
                    >
                      {item.label}
                    </Link>
                  ))}
                </div>
              </div>

              {isAdmin && (
                <div>
                  <div className="mb-1.5 px-2 text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
                    Admin
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {adminGroups.flatMap((g) => g.items).map((item) => (
                      <Link
                        key={item.to}
                        to={item.to}
                        className={`rounded-lg px-3 py-2 text-sm font-medium transition ${
                          item.active
                            ? 'bg-indigo-500/25 text-white ring-1 ring-indigo-400/40'
                            : 'bg-slate-800/40 text-slate-300 hover:bg-slate-800 hover:text-white'
                        }`}
                      >
                        {item.label}
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {user && (
                <div className="border-t border-slate-800 pt-3">
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="w-full cursor-pointer rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm font-medium text-slate-200 transition hover:bg-slate-700 hover:text-white"
                  >
                    Sign out
                  </button>
                </div>
              )}
            </nav>
          </div>
        )}
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
        <Outlet />
      </main>
    </div>
  );
}
