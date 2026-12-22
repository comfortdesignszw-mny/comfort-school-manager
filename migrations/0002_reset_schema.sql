-- =====================================================================
-- Comfort School Manager - Cloudflare D1 FULL SCHEMA RESET
-- File: migrations/0002_reset_schema.sql
-- WARNING: Permanently DROPS all 27 tables and recreates them fresh.
--          Run ONLY if you want to remove old tables/data and start clean.
--
-- Option A (Cloudflare CLI):
--   npx wrangler d1 execute comfort-school-manager --remote --file=migrations/0002_reset_schema.sql
--
-- Option B (Cloudflare Dashboard -> D1 -> comfort-school-manager -> Console):
--   Paste and run this file in the Console.
--   Tables are dropped in safe child-to-parent order so foreign keys will not block drops.
-- =====================================================================

PRAGMA foreign_keys = OFF;

DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS assignment_submissions;
DROP TABLE IF EXISTS assignments;
DROP TABLE IF EXISTS calendar_events;
DROP TABLE IF EXISTS notices;
DROP TABLE IF EXISTS payment_proofs;
DROP TABLE IF EXISTS fees;
DROP TABLE IF EXISTS fee_structures;
DROP TABLE IF EXISTS attendance;
DROP TABLE IF EXISTS student_marks;
DROP TABLE IF EXISTS student_subject_enrollments;
DROP TABLE IF EXISTS guardian_student_links;
DROP TABLE IF EXISTS guardians;
DROP TABLE IF EXISTS students;
DROP TABLE IF EXISTS class_courses;
DROP TABLE IF EXISTS class_subject_teachers;
DROP TABLE IF EXISTS subjects;
DROP TABLE IF EXISTS classes;
DROP TABLE IF EXISTS staff;
DROP TABLE IF EXISTS file_assets;
DROP TABLE IF EXISTS legal_acceptances;
DROP TABLE IF EXISTS recovery_codes;
DROP TABLE IF EXISTS user_sessions;
DROP TABLE IF EXISTS user_school_memberships;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS school_settings;
DROP TABLE IF EXISTS schools;

PRAGMA foreign_keys = ON;

-- 1. SCHOOLS (Tenants)
CREATE TABLE IF NOT EXISTS schools (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  motto TEXT NOT NULL DEFAULT '',
  logo_url TEXT,
  logo_file_key TEXT,
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  website TEXT,
  physical_address TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL CHECK (level IN ('ECD', 'Primary', 'Secondary', 'Tertiary', 'Combined')),
  ownership TEXT NOT NULL CHECK (ownership IN ('Government', 'Council', 'Mission', 'Private', 'Other')),
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected', 'Suspended')),
  currency_code TEXT NOT NULL DEFAULT 'USD',
  approved_at TEXT,
  approved_by TEXT,
  rejection_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_schools_status ON schools(status) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_schools_level ON schools(level) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_schools_name ON schools(name) WHERE deleted_at IS NULL;

-- 2. SCHOOL SETTINGS (Replaces localStorage per-school settings)
CREATE TABLE IF NOT EXISTS school_settings (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL UNIQUE,
  system_mode TEXT NOT NULL DEFAULT 'Combined' CHECK (system_mode IN ('ECD', 'Primary', 'Secondary', 'Tertiary', 'Combined')),
  theme_color TEXT NOT NULL DEFAULT '#0056b3',
  currency_code TEXT NOT NULL DEFAULT 'USD',
  grading_scale_json TEXT NOT NULL DEFAULT '[]',
  academic_year TEXT NOT NULL DEFAULT '2026',
  current_term TEXT NOT NULL DEFAULT 'Term 1',
  calendar_config_json TEXT NOT NULL DEFAULT '{}',
  public_contact_address TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
);

-- 3. USERS (Global identity - no public sign-up for staff, students, or parents)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 1 CHECK (must_change_password IN (0, 1)),
  is_platform_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_platform_owner IN (0, 1)),
  mfa_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mfa_enabled IN (0, 1)),
  mfa_secret_encrypted TEXT,
  email_verified_at TEXT,
  phone_verified_at TEXT,
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Locked', 'Disabled')),
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status) WHERE deleted_at IS NULL;

