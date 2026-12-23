import Dexie, { type Table } from 'dexie';
import {
  isStaffRole,
  mapUserRoleToStaffTitle,
  normalizeStaffCompact,
  normalizeStaffText,
} from './utils/staffStats';
import type {
  Student,
  Class,
  FeeTransaction,
  Notice,
  Staff,
  Attendance,
  CalendarEvent,
  School,
  UserAccount,
  PaymentProof,
  AuditLog,
  SyncQueueItem,
  Assignment,
  AssignmentSubmission,
  FileOutboxItem,
  ConflictRecord,
  SyncMetaRecord,
} from './types';

export class SchoolDatabase extends Dexie {
  schools!: Table<School, string>;
  users!: Table<UserAccount, string>;
  students!: Table<Student, number>;
  classes!: Table<Class, number>;
  fees!: Table<FeeTransaction, number>;
  paymentProofs!: Table<PaymentProof, number>;
  notices!: Table<Notice, number>;
  staff!: Table<Staff, number>;
  attendance!: Table<Attendance, number>;
  calendarEvents!: Table<CalendarEvent, number>;
  auditLogs!: Table<AuditLog, number>;
  syncQueue!: Table<SyncQueueItem, string>;
  fileOutbox!: Table<FileOutboxItem, string>;
  conflicts!: Table<ConflictRecord, string>;
  syncMeta!: Table<SyncMetaRecord, string>;
  assignments!: Table<Assignment, number>;
  assignmentSubmissions!: Table<AssignmentSubmission, number>;

  constructor() {
    super('SchoolManagerEnterpriseDB');
    this.version(1).stores({
      schools: 'id, name, status, level',
      users: 'id, schoolId, username, role',
      students: '++id, schoolId, fullName, nationalId, schoolData.classId',
      classes: '++id, schoolId, name',
      fees: '++id, schoolId, studentId, termOrMonth, status, date',
      paymentProofs: '++id, schoolId, studentId, status, date',
      notices: '++id, schoolId, date, audience',
      staff: '++id, schoolId, fullName, title',
      attendance: '++id, schoolId, [date+studentId], date, studentId, status',
      calendarEvents: '++id, schoolId, date, type',
      auditLogs: '++id, schoolId, timestamp, action',
    });
    this.version(2).stores({
      schools: 'id, name, status, level',
      users: 'id, schoolId, username, role',
      students: '++id, schoolId, fullName, nationalId, schoolData.classId',
      classes: '++id, schoolId, name',
      fees: '++id, schoolId, studentId, termOrMonth, status, date',
      paymentProofs: '++id, schoolId, studentId, status, date',
      notices: '++id, schoolId, date, audience',
      staff: '++id, schoolId, fullName, title',
      attendance: '++id, schoolId, [date+studentId], date, studentId, status',
      calendarEvents: '++id, schoolId, date, type',
      auditLogs: '++id, schoolId, timestamp, action',
      syncQueue: 'id, type, schoolId, createdAt',
    });
    this.version(3).stores({
      schools: 'id, name, status, level',
      users: 'id, schoolId, username, role',
      students: '++id, schoolId, fullName, nationalId, schoolData.classId',
      classes: '++id, schoolId, name',
      fees: '++id, schoolId, studentId, termOrMonth, status, date, reversalStatus',
      paymentProofs: '++id, schoolId, studentId, status, date',
      notices: '++id, schoolId, date, audience',
      staff: '++id, schoolId, fullName, title',
      attendance: '++id, schoolId, [date+studentId], date, studentId, status',
      calendarEvents: '++id, schoolId, date, type',
      auditLogs: '++id, schoolId, timestamp, action',
      syncQueue: 'id, type, schoolId, createdAt',
      assignments: '++id, schoolId, classId, subject, teacherId, dueDate',
      assignmentSubmissions: '++id, schoolId, assignmentId, studentId, classId, [assignmentId+studentId]',
    });
    this.version(4).stores({
      schools: 'id, name, status, level',
      users: 'id, schoolId, username, role',
      students: '++id, schoolId, fullName, nationalId, schoolData.classId',
      classes: '++id, schoolId, name',
      fees: '++id, schoolId, studentId, termOrMonth, status, date, reversalStatus',
      paymentProofs: '++id, schoolId, studentId, status, date',
      notices: '++id, schoolId, date, audience',
      staff: '++id, schoolId, fullName, title',
      attendance: '++id, schoolId, [date+studentId], date, studentId, status',
      calendarEvents: '++id, schoolId, date, type',
      auditLogs: '++id, schoolId, timestamp, action',
      syncQueue: 'id, type, schoolId, createdAt',
      assignments: '++id, syncId, schoolId, classId, subject, teacherId, dueDate, updatedAt',
      assignmentSubmissions: '++id, syncId, schoolId, assignmentId, assignmentSyncId, studentId, classId, [assignmentId+studentId], updatedAt',
    });
    this.version(5).stores({
      schools: 'id, name, status, level',
      users: 'id, schoolId, username, role',
      students: '++id, schoolId, fullName, nationalId, schoolData.classId, version',
      classes: '++id, schoolId, name, version',
      fees: '++id, schoolId, studentId, termOrMonth, status, date, reversalStatus, verificationStatus, version',
      paymentProofs: '++id, schoolId, studentId, status, date, version',
      notices: '++id, schoolId, date, audience, version',
      staff: '++id, schoolId, fullName, title, version',
      attendance: '++id, schoolId, [date+studentId], date, studentId, status, version',
      calendarEvents: '++id, schoolId, date, type, version',
      auditLogs: '++id, schoolId, timestamp, action',
      syncQueue: 'id, type, userId, schoolId, status, dependencyOrder, createdAt',
      fileOutbox: 'id, userId, schoolId, entityType, entityRecordId, status, createdAt',
      conflicts: 'id, schoolId, entity, recordId, status, createdAt',
      syncMeta: 'key, userId, schoolId',
      assignments: '++id, syncId, schoolId, classId, subject, teacherId, dueDate, version, updatedAt',
      assignmentSubmissions: '++id, syncId, schoolId, assignmentId, assignmentSyncId, studentId, classId, [assignmentId+studentId], version, updatedAt',
    }).upgrade(async (tx) => {
      // Safe upgrade: normalize existing syncQueue items without discarding outbox, and stamp version=1 if missing
      const queueTable = tx.table('syncQueue');
      await queueTable.toCollection().modify((item: any) => {
        if (!item.status) item.status = 'Pending';
        if (!item.deviceTime) item.deviceTime = item.createdAt || new Date().toISOString();
        if (typeof item.dependencyOrder !== 'number') item.dependencyOrder = 50;
      });
    });
  }
}

