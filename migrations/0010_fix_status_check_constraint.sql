-- =====================================================================
-- Comfort School Manager - Cloudflare D1 Status CHECK Constraint Repair
-- File: migrations/0010_fix_status_check_constraint.sql
--
-- Purpose:
--   Safely restores database-level `status` CHECK validation on legacy
--   `users`, `schools`, and `conflicts` tables (for example, databases
--   that previously ran migrations/0002_fix_users_role.sql which omitted
--   the CHECK clause on users.status).
--
--   - 100% idempotent and ZERO data loss.
--   - NEVER drops parent tables (`users` or `schools`), so ON DELETE
--     CASCADE can never delete sessions, memberships, settings, or codes.
--   - Normalizes any unexpected legacy status values before enforcing.
--
-- Option A (Cloudflare CLI):
--   npx wrangler d1 execute comfort-school-manager --remote --file=migrations/0010_fix_status_check_constraint.sql
--
-- Option B (Cloudflare Dashboard -> D1 -> comfort-school-manager -> Console):
--   Paste and run this file in the Console.
-- =====================================================================

-- 1. Normalize and enforce `users.status` IN ('Active', 'Locked', 'Disabled')
UPDATE users
SET status = CASE
  WHEN LOWER(COALESCE(status, '')) = 'active' THEN 'Active'
  WHEN LOWER(COALESCE(status, '')) = 'locked' THEN 'Locked'
  ELSE 'Disabled'
END
WHERE status IS NULL OR status NOT IN ('Active', 'Locked', 'Disabled');

CREATE TRIGGER IF NOT EXISTS trg_users_status_check_insert
BEFORE INSERT ON users
FOR EACH ROW
WHEN NEW.status IS NULL OR NEW.status NOT IN ('Active', 'Locked', 'Disabled')
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: users.status');
END;

CREATE TRIGGER IF NOT EXISTS trg_users_status_check_update
BEFORE UPDATE OF status ON users
FOR EACH ROW
WHEN NEW.status IS NULL OR NEW.status NOT IN ('Active', 'Locked', 'Disabled')
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: users.status');
END;

-- 2. Normalize and enforce `schools.status` IN ('Pending', 'Approved', 'Rejected', 'Suspended')
UPDATE schools
SET status = CASE
  WHEN LOWER(COALESCE(status, '')) = 'approved' THEN 'Approved'
  WHEN LOWER(COALESCE(status, '')) = 'rejected' THEN 'Rejected'
  WHEN LOWER(COALESCE(status, '')) = 'suspended' THEN 'Suspended'
  ELSE 'Pending'
END
WHERE status IS NULL OR status NOT IN ('Pending', 'Approved', 'Rejected', 'Suspended');

CREATE TRIGGER IF NOT EXISTS trg_schools_status_check_insert
BEFORE INSERT ON schools
FOR EACH ROW
WHEN NEW.status IS NULL OR NEW.status NOT IN ('Pending', 'Approved', 'Rejected', 'Suspended')
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: schools.status');
END;

CREATE TRIGGER IF NOT EXISTS trg_schools_status_check_update
BEFORE UPDATE OF status ON schools
FOR EACH ROW
WHEN NEW.status IS NULL OR NEW.status NOT IN ('Pending', 'Approved', 'Rejected', 'Suspended')
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: schools.status');
END;

-- 3. Normalize and enforce `conflicts.status` IN ('Open', 'ResolvedIncoming', 'ResolvedCurrent', 'Dismissed')
UPDATE conflicts
SET status = CASE
  WHEN LOWER(COALESCE(status, '')) = 'resolvedincoming' THEN 'ResolvedIncoming'
  WHEN LOWER(COALESCE(status, '')) = 'resolvedcurrent' THEN 'ResolvedCurrent'
  WHEN LOWER(COALESCE(status, '')) = 'dismissed' THEN 'Dismissed'
  ELSE 'Open'
END
WHERE status IS NULL OR status NOT IN ('Open', 'ResolvedIncoming', 'ResolvedCurrent', 'Dismissed');

CREATE TRIGGER IF NOT EXISTS trg_conflicts_status_check_insert
BEFORE INSERT ON conflicts
FOR EACH ROW
WHEN NEW.status IS NULL OR NEW.status NOT IN ('Open', 'ResolvedIncoming', 'ResolvedCurrent', 'Dismissed')
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: conflicts.status');
END;

CREATE TRIGGER IF NOT EXISTS trg_conflicts_status_check_update
BEFORE UPDATE OF status ON conflicts
FOR EACH ROW
WHEN NEW.status IS NULL OR NEW.status NOT IN ('Open', 'ResolvedIncoming', 'ResolvedCurrent', 'Dismissed')
BEGIN
  SELECT RAISE(ABORT, 'CHECK constraint failed: conflicts.status');
END;
