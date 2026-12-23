// In-memory Bearer token + HttpOnly cookie session indicator for Cloudflare D1 Worker sessions
let inMemoryBearerToken: string | null = null;
let cookieSessionActive = false;

const CLOUD_API_URL_STORAGE_KEY = 'comfort_cloud_api_url';
const ENV_CLOUD_API_URL =
  ((import.meta as { env?: Record<string, string | undefined> }).env?.VITE_CLOUD_API_URL || '').trim();

export function normalizeCloudApiUrl(raw?: string | null): string {
  let cleaned = (raw || '').trim();
  if (!cleaned) return '';
  if (!/^https?:\/\//i.test(cleaned)) {
    cleaned = `https://${cleaned}`;
  }
  try {
    const parsed = new URL(cleaned);
    let normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '');
    if (normalized.toLowerCase().endsWith('/api')) {
      normalized = normalized.slice(0, -4);
    }
    if (typeof window !== 'undefined' && `${parsed.protocol}//${parsed.host}` === window.location.origin) {
      return '';
    }
    return normalized;
  } catch {
    return '';
  }
}

export function getCloudApiBaseUrl(): string {
  try {
    const saved = localStorage.getItem(CLOUD_API_URL_STORAGE_KEY);
    if (saved) {
      const normalized = normalizeCloudApiUrl(saved);
      if (normalized) return normalized;
    }
  } catch {
    // ignore storage restrictions
  }
  return normalizeCloudApiUrl(ENV_CLOUD_API_URL);
}

export function setCloudApiBaseUrl(raw: string): string {
  const normalized = normalizeCloudApiUrl(raw);
  try {
    if (normalized) {
      localStorage.setItem(CLOUD_API_URL_STORAGE_KEY, normalized);
    } else {
      localStorage.removeItem(CLOUD_API_URL_STORAGE_KEY);
    }
  } catch {
    // ignore storage restrictions
  }
  return normalized;
}

export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const base = getCloudApiBaseUrl();
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

export function setOnlineToken(token: string | null): void {
  inMemoryBearerToken = token;
  if (!token) {
    cookieSessionActive = false;
  } else {
    cookieSessionActive = true;
  }
}

export function getOnlineToken(): string | null {
  return inMemoryBearerToken;
}

export function hasCookieSession(): boolean {
  return cookieSessionActive;
}

export function canCallCloudApi(): boolean {
  return !!inMemoryBearerToken || cookieSessionActive;
}

export interface RestoredCloudUser {
  id: string;
  schoolId: string;
  username: string;
  fullName: string;
  role: string;
  isPlatformOwner?: boolean;
  linkedStudentIds?: number[];
}

export interface RestoreSessionResult {
  status: 'authenticated' | 'unauthenticated' | 'offline' | 'no-backend';
  user?: RestoredCloudUser;
}

let inFlightRestorePromise: Promise<RestoreSessionResult> | null = null;

/**
 * Restore an active server session using the secure HttpOnly session_token cookie
 * when a browser tab refreshes or a mobile app reopens. Concurrent callers share
 * the same in-flight probe so views never race into false offline mode.
 */
export function restoreOnlineSession(): Promise<RestoreSessionResult> {
  if (inFlightRestorePromise) {
    return inFlightRestorePromise;
  }

  inFlightRestorePromise = (async (): Promise<RestoreSessionResult> => {
    try {
      const res = await apiFetch<{ user: RestoredCloudUser }>(
        `/api/auth/me?_t=${Date.now()}`,
        { timeoutMs: 10000 }
      );

      if (res.ok && res.data?.user) {
        cookieSessionActive = true;
        return { status: 'authenticated', user: res.data.user };
      }
      if (res.noBackend) {
        return { status: 'no-backend' };
      }
      if (res.offline) {
        return { status: 'offline' };
      }
      cookieSessionActive = false;
      return { status: 'unauthenticated' };
    } finally {
      inFlightRestorePromise = null;
    }
  })();

  return inFlightRestorePromise;
}

export async function ensureCloudSession(): Promise<boolean> {
  if (canCallCloudApi()) return true;
  const restored = await restoreOnlineSession();
  return restored.status === 'authenticated';
}

