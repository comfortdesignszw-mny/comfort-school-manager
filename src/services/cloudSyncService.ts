import {
  applyTheme,
  autoLinkStudentAccounts,
  db,
  getCurrentSession,
  getPartitionedSeqCursor,
  setPartitionedSeqCursor,
} from '../db';
import type { School, SyncActionType, UserAccount } from '../types';
import { apiFetch, canCallCloudApi, ensureCloudSession, getApiHealthStatus, resolveApiUrl } from './apiClient';
import {
  enqueueSyncAction,
  refreshConflictsFromServer,
  refreshPendingCount,
  setSyncStatusPatch,
  syncPendingQueue,
} from './syncService';
import { syncAssignmentsDelta } from './assignmentSyncService';
import { hydrateSyncedLocalRecord, SYNCED_LOCAL_ENTITIES } from './localRecordSyncService';

export type SyncedTableName =
  | 'classes'
  | 'students'
  | 'staff'
  | 'fees'
  | 'paymentProofs'
  | 'notices'
  | 'attendance'
  | 'calendarEvents'
  | 'settings';

export interface CloudMutation {
  table: SyncedTableName;
  recordId: string;
  data: Record<string, unknown> | null;
  deleted?: boolean;
  updatedAt: string;
  baseVersion?: number;
}

interface ChangeFeedEntry {
  seq: number;
  entity: string;
  recordId: string;
  operation: 'upsert' | 'delete';
  time: string;
  version: number;
  deletedAt: string | null;
  updatedBy: string | null;
  data: Record<string, unknown> | null;
}

const SYNCED_DEXIE_TABLES: Exclude<SyncedTableName, 'settings'>[] = [
  'classes',
  'students',
  'staff',
  'fees',
  'paymentProofs',
  'notices',
  'attendance',
  'calendarEvents',
];

const BROADCAST_CHANNEL_NAME = 'comfort_cloud_sync_live';

let hooksInstalled = false;
let isApplyingCloudPull = false;
const pendingLocalWriteKeys = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let channel: BroadcastChannel | null = null;
let pullInFlight = false;
let inFlightPullPromise: Promise<PullCloudTruthResult> | null = null;
let inFlightPullSchoolId = '';
let inFlightPullForceFull = false;
let queuedFollowUpPull: { schoolId: string; forceFull: boolean } | null = null;
let lastCloudVersionBySchool = new Map<string, string>();
let lastOnlineTruthAt: string | null = null;
let realtimeSource: EventSource | null = null;

function getChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null;
  if (!channel) {
    channel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
  }
  return channel;
}

function broadcastChange(table: string, schoolId: string): void {
  try {
    getChannel()?.postMessage({ table, schoolId, at: new Date().toISOString() });
  } catch {
    // ignore restricted webviews
  }
}

export async function runWithoutCloudSyncEcho<T>(fn: () => Promise<T>): Promise<T> {
  const prev = isApplyingCloudPull;
  isApplyingCloudPull = true;
  try {
    return await fn();
  } finally {
    isApplyingCloudPull = prev;
  }
}

function resolveSchoolId(obj?: Record<string, unknown>): string {
  if (obj && typeof obj.schoolId === 'string' && obj.schoolId.trim()) {
    return obj.schoolId.trim();
  }
  return getCurrentSession()?.schoolId || 'comfort-academy';
}

function scheduleOutboxFlush(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    void flushPendingCloudMutations();
  }, 50);
}

/**
 * Flush persisted IndexedDB outbox items immediately when online.
 */
export async function flushPendingCloudMutations(): Promise<{ pushed: number; offline: boolean }> {
  const res = await syncPendingQueue();
  if (!res.offline && res.synced > 0) {
    const schoolId = getCurrentSession()?.schoolId || 'comfort-academy';
    lastOnlineTruthAt = new Date().toISOString();
    broadcastChange('all', schoolId);
  }
  return { pushed: res.synced, offline: res.offline };
}

/**
 * Push school settings cleanly through IndexedDB outbox + immediate cloud sync.
 */
export function queueSettingsSync(settings: Record<string, unknown>): void {
  if (isApplyingCloudPull) return;
  const schoolId = resolveSchoolId(settings);
  void enqueueSyncAction('settings' as SyncActionType, { ...settings, schoolId }, schoolId, {
    entity: 'settings',
    recordId: schoolId,
    operation: 'upsert',
    baseVersion: typeof settings.version === 'number' ? settings.version : undefined,
  }).then(() => {
    scheduleOutboxFlush();
  });
}

