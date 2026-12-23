import type { CloudflareTetherClient } from "@/lib/cloudflare/client";

export interface Workspace {
  id: string;
  name: string;
  role: "owner" | "member";
  isFallback?: boolean;
}

export function workspaceCacheKey(userId: string): string {
  return `tether:workspaces:${userId}`;
}

export function readCachedWorkspaces(userId: string | null): Workspace[] {
  if (!userId || typeof globalThis.localStorage === "undefined") return [];
  try {
    const raw = globalThis.localStorage.getItem(workspaceCacheKey(userId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: Workspace[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { id?: unknown; name?: unknown; role?: unknown };
      if (typeof rec.id !== "string" || !rec.id || typeof rec.name !== "string" || !rec.name) continue;
      out.push({
        id: rec.id,
        name: rec.name,
        role: rec.role === "owner" ? "owner" : "member",
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function writeCachedWorkspaces(userId: string | null, list: readonly Workspace[]): void {
  if (!userId || typeof globalThis.localStorage === "undefined") return;
  try {
    const clean = list
      .filter((ws) => !ws.isFallback && typeof ws.id === "string" && ws.id && typeof ws.name === "string" && ws.name)
      .map((ws) => ({ id: ws.id, name: ws.name, role: ws.role === "owner" ? "owner" : "member" }));
    globalThis.localStorage.setItem(workspaceCacheKey(userId), JSON.stringify(clean));
  } catch {
    // ignore storage quota/privacy errors
  }
}

export function clearCachedWorkspaces(userId: string | null): void {
  if (!userId || typeof globalThis.localStorage === "undefined") return;
  try {
    globalThis.localStorage.removeItem(workspaceCacheKey(userId));
  } catch {
    // ignore storage errors
  }
}

export function mergeDisplayWorkspaces(
  workspaces: readonly Workspace[],
  notes: readonly { workspaceId?: string | null; deletedAt: string | null; shared?: boolean }[],
): Workspace[] {
  const known = new Set(workspaces.map((ws) => ws.id));
  const fallbacks: Workspace[] = [];
  for (const note of notes) {
    if (note.deletedAt !== null || note.shared || !note.workspaceId || known.has(note.workspaceId)) {
      continue;
    }
    known.add(note.workspaceId);
    fallbacks.push({
      id: note.workspaceId,
      name: "Workspace (syncing…)",
      role: "member",
      isFallback: true,
    });
  }
  return fallbacks.length > 0 ? [...workspaces, ...fallbacks] : [...workspaces];
}

export interface WorkspaceMember {
  userId: string;
  email: string;
  role: string;
}

export interface WorkspaceInvite {
  workspaceId: string;
  name: string;
  inviterEmail: string;
}

export async function listMyInvites(client: CloudflareTetherClient): Promise<WorkspaceInvite[]> {
  const res = await client.request<{
    invites: Array<{ workspace_id: string; name: string; inviter_email: string }>;
  }>("/api/workspace-invites", { method: "GET" });
  return (res.invites ?? []).map((row) => ({
    workspaceId: row.workspace_id,
    name: row.name,
    inviterEmail: row.inviter_email,
  }));
}

export async function acceptWorkspaceInvite(
  client: CloudflareTetherClient,
  workspaceId: string,
): Promise<void> {
  await client.request(`/api/workspace-invites/${encodeURIComponent(workspaceId)}/accept`, {
    method: "POST",
  });
}

export async function declineWorkspaceInvite(
  client: CloudflareTetherClient,
  workspaceId: string,
): Promise<void> {
  await client.request(`/api/workspace-invites/${encodeURIComponent(workspaceId)}/decline`, {
    method: "POST",
  });
}

export async function listMyWorkspaces(client: CloudflareTetherClient): Promise<Workspace[]> {
  const res = await client.request<{
    workspaces: Array<{ workspace_id: string; name: string; role: string }>;
  }>("/api/workspaces", { method: "GET" });
  return (res.workspaces ?? []).map((row) => ({
    id: row.workspace_id,
    name: row.name,
    role: row.role === "owner" ? "owner" : "member",
  }));
}

export async function createWorkspace(client: CloudflareTetherClient, name: string): Promise<string> {
  const res = await client.request<{ id: string }>("/api/workspaces", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  return res.id;
}

export async function inviteWorkspaceMember(
  client: CloudflareTetherClient,
  workspaceId: string,
  email: string,
): Promise<{ added: boolean }> {
  const res = await client.request<{ ok?: boolean; added?: boolean }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/invites`,
    {
      method: "POST",
      body: JSON.stringify({ email }),
    },
  );
  return { added: res?.added === true };
}

export async function removeWorkspaceMember(
  client: CloudflareTetherClient,
  workspaceId: string,
  userId: string,
): Promise<void> {
  await client.request(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

export async function leaveWorkspace(client: CloudflareTetherClient, workspaceId: string): Promise<void> {
  await client.request(`/api/workspaces/${encodeURIComponent(workspaceId)}/leave`, {
    method: "POST",
  });
}

export async function deleteWorkspace(client: CloudflareTetherClient, workspaceId: string): Promise<void> {
  await client.request(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
    method: "DELETE",
  });
}

export async function renameWorkspace(
  client: CloudflareTetherClient,
  workspaceId: string,
  name: string,
): Promise<void> {
  await client.request(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export async function listWorkspaceMembers(
  client: CloudflareTetherClient,
  workspaceId: string,
): Promise<WorkspaceMember[]> {
  const res = await client.request<{
    members: Array<{ user_id: string; email: string; role: string }>;
  }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/members`, { method: "GET" });
  return (res.members ?? []).map((row) => ({
    userId: row.user_id,
    email: row.email,
    role: row.role,
  }));
}