export interface ApiResult<T = Record<string, unknown>> {
  ok: boolean;
  offline: boolean;
  noBackend?: boolean;
  status: number;
  data?: T;
  error?: string;
}

const REQUEST_TIMEOUT_MS = 10000;

export async function apiFetch<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    body?: unknown;
    token?: string | null;
    skipAuth?: boolean;
    timeoutMs?: number;
  } = {}
): Promise<ApiResult<T>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? REQUEST_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const tokenToUse = options.skipAuth ? null : options.token ?? inMemoryBearerToken;
    if (tokenToUse) {
      headers['Authorization'] = `Bearer ${tokenToUse}`;
    }

    // Always attempt the real network request immediately; send HttpOnly session cookie automatically
    const response = await fetch(resolveApiUrl(path), {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
      credentials: 'include',
      cache: 'no-store',
    });

    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    // In Vite SPA preview (no Worker mounted), /api/* returns index.html (200) or plain 404
    if (!contentType.includes('application/json')) {
      const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
      const isStaticHostFallback = browserOnline && response.status > 0 && response.status < 500;
      return {
        ok: false,
        offline: true,
        noBackend: isStaticHostFallback,
        status: response.status,
        error: isStaticHostFallback
          ? 'This URL is serving only the web interface without the Cloudflare Worker API.'
          : 'Cloud API endpoint unavailable.',
      };
    }

    const payload = (await response.json()) as T & { error?: string; code?: string };

    if (!response.ok) {
      if (response.status === 401 && !options.skipAuth) {
        inMemoryBearerToken = null;
        cookieSessionActive = false;
      }

      const configErrorCodes = new Set([
        'DB_BINDING_MISSING',
        'DB_TABLE_MISSING',
        'DB_COLUMN_MISSING',
      ]);
      const isConfigError = !!payload.code && configErrorCodes.has(payload.code);

      // Gateway / temporary service unavailable errors trigger offline fallback,
      // but explicit D1 config/schema errors should be surfaced directly to the admin.
      if (!isConfigError && (response.status === 502 || response.status === 503 || response.status === 504)) {
        return {
          ok: false,
          offline: true,
          status: response.status,
          error: payload.error || 'Cloud service temporarily unreachable.',
        };
      }
      return {
        ok: false,
        offline: false,
        status: response.status,
        error: payload.error || 'Request failed.',
      };
    }

    return {
      ok: true,
      offline: false,
      status: response.status,
      data: payload,
    };
  } catch {
    return {
      ok: false,
      offline: true,
      noBackend: false,
      status: 0,
      error: 'Unable to reach Cloudflare D1 API.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export interface ApiHealthStatus {
  reachable: boolean;
  ok: boolean;
  offline: boolean;
  noBackend?: boolean;
  status: 'ok' | 'degraded' | 'offline' | 'no-backend';
  detail?: string;
}

export async function getApiHealthStatus(): Promise<ApiHealthStatus> {
  const res = await apiFetch<{
    status?: string;
    error?: string;
    missingTables?: string[];
    missingColumns?: string[];
  }>(`/api/health?_t=${Date.now()}`, { skipAuth: true, timeoutMs: 10000 });

  if (res.noBackend) {
    return {
      reachable: false,
      ok: false,
      offline: true,
      noBackend: true,
      status: 'no-backend',
      detail: 'Internet is connected, but no Cloudflare Worker D1 backend is mounted at this URL.',
    };
  }
  if (res.offline) {
    return { reachable: false, ok: false, offline: true, noBackend: false, status: 'offline' };
  }
  if (!res.ok) {
    return {
      reachable: true,
      ok: false,
      offline: false,
      status: 'degraded',
      detail: res.error || 'Cloud database unavailable.',
    };
  }
  if (res.data?.status !== 'ok') {
    const missing = [
      ...(res.data?.missingTables || []),
      ...(res.data?.missingColumns || []),
    ];
    return {
      reachable: true,
      ok: false,
      offline: false,
      status: 'degraded',
      detail:
        missing.length > 0
          ? `Cloud database schema needs update (${missing.slice(0, 3).join(', ')}).`
          : 'Cloud database reported degraded status.',
    };
  }
  return { reachable: true, ok: true, offline: false, status: 'ok' };
}

export async function checkApiHealth(): Promise<boolean> {
  const health = await getApiHealthStatus();
  return health.ok;
}
