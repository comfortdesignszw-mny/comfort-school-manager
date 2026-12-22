-- 0004_assignments_sync.sql
-- Persistent assignments and private student submissions with delta-sync indexes.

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
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_assignments_school_class_updated
  ON assignments(school_id, class_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_assignments_school_updated
  ON assignments(school_id, updated_at);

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

CREATE INDEX IF NOT EXISTS idx_submissions_school_class_updated
  ON assignment_submissions(school_id, class_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_submissions_assignment_student
  ON assignment_submissions(assignment_sync_id, student_id);
CREATE INDEX IF NOT EXISTS idx_submissions_student_updated
  ON assignment_submissions(school_id, student_id, updated_at);
