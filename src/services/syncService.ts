import { db, getCurrentSession, purgeUserReadCaches, setCurrentSession } from '../db';
import type { ConflictRecord, School, SyncActionType, SyncQueueItem, UserAccount } from '../types';
import { hashSecret } from '../utils/authCrypto';
import {
  apiFetch,
  ensureCloudSession,
  getApiHealthStatus,
  getLastServerContactAt,
  onApiNetworkFailure,
  onApiServerContact,
  restoreOnlineSession,
} from './apiClient';
import { flushFileOutboxForUser } from './r2FileService';

export interface SyncStatusState {
  state: 'online' | 'offline' | 'syncing';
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
let syncTimer: ReturnType<typeof setInterval> | null = null;
let started = false;
let onOnlineSyncTick: ((forceFull: boolean) => Promise<void>) | null = null;

// Consecutive failure hysteresis so active Wi-Fi/mobile connections NEVER blink offline on a blip
let consecutiveOfflineConfirmations = 0;
let lastConfirmedOnlineAt = Date.now();
const OFFLINE_CONFIRM_THRESHOLD_ONLINE = 3; // 3 consecutive failed health checks when browser reports connected
const OFFLINE_CONFIRM_THRESHOLD_RADIO_OFF = 2; // 2 fast failed checks when browser reports radio off / Airplane mode
const RECENT_CONTACT_GRACE_MS = 8000;

export function registerOnlineSyncHandler(handler: ((forceFull: boolean) => Promise<void>) | null): void {
  onOnlineSyncTick = handler;
}

export function reportOnlineConfirmed(patch?: Partial<SyncStatusState>): void {
  consecutiveOfflineConfirmations = 0;
  lastConfirmedOnlineAt = Date.now();
  emit({
    state: 'online',
    source: 'cloud',
    noBackend: false,
    ...(patch || {}),
  });
}

/**
 * Gate any offline transition behind consecutive failed health checks + recent server contact grace.
 * Returns true only when the app has genuinely confirmed it cannot reach the server.
 */
export function confirmOfflineTransition(noBackend = false): boolean {
  if (noBackend) {
    consecutiveOfflineConfirmations = 0;
    emit({
      state: 'online',
      source: 'local',
      noBackend: true,
      lastError: null,
    });
    return true;
  }

  // Already confirmed offline — stay offline quietly until recovery succeeds
  if (currentState.state === 'offline') {
    return true;
  }

  const lastContact = Math.max(lastConfirmedOnlineAt, getLastServerContactAt());
  const radioReportsOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const threshold = radioReportsOffline
    ? OFFLINE_CONFIRM_THRESHOLD_RADIO_OFF
    : OFFLINE_CONFIRM_THRESHOLD_ONLINE;

  consecutiveOfflineConfirmations += 1;

  // Stay visibly online during transient blips or right after receiving a real server response
  if (
    consecutiveOfflineConfirmations < threshold ||
    (!radioReportsOffline && Date.now() - lastContact < RECENT_CONTACT_GRACE_MS)
  ) {
    return false;
  }

  emit({
    state: 'offline',
    source: 'local',
    noBackend: false,
    lastError: null,
  });
  return true;
}

export function setSyncStatusPatch(patch: Partial<SyncStatusState>): void {
  // Never allow any caller to blink straight to 'offline' without passing hysteresis
  if (patch.state === 'offline') {
    confirmOfflineTransition(false);
    return;
  }
  if (patch.state === 'online' && !patch.noBackend) {
    consecutiveOfflineConfirmations = 0;
    lastConfirmedOnlineAt = Date.now();
  }
  emit(patch);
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
    { timeoutMs: 8000 }
  );
  if (res.ok && Array.isArray(res.data?.conflicts)) {
    await db.conflicts.clear();
    if (res.data.conflicts.length > 0) {
      await db.conflicts.bulkPut(res.data.conflicts);
    }
  }
}

