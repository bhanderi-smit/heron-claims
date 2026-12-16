import { createBrowserRouter } from 'react-router';
import { ClaimsPlaceholderView, HomeView, RootLayout } from './App';

export const router = createBrowserRouter([
  {
    path: '/',
    element: <RootLayout />,
    children: [
      {
        index: true,
        element: <HomeView />,
      },
      {
        path: 'claims/*',
        element: <ClaimsPlaceholderView />,
      },
      {
        path: '*',
        element: <HomeView />,
      },
    ],
  },
]);
