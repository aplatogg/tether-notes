import { z } from "zod";
import type { CloudflareTetherClient } from "@/lib/cloudflare/client";

export interface NoteAttachment {
  id: string;
  noteId: string;
  userId?: string;
  path: string;
  name: string;
  mime: string;
  sizeBytes: number;
  createdAt: string;
}

const attachmentRowSchema = z.object({
  id: z.uuid(),
  note_id: z.uuid(),
  user_id: z.string().optional(),
  path: z.string(),
  name: z.string(),
  mime: z.string(),
  size_bytes: z.number(),
  created_at: z.string(),
});

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

function toAttachment(row: unknown): NoteAttachment {
  const parsed = attachmentRowSchema.parse(row);
  return {
    id: parsed.id,
    noteId: parsed.note_id,
    userId: parsed.user_id,
    path: parsed.path,
    name: parsed.name,
    mime: parsed.mime,
    sizeBytes: parsed.size_bytes,
    createdAt: parsed.created_at,
  };
}

export async function listAttachments(
  client: CloudflareTetherClient,
  noteId: string,
): Promise<NoteAttachment[]> {
  const res = await client.request<{ attachments: unknown[] }>(
    `/api/notes/${encodeURIComponent(noteId)}/attachments`,
    { method: "GET" },
  );
  return (res.attachments ?? []).map(toAttachment);
}

const ACTIVE_MIME_RE = /(?:html|svg|xml|javascript|ecmascript)/i;
const ACTIVE_EXT_RE = /\.(?:html?|svgz?|xhtml|xht|shtml|mhtml?|xml|m?js)$/i;
const RFC_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

export function safeAttachmentMime(
  rawMime: string | null | undefined,
  fileName?: string,
): string {
  const base = String(rawMime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base || !RFC_MIME_RE.test(base) || ACTIVE_MIME_RE.test(base)) {
    return "application/octet-stream";
  }
  if (fileName && ACTIVE_EXT_RE.test(fileName.trim())) return "application/octet-stream";
  return base;
}

export async function uploadAttachment(
  client: CloudflareTetherClient,
  noteId: string,
  _uploaderId: string,
  file: Blob,
  fileName: string,
): Promise<NoteAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      `File too large: ${formatBytes(file.size)} (max ${formatBytes(MAX_ATTACHMENT_BYTES)})`,
    );
  }

  const form = new FormData();
  form.append("file", file, fileName);
  form.append("name", fileName);
  const res = await client.request<{ attachment: unknown }>(
    `/api/notes/${encodeURIComponent(noteId)}/attachments`,
    {
      method: "POST",
      body: form,
    },
  );
  return toAttachment(res.attachment);
}

export async function removeAttachment(
  client: CloudflareTetherClient,
  attachment: NoteAttachment,
): Promise<void> {
  await client.request(`/api/attachments/${encodeURIComponent(attachment.id)}`, {
    method: "DELETE",
  });
}

export async function attachmentUrl(
  client: CloudflareTetherClient,
  path: string,
  expiresSeconds = 3600,
  options?: { download?: boolean | string },
): Promise<string> {
  const res = await client.request<{ signedUrl: string }>("/api/attachments/sign", {
    method: "POST",
    body: JSON.stringify({
      path,
      expiresSeconds,
      download: options?.download ?? false,
    }),
  });
  return res.signedUrl;
}

export function isAudioMime(mime: string): boolean {
  return mime.startsWith("audio/");
}

export function isImageMime(mime: string): boolean {
  return mime.startsWith("image/");
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
