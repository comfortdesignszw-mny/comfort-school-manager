import { db, getCurrentSession } from '../db';
import type { Assignment, AssignmentSubmission } from '../types';
import { apiFetch, canCallCloudApi, ensureCloudSession, getApiHealthStatus } from './apiClient';
import { enqueueSyncAction } from './syncService';

const BROADCAST_CHANNEL_NAME = 'comfort_assignments_live';
const STORAGE_PING_KEY = 'comfort_assignments_ping';

interface ServerAssignmentPayload {
  syncId: string;
  schoolId: string;
  classId: number;
  subject: string;
  title: string;
  instructions: string;
  dueDate: string;
  maxScore: number;
  teacherId: string;
  teacherName: string;
  attachments: Assignment['attachments'];
  version?: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

interface ServerSubmissionPayload {
  syncId: string;
  schoolId: string;
  assignmentSyncId: string;
  classId: number;
  studentId: number;
  studentUserId?: string;
  studentName: string;
  answerText: string;
  attachments: AssignmentSubmission['attachments'];
  submittedAt: string;
  deviceTime?: string;
  serverTime?: string;
  isLateOffline?: boolean;
  version?: number;
  score?: number;
  maxScore?: number;
  grade?: string;
  feedback?: string;
  gradedBy?: string;
  gradedAt?: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface AssignmentSyncEvent {
  type: 'assignment_published' | 'assignment_deleted' | 'submission_saved' | 'submission_graded' | 'delta_pulled';
  classId?: number;
  assignmentSyncId?: string;
  studentId?: number;
  at: string;
}

type EventCallback = (evt: AssignmentSyncEvent) => void;

const localListeners = new Set<EventCallback>();
let channel: BroadcastChannel | null = null;

function getChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null;
  if (!channel) {
    channel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
    channel.onmessage = (event) => {
      if (event?.data && typeof event.data === 'object') {
        const payload = event.data as AssignmentSyncEvent;
        localListeners.forEach((cb) => cb(payload));
      }
    };
  }
  return channel;
}

export function broadcastAssignmentEvent(evt: Omit<AssignmentSyncEvent, 'at'>): void {
  const full: AssignmentSyncEvent = { ...evt, at: new Date().toISOString() };
  localListeners.forEach((cb) => cb(full));
  try {
    getChannel()?.postMessage(full);
  } catch {
    // ignore BroadcastChannel failures on restricted webviews
  }
  try {
    localStorage.setItem(STORAGE_PING_KEY, JSON.stringify(full));
  } catch {
    // ignore quota errors
  }
}

export function subscribeAssignmentEvents(callback: EventCallback): () => void {
  getChannel();
  localListeners.add(callback);

  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_PING_KEY && e.newValue) {
      try {
        callback(JSON.parse(e.newValue) as AssignmentSyncEvent);
      } catch {
        // ignore parse errors
      }
    }
  };
  window.addEventListener('storage', onStorage);

  return () => {
    localListeners.delete(callback);
    window.removeEventListener('storage', onStorage);
  };
}

export function generateSyncId(prefix: 'asg' | 'sub'): string {
  const uid =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  return `${prefix}-${uid}`;
}

function cursorKey(kind: 'asg' | 'sub', scope: string): string {
  return `comfort_sync_cursor_${kind}_${scope}`;
}

function readCursor(kind: 'asg' | 'sub', scope: string): string {
  try {
    return localStorage.getItem(cursorKey(kind, scope)) || '';
  } catch {
    return '';
  }
}

function writeCursor(kind: 'asg' | 'sub', scope: string, value: string): void {
  try {
    localStorage.setItem(cursorKey(kind, scope), value);
  } catch {
    // ignore
  }
}