export async function syncPendingQueue(): Promise<{
  synced: number;
  failed: number;
  offline: boolean;
  noBackend?: boolean;
  authRequired?: boolean;
  lastError: string | null;
}> {
  if (isSyncRunning) {
    return {
      synced: 0,
      failed: 0,
      offline: currentState.state === 'offline',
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
    const health = await getApiHealthStatus();
    if (health.offline) {
      await refreshPendingCount();
      if (health.noBackend) {
        confirmOfflineTransition(true);
        return { synced: 0, failed: 0, offline: true, noBackend: true, lastError: null };
      }
      const becameOffline = confirmOfflineTransition(false);
      return { synced: 0, failed: 0, offline: becameOffline, noBackend: false, lastError: null };
    }
    consecutiveOfflineConfirmations = 0;
    lastConfirmedOnlineAt = Date.now();
    if (!health.ok) {
      await refreshPendingCount();
      const errMsg = health.detail || 'Cloud database error.';
      emit({ state: 'online', source: 'cloud', noBackend: false, lastError: errMsg });
      return { synced: 0, failed: 0, offline: false, noBackend: false, lastError: errMsg };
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

      // Send in chunks of up to 100 wire items
      for (let i = 0; i < wireItems.length; i += 100) {
        const chunk = wireItems.slice(i, i + 100);
        const res = await apiFetch<{
          ok: boolean;
          serverTime: string;
          results: Array<{
            uuid: string;
            entity: string;
            recordId: string;
            status: 'Synced' | 'Failed' | 'Conflict';
            version?: number;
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
          const becameOffline = confirmOfflineTransition(!!res.noBackend);
          return { synced, failed, offline: becameOffline, noBackend: !!res.noBackend, lastError: null };
        }
        if (res.authFailure) {
          emit({
            state: 'online',
            source: 'local',
            authRequired: true,
            lastError: res.error || 'Authentication failed during sync.',
          });
          return { synced, failed, offline: false, authRequired: true, lastError: res.error || null };
        }
        if (!res.ok || !res.data?.results) {
          const err = res.error || `Sync failed (${res.status})`;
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
          continue;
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

  const runSyncCycle = async (forceFull = false) => {
    if (tickRunning) return;
    tickRunning = true;
    try {
      const wasOffline = currentState.state === 'offline';
      const result = await syncPendingQueue();
      if (!result.offline) {
        if (onOnlineSyncTick) {
          await onOnlineSyncTick(forceFull || wasOffline);
        } else if (!currentState.authRequired) {
          emit({ state: 'online', source: 'cloud', noBackend: false, lastError: null });
        }
      }
    } finally {
      tickRunning = false;
    }
  };

  let recoveryTimer: ReturnType<typeof setInterval> | null = null;
  let confirmingInFlight = false;

  const confirmAndHandleConnectivity = async (forceFull = false) => {
    if (confirmingInFlight) return;
    confirmingInFlight = true;
    try {
      const health = await getApiHealthStatus();
      if (health.offline) {
        confirmOfflineTransition(!!health.noBackend);
        return;
      }
      // Server IS reachable — reset failure counter immediately and stay rock-solid online
      const wasOffline = currentState.state === 'offline';
      consecutiveOfflineConfirmations = 0;
      lastConfirmedOnlineAt = Date.now();
      if (wasOffline || forceFull) {
        await runSyncCycle(true);
      } else if (!currentState.authRequired) {
        emit({
          state: 'online',
          source: 'cloud',
          noBackend: false,
          lastError: health.ok ? currentState.accessRevokedWarning || null : health.detail || null,
        });
      }
    } finally {
      confirmingInFlight = false;
    }
  };

  // Any real HTTP response from ANY endpoint instantly cancels pending offline counts & restores online
  const unsubServerContact = onApiServerContact(() => {
    const wasOffline = currentState.state === 'offline';
    consecutiveOfflineConfirmations = 0;
    lastConfirmedOnlineAt = Date.now();
    if (wasOffline) {
      emit({ state: 'online', source: 'cloud', noBackend: false, lastError: null });
      void runSyncCycle(true);
    }
  });

  const handleOnline = () => {
    consecutiveOfflineConfirmations = 0;
    void runSyncCycle(true);
  };
  const handleOffline = () => {
    // Do NOT trust navigator.onLine / browser 'offline' events alone (frequent false positives
    // during Wi-Fi <-> mobile data handoffs). Confirm against GET /api/health with hysteresis.
    void confirmAndHandleConnectivity(false);
  };
  const handleVisibility = () => {
    // Stop polling when hidden; sync at once on return
    if (document.visibilityState === 'visible') {
      void runSyncCycle(currentState.state === 'offline');
    }
  };
  const handleFocus = () => {
    void runSyncCycle(currentState.state === 'offline');
  };
  const handlePageShow = () => {
    void runSyncCycle(true);
  };

  // Recheck health/connectivity on any failed network request (never flip offline from one error)
  const unsubNetFail = onApiNetworkFailure(() => {
    void confirmAndHandleConnectivity(false);
  });

  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);
  window.addEventListener('focus', handleFocus);
  window.addEventListener('pageshow', handlePageShow);
  document.addEventListener('visibilitychange', handleVisibility);

  // Startup health + outbox + pull immediately
  void refreshPendingCount().then(() => {
    void runSyncCycle(true);
  });

  // Poll every 20s strictly while tab/app is visible (never while hidden)
  syncTimer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      void runSyncCycle(false);
    }
  }, 20000);

  // Fast confirmation/recovery watchdog: active only when offline OR verifying a blip
  // so false blips resolve quietly and genuine reconnects snap back to D1 Live right away.
  recoveryTimer = setInterval(() => {
    if (currentState.state !== 'offline' && consecutiveOfflineConfirmations === 0) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    void confirmAndHandleConnectivity(currentState.state === 'offline');
  }, 3000);

  return () => {
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('offline', handleOffline);
    window.removeEventListener('focus', handleFocus);
    window.removeEventListener('pageshow', handlePageShow);
    document.removeEventListener('visibilitychange', handleVisibility);
    unsubNetFail();
    unsubServerContact();
    if (syncTimer) clearInterval(syncTimer);
    if (recoveryTimer) clearInterval(recoveryTimer);
    syncTimer = null;
    recoveryTimer = null;
    started = false;
  };
}
