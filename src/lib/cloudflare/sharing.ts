import type { CloudflareTetherClient } from "@/lib/cloudflare/client";

export async function setSharedNoteGroup(
  client: CloudflareTetherClient,
  noteId: string,
  group: string,
): Promise<void> {
  await client.request(`/api/notes/${encodeURIComponent(noteId)}/shared-group`, {
    method: "PUT",
    body: JSON.stringify({ group }),
  });
}

export async function setShareAutogroup(
  client: CloudflareTetherClient,
  ownerEmail: string,
  group: string,
): Promise<void> {
  await client.request("/api/share-autogroups", {
    method: "PUT",
    body: JSON.stringify({ ownerEmail, group }),
  });
}
