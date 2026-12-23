-- 0005_cloud_sync_records.sql
-- Unified fast delta-sync table for multi-device cloud-first synchronization across
-- classes, students, staff, fees, payment proofs, notices, attendance, calendar events, and settings.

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
