-- 0003_keep_only_current_school.sql
-- Removes all previous/test schools & accounts in Cloudflare D1, keeping ONLY
-- the single active school ID you specify below.
--
-- IMPORTANT: Replace 'YOUR_CURRENT_SCHOOL_ID' with your actual school code
-- (for example: comfort-institute-of-technology) BEFORE executing!

DELETE FROM user_sessions WHERE active_school_id IS NOT NULL AND active_school_id != 'YOUR_CURRENT_SCHOOL_ID';
DELETE FROM audit_logs WHERE school_id IS NOT NULL AND school_id != 'YOUR_CURRENT_SCHOOL_ID';
DELETE FROM recovery_codes WHERE user_id NOT IN (
  SELECT user_id FROM user_school_memberships WHERE school_id = 'YOUR_CURRENT_SCHOOL_ID'
);
DELETE FROM user_school_memberships WHERE school_id != 'YOUR_CURRENT_SCHOOL_ID';
DELETE FROM users WHERE id NOT IN (
  SELECT user_id FROM user_school_memberships WHERE school_id = 'YOUR_CURRENT_SCHOOL_ID'
) AND is_platform_owner = 0;
DELETE FROM school_settings WHERE school_id != 'YOUR_CURRENT_SCHOOL_ID';
DELETE FROM schools WHERE id != 'YOUR_CURRENT_SCHOOL_ID';
