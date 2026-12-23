import { useState, useEffect } from 'react';
import { Menu, ArrowLeft, Cloud, CloudOff, RefreshCw, Settings as SettingsIcon, X } from 'lucide-react';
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
import AuthPage from './views/AuthPage';
import LockScreen from './components/LockScreen';
import GlobalSearch from './components/GlobalSearch';
import {
  seedInitialData,
  autoLinkStudentAccounts,
  getCurrentSession,
  setCurrentSession,
  wipeOtherSchoolsLocalData,
} from './db';
import type { UserSession } from './types';
import LegalModal from './components/LegalModal';
import { apiFetch, canCallCloudApi, restoreOnlineSession, setOnlineToken } from './services/apiClient';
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

const TEACHER_ALLOWED_VIEWS = new Set<ViewType>([
  'dashboard',
  'classes',
  'assignments',
  'students',
  'fees',
  'notices',
  'school-website',
  'school-ai',
  'settings',
]);

const BURSAR_ALLOWED_VIEWS = new Set<ViewType>([
  'fees',
  'fee-verification',
  'students',
  'notices',
  'school-website',
  'school-ai',
  'settings',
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

  useEffect(() => {
    let cancelled = false;
    installCloudSyncHooks();
    registerOnlineSyncHandler(async (forceFull) => {
      const current = getCurrentSession();
      if (!current) return;
      const result = forceFull
        ? await pullCloudTruth({ schoolId: current.schoolId, forceFull: true })
        : await checkCloudVersionAndPull(current.schoolId);
      if (cancelled || !result) return;
      if (result.authRequired) {
        setSyncStatusPatch({
          state: 'offline',
          source: 'local',
          authRequired: true,
          lastError: 'Session expired — sign in again to resume real-time sync.',
        });
      } else if (result.online) {
        setSyncStatusPatch({
          state: 'online',
          source: 'cloud',
          authRequired: false,
          lastError: result.error || null,
          lastSyncedAt: result.syncedAt,
        });
      } else {
        setSyncStatusPatch({
          state: 'offline',
          source: 'local',
          lastError: result.error || null,
        });
      }
    });

    // Only seed offline demo data when not already authenticated online
    const existingSession = getCurrentSession();
    if (!existingSession || existingSession.authMode !== 'online') {
      seedInitialData()
        .then(() => autoLinkStudentAccounts(getCurrentSession()?.schoolId))
        .catch(console.error);
    }

    // Restore persistent HttpOnly cookie session on refresh / phone reopen and pull cloud truth immediately
    if (existingSession) {
      void (async () => {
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
          setCloudSessionReady(true);
          setSyncStatusPatch({ state: 'syncing', source: 'cloud', authRequired: false, lastError: null });
          await syncPendingQueue();
          const pulled = await pullCloudTruth({
            schoolId: restored.user?.schoolId || existingSession.schoolId,
            forceFull: true,
          });
          if (cancelled) return;
          if (pulled.authRequired) {
            setCloudSessionReady(false);
            setSyncStatusPatch({
              state: 'offline',
              source: 'local',
              authRequired: true,
              lastError: 'Session expired — sign in again to resume real-time sync.',
            });
          } else if (pulled.online) {
            setSyncStatusPatch({
              state: 'online',
              source: 'cloud',
              authRequired: false,
              lastError: pulled.error || null,
              lastSyncedAt: pulled.syncedAt,
            });
          } else {
            setSyncStatusPatch({
              state: 'offline',
              source: 'local',
              lastError: pulled.error || null,
            });
          }
        } else if (restored.status === 'unauthenticated' && existingSession.authMode === 'online') {
          setCloudSessionReady(false);
          setSyncStatusPatch({
            state: 'offline',
            source: 'local',
            authRequired: true,
            lastError: 'Session expired — sign in again to resume real-time sync.',
          });
        } else if (restored.status === 'offline') {
          setSyncStatusPatch({ state: 'offline', source: 'local' });
        }
      })();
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
      if (res.authRequired) {
        setCloudSessionReady(false);
        setSyncStatusPatch({
          state: 'offline',
          source: 'local',
          authRequired: true,
          lastError: 'Session expired — sign in again to resume real-time sync.',
        });
      } else if (res.online) {
        setSyncStatusPatch({
          state: 'online',
          source: 'cloud',
          authRequired: false,
          lastError: res.error || null,
          lastSyncedAt: res.syncedAt,
        });
      } else if (res.error) {
        setSyncStatusPatch({
          state: 'offline',
          source: 'local',
          lastError: res.error,
        });
      }
    });
  }, [session?.schoolId, session?.userId, session?.authMode, cloudSessionReady]);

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
        setSyncStatusPatch(
          pulled.authRequired
            ? { state: 'offline', source: 'local', authRequired: true, lastError: 'Session expired — please sign in again.' }
            : pulled.online
              ? { state: 'online', source: 'cloud', authRequired: false, lastError: pulled.error || null, lastSyncedAt: pulled.syncedAt }
              : { state: 'offline', source: 'local', lastError: pulled.error || null }
        );
      })();
    } else {
      setCloudSessionReady(false);
    }
  };

  const handleSignOut = () => {
    if (canCallCloudApi()) {
      void apiFetch('/api/auth/logout', { method: 'POST' });
    }
    setCloudSessionReady(false);
    setOnlineToken(null);
    setCurrentSession(null);
    setSession(null);
    setIsSidebarOpen(false);
    setUnauthPage('landing');
  };

  useEffect(() => {
    const onSetupDone = () => setSetupDoneVersion((v) => v + 1);
    window.addEventListener('comfort:school-setup-done', onSetupDone);
    return () => window.removeEventListener('comfort:school-setup-done', onSetupDone);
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
      case 'dashboard': return <Dashboard />;
      case 'students': return <Students />;
      case 'classes': return <Classes />;
      case 'assignments': return <Assignments />;
      case 'staff': return <StaffView />;
      case 'fees': return <Fees />;
      case 'fee-verification': return <FeeVerification />;
      case 'parent-portal': return <ParentPortal />;
      case 'student-portal': return <StudentPortal />;
      case 'super-admin': return session.role === 'PlatformOwner' ? <SuperAdminPortal /> : <Dashboard />;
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
      case 'settings': return <Settings onSignOut={handleSignOut} />;
      default: return isStudent ? <StudentPortal /> : isParent ? <ParentPortal /> : <Dashboard />;
    }
  };

  return (
    <div className="flex h-screen overflow-hidden font-sans bg-white text-[#111111] dark:bg-slate-950 dark:text-slate-100 transition-colors duration-200">
      {isAppLocked && <LockScreen onUnlock={() => setIsAppLocked(false)} />}

      <Sidebar
        currentView={effectiveView}
        onChangeView={navigateView}
        isOpen={isSidebarOpen}
        onClose={() => setIsSidebarOpen(false)}
        toggleTheme={toggleTheme}
        isDark={isDark}
        onSignOut={handleSignOut}
      />

      <main className="flex-1 flex flex-col min-w-0 overflow-hidden bg-white dark:bg-slate-950">
        <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 py-3 flex items-center justify-between gap-4 transition-colors z-10 print:hidden relative">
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
            <button
              type="button"
              onClick={() => {
                setSyncStatusPatch({ state: 'syncing' });
                void (async () => {
                  const current = getCurrentSession();
                  if (!canCallCloudApi() && current) {
                    const restored = await restoreOnlineSession();
                    if (restored.status === 'unauthenticated' && current.authMode === 'online') {
                      setSyncStatusPatch({ state: 'offline', source: 'local', authRequired: true });
                      return;
                    }
                  }
                  const res = await syncPendingQueue();
                  if (!res.offline && current) {
                    const pulled = await pullCloudTruth({ schoolId: current.schoolId, forceFull: true });
                    setSyncStatusPatch(
                      pulled.authRequired
                        ? { state: 'offline', source: 'local', authRequired: true, lastError: 'Session expired — please sign in again.' }
                        : pulled.online
                          ? { state: 'online', source: 'cloud', authRequired: false, lastError: pulled.error || null, lastSyncedAt: pulled.syncedAt }
                          : { state: 'offline', source: 'local', lastError: pulled.error || null }
                    );
                  }
                })();
              }}
              disabled={syncStatus.state === 'syncing'}
              title={
                syncStatus.state === 'syncing'
                  ? 'Syncing with cloud database...'
                  : syncStatus.authRequired
                    ? 'Cloud session expired — sign out and sign back in once to resume multi-device sync'
                    : syncStatus.lastError
                      ? `${syncStatus.lastError} — tap to retry`
                      : syncStatus.pendingCount > 0
                        ? `${syncStatus.pendingCount} pending change(s) queued — tap to sync now`
                        : syncStatus.state === 'offline'
                          ? 'Offline (showing local cache) — retrying automatically'
                          : `Cloud database live (real-time sync active)${syncStatus.lastSyncedAt ? ` — last synced ${new Date(syncStatus.lastSyncedAt).toLocaleTimeString()}` : ''} — tap to refresh now`
              }
              className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-[11px] sm:text-xs font-bold border transition-colors cursor-pointer shrink-0 ${
                syncStatus.authRequired || (syncStatus.state === 'offline' && !!syncStatus.lastError)
                  ? 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-500/30 hover:bg-rose-100'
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
                  <CloudOff className="w-3.5 h-3.5" />
                  <span>Re-login</span>
                </>
              ) : syncStatus.state === 'offline' ? (
                <>
                  <CloudOff className="w-3.5 h-3.5" />
                  <span>{syncStatus.pendingCount > 0 ? `Offline (${syncStatus.pendingCount})` : syncStatus.lastError ? 'Sync Error' : 'Local Cache'}</span>
                </>
              ) : syncStatus.pendingCount > 0 ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{syncStatus.pendingCount} Pending</span>
                </>
              ) : (
                <>
                  <Cloud className="w-3.5 h-3.5" />
                  <span>Cloud Live</span>
                </>
              )}
            </button>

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
    </div>
  );
}
