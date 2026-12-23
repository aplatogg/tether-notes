import { z } from "zod";
import { CloudflareRequestError, type CloudflareTetherClient } from "@/lib/cloudflare/client";
import type { Note } from "@/lib/notes/types";
import type {
  DeltaPullResult,
  SyncAdapter,
  SyncMutationOptions,
  SyncMutationResult,
} from "@/lib/sync/engine";

const timestampSchema = z.iso.datetime({ offset: true });

export const MAX_NOTE_BODY_CHARS = 1_800_000;
const utf8Encoder = new TextEncoder();

const remoteNoteSchema = z
  .object({
    id: z.uuid(),
    user_id: z.uuid(),
    title: z.string().max(500),
    body: z
      .string()
      .max(MAX_NOTE_BODY_CHARS)
      .refine(
        (value) => value.length <= 600_000 || utf8Encoder.encode(value).byteLength <= MAX_NOTE_BODY_CHARS,
        "Note body exceeds 1.8 MB sync limit",
      ),
    tags: z.array(z.string().max(50)).max(20),
    is_pinned: z.boolean(),
    is_archived: z.boolean(),
    lock_hash: z.string().max(256).nullable().optional(),
    reminder_at: timestampSchema.nullable().optional(),
    folder: z.string().max(60).optional(),
    workspace_id: z.uuid().nullable().optional(),
    deleted_at: timestampSchema.nullable(),
    created_at: timestampSchema,
    updated_at: timestampSchema,
  })
  .strict();

export type RemoteNoteRow = z.infer<typeof remoteNoteSchema>;

export function noteToRemoteRow(note: Note): RemoteNoteRow {
  if (note.userId === null) {
    throw new Error("Remote sync requires an authenticated user");
  }

  return remoteNoteSchema.parse({
    id: note.id,
    user_id: note.userId,
    title: note.title,
    body: note.body,
    tags: [...note.tags],
    is_pinned: note.isPinned,
    is_archived: note.isArchived,
    lock_hash: note.lockHash ?? null,
    reminder_at: note.reminderAt ?? null,
    folder: note.folder ?? "",
    workspace_id: note.lockHash ? null : (note.workspaceId ?? null),
    deleted_at: note.deletedAt,
    created_at: note.createdAt,
    updated_at: note.updatedAt,
  });
}

export function remoteRowToNote(value: unknown, currentUserId?: string): Note {
  const row = remoteNoteSchema.parse(value);
  // Workspace notes owned by others are collaborative (read-write), not read-only shares.
  const shared =
    currentUserId !== undefined && row.user_id !== currentUserId && !row.workspace_id;

  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    body: row.body,
    tags: [...row.tags],
    isPinned: row.is_pinned,
    isArchived: row.is_archived,
    lockHash: row.lock_hash ?? null,
    reminderAt: row.reminder_at ?? null,
    folder: row.folder ?? "",
    workspaceId: row.workspace_id ?? null,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    syncStatus: "synced",
    lastSyncError: undefined,
    shared,
    sharedFor: shared ? (currentUserId ?? null) : null,
    ownerEmail: null,
    shareGroup: null,
  };
}

export function grantedRowToNote(value: unknown, currentUserId?: string): Note {
  const row = z
    .object({
      id: z.uuid(),
      user_id: z.uuid(),
      title: z.string(),
      body: z.string().nullable(),
      tags: z.array(z.string()),
      is_pinned: z.boolean(),
      is_archived: z.boolean(),
      is_locked: z.boolean(),
      reminder_at: timestampSchema.nullable().optional(),
      folder: z.string().optional(),
      workspace_id: z.uuid().nullable().optional(),
      deleted_at: timestampSchema.nullable(),
      created_at: timestampSchema,
      updated_at: timestampSchema,
    })
    .parse(value);

  return {
    id: row.id,
    userId: row.user_id,
    title: row.is_locked ? "" : row.title,
    body: row.is_locked ? "" : (row.body ?? ""),
    tags: [...row.tags],
    isPinned: row.is_pinned,
    isArchived: row.is_archived,
    lockHash: row.is_locked ? "locked" : null,
    reminderAt: row.reminder_at ?? null,
    folder: row.folder ?? "",
    workspaceId: row.workspace_id ?? null,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    syncStatus: "synced",
    lastSyncError: undefined,
    shared: true,
    sharedFor: currentUserId ?? null,
    ownerEmail: null,
    shareGroup: null,
  };
}