-- 4. USER SCHOOL MEMBERSHIPS (Multi-school & multi-role RBAC)
CREATE TABLE IF NOT EXISTS user_school_memberships (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN (
    'TenantAdmin',
    'HeadTeacher',
    'Teacher',
    'Bursar',
    'Admissions',
    'Student',
    'Parent'
  )),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, user_id, role),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memberships_school_user ON user_school_memberships(school_id, user_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_memberships_user ON user_school_memberships(user_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_memberships_school_role ON user_school_memberships(school_id, role) WHERE deleted_at IS NULL;

-- 5. USER SESSIONS (Server-authoritative active school_id lives here)
CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  active_school_id TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  mfa_verified INTEGER NOT NULL DEFAULT 0 CHECK (mfa_verified IN (0, 1)),
  ip_address TEXT,
  user_agent TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (active_school_id) REFERENCES schools(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON user_sessions(expires_at);

-- 6. RECOVERY CODES (Hashed one-time backup codes for admins / platform owner)
CREATE TABLE IF NOT EXISTS recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON recovery_codes(user_id);

-- 7. LEGAL ACCEPTANCES (Terms of Use & Privacy Policy / CDPA & SI 155 of 2024)
CREATE TABLE IF NOT EXISTS legal_acceptances (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  school_id TEXT,
  document_type TEXT NOT NULL CHECK (document_type IN ('terms_of_use', 'privacy_policy')),
  document_version TEXT NOT NULL,
  accepted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ip_address TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_legal_acceptances_user ON legal_acceptances(user_id, document_type);
CREATE INDEX IF NOT EXISTS idx_legal_acceptances_school ON legal_acceptances(school_id, document_type);

-- 8. FILE ASSETS (Pointers to compressed photos, payment slips, docs in R2)
CREATE TABLE IF NOT EXISTS file_assets (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL CHECK (category IN ('logo', 'student_photo', 'payment_slip', 'assignment', 'submission', 'document')),
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  is_compressed INTEGER NOT NULL DEFAULT 1 CHECK (is_compressed IN (0, 1)),
  uploaded_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (uploaded_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_file_assets_school_cat ON file_assets(school_id, category) WHERE deleted_at IS NULL;

-- 9. STAFF
CREATE TABLE IF NOT EXISTS staff (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  user_id TEXT,
  full_name TEXT NOT NULL,
  title TEXT NOT NULL,
  contact TEXT,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_staff_school_name ON staff(school_id, full_name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_staff_school_user ON staff(school_id, user_id) WHERE deleted_at IS NULL;

-- 10. CLASSES
CREATE TABLE IF NOT EXISTS classes (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  name TEXT NOT NULL,
  level TEXT,
  academic_year TEXT NOT NULL DEFAULT '2026',
  class_teacher_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, name, academic_year),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (class_teacher_id) REFERENCES staff(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_classes_school_name ON classes(school_id, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_classes_school_teacher ON classes(school_id, class_teacher_id) WHERE deleted_at IS NULL;

-- 11. SUBJECTS
CREATE TABLE IF NOT EXISTS subjects (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  code TEXT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, name),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_subjects_school_name ON subjects(school_id, name) WHERE deleted_at IS NULL;

-- 12. CLASS SUBJECT TEACHERS (ReBAC: which teacher teaches which subject in a class)
CREATE TABLE IF NOT EXISTS class_subject_teachers (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, class_id, subject_id, staff_id),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  FOREIGN KEY (subject_id) REFERENCES subjects(id) ON DELETE CASCADE,
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cst_school_class ON class_subject_teachers(school_id, class_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_cst_school_staff ON class_subject_teachers(school_id, staff_id) WHERE deleted_at IS NULL;

-- 13. CLASS COURSES (For Tertiary / College mode)
CREATE TABLE IF NOT EXISTS class_courses (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  lecturer_staff_id TEXT,
  lecturer_name TEXT,
  credits INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  FOREIGN KEY (lecturer_staff_id) REFERENCES staff(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_class_courses_school_class ON class_courses(school_id, class_id) WHERE deleted_at IS NULL;

-- 14. STUDENTS
CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  user_id TEXT,
  class_id TEXT,
  admission_number TEXT,
  full_name TEXT NOT NULL,
  dob TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('Male', 'Female', 'Other')),
  national_id TEXT NOT NULL,
  physical_address TEXT NOT NULL DEFAULT '',
  profile_photo_file_id TEXT,
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Transferred', 'Graduated', 'Withdrawn')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, national_id),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE SET NULL,
  FOREIGN KEY (profile_photo_file_id) REFERENCES file_assets(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_students_school_name ON students(school_id, full_name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_students_school_class ON students(school_id, class_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_students_school_user ON students(school_id, user_id) WHERE deleted_at IS NULL;

-- 15. GUARDIANS & GUARDIAN-STUDENT LINKS (ReBAC for Parent access)
CREATE TABLE IF NOT EXISTS guardians (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  user_id TEXT,
  full_name TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  email TEXT,
  physical_address TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_guardians_school_user ON guardians(school_id, user_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS guardian_student_links (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  guardian_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'Guardian',
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, guardian_id, student_id),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (guardian_id) REFERENCES guardians(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_gsl_school_guardian ON guardian_student_links(school_id, guardian_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_gsl_school_student ON guardian_student_links(school_id, student_id) WHERE deleted_at IS NULL;

-- 16. STUDENT SUBJECT ENROLLMENTS (Powers automatic per-class subject counts)
CREATE TABLE IF NOT EXISTS student_subject_enrollments (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  academic_year TEXT NOT NULL DEFAULT '2026',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, student_id, subject_id, academic_year),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  FOREIGN KEY (subject_id) REFERENCES subjects(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sse_school_class_subject ON student_subject_enrollments(school_id, class_id, subject_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sse_school_student ON student_subject_enrollments(school_id, student_id) WHERE deleted_at IS NULL;

-- 17. STUDENT MARKS & RESULTS (With Head Teacher approval workflow)
CREATE TABLE IF NOT EXISTS student_marks (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  term_label TEXT NOT NULL,
  assessment_name TEXT NOT NULL DEFAULT 'Final Exam',
  score REAL NOT NULL,
  max_score REAL NOT NULL DEFAULT 100,
  teacher_comment TEXT,
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Submitted', 'Approved')),
  recorded_by TEXT,
  approved_by TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, student_id, subject_id, term_label, assessment_name),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  FOREIGN KEY (subject_id) REFERENCES subjects(id) ON DELETE CASCADE,
  FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_marks_school_student_term ON student_marks(school_id, student_id, term_label) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_marks_school_class_subject ON student_marks(school_id, class_id, subject_id, term_label) WHERE deleted_at IS NULL;

-- 18. ATTENDANCE
CREATE TABLE IF NOT EXISTS attendance (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  class_id TEXT,
  attendance_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Present', 'Absent', 'Late', 'Excused')),
  notes TEXT,
  recorded_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, attendance_date, student_id),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE SET NULL,
  FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_attendance_school_date ON attendance(school_id, attendance_date) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_attendance_school_student ON attendance(school_id, student_id, attendance_date) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_attendance_school_status ON attendance(school_id, attendance_date, status) WHERE deleted_at IS NULL;

-- 19. FEE STRUCTURES (Per-school tuition schedules in integer minor units)
CREATE TABLE IF NOT EXISTS fee_structures (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  class_id TEXT,
  name TEXT NOT NULL,
  term_or_month TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency_code TEXT NOT NULL DEFAULT 'USD',
  due_date TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_fee_structures_school ON fee_structures(school_id, term_or_month) WHERE deleted_at IS NULL;

-- 20. FEE TRANSACTIONS (Money stored in integer minor units, e.g. $450.00 = 45000)
CREATE TABLE IF NOT EXISTS fees (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  term_or_month TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency_code TEXT NOT NULL DEFAULT 'USD',
  receipt_number TEXT,
  transaction_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Paid', 'Unpaid', 'Partial', 'Reversed')),
  reversal_reason TEXT,
  reversed_from_id TEXT,
  recorded_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE RESTRICT,
  FOREIGN KEY (reversed_from_id) REFERENCES fees(id) ON DELETE SET NULL,
  FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_fees_school_student ON fees(school_id, student_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_fees_school_term ON fees(school_id, term_or_month) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_fees_school_status_date ON fees(school_id, status, transaction_date) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_fees_school_receipt ON fees(school_id, receipt_number) WHERE receipt_number IS NOT NULL AND receipt_number != '' AND deleted_at IS NULL;

-- 21. PAYMENT PROOFS (Parents submit proofs; Bursar verifies/rejects)
CREATE TABLE IF NOT EXISTS payment_proofs (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  fee_id TEXT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency_code TEXT NOT NULL DEFAULT 'USD',
  method TEXT NOT NULL CHECK (method IN ('EcoCash', 'BankTransfer', 'Cash', 'OneMoney', 'InnBucks', 'Other')),
  reference TEXT NOT NULL,
  slip_file_id TEXT,
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Verified', 'Rejected')),
  reject_reason TEXT,
  payment_date TEXT NOT NULL,
  submitted_by_user_id TEXT,
  submitted_by_name TEXT NOT NULL,
  verified_by_user_id TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
  FOREIGN KEY (fee_id) REFERENCES fees(id) ON DELETE SET NULL,
  FOREIGN KEY (slip_file_id) REFERENCES file_assets(id) ON DELETE SET NULL,
  FOREIGN KEY (submitted_by_user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (verified_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_proofs_school_status ON payment_proofs(school_id, status, payment_date) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_payment_proofs_school_student ON payment_proofs(school_id, student_id) WHERE deleted_at IS NULL;

-- 22. NOTICEBOARD (Tenant-global read; Teacher, Bursar, HeadTeacher, TenantAdmin write)
CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  notice_date TEXT NOT NULL,
  author_user_id TEXT,
  author_name TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'All' CHECK (audience IN ('All', 'Parents', 'Teachers', 'Students')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (author_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_notices_school_date ON notices(school_id, notice_date DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_notices_school_audience ON notices(school_id, audience) WHERE deleted_at IS NULL;

-- 23. CALENDAR EVENTS
CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  title TEXT NOT NULL,
  event_date TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('exam', 'event', 'deadline', 'holiday')),
  description TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_calendar_school_date ON calendar_events(school_id, event_date) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_calendar_school_type ON calendar_events(school_id, type) WHERE deleted_at IS NULL;

-- 24. ASSIGNMENTS & SUBMISSIONS
CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  attachment_file_id TEXT,
  due_date TEXT NOT NULL,
  max_score REAL NOT NULL DEFAULT 100,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  FOREIGN KEY (subject_id) REFERENCES subjects(id) ON DELETE CASCADE,
  FOREIGN KEY (attachment_file_id) REFERENCES file_assets(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_assignments_school_class ON assignments(school_id, class_id, due_date) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS assignment_submissions (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  submission_text TEXT,
  submission_file_id TEXT,
  submitted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  score REAL,
  feedback TEXT,
  graded_by TEXT,
  graded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  UNIQUE (school_id, assignment_id, student_id),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE,
  FOREIGN KEY (assignment_id) REFERENCES assignments(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
  FOREIGN KEY (submission_file_id) REFERENCES file_assets(id) ON DELETE SET NULL,
  FOREIGN KEY (graded_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_submissions_school_assignment ON assignment_submissions(school_id, assignment_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_submissions_school_student ON assignment_submissions(school_id, student_id) WHERE deleted_at IS NULL;

-- 25. AUDIT LOGS (Immutable security & compliance log)
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  school_id TEXT,
  actor_id TEXT,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  details TEXT NOT NULL DEFAULT '',
  ip_address TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE SET NULL,
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_school_time ON audit_logs(school_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, created_at DESC);
