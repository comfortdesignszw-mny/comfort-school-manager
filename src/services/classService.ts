import { db, getCurrentSession } from '../db';
import type { Class } from '../types';
import { apiFetch, ensureCloudSession } from './apiClient';
import { runWithoutCloudSyncEcho } from './cloudSyncService';
import { enqueueSyncAction, refreshPendingCount } from './syncService';

export const CLASS_WRITE_ROLES = new Set([
  'PlatformOwner',
  'TenantAdmin',
  'HeadTeacher',
  'Teacher',
  'Admissions',
]);

export function canUserWriteClasses(role?: string): boolean {
  return !!role && CLASS_WRITE_ROLES.has(role);
}

export type ClassWriteResult =
  | { status: 'saved'; data: Class; message: string }
  | { status: 'pending'; data: Class; message: string }
  | {
      status: 'conflict';
      error: string;
      serverVersion?: number;
      updatedBy?: string;
      updatedAt?: string;
      current?: Class;
    }
  | { status: 'error'; error: string; code?: string; httpStatus?: number };

function generateClassSyncId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cls-${crypto.randomUUID()}`;
  }
  return `cls-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeServerClass(raw: Record<string, unknown>, fallbackSchoolId: string): Class {
  const numId =
    raw.id !== undefined && raw.id !== null && Number.isFinite(Number(raw.id)) && Number(raw.id) > 0
      ? Number(raw.id)
      : undefined;
  return {
    ...(raw as unknown as Class),
    id: numId,
    syncId: typeof raw.syncId === 'string' && raw.syncId.trim() ? raw.syncId.trim() : undefined,
    schoolId: typeof raw.schoolId === 'string' && raw.schoolId.trim() ? raw.schoolId.trim() : fallbackSchoolId,
    status: raw.status === 'Archived' ? 'Archived' : 'Active',
    syncStatus: 'Synced',
    version: Number(raw.version || 1),
  };
}

async function upsertConfirmedClassInCache(serverClass: Class): Promise<Class> {
  await runWithoutCloudSyncEcho(async () => {
    if (serverClass.syncId) {
      // Remove any stale local placeholder sharing the same syncId under a different numeric id
      const matching = await db.classes.filter((c) => c.syncId === serverClass.syncId).toArray();
      for (const m of matching) {
        if (m.id !== undefined && m.id !== serverClass.id) {
          await db.classes.delete(m.id);
        }
      }
    }
    if (serverClass.id !== undefined && serverClass.id > 0) {
      await db.classes.put({ ...serverClass, syncStatus: 'Synced' });
    } else {
      const assigned = await db.classes.add({ ...serverClass, syncStatus: 'Synced' });
      serverClass.id = Number(assigned);
    }
  });
  return serverClass;
}

function notifyClassesUpdated(schoolId: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('comfort:cloud-data-updated', {
        detail: { schoolId, table: 'classes', updatedCount: 1, syncedAt: new Date().toISOString() },
      })
    );
  }
}

/**
 * Fetch authoritative classes list directly from Cloudflare D1 when online,
 * updating the local IndexedDB cache without wiping unsynced Pending/Conflict rows.
 */
