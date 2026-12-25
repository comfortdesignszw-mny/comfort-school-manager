export type ConnectionState = 'online' | 'offline' | 'no-server';

export interface ConnectionTransitionLog {
  time: string;
  from: ConnectionState;
  to: ConnectionState;
  trigger: string;
  url: string;
  status: number;
  durationMs: number;
  consecutiveFailures: number;
  noBackend: boolean;
}

export interface ConnectionSnapshot {
  state: ConnectionState;
  noBackend: boolean;
  consecutiveFailures: number;
  lastContactAt: number;
  lastTransition: ConnectionTransitionLog | null;
}

export interface PingResult {
  reachable: boolean;
  noBackend?: boolean;
  status: number;
  url: string;
  durationMs: number;
  error?: string;
}

export interface ServerContactEvent {
  url: string;
  status: number;
  durationMs: number;
  trigger?: string;
}

export type ConnectionListener = (snapshot: ConnectionSnapshot) => void;
export type RecoveryListener = (from: ConnectionState) => void;
export type TickHandler = (trigger: string) => Promise<'ok' | 'network-error' | 'skip'>;

export interface ConnectionManagerDeps {
  ping: (timeoutMs: number, trigger: string) => Promise<PingResult>;
  isNavigatorOnline: () => boolean;
  isDocumentVisible: () => boolean;
  addWindowListener?: (type: string, listener: EventListener) => void;
  removeWindowListener?: (type: string, listener: EventListener) => void;
  addDocumentListener?: (type: string, listener: EventListener) => void;
  removeDocumentListener?: (type: string, listener: EventListener) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
  now?: () => number;
  onLog?: (entry: ConnectionTransitionLog) => void;
}

export const OFFLINE_DEBOUNCE_MS = 3000;
export const PING_TIMEOUT_MS = 10000;
export const PING_INTERVAL_MS = 20000;
export const RETRY_BACKOFF_MS = [2000, 4000, 8000] as const;
export const NO_SERVER_FAILURE_THRESHOLD = 3;
const MAX_TRANSITION_LOGS = 50;

export interface ConnectionManager {
  start: () => () => void;
  stop: () => void;
  getSnapshot: () => ConnectionSnapshot;
  getState: () => ConnectionState;
  isOnline: () => boolean;
  isOfflineOrNoServer: () => boolean;
  getLogs: () => ConnectionTransitionLog[];
  subscribe: (listener: ConnectionListener) => () => void;
  onRecoverOnline: (listener: RecoveryListener) => () => void;
  registerTickHandler: (handler: TickHandler | null) => void;
  recordServerContact: (event: ServerContactEvent) => void;
  recordNetworkError: (event: { url: string; status: number; durationMs: number; trigger?: string }) => void;
  probeNow: (trigger?: string) => Promise<PingResult>;
}

