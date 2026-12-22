import { db } from '../db';
import type { Assignment, AssignmentSubmission } from '../types';
import { apiFetch, getOnlineToken } from './apiClient';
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

/**
 * Push a newly created/updated assignment directly to D1 (fast path),
 * or enqueue it for retry when offline.
 */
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

  if (getOnlineToken()) {
    const res = await apiFetch('/api/assignments', {
      method: 'POST',
      body: payload,
      timeoutMs: 8000,
    });
    if (res.ok) {
      broadcastAssignmentEvent({ type: 'assignment_published', classId: assignment.classId, assignmentSyncId: syncId });
      return true;
    }
    if (res.offline) {
      await enqueueSyncAction('upsert_assignment', payload, assignment.schoolId);
    }
  } else {
    await enqueueSyncAction('upsert_assignment', payload, assignment.schoolId);
  }

  broadcastAssignmentEvent({ type: 'assignment_published', classId: assignment.classId, assignmentSyncId: syncId });
  return false;
}

export async function pushDeleteAssignmentToCloud(syncId: string, classId: number, schoolId?: string): Promise<boolean> {
  if (getOnlineToken()) {
    const res = await apiFetch(`/api/assignments/${encodeURIComponent(syncId)}`, {
      method: 'DELETE',
    });
    if (res.ok || res.status === 404) {
      broadcastAssignmentEvent({ type: 'assignment_deleted', classId, assignmentSyncId: syncId });
      return true;
    }
    if (res.offline) {
      await enqueueSyncAction('delete_assignment', { syncId }, schoolId);
    }
  } else {
    await enqueueSyncAction('delete_assignment', { syncId }, schoolId);
  }
  broadcastAssignmentEvent({ type: 'assignment_deleted', classId, assignmentSyncId: syncId });
  return false;
}

/**
 * Push a private student answer submission directly to D1 (fast path),
 * or queue for offline sync.
 */
export async function pushSubmissionToCloud(
  submission: AssignmentSubmission,
  assignmentSyncId: string
): Promise<boolean> {
  const syncId = submission.syncId || generateSyncId('sub');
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
  };

  if (getOnlineToken()) {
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
    if (res.offline) {
      await enqueueSyncAction('submit_assignment_answer', payload, submission.schoolId);
    }
  } else {
    await enqueueSyncAction('submit_assignment_answer', payload, submission.schoolId);
  }

  broadcastAssignmentEvent({
    type: 'submission_saved',
    classId: submission.classId,
    assignmentSyncId,
    studentId: submission.studentId,
  });
  return false;
}

/**
 * Push a teacher grade directly to D1 (fast path), or queue for offline sync.
 */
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
}): Promise<boolean> {
  const payload = {
    syncId: params.syncId,
    score: params.score,
    maxScore: params.maxScore,
    feedback: params.feedback,
    gradedBy: params.gradedBy,
    gradedAt: params.gradedAt,
  };

  if (getOnlineToken()) {
    const res = await apiFetch(`/api/assignment-submissions/${encodeURIComponent(params.syncId)}/grade`, {
      method: 'PATCH',
      body: payload,
      timeoutMs: 6000,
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
    if (res.offline) {
      await enqueueSyncAction('grade_assignment_submission', payload, params.schoolId);
    }
  } else {
    await enqueueSyncAction('grade_assignment_submission', payload, params.schoolId);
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

async function mergeSubmissionsFromServer(items: ServerSubmissionPayload[]): Promise<number> {
  let changed = 0;
  for (const item of items) {
    // Resolve local assignment numeric id by syncId
    let assignment = await db.assignments.where('syncId').equals(item.assignmentSyncId).first();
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

    if (!assignment?.id) continue;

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

    // Propagate graded percentage directly into student's marks map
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
  return changed;
}

/**
 * Fast delta sync pull — fetches ONLY assignments & submissions updated since last cursor.
 */
export async function syncAssignmentsDelta(options: {
  schoolId: string;
  classId?: number | null;
  studentId?: number | null;
  forceFull?: boolean;
}): Promise<{ online: boolean; updatedCount: number; syncedAt: string }> {
  const syncedAt = new Date().toISOString();
  if (!getOnlineToken()) {
    return { online: false, updatedCount: 0, syncedAt };
  }

  const scope = `${options.schoolId}_${options.classId || 'all'}_${options.studentId || 'all'}`;
  const asgSince = options.forceFull ? '' : readCursor('asg', scope);
  const subSince = options.forceFull ? '' : readCursor('sub', scope);

  const asgParams = new URLSearchParams();
  if (options.classId) asgParams.set('classId', String(options.classId));
  if (asgSince) asgParams.set('since', asgSince);

  const subParams = new URLSearchParams();
  if (options.classId) subParams.set('classId', String(options.classId));
  if (options.studentId) subParams.set('studentId', String(options.studentId));
  if (subSince) subParams.set('since', subSince);

  const [asgRes, subRes] = await Promise.all([
    apiFetch<{ serverTime: string; assignments: ServerAssignmentPayload[] }>(
      `/api/assignments?${asgParams.toString()}`,
      { timeoutMs: 5000 }
    ),
    apiFetch<{ serverTime: string; submissions: ServerSubmissionPayload[] }>(
      `/api/assignment-submissions?${subParams.toString()}`,
      { timeoutMs: 5000 }
    ),
  ]);

  if (asgRes.offline || subRes.offline) {
    return { online: false, updatedCount: 0, syncedAt };
  }

  let updatedCount = 0;
  if (asgRes.ok && asgRes.data) {
    updatedCount += await mergeAssignmentsFromServer(asgRes.data.assignments || []);
    if (asgRes.data.serverTime) writeCursor('asg', scope, asgRes.data.serverTime);
  }
  if (subRes.ok && subRes.data) {
    updatedCount += await mergeSubmissionsFromServer(subRes.data.submissions || []);
    if (subRes.data.serverTime) writeCursor('sub', scope, subRes.data.serverTime);
  }

  if (updatedCount > 0) {
    broadcastAssignmentEvent({ type: 'delta_pulled', classId: options.classId || undefined });
  }

  return { online: true, updatedCount, syncedAt };
}

/**
 * Subscribe to live assignment sync: instant BroadcastChannel + fast 5s delta polling while visible.
 */
export function startLiveAssignmentSync(options: {
  schoolId: string;
  classId?: number | null;
  studentId?: number | null;
  intervalMs?: number;
  onSync?: (status: { online: boolean; updatedCount: number; syncedAt: string }) => void;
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

  void runPull(false);

  const timer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      void runPull(false);
    }
  }, options.intervalMs ?? 5000);

  const handleFocus = () => void runPull(false);
  const handleOnline = () => void runPull(false);
  const handleVisibility = () => {
    if (document.visibilityState === 'visible') void runPull(false);
  };

  window.addEventListener('focus', handleFocus);
  window.addEventListener('online', handleOnline);
  document.addEventListener('visibilitychange', handleVisibility);

  const unsubEvents = subscribeAssignmentEvents((evt) => {
    if (evt.type !== 'delta_pulled') {
      options.onSync?.({ online: !!getOnlineToken(), updatedCount: 1, syncedAt: evt.at });
    }
  });

  return () => {
    stopped = true;
    clearInterval(timer);
    window.removeEventListener('focus', handleFocus);
    window.removeEventListener('online', handleOnline);
    document.removeEventListener('visibilitychange', handleVisibility);
    unsubEvents();
  };
}
