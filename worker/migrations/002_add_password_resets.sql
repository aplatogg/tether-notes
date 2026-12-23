-- Migration 002: add password_resets table for self-service password reset tokens.
-- Apply to existing D1 databases BEFORE deploying Worker builds that reference password_resets:
--   npx wrangler d1 execute tether_notes_db --remote --file=migrations/002_add_password_resets.sql
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id);
CREATE INDEX IF NOT EXISTS idx_password_resets_expires ON password_resets(expires_at);
