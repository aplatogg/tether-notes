-- Migration 001: add last_op_id column to notes for dropped-response retry detection.
-- Apply to existing D1 databases BEFORE deploying Worker builds that reference notes.last_op_id:
--   npx wrangler d1 execute tether_notes_db --remote --file=migrations/001_add_last_op_id.sql
ALTER TABLE notes ADD COLUMN last_op_id TEXT;