/**
 * Install durable write-through Dexie hooks once on app startup.
 * Every mutation writes straight into the persistent IndexedDB outbox (`db.syncQueue`)
 * with UUID, user, school, baseVersion, and deviceTime, then triggers immediate upload when online.
 */
export function installCloudSyncHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;

  for (const tableName of SYNCED_DEXIE_TABLES) {
    const table = db.table(tableName);

    table.hook('creating', function (primKey, obj) {
      if (isApplyingCloudPull) return;
      const schoolId = resolveSchoolId(obj as Record<string, unknown>);
      const rawObj = obj as Record<string, unknown>;
      const baseVersion = typeof rawObj.version === 'number' ? rawObj.version : undefined;

      this.onsuccess = (assignedKey) => {
        if (isApplyingCloudPull) return;
        const resolvedId = assignedKey ?? primKey;
        if (resolvedId === undefined || resolvedId === null) return;
        const dirtyKey = `${tableName}:${String(resolvedId)}`;
        pendingLocalWriteKeys.add(dirtyKey);
        void enqueueSyncAction(
          tableName as SyncActionType,
          { ...rawObj, id: resolvedId, schoolId },
          schoolId,
          {
            entity: tableName,
            recordId: String(resolvedId),
            operation: 'upsert',
            baseVersion,
          }
        )
          .then(() => {
            scheduleOutboxFlush();
          })
          .finally(() => {
            pendingLocalWriteKeys.delete(dirtyKey);
          });
      };
    });

    table.hook('updating', function (modifications, primKey, obj) {
      if (isApplyingCloudPull) return;
      const existingObj = obj as Record<string, unknown>;
      const mods = modifications as Record<string, unknown>;
      // Skip noise if sync engine itself is stamping syncStatus/version/officialReceiptNumber
      const modKeys = Object.keys(mods);
      if (
        modKeys.length > 0 &&
        modKeys.every((k) =>
          ['syncStatus', 'version', 'officialReceiptNumber', 'duplicateWarning', 'slipR2Key', 'proofUrl'].includes(k)
        )
      ) {
        return;
      }

      const merged = { ...existingObj, ...mods, id: primKey };
      const schoolId = resolveSchoolId(merged);
      const baseVersion = typeof existingObj.version === 'number' ? existingObj.version : undefined;

      this.onsuccess = () => {
        if (isApplyingCloudPull) return;
        const dirtyKey = `${tableName}:${String(primKey)}`;
        pendingLocalWriteKeys.add(dirtyKey);
        void enqueueSyncAction(
          tableName as SyncActionType,
          { ...merged, schoolId },
          schoolId,
          {
            entity: tableName,
            recordId: String(primKey),
            operation: 'upsert',
            baseVersion,
          }
        )
          .then(() => {
            scheduleOutboxFlush();
          })
          .finally(() => {
            pendingLocalWriteKeys.delete(dirtyKey);
          });
      };
    });

    table.hook('deleting', function (primKey, obj) {
      if (isApplyingCloudPull) return;
      const existingObj = (obj as Record<string, unknown>) || {};
      const schoolId = resolveSchoolId(existingObj);
      const baseVersion = typeof existingObj.version === 'number' ? existingObj.version : undefined;

      this.onsuccess = () => {
        if (isApplyingCloudPull) return;
        const dirtyKey = `${tableName}:${String(primKey)}`;
        pendingLocalWriteKeys.add(dirtyKey);
        void enqueueSyncAction(
          tableName as SyncActionType,
          obj ? { id: primKey, schoolId } : { schoolId },
          schoolId,
          {
            entity: tableName,
            recordId: String(primKey),
            operation: 'delete',
            baseVersion,
          }
        )
          .then(() => {
            scheduleOutboxFlush();
          })
          .finally(() => {
            pendingLocalWriteKeys.delete(dirtyKey);
          });
      };
    });
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('comfort:settings-updated', ((evt: Event) => {
      const custom = evt as CustomEvent<Record<string, unknown>>;
      if (custom?.detail) {
        queueSettingsSync(custom.detail);
      }
    }) as EventListener);

    window.addEventListener('comfort:reconcile-class', ((evt: Event) => {
      const custom = evt as CustomEvent<{
        status: 'Synced' | 'Conflict';
        syncId?: string;
        classRecord?: Record<string, unknown>;
      }>;
      const detail = custom?.detail;
      if (!detail) return;
      void runWithoutCloudSyncEcho(async () => {
        if (detail.status === 'Synced' && detail.classRecord) {
          const rec = detail.classRecord;
          const sid = typeof rec.syncId === 'string' ? rec.syncId : detail.syncId;
          const numId =
            rec.id !== undefined && Number.isFinite(Number(rec.id)) && Number(rec.id) > 0
              ? Number(rec.id)
              : undefined;
          if (sid) {
            const matches = await db.classes.filter((c) => c.syncId === sid).toArray();
            for (const m of matches) {
              if (m.id !== undefined && m.id !== numId) {
                await db.classes.delete(m.id);
              }
            }
          }
          if (numId !== undefined) {
            await db.classes.put({
              ...(rec as unknown as import('../types').Class),
              id: numId,
              syncId: sid,
              syncStatus: 'Synced',
              status: rec.status === 'Archived' ? 'Archived' : 'Active',
            });
          }
        } else if (detail.status === 'Conflict' && detail.syncId) {
          const matches = await db.classes.filter((c) => c.syncId === detail.syncId).toArray();
          for (const m of matches) {
            if (m.id !== undefined) {
              await db.classes.update(m.id, { syncStatus: 'Conflict' });
            }
          }
        }
      });
    }) as EventListener);
  }
}