export const db = new SchoolDatabase();

let seedPromise: Promise<void> | null = null;

// Seed initial multi-school demo data ONLY on a brand-new empty device (skipped after tenant reset)
export function seedInitialData(): Promise<void> {
  if (localStorage.getItem('skip_demo_seed') === 'true') {
    return Promise.resolve();
  }
  if (seedPromise) return seedPromise;

  seedPromise = (async () => {
    try {
      await db.transaction(
        'rw',
        [
          db.schools,
          db.users,
          db.classes,
          db.students,
          db.fees,
          db.paymentProofs,
          db.notices,
          db.staff,
        ],
        async () => {
          const schoolCount = await db.schools.count();
          if (schoolCount > 0) return;

          const defaultSchoolId = 'comfort-academy';
          const sampleSchool: School = {
            id: defaultSchoolId,
            name: 'Comfort Academy',
            motto: 'Excellence, Integrity & Innovation',
            logo: '/pwa-512x512.png',
            phone: '+263 4 790 123',
            email: 'admin@comfortacademy.ac.zw',
            website: 'https://comfortacademy.ac.zw',
            level: 'Combined',
            ownership: 'Private',
            status: 'Approved',
            currency: 'USD',
            address: '14 Enterprise Road, Harare',
            schoolStartTime: '07:30',
            feePeriod: 'Term',
            standardFeeAmount: 450,
            createdAt: new Date().toISOString(),
          };

          const pendingSchool: School = {
            id: 'zambezi-high',
            name: 'Zambezi Valley High School',
            motto: 'Wisdom Through Discipline',
            logo: '/pwa-512x512.png',
            phone: '+263 213 2456',
            email: 'info@zambezivalley.edu',
            website: 'https://zambezivalley.edu',
            level: 'Secondary',
            ownership: 'Mission',
            status: 'Pending',
            currency: 'USD',
            address: 'Plot 4, Victoria Falls Road',
            schoolStartTime: '07:30',
            feePeriod: 'Term',
            standardFeeAmount: 450,
            createdAt: new Date().toISOString(),
          };

          await db.schools.bulkPut([sampleSchool, pendingSchool]);

          const adminUser: UserAccount = {
            id: 'usr-admin-1',
            schoolId: defaultSchoolId,
            username: 'admin',
            pinHash: '123456',
            mustChangePin: false,
            role: 'TenantAdmin',
            fullName: 'Dr. Evelyn Vance',
            email: 'admin@comfortacademy.ac.zw',
            phone: '+263 772 123 456',
          };

          const superAdmin: UserAccount = {
            id: 'usr-super-1',
            schoolId: defaultSchoolId,
            username: 'chris',
            pinHash: 'admin999',
            mustChangePin: false,
            role: 'PlatformOwner',
            fullName: 'Chris (Platform Owner)',
            email: 'chris@comfort-school-manager.sys',
            phone: '+263 712 000 000',
          };

          const bursarUser: UserAccount = {
            id: 'usr-bursar-1',
            schoolId: defaultSchoolId,
            username: 'bursar',
            pinHash: '123456',
            mustChangePin: false,
            role: 'Bursar',
            fullName: 'Mr. Tanaka Moyo',
            email: 'bursar@comfortacademy.ac.zw',
          };

          const teacherUser: UserAccount = {
            id: 'usr-teacher-1',
            schoolId: defaultSchoolId,
            username: 'teacher',
            pinHash: '123456',
            mustChangePin: false,
            role: 'Teacher',
            fullName: 'Mrs. Sarah Jenkins',
            email: 's.jenkins@comfortacademy.ac.zw',
          };

          const studentUser: UserAccount = {
            id: 'usr-student-1',
            schoolId: defaultSchoolId,
            username: 'student',
            pinHash: '123456',
            mustChangePin: false,
            role: 'Student',
            fullName: 'Alex Vance',
            linkedStudentIds: [1],
          };

          const parentUser: UserAccount = {
            id: 'usr-parent-1',
            schoolId: defaultSchoolId,
            username: 'parent',
            pinHash: '123456',
            mustChangePin: false,
            role: 'Parent',
            fullName: 'Mr. & Mrs. Vance',
            linkedStudentIds: [1],
          };

          await db.users.bulkPut([adminUser, superAdmin, bursarUser, teacherUser, studentUser, parentUser]);

          const classId1 = await db.classes.add({
            schoolId: defaultSchoolId,
            name: 'Form 1A',
            assignedTeacherName: 'Mrs. Sarah Jenkins',
            subjectTeachers: [
              { subject: 'Mathematics', teacherName: 'Mr. John Doe' },
              { subject: 'English', teacherName: 'Mrs. Sarah Jenkins' },
              { subject: 'Science', teacherName: 'Dr. Robert Smith' },
            ],
          });

          const classId2 = await db.classes.add({
            schoolId: defaultSchoolId,
            name: 'Form 4Science',
            assignedTeacherName: 'Dr. Robert Smith',
            subjectTeachers: [
              { subject: 'Mathematics', teacherName: 'Mr. John Doe' },
              { subject: 'Chemistry', teacherName: 'Dr. Robert Smith' },
              { subject: 'Physics', teacherName: 'Prof. Alan Turing' },
            ],
          });

          await db.users.update(teacherUser.id, { assignedClassIds: [classId1] });

          const studentIds = await db.students.bulkAdd(
            [
              {
                schoolId: defaultSchoolId,
                fullName: 'Alex Vance',
                dob: '2012-05-14',
                gender: 'Male',
                nationalId: 'STU-1001',
                physicalAddress: '12 Samora Machel Ave, Harare',
                guardianData: [{ name: 'David Vance', relation: 'Father', contact: '+263 773 456 789', address: '12 Samora Machel Ave' }],
                schoolData: {
                  classId: classId1,
                  assignedSubjects: ['Mathematics', 'English', 'Science'],
                  marks: { Mathematics: 88, English: 92, Science: 85 },
                },
              },
              {
                schoolId: defaultSchoolId,
                fullName: 'Chipo Moyo',
                dob: '2010-09-22',
                gender: 'Female',
                nationalId: 'STU-1002',
                physicalAddress: '45 Borrowdale Road, Harare',
                guardianData: [{ name: 'Grace Moyo', relation: 'Mother', contact: '+263 712 333 444', address: '45 Borrowdale Road' }],
                schoolData: {
                  classId: classId2,
                  assignedSubjects: ['Mathematics', 'Chemistry', 'Physics'],
                  marks: { Mathematics: 94, Chemistry: 91, Physics: 89 },
                },
              },
            ],
            { allKeys: true }
          );

          const firstStudentId = studentIds[0];
          const secondStudentId = studentIds[1];

          await db.users.update(studentUser.id, { linkedStudentIds: [firstStudentId] });
          await db.users.update(parentUser.id, { linkedStudentIds: [firstStudentId] });

          await db.fees.bulkAdd([
            {
              schoolId: defaultSchoolId,
              studentId: firstStudentId,
              studentName: 'Alex Vance',
              termOrMonth: 'Term 1 2026',
              amount: 450,
              expectedAmount: 450,
              paymentPeriod: 'Term',
              receiptNumber: 'REC-2026-001',
              date: '2026-01-10',
              status: 'Paid',
              recordedBy: 'Mr. Tanaka Moyo',
              recordedAt: '2026-01-10T09:15:00.000Z',
            },
            {
              schoolId: defaultSchoolId,
              studentId: secondStudentId,
              studentName: 'Chipo Moyo',
              termOrMonth: 'Term 1 2026',
              amount: 550,
              expectedAmount: 550,
              paymentPeriod: 'Term',
              receiptNumber: '',
              date: '2026-01-15',
              status: 'Unpaid',
            },
          ]);

          await db.paymentProofs.add({
            schoolId: defaultSchoolId,
            studentId: secondStudentId,
            studentName: 'Chipo Moyo',
            amount: 550,
            method: 'EcoCash',
            reference: 'ECO202601159982',
            status: 'Pending',
            date: '2026-01-16',
            submittedBy: 'Grace Moyo',
          });

          await db.notices.add({
            schoolId: defaultSchoolId,
            date: new Date().toISOString().split('T')[0],
            author: 'Dr. Evelyn Vance',
            title: 'Welcome to Term 1 2026',
            content: 'We welcome all parents, staff and pupils to the new academic term. Please ensure fee payments are up to date.',
            audience: 'All',
          });

          await db.staff.bulkAdd([
            { schoolId: defaultSchoolId, fullName: 'Dr. Evelyn Vance', title: 'Principal / Tenant Admin', contact: '+263 772 123 456', email: 'admin@comfortacademy.ac.zw', status: 'Active' },
            { schoolId: defaultSchoolId, fullName: 'Mr. Tanaka Moyo', title: 'Bursar', contact: '+263 773 987 654', email: 'bursar@comfortacademy.ac.zw', status: 'Active' },
            { schoolId: defaultSchoolId, fullName: 'Mrs. Sarah Jenkins', title: 'Teacher', contact: '+263 712 345 678', email: 's.jenkins@comfortacademy.ac.zw', status: 'Active' },
          ]);
        }
      );
    } catch (err) {
      seedPromise = null;
      throw err;
    }
  })();

  return seedPromise;
}

