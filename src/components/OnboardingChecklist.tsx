import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  ListChecks,
} from 'lucide-react';
import type { UserRole } from '../types';
import type { ViewType } from './Sidebar';
import { saveSyncedLocalRecord } from '../services/localRecordSyncService';

interface OnboardingStep {
  id: string;
  title: string;
  description: string;
  targetView: ViewType;
  actionLabel: string;
}

function getStepsForRole(role?: UserRole): OnboardingStep[] {
  switch (role) {
    case 'PlatformOwner':
      return [
        {
          id: 'owner-schools',
          title: 'Review registered schools',
          description: 'Approve pending school registrations and verify active status in Super Admin.',
          targetView: 'super-admin',
          actionLabel: 'Open Super Admin',
        },
        {
          id: 'owner-gov',
          title: 'Review governance & audit logs',
          description: 'Check the CDPA checklist and inspect recent server audit events.',
          targetView: 'governance',
          actionLabel: 'Open Governance',
        },
        {
          id: 'owner-sync',
          title: 'Check sync health',
          description: 'Confirm there are no stuck offline queue items or conflicts.',
          targetView: 'sync-centre',
          actionLabel: 'Open Sync Centre',
        },
      ];
    case 'Bursar':
      return [
        {
          id: 'bursar-proofs',
          title: 'Check submitted payment proofs',
          description: 'Verify EcoCash or bank transfer slips online before issuing official receipts.',
          targetView: 'fee-verification',
          actionLabel: 'Open Fee Verification',
        },
        {
          id: 'bursar-ledger',
          title: 'Review fee ledger & arrears',
          description: 'Confirm term fee balances and export PDF/CSV reports when needed.',
          targetView: 'fees',
          actionLabel: 'Open Fees Ledger',
        },
        {
          id: 'bursar-notices',
          title: 'Post fee deadline notices',
          description: 'Keep parents informed of term payment schedules on the noticeboard.',
          targetView: 'notices',
          actionLabel: 'Open Noticeboard',
        },
      ];
    case 'Teacher':
      return [
        {
          id: 'teacher-classes',
          title: 'Confirm your assigned classes',
          description: 'Check class lists, subjects, and timetable slots for this term.',
          targetView: 'classes',
          actionLabel: 'Open My Classes',
        },
        {
          id: 'teacher-attendance',
          title: 'Mark daily roll call',
          description: 'Capture Present, Late, and Absent records (works offline and syncs automatically).',
          targetView: 'students',
          actionLabel: 'Open Attendance',
        },
        {
          id: 'teacher-assignments',
          title: 'Publish & grade assignments',
          description: 'Upload learner tasks and record marks once submissions arrive.',
          targetView: 'assignments',
          actionLabel: 'Open Assignments',
        },
      ];
    case 'Parent':
      return [
        {
          id: 'parent-portal',
          title: 'Check your child balance & results',
          description: 'Review fees, attendance, homework, and official notices in one place.',
          targetView: 'parent-portal',
          actionLabel: 'Open Parent Portal',
        },
        {
          id: 'parent-notices',
          title: 'Read latest school notices',
          description: 'Check upcoming opening dates, term events, and holiday reminders.',
          targetView: 'notices',
          actionLabel: 'Open Noticeboard',
        },
        {
          id: 'parent-settings',
          title: 'Confirm your contact profile & PIN',
          description: 'Update your account PIN and verify phone details with the school office.',
          targetView: 'settings',
          actionLabel: 'Open Settings',
        },
      ];
    case 'Student':
      return [
        {
          id: 'student-portal',
          title: 'Review assignments & due dates',
          description: 'Open homework tasks, submit work, and read teacher feedback.',
          targetView: 'student-portal',
          actionLabel: 'Open Student Portal',
        },
        {
          id: 'student-notices',
          title: 'Check school noticeboard',
          description: 'Keep up with exam dates, assemblies, and school holidays.',
          targetView: 'notices',
          actionLabel: 'Open Noticeboard',
        },
        {
          id: 'student-settings',
          title: 'Secure your account',
          description: 'Update your temporary PIN and choose your comfortable font size.',
          targetView: 'settings',
          actionLabel: 'Open Settings',
        },
      ];
    default:
      return [
        {
          id: 'admin-profile',
          title: 'Complete school profile & fee defaults',
          description: 'Set your school name, logo, currency, contact details, and standard term fee.',
          targetView: 'settings',
          actionLabel: 'Open Settings',
        },
        {
          id: 'admin-terms',
          title: 'Verify Zimbabwe terms & public holidays',
          description: 'Customise Term 1–3 opening/closing dates and sync official public holidays.',
          targetView: 'dashboard',
          actionLabel: 'Open Calendar',
        },
        {
          id: 'admin-classes',
          title: 'Set up classes, teachers & subjects',
          description: 'Create active classes, assign class teachers, and configure subject rosters.',
          targetView: 'classes',
          actionLabel: 'Open Classes',
        },
        {
          id: 'admin-students',
          title: 'Enrol learners & staff accounts',
          description: 'Register learners, link guardians, and create role-based user accounts.',
          targetView: 'students',
          actionLabel: 'Open Students',
        },
        {
          id: 'admin-cdpa',
          title: 'Complete CDPA & consent checklist',
          description: 'Record DPO appointment, guardian consent register, and retention rules.',
          targetView: 'governance',
          actionLabel: 'Open Governance',
        },
      ];
  }
}

