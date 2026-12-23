import React, { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  ArrowLeft,
  Building2,
  CheckCircle2,
  Cloud,
  CloudOff,
  Copy,
  Eye,
  EyeOff,
  GraduationCap,
  KeyRound,
  Link2,
  LogIn,
  Moon,
  ShieldCheck,
  Sun,
  AlertCircle,
} from 'lucide-react';
import { db, setCurrentSession } from '../db';
import type { School, SchoolLevel, SchoolOwnership, UserAccount, UserSession } from '../types';
import LegalModal, { type LegalDocType } from '../components/LegalModal';
import {
  apiFetch,
  getApiHealthStatus,
  getCloudApiBaseUrl,
  getOnlineToken,
  setCloudApiBaseUrl,
  setOnlineToken,
} from '../services/apiClient';
import {
  cacheSchoolFromServer,
  cacheUserFromServer,
  enqueueSyncAction,
  syncPendingQueue,
} from '../services/syncService';
import { hashSecret, isHashedSecret, verifySecret } from '../utils/authCrypto';

interface AuthPageProps {
  initialMode?: 'signin' | 'register';
  onBackToLanding: () => void;
  onAuthSuccess: (session: UserSession) => void;
  isDark: boolean;
  toggleTheme: () => void;
}

const WEAK_PINS = new Set(['000000', '111111', '222222', '333333', '444444', '555555', '666666', '777777', '888888', '999999', '123456', '654321']);

function generateRecoveryCodes(): string[] {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 6 }, () => {
    let code = '';
    for (let i = 0; i < 8; i++) {
      if (i === 4) code += '-';
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  });
}

function slugifySchoolId(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return base || `school-${Date.now()}`;
}

const INITIAL_OWNER_USERNAME = 'owneradmin';

function normalizeUsername(raw?: string): string {
  return (raw || '').trim().toLowerCase().replace(/\s+/g, '').replace(/^@+/, '');
}

function isOwnerAdminUsername(username?: string): boolean {
  return normalizeUsername(username) === INITIAL_OWNER_USERNAME;
}

const DEMO_ACCOUNTS = [
  { label: 'Tenant Admin', schoolId: 'comfort-academy', username: 'admin', pin: '123456' },
  { label: 'Platform Owner', schoolId: 'comfort-academy', username: 'chris', pin: 'admin999' },
  { label: 'Bursar', schoolId: 'comfort-academy', username: 'bursar', pin: '123456' },
  { label: 'Teacher', schoolId: 'comfort-academy', username: 'teacher', pin: '123456' },
  { label: 'Parent', schoolId: 'comfort-academy', username: 'parent', pin: '123456' },
  { label: 'Student', schoolId: 'comfort-academy', username: 'student', pin: '123456' },
];