export interface ShareMeta {
  ownerEmailByNote: Map<string, string>;
  groupByNote: Map<string, string>;
}

function applyShareMeta(note: Note, meta: ShareMeta): Note {
  if (!note.shared) return note;
  note.ownerEmail = meta.ownerEmailByNote.get(note.id) ?? null;
  note.shareGroup = meta.groupByNote.get(note.id) ?? null;
  return note;
}

function sanitizePulledRow(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  return {
    ...obj,
    ...(typeof obj.title === "string" && obj.title.length > 500
      ? { title: obj.title.slice(0, 500) }
      : {}),
    ...(typeof obj.folder === "string" && obj.folder.length > 60
      ? { folder: obj.folder.slice(0, 60) }
      : {}),
    ...(Array.isArray(obj.tags)
      ? {
          tags: obj.tags
            .slice(0, 20)
            .map((t) => (typeof t === "string" && t.length > 50 ? t.slice(0, 50) : t)),
        }
      : {}),
  };
}

export function combinePulledNotes(
  ownRows: readonly unknown[],
  grantedRows: readonly unknown[],
  currentUserId: string,
  meta: ShareMeta,
): Note[] {
  const ownIds = new Set((ownRows as Array<{ id: string }>).map((row) => row.id));
  const own = (ownRows as readonly unknown[]).map((row) =>
    applyShareMeta(remoteRowToNote(sanitizePulledRow(row), currentUserId), meta),
  );
  const granted = (grantedRows as readonly unknown[])
    .filter((row) => !ownIds.has((row as { id: string }).id))
    .map((row) => applyShareMeta(grantedRowToNote(sanitizePulledRow(row), currentUserId), meta));

  return [...own, ...granted];
}

interface CloudflarePullResponse {
  ownRows: unknown[];
  grantedRows: unknown[];
  shareMeta: {
    owners: Array<{ note_id: string; owner_email: string }>;
    groups: Array<{ note_id: string; group_name: string }>;
  };
}

interface CloudflareDigestResponse {
  notes: Array<{ id: string; updated_at: string }>;
  wsCount?: number;
  inviteCount?: number;
  wsHash?: string;
}

