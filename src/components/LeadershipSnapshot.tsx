import React, { useMemo } from 'react';
import { Calendar, TrendingUp, Users, AlertCircle, Award } from 'lucide-react';
import type { Attendance, Class, FeeTransaction, Student } from '../types';
import { getAcademicTerms, getActiveTermForDate } from '../utils/zimCalendar';
import { computeStudentFeeStatus, getStudentLedgerFees } from '../utils/grading';

export default function LeadershipSnapshot({
  schoolId,
  students,
  classes,
  fees,
  attendance,
  standardFeeAmount,
}: {
  schoolId: string;
  students: Student[];
  classes: Class[];
  fees: FeeTransaction[];
  attendance: Attendance[];
  standardFeeAmount: number;
}) {
  const todayStr = new Date().toISOString().slice(0, 10);
  const year = Number(todayStr.slice(0, 4)) || 2026;

  const activeTermInfo = useMemo(() => {
    const terms = getAcademicTerms(schoolId, year);
    const active = getActiveTermForDate(todayStr, terms);
    if (active) return { label: `${active.name} (${active.academicYear})`, range: `${active.openingDate} → ${active.closingDate}`, inTerm: true };
    const next = terms.find((t) => t.openingDate > todayStr);
    if (next) return { label: `School Holiday — Next: ${next.name}`, range: `Opens ${next.openingDate}`, inTerm: false };
    return { label: `${year} Academic Year`, range: 'Configure dates in Dashboard calendar', inTerm: false };
  }, [schoolId, year, todayStr]);

  const metrics = useMemo(() => {
    // 1) Enrolment pipeline
    const pipeline = { enrolled: 0, pending: 0, exited: 0 };
    students.forEach((s) => {
      const st = s.enrolmentStatus || 'Enrolled';
      if (st === 'Enrolled') pipeline.enrolled += 1;
      else if (st === 'Enquiry' || st === 'Applied' || st === 'Verified') pipeline.pending += 1;
      else pipeline.exited += 1;
    });

    // 2) Attendance rate (today & overall)
    const todayRows = attendance.filter((a) => a.date === todayStr);
    const todayPresent = todayRows.filter((a) => a.status === 'Present' || a.status === 'Late').length;
    const todayRate = todayRows.length > 0 ? Math.round((todayPresent / todayRows.length) * 100) : null;

    const allPresent = attendance.filter((a) => a.status === 'Present').length;
    const allLate = attendance.filter((a) => a.status === 'Late').length;
    const overallRate =
      attendance.length > 0 ? Math.round(((allPresent + allLate * 0.5) / attendance.length) * 100) : null;

    // 3) Academic average
    let markSum = 0;
    let markCount = 0;
    students.forEach((s) => {
      const marks = s.schoolData?.marks;
      if (!marks) return;
      Object.values(marks).forEach((val) => {
        if (typeof val === 'number' && Number.isFinite(val)) {
          markSum += val;
          markCount += 1;
        }
      });
    });
    const avgScore = markCount > 0 ? Math.round(markSum / markCount) : null;

    // 4) Unpaid learners per class
    const activeFees = fees.filter((f) => f.reversalStatus !== 'Reversed');
    const classMap = new Map<number, Class>();
    classes.forEach((c) => {
      if (c.id !== undefined) classMap.set(c.id, c);
    });
    const unpaidByClass = new Map<string, number>();
    students.forEach((st) => {
      const cls = st.schoolData?.classId ? classMap.get(st.schoolData.classId) : undefined;
      const expected = cls?.feeAmount ?? standardFeeAmount;
      const stFees = getStudentLedgerFees(st, activeFees);
      const status = computeStudentFeeStatus(stFees, expected);
      if (status !== 'Paid') {
        const key = cls?.name || 'Unassigned';
        unpaidByClass.set(key, (unpaidByClass.get(key) || 0) + 1);
      }
    });

    const topUnpaidClasses = Array.from(unpaidByClass.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4);

    return { pipeline, todayRate, todayCount: todayRows.length, overallRate, avgScore, markCount, topUnpaidClasses };
  }, [students, classes, fees, attendance, standardFeeAmount, todayStr]);

  return (
    <div className="glass-card space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h3 className="text-lg font-black text-[#111111] dark:text-white flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-primary" />
            Leadership Snapshot
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Executive summary of term schedule, admissions pipeline, attendance, academics, and fee arrears.
          </p>
        </div>
        <div
          className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border text-xs font-extrabold shrink-0 ${
            activeTermInfo.inTerm
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
              : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300'
          }`}
        >
          <Calendar className="w-4 h-4" />
          <span>{activeTermInfo.label}</span>
          <span className="opacity-75 font-mono hidden sm:inline">({activeTermInfo.range})</span>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
        <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 space-y-1">
          <div className="font-bold uppercase text-slate-500 flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5 text-primary" /> Admissions Pipeline
          </div>
          <div className="text-xl font-black text-[#111111] dark:text-white">
            {metrics.pipeline.enrolled} <span className="text-xs font-bold text-slate-500">Enrolled</span>
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            {metrics.pipeline.pending} in pipeline • {metrics.pipeline.exited} inactive/graduated
          </div>
        </div>

        <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 space-y-1">
          <div className="font-bold uppercase text-slate-500 flex items-center gap-1.5">
            <Calendar className="w-3.5 h-3.5 text-emerald-600" /> Attendance Health
          </div>
          <div className="text-xl font-black text-[#111111] dark:text-white">
            {metrics.todayRate !== null ? `${metrics.todayRate}%` : metrics.overallRate !== null ? `${metrics.overallRate}%` : '—'}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            {metrics.todayCount > 0
              ? `Today (${metrics.todayCount} marked)`
              : metrics.overallRate !== null
                ? 'Overall recorded rate'
                : 'No roll call logs yet'}
          </div>
        </div>

        <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 space-y-1">
          <div className="font-bold uppercase text-slate-500 flex items-center gap-1.5">
            <Award className="w-3.5 h-3.5 text-indigo-600" /> Academic Average
          </div>
          <div className="text-xl font-black text-[#111111] dark:text-white">
            {metrics.avgScore !== null ? `${metrics.avgScore}%` : '—'}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            {metrics.markCount > 0 ? `Across ${metrics.markCount} recorded marks` : 'No marks recorded yet'}
          </div>
        </div>

        <div className="p-3.5 rounded-xl bg-rose-50/70 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-800 space-y-1">
          <div className="font-bold uppercase text-rose-700 dark:text-rose-300 flex items-center gap-1.5">
            <AlertCircle className="w-3.5 h-3.5" /> Unpaid by Class
          </div>
          {metrics.topUnpaidClasses.length === 0 ? (
            <div className="text-sm font-black text-emerald-700 dark:text-emerald-300 pt-1">
              All learners cleared!
            </div>
          ) : (
            <div className="space-y-0.5 pt-0.5">
              {metrics.topUnpaidClasses.map(([clsName, count]) => (
                <div key={clsName} className="flex items-center justify-between text-[11px] font-bold text-rose-800 dark:text-rose-200">
                  <span className="truncate">{clsName}</span>
                  <span className="font-mono">{count}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
