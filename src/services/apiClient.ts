// In-memory Bearer token + HttpOnly cookie session indicator for Cloudflare D1 Worker sessions
let inMemoryBearerToken: string | null = null;
let cookieSessionActive = false;

const CLOUD_API_URL_STORAGE_KEY = 'comfort_cloud_api_url';
const ENV_CLOUD_API_URL =
  ((import.meta as { env?: Record<string, string | undefined> }).env?.VITE_CLOUD_API_URL || '').trim();

type NetworkFailureListener = (status: number) => void;
const networkFailureListeners = new Set<NetworkFailureListener>();
type ServerContactListener = () => void;
const serverContactListeners = new Set<ServerContactListener>();
let lastServerContactAt = 0;

export function getLastServerContactAt(): number {
  return lastServerContactAt;
}

export function onApiServerContact(cb: ServerContactListener): () => void {
  serverContactListeners.add(cb);
  return () => serverContactListeners.delete(cb);
}

function recordServerContact(): void {
  lastServerContactAt = Date.now();
  serverContactListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  });
}

export function onApiNetworkFailure(cb: NetworkFailureListener): () => void {
  networkFailureListeners.add(cb);
  return () => networkFailureListeners.delete(cb);
}

function notifyNetworkFailure(status: number): void {
  networkFailureListeners.forEach((cb) => {
    try {
      cb(status);
    } catch {
      // ignore listener errors
    }
  });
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
        { timeoutMs: 8000 }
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

    const response = await fetch(resolveApiUrl(path), {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
      credentials: 'include',
      cache: 'no-store',
    });

    // Any real HTTP response proves the network path to the server is alive.
    if (response.status > 0) {
      recordServerContact();
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    // Non-JSON responses: any real HTTP response proves the network is connected.
    // A 500 must NEVER be treated as offline.
    if (!contentType.includes('application/json')) {
      if (response.status >= 500 && response.status !== 502 && response.status !== 503 && response.status !== 504) {
        return {
          ok: false,
          offline: false,
          serverError: true,
          status: response.status,
          error: `Server returned error (${response.status}).`,
        };
      }
      const isStaticHostFallback = response.status > 0 && response.status < 500;
      if (!isStaticHostFallback && !path.startsWith('/api/health')) {
        notifyNetworkFailure(response.status);
      }
      return {
        ok: false,
        offline: !isStaticHostFallback && response.status === 0,
        serverError: !isStaticHostFallback && response.status >= 500,
        noBackend: isStaticHostFallback,
        status: response.status,
        error: isStaticHostFallback
          ? 'This URL is serving only the web interface without the Cloudflare Worker API.'
          : 'Cloud API temporarily returned an invalid response.',
      };
    }

    const payload = (await response.json()) as T & { error?: string; code?: string };

    if (!response.ok) {
      // A 401/403 is an auth failure — NEVER treated as offline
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

      const configErrorCodes = new Set([
        'DB_BINDING_MISSING',
        'DB_TABLE_MISSING',
        'DB_COLUMN_MISSING',
      ]);
      const isConfigError = !!payload.code && configErrorCodes.has(payload.code);

      // Gateway 502/503/504 (non-config): the server edge IS reachable, so treat as a
      // transient server error and trigger a re-probe rather than trapping the app offline.
      if (!isConfigError && (response.status === 502 || response.status === 503 || response.status === 504)) {
        if (!path.startsWith('/api/health')) {
          notifyNetworkFailure(response.status);
        }
        return {
          ok: false,
          offline: false,
          serverError: true,
          status: response.status,
          error: payload.error || 'Cloud service temporarily busy. Retrying...',
        };
      }

      // A 500 (or 4xx validation error) is a server/application error — NEVER treated as offline
      return {
        ok: false,
        offline: false,
        serverError: response.status >= 500,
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
  } catch (err) {
    // Only notify network failure for actual fetch/timeout errors (not intentional aborts during unmount)
    const isAbort = err instanceof DOMException && err.name === 'AbortError';
    if (!path.startsWith('/api/health')) {
      notifyNetworkFailure(isAbort ? -1 : 0);
    }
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

let inFlightHealthPromise: Promise<ApiHealthStatus> | null = null;

async function runSingleHealthProbe(timeoutMs: number): Promise<ApiHealthStatus> {
  const res = await apiFetch<{
    status?: string;
    error?: string;
    missingTables?: string[];
    missingColumns?: string[];
  }>(`/api/health?_t=${Date.now()}`, { skipAuth: true, timeoutMs });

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
      detail: res.error || 'Cloud database reported server error.',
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

/**
 * Startup & connectivity probe: GET /api/health with cache: 'no-store'.
 * Deduplicates concurrent probes and retries once with backoff before declaring offline,
 * preventing false offline flashes on active Wi-Fi or mobile data.
 */
export function getApiHealthStatus(): Promise<ApiHealthStatus> {
  if (inFlightHealthPromise) {
    return inFlightHealthPromise;
  }

  inFlightHealthPromise = (async (): Promise<ApiHealthStatus> => {
    try {
      const first = await runSingleHealthProbe(6000);
      if (!first.offline || first.noBackend) {
        return first;
      }
      // Transient timeout / Wi-Fi-to-mobile handoff check: retry once with backoff before reporting offline
      await new Promise((resolve) => setTimeout(resolve, 800));
      return await runSingleHealthProbe(8000);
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
