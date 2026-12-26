import React, { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import { Plus, X, Archive, RotateCcw, Trash2, Edit2, BookOpen, User, BarChart2, Award, UserPlus, Clock, Lock, Calendar, Users, CheckCircle2, ExternalLink, MapPin, AlertCircle } from 'lucide-react';
import type { Class, Student, TimetableSlot, UserAccount } from '../types';
import {
  archiveClassOnlineFirst,
  canUserWriteClasses,
  createClassOnlineFirst,
  fetchClassesFromServer,
  restoreClassOnlineFirst,
  syncUserAssignedClassesToServer,
  updateClassOnlineFirst,
} from '../services/classService';
import { recordClientAuditEvent } from '../utils/auditClient';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer } from 'recharts';
import Tooltip from '../components/Tooltip';
import { detectTimetableClash, sanitizeHttpUrl } from '../utils/timetable';

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

interface AvailableTeacher {
  key: string;
  fullName: string;
  title: string;
  userId?: string;
  username?: string;
  source: 'account' | 'staff' | 'both';
  assignedClassIds: number[];
}

async function syncTeacherClassAssignments(params: {
  classId: number;
  className: string;
  schoolId: string;
  newTeacherNames: string[];
  previousTeacherNames: string[];
  actorId: string;
  actorName: string;
}) {
  const { classId, className, schoolId, newTeacherNames, previousTeacherNames, actorId, actorName } = params;
  const normalize = (s: string) => s.trim().toLowerCase();
  const nextSet = new Set(newTeacherNames.map(normalize).filter(Boolean));
  const prevSet = new Set(previousTeacherNames.map(normalize).filter(Boolean));

  const allUsers = await db.users.toArray();
  const schoolTeachers = allUsers.filter(
    (u) => (!u.schoolId || u.schoolId === schoolId) && u.role === 'Teacher'
  );

  for (const teacher of schoolTeachers) {
    const tName = normalize(teacher.fullName || '');
    if (!tName) continue;
    const currentIds = Array.isArray(teacher.assignedClassIds) ? [...teacher.assignedClassIds] : [];
    const shouldHave = nextSet.has(tName);
    const hadBefore = prevSet.has(tName);

    if (shouldHave && !currentIds.includes(classId)) {
      const nextIds = [...currentIds, classId];
      await db.users.update(teacher.id, { assignedClassIds: nextIds });
      void syncUserAssignedClassesToServer(teacher.id, nextIds);
    } else if (!shouldHave && hadBefore && currentIds.includes(classId)) {
      const nextIds = currentIds.filter((id) => id !== classId);
      await db.users.update(teacher.id, { assignedClassIds: nextIds });
      void syncUserAssignedClassesToServer(teacher.id, nextIds);
    }
  }

  if (newTeacherNames.length > 0 || previousTeacherNames.length > 0) {
    await recordClientAuditEvent({
      action: 'TEACHER_ASSIGNED_TO_CLASS',
      entityType: 'classes',
      entityId: String(classId),
      schoolId,
      details: `Updated teacher assignment(s) for ${className}: ${newTeacherNames.length > 0 ? newTeacherNames.join(', ') : 'Unassigned'}.`,
    });
  }
}

function collectClassTeacherNames(cls?: Partial<Class> | null): string[] {
  if (!cls) return [];
  const names: string[] = [];
  if (cls.assignedTeacherName?.trim()) names.push(cls.assignedTeacherName.trim());
  cls.subjectTeachers?.forEach((st) => {
    if (st.teacherName?.trim()) names.push(st.teacherName.trim());
  });
  cls.courses?.forEach((c) => {
    if (c.lecturer?.trim()) names.push(c.lecturer.trim());
  });
  return Array.from(new Set(names));
}

