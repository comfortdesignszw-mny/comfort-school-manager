import React, { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession } from '../db';
import { useCloudSettings } from '../hooks/useCloudSettings';
import {
  Users,
  FileText,
  CheckCircle,
  Clock,
  AlertCircle,
  Upload,
  DollarSign,
  Download,
  Paperclip,
  CalendarCheck,
  X,
  BookOpen,
  Wifi,
  WifiOff,
  RefreshCw,
} from 'lucide-react';
import {
  computeStudentFeeStatus,
  downloadAttachment,
  formatFileSize,
  readFileAsAttachment,
  validateAttachmentFile,
} from '../utils/grading';
import { pullCloudTruth } from '../services/cloudSyncService';
import { startLiveAssignmentSync } from '../services/assignmentSyncService';
import { subscribeSyncStatus } from '../services/syncService';

export default function ParentPortal() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const schoolRecord = useLiveQuery(() => db.schools.get(activeSchoolId), [activeSchoolId]);
  const settings = useCloudSettings(activeSchoolId);
  const currency = schoolRecord?.currency || settings.currency || 'USD';
  const standardFee = schoolRecord?.standardFeeAmount ?? settings.standardFeeAmount ?? 450;

  const [selectedChildId, setSelectedChildId] = useState<number | null>(null);
  const [syncStatus, setSyncStatus] = useState<{
    online: boolean;
    offline?: boolean;
    noBackend?: boolean;
    syncing: boolean;
    lastSyncedAt: string | null;
    authRequired?: boolean;
    error?: string;
  }>({
    online: typeof navigator !== 'undefined' ? navigator.onLine : true,
    syncing: true,
    lastSyncedAt: null,
  });

  useEffect(() => {
    if (!activeSchoolId) return;
    let cancelled = false;
    setSyncStatus((prev) => ({ ...prev, syncing: true }));
    void pullCloudTruth({ schoolId: activeSchoolId, forceFull: true }).then((res) => {
      if (cancelled) return;
      setSyncStatus({
        online: res.online,
        offline: res.offline,
        noBackend: res.noBackend,
        syncing: false,
        lastSyncedAt: res.syncedAt,
        authRequired: res.authRequired,
        error: res.error,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [activeSchoolId, session?.userId]);

  useEffect(() => {
    return subscribeSyncStatus((globalSync) => {
      if (globalSync.authRequired) {
        setSyncStatus((prev) => ({ ...prev, online: false, syncing: false, authRequired: true, error: globalSync.lastError || undefined }));
      } else if (globalSync.noBackend) {
        setSyncStatus((prev) => ({ ...prev, online: false, noBackend: true, syncing: false, authRequired: false }));
      } else if (globalSync.state === 'offline') {
        setSyncStatus((prev) => ({ ...prev, online: false, offline: true, syncing: false }));
      } else if (globalSync.state === 'online') {
        setSyncStatus((prev) => ({
          ...prev,
          online: !globalSync.lastError,
          offline: false,
          noBackend: false,
          syncing: false,
          authRequired: false,
          lastSyncedAt: globalSync.lastSyncedAt || prev.lastSyncedAt,
          error: globalSync.lastError || undefined,
        }));
      }
    });
  }, []);

  // Fetch students strictly linked to parent (admins previewing get up to 3 school students)
  const students = useLiveQuery(async () => {
    if (!session) return [];
    const all = await db.students.toArray();
    const scoped = all.filter((s) => !s.schoolId || s.schoolId === activeSchoolId);
    if (session.role === 'Parent' && session.userId) {
      const user = await db.users.get(session.userId);
      if (user?.linkedStudentIds && user.linkedStudentIds.length > 0) {
        return scoped.filter((s) => s.id !== undefined && user.linkedStudentIds!.includes(s.id));
      }
      return [];
    }
    return scoped.slice(0, 3);
  }, [session?.userId, session?.role, activeSchoolId]) || [];

  const currentChild = students.find((s) => s.id === selectedChildId) || students[0];

  useEffect(() => {
    if (!activeSchoolId) return;
    return startLiveAssignmentSync({
      schoolId: activeSchoolId,
      classId: currentChild?.schoolData?.classId,
      studentId: currentChild?.id,
      intervalMs: 2500,
      onSync: (res) => {
        setSyncStatus((prev) => ({
          online: res.online,
          offline: res.offline,
          noBackend: res.noBackend,
          syncing: false,
          lastSyncedAt: res.online ? res.syncedAt : prev.lastSyncedAt,
          authRequired: res.authRequired,
          error: res.error,
        }));
      },
    });
  }, [activeSchoolId, currentChild?.schoolData?.classId, currentChild?.id]);

  const handleManualRefresh = async () => {
    setSyncStatus((prev) => ({ ...prev, syncing: true, error: undefined }));
    const res = await pullCloudTruth({ schoolId: activeSchoolId, forceFull: true });
    setSyncStatus({
      online: res.online,
      offline: res.offline,
      noBackend: res.noBackend,
      syncing: false,
      lastSyncedAt: res.syncedAt,
      authRequired: res.authRequired,
      error: res.error,
    });
  };

  const childClass = useLiveQuery(async () => {
    if (!currentChild?.schoolData?.classId) return undefined;
    return db.classes.get(currentChild.schoolData.classId);
  }, [currentChild?.schoolData?.classId]);

  const fees = useLiveQuery(async () => {
    if (!currentChild?.id) return [];
    const rows = await db.fees.where('studentId').equals(currentChild.id).toArray();
    return rows.filter((r) => !r.schoolId || r.schoolId === activeSchoolId);
  }, [currentChild?.id, activeSchoolId]) || [];

  const proofs = useLiveQuery(async () => {
    if (!currentChild?.id) return [];
    const rows = await db.paymentProofs.where('studentId').equals(currentChild.id).toArray();
    return rows.filter((r) => !r.schoolId || r.schoolId === activeSchoolId);
  }, [currentChild?.id, activeSchoolId]) || [];

  const attendanceRecords = useLiveQuery(async () => {
    if (!currentChild?.id) return [];
    const rows = await db.attendance.where('studentId').equals(currentChild.id).toArray();
    return rows.filter((r) => !r.schoolId || r.schoolId === activeSchoolId);
  }, [currentChild?.id, activeSchoolId]) || [];

  // Strictly scoped to this child & active school only
  const submissions = useLiveQuery(async () => {
    if (!currentChild?.id) return [];
    const rows = await db.assignmentSubmissions.where('studentId').equals(currentChild.id).toArray();
    return rows.filter((r) => !r.schoolId || r.schoolId === activeSchoolId);
  }, [currentChild?.id, activeSchoolId]) || [];

  const assignments = useLiveQuery(async () => {
    if (!currentChild?.schoolData?.classId) return [];
    const rows = await db.assignments.where('classId').equals(currentChild.schoolData.classId).toArray();
    return rows.filter((r) => !r.schoolId || r.schoolId === activeSchoolId);
  }, [currentChild?.schoolData?.classId, activeSchoolId]) || [];

  const assignmentMap = useMemo(() => {
    const m = new Map<number, { title: string; subject: string }>();
    assignments.forEach((a) => {
      if (a.id !== undefined) m.set(a.id, { title: a.title, subject: a.subject });
    });
    return m;
  }, [assignments]);

  const attendanceStats = useMemo(() => {
    const total = attendanceRecords.length;
    if (total === 0) return { rate: null as number | null, present: 0, late: 0, absent: 0, total: 0 };
    const present = attendanceRecords.filter((a) => a.status === 'Present').length;
    const late = attendanceRecords.filter((a) => a.status === 'Late').length;
    const absent = attendanceRecords.filter((a) => a.status === 'Absent').length;
    const rate = Math.round(((present + late * 0.5) / total) * 100);
    return { rate, present, late, absent, total };
  }, [attendanceRecords]);

  const expectedFee = childClass?.feeAmount ?? standardFee;
  const overallFeeStatus = useMemo(
    () => computeStudentFeeStatus(fees, expectedFee),
    [fees, expectedFee]
  );

  // Payment proof form state
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<'EcoCash' | 'BankTransfer' | 'Cash'>('EcoCash');
  const [reference, setReference] = useState('');
  const [slipImage, setSlipImage] = useState('');
  const [slipFileName, setSlipFileName] = useState('');
  const [slipFileSize, setSlipFileSize] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [successMsg, setSuccessMsg] = useState('');

  const handleSlipUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setUploadError('');
    const file = e.target.files?.[0];
    if (!file) return;
    const err = validateAttachmentFile(file);
    if (err) {
      setUploadError(err);
      return;
    }
    try {
      const att = await readFileAsAttachment(file);
      setSlipImage(att.dataUrl);
      setSlipFileName(att.name);
      setSlipFileSize(att.size);
    } catch {
      setUploadError('Could not read the selected file. Please try another image or PDF.');
    }
  };

  const clearSlip = () => {
    setSlipImage('');
    setSlipFileName('');
    setSlipFileSize(0);
    setUploadError('');
  };

  const handlePaymentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentChild?.id) return;
    setUploadError('');
    setSubmitting(true);
    try {
      await db.paymentProofs.add({
        schoolId: currentChild.schoolId || activeSchoolId,
        studentId: currentChild.id,
        studentName: currentChild.fullName,
        amount: Number(amount),
        method,
        reference: reference.trim(),
        slipImage: slipImage || undefined,
        slipFileName: slipFileName || undefined,
        status: 'Pending',
        date: new Date().toISOString().split('T')[0],
        submittedBy: session?.fullName || 'Parent',
      });
      setSuccessMsg('Payment proof and attachment submitted to the Bursar for verification.');
      setAmount('');
      setReference('');
      clearSlip();
      setTimeout(() => setSuccessMsg(''), 6000);
    } catch (err) {
      console.error(err);
      setUploadError('Failed to submit payment proof. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  if (students.length === 0) {
    return (
      <div className="p-8 text-center bg-white dark:bg-slate-900 rounded-2xl border border-gray-200 dark:border-slate-800 max-w-xl mx-auto mt-8 space-y-4">
        <Users className="w-16 h-16 mx-auto text-gray-400" />
        <h2 className="text-xl font-bold text-gray-800 dark:text-white">
          {syncStatus.syncing ? 'Syncing Linked Children from Cloud...' : 'No Linked Children Found'}
        </h2>
        <p className="text-sm text-gray-500">
          {syncStatus.syncing
            ? 'Loading linked student records, marks, attendance, and fees from D1...'
            : syncStatus.authRequired
              ? 'Verify your cloud login once from the top header to load linked student records.'
              : 'Your parent account has no students linked yet. Please contact your school administrator to link your child’s record, or tap Sync Now.'}
        </p>
        <button
          type="button"
          onClick={() => void handleManualRefresh()}
          disabled={syncStatus.syncing}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-white text-xs font-extrabold cursor-pointer disabled:opacity-60"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncStatus.syncing ? 'animate-spin' : ''}`} />
          {syncStatus.syncing ? 'Syncing...' : 'Sync Now'}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="bg-gradient-to-r from-primary to-blue-700 text-white p-6 rounded-2xl shadow-lg flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <span className="bg-white/20 text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider">Parent Portal</span>
          <h1 className="text-2xl font-black mt-2">Welcome, {session?.fullName || 'Parent'}</h1>
          <p className="text-sm text-blue-100 mt-1">
            Monitor your child’s details, attendance, academic performance, and upload proof of fees paid.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-xl border ${
              syncStatus.online && !syncStatus.authRequired && !syncStatus.error
                ? 'bg-emerald-950/30 text-emerald-100 border-white/20'
                : 'bg-amber-500/25 text-amber-100 border-amber-300/30'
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
          <button
            type="button"
            onClick={() => void handleManualRefresh()}
            disabled={syncStatus.syncing}
            className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-white cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncStatus.syncing ? 'animate-spin' : ''}`} />
            Refresh
          </button>

          {students.length > 1 && (
            <div className="flex flex-wrap gap-2 bg-black/20 p-1.5 rounded-xl">
              {students.map((child) => (
                <button
                  key={child.id}
                  onClick={() => setSelectedChildId(child.id!)}
                  className={`px-4 py-2 rounded-lg text-sm font-bold transition-all cursor-pointer ${
                    currentChild?.id === child.id ? 'bg-white text-primary shadow' : 'text-white hover:bg-white/10'
                  }`}
                >
                  {child.fullName}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {currentChild && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Left Column: Child Details & Upload Payment Proof */}
          <div className="lg:col-span-1 space-y-6">
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
              <div className="w-24 h-24 rounded-full mx-auto mb-4 bg-gray-100 dark:bg-slate-800 flex items-center justify-center border-4 border-primary/20 overflow-hidden">
                {currentChild.profilePhoto ? (
                  <img src={currentChild.profilePhoto} alt={currentChild.fullName} className="w-full h-full object-cover" />
                ) : (
                  <span className="text-3xl font-black text-primary">{currentChild.fullName.charAt(0)}</span>
                )}
              </div>
              <h2 className="text-xl font-black text-gray-900 dark:text-white">{currentChild.fullName}</h2>
              <p className="text-xs text-gray-500 font-mono mt-1">{currentChild.nationalId}</p>
              <p className="text-xs font-bold text-primary dark:text-cyan-400 mt-1">
                {childClass?.name || 'Class not assigned'}
              </p>
              {childClass?.assignedTeacherName && (
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Class Teacher: <strong className="text-gray-700 dark:text-slate-200">{childClass.assignedTeacherName}</strong>
                </p>
              )}

              <div className="mt-5 pt-5 border-t border-gray-100 dark:border-slate-800 grid grid-cols-2 gap-4 text-left">
                <div>
                  <span className="text-[10px] text-gray-400 uppercase font-bold block">Gender</span>
                  <span className="text-sm font-bold text-gray-800 dark:text-gray-200">{currentChild.gender}</span>
                </div>
                <div>
                  <span className="text-[10px] text-gray-400 uppercase font-bold block">Date of Birth</span>
                  <span className="text-sm font-bold text-gray-800 dark:text-gray-200">{currentChild.dob || 'N/A'}</span>
                </div>
                <div>
                  <span className="text-[10px] text-gray-400 uppercase font-bold block">Attendance</span>
                  <span className="text-sm font-bold text-gray-800 dark:text-gray-200">
                    {attendanceStats.rate !== null ? `${attendanceStats.rate}%` : 'No logs yet'}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-gray-400 uppercase font-bold block">Fees Status</span>
                  <span
                    className={`inline-block mt-0.5 px-2 py-0.5 rounded-full text-[11px] font-bold ${
                      overallFeeStatus === 'Paid'
                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                        : overallFeeStatus === 'Part Paid'
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                          : 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                    }`}
                  >
                    {overallFeeStatus}
                  </span>
                </div>
              </div>

              {currentChild.physicalAddress && (
                <div className="mt-4 pt-3 border-t border-gray-100 dark:border-slate-800 text-left">
                  <span className="text-[10px] text-gray-400 uppercase font-bold block">Address</span>
                  <span className="text-xs text-gray-600 dark:text-slate-300">{currentChild.physicalAddress}</span>
                </div>
              )}
            </div>

            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm">
              <h3 className="font-bold text-base text-gray-900 dark:text-white mb-2 flex items-center gap-2">
                <Upload className="w-5 h-5 text-primary" /> Upload Fees Paid Proof
              </h3>
              <p className="text-xs text-gray-500 mb-4">
                Enter your payment details and attach a photo, screenshot, or PDF of your bank slip or mobile money confirmation.
              </p>

              {successMsg && (
                <div className="mb-4 p-3 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300 text-xs rounded-lg border border-emerald-200 dark:border-emerald-800 font-medium">
                  {successMsg}
                </div>
              )}

              {uploadError && (
                <div className="mb-4 p-3 bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 text-xs rounded-lg border border-rose-200 dark:border-rose-800 font-medium">
                  {uploadError}
                </div>
              )}

              <form onSubmit={handlePaymentSubmit} className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase mb-1">Payment Method</label>
                  <select value={method} onChange={(e) => setMethod(e.target.value as any)} className="input-field text-sm">
                    <option value="EcoCash">EcoCash Mobile Money</option>
                    <option value="BankTransfer">Bank Transfer / EFT</option>
                    <option value="Cash">Cash Receipt</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase mb-1">Amount ({currency})</label>
                  <input
                    required
                    type="number"
                    step="0.01"
                    min="0.01"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="e.g. 150.00"
                    className="input-field text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase mb-1">Confirmation / Ref Code</label>
                  <input
                    required
                    type="text"
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    placeholder="e.g. ECO20260115..."
                    className="input-field text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase mb-1">
                    Proof Image / Receipt Slip (max 4 MB)
                  </label>
                  <label className="flex flex-col items-center justify-center p-4 border-2 border-dashed border-gray-300 dark:border-slate-700 rounded-xl cursor-pointer hover:border-primary hover:bg-primary/5 transition-colors text-center">
                    <Paperclip className="w-5 h-5 text-primary mb-1" />
                    <span className="text-xs font-bold text-gray-700 dark:text-slate-200">
                      {slipFileName ? 'Replace attachment' : 'Tap to attach photo or PDF'}
                    </span>
                    <span className="text-[11px] text-gray-400 mt-0.5">PNG, JPG, WEBP, or PDF</span>
                    <input type="file" accept="image/*,.pdf" onChange={handleSlipUpload} className="hidden" />
                  </label>
                  {slipImage && (
                    <div className="mt-2.5 p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 flex items-center gap-3">
                      {slipImage.startsWith('data:image/') ? (
                        <img src={slipImage} alt="Slip preview" className="w-12 h-12 rounded-lg object-cover border shrink-0" />
                      ) : (
                        <div className="w-12 h-12 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                          <FileText className="w-6 h-6" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-bold text-gray-800 dark:text-white truncate">{slipFileName}</div>
                        {slipFileSize > 0 && <div className="text-[10px] text-gray-500">{formatFileSize(slipFileSize)}</div>}
                      </div>
                      <button type="button" onClick={clearSlip} className="p-1 text-gray-400 hover:text-rose-500 cursor-pointer">
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-2.5 bg-primary text-white font-bold rounded-xl text-sm shadow hover:bg-primary/95 transition-colors cursor-pointer disabled:opacity-60"
                >
                  {submitting ? 'Submitting...' : 'Submit Proof to Bursar'}
                </button>
              </form>
            </div>
          </div>

          {/* Right Column: Attendance, Academics, Assignments & Fees */}
          <div className="lg:col-span-2 space-y-6">
            {/* Attendance Snapshot */}
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-5 rounded-2xl shadow-sm">
              <h3 className="font-bold text-base text-gray-900 dark:text-white mb-3 flex items-center gap-2">
                <CalendarCheck className="w-5 h-5 text-primary" /> Attendance Summary
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                <div className="p-3 rounded-xl bg-gray-50 dark:bg-slate-800">
                  <div className="text-2xl font-black text-primary dark:text-cyan-400">
                    {attendanceStats.rate !== null ? `${attendanceStats.rate}%` : '—'}
                  </div>
                  <div className="text-[11px] font-bold text-gray-500 uppercase">Overall Rate</div>
                </div>
                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/20">
                  <div className="text-2xl font-black text-emerald-600">{attendanceStats.present}</div>
                  <div className="text-[11px] font-bold text-emerald-700 uppercase">Present</div>
                </div>
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/20">
                  <div className="text-2xl font-black text-amber-600">{attendanceStats.late}</div>
                  <div className="text-[11px] font-bold text-amber-700 uppercase">Late</div>
                </div>
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/20">
                  <div className="text-2xl font-black text-rose-600">{attendanceStats.absent}</div>
                  <div className="text-[11px] font-bold text-rose-700 uppercase">Absent</div>
                </div>
              </div>
            </div>

            {/* Subject Marks & Combined Class Performance */}
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm space-y-4">
              <h3 className="font-bold text-lg text-gray-900 dark:text-white flex items-center gap-2">
                <FileText className="w-5 h-5 text-primary" /> Academic Performance &amp; Marks
              </h3>

              {currentChild.schoolData?.marks && Object.keys(currentChild.schoolData.marks).length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {Object.entries(currentChild.schoolData.marks).map(([subject, score]) => {
                    const num = Number(score);
                    return (
                      <div key={subject} className="p-4 bg-gray-50 dark:bg-slate-800/60 rounded-xl border border-gray-200 dark:border-slate-700 flex justify-between items-center">
                        <div>
                          <span className="font-bold text-gray-900 dark:text-white text-sm">{subject}</span>
                          <span className="block text-xs text-gray-500 mt-0.5">Assessment Score</span>
                        </div>
                        <div className="text-right">
                          <span className="text-xl font-black text-primary dark:text-cyan-400">{num}%</span>
                          <span className={`block text-[10px] font-bold uppercase mt-0.5 ${num >= 75 ? 'text-emerald-600' : num >= 50 ? 'text-blue-600' : 'text-rose-600'}`}>
                            {num >= 75 ? 'Distinction' : num >= 50 ? 'Passed' : 'Needs Support'}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="p-6 text-center bg-gray-50 dark:bg-slate-800/30 rounded-xl border border-dashed border-gray-300 dark:border-slate-700">
                  <p className="text-sm text-gray-500">No published subject marks recorded for this term yet.</p>
                </div>
              )}

              {childClass?.classPerformanceNote && (
                <div className="p-4 rounded-xl bg-blue-50 dark:bg-cyan-950/20 border border-blue-200 dark:border-cyan-900/40 text-sm">
                  <div className="text-xs font-black uppercase text-primary dark:text-cyan-400 mb-1">
                    Teacher’s Combined Class Performance Summary
                  </div>
                  <p className="text-gray-700 dark:text-slate-200 whitespace-pre-wrap">{childClass.classPerformanceNote}</p>
                </div>
              )}
            </div>

            {/* Graded Assignments Feedback (Child only) */}
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm space-y-3">
              <h3 className="font-bold text-lg text-gray-900 dark:text-white flex items-center gap-2">
                <BookOpen className="w-5 h-5 text-primary" /> Assignments &amp; Teacher Feedback
              </h3>
              {submissions.length === 0 ? (
                <p className="text-xs text-gray-500 italic">No assignment submissions recorded yet.</p>
              ) : (
                <div className="space-y-2.5">
                  {submissions.map((sub) => {
                    const info = assignmentMap.get(sub.assignmentId);
                    return (
                      <div key={sub.id} className="p-4 rounded-xl bg-gray-50 dark:bg-slate-800/60 border border-gray-200 dark:border-slate-700 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <span className="font-bold text-sm text-gray-900 dark:text-white">
                              {info?.title || `Assignment #${sub.assignmentId}`}
                            </span>
                            {info?.subject && (
                              <span className="ml-2 text-xs font-semibold text-primary dark:text-cyan-400">{info.subject}</span>
                            )}
                          </div>
                          {sub.score !== undefined ? (() => {
                            const max = sub.maxScore || 100;
                            const pct = Math.round((sub.score / max) * 100);
                            return (
                              <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800">
                                {sub.score}/{max} &bull; {pct}% {sub.grade ? `(${sub.grade})` : ''}
                              </span>
                            );
                          })() : (
                            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-800">
                              Awaiting Grading
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-gray-500">
                          Submitted {new Date(sub.submittedAt).toLocaleString()}
                        </div>
                        {sub.feedback && (
                          <div className="text-xs text-gray-700 dark:text-slate-200 bg-white dark:bg-slate-900 p-2.5 rounded-lg border border-gray-200 dark:border-slate-700">
                            <strong>Teacher Feedback:</strong> {sub.feedback}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Fee Statements & Submitted Proofs */}
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm space-y-6">
              <div>
                <h3 className="font-bold text-lg text-gray-900 dark:text-white mb-1 flex items-center gap-2">
                  <DollarSign className="w-5 h-5 text-primary" /> Fee Ledger &amp; Statements
                </h3>
                <p className="text-xs text-gray-500">
                  Standard fee: {currency} {expectedFee.toFixed(2)} per {schoolRecord?.feePeriod || settings.feePeriod || 'Term'}.
                </p>
              </div>

              <div className="space-y-2.5">
                {fees.filter((f) => f.reversalStatus !== 'Reversed').length > 0 ? (
                  fees
                    .filter((f) => f.reversalStatus !== 'Reversed')
                    .map((fee, idx) => (
                      <div key={idx} className="p-4 bg-gray-50 dark:bg-slate-800/60 rounded-xl border border-gray-200 dark:border-slate-700 flex justify-between items-center gap-3">
                        <div>
                          <span className="font-bold text-gray-900 dark:text-white text-sm">{fee.termOrMonth}</span>
                          <span className="block text-xs text-gray-500 mt-0.5">
                            Receipt: {fee.receiptNumber || 'Pending verification'}
                          </span>
                        </div>
                        <div className="text-right flex items-center gap-3">
                          <span className="text-base font-black text-gray-900 dark:text-white">
                            {currency} {fee.amount.toFixed(2)}
                          </span>
                          <span
                            className={`px-3 py-1 rounded-full text-xs font-bold ${
                              fee.status === 'Paid'
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                                : fee.status === 'Partial'
                                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                                  : 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                            }`}
                          >
                            {fee.status === 'Partial' ? 'Part Paid' : fee.status}
                          </span>
                        </div>
                      </div>
                    ))
                ) : (
                  <p className="text-xs text-gray-500 italic">No fee records found for this student yet.</p>
                )}
              </div>

              <div>
                <h4 className="font-bold text-sm text-gray-800 dark:text-gray-200 mb-3">Submitted Payment Proofs</h4>
                <div className="space-y-2.5">
                  {proofs.length > 0 ? (
                    proofs.map((p, i) => (
                      <div key={i} className="p-3 bg-gray-50 dark:bg-slate-800/40 rounded-xl border border-gray-200 dark:border-slate-700 text-xs flex flex-wrap justify-between items-center gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          {p.slipImage && p.slipImage.startsWith('data:image/') && (
                            <img src={p.slipImage} alt="Payment proof" className="w-11 h-11 rounded-lg object-cover border shrink-0" />
                          )}
                          <div className="min-w-0">
                            <span className="font-bold text-gray-900 dark:text-white block truncate">
                              {p.method} &bull; Ref: {p.reference}
                            </span>
                            <span className="block text-gray-500 mt-0.5">
                              {currency} {p.amount.toFixed(2)} ({p.date})
                            </span>
                            {p.slipImage && (
                              <button
                                type="button"
                                onClick={() =>
                                  downloadAttachment({
                                    name: p.slipFileName || `payment_proof_${p.reference}.png`,
                                    type: p.slipImage!.startsWith('data:application/pdf') ? 'application/pdf' : 'image/png',
                                    size: 0,
                                    dataUrl: p.slipImage!,
                                  })
                                }
                                className="mt-1 inline-flex items-center gap-1 text-primary font-bold hover:underline cursor-pointer"
                              >
                                <Download className="w-3 h-3" />
                                Download {p.slipFileName || 'Proof Slip'}
                              </button>
                            )}
                          </div>
                        </div>
                        <span
                          className={`px-2.5 py-1 rounded-full font-bold flex items-center gap-1 shrink-0 ${
                            p.status === 'Verified'
                              ? 'bg-emerald-100 text-emerald-800'
                              : p.status === 'Rejected'
                                ? 'bg-rose-100 text-rose-800'
                                : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {p.status === 'Verified' && <CheckCircle className="w-3.5 h-3.5" />}
                          {p.status === 'Pending' && <Clock className="w-3.5 h-3.5" />}
                          {p.status === 'Rejected' && <AlertCircle className="w-3.5 h-3.5" />}
                          {p.status}
                        </span>
                      </div>
                    ))
                  ) : (
                    <p className="text-xs text-gray-400 italic">No payment proofs submitted yet.</p>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
