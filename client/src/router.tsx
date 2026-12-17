import { createBrowserRouter, Navigate } from 'react-router';
import { HomeView } from './App';
import { AppShell } from './components/AppShell';
import { RequireAuth, RequireRole } from './components/RouteGuards';
import { ApiKeysPage } from './pages/ApiKeysPage';
import { ApprovalRulesPage } from './pages/ApprovalRulesPage';
import { AuditLogsPage } from './pages/AuditLogsPage';
import { ClaimDetailPage } from './pages/ClaimDetailPage';
import { ClaimsListPage } from './pages/ClaimsListPage';
import { ExtractionFailuresPage } from './pages/ExtractionFailuresPage';
import { LoginPage } from './pages/LoginPage';
import { OrgSettingsPage } from './pages/OrgSettingsPage';
import { PoliciesPage } from './pages/PoliciesPage';
import { ReportsPage } from './pages/ReportsPage';
import { UsersPage } from './pages/UsersPage';
import { WebhooksPage } from './pages/WebhooksPage';

export const router = createBrowserRouter([
  {
    path: '/login',
    element: <LoginPage />,
  },
  {
    path: '/',
    element: (
      <RequireAuth>
        <AppShell />
      </RequireAuth>
    ),
    children: [
      {
        index: true,
        element: <HomeView />,
      },
      {
        path: 'policies',
        element: <PoliciesPage />,
      },
      {
        path: 'claims',
        element: <ClaimsListPage />,
      },
      {
        path: 'claims/:id',
        element: <ClaimDetailPage />,
      },
      {
        path: 'admin/reports',
        element: (
          <RequireRole roles={['ADMIN']}>
            <ReportsPage />
          </RequireRole>
        ),
      },
      {
        path: 'admin/approval-rules',
        element: (
          <RequireRole roles={['ADMIN']}>
            <ApprovalRulesPage />
          </RequireRole>
        ),
      },
      {
        path: 'admin/api-keys',
        element: (
          <RequireRole roles={['ADMIN']}>
            <ApiKeysPage />
          </RequireRole>
        ),
      },
      {
        path: 'admin/webhooks',
        element: (
          <RequireRole roles={['ADMIN']}>
            <WebhooksPage />
          </RequireRole>
        ),
      },
      {
        path: 'admin/extraction-failures',
        element: (
          <RequireRole roles={['ADMIN']}>
            <ExtractionFailuresPage />
          </RequireRole>
        ),
      },
      {
        path: 'admin/audit-logs',
        element: (
          <RequireRole roles={['ADMIN']}>
            <AuditLogsPage />
          </RequireRole>
        ),
      },
      {
        path: 'admin/users',
        element: (
          <RequireRole roles={['ADMIN']}>
            <UsersPage />
          </RequireRole>
        ),
      },
      {
        path: 'admin/settings',
        element: (
          <RequireRole roles={['ADMIN']}>
            <OrgSettingsPage />
          </RequireRole>
        ),
      },
      {
        path: '*',
        element: <Navigate to="/" replace />,
      },
    ],
  },
]);
