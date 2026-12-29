"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { CloudflareSession, CloudflareTetherClient } from "@/lib/cloudflare/client";
import { ArrowUpRight, Check, LoaderCircle } from "lucide-react";
import { useNotesWorkspace } from "@/hooks/use-notes-workspace";
import { DEFAULT_GROUP, displayTitle, sortNotes } from "@/lib/notes/model";
import { miniPrefillFromSearch } from "@/lib/notes/mini";
import { bodyToPlainText, isHtmlBody } from "@/lib/notes/rich";
import { installDesktopClipboardBridge } from "@/lib/notes/clipboard";
import { createCloudflareSyncAdapter } from "@/lib/cloudflare/adapter";
import { getCloudflareBrowserClient } from "@/lib/cloudflare/client";

const isTauri = () =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function hasRichHtmlContent(body: string): boolean {
  return (
    isHtmlBody(body) &&
    /<(?:img|audio|table|ul|ol|pre|blockquote|mark|a|strong|em|u|s|code|h1|h2|h3|h4|hr|div\s+data-type=)/i.test(
      body,
    )
  );
}

async function hideWindow() {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().hide();
}

async function openMainWindow() {
  if (!isTauri()) {
    window.open("/", "_blank", "noopener");
    return;
  }
  const { Window } = await import("@tauri-apps/api/window");
  const existing = await Window.getByLabel("main");
  if (existing) {
    await existing.show();
    await existing.unminimize();
    await existing.setFocus();
  }
  await hideWindow();
}