export async function fetchClassesFromServer(options?: {
  includeArchived?: boolean;
  schoolId?: string;
}): Promise<{ online: boolean; classes?: Class[]; error?: string }> {
  const session = getCurrentSession();
  const schoolId = options?.schoolId || session?.schoolId || 'comfort-academy';

  const hasSession = await ensureCloudSession();
  if (!hasSession) {
    return { online: false };
  }

  const params = new URLSearchParams();
  params.set('schoolId', schoolId);
  if (options?.includeArchived) params.set('includeArchived', '1');

  const res = await apiFetch<{ classes?: Array<Record<string, unknown>>; schoolId?: string }>(
    `/api/classes?${params.toString()}`,
    { timeoutMs: 10000 }
  );

  if (res.offline) {
    return { online: false };
  }
  if (!res.ok || !Array.isArray(res.data?.classes)) {
    return { online: false, error: res.error || `Failed to load classes (${res.status}).` };
  }

  const serverClasses = res.data.classes.map((c) => normalizeServerClass(c, schoolId));

  // Merge into IndexedDB preserving any Pending/Conflict rows
  const queued = await db.syncQueue
    .where('status')
    .anyOf(['Pending', 'Failed', 'Conflict'])
    .filter((q) => q.entity === 'classes')
    .toArray();
  const dirtyIds = new Set<string>();
  for (const q of queued) {
    if (q.recordId) dirtyIds.add(q.recordId);
    const sid = typeof q.payload?.syncId === 'string' ? q.payload.syncId : '';
    if (sid) dirtyIds.add(sid);
    if (q.payload?.id !== undefined) dirtyIds.add(String(q.payload.id));
  }

  const serverSyncIds = new Set(serverClasses.map((c) => c.syncId).filter(Boolean) as string[]);
  const serverNumIds = new Set(serverClasses.map((c) => c.id).filter((id): id is number => id !== undefined));

  await runWithoutCloudSyncEcho(async () => {
    for (const sc of serverClasses) {
      const isDirty =
        (sc.syncId && dirtyIds.has(sc.syncId)) || (sc.id !== undefined && dirtyIds.has(String(sc.id)));
      if (isDirty) continue;
      if (sc.syncId) {
        const dup = await db.classes.filter((c) => c.syncId === sc.syncId && c.id !== sc.id).toArray();
        for (const d of dup) {
          if (d.id !== undefined) await db.classes.delete(d.id);
        }
      }
      if (sc.id !== undefined) {
        await db.classes.put({ ...sc, syncStatus: 'Synced' });
      }
    }

    // Only prune stale local rows belonging to this school when NOT Pending/Conflict
    const localRows = await db.classes.toArray();
    for (const lr of localRows) {
      if (lr.schoolId && lr.schoolId.toLowerCase() !== schoolId.toLowerCase()) continue;
      if (lr.syncStatus === 'Pending' || lr.syncStatus === 'Conflict') continue;
      if (lr.syncId && dirtyIds.has(lr.syncId)) continue;
      if (lr.id !== undefined && dirtyIds.has(String(lr.id))) continue;
      if (!options?.includeArchived && lr.status === 'Archived') {
        // Keep archived rows cached only if we aren't dropping them, or let archived toggle fetch them
        continue;
      }
      const inServer =
        (lr.syncId && serverSyncIds.has(lr.syncId)) ||
        (lr.id !== undefined && serverNumIds.has(lr.id));
      if (!inServer && lr.id !== undefined) {
        await db.classes.delete(lr.id);
      }
    }
  });

  return { online: true, classes: serverClasses };
}

/**
 * Create a class:
 * - Online: writes to D1 via Worker FIRST; updates local cache and returns 'saved' ONLY after D1 confirms.
 * - Offline: stores locally with syncStatus='Pending', queues in outbox, returns 'pending'.
 * - Server error (403/400/500): returns real error without pretending it saved.
 */
