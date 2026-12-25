import { useState } from 'react';
import {
  LayoutDashboard,
  Users,
  GraduationCap,
  Banknote,
  ClipboardList,
  Settings as SettingsIcon,
  Sun,
  Moon,
  Contact,
  ShieldCheck,
  DollarSign,
  MessageSquareText,
  Globe,
  BookOpen,
  LogOut,
  FileText,
  RefreshCw,
  BookMarked,
  Bus,
  Building2,
  Utensils,
  Trophy,
  PenTool,
  CreditCard,
  BellRing,
  Scale,
} from 'lucide-react';
import { useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession } from '../db';
import { PWAInstallButton } from './PWAInstallButton';
import { useCloudSettings } from '../hooks/useCloudSettings';
import { getSyncStatus, subscribeSyncStatus } from '../services/syncService';

export type ViewType =
  | 'dashboard'
  | 'students'
  | 'classes'
  | 'assignments'
  | 'fees'
  | 'notices'
  | 'settings'
  | 'staff'
  | 'parent-portal'
  | 'student-portal'
  | 'fee-verification'
  | 'super-admin'
  | 'governance'
  | 'school-ai'
  | 'school-website'
  | 'sync-centre'
  | 'library'
  | 'transport'
  | 'hostel'
  | 'cafeteria'
  | 'co-curricular'
  | 'e-signatures'
  | 'payment-gateway'
  | 'web-push';

interface SidebarProps {
  currentView: ViewType;
  onChangeView: (view: ViewType) => void;
  isOpen: boolean;
  onClose: () => void;
  toggleTheme: () => void;
  isDark: boolean;
  onSignOut: () => void;
}

