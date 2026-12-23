import React, { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, autoLinkStaffAccounts, getCurrentSession } from '../db';
import { dedupeStaff, countUnifiedStaff, normalizeStaffCompact, normalizeStaffText } from '../utils/staffStats';
import { flushPendingCloudMutations, pullCloudTruth } from '../services/cloudSyncService';
import {
  Plus,
  X,
  Trash2,
  Edit2,
  Shield,
  User,
  KeyRound,
  UserCheck,
  RefreshCw,
  Copy,
  CheckCircle2,
  AlertTriangle,
  BookOpen,
  Eye,
  EyeOff,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import type { Staff as StaffType, UserAccount, UserRole, Class } from '../types';
import { apiFetch, ensureCloudSession } from '../services/apiClient';
import { hashSecret } from '../utils/authCrypto';
import { canViewSensitivePersonalData, maskPhone, maskEmail, maskAddress } from '../utils/privacy';

const ALLOWED_ADMIN_ROLES = new Set<UserRole>(['TenantAdmin', 'HeadTeacher', 'PlatformOwner']);

const STAFF_ROLES: { value: UserRole; label: string }[] = [
  { value: 'Teacher', label: 'Teacher / Lecturer' },
  { value: 'Bursar', label: 'Bursar / Cashier' },
  { value: 'HeadTeacher', label: 'Head Teacher / Principal' },
  { value: 'Admissions', label: 'Admissions / Support Staff' },
  { value: 'TenantAdmin', label: 'School Administrator' },
];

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

function mapTitleToRole(title: string): UserRole {
  const t = (title || '').toLowerCase();
  if (t.includes('bursar') || t.includes('cashier') || t.includes('accountant')) return 'Bursar';
  if (t.includes('principal') || t.includes('dean') || t.includes('head')) return 'HeadTeacher';
  if (t.includes('administrator') || t.includes('admin')) return 'TenantAdmin';
  if (t.includes('teacher') || t.includes('lecturer') || t.includes('tutor')) return 'Teacher';
  return 'Admissions';
}

function suggestUsername(fullName: string, existingUsers: UserAccount[]): string {
  const cleaned = (fullName || '')
    .toLowerCase()
    .replace(/\b(mr|mrs|ms|miss|dr|prof|rev|sir|madam)\.?/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let base = 'staff';
  if (cleaned.length === 1) {
    base = cleaned[0];
  } else if (cleaned.length >= 2) {
    base = `${cleaned[0][0]}${cleaned[cleaned.length - 1]}`;
  }
  if (base.length < 3) base = `${base}staff`;

  const taken = new Set(existingUsers.map((u) => u.username.toLowerCase()));
  if (!taken.has(base)) return base;
  let counter = 2;
  while (taken.has(`${base}${counter}`)) counter += 1;
  return `${base}${counter}`;
}

interface IssuedCreds {
  fullName: string;
  username: string;
  schoolCode: string;
  role: string;
  pin: string;
  isReset?: boolean;
  offlineSaved?: boolean;
}

async function createLoginForStaff(params: {
  staffId: number;
  fullName: string;
  username: string;
  role: UserRole;
  email?: string;
  phone?: string;
  tempPin: string;
  assignedClassIds?: number[];
  schoolId: string;
  actorId: string;
  actorName: string;
}): Promise<{ ok: boolean; creds?: IssuedCreds; error?: string }> {
  const normalizedUsername = params.username.trim().toLowerCase().replace(/\s+/g, '');
  if (!params.fullName.trim()) {
    return { ok: false, error: 'Full name is required.' };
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
      error: `Username "${normalizedUsername}" is already taken in this school. Please choose another username.`,
    };
  }

  const newId = `usr-${crypto.randomUUID ? crypto.randomUUID() : Date.now()}`;
  const apiPayload = {
    id: newId,
    schoolId: params.schoolId,
    fullName: params.fullName.trim(),
    username: normalizedUsername,
    role: params.role,
    email: params.email?.trim() || undefined,
    phone: params.phone?.trim() || undefined,
    tempPin: params.tempPin,
  };

  const hasCloud = await ensureCloudSession();
  if (!hasCloud) {
    return { ok: false, error: 'Needs internet: creating a staff login requires an active online connection.' };
  }
  const res = await apiFetch('/api/users', {
    method: 'POST',
    body: apiPayload,
  });
  if (res.offline) {
    return { ok: false, error: 'Needs internet: creating a staff login requires an active online connection.' };
  }
  if (!res.ok) {
    return { ok: false, error: res.error || 'Could not create user account on the server.' };
  }

  const hashedPin = await hashSecret(params.tempPin);
  const newUser: UserAccount = {
    id: newId,
    schoolId: params.schoolId,
    username: normalizedUsername,
    pinHash: hashedPin,
    mustChangePin: true,
    role: params.role,
    fullName: params.fullName.trim(),
    email: params.email?.trim() || undefined,
    phone: params.phone?.trim() || undefined,
    assignedClassIds: params.role === 'Teacher' ? params.assignedClassIds || [] : undefined,
  };

  await db.transaction('rw', [db.users, db.staff, db.classes, db.auditLogs], async () => {
    await db.users.put(newUser);
    await db.staff.update(params.staffId, {
      userId: newId,
      username: normalizedUsername,
      schoolId: params.schoolId,
    });
    if (params.role === 'Teacher' && params.assignedClassIds?.length) {
      for (const clsId of params.assignedClassIds) {
        const cls = await db.classes.get(clsId);
        if (cls && !cls.assignedTeacherName?.trim()) {
          await db.classes.update(clsId, { assignedTeacherName: params.fullName.trim() });
        }
      }
    }
    await db.auditLogs.add({
      timestamp: new Date().toISOString(),
      actorId: params.actorId,
      actorName: params.actorName,
      schoolId: params.schoolId,
      action: 'STAFF_LOGIN_CREATED',
      details: `Created login "@${normalizedUsername}" (${params.role}) for staff member "${params.fullName.trim()}". Synced to D1.`,
    });
  });

  return {
    ok: true,
    creds: {
      fullName: newUser.fullName,
      username: newUser.username,
      schoolCode: params.schoolId,
      role: newUser.role,
      pin: params.tempPin,
      isReset: false,
      offlineSaved: false,
    },
  };
}

export default function StaffView() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const canManageLogins = !!session && ALLOWED_ADMIN_ROLES.has(session.role);

  const [isAdding, setIsAdding] = useState(false);
  const [editingStaff, setEditingStaff] = useState<StaffType | null>(null);
  const [assigningLoginStaff, setAssigningLoginStaff] = useState<StaffType | null>(null);
  const [staffToDelete, setStaffToDelete] = useState<{ member: StaffType; linkedUser?: UserAccount } | null>(null);
  const [deleteLinkedUser, setDeleteLinkedUser] = useState(true);
  const [issuedCreds, setIssuedCreds] = useState<IssuedCreds | null>(null);
  const [copiedCreds, setCopiedCreds] = useState(false);
  const [notice, setNotice] = useState<{ type: 'info' | 'error'; text: string } | null>(null);
  const [showSensitiveDetails, setShowSensitiveDetails] = useState(false);
  const [revealedStaffIds, setRevealedStaffIds] = useState<Set<number>>(() => new Set());

  const toggleRevealStaffMember = (id?: number) => {
    if (!id || !canManageLogins) return;
    setRevealedStaffIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  useEffect(() => {
    let cancelled = false;
    void autoLinkStaffAccounts(activeSchoolId);
    void pullCloudTruth({ schoolId: activeSchoolId, forceFull: false }).then(() => {
      if (!cancelled) void autoLinkStaffAccounts(activeSchoolId);
    });
    return () => {
      cancelled = true;
    };
  }, [activeSchoolId]);

  const rawStaffList = useLiveQuery(async () => {
    const all = await db.staff.toArray();
    return all.filter((s) => !s.schoolId || s.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const staffList = useMemo(() => dedupeStaff(rawStaffList), [rawStaffList]);

  const schoolUsers = useLiveQuery(async () => {
    const all = await db.users.toArray();
    return all.filter((u) => !u.schoolId || u.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const schoolClasses = useLiveQuery(async () => {
    const all = await db.classes.toArray();
    return all.filter((c) => !c.schoolId || c.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const findLinkedUser = useMemo(() => {
    return (member: StaffType): UserAccount | undefined => {
      if (member.userId) {
        const byId = schoolUsers.find((u) => u.id === member.userId);
        if (byId) return byId;
      }
      if (member.username) {
        const byUsername = schoolUsers.find(
          (u) => u.username.toLowerCase() === member.username!.toLowerCase()
        );
        if (byUsername) return byUsername;
      }
      if (member.email?.trim()) {
        const byEmail = schoolUsers.find(
          (u) => u.email && u.email.trim().toLowerCase() === member.email!.trim().toLowerCase()
        );
        if (byEmail) return byEmail;
      }
      const lowerName = (member.fullName || '').trim().toLowerCase();
      if (!lowerName) return undefined;
      return schoolUsers.find(
        (u) =>
          u.role !== 'Student' &&
          u.role !== 'Parent' &&
          u.fullName.trim().toLowerCase() === lowerName
      );
    };
  }, [schoolUsers]);

  const getTeacherAssignments = useMemo(() => {
    return (member: StaffType, linkedUser?: UserAccount) => {
      const memberName = normalizeStaffText(member.fullName);
      const memberUser = normalizeStaffCompact(member.username || linkedUser?.username);
      const userAssignedClassIds = new Set<number>(linkedUser?.assignedClassIds || []);
      const homeroomClasses: string[] = [];
      const subjectsList: string[] = [];

      for (const cls of schoolClasses) {
        const clsTeacherName = normalizeStaffText(cls.assignedTeacherName);
        const clsTeacherUser = normalizeStaffCompact(cls.assignedTeacherName);
        const isHomeroom =
          (cls.id !== undefined && userAssignedClassIds.has(cls.id)) ||
          (memberName && clsTeacherName === memberName) ||
          (memberUser && clsTeacherUser === memberUser);
        if (isHomeroom) homeroomClasses.push(cls.name);

        if (Array.isArray(cls.subjectTeachers)) {
          for (const st of cls.subjectTeachers) {
            const stName = normalizeStaffText(st.teacherName);
            const stUser = normalizeStaffCompact(st.teacherUsername || st.teacherName);
            if (
              (linkedUser?.id && st.teacherId === linkedUser.id) ||
              (memberName && stName === memberName) ||
              (memberUser && stUser === memberUser)
            ) {
              subjectsList.push(`${cls.name}: ${st.subject}`);
            }
          }
        }
      }
      return { homeroomClasses, subjectsList, hasAny: homeroomClasses.length > 0 || subjectsList.length > 0 };
    };
  }, [schoolClasses]);

  const stats = useMemo(() => {
    let withLogin = 0;
    staffList.forEach((m) => {
      if (findLinkedUser(m)) withLogin += 1;
    });
    const unifiedTotal = countUnifiedStaff(rawStaffList, schoolUsers);
    return {
      total: Math.max(staffList.length, unifiedTotal),
      withLogin,
      withoutLogin: Math.max(0, staffList.length - withLogin),
    };
  }, [staffList, rawStaffList, schoolUsers, findLinkedUser]);

  const handleResetPin = async (member: StaffType, user: UserAccount) => {
    if (!canManageLogins || !session) return;
    setNotice(null);
    const hasCloud = await ensureCloudSession();
    if (!hasCloud) {
      setNotice({ type: 'error', text: 'Needs internet: resetting a staff PIN requires an active online connection.' });
      return;
    }

    const newPin = generateSixDigitPin();
    const res = await apiFetch(`/api/users/${encodeURIComponent(user.id)}/reset-pin`, {
      method: 'POST',
      body: { newPin },
    });
    if (res.offline) {
      setNotice({ type: 'error', text: 'Needs internet: resetting a staff PIN requires an active online connection.' });
      return;
    }
    if (!res.ok) {
      setNotice({ type: 'error', text: res.error || 'Could not reset PIN on the server.' });
      return;
    }

    const hashedPin = await hashSecret(newPin);
    await db.transaction('rw', [db.users, db.staff, db.auditLogs], async () => {
      await db.users.update(user.id, {
        pinHash: hashedPin,
        mustChangePin: true,
      });
      if (member.id && !member.userId) {
        await db.staff.update(member.id, { userId: user.id, username: user.username });
      }
      await db.auditLogs.add({
        timestamp: new Date().toISOString(),
        actorId: session.userId,
        actorName: session.fullName,
        schoolId: activeSchoolId,
        action: 'USER_PIN_RESET',
        details: `Issued a new temporary 6-digit PIN for staff user "@${user.username}". Synced to D1.`,
      });
    });

    setIssuedCreds({
      fullName: user.fullName,
      username: user.username,
      schoolCode: user.schoolId || activeSchoolId,
      role: user.role,
      pin: newPin,
      isReset: true,
      offlineSaved: false,
    });
  };

  const handleConfirmDelete = async () => {
    if (!staffToDelete?.member.id || !session) return;
    const { member, linkedUser } = staffToDelete;
    setNotice(null);

    if (deleteLinkedUser && linkedUser && linkedUser.id !== session.userId && canManageLogins) {
      const hasCloud = await ensureCloudSession();
      if (!hasCloud) {
        setNotice({ type: 'error', text: 'Needs internet: deleting a linked user account requires an active online connection.' });
        setStaffToDelete(null);
        return;
      }
      const res = await apiFetch(`/api/users/${encodeURIComponent(linkedUser.id)}`, {
        method: 'DELETE',
      });
      if (res.offline) {
        setNotice({ type: 'error', text: 'Needs internet: deleting a linked user account requires an active online connection.' });
        setStaffToDelete(null);
        return;
      }
      if (!res.ok && res.status !== 404) {
        setNotice({ type: 'error', text: res.error || 'Could not remove linked login account.' });
        setStaffToDelete(null);
        return;
      }

      await db.transaction('rw', [db.staff, db.users, db.auditLogs], async () => {
        await db.staff.delete(member.id!);
        await db.users.delete(linkedUser.id);
        await db.auditLogs.add({
          timestamp: new Date().toISOString(),
          actorId: session.userId,
          actorName: session.fullName,
          schoolId: activeSchoolId,
          action: 'STAFF_AND_USER_DELETED',
          details: `Removed staff member "${member.fullName}" and linked login "@${linkedUser.username}".`,
        });
      });
    } else {
      await db.staff.delete(member.id!);
    }
    void flushPendingCloudMutations();

    setStaffToDelete(null);
  };

  const copyCredentials = async () => {
    if (!issuedCreds) return;
    const msg = `Comfort School Manager Login Details\nName: ${issuedCreds.fullName}\nRole: ${issuedCreds.role}\nSchool Code: ${issuedCreds.schoolCode}\nUsername: ${issuedCreds.username}\nTemporary 6-Digit PIN: ${issuedCreds.pin}\n\nNote: On your first sign-in, please replace this temporary PIN with your own password (12+ characters recommended).`;
    try {
      await navigator.clipboard.writeText(msg);
      setCopiedCreds(true);
      setTimeout(() => setCopiedCreds(false), 2500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="space-y-6 pb-10">
      <div className="flex justify-between items-center flex-wrap gap-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white tracking-tight">Staff Section</h2>
          <p className="text-gray-500 dark:text-slate-400 mt-1">
            Manage teachers, bursars, and staff members — personal phone, email, and addresses are protected from public view.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canManageLogins && (
            <button
              type="button"
              onClick={() => setShowSensitiveDetails((prev) => !prev)}
              className={`px-3 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer border ${
                showSensitiveDetails
                  ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 border-amber-300 dark:border-amber-700 hover:bg-amber-100'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-700 hover:bg-slate-200'
              }`}
              title={showSensitiveDetails ? 'Hide sensitive contact details' : 'Unmask sensitive contact details (Admin view)'}
            >
              {showSensitiveDetails ? (
                <>
                  <EyeOff className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span>Mask Details</span>
                </>
              ) : (
                <>
                  <Eye className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>Reveal Personal Info</span>
                </>
              )}
            </button>
          )}
          <button
            onClick={() => setIsAdding(true)}
            className="bg-primary text-white px-4 py-2 rounded-lg font-medium flex items-center gap-2 hover:bg-primary/95 transition-colors shadow-lg shadow-cyan-500/10 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Add Staff Member
          </button>
        </div>
      </div>

      {/* Privacy Protection Banner */}
      <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-xs text-slate-700 dark:text-slate-300 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span className="truncate">
            <strong className="text-gray-900 dark:text-white">Privacy Protection Active:</strong> Personal phone numbers, emails, and physical addresses are masked from public view.
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300">
            <Lock className="w-3 h-3" />
            {showSensitiveDetails ? 'Admin Unmasked View' : 'Protected / Masked'}
          </span>
        </div>
      </div>

      {notice && (
        <div
          className={`p-3.5 rounded-xl border text-sm font-bold flex items-center justify-between gap-2 ${
            notice.type === 'error'
              ? 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
              : 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
          }`}
        >
          <span>{notice.text}</span>
          <button onClick={() => setNotice(null)} className="p-1 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Staff Login Coverage Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="glass-card p-4">
          <span className="text-xs font-bold uppercase text-gray-500 block">Total Staff</span>
          <span className="text-2xl font-black text-gray-900 dark:text-white">{stats.total}</span>
        </div>
        <div className="glass-card p-4">
          <span className="text-xs font-bold uppercase text-emerald-600 block">With Login Access</span>
          <span className="text-2xl font-black text-emerald-700 dark:text-emerald-400">{stats.withLogin}</span>
        </div>
        <div className="glass-card p-4">
          <span className="text-xs font-bold uppercase text-amber-600 block">Need Credentials</span>
          <span className="text-2xl font-black text-amber-600 dark:text-amber-400">{stats.withoutLogin}</span>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {staffList.length === 0 ? (
          <div className="col-span-full py-16 text-center text-gray-500 bg-white dark:bg-slate-900/40 rounded-xl border border-dashed border-gray-300 dark:border-cyan-900/40">
            <User className="w-12 h-12 mx-auto text-gray-400 mb-2" />
            <p className="text-lg font-medium">No staff members found</p>
            <p className="text-sm text-gray-400">Click &quot;Add Staff Member&quot; to register staff and create their login credentials.</p>
          </div>
        ) : (
          staffList.map((member) => {
            const linkedUser = findLinkedUser(member);
            return (
              <div key={member.id} className="glass-card flex flex-col justify-between gap-4">
                <div>
                  <div className="flex justify-between items-start mb-4 gap-2">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="p-3 rounded-lg bg-cyan-500/10 text-cyan-500 shrink-0">
                        <Shield className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <h3 className="font-bold text-lg text-gray-900 dark:text-white truncate">{member.fullName}</h3>
                        <span className="inline-block bg-primary/10 text-primary dark:bg-cyan-500/20 dark:text-cyan-400 px-2.5 py-0.5 rounded-full text-xs font-semibold mt-1">
                          {member.title}
                        </span>
                      </div>
                    </div>
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-xs font-semibold shrink-0 ${
                        member.status === 'Active'
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-400'
                          : 'bg-zinc-100 text-zinc-800 dark:bg-zinc-500/10 dark:text-zinc-400'
                      }`}
                    >
                      {member.status}
                    </span>
                  </div>

                  {/* Login Account Status Badge */}
                  <div className="mb-3">
                    {linkedUser ? (
                      <div
                        className={`p-2.5 rounded-xl border text-xs flex items-center gap-2 ${
                          linkedUser.mustChangePin
                            ? 'bg-amber-50 dark:bg-amber-950/20 border-amber-200 dark:border-amber-800/40 text-amber-800 dark:text-amber-300'
                            : 'bg-emerald-50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800/40 text-emerald-800 dark:text-emerald-300'
                        }`}
                      >
                        <UserCheck className="w-4 h-4 shrink-0" />
                        <div className="min-w-0">
                          <span className="font-black block truncate">
                            Login: <span className="font-mono">@{linkedUser.username}</span> ({linkedUser.role})
                          </span>
                          <span className="text-[11px] opacity-85">
                            {linkedUser.mustChangePin
                              ? 'Temporary PIN active — must change on first login'
                              : 'Account active — password set'}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="p-2.5 rounded-xl border border-dashed border-gray-300 dark:border-slate-700 bg-gray-50 dark:bg-slate-800/40 text-xs text-gray-600 dark:text-slate-300 flex items-center gap-2">
                        <KeyRound className="w-4 h-4 text-gray-400 shrink-0" />
                        <span className="font-semibold">No login account assigned yet</span>
                      </div>
                    )}
                  </div>

                  <div className="space-y-1.5 text-sm text-gray-600 dark:text-slate-300">
                    {(() => {
                      const roleLower = (member.title || '').toLowerCase();
                      const isTeaching =
                        roleLower.includes('teacher') ||
                        roleLower.includes('lecturer') ||
                        linkedUser?.role === 'Teacher';
                      if (!isTeaching) return null;
                      const assigned = getTeacherAssignments(member, linkedUser);
                      if (!assigned.hasAny) {
                        return (
                          <div className="p-2 rounded-xl bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800/40 text-xs font-semibold text-sky-800 dark:text-sky-300 flex items-center gap-1.5">
                            <BookOpen className="w-3.5 h-3.5 shrink-0" />
                            <span>Waiting to be assigned Class(es) or Subject(s)</span>
                          </div>
                        );
                      }
                      return (
                        <div className="p-2 rounded-xl bg-indigo-50/80 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800/40 text-xs text-indigo-800 dark:text-indigo-200 space-y-1">
                          {assigned.homeroomClasses.length > 0 && (
                            <div className="font-semibold">
                              Class Teacher: {assigned.homeroomClasses.join(', ')}
                            </div>
                          )}
                          {assigned.subjectsList.length > 0 && (
                            <div className="text-[11px] opacity-90">
                              Subjects: {assigned.subjectsList.slice(0, 4).join(' • ')}
                              {assigned.subjectsList.length > 4 ? ` +${assigned.subjectsList.length - 4} more` : ''}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* Sensitive Personal Details — Hidden from public view */}
                    {(() => {
                      const isMemberRevealed =
                        canManageLogins &&
                        (showSensitiveDetails || (member.id !== undefined && revealedStaffIds.has(member.id)));
                      const hasAddress = !!(member.physicalAddress || member.address);
                      const hasContact = !!member.contact;
                      const hasEmail = !!member.email;
                      const hasAnySensitive = hasContact || hasEmail || hasAddress;

                      return (
                        <div className="p-2.5 rounded-xl bg-slate-50/70 dark:bg-slate-900/60 border border-slate-200/70 dark:border-slate-800 space-y-1.5 mt-2">
                          <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                            <span className="flex items-center gap-1 text-slate-700 dark:text-slate-300">
                              <Lock className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                              Contact &amp; Address
                            </span>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[10px] font-medium lowercase text-emerald-600 dark:text-emerald-400">
                                {isMemberRevealed ? 'admin visible' : 'hidden from public view'}
                              </span>
                              {canManageLogins && member.id && hasAnySensitive && (
                                <button
                                  type="button"
                                  onClick={() => toggleRevealStaffMember(member.id)}
                                  className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-0.5 rounded cursor-pointer"
                                  title={isMemberRevealed ? 'Mask this staff member' : 'Unmask this staff member'}
                                >
                                  {isMemberRevealed ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                                </button>
                              )}
                            </div>
                          </div>

                          {hasAnySensitive ? (
                            <div className="space-y-1 text-xs">
                              {hasContact && (
                                <div className="flex justify-between items-center gap-2">
                                  <span className="text-slate-400 shrink-0">Phone:</span>
                                  <span className="font-mono font-semibold text-gray-900 dark:text-white">
                                    {isMemberRevealed ? member.contact : maskPhone(member.contact)}
                                  </span>
                                </div>
                              )}
                              {hasEmail && (
                                <div className="flex justify-between items-center gap-2">
                                  <span className="text-slate-400 shrink-0">Email:</span>
                                  <span className="font-mono font-semibold text-gray-900 dark:text-white truncate max-w-[190px]">
                                    {isMemberRevealed ? member.email : maskEmail(member.email)}
                                  </span>
                                </div>
                              )}
                              {hasAddress && (
                                <div className="flex justify-between items-center gap-2">
                                  <span className="text-slate-400 shrink-0">Address:</span>
                                  <span className="font-medium text-gray-900 dark:text-white truncate max-w-[190px]">
                                    {isMemberRevealed
                                      ? (member.physicalAddress || member.address)
                                      : maskAddress(member.physicalAddress || member.address)}
                                  </span>
                                </div>
                              )}
                            </div>
                          ) : (
                            <p className="text-[11px] italic text-slate-400">No personal contact details recorded</p>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                </div>

                <div className="pt-3 border-t border-gray-100 dark:border-cyan-900/10 flex flex-wrap justify-between items-center gap-2">
                  {canManageLogins ? (
                    linkedUser ? (
                      <button
                        type="button"
                        onClick={() => void handleResetPin(member, linkedUser)}
                        className="px-2.5 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 dark:bg-amber-500/15 dark:hover:bg-amber-500/25 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-500/30 flex items-center gap-1.5 text-xs font-bold cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Reset PIN
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setAssigningLoginStaff(member)}
                        className="px-3 py-1.5 rounded-lg bg-primary text-white hover:bg-primary/95 flex items-center gap-1.5 text-xs font-bold cursor-pointer"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        Create Login
                      </button>
                    )
                  ) : (
                    <span />
                  )}

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setEditingStaff(member)}
                      className="p-1.5 px-2.5 rounded text-gray-500 hover:text-cyan-500 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors flex items-center gap-1 text-xs font-medium cursor-pointer"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDeleteLinkedUser(true);
                        setStaffToDelete({ member, linkedUser });
                      }}
                      className="p-1.5 px-2.5 rounded text-gray-400 hover:text-red-500 hover:bg-red-500/5 transition-colors flex items-center gap-1 text-xs font-medium cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Delete
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {(isAdding || editingStaff) && (
        <StaffFormModal
          staff={editingStaff}
          existingLinkedUser={editingStaff ? findLinkedUser(editingStaff) : undefined}
          existingUsers={schoolUsers}
          schoolClasses={schoolClasses}
          schoolId={activeSchoolId}
          canManageLogins={canManageLogins}
          onClose={() => {
            setIsAdding(false);
            setEditingStaff(null);
          }}
          onCredentialsIssued={(creds) => setIssuedCreds(creds)}
        />
      )}

      {assigningLoginStaff && (
        <AssignLoginModal
          staff={assigningLoginStaff}
          existingUsers={schoolUsers}
          schoolClasses={schoolClasses}
          schoolId={activeSchoolId}
          onClose={() => setAssigningLoginStaff(null)}
          onCredentialsIssued={(creds) => {
            setAssigningLoginStaff(null);
            setIssuedCreds(creds);
          }}
        />
      )}

      {/* Issued Login Credentials Card */}
      {issuedCreds && (
        <div
          className="fixed inset-0 bg-black/60 z-[80] flex items-center justify-center p-3 backdrop-blur-xs"
          onClick={() => setIssuedCreds(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="text-lg font-black text-gray-900 dark:text-white">
                    {issuedCreds.isReset ? 'New Temporary PIN Issued' : 'Staff Login Created'}
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    Share these credentials securely with the staff member.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIssuedCreds(null)}
                className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 text-gray-500 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2 text-sm">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 font-semibold">Name</span>
                <span className="font-black text-gray-900 dark:text-white text-right">{issuedCreds.fullName}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 font-semibold">Role</span>
                <span className="font-bold text-primary dark:text-cyan-400">{issuedCreds.role}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 font-semibold">School Code</span>
                <span className="font-mono font-bold text-gray-900 dark:text-white">{issuedCreds.schoolCode}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 font-semibold">Username</span>
                <span className="font-mono font-bold text-gray-900 dark:text-white">{issuedCreds.username}</span>
              </div>
              <div className="flex justify-between items-center gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <span className="text-slate-500 font-semibold">Temporary PIN</span>
                <span className="font-mono text-2xl font-black tracking-[0.2em] text-primary dark:text-cyan-400">
                  {issuedCreds.pin}
                </span>
              </div>
            </div>

            <p className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 rounded-xl p-3 font-semibold">
              First-login security: this staff member will be required to change their temporary PIN on their first login.
            </p>
            {issuedCreds.offlineSaved && (
              <p className="text-[11px] font-bold text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-xl px-3 py-2">
                Saved locally and queued to sync automatically when connected.
              </p>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void copyCredentials()}
                className="flex-1 py-2.5 px-4 rounded-xl bg-primary text-white font-bold text-sm flex items-center justify-center gap-2 cursor-pointer"
              >
                <Copy className="w-4 h-4" />
                {copiedCreds ? 'Copied!' : 'Copy Login Details'}
              </button>
              <button
                type="button"
                onClick={() => setIssuedCreds(null)}
                className="py-2.5 px-5 rounded-xl border border-gray-300 dark:border-slate-700 font-bold text-sm cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Staff Confirmation Modal */}
      {staffToDelete && (
        <div
          className="fixed inset-0 bg-black/70 z-[80] flex items-center justify-center p-3 backdrop-blur-xs"
          onClick={() => setStaffToDelete(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border-2 border-red-500 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="w-11 h-11 rounded-2xl bg-red-100 dark:bg-red-950/60 text-red-600 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-lg font-black text-red-700 dark:text-red-400">Remove Staff Member?</h3>
                <p className="text-sm text-gray-700 dark:text-slate-300 mt-1">
                  Are you sure you want to remove <strong>{staffToDelete.member.fullName}</strong> from the staff directory?
                </p>
              </div>
            </div>

            {staffToDelete.linkedUser && staffToDelete.linkedUser.id !== session?.userId && canManageLogins && (
              <label className="flex items-center gap-2.5 p-3 rounded-xl bg-red-50 dark:bg-red-950/25 border border-red-200 dark:border-red-900/40 text-xs font-bold text-red-800 dark:text-red-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={deleteLinkedUser}
                  onChange={(e) => setDeleteLinkedUser(e.target.checked)}
                  className="w-4 h-4 rounded text-red-600"
                />
                <span>
                  Also delete linked login account (<code>@{staffToDelete.linkedUser.username}</code>)
                </span>
              </label>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void handleConfirmDelete()}
                className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-sm cursor-pointer"
              >
                Remove
              </button>
              <button
                type="button"
                onClick={() => setStaffToDelete(null)}
                className="py-2.5 px-5 rounded-xl border border-gray-300 dark:border-slate-700 font-bold text-sm cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface AssignLoginModalProps {
  staff: StaffType;
  existingUsers: UserAccount[];
  schoolClasses: Class[];
  schoolId: string;
  onClose: () => void;
  onCredentialsIssued: (creds: IssuedCreds) => void;
}

function AssignLoginModal({
  staff,
  existingUsers,
  schoolClasses,
  schoolId,
  onClose,
  onCredentialsIssued,
}: AssignLoginModalProps) {
  const session = getCurrentSession();
  const [username, setUsername] = useState(() => suggestUsername(staff.fullName, existingUsers));
  const [role, setRole] = useState<UserRole>(() => mapTitleToRole(staff.title));
  const [tempPin, setTempPin] = useState(() => generateSixDigitPin());
  const [assignedClassIds, setAssignedClassIds] = useState<number[]>(() =>
    schoolClasses
      .filter(
        (c) =>
          c.id !== undefined &&
          (c.assignedTeacherName?.trim().toLowerCase() === staff.fullName.trim().toLowerCase() ||
            c.subjectTeachers?.some(
              (st) => st.teacherName.trim().toLowerCase() === staff.fullName.trim().toLowerCase()
            ))
      )
      .map((c) => c.id!)
  );
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const toggleClass = (id: number) => {
    setAssignedClassIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!staff.id || !session) return;
    setError('');
    setSaving(true);
    try {
      const result = await createLoginForStaff({
        staffId: staff.id,
        fullName: staff.fullName,
        username,
        role,
        email: staff.email,
        phone: staff.contact,
        tempPin,
        assignedClassIds: role === 'Teacher' ? assignedClassIds : undefined,
        schoolId,
        actorId: session.userId,
        actorName: session.fullName,
      });
      if (!result.ok || !result.creds) {
        setError(result.error || 'Could not create login account.');
        return;
      }
      onCredentialsIssued(result.creds);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-[70] flex items-center justify-center p-4 backdrop-blur-xs" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 border dark:border-cyan-900/30 rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-center px-6 py-4 border-b dark:border-cyan-900/10 bg-gray-50/50 dark:bg-slate-950/30">
          <div>
            <h3 className="font-bold text-lg text-gray-900 dark:text-white">Create Login Account</h3>
            <p className="text-xs text-gray-500">
              Issue credentials for <strong>{staff.fullName}</strong> ({staff.title})
            </p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 p-1 rounded-lg cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto flex-1">
          {error && (
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-200">
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase text-gray-500 mb-1">Username</label>
              <input
                required
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/\s+/g, ''))}
                className="input-field font-mono"
                placeholder="e.g. tmoyo"
              />
            </div>
            <div>
              <label className="block text-xs font-bold uppercase text-gray-500 mb-1">System Role</label>
              <select
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
                className="input-field font-bold"
              >
                {STAFF_ROLES.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase text-gray-500 mb-1">
              Temporary 6-Digit PIN
            </label>
            <div className="flex gap-2">
              <input
                required
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={tempPin}
                onChange={(e) => setTempPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="input-field font-mono font-black tracking-[0.25em] text-center text-lg"
              />
              <button
                type="button"
                onClick={() => setTempPin(generateSixDigitPin())}
                className="px-4 rounded-xl border border-gray-300 dark:border-slate-700 bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 dark:hover:bg-slate-700 text-xs font-bold flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Generate
              </button>
            </div>
            <p className="text-[11px] text-gray-500 mt-1">
              They will be prompted to replace this temporary PIN with a password on their first login.
            </p>
          </div>

          {role === 'Teacher' && schoolClasses.length > 0 && (
            <div>
              <label className="block text-xs font-bold uppercase text-gray-500 mb-1.5 flex items-center gap-1.5">
                <BookOpen className="w-3.5 h-3.5 text-primary" />
                Assign Classes (Write Access)
              </label>
              <div className="max-h-36 overflow-y-auto border border-gray-200 dark:border-slate-700 rounded-xl p-2 space-y-1 bg-gray-50 dark:bg-slate-950/30">
                {schoolClasses.map((cls) => (
                  <label
                    key={cls.id}
                    className="flex items-center gap-2.5 p-2 rounded-lg hover:bg-white dark:hover:bg-slate-800 cursor-pointer text-xs font-bold"
                  >
                    <input
                      type="checkbox"
                      checked={cls.id !== undefined && assignedClassIds.includes(cls.id)}
                      onChange={() => cls.id !== undefined && toggleClass(cls.id)}
                      className="w-4 h-4 rounded text-primary"
                    />
                    <span>{cls.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-3 border-t border-gray-100 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-gray-300 dark:border-slate-700 text-sm font-bold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2 rounded-xl bg-primary text-white text-sm font-bold cursor-pointer disabled:opacity-60"
            >
              {saving ? 'Creating...' : 'Create Login & Issue PIN'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface StaffFormModalProps {
  staff?: StaffType | null;
  existingLinkedUser?: UserAccount;
  existingUsers: UserAccount[];
  schoolClasses: Class[];
  schoolId: string;
  canManageLogins: boolean;
  onClose: () => void;
  onCredentialsIssued: (creds: IssuedCreds) => void;
}

function StaffFormModal({
  staff,
  existingLinkedUser,
  existingUsers,
  schoolClasses,
  schoolId,
  canManageLogins,
  onClose,
  onCredentialsIssued,
}: StaffFormModalProps) {
  const session = getCurrentSession();
  const STANDARD_TITLES = ['Teacher', 'Lecturer', 'Bursar', 'Principal', 'Dean', 'Administrator', 'Librarian', 'Support Staff'];
  const isInitialCustom = !!staff?.title && !STANDARD_TITLES.includes(staff.title) && staff.title !== 'Other';
  const [fullName, setFullName] = useState(staff?.fullName || '');
  const [title, setTitle] = useState(isInitialCustom ? 'Other' : staff?.title || 'Teacher');
  const [customTitle, setCustomTitle] = useState(isInitialCustom ? staff?.title || '' : '');
  const [contact, setContact] = useState(staff?.contact || '');
  const [email, setEmail] = useState(staff?.email || '');
  const [physicalAddress, setPhysicalAddress] = useState(staff?.physicalAddress || staff?.address || '');
  const [status, setStatus] = useState<'Active' | 'Inactive'>(staff?.status || 'Active');

  // Optional inline credential creation (for new staff or existing staff without login)
  const canCreateInline = canManageLogins && !existingLinkedUser;
  const [createLogin, setCreateLogin] = useState(!staff && canManageLogins);
  const [username, setUsername] = useState(() =>
    staff ? suggestUsername(staff.fullName, existingUsers) : ''
  );
  const [usernameTouched, setUsernameTouched] = useState(false);
  const [loginRole, setLoginRole] = useState<UserRole>(() => mapTitleToRole(staff?.title || 'Teacher'));
  const [roleTouched, setRoleTouched] = useState(false);
  const [tempPin, setTempPin] = useState(() => generateSixDigitPin());
  const [assignedClassIds, setAssignedClassIds] = useState<number[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const handleNameChange = (val: string) => {
    setFullName(val);
    if (!usernameTouched && createLogin && val.trim().length >= 2) {
      setUsername(suggestUsername(val, existingUsers));
    }
  };

  const handleTitleChange = (val: string) => {
    setTitle(val);
    if (!roleTouched) {
      setLoginRole(mapTitleToRole(val === 'Other' ? customTitle || 'Other' : val));
    }
  };

  const toggleClass = (id: number) => {
    setAssignedClassIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const resolvedTitle = title === 'Other' ? customTitle.trim() : title;
    if (!resolvedTitle) {
      setError('Please specify the staff role / designation for "Other".');
      return;
    }
    setSaving(true);
    try {
      const data: StaffType = {
        schoolId: staff?.schoolId || schoolId,
        userId: staff?.userId || existingLinkedUser?.id,
        username: staff?.username || existingLinkedUser?.username,
        fullName: fullName.trim(),
        title: resolvedTitle,
        contact: contact.trim(),
        email: email.trim(),
        physicalAddress: physicalAddress.trim() || undefined,
        address: physicalAddress.trim() || undefined,
        status,
      };

      // Pre-validate login fields before saving staff record
      if (canCreateInline && createLogin) {
        const normalizedUsername = username.trim().toLowerCase().replace(/\s+/g, '');
        if (normalizedUsername.length < 3) {
          setError('Username must be at least 3 characters with no spaces.');
          return;
        }
        if (!/^\d{6}$/.test(tempPin)) {
          setError('Temporary PIN must be exactly 6 digits (0–9).');
          return;
        }
        if (WEAK_PINS.has(tempPin)) {
          setError('That 6-digit PIN is too easy to guess. Click Generate for a safer PIN.');
          return;
        }
        const dup = existingUsers.find(
          (u) => u.username.toLowerCase() === normalizedUsername
        );
        if (dup) {
          setError(`Username "${normalizedUsername}" is already used in this school.`);
          return;
        }
      }

      let savedStaffId: number;
      if (staff && staff.id) {
        await db.staff.update(staff.id, data);
        savedStaffId = staff.id;

        // Keep linked user profile details in sync
        if (existingLinkedUser) {
          await db.users.update(existingLinkedUser.id, {
            fullName: data.fullName,
            email: data.email || undefined,
            phone: data.contact || undefined,
          });
        }
      } else {
        savedStaffId = (await db.staff.add(data)) as number;
      }
      void flushPendingCloudMutations();

      if (canCreateInline && createLogin && session) {
        const result = await createLoginForStaff({
          staffId: savedStaffId,
          fullName: data.fullName,
          username,
          role: loginRole,
          email: data.email,
          phone: data.contact,
          tempPin,
          assignedClassIds: loginRole === 'Teacher' ? assignedClassIds : undefined,
          schoolId: data.schoolId || schoolId,
          actorId: session.userId,
          actorName: session.fullName,
        });
        if (!result.ok || !result.creds) {
          setError(result.error || 'Could not create login account.');
          return;
        }
        onClose();
        onCredentialsIssued(result.creds);
        return;
      }

      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border dark:border-cyan-900/30 rounded-xl shadow-xl w-full max-w-lg flex flex-col max-h-[88vh] overflow-hidden">
        <div className="flex justify-between items-center px-6 py-4.5 border-b dark:border-cyan-900/10 bg-gray-50/50 dark:bg-slate-950/20">
          <h3 className="font-bold text-lg text-gray-900 dark:text-white">
            {staff ? 'Edit Staff Member' : 'Add Staff Member'}
          </h3>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-650 dark:hover:text-cyan-400 cursor-pointer p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800">
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSave} className="flex-1 flex flex-col min-h-0">
          <div className="p-6 space-y-4 overflow-y-auto flex-1 min-h-0 text-left">
            {error && (
              <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-200">
                {error}
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-cyan-100/70 mb-1">Full Name</label>
              <input
                required
                type="text"
                value={fullName}
                onChange={(e) => handleNameChange(e.target.value)}
                className="input-field"
                placeholder="e.g. Mrs. Tendai Moyo"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-cyan-100/70 mb-1">Title / Designation</label>
              <select
                value={title}
                onChange={(e) => handleTitleChange(e.target.value)}
                className="input-field"
              >
                <option value="Teacher">Teacher</option>
                <option value="Lecturer">Lecturer</option>
                <option value="Bursar">Bursar</option>
                <option value="Principal">Principal</option>
                <option value="Dean">Dean</option>
                <option value="Administrator">Administrator</option>
                <option value="Librarian">Librarian</option>
                <option value="Support Staff">Support Staff</option>
                <option value="Other">Other (Specify below)</option>
              </select>
              {title === 'Other' && (
                <input
                  required
                  type="text"
                  value={customTitle}
                  onChange={(e) => {
                    setCustomTitle(e.target.value);
                    if (!roleTouched) setLoginRole(mapTitleToRole(e.target.value));
                  }}
                  className="input-field mt-2"
                  placeholder="Specify staff role (e.g. Lab Technician, Driver, Matron)"
                />
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-cyan-100/70 mb-1">
                  Contact Number <span className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold">(Protected)</span>
                </label>
                <input
                  type="text"
                  value={contact}
                  onChange={(e) => setContact(e.target.value)}
                  className="input-field"
                  placeholder="e.g. +263 77..."
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-cyan-100/70 mb-1">
                  Email Address <span className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold">(Protected)</span>
                </label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="input-field"
                  placeholder="e.g. tmoyo@school.edu"
                />
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-cyan-100/70 mb-1">
                Physical / Residential Address <span className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold">(Protected)</span>
              </label>
              <input
                type="text"
                value={physicalAddress}
                onChange={(e) => setPhysicalAddress(e.target.value)}
                className="input-field"
                placeholder="e.g. 14 Josiah Tongogara St, Harare"
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>Phone numbers, emails, and physical addresses are strictly hidden from public view.</span>
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-cyan-100/70 mb-1">Status</label>
              <div className="flex gap-4">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="status"
                    value="Active"
                    checked={status === 'Active'}
                    onChange={() => setStatus('Active')}
                    className="text-primary focus:ring-cyan-500 h-4 w-4"
                  />
                  <span className="text-sm font-medium text-gray-750 dark:text-gray-300">Active</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="status"
                    value="Inactive"
                    checked={status === 'Inactive'}
                    onChange={() => setStatus('Inactive')}
                    className="text-primary focus:ring-cyan-500 h-4 w-4"
                  />
                  <span className="text-sm font-medium text-gray-750 dark:text-gray-300">Inactive</span>
                </label>
              </div>
            </div>

            {/* Inline Login Credentials Setup */}
            {existingLinkedUser ? (
              <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/25 border border-emerald-200 dark:border-emerald-800/40 text-xs text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
                <UserCheck className="w-4 h-4 shrink-0" />
                <span>
                  Linked login account: <strong className="font-mono">@{existingLinkedUser.username}</strong> ({existingLinkedUser.role}). Name, email &amp; phone updates sync automatically.
                </span>
              </div>
            ) : (
              canCreateInline && (
                <div className="pt-3 border-t border-gray-200 dark:border-slate-800 space-y-3">
                  <label className="flex items-center gap-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={createLogin}
                      onChange={(e) => {
                        setCreateLogin(e.target.checked);
                        if (e.target.checked && !username && fullName.trim().length >= 2) {
                          setUsername(suggestUsername(fullName, existingUsers));
                        }
                      }}
                      className="w-4 h-4 rounded text-primary"
                    />
                    <span className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-1.5">
                      <KeyRound className="w-4 h-4 text-primary" />
                      Create login account &amp; issue credentials
                    </span>
                  </label>

                  {createLogin && (
                    <div className="p-3.5 rounded-xl bg-gray-50 dark:bg-slate-950/40 border border-gray-200 dark:border-slate-800 space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-bold uppercase text-gray-500 mb-1">Username</label>
                          <input
                            required
                            type="text"
                            value={username}
                            onChange={(e) => {
                              setUsernameTouched(true);
                              setUsername(e.target.value.toLowerCase().replace(/\s+/g, ''));
                            }}
                            className="input-field py-1.5 text-sm font-mono"
                            placeholder="e.g. tmoyo"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold uppercase text-gray-500 mb-1">System Role</label>
                          <select
                            value={loginRole}
                            onChange={(e) => {
                              setRoleTouched(true);
                              setLoginRole(e.target.value as UserRole);
                            }}
                            className="input-field py-1.5 text-sm font-bold"
                          >
                            {STAFF_ROLES.map((r) => (
                              <option key={r.value} value={r.value}>
                                {r.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div>
                        <label className="block text-[11px] font-bold uppercase text-gray-500 mb-1">
                          Temporary 6-Digit PIN
                        </label>
                        <div className="flex gap-2">
                          <input
                            required
                            type="text"
                            inputMode="numeric"
                            maxLength={6}
                            value={tempPin}
                            onChange={(e) => setTempPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                            className="input-field py-1.5 font-mono font-black tracking-[0.2em] text-center"
                          />
                          <button
                            type="button"
                            onClick={() => setTempPin(generateSixDigitPin())}
                            className="px-3 rounded-lg border border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-bold flex items-center gap-1 cursor-pointer shrink-0"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            Generate
                          </button>
                        </div>
                      </div>

                      {loginRole === 'Teacher' && schoolClasses.length > 0 && (
                        <div>
                          <label className="block text-[11px] font-bold uppercase text-gray-500 mb-1">
                            Assign Classes (optional)
                          </label>
                          <div className="max-h-28 overflow-y-auto border border-gray-200 dark:border-slate-700 rounded-lg p-1.5 space-y-1 bg-white dark:bg-slate-900">
                            {schoolClasses.map((cls) => (
                              <label
                                key={cls.id}
                                className="flex items-center gap-2 px-2 py-1 rounded hover:bg-gray-50 dark:hover:bg-slate-800 text-xs font-semibold cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={cls.id !== undefined && assignedClassIds.includes(cls.id)}
                                  onChange={() => cls.id !== undefined && toggleClass(cls.id)}
                                  className="w-3.5 h-3.5 rounded text-primary"
                                />
                                <span>{cls.name}</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            )}
          </div>

          <div className="flex justify-end gap-3 p-5 border-t dark:border-cyan-900/10 bg-gray-50/50 dark:bg-slate-950/10 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 border border-gray-300 dark:border-cyan-900/50 rounded-lg text-gray-750 dark:text-cyan-155/70 hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary/95 transition-colors cursor-pointer disabled:opacity-60"
            >
              {saving ? 'Saving...' : canCreateInline && createLogin ? 'Save & Issue Credentials' : 'Save Member'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
