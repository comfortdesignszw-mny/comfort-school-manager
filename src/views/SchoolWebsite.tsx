import { useEffect, useState } from 'react';
import {
  Building2,
  ShieldCheck,
  Banknote,
  ArrowRight,
  LogIn,
  Sun,
  Moon,
  GraduationCap,
  Users,
  WifiOff,
  CheckCircle2,
  Workflow,
  MapPin,
} from 'lucide-react';
import { getCurrentSession } from '../db';
import { useCloudSettings } from '../hooks/useCloudSettings';
import LegalModal, { type LegalDocType } from '../components/LegalModal';

interface SchoolWebsiteProps {
  isLandingPage?: boolean;
  onNavigateToAuth?: (mode: 'signin' | 'register') => void;
  isDark?: boolean;
  toggleTheme?: () => void;
}

export default function SchoolWebsite({
  isLandingPage = false,
  onNavigateToAuth,
  isDark = false,
  toggleTheme,
}: SchoolWebsiteProps) {
  const [activeLegalDoc, setActiveLegalDoc] = useState<LegalDocType | null>(null);
  const session = isLandingPage ? null : getCurrentSession();
  const liveSchoolSettings = useCloudSettings(session?.schoolId || 'comfort-academy');
  const currentSchoolSettings = session ? liveSchoolSettings : null;

  useEffect(() => {
    const titleName = currentSchoolSettings?.schoolName
      ? `${currentSchoolSettings.schoolName} — Comfort School Manager`
      : 'Comfort School Manager — School Administration & Portals';
    document.title = titleName;
  }, [currentSchoolSettings?.schoolName]);

  const handleAction = (mode: 'signin' | 'register') => {
    if (onNavigateToAuth) {
      onNavigateToAuth(mode);
    }
  };

  return (
    <div
      className={
        isLandingPage
          ? 'min-h-screen bg-white text-[#111111] dark:bg-slate-950 dark:text-slate-100 flex flex-col transition-colors duration-200 safe-x'
          : 'space-y-10 max-w-6xl mx-auto pb-12 safe-x'
      }
    >
      {/* Top Navbar when shown as the unauthenticated Landing Page */}
      {isLandingPage && (
        <header className="sticky top-0 z-30 bg-white/95 dark:bg-slate-950/95 backdrop-blur-sm border-b border-slate-200 dark:border-slate-800 safe-top">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-primary text-white flex items-center justify-center shrink-0 shadow-sm">
                <GraduationCap className="w-6 h-6" />
              </div>
              <div className="min-w-0">
                <span className="font-black text-base sm:text-lg text-[#111111] dark:text-white tracking-tight block truncate">
                  Comfort School Manager
                </span>
                <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 hidden sm:block leading-none">
                  School Administration Made Simple
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 sm:gap-3 shrink-0">
              {toggleTheme && (
                <button
                  onClick={toggleTheme}
                  className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-[#111111] dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                  title={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
                  aria-label={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
                >
                  {isDark ? <Sun className="w-5 h-5 text-amber-400" /> : <Moon className="w-5 h-5 text-slate-700" />}
                </button>
              )}

              <button
                onClick={() => handleAction('signin')}
                className="min-h-[44px] px-3.5 sm:px-4 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-[#111111] dark:text-white font-bold text-sm hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors flex items-center gap-2 cursor-pointer"
              >
                <LogIn className="w-4 h-4 text-primary" />
                <span>Sign In</span>
              </button>

              <button
                onClick={() => handleAction('register')}
                className="min-h-[44px] px-3.5 sm:px-5 rounded-xl bg-primary text-white font-bold text-sm hover:opacity-95 shadow-sm transition-all flex items-center gap-2 cursor-pointer"
              >
                <Building2 className="w-4 h-4" />
                <span className="hidden sm:inline">Register School</span>
                <span className="sm:hidden">Register</span>
              </button>
            </div>
          </div>
        </header>
      )}

      <div className={isLandingPage ? 'flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-8 sm:py-12 space-y-12' : 'space-y-10'}>
        {/* Hero Section — Big bold human header, zero AI-style icons or labels */}
        <div className="bg-gradient-to-br from-[#0056b3] via-blue-700 to-indigo-900 text-white p-8 sm:p-12 md:p-16 rounded-3xl shadow-xl text-center space-y-6">
          <div className="inline-flex items-center gap-2 bg-white/15 text-blue-50 text-xs sm:text-sm px-4 py-1.5 rounded-full font-bold tracking-wide">
            <GraduationCap className="w-4 h-4" />
            <span>Built for Schools, Teachers &amp; Families</span>
          </div>
          <h1 className="text-4xl sm:text-5xl md:text-6xl font-black tracking-tight leading-tight text-white">
            Comfort School Manager
          </h1>
          <p className="text-base sm:text-xl text-blue-100 max-w-2xl mx-auto leading-relaxed font-medium">
            Run every part of your school from one calm, dependable place—admissions, attendance, fees, receipts, report cards, and parent updates, even when internet is slow.
          </p>
          <div className="pt-2 flex flex-wrap justify-center gap-3 sm:gap-4">
            <button
              onClick={() => handleAction('signin')}
              className="min-h-[48px] px-7 py-3 bg-white text-[#0056b3] font-extrabold rounded-2xl shadow-lg hover:bg-blue-50 transition-all flex items-center gap-2 cursor-pointer text-base"
            >
              <span>Explore Portals</span>
              <ArrowRight className="w-5 h-5" />
            </button>

            {onNavigateToAuth && (
              <>
                <button
                  onClick={() => handleAction('register')}
                  className="min-h-[48px] px-7 py-3 bg-white/15 hover:bg-white/25 text-white border border-white/30 font-extrabold rounded-2xl transition-all flex items-center gap-2 cursor-pointer text-base"
                >
                  <Building2 className="w-5 h-5" />
                  <span>Register a School</span>
                </button>
                <button
                  onClick={() => handleAction('signin')}
                  className="min-h-[48px] px-7 py-3 bg-slate-950/30 hover:bg-slate-950/45 text-white border border-white/20 font-bold rounded-2xl transition-all flex items-center gap-2 cursor-pointer text-base"
                >
                  <LogIn className="w-5 h-5" />
                  <span>Sign In</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Section Heading */}
        <div className="text-center max-w-2xl mx-auto space-y-2">
          <h2 className="text-3xl sm:text-4xl font-black text-[#111111] dark:text-white tracking-tight">
            Everything Your School Needs
          </h2>
          <p className="text-base text-slate-700 dark:text-slate-300">
            Clear, practical tools designed for busy administrators, classroom teachers, bursars, parents, and learners.
          </p>
        </div>

        {/* 4-Card Feature Grid (including Fully Automated Processes) */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-7 sm:p-8 rounded-2xl shadow-xs space-y-3">
            <div className="w-12 h-12 bg-blue-50 dark:bg-blue-500/15 text-[#0056b3] dark:text-blue-400 rounded-xl flex items-center justify-center">
              <Building2 className="w-6 h-6" />
            </div>
            <h3 className="text-2xl font-black text-[#111111] dark:text-white">Multi-School Isolation</h3>
            <p className="text-base text-slate-700 dark:text-slate-300 leading-relaxed">
              Every school works inside its own private workspace. One school can never view, search, or access another school’s records, contacts, or finances.
            </p>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-7 sm:p-8 rounded-2xl shadow-xs space-y-3">
            <div className="w-12 h-12 bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 rounded-xl flex items-center justify-center">
              <Banknote className="w-6 h-6" />
            </div>
            <h3 className="text-2xl font-black text-[#111111] dark:text-white">Fee Verification Workflow</h3>
            <p className="text-base text-slate-700 dark:text-slate-300 leading-relaxed">
              Parents submit EcoCash and bank transfer proofs. Bursars review, verify, and automatically update ledgers and issue official sequential receipts.
            </p>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-7 sm:p-8 rounded-2xl shadow-xs space-y-3">
            <div className="w-12 h-12 bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 rounded-xl flex items-center justify-center">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <h3 className="text-2xl font-black text-[#111111] dark:text-white">Private &amp; Secure Access</h3>
            <p className="text-base text-slate-700 dark:text-slate-300 leading-relaxed">
              Role-based and relationship-based security protects every student file. Parents see only linked children; students see only their own results and attendance.
            </p>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-7 sm:p-8 rounded-2xl shadow-xs space-y-3">
            <div className="w-12 h-12 bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-400 rounded-xl flex items-center justify-center">
              <Workflow className="w-6 h-6" />
            </div>
            <h3 className="text-2xl font-black text-[#111111] dark:text-white">
              Fully Automated processes for easy management
            </h3>
            <p className="text-base text-slate-700 dark:text-slate-300 leading-relaxed">
              Built with simple workflows and automated tasks to make sure every job is done fast and efficiently and saves time—from calculating totals and balances to updating ledgers and preparing receipts.
            </p>
          </div>
        </div>

        {/* Highlights Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 rounded-2xl flex items-center gap-3">
            <Users className="w-6 h-6 text-[#0056b3] dark:text-blue-400 shrink-0" />
            <div>
              <p className="font-bold text-sm text-[#111111] dark:text-white">Role-Based Portals</p>
              <p className="text-xs text-slate-600 dark:text-slate-400">Admin, Bursar, Teacher, Parent &amp; Student</p>
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 rounded-2xl flex items-center gap-3">
            <WifiOff className="w-6 h-6 text-emerald-700 dark:text-emerald-400 shrink-0" />
            <div>
              <p className="font-bold text-sm text-[#111111] dark:text-white">Offline-First Ready</p>
              <p className="text-xs text-slate-600 dark:text-slate-400">Keep working even with low connectivity</p>
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 rounded-2xl flex items-center gap-3">
            <CheckCircle2 className="w-6 h-6 text-indigo-700 dark:text-indigo-400 shrink-0" />
            <div>
              <p className="font-bold text-sm text-[#111111] dark:text-white">Quick Onboarding</p>
              <p className="text-xs text-slate-600 dark:text-slate-400">Register your school in minutes</p>
            </div>
          </div>
        </div>

        {/* Own School Profile (ONLY visible inside authenticated app, showing ONLY public contact address) */}
        {!isLandingPage && currentSchoolSettings && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 sm:p-8 rounded-3xl shadow-xs space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                {currentSchoolSettings.schoolLogo ? (
                  <img
                    src={currentSchoolSettings.schoolLogo}
                    alt="School Logo"
                    className="w-14 h-14 object-contain rounded-xl border border-slate-200 dark:border-slate-700 bg-white p-1 shrink-0"
                  />
                ) : (
                  <div className="w-14 h-14 rounded-xl bg-primary text-white flex items-center justify-center font-black text-xl shrink-0">
                    {(currentSchoolSettings.schoolName || 'S').charAt(0)}
                  </div>
                )}
                <div>
                  <span className="text-xs font-extrabold uppercase tracking-wider text-primary dark:text-blue-400">
                    Your School Profile
                  </span>
                  <h2 className="text-2xl sm:text-3xl font-black text-[#111111] dark:text-white">
                    {currentSchoolSettings.schoolName}
                  </h2>
                  {currentSchoolSettings.schoolMotto && (
                    <p className="text-sm text-slate-600 dark:text-slate-400 italic">
                      {currentSchoolSettings.schoolMotto}
                    </p>
                  )}
                </div>
              </div>
            </div>

            {currentSchoolSettings.schoolAddress && (
              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex items-start gap-2.5 text-sm text-slate-700 dark:text-slate-300">
                <MapPin className="w-5 h-5 text-primary dark:text-blue-400 shrink-0 mt-0.5" />
                <div>
                  <span className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Public Contact Address
                  </span>
                  <span className="font-semibold text-[#111111] dark:text-white">
                    {currentSchoolSettings.schoolAddress}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer when shown as the unauthenticated Landing Page */}
      {isLandingPage && (
        <footer className="border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 py-6 safe-bottom">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-600 dark:text-slate-400">
            <div className="text-center sm:text-left space-y-1">
              <p className="font-bold text-[#111111] dark:text-slate-200">
                &copy; 2026 Comfort School Manager. All Rights Reserved.
              </p>
              <p>Designed by Comfort Designs</p>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-3 font-bold text-primary dark:text-blue-400">
              <button
                onClick={() => setActiveLegalDoc('terms')}
                className="hover:underline cursor-pointer"
              >
                Terms of Use
              </button>
              <span className="text-slate-300 dark:text-slate-700">|</span>
              <button
                onClick={() => setActiveLegalDoc('privacy')}
                className="hover:underline cursor-pointer"
              >
                Privacy Policy (CDPA &amp; SI 155 of 2024)
              </button>
            </div>
          </div>
        </footer>
      )}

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
