import React, { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  Users,
  FileText,
  HeartPulse,
  ClipboardList,
  Upload,
  Trash2,
  Download,
  Lock,
  Eye,
  EyeOff,
  Plus,
  Link2,
  Unlink,
  CheckCircle2,
  Clock,
  AlertCircle,
} from 'lucide-react';
import { db, getCurrentSession } from '../db';
import type {
  EnrolmentHistoryEntry,
  EnrolmentStatus,
  HealthImmunisationEntry,
  Student,
  StudentDocumentRef,
} from '../types';
import { queueOrUploadFile, resolveAttachmentDownloadUrl } from '../services/r2FileService';
import { enqueueSyncAction, syncPendingQueue } from '../services/syncService';
import { D1_MAX_FILE_BYTES } from '../utils/imageCompression';
import { recordClientAuditEvent } from '../utils/auditClient';

const PRIMARY_PIPELINE: EnrolmentStatus[] = ['Enquiry', 'Applied', 'Verified', 'Enrolled'];
const ALL_STATUSES: EnrolmentStatus[] = [
  'Enquiry',
  'Applied',
  'Verified',
  'Enrolled',
  'Suspended',
  'Graduated',
  'Withdrawn',
];

export const ENROLMENT_STATUS_STYLES: Record<EnrolmentStatus, string> = {
  Enquiry: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  Applied: 'bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300',
  Verified: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-300',
  Enrolled: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300',
  Suspended: 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300',
  Graduated: 'bg-purple-100 text-purple-800 dark:bg-purple-500/20 dark:text-purple-300',
  Withdrawn: 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300',
};

type SisTab = 'status' | 'family' | 'documents' | 'health';

