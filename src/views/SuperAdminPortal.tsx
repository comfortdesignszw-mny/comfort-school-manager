import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, wipeOtherSchoolsLocalData } from '../db';
import type { School, SchoolStatus, UserAccount } from '../types';
import {
  ShieldCheck,
  CheckCircle,
  XCircle,
  Building2,
  X,
  Users,
  GraduationCap,
  Banknote,
  ArrowUpCircle,
  ArrowDownCircle,
  AlertTriangle,
  Trash2,
} from 'lucide-react';
import { apiFetch, canCallCloudApi, ensureCloudSession } from '../services/apiClient';
import { subscribeCloudDataUpdated } from '../services/cloudSyncService';
import { cacheSchoolFromServer, cacheUserFromServer, getSyncStatus, subscribeSyncStatus, type SyncStatusState } from '../services/syncService';
import { countUnifiedStudents } from '../utils/studentStats';

interface PlatformStatsPayload {
  totals: {
    schools: number;
    pendingSchools: number;
    approvedSchools: number;
    students: number;
    classes: number;
    staff: number;
    users: number;
    feesCollected: number;
  };
  bySchool: Record<
    string,
    {
      students: number;
      classes: number;
      staff: number;
      users: number;
      feesCollected: number;
    }
  >;
}

export default function SuperAdminPortal() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || '';
  const isPlatformOwner = session?.role === 'PlatformOwner';

  const schools = useLiveQuery(() => db.schools.toArray()) || [];
  const allUsers = useLiveQuery(() => db.users.toArray()) || [];
  const allStudents = useLiveQuery(() => db.students.toArray()) || [];
  const allClasses = useLiveQuery(() => db.classes.toArray()) || [];
  const allStaff = useLiveQuery(() => db.staff.toArray()) || [];
  const allFees = useLiveQuery(() => db.fees.toArray()) || [];

  const [platformStats, setPlatformStats] = useState<PlatformStatsPayload | null>(null);
  const [filter, setFilter] = useState<'All' | 'Pending' | 'Approved' | 'Suspended'>('All');
  const [notice, setNotice] = useState<{ type: 'info' | 'error' | 'success'; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showCleanModal, setShowCleanModal] = useState(false);
  const [cleanConfirmText, setCleanConfirmText] = useState('');
  const [cleanBusy, setCleanBusy] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatusState>(() => getSyncStatus());

  useEffect(() => subscribeSyncStatus(setSyncStatus), []);
  const isOfflineBlocked = syncStatus.state === 'offline' || !!syncStatus.noBackend || !canCallCloudApi();

  useEffect(() => {
    if (!isPlatformOwner) return;
    let cancelled = false;
    let fetching = false;

    const refreshPlatformFromD1 = async () => {
      if (fetching || cancelled) return;
      if (!(await ensureCloudSession())) return;
      fetching = true;
      try {
        const [schoolsRes, usersRes, statsRes] = await Promise.all([
          apiFetch<{ schools: School[] }>('/api/schools', { timeoutMs: 8000 }),
          apiFetch<{
            users: Array<{
              id: string;
              schoolId?: string;
              username: string;
              fullName: string;
              role: UserAccount['role'];
              mustChangePin?: boolean;
              email?: string;
              phone?: string;
            }>;
          }>('/api/users', { timeoutMs: 8000 }),
          apiFetch<PlatformStatsPayload>('/api/platform/stats', { timeoutMs: 8000 }),
        ]);

        if (cancelled) return;
        if (schoolsRes.ok && schoolsRes.data?.schools) {
          for (const s of schoolsRes.data.schools) {
            await cacheSchoolFromServer(s);
          }
        }
        if (usersRes.ok && usersRes.data?.users) {
          for (const u of usersRes.data.users) {
            await cacheUserFromServer(u);
          }
        }
        if (statsRes.ok && statsRes.data?.totals) {
          setPlatformStats(statsRes.data);
        }
      } finally {
        fetching = false;
      }
    };

    void refreshPlatformFromD1();
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refreshPlatformFromD1();
      }
    }, 20000);
    const unsubCloud = subscribeCloudDataUpdated(() => {
      void refreshPlatformFromD1();
    });

    return () => {
      cancelled = true;
      clearInterval(timer);
      unsubCloud();
    };
  }, [isPlatformOwner]);

  if (!isPlatformOwner) {
    return (
      <div className="p-8 text-center bg-white dark:bg-slate-900 rounded-2xl border border-rose-200 dark:border-rose-900/40 max-w-lg mx-auto mt-10 space-y-2">
        <ShieldCheck className="w-12 h-12 mx-auto text-rose-500" />
        <h2 className="text-xl font-black text-[#111111] dark:text-white">Super Admin Access Required</h2>
        <p className="text-sm text-slate-500">
          Multi-school platform management is strictly restricted to authenticated Super Admin (PlatformOwner) accounts.
        </p>
      </div>
    );
  }

  const filteredSchools = schools.filter((s) => {
    if (filter === 'All') return true;
    return s.status === filter;
  });

  const updateSchoolStatus = async (id: string, status: SchoolStatus) => {
    setNotice(null);
    if (isOfflineBlocked || !(await ensureCloudSession())) {
      setNotice({ type: 'error', text: 'Needs internet: School approval or suspension must run online directly.' });
      return;
    }
    setBusyId(id);
    try {
      const res = await apiFetch(`/api/schools/${encodeURIComponent(id)}/status`, {
        method: 'PATCH',
        body: { status },
      });
      if (!res.ok) {
        setNotice({
          type: 'error',
          text: res.offline
            ? 'Needs internet: School approval cannot be queued offline.'
            : res.error || 'Could not update school status on server.',
        });
        return;
      }

      await db.schools.update(id, { status });
      setNotice({ type: 'success', text: `Updated school status to ${status}.` });
    } finally {
      setBusyId(null);
    }
  };

  const toggleSuperAdmin = async (user: UserAccount, promote: boolean) => {
    if (user.id === session?.userId && !promote) {
      setNotice({ type: 'error', text: 'You cannot revoke your own Super Admin access.' });
      return;
    }
    if (isOfflineBlocked || !(await ensureCloudSession())) {
      setNotice({ type: 'error', text: 'Needs internet: Super Admin privilege updates require a live connection.' });
      return;
    }
    setNotice(null);
    setBusyId(user.id);
    try {
      const res = await apiFetch(`/api/users/${encodeURIComponent(user.id)}/platform-owner`, {
        method: 'PATCH',
        body: { isPlatformOwner: promote },
      });
      if (!res.ok) {
        setNotice({ type: 'error', text: res.error || 'Could not update Super Admin privilege.' });
        return;
      }
      await db.users.update(user.id, { role: promote ? 'PlatformOwner' : 'TenantAdmin' });
      await db.auditLogs.add({
        timestamp: new Date().toISOString(),
        actorId: session?.userId || 'system',
        actorName: session?.fullName || 'Super Admin',
        schoolId: user.schoolId || activeSchoolId,
        action: promote ? 'SUPER_ADMIN_PROMOTED' : 'SUPER_ADMIN_REVOKED',
        details: `${promote ? 'Upgraded' : 'Revoked'} Super Admin role for "${user.username}".`,
      });
      setNotice({
        type: 'success',
        text: promote
          ? `${user.fullName} (@${user.username}) has been upgraded to Super Admin.`
          : `${user.fullName} (@${user.username}) has been changed back to School Admin.`,
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleCleanReset = async () => {
    if (!activeSchoolId) {
      setNotice({ type: 'error', text: 'No active school detected to retain.' });
      return;
    }
    if (cleanConfirmText.trim().toUpperCase() !== 'CLEAN') return;
    setCleanBusy(true);
    try {
      await wipeOtherSchoolsLocalData(activeSchoolId, session?.userId);
      setShowCleanModal(false);
      setCleanConfirmText('');
      setNotice({
        type: 'success',
        text: `Removed all previous/demo schools & accounts from this device. Only "${activeSchoolId}" remains.`,
      });
    } finally {
      setCleanBusy(false);
    }
  };

  const eligibleAdmins = allUsers.filter(
    (u) => u.role === 'TenantAdmin' || u.role === 'PlatformOwner' || u.role === 'HeadTeacher'
  );

  const localTotalFees = allFees
    .filter((f) => (f.status === 'Paid' || f.status === 'Partial') && f.reversalStatus !== 'Reversed')
    .reduce((sum, f) => sum + (f.amount || 0), 0);

  const displayTotals = {
    schools: platformStats?.totals.schools ?? schools.length,
    pendingSchools: platformStats?.totals.pendingSchools ?? schools.filter((s) => s.status === 'Pending').length,
    students: platformStats?.totals.students ?? countUnifiedStudents(allStudents, allUsers),
    classes: platformStats?.totals.classes ?? allClasses.length,
    staff: platformStats?.totals.staff ?? allStaff.length,
    users: platformStats?.totals.users ?? allUsers.length,
    feesCollected: platformStats?.totals.feesCollected ?? localTotalFees,
  };

  return (
    <div className="space-y-6 pb-12">
      {/* Header */}
      <div className="bg-gradient-to-r from-slate-900 to-indigo-950 text-white p-6 rounded-2xl shadow-xl flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
        <div>
          <span className="bg-cyan-500/20 text-cyan-300 text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider inline-flex items-center gap-1.5 mb-2">
            <ShieldCheck className="w-4 h-4" /> Platform Super Admin ({session?.fullName || session?.username})
          </span>
          <h1 className="text-2xl font-black">Multi-School Tenant Management</h1>
          <p className="text-sm text-slate-300 mt-1">
            Live metrics from real registered schools. Approve new tenants and control who holds Super Admin privileges.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 bg-white/10 p-1 rounded-xl">
          {(['All', 'Pending', 'Approved', 'Suspended'] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => setFilter(tab)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                filter === tab ? 'bg-cyan-500 text-white shadow' : 'text-slate-300 hover:bg-white/10'
              }`}
            >
              {tab} ({schools.filter((s) => tab === 'All' || s.status === tab).length})
            </button>
          ))}
        </div>
      </div>

      {/* Platform-wide real stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-xs">
          <div className="flex items-center gap-2 text-primary mb-1">
            <Building2 className="w-5 h-5" />
            <span className="text-xs font-bold uppercase text-slate-500">Registered Schools</span>
          </div>
          <span className="text-3xl font-black text-[#111111] dark:text-white">{displayTotals.schools}</span>
          <span className="block text-xs text-amber-600 dark:text-amber-400 font-bold mt-1">
            {displayTotals.pendingSchools} awaiting approval
          </span>
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-xs">
          <div className="flex items-center gap-2 text-emerald-600 mb-1">
            <GraduationCap className="w-5 h-5" />
            <span className="text-xs font-bold uppercase text-slate-500">Total Students</span>
          </div>
          <span className="text-3xl font-black text-[#111111] dark:text-white">{displayTotals.students}</span>
          <span className="block text-xs text-slate-500 font-medium mt-1">Across {displayTotals.classes} classes</span>
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-xs">
          <div className="flex items-center gap-2 text-indigo-600 mb-1">
            <Users className="w-5 h-5" />
            <span className="text-xs font-bold uppercase text-slate-500">Total Accounts</span>
          </div>
          <span className="text-3xl font-black text-[#111111] dark:text-white">{displayTotals.users}</span>
          <span className="block text-xs text-slate-500 font-medium mt-1">{displayTotals.staff} staff records</span>
        </div>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-xs">
          <div className="flex items-center gap-2 text-teal-600 mb-1">
            <Banknote className="w-5 h-5" />
            <span className="text-xs font-bold uppercase text-slate-500">Fees Collected</span>
          </div>
          <span className="text-3xl font-black text-[#111111] dark:text-white">
            ${displayTotals.feesCollected.toLocaleString(undefined, { minimumFractionDigits: 2 })}
          </span>
          <span className="block text-xs text-slate-500 font-medium mt-1">Live D1 ledger total</span>
        </div>
      </div>

      {notice && (
        <div
          className={`p-4 rounded-2xl border text-sm font-bold flex items-start justify-between gap-3 ${
            notice.type === 'error'
              ? 'bg-red-50 dark:bg-red-950/40 border-red-300 dark:border-red-800 text-red-800 dark:text-red-200'
              : notice.type === 'success'
                ? 'bg-emerald-50 dark:bg-emerald-500/15 border-emerald-300 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-200'
                : 'bg-amber-50 dark:bg-amber-500/10 border-amber-200 dark:border-amber-500/30 text-amber-900 dark:text-amber-200'
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="shrink-0 p-1 rounded-lg hover:bg-black/5 cursor-pointer"
            aria-label="Dismiss notice"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Real Schools Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {filteredSchools.length === 0 ? (
          <div className="col-span-full p-10 text-center bg-white dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-700 rounded-2xl">
            <Building2 className="w-12 h-12 mx-auto text-slate-300 mb-2" />
            <p className="text-base font-bold text-slate-600 dark:text-slate-300">No schools match this filter.</p>
          </div>
        ) : (
          filteredSchools.map((school) => {
            const d1Stats = platformStats?.bySchool?.[school.id];
            const schoolStudentsCount = d1Stats?.students ?? allStudents.filter((st) => (st.schoolId || '') === school.id).length;
            const schoolClassesCount = d1Stats?.classes ?? allClasses.filter((cl) => (cl.schoolId || '') === school.id).length;
            const schoolUsers = allUsers.filter((u) => (u.schoolId || '') === school.id);
            const schoolUsersCount = d1Stats?.users ?? schoolUsers.length;
            const schoolFeesPaid =
              d1Stats?.feesCollected ??
              allFees
                .filter((f) => (f.schoolId || '') === school.id && (f.status === 'Paid' || f.status === 'Partial') && f.reversalStatus !== 'Reversed')
                .reduce((sum, f) => sum + (f.amount || 0), 0);
            const primaryAdmin = schoolUsers.find((u) => u.role === 'PlatformOwner' || u.role === 'TenantAdmin');

            return (
              <div
                key={school.id}
                className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm flex flex-col justify-between"
              >
                <div>
                  <div className="flex justify-between items-start mb-3">
                    <div className="w-12 h-12 bg-primary/10 rounded-xl flex items-center justify-center font-bold text-primary overflow-hidden border border-slate-200 dark:border-slate-700">
                      {school.logo ? (
                        <img src={school.logo} alt={school.name} className="w-full h-full object-contain bg-white" />
                      ) : (
                        <Building2 className="w-6 h-6" />
                      )}
                    </div>
                    <span
                      className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                        school.status === 'Approved'
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                          : school.status === 'Pending'
                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                            : 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                      }`}
                    >
                      {school.status}
                    </span>
                  </div>

                  <h3 className="text-lg font-black text-gray-900 dark:text-white">{school.name}</h3>
                  <p className="text-xs font-mono text-slate-500">{school.id}</p>
                  {school.motto && <p className="text-xs text-gray-500 italic mt-0.5">"{school.motto}"</p>}

                  {/* Real Per-School Stats */}
                  <div className="grid grid-cols-3 gap-2 mt-4">
                    <div className="p-2 rounded-xl bg-slate-50 dark:bg-slate-800 text-center">
                      <span className="text-base font-black text-primary block">{schoolStudentsCount}</span>
                      <span className="text-[10px] font-bold uppercase text-slate-500">Students</span>
                    </div>
                    <div className="p-2 rounded-xl bg-slate-50 dark:bg-slate-800 text-center">
                      <span className="text-base font-black text-emerald-600 block">{schoolClassesCount}</span>
                      <span className="text-[10px] font-bold uppercase text-slate-500">Classes</span>
                    </div>
                    <div className="p-2 rounded-xl bg-slate-50 dark:bg-slate-800 text-center">
                      <span className="text-base font-black text-indigo-600 block">{schoolUsersCount}</span>
                      <span className="text-[10px] font-bold uppercase text-slate-500">Users</span>
                    </div>
                  </div>

                  <div className="mt-4 pt-3 border-t border-gray-100 dark:border-slate-800 space-y-1 text-xs text-gray-600 dark:text-gray-400">
                    {school.address && <p>📍 {school.address}</p>}
                    <p>📞 {school.phone || '—'} | ✉️ {school.email || '—'}</p>
                    <p>
                      🏫 Level: <strong className="text-gray-800 dark:text-gray-200">{school.level}</strong> ({school.ownership})
                    </p>
                    <p>
                      💰 Fees Collected: <strong className="text-emerald-700 dark:text-emerald-400">{school.currency} {schoolFeesPaid.toFixed(2)}</strong>
                    </p>
                    {primaryAdmin && (
                      <p>
                        👤 Admin: <strong className="text-gray-800 dark:text-gray-200">{primaryAdmin.fullName}</strong> (@{primaryAdmin.username})
                      </p>
                    )}
                  </div>
                </div>

                <div className="mt-5 pt-4 border-t border-gray-100 dark:border-slate-800 flex flex-wrap justify-end gap-2">
                  {school.status === 'Pending' && (
                    <button
                      disabled={busyId === school.id || isOfflineBlocked}
                      onClick={() => void updateSchoolStatus(school.id, 'Approved')}
                      className="px-4 py-2 bg-emerald-600 text-white rounded-xl text-xs font-bold hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5 cursor-pointer"
                    >
                      <CheckCircle className="w-4 h-4" /> {isOfflineBlocked ? 'Needs internet' : 'Approve Tenant'}
                    </button>
                  )}
                  {school.status === 'Approved' && (
                    <button
                      disabled={busyId === school.id || isOfflineBlocked}
                      onClick={() => void updateSchoolStatus(school.id, 'Suspended')}
                      className="px-4 py-2 bg-rose-600 text-white rounded-xl text-xs font-bold hover:bg-rose-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5 cursor-pointer"
                    >
                      <XCircle className="w-4 h-4" /> {isOfflineBlocked ? 'Needs internet' : 'Suspend'}
                    </button>
                  )}
                  {school.status === 'Suspended' && (
                    <button
                      disabled={busyId === school.id || isOfflineBlocked}
                      onClick={() => void updateSchoolStatus(school.id, 'Approved')}
                      className="px-4 py-2 bg-primary text-white rounded-xl text-xs font-bold hover:bg-primary/95 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    >
                      {isOfflineBlocked ? 'Needs internet' : 'Reactivate'}
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Super Admin Role Upgrades */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-4 shadow-xs">
        <div>
          <h2 className="text-xl font-black text-[#111111] dark:text-white flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-primary" /> Super Admin Privileges
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            School Admins cannot see the Platform Super Admin section unless upgraded by an existing Super Admin.
          </p>
        </div>

        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {eligibleAdmins.map((u) => {
            const isOwner = u.role === 'PlatformOwner';
            const isSelf = u.id === session?.userId;
            return (
              <div key={u.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <p className="font-bold text-[#111111] dark:text-white">
                    {u.fullName}{' '}
                    <span className="font-mono text-xs text-slate-500">@{u.username}</span>
                    {isSelf && <span className="ml-2 text-xs text-primary font-extrabold">(You)</span>}
                  </p>
                  <p className="text-xs text-slate-500">
                    School: <span className="font-mono">{u.schoolId || 'Global'}</span> &bull; Role:{' '}
                    <strong className={isOwner ? 'text-cyan-600 dark:text-cyan-400' : 'text-slate-700 dark:text-slate-300'}>
                      {isOwner ? 'Super Admin (PlatformOwner)' : u.role}
                    </strong>
                  </p>
                </div>
                {!isSelf && (
                  <button
                    type="button"
                    disabled={busyId === u.id || isOfflineBlocked}
                    onClick={() => void toggleSuperAdmin(u, !isOwner)}
                    className={`min-h-[40px] px-4 rounded-xl text-xs font-extrabold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      isOwner
                        ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border border-rose-300 dark:border-rose-800 hover:bg-rose-600 hover:text-white'
                        : 'bg-primary text-white hover:opacity-95'
                    }`}
                  >
                    {isOwner ? (
                      <>
                        <ArrowDownCircle className="w-4 h-4" /> {isOfflineBlocked ? 'Needs internet' : 'Revoke Super Admin'}
                      </>
                    ) : (
                      <>
                        <ArrowUpCircle className="w-4 h-4" /> {isOfflineBlocked ? 'Needs internet' : 'Upgrade to Super Admin'}
                      </>
                    )}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Clean Fresh Database Reset (Keep Only Current Tenant School) */}
      <section className="rounded-2xl border-2 border-red-300 dark:border-red-800/70 bg-red-50/60 dark:bg-red-950/20 p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <AlertTriangle className="w-6 h-6 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
          <div>
            <h3 className="text-lg font-black text-red-800 dark:text-red-300">Keep Only Current School (Fresh Local DB)</h3>
            <p className="text-sm text-red-900/80 dark:text-red-200/80 mt-0.5">
              Permanently wipes all previous/demo schools and accounts from this device&apos;s IndexedDB and keeps only{' '}
              <strong className="font-mono">{activeSchoolId}</strong> and your logged-in account.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setShowCleanModal(true)}
          className="min-h-[46px] px-5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-extrabold text-sm flex items-center justify-center gap-2 shrink-0 cursor-pointer"
        >
          <Trash2 className="w-4 h-4" /> Reset Old Schools
        </button>
      </section>

      {showCleanModal && (
        <div className="fixed inset-0 bg-black/70 z-[80] flex items-center justify-center p-4" onClick={() => !cleanBusy && setShowCleanModal(false)}>
          <div className="bg-white dark:bg-slate-900 border-2 border-red-600 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-xl font-black text-red-700 dark:text-red-400">Confirm Fresh Database Cleanup</h3>
            <p className="text-sm text-slate-700 dark:text-slate-200">
              This will permanently remove all other schools and demo accounts from IndexedDB on this device. Only{' '}
              <strong className="font-mono">{activeSchoolId}</strong> and your login will remain.
            </p>
            <div className="p-3 bg-red-50 dark:bg-red-950/50 border border-red-300 dark:border-red-800 rounded-xl space-y-2">
              <label className="text-xs font-black text-red-800 dark:text-red-200 block">
                Type <span className="font-mono underline">CLEAN</span> to confirm:
              </label>
              <input
                type="text"
                value={cleanConfirmText}
                onChange={(e) => setCleanConfirmText(e.target.value)}
                placeholder="CLEAN"
                className="w-full min-h-[44px] px-3 rounded-lg border-2 border-red-400 bg-white dark:bg-slate-950 font-mono font-black tracking-widest"
              />
            </div>
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                disabled={cleanBusy}
                onClick={() => setShowCleanModal(false)}
                className="min-h-[44px] px-4 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-sm cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={cleanBusy || cleanConfirmText.trim().toUpperCase() !== 'CLEAN'}
                onClick={() => void handleCleanReset()}
                className="min-h-[44px] px-5 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-extrabold text-sm cursor-pointer"
              >
                {cleanBusy ? 'Cleaning...' : 'Yes, Keep Only Current School'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
