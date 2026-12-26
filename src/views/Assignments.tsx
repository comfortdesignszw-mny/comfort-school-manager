import React, { useState, useMemo, useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  FileText,
  Upload,
  Download,
  Plus,
  X,
  CheckCircle2,
  Award,
  Users,
  Lock,
  Trash2,
  Clock,
  DollarSign,
  Paperclip,
  MessageSquare,
  RefreshCw,
  Eye,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { db, getCurrentSession } from '../db';
import { useCloudSettings } from '../hooks/useCloudSettings';
import type { Assignment, AssignmentAttachment, AssignmentSubmission } from '../types';
import {
  validateAttachmentFile,
  readFileAsAttachment,
  downloadAttachment,
  calculateLetterGrade,
  computeClassRankings,
  detectClassGradingMode,
  formatOrdinal,
  computeStudentFeeStatus,
  formatFileSize,
} from '../utils/grading';
import {
  generateSyncId,
  pushAssignmentToCloud,
  pushDeleteAssignmentToCloud,
  pushGradeToCloud,
  startLiveAssignmentSync,
  syncAssignmentsDelta,
} from '../services/assignmentSyncService';
import { getR2FileUrl, queueOrUploadFile } from '../services/r2FileService';
import { getSyncStatus } from '../services/syncService';
import { updateClassOnlineFirst } from '../services/classService';

export default function Assignments() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const settings = useCloudSettings(activeSchoolId);
  const role = session?.role;
  const isTeacher = role === 'Teacher';
  const isAdmin = !!role && ['TenantAdmin', 'HeadTeacher', 'PlatformOwner'].includes(role);

  const classes = useLiveQuery(
    async () => {
      const all = await db.classes.toArray();
      return all.filter((c) => !c.schoolId || c.schoolId === activeSchoolId);
    },
    [activeSchoolId]
  ) || [];

  const currentUserRecord = useLiveQuery(
    async () => (session?.userId ? db.users.get(session.userId) : undefined),
    [session?.userId]
  );

  const normalizeTeacherName = (name?: string) =>
    (name || '')
      .trim()
      .toLowerCase()
      .replace(/^(mr|mrs|ms|miss|dr|prof|madam|sir)\.?\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim();

  // Compute homeroom classes, subject-only classes, and exact subject permissions for this user
  const { writableClassIds, homeroomClassIds, teacherSubjectsByClass } = useMemo(() => {
    const writable = new Set<number>();
    const homeroom = new Set<number>();
    const subjectsMap = new Map<number, Set<string>>();

    if (isAdmin) {
      classes.forEach((c) => {
        if (!c.id) return;
        writable.add(c.id);
        homeroom.add(c.id);
      });
      return { writableClassIds: writable, homeroomClassIds: homeroom, teacherSubjectsByClass: subjectsMap };
    }

    const myId = (session?.userId || '').trim();
    const myUsername = (session?.username || '').trim().toLowerCase();
    const myExactName = (session?.fullName || '').trim().toLowerCase();
    const myNormName = normalizeTeacherName(session?.fullName);

    const matchesTeacher = (candidateName?: string, candidateId?: string, candidateUsername?: string) => {
      if (myId && candidateId && candidateId === myId) return true;
      if (myUsername && candidateUsername && candidateUsername.trim().toLowerCase() === myUsername) return true;
      const cExact = (candidateName || '').trim().toLowerCase();
      if (myExactName && cExact && cExact === myExactName) return true;
      const cNorm = normalizeTeacherName(candidateName);
      if (myNormName && cNorm && cNorm === myNormName) return true;
      return false;
    };

    classes.forEach((c) => {
      if (!c.id) return;
      if (matchesTeacher(c.assignedTeacherName)) {
        writable.add(c.id);
        homeroom.add(c.id);
      }
      (c.subjectTeachers || []).forEach((st) => {
        if (matchesTeacher(st.teacherName, st.teacherId, st.teacherUsername)) {
          writable.add(c.id!);
          const set = subjectsMap.get(c.id!) || new Set<string>();
          if (st.subject?.trim()) set.add(st.subject.trim().toLowerCase());
          subjectsMap.set(c.id!, set);
        }
      });
      (c.courses || []).forEach((co) => {
        if (matchesTeacher(co.lecturer)) {
          writable.add(c.id!);
          const set = subjectsMap.get(c.id!) || new Set<string>();
          if (co.code?.trim()) set.add(co.code.trim().toLowerCase());
          if (co.title?.trim()) set.add(co.title.trim().toLowerCase());
          subjectsMap.set(c.id!, set);
        }
      });
    });

    // Fallback for explicit assignedClassIds if no explicit subject/homeroom matched yet
    if (currentUserRecord?.assignedClassIds) {
      currentUserRecord.assignedClassIds.forEach((id) => {
        if (!writable.has(id)) {
          writable.add(id);
          homeroom.add(id);
        }
      });
    }

    return { writableClassIds: writable, homeroomClassIds: homeroom, teacherSubjectsByClass: subjectsMap };
  }, [isAdmin, classes, currentUserRecord?.assignedClassIds, session?.userId, session?.username, session?.fullName]);

  const [selectedClassId, setSelectedClassId] = useState<number | null>(null);
  const firstWritableClass = useMemo(
    () => classes.find((c) => c.id && writableClassIds.has(c.id)),
    [classes, writableClassIds]
  );
  const activeClassId =
    selectedClassId ?? (isTeacher ? firstWritableClass?.id : undefined) ?? classes[0]?.id ?? null;
  const activeClass = classes.find((c) => c.id === activeClassId);
  const canWriteActiveClass = Boolean(activeClassId && writableClassIds.has(activeClassId));
  const isHomeroomOrAdmin = Boolean(isAdmin || (activeClassId && homeroomClassIds.has(activeClassId)));
  const myActiveSubjectSet = useMemo(
    () => (activeClassId ? teacherSubjectsByClass.get(activeClassId) : undefined),
    [activeClassId, teacherSubjectsByClass]
  );
  // Strict privacy: only the assigned teacher (for their subject or homeroom) or school administrators can view private student answers & marks
  const canViewPrivateSubmissions = isAdmin || canWriteActiveClass;

  const canManageAssignment = (asg?: Assignment | null) => {
    if (!asg) return false;
    if (isHomeroomOrAdmin) return true;
    if (!canWriteActiveClass || !myActiveSubjectSet) return false;
    return myActiveSubjectSet.has((asg.subject || '').trim().toLowerCase());
  };

  const availableSubjectsForActiveClass = useMemo(() => {
    const classSubjs = (activeClass?.subjectTeachers || []).map((st) => st.subject).filter(Boolean);
    const courseSubjs = (activeClass?.courses || []).map((c) => c.code).filter(Boolean);
    const allClassSubjs = Array.from(new Set([...classSubjs, ...courseSubjs]));
    if (isHomeroomOrAdmin) {
      return allClassSubjs.length > 0
        ? allClassSubjs
        : ['Mathematics', 'English Language', 'English Literature', 'Geography', 'Shona', 'Ndebele', 'Biology', 'Business Studies', 'Combined Science', 'History'];
    }
    if (myActiveSubjectSet && myActiveSubjectSet.size > 0) {
      return allClassSubjs.filter((s) => myActiveSubjectSet.has(s.trim().toLowerCase()));
    }
    return allClassSubjs;
  }, [activeClass, isHomeroomOrAdmin, myActiveSubjectSet]);

  const students = useLiveQuery(
    async () => {
      if (!activeClassId) return [];
      const targetCid = Number(activeClassId);
      const all = await db.students.toArray();
      return all.filter((s) => s.schoolData?.classId != null && Number(s.schoolData.classId) === targetCid);
    },
    [activeClassId]
  ) || [];

  const rawAssignments = useLiveQuery(
    async () => {
      if (!activeClassId) return [];
      const targetCid = Number(activeClassId);
      const all = await db.assignments.toArray();
      return all
        .filter((a) => a.classId != null && Number(a.classId) === targetCid)
        .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    },
    [activeClassId]
  ) || [];

  const assignments = useMemo(() => {
    if (isHomeroomOrAdmin || !canWriteActiveClass || !myActiveSubjectSet || myActiveSubjectSet.size === 0) {
      return rawAssignments;
    }
    // Subject-only teacher sees their own subject assignments first; hide others' private subject workflows
    return rawAssignments.filter((a) => myActiveSubjectSet.has((a.subject || '').trim().toLowerCase()));
  }, [rawAssignments, isHomeroomOrAdmin, canWriteActiveClass, myActiveSubjectSet]);

  const rawSubmissions = useLiveQuery(
    async () => {
      if (!activeClassId) return [];
      const targetCid = Number(activeClassId);
      const all = await db.assignmentSubmissions.toArray();
      return all.filter((s) => s.classId != null && Number(s.classId) === targetCid);
    },
    [activeClassId]
  ) || [];

  const submissions = useMemo(() => {
    if (isHomeroomOrAdmin) return rawSubmissions;
    if (!canWriteActiveClass || !myActiveSubjectSet || myActiveSubjectSet.size === 0) return [];
    const allowedAssignmentIds = new Set(assignments.map((a) => a.id).filter(Boolean));
    const allowedSyncIds = new Set(assignments.map((a) => a.syncId).filter(Boolean));
    return rawSubmissions.filter(
      (s) =>
        (s.assignmentId !== undefined && allowedAssignmentIds.has(s.assignmentId)) ||
        (!!s.assignmentSyncId && allowedSyncIds.has(s.assignmentSyncId))
    );
  }, [rawSubmissions, isHomeroomOrAdmin, canWriteActiveClass, myActiveSubjectSet, assignments]);

  const allFees = useLiveQuery(
    async () => {
      const rows = await db.fees.toArray();
      return rows.filter((f) => !f.schoolId || f.schoolId === activeSchoolId);
    },
    [activeSchoolId]
  ) || [];

  const [activeTab, setActiveTab] = useState<'assignments' | 'stats'>('assignments');
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [selectedAssignmentId, setSelectedAssignmentId] = useState<number | null>(null);
  const [gradingSubmission, setGradingSubmission] = useState<AssignmentSubmission | null>(null);
  const [gradeScore, setGradeScore] = useState('');
  const [gradeFeedback, setGradeFeedback] = useState('');
  const [classNote, setClassNote] = useState('');
  const [noteSaved, setNoteSaved] = useState(false);
  const [noteStatusMsg, setNoteStatusMsg] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [publishToast, setPublishToast] = useState('');
  const [deleteConfirmAssignment, setDeleteConfirmAssignment] = useState<Assignment | null>(null);
  const [gradingModeOverride, setGradingModeOverride] = useState<'auto' | 'standard' | 'units' | 'points'>('auto');
  const [syncStatus, setSyncStatus] = useState<{
    online: boolean;
    offline?: boolean;
    noBackend?: boolean;
    authRequired?: boolean;
    error?: string;
    syncing: boolean;
    lastSyncedAt: string | null;
  }>({
    online: getSyncStatus().state !== 'offline',
    syncing: false,
    lastSyncedAt: null,
  });

  useEffect(() => {
    if (!activeSchoolId) return;
    const stop = startLiveAssignmentSync({
      schoolId: activeSchoolId,
      classId: activeClassId,
      intervalMs: 20000,
      onSync: (res) => {
        setSyncStatus((prev) => {
          const globalOffline = getSyncStatus().state === 'offline';
          if (res.offline && !globalOffline) {
            return { ...prev, syncing: false };
          }
          return {
            online: res.online,
            offline: res.offline,
            noBackend: res.noBackend,
            authRequired: res.authRequired,
            error: res.error,
            syncing: false,
            lastSyncedAt: res.syncedAt,
          };
        });
      },
    });
    return stop;
  }, [activeSchoolId, activeClassId]);

  const handleManualSync = async () => {
    setSyncStatus((prev) => ({ ...prev, syncing: true }));
    const res = await syncAssignmentsDelta({
      schoolId: activeSchoolId,
      classId: activeClassId,
      forceFull: true,
    });
    setSyncStatus({
      online: res.online,
      offline: res.offline,
      noBackend: res.noBackend,
      authRequired: res.authRequired,
      error: res.error,
      syncing: false,
      lastSyncedAt: res.syncedAt,
    });
  };

  // Create Assignment form state
  const [title, setTitle] = useState('');
  const [subject, setSubject] = useState('Mathematics');
  const [instructions, setInstructions] = useState('');
  const [dueDate, setDueDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 7);
    return d.toISOString().split('T')[0];
  });
  const [maxScore, setMaxScore] = useState('100');
  const [attachments, setAttachments] = useState<AssignmentAttachment[]>([]);
  const [uploadError, setUploadError] = useState('');

  // Keep selected subject synced to the teacher's allowed subject(s) for the active class
  useEffect(() => {
    if (availableSubjectsForActiveClass.length === 0) return;
    if (!availableSubjectsForActiveClass.some((s) => s.toLowerCase() === subject.trim().toLowerCase())) {
      setSubject(availableSubjectsForActiveClass[0]);
    }
  }, [availableSubjectsForActiveClass, activeClassId]);

  const countStudentsStudyingSubject = (subjName: string) => {
    const target = subjName.trim().toLowerCase();
    if (!target) return students.length;
    return students.filter((st) => {
      const list = st.schoolData?.assignedSubjects || [];
      if (list.length === 0) return true; // default: enrolled in all class subjects
      return list.some((item) => item.trim().toLowerCase() === target);
    }).length;
  };

  const gradingMode =
    gradingModeOverride === 'auto'
      ? detectClassGradingMode(activeClass?.name || '')
      : gradingModeOverride;

  const rankings = useMemo(() => computeClassRankings(students), [students]);
  const topPerformers = rankings.filter((r) => r.subjectsCount > 0).slice(0, 3);
  const classAvg =
    rankings.filter((r) => r.subjectsCount > 0).length > 0
      ? Math.round(
          (rankings.reduce((s, r) => s + r.averagePercent, 0) /
            rankings.filter((r) => r.subjectsCount > 0).length) *
            10
        ) / 10
      : 0;

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setUploadError('');
    const files: File[] = e.target.files ? Array.from(e.target.files) : [];
    const loaded: AssignmentAttachment[] = [];
    for (const file of files) {
      const err = validateAttachmentFile(file);
      if (err) {
        setUploadError(err);
        continue;
      }
      try {
        const uploaded = await queueOrUploadFile({
          file,
          schoolId: activeSchoolId,
          entityType: 'assignment',
          entityId: String(activeClassId || ''),
        });
        const inlinePreview = file.type.startsWith('image/') && file.size <= 350 * 1024
          ? (await readFileAsAttachment(file)).dataUrl
          : undefined;
        loaded.push({
          name: file.name,
          type: file.type || 'application/octet-stream',
          size: file.size,
          dataUrl: inlinePreview,
          r2Key: uploaded.r2Key,
          url: uploaded.url,
          pendingFileId: uploaded.pendingFileId,
        });
      } catch (readErr) {
        setUploadError(readErr instanceof Error ? readErr.message : 'Failed to prepare file.');
      }
    }
    setAttachments((prev) => [...prev, ...loaded]);
    e.target.value = '';
  };

  const handleCreateAssignment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeClassId || !canWriteActiveClass) return;
    if (!title.trim() || !subject.trim()) return;

    const now = new Date().toISOString();
    const syncId = generateSyncId('asg');
    const newRecord: Assignment = {
      syncId,
      schoolId: activeSchoolId,
      classId: activeClassId,
      subject: subject.trim(),
      title: title.trim(),
      instructions: instructions.trim(),
      dueDate,
      maxScore: Math.max(1, Number(maxScore) || 100),
      teacherId: session?.userId || 'teacher',
      teacherName: session?.fullName || 'Teacher',
      attachments,
      createdAt: now,
      updatedAt: now,
    };

    const newId = await db.assignments.add(newRecord);

    // Push live to cloud + broadcast instantly to student tabs
    void pushAssignmentToCloud({ ...newRecord, id: newId });

    await db.auditLogs.add({
      timestamp: now,
      actorId: session?.userId || 'system',
      actorName: session?.fullName || 'Teacher',
      schoolId: activeSchoolId,
      action: 'ASSIGNMENT_PUBLISHED',
      details: `Published batch assignment "${title.trim()}" (${subject.trim()}) to ${activeClass?.name || activeClassId}.`,
    });

    const recipientCount = countStudentsStudyingSubject(subject);
    const publishedTitle = title.trim();
    const publishedSubject = subject.trim();
    setTitle('');
    setInstructions('');
    setAttachments([]);
    setUploadError('');
    setShowCreateModal(false);
    setSelectedAssignmentId(newId);
    setPublishToast(
      `Batch ${publishedSubject} assignment "${publishedTitle}" sent privately to all ${recipientCount} student${recipientCount === 1 ? '' : 's'} studying ${publishedSubject} in ${activeClass?.name || 'this class'}.`
    );
    setTimeout(() => setPublishToast(''), 5500);
  };

  const handleDeleteAssignment = (assignment: Assignment) => {
    if (!assignment.id || !canWriteActiveClass) return;
    setDeleteConfirmAssignment(assignment);
  };

  const confirmDeleteAssignment = async () => {
    const assignment = deleteConfirmAssignment;
    if (!assignment?.id || !canWriteActiveClass) return;
    setDeleteConfirmAssignment(null);
    const syncIdToDelete = assignment.syncId;
    const classIdToDelete = assignment.classId;
    await db.transaction('rw', [db.assignments, db.assignmentSubmissions], async () => {
      await db.assignments.delete(assignment.id!);
      const subs = await db.assignmentSubmissions.where('assignmentId').equals(assignment.id!).toArray();
      if (subs.length > 0) {
        await db.assignmentSubmissions.bulkDelete(subs.map((s) => s.id!).filter(Boolean));
      }
    });
    if (syncIdToDelete) {
      void pushDeleteAssignmentToCloud(syncIdToDelete, classIdToDelete, activeSchoolId);
    }
    if (selectedAssignmentId === assignment.id) setSelectedAssignmentId(null);
  };

  const handleSaveGrade = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gradingSubmission?.id || !canWriteActiveClass) return;
    const assignment = assignments.find((a) => a.id === gradingSubmission.assignmentId);
    const max = assignment?.maxScore || gradingSubmission.maxScore || 100;
    const numericScore = Math.max(0, Math.min(max, Number(gradeScore) || 0));
    const percent = Math.round((numericScore / max) * 100);
    const grade = calculateLetterGrade(percent);
    const now = new Date().toISOString();

    const subSyncId = gradingSubmission.syncId || generateSyncId('sub');
    let asgSyncId = assignment?.syncId || gradingSubmission.assignmentSyncId;
    if (assignment?.id && !assignment.syncId) {
      asgSyncId = generateSyncId('asg');
      await db.assignments.update(assignment.id, { syncId: asgSyncId, updatedAt: now });
    }

    await db.assignmentSubmissions.update(gradingSubmission.id, {
      syncId: subSyncId,
      assignmentSyncId: asgSyncId,
      score: numericScore,
      maxScore: max,
      grade,
      feedback: gradeFeedback.trim(),
      gradedBy: session?.fullName || 'Teacher',
      gradedAt: now,
      updatedAt: now,
    });

    // Propagate percentage mark directly into student.schoolData.marks[subject]
    // so Admin, Head Teacher, Class Teacher, Parent Portal, and ONLY that Student immediately see it!
    const student = await db.students.get(gradingSubmission.studentId);
    if (student && assignment?.subject) {
      const updatedMarks = {
        ...(student.schoolData?.marks || {}),
        [assignment.subject]: percent,
      };
      await db.students.update(student.id!, {
        schoolData: {
          ...student.schoolData,
          marks: updatedMarks,
        },
        updatedAt: now,
      });
    }

    // Push grade live to cloud + broadcast to student portal
    void pushGradeToCloud({
      syncId: subSyncId,
      classId: gradingSubmission.classId,
      assignmentSyncId: asgSyncId,
      studentId: gradingSubmission.studentId,
      score: numericScore,
      maxScore: max,
      feedback: gradeFeedback.trim(),
      gradedBy: session?.fullName || 'Teacher',
      gradedAt: now,
      schoolId: activeSchoolId,
    });

    await db.auditLogs.add({
      timestamp: now,
      actorId: session?.userId || 'system',
      actorName: session?.fullName || 'Teacher',
      schoolId: activeSchoolId,
      action: 'ASSIGNMENT_GRADED',
      details: `Graded ${gradingSubmission.studentName} on "${assignment?.title || 'Assignment'}": ${numericScore}/${max} (${percent}%, Grade ${grade}).`,
    });

    setPublishToast(
      `Grade saved (${numericScore}/${max} • ${percent}%) & synced privately to ${gradingSubmission.studentName}.`
    );
    setTimeout(() => setPublishToast(''), 5000);
    setGradingSubmission(null);
    setGradeScore('');
    setGradeFeedback('');
  };

  const handleSaveClassNote = async () => {
    if (!activeClassId || !activeClass || !canWriteActiveClass) return;
    setNoteError(null);
    setNoteStatusMsg(null);
    const res = await updateClassOnlineFirst(activeClass, {
      classPerformanceNote: classNote.trim(),
      classPerformanceUpdatedAt: new Date().toISOString(),
      classPerformanceUpdatedBy: session?.fullName || 'Class Teacher',
    });
    if (res.status === 'error') {
      setNoteError(res.error || 'Could not save class summary to server.');
      return;
    }
    if (res.status === 'conflict') {
      setNoteError(res.error || 'Someone else edited this class first. Refresh and try again.');
      return;
    }
    setNoteSaved(true);
    setNoteStatusMsg(
      res.status === 'pending'
        ? `Pending offline sync for ${activeClass.name}.`
        : `Saved for ${activeClass.name}!`
    );
    setTimeout(() => {
      setNoteSaved(false);
      setNoteStatusMsg(null);
    }, 4000);
  };

  const activeAssignment =
    assignments.find((a) => a.id === selectedAssignmentId) || assignments[0] || null;
  const activeAssignmentSubs = activeAssignment?.id
    ? submissions.filter((s) => s.assignmentId === activeAssignment.id)
    : [];

  return (
    <div className="space-y-6 pb-12">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl sm:text-3xl font-black text-[#111111] dark:text-white tracking-tight">
            Assignments &amp; Classroom Grading
          </h2>
          <p className="text-sm sm:text-base text-slate-600 dark:text-slate-300 mt-1">
            Publish batch assignments with documents or images, grade private student submissions, and track class rankings, units, points &amp; fee status.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-bold ${
              syncStatus.authRequired || syncStatus.error
                ? 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/30 dark:border-rose-800 dark:text-rose-300'
                : syncStatus.online
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/30 dark:border-emerald-800 dark:text-emerald-300'
                  : 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/30 dark:border-amber-800 dark:text-amber-300'
            }`}
            title={syncStatus.error || (syncStatus.lastSyncedAt ? `Last synced ${new Date(syncStatus.lastSyncedAt).toLocaleTimeString()}` : 'Waiting for sync')}
          >
            {syncStatus.online && !syncStatus.authRequired && !syncStatus.error ? (
              <Wifi className="w-3.5 h-3.5" />
            ) : (
              <WifiOff className="w-3.5 h-3.5" />
            )}
            <span>
              {syncStatus.authRequired
                ? 'Verify Login'
                : syncStatus.error
                  ? 'Sync Error'
                  : syncStatus.noBackend
                    ? 'Local Preview'
                    : syncStatus.online
                      ? 'D1 Live'
                      : 'Offline Queue'}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void handleManualSync()}
            disabled={syncStatus.syncing}
            className="min-h-[42px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-slate-700 dark:text-slate-200 hover:border-primary flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            title="Sync assignments & submissions now"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncStatus.syncing ? 'animate-spin' : ''}`} />
            <span>Sync Now</span>
          </button>
          {canWriteActiveClass && (
            <button
              type="button"
              onClick={() => setShowCreateModal(true)}
              className="min-h-[46px] px-5 rounded-xl bg-primary text-white font-extrabold text-sm flex items-center justify-center gap-2 hover:opacity-95 shadow-sm cursor-pointer shrink-0"
            >
              <Plus className="w-5 h-5" /> Upload Assignment
            </button>
          )}
        </div>
      </div>

      {/* Class Selector */}
      <div className="flex flex-wrap items-center gap-2">
        {classes.map((cls) => {
          const isWritable = cls.id ? writableClassIds.has(cls.id) : false;
          const isActive = cls.id === activeClassId;
          return (
            <button
              key={cls.id}
              type="button"
              onClick={() => {
                setSelectedClassId(cls.id || null);
                setClassNote(cls.classPerformanceNote || '');
                setSelectedAssignmentId(null);
              }}
              className={`min-h-[42px] px-4 rounded-xl text-sm font-bold flex items-center gap-2 border transition-all cursor-pointer ${
                isActive
                  ? 'bg-primary text-white border-primary shadow-sm'
                  : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-[#111111] dark:text-slate-200 hover:border-primary/40'
              }`}
            >
              <span>{cls.name}</span>
              {!isWritable && isTeacher && (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-black/15">
                  <Lock className="w-3 h-3" /> Read-Only
                </span>
              )}
            </button>
          );
        })}
      </div>

      {activeClass && (
        <div className="text-xs font-bold text-slate-600 dark:text-slate-300 flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>
            Class Teacher:{' '}
            <strong className="text-primary dark:text-cyan-400">
              {activeClass.assignedTeacherName || 'Not assigned yet (assign from Classes section)'}
            </strong>
          </span>
          {!isHomeroomOrAdmin && myActiveSubjectSet && myActiveSubjectSet.size > 0 && (
            <span className="px-2.5 py-0.5 rounded-full bg-primary/10 text-primary dark:text-cyan-300">
              Your Assigned Subject(s): {availableSubjectsForActiveClass.join(', ')}
            </span>
          )}
        </div>
      )}

      {publishToast && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-sm font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{publishToast}</span>
        </div>
      )}

      {!canWriteActiveClass && isTeacher && activeClass && (
        <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-sm font-bold text-amber-900 dark:text-amber-200 flex items-center gap-2">
          <Lock className="w-4 h-4 shrink-0" />
          <span>Viewing {activeClass.name} in read-only mode. Private student submissions and grading are restricted to the assigned class teacher and school administrators.</span>
        </div>
      )}

      {/* Quick Classroom Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
          <Users className="w-5 h-5 text-primary mb-1" />
          <span className="text-2xl font-black text-[#111111] dark:text-white">{students.length}</span>
          <span className="block text-xs font-bold text-slate-500 uppercase">Students in Class</span>
        </div>
        <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
          <FileText className="w-5 h-5 text-emerald-600 mb-1" />
          <span className="text-2xl font-black text-[#111111] dark:text-white">{assignments.length}</span>
          <span className="block text-xs font-bold text-slate-500 uppercase">Assignments Given</span>
        </div>
        <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
          <Clock className="w-5 h-5 text-amber-600 mb-1" />
          <span className="text-2xl font-black text-[#111111] dark:text-white">
            {canViewPrivateSubmissions ? submissions.filter((s) => s.score === undefined).length : '—'}
          </span>
          <span className="block text-xs font-bold text-slate-500 uppercase">Awaiting Grading</span>
        </div>
        <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
          <Award className="w-5 h-5 text-indigo-600 mb-1" />
          <span className="text-2xl font-black text-[#111111] dark:text-white">{classAvg}%</span>
          <span className="block text-xs font-bold text-slate-500 uppercase">Class Average</span>
        </div>
      </div>

      {/* Sub Tabs */}
      <div className="flex gap-2 border-b border-slate-200 dark:border-slate-800 pb-2">
        <button
          type="button"
          onClick={() => setActiveTab('assignments')}
          className={`px-4 py-2 rounded-xl text-sm font-bold cursor-pointer ${
            activeTab === 'assignments' ? 'bg-primary text-white' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          Assignments &amp; Submissions
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveTab('stats');
            setClassNote(activeClass?.classPerformanceNote || '');
          }}
          className={`px-4 py-2 rounded-xl text-sm font-bold cursor-pointer ${
            activeTab === 'stats' ? 'bg-primary text-white' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          Class Stats, Rankings &amp; Fees
        </button>
      </div>

      {activeTab === 'assignments' ? (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Assignment List */}
          <div className="space-y-3">
            {assignments.length === 0 ? (
              <div className="p-8 text-center rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900">
                <FileText className="w-10 h-10 mx-auto text-slate-300 mb-2" />
                <p className="text-sm font-bold text-slate-600 dark:text-slate-300">No assignments posted yet.</p>
                {canWriteActiveClass && (
                  <button
                    type="button"
                    onClick={() => setShowCreateModal(true)}
                    className="mt-3 px-4 py-2 rounded-xl bg-primary/10 text-primary text-xs font-extrabold cursor-pointer"
                  >
                    + Post First Assignment
                  </button>
                )}
              </div>
            ) : (
              assignments.map((a) => {
                const subCount = submissions.filter((s) => s.assignmentId === a.id).length;
                const isSelected = activeAssignment?.id === a.id;
                return (
                  <div
                    key={a.id}
                    onClick={() => a.id && setSelectedAssignmentId(a.id)}
                    className={`p-4 rounded-2xl border cursor-pointer transition-all ${
                      isSelected
                        ? 'border-primary bg-primary/5 dark:bg-primary/10 shadow-sm'
                        : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-primary/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="text-[10px] font-extrabold uppercase text-primary dark:text-cyan-400">
                          {a.subject}
                        </span>
                        <h3 className="font-black text-[#111111] dark:text-white text-base leading-tight">{a.title}</h3>
                      </div>
                      {canManageAssignment(a) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteAssignment(a);
                          }}
                          className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                          title="Delete assignment"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 mt-1">
                      Due: <strong>{a.dueDate}</strong> &bull; Max: <strong>{a.maxScore}</strong>
                    </p>
                    <div className="mt-2 flex items-center gap-2 text-xs font-bold">
                      <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300">
                        {subCount}/{students.length} Submitted
                      </span>
                      {a.attachments.length > 0 && (
                        <span className="inline-flex items-center gap-1 text-slate-500">
                          <Paperclip className="w-3.5 h-3.5" /> {a.attachments.length} file(s)
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Selected Assignment Details + Private Individual Submissions */}
          <div className="lg:col-span-2 space-y-5">
            {activeAssignment ? (
              <>
                <div className="p-5 sm:p-6 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
                  <div className="flex flex-wrap justify-between items-start gap-2">
                    <div>
                      <span className="text-xs font-extrabold uppercase text-primary">{activeAssignment.subject}</span>
                      <h3 className="text-xl font-black text-[#111111] dark:text-white">{activeAssignment.title}</h3>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Posted by {activeAssignment.teacherName} &bull; Due {activeAssignment.dueDate} &bull; Out of {activeAssignment.maxScore} marks
                      </p>
                    </div>
                  </div>
                  {activeAssignment.instructions && (
                    <p className="text-sm text-slate-700 dark:text-slate-300 whitespace-pre-wrap bg-slate-50 dark:bg-slate-800/60 rounded-xl p-3">
                      {activeAssignment.instructions}
                    </p>
                  )}
                  {activeAssignment.attachments.length > 0 && (
                    <div className="space-y-2 pt-1">
                      <div className="flex flex-wrap gap-2">
                        {activeAssignment.attachments.map((att, idx) => (
                          <div
                            key={idx}
                            className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-2 flex items-center gap-2"
                          >
                            {att.type?.startsWith('image/') && att.dataUrl && (
                              <img
                                src={att.dataUrl}
                                alt={att.name}
                                className="w-10 h-10 object-cover rounded-lg border border-slate-200 dark:border-slate-700 shrink-0"
                              />
                            )}
                            <button
                              type="button"
                              onClick={() => downloadAttachment(att)}
                              className="inline-flex items-center gap-1.5 text-xs font-bold text-[#111111] dark:text-white hover:text-primary cursor-pointer"
                            >
                              <Download className="w-3.5 h-3.5 text-primary shrink-0" />
                              <span className="truncate max-w-[180px]">{att.name}</span>
                              <span className="text-slate-400">({formatFileSize(att.size)})</span>
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Full Class Roster & Per-Student Submissions (STRICT PRIVACY: assigned teacher or admin only) */}
                {(() => {
                  const subByStudentId = new Map<number, AssignmentSubmission>();
                  activeAssignmentSubs.forEach((s) => subByStudentId.set(s.studentId, s));

                  // Include any submissions from students who may no longer be in the roster array
                  const rosterIds = new Set(students.map((st) => st.id).filter(Boolean));
                  const rosterEntries = students.map((st) => ({
                    studentId: st.id!,
                    studentName: st.fullName,
                    studentCode: st.nationalId || '',
                    sub: st.id ? subByStudentId.get(st.id) : undefined,
                  }));
                  activeAssignmentSubs.forEach((sub) => {
                    if (!rosterIds.has(sub.studentId)) {
                      rosterEntries.push({
                        studentId: sub.studentId,
                        studentName: sub.studentName,
                        studentCode: '',
                        sub,
                      });
                    }
                  });

                  // Sort: Needs Grading first -> Graded -> Not Submitted Yet, then alphabetical
                  rosterEntries.sort((a, b) => {
                    const rank = (e: typeof a) => (!e.sub ? 2 : e.sub.score === undefined ? 0 : 1);
                    const diff = rank(a) - rank(b);
                    if (diff !== 0) return diff;
                    return a.studentName.localeCompare(b.studentName);
                  });

                  const gradedCount = activeAssignmentSubs.filter((s) => s.score !== undefined).length;
                  const awaitingCount = activeAssignmentSubs.length - gradedCount;
                  const missingCount = Math.max(0, students.length - activeAssignmentSubs.length);

                  return (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="font-black text-base text-[#111111] dark:text-white flex items-center gap-2">
                          <Lock className="w-4 h-4 text-primary" />
                          Class Roster &amp; Private Submissions{' '}
                          {canViewPrivateSubmissions ? `(${activeAssignmentSubs.length}/${students.length} Submitted)` : ''}
                        </h4>
                        {canViewPrivateSubmissions && (
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
                            <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                              {awaitingCount} To Grade
                            </span>
                            <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300">
                              {gradedCount} Graded
                            </span>
                            <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                              {missingCount} Not Submitted
                            </span>
                          </div>
                        )}
                      </div>

                      {!canViewPrivateSubmissions ? (
                        <div className="p-6 rounded-2xl border border-amber-200 dark:border-amber-800/40 bg-amber-50/70 dark:bg-amber-950/20 text-sm text-amber-900 dark:text-amber-200 flex items-center gap-3">
                          <Lock className="w-5 h-5 shrink-0" />
                          <span>
                            Student answers, attachments, and grades for <strong>{activeClass?.name}</strong> are private and visible only to the assigned class teacher ({activeClass?.assignedTeacherName || 'Unassigned'}) and school administrators.
                          </span>
                        </div>
                      ) : rosterEntries.length === 0 ? (
                        <div className="p-6 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 text-center text-sm text-slate-500">
                          No students enrolled in {activeClass?.name || 'this class'} yet.
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          {rosterEntries.map((entry) => {
                            const sub = entry.sub;
                            const subMax = sub?.maxScore || activeAssignment.maxScore || 100;
                            const subPct =
                              sub && sub.score !== undefined ? Math.round((sub.score / subMax) * 100) : null;
                            const isGraded = Boolean(sub && sub.score !== undefined && subPct !== null);
                            return (
                              <div
                                key={`${entry.studentId}-${sub?.id ?? 'none'}`}
                                className={`p-4 rounded-2xl border transition-all ${
                                  sub
                                    ? isGraded
                                      ? 'bg-white dark:bg-slate-900 border-emerald-200 dark:border-emerald-900/50'
                                      : 'bg-amber-50/40 dark:bg-amber-950/10 border-amber-300 dark:border-amber-800/60'
                                    : 'bg-slate-50/60 dark:bg-slate-900/50 border-slate-200 dark:border-slate-800'
                                }`}
                              >
                                <div className="flex flex-wrap items-center justify-between gap-3">
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <p className="font-black text-[#111111] dark:text-white truncate">
                                        {entry.studentName}
                                      </p>
                                      {entry.studentCode && (
                                        <span className="text-[11px] font-mono text-slate-400">
                                          {entry.studentCode}
                                        </span>
                                      )}
                                    </div>
                                    {sub ? (
                                      <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                        <span className={isGraded ? 'text-emerald-700 dark:text-emerald-400 font-bold' : 'text-amber-700 dark:text-amber-300 font-bold'}>
                                          {isGraded ? 'Graded' : 'Submitted — Ready to Grade'}
                                        </span>
                                        <span>&bull; Device: {new Date(sub.deviceTime || sub.submittedAt).toLocaleString()}</span>
                                        {sub.serverTime && (
                                          <span>&bull; Server: {new Date(sub.serverTime).toLocaleString()}</span>
                                        )}
                                        {sub.isLateOffline && (
                                          <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-black">
                                            Late Offline Sync (Review Timestamps)
                                          </span>
                                        )}
                                        {sub.attachments.length > 0 && (
                                          <span className="inline-flex items-center gap-1 text-primary font-semibold">
                                            <Paperclip className="w-3 h-3" /> {sub.attachments.length} file(s)
                                          </span>
                                        )}
                                      </p>
                                    ) : (
                                      <p className="text-xs text-slate-400 font-medium mt-0.5">
                                        Not Submitted Yet
                                      </p>
                                    )}
                                  </div>

                                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                                    {sub ? (
                                      <>
                                        {isGraded ? (
                                          <span className="px-3 py-1 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-xs font-black">
                                            {sub.score}/{subMax} &bull; {subPct}% ({sub.grade})
                                          </span>
                                        ) : (
                                          <span className="px-3 py-1 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-xs font-bold">
                                            Awaiting Mark
                                          </span>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setGradingSubmission(sub);
                                            setGradeScore(sub.score !== undefined ? String(sub.score) : '');
                                            setGradeFeedback(sub.feedback || '');
                                          }}
                                          className="min-h-[36px] px-3.5 rounded-xl bg-primary text-white text-xs font-extrabold flex items-center gap-1.5 hover:opacity-95 cursor-pointer"
                                        >
                                          <Eye className="w-3.5 h-3.5" />
                                          {isGraded ? 'View & Edit Grade' : 'Open Answer & Grade'}
                                        </button>
                                      </>
                                    ) : (
                                      <span className="px-3 py-1 rounded-full bg-slate-200/70 text-slate-600 dark:bg-slate-800 dark:text-slate-400 text-xs font-bold">
                                        Pending
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {sub && sub.answerText && (
                                  <p className="mt-2.5 text-xs text-slate-600 dark:text-slate-300 bg-white/80 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-700/60 rounded-xl px-3 py-2 line-clamp-2">
                                    {sub.answerText}
                                  </p>
                                )}
                                {sub && sub.feedback && (
                                  <p className="mt-1.5 text-[11px] italic text-slate-500 dark:text-slate-400">
                                    Feedback: {sub.feedback} {sub.gradedBy ? `— ${sub.gradedBy}` : ''}
                                  </p>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })()}
              </>
            ) : (
              <div className="p-10 text-center rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900">
                <p className="text-sm text-slate-500">Select or upload an assignment to view student submissions.</p>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Class Stats, Auto Rankings, Units/Points & Monthly Fees Status */
        <div className="space-y-6">
          {!canViewPrivateSubmissions ? (
            <div className="p-6 rounded-2xl border border-amber-200 dark:border-amber-800/40 bg-amber-50/70 dark:bg-amber-950/20 text-sm text-amber-900 dark:text-amber-200 flex items-center gap-3">
              <Lock className="w-5 h-5 shrink-0" />
              <span>
                Individual student marks, rankings, and fee statuses for <strong>{activeClass?.name}</strong> are restricted to the assigned class teacher ({activeClass?.assignedTeacherName || 'Unassigned'}) and school administrators. You can still view the combined class average ({classAvg}%) and teacher summary below.
              </span>
            </div>
          ) : (
            <>
              {/* Top Performers */}
              {topPerformers.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  {topPerformers.map((tp, i) => (
                    <div
                      key={tp.studentId}
                      className="p-4 rounded-2xl bg-gradient-to-br from-emerald-50 to-cyan-50 dark:from-emerald-950/30 dark:to-cyan-950/30 border border-emerald-200 dark:border-emerald-800/40"
                    >
                      <span className="text-[11px] font-black uppercase text-emerald-700 dark:text-emerald-400">
                        Top Performer #{i + 1}
                      </span>
                      <h4 className="text-lg font-black text-[#111111] dark:text-white mt-0.5">{tp.fullName}</h4>
                      <p className="text-xs text-slate-600 dark:text-slate-300 font-bold mt-1">
                        Avg: {tp.averagePercent}% &bull; Passed: {tp.subjectsPassed}/{tp.subjectsCount}
                        {gradingMode === 'units' && ` • ${tp.totalUnits} Units`}
                        {gradingMode === 'points' && ` • ${tp.totalPoints} Points`}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {/* Grading Scale Selector */}
              <div className="flex flex-wrap items-center justify-between gap-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 rounded-2xl">
                <span className="text-sm font-bold text-[#111111] dark:text-white">
                  Performance Calculation Mode ({activeClass?.name}):
                </span>
                <select
                  value={gradingModeOverride}
                  onChange={(e) => setGradingModeOverride(e.target.value as any)}
                  className="min-h-[40px] px-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-sm font-bold"
                >
                  <option value="auto">Auto-detect ({gradingMode === 'units' ? 'Grade 6/7 Units' : gradingMode === 'points' ? 'Form 5/6 Points' : 'Standard %'})</option>
                  <option value="units">Primary Grade 6 / 7 (Units)</option>
                  <option value="points">Lower / Upper 6 — Form 5 &amp; 6 (Points)</option>
                  <option value="standard">Standard Percentage &amp; Grade</option>
                </select>
              </div>

              {/* Per-Student Class Stats Table */}
              <div className="overflow-x-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl">
                <table className="w-full text-left border-collapse min-w-[780px] text-sm">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 text-xs uppercase text-slate-500">
                    <tr>
                      <th className="py-3 px-4">Pos</th>
                      <th className="py-3 px-4">Student</th>
                      <th className="py-3 px-4">Avg %</th>
                      <th className="py-3 px-4">Subjects Passed</th>
                      <th className="py-3 px-4">{gradingMode === 'units' ? 'Units (G6/7)' : gradingMode === 'points' ? 'Points (F5/6)' : 'Grade'}</th>
                      <th className="py-3 px-4">Submissions</th>
                      <th className="py-3 px-4">Fees Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {rankings.map((r) => {
                      const stSubs = submissions.filter((s) => s.studentId === r.studentId);
                      const stFees = allFees.filter((f) => f.studentId === r.studentId);
                      const expectedFee = activeClass?.feeAmount || settings.standardFeeAmount || 450;
                      const feeStatus = computeStudentFeeStatus(stFees, expectedFee);
                      return (
                        <tr key={r.studentId}>
                          <td className="py-3 px-4 font-black text-primary">{formatOrdinal(r.position)}</td>
                          <td className="py-3 px-4 font-bold text-[#111111] dark:text-white">{r.fullName}</td>
                          <td className="py-3 px-4 font-black">{r.averagePercent}%</td>
                          <td className="py-3 px-4 font-bold">{r.subjectsPassed} / {r.subjectsCount}</td>
                          <td className="py-3 px-4 font-black">
                            {gradingMode === 'units'
                              ? `${r.totalUnits} Units`
                              : gradingMode === 'points'
                                ? `${r.totalPoints} Pts`
                                : calculateLetterGrade(r.averagePercent)}
                          </td>
                          <td className="py-3 px-4 text-xs">
                            {stSubs.length === 0 ? (
                              <span className="text-slate-400">None submitted</span>
                            ) : (
                              stSubs.slice(0, 2).map((s) => {
                                const asg = assignments.find((a) => a.id === s.assignmentId);
                                return (
                                  <div key={s.id} className="text-emerald-700 dark:text-emerald-400 font-semibold">
                                    {asg?.title || 'Assignment'} • {new Date(s.submittedAt).toLocaleDateString()}
                                  </div>
                                );
                              })
                            )}
                          </td>
                          <td className="py-3 px-4">
                            <span
                              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold ${
                                feeStatus === 'Paid'
                                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                                  : feeStatus === 'Part Paid'
                                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                                    : 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                              }`}
                            >
                              <DollarSign className="w-3 h-3" /> {feeStatus}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {/* Combined Class Performance Summary (Visible to Class Students) */}
          <section className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center gap-2">
              <MessageSquare className="w-5 h-5 text-primary" />
              <h3 className="font-black text-base text-[#111111] dark:text-white">
                Combined Class Performance Note (Visible to {activeClass?.name} Students)
              </h3>
            </div>
            <p className="text-xs text-slate-500">
              Students cannot see individual marks or answers of classmates, but they will see this overall combined class performance note written by the class teacher.
            </p>
            <textarea
              rows={3}
              disabled={!canWriteActiveClass}
              value={classNote}
              onChange={(e) => setClassNote(e.target.value)}
              placeholder="Write overall combined class strengths, average performance, and study goals..."
              className="input-field text-sm"
            />
            <div className="flex items-center justify-between gap-2">
              {noteError ? (
                <span className="text-xs font-bold text-rose-700 dark:text-rose-400">
                  {noteError}
                </span>
              ) : noteSaved ? (
                <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                  <CheckCircle2 className="w-4 h-4" /> {noteStatusMsg || `Saved for ${activeClass?.name}!`}
                </span>
              ) : (
                <span />
              )}
              {canWriteActiveClass && (
                <button
                  type="button"
                  onClick={() => void handleSaveClassNote()}
                  className="min-h-[40px] px-5 rounded-xl bg-primary text-white font-bold text-sm cursor-pointer"
                >
                  Save Class Summary
                </button>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Upload Batch Assignment Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 bg-black/60 z-[70] flex items-center justify-center p-3" onClick={() => setShowCreateModal(false)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="text-lg font-black text-[#111111] dark:text-white">
                Upload Batch Assignment to {activeClass?.name}
              </h3>
              <button type="button" onClick={() => setShowCreateModal(false)} className="p-1.5 rounded-lg hover:bg-slate-100 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreateAssignment} className="p-5 overflow-y-auto space-y-4">
              {(() => {
                const recipientCount = countStudentsStudyingSubject(subject);
                return (
                  <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/50 text-xs font-bold text-emerald-900 dark:text-emerald-200 flex items-start gap-2">
                    <Users className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
                    <span>
                      Batch send: sending <strong>{subject || 'this subject'}</strong> assignment to{' '}
                      <strong>{recipientCount}</strong> {activeClass?.name} student{recipientCount === 1 ? '' : 's'} studying{' '}
                      <strong>{subject || 'this subject'}</strong>. Each student receives it in their portal and submits privately so classmates cannot see each other&apos;s answers.
                    </span>
                  </div>
                );
              })()}
              <div>
                <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Assignment Title</label>
                <input required type="text" value={title} onChange={(e) => setTitle(e.target.value)} className="input-field" placeholder="e.g. Chapter 4 Algebra Worksheet" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Subject</label>
                  {availableSubjectsForActiveClass.length > 0 ? (
                    <select
                      required
                      value={subject}
                      onChange={(e) => setSubject(e.target.value)}
                      className="input-field"
                    >
                      {availableSubjectsForActiveClass.map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  ) : (
                    <input required type="text" value={subject} onChange={(e) => setSubject(e.target.value)} className="input-field" placeholder="Mathematics" />
                  )}
                </div>
                <div>
                  <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Due Date</label>
                  <input required type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="input-field" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Max Marks</label>
                <input required type="number" min={1} value={maxScore} onChange={(e) => setMaxScore(e.target.value)} className="input-field" />
              </div>
              <div>
                <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Instructions / Questions</label>
                <textarea rows={4} value={instructions} onChange={(e) => setInstructions(e.target.value)} className="input-field" placeholder="Type questions or instructions for the whole class..." />
              </div>
              <div>
                <label className="block text-xs font-bold uppercase text-slate-500 mb-1">
                  Attach Files (PDF, DOC, DOCX, TXT, Images / Screenshots — max 4 MB each)
                </label>
                <label className="flex items-center justify-center gap-2 p-3 border-2 border-dashed border-slate-300 dark:border-slate-700 rounded-xl cursor-pointer hover:border-primary text-sm font-bold text-primary">
                  <Upload className="w-4 h-4" /> Choose File(s)
                  <input type="file" multiple accept=".pdf,.doc,.docx,.txt,image/*" className="hidden" onChange={(e) => void handleFileSelect(e)} />
                </label>
                {uploadError && <p className="text-xs font-bold text-red-600 mt-1">{uploadError}</p>}
                {attachments.length > 0 && (
                  <div className="flex flex-wrap gap-2 mt-2">
                    {attachments.map((att, idx) => (
                      <span key={idx} className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-bold">
                        {att.name} ({formatFileSize(att.size)})
                        <button type="button" onClick={() => setAttachments((p) => p.filter((_, i) => i !== idx))} className="text-red-500 cursor-pointer">
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowCreateModal(false)} className="px-4 py-2 rounded-xl border font-bold text-sm cursor-pointer">Cancel</button>
                <button type="submit" className="px-5 py-2 rounded-xl bg-primary text-white font-extrabold text-sm cursor-pointer">Publish to Class</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Student Answer Review & Grading Modal with Live Auto-Calculated Percentage */}
      {gradingSubmission && (() => {
        const subAssignment = assignments.find((a) => a.id === gradingSubmission.assignmentId) || activeAssignment;
        const gradeMax = subAssignment?.maxScore || gradingSubmission.maxScore || 100;
        const parsedScore = gradeScore.trim() === '' ? null : Number(gradeScore);
        const clampedScore =
          parsedScore !== null && !Number.isNaN(parsedScore)
            ? Math.max(0, Math.min(gradeMax, parsedScore))
            : null;
        const previewPercent =
          clampedScore !== null && gradeMax > 0 ? Math.round((clampedScore / gradeMax) * 100) : null;
        const previewGrade = previewPercent !== null ? calculateLetterGrade(previewPercent) : null;

        return (
          <div className="fixed inset-0 bg-black/60 z-[70] flex items-center justify-center p-3" onClick={() => setGradingSubmission(null)}>
            <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
              <div className="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
                <div>
                  <span className="text-[10px] font-black uppercase tracking-wider text-primary">
                    Private Submission Review &amp; Grading
                  </span>
                  <h3 className="text-lg sm:text-xl font-black text-[#111111] dark:text-white mt-0.5">
                    {gradingSubmission.studentName}
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span>{subAssignment?.title || 'Assignment'}</span>
                    <span>&bull; Device: {new Date(gradingSubmission.deviceTime || gradingSubmission.submittedAt).toLocaleString()}</span>
                    {gradingSubmission.serverTime && (
                      <span>&bull; Server: {new Date(gradingSubmission.serverTime).toLocaleString()}</span>
                    )}
                    {gradingSubmission.isLateOffline && (
                      <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-black">
                        Late Offline Sync
                      </span>
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setGradingSubmission(null)}
                  className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-5 overflow-y-auto space-y-5">
                {/* Student's Full Written Answer */}
                <div className="space-y-1.5">
                  <h4 className="text-xs font-black uppercase tracking-wider text-slate-500">
                    Student&apos;s Written Answer
                  </h4>
                  {gradingSubmission.answerText ? (
                    <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-sm text-[#111111] dark:text-slate-100 whitespace-pre-wrap leading-relaxed">
                      {gradingSubmission.answerText}
                    </div>
                  ) : (
                    <p className="text-sm italic text-slate-400 p-3 rounded-xl border border-dashed border-slate-300 dark:border-slate-700">
                      No written text submitted — review attached files below.
                    </p>
                  )}
                </div>

                {/* Student's Attached Files & Inline Image Previews */}
                {gradingSubmission.attachments.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-xs font-black uppercase tracking-wider text-slate-500">
                      Attached Work ({gradingSubmission.attachments.length})
                    </h4>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {gradingSubmission.attachments.map((att, idx) => (
                        <div
                          key={idx}
                          className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 overflow-hidden flex flex-col"
                        >
                          {(att.dataUrl || att.r2Key) && att.type?.startsWith('image/') && (
                            <img
                              src={att.dataUrl || (att.r2Key ? getR2FileUrl(att.r2Key) : '')}
                              alt={att.name}
                              className="w-full max-h-56 object-contain bg-slate-100 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-700"
                            />
                          )}
                          <div className="p-3 flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs font-bold text-[#111111] dark:text-white truncate">
                                {att.name}
                              </p>
                              <p className="text-[11px] text-slate-400">{formatFileSize(att.size)}</p>
                            </div>
                            <button
                              type="button"
                              onClick={() => downloadAttachment(att)}
                              className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-bold text-primary flex items-center gap-1 hover:border-primary cursor-pointer shrink-0"
                            >
                              <Download className="w-3.5 h-3.5" /> Download
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Grading Form */}
                <form id="teacher-grade-form" onSubmit={handleSaveGrade} className="space-y-4 pt-3 border-t border-slate-200 dark:border-slate-800">
                  <div>
                    <label className="block text-xs font-bold uppercase text-slate-500 mb-1">
                      Score (out of {gradeMax})
                    </label>
                    <input
                      required
                      type="number"
                      min={0}
                      max={gradeMax}
                      value={gradeScore}
                      onChange={(e) => setGradeScore(e.target.value)}
                      className="input-field font-black text-lg"
                      placeholder={`0 - ${gradeMax}`}
                    />
                  </div>

                  {previewPercent !== null && previewGrade && (
                    <div
                      className={`p-3.5 rounded-xl border flex items-center justify-between ${
                        previewPercent >= 75
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/30 dark:border-emerald-800 dark:text-emerald-200'
                          : previewPercent >= 50
                            ? 'bg-blue-50 border-blue-200 text-blue-900 dark:bg-blue-950/30 dark:border-blue-800 dark:text-blue-200'
                            : 'bg-rose-50 border-rose-200 text-rose-900 dark:bg-rose-950/30 dark:border-rose-800 dark:text-rose-200'
                      }`}
                    >
                      <div>
                        <span className="block text-[10px] font-black uppercase tracking-wider opacity-80">
                          Auto-Calculated Percentage
                        </span>
                        <span className="text-2xl font-black">{previewPercent}%</span>
                      </div>
                      <div className="text-right">
                        <span className="block text-[10px] font-black uppercase tracking-wider opacity-80">
                          Letter Grade
                        </span>
                        <span className="text-2xl font-black">{previewGrade}</span>
                      </div>
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-bold uppercase text-slate-500 mb-1">
                      Teacher Feedback (Private)
                    </label>
                    <textarea
                      rows={3}
                      value={gradeFeedback}
                      onChange={(e) => setGradeFeedback(e.target.value)}
                      className="input-field text-sm"
                      placeholder="Great work! Check question 3..."
                    />
                  </div>
                  <p className="text-[11px] text-slate-500 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 shrink-0 text-primary" />
                    <span>
                      Only <strong>{gradingSubmission.studentName}</strong>, their linked parent/guardian, school admin, and you can see this mark and feedback.
                    </span>
                  </p>
                </form>
              </div>

              <div className="p-4 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2 bg-slate-50/70 dark:bg-slate-900">
                <button
                  type="button"
                  onClick={() => setGradingSubmission(null)}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-sm cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  form="teacher-grade-form"
                  className="px-5 py-2 rounded-xl bg-emerald-600 text-white font-extrabold text-sm cursor-pointer hover:bg-emerald-700"
                >
                  Save Grade &amp; Sync
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {deleteConfirmAssignment && (
        <div className="fixed inset-0 bg-black/60 z-[80] flex items-center justify-center p-4" onClick={() => setDeleteConfirmAssignment(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4 border border-slate-200 dark:border-slate-700" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-black text-[#111111] dark:text-white">Delete Assignment?</h3>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Delete <strong>{deleteConfirmAssignment.title}</strong> and all its submissions?
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteConfirmAssignment(null)}
                className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void confirmDeleteAssignment()}
                className="px-4 py-2 rounded-xl bg-rose-600 text-white text-sm font-extrabold cursor-pointer hover:bg-rose-700"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
