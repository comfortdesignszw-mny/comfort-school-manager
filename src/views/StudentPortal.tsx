import React, { useState, useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, autoLinkStudentAccounts, getCurrentSession, getLowDataMode } from '../db';
import {
  GraduationCap,
  Award,
  BookOpen,
  DollarSign,
  Calendar,
  FileText,
  Download,
  Upload,
  CheckCircle2,
  X,
  MessageSquare,
  Lock,
  Wifi,
  WifiOff,
  Paperclip,
} from 'lucide-react';
import type { Assignment, AssignmentAttachment, AssignmentSubmission } from '../types';
import {
  validateAttachmentFile,
  readFileAsAttachment,
  downloadAttachment,
  formatFileSize,
  computeStudentFeeStatus,
  getStudentLedgerFees,
} from '../utils/grading';
import {
  generateSyncId,
  pushSubmissionToCloudDetailed,
  startLiveAssignmentSync,
} from '../services/assignmentSyncService';
import { pullCloudTruth } from '../services/cloudSyncService';
import { useCloudSettings } from '../hooks/useCloudSettings';
import { getSyncStatus, subscribeSyncStatus } from '../services/syncService';
import { getR2FileUrl, queueOrUploadFile } from '../services/r2FileService';

export default function StudentPortal() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const settings = useCloudSettings(activeSchoolId);

  const student = useLiveQuery(async () => {
    if (!session) return null;
    const sameSchool = (sid?: string) =>
      !sid || sid.trim().toLowerCase() === activeSchoolId.trim().toLowerCase();

    if (session.role === 'Student') {
      const user = session.userId ? await db.users.get(session.userId) : undefined;
      if (user?.linkedStudentIds && user.linkedStudentIds.length > 0) {
        const linked = await db.students.get(user.linkedStudentIds[0]);
        if (linked) return linked;
      }

      const schoolStudents = (await db.students.toArray()).filter((s) => sameSchool(s.schoolId));

      // Match by explicit userId, username, or nationalId stored on the Student record
      if (session.userId) {
        const byUserId = schoolStudents.find((s) => s.userId === session.userId);
        if (byUserId) return byUserId;
      }
      if (session.username) {
        const uname = session.username.trim().toLowerCase();
        const byUsername = schoolStudents.find(
          (s) =>
            s.username?.trim().toLowerCase() === uname ||
            s.nationalId?.trim().toLowerCase() === uname
        );
        if (byUsername) return byUsername;
      }

      // Trigger idempotent auto-link (name match / sole student / sole Upper Six student)
      await autoLinkStudentAccounts(activeSchoolId);
      if (session.userId) {
        const refreshedUser = await db.users.get(session.userId);
        if (refreshedUser?.linkedStudentIds?.length) {
          const autoLinked = await db.students.get(refreshedUser.linkedStudentIds[0]);
          if (autoLinked) return autoLinked;
        }
      }

      // Fallback match by lowercase fullName inside active school
      const targetName = (session.fullName || user?.fullName || '').trim().toLowerCase();
      if (targetName) {
        const match = schoolStudents.find((s) => s.fullName.trim().toLowerCase() === targetName);
        if (match) return match;
      }

      // Final graceful fallback if school has only 1 student or exactly 1 student in Upper Six
      if (schoolStudents.length === 1) return schoolStudents[0];
      const allClasses = await db.classes.toArray();
      const upperSixIds = new Set(
        allClasses
          .filter((c) => {
            const n = (c.name || '').toLowerCase();
            return (
              sameSchool(c.schoolId) &&
              ((n.includes('upper') && (n.includes('6') || n.includes('six'))) ||
                /\bu6\b/.test(n) ||
                /\bform\s*6\b/.test(n))
            );
          })
          .map((c) => c.id!)
          .filter(Boolean)
      );
      const upperSixStudents = schoolStudents.filter(
        (s) => s.schoolData?.classId && upperSixIds.has(s.schoolData.classId)
      );
      if (upperSixStudents.length === 1) return upperSixStudents[0];

      return null;
    }
    return db.students.toCollection().first();
  }, [session?.userId, session?.username, session?.role, session?.fullName, activeSchoolId]);

  const studentClass = useLiveQuery(
    async () => {
      if (student?.schoolData?.classId == null) return undefined;
      const targetCid = Number(student.schoolData.classId);
      const exact = await db.classes.get(targetCid);
      if (exact) return exact;
      const all = await db.classes.toArray();
      return all.find((c) => c.id != null && Number(c.id) === targetCid);
    },
    [student?.schoolData?.classId]
  );

  const fees = useLiveQuery(async () => {
    if (!student) return [];
    const allFees = await db.fees.toArray();
    const scoped = allFees.filter((f) => !f.schoolId || f.schoolId === activeSchoolId);
    return getStudentLedgerFees(student, scoped);
  }, [student?.id, student?.fullName, student?.schoolId, activeSchoolId]) || [];

  const attendanceRecords = useLiveQuery(async () => {
    if (!student?.id) return [];
    const sid = Number(student.id);
    const all = await db.attendance.toArray();
    return all.filter((a) => a.studentId != null && Number(a.studentId) === sid);
  }, [student?.id]) || [];

  // Assignments for this student's class AND enrolled subjects ONLY
  const assignments = useLiveQuery(async () => {
    if (student?.schoolData?.classId == null) return [];
    const targetCid = Number(student.schoolData.classId);
    const all = await db.assignments.toArray();
    const list = all
      .filter((a) => a.classId != null && Number(a.classId) === targetCid)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    const enrolledSubjects = (student.schoolData?.assignedSubjects || [])
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (enrolledSubjects.length === 0) return list;
    const allowedSet = new Set(enrolledSubjects);
    return list.filter((a) => !a.subject || allowedSet.has(a.subject.trim().toLowerCase()));
  }, [student?.schoolData?.classId, (student?.schoolData?.assignedSubjects || []).join('|')]) || [];

  // Strictly THIS student's submissions ONLY — never another student's answers or grades
  const mySubmissions = useLiveQuery(async () => {
    if (!student?.id) return [];
    const sid = Number(student.id);
    const all = await db.assignmentSubmissions.toArray();
    return all.filter((s) => s.studentId != null && Number(s.studentId) === sid);
  }, [student?.id]) || [];

  const [submittingFor, setSubmittingFor] = useState<Assignment | null>(null);
  const [answerText, setAnswerText] = useState('');
  const [attachments, setAttachments] = useState<AssignmentAttachment[]>([]);
  const [uploadError, setUploadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [submitToast, setSubmitToast] = useState('');
  const [syncStatus, setSyncStatus] = useState<{
    online: boolean;
    offline?: boolean;
    noBackend?: boolean;
    syncing: boolean;
    lastSyncedAt: string | null;
    error?: string;
    authRequired?: boolean;
  }>({
    online: getSyncStatus().state !== 'offline',
    syncing: true,
    lastSyncedAt: null,
  });
  const [lowDataMode] = useState<boolean>(() => getLowDataMode());
  const [revealedImages, setRevealedImages] = useState<Record<string, boolean>>({});

  // Always pull authoritative student profile, class, marks, fees, attendance & assignments immediately on mount
  useEffect(() => {
    if (!activeSchoolId) return;
    let cancelled = false;
    setSyncStatus((prev) => ({ ...prev, syncing: true }));
    void pullCloudTruth({ schoolId: activeSchoolId, forceFull: true }).then((res) => {
      if (cancelled) return;
      void autoLinkStudentAccounts(activeSchoolId);
      const globalOffline = getSyncStatus().state === 'offline';
      setSyncStatus((prev) =>
        res.offline && !globalOffline
          ? { ...prev, syncing: false }
          : {
              online: res.online,
              offline: res.offline,
              noBackend: res.noBackend,
              syncing: false,
              lastSyncedAt: res.syncedAt,
              error: res.error,
              authRequired: res.authRequired,
            }
      );
    });
    return () => {
      cancelled = true;
    };
  }, [activeSchoolId, session?.userId]);

  useEffect(() => {
    return subscribeSyncStatus((globalSync) => {
      if (globalSync.authRequired) {
        setSyncStatus((prev) => ({
          ...prev,
          online: false,
          offline: false,
          noBackend: false,
          syncing: false,
          authRequired: true,
          error: globalSync.lastError || 'Cloud session needed — verify login once.',
        }));
      } else if (globalSync.noBackend) {
        setSyncStatus((prev) => ({
          ...prev,
          online: false,
          offline: false,
          noBackend: true,
          syncing: false,
          authRequired: false,
          error: undefined,
        }));
      } else if (globalSync.state === 'offline') {
        setSyncStatus((prev) => ({
          ...prev,
          online: false,
          offline: true,
          noBackend: false,
          syncing: false,
          error: undefined,
        }));
      } else if (globalSync.state === 'syncing') {
        setSyncStatus((prev) => ({
          ...prev,
          syncing: true,
        }));
      } else if (globalSync.state === 'online') {
        setSyncStatus((prev) => ({
          ...prev,
          online: !globalSync.lastError,
          offline: false,
          noBackend: false,
          syncing: false,
          lastSyncedAt: globalSync.lastSyncedAt || prev.lastSyncedAt,
          error: globalSync.lastError || undefined,
          authRequired: false,
        }));
      }
    });
  }, []);

  useEffect(() => {
    if (!activeSchoolId) return;
    const stop = startLiveAssignmentSync({
      schoolId: activeSchoolId,
      classId: student?.schoolData?.classId,
      studentId: student?.id,
      intervalMs: 20000,
      onSync: (res) => {
        setSyncStatus((prev) => {
          const globalOffline = getSyncStatus().state === 'offline';
          // Do not flash Offline Cache on a single transient pull timeout while global D1 is online
          if (res.offline && !globalOffline) {
            return { ...prev, syncing: false };
          }
          return {
            online: res.online,
            offline: res.offline,
            noBackend: res.noBackend,
            syncing: prev.syncing && !student ? prev.syncing : false,
            lastSyncedAt: res.online ? res.syncedAt : prev.lastSyncedAt,
            error: res.error,
            authRequired: res.authRequired,
          };
        });
      },
    });
    return stop;
  }, [activeSchoolId, student?.schoolData?.classId, student?.id]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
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
          entityType: 'submission',
          entityId: submittingFor?.syncId || String(submittingFor?.id || ''),
        });
        const inlinePreview = file.type.startsWith('image/') && file.size <= 350 * 1024 && !lowDataMode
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
    setAttachments((p) => [...p, ...loaded]);
    e.target.value = '';
  };

  const handleSubmitAnswer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!submittingFor?.id || !student?.id) return;
    if (!answerText.trim() && attachments.length === 0) {
      setUploadError('Please write your answer or attach a file/photo before submitting.');
      return;
    }

    setSaving(true);
    try {
      const existing = mySubmissions.find((s) => s.assignmentId === submittingFor.id);
      const now = new Date().toISOString();

      // Ensure parent assignment has a stable syncId (for legacy local-only records)
      let assignmentSyncId = submittingFor.syncId;
      if (!assignmentSyncId) {
        assignmentSyncId = generateSyncId('asg');
        await db.assignments.update(submittingFor.id, {
          syncId: assignmentSyncId,
          updatedAt: now,
        });
      }

      const subSyncId = existing?.syncId || generateSyncId('sub');
      const dueCutoff = submittingFor.dueDate ? `${submittingFor.dueDate.slice(0, 10)}T23:59:59.999Z` : '';
      const isLateOffline = Boolean(dueCutoff && now > dueCutoff);
      const savedSub: AssignmentSubmission = {
        ...(existing || {}),
        syncId: subSyncId,
        schoolId: activeSchoolId,
        assignmentId: submittingFor.id,
        assignmentSyncId,
        studentId: student.id,
        studentUserId: session?.userId,
        studentName: student.fullName,
        classId: submittingFor.classId,
        answerText: answerText.trim(),
        attachments,
        submittedAt: now,
        deviceTime: now,
        isLateOffline,
        maxScore: submittingFor.maxScore,
        updatedAt: now,
      };

      if (existing?.id) {
        await db.assignmentSubmissions.put({ ...savedSub, id: existing.id });
      } else {
        const newSubId = await db.assignmentSubmissions.add(savedSub);
        savedSub.id = newSubId;
      }

      // Push privately and await D1 confirmation
      const pushRes = await pushSubmissionToCloudDetailed(savedSub, assignmentSyncId);
      if (pushRes.status === 'error') {
        setUploadError(
          pushRes.error || 'Could not deliver your answer to the server. Your draft is saved locally—please try again.'
        );
        return;
      }

      setSubmittingFor(null);
      setAnswerText('');
      setAttachments([]);
      setUploadError('');
      setSubmitToast(
        pushRes.status === 'saved'
          ? 'Your answer was sent privately and saved to D1 for your teacher!'
          : 'Offline: your answer is saved and queued to send privately when back online.'
      );
      setTimeout(() => setSubmitToast(''), 6000);
    } finally {
      setSaving(false);
    }
  };

  if (!student) {
    return (
      <div className="p-6 sm:p-10 text-center max-w-lg mx-auto space-y-4">
        <GraduationCap className="w-16 h-16 mx-auto text-primary/70" />
        <h2 className="text-xl font-black text-gray-900 dark:text-white">
          {syncStatus.syncing ? 'Syncing Your Student Portal...' : 'Student Record Not Found Yet'}
        </h2>
        <p className="text-sm text-gray-600 dark:text-slate-300">
          {syncStatus.syncing
            ? 'Loading your profile, class, marks, fees, and assignments from the cloud database...'
            : syncStatus.authRequired
              ? 'Your cloud session needs verification. Tap Verify Login in the top header or sign in once to sync your live student record.'
              : syncStatus.noBackend
                ? 'Connected to internet, but no Cloudflare Worker D1 backend is mounted at this URL yet.'
                : syncStatus.offline
                  ? 'No network connection detected right now. Your device is retrying automatically every 20 seconds.'
                  : syncStatus.error
                    ? `Cloud sync notice: ${syncStatus.error}`
                    : 'No student profile matched this account on the cloud database yet. Your portal updates automatically as soon as your School Administrator links or confirms your profile.'}
        </p>
      </div>
    );
  }

  const marksEntries = Object.entries(student.schoolData?.marks || {});
  const averageMark =
    marksEntries.length > 0
      ? Math.round(marksEntries.reduce((sum, [, val]) => sum + Number(val || 0), 0) / marksEntries.length)
      : null;

  const presentCount = attendanceRecords.filter((a) => a.status === 'Present').length;
  const lateCount = attendanceRecords.filter((a) => a.status === 'Late').length;
  const attendanceRate =
    attendanceRecords.length > 0
      ? Math.round(((presentCount + lateCount * 0.5) / attendanceRecords.length) * 100)
      : 100;

  const expectedFee = studentClass?.feeAmount || settings.standardFeeAmount || 450;
  const feeStatus = computeStudentFeeStatus(fees, expectedFee);
  const totalFeePaid = fees
    .filter((f) => f.reversalStatus !== 'Reversed' && (f.status === 'Paid' || f.status === 'Partial'))
    .reduce((sum, f) => sum + (Number(f.amount) || 0), 0);
  const currency = settings.currency || 'USD';

  return (
    <div className="space-y-6 pb-12">
      <div className="bg-gradient-to-r from-emerald-600 to-teal-700 text-white p-6 rounded-2xl shadow-lg flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <span className="bg-white/20 text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider">
            Student Portal {settings.schoolName ? `• ${settings.schoolName}` : ''}
          </span>
          <h1 className="text-2xl font-black mt-2">Hello, {student.fullName}</h1>
          <p className="text-sm text-emerald-100 mt-1">
            ID: <span className="font-mono font-bold">{student.nationalId}</span>
            {studentClass ? ` • Class: ${studentClass.name}` : ''}
            {studentClass?.assignedTeacherName ? ` • Teacher: ${studentClass.assignedTeacherName}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-xl ${
              syncStatus.authRequired || syncStatus.error
                ? 'bg-rose-500/30 text-white border border-rose-200/40'
                : syncStatus.online
                  ? 'bg-emerald-950/35 text-emerald-100 border border-white/20'
                  : 'bg-amber-500/25 text-amber-100 border border-amber-300/30'
            }`}
          >
            {syncStatus.online && !syncStatus.authRequired && !syncStatus.error ? (
              <Wifi className="w-3.5 h-3.5" />
            ) : (
              <WifiOff className="w-3.5 h-3.5" />
            )}
            {syncStatus.syncing
              ? 'Syncing...'
              : syncStatus.authRequired
                ? 'Verify Login'
                : syncStatus.error
                  ? 'Sync Error'
                  : syncStatus.noBackend
                    ? 'Local Preview'
                    : syncStatus.online
                      ? 'D1 Live'
                      : 'Offline Cache'}
          </span>
          <div className="text-xs font-bold bg-white/15 px-3.5 py-2 rounded-xl text-emerald-50">
            {assignments.length} Assignment{assignments.length === 1 ? '' : 's'} &bull; {mySubmissions.length} Submitted
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
          <div className="w-14 h-14 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 rounded-2xl mx-auto flex items-center justify-center mb-3">
            <Award className="w-7 h-7" />
          </div>
          <span className="text-xs text-gray-400 uppercase font-bold block">Subjects / Marks</span>
          <span className="text-2xl font-black text-gray-900 dark:text-white mt-1 block">
            {averageMark !== null
              ? `${averageMark}% Avg`
              : `${student.schoolData?.assignedSubjects?.length || 0} Subject${(student.schoolData?.assignedSubjects?.length || 0) === 1 ? '' : 's'}`}
          </span>
          <span className="text-xs text-slate-500 mt-1 block">
            {marksEntries.length > 0
              ? `${marksEntries.length} graded subject${marksEntries.length === 1 ? '' : 's'}`
              : 'No graded marks yet'}
          </span>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
          <div className="w-14 h-14 bg-blue-50 dark:bg-blue-500/10 text-blue-600 rounded-2xl mx-auto flex items-center justify-center mb-3">
            <BookOpen className="w-7 h-7" />
          </div>
          <span className="text-xs text-gray-400 uppercase font-bold block">My Attendance Rate</span>
          <span className="text-2xl font-black text-gray-900 dark:text-white mt-1 block">
            {attendanceRecords.length > 0 ? `${attendanceRate}%` : 'No logs yet'}
          </span>
          <span className="text-xs text-slate-500 mt-1 block">
            {attendanceRecords.length > 0
              ? `${presentCount} present out of ${attendanceRecords.length} day${attendanceRecords.length === 1 ? '' : 's'}`
              : 'Attendance records appear once marked'}
          </span>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
          <div className={`w-14 h-14 rounded-2xl mx-auto flex items-center justify-center mb-3 ${
            feeStatus === 'Paid'
              ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600'
              : feeStatus === 'Part Paid'
                ? 'bg-amber-50 dark:bg-amber-500/10 text-amber-600'
                : 'bg-rose-50 dark:bg-rose-500/10 text-rose-600'
          }`}>
            <DollarSign className="w-7 h-7" />
          </div>
          <span className="text-xs text-gray-400 uppercase font-bold block">Fee Status</span>
          <span className={`text-2xl font-black mt-1 block ${
            feeStatus === 'Paid'
              ? 'text-emerald-600 dark:text-emerald-400'
              : feeStatus === 'Part Paid'
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-gray-900 dark:text-white'
          }`}>{feeStatus}</span>
          <span className="text-xs text-slate-500 mt-1 block">
            {currency} {totalFeePaid.toFixed(0)} paid / {currency} {expectedFee.toFixed(0)}
          </span>
          {(() => {
            const latestPaid = fees
              .filter((f) => f.reversalStatus !== 'Reversed' && (f.status === 'Paid' || f.status === 'Partial'))
              .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))[0];
            if (!latestPaid) return null;
            return (
              <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 mt-1.5 block">
                {latestPaid.termOrMonth ? `${latestPaid.termOrMonth} — ` : ''}
                {latestPaid.receiptNumber ? `Receipt #${latestPaid.receiptNumber}` : 'Cleared in Ledger'}
              </span>
            );
          })()}
        </div>
      </div>

      {/* My Subjects & Assigned Teachers (Class Periods) */}
      {(() => {
        const classSubjectTeachers = studentClass?.subjectTeachers || [];
        const enrolledList = student.schoolData?.assignedSubjects || [];
        const subjectNames =
          enrolledList.length > 0
            ? enrolledList
            : classSubjectTeachers.map((st) => st.subject).filter(Boolean);
        if (subjectNames.length === 0) return null;
        return (
          <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-bold text-lg text-gray-900 dark:text-white flex items-center gap-2">
                <BookOpen className="w-5 h-5 text-emerald-600" /> My Subjects &amp; Assigned Teachers
              </h3>
              {studentClass && (
                <span className="text-xs font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-1 rounded-full">
                  {studentClass.name} &bull; {subjectNames.length} Subject{subjectNames.length === 1 ? '' : 's'}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {subjectNames.map((subjName) => {
                const match = classSubjectTeachers.find(
                  (st) => st.subject.trim().toLowerCase() === subjName.trim().toLowerCase()
                );
                const teacherLabel =
                  match?.teacherName || studentClass?.assignedTeacherName || 'Assigned Teacher';
                const periodTitle =
                  match?.periodLabel ||
                  (studentClass ? `${studentClass.name} • ${subjName} Period` : `${subjName} Period`);
                return (
                  <div
                    key={subjName}
                    className="p-3.5 rounded-xl bg-emerald-50/50 dark:bg-slate-800/70 border border-emerald-100 dark:border-slate-700 space-y-1"
                  >
                    <div className="text-[11px] font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                      {periodTitle}
                    </div>
                    <div className="font-black text-sm text-gray-900 dark:text-white">{subjName}</div>
                    <div className="text-xs text-slate-600 dark:text-slate-300">
                      Teacher: <strong>{teacherLabel}</strong>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}

      {/* Private Subject Results & Grades */}
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm">
        <h3 className="font-bold text-lg text-gray-900 dark:text-white mb-4 flex items-center gap-2">
          <Calendar className="w-5 h-5 text-emerald-600" /> My Subject Results &amp; Grades
        </h3>
        {student.schoolData?.marks && Object.keys(student.schoolData.marks).length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {Object.entries(student.schoolData.marks).map(([subject, score]) => (
              <div key={subject} className="p-4 bg-gray-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 flex justify-between items-center">
                <span className="font-bold text-gray-800 dark:text-white">{subject}</span>
                <span className="text-lg font-black text-emerald-600 dark:text-emerald-400">{score}%</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-gray-500 italic">No published marks available yet.</p>
        )}
      </div>

      {/* Combined Class Performance Note (NO peer individual marks shown) */}
      {studentClass?.classPerformanceNote && (
        <div className="bg-blue-50 dark:bg-cyan-950/30 border border-blue-200 dark:border-cyan-800/40 p-5 rounded-2xl space-y-2">
          <h3 className="font-black text-base text-[#0056b3] dark:text-cyan-300 flex items-center gap-2">
            <MessageSquare className="w-5 h-5" /> Combined Class Performance Summary ({studentClass.name})
          </h3>
          <p className="text-sm text-[#111111] dark:text-slate-200 whitespace-pre-wrap">{studentClass.classPerformanceNote}</p>
          {studentClass.classPerformanceUpdatedBy && (
            <p className="text-xs text-slate-500">
              Written by {studentClass.classPerformanceUpdatedBy}
              {studentClass.classPerformanceUpdatedAt
                ? ` • ${new Date(studentClass.classPerformanceUpdatedAt).toLocaleDateString()}`
                : ''}
            </p>
          )}
        </div>
      )}

      {/* Assignments & Private Answer Upload */}
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-bold text-lg text-gray-900 dark:text-white flex items-center gap-2">
            <FileText className="w-5 h-5 text-primary" /> My Class Assignments
          </h3>
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-bold ${
                syncStatus.authRequired || syncStatus.error
                  ? 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/30 dark:border-rose-800 dark:text-rose-300'
                  : syncStatus.online
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/30 dark:border-emerald-800 dark:text-emerald-300'
                    : 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/30 dark:border-amber-800 dark:text-amber-300'
              }`}
              title={
                syncStatus.authRequired
                  ? 'Session expired — sign in again to sync.'
                  : syncStatus.error
                    ? syncStatus.error
                    : syncStatus.lastSyncedAt
                      ? `Last synced ${new Date(syncStatus.lastSyncedAt).toLocaleTimeString()}`
                      : undefined
              }
            >
              {syncStatus.online && !syncStatus.authRequired && !syncStatus.error ? (
                <Wifi className="w-3 h-3" />
              ) : (
                <WifiOff className="w-3 h-3" />
              )}
              {syncStatus.authRequired
                ? 'Verify Login'
                : syncStatus.error
                  ? 'Sync Error'
                  : syncStatus.noBackend
                    ? 'Local Preview'
                    : syncStatus.online
                      ? 'D1 Live'
                      : 'Offline Cache'}
            </span>
          </div>
        </div>

        {submitToast && (
          <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-sm font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{submitToast}</span>
          </div>
        )}

        {assignments.length === 0 ? (
          <p className="text-sm text-slate-500 italic">No assignments have been posted for your class yet.</p>
        ) : (
          <div className="space-y-4">
            {assignments.map((a) => {
              const mySub = mySubmissions.find((s) => s.assignmentId === a.id);
              const subMax = mySub?.maxScore || a.maxScore || 100;
              const subPct =
                mySub?.score !== undefined ? Math.round((mySub.score / subMax) * 100) : null;
              const openSubmission = () => {
                setSubmittingFor(a);
                setAnswerText(mySub?.answerText || '');
                setAttachments(mySub?.attachments || []);
                setUploadError('');
              };
              return (
                <div
                  key={a.id}
                  onClick={openSubmission}
                  className="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 hover:border-primary/50 hover:shadow-sm transition-all space-y-3 cursor-pointer"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2 mb-1">
                        <span className="text-[10px] font-extrabold uppercase text-primary">{a.subject}</span>
                        {mySub ? (
                          subPct !== null ? (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[10px] font-black">
                              Graded: {subPct}% ({mySub.grade})
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 dark:bg-blue-500/20 dark:text-blue-300 text-[10px] font-black">
                              Submitted &bull; Awaiting Grading
                            </span>
                          )
                        ) : (
                          <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-[10px] font-black">
                            Not Submitted
                          </span>
                        )}
                      </div>
                      <h4 className="font-black text-base text-[#111111] dark:text-white">{a.title}</h4>
                      <p className="text-xs text-slate-500">
                        {a.subject} Teacher: <strong className="text-slate-700 dark:text-slate-300">{a.teacherName}</strong> &bull; Due {a.dueDate} &bull; Out of {a.maxScore}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openSubmission();
                      }}
                      className="min-h-[38px] px-4 rounded-xl bg-primary text-white text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" /> {mySub ? 'Update My Answer' : 'Click to Answer'}
                    </button>
                  </div>

                  {a.instructions && (
                    <p className="text-sm text-slate-700 dark:text-slate-300 whitespace-pre-wrap">{a.instructions}</p>
                  )}

                  {a.attachments.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {a.attachments.map((att, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            downloadAttachment(att);
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-bold hover:border-primary cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5 text-primary" />
                          <span>{att.name}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {mySub && (
                    <div className="p-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/40 space-y-1.5">
                      <p className="text-xs font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5 flex-wrap">
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Submitted privately on {new Date(mySub.deviceTime || mySub.submittedAt).toLocaleString()}</span>
                        {mySub.serverTime && (
                          <span className="text-[11px] font-medium text-emerald-700/80 dark:text-emerald-400/80">
                            (Server received: {new Date(mySub.serverTime).toLocaleString()})
                          </span>
                        )}
                        {mySub.isLateOffline && (
                          <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-black">
                            Late Offline Sync
                          </span>
                        )}
                      </p>
                      {mySub.score !== undefined && subPct !== null ? (
                        <p className="text-sm font-black text-emerald-900 dark:text-emerald-200">
                          My Grade: {mySub.score}/{subMax} &mdash; {subPct}% (Grade {mySub.grade})
                        </p>
                      ) : (
                        <p className="text-xs text-slate-600 dark:text-slate-400">Waiting for your teacher to grade this privately.</p>
                      )}
                      {mySub.feedback && (
                        <p className="text-xs italic text-slate-700 dark:text-slate-300">Teacher comment: {mySub.feedback}</p>
                      )}
                      {mySub.attachments.length > 0 && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {mySub.attachments.map((att, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                downloadAttachment(att);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white dark:bg-slate-900 border text-[11px] font-bold cursor-pointer"
                            >
                              <Download className="w-3 h-3 text-emerald-600" /> {att.name}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Read & Answer Assignment Modal */}
      {submittingFor && (() => {
        const existingSub = mySubmissions.find((s) => s.assignmentId === submittingFor.id);
        const existingMax = existingSub?.maxScore || submittingFor.maxScore || 100;
        const existingPct =
          existingSub?.score !== undefined ? Math.round((existingSub.score / existingMax) * 100) : null;

        return (
          <div className="fixed inset-0 bg-black/60 z-[70] flex items-center justify-center p-3" onClick={() => setSubmittingFor(null)}>
            <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
              <div className="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
                <div>
                  <span className="text-[10px] font-black uppercase tracking-wider text-primary">
                    {submittingFor.subject}
                  </span>
                  <h3 className="text-lg sm:text-xl font-black text-[#111111] dark:text-white mt-0.5">
                    {submittingFor.title}
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    By {submittingFor.teacherName} &bull; Due {submittingFor.dueDate} &bull; Out of {submittingFor.maxScore} marks
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSubmittingFor(null)}
                  className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-5 overflow-y-auto space-y-5">
                {/* Full Assignment Instructions */}
                <div className="space-y-1.5">
                  <h4 className="text-xs font-black uppercase tracking-wider text-slate-500">
                    Assignment Instructions &amp; Questions
                  </h4>
                  {submittingFor.instructions ? (
                    <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-sm text-[#111111] dark:text-slate-100 whitespace-pre-wrap leading-relaxed">
                      {submittingFor.instructions}
                    </div>
                  ) : (
                    <p className="text-xs italic text-slate-400">
                      See attached documents below for instructions.
                    </p>
                  )}
                </div>

                {/* Teacher Attachments with Inline Image Previews */}
                {submittingFor.attachments.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-xs font-black uppercase tracking-wider text-slate-500 flex items-center gap-1">
                      <Paperclip className="w-3.5 h-3.5" /> Teacher Materials ({submittingFor.attachments.length})
                    </h4>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {submittingFor.attachments.map((att, idx) => {
                        const imgSrc = att.dataUrl || (att.r2Key ? getR2FileUrl(att.r2Key) : undefined);
                        const imgKey = `${submittingFor.id || 'asg'}-${idx}`;
                        const showImage = Boolean(att.type?.startsWith('image/') && imgSrc && (!lowDataMode || revealedImages[imgKey]));
                        return (
                        <div
                          key={idx}
                          className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 overflow-hidden flex flex-col"
                        >
                          {showImage && (
                            <img
                              src={imgSrc}
                              alt={att.name}
                              className="w-full max-h-48 object-contain bg-slate-100 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-700"
                            />
                          )}
                          {att.type?.startsWith('image/') && imgSrc && lowDataMode && !revealedImages[imgKey] && (
                            <button
                              type="button"
                              onClick={() => setRevealedImages((prev) => ({ ...prev, [imgKey]: true }))}
                              className="px-3 py-2 text-[11px] font-bold text-primary border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 cursor-pointer"
                            >
                              Low-Data Mode: Tap to preview image
                            </button>
                          )}
                          <div className="p-2.5 flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs font-bold text-[#111111] dark:text-white truncate">{att.name}</p>
                              <p className="text-[10px] text-slate-400">{formatFileSize(att.size)}</p>
                            </div>
                            <button
                              type="button"
                              onClick={() => downloadAttachment(att)}
                              className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-bold text-primary flex items-center gap-1 hover:border-primary cursor-pointer shrink-0"
                            >
                              <Download className="w-3 h-3" /> Download
                            </button>
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Existing Private Grade Readout (if graded) */}
                {existingSub && existingSub.score !== undefined && existingPct !== null && (
                  <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 space-y-1">
                    <p className="text-xs font-black uppercase tracking-wider text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4" /> Graded Privately by {existingSub.gradedBy || 'Your Teacher'}
                    </p>
                    <p className="text-lg font-black text-emerald-900 dark:text-emerald-100">
                      {existingSub.score}/{existingMax} &mdash; {existingPct}% (Grade {existingSub.grade})
                    </p>
                    {existingSub.feedback && (
                      <p className="text-xs italic text-emerald-800 dark:text-emerald-200">
                        Teacher feedback: {existingSub.feedback}
                      </p>
                    )}
                  </div>
                )}

                {/* Private Answer Form */}
                <form id="student-answer-form" onSubmit={handleSubmitAnswer} className="space-y-4 pt-3 border-t border-slate-200 dark:border-slate-800">
                  <p className="text-xs font-semibold text-blue-800 dark:text-cyan-300 bg-blue-50 dark:bg-cyan-500/10 border border-blue-200 dark:border-cyan-500/30 rounded-xl p-3 flex items-start gap-2">
                    <Lock className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>
                      Private submission: only your teacher, school admin, linked parent, and you can view your answers and grade. Classmates never see your work.
                    </span>
                  </p>
                  <div>
                    <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Your Written Answer</label>
                    <textarea
                      rows={5}
                      value={answerText}
                      onChange={(e) => setAnswerText(e.target.value)}
                      className="input-field"
                      placeholder="Type your complete answer here..."
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold uppercase text-slate-500 mb-1">
                      Attach Work (PDF, DOC, DOCX, TXT, Photos / Screenshots — max 4 MB each)
                    </label>
                    <label className="flex items-center justify-center gap-2 p-3 border-2 border-dashed border-slate-300 dark:border-slate-700 rounded-xl cursor-pointer hover:border-primary text-sm font-bold text-primary">
                      <Upload className="w-4 h-4" /> Attach File(s) or Photo
                      <input type="file" multiple accept=".pdf,.doc,.docx,.txt,image/*" className="hidden" onChange={(e) => void handleFileChange(e)} />
                    </label>
                    {uploadError && <p className="text-xs font-bold text-red-600 mt-1">{uploadError}</p>}
                    {attachments.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-3">
                        {attachments.map((att, idx) => (
                          <div
                            key={idx}
                            className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 overflow-hidden"
                          >
                            {att.type?.startsWith('image/') && att.dataUrl && (
                              <img
                                src={att.dataUrl}
                                alt={att.name}
                                className="w-full max-h-36 object-contain bg-slate-100 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-700"
                              />
                            )}
                            <div className="p-2 flex items-center justify-between gap-2 text-xs font-bold">
                              <span className="truncate">{att.name} ({formatFileSize(att.size)})</span>
                              <button
                                type="button"
                                onClick={() => setAttachments((p) => p.filter((_, i) => i !== idx))}
                                className="p-1 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 rounded cursor-pointer shrink-0"
                                title="Remove attachment"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </form>
              </div>

              <div className="p-4 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2 bg-slate-50/70 dark:bg-slate-900">
                <button
                  type="button"
                  onClick={() => setSubmittingFor(null)}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-sm cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  form="student-answer-form"
                  disabled={saving}
                  className="px-5 py-2 rounded-xl bg-emerald-600 text-white font-extrabold text-sm cursor-pointer disabled:opacity-60 hover:bg-emerald-700"
                >
                  {saving ? 'Sending Privately...' : existingSub ? 'Update My Answer' : 'Submit Answer Privately'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
