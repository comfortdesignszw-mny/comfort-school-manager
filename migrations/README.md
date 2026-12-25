# Cloudflare D1 Migrations

## Recommended File for Live Databases
- **`0009_repair_and_sync_schema.sql`** — Safe, idempotent alignment for all 15 core tables and indexes expected by `workers/index.ts`. It never drops data and requires no R2 bucket (files are stored as base64 ≤ 750 KB in D1).
- **`0010_fix_status_check_constraint.sql`** — Safe, zero-data-loss repair for legacy `users`, `schools`, and `conflicts` tables missing `status CHECK` constraints (for example after `0002_fix_users_role.sql`). Normalizes invalid statuses and installs enforcement triggers without dropping parent tables.

Apply via CLI:
```bash
npx wrangler d1 execute comfort-school-manager --remote --file=migrations/0009_repair_and_sync_schema.sql
npx wrangler d1 execute comfort-school-manager --remote --file=migrations/0010_fix_status_check_constraint.sql
```
Or paste into **Cloudflare Dashboard → D1 → comfort-school-manager → Console**.

## Legacy Historical Files (Do Not Re-run in Sequence on Live Data)
- `0002_reset_schema.sql` — Destructively drops all tables.
- `0003_keep_only_current_school.sql` — Deletes all schools except the placeholder ID.
- `0002_fix_users_role.sql` — Conflicts with `0001_initial_schema.sql` (`school_id` column).
- `0004_assignments_sync.sql` — Fails on legacy `0001`/`0002_reset` schemas before `0006` runs.
- `0008_d1_file_storage.sql` — Duplicates `content_base64` if `0007_online_first_sync_r2.sql` already ran.
