import React, { useMemo, useState } from 'react';
import Papa from 'papaparse';
import { X, Upload, Download, AlertTriangle, CheckCircle2, FileSpreadsheet } from 'lucide-react';
import { db, getCurrentSession } from '../db';
import type { Class, Student } from '../types';
import { enqueueSyncAction, syncPendingQueue } from '../services/syncService';
import { recordClientAuditEvent } from '../utils/auditClient';

interface ParsedRow {
  rowNum: number;
  fullName: string;
  nationalId: string;
  dob: string;
  gender: 'Male' | 'Female' | 'Other';
  className: string;
  matchedClassId?: number;
  physicalAddress: string;
  guardianName: string;
  guardianRelation: string;
  guardianContact: string;
  issue?: string;
  duplicateReason?: string;
}

function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function pickField(row: Record<string, string>, keys: string[]): string {
  for (const k of keys) {
    if (row[k] !== undefined && String(row[k]).trim() !== '') {
      return String(row[k]).trim();
    }
  }
  return '';
}

function normalizeGender(val: string): 'Male' | 'Female' | 'Other' {
  const g = val.trim().toLowerCase();
  if (g === 'f' || g === 'female' || g === 'girl') return 'Female';
  if (g === 'm' || g === 'male' || g === 'boy') return 'Male';
  return 'Other';
}

