export interface RuntimeConfig {
  apiBaseUrl: string;
}

const defaultApiBaseUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';

let runtimeConfig: RuntimeConfig = {
  apiBaseUrl: defaultApiBaseUrl,
};

/**
 * Loads optional /config.json at boot so the exact same static bundle can run
 * behind Nginx (same-origin "") or on AWS S3 + CloudFront targeting a separate API origin.
 */
export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  try {
    const res = await fetch('/config.json', { cache: 'no-store' });
    if (res.ok) {
      const parsed = (await res.json()) as Partial<RuntimeConfig>;
      if (typeof parsed.apiBaseUrl === 'string') {
        runtimeConfig = {
          apiBaseUrl: parsed.apiBaseUrl.replace(/\/+$/, ''),
        };
      }
    }
  } catch {
    // Fall back silently to build-time / same-origin default
  }
  return runtimeConfig;
}

export function getApiBaseUrl(): string {
  return runtimeConfig.apiBaseUrl;
}
