"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  ArchiveRestore,
  ChevronLeft,
  CopyPlus,
  Download,
  FileText,
  Link2,
  LoaderCircle,
  Lock,
  LockOpen,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Paperclip,
  Pin,
  PinOff,
  Printer,
  Save,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import { RichEditor } from "@/components/notes/rich-editor";
import { AiSummaryPanel, AttachmentsPanel, FolderInput, ReminderControl, TagChipsBar, WorkspaceSelect } from "@/components/notes/note-extras";
import { downloadText, exportNotesJson, noteToMarkdown, noteToTxt } from "@/lib/notes/export";
import { copyTextToClipboard } from "@/lib/notes/clipboard";
import {
  createLockSecret,
  decryptBodyWithKey,
  decryptLockedBody,
  deriveLockedBodyKey,
  encryptBodyWithKey,
  encryptLockedBody,
  isEncryptedBody,
} from "@/lib/notes/lock";
import { countWords } from "@/lib/notes/rich";
import { displayTitle } from "@/lib/notes/model";
import { trashDaysLeft } from "@/lib/notes/trash";
import type { Note } from "@/lib/notes/types";
import type { Workspace } from "@/lib/cloudflare/workspaces";
import { getCloudflareBrowserClient } from "@/lib/cloudflare/client";
import { getNotesDatabase } from "@/lib/db/database";
import { NotesRepository, type LockedConflictCopy } from "@/lib/db/repository";

function safeGetSyncClient() {
  try {
    return getCloudflareBrowserClient();
  } catch {
    return null;
  }
}
import {
  createShareLink,
  grantNoteToEmail,
  listNoteGrants,
  revokeNoteGrant,
  revokeShareLink,
  type NoteGrantEntry,
} from "@/lib/cloudflare/share";

interface NoteLinkTarget {
  id: string;
  title: string;
}

interface NoteEditorProps {
  note: Note | null;
  allNotes?: NoteLinkTarget[];
  onOpenNoteById?: (id: string) => void;
  currentUserId: string | null;
  isDirty: boolean;
  isLocalOnly: boolean;
  folders: string[];
  workspaces: Workspace[];
  onChange: (changes: Partial<Note>) => void;
  onCommitNoteBody?: (noteId: string, body: string) => void;
  onSave: () => void;
  onDuplicate?: (decryptedBody?: string) => Promise<boolean> | boolean | void;
  onTogglePin: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
  onRestore: () => void;
  onDeleteForever: () => void;
  onBack: () => void;
  onCreate: () => void;
  hiddenOnMobile: boolean;
  focusMode?: boolean;
  onToggleFocusMode?: () => void;
  onPinModalOpenChange?: (isSettingPin: boolean) => void;
  onLeaveSharedNote?: () => void;
}

function noteStateLabel(note: Note, isDirty: boolean, isLocalOnly: boolean): string {
  if (isDirty) return "Unsaved changes";
  if (isLocalOnly) return "Saved locally";
  if (note.syncStatus === "error") return "Sync error";
  if (note.syncStatus === "pending") return "Saved locally, waiting to sync";
  if (note.syncStatus === "local") return "Saved locally";
  return "Synced";
}

