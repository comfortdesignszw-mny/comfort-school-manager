import { useState, useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Menu, ArrowLeft, Cloud, CloudOff, RefreshCw, Settings as SettingsIcon, X, AlertCircle, Link2, ShieldCheck, WifiOff, Download, Banknote } from 'lucide-react';
import Sidebar, { type ViewType } from './components/Sidebar';
import Dashboard from './views/Dashboard';
import Students from './views/Students';
import Classes from './views/Classes';
import Assignments from './views/Assignments';
import Fees from './views/Fees';
import Noticeboard from './views/Noticeboard';
import Settings from './views/Settings';
import StaffView from './views/Staff';
import ParentPortal from './views/ParentPortal';
import StudentPortal from './views/StudentPortal';
import FeeVerification from './views/FeeVerification';
import SuperAdminPortal from './views/SuperAdminPortal';
import SchoolAI from './views/SchoolAI';
import SchoolWebsite from './views/SchoolWebsite';
import SyncCentre from './views/SyncCentre';
import Governance from './views/Governance';
import UnderDevelopment from './views/UnderDevelopment';
import AuthPage from './views/AuthPage';
import LockScreen from './components/LockScreen';
import GlobalSearch from './components/GlobalSearch';
import {
  db,
  seedInitialData,
  autoLinkStudentAccounts,
  autoLinkStaffAccounts,
  getCurrentSession,
  setCurrentSession,
  wipeOtherSchoolsLocalData,
  getUnsentOutboxCountForUser,
  purgeUserReadCaches,
} from './db';
import type { UserSession } from './types';
import LegalModal from './components/LegalModal';
import {
  apiFetch,
  canCallCloudApi,
  getApiHealthStatus,
  getCloudApiBaseUrl,
  restoreOnlineSession,
  setCloudApiBaseUrl,
  setOnlineToken,
} from './services/apiClient';
import {
  cacheUserFromServer,
  getSyncStatus,
  registerOnlineSyncHandler,
  setSyncStatusPatch,
  startAutoSync,
  subscribeSyncStatus,
  syncPendingQueue,
  type SyncStatusState,
} from './services/syncService';
import {
  checkCloudVersionAndPull,
  installCloudSyncHooks,
  pullCloudTruth,
  runWithoutCloudSyncEcho,
  startCloudRealtimeStream,
  subscribeCloudDataUpdated,
} from './services/cloudSyncService';

const STUDENT_ALLOWED_VIEWS = new Set<ViewType>([
  'student-portal',
  'school-ai',
  'school-website',
  'notices',
  'settings',
]);

const PARENT_ALLOWED_VIEWS = new Set<ViewType>([
  'parent-portal',
  'school-website',
  'notices',
  'settings',
]);

const CAMPUS_AND_FUTURE_VIEWS = new Set<ViewType>([
  'library',
  'transport',
  'hostel',
  'cafeteria',
  'co-curricular',
  'e-signatures',
  'payment-gateway',
  'web-push',
]);

const TEACHER_ALLOWED_VIEWS = new Set<ViewType>([
  'dashboard',
  'classes',
  'assignments',
  'students',
  'parent-portal',
  'fees',
  'notices',
  'school-website',
  'school-ai',
  'sync-centre',
  'settings',
  'library',
  'transport',
  'hostel',
  'cafeteria',
  'co-curricular',
  'e-signatures',
  'web-push',
]);

const BURSAR_ALLOWED_VIEWS = new Set<ViewType>([
  'fees',
  'fee-verification',
  'students',
  'parent-portal',
  'notices',
  'school-website',
  'school-ai',
  'sync-centre',
  'settings',
  'library',
  'transport',
  'hostel',
  'cafeteria',
  'co-curricular',
  'e-signatures',
  'payment-gateway',
  'web-push',
]);

function getDefaultViewForRole(role?: UserSession['role']): ViewType {
  switch (role) {
    case 'PlatformOwner':
      return 'super-admin';
    case 'Parent':
      return 'parent-portal';
    case 'Student':
      return 'student-portal';
    case 'Bursar':
      return 'fees';
    default:
      return 'dashboard';
  }
}

function isViewAllowedForRole(view: ViewType, role?: UserSession['role']): boolean {
  if (view === 'super-admin' && role !== 'PlatformOwner') return false;
  if (
    view === 'governance' &&
    role !== 'PlatformOwner' &&
    role !== 'TenantAdmin' &&
    role !== 'HeadTeacher'
  ) {
    return false;
  }
  if (role === 'Student' && !STUDENT_ALLOWED_VIEWS.has(view)) return false;
  if (role === 'Parent' && !PARENT_ALLOWED_VIEWS.has(view)) return false;
  if (role === 'Teacher' && !TEACHER_ALLOWED_VIEWS.has(view)) return false;
  if (role === 'Bursar' && !BURSAR_ALLOWED_VIEWS.has(view)) return false;
  return true;
}