interface OnboardingChecklistProps {
  schoolId: string;
  userId: string;
  role?: UserRole;
  onNavigate?: (view: ViewType) => void;
  compact?: boolean;
}

export default function OnboardingChecklist({
  schoolId,
  userId,
  role,
  onNavigate,
  compact = false,
}: OnboardingChecklistProps) {
  const storageKey = `onboarding_checked_${schoolId}_${userId}`;
  const steps = useMemo(() => getStepsForRole(role), [role]);

  const [checkedIds, setCheckedIds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });
  const [expanded, setExpanded] = useState(!compact);
  const [syncMsg, setSyncMsg] = useState<{ kind: 'saved' | 'pending' | 'error'; text: string } | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) setCheckedIds(JSON.parse(raw) as string[]);
    } catch {
      // ignore storage errors
    }
    const onSynced = (e: Event) => {
      const detail = (e as CustomEvent<{ entity?: string; recordId?: string; schoolId?: string }>).detail;
      if (detail?.entity !== 'onboardingState') return;
      if (detail.schoolId && detail.schoolId !== schoolId) return;
      if (detail.recordId && detail.recordId !== userId) return;
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw) setCheckedIds(JSON.parse(raw) as string[]);
      } catch {
        // ignore storage errors
      }
    };
    window.addEventListener('comfort:synced-record-updated', onSynced);
    return () => window.removeEventListener('comfort:synced-record-updated', onSynced);
  }, [storageKey, schoolId, userId]);

  const toggleStep = (id: string) => {
    const next = checkedIds.includes(id) ? checkedIds.filter((x) => x !== id) : [...checkedIds, id];
    setCheckedIds(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // ignore storage restrictions
    }
    void saveSyncedLocalRecord('onboardingState', userId, { userId, state: next }, schoolId).then((res) => {
      if (res.status === 'saved') {
        setSyncMsg({ kind: 'saved', text: 'Saved' });
      } else if (res.status === 'pending') {
        setSyncMsg({ kind: 'pending', text: 'Pending' });
      } else {
        setSyncMsg({ kind: 'error', text: res.error || 'Sync failed' });
      }
    });
  };

  const completedCount = steps.filter((s) => checkedIds.includes(s.id)).length;
  const pct = steps.length > 0 ? Math.round((completedCount / steps.length) * 100) : 0;

  return (
    <div className="glass-card p-5 space-y-4">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-3 text-left cursor-pointer"
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-primary/10 dark:bg-blue-500/20 text-primary dark:text-blue-300 flex items-center justify-center shrink-0">
            <ListChecks className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-lg font-extrabold text-[#111111] dark:text-white leading-tight">
              Guided Setup Checklist ({role || 'User'})
            </h3>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              {completedCount} of {steps.length} steps completed ({pct}%)
              {syncMsg ? ` · ${syncMsg.text}` : ''}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden sm:inline-block w-24 h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
            <span
              className="block h-full bg-emerald-500 transition-all duration-300"
              style={{ width: `${pct}%` }}
            />
          </span>
          {expanded ? <ChevronUp className="w-5 h-5 text-slate-500" /> : <ChevronDown className="w-5 h-5 text-slate-500" />}
        </div>
      </button>

      {expanded && (
        <div className="space-y-2.5 pt-1">
          {steps.map((step) => {
            const done = checkedIds.includes(step.id);
            return (
              <div
                key={step.id}
                className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl border transition-colors ${
                  done
                    ? 'bg-emerald-50/60 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800/40'
                    : 'bg-slate-50/60 dark:bg-slate-950/40 border-slate-200 dark:border-slate-800'
                }`}
              >
                <div className="flex items-start gap-3 min-w-0">
                  <button
                    type="button"
                    onClick={() => toggleStep(step.id)}
                    aria-label={done ? `Mark ${step.title} incomplete` : `Mark ${step.title} complete`}
                    className="mt-0.5 shrink-0 cursor-pointer text-emerald-600 dark:text-emerald-400"
                  >
                    {done ? (
                      <CheckCircle2 className="w-5 h-5" />
                    ) : (
                      <Circle className="w-5 h-5 text-slate-400 dark:text-slate-600" />
                    )}
                  </button>
                  <div className="min-w-0">
                    <p
                      className={`text-base font-bold ${
                        done
                          ? 'line-through text-slate-500 dark:text-slate-400'
                          : 'text-[#111111] dark:text-white'
                      }`}
                    >
                      {step.title}
                    </p>
                    <p className="text-sm text-slate-600 dark:text-slate-400">{step.description}</p>
                  </div>
                </div>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate(step.targetView)}
                    className="glow-interactive inline-flex items-center justify-center gap-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-bold text-primary dark:text-blue-300 shrink-0 cursor-pointer"
                  >
                    <span>{step.actionLabel}</span>
                    <ChevronRight className="w-4 h-4" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