/**
 * Collect record keys currently unsynced in IndexedDB outbox so pulls never clobber pending local edits.
 */
async function getDirtyRecordKeys(): Promise<Set<string>> {
  const dirty = new Set<string>(pendingLocalWriteKeys);
  try {
    const queued = await db.syncQueue.where('status').anyOf(['Pending', 'Failed', 'Conflict']).toArray();
    for (const item of queued) {
      if (item.entity && item.recordId) {
        dirty.add(`${item.entity}:${item.recordId}`);
      }
      if (item.entity === 'classes' && item.payload) {
        const sid = typeof item.payload.syncId === 'string' ? item.payload.syncId : '';
        if (sid) dirty.add(`classes:${sid}`);
        if (item.payload.id !== undefined && item.payload.id !== null) {
          dirty.add(`classes:${String(item.payload.id)}`);
        }
      }
      if (item.type === 'sync_batch' && Array.isArray(item.payload?.mutations)) {
        for (const m of item.payload.mutations as CloudMutation[]) {
          dirty.add(`${m.table}:${m.recordId}`);
        }
      }
    }
    // Also protect any class row explicitly flagged Pending or Conflict in IndexedDB
    const localClasses = await db.classes.toArray();
    for (const cls of localClasses) {
      if (cls.syncStatus === 'Pending' || cls.syncStatus === 'Conflict') {
        if (cls.syncId) dirty.add(`classes:${cls.syncId}`);
        if (cls.id !== undefined) dirty.add(`classes:${String(cls.id)}`);
      }
    }
  } catch {
    // ignore
  }
  return dirty;
}

