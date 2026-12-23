import React, { useState, useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { getSettings, saveSettings, getCurrentSession, setCurrentSession, wipeOtherSchoolsLocalData } from '../db';
import { backupData, restoreData } from '../utils/backup';
import { compressImageToDataUrl } from '../utils/imageCompression';
import { Download, Upload, Lock, Unlock, ShieldCheck, FilePlus, AlertTriangle, RotateCcw, Trash2, X, UserCircle, Save, CheckCircle2, Clock, Banknote, Camera, Users, Link2, Monitor, WifiOff, KeyRound, LogOut } from 'lucide-react';
import type { ActiveSessionInfo, AppSettings } from '../types';
import Papa from 'papaparse';
import { db } from '../db';
import Tooltip from '../components/Tooltip';
import {
  apiFetch,
  canCallCloudApi,
  ensureCloudSession,
  getApiHealthStatus,
  getCloudApiBaseUrl,
  setCloudApiBaseUrl,
} from '../services/apiClient';
import { getSyncStatus, subscribeSyncStatus, syncPendingQueue } from '../services/syncService';
import { flushPendingCloudMutations, subscribeCloudDataUpdated } from '../services/cloudSyncService';
import UserManagement from './UserManagement';

interface SettingsProps {
  onSignOut?: () => void;
}

export default function Settings({ onSignOut }: SettingsProps) {
  const session = getCurrentSession();
  const isStudent = session?.role === 'Student';
  const isParent = session?.role === 'Parent';
  const isLimitedUser = isStudent || isParent;
  const isAdmin = !!session && ['TenantAdmin', 'HeadTeacher', 'PlatformOwner'].includes(session.role);
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const [settings, setSettings] = useState<AppSettings>(() => getSettings(activeSchoolId));
  const [isRestoring, setIsRestoring] = useState(false);
  const [isImportingCSV, setIsImportingCSV] = useState(false);
  const [needsOnboarding, setNeedsOnboarding] = useState(() =>
    Boolean(isAdmin && localStorage.getItem(`school_setup_done_${activeSchoolId}`) !== 'true')
  );
  const [activeSettingsTab, setActiveSettingsTab] = useState<'general' | 'users'>('general');

  // Personal account profile state (all roles including Admin, Student, Parent)
  const [profileFullName, setProfileFullName] = useState(session?.fullName || '');
  const [profilePhone, setProfilePhone] = useState('');
  const [profileEmail, setProfileEmail] = useState('');
  const [profilePhoto, setProfilePhoto] = useState('');
  const [profileSaved, setProfileSaved] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [studentBackupDone, setStudentBackupDone] = useState(false);
  const [schoolSaveStatus, setSchoolSaveStatus] = useState('');
  const [schoolSaving, setSchoolSaving] = useState(false);
  const [cloudWorkerUrl, setCloudWorkerUrl] = useState(() => getCloudApiBaseUrl());
  const [cloudCheckMsg, setCloudCheckMsg] = useState('');
  const [cloudChecking, setCloudChecking] = useState(false);

  // Inline feedback & restore modal (no window.alert/window.confirm)
  const [settingsNotice, setSettingsNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [pendingRestoreFile, setPendingRestoreFile] = useState<File | null>(null);

  // Active Sessions & Remote Sign-Out + Second-Step Verification (Online-Only)
  const [isOffline, setIsOffline] = useState<boolean>(() => getSyncStatus().state === 'offline');
  const [activeSessions, setActiveSessions] = useState<ActiveSessionInfo[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState('');
  const [sessionsMsg, setSessionsMsg] = useState('');
  const [sessionActionBusy, setSessionActionBusy] = useState<string | null>(null);
  const [secondStepCode, setSecondStepCode] = useState('');
  const [secondStepBusy, setSecondStepBusy] = useState(false);
  const [secondStepMsg, setSecondStepMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [mfaVerifiedState, setMfaVerifiedState] = useState<boolean>(() => !!session?.mfaVerified);

  const loadActiveSessions = async () => {
    if (getSyncStatus().state === 'offline' || !canCallCloudApi()) {
      setSessionsError('Needs internet to load active sessions.');
      return;
    }
    setSessionsLoading(true);
    setSessionsError('');
    try {
      const res = await apiFetch<{ sessions: ActiveSessionInfo[] }>('/api/auth/sessions');
      if (res.ok && Array.isArray(res.data?.sessions)) {
        setActiveSessions(res.data.sessions);
      } else {
        setSessionsError(res.error || 'Unable to load active sessions.');
      }
    } finally {
      setSessionsLoading(false);
    }
  };

  useEffect(() => {
    const unsub = subscribeSyncStatus((st) => {
      setIsOffline(st.state === 'offline');
    });
    if (getSyncStatus().state !== 'offline' && canCallCloudApi()) {
      void loadActiveSessions();
    }
    return unsub;
  }, []);

  // Hydrate personal profile for current user
  useEffect(() => {
    if (!session?.userId) return;
    let cancelled = false;
    void db.users.get(session.userId).then((user) => {
      if (cancelled || !user) return;
      setProfileFullName(user.fullName || session.fullName || '');
      setProfilePhone(user.phone || '');
      setProfileEmail(user.email || '');
      setProfilePhoto(user.profilePhoto || '');
    });
    return () => {
      cancelled = true;
    };
  }, [session?.userId, session?.fullName]);

  // Hydrate School Profile directly from registered db.schools record
  useEffect(() => {
    if (isLimitedUser) return;
    let cancelled = false;
    void db.schools.get(activeSchoolId).then((school) => {
      if (cancelled || !school) return;
      setSettings((prev) => ({
        ...prev,
        schoolId: school.id,
        schoolName: school.name || prev.schoolName,
        schoolMotto: school.motto || prev.schoolMotto,
        schoolLogo: school.logo || prev.schoolLogo,
        schoolPhone: school.phone || prev.schoolPhone,
        schoolContact: school.email || prev.schoolContact,
        schoolAddress: school.address || prev.schoolAddress,
        schoolWebsite: school.website || prev.schoolWebsite || '',
        currency: school.currency || prev.currency || 'USD',
        schoolStartTime: school.schoolStartTime || prev.schoolStartTime || '07:30',
        feePeriod: school.feePeriod || prev.feePeriod || 'Term',
        standardFeeAmount: school.standardFeeAmount ?? prev.standardFeeAmount ?? 450,
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [activeSchoolId, isLimitedUser]);

  // Real-time Database Stats count (admin/staff only — scoped to activeSchoolId)
  const dbStats = useLiveQuery(async () => {
    if (isLimitedUser) {
      return { students: 0, classes: 0, fees: 0, notices: 0, staff: 0, attendance: 0, calendarEvents: 0 };
    }
    const belongsToSchool = (r: { schoolId?: string }) => (r.schoolId || 'comfort-academy') === activeSchoolId;
    return {
      students: (await db.students.toArray()).filter(belongsToSchool).length,
      classes: (await db.classes.toArray()).filter(belongsToSchool).length,
      fees: (await db.fees.toArray()).filter(belongsToSchool).length,
      notices: (await db.notices.toArray()).filter(belongsToSchool).length,
      staff: (await db.staff.toArray()).filter(belongsToSchool).length,
      attendance: (await db.attendance.toArray()).filter(belongsToSchool).length,
      calendarEvents: (await db.calendarEvents.toArray()).filter(belongsToSchool).length,
    };
  }, [isLimitedUser, activeSchoolId]) || { students: 0, classes: 0, fees: 0, notices: 0, staff: 0, attendance: 0, calendarEvents: 0 };

  // App Lock system states
  const [appLockEnabled, setAppLockEnabled] = useState(() => {
    return localStorage.getItem('app_lock_enabled') === 'true';
  });
  
  const [showLockSetup, setShowLockSetup] = useState(false);
  const [setupStep, setSetupStep] = useState<1 | 2>(1);
  const [pinEntry, setPinEntry] = useState('');
  const [pinConfirm, setPinConfirm] = useState('');
  const [lockError, setLockError] = useState('');

  // Deactivate
  const [showDeactivate, setShowDeactivate] = useState(false);
  const [deactivatePin, setDeactivatePin] = useState('');
  const [deactivateErr, setDeactivateErr] = useState('');

  // Danger Zone (Reset / Delete Account / Keep Only Current School)
  const [dangerAction, setDangerAction] = useState<'reset' | 'delete' | 'clean' | null>(null);
  const [dangerConfirmText, setDangerConfirmText] = useState('');
  const [dangerBusy, setDangerBusy] = useState(false);
  const [dangerFeedback, setDangerFeedback] = useState('');
  const [dangerError, setDangerError] = useState('');

  useEffect(() => {
    if (isLimitedUser) return;
    saveSettings(settings);
  }, [settings, isLimitedUser]);

  useEffect(() => {
    return subscribeCloudDataUpdated((detail) => {
      if (detail?.settingsUpdated && detail.schoolId.toLowerCase() === activeSchoolId.toLowerCase()) {
        setSettings(getSettings(activeSchoolId));
      }
    });
  }, [activeSchoolId]);

  const handleSaveStudentProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session?.userId) return;
    setProfileSaved(false);
    setProfileError('');
    const cleanName = profileFullName.trim();
    if (cleanName.length < 2) {
      setProfileError('Please enter your full name.');
      return;
    }
    try {
      await db.users.update(session.userId, {
        fullName: cleanName,
        phone: profilePhone.trim() || undefined,
        email: profileEmail.trim() || undefined,
        profilePhoto: profilePhoto || undefined,
        setupCompleted: true,
      });
      setCurrentSession({ ...session, fullName: cleanName });
      setProfileSaved(true);
      setTimeout(() => setProfileSaved(false), 3000);
    } catch {
      setProfileError('Could not save your profile right now. Please try again.');
    }
  };

  const handleSaveSchoolAndProfile = async () => {
    setSchoolSaving(true);
    setSchoolSaveStatus('');
    try {
      saveSettings({ ...settings, schoolId: activeSchoolId, setupCompleted: true });
      const existingSchool = await db.schools.get(activeSchoolId);
      if (existingSchool) {
        await db.schools.update(activeSchoolId, {
          name: settings.schoolName,
          motto: settings.schoolMotto,
          logo: settings.schoolLogo,
          phone: settings.schoolPhone,
          email: settings.schoolContact,
          address: settings.schoolAddress,
          website: settings.schoolWebsite || undefined,
          currency: settings.currency || 'USD',
          schoolStartTime: settings.schoolStartTime || '07:30',
          feePeriod: settings.feePeriod || 'Term',
          standardFeeAmount: Number(settings.standardFeeAmount) || 0,
        });
      }
      if (session?.userId) {
        await db.users.update(session.userId, {
          fullName: profileFullName.trim() || session.fullName,
          phone: profilePhone.trim() || undefined,
          email: profileEmail.trim() || undefined,
          profilePhoto: profilePhoto || undefined,
          setupCompleted: true,
        });
        setCurrentSession({ ...session, fullName: profileFullName.trim() || session.fullName });
      }
      if (await ensureCloudSession()) {
        await apiFetch(`/api/schools/${encodeURIComponent(activeSchoolId)}`, {
          method: 'PATCH',
          body: {
            name: settings.schoolName,
            motto: settings.schoolMotto,
            phone: settings.schoolPhone,
            email: settings.schoolContact,
            address: settings.schoolAddress,
            website: settings.schoolWebsite || undefined,
            currency: settings.currency || 'USD',
            logo: settings.schoolLogo,
          },
        });
        await flushPendingCloudMutations();
      }
      localStorage.setItem(`school_setup_done_${activeSchoolId}`, 'true');
      window.dispatchEvent(new CustomEvent('comfort:school-setup-done', { detail: { schoolId: activeSchoolId } }));
      setNeedsOnboarding(false);
      setSchoolSaveStatus('School details & your personal profile have been saved successfully.');
      setTimeout(() => setSchoolSaveStatus(''), 4000);
    } finally {
      setSchoolSaving(false);
    }
  };

  const handleStudentPersonalBackup = async () => {
    if (!session?.userId) return;
    const user = await db.users.get(session.userId);
    const linkedIds = user?.linkedStudentIds || [];
    const linkedRecords =
      linkedIds.length > 0
        ? (await db.students.bulkGet(linkedIds)).filter(Boolean)
        : [];
    const exportData = {
      type: 'student_personal_backup',
      exportedAt: new Date().toISOString(),
      account: {
        id: session.userId,
        schoolId: activeSchoolId,
        username: session.username,
        fullName: user?.fullName || session.fullName,
        role: session.role,
        email: user?.email || '',
        phone: user?.phone || '',
      },
      studentRecords: linkedRecords,
      preferences: {
        themePreference: localStorage.getItem('themePreference') || 'light',
        appFontSize: localStorage.getItem('app_font_size') || 'text-base',
      },
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `my-account-backup-${session.username}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setStudentBackupDone(true);
    setTimeout(() => setStudentBackupDone(false), 3000);
  };

  const handleStudentResetAccount = async () => {
    if (dangerConfirmText.trim().toUpperCase() !== 'RESET') {
      setDangerError('Please type RESET in capital letters to confirm resetting your personal account.');
      return;
    }

    setDangerBusy(true);
    setDangerError('');
    try {
      // Reset ONLY this student's personal preferences and local lock — never touch school records
      localStorage.removeItem('themePreference');
      localStorage.removeItem('app_font_size');
      localStorage.removeItem('app_lock_enabled');
      localStorage.removeItem('app_lock_pin');
      document.documentElement.className = 'text-base';

      if (session?.userId) {
        await db.users.update(session.userId, {
          phone: undefined,
          email: undefined,
        });
        setProfilePhone('');
        setProfileEmail('');
      }

      setDangerAction(null);
      setDangerConfirmText('');
      setDangerFeedback('Your personal account preferences and contact details have been reset cleanly. School records were not affected.');
    } catch {
      setDangerError('Could not reset your personal account right now. Please try again.');
    } finally {
      setDangerBusy(false);
    }
  };

  const openDangerModal = (action: 'reset' | 'delete' | 'clean') => {
    setDangerAction(action);
    setDangerConfirmText('');
    setDangerError('');
    setDangerFeedback('');
  };

  const handleConfirmCleanOldSchools = async () => {
    if (dangerConfirmText.trim().toUpperCase() !== 'CLEAN') {
      setDangerError('Please type CLEAN in capital letters to confirm removing previous/demo schools.');
      return;
    }
    setDangerBusy(true);
    setDangerError('');
    try {
      await wipeOtherSchoolsLocalData(activeSchoolId, session?.userId);
      setDangerAction(null);
      setDangerConfirmText('');
      setDangerFeedback(`All previous/demo schools and accounts have been wiped from this device. Only "${activeSchoolId}" remains.`);
    } catch {
      setDangerError('Could not clean old schools right now. Please try again.');
    } finally {
      setDangerBusy(false);
    }
  };

  const handleConfirmResetAccount = async () => {
    if (dangerConfirmText.trim().toUpperCase() !== 'RESET') {
      setDangerError('Please type RESET in capital letters to confirm wiping your school data.');
      return;
    }

    setDangerBusy(true);
    setDangerError('');
    try {
      const targetSchool = activeSchoolId;
      await db.transaction(
        'rw',
        [
          db.students,
          db.classes,
          db.fees,
          db.paymentProofs,
          db.notices,
          db.staff,
          db.attendance,
          db.calendarEvents,
          db.auditLogs,
        ],
        async () => {
          const delSchoolRows = async (table: any) => {
            const rows = await table.toArray();
            const keys = rows
              .filter((r: any) => (r.schoolId || 'comfort-academy') === targetSchool && r.id !== undefined)
              .map((r: any) => r.id);
            if (keys.length > 0) await table.bulkDelete(keys);
          };

          await delSchoolRows(db.students);
          await delSchoolRows(db.classes);
          await delSchoolRows(db.fees);
          await delSchoolRows(db.paymentProofs);
          await delSchoolRows(db.notices);
          await delSchoolRows(db.staff);
          await delSchoolRows(db.attendance);
          await delSchoolRows(db.calendarEvents);
          await delSchoolRows(db.auditLogs);

          await db.auditLogs.add({
            timestamp: new Date().toISOString(),
            actorId: session?.userId || 'system',
            actorName: session?.fullName || 'Administrator',
            schoolId: targetSchool,
            action: 'ACCOUNT_DATA_RESET',
            details: `Reset all operational school records for "${targetSchool}".`,
          });
        }
      );

      setDangerAction(null);
      setDangerConfirmText('');
      setDangerFeedback('All school operational records have been wiped cleanly. Your account login remains active.');
    } catch {
      setDangerError('Could not reset account data. Please try again.');
    } finally {
      setDangerBusy(false);
    }
  };

  const handleConfirmDeleteAccount = async () => {
    if (dangerConfirmText.trim().toUpperCase() !== 'DELETE') {
      setDangerError('Please type DELETE in capital letters to confirm deleting your account.');
      return;
    }

    setDangerBusy(true);
    setDangerError('');
    try {
      if (session?.userId) {
        const currentUser = await db.users.get(session.userId);
        if (currentUser) {
          await db.auditLogs.add({
            timestamp: new Date().toISOString(),
            actorId: currentUser.id,
            actorName: currentUser.fullName,
            schoolId: currentUser.schoolId || activeSchoolId,
            action: 'USER_ACCOUNT_SELF_DELETED',
            details: `Account "${currentUser.username}" (${currentUser.role}) was permanently deleted by the user.`,
          });
          await db.users.delete(currentUser.id);
        }
      }

      setCurrentSession(null);
      setDangerAction(null);
      setDangerConfirmText('');
      if (onSignOut) {
        onSignOut();
      } else {
        window.location.reload();
      }
    } catch {
      setDangerError('Could not delete account right now. Please try again.');
      setDangerBusy(false);
    }
  };

  const handleChange = (key: keyof AppSettings, value: string | number) => {
    setSettings(prev => ({ ...prev, [key]: value }));
  };

  const startSetup = () => {
    setShowLockSetup(true);
    setSetupStep(1);
    setPinEntry('');
    setPinConfirm('');
    setLockError('');
  };

  const handlePinInput = (val: string) => {
    const onlyNums = val.replace(/\D/g, '').slice(0, 4);
    if (setupStep === 1) {
      setPinEntry(onlyNums);
      setLockError('');
    } else {
      setPinConfirm(onlyNums);
      setLockError('');
    }
  };

  const proceedToConfirm = () => {
    if (pinEntry.length !== 4) {
      setLockError('PIN must be exactly 4 digits.');
      return;
    }
    setLockError('');
    setSetupStep(2);
  };

  const completeSetup = () => {
    if (pinConfirm.length !== 4) {
      setLockError('PIN must be exactly 4 digits.');
      return;
    }
    if (pinEntry !== pinConfirm) {
      setLockError('PIN codes do not match, please try again.');
      return;
    }
    
    // Configured
    localStorage.setItem('app_lock_enabled', 'true');
    localStorage.setItem('app_lock_pin', pinEntry);
    setAppLockEnabled(true);
    setShowLockSetup(false);
    setSettingsNotice({
      type: 'ok',
      text: 'Security App Lock has been activated and is now safeguarding this browser.',
    });
  };

  const deactivateLock = () => {
    const actualPIN = localStorage.getItem('app_lock_pin') || '';
    if (deactivatePin === actualPIN) {
      localStorage.setItem('app_lock_enabled', 'false');
      localStorage.removeItem('app_lock_pin');
      setAppLockEnabled(false);
      setShowDeactivate(false);
      setDeactivatePin('');
      setDeactivateErr('');
      setSettingsNotice({ type: 'ok', text: 'Security App Lock deactivated successfully.' });
    } else {
      setDeactivateErr('Incorrect PIN entered. Deactivation failed.');
    }
  };

  const handleRestore = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPendingRestoreFile(file);
    e.target.value = '';
  };

  const confirmRestoreBackup = async () => {
    if (!pendingRestoreFile) return;
    setIsRestoring(true);
    try {
      await restoreData(pendingRestoreFile);
      setPendingRestoreFile(null);
      setSettingsNotice({ type: 'ok', text: 'Data restored successfully. Reloading to apply...' });
      setTimeout(() => window.location.reload(), 800);
    } catch {
      setSettingsNotice({ type: 'err', text: 'Failed to restore data. Please ensure the backup file is valid.' });
    } finally {
      setIsRestoring(false);
    }
  };

  const handleCSVImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsImportingCSV(true);
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: async (results) => {
        try {
          const insertedRecords = [];
          for (const row of results.data as any[]) {
            if (row.fullName && row.nationalId) {
              const newStudent = {
                schoolId: activeSchoolId,
                fullName: row.fullName,
                nationalId: String(row.nationalId),
                dob: row.dob || 'Unknown',
                gender: ['Male', 'Female', 'Other'].includes(row.gender) ? row.gender : 'Other',
                physicalAddress: row.physicalAddress || 'Not Provided',
                profilePhoto: '',
                guardianData: row.guardianName ? [{
                  name: row.guardianName,
                  relation: row.guardianRelation || 'Unknown',
                  contact: row.guardianContact || 'Unknown',
                  address: row.guardianAddress || 'Unknown'
                }] : [],
                schoolData: {
                  assignedSubjects: []
                }
              };
              insertedRecords.push(newStudent);
            }
          }

          if (insertedRecords.length > 0) {
            await db.students.bulkAdd(insertedRecords as any);
            setSettingsNotice({
              type: 'ok',
              text: `Success! Imported ${insertedRecords.length} student records from CSV.`,
            });
          } else {
            setSettingsNotice({
              type: 'err',
              text: 'No valid student records found in the CSV. Make sure you have "fullName" and "nationalId" columns.',
            });
          }
        } catch (err) {
          console.error(err);
          setSettingsNotice({ type: 'err', text: 'Error importing CSV. Ensure the format is correct.' });
        } finally {
          setIsImportingCSV(false);
        }
      },
      error: () => {
        setSettingsNotice({ type: 'err', text: 'Failed to parse CSV file.' });
        setIsImportingCSV(false);
      }
    });

    e.target.value = '';
  };

  const handleRevokeSession = async (sessionId: string) => {
    if (isOffline) return;
    setSessionActionBusy(sessionId);
    setSessionsError('');
    setSessionsMsg('');
    try {
      const res = await apiFetch(`/api/auth/sessions/${encodeURIComponent(sessionId)}/revoke`, {
        method: 'POST',
      });
      if (!res.ok) {
        setSessionsError(res.error || 'Failed to revoke session.');
        return;
      }
      setSessionsMsg('Device session signed out remotely.');
      await loadActiveSessions();
    } finally {
      setSessionActionBusy(null);
    }
  };

  const handleRevokeOtherSessions = async () => {
    if (isOffline) return;
    setSessionActionBusy('others');
    setSessionsError('');
    setSessionsMsg('');
    try {
      const res = await apiFetch('/api/auth/sessions/revoke-others', {
        method: 'POST',
      });
      if (!res.ok) {
        setSessionsError(res.error || 'Failed to sign out other devices.');
        return;
      }
      setSessionsMsg('All other active devices have been signed out remotely.');
      await loadActiveSessions();
    } finally {
      setSessionActionBusy(null);
    }
  };

  const handleVerifySecondStep = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isOffline || !secondStepCode.trim()) return;
    setSecondStepBusy(true);
    setSecondStepMsg(null);
    try {
      const res = await apiFetch<{ mfaVerified?: boolean }>('/api/auth/second-step', {
        method: 'POST',
        body: { code: secondStepCode.trim() },
      });
      if (!res.ok) {
        setSecondStepMsg({ type: 'err', text: res.error || 'Second-step verification failed.' });
        return;
      }
      setMfaVerifiedState(true);
      if (session) {
        setCurrentSession({ ...session, mfaVerified: true });
      }
      setSecondStepCode('');
      setSecondStepMsg({ type: 'ok', text: 'Second-step verification confirmed for this session.' });
      await loadActiveSessions();
    } finally {
      setSecondStepBusy(false);
    }
  };

  const renderSecuritySessionsCard = () => (
    <section className="glass-card space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 dark:border-cyan-900/30 pb-3">
        <div className="flex items-center gap-2.5">
          <Monitor className="w-5 h-5 text-primary" />
          <div>
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">
              Active Sessions &amp; Second-Step Verification
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Online-only account security controls. Sign out lost or shared devices remotely.
            </p>
          </div>
        </div>
        {isOffline ? (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-xs font-bold">
            <WifiOff className="w-3.5 h-3.5" /> Needs internet
          </span>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={sessionsLoading}
              onClick={() => void loadActiveSessions()}
              className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-bold hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              {sessionsLoading ? 'Refreshing...' : 'Refresh Sessions'}
            </button>
            <button
              type="button"
              disabled={sessionActionBusy === 'others' || activeSessions.filter((s) => !s.isCurrent).length === 0}
              onClick={() => void handleRevokeOtherSessions()}
              className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-bold hover:bg-rose-700 disabled:opacity-50 cursor-pointer flex items-center gap-1"
            >
              <LogOut className="w-3.5 h-3.5" /> Sign Out Other Devices
            </button>
          </div>
        )}
      </div>

      {/* Second-step verification status */}
      <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-primary" />
            <span className="text-sm font-bold text-[#111111] dark:text-white">
              Second-Step Sign-In Verification
            </span>
          </div>
          <span
            className={`text-xs font-extrabold px-2.5 py-0.5 rounded-full ${
              mfaVerifiedState
                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
            }`}
          >
            {mfaVerifiedState ? 'Verified' : 'Standard Session'}
          </span>
        </div>
        {!mfaVerifiedState && (
          <form onSubmit={handleVerifySecondStep} className="flex flex-col sm:flex-row gap-2">
            <input
              type="password"
              disabled={isOffline || secondStepBusy}
              value={secondStepCode}
              onChange={(e) => setSecondStepCode(e.target.value)}
              placeholder={isOffline ? 'Needs internet' : 'Enter verification PIN / backup code'}
              className="input-field text-xs flex-1"
            />
            <button
              type="submit"
              disabled={isOffline || secondStepBusy || !secondStepCode.trim()}
              className="px-4 py-2 rounded-xl bg-primary text-white text-xs font-bold disabled:opacity-50 cursor-pointer shrink-0"
            >
              {isOffline ? 'Needs internet' : secondStepBusy ? 'Verifying...' : 'Verify Second Step'}
            </button>
          </form>
        )}
        {secondStepMsg && (
          <p className={`text-xs font-bold ${secondStepMsg.type === 'ok' ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
            {secondStepMsg.text}
          </p>
        )}
      </div>

      {sessionsError && <p className="text-xs font-bold text-rose-600 dark:text-rose-400">{sessionsError}</p>}
      {sessionsMsg && <p className="text-xs font-bold text-emerald-700 dark:text-emerald-400">{sessionsMsg}</p>}

      {activeSessions.length > 0 && (
        <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          {activeSessions.map((s) => (
            <div key={s.id} className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-slate-900">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-extrabold text-[#111111] dark:text-white truncate max-w-[320px]">
                    {s.userAgent || 'Browser / PWA Device'}
                  </span>
                  {s.isCurrent && (
                    <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[10px] font-black">
                      This Device
                    </span>
                  )}
                  {s.mfaVerified && (
                    <span className="px-2 py-0.5 rounded bg-blue-100 text-blue-800 dark:bg-blue-500/20 dark:text-blue-300 text-[10px] font-bold">
                      2FA
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  IP: {s.ipAddress || 'unknown'} &middot; Signed in {new Date(s.createdAt).toLocaleString()} &middot; Expires {new Date(s.expiresAt).toLocaleDateString()}
                </p>
              </div>
              {!s.isCurrent && (
                <button
                  type="button"
                  disabled={isOffline || sessionActionBusy === s.id}
                  onClick={() => void handleRevokeSession(s.id)}
                  className="px-3 py-1.5 rounded-lg border border-rose-300 dark:border-rose-700 text-rose-700 dark:text-rose-300 text-xs font-bold hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {isOffline ? 'Needs internet' : sessionActionBusy === s.id ? 'Revoking...' : 'Remote Sign Out'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );

  if (isLimitedUser) {
    return (
      <div className="max-w-3xl space-y-6 pb-12">
        <div>
          <h2 className="text-2xl sm:text-3xl font-black text-[#111111] dark:text-white tracking-tight">
            Account Settings
          </h2>
          <p className="text-base text-slate-600 dark:text-slate-300 mt-1">
            Manage your personal profile, export your account backup, or reset your personal preferences.
          </p>
        </div>

        {/* Personal Account Profile */}
        <section className="glass-card space-y-5">
          <div className="flex items-center gap-3 border-b border-gray-100 dark:border-cyan-900/30 pb-3">
            <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <UserCircle className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-lg font-black text-[#111111] dark:text-white">Personal Account Profile</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Username: <strong className="font-mono text-[#111111] dark:text-slate-200">@{session?.username}</strong> &bull; School: <strong className="font-mono text-[#111111] dark:text-slate-200">{activeSchoolId}</strong>
              </p>
            </div>
          </div>

          {profileError && (
            <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-800 text-sm font-bold text-red-700 dark:text-red-300">
              {profileError}
            </div>
          )}
          {profileSaved && (
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-300 dark:border-emerald-500/30 text-sm font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4" />
              <span>Your personal profile has been updated.</span>
            </div>
          )}

          <form onSubmit={handleSaveStudentProfile} className="space-y-4">
            <div>
              <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1.5">
                Full Name
              </label>
              <input
                type="text"
                required
                value={profileFullName}
                onChange={(e) => setProfileFullName(e.target.value)}
                className="input-field min-h-[48px] text-base"
                placeholder="Your full name"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1.5">
                  Phone Number (Optional)
                </label>
                <input
                  type="tel"
                  value={profilePhone}
                  onChange={(e) => setProfilePhone(e.target.value)}
                  className="input-field min-h-[48px] text-base"
                  placeholder="+263..."
                />
              </div>
              <div>
                <label className="block text-sm font-bold text-[#111111] dark:text-slate-200 mb-1.5">
                  Email Address (Optional)
                </label>
                <input
                  type="email"
                  value={profileEmail}
                  onChange={(e) => setProfileEmail(e.target.value)}
                  className="input-field min-h-[48px] text-base"
                  placeholder="you@example.com"
                />
              </div>
            </div>

            <button
              type="submit"
              className="min-h-[48px] px-6 rounded-xl bg-primary text-white font-extrabold text-base hover:opacity-95 transition-opacity flex items-center justify-center gap-2 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              <span>Save Profile</span>
            </button>
          </form>
        </section>

        {/* Personal Backup */}
        <section className="glass-card space-y-4">
          <div className="border-b border-gray-100 dark:border-cyan-900/30 pb-2">
            <h3 className="text-lg font-black text-[#111111] dark:text-white">Personal Data Backup</h3>
          </div>
          <p className="text-sm sm:text-base text-slate-600 dark:text-slate-300">
            Download a personal backup copy of your account profile and linked student record as a JSON file.
          </p>
          {studentBackupDone && (
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-300 dark:border-emerald-500/30 text-sm font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4" />
              <span>Personal backup downloaded successfully.</span>
            </div>
          )}
          <button
            type="button"
            onClick={() => void handleStudentPersonalBackup()}
            className="min-h-[48px] px-5 py-3 bg-primary text-white font-extrabold rounded-xl hover:opacity-95 transition-opacity flex items-center justify-center gap-2 text-base cursor-pointer"
          >
            <Download className="w-5 h-5" />
            <span>Export My Backup (JSON)</span>
          </button>
        </section>

        {/* Active Sessions & Remote Sign-Out */}
        {renderSecuritySessionsCard()}

        {/* Reset Account */}
        <section className="rounded-3xl border-2 border-red-300 dark:border-red-800/70 bg-red-50/60 dark:bg-red-950/20 p-5 sm:p-6 space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-400 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-lg font-black text-red-800 dark:text-red-300">Reset Account</h3>
              <p className="text-sm text-red-900/80 dark:text-red-200/80 mt-1">
                Resets your personal app preferences, local lock, and saved contact details on this device. This does not change school records or your login username.
              </p>
            </div>
          </div>

          {dangerFeedback && (
            <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-300 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300 text-sm font-bold">
              {dangerFeedback}
            </div>
          )}

          <button
            type="button"
            onClick={() => openDangerModal('reset')}
            className="min-h-[48px] px-5 py-3 rounded-xl bg-red-600 hover:bg-red-700 text-white font-extrabold text-base flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <RotateCcw className="w-5 h-5" />
            <span>Reset Account</span>
          </button>
        </section>

        {dangerAction === 'reset' && (
          <div
            className="fixed inset-0 bg-black/70 z-[80] flex items-center justify-center p-3 overflow-hidden backdrop-blur-xs"
            onClick={() => !dangerBusy && setDangerAction(null)}
          >
            <div
              className="bg-white dark:bg-slate-900 border-2 border-red-600 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-5"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <div className="w-11 h-11 rounded-2xl bg-red-100 dark:bg-red-950 text-red-600 dark:text-red-400 flex items-center justify-center shrink-0">
                    <AlertTriangle className="w-6 h-6" />
                  </div>
                  <div>
                    <h3 className="text-xl font-black text-red-700 dark:text-red-400">Confirm Account Reset</h3>
                    <p className="text-sm text-slate-700 dark:text-slate-200 mt-1">
                      This will clear your personal app preferences and optional contact details saved on this device.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={dangerBusy}
                  onClick={() => setDangerAction(null)}
                  className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 cursor-pointer shrink-0"
                  aria-label="Close confirmation"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/60 border border-red-300 dark:border-red-800 space-y-2">
                <label className="block text-sm font-black text-red-800 dark:text-red-200">
                  Type <span className="font-mono underline">RESET</span> below to confirm:
                </label>
                <input
                  type="text"
                  autoComplete="off"
                  value={dangerConfirmText}
                  onChange={(e) => {
                    setDangerConfirmText(e.target.value);
                    setDangerError('');
                  }}
                  placeholder="RESET"
                  className="w-full min-h-[48px] px-4 rounded-xl border-2 border-red-400 dark:border-red-700 bg-white dark:bg-slate-950 text-base font-mono font-black tracking-widest text-[#111111] dark:text-white focus:outline-none focus:ring-2 focus:ring-red-500"
                />
              </div>

              {dangerError && (
                <p className="text-sm font-bold text-red-700 dark:text-red-300">{dangerError}</p>
              )}

              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  type="button"
                  disabled={dangerBusy}
                  onClick={() => void handleStudentResetAccount()}
                  className="flex-1 min-h-[48px] px-5 py-3 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white font-extrabold text-base cursor-pointer"
                >
                  {dangerBusy ? 'Resetting...' : 'Yes, Reset My Account'}
                </button>
                <button
                  type="button"
                  disabled={dangerBusy}
                  onClick={() => setDangerAction(null)}
                  className="min-h-[48px] px-5 py-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-[#111111] dark:text-white font-bold text-base cursor-pointer"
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

  return (
    <div className={`${isAdmin && activeSettingsTab === 'users' ? 'max-w-6xl' : 'max-w-4xl'} space-y-8 pb-12`}>
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h2 className="text-2xl sm:text-3xl font-black text-[#111111] dark:text-white tracking-tight">System Settings</h2>
          <p className="text-base text-slate-600 dark:text-slate-300 mt-1">
            {isAdmin
              ? 'Configure your registered school profile, personal account, user accounts, fee structure, start time, security, and backups.'
              : 'Configure your personal account, preferences, security, and backups.'}
          </p>
        </div>

        {isAdmin && (
          <div className="inline-flex p-1 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0 self-start sm:self-auto">
            <button
              type="button"
              onClick={() => setActiveSettingsTab('general')}
              className={`px-4 py-2 rounded-lg text-sm font-bold transition-colors cursor-pointer ${
                activeSettingsTab === 'general'
                  ? 'bg-white dark:bg-slate-900 text-primary dark:text-cyan-400 shadow-xs'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              School &amp; Profile
            </button>
            <button
              type="button"
              onClick={() => setActiveSettingsTab('users')}
              className={`px-4 py-2 rounded-lg text-sm font-bold transition-colors flex items-center gap-1.5 cursor-pointer ${
                activeSettingsTab === 'users'
                  ? 'bg-white dark:bg-slate-900 text-primary dark:text-cyan-400 shadow-xs'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Users className="w-4 h-4" />
              User Accounts
            </button>
          </div>
        )}
      </div>

      {isAdmin && activeSettingsTab === 'users' ? (
        <UserManagement />
      ) : (
        <>

      {needsOnboarding && (
        <div className="p-4 sm:p-5 rounded-2xl bg-blue-50 dark:bg-cyan-500/10 border-2 border-primary/40 text-sm sm:text-base text-[#111111] dark:text-cyan-100 font-semibold">
          Welcome! Please review and finish setting up your <strong>school branding &amp; contacts</strong>, <strong>standard fee settings</strong>, <strong>school start time</strong>, and your <strong>personal profile &amp; photo</strong> below, then click <strong>Save School &amp; Profile</strong>.
        </div>
      )}

      {schoolSaveStatus && (
        <div className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-300 dark:border-emerald-500/30 text-sm font-bold text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-5 h-5" />
          <span>{schoolSaveStatus}</span>
        </div>
      )}

      {/* Personal Profile & Photo (Admin / Staff) */}
      <section className="glass-card space-y-5">
        <div className="flex items-center gap-3 border-b border-gray-100 dark:border-cyan-900/30 pb-2">
          <UserCircle className="w-6 h-6 text-primary" />
          <h3 className="text-lg font-bold text-gray-900 dark:text-white">Your Personal Profile &amp; Photo</h3>
        </div>
        <div className="flex flex-col sm:flex-row gap-5 items-start sm:items-center">
          <div className="relative w-20 h-20 rounded-2xl bg-primary/10 border-2 border-primary/20 overflow-hidden flex items-center justify-center shrink-0">
            {profilePhoto ? (
              <img src={profilePhoto} alt="Profile" className="w-full h-full object-cover" />
            ) : (
              <span className="text-2xl font-black text-primary">{(profileFullName || session?.username || 'A').charAt(0).toUpperCase()}</span>
            )}
            <label className="absolute inset-0 bg-black/40 opacity-0 hover:opacity-100 flex items-center justify-center cursor-pointer transition-opacity">
              <Camera className="w-6 h-6 text-white" />
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    const dataUrl = await compressImageToDataUrl(file, { maxDimension: 512, targetMaxBytes: 90 * 1024 });
                    setProfilePhoto(dataUrl);
                  }
                }}
              />
            </label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 flex-1 w-full">
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">Full Name</label>
              <input type="text" value={profileFullName} onChange={(e) => setProfileFullName(e.target.value)} className="input-field" />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">Personal Phone</label>
              <input type="tel" value={profilePhone} onChange={(e) => setProfilePhone(e.target.value)} className="input-field" placeholder="+263..." />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">Personal Email</label>
              <input type="email" value={profileEmail} onChange={(e) => setProfileEmail(e.target.value)} className="input-field" placeholder="you@school.edu" />
            </div>
          </div>
        </div>
      </section>

      <section className="glass-card space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 dark:border-cyan-900/30 pb-2">
          <h3 className="text-lg font-bold text-gray-900 dark:text-white">School Profile &amp; Branding</h3>
          <span className="text-xs font-mono font-bold px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
            School Code: {activeSchoolId}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">School Name</label>
            <input 
              type="text" 
              value={settings.schoolName}
              onChange={e => handleChange('schoolName', e.target.value)}
              className="input-field" 
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">School Motto</label>
            <input 
              type="text" 
              value={settings.schoolMotto}
              onChange={e => handleChange('schoolMotto', e.target.value)}
              className="input-field" 
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Contact Email</label>
            <input 
              type="text" 
              value={settings.schoolContact}
              onChange={e => handleChange('schoolContact', e.target.value)}
              className="input-field" 
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Contact Phone Number</label>
            <input 
              type="text" 
              value={settings.schoolPhone || ''}
              onChange={e => handleChange('schoolPhone', e.target.value)}
              className="input-field" 
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Physical Address</label>
            <textarea 
              value={settings.schoolAddress || ''}
              onChange={e => handleChange('schoolAddress', e.target.value)}
              className="input-field"
              rows={2}
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Theme Color</label>
            <div className="flex items-center gap-3">
              <input 
                type="color" 
                value={settings.themeColor}
                onChange={e => handleChange('themeColor', e.target.value)}
                className="h-10 w-14 p-1 border border-gray-300 dark:border-cyan-900/50 rounded cursor-pointer shrink-0 bg-transparent" 
              />
              <span className="text-sm font-mono text-gray-500 uppercase">{settings.themeColor}</span>
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">School Logo</label>
            <div className="flex items-center gap-4">
              {settings.schoolLogo ? (
                <img src={settings.schoolLogo} alt="Logo" className="h-10 w-10 object-contain border dark:border-cyan-900/50 rounded shrink-0 bg-gray-50 dark:bg-slate-900/50" />
              ) : (
                <div className="h-10 w-10 bg-gray-50 dark:bg-slate-900/50 border border-gray-200 dark:border-cyan-900/50 rounded flex items-center justify-center shrink-0">
                  <span className="text-[10px] text-gray-400 font-medium">No Logo</span>
                </div>
              )}
              <div className="relative overflow-hidden w-full max-w-[200px]">
                <input 
                  type="file" 
                  accept="image/*"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                      const dataUrl = await compressImageToDataUrl(file, { maxDimension: 512, targetMaxBytes: 90 * 1024 });
                      handleChange('schoolLogo', dataUrl);
                    }
                  }}
                  className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                />
                <button type="button" className="w-full text-center px-4 py-2 border border-gray-300 dark:border-cyan-900/50 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-55 dark:hover:bg-slate-800 transition-colors">
                  Upload Image
                </button>
              </div>
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">School Website</label>
            <input
              type="text"
              value={settings.schoolWebsite || ''}
              onChange={(e) => handleChange('schoolWebsite', e.target.value)}
              className="input-field"
              placeholder="https://yourschool.ac.zw"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">Currency</label>
            <input
              type="text"
              value={settings.currency || 'USD'}
              onChange={(e) => handleChange('currency', e.target.value.toUpperCase())}
              className="input-field font-mono uppercase"
              placeholder="USD"
            />
          </div>
        </div>

        {/* Fees & Attendance Timing Configuration */}
        <div className="pt-4 border-t border-gray-100 dark:border-cyan-900/30 grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="flex items-center gap-1.5 text-sm font-bold text-gray-700 dark:text-slate-200 mb-1">
              <Clock className="w-4 h-4 text-primary" /> School Start Time
            </label>
            <input
              type="time"
              value={settings.schoolStartTime || '07:30'}
              onChange={(e) => handleChange('schoolStartTime', e.target.value)}
              className="input-field font-mono"
            />
            <p className="text-[11px] text-slate-500 mt-1">Card scans after this time are automatically marked Late.</p>
          </div>
          <div>
            <label className="flex items-center gap-1.5 text-sm font-bold text-gray-700 dark:text-slate-200 mb-1">
              <Banknote className="w-4 h-4 text-emerald-600" /> Fee Billing Period
            </label>
            <select
              value={settings.feePeriod || 'Term'}
              onChange={(e) => handleChange('feePeriod', e.target.value)}
              className="input-field font-bold"
            >
              <option value="Term">Per Term</option>
              <option value="Month">Per Month</option>
            </select>
          </div>
          <div>
            <label className="block text-sm font-bold text-gray-700 dark:text-slate-200 mb-1">
              Standard Fee Amount ({settings.currency || 'USD'})
            </label>
            <input
              type="number"
              min={0}
              step="0.01"
              value={settings.standardFeeAmount ?? 450}
              onChange={(e) => handleChange('standardFeeAmount', parseFloat(e.target.value) || 0)}
              className="input-field font-bold"
            />
            <p className="text-[11px] text-slate-500 mt-1">Payments below this are auto-flagged as Part Paid.</p>
          </div>
        </div>

        <div className="flex justify-end pt-2">
          <button
            type="button"
            disabled={schoolSaving}
            onClick={() => void handleSaveSchoolAndProfile()}
            className="min-h-[48px] px-6 rounded-xl bg-primary text-white font-extrabold text-base hover:opacity-95 disabled:opacity-60 flex items-center gap-2 cursor-pointer shadow-sm"
          >
            <Save className="w-5 h-5" />
            <span>{schoolSaving ? 'Saving...' : 'Save School & Profile'}</span>
          </button>
        </div>
      </section>

      <section className="glass-card space-y-6">
        <h3 className="text-lg font-bold text-gray-900 border-b border-gray-100 dark:border-cyan-900/30 pb-2">System Mode</h3>
        <p className="text-sm text-gray-650">
          Toggle the structural logic of the system. 
          <br/>- <strong>Primary Mode:</strong> Emphasizes Class Teachers.
          <br/>- <strong>Secondary Mode:</strong> Emphasizes Subject Teachers.
          <br/>- <strong>Tertiary Mode:</strong> Emphasizes Subject Majors and Professional Courses.
        </p>
        <div className="flex flex-col md:flex-row gap-4">
          <label className={`flex items-center gap-2 cursor-pointer p-4 border rounded-lg flex-1 relative transition-colors ${settings.systemMode === 'Primary' ? 'border-primary bg-primary/5 dark:bg-primary/10' : 'border-gray-200 dark:border-cyan-900/30'}`}>
            <input 
              type="radio" 
              name="systemMode" 
              value="Primary"
              checked={settings.systemMode === 'Primary'}
              onChange={() => handleChange('systemMode', 'Primary')}
              className="mt-0.5 text-primary focus:ring-primary h-4 w-4"
            />
            <span className={`font-medium ${settings.systemMode === 'Primary' ? 'text-gray-900' : 'text-gray-500'}`}>Primary School</span>
          </label>
          <label className={`flex items-center gap-2 cursor-pointer p-4 border rounded-lg flex-1 relative transition-colors ${settings.systemMode === 'Secondary' ? 'border-primary bg-primary/5 dark:bg-primary/10' : 'border-gray-200 dark:border-cyan-900/30'}`}>
            <input 
              type="radio" 
              name="systemMode" 
              value="Secondary"
              checked={settings.systemMode === 'Secondary'}
              onChange={() => handleChange('systemMode', 'Secondary')}
              className="mt-0.5 text-primary focus:ring-primary h-4 w-4"
            />
             <span className={`font-medium ${settings.systemMode === 'Secondary' ? 'text-gray-900' : 'text-gray-500'}`}>Secondary School</span>
          </label>
          <label className={`flex items-center gap-2 cursor-pointer p-4 border rounded-lg flex-1 relative transition-colors ${settings.systemMode === 'Tertiary' ? 'border-primary bg-primary/5 dark:bg-primary/10' : 'border-gray-200 dark:border-cyan-900/30'}`}>
            <input 
              type="radio" 
              name="systemMode" 
              value="Tertiary"
              checked={settings.systemMode === 'Tertiary'}
              onChange={() => handleChange('systemMode', 'Tertiary')}
              className="mt-0.5 text-primary focus:ring-primary h-4 w-4"
            />
             <span className={`font-medium ${settings.systemMode === 'Tertiary' ? 'text-gray-900' : 'text-gray-500'}`}>Tertiary Education</span>
          </label>
        </div>
      </section>

      {/* App Interface Lock configuration section */}
      <section className="glass-card space-y-6">
        <div className="flex items-center justify-between border-b border-gray-100 dark:border-cyan-900/30 pb-2">
          <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
            <Lock className="w-5 h-5 text-primary" /> App & Interface Lock
          </h3>
          <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${appLockEnabled ? 'bg-emerald-100 dark:bg-emerald-500/10 text-emerald-800 dark:text-emerald-400' : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400'}`}>
            {appLockEnabled ? 'PROTECTION ON' : 'PROTECTION OFF'}
          </span>
        </div>

        <p className="text-sm text-gray-650 leading-relaxed">
          Restrict access to the school administration panels. When active, typing a 4-digit security PIN is required whenever the app is restarted, the device screen sleeps, or the app receives no interaction for 5 minutes.
        </p>

        {!appLockEnabled ? (
          <div>
            {!showLockSetup ? (
              <button 
                onClick={startSetup}
                className="px-5 py-2.5 bg-primary text-white font-bold rounded-lg hover:bg-primary/95 transition-all text-sm flex items-center gap-2 shadow-sm cursor-pointer"
              >
                <ShieldCheck className="w-4 h-4" />
                Setup App Security Lock
              </button>
            ) : (
              <div className="p-5 border border-primary/20 bg-primary/5 dark:bg-primary/5 rounded-xl space-y-4">
                <div className="flex justify-between items-center border-b border-primary/10 pb-2">
                  <h4 className="text-sm font-extrabold text-primary">
                    App Lock Configuration Wizard &mdash; Step {setupStep} of 2
                  </h4>
                  <button 
                    onClick={() => setShowLockSetup(false)} 
                    className="text-gray-400 hover:text-gray-600 text-xs font-semibold"
                  >
                    Cancel
                  </button>
                </div>

                {setupStep === 1 ? (
                  <div className="space-y-3">
                    <p className="text-xs text-gray-500 font-medium">Please enter a new 4-digit PIN number. Real-time key presses are hidden securely.</p>
                    <div className="flex gap-2 justify-center py-2">
                      {[0, 1, 2, 3].map(idx => (
                        <div key={idx} className={`w-3.5 h-3.5 rounded-full border-2 ${pinEntry.length <= idx ? 'border-primary/30 bg-transparent' : 'border-primary bg-primary'}`}></div>
                      ))}
                    </div>
                    <div className="max-w-[200px] mx-auto">
                      <input 
                        type="password" 
                        maxLength={4} 
                        value={pinEntry}
                        onChange={e => handlePinInput(e.target.value)}
                        className="input-field text-center text-lg font-bold tracking-widest bg-transparent"
                        placeholder="••••"
                      />
                    </div>
                    {lockError && <p className="text-xs text-rose-500 text-center font-bold">{lockError}</p>}
                    <div className="flex justify-end pt-2">
                      <button 
                        onClick={proceedToConfirm}
                        disabled={pinEntry.length !== 4}
                        className="px-4 py-2 bg-primary text-white rounded-lg text-xs font-bold hover:bg-primary/90 disabled:opacity-50"
                      >
                        Proceed to Confirm
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <p className="text-xs text-gray-500 font-medium">Please type your 4-digit PIN again to confirm correct setup:</p>
                    <div className="flex gap-2 justify-center py-2">
                      {[0, 1, 2, 3].map(idx => (
                        <div key={idx} className={`w-3.5 h-3.5 rounded-full border-2 ${pinConfirm.length <= idx ? 'border-primary/30 bg-transparent' : 'border-primary bg-primary'}`}></div>
                      ))}
                    </div>
                    <div className="max-w-[200px] mx-auto">
                      <input 
                        type="password" 
                        maxLength={4} 
                        value={pinConfirm}
                        onChange={e => handlePinInput(e.target.value)}
                        className="input-field text-center text-lg font-bold tracking-widest bg-transparent"
                        placeholder="••••"
                      />
                    </div>
                    {lockError && <p className="text-xs text-rose-500 text-center font-bold">{lockError}</p>}
                    <div className="flex justify-between pt-2">
                      <button 
                        onClick={() => setSetupStep(1)}
                        className="px-3 py-2 border rounded-lg text-xs font-semibold text-gray-600 hover:bg-gray-100"
                      >
                        Back
                      </button>
                      <button 
                        onClick={completeSetup}
                        disabled={pinConfirm.length !== 4}
                        className="px-4 py-2 bg-emerald-500 text-white rounded-lg text-xs font-bold hover:bg-emerald-600 disabled:opacity-50"
                      >
                        Complete Setup
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <div>
            {!showDeactivate ? (
              <button 
                onClick={() => { setShowDeactivate(true); setDeactivatePin(''); setDeactivateErr(''); }}
                className="px-5 py-2.5 bg-rose-50 dark:bg-rose-950/20 text-red-650 dark:text-red-400 font-bold border border-red-200 dark:border-red-900/30 rounded-lg hover:bg-red-600 hover:text-white dark:hover:bg-red-600/90 transition-all text-sm flex items-center gap-2 cursor-pointer shadow-sm"
              >
                <Unlock className="w-4 h-4" />
                Deactivate Protected App Lock
              </button>
            ) : (
              <div className="p-5 border border-red-200 dark:border-red-900/20 bg-rose-500/5 rounded-xl space-y-4 max-w-sm">
                <h4 className="text-sm font-extrabold text-red-500 flex items-center gap-1.5 border-b border-rose-500/10 pb-2">
                  Verify current PIN code
                </h4>
                <div className="space-y-3">
                  <p className="text-xs text-gray-500 font-medium">Please type your current 4-digit PIN to safely deactivate protection:</p>
                  <input 
                    type="password" 
                    maxLength={4} 
                    value={deactivatePin}
                    onChange={e => {
                      setDeactivatePin(e.target.value.replace(/\D/g, '').slice(0, 4));
                      setDeactivateErr('');
                    }}
                    className="input-field text-center text-lg font-bold tracking-widest bg-transparent"
                    placeholder="••••"
                  />
                  {deactivateErr && <p className="text-xs text-rose-500 font-bold text-center">{deactivateErr}</p>}
                  <div className="flex justify-end gap-2 pt-2">
                    <button 
                      onClick={() => setShowDeactivate(false)}
                      className="px-3 py-1.5 border border-gray-300 dark:border-cyan-900/40 rounded-lg text-xs font-semibold text-gray-600 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800"
                    >
                      Cancel
                    </button>
                    <button 
                      onClick={deactivateLock}
                      className="px-4 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold"
                    >
                      Verify & Disable
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Active Sessions & Remote Sign-Out */}
      {renderSecuritySessionsCard()}

      {/* Cloud Worker API Connection (for multi-device D1 sync) */}
      <section className="glass-card space-y-4">
        <div className="flex items-center justify-between border-b border-gray-100 dark:border-cyan-900/30 pb-2">
          <h3 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
            <Link2 className="w-5 h-5 text-primary" /> Cloud Database Endpoint (Worker URL)
          </h3>
        </div>
        <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300">
          When running from your deployed Cloudflare Workers domain, leave this blank to connect automatically. If opening a preview link on a phone or external browser, paste your deployed Worker URL (<span className="font-mono">https://...workers.dev</span>) below to sync live with D1.
        </p>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="url"
            value={cloudWorkerUrl}
            onChange={(e) => setCloudWorkerUrl(e.target.value)}
            placeholder="https://comfort-school-manager.your-name.workers.dev"
            className="input-field flex-1 text-sm"
          />
          <button
            type="button"
            disabled={cloudChecking}
            onClick={async () => {
              setCloudChecking(true);
              setCloudCheckMsg('');
              try {
                const saved = setCloudApiBaseUrl(cloudWorkerUrl);
                setCloudWorkerUrl(saved);
                const health = await getApiHealthStatus();
                if (health.ok) {
                  await syncPendingQueue();
                  setCloudCheckMsg('Connected to Cloudflare Worker & D1 database.');
                } else {
                  setCloudCheckMsg(health.detail || 'Worker API not reachable at this URL.');
                }
              } finally {
                setCloudChecking(false);
              }
            }}
            className="px-4 py-2 rounded-xl bg-primary text-white text-sm font-bold hover:opacity-95 disabled:opacity-60 cursor-pointer shrink-0"
          >
            {cloudChecking ? 'Testing...' : 'Save & Test Connection'}
          </button>
        </div>
        {cloudCheckMsg && (
          <p className="text-xs font-bold text-primary dark:text-cyan-300">{cloudCheckMsg}</p>
        )}
      </section>

      {/* Backup and restore with optimized contrast styles */}
      <section className="glass-card space-y-6">
        <h3 className="text-lg font-bold text-gray-950 dark:text-white border-b border-gray-100 dark:border-cyan-900/30 pb-2 flex items-center gap-2">
          Backup, Restore & Data Centre
        </h3>
        <p className="text-sm text-gray-650 dark:text-cyan-100/70 leading-relaxed animate-none">
          This system runs entirely offline inside your browser. Generate regular backups using the export tool below to create a secure safety net, or import a previously exported dataset to restore all school records instantly.
        </p>

        {/* Database Inventory Metrics Grid */}
        <div className="bg-gray-50/50 dark:bg-slate-950/20 border border-gray-150 dark:border-cyan-900/10 p-4 rounded-xl space-y-4 text-left">
          <h4 className="text-xs font-bold text-gray-500 dark:text-cyan-200/50 uppercase tracking-widest">Active Database Record Inventory</h4>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-center">
            <div className="p-3 bg-white dark:bg-slate-800 rounded-lg border border-gray-100 dark:border-cyan-950/20 shadow-2xs">
              <span className="block text-2xl font-extrabold text-primary dark:text-cyan-400">{dbStats.students}</span>
              <span className="text-[10px] uppercase font-bold text-gray-450 dark:text-cyan-250 block mt-1">Students</span>
            </div>
            <div className="p-3 bg-white dark:bg-slate-800 rounded-lg border border-gray-105 dark:border-cyan-950/20 shadow-2xs">
              <span className="block text-2xl font-extrabold text-[#0056b3] dark:text-emerald-400">{dbStats.classes}</span>
              <span className="text-[10px] uppercase font-bold text-gray-450 dark:text-cyan-250 block mt-1">Classes</span>
            </div>
            <div className="p-3 bg-white dark:bg-slate-800 rounded-lg border border-gray-105 dark:border-cyan-950/20 shadow-2xs">
              <span className="block text-2xl font-extrabold text-emerald-600 dark:text-teal-400">{dbStats.fees}</span>
              <span className="text-[10px] uppercase font-bold text-gray-450 dark:text-cyan-250 block mt-1">Fee Ledger</span>
            </div>
            <div className="p-3 bg-white dark:bg-slate-800 rounded-lg border border-gray-105 dark:border-cyan-950/20 shadow-2xs">
              <span className="block text-2xl font-extrabold text-amber-500 dark:text-amber-400">{dbStats.staff}</span>
              <span className="text-[10px] uppercase font-bold text-gray-450 dark:text-cyan-250 block mt-1">Staff List</span>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1 text-center font-medium">
            <div className="p-2 sm:p-2.5 bg-white dark:bg-slate-850 rounded-lg border border-gray-100 dark:border-cyan-950/15">
              <span className="text-gray-500 dark:text-cyan-200/60 text-xs mr-1 font-semibold">Attendance Logs:</span>
              <span className="font-extrabold text-sm text-gray-900 dark:text-white">{dbStats.attendance}</span>
            </div>
            <div className="p-2 sm:p-2.5 bg-white dark:bg-slate-850 rounded-lg border border-gray-100 dark:border-cyan-950/15">
              <span className="text-gray-500 dark:text-cyan-200/60 text-xs mr-1 font-semibold">Calendar Tasks:</span>
              <span className="font-extrabold text-sm text-gray-900 dark:text-white">{dbStats.calendarEvents}</span>
            </div>
            <div className="p-2 sm:p-2.5 bg-white dark:bg-slate-850 rounded-lg border border-gray-100 dark:border-cyan-950/15">
              <span className="text-gray-500 dark:text-cyan-200/60 text-xs mr-1 font-semibold">Saved Bulletins:</span>
              <span className="font-extrabold text-sm text-gray-900 dark:text-white">{dbStats.notices}</span>
            </div>
          </div>
        </div>

        {/* Action Controls */}
        <div className="flex flex-col gap-4 border-t border-gray-200/50 dark:border-slate-800/60 pt-4 mt-2">
          <div className="flex flex-wrap gap-3.5">
            <button 
              onClick={backupData}
              className="flex items-center gap-2 px-5 py-2.5 bg-primary text-white font-bold rounded-lg hover:bg-primary/95 transition-all shadow-xs cursor-pointer text-sm"
              title="Download entire current database state as a JSON document to your device."
            >
              <Download className="w-4 h-4" />
              Export DB to JSON
            </button>
            
            <div className="relative">
              <input 
                type="file" 
                accept=".json"
                onChange={handleRestore}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed animate-none"
                disabled={isRestoring}
              />
              <button type="button" className={`flex items-center gap-2 px-5 py-2.5 border border-gray-300 dark:border-cyan-900/40 text-gray-750 dark:text-cyan-200 font-bold rounded-lg transition-all bg-white dark:bg-slate-800 text-sm ${isRestoring ? 'opacity-50' : 'hover:bg-gray-100 dark:hover:bg-slate-700'} pointer-events-none`}>
                <Upload className="w-4 h-4" />
                {isRestoring ? 'Restoring...' : 'Import DB from JSON'}
              </button>
            </div>

            <div className="relative">
              <input 
                type="file" 
                accept=".csv"
                onChange={handleCSVImport}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed animate-none flex-1"
                disabled={isImportingCSV}
              />
              <Tooltip content="Import student profiles via CSV. Must contain 'fullName' and 'nationalId' or 'studentId' columns.">
                <button type="button" className={`flex w-full items-center gap-2 px-5 py-2.5 border border-emerald-500/30 text-emerald-700 dark:text-emerald-400 font-bold rounded-lg transition-all bg-emerald-50 dark:bg-emerald-500/10 text-sm ${isImportingCSV ? 'opacity-50 font-semibold' : 'hover:bg-emerald-100 dark:hover:bg-emerald-500/20 font-bold'} pointer-events-none`}>
                  <FilePlus className="w-4 h-4" />
                  {isImportingCSV ? 'Importing...' : 'Bulk Import Students (CSV)'}
                </button>
              </Tooltip>
            </div>
          </div>

          <div className="bg-amber-500/5 dark:bg-amber-500/10 border border-amber-500/15 rounded-lg p-3 text-xs text-amber-850 dark:text-amber-400 font-medium leading-relaxed text-left">
            ⚠️ <strong>Safety Warning:</strong> Restoring data completely overwrites all current records. Make sure you export a backup first before importing to safeguard your school operations.
          </div>
        </div>
      </section>

      {/* Danger Zone: Reset Account Data & Delete Account */}
      <section className="rounded-3xl border-2 border-red-300 dark:border-red-800/70 bg-red-50/60 dark:bg-red-950/20 p-5 sm:p-7 space-y-5">
        <div className="flex items-start gap-3 border-b border-red-200 dark:border-red-900/40 pb-4">
          <div className="w-11 h-11 rounded-2xl bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-400 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-xl font-black text-red-800 dark:text-red-300">Account Reset &amp; Deletion</h3>
            <p className="text-sm sm:text-base text-red-900/80 dark:text-red-200/80 mt-1">
              Permanent actions below require confirmation. We recommend exporting a JSON backup first.
            </p>
          </div>
        </div>

        {dangerFeedback && (
          <div className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-300 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300 text-base font-bold">
            {dangerFeedback}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900/40 flex flex-col justify-between gap-4">
            <div>
              <h4 className="text-lg font-black text-[#111111] dark:text-white">Reset Account Data</h4>
              <p className="text-sm text-slate-600 dark:text-slate-300 mt-1">
                Wipes students, classes, fees, attendance, notices, staff, and calendar records for this school. Your login account stays active.
              </p>
            </div>
            <button
              type="button"
              onClick={() => openDangerModal('reset')}
              className="w-full min-h-[48px] px-4 py-3 rounded-xl bg-red-600 hover:bg-red-700 text-white font-extrabold text-base flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <RotateCcw className="w-5 h-5" />
              <span>Reset Account</span>
            </button>
          </div>

          <div className="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800/60 flex flex-col justify-between gap-4">
            <div>
              <h4 className="text-lg font-black text-red-700 dark:text-red-400">Delete Account</h4>
              <p className="text-sm text-slate-600 dark:text-slate-300 mt-1">
                Permanently deletes your user account ({session?.username || 'current user'}) and signs you out immediately. This cannot be undone.
              </p>
            </div>
            <button
              type="button"
              onClick={() => openDangerModal('delete')}
              className="w-full min-h-[48px] px-4 py-3 rounded-xl bg-red-800 hover:bg-red-900 text-white font-extrabold text-base flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <Trash2 className="w-5 h-5" />
              <span>Delete Account</span>
            </button>
          </div>

          {isAdmin && (
            <div className="sm:col-span-2 p-5 rounded-2xl bg-white dark:bg-slate-900 border-2 border-red-400 dark:border-red-700 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h4 className="text-lg font-black text-red-700 dark:text-red-400">Keep Only Current School (Fresh Local DB)</h4>
                <p className="text-sm text-slate-600 dark:text-slate-300 mt-1">
                  Removes all previous/demo schools and accounts from this device&apos;s IndexedDB and keeps only <strong className="font-mono">{activeSchoolId}</strong> and your logged-in account.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openDangerModal('clean')}
                className="min-h-[48px] px-5 py-3 rounded-xl bg-red-700 hover:bg-red-800 text-white font-extrabold text-sm flex items-center justify-center gap-2 shrink-0 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
                <span>Wipe Old Schools</span>
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Red Confirmation Modal for Reset / Delete Account */}
      {dangerAction && (
        <div
          className="fixed inset-0 bg-black/70 z-[80] flex items-center justify-center p-3 overflow-hidden backdrop-blur-xs"
          onClick={() => !dangerBusy && setDangerAction(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border-2 border-red-600 rounded-2xl shadow-2xl w-full max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto p-6 space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="w-12 h-12 rounded-2xl bg-red-100 dark:bg-red-950 text-red-600 dark:text-red-400 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-7 h-7" />
                </div>
                <div>
                  <h3 className="text-xl sm:text-2xl font-black text-red-700 dark:text-red-400">
                    {dangerAction === 'reset'
                      ? 'Confirm Account Data Reset'
                      : dangerAction === 'clean'
                        ? 'Keep Only Current School?'
                        : 'Confirm Account Deletion'}
                  </h3>
                  <p className="text-sm sm:text-base text-slate-700 dark:text-slate-200 mt-1 font-medium">
                    {dangerAction === 'reset'
                      ? `This will permanently wipe all students, classes, fees, payment proofs, staff, notices, attendance, and calendar records for "${activeSchoolId}".`
                      : dangerAction === 'clean'
                        ? `This permanently deletes all previous/demo schools and accounts from IndexedDB on this device, keeping only "${activeSchoolId}" and your account.`
                        : `This will permanently delete your account (@${session?.username || 'user'}) and sign you out. You will not be able to sign back in with this account.`}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={dangerBusy}
                onClick={() => setDangerAction(null)}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 cursor-pointer shrink-0"
                aria-label="Close confirmation"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 rounded-xl bg-red-50 dark:bg-red-950/60 border border-red-300 dark:border-red-800 space-y-2">
              <label className="block text-sm font-black text-red-800 dark:text-red-200">
                Type <span className="font-mono underline">{dangerAction === 'reset' ? 'RESET' : dangerAction === 'clean' ? 'CLEAN' : 'DELETE'}</span> below to confirm:
              </label>
              <input
                type="text"
                autoComplete="off"
                value={dangerConfirmText}
                onChange={(e) => {
                  setDangerConfirmText(e.target.value);
                  setDangerError('');
                }}
                placeholder={dangerAction === 'reset' ? 'RESET' : dangerAction === 'clean' ? 'CLEAN' : 'DELETE'}
                className="w-full min-h-[48px] px-4 rounded-xl border-2 border-red-400 dark:border-red-700 bg-white dark:bg-slate-950 text-base font-mono font-black tracking-widest text-[#111111] dark:text-white focus:outline-none focus:ring-2 focus:ring-red-500"
              />
            </div>

            {dangerError && (
              <p className="text-sm font-bold text-red-700 dark:text-red-300">{dangerError}</p>
            )}

            <div className="flex flex-col sm:flex-row gap-3 pt-1">
              <button
                type="button"
                disabled={dangerBusy}
                onClick={
                  dangerAction === 'reset'
                    ? handleConfirmResetAccount
                    : dangerAction === 'clean'
                      ? handleConfirmCleanOldSchools
                      : handleConfirmDeleteAccount
                }
                className="flex-1 min-h-[48px] px-5 py-3 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white font-extrabold text-base cursor-pointer transition-colors"
              >
                {dangerBusy
                  ? 'Processing...'
                  : dangerAction === 'reset'
                    ? 'Yes, Wipe School Data'
                    : dangerAction === 'clean'
                      ? 'Yes, Remove Old Schools'
                      : 'Yes, Permanently Delete'}
              </button>
              <button
                type="button"
                disabled={dangerBusy}
                onClick={() => setDangerAction(null)}
                className="min-h-[48px] px-5 py-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-[#111111] dark:text-white font-bold text-base cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
      {settingsNotice && (
        <div
          className={`fixed bottom-5 right-5 z-[90] max-w-sm p-4 rounded-xl shadow-xl border text-xs font-bold flex items-center justify-between gap-3 ${
            settingsNotice.type === 'ok'
              ? 'bg-emerald-600 text-white border-emerald-500'
              : 'bg-rose-600 text-white border-rose-500'
          }`}
        >
          <span>{settingsNotice.text}</span>
          <button type="button" onClick={() => setSettingsNotice(null)} className="p-1 hover:opacity-80 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {pendingRestoreFile && (
        <div
          className="fixed inset-0 bg-black/60 z-[90] flex items-center justify-center p-4"
          onClick={() => !isRestoring && setPendingRestoreFile(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-black text-[#111111] dark:text-white">Restore Backup JSON?</h3>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Warning: Restoring from <strong>{pendingRestoreFile.name}</strong> will overwrite local school records in this browser.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={isRestoring}
                onClick={() => setPendingRestoreFile(null)}
                className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isRestoring}
                onClick={() => void confirmRestoreBackup()}
                className="px-4 py-2 rounded-xl bg-amber-600 text-white text-xs font-extrabold cursor-pointer disabled:opacity-50"
              >
                {isRestoring ? 'Restoring...' : 'Confirm Restore'}
              </button>
            </div>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
}
