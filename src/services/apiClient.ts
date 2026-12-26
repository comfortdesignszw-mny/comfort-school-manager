import {
  connectionManager,
  PING_TIMEOUT_MS,
  registerConnectionPingRunner,
} from './connectionManager';

// In-memory Bearer token + HttpOnly cookie session indicator for Cloudflare D1 Worker sessions
let inMemoryBearerToken: string | null = null;
let cookieSessionActive = false;

const CLOUD_API_URL_STORAGE_KEY = 'comfort_cloud_api_url';
const ENV_CLOUD_API_URL =
  ((import.meta as { env?: Record<string, string | undefined> }).env?.VITE_CLOUD_API_URL || '').trim();

export function getLastServerContactAt(): number {
  return connectionManager.getSnapshot().lastContactAt;
}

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
  cookieSessionActive = !!token;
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
  assignedClassIds?: number[];
  mfaVerified?: boolean;
  expiresAt?: string;
}

export interface RestoreSessionResult {
  status: 'authenticated' | 'unauthenticated' | 'offline' | 'no-backend' | 'server-error';
  user?: RestoredCloudUser;
  error?: string;
}

let inFlightRestorePromise: Promise<RestoreSessionResult> | null = null;

/**
 * Validate active server session via GET /api/auth/me (no-store).
 * Distinguishes 401/403 (auth failure), 500 (server error), and network unreachable (offline).
 */