function MiniWorkspace({ userId, client }: { userId: string | null; client: CloudflareTetherClient | null }) {
  const adapter = useMemo(
    () => (client ? createCloudflareSyncAdapter(client) : null),
    [client],
  );
  const workspace = useNotesWorkspace(userId, adapter, { enableMirror: false });
  const [text, setText] = useState("");
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const autoSaveRef = useRef(false);
  const editingBaseRef = useRef<string | null>(null);

  // Prefill from share sheet / iOS Shortcut query params (?title=&text=&url=&save=1).
  useEffect(() => {
    queueMicrotask(() => {
      const prefill = miniPrefillFromSearch(window.location.search);
      if (prefill.text) {
        setText(prefill.text);
        autoSaveRef.current = prefill.autoSave && isTauri();
      }
    });
  }, []);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  const recent = sortNotes(
    (workspace.notes ?? []).filter(
      (note) => !note.deletedAt && !note.lockHash && (!note.shared || Boolean(note.workspaceId)),
    ),
  ).slice(0, 3);

  async function save(noteId?: string) {
    const value = text.trim();
    if (!value || saving) return;

    const targetId = noteId ?? editingNoteId ?? undefined;
    setSaving(true);
    setSaveError(null);
    try {
      const [firstLine, ...rest] = value.split(/\r?\n/);
      const title = firstLine.slice(0, 500);
      const restBody = rest.join("\n").trim();
      const body = restBody || (firstLine.length > 500 ? firstLine : "");

      if (targetId) {
        const existing = workspace.notes?.find((note) => note.id === targetId);
        if (
          !existing ||
          existing.deletedAt ||
          existing.lockHash ||
          (existing.shared && !existing.workspaceId)
        ) {
          setSaveError("This note is locked, deleted, or read-only and cannot be updated.");
          return;
        }
        await workspace.saveNote({ ...existing, title, body }, editingBaseRef.current);
      } else {
        await workspace.createNote({ title, body, folder: DEFAULT_GROUP });
      }

      setText("");
      setEditingNoteId(null);
      editingBaseRef.current = null;
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1400);
      if (!targetId) await hideWindow();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  // Auto-save once the local store is ready (shortcut flow with save=1).
  useEffect(() => {
    if (autoSaveRef.current && !workspace.isLoading && text.trim()) {
      autoSaveRef.current = false;
      void save();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.isLoading, text]);

  return (
    <div className="mini-shell">
      <header className="mini-head" data-tauri-drag-region>
        <span className="mini-brand">Tether Notes</span>
        <span className="mini-sync">{workspace.syncState.phase}</span>
        {workspace.syncState.phase === "local-only" ? (
          <span className="mini-warn">Sign in in the main window to sync</span>
        ) : null}
        <button className="mini-open" type="button" onClick={() => void openMainWindow()}>
          Open workspace <ArrowUpRight aria-hidden="true" />
        </button>
      </header>

      <textarea
        ref={textareaRef}
        className="mini-input"
        value={text}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          if (!next.trim()) {
            setEditingNoteId(null);
            editingBaseRef.current = null;
          }
        }}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void save();
          }
          if (event.key === "Escape") void hideWindow();
        }}
        placeholder="Jot a thought… first line becomes the title"
        aria-label="Quick note"
      />

      {saveError ? <div className="storage-error" role="alert">{saveError}</div> : null}
      <div className="mini-actions">
        <span className="mini-hint">Ctrl+Enter to save · Esc to hide</span>
        {editingNoteId ? (
          <button
            className="secondary-button"
            type="button"
            onClick={() => {
              setEditingNoteId(null);
              editingBaseRef.current = null;
              setText("");
              textareaRef.current?.focus();
            }}
          >
            Cancel edit
          </button>
        ) : null}
        <button
          className="primary-button mini-save"
          type="button"
          onClick={() => void save()}
          disabled={saving || text.trim().length === 0}
        >
          {saving ? <LoaderCircle className="spin" aria-hidden="true" /> : saved ? <Check aria-hidden="true" /> : null}
          {saved ? "Saved" : editingNoteId ? "Update" : "Save"}
        </button>
      </div>

      {recent.length > 0 ? (
        <div className="mini-recent">
          <span className="mini-recent-label">Recent</span>
          {recent.map((note) => {
            const isRich = hasRichHtmlContent(note.body);
            return (
              <button
                key={note.id}
                type="button"
                title={isRich ? "Rich note — opens in main workspace" : "Edit in mini window"}
                onClick={() => {
                  if (isRich) {
                    void openMainWindow();
                    return;
                  }
                  const plain = isHtmlBody(note.body) ? bodyToPlainText(note.body) : note.body;
                  const combined = [note.title.trim(), plain.trim()].filter(Boolean).join("\n");
                  editingBaseRef.current = note.updatedAt;
                  setText(combined);
                  setEditingNoteId(note.id);
                  textareaRef.current?.focus();
                }}
              >
                {displayTitle(note)}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export default function MiniPage() {
  const [client, setClient] = useState<CloudflareTetherClient | null | undefined>(undefined);
  const [session, setSession] = useState<CloudflareSession | null>(null);
  const [sessionReady, setSessionReady] = useState(false);

  useEffect(() => installDesktopClipboardBridge(), []);

  useEffect(() => {
    let active = true;
    const activeClient = getCloudflareBrowserClient();
    // Client resolution is a browser-only external system, so it runs after mount.
    queueMicrotask(() => {
      if (!active) return;
      setClient(activeClient);
      if (!activeClient) setSessionReady(true);
    });
    if (!activeClient) {
      return () => {
        active = false;
      };
    }

    void activeClient.auth
      .getSession()
      .then(({ data }) => {
        if (!active) return;
        setSession(data.session);
      })
      .finally(() => {
        if (active) setSessionReady(true);
      });
    const { data } = activeClient.auth.onAuthStateChange((_event, next) => {
      if (!active) return;
      setSession(next);
      setSessionReady(true);
    });
    let authChannel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      authChannel = new BroadcastChannel("tether-auth");
      authChannel.onmessage = (event: MessageEvent<{ type?: string }>) => {
        if (!active) return;
        if (event.data?.type === "SIGNING_OUT") {
          setSession(null);
          setSessionReady(true);
        }
      };
    }
    return () => {
      active = false;
      data.subscription.unsubscribe();
      authChannel?.close();
    };
  }, []);

  if (client === undefined || !sessionReady) {
    return <main className="mini-shell mini-loading">Loading…</main>;
  }

  return (
    <MiniWorkspace
      key={session?.user.id ?? "local"}
      userId={session?.user.id ?? null}
      client={client}
    />
  );
}