export default function Sidebar({
  currentView,
  onChangeView,
  isOpen,
  onClose,
  toggleTheme,
  isDark,
  onSignOut,
}: SidebarProps) {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const settings = useCloudSettings(activeSchoolId);
  const [fontSizeClass, setFontSizeClass] = useState<string>(() => localStorage.getItem('app_font_size') || 'text-base');
  const [syncBadgeCount, setSyncBadgeCount] = useState<number>(() => {
    const s = getSyncStatus();
    return s.pendingCount + (s.failedCount || 0) + (s.conflictCount || 0);
  });

  useEffect(() => {
    return subscribeSyncStatus((s) => {
      setSyncBadgeCount(s.pendingCount + (s.failedCount || 0) + (s.conflictCount || 0));
    });
  }, []);

  const changeFontSize = (size: string) => {
    setFontSizeClass(size);
    localStorage.setItem('app_font_size', size);
    document.documentElement.className = isDark ? `dark ${size}` : size;
  };

  const role = session?.role;
  const isPlatformOwner = role === 'PlatformOwner';
  const isStudent = role === 'Student';
  const isParent = role === 'Parent';
  const isTeacher = role === 'Teacher';
  const isBursar = role === 'Bursar';
  const canVerifyFees =
    isBursar || isPlatformOwner || role === 'TenantAdmin' || role === 'HeadTeacher';

  const pendingProofCount =
    useLiveQuery(async () => {
      if (!canVerifyFees) return 0;
      const all = await db.paymentProofs.toArray();
      return all.filter(
        (p) =>
          p.status === 'Pending' &&
          (!p.schoolId || p.schoolId.toLowerCase() === activeSchoolId.toLowerCase())
      ).length;
    }, [canVerifyFees, activeSchoolId]) || 0;

  let menuItems: ReadonlyArray<{ id: ViewType; label: string; icon: typeof LayoutDashboard }>;

  if (isStudent) {
    menuItems = [
      { id: 'student-portal', label: 'Student Portal', icon: BookOpen },
      { id: 'school-ai', label: 'Quick Answers', icon: MessageSquareText },
      { id: 'school-website', label: 'School Website', icon: Globe },
      { id: 'notices', label: 'Noticeboard', icon: ClipboardList },
      { id: 'settings', label: 'Settings', icon: SettingsIcon },
    ];
  } else if (isParent) {
    menuItems = [
      { id: 'parent-portal', label: 'Parent Portal', icon: Users },
      { id: 'school-website', label: 'School Website', icon: Globe },
      { id: 'notices', label: 'Noticeboard', icon: ClipboardList },
      { id: 'settings', label: 'Settings', icon: SettingsIcon },
    ];
  } else if (isTeacher) {
    menuItems = [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { id: 'classes', label: 'My Classes', icon: GraduationCap },
      { id: 'assignments', label: 'Assignments & Grading', icon: FileText },
      { id: 'students', label: 'Students & Attendance', icon: Users },
      { id: 'parent-portal', label: 'Parents (Read-Only)', icon: Users },
      { id: 'fees', label: 'Fees Status (Read-Only)', icon: Banknote },
      { id: 'notices', label: 'Noticeboard', icon: ClipboardList },
      { id: 'school-website', label: 'School Website', icon: Globe },
      { id: 'school-ai', label: 'Quick Answers', icon: MessageSquareText },
      { id: 'sync-centre', label: 'Sync Centre', icon: RefreshCw },
      { id: 'settings', label: 'Settings', icon: SettingsIcon },
    ];
  } else if (isBursar) {
    menuItems = [
      { id: 'fees', label: 'Fees Ledger', icon: Banknote },
      { id: 'fee-verification', label: 'Fee Verification', icon: DollarSign },
      { id: 'students', label: 'Students', icon: Users },
      { id: 'parent-portal', label: 'Parents (Read-Only)', icon: Users },
      { id: 'notices', label: 'Noticeboard', icon: ClipboardList },
      { id: 'school-website', label: 'School Website', icon: Globe },
      { id: 'school-ai', label: 'Quick Answers', icon: MessageSquareText },
      { id: 'sync-centre', label: 'Sync Centre', icon: RefreshCw },
      { id: 'settings', label: 'Settings', icon: SettingsIcon },
    ];
  } else {
    menuItems = [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { id: 'students', label: 'Students', icon: Users },
      { id: 'classes', label: 'Classes', icon: GraduationCap },
      { id: 'assignments', label: 'Assignments & Grading', icon: FileText },
      { id: 'staff', label: 'Staff Section', icon: Contact },
      { id: 'fees', label: 'Fees Ledger', icon: Banknote },
      { id: 'fee-verification', label: 'Fee Verification', icon: DollarSign },
      { id: 'parent-portal', label: 'Parent Portal', icon: Users },
      { id: 'student-portal', label: 'Student Portal', icon: BookOpen },
      ...(isPlatformOwner ? [{ id: 'super-admin' as ViewType, label: 'Platform Super Admin', icon: ShieldCheck }] : []),
      { id: 'school-ai', label: 'Quick Answers', icon: MessageSquareText },
      { id: 'school-website', label: 'School Website', icon: Globe },
      { id: 'notices', label: 'Noticeboard', icon: ClipboardList },
      { id: 'governance', label: 'Governance & CDPA', icon: Scale },
      { id: 'sync-centre', label: 'Sync Centre', icon: RefreshCw },
      { id: 'settings', label: 'Settings', icon: SettingsIcon },
    ];
  }

  const campusItems: ReadonlyArray<{ id: ViewType; label: string; icon: typeof LayoutDashboard }> = [
    { id: 'library', label: 'Library', icon: BookMarked },
    { id: 'transport', label: 'Transport', icon: Bus },
    { id: 'hostel', label: 'Hostel', icon: Building2 },
    { id: 'cafeteria', label: 'Cafeteria', icon: Utensils },
    { id: 'co-curricular', label: 'Co-curricular', icon: Trophy },
    { id: 'e-signatures', label: 'E-signatures', icon: PenTool },
  ];

  const futureItems: ReadonlyArray<{ id: ViewType; label: string; icon: typeof LayoutDashboard }> = [
    ...(isBursar || isPlatformOwner || role === 'TenantAdmin' || role === 'HeadTeacher'
      ? [{ id: 'payment-gateway' as ViewType, label: 'Paynow Gateway', icon: CreditCard }]
      : []),
    { id: 'web-push', label: 'Web Push & Digest', icon: BellRing },
  ];

  return (
    <>
      {isOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-20 lg:hidden"
          onClick={onClose}
        />
      )}

      <aside
        className={`
          fixed lg:static inset-y-0 left-0 z-30
          w-64 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 transform transition-transform duration-200 ease-in-out
          ${isOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}
          flex flex-col text-[#111111] dark:text-slate-100
        `}
      >
        <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center gap-3 bg-white dark:bg-slate-900">
          <img
            src="/pwa-192x192.png"
            alt="Comfort School Manager"
            referrerPolicy="no-referrer"
            className="w-10 h-10 rounded-xl shrink-0 shadow-sm object-cover"
          />
          <div className="min-w-0 flex flex-col gap-0.5">
            <h1
              className="font-extrabold text-[1rem] text-[#111111] dark:text-white tracking-tight leading-tight truncate"
              title="Comfort School Manager"
            >
              Comfort School Manager
            </h1>
            <p className="text-[11px] text-slate-600 dark:text-blue-400 font-medium truncate">Enterprise Multi-School System</p>
          </div>
        </div>

        {session && (
          <div className="px-5 py-3 bg-blue-50/70 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-xs">
            <span className="font-bold text-[#111111] dark:text-white block truncate">{session.fullName}</span>
            <span className="text-[10px] text-[#0056b3] dark:text-blue-400 uppercase font-extrabold">{session.role}</span>
          </div>
        )}

        {(settings.schoolName || settings.schoolLogo) && (
          <div className="px-5 py-3 flex items-center gap-3 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
            {settings.schoolLogo ? (
              <img src={settings.schoolLogo} alt="Logo" referrerPolicy="no-referrer" className="w-8 h-8 object-contain shrink-0 bg-white rounded border border-slate-200" />
            ) : (
              <div className="w-8 h-8 rounded bg-primary text-white flex items-center justify-center font-bold shrink-0 text-sm">
                {settings.schoolName.charAt(0) || 'S'}
              </div>
            )}
            <div className="font-semibold text-sm text-[#111111] dark:text-slate-100 truncate leading-tight">
              {settings.schoolName}
            </div>
          </div>
        )}

        <nav className="flex-1 overflow-y-auto py-3 bg-white dark:bg-slate-900">
          <ul className="space-y-1 px-3">
            {menuItems.map((item) => {
              const Icon = item.icon;
              const isActive = currentView === item.id;
              return (
                <li key={item.id}>
                  <button
                    onClick={() => {
                      onChangeView(item.id);
                      onClose();
                    }}
                    className={`
                      w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all duration-150 cursor-pointer
                      ${isActive
                        ? 'bg-blue-50 text-[#0056b3] dark:bg-blue-500/20 dark:text-blue-300 font-bold'
                        : 'text-slate-700 hover:bg-slate-100 hover:text-[#111111] dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white'}
                    `}
                  >
                    <Icon className="w-5 h-5 shrink-0" />
                    <span className="truncate flex-1 text-left">{item.label}</span>
                    {item.id === 'fee-verification' && pendingProofCount > 0 && (
                      <span
                        className="px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[10px] font-black shadow-xs"
                        title={`${pendingProofCount} parent payment proof(s) awaiting verification`}
                      >
                        {pendingProofCount}
                      </span>
                    )}
                    {item.id === 'sync-centre' && syncBadgeCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-[10px] font-black">
                        {syncBadgeCount}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>

          {!isStudent && !isParent && (
            <div className="mt-5 pt-4 border-t border-slate-200 dark:border-slate-800 px-3 space-y-3">
              <div>
                <p className="px-3 mb-1.5 text-[11px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Campus (Under Dev)
                </p>
                <ul className="space-y-0.5">
                  {campusItems.map((item) => {
                    const Icon = item.icon;
                    const isActive = currentView === item.id;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => {
                            onChangeView(item.id);
                            onClose();
                          }}
                          className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-all cursor-pointer ${
                            isActive
                              ? 'bg-amber-50 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200 font-bold'
                              : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white'
                          }`}
                        >
                          <Icon className="w-4 h-4 shrink-0" />
                          <span className="truncate flex-1 text-left">{item.label}</span>
                          <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-500/20 text-amber-900 dark:text-amber-300 text-[10px] font-extrabold">
                            Soon
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>

              <div>
                <p className="px-3 mb-1.5 text-[11px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Future Modules
                </p>
                <ul className="space-y-0.5">
                  {futureItems.map((item) => {
                    const Icon = item.icon;
                    const isActive = currentView === item.id;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => {
                            onChangeView(item.id);
                            onClose();
                          }}
                          className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-all cursor-pointer ${
                            isActive
                              ? 'bg-amber-50 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200 font-bold'
                              : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white'
                          }`}
                        >
                          <Icon className="w-4 h-4 shrink-0" />
                          <span className="truncate flex-1 text-left">{item.label}</span>
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-extrabold">
                            Planned
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </div>
          )}
        </nav>

        <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-2.5 bg-white dark:bg-slate-900">
          <div className="flex justify-between items-center bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 p-1.5 rounded-lg text-xs font-bold">
            <span className="text-slate-600 dark:text-slate-300 px-2">Font Size:</span>
            <div className="flex gap-1">
              <button
                onClick={() => changeFontSize('text-sm')}
                className={`px-2 py-1 rounded cursor-pointer ${fontSizeClass === 'text-sm' ? 'bg-primary text-white shadow' : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'}`}
              >
                A
              </button>
              <button
                onClick={() => changeFontSize('text-base')}
                className={`px-2 py-1 rounded cursor-pointer ${fontSizeClass === 'text-base' ? 'bg-primary text-white shadow' : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'}`}
              >
                A+
              </button>
              <button
                onClick={() => changeFontSize('text-lg')}
                className={`px-2 py-1 rounded cursor-pointer ${fontSizeClass === 'text-lg' ? 'bg-primary text-white shadow' : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'}`}
              >
                A++
              </button>
            </div>
          </div>

          <PWAInstallButton />

          <button
            onClick={toggleTheme}
            className="w-full min-h-[44px] flex items-center justify-center gap-2 px-4 py-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded-lg text-sm font-bold text-[#111111] dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
          >
            {isDark ? (
              <>
                <Sun className="w-4 h-4 text-amber-400" /> Light Mode
              </>
            ) : (
              <>
                <Moon className="w-4 h-4 text-slate-700" /> Dark Mode
              </>
            )}
          </button>

          <button
            onClick={onSignOut}
            className="w-full min-h-[44px] flex items-center justify-center gap-2 px-4 py-2 border border-red-200 dark:border-red-500/30 bg-white dark:bg-slate-900 rounded-lg text-sm font-bold text-[#B00020] dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors cursor-pointer"
          >
            <LogOut className="w-4 h-4" /> Sign Out
          </button>
        </div>
      </aside>
    </>
  );
}
