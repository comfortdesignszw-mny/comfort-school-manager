import React, { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import type { Attendance, AttendanceCorrectionEntry } from '../types';
import {
  CheckCircle,
  XCircle,
  Clock,
  Users,
  TrendingUp,
  CheckSquare,
  X,
  AlertCircle,
  TrendingDown,
  ScanLine,
  Calendar,
  Lock,
  Flag,
  MessageCircle,
  History,
} from 'lucide-react';
import { getAcademicTerms, getActiveTermForDate, getZimPublicHolidays } from '../utils/zimCalendar';
import { recordClientAuditEvent } from '../utils/auditClient';
import {
  AreaChart,
  Area,
  BarChart,
  Bar,
  Legend,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
} from 'recharts';
import Tooltip from '../components/Tooltip';
import { Scanner } from '@yudiel/react-qr-scanner';
import { enqueueSyncAction, syncPendingQueue } from '../services/syncService';

function getCurrentTimeHHMM(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

function deriveTermLabel(dateStr: string): string {
  const month = parseInt((dateStr || '').split('-')[1] || '1', 10);
  const year = (dateStr || '').split('-')[0] || String(new Date().getFullYear());
  if (month <= 4) return `Term 1 ${year}`;
  if (month <= 8) return `Term 2 ${year}`;
  return `Term 3 ${year}`;
}

export default function AttendanceTracker() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const role = session?.role;
  const isTeacher = role === 'Teacher';
  const isAdmin = !!role && ['TenantAdmin', 'HeadTeacher', 'PlatformOwner'].includes(role);
  const schoolRecord = useLiveQuery(() => db.schools.get(activeSchoolId), [activeSchoolId]);
  const currentUserRecord = useLiveQuery(
    () => (session?.userId ? db.users.get(session.userId) : undefined),
    [session?.userId]
  );
  const settings = getSettings(activeSchoolId);
  const schoolStartTime = schoolRecord?.schoolStartTime || settings.schoolStartTime || '07:30';

  const classes = useLiveQuery(async () => {
    const list = await db.classes.toArray();
    return list.filter((c) => !c.schoolId || c.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const writableClassIds = useMemo(() => {
    if (isAdmin || !isTeacher) return new Set(classes.map((c) => c.id!).filter(Boolean));
    const ids = new Set<number>();
    currentUserRecord?.assignedClassIds?.forEach((id) => ids.add(id));
    const myName = (session?.fullName || '').trim().toLowerCase();
    if (myName) {
      classes.forEach((c) => {
        if (!c.id) return;
        if ((c.assignedTeacherName || '').trim().toLowerCase() === myName) ids.add(c.id);
        if (c.subjectTeachers?.some((st) => (st.teacherName || '').trim().toLowerCase() === myName)) ids.add(c.id);
        if (c.courses?.some((co) => (co.lecturer || '').trim().toLowerCase() === myName)) ids.add(c.id);
      });
    }
    return ids;
  }, [isAdmin, isTeacher, classes, currentUserRecord?.assignedClassIds, session?.fullName]);

  const [selectedClassId, setSelectedClassId] = useState<number | null>(null);
  const [selectedDate, setSelectedDate] = useState<string>(() => {
    const today = new Date();
    const yyyy = today.getFullYear();
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const dd = String(today.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  });
  const [termLabel, setTermLabel] = useState<string>(() => deriveTermLabel(new Date().toISOString().split('T')[0]));

  const [showScanner, setShowScanner] = useState(false);
  const [scanMessage, setScanMessage] = useState<{ text: string; type: 'success' | 'late' | 'error' } | null>(null);
  const [overrideHoliday, setOverrideHoliday] = useState(false);
  const [correctionReason, setCorrectionReason] = useState('');
  const [alertNoticeBanner, setAlertNoticeBanner] = useState('');
  const [showCorrectionLog, setShowCorrectionLog] = useState(false);

  useEffect(() => {
    setOverrideHoliday(false);
    setCorrectionReason('');
    setAlertNoticeBanner('');
  }, [selectedDate, selectedClassId]);

  const calendarEvents = useLiveQuery(async () => {
    const rows = await db.calendarEvents.toArray();
    return rows.filter((e) => !e.schoolId || e.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const holidayInfo = useMemo(() => {
    if (!selectedDate) return { isHoliday: false, label: '', outOfTerm: false, activeTermName: '' };
    const year = Number(selectedDate.slice(0, 4)) || new Date().getFullYear();
    const zimHolidays = getZimPublicHolidays(year);
    const matchedZim = zimHolidays.find((h) => h.date === selectedDate);
    const matchedDbHoliday = calendarEvents.find(
      (e) => e.date === selectedDate && (e.type === 'holiday' || e.isPublicHoliday)
    );
    const terms = getAcademicTerms(activeSchoolId, year);
    const activeTerm = getActiveTermForDate(selectedDate, terms);
    const dt = new Date(`${selectedDate}T00:00:00`);
    const isWeekend = !Number.isNaN(dt.getTime()) && (dt.getDay() === 0 || dt.getDay() === 6);
    const label =
      matchedZim?.title ||
      matchedDbHoliday?.title ||
      (isWeekend ? (dt.getDay() === 0 ? 'Sunday (Weekend)' : 'Saturday (Weekend)') : '');
    return {
      isHoliday: Boolean(matchedZim || matchedDbHoliday),
      isWeekend,
      label,
      outOfTerm: !activeTerm,
      activeTermName: activeTerm ? `${activeTerm.name} ${activeTerm.academicYear}` : '',
    };
  }, [selectedDate, calendarEvents, activeSchoolId]);

  useEffect(() => {
    if (holidayInfo.activeTermName) {
      setTermLabel(holidayInfo.activeTermName);
    } else {
      setTermLabel(deriveTermLabel(selectedDate));
    }
  }, [selectedDate, holidayInfo.activeTermName]);

  useEffect(() => {
    if (classes.length > 0 && selectedClassId === null) {
      if (isTeacher && writableClassIds.size > 0) {
        const firstAssigned = classes.find((c) => c.id && writableClassIds.has(c.id));
        setSelectedClassId(firstAssigned?.id || classes[0].id || null);
      } else {
        setSelectedClassId(classes[0].id || null);
      }
    }
  }, [classes, selectedClassId, isTeacher, writableClassIds]);

  const activeClass = classes.find((c) => c.id === selectedClassId);
  const canWriteActiveClass = Boolean(selectedClassId && writableClassIds.has(selectedClassId));

  const students = useLiveQuery(
    async () => {
      if (!selectedClassId) return [];
      const rows = await db.students.where('schoolData.classId').equals(selectedClassId).toArray();
      return rows.filter((s) => !s.schoolId || s.schoolId === activeSchoolId);
    },
    [selectedClassId, activeSchoolId]
  ) || [];

  const allStudents = useLiveQuery(async () => {
    const list = await db.students.toArray();
    return list.filter((s) => !s.schoolId || s.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const existingAttendance = useLiveQuery(
    async () => {
      if (!selectedDate) return [];
      const rows = await db.attendance.where('date').equals(selectedDate).toArray();
      return rows.filter((a) => !a.schoolId || a.schoolId === activeSchoolId);
    },
    [selectedDate, activeSchoolId]
  ) || [];

  const allAttendance = useLiveQuery(async () => {
    const rows = await db.attendance.toArray();
    return rows.filter((a) => !a.schoolId || a.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const [sheet, setSheet] = useState<{ [studentId: number]: 'Present' | 'Absent' | 'Late' }>({});
  const [checkInTimes, setCheckInTimes] = useState<{ [studentId: number]: string }>({});
  const [saveStatus, setSaveStatus] = useState<'idle' | 'success' | 'error'>('idle');

  useEffect(() => {
    const newSheet: { [studentId: number]: 'Present' | 'Absent' | 'Late' } = {};
    const newTimes: { [studentId: number]: string } = {};
    students.forEach((s) => {
      if (s.id) {
        const record = existingAttendance.find((a) => a.studentId === s.id);
        newSheet[s.id] = record ? record.status : 'Present';
        if (record?.checkInTime) newTimes[s.id] = record.checkInTime;
      }
    });
    setSheet(newSheet);
    setCheckInTimes(newTimes);
    setSaveStatus('idle');
  }, [students, existingAttendance]);

  const handleUpdateStatus = (studentId: number, status: 'Present' | 'Absent' | 'Late') => {
    if (!canWriteActiveClass) return;
    setSheet((prev) => ({ ...prev, [studentId]: status }));
    setSaveStatus('idle');
  };

  const handleBulkMark = (status: 'Present' | 'Absent' | 'Late') => {
    if (!canWriteActiveClass) return;
    const newSheet = { ...sheet };
    students.forEach((s) => {
      if (s.id) newSheet[s.id] = status;
    });
    setSheet(newSheet);
  };

  const pendingCorrections = useMemo(() => {
    const diffs: Array<{ studentId: number; studentName: string; from: 'Present' | 'Absent' | 'Late'; to: 'Present' | 'Absent' | 'Late' }> = [];
    students.forEach((s) => {
      if (!s.id) return;
      const existing = existingAttendance.find((a) => a.studentId === s.id);
      const nextSt = sheet[s.id] || 'Present';
      if (existing && existing.status !== nextSt) {
        diffs.push({ studentId: s.id, studentName: s.fullName, from: existing.status, to: nextSt });
      }
    });
    return diffs;
  }, [students, existingAttendance, sheet]);

  const holidayLocked = holidayInfo.isHoliday && !overrideHoliday;

  const sessionCorrectionHistory = useMemo(() => {
    const entries: Array<AttendanceCorrectionEntry & { studentName: string }> = [];
    students.forEach((s) => {
      if (!s.id) return;
      const rec = existingAttendance.find((a) => a.studentId === s.id);
      if (rec?.correctionHistory?.length) {
        rec.correctionHistory.forEach((c) => {
          entries.push({ ...c, studentName: s.fullName });
        });
      }
    });
    return entries.sort((a, b) => b.changedAt.localeCompare(a.changedAt));
  }, [students, existingAttendance]);

  const handleSaveSheet = async () => {
    if (!selectedClassId || !canWriteActiveClass || holidayLocked) return;
    if (pendingCorrections.length > 0 && !correctionReason.trim()) {
      setAlertNoticeBanner('Please enter a short reason before saving corrections to previously marked learners.');
      return;
    }
    try {
      setAlertNoticeBanner('');
      const nowIso = new Date().toISOString();
      const nowTime = getCurrentTimeHHMM();
      const actorName = session?.fullName || 'Teacher';
      const recordsToSave: Attendance[] = [];
      students.forEach((s) => {
        if (s.id) {
          const st = sheet[s.id] || 'Present';
          recordsToSave.push({
            schoolId: activeSchoolId,
            campusId: 'main',
            date: selectedDate,
            studentId: s.id,
            status: st,
            checkInTime: checkInTimes[s.id] || (st !== 'Absent' ? nowTime : undefined),
            termLabel: termLabel.trim() || deriveTermLabel(selectedDate),
            markedBy: actorName,
            deviceTime: nowIso,
            updatedAt: nowIso,
            syncStatus: 'Pending',
          });
        }
      });

      const savedRows: Array<{ id: number; record: Attendance; baseVersion?: number }> = [];
      const correctionLogs: Array<{ studentId: number; studentName: string; from: string; to: string }> = [];
      const newAbsenceAlerts: Array<{ studentId: number; studentName: string }> = [];

      await db.transaction('rw', [db.attendance, db.notices], async () => {
        for (const record of recordsToSave) {
          const studentObj = students.find((s) => s.id === record.studentId);
          const studentName = studentObj?.fullName || `Student #${record.studentId}`;
          const existing = await db.attendance
            .where('date')
            .equals(record.date)
            .and((item) => item.studentId === record.studentId && (!item.schoolId || item.schoolId === activeSchoolId))
            .first();

          const alreadyAlerted = Boolean(existing?.absenceAlertSentAt);
          const shouldSendAlert = record.status === 'Absent' && !alreadyAlerted;

          if (existing && existing.id) {
            const baseVersion = existing.version ?? 1;
            const prevHistory = Array.isArray(existing.correctionHistory) ? existing.correctionHistory : [];
            const changed = existing.status !== record.status;
            const updatedHistory = changed
              ? [
                  {
                    changedAt: nowIso,
                    changedBy: actorName,
                    previousStatus: existing.status,
                    newStatus: record.status,
                    reason: correctionReason.trim() || 'Updated register',
                  },
                  ...prevHistory,
                ]
              : prevHistory;

            const updated: Attendance = {
              ...existing,
              schoolId: activeSchoolId,
              campusId: existing.campusId || 'main',
              status: record.status,
              checkInTime: record.checkInTime,
              termLabel: record.termLabel,
              markedBy: record.markedBy,
              deviceTime: nowIso,
              updatedAt: nowIso,
              absenceAlertSentAt: shouldSendAlert ? nowIso : existing.absenceAlertSentAt,
              correctionHistory: updatedHistory,
              syncStatus: 'Pending',
              version: baseVersion,
            };
            await db.attendance.put(updated);
            savedRows.push({ id: existing.id, record: updated, baseVersion });
            if (changed) {
              correctionLogs.push({
                studentId: record.studentId,
                studentName,
                from: existing.status,
                to: record.status,
              });
            }
          } else {
            const toAdd: Attendance = {
              ...record,
              absenceAlertSentAt: shouldSendAlert ? nowIso : undefined,
              version: 1,
            };
            const newId = await db.attendance.add(toAdd);
            savedRows.push({ id: newId, record: { ...toAdd, id: newId } });
          }

          // Deduplicated once-per-learner-per-day absence alert notice
          if (shouldSendAlert) {
            const alertTitle = `Absence Alert — ${studentName} (${selectedDate})`;
            const existingNotice = await db.notices
              .filter((n) => (n.schoolId || activeSchoolId) === activeSchoolId && n.title === alertTitle)
              .first();
            if (!existingNotice) {
              await db.notices.add({
                schoolId: activeSchoolId,
                title: alertTitle,
                content: `${studentName} (${activeClass?.name || 'Class'}) was marked absent on ${selectedDate}. Follow up with parent/guardian.`,
                date: nowIso,
                author: actorName,
                audience: 'Teachers',
                version: 1,
                updatedAt: nowIso,
              });
              newAbsenceAlerts.push({ studentId: record.studentId, studentName });
            }
          }
        }
      });

      for (const row of savedRows) {
        await enqueueSyncAction(
          'record_mutation',
          { ...row.record, id: row.id },
          activeSchoolId,
          {
            entity: 'attendance',
            recordId: String(row.id),
            operation: 'upsert',
            baseVersion: row.baseVersion,
            dependencyOrder: 45,
          }
        );
      }

      if (correctionLogs.length > 0) {
        const summaryText = correctionLogs
          .map((c) => `${c.studentName}: ${c.from} → ${c.to}`)
          .join('; ');
        await recordClientAuditEvent({
          schoolId: activeSchoolId,
          action: 'ATTENDANCE_CORRECTED',
          entityType: 'attendance',
          entityId: `${selectedClassId}-${selectedDate}`,
          details: `Attendance corrected for ${selectedDate} (${correctionLogs.length} learner(s)): ${summaryText}. Reason: ${correctionReason.trim()}`,
        });
      }

      void syncPendingQueue();
      setCorrectionReason('');
      if (newAbsenceAlerts.length > 0) {
        setAlertNoticeBanner(
          `Logged ${newAbsenceAlerts.length} new daily absence alert${newAbsenceAlerts.length === 1 ? '' : 's'} (duplicate alerts suppressed for this date).`
        );
      } else {
        setAlertNoticeBanner('');
      }
      setSaveStatus('success');
      setTimeout(() => setSaveStatus('idle'), 3500);
    } catch (err) {
      console.error(err);
      setSaveStatus('error');
    }
  };

  const handleScan = async (result: string) => {
    if (!result) return;
    const scannedStudent = allStudents.find(
      (s) => s.nationalId.trim() === result.trim() || String(s.id) === result.trim()
    );

    if (scannedStudent && scannedStudent.id) {
      const studentClassId = scannedStudent.schoolData?.classId;
      if (isTeacher && (!studentClassId || !writableClassIds.has(studentClassId))) {
        setScanMessage({
          text: `${scannedStudent.fullName} belongs to an unassigned class (read-only).`,
          type: 'error',
        });
        setTimeout(() => setScanMessage(null), 4000);
        return;
      }

      if (studentClassId && studentClassId !== selectedClassId) {
        setSelectedClassId(studentClassId);
      }

      const nowIso = new Date().toISOString();
      const nowTime = getCurrentTimeHHMM();
      const isLate = nowTime > schoolStartTime;
      const status: 'Present' | 'Late' = isLate ? 'Late' : 'Present';

      setSheet((prev) => ({ ...prev, [scannedStudent.id!]: status }));
      setCheckInTimes((prev) => ({ ...prev, [scannedStudent.id!]: nowTime }));

      try {
        const record: Attendance = {
          schoolId: activeSchoolId,
          date: selectedDate,
          studentId: scannedStudent.id,
          status,
          checkInTime: nowTime,
          termLabel: termLabel.trim() || deriveTermLabel(selectedDate),
          markedBy: session?.fullName || 'QR Scanner',
          deviceTime: nowIso,
          updatedAt: nowIso,
          syncStatus: 'Pending',
        };
        const existing = await db.attendance
          .where('date')
          .equals(record.date)
          .and((item) => item.studentId === record.studentId && (!item.schoolId || item.schoolId === activeSchoolId))
          .first();
        let savedId: number;
        let baseVersion: number | undefined;
        let payloadRecord: Attendance;
        if (existing && existing.id) {
          baseVersion = existing.version ?? 1;
          payloadRecord = {
            ...existing,
            schoolId: activeSchoolId,
            status: record.status,
            checkInTime: record.checkInTime,
            termLabel: record.termLabel,
            markedBy: record.markedBy,
            deviceTime: nowIso,
            updatedAt: nowIso,
            syncStatus: 'Pending',
            version: baseVersion,
          };
          await db.attendance.put({ ...payloadRecord, id: existing.id });
          savedId = existing.id;
        } else {
          const toAdd = { ...record, version: 1 };
          savedId = await db.attendance.add(toAdd);
          payloadRecord = { ...toAdd, id: savedId };
        }
        await enqueueSyncAction(
          'record_mutation',
          { ...payloadRecord, id: savedId },
          activeSchoolId,
          {
            entity: 'attendance',
            recordId: String(savedId),
            operation: 'upsert',
            baseVersion,
            dependencyOrder: 45,
          }
        );
        void syncPendingQueue();
        setScanMessage({
          text: isLate
            ? `${scannedStudent.fullName} checked in LATE at ${nowTime} (Start: ${schoolStartTime})`
            : `${scannedStudent.fullName} checked in ON TIME at ${nowTime}`,
          type: isLate ? 'late' : 'success',
        });
      } catch {
        setScanMessage({ text: `Failed to save ${scannedStudent.fullName}.`, type: 'error' });
      }
    } else {
      setScanMessage({ text: 'Unknown student ID card.', type: 'error' });
    }
    setTimeout(() => setScanMessage(null), 4000);
  };

  // Auto-calculated live daily summary (Total, Present, Exact Absent Names, Exact Late Names)
  const todaySummary = useMemo(() => {
    const presentNames: string[] = [];
    const lateList: { name: string; time?: string }[] = [];
    const absentNames: string[] = [];
    students.forEach((s) => {
      if (!s.id) return;
      const st = sheet[s.id] || 'Present';
      if (st === 'Present') presentNames.push(s.fullName);
      else if (st === 'Late') lateList.push({ name: s.fullName, time: checkInTimes[s.id] });
      else absentNames.push(s.fullName);
    });
    return {
      total: students.length,
      presentCount: presentNames.length,
      lateCount: lateList.length,
      absentCount: absentNames.length,
      lateList,
      absentNames,
    };
  }, [students, sheet, checkInTimes]);

  // Historical stats scoped to current class
  const classStudentIds = useMemo(
    () => new Set(students.map((s) => s.id).filter((id): id is number => id !== undefined)),
    [students]
  );
  const classAttendanceRecords = useMemo(
    () => allAttendance.filter((a) => classStudentIds.has(a.studentId)),
    [allAttendance, classStudentIds]
  );

  const totalSessions = Array.from(new Set(classAttendanceRecords.map((r) => r.date))).length;
  const totalRecordEntries = classAttendanceRecords.length;
  const presentCount = classAttendanceRecords.filter((r) => r.status === 'Present').length;
  const lateCount = classAttendanceRecords.filter((r) => r.status === 'Late').length;
  const absentCount = classAttendanceRecords.filter((r) => r.status === 'Absent').length;
  const averageAttendanceRate =
    totalRecordEntries > 0 ? Math.round(((presentCount + lateCount * 0.5) / totalRecordEntries) * 100) : 0;

  // Monthly breakdown
  const monthlyStats = useMemo(() => {
    const map = new Map<string, { present: number; late: number; absent: number; total: number }>();
    classAttendanceRecords.forEach((r) => {
      const monthKey = (r.date || '').slice(0, 7);
      if (!monthKey) return;
      const cur = map.get(monthKey) || { present: 0, late: 0, absent: 0, total: 0 };
      cur.total += 1;
      if (r.status === 'Present') cur.present += 1;
      else if (r.status === 'Late') cur.late += 1;
      else cur.absent += 1;
      map.set(monthKey, cur);
    });
    return Array.from(map.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, 6)
      .map(([month, s]) => ({
        month,
        ...s,
        rate: s.total > 0 ? Math.round(((s.present + s.late * 0.5) / s.total) * 100) : 0,
      }));
  }, [classAttendanceRecords]);

  // Per-term breakdown
  const termStats = useMemo(() => {
    const map = new Map<string, { present: number; late: number; absent: number; total: number }>();
    classAttendanceRecords.forEach((r) => {
      const key = r.termLabel || deriveTermLabel(r.date);
      const cur = map.get(key) || { present: 0, late: 0, absent: 0, total: 0 };
      cur.total += 1;
      if (r.status === 'Present') cur.present += 1;
      else if (r.status === 'Late') cur.late += 1;
      else cur.absent += 1;
      map.set(key, cur);
    });
    return Array.from(map.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, 4)
      .map(([term, s]) => ({
        term,
        ...s,
        rate: s.total > 0 ? Math.round(((s.present + s.late * 0.5) / s.total) * 100) : 0,
      }));
  }, [classAttendanceRecords]);

  const chartData = useMemo(() => {
    const dates: string[] = Array.from(new Set<string>(classAttendanceRecords.map((r) => r.date))).sort().slice(-15);
    return dates.map((dKey) => {
      const recordsForDay = classAttendanceRecords.filter((r) => r.date === dKey);
      const dayPresent = recordsForDay.filter((r) => r.status === 'Present').length;
      const dayLate = recordsForDay.filter((r) => r.status === 'Late').length;
      const rate = recordsForDay.length > 0 ? Math.round(((dayPresent + dayLate * 0.5) / recordsForDay.length) * 100) : 0;
      return { date: dKey.substring(5), 'Attendance Rate (%)': rate };
    });
  }, [classAttendanceRecords]);

  // Weekly Attendance Trends & Late Arrivals Bar Graph data (last 8 weeks)
  const weeklyBarData = useMemo(() => {
    const weekMap = new Map<string, { weekKey: string; Present: number; Late: number; Absent: number }>();
    classAttendanceRecords.forEach((r) => {
      if (!r.date) return;
      const parts = r.date.split('-').map(Number);
      if (parts.length !== 3 || parts.some(Number.isNaN)) return;
      const dt = new Date(parts[0], parts[1] - 1, parts[2]);
      const day = dt.getDay();
      const diffToMonday = day === 0 ? -6 : 1 - day;
      const monday = new Date(dt);
      monday.setDate(dt.getDate() + diffToMonday);
      const key = `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}`;
      const cur = weekMap.get(key) || { weekKey: key, Present: 0, Late: 0, Absent: 0 };
      if (r.status === 'Present') cur.Present += 1;
      else if (r.status === 'Late') cur.Late += 1;
      else cur.Absent += 1;
      weekMap.set(key, cur);
    });
    return Array.from(weekMap.values())
      .sort((a, b) => a.weekKey.localeCompare(b.weekKey))
      .slice(-8)
      .map((w) => ({
        week: `Wk ${w.weekKey.slice(5)}`,
        Present: w.Present,
        'Late Arrivals': w.Late,
        Absent: w.Absent,
      }));
  }, [classAttendanceRecords]);

  return (
    <div className="space-y-6">
      {/* Controls Row */}
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-950/20 p-4 rounded-xl flex flex-col md:flex-row items-stretch md:items-end justify-between gap-4 shadow-xs">
        <div className="flex flex-wrap items-center gap-3 flex-1">
          <div className="w-full sm:w-56">
            <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">Selected Class</label>
            <select
              value={selectedClassId || ''}
              onChange={(e) => setSelectedClassId(Number(e.target.value) || null)}
              className="w-full rounded-lg border border-gray-200 dark:border-cyan-900/30 bg-slate-50 dark:bg-slate-950/50 p-2 text-sm text-gray-950 dark:text-gray-100 font-medium"
            >
              {classes.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}{isTeacher && c.id && !writableClassIds.has(c.id) ? ' (Read-Only)' : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="w-full sm:w-44">
            <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">Session Date</label>
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="w-full rounded-lg border border-gray-200 dark:border-cyan-900/30 bg-slate-50 dark:bg-slate-950/50 p-2 text-sm text-gray-950 dark:text-gray-100 font-bold"
            />
          </div>

          <div className="w-full sm:w-40">
            <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">Term Label</label>
            <input
              type="text"
              value={termLabel}
              onChange={(e) => setTermLabel(e.target.value)}
              className="w-full rounded-lg border border-gray-200 dark:border-cyan-900/30 bg-slate-50 dark:bg-slate-950/50 p-2 text-sm text-gray-950 dark:text-gray-100 font-medium"
              placeholder="Term 1 2026"
            />
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="px-3 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-primary" />
            School Start: {schoolStartTime}
          </div>
          <button
            disabled={!canWriteActiveClass}
            onClick={() => setShowScanner(true)}
            className="px-3.5 py-2 bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-all shadow-xs"
          >
            <ScanLine className="w-4 h-4" />
            Scan Student Card
          </button>
        </div>
      </div>

      {holidayInfo.isHoliday && (
        <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-sm font-bold text-rose-900 dark:text-rose-200">
            <Flag className="w-5 h-5 shrink-0 text-rose-600 mt-0.5" />
            <div>
              <div>Public Holiday: {holidayInfo.label} ({selectedDate})</div>
              <p className="text-xs font-medium text-rose-800/80 dark:text-rose-300/80 mt-0.5">
                Attendance roll call is paused on Zimbabwe public holidays and scheduled school holidays.
              </p>
            </div>
          </div>
          {isAdmin && (
            <button
              type="button"
              onClick={() => setOverrideHoliday((v) => !v)}
              className="glow-interactive px-3.5 py-2 rounded-xl bg-rose-600 text-white text-xs font-extrabold cursor-pointer shrink-0"
            >
              {overrideHoliday ? 'Re-lock Holiday' : 'Override Holiday Lock'}
            </button>
          )}
        </div>
      )}

      {!holidayInfo.isHoliday && (holidayInfo.outOfTerm || holidayInfo.isWeekend) && (
        <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800 text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-2">
          <Calendar className="w-4 h-4 shrink-0" />
          <span>
            {holidayInfo.isWeekend
              ? `Note: ${selectedDate} falls on a ${holidayInfo.label}.`
              : `Note: ${selectedDate} is outside the configured Zimbabwe school term dates. You can adjust term dates on the Dashboard calendar.`}
          </span>
        </div>
      )}

      {alertNoticeBanner && (
        <div className="p-3 rounded-xl bg-sky-50 dark:bg-sky-950/25 border border-sky-200 dark:border-sky-800 text-xs font-bold text-sky-900 dark:text-sky-200 flex items-center justify-between gap-2">
          <span>{alertNoticeBanner}</span>
          <button type="button" onClick={() => setAlertNoticeBanner('')} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {!canWriteActiveClass && isTeacher && activeClass && (
        <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-sm font-bold text-amber-900 dark:text-amber-200 flex items-center gap-2">
          <Lock className="w-4 h-4 shrink-0" />
          <span>Viewing {activeClass.name} in read-only mode. Only the assigned class teacher or school admin can mark attendance.</span>
        </div>
      )}

      {/* Live Daily Register Summary (Total, Present, Absent Names, Late Names) */}
      {students.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-950/20 rounded-xl p-5 shadow-xs space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <h3 className="text-sm font-black uppercase tracking-wider text-gray-900 dark:text-white flex items-center gap-2">
              <Calendar className="w-4 h-4 text-primary" />
              Session Summary — {selectedDate}
            </h3>
            <span className="text-xs font-semibold text-gray-500">
              Auto-updates as you mark attendance or scan cards
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-gray-100 dark:border-slate-700">
              <span className="text-[10px] font-bold uppercase text-gray-500 block">Total in Class</span>
              <span className="text-2xl font-black text-gray-900 dark:text-white">{todaySummary.total}</span>
            </div>
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/25 border border-emerald-200 dark:border-emerald-900/40">
              <span className="text-[10px] font-bold uppercase text-emerald-700 dark:text-emerald-400 block">Present</span>
              <span className="text-2xl font-black text-emerald-700 dark:text-emerald-300">{todaySummary.presentCount}</span>
            </div>
            <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-900/40">
              <span className="text-[10px] font-bold uppercase text-amber-700 dark:text-amber-400 block">Late</span>
              <span className="text-2xl font-black text-amber-700 dark:text-amber-300">{todaySummary.lateCount}</span>
            </div>
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-900/40">
              <span className="text-[10px] font-bold uppercase text-rose-700 dark:text-rose-400 block">Absent</span>
              <span className="text-2xl font-black text-rose-700 dark:text-rose-300">{todaySummary.absentCount}</span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div className="p-3 rounded-xl bg-rose-50/60 dark:bg-rose-950/15 border border-rose-200/70 dark:border-rose-900/30">
              <div className="font-black text-rose-700 dark:text-rose-300 uppercase mb-1">
                Absent Students ({todaySummary.absentCount})
              </div>
              {todaySummary.absentNames.length === 0 ? (
                <p className="text-emerald-700 dark:text-emerald-400 font-semibold">No absent students for this session.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {todaySummary.absentNames.map((name, i) => {
                    const stObj = students.find((s) => s.fullName === name);
                    const rawPhone = stObj?.guardianData?.[0]?.contact || '';
                    const cleanDigits = rawPhone.replace(/[^\d]/g, '');
                    const waHref = cleanDigits.length >= 9
                      ? `https://wa.me/${cleanDigits}?text=${encodeURIComponent(`Hello, ${name} was marked absent on ${selectedDate} (${activeClass?.name || 'School'}). Please let us know if everything is okay.`)}`
                      : '';
                    return (
                      <span key={i} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-800 font-bold text-rose-800 dark:text-rose-200">
                        {name}
                        {waHref && (
                          <a
                            href={waHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-emerald-600 hover:text-emerald-700"
                            title="Send WhatsApp absence follow-up"
                          >
                            <MessageCircle className="w-3 h-3" />
                          </a>
                        )}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="p-3 rounded-xl bg-amber-50/60 dark:bg-amber-950/15 border border-amber-200/70 dark:border-amber-900/30">
              <div className="font-black text-amber-700 dark:text-amber-300 uppercase mb-1">
                Late Students ({todaySummary.lateCount}) — After {schoolStartTime}
              </div>
              {todaySummary.lateList.length === 0 ? (
                <p className="text-emerald-700 dark:text-emerald-400 font-semibold">No late arrivals recorded.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {todaySummary.lateList.map((entry, i) => (
                    <span key={i} className="px-2 py-0.5 rounded bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800 font-bold text-amber-800 dark:text-amber-200">
                      {entry.name}
                      {entry.time ? ` (${entry.time})` : ''}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* QR Scanner Modal */}
      {showScanner && (
        <div className="fixed inset-0 z-[100] bg-black/80 flex items-center justify-center p-4 backdrop-blur-sm">
          <div className="bg-white dark:bg-slate-900 w-full max-w-sm rounded-2xl shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between p-4 border-b border-gray-100 dark:border-cyan-900/30">
              <h3 className="font-bold text-gray-900 dark:text-white flex items-center gap-2">
                <ScanLine className="w-5 h-5 text-indigo-500" />
                Scan Student ID Card
              </h3>
              <button onClick={() => setShowScanner(false)} className="text-gray-400 hover:text-gray-600 p-1.5 cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="relative aspect-square w-full bg-black">
              <Scanner
                onScan={(result) => {
                  if (result && result.length > 0) handleScan(result[0].rawValue);
                }}
                onError={(error) => console.error(error)}
                components={{ audio: false, tracker: true }}
              />
              {scanMessage && (
                <div className="absolute inset-x-3 bottom-3 z-10 pointer-events-none text-center">
                  <div
                    className={`px-3 py-2 rounded-lg shadow-lg font-bold text-white text-xs ${
                      scanMessage.type === 'success'
                        ? 'bg-emerald-600'
                        : scanMessage.type === 'late'
                          ? 'bg-amber-600'
                          : 'bg-rose-600'
                    }`}
                  >
                    {scanMessage.text}
                  </div>
                </div>
              )}
            </div>
            <div className="p-4 bg-gray-50 dark:bg-slate-950 text-center text-xs text-gray-500">
              Scans after <strong>{schoolStartTime}</strong> are automatically marked <strong>Late</strong> with check-in timestamp.
            </div>
          </div>
        </div>
      )}

      {students.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border dark:border-cyan-950/20 rounded-xl p-12 text-center text-gray-500">
          <Users className="w-12 h-12 mx-auto text-gray-400 mb-3" />
          <p className="text-base font-bold text-gray-900 dark:text-white">No Students found in selected class.</p>
          <p className="text-sm text-gray-400 mt-1">
            Enrol students and assign them to this class inside the Student Directory first.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Daily Roll Call Sheet */}
          <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-950/20 rounded-xl shadow-xs overflow-hidden flex flex-col justify-between">
            <div>
              <div className="p-4 bg-gray-50/50 dark:bg-slate-950/15 border-b border-gray-200 dark:border-cyan-900/10 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                <div>
                  <h3 className="font-extrabold text-gray-950 dark:text-white text-base">Daily Attendance Register</h3>
                  <p className="text-xs text-gray-400 mt-0.5 uppercase tracking-wider font-medium">
                    Mark every student and save to update stats
                  </p>
                </div>
                {canWriteActiveClass && (
                  <div className="flex gap-1.5">
                    <button
                      onClick={() => handleBulkMark('Present')}
                      className="p-1 px-2.5 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-600 hover:text-white rounded text-[11px] font-bold cursor-pointer"
                    >
                      All Present
                    </button>
                    <button
                      onClick={() => handleBulkMark('Absent')}
                      className="p-1 px-2.5 bg-rose-500/10 text-rose-700 hover:bg-rose-600 hover:text-white rounded text-[11px] font-bold cursor-pointer"
                    >
                      All Absent
                    </button>
                  </div>
                )}
              </div>

              <div className="divide-y divide-gray-100 dark:divide-cyan-900/10 max-h-[480px] overflow-y-auto">
                {students.map((student, idx) => {
                  const studentId = student.id;
                  if (!studentId) return null;
                  const currentStatus = sheet[studentId] || 'Present';
                  const time = checkInTimes[studentId];

                  return (
                    <div key={studentId} className="p-3 px-4 flex items-center justify-between gap-4 hover:bg-slate-50/50 dark:hover:bg-slate-950/10">
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="text-[11px] font-mono text-gray-400 font-bold min-w-[18px]">{idx + 1}.</span>
                        {student.profilePhoto ? (
                          <img src={student.profilePhoto} alt={student.fullName} className="w-8 h-8 rounded-full object-cover border shrink-0" />
                        ) : (
                          <div className="w-8 h-8 rounded-full bg-primary/10 text-primary font-extrabold flex items-center justify-center text-xs shrink-0">
                            {student.fullName ? student.fullName.charAt(0) : '?'}
                          </div>
                        )}
                        <div className="min-w-0">
                          <span className="font-bold text-gray-950 dark:text-gray-100 text-xs block truncate">{student.fullName}</span>
                          <span className="text-[10px] text-gray-400 font-mono">
                            {student.nationalId || 'N/A'}
                            {time ? ` • Checked in: ${time}` : ''}
                          </span>
                        </div>
                      </div>

                      <div className="flex rounded-lg bg-gray-100 dark:bg-slate-950/80 p-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={!canWriteActiveClass}
                          onClick={() => handleUpdateStatus(studentId, 'Present')}
                          className={`flex items-center gap-1 p-1.5 px-2.5 rounded-md text-[10px] font-bold ${
                            currentStatus === 'Present' ? 'bg-emerald-500 text-white shadow-xs' : 'text-gray-500'
                          } ${canWriteActiveClass ? 'cursor-pointer' : 'opacity-70 cursor-not-allowed'}`}
                        >
                          <CheckCircle className="w-3 h-3" /> Present
                        </button>
                        <button
                          type="button"
                          disabled={!canWriteActiveClass}
                          onClick={() => handleUpdateStatus(studentId, 'Late')}
                          className={`flex items-center gap-1 p-1.5 px-2.5 rounded-md text-[10px] font-bold ${
                            currentStatus === 'Late' ? 'bg-amber-500 text-white shadow-xs' : 'text-gray-500'
                          } ${canWriteActiveClass ? 'cursor-pointer' : 'opacity-70 cursor-not-allowed'}`}
                        >
                          <Clock className="w-3 h-3" /> Late
                        </button>
                        <button
                          type="button"
                          disabled={!canWriteActiveClass}
                          onClick={() => handleUpdateStatus(studentId, 'Absent')}
                          className={`flex items-center gap-1 p-1.5 px-2.5 rounded-md text-[10px] font-bold ${
                            currentStatus === 'Absent' ? 'bg-rose-500 text-white shadow-xs' : 'text-gray-500'
                          } ${canWriteActiveClass ? 'cursor-pointer' : 'opacity-70 cursor-not-allowed'}`}
                        >
                          <XCircle className="w-3 h-3" /> Absent
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {pendingCorrections.length > 0 && canWriteActiveClass && !holidayLocked && (
              <div className="px-4 py-3 bg-amber-50 dark:bg-amber-950/25 border-t border-amber-200 dark:border-amber-800 space-y-2">
                <div className="text-xs font-extrabold text-amber-900 dark:text-amber-200">
                  Correction Detected ({pendingCorrections.length} learner{pendingCorrections.length === 1 ? '' : 's'}) — enter a reason for the audit log:
                </div>
                <input
                  type="text"
                  value={correctionReason}
                  onChange={(e) => setCorrectionReason(e.target.value)}
                  placeholder="e.g. Parent called with sick note / arrived late after assembly"
                  className="input-field py-2 text-sm"
                />
              </div>
            )}

            <div className="p-4 bg-gray-50/50 dark:bg-slate-950/15 border-t border-gray-200 dark:border-cyan-900/10 flex flex-wrap items-center justify-between gap-4">
              <div className="text-xs">
                {saveStatus === 'success' && (
                  <span className="text-emerald-600 font-bold flex items-center gap-1">
                    <CheckCircle className="w-4 h-4" /> Register saved &amp; stats updated!
                  </span>
                )}
                {saveStatus === 'error' && (
                  <span className="text-rose-500 font-bold flex items-center gap-1">
                    <AlertCircle className="w-4 h-4" /> Failed to save attendance.
                  </span>
                )}
                {saveStatus === 'idle' && (
                  <span className="text-gray-500">
                    {holidayLocked
                      ? 'Public holiday lock active'
                      : `${Object.keys(sheet).length} students ready to save`}
                  </span>
                )}
              </div>
              {canWriteActiveClass ? (
                <button
                  type="button"
                  disabled={holidayLocked}
                  onClick={handleSaveSheet}
                  className="glow-interactive px-5 py-2 bg-primary text-white font-bold text-xs rounded-lg hover:bg-primary/95 disabled:opacity-50 disabled:cursor-not-allowed shadow-md cursor-pointer flex items-center gap-1.5"
                >
                  <CheckSquare className="w-4 h-4" />
                  {holidayLocked ? 'Holiday Locked' : 'Save Session Register'}
                </button>
              ) : (
                <span className="inline-flex items-center gap-1 text-xs font-bold text-gray-400">
                  <Lock className="w-3.5 h-3.5" /> Read-Only Class
                </span>
              )}
            </div>

            {sessionCorrectionHistory.length > 0 && (
              <div className="border-t border-gray-200 dark:border-cyan-900/15 px-4 py-3 bg-slate-50/70 dark:bg-slate-950/20">
                <button
                  type="button"
                  onClick={() => setShowCorrectionLog((v) => !v)}
                  className="text-xs font-extrabold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 cursor-pointer hover:text-primary"
                >
                  <History className="w-3.5 h-3.5" />
                  Correction History ({sessionCorrectionHistory.length})
                </button>
                {showCorrectionLog && (
                  <div className="mt-2 space-y-1.5 max-h-40 overflow-y-auto text-xs">
                    {sessionCorrectionHistory.map((c, idx) => (
                      <div key={idx} className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                        <span className="font-bold text-slate-900 dark:text-white">{c.studentName}</span>{' '}
                        <span className="text-slate-500">({c.previousStatus} → {c.newStatus})</span>{' '}
                        <span className="text-slate-400">by {c.changedBy}</span>
                        <div className="text-slate-600 dark:text-slate-300 mt-0.5">Reason: {c.reason}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Right Side: Historical, Monthly & Term Stats */}
          <div className="lg:col-span-5 space-y-6">
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-950/20 rounded-xl p-5 shadow-xs space-y-4">
              <h4 className="text-sm font-extrabold text-gray-950 dark:text-white">Overall Class Attendance</h4>
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-slate-50 dark:bg-slate-800 p-3 rounded-xl">
                  <span className="block text-[10px] text-gray-400 font-bold uppercase mb-1">Attendance Rate</span>
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-2xl font-black text-gray-950 dark:text-white">{averageAttendanceRate}%</span>
                    {averageAttendanceRate >= 85 ? (
                      <TrendingUp className="w-4 h-4 text-emerald-500" />
                    ) : (
                      <TrendingDown className="w-4 h-4 text-rose-500" />
                    )}
                  </div>
                </div>
                <div className="bg-slate-50 dark:bg-slate-800 p-3 rounded-xl">
                  <span className="block text-[10px] text-gray-400 font-bold uppercase mb-1">Sessions Logged</span>
                  <span className="text-2xl font-black text-gray-950 dark:text-white">{totalSessions}</span>
                </div>
              </div>

              <div className="h-2 rounded-full w-full bg-gray-100 dark:bg-slate-800 flex overflow-hidden">
                <Tooltip content={`Present: ${presentCount}`}>
                  <div className="bg-emerald-500 h-full" style={{ width: `${totalRecordEntries > 0 ? (presentCount / totalRecordEntries) * 100 : 0}%` }} />
                </Tooltip>
                <Tooltip content={`Late: ${lateCount}`}>
                  <div className="bg-amber-500 h-full" style={{ width: `${totalRecordEntries > 0 ? (lateCount / totalRecordEntries) * 100 : 0}%` }} />
                </Tooltip>
                <Tooltip content={`Absent: ${absentCount}`}>
                  <div className="bg-rose-500 h-full" style={{ width: `${totalRecordEntries > 0 ? (absentCount / totalRecordEntries) * 100 : 0}%` }} />
                </Tooltip>
              </div>
              <div className="flex items-center gap-4 text-[11px] font-bold text-gray-500">
                <span>Present: {presentCount}</span>
                <span>Late: {lateCount}</span>
                <span>Absent: {absentCount}</span>
              </div>
            </div>

            {/* Monthly & Per-Term Breakdown */}
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-950/20 rounded-xl p-5 shadow-xs space-y-4">
              <div>
                <h4 className="text-sm font-extrabold text-gray-950 dark:text-white mb-2">Monthly Attendance Stats</h4>
                {monthlyStats.length === 0 ? (
                  <p className="text-xs text-gray-400 italic">No monthly records yet.</p>
                ) : (
                  <div className="space-y-1.5 text-xs">
                    {monthlyStats.map((m) => (
                      <div key={m.month} className="flex items-center justify-between p-2 rounded-lg bg-gray-50 dark:bg-slate-800">
                        <span className="font-mono font-bold text-gray-800 dark:text-white">{m.month}</span>
                        <span className="text-gray-500">P:{m.present} L:{m.late} A:{m.absent}</span>
                        <span className="font-black text-primary dark:text-cyan-400">{m.rate}%</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="pt-3 border-t border-gray-100 dark:border-slate-800">
                <h4 className="text-sm font-extrabold text-gray-950 dark:text-white mb-2">Per-Term Attendance Stats</h4>
                {termStats.length === 0 ? (
                  <p className="text-xs text-gray-400 italic">No term records yet.</p>
                ) : (
                  <div className="space-y-1.5 text-xs">
                    {termStats.map((t) => (
                      <div key={t.term} className="flex items-center justify-between p-2 rounded-lg bg-gray-50 dark:bg-slate-800">
                        <span className="font-bold text-gray-800 dark:text-white">{t.term}</span>
                        <span className="text-gray-500">P:{t.present} L:{t.late} A:{t.absent}</span>
                        <span className="font-black text-emerald-600">{t.rate}%</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Trend Chart */}
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-950/20 rounded-xl p-5 shadow-xs">
              <h4 className="text-sm font-extrabold text-gray-950 dark:text-white mb-3">Attendance Trend</h4>
              {chartData.length === 0 ? (
                <div className="py-10 text-center text-gray-400 italic text-xs">Save daily registers to populate the trend chart.</div>
              ) : (
                <div className="w-full h-44">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={chartData} margin={{ top: 10, right: 10, left: -22, bottom: 0 }}>
                      <defs>
                        <linearGradient id="colorRate" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor={settings.themeColor || '#0056b3'} stopOpacity={0.3} />
                          <stop offset="95%" stopColor={settings.themeColor || '#0056b3'} stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E2E8F0" />
                      <XAxis dataKey="date" stroke="#94A3B8" fontSize={9} tickLine={false} axisLine={false} />
                      <YAxis stroke="#94A3B8" fontSize={9} domain={[0, 100]} tickLine={false} axisLine={false} />
                      <RechartsTooltip
                        contentStyle={{ backgroundColor: '#0F172A', border: 'none', borderRadius: '8px', color: '#FFF', fontSize: '11px' }}
                      />
                      <Area
                        type="monotone"
                        dataKey="Attendance Rate (%)"
                        stroke={settings.themeColor || '#0056b3'}
                        fillOpacity={1}
                        fill="url(#colorRate)"
                        strokeWidth={2}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Weekly Attendance Trends & Late Arrivals Bar Graph */}
      {students.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-950/20 rounded-xl p-5 shadow-xs space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-base font-extrabold text-gray-950 dark:text-white">
                Weekly Attendance Trends &amp; Late Arrivals
              </h4>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Comparison of present students, late arrivals (after {schoolStartTime}), and absences across recent weeks.
              </p>
            </div>
          </div>

          {weeklyBarData.length === 0 ? (
            <div className="py-10 text-center text-gray-400 italic text-xs border border-dashed border-gray-200 dark:border-slate-700 rounded-xl">
              Save attendance registers or scan student cards to display weekly trends and late arrivals.
            </div>
          ) : (
            <div className="w-full h-72">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={weeklyBarData} margin={{ top: 16, right: 16, left: -12, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E2E8F0" opacity={0.4} />
                  <XAxis dataKey="week" stroke="#64748B" fontSize={11} tickLine={false} axisLine={false} />
                  <YAxis stroke="#64748B" fontSize={11} allowDecimals={false} tickLine={false} axisLine={false} />
                  <RechartsTooltip
                    contentStyle={{
                      backgroundColor: '#0F172A',
                      border: 'none',
                      borderRadius: '10px',
                      color: '#FFF',
                      fontSize: '12px',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '12px', fontWeight: 700, paddingTop: '8px' }} />
                  <Bar dataKey="Present" fill="#10B981" radius={[6, 6, 0, 0]} maxBarSize={36} />
                  <Bar dataKey="Late Arrivals" fill="#F59E0B" radius={[6, 6, 0, 0]} maxBarSize={36} />
                  <Bar dataKey="Absent" fill="#F43F5E" radius={[6, 6, 0, 0]} maxBarSize={36} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
