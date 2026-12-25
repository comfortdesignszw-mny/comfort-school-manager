import React, { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getLowDataMode, getSettings, setLowDataMode } from '../db';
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
  Share2,
  Eye,
  EyeOff,
  Lock,
  AlertTriangle,
  Search,
  Phone,
  Mail,
  ShieldCheck,
  GraduationCap,
} from 'lucide-react';
import { maskPhone, maskEmail } from '../utils/privacy';
import ParentTeacherBookingPanel from '../components/ParentTeacherBookingPanel';
import {
  computeStudentFeeStatus,
  downloadAttachment,
  formatFileSize,
  getStudentLedgerFees,
  readFileAsAttachment,
  validateAttachmentFile,
} from '../utils/grading';
import { apiFetch, canCallCloudApi } from '../services/apiClient';
import { flushPendingCloudMutations, pullCloudTruth } from '../services/cloudSyncService';
import { startLiveAssignmentSync } from '../services/assignmentSyncService';
import { enqueueSyncAction, getSyncStatus, subscribeSyncStatus, syncPendingQueue } from '../services/syncService';
import { getR2FileUrl, queueOrUploadFile } from '../services/r2FileService';
import {
  buildFeeReceiptHtml,
  buildStudentFeeStatementHtml,
  buildWhatsAppShareUrl,
  saveHtmlAsPdfFile,
} from '../utils/pdf';

interface ParentDirectoryChild {
  id: number | string;
  fullName: string;
  nationalId: string;
  className: string;
  feeStatus: 'Paid' | 'Part Paid' | 'Not Paid';
  totalPaid: number;
}

interface ParentDirectoryEntry {
  id: string;
  username: string;
  fullName: string;
  email: string;
  phone: string;
  linkedChildren: ParentDirectoryChild[];
}

function normalizeMatchText(value?: string | null): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function phoneTail7(value?: string | null): string {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 7 ? digits.slice(-7) : '';
}

function studentMatchesGuardian(
  student: { guardianData?: Array<{ userId?: string; name?: string; email?: string; phone?: string }> },
  parent: { id?: string; fullName?: string; email?: string; phone?: string }
): boolean {
  const guardians = Array.isArray(student.guardianData) ? student.guardianData : [];
  const pName = normalizeMatchText(parent.fullName);
  const pEmail = normalizeMatchText(parent.email);
  const pPhone = phoneTail7(parent.phone);

  return guardians.some((g) => {
    if (parent.id && g.userId && g.userId === parent.id) return true;
    const gName = normalizeMatchText(g.name);
    if (pName.length >= 3 && gName && gName === pName) return true;
    const gEmail = normalizeMatchText(g.email);
    if (pEmail.includes('@') && gEmail && gEmail === pEmail) return true;
    const gPhone = phoneTail7(g.phone);
    if (pPhone && gPhone && gPhone === pPhone) return true;
    return false;
  });
}

