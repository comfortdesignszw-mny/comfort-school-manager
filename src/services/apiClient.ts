// In-memory Bearer token + HttpOnly cookie session indicator for Cloudflare D1 Worker sessions
let inMemoryBearerToken: string | null = null;
let cookieSessionActive = false;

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

/**
 * Restore an active server session using the secure HttpOnly session_token cookie
 * when a browser tab refreshes or a mobile app reopens.
 */
export async function restoreOnlineSession(): Promise<{
  status: 'authenticated' | 'unauthenticated' | 'offline';
  user?: {
    id: string;
    schoolId: string;
    username: string;
    fullName: string;
    role: string;
    isPlatformOwner?: boolean;
    linkedStudentIds?: number[];
  };
}> {
  const res = await apiFetch<{
    user: {
      id: string;
      schoolId: string;
      username: string;
      fullName: string;
      role: string;
      isPlatformOwner?: boolean;
      linkedStudentIds?: number[];
    };
  }>('/api/auth/me', { timeoutMs: 5000 });

  if (res.ok && res.data?.user) {
    cookieSessionActive = true;
    return { status: 'authenticated', user: res.data.user };
  }
  if (res.offline) {
    return { status: 'offline' };
  }
  cookieSessionActive = false;
  return { status: 'unauthenticated' };
}

export interface ApiResult<T = Record<string, unknown>> {
  ok: boolean;
  offline: boolean;
  status: number;
  data?: T;
  error?: string;
}

const REQUEST_TIMEOUT_MS = 6000;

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
      'Cache-Control': 'no-cache',
    };

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const tokenToUse = options.skipAuth ? null : options.token ?? inMemoryBearerToken;
    if (tokenToUse) {
      headers['Authorization'] = `Bearer ${tokenToUse}`;
    }

    // Always attempt the real network request immediately; send HttpOnly session cookie automatically
    const response = await fetch(path, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
      credentials: 'include',
      cache: 'no-store',
    });

    const contentType = response.headers.get('content-type') || '';

    // In Vite SPA preview (no Worker mounted), /api/* may return index.html (200) or plain 404
    if (!contentType.includes('application/json')) {
      return {
        ok: false,
        offline: true,
        status: response.status,
        error: 'Cloud API endpoint unavailable.',
      };
    }

    const payload = (await response.json()) as T & { error?: string; code?: string };

    if (!response.ok) {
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
  status: 'ok' | 'degraded' | 'offline';
  detail?: string;
}

export async function getApiHealthStatus(): Promise<ApiHealthStatus> {
  const res = await apiFetch<{
    status?: string;
    error?: string;
    missingTables?: string[];
    missingColumns?: string[];
  }>('/api/health', { skipAuth: true, timeoutMs: 4500 });

  if (res.offline) {
    return { reachable: false, ok: false, offline: true, status: 'offline' };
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
