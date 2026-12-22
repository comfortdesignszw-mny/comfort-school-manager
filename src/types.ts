export type SchoolLevel = 'ECD' | 'Primary' | 'Secondary' | 'Tertiary' | 'Combined';
export type SchoolOwnership = 'Government' | 'Council' | 'Mission' | 'Private' | 'Other';
export type SchoolStatus = 'Pending' | 'Approved' | 'Suspended';

export interface School {
  id: string;
  name: string;
  motto: string;
  logo: string;
  phone: string;
  email: string;
  website?: string;
  level: SchoolLevel;
  ownership: SchoolOwnership;
  status: SchoolStatus;
  currency: string;
  address: string;
  createdAt: string;
}

export type UserRole = 
  | 'PlatformOwner' 
  | 'TenantAdmin' 
  | 'HeadTeacher' 
  | 'Teacher' 
  | 'Bursar' 
  | 'Admissions' 
  | 'Student' 
  | 'Parent';

export interface UserAccount {
  id: string;
  schoolId?: string;
  username: string;
  pinHash: string;
  mustChangePin: boolean;
  role: UserRole;
  fullName: string;
  email?: string;
  phone?: string;
  linkedStudentIds?: number[];
  assignedClassIds?: number[];
}

export interface UserSession {
  userId: string;
  schoolId?: string;
  username: string;
  role: UserRole;
  fullName: string;
  token: string;
  expiresAt: number;
  authMode?: 'online' | 'offline';
  mustChangePin?: boolean;
  isPlatformOwner?: boolean;
}

export type SyncActionType =
  | 'register_school'
  | 'create_user'
  | 'reset_pin'
  | 'delete_user'
  | 'change_password'
  | 'update_school_status';

export interface SyncQueueItem {
  id: string;
  type: SyncActionType;
  schoolId?: string;
  payload: Record<string, unknown>;
  createdAt: string;
  attempts: number;
  lastError?: string;
}

export interface Guardian {
  name: string;
  relation: string;
  contact: string;
  address: string;
  userId?: string;
}

export interface Student {
  id?: number;
  schoolId?: string;
  profilePhoto?: string;
  fullName: string;
  dob: string;
  gender: 'Male' | 'Female' | 'Other';
  nationalId: string;
  physicalAddress: string;
  guardianData: Guardian[];
  schoolData: {
    classId?: number;
    assignedTeachers?: string[];
    assignedSubjects?: string[];
    marks?: { [subjectName: string]: number };
    attendanceStatus?: 'Present' | 'Absent' | 'Late';
  };
  createdAt?: string;
  updatedAt?: string;
}

export interface Class {
  id?: number;
  schoolId?: string;
  name: string;
  teacherId?: number;
  assignedTeacherName?: string;
  subjectTeachers?: { subject: string; teacherName: string }[];
  courses?: { code: string; title: string; lecturer: string; credits: number }[];
}

export interface FeeTransaction {
  id?: number;
  schoolId?: string;
  studentId: number;
  studentName: string;
  termOrMonth: string;
  amount: number;
  receiptNumber: string;
  date: string;
  status: 'Paid' | 'Unpaid' | 'Partial';
}

export interface PaymentProof {
  id?: number;
  schoolId?: string;
  studentId: number;
  studentName: string;
  amount: number;
  method: 'EcoCash' | 'BankTransfer' | 'Cash';
  reference: string;
  slipImage?: string;
  status: 'Pending' | 'Verified' | 'Rejected';
  rejectReason?: string;
  date: string;
  submittedBy: string;
  verifiedBy?: string;
}

export interface Notice {
  id?: number;
  schoolId?: string;
  date: string;
  author: string;
  title: string;
  content: string;
  audience: 'All' | 'Parents' | 'Teachers' | 'Students';
}

export interface Staff {
  id?: number;
  schoolId?: string;
  fullName: string;
  title: string; 
  contact?: string;
  email?: string;
  status: 'Active' | 'Inactive';
}

export interface Attendance {
  id?: number;
  schoolId?: string;
  date: string; 
  studentId: number;
  status: 'Present' | 'Absent' | 'Late';
}

export interface CalendarEvent {
  id?: number;
  schoolId?: string;
  title: string;
  date: string;
  type: 'exam' | 'event' | 'deadline';
}

export interface AuditLog {
  id?: number;
  timestamp: string;
  actorId: string;
  actorName: string;
  schoolId?: string;
  action: string;
  details: string;
}

export interface AppSettings {
  schoolId?: string;
  schoolName: string;
  schoolLogo: string;
  schoolMotto: string;
  schoolContact: string;
  schoolPhone: string;
  schoolAddress: string;
  systemMode: 'Primary' | 'Secondary' | 'Tertiary';
  themeColor: string;
  currency: string;
}
