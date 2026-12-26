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
  schoolStartTime?: string;
  feePeriod?: 'Term' | 'Month';
  standardFeeAmount?: number;
  campusId?: string;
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
  profilePhoto?: string;
  setupCompleted?: boolean;
  status?: 'Active' | 'Locked' | 'Disabled';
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
  mfaVerified?: boolean;
  linkedStudentIds?: number[];
  assignedClassIds?: number[];
}

export interface ActiveSessionInfo {
  id: string;
  activeSchoolId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  mfaVerified: boolean;
  createdAt: string;
  expiresAt: string;
  isCurrent?: boolean;
}

export type SyncActionType =
  | 'upsert_assignment'
  | 'delete_assignment'
  | 'submit_assignment_answer'
  | 'grade_assignment_submission'
  | 'sync_batch'
  | 'record_mutation';

export type SyncItemStatus = 'Pending' | 'Synced' | 'Failed' | 'Conflict';

export interface SyncQueueItem {
  id: string; // UUID actionId for server idempotency
  type: SyncActionType;
  userId?: string;
  schoolId?: string;
  entity?: string;
  recordId?: string;
  operation?: 'upsert' | 'delete';
  baseVersion?: number;
  deviceTime?: string;
  dependencyOrder?: number; // Lower runs first: classes(10), students(20), fees(30), paymentProofs(35), assignments(40), submissions(50)
  status?: SyncItemStatus;
  conflictId?: string;
  officialReceiptNumber?: string;
  duplicateWarning?: string;
  payload: Record<string, unknown>;
  createdAt: string;
  syncedAt?: string;
  attempts: number;
  lastError?: string;
}

export interface FileOutboxItem {
  id: string;
  userId: string;
  schoolId: string;
  entityType: 'assignment' | 'submission' | 'paymentProof' | 'payment_proof' | 'fees' | 'student_document';
  entityRecordId: string;
  entityId?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  blob: Blob;
  r2Key?: string;
  fileAssetId?: string;
  status: 'Pending' | 'Synced' | 'Failed';
  attempts: number;
  lastError?: string;
  createdAt: string;
  syncedAt?: string;
}