export function restoreOnlineSession(): Promise<RestoreSessionResult> {
  if (inFlightRestorePromise) {
    return inFlightRestorePromise;
  }

  inFlightRestorePromise = (async (): Promise<RestoreSessionResult> => {
    try {
      const res = await apiFetch<{ user: RestoredCloudUser }>(
        `/api/auth/me?_t=${Date.now()}`,
        { timeoutMs: PING_TIMEOUT_MS }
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
      if (res.status >= 500) {
        return { status: 'server-error', error: res.error };
      }
      if (res.status === 401 || res.status === 403) {
        cookieSessionActive = false;
        inMemoryBearerToken = null;
        return { status: 'unauthenticated', error: res.error };
      }
      return { status: 'unauthenticated', error: res.error };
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
  authFailure?: boolean;
  serverError?: boolean;
  noBackend?: boolean;
  status: number;
  code?: string;
  data?: T;
  error?: string;
}

const REQUEST_TIMEOUT_MS = 15000;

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
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let timedOut = false;
  const startedAt = Date.now();
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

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

    const response = await fetch(resolveApiUrl(path), {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
      credentials: 'include',
      cache: 'no-store',
    });

    const durationMs = Math.max(0, Date.now() - startedAt);
    const isHealthPath = path.startsWith('/api/health');

    // Any real HTTP response (including 401, 403, 429, 500, 502, 503, 504) proves
    // the server was reached. Handle HTTP errors separately — NEVER treat as offline.
    if (response.status > 0 && !isHealthPath) {
      connectionManager.recordServerContact({
        url: path,
        status: response.status,
        durationMs,
        trigger: 'api-response',
      });
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    if (!contentType.includes('application/json')) {
      const isStaticHostFallback = response.status > 0 && response.status < 500;
      return {
        ok: false,
        offline: !isStaticHostFallback && response.status === 0,
        serverError: !isStaticHostFallback && response.status >= 500,
        noBackend: isStaticHostFallback,
        status: response.status,
        error: isStaticHostFallback
          ? 'This URL is serving only the web interface without the Cloudflare Worker API.'
          : `Server returned error (${response.status}).`,
      };
    }

    const payload = (await response.json()) as T & { error?: string; code?: string };

    if (!response.ok) {
      // 401/403 is an auth failure — NEVER treated as offline
      if (response.status === 401 || response.status === 403) {
        if (response.status === 401 && !options.skipAuth) {
          inMemoryBearerToken = null;
          cookieSessionActive = false;
        }
        return {
          ok: false,
          offline: false,
          authFailure: true,
          status: response.status,
          error: payload.error || (response.status === 403 ? 'Access forbidden.' : 'Authentication required.'),
        };
      }

      // 429, 500, 502, 503, 504, and 4xx validation errors are server/app responses — NEVER offline
      return {
        ok: false,
        offline: false,
        serverError: response.status >= 500,
        status: response.status,
        code: typeof payload.code === 'string' ? payload.code : undefined,
        error:
          payload.error ||
          (response.status === 429
            ? 'Too many requests — please wait a moment.'
            : response.status >= 500
              ? 'Cloud service reported a temporary server error.'
              : 'Request failed.'),
      };
    }

    return {
      ok: true,
      offline: false,
      status: response.status,
      data: payload,
    };
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const isAbort = err instanceof DOMException && err.name === 'AbortError';
    const isHealthPath = path.startsWith('/api/health');
    // Only notify connection manager on genuine unreachable network errors or timeouts
    // (never for non-timeout caller aborts). Health path failures are managed by probeNow().
    if (!isHealthPath && (!isAbort || timedOut)) {
      connectionManager.recordNetworkError({
        url: path,
        status: 0,
        durationMs,
        trigger: timedOut ? 'api-timeout' : 'api-network-error',
      });
    }
    return {
      ok: false,
      offline: true,
      noBackend: false,
      status: 0,
      error: timedOut
        ? `Request timed out after ${Math.round(timeoutMs / 1000)}s.`
        : 'Unable to reach Cloudflare D1 API.',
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

let inFlightHealthPromise: Promise<ApiHealthStatus> | null = null;

async function runSingleHealthProbe(timeoutMs: number): Promise<ApiHealthStatus & { httpStatus: number; durationMs: number; url: string }> {
  const url = `/api/health?_t=${Date.now()}`;
  const startedAt = Date.now();
  const res = await apiFetch<{
    status?: string;
    error?: string;
    issue?: string;
    dbReachable?: boolean;
    missingTables?: string[];
    missingColumns?: string[];
  }>(url, { skipAuth: true, timeoutMs });
  const durationMs = Math.max(0, Date.now() - startedAt);

  if (res.noBackend) {
    return {
      reachable: false,
      ok: false,
      offline: true,
      noBackend: true,
      status: 'no-backend',
      detail: 'Internet is connected, but no Cloudflare Worker D1 backend is mounted at this URL.',
      httpStatus: res.status,
      durationMs,
      url: '/api/health',
    };
  }
  if (res.offline) {
    return {
      reachable: false,
      ok: false,
      offline: true,
      noBackend: false,
      status: 'offline',
      httpStatus: res.status,
      durationMs,
      url: '/api/health',
    };
  }
  if (!res.ok) {
    return {
      reachable: true,
      ok: false,
      offline: false,
      status: 'degraded',
      detail: res.error || 'Cloud database reported server error.',
      httpStatus: res.status,
      durationMs,
      url: '/api/health',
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
        res.data?.issue ||
        (missing.length > 0
          ? `Cloud database schema needs update (${missing.slice(0, 3).join(', ')}).`
          : 'Cloud database reported degraded status.'),
      httpStatus: res.status,
      durationMs,
      url: '/api/health',
    };
  }
  return {
    reachable: true,
    ok: true,
    offline: false,
    status: 'ok',
    httpStatus: res.status,
    durationMs,
    url: '/api/health',
  };
}

let lastHealthResult: ApiHealthStatus | null = null;

// Register single-flight health probe runner with the authoritative connectionManager
registerConnectionPingRunner(async (timeoutMs) => {
  const res = await runSingleHealthProbe(timeoutMs);
  lastHealthResult = {
    reachable: res.reachable,
    ok: res.ok,
    offline: res.offline,
    noBackend: res.noBackend,
    status: res.status,
    detail: res.detail,
  };
  return {
    reachable: res.reachable,
    noBackend: res.noBackend,
    status: res.httpStatus,
    url: res.url,
    durationMs: res.durationMs,
    error: res.detail,
  };
});

/**
 * Single-flight connectivity probe routed through connectionManager (10s timeout, no internal retry loop).
 */
export async function getApiHealthStatus(): Promise<ApiHealthStatus> {
  if (inFlightHealthPromise) {
    return inFlightHealthPromise;
  }

  inFlightHealthPromise = (async (): Promise<ApiHealthStatus> => {
    try {
      const pingRes = await connectionManager.probeNow('health-check');
      if (lastHealthResult) {
        return lastHealthResult;
      }
      if (pingRes.noBackend) {
        return {
          reachable: false,
          ok: false,
          offline: true,
          noBackend: true,
          status: 'no-backend',
        };
      }
      if (pingRes.reachable || pingRes.status > 0) {
        return {
          reachable: true,
          ok: pingRes.status >= 200 && pingRes.status < 300,
          offline: false,
          status: pingRes.status >= 200 && pingRes.status < 300 ? 'ok' : 'degraded',
          detail: pingRes.error,
        };
      }
      return { reachable: false, ok: false, offline: true, status: 'offline' };
    } finally {
      inFlightHealthPromise = null;
    }
  })();

  return inFlightHealthPromise;
}

export async function checkApiHealth(): Promise<boolean> {
  const health = await getApiHealthStatus();
  return health.ok;
}
