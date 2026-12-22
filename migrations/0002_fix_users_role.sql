-- 0002_fix_users_role.sql
-- Rebuild `users` so role has a default and no longer blocks INSERTs.
-- The table is empty, so no data is at risk.

PRAGMA defer_foreign_keys = on;

CREATE TABLE users_new (
  id                    TEXT PRIMARY KEY,
  school_id             TEXT,
  email                 TEXT,
  password_hash         TEXT NOT NULL,
  full_name             TEXT NOT NULL DEFAULT '',
  phone                 TEXT,
  role                  TEXT NOT NULL DEFAULT 'admin',   -- <-- the fix
  avatar_url            TEXT,
  status                TEXT NOT NULL DEFAULT 'Active',
  last_login_at         TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  version               INTEGER NOT NULL DEFAULT 1,
  deleted_at            TEXT,
  username              TEXT,
  must_change_password  INTEGER NOT NULL DEFAULT 1,
  is_platform_owner     INTEGER NOT NULL DEFAULT 0,
  mfa_enabled           INTEGER NOT NULL DEFAULT 0,
  mfa_secret_encrypted  TEXT,
  email_verified_at     TEXT,
  phone_verified_at     TEXT
);

INSERT INTO users_new (
  id, school_id, email, password_hash, full_name, phone, role, avatar_url,
  status, last_login_at, created_at, updated_at, version, deleted_at, username,
  must_change_password, is_platform_owner, mfa_enabled, mfa_secret_encrypted,
  email_verified_at, phone_verified_at
)
SELECT
  id, school_id, email, password_hash, full_name, phone, role, avatar_url,
  status, last_login_at, created_at, updated_at, version, deleted_at, username,
  must_change_password, is_platform_owner, mfa_enabled, mfa_secret_encrypted,
  email_verified_at, phone_verified_at
FROM users;

DROP TABLE users;

ALTER TABLE users_new RENAME TO users;

-- Recreate the indexes that lived on the old table
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(lower(email)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_users_school ON users(school_id);
CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_auto ON users(username) WHERE username IS NOT NULL;