async function pullSchoolsAndUsersFromCloud(schoolId: string): Promise<number> {
  let updated = 0;
  const session = getCurrentSession();
  if (!session || !canCallCloudApi()) return 0;

  const canListUsers = ['PlatformOwner', 'TenantAdmin', 'HeadTeacher'].includes(session.role);

  const requests: Promise<void>[] = [
    (async () => {
      const res = await apiFetch<{ schools?: School[] }>('/api/schools', { timeoutMs: 8000 });
      if (res.ok && Array.isArray(res.data?.schools) && res.data.schools.length > 0) {
        isApplyingCloudPull = true;
        try {
          await db.schools.bulkPut(res.data.schools);
          updated += res.data.schools.length;
        } finally {
          isApplyingCloudPull = false;
        }
      }
    })(),
  ];

  if (canListUsers) {
    requests.push(
      (async () => {
        const res = await apiFetch<{ users?: Array<Omit<UserAccount, 'pinHash'>> }>(
          `/api/users?schoolId=${encodeURIComponent(schoolId)}`,
          { timeoutMs: 8000 }
        );
        if (res.ok && Array.isArray(res.data?.users)) {
          isApplyingCloudPull = true;
          try {
            const serverUserIds = new Set(res.data.users.map((u) => u.id));
            for (const u of res.data.users) {
              const existing = await db.users.get(u.id);
              await db.users.put({
                ...(existing || {}),
                ...u,
                pinHash: existing?.pinHash || '',
                linkedStudentIds: u.linkedStudentIds?.length
                  ? u.linkedStudentIds
                  : existing?.linkedStudentIds,
                assignedClassIds: u.assignedClassIds?.length
                  ? u.assignedClassIds
                  : existing?.assignedClassIds,
              });
              updated += 1;
            }
            if (session.role !== 'PlatformOwner') {
              const localUsers = await db.users.toArray();
              const staleUserIds = localUsers
                .filter(
                  (u) =>
                    (!u.schoolId || u.schoolId.toLowerCase() === schoolId.toLowerCase()) &&
                    !serverUserIds.has(u.id)
                )
                .map((u) => u.id);
              if (staleUserIds.length > 0) {
                await db.users.bulkDelete(staleUserIds);
                updated += staleUserIds.length;
              }
            }
          } finally {
            isApplyingCloudPull = false;
          }
        }
      })()
    );
  }

  await Promise.all(requests);
  return updated;
}

function getAllowedPullTablesForRole(role?: string): Set<Exclude<SyncedTableName, 'settings'>> {
  switch (role) {
    case 'PlatformOwner':
    case 'TenantAdmin':
    case 'HeadTeacher':
      return new Set(SYNCED_DEXIE_TABLES);
    case 'Teacher':
      return new Set(['classes', 'students', 'staff', 'notices', 'attendance', 'calendarEvents']);
    case 'Bursar':
      return new Set(['classes', 'students', 'fees', 'paymentProofs', 'notices', 'calendarEvents']);
    case 'Admissions':
      return new Set(['classes', 'students', 'notices', 'calendarEvents']);
    case 'Parent':
      return new Set(['classes', 'students', 'fees', 'paymentProofs', 'notices', 'attendance', 'calendarEvents']);
    case 'Student':
      return new Set(['classes', 'students', 'fees', 'notices', 'attendance', 'calendarEvents']);
    default:
      return new Set(['classes', 'notices', 'calendarEvents']);
  }
}

async function reconcileLocalCacheWithCloudTruth(
  schoolId: string,
  role: string | undefined,
  serverKeys: Set<string>,
  dirtyKeys: Set<string>
): Promise<number> {
  let removed = 0;
  const allowedTables = getAllowedPullTablesForRole(role);
  const isOwner = role === 'PlatformOwner';

  isApplyingCloudPull = true;
  try {
    for (const tableName of SYNCED_DEXIE_TABLES) {
      const table = db.table(tableName);

      if (!allowedTables.has(tableName)) {
        const allRows = await table.toArray();
        const ids = allRows
          .map((r) => (r as Record<string, unknown>).id as number | string | undefined)
          .filter((id): id is number | string => id !== undefined && id !== null);
        if (ids.length > 0) {
          await table.bulkDelete(ids);
          removed += ids.length;
        }
        continue;
      }

      const localRows = await table.toArray();
      const staleIds: Array<number | string> = [];

      for (const row of localRows) {
        const rec = row as Record<string, unknown>;
        const id = rec.id as number | string | undefined;
        if (id === undefined || id === null) continue;
        const recSchool = typeof rec.schoolId === 'string' ? rec.schoolId.trim() : '';

        if (!isOwner && recSchool && recSchool.toLowerCase() !== schoolId.toLowerCase()) {
          staleIds.push(id);
          continue;
        }
        if (recSchool && recSchool.toLowerCase() !== schoolId.toLowerCase()) {
          continue;
        }

        const key = `${tableName}:${String(id)}`;
        const syncIdKey =
          tableName === 'classes' && typeof rec.syncId === 'string' && rec.syncId.trim()
            ? `classes:${rec.syncId.trim()}`
            : '';
        if (rec.syncStatus === 'Pending' || rec.syncStatus === 'Conflict') continue;
        if (dirtyKeys.has(key) || (syncIdKey && dirtyKeys.has(syncIdKey))) continue;
        if (!serverKeys.has(key) && !(syncIdKey && serverKeys.has(syncIdKey))) {
          staleIds.push(id);
        }
      }

      if (staleIds.length > 0) {
        await table.bulkDelete(staleIds);
        removed += staleIds.length;
      }
    }
  } finally {
    isApplyingCloudPull = false;
  }

  return removed;
}