/**
 * Permanently wipe all other/previous schools, users, and operational records from IndexedDB,
 * keeping ONLY the currently active school and currently logged-in account.
 */
export async function wipeOtherSchoolsLocalData(keepSchoolId: string, keepUserId?: string): Promise<void> {
  localStorage.setItem('skip_demo_seed', 'true');

  // Remove settings localStorage keys for other schools
  const keysToRemove: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith('school_settings_') && k !== `school_settings_${keepSchoolId}`) {
      keysToRemove.push(k);
    }
  }
  keysToRemove.forEach((k) => localStorage.removeItem(k));

  await db.transaction(
    'rw',
    [
      db.schools,
      db.users,
      db.students,
      db.classes,
      db.fees,
      db.paymentProofs,
      db.notices,
      db.staff,
      db.attendance,
      db.calendarEvents,
      db.auditLogs,
      db.syncQueue,
      db.assignments,
      db.assignmentSubmissions,
    ],
    async () => {
      // Remove all other schools
      const allSchools = await db.schools.toArray();
      const otherSchoolIds = allSchools.filter((s) => s.id !== keepSchoolId).map((s) => s.id);
      if (otherSchoolIds.length > 0) await db.schools.bulkDelete(otherSchoolIds);

      // Remove all other users (keep only current logged-in user and any user belonging to keepSchoolId except seeded demo users)
      const allUsers = await db.users.toArray();
      const usersToRemove = allUsers
        .filter((u) => {
          if (keepUserId && u.id === keepUserId) return false;
          if (u.schoolId === keepSchoolId && !u.id.startsWith('usr-admin-') && !u.id.startsWith('usr-super-') && !u.id.startsWith('usr-bursar-') && !u.id.startsWith('usr-teacher-') && !u.id.startsWith('usr-student-') && !u.id.startsWith('usr-parent-')) {
            return false;
          }
          return true;
        })
        .map((u) => u.id);
      if (usersToRemove.length > 0) await db.users.bulkDelete(usersToRemove);

      const purgeOtherSchoolRows = async (table: Table<any, any>) => {
        const rows = await table.toArray();
        const idsToDelete = rows
          .filter((r) => (r.schoolId || '') !== keepSchoolId && r.id !== undefined)
          .map((r) => r.id);
        if (idsToDelete.length > 0) await table.bulkDelete(idsToDelete);
      };

      await purgeOtherSchoolRows(db.students);
      await purgeOtherSchoolRows(db.classes);
      await purgeOtherSchoolRows(db.fees);
      await purgeOtherSchoolRows(db.paymentProofs);
      await purgeOtherSchoolRows(db.notices);
      await purgeOtherSchoolRows(db.staff);
      await purgeOtherSchoolRows(db.attendance);
      await purgeOtherSchoolRows(db.calendarEvents);
      await purgeOtherSchoolRows(db.auditLogs);
      await purgeOtherSchoolRows(db.assignments);
      await purgeOtherSchoolRows(db.assignmentSubmissions);

      // Clear stale sync queue actions referencing removed schools
      const queue = await db.syncQueue.toArray();
      const staleQueueIds = queue
        .filter((q) => (q.schoolId || '') !== keepSchoolId)
        .map((q) => q.id);
      if (staleQueueIds.length > 0) await db.syncQueue.bulkDelete(staleQueueIds);

      await db.auditLogs.add({
        timestamp: new Date().toISOString(),
        actorId: keepUserId || 'system',
        actorName: 'Administrator',
        schoolId: keepSchoolId,
        action: 'TENANT_CLEAN_RESET',
        details: `Wiped all previous/demo schools and accounts locally. Retained only active school "${keepSchoolId}".`,
      });
    }
  );
}

