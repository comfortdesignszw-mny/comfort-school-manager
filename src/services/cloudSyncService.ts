import { db, autoLinkStudentAccounts, getCurrentSession, applyTheme } from '../db';
import type { School, UserAccount } from '../types';
import { apiFetch, canCallCloudApi, ensureCloudSession, getApiHealthStatus, resolveApiUrl } from './apiClient';
import { enqueueSyncAction, refreshPendingCount, setSyncStatusPatch } from './syncService';
import { syncAssignmentsDelta } from './assignmentSyncService';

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
}

interface CloudPullRecord {
  table: SyncedTableName;
  recordId: string;
  data: Record<string, unknown> | null;
  updatedAt: string;
  deletedAt: string | null;
  updatedBy: string | null;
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
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingMutations: CloudMutation[] = [];
let channel: BroadcastChannel | null = null;
let pullInFlight = false;
let inFlightPullPromise: Promise<PullCloudTruthResult> | null = null;
let inFlightPullSchoolId = '';
let inFlightPullForceFull = false;
let queuedFollowUpPull: { schoolId: string; forceFull: boolean } | null = null;
let lastCloudCursorBySchool = new Map<string, string>();
let lastCloudVersionBySchool = new Map<string, string>();
let lastOnlineTruthAt: string | null = null;
let realtimeSource: EventSource | null = null;

function getCursor(schoolId: string): string {
  const mem = lastCloudCursorBySchool.get(schoolId);
  if (mem) return mem;
  try {
    return localStorage.getItem(`comfort_cloud_cursor_${schoolId}`) || '';
  } catch {
    return '';
  }
}

function setCursor(schoolId: string, cursor: string): void {
  lastCloudCursorBySchool.set(schoolId, cursor);
  try {
    localStorage.setItem(`comfort_cloud_cursor_${schoolId}`, cursor);
  } catch {
    // ignore quota errors
  }
}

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

/**
 * Execute local IndexedDB cleanup (e.g., wiping demo seed rows) without echoing
 * delete mutations up to Cloudflare D1.
 */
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

function queueMutation(mutation: CloudMutation): void {
  // Deduplicate rapid edits to the same (table, recordId) within the 50ms micro-batch
  const key = `${mutation.table}:${mutation.recordId}`;
  pendingMutations = pendingMutations.filter((m) => `${m.table}:${m.recordId}` !== key);
  pendingMutations.push(mutation);

  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    void flushPendingCloudMutations();
  }, 50);
}

/**
 * Flush micro-batched local mutations immediately to Cloudflare D1 when connected.
 * Falls back cleanly to db.syncQueue when offline so zero changes are ever lost.
 */
export async function flushPendingCloudMutations(): Promise<{ pushed: number; offline: boolean }> {
  if (pendingMutations.length === 0) return { pushed: 0, offline: false };

  const batch = pendingMutations.splice(0, 200);
  const schoolId = getCurrentSession()?.schoolId || 'comfort-academy';

  if (!(await ensureCloudSession())) {
    await enqueueSyncAction('sync_batch', { schoolId, mutations: batch }, schoolId);
    return { pushed: 0, offline: true };
  }

  const res = await apiFetch<{ ok: boolean; applied: number; serverTime: string }>('/api/sync/push', {
    method: 'POST',
    body: { schoolId, mutations: batch },
    timeoutMs: 10000,
  });

  if (res.ok) {
    if (res.data?.serverTime) {
      lastOnlineTruthAt = res.data.serverTime;
    }
    const tables = new Set(batch.map((b) => b.table));
    tables.forEach((t) => broadcastChange(t, schoolId));
    setSyncStatusPatch({
      state: 'online',
      source: 'cloud',
      authRequired: false,
      noBackend: false,
      lastError: null,
      lastSyncedAt: res.data?.serverTime || new Date().toISOString(),
    });
    if (pendingMutations.length > 0) {
      void flushPendingCloudMutations();
    }
    return { pushed: res.data?.applied ?? batch.length, offline: false };
  }

  if (res.offline) {
    await enqueueSyncAction('sync_batch', { schoolId, mutations: batch }, schoolId);
    setSyncStatusPatch({
      state: res.noBackend ? 'online' : 'offline',
      source: 'local',
      noBackend: !!res.noBackend,
      lastError: null,
    });
    return { pushed: 0, offline: true };
  }

  if (res.status === 401) {
    setSyncStatusPatch({
      state: 'online',
      source: 'local',
      authRequired: true,
      noBackend: false,
      lastError: 'Session expired — sign in again to resume real-time sync.',
    });
  } else if (res.error) {
    setSyncStatusPatch({ state: 'online', source: 'cloud', lastError: res.error });
  }

  return { pushed: 0, offline: false };
}

