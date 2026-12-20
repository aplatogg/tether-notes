import type { CloudflareTetherClient } from "@/lib/cloudflare/client";

export interface SharedNote {
  id: string;
  title: string;
  body: string | null;
  updatedAt: string;
  isLocked: boolean;
}

export async function createShareLink(
  client: CloudflareTetherClient,
  noteId: string,
): Promise<string> {
  const res = await client.request<{ token: string }>(
    `/api/notes/${encodeURIComponent(noteId)}/share-link`,
    { method: "POST" },
  );
  return res.token;
}

export async function revokeShareLink(
  client: CloudflareTetherClient,
  noteId: string,
): Promise<void> {
  await client.request(`/api/notes/${encodeURIComponent(noteId)}/share-link`, {
    method: "DELETE",
  });
}

export async function fetchSharedNote(
  client: CloudflareTetherClient,
  token: string,
): Promise<SharedNote | null> {
  const res = await client.request<{
    note: {
      id: string;
      title: string;
      body: string | null;
      updated_at: string;
      is_locked: boolean;
    } | null;
  }>(`/api/shared/${encodeURIComponent(token)}`, { method: "GET" }, false);
  if (!res.note) return null;
  const isLocked = res.note.is_locked === true;
  return {
    id: res.note.id,
    title: isLocked ? "" : (res.note.title ?? ""),
    body: isLocked ? null : res.note.body,
    updatedAt: res.note.updated_at,
    isLocked,
  };
}

export interface NoteGrantEntry {
  granteeId: string;
  email: string;
}

export async function listNoteGrants(
  client: CloudflareTetherClient,
  noteId: string,
): Promise<NoteGrantEntry[]> {
  const res = await client.request<{
    grants: Array<{ grantee_id: string; email: string }>;
  }>(`/api/notes/${encodeURIComponent(noteId)}/grants`, { method: "GET" });
  return (res.grants ?? []).map((row) => ({
    granteeId: row.grantee_id,
    email: row.email,
  }));
}

export async function grantNoteToEmail(
  client: CloudflareTetherClient,
  noteId: string,
  email: string,
): Promise<void> {
  await client.request(`/api/notes/${encodeURIComponent(noteId)}/grants`, {
    method: "POST",
    body: JSON.stringify({ email: email.trim() }),
  });
}

export async function revokeNoteGrant(
  client: CloudflareTetherClient,
  noteId: string,
  granteeId: string,
): Promise<void> {
  await client.request(
    `/api/notes/${encodeURIComponent(noteId)}/grants/${encodeURIComponent(granteeId)}`,
    { method: "DELETE" },
  );
}
