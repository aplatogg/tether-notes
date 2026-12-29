"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { getNotesDatabase } from "@/lib/db/database";
import { NotesRepository } from "@/lib/db/repository";
import { compareIsoTimestamps } from "@/lib/notes/model";
import { mirrorNotesToLocalDisk } from "@/lib/notes/local-mirror";
import { createDraftNote } from "@/lib/notes/model";
import { selectExpired } from "@/lib/notes/trash";
import type { Note } from "@/lib/notes/types";
import {
  SyncEngine,
  type RemoteEvent,
  type SyncAdapter,
  type SyncEngineState,
} from "@/lib/sync/engine";

const INITIAL_SYNC_STATE: SyncEngineState = {
  phase: "idle",
  pending: 0,
  attempt: 0,
};

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface UseNotesWorkspaceOptions {
  enableMirror?: boolean;
}

export function useNotesWorkspace(
  userId: string | null,
  adapter: SyncAdapter | null,
  options: UseNotesWorkspaceOptions = {},
) {
  const { enableMirror = true } = options;
  const [repository, setRepository] = useState<NotesRepository | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [syncState, setSyncState] =
    useState<SyncEngineState>(INITIAL_SYNC_STATE);
  // Bumped after every completed sync so the notes liveQuery re-reads the
  // table even when rows were last written by another tab (cross-tab writes
  // don't always re-trigger liveQuery).
  const [syncTick, setSyncTick] = useState(0);
  const engineRef = useRef<SyncEngine | null>(null);

  useEffect(() => {
    let active = true;

    queueMicrotask(() => {
      if (!active) return;

      try {
        const database = getNotesDatabase();

        if (!database) {
          setStorageError("IndexedDB is unavailable. Notes cannot be stored in this browser.");
          return;
        }

        setRepository(new NotesRepository(database));
      } catch (error) {
        setStorageError(
          `Local storage could not be opened. Notes are read-only in this tab. ${messageFrom(error)}`,
        );
      }
    });

    return () => {
      active = false;
    };
  }, []);

  const localNotes = useLiveQuery(async () => {
    if (!repository) {
      return undefined;
    }

    try {
      return await repository.list(userId);
    } catch (error) {
      setStorageError(messageFrom(error));
      return [];
    }
  }, [repository, userId, syncTick]);

  // In cloud-sync mode the server is the display source of truth, but the data
  // comes from the sync engine's own pull (no second request) and realtime
  // events are applied in place. Local-only mode keeps using IndexedDB.
  const [serverNotes, setServerNotes] = useState<Note[] | null>(null);

  const applyPulled = useEffectEvent((pulled: Note[], phase?: string, pendingCount?: number) => {
    setServerNotes((current) => {
      const merged = new Map(pulled.map((note) => [note.id, note]));
      // When synced with 0 pending outbox mutations, server snapshot is authoritative
      // (avoids keeping fast-clock local rows stuck on "pending").
      if (!(phase === "synced" && pendingCount === 0)) {
        const failedIds = new Set<string>();
        for (const candidate of [...(current ?? []), ...(localNotes ?? [])]) {
          if (candidate.syncStatus === "synced") continue;
          const remote = merged.get(candidate.id);
          const isErrorRow = phase === "error" && candidate.syncStatus === "error";
          if (
            isErrorRow ||
            !remote ||
            compareIsoTimestamps(candidate.updatedAt, remote.updatedAt) > 0
          ) {
            const prev = merged.get(candidate.id);
            const shouldReplace =
              !prev ||
              (isErrorRow && !failedIds.has(candidate.id)) ||
              compareIsoTimestamps(candidate.updatedAt, prev.updatedAt) >= 0;
            if (shouldReplace) {
              merged.set(candidate.id, candidate);
              if (isErrorRow) failedIds.add(candidate.id);
            }
          }
        }
      }
      return [...merged.values()].sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
    });
  });

  const applyRemoteEvent = useEffectEvent((event: RemoteEvent) => {
    setServerNotes((current) => {
      if (!current) return current;
      if (event.type === "delete") {
        return current.filter((note) => note.id !== event.noteId);
      }
      const rest = current.filter((note) => note.id !== event.note.id);
      return [event.note, ...rest].sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
    });
  });

  // Optimistic patch: the list reflects a local write immediately instead of
  // waiting for the next pull to come back over the network. Plain callbacks
  // (not Effect Events) because user handlers invoke them, and the updater form
  // keeps them correct without subscribing to serverNotes.
  const syncChannelRef = useRef<BroadcastChannel | null>(null);
  const senderIdRef = useRef<string>(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`,
  );

  const broadcastLocalWrite = () => {
    if (!userId || !syncChannelRef.current) return;
    try {
      syncChannelRef.current.postMessage({
        type: "LOCAL_WRITE",
        userId,
        senderId: senderIdRef.current,
      });
    } catch {
      // ignore broadcast errors
    }
  };

  const applyLocalPatch = (note: Note) => {
    setServerNotes((current) => {
      if (!current) return current;
      const rest = current.filter((row) => row.id !== note.id);
      return [...rest, note].sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
    });
    broadcastLocalWrite();
  };

  const applyLocalRemove = (noteId: string) => {
    setServerNotes((current) =>
      current ? current.filter((note) => note.id !== noteId) : current,
    );
    broadcastLocalWrite();
  };

  const notes =
    adapter !== null && userId !== null ? (serverNotes ?? localNotes) : localNotes;

  // Automatic local disk mirror on Windows Desktop (Tauri -> C:\ AppLocalData)
  // and Chromium browsers (Chrome/Edge -> user-selected local backup directory).
  useEffect(() => {
    if (!enableMirror || !notes || notes.length === 0 || typeof window === "undefined") {
      return;
    }
    const timer = window.setTimeout(() => {
      void mirrorNotesToLocalDisk(notes, userId);
    }, 1500);

    return () => window.clearTimeout(timer);
  }, [enableMirror, notes, userId]);

  const pending = useLiveQuery(async () => {
    if (!repository) {
      return 0;
    }

    return (await repository.listOutbox(userId)).length;
  }, [repository, userId], 0);

  const customFoldersKey = userId ? `custom-folders:${userId}` : "custom-folders";

  /** User-created groups that exist even before any note is filed into them. */
  const customFolders = useLiveQuery(async () => {
    if (!repository) {
      return [] as string[];
    }

    return (await repository.getMetadata<string[]>(customFoldersKey)) ?? [];
  }, [repository, customFoldersKey], [] as string[]);

  useEffect(() => {
    if (!repository) {
      return;
    }

    if (!adapter || userId === null) {
      engineRef.current = null;
      return;
    }

    const engine = new SyncEngine(repository, adapter, userId);
    engineRef.current = engine;
    const unsubscribe = engine.subscribe((next) => {
      setSyncState(next);
      if (next.phase === "synced" || next.phase === "error" || next.phase === "local-only") {
        setSyncTick((tick) => tick + 1);
        const pulled = engine.getLastPull();
        if (pulled) applyPulled(pulled, next.phase, next.pending);
      }
    });
    const handleFocus = () => void engine.sync();
    // Realtime arrivals are applied in place; no extra pull needed.
    const offRemote = engine.onRemote((event) => applyRemoteEvent(event));

    window.addEventListener("focus", handleFocus);
    let syncChannel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      syncChannel = new BroadcastChannel("tether-sync");
      syncChannelRef.current = syncChannel;
      syncChannel.onmessage = (
        event: MessageEvent<{ type?: string; userId?: string; senderId?: string }>,
      ) => {
        if (
          event.data?.type === "LOCAL_WRITE" &&
          event.data.userId === userId &&
          event.data.senderId !== senderIdRef.current
        ) {
          void engine.sync();
        }
      };
    }
    void engine.start();

    return () => {
      unsubscribe();
      offRemote();
      window.removeEventListener("focus", handleFocus);
      syncChannelRef.current = null;
      syncChannel?.close();
      engineRef.current = null;
      setServerNotes(null);
      setSyncState(INITIAL_SYNC_STATE);
      void engine.stop();
    };
  }, [adapter, repository, userId]);

  async function withRepository<T>(
    action: (activeRepository: NotesRepository) => Promise<T>,
  ): Promise<T> {
    if (!repository) {
      throw new Error("Local notes are still loading");
    }

    try {
      const result = await action(repository);
      setStorageError(null);
      return result;
    } catch (error) {
      setStorageError(messageFrom(error));
      throw error;
    }
  }

  async function createNote(initial?: Partial<Note>): Promise<Note> {
    const base = createDraftNote({ userId });
    const draft: Note = initial
      ? {
          ...base,
          ...initial,
          id: initial.id ?? base.id,
          userId,
        }
      : base;
    const saved = await withRepository((activeRepository) =>
      activeRepository.localUpsert(draft, userId),
    );
    applyLocalPatch(saved);
    void engineRef.current?.push();
    return saved;
  }

  async function importNote(note: Note, options?: { deferSync?: boolean }): Promise<Note> {
    const saved = await withRepository((activeRepository) =>
      activeRepository.localImport(note, userId),
    );
    applyLocalPatch(saved);
    if (!options?.deferSync) {
      void engineRef.current?.push();
    }
    return saved;
  }

async function saveNote(note: Note, baseUpdatedAt?: string | null): Promise<Note> {
    const saved = await withRepository((activeRepository) =>
      activeRepository.localUpsert(note, userId, baseUpdatedAt),
    );
    applyLocalPatch(saved);
    void engineRef.current?.push();
    return saved;
  }

  async function deleteNote(noteId: string): Promise<Note> {
    const saved = await withRepository((activeRepository) =>
      activeRepository.localSoftDelete(noteId, userId),
    );
    // Trashing keeps the row (it moves to Trash), so patch rather than remove.
    applyLocalPatch(saved);
    void engineRef.current?.push();
    return saved;
  }

  async function restoreNote(noteId: string): Promise<Note> {
    const saved = await withRepository((activeRepository) => activeRepository.restore(noteId, userId));
    applyLocalPatch(saved);
    void engineRef.current?.push();
    return saved;
  }

  /** Updates the recipient-side group label locally (server side goes through an RPC). */
  async function addCustomFolder(name: string): Promise<string[]> {
    const trimmed = name.trim().replace(/\/+/gu, "/").replace(/^\/|\/$/gu, "");
    if (!trimmed) throw new Error("Group name cannot be empty");

    return withRepository(async (activeRepository) => {
      const current = (await activeRepository.getMetadata<string[]>(customFoldersKey)) ?? [];
      if (current.includes(trimmed)) return current;
      const next = [...current, trimmed].sort((left, right) => left.localeCompare(right));
      await activeRepository.setMetadata(customFoldersKey, next);
      return next;
    });
  }

  async function setShareGroup(noteId: string, group: string | null): Promise<Note> {
    const saved = await withRepository((activeRepository) =>
      activeRepository.setLocalShareGroup(noteId, group),
    );
    applyLocalPatch(saved);
    return saved;
  }

  async function deleteForever(noteId: string): Promise<void> {
    await withRepository(async (activeRepository) => {
      if (adapter?.purge) {
        await adapter.purge(noteId);
      }
      await activeRepository.hardDelete(noteId);
    });
    engineRef.current?.evictLocal(noteId);
    // Nothing to re-pull for: the row is gone server-side and locally.
    applyLocalRemove(noteId);
  }

  async function leaveSharedLocal(noteId: string): Promise<void> {
    await withRepository(async (activeRepository) => {
      await activeRepository.hardDelete(noteId);
    });
    engineRef.current?.evictLocal(noteId);
    applyLocalRemove(noteId);
  }

  async function purgeExpiredTrash(): Promise<number> {
    if (!repository) return 0;

    const all = await withRepository((activeRepository) => activeRepository.list(userId));
    const ownNotes = all.filter((n) => !n.shared && (!userId || !n.userId || n.userId === userId));
    const expired = selectExpired(ownNotes);
    let removed = 0;

    for (const note of expired) {
      try {
        if (adapter?.purge) {
          const purged = await adapter.purge(note.id, { onlyTrashed: true });
          if (purged === false) {
            void engineRef.current?.sync();
            continue;
          }
        }
        await repository.hardDelete(note.id);
        engineRef.current?.evictLocal(note.id);
        applyLocalRemove(note.id);
        removed += 1;
      } catch (err) {
        if (err instanceof Error && /not-trashed|409/i.test(err.message)) {
          void engineRef.current?.sync();
        }
        // Keep the note when the remote purge fails so nothing is lost silently.
      }
    }

    return removed;
  }
  async function getNote(noteId: string): Promise<Note | undefined> {
    if (!repository) return undefined;
    return repository.get(noteId);
  }

  return {
    notes,
    customFolders,
    getNote,
    addCustomFolder,
    isLoading: repository === null || notes === undefined,
    storageError,
    syncState:
      !adapter || userId === null
        ? { phase: "local-only", pending, attempt: 0 } satisfies SyncEngineState
        : syncState,
    createNote,
    importNote,
    saveNote,
    deleteNote,
    restoreNote,
    setShareGroup,
    deleteForever,
    leaveSharedLocal,
    purgeExpiredTrash,
    syncNow: () => engineRef.current?.sync() ?? Promise.resolve(),
    retrySync: () => {
      const engine = engineRef.current;
      if (!engine) return Promise.resolve();
      // A dead realtime channel is usually why the user sees the error: rebuild
      // it alongside the pull instead of waiting for the next poll tick.
      void engine.ensureSubscription();
      return engine.sync();
    },
    // View changes are cheap to refresh but frequent, so they share the engine's
    // minimum-pull-interval gate instead of firing a request per click.
    refreshView: () => engineRef.current?.syncSoon() ?? Promise.resolve(),
    clearStorageError: () => setStorageError(null),
  };
}