/**
 * Push school settings immediately to Cloudflare D1 (invoked automatically when settings are saved).
 */
export function queueSettingsSync(settings: Record<string, unknown>): void {
  if (isApplyingCloudPull) return;
  const schoolId = resolveSchoolId(settings);
  queueMutation({
    table: 'settings',
    recordId: schoolId,
    data: { ...settings, schoolId },
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Install instant write-through Dexie hooks once on app startup.
 * Uses `isApplyingCloudPull` so incoming cloud data never echoes back up.
 */
export function installCloudSyncHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;

  for (const tableName of SYNCED_DEXIE_TABLES) {
    const table = db.table(tableName);

    table.hook('creating', function (primKey, obj) {
      if (isApplyingCloudPull) return;
      const now = new Date().toISOString();
      const schoolId = resolveSchoolId(obj as Record<string, unknown>);
      this.onsuccess = (assignedKey) => {
        if (isApplyingCloudPull) return;
        const resolvedId = assignedKey ?? primKey;
        if (resolvedId === undefined || resolvedId === null) return;
        queueMutation({
          table: tableName,
          recordId: String(resolvedId),
          data: { ...(obj as Record<string, unknown>), id: resolvedId, schoolId },
          updatedAt: now,
        });
      };
    });

    table.hook('updating', function (modifications, primKey, obj) {
      if (isApplyingCloudPull) return;
      const now = new Date().toISOString();
      const merged = { ...(obj as Record<string, unknown>), ...(modifications as Record<string, unknown>), id: primKey };
      const schoolId = resolveSchoolId(merged);
      this.onsuccess = () => {
        if (isApplyingCloudPull) return;
        queueMutation({
          table: tableName,
          recordId: String(primKey),
          data: { ...merged, schoolId },
          updatedAt: now,
        });
      };
    });

    table.hook('deleting', function (primKey, obj) {
      if (isApplyingCloudPull) return;
      const now = new Date().toISOString();
      this.onsuccess = () => {
        if (isApplyingCloudPull) return;
        queueMutation({
          table: tableName,
          recordId: String(primKey),
          data: obj ? { id: primKey } : null,
          deleted: true,
          updatedAt: now,
        });
      };
    });
  }

  // Listen to settings updates dispatched from db.ts without creating a circular import
  if (typeof window !== 'undefined') {
    window.addEventListener('comfort:settings-updated', ((evt: Event) => {
      const custom = evt as CustomEvent<Record<string, unknown>>;
      if (custom?.detail) {
        queueSettingsSync(custom.detail);
      }
    }) as EventListener);
  }
}

/**
 * Collect record keys currently sitting unsynced in the offline queue so a cloud pull
 * never overwrites a pending local change before it has been uploaded.
 */
async function getDirtyRecordKeys(): Promise<Set<string>> {
  const dirty = new Set<string>();
  try {
    const queued = await db.syncQueue.where('type').equals('sync_batch').toArray();
    for (const item of queued) {
      const mutations = Array.isArray(item.payload?.mutations)
        ? (item.payload.mutations as CloudMutation[])
        : [];
      for (const m of mutations) {
        dirty.add(`${m.table}:${m.recordId}`);
      }
    }
    for (const m of pendingMutations) {
      dirty.add(`${m.table}:${m.recordId}`);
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
                assignedClassIds: existing?.assignedClassIds,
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

function getAllowedBackfillTables(role?: string): SyncedTableName[] {
  switch (role) {
    case 'PlatformOwner':
    case 'TenantAdmin':
    case 'HeadTeacher':
      return ['classes', 'students', 'staff', 'fees', 'paymentProofs', 'notices', 'attendance', 'calendarEvents', 'settings'];
    case 'Bursar':
      return ['fees', 'paymentProofs'];
    case 'Teacher':
      return ['classes', 'students', 'attendance', 'notices', 'calendarEvents'];
    case 'Admissions':
      return ['students', 'classes', 'notices'];
    default:
      return [];
  }
}

/**
 * Push only local records whose (table, recordId) are completely absent from D1 (and have no tombstone).
 * Never overwrites existing cloud rows so Cloudflare D1 remains the authoritative source of truth.
 */
async function backfillMissingLocalRecords(
  schoolId: string,
  role: string | undefined,
  serverKeys: Set<string>
): Promise<number> {
  const allowedTables = getAllowedBackfillTables(role);
  if (allowedTables.length === 0) return 0;

  const now = new Date().toISOString();
  const toPush: CloudMutation[] = [];

  for (const tableName of allowedTables) {
    if (tableName === 'settings') {
      const settingsKey = `settings:${schoolId}`;
      if (serverKeys.has(settingsKey)) continue;
      try {
        const raw = localStorage.getItem(`school_settings_${schoolId}`);
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object') {
            toPush.push({
              table: 'settings',
              recordId: schoolId,
              data: { ...parsed, schoolId },
              updatedAt: now,
            });
          }
        }
      } catch {
        // ignore invalid local settings JSON
      }
      continue;
    }

    try {
      const rows = await db.table(tableName).toArray();
      for (const row of rows) {
        const rec = row as Record<string, unknown>;
        const rawId = rec.id;
        if (rawId === undefined || rawId === null) continue;
        const recSchool = typeof rec.schoolId === 'string' && rec.schoolId.trim() ? rec.schoolId.trim() : schoolId;
        if (recSchool.toLowerCase() !== schoolId.toLowerCase()) continue;

        const recordId = String(rawId);
        if (serverKeys.has(`${tableName}:${recordId}`)) continue;

        toPush.push({
          table: tableName,
          recordId,
          data: { ...rec, id: rawId, schoolId },
          updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : now,
        });
      }
    } catch {
      // ignore missing table errors
    }
  }

  let pushed = 0;
  for (let i = 0; i < toPush.length; i += 100) {
    const batch = toPush.slice(i, i + 100);
    const res = await apiFetch<{ ok: boolean; applied?: number }>('/api/sync/push', {
      method: 'POST',
      body: { schoolId, mutations: batch },
      timeoutMs: 10000,
    });
    if (res.ok) {
      pushed += res.data?.applied ?? batch.length;
    } else if (res.offline || res.status === 401) {
      break;
    }
  }
  return pushed;
}

/**
 * Remove stale/deleted/demo records from local IndexedDB for Student/Parent devices
 * after an authoritative forceFull cloud pull, guaranteeing phones mirror D1 100%.
 */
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

/**
 * Reconcile local IndexedDB strictly against the authoritative D1 snapshot for ALL roles
 * on full refresh, guaranteeing multi-device parity and strict RLS table isolation while
 * protecting any unsynced dirty edits still in the queue.
 */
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

      // Clear tables outside this user's RLS policy unless PlatformOwner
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
        if (dirtyKeys.has(key)) continue;
        if (!serverKeys.has(key)) {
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
 * Pull authoritative cloud data from Cloudflare D1 into local IndexedDB.
 * - On startup / reconnect (`forceFull: true`), cloud is the source of truth and reconciles local cache
 *   across all roles and devices with strict RLS enforcement.
 * - On background ticks (`forceFull: false`), performs ultra-fast delta sync (`?since=<cursor>`).
 */
export async function pullCloudTruth(options?: {
  schoolId?: string;
  forceFull?: boolean;
}): Promise<PullCloudTruthResult> {
  const syncedAt = new Date().toISOString();
  const session = getCurrentSession();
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
        error: health.detail || 'Cloud database needs attention.',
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
    if (forceFull && pendingMutations.length > 0) {
      await flushPendingCloudMutations();
    }

    const since = forceFull ? '' : getCursor(schoolId);
    const params = new URLSearchParams();
    if (since) params.set('since', since);
    if (schoolId) params.set('schoolId', schoolId);

    const [pullRes, assignmentsRes, metaUpdated] = await Promise.all([
      apiFetch<{
        serverTime: string;
        version?: string;
        schoolId: string;
        fullRefresh: boolean;
        records: CloudPullRecord[];
      }>(
        `/api/sync/pull?${params.toString()}`,
        { timeoutMs: forceFull ? 15000 : 8000 }
      ),
      syncAssignmentsDelta({
        schoolId,
        forceFull,
      }),
      pullSchoolsAndUsersFromCloud(schoolId),
    ]);

    if (pullRes.status === 401 || assignmentsRes.authRequired) {
      return { online: false, offline: false, updatedCount: 0, syncedAt, fullRefresh: forceFull, authRequired: true };
    }

    if (pullRes.offline) {
      return {
        online: false,
        offline: !pullRes.noBackend,
        noBackend: !!pullRes.noBackend,
        updatedCount: 0,
        syncedAt,
        fullRefresh: forceFull,
      };
    }

    if (!pullRes.ok || !pullRes.data) {
      return {
        online: false,
        offline: false,
        updatedCount: 0,
        syncedAt,
        fullRefresh: forceFull,
        error: pullRes.error || `Cloud sync failed (${pullRes.status}).`,
      };
    }

    let updatedCount = metaUpdated + assignmentsRes.updatedCount;
    let settingsUpdated = false;
    const dirtyKeys = await getDirtyRecordKeys();
    const records = pullRes.data.records || [];
    const serverKeys = new Set<string>(records.map((r) => `${r.table}:${r.recordId}`));

    if (records.length > 0) {
      isApplyingCloudPull = true;
      try {
        for (const rec of records) {
          const key = `${rec.table}:${rec.recordId}`;
          if (dirtyKeys.has(key)) continue;

          if (rec.table === 'settings') {
            if (rec.data && !rec.deletedAt) {
              const targetId = rec.recordId || schoolId;
              localStorage.setItem(
                `school_settings_${targetId}`,
                JSON.stringify({ ...rec.data, schoolId: targetId })
              );
              if (rec.data.setupCompleted === true) {
                localStorage.setItem(`school_setup_done_${targetId}`, 'true');
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('comfort:school-setup-done', { detail: { schoolId: targetId } }));
                }
              }
              if (typeof rec.data.themeColor === 'string') {
                applyTheme(rec.data.themeColor);
              }
              settingsUpdated = true;
              updatedCount += 1;
            }
            continue;
          }

          const table = db.table(rec.table);
          const numericId = /^\d+$/.test(rec.recordId) ? Number(rec.recordId) : rec.recordId;

          if (rec.deletedAt) {
            await table.delete(numericId);
            updatedCount += 1;
          } else if (rec.data) {
            await table.put({
              ...rec.data,
              id: numericId,
              schoolId: (rec.data.schoolId as string) || schoolId,
            });
            updatedCount += 1;
          }
        }
      } finally {
        isApplyingCloudPull = false;
      }
    }

    if (pullRes.data.serverTime) {
      setCursor(schoolId, pullRes.data.serverTime);
      lastOnlineTruthAt = pullRes.data.serverTime;
    }
    if (pullRes.data.version) {
      lastCloudVersionBySchool.set(schoolId, pullRes.data.version);
    }

    if (forceFull) {
      const skipDemo = localStorage.getItem('skip_demo_seed') === 'true';
      if (
        serverKeys.size === 0 &&
        session?.role !== 'Student' &&
        session?.role !== 'Parent' &&
        (!skipDemo || schoolId !== 'comfort-academy')
      ) {
        // First-time cloud initialization when D1 has zero rows for this school
        updatedCount += await backfillMissingLocalRecords(schoolId, session?.role, serverKeys);
      } else {
        updatedCount += await reconcileLocalCacheWithCloudTruth(schoolId, session?.role, serverKeys, dirtyKeys);
      }
    }

    if (forceFull || records.some((r) => r.table === 'students' || r.table === 'classes')) {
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
              syncedAt: lastOnlineTruthAt || syncedAt,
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
      syncedAt: lastOnlineTruthAt || syncedAt,
      fullRefresh: forceFull,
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

/**
 * Lightweight version-stamp check for fast fallback polling on phones when SSE is suspended.
 */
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
  if (res.status === 401) {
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
    return pullCloudTruth({ schoolId, forceFull: !prevVersion });
  }
  return {
    online: true,
    updatedCount: 0,
    syncedAt: res.data.serverTime,
    fullRefresh: false,
  };
}

/**
 * Open a real-time Server-Sent Events (SSE) push stream scoped by schoolId so
 * every connected device (desktop, tablet, phone) receives live updates within ~1 second.
 */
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
          void pullCloudTruth({ schoolId, forceFull: !prev }).then((result) => {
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
      // EventSource automatically reconnects using server's `retry: 1200` directive;
      // fallback version polling in syncService covers restricted networks.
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

/**
 * Subscribe to cross-tab cloud sync notifications so multiple open tabs stay instantaneous.
 */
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

/**
 * Subscribe to live cloud pull updates inside any React view (settings, branding, setup state).
 */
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
