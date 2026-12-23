interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
}

interface SessionRow {
  session_id: string;
  user_id: string;
  username: string;
  full_name: string;
  is_platform_owner: number;
  linked_student_ids_json?: string | null;
  active_school_id: string | null;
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
  "assignments",
  "assignment_submissions",
  "cloud_sync_records",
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
    { name: "score", ddl: "REAL" },
    { name: "max_score", ddl: "REAL" },
    { name: "grade", ddl: "TEXT" },
    { name: "feedback", ddl: "TEXT" },
    { name: "graded_by", ddl: "TEXT" },
    { name: "graded_at", ddl: "TEXT" },
    { name: "updated_at", ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: "deleted_at", ddl: "TEXT" },
  ],
};

async function getMissingColumns(db: D1Database): Promise<string[]> {
  const missing: string[] = [];
  for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
    const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    const existing = new Set((info.results || []).map((c) => c.name.toLowerCase()));
    if (existing.size === 0) continue;
    for (const col of cols) {
      if (!existing.has(col.name.toLowerCase())) {
        missing.push(`${table}.${col.name}`);
      }
    }
  }
  return missing;
}

async function upgradeLegacyAssignmentsTablesIfNeeded(db: D1Database): Promise<void> {
  const asgInfo = await db.prepare(`PRAGMA table_info(assignments)`).all<{ name: string; notnull: number }>();
  const asgCols = new Set((asgInfo.results || []).map((c) => c.name.toLowerCase()));
  const missingAsgReq = REQUIRED_COLUMNS.assignments.some((c) => !asgCols.has(c.name.toLowerCase()));
  const needsAsgUpgrade =
    asgCols.size > 0 &&
    (missingAsgReq ||
      asgCols.has("subject_id") ||
      asgCols.has("created_by"));

  if (needsAsgUpgrade) {
    try {
      await db.prepare(`PRAGMA foreign_keys = OFF`).run();
      await db.prepare(`DROP TABLE IF EXISTS assignments_v2`).run();
      await db
        .prepare(
          `CREATE TABLE assignments_v2 (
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
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            deleted_at TEXT
          )`
        )
        .run();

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

      await db
        .prepare(
          `INSERT OR IGNORE INTO assignments_v2 (
             id, school_id, class_id, subject, title, instructions, due_date,
             max_score, teacher_id, teacher_name, attachments_json, created_at, updated_at, deleted_at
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
             COALESCE(created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             deleted_at
           FROM assignments`
        )
        .run();

      await db.prepare(`DROP TABLE assignments`).run();
      await db.prepare(`ALTER TABLE assignments_v2 RENAME TO assignments`).run();
    } catch (err) {
      console.error("assignments auto-upgrade failed:", err);
    } finally {
      await db.prepare(`PRAGMA foreign_keys = ON`).run();
    }
  }

  const subInfo = await db.prepare(`PRAGMA table_info(assignment_submissions)`).all<{ name: string; notnull: number }>();
  const subCols = new Set((subInfo.results || []).map((c) => c.name.toLowerCase()));
  const missingSubReq = REQUIRED_COLUMNS.assignment_submissions.some((c) => !subCols.has(c.name.toLowerCase()));
  const needsSubUpgrade =
    subCols.size > 0 &&
    (missingSubReq ||
      subCols.has("assignment_id") ||
      subCols.has("submission_text"));

  if (needsSubUpgrade) {
    try {
      await db.prepare(`PRAGMA foreign_keys = OFF`).run();
      await db.prepare(`DROP TABLE IF EXISTS assignment_submissions_v2`).run();
      await db
        .prepare(
          `CREATE TABLE assignment_submissions_v2 (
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
            score REAL,
            max_score REAL,
            grade TEXT,
            feedback TEXT,
            graded_by TEXT,
            graded_at TEXT,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            deleted_at TEXT,
            UNIQUE(school_id, assignment_sync_id, student_id)
          )`
        )
        .run();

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

      await db
        .prepare(
          `INSERT OR IGNORE INTO assignment_submissions_v2 (
             id, school_id, assignment_sync_id, class_id, student_id, student_user_id,
             student_name, answer_text, attachments_json, submitted_at, score, max_score,
             grade, feedback, graded_by, graded_at, updated_at, deleted_at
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
             COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             deleted_at
           FROM assignment_submissions`
        )
        .run();

      await db.prepare(`DROP TABLE assignment_submissions`).run();
      await db.prepare(`ALTER TABLE assignment_submissions_v2 RENAME TO assignment_submissions`).run();
    } catch (err) {
      console.error("assignment_submissions auto-upgrade failed:", err);
    } finally {
      await db.prepare(`PRAGMA foreign_keys = ON`).run();
    }
  }
}

