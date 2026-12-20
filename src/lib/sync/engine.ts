import type { NotesRepository } from "@/lib/db/repository";
import type { Note } from "@/lib/notes/types";

export type SyncPhase =
  | "idle"
  | "local-only"
  | "offline"
  | "syncing"
  | "synced"
  | "error";

export interface SyncEngineState {
  phase: SyncPhase;
  pending: number;
  attempt: number;
  lastSyncedAt?: string;
  error?: string;
}

export interface SyncAdapter {
  /** When true, adapter.subscribe() handles periodic lightweight digest checks. */
  managesOwnPolling?: boolean;
  pull(userId: string): Promise<Note[]>;
  upsert(note: Note): Promise<Note | void>;
  softDelete(note: Note): Promise<Note | void>;
  /** Permanent removal, used by the 30-day trash. */
  purge?(noteId: string, options?: { onlyTrashed?: boolean }): Promise<boolean | void>;
  subscribe?: (
    userId: string,
    onRemoteNote: (note: Note) => void | Promise<void>,
    onError: (error: unknown) => void,
    onRemoteDelete?: (noteId: string) => void | Promise<void>,
    onWorkspaceChange?: () => void | Promise<void>,
  ) => (() => void | Promise<void>) | Promise<() => void | Promise<void>>;
}

export interface SyncEngineOptions {
  maxAttempts?: number;
  retryDelayMs?: (attempt: number) => number;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => string;
  isOnline?: () => boolean;
  /** Monotonic-ish millisecond clock used by the pull throttle (tests inject it). */
  nowMs?: () => number;
  /** Background refresh while started; 0 disables. Default 30s. */
  pollIntervalMs?: number;
  /** `syncSoon()` skips a pull made less than this long ago. Default 5s. */
  minPullIntervalMs?: number;
}

type StateListener = (state: SyncEngineState) => void;

