-- =====================================================================
-- Comfort School Manager - Cloudflare D1 Safe Schema Repair & Alignment
-- File: migrations/0009_repair_and_sync_schema.sql
--
-- Purpose:
--   Safely ensures all 15 core tables and indexes expected by the live
--   Worker (workers/index.ts) exist with complete, aligned columns.
--   - 100% idempotent (safe to re-run; never drops existing data).
--   - Files are stored in D1 (content_base64 <= 750 KB; no R2 required).
--   - Classes, students, staff, fees, attendance, notices, calendar, and
--     governance records sync via cloud_sync_records + change_log.
--
-- Option A (Cloudflare CLI):
--   npx wrangler d1 execute comfort-school-manager --remote --file=migrations/0009_repair_and_sync_schema.sql
--
-- Option B (Cloudflare Dashboard -> D1 -> comfort-school-manager -> Console):
--   Paste and run this file in the Console.
--   Note: If your database was originally created with 0002_reset_schema.sql,
--   deploy the latest Worker first and hit /api/health so it safely migrates
--   legacy file_assets/assignments/assignment_submissions before indexes run.
-- =====================================================================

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

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 1 CHECK (must_change_password IN (0, 1)),
  is_platform_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_platform_owner IN (0, 1)),
  linked_student_ids_json TEXT,
  assigned_class_ids_json TEXT,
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

CREATE TABLE IF NOT EXISTS recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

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

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  class_id INTEGER NOT NULL,
  subject TEXT NOT NULL,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL,
  max_score REAL NOT NULL DEFAULT 100,
  teacher_id TEXT NOT NULL,
  teacher_name TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS assignment_submissions (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  assignment_sync_id TEXT NOT NULL,
  class_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  student_user_id TEXT,
  student_name TEXT NOT NULL,
  answer_text TEXT NOT NULL DEFAULT '',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  submitted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  device_time TEXT,
  server_time TEXT,
  is_late_offline INTEGER NOT NULL DEFAULT 0,
  score REAL,
  max_score REAL,
  grade TEXT,
  feedback TEXT,
  graded_by TEXT,
  graded_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  UNIQUE(school_id, assignment_sync_id, student_id)
);

CREATE TABLE IF NOT EXISTS cloud_sync_records (
  school_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  updated_by TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  device_time TEXT,
  server_time TEXT,
  PRIMARY KEY (school_id, table_name, record_id)
);

CREATE TABLE IF NOT EXISTS change_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  record_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  time TEXT NOT NULL,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS outbox_receipts (
  client_uuid TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  record_id TEXT,
  status TEXT NOT NULL,
  official_receipt_number TEXT,
  duplicate_warning TEXT,
  conflict_id TEXT,
  processed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS conflicts (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  record_id TEXT NOT NULL,
  client_uuid TEXT,
  base_version INTEGER,
  server_version INTEGER,
  incoming_payload TEXT NOT NULL,
  current_payload TEXT NOT NULL,
  submitted_by TEXT NOT NULL,
  submitted_by_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'ResolvedIncoming', 'ResolvedCurrent', 'Dismissed')),
  resolution_note TEXT,
  resolved_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS file_assets (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  r2_key TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  uploaded_by TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  content_base64 TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS payment_approvals (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('Approve', 'Verify', 'Reject', 'Reverse')),
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_auto ON users(username) WHERE username IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token_hash_auto ON user_sessions(token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_assignments_school_class_updated ON assignments(school_id, class_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_assignments_school_updated ON assignments(school_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_submissions_school_class_updated ON assignment_submissions(school_id, class_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_submissions_assignment_student ON assignment_submissions(assignment_sync_id, student_id);
CREATE INDEX IF NOT EXISTS idx_submissions_student_updated ON assignment_submissions(school_id, student_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_cloud_sync_delta ON cloud_sync_records(school_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_cloud_sync_table ON cloud_sync_records(school_id, table_name, updated_at);
CREATE INDEX IF NOT EXISTS idx_change_log_school_seq ON change_log(school_id, seq);
CREATE INDEX IF NOT EXISTS idx_outbox_receipts_user ON outbox_receipts(user_id, processed_at);
CREATE INDEX IF NOT EXISTS idx_conflicts_school_status ON conflicts(school_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_file_assets_school ON file_assets(school_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payment_approvals_payment ON payment_approvals(school_id, payment_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_school_time ON audit_logs(school_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, created_at DESC);
