"use client";

import {
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import type { CloudflareSession, CloudflareTetherClient } from "@/lib/cloudflare/client";
import {
  Archive,
  Bell,
  Briefcase,
  Check,
  CircleAlert,
  Database,
  Download,
  FileText,
  Folder,
  LoaderCircle,
  Lock,
  LogOut,
  Menu,
  Monitor,
  Moon,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  Search,
  Sun,
  Tags,
  Trash2,
  Upload,
  UserRound,
  UsersRound,
  WifiOff,
  X,
} from "lucide-react";
import { AuthPanel } from "@/components/auth/auth-panel";
import { AdminUsersModal } from "@/components/app/admin-users-modal";
import { CommandPalette, type ThemeMode } from "@/components/app/command-palette";
import { applyDocumentTheme } from "@/components/pwa/theme-sync";
import { NoteEditor } from "@/components/notes/note-editor";
import { NoteList } from "@/components/notes/note-list";
import { displayTitle } from "@/lib/notes/model";
import {
  clearBackupDirectory,
  clearLocalDesktopBackups,
  getSavedBackupDirectoryHandle,
  isTauriDesktop,
  pickBackupDirectory,
  supportsDirectoryPicker,
} from "@/lib/notes/local-mirror";
import { clearAiConfig } from "@/lib/ai/summary";
import { clearPlainTextCache } from "@/lib/notes/rich";
import { installDesktopClipboardBridge } from "@/lib/notes/clipboard";
import {
  DEFAULT_GROUP,
  collectFolders,
  collectShareGroups,
  filterNotes,
  folderDepth,
  folderLabel,
  folderTreeCounts,
  mergeFolders,
  normalizeTags,
  sortNotes,
} from "@/lib/notes/model";
import {
  UUID_RE,
  downloadText,
  exportNotesJson,
  parseImportFileContent,
} from "@/lib/notes/export";
import {
  dueReminders,
  ensureNotificationPermission,
  loadFiredReminders,
  notifyDue,
  reconcileFiredReminders,
  reminderKey,
  saveFiredReminders,
} from "@/lib/notes/reminder";
import { useNotesWorkspace } from "@/hooks/use-notes-workspace";
import { tagColor } from "@/lib/notes/tags";
import type { Note, NoteScope, NoteSortMode } from "@/lib/notes/types";
import { createCloudflareSyncAdapter } from "@/lib/cloudflare/adapter";
import { getCloudflareBrowserClient } from "@/lib/cloudflare/client";
import { getNotesDatabase } from "@/lib/db/database";
import { NotesRepository } from "@/lib/db/repository";
import { setSharedNoteGroup, setShareAutogroup } from "@/lib/cloudflare/sharing";
import {
  acceptWorkspaceInvite,
  clearCachedWorkspaces,
  createWorkspace,
  declineWorkspaceInvite,
  deleteWorkspace,
  inviteWorkspaceMember,
  leaveWorkspace,
  listMyInvites,
  listMyWorkspaces,
  listWorkspaceMembers,
  mergeDisplayWorkspaces,
  readCachedWorkspaces,
  removeWorkspaceMember,
  renameWorkspace,
  writeCachedWorkspaces,
  type Workspace,
  type WorkspaceInvite,
  type WorkspaceMember,
} from "@/lib/cloudflare/workspaces";
import type { SyncAdapter, SyncEngineState } from "@/lib/sync/engine";

function Brand() {
  return (
    <div className="brand-lockup">
      <span className="brand-mark" aria-hidden="true">
        <span />
        <span />
      </span>
      <span>Tether Notes</span>
    </div>
  );
}

function AppLoading() {
  return (
    <main className="app-loading" aria-busy="true">
      <Brand />
      <div className="loading-line" />
      <p>Opening your notes…</p>
    </main>
  );
}

interface SyncIndicatorProps {
  state: SyncEngineState;
  onRetry: () => void;
}

function SyncIndicator({ state, onRetry }: SyncIndicatorProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const content = {
    idle: { icon: Database, label: "Starting local storage" },
    "local-only": { icon: Database, label: "Local only" },
    offline: { icon: WifiOff, label: "Offline" },
    syncing: { icon: LoaderCircle, label: "Syncing" },
    synced: {
      icon: Check,
      label: state.pending > 0 ? `${state.pending} waiting` : "Synced",
    },
    error: { icon: CircleAlert, label: "Sync error" },
  }[state.phase];
  const Icon = content.icon;
  const hasError = state.phase === "error" && Boolean(state.error);

  return (
    <div
      className={`sync-indicator sync-${state.phase}`}
      role="status"
      aria-live="polite"
      title={hasError ? state.error : undefined}
    >
      <Icon className={state.phase === "syncing" ? "spin" : undefined} aria-hidden="true" />
      {hasError ? (
        <button
          type="button"
          className="sync-error-trigger"
          onClick={() => setDetailsOpen((prev) => !prev)}
          aria-expanded={detailsOpen}
        >
          {content.label}
        </button>
      ) : (
        <span className="sync-label">{content.label}</span>
      )}
      {state.phase === "error" ? (
        <button type="button" onClick={onRetry}>Retry</button>
      ) : null}
      {hasError && detailsOpen ? (
        <div className="sync-error-popover" role="alert">
          {state.error}
        </div>
      ) : null}
    </div>
  );
}

interface WorkspaceProps {
  userId: string | null;
  email: string | null;
  isSiteOwner?: boolean;
  adapter: SyncAdapter | null;
  client: CloudflareTetherClient | null;
  onSignOut?: () => Promise<void>;
  onDeleteAccount?: (password: string) => Promise<void>;
  onSignIn?: () => void;
  bootWarning?: string | null;
}

function NotesWorkspace({
  userId,
  email,
  isSiteOwner = false,
  adapter,
  client,
  onSignOut,
  onDeleteAccount,
  onSignIn,
  bootWarning,
}: WorkspaceProps) {
  const workspace = useNotesWorkspace(userId, adapter);
  const [warningDismissed, setWarningDismissed] = useState(false);
  const [scope, setScope] = useState<NoteScope>("all");
  const [sortMode, setSortMode] = useState<NoteSortMode>("updated");
  const [query, setQuery] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [selectedShareGroup, setSelectedShareGroup] = useState<string | null>(null);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupError, setNewGroupError] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>(() => readCachedWorkspaces(userId));
  const wsRetryTimerRef = useRef<number | null>(null);
  const lastSyncedWsRefreshRef = useRef(0);
  const [invites, setInvites] = useState<WorkspaceInvite[]>([]);
  // null = every note (All notes), "personal" = notes outside any workspace,
  // a workspace id = that workspace. These were one null before, which mixed
  // personal and workspace rows together.
  const [selectedWorkspace, setSelectedWorkspace] = useState<
    string | "personal" | null
  >(null);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [membersDialog, setMembersDialog] = useState<Workspace | null>(null);
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);
  const [membersBusy, setMembersBusy] = useState(false);
  const [confirmDeleteWs, setConfirmDeleteWs] = useState(false);
  const [confirmDeleteRow, setConfirmDeleteRow] = useState<string | null>(null);
  const [editingWs, setEditingWs] = useState<{ id: string; name: string } | null>(null);
  const [wsMenu, setWsMenu] = useState<{
    ws: Workspace;
    top: number;
    left: number;
  } | null>(null);

  // The sidebar section scrolls (`overflow-y: auto`), which clips any absolutely
  // positioned child — the menu used to be cut off by the box above. Rendering it
  // through a portal at viewport coordinates keeps it a real popup; scrolling or
  // resizing closes it so it can never float away from its trigger.
  useEffect(() => {
    if (wsMenu === null) return;
    const close = () => setWsMenu(null);
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".workspace-menu, .workspace-menu-trigger")) return;
      setWsMenu(null);
      setConfirmDeleteRow(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [wsMenu]);
  const [showCalendar, setShowCalendar] = useState(false);
  const [calendarDay, setCalendarDay] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [backupFolderName, setBackupFolderName] = useState<string | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void getSavedBackupDirectoryHandle().then((handle) => {
      if (handle?.name) setBackupFolderName(handle.name);
    });
  }, []);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Note | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const isDirtyRef = useRef(false);
  const setDirtyState = (next: boolean) => {
    isDirtyRef.current = next;
    setIsDirty(next);
  };
  const [mobilePane, setMobilePane] = useState<"list" | "editor">("list");
  const [navOpen, setNavOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [changePwOpen, setChangePwOpen] = useState(false);
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [changePwError, setChangePwError] = useState<string | null>(null);
  const [changePwSuccess, setChangePwSuccess] = useState<string | null>(null);
  const [changePwBusy, setChangePwBusy] = useState(false);
  const [deleteAcctOpen, setDeleteAcctOpen] = useState(false);
  const [deleteAcctConfirm, setDeleteAcctConfirm] = useState("");
  const [deleteAcctPw, setDeleteAcctPw] = useState("");
  const [deleteAcctError, setDeleteAcctError] = useState<string | null>(null);
  const [adminUsersOpen, setAdminUsersOpen] = useState(false);
  const [creatingWorkspaceBusy, setCreatingWorkspaceBusy] = useState(false);
  const membersDialogTargetRef = useRef<string | null>(null);

  const closeChangePwDialog = () => {
    setChangePwOpen(false);
    setCurrentPw("");
    setNewPw("");
    setConfirmPw("");
    setChangePwError(null);
    setChangePwSuccess(null);
  };

  const closeDeleteAcctDialog = () => {
    setDeleteAcctOpen(false);
    setDeleteAcctConfirm("");
    setDeleteAcctPw("");
    setDeleteAcctError(null);
  };
  const [settingPinOpen, setSettingPinOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    try {
      const saved = globalThis.localStorage?.getItem("tether-theme");
      if (saved === "light" || saved === "dark" || saved === "system") return saved;
    } catch {
      // default to system
    }
    return "system";
  });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const accountControlRef = useRef<HTMLDivElement>(null);
  const draftRevision = useRef(0);
  const autosaveTimerRef = useRef<number | null>(null);
  const lastFlushedRevisionRef = useRef(-1);
  const selectedIdRef = useRef<string | null>(selectedId);
  const activeDraftRef = useRef<Note | null>(null);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  // Keep mobile viewport height synced with the visualViewport so iOS/Android
  // virtual keyboards don't push the floating toolbar or editor cursor off-screen.
  useEffect(() => {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    if (!vv) return;
    const syncViewportHeight = () => {
      if (window.innerWidth <= 820) {
        document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
      } else {
        document.documentElement.style.removeProperty("--vvh");
      }
    };
    syncViewportHeight();
    vv.addEventListener("resize", syncViewportHeight);
    vv.addEventListener("scroll", syncViewportHeight);
    window.addEventListener("resize", syncViewportHeight);
    return () => {
      vv.removeEventListener("resize", syncViewportHeight);
      vv.removeEventListener("scroll", syncViewportHeight);
      window.removeEventListener("resize", syncViewportHeight);
      document.documentElement.style.removeProperty("--vvh");
    };
  }, []);

  useEffect(() => {
    if (!accountOpen) return;
    const close = (event: MouseEvent) => {
      if (!accountControlRef.current?.contains(event.target as Node)) {
        setAccountOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [accountOpen]);

  useEffect(() => {
    applyDocumentTheme(themeMode);
    try {
      globalThis.localStorage?.setItem("tether-theme", themeMode);
    } catch {
      // ignore storage errors
    }

    if (themeMode !== "system" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => applyDocumentTheme("system");
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, [themeMode]);

  function cycleTheme() {
    setThemeMode((current) =>
      current === "light" ? "dark" : current === "dark" ? "system" : "light",
    );
  }

  const storedSelected = workspace.notes?.find((note) => note.id === selectedId);
  const candidateDraft = isDirty
    ? draft
    : workspace.notes !== undefined && !workspace.isLoading
      ? (storedSelected ?? (draft?.id === selectedId && draft.syncStatus !== "synced" ? draft : null))
      : (storedSelected ?? draft);
  // Trashed notes stay selectable so the editor can offer restore / delete forever.
  const activeDraft = candidateDraft;

  useEffect(() => {
    activeDraftRef.current = activeDraft;
  }, [activeDraft]);

  useEffect(() => {
    if (
      selectedId !== null &&
      !isDirty &&
      workspace.notes !== undefined &&
      !workspace.isLoading &&
      !storedSelected &&
      draft?.syncStatus === "synced"
    ) {
      draftRevision.current += 1;
      selectedIdRef.current = null;
      activeDraftRef.current = null;
      queueMicrotask(() => {
        setSelectedId(null);
        setDraft(null);
        setDirtyState(false);
        setMobilePane("list");
      });
    }
  }, [selectedId, isDirty, workspace.notes, workspace.isLoading, storedSelected, draft?.syncStatus]);

  const notesWithDraft = useMemo(() => {
    const notes = workspace.notes ?? [];
    return notes.map((note) => (activeDraft?.id === note.id ? activeDraft : note));
  }, [activeDraft, workspace.notes]);

  const folders = useMemo(
    () => mergeFolders(collectFolders(notesWithDraft), workspace.customFolders ?? []),
    [notesWithDraft, workspace.customFolders],
  );

  // Default view: the user's own "General" group, but only when it actually has
  // personal notes (workspace notes don't count), unless the user cleared it.
  const [folderCleared, setFolderCleared] = useState(false);
  const hasPersonalDefaultGroup = useMemo(
    () =>
      notesWithDraft.some(
        (note) =>
          !note.shared &&
          !note.workspaceId &&
          note.deletedAt === null &&
          (note.folder ?? "").trim() === DEFAULT_GROUP,
      ),
    [notesWithDraft],
  );
  const effectiveFolder =
    selectedFolder ??
    (folderCleared || scope !== "all" || !hasPersonalDefaultGroup ? null : DEFAULT_GROUP);

  const calendarScopedNotes = useMemo(
    () =>
      filterNotes(notesWithDraft, {
        scope,
        query,
        tag: selectedTag ?? undefined,
        folder: effectiveFolder ?? undefined,
        shareGroup: scope === "shared" ? (selectedShareGroup ?? undefined) : undefined,
        workspace:
          selectedWorkspace === "personal"
            ? null
            : (selectedWorkspace ?? undefined),
      }),
    [notesWithDraft, query, scope, selectedTag, effectiveFolder, selectedShareGroup, selectedWorkspace],
  );

  const filteredNotes = useMemo(
    () =>
      sortNotes(
        filterNotes(notesWithDraft, {
          scope,
          query,
          tag: selectedTag ?? undefined,
          folder: effectiveFolder ?? undefined,
          day: calendarDay ?? undefined,
          shareGroup: scope === "shared" ? (selectedShareGroup ?? undefined) : undefined,
          // "personal" means notes outside any workspace; null means no filter.
          workspace:
            selectedWorkspace === "personal"
              ? null
              : (selectedWorkspace ?? undefined),
        }),
        sortMode,
      ),
    [
      notesWithDraft,
      query,
      scope,
      sortMode,
      selectedTag,
      effectiveFolder,
      calendarDay,
      selectedShareGroup,
      selectedWorkspace,
    ],
  );

  const displayedWorkspaces = useMemo(
    () => mergeDisplayWorkspaces(workspaces, notesWithDraft),
    [workspaces, notesWithDraft],
  );

  const workspaceCounts = useMemo(() => {
    const totals = new Map<string, number>();
    displayedWorkspaces.forEach((ws) => {
      totals.set(
        ws.id,
        filterNotes(notesWithDraft, { scope: "all", workspace: ws.id }).length,
      );
    });
    return totals;
  }, [notesWithDraft, displayedWorkspaces]);

  const personalCount = useMemo(
    () => filterNotes(notesWithDraft, { scope: "all", workspace: null }).length,
    [notesWithDraft],
  );

  async function refreshWorkspaces() {
    if (!client) return;
    const [wsRes, inviteRes] = await Promise.allSettled([
      listMyWorkspaces(client),
      listMyInvites(client),
    ]);
    if (wsRes.status === "fulfilled") {
      if (wsRetryTimerRef.current !== null) {
        window.clearTimeout(wsRetryTimerRef.current);
        wsRetryTimerRef.current = null;
      }
      setWorkspaces(wsRes.value);
      writeCachedWorkspaces(userId, wsRes.value);
      if (
        selectedWorkspace &&
        selectedWorkspace !== "personal" &&
        !wsRes.value.some((ws) => ws.id === selectedWorkspace)
      ) {
        setSelectedWorkspace(null);
      }
    } else if (wsRetryTimerRef.current === null && typeof window !== "undefined") {
      wsRetryTimerRef.current = window.setTimeout(() => {
        wsRetryTimerRef.current = null;
        void refreshWorkspaces();
      }, 3500);
    }
    if (inviteRes.status === "fulfilled") {
      setInvites(inviteRes.value);
    }
  }

  useEffect(() => {
    if (!client || !userId) return;
    const timer = window.setTimeout(() => void refreshWorkspaces(), 0);
    const handleRecover = () => void refreshWorkspaces();
    window.addEventListener("focus", handleRecover);
    window.addEventListener("online", handleRecover);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", handleRecover);
      window.removeEventListener("online", handleRecover);
      if (wsRetryTimerRef.current !== null) {
        window.clearTimeout(wsRetryTimerRef.current);
        wsRetryTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, userId]);

  useEffect(() => {
    if (!client || !userId) return;
    if (workspace.syncState.phase !== "synced") return;
    if (!displayedWorkspaces.some((ws) => ws.isFallback)) return;
    const nowMs = Date.now();
    if (nowMs - lastSyncedWsRefreshRef.current < 5000) return;
    lastSyncedWsRefreshRef.current = nowMs;
    const timer = window.setTimeout(() => void refreshWorkspaces(), 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, userId, workspace.syncState.phase, displayedWorkspaces]);

  // Live-refresh the workspace list + invite inbox when our membership rows change.
  useEffect(() => {
    if (!client || !userId) return;
    const onWsChanged = () => void refreshWorkspaces();
    window.addEventListener("tether:workspaces-changed", onWsChanged);
    return () => {
      window.removeEventListener("tether:workspaces-changed", onWsChanged);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, userId]);

  async function handleAcceptInvite(invite: WorkspaceInvite) {
    if (!client) return;
    setWorkspaceError(null);
    try {
      await acceptWorkspaceInvite(client, invite.workspaceId);
      await refreshWorkspaces();
      handleWorkspaceSelect(invite.workspaceId);
      void workspace.retrySync();
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleDeclineInvite(invite: WorkspaceInvite) {
    if (!client) return;
    setWorkspaceError(null);
    try {
      await declineWorkspaceInvite(client, invite.workspaceId);
      await refreshWorkspaces();
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : String(error));
    }
  }

  const shareGroups = useMemo(() => collectShareGroups(notesWithDraft), [notesWithDraft]);

  const shareGroupCounts = useMemo(() => {
    const totals = new Map<string, number>();
    notesWithDraft.forEach((note) => {
      if (!note.shared || note.deletedAt !== null) return;
      const group = (note.shareGroup ?? "").trim();
      if (group) totals.set(group, (totals.get(group) ?? 0) + 1);
    });
    return totals;
  }, [notesWithDraft]);

  const folderCounts = useMemo(() => folderTreeCounts(notesWithDraft), [notesWithDraft]);

  const counts = useMemo(
    () => ({
      all: filterNotes(notesWithDraft, { scope: "all" }).length,
      pinned: filterNotes(notesWithDraft, { scope: "pinned" }).length,
      archived: filterNotes(notesWithDraft, { scope: "archived" }).length,
      shared: filterNotes(notesWithDraft, { scope: "shared" }).length,
      trash: filterNotes(notesWithDraft, { scope: "trash" }).length,
    }),
    [notesWithDraft],
  );

  const tags = useMemo(() => {
    const totals = new Map<string, number>();

    notesWithDraft.forEach((note) => {
      if (note.deletedAt !== null) return;
      if (scope === "shared" ? !note.shared : Boolean(note.shared)) return;
      note.tags.forEach((tag) => totals.set(tag, (totals.get(tag) ?? 0) + 1));
    });

    return [...totals.entries()].sort(([left], [right]) => left.localeCompare(right));
  }, [notesWithDraft, scope]);

  async function persistDraft(candidate: Note, revision: number) {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    try {
      const saved = await workspace.saveNote(
        {
          ...candidate,
          tags: normalizeTags(candidate.tags),
        },
        candidate.updatedAt,
      );
      lastFlushedRevisionRef.current = revision;

      if (draftRevision.current === revision && selectedIdRef.current === saved.id) {
        activeDraftRef.current = saved;
        setDraft(saved);
        setDirtyState(false);
      } else if (selectedIdRef.current === saved.id) {
        if (activeDraftRef.current?.id === saved.id) {
          activeDraftRef.current = {
            ...activeDraftRef.current,
            updatedAt: saved.updatedAt,
            syncStatus: saved.syncStatus,
          };
        }
        setDraft((current) =>
          current && current.id === saved.id
            ? { ...current, updatedAt: saved.updatedAt, syncStatus: saved.syncStatus }
            : current,
        );
      }
    } catch {
      // The workspace exposes the storage error without discarding editor state.
    }
  }

  const lastFlushPromiseRef = useRef<Promise<void>>(Promise.resolve());
  const confirmingDeleteRef = useRef(false);
  const skipFlushOnUnmountRef = useRef(false);

  const persistAutosave = useEffectEvent((candidate: Note, revision: number) => {
    if (confirmingDeleteRef.current) return;
    void persistDraft(candidate, revision);
  });

  useEffect(() => {
    if (!draft || !isDirty || settingPinOpen) {
      return;
    }

    const candidate = draft;
    const revision = draftRevision.current;
    const timeout = window.setTimeout(() => {
      autosaveTimerRef.current = null;
      persistAutosave(candidate, revision);
    }, 500);
    autosaveTimerRef.current = timeout;
    return () => {
      window.clearTimeout(timeout);
      if (autosaveTimerRef.current === timeout) {
        autosaveTimerRef.current = null;
      }
    };
  }, [draft, isDirty, settingPinOpen]);

  async function flushCurrentDraft(): Promise<void> {
    const currentDraft = activeDraftRef.current;
    if (!currentDraft || !isDirtyRef.current) return;
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    const revision = draftRevision.current;
    if (lastFlushedRevisionRef.current === revision) return;
    const promise = persistDraft(currentDraft, revision);
    lastFlushPromiseRef.current = promise;
    await promise;
  }

  const flushOnUnload = useEffectEvent(() => {
    if (skipFlushOnUnmountRef.current) return;
    if (client && !client.auth.hasActiveSession()) return;
    void flushCurrentDraft();
  });

  const warnOnBeforeUnload = useEffectEvent((event: BeforeUnloadEvent) => {
    void flushCurrentDraft();
    if (isDirtyRef.current) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushOnUnload();
    };
    window.addEventListener("pagehide", flushOnUnload);
    window.addEventListener("beforeunload", warnOnBeforeUnload);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      flushOnUnload();
      window.removeEventListener("pagehide", flushOnUnload);
      window.removeEventListener("beforeunload", warnOnBeforeUnload);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  async function handleCreate() {
    await flushCurrentDraft();

    try {
      // Inherit the active group/tag/workspace/pinned context in a single write
      // so the new note stays visible in the current list without double-upserting.
      const changes: Partial<Note> = {
        folder: selectedFolder || DEFAULT_GROUP,
      };
      if (selectedWorkspace && selectedWorkspace !== "personal") {
        changes.workspaceId = selectedWorkspace;
      }
      if (selectedTag) {
        changes.tags = normalizeTags([selectedTag]);
      }
      if (scope === "pinned") {
        changes.isPinned = true;
      }
      if (scope === "trash" || scope === "archived" || scope === "shared") {
        setScope("all");
        setSelectedShareGroup(null);
      }
      if (query) setQuery("");
      if (calendarDay) setCalendarDay(null);

      const note = await workspace.createNote(changes);
      draftRevision.current += 1;
      selectedIdRef.current = note.id;
      activeDraftRef.current = note;
      setSelectedId(note.id);
      setDraft(note);
      setDirtyState(false);
      setMobilePane("editor");
    } catch {
      // The workspace exposes the storage error.
    }
  }

  function handleSelect(note: Note) {
    if (note.id === selectedIdRef.current) {
      setMobilePane("editor");
      return;
    }
    void flushCurrentDraft();
    draftRevision.current += 1;

    selectedIdRef.current = note.id;
    activeDraftRef.current = note;
    setSelectedId(note.id);
    setDraft(note);
    setDirtyState(false);
    setMobilePane("editor");
  }

  function handleDraftChange(changes: Partial<Note>) {
    draftRevision.current += 1;
    const base = activeDraftRef.current;
    const next = base ? { ...base, ...changes } : null;
    activeDraftRef.current = next;
    setDraft(next);
    setDirtyState(true);
  }

  async function persistImmediate(candidate: Note) {
    draftRevision.current += 1;
    const revision = draftRevision.current;
    activeDraftRef.current = candidate;
    setDraft(candidate);
    setDirtyState(true);
    await persistDraft(candidate, revision);
  }

  function handleTogglePin() {
    const current = activeDraftRef.current;
    if (current) {
      void persistImmediate({ ...current, isPinned: !current.isPinned });
    }
  }

  const handleTauriClose = useEffectEvent(async () => {
    await Promise.race([
      flushCurrentDraft().catch(() => {}),
      new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
    ]);
  });

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void (async () => {
      try {
        const [{ listen }, { invoke }] = await Promise.all([
          import("@tauri-apps/api/event"),
          import("@tauri-apps/api/core"),
        ]);
        const fn = await listen("tether://request-close", async () => {
          await handleTauriClose();
          await invoke("confirm_exit").catch(() => {});
        });
        if (cancelled) {
          fn();
          return;
        }
        unlisten = fn;
      } catch {
        // ignore outside Tauri runtime
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  async function handleDuplicate(decryptedBody?: string): Promise<boolean> {
    if (!activeDraft) return false;
    if (activeDraft.lockHash) {
      const ok = window.confirm(
        "Duplicate this locked note as an unlocked copy in Personal? You can lock the copy with a PIN afterward.",
      );
      if (!ok) return false;
    }
    await flushCurrentDraft();

    try {
      const baseTitle = activeDraft.title.trim() || "Untitled note";
      const copyTitle = `${baseTitle} (Copy)`.slice(0, 500);
      const saved = await workspace.createNote({
        title: copyTitle,
        body: decryptedBody !== undefined ? decryptedBody : activeDraft.body,
        tags: [...activeDraft.tags],
        folder: activeDraft.folder ?? DEFAULT_GROUP,
        workspaceId: activeDraft.lockHash ? null : (activeDraft.workspaceId ?? null),
        isPinned: activeDraft.isPinned,
        isArchived: false,
        lockHash: null,
      });
      draftRevision.current += 1;
      selectedIdRef.current = saved.id;
      activeDraftRef.current = saved;
      setSelectedId(saved.id);
      setDraft(saved);
      setDirtyState(false);
      setMobilePane("editor");
      return true;
    } catch {
      // The workspace surfaces storage errors.
      return false;
    }
  }

  function handleToggleArchive() {
    const current = activeDraftRef.current;
    if (!current) return;
    const targetId = current.id;
    const willLeaveView =
      (scope !== "archived" && !current.isArchived) ||
      (scope === "archived" && current.isArchived);
    void persistImmediate({ ...current, isArchived: !current.isArchived }).then(() => {
      if (willLeaveView && selectedIdRef.current === targetId) {
        selectedIdRef.current = null;
        activeDraftRef.current = null;
        setSelectedId(null);
        setDraft(null);
        setMobilePane("list");
      }
    });
  }

  async function handleDelete() {
    if (!activeDraft) return;
    confirmingDeleteRef.current = true;
    let confirmed = false;
    try {
      confirmed = window.confirm("Delete this note? It will be removed from every synced device.");
    } finally {
      confirmingDeleteRef.current = false;
    }
    if (!confirmed) {
      if (isDirty) void flushCurrentDraft();
      return;
    }
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }

    try {
      draftRevision.current += 1;
      await workspace.deleteNote(activeDraft.id);
      selectedIdRef.current = null;
      activeDraftRef.current = null;
      setSelectedId(null);
      setDraft(null);
      setDirtyState(false);
      setMobilePane("list");
    } catch {
      // The workspace exposes the storage error.
    }
  }

  useEffect(() => {
    const isCloud = adapter !== null && userId !== null;
    if (isCloud ? workspace.syncState.phase !== "synced" : workspace.isLoading) return;
    const key = "tether-trash-purge";
    try {
      const last = Number(window.sessionStorage.getItem(key) ?? "0");
      if (Date.now() - last < 60 * 60 * 1000) return;
      window.sessionStorage.setItem(key, String(Date.now()));
    } catch {
      // ignore sessionStorage errors
    }
    void workspace.purgeExpiredTrash();
  }, [adapter, userId, workspace.isLoading, workspace.syncState.phase, workspace]);
  async function handleRestore() {
    if (!activeDraft) return;
    try {
      const restored = await workspace.restoreNote(activeDraft.id);
      activeDraftRef.current = restored;
      selectedIdRef.current = restored.id;
      setDraft(restored);
      setSelectedId(restored.id);
      setDirtyState(false);
    } catch {
      // The workspace surfaces storage errors.
    }
  }

async function handleDeleteForever() {
    if (!activeDraft) return;
    if (!window.confirm("Delete this note permanently? This cannot be undone.")) return;
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    try {
      await workspace.deleteForever(activeDraft.id);
      draftRevision.current += 1;
      selectedIdRef.current = null;
      activeDraftRef.current = null;
      setDraft(null);
      setSelectedId(null);
      setDirtyState(false);
      setMobilePane("list");
    } catch {
      // The workspace surfaces storage errors.
    }
  }
  async function handleLeaveSharedNote() {
    if (!activeDraft || !activeDraft.shared) return;
    if (!window.confirm("Remove this shared note from your account?")) return;
    const targetId = activeDraft.id;
    try {
      if (client) {
        await client.request(
          `/api/notes/${encodeURIComponent(targetId)}/leave-shared`,
          { method: "DELETE" },
        );
      }
      await workspace.leaveSharedLocal(targetId);
      draftRevision.current += 1;
      selectedIdRef.current = null;
      activeDraftRef.current = null;
      setDraft(null);
      setSelectedId(null);
      setDirtyState(false);
      setMobilePane("list");
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    }
  }

  function clearSelectionAfterNav() {
    void flushCurrentDraft();
    draftRevision.current += 1;
    selectedIdRef.current = null;
    activeDraftRef.current = null;
    setSelectedId(null);
    setDraft(null);
    setDirtyState(false);
    setMobilePane("list");
    setNavOpen(false);
  }

  function handleScope(nextScope: NoteScope) {
    clearSelectionAfterNav();
    setScope(nextScope);
    setSelectedTag(null);
    void workspace.refreshView();
    // Filters from another view must not leak into the new scope (e.g. a
    // workspace chip sticking to Pinned/Trash and hiding everything).
    setSelectedWorkspace(null);
    if (nextScope !== "shared") setSelectedShareGroup(null);
    // "All notes" means every own note: drop the default General group filter.
    if (nextScope === "all") {
      setSelectedFolder(null);
      setFolderCleared(true);
    }
  }

  function handleTagSelect(tag: string) {
    // Picking a tag leaves Trash/Pinned/Shared so the tag view isn't stacked on
    // a stale scope (which used to look like "nothing updates").
    if (scope !== "shared") {
      setScope("all");
      setSelectedShareGroup(null);
    }
    clearSelectionAfterNav();
    setSelectedTag(tag || null);
    setSelectedWorkspace(null);
    setSelectedFolder(null);
    setFolderCleared(true);
    setCalendarDay(null);
    void workspace.refreshView();
  }

  function handleFolderSelect(folder: string) {
    // Groups and workspaces are alternative views: selecting one clears the other
    // so the two filters never silently stack into an empty list. Selecting a
    // group also resets the scope so it works from Trash/Pinned/Shared too.
    clearSelectionAfterNav();
    setScope("all");
    setSelectedFolder(folder || null);
    setFolderCleared(!folder);
    setSelectedWorkspace(null);
    setSelectedShareGroup(null);
    setCalendarDay(null);
    void workspace.refreshView();
  }

  function handleWorkspaceSelect(workspaceId: string | "personal" | null) {
    // Switching view switches the whole scope: reset the scope (so Trash /
    // Pinned / Shared don't silently stack with the workspace filter), the group
    // filter, and the open note so the editor doesn't keep showing a note from
    // another view.
    clearSelectionAfterNav();
    setScope("all");
    setSelectedWorkspace(workspaceId);
    setSelectedFolder(null);
    setFolderCleared(true);
    setSelectedShareGroup(null);
    setSelectedTag(null);
    setCalendarDay(null);
    void workspace.refreshView();
  }

  async function handleCreateWorkspace() {
    if (!client || !newWorkspaceName.trim() || creatingWorkspaceBusy) return;
    setWorkspaceError(null);
    setCreatingWorkspaceBusy(true);
    try {
      const id = await createWorkspace(client, newWorkspaceName.trim());
      const list = await listMyWorkspaces(client);
      setWorkspaces(list);
      writeCachedWorkspaces(userId, list);
      setCreatingWorkspace(false);
      setNewWorkspaceName("");
      handleWorkspaceSelect(id);
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : String(error));
    } finally {
      setCreatingWorkspaceBusy(false);
    }
  }

  async function openMembersDialog(ws: Workspace) {
    if (!client) return;
    membersDialogTargetRef.current = ws.id;
    setConfirmDeleteWs(false);
    setMembers([]);
    setMembersDialog(ws);
    setInviteEmail("");
    setInviteNotice(null);
    setWorkspaceError(null);
    setMembersBusy(true);
    try {
      const fetched = await listWorkspaceMembers(client, ws.id);
      if (membersDialogTargetRef.current === ws.id) {
        setMembers(fetched);
      }
    } catch (error) {
      if (membersDialogTargetRef.current === ws.id) {
        setWorkspaceError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setMembersBusy(false);
    }
  }

  async function handleInviteMember() {
    if (!client || !membersDialog || !inviteEmail.trim()) return;
    const targetEmail = inviteEmail.trim().toLowerCase();
    setMembersBusy(true);
    setWorkspaceError(null);
    setInviteNotice(null);
    try {
      const { added } = await inviteWorkspaceMember(client, membersDialog.id, targetEmail);
      setMembers(await listWorkspaceMembers(client, membersDialog.id));
      setInviteEmail("");
      setInviteNotice(
        added
          ? `${targetEmail} was added to this workspace.`
          : `Invite processed for ${targetEmail}. If they haven't registered on Tether Notes yet, no invite is saved — ask them to sign up first, then invite them again.`,
      );
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : String(error));
    } finally {
      setMembersBusy(false);
    }
  }

  async function handleRemoveMember(member: WorkspaceMember) {
    if (!client || !membersDialog) return;
    setMembersBusy(true);
    setWorkspaceError(null);
    try {
      await removeWorkspaceMember(client, membersDialog.id, member.userId);
      setMembers(await listWorkspaceMembers(client, membersDialog.id));
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : String(error));
    } finally {
      setMembersBusy(false);
    }
  }

  async function handleRenameWorkspace() {
    if (!client || !editingWs || !editingWs.name.trim()) return;
    setWorkspaceError(null);
    try {
      await renameWorkspace(client, editingWs.id, editingWs.name.trim());
      await refreshWorkspaces();
      setEditingWs(null);
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleDeleteWorkspaceById(workspaceId: string) {
    if (!client) return;
    setWorkspaceError(null);
    await flushCurrentDraft();
    try {
      await deleteWorkspace(client, workspaceId);
      await refreshWorkspaces();
      if (selectedWorkspace === workspaceId) setSelectedWorkspace(null);
      if (activeDraftRef.current?.workspaceId === workspaceId) {
        if (autosaveTimerRef.current !== null) {
          window.clearTimeout(autosaveTimerRef.current);
          autosaveTimerRef.current = null;
        }
        draftRevision.current += 1;
        selectedIdRef.current = null;
        activeDraftRef.current = null;
        setDraft(null);
        setSelectedId(null);
        setDirtyState(false);
        setMobilePane("list");
      }
      setConfirmDeleteRow(null);
      void workspace.retrySync();
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleDeleteWorkspace() {
    if (!client || !membersDialog) return;
    const deletedId = membersDialog.id;
    setMembersBusy(true);
    setWorkspaceError(null);
    await flushCurrentDraft();
    try {
      await deleteWorkspace(client, deletedId);
      await refreshWorkspaces();
      setMembersDialog(null);
      setConfirmDeleteWs(false);
      if (selectedWorkspace === deletedId) setSelectedWorkspace(null);
      if (activeDraftRef.current?.workspaceId === deletedId) {
        if (autosaveTimerRef.current !== null) {
          window.clearTimeout(autosaveTimerRef.current);
          autosaveTimerRef.current = null;
        }
        draftRevision.current += 1;
        selectedIdRef.current = null;
        activeDraftRef.current = null;
        setDraft(null);
        setSelectedId(null);
        setDirtyState(false);
        setMobilePane("list");
      }
      void workspace.retrySync();
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : String(error));
    } finally {
      setMembersBusy(false);
    }
  }

  async function handleLeaveWorkspace() {
    if (!client || !membersDialog) return;
    const leftId = membersDialog.id;
    setMembersBusy(true);
    setWorkspaceError(null);
    await flushCurrentDraft();
    try {
      await leaveWorkspace(client, leftId);
      const list = await listMyWorkspaces(client);
      setWorkspaces(list);
      writeCachedWorkspaces(userId, list);
      setMembersDialog(null);
      if (selectedWorkspace === leftId) setSelectedWorkspace(null);
      if (activeDraftRef.current?.workspaceId === leftId) {
        if (autosaveTimerRef.current !== null) {
          window.clearTimeout(autosaveTimerRef.current);
          autosaveTimerRef.current = null;
        }
        draftRevision.current += 1;
        selectedIdRef.current = null;
        activeDraftRef.current = null;
        setDraft(null);
        setSelectedId(null);
        setDirtyState(false);
        setMobilePane("list");
      }
      void workspace.retrySync();
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : String(error));
    } finally {
      setMembersBusy(false);
    }
  }

  async function handleCreateGroup() {
    const name = newGroupName.trim();
    if (!name) {
      setNewGroupError("Name the group first (e.g. Kerja or Kerja/Q4).");
      return;
    }
    try {
      await workspace.addCustomFolder(name);
      setCreatingGroup(false);
      setNewGroupName("");
      setNewGroupError(null);
      handleFolderSelect(name);
    } catch (error) {
      setNewGroupError(error instanceof Error ? error.message : String(error));
    }
  }

  function handleShareGroupSelect(group: string) {
    clearSelectionAfterNav();
    setSelectedShareGroup(group || null);
    setSelectedWorkspace(null);
    setSelectedFolder(null);
    setFolderCleared(true);
    setSelectedTag(null);
    setCalendarDay(null);
    if (scope !== "shared") setScope("shared");
  }

  async function handleAssignShareGroup(note: Note, group: string, autogroup: boolean) {
    if (!client) return;
    try {
      await setSharedNoteGroup(client, note.id, group);
      if (autogroup && note.ownerEmail) {
        await setShareAutogroup(client, note.ownerEmail, group);
      }
      await workspace.setShareGroup(note.id, group || null);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    }
  }

  function handleExport() {
    const backupNotes = (notesWithDraft ?? []).filter(
      (note) =>
        Boolean(note.workspaceId) ||
        (!note.shared && (!userId || !note.userId || note.userId === userId)),
    );
    const stamp = new Date().toISOString().slice(0, 10);
    downloadText(`tether-notes-${stamp}.json`, exportNotesJson(backupNotes, displayedWorkspaces));
  }

  async function handleImportFile(file: File | undefined) {
    if (!file) return;
    setImportError(null);
    try {
      await flushCurrentDraft();
      const text = await file.text();
      let imported: Note[];
      try {
        imported = parseImportFileContent(file.name, text, userId);
      } catch {
        setImportError("That file could not be imported (supported: .json, .md, .txt).");
        return;
      }
      const existingById = new Map((workspace.notes ?? []).map((n) => [n.id, n]));
      const usedIds = new Set<string>();
      let count = 0;
      let skippedLocked = 0;
      for (const note of imported) {
        const existing = existingById.get(note.id);
        const crossUserCollision =
          Boolean(userId && note.userId && note.userId !== userId) ||
          Boolean(userId && existing?.userId && existing.userId !== userId) ||
          Boolean(existing?.shared);
        if (crossUserCollision && note.body.startsWith("enc:v2:")) {
          skippedLocked += 1;
          continue;
        }
        const id =
          UUID_RE.test(note.id) && !crossUserCollision && !usedIds.has(note.id)
            ? note.id
            : globalThis.crypto.randomUUID();
        usedIds.add(id);
        await workspace.importNote(
          {
            ...note,
            id,
            userId,
            workspaceId: null,
            shared: false,
            sharedFor: null,
            ownerEmail: null,
          },
          { deferSync: true },
        );
        count += 1;
      }
      void workspace.syncNow();
      const skippedMsg =
        skippedLocked > 0
          ? ` (${skippedLocked} locked note${skippedLocked === 1 ? "" : "s"} skipped — unlock v2 PIN notes before importing into another account.)`
          : "";
      window.alert(`Imported ${count} note${count === 1 ? "" : "s"}.${skippedMsg}`);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    } finally {
      if (importInputRef.current) importInputRef.current.value = "";
    }
  }

  // Fire local notifications for due reminders.
  useEffect(() => {
    if (!workspace.notes) return;
    let cancelled = false;
    let running = false;
    const check = async () => {
      if (running || cancelled) return;
      running = true;
      try {
        const now = new Date();
        const { fired, changed } = reconcileFiredReminders(
          workspace.notes ?? [],
          loadFiredReminders(),
          now,
        );
        const due = dueReminders(workspace.notes ?? [], now, fired);
        let added = false;
        for (const note of due) {
          if (cancelled) return;
          const dispatched = await notifyDue(note);
          if (cancelled) return;
          if (dispatched) {
            const key = reminderKey(note);
            if (key) {
              fired.add(key);
              added = true;
            }
          }
        }
        // Persist on a fired reminder or whenever pruning/migration rewrote the set.
        if (!cancelled && (changed || added)) saveFiredReminders(fired);
      } finally {
        running = false;
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [workspace.notes]);

  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    const command = event.metaKey || event.ctrlKey;

    if (command && event.key.toLowerCase() === "n") {
      event.preventDefault();
      void handleCreate();
      return;
    }

    if (command && event.key.toLowerCase() === "k") {
      event.preventDefault();
      setPaletteOpen((open) => !open);
      return;
    }

    if (command && event.key === "\\") {
      event.preventDefault();
      setFocusMode((value) => !value);
      return;
    }

    if (command && event.key.toLowerCase() === "s") {
      if (event.defaultPrevented) return;
      event.preventDefault();
      void flushCurrentDraft();
      return;
    }

    // Ctrl/Cmd+R: browsers reload natively; the Tauri shell doesn't, so handle
    // it here to make refresh work in the desktop app too.
    if (command && event.key.toLowerCase() === "r") {
      event.preventDefault();
      const currentDraft = activeDraftRef.current;
      if (currentDraft && isDirtyRef.current) {
        void persistDraft(currentDraft, draftRevision.current).finally(() => {
          window.location.reload();
        });
      } else {
        window.location.reload();
      }
      return;
    }

    if (event.key === "Escape") {
      if (event.defaultPrevented) return;
      if (changePwOpen && !changePwBusy) {
        closeChangePwDialog();
        return;
      }
      if (deleteAcctOpen && !isDeletingAccount) {
        closeDeleteAcctDialog();
        return;
      }
      if (adminUsersOpen) {
        return;
      }
      if (membersDialog && membersBusy) {
        return;
      }
      if (paletteOpen || accountOpen || membersDialog || wsMenu) {
        setPaletteOpen(false);
        setAccountOpen(false);
        membersDialogTargetRef.current = null;
        setMembersDialog(null);
        setConfirmDeleteWs(false);
        setWsMenu(null);
        return;
      }
      if (document.querySelector("[role=\"dialog\"], .modal-backdrop, .pin-backdrop, .sketch-modal, .voice-modal")) {
        return;
      }
      if (mobilePane === "editor") setMobilePane("list");
    }
  });

  const handleAndroidBack = useEffectEvent((event: Event) => {
    if (paletteOpen || accountOpen || membersDialog || wsMenu || navOpen) {
      event.preventDefault();
      setPaletteOpen(false);
      setAccountOpen(false);
      setMembersDialog(null);
      setConfirmDeleteWs(false);
      setWsMenu(null);
      setNavOpen(false);
      return;
    }
    if (document.querySelector('[role="dialog"], .modal-backdrop, .pin-backdrop, .sketch-modal, .voice-modal, .mobile-more-backdrop')) {
      event.preventDefault();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      return;
    }
    if (mobilePane === "editor") {
      event.preventDefault();
      void flushCurrentDraft();
      setMobilePane("list");
    }
  });

  useEffect(() => {
    window.addEventListener("keydown", handleShortcut);
    window.addEventListener("tether:back", handleAndroidBack);
    return () => {
      window.removeEventListener("keydown", handleShortcut);
      window.removeEventListener("tether:back", handleAndroidBack);
    };
  }, []);

  async function handleSignOut() {
    if (!onSignOut) return;
    await flushCurrentDraft();
    setIsSigningOut(true);

    try {
      await Promise.race([
        workspace.syncNow(),
        new Promise<void>((resolve) => window.setTimeout(resolve, 3500)),
      ]);
      skipFlushOnUnmountRef.current = true;
      await onSignOut();
    } finally {
      setIsSigningOut(false);
      setAccountOpen(false);
    }
  }

  function openDeleteAccountDialog() {
    if (!onDeleteAccount) return;
    setAccountOpen(false);
    setDeleteAcctConfirm("");
    setDeleteAcctPw("");
    setDeleteAcctError(null);
    setDeleteAcctOpen(true);
  }

  async function handleDeleteAccountSubmit() {
    if (!onDeleteAccount || isDeletingAccount) return;
    setDeleteAcctError(null);
    if (deleteAcctConfirm.trim() !== "DELETE") {
      setDeleteAcctError("Type DELETE in uppercase to confirm.");
      return;
    }
    if (!deleteAcctPw) {
      setDeleteAcctError("Enter your account password.");
      return;
    }
    await flushCurrentDraft();
    setIsDeletingAccount(true);
    skipFlushOnUnmountRef.current = true;
    try {
      await onDeleteAccount(deleteAcctPw);
      setDeleteAcctOpen(false);
    } catch (error) {
      skipFlushOnUnmountRef.current = false;
      setDeleteAcctError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsDeletingAccount(false);
    }
  }

  async function handleChangePasswordSubmit() {
    if (!client || changePwBusy) return;
    setChangePwError(null);
    setChangePwSuccess(null);
    if (!currentPw) {
      setChangePwError("Enter your current password.");
      return;
    }
    if (newPw.length < 8) {
      setChangePwError("Use at least 8 characters for your new password.");
      return;
    }
    if (newPw.length > 128) {
      setChangePwError("Password cannot exceed 128 characters.");
      return;
    }
    if (newPw !== confirmPw) {
      setChangePwError("New passwords do not match.");
      return;
    }
    if (newPw === currentPw) {
      setChangePwError("New password must be different from your current password.");
      return;
    }
    setChangePwBusy(true);
    try {
      const { error } = await client.auth.changePassword({
        currentPassword: currentPw,
        newPassword: newPw,
      });
      if (error) {
        setChangePwError(error.message);
        return;
      }
      setCurrentPw("");
      setNewPw("");
      setConfirmPw("");
      setChangePwSuccess("Password updated. All other sessions have been signed out.");
    } finally {
      setChangePwBusy(false);
    }
  }

  return (
    <main
      className={focusMode ? "app-frame is-focus-mode" : "app-frame"}
      data-mobile-view={mobilePane}
    >
      {navOpen ? (
        <div
          className="nav-backdrop"
          aria-hidden="true"
          onClick={() => setNavOpen(false)}
        />
      ) : null}
      <aside className={navOpen ? "sidebar sidebar-open" : "sidebar"}>
        <Brand />
        <button className="new-note-button" type="button" onClick={() => void handleCreate()}>
          <Plus aria-hidden="true" />
          New note
          <kbd>⌘ N</kbd>
        </button>

        <div className="sidebar-scroll">
        {client && userId && invites.length > 0 ? (
          <div className="sidebar-tags">
            <p><Bell aria-hidden="true" /> Invitations</p>
            {invites.map((invite) => (
              <div className="workspace-row" key={invite.workspaceId}>
                <button type="button" title={`Invited by ${invite.inviterEmail}`} disabled>
                  <span>{invite.name}</span>
                </button>
                <button
                  type="button"
                  className="workspace-manage"
                  aria-label={`Accept invite to ${invite.name}`}
                  title="Accept"
                  onClick={() => void handleAcceptInvite(invite)}
                >
                  <Check aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="workspace-manage"
                  aria-label={`Decline invite to ${invite.name}`}
                  title="Decline"
                  onClick={() => void handleDeclineInvite(invite)}
                >
                  <X aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {client && userId ? (
          <div className="sidebar-tags">
            <p>
              <Briefcase aria-hidden="true" /> Workspaces
              <button
                type="button"
                className="new-group-button"
                aria-label="New workspace"
                title="New workspace"
                onClick={() => {
                  setCreatingWorkspace((value) => !value);
                  setNewWorkspaceName("");
                  setWorkspaceError(null);
                }}
              >
                +
              </button>
            </p>
            {workspaceError && !membersDialog ? (
              <div className="storage-error" role="alert">
                <span>{workspaceError}</span>
                <button type="button" onClick={() => setWorkspaceError(null)}>Dismiss</button>
              </div>
            ) : null}
            {creatingWorkspace ? (
              <form
                className="new-group-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleCreateWorkspace();
                }}
              >
                <input
                  type="text"
                  aria-label="New workspace name"
                  placeholder="Tim Kerja"
                  maxLength={60}
                  autoFocus
                  value={newWorkspaceName}
                  onChange={(event) => setNewWorkspaceName(event.target.value)}
                />
                <div className="pin-actions">
                  <button
                    className="primary-button"
                    type="submit"
                    disabled={!newWorkspaceName.trim() || creatingWorkspaceBusy}
                  >
                    {creatingWorkspaceBusy ? "Creating…" : "Create"}
                  </button>
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={creatingWorkspaceBusy}
                    onClick={() => setCreatingWorkspace(false)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            ) : null}
            <button
              className={selectedWorkspace === "personal" ? "is-active" : undefined}
              type="button"
              onClick={() => handleWorkspaceSelect("personal")}
            >
              <span>Personal</span>
              <span className="num">{personalCount}</span>
            </button>
            {displayedWorkspaces.map((ws) => (
              <div className="workspace-row" key={ws.id}>
                {editingWs?.id === ws.id ? (
                  <form
                    className="new-group-form workspace-rename"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleRenameWorkspace();
                    }}
                  >
                    <input
                      type="text"
                      aria-label="Rename workspace"
                      maxLength={60}
                      autoFocus
                      value={editingWs.name}
                      onChange={(event) =>
                        setEditingWs({ id: ws.id, name: event.target.value })
                      }
                    />
                    <button type="submit" className="workspace-manage" aria-label="Save name" title="Save">
                      <Check aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="workspace-manage"
                      aria-label="Cancel rename"
                      title="Cancel"
                      onClick={() => setEditingWs(null)}
                    >
                      <X aria-hidden="true" />
                    </button>
                  </form>
                ) : (
                  <button
                    className={selectedWorkspace === ws.id ? "is-active" : undefined}
                    type="button"
                    onClick={() => handleWorkspaceSelect(ws.id)}
                  >
                    <span>{ws.name}</span>
                    <span className="num">{workspaceCounts.get(ws.id) ?? 0}</span>
                  </button>
                )}
                {editingWs?.id === ws.id || ws.isFallback ? null : (
                  <button
                    type="button"
                    className="workspace-manage workspace-menu-trigger"
                    aria-label={`Actions for ${ws.name}`}
                    aria-haspopup="menu"
                    aria-expanded={wsMenu?.ws.id === ws.id}
                    title="More"
                    onClick={(event) => {
                      setConfirmDeleteRow(null);
                      if (wsMenu?.ws.id === ws.id) {
                        setWsMenu(null);
                        return;
                      }
                      const rect = event.currentTarget.getBoundingClientRect();
                      const width = 184;
                      const height = 148;
                      const below = window.innerHeight - rect.bottom;
                      const top =
                        below < height + 8
                          ? Math.max(8, rect.top - height - 4)
                          : rect.bottom + 4;
                      const left = Math.min(
                        Math.max(8, rect.right - width),
                        window.innerWidth - width - 8,
                      );
                      setWsMenu({ ws, top, left });
                    }}
                  >
                    <MoreHorizontal aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
          </div>
        ) : null}

        <nav className="sidebar-nav" aria-label="Note filters">
          <p>Notes</p>
          {([
            ["all", FileText, "All notes"],
            ["pinned", Pin, "Pinned"],
            ["archived", Archive, "Archived"],
            ["shared", UsersRound, "Shared with me"],
            ["trash", Trash2, "Trash"],
          ] as const).map(([value, Icon, label]) => (
            <button
              className={
                scope === value &&
                !selectedTag &&
                !(
                  value === "all" &&
                  (selectedWorkspace !== null ||
                    selectedFolder !== null ||
                    selectedShareGroup !== null)
                )
                  ? "is-active"
                  : undefined
              }
              type="button"
              key={value}
              onClick={() => handleScope(value)}
            >
              <Icon aria-hidden="true" />
              <span>{label}</span>
              <span className="nav-count num">{counts[value]}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar-tags">
          <p><Tags aria-hidden="true" /> Tags</p>
          {tags.length > 0 ? (
            tags.slice(0, 8).map(([tag, count]) => {
              const swatch = tagColor(tag);
              return (
                <button
                  className={selectedTag === tag ? "is-active" : undefined}
                  type="button"
                  key={tag}
                  onClick={() => handleTagSelect(tag)}
                >
                  <span
                    className="sidebar-tag-label"
                    style={
                      {
                        "--tag-ink": swatch.ink,
                        "--tag-ink-dark": swatch.darkInk,
                      } as React.CSSProperties
                    }
                  >
                    #{tag}
                  </span>
                  <span className="num">{count}</span>
                </button>
              );
            })
          ) : (
            <span className="tags-empty">Tags added to notes appear here.</span>
          )}
        </div>

        <div className="sidebar-tags">
          <p>
            <Folder aria-hidden="true" /> Groups
            <button
              type="button"
              className="new-group-button"
              aria-label="New group"
              title="New group (use / for sub-groups, e.g. Kerja/Q4)"
              onClick={() => {
                setCreatingGroup((value) => !value);
                setNewGroupName("");
                setNewGroupError(null);
              }}
            >
              +
            </button>
          </p>
          {creatingGroup ? (
            <form
              className="new-group-form"
              onSubmit={(event) => {
                event.preventDefault();
                void handleCreateGroup();
              }}
            >
              <input
                type="text"
                aria-label="New group name"
                placeholder="Kerja/Q4"
                maxLength={60}
                autoFocus
                value={newGroupName}
                onChange={(event) => setNewGroupName(event.target.value)}
              />
              {newGroupError ? <p className="form-error" role="alert">{newGroupError}</p> : null}
            </form>
          ) : null}
          {folders.length > 0 ? (
            folders.slice(0, 24).map((folder) => (
              <button
                className={effectiveFolder === folder ? "is-active" : undefined}
                type="button"
                key={folder}
                style={{ paddingLeft: `${10 + folderDepth(folder) * 14}px` }}
                title={folder}
                onClick={() => handleFolderSelect(folder)}
              >
                <span>{folderLabel(folder)}</span>
                <span className="num">{folderCounts.get(folder) ?? 0}</span>
              </button>
            ))
          ) : (
            <span className="tags-empty">Create a group to file notes into.</span>
          )}
        </div>

        {shareGroups.length > 0 ? (
          <div className="sidebar-tags">
            <p><UsersRound aria-hidden="true" /> Share groups</p>
            {shareGroups.slice(0, 10).map((group) => (
              <button
                className={selectedShareGroup === group && scope === "shared" ? "is-active" : undefined}
                type="button"
                key={group}
                onClick={() => handleShareGroupSelect(group)}
              >
                <span>{group}</span>
                <span className="num">{shareGroupCounts.get(group) ?? 0}</span>
              </button>
            ))}
          </div>
        ) : null}
        </div>


        <div className="sidebar-foot">
          <span>{userId ? "Synced workspace" : "On this device"}</span>
          <strong>{email ?? "Local workspace"}</strong>
        </div>
      </aside>

      {wsMenu && typeof document !== "undefined"
        ? createPortal(
            <div
              className="workspace-menu"
              role="menu"
              aria-label={`Actions for ${wsMenu.ws.name}`}
              style={{ position: "fixed", top: wsMenu.top, left: wsMenu.left }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const picked = wsMenu.ws;
                  setWsMenu(null);
                  void openMembersDialog(picked);
                }}
              >
                <UsersRound aria-hidden="true" /> Members
              </button>
              {wsMenu.ws.role === "owner" ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const picked = wsMenu.ws;
                      setWsMenu(null);
                      setEditingWs({ id: picked.id, name: picked.name });
                    }}
                  >
                    <Pencil aria-hidden="true" /> Rename
                  </button>
                  {confirmDeleteRow === wsMenu.ws.id ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="is-danger"
                      onClick={() => {
                        const pickedId = wsMenu.ws.id;
                        setWsMenu(null);
                        setConfirmDeleteRow(null);
                        void handleDeleteWorkspaceById(pickedId);
                      }}
                    >
                      <Check aria-hidden="true" /> Confirm delete
                    </button>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      className="is-danger"
                      onClick={() => setConfirmDeleteRow(wsMenu.ws.id)}
                    >
                      <Trash2 aria-hidden="true" /> Delete workspace
                    </button>
                  )}
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}

      {membersDialog ? (
        <div className="pin-backdrop" role="dialog" aria-modal="true" aria-label={`Members of ${membersDialog.name}`}>
          <div className="pin-dialog members-dialog">
            <h2>{membersDialog.name}</h2>
            <p>
              Members can read and edit every note in this workspace. Invite by registered account email.
            </p>
            {membersDialog.role === "owner" ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleInviteMember();
                }}
              >
                <div className="members-invite-row">
                  <label className="sr-only" htmlFor="invite-email">Email</label>
                  <input
                    id="invite-email"
                    type="email"
                    autoComplete="off"
                    placeholder="name@example.com"
                    value={inviteEmail}
                    onChange={(event) => setInviteEmail(event.target.value)}
                  />
                  <button className="primary-button" type="submit" disabled={membersBusy || !inviteEmail.trim()}>
                    {membersBusy ? "Working…" : "Invite"}
                  </button>
                </div>
                {inviteNotice ? <p className="form-message form-success" role="status">{inviteNotice}</p> : null}
              </form>
            ) : null}
            {members.length > 0 ? (
              <ul className="grant-list">
                {members.map((member) => (
                  <li key={member.userId}>
                    <span className="grant-who">
                      <span className="grant-email" title={member.email}>{member.email}</span>
                      <span className={member.role === "owner" ? "grant-role is-owner" : "grant-role"}>{member.role}</span>
                    </span>
                    {membersDialog.role === "owner" && member.role !== "owner" ? (
                      <button
                        type="button"
                        className="grant-remove"
                        disabled={membersBusy}
                        onClick={() => void handleRemoveMember(member)}
                      >
                        Remove
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="grant-empty">No members yet.</p>
            )}
            {workspaceError ? <p className="form-error" role="alert">{workspaceError}</p> : null}
            <div className="members-footer">
              <div className="members-footer-left">
                {membersDialog.role === "owner" ? (
                  confirmDeleteWs ? (
                    <>
                      <button
                        type="button"
                        className="danger-link"
                        disabled={membersBusy}
                        onClick={() => void handleDeleteWorkspace()}
                      >
                        {membersBusy ? "Deleting…" : "Confirm delete"}
                      </button>
                      <button type="button" className="secondary-button" onClick={() => setConfirmDeleteWs(false)}>
                        Keep it
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="danger-link"
                      onClick={() => setConfirmDeleteWs(true)}
                    >
                      Delete workspace…
                    </button>
                  )
                ) : (
                  <button type="button" className="danger-link" disabled={membersBusy} onClick={() => void handleLeaveWorkspace()}>
                    Leave workspace
                  </button>
                )}
              </div>
              <button type="button" className="secondary-button" onClick={() => { setMembersDialog(null); setConfirmDeleteWs(false); }}>Close</button>
            </div>
            {confirmDeleteWs ? (
              <p className="form-error" role="alert">
                Deleting removes the workspace for everyone. Notes are kept and become personal.
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      <header className="topbar">
        <button
          className="icon-button nav-toggle"
          type="button"
          aria-label="Open navigation"
          aria-expanded={navOpen}
          onClick={() => setNavOpen(true)}
        >
          <Menu aria-hidden="true" />
        </button>
        <div className="mobile-brand"><Brand /></div>
        <label className="search-field">
          <Search aria-hidden="true" />
          <span className="sr-only">Search notes</span>
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search notes"
          />
          <button
            type="button"
            className="palette-trigger-kbd"
            onClick={(event) => {
              event.preventDefault();
              setPaletteOpen(true);
            }}
            title="Open Command Palette (Ctrl/Cmd + K)"
          >
            ⌘ K
          </button>
        </label>
        <div className="topbar-actions">
          <SyncIndicator state={workspace.syncState} onRetry={() => void workspace.retrySync()} />
          <button
            className="icon-button theme-toggle"
            type="button"
            onClick={cycleTheme}
            aria-label={`Theme: ${themeMode}`}
            title={`Theme: ${themeMode} (click to switch Light / Dark / System)`}
          >
            {themeMode === "dark" ? (
              <Moon aria-hidden="true" />
            ) : themeMode === "light" ? (
              <Sun aria-hidden="true" />
            ) : (
              <Monitor aria-hidden="true" />
            )}
          </button>
          <div className="account-control" ref={accountControlRef}>
            <button
              className="account-button"
              type="button"
              aria-label="Account menu"
              aria-expanded={accountOpen}
              onClick={() => setAccountOpen((open) => !open)}
            >
              <UserRound aria-hidden="true" />
            </button>
            {accountOpen ? (
              <div className="account-menu">
                <span>{userId ? "Signed in" : "Local-only mode"}</span>
                <strong>{email ?? "No account required"}</strong>
                <button type="button" onClick={handleExport}>
                  <Download aria-hidden="true" /> Export all notes (.json)
                </button>
                <button type="button" onClick={() => importInputRef.current?.click()}>
                  <Upload aria-hidden="true" /> Import notes (.json, .md, .txt)
                </button>
                {isTauriDesktop() ? (
                  <button
                    type="button"
                    disabled
                    title="Auto-mirroring live & daily JSON backups to %LOCALAPPDATA%\com.tethernotes.app\backups\"
                  >
                    <Database aria-hidden="true" /> Auto-backup active (C:\ AppData)
                  </button>
                ) : supportsDirectoryPicker() ? (
                  <button
                    type="button"
                    onClick={() => {
                      void pickBackupDirectory(notesWithDraft, userId)
                        .then((picked) => {
                          if (picked) setBackupFolderName(picked);
                        })
                        .catch(() => {});
                    }}
                    title="Choose a local folder on this PC to automatically mirror tether-notes-live.json on every edit/sync"
                  >
                    <Folder aria-hidden="true" />{" "}
                    {backupFolderName
                      ? `Auto-backup folder: ${backupFolderName}`
                      : "Set auto-backup folder (PC)…"}
                  </button>
                ) : null}
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json,.json,text/markdown,.md,.markdown,text/plain,.txt"
                  className="sr-only"
                  aria-label="Import notes file"
                  onChange={(event) => void handleImportFile(event.target.files?.[0])}
                />
                <button
                  type="button"
                  onClick={() => void ensureNotificationPermission()}
                >
                  <Bell aria-hidden="true" /> Enable reminder notifications
                </button>
                {importError ? <p className="form-error" role="alert">{importError}</p> : null}
                {onSignOut ? (
                  <>
                    {client && userId ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setAccountOpen(false);
                            setCurrentPw("");
                            setNewPw("");
                            setConfirmPw("");
                            setChangePwError(null);
                            setChangePwSuccess(null);
                            setChangePwOpen(true);
                          }}
                        >
                          <Lock aria-hidden="true" /> Change password…
                        </button>
                        {isSiteOwner ? (
                          <button
                            type="button"
                            onClick={() => {
                              setAccountOpen(false);
                              setAdminUsersOpen(true);
                            }}
                          >
                            <UsersRound aria-hidden="true" /> Manage users…
                          </button>
                        ) : null}
                      </>
                    ) : null}
                    <button
                      type="button"
                      className="signout-button"
                      onClick={() => void handleSignOut()}
                      disabled={isSigningOut || isDeletingAccount}
                    >
                      <LogOut aria-hidden="true" />
                      {isSigningOut ? "Signing out…" : "Sign out"}
                    </button>
                    {onDeleteAccount ? (
                      <button
                        type="button"
                        className="signout-button is-danger"
                        onClick={openDeleteAccountDialog}
                        disabled={isSigningOut || isDeletingAccount}
                      >
                        <Trash2 aria-hidden="true" />
                        {isDeletingAccount ? "Deleting account…" : "Delete account…"}
                      </button>
                    ) : null}
                  </>
                ) : onSignIn ? (
                  <button
                    type="button"
                    onClick={() => {
                      void flushCurrentDraft().finally(() => {
                        setAccountOpen(false);
                        onSignIn();
                      });
                    }}
                  >
                    <UserRound aria-hidden="true" />
                    Sign in to sync
                  </button>
                ) : (
                  <p>Notes are stored locally in this browser (IndexedDB).</p>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <div className="workspace-sheet">
        {bootWarning && !warningDismissed ? (
          <div className="storage-error" role="alert">
            <CircleAlert aria-hidden="true" />
            <span>{bootWarning}</span>
            <button type="button" onClick={() => setWarningDismissed(true)}>Dismiss</button>
          </div>
        ) : null}
        {workspace.storageError ? (
          <div className="storage-error" role="alert">
            <CircleAlert aria-hidden="true" />
            <span>{workspace.storageError}</span>
            <button type="button" onClick={workspace.clearStorageError}>Dismiss</button>
          </div>
        ) : null}
        <div className="workspace-panes">
            <NoteList
              notes={filteredNotes}
              selectedId={selectedId}
              isLoading={workspace.isLoading}
              query={query}
              scope={scope}
              sortMode={sortMode}
              onSortModeChange={setSortMode}
              selectedTag={selectedTag}
              selectedFolder={effectiveFolder}
              showCalendar={showCalendar}
              calendarDay={calendarDay}
              calendarNotes={calendarScopedNotes}
              onSelect={handleSelect}
              onTagSelect={handleTagSelect}
              onFolderSelect={handleFolderSelect}
              shareGroups={shareGroups}
              selectedShareGroup={selectedShareGroup}
              workspaces={displayedWorkspaces}
              selectedWorkspace={selectedWorkspace}
              onWorkspaceSelect={handleWorkspaceSelect}
              onShareGroupSelect={handleShareGroupSelect}
              onAssignShareGroup={(note, group, autogroup) =>
                void handleAssignShareGroup(note, group, autogroup)
              }
              onToggleCalendar={() => setShowCalendar((value) => !value)}
              onSelectDay={setCalendarDay}
              onCreate={() => void handleCreate()}
              hiddenOnMobile={mobilePane === "editor"}
            />
            <NoteEditor
              note={activeDraft}
              allNotes={notesWithDraft.filter((n) => !n.deletedAt).map((n) => ({ id: n.id, title: displayTitle(n) }))}
              onOpenNoteById={(targetId) => {
                const target = notesWithDraft.find((n) => n.id === targetId);
                if (target) handleSelect(target);
              }}
              currentUserId={userId}
              isDirty={isDirty}
              isLocalOnly={workspace.syncState.phase === "local-only"}
              folders={folders}
              workspaces={displayedWorkspaces}
              onChange={handleDraftChange}
              onCommitNoteBody={(noteId, body) => {
                void (async () => {
                  const currentActive = activeDraftRef.current;
                  if (currentActive && currentActive.id === noteId) {
                    if (currentActive.deletedAt || (currentActive.shared && !currentActive.workspaceId)) return;
                    draftRevision.current += 1;
                    const rev = draftRevision.current;
                    const merged = { ...currentActive, body };
                    activeDraftRef.current = merged;
                    setDraft(merged);
                    await persistDraft(merged, rev);
                    return;
                  }
                  await lastFlushPromiseRef.current;
                  const latest =
                    (await workspace.getNote(noteId)) ??
                    (workspace.notes ?? []).find((n) => n.id === noteId);
                  if (!latest || latest.deletedAt || (latest.shared && !latest.workspaceId)) return;
                  await workspace.saveNote({ ...latest, body });
                })();
              }}
              onSave={flushCurrentDraft}
              onDuplicate={(decryptedBody) => handleDuplicate(decryptedBody)}
              onTogglePin={handleTogglePin}
              onToggleArchive={handleToggleArchive}
              onDelete={() => void handleDelete()}
              onRestore={() => void handleRestore()}
              onDeleteForever={() => void handleDeleteForever()}
              onBack={() => {
                flushCurrentDraft();
                setMobilePane("list");
              }}
              onCreate={() => void handleCreate()}
              hiddenOnMobile={mobilePane === "list"}
              focusMode={focusMode}
              onToggleFocusMode={() => setFocusMode((value) => !value)}
              onPinModalOpenChange={setSettingPinOpen}
              onLeaveSharedNote={() => void handleLeaveSharedNote()}
            />
        </div>
      </div>

      <CommandPalette
        open={paletteOpen}
        notes={notesWithDraft}
        workspaces={displayedWorkspaces}
        folders={folders}
        themeMode={themeMode}
        focusMode={focusMode}
        onClose={() => setPaletteOpen(false)}
        onSelectNote={handleSelect}
        onCreateNote={() => void handleCreate()}
        onSelectScope={handleScope}
        onSelectWorkspace={handleWorkspaceSelect}
        onSelectFolder={handleFolderSelect}
        onChangeTheme={setThemeMode}
        onToggleFocusMode={() => setFocusMode((value) => !value)}
        onExportAll={handleExport}
      />

      {changePwOpen ? (
        <div
          className="pin-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Change password"
        >
          <form
            className="pin-dialog"
            onSubmit={(event) => {
              event.preventDefault();
              void handleChangePasswordSubmit();
            }}
          >
            <h2>Change password</h2>
            <p>Changing your password signs out all other devices.</p>
            <label className="sr-only" htmlFor="cp-current">Current password</label>
            <input
              id="cp-current"
              type="password"
              autoFocus
              autoComplete="current-password"
              placeholder="Current password"
              value={currentPw}
              onChange={(event) => setCurrentPw(event.target.value)}
            />
            <label className="sr-only" htmlFor="cp-new">New password</label>
            <input
              id="cp-new"
              type="password"
              autoComplete="new-password"
              minLength={8}
              placeholder="New password (min 8 characters)"
              value={newPw}
              onChange={(event) => setNewPw(event.target.value)}
            />
            <label className="sr-only" htmlFor="cp-confirm">Confirm new password</label>
            <input
              id="cp-confirm"
              type="password"
              autoComplete="new-password"
              minLength={8}
              placeholder="Confirm new password"
              value={confirmPw}
              onChange={(event) => setConfirmPw(event.target.value)}
            />
            {changePwError ? <p className="form-error" role="alert">{changePwError}</p> : null}
            {changePwSuccess ? (
              <p className="form-message form-success" role="status">{changePwSuccess}</p>
            ) : null}
            <div className="pin-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={changePwBusy}
                onClick={closeChangePwDialog}
              >
                Close
              </button>
              <button type="submit" className="primary-button" disabled={changePwBusy}>
                {changePwBusy ? "Updating…" : "Update password"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {deleteAcctOpen ? (
        <div
          className="pin-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Delete account"
        >
          <form
            className="pin-dialog"
            onSubmit={(event) => {
              event.preventDefault();
              void handleDeleteAccountSubmit();
            }}
          >
            <h2>Delete account</h2>
            <p>
              Permanently delete your Tether Notes account and all synced cloud notes. This cannot be undone.
            </p>
            <label className="sr-only" htmlFor="delete-acct-confirm">Type DELETE to confirm</label>
            <input
              id="delete-acct-confirm"
              type="text"
              autoFocus
              autoComplete="off"
              placeholder="Type DELETE"
              value={deleteAcctConfirm}
              onChange={(event) => setDeleteAcctConfirm(event.target.value)}
            />
            <label className="sr-only" htmlFor="delete-acct-pw">Account password</label>
            <input
              id="delete-acct-pw"
              type="password"
              autoComplete="current-password"
              placeholder="Account password"
              value={deleteAcctPw}
              onChange={(event) => setDeleteAcctPw(event.target.value)}
            />
            {deleteAcctError ? <p className="form-error" role="alert">{deleteAcctError}</p> : null}
            <div className="pin-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={isDeletingAccount}
                onClick={closeDeleteAcctDialog}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="danger-link"
                disabled={isDeletingAccount || deleteAcctConfirm.trim() !== "DELETE" || !deleteAcctPw}
              >
                {isDeletingAccount ? "Deleting…" : "Delete account"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {adminUsersOpen && isSiteOwner && client && userId ? (
        <AdminUsersModal
          open
          onClose={() => setAdminUsersOpen(false)}
          client={client}
          currentUserId={userId}
        />
      ) : null}
    </main>
  );
}

function resolveBrowserClient(): { client: CloudflareTetherClient | null; error: string | null } {
  try {
    return { client: getCloudflareBrowserClient(), error: null };
  } catch (error) {
    return {
      client: null,
      error: `Sync API configuration is invalid, so Tether Notes is running locally. ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

interface AuthLoadingProps {
  error: string | null;
  onRetry: () => void;
  onContinueOffline: () => void;
}

function AuthLoading({ error, onRetry, onContinueOffline }: AuthLoadingProps) {
  return (
    <main className="app-loading" aria-busy={error === null}>
      <Brand />
      <div className="loading-line" />
      <p>{error ? "Account check failed." : "Checking your account…"}</p>
      {error ? (
        <>
          <p className="boot-error">{error}</p>
          <div className="boot-actions">
            <button className="primary-button" type="button" onClick={onRetry}>
              Try again
            </button>
            <button className="secondary-button" type="button" onClick={onContinueOffline}>
              Continue without an account
            </button>
          </div>
        </>
      ) : null}
    </main>
  );
}

const subscribeToNothing = () => () => {};

function CloudWorkspace({
  client,
  onUseLocalMode,
}: {
  client: CloudflareTetherClient;
  onUseLocalMode: () => void;
}) {
  const [session, setSession] = useState<CloudflareSession | null | undefined>(undefined);
  const [authError, setAuthError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [useLocalMode, setUseLocalMode] = useState(false);
  const [accountTransition, setAccountTransition] = useState<"signing-out" | "deleting" | null>(null);
  const adapter = useMemo(() => createCloudflareSyncAdapter(client), [client]);

  const lastSignedInUserIdRef = useRef<string | null>(null);
  const cleanupHandledRef = useRef(false);

  async function cleanupLocalSessionData(
    targetUserId: string,
    opts: { confirmOnPendingOutbox?: boolean } = {},
  ): Promise<void> {
    clearAiConfig();
    clearPlainTextCache();
    clearCachedWorkspaces(targetUserId);
    try {
      globalThis.localStorage?.removeItem("tether-reminders-fired");
    } catch {
      // ignore storage errors
    }
    try {
      await clearBackupDirectory();
    } catch {
      // ignore backup handle cleanup errors
    }
    try {
      const database = getNotesDatabase();
      if (database) {
        const repository = new NotesRepository(database);
        let shouldWipe = true;
        if (opts.confirmOnPendingOutbox) {
          const pending = await repository.listOutbox(targetUserId);
          shouldWipe =
            pending.length === 0 ||
            window.confirm(
              `${pending.length} offline note change(s) have not synced yet. Clear local device cache anyway?`,
            );
        }
        if (shouldWipe) {
          await repository.clearUserData(targetUserId);
          await clearLocalDesktopBackups(targetUserId);
        }
      } else {
        await clearLocalDesktopBackups(targetUserId);
      }
    } catch {
      // ignore IndexedDB/desktop cleanup errors so sign-out cannot hang
    }
  }

  useEffect(() => {
    let active = true;
    const timeout = window.setTimeout(() => {
      if (active) {
        setAuthError("The account service did not answer. You can keep working offline.");
      }
    }, 8000);

    void client.auth
      .getSession()
      .then(({ data, error }) => {
        if (!active) return;
        window.clearTimeout(timeout);
        if (error) {
          setAuthError(error.message);
          return;
        }
        setAuthError(null);
        lastSignedInUserIdRef.current = data.session?.user?.id ?? null;
        setSession(data.session);
      })
      .catch((error: unknown) => {
        if (!active) return;
        window.clearTimeout(timeout);
        setAuthError(error instanceof Error ? error.message : String(error));
      });

    const { data } = client.auth.onAuthStateChange((event, nextSession) => {
      if (!active) return;
      const prevUserId = lastSignedInUserIdRef.current;
      lastSignedInUserIdRef.current = nextSession?.user?.id ?? null;
      setAuthError(null);
      setSession(nextSession);
      if (event === "SIGNED_OUT" && prevUserId && !cleanupHandledRef.current) {
        window.setTimeout(() => {
          void cleanupLocalSessionData(prevUserId);
        }, 60);
      }
    });

    return () => {
      active = false;
      window.clearTimeout(timeout);
      data.subscription.unsubscribe();
    };
  }, [client, attempt]);

  useEffect(() => {
    if (useLocalMode || session) return;
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void (async () => {
      try {
        const [{ listen }, { invoke }] = await Promise.all([
          import("@tauri-apps/api/event"),
          import("@tauri-apps/api/core"),
        ]);
        const fn = await listen("tether://request-close", async () => {
          await invoke("confirm_exit").catch(() => {});
        });
        if (cancelled) {
          fn();
          return;
        }
        unlisten = fn;
      } catch {
        // ignore outside Tauri runtime
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [useLocalMode, session]);

  if (useLocalMode) {
    return <NotesWorkspace userId={null} email={null} adapter={null} client={null} />;
  }

  const continueOffline = () => {
    setUseLocalMode(true);
    onUseLocalMode();
  };

  if (session === undefined) {
    return (
      <AuthLoading
        error={authError}
        onRetry={() => {
          setAuthError(null);
          setAttempt((value) => value + 1);
        }}
        onContinueOffline={continueOffline}
      />
    );
  }

  if (accountTransition) {
    return (
      <main className="app-loading" aria-busy="true">
        <Brand />
        <div className="loading-line" />
        <p>{accountTransition === "deleting" ? "Deleting account…" : "Signing out…"}</p>
      </main>
    );
  }

  if (!session) {
    return (
      <AuthPanel
        client={client}
        initialError={authError}
        onContinueLocal={continueOffline}
      />
    );
  }

  return (
    <NotesWorkspace
      key={session.user.id}
      userId={session.user.id}
      email={session.user.email ?? null}
      isSiteOwner={Boolean(session.user.is_site_owner)}
      adapter={adapter}
      client={client}
      onSignOut={async () => {
        const currentUserId = session.user.id;
        cleanupHandledRef.current = true;
        setAccountTransition("signing-out");
        if (typeof BroadcastChannel !== "undefined") {
          try {
            const ch = new BroadcastChannel("tether-auth");
            ch.postMessage({ type: "SIGNING_OUT", userId: currentUserId });
            ch.close();
          } catch {
            // ignore broadcast errors
          }
        }
        await new Promise((resolve) => window.setTimeout(resolve, 60));
        try {
          const { error } = await client.auth.signOut();
          if (error) {
            client.auth.clearLocalSession();
          }
        } catch {
          client.auth.clearLocalSession();
        }
        try {
          await cleanupLocalSessionData(currentUserId, { confirmOnPendingOutbox: true });
        } finally {
          cleanupHandledRef.current = false;
          setAccountTransition(null);
        }
      }}
      onDeleteAccount={async (password: string) => {
        const currentUserId = session.user.id;
        await client.request("/api/auth/account", {
          method: "DELETE",
          body: JSON.stringify({ password }),
        });
        cleanupHandledRef.current = true;
        setAccountTransition("deleting");
        if (typeof BroadcastChannel !== "undefined") {
          try {
            const ch = new BroadcastChannel("tether-auth");
            ch.postMessage({ type: "SIGNING_OUT", userId: currentUserId });
            ch.close();
          } catch {
            // ignore broadcast errors
          }
        }
        await new Promise((resolve) => window.setTimeout(resolve, 60));
        try {
          await cleanupLocalSessionData(currentUserId);
        } finally {
          client.auth.clearLocalSession();
          cleanupHandledRef.current = false;
          setAccountTransition(null);
        }
      }}
    />
  );
}

export function TetherApp() {
  const hydrated = useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );
  const [forceLocalMode, setForceLocalMode] = useState(false);

  useEffect(() => installDesktopClipboardBridge(), []);

  const boot = hydrated ? resolveBrowserClient() : { client: null, error: null };

  if (!hydrated) {
    return <AppLoading />;
  }

  if (boot.client === null || forceLocalMode) {
    if (boot.error) console.warn(boot.error);
      return (
        <NotesWorkspace
          userId={null}
          email={null}
          adapter={null}
          client={null}
          onSignIn={boot.client ? () => setForceLocalMode(false) : undefined}
          bootWarning={boot.error}
        />
      );
  }

  return (
    <CloudWorkspace client={boot.client} onUseLocalMode={() => setForceLocalMode(true)} />
  );
}








