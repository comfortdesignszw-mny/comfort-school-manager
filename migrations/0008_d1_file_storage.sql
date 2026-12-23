-- 0008_d1_file_storage.sql
-- Store compressed images (WebP) and small documents directly inside Cloudflare D1
-- instead of requiring an external R2 bucket binding.

ALTER TABLE file_assets ADD COLUMN content_base64 TEXT;