/**
 * Idempotently ensure Student-role UserAccounts are linked bidirectionally to their
 * Student record in the same school. When a Student user has no valid linkedStudentIds:
 *   1. Match exact lowercase fullName in the school.
 *   2. Match a sole unlinked student assigned to Upper Six (Upper 6 / U6 / Form 6).
 *   3. Match the sole unlinked student if the school has only 1 student.
 */
export async function autoLinkStudentAccounts(schoolId?: string): Promise<number> {
  let linkedCount = 0;
  try {
    const allUsers = await db.users.toArray();
    const allStudents = await db.students.toArray();
    const allClasses = await db.classes.toArray();

    const classById = new Map<number, Class>();
    allClasses.forEach((c) => {
      if (c.id !== undefined) classById.set(c.id, c);
    });

    const studentById = new Map<number, Student>();
    allStudents.forEach((s) => {
      if (s.id !== undefined) studentById.set(s.id, s);
    });

    const normText = (v?: string) => (v || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const normCompact = (v?: string) => (v || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');

    const isUpperSixClassName = (name: string) => {
      const n = (name || '').toLowerCase();
      return (
        (n.includes('upper') && (n.includes('6') || n.includes('six'))) ||
        /\bu6\b/.test(n) ||
        /\bform\s*6\b/.test(n)
      );
    };

    const sameSchool = (a?: string, b?: string) =>
      !a || !b || a.trim().toLowerCase() === b.trim().toLowerCase();

    const claimedStudentIds = new Set<number>();
    const studentUsers = allUsers.filter(
      (u) => u.role === 'Student' && sameSchool(u.schoolId, schoolId)
    );

    // First pass: keep existing valid links synchronized bidirectionally
    for (const user of studentUsers) {
      const validIds = (user.linkedStudentIds || []).filter((id) => studentById.has(id));
      if (validIds.length > 0) {
        const primaryStudent = studentById.get(validIds[0])!;
        claimedStudentIds.add(primaryStudent.id!);
        const updates: Partial<Student> = {};
        if (primaryStudent.userId !== user.id) updates.userId = user.id;
        if (primaryStudent.username !== user.username) updates.username = user.username;
        if (!primaryStudent.schoolId && user.schoolId) updates.schoolId = user.schoolId;
        if (Object.keys(updates).length > 0) {
          await db.students.update(primaryStudent.id!, updates);
        }
        if (validIds.length !== (user.linkedStudentIds || []).length) {
          await db.users.update(user.id, { linkedStudentIds: validIds });
        }
      }
    }

    // Second pass: auto-link unlinked Student users to existing enrolled records, or auto-enroll them if brand new
    for (const user of studentUsers) {
      const validIds = (user.linkedStudentIds || []).filter((id) => studentById.has(id));
      if (validIds.length > 0) continue;

      const userSchoolId = user.schoolId || schoolId || 'comfort-academy';
      const schoolStudents = allStudents.filter(
        (s) => s.id !== undefined && sameSchool(s.schoolId, userSchoolId)
      );
      const unlinkedStudents = schoolStudents.filter(
        (s) => !claimedStudentIds.has(s.id!) && (!s.userId || s.userId === user.id)
      );

      let matched: Student | undefined;
      const targetUserId = user.id;
      const targetCompact = normCompact(user.username);
      const targetName = normText(user.fullName);

      // 1. Explicit userId match
      matched = schoolStudents.find((s) => s.userId && s.userId === targetUserId);

      // 2. Exact / compact username or nationalId match
      if (!matched && targetCompact) {
        matched = unlinkedStudents.find(
          (s) =>
            normCompact(s.username) === targetCompact ||
            normCompact(s.nationalId) === targetCompact
        );
      }

      // 3. Normalized full name match
      if (!matched && targetName) {
        matched = unlinkedStudents.find((s) => normText(s.fullName) === targetName);
      }

      // 4. Sole student in school fallback
      if (!matched && schoolStudents.length === 1 && unlinkedStudents.length === 1) {
        matched = unlinkedStudents[0];
      }

      // 5. Sole unlinked Upper Six student fallback
      if (!matched && unlinkedStudents.length > 0) {
        const upperSixCandidates = unlinkedStudents.filter((s) => {
          const cls = s.schoolData?.classId ? classById.get(s.schoolData.classId) : undefined;
          return cls ? isUpperSixClassName(cls.name) : false;
        });
        if (upperSixCandidates.length === 1) {
          matched = upperSixCandidates[0];
        }
      }

      if (matched?.id) {
        claimedStudentIds.add(matched.id);
        await db.transaction('rw', [db.users, db.students, db.auditLogs], async () => {
          await db.users.update(user.id, {
            linkedStudentIds: [matched!.id!],
            fullName: matched!.fullName,
          });
          await db.students.update(matched!.id!, {
            userId: user.id,
            username: user.username,
            schoolId: matched!.schoolId || userSchoolId,
            updatedAt: new Date().toISOString(),
          });
          await db.auditLogs.add({
            timestamp: new Date().toISOString(),
            actorId: 'system',
            actorName: 'System Auto-Link',
            schoolId: userSchoolId,
            action: 'STUDENT_ACCOUNT_LINKED',
            details: `Automatically linked student "${matched!.fullName}" (${matched!.nationalId}) with Student user "@${user.username}".`,
          });
        });
        linkedCount += 1;
      } else {
        // Brand-new Student Auth user with no enrolled record yet -> auto-enroll once so they appear in Students list & stats
        let maxNum = 0;
        for (const s of allStudents) {
          const m = s.nationalId?.match(/^STU-(\d+)$/i);
          if (m) {
            const n = parseInt(m[1], 10);
            if (n > maxNum) maxNum = n;
          }
        }
        const now = new Date().toISOString();
        const generatedCode = `STU-${String(maxNum + 1).padStart(5, '0')}`;
        const newStudent: Student = {
          schoolId: userSchoolId,
          userId: user.id,
          username: user.username,
          fullName: (user.fullName || user.username).trim(),
          dob: '',
          gender: 'Other',
          nationalId: generatedCode,
          physicalAddress: '',
          guardianData: [],
          schoolData: { assignedSubjects: [] },
          createdAt: now,
          updatedAt: now,
        };
        const createdId = await db.students.add(newStudent);
        const stored: Student = { ...newStudent, id: createdId };
        allStudents.push(stored);
        studentById.set(createdId, stored);
        claimedStudentIds.add(createdId);
        await db.users.update(user.id, { linkedStudentIds: [createdId] });
        await db.auditLogs.add({
          timestamp: now,
          actorId: 'system',
          actorName: 'System Auto-Enroll',
          schoolId: userSchoolId,
          action: 'STUDENT_AUTO_ENROLLED',
          details: `Auto-created student record "${newStudent.fullName}" (${generatedCode}) from Student login "@${user.username}".`,
        });
        linkedCount += 1;
      }
    }
  } catch (err) {
    console.error('autoLinkStudentAccounts error:', err);
  }
  return linkedCount;
}

/**
 * Automatically sync and deduplicate Staff-role accounts (Teacher, Bursar, HeadTeacher,
 * TenantAdmin, Admissions, etc.) and teachers referenced in Classes into `db.staff`.
 * Never creates duplicates when an admin created a staff record first and the staff
 * member later logs in with the same username, email, or full name.
 */
export async function autoLinkStaffAccounts(schoolId?: string): Promise<number> {
  let linkedCount = 0;
  try {
    const targetSchool = schoolId ? schoolId.toLowerCase() : '';
    const [allUsers, allStaff, allClasses] = await Promise.all([
      db.users.toArray(),
      db.staff.toArray(),
      db.classes.toArray(),
    ]);

    const scopedStaff = allStaff.filter(
      (s) => !targetSchool || (s.schoolId || 'comfort-academy').toLowerCase() === targetSchool
    );
    const scopedUsers = allUsers.filter(
      (u) =>
        isStaffRole(u.role) &&
        u.role !== 'PlatformOwner' &&
        (!targetSchool || (u.schoolId || 'comfort-academy').toLowerCase() === targetSchool)
    );
    const scopedClasses = allClasses.filter(
      (c) => !targetSchool || (c.schoolId || 'comfort-academy').toLowerCase() === targetSchool
    );

    const claimedStaffIds = new Set<number>();
    const now = new Date().toISOString();

    const findMatchingStaff = (params: {
      userId?: string;
      username?: string;
      email?: string;
      fullName?: string;
    }): Staff | undefined => {
      const uid = String(params.userId || '').trim();
      const uname = normalizeStaffCompact(params.username);
      const email = normalizeStaffText(params.email);
      const name = normalizeStaffText(params.fullName);

      return (
        (uid ? scopedStaff.find((s) => s.userId === uid) : undefined) ||
        (uname ? scopedStaff.find((s) => s.id !== undefined && !claimedStaffIds.has(s.id) && normalizeStaffCompact(s.username) === uname) : undefined) ||
        (email ? scopedStaff.find((s) => s.id !== undefined && !claimedStaffIds.has(s.id) && normalizeStaffText(s.email) === email) : undefined) ||
        (name ? scopedStaff.find((s) => s.id !== undefined && !claimedStaffIds.has(s.id) && normalizeStaffText(s.fullName) === name && (!s.userId || !uid || s.userId === uid)) : undefined)
      );
    };

    // 1. Link or auto-create a staff record for every staff-role Auth account (e.g. cmuchineripi)
    for (const user of scopedUsers) {
      const userSchoolId = user.schoolId || schoolId || 'comfort-academy';
      const existing = findMatchingStaff({
        userId: user.id,
        username: user.username,
        email: user.email,
        fullName: user.fullName,
      });

      if (existing && existing.id !== undefined) {
        claimedStaffIds.add(existing.id);
        const patch: Partial<Staff> = {};
        if (!existing.userId) patch.userId = user.id;
        if (!existing.username && user.username) patch.username = user.username;
        if (!existing.email && user.email) patch.email = user.email;
        if (!existing.contact && user.phone) patch.contact = user.phone;
        if (Object.keys(patch).length > 0) {
          patch.updatedAt = now;
          await db.staff.update(existing.id, patch);
          Object.assign(existing, patch);
          linkedCount += 1;
        }
      } else {
        const newStaff: Staff = {
          schoolId: userSchoolId,
          userId: user.id,
          username: user.username,
          fullName: user.fullName || user.username,
          title: mapUserRoleToStaffTitle(user.role),
          email: user.email || undefined,
          contact: user.phone || undefined,
          status: 'Active',
          updatedAt: now,
        };
        const createdId = await db.staff.add(newStaff);
        const stored: Staff = { ...newStaff, id: Number(createdId) };
        scopedStaff.push(stored);
        claimedStaffIds.add(Number(createdId));
        await db.auditLogs.add({
          timestamp: now,
          actorId: 'system',
          actorName: 'System Auto-Sync',
          schoolId: userSchoolId,
          action: 'STAFF_AUTO_SYNCED',
          details: `Synced staff account "${newStaff.fullName}" (@${user.username}, ${newStaff.title}) into Staff section.`,
        });
        linkedCount += 1;
      }
    }

    // 2. Also detect any teacher referenced by Classes (assignedTeacherName / subjectTeachers) missing from db.staff
    const teacherNames = new Set<string>();
    for (const cls of scopedClasses) {
      if (cls.assignedTeacherName?.trim()) teacherNames.add(cls.assignedTeacherName.trim());
      if (Array.isArray(cls.subjectTeachers)) {
        for (const st of cls.subjectTeachers) {
          if (st.teacherName?.trim()) teacherNames.add(st.teacherName.trim());
        }
      }
    }

    for (const tName of teacherNames) {
      const existing = findMatchingStaff({ username: tName, fullName: tName });
      if (existing) continue;
      const newStaff: Staff = {
        schoolId: schoolId || 'comfort-academy',
        fullName: tName,
        username: /^[a-z0-9._-]+$/i.test(tName) ? tName.toLowerCase() : undefined,
        title: 'Teacher',
        status: 'Active',
        updatedAt: now,
      };
      const createdId = await db.staff.add(newStaff);
      scopedStaff.push({ ...newStaff, id: Number(createdId) });
      linkedCount += 1;
    }
  } catch (err) {
    console.error('autoLinkStaffAccounts error:', err);
  }
  return linkedCount;
}

// Active session management helpers
export function getCurrentSession() {
  const sessionStr = localStorage.getItem('school_user_session');
  if (!sessionStr) return null;
  try {
    return JSON.parse(sessionStr);
  } catch {
    return null;
  }
}

export function setCurrentSession(session: any) {
  if (session) {
    localStorage.setItem('school_user_session', JSON.stringify(session));
  } else {
    localStorage.removeItem('school_user_session');
  }
}

export function getSettings(schoolId?: string) {
  const resolvedId = schoolId || getCurrentSession()?.schoolId || 'comfort-academy';
  const stored = localStorage.getItem(`school_settings_${resolvedId}`);
  if (stored) {
    try {
      const parsed = JSON.parse(stored);
      return {
        schoolStartTime: '07:30',
        feePeriod: 'Term',
        standardFeeAmount: 450,
        currency: 'USD',
        ...parsed,
        schoolId: resolvedId,
      };
    } catch {
      // fallback
    }
  }
  return {
    schoolId: resolvedId,
    schoolName: resolvedId === 'comfort-academy' ? 'Comfort Academy' : 'School Name',
    schoolLogo: '/pwa-512x512.png',
    schoolMotto: 'Excellence in Education',
    schoolContact: 'contact@school.edu',
    schoolPhone: '+263',
    schoolAddress: '',
    schoolWebsite: '',
    systemMode: 'Combined',
    themeColor: '#0056b3',
    currency: 'USD',
    schoolStartTime: '07:30',
    feePeriod: 'Term',
    standardFeeAmount: 450,
  };
}

export function saveSettings(settings: any) {
  const targetId = settings.schoolId || getCurrentSession()?.schoolId || 'comfort-academy';
  const normalized = { ...settings, schoolId: targetId };
  localStorage.setItem(`school_settings_${targetId}`, JSON.stringify(normalized));
  applyTheme(normalized.themeColor || '#0056b3');
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('comfort:settings-updated', { detail: normalized }));
  }
}