export default function AuthPage({
  initialMode = 'signin',
  onBackToLanding,
  onAuthSuccess,
  isDark,
  toggleTheme,
}: AuthPageProps) {
  const [mode, setMode] = useState<'signin' | 'register'>(initialMode);
  const schools = useLiveQuery(() => db.schools.toArray()) || [];
  const [connectionState, setConnectionState] = useState<'checking' | 'online' | 'no-backend' | 'offline'>('checking');
  const [showWorkerLinkInput, setShowWorkerLinkInput] = useState(false);
  const [workerUrlInput, setWorkerUrlInput] = useState(() => getCloudApiBaseUrl());

  const probeConnection = () => {
    return getApiHealthStatus().then((health) => {
      if (health.ok) {
        setConnectionState('online');
        void syncPendingQueue();
      } else if (health.noBackend) {
        setConnectionState('no-backend');
      } else if (health.offline) {
        setConnectionState('offline');
      } else {
        setConnectionState('online');
      }
    });
  };

  useEffect(() => {
    let active = true;
    const probe = () => {
      void getApiHealthStatus().then((health) => {
        if (!active) return;
        if (health.ok) {
          setConnectionState('online');
          void syncPendingQueue();
        } else if (health.noBackend) {
          setConnectionState('no-backend');
        } else if (health.offline) {
          setConnectionState('offline');
        } else {
          setConnectionState('online');
        }
      });
    };
    probe();
    const timer = setInterval(probe, 5000);
    const onFocus = () => probe();
    const onOnline = () => probe();
    const onOffline = () => setConnectionState('offline');
    const onVis = () => {
      if (document.visibilityState === 'visible') probe();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  // Sign In state
  const [schoolCode, setSchoolCode] = useState('comfort-academy');
  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authNotice, setAuthNotice] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showDemoHelp, setShowDemoHelp] = useState(false);

  // Forced PIN change state (for temporary PINs)
  const [pendingUser, setPendingUser] = useState<UserAccount | null>(null);
  const [newPin, setNewPin] = useState('');
  const [confirmNewPin, setConfirmNewPin] = useState('');

  // Register School state
  const [regSchoolName, setRegSchoolName] = useState('');
  const [regMotto, setRegMotto] = useState('');
  const [regAddress, setRegAddress] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regWebsite, setRegWebsite] = useState('');
  const [regLevel, setRegLevel] = useState<SchoolLevel>('Combined');
  const [regOwnership, setRegOwnership] = useState<SchoolOwnership>('Private');
  const [regCurrency, setRegCurrency] = useState('USD');

  const [regAdminName, setRegAdminName] = useState('');
  const [regAdminUsername, setRegAdminUsername] = useState('');
  const [regAdminPhone, setRegAdminPhone] = useState('');
  const [regAdminEmail, setRegAdminEmail] = useState('');
  const [regAdminPin, setRegAdminPin] = useState('');
  const [regAdminConfirmPin, setRegAdminConfirmPin] = useState('');
  const [regError, setRegError] = useState('');
  const [regSuccess, setRegSuccess] = useState<{
    schoolName: string;
    schoolCode: string;
    username: string;
    recoveryCodes: string[];
    requiresApproval: boolean;
    offlineSaved?: boolean;
  } | null>(null);
  const [copiedCodes, setCopiedCodes] = useState(false);
  const [activeLegalDoc, setActiveLegalDoc] = useState<LegalDocType | null>(null);

  const finalizeSession = (
    user: UserAccount,
    activeSchoolId: string,
    authMode: 'online' | 'offline',
    expiresAt?: number
  ) => {
    const session: UserSession = {
      userId: user.id,
      schoolId: activeSchoolId,
      username: user.username,
      role: user.role,
      fullName: user.fullName,
      // Online Bearer token stays strictly in memory (apiClient.ts); never written to localStorage
      token: authMode === 'online' ? 'online_session' : `offline_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      expiresAt: expiresAt || Date.now() + 24 * 60 * 60 * 1000,
      authMode,
      mustChangePin: !!user.mustChangePin,
      isPlatformOwner: user.role === 'PlatformOwner',
    };
    setCurrentSession(session);
    onAuthSuccess(session);
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthNotice('');
    setIsSubmitting(true);

    try {
      const normalizedSchool = schoolCode.trim().toLowerCase();
      const normalizedUser = normalizeUsername(username);

      // 1. Try Cloudflare D1 Worker API first
      const apiRes = await apiFetch<{
        token: string;
        expiresAt: number;
        user: {
          id: string;
          schoolId: string;
          username: string;
          fullName: string;
          email?: string;
          phone?: string;
          role: UserAccount['role'];
          mustChangePin?: boolean;
          isPlatformOwner?: boolean;
        };
        school: School | null;
      }>('/api/auth/login', {
        method: 'POST',
        body: { schoolCode: normalizedSchool, username: normalizedUser, pin },
        skipAuth: true,
      });

      // Server explicitly rejected credentials or school status — do NOT bypass offline
      if (!apiRes.ok && !apiRes.offline) {
        setConnectionState('online');
        setAuthError(apiRes.error || 'Invalid school code, username, or PIN/password. Please try again.');
        return;
      }

      if (apiRes.ok && apiRes.data) {
        setConnectionState('online');
        setOnlineToken(apiRes.data.token);
        if (apiRes.data.school) {
          await cacheSchoolFromServer(apiRes.data.school);
        }
        await cacheUserFromServer(apiRes.data.user, pin);

        const cachedUser: UserAccount = {
          id: apiRes.data.user.id,
          schoolId: apiRes.data.user.schoolId,
          username: apiRes.data.user.username,
          fullName: apiRes.data.user.fullName,
          email: apiRes.data.user.email,
          phone: apiRes.data.user.phone,
          role: apiRes.data.user.role,
          mustChangePin: !!apiRes.data.user.mustChangePin,
          pinHash: '',
        };

        void syncPendingQueue();

        if (cachedUser.mustChangePin) {
          setPendingUser(cachedUser);
          return;
        }

        finalizeSession(
          cachedUser,
          cachedUser.schoolId || normalizedSchool || 'comfort-academy',
          'online',
          apiRes.data.expiresAt
        );
        return;
      }

      // 2. Offline fallback: verify locally against IndexedDB (supports PBKDF2 & legacy local accounts)
      setConnectionState(apiRes.noBackend ? 'no-backend' : 'offline');
      const users = await db.users.toArray();
      const user = users.find(
        (u) =>
          u.username.toLowerCase() === normalizedUser &&
          (u.role === 'PlatformOwner' || (u.schoolId || '').toLowerCase() === normalizedSchool)
      );

      if (!user) {
        setAuthError('Offline mode: no cached account matches those details on this device. Connect to the internet to sign in for the first time.');
        return;
      }

      const secretValid = await verifySecret(pin, user.pinHash);
      if (!secretValid) {
        setAuthError('Invalid school code, username, or PIN/password. Please try again.');
        return;
      }

      // Upgrade any legacy plaintext local secret to PBKDF2 immediately
      let activeUser: UserAccount = user;
      if (!isHashedSecret(user.pinHash)) {
        const upgradedHash = await hashSecret(pin);
        await db.users.update(user.id, { pinHash: upgradedHash });
        activeUser = { ...user, pinHash: upgradedHash };
      }

      const hasExistingOwner = users.some(
        (u) => u.role === 'PlatformOwner' && u.id !== 'usr-super-1'
      );
      const isBootstrapSuperAdmin =
        !hasExistingOwner && isOwnerAdminUsername(activeUser.username);

      if (isBootstrapSuperAdmin) {
        const school = await db.schools.get(activeUser.schoolId || normalizedSchool);
        if (school?.status === 'Suspended') {
          setAuthError(`"${school.name}" is currently suspended. Contact support for assistance.`);
          return;
        }
        if (school?.status === 'Pending') {
          await db.schools.update(school.id, { status: 'Approved' });
        }
        if (activeUser.role !== 'PlatformOwner') {
          await db.users.update(activeUser.id, { role: 'PlatformOwner', mustChangePin: false });
          activeUser = { ...activeUser, role: 'PlatformOwner', mustChangePin: false };
          await db.auditLogs.add({
            timestamp: new Date().toISOString(),
            actorId: activeUser.id,
            actorName: activeUser.fullName,
            schoolId: activeUser.schoolId || normalizedSchool,
            action: 'INITIAL_SUPER_ADMIN_ACTIVATED',
            details: `Activated initial @owneradmin Platform Owner access for "${activeUser.username}".`,
          });
        }
      } else if (activeUser.role !== 'PlatformOwner') {
        const school = await db.schools.get(activeUser.schoolId || normalizedSchool);
        if (!school) {
          setAuthError('The selected school account could not be found.');
          return;
        }
        if (school.status === 'Pending') {
          setAuthError(
            `"${school.name}" is still Pending approval by the Platform Owner. Please wait for approval before signing in.`
          );
          return;
        }
        if (school.status === 'Suspended') {
          setAuthError(`"${school.name}" is currently suspended. Contact the Platform Owner for assistance.`);
          return;
        }
      }

      setAuthNotice('Signed in offline using this device’s saved records. Changes will sync automatically once connected.');

      if (activeUser.mustChangePin) {
        setPendingUser(activeUser);
        return;
      }

      finalizeSession(activeUser, activeUser.schoolId || normalizedSchool || 'comfort-academy', 'offline');
    } catch (err) {
      console.error(err);
      setAuthError('Unable to sign in right now. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleChangeTempPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingUser) return;
    setAuthError('');

    if (newPin.length < 6) {
      setAuthError('Your new PIN must be at least 6 characters (12+ recommended for staff passwords).');
      return;
    }
    if (WEAK_PINS.has(newPin)) {
      setAuthError('That PIN is too easy to guess (e.g. 123456 or 000000). Please choose a stronger one.');
      return;
    }
    if (newPin !== confirmNewPin) {
      setAuthError('PIN confirmation does not match.');
      return;
    }

    setIsSubmitting(true);
    try {
      let authMode: 'online' | 'offline' = getOnlineToken() ? 'online' : 'offline';

      if (authMode === 'online') {
        const res = await apiFetch('/api/auth/change-password', {
          method: 'POST',
          body: { newPin },
        });
        if (!res.ok && !res.offline) {
          setAuthError(res.error || 'Could not update your password. Please try again.');
          return;
        }
        if (res.offline) {
          authMode = 'offline';
          await enqueueSyncAction('change_password', { newPin }, pendingUser.schoolId);
        }
      } else {
        await enqueueSyncAction('change_password', { newPin }, pendingUser.schoolId);
      }

      const hashedPin = await hashSecret(newPin);
      await db.users.update(pendingUser.id, {
        pinHash: hashedPin,
        mustChangePin: false,
      });
      const updatedUser = { ...pendingUser, pinHash: hashedPin, mustChangePin: false };
      setPendingUser(null);
      finalizeSession(updatedUser, updatedUser.schoolId || 'comfort-academy', authMode);
    } catch (err) {
      console.error(err);
      setAuthError('Unable to update password right now. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRegisterSchool = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegError('');

    if (regAdminPin.length < 6) {
      setRegError('Please choose a PIN of at least 6 characters (or a password of 12+ characters).');
      return;
    }
    if (WEAK_PINS.has(regAdminPin)) {
      setRegError('That PIN is too easy to guess (e.g. 123456 or 000000). Please choose a stronger PIN or password.');
      return;
    }
    if (regAdminPin !== regAdminConfirmPin) {
      setRegError('PIN / password confirmation does not match.');
      return;
    }

    setIsSubmitting(true);
    try {
      const baseSlug = slugifySchoolId(regSchoolName);
      const adminUsername = normalizeUsername(regAdminUsername);

      const registrationPayload = {
        schoolId: baseSlug,
        schoolName: regSchoolName.trim(),
        motto: regMotto.trim() || 'Excellence in Education',
        address: regAddress.trim(),
        phone: regPhone.trim(),
        email: regEmail.trim(),
        website: regWebsite.trim() || undefined,
        level: regLevel,
        ownership: regOwnership,
        currency: regCurrency,
        adminName: regAdminName.trim(),
        adminUsername,
        adminPhone: regAdminPhone.trim() || regPhone.trim(),
        adminEmail: regAdminEmail.trim() || regEmail.trim(),
        adminPin: regAdminPin,
      };

      // 1. Try Cloudflare D1 Worker API first
      const apiRes = await apiFetch<{
        school: School;
        user: {
          id: string;
          schoolId: string;
          username: string;
          fullName: string;
          role: UserAccount['role'];
          mustChangePin?: boolean;
          email?: string;
          phone?: string;
        };
        recoveryCodes: string[];
        requiresApproval: boolean;
      }>('/api/auth/register-school', {
        method: 'POST',
        body: registrationPayload,
        skipAuth: true,
      });

      if (!apiRes.ok && !apiRes.offline) {
        setConnectionState('online');
        setRegError(apiRes.error || 'Could not complete school registration. Please check your entries.');
        return;
      }

      if (apiRes.ok && apiRes.data) {
        setConnectionState('online');
        await cacheSchoolFromServer(apiRes.data.school);
        await cacheUserFromServer(apiRes.data.user, regAdminPin);
        setRegSuccess({
          schoolName: apiRes.data.school.name,
          schoolCode: apiRes.data.school.id,
          username: apiRes.data.user.username,
          recoveryCodes: apiRes.data.recoveryCodes,
          requiresApproval: apiRes.data.requiresApproval,
          offlineSaved: false,
        });
        setSchoolCode(apiRes.data.school.id);
        setUsername(apiRes.data.user.username);
        return;
      }

      // 2. Offline fallback: save in IndexedDB with PBKDF2 hash and queue automatic D1 sync
      setConnectionState(apiRes.noBackend ? 'no-backend' : 'offline');
      let schoolId = baseSlug;
      const existing = await db.schools.get(schoolId);
      if (existing) {
        schoolId = `${schoolId}-${Math.floor(100 + Math.random() * 900)}`;
      }
      const existingUsers = await db.users.toArray();
      const hasExistingOwner = existingUsers.some(
        (u) => u.role === 'PlatformOwner' && u.id !== 'usr-super-1'
      );
      const isBootstrapSuperAdmin = !hasExistingOwner && isOwnerAdminUsername(adminUsername);
      const hashedPin = await hashSecret(regAdminPin);

      const newSchool: School = {
        id: schoolId,
        name: regSchoolName.trim(),
        motto: regMotto.trim() || 'Excellence in Education',
        logo: '/pwa-512x512.png',
        phone: regPhone.trim(),
        email: regEmail.trim(),
        website: regWebsite.trim() || undefined,
        level: regLevel,
        ownership: regOwnership,
        status: isBootstrapSuperAdmin ? 'Approved' : 'Pending',
        currency: regCurrency,
        address: regAddress.trim(),
        createdAt: new Date().toISOString(),
      };

      const newAdmin: UserAccount = {
        id: `usr-${crypto.randomUUID ? crypto.randomUUID() : Date.now()}`,
        schoolId,
        username: adminUsername,
        pinHash: hashedPin,
        mustChangePin: false,
        role: isBootstrapSuperAdmin ? 'PlatformOwner' : 'TenantAdmin',
        fullName: regAdminName.trim(),
        email: regAdminEmail.trim() || regEmail.trim(),
        phone: regAdminPhone.trim() || regPhone.trim(),
      };

      await db.transaction('rw', [db.schools, db.users, db.auditLogs], async () => {
        await db.schools.put(newSchool);
        await db.users.put(newAdmin);
        await db.auditLogs.add({
          timestamp: new Date().toISOString(),
          actorId: newAdmin.id,
          actorName: newAdmin.fullName,
          schoolId,
          action: isBootstrapSuperAdmin ? 'INITIAL_SUPER_ADMIN_REGISTERED' : 'SCHOOL_REGISTERED',
          details: isBootstrapSuperAdmin
            ? `Registered initial Super Admin account offline for "${newSchool.name}" (${schoolId}). Queued for D1 sync.`
            : `Registered "${newSchool.name}" (${newSchool.level}, ${newSchool.ownership}) offline. Queued for D1 sync.`,
        });
      });

      await enqueueSyncAction(
        'register_school',
        { ...registrationPayload, schoolId },
        schoolId
      );

      const recoveryCodes = generateRecoveryCodes();
      setRegSuccess({
        schoolName: newSchool.name,
        schoolCode: schoolId,
        username: adminUsername,
        recoveryCodes,
        requiresApproval: !isBootstrapSuperAdmin,
        offlineSaved: true,
      });
      setSchoolCode(schoolId);
      setUsername(adminUsername);
    } catch (err) {
      console.error(err);
      setRegError('Could not complete school registration. Please check your entries and try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const copyRecoveryCodes = async () => {
    if (!regSuccess) return;
    try {
      await navigator.clipboard.writeText(regSuccess.recoveryCodes.join('\n'));
      setCopiedCodes(true);
      setTimeout(() => setCopiedCodes(false), 2500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="min-h-screen bg-white text-[#111111] dark:bg-slate-950 dark:text-slate-100 flex flex-col transition-colors duration-200">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 bg-white/95 dark:bg-slate-950/95 backdrop-blur-sm border-b border-slate-200 dark:border-slate-800">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <button
            onClick={onBackToLanding}
            className="min-h-[44px] px-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-[#111111] dark:text-slate-100 font-bold text-sm hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors flex items-center gap-2 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4 text-primary" />
            <span>Back to Home</span>
          </button>

          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-primary text-white flex items-center justify-center shrink-0">
              <GraduationCap className="w-5 h-5" />
            </div>
            <span className="font-black text-sm sm:text-base text-[#111111] dark:text-white truncate hidden sm:inline">
              Comfort School Manager
            </span>
          </div>

          <button
            onClick={toggleTheme}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-[#111111] dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            title={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            aria-label={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
          >
            {isDark ? <Sun className="w-5 h-5 text-amber-400" /> : <Moon className="w-5 h-5 text-slate-700" />}
          </button>
        </div>
      </header>

      <main className="flex-1 w-full max-w-5xl mx-auto px-4 sm:px-6 py-8 sm:py-12">
        {/* Live Connection Indicator */}
        {connectionState !== 'checking' && (
          <div className="max-w-xl mx-auto mb-3 flex flex-col items-center justify-center gap-2">
            {connectionState === 'online' ? (
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-400">
                <Cloud className="w-3.5 h-3.5" />
                Connected — verifying directly with Cloudflare D1
              </span>
            ) : connectionState === 'no-backend' ? (
              <div className="flex flex-wrap items-center justify-center gap-2 text-center">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-sky-700 dark:text-sky-300">
                  <Link2 className="w-3.5 h-3.5" />
                  Internet active — preview URL has no Worker API attached
                </span>
                <button
                  type="button"
                  onClick={() => setShowWorkerLinkInput((v) => !v)}
                  className="text-xs font-extrabold underline text-primary cursor-pointer"
                >
                  {showWorkerLinkInput ? 'Hide' : 'Link Worker URL'}
                </button>
              </div>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-700 dark:text-amber-300">
                <CloudOff className="w-3.5 h-3.5" />
                Offline — will try live connection first, then use saved local cache
              </span>
            )}
            {showWorkerLinkInput && (
              <div className="w-full flex gap-2 items-center p-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                <input
                  type="url"
                  value={workerUrlInput}
                  onChange={(e) => setWorkerUrlInput(e.target.value)}
                  placeholder="https://comfort-school-manager.your-name.workers.dev"
                  className="input-field text-xs py-1.5 flex-1"
                />
                <button
                  type="button"
                  onClick={() => {
                    const saved = setCloudApiBaseUrl(workerUrlInput);
                    setWorkerUrlInput(saved);
                    void probeConnection();
                  }}
                  className="px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-bold cursor-pointer shrink-0"
                >
                  Connect
                </button>
              </div>
            )}
          </div>
        )}

        {/* Mode Switcher Tabs */}
        <div className="max-w-xl mx-auto mb-8 flex gap-2 p-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs">
          <button
            type="button"
            onClick={() => {
              setMode('signin');
              setAuthError('');
              setRegSuccess(null);
            }}
            className={`flex-1 min-h-[48px] px-4 rounded-xl font-bold text-sm transition-all flex items-center justify-center gap-2 cursor-pointer ${
              mode === 'signin'
                ? 'bg-primary text-white shadow-sm'
                : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <LogIn className="w-4 h-4" />
            <span>Sign In</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setRegError('');
            }}
            className={`flex-1 min-h-[48px] px-4 rounded-xl font-bold text-sm transition-all flex items-center justify-center gap-2 cursor-pointer ${
              mode === 'register'
                ? 'bg-primary text-white shadow-sm'
                : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Building2 className="w-4 h-4" />
            <span>Register School</span>
          </button>
        </div>

        {/* Forced First-Login Password / PIN Change Screen */}
        {pendingUser ? (
          <div className="max-w-lg mx-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl shadow-md p-6 sm:p-8 space-y-6">
            <div className="text-center space-y-2">
              <div className="w-14 h-14 rounded-2xl bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 flex items-center justify-center mx-auto">
                <KeyRound className="w-7 h-7" />
              </div>
              <h1 className="text-2xl sm:text-3xl font-black text-[#111111] dark:text-white">
                Create Your New Strong Password
              </h1>
              <p className="text-base text-slate-600 dark:text-slate-300">
                Welcome, <strong className="text-[#111111] dark:text-white">{pendingUser.fullName}</strong>. Please replace your temporary 6-digit PIN before entering your account.
              </p>
            </div>

            <div className="p-4 rounded-2xl bg-blue-50 dark:bg-cyan-500/10 border border-blue-200 dark:border-cyan-500/30 text-sm sm:text-base text-blue-950 dark:text-cyan-200 space-y-1">
              <p className="font-extrabold flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 shrink-0 text-primary dark:text-cyan-400" />
                Extra Security Tip
              </p>
              <p className="font-medium leading-relaxed">
                For extra security, we strongly advise changing your temporary PIN to a <strong>long password (12 or more characters)</strong> mixing words, numbers, or symbols that only you know.
              </p>
            </div>

            {authError && (
              <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-300 dark:border-red-500/40 text-red-700 dark:text-red-300 text-sm sm:text-base font-bold flex items-start gap-2">
                <AlertCircle className="w-5 h-5 mt-0.5 shrink-0" />
                <span>{authError}</span>
              </div>
            )}

            <form onSubmit={handleChangeTempPin} className="space-y-5">
              <div>
                <label className="block text-base font-extrabold text-[#111111] dark:text-slate-100 mb-1.5">
                  New Long Password (or PIN)
                </label>
                <div className="relative">
                  <input
                    type={showPin ? 'text' : 'password'}
                    required
                    value={newPin}
                    onChange={(e) => setNewPin(e.target.value)}
                    className="input-field min-h-[52px] pr-12 text-base"
                    placeholder="Recommended: 12+ characters"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPin((s) => !s)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                    aria-label={showPin ? 'Hide password' : 'Show password'}
                  >
                    {showPin ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                  </button>
                </div>
                {newPin.length > 0 && (
                  <div className="mt-2 space-y-1">
                    <div className="h-2 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full transition-all duration-200 ${
                          newPin.length >= 12
                            ? 'w-full bg-emerald-500'
                            : newPin.length >= 8
                              ? 'w-2/3 bg-blue-500'
                              : newPin.length >= 6
                                ? 'w-1/3 bg-amber-500'
                                : 'w-1/6 bg-red-500'
                        }`}
                      />
                    </div>
                    <p
                      className={`text-xs font-extrabold ${
                        newPin.length >= 12
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : newPin.length >= 8
                            ? 'text-blue-700 dark:text-blue-400'
                            : newPin.length >= 6
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-red-700 dark:text-red-400'
                      }`}
                    >
                      {newPin.length >= 12
                        ? 'Strong password (12+ characters)'
                        : newPin.length >= 8
                          ? 'Good — add a few more characters for extra strength'
                          : newPin.length >= 6
                            ? 'Basic PIN — we advise a longer password (12+ characters)'
                            : 'Too short (minimum 6 characters)'}
                    </p>
                  </div>
                )}
              </div>
              <div>
                <label className="block text-base font-extrabold text-[#111111] dark:text-slate-100 mb-1.5">
                  Confirm New Password / PIN
                </label>
                <input
                  type={showPin ? 'text' : 'password'}
                  required
                  value={confirmNewPin}
                  onChange={(e) => setConfirmNewPin(e.target.value)}
                  className="input-field min-h-[52px] text-base"
                  placeholder="Repeat your new password"
                />
              </div>
              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full min-h-[52px] bg-primary text-white font-extrabold text-base rounded-xl shadow-sm hover:opacity-95 transition-opacity cursor-pointer disabled:opacity-60"
              >
                {isSubmitting ? 'Saving...' : 'Save Password & Continue'}
              </button>
            </form>
          </div>
        ) : mode === 'signin' ? (
          /* SIGN IN PANEL + REGISTER CALLOUT */
          <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 items-start">
            <div className="lg:col-span-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl shadow-sm p-6 sm:p-8 space-y-6">
              <div>
                <h1 className="text-2xl sm:text-3xl font-black text-[#111111] dark:text-white">Sign In</h1>
                <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
                  Enter your school code, username, and secret PIN or password.
                </p>
              </div>

              {authError && (
                <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 text-[#B00020] dark:text-red-300 text-sm flex items-start gap-2.5">
                  <AlertCircle className="w-5 h-5 mt-0.5 shrink-0" />
                  <span>{authError}</span>
                </div>
              )}

              {authNotice && (
                <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-amber-900 dark:text-amber-200 text-sm flex items-start gap-2.5">
                  <ShieldCheck className="w-5 h-5 mt-0.5 shrink-0" />
                  <span>{authNotice}</span>
                </div>
              )}

              <form onSubmit={handleSignIn} className="space-y-4">
                <div>
                  <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1.5">
                    School Code
                  </label>
                  <input
                    type="text"
                    required
                    list="available-schools"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={schoolCode}
                    onChange={(e) => setSchoolCode(e.target.value)}
                    placeholder="e.g. comfort-academy"
                    className="input-field min-h-[48px]"
                  />
                  <datalist id="available-schools">
                    {schools.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.status})
                      </option>
                    ))}
                  </datalist>
                </div>

                <div>
                  <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1.5">
                    Username
                  </label>
                  <input
                    type="text"
                    required
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="e.g. admin, teacher, parent, or admission no."
                    className="input-field min-h-[48px]"
                  />
                </div>

                <div>
                  <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1.5">
                    PIN or Password
                  </label>
                  <div className="relative">
                    <input
                      type={showPin ? 'text' : 'password'}
                      required
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      autoComplete="current-password"
                      value={pin}
                      onChange={(e) => setPin(e.target.value)}
                      placeholder="Enter your PIN or password"
                      className="input-field min-h-[48px] pr-12"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPin(!showPin)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 min-w-[40px] min-h-[40px] flex items-center justify-center text-slate-500 hover:text-[#111111] dark:hover:text-white cursor-pointer"
                      aria-label={showPin ? 'Hide PIN' : 'Show PIN'}
                    >
                      {showPin ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="w-full min-h-[48px] bg-primary text-white font-extrabold rounded-xl shadow-sm hover:opacity-95 transition-opacity flex items-center justify-center gap-2 cursor-pointer text-base"
                >
                  <LogIn className="w-5 h-5" />
                  <span>{isSubmitting ? 'Signing In...' : 'Sign In'}</span>
                </button>
              </form>

              {/* Demo Accounts Helper */}
              <div className="pt-4 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowDemoHelp(!showDemoHelp)}
                  className="text-xs font-bold text-primary hover:underline cursor-pointer"
                >
                  {showDemoHelp ? 'Hide demo sign-in accounts' : 'Show demo sign-in accounts (quick fill)'}
                </button>

                {showDemoHelp && (
                  <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {DEMO_ACCOUNTS.map((acct) => (
                      <button
                        key={acct.username}
                        type="button"
                        onClick={() => {
                          setSchoolCode(acct.schoolId);
                          setUsername(acct.username);
                          setPin(acct.pin);
                          setAuthError('');
                        }}
                        className="text-left p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 hover:border-primary transition-colors cursor-pointer"
                      >
                        <span className="block text-xs font-bold text-[#111111] dark:text-white">{acct.label}</span>
                        <span className="block text-[11px] font-mono text-slate-600 dark:text-slate-400">
                          {acct.username} / {acct.pin}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Register New School Side Section on Login Page */}
            <div className="lg:col-span-2 bg-white dark:bg-slate-900 border-2 border-primary/25 dark:border-slate-700 rounded-3xl shadow-sm p-6 sm:p-8 space-y-5">
              <div className="w-12 h-12 rounded-2xl bg-blue-50 dark:bg-blue-500/15 text-[#0056b3] dark:text-blue-400 flex items-center justify-center">
                <Building2 className="w-6 h-6" />
              </div>
              <div className="space-y-2">
                <h2 className="text-xl sm:text-2xl font-black text-[#111111] dark:text-white">
                  Register a New School
                </h2>
                <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                  Are you a school head, bursar, or administrator setting up Comfort School Manager for the first time? Create your school workspace and Tenant Admin account in one guided flow.
                </p>
              </div>

              <ul className="space-y-2.5 text-sm text-slate-700 dark:text-slate-300">
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                  <span>Private isolated workspace per school</span>
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                  <span>Recovery codes issued immediately</span>
                </li>
                <li className="flex items-start gap-2">
                  <ShieldCheck className="w-4 h-4 text-[#0056b3] dark:text-blue-400 mt-0.5 shrink-0" />
                  <span>Verified by Platform Owner before pupil data loads</span>
                </li>
              </ul>

              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setRegError('');
                }}
                className="w-full min-h-[48px] bg-[#111111] dark:bg-white text-white dark:text-[#111111] font-extrabold rounded-xl hover:opacity-90 transition-opacity flex items-center justify-center gap-2 cursor-pointer text-sm"
              >
                <Building2 className="w-4 h-4" />
                <span>Start School Registration</span>
              </button>
            </div>
          </div>
        ) : regSuccess ? (
          /* REGISTRATION SUCCESS + RECOVERY CODES */
          <div className="max-w-xl mx-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl shadow-sm p-6 sm:p-8 space-y-6">
            <div className="text-center space-y-2">
              <div className="w-14 h-14 rounded-2xl bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-8 h-8" />
              </div>
              <h1 className="text-2xl sm:text-3xl font-black text-[#111111] dark:text-white">
                School Registration Submitted
              </h1>
              <p className="text-sm text-slate-700 dark:text-slate-300">
                {regSuccess.requiresApproval ? (
                  <>
                    <strong>{regSuccess.schoolName}</strong> is now saved with status <strong>Pending</strong>. Once the Platform Owner approves it, you can sign in and configure your school.
                  </>
                ) : (
                  <>
                    <strong>{regSuccess.schoolName}</strong> is automatically approved for the first <strong>@owneradmin</strong> Platform Owner account. You can sign in right away to oversee the system and approve other schools.
                  </>
                )}
              </p>
              {regSuccess.offlineSaved ? (
                <p className="text-xs font-bold text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 rounded-xl px-3 py-2">
                  Saved offline on this device. It will automatically sync to Cloudflare D1 once connected.
                </p>
              ) : (
                <p className="text-xs font-bold text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 rounded-xl px-3 py-2">
                  Saved to Cloudflare D1 database — you can now access this account from any device.
                </p>
              )}
            </div>

            <div className="p-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 space-y-1 text-sm">
              <p>
                <span className="text-slate-500 dark:text-slate-400">School Code:</span>{' '}
                <strong className="font-mono text-[#111111] dark:text-white">{regSuccess.schoolCode}</strong>
              </p>
              <p>
                <span className="text-slate-500 dark:text-slate-400">Admin Username:</span>{' '}
                <strong className="font-mono text-[#111111] dark:text-white">{regSuccess.username}</strong>
              </p>
            </div>

            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-black text-[#111111] dark:text-white uppercase tracking-wider">
                  Save Your Recovery Codes
                </h2>
                <button
                  type="button"
                  onClick={copyRecoveryCodes}
                  className="min-h-[36px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-bold text-[#111111] dark:text-white hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{copiedCodes ? 'Copied!' : 'Copy All'}</span>
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {regSuccess.recoveryCodes.map((code) => (
                  <div
                    key={code}
                    className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-sm font-bold text-center text-[#111111] dark:text-white"
                  >
                    {code}
                  </div>
                ))}
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Store these codes safely offline. Each code can be used once if you ever lose access to your account.
              </p>
            </div>

            <button
              type="button"
              onClick={() => {
                setRegSuccess(null);
                setMode('signin');
              }}
              className="w-full min-h-[48px] bg-primary text-white font-extrabold rounded-xl shadow-sm hover:opacity-95 transition-opacity cursor-pointer"
            >
              Go to Sign In
            </button>
          </div>
        ) : (
          /* REGISTER A SCHOOL FORM */
          <div className="max-w-3xl mx-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl shadow-sm p-6 sm:p-8 space-y-6">
            <div>
              <h1 className="text-2xl sm:text-3xl font-black text-[#111111] dark:text-white">
                Register Your School
              </h1>
              <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
                Complete both sections below to register your school and become its Tenant Admin. New schools remain Pending until approved by the Platform Owner.
              </p>
            </div>

            {regError && (
              <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 text-[#B00020] dark:text-red-300 text-sm flex items-start gap-2.5">
                <AlertCircle className="w-5 h-5 mt-0.5 shrink-0" />
                <span>{regError}</span>
              </div>
            )}

            <form onSubmit={handleRegisterSchool} className="space-y-8">
              {/* Section 1: School Details */}
              <div className="space-y-4">
                <h2 className="text-lg font-black text-[#111111] dark:text-white border-b border-slate-200 dark:border-slate-800 pb-2">
                  1. School Details
                </h2>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="sm:col-span-2">
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      School Name *
                    </label>
                    <input
                      type="text"
                      required
                      value={regSchoolName}
                      onChange={(e) => setRegSchoolName(e.target.value)}
                      placeholder="e.g. Harare Sunrise High School"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      School Motto
                    </label>
                    <input
                      type="text"
                      value={regMotto}
                      onChange={(e) => setRegMotto(e.target.value)}
                      placeholder="e.g. Knowledge Is Power"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Education Level *
                    </label>
                    <select
                      value={regLevel}
                      onChange={(e) => setRegLevel(e.target.value as SchoolLevel)}
                      className="input-field min-h-[48px]"
                    >
                      <option value="ECD">ECD</option>
                      <option value="Primary">Primary</option>
                      <option value="Secondary">Secondary</option>
                      <option value="Tertiary">Tertiary</option>
                      <option value="Combined">Combined</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Ownership *
                    </label>
                    <select
                      value={regOwnership}
                      onChange={(e) => setRegOwnership(e.target.value as SchoolOwnership)}
                      className="input-field min-h-[48px]"
                    >
                      <option value="Government">Government</option>
                      <option value="Council">Council</option>
                      <option value="Mission">Mission</option>
                      <option value="Private">Private</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Phone Number *
                    </label>
                    <input
                      type="tel"
                      required
                      value={regPhone}
                      onChange={(e) => setRegPhone(e.target.value)}
                      placeholder="e.g. +263 772 123 456"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      School Email *
                    </label>
                    <input
                      type="email"
                      required
                      value={regEmail}
                      onChange={(e) => setRegEmail(e.target.value)}
                      placeholder="e.g. office@yourschool.ac.zw"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Website (Optional)
                    </label>
                    <input
                      type="url"
                      value={regWebsite}
                      onChange={(e) => setRegWebsite(e.target.value)}
                      placeholder="https://yourschool.ac.zw"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Default Currency *
                    </label>
                    <select
                      value={regCurrency}
                      onChange={(e) => setRegCurrency(e.target.value)}
                      className="input-field min-h-[48px]"
                    >
                      <option value="USD">USD ($)</option>
                      <option value="ZWG">ZWG (ZiG)</option>
                      <option value="ZAR">ZAR (R)</option>
                      <option value="GBP">GBP (£)</option>
                      <option value="EUR">EUR (€)</option>
                    </select>
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Physical Address *
                    </label>
                    <input
                      type="text"
                      required
                      value={regAddress}
                      onChange={(e) => setRegAddress(e.target.value)}
                      placeholder="Street address, suburb, city"
                      className="input-field min-h-[48px]"
                    />
                  </div>
                </div>
              </div>

              {/* Section 2: Tenant Admin Profile */}
              <div className="space-y-4">
                <h2 className="text-lg font-black text-[#111111] dark:text-white border-b border-slate-200 dark:border-slate-800 pb-2">
                  2. Administrator Account (Tenant Admin)
                </h2>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Full Name *
                    </label>
                    <input
                      type="text"
                      required
                      value={regAdminName}
                      onChange={(e) => setRegAdminName(e.target.value)}
                      placeholder="e.g. Mr. Tendai Ncube"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Username *
                    </label>
                    <input
                      type="text"
                      required
                      value={regAdminUsername}
                      onChange={(e) => setRegAdminUsername(e.target.value)}
                      placeholder="e.g. principal"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Admin Phone
                    </label>
                    <input
                      type="tel"
                      value={regAdminPhone}
                      onChange={(e) => setRegAdminPhone(e.target.value)}
                      placeholder="Defaults to school phone"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Admin Email
                    </label>
                    <input
                      type="email"
                      value={regAdminEmail}
                      onChange={(e) => setRegAdminEmail(e.target.value)}
                      placeholder="Defaults to school email"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Secret PIN or Password *
                    </label>
                    <input
                      type="password"
                      required
                      value={regAdminPin}
                      onChange={(e) => setRegAdminPin(e.target.value)}
                      placeholder="12+ char password recommended"
                      className="input-field min-h-[48px]"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1">
                      Confirm PIN / Password *
                    </label>
                    <input
                      type="password"
                      required
                      value={regAdminConfirmPin}
                      onChange={(e) => setRegAdminConfirmPin(e.target.value)}
                      placeholder="Repeat PIN or password"
                      className="input-field min-h-[48px]"
                    />
                  </div>
                </div>
              </div>

              <div className="flex flex-col-reverse sm:flex-row justify-between gap-3 pt-4 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setMode('signin')}
                  className="min-h-[48px] px-6 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-[#111111] dark:text-white font-bold text-sm hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                >
                  Cancel — Back to Sign In
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="min-h-[48px] px-8 rounded-xl bg-primary text-white font-extrabold text-sm shadow-sm hover:opacity-95 transition-opacity flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Building2 className="w-4 h-4" />
                  <span>{isSubmitting ? 'Registering...' : 'Submit School Registration'}</span>
                </button>
              </div>
            </form>
          </div>
        )}
      </main>

      <footer className="border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 py-5">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
          <p className="font-bold text-[#111111] dark:text-slate-200">
            &copy; 2026 Comfort School Manager. All Rights Reserved.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3 font-bold text-primary dark:text-blue-400">
            <button
              type="button"
              onClick={() => setActiveLegalDoc('terms')}
              className="hover:underline cursor-pointer"
            >
              Terms of Use
            </button>
            <span className="text-slate-300 dark:text-slate-700">|</span>
            <button
              type="button"
              onClick={() => setActiveLegalDoc('privacy')}
              className="hover:underline cursor-pointer"
            >
              Privacy Policy (CDPA &amp; SI 155 of 2024)
            </button>
          </div>
        </div>
      </footer>

      {activeLegalDoc && (
        <LegalModal
          docType={activeLegalDoc}
          onClose={() => setActiveLegalDoc(null)}
          onSwitch={setActiveLegalDoc}
        />
      )}
    </div>
  );
}
