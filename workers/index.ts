import { GoogleGenAI } from "@google/genai";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  GEMINI_API_KEY?: string;
}

interface SessionRow {
  session_id: string;
  user_id: string;
  username: string;
  full_name: string;
  is_platform_owner: number;
  linked_student_ids_json?: string | null;
  assigned_class_ids_json?: string | null;
  active_school_id: string | null;
  mfa_verified: number;
  expires_at: string;
  revoked_at: string | null;
  role: string;
}

interface UserDbRow {
  id: string;
  username: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  password_hash: string;
  must_change_password: number;
  is_platform_owner: number;
  linked_student_ids_json?: string | null;
  status: string;
  school_id: string;
  role: string;
}

const INITIAL_OWNER_USERNAME = "owneradmin";
const PBKDF2_ITERATIONS = 100000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const WEAK_PINS = new Set([
  "000000", "111111", "222222", "333333", "444444", "555555",
  "666666", "777777", "888888", "999999", "123456", "654321",
]);

const STUDENT_LIST_ROLES = new Set([
  "PlatformOwner",
  "TenantAdmin",
  "HeadTeacher",
  "Teacher",
  "Bursar",
  "Admissions",
]);

const USER_MANAGER_ROLES = new Set([
  "TenantAdmin",
  "HeadTeacher",
  "PlatformOwner",
]);

const CLASS_WRITE_ROLES = new Set([
  "PlatformOwner",
  "TenantAdmin",
  "HeadTeacher",
  "Teacher",
  "Admissions",
]);

const EXTRA_SYNCED_ENTITIES = new Set([
  "feeDiscountSettings",
  "parentTeacherBookings",
  "academicTerms",
  "governanceRecords",
  "onboardingState",
]);

const ASSIGNABLE_ROLES = new Set([
  "TenantAdmin",
  "HeadTeacher",
  "Teacher",
  "Bursar",
  "Admissions",
  "Student",
  "Parent",
]);

function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "").replace(/^@+/, "");
}

function isOwnerAdminUsername(username: string): boolean {
  return normalizeUsername(username) === INITIAL_OWNER_USERNAME;
}

async function hasExistingPlatformOwner(db: D1Database): Promise<boolean> {
  const existing = await db
    .prepare(`SELECT id FROM users WHERE is_platform_owner = 1 AND deleted_at IS NULL LIMIT 1`)
    .first<{ id: string }>();
  return !!existing;
}

function nowIso(): string {
  return new Date().toISOString();
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array | null {
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function randomHex(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    key,
    256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(
    new Uint8Array(bits)
  )}`;
}

async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (typeof storedHash !== "string" || !storedHash.startsWith("pbkdf2$")) {
    return false;
  }
  const parts = storedHash.split("$");
  if (parts.length !== 4) return false;
  const iterations = parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations < 10000 || iterations > PBKDF2_ITERATIONS) {
    return false;
  }
  const salt = base64ToBytes(parts[2]);
  const expected = base64ToBytes(parts[3]);
  if (!salt || !expected || salt.length === 0 || expected.length === 0) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    expected.length * 8
  );
  return timingSafeEqualBytes(new Uint8Array(bits), expected);
}

function extractToken(request: Request): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : null;
  }

  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(";")) {
    const [rawKey, ...rawValue] = part.trim().split("=");
    if (rawKey === "session_token") {
      const value = rawValue.join("=").trim();
      return value.length > 0 ? decodeURIComponent(value) : null;
    }
  }

  return null;
}

function generateRecoveryCodes(): string[] {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 6 }, () => {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    let code = "";
    for (let i = 0; i < 8; i++) {
      if (i === 4) code += "-";
      code += chars[bytes[i] % chars.length];
    }
    return code;
  });
}

function slugifySchoolId(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return base || `school-${Date.now()}`;
}

async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

const CORE_AUTH_TABLES = [
  "schools",
  "school_settings",
  "users",
  "user_school_memberships",
  "user_sessions",
  "recovery_codes",
  "audit_logs",
  "classes",
  "assignments",
  "assignment_submissions",
  "cloud_sync_records",
  "change_log",
  "outbox_receipts",
  "conflicts",
  "file_assets",
  "payment_approvals",
];

const REQUIRED_COLUMNS: Record<string, Array<{ name: string; ddl: string }>> = {
  schools: [
    { name: "name", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "motto", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "logo_url", ddl: "TEXT" },
    { name: "logo_file_key", ddl: "TEXT" },
    { name: "phone", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "email", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "website", ddl: "TEXT" },
    { name: "physical_address", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "level", ddl: "TEXT NOT NULL DEFAULT 'Combined'" },
    { name: "ownership", ddl: "TEXT NOT NULL DEFAULT 'Private'" },
    { name: "status", ddl: "TEXT NOT NULL DEFAULT 'Pending'" },
    { name: "currency_code", ddl: "TEXT NOT NULL DEFAULT 'USD'" },
    { name: "approved_at", ddl: "TEXT" },
    { name: "approved_by", ddl: "TEXT" },
    { name: "rejection_reason", ddl: "TEXT" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "updated_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "version", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "deleted_at", ddl: "TEXT" },
  ],
  school_settings: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "system_mode", ddl: "TEXT NOT NULL DEFAULT 'Combined'" },
    { name: "theme_color", ddl: "TEXT NOT NULL DEFAULT '#0056b3'" },
    { name: "currency_code", ddl: "TEXT NOT NULL DEFAULT 'USD'" },
    { name: "grading_scale_json", ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: "academic_year", ddl: "TEXT NOT NULL DEFAULT '2026'" },
    { name: "current_term", ddl: "TEXT NOT NULL DEFAULT 'Term 1'" },
    { name: "calendar_config_json", ddl: "TEXT NOT NULL DEFAULT '{}'" },
    { name: "public_contact_address", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "updated_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "version", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "deleted_at", ddl: "TEXT" },
  ],
  users: [
    { name: "username", ddl: "TEXT" },
    { name: "full_name", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "email", ddl: "TEXT" },
    { name: "phone", ddl: "TEXT" },
    { name: "password_hash", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "must_change_password", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "is_platform_owner", ddl: "INTEGER NOT NULL DEFAULT 0" },
    { name: "linked_student_ids_json", ddl: "TEXT" },
    { name: "mfa_enabled", ddl: "INTEGER NOT NULL DEFAULT 0" },
    { name: "mfa_secret_encrypted", ddl: "TEXT" },
    { name: "assigned_class_ids_json", ddl: "TEXT" },
    { name: "email_verified_at", ddl: "TEXT" },
    { name: "phone_verified_at", ddl: "TEXT" },
    { name: "status", ddl: "TEXT NOT NULL DEFAULT 'Active'" },
    { name: "last_login_at", ddl: "TEXT" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "updated_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "version", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "deleted_at", ddl: "TEXT" },
  ],
  user_school_memberships: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "user_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "role", ddl: "TEXT NOT NULL DEFAULT 'Teacher'" },
    { name: "is_active", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "updated_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "version", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "deleted_at", ddl: "TEXT" },
  ],
  user_sessions: [
    { name: "user_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "active_school_id", ddl: "TEXT" },
    { name: "token_hash", ddl: "TEXT" },
    { name: "mfa_verified", ddl: "INTEGER NOT NULL DEFAULT 0" },
    { name: "ip_address", ddl: "TEXT" },
    { name: "user_agent", ddl: "TEXT" },
    { name: "expires_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "revoked_at", ddl: "TEXT" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
  ],
  recovery_codes: [
    { name: "user_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "code_hash", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "used_at", ddl: "TEXT" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
  ],
  audit_logs: [
    { name: "school_id", ddl: "TEXT" },
    { name: "actor_id", ddl: "TEXT" },
    { name: "actor_name", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "action", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "entity_type", ddl: "TEXT" },
    { name: "entity_id", ddl: "TEXT" },
    { name: "details", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "ip_address", ddl: "TEXT" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
  ],
  classes: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "class_num_id", ddl: "INTEGER" },
    { name: "name", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "level", ddl: "TEXT" },
    { name: "academic_year", ddl: "TEXT NOT NULL DEFAULT '2026'" },
    { name: "class_teacher_id", ddl: "TEXT" },
    { name: "legacy_teacher_num_id", ddl: "INTEGER" },
    { name: "assigned_teacher_name", ddl: "TEXT" },
    { name: "subject_teachers_json", ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: "courses_json", ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: "timetable_json", ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: "fee_amount", ddl: "REAL" },
    { name: "lms_url", ddl: "TEXT" },
    { name: "class_performance_note", ddl: "TEXT" },
    { name: "class_performance_updated_at", ddl: "TEXT" },
    { name: "class_performance_updated_by", ddl: "TEXT" },
    { name: "campus_id", ddl: "TEXT NOT NULL DEFAULT 'main'" },
    { name: "status", ddl: "TEXT NOT NULL DEFAULT 'Active'" },
    { name: "version", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "created_by", ddl: "TEXT" },
    { name: "updated_by", ddl: "TEXT" },
    { name: "archived_at", ddl: "TEXT" },
    { name: "archived_by", ddl: "TEXT" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "updated_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "deleted_at", ddl: "TEXT" },
  ],
  assignments: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "class_id", ddl: "INTEGER NOT NULL DEFAULT 0" },
    { name: "subject", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "title", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "instructions", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "due_date", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "max_score", ddl: "REAL NOT NULL DEFAULT 100" },
    { name: "teacher_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "teacher_name", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "attachments_json", ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: "version", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "updated_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "deleted_at", ddl: "TEXT" },
  ],
  assignment_submissions: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "assignment_sync_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "class_id", ddl: "INTEGER NOT NULL DEFAULT 0" },
    { name: "student_id", ddl: "INTEGER NOT NULL DEFAULT 0" },
    { name: "student_user_id", ddl: "TEXT" },
    { name: "student_name", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "answer_text", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "attachments_json", ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: "submitted_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "device_time", ddl: "TEXT" },
    { name: "server_time", ddl: "TEXT" },
    { name: "is_late_offline", ddl: "INTEGER NOT NULL DEFAULT 0" },
    { name: "score", ddl: "REAL" },
    { name: "max_score", ddl: "REAL" },
    { name: "grade", ddl: "TEXT" },
    { name: "feedback", ddl: "TEXT" },
    { name: "graded_by", ddl: "TEXT" },
    { name: "graded_at", ddl: "TEXT" },
    { name: "version", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "updated_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "deleted_at", ddl: "TEXT" },
  ],
  cloud_sync_records: [
    { name: "version", ddl: "INTEGER NOT NULL DEFAULT 1" },
    { name: "device_time", ddl: "TEXT" },
    { name: "server_time", ddl: "TEXT" },
  ],
  change_log: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "entity", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "record_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "operation", ddl: "TEXT NOT NULL DEFAULT 'upsert'" },
    { name: "time", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "updated_by", ddl: "TEXT" },
  ],
  outbox_receipts: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "user_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "entity", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "record_id", ddl: "TEXT" },
    { name: "status", ddl: "TEXT NOT NULL DEFAULT 'Synced'" },
    { name: "official_receipt_number", ddl: "TEXT" },
    { name: "duplicate_warning", ddl: "TEXT" },
    { name: "conflict_id", ddl: "TEXT" },
    { name: "processed_at", ddl: "TEXT NOT NULL DEFAULT ''" },
  ],
  conflicts: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "entity", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "record_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "client_uuid", ddl: "TEXT" },
    { name: "base_version", ddl: "INTEGER" },
    { name: "server_version", ddl: "INTEGER" },
    { name: "incoming_payload", ddl: "TEXT NOT NULL DEFAULT '{}'" },
    { name: "current_payload", ddl: "TEXT NOT NULL DEFAULT '{}'" },
    { name: "submitted_by", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "submitted_by_name", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "status", ddl: "TEXT NOT NULL DEFAULT 'Open'" },
    { name: "resolution_note", ddl: "TEXT" },
    { name: "resolved_by", ddl: "TEXT" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "resolved_at", ddl: "TEXT" },
  ],
  file_assets: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "r2_key", ddl: "TEXT" },
    { name: "file_name", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "mime_type", ddl: "TEXT NOT NULL DEFAULT 'application/octet-stream'" },
    { name: "size_bytes", ddl: "INTEGER NOT NULL DEFAULT 0" },
    { name: "uploaded_by", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "entity_type", ddl: "TEXT" },
    { name: "entity_id", ddl: "TEXT" },
    { name: "content_base64", ddl: "TEXT" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
  ],
  payment_approvals: [
    { name: "school_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "payment_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "action", ddl: "TEXT NOT NULL DEFAULT 'Approve'" },
    { name: "actor_id", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "actor_name", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "reason", ddl: "TEXT" },
    { name: "created_at", ddl: "TEXT NOT NULL DEFAULT ''" },
  ],
};

function isDuplicateColumnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  return /duplicate column name/i.test(msg);
}

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  return /no such table/i.test(msg);
}

const REQUIRED_INDEX_DEFINITIONS: Array<{ name: string; sql: string }> = [
  { name: "idx_users_username_auto", sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_auto ON users(username) WHERE username IS NOT NULL` },
  { name: "idx_sessions_token_hash_auto", sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token_hash_auto ON user_sessions(token_hash) WHERE token_hash IS NOT NULL` },
  { name: "idx_assignments_school_class_updated", sql: `CREATE INDEX IF NOT EXISTS idx_assignments_school_class_updated ON assignments(school_id, class_id, updated_at)` },
  { name: "idx_assignments_school_updated", sql: `CREATE INDEX IF NOT EXISTS idx_assignments_school_updated ON assignments(school_id, updated_at)` },
  { name: "idx_submissions_school_class_updated", sql: `CREATE INDEX IF NOT EXISTS idx_submissions_school_class_updated ON assignment_submissions(school_id, class_id, updated_at)` },
  { name: "idx_submissions_assignment_student", sql: `CREATE INDEX IF NOT EXISTS idx_submissions_assignment_student ON assignment_submissions(assignment_sync_id, student_id)` },
  { name: "idx_submissions_student_updated", sql: `CREATE INDEX IF NOT EXISTS idx_submissions_student_updated ON assignment_submissions(school_id, student_id, updated_at)` },
  { name: "idx_cloud_sync_delta", sql: `CREATE INDEX IF NOT EXISTS idx_cloud_sync_delta ON cloud_sync_records(school_id, updated_at)` },
  { name: "idx_cloud_sync_table", sql: `CREATE INDEX IF NOT EXISTS idx_cloud_sync_table ON cloud_sync_records(school_id, table_name, updated_at)` },
  { name: "idx_change_log_school_seq", sql: `CREATE INDEX IF NOT EXISTS idx_change_log_school_seq ON change_log(school_id, seq)` },
  { name: "idx_outbox_receipts_user", sql: `CREATE INDEX IF NOT EXISTS idx_outbox_receipts_user ON outbox_receipts(user_id, processed_at)` },
  { name: "idx_conflicts_school_status", sql: `CREATE INDEX IF NOT EXISTS idx_conflicts_school_status ON conflicts(school_id, status, created_at)` },
  { name: "idx_file_assets_school", sql: `CREATE INDEX IF NOT EXISTS idx_file_assets_school ON file_assets(school_id, created_at)` },
  { name: "idx_payment_approvals_payment", sql: `CREATE INDEX IF NOT EXISTS idx_payment_approvals_payment ON payment_approvals(school_id, payment_id, created_at)` },
  { name: "idx_audit_logs_school_time", sql: `CREATE INDEX IF NOT EXISTS idx_audit_logs_school_time ON audit_logs(school_id, created_at DESC)` },
  { name: "idx_audit_logs_action", sql: `CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action, created_at DESC)` },
  { name: "idx_classes_school_status", sql: `CREATE INDEX IF NOT EXISTS idx_classes_school_status ON classes(school_id, status, updated_at)` },
  { name: "idx_classes_school_num_id", sql: `CREATE INDEX IF NOT EXISTS idx_classes_school_num_id ON classes(school_id, class_num_id)` },
  { name: "idx_classes_school_name", sql: `CREATE INDEX IF NOT EXISTS idx_classes_school_name ON classes(school_id, name)` },
];

const CORE_CREATE_TABLE_SQL: Record<string, string> = {
  schools: `CREATE TABLE IF NOT EXISTS schools (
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
  )`,
  school_settings: `CREATE TABLE IF NOT EXISTS school_settings (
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
  )`,
  users: `CREATE TABLE IF NOT EXISTS users (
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
  )`,
  user_school_memberships: `CREATE TABLE IF NOT EXISTS user_school_memberships (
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
  )`,
  user_sessions: `CREATE TABLE IF NOT EXISTS user_sessions (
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
  )`,
  recovery_codes: `CREATE TABLE IF NOT EXISTS recovery_codes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  audit_logs: `CREATE TABLE IF NOT EXISTS audit_logs (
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
  )`,
  assignments: `CREATE TABLE IF NOT EXISTS assignments (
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
  )`,
  assignment_submissions: `CREATE TABLE IF NOT EXISTS assignment_submissions (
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
  )`,
  cloud_sync_records: `CREATE TABLE IF NOT EXISTS cloud_sync_records (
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
  )`,
  change_log: `CREATE TABLE IF NOT EXISTS change_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    school_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    record_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
    time TEXT NOT NULL,
    updated_by TEXT
  )`,
  outbox_receipts: `CREATE TABLE IF NOT EXISTS outbox_receipts (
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
  )`,
  conflicts: `CREATE TABLE IF NOT EXISTS conflicts (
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
  )`,
  file_assets: `CREATE TABLE IF NOT EXISTS file_assets (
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
  )`,
  payment_approvals: `CREATE TABLE IF NOT EXISTS payment_approvals (
    id TEXT PRIMARY KEY,
    school_id TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('Approve', 'Verify', 'Reject', 'Reverse')),
    actor_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  classes: `CREATE TABLE IF NOT EXISTS classes (
    id TEXT PRIMARY KEY,
    school_id TEXT NOT NULL,
    class_num_id INTEGER,
    name TEXT NOT NULL,
    level TEXT,
    academic_year TEXT NOT NULL DEFAULT '2026',
    class_teacher_id TEXT,
    legacy_teacher_num_id INTEGER,
    assigned_teacher_name TEXT,
    subject_teachers_json TEXT NOT NULL DEFAULT '[]',
    courses_json TEXT NOT NULL DEFAULT '[]',
    timetable_json TEXT NOT NULL DEFAULT '[]',
    fee_amount REAL,
    lms_url TEXT,
    class_performance_note TEXT,
    class_performance_updated_at TEXT,
    class_performance_updated_by TEXT,
    campus_id TEXT NOT NULL DEFAULT 'main',
    status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Archived')),
    version INTEGER NOT NULL DEFAULT 1,
    created_by TEXT,
    updated_by TEXT,
    archived_at TEXT,
    archived_by TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    deleted_at TEXT
  )`,
};

async function executeBatchChunked(
  db: D1Database,
  stmts: D1PreparedStatement[],
  chunkSize = 40
): Promise<void> {
  if (stmts.length === 0) return;
  for (let i = 0; i < stmts.length; i += chunkSize) {
    await db.batch(stmts.slice(i, i + chunkSize));
  }
}

interface StatusCheckSpec {
  table: "schools" | "users" | "conflicts" | "classes";
  allowedValues: string[];
  insertTrigger: string;
  updateTrigger: string;
  normalizeSql: string;
  insertTriggerSql: string;
  updateTriggerSql: string;
  ddlPattern: RegExp;
}

const STATUS_CHECK_SPECS: StatusCheckSpec[] = [
  {
    table: "schools",
    allowedValues: ["Pending", "Approved", "Rejected", "Suspended"],
    insertTrigger: "trg_schools_status_check_insert",
    updateTrigger: "trg_schools_status_check_update",
    ddlPattern: /CHECK\s*\(+\s*["`\[]?status["`\]]?\s+IN\s*\(/i,
    normalizeSql: `UPDATE schools SET status = CASE
      WHEN LOWER(COALESCE(status, '')) = 'approved' THEN 'Approved'
      WHEN LOWER(COALESCE(status, '')) = 'rejected' THEN 'Rejected'
      WHEN LOWER(COALESCE(status, '')) = 'suspended' THEN 'Suspended'
      ELSE 'Pending'
    END WHERE status IS NULL OR status NOT IN ('Pending', 'Approved', 'Rejected', 'Suspended')`,
    insertTriggerSql: `CREATE TRIGGER IF NOT EXISTS trg_schools_status_check_insert
      BEFORE INSERT ON schools
      FOR EACH ROW
      WHEN NEW.status IS NULL OR NEW.status NOT IN ('Pending', 'Approved', 'Rejected', 'Suspended')
      BEGIN
        SELECT RAISE(ABORT, 'CHECK constraint failed: schools.status');
      END`,
    updateTriggerSql: `CREATE TRIGGER IF NOT EXISTS trg_schools_status_check_update
      BEFORE UPDATE OF status ON schools
      FOR EACH ROW
      WHEN NEW.status IS NULL OR NEW.status NOT IN ('Pending', 'Approved', 'Rejected', 'Suspended')
      BEGIN
        SELECT RAISE(ABORT, 'CHECK constraint failed: schools.status');
      END`,
  },
  {
    table: "users",
    allowedValues: ["Active", "Locked", "Disabled"],
    insertTrigger: "trg_users_status_check_insert",
    updateTrigger: "trg_users_status_check_update",
    ddlPattern: /CHECK\s*\(+\s*["`\[]?status["`\]]?\s+IN\s*\(/i,
    normalizeSql: `UPDATE users SET status = CASE
      WHEN LOWER(COALESCE(status, '')) = 'active' THEN 'Active'
      WHEN LOWER(COALESCE(status, '')) = 'locked' THEN 'Locked'
      ELSE 'Disabled'
    END WHERE status IS NULL OR status NOT IN ('Active', 'Locked', 'Disabled')`,
    insertTriggerSql: `CREATE TRIGGER IF NOT EXISTS trg_users_status_check_insert
      BEFORE INSERT ON users
      FOR EACH ROW
      WHEN NEW.status IS NULL OR NEW.status NOT IN ('Active', 'Locked', 'Disabled')
      BEGIN
        SELECT RAISE(ABORT, 'CHECK constraint failed: users.status');
      END`,
    updateTriggerSql: `CREATE TRIGGER IF NOT EXISTS trg_users_status_check_update
      BEFORE UPDATE OF status ON users
      FOR EACH ROW
      WHEN NEW.status IS NULL OR NEW.status NOT IN ('Active', 'Locked', 'Disabled')
      BEGIN
        SELECT RAISE(ABORT, 'CHECK constraint failed: users.status');
      END`,
  },
  {
    table: "conflicts",
    allowedValues: ["Open", "ResolvedIncoming", "ResolvedCurrent", "Dismissed"],
    insertTrigger: "trg_conflicts_status_check_insert",
    updateTrigger: "trg_conflicts_status_check_update",
    ddlPattern: /CHECK\s*\(+\s*["`\[]?status["`\]]?\s+IN\s*\(/i,
    normalizeSql: `UPDATE conflicts SET status = CASE
      WHEN LOWER(COALESCE(status, '')) = 'resolvedincoming' THEN 'ResolvedIncoming'
      WHEN LOWER(COALESCE(status, '')) = 'resolvedcurrent' THEN 'ResolvedCurrent'
      WHEN LOWER(COALESCE(status, '')) = 'dismissed' THEN 'Dismissed'
      ELSE 'Open'
    END WHERE status IS NULL OR status NOT IN ('Open', 'ResolvedIncoming', 'ResolvedCurrent', 'Dismissed')`,
    insertTriggerSql: `CREATE TRIGGER IF NOT EXISTS trg_conflicts_status_check_insert
      BEFORE INSERT ON conflicts
      FOR EACH ROW
      WHEN NEW.status IS NULL OR NEW.status NOT IN ('Open', 'ResolvedIncoming', 'ResolvedCurrent', 'Dismissed')
      BEGIN
        SELECT RAISE(ABORT, 'CHECK constraint failed: conflicts.status');
      END`,
    updateTriggerSql: `CREATE TRIGGER IF NOT EXISTS trg_conflicts_status_check_update
      BEFORE UPDATE OF status ON conflicts
      FOR EACH ROW
      WHEN NEW.status IS NULL OR NEW.status NOT IN ('Open', 'ResolvedIncoming', 'ResolvedCurrent', 'Dismissed')
      BEGIN
        SELECT RAISE(ABORT, 'CHECK constraint failed: conflicts.status');
      END`,
  },
  {
    table: "classes",
    allowedValues: ["Active", "Archived"],
    insertTrigger: "trg_classes_status_check_insert",
    updateTrigger: "trg_classes_status_check_update",
    ddlPattern: /CHECK\s*\(+\s*["`\[]?status["`\]]?\s+IN\s*\(/i,
    normalizeSql: `UPDATE classes SET status = CASE
      WHEN deleted_at IS NOT NULL OR LOWER(COALESCE(status, '')) = 'archived' THEN 'Archived'
      ELSE 'Active'
    END WHERE status IS NULL OR status NOT IN ('Active', 'Archived')`,
    insertTriggerSql: `CREATE TRIGGER IF NOT EXISTS trg_classes_status_check_insert
      BEFORE INSERT ON classes
      FOR EACH ROW
      WHEN NEW.status IS NULL OR NEW.status NOT IN ('Active', 'Archived')
      BEGIN
        SELECT RAISE(ABORT, 'CHECK constraint failed: classes.status');
      END`,
    updateTriggerSql: `CREATE TRIGGER IF NOT EXISTS trg_classes_status_check_update
      BEFORE UPDATE OF status ON classes
      FOR EACH ROW
      WHEN NEW.status IS NULL OR NEW.status NOT IN ('Active', 'Archived')
      BEGIN
        SELECT RAISE(ABORT, 'CHECK constraint failed: classes.status');
      END`,
  },
];

function hasStatusCheckEnforcement(
  table: string,
  ddl: string,
  existingTriggers: Set<string>
): "ddl" | "trigger" | null {
  const spec = STATUS_CHECK_SPECS.find((s) => s.table === table);
  if (!spec) return null;
  if (spec.ddlPattern.test(ddl)) return "ddl";
  if (existingTriggers.has(spec.insertTrigger) && existingTriggers.has(spec.updateTrigger)) {
    return "trigger";
  }
  return null;
}

interface SchemaInspection {
  existingTables: Set<string>;
  existingIndexes: Set<string>;
  existingTriggers: Set<string>;
  tableCols: Map<string, Set<string>>;
  missingTables: string[];
  missingColumns: string[];
  missingIndexes: string[];
  missingStatusCheckTables: Array<"schools" | "users" | "conflicts" | "classes">;
  missingSubmissionUniqueIndex: boolean;
  hasLegacyOutbox: boolean;
  hasLegacyConflicts: boolean;
  hasLegacyFileAssets: boolean;
  hasLegacyAssignments: boolean;
  hasLegacySubmissions: boolean;
}

/**
 * Inspect entire D1 schema in at most 2 D1 calls total (sqlite_master + 1 batched PRAGMA table_info).
 * Keeps Cloudflare Workers well below per-invocation subrequest limits.
 */
async function inspectSchemaState(db: D1Database): Promise<SchemaInspection> {
  const masterRes = await db
    .prepare(`SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')`)
    .all<{ type: string; name: string; sql: string | null }>();

  const existingTables = new Set<string>();
  const existingIndexes = new Set<string>();
  const existingTriggers = new Set<string>();
  const tableSqlMap = new Map<string, string>();
  for (const row of masterRes.results || []) {
    if (row.type === "table") {
      existingTables.add(row.name);
      if (row.sql) tableSqlMap.set(row.name, row.sql);
    } else if (row.type === "index") {
      existingIndexes.add(row.name);
    } else if (row.type === "trigger") {
      existingTriggers.add(row.name);
    }
  }

  const missingTables = CORE_AUTH_TABLES.filter((t) => !existingTables.has(t));
  const tablesToInspect = Object.keys(REQUIRED_COLUMNS).filter((t) => existingTables.has(t));
  const tableCols = new Map<string, Set<string>>();

  if (tablesToInspect.length > 0) {
    const pragmaStmts = tablesToInspect.map((t) => db.prepare(`PRAGMA table_info(${t})`));
    const pragmaResults = await db.batch<{ name: string }>(pragmaStmts);
    for (let i = 0; i < tablesToInspect.length; i++) {
      const t = tablesToInspect[i];
      const rows = pragmaResults[i]?.results || [];
      tableCols.set(t, new Set(rows.map((c) => c.name.toLowerCase())));
    }
  }

  const outboxCols = tableCols.get("outbox_receipts");
  const conflictCols = tableCols.get("conflicts");
  const fileCols = tableCols.get("file_assets");
  const asgCols = tableCols.get("assignments");
  const subCols = tableCols.get("assignment_submissions");

  const hasLegacyOutbox = !!outboxCols && outboxCols.size > 0 && !outboxCols.has("client_uuid");
  const hasLegacyConflicts = !!conflictCols && conflictCols.size > 0 && !conflictCols.has("server_version");
  const hasLegacyFileAssets = !!fileCols && fileCols.size > 0 && !fileCols.has("r2_key");
  const hasLegacyAssignments =
    !!asgCols &&
    asgCols.size > 0 &&
    (asgCols.has("subject_id") ||
      asgCols.has("created_by") ||
      !asgCols.has("subject") ||
      !asgCols.has("teacher_id") ||
      !asgCols.has("teacher_name"));
  const hasLegacySubmissions =
    !!subCols &&
    subCols.size > 0 &&
    (subCols.has("assignment_id") ||
      subCols.has("submission_text") ||
      !subCols.has("assignment_sync_id") ||
      !subCols.has("answer_text") ||
      !subCols.has("class_id"));

  const missingColumns: string[] = [];
  for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
    const existing = tableCols.get(table);
    if (!existing || existing.size === 0) continue;
    for (const col of cols) {
      if (!existing.has(col.name.toLowerCase())) {
        missingColumns.push(`${table}.${col.name}`);
      }
    }
  }

  const missingIndexes = REQUIRED_INDEX_DEFINITIONS.filter((idx) => !existingIndexes.has(idx.name)).map(
    (idx) => idx.name
  );

  const missingStatusCheckTables = STATUS_CHECK_SPECS.filter((spec) => {
    if (!existingTables.has(spec.table)) return false;
    const cols = tableCols.get(spec.table);
    if (!cols || !cols.has("status")) return false;
    return hasStatusCheckEnforcement(spec.table, tableSqlMap.get(spec.table) || "", existingTriggers) === null;
  }).map((spec) => spec.table);

  // Guard ON CONFLICT(school_id, assignment_sync_id, student_id) on assignment_submissions
  const subDdl = tableSqlMap.get("assignment_submissions") || "";
  const hasSubUniqueDdl = /UNIQUE\s*\(\s*["`\[]?school_id["`\]]?\s*,\s*["`\[]?assignment_sync_id["`\]]?\s*,\s*["`\[]?student_id["`\]]?\s*\)/i.test(subDdl);
  const missingSubmissionUniqueIndex =
    existingTables.has("assignment_submissions") &&
    !hasLegacySubmissions &&
    !hasSubUniqueDdl &&
    !existingIndexes.has("idx_submissions_unique_triplet");

  return {
    existingTables,
    existingIndexes,
    existingTriggers,
    tableCols,
    missingTables,
    missingColumns,
    missingIndexes,
    missingStatusCheckTables,
    missingSubmissionUniqueIndex,
    hasLegacyOutbox,
    hasLegacyConflicts,
    hasLegacyFileAssets,
    hasLegacyAssignments,
    hasLegacySubmissions,
  };
}

interface ExpectedForeignKeySpec {
  from: string;
  refTable: string;
  refColumn: string;
}

interface ExpectedConstraintSpec {
  kind: "unique" | "check";
  label: string;
  pattern: RegExp;
  uniqueCols?: string[];
}

interface ExpectedTableModelSpec {
  pkColumns: string[];
  requiredColumns: string[];
  expectedForeignKeys: ExpectedForeignKeySpec[];
  expectedConstraints: ExpectedConstraintSpec[];
}

const EXPECTED_INDEX_SPECS: Array<{
  name: string;
  table: string;
  unique: boolean;
  columns: string[];
}> = [
  { name: "idx_users_username_auto", table: "users", unique: true, columns: ["username"] },
  { name: "idx_sessions_token_hash_auto", table: "user_sessions", unique: true, columns: ["token_hash"] },
  { name: "idx_assignments_school_class_updated", table: "assignments", unique: false, columns: ["school_id", "class_id", "updated_at"] },
  { name: "idx_assignments_school_updated", table: "assignments", unique: false, columns: ["school_id", "updated_at"] },
  { name: "idx_submissions_school_class_updated", table: "assignment_submissions", unique: false, columns: ["school_id", "class_id", "updated_at"] },
  { name: "idx_submissions_assignment_student", table: "assignment_submissions", unique: false, columns: ["assignment_sync_id", "student_id"] },
  { name: "idx_submissions_student_updated", table: "assignment_submissions", unique: false, columns: ["school_id", "student_id", "updated_at"] },
  { name: "idx_cloud_sync_delta", table: "cloud_sync_records", unique: false, columns: ["school_id", "updated_at"] },
  { name: "idx_cloud_sync_table", table: "cloud_sync_records", unique: false, columns: ["school_id", "table_name", "updated_at"] },
  { name: "idx_change_log_school_seq", table: "change_log", unique: false, columns: ["school_id", "seq"] },
  { name: "idx_outbox_receipts_user", table: "outbox_receipts", unique: false, columns: ["user_id", "processed_at"] },
  { name: "idx_conflicts_school_status", table: "conflicts", unique: false, columns: ["school_id", "status", "created_at"] },
  { name: "idx_file_assets_school", table: "file_assets", unique: false, columns: ["school_id", "created_at"] },
  { name: "idx_payment_approvals_payment", table: "payment_approvals", unique: false, columns: ["school_id", "payment_id", "created_at"] },
  { name: "idx_audit_logs_school_time", table: "audit_logs", unique: false, columns: ["school_id", "created_at"] },
  { name: "idx_audit_logs_action", table: "audit_logs", unique: false, columns: ["action", "created_at"] },
  { name: "idx_classes_school_status", table: "classes", unique: false, columns: ["school_id", "status", "updated_at"] },
  { name: "idx_classes_school_num_id", table: "classes", unique: false, columns: ["school_id", "class_num_id"] },
  { name: "idx_classes_school_name", table: "classes", unique: false, columns: ["school_id", "name"] },
];

const EXPECTED_MODEL_SPECS: Record<string, ExpectedTableModelSpec> = {
  schools: {
    pkColumns: ["id"],
    requiredColumns: ["id", "name", "level", "ownership", "status", "currency_code", "version"],
    expectedForeignKeys: [],
    expectedConstraints: [
      { kind: "check", label: "level CHECK", pattern: /CHECK\s*\(+\s*["`\[]?level["`\]]?\s+IN\s*\(/i },
      { kind: "check", label: "ownership CHECK", pattern: /CHECK\s*\(+\s*["`\[]?ownership["`\]]?\s+IN\s*\(/i },
      { kind: "check", label: "status CHECK", pattern: /CHECK\s*\(+\s*["`\[]?status["`\]]?\s+IN\s*\(/i },
    ],
  },
  school_settings: {
    pkColumns: ["id"],
    requiredColumns: ["id", "school_id", "system_mode", "currency_code", "academic_year", "current_term", "calendar_config_json"],
    expectedForeignKeys: [{ from: "school_id", refTable: "schools", refColumn: "id" }],
    expectedConstraints: [
      { kind: "unique", label: "UNIQUE(school_id)", pattern: /school_id\s+TEXT[^,]*UNIQUE/i, uniqueCols: ["school_id"] },
      { kind: "check", label: "system_mode CHECK", pattern: /CHECK\s*\(+\s*["`\[]?system_mode["`\]]?\s+IN\s*\(/i },
    ],
  },
  users: {
    pkColumns: ["id"],
    requiredColumns: ["id", "username", "full_name", "password_hash", "status", "is_platform_owner", "linked_student_ids_json", "assigned_class_ids_json"],
    expectedForeignKeys: [],
    expectedConstraints: [
      { kind: "unique", label: "UNIQUE(username)", pattern: /username\s+TEXT[^,]*UNIQUE/i, uniqueCols: ["username"] },
      { kind: "check", label: "status CHECK", pattern: /CHECK\s*\(+\s*["`\[]?status["`\]]?\s+IN\s*\(/i },
    ],
  },
  user_school_memberships: {
    pkColumns: ["id"],
    requiredColumns: ["id", "school_id", "user_id", "role", "is_active"],
    expectedForeignKeys: [
      { from: "school_id", refTable: "schools", refColumn: "id" },
      { from: "user_id", refTable: "users", refColumn: "id" },
    ],
    expectedConstraints: [
      { kind: "unique", label: "UNIQUE(school_id, user_id, role)", pattern: /UNIQUE\s*\(\s*school_id\s*,\s*user_id\s*,\s*role\s*\)/i, uniqueCols: ["school_id", "user_id", "role"] },
      { kind: "check", label: "role CHECK", pattern: /CHECK\s*\(+\s*["`\[]?role["`\]]?\s+IN\s*\(/i },
    ],
  },
  user_sessions: {
    pkColumns: ["id"],
    requiredColumns: ["id", "user_id", "active_school_id", "token_hash", "expires_at", "revoked_at"],
    expectedForeignKeys: [
      { from: "user_id", refTable: "users", refColumn: "id" },
      { from: "active_school_id", refTable: "schools", refColumn: "id" },
    ],
    expectedConstraints: [
      { kind: "unique", label: "UNIQUE(token_hash)", pattern: /token_hash\s+TEXT[^,]*UNIQUE/i, uniqueCols: ["token_hash"] },
    ],
  },
  recovery_codes: {
    pkColumns: ["id"],
    requiredColumns: ["id", "user_id", "code_hash", "used_at"],
    expectedForeignKeys: [{ from: "user_id", refTable: "users", refColumn: "id" }],
    expectedConstraints: [],
  },
  audit_logs: {
    pkColumns: ["id"],
    requiredColumns: ["id", "school_id", "actor_id", "actor_name", "action", "created_at"],
    expectedForeignKeys: [
      { from: "school_id", refTable: "schools", refColumn: "id" },
      { from: "actor_id", refTable: "users", refColumn: "id" },
    ],
    expectedConstraints: [],
  },
  classes: {
    pkColumns: ["id"],
    requiredColumns: ["id", "school_id", "class_num_id", "name", "status", "version", "updated_at"],
    expectedForeignKeys: [],
    expectedConstraints: [
      { kind: "check", label: "status CHECK", pattern: /CHECK\s*\(+\s*["`\[]?status["`\]]?\s+IN\s*\(/i },
    ],
  },
  assignments: {
    pkColumns: ["id"],
    requiredColumns: ["id", "school_id", "class_id", "subject", "title", "due_date", "teacher_id", "teacher_name", "version"],
    expectedForeignKeys: [],
    expectedConstraints: [],
  },
  assignment_submissions: {
    pkColumns: ["id"],
    requiredColumns: ["id", "school_id", "assignment_sync_id", "class_id", "student_id", "answer_text", "device_time", "server_time", "is_late_offline", "version"],
    expectedForeignKeys: [],
    expectedConstraints: [
      {
        kind: "unique",
        label: "UNIQUE(school_id, assignment_sync_id, student_id)",
        pattern: /UNIQUE\s*\(\s*school_id\s*,\s*assignment_sync_id\s*,\s*student_id\s*\)/i,
        uniqueCols: ["school_id", "assignment_sync_id", "student_id"],
      },
    ],
  },
  cloud_sync_records: {
    pkColumns: ["school_id", "table_name", "record_id"],
    requiredColumns: ["school_id", "table_name", "record_id", "payload", "updated_at", "version", "device_time", "server_time"],
    expectedForeignKeys: [],
    expectedConstraints: [],
  },
  change_log: {
    pkColumns: ["seq"],
    requiredColumns: ["seq", "school_id", "entity", "record_id", "operation", "time"],
    expectedForeignKeys: [],
    expectedConstraints: [
      { kind: "check", label: "operation CHECK", pattern: /CHECK\s*\(+\s*["`\[]?operation["`\]]?\s+IN\s*\(/i },
    ],
  },
  outbox_receipts: {
    pkColumns: ["client_uuid"],
    requiredColumns: ["client_uuid", "school_id", "user_id", "entity", "status", "processed_at"],
    expectedForeignKeys: [],
    expectedConstraints: [],
  },
  conflicts: {
    pkColumns: ["id"],
    requiredColumns: ["id", "school_id", "entity", "record_id", "base_version", "server_version", "incoming_payload", "current_payload", "status"],
    expectedForeignKeys: [],
    expectedConstraints: [
      { kind: "check", label: "status CHECK", pattern: /CHECK\s*\(+\s*["`\[]?status["`\]]?\s+IN\s*\(/i },
    ],
  },
  file_assets: {
    pkColumns: ["id"],
    requiredColumns: ["id", "school_id", "r2_key", "file_name", "mime_type", "size_bytes", "content_base64"],
    expectedForeignKeys: [],
    expectedConstraints: [
      { kind: "unique", label: "UNIQUE(r2_key)", pattern: /r2_key\s+TEXT[^,]*UNIQUE/i, uniqueCols: ["r2_key"] },
    ],
  },
  payment_approvals: {
    pkColumns: ["id"],
    requiredColumns: ["id", "school_id", "payment_id", "action", "actor_id", "actor_name", "created_at"],
    expectedForeignKeys: [],
    expectedConstraints: [
      { kind: "check", label: "action CHECK", pattern: /CHECK\s*\(+\s*["`\[]?action["`\]]?\s+IN\s*\(/i },
    ],
  },
};

function arraysEqualLower(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].toLowerCase() !== b[i].toLowerCase()) return false;
  }
  return true;
}

/**
 * Deep, read-only D1 schema validation diagnostic executed in <= 6 D1 calls.
 * Inspects tables, columns, legacy drift, primary/unique/check/NOT NULL constraints,
 * foreign keys (+ live orphan references), and required indexes without exposing row data.
 */
async function runDeepSchemaDiagnostics(db: D1Database) {
  const startedAt = Date.now();
  let d1CallsUsed = 0;

  // Call 1: Read schema catalog (tables, indexes, triggers, CREATE SQL)
  const masterRes = await db
    .prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')`)
    .all<{ type: string; name: string; tbl_name: string; sql: string | null }>();
  d1CallsUsed += 1;

  const tableSqlMap = new Map<string, string>();
  const existingTables = new Set<string>();
  const existingTriggers = new Set<string>();
  const indexMetaMap = new Map<string, { tblName: string; sql: string }>();

  for (const row of masterRes.results || []) {
    if (row.type === "table") {
      existingTables.add(row.name);
      if (row.sql) tableSqlMap.set(row.name, row.sql);
    } else if (row.type === "index") {
      indexMetaMap.set(row.name, { tblName: row.tbl_name, sql: row.sql || "" });
    } else if (row.type === "trigger") {
      existingTriggers.add(row.name);
    }
  }

  const tablesToInspect = CORE_AUTH_TABLES.filter((t) => existingTables.has(t));

  // Call 2: Batch PRAGMA table_info for all existing expected tables
  const tableInfoMap = new Map<
    string,
    Array<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>
  >();
  if (tablesToInspect.length > 0) {
    const res = await db.batch<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>(tablesToInspect.map((t) => db.prepare(`PRAGMA table_info(${t})`)));
    d1CallsUsed += 1;
    for (let i = 0; i < tablesToInspect.length; i++) {
      tableInfoMap.set(tablesToInspect[i], res[i]?.results || []);
    }
  }

  // Call 3: Batch PRAGMA foreign_key_list for all existing expected tables
  const fkListMap = new Map<
    string,
    Array<{ id: number; seq: number; table: string; from: string; to: string | null; on_delete: string }>
  >();
  if (tablesToInspect.length > 0) {
    const res = await db.batch<{
      id: number;
      seq: number;
      table: string;
      from: string;
      to: string | null;
      on_delete: string;
    }>(tablesToInspect.map((t) => db.prepare(`PRAGMA foreign_key_list(${t})`)));
    d1CallsUsed += 1;
    for (let i = 0; i < tablesToInspect.length; i++) {
      fkListMap.set(tablesToInspect[i], res[i]?.results || []);
    }
  }

  // Call 4: Batch PRAGMA index_list for all existing expected tables
  const idxListMap = new Map<string, Array<{ seq: number; name: string; unique: number; origin: string }>>();
  if (tablesToInspect.length > 0) {
    const res = await db.batch<{ seq: number; name: string; unique: number; origin: string }>(
      tablesToInspect.map((t) => db.prepare(`PRAGMA index_list(${t})`))
    );
    d1CallsUsed += 1;
    for (let i = 0; i < tablesToInspect.length; i++) {
      idxListMap.set(tablesToInspect[i], res[i]?.results || []);
    }
  }

  // Call 5: Batch PRAGMA index_info for expected & unique auto-indexes (safe identifier allowlist)
  const safeIndexNames = new Set<string>();
  const expectedIndexSet = new Set(EXPECTED_INDEX_SPECS.map((s) => s.name));
  for (const t of tablesToInspect) {
    for (const idx of idxListMap.get(t) || []) {
      if ((expectedIndexSet.has(idx.name) || idx.unique === 1) && /^[a-zA-Z0-9_]+$/.test(idx.name)) {
        safeIndexNames.add(idx.name);
      }
    }
  }
  const indexNamesToInspect = Array.from(safeIndexNames).slice(0, 45);
  const idxColsMap = new Map<string, string[]>();
  if (indexNamesToInspect.length > 0) {
    const res = await db.batch<{ seqno: number; cid: number; name: string | null }>(
      indexNamesToInspect.map((name) => db.prepare(`PRAGMA index_info("${name}")`))
    );
    d1CallsUsed += 1;
    for (let i = 0; i < indexNamesToInspect.length; i++) {
      const sorted = (res[i]?.results || [])
        .slice()
        .sort((a, b) => Number(a.seqno) - Number(b.seqno))
        .map((c) => c.name || "");
      idxColsMap.set(indexNamesToInspect[i], sorted);
    }
  }

  // Call 6: Check FK enforcement flag + live orphaned foreign-key references (zero row payloads returned)
  let foreignKeysEnforced: boolean | null = null;
  const orphanCountsByTable = new Map<string, number>();
  const orphanPairs = new Map<string, { table: string; parentTable: string; count: number }>();
  try {
    const fkBatch = await db.batch([
      db.prepare(`PRAGMA foreign_keys`),
      db.prepare(`PRAGMA foreign_key_check`),
    ]);
    d1CallsUsed += 1;
    const fkFlagRow = (fkBatch[0]?.results?.[0] || null) as { foreign_keys?: number } | null;
    if (fkFlagRow && typeof fkFlagRow.foreign_keys === "number") {
      foreignKeysEnforced = fkFlagRow.foreign_keys === 1;
    }
    const violations = (fkBatch[1]?.results || []) as Array<{ table: string; parent: string }>;
    for (const v of violations) {
      const tbl = String(v.table || "unknown");
      const parent = String(v.parent || "unknown");
      orphanCountsByTable.set(tbl, (orphanCountsByTable.get(tbl) || 0) + 1);
      const pairKey = `${tbl}->${parent}`;
      const prev = orphanPairs.get(pairKey);
      if (prev) prev.count += 1;
      else orphanPairs.set(pairKey, { table: tbl, parentTable: parent, count: 1 });
    }
  } catch (fkErr) {
    console.error("Schema diagnostics foreign_key_check skipped:", fkErr);
  }

  let totalMissingTables = 0;
  let totalMissingColumns = 0;
  let totalConstraintIssues = 0;
  let totalFkIssues = 0;
  let totalIndexIssues = 0;
  let totalLegacyDriftTables = 0;
  let totalWarnings = 0;
  let totalErrors = 0;

  const tablesReport = CORE_AUTH_TABLES.map((tableName) => {
    const spec = EXPECTED_MODEL_SPECS[tableName];
    const reqCols = REQUIRED_COLUMNS[tableName] || [];
    const exists = existingTables.has(tableName);

    if (!exists) {
      totalMissingTables += 1;
      totalErrors += 1;
      return {
        name: tableName,
        exists: false,
        status: "error" as const,
        columnCount: 0,
        missingColumns: [...spec.requiredColumns],
        legacyDriftIssues: [],
        unexpectedNotNullColumns: [],
        constraints: [],
        foreignKeys: [],
        indexes: EXPECTED_INDEX_SPECS.filter((ix) => ix.table === tableName).map((ix) => ({
          name: ix.name,
          expectedUnique: ix.unique,
          actualUnique: null,
          expectedColumns: ix.columns,
          actualColumns: [],
          status: "error" as const,
          message: "Table is missing.",
        })),
        orphanCount: 0,
      };
    }

    const colInfos = tableInfoMap.get(tableName) || [];
    const colSet = new Set(colInfos.map((c) => c.name.toLowerCase()));
    const ddl = tableSqlMap.get(tableName) || "";
    const expectedColSet = new Set([
      ...spec.pkColumns.map((c) => c.toLowerCase()),
      ...spec.requiredColumns.map((c) => c.toLowerCase()),
      ...reqCols.map((c) => c.name.toLowerCase()),
    ]);

    const missingColumns = Array.from(
      new Set([
        ...reqCols.filter((c) => !colSet.has(c.name.toLowerCase())).map((c) => c.name),
        ...spec.requiredColumns.filter((c) => !colSet.has(c.toLowerCase())),
      ])
    );

    const legacyDriftIssues: string[] = [];
    if (tableName === "outbox_receipts" && !colSet.has("client_uuid")) {
      legacyDriftIssues.push("Legacy outbox_receipts layout detected (missing client_uuid primary key).");
    }
    if (tableName === "conflicts" && !colSet.has("server_version")) {
      legacyDriftIssues.push("Legacy conflicts layout detected (missing server_version column).");
    }
    if (tableName === "file_assets" && (!colSet.has("r2_key") || colSet.has("object_key"))) {
      legacyDriftIssues.push("Legacy file_assets layout detected (uses object_key instead of r2_key).");
    }
    if (
      tableName === "assignments" &&
      (colSet.has("subject_id") || colSet.has("created_by") || !colSet.has("subject") || !colSet.has("teacher_id"))
    ) {
      legacyDriftIssues.push("Legacy assignments layout detected (uses subject_id/created_by instead of subject/teacher_id).");
    }
    if (
      tableName === "assignment_submissions" &&
      (colSet.has("assignment_id") || colSet.has("submission_text") || !colSet.has("assignment_sync_id") || !colSet.has("class_id"))
    ) {
      legacyDriftIssues.push("Legacy assignment_submissions layout detected (uses assignment_id/submission_text).");
    }

    const unexpectedNotNullColumns = colInfos
      .filter(
        (c) =>
          !expectedColSet.has(c.name.toLowerCase()) &&
          c.notnull === 1 &&
          (c.dflt_value === null || c.dflt_value === undefined) &&
          c.pk === 0
      )
      .map((c) => c.name);

    const constraints: Array<{
      kind: "primary_key" | "unique" | "check" | "not_null";
      target: string;
      expected: string;
      actual: string;
      status: "pass" | "warning" | "error";
      message?: string;
    }> = [];

    // Primary key check
    const actualPkCols = colInfos
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    const pkMatches = arraysEqualLower(actualPkCols, spec.pkColumns);
    constraints.push({
      kind: "primary_key",
      target: `PK(${spec.pkColumns.join(", ")})`,
      expected: spec.pkColumns.join(", "),
      actual: actualPkCols.length > 0 ? actualPkCols.join(", ") : "none",
      status: pkMatches ? "pass" : "error",
      message: pkMatches ? undefined : "Primary key does not match expected model.",
    });

    // Unique index list on this table for matching UNIQUE constraints
    const tableIndexes = idxListMap.get(tableName) || [];
    const uniqueColSets = tableIndexes
      .filter((ix) => ix.unique === 1)
      .map((ix) => idxColsMap.get(ix.name) || []);

    for (const cSpec of spec.expectedConstraints) {
      if (cSpec.kind === "unique" && cSpec.uniqueCols) {
        const matched =
          cSpec.pattern.test(ddl) ||
          uniqueColSets.some((cols) => arraysEqualLower(cols, cSpec.uniqueCols || []));
        constraints.push({
          kind: "unique",
          target: cSpec.label,
          expected: `UNIQUE(${cSpec.uniqueCols.join(", ")})`,
          actual: matched ? "present" : "missing",
          status: matched ? "pass" : "warning",
          message: matched ? undefined : `Missing ${cSpec.label}; duplicate records may not be blocked automatically.`,
        });
      } else {
        const ddlMatched = cSpec.pattern.test(ddl);
        const statusEnforcement =
          cSpec.label === "status CHECK"
            ? hasStatusCheckEnforcement(tableName, ddl, existingTriggers)
            : null;
        const matched = ddlMatched || statusEnforcement === "trigger";
        constraints.push({
          kind: "check",
          target: cSpec.label,
          expected: "CHECK constraint defined",
          actual: ddlMatched
            ? "present (table DDL)"
            : statusEnforcement === "trigger"
              ? "enforced (trigger)"
              : "missing",
          status: matched ? "pass" : "warning",
          message: matched ? undefined : `Missing ${cSpec.label} constraint on table DDL.`,
        });
      }
    }

    for (const extraCol of unexpectedNotNullColumns) {
      constraints.push({
        kind: "not_null",
        target: `${tableName}.${extraCol}`,
        expected: "Nullable or has DEFAULT",
        actual: "NOT NULL without DEFAULT",
        status: "error",
        message: "Legacy required column without a default value can block inserts and trigger unavailability errors.",
      });
    }

    // Foreign key definition check
    const actualFks = fkListMap.get(tableName) || [];
    const foreignKeys = spec.expectedForeignKeys.map((fkSpec) => {
      const match = actualFks.find(
        (a) =>
          a.from.toLowerCase() === fkSpec.from.toLowerCase() &&
          a.table.toLowerCase() === fkSpec.refTable.toLowerCase() &&
          (!a.to || a.to.toLowerCase() === fkSpec.refColumn.toLowerCase())
      );
      return {
        from: fkSpec.from,
        refTable: fkSpec.refTable,
        refColumn: fkSpec.refColumn,
        onDelete: match?.on_delete || "none",
        status: (match ? "pass" : "warning") as "pass" | "warning" | "error",
        message: match
          ? undefined
          : `Foreign key ${fkSpec.from} -> ${fkSpec.refTable}(${fkSpec.refColumn}) is not declared on this table.`,
      };
    });

    // Index check (existence, uniqueness, column order)
    const indexes = EXPECTED_INDEX_SPECS.filter((ix) => ix.table === tableName).map((ixSpec) => {
      const listed = tableIndexes.find((ix) => ix.name === ixSpec.name);
      const existsInMaster = indexMetaMap.has(ixSpec.name);
      if (!listed && !existsInMaster) {
        return {
          name: ixSpec.name,
          expectedUnique: ixSpec.unique,
          actualUnique: null,
          expectedColumns: ixSpec.columns,
          actualColumns: [],
          status: "warning" as const,
          message: "Index is missing — sync queries may run slower on large schools.",
        };
      }
      const actualUnique = listed ? listed.unique === 1 : /CREATE\s+UNIQUE\s+INDEX/i.test(indexMetaMap.get(ixSpec.name)?.sql || "");
      const actualCols = idxColsMap.get(ixSpec.name) || [];
      const colsOk = actualCols.length === 0 ? true : arraysEqualLower(actualCols.slice(0, ixSpec.columns.length), ixSpec.columns);
      const uniqueOk = !ixSpec.unique || actualUnique;
      const ok = colsOk && uniqueOk;
      return {
        name: ixSpec.name,
        expectedUnique: ixSpec.unique,
        actualUnique,
        expectedColumns: ixSpec.columns,
        actualColumns: actualCols,
        status: (ok ? "pass" : "error") as "pass" | "warning" | "error",
        message: !uniqueOk
          ? "Index exists but is not UNIQUE as expected."
          : !colsOk
            ? `Index columns (${actualCols.join(", ")}) do not match expected (${ixSpec.columns.join(", ")}).`
            : undefined,
      };
    });

    const orphanCount = orphanCountsByTable.get(tableName) || 0;

    // Accumulate counters
    totalMissingColumns += missingColumns.length;
    if (legacyDriftIssues.length > 0) totalLegacyDriftTables += 1;

    const tblConstraintErrs = constraints.filter((c) => c.status === "error").length;
    const tblConstraintWarns = constraints.filter((c) => c.status === "warning").length;
    totalConstraintIssues += tblConstraintErrs + tblConstraintWarns;

    const tblFkErrs = orphanCount > 0 ? 1 : 0;
    const tblFkWarns = foreignKeys.filter((f) => f.status === "warning").length;
    totalFkIssues += tblFkWarns + tblFkErrs;

    const tblIdxErrs = indexes.filter((ix) => ix.status === "error").length;
    const tblIdxWarns = indexes.filter((ix) => ix.status === "warning").length;
    totalIndexIssues += tblIdxErrs + tblIdxWarns;

    const hasError =
      missingColumns.length > 0 ||
      legacyDriftIssues.length > 0 ||
      unexpectedNotNullColumns.length > 0 ||
      tblConstraintErrs > 0 ||
      tblIdxErrs > 0 ||
      orphanCount > 0;
    const hasWarning = tblConstraintWarns > 0 || tblFkWarns > 0 || tblIdxWarns > 0;

    totalErrors +=
      (missingColumns.length > 0 ? 1 : 0) +
      legacyDriftIssues.length +
      tblConstraintErrs +
      tblIdxErrs +
      (orphanCount > 0 ? 1 : 0);
    totalWarnings += tblConstraintWarns + tblFkWarns + tblIdxWarns;

    return {
      name: tableName,
      exists: true,
      status: hasError ? ("error" as const) : hasWarning ? ("warning" as const) : ("pass" as const),
      columnCount: colInfos.length,
      missingColumns,
      legacyDriftIssues,
      unexpectedNotNullColumns,
      constraints,
      foreignKeys,
      indexes,
      orphanCount,
    };
  });

  const orphanViolations = Array.from(orphanPairs.values()).slice(0, 50);
  const totalFkViolations = orphanViolations.reduce((sum, v) => sum + v.count, 0);

  const recommendations: string[] = [];
  if (totalMissingTables > 0 || totalMissingColumns > 0) {
    recommendations.push(
      `Run "Auto-Repair Schema" below (or run migrations/0009_repair_and_sync_schema.sql in Cloudflare D1) to add ${totalMissingTables} missing table(s) and ${totalMissingColumns} missing column(s).`
    );
  }
  if (totalLegacyDriftTables > 0) {
    recommendations.push(
      `${totalLegacyDriftTables} table(s) still use an older schema layout. Click "Auto-Repair Schema" after deploying the latest Worker to migrate them child-first without dropping data.`
    );
  }
  if (tablesReport.some((t) => t.unexpectedNotNullColumns.length > 0)) {
    recommendations.push(
      "Legacy NOT NULL columns without default values were found. These commonly cause 'Database temporarily unavailable' errors during writes and must be migrated."
    );
  }
  if (totalFkViolations > 0) {
    recommendations.push(
      `${totalFkViolations} orphaned foreign-key reference(s) detected across ${orphanViolations.length} relationship(s). Review the affected tables in Cloudflare D1 before deleting parent records.`
    );
  }
  if (totalIndexIssues > 0) {
    recommendations.push(
      `${totalIndexIssues} index check(s) reported missing or mismatched indexes. Click "Auto-Repair Schema" to create missing indexes safely.`
    );
  }
  if (totalConstraintIssues > 0 && totalMissingTables === 0 && totalLegacyDriftTables === 0) {
    recommendations.push(
      "One or more UNIQUE or CHECK constraints differ from the expected model. Verify migrations match the current Worker version."
    );
  }
  if (recommendations.length === 0) {
    recommendations.push(
      `All ${CORE_AUTH_TABLES.length} core tables, columns, primary/unique/check constraints, foreign keys, and indexes match the expected D1 models.`
    );
  }

  const overallStatus = totalErrors > 0 ? "error" : totalWarnings > 0 ? "warning" : "healthy";

  return {
    checkedAt: nowIso(),
    latencyMs: Date.now() - startedAt,
    d1CallsUsed,
    overallStatus,
    foreignKeysEnforced,
    summary: {
      expectedTables: CORE_AUTH_TABLES.length,
      presentTables: CORE_AUTH_TABLES.length - totalMissingTables,
      missingTables: totalMissingTables,
      missingColumns: totalMissingColumns,
      constraintIssues: totalConstraintIssues,
      foreignKeyIssues: totalFkIssues,
      foreignKeyViolations: totalFkViolations,
      indexIssues: totalIndexIssues,
      legacyDriftTables: totalLegacyDriftTables,
      warnings: totalWarnings,
      errors: totalErrors,
    },
    tables: tablesReport,
    orphanViolations,
    recommendations,
  };
}

let schemaReady = false;
let schemaInitPromise: Promise<void> | null = null;
let lastSchemaAttemptAt = 0;
let lastSchemaError: string | null = null;
let cachedHealthMeta: {
  ready: boolean;
  missingTables: string[];
  missingColumns: string[];
  issue?: string;
  issueCode?: string;
  checkedAt: number;
} | null = null;
const HEALTH_SCHEMA_CACHE_MS = 60_000;
const SCHEMA_RETRY_COOLDOWN_MS = 15_000;

async function ensureCoreSchema(db: D1Database, options?: { force?: boolean }): Promise<void> {
  if (schemaReady && !options?.force) return;
  if (schemaInitPromise) return schemaInitPromise;

  const nowMs = Date.now();
  if (!options?.force && lastSchemaAttemptAt > 0 && nowMs - lastSchemaAttemptAt < SCHEMA_RETRY_COOLDOWN_MS) {
    return;
  }

  schemaInitPromise = runEnsureCoreSchema(db)
    .catch((err) => {
      lastSchemaError = err instanceof Error ? err.message : String(err || "Unknown schema error");
      console.error("ensureCoreSchema error:", err);
    })
    .finally(() => {
      lastSchemaAttemptAt = Date.now();
      schemaInitPromise = null;
    });

  return schemaInitPromise;
}

async function runEnsureCoreSchema(db: D1Database): Promise<void> {
  lastSchemaError = null;
  const initial = await inspectSchemaState(db);

  const needsWork =
    initial.missingTables.length > 0 ||
    initial.missingColumns.length > 0 ||
    initial.missingIndexes.length > 0 ||
    initial.missingStatusCheckTables.length > 0 ||
    initial.missingSubmissionUniqueIndex ||
    initial.hasLegacyOutbox ||
    initial.hasLegacyConflicts ||
    initial.hasLegacyFileAssets ||
    initial.hasLegacyAssignments ||
    initial.hasLegacySubmissions;

  // Fast path: healthy database costs only 2 D1 calls and ZERO writes!
  if (!needsWork) {
    schemaReady = true;
    cachedHealthMeta = {
      ready: true,
      missingTables: [],
      missingColumns: [],
      checkedAt: Date.now(),
    };
    return;
  }

  // 1. Create only missing tables in a single batch
  if (initial.missingTables.length > 0) {
    const createStmts = initial.missingTables
      .map((t) => CORE_CREATE_TABLE_SQL[t])
      .filter(Boolean)
      .map((sql) => db.prepare(sql));
    if (createStmts.length > 0) {
      try {
        await db.batch(createStmts);
      } catch (batchErr) {
        console.error("CREATE TABLE batch failed, retrying individually:", batchErr);
        for (const stmt of createStmts) {
          try {
            await stmt.run();
          } catch (stmtErr) {
            console.error("Individual CREATE TABLE skipped:", stmtErr);
          }
        }
      }
    }
  }

  // 2. Rebuild ONLY genuinely incompatible legacy tables using D1-safe defer_foreign_keys inside 1 batch each
  if (initial.hasLegacyOutbox) {
    try {
      await db.batch([
        db.prepare(`PRAGMA defer_foreign_keys = ON`),
        db.prepare(`DROP TABLE IF EXISTS outbox_receipts`),
        db.prepare(CORE_CREATE_TABLE_SQL.outbox_receipts),
      ]);
    } catch (err) {
      console.error("outbox_receipts upgrade skipped:", err);
    }
  }

  if (initial.hasLegacyConflicts) {
    try {
      await db.batch([
        db.prepare(`PRAGMA defer_foreign_keys = ON`),
        db.prepare(`DROP TABLE IF EXISTS conflicts`),
        db.prepare(CORE_CREATE_TABLE_SQL.conflicts),
      ]);
    } catch (err) {
      console.error("conflicts upgrade skipped:", err);
    }
  }

  if (initial.hasLegacyFileAssets) {
    try {
      const fileCols = initial.tableCols.get("file_assets") || new Set<string>();
      const keyExpr = fileCols.has("object_key") ? `COALESCE(object_key, id)` : `id`;
      const nameExpr = fileCols.has("file_name")
        ? `COALESCE(file_name, 'file')`
        : fileCols.has("original_name")
          ? `COALESCE(original_name, 'file')`
          : `'file'`;
      const catExpr = fileCols.has("entity_type")
        ? `entity_type`
        : fileCols.has("category")
          ? `category`
          : `NULL`;
      const uploaderExpr = fileCols.has("uploaded_by") ? `COALESCE(uploaded_by, 'system')` : `'system'`;
      const contentExpr = fileCols.has("content_base64") ? `content_base64` : `NULL`;
      await db.batch([
        db.prepare(`PRAGMA defer_foreign_keys = ON`),
        db.prepare(`DROP TABLE IF EXISTS file_assets_v2`),
        db.prepare(CORE_CREATE_TABLE_SQL.file_assets.replace("CREATE TABLE IF NOT EXISTS file_assets", "CREATE TABLE file_assets_v2")),
        db.prepare(
          `INSERT OR IGNORE INTO file_assets_v2 (
             id, school_id, r2_key, file_name, mime_type, size_bytes, uploaded_by, entity_type, entity_id, content_base64, created_at
           )
           SELECT
             id,
             COALESCE(school_id, 'comfort-academy'),
             ${keyExpr},
             ${nameExpr},
             COALESCE(mime_type, 'application/octet-stream'),
             COALESCE(size_bytes, 0),
             ${uploaderExpr},
             ${catExpr},
             NULL,
             ${contentExpr},
             COALESCE(created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           FROM file_assets`
        ),
        db.prepare(`DROP TABLE file_assets`),
        db.prepare(`ALTER TABLE file_assets_v2 RENAME TO file_assets`),
      ]);
    } catch (err) {
      console.error("file_assets upgrade skipped:", err);
    }
  }

  if (initial.hasLegacySubmissions) {
    try {
      const subCols = initial.tableCols.get("assignment_submissions") || new Set<string>();
      const asgSyncExpr = subCols.has("assignment_sync_id")
        ? `COALESCE(assignment_sync_id, '')`
        : subCols.has("assignment_id")
          ? `COALESCE(assignment_id, '')`
          : `''`;
      const answerExpr = subCols.has("answer_text")
        ? `COALESCE(answer_text, '')`
        : subCols.has("submission_text")
          ? `COALESCE(submission_text, '')`
          : `''`;
      const classExpr = subCols.has("class_id") ? `COALESCE(CAST(class_id AS INTEGER), 0)` : `0`;
      const userExpr = subCols.has("student_user_id") ? `student_user_id` : `NULL`;
      const nameExpr = subCols.has("student_name") ? `COALESCE(student_name, 'Student')` : `'Student'`;
      const attExpr = subCols.has("attachments_json") ? `COALESCE(attachments_json, '[]')` : `'[]'`;
      const maxScoreExpr = subCols.has("max_score") ? `max_score` : `100`;
      const gradeExpr = subCols.has("grade") ? `grade` : `NULL`;
      const versionExpr = subCols.has("version") ? `COALESCE(version, 1)` : `1`;
      await db.batch([
        db.prepare(`PRAGMA defer_foreign_keys = ON`),
        db.prepare(`DROP TABLE IF EXISTS assignment_submissions_v2`),
        db.prepare(CORE_CREATE_TABLE_SQL.assignment_submissions.replace("CREATE TABLE IF NOT EXISTS assignment_submissions", "CREATE TABLE assignment_submissions_v2")),
        db.prepare(
          `INSERT OR IGNORE INTO assignment_submissions_v2 (
             id, school_id, assignment_sync_id, class_id, student_id, student_user_id,
             student_name, answer_text, attachments_json, submitted_at, score, max_score,
             grade, feedback, graded_by, graded_at, version, updated_at, deleted_at
           )
           SELECT
             COALESCE(id, lower(hex(randomblob(16)))),
             COALESCE(school_id, 'comfort-academy'),
             ${asgSyncExpr},
             ${classExpr},
             COALESCE(CAST(student_id AS INTEGER), 0),
             ${userExpr},
             ${nameExpr},
             ${answerExpr},
             ${attExpr},
             COALESCE(submitted_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             score,
             ${maxScoreExpr},
             ${gradeExpr},
             feedback,
             graded_by,
             graded_at,
             ${versionExpr},
             COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             deleted_at
           FROM assignment_submissions`
        ),
        db.prepare(`DROP TABLE assignment_submissions`),
        db.prepare(`ALTER TABLE assignment_submissions_v2 RENAME TO assignment_submissions`),
      ]);
    } catch (err) {
      console.error("assignment_submissions auto-upgrade skipped:", err);
    }
  }

  if (initial.hasLegacyAssignments) {
    try {
      const asgCols = initial.tableCols.get("assignments") || new Set<string>();
      const subjectExpr = asgCols.has("subject")
        ? `COALESCE(subject, 'General')`
        : asgCols.has("subject_id")
          ? `COALESCE(subject_id, 'General')`
          : `'General'`;
      const teacherIdExpr = asgCols.has("teacher_id")
        ? `COALESCE(teacher_id, 'teacher')`
        : asgCols.has("created_by")
          ? `COALESCE(created_by, 'teacher')`
          : `'teacher'`;
      const teacherNameExpr = asgCols.has("teacher_name")
        ? `COALESCE(teacher_name, 'Teacher')`
        : asgCols.has("created_by")
          ? `COALESCE(created_by, 'Teacher')`
          : `'Teacher'`;
      const attExpr = asgCols.has("attachments_json") ? `COALESCE(attachments_json, '[]')` : `'[]'`;
      const versionExpr = asgCols.has("version") ? `COALESCE(version, 1)` : `1`;
      await db.batch([
        db.prepare(`PRAGMA defer_foreign_keys = ON`),
        db.prepare(`DROP TABLE IF EXISTS assignments_v2`),
        db.prepare(CORE_CREATE_TABLE_SQL.assignments.replace("CREATE TABLE IF NOT EXISTS assignments", "CREATE TABLE assignments_v2")),
        db.prepare(
          `INSERT OR IGNORE INTO assignments_v2 (
             id, school_id, class_id, subject, title, instructions, due_date,
             max_score, teacher_id, teacher_name, attachments_json, version, created_at, updated_at, deleted_at
           )
           SELECT
             COALESCE(id, lower(hex(randomblob(16)))),
             COALESCE(school_id, 'comfort-academy'),
             COALESCE(CAST(class_id AS INTEGER), 0),
             ${subjectExpr},
             COALESCE(title, 'Assignment'),
             COALESCE(instructions, ''),
             COALESCE(due_date, ''),
             COALESCE(max_score, 100),
             ${teacherIdExpr},
             ${teacherNameExpr},
             ${attExpr},
             ${versionExpr},
             COALESCE(created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             deleted_at
           FROM assignments`
        ),
        db.prepare(`DROP TABLE assignments`),
        db.prepare(`ALTER TABLE assignments_v2 RENAME TO assignments`),
      ]);
    } catch (err) {
      console.error("assignments auto-upgrade skipped:", err);
    }
  }

  // 3. Add ONLY missing additive columns (skip tables that were just rebuilt cleanly)
  const rebuiltTables = new Set<string>();
  if (initial.hasLegacyOutbox) rebuiltTables.add("outbox_receipts");
  if (initial.hasLegacyConflicts) rebuiltTables.add("conflicts");
  if (initial.hasLegacyFileAssets) rebuiltTables.add("file_assets");
  if (initial.hasLegacyAssignments) rebuiltTables.add("assignments");
  if (initial.hasLegacySubmissions) rebuiltTables.add("assignment_submissions");

  const alterStatements: D1PreparedStatement[] = [];
  for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
    if (rebuiltTables.has(table)) continue;
    const existing = initial.tableCols.get(table);
    if (!existing || existing.size === 0) continue;
    for (const col of cols) {
      if (!existing.has(col.name.toLowerCase())) {
        alterStatements.push(db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.ddl}`));
      }
    }
  }
  if (alterStatements.length > 0) {
    try {
      await db.batch(alterStatements);
    } catch (batchErr) {
      console.error("ALTER TABLE batch failed, retrying individually:", batchErr);
      for (const stmt of alterStatements) {
        try {
          await stmt.run();
        } catch (alterErr) {
          if (!isDuplicateColumnError(alterErr)) {
            console.error("Schema column upgrade skipped:", alterErr);
          }
        }
      }
    }
  }

  // 4. Create only missing indexes in a single batch
  const idxStmts = REQUIRED_INDEX_DEFINITIONS.filter(
    (idx) => !initial.existingIndexes.has(idx.name)
  ).map((idx) => db.prepare(idx.sql));
  if (idxStmts.length > 0) {
    try {
      await db.batch(idxStmts);
    } catch (batchErr) {
      console.error("CREATE INDEX batch failed, retrying individually:", batchErr);
      for (const stmt of idxStmts) {
        try {
          await stmt.run();
        } catch (idxErr) {
          console.error("Index check skipped:", idxErr);
        }
      }
    }
  }

  // 4a. Ensure UNIQUE index exists for ON CONFLICT(school_id, assignment_sync_id, student_id)
  if (initial.missingSubmissionUniqueIndex) {
    try {
      await db
        .prepare(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_submissions_unique_triplet
           ON assignment_submissions(school_id, assignment_sync_id, student_id)`
        )
        .run();
    } catch (uniqErr) {
      console.error("idx_submissions_unique_triplet creation skipped:", uniqErr);
    }
  }

  // 4b. Safely enforce missing status CHECK constraints without risking ON DELETE CASCADE drops on parent tables
  if (initial.missingStatusCheckTables.length > 0) {
    const runStatusTriggersIndividually = async (spec: StatusCheckSpec) => {
      try {
        await db.prepare(spec.normalizeSql).run();
      } catch (normErr) {
        console.error(`${spec.table} status normalize skipped:`, normErr);
      }
      try {
        await db.prepare(spec.insertTriggerSql).run();
      } catch (insErr) {
        console.error(`${spec.table} status insert trigger skipped:`, insErr);
      }
      try {
        await db.prepare(spec.updateTriggerSql).run();
      } catch (updErr) {
        console.error(`${spec.table} status update trigger skipped:`, updErr);
      }
    };

    for (const tbl of initial.missingStatusCheckTables) {
      const spec = STATUS_CHECK_SPECS.find((s) => s.table === tbl);
      if (!spec) continue;
      if (tbl === "conflicts" && !initial.hasLegacyConflicts) {
        // conflicts is a leaf table (no foreign-key children), so rebuilding with inline CHECK preserves every row safely
        try {
          await db.batch([
            db.prepare(spec.normalizeSql),
            db.prepare(`DROP TABLE IF EXISTS conflicts_v2`),
            db.prepare(
              CORE_CREATE_TABLE_SQL.conflicts.replace(
                "CREATE TABLE IF NOT EXISTS conflicts",
                "CREATE TABLE conflicts_v2"
              )
            ),
            db.prepare(
              `INSERT OR IGNORE INTO conflicts_v2 (
                 id, school_id, entity, record_id, client_uuid, base_version, server_version,
                 incoming_payload, current_payload, submitted_by, submitted_by_name, status,
                 resolution_note, resolved_by, created_at, resolved_at
               )
               SELECT
                 id, school_id, entity, record_id, client_uuid, base_version, server_version,
                 COALESCE(incoming_payload, '{}'), COALESCE(current_payload, '{}'),
                 COALESCE(submitted_by, ''), COALESCE(submitted_by_name, ''),
                 COALESCE(status, 'Open'), resolution_note, resolved_by,
                 COALESCE(created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), resolved_at
               FROM conflicts`
            ),
            db.prepare(`DROP TABLE conflicts`),
            db.prepare(`ALTER TABLE conflicts_v2 RENAME TO conflicts`),
            db.prepare(`CREATE INDEX IF NOT EXISTS idx_conflicts_school_status ON conflicts(school_id, status, created_at)`),
          ]);
        } catch (err) {
          console.error("conflicts status CHECK rebuild skipped, installing trigger fallback:", err);
          await runStatusTriggersIndividually(spec);
        }
      } else {
        // Parent tables (schools, users) have ON DELETE CASCADE children — never drop them;
        // run normalize + BEFORE INSERT / BEFORE UPDATE triggers individually for maximum D1 compatibility.
        await runStatusTriggersIndividually(spec);
      }
    }
  }

  // 4c. Idempotent backfill of legacy cloud_sync_records ('classes') into dedicated classes table
  if (initial.missingTables.includes("classes") || initial.missingColumns.some((c) => c.startsWith("classes."))) {
    try {
      await db
        .prepare(
          `INSERT OR IGNORE INTO classes (
             id, school_id, class_num_id, name, level, academic_year,
             legacy_teacher_num_id, assigned_teacher_name, subject_teachers_json,
             courses_json, timetable_json, fee_amount, lms_url,
             class_performance_note, class_performance_updated_at, class_performance_updated_by,
             campus_id, status, version, created_by, updated_by, archived_at, archived_by,
             created_at, updated_at, deleted_at
           )
           SELECT
             COALESCE(NULLIF(TRIM(json_extract(payload, '$.syncId')), ''), school_id || ':cls:' || record_id),
             school_id,
             CASE
               WHEN json_extract(payload, '$.id') IS NOT NULL AND CAST(json_extract(payload, '$.id') AS INTEGER) > 0
                 THEN CAST(json_extract(payload, '$.id') AS INTEGER)
               WHEN CAST(record_id AS INTEGER) > 0
                 THEN CAST(record_id AS INTEGER)
               ELSE NULL
             END,
             COALESCE(NULLIF(TRIM(json_extract(payload, '$.name')), ''), 'Class ' || record_id),
             json_extract(payload, '$.level'),
             COALESCE(NULLIF(TRIM(json_extract(payload, '$.academicYear')), ''), '2026'),
             CASE
               WHEN json_extract(payload, '$.teacherId') IS NOT NULL AND CAST(json_extract(payload, '$.teacherId') AS INTEGER) > 0
                 THEN CAST(json_extract(payload, '$.teacherId') AS INTEGER)
               ELSE NULL
             END,
             json_extract(payload, '$.assignedTeacherName'),
             COALESCE(NULLIF(json_extract(payload, '$.subjectTeachers'), ''), '[]'),
             COALESCE(NULLIF(json_extract(payload, '$.courses'), ''), '[]'),
             COALESCE(NULLIF(json_extract(payload, '$.timetable'), ''), '[]'),
             CASE WHEN json_extract(payload, '$.feeAmount') IS NOT NULL THEN CAST(json_extract(payload, '$.feeAmount') AS REAL) ELSE NULL END,
             json_extract(payload, '$.lmsUrl'),
             json_extract(payload, '$.classPerformanceNote'),
             json_extract(payload, '$.classPerformanceUpdatedAt'),
             json_extract(payload, '$.classPerformanceUpdatedBy'),
             COALESCE(NULLIF(TRIM(json_extract(payload, '$.campusId')), ''), 'main'),
             CASE WHEN deleted_at IS NOT NULL OR LOWER(COALESCE(json_extract(payload, '$.status'), '')) = 'archived' THEN 'Archived' ELSE 'Active' END,
             COALESCE(NULLIF(version, 0), 1),
             updated_by,
             updated_by,
             CASE WHEN deleted_at IS NOT NULL THEN deleted_at ELSE json_extract(payload, '$.archivedAt') END,
             CASE WHEN deleted_at IS NOT NULL THEN updated_by ELSE json_extract(payload, '$.archivedBy') END,
             COALESCE(NULLIF(json_extract(payload, '$.createdAt'), ''), updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             deleted_at
           FROM cloud_sync_records
           WHERE table_name = 'classes' AND json_valid(payload) = 1`
        )
        .run();
    } catch (backfillErr) {
      console.error("classes backfill skipped:", backfillErr);
    }
  }

  // 5. Final 2-call verification
  const after = await inspectSchemaState(db);
  schemaReady =
    after.missingTables.length === 0 &&
    after.missingColumns.length === 0 &&
    after.missingStatusCheckTables.length === 0 &&
    !after.missingSubmissionUniqueIndex &&
    !after.hasLegacyOutbox &&
    !after.hasLegacyConflicts &&
    !after.hasLegacyFileAssets &&
    !after.hasLegacyAssignments &&
    !after.hasLegacySubmissions;

  cachedHealthMeta = {
    ready: schemaReady,
    missingTables: after.missingTables,
    missingColumns: after.missingColumns,
    checkedAt: Date.now(),
  };
}

function sanitizeDiagnosticRoute(context?: { method?: string; path?: string }): string {
  if (!context?.path) return "";
  const rawMethod = (context.method || "").toUpperCase();
  const safeMethod = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(rawMethod) ? rawMethod : "";
  const cleanPath = context.path.split("?")[0].slice(0, 80);
  if (!cleanPath.startsWith("/api/")) return "";
  // Collapse dynamic IDs/UUIDs so no user identifiers appear in error text
  const normalizedSegments = cleanPath
    .split("/")
    .filter(Boolean)
    .slice(0, 6)
    .map((seg) => {
      if (
        /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(seg) ||
        /^\d+$/.test(seg) ||
        seg.length > 28 ||
        !/^[a-zA-Z0-9_-]+$/.test(seg)
      ) {
        return ":id";
      }
      return seg;
    });
  const safePath = `/${normalizedSegments.join("/")}`;
  return safeMethod ? ` on ${safeMethod} ${safePath}` : ` on ${safePath}`;
}

function classifyServerError(
  err: unknown,
  context?: { method?: string; path?: string }
): { status: number; error: string; code: string; detailCode?: string } {
  const msg = err instanceof Error ? err.message : String(err || "");
  const routeSuffix = sanitizeDiagnosticRoute(context);

  if (/Too many API requests|too many subrequests|single Worker invocation/i.test(msg)) {
    return {
      status: 503,
      code: "DB_SUBREQUEST_LIMIT",
      error: `Sync request was too large for a single Worker call${routeSuffix}. The app will automatically retry in smaller batches.`,
    };
  }

  if (/Too many SQL variables/i.test(msg)) {
    return {
      status: 500,
      code: "DB_TOO_MANY_VARS",
      detailCode: "too-many-vars",
      error: `A database query exceeded the safe parameter limit${routeSuffix}. Please retry with a smaller batch.`,
    };
  }

  if (/row too large|statement too long|SQLITE_TOOBIG|body too large/i.test(msg)) {
    return {
      status: 413,
      code: "DB_PAYLOAD_TOO_LARGE",
      error: "Record or attachment is too large for Cloudflare D1 (keep files under 750 KB).",
    };
  }

  if (/no such table:\s*([a-zA-Z0-9_]+)/i.test(msg)) {
    schemaReady = false;
    cachedHealthMeta = null;
    const match = msg.match(/no such table:\s*([a-zA-Z0-9_]+)/i);
    return {
      status: 503,
      code: "DB_TABLE_MISSING",
      error: `Database table "${match?.[1] || "required"}" is missing in Cloudflare D1. Please refresh or run migrations/0009_repair_and_sync_schema.sql in your D1 console.`,
    };
  }

  if (/no such column:\s*([a-zA-Z0-9_.]+)/i.test(msg)) {
    schemaReady = false;
    cachedHealthMeta = null;
    const match = msg.match(/no such column:\s*([a-zA-Z0-9_.]+)/i);
    return {
      status: 503,
      code: "DB_COLUMN_MISSING",
      error: `Database schema is out of date (missing column "${match?.[1] || ""}"). Please update your D1 database using migrations/0009_repair_and_sync_schema.sql.`,
    };
  }

  if (/NOT NULL constraint failed:\s*([a-zA-Z0-9_.]+)/i.test(msg)) {
    schemaReady = false;
    cachedHealthMeta = null;
    const match = msg.match(/NOT NULL constraint failed:\s*([a-zA-Z0-9_.]+)/i);
    return {
      status: 503,
      code: "DB_COLUMN_MISSING",
      error: `An older D1 column ("${match?.[1] || "required"}") blocked the save because it is NOT NULL with no default. Please run migrations/0009_repair_and_sync_schema.sql in your D1 console.`,
    };
  }

  if (/UNIQUE constraint failed/i.test(msg)) {
    return {
      status: 409,
      code: "CONFLICT",
      error: "A school or account with those details already exists.",
    };
  }

  if (/CHECK constraint failed|D1_TYPE_ERROR/i.test(msg)) {
    return {
      status: 400,
      code: "INVALID_FIELD",
      error: "One of the submitted fields contains an unsupported value. Please check your entries.",
    };
  }

  if (/FOREIGN KEY constraint failed/i.test(msg)) {
    return {
      status: 400,
      code: "MISSING_RELATION",
      error: "Related school or account record was not found. Please check your School Code.",
    };
  }

  if (/SQLITE_BUSY|database is locked|temporarily overloaded|D1 DB is overloaded/i.test(msg)) {
    return {
      status: 503,
      code: "DB_BUSY",
      error: "Cloudflare D1 is briefly busy with another write. Please retry in a moment.",
    };
  }

  if (/SQLITE_READONLY|read-?only/i.test(msg)) {
    return {
      status: 503,
      code: "DB_READONLY",
      error: "Cloudflare D1 is currently read-only. Check your Cloudflare D1 status and bindings.",
    };
  }

  if (/SQLITE_CORRUPT|malformed/i.test(msg)) {
    return {
      status: 503,
      code: "DB_CORRUPT",
      error: "Cloudflare D1 reported a database integrity error. Check your Cloudflare D1 console.",
    };
  }

  if (/exceeded|quota|too many requests|SQLITE_FULL|database or disk is full/i.test(msg)) {
    return {
      status: 503,
      code: "DB_LIMIT",
      error: "Cloudflare D1 reached a temporary usage or storage limit. Check your Cloudflare D1 dashboard.",
    };
  }

  if (/pbkdf2|NotSupportedError/i.test(msg)) {
    return {
      status: 500,
      code: "CRYPTO_ERROR",
      error: "Password verification configuration error on the server.",
    };
  }

  if (/SQLITE_CONSTRAINT/i.test(msg)) {
    return {
      status: 409,
      code: "DB_CONSTRAINT",
      error: "The database rejected this save due to a conflicting record constraint.",
    };
  }

  if (/SQLITE_ERROR/i.test(msg)) {
    if (/ON CONFLICT clause does not match/i.test(msg)) {
      schemaReady = false;
      cachedHealthMeta = null;
      return {
        status: 503,
        code: "DB_CONFLICT_TARGET",
        detailCode: "on-conflict-target",
        error: `Cloudflare D1 is missing a required UNIQUE index or primary key${routeSuffix} (DB_CONFLICT_TARGET). Redeploy the Worker, run Auto-Repair in Sync Centre, or run migrations/0009_repair_and_sync_schema.sql.`,
      };
    }

    let detailCode = "sql-error";
    if (/no such index/i.test(msg)) detailCode = "no-such-index";
    else if (/no such trigger/i.test(msg)) detailCode = "no-such-trigger";
    else if (/ambiguous column name/i.test(msg)) detailCode = "ambiguous-column";
    else if (/wrong number of arguments|too many terms/i.test(msg)) detailCode = "wrong-args";
    else if (/syntax error|near "/i.test(msg)) detailCode = "syntax";
    else if (/cannot start a transaction|within a transaction/i.test(msg)) detailCode = "transaction";

    return {
      status: 503,
      code: "DB_SQL_ERROR",
      detailCode,
      error: `Cloudflare D1 could not run a database query${routeSuffix} (SQLITE_ERROR: ${detailCode}). Run migrations/0009_repair_and_sync_schema.sql and redeploy.`,
    };
  }

  if (/D1_ERROR|SQLITE/i.test(msg)) {
    const codeMatch = msg.match(/\b(SQLITE_[A-Z_]+|D1_[A-Z_]+)\b/);
    const safeTag = codeMatch ? ` (${codeMatch[1]})` : "";
    return {
      status: 503,
      code: "DB_ERROR",
      detailCode: codeMatch ? codeMatch[1] : undefined,
      error: `Cloudflare D1 returned a temporary error${routeSuffix}${safeTag}. Please retry in a moment.`,
    };
  }

  return {
    status: 500,
    code: "SERVER_ERROR",
    error: "Server error while processing your request. Please check Cloudflare Worker logs for details.",
  };
}

async function writeAudit(
  env: Env,
  params: {
    schoolId: string | null;
    actorId: string | null;
    actorName: string;
    action: string;
    entityType?: string;
    entityId?: string;
    details: string;
    request?: Request;
  }
): Promise<void> {
  try {
    const ip = params.request?.headers.get("CF-Connecting-IP") || null;
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, school_id, actor_id, actor_name, action, entity_type, entity_id, details, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        crypto.randomUUID(),
        params.schoolId ?? null,
        params.actorId ?? null,
        params.actorName,
        params.action,
        params.entityType ?? null,
        params.entityId ?? null,
        params.details,
        ip,
        nowIso()
      )
      .run();
  } catch (auditErr) {
    console.error("Audit log write skipped:", auditErr);
  }
}

async function getAuthenticatedSession(
  request: Request,
  env: Env
): Promise<SessionRow | null> {
  const token = extractToken(request);
  if (!token) return null;

  const tokenHash = await sha256Hex(token);
  const session = await env.DB.prepare(
    `SELECT s.id AS session_id, s.user_id, u.username, u.full_name, u.is_platform_owner,
            u.linked_student_ids_json, u.assigned_class_ids_json,
            s.active_school_id, s.mfa_verified, s.expires_at, s.revoked_at,
            COALESCE(m.role, CASE WHEN u.is_platform_owner = 1 THEN 'PlatformOwner' ELSE '' END) AS role
     FROM user_sessions s
     INNER JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL AND u.status = 'Active'
     LEFT JOIN user_school_memberships m
       ON m.user_id = s.user_id
      AND LOWER(m.school_id) = LOWER(s.active_school_id)
      AND m.is_active = 1
      AND m.deleted_at IS NULL
     WHERE s.token_hash = ?
       AND s.revoked_at IS NULL
     LIMIT 1`
  )
    .bind(tokenHash)
    .first<SessionRow>();

  if (!session) return null;
  if (Date.parse(session.expires_at) <= Date.now()) return null;
  if (!session.role) return null;

  if (session.is_platform_owner === 1) {
    session.role = "PlatformOwner";
  }

  return session;
}

async function createSession(
  env: Env,
  userId: string,
  schoolId: string | null,
  request: Request
): Promise<{ token: string; expiresAt: number }> {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const expiresAtMs = Date.now() + SESSION_TTL_MS;
  const expiresAtIso = new Date(expiresAtMs).toISOString();
  const ip = request.headers.get("CF-Connecting-IP") || null;
  const ua = (request.headers.get("User-Agent") || "").slice(0, 240);

  await env.DB.prepare(
    `INSERT INTO user_sessions (id, user_id, active_school_id, token_hash, mfa_verified, ip_address, user_agent, expires_at, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), userId, schoolId, tokenHash, ip, ua, expiresAtIso, nowIso())
    .run();

  return { token, expiresAt: expiresAtMs };
}

function effectiveRole(row: { is_platform_owner: number; role: string }): string {
  return row.is_platform_owner === 1 ? "PlatformOwner" : row.role;
}

function resolveSchoolIdForSession(
  session: SessionRow,
  requestedSchoolId?: string | null
): string | null {
  const isOwner = session.is_platform_owner === 1 || session.role === "PlatformOwner";
  const requested = requestedSchoolId?.trim();
  if (isOwner && requested) return requested;
  return session.active_school_id || (isOwner ? "comfort-academy" : null);
}

function noStoreJson(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
      ...(extraHeaders || {}),
    },
  });
}

function isSecureRequest(request: Request, url: URL): boolean {
  const cfVisitor = request.headers.get("CF-Visitor") || "";
  return (
    url.protocol === "https:" ||
    (request.headers.get("X-Forwarded-Proto") || "").toLowerCase().includes("https") ||
    cfVisitor.includes('"scheme":"https"')
  );
}

function buildSessionCookie(tokenValue: string, maxAgeSeconds: number, request: Request, url: URL): string {
  const reqOrigin = request.headers.get("Origin");
  const isCrossOrigin = !!reqOrigin && reqOrigin !== url.origin;
  const secure = isSecureRequest(request, url);
  const sameSiteAttr = secure
    ? isCrossOrigin
      ? "SameSite=None; Secure; Partitioned"
      : "SameSite=Lax; Secure"
    : "SameSite=Lax";
  return `session_token=${encodeURIComponent(tokenValue)}; Path=/; HttpOnly; ${sameSiteAttr}; Max-Age=${maxAgeSeconds}`;
}

function applyCorsHeaders(request: Request, response: Response): Response {
  const origin = request.headers.get("Origin");
  if (!origin) return response;

  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization, Cache-Control, Pragma");
  headers.append("Vary", "Origin");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function normalizeNameForMatch(raw: unknown): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizeTeacherNameForMatch(raw: unknown): string {
  return normalizeNameForMatch(raw)
    .replace(/^(mr|mrs|ms|miss|dr|prof|madam|sir)\.?\s+/i, "")
    .trim();
}

function normalizeCompactId(raw: unknown): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function isUpperSixLabel(raw: unknown): boolean {
  const n = normalizeNameForMatch(raw);
  return (
    (n.includes("upper") && (n.includes("6") || n.includes("six"))) ||
    /\bu6\b/.test(n) ||
    /\bform\s*6\b/.test(n)
  );
}

function parseLinkedStudentIds(raw: unknown): number[] | undefined {
  if (Array.isArray(raw)) {
    const nums = raw.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);
    return nums.length > 0 ? nums : undefined;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const nums = parsed.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);
        return nums.length > 0 ? nums : undefined;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Resolve the Student record(s) belonging strictly to the authenticated Student user.
 * Never returns a student record explicitly linked to a different user_id.
 */
async function resolveStudentIdentityFromCloud(
  db: D1Database,
  schoolId: string,
  session: SessionRow
): Promise<{
  studentIds: Set<number>;
  studentNames: Set<string>;
  recordIds: Set<string>;
}> {
  const studentIds = new Set<number>();
  const studentNames = new Set<string>();
  const recordIds = new Set<string>();

  if (session.full_name) {
    studentNames.add(normalizeNameForMatch(session.full_name));
  }

  const explicitLinkedIds = new Set<number>(parseLinkedStudentIds(session.linked_student_ids_json) || []);

  const [studentRows, classRows] = await Promise.all([
    db
      .prepare(
        `SELECT record_id, payload FROM cloud_sync_records
         WHERE LOWER(school_id) = LOWER(?) AND table_name = 'students' AND deleted_at IS NULL`
      )
      .bind(schoolId)
      .all<{ record_id: string; payload: string }>(),
    db
      .prepare(
        `SELECT id, class_num_id, name FROM classes
         WHERE LOWER(school_id) = LOWER(?) AND deleted_at IS NULL AND status != 'Archived'`
      )
      .bind(schoolId)
      .all<{ id: string; class_num_id: number | null; name: string }>(),
  ]);

  const parsedStudents: Array<{ recordId: string; data: Record<string, unknown> }> = [];
  for (const row of studentRows.results || []) {
    try {
      const data = JSON.parse(row.payload) as Record<string, unknown>;
      if (data && typeof data === "object") {
        parsedStudents.push({ recordId: row.record_id, data });
      }
    } catch {
      // ignore invalid row
    }
  }

  const myUserId = session.user_id;
  const myUsername = normalizeNameForMatch(session.username);
  const myFullName = normalizeNameForMatch(session.full_name);

  const registerMatch = (s: { recordId: string; data: Record<string, unknown> }) => {
    recordIds.add(s.recordId);
    const numId = Number(s.data.id ?? s.recordId);
    if (Number.isFinite(numId) && numId > 0) studentIds.add(numId);
    const nm = normalizeNameForMatch(s.data.fullName);
    if (nm) studentNames.add(nm);
  };

  // Pass 0: explicit link stored on D1 users.linked_student_ids_json
  if (explicitLinkedIds.size > 0) {
    for (const s of parsedStudents) {
      const numId = Number(s.data.id ?? s.recordId);
      if (Number.isFinite(numId) && explicitLinkedIds.has(numId)) {
        registerMatch(s);
      }
    }
  }

  // Pass 1: explicit link on Student record by userId, username, compact nationalId, or exact normalized fullName
  if (recordIds.size === 0) {
    const myCompactUser = normalizeCompactId(session.username);
    for (const s of parsedStudents) {
      const uid = String(s.data.userId || "").trim();
      if (uid && uid !== myUserId) continue;
      const uname = normalizeNameForMatch(s.data.username);
      const fullName = normalizeNameForMatch(s.data.fullName);
      const natId = normalizeNameForMatch(s.data.nationalId);
      const compactNatId = normalizeCompactId(s.data.nationalId);
      if (
        (uid && uid === myUserId) ||
        (!!myUsername && uname === myUsername) ||
        (!!myFullName && fullName === myFullName) ||
        (!!myUsername && natId === myUsername) ||
        (!!myCompactUser && myCompactUser.length >= 3 && compactNatId === myCompactUser)
      ) {
        registerMatch(s);
      }
    }
  }

  // Pass 2: if no explicit match, link sole unlinked student or sole unlinked Upper Six student (strict privacy preserved)
  if (recordIds.size === 0) {
    const unlinked = parsedStudents.filter((s) => !String(s.data.userId || "").trim());
    if (parsedStudents.length === 1 && unlinked.length === 1) {
      registerMatch(unlinked[0]);
    } else if (unlinked.length > 0) {
      const upperSixClassIds = new Set<string>();
      for (const row of classRows.results || []) {
        if (isUpperSixLabel(row.name)) {
          if (row.class_num_id !== null && row.class_num_id !== undefined) {
            upperSixClassIds.add(String(row.class_num_id));
          }
          upperSixClassIds.add(String(row.id));
        }
      }
      const upperSixCandidates = unlinked.filter((s) => {
        const sd = s.data.schoolData as Record<string, unknown> | undefined;
        return sd?.classId !== undefined && upperSixClassIds.has(String(sd.classId));
      });
      if (upperSixCandidates.length === 1) {
        registerMatch(upperSixCandidates[0]);
      }
    }
  }

  // Persist auto-resolved link back onto users.linked_student_ids_json in D1 when missing
  if (studentIds.size > 0 && explicitLinkedIds.size === 0) {
    try {
      const idsArr = Array.from(studentIds);
      await db
        .prepare(
          `UPDATE users SET linked_student_ids_json = ?, updated_at = ?, version = COALESCE(version, 1) + 1
           WHERE id = ? AND deleted_at IS NULL`
        )
        .bind(JSON.stringify(idsArr), nowIso(), myUserId)
        .run();
    } catch {
      // non-fatal best-effort persistence
    }
  }

  return { studentIds, studentNames, recordIds };
}

/**
 * Ensure a Student-role Auth user is linked to exactly ONE student record in D1
 * (cloud_sync_records table_name='students'). If an enrolled student matches by
 * explicit link, userId, username, compact nationalId, or normalized fullName,
 * link and backfill that record (never creating a duplicate). If none matches,
 * auto-create a student record and link it so the student appears in the Students
 * section, platform stats, and Student Portal immediately.
 */
async function ensureStudentRecordAndLinkInCloud(
  db: D1Database,
  schoolId: string,
  params: {
    userId: string;
    username: string;
    fullName: string;
    linkedStudentIds?: number[];
  }
): Promise<number[]> {
  const myUserId = String(params.userId || "").trim();
  const myUsername = normalizeNameForMatch(params.username);
  const myCompactUser = normalizeCompactId(params.username);
  const myFullName = normalizeNameForMatch(params.fullName);
  const explicitIds = new Set<number>(
    Array.isArray(params.linkedStudentIds)
      ? params.linkedStudentIds.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0)
      : []
  );

  const studentRows = await db
    .prepare(
      `SELECT record_id, payload, version FROM cloud_sync_records
       WHERE LOWER(school_id) = LOWER(?) AND table_name = 'students' AND deleted_at IS NULL`
    )
    .bind(schoolId)
    .all<{ record_id: string; payload: string; version: number | null }>();

  const parsed: Array<{
    recordId: string;
    version: number;
    data: Record<string, unknown>;
    numId: number;
  }> = [];
  let maxNumId = 0;

  for (const row of studentRows.results || []) {
    try {
      const data = JSON.parse(row.payload) as Record<string, unknown>;
      if (!data || typeof data !== "object") continue;
      const numId = Number(data.id ?? row.record_id);
      if (Number.isFinite(numId) && numId > maxNumId) maxNumId = numId;
      parsed.push({
        recordId: String(row.record_id),
        version: Number(row.version ?? 1),
        data,
        numId: Number.isFinite(numId) && numId > 0 ? numId : 0,
      });
    } catch {
      // ignore malformed payload
    }
  }

  let matched =
    (explicitIds.size > 0
      ? parsed.find((s) => s.numId > 0 && explicitIds.has(s.numId))
      : undefined) ||
    parsed.find((s) => myUserId && String(s.data.userId || "").trim() === myUserId) ||
    parsed.find((s) => {
      const uid = String(s.data.userId || "").trim();
      if (uid && uid !== myUserId) return false;
      const uname = normalizeNameForMatch(s.data.username);
      const compactNat = normalizeCompactId(s.data.nationalId);
      const natId = normalizeNameForMatch(s.data.nationalId);
      return (
        (!!myUsername && (uname === myUsername || natId === myUsername)) ||
        (!!myCompactUser && myCompactUser.length >= 3 && compactNat === myCompactUser)
      );
    }) ||
    parsed.find((s) => {
      const uid = String(s.data.userId || "").trim();
      if (uid && uid !== myUserId) return false;
      const fullName = normalizeNameForMatch(s.data.fullName);
      return !!myFullName && fullName === myFullName;
    });

  const ts = nowIso();

  if (matched) {
    const resolvedId = matched.numId > 0 ? matched.numId : Number(matched.recordId) || 0;
    const idsSet = new Set<number>(explicitIds);
    if (resolvedId > 0) idsSet.add(resolvedId);
    const idsArr = Array.from(idsSet);

    const needsBackfill =
      String(matched.data.userId || "").trim() !== myUserId ||
      (!String(matched.data.username || "").trim() && !!params.username);
    const needsUserUpdate =
      explicitIds.size === 0 || (resolvedId > 0 && !explicitIds.has(resolvedId));

    const stmts: D1PreparedStatement[] = [];
    if (needsBackfill) {
      const updatedPayload = {
        ...matched.data,
        userId: myUserId,
        username: String(matched.data.username || params.username || "").trim(),
        updatedAt: ts,
      };
      stmts.push(
        db
          .prepare(
            `UPDATE cloud_sync_records
             SET payload = ?, updated_at = ?, updated_by = ?, server_time = ?, version = COALESCE(version, 1) + 1
             WHERE LOWER(school_id) = LOWER(?) AND table_name = 'students' AND record_id = ? AND deleted_at IS NULL`
          )
          .bind(JSON.stringify(updatedPayload), ts, myUserId, ts, schoolId, matched.recordId)
      );
      stmts.push(
        appendChangeLogStmt(db, {
          schoolId,
          entity: "students",
          recordId: matched.recordId,
          operation: "upsert",
          time: ts,
          updatedBy: myUserId,
        })
      );
    }
    if (needsUserUpdate && idsArr.length > 0) {
      stmts.push(
        db
          .prepare(
            `UPDATE users
             SET linked_student_ids_json = ?, updated_at = ?, version = COALESCE(version, 1) + 1
             WHERE id = ? AND deleted_at IS NULL`
          )
          .bind(JSON.stringify(idsArr), ts, myUserId)
      );
    }
    if (stmts.length > 0) {
      try {
        await db.batch(stmts);
      } catch {
        // non-fatal best-effort link backfill
      }
    }
    return idsArr;
  }

  // No matching enrolled student exists yet — auto-create a linked Student record
  const nextId = maxNumId > 0 ? maxNumId + 1 : 1001;
  const recordId = String(nextId);
  const displayName = String(params.fullName || params.username || `Student ${nextId}`).trim();
  const newStudentPayload = {
    id: nextId,
    schoolId,
    userId: myUserId,
    username: String(params.username || "").trim(),
    fullName: displayName,
    nationalId: "",
    enrollmentNo: `STU-${String(nextId).padStart(5, "0")}`,
    gender: "Other",
    dob: "",
    status: "Active",
    subjects: [],
    guardianData: [],
    schoolData: {
      subjects: [],
    },
    autoEnrolledFromAuth: true,
    createdAt: ts,
    updatedAt: ts,
  };
  const idsArr = [nextId];

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO cloud_sync_records (school_id, table_name, record_id, payload, updated_at, deleted_at, updated_by, version, device_time, server_time)
           VALUES (?, 'students', ?, ?, ?, NULL, ?, 1, ?, ?)
           ON CONFLICT(school_id, table_name, record_id) DO UPDATE SET
             payload = excluded.payload,
             updated_at = excluded.updated_at,
             deleted_at = NULL,
             updated_by = excluded.updated_by,
             server_time = excluded.server_time,
             version = COALESCE(cloud_sync_records.version, 1) + 1`
        )
        .bind(schoolId, recordId, JSON.stringify(newStudentPayload), ts, myUserId, ts, ts),
      appendChangeLogStmt(db, {
        schoolId,
        entity: "students",
        recordId,
        operation: "upsert",
        time: ts,
        updatedBy: myUserId,
      }),
      db
        .prepare(
          `UPDATE users
           SET linked_student_ids_json = ?, updated_at = ?, version = COALESCE(version, 1) + 1
           WHERE id = ? AND deleted_at IS NULL`
        )
        .bind(JSON.stringify(idsArr), ts, myUserId),
    ]);
  } catch {
    return Array.from(explicitIds);
  }
  return idsArr;
}

/**
 * Ensure a Staff-role Auth user (Teacher, Bursar, HeadTeacher, TenantAdmin, Admissions)
 * is linked to exactly ONE staff record in D1 (cloud_sync_records table_name='staff').
 * Never creates duplicates when an admin created a staff record first and the user
 * logs in with the same username, email, or full name.
 */
async function ensureStaffRecordAndLinkInCloud(
  db: D1Database,
  schoolId: string,
  params: {
    userId: string;
    username: string;
    fullName: string;
    role: string;
    email?: string | null;
    phone?: string | null;
  }
): Promise<void> {
  const role = String(params.role || "").trim();
  if (!role || role === "Student" || role === "Parent" || role === "PlatformOwner") return;

  const myUserId = String(params.userId || "").trim();
  const myUsername = normalizeCompactId(params.username);
  const myEmail = normalizeNameForMatch(params.email);
  const myFullName = normalizeNameForMatch(params.fullName);

  const staffRows = await db
    .prepare(
      `SELECT record_id, payload, version FROM cloud_sync_records
       WHERE LOWER(school_id) = LOWER(?) AND table_name = 'staff' AND deleted_at IS NULL`
    )
    .bind(schoolId)
    .all<{ record_id: string; payload: string; version: number | null }>();

  const parsed: Array<{
    recordId: string;
    data: Record<string, unknown>;
    numId: number;
  }> = [];
  let maxNumId = 0;

  for (const row of staffRows.results || []) {
    try {
      const data = JSON.parse(row.payload) as Record<string, unknown>;
      if (!data || typeof data !== "object") continue;
      const numId = Number(data.id ?? row.record_id);
      if (Number.isFinite(numId) && numId > maxNumId) maxNumId = numId;
      parsed.push({
        recordId: String(row.record_id),
        data,
        numId: Number.isFinite(numId) && numId > 0 ? numId : 0,
      });
    } catch {
      // ignore malformed payload
    }
  }

  const matched =
    parsed.find((s) => myUserId && String(s.data.userId || "").trim() === myUserId) ||
    parsed.find((s) => {
      const uid = String(s.data.userId || "").trim();
      if (uid && uid !== myUserId) return false;
      const uname = normalizeCompactId(s.data.username);
      const email = normalizeNameForMatch(s.data.email);
      const fname = normalizeNameForMatch(s.data.fullName);
      return (
        (!!myUsername && uname === myUsername) ||
        (!!myEmail && email === myEmail) ||
        (!!myFullName && fname === myFullName)
      );
    });

  const ts = nowIso();
  const mapRoleTitle = (r: string): string => {
    if (r === "Teacher") return "Teacher";
    if (r === "Bursar") return "Bursar";
    if (r === "HeadTeacher") return "Principal";
    if (r === "TenantAdmin") return "Administrator";
    if (r === "Admissions") return "Support Staff";
    return "Other";
  };

  if (matched) {
    const needsBackfill =
      String(matched.data.userId || "").trim() !== myUserId ||
      (!String(matched.data.username || "").trim() && !!params.username) ||
      (!String(matched.data.email || "").trim() && !!params.email) ||
      (!String(matched.data.contact || "").trim() && !!params.phone);
    if (!needsBackfill) return;
    const updatedPayload = {
      ...matched.data,
      userId: myUserId,
      username: String(matched.data.username || params.username || "").trim(),
      email: String(matched.data.email || params.email || "").trim() || undefined,
      contact: String(matched.data.contact || params.phone || "").trim() || undefined,
      updatedAt: ts,
    };
    try {
      await db.batch([
        db
          .prepare(
            `UPDATE cloud_sync_records
             SET payload = ?, updated_at = ?, updated_by = ?, server_time = ?, version = COALESCE(version, 1) + 1
             WHERE LOWER(school_id) = LOWER(?) AND table_name = 'staff' AND record_id = ? AND deleted_at IS NULL`
          )
          .bind(JSON.stringify(updatedPayload), ts, myUserId, ts, schoolId, matched.recordId),
        appendChangeLogStmt(db, {
          schoolId,
          entity: "staff",
          recordId: matched.recordId,
          operation: "upsert",
          time: ts,
          updatedBy: myUserId,
        }),
      ]);
    } catch {
      // non-fatal best-effort link backfill
    }
    return;
  }

  const nextId = maxNumId > 0 ? maxNumId + 1 : 1001;
  const recordId = String(nextId);
  const newStaffPayload = {
    id: nextId,
    schoolId,
    userId: myUserId,
    username: String(params.username || "").trim(),
    fullName: String(params.fullName || params.username || `Staff ${nextId}`).trim(),
    title: mapRoleTitle(role),
    email: params.email?.trim() || undefined,
    contact: params.phone?.trim() || undefined,
    status: "Active",
    autoSyncedFromAuth: true,
    updatedAt: ts,
  };

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO cloud_sync_records (school_id, table_name, record_id, payload, updated_at, deleted_at, updated_by, version, device_time, server_time)
           VALUES (?, 'staff', ?, ?, ?, NULL, ?, 1, ?, ?)
           ON CONFLICT(school_id, table_name, record_id) DO UPDATE SET
             payload = excluded.payload,
             updated_at = excluded.updated_at,
             deleted_at = NULL,
             updated_by = excluded.updated_by,
             server_time = excluded.server_time,
             version = COALESCE(cloud_sync_records.version, 1) + 1`
        )
        .bind(schoolId, recordId, JSON.stringify(newStaffPayload), ts, myUserId, ts, ts),
      appendChangeLogStmt(db, {
        schoolId,
        entity: "staff",
        recordId,
        operation: "upsert",
        time: ts,
        updatedBy: myUserId,
      }),
    ]);
  } catch {
    // non-fatal
  }
}

/**
 * Resolve all Student IDs and record IDs linked strictly to an authenticated Parent user.
 */
async function resolveParentStudentIdsFromCloud(
  db: D1Database,
  schoolId: string,
  session: SessionRow
): Promise<{
  studentIds: Set<number>;
  recordIds: Set<string>;
}> {
  const studentIds = new Set<number>(parseLinkedStudentIds(session.linked_student_ids_json) || []);
  const recordIds = new Set<string>();
  const myUserId = session.user_id;
  const myFullName = normalizeNameForMatch(session.full_name);

  let myEmail = "";
  let myPhoneDigits = "";
  try {
    const uRow = await db
      .prepare(`SELECT email, phone FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1`)
      .bind(myUserId)
      .first<{ email: string | null; phone: string | null }>();
    myEmail = normalizeNameForMatch(uRow?.email);
    myPhoneDigits = String(uRow?.phone || "").replace(/\D/g, "");
  } catch {
    // ignore
  }

  const studentRows = await db
    .prepare(
      `SELECT record_id, payload FROM cloud_sync_records
       WHERE LOWER(school_id) = LOWER(?) AND table_name = 'students' AND deleted_at IS NULL`
    )
    .bind(schoolId)
    .all<{ record_id: string; payload: string }>();

  for (const row of studentRows.results || []) {
    try {
      const data = JSON.parse(row.payload) as Record<string, unknown>;
      if (!data || typeof data !== "object") continue;
      const numId = Number(data.id ?? row.record_id);
      const guardians = Array.isArray(data.guardianData)
        ? (data.guardianData as Array<Record<string, unknown>>)
        : [];
      const guardianMatched = guardians.some((g) => {
        if (g.userId && g.userId === myUserId) return true;
        if (myFullName && normalizeNameForMatch(g.name) === myFullName) return true;
        if (myEmail && normalizeNameForMatch(g.email) === myEmail) return true;
        if (myPhoneDigits && myPhoneDigits.length >= 7) {
          const gPhone = String(g.phone || "").replace(/\D/g, "");
          if (gPhone && gPhone.length >= 7 && (gPhone.endsWith(myPhoneDigits.slice(-7)) || myPhoneDigits.endsWith(gPhone.slice(-7)))) {
            return true;
          }
        }
        return false;
      });
      if (guardianMatched || (Number.isFinite(numId) && studentIds.has(numId))) {
        if (Number.isFinite(numId) && numId > 0) studentIds.add(numId);
        recordIds.add(row.record_id);
      }
    } catch {
      // ignore invalid student row
    }
  }

  return { studentIds, recordIds };
}

function appendChangeLogStmt(
  db: D1Database,
  params: {
    schoolId: string;
    entity: string;
    recordId: string;
    operation: "upsert" | "delete";
    time: string;
    updatedBy?: string | null;
  }
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO change_log (school_id, entity, record_id, operation, time, updated_by)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      params.schoolId,
      params.entity,
      params.recordId,
      params.operation,
      params.time,
      params.updatedBy ?? null
    );
}

function writeAuditStmt(
  db: D1Database,
  params: {
    schoolId: string | null;
    actorId: string | null;
    actorName: string;
    action: string;
    entityType?: string;
    entityId?: string;
    details: string;
    request?: Request;
    time?: string;
  }
): D1PreparedStatement {
  const ip = params.request?.headers.get("CF-Connecting-IP") || null;
  return db
    .prepare(
      `INSERT INTO audit_logs (id, school_id, actor_id, actor_name, action, entity_type, entity_id, details, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      params.schoolId ?? null,
      params.actorId ?? null,
      params.actorName,
      params.action,
      params.entityType ?? null,
      params.entityId ?? null,
      params.details,
      ip,
      params.time || nowIso()
    );
}

/**
 * Resolve homeroom classes + subject-teacher classes & subjects strictly for an authenticated Teacher.
 */
async function resolveTeacherAccessFromCloud(
  db: D1Database,
  schoolId: string,
  session: SessionRow
): Promise<{
  classIds: Set<number>;
  homeroomClassIds: Set<number>;
  subjectsByClass: Map<number, Set<string>>;
}> {
  const classIds = new Set<number>(parseLinkedStudentIds(session.assigned_class_ids_json) || []);
  const homeroomClassIds = new Set<number>(parseLinkedStudentIds(session.assigned_class_ids_json) || []);
  const subjectsByClass = new Map<number, Set<string>>();

  const myUserId = session.user_id;
  const myUsername = normalizeNameForMatch(session.username);
  const myName = normalizeNameForMatch(session.full_name);
  const myNameBare = normalizeTeacherNameForMatch(session.full_name);

  const teacherMatches = (entry: { teacherId?: unknown; teacherUsername?: unknown; teacherName?: unknown }): boolean => {
    if (entry.teacherId && String(entry.teacherId).trim() === myUserId) return true;
    const uname = normalizeNameForMatch(entry.teacherUsername);
    if (myUsername && uname && uname === myUsername) return true;
    const tName = normalizeNameForMatch(entry.teacherName);
    if (myName && tName && tName === myName) return true;
    const tBare = normalizeTeacherNameForMatch(entry.teacherName);
    if (myNameBare && tBare && tBare === myNameBare) return true;
    return false;
  };

  const classRows = await db
    .prepare(
      `SELECT id, class_num_id, name, legacy_teacher_num_id, assigned_teacher_name,
              subject_teachers_json, courses_json
       FROM classes
       WHERE LOWER(school_id) = LOWER(?) AND deleted_at IS NULL AND status != 'Archived'`
    )
    .bind(schoolId)
    .all<{
      id: string;
      class_num_id: number | null;
      name: string;
      legacy_teacher_num_id: number | null;
      assigned_teacher_name: string | null;
      subject_teachers_json: string | null;
      courses_json: string | null;
    }>();

  for (const row of classRows.results || []) {
    try {
      const cid = Number(row.class_num_id ?? row.id);
      if (!Number.isFinite(cid) || cid <= 0) continue;

      if (teacherMatches({ teacherId: row.legacy_teacher_num_id, teacherName: row.assigned_teacher_name })) {
        classIds.add(cid);
        homeroomClassIds.add(cid);
      }

      const subjectTeachers = safeParseJsonArray(row.subject_teachers_json);
      for (const st of subjectTeachers) {
        if (
          teacherMatches({
            teacherId: st.teacherId,
            teacherUsername: st.teacherUsername,
            teacherName: st.teacherName,
          })
        ) {
          classIds.add(cid);
          const subj = normalizeNameForMatch(st.subject);
          if (subj) {
            if (!subjectsByClass.has(cid)) subjectsByClass.set(cid, new Set<string>());
            subjectsByClass.get(cid)!.add(subj);
          }
        }
      }

      const courses = safeParseJsonArray(row.courses_json);
      for (const co of courses) {
        if (teacherMatches({ teacherId: co.lecturerId, teacherName: co.lecturer })) {
          classIds.add(cid);
          const code = normalizeNameForMatch(co.code || co.title);
          if (code) {
            if (!subjectsByClass.has(cid)) subjectsByClass.set(cid, new Set<string>());
            subjectsByClass.get(cid)!.add(code);
          }
        }
      }
    } catch {
      // ignore invalid class JSON
    }
  }

  return { classIds, homeroomClassIds, subjectsByClass };
}

async function resolveTeacherClassIdsFromCloud(
  db: D1Database,
  schoolId: string,
  session: SessionRow
): Promise<Set<number>> {
  const access = await resolveTeacherAccessFromCloud(db, schoolId, session);
  return access.classIds;
}

function safeParseJsonArray(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
  } catch {
    return [];
  }
}

function resolveStrictSchoolId(
  session: SessionRow,
  requestedSchoolId?: string | null
): { schoolId: string | null; forbidden?: boolean } {
  const isOwner = session.is_platform_owner === 1 || session.role === "PlatformOwner";
  const requested = requestedSchoolId?.trim();
  if (requested && !isOwner) {
    if (!session.active_school_id || requested.toLowerCase() !== session.active_school_id.toLowerCase()) {
      return { schoolId: null, forbidden: true };
    }
  }
  if (isOwner && requested) return { schoolId: requested };
  return { schoolId: session.active_school_id || (isOwner ? "comfort-academy" : null) };
}

interface ClassDbRow {
  id: string;
  school_id: string;
  class_num_id: number | null;
  name: string;
  level: string | null;
  academic_year: string | null;
  class_teacher_id: string | null;
  legacy_teacher_num_id: number | null;
  assigned_teacher_name: string | null;
  subject_teachers_json: string | null;
  courses_json: string | null;
  timetable_json: string | null;
  fee_amount: number | null;
  lms_url: string | null;
  class_performance_note: string | null;
  class_performance_updated_at: string | null;
  class_performance_updated_by: string | null;
  campus_id: string | null;
  status: string | null;
  version: number | null;
  created_by: string | null;
  updated_by: string | null;
  archived_at: string | null;
  archived_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function mapClassRowToClient(row: ClassDbRow) {
  const numId =
    row.class_num_id !== null && row.class_num_id !== undefined && Number(row.class_num_id) > 0
      ? Number(row.class_num_id)
      : undefined;
  const isArchived = row.status === "Archived" || !!row.deleted_at;
  return {
    id: numId,
    syncId: String(row.id),
    schoolId: String(row.school_id),
    campusId: row.campus_id || "main",
    name: String(row.name || ""),
    level: row.level || undefined,
    academicYear: row.academic_year || "2026",
    teacherId:
      row.legacy_teacher_num_id !== null && row.legacy_teacher_num_id !== undefined
        ? Number(row.legacy_teacher_num_id)
        : undefined,
    classTeacherId: row.class_teacher_id || undefined,
    assignedTeacherName: row.assigned_teacher_name || undefined,
    subjectTeachers: safeParseJsonArray(row.subject_teachers_json),
    courses: safeParseJsonArray(row.courses_json),
    timetable: safeParseJsonArray(row.timetable_json),
    feeAmount:
      row.fee_amount !== null && row.fee_amount !== undefined && Number.isFinite(Number(row.fee_amount))
        ? Number(row.fee_amount)
        : undefined,
    lmsUrl: row.lms_url || undefined,
    classPerformanceNote: row.class_performance_note || undefined,
    classPerformanceUpdatedAt: row.class_performance_updated_at || undefined,
    classPerformanceUpdatedBy: row.class_performance_updated_by || undefined,
    status: (isArchived ? "Archived" : "Active") as "Active" | "Archived",
    version: Number(row.version || 1),
    syncStatus: "Synced" as const,
    createdBy: row.created_by || undefined,
    updatedBy: row.updated_by || undefined,
    archivedAt: row.archived_at || row.deleted_at || undefined,
    archivedBy: row.archived_by || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function nextClassNumIdForSchool(db: D1Database, schoolId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(MAX(class_num_id), 0) AS maxNum FROM classes WHERE LOWER(school_id) = LOWER(?)`
    )
    .bind(schoolId)
    .first<{ maxNum: number }>();
  return Math.max(0, Number(row?.maxNum || 0)) + 1;
}

async function findClassRowInSchool(
  db: D1Database,
  schoolId: string,
  identifier: string
): Promise<ClassDbRow | null> {
  const clean = identifier.trim();
  if (!clean) return null;
  const numericCandidate = /^\d+$/.test(clean) ? Number(clean) : null;
  if (numericCandidate !== null && Number.isFinite(numericCandidate)) {
    return db
      .prepare(
        `SELECT * FROM classes
         WHERE LOWER(school_id) = LOWER(?) AND (id = ? OR class_num_id = ?)
         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
         LIMIT 1`
      )
      .bind(schoolId, clean, numericCandidate, clean)
      .first<ClassDbRow>();
  }
  return db
    .prepare(
      `SELECT * FROM classes WHERE LOWER(school_id) = LOWER(?) AND id = ? LIMIT 1`
    )
    .bind(schoolId, clean)
    .first<ClassDbRow>();
}

function summarizeClassChanges(prev: ClassDbRow, next: Record<string, unknown>): string {
  const changed: string[] = [];
  if (next.name !== undefined && String(next.name).trim() !== String(prev.name || "")) changed.push("name");
  if (next.assignedTeacherName !== undefined && String(next.assignedTeacherName || "") !== String(prev.assigned_teacher_name || "")) {
    changed.push("teacher");
  }
  if (next.subjectTeachers !== undefined && JSON.stringify(safeParseJsonArray(next.subjectTeachers)) !== String(prev.subject_teachers_json || "[]")) {
    changed.push("subjectTeachers");
  }
  if (next.courses !== undefined && JSON.stringify(safeParseJsonArray(next.courses)) !== String(prev.courses_json || "[]")) {
    changed.push("courses");
  }
  if (next.timetable !== undefined && JSON.stringify(safeParseJsonArray(next.timetable)) !== String(prev.timetable_json || "[]")) {
    changed.push("timetable");
  }
  if (next.feeAmount !== undefined && Number(next.feeAmount || 0) !== Number(prev.fee_amount || 0)) {
    changed.push("feeAmount");
  }
  if (next.lmsUrl !== undefined && String(next.lmsUrl || "") !== String(prev.lms_url || "")) {
    changed.push("lmsUrl");
  }
  if (next.classPerformanceNote !== undefined && String(next.classPerformanceNote || "") !== String(prev.class_performance_note || "")) {
    changed.push("classPerformanceNote");
  }
  return changed.length > 0 ? changed.join(", ") : "metadata";
}

function noticeVisibleToUser(
  noticeData: Record<string, unknown>,
  role: string,
  studentIds?: Set<number>
): boolean {
  const audience = String(noticeData.audience || "All");
  const isStaffAdmin = role === "PlatformOwner" || role === "TenantAdmin" || role === "HeadTeacher";
  if (!isStaffAdmin) {
    if (role === "Teacher" && audience !== "All" && audience !== "Teachers") return false;
    if (role === "Bursar" && audience !== "All" && audience !== "Teachers" && audience !== "Bursar") return false;
    if (role === "Admissions" && audience !== "All" && audience !== "Teachers") return false;
    if (role === "Student" && audience !== "All" && audience !== "Students") return false;
    if (role === "Parent" && audience !== "All" && audience !== "Parents") return false;
  }
  const targetStudents = Array.isArray(noticeData.targetStudentIds)
    ? noticeData.targetStudentIds.map((x) => Number(x)).filter((n) => Number.isFinite(n))
    : [];
  if ((role === "Student" || role === "Parent") && targetStudents.length > 0 && studentIds) {
    return targetStudents.some((id) => studentIds.has(id));
  }
  return true;
}

async function generateOfficialReceiptNumber(db: D1Database, schoolId: string): Promise<string> {
  const year = new Date().getUTCFullYear();
  const { results } = await db
    .prepare(
      `SELECT payload FROM cloud_sync_records
       WHERE LOWER(school_id) = LOWER(?) AND table_name IN ('fees', 'paymentProofs') AND deleted_at IS NULL`
    )
    .bind(schoolId)
    .all<{ payload: string }>();

  const used = new Set<string>();
  let maxSeq = 0;
  for (const r of results || []) {
    try {
      const p = JSON.parse(r.payload) as Record<string, unknown>;
      const candidates = [String(p.receiptNumber || ""), String(p.officialReceiptNumber || "")];
      for (const c of candidates) {
        if (!c) continue;
        used.add(c);
        const m = c.match(/^REC-\d{4}-(\d+)$/i);
        if (m) {
          const num = parseInt(m[1], 10);
          if (Number.isFinite(num) && num > maxSeq) maxSeq = num;
        }
      }
    } catch {
      // ignore
    }
  }
  let next = maxSeq + 1;
  while (true) {
    const candidate = `REC-${year}-${String(next).padStart(4, "0")}`;
    if (!used.has(candidate)) return candidate;
    next += 1;
  }
}

async function findDuplicatePaymentWarning(
  db: D1Database,
  schoolId: string,
  params: {
    reference?: string;
    studentId?: number;
    amount?: number;
    date?: string;
    excludeRecordId?: string;
  }
): Promise<string | undefined> {
  const ref = normalizeNameForMatch(params.reference);
  const studentId = Number(params.studentId || 0);
  const amount = Number(params.amount || 0);
  const dateStr = String(params.date || "").slice(0, 10);

  const { results } = await db
    .prepare(
      `SELECT table_name, record_id, payload FROM cloud_sync_records
       WHERE LOWER(school_id) = LOWER(?) AND table_name IN ('fees', 'paymentProofs') AND deleted_at IS NULL`
    )
    .bind(schoolId)
    .all<{ table_name: string; record_id: string; payload: string }>();

  for (const r of results || []) {
    if (params.excludeRecordId && r.record_id === params.excludeRecordId) continue;
    try {
      const p = JSON.parse(r.payload) as Record<string, unknown>;
      if (p.reversalStatus === "Reversed" || p.status === "Rejected") continue;
      const existingRef = normalizeNameForMatch(p.reference || p.paymentReference);
      if (ref && existingRef && ref === existingRef) {
        return `Duplicate reference "${params.reference}" already exists on ${r.table_name} #${r.record_id}.`;
      }
      const exStudent = Number(p.studentId || 0);
      const exAmount = Number(p.amount || 0);
      const exDate = String(p.date || "").slice(0, 10);
      if (
        studentId > 0 &&
        amount > 0 &&
        dateStr &&
        exStudent === studentId &&
        Math.abs(exAmount - amount) < 0.01 &&
        exDate === dateStr
      ) {
        return `Possible duplicate: ${p.studentName || `Student #${studentId}`} already has a ${amount} payment on ${dateStr}.`;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

const schoolVersionCache = new Map<string, { version: string; at: number }>();
const SCHOOL_VERSION_CACHE_MS = 2500;

async function computeSchoolSyncVersion(db: D1Database, schoolId: string): Promise<string> {
  const key = schoolId.toLowerCase();
  const cached = schoolVersionCache.get(key);
  if (cached && Date.now() - cached.at < SCHOOL_VERSION_CACHE_MS) {
    return cached.version;
  }
  let version = "0";
  try {
    const row = await db
      .prepare(
        `SELECT MAX(u) AS version FROM (
           SELECT MAX(updated_at) AS u FROM cloud_sync_records WHERE LOWER(school_id) = LOWER(?)
           UNION ALL
           SELECT MAX(updated_at) AS u FROM classes WHERE LOWER(school_id) = LOWER(?)
           UNION ALL
           SELECT MAX(updated_at) AS u FROM assignments WHERE LOWER(school_id) = LOWER(?)
           UNION ALL
           SELECT MAX(updated_at) AS u FROM assignment_submissions WHERE LOWER(school_id) = LOWER(?)
           UNION ALL
           SELECT MAX(updated_at) AS u FROM schools WHERE LOWER(id) = LOWER(?)
           UNION ALL
           SELECT MAX(updated_at) AS u FROM user_school_memberships WHERE LOWER(school_id) = LOWER(?)
           UNION ALL
           SELECT MAX(u.updated_at) AS u
           FROM users u
           INNER JOIN user_school_memberships m ON m.user_id = u.id
           WHERE LOWER(m.school_id) = LOWER(?)
         )`
      )
      .bind(schoolId, schoolId, schoolId, schoolId, schoolId, schoolId, schoolId)
      .first<{ version: string | null }>();
    version = row?.version || "0";
  } catch (unionErr) {
    // Fallback for legacy/partially migrated schemas where one table may lack updated_at
    console.error("computeSchoolSyncVersion UNION fallback:", unionErr);
    schemaReady = false;
    cachedHealthMeta = null;
    const queries = [
      db.prepare(`SELECT MAX(updated_at) AS u FROM cloud_sync_records WHERE LOWER(school_id) = LOWER(?)`).bind(schoolId),
      db.prepare(`SELECT MAX(updated_at) AS u FROM classes WHERE LOWER(school_id) = LOWER(?)`).bind(schoolId),
      db.prepare(`SELECT MAX(updated_at) AS u FROM assignments WHERE LOWER(school_id) = LOWER(?)`).bind(schoolId),
      db.prepare(`SELECT MAX(updated_at) AS u FROM assignment_submissions WHERE LOWER(school_id) = LOWER(?)`).bind(schoolId),
      db.prepare(`SELECT MAX(updated_at) AS u FROM schools WHERE LOWER(id) = LOWER(?)`).bind(schoolId),
      db.prepare(`SELECT MAX(updated_at) AS u FROM user_school_memberships WHERE LOWER(school_id) = LOWER(?)`).bind(schoolId),
      db
        .prepare(
          `SELECT MAX(u.updated_at) AS u
           FROM users u
           INNER JOIN user_school_memberships m ON m.user_id = u.id
           WHERE LOWER(m.school_id) = LOWER(?)`
        )
        .bind(schoolId),
    ];
    const settled = await Promise.allSettled(queries.map((q) => q.first<{ u: string | null }>()));
    let maxVal = "";
    let anySucceeded = false;
    for (const s of settled) {
      if (s.status === "fulfilled") {
        anySucceeded = true;
        const candidate = s.value?.u || "";
        if (candidate && candidate > maxVal) maxVal = candidate;
      }
    }
    if (!anySucceeded) {
      throw unionErr;
    }
    version = maxVal || "0";
  }
  schoolVersionCache.set(key, { version, at: Date.now() });
  return version;
}

function subtractMsIso(iso: string, ms: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(Math.max(0, t - ms)).toISOString();
}

function sanitizeSchoolRow(s: Record<string, unknown>) {
  return {
    id: s.id,
    name: s.name,
    motto: s.motto || "",
    logo: s.logo_url || "/pwa-512x512.png",
    phone: s.phone || "",
    email: s.email || "",
    website: s.website || undefined,
    level: s.level,
    ownership: s.ownership,
    status: s.status,
    currency: s.currency_code || "USD",
    address: s.physical_address || "",
    createdAt: s.created_at,
  };
}

async function handleApiRequest(request: Request, env: Env, url: URL): Promise<Response> {
    try {
      if (!env?.DB) {
        return Response.json(
          {
            error:
              "Cloudflare D1 database binding 'DB' is not attached to this Worker. Bind 'comfort-school-manager' as 'DB' in Cloudflare Settings -> Bindings.",
            code: "DB_BINDING_MISSING",
          },
          { status: 503 }
        );
      }

      // -------------------------------------------------------------
      // HEALTH CHECK (fast path: verifies D1 directly before heavy routes)
      // -------------------------------------------------------------
      if (url.pathname === "/api/health" && request.method === "GET") {
        let row: { ok?: number } | null = null;
        try {
          row = await env.DB.prepare("SELECT 1 AS ok").first<{ ok?: number }>();
        } catch (pingErr) {
          console.error("Health D1 SELECT 1 error:", pingErr);
          const classified = classifyServerError(pingErr, { method: request.method, path: url.pathname });
          return noStoreJson(
            {
              status: "degraded",
              workerReachable: true,
              dbReachable: false,
              schemaReady: false,
              error: classified.error,
              code: classified.code,
              detailCode: classified.detailCode,
              issue: classified.error,
              issueCode: classified.code,
            },
            503
          );
        }
        await ensureCoreSchema(env.DB);
        const nowMs = Date.now();
        if (!cachedHealthMeta || !schemaReady || nowMs - cachedHealthMeta.checkedAt > HEALTH_SCHEMA_CACHE_MS) {
          let missingTables: string[] = [];
          let missingColumns: string[] = [];
          let issue: string | undefined;
          let issueCode: string | undefined;
          try {
            const inspected = await inspectSchemaState(env.DB);
            missingTables = inspected.missingTables;
            missingColumns = inspected.missingColumns;
            if (lastSchemaError) {
              const classified = classifyServerError(new Error(lastSchemaError), {
                method: request.method,
                path: url.pathname,
              });
              issue = classified.error;
              issueCode = classified.code;
            }
          } catch (healthErr) {
            console.error("Health schema inspection error:", healthErr);
            const classified = classifyServerError(healthErr, {
              method: request.method,
              path: url.pathname,
            });
            issue = classified.error;
            issueCode = classified.code;
          }
          const ready = missingTables.length === 0 && missingColumns.length === 0 && !issueCode;
          cachedHealthMeta = {
            ready,
            missingTables,
            missingColumns,
            issue,
            issueCode,
            checkedAt: nowMs,
          };
        }
        return noStoreJson({
          status: cachedHealthMeta.ready ? "ok" : "degraded",
          workerReachable: true,
          db: row,
          dbReachable: !!row,
          schemaReady: cachedHealthMeta.ready,
          missingTables: cachedHealthMeta.missingTables,
          missingColumns: cachedHealthMeta.missingColumns,
          issue: cachedHealthMeta.issue,
          issueCode: cachedHealthMeta.issueCode,
        });
      }

      // -------------------------------------------------------------
      // D1 SCHEMA VALIDATION DIAGNOSTICS (Read-only, runs before ensureCoreSchema gate)
      // -------------------------------------------------------------
      if (url.pathname === "/api/diagnostics/schema" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);
        const DIAG_ROLES = new Set(["PlatformOwner", "TenantAdmin", "HeadTeacher"]);
        if (!DIAG_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }
        const report = await runDeepSchemaDiagnostics(env.DB);
        return noStoreJson(report);
      }

      if (url.pathname === "/api/diagnostics/schema/repair" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);
        const REPAIR_ROLES = new Set(["PlatformOwner", "TenantAdmin"]);
        if (!REPAIR_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }
        schemaReady = false;
        cachedHealthMeta = null;
        let repairError: string | undefined;
        try {
          await ensureCoreSchema(env.DB, { force: true });
          if (lastSchemaError) {
            repairError = classifyServerError(new Error(lastSchemaError)).error;
          }
        } catch (repErr) {
          repairError = classifyServerError(repErr).error;
        }
        await writeAudit(env, {
          schoolId: session.active_school_id || null,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "D1_SCHEMA_REPAIR",
          entityType: "database",
          entityId: "core-schema",
          details: repairError
            ? `Triggered D1 schema auto-repair with error: ${repairError}`
            : "Triggered D1 schema auto-repair successfully.",
          request,
        });
        const report = await runDeepSchemaDiagnostics(env.DB);
        return noStoreJson({ ...report, repairAttempted: true, repairError });
      }

      // Ensure core multi-school auth tables exist (2 D1 calls on healthy DB, single-flight)
      await ensureCoreSchema(env.DB);

      // -------------------------------------------------------------
      // REGISTER SCHOOL (+ initial TenantAdmin or bootstrap SuperAdmin)
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/register-school" && request.method === "POST") {
        const body = await readJson<{
          schoolId?: string;
          schoolName?: string;
          motto?: string;
          address?: string;
          phone?: string;
          email?: string;
          website?: string;
          level?: string;
          ownership?: string;
          currency?: string;
          adminName?: string;
          adminUsername?: string;
          adminPhone?: string;
          adminEmail?: string;
          adminPin?: string;
        }>(request);

        if (!body || !body.schoolName?.trim() || !body.adminName?.trim() || !body.adminUsername?.trim() || !body.adminPin) {
          return Response.json({ error: "Please complete all required school and administrator fields." }, { status: 400 });
        }

        const adminPin = body.adminPin;
        if (adminPin.length < 6) {
          return Response.json({ error: "PIN/password must be at least 6 characters (12+ recommended)." }, { status: 400 });
        }
        if (WEAK_PINS.has(adminPin)) {
          return Response.json({ error: "That PIN is too easy to guess. Choose a stronger PIN or password." }, { status: 400 });
        }

        const allowedLevels = new Set(["ECD", "Primary", "Secondary", "Tertiary", "Combined"]);
        const allowedOwnership = new Set(["Government", "Council", "Mission", "Private", "Other"]);
        const level = allowedLevels.has(body.level || "") ? body.level! : "Combined";
        const ownership = allowedOwnership.has(body.ownership || "") ? body.ownership! : "Private";

        const requestedSlug = body.schoolId?.trim() ? slugifySchoolId(body.schoolId) : slugifySchoolId(body.schoolName);
        const existingSchool = await env.DB.prepare("SELECT id FROM schools WHERE id = ? LIMIT 1")
          .bind(requestedSlug)
          .first<{ id: string }>();

        const adminUsername = normalizeUsername(body.adminUsername);
        if (adminUsername.length < 3) {
          return Response.json({ error: "Admin username must be at least 3 characters." }, { status: 400 });
        }

        const ownerExists = await hasExistingPlatformOwner(env.DB);
        const isBootstrap = !ownerExists && isOwnerAdminUsername(adminUsername);

        let schoolId = requestedSlug;
        if (existingSchool) {
          schoolId = `${requestedSlug}-${Math.floor(100 + Math.random() * 900)}`;
        }

        const existingUser = await env.DB.prepare("SELECT id FROM users WHERE LOWER(username) = ? LIMIT 1")
          .bind(adminUsername)
          .first<{ id: string }>();

        if (existingUser) {
          return Response.json(
            { error: `Username "${adminUsername}" is already taken. Please choose a different username.` },
            { status: 409 }
          );
        }

        const status = isBootstrap ? "Approved" : "Pending";
        const isPlatformOwner = isBootstrap ? 1 : 0;
        const userId = crypto.randomUUID();
        const passwordHash = await hashPassword(adminPin);
        const ts = nowIso();
        const currency = (body.currency || "USD").trim().toUpperCase().slice(0, 8);
        const recoveryCodes = generateRecoveryCodes();

        const ip = request.headers.get("CF-Connecting-IP") || null;
        const recoveryCodeStatements = await Promise.all(
          recoveryCodes.map(async (code) => {
            const codeHash = await sha256Hex(code);
            return env.DB.prepare(
              `INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)`
            ).bind(crypto.randomUUID(), userId, codeHash, ts);
          })
        );

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO schools (id, name, motto, logo_url, phone, email, website, physical_address, level, ownership, status, currency_code, approved_at, created_at, updated_at, version)
             VALUES (?, ?, ?, '/pwa-512x512.png', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
          ).bind(
            schoolId,
            body.schoolName.trim(),
            (body.motto || "Excellence in Education").trim(),
            (body.phone || "").trim(),
            (body.email || "").trim(),
            body.website?.trim() || null,
            (body.address || "").trim(),
            level,
            ownership,
            status,
            currency,
            isBootstrap ? ts : null,
            ts,
            ts
          ),
          env.DB.prepare(
            `INSERT INTO school_settings (id, school_id, system_mode, currency_code, public_contact_address, created_at, updated_at, version)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
          ).bind(crypto.randomUUID(), schoolId, level, currency, (body.address || "").trim(), ts, ts),
          env.DB.prepare(
            `INSERT INTO users (id, username, full_name, email, phone, password_hash, must_change_password, is_platform_owner, status, created_at, updated_at, version)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'Active', ?, ?, 1)`
          ).bind(
            userId,
            adminUsername,
            body.adminName.trim(),
            (body.adminEmail || body.email || "").trim() || null,
            (body.adminPhone || body.phone || "").trim() || null,
            passwordHash,
            isPlatformOwner,
            ts,
            ts
          ),
          env.DB.prepare(
            `INSERT INTO user_school_memberships (id, school_id, user_id, role, is_active, created_at, updated_at, version)
             VALUES (?, ?, ?, 'TenantAdmin', 1, ?, ?, 1)`
          ).bind(crypto.randomUUID(), schoolId, userId, ts, ts),
          ...recoveryCodeStatements,
          env.DB.prepare(
            `INSERT INTO audit_logs (id, school_id, actor_id, actor_name, action, entity_type, entity_id, details, ip_address, created_at)
             VALUES (?, ?, ?, ?, ?, 'school', ?, ?, ?, ?)`
          ).bind(
            crypto.randomUUID(),
            schoolId,
            userId,
            body.adminName.trim(),
            isBootstrap ? "INITIAL_SUPER_ADMIN_REGISTERED" : "SCHOOL_REGISTERED",
            schoolId,
            isBootstrap
              ? `Registered initial Super Admin account for "${body.schoolName.trim()}" (${schoolId}).`
              : `Registered "${body.schoolName.trim()}" (${level}, ${ownership}) with Pending approval status.`,
            ip,
            ts
          ),
        ]);

        return Response.json(
          {
            school: {
              id: schoolId,
              name: body.schoolName.trim(),
              motto: (body.motto || "Excellence in Education").trim(),
              logo: "/pwa-512x512.png",
              phone: (body.phone || "").trim(),
              email: (body.email || "").trim(),
              website: body.website?.trim() || undefined,
              level,
              ownership,
              status,
              currency,
              address: (body.address || "").trim(),
              createdAt: ts,
            },
            user: {
              id: userId,
              schoolId,
              username: adminUsername,
              fullName: body.adminName.trim(),
              role: isBootstrap ? "PlatformOwner" : "TenantAdmin",
              mustChangePin: false,
              isPlatformOwner: isBootstrap,
              email: (body.adminEmail || body.email || "").trim() || undefined,
              phone: (body.adminPhone || body.phone || "").trim() || undefined,
            },
            recoveryCodes,
            requiresApproval: !isBootstrap,
          },
          { status: 201 }
        );
      }

      // -------------------------------------------------------------
      // LOGIN
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/login" && request.method === "POST") {
        const body = await readJson<{
          schoolCode?: string;
          username?: string;
          pin?: string;
        }>(request);

        const schoolCode = (body?.schoolCode || "").trim().toLowerCase();
        const username = normalizeUsername(body?.username || "");
        const pin = body?.pin || "";

        if (!schoolCode || !username || !pin) {
          return Response.json(
            { error: "School code, username, and PIN/password are required." },
            { status: 400 }
          );
        }

        const userRow = await env.DB.prepare(
          `SELECT u.id, u.username, u.full_name, u.email, u.phone, u.password_hash,
                  u.must_change_password, u.is_platform_owner, u.linked_student_ids_json, u.status,
                  m.school_id, m.role
           FROM users u
           LEFT JOIN user_school_memberships m
             ON m.user_id = u.id
            AND LOWER(m.school_id) = ?
            AND m.is_active = 1
            AND m.deleted_at IS NULL
           WHERE LOWER(u.username) = ?
             AND u.deleted_at IS NULL
           LIMIT 1`
        )
          .bind(schoolCode, username)
          .first<UserDbRow>();

        if (!userRow || userRow.status !== "Active") {
          return Response.json(
            { error: "Invalid school code, username, or PIN/password. Please try again." },
            { status: 401 }
          );
        }

        const passwordOk = await verifyPassword(pin, userRow.password_hash);
        if (!passwordOk) {
          return Response.json(
            { error: "Invalid school code, username, or PIN/password. Please try again." },
            { status: 401 }
          );
        }

        const isBootstrap =
          userRow.is_platform_owner !== 1 &&
          isOwnerAdminUsername(userRow.username) &&
          !(await hasExistingPlatformOwner(env.DB));
        const hasPlatformOwner = userRow.is_platform_owner === 1 || isBootstrap;

        if (!hasPlatformOwner && !userRow.school_id) {
          return Response.json(
            { error: "Invalid school code, username, or PIN/password. Please try again." },
            { status: 401 }
          );
        }

        // Resolve target school (PlatformOwner can sign in with any school code)
        const targetSchoolId = userRow.school_id || schoolCode;
        const schoolRow = await env.DB.prepare(
          `SELECT * FROM schools WHERE LOWER(id) = ? AND deleted_at IS NULL LIMIT 1`
        )
          .bind(targetSchoolId.toLowerCase())
          .first<Record<string, unknown>>();

        if (!hasPlatformOwner) {
          if (!schoolRow) {
            return Response.json({ error: "The selected school account could not be found." }, { status: 404 });
          }
          if (schoolRow.status === "Pending") {
            return Response.json(
              { error: `"${schoolRow.name}" is still Pending approval by the Platform Owner. Please wait for approval before signing in.` },
              { status: 403 }
            );
          }
          if (schoolRow.status === "Suspended") {
            return Response.json(
              { error: `"${schoolRow.name}" is currently suspended. Contact the Platform Owner for assistance.` },
              { status: 403 }
            );
          }
        } else if (isBootstrap) {
          const ts = nowIso();
          await env.DB.prepare(
            `UPDATE users SET is_platform_owner = 1, must_change_password = 0, updated_at = ?, version = version + 1 WHERE id = ?`
          )
            .bind(ts, userRow.id)
            .run();
          if (schoolRow && schoolRow.status === "Pending") {
            await env.DB.prepare(
              `UPDATE schools SET status = 'Approved', approved_at = ?, approved_by = ?, updated_at = ?, version = version + 1 WHERE id = ?`
            )
              .bind(ts, userRow.id, ts, schoolRow.id as string)
              .run();
            schoolRow.status = "Approved";
          }
          userRow.is_platform_owner = 1;
          userRow.must_change_password = 0;
          await writeAudit(env, {
            schoolId: schoolRow ? (schoolRow.id as string) : null,
            actorId: userRow.id,
            actorName: userRow.full_name,
            action: "INITIAL_SUPER_ADMIN_ACTIVATED",
            details: `Activated initial @owneradmin Platform Owner access for "${userRow.username}".`,
            request,
          });
        }

        // Only store an existing school_id in user_sessions to satisfy FOREIGN KEY (active_school_id) -> schools(id)
        const sessionSchoolId = schoolRow ? (schoolRow.id as string) : null;
        const resolvedSchoolId = sessionSchoolId || targetSchoolId;
        await env.DB.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`)
          .bind(nowIso(), userRow.id)
          .run();

        const { token, expiresAt } = await createSession(env, userRow.id, sessionSchoolId, request);
        const role = effectiveRole(userRow);
        const maxAgeSeconds = Math.max(60, Math.floor((expiresAt - Date.now()) / 1000));
        const sessionCookie = buildSessionCookie(token, maxAgeSeconds, request, url);

        let linkedStudentIds = parseLinkedStudentIds(userRow.linked_student_ids_json);
        if (role === "Student" && resolvedSchoolId) {
          linkedStudentIds = await ensureStudentRecordAndLinkInCloud(env.DB, resolvedSchoolId, {
            userId: userRow.id,
            username: userRow.username,
            fullName: userRow.full_name,
            linkedStudentIds,
          });
        } else if (role !== "Parent" && role !== "PlatformOwner" && resolvedSchoolId) {
          await ensureStaffRecordAndLinkInCloud(env.DB, resolvedSchoolId, {
            userId: userRow.id,
            username: userRow.username,
            fullName: userRow.full_name,
            role,
            email: userRow.email,
            phone: userRow.phone,
          });
        }

        return noStoreJson(
          {
            token,
            expiresAt,
            user: {
              id: userRow.id,
              schoolId: resolvedSchoolId,
              username: userRow.username,
              fullName: userRow.full_name,
              email: userRow.email || undefined,
              phone: userRow.phone || undefined,
              role,
              mustChangePin: userRow.must_change_password === 1,
              isPlatformOwner: userRow.is_platform_owner === 1,
              linkedStudentIds,
            },
            school: schoolRow ? sanitizeSchoolRow(schoolRow) : null,
          },
          200,
          { "Set-Cookie": sessionCookie }
        );
      }

      // -------------------------------------------------------------
      // LOGOUT (ONLINE-ONLY)
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/logout" && request.method === "POST") {
        const token = extractToken(request);
        if (token) {
          const tokenHash = await sha256Hex(token);
          await env.DB.prepare(
            `UPDATE user_sessions SET revoked_at = ? WHERE token_hash = ?`
          )
            .bind(nowIso(), tokenHash)
            .run();
        }
        return noStoreJson({ ok: true }, 200, {
          "Set-Cookie": buildSessionCookie("", 0, request, url),
        });
      }

      // -------------------------------------------------------------
      // CURRENT SESSION (/api/auth/me)
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/me" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Unauthorized" }, 401);
        }
        let linkedStudentIds = parseLinkedStudentIds(session.linked_student_ids_json);
        if (session.role === "Student" && session.active_school_id) {
          linkedStudentIds = await ensureStudentRecordAndLinkInCloud(env.DB, session.active_school_id, {
            userId: session.user_id,
            username: session.username,
            fullName: session.full_name,
            linkedStudentIds,
          });
        } else if (
          session.role !== "Parent" &&
          session.role !== "PlatformOwner" &&
          session.active_school_id
        ) {
          await ensureStaffRecordAndLinkInCloud(env.DB, session.active_school_id, {
            userId: session.user_id,
            username: session.username,
            fullName: session.full_name,
            role: session.role,
          });
        }
        return noStoreJson({
          user: {
            id: session.user_id,
            schoolId: session.active_school_id || "",
            username: session.username,
            fullName: session.full_name,
            role: session.role,
            isPlatformOwner: session.is_platform_owner === 1,
            mfaVerified: session.mfa_verified === 1,
            expiresAt: Date.parse(session.expires_at),
            linkedStudentIds,
            assignedClassIds: parseLinkedStudentIds(session.assigned_class_ids_json),
          },
        });
      }

      // -------------------------------------------------------------
      // SECOND-STEP SIGN-IN VERIFICATION (ONLINE-ONLY)
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/second-step" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Unauthorized" }, 401);
        }
        const body = await readJson<{ recoveryCode?: string; pin?: string }>(request);
        const recoveryCode = (body?.recoveryCode || "").trim().toUpperCase();
        const pin = body?.pin || "";

        if (!recoveryCode && !pin) {
          return noStoreJson({ error: "Provide a recovery code or confirm your PIN/password." }, 400);
        }

        let verified = false;
        const ts = nowIso();
        if (recoveryCode) {
          const codeHash = await sha256Hex(recoveryCode);
          const match = await env.DB.prepare(
            `SELECT id FROM recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL LIMIT 1`
          )
            .bind(session.user_id, codeHash)
            .first<{ id: string }>();
          if (match) {
            await env.DB.prepare(`UPDATE recovery_codes SET used_at = ? WHERE id = ?`)
              .bind(ts, match.id)
              .run();
            verified = true;
          }
        } else if (pin) {
          const userRow = await env.DB.prepare(`SELECT password_hash FROM users WHERE id = ? LIMIT 1`)
            .bind(session.user_id)
            .first<{ password_hash: string }>();
          if (userRow) {
            verified = await verifyPassword(pin, userRow.password_hash);
          }
        }

        if (!verified) {
          return noStoreJson({ error: "Second-step verification failed." }, 401);
        }

        await env.DB.prepare(`UPDATE user_sessions SET mfa_verified = 1 WHERE id = ?`)
          .bind(session.session_id)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "SECOND_STEP_VERIFIED",
          entityType: "session",
          entityId: session.session_id,
          details: `Verified second-step challenge for "@${session.username}".`,
          request,
        });

        return noStoreJson({ ok: true, mfaVerified: true });
      }

      // -------------------------------------------------------------
      // ACTIVE SESSIONS & REMOTE SIGN-OUT (ONLINE-ONLY)
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/sessions" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);

        const ts = nowIso();
        const { results } = await env.DB.prepare(
          `SELECT id, active_school_id, ip_address, user_agent, mfa_verified, created_at, expires_at
           FROM user_sessions
           WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
           ORDER BY created_at DESC
           LIMIT 50`
        )
          .bind(session.user_id, ts)
          .all<Record<string, unknown>>();

        return noStoreJson({
          sessions: (results || []).map((r) => ({
            id: r.id,
            activeSchoolId: r.active_school_id || null,
            ipAddress: r.ip_address || null,
            userAgent: r.user_agent || null,
            mfaVerified: Number(r.mfa_verified) === 1,
            createdAt: r.created_at,
            expiresAt: r.expires_at,
            isCurrent: r.id === session.session_id,
          })),
        });
      }

      if (url.pathname === "/api/auth/sessions/revoke-others" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);

        const ts = nowIso();
        await env.DB.prepare(
          `UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL`
        )
          .bind(ts, session.user_id, session.session_id)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "REMOTE_SESSIONS_REVOKED",
          entityType: "user",
          entityId: session.user_id,
          details: `Signed out all other active sessions for "@${session.username}".`,
          request,
        });

        return noStoreJson({ ok: true });
      }

      const revokeSessionMatch = url.pathname.match(/^\/api\/auth\/sessions\/([^/]+)\/revoke$/);
      if (revokeSessionMatch && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);

        const targetSessionId = decodeURIComponent(revokeSessionMatch[1]);
        const ts = nowIso();
        await env.DB.prepare(
          `UPDATE user_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL`
        )
          .bind(ts, targetSessionId, session.user_id)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "REMOTE_SESSION_REVOKED",
          entityType: "session",
          entityId: targetSessionId,
          details: `Remotely signed out session ${targetSessionId}.`,
          request,
        });

        return noStoreJson({ ok: true, id: targetSessionId, revokedCurrent: targetSessionId === session.session_id });
      }

      // -------------------------------------------------------------
      // CHANGE PASSWORD / FIRST-LOGIN PIN REPLACEMENT
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/change-password" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        const body = await readJson<{ newPin?: string }>(request);
        const newPin = body?.newPin || "";
        if (newPin.length < 6) {
          return Response.json(
            { error: "Your new password or PIN must be at least 6 characters (12+ recommended)." },
            { status: 400 }
          );
        }
        if (WEAK_PINS.has(newPin)) {
          return Response.json(
            { error: "That PIN is too easy to guess. Please choose a stronger password." },
            { status: 400 }
          );
        }

        const newHash = await hashPassword(newPin);
        await env.DB.prepare(
          `UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ?, version = version + 1 WHERE id = ?`
        )
          .bind(newHash, nowIso(), session.user_id)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "PASSWORD_CHANGED",
          entityType: "user",
          entityId: session.user_id,
          details: `User "${session.username}" updated their password.`,
          request,
        });

        return Response.json({ ok: true });
      }

      // -------------------------------------------------------------
      // SCHOOLS (Authenticated read & PlatformOwner status updates)
      // -------------------------------------------------------------
      if (url.pathname === "/api/schools" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        const query =
          session.role === "PlatformOwner"
            ? env.DB.prepare(
                `SELECT * FROM schools WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 200`
              )
            : env.DB.prepare(
                `SELECT * FROM schools WHERE id = ? AND deleted_at IS NULL LIMIT 1`
              ).bind(session.active_school_id);

        const { results } = await query.all<Record<string, unknown>>();
        return noStoreJson({ schools: results.map(sanitizeSchoolRow) });
      }

      // -------------------------------------------------------------
      // PLATFORM STATS (Strict PlatformOwner RLS across all schools)
      // -------------------------------------------------------------
      if (url.pathname === "/api/platform/stats" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);
        if (session.role !== "PlatformOwner" && session.is_platform_owner !== 1) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }

        const [schoolsRes, usersRes, syncRowsRes, classCountsRes] = await Promise.all([
          env.DB.prepare(`SELECT id, status FROM schools WHERE deleted_at IS NULL`).all<{ id: string; status: string }>(),
          env.DB.prepare(
            `SELECT u.id, u.username, u.full_name, u.email, u.linked_student_ids_json, m.school_id, m.role
             FROM users u
             LEFT JOIN user_school_memberships m ON m.user_id = u.id AND m.is_active = 1 AND m.deleted_at IS NULL
             WHERE u.deleted_at IS NULL`
          ).all<{
            id: string;
            username: string;
            full_name: string;
            email: string | null;
            linked_student_ids_json: string | null;
            school_id: string | null;
            role: string | null;
          }>(),
          env.DB.prepare(
            `SELECT school_id, table_name, record_id, payload
             FROM cloud_sync_records
             WHERE deleted_at IS NULL AND table_name IN ('students', 'staff', 'fees', 'paymentProofs')`
          ).all<{ school_id: string; table_name: string; record_id: string; payload: string }>(),
          env.DB.prepare(
            `SELECT school_id, COUNT(*) AS cnt FROM classes WHERE deleted_at IS NULL AND status != 'Archived' GROUP BY school_id`
          ).all<{ school_id: string; cnt: number }>(),
        ]);

        const bySchool: Record<
          string,
          { students: number; classes: number; staff: number; users: number; feesCollected: number; pendingProofs: number }
        > = {};
        const ensureSchoolBucket = (sid: string) => {
          const key = sid.toLowerCase();
          if (!bySchool[key]) {
            bySchool[key] = { students: 0, classes: 0, staff: 0, users: 0, feesCollected: 0, pendingProofs: 0 };
          }
          return bySchool[key];
        };

        for (const s of schoolsRes.results || []) {
          ensureSchoolBucket(s.id);
        }

        let totalClassesFromTable = 0;
        for (const cc of classCountsRes.results || []) {
          const bucket = ensureSchoolBucket(cc.school_id);
          const countVal = Number(cc.cnt || 0);
          bucket.classes += countVal;
          totalClassesFromTable += countVal;
        }

        let totalUsers = 0;
        const seenUserIds = new Set<string>();
        const studentUsersBySchool = new Map<
          string,
          Array<{ id: string; username: string; fullName: string; linkedStudentIds: number[] }>
        >();
        const staffUsersBySchool = new Map<
          string,
          Array<{ id: string; username: string; fullName: string; role: string; email: string }>
        >();

        for (const u of usersRes.results || []) {
          if (!seenUserIds.has(u.id)) {
            seenUserIds.add(u.id);
            totalUsers += 1;
          }
          if (u.school_id) {
            ensureSchoolBucket(u.school_id).users += 1;
            const skey = u.school_id.toLowerCase();
            if (u.role === "Student") {
              const arr = studentUsersBySchool.get(skey) || [];
              arr.push({
                id: u.id,
                username: u.username,
                fullName: u.full_name,
                linkedStudentIds: parseLinkedStudentIds(u.linked_student_ids_json) || [],
              });
              studentUsersBySchool.set(skey, arr);
            } else if (u.role && u.role !== "Parent" && u.role !== "PlatformOwner") {
              const arr = staffUsersBySchool.get(skey) || [];
              arr.push({
                id: u.id,
                username: u.username,
                fullName: u.full_name,
                role: u.role,
                email: u.email || "",
              });
              staffUsersBySchool.set(skey, arr);
            }
          }
        }

        let totalClasses = totalClassesFromTable;
        let totalFeesCollected = 0;
        let totalPendingProofs = 0;
        const seenStudentKeysBySchool = new Map<string, Array<{ id: string; userId: string; username: string; nationalId: string; fullName: string }>>();
        const seenStaffKeysBySchool = new Map<string, Array<{ id: string; userId: string; username: string; email: string; fullName: string }>>();

        for (const r of syncRowsRes.results || []) {
          const skey = r.school_id.toLowerCase();
          const bucket = ensureSchoolBucket(r.school_id);
          if (r.table_name === "students") {
            try {
              const s = JSON.parse(r.payload) as Record<string, unknown>;
              const list = seenStudentKeysBySchool.get(skey) || [];
              const entry = {
                id: String(s.id ?? r.record_id),
                userId: typeof s.userId === "string" ? s.userId : "",
                username: normalizeCompactId(s.username),
                nationalId: normalizeCompactId(s.nationalId),
                fullName: normalizeNameForMatch(s.fullName),
              };
              const isDup = list.some(
                (ex) =>
                  (entry.id && ex.id === entry.id) ||
                  (entry.userId && ex.userId && ex.userId === entry.userId) ||
                  (entry.username && ex.username && ex.username === entry.username) ||
                  (entry.nationalId && ex.nationalId && ex.nationalId === entry.nationalId) ||
                  (entry.nationalId && ex.username && ex.username === entry.nationalId) ||
                  (entry.username && ex.nationalId && ex.nationalId === entry.username) ||
                  (entry.fullName && ex.fullName && ex.fullName === entry.fullName && (!entry.userId || !ex.userId || entry.userId === ex.userId))
              );
              if (!isDup) {
                list.push(entry);
                seenStudentKeysBySchool.set(skey, list);
              } else {
                const existing = list.find(
                  (ex) =>
                    (entry.id && ex.id === entry.id) ||
                    (entry.userId && ex.userId && ex.userId === entry.userId) ||
                    (entry.fullName && ex.fullName === entry.fullName)
                );
                if (existing) {
                  if (!existing.userId && entry.userId) existing.userId = entry.userId;
                  if (!existing.username && entry.username) existing.username = entry.username;
                  if (!existing.nationalId && entry.nationalId) existing.nationalId = entry.nationalId;
                }
              }
            } catch {
              // ignore invalid JSON
            }
          } else if (r.table_name === "staff") {
            try {
              const st = JSON.parse(r.payload) as Record<string, unknown>;
              const list = seenStaffKeysBySchool.get(skey) || [];
              const entry = {
                id: String(st.id ?? r.record_id),
                userId: typeof st.userId === "string" ? st.userId : "",
                username: normalizeCompactId(st.username),
                email: normalizeNameForMatch(st.email),
                fullName: normalizeNameForMatch(st.fullName),
              };
              const isDup = list.some(
                (ex) =>
                  (entry.id && ex.id === entry.id) ||
                  (entry.userId && ex.userId && ex.userId === entry.userId) ||
                  (entry.username && ex.username && ex.username === entry.username) ||
                  (entry.email && ex.email && ex.email === entry.email) ||
                  (entry.fullName && ex.fullName && ex.fullName === entry.fullName)
              );
              if (!isDup) {
                list.push(entry);
                seenStaffKeysBySchool.set(skey, list);
              }
            } catch {
              // ignore
            }
          } else if (r.table_name === "fees") {
            try {
              const fee = JSON.parse(r.payload) as { amount?: number; status?: string; reversalStatus?: string };
              if (
                fee &&
                (fee.status === "Paid" || fee.status === "Partial") &&
                fee.reversalStatus !== "Reversed"
              ) {
                const amt = Number(fee.amount) || 0;
                bucket.feesCollected += amt;
                totalFeesCollected += amt;
              }
            } catch {
              // ignore invalid fee JSON
            }
          } else if (r.table_name === "paymentProofs") {
            try {
              const proof = JSON.parse(r.payload) as { status?: string };
              if (proof && proof.status === "Pending") {
                bucket.pendingProofs += 1;
                totalPendingProofs += 1;
              }
            } catch {
              // ignore
            }
          }
        }

        // Compute deduplicated totalStudents per school including any unlinked Student Auth accounts
        let totalStudents = 0;
        const allSchoolKeys = new Set<string>([
          ...Object.keys(bySchool),
          ...Array.from(seenStudentKeysBySchool.keys()),
          ...Array.from(studentUsersBySchool.keys()),
        ]);
        for (const skey of allSchoolKeys) {
          const list = seenStudentKeysBySchool.get(skey) || [];
          const studentUsers = studentUsersBySchool.get(skey) || [];
          let extra = 0;
          for (const su of studentUsers) {
            const uComp = normalizeCompactId(su.username);
            const uName = normalizeNameForMatch(su.fullName);
            const matched = list.some(
              (ex) =>
                (ex.userId && ex.userId === su.id) ||
                su.linkedStudentIds.includes(Number(ex.id)) ||
                (uComp && (ex.username === uComp || ex.nationalId === uComp)) ||
                (uName && ex.fullName === uName)
            );
            if (!matched) extra += 1;
          }
          const count = list.length + extra;
          ensureSchoolBucket(skey).students = count;
          totalStudents += count;
        }

        // Compute deduplicated totalStaff per school including any unlinked Staff Auth accounts
        let totalStaff = 0;
        for (const skey of allSchoolKeys) {
          const list = seenStaffKeysBySchool.get(skey) || [];
          const staffUsers = staffUsersBySchool.get(skey) || [];
          let extra = 0;
          for (const su of staffUsers) {
            const uComp = normalizeCompactId(su.username);
            const uName = normalizeNameForMatch(su.fullName);
            const uEmail = normalizeNameForMatch(su.email);
            const matched = list.some(
              (ex) =>
                (ex.userId && ex.userId === su.id) ||
                (uComp && ex.username === uComp) ||
                (uEmail && ex.email === uEmail) ||
                (uName && ex.fullName === uName)
            );
            if (!matched) extra += 1;
          }
          const count = list.length + extra;
          ensureSchoolBucket(skey).staff = count;
          totalStaff += count;
        }

        return noStoreJson({
          verifiedSource: "cloudflare-d1",
          serverTime: nowIso(),
          totals: {
            schools: (schoolsRes.results || []).length,
            pendingSchools: (schoolsRes.results || []).filter((s) => s.status === "Pending").length,
            approvedSchools: (schoolsRes.results || []).filter((s) => s.status === "Approved").length,
            students: totalStudents,
            classes: totalClasses,
            staff: totalStaff,
            users: totalUsers,
            feesCollected: totalFeesCollected,
            pendingProofs: totalPendingProofs,
          },
          bySchool,
        });
      }

      const schoolStatusMatch = url.pathname.match(/^\/api\/schools\/([^/]+)\/status$/);
      if (schoolStatusMatch && request.method === "PATCH") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (session.role !== "PlatformOwner") {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const schoolId = decodeURIComponent(schoolStatusMatch[1]);
        const body = await readJson<{ status?: string }>(request);
        const allowed = new Set(["Pending", "Approved", "Suspended", "Rejected"]);
        if (!body?.status || !allowed.has(body.status)) {
          return Response.json({ error: "Invalid school status." }, { status: 400 });
        }

        const ts = nowIso();
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE schools
             SET status = ?, approved_at = CASE WHEN ? = 'Approved' THEN ? ELSE approved_at END,
                 approved_by = CASE WHEN ? = 'Approved' THEN ? ELSE approved_by END,
                 updated_at = ?, version = version + 1
             WHERE id = ? AND deleted_at IS NULL`
          ).bind(body.status, body.status, ts, body.status, session.user_id, ts, schoolId),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: "school",
            recordId: schoolId,
            operation: "upsert",
            time: ts,
            updatedBy: session.user_id,
          }),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: "SCHOOL_STATUS_UPDATED",
            entityType: "school",
            entityId: schoolId,
            details: `Updated school "${schoolId}" status to ${body.status}.`,
            request,
            time: ts,
          }),
        ]);

        return noStoreJson({ ok: true, id: schoolId, status: body.status });
      }

      // -------------------------------------------------------------
      // USER MANAGEMENT (RBAC: TenantAdmin, HeadTeacher, PlatformOwner)
      // -------------------------------------------------------------
      if (url.pathname === "/api/users" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const query =
          session.role === "PlatformOwner"
            ? env.DB.prepare(
                `SELECT u.id, u.username, u.full_name, u.email, u.phone,
                        u.must_change_password, u.is_platform_owner, u.linked_student_ids_json, u.assigned_class_ids_json, u.status,
                        m.school_id, m.role
                 FROM users u
                 LEFT JOIN user_school_memberships m
                   ON m.user_id = u.id AND m.is_active = 1 AND m.deleted_at IS NULL
                 WHERE u.deleted_at IS NULL
                 ORDER BY u.created_at DESC
                 LIMIT 300`
              )
            : env.DB.prepare(
                `SELECT u.id, u.username, u.full_name, u.email, u.phone,
                        u.must_change_password, u.is_platform_owner, u.linked_student_ids_json, u.assigned_class_ids_json, u.status,
                        m.school_id, m.role
                 FROM users u
                 INNER JOIN user_school_memberships m
                   ON m.user_id = u.id AND LOWER(m.school_id) = LOWER(?) AND m.is_active = 1 AND m.deleted_at IS NULL
                 WHERE u.deleted_at IS NULL
                 ORDER BY u.created_at DESC
                 LIMIT 300`
              ).bind(session.active_school_id);

        const { results } = await query.all<Record<string, unknown>>();
        return noStoreJson({
          users: results.map((r) => ({
            id: r.id,
            schoolId: r.school_id || session.active_school_id,
            username: r.username,
            fullName: r.full_name,
            email: r.email || undefined,
            phone: r.phone || undefined,
            role: r.is_platform_owner === 1 ? "PlatformOwner" : r.role,
            status: String(r.status || "Active"),
            mustChangePin: r.must_change_password === 1,
            linkedStudentIds: parseLinkedStudentIds(r.linked_student_ids_json),
            assignedClassIds: parseLinkedStudentIds(r.assigned_class_ids_json),
          })),
        });
      }

      // -------------------------------------------------------------
      // GOVERNANCE AUDIT LOGS (RBAC: TenantAdmin, HeadTeacher, PlatformOwner)
      // -------------------------------------------------------------
      if (url.pathname === "/api/audit-logs" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const rawLimit = Number(url.searchParams.get("limit") || "100");
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100;
        const actionFilter = (url.searchParams.get("action") || "").trim();

        let query;
        if (session.role === "PlatformOwner") {
          query = actionFilter
            ? env.DB.prepare(
                `SELECT id, school_id, actor_id, actor_name, action, entity_type, entity_id, details, created_at
                 FROM audit_logs
                 WHERE LOWER(action) = LOWER(?)
                 ORDER BY created_at DESC
                 LIMIT ?`
              ).bind(actionFilter, limit)
            : env.DB.prepare(
                `SELECT id, school_id, actor_id, actor_name, action, entity_type, entity_id, details, created_at
                 FROM audit_logs
                 ORDER BY created_at DESC
                 LIMIT ?`
              ).bind(limit);
        } else {
          query = actionFilter
            ? env.DB.prepare(
                `SELECT id, school_id, actor_id, actor_name, action, entity_type, entity_id, details, created_at
                 FROM audit_logs
                 WHERE LOWER(school_id) = LOWER(?) AND LOWER(action) = LOWER(?)
                 ORDER BY created_at DESC
                 LIMIT ?`
              ).bind(session.active_school_id, actionFilter, limit)
            : env.DB.prepare(
                `SELECT id, school_id, actor_id, actor_name, action, entity_type, entity_id, details, created_at
                 FROM audit_logs
                 WHERE LOWER(school_id) = LOWER(?)
                 ORDER BY created_at DESC
                 LIMIT ?`
              ).bind(session.active_school_id, limit);
        }

        const { results } = await query.all<Record<string, unknown>>();
        return noStoreJson({
          logs: results.map((r) => ({
            id: String(r.id),
            schoolId: r.school_id ? String(r.school_id) : undefined,
            actorId: r.actor_id ? String(r.actor_id) : undefined,
            actorName: r.actor_name ? String(r.actor_name) : undefined,
            action: String(r.action || ""),
            entityType: r.entity_type ? String(r.entity_type) : undefined,
            entityId: r.entity_id ? String(r.entity_id) : undefined,
            details: r.details ? String(r.details) : undefined,
            createdAt: String(r.created_at || new Date().toISOString()),
          })),
        });
      }

      if (url.pathname === "/api/audit-logs/event" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);

        const body = await readJson<{
          action?: string;
          entityType?: string;
          entityId?: string;
          details?: string;
        }>(request);

        const ALLOWED_CLIENT_AUDIT_ACTIONS = new Set([
          "HEALTH_NOTE_VIEWED",
          "HEALTH_NOTE_UPDATED",
          "ATTENDANCE_CORRECTED",
          "STUDENT_STATUS_CHANGED",
          "STUDENT_DOCUMENT_ADDED",
          "STUDENT_BULK_IMPORTED",
          "TEACHER_ASSIGNED_TO_CLASS",
        ]);
        const HEALTH_AUDIT_ACTIONS = new Set(["HEALTH_NOTE_VIEWED", "HEALTH_NOTE_UPDATED"]);
        const STAFF_AUDIT_ROLES = new Set(["PlatformOwner", "TenantAdmin", "HeadTeacher", "Teacher"]);

        const action = String(body?.action || "").trim().toUpperCase();
        if (!ALLOWED_CLIENT_AUDIT_ACTIONS.has(action)) {
          return noStoreJson({ error: "Invalid audit action." }, 400);
        }

        if (HEALTH_AUDIT_ACTIONS.has(action)) {
          if (!USER_MANAGER_ROLES.has(session.role)) {
            return noStoreJson({ error: "Forbidden: health note access is restricted." }, 403);
          }
        } else if (action === "TEACHER_ASSIGNED_TO_CLASS") {
          if (!CLASS_WRITE_ROLES.has(session.role)) {
            return noStoreJson({ error: "Forbidden" }, 403);
          }
        } else if (!STAFF_AUDIT_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }

        const schoolId = session.active_school_id || null;
        const entityType = body?.entityType ? String(body.entityType).trim().slice(0, 60) : undefined;
        const entityId = body?.entityId ? String(body.entityId).trim().slice(0, 120) : undefined;
        const details = String(body?.details || "").trim().slice(0, 600);

        await writeAudit(env, {
          schoolId,
          actorId: session.user_id,
          actorName: session.full_name,
          action,
          entityType,
          entityId,
          details,
          request,
        });

        return noStoreJson({ ok: true }, 201);
      }

      if (url.pathname === "/api/users" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const body = await readJson<{
          id?: string;
          schoolId?: string;
          fullName?: string;
          username?: string;
          role?: string;
          email?: string;
          phone?: string;
          tempPin?: string;
          linkedStudentIds?: number[];
        }>(request);

        const fullName = (body?.fullName || "").trim();
        const username = normalizeUsername(body?.username || "");
        const role = body?.role || "Teacher";
        const tempPin = body?.tempPin || "";
        const linkedStudentIds = parseLinkedStudentIds(body?.linkedStudentIds);

        if (!fullName || username.length < 3) {
          return Response.json({ error: "Full name and username (3+ characters) are required." }, { status: 400 });
        }
        if (!ASSIGNABLE_ROLES.has(role)) {
          return Response.json({ error: "Invalid user role." }, { status: 400 });
        }
        if (!/^\d{6}$/.test(tempPin) || WEAK_PINS.has(tempPin)) {
          return Response.json({ error: "Temporary PIN must be a strong 6-digit number." }, { status: 400 });
        }

        // Only PlatformOwner may specify a different schoolId; everyone else is locked to session.active_school_id
        const targetSchoolId =
          session.role === "PlatformOwner" && body?.schoolId?.trim()
            ? body.schoolId.trim().toLowerCase()
            : session.active_school_id;

        if (!targetSchoolId) {
          return Response.json({ error: "Missing active school." }, { status: 400 });
        }

        const existingUser = await env.DB.prepare(
          "SELECT id FROM users WHERE LOWER(username) = ? AND deleted_at IS NULL LIMIT 1"
        )
          .bind(username)
          .first<{ id: string }>();

        if (existingUser) {
          return Response.json({ error: `Username "${username}" is already in use.` }, { status: 409 });
        }

        const userId = body?.id?.trim() || crypto.randomUUID();
        const passwordHash = await hashPassword(tempPin);
        const ts = nowIso();

        await env.DB.prepare(
          `INSERT INTO users (id, username, full_name, email, phone, password_hash, must_change_password, is_platform_owner, linked_student_ids_json, status, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, 'Active', ?, ?, 1)`
        )
          .bind(
            userId,
            username,
            fullName,
            body?.email?.trim() || null,
            body?.phone?.trim() || null,
            passwordHash,
            linkedStudentIds ? JSON.stringify(linkedStudentIds) : null,
            ts,
            ts
          )
          .run();

        await env.DB.prepare(
          `INSERT INTO user_school_memberships (id, school_id, user_id, role, is_active, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 1, ?, ?, 1)`
        )
          .bind(crypto.randomUUID(), targetSchoolId, userId, role, ts, ts)
          .run();

        let finalLinkedStudentIds = linkedStudentIds;
        if (role === "Student") {
          finalLinkedStudentIds = await ensureStudentRecordAndLinkInCloud(env.DB, targetSchoolId, {
            userId,
            username,
            fullName,
            linkedStudentIds,
          });
        } else if (role !== "Parent" && role !== "PlatformOwner") {
          await ensureStaffRecordAndLinkInCloud(env.DB, targetSchoolId, {
            userId,
            username,
            fullName,
            role,
            email: body?.email || null,
            phone: body?.phone || null,
          });
        }

        await writeAudit(env, {
          schoolId: targetSchoolId,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "USER_CREATED",
          entityType: "user",
          entityId: userId,
          details: `Created user "${username}" with role ${role}. First-login password change required.`,
          request,
        });

        return Response.json(
          {
            user: {
              id: userId,
              schoolId: targetSchoolId,
              username,
              fullName,
              email: body?.email?.trim() || undefined,
              phone: body?.phone?.trim() || undefined,
              role,
              mustChangePin: true,
              linkedStudentIds: finalLinkedStudentIds,
            },
          },
          { status: 201 }
        );
      }

      const linkStudentsMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/links$/);
      if (linkStudentsMatch && request.method === "PATCH") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const targetUserId = decodeURIComponent(linkStudentsMatch[1]);
        const body = await readJson<{ linkedStudentIds?: number[] }>(request);
        const linkedStudentIds = parseLinkedStudentIds(body?.linkedStudentIds);

        if (session.role !== "PlatformOwner") {
          const belongs = await env.DB.prepare(
            `SELECT id FROM user_school_memberships
             WHERE user_id = ? AND LOWER(school_id) = LOWER(?) AND is_active = 1 AND deleted_at IS NULL LIMIT 1`
          )
            .bind(targetUserId, session.active_school_id)
            .first();
          if (!belongs) return Response.json({ error: "User not found in your school." }, { status: 404 });
        }

        const ts = nowIso();
        await env.DB.prepare(
          `UPDATE users SET linked_student_ids_json = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL`
        )
          .bind(linkedStudentIds ? JSON.stringify(linkedStudentIds) : null, ts, targetUserId)
          .run();

        return noStoreJson({ ok: true, id: targetUserId, linkedStudentIds: linkedStudentIds || [] });
      }

      const assignClassesMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/classes$/);
      if (assignClassesMatch && request.method === "PATCH") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }

        const targetUserId = decodeURIComponent(assignClassesMatch[1]);
        const body = await readJson<{ assignedClassIds?: number[] }>(request);
        const assignedClassIds = parseLinkedStudentIds(body?.assignedClassIds);

        if (session.role !== "PlatformOwner") {
          const belongs = await env.DB.prepare(
            `SELECT id FROM user_school_memberships
             WHERE user_id = ? AND LOWER(school_id) = LOWER(?) AND is_active = 1 AND deleted_at IS NULL LIMIT 1`
          )
            .bind(targetUserId, session.active_school_id)
            .first();
          if (!belongs) return noStoreJson({ error: "User not found in your school." }, 404);
        }

        const ts = nowIso();
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE users SET assigned_class_ids_json = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL`
          ).bind(assignedClassIds ? JSON.stringify(assignedClassIds) : null, ts, targetUserId),
          writeAuditStmt(env.DB, {
            schoolId: session.active_school_id,
            actorId: session.user_id,
            actorName: session.full_name,
            action: "USER_CLASSES_ASSIGNED",
            entityType: "user",
            entityId: targetUserId,
            details: `Updated assigned class IDs (${(assignedClassIds || []).join(", ") || "none"}) for user ${targetUserId}.`,
            request,
            time: ts,
          }),
        ]);

        return noStoreJson({ ok: true, id: targetUserId, assignedClassIds: assignedClassIds || [] });
      }

      const userStatusMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/status$/);
      if (userStatusMatch && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }

        const targetUserId = decodeURIComponent(userStatusMatch[1]);
        if (targetUserId === session.user_id) {
          return noStoreJson({ error: "You cannot disable your own signed-in account." }, 400);
        }

        const body = await readJson<{ status?: string }>(request);
        if (!body?.status || !["Active", "Disabled"].includes(body.status)) {
          return noStoreJson({ error: "Status must be 'Active' or 'Disabled'." }, 400);
        }

        if (session.role !== "PlatformOwner") {
          const belongs = await env.DB.prepare(
            `SELECT id FROM user_school_memberships
             WHERE user_id = ? AND LOWER(school_id) = LOWER(?) AND is_active = 1 AND deleted_at IS NULL LIMIT 1`
          )
            .bind(targetUserId, session.active_school_id)
            .first();
          if (!belongs) return noStoreJson({ error: "User not found in your school." }, 404);
        }

        const ts = nowIso();
        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(
            `UPDATE users SET status = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL`
          ).bind(body.status, ts, targetUserId),
          writeAuditStmt(env.DB, {
            schoolId: session.active_school_id,
            actorId: session.user_id,
            actorName: session.full_name,
            action: body.status === "Disabled" ? "USER_DISABLED" : "USER_ENABLED",
            entityType: "user",
            entityId: targetUserId,
            details: `Set account ${targetUserId} status to ${body.status}.`,
            request,
            time: ts,
          }),
        ];
        if (body.status === "Disabled") {
          stmts.push(
            env.DB.prepare(
              `UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`
            ).bind(ts, targetUserId)
          );
        }
        await env.DB.batch(stmts);

        return noStoreJson({ ok: true, id: targetUserId, status: body.status });
      }

      const resetPinMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/reset-pin$/);
      if (resetPinMatch && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const targetUserId = decodeURIComponent(resetPinMatch[1]);
        const body = await readJson<{ newPin?: string }>(request);
        const newPin = body?.newPin || "";
        if (!/^\d{6}$/.test(newPin) || WEAK_PINS.has(newPin)) {
          return Response.json({ error: "New temporary PIN must be a strong 6-digit number." }, { status: 400 });
        }

        if (session.role !== "PlatformOwner") {
          const belongs = await env.DB.prepare(
            `SELECT id FROM user_school_memberships
             WHERE user_id = ? AND school_id = ? AND is_active = 1 AND deleted_at IS NULL LIMIT 1`
          )
            .bind(targetUserId, session.active_school_id)
            .first();
          if (!belongs) return Response.json({ error: "User not found in your school." }, { status: 404 });
        }

        const passwordHash = await hashPassword(newPin);
        const ts = nowIso();
        await env.DB.prepare(
          `UPDATE users SET password_hash = ?, must_change_password = 1, updated_at = ?, version = version + 1 WHERE id = ?`
        )
          .bind(passwordHash, ts, targetUserId)
          .run();

        await env.DB.prepare(`UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
          .bind(ts, targetUserId)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "USER_PIN_RESET",
          entityType: "user",
          entityId: targetUserId,
          details: `Reset temporary 6-digit PIN for user ${targetUserId}.`,
          request,
        });

        return Response.json({ ok: true });
      }

      const promoteMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/platform-owner$/);
      if (promoteMatch && request.method === "PATCH") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (session.role !== "PlatformOwner") {
          return Response.json({ error: "Only an existing Super Admin can promote or revoke Super Admin access." }, { status: 403 });
        }

        const targetUserId = decodeURIComponent(promoteMatch[1]);
        const body = await readJson<{ isPlatformOwner?: boolean }>(request);
        const flag = body?.isPlatformOwner ? 1 : 0;

        if (targetUserId === session.user_id && flag === 0) {
          return Response.json({ error: "You cannot revoke your own Super Admin access." }, { status: 400 });
        }

        const ts = nowIso();
        await env.DB.prepare(
          `UPDATE users SET is_platform_owner = ?, updated_at = ?, version = version + 1 WHERE id = ? AND deleted_at IS NULL`
        )
          .bind(flag, ts, targetUserId)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: flag === 1 ? "SUPER_ADMIN_PROMOTED" : "SUPER_ADMIN_REVOKED",
          entityType: "user",
          entityId: targetUserId,
          details: `${flag === 1 ? "Promoted" : "Revoked"} Platform Owner (Super Admin) access for user ${targetUserId}.`,
          request,
        });

        return Response.json({ ok: true, id: targetUserId, isPlatformOwner: flag === 1 });
      }

      const schoolUpdateMatch = url.pathname.match(/^\/api\/schools\/([^/]+)$/);
      if (schoolUpdateMatch && request.method === "PATCH") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        const schoolId = decodeURIComponent(schoolUpdateMatch[1]);
        if (
          session.role !== "PlatformOwner" &&
          !(["TenantAdmin", "HeadTeacher"].includes(session.role) && session.active_school_id === schoolId)
        ) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const body = await readJson<{
          name?: string;
          motto?: string;
          phone?: string;
          email?: string;
          website?: string;
          address?: string;
          currency?: string;
          logo?: string;
        }>(request);

        const ts = nowIso();
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE schools
             SET name = COALESCE(?, name),
                 motto = COALESCE(?, motto),
                 phone = COALESCE(?, phone),
                 email = COALESCE(?, email),
                 website = COALESCE(?, website),
                 physical_address = COALESCE(?, physical_address),
                 currency_code = COALESCE(?, currency_code),
                 logo_url = COALESCE(?, logo_url),
                 updated_at = ?,
                 version = version + 1
             WHERE id = ? AND deleted_at IS NULL`
          ).bind(
            body?.name?.trim() || null,
            body?.motto?.trim() || null,
            body?.phone?.trim() || null,
            body?.email?.trim() || null,
            body?.website?.trim() || null,
            body?.address?.trim() || null,
            body?.currency?.trim().toUpperCase().slice(0, 8) || null,
            body?.logo && body.logo.length < 500000 ? body.logo : null,
            ts,
            schoolId
          ),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: "school",
            recordId: schoolId,
            operation: "upsert",
            time: ts,
            updatedBy: session.user_id,
          }),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: "SCHOOL_PROFILE_UPDATED",
            entityType: "school",
            entityId: schoolId,
            details: `Updated school profile settings for "${schoolId}".`,
            request,
            time: ts,
          }),
        ]);

        return noStoreJson({ ok: true, id: schoolId });
      }

      const deleteUserMatch = url.pathname.match(/^\/api\/users\/([^/]+)$/);
      if (deleteUserMatch && request.method === "DELETE") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const targetUserId = decodeURIComponent(deleteUserMatch[1]);
        if (targetUserId === session.user_id) {
          return Response.json({ error: "Use Settings -> Delete Account to remove your own account." }, { status: 400 });
        }

        if (session.role !== "PlatformOwner") {
          const belongs = await env.DB.prepare(
            `SELECT id FROM user_school_memberships
             WHERE user_id = ? AND school_id = ? AND is_active = 1 AND deleted_at IS NULL LIMIT 1`
          )
            .bind(targetUserId, session.active_school_id)
            .first();
          if (!belongs) return Response.json({ error: "User not found in your school." }, { status: 404 });
        }

        const ts = nowIso();
        await env.DB.prepare(
          `UPDATE user_school_memberships SET is_active = 0, deleted_at = ?, updated_at = ? WHERE user_id = ?`
        )
          .bind(ts, ts, targetUserId)
          .run();
        await env.DB.prepare(
          `UPDATE users SET status = 'Disabled', deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`
        )
          .bind(ts, ts, targetUserId)
          .run();
        await env.DB.prepare(`UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
          .bind(ts, targetUserId)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "USER_DELETED",
          entityType: "user",
          entityId: targetUserId,
          details: `Soft-deleted user account ${targetUserId}.`,
          request,
        });

        return Response.json({ ok: true });
      }

      // -------------------------------------------------------------
      // STUDENTS (Authenticated, tenant-isolated, reads authoritative cloud_sync_records with full RLS)
      // -------------------------------------------------------------
      if (url.pathname === "/api/students" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Unauthorized" }, 401);
        }
        const schoolId = resolveSchoolIdForSession(session, url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const isAdminOrStaffList = STUDENT_LIST_ROLES.has(session.role);
        if (!isAdminOrStaffList && session.role !== "Student" && session.role !== "Parent") {
          return noStoreJson({ error: "Forbidden" }, 403);
        }

        const { results: syncRows } = await env.DB.prepare(
          `SELECT record_id, payload, version, updated_at
           FROM cloud_sync_records
           WHERE LOWER(school_id) = LOWER(?) AND table_name = 'students' AND deleted_at IS NULL
           ORDER BY updated_at DESC
           LIMIT 500`
        )
          .bind(schoolId)
          .all<{ record_id: string; payload: string; version: number | null; updated_at: string }>();

        let parsed: Array<Record<string, unknown>> = [];
        for (const row of syncRows || []) {
          try {
            const p = JSON.parse(row.payload) as Record<string, unknown>;
            if (!p || typeof p !== "object") continue;
            const numericId = /^\d+$/.test(row.record_id) ? Number(row.record_id) : row.record_id;
            parsed.push({
              ...p,
              id: p.id ?? numericId,
              schoolId: (p.schoolId as string) || schoolId,
              version: Number(row.version || p.version || 1),
              updatedAt: row.updated_at,
            });
          } catch {
            // ignore corrupt row
          }
        }

        // Fallback to legacy SQL students table only if cloud_sync_records has none AND the table exists
        if (parsed.length === 0) {
          try {
            const { results: legacyRows } = await env.DB.prepare(
              `SELECT id, school_id, class_id, admission_number, full_name, dob, gender,
                      national_id, physical_address, profile_photo_file_id, status,
                      created_at, updated_at, version
               FROM students
               WHERE LOWER(school_id) = LOWER(?) AND deleted_at IS NULL
               ORDER BY full_name ASC
               LIMIT 500`
            )
              .bind(schoolId)
              .all<Record<string, unknown>>();
            parsed = (legacyRows || []).map((r) => ({
              id: Number(r.id) || r.id,
              schoolId: r.school_id,
              fullName: r.full_name,
              dob: r.dob || "",
              gender: r.gender || "Other",
              nationalId: r.national_id || r.admission_number || "",
              physicalAddress: r.physical_address || "",
              guardianData: [],
              schoolData: { classId: r.class_id ? Number(r.class_id) : undefined },
              version: Number(r.version || 1),
              createdAt: r.created_at,
              updatedAt: r.updated_at,
            }));
          } catch (legacyErr) {
            if (!isMissingTableError(legacyErr)) {
              console.error("Legacy students fallback skipped:", legacyErr);
            }
          }
        }

        if (session.role === "Student") {
          const idt = await resolveStudentIdentityFromCloud(env.DB, schoolId, session);
          parsed = parsed.filter(
            (s) =>
              idt.studentIds.has(Number(s.id)) ||
              idt.recordIds.has(String(s.id)) ||
              String(s.userId || "") === session.user_id
          );
        } else if (session.role === "Parent") {
          const idt = await resolveParentStudentIdsFromCloud(env.DB, schoolId, session);
          parsed = parsed.filter(
            (s) => idt.studentIds.has(Number(s.id)) || idt.recordIds.has(String(s.id))
          );
        } else if (session.role === "Teacher") {
          const teacherClassIds = await resolveTeacherClassIdsFromCloud(env.DB, schoolId, session);
          parsed = parsed.filter((s) => {
            const sd = s.schoolData as Record<string, unknown> | undefined;
            const cid = Number(sd?.classId ?? s.classId);
            return Number.isFinite(cid) && teacherClassIds.has(cid);
          });
        }

        return noStoreJson({ students: parsed });
      }

      // -------------------------------------------------------------
      // READ-ONLY PARENTS DIRECTORY (Admin, HeadTeacher, Teacher, Bursar)
      // -------------------------------------------------------------
      if (url.pathname === "/api/parents/directory" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);
        const allowed = new Set(["PlatformOwner", "TenantAdmin", "HeadTeacher", "Teacher", "Bursar"]);
        if (!allowed.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }
        const schoolId = resolveSchoolIdForSession(session, url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const [parentUsersRes, studentsRes, classesRes, feesRes] = await Promise.all([
          env.DB.prepare(
            `SELECT u.id, u.username, u.full_name, u.email, u.phone, u.linked_student_ids_json
             FROM users u
             INNER JOIN user_school_memberships m ON m.user_id = u.id AND m.is_active = 1 AND m.deleted_at IS NULL
             WHERE u.deleted_at IS NULL AND LOWER(m.school_id) = LOWER(?) AND m.role = 'Parent'
             ORDER BY u.full_name ASC`
          )
            .bind(schoolId)
            .all<{
              id: string;
              username: string;
              full_name: string;
              email: string | null;
              phone: string | null;
              linked_student_ids_json: string | null;
            }>(),
          env.DB.prepare(
            `SELECT record_id, payload FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?) AND table_name = 'students' AND deleted_at IS NULL`
          )
            .bind(schoolId)
            .all<{ record_id: string; payload: string }>(),
          env.DB.prepare(
            `SELECT id, class_num_id, name FROM classes
             WHERE LOWER(school_id) = LOWER(?) AND deleted_at IS NULL AND status != 'Archived'`
          )
            .bind(schoolId)
            .all<{ id: string; class_num_id: number | null; name: string }>(),
          env.DB.prepare(
            `SELECT record_id, payload FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?) AND table_name = 'fees' AND deleted_at IS NULL`
          )
            .bind(schoolId)
            .all<{ record_id: string; payload: string }>(),
        ]);

        const classNameMap = new Map<number, string>();
        for (const r of classesRes.results || []) {
          const cid = Number(r.class_num_id ?? r.id);
          if (Number.isFinite(cid) && r.name) classNameMap.set(cid, String(r.name));
        }

        const studentsParsed: Array<Record<string, unknown>> = [];
        for (const r of studentsRes.results || []) {
          try {
            const s = JSON.parse(r.payload) as Record<string, unknown>;
            if (!s || typeof s !== "object") continue;
            const sid = Number(s.id ?? r.record_id);
            studentsParsed.push({ ...s, id: Number.isFinite(sid) ? sid : r.record_id });
          } catch {
            // ignore
          }
        }

        const activeFees: Array<Record<string, unknown>> = [];
        for (const r of feesRes.results || []) {
          try {
            const f = JSON.parse(r.payload) as Record<string, unknown>;
            if (f && f.reversalStatus !== "Reversed") activeFees.push(f);
          } catch {
            // ignore
          }
        }

        const parents = (parentUsersRes.results || []).map((p) => {
          const explicitIds = new Set<number>(parseLinkedStudentIds(p.linked_student_ids_json) || []);
          const pName = normalizeNameForMatch(p.full_name);
          const pEmail = normalizeNameForMatch(p.email);
          const pPhoneDigits = String(p.phone || "").replace(/\D/g, "");

          const linkedChildren = studentsParsed
            .filter((s) => {
              const sid = Number(s.id);
              if (Number.isFinite(sid) && explicitIds.has(sid)) return true;
              const guardians = Array.isArray(s.guardianData)
                ? (s.guardianData as Array<Record<string, unknown>>)
                : [];
              return guardians.some((g) => {
                if (g.userId && g.userId === p.id) return true;
                if (pName && normalizeNameForMatch(g.name) === pName) return true;
                if (pEmail && normalizeNameForMatch(g.email) === pEmail) return true;
                if (pPhoneDigits.length >= 7) {
                  const gp = String(g.phone || "").replace(/\D/g, "");
                  if (gp.length >= 7 && (gp.endsWith(pPhoneDigits.slice(-7)) || pPhoneDigits.endsWith(gp.slice(-7)))) {
                    return true;
                  }
                }
                return false;
              });
            })
            .map((s) => {
              const sid = Number(s.id);
              const sd = s.schoolData as Record<string, unknown> | undefined;
              const cid = Number(sd?.classId);
              const sName = normalizeNameForMatch(s.fullName);
              const childFees = activeFees.filter((f) => {
                const fSid = Number(f.studentId);
                if (Number.isFinite(sid) && Number.isFinite(fSid) && fSid === sid) return true;
                return !!sName && normalizeNameForMatch(f.studentName) === sName;
              });
              const totalPaid = childFees
                .filter((f) => f.status === "Paid" || f.status === "Partial")
                .reduce((sum, f) => sum + (Number(f.amount) || 0), 0);
              const hasPaid = childFees.some((f) => f.status === "Paid");
              const hasPartial = childFees.some((f) => f.status === "Partial");
              return {
                id: sid,
                fullName: String(s.fullName || ""),
                nationalId: String(s.nationalId || ""),
                className: Number.isFinite(cid) ? classNameMap.get(cid) || `Class #${cid}` : "Unassigned",
                feeStatus: hasPaid ? "Paid" : hasPartial ? "Part Paid" : "Not Paid",
                totalPaid,
              };
            });

          return {
            id: p.id,
            username: p.username,
            fullName: p.full_name,
            email: p.email || "",
            phone: p.phone || "",
            linkedChildren,
          };
        });

        return noStoreJson({ parents });
      }

      // -------------------------------------------------------------
      // ASSIGNMENTS & PRIVATE SUBMISSIONS (Fast Delta Sync + RBAC)
      // -------------------------------------------------------------
      const ASSIGNMENT_WRITE_ROLES = new Set([
        "TenantAdmin",
        "HeadTeacher",
        "Teacher",
        "PlatformOwner",
      ]);

      const calcServerGrade = (pct: number) => {
        if (pct >= 80) return "A";
        if (pct >= 70) return "B";
        if (pct >= 60) return "C";
        if (pct >= 50) return "D";
        return "F";
      };

      const safeParseAttachments = (raw: unknown) => {
        if (typeof raw !== "string") return [];
        try {
          const parsed = JSON.parse(raw);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      };

      // Helper: resolve enrolled classIds for Student or Parent
      const resolveEnrolledClassIds = async (
        schoolId: string,
        studentIds: Set<number>,
        recordIds: Set<string>
      ): Promise<Set<number>> => {
        const classIds = new Set<number>();
        if (studentIds.size === 0 && recordIds.size === 0) return classIds;
        const { results } = await env.DB.prepare(
          `SELECT record_id, payload FROM cloud_sync_records
           WHERE LOWER(school_id) = LOWER(?) AND table_name = 'students' AND deleted_at IS NULL`
        )
          .bind(schoolId)
          .all<{ record_id: string; payload: string }>();
        for (const r of results || []) {
          try {
            const p = JSON.parse(r.payload) as Record<string, unknown>;
            const sid = Number(p.id ?? r.record_id);
            if (recordIds.has(r.record_id) || (Number.isFinite(sid) && studentIds.has(sid))) {
              const sd = p.schoolData as Record<string, unknown> | undefined;
              const cid = Number(sd?.classId ?? p.classId);
              if (Number.isFinite(cid) && cid > 0) classIds.add(cid);
            }
          } catch {
            // ignore
          }
        }
        return classIds;
      };

      // GET /api/assignments?classId=...&since=...&schoolId=...
      if (url.pathname === "/api/assignments" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Unauthorized" }, 401);
        }
        const schoolId = resolveSchoolIdForSession(session, url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const classIdParam = url.searchParams.get("classId");
        const since = url.searchParams.get("since") || "";
        const serverTime = nowIso();

        const conditions: string[] = ["LOWER(school_id) = LOWER(?)"];
        const bindings: unknown[] = [schoolId];

        let allowedClassIds: Set<number> | null = null;
        if (session.role === "Teacher") {
          allowedClassIds = await resolveTeacherClassIdsFromCloud(env.DB, schoolId, session);
        } else if (session.role === "Student") {
          const idt = await resolveStudentIdentityFromCloud(env.DB, schoolId, session);
          allowedClassIds = await resolveEnrolledClassIds(schoolId, idt.studentIds, idt.recordIds);
        } else if (session.role === "Parent") {
          const idt = await resolveParentStudentIdsFromCloud(env.DB, schoolId, session);
          allowedClassIds = await resolveEnrolledClassIds(schoolId, idt.studentIds, idt.recordIds);
        } else if (session.role === "Bursar" || session.role === "Admissions") {
          return noStoreJson({ serverTime, assignments: [] });
        }

        if (classIdParam && /^\d+$/.test(classIdParam)) {
          const requestedCid = Number(classIdParam);
          if (allowedClassIds && !allowedClassIds.has(requestedCid)) {
            return noStoreJson({ serverTime, assignments: [] });
          }
          conditions.push("class_id = ?");
          bindings.push(requestedCid);
        } else if (allowedClassIds) {
          if (allowedClassIds.size === 0 && !since) {
            return noStoreJson({ serverTime, assignments: [] });
          }
        }

        if (since) {
          conditions.push("updated_at > ?");
          bindings.push(subtractMsIso(since, 250));
        } else {
          conditions.push("deleted_at IS NULL");
        }

        const { results } = await env.DB.prepare(
          `SELECT id, school_id, class_id, subject, title, instructions, due_date,
                  max_score, teacher_id, teacher_name, attachments_json, version,
                  created_at, updated_at, deleted_at
           FROM assignments
           WHERE ${conditions.join(" AND ")}
           ORDER BY updated_at ASC
           LIMIT 200`
        )
          .bind(...bindings)
          .all<Record<string, unknown>>();

        const filtered = (results || []).filter((r) => {
          if (r.deleted_at) return true;
          if (!allowedClassIds) return true;
          return allowedClassIds.has(Number(r.class_id));
        });

        return noStoreJson({
          serverTime,
          assignments: filtered.map((r) => ({
            syncId: r.id,
            schoolId: r.school_id,
            classId: Number(r.class_id),
            subject: r.subject,
            title: r.title,
            instructions: r.instructions || "",
            dueDate: r.due_date,
            maxScore: Number(r.max_score) || 100,
            teacherId: r.teacher_id,
            teacherName: r.teacher_name,
            attachments: safeParseAttachments(r.attachments_json),
            version: Number(r.version || 1),
            createdAt: r.created_at,
            updatedAt: r.updated_at,
            deletedAt: r.deleted_at || undefined,
          })),
        });
      }

      // POST /api/assignments (Teacher/Admin upsert batch assignment for a class)
      if (url.pathname === "/api/assignments" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Unauthorized" }, 401);
        }
        if (!ASSIGNMENT_WRITE_ROLES.has(session.role)) {
          return noStoreJson({ error: "Only teachers and administrators can publish assignments." }, 403);
        }

        const body = await readJson<{
          syncId?: string;
          schoolId?: string;
          classId?: number;
          subject?: string;
          title?: string;
          instructions?: string;
          dueDate?: string;
          maxScore?: number;
          teacherName?: string;
          attachments?: unknown[];
          createdAt?: string;
        }>(request);

        const schoolId = resolveSchoolIdForSession(session, body?.schoolId || url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        if (!body?.classId || !body.title?.trim() || !body.subject?.trim()) {
          return noStoreJson({ error: "Class, subject, and assignment title are required." }, 400);
        }

        if (session.role === "Teacher") {
          const access = await resolveTeacherAccessFromCloud(env.DB, schoolId, session);
          const targetCid = Number(body.classId);
          if (!access.classIds.has(targetCid)) {
            return noStoreJson({ error: "You can only publish assignments for your assigned classes or subjects." }, 403);
          }
          // Subject-only teachers (not homeroom class teacher) can publish for their assigned subject(s)
          if (!access.homeroomClassIds.has(targetCid)) {
            const allowedSubjects = access.subjectsByClass.get(targetCid);
            const reqSubject = normalizeNameForMatch(body.subject);
            if (allowedSubjects && allowedSubjects.size > 0 && !allowedSubjects.has(reqSubject)) {
              return noStoreJson(
                { error: `You are not assigned to teach "${body.subject.trim()}" in this class.` },
                403
              );
            }
          }
        }

        const syncId = body.syncId?.trim() || `asg-${crypto.randomUUID()}`;
        const ts = nowIso();
        const createdAt = body.createdAt || ts;
        const maxScore = Math.max(1, Number(body.maxScore) || 100);
        const attachmentsJson = JSON.stringify(Array.isArray(body.attachments) ? body.attachments : []);

        if (attachmentsJson.length > 16_000_000) {
          return noStoreJson({ error: "Attachments exceed the maximum allowed size." }, 413);
        }

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO assignments (
               id, school_id, class_id, subject, title, instructions, due_date,
               max_score, teacher_id, teacher_name, attachments_json, version, created_at, updated_at, deleted_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)
             ON CONFLICT(id) DO UPDATE SET
               class_id = excluded.class_id,
               subject = excluded.subject,
               title = excluded.title,
               instructions = excluded.instructions,
               due_date = excluded.due_date,
               max_score = excluded.max_score,
               attachments_json = excluded.attachments_json,
               version = COALESCE(assignments.version, 1) + 1,
               updated_at = excluded.updated_at,
               deleted_at = NULL
             WHERE assignments.school_id = excluded.school_id`
          ).bind(
            syncId,
            schoolId,
            Number(body.classId),
            body.subject.trim(),
            body.title.trim(),
            (body.instructions || "").trim(),
            body.dueDate || ts.slice(0, 10),
            maxScore,
            session.user_id,
            body.teacherName?.trim() || session.full_name,
            attachmentsJson,
            createdAt,
            ts
          ),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: "assignments",
            recordId: syncId,
            operation: "upsert",
            time: ts,
            updatedBy: session.user_id,
          }),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: "ASSIGNMENT_PUBLISHED",
            entityType: "assignment",
            entityId: syncId,
            details: `Published "${body.title.trim()}" (${body.subject.trim()}) to class #${body.classId}.`,
            request,
            time: ts,
          }),
        ]);

        return noStoreJson({ ok: true, syncId, updatedAt: ts }, 201);
      }

      // DELETE /api/assignments/:syncId
      const deleteAsgMatch = url.pathname.match(/^\/api\/assignments\/([^/]+)$/);
      if (deleteAsgMatch && request.method === "DELETE") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Unauthorized" }, 401);
        }
        if (!ASSIGNMENT_WRITE_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }
        const schoolId = resolveSchoolIdForSession(session, url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }
        const syncId = decodeURIComponent(deleteAsgMatch[1]);

        if (session.role === "Teacher") {
          const existingAsg = await env.DB.prepare(
            `SELECT class_id FROM assignments WHERE id = ? AND LOWER(school_id) = LOWER(?) LIMIT 1`
          )
            .bind(syncId, schoolId)
            .first<{ class_id: number }>();
          const teacherClassIds = await resolveTeacherClassIdsFromCloud(env.DB, schoolId, session);
          if (existingAsg && !teacherClassIds.has(Number(existingAsg.class_id))) {
            return noStoreJson({ error: "You can only delete assignments in your assigned classes." }, 403);
          }
        }

        const ts = nowIso();
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE assignments SET deleted_at = ?, updated_at = ?, version = COALESCE(version, 1) + 1 WHERE id = ? AND LOWER(school_id) = LOWER(?)`
          ).bind(ts, ts, syncId, schoolId),
          env.DB.prepare(
            `UPDATE assignment_submissions SET deleted_at = ?, updated_at = ?, version = COALESCE(version, 1) + 1 WHERE assignment_sync_id = ? AND LOWER(school_id) = LOWER(?)`
          ).bind(ts, ts, syncId, schoolId),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: "assignments",
            recordId: syncId,
            operation: "delete",
            time: ts,
            updatedBy: session.user_id,
          }),
        ]);
        return noStoreJson({ ok: true, syncId, updatedAt: ts });
      }

      // GET /api/assignment-submissions?classId=...&assignmentSyncId=...&studentId=...&since=...&schoolId=...
      if (url.pathname === "/api/assignment-submissions" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Unauthorized" }, 401);
        }

        const schoolId = resolveSchoolIdForSession(session, url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }
        const classIdParam = url.searchParams.get("classId");
        const assignmentSyncId = url.searchParams.get("assignmentSyncId");
        const studentIdParam = url.searchParams.get("studentId");
        const since = url.searchParams.get("since") || "";
        const serverTime = nowIso();

        const conditions: string[] = ["LOWER(school_id) = LOWER(?)"];
        const bindings: unknown[] = [schoolId];
        let teacherAccess: Awaited<ReturnType<typeof resolveTeacherAccessFromCloud>> | null = null;

        if (session.role === "Student") {
          const identity = await resolveStudentIdentityFromCloud(env.DB, schoolId, session);
          const idList = Array.from(identity.studentIds);
          const nameList = Array.from(identity.studentNames).filter(Boolean);
          const orParts = ["student_user_id = ?"];
          bindings.push(session.user_id);

          if (nameList.length > 0) {
            orParts.push(
              `(student_user_id IS NULL AND lower(trim(student_name)) IN (${nameList.map(() => "?").join(",")}))`
            );
            bindings.push(...nameList);
          }
          if (idList.length > 0) {
            orParts.push(
              `(student_user_id IS NULL AND student_id IN (${idList.map(() => "?").join(",")}))`
            );
            bindings.push(...idList);
          }
          conditions.push(`(${orParts.join(" OR ")})`);
        } else if (session.role === "Parent") {
          const parentIdentity = await resolveParentStudentIdsFromCloud(env.DB, schoolId, session);
          if (parentIdentity.studentIds.size === 0) {
            return noStoreJson({ serverTime, submissions: [] });
          }
          if (studentIdParam && /^\d+$/.test(studentIdParam)) {
            const requestedId = Number(studentIdParam);
            if (!parentIdentity.studentIds.has(requestedId)) {
              return noStoreJson({ error: "Forbidden: student is not linked to your account." }, 403);
            }
            conditions.push("student_id = ?");
            bindings.push(requestedId);
          } else {
            const ids = Array.from(parentIdentity.studentIds);
            conditions.push(`student_id IN (${ids.map(() => "?").join(",")})`);
            bindings.push(...ids);
          }
        } else if (!ASSIGNMENT_WRITE_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        } else {
          if (session.role === "Teacher") {
            teacherAccess = await resolveTeacherAccessFromCloud(env.DB, schoolId, session);
          }
          if (studentIdParam && /^\d+$/.test(studentIdParam)) {
            conditions.push("student_id = ?");
            bindings.push(Number(studentIdParam));
          }
        }

        if (classIdParam && /^\d+$/.test(classIdParam)) {
          const requestedCid = Number(classIdParam);
          if (teacherAccess && !teacherAccess.classIds.has(requestedCid)) {
            return noStoreJson({ serverTime, submissions: [] });
          }
          conditions.push("class_id = ?");
          bindings.push(requestedCid);
        }
        if (assignmentSyncId) {
          conditions.push("assignment_sync_id = ?");
          bindings.push(assignmentSyncId);
        }
        if (since) {
          conditions.push("updated_at > ?");
          bindings.push(subtractMsIso(since, 250));
        } else {
          conditions.push("deleted_at IS NULL");
        }

        const { results } = await env.DB.prepare(
          `SELECT id, school_id, assignment_sync_id, class_id, student_id, student_user_id,
                  student_name, answer_text, attachments_json, submitted_at,
                  device_time, server_time, is_late_offline, version,
                  score, max_score, grade, feedback, graded_by, graded_at, updated_at, deleted_at
           FROM assignment_submissions
           WHERE ${conditions.join(" AND ")}
           ORDER BY updated_at ASC
           LIMIT 300`
        )
          .bind(...bindings)
          .all<Record<string, unknown>>();

        // For subject-only teachers, load assignment subjects so they only receive submissions for their assigned subject(s)
        const assignmentSubjectMap = new Map<string, string>();
        if (teacherAccess && (results || []).length > 0) {
          const uniqueAsgIds = Array.from(
            new Set(
              (results || [])
                .filter((r) => !r.deleted_at && !teacherAccess!.homeroomClassIds.has(Number(r.class_id)))
                .map((r) => String(r.assignment_sync_id || ""))
                .filter(Boolean)
            )
          );
          if (uniqueAsgIds.length > 0) {
            for (let i = 0; i < uniqueAsgIds.length; i += 80) {
              const chunk = uniqueAsgIds.slice(i, i + 80);
              const { results: asgRows } = await env.DB.prepare(
                `SELECT id, subject FROM assignments
                 WHERE LOWER(school_id) = LOWER(?) AND id IN (${chunk.map(() => "?").join(",")})`
              )
                .bind(schoolId, ...chunk)
                .all<{ id: string; subject: string }>();
              for (const row of asgRows || []) {
                assignmentSubjectMap.set(String(row.id), String(row.subject || "").trim().toLowerCase());
              }
            }
          }
        }

        const filteredSubs = (results || []).filter((r) => {
          if (r.deleted_at) return true;
          if (!teacherAccess) return true;
          const cid = Number(r.class_id);
          if (!teacherAccess.classIds.has(cid)) return false;
          if (teacherAccess.homeroomClassIds.has(cid)) return true;
          const allowedSubjects = teacherAccess.subjectsByClass.get(cid);
          if (!allowedSubjects || allowedSubjects.size === 0) return false;
          const asgSubject = assignmentSubjectMap.get(String(r.assignment_sync_id || "")) || "";
          return !!asgSubject && allowedSubjects.has(asgSubject);
        });

        return noStoreJson({
          serverTime,
          submissions: filteredSubs.map((r) => ({
            syncId: r.id,
            schoolId: r.school_id,
            assignmentSyncId: r.assignment_sync_id,
            classId: Number(r.class_id),
            studentId: Number(r.student_id),
            studentUserId: r.student_user_id || undefined,
            studentName: r.student_name,
            answerText: r.answer_text || "",
            attachments: safeParseAttachments(r.attachments_json),
            submittedAt: r.submitted_at,
            deviceTime: r.device_time || undefined,
            serverTime: r.server_time || undefined,
            isLateOffline: r.is_late_offline === 1,
            version: Number(r.version || 1),
            score: r.score !== null && r.score !== undefined ? Number(r.score) : undefined,
            maxScore: r.max_score !== null && r.max_score !== undefined ? Number(r.max_score) : undefined,
            grade: r.grade || undefined,
            feedback: r.feedback || undefined,
            gradedBy: r.graded_by || undefined,
            gradedAt: r.graded_at || undefined,
            updatedAt: r.updated_at,
            deletedAt: r.deleted_at || undefined,
          })),
        });
      }

      // POST /api/assignment-submissions (Private student submission upsert)
      if (url.pathname === "/api/assignment-submissions" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Unauthorized" }, 401);
        }
        if (session.role !== "Student" && !ASSIGNMENT_WRITE_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }

        const body = await readJson<{
          syncId?: string;
          schoolId?: string;
          assignmentSyncId?: string;
          classId?: number;
          studentId?: number;
          studentName?: string;
          answerText?: string;
          attachments?: unknown[];
          maxScore?: number;
          submittedAt?: string;
          deviceTime?: string;
        }>(request);

        const schoolId = resolveSchoolIdForSession(session, body?.schoolId || url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        if (!body?.assignmentSyncId || !body.studentId || !body.classId) {
          return noStoreJson({ error: "Assignment, student, and class details are required." }, 400);
        }

        if (session.role === "Student") {
          const identity = await resolveStudentIdentityFromCloud(env.DB, schoolId, session);
          if (identity.studentIds.size > 0 && !identity.studentIds.has(Number(body.studentId))) {
            return noStoreJson({ error: "You can only submit work under your own student ID." }, 403);
          }
        } else if (session.role === "Teacher") {
          const teacherClassIds = await resolveTeacherClassIdsFromCloud(env.DB, schoolId, session);
          if (!teacherClassIds.has(Number(body.classId))) {
            return noStoreJson({ error: "Forbidden: class not assigned to you." }, 403);
          }
        }

        const ts = nowIso();
        const deviceTime = body.deviceTime || body.submittedAt || ts;
        const submittedAt = body.submittedAt || ts;
        const syncId = body.syncId?.trim() || `sub-${crypto.randomUUID()}`;
        const attachmentsJson = JSON.stringify(Array.isArray(body.attachments) ? body.attachments : []);

        if (attachmentsJson.length > 16_000_000) {
          return noStoreJson({ error: "Attachments exceed the maximum allowed size." }, 413);
        }

        const [existing, assignmentRow] = await Promise.all([
          env.DB.prepare(
            `SELECT id, student_user_id FROM assignment_submissions
             WHERE school_id = ? AND assignment_sync_id = ? AND student_id = ? LIMIT 1`
          )
            .bind(schoolId, body.assignmentSyncId, Number(body.studentId))
            .first<{ id: string; student_user_id: string | null }>(),
          env.DB.prepare(
            `SELECT due_date FROM assignments WHERE id = ? AND LOWER(school_id) = LOWER(?) LIMIT 1`
          )
            .bind(body.assignmentSyncId, schoolId)
            .first<{ due_date: string }>(),
        ]);

        if (
          existing &&
          session.role === "Student" &&
          existing.student_user_id &&
          existing.student_user_id !== session.user_id
        ) {
          return noStoreJson({ error: "You can only update your own submission." }, 403);
        }

        const dueCutoff = assignmentRow?.due_date ? `${assignmentRow.due_date.slice(0, 10)}T23:59:59.999Z` : null;
        const isLateOffline = dueCutoff && (deviceTime > dueCutoff || ts > dueCutoff) ? 1 : 0;

        const finalSyncId = existing?.id || syncId;
        const studentUserId = session.role === "Student" ? session.user_id : existing?.student_user_id || null;

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO assignment_submissions (
               id, school_id, assignment_sync_id, class_id, student_id, student_user_id,
               student_name, answer_text, attachments_json, submitted_at, device_time, server_time,
               is_late_offline, max_score, version, updated_at, deleted_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL)
             ON CONFLICT(school_id, assignment_sync_id, student_id) DO UPDATE SET
               student_user_id = COALESCE(excluded.student_user_id, assignment_submissions.student_user_id),
               student_name = excluded.student_name,
               answer_text = excluded.answer_text,
               attachments_json = excluded.attachments_json,
               submitted_at = excluded.submitted_at,
               device_time = excluded.device_time,
               server_time = excluded.server_time,
               is_late_offline = excluded.is_late_offline,
               max_score = COALESCE(excluded.max_score, assignment_submissions.max_score),
               version = COALESCE(assignment_submissions.version, 1) + 1,
               updated_at = excluded.updated_at,
               deleted_at = NULL`
          ).bind(
            finalSyncId,
            schoolId,
            body.assignmentSyncId,
            Number(body.classId),
            Number(body.studentId),
            studentUserId,
            body.studentName?.trim() || session.full_name,
            (body.answerText || "").trim(),
            attachmentsJson,
            submittedAt,
            deviceTime,
            ts,
            isLateOffline,
            body.maxScore ? Number(body.maxScore) : 100,
            ts
          ),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: "assignmentSubmissions",
            recordId: finalSyncId,
            operation: "upsert",
            time: ts,
            updatedBy: session.user_id,
          }),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: "ASSIGNMENT_SUBMITTED",
            entityType: "assignment_submission",
            entityId: finalSyncId,
            details: `Private submission recorded for assignment ${body.assignmentSyncId} by ${body.studentName?.trim() || session.full_name}${isLateOffline ? " [late offline/server]" : ""}.`,
            request,
            time: ts,
          }),
        ]);

        return noStoreJson({ ok: true, syncId: finalSyncId, submittedAt, deviceTime, serverTime: ts, isLateOffline: isLateOffline === 1, updatedAt: ts }, 201);
      }

      // PATCH /api/assignment-submissions/:syncId/grade
      const gradeSubMatch = url.pathname.match(/^\/api\/assignment-submissions\/([^/]+)\/grade$/);
      if (gradeSubMatch && request.method === "PATCH") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Unauthorized" }, 401);
        }
        if (!ASSIGNMENT_WRITE_ROLES.has(session.role)) {
          return noStoreJson({ error: "Only teachers and administrators can grade submissions." }, 403);
        }

        const syncId = decodeURIComponent(gradeSubMatch[1]);
        const body = await readJson<{
          schoolId?: string;
          score?: number;
          maxScore?: number;
          feedback?: string;
          gradedBy?: string;
          gradedAt?: string;
          baseVersion?: number;
        }>(request);

        const schoolId = resolveSchoolIdForSession(session, body?.schoolId || url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const existingSub = await env.DB.prepare(
          `SELECT id, class_id, assignment_sync_id, score, max_score, grade, feedback, graded_by, version
           FROM assignment_submissions
           WHERE id = ? AND LOWER(school_id) = LOWER(?) AND deleted_at IS NULL LIMIT 1`
        )
          .bind(syncId, schoolId)
          .first<Record<string, unknown>>();

        if (!existingSub) {
          return noStoreJson({ error: "Submission not found." }, 404);
        }

        if (session.role === "Teacher") {
          const access = await resolveTeacherAccessFromCloud(env.DB, schoolId, session);
          const cid = Number(existingSub.class_id);
          if (!access.classIds.has(cid)) {
            return noStoreJson({ error: "You can only grade submissions in your assigned classes." }, 403);
          }
          if (!access.homeroomClassIds.has(cid)) {
            const asgRow = await env.DB.prepare(
              `SELECT subject FROM assignments WHERE id = ? AND LOWER(school_id) = LOWER(?) LIMIT 1`
            )
              .bind(String(existingSub.assignment_sync_id || ""), schoolId)
              .first<{ subject: string }>();
            const allowedSubjects = access.subjectsByClass.get(cid);
            const asgSubject = String(asgRow?.subject || "").trim().toLowerCase();
            if (!allowedSubjects || !asgSubject || !allowedSubjects.has(asgSubject)) {
              return noStoreJson(
                { error: "You can only grade submissions for your assigned subject(s) in this class." },
                403
              );
            }
          }
        }

        const currentVersion = Number(existingSub.version || 1);
        const maxScore = Math.max(1, Number(body?.maxScore) || 100);
        const numericScore = Math.max(0, Math.min(maxScore, Number(body?.score) || 0));
        const percent = Math.round((numericScore / maxScore) * 100);
        const grade = calcServerGrade(percent);
        const ts = nowIso();
        const gradedAt = body?.gradedAt || ts;

        if (body?.baseVersion !== undefined && currentVersion > Number(body.baseVersion)) {
          const conflictId = `cnf-${crypto.randomUUID()}`;
          await env.DB.prepare(
            `INSERT INTO conflicts (id, school_id, entity, record_id, base_version, server_version, incoming_payload, current_payload, submitted_by, submitted_by_name, status, created_at)
             VALUES (?, ?, 'assignmentSubmissions', ?, ?, ?, ?, ?, ?, ?, 'Open', ?)`
          )
            .bind(
              conflictId,
              schoolId,
              syncId,
              Number(body.baseVersion),
              currentVersion,
              JSON.stringify({ score: numericScore, maxScore, grade, feedback: body.feedback || "" }),
              JSON.stringify({
                score: existingSub.score,
                maxScore: existingSub.max_score,
                grade: existingSub.grade,
                feedback: existingSub.feedback,
                gradedBy: existingSub.graded_by,
              }),
              session.user_id,
              session.full_name,
              ts
            )
            .run();
          return noStoreJson({ error: "Mark conflict detected. Another grade edit arrived first.", conflictId, serverVersion: currentVersion }, 409);
        }

        await env.DB.batch([
          env.DB.prepare(
            `UPDATE assignment_submissions
             SET score = ?, max_score = ?, grade = ?, feedback = ?, graded_by = ?, graded_at = ?, updated_at = ?, version = COALESCE(version, 1) + 1
             WHERE id = ? AND LOWER(school_id) = LOWER(?) AND deleted_at IS NULL`
          ).bind(
            numericScore,
            maxScore,
            grade,
            (body?.feedback || "").trim(),
            body?.gradedBy?.trim() || session.full_name,
            gradedAt,
            ts,
            syncId,
            schoolId
          ),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: "assignmentSubmissions",
            recordId: syncId,
            operation: "upsert",
            time: ts,
            updatedBy: session.user_id,
          }),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: "ASSIGNMENT_GRADED",
            entityType: "assignment_submission",
            entityId: syncId,
            details: `Graded submission ${syncId}: ${numericScore}/${maxScore} (${percent}%, Grade ${grade}).`,
            request,
            time: ts,
          }),
        ]);

        return noStoreJson({
          ok: true,
          syncId,
          score: numericScore,
          maxScore,
          percent,
          grade,
          gradedAt,
          version: currentVersion + 1,
          updatedAt: ts,
        });
      }

      // GET /api/sync/version — ultra-lightweight version stamp
      if (url.pathname === "/api/sync/version" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);

        const isOwner = session.is_platform_owner === 1 || session.role === "PlatformOwner";
        const requestedSchool = url.searchParams.get("schoolId")?.trim();
        const schoolId = isOwner && requestedSchool ? requestedSchool : session.active_school_id;
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const version = await computeSchoolSyncVersion(env.DB, schoolId);
        return noStoreJson({ version, serverTime: nowIso(), schoolId });
      }

      // GET /api/sync/stream — Server-Sent Events (SSE) push stream scoped by schoolId
      if (url.pathname === "/api/sync/stream" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);

        const isOwner = session.is_platform_owner === 1 || session.role === "PlatformOwner";
        const requestedSchool = url.searchParams.get("schoolId")?.trim();
        const schoolId = isOwner && requestedSchool ? requestedSchool : session.active_school_id;
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const encoder = new TextEncoder();
        const signal = request.signal;

        const stream = new ReadableStream({
          async start(controller) {
            const safeEnqueue = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(chunk));
                return true;
              } catch {
                return false;
              }
            };

            let closed = false;
            signal.addEventListener("abort", () => {
              closed = true;
            });

            safeEnqueue("retry: 5000\n\n");

            try {
              let lastVersion = await computeSchoolSyncVersion(env.DB, schoolId);
              if (!safeEnqueue(`event: ready\ndata: ${JSON.stringify({ version: lastVersion, schoolId })}\n\n`)) {
                return;
              }

              // Keep connection gently open (~40s) without hammering D1 or browser connection limits
              for (let i = 0; i < 10 && !closed && !signal.aborted; i++) {
                await new Promise((resolve) => setTimeout(resolve, 4000));
                if (closed || signal.aborted) break;

                const currentVersion = await computeSchoolSyncVersion(env.DB, schoolId);
                if (currentVersion !== lastVersion) {
                  lastVersion = currentVersion;
                  if (
                    !safeEnqueue(
                      `event: update\ndata: ${JSON.stringify({ version: currentVersion, schoolId, at: nowIso() })}\n\n`
                    )
                  ) {
                    break;
                  }
                } else if (i % 3 === 2) {
                  if (!safeEnqueue(": keepalive\n\n")) break;
                }
              }
            } catch {
              // terminate stream cleanly
            } finally {
              try {
                controller.close();
              } catch {
                // ignore already closed
              }
            }
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          },
        });
      }

      // Helper: build RLS filter predicate for cloud_sync_records
      const buildCloudSyncRlsContext = async (schoolId: string, session: SessionRow) => {
        const [studentIdentity, parentIdentity, teacherClassIds] = await Promise.all([
          session.role === "Student" ? resolveStudentIdentityFromCloud(env.DB, schoolId, session) : Promise.resolve(null),
          session.role === "Parent" ? resolveParentStudentIdsFromCloud(env.DB, schoolId, session) : Promise.resolve(null),
          session.role === "Teacher" ? resolveTeacherClassIdsFromCloud(env.DB, schoolId, session) : Promise.resolve(null),
        ]);

        const teacherStudentIds = new Set<number>();
        if (session.role === "Teacher" && teacherClassIds && teacherClassIds.size > 0) {
          const sRows = await env.DB.prepare(
            `SELECT record_id, payload FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?) AND table_name = 'students' AND deleted_at IS NULL`
          )
            .bind(schoolId)
            .all<{ record_id: string; payload: string }>();
          for (const sr of sRows.results || []) {
            try {
              const p = JSON.parse(sr.payload) as Record<string, unknown>;
              const sd = p.schoolData as Record<string, unknown> | undefined;
              const cid = Number(sd?.classId ?? p.classId);
              if (Number.isFinite(cid) && teacherClassIds.has(cid)) {
                const sid = Number(p.id ?? sr.record_id);
                if (Number.isFinite(sid) && sid > 0) teacherStudentIds.add(sid);
              }
            } catch {
              // ignore
            }
          }
        }

        const isRestrictedRole = session.role === "Student" || session.role === "Parent";
        const publicTables = new Set(["classes", "notices", "calendarEvents", "settings", "academicTerms", "parentTeacherBookings"]);
        const bursarTables = new Set([
          "classes", "students", "fees", "paymentProofs", "notices", "calendarEvents", "settings",
          "feeDiscountSettings", "academicTerms", "onboardingState",
        ]);
        const admissionsTables = new Set([
          "classes", "students", "notices", "calendarEvents", "settings",
          "academicTerms", "onboardingState",
        ]);
        const teacherTables = new Set([
          "classes", "students", "staff", "attendance", "notices", "calendarEvents", "settings",
          "academicTerms", "parentTeacherBookings", "onboardingState",
        ]);

        const isVisible = (rec: {
          table: string;
          recordId: string;
          data: Record<string, unknown> | null;
          deletedAt?: string | null;
        }): boolean => {
          if (rec.table === "onboardingState") {
            const ownerId = String(rec.data?.userId || rec.recordId || "");
            return !ownerId || ownerId === session.user_id || session.role === "PlatformOwner" || session.role === "TenantAdmin";
          }
          if (rec.table === "parentTeacherBookings" && !rec.deletedAt && rec.data) {
            if (session.role === "Parent") {
              const bookedBy = String(rec.data.parentUserId || "");
              const sid = Number(rec.data.studentId);
              return (
                (!!bookedBy && bookedBy === session.user_id) ||
                (Number.isFinite(sid) && !!parentIdentity?.studentIds.has(sid))
              );
            }
            if (session.role === "Student") return false;
            return true;
          }
          if (rec.table === "notices" && !rec.deletedAt && rec.data) {
            const ids = studentIdentity?.studentIds || parentIdentity?.studentIds;
            if (!noticeVisibleToUser(rec.data, session.role, ids)) return false;
          }
          if (!isRestrictedRole) {
            if (session.role === "Bursar") return bursarTables.has(rec.table);
            if (session.role === "Admissions") return admissionsTables.has(rec.table);
            if (session.role === "Teacher") {
              if (!teacherTables.has(rec.table)) return false;
              if (rec.deletedAt) return true;
              if (!rec.data) return false;
              // All Teachers in the same school can read all classes (approved Step 2 policy)
              if (rec.table === "classes") return true;
              if (rec.table === "students" && teacherClassIds) {
                const sd = rec.data.schoolData as Record<string, unknown> | undefined;
                const cid = Number(sd?.classId ?? rec.data.classId);
                return teacherClassIds.has(cid);
              }
              if (rec.table === "attendance" && teacherClassIds) {
                const cid = Number(rec.data.classId);
                const sid = Number(rec.data.studentId);
                return (
                  (Number.isFinite(cid) && teacherClassIds.has(cid)) ||
                  (Number.isFinite(sid) && teacherStudentIds.has(sid))
                );
              }
              return true;
            }
            return true;
          }
          if (publicTables.has(rec.table)) return true;
          if (rec.table === "staff") return false;
          if (rec.deletedAt) return true;
          if (!rec.data) return false;
          if (session.role === "Student" && studentIdentity) {
            if (rec.table === "students") {
              return studentIdentity.recordIds.has(rec.recordId);
            }
            if (rec.table === "fees" || rec.table === "attendance") {
              const sid = Number(rec.data.studentId);
              if (Number.isFinite(sid) && studentIdentity.studentIds.has(sid)) return true;
              const sName = normalizeNameForMatch(rec.data.studentName);
              return !!sName && studentIdentity.studentNames.has(sName);
            }
            return false;
          }
          if (session.role === "Parent" && parentIdentity) {
            if (rec.table === "students") {
              const sid = Number(rec.data.id ?? rec.recordId);
              return (
                parentIdentity.recordIds.has(rec.recordId) ||
                (Number.isFinite(sid) && parentIdentity.studentIds.has(sid))
              );
            }
            if (rec.table === "paymentProofs") {
              const sid = Number(rec.data.studentId);
              const submittedBy = normalizeNameForMatch(rec.data.submittedBy);
              return (
                (Number.isFinite(sid) && parentIdentity.studentIds.has(sid)) ||
                (!!submittedBy && submittedBy === normalizeNameForMatch(session.full_name))
              );
            }
            if (rec.table === "fees" || rec.table === "attendance") {
              const sid = Number(rec.data.studentId);
              return Number.isFinite(sid) && parentIdentity.studentIds.has(sid);
            }
            return false;
          }
          return false;
        };

        return { isVisible, studentIdentity, parentIdentity, teacherClassIds, teacherStudentIds };
      };

      // -------------------------------------------------------------
      // DEDICATED CLASSES REST API (Online-first, Soft-Archive, Optimistic Locking)
      // Write roles: PlatformOwner, TenantAdmin, HeadTeacher, Teacher, Admissions
      // Read roles: All authenticated same-school users
      // Hard delete disabled (405 Method Not Allowed)
      // -------------------------------------------------------------
      if (url.pathname === "/api/classes" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);

        const scope = resolveStrictSchoolId(session, url.searchParams.get("schoolId"));
        if (scope.forbidden) {
          return noStoreJson({ error: "Forbidden: cannot access another school's classes." }, 403);
        }
        const schoolId = scope.schoolId;
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const includeArchived =
          url.searchParams.get("includeArchived") === "1" &&
          (CLASS_WRITE_ROLES.has(session.role) || session.role === "Bursar");

        const { results } = await env.DB.prepare(
          includeArchived
            ? `SELECT * FROM classes WHERE LOWER(school_id) = LOWER(?) ORDER BY COALESCE(class_num_id, 999999) ASC, name ASC`
            : `SELECT * FROM classes WHERE LOWER(school_id) = LOWER(?) AND deleted_at IS NULL AND status != 'Archived' ORDER BY COALESCE(class_num_id, 999999) ASC, name ASC`
        )
          .bind(schoolId)
          .all<ClassDbRow>();

        return noStoreJson({
          schoolId,
          serverTime: nowIso(),
          classes: (results || []).map(mapClassRowToClient),
        });
      }

      if (url.pathname === "/api/classes" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);
        if (!CLASS_WRITE_ROLES.has(session.role)) {
          return noStoreJson(
            { error: "Forbidden: your role cannot create or modify classes.", code: "FORBIDDEN_CLASS_WRITE" },
            403
          );
        }

        const body = await readJson<Record<string, unknown>>(request);
        const scope = resolveStrictSchoolId(session, typeof body?.schoolId === "string" ? body.schoolId : undefined);
        if (scope.forbidden) {
          return noStoreJson({ error: "Forbidden: cannot create classes in another school." }, 403);
        }
        const schoolId = scope.schoolId;
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const name = String(body?.name || "").trim();
        if (!name || name.length > 120) {
          return noStoreJson({ error: "Class name is required (max 120 characters)." }, 400);
        }

        const ts = nowIso();
        const requestedSyncId =
          typeof body?.syncId === "string" && body.syncId.trim() && body.syncId.trim().length <= 120
            ? body.syncId.trim()
            : "";
        const classId = requestedSyncId || `cls-${crypto.randomUUID()}`;

        // Prevent cross-school overwrite if caller supplied an existing ID
        const existingGlobal = await env.DB.prepare(`SELECT id, school_id FROM classes WHERE id = ? LIMIT 1`)
          .bind(classId)
          .first<{ id: string; school_id: string }>();
        if (existingGlobal && existingGlobal.school_id.toLowerCase() !== schoolId.toLowerCase()) {
          return noStoreJson({ error: "Forbidden: class identifier belongs to another school." }, 403);
        }
        if (existingGlobal) {
          const existingRow = await env.DB.prepare(`SELECT * FROM classes WHERE id = ? LIMIT 1`)
            .bind(classId)
            .first<ClassDbRow>();
          return noStoreJson(
            {
              ok: true,
              class: existingRow ? mapClassRowToClient(existingRow) : null,
              idempotentDuplicate: true,
            },
            200
          );
        }

        const classNumId = await nextClassNumIdForSchool(env.DB, schoolId);
        const legacyTeacherNumId =
          body?.teacherId !== undefined && Number.isFinite(Number(body.teacherId)) && Number(body.teacherId) > 0
            ? Number(body.teacherId)
            : null;
        const feeAmount =
          body?.feeAmount !== undefined && body?.feeAmount !== null && body?.feeAmount !== "" && Number.isFinite(Number(body.feeAmount))
            ? Number(body.feeAmount)
            : null;
        const subjectTeachersJson = JSON.stringify(safeParseJsonArray(body?.subjectTeachers));
        const coursesJson = JSON.stringify(safeParseJsonArray(body?.courses));
        const timetableJson = JSON.stringify(safeParseJsonArray(body?.timetable));
        const campusId = String(body?.campusId || "main").trim() || "main";
        const academicYear = String(body?.academicYear || new Date().getUTCFullYear()).trim() || "2026";
        const level = body?.level ? String(body.level).trim() : null;
        const assignedTeacherName = body?.assignedTeacherName ? String(body.assignedTeacherName).trim() : null;
        const lmsUrl = body?.lmsUrl ? String(body.lmsUrl).trim() : null;
        const classPerformanceNote = body?.classPerformanceNote ? String(body.classPerformanceNote).trim() : null;

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO classes (
               id, school_id, class_num_id, name, level, academic_year,
               legacy_teacher_num_id, assigned_teacher_name, subject_teachers_json,
               courses_json, timetable_json, fee_amount, lms_url,
               class_performance_note, class_performance_updated_at, class_performance_updated_by,
               campus_id, status, version, created_by, updated_by, created_at, updated_at, deleted_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', 1, ?, ?, ?, ?, NULL)`
          ).bind(
            classId,
            schoolId,
            classNumId,
            name,
            level,
            academicYear,
            legacyTeacherNumId,
            assignedTeacherName,
            subjectTeachersJson,
            coursesJson,
            timetableJson,
            feeAmount,
            lmsUrl,
            classPerformanceNote,
            classPerformanceNote ? ts : null,
            classPerformanceNote ? session.full_name || session.user_id : null,
            campusId,
            session.user_id,
            session.user_id,
            ts,
            ts
          ),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: "classes",
            recordId: classId,
            operation: "upsert",
            time: ts,
            updatedBy: session.user_id,
          }),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: "CLASS_CREATED",
            entityType: "classes",
            entityId: classId,
            details: `Created class "${name}" (#${classNumId}) [v1]`,
            request,
            time: ts,
          }),
        ]);

        const created = await env.DB.prepare(`SELECT * FROM classes WHERE id = ? LIMIT 1`)
          .bind(classId)
          .first<ClassDbRow>();

        return noStoreJson(
          {
            ok: true,
            serverTime: ts,
            class: created ? mapClassRowToClient(created) : null,
          },
          201
        );
      }

      const classArchiveMatch = url.pathname.match(/^\/api\/classes\/([^/]+)\/(archive|restore)$/);
      if (classArchiveMatch && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);
        if (!CLASS_WRITE_ROLES.has(session.role)) {
          return noStoreJson(
            { error: "Forbidden: your role cannot archive or restore classes.", code: "FORBIDDEN_CLASS_WRITE" },
            403
          );
        }

        const classIdentifier = decodeURIComponent(classArchiveMatch[1]);
        const action = classArchiveMatch[2];
        const body = await readJson<{ schoolId?: string; baseVersion?: number }>(request);
        const scope = resolveStrictSchoolId(session, body?.schoolId || url.searchParams.get("schoolId"));
        if (scope.forbidden) {
          return noStoreJson({ error: "Forbidden: cannot modify another school's class." }, 403);
        }
        const schoolId = scope.schoolId;
        if (!schoolId) return noStoreJson({ error: "No active school bound to this session." }, 400);

        const existing = await findClassRowInSchool(env.DB, schoolId, classIdentifier);
        if (!existing) {
          return noStoreJson({ error: "Class not found in this school." }, 404);
        }

        const currentVersion = Number(existing.version || 1);
        if (body?.baseVersion !== undefined && Number.isFinite(Number(body.baseVersion)) && Number(body.baseVersion) !== currentVersion) {
          return noStoreJson(
            {
              error: `This class was updated by another user (server v${currentVersion}, your copy v${body.baseVersion}). Reload before saving.`,
              code: "VERSION_CONFLICT",
              serverVersion: currentVersion,
              updatedBy: existing.updated_by,
              updatedAt: existing.updated_at,
              current: mapClassRowToClient(existing),
            },
            409
          );
        }

        const ts = nowIso();
        const isArchive = action === "archive";
        const nextStatus = isArchive ? "Archived" : "Active";
        const nextVersion = currentVersion + 1;

        await env.DB.batch([
          env.DB.prepare(
            `UPDATE classes
             SET status = ?,
                 archived_at = ?,
                 archived_by = ?,
                 deleted_at = ?,
                 updated_at = ?,
                 updated_by = ?,
                 version = ?
             WHERE id = ? AND LOWER(school_id) = LOWER(?)`
          ).bind(
            nextStatus,
            isArchive ? ts : null,
            isArchive ? session.user_id : null,
            isArchive ? ts : null,
            ts,
            session.user_id,
            nextVersion,
            existing.id,
            schoolId
          ),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: "classes",
            recordId: existing.id,
            operation: isArchive ? "delete" : "upsert",
            time: ts,
            updatedBy: session.user_id,
          }),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: isArchive ? "CLASS_ARCHIVED" : "CLASS_RESTORED",
            entityType: "classes",
            entityId: existing.id,
            details: `${isArchive ? "Archived" : "Restored"} class "${existing.name}" (#${existing.class_num_id ?? existing.id}) [v${nextVersion}]`,
            request,
            time: ts,
          }),
        ]);

        const updated = await env.DB.prepare(`SELECT * FROM classes WHERE id = ? LIMIT 1`)
          .bind(existing.id)
          .first<ClassDbRow>();

        return noStoreJson({
          ok: true,
          serverTime: ts,
          class: updated ? mapClassRowToClient(updated) : null,
        });
      }

      const classIdMatch = url.pathname.match(/^\/api\/classes\/([^/]+)$/);
      if (classIdMatch && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);
        const scope = resolveStrictSchoolId(session, url.searchParams.get("schoolId"));
        if (scope.forbidden) {
          return noStoreJson({ error: "Forbidden: cannot access another school's class." }, 403);
        }
        if (!scope.schoolId) return noStoreJson({ error: "No active school bound to this session." }, 400);

        const existing = await findClassRowInSchool(env.DB, scope.schoolId, decodeURIComponent(classIdMatch[1]));
        if (!existing) return noStoreJson({ error: "Class not found in this school." }, 404);
        return noStoreJson({ ok: true, class: mapClassRowToClient(existing) });
      }

      if (classIdMatch && request.method === "PATCH") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);
        if (!CLASS_WRITE_ROLES.has(session.role)) {
          return noStoreJson(
            { error: "Forbidden: your role cannot create or modify classes.", code: "FORBIDDEN_CLASS_WRITE" },
            403
          );
        }

        const body = await readJson<Record<string, unknown>>(request);
        const scope = resolveStrictSchoolId(session, typeof body?.schoolId === "string" ? body.schoolId : url.searchParams.get("schoolId"));
        if (scope.forbidden) {
          return noStoreJson({ error: "Forbidden: cannot modify another school's class." }, 403);
        }
        const schoolId = scope.schoolId;
        if (!schoolId) return noStoreJson({ error: "No active school bound to this session." }, 400);

        const classIdentifier = decodeURIComponent(classIdMatch[1]);
        const existing = await findClassRowInSchool(env.DB, schoolId, classIdentifier);
        if (!existing) return noStoreJson({ error: "Class not found in this school." }, 404);

        const currentVersion = Number(existing.version || 1);
        const baseVersion =
          body?.baseVersion !== undefined && Number.isFinite(Number(body.baseVersion))
            ? Number(body.baseVersion)
            : undefined;
        const forceOverwrite = body?.force === true;

        if (!forceOverwrite && baseVersion !== undefined && baseVersion !== currentVersion) {
          return noStoreJson(
            {
              error: `Another user edited "${existing.name}" first (server v${currentVersion}, your copy v${baseVersion}). Review the latest version before saving.`,
              code: "VERSION_CONFLICT",
              serverVersion: currentVersion,
              updatedBy: existing.updated_by,
              updatedAt: existing.updated_at,
              current: mapClassRowToClient(existing),
            },
            409
          );
        }

        const nextName =
          body?.name !== undefined ? String(body.name).trim() : existing.name;
        if (!nextName || nextName.length > 120) {
          return noStoreJson({ error: "Class name is required (max 120 characters)." }, 400);
        }

        const ts = nowIso();
        const nextVersion = currentVersion + 1;
        const nextLevel = body?.level !== undefined ? (body.level ? String(body.level).trim() : null) : existing.level;
        const nextAcademicYear =
          body?.academicYear !== undefined ? String(body.academicYear || "2026").trim() || "2026" : existing.academic_year || "2026";
        const nextTeacherId =
          body?.teacherId !== undefined
            ? Number.isFinite(Number(body.teacherId)) && Number(body.teacherId) > 0
              ? Number(body.teacherId)
              : null
            : existing.legacy_teacher_num_id;
        const nextTeacherName =
          body?.assignedTeacherName !== undefined
            ? body.assignedTeacherName
              ? String(body.assignedTeacherName).trim()
              : null
            : existing.assigned_teacher_name;
        const nextSubjectTeachers =
          body?.subjectTeachers !== undefined
            ? JSON.stringify(safeParseJsonArray(body.subjectTeachers))
            : existing.subject_teachers_json || "[]";
        const nextCourses =
          body?.courses !== undefined
            ? JSON.stringify(safeParseJsonArray(body.courses))
            : existing.courses_json || "[]";
        const nextTimetable =
          body?.timetable !== undefined
            ? JSON.stringify(safeParseJsonArray(body.timetable))
            : existing.timetable_json || "[]";
        const nextFeeAmount =
          body?.feeAmount !== undefined
            ? body.feeAmount === null || body.feeAmount === "" || !Number.isFinite(Number(body.feeAmount))
              ? null
              : Number(body.feeAmount)
            : existing.fee_amount;
        const nextLmsUrl =
          body?.lmsUrl !== undefined ? (body.lmsUrl ? String(body.lmsUrl).trim() : null) : existing.lms_url;
        const perfProvided = body?.classPerformanceNote !== undefined;
        const nextPerfNote = perfProvided
          ? body?.classPerformanceNote
            ? String(body.classPerformanceNote).trim()
            : null
          : existing.class_performance_note;
        const nextPerfAt = perfProvided ? ts : existing.class_performance_updated_at;
        const nextPerfBy = perfProvided ? session.full_name || session.user_id : existing.class_performance_updated_by;
        const nextCampusId =
          body?.campusId !== undefined ? String(body.campusId || "main").trim() || "main" : existing.campus_id || "main";
        const changedFields = summarizeClassChanges(existing, body || {});

        await env.DB.batch([
          env.DB.prepare(
            `UPDATE classes
             SET name = ?,
                 level = ?,
                 academic_year = ?,
                 legacy_teacher_num_id = ?,
                 assigned_teacher_name = ?,
                 subject_teachers_json = ?,
                 courses_json = ?,
                 timetable_json = ?,
                 fee_amount = ?,
                 lms_url = ?,
                 class_performance_note = ?,
                 class_performance_updated_at = ?,
                 class_performance_updated_by = ?,
                 campus_id = ?,
                 version = ?,
                 updated_by = ?,
                 updated_at = ?
             WHERE id = ? AND LOWER(school_id) = LOWER(?)`
          ).bind(
            nextName,
            nextLevel,
            nextAcademicYear,
            nextTeacherId,
            nextTeacherName,
            nextSubjectTeachers,
            nextCourses,
            nextTimetable,
            nextFeeAmount,
            nextLmsUrl,
            nextPerfNote,
            nextPerfAt,
            nextPerfBy,
            nextCampusId,
            nextVersion,
            session.user_id,
            ts,
            existing.id,
            schoolId
          ),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: "classes",
            recordId: existing.id,
            operation: "upsert",
            time: ts,
            updatedBy: session.user_id,
          }),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: forceOverwrite ? "CLASS_UPDATED_OVERWRITE" : "CLASS_UPDATED",
            entityType: "classes",
            entityId: existing.id,
            details: `Updated class "${nextName}" (#${existing.class_num_id ?? existing.id}) [v${currentVersion} -> v${nextVersion}]. Changed: ${changedFields}.`,
            request,
            time: ts,
          }),
        ]);

        const updated = await env.DB.prepare(`SELECT * FROM classes WHERE id = ? LIMIT 1`)
          .bind(existing.id)
          .first<ClassDbRow>();

        return noStoreJson({
          ok: true,
          serverTime: ts,
          class: updated ? mapClassRowToClient(updated) : null,
        });
      }

      if (classIdMatch && request.method === "DELETE") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);
        if (!CLASS_WRITE_ROLES.has(session.role)) {
          return noStoreJson(
            { error: "Forbidden: your role cannot modify classes.", code: "FORBIDDEN_CLASS_WRITE" },
            403
          );
        }
        return noStoreJson(
          { error: "Hard delete is disabled for classes. Use POST /api/classes/:id/archive instead.", code: "HARD_DELETE_DISABLED" },
          405
        );
      }

      // GET /api/sync/pull?since=<ISO>&schoolId=<optional for PlatformOwner>
      if (url.pathname === "/api/sync/pull" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);

        const isOwner = session.is_platform_owner === 1 || session.role === "PlatformOwner";
        const requestedSchool = url.searchParams.get("schoolId")?.trim();
        const schoolId = isOwner && requestedSchool ? requestedSchool : session.active_school_id;
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }
        const since = url.searchParams.get("since")?.trim() || "";
        const sinceWithOverlap = since ? subtractMsIso(since, 250) : "";
        const serverTime = nowIso();

        const ALLOWED_PULL_TABLES = new Set([
          "students",
          "staff",
          "fees",
          "paymentProofs",
          "notices",
          "attendance",
          "calendarEvents",
          "settings",
          ...Array.from(EXTRA_SYNCED_ENTITIES),
        ]);

        const sql = sinceWithOverlap
          ? `SELECT table_name, record_id, payload, updated_at, deleted_at, updated_by, version
             FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?) AND updated_at > ?
             ORDER BY updated_at ASC
             LIMIT 2500`
          : `SELECT table_name, record_id, payload, updated_at, deleted_at, updated_by, version
             FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?)
             ORDER BY updated_at ASC
             LIMIT 5000`;

        const classesSql = sinceWithOverlap
          ? `SELECT * FROM classes WHERE LOWER(school_id) = LOWER(?) AND updated_at > ? ORDER BY updated_at ASC LIMIT 1000`
          : `SELECT * FROM classes WHERE LOWER(school_id) = LOWER(?) ORDER BY updated_at ASC LIMIT 1000`;

        const [rows, classRows, version, rlsCtx] = await Promise.all([
          sinceWithOverlap
            ? env.DB.prepare(sql).bind(schoolId, sinceWithOverlap).all<{
                table_name: string;
                record_id: string;
                payload: string;
                updated_at: string;
                deleted_at: string | null;
                updated_by: string | null;
                version: number | null;
              }>()
            : env.DB.prepare(sql).bind(schoolId).all<{
                table_name: string;
                record_id: string;
                payload: string;
                updated_at: string;
                deleted_at: string | null;
                updated_by: string | null;
                version: number | null;
              }>(),
          sinceWithOverlap
            ? env.DB.prepare(classesSql).bind(schoolId, sinceWithOverlap).all<ClassDbRow>()
            : env.DB.prepare(classesSql).bind(schoolId).all<ClassDbRow>(),
          computeSchoolSyncVersion(env.DB, schoolId),
          buildCloudSyncRlsContext(schoolId, session),
        ]);

        const csrRecords = (rows.results || [])
          .filter((row) => ALLOWED_PULL_TABLES.has(row.table_name))
          .map((row) => {
            let data: Record<string, unknown> | null = null;
            try {
              data = JSON.parse(row.payload) as Record<string, unknown>;
            } catch {
              data = null;
            }
            return {
              table: row.table_name,
              recordId: row.record_id,
              data,
              version: Number(row.version || 1),
              updatedAt: row.updated_at,
              deletedAt: row.deleted_at,
              updatedBy: row.updated_by,
            };
          })
          .filter((rec) => rlsCtx.isVisible(rec));

        const classRecords = (classRows.results || []).map((row) => {
          const mapped = mapClassRowToClient(row);
          return {
            table: "classes",
            recordId: String(row.id),
            data: mapped as unknown as Record<string, unknown>,
            version: Number(row.version || 1),
            updatedAt: row.updated_at,
            deletedAt: row.deleted_at || (row.status === "Archived" ? row.archived_at || row.updated_at : null),
            updatedBy: row.updated_by,
          };
        });

        const records = [...classRecords, ...csrRecords];

        return noStoreJson({
          serverTime,
          version,
          schoolId,
          fullRefresh: !since,
          records,
        });
      }

      // POST /api/sync/push
      if (url.pathname === "/api/sync/push" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);

        const body = await readJson<{
          schoolId?: string;
          mutations?: Array<{
            table?: string;
            recordId?: string;
            data?: Record<string, unknown> | null;
            deleted?: boolean;
            updatedAt?: string;
            deviceTime?: string;
          }>;
        }>(request);

        const mutations = Array.isArray(body?.mutations) ? body.mutations : [];
        if (mutations.length === 0) {
          return noStoreJson({ ok: true, serverTime: nowIso(), applied: 0 });
        }
        if (mutations.length > 250) {
          return noStoreJson({ error: "Too many mutations in one batch (max 250)." }, 400);
        }

        const isOwner = session.is_platform_owner === 1 || session.role === "PlatformOwner";
        const requestedSchool = body?.schoolId?.trim();
        const schoolId = isOwner && requestedSchool ? requestedSchool : session.active_school_id;
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }
        const serverTime = nowIso();

        const isAdminRole =
          isOwner || session.role === "TenantAdmin" || session.role === "HeadTeacher";

        const allowedByRole = new Set<string>(
          isAdminRole
            ? [
                "classes", "students", "staff", "fees", "paymentProofs", "notices", "attendance",
                "calendarEvents", "settings", ...Array.from(EXTRA_SYNCED_ENTITIES),
              ]
            : session.role === "Bursar"
              ? ["fees", "paymentProofs", "feeDiscountSettings", "onboardingState"]
              : session.role === "Teacher"
                ? ["classes", "students", "attendance", "notices", "calendarEvents", "parentTeacherBookings", "onboardingState"]
                : session.role === "Admissions"
                  ? ["students", "classes", "notices", "onboardingState"]
                  : session.role === "Parent"
                    ? ["paymentProofs", "parentTeacherBookings", "onboardingState"]
                    : ["onboardingState"]
        );

        const teacherClassIds =
          session.role === "Teacher"
            ? await resolveTeacherClassIdsFromCloud(env.DB, schoolId, session)
            : null;
        const parentIdentity =
          session.role === "Parent"
            ? await resolveParentStudentIdsFromCloud(env.DB, schoolId, session)
            : null;

        const stmts: D1PreparedStatement[] = [];
        let applied = 0;

        for (const m of mutations) {
          const table = String(m.table || "").trim();
          const recordId = String(m.recordId || "").trim();
          if (!table || !recordId || !allowedByRole.has(table)) continue;

          const dataObj = m.data && typeof m.data === "object" ? { ...m.data } : {};

          if (table === "onboardingState") {
            const ownerId = String(dataObj.userId || recordId).trim();
            if (ownerId !== session.user_id && !isAdminRole) continue;
            dataObj.userId = ownerId || session.user_id;
          }

          // Enforce dedicated classes table writes (no hard delete — archive instead; all CLASS_WRITE_ROLES can write school classes)
          if (table === "classes") {
            if (!CLASS_WRITE_ROLES.has(session.role)) continue;
            const syncIdCandidate =
              typeof dataObj.syncId === "string" && dataObj.syncId.trim()
                ? dataObj.syncId.trim()
                : recordId;
            const existingCls = await findClassRowInSchool(env.DB, schoolId, syncIdCandidate);
            const isArchive = !!m.deleted || dataObj.status === "Archived";
            if (existingCls) {
              const nextVersion = Number(existingCls.version || 1) + 1;
              stmts.push(
                env.DB.prepare(
                  `UPDATE classes
                   SET name = ?, level = ?, academic_year = ?, legacy_teacher_num_id = ?,
                       assigned_teacher_name = ?, subject_teachers_json = ?, courses_json = ?,
                       timetable_json = ?, fee_amount = ?, lms_url = ?, class_performance_note = ?,
                       class_performance_updated_at = ?, class_performance_updated_by = ?,
                       campus_id = ?, status = ?, archived_at = ?, archived_by = ?, deleted_at = ?,
                       version = ?, updated_by = ?, updated_at = ?
                   WHERE id = ? AND LOWER(school_id) = LOWER(?)`
                ).bind(
                  dataObj.name !== undefined ? String(dataObj.name).trim() || existingCls.name : existingCls.name,
                  dataObj.level !== undefined ? (dataObj.level ? String(dataObj.level).trim() : null) : existingCls.level,
                  dataObj.academicYear !== undefined ? String(dataObj.academicYear || "2026").trim() : existingCls.academic_year || "2026",
                  dataObj.teacherId !== undefined && Number.isFinite(Number(dataObj.teacherId)) && Number(dataObj.teacherId) > 0 ? Number(dataObj.teacherId) : existingCls.legacy_teacher_num_id,
                  dataObj.assignedTeacherName !== undefined ? (dataObj.assignedTeacherName ? String(dataObj.assignedTeacherName).trim() : null) : existingCls.assigned_teacher_name,
                  dataObj.subjectTeachers !== undefined ? JSON.stringify(safeParseJsonArray(dataObj.subjectTeachers)) : existingCls.subject_teachers_json || "[]",
                  dataObj.courses !== undefined ? JSON.stringify(safeParseJsonArray(dataObj.courses)) : existingCls.courses_json || "[]",
                  dataObj.timetable !== undefined ? JSON.stringify(safeParseJsonArray(dataObj.timetable)) : existingCls.timetable_json || "[]",
                  dataObj.feeAmount !== undefined && Number.isFinite(Number(dataObj.feeAmount)) ? Number(dataObj.feeAmount) : existingCls.fee_amount,
                  dataObj.lmsUrl !== undefined ? (dataObj.lmsUrl ? String(dataObj.lmsUrl).trim() : null) : existingCls.lms_url,
                  dataObj.classPerformanceNote !== undefined ? (dataObj.classPerformanceNote ? String(dataObj.classPerformanceNote).trim() : null) : existingCls.class_performance_note,
                  dataObj.classPerformanceNote !== undefined ? serverTime : existingCls.class_performance_updated_at,
                  dataObj.classPerformanceNote !== undefined ? session.full_name || session.user_id : existingCls.class_performance_updated_by,
                  dataObj.campusId !== undefined ? String(dataObj.campusId || "main").trim() : existingCls.campus_id || "main",
                  isArchive ? "Archived" : "Active",
                  isArchive ? serverTime : null,
                  isArchive ? session.user_id : null,
                  isArchive ? serverTime : null,
                  nextVersion,
                  session.user_id,
                  serverTime,
                  existingCls.id,
                  schoolId
                )
              );
              stmts.push(
                appendChangeLogStmt(env.DB, {
                  schoolId,
                  entity: "classes",
                  recordId: existingCls.id,
                  operation: isArchive ? "delete" : "upsert",
                  time: serverTime,
                  updatedBy: session.user_id,
                }),
                writeAuditStmt(env.DB, {
                  schoolId,
                  actorId: session.user_id,
                  actorName: session.full_name,
                  action: isArchive ? "SYNC_ARCHIVE_CLASS" : "SYNC_UPDATE_CLASS",
                  entityType: "classes",
                  entityId: existingCls.id,
                  details: `${isArchive ? "Archived" : "Updated"} class "${existingCls.name}" via sync [v${nextVersion}].`,
                  request,
                  time: serverTime,
                })
              );
              applied += 1;
              continue;
            }
            if (isArchive) continue;
            const newId = syncIdCandidate.startsWith("cls-") ? syncIdCandidate : `cls-${crypto.randomUUID()}`;
            const numId = await nextClassNumIdForSchool(env.DB, schoolId);
            const clsName = String(dataObj.name || "Untitled Class").trim();
            stmts.push(
              env.DB.prepare(
                `INSERT INTO classes (
                   id, school_id, class_num_id, name, level, academic_year,
                   legacy_teacher_num_id, assigned_teacher_name, subject_teachers_json,
                   courses_json, timetable_json, fee_amount, lms_url,
                   class_performance_note, campus_id, status, version, created_by, updated_by, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', 1, ?, ?, ?, ?)`
              ).bind(
                newId,
                schoolId,
                numId,
                clsName,
                dataObj.level ? String(dataObj.level).trim() : null,
                String(dataObj.academicYear || new Date().getUTCFullYear()).trim(),
                Number.isFinite(Number(dataObj.teacherId)) && Number(dataObj.teacherId) > 0 ? Number(dataObj.teacherId) : null,
                dataObj.assignedTeacherName ? String(dataObj.assignedTeacherName).trim() : null,
                JSON.stringify(safeParseJsonArray(dataObj.subjectTeachers)),
                JSON.stringify(safeParseJsonArray(dataObj.courses)),
                JSON.stringify(safeParseJsonArray(dataObj.timetable)),
                Number.isFinite(Number(dataObj.feeAmount)) ? Number(dataObj.feeAmount) : null,
                dataObj.lmsUrl ? String(dataObj.lmsUrl).trim() : null,
                dataObj.classPerformanceNote ? String(dataObj.classPerformanceNote).trim() : null,
                String(dataObj.campusId || "main").trim() || "main",
                session.user_id,
                session.user_id,
                serverTime,
                serverTime
              ),
              appendChangeLogStmt(env.DB, {
                schoolId,
                entity: "classes",
                recordId: newId,
                operation: "upsert",
                time: serverTime,
                updatedBy: session.user_id,
              }),
              writeAuditStmt(env.DB, {
                schoolId,
                actorId: session.user_id,
                actorName: session.full_name,
                action: "SYNC_CREATE_CLASS",
                entityType: "classes",
                entityId: newId,
                details: `Created class "${clsName}" (#${numId}) via sync [v1].`,
                request,
                time: serverTime,
              })
            );
            applied += 1;
            continue;
          }

          // Enforce row-level write authorization
          if (session.role === "Teacher" && teacherClassIds && !m.deleted) {
            if (table === "students") {
              const sd = dataObj.schoolData as Record<string, unknown> | undefined;
              const cid = Number(sd?.classId ?? dataObj.classId);
              if (Number.isFinite(cid) && !teacherClassIds.has(cid)) continue;
            }
            if (table === "attendance") {
              const cid = Number(dataObj.classId);
              if (Number.isFinite(cid) && !teacherClassIds.has(cid)) continue;
            }
          }
          if (session.role === "Parent" && parentIdentity && table === "parentTeacherBookings") {
            dataObj.parentUserId = session.user_id;
          }
          if (session.role === "Parent" && parentIdentity && table === "paymentProofs") {
            const sid = Number(dataObj.studentId);
            if (!Number.isFinite(sid) || !parentIdentity.studentIds.has(sid)) continue;
            // Parents cannot self-approve payment proofs; stamp verified parent identity from session
            dataObj.status = "Pending";
            dataObj.verificationStatus = "Unverified";
            dataObj.submittedBy = session.full_name || String(dataObj.submittedBy || "Parent");
            dataObj.submittedById = session.user_id;
            dataObj.submittedByUsername = session.username;
          }

          if (table === "fees" && !m.deleted) {
            // Never allow self-approved fees via raw sync/push; approvals happen strictly via /api/payments/:id/approve
            const method = String(dataObj.paymentMethod || "");
            if (method === "EcoCash" || method === "BankTransfer") {
              dataObj.verificationStatus = dataObj.verificationStatus === "Verified" ? "Verified" : "Unverified";
            }
            if (!dataObj.receiptNumber || String(dataObj.receiptNumber).startsWith("PENDING-")) {
              if (dataObj.receiptNumber) dataObj.provisionalReceiptNumber = dataObj.receiptNumber;
              dataObj.receiptNumber = await generateOfficialReceiptNumber(env.DB, schoolId);
            }
            if (!dataObj.approvalStatus) {
              dataObj.approvalStatus = "Pending";
            }
          }

          const deletedAt = m.deleted ? serverTime : null;
          const payloadJson = JSON.stringify(dataObj);
          if (payloadJson.length > 2_000_000) continue;

          stmts.push(
            env.DB.prepare(
              `INSERT INTO cloud_sync_records (school_id, table_name, record_id, payload, updated_at, deleted_at, updated_by, version, device_time, server_time)
               VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
               ON CONFLICT(school_id, table_name, record_id) DO UPDATE SET
                 payload = excluded.payload,
                 updated_at = excluded.updated_at,
                 deleted_at = excluded.deleted_at,
                 updated_by = excluded.updated_by,
                 device_time = excluded.device_time,
                 server_time = excluded.server_time,
                 version = COALESCE(cloud_sync_records.version, 1) + 1`
            ).bind(schoolId, table, recordId, payloadJson, serverTime, deletedAt, session.user_id, m.deviceTime || serverTime, serverTime)
          );
          stmts.push(
            appendChangeLogStmt(env.DB, {
              schoolId,
              entity: table,
              recordId,
              operation: m.deleted ? "delete" : "upsert",
              time: serverTime,
              updatedBy: session.user_id,
            })
          );
          if (table === "fees" || table === "paymentProofs" || table === "students") {
            stmts.push(
              writeAuditStmt(env.DB, {
                schoolId,
                actorId: session.user_id,
                actorName: session.full_name,
                action: m.deleted ? `SYNC_DELETE_${table.toUpperCase()}` : `SYNC_UPSERT_${table.toUpperCase()}`,
                entityType: table,
                entityId: recordId,
                details: `${m.deleted ? "Deleted" : "Updated"} ${table} #${recordId} via cloud sync.`,
                request,
                time: serverTime,
              })
            );
          }
          if (table === "paymentProofs" && !m.deleted && dataObj.status === "Pending") {
            const alertId = `proof-alert-${recordId}`;
            const parentName = String(dataObj.submittedBy || session.full_name || "Parent");
            const studentLabel = String(dataObj.studentName || `Student #${dataObj.studentId || ""}`).trim();
            const methodLabel = String(dataObj.method || "Fee Payment");
            const amtLabel = Number(dataObj.amount || 0).toFixed(2);
            const refLabel = String(dataObj.reference || "N/A");
            const alertPayload = {
              id: alertId,
              schoolId,
              date: serverTime,
              author: parentName,
              authorId: session.user_id,
              title: `Payment Proof Submitted — ${studentLabel}`,
              content: `${parentName} submitted ${methodLabel} proof of payment (${amtLabel}) for ${studentLabel}. Ref: ${refLabel}. Open Payment Verification & Approval Queue to review and issue a branded receipt.`,
              audience: "Bursar",
              category: "payment_proof",
              updatedAt: serverTime,
            };
            stmts.push(
              env.DB.prepare(
                `INSERT INTO cloud_sync_records (school_id, table_name, record_id, payload, updated_at, deleted_at, updated_by, version, device_time, server_time)
                 VALUES (?, 'notices', ?, ?, ?, NULL, ?, 1, ?, ?)
                 ON CONFLICT(school_id, table_name, record_id) DO UPDATE SET
                   payload = excluded.payload,
                   updated_at = excluded.updated_at,
                   deleted_at = NULL,
                   updated_by = excluded.updated_by,
                   server_time = excluded.server_time,
                   version = COALESCE(cloud_sync_records.version, 1) + 1`
              ).bind(schoolId, alertId, JSON.stringify(alertPayload), serverTime, session.user_id, serverTime, serverTime)
            );
            stmts.push(
              appendChangeLogStmt(env.DB, {
                schoolId,
                entity: "notices",
                recordId: alertId,
                operation: "upsert",
                time: serverTime,
                updatedBy: session.user_id,
              })
            );
          }
          applied += 1;
        }

        if (stmts.length > 0) {
          await executeBatchChunked(env.DB, stmts, 40);
        }

        return noStoreJson({
          ok: true,
          serverTime,
          version: serverTime,
          schoolId,
          applied,
        });
      }

      // -------------------------------------------------------------
      // D1 FILE STORAGE (Compressed WebP Images & Small Documents)
      // -------------------------------------------------------------
      if (url.pathname === "/api/files/upload" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);

        const schoolId = resolveSchoolIdForSession(session, url.searchParams.get("schoolId"));
        if (!schoolId) return noStoreJson({ error: "Missing active school." }, 400);

        let fileName = "attachment.bin";
        let mimeType = "application/octet-stream";
        let bytes: Uint8Array | null = null;
        let entityType = "general";
        let entityId = "";

        const contentType = request.headers.get("Content-Type") || "";
        if (contentType.includes("multipart/form-data")) {
          const form = await request.formData();
          const uploaded = form.get("file");
          entityType = String(form.get("entityType") || "general").slice(0, 60);
          entityId = String(form.get("entityId") || "").slice(0, 120);
          if (!(uploaded instanceof File)) {
            return noStoreJson({ error: "Missing multipart file field." }, 400);
          }
          fileName = uploaded.name || "attachment.bin";
          mimeType = uploaded.type || "application/octet-stream";
          const buf = await uploaded.arrayBuffer();
          bytes = new Uint8Array(buf);
        } else {
          const body = await readJson<{
            fileName?: string;
            mimeType?: string;
            base64?: string;
            entityType?: string;
            entityId?: string;
          }>(request);
          if (!body?.base64) {
            return noStoreJson({ error: "File payload is required." }, 400);
          }
          fileName = body.fileName?.trim() || "attachment.bin";
          mimeType = body.mimeType?.trim() || "application/octet-stream";
          entityType = String(body.entityType || "general").slice(0, 60);
          entityId = String(body.entityId || "").slice(0, 120);

          const rawBase64 = body.base64.includes(",") ? body.base64.split(",")[1] : body.base64;
          bytes = base64ToBytes(rawBase64);
        }

        if (!bytes || bytes.byteLength === 0) {
          return noStoreJson({ error: "Empty or invalid file cannot be stored." }, 400);
        }
        // D1 row-safe limit (750 KB binary ~= 1 MB base64)
        if (bytes.byteLength > 750 * 1024) {
          return noStoreJson(
            { error: "File exceeds the 750 KB D1 storage limit. Please upload a smaller file or compressed photo." },
            413
          );
        }

        const safeFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
        const fileId = `file-${crypto.randomUUID()}`;
        const storageKey = `${schoolId}/${entityType}/${fileId}-${safeFileName}`;
        const contentBase64 = bytesToBase64(bytes);
        const ts = nowIso();

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO file_assets (id, school_id, r2_key, file_name, mime_type, size_bytes, uploaded_by, entity_type, entity_id, content_base64, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(fileId, schoolId, storageKey, safeFileName, mimeType, bytes.byteLength, session.user_id, entityType, entityId || null, contentBase64, ts),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: "FILE_UPLOADED_D1",
            entityType,
            entityId: fileId,
            details: `Stored compressed file "${safeFileName}" (${bytes.byteLength} bytes, ${mimeType}) in D1.`,
            request,
            time: ts,
          }),
        ]);

        return noStoreJson(
          {
            ok: true,
            id: fileId,
            r2Key: storageKey,
            fileName: safeFileName,
            mimeType,
            sizeBytes: bytes.byteLength,
            url: `/api/files/${encodeURIComponent(storageKey)}`,
          },
          201
        );
      }

      if (url.pathname.startsWith("/api/files/") && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);

        const storageKey = decodeURIComponent(url.pathname.slice("/api/files/".length));
        if (!storageKey) return noStoreJson({ error: "Missing file key." }, 400);

        const asset = await env.DB.prepare(
          `SELECT id, school_id, r2_key, file_name, mime_type, uploaded_by, entity_type, entity_id, content_base64
           FROM file_assets WHERE r2_key = ? LIMIT 1`
        )
          .bind(storageKey)
          .first<{
            id: string;
            school_id: string;
            r2_key: string;
            file_name: string;
            mime_type: string;
            uploaded_by: string;
            entity_type: string | null;
            entity_id: string | null;
            content_base64: string | null;
          }>();

        if (!asset) {
          return noStoreJson({ error: "File not found." }, 404);
        }

        if (
          session.role !== "PlatformOwner" &&
          asset.school_id.toLowerCase() !== (session.active_school_id || "").toLowerCase()
        ) {
          return noStoreJson({ error: "Forbidden: cross-school file access blocked." }, 403);
        }

        // Restrict learner documents to authorized school staff/admin roles
        if (
          asset.entity_type === "student_document" &&
          !USER_MANAGER_ROLES.has(session.role) &&
          session.role !== "Teacher"
        ) {
          return noStoreJson({ error: "Forbidden: learner documents are restricted to authorized school staff." }, 403);
        }

        // Strict Student/Parent file ownership check
        if (session.role === "Student" || session.role === "Parent") {
          const isUploader = asset.uploaded_by === session.user_id;
          if (!isUploader && asset.entity_type !== "assignment") {
            let allowed = false;
            if (asset.entity_type === "assignment_submission" && asset.entity_id) {
              const subRow = await env.DB.prepare(
                `SELECT student_id, student_user_id FROM assignment_submissions WHERE id = ? AND LOWER(school_id) = LOWER(?) LIMIT 1`
              )
                .bind(asset.entity_id, asset.school_id)
                .first<{ student_id: number; student_user_id: string | null }>();
              if (subRow) {
                if (session.role === "Student") {
                  const idt = await resolveStudentIdentityFromCloud(env.DB, asset.school_id, session);
                  allowed = subRow.student_user_id === session.user_id || idt.studentIds.has(Number(subRow.student_id));
                } else {
                  const pidt = await resolveParentStudentIdsFromCloud(env.DB, asset.school_id, session);
                  allowed = pidt.studentIds.has(Number(subRow.student_id));
                }
              }
            }
            if (!allowed) {
              return noStoreJson({ error: "Forbidden: you cannot access another student's private attachment." }, 403);
            }
          }
        }

        if (!asset.content_base64) {
          return noStoreJson({ error: "File content not found in D1 storage." }, 404);
        }

        const bytes = base64ToBytes(asset.content_base64);
        if (!bytes) {
          return noStoreJson({ error: "Stored file data could not be decoded." }, 500);
        }

        const headers = new Headers();
        headers.set("Content-Type", asset.mime_type || "application/octet-stream");
        headers.set("Content-Disposition", `inline; filename="${asset.file_name}"`);
        headers.set("Cache-Control", "private, max-age=3600");
        return new Response(bytes, { status: 200, headers });
      }

      // -------------------------------------------------------------
      // ONLINE-ONLY PAYMENT APPROVALS, VERIFICATION & REVERSALS
      // -------------------------------------------------------------
      const paymentActionMatch = url.pathname.match(/^\/api\/payments\/([^/]+)\/(approve|verify|reject|reverse)$/);
      if (paymentActionMatch && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return noStoreJson({ error: "Authentication required or session expired." }, 401);
        }

        const APPROVAL_ROLES = new Set(["PlatformOwner", "TenantAdmin", "HeadTeacher", "Bursar"]);
        if (!APPROVAL_ROLES.has(session.role)) {
          return noStoreJson({ error: "Only the Bursar or an authorised Administrator can approve, verify, reject, or reverse payments." }, 403);
        }

        const paymentId = decodeURIComponent(paymentActionMatch[1]);
        const rawAction = paymentActionMatch[2];
        const actionLabel =
          rawAction === "approve"
            ? "Approve"
            : rawAction === "verify"
              ? "Verify"
              : rawAction === "reject"
                ? "Reject"
                : "Reverse";

        const body = await readJson<{
          schoolId?: string;
          reason?: string;
          notes?: string;
        }>(request);

        const schoolId = resolveSchoolIdForSession(session, body?.schoolId || url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const reason = (body?.reason || body?.notes || "").trim();
        if ((rawAction === "reject" || rawAction === "reverse") && reason.length < 3) {
          return noStoreJson({ error: `A clear reason is required to ${rawAction} a payment.` }, 400);
        }

        const row = await env.DB.prepare(
          `SELECT table_name, record_id, payload, version
           FROM cloud_sync_records
           WHERE LOWER(school_id) = LOWER(?) AND table_name IN ('fees', 'paymentProofs') AND record_id = ? AND deleted_at IS NULL
           LIMIT 1`
        )
          .bind(schoolId, paymentId)
          .first<{ table_name: string; record_id: string; payload: string; version: number | null }>();

        if (!row) {
          return noStoreJson({ error: "Payment record not found." }, 404);
        }

        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(row.payload) as Record<string, unknown>;
        } catch {
          payload = {};
        }

        if (payload.reversalStatus === "Reversed") {
          return noStoreJson({ error: "This payment has already been reversed." }, 409);
        }

        if (rawAction === "approve" && (payload.approvalStatus === "Approved" || (row.table_name === "paymentProofs" && payload.status === "Approved"))) {
          return noStoreJson({ error: "Double approval blocked: this payment is already approved." }, 409);
        }

        if (rawAction === "verify" && payload.verificationStatus === "Verified") {
          return noStoreJson({ error: "This payment is already marked Verified." }, 409);
        }

        const ts = nowIso();
        let officialReceiptNumber = String(payload.receiptNumber || payload.officialReceiptNumber || "");
        if ((rawAction === "approve" || rawAction === "verify") && (!officialReceiptNumber || officialReceiptNumber.startsWith("PENDING-"))) {
          if (officialReceiptNumber) payload.provisionalReceiptNumber = officialReceiptNumber;
          officialReceiptNumber = await generateOfficialReceiptNumber(env.DB, schoolId);
          payload.receiptNumber = officialReceiptNumber;
          payload.officialReceiptNumber = officialReceiptNumber;
        }

        if (rawAction === "verify") {
          payload.verificationStatus = "Verified";
          payload.verifiedBy = session.full_name;
          payload.verifiedAt = ts;
          if (reason) payload.notes = reason;
        } else if (rawAction === "approve") {
          payload.approvalStatus = "Approved";
          payload.approvedBy = session.full_name;
          payload.approvedById = session.user_id;
          payload.approvedAt = ts;
          if (reason) payload.approvalReason = reason;
          if (row.table_name === "paymentProofs") {
            payload.status = "Approved";
            payload.reviewedBy = session.full_name;
            payload.reviewedAt = ts;
            payload.verificationStatus = "Verified";
          } else {
            const method = String(payload.paymentMethod || "");
            if (method !== "EcoCash" && method !== "BankTransfer") {
              payload.verificationStatus = "Verified";
              payload.verifiedBy = session.full_name;
              payload.verifiedAt = ts;
            }
          }
        } else if (rawAction === "reject") {
          payload.approvalStatus = "Rejected";
          payload.status = "Rejected";
          payload.approvalReason = reason;
          payload.reviewedBy = session.full_name;
          payload.reviewedAt = ts;
        } else if (rawAction === "reverse") {
          payload.reversalStatus = "Reversed";
          payload.reversalReason = reason;
          payload.reversedBy = session.full_name;
          payload.reversedAt = ts;
        }

        payload.syncStatus = "Synced";
        const nextVersion = Number(row.version || 1) + 1;
        payload.version = nextVersion;

        const approvalId = `pap-${crypto.randomUUID()}`;
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE cloud_sync_records
             SET payload = ?, updated_at = ?, updated_by = ?, server_time = ?, version = ?
             WHERE LOWER(school_id) = LOWER(?) AND table_name = ? AND record_id = ?`
          ).bind(
            JSON.stringify(payload),
            ts,
            session.user_id,
            ts,
            nextVersion,
            schoolId,
            row.table_name,
            row.record_id
          ),
          env.DB.prepare(
            `INSERT INTO payment_approvals (id, school_id, payment_id, action, actor_id, actor_name, reason, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(approvalId, schoolId, paymentId, actionLabel, session.user_id, session.full_name, reason || null, ts),
          appendChangeLogStmt(env.DB, {
            schoolId,
            entity: row.table_name,
            recordId: row.record_id,
            operation: "upsert",
            time: ts,
            updatedBy: session.user_id,
          }),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: `PAYMENT_${actionLabel.toUpperCase()}`,
            entityType: row.table_name,
            entityId: paymentId,
            details: `${actionLabel} on ${row.table_name} #${paymentId} (${officialReceiptNumber || "no receipt"}).${reason ? ` Reason: ${reason}` : ""}`,
            request,
            time: ts,
          }),
        ]);

        return noStoreJson({
          ok: true,
          id: paymentId,
          action: actionLabel,
          officialReceiptNumber: officialReceiptNumber || undefined,
          version: nextVersion,
          payload,
          updatedAt: ts,
        });
      }

      // -------------------------------------------------------------
      // PAGINATED CHANGE LOG FEED (GET /api/changes?since=cursor)
      // -------------------------------------------------------------
      if (url.pathname === "/api/changes" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);

        const isOwner = session.is_platform_owner === 1 || session.role === "PlatformOwner";
        const requestedSchool = url.searchParams.get("schoolId")?.trim();
        const schoolId = isOwner && requestedSchool ? requestedSchool : session.active_school_id;
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const sinceParam = url.searchParams.get("since");
        const sinceCursor = sinceParam && /^\d+$/.test(sinceParam) ? Number(sinceParam) : 0;
        const limit = Math.max(1, Math.min(250, Number(url.searchParams.get("limit") || 100)));
        const serverTime = nowIso();

        const [latestRow, rlsCtx] = await Promise.all([
          env.DB.prepare(
            `SELECT COALESCE(MAX(seq), 0) AS latestSeq FROM change_log WHERE LOWER(school_id) = LOWER(?)`
          )
            .bind(schoolId)
            .first<{ latestSeq: number }>(),
          buildCloudSyncRlsContext(schoolId, session),
        ]);

        const latestSeq = Number(latestRow?.latestSeq || 0);

        // If cursor is 0, return initial cursor + changes from dedicated classes table + cloud_sync_records snapshot
        if (sinceCursor === 0) {
          const [allRows, allClassRows] = await Promise.all([
            env.DB.prepare(
              `SELECT table_name, record_id, payload, updated_at, deleted_at, updated_by, version
               FROM cloud_sync_records
               WHERE LOWER(school_id) = LOWER(?) AND table_name != 'classes'
               ORDER BY updated_at ASC
               LIMIT 5000`
            )
              .bind(schoolId)
              .all<{
                table_name: string;
                record_id: string;
                payload: string;
                updated_at: string;
                deleted_at: string | null;
                updated_by: string | null;
                version: number | null;
              }>(),
            env.DB.prepare(
              `SELECT * FROM classes WHERE LOWER(school_id) = LOWER(?) ORDER BY COALESCE(class_num_id, 999999) ASC, updated_at ASC LIMIT 1000`
            )
              .bind(schoolId)
              .all<ClassDbRow>(),
          ]);

          const classChanges = (allClassRows.results || []).map((row) => {
            const isArchived = row.status === "Archived" || !!row.deleted_at;
            return {
              seq: latestSeq,
              entity: "classes",
              recordId: String(row.id),
              operation: isArchived ? ("delete" as const) : ("upsert" as const),
              time: row.updated_at,
              version: Number(row.version || 1),
              deletedAt: isArchived ? row.deleted_at || row.archived_at || row.updated_at : null,
              updatedBy: row.updated_by,
              data: mapClassRowToClient(row) as unknown as Record<string, unknown>,
            };
          });

          const csrChanges = (allRows.results || [])
            .map((row) => {
              let data: Record<string, unknown> | null = null;
              try {
                data = JSON.parse(row.payload) as Record<string, unknown>;
              } catch {
                data = null;
              }
              return {
                seq: latestSeq,
                entity: row.table_name,
                recordId: row.record_id,
                operation: row.deleted_at ? ("delete" as const) : ("upsert" as const),
                time: row.updated_at,
                version: Number(row.version || 1),
                deletedAt: row.deleted_at,
                updatedBy: row.updated_by,
                data,
              };
            })
            .filter((item) =>
              rlsCtx.isVisible({
                table: item.entity,
                recordId: item.recordId,
                data: item.data,
                deletedAt: item.deletedAt,
              })
            );

          const changes = [...classChanges, ...csrChanges];

          return noStoreJson({
            serverTime,
            schoolId,
            cursor: latestSeq,
            latestSeq,
            hasMore: false,
            fullSnapshot: true,
            changes,
          });
        }

        // Incremental cursor query: seq > sinceCursor
        const { results: logRows } = await env.DB.prepare(
          `SELECT seq, school_id, entity, record_id, operation, time, updated_by
           FROM change_log
           WHERE LOWER(school_id) = LOWER(?) AND seq > ?
           ORDER BY seq ASC
           LIMIT ?`
        )
          .bind(schoolId, sinceCursor, limit + 1)
          .all<{
            seq: number;
            school_id: string;
            entity: string;
            record_id: string;
            operation: string;
            time: string;
            updated_by: string | null;
          }>();

        const hasMore = (logRows || []).length > limit;
        const pageRows = (logRows || []).slice(0, limit);
        const nextCursor = pageRows.length > 0 ? Number(pageRows[pageRows.length - 1].seq) : sinceCursor;

        // Deduplicate by entity:record_id keeping highest seq in page
        const latestByKey = new Map<string, (typeof pageRows)[number]>();
        for (const r of pageRows) {
          latestByKey.set(`${r.entity}:${r.record_id}`, r);
        }

        const changes: Array<{
          seq: number;
          entity: string;
          recordId: string;
          operation: string;
          time: string;
          version: number;
          deletedAt: string | null;
          updatedBy: string | null;
          data: Record<string, unknown> | null;
        }> = [];

        // Batch-load all referenced records in <=5 D1 calls (eliminates N+1 subrequest storm)
        const entries = Array.from(latestByKey.values());
        const classIds = Array.from(new Set(entries.filter((e) => e.entity === "classes").map((e) => e.record_id)));
        const asgIds = Array.from(new Set(entries.filter((e) => e.entity === "assignments").map((e) => e.record_id)));
        const subIds = Array.from(new Set(entries.filter((e) => e.entity === "assignmentSubmissions").map((e) => e.record_id)));
        const schoolIds = Array.from(new Set(entries.filter((e) => e.entity === "school").map((e) => e.record_id)));
        const csrEntries = entries.filter(
          (e) =>
            e.entity !== "classes" &&
            e.entity !== "assignments" &&
            e.entity !== "assignmentSubmissions" &&
            e.entity !== "school"
        );
        const csrIds = Array.from(new Set(csrEntries.map((e) => e.record_id)));

        const classMap = new Map<string, ClassDbRow>();
        for (let i = 0; i < classIds.length; i += 80) {
          const chunk = classIds.slice(i, i + 80);
          const { results } = await env.DB.prepare(
            `SELECT * FROM classes WHERE LOWER(school_id) = LOWER(?) AND id IN (${chunk.map(() => "?").join(",")})`
          )
            .bind(schoolId, ...chunk)
            .all<ClassDbRow>();
          for (const r of results || []) classMap.set(String(r.id), r);
        }

        const asgMap = new Map<string, Record<string, unknown>>();
        for (let i = 0; i < asgIds.length; i += 80) {
          const chunk = asgIds.slice(i, i + 80);
          const { results } = await env.DB.prepare(
            `SELECT id, school_id, class_id, subject, title, instructions, due_date,
                    max_score, teacher_id, teacher_name, attachments_json, version,
                    created_at, updated_at, deleted_at
             FROM assignments
             WHERE LOWER(school_id) = LOWER(?) AND id IN (${chunk.map(() => "?").join(",")})`
          )
            .bind(schoolId, ...chunk)
            .all<Record<string, unknown>>();
          for (const r of results || []) asgMap.set(String(r.id), r);
        }

        const subMap = new Map<string, Record<string, unknown>>();
        for (let i = 0; i < subIds.length; i += 80) {
          const chunk = subIds.slice(i, i + 80);
          const { results } = await env.DB.prepare(
            `SELECT id, school_id, assignment_sync_id, class_id, student_id, student_user_id,
                    student_name, answer_text, attachments_json, submitted_at,
                    device_time, server_time, is_late_offline, version,
                    score, max_score, grade, feedback, graded_by, graded_at, updated_at, deleted_at
             FROM assignment_submissions
             WHERE LOWER(school_id) = LOWER(?) AND id IN (${chunk.map(() => "?").join(",")})`
          )
            .bind(schoolId, ...chunk)
            .all<Record<string, unknown>>();
          for (const r of results || []) subMap.set(String(r.id), r);
        }

        const schoolMap = new Map<string, Record<string, unknown>>();
        for (let i = 0; i < schoolIds.length; i += 80) {
          const chunk = schoolIds.slice(i, i + 80);
          const { results } = await env.DB.prepare(
            `SELECT * FROM schools WHERE id IN (${chunk.map(() => "?").join(",")})`
          )
            .bind(...chunk)
            .all<Record<string, unknown>>();
          for (const r of results || []) schoolMap.set(String(r.id), r);
        }

        const csrMap = new Map<
          string,
          {
            payload: string;
            version: number | null;
            updated_at: string;
            deleted_at: string | null;
            updated_by: string | null;
          }
        >();
        for (let i = 0; i < csrIds.length; i += 80) {
          const chunk = csrIds.slice(i, i + 80);
          const { results } = await env.DB.prepare(
            `SELECT table_name, record_id, payload, version, updated_at, deleted_at, updated_by
             FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?) AND record_id IN (${chunk.map(() => "?").join(",")})`
          )
            .bind(schoolId, ...chunk)
            .all<{
              table_name: string;
              record_id: string;
              payload: string;
              version: number | null;
              updated_at: string;
              deleted_at: string | null;
              updated_by: string | null;
            }>();
          for (const r of results || []) {
            csrMap.set(`${r.table_name}:${r.record_id}`, r);
          }
        }

        let cachedStudentParentClassIds: Set<number> | null = null;
        for (const entry of entries) {
          if (entry.entity === "classes") {
            const cls = classMap.get(entry.record_id);
            if (!cls) continue;
            const isArchived = cls.status === "Archived" || !!cls.deleted_at;
            changes.push({
              seq: Number(entry.seq),
              entity: "classes",
              recordId: entry.record_id,
              operation: isArchived ? "delete" : "upsert",
              time: entry.time,
              version: Number(cls.version || 1),
              deletedAt: isArchived ? cls.deleted_at || cls.archived_at || entry.time : null,
              updatedBy: cls.updated_by || entry.updated_by,
              data: mapClassRowToClient(cls) as unknown as Record<string, unknown>,
            });
            continue;
          }

          if (entry.entity === "assignments") {
            const asg = asgMap.get(entry.record_id);
            if (!asg) continue;
            if (!asg.deleted_at) {
              if (session.role === "Bursar" || session.role === "Admissions") continue;
              if (session.role === "Teacher" && rlsCtx.teacherClassIds && !rlsCtx.teacherClassIds.has(Number(asg.class_id))) continue;
              if (session.role === "Student" || session.role === "Parent") {
                if (!cachedStudentParentClassIds) {
                  const idt = session.role === "Student" ? rlsCtx.studentIdentity : rlsCtx.parentIdentity;
                  cachedStudentParentClassIds = idt
                    ? await resolveEnrolledClassIds(schoolId, idt.studentIds, idt.recordIds)
                    : new Set<number>();
                }
                if (!cachedStudentParentClassIds.has(Number(asg.class_id))) continue;
              }
            }
            changes.push({
              seq: Number(entry.seq),
              entity: "assignments",
              recordId: entry.record_id,
              operation: asg.deleted_at ? "delete" : "upsert",
              time: entry.time,
              version: Number(asg.version || 1),
              deletedAt: (asg.deleted_at as string | null) || null,
              updatedBy: entry.updated_by,
              data: {
                syncId: asg.id,
                schoolId: asg.school_id,
                classId: Number(asg.class_id),
                subject: asg.subject,
                title: asg.title,
                instructions: asg.instructions || "",
                dueDate: asg.due_date,
                maxScore: Number(asg.max_score) || 100,
                teacherId: asg.teacher_id,
                teacherName: asg.teacher_name,
                attachments: safeParseAttachments(asg.attachments_json),
                createdAt: asg.created_at,
                updatedAt: asg.updated_at,
                deletedAt: asg.deleted_at || undefined,
              },
            });
            continue;
          }

          if (entry.entity === "assignmentSubmissions") {
            const sub = subMap.get(entry.record_id);
            if (!sub) continue;
            if (!sub.deleted_at) {
              if (session.role === "Bursar" || session.role === "Admissions") continue;
              if (session.role === "Teacher" && rlsCtx.teacherClassIds && !rlsCtx.teacherClassIds.has(Number(sub.class_id))) continue;
              if (session.role === "Student" && rlsCtx.studentIdentity) {
                const match =
                  sub.student_user_id === session.user_id ||
                  rlsCtx.studentIdentity.studentIds.has(Number(sub.student_id));
                if (!match) continue;
              }
              if (session.role === "Parent" && rlsCtx.parentIdentity) {
                if (!rlsCtx.parentIdentity.studentIds.has(Number(sub.student_id))) continue;
              }
            }
            changes.push({
              seq: Number(entry.seq),
              entity: "assignmentSubmissions",
              recordId: entry.record_id,
              operation: sub.deleted_at ? "delete" : "upsert",
              time: entry.time,
              version: Number(sub.version || 1),
              deletedAt: (sub.deleted_at as string | null) || null,
              updatedBy: entry.updated_by,
              data: {
                syncId: sub.id,
                schoolId: sub.school_id,
                assignmentSyncId: sub.assignment_sync_id,
                classId: Number(sub.class_id),
                studentId: Number(sub.student_id),
                studentUserId: sub.student_user_id || undefined,
                studentName: sub.student_name,
                answerText: sub.answer_text || "",
                attachments: safeParseAttachments(sub.attachments_json),
                submittedAt: sub.submitted_at,
                deviceTime: sub.device_time || undefined,
                serverTime: sub.server_time || undefined,
                isLateOffline: sub.is_late_offline === 1,
                score: sub.score !== null && sub.score !== undefined ? Number(sub.score) : undefined,
                maxScore: sub.max_score !== null && sub.max_score !== undefined ? Number(sub.max_score) : undefined,
                grade: sub.grade || undefined,
                feedback: sub.feedback || undefined,
                gradedBy: sub.graded_by || undefined,
                gradedAt: sub.graded_at || undefined,
                updatedAt: sub.updated_at,
                deletedAt: sub.deleted_at || undefined,
              },
            });
            continue;
          }

          if (entry.entity === "school") {
            const sRow = schoolMap.get(entry.record_id);
            if (sRow) {
              changes.push({
                seq: Number(entry.seq),
                entity: "school",
                recordId: entry.record_id,
                operation: entry.operation,
                time: entry.time,
                version: Number(sRow.version || 1),
                deletedAt: (sRow.deleted_at as string | null) || null,
                updatedBy: entry.updated_by,
                data: sanitizeSchoolRow(sRow),
              });
            }
            continue;
          }

          // Standard cloud_sync_records entity
          const csr = csrMap.get(`${entry.entity}:${entry.record_id}`);
          let data: Record<string, unknown> | null = null;
          if (csr?.payload) {
            try {
              data = JSON.parse(csr.payload) as Record<string, unknown>;
            } catch {
              data = null;
            }
          }

          const deletedAt = csr?.deleted_at || (entry.operation === "delete" ? entry.time : null);
          if (
            !rlsCtx.isVisible({
              table: entry.entity,
              recordId: entry.record_id,
              data,
              deletedAt,
            })
          ) {
            continue;
          }

          changes.push({
            seq: Number(entry.seq),
            entity: entry.entity,
            recordId: entry.record_id,
            operation: deletedAt ? "delete" : "upsert",
            time: entry.time,
            version: Number(csr?.version || 1),
            deletedAt,
            updatedBy: csr?.updated_by || entry.updated_by,
            data,
          });
        }

        return noStoreJson({
          serverTime,
          schoolId,
          cursor: nextCursor,
          latestSeq,
          hasMore,
          fullSnapshot: false,
          changes,
        });
      }

      // -------------------------------------------------------------
      // DEPENDENCY-ORDERED, IDEMPOTENT OFFLINE OUTBOX PROCESSOR
      // -------------------------------------------------------------
      if (url.pathname === "/api/sync/outbox" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required or account disabled." }, 401);

        const body = await readJson<{
          schoolId?: string;
          items?: Array<{
            uuid?: string;
            action?: string;
            actionType?: string;
            type?: string;
            table?: string;
            entity?: string;
            recordId?: string;
            operation?: "upsert" | "delete";
            baseVersion?: number;
            deviceTime?: string;
            dependencyOrder?: number;
            data?: Record<string, unknown> | null;
          }>;
        }>(request);

        const rawItems = Array.isArray(body?.items) ? body.items : [];
        if (rawItems.length === 0) {
          return noStoreJson({ ok: true, serverTime: nowIso(), results: [] });
        }
        if (rawItems.length > 150) {
          return noStoreJson({ error: "Outbox batch exceeds 150 items." }, 400);
        }

        const isOwner = session.is_platform_owner === 1 || session.role === "PlatformOwner";
        const schoolId = resolveSchoolIdForSession(session, body?.schoolId);
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const ONLINE_ONLY_ACTIONS = new Set([
          "login",
          "logout",
          "change_password",
          "reset_pin",
          "create_user",
          "delete_user",
          "register_school",
          "update_school_status",
          "second_step_signin",
          "approve_payment",
          "verify_payment",
          "reject_payment",
          "reverse_payment",
          "ai_ask",
        ]);

        const DEPENDENCY_PRIORITY: Record<string, number> = {
          classes: 10,
          students: 20,
          staff: 25,
          fees: 30,
          paymentProofs: 35,
          notices: 40,
          attendance: 45,
          calendarEvents: 50,
          settings: 55,
          assignments: 60,
          assignmentSubmissions: 70,
        };

        const sortedItems = [...rawItems].sort((a, b) => {
          const ea = String(a.entity || a.table || "");
          const eb = String(b.entity || b.table || "");
          const pa = a.dependencyOrder ?? DEPENDENCY_PRIORITY[ea] ?? 50;
          const pb = b.dependencyOrder ?? DEPENDENCY_PRIORITY[eb] ?? 50;
          return pa - pb;
        });

        const isAdminRole =
          isOwner || session.role === "TenantAdmin" || session.role === "HeadTeacher";
        const allowedWriteTables = new Set<string>(
          isAdminRole
            ? [
                "classes", "students", "staff", "fees", "paymentProofs", "notices", "attendance",
                "calendarEvents", "settings", "assignments", "assignmentSubmissions",
                ...Array.from(EXTRA_SYNCED_ENTITIES),
              ]
            : session.role === "Bursar"
              ? ["fees", "paymentProofs", "feeDiscountSettings", "onboardingState"]
              : session.role === "Teacher"
                ? [
                    "classes", "students", "attendance", "notices", "calendarEvents",
                    "assignments", "assignmentSubmissions", "parentTeacherBookings", "onboardingState",
                  ]
                : session.role === "Admissions"
                  ? ["students", "classes", "notices", "onboardingState"]
                  : session.role === "Parent"
                    ? ["paymentProofs", "parentTeacherBookings", "onboardingState"]
                    : session.role === "Student"
                      ? ["assignmentSubmissions", "onboardingState"]
                      : []
        );

        const [teacherClassIds, parentIdentity, studentIdentity] = await Promise.all([
          session.role === "Teacher" ? resolveTeacherClassIdsFromCloud(env.DB, schoolId, session) : Promise.resolve(null),
          session.role === "Parent" ? resolveParentStudentIdsFromCloud(env.DB, schoolId, session) : Promise.resolve(null),
          session.role === "Student" ? resolveStudentIdentityFromCloud(env.DB, schoolId, session) : Promise.resolve(null),
        ]);

        const results: Array<{
          uuid: string;
          entity: string;
          recordId: string;
          status: "Synced" | "Failed" | "Conflict";
          version?: number;
          classNumId?: number;
          syncId?: string;
          classRecord?: ReturnType<typeof mapClassRowToClient>;
          studentCode?: string;
          officialReceiptNumber?: string;
          duplicateWarning?: string;
          conflictId?: string;
          idempotentDuplicate?: boolean;
          error?: string;
        }> = [];

        const serverTime = nowIso();

        // Pre-fetch all outbox receipts & existing cloud_sync_records in batched queries to avoid D1 subrequest storms
        const allUuids = Array.from(new Set(sortedItems.map((it) => String(it.uuid || "").trim()).filter(Boolean)));
        const receiptMap = new Map<
          string,
          {
            client_uuid: string;
            entity: string;
            record_id: string;
            status: string;
            official_receipt_number: string | null;
            duplicate_warning: string | null;
            conflict_id: string | null;
          }
        >();
        for (let i = 0; i < allUuids.length; i += 80) {
          const chunk = allUuids.slice(i, i + 80);
          const { results: receiptRows } = await env.DB.prepare(
            `SELECT client_uuid, entity, record_id, status, official_receipt_number, duplicate_warning, conflict_id
             FROM outbox_receipts
             WHERE client_uuid IN (${chunk.map(() => "?").join(",")})`
          )
            .bind(...chunk)
            .all<{
              client_uuid: string;
              entity: string;
              record_id: string;
              status: string;
              official_receipt_number: string | null;
              duplicate_warning: string | null;
              conflict_id: string | null;
            }>();
          for (const rr of receiptRows || []) receiptMap.set(rr.client_uuid, rr);
        }

        const stdRecordIds = Array.from(
          new Set(
            sortedItems
              .filter((it) => {
                const ent = String(it.entity || it.table || "").trim();
                return ent && ent !== "assignments" && ent !== "assignmentSubmissions";
              })
              .map((it) => String(it.recordId || "").trim())
              .filter(Boolean)
          )
        );
        const existingCsrMap = new Map<
          string,
          {
            payload: string;
            version: number | null;
            deleted_at: string | null;
            updated_by: string | null;
            updated_at: string;
          }
        >();
        for (let i = 0; i < stdRecordIds.length; i += 80) {
          const chunk = stdRecordIds.slice(i, i + 80);
          const { results: csrRows } = await env.DB.prepare(
            `SELECT table_name, record_id, payload, version, deleted_at, updated_by, updated_at
             FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?) AND record_id IN (${chunk.map(() => "?").join(",")})`
          )
            .bind(schoolId, ...chunk)
            .all<{
              table_name: string;
              record_id: string;
              payload: string;
              version: number | null;
              deleted_at: string | null;
              updated_by: string | null;
              updated_at: string;
            }>();
          for (const cr of csrRows || []) {
            existingCsrMap.set(`${cr.table_name}:${cr.record_id}`, cr);
          }
        }

        const pendingStdWriteStmts: D1PreparedStatement[] = [];
        let studentIdRegistry: { maxNum: number; codeToRecordId: Map<string, string> } | null = null;
        const loadStudentIdRegistry = async () => {
          if (studentIdRegistry) return studentIdRegistry;
          let maxNum = 0;
          const codeToRecordId = new Map<string, string>();
          const { results: stuRows } = await env.DB.prepare(
            `SELECT record_id, payload FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?) AND table_name = 'students' AND deleted_at IS NULL`
          )
            .bind(schoolId)
            .all<{ record_id: string; payload: string }>();
          for (const sr of stuRows || []) {
            try {
              const p = JSON.parse(sr.payload) as Record<string, unknown>;
              const code = String(p.nationalId || "").trim();
              if (code) {
                codeToRecordId.set(code.toLowerCase(), sr.record_id);
                const m = code.match(/^STU-(\d+)$/i);
                if (m) {
                  const n = parseInt(m[1], 10);
                  if (Number.isFinite(n) && n > maxNum) maxNum = n;
                }
              }
            } catch {
              // ignore malformed payload
            }
          }
          studentIdRegistry = { maxNum, codeToRecordId };
          return studentIdRegistry;
        };

        for (const item of sortedItems) {
          const uuid = String(item.uuid || "").trim();
          const entity = String(item.entity || item.table || "").trim();
          const recordId = String(item.recordId || "").trim();
          const action = String(item.action || item.actionType || item.type || "").trim();
          const operation: "upsert" | "delete" = item.operation === "delete" ? "delete" : "upsert";
          const deviceTime = item.deviceTime || serverTime;

          if (!uuid) {
            results.push({ uuid: "", entity, recordId, status: "Failed", error: "Missing idempotency UUID." });
            continue;
          }

          if (ONLINE_ONLY_ACTIONS.has(action)) {
            results.push({
              uuid,
              entity,
              recordId,
              status: "Failed",
              error: "ONLINE_ONLY_REQUIRED: This security/approval action requires an active online request and cannot run from the offline outbox.",
            });
            continue;
          }

          // 1. UUID Idempotency check (from pre-fetched map)
          const existingReceipt = receiptMap.get(uuid);

          if (existingReceipt) {
            results.push({
              uuid,
              entity: existingReceipt.entity,
              recordId: existingReceipt.record_id,
              status: (existingReceipt.status as "Synced" | "Failed" | "Conflict") || "Synced",
              officialReceiptNumber: existingReceipt.official_receipt_number || undefined,
              duplicateWarning: existingReceipt.duplicate_warning || undefined,
              conflictId: existingReceipt.conflict_id || undefined,
              idempotentDuplicate: true,
            });
            continue;
          }

          if (!entity || !recordId || !allowedWriteTables.has(entity)) {
            results.push({
              uuid,
              entity,
              recordId,
              status: "Failed",
              error: `Permission denied: role ${session.role} cannot write ${entity || "unknown"}.`,
            });
            continue;
          }

          const incomingData = item.data && typeof item.data === "object" ? { ...item.data } : {};

          // 2. Fine-grained RLS write check
          let rlsError: string | null = null;
          if (session.role === "Teacher" && teacherClassIds && operation === "upsert") {
            if (entity === "assignments" || entity === "attendance" || entity === "assignmentSubmissions") {
              const cid = Number(incomingData.classId);
              if (Number.isFinite(cid) && !teacherClassIds.has(cid)) {
                rlsError = "Class is not assigned to this teacher.";
              }
            } else if (entity === "students") {
              const sd = incomingData.schoolData as Record<string, unknown> | undefined;
              const cid = Number(sd?.classId ?? incomingData.classId);
              if (Number.isFinite(cid) && !teacherClassIds.has(cid)) {
                rlsError = "Student's class is not assigned to this teacher.";
              }
            }
          } else if (entity === "onboardingState") {
            const ownerId = String(incomingData.userId || recordId).trim();
            if (ownerId && ownerId !== session.user_id && !isAdminRole) {
              rlsError = "You can only update your own onboarding checklist.";
            } else {
              incomingData.userId = ownerId || session.user_id;
            }
          } else if (session.role === "Parent" && entity === "parentTeacherBookings") {
            incomingData.parentUserId = session.user_id;
          } else if (session.role === "Parent" && entity === "paymentProofs" && parentIdentity) {
            const sid = Number(incomingData.studentId);
            if (!Number.isFinite(sid) || !parentIdentity.studentIds.has(sid)) {
              rlsError = "Parent can only submit payment proofs for linked children.";
            }
          } else if (session.role === "Student" && entity === "assignmentSubmissions" && studentIdentity) {
            const sid = Number(incomingData.studentId);
            if (studentIdentity.studentIds.size > 0 && (!Number.isFinite(sid) || !studentIdentity.studentIds.has(sid))) {
              rlsError = "Student can only submit their own assignment work.";
            }
          }

          if (rlsError) {
            results.push({ uuid, entity, recordId, status: "Failed", error: rlsError });
            continue;
          }

          // 3. Special handling for assignmentSubmissions
          if (entity === "assignmentSubmissions") {
            const asgSyncId = String(incomingData.assignmentSyncId || "");
            const studentId = Number(incomingData.studentId || 0);
            const classId = Number(incomingData.classId || 0);
            if (!asgSyncId || !studentId || !classId) {
              results.push({ uuid, entity, recordId, status: "Failed", error: "Missing assignment submission keys." });
              continue;
            }
            const [existingSub, asgRow] = await Promise.all([
              env.DB.prepare(
                `SELECT id, student_user_id, score, max_score, grade, feedback, graded_by, version
                 FROM assignment_submissions
                 WHERE LOWER(school_id) = LOWER(?) AND (id = ? OR (assignment_sync_id = ? AND student_id = ?)) LIMIT 1`
              )
                .bind(schoolId, recordId, asgSyncId, studentId)
                .first<Record<string, unknown>>(),
              env.DB.prepare(
                `SELECT due_date FROM assignments WHERE id = ? AND LOWER(school_id) = LOWER(?) LIMIT 1`
              )
                .bind(asgSyncId, schoolId)
                .first<{ due_date: string }>(),
            ]);

            if (existingSub && item.baseVersion !== undefined && Number(existingSub.version || 1) > Number(item.baseVersion)) {
              // Two offline edits to marks/submission raise a conflict instead of last-write-wins
              const conflictId = `cnf-${crypto.randomUUID()}`;
              await env.DB.batch([
                env.DB.prepare(
                  `INSERT INTO conflicts (id, school_id, entity, record_id, client_uuid, base_version, server_version, incoming_payload, current_payload, submitted_by, submitted_by_name, status, created_at)
                   VALUES (?, ?, 'assignmentSubmissions', ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?)`
                ).bind(
                  conflictId,
                  schoolId,
                  String(existingSub.id),
                  uuid,
                  Number(item.baseVersion),
                  Number(existingSub.version || 1),
                  JSON.stringify(incomingData),
                  JSON.stringify(existingSub),
                  session.user_id,
                  session.full_name,
                  serverTime
                ),
                env.DB.prepare(
                  `INSERT INTO outbox_receipts (client_uuid, school_id, user_id, entity, record_id, status, conflict_id, processed_at)
                   VALUES (?, ?, ?, 'assignmentSubmissions', ?, 'Conflict', ?, ?)`
                ).bind(uuid, schoolId, session.user_id, String(existingSub.id), conflictId, serverTime),
              ]);
              results.push({
                uuid,
                entity,
                recordId: String(existingSub.id),
                status: "Conflict",
                conflictId,
                error: "Version conflict: server record was modified since you edited it offline.",
              });
              continue;
            }

            const finalId = String(existingSub?.id || recordId);
            const dueCutoff = asgRow?.due_date ? `${asgRow.due_date.slice(0, 10)}T23:59:59.999Z` : null;
            const isLateOffline = dueCutoff && (deviceTime > dueCutoff || serverTime > dueCutoff) ? 1 : 0;
            const nextVer = existingSub ? Number(existingSub.version || 1) + 1 : 1;

            await env.DB.batch([
              env.DB.prepare(
                `INSERT INTO assignment_submissions (
                   id, school_id, assignment_sync_id, class_id, student_id, student_user_id,
                   student_name, answer_text, attachments_json, submitted_at, device_time, server_time,
                   is_late_offline, max_score, score, grade, feedback, graded_by, graded_at, version, updated_at, deleted_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(school_id, assignment_sync_id, student_id) DO UPDATE SET
                   student_name = excluded.student_name,
                   answer_text = excluded.answer_text,
                   attachments_json = excluded.attachments_json,
                   submitted_at = excluded.submitted_at,
                   device_time = excluded.device_time,
                   server_time = excluded.server_time,
                   is_late_offline = excluded.is_late_offline,
                   score = COALESCE(excluded.score, assignment_submissions.score),
                   max_score = COALESCE(excluded.max_score, assignment_submissions.max_score),
                   grade = COALESCE(excluded.grade, assignment_submissions.grade),
                   feedback = COALESCE(excluded.feedback, assignment_submissions.feedback),
                   graded_by = COALESCE(excluded.graded_by, assignment_submissions.graded_by),
                   graded_at = COALESCE(excluded.graded_at, assignment_submissions.graded_at),
                   version = COALESCE(assignment_submissions.version, 1) + 1,
                   updated_at = excluded.updated_at,
                   deleted_at = excluded.deleted_at`
              ).bind(
                finalId,
                schoolId,
                asgSyncId,
                classId,
                studentId,
                session.role === "Student" ? session.user_id : (existingSub?.student_user_id as string | null) || null,
                String(incomingData.studentName || session.full_name),
                String(incomingData.answerText || ""),
                JSON.stringify(Array.isArray(incomingData.attachments) ? incomingData.attachments : []),
                String(incomingData.submittedAt || deviceTime),
                deviceTime,
                serverTime,
                isLateOffline,
                incomingData.maxScore !== undefined ? Number(incomingData.maxScore) : 100,
                incomingData.score !== undefined ? Number(incomingData.score) : null,
                incomingData.grade !== undefined ? String(incomingData.grade) : null,
                incomingData.feedback !== undefined ? String(incomingData.feedback) : null,
                incomingData.gradedBy !== undefined ? String(incomingData.gradedBy) : null,
                incomingData.gradedAt !== undefined ? String(incomingData.gradedAt) : null,
                nextVer,
                serverTime,
                operation === "delete" ? serverTime : null
              ),
              appendChangeLogStmt(env.DB, {
                schoolId,
                entity: "assignmentSubmissions",
                recordId: finalId,
                operation,
                time: serverTime,
                updatedBy: session.user_id,
              }),
              env.DB.prepare(
                `INSERT INTO outbox_receipts (client_uuid, school_id, user_id, entity, record_id, status, processed_at)
                 VALUES (?, ?, ?, 'assignmentSubmissions', ?, 'Synced', ?)`
              ).bind(uuid, schoolId, session.user_id, finalId, serverTime),
              writeAuditStmt(env.DB, {
                schoolId,
                actorId: session.user_id,
                actorName: session.full_name,
                action: "OUTBOX_ASSIGNMENT_SUBMISSION",
                entityType: "assignment_submission",
                entityId: finalId,
                details: `Synced submission ${finalId} from offline outbox.`,
                request,
                time: serverTime,
              }),
            ]);

            results.push({ uuid, entity, recordId: finalId, status: "Synced", version: nextVer });
            continue;
          }

          if (entity === "assignments") {
            const existingAsg = await env.DB.prepare(
              `SELECT id, version, title, due_date, max_score FROM assignments WHERE id = ? AND LOWER(school_id) = LOWER(?) LIMIT 1`
            )
              .bind(recordId, schoolId)
              .first<Record<string, unknown>>();
            const nextVer = existingAsg ? Number(existingAsg.version || 1) + 1 : 1;

            await env.DB.batch([
              env.DB.prepare(
                `INSERT INTO assignments (
                   id, school_id, class_id, subject, title, instructions, due_date,
                   max_score, teacher_id, teacher_name, attachments_json, version, created_at, updated_at, deleted_at
                 )
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   class_id = excluded.class_id,
                   subject = excluded.subject,
                   title = excluded.title,
                   instructions = excluded.instructions,
                   due_date = excluded.due_date,
                   max_score = excluded.max_score,
                   attachments_json = excluded.attachments_json,
                   version = COALESCE(assignments.version, 1) + 1,
                   updated_at = excluded.updated_at,
                   deleted_at = excluded.deleted_at`
              ).bind(
                recordId,
                schoolId,
                Number(incomingData.classId || 0),
                String(incomingData.subject || "General"),
                String(incomingData.title || "Untitled"),
                String(incomingData.instructions || ""),
                String(incomingData.dueDate || serverTime.slice(0, 10)),
                Math.max(1, Number(incomingData.maxScore) || 100),
                session.user_id,
                String(incomingData.teacherName || session.full_name),
                JSON.stringify(Array.isArray(incomingData.attachments) ? incomingData.attachments : []),
                nextVer,
                String(incomingData.createdAt || deviceTime),
                serverTime,
                operation === "delete" ? serverTime : null
              ),
              appendChangeLogStmt(env.DB, {
                schoolId,
                entity: "assignments",
                recordId,
                operation,
                time: serverTime,
                updatedBy: session.user_id,
              }),
              env.DB.prepare(
                `INSERT INTO outbox_receipts (client_uuid, school_id, user_id, entity, record_id, status, processed_at)
                 VALUES (?, ?, ?, 'assignments', ?, 'Synced', ?)`
              ).bind(uuid, schoolId, session.user_id, recordId, serverTime),
            ]);
            results.push({ uuid, entity, recordId, status: "Synced", version: nextVer });
            continue;
          }

          if (entity === "classes") {
            if (!CLASS_WRITE_ROLES.has(session.role)) {
              results.push({
                uuid,
                entity,
                recordId,
                status: "Failed",
                error: `Permission denied: role ${session.role} cannot write classes.`,
              });
              continue;
            }
            const syncIdCandidate =
              typeof incomingData.syncId === "string" && incomingData.syncId.trim()
                ? incomingData.syncId.trim()
                : recordId;
            const existingCls = await findClassRowInSchool(env.DB, schoolId, syncIdCandidate);
            const isArchive = operation === "delete" || incomingData.status === "Archived";
            const baseVersion = item.baseVersion !== undefined && Number.isFinite(Number(item.baseVersion))
              ? Number(item.baseVersion)
              : undefined;

            if (existingCls && baseVersion !== undefined && Number(existingCls.version || 1) > baseVersion) {
              const conflictId = `cnf-${crypto.randomUUID()}`;
              const currentMapped = mapClassRowToClient(existingCls);
              await env.DB.batch([
                env.DB.prepare(
                  `INSERT INTO conflicts (id, school_id, entity, record_id, client_uuid, base_version, server_version, incoming_payload, current_payload, submitted_by, submitted_by_name, status, created_at)
                   VALUES (?, ?, 'classes', ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?)`
                ).bind(
                  conflictId,
                  schoolId,
                  existingCls.id,
                  uuid,
                  baseVersion,
                  Number(existingCls.version || 1),
                  JSON.stringify(incomingData),
                  JSON.stringify(currentMapped),
                  session.user_id,
                  session.full_name,
                  serverTime
                ),
                env.DB.prepare(
                  `INSERT INTO outbox_receipts (client_uuid, school_id, user_id, entity, record_id, status, conflict_id, processed_at)
                   VALUES (?, ?, ?, 'classes', ?, 'Conflict', ?, ?)`
                ).bind(uuid, schoolId, session.user_id, existingCls.id, conflictId, serverTime),
              ]);
              results.push({
                uuid,
                entity,
                recordId: existingCls.id,
                syncId: existingCls.id,
                classNumId: existingCls.class_num_id ?? undefined,
                status: "Conflict",
                conflictId,
                version: Number(existingCls.version || 1),
                error: `Conflict on class "${existingCls.name}": server v${existingCls.version || 1} is ahead of offline v${baseVersion}.`,
              });
              continue;
            }

            if (existingCls) {
              const nextVer = Number(existingCls.version || 1) + 1;
              const nextName =
                incomingData.name !== undefined ? String(incomingData.name).trim() || existingCls.name : existingCls.name;
              await env.DB.batch([
                env.DB.prepare(
                  `UPDATE classes
                   SET name = ?, level = ?, academic_year = ?, legacy_teacher_num_id = ?,
                       assigned_teacher_name = ?, subject_teachers_json = ?, courses_json = ?,
                       timetable_json = ?, fee_amount = ?, lms_url = ?, class_performance_note = ?,
                       class_performance_updated_at = ?, class_performance_updated_by = ?,
                       campus_id = ?, status = ?, archived_at = ?, archived_by = ?, deleted_at = ?,
                       version = ?, updated_by = ?, updated_at = ?
                   WHERE id = ? AND LOWER(school_id) = LOWER(?)`
                ).bind(
                  nextName,
                  incomingData.level !== undefined ? (incomingData.level ? String(incomingData.level).trim() : null) : existingCls.level,
                  incomingData.academicYear !== undefined ? String(incomingData.academicYear || "2026").trim() : existingCls.academic_year || "2026",
                  incomingData.teacherId !== undefined && Number.isFinite(Number(incomingData.teacherId)) && Number(incomingData.teacherId) > 0
                    ? Number(incomingData.teacherId)
                    : existingCls.legacy_teacher_num_id,
                  incomingData.assignedTeacherName !== undefined
                    ? incomingData.assignedTeacherName
                      ? String(incomingData.assignedTeacherName).trim()
                      : null
                    : existingCls.assigned_teacher_name,
                  incomingData.subjectTeachers !== undefined
                    ? JSON.stringify(safeParseJsonArray(incomingData.subjectTeachers))
                    : existingCls.subject_teachers_json || "[]",
                  incomingData.courses !== undefined
                    ? JSON.stringify(safeParseJsonArray(incomingData.courses))
                    : existingCls.courses_json || "[]",
                  incomingData.timetable !== undefined
                    ? JSON.stringify(safeParseJsonArray(incomingData.timetable))
                    : existingCls.timetable_json || "[]",
                  incomingData.feeAmount !== undefined && Number.isFinite(Number(incomingData.feeAmount))
                    ? Number(incomingData.feeAmount)
                    : existingCls.fee_amount,
                  incomingData.lmsUrl !== undefined
                    ? incomingData.lmsUrl
                      ? String(incomingData.lmsUrl).trim()
                      : null
                    : existingCls.lms_url,
                  incomingData.classPerformanceNote !== undefined
                    ? incomingData.classPerformanceNote
                      ? String(incomingData.classPerformanceNote).trim()
                      : null
                    : existingCls.class_performance_note,
                  incomingData.classPerformanceNote !== undefined ? serverTime : existingCls.class_performance_updated_at,
                  incomingData.classPerformanceNote !== undefined ? session.full_name || session.user_id : existingCls.class_performance_updated_by,
                  incomingData.campusId !== undefined ? String(incomingData.campusId || "main").trim() : existingCls.campus_id || "main",
                  isArchive ? "Archived" : "Active",
                  isArchive ? serverTime : null,
                  isArchive ? session.user_id : null,
                  isArchive ? serverTime : null,
                  nextVer,
                  session.user_id,
                  serverTime,
                  existingCls.id,
                  schoolId
                ),
                appendChangeLogStmt(env.DB, {
                  schoolId,
                  entity: "classes",
                  recordId: existingCls.id,
                  operation: isArchive ? "delete" : "upsert",
                  time: serverTime,
                  updatedBy: session.user_id,
                }),
                env.DB.prepare(
                  `INSERT INTO outbox_receipts (client_uuid, school_id, user_id, entity, record_id, status, processed_at)
                   VALUES (?, ?, ?, 'classes', ?, 'Synced', ?)`
                ).bind(uuid, schoolId, session.user_id, existingCls.id, serverTime),
                writeAuditStmt(env.DB, {
                  schoolId,
                  actorId: session.user_id,
                  actorName: session.full_name,
                  action: isArchive ? "OUTBOX_ARCHIVE_CLASS" : "OUTBOX_UPDATE_CLASS",
                  entityType: "classes",
                  entityId: existingCls.id,
                  details: `${isArchive ? "Archived" : "Updated"} class "${nextName}" (#${existingCls.class_num_id ?? existingCls.id}) from offline outbox [v${nextVer}].`,
                  request,
                  time: serverTime,
                }),
              ]);
              const updatedRow = await env.DB.prepare(`SELECT * FROM classes WHERE id = ? LIMIT 1`)
                .bind(existingCls.id)
                .first<ClassDbRow>();
              results.push({
                uuid,
                entity,
                recordId: existingCls.id,
                syncId: existingCls.id,
                classNumId: existingCls.class_num_id ?? undefined,
                classRecord: updatedRow ? mapClassRowToClient(updatedRow) : undefined,
                status: "Synced",
                version: nextVer,
              });
              continue;
            }

            if (isArchive) {
              await env.DB.prepare(
                `INSERT INTO outbox_receipts (client_uuid, school_id, user_id, entity, record_id, status, processed_at)
                 VALUES (?, ?, ?, 'classes', ?, 'Synced', ?)`
              ).bind(uuid, schoolId, session.user_id, syncIdCandidate, serverTime).run();
              results.push({ uuid, entity, recordId: syncIdCandidate, syncId: syncIdCandidate, status: "Synced" });
              continue;
            }

            const newId = syncIdCandidate.startsWith("cls-") ? syncIdCandidate : `cls-${crypto.randomUUID()}`;
            const numId = await nextClassNumIdForSchool(env.DB, schoolId);
            const clsName = String(incomingData.name || "Untitled Class").trim();
            await env.DB.batch([
              env.DB.prepare(
                `INSERT INTO classes (
                   id, school_id, class_num_id, name, level, academic_year,
                   legacy_teacher_num_id, assigned_teacher_name, subject_teachers_json,
                   courses_json, timetable_json, fee_amount, lms_url,
                   class_performance_note, campus_id, status, version, created_by, updated_by, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', 1, ?, ?, ?, ?)`
              ).bind(
                newId,
                schoolId,
                numId,
                clsName,
                incomingData.level ? String(incomingData.level).trim() : null,
                String(incomingData.academicYear || new Date().getUTCFullYear()).trim(),
                Number.isFinite(Number(incomingData.teacherId)) && Number(incomingData.teacherId) > 0 ? Number(incomingData.teacherId) : null,
                incomingData.assignedTeacherName ? String(incomingData.assignedTeacherName).trim() : null,
                JSON.stringify(safeParseJsonArray(incomingData.subjectTeachers)),
                JSON.stringify(safeParseJsonArray(incomingData.courses)),
                JSON.stringify(safeParseJsonArray(incomingData.timetable)),
                Number.isFinite(Number(incomingData.feeAmount)) ? Number(incomingData.feeAmount) : null,
                incomingData.lmsUrl ? String(incomingData.lmsUrl).trim() : null,
                incomingData.classPerformanceNote ? String(incomingData.classPerformanceNote).trim() : null,
                String(incomingData.campusId || "main").trim() || "main",
                session.user_id,
                session.user_id,
                serverTime,
                serverTime
              ),
              appendChangeLogStmt(env.DB, {
                schoolId,
                entity: "classes",
                recordId: newId,
                operation: "upsert",
                time: serverTime,
                updatedBy: session.user_id,
              }),
              env.DB.prepare(
                `INSERT INTO outbox_receipts (client_uuid, school_id, user_id, entity, record_id, status, processed_at)
                 VALUES (?, ?, ?, 'classes', ?, 'Synced', ?)`
              ).bind(uuid, schoolId, session.user_id, newId, serverTime),
              writeAuditStmt(env.DB, {
                schoolId,
                actorId: session.user_id,
                actorName: session.full_name,
                action: "OUTBOX_CREATE_CLASS",
                entityType: "classes",
                entityId: newId,
                details: `Created class "${clsName}" (#${numId}) from offline outbox [v1].`,
                request,
                time: serverTime,
              }),
            ]);
            const createdRow = await env.DB.prepare(`SELECT * FROM classes WHERE id = ? LIMIT 1`)
              .bind(newId)
              .first<ClassDbRow>();
            results.push({
              uuid,
              entity,
              recordId: newId,
              syncId: newId,
              classNumId: numId,
              classRecord: createdRow ? mapClassRowToClient(createdRow) : undefined,
              status: "Synced",
              version: 1,
            });
            continue;
          }

          // 4. Standard cloud_sync_records with conflict detection & append-only payment rules (from pre-fetched map)
          const existingRow = existingCsrMap.get(`${entity}:${recordId}`) || null;

          const currentVersion = Number(existingRow?.version || 1);
          const baseVersion = item.baseVersion !== undefined ? Number(item.baseVersion) : undefined;
          const versionConflictEntities = new Set(["students", "classes", "fees", "attendance"]);

          // Detect version conflict (never silently overwrite marks, fees, enrolment, or existing payment records)
          if (
            existingRow &&
            !existingRow.deleted_at &&
            versionConflictEntities.has(entity) &&
            baseVersion !== undefined &&
            currentVersion > baseVersion
          ) {
            const conflictId = `cnf-${crypto.randomUUID()}`;
            await env.DB.batch([
              env.DB.prepare(
                `INSERT INTO conflicts (id, school_id, entity, record_id, client_uuid, base_version, server_version, incoming_payload, current_payload, submitted_by, submitted_by_name, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?)`
              ).bind(
                conflictId,
                schoolId,
                entity,
                recordId,
                uuid,
                baseVersion,
                currentVersion,
                JSON.stringify(incomingData),
                existingRow.payload,
                session.user_id,
                session.full_name,
                serverTime
              ),
              env.DB.prepare(
                `INSERT INTO outbox_receipts (client_uuid, school_id, user_id, entity, record_id, status, conflict_id, processed_at)
                 VALUES (?, ?, ?, ?, ?, 'Conflict', ?, ?)`
              ).bind(uuid, schoolId, session.user_id, entity, recordId, conflictId, serverTime),
            ]);

            results.push({
              uuid,
              entity,
              recordId,
              status: "Conflict",
              conflictId,
              version: currentVersion,
              error: `Conflict on ${entity} #${recordId}: server v${currentVersion} is ahead of offline v${baseVersion}. Sent to conflict review.`,
            });
            continue;
          }

          let officialReceiptNumber: string | undefined;
          let duplicateWarning: string | undefined;

          if (entity === "fees" && operation === "upsert") {
            // Never allow offline capture to self-approve or bypass EcoCash/Bank manual verification
            if (incomingData.receiptNumber && String(incomingData.receiptNumber).startsWith("PENDING-")) {
              incomingData.provisionalReceiptNumber = incomingData.receiptNumber;
            }
            if (!existingRow) {
              officialReceiptNumber = await generateOfficialReceiptNumber(env.DB, schoolId);
              incomingData.receiptNumber = officialReceiptNumber;
              incomingData.officialReceiptNumber = officialReceiptNumber;
              incomingData.approvalStatus = "Pending";
              incomingData.verificationStatus = "Unverified";
            } else {
              // Preserve existing server approval/verification/receipt fields against offline tampering
              try {
                const prev = JSON.parse(existingRow.payload) as Record<string, unknown>;
                officialReceiptNumber = String(prev.officialReceiptNumber || prev.receiptNumber || "");
                incomingData.receiptNumber = officialReceiptNumber || prev.receiptNumber;
                incomingData.officialReceiptNumber = officialReceiptNumber || prev.officialReceiptNumber;
                incomingData.approvalStatus = prev.approvalStatus || "Pending";
                incomingData.approvedBy = prev.approvedBy;
                incomingData.approvedAt = prev.approvedAt;
                incomingData.verificationStatus = prev.verificationStatus || "Unverified";
              } catch {
                incomingData.approvalStatus = "Pending";
                incomingData.verificationStatus = "Unverified";
              }
            }

            duplicateWarning = await findDuplicatePaymentWarning(env.DB, schoolId, {
              reference: String(incomingData.reference || ""),
              studentId: Number(incomingData.studentId || 0),
              amount: Number(incomingData.amount || 0),
              date: String(incomingData.date || ""),
              excludeRecordId: recordId,
            });
            if (duplicateWarning) {
              incomingData.duplicateWarning = duplicateWarning;
            }
          }

          if (entity === "paymentProofs" && operation === "upsert") {
            incomingData.status = "Pending";
            incomingData.verificationStatus = "Unverified";
            duplicateWarning = await findDuplicatePaymentWarning(env.DB, schoolId, {
              reference: String(incomingData.paymentReference || incomingData.reference || ""),
              studentId: Number(incomingData.studentId || 0),
              amount: Number(incomingData.amount || 0),
              date: String(incomingData.date || ""),
              excludeRecordId: recordId,
            });
            if (duplicateWarning) {
              incomingData.duplicateWarning = duplicateWarning;
            }
          }

          let assignedStudentCode: string | undefined;
          if (entity === "students" && operation === "upsert") {
            const registry = await loadStudentIdRegistry();
            let prevCode = "";
            if (existingRow && !existingRow.deleted_at) {
              try {
                const prevParsed = JSON.parse(existingRow.payload) as Record<string, unknown>;
                prevCode = String(prevParsed.nationalId || "").trim();
              } catch {
                prevCode = "";
              }
            }

            let requestedCode = String(incomingData.nationalId || "").trim();
            // Only Admins can customise an already-assigned Student ID
            if (prevCode && !isAdminRole && requestedCode.toLowerCase() !== prevCode.toLowerCase()) {
              requestedCode = prevCode;
            }

            if (!requestedCode) {
              let candidate = "";
              do {
                registry.maxNum += 1;
                candidate = `STU-${String(registry.maxNum).padStart(5, "0")}`;
              } while (registry.codeToRecordId.has(candidate.toLowerCase()));
              requestedCode = candidate;
            } else {
              const ownerRecordId = registry.codeToRecordId.get(requestedCode.toLowerCase());
              if (ownerRecordId && ownerRecordId !== recordId) {
                results.push({
                  uuid,
                  entity,
                  recordId,
                  status: "Failed",
                  error: `Student ID "${requestedCode}" is already assigned to another student in this school.`,
                });
                continue;
              }
            }

            // Update in-batch registry so concurrent batch rows stay unique
            if (prevCode && prevCode.toLowerCase() !== requestedCode.toLowerCase()) {
              if (registry.codeToRecordId.get(prevCode.toLowerCase()) === recordId) {
                registry.codeToRecordId.delete(prevCode.toLowerCase());
              }
            }
            registry.codeToRecordId.set(requestedCode.toLowerCase(), recordId);
            const codeMatch = requestedCode.match(/^STU-(\d+)$/i);
            if (codeMatch) {
              const n = parseInt(codeMatch[1], 10);
              if (Number.isFinite(n) && n > registry.maxNum) registry.maxNum = n;
            }
            incomingData.nationalId = requestedCode;
            assignedStudentCode = requestedCode;
          }

          const nextVersion = existingRow ? currentVersion + 1 : 1;
          incomingData.version = nextVersion;
          incomingData.syncStatus = "Synced";
          incomingData.deviceTime = deviceTime;
          incomingData.serverTime = serverTime;

          const deletedAt = operation === "delete" ? serverTime : null;
          const payloadJson = JSON.stringify(incomingData);
          const batchStmts: D1PreparedStatement[] = [
            env.DB.prepare(
              `INSERT INTO cloud_sync_records (school_id, table_name, record_id, payload, updated_at, deleted_at, updated_by, version, device_time, server_time)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(school_id, table_name, record_id) DO UPDATE SET
                 payload = excluded.payload,
                 updated_at = excluded.updated_at,
                 deleted_at = excluded.deleted_at,
                 updated_by = excluded.updated_by,
                 device_time = excluded.device_time,
                 server_time = excluded.server_time,
                 version = COALESCE(cloud_sync_records.version, 1) + 1`
            ).bind(schoolId, entity, recordId, payloadJson, serverTime, deletedAt, session.user_id, nextVersion, deviceTime, serverTime),
            appendChangeLogStmt(env.DB, {
              schoolId,
              entity,
              recordId,
              operation,
              time: serverTime,
              updatedBy: session.user_id,
            }),
            env.DB.prepare(
              `INSERT INTO outbox_receipts (client_uuid, school_id, user_id, entity, record_id, status, official_receipt_number, duplicate_warning, processed_at)
               VALUES (?, ?, ?, ?, ?, 'Synced', ?, ?, ?)`
            ).bind(uuid, schoolId, session.user_id, entity, recordId, officialReceiptNumber || null, duplicateWarning || null, serverTime),
          ];

          if (entity === "fees" || entity === "paymentProofs" || entity === "students") {
            batchStmts.push(
              writeAuditStmt(env.DB, {
                schoolId,
                actorId: session.user_id,
                actorName: session.full_name,
                action: `OUTBOX_${operation.toUpperCase()}_${entity.toUpperCase()}`,
                entityType: entity,
                entityId: recordId,
                details: `Outbox ${operation} on ${entity} #${recordId}${officialReceiptNumber ? ` (Official Receipt ${officialReceiptNumber})` : ""}${duplicateWarning ? ` [Warning: ${duplicateWarning}]` : ""}.`,
                request,
                time: serverTime,
              })
            );
          }

          pendingStdWriteStmts.push(...batchStmts);
          receiptMap.set(uuid, {
            client_uuid: uuid,
            entity,
            record_id: recordId,
            status: "Synced",
            official_receipt_number: officialReceiptNumber || null,
            duplicate_warning: duplicateWarning || null,
            conflict_id: null,
          });
          existingCsrMap.set(`${entity}:${recordId}`, {
            payload: payloadJson,
            version: nextVersion,
            deleted_at: deletedAt,
            updated_by: session.user_id,
            updated_at: serverTime,
          });
          results.push({
            uuid,
            entity,
            recordId,
            status: "Synced",
            version: nextVersion,
            studentCode: assignedStudentCode,
            officialReceiptNumber,
            duplicateWarning,
          });
        }

        if (pendingStdWriteStmts.length > 0) {
          await executeBatchChunked(env.DB, pendingStdWriteStmts, 40);
        }

        return noStoreJson({ ok: true, serverTime, schoolId, results });
      }

      // -------------------------------------------------------------
      // CONFLICTS REVIEW & RESOLUTION (Bursar, Teacher, HeadTeacher, Admin)
      // -------------------------------------------------------------
      if (url.pathname === "/api/conflicts" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);
        const CONFLICT_ROLES = new Set(["PlatformOwner", "TenantAdmin", "HeadTeacher", "Teacher", "Bursar", "Admissions"]);
        if (!CONFLICT_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }
        const schoolId = resolveSchoolIdForSession(session, url.searchParams.get("schoolId"));
        if (!schoolId) return noStoreJson({ error: "No active school." }, 400);

        const { results } = await env.DB.prepare(
          `SELECT * FROM conflicts WHERE LOWER(school_id) = LOWER(?) ORDER BY created_at DESC LIMIT 100`
        )
          .bind(schoolId)
          .all<Record<string, unknown>>();

        return noStoreJson({
          conflicts: (results || []).map((r) => ({
            id: r.id,
            schoolId: r.school_id,
            entity: r.entity,
            recordId: r.record_id,
            clientUuid: r.client_uuid || undefined,
            baseVersion: Number(r.base_version),
            serverVersion: Number(r.server_version),
            incomingPayload: (() => { try { return JSON.parse(String(r.incoming_payload)); } catch { return {}; } })(),
            currentPayload: (() => { try { return JSON.parse(String(r.current_payload)); } catch { return {}; } })(),
            submittedBy: r.submitted_by,
            submittedByName: r.submitted_by_name,
            status: r.status,
            resolutionNote: r.resolution_note || undefined,
            resolvedBy: r.resolved_by || undefined,
            createdAt: r.created_at,
            resolvedAt: r.resolved_at || undefined,
          })),
        });
      }

      const resolveConflictMatch = url.pathname.match(/^\/api\/conflicts\/([^/]+)\/resolve$/);
      if (resolveConflictMatch && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Unauthorized" }, 401);
        const CONFLICT_ROLES = new Set(["PlatformOwner", "TenantAdmin", "HeadTeacher", "Teacher", "Bursar", "Admissions"]);
        if (!CONFLICT_ROLES.has(session.role)) {
          return noStoreJson({ error: "Forbidden" }, 403);
        }
        const conflictId = decodeURIComponent(resolveConflictMatch[1]);
        const body = await readJson<{
          resolution?: "ResolvedIncoming" | "ResolvedCurrent" | "Dismissed";
          note?: string;
        }>(request);

        const resolution = body?.resolution || "ResolvedCurrent";
        if (!["ResolvedIncoming", "ResolvedCurrent", "Dismissed"].includes(resolution)) {
          return noStoreJson({ error: "Invalid conflict resolution choice." }, 400);
        }

        const schoolId = resolveSchoolIdForSession(session);
        if (!schoolId) return noStoreJson({ error: "Missing active school." }, 400);

        const conflictRow = await env.DB.prepare(
          `SELECT * FROM conflicts WHERE id = ? AND LOWER(school_id) = LOWER(?) LIMIT 1`
        )
          .bind(conflictId, schoolId)
          .first<Record<string, unknown>>();
        if (!conflictRow) return noStoreJson({ error: "Conflict record not found." }, 404);

        const ts = nowIso();
        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(
            `UPDATE conflicts SET status = ?, resolution_note = ?, resolved_by = ?, resolved_at = ? WHERE id = ?`
          ).bind(resolution, body?.note?.trim() || null, session.full_name, ts, conflictId),
          writeAuditStmt(env.DB, {
            schoolId,
            actorId: session.user_id,
            actorName: session.full_name,
            action: "CONFLICT_RESOLVED",
            entityType: String(conflictRow.entity),
            entityId: String(conflictRow.record_id),
            details: `Resolved conflict ${conflictId} as ${resolution}.`,
            request,
            time: ts,
          }),
        ];

        if (resolution === "ResolvedIncoming") {
          const entity = String(conflictRow.entity);
          const recId = String(conflictRow.record_id);
          if (entity === "assignmentSubmissions") {
            let inc: Record<string, unknown> = {};
            try { inc = JSON.parse(String(conflictRow.incoming_payload)); } catch { inc = {}; }
            stmts.push(
              env.DB.prepare(
                `UPDATE assignment_submissions
                 SET score = COALESCE(?, score), max_score = COALESCE(?, max_score),
                     grade = COALESCE(?, grade), feedback = COALESCE(?, feedback),
                     version = COALESCE(version, 1) + 1, updated_at = ?
                 WHERE id = ? AND LOWER(school_id) = LOWER(?)`
              ).bind(
                inc.score ?? null,
                inc.maxScore ?? null,
                inc.grade ?? null,
                inc.feedback ?? null,
                ts,
                recId,
                schoolId
              ),
              appendChangeLogStmt(env.DB, {
                schoolId,
                entity: "assignmentSubmissions",
                recordId: recId,
                operation: "upsert",
                time: ts,
                updatedBy: session.user_id,
              })
            );
          } else {
            stmts.push(
              env.DB.prepare(
                `UPDATE cloud_sync_records
                 SET payload = ?, updated_at = ?, updated_by = ?, server_time = ?, version = COALESCE(version, 1) + 1
                 WHERE LOWER(school_id) = LOWER(?) AND table_name = ? AND record_id = ?`
              ).bind(String(conflictRow.incoming_payload), ts, session.user_id, ts, schoolId, entity, recId),
              appendChangeLogStmt(env.DB, {
                schoolId,
                entity,
                recordId: recId,
                operation: "upsert",
                time: ts,
                updatedBy: session.user_id,
              })
            );
          }
        }

        await env.DB.batch(stmts);
        return noStoreJson({ ok: true, id: conflictId, status: resolution, resolvedAt: ts });
      }

      // -------------------------------------------------------------
      // ONLINE-ONLY AI ASSISTANT (RLS-SCOPED READ-ONLY CONTEXT)
      // -------------------------------------------------------------
      if (url.pathname === "/api/ai/ask" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);

        const body = await readJson<{
          prompt?: string;
          schoolId?: string;
        }>(request);

        const prompt = (body?.prompt || "").trim();
        if (!prompt) {
          return noStoreJson({ error: "Please enter a question for the School Assistant." }, 400);
        }

        const schoolId = resolveSchoolIdForSession(session, body?.schoolId);
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const [schoolRow, csrRows, classRowsForAi, asgRows, subRows, rlsCtx] = await Promise.all([
          env.DB.prepare(`SELECT id, name, motto, currency_code FROM schools WHERE LOWER(id) = LOWER(?) LIMIT 1`)
            .bind(schoolId)
            .first<{ id: string; name: string; motto: string | null; currency_code: string | null }>(),
          env.DB.prepare(
            `SELECT table_name, record_id, payload FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?) AND table_name != 'classes' AND deleted_at IS NULL LIMIT 1000`
          )
            .bind(schoolId)
            .all<{ table_name: string; record_id: string; payload: string }>(),
          env.DB.prepare(
            `SELECT id, class_num_id, name, fee_amount, subject_teachers_json FROM classes
             WHERE LOWER(school_id) = LOWER(?) AND deleted_at IS NULL AND status != 'Archived' LIMIT 500`
          )
            .bind(schoolId)
            .all<{
              id: string;
              class_num_id: number | null;
              name: string;
              fee_amount: number | null;
              subject_teachers_json: string | null;
            }>(),
          env.DB.prepare(
            `SELECT class_id, subject, title, due_date, max_score FROM assignments
             WHERE LOWER(school_id) = LOWER(?) AND deleted_at IS NULL LIMIT 200`
          )
            .bind(schoolId)
            .all<{ class_id: number; subject: string; title: string; due_date: string; max_score: number }>(),
          env.DB.prepare(
            `SELECT assignment_sync_id, class_id, student_id, student_user_id, student_name, score, max_score, grade
             FROM assignment_submissions WHERE LOWER(school_id) = LOWER(?) AND deleted_at IS NULL LIMIT 300`
          )
            .bind(schoolId)
            .all<{
              assignment_sync_id: string;
              class_id: number;
              student_id: number;
              student_user_id: string | null;
              student_name: string;
              score: number | null;
              max_score: number | null;
              grade: string | null;
            }>(),
          buildCloudSyncRlsContext(schoolId, session),
        ]);

        // Filter strictly by RLS — the AI can NEVER read records outside what this signed-in user may see
        const scopedClasses: Array<Record<string, unknown>> = (classRowsForAi.results || []).map((c) => ({
          id: c.class_num_id ?? c.id,
          name: c.name,
          termFee: c.fee_amount,
          subjects: safeParseJsonArray(c.subject_teachers_json).map((st) => st.subject).filter(Boolean),
        }));
        const scopedStudents: Array<Record<string, unknown>> = [];
        const scopedFees: Array<Record<string, unknown>> = [];
        const scopedNotices: Array<Record<string, unknown>> = [];
        const scopedAttendance: Array<Record<string, unknown>> = [];
        const enrolledClassIds = new Set<number>();

        for (const r of csrRows.results || []) {
          let p: Record<string, unknown> | null = null;
          try {
            p = JSON.parse(r.payload) as Record<string, unknown>;
          } catch {
            p = null;
          }
          if (!p) continue;
          if (!rlsCtx.isVisible({ table: r.table_name, recordId: r.record_id, data: p, deletedAt: null })) {
            continue;
          }

          if (r.table_name === "students") {
            const sd = (p.schoolData as Record<string, unknown>) || {};
            if (sd.classId) enrolledClassIds.add(Number(sd.classId));
            scopedStudents.push({
              id: p.id,
              fullName: p.fullName,
              classId: sd.classId,
              status: p.status,
              feesData: p.feesData,
              academicData: p.academicData,
            });
          } else if (r.table_name === "fees") {
            scopedFees.push({
              id: p.id,
              studentId: p.studentId,
              studentName: p.studentName,
              amount: p.amount,
              date: p.date,
              receiptNumber: p.receiptNumber,
              approvalStatus: p.approvalStatus,
              verificationStatus: p.verificationStatus,
            });
          } else if (r.table_name === "notices") {
            scopedNotices.push({ title: p.title, category: p.category, date: p.date, content: p.content });
          } else if (r.table_name === "attendance") {
            scopedAttendance.push({
              studentId: p.studentId,
              studentName: p.studentName,
              date: p.date,
              status: p.status,
            });
          }
        }

        const scopedAssignments = (asgRows.results || []).filter((a) => {
          if (session.role === "Bursar" || session.role === "Admissions") return false;
          if (session.role === "Teacher" && rlsCtx.teacherClassIds) return rlsCtx.teacherClassIds.has(Number(a.class_id));
          if (session.role === "Student" || session.role === "Parent") return enrolledClassIds.has(Number(a.class_id));
          return true;
        });

        const scopedSubmissions = (subRows.results || []).filter((s) => {
          if (session.role === "Bursar" || session.role === "Admissions") return false;
          if (session.role === "Teacher" && rlsCtx.teacherClassIds) return rlsCtx.teacherClassIds.has(Number(s.class_id));
          if (session.role === "Student" && rlsCtx.studentIdentity) {
            return s.student_user_id === session.user_id || rlsCtx.studentIdentity.studentIds.has(Number(s.student_id));
          }
          if (session.role === "Parent" && rlsCtx.parentIdentity) {
            return rlsCtx.parentIdentity.studentIds.has(Number(s.student_id));
          }
          return true;
        });

        const scopedContext = {
          school: schoolRow ? { id: schoolRow.id, name: schoolRow.name, currency: schoolRow.currency_code || "USD" } : { id: schoolId },
          viewer: { name: session.full_name, role: session.role },
          classes: scopedClasses.slice(0, 40),
          students: scopedStudents.slice(0, 60),
          fees: scopedFees.slice(0, 80),
          notices: scopedNotices.slice(0, 30),
          attendanceSummaryCount: scopedAttendance.length,
          assignments: scopedAssignments.slice(0, 40),
          submissions: scopedSubmissions.slice(0, 60),
        };

        const apiKey = env.GEMINI_API_KEY;
        if (!apiKey) {
          return noStoreJson({
            answer: "The School AI Assistant needs a Gemini API key configured in Settings > Secrets on the Cloudflare Worker.",
            readOnly: true,
            scopedSummaryCount: scopedStudents.length + scopedFees.length + scopedAssignments.length,
          });
        }

        const ai = new GoogleGenAI({
          apiKey,
          httpOptions: {
            headers: {
              "User-Agent": "aistudio-build",
            },
          },
        });

        const systemInstruction =
          `You are the read-only School Assistant for "${scopedContext.school.name || schoolId}". ` +
          `Signed-in user: ${session.full_name} (${session.role}). ` +
          `STRICT RULES: 1) Answer ONLY using the RLS-filtered JSON context below. Never invent, approve, reject, modify, or delete any record. ` +
          `2) If the user asks about a student, school, or fee record not present in the JSON context below, clearly reply that you do not have access to that record under their ${session.role} permissions.`;

        const interaction = await ai.interactions.create({
          model: "gemini-helium",
          system_instruction: systemInstruction,
          input: `AUTHORIZED SCHOOL CONTEXT (JSON):\n${JSON.stringify(scopedContext)}\n\nUSER QUESTION:\n${prompt}`,
          store: false,
        });

        return noStoreJson({
          answer: interaction.output_text || "I could not generate a response right now.",
          readOnly: true,
          schoolId,
        });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (err) {
      console.error("Worker API error:", request.method, url.pathname, err);
      const classified = classifyServerError(err, { method: request.method, path: url.pathname });
      return Response.json(
        {
          error: classified.error,
          code: classified.code,
          ...(classified.detailCode ? { detailCode: classified.detailCode } : {}),
        },
        { status: classified.status }
      );
    }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    if (request.method === "OPTIONS") {
      return applyCorsHeaders(request, new Response(null, { status: 204 }));
    }

    const response = await handleApiRequest(request, env, url);
    return applyCorsHeaders(request, response);
  },
} satisfies ExportedHandler<Env>;