export type RemoteEvent =
  | { type: "note"; note: Note }
  | { type: "delete"; noteId: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class SyncEngine {
  private readonly listeners = new Set<StateListener>();
  private readonly remoteListeners = new Set<(event: RemoteEvent) => void>();
  private lastPull: Note[] | null = null;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: (attempt: number) => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
private readonly now: () => string;
  private readonly nowMs: () => number;
  private readonly isOnline: () => boolean;
  private readonly pollIntervalMs: number;
  private readonly minPullIntervalMs: number;
  private state: SyncEngineState = { phase: "idle", pending: 0, attempt: 0 };
  private syncPromise: Promise<void> | null = null;
  private releaseSubscription: (() => void | Promise<void>) | null = null;
  private subscriptionInFlight: Promise<void> | null = null;
  private stopping = false;
  private stopped = false;
  private active = false;
  private runToken = 0;
  private resyncNeeded = false;
  private pollTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private lastPullAt = 0;
  private evictSeq = 0;
  private evictedAtSeq = new Map<string, number>();

  constructor(
    private readonly repository: NotesRepository,
    private readonly adapter: SyncAdapter | null,
    private readonly userId: string,
    options: SyncEngineOptions = {},
  ) {
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.retryDelayMs =
      options.retryDelayMs ?? ((attempt) => Math.min(4_000, 300 * 3 ** (attempt - 1)));
    this.sleep =
      options.sleep ??
      ((milliseconds) =>
        new Promise((resolve) => globalThis.setTimeout(resolve, milliseconds)));
    this.now = options.now ?? (() => new Date().toISOString());
    this.nowMs = options.nowMs ?? (() => Date.now());
this.isOnline =
      options.isOnline ??
      (() => typeof navigator === "undefined" || navigator.onLine !== false);
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 30_000);
    this.minPullIntervalMs = Math.max(0, options.minPullIntervalMs ?? 5_000);
  }

  getState(): SyncEngineState {
    return { ...this.state };
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  /** Fires whenever a realtime remote note/delete arrives. */
  onRemote(listener: (event: RemoteEvent) => void): () => void {
    this.remoteListeners.add(listener);
    return () => {
      this.remoteListeners.delete(listener);
    };
  }

  /** Rows from the most recent successful pull (null until the first one). */
  getLastPull(): Note[] | null {
    return this.lastPull ? [...this.lastPull] : null;
  }

  /** Immediately evicts a permanently deleted note from cached pull state. */
  evictLocal(noteId: string): void {
    this.evictSeq += 1;
    this.evictedAtSeq.set(noteId, this.evictSeq);
    if (this.lastPull) {
      this.lastPull = this.lastPull.filter((item) => item.id !== noteId);
    }
  }

async start(): Promise<void> {
    this.stopped = false;
    this.active = true;
    const token = ++this.runToken;
    await this.sync();
    if (!this.active || token !== this.runToken || this.stopping) {
      return;
    }

    // Background refresh: realtime channels can silently drop (sleep, NAT
    // timeout, missed WAL slot), leaving a stale list until the next user action.
    this.startPolling();
    this.installConnectionListeners();

    await this.ensureSubscription();
  }

async stop(): Promise<void> {
    this.stopped = true;
    this.active = false;
    this.runToken += 1;
    this.resyncNeeded = false;
    this.stopping = true;
    this.removeConnectionListeners();
    this.stopPolling();
    const release = this.releaseSubscription;
    this.releaseSubscription = null;
    try {
      await release?.();
    } finally {
      this.stopping = false;
    }
  }

  /**
   * Opens the realtime channel if none is live. Idempotent: a live release
   * handle or an in-flight attempt short-circuits, so online events, poll
   * ticks and retries cannot stack duplicate channels.
   */
  async ensureSubscription(): Promise<void> {
    const adapter = this.adapter;
    const subscribe = adapter?.subscribe;
    if (!subscribe || this.releaseSubscription || this.subscriptionInFlight) {
      return;
    }
    if (!this.isOnline()) return;

    const attempt = (async () => {
      let release: (() => void | Promise<void>) | null = null;
      try {
        release = await subscribe(
          this.userId,
          async (note) => {
            const tagged =
              note.workspaceId && note.userId !== this.userId
                ? { ...note, sharedFor: this.userId }
                : note;
            const mergeResult = await this.repository.mergeRemote(tagged);
            if (mergeResult === "applied") {
              if (this.lastPull) {
                const idx = this.lastPull.findIndex((item) => item.id === tagged.id);
                if (idx >= 0) {
                  this.lastPull[idx] = tagged;
                } else {
                  this.lastPull.push(tagged);
                }
              }
              for (const listener of this.remoteListeners) listener({ type: "note", note: tagged });
            }
            await this.refreshPendingState();
          },
          (error) => {
            if (this.stopping || this.stopped) return;
            // A channel that errors or closes is dead: forget its handle and
            // drop it so the next online/poll tick can build a fresh one.
            if (this.releaseSubscription === release) {
              this.releaseSubscription = null;
            }
            if (release) void release();
            this.setState({
              ...this.state,
              phase: "error",
              error: errorMessage(error),
            });
            if (this.adapter?.managesOwnPolling && this.reconnectTimer === null) {
              this.reconnectTimer = globalThis.setTimeout(() => {
                this.reconnectTimer = null;
                if (!this.stopping && !this.stopped && this.active) {
                  void this.ensureSubscription();
                  void this.sync();
                }
              }, 30_000);
            }
          },
          async (noteId) => {
            // A remote hard delete (e.g. trash purge on another device): atomically
            // drop the local row too, unless a local mutation is pending for it.
            const deleted = await this.repository.applyRemoteHardDelete(noteId);
            if (deleted) {
              if (this.lastPull) {
                this.lastPull = this.lastPull.filter((item) => item.id !== noteId);
              }
              for (const listener of this.remoteListeners) listener({ type: "delete", noteId });
            }
            await this.refreshPendingState();
          },
          () => {
            if (this.stopping || !this.active) return;
            void this.sync();
          },
        );
      } catch (error) {
        if (!this.stopping) {
          this.setState({
            ...this.state,
            phase: "error",
            error: errorMessage(error),
          });
        }
        return;
      }

      // stop() or another attempt may have won the race while subscribing.
      if (!this.active || this.stopping || this.releaseSubscription) {
        await release?.();
        return;
      }
      this.releaseSubscription = release;
    })();

    this.subscriptionInFlight = attempt;
    try {
      await attempt;
    } finally {
      if (this.subscriptionInFlight === attempt) this.subscriptionInFlight = null;
    }
  }

  private readonly handleOnline = (): void => {
    if (this.stopping) return;
    void this.ensureSubscription();
    void this.sync();
  };

  private readonly handleOffline = (): void => {
    if (this.stopping) return;
    void this.sync();
  };

  private installConnectionListeners(): void {
    if (typeof window === "undefined") return;
    window.addEventListener("online", this.handleOnline);
    window.addEventListener("offline", this.handleOffline);
  }

  private removeConnectionListeners(): void {
    if (typeof window === "undefined") return;
    window.removeEventListener("online", this.handleOnline);
    window.removeEventListener("offline", this.handleOffline);
  }

  private startPolling(): void {
    if (this.pollIntervalMs <= 0 || this.pollTimer !== null) return;
    if (this.adapter?.managesOwnPolling && this.adapter?.subscribe) return;
    this.pollTimer = globalThis.setInterval(() => {
      // Skip while offline, while hidden (focus/visibility handlers cover the
      // return), or while a sync is already in flight; sync() is idempotent.
      if (!this.isOnline()) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      // A channel that died silently gets rebuilt here without extra requests.
      void this.ensureSubscription();
      void this.sync();
    }, this.pollIntervalMs);
  }

  private stopPolling(): void {
    if (this.reconnectTimer !== null) {
      globalThis.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pollTimer === null) return;
    globalThis.clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  /**
   * Refresh for a view change: pull unless one just happened. Callers are user
   * actions worth a request, but rapid switching must not stampede the API.
   */
  async syncSoon(): Promise<void> {
    if (this.lastPullAt !== 0 && this.nowMs() - this.lastPullAt < this.minPullIntervalMs) {
      return;
    }
    await this.sync();
  }

  async sync(): Promise<void> {
    if (this.syncPromise) {
      this.resyncNeeded = true;
      return this.syncPromise;
    }

    const run = async () => {
      do {
        this.resyncNeeded = false;
        await this.runSync();
      } while (this.resyncNeeded && !this.stopped && !this.stopping);
    };

    this.syncPromise = run().finally(() => {
      this.syncPromise = null;
    });

    return this.syncPromise;
  }

  private async runSync(): Promise<void> {
    const token = this.runToken;
    const isCancelled = () => this.stopped || this.stopping || token !== this.runToken;
    if (isCancelled()) return;
    const pending = (await this.repository.listOutbox(this.userId)).length;
    if (isCancelled()) return;

    if (!this.adapter) {
      this.setState({ phase: "local-only", pending, attempt: 0 });
      return;
    }

    if (!this.isOnline()) {
      this.setState({ phase: "offline", pending, attempt: 0 });
      return;
    }

    let pulled = false;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      this.setState({ phase: "syncing", pending, attempt });

      try {
        if (!pulled) {
          await this.pullRemote(token);
          if (isCancelled()) return;
          pulled = true;
        }
        await this.pushOutbox(token);
        if (isCancelled()) return;
        if (this.active && !this.stopping && !this.releaseSubscription && this.adapter?.subscribe) {
          void this.ensureSubscription();
        }
        const remaining = (await this.repository.listOutbox(this.userId)).length;
        if (isCancelled()) return;
        if (this.resyncNeeded) {
          this.setState({
            phase: "syncing",
            pending: remaining,
            attempt,
          });
          return;
        }
        this.setState({
          phase: "synced",
          pending: remaining,
          attempt,
          lastSyncedAt: this.now(),
        });
        return;
      } catch (error) {
        if (isCancelled()) return;
        const remaining = (await this.repository.listOutbox(this.userId)).length;
        if (isCancelled()) return;
        const message = errorMessage(error);

        if (attempt === this.maxAttempts) {
          this.setState({
            phase: "error",
            pending: remaining,
            attempt,
            error: message,
          });
          return;
        }

        this.setState({
          phase: "syncing",
          pending: remaining,
          attempt,
          error: message,
        });
        await this.sleep(this.retryDelayMs(attempt));
        if (isCancelled()) return;
      }
    }
  }

  private async pullRemote(token = this.runToken): Promise<void> {
    if (!this.adapter || this.stopped || this.stopping || token !== this.runToken) {
      return;
    }

    const pullStartSeq = this.evictSeq;
    const remoteNotes = await this.adapter.pull(this.userId);
    if (this.stopped || this.stopping || token !== this.runToken) {
      return;
    }
    const nonEvicted = remoteNotes.filter((note) => {
      const evictedSeq = this.evictedAtSeq.get(note.id);
      return evictedSeq === undefined || evictedSeq <= pullStartSeq;
    });
    const taggedNotes = nonEvicted.map((note) =>
      note.workspaceId && note.userId !== this.userId
        ? { ...note, sharedFor: this.userId }
        : note,
    );
    this.lastPull = taggedNotes;
    this.lastPullAt = this.nowMs();

    for (const tagged of taggedNotes) {
      if (this.stopped || this.stopping || token !== this.runToken) return;
      // Own notes, grant-shared notes (read-only), and workspace notes (collaborative).
      if (tagged.userId === this.userId || tagged.shared || tagged.workspaceId) {
        await this.repository.mergeRemote(tagged);
      }
    }

    if (this.stopped || this.stopping || token !== this.runToken) return;
    const remoteIds = new Set(nonEvicted.map((note) => note.id));
    await this.repository.claimLegacyWorkspaceOutbox(this.userId, remoteIds);

    if (this.stopped || this.stopping || token !== this.runToken) return;
    // Rows that vanished remotely (hard purge) and aren't pending locally.
    await this.repository.pruneRemoteMissing(this.userId, remoteIds);
  }

  private async pushOutbox(token = this.runToken): Promise<void> {
    if (!this.adapter) {
      return;
    }

    const mutations = await this.repository.listOutbox(this.userId);
    let firstError: unknown;

    for (const mutation of mutations) {
      if (this.stopped || this.stopping || token !== this.runToken) return;
      try {
        const serverNote =
          mutation.kind === "delete"
            ? await this.adapter.softDelete(mutation.payload)
            : await this.adapter.upsert(mutation.payload);

        const taggedServerNote =
          serverNote && serverNote.workspaceId && serverNote.userId !== this.userId
            ? { ...serverNote, sharedFor: this.userId }
            : serverNote;

        const completion = await this.repository.completeMutation(
          mutation.noteId,
          mutation.operationId,
          taggedServerNote ?? undefined,
        );

        if (completion === "applied-server" && taggedServerNote) {
          for (const listener of this.remoteListeners) {
            listener({ type: "note", note: taggedServerNote });
          }
        }

        const syncedNote = await this.repository.get(mutation.noteId);
        if (syncedNote && this.lastPull) {
          const index = this.lastPull.findIndex((item) => item.id === syncedNote.id);
          if (index >= 0) {
            this.lastPull[index] = syncedNote;
          } else {
            this.lastPull.push(syncedNote);
          }
        }
      } catch (error) {
        if (this.stopped || this.stopping || token !== this.runToken) return;
        const detail = errorMessage(error);
        const isWorkspaceOrRlsRejection =
          /row-level security|must be a workspace member|not a member of target workspace|you cannot edit this note|you cannot delete this note|cannot reassign note author|cannot create note for another user|only the note owner can lock or move|foreign key constraint|note owner must be|note ownership is immutable/i.test(
            detail,
          );
        if (isWorkspaceOrRlsRejection && mutation.payload.workspaceId) {
          if (mutation.payload.userId === this.userId) {
            // Workspace was deleted or user left it: rescue own note as personal.
            try {
              const prevMs = Date.parse(mutation.payload.updatedAt);
              const bumpedMs = Math.max(Date.now(), Number.isFinite(prevMs) ? prevMs + 1 : Date.now());
              const rescuedPayload: Note = {
                ...mutation.payload,
                workspaceId: null,
                updatedAt: new Date(bumpedMs).toISOString(),
              };
              const serverNote =
                mutation.kind === "delete"
                  ? await this.adapter.softDelete(rescuedPayload)
                  : await this.adapter.upsert(rescuedPayload);
              const rescueCompletion = await this.repository.completeMutation(
                mutation.noteId,
                mutation.operationId,
                serverNote ?? undefined,
              );
              if (rescueCompletion !== "skipped" && serverNote) {
                if (this.lastPull) {
                  const idx = this.lastPull.findIndex((item) => item.id === serverNote.id);
                  if (idx >= 0) {
                    this.lastPull[idx] = serverNote;
                  } else {
                    this.lastPull.push(serverNote);
                  }
                }
                for (const listener of this.remoteListeners) {
                  listener({ type: "note", note: serverNote });
                }
              }
              continue;
            } catch {
              // Fall through to normal failure recording
            }
          } else {
            // Foreign workspace note we no longer have membership to edit: evict dead mutation so sync doesn't wedge forever.
            await this.repository.hardDelete(mutation.noteId);
            this.evictLocal(mutation.noteId);
            for (const listener of this.remoteListeners) {
              listener({ type: "delete", noteId: mutation.noteId });
            }
            continue;
          }
        }
        const title = (mutation.payload.title || "Untitled").trim().slice(0, 48);
        const labeled = new Error(`"${title}": ${detail}`);
        firstError ??= labeled;
        await this.repository.markMutationFailed(
          mutation.noteId,
          mutation.operationId,
          error,
        );
      }
    }

    if (firstError !== undefined) {
      throw firstError;
    }
  }

  private async refreshPendingState(): Promise<void> {
    const pending = (await this.repository.listOutbox(this.userId)).length;
    if (pending === this.state.pending) return;
    this.setState({ ...this.state, pending });
  }

  private setState(state: SyncEngineState): void {
    this.state = state;
    const snapshot = this.getState();
    this.listeners.forEach((listener) => listener(snapshot));
  }
}