export function createCloudflareSyncAdapter(client: CloudflareTetherClient): SyncAdapter {
  const knownUpdatedAt = new Map<string, string>();
  let knownUserId: string | null = null;
  let hasPulledForUserId: string | null = null;
  let lastPulledWsHash: string | null = null;
  let subGeneration = 0;

  const mapPullResponse = (res: CloudflarePullResponse, userId: string): Note[] => {
    if (!res || !Array.isArray(res.ownRows) || !Array.isArray(res.grantedRows)) {
      throw new Error("Malformed notes pull response");
    }
    const meta: ShareMeta = {
      ownerEmailByNote: new Map(
        (res.shareMeta?.owners ?? []).map((row) => [row.note_id, row.owner_email]),
      ),
      groupByNote: new Map(
        (res.shareMeta?.groups ?? []).map((row) => [row.note_id, row.group_name.slice(0, 60)]),
      ),
    };
    return combinePulledNotes(res.ownRows, res.grantedRows, userId, meta);
  };

  const pullCloudflareNotes = async (userId: string): Promise<Note[]> => {
    const res = await client.request<CloudflarePullResponse>("/api/notes", {
      method: "GET",
    });
    const notes = mapPullResponse(res, userId);
    knownUserId = userId;
    hasPulledForUserId = userId;
    knownUpdatedAt.clear();
    for (const n of notes) {
      knownUpdatedAt.set(n.id, n.updatedAt);
    }
    return notes;
  };

  const pullCloudflareNotesByIds = async (
    userId: string,
    ids: readonly string[],
  ): Promise<Note[]> => {
    if (ids.length === 0) return [];
    const out: Note[] = [];
    const chunkSize = 80;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const res = await client.request<CloudflarePullResponse>(
        `/api/notes?ids=${encodeURIComponent(chunk.join(","))}`,
        { method: "GET" },
      );
      out.push(...mapPullResponse(res, userId));
    }
    return out;
  };

  const extractConflictNote = (err: unknown, note: Note): SyncMutationResult | null => {
    if (
      err instanceof CloudflareRequestError &&
      err.status === 409 &&
      err.payload &&
      typeof err.payload === "object"
    ) {
      const payload = err.payload as { conflict?: unknown; note?: unknown };
      if (payload.conflict === true && payload.note && note.userId) {
        const serverNote = remoteRowToNote(
          sanitizePulledRow(payload.note),
          knownUserId ?? note.userId,
        );
        knownUpdatedAt.set(serverNote.id, serverNote.updatedAt);
        return { note: serverNote, conflict: true };
      }
    }
    return null;
  };

  return {
    managesOwnPolling: true,

    async pull(userId) {
      return pullCloudflareNotes(userId);
    },

    async pullDelta(userId, localVersions): Promise<DeltaPullResult> {
      const knownBefore = new Set(knownUpdatedAt.keys());
      const digest = await client.request<CloudflareDigestResponse>("/api/notes/digest", {
        method: "GET",
      });
      const digestEntries = digest.notes ?? [];
      const allRemoteIds = new Set(digestEntries.map((item) => item.id));
      const wsHashChanged = Boolean(
        digest.wsHash && lastPulledWsHash !== null && digest.wsHash !== lastPulledWsHash,
      );

      if (wsHashChanged || (localVersions.size === 0 && digestEntries.length > 0)) {
        const notes = await pullCloudflareNotes(userId);
        lastPulledWsHash = digest.wsHash ?? lastPulledWsHash;
        return {
          notes,
          allRemoteIds: new Set(notes.map((n) => n.id)),
          partial: false,
        };
      }

      const changedIds: string[] = [];
      for (const item of digestEntries) {
        if (localVersions.get(item.id) !== item.updated_at) {
          changedIds.push(item.id);
        }
      }

      knownUserId = userId;
      hasPulledForUserId = userId;
      lastPulledWsHash = digest.wsHash ?? lastPulledWsHash;

      for (const id of knownBefore) {
        if (knownUpdatedAt.has(id) && !allRemoteIds.has(id)) {
          knownUpdatedAt.delete(id);
        }
      }
      for (const item of digestEntries) {
        knownUpdatedAt.set(item.id, item.updated_at);
      }

      if (changedIds.length === 0) {
        return { notes: [], allRemoteIds, partial: true };
      }

      if (changedIds.length >= digestEntries.length) {
        const notes = await pullCloudflareNotes(userId);
        return {
          notes,
          allRemoteIds: new Set(notes.map((n) => n.id)),
          partial: false,
        };
      }

      const fetched = await pullCloudflareNotesByIds(userId, changedIds);
      for (const n of fetched) {
        knownUpdatedAt.set(n.id, n.updatedAt);
      }
      return { notes: fetched, allRemoteIds, partial: true };
    },

    async upsert(note, options?: SyncMutationOptions) {
      const payload = {
        ...noteToRemoteRow(note),
        ...(options?.baseUpdatedAt !== undefined
          ? { base_updated_at: options.baseUpdatedAt }
          : {}),
        ...(options?.operationId ? { operation_id: options.operationId } : {}),
        ...(options?.priorOperationIds && options.priorOperationIds.length > 0
          ? { prior_operation_ids: [...options.priorOperationIds] }
          : {}),
      };
      try {
        const res = await client.request<{ note?: unknown }>(
          `/api/notes/${encodeURIComponent(note.id)}`,
          {
            method: "PUT",
            body: JSON.stringify(payload),
          },
        );
        if (!res?.note) {
          throw new Error("Server did not return saved note");
        }
        if (note.userId) {
          const saved = remoteRowToNote(res.note, knownUserId ?? note.userId);
          knownUpdatedAt.set(saved.id, saved.updatedAt);
          return saved;
        }
      } catch (err) {
        const conflict = extractConflictNote(err, note);
        if (conflict) return conflict;
        throw err;
      }
    },

    async softDelete(note, options?: SyncMutationOptions) {
      const payload = {
        ...noteToRemoteRow(note),
        ...(options?.baseUpdatedAt !== undefined
          ? { base_updated_at: options.baseUpdatedAt }
          : {}),
        ...(options?.operationId ? { operation_id: options.operationId } : {}),
        ...(options?.priorOperationIds && options.priorOperationIds.length > 0
          ? { prior_operation_ids: [...options.priorOperationIds] }
          : {}),
      };
      try {
        const res = await client.request<{ note?: unknown }>(
          `/api/notes/${encodeURIComponent(note.id)}/soft-delete`,
          {
            method: "PATCH",
            body: JSON.stringify(payload),
          },
        );
        if (res?.note && note.userId) {
          const saved = remoteRowToNote(res.note, knownUserId ?? note.userId);
          knownUpdatedAt.set(saved.id, saved.updatedAt);
          return saved;
        }
      } catch (err) {
        const conflict = extractConflictNote(err, note);
        if (conflict) return conflict;
        throw err;
      }
    },

    async purge(noteId, options) {
      const qs = options?.onlyTrashed ? "?onlyTrashed=1" : "";
      const res = await client.request<{ ok?: boolean; skipped?: string }>(
        `/api/notes/${encodeURIComponent(noteId)}${qs}`,
        { method: "DELETE" },
      );
      if (res?.ok === false || res?.skipped === "not-trashed") {
        return false;
      }
      knownUpdatedAt.delete(noteId);
      return true;
    },

    async subscribe(userId, onRemoteNote, onError, onRemoteDelete, onWorkspaceChange) {
      const myGen = ++subGeneration;
      let stopped = false;
      let inFlight = false;
      let lastWsSignature: string | null = null;
      let consecutiveErrors = 0;

      if (knownUserId !== userId) {
        knownUserId = userId;
        hasPulledForUserId = null;
        knownUpdatedAt.clear();
      }

      try {
        const initial = await client.request<CloudflareDigestResponse>("/api/notes/digest", {
          method: "GET",
        });
        if (!stopped) {
          lastWsSignature =
            initial.wsHash ?? `${initial.wsCount ?? 0}:${initial.inviteCount ?? 0}`;
        }
      } catch {
        // Proceed; first poll will seed or diff state.
      }

      const poll = async () => {
        if (stopped || inFlight) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        inFlight = true;
        try {
          if (hasPulledForUserId !== userId) {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("tether:workspaces-changed"));
            }
            if (onWorkspaceChange) {
              await onWorkspaceChange();
            } else {
              const notes = await pullCloudflareNotes(userId);
              if (stopped) return;
              for (const n of notes) {
                await onRemoteNote(n);
              }
            }
            consecutiveErrors = 0;
            return;
          }

          const knownBefore = new Set(knownUpdatedAt.keys());
          const digest = await client.request<CloudflareDigestResponse>("/api/notes/digest", {
            method: "GET",
          });
          if (stopped) return;
          consecutiveErrors = 0;

          const digestEntries = digest.notes ?? [];
          const digestIds = new Set(digestEntries.map((item) => item.id));
          const changedIds: string[] = [];
          for (const item of digestEntries) {
            if (knownUpdatedAt.get(item.id) !== item.updated_at) {
              changedIds.push(item.id);
            }
          }
          const deletedIds: string[] = [];
          for (const prevId of knownBefore) {
            if (knownUpdatedAt.has(prevId) && !digestIds.has(prevId)) {
              deletedIds.push(prevId);
            }
          }

          if (changedIds.length > 0 || deletedIds.length > 0) {
            if (changedIds.length > 0) {
              const prevKnown = new Map(knownUpdatedAt);
              const fetched =
                changedIds.length >= digestEntries.length
                  ? await pullCloudflareNotes(userId)
                  : await pullCloudflareNotesByIds(userId, changedIds);
              if (stopped) return;
              for (const n of fetched) {
                knownUpdatedAt.set(n.id, n.updatedAt);
                if (prevKnown.get(n.id) !== n.updatedAt) {
                  await onRemoteNote(n);
                }
              }
            }
            for (const delId of deletedIds) {
              knownUpdatedAt.delete(delId);
              await onRemoteDelete?.(delId);
            }
          }

          const nextWsSignature =
            digest.wsHash ?? `${digest.wsCount ?? 0}:${digest.inviteCount ?? 0}`;
          if (lastWsSignature !== null && nextWsSignature !== lastWsSignature) {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("tether:workspaces-changed"));
            }
            void onWorkspaceChange?.();
          }
          lastWsSignature = nextWsSignature;
        } catch (err) {
          consecutiveErrors += 1;
          if (consecutiveErrors >= 3) {
            onError(err);
          }
        } finally {
          inFlight = false;
        }
      };

      const intervalId = globalThis.setInterval(() => {
        void poll();
      }, 30_000);

      return async () => {
        stopped = true;
        globalThis.clearInterval(intervalId);
        if (myGen === subGeneration) {
          knownUpdatedAt.clear();
          knownUserId = null;
          hasPulledForUserId = null;
        }
      };
    },
  };
}
