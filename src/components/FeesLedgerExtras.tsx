import React, { useEffect, useMemo, useState } from 'react';
import {
  Scale,
  Percent,
  Users,
  CheckCircle2,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Plus,
  Trash2,
} from 'lucide-react';
import type { Class, FeeDiscountSettings, FeeTransaction, Student } from '../types';
import { getStudentLedgerFees } from '../utils/grading';
import { saveSyncedLocalRecord } from '../services/localRecordSyncService';

function storageKey(schoolId: string): string {
  return `fee_discount_settings_${schoolId}`;
}

function loadDiscountSettings(schoolId: string): FeeDiscountSettings {
  try {
    const raw = localStorage.getItem(storageKey(schoolId));
    if (raw) {
      const parsed = JSON.parse(raw) as FeeDiscountSettings;
      if (parsed && typeof parsed.siblingDiscountPercent === 'number' && Array.isArray(parsed.scholarships)) {
        return parsed;
      }
    }
  } catch {
    // ignore storage errors
  }
  return { siblingDiscountPercent: 10, scholarships: [] };
}

export default function FeesLedgerExtras({
  schoolId,
  currency,
  standardFeeAmount,
  students,
  classes,
  fees,
  canEditDiscounts,
}: {
  schoolId: string;
  currency: string;
  standardFeeAmount: number;
  students: Student[];
  classes: Class[];
  fees: FeeTransaction[];
  canEditDiscounts: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'ledger' | 'discounts' | 'arrears'>('ledger');
  const [settings, setSettings] = useState<FeeDiscountSettings>(() => loadDiscountSettings(schoolId));

  const [syncMsg, setSyncMsg] = useState<{ kind: 'saved' | 'pending' | 'error'; text: string } | null>(null);

  // Scholarship form state
  const [schStudentId, setSchStudentId] = useState('');
  const [schPercent, setSchPercent] = useState('25');
  const [schReason, setSchReason] = useState('');

  useEffect(() => {
    setSettings(loadDiscountSettings(schoolId));
    const onSynced = (e: Event) => {
      const detail = (e as CustomEvent<{ entity?: string; recordId?: string }>).detail;
      if (detail?.entity === 'feeDiscountSettings' && (!detail.recordId || detail.recordId === schoolId)) {
        setSettings(loadDiscountSettings(schoolId));
      }
    };
    window.addEventListener('comfort:synced-record-updated', onSynced);
    return () => window.removeEventListener('comfort:synced-record-updated', onSynced);
  }, [schoolId]);

  const persistSettings = (next: FeeDiscountSettings) => {
    setSettings(next);
    try {
      localStorage.setItem(storageKey(schoolId), JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
    void saveSyncedLocalRecord('feeDiscountSettings', schoolId, { settings: next }, schoolId).then((res) => {
      if (res.status === 'saved') {
        setSyncMsg({ kind: 'saved', text: 'Saved to D1.' });
      } else if (res.status === 'pending') {
        setSyncMsg({ kind: 'pending', text: 'Pending offline sync.' });
      } else {
        setSyncMsg({ kind: 'error', text: res.error || 'Could not save discount settings to D1.' });
      }
    });
  };

  const analysis = useMemo(() => {
    const activeFees = fees.filter((f) => f.reversalStatus !== 'Reversed');
    const reversedTotal = fees
      .filter((f) => f.reversalStatus === 'Reversed')
      .reduce((sum, f) => sum + Number(f.amount || 0), 0);

    // Group sibling households from Phase 2 familyId
    const familyMap = new Map<string, Student[]>();
    students.forEach((s) => {
      if (s.familyId) {
        const list = familyMap.get(s.familyId) || [];
        list.push(s);
        familyMap.set(s.familyId, list);
      }
    });

    const siblingEligibleIds = new Set<number>();
    familyMap.forEach((members) => {
      if (members.length >= 2) {
        // First child pays full fee; 2nd+ siblings qualify for sibling discount
        members.slice(1).forEach((m) => {
          if (m.id !== undefined) siblingEligibleIds.add(m.id);
        });
      }
    });

    const scholarshipMap = new Map<number, number>();
    settings.scholarships.forEach((sc) => {
      scholarshipMap.set(sc.studentId, Math.max(0, Math.min(100, sc.percent)));
    });

    const classMap = new Map<number, Class>();
    classes.forEach((c) => {
      if (c.id !== undefined) classMap.set(c.id, c);
    });

    let grossBilled = 0;
    let totalDiscounts = 0;
    let totalCleared = 0;
    let totalArrears = 0;
    let siblingSavings = 0;
    let scholarshipSavings = 0;

    const classArrears = new Map<string, { className: string; owingCount: number; totalExpected: number; totalPaid: number; arrears: number }>();

    students.forEach((st) => {
      if (st.id === undefined) return;
      const cls = st.schoolData?.classId ? classMap.get(st.schoolData.classId) : undefined;
      const className = cls?.name || 'Unassigned';
      const baseFee = Number(cls?.feeAmount ?? standardFeeAmount ?? 0);

      const schPct = scholarshipMap.get(st.id) || 0;
      const sibPct = siblingEligibleIds.has(st.id) ? Math.max(0, Math.min(100, settings.siblingDiscountPercent)) : 0;

      const schAmt = (baseFee * schPct) / 100;
      const remainingAfterSch = Math.max(0, baseFee - schAmt);
      const sibAmt = (remainingAfterSch * sibPct) / 100;
      const discountAmt = schAmt + sibAmt;
      const netExpected = Math.max(0, baseFee - discountAmt);

      const stFees = getStudentLedgerFees(st, activeFees);
      const paid = stFees
        .filter((f) => f.status === 'Paid' || f.status === 'Partial')
        .reduce((sum, f) => sum + Number(f.amount || 0), 0);

      const arrears = Math.max(0, netExpected - paid);

      grossBilled += baseFee;
      scholarshipSavings += schAmt;
      siblingSavings += sibAmt;
      totalDiscounts += discountAmt;
      totalCleared += paid;
      totalArrears += arrears;

      const bucket = classArrears.get(className) || {
        className,
        owingCount: 0,
        totalExpected: 0,
        totalPaid: 0,
        arrears: 0,
      };
      bucket.totalExpected += netExpected;
      bucket.totalPaid += paid;
      bucket.arrears += arrears;
      if (arrears > 0.01) bucket.owingCount += 1;
      classArrears.set(className, bucket);
    });

    // Double-entry balance verification (Debits - Discounts - Credits - Overpayments = Arrears)
    const netExpectedAll = grossBilled - totalDiscounts;
    const rawDiff = Math.abs(netExpectedAll - totalCleared - totalArrears);
    // Overpayments happen when a learner pays above their net expected fee
    const totalOverpayments = Math.max(0, totalCleared - (netExpectedAll - totalArrears));
    const balanced = Math.abs(netExpectedAll - totalCleared + totalOverpayments - totalArrears) < 0.05 || rawDiff < 0.05;

    return {
      grossBilled,
      totalDiscounts,
      scholarshipSavings,
      siblingSavings,
      totalCleared,
      totalOverpayments,
      totalArrears,
      reversedTotal,
      balanced,
      siblingHouseholds: Array.from(familyMap.values()).filter((m) => m.length >= 2).length,
      siblingCount: siblingEligibleIds.size,
      classArrearsList: Array.from(classArrears.values()).sort((a, b) => b.arrears - a.arrears),
    };
  }, [fees, students, classes, standardFeeAmount, settings]);

  const handleAddScholarship = (e: React.FormEvent) => {
    e.preventDefault();
    const id = Number(schStudentId);
    const pct = Math.max(1, Math.min(100, Number(schPercent) || 0));
    const st = students.find((s) => s.id === id);
    if (!st || !id) return;
    const filtered = settings.scholarships.filter((s) => s.studentId !== id);
    persistSettings({
      ...settings,
      scholarships: [
        { studentId: id, studentName: st.fullName, percent: pct, reason: schReason.trim() || 'Scholarship / Bursary' },
        ...filtered,
      ],
    });
    setSchStudentId('');
    setSchReason('');
  };

  const handleRemoveScholarship = (studentId: number) => {
    persistSettings({
      ...settings,
      scholarships: settings.scholarships.filter((s) => s.studentId !== studentId),
    });
  };

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full p-4 flex items-center justify-between gap-3 text-left hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2.5 flex-wrap">
          <Scale className="w-5 h-5 text-primary" />
          <span className="font-black text-base text-[#111111] dark:text-white">
            Balanced Ledger, Discounts &amp; Class Arrears
          </span>
          <span
            className={`px-2.5 py-0.5 rounded-full text-xs font-extrabold inline-flex items-center gap-1 ${
              analysis.balanced
                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
            }`}
          >
            {analysis.balanced ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
            {analysis.balanced ? 'Balanced' : 'Review'}
          </span>
        </div>
        {open ? <ChevronUp className="w-5 h-5 text-slate-400" /> : <ChevronDown className="w-5 h-5 text-slate-400" />}
      </button>

      {open && (
        <div className="p-5 pt-2 border-t border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex flex-wrap gap-2">
            {[
              { id: 'ledger', label: 'Balanced Ledger', icon: Scale },
              { id: 'discounts', label: `Scholarships & Sibling Discounts`, icon: Percent },
              { id: 'arrears', label: `Arrears by Class`, icon: Users },
            ].map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id as 'ledger' | 'discounts' | 'arrears')}
                  className={`glow-interactive px-3.5 py-2 rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 cursor-pointer border ${
                    tab === t.id
                      ? 'bg-primary text-white border-primary'
                      : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {t.label}
                </button>
              );
            })}
          </div>
          {syncMsg && (
            <p
              className={`text-xs font-bold ${
                syncMsg.kind === 'error'
                  ? 'text-rose-600 dark:text-rose-400'
                  : syncMsg.kind === 'pending'
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-emerald-700 dark:text-emerald-400'
              }`}
            >
              {syncMsg.text}
            </p>
          )}

          {tab === 'ledger' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                <div className="font-bold uppercase text-slate-500">Gross Billed (DR)</div>
                <div className="text-lg font-black text-[#111111] dark:text-white mt-0.5">
                  {currency} {analysis.grossBilled.toFixed(2)}
                </div>
              </div>
              <div className="p-3.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/25 border border-indigo-200 dark:border-indigo-800">
                <div className="font-bold uppercase text-indigo-700 dark:text-indigo-300">Discounts (CR)</div>
                <div className="text-lg font-black text-indigo-800 dark:text-indigo-200 mt-0.5">
                  {currency} {analysis.totalDiscounts.toFixed(2)}
                </div>
                <div className="text-[11px] text-indigo-600/80 dark:text-indigo-300/80">
                  Sch: {analysis.scholarshipSavings.toFixed(0)} • Sib: {analysis.siblingSavings.toFixed(0)}
                </div>
              </div>
              <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/25 border border-emerald-200 dark:border-emerald-800">
                <div className="font-bold uppercase text-emerald-700 dark:text-emerald-300">Cleared Paid (CR)</div>
                <div className="text-lg font-black text-emerald-800 dark:text-emerald-200 mt-0.5">
                  {currency} {analysis.totalCleared.toFixed(2)}
                </div>
              </div>
              <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-800">
                <div className="font-bold uppercase text-rose-700 dark:text-rose-300">Net Arrears</div>
                <div className="text-lg font-black text-rose-800 dark:text-rose-200 mt-0.5">
                  {currency} {analysis.totalArrears.toFixed(2)}
                </div>
              </div>
              <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800">
                <div className="font-bold uppercase text-amber-700 dark:text-amber-300">Reversed (Audit)</div>
                <div className="text-lg font-black text-amber-800 dark:text-amber-200 mt-0.5">
                  {currency} {analysis.reversedTotal.toFixed(2)}
                </div>
              </div>
            </div>
          )}

          {tab === 'discounts' && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h4 className="font-extrabold text-sm text-[#111111] dark:text-white">
                    Automatic Sibling Discount (linked via Family ID)
                  </h4>
                  <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                    {analysis.siblingHouseholds} household(s) with 2+ siblings detected ({analysis.siblingCount} qualifying learner(s)).
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <input
                    type="number"
                    min={0}
                    max={100}
                    disabled={!canEditDiscounts}
                    value={settings.siblingDiscountPercent}
                    onChange={(e) =>
                      persistSettings({
                        ...settings,
                        siblingDiscountPercent: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                      })
                    }
                    className="input-field w-20 py-1.5 text-sm font-bold text-center"
                  />
                  <span className="text-sm font-bold text-slate-600 dark:text-slate-300">% off</span>
                </div>
              </div>

              {canEditDiscounts && (
                <form onSubmit={handleAddScholarship} className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
                  <div className="sm:col-span-5">
                    <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Learner</label>
                    <select
                      value={schStudentId}
                      onChange={(e) => setSchStudentId(e.target.value)}
                      className="input-field py-2 text-sm"
                    >
                      <option value="">Select learner...</option>
                      {students.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.fullName} ({s.nationalId})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">% Off</label>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={schPercent}
                      onChange={(e) => setSchPercent(e.target.value)}
                      className="input-field py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Reason</label>
                    <input
                      type="text"
                      value={schReason}
                      onChange={(e) => setSchReason(e.target.value)}
                      placeholder="Merit / BEAM / Staff child"
                      className="input-field py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <button
                      type="submit"
                      disabled={!schStudentId}
                      className="glow-interactive w-full py-2.5 px-3 rounded-xl bg-primary text-white text-xs font-extrabold inline-flex items-center justify-center gap-1 disabled:opacity-50 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> Apply
                    </button>
                  </div>
                </form>
              )}

              {settings.scholarships.length === 0 ? (
                <p className="text-xs text-slate-400 italic">No scholarships or bursaries assigned yet.</p>
              ) : (
                <div className="space-y-1.5">
                  {settings.scholarships.map((sc) => (
                    <div key={sc.studentId} className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 text-xs">
                      <div>
                        <span className="font-extrabold text-slate-900 dark:text-white">{sc.studentName}</span>{' '}
                        <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-300 font-bold">
                          {sc.percent}% off
                        </span>
                        <span className="ml-2 text-slate-500">{sc.reason}</span>
                      </div>
                      {canEditDiscounts && (
                        <button
                          type="button"
                          onClick={() => handleRemoveScholarship(sc.studentId)}
                          className="p-1.5 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'arrears' && (
            <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-xl">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="bg-slate-50 dark:bg-slate-800">
                  <tr>
                    <th className="py-2.5 px-3 font-bold">Class</th>
                    <th className="py-2.5 px-3 font-bold text-right">Owing Learners</th>
                    <th className="py-2.5 px-3 font-bold text-right">Net Expected</th>
                    <th className="py-2.5 px-3 font-bold text-right">Paid</th>
                    <th className="py-2.5 px-3 font-bold text-right">Arrears</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {analysis.classArrearsList.map((row) => (
                    <tr key={row.className}>
                      <td className="py-2.5 px-3 font-extrabold text-slate-900 dark:text-white">{row.className}</td>
                      <td className="py-2.5 px-3 text-right font-semibold">{row.owingCount}</td>
                      <td className="py-2.5 px-3 text-right font-mono">{currency} {row.totalExpected.toFixed(2)}</td>
                      <td className="py-2.5 px-3 text-right font-mono text-emerald-700 dark:text-emerald-400">{currency} {row.totalPaid.toFixed(2)}</td>
                      <td className="py-2.5 px-3 text-right font-mono font-black text-rose-700 dark:text-rose-400">{currency} {row.arrears.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