let schemaReady = false;

async function ensureCoreSchema(db: D1Database): Promise<void> {
  if (schemaReady) return;

  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS schools (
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
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS school_settings (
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
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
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
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS user_school_memberships (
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
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS user_sessions (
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
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS recovery_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS audit_logs (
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
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS assignments (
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
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      deleted_at TEXT
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS assignment_submissions (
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
      score REAL,
      max_score REAL,
      grade TEXT,
      feedback TEXT,
      graded_by TEXT,
      graded_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      deleted_at TEXT,
      UNIQUE(school_id, assignment_sync_id, student_id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS cloud_sync_records (
      school_id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      updated_by TEXT,
      PRIMARY KEY (school_id, table_name, record_id)
    )`),
  ]);

  // Upgrade legacy assignments / assignment_submissions from 0001_initial_schema.sql cleanly
  await upgradeLegacyAssignmentsTablesIfNeeded(db);

  // Upgrade any pre-existing older tables by adding missing columns non-destructively
  const alterStatements: D1PreparedStatement[] = [];
  for (const [table, cols] of Object.entries(REQUIRED_COLUMNS)) {
    const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    const existing = new Set((info.results || []).map((c) => c.name.toLowerCase()));
    if (existing.size === 0) continue;
    for (const col of cols) {
      if (!existing.has(col.name.toLowerCase())) {
        alterStatements.push(db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.ddl}`));
      }
    }
  }

  for (const stmt of alterStatements) {
    try {
      await stmt.run();
    } catch (alterErr) {
      console.error("Schema column upgrade skipped:", alterErr);
    }
  }

  // Ensure unique index for username & token_hash even on upgraded legacy tables
  try {
    await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_auto ON users(username) WHERE username IS NOT NULL`).run();
  } catch (idxErr) {
    console.error("Username index check skipped:", idxErr);
  }
  try {
    await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token_hash_auto ON user_sessions(token_hash) WHERE token_hash IS NOT NULL`).run();
  } catch (idxErr) {
    console.error("Session token index check skipped:", idxErr);
  }
  try {
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_assignments_school_class_updated ON assignments(school_id, class_id, updated_at)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_assignments_school_updated ON assignments(school_id, updated_at)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_submissions_school_class_updated ON assignment_submissions(school_id, class_id, updated_at)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_submissions_assignment_student ON assignment_submissions(assignment_sync_id, student_id)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_submissions_student_updated ON assignment_submissions(school_id, student_id, updated_at)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_cloud_sync_delta ON cloud_sync_records(school_id, updated_at)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_cloud_sync_table ON cloud_sync_records(school_id, table_name, updated_at)`).run();
  } catch (idxErr) {
    console.error("Assignment index check skipped:", idxErr);
  }

  const remainingMissing = await getMissingColumns(db);
  schemaReady = remainingMissing.length === 0;
}

function classifyServerError(err: unknown): { status: number; error: string; code: string } {
  const msg = err instanceof Error ? err.message : String(err || "");

  if (/no such table:\s*([a-zA-Z0-9_]+)/i.test(msg)) {
    schemaReady = false;
    const match = msg.match(/no such table:\s*([a-zA-Z0-9_]+)/i);
    return {
      status: 503,
      code: "DB_TABLE_MISSING",
      error: `Database table "${match?.[1] || "required"}" is missing in Cloudflare D1. Please refresh or run migrations/0006_upgrade_assignments_and_sync.sql in your D1 console.`,
    };
  }

  if (/no such column:\s*([a-zA-Z0-9_.]+)/i.test(msg)) {
    schemaReady = false;
    const match = msg.match(/no such column:\s*([a-zA-Z0-9_.]+)/i);
    return {
      status: 503,
      code: "DB_COLUMN_MISSING",
      error: `Database schema is out of date (missing column "${match?.[1] || ""}"). Please update your D1 database using migrations/0006_upgrade_assignments_and_sync.sql.`,
    };
  }

  if (/NOT NULL constraint failed:\s*([a-zA-Z0-9_.]+)/i.test(msg)) {
    schemaReady = false;
    const match = msg.match(/NOT NULL constraint failed:\s*([a-zA-Z0-9_.]+)/i);
    return {
      status: 503,
      code: "DB_COLUMN_MISSING",
      error: `An older D1 column ("${match?.[1] || "required"}") blocked the save because it is NOT NULL with no default. Please run migrations/0006_upgrade_assignments_and_sync.sql in your D1 console.`,
    };
  }

  if (/UNIQUE constraint failed/i.test(msg)) {
    return {
      status: 409,
      code: "CONFLICT",
      error: "A school or account with those details already exists.",
    };
  }

  if (/CHECK constraint failed/i.test(msg)) {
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

  if (/pbkdf2|NotSupportedError/i.test(msg)) {
    return {
      status: 500,
      code: "CRYPTO_ERROR",
      error: "Password verification configuration error on the server.",
    };
  }

  if (/D1_ERROR|SQLITE/i.test(msg)) {
    return {
      status: 503,
      code: "DB_ERROR",
      error: "Database temporarily unavailable. Please verify your D1 schema and try again.",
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
            u.linked_student_ids_json,
            s.active_school_id, s.expires_at, s.revoked_at,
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
        `SELECT record_id, payload FROM cloud_sync_records
         WHERE LOWER(school_id) = LOWER(?) AND table_name = 'classes' AND deleted_at IS NULL`
      )
      .bind(schoolId)
      .all<{ record_id: string; payload: string }>(),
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

  // Pass 1: explicit link on Student record by userId, username, exact normalized fullName, or nationalId
  if (recordIds.size === 0) {
    for (const s of parsedStudents) {
      const uid = String(s.data.userId || "").trim();
      if (uid && uid !== myUserId) continue;
      const uname = normalizeNameForMatch(s.data.username);
      const fullName = normalizeNameForMatch(s.data.fullName);
      const natId = normalizeNameForMatch(s.data.nationalId);
      if (
        (uid && uid === myUserId) ||
        (!!myUsername && uname === myUsername) ||
        (!!myFullName && fullName === myFullName) ||
        (!!myUsername && natId === myUsername)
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
        try {
          const data = JSON.parse(row.payload) as Record<string, unknown>;
          if (isUpperSixLabel(data?.name)) {
            upperSixClassIds.add(String(data.id ?? row.record_id));
          }
        } catch {
          // ignore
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

  return { studentIds, studentNames, recordIds };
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
      const guardianMatched = guardians.some(
        (g) =>
          g.userId === myUserId ||
          (!!myFullName && normalizeNameForMatch(g.name) === myFullName)
      );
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

async function computeSchoolSyncVersion(db: D1Database, schoolId: string): Promise<string> {
  const row = await db
    .prepare(
      `SELECT MAX(u) AS version FROM (
         SELECT MAX(updated_at) AS u FROM cloud_sync_records WHERE LOWER(school_id) = LOWER(?)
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
    .bind(schoolId, schoolId, schoolId, schoolId, schoolId, schoolId)
    .first<{ version: string | null }>();
  return row?.version || "0";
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

      // Ensure core multi-school auth tables exist if D1 was not yet initialized
      await ensureCoreSchema(env.DB);

      // -------------------------------------------------------------
      // HEALTH CHECK
      // -------------------------------------------------------------
      if (url.pathname === "/api/health" && request.method === "GET") {
        const row = await env.DB.prepare("SELECT 1 AS ok").first();
        const { results } = await env.DB.prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table'`
        ).all<{ name: string }>();
        const existing = new Set((results || []).map((t) => t.name));
        const missingTables = CORE_AUTH_TABLES.filter((t) => !existing.has(t));
        const missingColumns = await getMissingColumns(env.DB);
        const ready = missingTables.length === 0 && missingColumns.length === 0;
        return noStoreJson({
          status: ready ? "ok" : "degraded",
          db: row,
          schemaReady: ready,
          missingTables,
          missingColumns,
        });
      }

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
              linkedStudentIds: parseLinkedStudentIds(userRow.linked_student_ids_json),
            },
            school: schoolRow ? sanitizeSchoolRow(schoolRow) : null,
          },
          200,
          { "Set-Cookie": sessionCookie }
        );
      }

      // -------------------------------------------------------------
      // LOGOUT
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
        return noStoreJson({
          user: {
            id: session.user_id,
            schoolId: session.active_school_id || "",
            username: session.username,
            fullName: session.full_name,
            role: session.role,
            isPlatformOwner: session.is_platform_owner === 1,
            linkedStudentIds: parseLinkedStudentIds(session.linked_student_ids_json),
          },
        });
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

        const [schoolsRes, usersRes, syncRowsRes] = await Promise.all([
          env.DB.prepare(`SELECT id, status FROM schools WHERE deleted_at IS NULL`).all<{ id: string; status: string }>(),
          env.DB.prepare(
            `SELECT u.id, m.school_id
             FROM users u
             LEFT JOIN user_school_memberships m ON m.user_id = u.id AND m.is_active = 1 AND m.deleted_at IS NULL
             WHERE u.deleted_at IS NULL`
          ).all<{ id: string; school_id: string | null }>(),
          env.DB.prepare(
            `SELECT school_id, table_name, payload
             FROM cloud_sync_records
             WHERE deleted_at IS NULL AND table_name IN ('students', 'classes', 'staff', 'fees')`
          ).all<{ school_id: string; table_name: string; payload: string }>(),
        ]);

        const bySchool: Record<
          string,
          { students: number; classes: number; staff: number; users: number; feesCollected: number }
        > = {};
        const ensureSchoolBucket = (sid: string) => {
          const key = sid.toLowerCase();
          if (!bySchool[key]) {
            bySchool[key] = { students: 0, classes: 0, staff: 0, users: 0, feesCollected: 0 };
          }
          return bySchool[key];
        };

        for (const s of schoolsRes.results || []) {
          ensureSchoolBucket(s.id);
        }

        let totalUsers = 0;
        const seenUserIds = new Set<string>();
        for (const u of usersRes.results || []) {
          if (!seenUserIds.has(u.id)) {
            seenUserIds.add(u.id);
            totalUsers += 1;
          }
          if (u.school_id) {
            ensureSchoolBucket(u.school_id).users += 1;
          }
        }

        let totalStudents = 0;
        let totalClasses = 0;
        let totalStaff = 0;
        let totalFeesCollected = 0;

        for (const r of syncRowsRes.results || []) {
          const bucket = ensureSchoolBucket(r.school_id);
          if (r.table_name === "students") {
            bucket.students += 1;
            totalStudents += 1;
          } else if (r.table_name === "classes") {
            bucket.classes += 1;
            totalClasses += 1;
          } else if (r.table_name === "staff") {
            bucket.staff += 1;
            totalStaff += 1;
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
          }
        }

        return noStoreJson({
          serverTime: nowIso(),
          totals: {
            schools: (schoolsRes.results || []).length,
            pendingSchools: (schoolsRes.results || []).filter((s) => s.status === "Pending").length,
            students: totalStudents,
            classes: totalClasses,
            staff: totalStaff,
            users: totalUsers,
            feesCollected: totalFeesCollected,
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
        await env.DB.prepare(
          `UPDATE schools
           SET status = ?, approved_at = CASE WHEN ? = 'Approved' THEN ? ELSE approved_at END,
               approved_by = CASE WHEN ? = 'Approved' THEN ? ELSE approved_by END,
               updated_at = ?, version = version + 1
           WHERE id = ? AND deleted_at IS NULL`
        )
          .bind(body.status, body.status, ts, body.status, session.user_id, ts, schoolId)
          .run();

        await writeAudit(env, {
          schoolId,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "SCHOOL_STATUS_UPDATED",
          entityType: "school",
          entityId: schoolId,
          details: `Updated school "${schoolId}" status to ${body.status}.`,
          request,
        });

        return Response.json({ ok: true, id: schoolId, status: body.status });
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
                        u.must_change_password, u.is_platform_owner, u.linked_student_ids_json, u.status,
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
                        u.must_change_password, u.is_platform_owner, u.linked_student_ids_json, u.status,
                        m.school_id, m.role
                 FROM users u
                 INNER JOIN user_school_memberships m
                   ON m.user_id = u.id AND LOWER(m.school_id) = LOWER(?) AND m.is_active = 1 AND m.deleted_at IS NULL
                 WHERE u.deleted_at IS NULL
                 ORDER BY u.created_at DESC
                 LIMIT 300`
              ).bind(session.active_school_id);

        const { results } = await query.all<Record<string, unknown>>();
        return Response.json({
          users: results.map((r) => ({
            id: r.id,
            schoolId: r.school_id || session.active_school_id,
            username: r.username,
            fullName: r.full_name,
            email: r.email || undefined,
            phone: r.phone || undefined,
            role: r.is_platform_owner === 1 ? "PlatformOwner" : r.role,
            mustChangePin: r.must_change_password === 1,
            linkedStudentIds: parseLinkedStudentIds(r.linked_student_ids_json),
          })),
        });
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
              linkedStudentIds,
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

        return Response.json({ ok: true, id: targetUserId, linkedStudentIds: linkedStudentIds || [] });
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
        await env.DB.prepare(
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
        )
          .bind(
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
          )
          .run();

        await writeAudit(env, {
          schoolId,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "SCHOOL_PROFILE_UPDATED",
          entityType: "school",
          entityId: schoolId,
          details: `Updated school profile settings for "${schoolId}".`,
          request,
        });

        return Response.json({ ok: true, id: schoolId });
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
      // STUDENTS (Authenticated, tenant-isolated)
      // -------------------------------------------------------------
      if (url.pathname === "/api/students" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session || !session.active_school_id) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        if (!STUDENT_LIST_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const { results } = await env.DB.prepare(
          `SELECT id, school_id, class_id, admission_number, full_name, dob, gender,
                  national_id, physical_address, profile_photo_file_id, status,
                  created_at, updated_at, version
           FROM students
           WHERE school_id = ? AND deleted_at IS NULL
           ORDER BY full_name ASC
           LIMIT 100`
        )
          .bind(session.active_school_id)
          .all();

        return Response.json({ students: results });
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

        if (classIdParam && /^\d+$/.test(classIdParam)) {
          conditions.push("class_id = ?");
          bindings.push(Number(classIdParam));
        }
        if (since) {
          conditions.push("updated_at > ?");
          bindings.push(subtractMsIso(since, 250));
        } else {
          conditions.push("deleted_at IS NULL");
        }

        const { results } = await env.DB.prepare(
          `SELECT id, school_id, class_id, subject, title, instructions, due_date,
                  max_score, teacher_id, teacher_name, attachments_json,
                  created_at, updated_at, deleted_at
           FROM assignments
           WHERE ${conditions.join(" AND ")}
           ORDER BY updated_at ASC
           LIMIT 200`
        )
          .bind(...bindings)
          .all<Record<string, unknown>>();

        return noStoreJson({
          serverTime,
          assignments: results.map((r) => ({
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
          return Response.json({ error: "Class, subject, and assignment title are required." }, { status: 400 });
        }

        const syncId = body.syncId?.trim() || `asg-${crypto.randomUUID()}`;
        const ts = nowIso();
        const createdAt = body.createdAt || ts;
        const maxScore = Math.max(1, Number(body.maxScore) || 100);
        const attachmentsJson = JSON.stringify(Array.isArray(body.attachments) ? body.attachments : []);

        if (attachmentsJson.length > 16_000_000) {
          return Response.json({ error: "Attachments exceed the maximum allowed size." }, { status: 413 });
        }

        await env.DB.prepare(
          `INSERT INTO assignments (
             id, school_id, class_id, subject, title, instructions, due_date,
             max_score, teacher_id, teacher_name, attachments_json, created_at, updated_at, deleted_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT(id) DO UPDATE SET
             class_id = excluded.class_id,
             subject = excluded.subject,
             title = excluded.title,
             instructions = excluded.instructions,
             due_date = excluded.due_date,
             max_score = excluded.max_score,
             attachments_json = excluded.attachments_json,
             updated_at = excluded.updated_at,
             deleted_at = NULL
           WHERE assignments.school_id = excluded.school_id`
        )
          .bind(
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
          )
          .run();

        await writeAudit(env, {
          schoolId,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "ASSIGNMENT_PUBLISHED",
          entityType: "assignment",
          entityId: syncId,
          details: `Published "${body.title.trim()}" (${body.subject.trim()}) to class #${body.classId}.`,
          request,
        });

        return Response.json({ ok: true, syncId, updatedAt: ts }, { status: 201 });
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
        const ts = nowIso();
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE assignments SET deleted_at = ?, updated_at = ? WHERE id = ? AND LOWER(school_id) = LOWER(?)`
          ).bind(ts, ts, syncId, schoolId),
          env.DB.prepare(
            `UPDATE assignment_submissions SET deleted_at = ?, updated_at = ? WHERE assignment_sync_id = ? AND LOWER(school_id) = LOWER(?)`
          ).bind(ts, ts, syncId, schoolId),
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

        if (session.role === "Student") {
          // Strict privacy: a student can ONLY ever read their own private submissions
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
          // Strict RLS: Parents may ONLY read submissions belonging to their verified linked children
          const parentIdentity = await resolveParentStudentIdsFromCloud(env.DB, schoolId, session);
          if (parentIdentity.studentIds.size === 0) {
            return noStoreJson({ serverTime, submissions: [] });
          }
          if (studentIdParam && /^\d+$/.test(studentIdParam)) {
            const requestedId = Number(studentIdParam);
            if (!parentIdentity.studentIds.has(requestedId)) {
              return noStoreJson({ serverTime, submissions: [] });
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
        } else if (studentIdParam && /^\d+$/.test(studentIdParam)) {
          conditions.push("student_id = ?");
          bindings.push(Number(studentIdParam));
        }

        if (classIdParam && /^\d+$/.test(classIdParam)) {
          conditions.push("class_id = ?");
          bindings.push(Number(classIdParam));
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
                  score, max_score, grade, feedback, graded_by, graded_at, updated_at, deleted_at
           FROM assignment_submissions
           WHERE ${conditions.join(" AND ")}
           ORDER BY updated_at ASC
           LIMIT 300`
        )
          .bind(...bindings)
          .all<Record<string, unknown>>();

        return noStoreJson({
          serverTime,
          submissions: results.map((r) => ({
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
        }>(request);

        const schoolId = resolveSchoolIdForSession(session, body?.schoolId || url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        if (!body?.assignmentSyncId || !body.studentId || !body.classId) {
          return Response.json({ error: "Assignment, student, and class details are required." }, { status: 400 });
        }

        const ts = nowIso();
        const submittedAt = body.submittedAt || ts;
        const syncId = body.syncId?.trim() || `sub-${crypto.randomUUID()}`;
        const attachmentsJson = JSON.stringify(Array.isArray(body.attachments) ? body.attachments : []);

        if (attachmentsJson.length > 16_000_000) {
          return Response.json({ error: "Attachments exceed the maximum allowed size." }, { status: 413 });
        }

        // Prevent a student from overwriting another student's submission
        const existing = await env.DB.prepare(
          `SELECT id, student_user_id FROM assignment_submissions
           WHERE school_id = ? AND assignment_sync_id = ? AND student_id = ? LIMIT 1`
        )
          .bind(schoolId, body.assignmentSyncId, Number(body.studentId))
          .first<{ id: string; student_user_id: string | null }>();

        if (
          existing &&
          session.role === "Student" &&
          existing.student_user_id &&
          existing.student_user_id !== session.user_id
        ) {
          return Response.json({ error: "You can only update your own submission." }, { status: 403 });
        }

        const finalSyncId = existing?.id || syncId;
        const studentUserId = session.role === "Student" ? session.user_id : existing?.student_user_id || null;

        await env.DB.prepare(
          `INSERT INTO assignment_submissions (
             id, school_id, assignment_sync_id, class_id, student_id, student_user_id,
             student_name, answer_text, attachments_json, submitted_at, max_score, updated_at, deleted_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT(school_id, assignment_sync_id, student_id) DO UPDATE SET
             student_user_id = COALESCE(excluded.student_user_id, assignment_submissions.student_user_id),
             student_name = excluded.student_name,
             answer_text = excluded.answer_text,
             attachments_json = excluded.attachments_json,
             submitted_at = excluded.submitted_at,
             max_score = COALESCE(excluded.max_score, assignment_submissions.max_score),
             updated_at = excluded.updated_at,
             deleted_at = NULL`
        )
          .bind(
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
            body.maxScore ? Number(body.maxScore) : 100,
            ts
          )
          .run();

        await writeAudit(env, {
          schoolId,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "ASSIGNMENT_SUBMITTED",
          entityType: "assignment_submission",
          entityId: finalSyncId,
          details: `Private submission recorded for assignment ${body.assignmentSyncId} by ${body.studentName?.trim() || session.full_name}.`,
          request,
        });

        return Response.json({ ok: true, syncId: finalSyncId, submittedAt, updatedAt: ts }, { status: 201 });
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
        }>(request);

        const schoolId = resolveSchoolIdForSession(session, body?.schoolId || url.searchParams.get("schoolId"));
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }

        const maxScore = Math.max(1, Number(body?.maxScore) || 100);
        const numericScore = Math.max(0, Math.min(maxScore, Number(body?.score) || 0));
        const percent = Math.round((numericScore / maxScore) * 100);
        const grade = calcServerGrade(percent);
        const ts = nowIso();
        const gradedAt = body?.gradedAt || ts;

        await env.DB.prepare(
          `UPDATE assignment_submissions
           SET score = ?, max_score = ?, grade = ?, feedback = ?, graded_by = ?, graded_at = ?, updated_at = ?
           WHERE id = ? AND LOWER(school_id) = LOWER(?) AND deleted_at IS NULL`
        )
          .bind(
            numericScore,
            maxScore,
            grade,
            (body?.feedback || "").trim(),
            body?.gradedBy?.trim() || session.full_name,
            gradedAt,
            ts,
            syncId,
            schoolId
          )
          .run();

        await writeAudit(env, {
          schoolId,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "ASSIGNMENT_GRADED",
          entityType: "assignment_submission",
          entityId: syncId,
          details: `Graded submission ${syncId}: ${numericScore}/${maxScore} (${percent}%, Grade ${grade}).`,
          request,
        });

        return Response.json({
          ok: true,
          syncId,
          score: numericScore,
          maxScore,
          percent,
          grade,
          gradedAt,
          updatedAt: ts,
        });
      }

      // GET /api/sync/version — ultra-lightweight version stamp for instant multi-device change detection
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

      // GET /api/sync/stream — real-time Server-Sent Events (SSE) push stream scoped by schoolId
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

            safeEnqueue("retry: 1200\n\n");

            try {
              let lastVersion = await computeSchoolSyncVersion(env.DB, schoolId);
              if (!safeEnqueue(`event: ready\ndata: ${JSON.stringify({ version: lastVersion, schoolId })}\n\n`)) {
                return;
              }

              // Keep SSE open for ~24s (32 x 750ms) then cleanly close so EventSource reconnects automatically
              for (let i = 0; i < 32 && !closed && !signal.aborted; i++) {
                await new Promise((resolve) => setTimeout(resolve, 750));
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
                } else if (i % 8 === 7) {
                  if (!safeEnqueue(": keepalive\n\n")) break;
                }
              }
            } catch {
              // terminate stream cleanly; client EventSource reconnects automatically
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

      // GET /api/sync/pull?since=<ISO>&schoolId=<optional for PlatformOwner>
      if (url.pathname === "/api/sync/pull" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return noStoreJson({ error: "Authentication required." }, 401);

        const isOwner = session.is_platform_owner === 1 || session.role === "PlatformOwner";
        const requestedSchool = url.searchParams.get("schoolId")?.trim();
        const schoolId =
          isOwner && requestedSchool
            ? requestedSchool
            : session.active_school_id;
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }
        const since = url.searchParams.get("since")?.trim() || "";
        const sinceWithOverlap = since ? subtractMsIso(since, 250) : "";
        const serverTime = nowIso();

        const ALLOWED_PULL_TABLES = new Set([
          "classes",
          "students",
          "staff",
          "fees",
          "paymentProofs",
          "notices",
          "attendance",
          "calendarEvents",
          "settings",
        ]);

        const sql = sinceWithOverlap
          ? `SELECT table_name, record_id, payload, updated_at, deleted_at, updated_by
             FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?) AND updated_at > ?
             ORDER BY updated_at ASC
             LIMIT 2500`
          : `SELECT table_name, record_id, payload, updated_at, deleted_at, updated_by
             FROM cloud_sync_records
             WHERE LOWER(school_id) = LOWER(?)
             ORDER BY updated_at ASC
             LIMIT 5000`;

        const [rows, version, studentIdentity, parentIdentity] = await Promise.all([
          sinceWithOverlap
            ? env.DB.prepare(sql).bind(schoolId, sinceWithOverlap).all<{
                table_name: string;
                record_id: string;
                payload: string;
                updated_at: string;
                deleted_at: string | null;
                updated_by: string | null;
              }>()
            : env.DB.prepare(sql).bind(schoolId).all<{
                table_name: string;
                record_id: string;
                payload: string;
                updated_at: string;
                deleted_at: string | null;
                updated_by: string | null;
              }>(),
          computeSchoolSyncVersion(env.DB, schoolId),
          session.role === "Student"
            ? resolveStudentIdentityFromCloud(env.DB, schoolId, session)
            : Promise.resolve(null),
          session.role === "Parent"
            ? resolveParentStudentIdsFromCloud(env.DB, schoolId, session)
            : Promise.resolve(null),
        ]);

        const isRestrictedRole = session.role === "Student" || session.role === "Parent";
        const publicTables = new Set(["classes", "notices", "calendarEvents", "settings"]);
        const bursarTables = new Set(["classes", "students", "fees", "paymentProofs", "notices", "calendarEvents", "settings"]);
        const admissionsTables = new Set(["classes", "students", "notices", "calendarEvents", "settings"]);
        const teacherTables = new Set(["classes", "students", "staff", "attendance", "notices", "calendarEvents", "settings"]);

        const records = (rows.results || [])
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
              updatedAt: row.updated_at,
              deletedAt: row.deleted_at,
              updatedBy: row.updated_by,
            };
          })
          .filter((rec) => {
            if (!isRestrictedRole) {
              if (session.role === "Bursar") return bursarTables.has(rec.table);
              if (session.role === "Admissions") return admissionsTables.has(rec.table);
              if (session.role === "Teacher") return teacherTables.has(rec.table);
              return true;
            }
            if (publicTables.has(rec.table)) return true;
            if (rec.table === "staff") return false;
            if (rec.deletedAt) return true;
            if (!rec.data) return false;
            // Strict privacy: Students only receive their own resolved record, fees, and attendance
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
            // Strict RLS: Parents only receive school-public data + their own linked children's records & proofs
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
          });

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
        const schoolId =
          isOwner && requestedSchool
            ? requestedSchool
            : session.active_school_id;
        if (!schoolId) {
          return noStoreJson({ error: "No active school bound to this session." }, 400);
        }
        // Always stamp monotonic serverTime so device clock skew can NEVER hide updates from other devices
        const serverTime = nowIso();

        const isAdminRole =
          isOwner ||
          session.role === "TenantAdmin" ||
          session.role === "HeadTeacher";

        const allowedByRole = new Set<string>(
          isAdminRole
            ? ["classes", "students", "staff", "fees", "paymentProofs", "notices", "attendance", "calendarEvents", "settings"]
            : session.role === "Bursar"
              ? ["fees", "paymentProofs"]
              : session.role === "Teacher"
                ? ["classes", "students", "attendance", "notices", "calendarEvents"]
                : session.role === "Admissions"
                  ? ["students", "classes", "notices"]
                  : session.role === "Parent"
                    ? ["paymentProofs"]
                    : []
        );

        const stmts: D1PreparedStatement[] = [];
        let applied = 0;

        for (const m of mutations) {
          const table = String(m.table || "").trim();
          const recordId = String(m.recordId || "").trim();
          if (!table || !recordId || !allowedByRole.has(table)) continue;

          const deletedAt = m.deleted ? serverTime : null;
          const payloadJson = JSON.stringify(m.data ?? {});
          if (payloadJson.length > 2_000_000) continue; // skip oversized single records safely

          stmts.push(
            env.DB.prepare(
              `INSERT INTO cloud_sync_records (school_id, table_name, record_id, payload, updated_at, deleted_at, updated_by)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(school_id, table_name, record_id) DO UPDATE SET
                 payload = excluded.payload,
                 updated_at = excluded.updated_at,
                 deleted_at = excluded.deleted_at,
                 updated_by = excluded.updated_by`
            ).bind(schoolId, table, recordId, payloadJson, serverTime, deletedAt, session.user_id)
          );
          applied += 1;
        }

        if (stmts.length > 0) {
          await env.DB.batch(stmts);
        }

        return noStoreJson({
          ok: true,
          serverTime,
          version: serverTime,
          schoolId,
          applied,
        });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (err) {
      console.error("Worker API error:", request.method, url.pathname, err);
      const classified = classifyServerError(err);
      return Response.json(
        { error: classified.error, code: classified.code },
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
