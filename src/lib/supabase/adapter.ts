import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { isCloudflareClient, type CloudflareTetherClient } from "@/lib/cloudflare/client";
import type { Note } from "@/lib/notes/types";
import type { SyncAdapter } from "@/lib/sync/engine";

const timestampSchema = z.iso.datetime({ offset: true });

export const MAX_NOTE_BODY_CHARS = 1_800_000;

const remoteNoteSchema = z
  .object({
    id: z.uuid(),
    user_id: z.uuid(),
    title: z.string().max(500),
    body: z.string().max(MAX_NOTE_BODY_CHARS),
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

function throwIfError(error: { message?: string } | null): void {
  if (error) {
    throw new Error(error.message || "Supabase request failed");
  }
}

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

/**
 * Maps a row from the granted_notes() RPC. The server masks body and lock_hash
 * for locked notes; is_locked is carried as a truthy lockHash marker so the UI
 * shows the lock without ever seeing the real hash (shared notes are read-only,
 * so the marker is never written back).
 */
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

/** Fetches owner emails and effective group labels for notes shared with the current user. */
async function fetchShareMeta(client: SupabaseClient): Promise<ShareMeta> {
  const [owners, groups] = await Promise.all([
    client.rpc("my_shared_note_owners"),
    client.rpc("my_shared_note_groups"),
  ]);
  if (owners.error) throw new Error(owners.error.message);
  if (groups.error) throw new Error(groups.error.message);

  return {
    ownerEmailByNote: new Map<string, string>(
      (owners.data ?? []).map((row: { note_id: string; owner_email: string }) => [
        row.note_id,
        row.owner_email,
      ]),
    ),
    groupByNote: new Map<string, string>(
      (groups.data ?? []).map((row: { note_id: string; group_name: string }) => [
        row.note_id,
        row.group_name,
      ]),
    ),
  };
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

/**
 * Combines the two pull sources without duplicates: a note that is visible both
 * via the table (own / workspace) and via granted_notes() must appear once.
 */
export function combinePulledNotes(
  ownRows: readonly unknown[],
  grantedRows: readonly unknown[],
  currentUserId: string,
  meta: ShareMeta,
): Note[] {
  const ownIds = new Set(
    (ownRows as Array<{ id: string }>).map((row) => row.id),
  );
  const own = (ownRows as readonly unknown[]).map((row) =>
    applyShareMeta(remoteRowToNote(sanitizePulledRow(row), currentUserId), meta),
  );
  const granted = (grantedRows as readonly unknown[])
    .filter((row) => !ownIds.has((row as { id: string }).id))
    .map((row) => applyShareMeta(grantedRowToNote(row, currentUserId), meta));

  return [...own, ...granted];
}

const NOTES_PAGE_SIZE = 1000;

type PullPageResult = {
  data: unknown[] | null;
  error: { message?: string } | null;
};

async function pullAllOwnAndWorkspaceRows(client: SupabaseClient): Promise<unknown[]> {
  const columns =
    "id,user_id,title,body,tags,is_pinned,is_archived,lock_hash,reminder_at,folder,workspace_id,deleted_at,created_at,updated_at";
  const allRows: unknown[] = [];
  const seenIds = new Set<string>();
  let cursorUpdatedAt: string | null = null;
  let cursorId: string | null = null;

  for (let page = 0; page < 500; page += 1) {
    const baseQuery = client
      .from("notes")
      .select(columns)
      .order("updated_at", { ascending: true })
      .order("id", { ascending: true }) as unknown as {
      or?: (filters: string) => {
        limit?: (count: number) => Promise<PullPageResult>;
      };
      limit?: (count: number) => Promise<PullPageResult>;
      range?: (start: number, end: number) => Promise<PullPageResult>;
    } & Promise<PullPageResult>;

    let pageRes: PullPageResult;
    let usedKeyset = false;
    if (typeof baseQuery.limit === "function" && (!cursorUpdatedAt || typeof baseQuery.or === "function")) {
      usedKeyset = true;
      if (cursorUpdatedAt && cursorId && typeof baseQuery.or === "function") {
        const filtered = baseQuery.or(
          `updated_at.gt.${cursorUpdatedAt},and(updated_at.eq.${cursorUpdatedAt},id.gt.${cursorId})`,
        );
        pageRes =
          typeof filtered.limit === "function"
            ? await filtered.limit(NOTES_PAGE_SIZE)
            : await (filtered as unknown as Promise<PullPageResult>);
      } else {
        pageRes = await baseQuery.limit(NOTES_PAGE_SIZE);
      }
    } else if (typeof baseQuery.range === "function") {
      const from = page * NOTES_PAGE_SIZE;
      pageRes = await baseQuery.range(from, from + NOTES_PAGE_SIZE - 1);
    } else {
      pageRes = await baseQuery;
    }

    throwIfError(pageRes.error);
    const rows = pageRes.data ?? [];
    if (rows.length === 0) break;

    for (const row of rows) {
      const id = (row as { id?: unknown })?.id;
      if (typeof id === "string") {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      allRows.push(row);
    }

    if (usedKeyset) {
      const last = rows[rows.length - 1] as { updated_at?: unknown; id?: unknown } | undefined;
      const nextTs = typeof last?.updated_at === "string" ? last.updated_at : null;
      const nextId = typeof last?.id === "string" ? last.id : null;
      if (!nextTs || !nextId || (nextTs === cursorUpdatedAt && nextId === cursorId)) {
        break;
      }
      cursorUpdatedAt = nextTs;
      cursorId = nextId;
      if (rows.length < NOTES_PAGE_SIZE) break;
    } else if (typeof baseQuery.range !== "function" || rows.length < NOTES_PAGE_SIZE) {
      break;
    }
  }

  return allRows;
}

async function pullNotes(client: SupabaseClient, userId: string): Promise<Note[]> {
  // Own + workspace notes come from the table (RLS); grant-shared notes come from
  // granted_notes(), which masks locked bodies/lock hashes server-side.
  const [ownRows, grantedRes, meta] = await Promise.all([
    pullAllOwnAndWorkspaceRows(client),
    client.rpc("granted_notes"),
    fetchShareMeta(client),
  ]);

  throwIfError(grantedRes.error);

  return combinePulledNotes(ownRows, grantedRes.data ?? [], userId, meta);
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

function createCloudflareSyncAdapter(client: CloudflareTetherClient): SyncAdapter {
  const knownUpdatedAt = new Map<string, string>();

  const pullCloudflareNotes = async (userId: string): Promise<Note[]> => {
    const res = await client.request<CloudflarePullResponse>("/api/notes", {
      method: "GET",
    });
    const meta: ShareMeta = {
      ownerEmailByNote: new Map(
        (res.shareMeta?.owners ?? []).map((row) => [row.note_id, row.owner_email]),
      ),
      groupByNote: new Map(
        (res.shareMeta?.groups ?? []).map((row) => [row.note_id, row.group_name]),
      ),
    };
    const notes = combinePulledNotes(res.ownRows ?? [], res.grantedRows ?? [], userId, meta);
    knownUpdatedAt.clear();
    for (const n of notes) {
      knownUpdatedAt.set(n.id, n.updatedAt);
    }
    return notes;
  };

  return {
    managesOwnPolling: true,

    async pull(userId) {
      return pullCloudflareNotes(userId);
    },

    async upsert(note) {
      const res = await client.request<{ note?: unknown }>(
        `/api/notes/${encodeURIComponent(note.id)}`,
        {
          method: "PUT",
          body: JSON.stringify(noteToRemoteRow(note)),
        },
      );
      if (res?.note && note.userId) {
        const saved = remoteRowToNote(res.note, note.userId);
        knownUpdatedAt.set(saved.id, saved.updatedAt);
        return saved;
      }
    },

    async softDelete(note) {
      const res = await client.request<{ note?: unknown }>(
        `/api/notes/${encodeURIComponent(note.id)}/soft-delete`,
        {
          method: "PATCH",
          body: JSON.stringify(noteToRemoteRow(note)),
        },
      );
      if (res?.note && note.userId) {
        const saved = remoteRowToNote(res.note, note.userId);
        knownUpdatedAt.set(saved.id, saved.updatedAt);
        return saved;
      }
    },

    async purge(noteId) {
      await client.request(`/api/notes/${encodeURIComponent(noteId)}`, {
        method: "DELETE",
      });
      knownUpdatedAt.delete(noteId);
    },

    async subscribe(userId, onRemoteNote, onError, onRemoteDelete, onWorkspaceChange) {
      let stopped = false;
      let lastWsSignature: string | null = null;
      let consecutiveErrors = 0;
      knownUpdatedAt.clear();

      try {
        const initial = await client.request<CloudflareDigestResponse>("/api/notes/digest", {
          method: "GET",
        });
        if (!stopped) {
          for (const item of initial.notes ?? []) {
            knownUpdatedAt.set(item.id, item.updated_at);
          }
          lastWsSignature =
            initial.wsHash ?? `${initial.wsCount ?? 0}:${initial.inviteCount ?? 0}`;
        }
      } catch {
        // Proceed; first poll will seed state.
      }

      const poll = async () => {
        if (stopped) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        try {
          const digest = await client.request<CloudflareDigestResponse>("/api/notes/digest", {
            method: "GET",
          });
          if (stopped) return;
          consecutiveErrors = 0;

          const digestEntries = digest.notes ?? [];
          const nextIds = new Set<string>();
          const changedIds = new Set<string>();
          for (const item of digestEntries) {
            nextIds.add(item.id);
            if (knownUpdatedAt.get(item.id) !== item.updated_at) {
              changedIds.add(item.id);
            }
          }

          for (const prevId of Array.from(knownUpdatedAt.keys())) {
            if (!nextIds.has(prevId)) {
              knownUpdatedAt.delete(prevId);
              void onRemoteDelete?.(prevId);
            }
          }

          if (changedIds.size > 0) {
            const notes = await pullCloudflareNotes(userId);
            if (stopped) return;
            for (const n of notes) {
              if (changedIds.has(n.id)) {
                await onRemoteNote(n);
              }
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
        }
      };

      const intervalId = globalThis.setInterval(() => {
        void poll();
      }, 30_000);
      const onFocus = () => {
        void poll();
      };
      if (typeof window !== "undefined") {
        window.addEventListener("focus", onFocus);
        window.addEventListener("online", onFocus);
      }

      return async () => {
        stopped = true;
        globalThis.clearInterval(intervalId);
        if (typeof window !== "undefined") {
          window.removeEventListener("focus", onFocus);
          window.removeEventListener("online", onFocus);
        }
      };
    },
  };
}

export function createSupabaseSyncAdapter(client: SupabaseClient): SyncAdapter {
  if (isCloudflareClient(client)) {
    return createCloudflareSyncAdapter(client);
  }
  const write = async (note: Note): Promise<Note | void> => {
    // Ownership guard (the server enforces the same invariant via trigger): a
    // write must never claim a foreign author. Workspace notes carry their real
    // owner in note.userId, so collaborative edits keep the original author.
    if (note.userId === null) {
      throw new Error("Remote sync requires an authenticated user");
    }
    const query = client
      .from("notes")
      .upsert(noteToRemoteRow(note), { onConflict: "id" }) as unknown as {
      select?: (columns: string) => {
        maybeSingle?: () => Promise<{ data: unknown; error: { message?: string } | null }>;
      };
    } & Promise<{ error: { message?: string } | null }>;

    if (typeof query?.select === "function") {
      const selected = query.select(
        "id,user_id,title,body,tags,is_pinned,is_archived,lock_hash,reminder_at,folder,workspace_id,deleted_at,created_at,updated_at",
      );
      if (typeof selected?.maybeSingle === "function") {
        const { data, error } = await selected.maybeSingle();
        throwIfError(error);
        if (data) {
          return remoteRowToNote(data, note.userId);
        }
        return;
      }
    }

    const { error } = await query;
    throwIfError(error);
  };

  const softDeleteOnly = async (note: Note): Promise<Note | void> => {
    if (note.userId === null) {
      throw new Error("Remote sync requires an authenticated user");
    }
    const table = client.from("notes") as unknown as {
      update?: (row: RemoteNoteRow) => {
        eq: (column: string, value: string) => {
          select?: (columns: string) => {
            maybeSingle?: () => Promise<{ data: unknown; error: { message?: string } | null }>;
          };
        } & Promise<{ error: { message?: string } | null }>;
      };
    };
    if (typeof table.update !== "function") {
      return write(note);
    }
    const row = noteToRemoteRow(note);
    const eqQuery = table.update(row).eq("id", note.id);
    if (typeof eqQuery.select === "function") {
      const selected = eqQuery.select(
        "id,user_id,title,body,tags,is_pinned,is_archived,lock_hash,reminder_at,folder,workspace_id,deleted_at,created_at,updated_at",
      );
      if (typeof selected?.maybeSingle === "function") {
        const { data, error } = await selected.maybeSingle();
        throwIfError(error);
        if (data) {
          return remoteRowToNote(data, note.userId);
        }
        return;
      }
    }
    const { error } = await eqQuery;
    throwIfError(error);
  };

  return {
    async pull(userId) {
      return pullNotes(client, userId);
    },

    upsert: write,
    softDelete: softDeleteOnly,

    async purge(noteId) {
      const notesTable = client.from("notes") as unknown as {
        select?: (columns: string) => {
          eq: (column: string, value: string) => {
            maybeSingle?: () => Promise<{
              data: { user_id?: unknown } | null;
              error?: { message?: string } | null;
            }>;
          };
        };
      };
      if (typeof client.auth?.getUser === "function" && typeof notesTable?.select === "function") {
        const { data: authData } = await client.auth.getUser();
        const authUserId = authData?.user?.id;
        const selectQuery = notesTable.select("user_id").eq("id", noteId);
        if (authUserId && typeof selectQuery.maybeSingle === "function") {
          const { data: noteRow, error: lookupError } = await selectQuery.maybeSingle();
          throwIfError(lookupError ?? null);
          if (noteRow === null) {
            // Note was created offline (never pushed) or already purged remotely.
            return;
          }
          if (typeof noteRow.user_id === "string" && noteRow.user_id !== authUserId) {
            throw new Error("Only the owner can permanently delete this note");
          }
        }
      }
      const attachmentsTable = client.from("note_attachments") as unknown as {
        select?: (columns: string) => {
          eq: (
            column: string,
            value: string,
          ) => Promise<{
            data: Array<{ path?: unknown }> | null;
            error?: { message?: string } | null;
          }>;
        };
      };
      if (typeof attachmentsTable?.select === "function" && client.storage) {
        const { data: attachments, error: attError } = await attachmentsTable
          .select("path")
          .eq("note_id", noteId);
        throwIfError(attError ?? null);
        const paths = (attachments ?? [])
          .map((row) => (typeof row.path === "string" ? row.path : ""))
          .filter((path) => path.length > 0);
        if (paths.length > 0) {
          const { error: storageError } = await client.storage
            .from("attachments")
            .remove(paths);
          throwIfError(storageError ?? null);
        }
      }
      // RLS silently deletes 0 rows when the caller is not the owner (workspace
      // members may only trash). Ask for the deleted rows back so a no-op is
      // reported instead of pretending the purge succeeded.
      const { data, error } = await client
        .from("notes")
        .delete()
        .eq("id", noteId)
        .select("id");
      throwIfError(error);
      if (!data || data.length === 0) {
        throw new Error("Only the owner can permanently delete this note");
      }
    },

    subscribe(userId, onRemoteNote, onError, onRemoteDelete, onWorkspaceChange) {
      // No user_id filter: RLS already limits rows to ours plus shared ones.
      const channel = client
        .channel(`notes:${userId}:${globalThis.crypto.randomUUID()}`)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "notes" },
          (payload) => {
            // Hard delete (trash purge on another device): drop the local row.
            if (payload.eventType === "DELETE") {
              const old = payload.old as { id?: unknown } | null;
              if (old && typeof old.id === "string") {
                void onRemoteDelete?.(old.id);
              }
              return;
            }

            if (!payload.new || Object.keys(payload.new).length === 0) {
              return;
            }

            try {
              const note = remoteRowToNote(payload.new, userId);
              if (note.shared) {
                // Enrich shared notes with owner email + group label.
                void fetchShareMeta(client)
                  .then((meta) => onRemoteNote(applyShareMeta(note, meta)))
                  .catch(onError);
              } else {
                void onRemoteNote(note);
              }
            } catch (error) {
              onError(error);
            }
          },
        )
.subscribe((status, error) => {
          // CLOSED covers a channel the server closed (not a local unsubscribe:
          // the engine sets its stopping flag before releasing). Reporting it lets
          // the engine drop the stale handle and rebuild the subscription.
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            onError(error ?? new Error(`Realtime subscription ${status.toLowerCase()}`));
          }
        });

      // Membership/workspace changes can add or remove visible notes: re-pull and re-emit.
      const metaChannel = client
        .channel(`workspace-meta:${userId}:${globalThis.crypto.randomUUID()}`)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "workspace_members" },
          () => {
            if (onWorkspaceChange) {
              void onWorkspaceChange();
              return;
            }
            void pullNotes(client, userId)
              .then((notes) => notes.forEach((note) => void onRemoteNote(note)))
              .catch(onError);
          },
        )
        .subscribe((status, error) => {
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            onError(error ?? new Error(`Workspace subscription ${status.toLowerCase()}`));
          }
        });

      return async () => {
        await client.removeChannel(channel);
        await client.removeChannel(metaChannel);
      };
    },
  };
}