export default function Classes() {
  const [isAdding, setIsAdding] = useState(false);
  const [editingClass, setEditingClass] = useState<Class | null>(null);
  const [selectedClassId, setSelectedClassId] = useState<number | null>(null);
  const [editingStudentMarks, setEditingStudentMarks] = useState<Student | null>(null);
  const [isSeeding, setIsSeeding] = useState(false);
  const [assignToast, setAssignToast] = useState('');
  const [actionError, setActionError] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [pendingArchiveClass, setPendingArchiveClass] = useState<Class | null>(null);
  const [isArchiving, setIsArchiving] = useState(false);

  const session = getCurrentSession();
  const isTeacher = session?.role === 'Teacher';
  const canManageClasses = canUserWriteClasses(session?.role);
  const activeSchoolId = session?.schoolId || 'comfort-academy';

  // Pull authoritative classes from Cloudflare D1 when online
  useEffect(() => {
    let active = true;
    void fetchClassesFromServer({ includeArchived: showArchived, schoolId: activeSchoolId }).then((res) => {
      if (active && res.error) {
        setActionError(res.error);
      }
    });
    const onCloudUpdate = () => {
      void fetchClassesFromServer({ includeArchived: showArchived, schoolId: activeSchoolId });
    };
    window.addEventListener('comfort:cloud-data-updated', onCloudUpdate);
    return () => {
      active = false;
      window.removeEventListener('comfort:cloud-data-updated', onCloudUpdate);
    };
  }, [activeSchoolId, showArchived]);

  const showToast = (msg: string) => {
    setActionError('');
    setAssignToast(msg);
    setTimeout(() => setAssignToast(''), 5000);
  };

  const classes = useLiveQuery(async () => {
    const list = await db.classes.toArray();
    return list.filter((c) => {
      const sameSchool = !c.schoolId || c.schoolId.toLowerCase() === activeSchoolId.toLowerCase();
      if (!sameSchool) return false;
      if (!showArchived && c.status === 'Archived') return false;
      return true;
    });
  }, [activeSchoolId, showArchived]) || [];

  const schoolUsers = useLiveQuery(async () => {
    const list = await db.users.toArray();
    return list.filter((u) => !u.schoolId || u.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const schoolStaff = useLiveQuery(async () => {
    const list = await db.staff.toArray();
    return list.filter((s) => (!s.schoolId || s.schoolId === activeSchoolId) && s.status === 'Active');
  }, [activeSchoolId]) || [];

  // Unified available teachers list combining Teacher User Accounts and active Staff
  const availableTeachers: AvailableTeacher[] = React.useMemo(() => {
    const map = new Map<string, AvailableTeacher>();
    schoolUsers
      .filter((u: UserAccount) => u.role === 'Teacher')
      .forEach((u) => {
        const key = (u.fullName || u.username || '').trim().toLowerCase();
        if (!key) return;
        map.set(key, {
          key,
          fullName: u.fullName || u.username,
          title: 'Teacher Account',
          userId: u.id,
          username: u.username,
          source: 'account',
          assignedClassIds: [...(u.assignedClassIds || [])],
        });
      });

    schoolStaff.forEach((s) => {
      const key = (s.fullName || '').trim().toLowerCase();
      if (!key) return;
      const existing = map.get(key);
      if (existing) {
        existing.source = 'both';
        existing.title = s.title || existing.title;
      } else {
        map.set(key, {
          key,
          fullName: s.fullName,
          title: s.title || 'Staff',
          source: 'staff',
          assignedClassIds: [],
        });
      }
    });

    // Also include classes where teacher is linked by name
    classes.forEach((c) => {
      if (!c.id) return;
      collectClassTeacherNames(c).forEach((name) => {
        const entry = map.get(name.trim().toLowerCase());
        if (entry && !entry.assignedClassIds.includes(c.id!)) {
          entry.assignedClassIds.push(c.id!);
        }
      });
    });

    return Array.from(map.values()).sort((a, b) => a.fullName.localeCompare(b.fullName));
  }, [schoolUsers, schoolStaff, classes]);

  const settings = getSettings(activeSchoolId);

  const canWriteClass = (_cls?: Class | null): boolean => canManageClasses;

  const handleQuickAssignTeacher = async (cls: Class, nextTeacherName: string) => {
    if (!cls.id || !canManageClasses) return;
    setActionError('');
    const trimmed = nextTeacherName.trim();
    const prevNames = collectClassTeacherNames(cls);
    const result = await updateClassOnlineFirst(cls, {
      assignedTeacherName: trimmed || undefined,
    });
    if (result.status === 'error') {
      setActionError(result.error);
      return;
    }
    if (result.status === 'conflict') {
      setActionError(result.error);
      return;
    }
    await syncTeacherClassAssignments({
      classId: result.data.id ?? cls.id,
      className: cls.name,
      schoolId: activeSchoolId,
      newTeacherNames: collectClassTeacherNames(result.data),
      previousTeacherNames: prevNames,
      actorId: session?.userId || 'system',
      actorName: session?.fullName || 'Admin',
    });
    const matchedAccount = schoolUsers.find(
      (u) => u.role === 'Teacher' && u.fullName.trim().toLowerCase() === trimmed.toLowerCase()
    );
    showToast(
      result.status === 'pending'
        ? result.message
        : trimmed
          ? `Saved: ${trimmed} assigned to ${cls.name}${
              matchedAccount ? ' — synced across Assignments, Attendance & Fees.' : '.'
            }`
          : `Saved: Class teacher removed from ${cls.name}.`
    );
  };

  const handleQuickAssignSubjectTeacher = async (cls: Class, subjectName: string, nextTeacherName: string) => {
    if (!cls.id || !canManageClasses) return;
    setActionError('');
    const trimmed = nextTeacherName.trim();
    const prevNames = collectClassTeacherNames(cls);
    const matched = availableTeachers.find(
      (t) => t.fullName.trim().toLowerCase() === trimmed.toLowerCase()
    );
    const nextSubjectTeachers = (cls.subjectTeachers || []).map((st) =>
      st.subject === subjectName
        ? {
            ...st,
            teacherName: trimmed,
            teacherId: matched?.userId,
            teacherUsername: matched?.username,
            periodLabel: st.periodLabel || `${cls.name} • ${subjectName} Period`,
          }
        : st
    );
    const result = await updateClassOnlineFirst(cls, { subjectTeachers: nextSubjectTeachers });
    if (result.status === 'error' || result.status === 'conflict') {
      setActionError(result.error);
      return;
    }
    await syncTeacherClassAssignments({
      classId: result.data.id ?? cls.id,
      className: cls.name,
      schoolId: activeSchoolId,
      newTeacherNames: collectClassTeacherNames(result.data),
      previousTeacherNames: prevNames,
      actorId: session?.userId || 'system',
      actorName: session?.fullName || 'Admin',
    });
    showToast(
      result.status === 'pending'
        ? result.message
        : trimmed
          ? `Saved: ${trimmed} assigned to teach ${subjectName} in ${cls.name}.`
          : `Saved: ${subjectName} teacher cleared in ${cls.name}.`
    );
  };

  const handleSyncSubjectsToClassStudents = async (cls: Class) => {
    if (!cls.id || isTeacher) return;
    const classSubjects = (cls.subjectTeachers || []).map((st) => st.subject).filter(Boolean);
    if (classSubjects.length === 0) return;
    const targetStudents = students.filter(
      (s) => s.schoolData?.classId != null && Number(s.schoolData.classId) === Number(cls.id) && s.id !== undefined
    );
    const now = new Date().toISOString();
    await db.transaction('rw', [db.students], async () => {
      for (const s of targetStudents) {
        const merged = Array.from(new Set([...(s.schoolData?.assignedSubjects || []), ...classSubjects]));
        await db.students.update(s.id!, {
          schoolId: s.schoolId || activeSchoolId,
          schoolData: { ...(s.schoolData || {}), assignedSubjects: merged },
          updatedAt: now,
        });
      }
    });
    setAssignToast(`Synced ${classSubjects.length} subject(s) to all ${targetStudents.length} students in ${cls.name}.`);
    setTimeout(() => setAssignToast(''), 5000);
  };

  const getSubjectsForClass = (cls: Class, mode: string) => {
    if (mode === 'Primary') {
      return ['Mathematics', 'English', 'Science', 'Social Studies', 'Arts'];
    } else if (mode === 'Secondary') {
      const list = cls.subjectTeachers?.map(st => st.subject) || [];
      return list.length > 0 ? list : ['Mathematics', 'English', 'Geography', 'Physics', 'History'];
    } else {
      const list = cls.courses?.map(c => `${c.code}`) || [];
      return list.length > 0 ? list : ['COMP101', 'COMP102', 'MATH201', 'LIT301'];
    }
  };

  const activeClassId = selectedClassId ?? classes[0]?.id ?? null;
  const selectedClassObj = classes.find(c => c.id === activeClassId);

  const students = useLiveQuery(async () => {
    const all = await db.students.toArray();
    return all.filter((s) => !s.schoolId || s.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];
  const classStudents = students.filter(
    (s) => activeClassId != null && s.schoolData?.classId != null && Number(s.schoolData.classId) === Number(activeClassId)
  );

  const getSubjectStudentStats = (clsObj: Class) => {
    const clsSts = students.filter(
      (s) => clsObj.id != null && s.schoolData?.classId != null && Number(s.schoolData.classId) === Number(clsObj.id)
    );
    const stats: { [subject: string]: number } = {};
    const classSubjDefaults = (clsObj.subjectTeachers || []).map((st) => st.subject).filter(Boolean);
    // Ensure every configured subject on the class appears in the list even before students pick subjects
    classSubjDefaults.forEach((sub) => {
      if (stats[sub] === undefined) stats[sub] = 0;
    });
    
    clsSts.forEach(student => {
      let subjs: string[] = [];
      if (settings.systemMode === 'Primary') {
        subjs = ['Mathematics', 'English', 'Science', 'Social Studies', 'Arts'];
      } else if (settings.systemMode === 'Secondary' || settings.systemMode === 'Combined') {
        subjs = student.schoolData?.assignedSubjects && student.schoolData.assignedSubjects.length > 0
          ? student.schoolData.assignedSubjects
          : classSubjDefaults;
      } else { // Tertiary
        subjs = student.schoolData?.assignedSubjects || [];
        if (subjs.length === 0 && clsObj.courses) {
          subjs = clsObj.courses.map(c => c.code);
        }
      }
      
      subjs.forEach(sub => {
        stats[sub] = (stats[sub] || 0) + 1;
      });
    });
    
    return stats;
  };

  const handleSeedDemoData = async () => {
    if (!activeClassId || !selectedClassObj) return;
    setIsSeeding(true);
    try {
      const subjects = getSubjectsForClass(selectedClassObj, settings.systemMode);
      const demoNames = ['Alice Smith', 'Bob Johnson', 'Charlie Brown'];
      const firstNames = ['Alice', 'Bob', 'Charlie'];
      
      for (let i = 0; i < demoNames.length; i++) {
        const marks: { [key: string]: number } = {};
        for (const sub of subjects) {
          marks[sub] = Math.floor(Math.random() * 30) + 65; // random mark between 65 and 95
        }
        
        await db.students.add({
          schoolId: activeSchoolId,
          fullName: demoNames[i],
          dob: '2012-05-15',
          gender: i === 1 ? 'Male' : 'Female',
          nationalId: `DEMO-00${i+1}-${Math.floor(Math.random() * 900 + 100)}`,
          physicalAddress: '123 School Rd',
          guardianData: [{ name: `Guardian of ${firstNames[i]}`, relation: 'Parent', contact: '+15550199', address: '123 School Rd' }],
          schoolData: {
            classId: activeClassId,
            assignedSubjects: settings.systemMode === 'Secondary' || settings.systemMode === 'Combined' ? subjects : [],
            marks
          }
        });
      }
    } catch (err) {
      console.error(err);
    } finally {
      setIsSeeding(false);
    }
  };

  const handleArchiveClass = (cls: Class) => {
    setPendingArchiveClass(cls);
  };

  const confirmArchiveClass = async () => {
    if (!pendingArchiveClass) return;
    setIsArchiving(true);
    setActionError('');
    try {
      const target = pendingArchiveClass;
      const result = await archiveClassOnlineFirst(target);
      if (result.status === 'error' || result.status === 'conflict') {
        setActionError(result.error);
        setPendingArchiveClass(null);
        return;
      }
      setPendingArchiveClass(null);
      if (target.id !== undefined && selectedClassId === target.id) setSelectedClassId(null);
      showToast(result.message);
    } finally {
      setIsArchiving(false);
    }
  };

  const handleRestoreClass = async (cls: Class) => {
    setActionError('');
    const result = await restoreClassOnlineFirst(cls);
    if (result.status === 'error' || result.status === 'conflict') {
      setActionError(result.error);
      return;
    }
    showToast(result.message);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap justify-between items-center gap-3">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 tracking-tight">Manage {settings.systemMode === 'Tertiary' ? 'Programs' : 'Classes'}</h2>
          <p className="text-gray-500 mt-1">
            Setting up for <span className="font-semibold text-primary">{settings.systemMode} Mode</span>
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canManageClasses && (
            <button
              type="button"
              onClick={() => setShowArchived((v) => !v)}
              className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                showArchived
                  ? 'bg-amber-50 border-amber-300 text-amber-800 dark:bg-amber-950/30 dark:border-amber-700 dark:text-amber-200'
                  : 'border-gray-300 dark:border-slate-700 text-gray-600 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800'
              }`}
            >
              {showArchived ? 'Hide Archived' : 'Show Archived'}
            </button>
          )}
          {canManageClasses && (
            <button
              onClick={() => setIsAdding(true)}
              className="bg-primary text-white px-4 py-2 rounded-lg font-medium flex items-center gap-2 hover:bg-primary/95 transition-colors shadow-lg shadow-cyan-500/10 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              {settings.systemMode === 'Tertiary' ? 'Create Program' : 'Create Class'}
            </button>
          )}
        </div>
      </div>

      {actionError && (
        <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-sm font-semibold text-rose-800 dark:text-rose-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{actionError}</span>
          </div>
          <button type="button" onClick={() => setActionError('')} className="text-rose-500 hover:text-rose-700 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {assignToast && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-sm font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{assignToast}</span>
        </div>
      )}

      {/* Available Teachers Overview (Admin Only) */}
      {!isTeacher && (
        <div className="glass-card p-5 space-y-3 border border-primary/15">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-bold text-gray-900 dark:text-white flex items-center gap-2">
                <Users className="w-5 h-5 text-primary" />
                Available Teachers ({availableTeachers.length})
              </h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Assign any available teacher below to a class. Assigned teachers automatically gain access to post assignments, grade submissions privately, monitor attendance, and view class fees.
              </p>
            </div>
          </div>

          {availableTeachers.length === 0 ? (
            <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/40 rounded-lg p-3 font-medium">
              No teachers found yet. Create Teacher login accounts in <strong>Settings &rarr; User Accounts</strong> or add them in the <strong>Staff Directory</strong> so they appear here.
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {availableTeachers.map((t) => {
                const assignedNames = t.assignedClassIds
                  .map((id) => classes.find((c) => c.id === id)?.name)
                  .filter(Boolean) as string[];
                return (
                  <div
                    key={t.key}
                    className="p-3 rounded-xl bg-gray-50 dark:bg-slate-900/60 border border-gray-200 dark:border-slate-800 flex items-start justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-sm text-gray-900 dark:text-white truncate">{t.fullName}</div>
                      <div className="text-[11px] text-gray-500 flex items-center gap-1.5 mt-0.5 flex-wrap">
                        <span>{t.title}</span>
                        {t.source === 'both' || t.source === 'account' ? (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[10px] font-bold">
                            Login Ready
                          </span>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300 text-[10px] font-bold">
                            Staff Only
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] mt-1 font-semibold text-primary dark:text-cyan-400">
                        {assignedNames.length > 0 ? assignedNames.join(', ') : 'Unassigned'}
                      </div>
                    </div>
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-primary/10 text-primary dark:text-cyan-300 shrink-0">
                      {assignedNames.length} {assignedNames.length === 1 ? 'class' : 'classes'}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {classes.length === 0 ? (
          <div className="col-span-full py-16 text-center border-dashed border-2 bg-gray-50/50 dark:bg-slate-900/40 rounded-xl border-gray-200 dark:border-cyan-900/20">
            <BookOpen className="w-16 h-16 mx-auto text-gray-300 dark:text-gray-600 mb-4" strokeWidth={1} />
            <h3 className="text-gray-900 dark:text-gray-200 font-bold text-lg mb-1">No {settings.systemMode === 'Tertiary' ? 'programs' : 'classes'} created yet</h3>
            <p className="text-gray-500 dark:text-gray-400 text-sm max-w-sm mx-auto mb-4">You haven't set up the academic structure. Create your first class/program to begin adding students.</p>
            <button 
              onClick={() => setIsAdding(true)}
              className="bg-primary/10 text-primary dark:bg-primary/20 dark:text-cyan-400 px-4 py-2 rounded-lg font-bold text-sm hover:bg-primary/20 transition-colors inline-flex items-center gap-2"
            >
              <Plus className="w-4 h-4" /> Create {settings.systemMode === 'Tertiary' ? 'Program' : 'Class'}
            </button>
          </div>
        ) : (
          classes.map(cls => {
            const isSelected = cls.id === activeClassId;
            const clsStudentsCount = students.filter(
              (s) => cls.id != null && s.schoolData?.classId != null && Number(s.schoolData.classId) === Number(cls.id)
            ).length;
            const subjectStats = getSubjectStudentStats(cls);

            return (
              <div 
                key={cls.id} 
                onClick={() => cls.id && setSelectedClassId(cls.id)}
                className={`glass-card flex flex-col justify-between transition-all duration-200 cursor-pointer ${
                  isSelected 
                    ? 'ring-2 ring-primary bg-primary/[0.01] border-primary/50 shadow-md shadow-primary/5' 
                    : 'hover:border-gray-300 dark:hover:border-cyan-900/30'
                }`}
              >
                <div>
                  <div className="flex justify-between items-start gap-2 mb-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="font-bold text-xl text-gray-900 dark:text-white tracking-tight">{cls.name}</h3>
                      {isSelected && (
                        <span className="bg-primary/15 text-primary text-[10px] px-1.5 py-0.5 rounded font-bold uppercase tracking-wider">
                          Active
                        </span>
                      )}
                      {cls.status === 'Archived' && (
                        <span className="bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 text-[10px] px-1.5 py-0.5 rounded font-bold uppercase">
                          Archived
                        </span>
                      )}
                      {cls.syncStatus === 'Pending' && (
                        <span className="bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 text-[10px] px-1.5 py-0.5 rounded font-bold">
                          Pending
                        </span>
                      )}
                      {cls.syncStatus === 'Conflict' && (
                        <span className="bg-rose-100 text-rose-800 dark:bg-rose-950/40 dark:text-rose-300 text-[10px] px-1.5 py-0.5 rounded font-bold">
                          Conflict
                        </span>
                      )}
                    </div>
                    <span className="text-xs font-mono bg-gray-50 dark:bg-slate-800 border border-gray-150 px-2.5 py-0.5 rounded text-gray-500 shrink-0">
                      #{cls.id} · v{cls.version || 1}
                    </span>
                  </div>

                  {/* Dynamic Class Enrolment & School Overall Metrics */}
                  <div className="grid grid-cols-2 gap-2 mb-4">
                    <div className="p-2 bg-primary/5 dark:bg-primary/10 rounded-lg border border-primary/10 text-center">
                      <span className="block text-base font-extrabold text-primary dark:text-cyan-400 leading-tight border-b dark:border-cyan-950/20 pb-0.5 mb-0.5">
                        {clsStudentsCount}
                      </span>
                      <span className="text-[9px] text-gray-500 dark:text-cyan-200/50 uppercase font-bold block mt-0.5">
                        Students Enrolled
                      </span>
                    </div>
                    <div className="p-2 bg-gray-50 dark:bg-slate-800/50 rounded-lg border border-gray-150/70 dark:border-cyan-900/10 text-center">
                      <span className="block text-base font-extrabold text-gray-700 dark:text-gray-200 leading-tight border-b dark:border-cyan-950/20 pb-0.5 mb-0.5">
                        {students.length}
                      </span>
                      <span className="text-[9px] text-gray-500 dark:text-cyan-200/50 uppercase font-bold block mt-0.5">
                        Overall School Total
                      </span>
                    </div>
                  </div>
                  
                  <div className="space-y-3 text-sm">
                    <div
                      className="bg-gray-55/60 dark:bg-slate-900/20 p-2.5 rounded-lg border border-gray-150/50 dark:border-cyan-900/10 space-y-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="block text-[10px] font-semibold text-gray-400 uppercase tracking-wider">
                        Assigned Class Teacher
                      </span>
                      {!isTeacher ? (
                        <select
                          value={cls.assignedTeacherName || ''}
                          onChange={(e) => void handleQuickAssignTeacher(cls, e.target.value)}
                          className="w-full rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-xs font-bold text-gray-900 dark:text-white cursor-pointer"
                        >
                          <option value="">-- Unassigned (Select Teacher) --</option>
                          {availableTeachers.map((t) => (
                            <option key={t.key} value={t.fullName}>
                              {t.fullName} {t.source === 'staff' ? '(Staff)' : '(Account)'}
                            </option>
                          ))}
                          {cls.assignedTeacherName &&
                            !availableTeachers.some(
                              (t) => t.fullName.toLowerCase() === cls.assignedTeacherName!.toLowerCase()
                            ) && (
                              <option value={cls.assignedTeacherName}>
                                {cls.assignedTeacherName}
                              </option>
                            )}
                        </select>
                      ) : (
                        <span className="font-bold text-gray-900 dark:text-gray-100 flex items-center gap-1.5 text-xs">
                          <User className="w-3.5 h-3.5 text-primary" /> {cls.assignedTeacherName || 'Not Assigned'}
                        </span>
                      )}
                    </div>

                    {/* Subject/Course Enrolment Stats (Dynamically Auto-detected from Students) */}
                    <div>
                      <span className="block text-xs font-bold text-gray-400 dark:text-cyan-200/50 uppercase tracking-wider mb-2">
                        Subject Enrolment Statistics
                      </span>
                      {Object.keys(subjectStats).length === 0 ? (
                        <span className="text-gray-400 dark:text-cyan-200/30 italic block py-2 bg-gray-50/50 dark:bg-slate-900/5 px-3 rounded text-xs text-center border">
                          No students assigned to subjects yet
                        </span>
                      ) : (
                        <ul className="space-y-1.5 max-h-[150px] overflow-y-auto pr-0.5">
                          {Object.entries(subjectStats).map(([sub, count]) => {
                            let instructorName = '';
                            if (settings.systemMode === 'Secondary') {
                              instructorName = cls.subjectTeachers?.find(st => st.subject === sub)?.teacherName || '';
                            } else if (settings.systemMode === 'Tertiary') {
                              instructorName = cls.courses?.find(c => c.code === sub)?.lecturer || '';
                            }

                            return (
                              <li key={sub} className="flex justify-between items-center bg-gray-52 dark:bg-slate-900/10 px-2.5 py-1.5 rounded-lg border border-gray-150/60 dark:border-cyan-900/10 hover:border-primary/20 transition-all">
                                <div className="flex flex-col min-w-0 pr-2">
                                  <span className="text-gray-700 dark:text-gray-300 font-bold truncate text-xs">{sub}</span>
                                  {instructorName && (
                                    <span className="text-[9px] text-gray-450 dark:text-cyan-200/30 truncate mt-0.5 font-medium">
                                      {instructorName}
                                    </span>
                                  )}
                                </div>
                                <span className="font-extrabold text-[10px] text-primary dark:text-cyan-400 bg-primary/5 dark:bg-primary/10 px-2.5 py-0.5 rounded-full border border-primary/10 shrink-0">
                                  {count} {count === 1 ? 'student' : 'students'}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  </div>
                </div>
                
                <div className="mt-6 pt-4 border-t border-gray-150 dark:border-cyan-900/15 flex justify-end gap-3 items-center" onClick={e => e.stopPropagation()}>
                  {canWriteClass(cls) ? (
                    <>
                      {cls.status !== 'Archived' ? (
                        <>
                          <Tooltip content="Edit Class, Teacher & Timetable">
                            <button
                              onClick={() => setEditingClass(cls)}
                              className="p-1 px-3 rounded text-gray-505 dark:text-cyan-200 hover:text-cyan-500 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors flex items-center gap-1 text-xs font-semibold cursor-pointer"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                              Edit Details
                            </button>
                          </Tooltip>
                          <Tooltip content="Archive Class (records are preserved)">
                            <button
                              onClick={() => handleArchiveClass(cls)}
                              className="p-1 px-3 rounded text-gray-400 hover:text-amber-600 hover:bg-amber-500/5 transition-colors flex items-center gap-1 text-xs font-semibold cursor-pointer"
                            >
                              <Archive className="w-3.5 h-3.5" />
                              Archive
                            </button>
                          </Tooltip>
                        </>
                      ) : (
                        <Tooltip content="Restore archived class">
                          <button
                            onClick={() => void handleRestoreClass(cls)}
                            className="p-1 px-3 rounded text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/10 transition-colors flex items-center gap-1 text-xs font-semibold cursor-pointer"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            Restore
                          </button>
                        </Tooltip>
                      )}
                    </>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[11px] font-bold text-gray-400 px-2 py-0.5 rounded bg-gray-100 dark:bg-slate-800">
                      <Lock className="w-3 h-3" /> Read-Only
                    </span>
                  )}
                </div>
              </div>
            );
          })
        )}
        </div>

      {activeClassId && selectedClassObj && (
        <div className="glass-card mt-8 p-6 space-y-6 border border-primary/10" id="class-performance-widget">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 border-b border-gray-150 dark:border-cyan-900/10 pb-4">
            <div>
              <h3 className="text-xl font-bold text-gray-950 dark:text-white flex items-center gap-2">
                <BarChart2 className="w-6 h-6 text-primary" />
                Class Performance Insights: <span className="text-primary">{selectedClassObj.name}</span>
              </h3>
              <p className="text-xs text-gray-400 mt-1 uppercase tracking-wider font-semibold">
                Average Student Marks &amp; Academic Scores for {settings.systemMode} Level
              </p>
            </div>
            
            {classStudents.length === 0 && (
              <button
                disabled={isSeeding}
                onClick={handleSeedDemoData}
                className="bg-primary/10 hover:bg-primary/20 text-primary dark:text-cyan-400 px-4 py-1.5 rounded-lg text-xs font-bold border border-primary/20 flex items-center gap-1.5 tracking-wide transition-all cursor-pointer"
              >
                <UserPlus className="w-3.5 h-3.5" />
                {isSeeding ? 'Loading...' : 'Add Sample Students & Marks'}
              </button>
            )}
          </div>

          {classStudents.length === 0 ? (
            <div className="py-12 text-center text-gray-500 bg-gray-50/50 dark:bg-slate-950/25 border border-dashed rounded-xl border-gray-300 dark:border-cyan-900/30">
              <Award className="w-10 h-10 mx-auto text-gray-400 mb-2 opacity-60" />
              <p className="text-sm font-semibold text-gray-700 dark:text-cyan-200">No student marks directory exists for this class yet.</p>
              <p className="text-xs text-gray-400 mt-1 max-w-md mx-auto">
                Add real students and assign subjects to them inside the <span className="font-bold underline text-primary">Students Directory</span> or use the quick seed button to explore right away.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Left Column: Recharts average marks bar chart */}
              <div className="lg:col-span-7 bg-white dark:bg-slate-950/30 border border-gray-100 dark:border-cyan-950/20 p-4 rounded-xl flex flex-col justify-between min-h-[350px]">
                <div>
                  <h4 className="text-sm font-bold text-gray-900 dark:text-white mb-4 flex items-center gap-1.5">
                    Subject Average Marks (%)
                  </h4>
                </div>
                <div className="w-full h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={getSubjectsForClass(selectedClassObj, settings.systemMode).map(subj => {
                        const matching = classStudents.filter(s => s.schoolData?.marks?.[subj] !== undefined);
                        const sum = matching.reduce((acc, s) => acc + (s.schoolData.marks?.[subj] || 0), 0);
                        const avg = matching.length > 0 ? Math.round(sum / matching.length) : 0;
                        return {
                          subject: subj,
                          Average: avg,
                          Count: matching.length
                        };
                      })}
                      margin={{ top: 10, right: 10, left: -20, bottom: 0 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E2E8F0" />
                      <XAxis 
                        dataKey="subject" 
                        stroke="#94A3B8" 
                        fontSize={10} 
                        tickLine={false} 
                        axisLine={false}
                        tickFormatter={(v) => v.length > 10 ? `${v.substring(0, 8)}..` : v}
                      />
                      <YAxis 
                        stroke="#94A3B8" 
                        fontSize={10} 
                        domain={[0, 100]} 
                        tickLine={false} 
                        axisLine={false} 
                      />
                      <RechartsTooltip 
                        contentStyle={{ 
                          backgroundColor: '#0F172A', 
                          border: 'none', 
                          borderRadius: '8px', 
                          color: '#FFF',
                          fontSize: '12px'
                        }} 
                      />
                      <Bar 
                        dataKey="Average" 
                        fill={settings.themeColor || "#0056b3"} 
                        radius={[4, 4, 0, 0]}
                        maxBarSize={45}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
                <div className="text-[10px] text-gray-400 dark:text-cyan-200/30 italic text-center">
                  This chart displays real average score calculations computed dynamically from active student database.
                </div>
              </div>

              {/* Right Column: Manage Student Marks */}
              <div className="lg:col-span-5 bg-white dark:bg-slate-950/30 border border-gray-100 dark:border-cyan-950/20 p-4 rounded-xl flex flex-col h-[350px]">
                <div className="flex justify-between items-center mb-4">
                  <h4 className="text-sm font-bold text-gray-900 dark:text-white">
                    Students Registry ({classStudents.length})
                  </h4>
                  <span className="text-[10px] text-gray-400 uppercase tracking-widest font-semibold font-mono">
                    Marks Registry
                  </span>
                </div>
                
                <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                  {classStudents.map(student => {
                    const subjects = getSubjectsForClass(selectedClassObj, settings.systemMode);
                    const scores = subjects.map(s => student.schoolData?.marks?.[s]).filter(v => v !== undefined) as number[];
                    const avgScore = scores.length > 0 ? Math.round(scores.reduce((a,b)=>a+b, 0) / scores.length) : null;
                    
                    return (
                      <div 
                        key={student.id} 
                        className="p-3 bg-gray-50/50 dark:bg-slate-900/10 border dark:border-cyan-950/10 rounded-lg flex items-center justify-between gap-3 text-xs"
                      >
                        <div>
                          <span className="font-bold text-gray-900 dark:text-gray-100 block truncate max-w-[150px]">{student.fullName}</span>
                          <span className="text-[10px] text-gray-400 mt-0.5 block">
                            {scores.length} / {subjects.length} subjects graded
                          </span>
                        </div>
                        
                        <div className="flex items-center gap-3">
                          <div className="text-right">
                            <span className="text-[10px] text-gray-400 block font-semibold">Average</span>
                            <span className={`font-mono font-bold text-sm ${
                              avgScore === null ? 'text-gray-450' : avgScore >= 75 ? 'text-emerald-500' : avgScore >= 50 ? 'text-amber-500' : 'text-rose-500'
                            }`}>
                              {avgScore !== null ? `${avgScore}%` : 'N/A'}
                            </span>
                          </div>
                          
                          {canWriteClass(selectedClassObj) ? (
                            <Tooltip content="Edit student grades">
                              <button
                                onClick={() => setEditingStudentMarks(student)}
                                className="p-1.5 hover:bg-primary/10 hover:text-primary dark:hover:bg-cyan-500/10 dark:hover:text-cyan-400 text-gray-500 rounded transition-all cursor-pointer"
                              >
                                <Edit2 className="w-3.5 h-3.5" />
                              </button>
                            </Tooltip>
                          ) : (
                            <span className="p-1.5 text-gray-400" title="Read-only class">
                              <Lock className="w-3.5 h-3.5" />
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Arranged Subject Periods & Teachers */}
          {(settings.systemMode === 'Secondary' || settings.systemMode === 'Combined') && (
            <div className="pt-4 border-t border-gray-200 dark:border-slate-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
                  <BookOpen className="w-4 h-4 text-primary" />
                  Subject Periods &amp; Assigned Teachers ({selectedClassObj.name})
                </h4>
                {!isTeacher && (selectedClassObj.subjectTeachers || []).length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleSyncSubjectsToClassStudents(selectedClassObj)}
                    className="px-3 py-1.5 rounded-lg bg-primary/10 hover:bg-primary/20 text-primary dark:text-cyan-300 text-xs font-bold cursor-pointer"
                  >
                    Sync Class Subjects to All {classStudents.length} Students
                  </button>
                )}
              </div>
              {(selectedClassObj.subjectTeachers || []).length === 0 ? (
                <p className="text-xs text-gray-400 italic">
                  No subject teachers assigned yet. Click Edit Details to add Mathematics, Geography, Shona, Ndebele, English Literature, Biology, Business Studies, etc.
                </p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {(selectedClassObj.subjectTeachers || []).map((st) => {
                    const stats = getSubjectStudentStats(selectedClassObj);
                    const enrolledCount = stats[st.subject] || 0;
                    return (
                      <div key={st.subject} className="p-3 rounded-xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 space-y-2 text-xs">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="font-bold text-gray-900 dark:text-white">
                              {st.periodLabel || `${selectedClassObj.name} • ${st.subject} Period`}
                            </div>
                            <span className="text-[10px] font-extrabold text-primary dark:text-cyan-400">
                              {enrolledCount} {enrolledCount === 1 ? 'student' : 'students'} studying
                            </span>
                          </div>
                        </div>
                        {!isTeacher ? (
                          <select
                            value={st.teacherName || ''}
                            onChange={(e) => void handleQuickAssignSubjectTeacher(selectedClassObj, st.subject, e.target.value)}
                            className="w-full rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 text-xs font-bold text-gray-900 dark:text-white cursor-pointer"
                          >
                            <option value="">-- Assign Teacher --</option>
                            {availableTeachers.map((t) => (
                              <option key={t.key} value={t.fullName}>
                                {t.fullName}
                              </option>
                            ))}
                            {st.teacherName && !availableTeachers.some((t) => t.fullName.toLowerCase() === st.teacherName.toLowerCase()) && (
                              <option value={st.teacherName}>{st.teacherName}</option>
                            )}
                          </select>
                        ) : (
                          <div className="text-[11px] font-semibold text-gray-600 dark:text-slate-300">
                            Teacher: {st.teacherName || 'Unassigned'}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Class Timetable / Roster Display */}
          <div className="pt-4 border-t border-gray-200 dark:border-slate-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
                <Calendar className="w-4 h-4 text-primary" />
                Class Timetable &amp; Subject Roster
              </h4>
              {canWriteClass(selectedClassObj) && (
                <button
                  type="button"
                  onClick={() => setEditingClass(selectedClassObj)}
                  className="text-xs font-bold text-primary hover:underline cursor-pointer"
                >
                  + Edit Timetable / Roster
                </button>
              )}
            </div>
            {selectedClassObj.lmsUrl && sanitizeHttpUrl(selectedClassObj.lmsUrl) && (
              <div className="mb-3">
                <a
                  href={sanitizeHttpUrl(selectedClassObj.lmsUrl)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="glow-interactive inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 text-xs font-bold text-primary dark:text-blue-300"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> Open Class LMS / Online Classroom
                </a>
              </div>
            )}
            {selectedClassObj.timetable && selectedClassObj.timetable.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {selectedClassObj.timetable.map((slot, i) => {
                  const safeOnline = sanitizeHttpUrl(slot.onlineUrl);
                  return (
                    <div key={i} className="p-3 rounded-xl bg-gray-50 dark:bg-slate-800/50 border border-gray-200 dark:border-slate-700 text-xs">
                      <div className="flex items-center justify-between font-bold text-primary dark:text-cyan-400">
                        <span>{slot.day}</span>
                        <span className="inline-flex items-center gap-1 font-mono text-[11px] text-gray-600 dark:text-slate-300">
                          <Clock className="w-3 h-3" /> {slot.time}
                        </span>
                      </div>
                      <div className="font-bold text-gray-900 dark:text-white mt-1">{slot.subject}</div>
                      {slot.teacherName && <div className="text-[11px] text-gray-500 mt-0.5">{slot.teacherName}</div>}
                      <div className="flex items-center gap-2 flex-wrap mt-1">
                        {slot.room && (
                          <span className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                            <MapPin className="w-3 h-3" /> {slot.room}
                          </span>
                        )}
                        {safeOnline && (
                          <a
                            href={safeOnline}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-0.5 text-[11px] font-bold text-primary dark:text-blue-300 hover:underline"
                          >
                            <ExternalLink className="w-3 h-3" /> Join Online
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-gray-400 italic">No timetable slots added for this class yet.</p>
            )}
          </div>
        </div>
      )}

      {isAdding && (
        <ClassModal
          onClose={() => setIsAdding(false)}
          onSaved={(msg) => {
            showToast(msg);
            setIsAdding(false);
          }}
          systemMode={settings.systemMode}
          availableTeachers={availableTeachers}
        />
      )}

      {editingClass && (
        <ClassModal
          classToEdit={editingClass}
          onClose={() => setEditingClass(null)}
          onSaved={(msg) => {
            showToast(msg);
            setEditingClass(null);
          }}
          systemMode={settings.systemMode}
          availableTeachers={availableTeachers}
        />
      )}

      {editingStudentMarks && (
        <StudentMarksModal
          student={editingStudentMarks}
          subjects={getSubjectsForClass(selectedClassObj!, settings.systemMode)}
          onClose={() => setEditingStudentMarks(null)}
        />
      )}

      {pendingArchiveClass && (
        <div className="fixed inset-0 bg-black/50 z-[110] flex items-center justify-center p-4" onClick={() => setPendingArchiveClass(null)}>
          <div className="bg-white dark:bg-slate-900 border dark:border-cyan-900/40 rounded-xl shadow-xl w-full max-w-md p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <h4 className="font-bold text-gray-950 dark:text-white">
              Archive {settings.systemMode === 'Tertiary' ? 'Program' : 'Class'} "{pendingArchiveClass.name}"?
            </h4>
            <p className="text-sm text-gray-600 dark:text-slate-300">
              This hides the class from active lists without deleting historical data. You can restore it later from Show Archived.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={isArchiving}
                onClick={() => setPendingArchiveClass(null)}
                className="px-4 py-2 border border-gray-300 dark:border-slate-700 rounded-lg text-sm font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isArchiving}
                onClick={() => void confirmArchiveClass()}
                className="px-4 py-2 bg-amber-600 text-white rounded-lg text-sm font-bold cursor-pointer hover:bg-amber-700 disabled:opacity-60"
              >
                {isArchiving ? 'Archiving...' : 'Archive Class'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface ClassModalProps {
  classToEdit?: Class | null;
  onClose: () => void;
  onSaved: (message: string) => void;
  systemMode: 'Primary' | 'Secondary' | 'Tertiary' | 'Combined';
  availableTeachers: AvailableTeacher[];
}

const SECONDARY_SUBJECT_OPTIONS = [
  'Mathematics',
  'English Language',
  'English Literature',
  'Geography',
  'Shona',
  'Ndebele',
  'Biology',
  'Business Studies',
  'Combined Science',
  'Physics',
  'Chemistry',
  'Commerce',
  'Accounting',
  'Economics',
  'History',
  'Heritage Studies',
  'Agriculture',
  'Computer Science',
  'Food and Nutrition',
  'Religious Studies',
  'Sociology',
  'Visual Arts',
  'English',
  'Literature',
];

const STANDARD_SECONDARY_PRESET = [
  'Mathematics',
  'English Language',
  'English Literature',
  'Shona',
  'Ndebele',
  'Geography',
  'Biology',
  'Business Studies',
  'Combined Science',
  'History',
];

function ClassModal({ classToEdit, onClose, onSaved, systemMode, availableTeachers }: ClassModalProps) {
  const [name, setName] = useState(classToEdit?.name || '');
  const [formError, setFormError] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [conflictInfo, setConflictInfo] = useState<{
    message: string;
    serverVersion?: number;
    updatedAt?: string;
    current?: Class;
  } | null>(null);
  
  // Class Teacher State
  const [teacher, setTeacher] = useState(classToEdit?.assignedTeacherName || '');

  // Secondary Subject-Teachers State
  const [subjectTeachers, setSubjectTeachers] = useState<NonNullable<Class['subjectTeachers']>>(classToEdit?.subjectTeachers || []);
  const [newSubject, setNewSubject] = useState(SECONDARY_SUBJECT_OPTIONS[0]);
  const [newSubjTeacher, setNewSubjTeacher] = useState('');

  // Tertiary Courses State
  const [courses, setCourses] = useState<{ code: string; title: string; lecturer: string; credits: number }[]>(classToEdit?.courses || []);
  const [newCourseCode, setNewCourseCode] = useState('');
  const [newCourseTitle, setNewCourseTitle] = useState('');
  const [newCourseLecturer, setNewCourseLecturer] = useState('');
  const [newCourseCredits, setNewCourseCredits] = useState(3);

  // Class Fee Amount, LMS Link & Timetable Slots State
  const [feeAmount, setFeeAmount] = useState(classToEdit?.feeAmount ? String(classToEdit.feeAmount) : '');
  const [lmsUrl, setLmsUrl] = useState(classToEdit?.lmsUrl || '');
  const [timetable, setTimetable] = useState<TimetableSlot[]>(classToEdit?.timetable || []);
  const [ttDay, setTtDay] = useState('Monday');
  const [ttTime, setTtTime] = useState('08:00 - 09:00');
  const [ttSubject, setTtSubject] = useState('');
  const [ttTeacher, setTtTeacher] = useState('');
  const [ttRoom, setTtRoom] = useState('');
  const [ttOnlineUrl, setTtOnlineUrl] = useState('');
  const [ttClashError, setTtClashError] = useState('');

  const addTimetableSlot = async () => {
    setTtClashError('');
    if (!ttSubject.trim() || !ttTime.trim()) return;
    if (ttOnlineUrl.trim() && !sanitizeHttpUrl(ttOnlineUrl)) {
      setTtClashError('Online class link must start with https:// or http://.');
      return;
    }

    const candidate: TimetableSlot = {
      day: ttDay,
      time: ttTime.trim(),
      subject: ttSubject.trim(),
      teacherName: ttTeacher.trim() || teacher || undefined,
      room: ttRoom.trim() || undefined,
      onlineUrl: ttOnlineUrl.trim() ? sanitizeHttpUrl(ttOnlineUrl) : undefined,
    };

    const session = getCurrentSession();
    const schoolId = (classToEdit?.schoolId || session?.schoolId || 'comfort-academy').toLowerCase();
    const allClasses = (await db.classes.toArray()).filter(
      (c) => !c.schoolId || c.schoolId.toLowerCase() === schoolId
    );

    const clash = detectTimetableClash({
      candidate,
      draftSlots: timetable,
      allClasses,
      editingClassId: classToEdit?.id,
      editingClassName: name.trim() || classToEdit?.name,
    });
    if (clash) {
      setTtClashError(clash.message);
      return;
    }

    setTimetable([...timetable, candidate]);
    setTtSubject('');
    setTtTeacher('');
    setTtRoom('');
    setTtOnlineUrl('');
  };

  const removeTimetableSlot = (idx: number) => {
    setTimetable(timetable.filter((_, i) => i !== idx));
  };

  const addSubjectTeacher = () => {
    setFormError('');
    if (!newSubjTeacher.trim()) {
      setFormError('Please select or enter a teacher name for the subject.');
      return;
    }
    if (subjectTeachers.some(st => st.subject === newSubject)) {
      setFormError(`Subject "${newSubject}" is already assigned in this class. Remove the previous entry first.`);
      return;
    }
    const matched = availableTeachers.find(
      (t) => t.fullName.trim().toLowerCase() === newSubjTeacher.trim().toLowerCase()
    );
    setSubjectTeachers([
      ...subjectTeachers,
      {
        subject: newSubject,
        teacherName: newSubjTeacher.trim(),
        teacherId: matched?.userId,
        teacherUsername: matched?.username,
        periodLabel: `${name.trim() || 'Class'} • ${newSubject} Period`,
      },
    ]);
    setNewSubjTeacher('');
  };

  const addStandardSecondarySubjects = () => {
    const existing = new Set(subjectTeachers.map((st) => st.subject.toLowerCase()));
    const additions = STANDARD_SECONDARY_PRESET.filter((s) => !existing.has(s.toLowerCase())).map((subj) => ({
      subject: subj,
      teacherName: '',
      periodLabel: `${name.trim() || 'Class'} • ${subj} Period`,
    }));
    if (additions.length > 0) {
      setSubjectTeachers([...subjectTeachers, ...additions]);
    }
  };

  const removeSubjectTeacher = (idx: number) => {
    setSubjectTeachers(subjectTeachers.filter((_, i) => i !== idx));
  };

  const addCourse = () => {
    setFormError('');
    if (!newCourseCode.trim() || !newCourseTitle.trim() || !newCourseLecturer.trim()) {
      setFormError('Please fill out all course details (Code, Title, Lecturer).');
      return;
    }
    setCourses([...courses, {
      code: newCourseCode.toUpperCase().trim(),
      title: newCourseTitle.trim(),
      lecturer: newCourseLecturer.trim(),
      credits: newCourseCredits
    }]);
    setNewCourseCode('');
    setNewCourseTitle('');
    setNewCourseLecturer('');
    setNewCourseCredits(3);
  };

  const removeCourse = (idx: number) => {
    setCourses(courses.filter((_, i) => i !== idx));
  };

  const applyServerClassToForm = (latest: Class) => {
    setName(latest.name || '');
    setTeacher(latest.assignedTeacherName || '');
    setSubjectTeachers(latest.subjectTeachers || []);
    setCourses(latest.courses || []);
    setFeeAmount(latest.feeAmount ? String(latest.feeAmount) : '');
    setLmsUrl(latest.lmsUrl || '');
    setTimetable(latest.timetable || []);
    setConflictInfo(null);
    setFormError('');
  };

  const executeSave = async (forceOverwrite = false) => {
    if (!name.trim()) {
      setFormError('Please enter a class name.');
      return;
    }

    setIsSaving(true);
    setFormError('');
    setConflictInfo(null);

    try {
      const session = getCurrentSession();
      const schoolId = classToEdit?.schoolId || session?.schoolId || 'comfort-academy';
      const prevTeacherNames = collectClassTeacherNames(classToEdit);

      const parsedFee = parseFloat(feeAmount);
      const patch = {
        name: name.trim(),
        schoolId,
        assignedTeacherName: teacher.trim() || undefined,
        subjectTeachers: systemMode === 'Secondary' || systemMode === 'Combined' ? subjectTeachers : (classToEdit?.subjectTeachers || []),
        courses: systemMode === 'Tertiary' ? courses : (classToEdit?.courses || []),
        feeAmount: !Number.isNaN(parsedFee) && parsedFee > 0 ? parsedFee : undefined,
        lmsUrl: lmsUrl.trim() ? sanitizeHttpUrl(lmsUrl) : undefined,
        timetable,
      };

      const targetForUpdate = conflictInfo?.current || classToEdit;
      const result = targetForUpdate && (targetForUpdate.syncId || targetForUpdate.id)
        ? await updateClassOnlineFirst(targetForUpdate, patch, { force: forceOverwrite })
        : await createClassOnlineFirst(patch);

      if (result.status === 'error') {
        setFormError(result.error);
        return;
      }
      if (result.status === 'conflict') {
        setConflictInfo({
          message: result.error,
          serverVersion: result.serverVersion,
          updatedAt: result.updatedAt,
          current: result.current,
        });
        return;
      }

      if (result.data.id !== undefined) {
        await syncTeacherClassAssignments({
          classId: result.data.id,
          className: result.data.name,
          schoolId,
          newTeacherNames: collectClassTeacherNames(result.data),
          previousTeacherNames: prevTeacherNames,
          actorId: session?.userId || 'system',
          actorName: session?.fullName || 'Admin',
        });
      }

      onSaved(result.message);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unexpected error while saving class.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    await executeSave(false);
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-xl shadow-xl w-full max-w-lg overflow-hidden border dark:border-cyan-900/30 flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-cyan-900/30">
          <h3 className="font-bold text-lg text-gray-900">
            {classToEdit ? 'Edit Details for' : 'Create New'} {systemMode === 'Tertiary' ? 'Program' : 'Class'}
          </h3>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-cyan-400">
            <X className="w-5 h-5"/>
          </button>
        </div>
        
        <form onSubmit={handleSave} className="p-6 space-y-5 overflow-y-auto flex-1">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-slate-200 mb-1">
                {systemMode === 'Tertiary' ? 'Program Title' : 'Class / Grade Name'}
              </label>
              <input required type="text" value={name} onChange={e=>setName(e.target.value)} className="input-field" placeholder={systemMode === 'Tertiary' ? 'e.g. Diploma in Arts' : 'e.g. Form 3 West'} />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-slate-200 mb-1">Class Fee Override (optional)</label>
              <input type="number" step="0.01" min={0} value={feeAmount} onChange={e=>setFeeAmount(e.target.value)} className="input-field" placeholder="Uses school default if blank" />
            </div>
          </div>

          {conflictInfo && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-700 space-y-2">
              <p className="text-xs font-bold text-amber-900 dark:text-amber-200">{conflictInfo.message}</p>
              <div className="flex flex-wrap gap-2">
                {conflictInfo.current && (
                  <button
                    type="button"
                    onClick={() => applyServerClassToForm(conflictInfo.current!)}
                    className="px-3 py-1 rounded bg-white dark:bg-slate-800 border border-amber-300 dark:border-amber-600 text-xs font-bold text-amber-900 dark:text-amber-200 cursor-pointer"
                  >
                    Reload Latest (v{conflictInfo.serverVersion})
                  </button>
                )}
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => void executeSave(true)}
                  className="px-3 py-1 rounded bg-amber-600 text-white text-xs font-bold hover:bg-amber-700 cursor-pointer"
                >
                  Save My Changes Anyway
                </button>
              </div>
            </div>
          )}

          {formError && (
            <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-300">
              {formError}
            </div>
          )}

          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-slate-200 mb-1">
              Assign Class Teacher {systemMode === 'Tertiary' ? '/ Program Coordinator' : ''}
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <select
                value={teacher}
                onChange={e => setTeacher(e.target.value)}
                className="input-field flex-1"
              >
                <option value="">Select an Available Teacher</option>
                {availableTeachers.map(t => (
                  <option key={t.key} value={t.fullName}>
                    {t.fullName} ({t.title})
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={teacher}
                onChange={e => setTeacher(e.target.value)}
                placeholder="Or type name manually"
                className="input-field flex-1"
              />
            </div>
            <p className="text-[11px] text-gray-400 mt-1">
              Selecting a Teacher Account automatically grants them access to manage assignments, grading, attendance, and class stats.
            </p>
          </div>

          {(systemMode === 'Secondary' || systemMode === 'Combined') && (
            <div className="space-y-4 border-t pt-4 border-gray-100">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <span className="block text-sm font-semibold text-gray-800">Subject - Teacher Assignments</span>
                  <button
                    type="button"
                    onClick={addStandardSecondarySubjects}
                    className="text-[11px] font-bold text-primary hover:underline cursor-pointer"
                  >
                    + Add Standard Secondary Subjects
                  </button>
                </div>
                
                {subjectTeachers.length === 0 ? (
                  <p className="text-xs text-gray-400 italic bg-gray-50 p-2 rounded">No subject-teacher assignments added yet.</p>
                ) : (
                  <div className="space-y-1.5 max-h-48 overflow-y-auto mb-3">
                    {subjectTeachers.map((st, i) => (
                      <div key={i} className="flex justify-between items-center gap-2 bg-gray-50 border p-2 rounded-lg text-xs">
                        <div className="min-w-0 flex-1">
                          <span className="font-bold text-gray-900">{st.subject}</span>
                          <span className="block text-[10px] text-gray-400">{st.periodLabel || `${name.trim() || 'Class'} • ${st.subject} Period`}</span>
                        </div>
                        <select
                          value={st.teacherName}
                          onChange={(e) => {
                            const val = e.target.value;
                            const matched = availableTeachers.find(
                              (t) => t.fullName.trim().toLowerCase() === val.trim().toLowerCase()
                            );
                            setSubjectTeachers(
                              subjectTeachers.map((item, idx) =>
                                idx === i
                                  ? {
                                      ...item,
                                      teacherName: val,
                                      teacherId: matched?.userId,
                                      teacherUsername: matched?.username,
                                    }
                                  : item
                              )
                            );
                          }}
                          className="rounded border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold max-w-[165px]"
                        >
                          <option value="">Assign Teacher...</option>
                          {availableTeachers.map((t) => (
                            <option key={t.key} value={t.fullName}>{t.fullName}</option>
                          ))}
                          {st.teacherName && !availableTeachers.some((t) => t.fullName.toLowerCase() === st.teacherName.toLowerCase()) && (
                            <option value={st.teacherName}>{st.teacherName}</option>
                          )}
                        </select>
                        <button type="button" onClick={() => removeSubjectTeacher(i)} className="text-red-500 hover:text-red-700 hover:bg-red-50 p-1 rounded-md">
                          <Trash2 className="w-3.5 h-3.5"/>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="bg-gray-50/50 p-3 rounded-lg border border-gray-150 space-y-3">
                <span className="block text-xs font-bold text-gray-600">Assign Subject To Teacher</span>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[10px] font-bold text-gray-400 uppercase">Select Subject</label>
                    <select value={newSubject} onChange={e => setNewSubject(e.target.value)} className="input-field py-1 text-xs">
                      {SECONDARY_SUBJECT_OPTIONS.map(opt => (
                        <option key={opt} value={opt}>{opt}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold text-gray-400 uppercase">Assign Teacher</label>
                    <select value={newSubjTeacher} onChange={e=>setNewSubjTeacher(e.target.value)} className="input-field py-1 text-xs">
                      <option value="">Select Available Teacher</option>
                      {availableTeachers.map(t => (
                        <option key={t.key} value={t.fullName}>{t.fullName}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="flex gap-2">
                  <input 
                    type="text" 
                    placeholder="Or type teacher name manually" 
                    value={newSubjTeacher} 
                    onChange={e => setNewSubjTeacher(e.target.value)} 
                    className="input-field py-1 text-xs flex-1" 
                  />
                  <button type="button" onClick={addSubjectTeacher} className="px-3 bg-primary text-white font-medium rounded text-xs hover:bg-primary/95">
                    Assign
                  </button>
                </div>
              </div>
            </div>
          )}

          {systemMode === 'Tertiary' && (
            <div className="space-y-4 border-t pt-4 border-gray-100">
              <div>
                <span className="block text-sm font-semibold text-gray-800 mb-2">Program Degree Courses</span>
                
                {courses.length === 0 ? (
                  <p className="text-xs text-gray-400 italic bg-gray-50 p-2 rounded">No courses added to this program yet.</p>
                ) : (
                  <div className="space-y-1.5 max-h-40 overflow-y-auto mb-3">
                    {courses.map((c, i) => (
                      <div key={i} className="flex justify-between items-center bg-gray-50 border p-2 rounded-lg text-xs">
                        <div>
                          <span className="font-bold text-gray-900">[{c.code}] {c.title}</span>
                          <div className="text-gray-400 text-[10px]">Lecturer: <span className="text-gray-600 font-semibold">{c.lecturer}</span> &bull; {c.credits} Credits</div>
                        </div>
                        <button type="button" onClick={() => removeCourse(i)} className="text-red-500 hover:text-red-700 hover:bg-red-50 p-1 rounded-md">
                          <Trash2 className="w-3.5 h-3.5"/>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="bg-gray-50/50 p-3 rounded-lg border border-gray-150 space-y-3">
                <span className="block text-xs font-bold text-gray-600">Add Course Entry</span>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] text-gray-400 uppercase font-semibold">Course Code</label>
                    <input type="text" placeholder="e.g. ENG101" value={newCourseCode} onChange={e=>setNewCourseCode(e.target.value)} className="input-field py-1 text-xs" />
                  </div>
                  <div>
                    <label className="block text-[10px] text-gray-400 uppercase font-semibold">Credits</label>
                    <input type="number" min={1} max={12} value={newCourseCredits} onChange={e=>setNewCourseCredits(parseInt(e.target.value) || 3)} className="input-field py-1 text-xs" />
                  </div>
                  <div className="col-span-2">
                    <label className="block text-[10px] text-gray-400 uppercase font-semibold">Title</label>
                    <input type="text" placeholder="e.g. Advanced Literature" value={newCourseTitle} onChange={e=>setNewCourseTitle(e.target.value)} className="input-field py-1 text-xs" />
                  </div>
                  <div className="col-span-2">
                    <label className="block text-[10px] text-gray-400 uppercase font-semibold">Lecturer / Instructor</label>
                    <select value={newCourseLecturer} onChange={e=>setNewCourseLecturer(e.target.value)} className="input-field py-1 text-xs mb-1">
                      <option value="">Select Available Lecturer / Teacher</option>
                      {availableTeachers.map(t => (
                        <option key={t.key} value={t.fullName}>{t.fullName}</option>
                      ))}
                    </select>
                    <div className="flex gap-2">
                      <input type="text" placeholder="Or type manually" value={newCourseLecturer} onChange={e=>setNewCourseLecturer(e.target.value)} className="input-field py-1 text-xs flex-1" />
                      <button type="button" onClick={addCourse} className="px-3 bg-primary text-white font-medium rounded text-xs hover:bg-primary/95">
                        Add Course
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Timetable & Roster Builder (Clash-Free) */}
          <div className="space-y-3 border-t pt-4 border-gray-200 dark:border-slate-800">
            <div className="space-y-1.5">
              <label className="block text-sm font-semibold text-gray-800 dark:text-white">
                Optional Class LMS / Online Classroom Link
              </label>
              <input
                type="url"
                value={lmsUrl}
                onChange={(e) => setLmsUrl(e.target.value)}
                placeholder="https://classroom.google.com/... or https://meet.jit.si/..."
                className="input-field py-2 text-sm"
              />
            </div>

            <span className="block text-sm font-semibold text-gray-800 dark:text-white">
              Timetable / Subject Roster (Blocks class, teacher &amp; room clashes)
            </span>
            {timetable.length > 0 && (
              <div className="space-y-1.5 max-h-36 overflow-y-auto">
                {timetable.map((slot, idx) => (
                  <div key={idx} className="flex justify-between items-center bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 px-3 py-1.5 rounded-lg text-xs">
                    <div>
                      <span className="font-bold text-primary dark:text-cyan-400">{slot.day}</span>
                      <span className="mx-1.5 text-gray-400">&bull;</span>
                      <span className="font-mono">{slot.time}</span>
                      <span className="mx-1.5 text-gray-400">&bull;</span>
                      <span className="font-bold text-gray-900 dark:text-white">{slot.subject}</span>
                      {slot.teacherName && <span className="text-gray-500"> ({slot.teacherName})</span>}
                      {slot.room && <span className="text-slate-500"> &bull; Rm {slot.room}</span>}
                    </div>
                    <button type="button" onClick={() => removeTimetableSlot(idx)} className="text-rose-500 p-1 cursor-pointer">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {ttClashError && (
              <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-300 flex items-start gap-1.5">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{ttClashError}</span>
              </div>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 bg-gray-50 dark:bg-slate-950/30 p-3 rounded-lg border border-gray-200 dark:border-slate-800">
              <select value={ttDay} onChange={(e) => setTtDay(e.target.value)} className="input-field py-1.5 text-xs">
                {WEEKDAYS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
              <input type="text" value={ttTime} onChange={(e) => setTtTime(e.target.value)} placeholder="08:00 - 09:00" className="input-field py-1.5 text-xs" />
              <input type="text" value={ttSubject} onChange={(e) => setTtSubject(e.target.value)} placeholder="Subject" className="input-field py-1.5 text-xs" />
              <input type="text" value={ttTeacher} onChange={(e) => setTtTeacher(e.target.value)} placeholder="Teacher" className="input-field py-1.5 text-xs" />
              <input type="text" value={ttRoom} onChange={(e) => setTtRoom(e.target.value)} placeholder="Room (e.g. Lab 1)" className="input-field py-1.5 text-xs" />
              <input type="url" value={ttOnlineUrl} onChange={(e) => setTtOnlineUrl(e.target.value)} placeholder="Online URL (opt.)" className="input-field py-1.5 text-xs" />
              <button
                type="button"
                onClick={() => void addTimetableSlot()}
                className="glow-interactive col-span-2 sm:col-span-6 py-2 bg-primary/10 text-primary dark:text-cyan-400 hover:bg-primary hover:text-white font-bold rounded text-xs transition-colors cursor-pointer"
              >
                + Add Timetable Slot (Clash Checked)
              </button>
            </div>
          </div>

          <div className="pt-4 border-t border-gray-200 flex justify-end gap-3 shrink-0">
            <button onClick={onClose} disabled={isSaving} type="button" className="px-4 py-2 border border-gray-300 dark:border-cyan-900/50 rounded-lg text-gray-700 hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-60">Cancel</button>
            <button type="submit" disabled={isSaving} className="px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary/95 transition-colors cursor-pointer disabled:opacity-60">
              {isSaving ? 'Saving to D1...' : 'Save Details'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function StudentMarksModal({ student, subjects, onClose }: { student: Student; subjects: string[]; onClose: () => void }) {
  const [marksState, setMarksState] = useState<{ [sub: string]: string }>(() => {
    const initial: { [sub: string]: string } = {};
    for (const sub of subjects) {
      initial[sub] = (student.schoolData?.marks?.[sub] ?? '').toString();
    }
    return initial;
  });

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const updatedMarks: { [sub: string]: number } = {};
    for (const sub of subjects) {
      const val = parseFloat(marksState[sub]);
      updatedMarks[sub] = isNaN(val) ? 0 : Math.min(100, Math.max(0, val));
    }

    if (student.id) {
      const s = await db.students.get(student.id);
      if (s) {
        if (!s.schoolData) s.schoolData = {};
        s.schoolData.marks = updatedMarks;
        await db.students.put(s);
      }
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-[100] flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border dark:border-cyan-900/40 rounded-xl shadow-xl w-full max-w-md overflow-hidden">
        <div className="flex justify-between items-center p-4 border-b border-gray-200 dark:border-cyan-900/10 bg-gray-50/50 dark:bg-slate-950/20">
          <h4 className="font-bold text-gray-950 dark:text-white">Edit Academic Marks: {student.fullName}</h4>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-cyan-400 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>
        <form onSubmit={handleSave} className="p-4 space-y-3 max-h-[70vh] overflow-y-auto">
          {subjects.map(sub => (
            <div key={sub} className="flex justify-between items-center bg-gray-50 dark:bg-slate-950/20 p-2.5 rounded-lg border border-gray-150 dark:border-cyan-950/10">
              <span className="text-xs font-bold text-gray-750 dark:text-cyan-200 uppercase tracking-wide">{sub}</span>
              <div className="flex items-center gap-1.5 flex-row">
                <input
                  type="number"
                  min="0"
                  max="100"
                  value={marksState[sub]}
                  onChange={e => setMarksState({ ...marksState, [sub]: e.target.value })}
                  className="w-16 text-center py-1.5 bg-white dark:bg-slate-900 border border-gray-250 dark:border-cyan-950/20 rounded text-xs text-gray-900 dark:text-white font-bold"
                  placeholder="e.g. 85"
                />
                <span className="text-xs text-gray-400 font-bold">%</span>
              </div>
            </div>
          ))}
          <div className="flex justify-end gap-2 pt-3 border-t border-gray-200 dark:border-cyan-900/10">
            <button type="button" onClick={onClose} className="px-3 py-1.5 border border-gray-300 dark:border-cyan-900/45 rounded text-xs hover:bg-gray-55 dark:hover:bg-slate-800 text-gray-700 dark:text-slate-200">Cancel</button>
            <button type="submit" className="px-3 py-1.5 bg-primary text-white font-semibold rounded text-xs hover:bg-primary/95">Save Marks</button>
          </div>
        </form>
      </div>
    </div>
  );
}
