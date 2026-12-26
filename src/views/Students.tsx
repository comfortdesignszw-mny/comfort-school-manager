import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, autoLinkStudentAccounts, getCurrentSession, getSettings } from '../db';
import { compressImageToDataUrl } from '../utils/imageCompression';
import {
  Search,
  Plus,
  X,
  Upload,
  Trash2,
  Edit2,
  Share2,
  Download,
  Users,
  CheckSquare,
  CreditCard,
  UserX,
  Image as ImageIcon,
  KeyRound,
  UserCheck,
  RefreshCw,
  Copy,
  CheckCircle2,
  Link2,
  Unlink,
  Eye,
  EyeOff,
  Lock,
  ShieldCheck,
  Camera,
  BookOpen,
  GraduationCap,
  AlertCircle,
  ArrowDown,
} from 'lucide-react';
import type { Student, Guardian, UserAccount, UserRole } from '../types';
import { downloadPDF, downloadElementAsPDF, downloadElementAsImage } from '../utils/pdf';
import AttendanceTracker from './AttendanceTracker';
import StudentIDCard from '../components/StudentIDCard';
import { apiFetch, ensureCloudSession } from '../services/apiClient';
import { flushPendingCloudMutations, pullCloudTruth, runWithoutCloudSyncEcho } from '../services/cloudSyncService';
import { enqueueSyncAction } from '../services/syncService';
import { createClassOnlineFirst } from '../services/classService';
import { hashSecret } from '../utils/authCrypto';
import { dedupeStudents } from '../utils/studentStats';
import { computeStudentFeeStatus, getStudentLedgerFees } from '../utils/grading';
import { maskPhone, maskAddress } from '../utils/privacy';
import StudentSisPanels, { ENROLMENT_STATUS_STYLES } from '../components/StudentSisPanels';
import StudentImportModal from '../components/StudentImportModal';
import ReportCardModal from '../components/ReportCardModal';
import type { EnrolmentStatus } from '../types';

const ALLOWED_ADMIN_ROLES = new Set<UserRole>(['TenantAdmin', 'HeadTeacher', 'PlatformOwner']);

const WEAK_PINS = new Set([
  '000000', '111111', '222222', '333333', '444444', '555555',
  '666666', '777777', '888888', '999999', '123456', '654321',
]);

function generateSixDigitPin(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const candidate = String(100000 + (buf[0] % 900000));
  if (WEAK_PINS.has(candidate)) return generateSixDigitPin();
  return candidate;
}

function suggestStudentUsername(fullName: string, existingUsers: UserAccount[]): string {
  const cleaned = (fullName || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let base = 'student';
  if (cleaned.length === 1) {
    base = cleaned[0];
  } else if (cleaned.length >= 2) {
    base = `${cleaned[0][0]}${cleaned[cleaned.length - 1]}`;
  }
  if (base.length < 3) base = `${base}stu`;

  const taken = new Set(existingUsers.map((u) => u.username.toLowerCase()));
  if (!taken.has(base)) return base;
  let counter = 2;
  while (taken.has(`${base}${counter}`)) counter += 1;
  return `${base}${counter}`;
}

function computeNextStudentId(students: Student[], schoolId: string): string {
  const normalizedSchool = schoolId.trim().toLowerCase();
  let maxId = 0;
  const taken = new Set<string>();
  for (const s of students) {
    if (s.schoolId && s.schoolId.trim().toLowerCase() !== normalizedSchool) continue;
    const code = (s.nationalId || '').trim();
    if (!code) continue;
    taken.add(code.toLowerCase());
    const match = code.match(/^STU-(\d+)$/i);
    if (match) {
      const num = parseInt(match[1], 10);
      if (Number.isFinite(num) && num > maxId) maxId = num;
    }
  }
  let candidate = '';
  do {
    maxId += 1;
    candidate = `STU-${String(maxId).padStart(5, '0')}`;
  } while (taken.has(candidate.toLowerCase()));
  return candidate;
}

interface IssuedStudentCreds {
  fullName: string;
  username: string;
  schoolCode: string;
  pin: string;
  isReset?: boolean;
  offlineSaved?: boolean;
}

async function createLoginForStudent(params: {
  studentId: number;
  fullName: string;
  username: string;
  tempPin: string;
  schoolId: string;
  actorId: string;
  actorName: string;
}): Promise<{ ok: boolean; creds?: IssuedStudentCreds; error?: string }> {
  const normalizedUsername = params.username.trim().toLowerCase().replace(/\s+/g, '');
  if (!params.fullName.trim()) {
    return { ok: false, error: 'Student full name is required.' };
  }
  if (normalizedUsername.length < 3) {
    return { ok: false, error: 'Username must be at least 3 characters with no spaces.' };
  }
  if (!/^\d{6}$/.test(params.tempPin)) {
    return { ok: false, error: 'Temporary PIN must be exactly 6 digits (0–9).' };
  }
  if (WEAK_PINS.has(params.tempPin)) {
    return { ok: false, error: 'That 6-digit PIN is too easy to guess. Click Generate for a safer PIN.' };
  }

  const allUsers = await db.users.toArray();
  const duplicate = allUsers.find(
    (u) =>
      u.username.toLowerCase() === normalizedUsername &&
      (u.schoolId || 'comfort-academy').toLowerCase() === params.schoolId.toLowerCase()
  );
  if (duplicate) {
    return {
      ok: false,
      error: `Username "${normalizedUsername}" is already taken in this school. Choose another username or switch to "Link Existing User".`,
    };
  }

  const newId = `usr-${crypto.randomUUID ? crypto.randomUUID() : Date.now()}`;
  const apiPayload = {
    id: newId,
    schoolId: params.schoolId,
    fullName: params.fullName.trim(),
    username: normalizedUsername,
    role: 'Student' as UserRole,
    tempPin: params.tempPin,
    linkedStudentIds: [params.studentId],
  };

  const hasCloudSession = await ensureCloudSession();
  if (!hasCloudSession) {
    return {
      ok: false,
      error: 'Needs internet: creating a student user login requires an active online connection.',
    };
  }
  const res = await apiFetch('/api/users', {
    method: 'POST',
    body: apiPayload,
  });
  if (res.offline) {
    return {
      ok: false,
      error: 'Needs internet: creating a student user login requires an active online connection.',
    };
  }
  if (!res.ok) {
    return { ok: false, error: res.error || 'Could not create student user account on the server.' };
  }

  const hashedPin = await hashSecret(params.tempPin);
  const newUser: UserAccount = {
    id: newId,
    schoolId: params.schoolId,
    username: normalizedUsername,
    pinHash: hashedPin,
    mustChangePin: true,
    role: 'Student',
    fullName: params.fullName.trim(),
    linkedStudentIds: [params.studentId],
  };

  await db.transaction('rw', [db.users, db.students, db.auditLogs], async () => {
    await db.users.put(newUser);
    await db.students.update(params.studentId, {
      userId: newId,
      username: normalizedUsername,
      schoolId: params.schoolId,
      updatedAt: new Date().toISOString(),
    });
    await db.auditLogs.add({
      timestamp: new Date().toISOString(),
      actorId: params.actorId,
      actorName: params.actorName,
      schoolId: params.schoolId,
      action: 'STUDENT_LOGIN_CREATED',
      details: `Created Student login "@${normalizedUsername}" for "${params.fullName.trim()}". Synced to D1.`,
    });
  });

  void flushPendingCloudMutations();

  return {
    ok: true,
    creds: {
      fullName: newUser.fullName,
      username: newUser.username,
      schoolCode: params.schoolId,
      pin: params.tempPin,
      isReset: false,
      offlineSaved: false,
    },
  };
}

async function linkExistingUserToStudent(params: {
  studentId: number;
  studentFullName: string;
  user: UserAccount;
  schoolId: string;
  actorId: string;
  actorName: string;
}): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction('rw', [db.users, db.students, db.auditLogs], async () => {
    // Clear any previous student record pointing to this userId
    const allStudents = await db.students.toArray();
    for (const s of allStudents) {
      if (s.id !== undefined && s.id !== params.studentId && s.userId === params.user.id) {
        await db.students.update(s.id, { userId: undefined, username: undefined, updatedAt: now });
      }
    }
    // Clear any previous user pointing exclusively to this student
    const allUsers = await db.users.toArray();
    for (const u of allUsers) {
      if (u.id !== params.user.id && u.role === 'Student' && u.linkedStudentIds?.includes(params.studentId)) {
        await db.users.update(u.id, {
          linkedStudentIds: u.linkedStudentIds.filter((id) => id !== params.studentId),
        });
      }
    }

    await db.users.update(params.user.id, {
      linkedStudentIds: [params.studentId],
      fullName: params.studentFullName,
      schoolId: params.user.schoolId || params.schoolId,
    });
    await db.students.update(params.studentId, {
      userId: params.user.id,
      username: params.user.username,
      schoolId: params.schoolId,
      updatedAt: now,
    });
    await db.auditLogs.add({
      timestamp: now,
      actorId: params.actorId,
      actorName: params.actorName,
      schoolId: params.schoolId,
      action: 'STUDENT_ACCOUNT_LINKED',
      details: `Linked student "${params.studentFullName}" with existing Student user "@${params.user.username}".`,
    });
  });

  if (await ensureCloudSession()) {
    void apiFetch(`/api/users/${encodeURIComponent(params.user.id)}/links`, {
      method: 'PATCH',
      body: { linkedStudentIds: [params.studentId] },
    });
  }
  void flushPendingCloudMutations();
}

async function resetPinForStudent(params: {
  student: Student;
  user: UserAccount;
  schoolId: string;
  actorId: string;
  actorName: string;
}): Promise<{ ok: boolean; creds?: IssuedStudentCreds; error?: string }> {
  const newPin = generateSixDigitPin();
  const hasCloudSession = await ensureCloudSession();
  if (!hasCloudSession) {
    return { ok: false, error: 'Needs internet: resetting a student PIN requires an active online connection.' };
  }
  const res = await apiFetch(`/api/users/${encodeURIComponent(params.user.id)}/reset-pin`, {
    method: 'POST',
    body: { newPin },
  });
  if (res.offline) {
    return { ok: false, error: 'Needs internet: resetting a student PIN requires an active online connection.' };
  }
  if (!res.ok) {
    return { ok: false, error: res.error || 'Could not reset student PIN on the server.' };
  }

  const pinHash = await hashSecret(newPin);
  await db.users.update(params.user.id, { pinHash, mustChangePin: true });
  await db.auditLogs.add({
    timestamp: new Date().toISOString(),
    actorId: params.actorId,
    actorName: params.actorName,
    schoolId: params.schoolId,
    action: 'STUDENT_PIN_RESET',
    details: `Reset 6-digit PIN for student "${params.student.fullName}" (@${params.user.username}). Synced to D1.`,
  });

  return {
    ok: true,
    creds: {
      fullName: params.student.fullName,
      username: params.user.username,
      schoolCode: params.user.schoolId || params.schoolId,
      pin: newPin,
      isReset: true,
      offlineSaved: false,
    },
  };
}

async function saveStudentOnlineFirst(
  studentData: Student,
  existingId?: number
): Promise<{ status: 'saved' | 'pending' | 'error'; id?: number; data?: Student; error?: string }> {
  const schoolId = studentData.schoolId || 'comfort-academy';
  const now = new Date().toISOString();
  let localId = existingId;

  await runWithoutCloudSyncEcho(async () => {
    if (localId !== undefined) {
      await db.students.put({ ...studentData, id: localId, updatedAt: now });
    } else {
      const assigned = await db.students.add({ ...studentData, createdAt: studentData.createdAt || now, updatedAt: now });
      localId = Number(assigned);
    }
  });

  const savedRecord: Student = {
    ...studentData,
    id: localId,
    schoolId,
    createdAt: studentData.createdAt || now,
    updatedAt: now,
  };

  const onlineReady = typeof navigator === 'undefined' ? true : navigator.onLine;
  if (onlineReady && (await ensureCloudSession())) {
    const uuid =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const res = await apiFetch<{
      ok?: boolean;
      results?: Array<{
        status: string;
        error?: string;
        conflictId?: string;
        version?: number;
        studentCode?: string;
      }>;
      error?: string;
    }>('/api/sync/outbox', {
      method: 'POST',
      body: {
        schoolId,
        items: [
          {
            uuid,
            action: 'record_mutation',
            entity: 'students',
            recordId: String(localId),
            operation: 'upsert',
            baseVersion: typeof studentData.version === 'number' ? studentData.version : undefined,
            deviceTime: now,
            data: savedRecord as unknown as Record<string, unknown>,
          },
        ],
      },
      timeoutMs: 12000,
    });

    const itemRes = res.data?.results?.[0];
    if (res.ok && itemRes?.status === 'Synced') {
      const confirmed: Student = {
        ...savedRecord,
        nationalId: itemRes.studentCode || savedRecord.nationalId,
        syncStatus: 'Synced',
        version:
          typeof itemRes.version === 'number'
            ? itemRes.version
            : typeof studentData.version === 'number'
              ? studentData.version + 1
              : 1,
      };
      await runWithoutCloudSyncEcho(async () => {
        if (localId !== undefined) {
          await db.students.put(confirmed);
        }
      });
      return { status: 'saved', id: localId, data: confirmed };
    }
    if (!res.offline && res.status !== 401) {
      const msg = itemRes?.error || res.error || `Failed to save student to D1 (${res.status}).`;
      await runWithoutCloudSyncEcho(async () => {
        if (localId !== undefined) {
          await db.students.update(localId, { syncStatus: itemRes?.status === 'Conflict' ? 'Conflict' : 'Failed' });
        }
      });
      return { status: 'error', id: localId, data: savedRecord, error: msg };
    }
  }

  // Offline fallback: queue persistently for reconnect sync
  const pendingRecord: Student = { ...savedRecord, syncStatus: 'Pending' };
  await runWithoutCloudSyncEcho(async () => {
    if (localId !== undefined) {
      await db.students.update(localId, { syncStatus: 'Pending' });
    }
  });
  await enqueueSyncAction('record_mutation', pendingRecord as unknown as Record<string, unknown>, schoolId, {
    entity: 'students',
    recordId: String(localId),
    operation: 'upsert',
    baseVersion: typeof studentData.version === 'number' ? studentData.version : undefined,
  });
  return { status: 'pending', id: localId, data: pendingRecord };
}

