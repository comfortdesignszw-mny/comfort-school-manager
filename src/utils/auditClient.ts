import { db, getCurrentSession } from '../db';
import { apiFetch, canCallCloudApi } from '../services/apiClient';

export type ClientAuditAction =
  | 'HEALTH_NOTE_VIEWED'
  | 'HEALTH_NOTE_UPDATED'
  | 'ATTENDANCE_CORRECTED'
  | 'STUDENT_STATUS_CHANGED'
  | 'STUDENT_DOCUMENT_ADDED'
  | 'STUDENT_BULK_IMPORTED'
  | 'TEACHER_ASSIGNED_TO_CLASS';

/**
 * Records a sensitive action locally in IndexedDB (works offline) and forwards it
 * to the server audit_logs table when online. Never throws to avoid blocking UX.
 */
export async function recordClientAuditEvent(params: {
  schoolId?: string;
  action: ClientAuditAction;
  entityType?: string;
  entityId?: string;
  details: string;
}): Promise<void> {
  const session = getCurrentSession();
  const schoolId = params.schoolId || session?.schoolId || 'comfort-academy';
  const actorId = session?.userId || 'local-user';
  const actorName = session?.fullName || 'School Staff';
  const safeDetails = String(params.details || '').slice(0, 600);
  const timestamp = new Date().toISOString();

  try {
    await db.auditLogs.add({
      timestamp,
      actorId,
      actorName,
      schoolId,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      details: safeDetails,
    });
  } catch (err) {
    console.warn('Local audit write skipped:', err);
  }

  if (canCallCloudApi()) {
    try {
      await apiFetch('/api/audit-logs/event', {
        method: 'POST',
        body: {
          action: params.action,
          entityType: params.entityType,
          entityId: params.entityId,
          details: safeDetails,
        },
        timeoutMs: 8000,
      });
    } catch {
      // Offline / no-server: local audit record is already preserved.
    }
  }
}
