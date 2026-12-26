import { db, getCurrentSession, purgeUserReadCaches, setCurrentSession } from '../db';
import type { ConflictRecord, School, SyncActionType, SyncQueueItem, UserAccount } from '../types';
import { hashSecret } from '../utils/authCrypto';
import {
  apiFetch,
  canCallCloudApi,
  ensureCloudSession,
  getApiHealthStatus,
  restoreOnlineSession,
} from './apiClient';
import { connectionManager, PING_TIMEOUT_MS } from './connectionManager';
import { flushFileOutboxForUser } from './r2FileService';

export interface SyncStatusState {
  state: 'online' | 'offline' | 'no-server' | 'syncing';
  pendingCount: number;
  failedCount?: number;
  conflictCount?: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  source?: 'cloud' | 'local';
  authRequired?: boolean;
  noBackend?: boolean;
  accessRevokedWarning?: string | null;
}

const DEPENDENCY_PRIORITY: Record<string, number> = {
  classes: 10,
  students: 20,
  staff: 25,
  fees: 30,
  paymentProofs: 35,
  notices: 40,
  attendance: 45,
  calendarEvents: 50,
  settings: 55,
  assignments: 60,
  upsert_assignment: 60,
  delete_assignment: 62,
  assignmentSubmissions: 70,
  submit_assignment_answer: 70,
  grade_assignment_submission: 75,
};

const ONLINE_ONLY_QUEUE_TYPES = new Set<string>([
  'register_school',
  'create_user',
  'reset_pin',
  'delete_user',
  'change_password',
  'update_school_status',
]);

type SyncListener = (status: SyncStatusState) => void;

const listeners = new Set<SyncListener>();
let currentState: SyncStatusState = {
  state: 'online',
  pendingCount: 0,
  failedCount: 0,
  conflictCount: 0,
  lastSyncedAt: null,
  lastError: null,
  noBackend: false,
  accessRevokedWarning: null,
};
let isSyncRunning = false;
let started = false;
let onOnlineSyncTick: ((forceFull: boolean) => Promise<'ok' | 'network-error' | 'skip' | void>) | null = null;

export function registerOnlineSyncHandler(
  handler: ((forceFull: boolean) => Promise<'ok' | 'network-error' | 'skip' | void>) | null
): void {
  onOnlineSyncTick = handler;
}

function getEffectiveConnectionState(): 'online' | 'offline' | 'no-server' {
  return connectionManager.getState();
}

export function setSyncStatusPatch(patch: Partial<SyncStatusState>): void {
  // Never allow callers to directly override connectivity state to offline or no-server.
  // Only connectionManager owns offline / no-server transitions.
  const conn = connectionManager.getSnapshot();
  const safePatch: Partial<SyncStatusState> = { ...patch };
  if (safePatch.state === 'offline' || safePatch.state === 'no-server') {
    safePatch.state = conn.state;
  } else if (safePatch.state === 'online' && !safePatch.noBackend && conn.state !== 'online') {
    // Do not mask an active confirmed offline / no-server state unless connectionManager confirms online
    safePatch.state = conn.state;
  }
  emit(safePatch);
}

function emit(patch: Partial<SyncStatusState>) {
  const next = { ...currentState, ...patch };
  // Avoid redundant listener churn when nothing meaningfully changed
  if (
    next.state === currentState.state &&
    next.source === currentState.source &&
    next.pendingCount === currentState.pendingCount &&
    next.failedCount === currentState.failedCount &&
    next.conflictCount === currentState.conflictCount &&
    next.lastSyncedAt === currentState.lastSyncedAt &&
    next.lastError === currentState.lastError &&
    next.authRequired === currentState.authRequired &&
    next.noBackend === currentState.noBackend &&
    next.accessRevokedWarning === currentState.accessRevokedWarning
  ) {
    return;
  }
  currentState = next;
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
    const session = getCurrentSession();
    const userId = session?.userId;
    const allQueue = await db.syncQueue.toArray();
    const userQueue = allQueue.filter((q) => !userId || !q.userId || q.userId === userId);
    const allFiles = await db.fileOutbox.toArray();
    const userFiles = allFiles.filter((f) => !userId || f.userId === userId);

    const pendingCount =
      userQueue.filter((q) => q.status === 'Pending' || !q.status).length +
      userFiles.filter((f) => f.status === 'Pending').length;
    const failedCount =
      userQueue.filter((q) => q.status === 'Failed').length +
      userFiles.filter((f) => f.status === 'Failed').length;
    const conflictCount =
      userQueue.filter((q) => q.status === 'Conflict').length +
      (await db.conflicts.where('status').equals('Open').count());

    emit({ pendingCount, failedCount, conflictCount });
    return pendingCount;
  } catch {
    return 0;
  }
}