export default function Students() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const settings = getSettings(activeSchoolId);
  const canManageLogins = !!session?.role && ALLOWED_ADMIN_ROLES.has(session.role);

  const [activeTab, setActiveTab] = useState<'directory' | 'attendance'>('directory');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedStudent, setSelectedStudent] = useState<Student | null>(null);
  const [isAdding, setIsAdding] = useState(false);
  const [editingStudent, setEditingStudent] = useState<Student | null>(null);
  const [selectedStudentIds, setSelectedStudentIds] = useState<Set<number>>(new Set());
  const [previewStudentId, setPreviewStudentId] = useState<number | null>(null);
  const [loginModalStudent, setLoginModalStudent] = useState<Student | null>(null);
  const [issuedCreds, setIssuedCreds] = useState<IssuedStudentCreds | null>(null);
  const [actionError, setActionError] = useState('');
  const [actionSuccess, setActionSuccess] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | EnrolmentStatus>('ALL');
  const [showImportModal, setShowImportModal] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void autoLinkStudentAccounts(activeSchoolId);
    void pullCloudTruth({ schoolId: activeSchoolId, forceFull: true }).then(() => {
      if (!cancelled) void autoLinkStudentAccounts(activeSchoolId);
    });
    return () => {
      cancelled = true;
    };
  }, [activeSchoolId]);

  const allSchoolStudents = useLiveQuery(
    async () => {
      const target = activeSchoolId.toLowerCase();
      const raw = (await db.students.reverse().toArray()).filter(
        (s) => !s.schoolId || s.schoolId.toLowerCase() === target
      );
      return dedupeStudents(raw);
    },
    [activeSchoolId]
  );

  const students = useMemo(() => {
    if (!allSchoolStudents) return undefined;
    const byStatus =
      statusFilter === 'ALL'
        ? allSchoolStudents
        : allSchoolStudents.filter((s) => (s.enrolmentStatus || 'Enrolled') === statusFilter);
    if (!searchQuery) return byStatus;
    const lowerQ = searchQuery.toLowerCase();
    return byStatus.filter(
      (s) =>
        s.fullName.toLowerCase().includes(lowerQ) ||
        (s.nationalId || '').toLowerCase().includes(lowerQ) ||
        (s.username || '').toLowerCase().includes(lowerQ)
    );
  }, [allSchoolStudents, searchQuery, statusFilter]);

  const familyCounts = useMemo(() => {
    const counts = new Map<string, number>();
    (allSchoolStudents || []).forEach((s) => {
      if (s.familyId) {
        counts.set(s.familyId, (counts.get(s.familyId) || 0) + 1);
      }
    });
    return counts;
  }, [allSchoolStudents]);

  const classes = useLiveQuery(
    async () => {
      const target = activeSchoolId.toLowerCase();
      const all = await db.classes.toArray();
      return all.filter((c) => !c.schoolId || c.schoolId.toLowerCase() === target);
    },
    [activeSchoolId]
  ) || [];

  const allSchoolFees = useLiveQuery(
    async () => {
      const target = activeSchoolId.toLowerCase();
      const all = await db.fees.toArray();
      return all.filter((f) => (!f.schoolId || f.schoolId.toLowerCase() === target) && f.reversalStatus !== 'Reversed');
    },
    [activeSchoolId]
  ) || [];

  const schoolRecord = useLiveQuery(
    async () => db.schools.get(activeSchoolId),
    [activeSchoolId]
  );

  const allSchoolUsers = useLiveQuery(
    async () => {
      const target = activeSchoolId.toLowerCase();
      const all = await db.users.toArray();
      return all.filter((u) => !u.schoolId || u.schoolId.toLowerCase() === target);
    },
    [activeSchoolId]
  ) || [];

  const classMap = useMemo(() => {
    const map = new Map<number, string>();
    classes.forEach((c) => {
      if (c.id !== undefined) map.set(c.id, c.name);
    });
    return map;
  }, [classes]);

  const findLinkedUser = (student: Student): UserAccount | undefined => {
    if (student.userId) {
      const byId = allSchoolUsers.find((u) => u.id === student.userId);
      if (byId) return byId;
    }
    if (student.id !== undefined) {
      const byLink = allSchoolUsers.find(
        (u) => u.role === 'Student' && u.linkedStudentIds?.includes(student.id!)
      );
      if (byLink) return byLink;
    }
    return undefined;
  };

  const handleQuickResetPin = async (student: Student, user: UserAccount) => {
    if (!session) return;
    setActionError('');
    const result = await resetPinForStudent({
      student,
      user,
      schoolId: activeSchoolId,
      actorId: session.userId || 'admin',
      actorName: session.fullName || 'Administrator',
    });
    if (result.ok && result.creds) {
      setIssuedCreds(result.creds);
    } else {
      setActionError(result.error || 'Could not reset student PIN.');
    }
  };

  const toggleSelectAll = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.checked) {
      setSelectedStudentIds(new Set(students?.map(s => s.id!).filter(Boolean) || []));
    } else {
      setSelectedStudentIds(new Set());
    }
  };

  const toggleSelectStudent = (e: React.MouseEvent | React.ChangeEvent<HTMLInputElement>, id: number) => {
    e.stopPropagation();
    const newSet = new Set(selectedStudentIds);
    if (newSet.has(id)) newSet.delete(id);
    else newSet.add(id);
    setSelectedStudentIds(newSet);
  };

  const handleBulkPrint = () => {
    const el = document.getElementById('bulk-print-container');
    if (el) {
      downloadElementAsPDF(el, `Bulk_Student_ID_Cards.pdf`, false);
    }
  };

  const handlePrintStudentList = async () => {
    try {
      const allStudents = await db.students.reverse().toArray();
      const classes = await db.classes.toArray();
      const classMap = new Map(classes.map(c => [c.id, c.name]));
      
      const themeColor = settings.themeColor || '#0284c7';
      const logoHtml = settings.schoolLogo 
        ? `<div class="logo-wrapper"><img src="${settings.schoolLogo}" alt="School Logo" class="logo" /></div>`
        : '';

      const studentRows = allStudents.map((s, idx) => {
        const className = s.schoolData?.classId 
          ? (classMap.get(s.schoolData.classId) || `Class #${s.schoolData.classId}`) 
          : 'Unassigned';
        const guardianList = s.guardianData && s.guardianData.length > 0 
          ? s.guardianData.map(g => `<strong>${g.name}</strong> (${g.relation})<br/>📞 ${g.contact}`).join('<div style="margin-top: 4px; border-top: 1px dashed #e2e8f0; padding-top: 4px;"></div>') 
          : '<span style="color: #94a3b8; font-style: italic;">No guardians recorded</span>';
        return `
          <tr>
            <td style="text-align: center; font-weight: 600; color: #64748b;">${idx + 1}</td>
            <td style="font-weight: 700; color: #0f172a;">${s.fullName}</td>
            <td><code>${s.nationalId}</code></td>
            <td><span class="badge ${s.schoolData?.classId ? 'badge-primary' : 'badge-secondary'}">${className}</span></td>
            <td style="text-transform: capitalize;">${s.gender}</td>
            <td class="guardian-info">${guardianList}</td>
          </tr>
        `;
      }).join('');

      const html = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <title>Official Students Directory</title>
          <style>
            @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap');
            @page {
              size: A4 portrait;
              margin: 15mm;
            }
            body {
              font-family: 'Inter', sans-serif;
              color: #1e293b;
              margin: 0;
              padding: 0;
              line-height: 1.4;
              background: #ffffff;
            }
            .header-container {
              display: flex;
              align-items: center;
              border-bottom: 3px solid ${themeColor};
              padding-bottom: 16px;
              margin-bottom: 24px;
            }
            .logo-wrapper {
              margin-right: 20px;
            }
            .logo {
              max-height: 70px;
              max-width: 70px;
              object-fit: contain;
            }
            .school-info {
              flex-grow: 1;
            }
            .school-name {
              font-size: 24px;
              font-weight: 800;
              color: #0f172a;
              line-height: 1.2;
              margin: 0 0 4px 0;
              text-transform: uppercase;
              letter-spacing: -0.5px;
            }
            .school-motto {
              font-size: 12px;
              font-style: italic;
              color: #475569;
              margin: 0 0 8px 0;
            }
            .school-metadata {
              font-size: 11px;
              color: #64748b;
              display: flex;
              flex-wrap: wrap;
              gap: 12px;
            }
            .report-title-container {
              margin-bottom: 20px;
              display: flex;
              justify-content: space-between;
              align-items: flex-end;
              border-bottom: 1px solid #e2e8f0;
              padding-bottom: 8px;
            }
            .report-title {
              font-size: 18px;
              font-weight: 700;
              color: #1e293b;
              margin: 0;
              letter-spacing: -0.3px;
            }
            .report-date {
              font-size: 11px;
              color: #64748b;
            }
            .stats-grid {
              display: grid;
              grid-template-columns: repeat(3, 1fr);
              gap: 12px;
              margin-bottom: 24px;
            }
            .stats-card {
              background: #f8fafc;
              border: 1px solid #e2e8f0;
              padding: 10px;
              border-radius: 8px;
              text-align: center;
            }
            .stats-val {
              font-size: 18px;
              font-weight: 700;
              color: ${themeColor};
            }
            .stats-lbl {
              font-size: 9px;
              font-weight: 600;
              text-transform: uppercase;
              color: #64748b;
              margin-top: 2px;
            }
            table {
              width: 100%;
              border-collapse: collapse;
              margin-bottom: 30px;
              font-size: 11px;
            }
            th {
              background-color: #f1f5f9;
              color: #475569;
              font-weight: 700;
              text-align: left;
              padding: 8px 10px;
              border-bottom: 2px solid #cbd5e1;
              text-transform: uppercase;
              font-size: 10px;
              letter-spacing: 0.5px;
            }
            td {
              padding: 8px 10px;
              border-bottom: 1px solid #e2e8f0;
              color: #334155;
              vertical-align: top;
            }
            tr:nth-child(even) {
              background-color: #f8fafc;
            }
            code {
              font-family: monospace;
              font-weight: 600;
              color: #0f172a;
              background-color: #f1f5f9;
              padding: 2px 4px;
              border-radius: 4px;
            }
            .guardian-info {
              font-size: 11px;
              color: #475569;
            }
            .badge {
              display: inline-block;
              padding: 2px 6px;
              font-size: 9px;
              font-weight: 700;
              border-radius: 4px;
              text-transform: uppercase;
            }
            .badge-primary {
              background-color: #e0f2fe;
              color: #0369a1;
              border: 1px solid #bae6fd;
            }
            .badge-secondary {
              background-color: #f1f5f9;
              color: #475569;
              border: 1px solid #e2e8f0;
            }
            .footer {
              border-top: 1px solid #e2e8f0;
              padding-top: 10px;
              margin-top: 40px;
              font-size: 9px;
              color: #94a3b8;
              text-align: center;
              page-break-inside: avoid;
            }
            @media print {
              body {
                -webkit-print-color-adjust: exact;
                print-color-adjust: exact;
              }
              thead {
                display: table-header-group;
              }
              tr {
                break-inside: avoid;
              }
            }
          </style>
        </head>
        <body>
          <div class="header-container">
            ${logoHtml}
            <div class="school-info">
              <h1 class="school-name">${settings.schoolName || 'Comfort School Manager'}</h1>
              ${settings.schoolMotto ? `<div class="school-motto">${settings.schoolMotto}</div>` : ''}
              <div class="school-metadata">
                ${settings.schoolContact ? `<span>📞 ${settings.schoolContact}</span>` : ''}
                ${settings.schoolPhone ? `<span>📱 ${settings.schoolPhone}</span>` : ''}
                ${settings.schoolAddress ? `<span>📍 ${settings.schoolAddress}</span>` : ''}
              </div>
            </div>
          </div>

          <div class="report-title-container">
            <h2 class="report-title">Official Student Directory</h2>
            <div class="report-date">Date: ${new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}</div>
          </div>

          <div class="stats-grid">
            <div class="stats-card">
              <div class="stats-val">${allStudents.length}</div>
              <div class="stats-lbl">Total Students</div>
            </div>
            <div class="stats-card">
              <div class="stats-val">${allStudents.filter(s => s.gender === 'Male').length}</div>
              <div class="stats-lbl">Male Students</div>
            </div>
            <div class="stats-card">
              <div class="stats-val">${allStudents.filter(s => s.gender === 'Female').length}</div>
              <div class="stats-lbl">Female Students</div>
            </div>
          </div>

          <table>
            <thead>
              <tr>
                <th style="width: 40px; text-align: center;">No.</th>
                <th>Student Name</th>
                <th>Student ID</th>
                <th>Class</th>
                <th>Gender</th>
                <th>Primary Guardian & Contact</th>
              </tr>
            </thead>
            <tbody>
              ${studentRows.length > 0 ? studentRows : `<tr><td colspan="6" style="text-align: center; padding: 24px 10px; color: #64748b;">No student records found in database.</td></tr>`}
            </tbody>
          </table>

          <div class="footer">
            ${settings.schoolName || 'Comfort School Manager'} &bull; Generated dynamically via Cloud Student Ledger system.
          </div>
        </body>
        </html>
      `;

      downloadPDF(html, `${(settings.schoolName || 'School').replace(/\s+/g, '_')}_Student_Directory.pdf`);
    } catch (error) {
      console.error("Print generation crashed:", error);
      setActionError("Failed to compile the student directory table. Ensure records are correct.");
    }
  };

  return (
    <div className="flex flex-col h-full space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 print:hidden">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 tracking-tight">Students &amp; Attendance</h2>
          <p className="text-gray-500 mt-1">Manage student profiles, guardians, and daily attendance logs.</p>
        </div>
        {activeTab === 'directory' && (
          <div className="flex flex-wrap items-center gap-2">
            {canManageLogins && (
              <button
                type="button"
                onClick={() => setShowImportModal(true)}
                className="glow-interactive bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-300 px-3.5 py-2 rounded-lg font-bold text-sm flex items-center gap-2 hover:bg-emerald-100 dark:hover:bg-emerald-900/40 cursor-pointer shadow-sm"
              >
                <Upload className="w-4 h-4" />
                Import CSV
              </button>
            )}
            <button 
              onClick={handlePrintStudentList}
              className="glow-interactive bg-white dark:bg-slate-800 border border-gray-300 dark:border-cyan-900/40 text-gray-750 dark:text-gray-300 px-4 py-2 rounded-lg font-medium flex items-center gap-2 hover:bg-gray-50 dark:hover:bg-slate-700 transition-colors cursor-pointer shadow-sm animate-none"
            >
              <Download className="w-4 h-4" />
              Print List
            </button>
            <button 
              onClick={() => setIsAdding(true)}
              className="glow-interactive bg-primary text-white px-4 py-2 rounded-lg font-medium flex items-center gap-2 hover:bg-primary/90 transition-colors cursor-pointer shadow-sm"
            >
              <Plus className="w-4 h-4" />
              Add Student
            </button>
          </div>
        )}
      </div>

      {/* Tabs Switcher */}
      <div className="flex border-b border-gray-200 dark:border-cyan-900/15 print:hidden">
        <button
          onClick={() => setActiveTab('directory')}
          className={`py-2 px-4 font-bold text-xs uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-1.5 ${
            activeTab === 'directory' 
              ? 'border-primary text-primary' 
              : 'border-transparent text-gray-400 hover:text-gray-750 dark:hover:text-cyan-300'
          }`}
        >
          <Users className="w-3.5 h-3.5" />
          Students Directory
        </button>
        <button
          onClick={() => setActiveTab('attendance')}
          className={`py-2 px-4 font-bold text-xs uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-1.5 ${
            activeTab === 'attendance' 
              ? 'border-primary text-primary' 
              : 'border-transparent text-gray-400 hover:text-gray-750 dark:hover:text-cyan-300'
          }`}
        >
          <CheckSquare className="w-3.5 h-3.5" />
          Attendance Tracking
        </button>
      </div>

      {activeTab === 'directory' ? (
        <>
          {/* Print-only Header */}
          <div className="hidden print:flex flex-col items-center mb-6 border-b pb-4 mt-2">
            {settings.schoolLogo && (
              <img src={settings.schoolLogo} alt="School Logo" className="h-16 object-contain mb-2" />
            )}
            <h1 className="text-2xl font-black">{settings.schoolName}</h1>
            {settings.schoolMotto && <p className="italic text-gray-600 text-sm mt-1">{settings.schoolMotto}</p>}
            {(settings.schoolPhone || settings.schoolContact) && (
              <p className="text-sm text-gray-500 mt-2">
                {[settings.schoolPhone, settings.schoolContact].filter(Boolean).join(' | ')}
              </p>
            )}
            {settings.schoolAddress && <p className="text-sm text-gray-500">{settings.schoolAddress}</p>}
            <h2 className="text-xl font-bold mt-6">Students Directory</h2>
          </div>

          <div className="table-container print:border-none print:shadow-none">
            <div className="p-4 border-b border-gray-250 dark:border-cyan-900/20 flex flex-col sm:flex-row items-center justify-between gap-3 print:hidden">
              <div className="relative flex-1 max-w-md w-full">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 dark:text-cyan-500/50 w-5 h-5" />
                <input 
                  type="text" 
                  placeholder="Search by name or ID..." 
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full pl-10 pr-4 py-2 bg-gray-50 dark:bg-slate-950/45 border border-gray-150 dark:border-cyan-900/30 rounded-lg text-gray-950 dark:text-white placeholder-gray-400 dark:placeholder-gray-550 focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary"
                />
              </div>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'ALL' | EnrolmentStatus)}
                aria-label="Filter by enrolment status"
                className="px-3 py-2 rounded-lg border border-gray-200 dark:border-cyan-900/30 bg-gray-50 dark:bg-slate-950/45 text-sm font-bold text-gray-800 dark:text-slate-200"
              >
                <option value="ALL">All Statuses</option>
                <option value="Enquiry">Enquiry</option>
                <option value="Applied">Applied</option>
                <option value="Verified">Verified</option>
                <option value="Enrolled">Enrolled</option>
                <option value="Suspended">Suspended</option>
                <option value="Graduated">Graduated</option>
                <option value="Withdrawn">Withdrawn</option>
              </select>
              {selectedStudentIds.size > 0 && (
                <button
                  onClick={handleBulkPrint}
                  className="bg-primary text-white px-4 py-2 rounded-lg font-bold text-sm shadow-md hover:bg-primary/90 flex items-center gap-2"
                >
                  <CreditCard className="w-4 h-4" /> Print {selectedStudentIds.size} IDs
                </button>
              )}
            </div>
            
            {actionSuccess && (
              <div className="mx-4 mt-3 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs font-bold text-emerald-700 dark:text-emerald-300 flex items-center justify-between">
                <span>{actionSuccess}</span>
                <button type="button" onClick={() => setActionSuccess('')} className="cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {actionError && (
              <div className="mx-4 mt-3 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-300 flex items-center justify-between">
                <span>{actionError}</span>
                <button type="button" onClick={() => setActionError('')} className="cursor-pointer">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            <div className="flex-1 overflow-auto">
              <table className="w-full text-left border-collapse">
                <thead className="table-header sticky top-0">
                  <tr>
                    <th className="py-3 px-4 w-12 text-center">
                      <input 
                        type="checkbox" 
                        className="rounded border-gray-300 text-primary focus:ring-primary"
                        checked={students?.length ? selectedStudentIds.size === students.length : false}
                        onChange={toggleSelectAll}
                      />
                    </th>
                    <th className="py-3 px-4 font-semibold">Name</th>
                    <th className="py-3 px-4 font-semibold">Student ID</th>
                    <th className="py-3 px-4 font-semibold">Class</th>
                    <th className="py-3 px-4 font-semibold">Fees</th>
                    <th className="py-3 px-4 font-semibold">Portal Login</th>
                    <th className="py-3 px-4 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-cyan-900/10 text-sm">
                  {students?.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-16 text-center">
                        <UserX className="w-16 h-16 mx-auto text-gray-300 dark:text-gray-600 mb-4" strokeWidth={1} />
                        <h3 className="text-gray-900 dark:text-gray-200 font-bold text-lg mb-1">No students registered</h3>
                        <p className="text-gray-500 dark:text-gray-400 text-sm max-w-sm mx-auto mb-4">You haven't added any students yet. Register your first student or use the CSV bulk importer in the Settings view.</p>
                        <button 
                          onClick={() => setIsAdding(true)}
                          className="bg-primary/10 text-primary dark:bg-primary/20 dark:text-cyan-400 px-4 py-2 rounded-lg font-bold text-sm hover:bg-primary/20 transition-colors inline-flex items-center gap-2"
                        >
                          <Plus className="w-4 h-4" /> Add your first student
                        </button>
                      </td>
                    </tr>
                  ) : (
                    students?.map(student => {
                      const linkedUser = findLinkedUser(student);
                      const studentCid = student.schoolData?.classId != null ? Number(student.schoolData.classId) : undefined;
                      const clsName = studentCid != null
                        ? classMap.get(studentCid) || `Class #${studentCid}`
                        : 'Unassigned';
                      return (
                      <tr 
                        key={student.id} 
                        onClick={() => setSelectedStudent(student)}
                        className="table-row cursor-pointer transition-colors"
                      >
                        <td className="py-3 px-4 text-center" onClick={e => e.stopPropagation()}>
                          <input 
                            type="checkbox" 
                            className="rounded border-gray-300 text-primary focus:ring-primary cursor-pointer"
                            checked={student.id ? selectedStudentIds.has(student.id) : false}
                            onChange={(e) => { e.stopPropagation(); toggleSelectStudent(e as any, student.id!); }}
                          />
                        </td>
                        <td className="py-3 px-4 font-bold text-gray-950 dark:text-white">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span>{student.fullName}</span>
                            {student.enrolmentStatus && student.enrolmentStatus !== 'Enrolled' && (
                              <span className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full ${ENROLMENT_STATUS_STYLES[student.enrolmentStatus]}`}>
                                {student.enrolmentStatus}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] font-medium text-slate-400 flex items-center gap-2">
                            <span>{student.gender}</span>
                            {student.familyId && (familyCounts.get(student.familyId) || 0) > 1 && (
                              <span className="text-indigo-600 dark:text-indigo-400 font-bold">
                                • {(familyCounts.get(student.familyId) || 1) - 1} sibling{(familyCounts.get(student.familyId) || 1) - 1 === 1 ? '' : 's'}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-gray-600 dark:text-cyan-100/70 font-mono text-xs">{student.nationalId}</td>
                        <td className="py-3 px-4">
                          <span className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-bold ${
                            student.schoolData?.classId
                              ? 'bg-primary/10 text-primary dark:bg-cyan-500/15 dark:text-cyan-300'
                              : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                          }`}>
                            {clsName}
                          </span>
                        </td>
                        <td className="py-3 px-4">
                          {(() => {
                            const stFees = getStudentLedgerFees(student, allSchoolFees);
                            const stClass = student.schoolData?.classId != null
                              ? classes.find((c) => c.id != null && Number(c.id) === Number(student.schoolData?.classId))
                              : undefined;
                            const expected = stClass?.feeAmount ?? schoolRecord?.standardFeeAmount ?? 0;
                            const feeStatus = computeStudentFeeStatus(stFees, expected);
                            return (
                              <span
                                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold ${
                                  feeStatus === 'Paid'
                                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                                    : feeStatus === 'Part Paid'
                                      ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                                      : 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                                }`}
                              >
                                {feeStatus}
                              </span>
                            );
                          })()}
                        </td>
                        <td className="py-3 px-4" onClick={e => e.stopPropagation()}>
                          {linkedUser ? (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-xs font-bold">
                              <UserCheck className="w-3 h-3" /> @{linkedUser.username}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-xs font-bold">
                              No Login
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right" onClick={e => e.stopPropagation()}>
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {canManageLogins && (
                              linkedUser ? (
                                <button
                                  type="button"
                                  onClick={() => void handleQuickResetPin(student, linkedUser)}
                                  className="px-2.5 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-500/30 text-[11px] font-bold inline-flex items-center gap-1 hover:bg-amber-100 cursor-pointer"
                                  title="Reset 6-digit login PIN"
                                >
                                  <RefreshCw className="w-3 h-3" /> Reset PIN
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setLoginModalStudent(student)}
                                  className="px-2.5 py-1.5 rounded-lg bg-primary text-white text-[11px] font-bold inline-flex items-center gap-1 hover:opacity-95 cursor-pointer"
                                  title="Assign or link login credentials"
                                >
                                  <KeyRound className="w-3 h-3" /> Assign Login
                                </button>
                              )
                            )}
                            <button
                              type="button"
                              onClick={() => setEditingStudent(student)}
                              className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-[11px] font-bold inline-flex items-center gap-1 hover:bg-primary/10 hover:text-primary hover:border-primary/30 transition-colors cursor-pointer"
                              title="Edit student details, class, subjects & login"
                            >
                              <Edit2 className="w-3 h-3" /> Edit
                            </button>
                            <button 
                              className="p-1.5 text-gray-400 hover:text-primary dark:text-cyan-500 rounded bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 dark:hover:bg-slate-700 transition-colors inline-flex cursor-pointer"
                              onClick={() => setPreviewStudentId(student.id!)}
                              title="Preview ID Card"
                            >
                              <CreditCard className="w-4 h-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {isAdding && (
            <StudentModal
              onClose={() => setIsAdding(false)}
              onCredsIssued={(creds) => setIssuedCreds(creds)}
              onSaved={(msg) => {
                setActionError('');
                setActionSuccess(msg);
                setTimeout(() => setActionSuccess(''), 6000);
              }}
            />
          )}

          {/* Off-screen Bulk Print Container */}
          <div style={{ position: 'absolute', top: '-9999px', left: '-9999px', pointerEvents: 'none' }}>
            <div id="bulk-print-container" className="flex flex-wrap items-start justify-start gap-4 p-4" style={{ width: '1024px', background: 'white' }}>
              {students?.filter(s => selectedStudentIds.has(s.id!)).map(student => (
                <div key={student.id} style={{ breakInside: 'avoid', pageBreakInside: 'avoid' }}>
                  <StudentIDCard id={`bulk-id-card-${student.id}`} student={student} />
                </div>
              ))}
            </div>
          </div>

          {editingStudent && (
            <StudentModal 
              initialData={editingStudent} 
              onClose={() => { setEditingStudent(null); setSelectedStudent(null); }} 
              onCredsIssued={(creds) => setIssuedCreds(creds)}
              onSaved={(msg) => {
                setActionError('');
                setActionSuccess(msg);
                setTimeout(() => setActionSuccess(''), 6000);
              }}
            />
          )}

          {loginModalStudent && (
            <StudentLoginModal
              student={loginModalStudent}
              schoolId={activeSchoolId}
              existingUsers={allSchoolUsers}
              onClose={() => setLoginModalStudent(null)}
              onCredsIssued={(creds) => {
                setLoginModalStudent(null);
                setIssuedCreds(creds);
              }}
              onLinked={() => setLoginModalStudent(null)}
            />
          )}

          {issuedCreds && (
            <IssuedStudentCredsModal
              creds={issuedCreds}
              onClose={() => setIssuedCreds(null)}
            />
          )}

          {previewStudentId && students && (
            <div className="fixed inset-0 bg-black/70 z-[60] flex items-center justify-center p-4 backdrop-blur-sm" onClick={() => setPreviewStudentId(null)}>
              <div 
                className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 rounded-2xl shadow-2xl overflow-hidden flex flex-col md:flex-row relative"
                onClick={e => e.stopPropagation()}
              >
                <div className="p-8 flex items-center justify-center bg-gray-50/50 dark:bg-slate-950/20 border-r border-gray-200 dark:border-cyan-900/30" id="preview-id-wrapper">
                  <StudentIDCard id="preview-student-id-card" student={students.find(s => s.id === previewStudentId)!} style={{ boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)' }} />
                </div>
                <div className="p-8 flex flex-col justify-center min-w-[200px] gap-4">
                  <h3 className="font-black text-xl text-gray-900 dark:text-white mb-2">ID Card Preview</h3>
                  
                  <button 
                    onClick={() => {
                      const el = document.getElementById('preview-student-id-card');
                      if (el) downloadElementAsPDF(el, `${students.find(s => s.id === previewStudentId)!.fullName}_ID.pdf`, true);
                    }}
                    className="flex items-center gap-2 px-4 py-3 bg-primary text-white rounded-xl font-bold shadow hover:bg-primary/90 transition-colors"
                  >
                    <Download className="w-5 h-5" /> Download PDF
                  </button>
                  
                  <button 
                    onClick={() => {
                      const el = document.getElementById('preview-student-id-card');
                      if (el) downloadElementAsImage(el, `${students.find(s => s.id === previewStudentId)!.fullName}_ID.jpg`);
                    }}
                    className="flex items-center gap-2 px-4 py-3 bg-cyan-600 text-white rounded-xl font-bold shadow hover:bg-cyan-700 transition-colors"
                  >
                    <Download className="w-5 h-5" /> Download JPEG
                  </button>

                  <button 
                    onClick={() => {
                      const el = document.getElementById('preview-student-id-card');
                      if (el) {
                        const studentName = students.find(s => s.id === previewStudentId)?.fullName || 'Student';
                        const html = `<html><head><title>${studentName} ID Card</title><style>body{margin:0;display:flex;justify-content:center;padding:24px;background:#fff;}</style></head><body>${el.outerHTML}</body></html>`;
                        downloadPDF(html, `${studentName}_Print_ID.pdf`);
                      }
                    }}
                    className="flex items-center gap-2 px-4 py-3 bg-slate-800 text-white rounded-xl font-bold shadow hover:bg-slate-900 transition-colors"
                  >
                    <CreditCard className="w-5 h-5" /> Print ID
                  </button>

                  <button 
                    onClick={() => setPreviewStudentId(null)}
                    className="flex items-center justify-center gap-2 px-4 py-3 bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-cyan-100 rounded-xl font-bold hover:bg-gray-200 dark:hover:bg-slate-700 transition-colors mt-auto"
                  >
                    Close Preview
                  </button>
                </div>
                <button onClick={() => setPreviewStudentId(null)} className="absolute top-4 right-4 text-gray-400 hover:text-gray-600 dark:hover:text-cyan-400 w-8 h-8 flex items-center justify-center rounded-full bg-gray-100 dark:bg-slate-800">
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>
          )}

          {selectedStudent && !editingStudent && (
            <StudentDetailsModal 
              student={selectedStudent} 
              linkedUser={findLinkedUser(selectedStudent)}
              canManageLogins={canManageLogins}
              activeSchoolId={activeSchoolId}
              onClose={() => setSelectedStudent(null)} 
              onEdit={() => setEditingStudent(selectedStudent)}
              onStudentUpdated={(updated) => setSelectedStudent(updated)}
              onOpenSibling={(sibling) => setSelectedStudent(sibling)}
              onAssignLogin={() => {
                setLoginModalStudent(selectedStudent);
                setSelectedStudent(null);
              }}
              onCredsIssued={(creds) => setIssuedCreds(creds)}
            />
          )}

          {showImportModal && (
            <StudentImportModal
              schoolId={activeSchoolId}
              existingStudents={allSchoolStudents || []}
              classes={classes}
              onClose={() => setShowImportModal(false)}
              onImported={(count) => {
                setActionSuccess(`Imported ${count} learner${count === 1 ? '' : 's'} successfully.`);
                setTimeout(() => setActionSuccess(''), 4000);
              }}
            />
          )}
        </>
      ) : (
        <AttendanceTracker />
      )}
    </div>
  );
}