export interface PullCloudTruthResult {
  online: boolean;
  offline?: boolean;
  noBackend?: boolean;
  updatedCount: number;
  syncedAt: string;
  fullRefresh: boolean;
  authRequired?: boolean;
  error?: string;
}

/**
 * Pull authoritative D1 state via paginated `GET /api/changes?since=<seqCursor>` (plus assignment sync + conflicts).
 */
export async function pullCloudTruth(options?: {
  schoolId?: string;
  forceFull?: boolean;
}): Promise<PullCloudTruthResult> {
  const syncedAt = new Date().toISOString();
  const session = getCurrentSession();
  const userId = session?.userId || 'anon';
  const schoolId = options?.schoolId || session?.schoolId || 'comfort-academy';
  const forceFull = !!options?.forceFull;

  if (pullInFlight && inFlightPullPromise) {
    const sameSchool = inFlightPullSchoolId.toLowerCase() === schoolId.toLowerCase();
    if (sameSchool && (!forceFull || inFlightPullForceFull)) {
      return inFlightPullPromise;
    }
    queuedFollowUpPull = {
      schoolId,
      forceFull: forceFull || !!queuedFollowUpPull?.forceFull,
    };
    await inFlightPullPromise;
    if (queuedFollowUpPull && queuedFollowUpPull.schoolId.toLowerCase() === schoolId.toLowerCase()) {
      const next = queuedFollowUpPull;
      queuedFollowUpPull = null;
      return pullCloudTruth(next);
    }
    return { online: canCallCloudApi(), updatedCount: 0, syncedAt, fullRefresh: false };
  }

  const hasSession = await ensureCloudSession();
  if (!hasSession) {
    const health = await getApiHealthStatus();
    if (health.offline && health.noBackend) {
      return {
        online: false,
        offline: false,
        noBackend: true,
        updatedCount: 0,
        syncedAt,
        fullRefresh: false,
      };
    }
    if (health.offline) {
      return {
        online: false,
        offline: true,
        noBackend: false,
        updatedCount: 0,
        syncedAt,
        fullRefresh: false,
      };
    }
    if (!health.ok) {
      return {
        online: false,
        offline: false,
        updatedCount: 0,
        syncedAt,
        fullRefresh: false,
        error: health.detail || 'Cloud database error.',
      };
    }
    return {
      online: false,
      offline: false,
      updatedCount: 0,
      syncedAt,
      fullRefresh: false,
      authRequired: !!session,
    };
  }

  pullInFlight = true;
  inFlightPullSchoolId = schoolId;
  inFlightPullForceFull = forceFull;

  const runPull = async (): Promise<PullCloudTruthResult> => {
    try {
      let currentSeqCursor = forceFull ? 0 : await getPartitionedSeqCursor(userId, schoolId);
      const collectedChanges: ChangeFeedEntry[] = [];
      let serverTime = syncedAt;
      let latestSeq = currentSeqCursor;
      let isFullSnapshot = forceFull || currentSeqCursor === 0;
      let hasMore = true;
      let pages = 0;

      while (hasMore && pages < 20) {
        pages += 1;
        const params = new URLSearchParams();
        params.set('since', String(currentSeqCursor));
        params.set('limit', '100');
        if (schoolId) params.set('schoolId', schoolId);

        const changesRes = await apiFetch<{
          serverTime: string;
          schoolId: string;
          cursor: number;
          latestSeq: number;
          hasMore: boolean;
          fullSnapshot?: boolean;
          changes: ChangeFeedEntry[];
        }>(`/api/changes?${params.toString()}`, { timeoutMs: isFullSnapshot ? 15000 : 10000 });

        if (changesRes.authFailure) {
          return {
            online: false,
            offline: false,
            updatedCount: 0,
            syncedAt,
            fullRefresh: forceFull,
            authRequired: true,
            error: changesRes.error,
          };
        }
        if (changesRes.offline) {
          return {
            online: false,
            offline: !changesRes.noBackend,
            noBackend: !!changesRes.noBackend,
            updatedCount: 0,
            syncedAt,
            fullRefresh: forceFull,
          };
        }
        if (!changesRes.ok || !changesRes.data) {
          return {
            online: false,
            offline: false,
            updatedCount: 0,
            syncedAt,
            fullRefresh: forceFull,
            error: changesRes.error || `Cloud sync failed (${changesRes.status}).`,
          };
        }

        if (changesRes.data.serverTime) serverTime = changesRes.data.serverTime;
        if (changesRes.data.fullSnapshot) isFullSnapshot = true;
        if (Array.isArray(changesRes.data.changes)) {
          collectedChanges.push(...changesRes.data.changes);
        }
        currentSeqCursor = changesRes.data.cursor;
        latestSeq = changesRes.data.latestSeq ?? currentSeqCursor;
        hasMore = !!changesRes.data.hasMore && changesRes.data.changes.length > 0;
        if (isFullSnapshot) hasMore = false;
      }

      const [assignmentsRes, metaUpdated] = await Promise.all([
        syncAssignmentsDelta({ schoolId, forceFull: isFullSnapshot }),
        pullSchoolsAndUsersFromCloud(schoolId),
      ]);

      await refreshConflictsFromServer(schoolId);

      let updatedCount = metaUpdated + assignmentsRes.updatedCount;
      let settingsUpdated = false;
      const dirtyKeys = await getDirtyRecordKeys();
      const serverKeys = new Set<string>();

      const validTables = new Set<string>(SYNCED_DEXIE_TABLES);

      if (collectedChanges.length > 0) {
        isApplyingCloudPull = true;
        try {
          for (const ch of collectedChanges) {
            if (ch.entity === 'school' && ch.data) {
              await db.schools.put(ch.data as unknown as School);
              updatedCount += 1;
              continue;
            }
            if (ch.entity === 'assignments' || ch.entity === 'assignmentSubmissions') {
              // assignmentSyncService manages typed numeric joins for assignments/submissions
              continue;
            }

            if (ch.entity === 'settings') {
              serverKeys.add(`settings:${ch.recordId}`);
              if (ch.data && !ch.deletedAt && ch.operation !== 'delete') {
                const targetId = ch.recordId || schoolId;
                localStorage.setItem(
                  `school_settings_${targetId}`,
                  JSON.stringify({ ...ch.data, schoolId: targetId, version: ch.version })
                );
                if (ch.data.setupCompleted === true) {
                  localStorage.setItem(`school_setup_done_${targetId}`, 'true');
                  if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('comfort:school-setup-done', { detail: { schoolId: targetId } }));
                  }
                }
                if (typeof ch.data.themeColor === 'string') {
                  applyTheme(ch.data.themeColor);
                }
                settingsUpdated = true;
                updatedCount += 1;
              }
              continue;
            }

            if (SYNCED_LOCAL_ENTITIES.has(ch.entity)) {
              if (ch.data && !ch.deletedAt && ch.operation !== 'delete') {
                if (hydrateSyncedLocalRecord(ch.entity, ch.recordId, ch.data, schoolId)) {
                  updatedCount += 1;
                }
              }
              continue;
            }

            if (ch.entity === 'classes') {
              const serverSyncId =
                ch.data && typeof ch.data.syncId === 'string' && ch.data.syncId.trim()
                  ? ch.data.syncId.trim()
                  : ch.recordId;
              const rawNumId = ch.data?.id;
              const serverNumId =
                rawNumId !== undefined && rawNumId !== null && Number.isFinite(Number(rawNumId)) && Number(rawNumId) > 0
                  ? Number(rawNumId)
                  : /^\d+$/.test(ch.recordId)
                    ? Number(ch.recordId)
                    : undefined;
              const syncKey = `classes:${serverSyncId}`;
              const numKey = serverNumId !== undefined ? `classes:${String(serverNumId)}` : '';
              serverKeys.add(syncKey);
              if (numKey) serverKeys.add(numKey);
              if (dirtyKeys.has(syncKey) || (numKey && dirtyKeys.has(numKey))) continue;

              const isArchived =
                ch.operation === 'delete' || !!ch.deletedAt || ch.data?.status === 'Archived';

              if (ch.data) {
                const dupes = await db.classes.filter((c) => c.syncId === serverSyncId).toArray();
                for (const d of dupes) {
                  if (d.id !== undefined && d.id !== serverNumId) {
                    await db.classes.delete(d.id);
                  }
                }
                if (serverNumId !== undefined) {
                  await db.classes.put({
                    ...(ch.data as unknown as import('../types').Class),
                    id: serverNumId,
                    syncId: serverSyncId,
                    schoolId: (ch.data.schoolId as string) || schoolId,
                    status: isArchived ? 'Archived' : 'Active',
                    version: ch.version,
                    syncStatus: 'Synced',
                  });
                } else {
                  const existingBySync = dupes[0];
                  if (existingBySync?.id !== undefined) {
                    await db.classes.update(existingBySync.id, {
                      ...(ch.data as unknown as import('../types').Class),
                      id: existingBySync.id,
                      syncId: serverSyncId,
                      status: isArchived ? 'Archived' : 'Active',
                      version: ch.version,
                      syncStatus: 'Synced',
                    });
                  }
                }
                updatedCount += 1;
              }
              continue;
            }

            if (!validTables.has(ch.entity)) continue;

            const key = `${ch.entity}:${ch.recordId}`;
            serverKeys.add(key);
            if (dirtyKeys.has(key)) continue;

            const table = db.table(ch.entity);
            const numericId = /^\d+$/.test(ch.recordId) ? Number(ch.recordId) : ch.recordId;

            if (ch.operation === 'delete' || ch.deletedAt) {
              await table.delete(numericId);
              updatedCount += 1;
            } else if (ch.data) {
              await table.put({
                ...ch.data,
                id: numericId,
                schoolId: (ch.data.schoolId as string) || schoolId,
                version: ch.version,
                syncStatus: 'Synced',
              });
              updatedCount += 1;
            }
          }
        } finally {
          isApplyingCloudPull = false;
        }
      }

      await setPartitionedSeqCursor(userId, schoolId, Math.max(currentSeqCursor, latestSeq), serverTime);
      lastOnlineTruthAt = serverTime;

      if (isFullSnapshot) {
        updatedCount += await reconcileLocalCacheWithCloudTruth(schoolId, session?.role, serverKeys, dirtyKeys);
      }

      if (
        isFullSnapshot ||
        collectedChanges.some((c) => c.entity === 'students' || c.entity === 'classes')
      ) {
        const prevPullState = isApplyingCloudPull;
        if (session?.role === 'Student' || session?.role === 'Parent') {
          isApplyingCloudPull = true;
        }
        try {
          await autoLinkStudentAccounts(schoolId);
        } finally {
          isApplyingCloudPull = prevPullState;
        }
      }

      if (updatedCount > 0 || settingsUpdated) {
        broadcastChange('all', schoolId);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('comfort:cloud-data-updated', {
              detail: {
                schoolId,
                updatedCount,
                settingsUpdated,
                syncedAt: serverTime,
              },
            })
          );
        }
      }

      await refreshPendingCount();
      return {
        online: true,
        offline: false,
        updatedCount,
        syncedAt: serverTime,
        fullRefresh: isFullSnapshot,
        error: !assignmentsRes.online && assignmentsRes.error ? assignmentsRes.error : undefined,
      };
    } finally {
      pullInFlight = false;
      inFlightPullPromise = null;
      inFlightPullSchoolId = '';
      inFlightPullForceFull = false;
      if (queuedFollowUpPull) {
        const next = queuedFollowUpPull;
        queuedFollowUpPull = null;
        void pullCloudTruth(next);
      }
    }
  };

  inFlightPullPromise = runPull();
  return inFlightPullPromise;
}

