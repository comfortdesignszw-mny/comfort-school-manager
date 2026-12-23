-- 0006_upgrade_assignments_and_sync.sql
-- Safe upgrade from legacy 0001_initial_schema.sql assignments / assignment_submissions tables
-- to the live multi-device delta-sync schema, plus cloud_sync_records and user student links.

PRAGMA foreign_keys = OFF;

DROP TABLE IF EXISTS assignments_v2;
CREATE TABLE assignments_v2 (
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
);

DROP TABLE IF EXISTS assignments;
ALTER TABLE assignments_v2 RENAME TO assignments;

CREATE INDEX IF NOT EXISTS idx_assignments_school_class_updated
  ON assignments(school_id, class_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_assignments_school_updated
  ON assignments(school_id, updated_at);

DROP TABLE IF EXISTS assignment_submissions_v2;
CREATE TABLE assignment_submissions_v2 (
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
);

DROP TABLE IF EXISTS assignment_submissions;
ALTER TABLE assignment_submissions_v2 RENAME TO assignment_submissions;

CREATE INDEX IF NOT EXISTS idx_submissions_school_class_updated
  ON assignment_submissions(school_id, class_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_submissions_assignment_student
  ON assignment_submissions(assignment_sync_id, student_id);
CREATE INDEX IF NOT EXISTS idx_submissions_student_updated
  ON assignment_submissions(school_id, student_id, updated_at);

CREATE TABLE IF NOT EXISTS cloud_sync_records (
  school_id   TEXT NOT NULL,
  table_name  TEXT NOT NULL,
  record_id   TEXT NOT NULL,
  payload     TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  deleted_at  TEXT,
  updated_by  TEXT,
  PRIMARY KEY (school_id, table_name, record_id)
);

CREATE INDEX IF NOT EXISTS idx_cloud_sync_delta ON cloud_sync_records(school_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_cloud_sync_table ON cloud_sync_records(school_id, table_name, updated_at);

PRAGMA foreign_keys = ON;
