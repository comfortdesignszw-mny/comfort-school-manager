import { db, autoLinkStudentAccounts, getCurrentSession, applyTheme } from '../db';
import type { School, UserAccount } from '../types';
import { apiFetch, checkApiHealth, getOnlineToken } from './apiClient';
import { enqueueSyncAction, refreshPendingCount } from './syncService';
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
let lastCloudCursorBySchool = new Map<string, string>();
let lastOnlineTruthAt: string | null = null;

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

  if (!getOnlineToken()) {
    await enqueueSyncAction('sync_batch', { schoolId, mutations: batch }, schoolId);
    return { pushed: 0, offline: true };
  }

  const res = await apiFetch<{ ok: boolean; applied: number; serverTime: string }>('/api/sync/push', {
    method: 'POST',
    body: { schoolId, mutations: batch },
    timeoutMs: 8000,
  });

  if (res.ok) {
    if (res.data?.serverTime) {
      lastOnlineTruthAt = res.data.serverTime;
    }
    const tables = new Set(batch.map((b) => b.table));
    tables.forEach((t) => broadcastChange(t, schoolId));
    // Flush any remaining items if >200 accumulated
    if (pendingMutations.length > 0) {
      void flushPendingCloudMutations();
    }
    return { pushed: res.data?.applied ?? batch.length, offline: false };
  }

  if (res.offline) {
    await enqueueSyncAction('sync_batch', { schoolId, mutations: batch }, schoolId);
    return { pushed: 0, offline: true };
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
  if (!session || !getOnlineToken()) return 0;

  const canListUsers = ['PlatformOwner', 'TenantAdmin', 'HeadTeacher'].includes(session.role);

  const requests: Promise<void>[] = [
    (async () => {
      const res = await apiFetch<{ schools?: School[] }>('/api/schools', { timeoutMs: 5000 });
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
          { timeoutMs: 5000 }
        );
        if (res.ok && Array.isArray(res.data?.users)) {
          isApplyingCloudPull = true;
          try {
            for (const u of res.data.users) {
              const existing = await db.users.get(u.id);
              await db.users.put({
                ...(existing || {}),
                ...u,
                pinHash: existing?.pinHash || '',
                linkedStudentIds: existing?.linkedStudentIds,
                assignedClassIds: existing?.assignedClassIds,
              });
              updated += 1;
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

/**
 * Pull authoritative cloud data from Cloudflare D1 into local IndexedDB.
 * - On startup / reconnect (`forceFull: true`), cloud is the source of truth and refreshes local cache.
 * - On background ticks (`forceFull: false`), performs ultra-fast delta sync (`?since=<cursor>`).
 * - If offline or unreachable, returns `{ online: false }` cleanly and leaves local IndexedDB intact.
 */
export async function pullCloudTruth(options?: {
  schoolId?: string;
  forceFull?: boolean;
}): Promise<{ online: boolean; updatedCount: number; syncedAt: string; fullRefresh: boolean }> {
  const syncedAt = new Date().toISOString();
  const session = getCurrentSession();
  const schoolId = options?.schoolId || session?.schoolId || 'comfort-academy';

  if (pullInFlight) {
    return { online: !!getOnlineToken(), updatedCount: 0, syncedAt, fullRefresh: false };
  }

  if (!getOnlineToken()) {
    const healthy = await checkApiHealth();
    return { online: healthy, updatedCount: 0, syncedAt, fullRefresh: false };
  }

  pullInFlight = true;
  try {
    const forceFull = !!options?.forceFull;
    const since = forceFull ? '' : getCursor(schoolId);
    const params = new URLSearchParams();
    if (since) params.set('since', since);
    if (schoolId) params.set('schoolId', schoolId);

    const [pullRes, assignmentsRes, metaUpdated] = await Promise.all([
      apiFetch<{ serverTime: string; schoolId: string; fullRefresh: boolean; records: CloudPullRecord[] }>(
        `/api/sync/pull?${params.toString()}`,
        { timeoutMs: forceFull ? 10000 : 5000 }
      ),
      syncAssignmentsDelta({
        schoolId,
        forceFull,
      }),
      forceFull ? pullSchoolsAndUsersFromCloud(schoolId) : Promise.resolve(0),
    ]);

    if (pullRes.offline) {
      return { online: false, updatedCount: 0, syncedAt, fullRefresh: forceFull };
    }

    let updatedCount = metaUpdated + assignmentsRes.updatedCount;

    if (pullRes.ok && pullRes.data) {
      const dirtyKeys = await getDirtyRecordKeys();
      const records = pullRes.data.records || [];

      if (records.length > 0) {
        isApplyingCloudPull = true;
        try {
          for (const rec of records) {
            const key = `${rec.table}:${rec.recordId}`;
            if (dirtyKeys.has(key)) continue; // keep unsynced local edit until queue flushes

            if (rec.table === 'settings') {
              if (rec.data && !rec.deletedAt) {
                const targetId = rec.recordId || schoolId;
                localStorage.setItem(
                  `school_settings_${targetId}`,
                  JSON.stringify({ ...rec.data, schoolId: targetId })
                );
                if (typeof rec.data.themeColor === 'string') {
                  applyTheme(rec.data.themeColor);
                }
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

      // Ensure student links remain accurate whenever cloud data refreshes
      if (forceFull || records.some((r) => r.table === 'students' || r.table === 'classes')) {
        await autoLinkStudentAccounts(schoolId);
      }

      if (updatedCount > 0) {
        broadcastChange('all', schoolId);
      }
    }

    await refreshPendingCount();
    return {
      online: true,
      updatedCount,
      syncedAt: lastOnlineTruthAt || syncedAt,
      fullRefresh: forceFull,
    };
  } finally {
    pullInFlight = false;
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