export async function checkCloudVersionAndPull(schoolId: string): Promise<PullCloudTruthResult | null> {
  if (!(await ensureCloudSession())) {
    const health = await getApiHealthStatus();
    if (health.offline && health.noBackend) {
      return { online: false, offline: false, noBackend: true, updatedCount: 0, syncedAt: new Date().toISOString(), fullRefresh: false };
    }
    if (health.offline) {
      return { online: false, offline: true, updatedCount: 0, syncedAt: new Date().toISOString(), fullRefresh: false };
    }
    if (!health.ok) {
      return { online: false, offline: false, updatedCount: 0, syncedAt: new Date().toISOString(), fullRefresh: false, error: health.detail };
    }
    return { online: false, offline: false, updatedCount: 0, syncedAt: new Date().toISOString(), fullRefresh: false, authRequired: !!getCurrentSession() };
  }

  const res = await apiFetch<{ version: string; serverTime: string; schoolId: string }>(
    `/api/sync/version?schoolId=${encodeURIComponent(schoolId)}`,
    { timeoutMs: 6000 }
  );
  if (res.authFailure) {
    return {
      online: false,
      updatedCount: 0,
      syncedAt: new Date().toISOString(),
      fullRefresh: false,
      authRequired: true,
    };
  }
  if (!res.ok || !res.data) {
    if (res.offline) {
      return {
        online: false,
        offline: !res.noBackend,
        noBackend: !!res.noBackend,
        updatedCount: 0,
        syncedAt: new Date().toISOString(),
        fullRefresh: false,
      };
    }
    return {
      online: false,
      offline: false,
      updatedCount: 0,
      syncedAt: new Date().toISOString(),
      fullRefresh: false,
      error: res.error || `Cloud version check failed (${res.status}).`,
    };
  }
  const prevVersion = lastCloudVersionBySchool.get(schoolId);
  if (!prevVersion || prevVersion !== res.data.version) {
    lastCloudVersionBySchool.set(schoolId, res.data.version);
    return pullCloudTruth({ schoolId, forceFull: false });
  }
  return {
    online: true,
    updatedCount: 0,
    syncedAt: res.data.serverTime,
    fullRefresh: false,
  };
}

