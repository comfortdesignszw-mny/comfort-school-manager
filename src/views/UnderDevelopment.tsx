import React from 'react';
import {
  ArrowLeft,
  BookMarked,
  Bus,
  Building2,
  Utensils,
  Trophy,
  PenTool,
  CreditCard,
  BellRing,
  Clock,
  CheckCircle2,
} from 'lucide-react';
import type { ViewType } from '../components/Sidebar';

export interface UnderDevConfig {
  id: ViewType;
  title: string;
  category: 'Campus Module' | 'Future Integration';
  summary: string;
  plannedItems: string[];
  icon: typeof BookMarked;
}

export const UNDER_DEV_MODULES: Record<string, UnderDevConfig> = {
  library: {
    id: 'library',
    title: 'Library Management',
    category: 'Campus Module',
    summary: 'Track books, barcodes, borrower history, due dates, and late-return reminders for every learner and staff member.',
    plannedItems: [
      'Book catalogue with ISBN, shelf location, and stock count',
      'Issue, return, and renewal tracking linked to learner profiles',
      'Overdue notices and lost-book fee hooks',
    ],
    icon: BookMarked,
  },
  transport: {
    id: 'transport',
    title: 'School Transport',
    category: 'Campus Module',
    summary: 'Manage bus routes, pickup stops, vehicle assignments, driver details, and learner transport enrolment.',
    plannedItems: [
      'Routes, pickup points, and daily manifests',
      'Driver and vehicle compliance dates',
      'Optional term transport fee links',
    ],
    icon: Bus,
  },
  hostel: {
    id: 'hostel',
    title: 'Hostel & Boarding',
    category: 'Campus Module',
    summary: 'Organise dormitories, bed allocations, matron/patron duty rosters, and boarding exeat permissions.',
    plannedItems: [
      'Dormitory blocks, rooms, and bed assignments',
      'Evening roll call and visitor/exeat log',
      'Boarding fee link per term',
    ],
    icon: Building2,
  },
  cafeteria: {
    id: 'cafeteria',
    title: 'Cafeteria & Meals',
    category: 'Campus Module',
    summary: 'Plan term menus, meal subscriptions, dietary notes, and simple meal-card attendance tracking.',
    plannedItems: [
      'Weekly meal schedules and allergy alerts',
      'Learner meal plan enrolment by term',
      'Daily serving counts and supplier notes',
    ],
    icon: Utensils,
  },
  'co-curricular': {
    id: 'co-curricular',
    title: 'Co-curricular & Sports',
    category: 'Campus Module',
    summary: 'Track clubs, sports teams, coaches, fixtures, achievements, and term participation certificates.',
    plannedItems: [
      'Club and sports squad rosters',
      'Match fixtures, results, and venues',
      'Learner participation history for report cards',
    ],
    icon: Trophy,
  },
  'e-signatures': {
    id: 'e-signatures',
    title: 'E-Signatures & Consent Forms',
    category: 'Campus Module',
    summary: 'Collect signed guardian permission slips, policy acknowledgements, and admissions consent forms online.',
    plannedItems: [
      'Timestamped parent/guardian digital acknowledgements',
      'Linked directly to learner consent registers',
      'Downloadable signed PDF archive',
    ],
    icon: PenTool,
  },
  'payment-gateway': {
    id: 'payment-gateway',
    title: 'Paynow & EcoCash Gateway',
    category: 'Future Integration',
    summary: 'Automated online fee payment initiation and server-verified EcoCash/Paynow callbacks with online-only approval.',
    plannedItems: [
      'Server-side Paynow initiation with secret Worker keys',
      'Automated webhook verification before crediting balances',
      'Manual EcoCash/bank proof verification remains active in Fee Verification',
    ],
    icon: CreditCard,
  },
  'web-push': {
    id: 'web-push',
    title: 'Web Push & Daily Digest',
    category: 'Future Integration',
    summary: 'Privacy-safe VAPID browser push alerts, unread crimson counters, app badge counts, and scheduled daily Admin digests.',
    plannedItems: [
      'Permission prompt with plain-language explanation',
      'Role-targeted alerts with no private marks, health, or amounts on lock screens',
      'Scheduled daily Admin summary of unpaid learners and key activity',
    ],
    icon: BellRing,
  },
};

interface UnderDevelopmentProps {
  moduleId: ViewType;
  onBack: () => void;
}

export default function UnderDevelopment({ moduleId, onBack }: UnderDevelopmentProps) {
  const config = UNDER_DEV_MODULES[moduleId] || UNDER_DEV_MODULES.library;
  const Icon = config.icon;

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div className="glass-card p-6 sm:p-8 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-4">
            <div className="w-14 h-14 rounded-2xl bg-primary/10 dark:bg-blue-500/20 text-primary dark:text-blue-300 flex items-center justify-center shrink-0">
              <Icon className="w-7 h-7" />
            </div>
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-500/20 text-amber-900 dark:text-amber-300 text-xs font-extrabold uppercase tracking-wide">
                  <Clock className="w-3.5 h-3.5" />
                  Under Development
                </span>
                <span className="text-xs font-bold text-slate-500 dark:text-slate-400">
                  {config.category}
                </span>
              </div>
              <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-[#111111] dark:text-white">
                {config.title}
              </h1>
            </div>
          </div>
        </div>

        <p className="text-base text-slate-700 dark:text-slate-300 leading-relaxed">
          {config.summary}
        </p>

        <div className="p-4 sm:p-5 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 space-y-3">
          <h2 className="text-sm font-black uppercase tracking-wider text-slate-600 dark:text-slate-300">
            Planned Capabilities
          </h2>
          <ul className="space-y-2.5">
            {config.plannedItems.map((item) => (
              <li key={item} className="flex items-start gap-2.5 text-base text-slate-800 dark:text-slate-200">
                <CheckCircle2 className="w-5 h-5 text-primary dark:text-blue-400 shrink-0 mt-0.5" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="p-4 rounded-xl border border-blue-200 dark:border-blue-500/30 bg-blue-50/70 dark:bg-blue-950/30 text-sm sm:text-base text-blue-950 dark:text-blue-200">
          This route is reserved so the module is easy to trace across navigation and future releases. No background writes or changes are performed here yet.
        </div>

        <div className="pt-1">
          <button
            type="button"
            onClick={onBack}
            className="glow-interactive inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-white font-bold text-base cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            Return to Home
          </button>
        </div>
      </div>
    </div>
  );
}
