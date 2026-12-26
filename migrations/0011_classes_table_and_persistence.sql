-- Migration 0011: Dedicated classes table + idempotent backfill from cloud_sync_records
--
-- IMPORTANT: ALWAYS BACK UP YOUR LIVE D1 DATABASE FIRST:
--   npx wrangler d1 export comfort-school-manager --remote --output=backup-before-0011.sql
--
-- Apply:
--   npx wrangler d1 execute comfort-school-manager --remote --file=migrations/0011_classes_table_and_persistence.sql
--
-- Non-destructive & idempotent:
-- - Creates the dedicated `classes` table if it does not exist.
-- - Never drops `classes`, `schools`, `users`, or any existing data.
-- - If a legacy `classes` table exists from `0002_reset_schema.sql`, the Worker's
--   `runEnsureCoreSchema` automatically adds any missing columns via ALTER TABLE ADD COLUMN
--   (SQLite lacks `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`).
-- - Idempotently backfills existing `cloud_sync_records` (`table_name = 'classes'`) rows
--   into `classes` without overwriting newer rows.

CREATE TABLE IF NOT EXISTS classes (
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
  status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Archived')),
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  updated_by TEXT,
  archived_at TEXT,
  archived_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_classes_school_status
  ON classes(school_id, status, updated_at);

CREATE INDEX IF NOT EXISTS idx_classes_school_num_id
  ON classes(school_id, class_num_id);

CREATE INDEX IF NOT EXISTS idx_classes_school_name
  ON classes(school_id, name);

-- Safe status enforcement triggers for legacy `classes` tables missing inline CHECK
UPDATE classes
SET status = CASE
  WHEN deleted_at IS NOT NULL OR LOWER(COALESCE(status, '')) = 'archived' THEN 'Archived'
  ELSE 'Active'
END
WHERE status IS NULL OR status NOT IN ('Active', 'Archived');

CREATE TRIGGER IF NOT EXISTS trg_classes_status_check_insert
  BEFORE INSERT ON classes
  FOR EACH ROW
  WHEN NEW.status IS NULL OR NEW.status NOT IN ('Active', 'Archived')
  BEGIN
    SELECT RAISE(ABORT, 'CHECK constraint failed: classes.status');
  END;

CREATE TRIGGER IF NOT EXISTS trg_classes_status_check_update
  BEFORE UPDATE OF status ON classes
  FOR EACH ROW
  WHEN NEW.status IS NULL OR NEW.status NOT IN ('Active', 'Archived')
  BEGIN
    SELECT RAISE(ABORT, 'CHECK constraint failed: classes.status');
  END;

-- Idempotent backfill from legacy cloud_sync_records (never overwrites existing classes rows)
INSERT OR IGNORE INTO classes (
  id,
  school_id,
  class_num_id,
  name,
  level,
  academic_year,
  legacy_teacher_num_id,
  assigned_teacher_name,
  subject_teachers_json,
  courses_json,
  timetable_json,
  fee_amount,
  lms_url,
  class_performance_note,
  class_performance_updated_at,
  class_performance_updated_by,
  campus_id,
  status,
  version,
  created_by,
  updated_by,
  archived_at,
  archived_by,
  created_at,
  updated_at,
  deleted_at
)
SELECT
  COALESCE(
    NULLIF(TRIM(json_extract(payload, '$.syncId')), ''),
    school_id || ':cls:' || record_id
  ) AS id,
  school_id,
  CASE
    WHEN json_extract(payload, '$.id') IS NOT NULL AND CAST(json_extract(payload, '$.id') AS INTEGER) > 0
      THEN CAST(json_extract(payload, '$.id') AS INTEGER)
    WHEN CAST(record_id AS INTEGER) > 0
      THEN CAST(record_id AS INTEGER)
    ELSE NULL
  END AS class_num_id,
  COALESCE(NULLIF(TRIM(json_extract(payload, '$.name')), ''), 'Class ' || record_id) AS name,
  json_extract(payload, '$.level') AS level,
  COALESCE(NULLIF(TRIM(json_extract(payload, '$.academicYear')), ''), '2026') AS academic_year,
  CASE
    WHEN json_extract(payload, '$.teacherId') IS NOT NULL AND CAST(json_extract(payload, '$.teacherId') AS INTEGER) > 0
      THEN CAST(json_extract(payload, '$.teacherId') AS INTEGER)
    ELSE NULL
  END AS legacy_teacher_num_id,
  json_extract(payload, '$.assignedTeacherName') AS assigned_teacher_name,
  COALESCE(NULLIF(json_extract(payload, '$.subjectTeachers'), ''), '[]') AS subject_teachers_json,
  COALESCE(NULLIF(json_extract(payload, '$.courses'), ''), '[]') AS courses_json,
  COALESCE(NULLIF(json_extract(payload, '$.timetable'), ''), '[]') AS timetable_json,
  CASE
    WHEN json_extract(payload, '$.feeAmount') IS NOT NULL
      THEN CAST(json_extract(payload, '$.feeAmount') AS REAL)
    ELSE NULL
  END AS fee_amount,
  json_extract(payload, '$.lmsUrl') AS lms_url,
  json_extract(payload, '$.classPerformanceNote') AS class_performance_note,
  json_extract(payload, '$.classPerformanceUpdatedAt') AS class_performance_updated_at,
  json_extract(payload, '$.classPerformanceUpdatedBy') AS class_performance_updated_by,
  COALESCE(NULLIF(TRIM(json_extract(payload, '$.campusId')), ''), 'main') AS campus_id,
  CASE
    WHEN deleted_at IS NOT NULL OR LOWER(COALESCE(json_extract(payload, '$.status'), '')) = 'archived'
      THEN 'Archived'
    ELSE 'Active'
  END AS status,
  COALESCE(NULLIF(version, 0), 1) AS version,
  updated_by AS created_by,
  updated_by AS updated_by,
  CASE WHEN deleted_at IS NOT NULL THEN deleted_at ELSE json_extract(payload, '$.archivedAt') END AS archived_at,
  CASE WHEN deleted_at IS NOT NULL THEN updated_by ELSE json_extract(payload, '$.archivedBy') END AS archived_by,
  COALESCE(NULLIF(json_extract(payload, '$.createdAt'), ''), updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AS created_at,
  COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AS updated_at,
  deleted_at
FROM cloud_sync_records
WHERE table_name = 'classes'
  AND json_valid(payload) = 1;