export async function pushAssignmentToCloud(assignment: Assignment): Promise<boolean> {
  const syncId = assignment.syncId || generateSyncId('asg');
  const payload = {
    syncId,
    schoolId: assignment.schoolId,
    classId: assignment.classId,
    subject: assignment.subject,
    title: assignment.title,
    instructions: assignment.instructions,
    dueDate: assignment.dueDate,
    maxScore: assignment.maxScore,
    teacherName: assignment.teacherName,
    attachments: assignment.attachments,
    createdAt: assignment.createdAt,
  };

  if (await ensureCloudSession()) {
    const res = await apiFetch('/api/assignments', {
      method: 'POST',
      body: payload,
      timeoutMs: 10000,
    });
    if (res.ok) {
      broadcastAssignmentEvent({ type: 'assignment_published', classId: assignment.classId, assignmentSyncId: syncId });
      return true;
    }
    if (res.offline || res.status === 401) {
      await enqueueSyncAction('upsert_assignment', payload, assignment.schoolId, {
        entity: 'assignments',
        recordId: syncId,
        operation: 'upsert',
        baseVersion: assignment.version,
        dependencyOrder: 60,
      });
    }
  } else {
    await enqueueSyncAction('upsert_assignment', payload, assignment.schoolId, {
      entity: 'assignments',
      recordId: syncId,
      operation: 'upsert',
      baseVersion: assignment.version,
      dependencyOrder: 60,
    });
  }

  broadcastAssignmentEvent({ type: 'assignment_published', classId: assignment.classId, assignmentSyncId: syncId });
  return false;
}

export async function pushDeleteAssignmentToCloud(syncId: string, classId: number, schoolId?: string): Promise<boolean> {
  if (await ensureCloudSession()) {
    const res = await apiFetch(`/api/assignments/${encodeURIComponent(syncId)}`, {
      method: 'DELETE',
    });
    if (res.ok || res.status === 404) {
      broadcastAssignmentEvent({ type: 'assignment_deleted', classId, assignmentSyncId: syncId });
      return true;
    }
    if (res.offline || res.status === 401) {
      await enqueueSyncAction('delete_assignment', { syncId }, schoolId, {
        entity: 'assignments',
        recordId: syncId,
        operation: 'delete',
        dependencyOrder: 62,
      });
    }
  } else {
    await enqueueSyncAction('delete_assignment', { syncId }, schoolId, {
      entity: 'assignments',
      recordId: syncId,
      operation: 'delete',
      dependencyOrder: 62,
    });
  }
  broadcastAssignmentEvent({ type: 'assignment_deleted', classId, assignmentSyncId: syncId });
  return false;
}

export async function pushSubmissionToCloud(
  submission: AssignmentSubmission,
  assignmentSyncId: string
): Promise<boolean> {
  const syncId = submission.syncId || generateSyncId('sub');
  const deviceTime = submission.deviceTime || submission.submittedAt || new Date().toISOString();
  const payload = {
    syncId,
    assignmentSyncId,
    classId: submission.classId,
    studentId: submission.studentId,
    studentName: submission.studentName,
    answerText: submission.answerText,
    attachments: submission.attachments,
    maxScore: submission.maxScore,
    submittedAt: submission.submittedAt,
    deviceTime,
  };

  if (await ensureCloudSession()) {
    const res = await apiFetch('/api/assignment-submissions', {
      method: 'POST',
      body: payload,
      timeoutMs: 10000,
    });
    if (res.ok) {
      broadcastAssignmentEvent({
        type: 'submission_saved',
        classId: submission.classId,
        assignmentSyncId,
        studentId: submission.studentId,
      });
      return true;
    }
    if (res.offline || res.status === 401) {
      await enqueueSyncAction('submit_assignment_answer', payload, submission.schoolId, {
        entity: 'assignmentSubmissions',
        recordId: syncId,
        operation: 'upsert',
        baseVersion: submission.version,
        dependencyOrder: 70,
      });
    }
  } else {
    await enqueueSyncAction('submit_assignment_answer', payload, submission.schoolId, {
      entity: 'assignmentSubmissions',
      recordId: syncId,
      operation: 'upsert',
      baseVersion: submission.version,
      dependencyOrder: 70,
    });
  }

  broadcastAssignmentEvent({
    type: 'submission_saved',
    classId: submission.classId,
    assignmentSyncId,
    studentId: submission.studentId,
  });
  return false;
}