export default function ParentPortal() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const isParent = session?.role === 'Parent';
  const isStaffReadOnly = session?.role === 'Teacher' || session?.role === 'Bursar';
  const isAdmin =
    session?.role === 'PlatformOwner' ||
    session?.role === 'TenantAdmin' ||
    session?.role === 'HeadTeacher';
  const canViewDirectory = isStaffReadOnly || isAdmin;

  const schoolRecord = useLiveQuery(() => db.schools.get(activeSchoolId), [activeSchoolId]);
  const settings = useCloudSettings(activeSchoolId);
  const currency = schoolRecord?.currency || settings.currency || 'USD';
  const standardFee = schoolRecord?.standardFeeAmount ?? settings.standardFeeAmount ?? 450;

  const [selectedChildId, setSelectedChildId] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<'directory' | 'portal'>(
    isStaffReadOnly || isAdmin ? 'directory' : 'portal'
  );
  const [directoryParents, setDirectoryParents] = useState<ParentDirectoryEntry[]>([]);
  const [directorySource, setDirectorySource] = useState<'cloud' | 'local'>('local');
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [directorySearch, setDirectorySearch] = useState('');
  const [syncStatus, setSyncStatus] = useState<{
    online: boolean;
    offline?: boolean;
    noBackend?: boolean;
    syncing: boolean;
    lastSyncedAt: string | null;
    authRequired?: boolean;
    error?: string;
  }>({
    online: getSyncStatus().state !== 'offline',
    syncing: true,
    lastSyncedAt: null,
  });

  useEffect(() => {
    if (!activeSchoolId) return;
    let cancelled = false;
    setSyncStatus((prev) => ({ ...prev, syncing: true }));
    void pullCloudTruth({ schoolId: activeSchoolId, forceFull: true }).then((res) => {
      if (cancelled) return;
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
              authRequired: res.authRequired,
              error: res.error,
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
        setSyncStatus((prev) => ({ ...prev, online: false, syncing: false, authRequired: true, error: globalSync.lastError || undefined }));
      } else if (globalSync.noBackend) {
        setSyncStatus((prev) => ({ ...prev, online: false, noBackend: true, syncing: false, authRequired: false }));
      } else if (globalSync.state === 'offline') {
        setSyncStatus((prev) => ({ ...prev, online: false, offline: true, syncing: false }));
      } else if (globalSync.state === 'syncing') {
        setSyncStatus((prev) => ({ ...prev, syncing: true }));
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

  // Fetch students strictly linked to parent (admins previewing get school students)
  const students = useLiveQuery(async () => {
    if (!session) return [];
    const all = await db.students.toArray();
    const scoped = all.filter((s) => !s.schoolId || s.schoolId === activeSchoolId);
    if (session.role === 'Parent' && session.userId) {
      const user = await db.users.get(session.userId);
      const explicitIds = new Set<number>();
      (session.linkedStudentIds || []).forEach((id) => {
        const n = Number(id);
        if (Number.isFinite(n)) explicitIds.add(n);
      });
      (user?.linkedStudentIds || []).forEach((id) => {
        const n = Number(id);
        if (Number.isFinite(n)) explicitIds.add(n);
      });
      const parentIdentity = {
        id: session.userId,
        fullName: user?.fullName || session.fullName,
        email: user?.email || '',
        phone: user?.phone || '',
      };
      return scoped.filter(
        (s) =>
          (s.id !== undefined && explicitIds.has(Number(s.id))) ||
          studentMatchesGuardian(s, parentIdentity)
      );
    }
    return scoped;
  }, [session?.userId, session?.role, session?.fullName, activeSchoolId]) || [];

  const allClasses = useLiveQuery(async () => {
    const rows = await db.classes.toArray();
    return rows.filter((c) => !c.schoolId || c.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const classNameMap = useMemo(() => {
    const map = new Map<number, string>();
    allClasses.forEach((c) => {
      if (c.id !== undefined) map.set(c.id, c.name);
    });
    return map;
  }, [allClasses]);

  const localDirectoryParents = useLiveQuery(async () => {
    if (!canViewDirectory) return [];
    const [users, allStudents, classes, allFees] = await Promise.all([
      db.users.toArray(),
      db.students.toArray(),
      db.classes.toArray(),
      db.fees.toArray(),
    ]);
    const scopedStudents = allStudents.filter((s) => !s.schoolId || s.schoolId === activeSchoolId);
    const scopedFees = allFees.filter((f) => (!f.schoolId || f.schoolId === activeSchoolId) && f.reversalStatus !== 'Reversed');
    const cMap = new Map<number, string>();
    classes
      .filter((c) => !c.schoolId || c.schoolId === activeSchoolId)
      .forEach((c) => {
        if (c.id !== undefined) cMap.set(c.id, c.name);
      });

    return users
      .filter((u) => u.role === 'Parent' && (!u.schoolId || u.schoolId === activeSchoolId))
      .sort((a, b) => a.fullName.localeCompare(b.fullName))
      .map((p) => {
        const explicitIds = new Set<number>((p.linkedStudentIds || []).map(Number).filter(Number.isFinite));
        const linkedChildren: ParentDirectoryChild[] = scopedStudents
          .filter(
            (s) =>
              (s.id !== undefined && explicitIds.has(Number(s.id))) ||
              studentMatchesGuardian(s, {
                id: p.id,
                fullName: p.fullName,
                email: p.email,
                phone: p.phone,
              })
          )
          .map((s) => {
            const cFees = getStudentLedgerFees(s, scopedFees);
            const clsId = s.schoolData?.classId;
            const clsExpected =
              (clsId !== undefined ? classes.find((c) => c.id === clsId)?.feeAmount : undefined) ?? standardFee;
            const totalPaid = cFees
              .filter((f) => f.status === 'Paid' || f.status === 'Partial')
              .reduce((sum, f) => sum + Number(f.amount || 0), 0);
            return {
              id: s.id ?? s.nationalId,
              fullName: s.fullName,
              nationalId: s.nationalId,
              className: clsId !== undefined ? cMap.get(clsId) || `Class #${clsId}` : 'Unassigned',
              feeStatus: computeStudentFeeStatus(cFees, clsExpected),
              totalPaid,
            };
          });
        return {
          id: p.id,
          username: p.username,
          fullName: p.fullName,
          email: p.email || '',
          phone: p.phone || '',
          linkedChildren,
        };
      });
  }, [canViewDirectory, activeSchoolId, standardFee]) || [];

  const loadDirectoryFromCloud = async () => {
    if (!canViewDirectory) return;
    setDirectoryLoading(true);
    try {
      if (canCallCloudApi()) {
        const res = await apiFetch<{ parents: ParentDirectoryEntry[] }>(
          `/api/parents/directory?schoolId=${encodeURIComponent(activeSchoolId)}`,
          { timeoutMs: 8000 }
        );
        if (res.ok && Array.isArray(res.data?.parents)) {
          setDirectoryParents(res.data.parents);
          setDirectorySource('cloud');
          return;
        }
      }
      setDirectorySource('local');
    } finally {
      setDirectoryLoading(false);
    }
  };

  const [unmaskedParentIds, setUnmaskedParentIds] = useState<Set<string>>(() => new Set());

  const toggleUnmaskParent = (parentId: string) => {
    setUnmaskedParentIds((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  useEffect(() => {
    if (canViewDirectory) {
      void loadDirectoryFromCloud();
    }
  }, [canViewDirectory, activeSchoolId, syncStatus.lastSyncedAt]);

  const effectiveDirectoryParents =
    directorySource === 'cloud' && directoryParents.length > 0
      ? directoryParents
      : directorySource === 'cloud' && canCallCloudApi() && localDirectoryParents.length === 0
        ? directoryParents
        : localDirectoryParents;

  const filteredDirectoryParents = useMemo(() => {
    const q = directorySearch.trim().toLowerCase();
    if (!q) return effectiveDirectoryParents;
    return effectiveDirectoryParents.filter(
      (p) =>
        p.fullName.toLowerCase().includes(q) ||
        p.username.toLowerCase().includes(q) ||
        p.phone.toLowerCase().includes(q) ||
        p.email.toLowerCase().includes(q) ||
        p.linkedChildren.some(
          (c) =>
            c.fullName.toLowerCase().includes(q) ||
            c.className.toLowerCase().includes(q) ||
            c.nationalId.toLowerCase().includes(q)
        )
    );
  }, [effectiveDirectoryParents, directorySearch]);

  const currentChild = students.find((s) => s.id === selectedChildId) || students[0];

  useEffect(() => {
    if (!activeSchoolId) return;
    return startLiveAssignmentSync({
      schoolId: activeSchoolId,
      classId: currentChild?.schoolData?.classId,
      studentId: currentChild?.id,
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
            syncing: false,
            lastSyncedAt: res.online ? res.syncedAt : prev.lastSyncedAt,
            authRequired: res.authRequired,
            error: res.error,
          };
        });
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
    if (!currentChild) return [];
    const rows = await db.fees.toArray();
    return getStudentLedgerFees(currentChild, rows.filter((r) => !r.schoolId || r.schoolId === activeSchoolId));
  }, [currentChild?.id, currentChild?.fullName, currentChild?.schoolId, activeSchoolId]) || [];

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

  // Low-data mode & revealed media tracking
  const [lowDataMode, setLowDataState] = useState<boolean>(() => getLowDataMode());
  const [revealedMediaIds, setRevealedMediaIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const onLowDataChange = (evt: Event) => {
      const detail = (evt as CustomEvent<{ enabled: boolean }>).detail;
      if (detail && typeof detail.enabled === 'boolean') {
        setLowDataState(detail.enabled);
      } else {
        setLowDataState(getLowDataMode());
      }
    };
    window.addEventListener('comfort:low-data-changed', onLowDataChange);
    return () => window.removeEventListener('comfort:low-data-changed', onLowDataChange);
  }, []);

  const toggleLowData = () => {
    const next = !lowDataMode;
    setLowDataMode(next);
    setLowDataState(next);
  };

  // Payment proof form state
  const [paymentChildId, setPaymentChildId] = useState<string>('');
  const [termOrMonth, setTermOrMonth] = useState('Term Current');
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<'EcoCash' | 'BankTransfer' | 'Cash'>('EcoCash');
  const [reference, setReference] = useState('');
  const [slipFile, setSlipFile] = useState<File | null>(null);
  const [slipImage, setSlipImage] = useState('');
  const [slipFileName, setSlipFileName] = useState('');
  const [slipFileSize, setSlipFileSize] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [successMsg, setSuccessMsg] = useState('');

  useEffect(() => {
    if (students.length === 1 && students[0].id !== undefined) {
      setPaymentChildId(String(students[0].id));
    } else if (
      paymentChildId &&
      !students.some((s) => s.id !== undefined && String(s.id) === paymentChildId)
    ) {
      setPaymentChildId('');
    }
  }, [students]);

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
      setSlipFile(file);
      setSlipFileName(file.name);
      setSlipFileSize(file.size);
      if (file.type.startsWith('image/') && file.size <= 512 * 1024 && !lowDataMode) {
        const att = await readFileAsAttachment(file);
        setSlipImage(att.dataUrl);
      } else {
        setSlipImage('');
      }
    } catch {
      setUploadError('Could not read the selected file. Please try another image or PDF.');
    }
  };

  const clearSlip = () => {
    setSlipFile(null);
    setSlipImage('');
    setSlipFileName('');
    setSlipFileSize(0);
    setUploadError('');
  };

  const handlePaymentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isParent) {
      setUploadError('Only linked parents can submit proof of payment.');
      return;
    }
    const targetChild = students.find(
      (s) => s.id !== undefined && String(s.id) === paymentChildId
    );
    if (!targetChild?.id) {
      setUploadError('Please explicitly select which linked child you are paying school fees for.');
      return;
    }
    setUploadError('');
    setSubmitting(true);
    try {
      const targetSchoolId = targetChild.schoolId || activeSchoolId;
      const targetClassName =
        targetChild.schoolData?.classId !== undefined
          ? classNameMap.get(targetChild.schoolData.classId) || ''
          : '';
      const parentUserRow = session?.userId ? await db.users.get(session.userId) : undefined;
      const now = new Date().toISOString();
      const today = now.split('T')[0];
      const numericAmount = Number(amount);
      const trimmedRef = reference.trim();
      const trimmedTerm = termOrMonth.trim() || 'Term Current';

      const allChildProofs = await db.paymentProofs.where('studentId').equals(targetChild.id).toArray();
      const localDup = allChildProofs.find(
        (p) =>
          (trimmedRef && p.reference.trim().toLowerCase() === trimmedRef.toLowerCase()) ||
          (p.studentId === targetChild.id && Math.abs(p.amount - numericAmount) < 0.01 && p.date === today)
      );
      const duplicateWarning = localDup
        ? `Possible duplicate of ${localDup.reference || 'earlier payment'} (${currency} ${localDup.amount.toFixed(2)} on ${localDup.date})`
        : undefined;

      let slipR2Key: string | undefined;
      let proofUrl: string | undefined;
      let pendingFileId: string | undefined;
      let localSlipPreview = slipImage || undefined;

      if (slipFile) {
        const uploaded = await queueOrUploadFile({
          file: slipFile,
          entityType: 'paymentProof',
          entityId: `proof-${targetChild.id}-${Date.now()}`,
          schoolId: targetSchoolId,
        });
        slipR2Key = uploaded.r2Key;
        proofUrl = uploaded.url;
        pendingFileId = uploaded.pendingFileId;
        if (!slipR2Key && !localSlipPreview && slipFile.size <= 350 * 1024) {
          const att = await readFileAsAttachment(slipFile).catch(() => null);
          if (att?.dataUrl) localSlipPreview = att.dataUrl;
        }
      }

      const proofRecord = {
        schoolId: targetSchoolId,
        studentId: targetChild.id,
        studentName: targetChild.fullName,
        studentClassName: targetClassName || undefined,
        termOrMonth: trimmedTerm,
        amount: numericAmount,
        method,
        reference: trimmedRef,
        slipImage: slipR2Key ? undefined : localSlipPreview,
        slipR2Key,
        proofUrl,
        pendingFileId,
        slipFileName: slipFileName || undefined,
        status: 'Pending' as const,
        duplicateWarning,
        date: today,
        deviceTime: now,
        submittedBy: session?.fullName || parentUserRow?.fullName || 'Parent',
        submittedById: session?.userId,
        submittedByUsername: session?.username || parentUserRow?.username || undefined,
        submittedByPhone: parentUserRow?.phone || undefined,
        submittedByEmail: parentUserRow?.email || undefined,
        version: 1,
        syncStatus: 'Pending' as const,
        updatedAt: now,
      };

      const newProofId = await db.paymentProofs.add(proofRecord);

      // Immediately raise a local Bursar alert notice so Bursar & Admins see it right away
      await db.notices.add({
        schoolId: targetSchoolId,
        date: now,
        author: proofRecord.submittedBy,
        authorId: session?.userId,
        title: `New Fee Payment Proof: ${targetChild.fullName} (${currency} ${numericAmount.toFixed(2)})`,
        content: `Parent ${proofRecord.submittedBy}${proofRecord.submittedByUsername ? ` (@${proofRecord.submittedByUsername})` : ''}${proofRecord.submittedByPhone ? `, ${proofRecord.submittedByPhone}` : ''} submitted ${method} proof (${trimmedRef}) for ${targetChild.fullName}${targetClassName ? ` (${targetClassName})` : ''} — ${trimmedTerm}. Open Fee Verification to approve and issue an official receipt.`,
        audience: 'Bursar',
        category: 'payment_proof',
        targetStudentIds: [targetChild.id],
        version: 1,
        syncStatus: 'Pending',
        updatedAt: now,
      });

      await enqueueSyncAction(
        'record_mutation',
        {
          ...proofRecord,
          id: newProofId,
          paymentReference: trimmedRef,
        },
        targetSchoolId,
        {
          entity: 'paymentProofs',
          recordId: String(newProofId),
          operation: 'upsert',
          baseVersion: 1,
          dependencyOrder: 35,
        }
      );

      void syncPendingQueue();
      void flushPendingCloudMutations();

      setSelectedChildId(targetChild.id);
      setSuccessMsg(
        duplicateWarning
          ? `Payment proof for ${targetChild.fullName} saved (${duplicateWarning}). Alert sent to the Bursar for review.`
          : `Payment proof for ${targetChild.fullName} (${currency} ${numericAmount.toFixed(2)}) submitted! An alert has been sent to the Bursar's verification queue.`
      );
      setAmount('');
      setReference('');
      clearSlip();
      setTimeout(() => setSuccessMsg(''), 8000);
    } catch (err) {
      console.error(err);
      setUploadError('Failed to submit payment proof. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const statementBranding = useMemo(() => {
    const localSettings = getSettings(activeSchoolId);
    return {
      name: schoolRecord?.name || localSettings.schoolName || 'Comfort School Manager',
      motto: schoolRecord?.motto || localSettings.schoolMotto || '',
      logo: schoolRecord?.logo || localSettings.schoolLogo || '',
      phone: schoolRecord?.phone || localSettings.schoolPhone || '',
      email: schoolRecord?.email || localSettings.schoolContact || '',
      address: schoolRecord?.address || localSettings.schoolAddress || '',
      themeColor: localSettings.themeColor || '#0056b3',
      currency,
      standardFeeAmount: expectedFee,
    };
  }, [schoolRecord, activeSchoolId, currency, expectedFee]);

  const activeFees = useMemo(() => fees.filter((f) => f.reversalStatus !== 'Reversed'), [fees]);
  const totalFeePaidAmount = useMemo(
    () =>
      activeFees
        .filter((f) => f.status === 'Paid' || f.status === 'Partial')
        .reduce((sum, f) => sum + Number(f.amount || 0), 0),
    [activeFees]
  );
  const feeBalanceAmount = Math.max(0, expectedFee - totalFeePaidAmount);
  const latestFeeWithReceipt = useMemo(
    () =>
      [...activeFees]
        .reverse()
        .find((f) => f.officialReceiptNumber || f.receiptNumber || f.provisionalReceiptNumber),
    [activeFees]
  );

  const handleDownloadStatementPdf = () => {
    if (!currentChild) return;
    const html = buildStudentFeeStatementHtml({
      studentName: currentChild.fullName,
      studentCode: currentChild.nationalId,
      className: childClass?.name,
      branding: statementBranding,
      transactions: fees,
    });
    saveHtmlAsPdfFile(html, `${currentChild.fullName.replace(/\s+/g, '_')}_Fee_Statement.pdf`);
  };

  const handleDownloadReceiptPdf = (feeRow = latestFeeWithReceipt) => {
    if (!currentChild || !feeRow) return;
    const html = buildFeeReceiptHtml({
      studentName: currentChild.fullName,
      studentCode: currentChild.nationalId,
      className: childClass?.name,
      branding: statementBranding,
      transaction: feeRow,
    });
    const receiptSlug =
      feeRow.officialReceiptNumber || feeRow.receiptNumber || feeRow.provisionalReceiptNumber || 'Receipt';
    saveHtmlAsPdfFile(html, `${currentChild.fullName.replace(/\s+/g, '_')}_${receiptSlug}.pdf`);
  };

  const whatsappSummaryMessage = currentChild
    ? `Hello ${statementBranding.name}, Fee Summary for ${currentChild.fullName} (${childClass?.name || 'Student'}): Paid ${currency} ${totalFeePaidAmount.toFixed(2)} of ${currency} ${expectedFee.toFixed(2)}. Balance: ${currency} ${feeBalanceAmount.toFixed(2)}. Latest Receipt: ${latestFeeWithReceipt?.officialReceiptNumber || latestFeeWithReceipt?.receiptNumber || 'Pending'}.`
    : '';

  if (canViewDirectory && (isStaffReadOnly || viewMode === 'directory')) {
    const totalLinkedChildren = effectiveDirectoryParents.reduce(
      (sum, p) => sum + p.linkedChildren.length,
      0
    );
    const totalLinkedPaid = effectiveDirectoryParents.reduce(
      (sum, p) => sum + p.linkedChildren.filter((c) => c.feeStatus === 'Paid').length,
      0
    );
    return (
      <div className="space-y-6">
        <div className="bg-gradient-to-r from-primary to-blue-700 text-white p-6 rounded-2xl shadow-lg flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
          <div>
            <span className="bg-white/20 text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider inline-flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5" />
              {isStaffReadOnly ? 'Read-Only Directory' : 'Admin Parents Overview'}
            </span>
            <h1 className="text-2xl font-black mt-2">Parents &amp; Linked Children Directory</h1>
            <p className="text-sm text-blue-100 mt-1">
              {isStaffReadOnly
                ? 'View-only access for Teachers & Bursars. Only linked Parents can submit proof of fees payment.'
                : 'Inspect every registered Parent account alongside their linked students and fee payment statuses.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isAdmin && (
              <div className="flex bg-black/20 p-1 rounded-xl">
                <button
                  type="button"
                  onClick={() => setViewMode('directory')}
                  className="px-3 py-1.5 rounded-lg text-xs font-bold bg-white text-primary shadow cursor-pointer"
                >
                  All Parents
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('portal')}
                  className="px-3 py-1.5 rounded-lg text-xs font-bold text-white hover:bg-white/10 cursor-pointer"
                >
                  Child Preview
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => void loadDirectoryFromCloud()}
              disabled={directoryLoading}
              className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-2 rounded-xl bg-white/15 hover:bg-white/25 text-white cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${directoryLoading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        {/* Summary Stats */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4">
            <div className="text-xs font-bold uppercase text-slate-500">Registered Parents</div>
            <div className="text-3xl font-black text-primary mt-1">{effectiveDirectoryParents.length}</div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              Source: {directorySource === 'cloud' ? 'Live Cloudflare D1' : 'Local Cache'}
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4">
            <div className="text-xs font-bold uppercase text-slate-500">Linked Children</div>
            <div className="text-3xl font-black text-indigo-600 mt-1">{totalLinkedChildren}</div>
            <div className="text-[11px] text-slate-400 mt-0.5">Matched via ID &amp; guardian info</div>
          </div>
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4">
            <div className="text-xs font-bold uppercase text-slate-500">Linked Students Paid</div>
            <div className="text-3xl font-black text-emerald-600 mt-1">{totalLinkedPaid}</div>
            <div className="text-[11px] text-slate-400 mt-0.5">Cleared in fees ledger</div>
          </div>
        </div>

        {isStaffReadOnly && (
          <div className="px-4 py-3 rounded-xl bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800 text-xs font-semibold text-sky-900 dark:text-sky-200 flex items-center gap-2">
            <Eye className="w-4 h-4 shrink-0 text-sky-600" />
            Read-Only View: Uploading proof of fees payment is strictly restricted to the linked Parent account.
          </div>
        )}

        {/* Search */}
        <div className="relative max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={directorySearch}
            onChange={(e) => setDirectorySearch(e.target.value)}
            placeholder="Search parent name, @username, phone, or child..."
            className="input-field pl-10 text-sm"
          />
        </div>

        {/* Parents Cards */}
        {filteredDirectoryParents.length === 0 ? (
          <div className="p-10 text-center bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700">
            <Users className="w-12 h-12 mx-auto text-slate-300 mb-2" />
            <p className="text-sm font-bold text-slate-600 dark:text-slate-300">
              {directoryLoading ? 'Loading parents directory...' : 'No parent accounts found.'}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {filteredDirectoryParents.map((parent) => (
              <div
                key={parent.id}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4 shadow-xs"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-base font-black text-slate-900 dark:text-white truncate">
                      {parent.fullName}
                    </h3>
                    <p className="text-xs font-mono text-primary">@{parent.username}</p>
                    <div className="flex flex-wrap items-center gap-3 mt-1.5 text-xs text-slate-500">
                      {parent.phone && (
                        <span className="inline-flex items-center gap-1 font-mono">
                          <Phone className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                          {unmaskedParentIds.has(parent.id) ? parent.phone : maskPhone(parent.phone)}
                        </span>
                      )}
                      {parent.email && (
                        <span className="inline-flex items-center gap-1 font-mono truncate max-w-[200px]">
                          <Mail className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                          {unmaskedParentIds.has(parent.id) ? parent.email : maskEmail(parent.email)}
                        </span>
                      )}
                      {(parent.phone || parent.email) && (
                        <button
                          type="button"
                          onClick={() => toggleUnmaskParent(parent.id)}
                          className="text-[11px] font-semibold text-primary dark:text-cyan-400 hover:underline flex items-center gap-0.5 cursor-pointer ml-1"
                          title={unmaskedParentIds.has(parent.id) ? 'Mask contact details' : 'Unmask contact details'}
                        >
                          {unmaskedParentIds.has(parent.id) ? (
                            <>
                              <EyeOff className="w-3 h-3" /> Mask
                            </>
                          ) : (
                            <>
                              <Eye className="w-3 h-3" /> Reveal
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                  <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-300 shrink-0">
                    {parent.linkedChildren.length} Child{parent.linkedChildren.length === 1 ? '' : 'ren'}
                  </span>
                </div>

                {parent.linkedChildren.length === 0 ? (
                  <p className="text-xs italic text-slate-400 bg-slate-50 dark:bg-slate-800/40 rounded-xl p-3">
                    No students linked to this parent yet.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {parent.linkedChildren.map((child) => (
                      <div
                        key={String(child.id)}
                        className="flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700/70"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                            <GraduationCap className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-sm font-bold text-slate-900 dark:text-white truncate">
                              {child.fullName}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {child.className} &bull; <span className="font-mono">{child.nationalId}</span>
                            </div>
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-md text-[10px] font-extrabold uppercase ${
                              child.feeStatus === 'Paid'
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                                : child.feeStatus === 'Part Paid'
                                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                                  : 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                            }`}
                          >
                            {child.feeStatus}
                          </span>
                          <div className="text-[11px] font-bold text-slate-600 dark:text-slate-300 mt-0.5">
                            {currency} {Number(child.totalPaid || 0).toFixed(2)} paid
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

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
        <div className="flex justify-center gap-2">
          {isAdmin && (
            <button
              type="button"
              onClick={() => setViewMode('directory')}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-extrabold cursor-pointer"
            >
              Back to Parents Directory
            </button>
          )}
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
            onClick={toggleLowData}
            className={`inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-xl border cursor-pointer ${
              lowDataMode
                ? 'bg-amber-400 text-slate-950 border-amber-200'
                : 'bg-white/15 hover:bg-white/25 text-white border-white/20'
            }`}
            title="Low-Data mode defers heavy receipt photos & assignment previews until tapped"
          >
            {lowDataMode ? 'Low-Data: ON' : 'Low-Data: OFF'}
          </button>
          <button
            type="button"
            onClick={() => void handleManualRefresh()}
            disabled={syncStatus.syncing}
            className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-white cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncStatus.syncing ? 'animate-spin' : ''}`} />
            Refresh
          </button>

          {isAdmin && (
            <div className="flex bg-black/20 p-1 rounded-xl">
              <button
                type="button"
                onClick={() => setViewMode('directory')}
                className="px-3 py-1.5 rounded-lg text-xs font-bold text-white hover:bg-white/10 cursor-pointer"
              >
                All Parents
              </button>
              <button
                type="button"
                onClick={() => setViewMode('portal')}
                className="px-3 py-1.5 rounded-lg text-xs font-bold bg-white text-primary shadow cursor-pointer"
              >
                Child Preview
              </button>
            </div>
          )}

          {students.length > 1 && (
            <div className="flex flex-wrap gap-2 bg-black/20 p-1.5 rounded-xl">
              {students.map((child) => (
                <button
                  key={child.id}
                  onClick={() => {
                    setSelectedChildId(child.id!);
                    if (child.id !== undefined) setPaymentChildId(String(child.id));
                  }}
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
        <>
          {/* Large Clear Parent Action Controls */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <button
              type="button"
              onClick={handleDownloadStatementPdf}
              className="min-h-[52px] px-4 py-3 rounded-2xl bg-white dark:bg-slate-900 border-2 border-primary/25 hover:border-primary text-left flex items-center gap-3 shadow-sm cursor-pointer"
            >
              <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <Download className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <span className="block text-sm font-black text-gray-900 dark:text-white">Download Fee Statement (PDF)</span>
                <span className="block text-xs text-gray-500 truncate">
                  Balance: {currency} {feeBalanceAmount.toFixed(2)}
                </span>
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleDownloadReceiptPdf(latestFeeWithReceipt)}
              disabled={!latestFeeWithReceipt}
              className="min-h-[52px] px-4 py-3 rounded-2xl bg-white dark:bg-slate-900 border-2 border-emerald-500/25 hover:border-emerald-500 text-left flex items-center gap-3 shadow-sm cursor-pointer disabled:opacity-50"
            >
              <div className="w-10 h-10 rounded-xl bg-emerald-500/10 text-emerald-600 flex items-center justify-center shrink-0">
                <FileText className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <span className="block text-sm font-black text-gray-900 dark:text-white">Latest Official Receipt (PDF)</span>
                <span className="block text-xs text-gray-500 truncate">
                  {latestFeeWithReceipt
                    ? latestFeeWithReceipt.officialReceiptNumber ||
                      latestFeeWithReceipt.receiptNumber ||
                      latestFeeWithReceipt.provisionalReceiptNumber
                    : 'No receipts issued yet'}
                </span>
              </div>
            </button>

            <a
              href={buildWhatsAppShareUrl(whatsappSummaryMessage, statementBranding.phone)}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-[52px] px-4 py-3 rounded-2xl bg-[#25D366]/10 border-2 border-[#25D366]/40 hover:border-[#25D366] text-left flex items-center gap-3 shadow-sm"
            >
              <div className="w-10 h-10 rounded-xl bg-[#25D366] text-white flex items-center justify-center shrink-0">
                <Share2 className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <span className="block text-sm font-black text-gray-900 dark:text-white">Share Summary on WhatsApp</span>
                <span className="block text-xs text-emerald-800 dark:text-emerald-300 truncate">
                  Send fee &amp; receipt update
                </span>
              </div>
            </a>
          </div>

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

            {isParent ? (
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm">
              <h3 className="font-bold text-base text-gray-900 dark:text-white mb-2 flex items-center gap-2">
                <Upload className="w-5 h-5 text-primary" /> Upload Fees Paid Proof
              </h3>
              <p className="text-xs text-gray-500 mb-4">
                Choose your linked child below, enter your payment details, and attach a photo, screenshot, or PDF receipt. The Bursar will be alerted immediately.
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
                  <label className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase mb-1">
                    Select Child to Pay Fees For *
                  </label>
                  <select
                    required
                    value={paymentChildId}
                    onChange={(e) => {
                      const val = e.target.value;
                      setPaymentChildId(val);
                      if (val) setSelectedChildId(Number(val));
                    }}
                    className="input-field text-sm font-semibold"
                  >
                    <option value="">-- Choose your linked child --</option>
                    {students.map((child) => {
                      const cls =
                        child.schoolData?.classId !== undefined
                          ? classNameMap.get(child.schoolData.classId)
                          : undefined;
                      return (
                        <option key={child.id} value={String(child.id)}>
                          {child.fullName} ({cls || 'Unassigned'} &bull; {child.nationalId})
                        </option>
                      );
                    })}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase mb-1">Term / Billing Period</label>
                  <input
                    required
                    type="text"
                    value={termOrMonth}
                    onChange={(e) => setTermOrMonth(e.target.value)}
                    placeholder="e.g. Term 1 2026"
                    className="input-field text-sm"
                  />
                </div>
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
                  {(slipImage || slipFileName) && (
                    <div className="mt-2.5 p-2.5 rounded-xl bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 flex items-center gap-3">
                      {slipImage && slipImage.startsWith('data:image/') ? (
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
                  disabled={submitting || !paymentChildId}
                  className="w-full min-h-[48px] py-3 bg-primary text-white font-bold rounded-xl text-sm shadow hover:bg-primary/95 transition-colors cursor-pointer disabled:opacity-60"
                >
                  {submitting ? 'Submitting...' : 'Submit Proof to Bursar'}
                </button>
              </form>
            </div>
            ) : (
              <div className="bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800 p-5 rounded-2xl text-xs text-sky-900 dark:text-sky-200 space-y-1.5">
                <div className="font-black flex items-center gap-1.5">
                  <Eye className="w-4 h-4 text-sky-600" /> Staff / Admin Preview Mode
                </div>
                <p>
                  Only authenticated Parents linked to a student can submit proof of school fees payment here.
                </p>
              </div>
            )}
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
                {activeFees.length > 0 ? (
                  activeFees.map((fee, idx) => (
                    <div key={fee.id ?? idx} className="p-4 bg-gray-50 dark:bg-slate-800/60 rounded-xl border border-gray-200 dark:border-slate-700 flex flex-wrap justify-between items-center gap-3">
                      <div>
                        <span className="font-bold text-gray-900 dark:text-white text-sm">{fee.termOrMonth}</span>
                        <span className="block text-xs text-gray-500 mt-0.5">
                          Receipt:{' '}
                          <strong className="font-mono text-gray-700 dark:text-slate-300">
                            {fee.officialReceiptNumber || fee.receiptNumber || fee.provisionalReceiptNumber || 'Pending verification'}
                          </strong>
                          {fee.verificationStatus === 'Unverified' && ' • Awaiting Bursar check'}
                        </span>
                      </div>
                      <div className="text-right flex flex-wrap items-center gap-2">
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
                        <button
                          type="button"
                          onClick={() => handleDownloadReceiptPdf(fee)}
                          className="min-h-[34px] px-3 py-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-primary hover:border-primary flex items-center gap-1 cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" /> Receipt PDF
                        </button>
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
                    proofs.map((p, i) => {
                      const proofMediaKey = `proof-${p.id ?? i}`;
                      const proofImgSrc = p.slipImage?.startsWith('data:image/')
                        ? p.slipImage
                        : p.slipR2Key && (!p.slipFileName || !p.slipFileName.toLowerCase().endsWith('.pdf'))
                          ? getR2FileUrl(p.slipR2Key)
                          : undefined;
                      const showThumbnail = Boolean(proofImgSrc && (!lowDataMode || revealedMediaIds[proofMediaKey]));

                      return (
                        <div key={p.id ?? i} className="p-3 bg-gray-50 dark:bg-slate-800/40 rounded-xl border border-gray-200 dark:border-slate-700 text-xs flex flex-wrap justify-between items-center gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            {showThumbnail && proofImgSrc && (
                              <img src={proofImgSrc} alt="Payment proof" className="w-11 h-11 rounded-lg object-cover border shrink-0" />
                            )}
                            {proofImgSrc && lowDataMode && !revealedMediaIds[proofMediaKey] && (
                              <button
                                type="button"
                                onClick={() => setRevealedMediaIds((prev) => ({ ...prev, [proofMediaKey]: true }))}
                                className="px-2.5 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer shrink-0"
                              >
                                <Eye className="w-3 h-3" /> Preview
                              </button>
                            )}
                            <div className="min-w-0">
                              <span className="font-bold text-gray-900 dark:text-white block truncate">
                                {p.method} &bull; Ref: {p.reference}
                              </span>
                              <span className="block text-gray-500 mt-0.5">
                                {currency} {p.amount.toFixed(2)} ({p.date})
                                {p.officialReceiptNumber ? ` • Receipt ${p.officialReceiptNumber}` : ''}
                              </span>
                              {p.duplicateWarning && (
                                <span className="mt-1 inline-flex items-center gap-1 text-[11px] font-bold text-amber-700 dark:text-amber-300">
                                  <AlertTriangle className="w-3 h-3 shrink-0" /> {p.duplicateWarning}
                                </span>
                              )}
                              {(p.slipImage || p.slipR2Key || p.proofUrl || p.pendingFileId) && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    downloadAttachment({
                                      name: p.slipFileName || `payment_proof_${p.reference}.png`,
                                      type: (p.slipFileName || '').toLowerCase().endsWith('.pdf') || p.slipImage?.startsWith('data:application/pdf') ? 'application/pdf' : 'image/png',
                                      size: 0,
                                      dataUrl: p.slipImage,
                                      r2Key: p.slipR2Key,
                                      url: p.proofUrl,
                                      pendingFileId: p.pendingFileId,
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
                      );
                    })
                  ) : (
                    <p className="text-xs text-gray-400 italic">No payment proofs submitted yet.</p>
                  )}
                </div>
              </div>
            </div>
          </div>
          </div>

          <ParentTeacherBookingPanel
            schoolId={activeSchoolId}
            currentChild={currentChild}
            defaultTeacherName={childClass?.assignedTeacherName}
          />
        </>
      )}
    </div>
  );
}