export function startCloudRealtimeStream(
  schoolId: string,
  onSyncResult: (res: PullCloudTruthResult) => void
): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => {};
  }

  stopCloudRealtimeStream();

  let stopped = false;
  const url = resolveApiUrl(`/api/sync/stream?schoolId=${encodeURIComponent(schoolId)}`);

  try {
    const es = new EventSource(url, { withCredentials: true });
    realtimeSource = es;

    const handleVersion = (raw: string) => {
      if (stopped) return;
      try {
        const parsed = JSON.parse(raw) as { version?: string };
        const incoming = parsed?.version;
        const prev = lastCloudVersionBySchool.get(schoolId);
        if (incoming && incoming !== prev) {
          lastCloudVersionBySchool.set(schoolId, incoming);
          void pullCloudTruth({ schoolId, forceFull: false }).then((result) => {
            if (!stopped) onSyncResult(result);
          });
        }
      } catch {
        void pullCloudTruth({ schoolId, forceFull: false }).then((result) => {
          if (!stopped) onSyncResult(result);
        });
      }
    };

    es.addEventListener('ready', (evt) => {
      handleVersion((evt as MessageEvent).data);
    });

    es.addEventListener('update', (evt) => {
      handleVersion((evt as MessageEvent).data);
    });

    es.onerror = () => {
      // Automatic reconnect + 20s change_log polling covers constrained networks
    };
  } catch {
    return () => {};
  }

  return () => {
    stopped = true;
    stopCloudRealtimeStream();
  };
}

