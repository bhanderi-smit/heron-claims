import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  ApiError,
  apiFetch,
  clearStoredToken,
  getStoredToken,
  setStoredToken,
} from '../lib/api';
import type { LoginResponse, MeResponse, OrganisationDto, UserDto } from '../types/api';

interface AuthContextValue {
  token: string | null;
  user: UserDto | null;
  organisation: OrganisationDto | null;
  isLoading: boolean;
  login: (email: string, password: string) => Promise<LoginResponse>;
  logout: () => void;
  refreshAuth: () => Promise<void>;
  setOrganisation: (org: OrganisationDto) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState<string | null>(() => getStoredToken());
  const [user, setUser] = useState<UserDto | null>(null);
  const [organisation, setOrganisation] = useState<OrganisationDto | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(() => Boolean(getStoredToken()));

  const logout = useCallback(() => {
    clearStoredToken();
    setToken(null);
    setUser(null);
    setOrganisation(null);
    queryClient.clear();
  }, [queryClient]);

  const refreshAuth = useCallback(async () => {
    const activeToken = getStoredToken();
    if (!activeToken) {
      setUser(null);
      setOrganisation(null);
      setIsLoading(false);
      return;
    }

    try {
      const data = await apiFetch<MeResponse>('/api/v1/auth/me', { token: activeToken });
      setToken(activeToken);
      setUser(data.user);
      setOrganisation(data.organisation);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearStoredToken();
        setToken(null);
        setUser(null);
        setOrganisation(null);
      }
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAuth();
  }, [refreshAuth]);

  const login = useCallback(
    async (email: string, password: string): Promise<LoginResponse> => {
      const data = await apiFetch<LoginResponse>('/api/v1/auth/login', {
        method: 'POST',
        body: { email, password },
        token: null,
      });
      setStoredToken(data.token);
      setToken(data.token);
      setUser(data.user);
      setOrganisation(data.organisation);
      queryClient.clear();
      return data;
    },
    [queryClient],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      token,
      user,
      organisation,
      isLoading,
      login,
      logout,
      refreshAuth,
      setOrganisation,
    }),
    [token, user, organisation, isLoading, login, logout, refreshAuth],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
