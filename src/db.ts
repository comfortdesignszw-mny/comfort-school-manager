import Dexie, { type Table } from 'dexie';
import type { Student, Class, FeeTransaction, Notice, Staff, Attendance, CalendarEvent, School, UserAccount, PaymentProof, AuditLog, SyncQueueItem } from './types';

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
  }
}

export const db = new SchoolDatabase();

let seedPromise: Promise<void> | null = null;

// Seed initial multi-school demo data on first launch (idempotent & concurrency-safe)
export function seedInitialData(): Promise<void> {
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
            createdAt: new Date().toISOString()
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
            createdAt: new Date().toISOString()
          };

          await db.schools.bulkPut([sampleSchool, pendingSchool]);

          // Seed default user accounts
          const adminUser: UserAccount = {
            id: 'usr-admin-1',
            schoolId: defaultSchoolId,
            username: 'admin',
            pinHash: '123456', // In production salted hash; demo 6-digit PIN
            mustChangePin: false,
            role: 'TenantAdmin',
            fullName: 'Dr. Evelyn Vance',
            email: 'admin@comfortacademy.ac.zw',
            phone: '+263 772 123 456'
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
            phone: '+263 712 000 000'
          };

          const bursarUser: UserAccount = {
            id: 'usr-bursar-1',
            schoolId: defaultSchoolId,
            username: 'bursar',
            pinHash: '123456',
            mustChangePin: false,
            role: 'Bursar',
            fullName: 'Mr. Tanaka Moyo',
            email: 'bursar@comfortacademy.ac.zw'
          };

          const teacherUser: UserAccount = {
            id: 'usr-teacher-1',
            schoolId: defaultSchoolId,
            username: 'teacher',
            pinHash: '123456',
            mustChangePin: false,
            role: 'Teacher',
            fullName: 'Mrs. Sarah Jenkins',
            email: 's.jenkins@comfortacademy.ac.zw'
          };

          const studentUser: UserAccount = {
            id: 'usr-student-1',
            schoolId: defaultSchoolId,
            username: 'student',
            pinHash: '123456',
            mustChangePin: false,
            role: 'Student',
            fullName: 'Alex Vance',
            linkedStudentIds: [1]
          };

          const parentUser: UserAccount = {
            id: 'usr-parent-1',
            schoolId: defaultSchoolId,
            username: 'parent',
            pinHash: '123456',
            mustChangePin: false,
            role: 'Parent',
            fullName: 'Mr. & Mrs. Vance',
            linkedStudentIds: [1]
          };

          await db.users.bulkPut([adminUser, superAdmin, bursarUser, teacherUser, studentUser, parentUser]);

          // Seed classes
          const classId1 = await db.classes.add({
            schoolId: defaultSchoolId,
            name: 'Form 1A',
            assignedTeacherName: 'Mrs. Sarah Jenkins',
            subjectTeachers: [
              { subject: 'Mathematics', teacherName: 'Mr. John Doe' },
              { subject: 'English', teacherName: 'Mrs. Sarah Jenkins' },
              { subject: 'Science', teacherName: 'Dr. Robert Smith' }
            ]
          });

          const classId2 = await db.classes.add({
            schoolId: defaultSchoolId,
            name: 'Form 4Science',
            assignedTeacherName: 'Dr. Robert Smith',
            subjectTeachers: [
              { subject: 'Mathematics', teacherName: 'Mr. John Doe' },
              { subject: 'Chemistry', teacherName: 'Dr. Robert Smith' },
              { subject: 'Physics', teacherName: 'Prof. Alan Turing' }
            ]
          });

          // Seed students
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
                  marks: { Mathematics: 88, English: 92, Science: 85 }
                }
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
                  marks: { Mathematics: 94, Chemistry: 91, Physics: 89 }
                }
              }
            ],
            { allKeys: true }
          );

          const firstStudentId = studentIds[0];
          const secondStudentId = studentIds[1];

          // Link seeded student & parent accounts to actual inserted IDs
          await db.users.update(studentUser.id, { linkedStudentIds: [firstStudentId] });
          await db.users.update(parentUser.id, { linkedStudentIds: [firstStudentId] });

          // Seed fees
          await db.fees.bulkAdd([
            {
              schoolId: defaultSchoolId,
              studentId: firstStudentId,
              studentName: 'Alex Vance',
              termOrMonth: 'Term 1 2026',
              amount: 450,
              receiptNumber: 'REC-2026-001',
              date: '2026-01-10',
              status: 'Paid'
            },
            {
              schoolId: defaultSchoolId,
              studentId: secondStudentId,
              studentName: 'Chipo Moyo',
              termOrMonth: 'Term 1 2026',
              amount: 550,
              receiptNumber: '',
              date: '2026-01-15',
              status: 'Unpaid'
            }
          ]);

          // Seed payment proofs
          await db.paymentProofs.add({
            schoolId: defaultSchoolId,
            studentId: secondStudentId,
            studentName: 'Chipo Moyo',
            amount: 550,
            method: 'EcoCash',
            reference: 'ECO202601159982',
            status: 'Pending',
            date: '2026-01-16',
            submittedBy: 'Grace Moyo'
          });

          // Seed notices
          await db.notices.add({
            schoolId: defaultSchoolId,
            date: new Date().toISOString().split('T')[0],
            author: 'Dr. Evelyn Vance',
            title: 'Welcome to Term 1 2026',
            content: 'We welcome all parents, staff and pupils to the new academic term. Please ensure fee payments are up to date.',
            audience: 'All'
          });

          // Seed staff
          await db.staff.bulkAdd([
            { schoolId: defaultSchoolId, fullName: 'Dr. Evelyn Vance', title: 'Principal / Tenant Admin', contact: '+263 772 123 456', email: 'admin@comfortacademy.ac.zw', status: 'Active' },
            { schoolId: defaultSchoolId, fullName: 'Mr. Tanaka Moyo', title: 'Bursar', contact: '+263 773 987 654', email: 'bursar@comfortacademy.ac.zw', status: 'Active' },
            { schoolId: defaultSchoolId, fullName: 'Mrs. Sarah Jenkins', title: 'Teacher', contact: '+263 712 345 678', email: 's.jenkins@comfortacademy.ac.zw', status: 'Active' }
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

export function getSettings(schoolId: string = 'comfort-academy') {
  const stored = localStorage.getItem(`school_settings_${schoolId}`);
  if (stored) {
    try {
      return JSON.parse(stored);
    } catch {
      // fallback
    }
  }
  return {
    schoolId,
    schoolName: schoolId === 'comfort-academy' ? 'Comfort Academy' : 'School Name',
    schoolLogo: '/pwa-512x512.png',
    schoolMotto: 'Excellence in Education',
    schoolContact: 'contact@school.edu',
    schoolPhone: '+1 234 567 890',
    schoolAddress: '123 Education Lane',
    systemMode: 'Combined',
    themeColor: '#0056b3',
    currency: 'USD'
  };
}

export function saveSettings(settings: any) {
  localStorage.setItem(`school_settings_${settings.schoolId || 'comfort-academy'}`, JSON.stringify(settings));
  applyTheme(settings.themeColor);
}

export function applyTheme(color: string) {
  document.documentElement.style.setProperty('--primary-color', color);
}

applyTheme(getSettings().themeColor);
