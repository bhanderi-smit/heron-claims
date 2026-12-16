import { getApiBaseUrl } from '../config';
import type { ApiErrorBody, ClaimDetailDto } from '../types/api';

const TOKEN_STORAGE_KEY = 'heron_claims_token';

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown;
  public readonly currentClaim?: ClaimDetailDto;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    currentClaim?: ClaimDetailDto,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.currentClaim = currentClaim;
  }
}

export function getStoredToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string): void {
  try {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Ignore storage quota errors
  }
}

export function clearStoredToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

interface ApiFetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string | null;
  signal?: AbortSignal;
}

export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const { method = 'GET', body, token = getStoredToken(), signal } = options;
  const headers: Record<string, string> = {};

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let fetchBody: BodyInit | undefined;
  if (body instanceof FormData) {
    fetchBody = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(body);
  }

  const res = await fetch(`${getApiBaseUrl()}${path}`, {
    method,
    headers,
    body: fetchBody,
    signal,
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const errBody = parsed as ApiErrorBody | null;
    const conflictClaim =
      errBody?.currentClaim ??
      (errBody?.error?.details &&
      typeof errBody.error.details === 'object' &&
      'currentClaim' in errBody.error.details
        ? (errBody.error.details as { currentClaim?: ClaimDetailDto }).currentClaim
        : undefined);

    throw new ApiError(
      res.status,
      errBody?.error?.code ?? 'HTTP_ERROR',
      errBody?.error?.message ?? `Request failed with status ${res.status}`,
      errBody?.error?.details,
      conflictClaim,
    );
  }

  return parsed as T;
}

export async function apiFetchBlob(
  path: string,
  options: { token?: string | null; signal?: AbortSignal } = {},
): Promise<Blob> {
  const { token = getStoredToken(), signal } = options;
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${getApiBaseUrl()}${path}`, {
    method: 'GET',
    headers,
    signal,
  });

  if (!res.ok) {
    let message = `Failed to load document (HTTP ${res.status})`;
    let code = 'HTTP_ERROR';
    try {
      const errBody = (await res.json()) as ApiErrorBody;
      if (errBody?.error?.message) message = errBody.error.message;
      if (errBody?.error?.code) code = errBody.error.code;
    } catch {
      // Ignore JSON parse error on non-JSON failure body
    }
    throw new ApiError(res.status, code, message);
  }

  return res.blob();
}
