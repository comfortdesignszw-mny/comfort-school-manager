-- 0007_online_first_sync_r2.sql
-- Online-first sync changelog, idempotent outbox receipts, conflict queue, R2 file assets, and payment approvals

CREATE TABLE IF NOT EXISTS change_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  record_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  time TEXT NOT NULL,
  updated_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_change_log_school_seq ON change_log(school_id, seq);

DROP TABLE IF EXISTS outbox_receipts;
CREATE TABLE outbox_receipts (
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

CREATE INDEX IF NOT EXISTS idx_outbox_receipts_user ON outbox_receipts(user_id, processed_at);

DROP TABLE IF EXISTS conflicts;
CREATE TABLE conflicts (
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

CREATE INDEX IF NOT EXISTS idx_conflicts_school_status ON conflicts(school_id, status, created_at);

PRAGMA foreign_keys = OFF;
DROP TABLE IF EXISTS file_assets;
CREATE TABLE file_assets (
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
PRAGMA foreign_keys = ON;

CREATE INDEX IF NOT EXISTS idx_file_assets_school ON file_assets(school_id, created_at);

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

CREATE INDEX IF NOT EXISTS idx_payment_approvals_payment ON payment_approvals(school_id, payment_id, created_at);

ALTER TABLE cloud_sync_records ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE cloud_sync_records ADD COLUMN device_time TEXT;
ALTER TABLE cloud_sync_records ADD COLUMN server_time TEXT;

ALTER TABLE assignments ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE assignment_submissions ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE assignment_submissions ADD COLUMN device_time TEXT;
ALTER TABLE assignment_submissions ADD COLUMN server_time TEXT;
ALTER TABLE assignment_submissions ADD COLUMN is_late_offline INTEGER NOT NULL DEFAULT 0;

ALTER TABLE users ADD COLUMN linked_student_ids_json TEXT;
ALTER TABLE users ADD COLUMN assigned_class_ids_json TEXT;

