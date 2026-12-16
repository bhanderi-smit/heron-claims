import { createBrowserRouter } from 'react-router';
import { HomeView } from './App';
import { AppShell } from './components/AppShell';
import { RequireAuth, RequireRole } from './components/RouteGuards';
import { ApprovalRulesPage } from './pages/ApprovalRulesPage';
import { ClaimDetailPage } from './pages/ClaimDetailPage';
import { ClaimsListPage } from './pages/ClaimsListPage';
import { LoginPage } from './pages/LoginPage';
import { OrgSettingsPage } from './pages/OrgSettingsPage';
import { PoliciesPage } from './pages/PoliciesPage';
import { UsersPage } from './pages/UsersPage';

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
        path: 'admin/approval-rules',
        element: (
          <RequireRole roles={['ADMIN']}>
            <ApprovalRulesPage />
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
        element: <HomeView />,
      },
    ],
  },
]);