function makeId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function StudentSisPanels({
  student,
  activeSchoolId,
  canManage,
  onStudentUpdated,
  onOpenSibling,
}: {
  student: Student;
  activeSchoolId: string;
  canManage: boolean;
  onStudentUpdated: (updated: Student) => void;
  onOpenSibling?: (sibling: Student) => void;
}) {
  const session = getCurrentSession();
  const canViewHealth =
    !!session?.role && ['PlatformOwner', 'TenantAdmin', 'HeadTeacher'].includes(session.role);
  const actorName = session?.fullName || 'School Administrator';

  const [tab, setTab] = useState<SisTab>('status');
  const [statusError, setStatusError] = useState('');
  const [statusSuccess, setStatusSuccess] = useState('');

  // Enrolment Status state
  const currentStatus: EnrolmentStatus = student.enrolmentStatus || 'Enrolled';
  const [nextStatus, setNextStatus] = useState<EnrolmentStatus>(currentStatus);
  const [statusNote, setStatusNote] = useState('');
  const [savingStatus, setSavingStatus] = useState(false);

  // Siblings / Family state
  const [siblingSearch, setSiblingSearch] = useState('');
  const [linkingSibling, setLinkingSibling] = useState(false);

  // Documents state
  const [docLabel, setDocLabel] = useState('Birth Certificate');
  const [uploadingDoc, setUploadingDoc] = useState(false);
  const [docError, setDocError] = useState('');

  // Restricted Health & Immunisations state (locked behind explicit audited reveal)
  const [healthUnlocked, setHealthUnlocked] = useState(false);

  useEffect(() => {
    setHealthUnlocked(false);
    setNextStatus(student.enrolmentStatus || 'Enrolled');
    setStatusNote('');
    setDocError('');
    setStatusError('');
  }, [student.id, student.enrolmentStatus]);
  const [healthType, setHealthType] = useState<HealthImmunisationEntry['type']>('allergy');
  const [healthTitle, setHealthTitle] = useState('');
  const [healthDetails, setHealthDetails] = useState('');
  const [healthDate, setHealthDate] = useState('');
  const [savingHealth, setSavingHealth] = useState(false);

  const allSchoolStudents =
    useLiveQuery(async () => {
      const target = activeSchoolId.toLowerCase();
      const rows = await db.students.toArray();
      return rows.filter((s) => !s.schoolId || s.schoolId.toLowerCase() === target);
    }, [activeSchoolId]) || [];

  const classes =
    useLiveQuery(async () => {
      const target = activeSchoolId.toLowerCase();
      const rows = await db.classes.toArray();
      return rows.filter((c) => !c.schoolId || c.schoolId.toLowerCase() === target);
    }, [activeSchoolId]) || [];

  const classMap = useMemo(() => {
    const map = new Map<number, string>();
    classes.forEach((c) => {
      if (c.id !== undefined) map.set(c.id, c.name);
    });
    return map;
  }, [classes]);

  const linkedSiblings = useMemo(() => {
    if (!student.familyId) return [];
    return allSchoolStudents.filter(
      (s) => s.id !== student.id && s.familyId && s.familyId === student.familyId
    );
  }, [allSchoolStudents, student.familyId, student.id]);

  const siblingCandidates = useMemo(() => {
    const q = siblingSearch.trim().toLowerCase();
    return allSchoolStudents
      .filter(
        (s) =>
          s.id !== student.id &&
          (!student.familyId || s.familyId !== student.familyId) &&
          (!q ||
            s.fullName.toLowerCase().includes(q) ||
            (s.nationalId || '').toLowerCase().includes(q))
      )
      .slice(0, 6);
  }, [allSchoolStudents, student.id, student.familyId, siblingSearch]);

  const persistStudentPatch = async (patch: Partial<Student>, baseStudent: Student = student) => {
    if (!baseStudent.id) throw new Error('Student record is missing an ID.');
    const nowIso = new Date().toISOString();
    const baseVersion = baseStudent.version ?? 1;
    const updated: Student = {
      ...baseStudent,
      ...patch,
      updatedAt: nowIso,
      syncStatus: 'Pending',
      version: baseVersion,
    };
    await db.students.put(updated);
    await enqueueSyncAction('record_mutation', updated as unknown as Record<string, unknown>, activeSchoolId, {
      entity: 'students',
      recordId: String(baseStudent.id),
      operation: 'upsert',
      baseVersion,
      dependencyOrder: 20,
    });
    void syncPendingQueue();
    if (baseStudent.id === student.id) {
      onStudentUpdated(updated);
    }
    return updated;
  };

  const handleStatusChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage || !student.id) return;
    setStatusError('');
    setStatusSuccess('');
    setSavingStatus(true);
    try {
      const nowIso = new Date().toISOString();
      const entry: EnrolmentHistoryEntry = {
        status: nextStatus,
        changedAt: nowIso,
        changedBy: actorName,
        note: statusNote.trim() || undefined,
      };
      const existingHistory = Array.isArray(student.enrolmentHistory) ? student.enrolmentHistory : [];
      await persistStudentPatch({
        enrolmentStatus: nextStatus,
        enrolmentHistory: [entry, ...existingHistory],
      });
      await recordClientAuditEvent({
        schoolId: activeSchoolId,
        action: 'STUDENT_STATUS_CHANGED',
        entityType: 'students',
        entityId: String(student.id),
        details: `Changed enrolment status for "${student.fullName}" from ${currentStatus} to ${nextStatus}.${
          statusNote.trim() ? ` Note: ${statusNote.trim()}` : ''
        }`,
      });
      setStatusNote('');
      setStatusSuccess(`Status updated to ${nextStatus}.`);
      setTimeout(() => setStatusSuccess(''), 3000);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Failed to update enrolment status.');
    } finally {
      setSavingStatus(false);
    }
  };

  const handleLinkSibling = async (other: Student) => {
    if (!canManage || !student.id || !other.id) return;
    setLinkingSibling(true);
    setStatusError('');
    try {
      const sharedFamilyId = student.familyId || other.familyId || `FAM-${makeId('H')}`;
      if (!student.familyId || student.familyId !== sharedFamilyId) {
        await persistStudentPatch({ familyId: sharedFamilyId }, student);
      }
      if (other.familyId !== sharedFamilyId) {
        await persistStudentPatch({ familyId: sharedFamilyId }, other);
      }
      setSiblingSearch('');
      setStatusSuccess(`Linked ${other.fullName} to this family household.`);
      setTimeout(() => setStatusSuccess(''), 3000);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Could not link sibling.');
    } finally {
      setLinkingSibling(false);
    }
  };

  const handleUnlinkSibling = async (other: Student) => {
    if (!canManage || !other.id) return;
    setLinkingSibling(true);
    setStatusError('');
    try {
      await persistStudentPatch({ familyId: undefined }, other);
      setStatusSuccess(`Unlinked ${other.fullName} from this household.`);
      setTimeout(() => setStatusSuccess(''), 3000);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Could not unlink sibling.');
    } finally {
      setLinkingSibling(false);
    }
  };

  const handleUploadDocument = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !student.id || !canManage) return;
    setDocError('');
    if (!file.type.startsWith('image/') && file.size > D1_MAX_FILE_BYTES) {
      setDocError(
        `"${file.name}" (${formatBytes(file.size)}) exceeds the 750 KB D1 limit. Please choose a smaller PDF or image.`
      );
      return;
    }
    setUploadingDoc(true);
    try {
      const ref = await queueOrUploadFile({
        file,
        entityType: 'student_document',
        entityId: String(student.id),
        schoolId: activeSchoolId,
      });
      const newDoc: StudentDocumentRef = {
        id: makeId('doc'),
        label: docLabel.trim() || file.name,
        fileName: ref.fileName,
        mimeType: ref.mimeType,
        sizeBytes: ref.sizeBytes,
        uploadedAt: new Date().toISOString(),
        uploadedBy: actorName,
        r2Key: ref.r2Key,
        url: ref.url,
        fileAssetId: ref.fileAssetId,
        pendingFileId: ref.pendingFileId,
        pendingUpload: ref.pendingUpload,
      };
      const existing = Array.isArray(student.documents) ? student.documents : [];
      await persistStudentPatch({ documents: [newDoc, ...existing] });
      await recordClientAuditEvent({
        schoolId: activeSchoolId,
        action: 'STUDENT_DOCUMENT_ADDED',
        entityType: 'students',
        entityId: String(student.id),
        details: `Attached document "${newDoc.label}" (${formatBytes(newDoc.sizeBytes)}) to "${student.fullName}".`,
      });
      setStatusSuccess(
        ref.pendingUpload
          ? 'Document saved locally and queued to upload when back online.'
          : 'Document saved to D1 storage.'
      );
      setTimeout(() => setStatusSuccess(''), 3500);
    } catch (err) {
      setDocError(err instanceof Error ? err.message : 'Failed to upload document.');
    } finally {
      setUploadingDoc(false);
    }
  };

  const handleRemoveDocument = async (docId: string) => {
    if (!canManage || !student.id) return;
    const existing = Array.isArray(student.documents) ? student.documents : [];
    const target = existing.find((d) => d.id === docId);
    await persistStudentPatch({ documents: existing.filter((d) => d.id !== docId) });
    if (target) {
      await recordClientAuditEvent({
        schoolId: activeSchoolId,
        action: 'STUDENT_DOCUMENT_ADDED',
        entityType: 'students',
        entityId: String(student.id),
        details: `Removed document reference "${target.label}" from "${student.fullName}".`,
      });
    }
  };

  const handleRevealHealth = async () => {
    if (!canViewHealth || !student.id) return;
    setHealthUnlocked(true);
    await recordClientAuditEvent({
      schoolId: activeSchoolId,
      action: 'HEALTH_NOTE_VIEWED',
      entityType: 'students',
      entityId: String(student.id),
      details: `Opened restricted health & immunisation notes for "${student.fullName}".`,
    });
  };

  const handleAddHealthNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canViewHealth || !student.id || !healthTitle.trim()) return;
    setSavingHealth(true);
    setStatusError('');
    try {
      const entry: HealthImmunisationEntry = {
        id: makeId('hlth'),
        type: healthType,
        title: healthTitle.trim(),
        details: healthDetails.trim(),
        date: healthDate || undefined,
        recordedAt: new Date().toISOString(),
        recordedBy: actorName,
      };
      const existing = Array.isArray(student.healthNotes) ? student.healthNotes : [];
      await persistStudentPatch({ healthNotes: [entry, ...existing] });
      await recordClientAuditEvent({
        schoolId: activeSchoolId,
        action: 'HEALTH_NOTE_UPDATED',
        entityType: 'students',
        entityId: String(student.id),
        details: `Added ${healthType} note "${entry.title}" for "${student.fullName}".`,
      });
      setHealthTitle('');
      setHealthDetails('');
      setHealthDate('');
      setStatusSuccess('Restricted health entry saved and audited.');
      setTimeout(() => setStatusSuccess(''), 3000);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Could not save health note.');
    } finally {
      setSavingHealth(false);
    }
  };

  const handleDeleteHealthNote = async (entryId: string) => {
    if (!canViewHealth || !student.id) return;
    const existing = Array.isArray(student.healthNotes) ? student.healthNotes : [];
    const target = existing.find((n) => n.id === entryId);
    await persistStudentPatch({ healthNotes: existing.filter((n) => n.id !== entryId) });
    if (target) {
      await recordClientAuditEvent({
        schoolId: activeSchoolId,
        action: 'HEALTH_NOTE_UPDATED',
        entityType: 'students',
        entityId: String(student.id),
        details: `Removed ${target.type} note "${target.title}" from "${student.fullName}".`,
      });
    }
  };

  const pipelineIndex = PRIMARY_PIPELINE.indexOf(currentStatus);
  const documents = Array.isArray(student.documents) ? student.documents : [];
  const healthNotes = Array.isArray(student.healthNotes) ? student.healthNotes : [];
  const history = Array.isArray(student.enrolmentHistory) ? student.enrolmentHistory : [];

  return (
    <section className="pt-5 border-t border-slate-200 dark:border-slate-800 space-y-4">
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-2.5">
        <button
          type="button"
          onClick={() => setTab('status')}
          className={`glow-interactive px-3.5 py-2 rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 cursor-pointer border ${
            tab === 'status'
              ? 'bg-primary text-white border-primary'
              : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700'
          }`}
        >
          <ClipboardList className="w-3.5 h-3.5" />
          Enrolment ({currentStatus})
        </button>
        <button
          type="button"
          onClick={() => setTab('family')}
          className={`glow-interactive px-3.5 py-2 rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 cursor-pointer border ${
            tab === 'family'
              ? 'bg-primary text-white border-primary'
              : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700'
          }`}
        >
          <Users className="w-3.5 h-3.5" />
          Family / Siblings ({linkedSiblings.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('documents')}
          className={`glow-interactive px-3.5 py-2 rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 cursor-pointer border ${
            tab === 'documents'
              ? 'bg-primary text-white border-primary'
              : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700'
          }`}
        >
          <FileText className="w-3.5 h-3.5" />
          Documents ({documents.length})
        </button>
        {canViewHealth && (
          <button
            type="button"
            onClick={() => setTab('health')}
            className={`glow-interactive px-3.5 py-2 rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 cursor-pointer border ${
              tab === 'health'
                ? 'bg-rose-600 text-white border-rose-600'
                : 'bg-rose-50 dark:bg-rose-950/20 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
            }`}
          >
            <HeartPulse className="w-3.5 h-3.5" />
            Health (Restricted)
          </button>
        )}
      </div>

      {statusError && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-300 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{statusError}</span>
        </div>
      )}
      {statusSuccess && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs font-bold text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{statusSuccess}</span>
        </div>
      )}

      {/* Enrolment Status Pipeline & History */}
      {tab === 'status' && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {PRIMARY_PIPELINE.map((stage, idx) => {
              const reached = pipelineIndex >= idx || currentStatus === stage;
              return (
                <div
                  key={stage}
                  className={`p-2.5 rounded-xl border text-center text-xs font-extrabold ${
                    reached
                      ? 'bg-emerald-50 dark:bg-emerald-950/25 border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                      : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-400'
                  }`}
                >
                  {idx + 1}. {stage}
                </div>
              );
            })}
          </div>

          <div className="flex items-center gap-2 text-xs font-bold text-slate-600 dark:text-slate-300">
            <span>Current Status:</span>
            <span className={`px-2.5 py-0.5 rounded-full font-extrabold ${ENROLMENT_STATUS_STYLES[currentStatus]}`}>
              {currentStatus}
            </span>
          </div>

          {canManage && (
            <form onSubmit={handleStatusChange} className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end bg-slate-50 dark:bg-slate-950/40 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800">
              <div className="sm:col-span-4">
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Update Status</label>
                <select
                  value={nextStatus}
                  onChange={(e) => setNextStatus(e.target.value as EnrolmentStatus)}
                  className="input-field py-2 text-sm"
                >
                  {ALL_STATUSES.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </div>
              <div className="sm:col-span-5">
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Reason / Note</label>
                <input
                  type="text"
                  value={statusNote}
                  onChange={(e) => setStatusNote(e.target.value)}
                  placeholder="e.g. Birth cert verified"
                  className="input-field py-2 text-sm"
                />
              </div>
              <div className="sm:col-span-3">
                <button
                  type="submit"
                  disabled={savingStatus || nextStatus === currentStatus}
                  className="glow-interactive w-full py-2.5 px-3 rounded-xl bg-primary text-white text-xs font-extrabold disabled:opacity-50 cursor-pointer"
                >
                  {savingStatus ? 'Saving...' : 'Save Step'}
                </button>
              </div>
            </form>
          )}

          <div className="space-y-2">
            <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-500">Status History</h4>
            {history.length === 0 ? (
              <p className="text-xs text-slate-400 italic">No status transitions logged yet. Active default status is {currentStatus}.</p>
            ) : (
              <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                {history.map((h, i) => (
                  <div key={`${h.changedAt}-${i}`} className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3 text-xs">
                    <div>
                      <span className={`inline-flex px-2 py-0.5 rounded-full font-extrabold mr-2 ${ENROLMENT_STATUS_STYLES[h.status]}`}>
                        {h.status}
                      </span>
                      <span className="font-semibold text-slate-700 dark:text-slate-200">{h.changedBy}</span>
                      {h.note && <p className="text-slate-500 dark:text-slate-400 mt-1">{h.note}</p>}
                    </div>
                    <span className="text-[11px] font-mono text-slate-400 shrink-0">
                      {new Date(h.changedAt).toLocaleDateString()}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Family & Sibling Links */}
      {tab === 'family' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-bold text-slate-600 dark:text-slate-300">
              Household ID:{' '}
              <span className="font-mono text-slate-900 dark:text-white">
                {student.familyId || 'Not grouped yet'}
              </span>
            </span>
          </div>

          {linkedSiblings.length === 0 ? (
            <p className="text-xs text-slate-500 italic bg-slate-50 dark:bg-slate-900 p-3 rounded-xl border border-slate-200 dark:border-slate-800">
              No siblings linked to this learner yet.
            </p>
          ) : (
            <div className="space-y-2">
              {linkedSiblings.map((sib) => (
                <div key={sib.id} className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                  <div>
                    <button
                      type="button"
                      onClick={() => onOpenSibling?.(sib)}
                      className="text-sm font-extrabold text-primary dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      {sib.fullName}
                    </button>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                      {sib.nationalId} • {sib.schoolData?.classId ? classMap.get(sib.schoolData.classId) || `Class #${sib.schoolData.classId}` : 'Unassigned'}
                    </p>
                  </div>
                  {canManage && (
                    <button
                      type="button"
                      disabled={linkingSibling}
                      onClick={() => void handleUnlinkSibling(sib)}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 hover:border-rose-400 hover:text-rose-600 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Unlink className="w-3.5 h-3.5" /> Unlink
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {canManage && (
            <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300">
                Link a Sibling (same household)
              </label>
              <input
                type="text"
                value={siblingSearch}
                onChange={(e) => setSiblingSearch(e.target.value)}
                placeholder="Search learner name or ID..."
                className="input-field py-2 text-sm"
              />
              {siblingSearch.trim().length > 0 && (
                <div className="space-y-1.5">
                  {siblingCandidates.length === 0 ? (
                    <p className="text-xs text-slate-400 italic">No matching learners found.</p>
                  ) : (
                    siblingCandidates.map((cand) => (
                      <div key={cand.id} className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 text-xs">
                        <div>
                          <div className="font-bold text-slate-900 dark:text-white">{cand.fullName}</div>
                          <div className="font-mono text-slate-400">{cand.nationalId}</div>
                        </div>
                        <button
                          type="button"
                          disabled={linkingSibling}
                          onClick={() => void handleLinkSibling(cand)}
                          className="glow-interactive px-3 py-1.5 rounded-lg bg-primary text-white font-bold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Link2 className="w-3.5 h-3.5" /> Link Sibling
                        </button>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Documents (D1 base64 <= 750 KB) */}
      {tab === 'documents' && (
        <div className="space-y-4">
          {canManage && (
            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row items-stretch sm:items-end gap-3">
              <div className="flex-1">
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Document Label</label>
                <input
                  type="text"
                  value={docLabel}
                  onChange={(e) => setDocLabel(e.target.value)}
                  placeholder="Birth Certificate, Transfer Letter..."
                  className="input-field py-2 text-sm"
                />
              </div>
              <label className="glow-interactive inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-white text-xs font-extrabold cursor-pointer shrink-0">
                <Upload className="w-4 h-4" />
                {uploadingDoc ? 'Uploading...' : 'Attach File (≤ 750 KB)'}
                <input
                  type="file"
                  accept="application/pdf,image/*,.doc,.docx"
                  onChange={handleUploadDocument}
                  disabled={uploadingDoc}
                  className="hidden"
                />
              </label>
            </div>
          )}

          {docError && (
            <p className="text-xs font-bold text-rose-600 dark:text-rose-400">{docError}</p>
          )}

          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Learner documents are stored in D1 (capped at 750 KB; images are auto-compressed) and access is restricted to authorized school staff.
          </p>

          {documents.length === 0 ? (
            <p className="text-xs text-slate-400 italic">No documents uploaded for this learner yet.</p>
          ) : (
            <div className="space-y-2">
              {documents.map((doc) => {
                const downloadUrl = resolveAttachmentDownloadUrl(doc);
                const isSafeHref =
                  downloadUrl.startsWith('/') ||
                  downloadUrl.startsWith('https://') ||
                  downloadUrl.startsWith('http://');
                return (
                  <div key={doc.id} className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <div className="font-extrabold text-slate-900 dark:text-white truncate">{doc.label}</div>
                      <div className="text-slate-500 dark:text-slate-400 flex items-center gap-2 flex-wrap">
                        <span className="truncate">{doc.fileName}</span>
                        <span>• {formatBytes(doc.sizeBytes)}</span>
                        <span className={doc.pendingUpload ? 'text-amber-600 font-bold' : 'text-emerald-600 font-bold'}>
                          {doc.pendingUpload ? '• Pending Upload' : '• Saved'}
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {isSafeHref && (
                        <a
                          href={downloadUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-primary/10 hover:text-primary"
                          title="Open document"
                        >
                          <Download className="w-4 h-4" />
                        </a>
                      )}
                      {canManage && (
                        <button
                          type="button"
                          onClick={() => void handleRemoveDocument(doc.id)}
                          className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/30 text-rose-600 hover:bg-rose-100 cursor-pointer"
                          title="Remove document"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Restricted & Audited Health and Immunisation Notes */}
      {tab === 'health' && canViewHealth && (
        <div className="space-y-4">
          {!healthUnlocked ? (
            <div className="p-5 rounded-xl bg-rose-50 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-800 text-center space-y-3">
              <Lock className="w-8 h-8 mx-auto text-rose-600" />
              <div>
                <h4 className="text-sm font-black text-rose-900 dark:text-rose-200">
                  Restricted Medical &amp; Immunisation Records
                </h4>
                <p className="text-xs text-rose-800/80 dark:text-rose-300/80 mt-1">
                  Opening these notes logs an audit entry under your account ({actorName}). Only Admins and Head Teachers can view or update them.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleRevealHealth()}
                className="glow-interactive inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-rose-600 text-white text-xs font-extrabold cursor-pointer"
              >
                <Eye className="w-4 h-4" /> Reveal Health Records (Audited)
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-bold text-rose-700 dark:text-rose-300 inline-flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" /> Access audited for {actorName}
                </span>
                <button
                  type="button"
                  onClick={() => setHealthUnlocked(false)}
                  className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900 dark:hover:text-white font-bold cursor-pointer"
                >
                  <EyeOff className="w-3.5 h-3.5" /> Hide Again
                </button>
              </div>

              <form onSubmit={handleAddHealthNote} className="p-3.5 rounded-xl bg-rose-50/50 dark:bg-rose-950/15 border border-rose-200 dark:border-rose-800/60 space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <select
                    value={healthType}
                    onChange={(e) => setHealthType(e.target.value as HealthImmunisationEntry['type'])}
                    className="input-field py-2 text-sm"
                  >
                    <option value="allergy">Allergy</option>
                    <option value="immunisation">Immunisation</option>
                    <option value="condition">Medical Condition</option>
                    <option value="medication">Medication</option>
                    <option value="note">Clinic Note</option>
                  </select>
                  <input
                    type="text"
                    required
                    value={healthTitle}
                    onChange={(e) => setHealthTitle(e.target.value)}
                    placeholder="Title (e.g. Peanut allergy, Polio booster)"
                    className="input-field py-2 text-sm"
                  />
                  <input
                    type="date"
                    value={healthDate}
                    onChange={(e) => setHealthDate(e.target.value)}
                    className="input-field py-2 text-sm"
                  />
                </div>
                <textarea
                  value={healthDetails}
                  onChange={(e) => setHealthDetails(e.target.value)}
                  rows={2}
                  placeholder="Action plan, dosage, clinic reference, or emergency guidance..."
                  className="input-field py-2 text-sm"
                />
                <button
                  type="submit"
                  disabled={savingHealth || !healthTitle.trim()}
                  className="glow-interactive inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-rose-600 text-white text-xs font-extrabold disabled:opacity-50 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  {savingHealth ? 'Saving...' : 'Add Audited Health Note'}
                </button>
              </form>

              {healthNotes.length === 0 ? (
                <p className="text-xs text-slate-400 italic">No health or immunisation entries recorded yet.</p>
              ) : (
                <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                  {healthNotes.map((note) => (
                    <div key={note.id} className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-rose-200/70 dark:border-rose-900/50 flex items-start justify-between gap-3 text-xs">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300 font-extrabold uppercase text-[10px]">
                            {note.type}
                          </span>
                          <span className="font-extrabold text-slate-900 dark:text-white">{note.title}</span>
                          {note.date && <span className="font-mono text-slate-400">{note.date}</span>}
                        </div>
                        {note.details && <p className="text-slate-600 dark:text-slate-300">{note.details}</p>}
                        <p className="text-[11px] text-slate-400">
                          Recorded by {note.recordedBy} • {new Date(note.recordedAt).toLocaleDateString()}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDeleteHealthNote(note.id)}
                        className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 cursor-pointer shrink-0"
                        title="Remove entry"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