export function applyTheme(color: string) {
  document.documentElement.style.setProperty('--primary-color', color);
}

applyTheme(getSettings().themeColor);

const LOW_DATA_KEY = 'comfort_low_data_mode';

export function getLowDataMode(): boolean {
  try {
    return localStorage.getItem(LOW_DATA_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setLowDataMode(enabled: boolean): void {
  try {
    localStorage.setItem(LOW_DATA_KEY, enabled ? 'true' : 'false');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('comfort:low-data-changed', { detail: { enabled } }));
    }
  } catch {
    // ignore storage errors
  }
}

export async function getUnsentOutboxCountForUser(userId?: string): Promise<number> {
  try {
    const queue = await db.syncQueue.toArray();
    const files = await db.fileOutbox.toArray();
    const matchUser = (itemUser?: string) => !userId || !itemUser || itemUser === userId;
    const unsentQueue = queue.filter((q) => matchUser(q.userId) && q.status !== 'Synced').length;
    const unsentFiles = files.filter((f) => matchUser(f.userId) && f.status !== 'Synced').length;
    return unsentQueue + unsentFiles;
  } catch {
    return 0;
  }
}

/**
 * Purge cached read tables and sync cursors on logout or revoked access,
 * while strictly keeping unsent outbox items locked to their owning userId.
 */
export async function purgeUserReadCaches(userId?: string): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.schools,
      db.users,
      db.students,
      db.classes,
      db.fees,
      db.paymentProofs,
      db.notices,
      db.staff,
      db.attendance,
      db.calendarEvents,
      db.assignments,
      db.assignmentSubmissions,
      db.conflicts,
      db.syncMeta,
      db.syncQueue,
      db.fileOutbox,
    ],
    async () => {
      await Promise.all([
        db.schools.clear(),
        db.users.clear(),
        db.students.clear(),
        db.classes.clear(),
        db.fees.clear(),
        db.paymentProofs.clear(),
        db.notices.clear(),
        db.staff.clear(),
        db.attendance.clear(),
        db.calendarEvents.clear(),
        db.assignments.clear(),
        db.assignmentSubmissions.clear(),
        db.conflicts.clear(),
        db.syncMeta.clear(),
      ]);

      // Remove already-synced queue items and bind any orphaned unsent items to the exiting userId
      const queue = await db.syncQueue.toArray();
      const deleteIds = queue.filter((q) => q.status === 'Synced').map((q) => q.id);
      if (deleteIds.length > 0) await db.syncQueue.bulkDelete(deleteIds);
      if (userId) {
        const assignUser = queue.filter((q) => !q.userId && q.status !== 'Synced');
        for (const item of assignUser) {
          await db.syncQueue.update(item.id, { userId });
        }
      }

      const files = await db.fileOutbox.toArray();
      const syncedFileIds = files.filter((f) => f.status === 'Synced').map((f) => f.id);
      if (syncedFileIds.length > 0) await db.fileOutbox.bulkDelete(syncedFileIds);
    }
  );

  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (
        k &&
        (k.startsWith('comfort_cloud_cursor_') ||
          k.startsWith('comfort_sync_cursor_') ||
          k.startsWith('comfort_seq_cursor_'))
      ) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // ignore storage errors
  }
}

export async function getPartitionedSeqCursor(userId: string, schoolId: string): Promise<number> {
  const key = `${userId}:${schoolId.toLowerCase()}`;
  const rec = await db.syncMeta.get(key);
  if (rec && Number.isFinite(rec.lastSeqCursor)) return rec.lastSeqCursor;
  try {
    const raw = localStorage.getItem(`comfort_seq_cursor_${key}`);
    return raw ? Math.max(0, parseInt(raw, 10) || 0) : 0;
  } catch {
    return 0;
  }
}

export async function setPartitionedSeqCursor(
  userId: string,
  schoolId: string,
  seq: number,
  lastSyncedAt?: string
): Promise<void> {
  const key = `${userId}:${schoolId.toLowerCase()}`;
  await db.syncMeta.put({
    key,
    userId,
    schoolId,
    lastSeqCursor: seq,
    lastSyncedAt: lastSyncedAt || new Date().toISOString(),
  });
  try {
    localStorage.setItem(`comfort_seq_cursor_${key}`, String(seq));
  } catch {
    // ignore storage errors
  }
}