const SUBJECT_OPTIONS = [
  'Mathematics',
  'English Language',
  'English Literature',
  'Geography',
  'Shona',
  'Ndebele',
  'Biology',
  'Business Studies',
  'Combined Science',
  'Physics',
  'Chemistry',
  'Commerce',
  'Accounting',
  'Economics',
  'History',
  'Heritage Studies',
  'Agriculture',
  'Computer Science',
  'Food and Nutrition',
  'Religious Studies',
  'Sociology',
  'Visual Arts',
  'English',
  'Literature',
];

function StudentModal({
  onClose,
  initialData,
  onCredsIssued,
  onSaved,
}: {
  onClose: () => void;
  initialData?: Student;
  onCredsIssued?: (creds: IssuedStudentCreds) => void;
  onSaved?: (message: string) => void;
}) {
  const session = getCurrentSession();
  const activeSchoolId = initialData?.schoolId || session?.schoolId || 'comfort-academy';
  const settings = getSettings(activeSchoolId);
  const canManageLogins = !!session?.role && ALLOWED_ADMIN_ROLES.has(session.role);
  const canEditStudentId = canManageLogins;
  const isEditing = Boolean(initialData?.id);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomActionsRef = useRef<HTMLDivElement | null>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const [fullName, setFullName] = useState(initialData?.fullName || '');
  const [dob, setDob] = useState(initialData?.dob || '');
  const [gender, setGender] = useState<'Male'|'Female'|'Other'>(initialData?.gender || 'Male');
  const [nationalId, setNationalId] = useState(initialData?.nationalId || '');
  const [physicalAddress, setPhysicalAddress] = useState(initialData?.physicalAddress || '');
  const [profilePhoto, setProfilePhoto] = useState<string>(initialData?.profilePhoto || '');
  const [photoInfo, setPhotoInfo] = useState<string>('');
  const [photoError, setPhotoError] = useState<string>('');
  const [compressingPhoto, setCompressingPhoto] = useState(false);

  // Portal login creation / linking (available on BOTH create AND edit)
  const [loginMode, setLoginMode] = useState<'none' | 'create' | 'link'>('none');
  const [loginUsername, setLoginUsername] = useState('');
  const [usernameTouched, setUsernameTouched] = useState(false);
  const [loginPin, setLoginPin] = useState(() => generateSixDigitPin());
  const [selectedExistingUserId, setSelectedExistingUserId] = useState('');
  const [loginError, setLoginError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [resettingPin, setResettingPin] = useState(false);
  const [saving, setSaving] = useState(false);

  const allSchoolUsers = useLiveQuery(
    async () => {
      const all = await db.users.toArray();
      return all.filter((u) => !u.schoolId || u.schoolId.toLowerCase() === activeSchoolId.toLowerCase());
    },
    [activeSchoolId]
  ) || [];

  const allSchoolStudents = useLiveQuery(
    async () => {
      const all = await db.students.toArray();
      return all.filter((s) => !s.schoolId || s.schoolId.toLowerCase() === activeSchoolId.toLowerCase());
    },
    [activeSchoolId]
  ) || [];

  const availableStudentUsers = useMemo(
    () => allSchoolUsers.filter((u) => u.role === 'Student'),
    [allSchoolUsers]
  );

  const existingLinkedUser = useMemo(() => {
    if (!initialData?.id) return undefined;
    if (initialData.userId) {
      const byId = allSchoolUsers.find((u) => u.id === initialData.userId);
      if (byId) return byId;
    }
    return allSchoolUsers.find(
      (u) => u.role === 'Student' && u.linkedStudentIds?.includes(initialData.id!)
    );
  }, [initialData?.id, initialData?.userId, allSchoolUsers]);

  useEffect(() => {
    if (!initialData?.nationalId?.trim()) {
      db.students.toArray().then((students) => {
        setNationalId((prev) => prev.trim() ? prev : computeNextStudentId(students, activeSchoolId));
      });
    }
  }, [initialData?.id, initialData?.nationalId, activeSchoolId]);

  const duplicateStudentIdOwner = useMemo(() => {
    const trimmed = nationalId.trim().toLowerCase();
    if (!trimmed) return undefined;
    return allSchoolStudents.find(
      (s) => s.id !== initialData?.id && (s.nationalId || '').trim().toLowerCase() === trimmed
    );
  }, [nationalId, allSchoolStudents, initialData?.id]);

  const updateScrollIndicator = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowScrollToBottom(remaining > 28);
  }, []);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    updateScrollIndicator();
    const onScroll = () => updateScrollIndicator();
    el.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', updateScrollIndicator);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updateScrollIndicator);
      ro.observe(el);
      const firstChild = el.firstElementChild;
      if (firstChild) ro.observe(firstChild);
    }
    return () => {
      el.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', updateScrollIndicator);
      ro?.disconnect();
    };
  }, [updateScrollIndicator]);

  const scrollToSaveActions = () => {
    if (bottomActionsRef.current) {
      bottomActionsRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
    } else if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTo({
        top: scrollContainerRef.current.scrollHeight,
        behavior: 'smooth',
      });
    }
  };

  const handleRegenerateStudentId = async () => {
    const all = await db.students.toArray();
    setNationalId(computeNextStudentId(all, activeSchoolId));
  };

  const [guardians, setGuardians] = useState<Guardian[]>(
    initialData?.guardianData?.length
      ? initialData.guardianData
      : [{ name: '', relation: '', contact: '', address: '' }]
  );
  const [classId, setClassId] = useState<string>(initialData?.schoolData?.classId?.toString() || '');
  const [assignedSubjects, setAssignedSubjects] = useState<string[]>(initialData?.schoolData?.assignedSubjects || []);
  const [showNewClassForm, setShowNewClassForm] = useState(false);
  const [newClassName, setNewClassName] = useState('');
  const [newClassTeacher, setNewClassTeacher] = useState('');
  const [newClassFee, setNewClassFee] = useState('');
  const [newClassError, setNewClassError] = useState('');

  const classes = useLiveQuery(
    async () => {
      const all = await db.classes.toArray();
      return all.filter(
        (c) => (!c.schoolId || c.schoolId.toLowerCase() === activeSchoolId.toLowerCase()) && c.status !== 'Archived'
      );
    },
    [activeSchoolId]
  ) || [];

  const getClassEnrolledCount = (clsId?: number) => {
    if (clsId == null) return 0;
    return allSchoolStudents.filter(
      (s) => s.schoolData?.classId != null && Number(s.schoolData.classId) === Number(clsId)
    ).length;
  };

  const selectedClassObj = useMemo(() => {
    if (!classId) return undefined;
    const numeric = Number(classId);
    return classes.find((c) => c.id != null && Number(c.id) === numeric);
  }, [classId, classes]);

  const classConfiguredSubjects = useMemo(() => {
    if (!selectedClassObj) return [];
    const fromTeachers = (selectedClassObj.subjectTeachers || []).map((st) => st.subject).filter(Boolean);
    const fromCourses = (selectedClassObj.courses || []).map((c) => c.code || c.title).filter(Boolean);
    return Array.from(new Set([...fromTeachers, ...fromCourses]));
  }, [selectedClassObj]);

  const handleClassSelectionChange = (nextVal: string) => {
    setClassId(nextVal);
    if (!nextVal) return;
    const nextCls = classes.find((c) => c.id != null && Number(c.id) === Number(nextVal));
    if (!nextCls) return;
    const nextSubjs = Array.from(
      new Set([
        ...(nextCls.subjectTeachers || []).map((st) => st.subject).filter(Boolean),
        ...(nextCls.courses || []).map((c) => c.code || c.title).filter(Boolean),
      ])
    );
    // Auto-select all class subjects if student has none picked yet
    if (nextSubjs.length > 0 && assignedSubjects.length === 0) {
      setAssignedSubjects(nextSubjs);
    }
  };

  const handleCreateClassInline = async () => {
    setNewClassError('');
    if (!newClassName.trim()) {
      setNewClassError('Please enter a class name.');
      return;
    }
    const existing = classes.find(
      (c) =>
        c.name.trim().toLowerCase() === newClassName.trim().toLowerCase() &&
        (!c.schoolId || c.schoolId === activeSchoolId)
    );
    if (existing?.id) {
      setClassId(String(existing.id));
      setShowNewClassForm(false);
      setNewClassName('');
      setNewClassTeacher('');
      setNewClassFee('');
      return;
    }
    const feeVal = parseFloat(newClassFee);
    const result = await createClassOnlineFirst({
      schoolId: activeSchoolId,
      name: newClassName.trim(),
      assignedTeacherName: newClassTeacher.trim() || undefined,
      feeAmount: !Number.isNaN(feeVal) && feeVal > 0 ? feeVal : undefined,
      subjectTeachers: [],
      courses: [],
      timetable: [],
    });
    if (result.status !== 'saved' && result.status !== 'pending') {
      setNewClassError(result.error || 'Could not create class in the database. Please try again.');
      return;
    }
    if (!result.data?.id) {
      setNewClassError('Class was created but did not return an ID. Please refresh.');
      return;
    }
    setClassId(String(result.data.id));
    setShowNewClassForm(false);
    setNewClassName('');
    setNewClassTeacher('');
    setNewClassFee('');
  };

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPhotoError('');
    if (!file.type.startsWith('image/')) {
      setPhotoError('Please select a valid image file (JPG, PNG, or WebP).');
      e.target.value = '';
      return;
    }
    setCompressingPhoto(true);
    try {
      const originalKb = Math.max(1, Math.round(file.size / 1024));
      const dataUrl = await compressImageToDataUrl(file, { maxDimension: 512, targetMaxBytes: 90 * 1024 });
      const base64Bytes = Math.round(((dataUrl.split(',')[1] || '').length * 3) / 4);
      const compressedKb = Math.max(1, Math.round(base64Bytes / 1024));
      const savedPct = originalKb > compressedKb ? Math.round(((originalKb - compressedKb) / originalKb) * 100) : 0;
      setProfilePhoto(dataUrl);
      setPhotoInfo(
        savedPct > 0
          ? `Compressed: ${compressedKb} KB (saved ${savedPct}%)`
          : `Ready: ${compressedKb} KB`
      );
    } catch {
      setPhotoError('Could not compress that photo. Please try a different image.');
    } finally {
      setCompressingPhoto(false);
      e.target.value = '';
    }
  };

  const handleGuardianChange = (index: number, field: keyof Guardian, value: string) => {
    const updated = [...guardians];
    updated[index] = { ...updated[index], [field]: value };
    setGuardians(updated);
  };

  const addGuardian = () => {
    setGuardians([...guardians, { name: '', relation: '', contact: '', address: '' }]);
  };

  const removeGuardian = (index: number) => {
    setGuardians(guardians.filter((_, i) => i !== index));
  };

  const handleInlineResetPin = async () => {
    if (!initialData?.id || !existingLinkedUser || !session) return;
    setLoginError('');
    setResettingPin(true);
    try {
      const result = await resetPinForStudent({
        student: { ...initialData, fullName: fullName.trim() || initialData.fullName },
        user: existingLinkedUser,
        schoolId: activeSchoolId,
        actorId: session.userId || 'admin',
        actorName: session.fullName || 'Administrator',
      });
      if (!result.ok) {
        setLoginError(result.error || 'Could not reset student PIN.');
        return;
      }
      if (result.creds) onCredsIssued?.(result.creds);
    } finally {
      setResettingPin(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    setSaveError('');

    if (!fullName.trim()) {
      setSaveError('Student full name is required.');
      scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    let finalStudentId = nationalId.trim();
    if (!finalStudentId) {
      const all = await db.students.toArray();
      finalStudentId = computeNextStudentId(all, activeSchoolId);
      setNationalId(finalStudentId);
    }

    const dupOwner = allSchoolStudents.find(
      (s) => s.id !== initialData?.id && (s.nationalId || '').trim().toLowerCase() === finalStudentId.toLowerCase()
    );
    if (dupOwner) {
      setSaveError(`Student ID "${finalStudentId}" is already assigned to ${dupOwner.fullName}. Please customise it or click Auto.`);
      scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    setSaving(true);
    try {
      const validGuardians = guardians
        .filter((g) => g.name.trim() !== '')
        .map((g) => ({
          ...g,
          name: g.name.trim(),
          relation: g.relation.trim(),
          contact: g.contact.trim(),
          address: g.address.trim(),
        }));
      const now = new Date().toISOString();
      const parsedClassId = classId ? Number(classId) : undefined;
      const resolvedSubjects =
        assignedSubjects.length > 0
          ? assignedSubjects
          : classConfiguredSubjects.length > 0
            ? classConfiguredSubjects
            : initialData?.schoolData?.assignedSubjects || [];

      const studentData: Student = {
        ...(initialData || {}),
        schoolId: activeSchoolId,
        fullName: fullName.trim(),
        dob,
        gender,
        nationalId: finalStudentId,
        physicalAddress: physicalAddress.trim(),
        profilePhoto,
        guardianData: validGuardians,
        userId: existingLinkedUser?.id || initialData?.userId,
        username: existingLinkedUser?.username || initialData?.username,
        schoolData: {
          ...(initialData?.schoolData || {}),
          classId: parsedClassId,
          assignedSubjects: resolvedSubjects,
        },
        createdAt: initialData?.createdAt || now,
        updatedAt: now,
      };

      const saveResult = await saveStudentOnlineFirst(studentData, initialData?.id);
      if (saveResult.status === 'error') {
        setSaveError(saveResult.error || 'Could not save student to the database. Please try again.');
        scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
        setSaving(false);
        return;
      }

      const confirmedIdLabel = saveResult.data?.nationalId || finalStudentId;
      if (confirmedIdLabel !== nationalId) {
        setNationalId(confirmedIdLabel);
      }

      const savedStudentId = saveResult.id;
      // Keep linked user name synced locally
      if (existingLinkedUser?.id) {
        await db.users.update(existingLinkedUser.id, { fullName: fullName.trim() });
      }

      // Issue or link login credentials if requested (works on BOTH create and edit!)
      let credsMessage = '';
      if (canManageLogins && savedStudentId && session) {
        if (loginMode === 'create') {
          const result = await createLoginForStudent({
            studentId: savedStudentId,
            fullName: fullName.trim(),
            username: loginUsername,
            tempPin: loginPin,
            schoolId: activeSchoolId,
            actorId: session.userId || 'admin',
            actorName: session.fullName || 'Administrator',
          });
          if (!result.ok) {
            setLoginError(result.error || 'Student was saved, but portal login could not be created.');
            setSaving(false);
            return;
          }
          credsMessage = result.creds ? ` Login "@${result.creds.username}" issued.` : '';
          if (result.creds) onCredsIssued?.(result.creds);
        } else if (loginMode === 'link' && selectedExistingUserId) {
          const chosenUser = availableStudentUsers.find((u) => u.id === selectedExistingUserId);
          if (chosenUser) {
            await linkExistingUserToStudent({
              studentId: savedStudentId,
              studentFullName: fullName.trim(),
              user: chosenUser,
              schoolId: activeSchoolId,
              actorId: session.userId || 'admin',
              actorName: session.fullName || 'Administrator',
            });
            credsMessage = ` Linked to "@${chosenUser.username}".`;
          }
        }
      }

      const classSuffix = selectedClassObj ? ` in ${selectedClassObj.name}` : '';
      const statusTag = saveResult.status === 'saved' ? 'Saved to D1.' : 'Queued as Pending (offline).';
      onSaved?.(`${isEditing ? 'Updated' : 'Added'} ${fullName.trim()}${classSuffix}. ${statusTag}${credsMessage}`);
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Unexpected error while saving student.');
    } finally {
      setSaving(false);
    }
  };

  const mergedSubjectOptions = Array.from(new Set([...classConfiguredSubjects, ...SUBJECT_OPTIONS]));
  const currentClassCount = selectedClassObj ? getClassEnrolledCount(selectedClassObj.id) : 0;
  const alreadyInSelectedClass =
    isEditing &&
    selectedClassObj?.id != null &&
    initialData?.schoolData?.classId != null &&
    Number(initialData.schoolData.classId) === Number(selectedClassObj.id);
  const projectedClassCount = selectedClassObj
    ? alreadyInSelectedClass
      ? currentClassCount
      : currentClassCount + 1
    : 0;

  return (
    <div
      className="fixed inset-0 bg-black/60 z-[70] flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-hidden backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-cyan-900/30 rounded-t-2xl sm:rounded-2xl shadow-2xl w-full max-w-3xl overflow-hidden flex flex-col max-h-[96dvh] sm:max-h-[calc(100dvh-2rem)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Sticky Header */}
        <div className="shrink-0 flex items-center justify-between gap-2.5 px-4 py-3.5 sm:p-5 border-b border-slate-200 dark:border-cyan-900/40 bg-slate-50 dark:bg-slate-950/70">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-full bg-primary/10 dark:bg-cyan-500/15 border border-primary/20 overflow-hidden flex items-center justify-center shrink-0">
              {profilePhoto ? (
                <img src={profilePhoto} alt="" className="w-full h-full object-cover" />
              ) : (
                <GraduationCap className="w-5 h-5 text-primary dark:text-cyan-400" />
              )}
            </div>
            <div className="min-w-0">
              <h3 className="font-black text-base sm:text-xl text-[#111111] dark:text-white truncate">
                {isEditing ? `Edit Student: ${initialData?.fullName || ''}` : 'Add New Student'}
              </h3>
              <p className="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 truncate">
                {isEditing
                  ? `${nationalId || 'Auto-assigned'} · Scroll down to review & update student`
                  : `${nationalId || 'Auto-assigning ID...'} · Scroll down to review & save`}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {showScrollToBottom && (
              <button
                type="button"
                onClick={scrollToSaveActions}
                className="inline-flex items-center gap-1 px-2.5 sm:px-3 py-2 rounded-xl bg-primary/10 hover:bg-primary/20 text-primary dark:text-cyan-300 border border-primary/25 text-xs font-extrabold transition-colors cursor-pointer whitespace-nowrap"
                title="Smoothly scroll to the bottom Save / Update Student button"
              >
                <ArrowDown className="w-3.5 h-3.5" />
                <span>{isEditing ? 'Update' : 'Save'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer shrink-0"
              aria-label="Close"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Smooth-Scrollable Form Body */}
        <div
          ref={scrollContainerRef}
          style={{ WebkitOverflowScrolling: 'touch' }}
          className="flex-1 min-h-0 p-4 sm:p-6 overflow-y-auto overscroll-contain scroll-smooth bg-slate-50/40 dark:bg-slate-900"
        >
          <form id="student-form" onSubmit={handleSave} className="space-y-5">
            {saveError && (
              <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 flex items-start gap-2.5 text-sm font-bold text-rose-700 dark:text-rose-300">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{saveError}</span>
              </div>
            )}

            {/* 1. Personal Information & Compressed Photo */}
            <section className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 space-y-4">
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-2.5">
                <h4 className="text-xs font-extrabold text-primary dark:text-cyan-400 uppercase tracking-wider flex items-center gap-1.5">
                  <Camera className="w-4 h-4" /> Personal Information &amp; Photo
                </h4>
                {photoInfo && (
                  <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-500/15 px-2.5 py-0.5 rounded-full">
                    {photoInfo}
                  </span>
                )}
              </div>

              <div className="flex flex-col sm:flex-row gap-5 items-center sm:items-start">
                {/* Clickable Photo Upload */}
                <div className="flex flex-col items-center gap-2 shrink-0">
                  <label className="w-28 h-28 bg-slate-100 dark:bg-slate-900 border-2 border-dashed border-slate-300 dark:border-cyan-800/50 rounded-2xl flex flex-col items-center justify-center overflow-hidden relative cursor-pointer hover:border-primary transition-colors group">
                    {profilePhoto ? (
                      <img src={profilePhoto} alt="Student preview" className="w-full h-full object-cover" />
                    ) : (
                      <div className="flex flex-col items-center gap-1 text-slate-400 dark:text-cyan-300/60">
                        <Upload className="w-6 h-6" />
                        <span className="text-[10px] font-bold">Add Photo</span>
                      </div>
                    )}
                    <div className="absolute inset-x-0 bottom-0 bg-black/55 text-white text-[10px] font-bold py-1 text-center">
                      {compressingPhoto ? 'Compressing...' : profilePhoto ? 'Change Photo' : 'Upload & Compress'}
                    </div>
                    <input
                      type="file"
                      accept="image/*"
                      disabled={compressingPhoto}
                      onChange={handlePhotoUpload}
                      className="hidden"
                    />
                  </label>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-slate-400">Auto-compressed ≤ 90 KB</span>
                    {profilePhoto && (
                      <button
                        type="button"
                        onClick={() => {
                          setProfilePhoto('');
                          setPhotoInfo('');
                          setPhotoError('');
                        }}
                        className="text-[10px] font-bold text-rose-600 hover:underline cursor-pointer"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                  {photoError && (
                    <span className="text-[11px] font-bold text-rose-600 text-center max-w-[140px]">
                      {photoError}
                    </span>
                  )}
                </div>

                {/* Personal Fields */}
                <div className="flex-1 w-full grid grid-cols-1 sm:grid-cols-2 gap-3.5 min-w-0">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-bold text-slate-700 dark:text-cyan-100/80 mb-1">
                      Full Name <span className="text-rose-500">*</span>
                    </label>
                    <input
                      required
                      type="text"
                      value={fullName}
                      onChange={(e) => {
                        const val = e.target.value;
                        setFullName(val);
                        if (!usernameTouched && loginMode === 'create' && val.trim().length >= 2) {
                          setLoginUsername(suggestStudentUsername(val, allSchoolUsers));
                        }
                      }}
                      placeholder="e.g. Tatenda Moyo"
                      className="input-field"
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label className="block text-xs font-bold text-slate-700 dark:text-cyan-100/80">
                        Student ID <span className="text-rose-500">*</span>
                      </label>
                      {canEditStudentId ? (
                        <button
                          type="button"
                          onClick={() => void handleRegenerateStudentId()}
                          className="text-[11px] font-bold text-primary dark:text-cyan-400 hover:underline cursor-pointer"
                          title="Auto-assign next available Student ID"
                        >
                          Auto-generate
                        </button>
                      ) : (
                        <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                          Auto-assigned
                        </span>
                      )}
                    </div>
                    <input
                      required
                      type="text"
                      readOnly={!canEditStudentId}
                      value={nationalId}
                      onChange={(e) => setNationalId(e.target.value)}
                      placeholder="Auto-assigned e.g. STU-00001"
                      className={`input-field font-mono ${
                        !canEditStudentId ? 'bg-slate-100 dark:bg-slate-800/70 text-slate-600 dark:text-slate-300 cursor-not-allowed' : ''
                      } ${duplicateStudentIdOwner ? 'border-rose-500 focus:border-rose-500 focus:ring-rose-500/30' : ''}`}
                    />
                    {duplicateStudentIdOwner ? (
                      <p className="mt-1 text-[11px] font-bold text-rose-600 dark:text-rose-400">
                        Already used by {duplicateStudentIdOwner.fullName}.
                      </p>
                    ) : (
                      <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                        {canEditStudentId
                          ? 'Automatically assigned; Admins can edit or customise.'
                          : 'Assigned automatically by the system (Admins can customise).'}
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-cyan-100/80 mb-1">
                      Date of Birth
                    </label>
                    <input
                      type="date"
                      value={dob}
                      onChange={(e) => setDob(e.target.value)}
                      className="input-field [color-scheme:light] dark:[color-scheme:dark]"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-cyan-100/80 mb-1">
                      Gender
                    </label>
                    <select
                      value={gender}
                      onChange={(e) => setGender(e.target.value as 'Male' | 'Female' | 'Other')}
                      className="input-field"
                    >
                      <option value="Male">Male</option>
                      <option value="Female">Female</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-cyan-100/80 mb-1">
                      Physical Address
                    </label>
                    <input
                      type="text"
                      value={physicalAddress}
                      onChange={(e) => setPhysicalAddress(e.target.value)}
                      placeholder="Home address"
                      className="input-field"
                    />
                  </div>
                </div>
              </div>
            </section>

            {/* 2. Classroom & Subjects Linking */}
            <section className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-2.5">
                <h4 className="text-xs font-extrabold text-primary dark:text-cyan-400 uppercase tracking-wider flex items-center gap-1.5">
                  <BookOpen className="w-4 h-4" /> Classroom &amp; Subjects
                </h4>
                <button
                  type="button"
                  onClick={() => {
                    setNewClassError('');
                    setShowNewClassForm((v) => !v);
                  }}
                  className="text-xs font-bold text-primary dark:text-cyan-400 hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {showNewClassForm ? 'Close New Class Form' : 'Create New Class'}
                </button>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-cyan-100/80 mb-1">
                  Assigned Classroom
                </label>
                <select
                  value={classId}
                  onChange={(e) => handleClassSelectionChange(e.target.value)}
                  className="input-field font-semibold"
                >
                  <option value="">No Class Assigned</option>
                  {classes.map((cls) => {
                    const count = getClassEnrolledCount(cls.id);
                    return (
                      <option key={cls.id} value={cls.id}>
                        {cls.name} — {count} {count === 1 ? 'student' : 'students'}
                        {cls.assignedTeacherName ? ` (${cls.assignedTeacherName})` : ''}
                      </option>
                    );
                  })}
                </select>

                {selectedClassObj && (
                  <div className="mt-2.5 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/50 flex items-center justify-between gap-3 flex-wrap text-xs">
                    <div className="flex items-center gap-2 font-bold text-emerald-800 dark:text-emerald-300">
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <span>
                        {alreadyInSelectedClass
                          ? `Currently enrolled in ${selectedClassObj.name}`
                          : `Will auto-add student to ${selectedClassObj.name} on save`}
                      </span>
                    </div>
                    <span className="font-extrabold text-emerald-900 dark:text-emerald-200 bg-white/80 dark:bg-emerald-900/40 px-2.5 py-0.5 rounded-full">
                      Enrolled Count: {alreadyInSelectedClass ? currentClassCount : `${currentClassCount} → ${projectedClassCount}`}
                    </span>
                  </div>
                )}

                {showNewClassForm && (
                  <div className="mt-3 p-4 rounded-xl border border-primary/30 bg-primary/5 dark:bg-cyan-950/20 space-y-3">
                    <div className="text-xs font-extrabold uppercase tracking-wider text-primary dark:text-cyan-300">
                      Quick Create New Class
                    </div>
                    {newClassError && (
                      <div className="text-xs font-bold text-rose-600">{newClassError}</div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      <input
                        type="text"
                        value={newClassName}
                        onChange={(e) => setNewClassName(e.target.value)}
                        placeholder="Class Name (e.g. Form 2A)"
                        className="input-field text-xs py-2"
                      />
                      <input
                        type="text"
                        value={newClassTeacher}
                        onChange={(e) => setNewClassTeacher(e.target.value)}
                        placeholder="Class Teacher (optional)"
                        className="input-field text-xs py-2"
                      />
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={newClassFee}
                        onChange={(e) => setNewClassFee(e.target.value)}
                        placeholder="Class Fee (optional)"
                        className="input-field text-xs py-2"
                      />
                    </div>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowNewClassForm(false)}
                        className="px-3 py-1.5 text-xs font-semibold border border-slate-300 dark:border-slate-700 rounded-lg cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={handleCreateClassInline}
                        className="px-3 py-1.5 text-xs font-bold bg-primary text-white rounded-lg hover:opacity-95 cursor-pointer"
                      >
                        Create &amp; Select Class
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Subjects Linking (shown for Secondary/Combined OR whenever the selected class has configured subjects) */}
              {(settings.systemMode === 'Secondary' ||
                settings.systemMode === 'Combined' ||
                classConfiguredSubjects.length > 0) && (
                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-bold text-slate-700 dark:text-cyan-100/90">
                      Linked Subjects ({assignedSubjects.length} selected)
                    </label>
                    <div className="flex items-center gap-3">
                      {classConfiguredSubjects.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setAssignedSubjects(Array.from(new Set([...assignedSubjects, ...classConfiguredSubjects])))
                          }
                          className="text-xs font-bold text-primary hover:underline cursor-pointer"
                        >
                          + Select all {selectedClassObj?.name} subjects ({classConfiguredSubjects.length})
                        </button>
                      )}
                      {assignedSubjects.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setAssignedSubjects([])}
                          className="text-xs font-semibold text-slate-500 hover:text-rose-600 cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-48 overflow-y-auto p-3 border border-slate-200 dark:border-cyan-900/30 rounded-xl bg-slate-50/70 dark:bg-slate-900/50">
                    {mergedSubjectOptions.map((subj) => {
                      const isChecked = assignedSubjects.includes(subj);
                      const subjTeacher = selectedClassObj?.subjectTeachers?.find((st) => st.subject === subj)?.teacherName;
                      return (
                        <label
                          key={subj}
                          className={`flex items-start gap-2 cursor-pointer p-2 rounded-lg text-xs select-none border transition-colors ${
                            isChecked
                              ? 'bg-primary/10 border-primary/30 text-primary dark:text-cyan-200'
                              : 'border-transparent hover:bg-slate-100 dark:hover:bg-slate-800/60 text-slate-700 dark:text-cyan-100/80'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => {
                              if (isChecked) {
                                setAssignedSubjects(assignedSubjects.filter((s) => s !== subj));
                              } else {
                                setAssignedSubjects([...assignedSubjects, subj]);
                              }
                            }}
                            className="mt-0.5 rounded border-slate-300 text-primary focus:ring-primary h-4 w-4 shrink-0"
                          />
                          <span className="font-semibold leading-tight">
                            {subj}
                            {subjTeacher && (
                              <span className="block text-[10px] text-slate-400 font-normal">
                                {subjTeacher}
                              </span>
                            )}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                    The student will receive class assignments for their linked subjects in their Student Portal and submit answers privately to the teacher.
                  </span>
                </div>
              )}
            </section>

            {/* 3. Guardian / Parent Details */}
            <section className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 space-y-4">
              <div className="flex justify-between items-center border-b border-slate-100 dark:border-slate-800 pb-2.5">
                <h4 className="text-xs font-extrabold text-primary dark:text-cyan-400 uppercase tracking-wider flex items-center gap-1.5">
                  <Users className="w-4 h-4" /> Guardian / Parent Details
                </h4>
                <button
                  type="button"
                  onClick={addGuardian}
                  className="text-xs text-primary dark:text-cyan-400 font-bold flex items-center gap-1 hover:underline cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Guardian
                </button>
              </div>

              <div className="space-y-3">
                {guardians.map((guardian, index) => (
                  <div
                    key={index}
                    className="p-3.5 bg-slate-50 dark:bg-slate-900/50 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3 relative"
                  >
                    {guardians.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeGuardian(index)}
                        className="absolute top-2.5 right-2.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                        title="Remove guardian"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pr-6">
                      <div>
                        <label className="block text-xs font-bold text-slate-600 dark:text-cyan-100/70 mb-1">
                          Guardian Name
                        </label>
                        <input
                          type="text"
                          value={guardian.name}
                          onChange={(e) => handleGuardianChange(index, 'name', e.target.value)}
                          placeholder="Full name"
                          className="input-field py-2 text-sm"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-bold text-slate-600 dark:text-cyan-100/70 mb-1">
                          Relation
                        </label>
                        <input
                          type="text"
                          placeholder="e.g. Mother, Father, Aunt"
                          value={guardian.relation}
                          onChange={(e) => handleGuardianChange(index, 'relation', e.target.value)}
                          className="input-field py-2 text-sm"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-bold text-slate-600 dark:text-cyan-100/70 mb-1">
                          Contact Number
                        </label>
                        <input
                          type="text"
                          placeholder="+263..."
                          value={guardian.contact}
                          onChange={(e) => handleGuardianChange(index, 'contact', e.target.value)}
                          className="input-field py-2 text-sm"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-bold text-slate-600 dark:text-cyan-100/70 mb-1">
                          Address
                        </label>
                        <input
                          type="text"
                          placeholder="Optional"
                          value={guardian.address}
                          onChange={(e) => handleGuardianChange(index, 'address', e.target.value)}
                          className="input-field py-2 text-sm"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* 4. Student Portal Login Credentials (Create & Edit!) */}
            {canManageLogins && (
              <section className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 space-y-4">
                <div className="border-b border-slate-100 dark:border-slate-800 pb-2.5">
                  <h4 className="text-xs font-extrabold text-primary dark:text-cyan-400 uppercase tracking-wider flex items-center gap-1.5">
                    <KeyRound className="w-4 h-4" /> Student Portal Login Credentials
                  </h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    With a login account, this student can open their Student Portal, view class assignments, and submit answers privately to the teacher.
                  </p>
                </div>

                {existingLinkedUser && (
                  <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/50 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <UserCheck className="w-5 h-5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                      <div>
                        <p className="text-sm font-black text-emerald-900 dark:text-emerald-200">
                          Linked Login: @{existingLinkedUser.username}
                        </p>
                        <p className="text-xs text-emerald-700/80 dark:text-emerald-300/80">
                          Active student portal account connected to {fullName || initialData?.fullName}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={resettingPin}
                      onClick={() => void handleInlineResetPin()}
                      className="px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-extrabold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${resettingPin ? 'animate-spin' : ''}`} />
                      {resettingPin ? 'Resetting...' : 'Reset 6-Digit PIN'}
                    </button>
                  </div>
                )}

                {(!existingLinkedUser || loginMode !== 'none') && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <button
                      type="button"
                      onClick={() => setLoginMode('none')}
                      className={`p-2.5 rounded-xl border text-xs font-bold cursor-pointer ${
                        loginMode === 'none'
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      {existingLinkedUser ? 'Keep Current Login' : 'Assign Later'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setLoginMode('create');
                        if (!usernameTouched && fullName.trim().length >= 2) {
                          setLoginUsername(suggestStudentUsername(fullName, allSchoolUsers));
                        }
                      }}
                      className={`p-2.5 rounded-xl border text-xs font-bold cursor-pointer ${
                        loginMode === 'create'
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      Create New Login
                    </button>
                    <button
                      type="button"
                      disabled={availableStudentUsers.length === 0}
                      onClick={() => setLoginMode('link')}
                      className={`p-2.5 rounded-xl border text-xs font-bold cursor-pointer disabled:opacity-40 ${
                        loginMode === 'link'
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      Link Existing User ({availableStudentUsers.length})
                    </button>
                  </div>
                )}

                {existingLinkedUser && loginMode === 'none' && (
                  <button
                    type="button"
                    onClick={() => setLoginMode('link')}
                    className="text-xs font-bold text-primary hover:underline cursor-pointer"
                  >
                    Switch or link a different login account
                  </button>
                )}

                {loginError && (
                  <p className="text-xs font-bold text-rose-600 bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 rounded-xl p-3">
                    {loginError}
                  </p>
                )}

                {loginMode === 'create' && (
                  <div className="p-4 rounded-xl border border-primary/25 bg-primary/5 dark:bg-cyan-950/20 grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Username</label>
                      <input
                        required
                        type="text"
                        value={loginUsername}
                        onChange={(e) => {
                          setUsernameTouched(true);
                          setLoginUsername(e.target.value.toLowerCase().replace(/\s+/g, ''));
                        }}
                        placeholder="e.g. tmoyo"
                        className="input-field font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Temporary 6-Digit PIN</label>
                      <div className="flex gap-2">
                        <input
                          required
                          type="text"
                          maxLength={6}
                          value={loginPin}
                          onChange={(e) => setLoginPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                          className="input-field font-mono font-bold text-sm"
                        />
                        <button
                          type="button"
                          onClick={() => setLoginPin(generateSixDigitPin())}
                          className="px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-bold cursor-pointer"
                          title="Generate safe 6-digit PIN"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {loginMode === 'link' && (
                  <div className="p-4 rounded-xl border border-primary/25 bg-primary/5 dark:bg-cyan-950/20 space-y-2">
                    <label className="block text-xs font-bold uppercase text-slate-500">
                      Select Existing Student Account
                    </label>
                    <select
                      required
                      value={selectedExistingUserId}
                      onChange={(e) => setSelectedExistingUserId(e.target.value)}
                      className="input-field text-sm"
                    >
                      <option value="">Choose a Student user...</option>
                      {availableStudentUsers.map((u) => (
                        <option key={u.id} value={u.id}>
                          @{u.username} — {u.fullName}
                          {u.linkedStudentIds?.length ? ' (Currently linked)' : ' (Unlinked)'}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </section>
            )}
            {/* End-of-Form Action Card (always cleanly visible when scrolled to bottom) */}
            <div
              ref={bottomActionsRef}
              className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-950/60 border border-slate-200 dark:border-cyan-900/40 shadow-xs space-y-3"
            >
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  {isEditing
                    ? 'Saves updated student details directly to D1 when online, or queues in IndexedDB when offline.'
                    : 'Saves this new student directly to D1 when online, or queues in IndexedDB when offline.'}
                </p>
                <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center gap-2.5 shrink-0">
                  <button
                    onClick={onClose}
                    type="button"
                    className="w-full sm:w-auto px-4 py-3 sm:py-2.5 text-sm text-slate-700 dark:text-slate-200 font-bold border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl transition-colors cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving || compressingPhoto || Boolean(duplicateStudentIdOwner)}
                    className="w-full sm:w-auto px-6 py-3 sm:py-2.5 bg-primary text-white text-sm font-extrabold rounded-xl hover:bg-primary/90 transition-colors shadow-sm disabled:opacity-60 cursor-pointer inline-flex items-center justify-center gap-2"
                  >
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    {saving
                      ? isEditing
                        ? 'Updating...'
                        : 'Saving...'
                      : loginMode === 'create'
                        ? isEditing
                          ? 'Update Student & Issue Login'
                          : 'Save & Issue Login'
                        : isEditing
                          ? 'Update Student'
                          : 'Save'}
                  </button>
                </div>
              </div>
            </div>
            {/* Extra safe-area breathing room so nothing is ever cut off on mobile */}
            <div className="h-[calc(1rem+env(safe-area-inset-bottom,0px))]" aria-hidden="true" />
          </form>
        </div>
      </div>
    </div>
  );
}

function StudentDetailsModal({
  student,
  linkedUser,
  canManageLogins,
  activeSchoolId,
  onClose,
  onEdit,
  onStudentUpdated,
  onOpenSibling,
  onAssignLogin,
  onCredsIssued,
}: {
  student: Student;
  linkedUser?: UserAccount;
  canManageLogins: boolean;
  activeSchoolId: string;
  onClose: () => void;
  onEdit: () => void;
  onStudentUpdated: (updated: Student) => void;
  onOpenSibling: (sibling: Student) => void;
  onAssignLogin: () => void;
  onCredsIssued: (creds: IssuedStudentCreds) => void;
}) {
  const session = getCurrentSession();
  const settings = getSettings(activeSchoolId);
  const classes = useLiveQuery(async () => {
    const all = await db.classes.toArray();
    return all.filter((c) => !c.schoolId || c.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];
  const assignedClass = classes.find(c => c.id === student.schoolData.classId);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [shareFeedback, setShareFeedback] = useState('');
  const [loginFeedback, setLoginFeedback] = useState('');
  const [showReportCard, setShowReportCard] = useState(false);

  const handleConfirmDelete = async () => {
    if (student.id) {
      if (linkedUser) {
        await db.users.update(linkedUser.id, {
          linkedStudentIds: (linkedUser.linkedStudentIds || []).filter((id) => id !== student.id),
        });
      }
      await db.students.delete(student.id);
      onClose();
    }
  };

  const handleUnlinkAccount = async () => {
    if (!linkedUser || !student.id) return;
    const remainingIds = (linkedUser.linkedStudentIds || []).filter((id) => id !== student.id);
    await db.transaction('rw', [db.users, db.students, db.auditLogs], async () => {
      await db.users.update(linkedUser.id, {
        linkedStudentIds: remainingIds,
      });
      await db.students.update(student.id!, {
        userId: undefined,
        username: undefined,
        updatedAt: new Date().toISOString(),
      });
      await db.auditLogs.add({
        timestamp: new Date().toISOString(),
        actorId: session?.userId || 'admin',
        actorName: session?.fullName || 'Administrator',
        schoolId: activeSchoolId,
        action: 'STUDENT_ACCOUNT_UNLINKED',
        details: `Unlinked Student user "@${linkedUser.username}" from "${student.fullName}".`,
      });
    });
    if (await ensureCloudSession()) {
      void apiFetch(`/api/users/${encodeURIComponent(linkedUser.id)}/links`, {
        method: 'PATCH',
        body: { linkedStudentIds: remainingIds },
      });
    }
    void flushPendingCloudMutations();
    setLoginFeedback(`Unlinked @${linkedUser.username}.`);
  };

  const handleResetPinHere = async () => {
    if (!linkedUser || !session) return;
    const res = await resetPinForStudent({
      student,
      user: linkedUser,
      schoolId: activeSchoolId,
      actorId: session.userId || 'admin',
      actorName: session.fullName || 'Administrator',
    });
    if (res.ok && res.creds) {
      onCredsIssued(res.creds);
    } else {
      setLoginFeedback(res.error || 'Could not reset PIN.');
    }
  };

  const handleShare = async () => {
    const summary = `Student Details:\nName: ${student.fullName}\nStudent ID: ${student.nationalId}\nClass: ${assignedClass?.name || 'Unassigned'}`;
    try {
      if (navigator.share) {
        await navigator.share({
          title: `Student: ${student.fullName}`,
          text: summary,
        });
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(summary);
        setShareFeedback('Student summary copied to clipboard.');
        setTimeout(() => setShareFeedback(''), 3000);
      } else {
        setShareFeedback('Sharing is not supported on this browser.');
        setTimeout(() => setShareFeedback(''), 3000);
      }
    } catch {
      // user cancelled share
    }
  };

  const generatePDF = () => {
    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>${student.fullName} - Student Profile</title>
          <style>
            body { font-family: system-ui, -apple-system, sans-serif; color: #111; line-height: 1.5; padding: 40px; max-width: 800px; margin: 0 auto; }
            .header { display: flex; align-items: center; border-bottom: 2px solid #EEE; padding-bottom: 20px; margin-bottom: 30px; }
            .logo { height: 80px; width: 80px; object-fit: contain; margin-right: 20px; }
            .school-info h1 { margin: 0 0 5px 0; font-size: 24px; color: ${settings.themeColor}; }
            .school-info p { margin: 0; color: #555; font-size: 14px; }
            .section { margin-bottom: 30px; page-break-inside: avoid; }
            .section h2 { font-size: 16px; border-bottom: 1px solid #EEE; padding-bottom: 5px; margin-bottom: 15px; color: #333; text-transform: uppercase; letter-spacing: 1px; }
            .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 15px; }
            .label { font-size: 12px; color: #666; text-transform: uppercase; margin-bottom: 2px; }
            .value { font-size: 16px; font-weight: 500; }
            .guardian-card { background: #F9F9F9; padding: 15px; border-radius: 8px; margin-bottom: 10px; border: 1px solid #EEE; }
            .prof-photo { width: 120px; height: 120px; border-radius: 50%; object-fit: cover; margin-bottom: 15px; border: 3px solid #EEE; }
            .footer { margin-top: 40px; border-top: 1px solid #EEE; padding-top: 20px; text-align: center; color: #888; font-size: 12px; }
          </style>
        </head>
        <body>
          <div class="header">
            ${settings.schoolLogo ? `<img src="${settings.schoolLogo}" class="logo" />` : ''}
            <div class="school-info">
              <h1>${settings.schoolName}</h1>
              ${settings.schoolMotto ? `<p style="font-style: italic">${settings.schoolMotto}</p>` : ''}
              <p>${[settings.schoolPhone, settings.schoolContact].filter(Boolean).join(' | ')}</p>
              ${settings.schoolAddress ? `<p>${settings.schoolAddress}</p>` : ''}
            </div>
          </div>

          <div style="text-align: center;">
             ${student.profilePhoto ? `<img src="${student.profilePhoto}" class="prof-photo" />` : ''}
             <h2 style="font-size: 28px; margin: 0 0 5px 0;">${student.fullName}</h2>
             <p style="margin: 0 0 20px 0; color: #666; font-size: 16px;">Student ID: ${student.nationalId}</p>
          </div>

          <div class="section">
            <h2>Personal Information</h2>
            <div class="grid">
              <div><div class="label">Date of Birth</div><div class="value">${student.dob}</div></div>
              <div><div class="label">Gender</div><div class="value">${student.gender}</div></div>
              <div style="grid-column: 1 / -1"><div class="label">Physical Address</div><div class="value">${student.physicalAddress}</div></div>
            </div>
          </div>

           <div class="section">
            <h2>School Data</h2>
            <div class="grid">
              <div><div class="label">Assigned Class</div><div class="value">${assignedClass?.name || 'Not Assigned'}</div></div>
              ${settings.systemMode === 'Secondary' ? `
                <div style="grid-column: 1 / -1; margin-top: 10px;">
                  <div class="label">Assigned Subjects</div>
                  <div style="display: flex; flex-wrap: wrap; gap: 5px; margin-top: 5px;">
                    ${(student.schoolData?.assignedSubjects || []).map(subj => `<span style="background: #E0F2FE; color: ${settings.themeColor}; padding: 3px 8px; border-radius: 4px; font-size: 12px; font-weight: 500;">${subj}</span>`).join('')}
                    ${(!student.schoolData?.assignedSubjects || student.schoolData.assignedSubjects.length === 0) ? '<span style="color: #999; font-style: italic;">None Assigned</span>' : ''}
                  </div>
                </div>
              ` : ''}
            </div>
          </div>

          <div class="section">
            <h2>Guardian Data</h2>
            ${student.guardianData.map(g => `
              <div class="guardian-card">
                <div style="display: flex; justify-content: space-between; margin-bottom: 5px;">
                  <span style="font-weight: bold; font-size: 16px;">${g.name}</span>
                  <span style="color: ${settings.themeColor}; font-weight: 500;">${g.relation}</span>
                </div>
                <div style="font-size: 14px; margin-bottom: 2px;">${g.contact}</div>
                <div style="font-size: 14px; color: #666;">${g.address}</div>
              </div>
            `).join('')}
            ${student.guardianData.length === 0 ? '<p style="color: #666;">No guardians recorded.</p>' : ''}
          </div>

          <div class="footer">
            Generated by Comfort School Manager &bull; ${new Date().toLocaleDateString()}
          </div>
        </body>
      </html>
    `;

    downloadPDF(html, `${student.fullName.replace(/\s+/g, '_')}_Profile.pdf`);
  };

  const generateIDCard = () => {
    const el = document.getElementById(`student-id-card-${student.id || 'new'}`);
    if (el) {
      downloadElementAsPDF(el, `${student.fullName.replace(/\s+/g, '_')}_IDCard.pdf`, true);
    }
  };

  const generateIDCardImage = () => {
    const el = document.getElementById(`student-id-card-${student.id || 'new'}`);
    if (el) {
      downloadElementAsImage(el, `${student.fullName.replace(/\s+/g, '_')}_IDCard.jpg`);
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/60 z-[70] flex items-center justify-center p-2 sm:p-4 overflow-hidden backdrop-blur-xs"
      onClick={onClose}
    >
      {/* Hidden ID Card for PDF Generation */}
      <div style={{ position: 'absolute', top: '-9999px', left: '-9999px', pointerEvents: 'none' }}>
        <StudentIDCard id={`student-id-card-${student.id || 'new'}`} student={{ ...student, schoolData: { ...student.schoolData, assignedClass: assignedClass?.name } }} />
      </div>

      <div
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-cyan-900/30 rounded-2xl shadow-2xl w-full max-w-3xl overflow-hidden flex flex-col max-h-[calc(100dvh-1.5rem)] sm:max-h-[calc(100dvh-2rem)]"
        onClick={e => e.stopPropagation()}
      >
        {/* Pinned Top Header — Always visible inside viewport */}
        <div className="shrink-0 bg-slate-50 dark:bg-slate-950/80 border-b border-slate-200 dark:border-cyan-900/30 p-4 sm:p-5 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex gap-3 sm:gap-4 items-center min-w-0">
              <div className="w-14 h-14 sm:w-16 sm:h-16 bg-slate-200 dark:bg-slate-800 rounded-2xl flex items-center justify-center overflow-hidden shrink-0 border border-slate-300 dark:border-cyan-900/40">
                {student.profilePhoto ? (
                  <img src={student.profilePhoto} alt={student.fullName} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                ) : (
                  <span className="text-2xl text-slate-600 dark:text-cyan-300 font-black">{student.fullName.charAt(0)}</span>
                )}
              </div>
              <div className="min-w-0">
                <h2 className="text-xl sm:text-2xl font-black text-[#111111] dark:text-white leading-tight truncate">
                  {student.fullName}
                </h2>
                <p className="text-sm sm:text-base font-semibold text-slate-600 dark:text-cyan-200/70 mt-0.5 truncate">
                  Student ID: {student.nationalId || 'N/A'}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="shrink-0 min-w-[44px] min-h-[44px] flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl transition-colors cursor-pointer shadow-xs"
              aria-label="Close student card"
              title="Close"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Dedicated Non-Overlapping Management Buttons Toolbar */}
          <div className="grid grid-cols-2 sm:grid-cols-3 md:flex md:flex-wrap items-center gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={onEdit}
              className="min-h-[44px] px-3.5 py-2 flex items-center justify-center gap-2 text-sm font-bold text-white bg-primary hover:bg-primary/90 rounded-xl transition-colors cursor-pointer shadow-xs"
            >
              <Edit2 className="w-4 h-4 shrink-0" />
              <span>Edit</span>
            </button>
            <button
              type="button"
              onClick={handleShare}
              className="min-h-[44px] px-3.5 py-2 flex items-center justify-center gap-2 text-sm font-bold text-[#111111] dark:text-slate-100 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 rounded-xl transition-colors cursor-pointer"
            >
              <Share2 className="w-4 h-4 shrink-0" />
              <span>Share</span>
            </button>
            <button
              type="button"
              onClick={generateIDCard}
              className="min-h-[44px] px-3.5 py-2 flex items-center justify-center gap-2 text-sm font-bold text-[#111111] dark:text-slate-100 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 rounded-xl transition-colors cursor-pointer"
            >
              <CreditCard className="w-4 h-4 shrink-0" />
              <span>ID PDF</span>
            </button>
            <button
              type="button"
              onClick={generateIDCardImage}
              className="min-h-[44px] px-3.5 py-2 flex items-center justify-center gap-2 text-sm font-bold text-[#111111] dark:text-slate-100 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 rounded-xl transition-colors cursor-pointer"
            >
              <ImageIcon className="w-4 h-4 shrink-0" />
              <span>ID JPG</span>
            </button>
            <button
              type="button"
              onClick={generatePDF}
              className="min-h-[44px] px-3.5 py-2 flex items-center justify-center gap-2 text-sm font-bold text-[#111111] dark:text-slate-100 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 rounded-xl transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4 shrink-0" />
              <span>Profile PDF</span>
            </button>
            <button
              type="button"
              onClick={() => setShowReportCard(true)}
              className="glow-interactive min-h-[44px] px-3.5 py-2 flex items-center justify-center gap-2 text-sm font-bold text-indigo-800 dark:text-indigo-200 bg-indigo-50 dark:bg-indigo-950/40 hover:bg-indigo-100 dark:hover:bg-indigo-900/50 border border-indigo-200 dark:border-indigo-700 rounded-xl transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4 shrink-0" />
              <span>Report Card</span>
            </button>
            <button
              type="button"
              onClick={() => setConfirmingDelete(true)}
              className="min-h-[44px] px-3.5 py-2 flex items-center justify-center gap-2 text-sm font-bold text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 hover:bg-red-600 hover:text-white dark:hover:bg-red-600 border border-red-300 dark:border-red-800 rounded-xl transition-colors cursor-pointer"
            >
              <Trash2 className="w-4 h-4 shrink-0" />
              <span>Delete</span>
            </button>
          </div>

          {shareFeedback && (
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300 text-sm font-semibold">
              {shareFeedback}
            </div>
          )}

          {confirmingDelete && (
            <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/60 border-2 border-red-500 space-y-3">
              <p className="text-sm sm:text-base font-extrabold text-red-800 dark:text-red-200">
                Permanently delete {student.fullName}&apos;s record? This action cannot be undone.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleConfirmDelete}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-sm cursor-pointer"
                >
                  Yes, Delete Student
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(false)}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-[#111111] dark:text-slate-100 font-bold text-sm cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Scrollable Details Body */}
        <div className="flex-1 min-h-0 p-4 sm:p-6 overflow-y-auto space-y-8">
          <section>
            <h3 className="text-base font-black text-[#111111] dark:text-cyan-400 uppercase tracking-wide mb-4 border-b border-slate-200 dark:border-cyan-900/20 pb-2">
              Personal Information
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-y-4 gap-x-8 text-base">
              <div>
                <span className="block text-xs font-bold text-slate-500 dark:text-cyan-100/50 uppercase tracking-wider mb-1">Date of Birth</span>
                <span className="font-bold text-[#111111] dark:text-white">{student.dob}</span>
              </div>
              <div>
                <span className="block text-xs font-bold text-slate-500 dark:text-cyan-100/50 uppercase tracking-wider mb-1">Gender</span>
                <span className="font-bold text-[#111111] dark:text-white">{student.gender}</span>
              </div>
              <div className="sm:col-span-2">
                <span className="block text-xs font-bold text-slate-500 dark:text-cyan-100/50 uppercase tracking-wider mb-1">Physical Address</span>
                <span className="font-bold text-[#111111] dark:text-white">{student.physicalAddress}</span>
              </div>
            </div>
          </section>

          <section>
            <h3 className="text-base font-black text-[#111111] dark:text-cyan-400 uppercase tracking-wide mb-4 border-b border-slate-200 dark:border-cyan-900/20 pb-2">
              Guardian Data
            </h3>
            {student.guardianData.length === 0 ? (
              <p className="text-base text-slate-500 dark:text-cyan-200/50 italic">No guardians recorded.</p>
            ) : (
              <div className="space-y-4">
                {student.guardianData.map((g, i) => (
                  <div key={i} className="bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-cyan-900/25 p-4 rounded-xl flex flex-col gap-2 text-base">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-black text-[#111111] dark:text-white">
                      <span>{g.name}</span>
                      <span className="text-primary dark:text-cyan-400 text-xs px-3 py-1 rounded-full bg-primary/10 dark:bg-cyan-500/15 font-bold uppercase">
                        {g.relation}
                      </span>
                    </div>
                    <div className="text-slate-700 dark:text-cyan-100/80 font-semibold">
                      <span className="text-xs text-slate-500 dark:text-cyan-200/50 font-bold block uppercase">Phone Contact</span>
                      {g.contact}
                    </div>
                    <div className="text-slate-700 dark:text-cyan-100/80 font-semibold">
                      <span className="text-xs text-slate-500 dark:text-cyan-200/50 font-bold block uppercase">Residence Address</span>
                      {g.address}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <h3 className="text-base font-black text-[#111111] dark:text-cyan-400 uppercase tracking-wide mb-4 border-b border-slate-200 dark:border-cyan-900/20 pb-2">
              School Data
            </h3>
            <div className="text-base space-y-4">
              <div className="bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-cyan-900/25 p-4 rounded-xl">
                <span className="text-xs font-bold text-slate-500 dark:text-cyan-200/50 uppercase tracking-wider block mb-1">Assigned Class</span>
                <span className="font-black text-lg text-[#111111] dark:text-white">{assignedClass?.name || 'Not Assigned'}</span>
              </div>

              {settings.systemMode === 'Secondary' && (
                <div>
                  <span className="block text-xs font-bold text-slate-500 dark:text-cyan-200/50 uppercase tracking-wider mb-2">Assigned Subjects</span>
                  {(!student.schoolData?.assignedSubjects || student.schoolData.assignedSubjects.length === 0) ? (
                    <span className="text-slate-500 dark:text-cyan-200/50 italic font-medium">No subjects assigned yet.</span>
                  ) : (
                    <div className="flex flex-wrap gap-2 mt-1">
                      {student.schoolData.assignedSubjects.map(subj => (
                        <span key={subj} className="bg-primary/10 dark:bg-cyan-500/15 text-primary dark:text-cyan-300 border border-primary/20 dark:border-cyan-500/30 px-3 py-1.5 rounded-lg text-sm font-bold">
                          {subj}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* Portal Login Account Section */}
          <section>
            <h3 className="text-base font-black text-[#111111] dark:text-cyan-400 uppercase tracking-wide mb-4 border-b border-slate-200 dark:border-cyan-900/20 pb-2 flex items-center gap-2">
              <KeyRound className="w-4 h-4" /> Student Portal Login Account
            </h3>
            {loginFeedback && (
              <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300 mb-3">{loginFeedback}</p>
            )}
            {linkedUser ? (
              <div className="bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-800/50 p-4 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-xs font-black">
                      <UserCheck className="w-3.5 h-3.5" /> Linked
                    </span>
                    <span className="font-mono font-black text-base text-[#111111] dark:text-white">
                      @{linkedUser.username}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
                    Signing in as <strong>@{linkedUser.username}</strong> opens {student.fullName}&apos;s Student Portal for {assignedClass?.name || 'their assigned class'}.
                  </p>
                </div>
                {canManageLogins && (
                  <div className="flex flex-wrap gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleResetPinHere()}
                      className="px-3 py-2 rounded-lg bg-amber-500 text-white text-xs font-bold flex items-center gap-1.5 hover:bg-amber-600 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> Reset PIN
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleUnlinkAccount()}
                      className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 hover:border-red-400 hover:text-red-600 cursor-pointer"
                    >
                      <Unlink className="w-3.5 h-3.5" /> Unlink
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/50 p-4 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-bold text-amber-900 dark:text-amber-200">
                    No portal login assigned yet
                  </p>
                  <p className="text-xs text-amber-800/80 dark:text-amber-300/80 mt-0.5">
                    Create a new login or link an existing Student user so {student.fullName} can view class assignments and submit answers privately.
                  </p>
                </div>
                {canManageLogins && (
                  <button
                    type="button"
                    onClick={onAssignLogin}
                    className="px-4 py-2 rounded-xl bg-primary text-white text-xs font-extrabold flex items-center gap-1.5 shrink-0 cursor-pointer hover:opacity-95"
                  >
                    <KeyRound className="w-3.5 h-3.5" /> Create / Link Login
                  </button>
                )}
              </div>
            )}
          </section>

          <StudentSisPanels
            student={student}
            activeSchoolId={activeSchoolId}
            canManage={canManageLogins || session?.role === 'Teacher'}
            onStudentUpdated={onStudentUpdated}
            onOpenSibling={onOpenSibling}
          />
        </div>
      </div>

      {showReportCard && (
        <ReportCardModal
          student={student}
          assignedClass={assignedClass}
          schoolId={activeSchoolId}
          onClose={() => setShowReportCard(false)}
        />
      )}
    </div>
  );
}

function StudentLoginModal({
  student,
  schoolId,
  existingUsers,
  onClose,
  onCredsIssued,
  onLinked,
}: {
  student: Student;
  schoolId: string;
  existingUsers: UserAccount[];
  onClose: () => void;
  onCredsIssued: (creds: IssuedStudentCreds) => void;
  onLinked: () => void;
}) {
  const session = getCurrentSession();
  const studentRoleUsers = useMemo(
    () => existingUsers.filter((u) => u.role === 'Student'),
    [existingUsers]
  );

  const [tab, setTab] = useState<'create' | 'link'>(
    studentRoleUsers.some((u) => !u.linkedStudentIds?.length) ? 'link' : 'create'
  );
  const [username, setUsername] = useState(() => suggestStudentUsername(student.fullName, existingUsers));
  const [tempPin, setTempPin] = useState(() => generateSixDigitPin());
  const [selectedUserId, setSelectedUserId] = useState(() => {
    const unlinked = studentRoleUsers.find((u) => !u.linkedStudentIds?.length);
    return unlinked?.id || studentRoleUsers[0]?.id || '';
  });
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!student.id || !session) return;
    setError('');
    setSubmitting(true);
    try {
      const res = await createLoginForStudent({
        studentId: student.id,
        fullName: student.fullName,
        username,
        tempPin,
        schoolId,
        actorId: session.userId || 'admin',
        actorName: session.fullName || 'Administrator',
      });
      if (res.ok && res.creds) {
        onCredsIssued(res.creds);
      } else {
        setError(res.error || 'Could not create student login.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!student.id || !session) return;
    const chosen = studentRoleUsers.find((u) => u.id === selectedUserId);
    if (!chosen) {
      setError('Please select a Student user account to link.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      await linkExistingUserToStudent({
        studentId: student.id,
        studentFullName: student.fullName,
        user: chosen,
        schoolId,
        actorId: session.userId || 'admin',
        actorName: session.fullName || 'Administrator',
      });
      onLinked();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-[80] flex items-center justify-center p-3 backdrop-blur-xs" onClick={onClose}>
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md border border-slate-200 dark:border-cyan-900/30 overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="text-lg font-black text-[#111111] dark:text-white">
              Student Login: {student.fullName}
            </h3>
            <p className="text-xs text-slate-500">ID: {student.nationalId}</p>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex border-b border-slate-200 dark:border-slate-800">
          <button
            type="button"
            onClick={() => { setTab('create'); setError(''); }}
            className={`flex-1 py-2.5 text-xs font-extrabold uppercase tracking-wider cursor-pointer border-b-2 ${
              tab === 'create' ? 'border-primary text-primary' : 'border-transparent text-slate-400'
            }`}
          >
            <KeyRound className="w-3.5 h-3.5 inline mr-1" /> Create New Login
          </button>
          <button
            type="button"
            onClick={() => { setTab('link'); setError(''); }}
            disabled={studentRoleUsers.length === 0}
            className={`flex-1 py-2.5 text-xs font-extrabold uppercase tracking-wider cursor-pointer border-b-2 disabled:opacity-40 ${
              tab === 'link' ? 'border-primary text-primary' : 'border-transparent text-slate-400'
            }`}
          >
            <Link2 className="w-3.5 h-3.5 inline mr-1" /> Link Existing ({studentRoleUsers.length})
          </button>
        </div>

        <div className="p-5 space-y-4">
          {error && (
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {tab === 'create' ? (
            <form onSubmit={handleCreate} className="space-y-4">
              <div>
                <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Username</label>
                <input
                  required
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/\s+/g, ''))}
                  className="input-field font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Temporary 6-Digit PIN</label>
                <div className="flex gap-2">
                  <input
                    required
                    type="text"
                    maxLength={6}
                    value={tempPin}
                    onChange={(e) => setTempPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    className="input-field font-mono font-bold text-lg"
                  />
                  <button
                    type="button"
                    onClick={() => setTempPin(generateSixDigitPin())}
                    className="px-3.5 rounded-xl border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                    title="Generate new 6-digit PIN"
                  >
                    <RefreshCw className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl border font-bold text-sm cursor-pointer">Cancel</button>
                <button type="submit" disabled={submitting} className="px-5 py-2 rounded-xl bg-primary text-white font-extrabold text-sm cursor-pointer disabled:opacity-60">
                  {submitting ? 'Creating...' : 'Create & Issue Login'}
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={handleLink} className="space-y-4">
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Link an existing Student user account so both records represent <strong>{student.fullName}</strong>.
              </p>
              <div>
                <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Select Student User</label>
                <select
                  required
                  value={selectedUserId}
                  onChange={(e) => setSelectedUserId(e.target.value)}
                  className="input-field text-sm"
                >
                  {studentRoleUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      @{u.username} — {u.fullName}
                      {u.linkedStudentIds?.length ? ' (Linked)' : ' (Unlinked)'}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl border font-bold text-sm cursor-pointer">Cancel</button>
                <button type="submit" disabled={submitting} className="px-5 py-2 rounded-xl bg-emerald-600 text-white font-extrabold text-sm cursor-pointer disabled:opacity-60">
                  {submitting ? 'Linking...' : 'Link Account'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

function IssuedStudentCredsModal({
  creds,
  onClose,
}: {
  creds: IssuedStudentCreds;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const shareText = `Student Portal Login Credentials\nStudent: ${creds.fullName}\nSchool Code: ${creds.schoolCode}\nUsername: ${creds.username}\nRole: Student\nTemporary PIN: ${creds.pin}\n(Please change your PIN after first sign-in.)`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareText);
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="fixed inset-0 bg-black/70 z-[90] flex items-center justify-center p-3 backdrop-blur-xs" onClick={onClose}>
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4 border border-slate-200 dark:border-cyan-900/30" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-2">
          <div>
            <span className="inline-flex items-center gap-1 text-[10px] font-black uppercase text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="w-3.5 h-3.5" /> {creds.isReset ? 'PIN Reset Complete' : 'Student Login Created'}
            </span>
            <h3 className="text-xl font-black text-[#111111] dark:text-white mt-0.5">{creds.fullName}</h3>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 space-y-2 text-sm">
          <div className="flex justify-between"><span className="text-slate-500 font-bold">School Code</span><span className="font-mono font-bold">{creds.schoolCode}</span></div>
          <div className="flex justify-between"><span className="text-slate-500 font-bold">Username</span><span className="font-mono font-black text-primary">@{creds.username}</span></div>
          <div className="flex justify-between"><span className="text-slate-500 font-bold">Role</span><span className="font-bold">Student</span></div>
          <div className="flex justify-between pt-2 border-t border-slate-200 dark:border-slate-700">
            <span className="text-slate-500 font-bold">Temporary 6-Digit PIN</span>
            <span className="font-mono font-black text-xl text-emerald-700 dark:text-emerald-400">{creds.pin}</span>
          </div>
        </div>

        <p className="text-xs text-slate-500">
          {creds.offlineSaved
            ? 'Saved locally and queued to sync automatically when online. Copy and share these details with the student.'
            : 'Synced immediately to the server. Copy and share these details with the student.'}
        </p>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-sm flex items-center gap-1.5 cursor-pointer"
          >
            {copied ? <CheckCircle2 className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
            {copied ? 'Copied!' : 'Copy Details'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-primary text-white font-extrabold text-sm cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