export function createConnectionManager(deps: ConnectionManagerDeps): ConnectionManager {
  const setTimer = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimeoutFn ?? ((id) => clearTimeout(id));
  const setInt = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearInt = deps.clearIntervalFn ?? ((id) => clearInterval(id));
  const nowFn = deps.now ?? (() => Date.now());
  const emitLog =
    deps.onLog ??
    ((entry: ConnectionTransitionLog) => {
      if (typeof console !== 'undefined' && typeof console.info === 'function') {
        console.info(
          `[ConnectionManager] ${entry.time} ${entry.from} -> ${entry.to} | trigger=${entry.trigger} url=${entry.url} status=${entry.status} duration=${entry.durationMs}ms failures=${entry.consecutiveFailures}${entry.noBackend ? ' noBackend=true' : ''}`
        );
      }
    });

  let state: ConnectionState = 'online';
  let noBackend = false;
  let consecutiveFailures = 0;
  let lastContactAt = nowFn();
  let lastTransition: ConnectionTransitionLog | null = null;
  const logs: ConnectionTransitionLog[] = [];

  const listeners = new Set<ConnectionListener>();
  const recoveryListeners = new Set<RecoveryListener>();
  let tickHandler: TickHandler | null = null;

  let started = false;
  let inFlightPing: Promise<PingResult> | null = null;
  let offlineDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let offlineDebounceStartedAt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let tickInFlight = false;

  const getSnapshot = (): ConnectionSnapshot => ({
    state,
    noBackend,
    consecutiveFailures,
    lastContactAt,
    lastTransition,
  });

  const notifyListeners = () => {
    const snap = getSnapshot();
    listeners.forEach((cb) => {
      try {
        cb(snap);
      } catch {
        // ignore subscriber errors
      }
    });
  };

  const notifyRecovery = (from: ConnectionState) => {
    recoveryListeners.forEach((cb) => {
      try {
        cb(from);
      } catch {
        // ignore subscriber errors
      }
    });
  };

  const clearOfflineDebounce = () => {
    if (offlineDebounceTimer !== null) {
      clearTimer(offlineDebounceTimer);
      offlineDebounceTimer = null;
    }
    offlineDebounceStartedAt = 0;
  };

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
  };

  const transitionTo = (
    nextState: ConnectionState,
    meta: { trigger: string; url: string; status: number; durationMs: number; nextNoBackend?: boolean }
  ) => {
    const resolvedNoBackend = meta.nextNoBackend ?? noBackend;
    if (nextState === state && resolvedNoBackend === noBackend) {
      return;
    }

    const prevState = state;
    state = nextState;
    noBackend = resolvedNoBackend;

    const entry: ConnectionTransitionLog = {
      time: new Date(nowFn()).toISOString(),
      from: prevState,
      to: nextState,
      trigger: meta.trigger,
      url: meta.url,
      status: meta.status,
      durationMs: meta.durationMs,
      consecutiveFailures,
      noBackend,
    };
    lastTransition = entry;
    logs.push(entry);
    if (logs.length > MAX_TRANSITION_LOGS) {
      logs.shift();
    }
    emitLog(entry);
    notifyListeners();

    if (nextState === 'online' && prevState !== 'online') {
      notifyRecovery(prevState);
    }
  };

  const markServerReached = (meta: {
    trigger: string;
    url: string;
    status: number;
    durationMs: number;
    startedAt?: number;
    nextNoBackend?: boolean;
  }) => {
    // Ignore stale responses that began before navigator.onLine dropped to false
    if (
      offlineDebounceTimer !== null &&
      meta.startedAt !== undefined &&
      meta.startedAt <= offlineDebounceStartedAt &&
      !deps.isNavigatorOnline()
    ) {
      return;
    }
    clearOfflineDebounce();
    clearRetryTimer();
    consecutiveFailures = 0;
    lastContactAt = nowFn();
    transitionTo('online', {
      trigger: meta.trigger,
      url: meta.url,
      status: meta.status,
      durationMs: meta.durationMs,
      nextNoBackend: meta.nextNoBackend ?? false,
    });
  };

  const scheduleOfflineCheck = (trigger: string) => {
    if (deps.isNavigatorOnline()) {
      clearOfflineDebounce();
      return;
    }
    if (state === 'offline' || offlineDebounceTimer !== null) {
      return;
    }
    offlineDebounceStartedAt = nowFn();
    offlineDebounceTimer = setTimer(() => {
      offlineDebounceTimer = null;
      offlineDebounceStartedAt = 0;
      if (!deps.isNavigatorOnline()) {
        clearRetryTimer();
        transitionTo('offline', {
          trigger,
          url: 'navigator.onLine',
          status: 0,
          durationMs: OFFLINE_DEBOUNCE_MS,
          nextNoBackend: false,
        });
      }
    }, OFFLINE_DEBOUNCE_MS);
  };

  const scheduleBackoffRetry = (trigger: string) => {
    if (retryTimer !== null) return;
    if (!deps.isNavigatorOnline()) {
      scheduleOfflineCheck(trigger);
      return;
    }
    // Stop tight retry looping once we have confirmed NO SERVER (3 consecutive failures).
    // From there, recovery happens on the normal 20s visible tick, focus/online, or manual action.
    if (consecutiveFailures >= NO_SERVER_FAILURE_THRESHOLD) {
      return;
    }
    const backoffIndex = Math.min(Math.max(consecutiveFailures - 1, 0), RETRY_BACKOFF_MS.length - 1);
    const delayMs = RETRY_BACKOFF_MS[backoffIndex];
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (!deps.isNavigatorOnline()) {
        scheduleOfflineCheck(`${trigger}:backoff`);
        return;
      }
      if (!deps.isDocumentVisible() && state === 'online') {
        return;
      }
      void probeNow(`retry:${backoffIndex + 1}:${delayMs}ms`);
    }, delayMs);
  };

  const handlePingFailure = (result: PingResult, trigger: string) => {
    if (!deps.isNavigatorOnline()) {
      // Wait for the full 3s navigator.onLine debounce before switching to Offline
      scheduleOfflineCheck(`${trigger}:radio-off`);
      return;
    }

    clearOfflineDebounce();
    consecutiveFailures += 1;

    if (consecutiveFailures >= NO_SERVER_FAILURE_THRESHOLD) {
      clearRetryTimer();
      transitionTo('no-server', {
        trigger,
        url: result.url,
        status: result.status,
        durationMs: result.durationMs,
        nextNoBackend: false,
      });
      return;
    }

    // One or two failed pings: change NOTHING visible, retry with backoff (2s, 4s, 8s)
    scheduleBackoffRetry(trigger);
  };

  const probeNow = (trigger = 'manual'): Promise<PingResult> => {
    if (inFlightPing) {
      return inFlightPing;
    }

    inFlightPing = (async (): Promise<PingResult> => {
      const startedAt = nowFn();
      try {
        const res = await deps.ping(PING_TIMEOUT_MS, trigger);
        const durationMs = res.durationMs >= 0 ? res.durationMs : Math.max(0, nowFn() - startedAt);
        const normalized: PingResult = { ...res, durationMs };

        // Any HTTP response (status > 0) proves the server was reached — even 401/403/429/500!
        if (normalized.noBackend) {
          markServerReached({
            trigger,
            url: normalized.url,
            status: normalized.status,
            durationMs: normalized.durationMs,
            startedAt,
            nextNoBackend: true,
          });
          return normalized;
        }
        if (normalized.reachable || normalized.status > 0) {
          markServerReached({
            trigger,
            url: normalized.url,
            status: normalized.status,
            durationMs: normalized.durationMs,
            startedAt,
            nextNoBackend: false,
          });
          return normalized;
        }

        handlePingFailure(normalized, trigger);
        return normalized;
      } catch (err) {
        const failed: PingResult = {
          reachable: false,
          status: 0,
          url: '/api/health',
          durationMs: Math.max(0, nowFn() - startedAt),
          error: err instanceof Error ? err.message : 'Ping failed',
        };
        handlePingFailure(failed, trigger);
        return failed;
      } finally {
        inFlightPing = null;
      }
    })();

    return inFlightPing;
  };

  const runPollTick = async (trigger: string) => {
    if (tickInFlight) return;
    if (!deps.isDocumentVisible()) return;
    if (!deps.isNavigatorOnline()) {
      scheduleOfflineCheck(trigger);
      return;
    }

    tickInFlight = true;
    try {
      // Combine the 20s ping with the change feed when healthy & registered
      if (tickHandler && state === 'online' && consecutiveFailures === 0) {
        const outcome = await tickHandler(trigger);
        if (outcome === 'ok') {
          return;
        }
        if (outcome === 'network-error') {
          scheduleBackoffRetry(`${trigger}:change-feed`);
          return;
        }
        // 'skip' means no authenticated change-feed tick ran — fall through to /api/health
      }

      // Single /api/health ping when unauthenticated, recovering, or verifying after error
      const res = await probeNow(trigger);
      if ((res.reachable || res.status > 0) && !res.noBackend && tickHandler) {
        await tickHandler(`${trigger}:post-probe`);
      }
    } finally {
      tickInFlight = false;
    }
  };

  const recordServerContact = (event: ServerContactEvent) => {
    if (event.status <= 0) return;
    markServerReached({
      trigger: event.trigger || 'api-response',
      url: event.url,
      status: event.status,
      durationMs: event.durationMs,
      nextNoBackend: false,
    });
  };

  const recordNetworkError = (event: {
    url: string;
    status: number;
    durationMs: number;
    trigger?: string;
  }) => {
    // Only true network/unreachable errors (status === 0). Any HTTP status > 0 reached the server.
    if (event.status > 0) {
      recordServerContact(event);
      return;
    }
    if (!deps.isNavigatorOnline()) {
      scheduleOfflineCheck(event.trigger || 'network-error');
      return;
    }
    // One failed non-ping API request never flips state visibly; schedule backoff ping if none running.
    if (inFlightPing || retryTimer !== null) return;
    if (consecutiveFailures === 0) {
      // Kick off a single background health verification after 2s backoff without disturbing the UI.
      retryTimer = setTimer(() => {
        retryTimer = null;
        if (!deps.isNavigatorOnline()) {
          scheduleOfflineCheck('api-error:radio-off');
          return;
        }
        void probeNow(`api-error:${event.url}`);
      }, RETRY_BACKOFF_MS[0]);
    }
  };

  const handleBrowserOnline = () => {
    clearOfflineDebounce();
    clearRetryTimer();
    void probeNow('event:online').then((res) => {
      if ((res.reachable || res.status > 0) && !res.noBackend && tickHandler) {
        void tickHandler('event:online:flush');
      }
    });
  };

  const handleBrowserOffline = () => {
    scheduleOfflineCheck('event:offline');
  };

  const handleFocus = () => {
    if (!deps.isNavigatorOnline()) {
      scheduleOfflineCheck('event:focus');
      return;
    }
    if (state !== 'online' || consecutiveFailures > 0) {
      void probeNow('event:focus');
    }
  };

  const handlePageShow = () => {
    if (!deps.isNavigatorOnline()) {
      scheduleOfflineCheck('event:pageshow');
      return;
    }
    if (state !== 'online' || consecutiveFailures > 0) {
      void probeNow('event:pageshow');
    }
  };

  const handleVisibility = () => {
    if (!deps.isDocumentVisible()) return;
    if (!deps.isNavigatorOnline()) {
      scheduleOfflineCheck('event:visibilitychange');
      return;
    }
    if (state !== 'online' || consecutiveFailures > 0) {
      void probeNow('event:visibilitychange');
    } else {
      void runPollTick('event:visibilitychange');
    }
  };

  const start = (): (() => void) => {
    if (started) return () => {};
    started = true;

    const addWin =
      deps.addWindowListener ??
      (typeof window !== 'undefined' ? (t, fn) => window.addEventListener(t, fn) : undefined);
    const removeWin =
      deps.removeWindowListener ??
      (typeof window !== 'undefined' ? (t, fn) => window.removeEventListener(t, fn) : undefined);
    const addDoc =
      deps.addDocumentListener ??
      (typeof document !== 'undefined' ? (t, fn) => document.addEventListener(t, fn) : undefined);
    const removeDoc =
      deps.removeDocumentListener ??
      (typeof document !== 'undefined' ? (t, fn) => document.removeEventListener(t, fn) : undefined);

    addWin?.('online', handleBrowserOnline);
    addWin?.('offline', handleBrowserOffline);
    addWin?.('focus', handleFocus);
    addWin?.('pageshow', handlePageShow);
    addDoc?.('visibilitychange', handleVisibility);

    // Check initial radio state (debounced by 3s if false)
    if (!deps.isNavigatorOnline()) {
      scheduleOfflineCheck('startup:radio-off');
    } else if (deps.isDocumentVisible()) {
      void probeNow('startup');
    }

    // Single 20s visible-only poll interval (combined with change feed when authenticated)
    pollTimer = setInt(() => {
      void runPollTick('interval:20s');
    }, PING_INTERVAL_MS);

    const stopFn = () => {
      if (!started) return;
      started = false;
      clearOfflineDebounce();
      clearRetryTimer();
      if (pollTimer !== null) {
        clearInt(pollTimer);
        pollTimer = null;
      }
      removeWin?.('online', handleBrowserOnline);
      removeWin?.('offline', handleBrowserOffline);
      removeWin?.('focus', handleFocus);
      removeWin?.('pageshow', handlePageShow);
      removeDoc?.('visibilitychange', handleVisibility);
    };

    activeStop = stopFn;
    return stopFn;
  };

  let activeStop: (() => void) | null = null;

  return {
    start,
    stop: () => activeStop?.(),
    getSnapshot,
    getState: () => state,
    isOnline: () => state === 'online' && !noBackend,
    isOfflineOrNoServer: () => state === 'offline' || state === 'no-server',
    getLogs: () => [...logs],
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onRecoverOnline: (listener) => {
      recoveryListeners.add(listener);
      return () => {
        recoveryListeners.delete(listener);
      };
    },
    registerTickHandler: (handler) => {
      tickHandler = handler;
    },
    recordServerContact,
    recordNetworkError,
    probeNow,
  };
}

let pingRunner: ((timeoutMs: number, trigger: string) => Promise<PingResult>) | null = null;

export function registerConnectionPingRunner(
  runner: (timeoutMs: number, trigger: string) => Promise<PingResult>
): void {
  pingRunner = runner;
}

export const connectionManager = createConnectionManager({
  ping: async (timeoutMs, trigger) => {
    if (!pingRunner) {
      return {
        reachable: true,
        status: 0,
        url: '/api/health',
        durationMs: 0,
      };
    }
    return pingRunner(timeoutMs, trigger);
  },
  isNavigatorOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
  isDocumentVisible: () =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
});