export async function enqueueSyncAction(
  type: SyncActionType,
  payload: Record<string, unknown>,
  schoolId?: string,
  meta?: {
    entity?: string;
    recordId?: string;
    operation?: 'upsert' | 'delete';
    baseVersion?: number;
    dependencyOrder?: number;
  }
): Promise<string> {
  if (ONLINE_ONLY_QUEUE_TYPES.has(type)) {
    throw new Error('Needs internet: security, user management, and school approval actions cannot be queued offline.');
  }
  const session = getCurrentSession();
  const uuid =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const entity = meta?.entity || (typeof payload.entity === 'string' ? payload.entity : type);
  const recordId =
    meta?.recordId ||
    String(payload.recordId || payload.syncId || payload.id || uuid);
  const dependencyOrder =
    meta?.dependencyOrder ?? DEPENDENCY_PRIORITY[entity] ?? DEPENDENCY_PRIORITY[type] ?? 50;

  // Deduplicate pending item for exact same user+entity+recordId (except fees/paymentProofs which remain append-only by ID)
  if (session?.userId && entity !== 'fees' && entity !== 'paymentProofs') {
    const existing = await db.syncQueue
      .where('status')
      .equals('Pending')
      .filter((q) => q.userId === session.userId && q.entity === entity && q.recordId === recordId)
      .first();
    if (existing) {
      await db.syncQueue.update(existing.id, {
        payload,
        operation: meta?.operation || existing.operation,
        deviceTime: new Date().toISOString(),
        baseVersion: meta?.baseVersion ?? existing.baseVersion,
      });
      await refreshPendingCount();
      return existing.id;
    }
  }

  const item: SyncQueueItem = {
    id: uuid,
    userId: session?.userId,
    type,
    schoolId: schoolId || session?.schoolId,
    entity,
    recordId,
    operation: meta?.operation || (type === 'delete_assignment' ? 'delete' : 'upsert'),
    baseVersion: meta?.baseVersion,
    deviceTime: new Date().toISOString(),
    dependencyOrder,
    status: 'Pending',
    payload,
    createdAt: new Date().toISOString(),
    attempts: 0,
  };
  await db.syncQueue.put(item);
  await refreshPendingCount();
  return uuid;
}

export async function retryOutboxItem(itemId: string): Promise<void> {
  const item = await db.syncQueue.get(itemId);
  if (!item) return;
  if (ONLINE_ONLY_QUEUE_TYPES.has(item.type)) return;
  await db.syncQueue.update(itemId, { status: 'Pending', lastError: undefined });
  await refreshPendingCount();
  await syncPendingQueue();
}

export async function retryAllFailedOutbox(): Promise<void> {
  const session = getCurrentSession();
  const failed = await db.syncQueue.where('status').equals('Failed').toArray();
  for (const item of failed) {
    if (session?.userId && item.userId && item.userId !== session.userId) continue;
    if (ONLINE_ONLY_QUEUE_TYPES.has(item.type)) continue;
    await db.syncQueue.update(item.id, { status: 'Pending', lastError: undefined });
  }
  const failedFiles = await db.fileOutbox.where('status').equals('Failed').toArray();
  for (const f of failedFiles) {
    if (session?.userId && f.userId !== session.userId) continue;
    await db.fileOutbox.update(f.id, { status: 'Pending', lastError: undefined });
  }
  await refreshPendingCount();
  await syncPendingQueue();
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
    assignedClassIds?: number[];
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
    assignedClassIds: serverUser.assignedClassIds?.length
      ? serverUser.assignedClassIds
      : existing?.assignedClassIds,
  });
}