export default function StudentImportModal({
  schoolId,
  existingStudents,
  classes,
  onClose,
  onImported,
}: {
  schoolId: string;
  existingStudents: Student[];
  classes: Class[];
  onClose: () => void;
  onImported: (count: number) => void;
}) {
  const session = getCurrentSession();
  const [rows, setRows] = useState<ParsedRow[]>([]);
  const [fileName, setFileName] = useState('');
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [error, setError] = useState('');
  const [importing, setImporting] = useState(false);

  const handleDownloadTemplate = () => {
    const csv = [
      'fullName,nationalId,dob,gender,className,physicalAddress,guardianName,guardianRelation,guardianContact',
      'Tendai Moyo,STU-10001,2012-04-15,Male,Form 1A,12 Samora Machel Ave,Rudo Moyo,Mother,+263771234567',
      'Chipo Ncube,STU-10002,2012-09-20,Female,Form 1A,45 Fife St,Farai Ncube,Father,+263772345678',
    ].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'comfort_school_students_template.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError('');
    setFileName(file.name);

    Papa.parse<Record<string, string>>(file, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (h) => normalizeHeader(h.replace(/^\uFEFF/, '')),
      complete: (res) => {
        if (!res.data || res.data.length === 0) {
          setError('No rows found in the uploaded file.');
          setRows([]);
          return;
        }

        const existingIds = new Set(
          existingStudents.map((s) => (s.nationalId || '').trim().toLowerCase()).filter(Boolean)
        );
        const existingNameDob = new Set(
          existingStudents
            .map((s) => `${s.fullName.trim().toLowerCase()}::${(s.dob || '').trim()}`)
            .filter((k) => !k.startsWith('::'))
        );
        const classByName = new Map<string, number>();
        classes.forEach((c) => {
          if (c.id !== undefined) classByName.set(c.name.trim().toLowerCase(), c.id);
        });

        const seenIdsInFile = new Set<string>();
        const seenNameDobInFile = new Set<string>();

        const parsed: ParsedRow[] = res.data.map((raw, idx) => {
          const fullName = pickField(raw, ['fullname', 'name', 'studentname', 'learnername']);
          const nationalId = pickField(raw, ['nationalid', 'studentid', 'idnumber', 'admissionno', 'id']);
          const dob = pickField(raw, ['dob', 'dateofbirth', 'birthdate']);
          const gender = normalizeGender(pickField(raw, ['gender', 'sex']));
          const className = pickField(raw, ['classname', 'class', 'grade', 'form']);
          const physicalAddress = pickField(raw, ['physicaladdress', 'address', 'homeaddress']);
          const guardianName = pickField(raw, ['guardianname', 'parentname', 'guardian', 'parent']);
          const guardianRelation = pickField(raw, ['guardianrelation', 'relation', 'relationship']) || 'Guardian';
          const guardianContact = pickField(raw, ['guardiancontact', 'parentphone', 'guardianphone', 'phone', 'contact']);

          let issue: string | undefined;
          let duplicateReason: string | undefined;

          if (!fullName) {
            issue = 'Missing full name';
          } else {
            const idKey = nationalId.toLowerCase();
            const ndKey = `${fullName.toLowerCase()}::${dob}`;
            if (idKey && existingIds.has(idKey)) {
              duplicateReason = `Student ID "${nationalId}" already exists`;
            } else if (dob && existingNameDob.has(ndKey)) {
              duplicateReason = `Name + DOB matches existing learner`;
            } else if (idKey && seenIdsInFile.has(idKey)) {
              duplicateReason = `Duplicate ID inside file`;
            } else if (dob && seenNameDobInFile.has(ndKey)) {
              duplicateReason = `Duplicate Name + DOB inside file`;
            }
            if (idKey) seenIdsInFile.add(idKey);
            if (dob) seenNameDobInFile.add(ndKey);
          }

          return {
            rowNum: idx + 2,
            fullName,
            nationalId,
            dob,
            gender,
            className,
            matchedClassId: className ? classByName.get(className.toLowerCase()) : undefined,
            physicalAddress,
            guardianName,
            guardianRelation,
            guardianContact,
            issue,
            duplicateReason,
          };
        });

        setRows(parsed);
      },
      error: (err) => {
        setError(err.message || 'Could not parse CSV file.');
      },
    });
  };

  const summary = useMemo(() => {
    const invalid = rows.filter((r) => !!r.issue).length;
    const duplicates = rows.filter((r) => !r.issue && !!r.duplicateReason).length;
    const ready = rows.filter((r) => !r.issue && (!skipDuplicates || !r.duplicateReason)).length;
    return { total: rows.length, invalid, duplicates, ready };
  }, [rows, skipDuplicates]);

  const handleConfirmImport = async () => {
    const toInsert = rows.filter((r) => !r.issue && (!skipDuplicates || !r.duplicateReason));
    if (toInsert.length === 0) return;
    setImporting(true);
    setError('');
    try {
      const nowIso = new Date().toISOString();
      const actorName = session?.fullName || 'School Administrator';
      let maxNum = 0;
      existingStudents.forEach((s) => {
        const m = s.nationalId?.match(/^STU-(\d+)$/i);
        if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
      });

      const created: Array<{ id: number; record: Student }> = [];
      for (const r of toInsert) {
        maxNum += 1;
        const assignedId = r.nationalId || `STU-${String(maxNum).padStart(5, '0')}`;
        const student: Student = {
          schoolId,
          campusId: 'main',
          fullName: r.fullName,
          nationalId: assignedId,
          dob: r.dob || '',
          gender: r.gender,
          physicalAddress: r.physicalAddress || '',
          guardianData: r.guardianName
            ? [
                {
                  name: r.guardianName,
                  relation: r.guardianRelation,
                  contact: r.guardianContact,
                  address: r.physicalAddress || '',
                },
              ]
            : [],
          enrolmentStatus: 'Enrolled',
          enrolmentHistory: [
            {
              status: 'Enrolled',
              changedAt: nowIso,
              changedBy: actorName,
              note: `Imported from ${fileName || 'CSV file'}`,
            },
          ],
          schoolData: {
            classId: r.matchedClassId,
            assignedSubjects: [],
          },
          version: 1,
          syncStatus: 'Pending',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const newId = await db.students.add(student);
        created.push({ id: newId, record: { ...student, id: newId } });
      }

      for (const item of created) {
        await enqueueSyncAction('record_mutation', item.record as unknown as Record<string, unknown>, schoolId, {
          entity: 'students',
          recordId: String(item.id),
          operation: 'upsert',
          dependencyOrder: 20,
        });
      }
      void syncPendingQueue();

      await recordClientAuditEvent({
        schoolId,
        action: 'STUDENT_BULK_IMPORTED',
        entityType: 'students',
        details: `Bulk imported ${created.length} learner(s) from "${fileName || 'CSV'}" (${summary.duplicates} duplicates detected, skipDuplicates=${skipDuplicates}).`,
      });

      onImported(created.length);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import students.');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <FileSpreadsheet className="w-6 h-6 text-emerald-600" />
            <div>
              <h3 className="text-lg font-black text-[#111111] dark:text-white">
                Import Learners (CSV / Excel Export)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Preview every row and catch duplicates before saving. From Excel, save as CSV (UTF-8).
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4 flex-1">
          <div className="flex flex-wrap items-center gap-3">
            <label className="glow-interactive inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-white text-sm font-extrabold cursor-pointer">
              <Upload className="w-4 h-4" />
              {fileName ? 'Choose Different CSV' : 'Select CSV File'}
              <input type="file" accept=".csv,.tsv,.txt,text/csv" onChange={handleFileChange} className="hidden" />
            </label>
            <button
              type="button"
              onClick={handleDownloadTemplate}
              className="glow-interactive inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-sm font-bold cursor-pointer"
            >
              <Download className="w-4 h-4" />
              Download Template
            </button>
            {fileName && (
              <span className="text-xs font-mono text-slate-500 dark:text-slate-400">File: {fileName}</span>
            )}
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-sm font-bold text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {rows.length > 0 && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                  <div className="uppercase font-bold text-slate-500">Total Rows</div>
                  <div className="text-xl font-black text-[#111111] dark:text-white">{summary.total}</div>
                </div>
                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/25 border border-emerald-200 dark:border-emerald-800">
                  <div className="uppercase font-bold text-emerald-700 dark:text-emerald-400">Will Import</div>
                  <div className="text-xl font-black text-emerald-700 dark:text-emerald-300">{summary.ready}</div>
                </div>
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800">
                  <div className="uppercase font-bold text-amber-700 dark:text-amber-400">Duplicates</div>
                  <div className="text-xl font-black text-amber-700 dark:text-amber-300">{summary.duplicates}</div>
                </div>
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-800">
                  <div className="uppercase font-bold text-rose-700 dark:text-rose-400">Invalid</div>
                  <div className="text-xl font-black text-rose-700 dark:text-rose-300">{summary.invalid}</div>
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-sm font-bold text-slate-700 dark:text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={skipDuplicates}
                  onChange={(e) => setSkipDuplicates(e.target.checked)}
                  className="rounded border-slate-300 text-primary focus:ring-primary"
                />
                Skip detected duplicates automatically (recommended)
              </label>

              <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-xl max-h-72">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-50 dark:bg-slate-800 sticky top-0">
                    <tr>
                      <th className="py-2.5 px-3 font-bold">Row</th>
                      <th className="py-2.5 px-3 font-bold">Full Name</th>
                      <th className="py-2.5 px-3 font-bold">ID</th>
                      <th className="py-2.5 px-3 font-bold">Class</th>
                      <th className="py-2.5 px-3 font-bold">Check</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {rows.map((r) => (
                      <tr key={r.rowNum} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                        <td className="py-2 px-3 font-mono text-slate-400">{r.rowNum}</td>
                        <td className="py-2 px-3 font-bold text-slate-900 dark:text-white">{r.fullName || '—'}</td>
                        <td className="py-2 px-3 font-mono text-slate-500">{r.nationalId || 'Auto'}</td>
                        <td className="py-2 px-3">
                          {r.className ? (
                            <span className={r.matchedClassId ? 'text-emerald-700 dark:text-emerald-400 font-bold' : 'text-amber-600 font-semibold'}>
                              {r.className}{r.matchedClassId ? '' : ' (Unmatched)'}
                            </span>
                          ) : (
                            <span className="text-slate-400">Unassigned</span>
                          )}
                        </td>
                        <td className="py-2 px-3">
                          {r.issue ? (
                            <span className="inline-flex items-center gap-1 text-rose-600 font-bold">
                              <AlertTriangle className="w-3.5 h-3.5" /> {r.issue}
                            </span>
                          ) : r.duplicateReason ? (
                            <span className="inline-flex items-center gap-1 text-amber-600 font-bold">
                              <AlertTriangle className="w-3.5 h-3.5" /> {r.duplicateReason}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-emerald-600 font-bold">
                              <CheckCircle2 className="w-3.5 h-3.5" /> Ready
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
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
            disabled={importing || summary.ready === 0}
            onClick={() => void handleConfirmImport()}
            className="glow-interactive px-5 py-2 rounded-xl bg-emerald-600 text-white text-sm font-extrabold disabled:opacity-50 cursor-pointer"
          >
            {importing ? 'Importing...' : `Import ${summary.ready} Learner${summary.ready === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  );
}
