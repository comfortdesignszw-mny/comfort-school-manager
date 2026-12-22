import React, { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import {
  GraduationCap,
  Award,
  BookOpen,
  DollarSign,
  Calendar,
  FileText,
  Download,
  Upload,
  CheckCircle2,
  X,
  MessageSquare,
} from 'lucide-react';
import type { Assignment, AssignmentAttachment } from '../types';
import {
  validateAttachmentFile,
  readFileAsAttachment,
  downloadAttachment,
  formatFileSize,
  computeStudentFeeStatus,
} from '../utils/grading';

export default function StudentPortal() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const settings = getSettings(activeSchoolId);

  const student = useLiveQuery(async () => {
    if (!session) return null;
    if (session.role === 'Student' && session.userId) {
      const user = await db.users.get(session.userId);
      if (user?.linkedStudentIds && user.linkedStudentIds.length > 0) {
        return db.students.get(user.linkedStudentIds[0]);
      }
      return null;
    }
    return db.students.toCollection().first();
  }, [session?.userId, session?.role]);

  const studentClass = useLiveQuery(
    async () => (student?.schoolData?.classId ? db.classes.get(student.schoolData.classId) : undefined),
    [student?.schoolData?.classId]
  );

  const fees = useLiveQuery(async () => {
    if (!student?.id) return [];
    return db.fees.where('studentId').equals(student.id).toArray();
  }, [student?.id]) || [];

  const attendanceRecords = useLiveQuery(async () => {
    if (!student?.id) return [];
    return db.attendance.where('studentId').equals(student.id).toArray();
  }, [student?.id]) || [];

  // Assignments for this student's class ONLY
  const assignments = useLiveQuery(async () => {
    if (!student?.schoolData?.classId) return [];
    return db.assignments.where('classId').equals(student.schoolData.classId).reverse().sortBy('createdAt');
  }, [student?.schoolData?.classId]) || [];

  // Strictly THIS student's submissions ONLY — never another student's answers or grades
  const mySubmissions = useLiveQuery(async () => {
    if (!student?.id) return [];
    return db.assignmentSubmissions.where('studentId').equals(student.id).toArray();
  }, [student?.id]) || [];

  const [submittingFor, setSubmittingFor] = useState<Assignment | null>(null);
  const [answerText, setAnswerText] = useState('');
  const [attachments, setAttachments] = useState<AssignmentAttachment[]>([]);
  const [uploadError, setUploadError] = useState('');
  const [saving, setSaving] = useState(false);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setUploadError('');
    const files: File[] = e.target.files ? Array.from(e.target.files) : [];
    const loaded: AssignmentAttachment[] = [];
    for (const file of files) {
      const err = validateAttachmentFile(file);
      if (err) {
        setUploadError(err);
        continue;
      }
      loaded.push(await readFileAsAttachment(file));
    }
    setAttachments((p) => [...p, ...loaded]);
    e.target.value = '';
  };

  const handleSubmitAnswer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!submittingFor?.id || !student?.id) return;
    if (!answerText.trim() && attachments.length === 0) {
      setUploadError('Please write your answer or attach a file/photo before submitting.');
      return;
    }

    setSaving(true);
    try {
      const existing = mySubmissions.find((s) => s.assignmentId === submittingFor.id);
      const now = new Date().toISOString();
      if (existing?.id) {
        await db.assignmentSubmissions.update(existing.id, {
          answerText: answerText.trim(),
          attachments,
          submittedAt: now,
        });
      } else {
        await db.assignmentSubmissions.add({
          schoolId: activeSchoolId,
          assignmentId: submittingFor.id,
          studentId: student.id,
          studentName: student.fullName,
          classId: submittingFor.classId,
          answerText: answerText.trim(),
          attachments,
          submittedAt: now,
          maxScore: submittingFor.maxScore,
        });
      }
      setSubmittingFor(null);
      setAnswerText('');
      setAttachments([]);
      setUploadError('');
    } finally {
      setSaving(false);
    }
  };

  if (!student) {
    return (
      <div className="p-8 text-center">
        <GraduationCap className="w-16 h-16 mx-auto text-gray-400 mb-4" />
        <h2 className="text-xl font-bold text-gray-800 dark:text-white">Student Record Not Found</h2>
        <p className="text-sm text-gray-500 mt-2">No student profile is linked to this account yet. Please contact your School Administrator.</p>
      </div>
    );
  }

  const attendanceRate =
    attendanceRecords.length > 0
      ? Math.round(
          ((attendanceRecords.filter((a) => a.status === 'Present').length +
            attendanceRecords.filter((a) => a.status === 'Late').length * 0.5) /
            attendanceRecords.length) *
            100
        )
      : 100;

  const expectedFee = studentClass?.feeAmount || settings.standardFeeAmount || 450;
  const feeStatus = computeStudentFeeStatus(fees, expectedFee);

  return (
    <div className="space-y-6 pb-12">
      <div className="bg-gradient-to-r from-emerald-600 to-teal-700 text-white p-6 rounded-2xl shadow-lg flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <span className="bg-white/20 text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider">Student Portal</span>
          <h1 className="text-2xl font-black mt-2">Hello, {student.fullName}</h1>
          <p className="text-sm text-emerald-100 mt-1">
            ID: <span className="font-mono font-bold">{student.nationalId}</span>
            {studentClass ? ` • Class: ${studentClass.name}` : ''}
            {studentClass?.assignedTeacherName ? ` • Teacher: ${studentClass.assignedTeacherName}` : ''}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
          <div className="w-14 h-14 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 rounded-2xl mx-auto flex items-center justify-center mb-3">
            <Award className="w-7 h-7" />
          </div>
          <span className="text-xs text-gray-400 uppercase font-bold block">Subjects / Marks</span>
          <span className="text-2xl font-black text-gray-900 dark:text-white mt-1 block">
            {student.schoolData?.marks ? Object.keys(student.schoolData.marks).length : student.schoolData?.assignedSubjects?.length || 0}
          </span>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
          <div className="w-14 h-14 bg-blue-50 dark:bg-blue-500/10 text-blue-600 rounded-2xl mx-auto flex items-center justify-center mb-3">
            <BookOpen className="w-7 h-7" />
          </div>
          <span className="text-xs text-gray-400 uppercase font-bold block">My Attendance Rate</span>
          <span className="text-2xl font-black text-gray-900 dark:text-white mt-1 block">
            {attendanceRecords.length > 0 ? `${attendanceRate}%` : 'No logs yet'}
          </span>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
          <div className="w-14 h-14 bg-amber-50 dark:bg-amber-500/10 text-amber-600 rounded-2xl mx-auto flex items-center justify-center mb-3">
            <DollarSign className="w-7 h-7" />
          </div>
          <span className="text-xs text-gray-400 uppercase font-bold block">Fee Status</span>
          <span className="text-2xl font-black text-gray-900 dark:text-white mt-1 block">{feeStatus}</span>
        </div>
      </div>

      {/* Private Subject Results & Grades */}
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm">
        <h3 className="font-bold text-lg text-gray-900 dark:text-white mb-4 flex items-center gap-2">
          <Calendar className="w-5 h-5 text-emerald-600" /> My Subject Results &amp; Grades
        </h3>
        {student.schoolData?.marks && Object.keys(student.schoolData.marks).length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {Object.entries(student.schoolData.marks).map(([subject, score]) => (
              <div key={subject} className="p-4 bg-gray-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 flex justify-between items-center">
                <span className="font-bold text-gray-800 dark:text-white">{subject}</span>
                <span className="text-lg font-black text-emerald-600 dark:text-emerald-400">{score}%</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-gray-500 italic">No published marks available yet.</p>
        )}
      </div>

      {/* Combined Class Performance Note (NO peer individual marks shown) */}
      {studentClass?.classPerformanceNote && (
        <div className="bg-blue-50 dark:bg-cyan-950/30 border border-blue-200 dark:border-cyan-800/40 p-5 rounded-2xl space-y-2">
          <h3 className="font-black text-base text-[#0056b3] dark:text-cyan-300 flex items-center gap-2">
            <MessageSquare className="w-5 h-5" /> Combined Class Performance Summary ({studentClass.name})
          </h3>
          <p className="text-sm text-[#111111] dark:text-slate-200 whitespace-pre-wrap">{studentClass.classPerformanceNote}</p>
          {studentClass.classPerformanceUpdatedBy && (
            <p className="text-xs text-slate-500">
              Written by {studentClass.classPerformanceUpdatedBy}
              {studentClass.classPerformanceUpdatedAt
                ? ` • ${new Date(studentClass.classPerformanceUpdatedAt).toLocaleDateString()}`
                : ''}
            </p>
          )}
        </div>
      )}

      {/* Assignments & Private Answer Upload */}
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm space-y-4">
        <h3 className="font-bold text-lg text-gray-900 dark:text-white flex items-center gap-2">
          <FileText className="w-5 h-5 text-primary" /> My Class Assignments
        </h3>
        {assignments.length === 0 ? (
          <p className="text-sm text-slate-500 italic">No assignments have been posted for your class yet.</p>
        ) : (
          <div className="space-y-4">
            {assignments.map((a) => {
              const mySub = mySubmissions.find((s) => s.assignmentId === a.id);
              const subMax = mySub?.maxScore || a.maxScore || 100;
              const subPct =
                mySub?.score !== undefined ? Math.round((mySub.score / subMax) * 100) : null;
              const openSubmission = () => {
                setSubmittingFor(a);
                setAnswerText(mySub?.answerText || '');
                setAttachments(mySub?.attachments || []);
                setUploadError('');
              };
              return (
                <div
                  key={a.id}
                  onClick={openSubmission}
                  className="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 hover:border-primary/50 hover:shadow-sm transition-all space-y-3 cursor-pointer"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2 mb-1">
                        <span className="text-[10px] font-extrabold uppercase text-primary">{a.subject}</span>
                        {mySub ? (
                          subPct !== null ? (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[10px] font-black">
                              Graded: {subPct}% ({mySub.grade})
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 dark:bg-blue-500/20 dark:text-blue-300 text-[10px] font-black">
                              Submitted &bull; Awaiting Grading
                            </span>
                          )
                        ) : (
                          <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-[10px] font-black">
                            Not Submitted
                          </span>
                        )}
                      </div>
                      <h4 className="font-black text-base text-[#111111] dark:text-white">{a.title}</h4>
                      <p className="text-xs text-slate-500">By {a.teacherName} &bull; Due {a.dueDate} &bull; Out of {a.maxScore}</p>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openSubmission();
                      }}
                      className="min-h-[38px] px-4 rounded-xl bg-primary text-white text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" /> {mySub ? 'Update My Answer' : 'Click to Answer'}
                    </button>
                  </div>

                  {a.instructions && (
                    <p className="text-sm text-slate-700 dark:text-slate-300 whitespace-pre-wrap">{a.instructions}</p>
                  )}

                  {a.attachments.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {a.attachments.map((att, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            downloadAttachment(att);
                          }}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-bold hover:border-primary cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5 text-primary" />
                          <span>{att.name}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {mySub && (
                    <div className="p-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/40 space-y-1.5">
                      <p className="text-xs font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
                        <CheckCircle2 className="w-4 h-4" />
                        Submitted privately on {new Date(mySub.submittedAt).toLocaleString()}
                      </p>
                      {mySub.score !== undefined && subPct !== null ? (
                        <p className="text-sm font-black text-emerald-900 dark:text-emerald-200">
                          My Grade: {mySub.score}/{subMax} &mdash; {subPct}% (Grade {mySub.grade})
                        </p>
                      ) : (
                        <p className="text-xs text-slate-600 dark:text-slate-400">Waiting for your teacher to grade this privately.</p>
                      )}
                      {mySub.feedback && (
                        <p className="text-xs italic text-slate-700 dark:text-slate-300">Teacher comment: {mySub.feedback}</p>
                      )}
                      {mySub.attachments.length > 0 && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {mySub.attachments.map((att, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                downloadAttachment(att);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white dark:bg-slate-900 border text-[11px] font-bold cursor-pointer"
                            >
                              <Download className="w-3 h-3 text-emerald-600" /> {att.name}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Upload Answer Modal */}
      {submittingFor && (
        <div className="fixed inset-0 bg-black/60 z-[70] flex items-center justify-center p-3" onClick={() => setSubmittingFor(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="text-lg font-black text-[#111111] dark:text-white">
                Submit Answer: {submittingFor.title}
              </h3>
              <button type="button" onClick={() => setSubmittingFor(null)} className="p-1.5 rounded-lg hover:bg-slate-100 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSubmitAnswer} className="p-5 overflow-y-auto space-y-4">
              <p className="text-xs font-semibold text-blue-800 dark:text-cyan-300 bg-blue-50 dark:bg-cyan-500/10 border border-blue-200 dark:border-cyan-500/30 rounded-xl p-3">
                Private submission: only your teacher, school admin, linked parent, and you can view your answers and grade.
              </p>
              <div>
                <label className="block text-xs font-bold uppercase text-slate-500 mb-1">Your Written Answer</label>
                <textarea rows={5} value={answerText} onChange={(e) => setAnswerText(e.target.value)} className="input-field" placeholder="Type your answer here..." />
              </div>
              <div>
                <label className="block text-xs font-bold uppercase text-slate-500 mb-1">
                  Attach Work (PDF, DOC, DOCX, TXT, Photos / Screenshots — max 4 MB)
                </label>
                <label className="flex items-center justify-center gap-2 p-3 border-2 border-dashed border-slate-300 dark:border-slate-700 rounded-xl cursor-pointer hover:border-primary text-sm font-bold text-primary">
                  <Upload className="w-4 h-4" /> Attach File(s)
                  <input type="file" multiple accept=".pdf,.doc,.docx,.txt,image/*" className="hidden" onChange={(e) => void handleFileChange(e)} />
                </label>
                {uploadError && <p className="text-xs font-bold text-red-600 mt-1">{uploadError}</p>}
                {attachments.length > 0 && (
                  <div className="flex flex-wrap gap-2 mt-2">
                    {attachments.map((att, idx) => (
                      <span key={idx} className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-bold">
                        {att.name} ({formatFileSize(att.size)})
                        <button type="button" onClick={() => setAttachments((p) => p.filter((_, i) => i !== idx))} className="text-red-500 cursor-pointer">
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setSubmittingFor(null)} className="px-4 py-2 rounded-xl border font-bold text-sm cursor-pointer">Cancel</button>
                <button type="submit" disabled={saving} className="px-5 py-2 rounded-xl bg-emerald-600 text-white font-extrabold text-sm cursor-pointer disabled:opacity-60">
                  {saving ? 'Submitting...' : 'Submit to Teacher'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