export async function pushGradeToCloud(params: {
  syncId: string;
  classId: number;
  assignmentSyncId?: string;
  studentId: number;
  score: number;
  maxScore: number;
  feedback: string;
  gradedBy: string;
  gradedAt: string;
  schoolId?: string;
  baseVersion?: number;
}): Promise<boolean> {
  const payload = {
    syncId: params.syncId,
    classId: params.classId,
    assignmentSyncId: params.assignmentSyncId,
    studentId: params.studentId,
    score: params.score,
    maxScore: params.maxScore,
    feedback: params.feedback,
    gradedBy: params.gradedBy,
    gradedAt: params.gradedAt,
    baseVersion: params.baseVersion,
  };

  if (await ensureCloudSession()) {
    const res = await apiFetch(`/api/assignment-submissions/${encodeURIComponent(params.syncId)}/grade`, {
      method: 'PATCH',
      body: payload,
      timeoutMs: 10000,
    });
    if (res.ok) {
      broadcastAssignmentEvent({
        type: 'submission_graded',
        classId: params.classId,
        assignmentSyncId: params.assignmentSyncId,
        studentId: params.studentId,
      });
      return true;
    }
    if (res.offline || res.status === 401 || res.status === 409) {
      await enqueueSyncAction('grade_assignment_submission', payload, params.schoolId, {
        entity: 'assignmentSubmissions',
        recordId: params.syncId,
        operation: 'upsert',
        baseVersion: params.baseVersion,
        dependencyOrder: 75,
      });
    }
  } else {
    await enqueueSyncAction('grade_assignment_submission', payload, params.schoolId, {
      entity: 'assignmentSubmissions',
      recordId: params.syncId,
      operation: 'upsert',
      baseVersion: params.baseVersion,
      dependencyOrder: 75,
    });
  }

  broadcastAssignmentEvent({
    type: 'submission_graded',
    classId: params.classId,
    assignmentSyncId: params.assignmentSyncId,
    studentId: params.studentId,
  });
  return false;
}

