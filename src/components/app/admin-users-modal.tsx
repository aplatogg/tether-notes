"use client";

import { useEffect, useMemo, useState } from "react";
import { KeyRound, Plus, RefreshCw, Search, ShieldOff, Trash2, X } from "lucide-react";
import type { AdminUserSummary, CloudflareTetherClient } from "@/lib/cloudflare/client";

interface AdminUsersModalProps {
  open: boolean;
  onClose: () => void;
  client: CloudflareTetherClient;
  currentUserId: string;
}

function formatJoinedDate(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Date(ts).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return iso.slice(0, 10);
  }
}

export function AdminUsersModal({
  open,
  onClose,
  client,
  currentUserId,
}: AdminUsersModalProps) {
  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  const [createOpen, setCreateOpen] = useState(false);
  const [createEmail, setCreateEmail] = useState("");
  const [createPw, setCreatePw] = useState("");
  const [createConfirm, setCreateConfirm] = useState("");
  const [createBusy, setCreateBusy] = useState(false);

  const [resetTargetId, setResetTargetId] = useState<string | null>(null);
  const [resetPw, setResetPw] = useState("");
  const [resetConfirm, setResetConfirm] = useState("");
  const [resetAdminPw, setResetAdminPw] = useState("");
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleteAdminPw, setDeleteAdminPw] = useState("");

  async function loadUsers() {
    setLoading(true);
    setError(null);
    try {
      const res = await client.auth.adminListUsers();
      if (res.error) {
        setError(res.error.message);
      } else {
        setUsers(res.users);
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) {
      setError(null);
      setStatus(null);
      setCreateOpen(false);
      setCreateEmail("");
      setCreatePw("");
      setCreateConfirm("");
      setResetTargetId(null);
      setResetPw("");
      setResetConfirm("");
      setResetAdminPw("");
      setConfirmDeleteId(null);
      setDeleteAdminPw("");
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    setStatus(null);
    void (async () => {
      try {
        const res = await client.auth.adminListUsers();
        if (!active) return;
        if (res.error) {
          setError(res.error.message);
        } else {
          setUsers(res.users);
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [open, client]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !createBusy && !rowBusyId) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, createBusy, rowBusyId, onClose]);

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return users;
    return users.filter((u) => u.email.toLowerCase().includes(q));
  }, [users, search]);

  if (!open) return null;

  async function handleCreateSubmit() {
    if (createBusy) return;
    setError(null);
    setStatus(null);
    const email = createEmail.trim().toLowerCase();
    if (!email) {
      setError("Enter an email address.");
      return;
    }
    if (createPw.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (createPw.length > 128) {
      setError("Password cannot exceed 128 characters.");
      return;
    }
    if (createPw !== createConfirm) {
      setError("Passwords do not match.");
      return;
    }
    setCreateBusy(true);
    try {
      const res = await client.auth.adminCreateUser({ email, password: createPw });
      if (res.error || !res.user) {
        setError(res.error?.message || "Failed to create user.");
        return;
      }
      setUsers((prev) => [res.user!, ...prev]);
      setCreateEmail("");
      setCreatePw("");
      setCreateConfirm("");
      setCreateOpen(false);
      setStatus(`Account created for ${res.user.email}.`);
    } finally {
      setCreateBusy(false);
    }
  }

  async function handleResetSubmit(user: AdminUserSummary) {
    if (rowBusyId) return;
    setError(null);
    setStatus(null);
    if (!resetAdminPw) {
      setError("Enter your current password to confirm.");
      return;
    }
    if (resetPw.length < 8) {
      setError("New password must be at least 8 characters.");
      return;
    }
    if (resetPw.length > 128) {
      setError("Password cannot exceed 128 characters.");
      return;
    }
    if (resetPw !== resetConfirm) {
      setError("New passwords do not match.");
      return;
    }
    setRowBusyId(user.id);
    try {
      const res = await client.auth.adminResetPassword({
        email: user.email,
        newPassword: resetPw,
        currentPassword: resetAdminPw,
      });
      if (res.error) {
        setError(res.error.message);
        return;
      }
      setResetTargetId(null);
      setResetPw("");
      setResetConfirm("");
      setResetAdminPw("");
      setUsers((prev) =>
        prev.map((u) => (u.id === user.id ? { ...u, active_sessions: 0 } : u)),
      );
      setStatus(
        `Password updated for ${res.email ?? user.email}. All active sessions were signed out.`,
      );
    } finally {
      setRowBusyId(null);
    }
  }

  async function handleRevokeSessions(user: AdminUserSummary) {
    if (rowBusyId) return;
    setError(null);
    setStatus(null);
    setRowBusyId(user.id);
    try {
      const res = await client.auth.adminRevokeUserSessions(user.id);
      if (res.error) {
        setError(res.error.message);
        return;
      }
      if (user.id === currentUserId) {
        await loadUsers();
      } else {
        setUsers((prev) =>
          prev.map((u) => (u.id === user.id ? { ...u, active_sessions: 0 } : u)),
        );
      }
      setStatus(`Revoked ${res.revoked} active session(s) for ${user.email}.`);
    } finally {
      setRowBusyId(null);
    }
  }

  async function handleDeleteUser(user: AdminUserSummary) {
    if (rowBusyId) return;
    setError(null);
    setStatus(null);
    if (!deleteAdminPw) {
      setError("Enter your current password to confirm account deletion.");
      return;
    }
    setRowBusyId(user.id);
    try {
      const res = await client.auth.adminDeleteUser(user.id, deleteAdminPw);
      if (res.error) {
        setError(res.error.message);
        return;
      }
      setConfirmDeleteId(null);
      setDeleteAdminPw("");
      setUsers((prev) => prev.filter((u) => u.id !== user.id));
      setStatus(`Deleted account ${user.email}.`);
    } finally {
      setRowBusyId(null);
    }
  }

  return (
    <div
      className="pin-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Manage users"
    >
      <div className="pin-dialog admin-modal">
        <div className="admin-modal-head">
          <div className="admin-modal-title">
            <h2>Manage users</h2>
            <span className="admin-count-pill">{users.length}</span>
          </div>
          <div className="admin-head-actions">
            <button
              type="button"
              className="secondary-button admin-icon-btn"
              onClick={() => {
                setCreateOpen((v) => !v);
                setError(null);
              }}
            >
              <Plus aria-hidden="true" />
              New user
            </button>
            <button
              type="button"
              className="secondary-button admin-icon-btn"
              disabled={loading}
              onClick={() => void loadUsers()}
              title="Refresh user list"
            >
              <RefreshCw aria-hidden="true" />
              {loading ? "Loading…" : "Refresh"}
            </button>
            <button
              type="button"
              className="secondary-button admin-icon-btn"
              onClick={onClose}
              aria-label="Close manage users"
            >
              <X aria-hidden="true" />
            </button>
          </div>
        </div>

        <p className="admin-modal-sub">
          View registered accounts, reset passwords, revoke active sessions, or add/remove users.
        </p>

        {createOpen ? (
          <form
            className="admin-create-box"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateSubmit();
            }}
          >
            <div className="admin-create-grid">
              <input
                type="email"
                autoFocus
                autoComplete="off"
                placeholder="Email (name@example.com)"
                value={createEmail}
                onChange={(event) => setCreateEmail(event.target.value)}
              />
              <input
                type="password"
                autoComplete="new-password"
                minLength={8}
                placeholder="Password (min 8 characters)"
                value={createPw}
                onChange={(event) => setCreatePw(event.target.value)}
              />
              <input
                type="password"
                autoComplete="new-password"
                minLength={8}
                placeholder="Confirm password"
                value={createConfirm}
                onChange={(event) => setCreateConfirm(event.target.value)}
              />
            </div>
            <div className="admin-inline-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={createBusy}
                onClick={() => setCreateOpen(false)}
              >
                Cancel
              </button>
              <button type="submit" className="primary-button" disabled={createBusy}>
                {createBusy ? "Creating…" : "Create account"}
              </button>
            </div>
          </form>
        ) : null}

        <div className="admin-search-row">
          <Search aria-hidden="true" />
          <input
            type="search"
            aria-label="Search users by email"
            placeholder="Filter by email…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>

        {error ? <p className="form-error" role="alert">{error}</p> : null}
        {status ? <p className="form-message form-success" role="status">{status}</p> : null}

        <ul className="admin-user-list">
          {filteredUsers.length === 0 ? (
            <li className="admin-user-empty">
              {loading ? "Loading accounts…" : "No matching accounts."}
            </li>
          ) : (
            filteredUsers.map((user) => {
              const isSelf = user.id === currentUserId;
              const isResetting = resetTargetId === user.id;
              const isConfirmingDelete = confirmDeleteId === user.id;
              const busy = rowBusyId === user.id;
              const canRevoke = isSelf ? user.active_sessions > 1 : user.active_sessions > 0;
              const canDelete = !isSelf && !user.is_site_owner;

              return (
                <li key={user.id} className="admin-user-row">
                  <div className="admin-user-main">
                    <div className="admin-user-ident">
                      <strong className="admin-user-email">{user.email}</strong>
                      {user.is_site_owner ? (
                        <span className="admin-badge is-owner">Owner</span>
                      ) : null}
                      {isSelf ? <span className="admin-badge is-you">You</span> : null}
                    </div>
                    <div className="admin-user-meta">
                      {user.note_count} notes · {user.workspace_count} workspaces ·{" "}
                      {user.active_sessions} session{user.active_sessions === 1 ? "" : "s"} · Joined{" "}
                      {formatJoinedDate(user.created_at)}
                    </div>
                  </div>

                  <div className="admin-user-actions">
                    <button
                      type="button"
                      className="secondary-button admin-row-btn"
                      disabled={busy || isSelf || user.is_site_owner}
                      title={
                        isSelf || user.is_site_owner
                          ? "Use Change password in Account menu for site owners"
                          : "Reset password for this user"
                      }
                      onClick={() => {
                        setError(null);
                        setConfirmDeleteId(null);
                        setDeleteAdminPw("");
                        if (isResetting) {
                          setResetTargetId(null);
                          setResetAdminPw("");
                        } else {
                          setResetTargetId(user.id);
                          setResetPw("");
                          setResetConfirm("");
                          setResetAdminPw("");
                        }
                      }}
                    >
                      <KeyRound aria-hidden="true" />
                      Reset password
                    </button>

                    <button
                      type="button"
                      className="secondary-button admin-row-btn"
                      disabled={busy || !canRevoke}
                      onClick={() => void handleRevokeSessions(user)}
                      title={
                        canRevoke
                          ? "Sign out active sessions for this user"
                          : "No other active sessions"
                      }
                    >
                      <ShieldOff aria-hidden="true" />
                      Revoke
                    </button>

                    {canDelete ? (
                      isConfirmingDelete ? (
                        <>
                          <input
                            type="password"
                            autoFocus
                            autoComplete="current-password"
                            placeholder="Your password"
                            value={deleteAdminPw}
                            onChange={(event) => setDeleteAdminPw(event.target.value)}
                            style={{ maxWidth: "150px" }}
                          />
                          <button
                            type="button"
                            className="danger-link admin-row-btn"
                            disabled={busy || !deleteAdminPw}
                            onClick={() => void handleDeleteUser(user)}
                          >
                            {busy ? "Deleting…" : "Confirm delete"}
                          </button>
                          <button
                            type="button"
                            className="secondary-button admin-row-btn"
                            disabled={busy}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              setDeleteAdminPw("");
                            }}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="secondary-button admin-row-btn is-danger"
                          disabled={busy}
                          onClick={() => {
                            setResetTargetId(null);
                            setResetAdminPw("");
                            setConfirmDeleteId(user.id);
                            setDeleteAdminPw("");
                          }}
                        >
                          <Trash2 aria-hidden="true" />
                          Delete
                        </button>
                      )
                    ) : null}
                  </div>

                  {isResetting ? (
                    <form
                      className="admin-inline-reset"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void handleResetSubmit(user);
                      }}
                    >
                      <input
                        type="password"
                        autoFocus
                        autoComplete="current-password"
                        placeholder="Your current password"
                        value={resetAdminPw}
                        onChange={(event) => setResetAdminPw(event.target.value)}
                      />
                      <input
                        type="password"
                        autoComplete="new-password"
                        minLength={8}
                        placeholder="New password (min 8 characters)"
                        value={resetPw}
                        onChange={(event) => setResetPw(event.target.value)}
                      />
                      <input
                        type="password"
                        autoComplete="new-password"
                        minLength={8}
                        placeholder="Confirm new password"
                        value={resetConfirm}
                        onChange={(event) => setResetConfirm(event.target.value)}
                      />
                      <div className="admin-inline-actions">
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={busy}
                          onClick={() => {
                            setResetTargetId(null);
                            setResetAdminPw("");
                          }}
                        >
                          Cancel
                        </button>
                        <button type="submit" className="primary-button" disabled={busy}>
                          {busy ? "Saving…" : "Save password"}
                        </button>
                      </div>
                    </form>
                  ) : null}
                </li>
              );
            })
          )}
        </ul>
      </div>
    </div>
  );
}
