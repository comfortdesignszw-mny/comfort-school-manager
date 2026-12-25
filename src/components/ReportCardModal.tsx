import React, { useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { X, FileDown, FileText } from 'lucide-react';
import { db, getCurrentSession, getSettings } from '../db';
import type { Class, Student } from '../types';
import { calculateLetterGrade, computeClassRankings } from '../utils/grading';
import { downloadPDF } from '../utils/pdf';
import { getAcademicTerms, getActiveTermForDate } from '../utils/zimCalendar';

function esc(value: string | number | undefined | null): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export default function ReportCardModal({
  student,
  assignedClass,
  schoolId,
  onClose,
}: {
  student: Student;
  assignedClass?: Class;
  schoolId: string;
  onClose: () => void;
}) {
  const session = getCurrentSession();
  const settings = getSettings(schoolId);
  const year = new Date().getFullYear();
  const todayStr = new Date().toISOString().slice(0, 10);
  const terms = getAcademicTerms(schoolId, year);
  const activeTerm = getActiveTermForDate(todayStr, terms);
  const nextTerm = terms.find((t) => t.openingDate > todayStr);

  const [termLabel, setTermLabel] = useState(
    activeTerm ? `${activeTerm.name} ${activeTerm.academicYear}` : `Term 1 ${year}`
  );
  const [nextTermDate, setNextTermDate] = useState(nextTerm?.openingDate || '');
  const [conductGrade, setConductGrade] = useState('Good');
  const [teacherComment, setTeacherComment] = useState(
    `${student.fullName} has shown steady commitment this term. Continue revising regularly.`
  );
  const [headComment, setHeadComment] = useState('Satisfactory progress. Keep up the effort.');
  const [includeAttendance, setIncludeAttendance] = useState(true);
  const [includeRank, setIncludeRank] = useState(true);

  const classmates =
    useLiveQuery(async () => {
      if (!assignedClass?.id) return [student];
      const rows = await db.students.toArray();
      return rows.filter(
        (s) =>
          (!s.schoolId || s.schoolId === schoolId) &&
          s.schoolData?.classId === assignedClass.id
      );
    }, [assignedClass?.id, schoolId]) || [student];

  const attendanceRows =
    useLiveQuery(async () => {
      if (!student.id) return [];
      const rows = await db.attendance.where('studentId').equals(student.id).toArray();
      return rows.filter((a) => !a.schoolId || a.schoolId === schoolId);
    }, [student.id, schoolId]) || [];

  const summary = useMemo(() => {
    const marksObj = student.schoolData?.marks || {};
    const entries = Object.entries(marksObj).filter(
      ([, v]) => typeof v === 'number' && Number.isFinite(v)
    );
    const total = entries.reduce((sum, [, v]) => sum + Number(v), 0);
    const avg = entries.length > 0 ? Math.round((total / entries.length) * 10) / 10 : 0;

    const rankings = computeClassRankings(classmates);
    const myRank = rankings.find((r) => r.studentId === student.id);

    const present = attendanceRows.filter((a) => a.status === 'Present').length;
    const late = attendanceRows.filter((a) => a.status === 'Late').length;
    const absent = attendanceRows.filter((a) => a.status === 'Absent').length;
    const attTotal = attendanceRows.length;
    const attRate = attTotal > 0 ? Math.round(((present + late * 0.5) / attTotal) * 100) : null;

    return {
      entries,
      total,
      avg,
      overallGrade: entries.length > 0 ? calculateLetterGrade(avg) : '—',
      position: myRank?.position,
      classSize: classmates.length,
      present,
      late,
      absent,
      attTotal,
      attRate,
    };
  }, [student, classmates, attendanceRows]);

  const handleGenerate = () => {
    const theme = /^#[0-9a-fA-F]{3,8}$/.test(settings.themeColor || '')
      ? settings.themeColor
      : '#0056b3';
    const safeLogo =
      settings.schoolLogo &&
      (settings.schoolLogo.startsWith('data:image/') ||
        settings.schoolLogo.startsWith('https://') ||
        settings.schoolLogo.startsWith('http://'))
        ? settings.schoolLogo
        : '';

    const rowsHtml =
      summary.entries.length > 0
        ? summary.entries
            .map(
              ([subject, score]) => `
                <tr>
                  <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-weight:600;">${esc(subject)}</td>
                  <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:center;font-family:monospace;">${esc(score)}%</td>
                  <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:center;font-weight:800;">${esc(calculateLetterGrade(Number(score)))}</td>
                </tr>`
            )
            .join('')
        : `<tr><td colspan="3" style="padding:16px;text-align:center;color:#64748b;font-style:italic;">No subject marks recorded yet.</td></tr>`;

    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>${esc(student.fullName)} — Report Card</title>
          <style>
            body { font-family: Inter, system-ui, -apple-system, sans-serif; color: #111111; max-width: 780px; margin: 0 auto; padding: 32px; line-height: 1.5; }
            .header { display: flex; align-items: center; justify-content: space-between; border-bottom: 3px solid ${theme}; padding-bottom: 16px; margin-bottom: 20px; }
            .brand { display: flex; align-items: center; gap: 14px; }
            .brand img { width: 64px; height: 64px; object-fit: contain; }
            .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; background: #f8fafc; padding: 14px; border-radius: 10px; border: 1px solid #e2e8f0; margin-bottom: 20px; font-size: 13px; }
            .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; font-weight: 700; }
            .val { font-size: 14px; font-weight: 800; color: #111111; margin-top: 2px; }
            table { width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 13px; }
            th { background: ${theme}; color: #fff; text-align: left; padding: 10px 12px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; }
            .summary { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 20px; }
            .box { border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px; text-align: center; }
            .comments { background: #f8fafc; border-left: 4px solid ${theme}; padding: 12px 14px; border-radius: 6px; margin-bottom: 12px; font-size: 13px; }
            .sigs { display: grid; grid-template-columns: 1fr 1fr; gap: 36px; margin-top: 36px; font-size: 12px; color: #334155; }
            .sig-line { border-top: 1px solid #334155; padding-top: 6px; font-weight: 700; }
          </style>
        </head>
        <body>
          <div class="header">
            <div class="brand">
              ${safeLogo ? `<img src="${esc(safeLogo)}" alt="Logo" />` : ''}
              <div>
                <h1 style="margin:0;font-size:22px;color:${theme};">${esc(settings.schoolName || 'Comfort School Manager')}</h1>
                ${settings.schoolMotto ? `<p style="margin:2px 0 0;font-size:12px;font-style:italic;color:#475569;">${esc(settings.schoolMotto)}</p>` : ''}
                ${settings.schoolAddress ? `<p style="margin:2px 0 0;font-size:11px;color:#64748b;">${esc(settings.schoolAddress)}</p>` : ''}
              </div>
            </div>
            <div style="text-align:right;">
              <div style="font-size:11px;font-weight:800;color:#64748b;text-transform:uppercase;">Learner Report Card</div>
              <div style="font-size:16px;font-weight:900;color:#111111;">${esc(termLabel)}</div>
            </div>
          </div>

          <div class="grid">
            <div><div class="label">Learner Name</div><div class="val">${esc(student.fullName)}</div></div>
            <div><div class="label">Student ID</div><div class="val">${esc(student.nationalId || '—')}</div></div>
            <div><div class="label">Class</div><div class="val">${esc(assignedClass?.name || 'Unassigned')}</div></div>
            <div><div class="label">Conduct &amp; Effort</div><div class="val">${esc(conductGrade)}</div></div>
            ${includeRank ? `<div><div class="label">Class Position</div><div class="val">${summary.position ? `${summary.position} of ${summary.classSize}` : '—'}</div></div>` : '<div></div>'}
            ${nextTermDate ? `<div><div class="label">Next Term Opens</div><div class="val">${esc(nextTermDate)}</div></div>` : '<div></div>'}
          </div>

          <table>
            <thead>
              <tr>
                <th>Subject</th>
                <th style="text-align:center;">Score</th>
                <th style="text-align:center;">Grade</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>

          <div class="summary">
            <div class="box"><div class="label">Term Average</div><div class="val">${esc(summary.avg)}%</div></div>
            <div class="box"><div class="label">Overall Grade</div><div class="val">${esc(summary.overallGrade)}</div></div>
            ${
              includeAttendance
                ? `<div class="box"><div class="label">Attendance</div><div class="val">${summary.attRate !== null ? `${summary.attRate}% (${summary.present}P/${summary.late}L/${summary.absent}A)` : 'No logs'}</div></div>`
                : `<div class="box"><div class="label">Subjects Graded</div><div class="val">${summary.entries.length}</div></div>`
            }
          </div>

          <div class="comments"><strong>Class Teacher Comment:</strong><br/>${esc(teacherComment)}</div>
          <div class="comments"><strong>Head Teacher Comment:</strong><br/>${esc(headComment)}</div>

          <div class="sigs">
            <div class="sig-line">Class Teacher Signature</div>
            <div class="sig-line">Head Teacher Signature &amp; Stamp</div>
          </div>
          <p style="margin-top:24px;text-align:center;font-size:10px;color:#94a3b8;">
            Generated on ${esc(new Date().toLocaleDateString())} by ${esc(session?.fullName || 'School Office')} &bull; ${esc(settings.schoolName || 'School Manager')}
          </p>
        </body>
      </html>
    `;

    const safeFile = student.fullName.replace(/[^a-zA-Z0-9_-]/g, '_');
    downloadPDF(html, `${safeFile}_${termLabel.replace(/\s+/g, '_')}_Report_Card.pdf`);
  };

  return (
    <div className="fixed inset-0 z-[80] bg-black/65 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <FileText className="w-6 h-6 text-primary" />
            <div>
              <h3 className="text-lg font-black text-[#111111] dark:text-white">
                Custom Report Card (PDF)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {student.fullName} • {assignedClass?.name || 'Unassigned'} • Average: {summary.avg}% ({summary.overallGrade})
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4 text-sm">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Term Label</label>
              <input value={termLabel} onChange={(e) => setTermLabel(e.target.value)} className="input-field py-2 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Next Term Opens</label>
              <input type="date" value={nextTermDate} onChange={(e) => setNextTermDate(e.target.value)} className="input-field py-2 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Conduct &amp; Effort</label>
              <select value={conductGrade} onChange={(e) => setConductGrade(e.target.value)} className="input-field py-2 text-sm">
                <option value="Excellent">Excellent</option>
                <option value="Very Good">Very Good</option>
                <option value="Good">Good</option>
                <option value="Satisfactory">Satisfactory</option>
                <option value="Needs Improvement">Needs Improvement</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap gap-4 text-xs font-bold text-slate-700 dark:text-slate-200">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={includeAttendance} onChange={(e) => setIncludeAttendance(e.target.checked)} className="rounded text-primary" />
              Include Attendance Summary
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={includeRank} onChange={(e) => setIncludeRank(e.target.checked)} className="rounded text-primary" />
              Include Class Position / Rank
            </label>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Class Teacher Comment</label>
            <textarea
              rows={2}
              value={teacherComment}
              onChange={(e) => setTeacherComment(e.target.value)}
              className="input-field py-2 text-sm"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Head Teacher Comment</label>
            <textarea
              rows={2}
              value={headComment}
              onChange={(e) => setHeadComment(e.target.value)}
              className="input-field py-2 text-sm"
            />
          </div>
        </div>

        <div className="p-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2 bg-slate-50 dark:bg-slate-950/30">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleGenerate}
            className="glow-interactive inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-primary text-white text-sm font-extrabold cursor-pointer"
          >
            <FileDown className="w-4 h-4" /> Download Report Card PDF
          </button>
        </div>
      </div>
    </div>
  );
}