export function NoteEditor({
  note,
  allNotes = [],
  onOpenNoteById,
  currentUserId,
  isDirty,
  isLocalOnly,
  folders,
  workspaces,
  onChange,
  onCommitNoteBody,
  onSave,
  onDuplicate,
  onTogglePin,
  onToggleArchive,
  onDelete,
  onRestore,
  onDeleteForever,
  onBack,
  onCreate,
  hiddenOnMobile,
  focusMode = false,
  onToggleFocusMode,
  onPinModalOpenChange,
  onLeaveSharedNote,
}: NoteEditorProps) {
  const [unlocked, setUnlocked] = useState<Record<string, boolean>>({});
  const [decryptedBodies, setDecryptedBodies] = useState<Record<string, string>>({});
  const [pinMode, setPinMode] = useState<"set" | "unlock" | "remove" | null>(null);
  const [pin, setPin] = useState("");
  const [pinConfirm, setPinConfirm] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const [share, setShare] = useState<{ url: string; copied: boolean } | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [grantsOpen, setGrantsOpen] = useState(false);
  const [grants, setGrants] = useState<NoteGrantEntry[]>([]);
  const [grantEmail, setGrantEmail] = useState("");
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantNotice, setGrantNotice] = useState<string | null>(null);
  const [lockedConflicts, setLockedConflicts] = useState<LockedConflictCopy[]>([]);
  const [extrasOpen, setExtrasOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [mobileMetaOpen, setMobileMetaOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const exportWrapRef = useRef<HTMLDivElement>(null);
  const encryptSeqRef = useRef(0);
  const latestSeqByNoteRef = useRef<Record<string, number>>({});
  const pendingEncryptRef = useRef<{ noteId: string; promise: Promise<string | null> } | null>(null);
  const unlockedKeysRef = useRef<Record<string, { lockHash: string; key: CryptoKey }>>({});
  const lastEncryptedBodyRef = useRef<Record<string, string>>({});
  const failedPinAttemptsRef = useRef<Record<string, { count: number; unlockAfter: number }>>({});
  const activeNoteIdRef = useRef<string | null>(note?.id ?? null);
  const titleInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    onPinModalOpenChange?.(pinMode === "set");
  }, [pinMode, onPinModalOpenChange]);

  function lockSingleNote(targetId: string) {
    delete unlockedKeysRef.current[targetId];
    delete lastEncryptedBodyRef.current[targetId];
    setUnlocked((current) => {
      const copy = { ...current };
      delete copy[targetId];
      return copy;
    });
    setDecryptedBodies((current) => {
      const copy = { ...current };
      delete copy[targetId];
      return copy;
    });
  }

  useEffect(() => {
    let lockTimer: number | null = null;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (lockTimer !== null) window.clearTimeout(lockTimer);
        lockTimer = window.setTimeout(() => {
          const finalize = () => {
            unlockedKeysRef.current = {};
            lastEncryptedBodyRef.current = {};
            setUnlocked({});
            setDecryptedBodies({});
          };
          const pending = pendingEncryptRef.current;
          if (pending) {
            void pending.promise.finally(finalize);
          } else {
            finalize();
          }
        }, 60_000);
      } else if (lockTimer !== null) {
        window.clearTimeout(lockTimer);
        lockTimer = null;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (lockTimer !== null) window.clearTimeout(lockTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!exportOpen && !mobileMoreOpen) return;
    const close = (event: MouseEvent) => {
      if (exportOpen && !exportWrapRef.current?.contains(event.target as Node)) {
        setExportOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setExportOpen(false);
      setMobileMoreOpen(false);
    };
    document.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [exportOpen, mobileMoreOpen]);

  useEffect(() => {
    if (!pinMode && !grantsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (pinMode && !pinBusy) {
        setPinMode(null);
        setPin("");
        setPinConfirm("");
        setPinError(null);
      } else if (grantsOpen) {
        setGrantsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [pinMode, pinBusy, grantsOpen]);

  useEffect(() => {
    activeNoteIdRef.current = note?.id ?? null;
    encryptSeqRef.current += 1;
    queueMicrotask(() => {
      setShare(null);
      setShareError(null);
      setGrantNotice(null);
      setLockedConflicts([]);
      setPinMode(null);
      setPin("");
      setPinConfirm("");
      setPinError(null);
      setGrantsOpen(false);
      setExportOpen(false);
      setMobileMoreOpen(false);
    });
  }, [note?.id]);

  const locked = Boolean(note?.lockHash) && !(note ? unlocked[note.id] : false);
  const readOnly = note?.shared === true;
  const isTrashed = Boolean(note?.deletedAt);
  const isForeignWorkspaceNote = Boolean(
    note?.workspaceId && currentUserId && note.userId !== currentUserId,
  );
  const displayBody =
    note && note.lockHash && isEncryptedBody(note.body)
      ? (decryptedBodies[note.id] ?? "")
      : (note?.body ?? "");

  // Refresh decrypted body when an unlocked note receives a remote Realtime ciphertext update.
  useEffect(() => {
    if (!note || locked || !note.lockHash || !isEncryptedBody(note.body)) return;
    const cached = unlockedKeysRef.current[note.id];
    if (!cached) return;
    if (cached.lockHash !== note.lockHash) {
      const targetId = note.id;
      delete unlockedKeysRef.current[targetId];
      delete lastEncryptedBodyRef.current[targetId];
      queueMicrotask(() => {
        setUnlocked((current) => {
          const copy = { ...current };
          delete copy[targetId];
          return copy;
        });
        setDecryptedBodies((current) => {
          const copy = { ...current };
          delete copy[targetId];
          return copy;
        });
      });
      return;
    }
    if (lastEncryptedBodyRef.current[note.id] === note.body) return;

    let cancelled = false;
    const targetId = note.id;
    const ciphertext = note.body;
    void decryptBodyWithKey(ciphertext, cached.key, targetId).then((plaintext) => {
      if (cancelled || activeNoteIdRef.current !== targetId || plaintext === null) return;
      lastEncryptedBodyRef.current[targetId] = ciphertext;
      setDecryptedBodies((current) => ({ ...current, [targetId]: plaintext }));
    });
    return () => {
      cancelled = true;
    };
  }, [note, locked]);

  useEffect(() => {
    if (!note?.id || !note.lockHash || locked) {
      queueMicrotask(() => setLockedConflicts([]));
      return;
    }
    const targetId = note.id;
    queueMicrotask(() => setGrants([]));
    const load = () => {
      const db = getNotesDatabase();
      if (!db) return;
      void new NotesRepository(db)
        .listLockedConflictCopies(targetId)
        .then((items) => {
          if (activeNoteIdRef.current === targetId) {
            setLockedConflicts(items);
          }
        })
        .catch(() => {});
    };
    load();
    const onConflict = (event: Event) => {
      const detail = (event as CustomEvent<{ noteId?: string }>).detail;
      if (!detail?.noteId || detail.noteId === targetId) {
        load();
      }
    };
    window.addEventListener("tether:locked-conflict", onConflict);
    return () => window.removeEventListener("tether:locked-conflict", onConflict);
  }, [note?.id, note?.lockHash, locked]);

  // Sync uncontrolled title input on remote Realtime updates without disrupting active typing.
  const currentNoteTitle = note?.title;
  useEffect(() => {
    const input = titleInputRef.current;
    if (!input || currentNoteTitle === undefined) return;
    if (document.activeElement !== input && input.value !== currentNoteTitle) {
      input.value = currentNoteTitle;
    }
  }, [currentNoteTitle]);

  function noteSlug(target: Note): string {
    return (
      displayTitle(target)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60) || "note"
    );
  }

  function exportSingleNote(format: "md" | "txt" | "json" | "pdf") {
    if (!note || locked) return;
    setExportOpen(false);
    const unlockedView: Note = { ...note, body: displayBody };
    const slug = noteSlug(unlockedView);
    if (format === "md") {
      downloadText(`${slug}.md`, noteToMarkdown(unlockedView), "text/markdown");
    } else if (format === "txt") {
      downloadText(`${slug}.txt`, noteToTxt(unlockedView), "text/plain");
    } else if (format === "json") {
      const jsonNote = note.lockHash ? note : unlockedView;
      downloadText(`${slug}.json`, exportNotesJson([jsonNote]), "application/json");
    } else if (format === "pdf") {
      window.print();
    }
  }

  function handleBodyEdit(html: string) {
    if (!note) return;
    if (note.lockHash) {
      const targetNoteId = note.id;
      const lockHash = note.lockHash;
      const cached = unlockedKeysRef.current[targetNoteId];
      const cachedKey = cached && cached.lockHash === lockHash ? cached.key : null;
      if (!cachedKey) {
        lockSingleNote(targetNoteId);
        return;
      }
      setDecryptedBodies((current) => ({ ...current, [targetNoteId]: html }));
      encryptSeqRef.current += 1;
      const seq = encryptSeqRef.current;
      latestSeqByNoteRef.current[targetNoteId] = seq;
      const encryptPromise = encryptBodyWithKey(html, cachedKey, targetNoteId);
      const tracked = encryptPromise.then((ciphertext): string | null => {
        if (latestSeqByNoteRef.current[targetNoteId] !== seq) return null;
        lastEncryptedBodyRef.current[targetNoteId] = ciphertext;
        if (activeNoteIdRef.current === targetNoteId) {
          onChange({ body: ciphertext });
        } else {
          onCommitNoteBody?.(targetNoteId, ciphertext);
        }
        return ciphertext;
      });
      pendingEncryptRef.current = { noteId: targetNoteId, promise: tracked };
      void tracked.finally(() => {
        if (pendingEncryptRef.current?.promise === tracked) {
          pendingEncryptRef.current = null;
        }
      });
      return;
    }
    onChange({ body: html });
  }

  function handleSaveAction() {
    const pending = pendingEncryptRef.current;
    if (note && pending && pending.noteId === note.id) {
      void pending.promise.then((ciphertext) => {
        if (ciphertext !== null && activeNoteIdRef.current === note.id && onCommitNoteBody) {
          onCommitNoteBody(note.id, ciphertext);
          return;
        }
        onSave();
      });
      return;
    }
    onSave();
  }

  async function openPinModal(next: "set" | "unlock" | "remove") {
    setPin("");
    setPinConfirm("");
    setPinError(null);
    setPinMode(next);
  }

  async function submitPin() {
    if (!note || !pinMode || pinBusy) return;
    const targetNoteId = note.id;
    const targetNoteBody = note.body;
    const targetLockHash = note.lockHash;
    const targetDisplayBody = displayBody;
    const mode = pinMode;
    const enteredPin = pin;

    if (mode !== "set") {
      const backoff = failedPinAttemptsRef.current[targetNoteId];
      if (backoff && Date.now() < backoff.unlockAfter) {
        const waitSec = Math.max(1, Math.ceil((backoff.unlockAfter - Date.now()) / 1000));
        setPinError(`Too many wrong attempts. Wait ${waitSec}s and try again.`);
        return;
      }
    }

    const minPinLength = mode === "set" ? 8 : 4;
    if (enteredPin.length < minPinLength || enteredPin.trim().length === 0) {
      setPinError(`Use at least ${minPinLength} characters.`);
      return;
    }
    if (mode === "set" && enteredPin !== pinConfirm) {
      setPinError("PINs do not match.");
      return;
    }

    setPinBusy(true);
    try {
      if (mode === "set") {
        const secret = await createLockSecret(enteredPin);
        const aesKey = await deriveLockedBodyKey(enteredPin, secret);
        const encrypted = await encryptBodyWithKey(targetDisplayBody, aesKey, targetNoteId);
        if (new TextEncoder().encode(encrypted).byteLength > 1_800_000) {
          setPinError("This note is too large to encrypt (1.8 MB limit). Move large files to Attachments first.");
          return;
        }
        if (activeNoteIdRef.current !== targetNoteId) return;
        unlockedKeysRef.current[targetNoteId] = { lockHash: secret, key: aesKey };
        lastEncryptedBodyRef.current[targetNoteId] = encrypted;
        setDecryptedBodies((current) => ({ ...current, [targetNoteId]: targetDisplayBody }));
        setUnlocked((current) => ({ ...current, [targetNoteId]: true }));
        onChange({ lockHash: secret, body: encrypted, workspaceId: null });
      } else {
        let aesKey: CryptoKey | null = null;
        let plaintext: string | null = null;
        if (targetLockHash && isEncryptedBody(targetNoteBody)) {
          try {
            aesKey = await deriveLockedBodyKey(enteredPin, targetLockHash);
            plaintext = await decryptBodyWithKey(targetNoteBody, aesKey, targetNoteId);
          } catch {
            plaintext = null;
          }
        } else if (targetLockHash) {
          plaintext = await decryptLockedBody(targetNoteBody, enteredPin, targetLockHash, targetNoteId);
        }
        if (activeNoteIdRef.current !== targetNoteId) return;
        if (plaintext === null) {
          const prev = failedPinAttemptsRef.current[targetNoteId]?.count ?? 0;
          const nextCount = prev + 1;
          const delayMs = nextCount >= 3 ? Math.min(15_000, 1000 * 2 ** (nextCount - 3)) : 0;
          failedPinAttemptsRef.current[targetNoteId] = {
            count: nextCount,
            unlockAfter: Date.now() + delayMs,
          };
          setPinError(
            delayMs > 0
              ? `Wrong PIN. Wait ${Math.ceil(delayMs / 1000)}s before retrying.`
              : "Wrong PIN. Try again.",
          );
          return;
        }
        delete failedPinAttemptsRef.current[targetNoteId];
        if (mode === "unlock") {
          if (!aesKey && targetLockHash) {
            aesKey = await deriveLockedBodyKey(enteredPin, targetLockHash);
          }
          if (activeNoteIdRef.current !== targetNoteId) return;
          if (aesKey && targetLockHash) {
            unlockedKeysRef.current[targetNoteId] = { lockHash: targetLockHash, key: aesKey };
          }
          setDecryptedBodies((current) => ({ ...current, [targetNoteId]: plaintext }));
          setUnlocked((current) => ({ ...current, [targetNoteId]: true }));
          // Transparently upgrade legacy unencrypted locked notes to AES-256-GCM (enc:v2 with noteId AAD).
          if (targetLockHash && !isEncryptedBody(targetNoteBody) && !readOnly) {
            const encrypted = aesKey
              ? await encryptBodyWithKey(plaintext, aesKey, targetNoteId)
              : await encryptLockedBody(plaintext, enteredPin, targetLockHash, targetNoteId);
            if (activeNoteIdRef.current !== targetNoteId) return;
            lastEncryptedBodyRef.current[targetNoteId] = encrypted;
            onChange({ body: encrypted });
          } else if (isEncryptedBody(targetNoteBody)) {
            lastEncryptedBodyRef.current[targetNoteId] = targetNoteBody;
          }
        } else {
          lockSingleNote(targetNoteId);
          onChange({ lockHash: null, body: plaintext });
        }
      }

      if (activeNoteIdRef.current === targetNoteId) {
        setPinMode(null);
        setPin("");
        setPinConfirm("");
      }
    } finally {
      setPinBusy(false);
    }
  }

  async function copyShareLink() {
    if (!note) return;

    if (!note.userId) {
      setShareError("Sign in before sharing a note.");
      return;
    }

    const client = safeGetSyncClient();
    if (!client) {
      setShareError("Sharing needs the sync API configuration.");
      return;
    }

    setShareBusy(true);
    setShareError(null);

    try {
      const token = await createShareLink(client, note.id);
      const origin =
        /^https?:\/\/(?:tauri\.localhost|app\.tethernotes\.local)$/i.test(window.location.origin) ||
        /^(?:tauri|capacitor):/i.test(window.location.origin)
          ? (process.env.NEXT_PUBLIC_APP_URL || "https://tethernotes.me")
          : window.location.origin;
      const url = `${origin}/s?t=${token}`;
      const copied = await copyTextToClipboard(url);

      setShare({ url, copied });
    } catch (error) {
      setShareError(error instanceof Error ? error.message : String(error));
    } finally {
      setShareBusy(false);
    }
  }

  async function openGrantsDialog() {
    if (!note || !note.userId) {
      setShareError("Sign in before sharing a note with someone.");
      return;
    }

    const client = safeGetSyncClient();
    if (!client) {
      setShareError("Sharing needs the sync API configuration.");
      return;
    }

    const targetNoteId = note.id;
    setGrants([]);
    setGrantsOpen(true);
    setShareError(null);
    setGrantNotice(null);
    setGrantBusy(true);

    try {
      const fetched = await listNoteGrants(client, targetNoteId);
      if (activeNoteIdRef.current === targetNoteId) {
        setGrants(fetched);
      }
    } catch (error) {
      if (activeNoteIdRef.current === targetNoteId) {
        setShareError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setGrantBusy(false);
    }
  }

  async function addGrant() {
    if (!note || !grantEmail.trim()) return;

    const client = safeGetSyncClient();
    if (!client) return;

    const targetEmail = grantEmail.trim().toLowerCase();
    setGrantBusy(true);
    setShareError(null);
    setGrantNotice(null);

    try {
      await grantNoteToEmail(client, note.id, targetEmail);
      const updatedGrants = await listNoteGrants(client, note.id);
      setGrants(updatedGrants);
      setGrantEmail("");
      if (updatedGrants.some((g) => g.email.toLowerCase() === targetEmail)) {
        setGrantNotice(`Shared with ${targetEmail}.`);
      } else {
        setGrantNotice(
          `Could not add ${targetEmail} — the recipient must sign up for a Tether Notes account first, then share again.`,
        );
      }
    } catch (error) {
      setShareError(error instanceof Error ? error.message : String(error));
    } finally {
      setGrantBusy(false);
    }
  }

  async function removeGrant(granteeId: string) {
    if (!note) return;

    const client = safeGetSyncClient();
    if (!client) return;

    setGrantBusy(true);
    setShareError(null);

    try {
      await revokeNoteGrant(client, note.id, granteeId);
      setGrants(await listNoteGrants(client, note.id));
    } catch (error) {
      setShareError(error instanceof Error ? error.message : String(error));
    } finally {
      setGrantBusy(false);
    }
  }

  return (
    <section
      className="note-editor-pane"
      data-mobile-hidden={hiddenOnMobile}
      data-locked-note={note?.lockHash ? "true" : undefined}
      aria-label="Note editor"
    >
      {note ? (
        <>
          <header className="editor-toolbar">
            <button className="icon-button mobile-back" type="button" onClick={onBack} aria-label="Back to notes">
              <ChevronLeft aria-hidden="true" />
            </button>
            {onToggleFocusMode ? (
              <button
                className={focusMode ? "icon-button focus-toggle is-active" : "icon-button focus-toggle"}
                type="button"
                onClick={onToggleFocusMode}
                aria-label={focusMode ? "Exit Focus mode" : "Enter Focus mode"}
                aria-pressed={focusMode}
                title={focusMode ? "Exit Focus mode (Ctrl/Cmd + \\)" : "Focus / Zen mode (Ctrl/Cmd + \\)"}
              >
                {focusMode ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
              </button>
            ) : null}
            <span
              className="editor-save-state"
              data-attention={isDirty || note.syncStatus === "error" ? "true" : undefined}
              role="status"
            >
              {noteStateLabel(note, isDirty, isLocalOnly)}
            </span>
            <div className="editor-actions desktop-editor-actions">
              <div className="export-control" ref={exportWrapRef}>
                <button
                  className={exportOpen ? "icon-button is-active" : "icon-button"}
                  type="button"
                  onClick={() => setExportOpen((value) => !value)}
                  aria-label="Export note"
                  aria-expanded={exportOpen}
                  title="Export note (.md / .txt / .json / PDF)"
                  disabled={locked}
                >
                  <Download aria-hidden="true" />
                </button>
                {exportOpen && !locked ? (
                  <div className="export-menu" role="menu" aria-label="Export format">
                    <button type="button" role="menuitem" onClick={() => exportSingleNote("md")}>
                      <FileText aria-hidden="true" /> Markdown (.md)
                    </button>
                    <button type="button" role="menuitem" onClick={() => exportSingleNote("txt")}>
                      <FileText aria-hidden="true" /> Plain text (.txt)
                    </button>
                    <button type="button" role="menuitem" onClick={() => exportSingleNote("json")}>
                      <Download aria-hidden="true" /> Note JSON (.json)
                    </button>
                    <button type="button" role="menuitem" onClick={() => exportSingleNote("pdf")}>
                      <Printer aria-hidden="true" /> Print / Save as PDF
                    </button>
                  </div>
                ) : null}
              </div>
              {readOnly ? null : (
                <>
                  {onDuplicate ? (
                    <button
                      className="icon-button"
                      type="button"
                      onClick={() => onDuplicate(displayBody)}
                      aria-label="Duplicate note"
                      title="Duplicate note"
                      disabled={locked || isTrashed}
                    >
                      <CopyPlus aria-hidden="true" />
                    </button>
                  ) : null}
                  <ReminderControl note={note} readOnly={readOnly || isTrashed} onChange={onChange} />
                  <button
                    className="icon-button"
                    type="button"
                    onClick={() => void copyShareLink()}
                    aria-label="Copy share link"
                    title={
                      isForeignWorkspaceNote
                        ? "Only the note owner can create a share link"
                        : note.lockHash
                          ? "Locked notes cannot be shared by link"
                          : "Copy share link"
                    }
                    disabled={shareBusy || locked || Boolean(note.lockHash) || isTrashed || isForeignWorkspaceNote}
                  >
                    {shareBusy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Link2 aria-hidden="true" />}
                  </button>
                  <button
                    className="icon-button"
                    type="button"
                    onClick={() => void openGrantsDialog()}
                    aria-label="Share with user"
                    title={
                      isForeignWorkspaceNote
                        ? "Only the note owner can share this workspace note"
                        : note.lockHash
                          ? "Locked notes cannot be shared by email"
                          : "Share with a user by email (read-only for them)"
                    }
                    disabled={locked || Boolean(note.lockHash) || isTrashed || isForeignWorkspaceNote}
                  >
                    <UserPlus aria-hidden="true" />
                  </button>
                  {note.lockHash && !locked ? (
                    <button
                      className="icon-button"
                      type="button"
                      onClick={() => {
                        handleSaveAction();
                        lockSingleNote(note.id);
                      }}
                      aria-label="Lock note now"
                      title="Lock note now (keep PIN protection)"
                      disabled={isForeignWorkspaceNote || isTrashed}
                    >
                      <Lock aria-hidden="true" />
                    </button>
                  ) : null}
                  <button
                    className="icon-button"
                    type="button"
                    onClick={() => void openPinModal(note.lockHash ? "remove" : "set")}
                    aria-label={note.lockHash ? "Remove note lock" : "Lock note"}
                    title={isForeignWorkspaceNote ? "Only the note owner can lock or unlock this workspace note" : note.lockHash ? "Remove PIN lock permanently" : "Encrypt note with PIN"}
                    aria-pressed={Boolean(note.lockHash)}
                    disabled={isForeignWorkspaceNote || isTrashed}
                  >
                    {note.lockHash ? <LockOpen aria-hidden="true" /> : <Lock aria-hidden="true" />}
                  </button>
                  <button className="icon-button" type="button" onClick={handleSaveAction} aria-label="Save note" title="Save (Ctrl or Cmd + S)" disabled={isTrashed}>
                    <Save aria-hidden="true" />
                  </button>
                  <button className="icon-button" type="button" onClick={onTogglePin} aria-label={note.isPinned ? "Unpin note" : "Pin note"} title={note.isPinned ? "Unpin" : "Pin"} disabled={isTrashed}>
                    {note.isPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
                  </button>
                  <button className="icon-button" type="button" onClick={onToggleArchive} aria-label={note.isArchived ? "Restore note" : "Archive note"} title={note.isArchived ? "Restore" : "Archive"} disabled={isTrashed}>
                    {note.isArchived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
                  </button>
                  <button className="icon-button danger-button" type="button" onClick={onDelete} aria-label="Delete note" title="Delete" disabled={isTrashed}>
                    <Trash2 aria-hidden="true" />
                  </button>
                </>
              )}
            </div>
            <div className="editor-actions mobile-editor-actions">
              {!readOnly ? (
                <>
                  <ReminderControl note={note} readOnly={readOnly || isTrashed} onChange={onChange} />
                  <button
                    className={note.isPinned ? "icon-button is-active" : "icon-button"}
                    type="button"
                    onClick={onTogglePin}
                    aria-label={note.isPinned ? "Unpin note" : "Pin note"}
                    aria-pressed={note.isPinned}
                    disabled={isTrashed}
                  >
                    {note.isPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
                  </button>
                </>
              ) : null}
              {!locked ? (
                <button
                  className={mobileMetaOpen ? "icon-button is-active" : "icon-button"}
                  type="button"
                  onClick={() => setMobileMetaOpen((value) => !value)}
                  aria-label="Toggle note details"
                  aria-expanded={mobileMetaOpen}
                >
                  <SlidersHorizontal aria-hidden="true" />
                </button>
              ) : null}
              <button
                className={mobileMoreOpen ? "icon-button is-active" : "icon-button"}
                type="button"
                onClick={() => setMobileMoreOpen(true)}
                aria-label="More note actions"
                aria-expanded={mobileMoreOpen}
              >
                <MoreHorizontal aria-hidden="true" />
              </button>
            </div>
          </header>

          {readOnly ? (
            <div className="trash-banner" role="status">
              <span>Shared with you by {note.ownerEmail ?? "the owner"} · read-only</span>
              {onLeaveSharedNote ? (
                <button type="button" className="danger-link" onClick={onLeaveSharedNote}>
                  Leave shared note
                </button>
              ) : null}
            </div>
          ) : null}

          {note.deletedAt ? (
            <div className="trash-banner" role="status">
              <span>
                {trashDaysLeft(note) <= 0 ? "In trash · deleting now" : `In trash · ${trashDaysLeft(note)} days left before permanent deletion`}
              </span>
              {readOnly ? null : (
                <>
                  <button type="button" onClick={onRestore}>Restore</button>
                  {isForeignWorkspaceNote ? null : (
                    <button type="button" className="danger-link" onClick={onDeleteForever}>Delete forever</button>
                  )}
                </>
              )}
            </div>
          ) : null}
          {note.isArchived ? (
            <div className="archive-notice">
              This note is archived.
              {readOnly || isTrashed ? null : (
                <button type="button" onClick={onToggleArchive}>Restore</button>
              )}
            </div>
          ) : null}

          {share ? (
            <div className="share-banner" role="status">
              <span className="share-banner-label">
                {share.copied ? "Link copied" : "Share link ready"}
              </span>
              <code className="share-banner-url">{share.url}</code>
              <button
                type="button"
                onClick={() => {
                  void copyTextToClipboard(share.url).then((ok) => {
                    if (ok) setShare((current) => (current ? { ...current, copied: true } : current));
                  });
                }}
              >
                Copy
              </button>
              <button
                type="button"
                onClick={() => {
                  const client = safeGetSyncClient();
                  if (note && client) {
                    void revokeShareLink(client, note.id)
                      .then(() => setShare(null))
                      .catch((error: unknown) => setShareError(error instanceof Error ? error.message : String(error)));
                  } else {
                    setShare(null);
                  }
                }}
              >
                Revoke
              </button>
              <button type="button" onClick={() => setShare(null)}>Dismiss</button>
            </div>
          ) : null}

          {shareError ? (
            <div className="storage-error" role="alert">
              <span>{shareError}</span>
              <button type="button" onClick={() => setShareError(null)}>Dismiss</button>
            </div>
          ) : null}

          {!locked && lockedConflicts.length > 0 ? (
            <div className="storage-error" role="status">
              <span>
                A conflicting locked edit from another device was saved locally ({lockedConflicts.length}).
              </span>
              {onDuplicate ? (
                <button
                  type="button"
                  onClick={() => {
                    const conflict = lockedConflicts[0];
                    const cached = note ? unlockedKeysRef.current[note.id] : undefined;
                    if (!conflict || !cached) return;
                    void (async () => {
                      const plain = isEncryptedBody(conflict.body)
                        ? await decryptBodyWithKey(conflict.body, cached.key, conflict.id)
                        : conflict.body;
                      if (plain === null) {
                        setShareError("Could not decrypt conflict copy with current PIN.");
                        return;
                      }
                      const created = await onDuplicate(plain);
                      if (created === false) return;
                      const db = getNotesDatabase();
                      if (db && note) {
                        await new NotesRepository(db).dismissLockedConflictCopy(
                          note.id,
                          conflict.conflictId,
                        );
                        setLockedConflicts((prev) =>
                          prev.filter((item) => item.conflictId !== conflict.conflictId),
                        );
                      }
                    })();
                  }}
                >
                  Open as new note
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  const conflict = lockedConflicts[0];
                  const db = getNotesDatabase();
                  if (!conflict || !db || !note) return;
                  void new NotesRepository(db)
                    .dismissLockedConflictCopy(note.id, conflict.conflictId)
                    .then(() => {
                      setLockedConflicts((prev) =>
                        prev.filter((item) => item.conflictId !== conflict.conflictId),
                      );
                    });
                }}
              >
                Dismiss
              </button>
            </div>
          ) : null}

          {locked ? (
            <div className="lock-overlay">
              <Lock aria-hidden="true" />
              <h2>This note is locked</h2>
              <p>Enter the PIN to decrypt and edit it on this device.</p>
              <button className="primary-button" type="button" onClick={() => void openPinModal("unlock")}>
                Unlock note
              </button>
            </div>
          ) : (
            <>
              <div className="editor-fields">
                <label className="sr-only" htmlFor="note-title">Note title</label>
                <input
                  ref={titleInputRef}
                  key={`title-${note.id}`}
                  id="note-title"
                  className="title-input"
                  defaultValue={note.title}
                  readOnly={note.deletedAt !== null || readOnly}
                  onChange={(event) => onChange({ title: event.target.value })}
                  onBlur={() => {
                    if (!isDirty && titleInputRef.current && titleInputRef.current.value !== note.title) {
                      titleInputRef.current.value = note.title;
                    }
                  }}
                  placeholder="Untitled note"
                  autoComplete="off"
                  maxLength={500}
                />
                <div
                  className={mobileMetaOpen ? "editor-meta-bar is-mobile-open" : "editor-meta-bar"}
                  aria-label="Note metadata"
                >
                  <WorkspaceSelect
                    note={note}
                    workspaces={workspaces}
                    readOnly={readOnly || isTrashed || isForeignWorkspaceNote}
                    onChange={onChange}
                  />
                  <FolderInput
                    note={note}
                    folders={folders}
                    readOnly={readOnly || note.deletedAt !== null}
                    onChange={onChange}
                  />
                  <TagChipsBar
                    key={note.id}
                    note={note}
                    readOnly={readOnly || note.deletedAt !== null}
                    onChange={onChange}
                  />
                  <button
                    type="button"
                    className={extrasOpen ? "meta-pill meta-action-pill is-active" : "meta-pill meta-action-pill"}
                    onClick={() => setExtrasOpen((open) => !open)}
                    aria-pressed={extrasOpen}
                    title="Attachments, voice note & AI summary"
                  >
                    <Paperclip aria-hidden="true" />
                    <Sparkles aria-hidden="true" />
                    <span>Files & AI</span>
                  </button>
                </div>
                {extrasOpen ? (
                  <div className="editor-extras">
                    <AttachmentsPanel note={note} currentUserId={currentUserId} client={safeGetSyncClient()} readOnly={readOnly || note.deletedAt !== null} />
                    <AiSummaryPanel note={{ ...note, body: displayBody }} readOnly={readOnly} />
                  </div>
                ) : null}
                <RichEditor
                  key={note.id}
                  readOnly={note.deletedAt !== null || readOnly}
                  isDirty={isDirty}
                  value={displayBody}
                  allNotes={allNotes}
                  currentNoteId={note.id}
                  onOpenNoteById={onOpenNoteById}
                  onChange={handleBodyEdit}
                  onSaveShortcut={handleSaveAction}
                />
              </div>
            </>
          )}

          {grantsOpen && !readOnly ? (
            <div className="pin-backdrop" role="dialog" aria-modal="true" aria-label="Share with users">
              <div className="pin-dialog members-dialog">
                <h2>Share with a user</h2>
                <p>
                  Share read-only access by registered Tether Notes account email.
                </p>
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void addGrant();
                  }}
                >
                  <div className="members-invite-row">
                    <label className="sr-only" htmlFor="grant-email">Email</label>
                    <input
                      id="grant-email"
                      type="email"
                      autoFocus
                      autoComplete="off"
                      value={grantEmail}
                      onChange={(event) => setGrantEmail(event.target.value)}
                      placeholder="name@example.com"
                    />
                    <button className="primary-button" type="submit" disabled={grantBusy || !grantEmail.trim()}>
                      {grantBusy ? "Working…" : "Share"}
                    </button>
                  </div>
                  {shareError ? <p className="form-error" role="alert">{shareError}</p> : null}
                  {grantNotice ? <p className="form-message form-success" role="status">{grantNotice}</p> : null}
                </form>
                {grants.length > 0 ? (
                  <ul className="grant-list">
                    {grants.map((grant) => (
                      <li key={grant.granteeId}>
                        <span className="grant-who">
                          <span className="grant-email" title={grant.email}>{grant.email}</span>
                        </span>
                        <button
                          type="button"
                          className="grant-remove"
                          disabled={grantBusy}
                          onClick={() => void removeGrant(grant.granteeId)}
                        >
                          <X aria-hidden="true" /> Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="grant-empty">Not shared with anyone yet.</p>
                )}
                <div className="members-footer">
                  <span />
                  <button className="secondary-button" type="button" onClick={() => setGrantsOpen(false)}>Close</button>
                </div>
              </div>
            </div>
          ) : null}

          {pinMode ? (
            <div className="pin-backdrop" role="dialog" aria-modal="true" aria-label="Note PIN">
              <form
                className="pin-dialog"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitPin();
                }}
              >
                <h2>{pinMode === "set" ? "Lock this note" : pinMode === "unlock" ? "Unlock note" : "Remove lock"}</h2>
                <p>
                  {pinMode === "set"
                    ? "Choose a PIN or passphrase with at least 8 characters. The note body is encrypted with AES-256-GCM and kept in Personal (not shared workspaces)."
                    : pinMode === "unlock"
                      ? "Enter the PIN you set for this note."
                      : "Enter the current PIN to decrypt and remove the lock."}
                </p>
                <label className="sr-only" htmlFor="note-pin">PIN</label>
                <input
                  id="note-pin"
                  type="password"
                  autoFocus
                  autoComplete="off"
                  value={pin}
                  onChange={(event) => setPin(event.target.value)}
                  placeholder="PIN"
                />
                {pinMode === "set" ? (
                  <>
                    <label className="sr-only" htmlFor="note-pin-confirm">Confirm PIN</label>
                    <input
                      id="note-pin-confirm"
                      type="password"
                      autoComplete="off"
                      value={pinConfirm}
                      onChange={(event) => setPinConfirm(event.target.value)}
                      placeholder="Confirm PIN"
                    />
                  </>
                ) : null}
                {pinError ? <p className="form-error" role="alert">{pinError}</p> : null}
                <div className="pin-actions">
                  <button className="secondary-button" type="button" disabled={pinBusy} onClick={() => setPinMode(null)}>Cancel</button>
                  <button className="primary-button" type="submit" disabled={pinBusy}>{pinBusy ? "Working…" : "Confirm"}</button>
                </div>
              </form>
            </div>
          ) : null}
          {mobileMoreOpen && typeof document !== "undefined"
            ? createPortal(
                <div
                  className="mobile-more-backdrop"
                  onClick={() => setMobileMoreOpen(false)}
                >
                  <div
                    className="mobile-more-sheet"
                    role="menu"
                    aria-label="Note actions"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <div className="mobile-more-header">
                      <span>
                        Note actions · {locked ? "Locked" : `${countWords(displayBody)} words`}
                      </span>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => setMobileMoreOpen(false)}
                        aria-label="Close actions"
                      >
                        <X aria-hidden="true" />
                      </button>
                    </div>
                    {!readOnly ? (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            handleSaveAction();
                            setMobileMoreOpen(false);
                          }}
                          disabled={isTrashed}
                        >
                          <Save aria-hidden="true" /> Save now
                        </button>
                        {onDuplicate ? (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              onDuplicate(displayBody);
                              setMobileMoreOpen(false);
                            }}
                            disabled={locked || isTrashed}
                          >
                            <CopyPlus aria-hidden="true" /> Duplicate note
                          </button>
                        ) : null}
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMobileMoreOpen(false);
                            void copyShareLink();
                          }}
                          disabled={shareBusy || locked || Boolean(note.lockHash) || isTrashed || isForeignWorkspaceNote}
                        >
                          <Link2 aria-hidden="true" /> Copy share link
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMobileMoreOpen(false);
                            void openGrantsDialog();
                          }}
                          disabled={locked || Boolean(note.lockHash) || isTrashed || isForeignWorkspaceNote}
                        >
                          <UserPlus aria-hidden="true" /> Share with user
                        </button>
                        {note.lockHash && !locked ? (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              handleSaveAction();
                              lockSingleNote(note.id);
                              setMobileMoreOpen(false);
                            }}
                            disabled={isForeignWorkspaceNote || isTrashed}
                          >
                            <Lock aria-hidden="true" /> Lock now
                          </button>
                        ) : null}
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMobileMoreOpen(false);
                            void openPinModal(note.lockHash ? "remove" : "set");
                          }}
                          disabled={isForeignWorkspaceNote || isTrashed}
                        >
                          {note.lockHash ? <LockOpen aria-hidden="true" /> : <Lock aria-hidden="true" />}
                          {note.lockHash ? "Remove PIN lock" : "Lock note with PIN"}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onToggleArchive();
                            setMobileMoreOpen(false);
                          }}
                          disabled={isTrashed}
                        >
                          {note.isArchived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
                          {note.isArchived ? "Restore from archive" : "Archive note"}
                        </button>
                        <div className="mobile-more-divider" />
                      </>
                    ) : null}
                    <button
                      type="button"
                      role="menuitem"
                      disabled={locked}
                      onClick={() => {
                        exportSingleNote("md");
                        setMobileMoreOpen(false);
                      }}
                    >
                      <FileText aria-hidden="true" /> Export Markdown (.md)
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={locked}
                      onClick={() => {
                        exportSingleNote("txt");
                        setMobileMoreOpen(false);
                      }}
                    >
                      <FileText aria-hidden="true" /> Export Plain text (.txt)
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={locked}
                      onClick={() => {
                        exportSingleNote("json");
                        setMobileMoreOpen(false);
                      }}
                    >
                      <Download aria-hidden="true" /> Export JSON (.json)
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={locked}
                      onClick={() => {
                        exportSingleNote("pdf");
                        setMobileMoreOpen(false);
                      }}
                    >
                      <Printer aria-hidden="true" /> Print / Save as PDF
                    </button>
                    {!readOnly ? (
                      <>
                        <div className="mobile-more-divider" />
                        <button
                          type="button"
                          role="menuitem"
                          className="is-danger"
                          disabled={isTrashed}
                          onClick={() => {
                            onDelete();
                            setMobileMoreOpen(false);
                          }}
                        >
                          <Trash2 aria-hidden="true" /> Delete note
                        </button>
                      </>
                    ) : onLeaveSharedNote ? (
                      <>
                        <div className="mobile-more-divider" />
                        <button
                          type="button"
                          role="menuitem"
                          className="is-danger"
                          onClick={() => {
                            setMobileMoreOpen(false);
                            onLeaveSharedNote();
                          }}
                        >
                          <Trash2 aria-hidden="true" /> Leave shared note
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>,
                document.body,
              )
            : null}
        </>
      ) : (
        <div className="editor-empty-state">
          <FileText aria-hidden="true" />
          <h2>Select a note</h2>
          <p>Choose a note from the list or capture a new thought.</p>
          <div className="pin-actions">
            <button className="primary-button" type="button" onClick={onCreate}>New note</button>
            {focusMode && onToggleFocusMode ? (
              <button className="secondary-button" type="button" onClick={onToggleFocusMode}>
                Exit Focus mode
              </button>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
