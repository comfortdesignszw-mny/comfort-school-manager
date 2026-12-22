import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import { GraduationCap, Award, BookOpen, DollarSign, Calendar } from 'lucide-react';

export default function StudentPortal() {
  const session = getCurrentSession();
  const settings = getSettings(session?.schoolId || 'comfort-academy');

  const student = useLiveQuery(async () => {
    if (!session) return null;
    if (session.role === 'Student' && session.userId) {
      const user = await db.users.get(session.userId);
      if (user?.linkedStudentIds && user.linkedStudentIds.length > 0) {
        return await db.students.get(user.linkedStudentIds[0]);
      }
    }
    return await db.students.toCollection().first();
  }, [session]);

  const fees = useLiveQuery(async () => {
    if (!student?.id) return [];
    return await db.fees.where('studentId').equals(student.id).toArray();
  }, [student?.id]) || [];

  if (!student) {
    return (
      <div className="p-8 text-center">
        <GraduationCap className="w-16 h-16 mx-auto text-gray-400 mb-4" />
        <h2 className="text-xl font-bold text-gray-800 dark:text-white">Student Record Not Found</h2>
        <p className="text-sm text-gray-500 mt-2">No student profile is linked to this account.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="bg-gradient-to-r from-emerald-600 to-teal-700 text-white p-6 rounded-2xl shadow-lg flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <span className="bg-white/20 text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider">Student Portal</span>
          <h1 className="text-2xl font-black mt-2">Hello, {student.fullName}</h1>
          <p className="text-sm text-emerald-100 mt-1">Admission Number: <span className="font-mono font-bold">{student.nationalId}</span></p>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
          <div className="w-16 h-16 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 rounded-2xl mx-auto flex items-center justify-center mb-4">
            <Award className="w-8 h-8" />
          </div>
          <span className="text-xs text-gray-400 uppercase font-bold block">Assigned Subjects</span>
          <span className="text-2xl font-black text-gray-900 dark:text-white mt-1 block">
            {student.schoolData?.assignedSubjects?.length || 3}
          </span>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
          <div className="w-16 h-16 bg-blue-50 dark:bg-blue-500/10 text-blue-600 rounded-2xl mx-auto flex items-center justify-center mb-4">
            <BookOpen className="w-8 h-8" />
          </div>
          <span className="text-xs text-gray-400 uppercase font-bold block">Attendance Rate</span>
          <span className="text-2xl font-black text-gray-900 dark:text-white mt-1 block">98.5%</span>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
          <div className="w-16 h-16 bg-amber-50 dark:bg-amber-500/10 text-amber-600 rounded-2xl mx-auto flex items-center justify-center mb-4">
            <DollarSign className="w-8 h-8" />
          </div>
          <span className="text-xs text-gray-400 uppercase font-bold block">Fee Balance Status</span>
          <span className="text-2xl font-black text-gray-900 dark:text-white mt-1 block">
            {fees.some(f => f.status === 'Unpaid') ? 'Outstanding' : 'Cleared'}
          </span>
        </div>
      </div>

      {/* Marks / Report Card View */}
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm">
        <h3 className="font-bold text-lg text-gray-900 dark:text-white mb-4 flex items-center gap-2">
          <Calendar className="w-5 h-5 text-emerald-600" /> Subject Results & Grades
        </h3>
        {student.schoolData?.marks && Object.keys(student.schoolData.marks).length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {Object.entries(student.schoolData.marks).map(([subject, score]) => (
              <div key={subject} className="p-4 bg-gray-50 dark:bg-slate-800 rounded-xl border flex justify-between items-center">
                <span className="font-bold text-gray-800 dark:text-white">{subject}</span>
                <span className="text-lg font-black text-emerald-600 dark:text-emerald-400">{score}%</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-gray-500 italic">No published marks available.</p>
        )}
      </div>
    </div>
  );
}