async function freezeOutboxAndPurgeDisallowedCache(
  userId: string,
  reason: string
): Promise<void> {
  const pending = await db.syncQueue
    .where('status')
    .equals('Pending')
    .filter((q) => !q.userId || q.userId === userId)
    .toArray();
  for (const q of pending) {
    await db.syncQueue.update(q.id, {
      userId,
      status: 'Failed',
      lastError: reason,
    });
  }
  await purgeUserReadCaches(userId);
}

export async function refreshConflictsFromServer(schoolId: string): Promise<void> {
  const session = getCurrentSession();
  if (!session || ['Student', 'Parent'].includes(session.role)) return;
  const res = await apiFetch<{ conflicts?: ConflictRecord[] }>(
    `/api/conflicts?schoolId=${encodeURIComponent(schoolId)}`,
    { timeoutMs: PING_TIMEOUT_MS }
  );
  if (res.ok && Array.isArray(res.data?.conflicts)) {
    await db.conflicts.clear();
    if (res.data.conflicts.length > 0) {
      await db.conflicts.bulkPut(res.data.conflicts);
    }
  }
}

export async function syncPendingQueue(options?: { skipHealthCheck?: boolean }): Promise<{
  synced: number;
  failed: number;
  offline: boolean;
  noServer?: boolean;
  noBackend?: boolean;
  authRequired?: boolean;
  lastError: string | null;
}> {
  if (isSyncRunning) {
    const conn = getEffectiveConnectionState();
    return {
      synced: 0,
      failed: 0,
      offline: conn === 'offline',
      noServer: conn === 'no-server',
      noBackend: currentState.noBackend,
      authRequired: currentState.authRequired,
      lastError: currentState.lastError,
    };
  }

  isSyncRunning = true;
  let synced = 0;
  let failed = 0;
  let firstError: string | null = null;

  try {
    if (!options?.skipHealthCheck) {
      const health = await getApiHealthStatus();
      if (health.offline) {
        await refreshPendingCount();
        const conn = getEffectiveConnectionState();
        if (health.noBackend) {
          emit({ state: 'online', source: 'local', noBackend: true, lastError: null });
          return { synced: 0, failed: 0, offline: true, noBackend: true, lastError: null };
        }
        return {
          synced: 0,
          failed: 0,
          offline: conn === 'offline',
          noServer: conn === 'no-server',
          noBackend: false,
          lastError: null,
        };
      }
      if (!health.ok) {
        await refreshPendingCount();
        const errMsg = health.detail || 'Cloud database error.';
        emit({ state: 'online', source: 'cloud', noBackend: false, lastError: errMsg });
        return { synced: 0, failed: 0, offline: false, noBackend: false, lastError: errMsg };
      }
    }

    // Revalidate active server session on startup/reconnect
    const cachedSession = getCurrentSession();
    if (cachedSession?.userId) {
      const restored = await restoreOnlineSession();
      if (restored.status === 'unauthenticated') {
        const msg = restored.error || 'Session expired or account disabled on server. Sign in online to review queued items.';
        await freezeOutboxAndPurgeDisallowedCache(cachedSession.userId, msg);
        await refreshPendingCount();
        emit({
          state: 'online',
          source: 'local',
          authRequired: true,
          noBackend: false,
          accessRevokedWarning: msg,
          lastError: msg,
        });
        return { synced: 0, failed: 0, offline: false, authRequired: true, lastError: msg };
      }

      if (restored.status === 'authenticated' && restored.user) {
        const roleChanged = restored.user.role !== cachedSession.role;
        const schoolChanged =
          (restored.user.schoolId || '').toLowerCase() !== (cachedSession.schoolId || '').toLowerCase();

        if (roleChanged || schoolChanged) {
          const msg = `Account permissions updated on server (${restored.user.role}). Queued actions held for review.`;
          await freezeOutboxAndPurgeDisallowedCache(cachedSession.userId, msg);
          setCurrentSession({
            ...cachedSession,
            role: restored.user.role,
            schoolId: restored.user.schoolId || cachedSession.schoolId,
            fullName: restored.user.fullName || cachedSession.fullName,
            linkedStudentIds: restored.user.linkedStudentIds,
            assignedClassIds: restored.user.assignedClassIds,
            mfaVerified: restored.user.mfaVerified,
            expiresAt: restored.user.expiresAt,
          });
          emit({ accessRevokedWarning: msg });
        } else {
          // Keep session metadata fresh
          setCurrentSession({
            ...cachedSession,
            linkedStudentIds: restored.user.linkedStudentIds ?? cachedSession.linkedStudentIds,
            assignedClassIds: restored.user.assignedClassIds ?? cachedSession.assignedClassIds,
            mfaVerified: restored.user.mfaVerified,
            expiresAt: restored.user.expiresAt,
          });
        }
      }
    }

    const activeUserId = getCurrentSession()?.userId;
    if (activeUserId && (await ensureCloudSession())) {
      await flushFileOutboxForUser(activeUserId);
    }

    // Fetch queued items belonging to the signed-in user that are awaiting send
    const rawItems = await db.syncQueue.toArray();
    const userPending = rawItems
      .filter((i) => {
        if (activeUserId && i.userId && i.userId !== activeUserId) return false;
        const st = i.status || 'Pending';
        return st === 'Pending';
      })
      .sort((a, b) => {
        const pa = a.dependencyOrder ?? DEPENDENCY_PRIORITY[a.entity || a.type] ?? 50;
        const pb = b.dependencyOrder ?? DEPENDENCY_PRIORITY[b.entity || b.type] ?? 50;
        if (pa !== pb) return pa - pb;
        return (a.createdAt || '').localeCompare(b.createdAt || '');
      });

    if (userPending.length === 0) {
      const remaining = await refreshPendingCount();
      if (!currentState.authRequired) {
        emit({
          state: 'online',
          source: 'cloud',
          noBackend: false,
          pendingCount: remaining,
          lastError: currentState.accessRevokedWarning || null,
        });
      }
      return { synced: 0, failed: 0, offline: false, noBackend: false, lastError: null };
    }

    emit({ state: 'syncing', noBackend: false, pendingCount: userPending.length, lastError: null });

    const hasOnlineToken = await ensureCloudSession();
    if (!hasOnlineToken) {
      await refreshPendingCount();
      emit({
        state: 'online',
        source: 'local',
        authRequired: true,
        noBackend: false,
        lastError: 'Cloud session needed — sign in online to upload pending changes.',
      });
      return { synced: 0, failed: 0, offline: false, authRequired: true, lastError: 'Auth required' };
    }

    // Block online-only actions cleanly if somehow found in queue
    const sendable: SyncQueueItem[] = [];
    for (const item of userPending) {
      if (ONLINE_ONLY_QUEUE_TYPES.has(item.type)) {
        const err = 'Needs internet: security, user management, and school approval actions must execute online directly.';
        await db.syncQueue.update(item.id, { status: 'Failed', lastError: err });
        failed++;
        if (!firstError) firstError = err;
      } else {
        sendable.push(item);
      }
    }

    if (sendable.length > 0) {
      const schoolId = getCurrentSession()?.schoolId || sendable[0].schoolId || 'comfort-academy';

      type OutboxWireItem = {
        uuid: string;
        action: string;
        entity: string;
        recordId: string;
        operation: 'upsert' | 'delete';
        baseVersion?: number;
        deviceTime: string;
        dependencyOrder: number;
        data: Record<string, unknown> | null;
      };

      const wireToQueueMap = new Map<string, SyncQueueItem>();
      const wireItems: OutboxWireItem[] = [];

      for (const item of sendable) {
        if (item.type === 'sync_batch' && Array.isArray(item.payload?.mutations)) {
          const muts = item.payload.mutations as Array<{
            table: string;
            recordId: string;
            data: Record<string, unknown> | null;
            deleted?: boolean;
            updatedAt?: string;
            baseVersion?: number;
          }>;
          muts.forEach((m, idx) => {
            const subUuid = `${item.id}:${idx}`;
            wireToQueueMap.set(subUuid, item);
            wireItems.push({
              uuid: subUuid,
              action: 'sync_batch',
              entity: m.table,
              recordId: m.recordId,
              operation: m.deleted ? 'delete' : 'upsert',
              baseVersion: m.baseVersion ?? (typeof m.data?.version === 'number' ? m.data.version : undefined),
              deviceTime: m.updatedAt || item.deviceTime || item.createdAt,
              dependencyOrder: DEPENDENCY_PRIORITY[m.table] ?? 50,
              data: m.data ?? {},
            });
          });
        } else {
          const entity =
            item.entity ||
            (item.type === 'upsert_assignment' || item.type === 'delete_assignment'
              ? 'assignments'
              : item.type === 'submit_assignment_answer' || item.type === 'grade_assignment_submission'
                ? 'assignmentSubmissions'
                : String(item.type));
          const recordId =
            item.recordId ||
            String(item.payload?.syncId || item.payload?.recordId || item.payload?.id || item.id);
          wireToQueueMap.set(item.id, item);
          wireItems.push({
            uuid: item.id,
            action: item.type,
            entity,
            recordId,
            operation: item.operation || (item.type === 'delete_assignment' ? 'delete' : 'upsert'),
            baseVersion: item.baseVersion ?? (typeof item.payload?.version === 'number' ? (item.payload.version as number) : undefined),
            deviceTime: item.deviceTime || item.createdAt,
            dependencyOrder: item.dependencyOrder ?? DEPENDENCY_PRIORITY[entity] ?? 50,
            data: item.payload || {},
          });
        }
      }

      // Send in compact chunks (15 wire items) with adaptive split-retry so Cloudflare D1 limits are never hit
      const sendOutboxChunk = async (chunk: OutboxWireItem[]): Promise<void> => {
        if (chunk.length === 0) return;
        const res = await apiFetch<{
          ok: boolean;
          serverTime: string;
          code?: string;
          results: Array<{
            uuid: string;
            entity: string;
            recordId: string;
            status: 'Synced' | 'Failed' | 'Conflict';
            version?: number;
            syncId?: string;
            classNumId?: number;
            classRecord?: Record<string, unknown>;
            officialReceiptNumber?: string;
            duplicateWarning?: string;
            conflictId?: string;
            error?: string;
          }>;
        }>('/api/sync/outbox', {
          method: 'POST',
          body: { schoolId, items: chunk },
          timeoutMs: 12000,
        });

        if (res.offline) {
          const conn = getEffectiveConnectionState();
          throw { __offline: true, noBackend: !!res.noBackend, conn };
        }
        if (res.authFailure) {
          throw { __auth: true, error: res.error || 'Authentication failed during sync.' };
        }
        if (!res.ok || !res.data?.results) {
          const err = res.error || `Sync failed (${res.status})`;
          const shouldSplit =
            chunk.length > 1 &&
            (res.status === 503 || res.status === 413 || /batch|subrequest|too large|Worker invocation/i.test(err));
          if (shouldSplit) {
            const mid = Math.ceil(chunk.length / 2);
            await sendOutboxChunk(chunk.slice(0, mid));
            await sendOutboxChunk(chunk.slice(mid));
            return;
          }
          if (!firstError) firstError = err;
          for (const w of chunk) {
            const q = wireToQueueMap.get(w.uuid);
            if (q) {
              await db.syncQueue.update(q.id, {
                status: 'Failed',
                attempts: q.attempts + 1,
                lastError: err,
              });
            }
          }
          failed += chunk.length;
          return;
        }

        // Apply per-item results back to outbox & local Dexie caches
        const batchOutcomes = new Map<string, { statuses: Set<string>; err?: string; receipt?: string; dup?: string; conflictId?: string }>();
        for (const r of res.data.results) {
          const parentQueue = wireToQueueMap.get(r.uuid);
          if (!parentQueue) continue;
          const prev = batchOutcomes.get(parentQueue.id) || { statuses: new Set<string>() };
          prev.statuses.add(r.status);
          if (r.error) prev.err = r.error;
          if (r.officialReceiptNumber) prev.receipt = r.officialReceiptNumber;
          if (r.duplicateWarning) prev.dup = r.duplicateWarning;
          if (r.conflictId) prev.conflictId = r.conflictId;
          batchOutcomes.set(parentQueue.id, prev);

          // Reconcile dedicated classes table responses echo-free
          if (r.entity === 'classes' && typeof window !== 'undefined') {
            if (r.status === 'Synced' && r.classRecord) {
              window.dispatchEvent(
                new CustomEvent('comfort:reconcile-class', {
                  detail: {
                    status: 'Synced',
                    syncId: r.syncId || r.recordId,
                    classRecord: r.classRecord,
                  },
                })
              );
            } else if (r.status === 'Conflict') {
              window.dispatchEvent(
                new CustomEvent('comfort:reconcile-class', {
                  detail: {
                    status: 'Conflict',
                    syncId: r.syncId || r.recordId,
                  },
                })
              );
            }
          }

          // Patch local Fee/Submission version & official receipt immediately
          if (r.status === 'Synced') {
            if (r.entity === 'fees' && /^\d+$/.test(r.recordId)) {
              const fid = Number(r.recordId);
              const existingFee = await db.fees.get(fid);
              if (existingFee) {
                await db.fees.update(fid, {
                  receiptNumber: r.officialReceiptNumber || existingFee.receiptNumber,
                  officialReceiptNumber: r.officialReceiptNumber || existingFee.officialReceiptNumber,
                  duplicateWarning: r.duplicateWarning,
                  syncStatus: 'Synced',
                  version: r.version ?? existingFee.version,
                });
              }
            } else if (r.entity === 'paymentProofs' && /^\d+$/.test(r.recordId)) {
              const pid = Number(r.recordId);
              await db.paymentProofs.update(pid, {
                duplicateWarning: r.duplicateWarning,
                syncStatus: 'Synced',
                version: r.version,
              });
            }
          } else if (r.status === 'Conflict') {
            if (r.entity === 'fees' && /^\d+$/.test(r.recordId)) {
              await db.fees.update(Number(r.recordId), { syncStatus: 'Conflict' });
            } else if (r.entity === 'students' && /^\d+$/.test(r.recordId)) {
              await db.students.update(Number(r.recordId), { syncStatus: 'Conflict' });
            }
          }
        }

        let anyConflict = false;
        for (const [qId, outcome] of batchOutcomes.entries()) {
          const qItem = sendable.find((s) => s.id === qId);
          if (outcome.statuses.has('Conflict')) {
            anyConflict = true;
            await db.syncQueue.update(qId, {
              status: 'Conflict',
              conflictId: outcome.conflictId,
              lastError: outcome.err || 'Version conflict detected — review in Sync Centre.',
            });
            failed++;
            if (!firstError && outcome.err) firstError = outcome.err;
          } else if (outcome.statuses.has('Failed')) {
            await db.syncQueue.update(qId, {
              status: 'Failed',
              attempts: (qItem?.attempts || 0) + 1,
              lastError: outcome.err || 'Failed to sync item.',
            });
            failed++;
            if (!firstError && outcome.err) firstError = outcome.err;
          } else {
            await db.syncQueue.update(qId, {
              status: 'Synced',
              lastError: undefined,
              officialReceiptNumber: outcome.receipt,
              duplicateWarning: outcome.dup,
            });
            synced++;
          }
        }

        if (anyConflict) {
          await refreshConflictsFromServer(schoolId);
        }
      };

      for (let i = 0; i < wireItems.length; i += 15) {
        const chunk = wireItems.slice(i, i + 15);
        try {
          await sendOutboxChunk(chunk);
        } catch (ctrl: unknown) {
          const c = ctrl as { __offline?: boolean; noBackend?: boolean; conn?: string; __auth?: boolean; error?: string };
          if (c?.__offline) {
            return {
              synced,
              failed,
              offline: c.conn === 'offline' || !!c.noBackend,
              noServer: c.conn === 'no-server',
              noBackend: !!c.noBackend,
              lastError: null,
            };
          }
          if (c?.__auth) {
            emit({
              state: 'online',
              source: 'local',
              authRequired: true,
              lastError: c.error || 'Authentication failed during sync.',
            });
            return { synced, failed, offline: false, authRequired: true, lastError: c.error || null };
          }
          throw ctrl;
        }
      }
    }

    const remaining = await refreshPendingCount();
    const queueErr = failed > 0 ? firstError || `${failed} item(s) need attention in Sync Centre.` : null;
    emit({
      state: 'online',
      source: 'cloud',
      authRequired: false,
      noBackend: false,
      pendingCount: remaining,
      lastSyncedAt: new Date().toISOString(),
      lastError: queueErr,
    });
    return { synced, failed, offline: false, noBackend: false, authRequired: false, lastError: queueErr };
  } finally {
    isSyncRunning = false;
  }
}