export interface ConflictRecord {
  id: string;
  schoolId: string;
  entity: string;
  recordId: string;
  baseVersion?: number;
  currentVersion?: number;
  incomingPayload: Record<string, unknown>;
  currentPayload: Record<string, unknown>;
  submittedBy: string;
  submittedByName: string;
  status: 'Open' | 'ResolvedIncoming' | 'ResolvedCurrent' | 'Dismissed';
  resolutionNote?: string;
  resolvedBy?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface SyncMetaRecord {
  key: string; // `${userId}:${schoolId}`
  userId: string;
  schoolId: string;
  lastSeqCursor: number;
  lastSyncedAt?: string;
}

export interface Guardian {
  name: string;
  relation: string;
  contact: string;
  address: string;
  userId?: string;
}

export type EnrolmentStatus =
  | 'Enquiry'
  | 'Applied'
  | 'Verified'
  | 'Enrolled'
  | 'Suspended'
  | 'Graduated'
  | 'Withdrawn';

export interface EnrolmentHistoryEntry {
  status: EnrolmentStatus;
  changedAt: string;
  changedBy: string;
  note?: string;
}

export interface StudentDocumentRef {
  id: string;
  label: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  uploadedBy: string;
  r2Key?: string;
  url?: string;
  fileAssetId?: string;
  pendingFileId?: string;
  pendingUpload?: boolean;
}

export interface HealthImmunisationEntry {
  id: string;
  type: 'allergy' | 'condition' | 'immunisation' | 'medication' | 'note';
  title: string;
  details: string;
  date?: string;
  recordedAt: string;
  recordedBy: string;
}

export interface Student {
  id?: number;
  schoolId?: string;
  campusId?: string;
  familyId?: string;
  enrolmentStatus?: EnrolmentStatus;
  enrolmentHistory?: EnrolmentHistoryEntry[];
  documents?: StudentDocumentRef[];
  healthNotes?: HealthImmunisationEntry[];
  userId?: string;
  username?: string;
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
  version?: number;
  syncStatus?: SyncItemStatus;
  createdAt?: string;
  updatedAt?: string;
}

export interface TimetableSlot {
  day: string;
  time: string;
  subject: string;
  teacherName?: string;
  room?: string;
  onlineUrl?: string;
}

export interface Class {
  id?: number;
  syncId?: string;
  schoolId?: string;
  campusId?: string;
  name: string;
  level?: string;
  academicYear?: string;
  teacherId?: number;
  classTeacherId?: string;
  assignedTeacherName?: string;
  subjectTeachers?: {
    subject: string;
    teacherName: string;
    teacherId?: string;
    teacherUsername?: string;
    periodLabel?: string;
  }[];
  courses?: { code: string; title: string; lecturer: string; credits: number }[];
  timetable?: TimetableSlot[];
  lmsUrl?: string;
  classPerformanceNote?: string;
  classPerformanceUpdatedAt?: string;
  classPerformanceUpdatedBy?: string;
  feeAmount?: number;
  status?: 'Active' | 'Archived';
  syncStatus?: SyncItemStatus;
  version?: number;
  createdBy?: string;
  updatedBy?: string;
  archivedAt?: string;
  archivedBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AssignmentAttachment {
  name: string;
  type: string;
  size: number;
  dataUrl?: string;
  r2Key?: string;
  url?: string;
  fileAssetId?: string;
  pendingFileId?: string;
}

export interface Assignment {
  id?: number;
  syncId?: string;
  schoolId?: string;
  classId: number;
  subject: string;
  title: string;
  instructions: string;
  dueDate: string;
  maxScore: number;
  teacherId: string;
  teacherName: string;
  lmsUrl?: string;
  attachments: AssignmentAttachment[];
  version?: number;
  syncStatus?: SyncItemStatus;
  createdAt: string;
  updatedAt?: string;
}

export interface AssignmentSubmission {
  id?: number;
  syncId?: string;
  schoolId?: string;
  assignmentId: number;
  assignmentSyncId?: string;
  studentId: number;
  studentUserId?: string;
  studentName: string;
  classId: number;
  answerText: string;
  attachments: AssignmentAttachment[];
  submittedAt: string;
  deviceTime?: string;
  serverTime?: string;
  isLateOffline?: boolean;
  score?: number;
  maxScore?: number;
  grade?: string;
  feedback?: string;
  gradedBy?: string;
  gradedAt?: string;
  version?: number;
  syncStatus?: SyncItemStatus;
  updatedAt?: string;
}

export interface FeeTransaction {
  id?: number;
  schoolId?: string;
  campusId?: string;
  studentId: number;
  studentName: string;
  termOrMonth: string;
  amount: number;
  expectedAmount?: number;
  paymentPeriod?: 'Term' | 'Month';
  paymentMethod?: 'Cash' | 'EcoCash' | 'BankTransfer' | 'Card' | 'Other';
  paymentReference?: string;
  referenceCode?: string;
  receiptNumber: string;
  provisionalReceiptNumber?: string;
  officialReceiptNumber?: string;
  isProvisional?: boolean;
  approvalStatus?: 'Pending' | 'Approved' | 'Rejected';
  verificationStatus?: 'Verified' | 'Unverified' | 'Pending' | 'Rejected';
  duplicateWarning?: string;
  slipR2Key?: string;
  slipPendingFileId?: string;
  date: string;
  status: 'Paid' | 'Unpaid' | 'Partial';
  recordedBy?: string;
  recordedById?: string;
  recordedAt?: string;
  deviceTime?: string;
  serverTime?: string;
  approvedBy?: string;
  approvedAt?: string;
  verifiedBy?: string;
  verifiedAt?: string;
  approvalReason?: string;
  reversalStatus?: 'None' | 'PendingApproval' | 'Reversed';
  reversalReason?: string;
  reversalRequestedBy?: string;
  reversalRequestedAt?: string;
  reversalApprovedBy?: string;
  reversalApprovedAt?: string;
  version?: number;
  syncStatus?: SyncItemStatus;
  updatedAt?: string;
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
  slipR2Key?: string;
  proofUrl?: string;
  pendingFileId?: string;
  slipPendingFileId?: string;
  slipFileName?: string;
  status: 'Pending' | 'Verified' | 'Approved' | 'Rejected';
  duplicateWarning?: string;
  rejectReason?: string;
  approvalReason?: string;
  officialReceiptNumber?: string;
  date: string;
  deviceTime?: string;
  serverTime?: string;
  submittedBy: string;
  submittedById?: string;
  submittedByUsername?: string;
  submittedByPhone?: string;
  submittedByEmail?: string;
  studentClassName?: string;
  termOrMonth?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  verifiedBy?: string;
  verifiedAt?: string;
  version?: number;
  syncStatus?: SyncItemStatus;
  updatedAt?: string;
}

export interface Notice {
  id?: number;
  schoolId?: string;
  campusId?: string;
  date: string;
  author: string;
  authorId?: string;
  title: string;
  content: string;
  audience: 'All' | 'Parents' | 'Teachers' | 'Students' | 'Bursar';
  category?: 'general' | 'fee_balance' | 'result' | 'deadline' | 'payment_proof';
  targetStudentIds?: number[];
  readBy?: string[];
  version?: number;
  syncStatus?: SyncItemStatus;
  updatedAt?: string;
}

export interface ScholarshipDiscount {
  studentId: number;
  studentName: string;
  percent: number;
  reason: string;
}

export interface FeeDiscountSettings {
  siblingDiscountPercent: number;
  termMultiplier?: number;
  scholarships: ScholarshipDiscount[];
}

export interface ParentTeacherBooking {
  id: string;
  schoolId: string;
  studentId: number;
  studentName: string;
  parentUserId: string;
  parentName: string;
  teacherName: string;
  date: string;
  timeSlot: string;
  topic: string;
  status: 'Requested' | 'Confirmed' | 'Declined' | 'Completed';
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Staff {
  id?: number;
  schoolId?: string;
  campusId?: string;
  userId?: string;
  username?: string;
  fullName: string;
  title: string;
  contact?: string;
  email?: string;
  physicalAddress?: string;
  address?: string;
  status: 'Active' | 'Inactive';
  version?: number;
  updatedAt?: string;
}

export interface AttendanceCorrectionEntry {
  changedAt: string;
  changedBy: string;
  previousStatus: 'Present' | 'Absent' | 'Late';
  newStatus: 'Present' | 'Absent' | 'Late';
  reason: string;
}

export interface Attendance {
  id?: number;
  schoolId?: string;
  campusId?: string;
  date: string;
  studentId: number;
  status: 'Present' | 'Absent' | 'Late';
  checkInTime?: string;
  termLabel?: string;
  markedBy?: string;
  deviceTime?: string;
  serverTime?: string;
  absenceAlertSentAt?: string;
  correctionHistory?: AttendanceCorrectionEntry[];
  version?: number;
  syncStatus?: SyncItemStatus;
  updatedAt?: string;
}

export interface CalendarEvent {
  id?: number;
  schoolId?: string;
  campusId?: string;
  title: string;
  date: string;
  type: 'exam' | 'event' | 'deadline' | 'holiday';
  isPublicHoliday?: boolean;
  version?: number;
  updatedAt?: string;
}

export interface AcademicTermConfig {
  id: 'term-1' | 'term-2' | 'term-3';
  name: string;
  academicYear: number;
  openingDate: string; // YYYY-MM-DD
  closingDate: string; // YYYY-MM-DD
  notes?: string;
}

export interface CdpaChecklistItem {
  id: string;
  label: string;
  category: 'DPO & Licensing' | 'Consent & Rights' | 'Security & Breach' | 'Retention & Transfers';
  reference: string;
  completed: boolean;
  owner?: string;
  notes?: string;
  updatedAt?: string;
}

export interface ConsentRecord {
  id: string;
  schoolId: string;
  campusId?: string;
  studentId?: number;
  learnerName: string;
  guardianName: string;
  purpose: 'Photos & Media' | 'Third-Party Sharing' | 'Digital Portal' | 'Excursions';
  status: 'Granted' | 'Withdrawn' | 'Pending';
  recordedAt: string;
  notes?: string;
}

export interface RetentionRule {
  id: string;
  recordCategory: string;
  retentionYears: number;
  legalBasis: string;
  disposalMethod: 'Archive then Purge' | 'Secure Delete' | 'Anonymise';
}

export interface AuditLog {
  id?: number;
  timestamp: string;
  actorId: string;
  actorName: string;
  schoolId?: string;
  action: string;
  entityType?: string;
  entityId?: string;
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
  schoolWebsite?: string;
  systemMode: 'Primary' | 'Secondary' | 'Tertiary' | 'Combined';
  themeColor: string;
  currency: string;
  schoolStartTime?: string;
  feePeriod?: 'Term' | 'Month';
  standardFeeAmount?: number;
  setupCompleted?: boolean;
}