async function mergeAssignmentsFromServer(items: ServerAssignmentPayload[]): Promise<number> {
  let changed = 0;
  for (const item of items) {
    const existing = await db.assignments.where('syncId').equals(item.syncId).first();
    if (item.deletedAt) {
      if (existing?.id) {
        await db.assignments.delete(existing.id);
        const linkedSubs = await db.assignmentSubmissions.where('assignmentId').equals(existing.id).toArray();
        if (linkedSubs.length > 0) {
          await db.assignmentSubmissions.bulkDelete(linkedSubs.map((s) => s.id!).filter(Boolean));
        }
        changed += 1;
      }
      continue;
    }
    const record: Assignment = {
      ...(existing || {}),
      syncId: item.syncId,
      schoolId: item.schoolId,
      classId: item.classId,
      subject: item.subject,
      title: item.title,
      instructions: item.instructions,
      dueDate: item.dueDate,
      maxScore: item.maxScore,
      teacherId: item.teacherId,
      teacherName: item.teacherName,
      attachments: item.attachments || [],
      version: item.version ?? existing?.version ?? 1,
      syncStatus: 'Synced',
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
    if (existing?.id) {
      await db.assignments.put({ ...record, id: existing.id });
    } else {
      await db.assignments.add(record);
    }
    changed += 1;
  }
  return changed;
}

async function mergeSubmissionsFromServer(
  items: ServerSubmissionPayload[]
): Promise<{ changed: number; unmatched: number }> {
  let changed = 0;
  let unmatched = 0;
  for (const item of items) {
    const assignment = await db.assignments.where('syncId').equals(item.assignmentSyncId).first();
    const existingBySync = await db.assignmentSubmissions.where('syncId').equals(item.syncId).first();
    const existing =
      existingBySync ||
      (assignment?.id
        ? await db.assignmentSubmissions
            .where('[assignmentId+studentId]')
            .equals([assignment.id, item.studentId])
            .first()
        : undefined);

    if (item.deletedAt) {
      if (existing?.id) {
        await db.assignmentSubmissions.delete(existing.id);
        changed += 1;
      }
      continue;
    }

    if (!assignment?.id) {
      unmatched += 1;
      continue;
    }

    const record: AssignmentSubmission = {
      ...(existing || {}),
      syncId: item.syncId,
      schoolId: item.schoolId,
      assignmentId: assignment.id,
      assignmentSyncId: item.assignmentSyncId,
      studentId: item.studentId,
      studentUserId: item.studentUserId,
      studentName: item.studentName,
      classId: item.classId,
      answerText: item.answerText,
      attachments: item.attachments || [],
      submittedAt: item.submittedAt,
      deviceTime: item.deviceTime || existing?.deviceTime,
      serverTime: item.serverTime || item.updatedAt,
      isLateOffline: item.isLateOffline ?? existing?.isLateOffline,
      version: item.version ?? existing?.version ?? 1,
      syncStatus: 'Synced',
      score: item.score,
      maxScore: item.maxScore,
      grade: item.grade,
      feedback: item.feedback,
      gradedBy: item.gradedBy,
      gradedAt: item.gradedAt,
      updatedAt: item.updatedAt,
    };

    if (existing?.id) {
      await db.assignmentSubmissions.put({ ...record, id: existing.id });
    } else {
      await db.assignmentSubmissions.add(record);
    }

    if (item.score !== undefined && assignment.subject) {
      const student = await db.students.get(item.studentId);
      if (student?.id) {
        const max = item.maxScore || assignment.maxScore || 100;
        const pct = Math.round((item.score / max) * 100);
        if (student.schoolData?.marks?.[assignment.subject] !== pct) {
          await db.students.update(student.id, {
            schoolData: {
              ...student.schoolData,
              marks: {
                ...(student.schoolData?.marks || {}),
                [assignment.subject]: pct,
              },
            },
            updatedAt: item.updatedAt,
          });
        }
      }
    }

    changed += 1;
  }
  return { changed, unmatched };
}

const ASSIGNMENT_PUSH_ROLES = new Set(['PlatformOwner', 'TenantAdmin', 'HeadTeacher', 'Teacher']);

export async function backfillLocalAssignmentsAndSubmissions(
  schoolId: string,
  knownServerAsgIds?: Set<string>,
  knownServerSubIds?: Set<string>
): Promise<number> {
  const session = getCurrentSession();
  if (!session || !canCallCloudApi()) return 0;

  let serverAsgIds = knownServerAsgIds;
  let serverSubIds = knownServerSubIds;

  if (!serverAsgIds || !serverSubIds) {
    const [asgRes, subRes] = await Promise.all([
      apiFetch<{ assignments: ServerAssignmentPayload[] }>('/api/assignments', { timeoutMs: 6000 }),
      session.role === 'Parent'
        ? Promise.resolve({ ok: true, offline: false, status: 200, data: { submissions: [] } })
        : apiFetch<{ submissions: ServerSubmissionPayload[] }>('/api/assignment-submissions', { timeoutMs: 6000 }),
    ]);
    if (!asgRes.ok || !subRes.ok) return 0;
    serverAsgIds = new Set((asgRes.data?.assignments || []).map((a) => a.syncId));
    serverSubIds = new Set((subRes.data?.submissions || []).map((s) => s.syncId));
  }

  let pushed = 0;
  const canWriteAssignments = ASSIGNMENT_PUSH_ROLES.has(session.role);
  const canBackfillOwnSubmissions = session.role === 'Student' || canWriteAssignments;

  const localAssignments = (await db.assignments.toArray()).filter(
    (a) => !a.schoolId || a.schoolId === schoolId
  );

  const asgSyncByLocalId = new Map<number, string>();

  for (const a of localAssignments) {
    const resolvedSyncId = a.syncId || generateSyncId('asg');
    if (!a.syncId && a.id) {
      await db.assignments.update(a.id, { syncId: resolvedSyncId, schoolId: a.schoolId || schoolId });
    }
    if (a.id) {
      asgSyncByLocalId.set(a.id, resolvedSyncId);
    }

    if (canWriteAssignments && !serverAsgIds.has(resolvedSyncId)) {
      const res = await apiFetch('/api/assignments', {
        method: 'POST',
        body: {
          syncId: resolvedSyncId,
          schoolId: a.schoolId || schoolId,
          classId: a.classId,
          subject: a.subject,
          title: a.title,
          instructions: a.instructions,
          dueDate: a.dueDate,
          maxScore: a.maxScore,
          teacherName: a.teacherName,
          attachments: a.attachments || [],
          createdAt: a.createdAt,
        },
        timeoutMs: 8000,
      });
      if (res.ok) {
        serverAsgIds.add(resolvedSyncId);
        pushed += 1;
      }
    }
  }

  if (canBackfillOwnSubmissions) {
    const localSubs = (await db.assignmentSubmissions.toArray()).filter(
      (s) => !s.schoolId || s.schoolId === schoolId
    );
    const myNameLower = (session.fullName || '').trim().toLowerCase();

    for (const s of localSubs) {
      if (session.role === 'Student') {
        const matchesUser =
          (s.studentUserId && s.studentUserId === session.userId) ||
          (!s.studentUserId && !!myNameLower && (s.studentName || '').trim().toLowerCase() === myNameLower);
        if (!matchesUser) continue;
      }

      const assignmentSyncId = s.assignmentSyncId || asgSyncByLocalId.get(s.assignmentId);
      if (!assignmentSyncId || !serverAsgIds.has(assignmentSyncId)) continue;

      const resolvedSyncId = s.syncId || generateSyncId('sub');
      if ((!s.syncId || !s.assignmentSyncId) && s.id) {
        await db.assignmentSubmissions.update(s.id, {
          syncId: resolvedSyncId,
          assignmentSyncId,
          schoolId: s.schoolId || schoolId,
        });
      }

      if (!serverSubIds.has(resolvedSyncId)) {
        const res = await apiFetch<{ ok: boolean; syncId?: string }>('/api/assignment-submissions', {
          method: 'POST',
          body: {
            syncId: resolvedSyncId,
            assignmentSyncId,
            classId: s.classId,
            studentId: s.studentId,
            studentName: s.studentName,
            answerText: s.answerText,
            attachments: s.attachments || [],
            maxScore: s.maxScore,
            submittedAt: s.submittedAt,
            deviceTime: s.deviceTime || s.submittedAt,
          },
          timeoutMs: 10000,
        });
        if (res.ok) {
          const finalId = res.data?.syncId || resolvedSyncId;
          serverSubIds.add(finalId);
          pushed += 1;

          if (canWriteAssignments && s.score !== undefined) {
            await apiFetch(`/api/assignment-submissions/${encodeURIComponent(finalId)}/grade`, {
              method: 'PATCH',
              body: {
                score: s.score,
                maxScore: s.maxScore || 100,
                feedback: s.feedback || '',
                gradedBy: s.gradedBy || session.fullName,
                gradedAt: s.gradedAt || s.updatedAt || new Date().toISOString(),
              },
              timeoutMs: 6000,
            });
          }
        }
      }
    }
  }

  return pushed;
}

export async function syncAssignmentsDelta(options: {
  schoolId: string;
  classId?: number | null;
  studentId?: number | null;
  forceFull?: boolean;
}): Promise<{
  online: boolean;
  offline?: boolean;
  noBackend?: boolean;
  updatedCount: number;
  syncedAt: string;
  authRequired?: boolean;
  error?: string;
}> {
  const syncedAt = new Date().toISOString();
  const hasSession = await ensureCloudSession();
  if (!hasSession) {
    const health = await getApiHealthStatus();
    if (health.offline && health.noBackend) {
      return { online: false, offline: false, noBackend: true, updatedCount: 0, syncedAt };
    }
    if (health.offline) {
      return { online: false, offline: true, updatedCount: 0, syncedAt };
    }
    if (!health.ok) {
      return {
        online: false,
        offline: false,
        updatedCount: 0,
        syncedAt,
        error: health.detail || 'Cloud database needs attention.',
      };
    }
    return { online: false, offline: false, updatedCount: 0, syncedAt, authRequired: true };
  }

  const session = getCurrentSession();
  const isParent = session?.role === 'Parent';
  const isRestricted = session?.role === 'Student' || isParent;
  const scope = isParent && options.studentId
    ? `${options.schoolId}_parent_${options.studentId}`
    : `${options.schoolId}`;

  const asgSince = options.forceFull ? '' : readCursor('asg', scope);
  const subSince = options.forceFull ? '' : readCursor('sub', scope);

  const asgParams = new URLSearchParams();
  if (options.schoolId) asgParams.set('schoolId', options.schoolId);
  if (asgSince) asgParams.set('since', asgSince);

  const subParams = new URLSearchParams();
  if (options.schoolId) subParams.set('schoolId', options.schoolId);
  if (isParent && options.studentId) subParams.set('studentId', String(options.studentId));
  if (subSince) subParams.set('since', subSince);

  const [asgRes, subRes] = await Promise.all([
    apiFetch<{ serverTime: string; assignments: ServerAssignmentPayload[] }>(
      `/api/assignments?${asgParams.toString()}`,
      { timeoutMs: options.forceFull ? 12000 : 8000 }
    ),
    apiFetch<{ serverTime: string; submissions: ServerSubmissionPayload[] }>(
      `/api/assignment-submissions?${subParams.toString()}`,
      { timeoutMs: options.forceFull ? 12000 : 8000 }
    ),
  ]);

  if (asgRes.authFailure || subRes.authFailure) {
    return { online: false, offline: false, updatedCount: 0, syncedAt, authRequired: true };
  }

  if (asgRes.offline || subRes.offline) {
    const noBackend = !!(asgRes.noBackend || subRes.noBackend);
    return { online: false, offline: !noBackend, noBackend, updatedCount: 0, syncedAt };
  }

  if (!asgRes.ok || !subRes.ok) {
    return {
      online: false,
      offline: false,
      updatedCount: 0,
      syncedAt,
      error: asgRes.error || subRes.error || 'Failed to sync assignments from cloud.',
    };
  }

  let updatedCount = 0;
  let serverAsgIds: Set<string> | undefined;
  let serverSubIds: Set<string> | undefined;

  if (asgRes.data) {
    const serverAssignments = asgRes.data.assignments || [];
    serverAsgIds = new Set(serverAssignments.map((a) => a.syncId));
    updatedCount += await mergeAssignmentsFromServer(serverAssignments);
    if (asgRes.data.serverTime) writeCursor('asg', scope, asgRes.data.serverTime);
  }

  if (subRes.data) {
    const serverSubmissions = subRes.data.submissions || [];
    serverSubIds = new Set(serverSubmissions.map((s) => s.syncId));
    const merged = await mergeSubmissionsFromServer(serverSubmissions);
    updatedCount += merged.changed;
    if (subRes.data.serverTime && merged.unmatched === 0) {
      writeCursor('sub', scope, subRes.data.serverTime);
    }
  }

  if (options.forceFull && serverAsgIds && serverSubIds) {
    const queued = await db.syncQueue.toArray();
    const pendingAsgSyncIds = new Set(
      queued
        .filter((q) => (q.type === 'upsert_assignment' || q.entity === 'assignments') && typeof q.payload?.syncId === 'string')
        .map((q) => String(q.payload.syncId))
    );
    const pendingSubSyncIds = new Set(
      queued
        .filter((q) => (q.type === 'submit_assignment_answer' || q.entity === 'assignmentSubmissions') && typeof q.payload?.syncId === 'string')
        .map((q) => String(q.payload.syncId))
    );

    if (!isRestricted && serverAsgIds.size === 0 && serverSubIds.size === 0) {
      updatedCount += await backfillLocalAssignmentsAndSubmissions(
        options.schoolId,
        serverAsgIds,
        serverSubIds
      );
    } else {
      const localAsgs = await db.assignments.toArray();
      const staleAsgIds = localAsgs
        .filter((a) => {
          if (a.id === undefined) return false;
          if (session?.role !== 'PlatformOwner' && a.schoolId && a.schoolId !== options.schoolId) return true;
          if (a.schoolId && a.schoolId !== options.schoolId) return false;
          if (a.syncId && pendingAsgSyncIds.has(a.syncId)) return false;
          return !a.syncId || !serverAsgIds!.has(a.syncId);
        })
        .map((a) => a.id!);
      if (staleAsgIds.length > 0) {
        await db.assignments.bulkDelete(staleAsgIds);
        updatedCount += staleAsgIds.length;
      }

      const localSubs = await db.assignmentSubmissions.toArray();
      const staleSubIds = localSubs
        .filter((s) => {
          if (s.id === undefined) return false;
          if (session?.role !== 'PlatformOwner' && s.schoolId && s.schoolId !== options.schoolId) return true;
          if (s.schoolId && s.schoolId !== options.schoolId) return false;
          if (s.syncId && pendingSubSyncIds.has(s.syncId)) return false;
          return !s.syncId || !serverSubIds!.has(s.syncId);
        })
        .map((s) => s.id!);
      if (staleSubIds.length > 0) {
        await db.assignmentSubmissions.bulkDelete(staleSubIds);
        updatedCount += staleSubIds.length;
      }
    }
  }

  if (updatedCount > 0) {
    broadcastAssignmentEvent({ type: 'delta_pulled', classId: options.classId || undefined });
  }

  return { online: true, updatedCount, syncedAt };
}

/**
 * Subscribe to live assignment sync: BroadcastChannel + 20s visible-only polling + instant focus/online return sync.
 */
export function startLiveAssignmentSync(options: {
  schoolId: string;
  classId?: number | null;
  studentId?: number | null;
  intervalMs?: number;
  onSync?: (status: {
    online: boolean;
    offline?: boolean;
    noBackend?: boolean;
    updatedCount: number;
    syncedAt: string;
    authRequired?: boolean;
    error?: string;
  }) => void;
}): () => void {
  let stopped = false;
  let running = false;

  const runPull = async (forceFull = false) => {
    if (stopped || running) return;
    running = true;
    try {
      const result = await syncAssignmentsDelta({
        schoolId: options.schoolId,
        classId: options.classId,
        studentId: options.studentId,
        forceFull,
      });
      if (!stopped) options.onSync?.(result);
    } finally {
      running = false;
    }
  };

  void runPull(true);

  const timer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      void runPull(false);
    }
  }, options.intervalMs ?? 20000);

  const handleFocus = () => void runPull(false);
  const handleOnline = () => void runPull(true);
  const handlePageShow = () => void runPull(true);
  const handleVisibility = () => {
    if (document.visibilityState === 'visible') void runPull(false);
  };

  window.addEventListener('focus', handleFocus);
  window.addEventListener('online', handleOnline);
  window.addEventListener('pageshow', handlePageShow);
  document.addEventListener('visibilitychange', handleVisibility);

  const unsubEvents = subscribeAssignmentEvents((evt) => {
    if (evt.type !== 'delta_pulled') {
      options.onSync?.({ online: canCallCloudApi(), updatedCount: 1, syncedAt: evt.at });
    }
  });

  return () => {
    stopped = true;
    clearInterval(timer);
    window.removeEventListener('focus', handleFocus);
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('pageshow', handlePageShow);
    document.removeEventListener('visibilitychange', handleVisibility);
    unsubEvents();
  };
}
