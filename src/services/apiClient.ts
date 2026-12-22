// In-memory Bearer token for online Cloudflare D1 Worker sessions
let inMemoryBearerToken: string | null = null;

export function setOnlineToken(token: string | null): void {
  inMemoryBearerToken = token;
}

export function getOnlineToken(): string | null {
  return inMemoryBearerToken;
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

    // Always attempt the real network request immediately; do not trust stale navigator.onLine on mobile
    const response = await fetch(path, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
      credentials: 'same-origin',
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

export async function checkApiHealth(): Promise<boolean> {
  const res = await apiFetch<{ status: string }>('/api/health', { skipAuth: true });
  return res.ok && res.data?.status === 'ok';
}