export default function App() {
  const [session, setSession] = useState<UserSession | null>(() => getCurrentSession());
  const [unauthPage, setUnauthPage] = useState<'landing' | 'auth'>('landing');
  const [authInitialMode, setAuthInitialMode] = useState<'signin' | 'register'>('signin');

  const [currentView, setCurrentView] = useState<ViewType>(() => {
    const s = getCurrentSession();
    return getDefaultViewForRole(s?.role);
  });
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isDark, setIsDark] = useState(() => {
    return localStorage.getItem('themePreference') === 'dark';
  });

  const [syncStatus, setSyncStatus] = useState<SyncStatusState>(() => getSyncStatus());
  const [cloudSessionReady, setCloudSessionReady] = useState<boolean>(() => canCallCloudApi());
  const [setupPromptDismissed, setSetupPromptDismissed] = useState(false);
  const [setupDoneVersion, setSetupDoneVersion] = useState(0);

  const [syncErrorDismissed, setSyncErrorDismissed] = useState(false);
  const [showCloudConnectModal, setShowCloudConnectModal] = useState(false);
  const [workerUrlDraft, setWorkerUrlDraft] = useState(() => getCloudApiBaseUrl());
  const [reconnectPin, setReconnectPin] = useState('');
  const [reconnectError, setReconnectError] = useState('');
  const [reconnectBusy, setReconnectBusy] = useState(false);
  const [swUpdateHandler, setSwUpdateHandler] = useState<(() => Promise<void>) | null>(null);
  const [logoutModal, setLogoutModal] = useState<{
    unsentCount: number;
    offlineBlocked: boolean;
    busy: boolean;
    error?: string;
  } | null>(null);

  const upgradeStoredSessionToOnline = (
    current: UserSession,
    serverUser?: {
      id: string;
      schoolId: string;
      username: string;
      fullName: string;
      role: string;
      isPlatformOwner?: boolean;
    }
  ): UserSession => {
    const upgraded: UserSession = {
      ...current,
      userId: serverUser?.id || current.userId,
      schoolId: serverUser?.schoolId || current.schoolId,
      username: serverUser?.username || current.username,
      fullName: serverUser?.fullName || current.fullName,
      role: (serverUser?.role as UserSession['role']) || current.role,
      isPlatformOwner: serverUser?.isPlatformOwner ?? current.isPlatformOwner,
      authMode: 'online',
      token: 'online_session',
    };
    setCurrentSession(upgraded);
    setSession(upgraded);
    return upgraded;
  };

  const applyPullResultToStatus = (result: {
    online: boolean;
    offline?: boolean;
    noBackend?: boolean;
    syncedAt: string;
    authRequired?: boolean;
    error?: string;
  }) => {
    if (result.authRequired) {
      setCloudSessionReady(false);
      setSyncErrorDismissed(false);
      setSyncStatusPatch({
        state: 'online',
        source: 'local',
        noBackend: false,
        authRequired: true,
        lastError: 'Cloud session needed — verify login once to sync live D1 data.',
      });
    } else if (result.noBackend) {
      setSyncStatusPatch({
        state: 'online',
        source: 'local',
        noBackend: true,
        authRequired: false,
        lastError: null,
      });
    } else if (result.online) {
      if (result.error) setSyncErrorDismissed(false);
      setSyncStatusPatch({
        state: 'online',
        source: 'cloud',
        noBackend: false,
        authRequired: false,
        lastError: result.error || null,
        lastSyncedAt: result.syncedAt,
      });
    } else if (result.offline) {
      // One failed pull changes nothing visible — connectionManager owns retries & backoff.
      return;
    } else {
      if (result.error) setSyncErrorDismissed(false);
      setSyncStatusPatch({
        state: 'online',
        source: 'cloud',
        noBackend: false,
        authRequired: false,
        lastError: result.error || 'Cloud database needs attention.',
      });
    }
  };

  const handleManualSyncRefresh = () => {
    if (syncStatus.noBackend || syncStatus.authRequired) {
      setWorkerUrlDraft(getCloudApiBaseUrl());
      setReconnectError('');
      setShowCloudConnectModal(true);
    }
    setSyncErrorDismissed(false);
    setSyncStatusPatch({ state: 'syncing', lastError: null });
    void (async () => {
      try {
        let current = getCurrentSession();
        const health = await getApiHealthStatus();
        if (health.offline) {
          setSyncStatusPatch({
            state: health.noBackend ? 'online' : 'offline',
            source: 'local',
            noBackend: !!health.noBackend,
            lastError: null,
          });
          return;
        }
        if (!health.ok) {
          setSyncStatusPatch({
            state: 'online',
            source: 'cloud',
            noBackend: false,
            lastError: health.detail || 'Cloud database needs attention.',
          });
          return;
        }

        if (!canCallCloudApi() && current) {
          const restored = await restoreOnlineSession();
          if (restored.status === 'no-backend' || restored.status === 'offline') {
            setSyncStatusPatch({
              state: restored.status === 'no-backend' ? 'online' : 'offline',
              source: 'local',
              noBackend: restored.status === 'no-backend',
              lastError: null,
            });
            return;
          }
          if (restored.status === 'unauthenticated') {
            setCloudSessionReady(false);
            setSyncStatusPatch({
              state: 'online',
              source: 'local',
              noBackend: false,
              authRequired: true,
              lastError: 'Cloud session needed — verify login once to sync live D1 data.',
            });
            setShowCloudConnectModal(true);
            return;
          }
          if (restored.status === 'authenticated') {
            localStorage.setItem('skip_demo_seed', 'true');
            setCloudSessionReady(true);
            if (restored.user) {
              await cacheUserFromServer({
                ...restored.user,
                role: restored.user.role as UserSession['role'],
              });
            }
            current = upgradeStoredSessionToOnline(current, restored.user);
            if (current.role !== 'PlatformOwner') {
              await runWithoutCloudSyncEcho(() =>
                wipeOtherSchoolsLocalData(current!.schoolId, current!.userId)
              ).catch(console.error);
            }
          }
        }

        const queueRes = await syncPendingQueue();
        if (queueRes.offline) {
          setSyncStatusPatch({
            state: queueRes.noBackend ? 'online' : 'offline',
            source: 'local',
            noBackend: !!queueRes.noBackend,
            lastError: queueRes.lastError || null,
          });
          return;
        }

        if (current && canCallCloudApi()) {
          const pulled = await pullCloudTruth({ schoolId: current.schoolId, forceFull: true });
          applyPullResultToStatus({
            ...pulled,
            error: pulled.error || queueRes.lastError || undefined,
          });
        } else {
          setSyncStatusPatch({
            state: 'online',
            source: 'cloud',
            noBackend: false,
            authRequired: false,
            lastError: queueRes.lastError || null,
            lastSyncedAt: new Date().toISOString(),
          });
        }
      } catch (err) {
        setSyncStatusPatch({
          state: 'online',
          source: 'cloud',
          noBackend: false,
          lastError: err instanceof Error ? err.message : 'Unable to complete cloud sync.',
        });
      }
    })();
  };

  useEffect(() => {
    let cancelled = false;
    installCloudSyncHooks();
    registerOnlineSyncHandler(async (forceFull) => {
      let current = getCurrentSession();
      if (!current) {
        return 'skip';
      }

      if (!canCallCloudApi()) {
        const restored = await restoreOnlineSession();
        if (cancelled) return 'skip';
        if (restored.status === 'authenticated') {
          localStorage.setItem('skip_demo_seed', 'true');
          if (restored.user) {
            await cacheUserFromServer({
              ...restored.user,
              role: restored.user.role as UserSession['role'],
            });
          }
          current = upgradeStoredSessionToOnline(current, restored.user);
          if (current.role !== 'PlatformOwner') {
            await runWithoutCloudSyncEcho(() =>
              wipeOtherSchoolsLocalData(current!.schoolId, current!.userId)
            ).catch(console.error);
          }
          setCloudSessionReady(true);
          const pulled = await pullCloudTruth({
            schoolId: restored.user?.schoolId || current.schoolId,
            forceFull: true,
          });
          if (!cancelled) applyPullResultToStatus(pulled);
          return pulled.offline && !pulled.noBackend ? 'network-error' : 'ok';
        } else if (restored.status === 'unauthenticated') {
          setCloudSessionReady(false);
          setSyncStatusPatch({
            state: 'online',
            source: 'local',
            noBackend: false,
            authRequired: true,
            lastError: 'Cloud session needed — verify login once to sync live D1 data.',
          });
          return 'ok';
        } else if (restored.status === 'server-error') {
          setSyncStatusPatch({
            state: 'online',
            source: 'cloud',
            noBackend: false,
            lastError: restored.error || 'Cloud database reported server error.',
          });
          return 'ok';
        } else {
          if (restored.status === 'no-backend') {
            setSyncStatusPatch({
              state: 'online',
              source: 'local',
              noBackend: true,
              lastError: null,
            });
            return 'ok';
          }
          return 'network-error';
        }
      }

      const result = forceFull
        ? await pullCloudTruth({ schoolId: current.schoolId, forceFull: true })
        : await checkCloudVersionAndPull(current.schoolId);
      if (cancelled || !result) return 'skip';
      applyPullResultToStatus(result);
      return result.offline && !result.noBackend ? 'network-error' : 'ok';
    });

    const existingSession = getCurrentSession();

    if (existingSession) {
      void (async () => {
        // Startup online-first probe: GET /api/health (no-store, 4s timeout)
        const health = await getApiHealthStatus();
        if (cancelled) return;

        if (health.offline) {
          if (health.noBackend && localStorage.getItem('skip_demo_seed') !== 'true') {
            seedInitialData()
              .then(() => autoLinkStudentAccounts(getCurrentSession()?.schoolId))
              .catch(console.error);
          }
          setSyncStatusPatch({
            state: health.noBackend ? 'online' : 'offline',
            source: 'local',
            noBackend: !!health.noBackend,
            lastError: null,
          });
          return;
        }

        const restored = await restoreOnlineSession();
        if (cancelled) return;
        if (restored.status === 'authenticated') {
          localStorage.setItem('skip_demo_seed', 'true');
          if (restored.user) {
            await cacheUserFromServer({
              ...restored.user,
              role: restored.user.role as UserSession['role'],
            });
          }
          const upgraded = upgradeStoredSessionToOnline(existingSession, restored.user);
          if (upgraded.role !== 'PlatformOwner') {
            await runWithoutCloudSyncEcho(() =>
              wipeOtherSchoolsLocalData(upgraded.schoolId, upgraded.userId)
            ).catch(console.error);
          }
          setCloudSessionReady(true);
          setSyncStatusPatch({
            state: 'syncing',
            source: 'cloud',
            noBackend: false,
            authRequired: false,
            lastError: null,
          });
          await syncPendingQueue();
          const pulled = await pullCloudTruth({
            schoolId: restored.user?.schoolId || upgraded.schoolId,
            forceFull: true,
          });
          if (cancelled) return;
          applyPullResultToStatus(pulled);
        } else if (restored.status === 'unauthenticated') {
          setCloudSessionReady(false);
          setSyncStatusPatch({
            state: 'online',
            source: 'local',
            noBackend: false,
            authRequired: true,
            lastError: 'Cloud session needed — verify login once to sync live D1 data.',
          });
          if (!sessionStorage.getItem('prompted_cloud_reconnect')) {
            sessionStorage.setItem('prompted_cloud_reconnect', 'true');
            setShowCloudConnectModal(true);
          }
        } else if (restored.status === 'server-error') {
          setSyncStatusPatch({
            state: 'online',
            source: 'cloud',
            noBackend: false,
            lastError: restored.error || 'Cloud database reported server error.',
          });
        } else {
          setSyncStatusPatch({
            state: restored.status === 'no-backend' ? 'online' : 'offline',
            source: 'local',
            noBackend: restored.status === 'no-backend',
            lastError: null,
          });
        }
      })();
    } else {
      // Only seed local demo data when truly offline or previewing without a Worker backend
      void getApiHealthStatus().then((health) => {
        if (cancelled) return;
        if (health.offline && localStorage.getItem('skip_demo_seed') !== 'true') {
          seedInitialData()
            .then(() => autoLinkStudentAccounts(getCurrentSession()?.schoolId))
            .catch(console.error);
        }
      });
    }

    const stopSync = startAutoSync();
    const unsubscribe = subscribeSyncStatus(setSyncStatus);
    return () => {
      cancelled = true;
      unsubscribe();
      stopSync();
      registerOnlineSyncHandler(null);
    };
  }, []);

  // Open real-time Server-Sent Events (SSE) push stream for the active school so all devices update together
  useEffect(() => {
    if (!session?.schoolId || session.authMode !== 'online' || !cloudSessionReady || !canCallCloudApi()) return;
    return startCloudRealtimeStream(session.schoolId, (res) => {
      applyPullResultToStatus(res);
    });
  }, [session?.schoolId, session?.userId, session?.authMode, cloudSessionReady]);

  // Keep student & staff directory records auto-linked for the active school
  useEffect(() => {
    if (!session?.schoolId) return;
    void autoLinkStudentAccounts(session.schoolId).catch(() => {});
    void autoLinkStaffAccounts(session.schoolId).catch(() => {});
  }, [session?.schoolId, session?.userId, setupDoneVersion]);

  const canVerifyPaymentProofs =
    session?.role === 'PlatformOwner' ||
    session?.role === 'TenantAdmin' ||
    session?.role === 'HeadTeacher' ||
    session?.role === 'Bursar';

  const pendingProofCount =
    useLiveQuery(async () => {
      if (!session || !canVerifyPaymentProofs) return 0;
      const all = await db.paymentProofs.toArray();
      return all.filter(
        (p) =>
          p.status === 'Pending' &&
          (p.schoolId || 'comfort-academy') === (session.schoolId || 'comfort-academy')
      ).length;
    }, [session?.schoolId, session?.role, canVerifyPaymentProofs]) || 0;

  const [isAppLocked, setIsAppLocked] = useState(() => {
    return localStorage.getItem('app_lock_enabled') === 'true';
  });

  const [activeDocModal, setActiveDocModal] = useState<'terms' | 'privacy' | null>(null);

  useEffect(() => {
    if (isDark) {
      document.documentElement.classList.add('dark');
      localStorage.setItem('themePreference', 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      localStorage.setItem('themePreference', 'light');
    }
  }, [isDark]);

  const toggleTheme = () => setIsDark((prev) => !prev);

  const handleNavigateToAuth = (mode: 'signin' | 'register') => {
    setAuthInitialMode(mode);
    setUnauthPage('auth');
  };

  const handleAuthSuccess = (newSession: UserSession) => {
    setSession(newSession);
    setCurrentView(getDefaultViewForRole(newSession.role));
    setSetupPromptDismissed(false);
    setSetupDoneVersion((v) => v + 1);
    setUnauthPage('landing');
    if (newSession.authMode === 'online') {
      setCloudSessionReady(true);
      // Prevent demo seed rows from polluting real cloud schools on phones & fresh browsers
      localStorage.setItem('skip_demo_seed', 'true');
      setSyncStatusPatch({ state: 'syncing', source: 'cloud', authRequired: false, lastError: null });
      void (async () => {
        if (newSession.role !== 'PlatformOwner') {
          await runWithoutCloudSyncEcho(() =>
            wipeOtherSchoolsLocalData(newSession.schoolId, newSession.userId)
          ).catch(console.error);
        }
        await syncPendingQueue();
        const pulled = await pullCloudTruth({
          schoolId: newSession.schoolId,
          forceFull: true,
        });
        applyPullResultToStatus(pulled);
      })();
    } else {
      setCloudSessionReady(false);
    }
  };

  const completeSignOutAndPurge = async (callServerLogout: boolean) => {
    const activeUserId = getCurrentSession()?.userId;
    if (callServerLogout && canCallCloudApi()) {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    }
    await purgeUserReadCaches(activeUserId).catch(console.error);
    setCloudSessionReady(false);
    setOnlineToken(null);
    setCurrentSession(null);
    setSession(null);
    setLogoutModal(null);
    setIsSidebarOpen(false);
    setUnauthPage('landing');
  };

  const handleSignOut = () => {
    void (async () => {
      const current = getCurrentSession();
      const unsentCount = await getUnsentOutboxCountForUser(current?.userId);
      const health = await getApiHealthStatus();
      const offlineBlocked = health.offline && !health.noBackend && current?.authMode === 'online';

      if (offlineBlocked || unsentCount > 0) {
        setLogoutModal({
          unsentCount,
          offlineBlocked,
          busy: false,
        });
        return;
      }

      await completeSignOutAndPurge(!health.offline);
    })();
  };

  useEffect(() => {
    const onSetupDone = () => setSetupDoneVersion((v) => v + 1);
    const onSwUpdate = (e: Event) => {
      const detail = (e as CustomEvent<{ applyUpdate?: () => Promise<void> }>).detail;
      if (detail?.applyUpdate) {
        setSwUpdateHandler(() => detail.applyUpdate!);
      }
    };
    window.addEventListener('comfort:school-setup-done', onSetupDone);
    window.addEventListener('comfort:sw-update-available', onSwUpdate);
    const unsubCloud = subscribeCloudDataUpdated(() => {
      setSetupDoneVersion((v) => v + 1);
    });
    return () => {
      window.removeEventListener('comfort:school-setup-done', onSetupDone);
      window.removeEventListener('comfort:sw-update-available', onSwUpdate);
      unsubCloud();
    };
  }, []);

  if (!session) {
    if (unauthPage === 'auth') {
      return (
        <AuthPage
          initialMode={authInitialMode}
          onBackToLanding={() => setUnauthPage('landing')}
          onAuthSuccess={handleAuthSuccess}
          isDark={isDark}
          toggleTheme={toggleTheme}
        />
      );
    }

    return (
      <SchoolWebsite
        isLandingPage
        onNavigateToAuth={handleNavigateToAuth}
        isDark={isDark}
        toggleTheme={toggleTheme}
      />
    );
  }

  const isStudent = session.role === 'Student';
  const isParent = session.role === 'Parent';
  const canUseSyncCentre =
    session.role === 'PlatformOwner' ||
    session.role === 'TenantAdmin' ||
    session.role === 'HeadTeacher' ||
    session.role === 'Teacher' ||
    session.role === 'Bursar';
  const defaultView = getDefaultViewForRole(session.role);
  const effectiveView: ViewType = isViewAllowedForRole(currentView, session.role)
    ? currentView
    : defaultView;

  const isAdminOrSuperAdmin =
    session.role === 'PlatformOwner' ||
    session.role === 'TenantAdmin' ||
    session.role === 'HeadTeacher';
  void setupDoneVersion;
  const isSchoolSetupDone =
    !!session.schoolId &&
    localStorage.getItem(`school_setup_done_${session.schoolId}`) === 'true';
  const showAdminSetupPrompt =
    isAdminOrSuperAdmin &&
    effectiveView !== 'settings' &&
    !isSchoolSetupDone &&
    !setupPromptDismissed;

  const navigateView = (view: ViewType) => {
    setCurrentView(isViewAllowedForRole(view, session.role) ? view : defaultView);
  };

  const renderView = () => {
    switch (effectiveView) {
      case 'dashboard': return <Dashboard onNavigate={navigateView} />;
      case 'students': return <Students />;
      case 'classes': return <Classes />;
      case 'assignments': return <Assignments />;
      case 'staff': return <StaffView />;
      case 'fees': return <Fees />;
      case 'fee-verification': return <FeeVerification />;
      case 'parent-portal': return <ParentPortal />;
      case 'student-portal': return <StudentPortal />;
      case 'super-admin': return session.role === 'PlatformOwner' ? <SuperAdminPortal /> : <Dashboard />;
      case 'governance': return <Governance onNavigate={navigateView} />;
      case 'school-ai': return <SchoolAI />;
      case 'school-website':
        return (
          <SchoolWebsite
            onNavigateToAuth={(mode) => {
              handleSignOut();
              setAuthInitialMode(mode);
              setUnauthPage('auth');
            }}
          />
        );
      case 'notices': return <Noticeboard />;
      case 'sync-centre': return <SyncCentre />;
      case 'settings': return <Settings onSignOut={handleSignOut} />;
      default:
        if (CAMPUS_AND_FUTURE_VIEWS.has(effectiveView)) {
          return <UnderDevelopment moduleId={effectiveView} onBack={() => navigateView(defaultView)} />;
        }
        return isStudent ? <StudentPortal /> : isParent ? <ParentPortal /> : <Dashboard />;
    }
  };

  const isOfflineSessionExpired =
    !!session.expiresAt &&
    Date.now() > session.expiresAt &&
    (syncStatus.state === 'offline' || syncStatus.state === 'no-server' || syncStatus.authRequired);

  return (
    <div className="flex h-screen overflow-hidden font-sans bg-white text-[#111111] dark:bg-slate-950 dark:text-slate-100 transition-colors duration-200">
      {isAppLocked && <LockScreen onUnlock={() => setIsAppLocked(false)} />}

      {isOfflineSessionExpired && (
        <div className="fixed inset-0 z-[95] bg-slate-950/90 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl max-w-md w-full p-6 text-center space-y-4 shadow-2xl">
            <div className="w-12 h-12 rounded-2xl bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 flex items-center justify-center mx-auto">
              <WifiOff className="w-6 h-6" />
            </div>
            <h2 className="text-lg font-black text-[#111111] dark:text-white">
              Offline Session Expired
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Your cached login session has expired. Connect to the internet to verify your account and resume syncing. Any unsent offline changes remain safely locked in your outbox.
            </p>
            <div className="flex flex-col sm:flex-row gap-2 justify-center pt-1">
              <button
                type="button"
                onClick={handleManualSyncRefresh}
                className="btn-primary text-xs"
              >
                Retry Connection
              </button>
              <button
                type="button"
                disabled={syncStatus.state === 'offline' || syncStatus.state === 'no-server'}
                onClick={() => void completeSignOutAndPurge(true)}
                className="btn-secondary text-xs disabled:opacity-50"
              >
                {syncStatus.state === 'offline' || syncStatus.state === 'no-server'
                  ? 'Needs internet to sign out'
                  : 'Sign Out to Login'}
              </button>
            </div>
          </div>
        </div>
      )}

      <Sidebar
        currentView={effectiveView}
        onChangeView={navigateView}
        isOpen={isSidebarOpen}
        onClose={() => setIsSidebarOpen(false)}
        toggleTheme={toggleTheme}
        isDark={isDark}
        onSignOut={handleSignOut}
      />

      <main className="flex-1 flex flex-col min-w-0 overflow-hidden bg-white dark:bg-slate-950 safe-bottom">
        <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 py-3 safe-top flex items-center justify-between gap-4 transition-colors z-10 print:hidden relative">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setIsSidebarOpen(true)}
              className="p-2 -ml-2 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg lg:hidden cursor-pointer"
              aria-label="Open menu"
            >
              <Menu className="w-6 h-6" />
            </button>
            {effectiveView !== defaultView ? (
              <button
                onClick={() => navigateView(defaultView)}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[#111111] dark:text-slate-100 text-xs font-bold rounded-lg transition-colors cursor-pointer border border-slate-300 dark:border-slate-700"
                title={isStudent ? 'Return to Student Portal' : isParent ? 'Return to Parent Portal' : 'Return to Home View'}
              >
                <ArrowLeft className="w-4 h-4 text-primary" />
                <span>
                  {isStudent
                    ? 'Back to Student Portal'
                    : isParent
                      ? 'Back to Parent Portal'
                      : session.role === 'PlatformOwner'
                        ? 'Back to Super Admin'
                        : 'Back to Dashboard'}
                </span>
              </button>
            ) : (
              <span className="font-bold text-[#111111] dark:text-white capitalize hidden sm:block">
                {effectiveView.replace('-', ' ')}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            {canUseSyncCentre && (
              <button
                type="button"
                onClick={handleManualSyncRefresh}
                disabled={syncStatus.state === 'syncing'}
                title={
                  syncStatus.state === 'syncing'
                    ? 'Syncing with cloud database...'
                    : syncStatus.authRequired
                      ? 'Online session verification needed — tap to sign in and connect to live D1 sync'
                      : syncStatus.lastError
                        ? `${syncStatus.lastError} — tap to retry`
                        : syncStatus.noBackend
                          ? 'Internet active, but this preview URL has no Cloudflare Worker API attached — tap to configure Worker URL'
                          : syncStatus.pendingCount > 0
                            ? `${syncStatus.pendingCount} pending change(s) queued — tap to sync now`
                            : syncStatus.state === 'no-server'
                              ? 'Device reports a network, but 3 server pings failed — using cached data & queuing writes'
                              : syncStatus.state === 'offline'
                                ? 'Offline mode detected (showing cached data) — rechecking when network returns'
                                : `Cloud D1 database live (20s + SSE real-time sync active)${syncStatus.lastSyncedAt ? ` — last synced ${new Date(syncStatus.lastSyncedAt).toLocaleTimeString()}` : ''} — tap to refresh now`
                }
                className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-[11px] sm:text-xs font-bold border transition-colors cursor-pointer shrink-0 ${
                  syncStatus.authRequired || !!syncStatus.lastError
                    ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-500/30 hover:bg-rose-100'
                    : syncStatus.noBackend
                      ? 'bg-sky-50 dark:bg-sky-500/15 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-500/30 hover:bg-sky-100'
                      : syncStatus.state === 'no-server'
                        ? 'bg-orange-50 dark:bg-orange-500/15 text-orange-800 dark:text-orange-300 border-orange-200 dark:border-orange-500/30 hover:bg-orange-100'
                        : syncStatus.state === 'offline'
                          ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-500/30 hover:bg-amber-100'
                          : syncStatus.pendingCount > 0
                            ? 'bg-blue-50 dark:bg-cyan-500/15 text-blue-800 dark:text-cyan-300 border-blue-200 dark:border-cyan-500/30 hover:bg-blue-100'
                            : 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-500/25 hover:bg-emerald-100'
                }`}
              >
                {syncStatus.state === 'syncing' ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Syncing...</span>
                  </>
                ) : syncStatus.authRequired ? (
                  <>
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>Verify Login</span>
                  </>
                ) : syncStatus.lastError ? (
                  <>
                    <AlertCircle className="w-3.5 h-3.5" />
                    <span>Sync Error</span>
                  </>
                ) : syncStatus.noBackend ? (
                  <>
                    <Link2 className="w-3.5 h-3.5" />
                    <span>Local Preview</span>
                  </>
                ) : syncStatus.state === 'no-server' ? (
                  <>
                    <CloudOff className="w-3.5 h-3.5" />
                    <span>{syncStatus.pendingCount > 0 ? `No Server (${syncStatus.pendingCount})` : 'No Server'}</span>
                  </>
                ) : syncStatus.state === 'offline' ? (
                  <>
                    <CloudOff className="w-3.5 h-3.5" />
                    <span>{syncStatus.pendingCount > 0 ? `Offline (${syncStatus.pendingCount})` : 'Offline Cache'}</span>
                  </>
                ) : syncStatus.pendingCount > 0 ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{syncStatus.pendingCount} Pending</span>
                  </>
                ) : (
                  <>
                    <span className="relative flex h-2 w-2">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
                    </span>
                    <Cloud className="w-3.5 h-3.5" />
                    <span>D1 Live</span>
                  </>
                )}
              </button>
            )}

            {!isStudent && !isParent && (
              <div className="flex-1 max-w-sm lg:max-w-md w-full ml-auto">
                <GlobalSearch onNavigate={(view) => navigateView(view as ViewType)} />
              </div>
            )}
          </div>
        </header>

        <div className="flex-1 overflow-auto p-4 md:p-6 lg:p-8 flex flex-col bg-white dark:bg-slate-950">
          <div className="max-w-7xl mx-auto w-full flex-1 flex flex-col justify-between">
            <div className="w-full flex-1 relative">
              {swUpdateHandler && (
                <div className="mb-4 px-3.5 py-2.5 rounded-xl border border-blue-200 dark:border-blue-500/40 bg-blue-50 dark:bg-blue-950/30 flex items-center justify-between gap-3 text-xs print:hidden">
                  <div className="flex items-center gap-2 text-blue-900 dark:text-blue-200">
                    <Download className="w-4 h-4 shrink-0 text-primary" />
                    <span className="font-bold">
                      A new app update is available. Your offline outbox will be safely preserved.
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void swUpdateHandler()}
                      className="px-3 py-1.5 rounded-lg bg-primary text-white font-bold hover:opacity-95 cursor-pointer"
                    >
                      Update Available — Reload
                    </button>
                    <button
                      type="button"
                      onClick={() => setSwUpdateHandler(null)}
                      className="p-1 text-slate-500 hover:text-slate-700 cursor-pointer"
                      aria-label="Later"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {syncStatus.state === 'no-server' && (
                <div className="mb-4 px-3.5 py-2.5 rounded-xl border border-orange-300 dark:border-orange-500/40 bg-orange-50 dark:bg-orange-950/30 flex flex-wrap items-center justify-between gap-3 text-xs print:hidden">
                  <div className="flex items-center gap-2 text-orange-900 dark:text-orange-200">
                    <CloudOff className="w-4 h-4 shrink-0 text-orange-700 dark:text-orange-400" />
                    <span className="font-bold">
                      No server connection — your device reports a network, but the server could not be reached. Showing cached data; changes are queued safely.
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={handleManualSyncRefresh}
                      className="px-2.5 py-1 rounded-lg bg-orange-600 text-white font-bold hover:bg-orange-700 cursor-pointer"
                    >
                      Retry Now
                    </button>
                    {canUseSyncCentre && (
                      <button
                        type="button"
                        onClick={() => navigateView('sync-centre')}
                        className="px-2.5 py-1 rounded-lg border border-orange-300 dark:border-orange-500/40 text-orange-900 dark:text-orange-200 font-bold hover:bg-orange-100 cursor-pointer"
                      >
                        Sync Centre ({syncStatus.pendingCount})
                      </button>
                    )}
                  </div>
                </div>
              )}

              {syncStatus.state === 'offline' && (
                <div className="mb-4 px-3.5 py-2.5 rounded-xl border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-950/30 flex flex-wrap items-center justify-between gap-3 text-xs print:hidden">
                  <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200">
                    <WifiOff className="w-4 h-4 shrink-0 text-amber-700 dark:text-amber-400" />
                    <span className="font-bold">
                      Offline Mode — showing cached data. Changes will upload automatically when reconnected.
                    </span>
                  </div>
                  {canUseSyncCentre && (
                    <button
                      type="button"
                      onClick={() => navigateView('sync-centre')}
                      className="px-2.5 py-1 rounded-lg bg-amber-600 text-white font-bold hover:bg-amber-700 cursor-pointer shrink-0"
                    >
                      Open Sync Centre ({syncStatus.pendingCount})
                    </button>
                  )}
                </div>
              )}

              {syncStatus.accessRevokedWarning && (
                <div className="mb-4 px-3.5 py-2.5 rounded-xl border border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/30 flex flex-wrap items-center justify-between gap-3 text-xs print:hidden">
                  <div className="flex items-center gap-2 text-rose-900 dark:text-rose-200">
                    <ShieldCheck className="w-4 h-4 shrink-0 text-rose-600" />
                    <span className="font-bold">{syncStatus.accessRevokedWarning}</span>
                  </div>
                  {canUseSyncCentre && (
                    <button
                      type="button"
                      onClick={() => navigateView('sync-centre')}
                      className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-bold hover:bg-rose-700 cursor-pointer shrink-0"
                    >
                      Review Blocked Actions
                    </button>
                  )}
                </div>
              )}

              {!syncErrorDismissed && (syncStatus.authRequired || !!syncStatus.lastError) && (
                <div className="mb-4 px-3.5 py-2.5 rounded-xl border border-rose-200 dark:border-rose-500/30 bg-rose-50/90 dark:bg-rose-950/30 flex items-center justify-between gap-3 text-xs print:hidden">
                  <div className="flex items-center gap-2 text-rose-800 dark:text-rose-200 min-w-0">
                    <AlertCircle className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400" />
                    <span className="font-semibold truncate">
                      {syncStatus.authRequired
                        ? 'Cloud session expired — sign out and sign back in once to resume real-time sync.'
                        : syncStatus.lastError}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {canUseSyncCentre && (
                      <button
                        type="button"
                        onClick={() => navigateView('sync-centre')}
                        className="px-2.5 py-1 rounded-lg border border-rose-300 dark:border-rose-500/40 text-rose-800 dark:text-rose-200 font-bold hover:bg-rose-100 cursor-pointer"
                      >
                        Sync Centre
                      </button>
                    )}
                    {canUseSyncCentre && (
                      <button
                        type="button"
                        onClick={handleManualSyncRefresh}
                        className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-bold hover:bg-rose-700 cursor-pointer"
                      >
                        Retry
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSyncErrorDismissed(true)}
                      className="p-1 rounded-lg text-rose-600 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/40 cursor-pointer"
                      aria-label="Dismiss sync notice"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {canVerifyPaymentProofs && pendingProofCount > 0 && effectiveView !== 'fee-verification' && (
                <div className="mb-4 px-4 py-3 rounded-2xl border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-950/35 flex flex-wrap items-center justify-between gap-3 text-xs shadow-xs print:hidden">
                  <div className="flex items-center gap-2.5 text-amber-950 dark:text-amber-100">
                    <div className="w-8 h-8 rounded-xl bg-amber-500/20 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
                      <Banknote className="w-4 h-4" />
                    </div>
                    <div>
                      <p className="font-black text-sm">
                        {pendingProofCount} Parent Payment Proof{pendingProofCount === 1 ? '' : 's'} Awaiting Verification
                      </p>
                      <p className="text-[11px] text-amber-800 dark:text-amber-200/90">
                        Review submitted parent proof slips, confirm payment details, and issue official branded receipts.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => navigateView('fee-verification')}
                    className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold cursor-pointer shrink-0 transition-colors"
                  >
                    Review Payment Queue ({pendingProofCount})
                  </button>
                </div>
              )}

              {showAdminSetupPrompt && (
                <div className="mb-5 p-3.5 sm:p-4 rounded-2xl border border-primary/30 bg-blue-50/90 dark:bg-cyan-950/30 dark:border-cyan-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden">
                  <div className="flex items-start gap-3">
                    <div className="w-9 h-9 rounded-xl bg-primary/10 dark:bg-cyan-500/20 text-primary dark:text-cyan-300 flex items-center justify-center shrink-0 mt-0.5">
                      <SettingsIcon className="w-4 h-4" />
                    </div>
                    <div className="space-y-0.5">
                      <p className="text-sm font-extrabold text-[#111111] dark:text-white">
                        Finish setting up your School &amp; Admin Profile
                      </p>
                      <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                        Visit <strong>Settings</strong> to complete your school profile (logo, contacts, address, school fees, billing terms &amp; start time) and your personal Admin profile (profile photo &amp; contact details).
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                    <button
                      type="button"
                      onClick={() => navigateView('settings')}
                      className="px-3.5 py-2 rounded-xl bg-primary text-white text-xs font-extrabold hover:opacity-95 transition-opacity cursor-pointer"
                    >
                      Go to Settings
                    </button>
                    <button
                      type="button"
                      onClick={() => setSetupPromptDismissed(true)}
                      className="p-2 rounded-xl text-slate-500 hover:bg-white/70 dark:hover:bg-slate-800 cursor-pointer"
                      aria-label="Dismiss setup reminder"
                      title="Dismiss reminder"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}

              <div key={effectiveView} className="animate-view-enter h-full">
                {renderView()}
              </div>
            </div>

            <footer className="mt-16 pt-6 border-t border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-4 text-center sm:text-left text-xs text-slate-600 dark:text-slate-400 w-full shrink-0 select-none pb-2">
              <div className="space-y-1">
                <p className="font-bold tracking-tight text-[#111111] dark:text-slate-200">
                  &copy; 2026 Comfort School Manager. All Rights Reserved.
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                  Designed by Comfort Designs
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-3.5 font-bold text-primary dark:text-blue-400">
                <button
                  onClick={() => setActiveDocModal('terms')}
                  className="hover:underline transition-colors cursor-pointer"
                >
                  Terms of Use
                </button>
                <span className="text-slate-300 dark:text-slate-700">|</span>
                <button
                  onClick={() => setActiveDocModal('privacy')}
                  className="hover:underline transition-colors cursor-pointer"
                >
                  Privacy Policy (CDPA &amp; SI 155 of 2024)
                </button>
              </div>
            </footer>
          </div>
        </div>
      </main>

      {activeDocModal && (
        <LegalModal
          docType={activeDocModal}
          onClose={() => setActiveDocModal(null)}
          onSwitch={setActiveDocModal}
        />
      )}

      {showCloudConnectModal && (
        <div
          className="fixed inset-0 bg-black/60 z-[90] flex items-center justify-center p-4 backdrop-blur-xs"
          onClick={() => !reconnectBusy && setShowCloudConnectModal(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                  {syncStatus.noBackend ? <Link2 className="w-5 h-5" /> : <ShieldCheck className="w-5 h-5" />}
                </div>
                <div>
                  <h3 className="text-lg font-black text-[#111111] dark:text-white">
                    {syncStatus.noBackend ? 'Connect Cloudflare Worker API' : 'Connect to Cloud Sync'}
                  </h3>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    {syncStatus.noBackend
                      ? 'Your device is online, but this preview URL does not host the D1 backend.'
                      : 'Sign in once online to verify your cloud session and sync real-time D1 updates.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={reconnectBusy}
                onClick={() => setShowCloudConnectModal(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {syncStatus.noBackend ? (
              <form
                className="space-y-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setReconnectBusy(true);
                  setReconnectError('');
                  try {
                    const saved = setCloudApiBaseUrl(workerUrlDraft);
                    setWorkerUrlDraft(saved);
                    const health = await getApiHealthStatus();
                    if (health.ok) {
                      setShowCloudConnectModal(false);
                      handleManualSyncRefresh();
                    } else if (health.noBackend) {
                      setReconnectError('That URL did not return the Worker API (/api/health). Check your workers.dev URL.');
                    } else if (health.offline) {
                      setReconnectError('Could not reach that URL. Verify internet connection and HTTPS domain.');
                    } else {
                      setReconnectError(health.detail || 'Worker responded with a database error.');
                    }
                  } finally {
                    setReconnectBusy(false);
                  }
                }}
              >
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    Cloudflare Worker URL
                  </label>
                  <input
                    type="url"
                    value={workerUrlDraft}
                    onChange={(e) => {
                      setWorkerUrlDraft(e.target.value);
                      setReconnectError('');
                    }}
                    placeholder="https://comfort-school-manager.your-name.workers.dev"
                    className="input-field text-sm"
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Leave blank if opening directly on your deployed Cloudflare Workers domain.
                  </p>
                </div>
                {reconnectError && (
                  <p className="text-xs font-bold text-rose-600 dark:text-rose-400">{reconnectError}</p>
                )}
                <div className="flex justify-end gap-2 pt-1">
                  {getCloudApiBaseUrl() && (
                    <button
                      type="button"
                      disabled={reconnectBusy}
                      onClick={() => {
                        setCloudApiBaseUrl('');
                        setWorkerUrlDraft('');
                        setReconnectError('');
                        handleManualSyncRefresh();
                      }}
                      className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
                    >
                      Use Default URL
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={reconnectBusy}
                    className="px-4 py-2 rounded-xl bg-primary text-white text-xs font-extrabold hover:opacity-95 disabled:opacity-60 cursor-pointer"
                  >
                    {reconnectBusy ? 'Connecting...' : 'Save & Connect'}
                  </button>
                </div>
              </form>
            ) : (
              <form
                className="space-y-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!session) return;
                  setReconnectBusy(true);
                  setReconnectError('');
                  try {
                    const res = await apiFetch<{
                      token: string;
                      expiresAt: number;
                      user: {
                        id: string;
                        schoolId: string;
                        username: string;
                        fullName: string;
                        role: UserSession['role'];
                        mustChangePin?: boolean;
                        isPlatformOwner?: boolean;
                      };
                    }>('/api/auth/login', {
                      method: 'POST',
                      body: {
                        schoolCode: session.schoolId,
                        username: session.username,
                        pin: reconnectPin,
                      },
                      skipAuth: true,
                    });
                    if (!res.ok || !res.data) {
                      setReconnectError(res.error || 'Incorrect PIN or password.');
                      return;
                    }
                    setOnlineToken(res.data.token);
                    localStorage.setItem('skip_demo_seed', 'true');
                    await cacheUserFromServer(res.data.user, reconnectPin);
                    const upgraded = upgradeStoredSessionToOnline(session, res.data.user);
                    setCloudSessionReady(true);
                    setReconnectPin('');
                    setShowCloudConnectModal(false);
                    setSyncStatusPatch({
                      state: 'syncing',
                      source: 'cloud',
                      noBackend: false,
                      authRequired: false,
                      lastError: null,
                    });
                    await syncPendingQueue();
                    const pulled = await pullCloudTruth({ schoolId: upgraded.schoolId, forceFull: true });
                    applyPullResultToStatus(pulled);
                  } finally {
                    setReconnectBusy(false);
                  }
                }}
              >
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 text-xs space-y-1">
                  <p>
                    <span className="text-slate-500">School:</span>{' '}
                    <strong className="font-mono text-[#111111] dark:text-white">{session?.schoolId}</strong>
                  </p>
                  <p>
                    <span className="text-slate-500">Username:</span>{' '}
                    <strong className="font-mono text-[#111111] dark:text-white">{session?.username}</strong>
                  </p>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    PIN or Password
                  </label>
                  <input
                    type="password"
                    required
                    autoFocus
                    value={reconnectPin}
                    onChange={(e) => {
                      setReconnectPin(e.target.value);
                      setReconnectError('');
                    }}
                    placeholder="Enter your PIN or password"
                    className="input-field text-sm"
                  />
                </div>
                {reconnectError && (
                  <p className="text-xs font-bold text-rose-600 dark:text-rose-400">{reconnectError}</p>
                )}
                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={reconnectBusy}
                    onClick={() => setShowCloudConnectModal(false)}
                    className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={reconnectBusy}
                    className="px-4 py-2 rounded-xl bg-primary text-white text-xs font-extrabold hover:opacity-95 disabled:opacity-60 cursor-pointer"
                  >
                    {reconnectBusy ? 'Connecting...' : 'Verify & Sync Live'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
      {logoutModal && (
        <div
          className="fixed inset-0 bg-black/60 z-[95] flex items-center justify-center p-4 backdrop-blur-xs"
          onClick={() => !logoutModal.busy && setLogoutModal(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-black text-[#111111] dark:text-white">
              {logoutModal.offlineBlocked ? 'Sign Out Needs Internet' : 'Unsent Offline Changes'}
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {logoutModal.offlineBlocked
                ? 'Server sign-out requires an active internet connection so your session token can be revoked securely on Cloudflare D1.'
                : `You have ${logoutModal.unsentCount} unsent action(s) in your offline outbox. They will stay safely locked to @${session.username} on this device until you sign back in. Cached school data will be cleared on sign-out.`}
            </p>
            {logoutModal.unsentCount > 0 && logoutModal.offlineBlocked && (
              <p className="text-xs font-bold text-amber-700 dark:text-amber-300">
                Reminder: {logoutModal.unsentCount} queued offline change(s) are still awaiting upload in Sync Centre.
              </p>
            )}
            {logoutModal.error && (
              <p className="text-xs font-bold text-rose-600 dark:text-rose-400">{logoutModal.error}</p>
            )}
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={logoutModal.busy}
                onClick={() => setLogoutModal(null)}
                className="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                Keep Working
              </button>
              {canUseSyncCentre && (
                <button
                  type="button"
                  disabled={logoutModal.busy}
                  onClick={() => {
                    setLogoutModal(null);
                    navigateView('sync-centre');
                  }}
                  className="px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold text-[#111111] dark:text-white cursor-pointer"
                >
                  Open Sync Centre
                </button>
              )}
              <button
                type="button"
                disabled={logoutModal.offlineBlocked || logoutModal.busy}
                onClick={() => {
                  setLogoutModal((prev) => (prev ? { ...prev, busy: true } : prev));
                  void completeSignOutAndPurge(true);
                }}
                className="px-4 py-2 rounded-xl bg-rose-600 text-white text-xs font-extrabold hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
              >
                {logoutModal.offlineBlocked
                  ? 'Needs internet'
                  : logoutModal.busy
                    ? 'Signing Out...'
                    : 'Sign Out & Lock Outbox'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
