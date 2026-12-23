import { db } from '../db';
import type { School, SyncActionType, SyncQueueItem, UserAccount } from '../types';
import { hashSecret } from '../utils/authCrypto';
import { apiFetch, canCallCloudApi, getApiHealthStatus } from './apiClient';

export interface SyncStatusState {
  state: 'online' | 'offline' | 'syncing';
  pendingCount: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  source?: 'cloud' | 'local';
  authRequired?: boolean;
  noBackend?: boolean;
}

type SyncListener = (status: SyncStatusState) => void;

const listeners = new Set<SyncListener>();
let currentState: SyncStatusState = {
  state: typeof navigator !== 'undefined' && navigator.onLine ? 'online' : 'offline',
  pendingCount: 0,
  lastSyncedAt: null,
  lastError: null,
  noBackend: false,
};
let isSyncRunning = false;
let syncTimer: ReturnType<typeof setInterval> | null = null;
let started = false;
let onOnlineSyncTick: ((forceFull: boolean) => Promise<void>) | null = null;

export function registerOnlineSyncHandler(handler: ((forceFull: boolean) => Promise<void>) | null): void {
  onOnlineSyncTick = handler;
}

export function setSyncStatusPatch(patch: Partial<SyncStatusState>): void {
  emit(patch);
}

function emit(patch: Partial<SyncStatusState>) {
  currentState = { ...currentState, ...patch };
  for (const listener of listeners) {
    listener(currentState);
  }
}

export function getSyncStatus(): SyncStatusState {
  return currentState;
}

export function subscribeSyncStatus(listener: SyncListener): () => void {
  listeners.add(listener);
  listener(currentState);
  return () => {
    listeners.delete(listener);
  };
}

export async function refreshPendingCount(): Promise<number> {
  try {
    const count = await db.syncQueue.count();
    emit({ pendingCount: count });
    return count;
  } catch {
    return 0;
  }
}

