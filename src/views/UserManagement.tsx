import React, { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  UserPlus,
  Users,
  KeyRound,
  Trash2,
  X,
  Copy,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
  AlertTriangle,
  Search,
  BookOpen,
} from 'lucide-react';
import { db, getCurrentSession } from '../db';
import type { UserAccount, UserRole } from '../types';
import { apiFetch, canCallCloudApi, ensureCloudSession } from '../services/apiClient';
import { flushPendingCloudMutations, subscribeCloudDataUpdated } from '../services/cloudSyncService';
import { cacheUserFromServer, getSyncStatus, subscribeSyncStatus, type SyncStatusState } from '../services/syncService';
import { hashSecret } from '../utils/authCrypto';

const ALLOWED_MANAGER_ROLES = new Set<UserRole>(['TenantAdmin', 'HeadTeacher', 'PlatformOwner']);

const ASSIGNABLE_ROLES: { value: UserRole; label: string; desc: string }[] = [
  { value: 'Teacher', label: 'Teacher / Lecturer', desc: 'Manages classes, marks, attendance & notices' },
  { value: 'Bursar', label: 'Bursar / Cashier', desc: 'Verifies fee payments, receipts & notices' },
  { value: 'HeadTeacher', label: 'Head Teacher', desc: 'Oversees staff, classes, results & users' },
  { value: 'Admissions', label: 'Admissions Officer', desc: 'Enrols students & manages applications' },
  { value: 'Parent', label: 'Parent / Guardian', desc: 'Views linked children & submits payment proofs' },
  { value: 'Student', label: 'Student / Learner', desc: 'Views own classes, marks & notices' },
  { value: 'TenantAdmin', label: 'School Administrator', desc: 'Full school management access' },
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

export default function UserManagement() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const canManageUsers = !!session && ALLOWED_MANAGER_ROLES.has(session.role);

  const users = useLiveQuery(
    async () => {
      if (!session) return [];
      const all = await db.users.toArray();
      if (session.role === 'PlatformOwner') {
        return all;
      }
      return all.filter((u) => (u.schoolId || 'comfort-academy') === activeSchoolId);
    },
    [activeSchoolId, session?.role]
  ) || [];

  const students = useLiveQuery(
    async () => {
      const all = await db.students.toArray();
      return all.filter((s) => (s.schoolId || 'comfort-academy') === activeSchoolId);
    },
    [activeSchoolId]
  ) || [];

  const schools = useLiveQuery(() => db.schools.toArray()) || [];
  const schoolClasses = useLiveQuery(async () => {
    const all = await db.classes.toArray();
    return all.filter((c) => !c.schoolId || c.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('All');
  const [isCreateOpen, setIsCreateOpen] = useState(false);

  // Create form state
  const [fullName, setFullName] = useState('');
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<UserRole>('Teacher');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [tempPin, setTempPin] = useState(() => generateSixDigitPin());
  const [linkedStudentIds, setLinkedStudentIds] = useState<number[]>([]);
  const [assignedClassIds, setAssignedClassIds] = useState<number[]>([]);
  const [targetSchoolId, setTargetSchoolId] = useState(activeSchoolId);
  const [formError, setFormError] = useState('');

  // Teacher class assignment modal
  const [assigningTeacher, setAssigningTeacher] = useState<UserAccount | null>(null);
  const [editTeacherClassIds, setEditTeacherClassIds] = useState<number[]>([]);

  // Feedback / credentials summary card
  const [issuedCreds, setIssuedCreds] = useState<{
    fullName: string;
    username: string;
    schoolCode: string;
    role: string;
    pin: string;
    isReset?: boolean;
    offlineSaved?: boolean;
  } | null>(null);
  const [copiedCreds, setCopiedCreds] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{ type: 'info' | 'error'; text: string } | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatusState>(() => getSyncStatus());

  // Delete confirmation modal
  const [userToDelete, setUserToDelete] = useState<UserAccount | null>(null);

  useEffect(() => subscribeSyncStatus(setSyncStatus), []);

  const isOfflineBlocked = syncStatus.state === 'offline' || !!syncStatus.noBackend || !canCallCloudApi();

  useEffect(() => {
    if (!canManageUsers) return;
    let cancelled = false;
    const loadCloudUsers = async () => {
      if (!(await ensureCloudSession())) return;
      const res = await apiFetch<{
        users: Array<{
          id: string;
          schoolId?: string;
          username: string;
          fullName: string;
          role: UserRole;
          status?: 'Active' | 'Disabled';
          mustChangePin?: boolean;
          email?: string;
          phone?: string;
          assignedClassIds?: number[];
          linkedStudentIds?: number[];
        }>;
      }>('/api/users');
      if (cancelled || !res.ok || !res.data?.users) return;
      for (const u of res.data.users) {
        await cacheUserFromServer(u);
        if (u.status) {
          await db.users.update(u.id, { status: u.status });
        }
      }
    };
    void loadCloudUsers();
    const unsub = subscribeCloudDataUpdated(() => {
      void loadCloudUsers();
    });
    const timer = window.setInterval(() => {
      if (!document.hidden && navigator.onLine) {
        void loadCloudUsers();
      }
    }, 20000);
    return () => {
      cancelled = true;
      unsub();
      window.clearInterval(timer);
    };
  }, [canManageUsers, activeSchoolId]);

  if (!canManageUsers) {
    return (
      <div className="max-w-2xl mx-auto p-6 sm:p-8 rounded-3xl border border-red-200 dark:border-red-900/40 bg-red-50 dark:bg-red-950/30 text-center space-y-3">
        <ShieldCheck className="w-12 h-12 mx-auto text-red-600 dark:text-red-400" />
        <h2 className="text-2xl font-black text-[#111111] dark:text-white">Administrator Access Required</h2>
        <p className="text-base text-slate-700 dark:text-slate-300">
          Only School Administrators, Head Teachers, and the Platform Owner can create or manage user accounts.
        </p>
      </div>
    );
  }

  const filteredUsers = users.filter((u) => {
    const matchesRole = roleFilter === 'All' || u.role === roleFilter;
    const q = search.trim().toLowerCase();
    const matchesSearch =
      !q ||
      u.fullName.toLowerCase().includes(q) ||
      u.username.toLowerCase().includes(q) ||
      (u.email || '').toLowerCase().includes(q) ||
      u.role.toLowerCase().includes(q);
    return matchesRole && matchesSearch;
  });

  const awaitingFirstLoginCount = users.filter((u) => u.mustChangePin).length;
  const staffCount = users.filter((u) => ['TenantAdmin', 'HeadTeacher', 'Teacher', 'Bursar', 'Admissions', 'PlatformOwner'].includes(u.role)).length;
  const familyCount = users.filter((u) => u.role === 'Parent' || u.role === 'Student').length;

  const openCreateModal = () => {
    setFullName('');
    setUsername('');
    setRole('Teacher');
    setEmail('');
    setPhone('');
    setTempPin(generateSixDigitPin());
    setLinkedStudentIds([]);
    setAssignedClassIds([]);
    setTargetSchoolId(activeSchoolId);
    setFormError('');
    setIsCreateOpen(true);
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    setSyncNotice(null);

    const normalizedUsername = username.trim().toLowerCase().replace(/\s+/g, '');
    if (!fullName.trim()) {
      setFormError('Please enter the user’s full name.');
      return;
    }
    if (normalizedUsername.length < 3) {
      setFormError('Username must be at least 3 characters with no spaces.');
      return;
    }
    if (!/^\d{6}$/.test(tempPin)) {
      setFormError('Temporary PIN must be exactly 6 digits (0–9).');
      return;
    }
    if (WEAK_PINS.has(tempPin)) {
      setFormError('That 6-digit PIN is too easy to guess. Tap Generate for a safer PIN.');
      return;
    }

    const schoolCodeToUse = session.role === 'PlatformOwner' ? targetSchoolId : activeSchoolId;
    const allUsers = await db.users.toArray();
    const duplicate = allUsers.find(
      (u) =>
        u.username.toLowerCase() === normalizedUsername &&
        (u.schoolId || 'comfort-academy').toLowerCase() === schoolCodeToUse.toLowerCase()
    );
    if (duplicate) {
      setFormError(`Username "${normalizedUsername}" is already used in this school. Choose another username.`);
      return;
    }

    const newId = `usr-${crypto.randomUUID ? crypto.randomUUID() : Date.now()}`;
    const apiPayload = {
      id: newId,
      schoolId: schoolCodeToUse,
      fullName: fullName.trim(),
      username: normalizedUsername,
      role,
      email: email.trim() || undefined,
      phone: phone.trim() || undefined,
      tempPin,
      linkedStudentIds: role === 'Parent' || role === 'Student' ? linkedStudentIds : undefined,
    };

    setIsSaving(true);
    try {
      if (isOfflineBlocked || !(await ensureCloudSession())) {
        setFormError('Needs internet: User creation must execute directly on the Cloudflare D1 server.');
        return;
      }

      const res = await apiFetch<{
        user: {
          id: string;
          schoolId: string;
          username: string;
          fullName: string;
          role: UserRole;
          mustChangePin?: boolean;
          email?: string;
          phone?: string;
        };
      }>('/api/users', {
        method: 'POST',
        body: { ...apiPayload, assignedClassIds: role === 'Teacher' ? assignedClassIds : undefined },
      });

      if (!res.ok) {
        setFormError(
          res.offline
            ? 'Needs internet: User creation cannot be queued offline.'
            : res.error || 'Could not create user account.'
        );
        return;
      }

      if (role === 'Teacher' && assignedClassIds.length > 0) {
        await apiFetch(`/api/users/${encodeURIComponent(newId)}/classes`, {
          method: 'PATCH',
          body: { assignedClassIds },
        });
      }

      const hashedPin = await hashSecret(tempPin);
      const newUser: UserAccount = {
        id: newId,
        schoolId: schoolCodeToUse,
        username: normalizedUsername,
        pinHash: hashedPin,
        mustChangePin: true,
        status: 'Active',
        role,
        fullName: fullName.trim(),
        email: email.trim() || undefined,
        phone: phone.trim() || undefined,
        linkedStudentIds: role === 'Parent' || role === 'Student' ? linkedStudentIds : undefined,
        assignedClassIds: role === 'Teacher' ? assignedClassIds : undefined,
      };

      const nowIsoStr = new Date().toISOString();
      await db.transaction('rw', [db.users, db.students, db.auditLogs], async () => {
        await db.users.put(newUser);
        if (role === 'Student' && linkedStudentIds.length > 0) {
          for (const stId of linkedStudentIds) {
            await db.students.update(stId, {
              userId: newId,
              username: normalizedUsername,
              schoolId: schoolCodeToUse,
              updatedAt: nowIsoStr,
            });
          }
        }
        await db.auditLogs.add({
          timestamp: nowIsoStr,
          actorId: session.userId,
          actorName: session.fullName,
          schoolId: schoolCodeToUse,
          action: 'USER_CREATED',
          details: `Created user "${normalizedUsername}" with role ${role}. Synced to D1.`,
        });
      });

      if (role === 'Student' && linkedStudentIds.length > 0) {
        void flushPendingCloudMutations();
      }

      setIsCreateOpen(false);
      setIssuedCreds({
        fullName: newUser.fullName,
        username: newUser.username,
        schoolCode: schoolCodeToUse,
        role: newUser.role,
        pin: tempPin,
        isReset: false,
        offlineSaved: false,
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleResetPin = async (user: UserAccount) => {
    setSyncNotice(null);
    if (isOfflineBlocked || !(await ensureCloudSession())) {
      setSyncNotice({ type: 'error', text: 'Needs internet: PIN resets must run live on the server.' });
      return;
    }

    const newPin = generateSixDigitPin();
    const res = await apiFetch(`/api/users/${encodeURIComponent(user.id)}/reset-pin`, {
      method: 'POST',
      body: { newPin },
    });
    if (!res.ok) {
      setSyncNotice({
        type: 'error',
        text: res.offline ? 'Needs internet: PIN resets cannot be queued offline.' : res.error || 'Could not reset PIN on the server.',
      });
      return;
    }

    const hashedPin = await hashSecret(newPin);
    await db.transaction('rw', [db.users, db.auditLogs], async () => {
      await db.users.update(user.id, {
        pinHash: hashedPin,
        mustChangePin: true,
      });
      await db.auditLogs.add({
        timestamp: new Date().toISOString(),
        actorId: session.userId,
        actorName: session.fullName,
        schoolId: user.schoolId || activeSchoolId,
        action: 'USER_PIN_RESET',
        details: `Issued a new temporary 6-digit PIN for "${user.username}".`,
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

  const handleToggleUserStatus = async (user: UserAccount) => {
    if (user.id === session.userId) return;
    setSyncNotice(null);
    if (isOfflineBlocked || !(await ensureCloudSession())) {
      setSyncNotice({ type: 'error', text: 'Needs internet: Enabling or disabling accounts requires a live connection.' });
      return;
    }
    const nextStatus = user.status === 'Disabled' ? 'Active' : 'Disabled';
    const res = await apiFetch(`/api/users/${encodeURIComponent(user.id)}/status`, {
      method: 'POST',
      body: { status: nextStatus },
    });
    if (!res.ok) {
      setSyncNotice({ type: 'error', text: res.error || 'Could not update user status.' });
      return;
    }
    await db.users.update(user.id, { status: nextStatus });
    setSyncNotice({
      type: 'info',
      text: `${user.fullName} is now ${nextStatus}. Active sessions on other devices have been ${nextStatus === 'Disabled' ? 'revoked' : 'restored'}.`,
    });
  };

  const handleConfirmDeleteUser = async () => {
    if (!userToDelete) return;
    if (userToDelete.id === session.userId) {
      setUserToDelete(null);
      return;
    }

    setSyncNotice(null);
    if (isOfflineBlocked || !(await ensureCloudSession())) {
      setSyncNotice({ type: 'error', text: 'Needs internet: Deleting user accounts must run online.' });
      setUserToDelete(null);
      return;
    }

    const res = await apiFetch(`/api/users/${encodeURIComponent(userToDelete.id)}`, {
      method: 'DELETE',
    });
    if (!res.ok && res.status !== 404) {
      setSyncNotice({ type: 'error', text: res.error || 'Could not delete user on the server.' });
      setUserToDelete(null);
      return;
    }

    await db.transaction('rw', [db.users, db.auditLogs], async () => {
      await db.users.delete(userToDelete.id);
      await db.auditLogs.add({
        timestamp: new Date().toISOString(),
        actorId: session.userId,
        actorName: session.fullName,
        schoolId: userToDelete.schoolId || activeSchoolId,
        action: 'USER_DELETED',
        details: `Deleted user account "${userToDelete.username}" (${userToDelete.role}).`,
      });
    });

    setUserToDelete(null);
  };

  const copyCredentials = async () => {
    if (!issuedCreds) return;
    const msg = `Comfort School Manager Login Details\nName: ${issuedCreds.fullName}\nSchool Code: ${issuedCreds.schoolCode}\nUsername: ${issuedCreds.username}\nTemporary 6-Digit PIN: ${issuedCreds.pin}\n\nNote: On your first sign-in, please replace this PIN with a long password (12+ characters recommended) for extra security.`;
    try {
      await navigator.clipboard.writeText(msg);
      setCopiedCreds(true);
      setTimeout(() => setCopiedCreds(false), 2500);
    } catch {
      // ignore clipboard errors
    }
  };

  const toggleLinkedStudent = (id: number) => {
    setLinkedStudentIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const toggleAssignedClass = (id: number) => {
    setAssignedClassIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSaveTeacherClasses = async () => {
    if (!assigningTeacher) return;
    if (isOfflineBlocked || !(await ensureCloudSession())) {
      setSyncNotice({ type: 'error', text: 'Needs internet: Teacher class assignments must be saved online.' });
      return;
    }
    const res = await apiFetch(`/api/users/${encodeURIComponent(assigningTeacher.id)}/classes`, {
      method: 'PATCH',
      body: { assignedClassIds: editTeacherClassIds },
    });
    if (!res.ok) {
      setSyncNotice({ type: 'error', text: res.error || 'Could not update teacher class assignments.' });
      return;
    }
    await db.users.update(assigningTeacher.id, { assignedClassIds: editTeacherClassIds });
    await db.auditLogs.add({
      timestamp: new Date().toISOString(),
      actorId: session.userId,
      actorName: session.fullName,
      schoolId: assigningTeacher.schoolId || activeSchoolId,
      action: 'TEACHER_CLASSES_ASSIGNED',
      details: `Assigned ${editTeacherClassIds.length} class(es) to "${assigningTeacher.fullName}".`,
    });
    setSyncNotice({ type: 'info', text: `Updated assigned classes for ${assigningTeacher.fullName}.` });
    setAssigningTeacher(null);
  };

  const handleToggleSuperAdmin = async (user: UserAccount) => {
    if (session.role !== 'PlatformOwner' || user.id === session.userId) return;
    if (isOfflineBlocked || !(await ensureCloudSession())) {
      setSyncNotice({ type: 'error', text: 'Needs internet: Role changes require a live connection.' });
      return;
    }
    const promote = user.role !== 'PlatformOwner';
    const nextRole: UserRole = promote ? 'PlatformOwner' : 'TenantAdmin';

    const res = await apiFetch(`/api/users/${encodeURIComponent(user.id)}/platform-owner`, {
      method: 'PATCH',
      body: { isPlatformOwner: promote },
    });
    if (!res.ok) {
      setSyncNotice({ type: 'error', text: res.error || 'Could not update Super Admin status.' });
      return;
    }

    await db.users.update(user.id, { role: nextRole });
    await db.auditLogs.add({
      timestamp: new Date().toISOString(),
      actorId: session.userId,
      actorName: session.fullName,
      schoolId: user.schoolId || activeSchoolId,
      action: promote ? 'PROMOTED_TO_SUPER_ADMIN' : 'REVOKED_SUPER_ADMIN',
      details: `${promote ? 'Upgraded' : 'Revoked'} Super Admin access for "${user.username}".`,
    });
    setSyncNotice({
      type: 'info',
      text: promote
        ? `${user.fullName} upgraded to Super Admin.`
        : `Super Admin access revoked for ${user.fullName}.`,
    });
  };

  return (
    <div className="space-y-6 pb-12">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl sm:text-3xl font-black text-[#111111] dark:text-white tracking-tight">
            User Accounts &amp; Access
          </h2>
          <p className="text-base text-slate-600 dark:text-slate-300 mt-1">
            Online-only account management. Create logins, reset temporary PINs, assign classes, or disable accounts.
          </p>
        </div>
        <button
          type="button"
          disabled={isOfflineBlocked}
          onClick={openCreateModal}
          className="min-h-[48px] px-5 py-3 bg-primary text-white font-extrabold text-base rounded-2xl shadow-sm hover:opacity-95 transition-opacity flex items-center justify-center gap-2 shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <UserPlus className="w-5 h-5" />
          <span>{isOfflineBlocked ? 'Needs internet' : 'Create New User'}</span>
        </button>
      </div>

      {syncNotice && (
        <div
          className={`p-4 rounded-2xl border text-sm sm:text-base font-bold flex items-start justify-between gap-3 ${
            syncNotice.type === 'error'
              ? 'bg-red-50 dark:bg-red-950/40 border-red-300 dark:border-red-800 text-red-800 dark:text-red-200'
              : 'bg-amber-50 dark:bg-amber-500/10 border-amber-200 dark:border-amber-500/30 text-amber-900 dark:text-amber-200'
          }`}
        >
          <span>{syncNotice.text}</span>
          <button
            type="button"
            onClick={() => setSyncNotice(null)}
            className="shrink-0 p-1 rounded-lg hover:bg-black/5 cursor-pointer"
            aria-label="Dismiss notice"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Stats Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-3xl font-black text-primary dark:text-cyan-400">{users.length}</span>
          <span className="block text-sm font-bold text-slate-600 dark:text-slate-400 mt-1">Total Accounts</span>
        </div>
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-3xl font-black text-amber-600 dark:text-amber-400">{awaitingFirstLoginCount}</span>
          <span className="block text-sm font-bold text-slate-600 dark:text-slate-400 mt-1">Temp PIN Active</span>
        </div>
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-3xl font-black text-emerald-600 dark:text-emerald-400">{staffCount}</span>
          <span className="block text-sm font-bold text-slate-600 dark:text-slate-400 mt-1">Staff Accounts</span>
        </div>
        <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-3xl font-black text-[#111111] dark:text-white">{familyCount}</span>
          <span className="block text-sm font-bold text-slate-600 dark:text-slate-400 mt-1">Parents &amp; Students</span>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-5 h-5 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by name, username, or role..."
            className="w-full min-h-[48px] pl-11 pr-4 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-base text-[#111111] dark:text-white focus:outline-none focus:ring-2 focus:ring-primary/40"
          />
        </div>
        <select
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className="min-h-[48px] px-4 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-base font-bold text-[#111111] dark:text-white"
        >
          <option value="All">All Roles</option>
          {ASSIGNABLE_ROLES.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
      </div>

      {/* User Cards List (Fluid Mobile + Clean Desktop Grid) */}
      {filteredUsers.length === 0 ? (
        <div className="p-10 rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-center space-y-2">
          <Users className="w-12 h-12 mx-auto text-slate-400" />
          <h3 className="text-xl font-black text-[#111111] dark:text-white">No users match your search</h3>
          <p className="text-base text-slate-600 dark:text-slate-400">Try clearing filters or create a new user account.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredUsers.map((user) => {
            const isSelf = user.id === session.userId;
            return (
              <div
                key={user.id}
                className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between gap-4"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="text-lg font-black text-[#111111] dark:text-white truncate">
                        {user.fullName}
                        {isSelf && <span className="ml-2 text-xs font-extrabold text-primary dark:text-cyan-400">(You)</span>}
                      </h3>
                      <p className="text-sm font-mono font-bold text-slate-600 dark:text-slate-300 truncate">
                        @{user.username} &bull; {user.schoolId || activeSchoolId}
                      </p>
                    </div>
                    <span className="shrink-0 px-3 py-1 rounded-full text-xs font-extrabold uppercase bg-blue-50 dark:bg-cyan-500/15 text-[#0056b3] dark:text-cyan-300 border border-blue-200 dark:border-cyan-500/30">
                      {user.role}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    {user.status === 'Disabled' && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 font-extrabold text-xs border border-rose-300 dark:border-rose-700">
                        Disabled
                      </span>
                    )}
                    {user.mustChangePin ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300 font-bold text-xs border border-amber-200 dark:border-amber-500/30">
                        <KeyRound className="w-3.5 h-3.5" />
                        Must change PIN on next login
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 font-bold text-xs border border-emerald-200 dark:border-emerald-500/30">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Active password set
                      </span>
                    )}
                    {user.phone && <span className="text-slate-600 dark:text-slate-400 font-medium">{user.phone}</span>}
                  </div>
                </div>

                <div className="flex flex-wrap gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                  <button
                    type="button"
                    disabled={isOfflineBlocked}
                    onClick={() => handleResetPin(user)}
                    className="flex-1 min-h-[44px] px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[#111111] dark:text-white font-bold text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <RefreshCw className="w-4 h-4" />
                    <span>{isOfflineBlocked ? 'Needs internet' : 'Reset PIN'}</span>
                  </button>
                  {user.role === 'Teacher' && (
                    <button
                      type="button"
                      disabled={isOfflineBlocked}
                      onClick={() => {
                        setAssigningTeacher(user);
                        setEditTeacherClassIds(user.assignedClassIds || []);
                      }}
                      className="min-h-[44px] px-3 py-2 rounded-xl border border-primary/30 bg-primary/5 text-primary dark:text-cyan-400 font-bold text-sm flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <BookOpen className="w-4 h-4" />
                      <span>{isOfflineBlocked ? 'Needs internet' : `Classes (${user.assignedClassIds?.length || 0})`}</span>
                    </button>
                  )}
                  {!isSelf && (
                    <button
                      type="button"
                      disabled={isOfflineBlocked}
                      onClick={() => void handleToggleUserStatus(user)}
                      className={`min-h-[44px] px-3 py-2 rounded-xl border font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                        user.status === 'Disabled'
                          ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                          : 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                      }`}
                    >
                      <span>{isOfflineBlocked ? 'Needs internet' : user.status === 'Disabled' ? 'Enable' : 'Disable'}</span>
                    </button>
                  )}
                  {session.role === 'PlatformOwner' && !isSelf && (user.role === 'TenantAdmin' || user.role === 'PlatformOwner') && (
                    <button
                      type="button"
                      disabled={isOfflineBlocked}
                      onClick={() => handleToggleSuperAdmin(user)}
                      className={`min-h-[44px] px-3 py-2 rounded-xl border font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                        user.role === 'PlatformOwner'
                          ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                          : 'border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100'
                      }`}
                    >
                      <ShieldCheck className="w-4 h-4" />
                      <span>{isOfflineBlocked ? 'Needs internet' : user.role === 'PlatformOwner' ? 'Revoke Super Admin' : 'Make Super Admin'}</span>
                    </button>
                  )}
                  {!isSelf && (
                    <button
                      type="button"
                      disabled={isOfflineBlocked}
                      onClick={() => setUserToDelete(user)}
                      className="min-h-[44px] px-4 py-2 rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 hover:bg-red-600 hover:text-white text-red-700 dark:text-red-300 font-bold text-sm flex items-center justify-center gap-2 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <Trash2 className="w-4 h-4" />
                      <span>{isOfflineBlocked ? 'Needs internet' : 'Delete'}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create User Modal */}
      {isCreateOpen && (
        <div
          className="fixed inset-0 bg-black/60 z-[70] flex items-center justify-center p-2 sm:p-4 overflow-hidden backdrop-blur-xs"
          onClick={() => setIsCreateOpen(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-xl max-h-[calc(100dvh-1.5rem)] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-xl font-black text-[#111111] dark:text-white">Create User Account</h3>
                <p className="text-sm text-slate-600 dark:text-slate-400">Assign a username &amp; temporary 6-digit PIN</p>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateOpen(false)}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 cursor-pointer"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form id="create-user-form" onSubmit={handleCreateUser} className="flex-1 min-h-0 p-4 sm:p-6 overflow-y-auto space-y-5">
              {formError && (
                <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-300 dark:border-red-700 text-red-800 dark:text-red-200 text-sm font-bold">
                  {formError}
                </div>
              )}

              <div>
                <label className="block text-sm font-extrabold text-[#111111] dark:text-slate-100 mb-1.5">Full Name</label>
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="input-field min-h-[48px] text-base"
                  placeholder="e.g. Mrs. Tendai Moyo"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-extrabold text-[#111111] dark:text-slate-100 mb-1.5">Username</label>
                  <input
                    type="text"
                    required
                    value={username}
                    onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/\s+/g, ''))}
                    className="input-field min-h-[48px] text-base font-mono"
                    placeholder="e.g. tmoyo"
                  />
                </div>
                <div>
                  <label className="block text-sm font-extrabold text-[#111111] dark:text-slate-100 mb-1.5">Role</label>
                  <select
                    value={role}
                    onChange={(e) => setRole(e.target.value as UserRole)}
                    className="input-field min-h-[48px] text-base font-bold"
                  >
                    {ASSIGNABLE_ROLES.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {session.role === 'PlatformOwner' && schools.length > 0 && (
                <div>
                  <label className="block text-sm font-extrabold text-[#111111] dark:text-slate-100 mb-1.5">Assign to School</label>
                  <select
                    value={targetSchoolId}
                    onChange={(e) => setTargetSchoolId(e.target.value)}
                    className="input-field min-h-[48px] text-base font-bold"
                  >
                    {schools.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.id})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="block text-sm font-extrabold text-[#111111] dark:text-slate-100 mb-1.5">
                  Temporary 6-Digit PIN
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={tempPin}
                    onChange={(e) => setTempPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    className="input-field min-h-[48px] text-xl font-mono font-black tracking-[0.25em] text-center"
                    placeholder="123456"
                  />
                  <button
                    type="button"
                    onClick={() => setTempPin(generateSixDigitPin())}
                    className="min-h-[48px] px-4 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 font-bold text-sm text-[#111111] dark:text-white flex items-center gap-1.5 shrink-0 cursor-pointer"
                  >
                    <RefreshCw className="w-4 h-4" />
                    <span>Generate</span>
                  </button>
                </div>
                <p className="mt-2 text-sm text-blue-800 dark:text-cyan-300 bg-blue-50 dark:bg-cyan-500/10 border border-blue-200 dark:border-cyan-500/25 rounded-xl p-3 font-medium">
                  The user will be required to change this 6-digit PIN on their first login and will be advised to switch to a long password (12+ characters) for extra security.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-extrabold text-[#111111] dark:text-slate-100 mb-1.5">Phone (optional)</label>
                  <input
                    type="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="input-field min-h-[48px] text-base"
                    placeholder="+263..."
                  />
                </div>
                <div>
                  <label className="block text-sm font-extrabold text-[#111111] dark:text-slate-100 mb-1.5">Email (optional)</label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="input-field min-h-[48px] text-base"
                    placeholder="user@school.ac.zw"
                  />
                </div>
              </div>

              {role === 'Teacher' && schoolClasses.length > 0 && (
                <div>
                  <label className="block text-sm font-extrabold text-[#111111] dark:text-slate-100 mb-2">
                    Assign Classes (Write Access)
                  </label>
                  <div className="max-h-40 overflow-y-auto border border-slate-200 dark:border-slate-700 rounded-xl p-2 space-y-1 bg-slate-50 dark:bg-slate-950/40">
                    {schoolClasses.map((cls) => (
                      <label
                        key={cls.id}
                        className="flex items-center gap-3 p-2.5 rounded-lg hover:bg-white dark:hover:bg-slate-800 cursor-pointer text-sm"
                      >
                        <input
                          type="checkbox"
                          checked={cls.id ? assignedClassIds.includes(cls.id) : false}
                          onChange={() => cls.id && toggleAssignedClass(cls.id)}
                          className="w-5 h-5 rounded text-primary focus:ring-primary"
                        />
                        <span className="font-bold text-[#111111] dark:text-white">{cls.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {(role === 'Parent' || role === 'Student') && students.length > 0 && (
                <div>
                  <label className="block text-sm font-extrabold text-[#111111] dark:text-slate-100 mb-2">
                    Link to Student Record(s)
                  </label>
                  <div className="max-h-40 overflow-y-auto border border-slate-200 dark:border-slate-700 rounded-xl p-2 space-y-1 bg-slate-50 dark:bg-slate-950/40">
                    {students.map((st) => (
                      <label
                        key={st.id}
                        className="flex items-center gap-3 p-2.5 rounded-lg hover:bg-white dark:hover:bg-slate-800 cursor-pointer text-base"
                      >
                        <input
                          type="checkbox"
                          checked={st.id ? linkedStudentIds.includes(st.id) : false}
                          onChange={() => st.id && toggleLinkedStudent(st.id)}
                          className="w-5 h-5 rounded text-primary focus:ring-primary"
                        />
                        <span className="font-bold text-[#111111] dark:text-white">{st.fullName}</span>
                        <span className="text-xs font-mono text-slate-500 ml-auto">{st.nationalId}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </form>

            <div className="shrink-0 p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex flex-col sm:flex-row justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsCreateOpen(false)}
                className="min-h-[48px] px-5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-[#111111] dark:text-white font-bold text-base cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="create-user-form"
                disabled={isSaving}
                className="min-h-[48px] px-6 rounded-xl bg-primary text-white font-extrabold text-base hover:opacity-95 transition-opacity cursor-pointer disabled:opacity-60"
              >
                {isSaving ? 'Saving...' : 'Create User & Issue PIN'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Issued Login Credentials Card */}
      {issuedCreds && (
        <div
          className="fixed inset-0 bg-black/60 z-[80] flex items-center justify-center p-3 overflow-hidden backdrop-blur-xs"
          onClick={() => setIssuedCreds(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-2xl bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 flex items-center justify-center">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="text-xl font-black text-[#111111] dark:text-white">
                    {issuedCreds.isReset ? 'New Temporary PIN Issued' : 'User Account Ready'}
                  </h3>
                  <p className="text-sm text-slate-600 dark:text-slate-400">Share these details securely with the user.</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIssuedCreds(null)}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2 text-base">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 font-semibold">Name</span>
                <span className="font-black text-[#111111] dark:text-white text-right">{issuedCreds.fullName}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 font-semibold">School Code</span>
                <span className="font-mono font-bold text-[#111111] dark:text-white">{issuedCreds.schoolCode}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 font-semibold">Username</span>
                <span className="font-mono font-bold text-[#111111] dark:text-white">{issuedCreds.username}</span>
              </div>
              <div className="flex justify-between items-center gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <span className="text-slate-500 font-semibold">Temporary PIN</span>
                <span className="font-mono text-2xl font-black tracking-[0.2em] text-primary dark:text-cyan-400">
                  {issuedCreds.pin}
                </span>
              </div>
            </div>

            <p className="text-sm text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 rounded-xl p-3 font-semibold">
              First-login security: this user will be required to change their PIN and advised to set a long password (12+ characters).
            </p>
            {issuedCreds.offlineSaved && (
              <p className="text-xs font-bold text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-xl px-3 py-2">
                Saved offline on this device — will sync to Cloudflare D1 automatically upon connection.
              </p>
            )}

            <div className="flex flex-col sm:flex-row gap-2">
              <button
                type="button"
                onClick={copyCredentials}
                className="flex-1 min-h-[48px] px-4 rounded-xl bg-primary text-white font-bold text-base flex items-center justify-center gap-2 cursor-pointer"
              >
                <Copy className="w-4 h-4" />
                <span>{copiedCreds ? 'Copied!' : 'Copy Login Details'}</span>
              </button>
              <button
                type="button"
                onClick={() => setIssuedCreds(null)}
                className="min-h-[48px] px-5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-[#111111] dark:text-white font-bold text-base cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Red Delete Confirmation Modal */}
      {userToDelete && (
        <div
          className="fixed inset-0 bg-black/70 z-[80] flex items-center justify-center p-3 overflow-hidden backdrop-blur-xs"
          onClick={() => setUserToDelete(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border-2 border-red-500 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="w-12 h-12 rounded-2xl bg-red-100 dark:bg-red-950/60 text-red-600 dark:text-red-400 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-xl font-black text-red-700 dark:text-red-400">Delete User Account?</h3>
                <p className="text-base text-slate-700 dark:text-slate-200 mt-1">
                  You are about to permanently remove <strong>{userToDelete.fullName}</strong> (<code>@{userToDelete.username}</code>). They will immediately lose access to the system.
                </p>
              </div>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <button
                type="button"
                onClick={handleConfirmDeleteUser}
                className="flex-1 min-h-[48px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white font-extrabold text-base cursor-pointer"
              >
                Yes, Delete User
              </button>
              <button
                type="button"
                onClick={() => setUserToDelete(null)}
                className="min-h-[48px] px-5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-[#111111] dark:text-white font-bold text-base cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Assign Teacher Classes Modal */}
      {assigningTeacher && (
        <div
          className="fixed inset-0 bg-black/60 z-[80] flex items-center justify-center p-3 overflow-hidden backdrop-blur-xs"
          onClick={() => setAssigningTeacher(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-black text-[#111111] dark:text-white">
                Assign Classes — {assigningTeacher.fullName}
              </h3>
              <button onClick={() => setAssigningTeacher(null)} className="text-slate-400 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-xs text-slate-500">
              Teachers have write access (grading, assignments, marks) only to the classes checked below. All other classes are read-only.
            </p>
            {schoolClasses.length === 0 ? (
              <p className="text-sm text-slate-500 italic">No classes created yet.</p>
            ) : (
              <div className="max-h-56 overflow-y-auto space-y-1.5 border border-slate-200 dark:border-slate-700 rounded-xl p-2">
                {schoolClasses.map((cls) => (
                  <label key={cls.id} className="flex items-center gap-3 p-2 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer text-sm">
                    <input
                      type="checkbox"
                      checked={cls.id ? editTeacherClassIds.includes(cls.id) : false}
                      onChange={() =>
                        cls.id &&
                        setEditTeacherClassIds((prev) =>
                          prev.includes(cls.id!) ? prev.filter((x) => x !== cls.id) : [...prev, cls.id!]
                        )
                      }
                      className="w-5 h-5 rounded text-primary"
                    />
                    <span className="font-bold text-[#111111] dark:text-white">{cls.name}</span>
                  </label>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAssigningTeacher(null)}
                className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveTeacherClasses}
                className="px-4 py-2 rounded-xl bg-primary text-white text-sm font-bold cursor-pointer"
              >
                Save Assignments
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
