-- Migration 003: add missing indexes for account deletion & admin user listing
CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON workspaces(owner_id);
CREATE INDEX IF NOT EXISTS idx_workspace_invites_inviter ON workspace_invites(inviter_id);
CREATE INDEX IF NOT EXISTS idx_note_shares_owner ON note_shares(owner_id);
CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at);