export async function createClassOnlineFirst(
  input: Omit<Class, 'id' | 'syncId' | 'version' | 'syncStatus' | 'status'>
): Promise<ClassWriteResult> {
  const session = getCurrentSession();
  const schoolId = input.schoolId || session?.schoolId || 'comfort-academy';
  const syncId = generateClassSyncId();
  const name = input.name.trim();
  if (!name) {
    return { status: 'error', error: 'Please enter a class name.' };
  }

  const payload = {
    ...input,
    name,
    schoolId,
    syncId,
    status: 'Active' as const,
  };

  const onlineReady = typeof navigator === 'undefined' ? true : navigator.onLine;
  if (onlineReady) {
    const hasSession = await ensureCloudSession();
    if (hasSession) {
      const res = await apiFetch<{ ok?: boolean; class?: Record<string, unknown>; error?: string; code?: string }>(
        '/api/classes',
        { method: 'POST', body: payload, timeoutMs: 12000 }
      );

      if (res.ok && res.data?.class) {
        const confirmed = normalizeServerClass(res.data.class, schoolId);
        await upsertConfirmedClassInCache(confirmed);
        notifyClassesUpdated(schoolId);
        return { status: 'saved', data: confirmed, message: `Saved "${confirmed.name}" to D1.` };
      }

      if (!res.offline) {
        return {
          status: 'error',
          error: res.error || `Could not save class to server (${res.status}).`,
          code: res.code,
          httpStatus: res.status,
        };
      }
      // Fall through to offline queue only if genuinely unreachable
    }
  }

  // Offline queue fallback
  let pendingClass: Class = {
    ...payload,
    version: 1,
    syncStatus: 'Pending',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await runWithoutCloudSyncEcho(async () => {
    const assignedId = await db.classes.add(pendingClass);
    pendingClass = { ...pendingClass, id: Number(assignedId) };
  });

  await enqueueSyncAction('record_mutation', { ...pendingClass, schoolId, syncId }, schoolId, {
    entity: 'classes',
    recordId: syncId,
    operation: 'upsert',
    baseVersion: 0,
  });
  await refreshPendingCount();
  notifyClassesUpdated(schoolId);

  return {
    status: 'pending',
    data: pendingClass,
    message: `Offline: "${pendingClass.name}" queued as Pending and will sync when reconnected.`,
  };
}

/**
 * Update a class:
 * - Online: PATCH /api/classes/:syncId with baseVersion optimistic locking.
 * - Returns 'conflict' on 409 so UI warns the user immediately before overwriting.
 * - Offline: updates local cache with syncStatus='Pending' and enqueues in outbox.
 */
export async function updateClassOnlineFirst(
  target: Class,
  patch: Partial<Class>,
  options?: { force?: boolean }
): Promise<ClassWriteResult> {
  const session = getCurrentSession();
  const schoolId = target.schoolId || session?.schoolId || 'comfort-academy';
  const identifier = target.syncId || (target.id !== undefined ? String(target.id) : '');
  if (!identifier) {
    return { status: 'error', error: 'Class identifier is missing. Please refresh and try again.' };
  }

  const baseVersion = typeof target.version === 'number' ? target.version : undefined;
  const body: Record<string, unknown> = {
    ...patch,
    schoolId,
    ...(baseVersion !== undefined ? { baseVersion } : {}),
    ...(options?.force ? { force: true } : {}),
  };

  const onlineReady = typeof navigator === 'undefined' ? true : navigator.onLine;
  if (onlineReady) {
    const hasSession = await ensureCloudSession();
    if (hasSession) {
      const res = await apiFetch<{
        ok?: boolean;
        class?: Record<string, unknown>;
        serverVersion?: number;
        updatedBy?: string;
        updatedAt?: string;
        current?: Record<string, unknown>;
        error?: string;
        code?: string;
      }>(`/api/classes/${encodeURIComponent(identifier)}`, {
        method: 'PATCH',
        body,
        timeoutMs: 12000,
      });

      if (res.ok && res.data?.class) {
        const confirmed = normalizeServerClass(res.data.class, schoolId);
        await upsertConfirmedClassInCache(confirmed);
        notifyClassesUpdated(schoolId);
        return { status: 'saved', data: confirmed, message: `Saved changes to "${confirmed.name}" (v${confirmed.version}).` };
      }

      if (res.status === 409 || res.code === 'VERSION_CONFLICT') {
        const serverCurrent = res.data?.current
          ? normalizeServerClass(res.data.current, schoolId)
          : undefined;
        return {
          status: 'conflict',
          error:
            res.error ||
            'Another user edited this class first. Reload the latest version before saving your changes.',
          serverVersion: res.data?.serverVersion,
          updatedBy: res.data?.updatedBy,
          updatedAt: res.data?.updatedAt,
          current: serverCurrent,
        };
      }

      if (!res.offline) {
        return {
          status: 'error',
          error: res.error || `Could not update class on server (${res.status}).`,
          code: res.code,
          httpStatus: res.status,
        };
      }
    }
  }

  // Offline queue fallback
  const merged: Class = {
    ...target,
    ...patch,
    schoolId,
    syncStatus: 'Pending',
    updatedAt: new Date().toISOString(),
  };

  await runWithoutCloudSyncEcho(async () => {
    if (target.id !== undefined) {
      await db.classes.put(merged);
    }
  });

  await enqueueSyncAction('record_mutation', { ...merged, syncId: target.syncId || identifier }, schoolId, {
    entity: 'classes',
    recordId: target.syncId || identifier,
    operation: 'upsert',
    baseVersion,
  });
  await refreshPendingCount();
  notifyClassesUpdated(schoolId);

  return {
    status: 'pending',
    data: merged,
    message: `Offline: changes to "${merged.name}" queued as Pending.`,
  };
}

/**
 * Archive (soft-delete) a class. Hard delete is disabled.
 */
export async function archiveClassOnlineFirst(target: Class): Promise<ClassWriteResult> {
  const session = getCurrentSession();
  const schoolId = target.schoolId || session?.schoolId || 'comfort-academy';
  const identifier = target.syncId || (target.id !== undefined ? String(target.id) : '');
  if (!identifier) {
    return { status: 'error', error: 'Class identifier is missing.' };
  }
  const baseVersion = typeof target.version === 'number' ? target.version : undefined;

  const onlineReady = typeof navigator === 'undefined' ? true : navigator.onLine;
  if (onlineReady) {
    const hasSession = await ensureCloudSession();
    if (hasSession) {
      const res = await apiFetch<{
        ok?: boolean;
        class?: Record<string, unknown>;
        serverVersion?: number;
        updatedBy?: string;
        updatedAt?: string;
        current?: Record<string, unknown>;
        error?: string;
        code?: string;
      }>(`/api/classes/${encodeURIComponent(identifier)}/archive`, {
        method: 'POST',
        body: { schoolId, baseVersion },
        timeoutMs: 12000,
      });

      if (res.ok && res.data?.class) {
        const confirmed = normalizeServerClass(res.data.class, schoolId);
        await upsertConfirmedClassInCache(confirmed);
        notifyClassesUpdated(schoolId);
        return { status: 'saved', data: confirmed, message: `Archived "${confirmed.name}".` };
      }
      if (res.status === 409 || res.code === 'VERSION_CONFLICT') {
        return {
          status: 'conflict',
          error: res.error || 'Another user edited this class first. Refresh before archiving.',
          serverVersion: res.data?.serverVersion,
          updatedBy: res.data?.updatedBy,
          updatedAt: res.data?.updatedAt,
          current: res.data?.current ? normalizeServerClass(res.data.current, schoolId) : undefined,
        };
      }
      if (!res.offline) {
        return {
          status: 'error',
          error: res.error || `Could not archive class (${res.status}).`,
          code: res.code,
          httpStatus: res.status,
        };
      }
    }
  }

  const archived: Class = {
    ...target,
    status: 'Archived',
    archivedAt: new Date().toISOString(),
    syncStatus: 'Pending',
  };
  await runWithoutCloudSyncEcho(async () => {
    if (target.id !== undefined) {
      await db.classes.put(archived);
    }
  });
  await enqueueSyncAction('record_mutation', { ...archived, syncId: target.syncId || identifier }, schoolId, {
    entity: 'classes',
    recordId: target.syncId || identifier,
    operation: 'delete',
    baseVersion,
  });
  await refreshPendingCount();
  notifyClassesUpdated(schoolId);
  return { status: 'pending', data: archived, message: `Offline: "${archived.name}" queued for archiving.` };
}

/**
 * Restore an archived class back to Active.
 */
export async function restoreClassOnlineFirst(target: Class): Promise<ClassWriteResult> {
  const session = getCurrentSession();
  const schoolId = target.schoolId || session?.schoolId || 'comfort-academy';
  const identifier = target.syncId || (target.id !== undefined ? String(target.id) : '');
  if (!identifier) {
    return { status: 'error', error: 'Class identifier is missing.' };
  }
  const hasSession = await ensureCloudSession();
  if (!hasSession) {
    return { status: 'error', error: 'Restoring an archived class requires an active online connection.' };
  }

  const res = await apiFetch<{ ok?: boolean; class?: Record<string, unknown>; error?: string; code?: string }>(
    `/api/classes/${encodeURIComponent(identifier)}/restore`,
    { method: 'POST', body: { schoolId, baseVersion: target.version }, timeoutMs: 12000 }
  );

  if (res.ok && res.data?.class) {
    const confirmed = normalizeServerClass(res.data.class, schoolId);
    await upsertConfirmedClassInCache(confirmed);
    notifyClassesUpdated(schoolId);
    return { status: 'saved', data: confirmed, message: `Restored "${confirmed.name}".` };
  }
  return {
    status: 'error',
    error: res.error || `Could not restore class (${res.status}).`,
    code: res.code,
    httpStatus: res.status,
  };
}

/**
 * Sync teacher assignedClassIds to D1 when the signed-in user is permitted (Admin/HeadTeacher/Owner).
 * D1 `classes` rows remain the primary source of truth for Teachers and Admissions.
 */
export async function syncUserAssignedClassesToServer(
  userId: string,
  assignedClassIds: number[]
): Promise<boolean> {
  const session = getCurrentSession();
  if (!session || !['PlatformOwner', 'TenantAdmin', 'HeadTeacher'].includes(session.role)) {
    return false;
  }
  const hasSession = await ensureCloudSession();
  if (!hasSession) return false;
  const res = await apiFetch(`/api/users/${encodeURIComponent(userId)}/classes`, {
    method: 'PATCH',
    body: { assignedClassIds },
    timeoutMs: 8000,
  });
  return res.ok;
}