export function stopCloudRealtimeStream(): void {
  if (realtimeSource) {
    try {
      realtimeSource.close();
    } catch {
      // ignore
    }
    realtimeSource = null;
  }
}

export function getLastCloudTruthTime(): string | null {
  return lastOnlineTruthAt;
}

export function subscribeCloudSyncEvents(cb: (evt: { table: string; schoolId: string; at: string }) => void): () => void {
  const ch = getChannel();
  if (!ch) return () => {};
  const handler = (event: MessageEvent) => {
    if (event?.data && typeof event.data === 'object') {
      cb(event.data as { table: string; schoolId: string; at: string });
    }
  };
  ch.addEventListener('message', handler);
  return () => ch.removeEventListener('message', handler);
}

export function subscribeCloudDataUpdated(
  cb: (detail: { schoolId: string; updatedCount: number; settingsUpdated?: boolean; syncedAt: string }) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (evt: Event) => {
    const custom = evt as CustomEvent<{
      schoolId: string;
      updatedCount: number;
      settingsUpdated?: boolean;
      syncedAt: string;
    }>;
    if (custom?.detail) cb(custom.detail);
  };
  window.addEventListener('comfort:cloud-data-updated', handler);
  window.addEventListener('comfort:settings-updated', handler as EventListener);
  return () => {
    window.removeEventListener('comfort:cloud-data-updated', handler);
    window.removeEventListener('comfort:settings-updated', handler as EventListener);
  };
}