export async function enqueueSyncAction(
  type: SyncActionType,
  payload: Record<string, unknown>,
  schoolId?: string
): Promise<void> {
  const item: SyncQueueItem = {
    id: `sync-${crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`}`,
    type,
    schoolId,
    payload,
    createdAt: new Date().toISOString(),
    attempts: 0,
  };
  await db.syncQueue.put(item);
  await refreshPendingCount();
}

export async function cacheSchoolFromServer(school: School): Promise<void> {
  await db.schools.put(school);
}

export async function cacheUserFromServer(
  serverUser: {
    id: string;
    schoolId?: string;
    username: string;
    fullName: string;
    role: UserAccount['role'];
    mustChangePin?: boolean;
    email?: string;
    phone?: string;
    linkedStudentIds?: number[];
  },
  plainSecretForOfflineCache?: string
): Promise<void> {
  const existing = await db.users.get(serverUser.id);
  const pinHash = plainSecretForOfflineCache
    ? await hashSecret(plainSecretForOfflineCache)
    : existing?.pinHash || '';

  await db.users.put({
    id: serverUser.id,
    schoolId: serverUser.schoolId,
    username: serverUser.username,
    fullName: serverUser.fullName,
    role: serverUser.role,
    mustChangePin: !!serverUser.mustChangePin,
    email: serverUser.email,
    phone: serverUser.phone,
    pinHash,
    linkedStudentIds: serverUser.linkedStudentIds?.length
      ? serverUser.linkedStudentIds
      : existing?.linkedStudentIds,
    assignedClassIds: existing?.assignedClassIds,
  });
}

export async function syncPendingQueue(): Promise<{
  synced: number;
  failed: number;
  offline: boolean;
  noBackend?: boolean;
  lastError: string | null;
}> {
  if (isSyncRunning) {
    return {
      synced: 0,
      failed: 0,
      offline: currentState.state === 'offline',
      noBackend: currentState.noBackend,
      lastError: currentState.lastError,
    };
  }

  isSyncRunning = true;
  let synced = 0;
  let failed = 0;
  let firstError: string | null = null;

  try {
    const health = await getApiHealthStatus();
    if (health.offline) {
      await refreshPendingCount();
      emit({
        state: 'offline',
        source: 'local',
        noBackend: !!health.noBackend,
        lastError: null,
      });
      return { synced: 0, failed: 0, offline: true, noBackend: !!health.noBackend, lastError: null };
    }
    if (!health.ok) {
      await refreshPendingCount();
      const errMsg = health.detail || 'Cloud database needs attention.';
      emit({ state: 'offline', source: 'local', noBackend: false, lastError: errMsg });
      return { synced: 0, failed: 0, offline: true, noBackend: false, lastError: errMsg };
    }

    const items = await db.syncQueue.orderBy('createdAt').toArray();
    if (items.length === 0) {
      if (!currentState.authRequired) {
        emit({
          state: 'online',
          source: 'cloud',
          noBackend: false,
          pendingCount: 0,
          lastError: null,
        });
      } else {
        emit({ noBackend: false, pendingCount: 0 });
      }
      return { synced: 0, failed: 0, offline: false, noBackend: false, lastError: null };
    }

    emit({ state: 'syncing', noBackend: false, pendingCount: items.length, lastError: null });

    const hasOnlineToken = canCallCloudApi();

    for (const item of items) {
      if (item.type === 'register_school') {
        const res = await apiFetch<{
          school: School;
          user: {
            id: string;
            schoolId: string;
            username: string;
            fullName: string;
            role: UserAccount['role'];
            mustChangePin: boolean;
            email?: string;
            phone?: string;
          };
        }>('/api/auth/register-school', {
          method: 'POST',
          body: item.payload,
          skipAuth: true,
        });

        if (res.ok && res.data) {
          await cacheSchoolFromServer(res.data.school);
          await cacheUserFromServer(
            res.data.user,
            typeof item.payload.adminPin === 'string' ? item.payload.adminPin : undefined
          );
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.status === 409) {
          // Already exists in D1 — treat as synced and clear queue item
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, {
            attempts: item.attempts + 1,
            lastError: res.error || 'Sync failed',
          });
          failed++;
        }
        continue;
      }

      // Privileged mutations require an active online D1 session token
      if (!hasOnlineToken) {
        continue;
      }

      if (item.type === 'create_user') {
        const res = await apiFetch<{
          user: {
            id: string;
            schoolId: string;
            username: string;
            fullName: string;
            role: UserAccount['role'];
            mustChangePin: boolean;
            email?: string;
            phone?: string;
          };
        }>('/api/users', {
          method: 'POST',
          body: item.payload,
        });

        if (res.ok || res.status === 409) {
          if (res.ok && res.data?.user) {
            await cacheUserFromServer(
              res.data.user,
              typeof item.payload.tempPin === 'string' ? item.payload.tempPin : undefined
            );
          }
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      } else if (item.type === 'reset_pin') {
        const userId = String(item.payload.userId || '');
        const res = await apiFetch(`/api/users/${encodeURIComponent(userId)}/reset-pin`, {
          method: 'POST',
          body: { newPin: item.payload.newPin },
        });
        if (res.ok || res.status === 404) {
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      } else if (item.type === 'delete_user') {
        const userId = String(item.payload.userId || '');
        const res = await apiFetch(`/api/users/${encodeURIComponent(userId)}`, {
          method: 'DELETE',
        });
        if (res.ok || res.status === 404) {
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      } else if (item.type === 'change_password') {
        const res = await apiFetch('/api/auth/change-password', {
          method: 'POST',
          body: { newPin: item.payload.newPin },
        });
        if (res.ok) {
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      } else if (item.type === 'update_school_status') {
        const schoolId = String(item.payload.schoolId || '');
        const status = String(item.payload.status || '');
        const res = await apiFetch(`/api/schools/${encodeURIComponent(schoolId)}/status`, {
          method: 'PATCH',
          body: { status },
        });
        if (res.ok || res.status === 404) {
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      } else if (item.type === 'upsert_assignment') {
        const res = await apiFetch('/api/assignments', {
          method: 'POST',
          body: item.payload,
          timeoutMs: 8000,
        });
        if (res.ok) {
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      } else if (item.type === 'delete_assignment') {
        const syncId = String(item.payload.syncId || '');
        const res = await apiFetch(`/api/assignments/${encodeURIComponent(syncId)}`, {
          method: 'DELETE',
        });
        if (res.ok || res.status === 404) {
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      } else if (item.type === 'submit_assignment_answer') {
        const res = await apiFetch('/api/assignment-submissions', {
          method: 'POST',
          body: item.payload,
          timeoutMs: 10000,
        });
        if (res.ok) {
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      } else if (item.type === 'grade_assignment_submission') {
        const syncId = String(item.payload.syncId || '');
        const res = await apiFetch(`/api/assignment-submissions/${encodeURIComponent(syncId)}/grade`, {
          method: 'PATCH',
          body: item.payload,
        });
        if (res.ok || res.status === 404) {
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      } else if (item.type === 'sync_batch') {
        const res = await apiFetch('/api/sync/push', {
          method: 'POST',
          body: item.payload,
          timeoutMs: 10000,
        });
        if (res.ok) {
          await db.syncQueue.delete(item.id);
          synced++;
        } else if (res.status === 401) {
          emit({ state: 'offline', source: 'local', authRequired: true });
          return { synced, failed, offline: true, lastError: null };
        } else if (res.offline) {
          emit({ state: 'offline', source: 'local', lastError: null });
          return { synced, failed, offline: true, lastError: null };
        } else {
          if (!firstError && res.error) firstError = res.error;
          await db.syncQueue.update(item.id, { attempts: item.attempts + 1, lastError: res.error });
          failed++;
        }
      }
    }

    const remaining = await refreshPendingCount();
    const queueErr = failed > 0 ? firstError || `${failed} item(s) failed to sync.` : null;
    emit({
      state: 'online',
      source: 'cloud',
      authRequired: false,
      noBackend: false,
      pendingCount: remaining,
      lastSyncedAt: new Date().toISOString(),
      lastError: queueErr,
    });
    return { synced, failed, offline: false, noBackend: false, lastError: queueErr };
  } finally {
    isSyncRunning = false;
  }
}

export function startAutoSync(): () => void {
  if (started) return () => {};
  started = true;

  let tickRunning = false;

  const runSyncCycle = async (forceFull = false) => {
    if (tickRunning) return;
    tickRunning = true;
    try {
      const wasOffline = currentState.state === 'offline';
      const result = await syncPendingQueue();
      if (!result.offline) {
        if (onOnlineSyncTick) {
          // On startup, reconnect after offline, or explicit refresh, pull full cloud truth
          await onOnlineSyncTick(forceFull || wasOffline);
        } else if (!currentState.authRequired) {
          emit({ state: 'online', source: 'cloud', noBackend: false, lastError: null });
        }
      }
    } finally {
      tickRunning = false;
    }
  };

  const handleOnline = () => {
    void runSyncCycle(true);
  };
  const handleOffline = () => {
    emit({ state: 'offline', source: 'local', noBackend: false, lastError: null });
  };
  const handleVisibility = () => {
    if (document.visibilityState === 'visible') {
      void runSyncCycle(false);
    }
  };
  const handleFocus = () => {
    void runSyncCycle(false);
  };
  const handlePageShow = () => {
    void runSyncCycle(true);
  };

  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);
  window.addEventListener('focus', handleFocus);
  window.addEventListener('pageshow', handlePageShow);
  document.addEventListener('visibilitychange', handleVisibility);

  // Cloud-first startup refresh immediately when app opens
  void refreshPendingCount().then(() => {
    void runSyncCycle(true);
  });

  // Fast 2.5-second background sync & reconnect loop while tab is visible (complements real-time SSE stream)
  syncTimer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      void runSyncCycle(false);
    }
  }, 2500);

  return () => {
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('offline', handleOffline);
    window.removeEventListener('focus', handleFocus);
    window.removeEventListener('pageshow', handlePageShow);
    document.removeEventListener('visibilitychange', handleVisibility);
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = null;
    started = false;
  };
}