export function startAutoSync(): () => void {
  if (started) return () => {};
  started = true;

  let tickRunning = false;

  const runSyncCycle = async (forceFull = false, skipHealthCheck = false): Promise<'ok' | 'network-error' | 'skip'> => {
    if (tickRunning) return 'skip';
    tickRunning = true;
    try {
      // Combine the 20s visible ping with the change feed when online & authenticated
      if (skipHealthCheck && !canCallCloudApi() && !getCurrentSession()) {
        return 'skip';
      }

      const result = await syncPendingQueue({ skipHealthCheck });
      if (result.noBackend) {
        return 'ok';
      }
      if (result.offline || result.noServer) {
        return 'network-error';
      }

      if (onOnlineSyncTick) {
        const tickRes = await onOnlineSyncTick(forceFull);
        if (tickRes === 'network-error') {
          return 'network-error';
        }
      } else if (!currentState.authRequired) {
        emit({ state: 'online', source: 'cloud', noBackend: false, lastError: null });
      }
      return 'ok';
    } finally {
      tickRunning = false;
    }
  };

  // Single source of truth: subscribe to connectionManager state snapshots
  const unsubConnection = connectionManager.subscribe((snap) => {
    if (snap.state === 'offline') {
      emit({ state: 'offline', source: 'local', noBackend: false, lastError: null });
    } else if (snap.state === 'no-server') {
      emit({ state: 'no-server', source: 'local', noBackend: false, lastError: null });
    } else if (snap.noBackend) {
      emit({ state: 'online', source: 'local', noBackend: true, lastError: null });
    } else {
      // Recovered online — update banner state without forcing screen remounts
      emit({
        state: 'online',
        source: 'cloud',
        noBackend: false,
      });
    }
  });

  // When transitioning back to 'online' from 'offline' or 'no-server', flush outbox immediately
  const unsubRecovery = connectionManager.onRecoverOnline(() => {
    void refreshPendingCount().then(() => {
      void runSyncCycle(true, true);
    });
  });

  // Register the single combined 20s visible tick with connectionManager
  connectionManager.registerTickHandler(async (trigger) => {
    const forceFull = trigger.includes('post-probe') || trigger.includes('flush');
    // On regular 20s visible interval while authenticated, let change-feed serve as the ping
    const combineWithChangeFeed =
      trigger === 'interval:20s' && connectionManager.isOnline() && canCallCloudApi();
    if (trigger === 'interval:20s' && !canCallCloudApi() && !getCurrentSession()) {
      return 'skip';
    }
    return runSyncCycle(forceFull, combineWithChangeFeed || trigger.includes('post-probe'));
  });

  const stopManager = connectionManager.start();

  // Populate pending badge counts immediately from local outbox without triggering extra network probes
  void refreshPendingCount();

  return () => {
    unsubConnection();
    unsubRecovery();
    connectionManager.registerTickHandler(null);
    stopManager();
    started = false;
  };
}
