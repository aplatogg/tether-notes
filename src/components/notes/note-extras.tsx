"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { CloudflareTetherClient } from "@/lib/cloudflare/client";
import {
  Bell,
  BellOff,
  Briefcase,
  FileUp,
  Folder,
  LoaderCircle,
  Mic,
  Paperclip,
  Sparkles,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import {
  attachmentUrl,
  formatBytes,
  isAudioMime,
  isImageMime,
  listAttachments,
  removeAttachment,
  uploadAttachment,
  type NoteAttachment,
} from "@/lib/cloudflare/attachments";
import { loadAiConfig, saveAiConfig, summarizeText, type AiConfig } from "@/lib/ai/summary";
import { notePlainText } from "@/lib/notes/export";
import { normalizeTags } from "@/lib/notes/model";
import type { Note } from "@/lib/notes/types";

/* ---------- reminder ---------- */

export function ReminderControl({
  note,
  readOnly,
  onChange,
}: {
  note: Note;
  readOnly: boolean;
  onChange: (changes: Partial<Note>) => void;
}) {
  const [open, setOpen] = useState(false);
  const inputId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const value = note.reminderAt ? toLocalInput(note.reminderAt) : "";

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    if (document.activeElement !== input && input.value !== value) {
      input.value = value;
    }
  }, [value, open]);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | TouchEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("touchstart", close);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("touchstart", close);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (readOnly && !note.reminderAt) return null;

  return (
    <div className="reminder-control" ref={wrapRef}>
      <button
        className="icon-button"
        type="button"
        aria-label={note.reminderAt ? "Edit reminder" : "Set reminder"}
        title={note.reminderAt ? `Reminder ${new Date(note.reminderAt).toLocaleString()}` : "Set reminder"}
        aria-pressed={Boolean(note.reminderAt)}
        disabled={readOnly}
        onClick={() => !readOnly && setOpen((open) => !open)}
      >
        {note.reminderAt ? <Bell aria-hidden="true" /> : <BellOff aria-hidden="true" />}
      </button>
      {open && !readOnly ? (
        <div className="reminder-popover" role="dialog" aria-label="Reminder">
          <label htmlFor={inputId}>Remind me at</label>
          <input
            ref={inputRef}
            key={note.id}
            id={inputId}
            type="datetime-local"
            defaultValue={value}
            onChange={(event) => {
              const raw = event.target.value;
              if (!raw) {
                onChange({ reminderAt: null });
                return;
              }
              const parsed = new Date(raw);
              if (
                !Number.isNaN(parsed.getTime()) &&
                parsed.getFullYear() >= 1970 &&
                parsed.getFullYear() <= 9999
              ) {
                onChange({ reminderAt: parsed.toISOString() });
              }
            }}
          />
          {note.reminderAt ? (
            <button
              type="button"
              className="danger-link"
              onClick={() => {
                if (inputRef.current) inputRef.current.value = "";
                onChange({ reminderAt: null });
              }}
            >
              Clear reminder
            </button>
          ) : null}
          <button type="button" className="secondary-button" onClick={() => setOpen(false)}>
            Done
          </button>
        </div>
      ) : null}
    </div>
  );
}

function toLocalInput(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/* ---------- metadata bar pills (workspace, folder/group, tags) ---------- */

export function FolderInput({
  note,
  folders,
  readOnly,
  onChange,
}: {
  note: Note;
  folders: string[];
  readOnly: boolean;
  onChange: (changes: Partial<Note>) => void;
}) {
  return (
    <label className={note.folder ? "meta-pill is-filled" : "meta-pill"} title="Group / folder">
      <Folder aria-hidden="true" />
      <span className="sr-only">Folder</span>
      <input
        list="note-folders"
        defaultValue={note.folder ?? ""}
        key={`folder-${note.id}-${note.folder ?? ""}`}
        placeholder="Add group…"
        readOnly={readOnly}
        maxLength={60}
        onBlur={(event) => {
          const next = event.target.value.trim();
          if (next !== (note.folder ?? "")) {
            onChange({ folder: next });
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            onChange({ folder: event.currentTarget.value.trim() });
            event.currentTarget.blur();
          }
        }}
      />
      {note.folder && !readOnly ? (
        <button
          type="button"
          className="meta-pill-clear"
          aria-label="Clear group"
          title="Clear group"
          onClick={(event) => {
            event.preventDefault();
            onChange({ folder: "" });
          }}
        >
          <X aria-hidden="true" />
        </button>
      ) : null}
      <datalist id="note-folders">
        {folders.map((folder) => (
          <option key={folder} value={folder} />
        ))}
      </datalist>
    </label>
  );
}

export function WorkspaceSelect({
  note,
  workspaces,
  readOnly,
  onChange,
}: {
  note: Note;
  workspaces: { id: string; name: string }[];
  readOnly: boolean;
  onChange: (changes: Partial<Note>) => void;
}) {
  const locked = Boolean(note.lockHash);
  return (
    <label
      className={note.workspaceId ? "meta-pill is-filled" : "meta-pill"}
      title={locked ? "Locked notes stay in Personal — remove the lock before moving to a workspace" : "Workspace"}
    >
      <Briefcase aria-hidden="true" />
      <span className="sr-only">Workspace</span>
      <select
        aria-label="Workspace"
        value={note.workspaceId ?? ""}
        disabled={readOnly || locked}
        onChange={(event) => {
          if (locked) return;
          onChange({ workspaceId: event.target.value || null });
        }}
      >
        <option value="">Personal</option>
        {workspaces.map((workspace) => (
          <option key={workspace.id} value={workspace.id}>
            {workspace.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function TagChipsBar({
  note,
  readOnly,
  onChange,
}: {
  note: Note;
  readOnly: boolean;
  onChange: (changes: Partial<Note>) => void;
}) {
  const [draft, setDraft] = useState("");
  const tags = normalizeTags(note.tags);

  function addDraftTags(raw: string) {
    const parts = raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const next = normalizeTags([...tags, ...parts]);
    onChange({ tags: next });
    setDraft("");
  }

  function removeTag(target: string) {
    onChange({ tags: tags.filter((tag) => tag !== target) });
  }

  return (
    <div className="meta-tags-group" aria-label="Note tags">
      {tags.map((tag) => (
        <span key={tag} className="meta-tag-chip">
          <span className="meta-tag-hash">#</span>
          <span>{tag}</span>
          {!readOnly ? (
            <button
              type="button"
              className="meta-tag-remove"
              aria-label={`Remove tag ${tag}`}
              title={`Remove #${tag}`}
              onClick={() => removeTag(tag)}
            >
              <X aria-hidden="true" />
            </button>
          ) : null}
        </span>
      ))}
      {!readOnly ? (
        <label className="meta-pill meta-tag-input-pill" htmlFor="note-tags">
          <Tag aria-hidden="true" />
          <span className="sr-only">Add tag</span>
          <input
            id="note-tags"
            value={draft}
            placeholder={tags.length === 0 ? "Add tags…" : "+ tag"}
            maxLength={40}
            autoComplete="off"
            onChange={(event) => {
              const value = event.target.value;
              if (value.includes(",")) {
                addDraftTags(value);
              } else {
                setDraft(value);
              }
            }}
            onBlur={() => {
              if (draft.trim()) addDraftTags(draft);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                if (draft.trim()) addDraftTags(draft);
              } else if (event.key === "Backspace" && draft === "" && tags.length > 0) {
                event.preventDefault();
                removeTag(tags[tags.length - 1]);
              }
            }}
          />
        </label>
      ) : null}
    </div>
  );
}

/* ---------- attachments + voice ---------- */

export function AttachmentsPanel({
  note,
  currentUserId,
  client,
  readOnly,
}: {
  note: Note;
  currentUserId: string | null;
  client: CloudflareTetherClient | null;
  readOnly: boolean;
}) {
  const [attachments, setAttachments] = useState<NoteAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [recording, setRecording] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startingMicRef = useRef(false);
  const activeNoteIdRef = useRef(note.id);

  useEffect(() => {
    activeNoteIdRef.current = note.id;
    startingMicRef.current = false;
    queueMicrotask(() => {
      setAttachments([]);
      setUrls({});
      setError(null);
      setRecording(false);
      setBusy(false);
    });

    let active = true;
    if (client && note.userId) {
      void listAttachments(client, note.id)
        .then((rows) => {
          if (active) setAttachments(rows);
        })
        .catch((cause: unknown) => {
          if (active) setError(cause instanceof Error ? cause.message : String(cause));
        });
    }

    return () => {
      active = false;
      activeNoteIdRef.current = "";
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== "inactive") {
        recorder.onstop = null;
        recorder.ondataavailable = null;
        try {
          recorder.stop();
        } catch {
          // ignore cleanup stop errors
        }
      }
      recorderRef.current = null;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      }
    };
  }, [client, note.id, note.userId]);

  useEffect(() => {
    if (!client || attachments.length === 0) return;
    let active = true;
    const refreshUrls = async () => {
      const next: Record<string, string> = {};
      await Promise.all(
        attachments.map(async (row) => {
          try {
            const inlineMedia = isAudioMime(row.mime) || isImageMime(row.mime);
            next[row.id] = await attachmentUrl(
              client,
              row.path,
              3600,
              inlineMedia ? undefined : { download: row.name || true },
            );
          } catch {
            // Leave the row without a URL; the Open link retries on demand.
          }
        }),
      );
      if (active) setUrls(next);
    };
    void refreshUrls();
    const refreshTimer = window.setInterval(() => {
      void refreshUrls();
    }, 50 * 60 * 1000);
    return () => {
      active = false;
      window.clearInterval(refreshTimer);
    };
  }, [client, attachments]);

  async function handleFiles(files: FileList | null) {
    if (!client || !currentUserId || !files?.length) return;
    const targetNoteId = note.id;
    setBusy(true);
    setError(null);
    try {
      for (const file of Array.from(files)) {
        const uploaded = await uploadAttachment(client, targetNoteId, currentUserId, file, file.name);
        if (activeNoteIdRef.current === targetNoteId) {
          setAttachments((current) => [...current, uploaded]);
        }
      }
    } catch (cause) {
      startingMicRef.current = false;
      if (activeNoteIdRef.current === targetNoteId) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (activeNoteIdRef.current === targetNoteId) {
        setBusy(false);
      }
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function toggleRecording() {
    if (!client || !currentUserId) return;
    if (recording) {
      recorderRef.current?.stop();
      return;
    }
    if (startingMicRef.current) return;

    const targetNoteId = note.id;
    startingMicRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      startingMicRef.current = false;
      if (activeNoteIdRef.current !== targetNoteId) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        if (streamRef.current === stream) streamRef.current = null;
        if (recorderRef.current === recorder) recorderRef.current = null;
        if (activeNoteIdRef.current !== targetNoteId) return;

        setRecording(false);
        const mime = recorder.mimeType || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: mime });
        const extension = mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "m4a" : "webm";
        void (async () => {
          setBusy(true);
          try {
            const uploaded = await uploadAttachment(
              client,
              targetNoteId,
              currentUserId,
              blob,
              `voice-${new Date().toISOString().replace(/[:.]/gu, "-")}.${extension}`,
            );
            if (activeNoteIdRef.current === targetNoteId) {
              setAttachments((current) => [...current, uploaded]);
            }
          } catch (cause) {
            if (activeNoteIdRef.current === targetNoteId) {
              setError(cause instanceof Error ? cause.message : String(cause));
            }
          } finally {
            if (activeNoteIdRef.current === targetNoteId) {
              setBusy(false);
            }
          }
        })();
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch (cause) {
      startingMicRef.current = false;
      if (activeNoteIdRef.current === targetNoteId) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  }

  async function handleRemove(attachment: NoteAttachment) {
    if (!client) return;
    const targetNoteId = note.id;
    setBusy(true);
    try {
      await removeAttachment(client, attachment);
      if (activeNoteIdRef.current === targetNoteId) {
        setAttachments((current) => current.filter((row) => row.id !== attachment.id));
      }
    } catch (cause) {
      if (activeNoteIdRef.current === targetNoteId) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (activeNoteIdRef.current === targetNoteId) {
        setBusy(false);
      }
    }
  }

  if (!client || !note.userId) return null;

  return (
    <section className="attachments-panel" aria-label="Attachments">
      <header>
        <Paperclip aria-hidden="true" />
        <span>Attachments</span>
        {!readOnly ? (
          <>
            <button
              type="button"
              className="mini-action"
              onClick={() => fileInputRef.current?.click()}
              disabled={busy}
            >
              <FileUp aria-hidden="true" /> Upload
            </button>
            <button
              type="button"
              className="mini-action"
              onClick={() => void toggleRecording()}
              disabled={busy}
              aria-pressed={recording}
            >
              {recording ? <X aria-hidden="true" /> : <Mic aria-hidden="true" />}
              {recording ? "Stop" : "Voice note"}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="sr-only"
              aria-label="Upload files"
              onChange={(event) => void handleFiles(event.target.files)}
            />
          </>
        ) : null}
        {busy ? <LoaderCircle className="spin" aria-hidden="true" /> : null}
      </header>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {attachments.length === 0 ? (
        <p className="attachments-empty">No files yet.</p>
      ) : (
        <ul>
          {attachments.map((attachment) => {
            const url = urls[attachment.id];
            return (
              <li key={attachment.id}>
                {isAudioMime(attachment.mime) && url ? (
                  <audio controls src={url} className="attachment-audio" />
                ) : isImageMime(attachment.mime) && url ? (
                  // eslint-disable-next-line @next/next/no-img-element -- remote signed URLs, not local assets
                  <img src={url} alt={attachment.name} className="attachment-image" />
                ) : null}
                <span className="attachment-name" title={attachment.name}>{attachment.name}</span>
                <span className="num">{formatBytes(attachment.sizeBytes)}</span>
                {url ? (
                  <a
                    href={url}
                    download={attachment.name}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mini-action"
                  >
                    Open
                  </a>
                ) : null}
                {!readOnly &&
                (!attachment.userId ||
                  currentUserId === attachment.userId ||
                  currentUserId === note.userId) ? (
                  <button
                    type="button"
                    className="danger-link"
                    disabled={busy}
                    onClick={() => void handleRemove(attachment)}
                    aria-label={`Delete ${attachment.name}`}
                  >
                    <Trash2 aria-hidden="true" />
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/* ---------- AI summary (BYOK) ---------- */

export function AiSummaryPanel({
  note,
}: {
  note: Note;
  readOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [config, setConfig] = useState<AiConfig | null>(null);
  const [draft, setDraft] = useState({ apiKey: "", endpoint: "https://api.openai.com/v1", model: "gpt-4o-mini" });
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeNoteIdRef = useRef(note.id);
  const summarySeqRef = useRef(0);

  useEffect(() => {
    queueMicrotask(() => {
      const existing = loadAiConfig();
      setConfig(existing);
      if (existing) {
        setDraft({ apiKey: "••••••", endpoint: existing.endpoint, model: existing.model });
      }
    });
  }, []);

  useEffect(() => {
    activeNoteIdRef.current = note.id;
    summarySeqRef.current += 1;
    queueMicrotask(() => {
      setResult(null);
      setError(null);
      setBusy(false);
    });
  }, [note.id]);

  async function runSummary() {
    if (!config) return;
    const targetNoteId = note.id;
    const seq = ++summarySeqRef.current;
    setBusy(true);
    setError(null);
    try {
      const summary = await summarizeText(
        config,
        notePlainText(note, { skipCache: Boolean(note.lockHash) }),
      );
      if (seq === summarySeqRef.current && activeNoteIdRef.current === targetNoteId) {
        setResult(summary);
      }
    } catch (cause) {
      if (seq === summarySeqRef.current && activeNoteIdRef.current === targetNoteId) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (seq === summarySeqRef.current && activeNoteIdRef.current === targetNoteId) {
        setBusy(false);
      }
    }
  }

  function saveConfig() {
    const parsed = saveable();
    if (!parsed) {
      setError("API key is required. The key stays on this device only.");
      return;
    }
    saveAiConfig(parsed);
    setConfig(parsed);
    setError(null);
  }

  function saveable(): AiConfig | null {
    const apiKey = draft.apiKey.includes("•") ? config?.apiKey ?? "" : draft.apiKey.trim();
    if (!apiKey) return null;
    return {
      apiKey,
      endpoint: draft.endpoint.trim() || "https://api.openai.com/v1",
      model: draft.model.trim() || "gpt-4o-mini",
    };
  }

  return (
    <section className="ai-panel" aria-label="AI summary">
      <button
        type="button"
        className="mini-action"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <Sparkles aria-hidden="true" /> AI summary
      </button>
      {open ? (
        <div className="ai-panel-body">
          {!config ? (
            <>
              <p className="ai-hint">
                Bring your own key — it is stored only in this browser and sent only to your endpoint.
              </p>
              <input
                type="password"
                placeholder="API key (required)"
                aria-label="API key"
                value={draft.apiKey}
                onChange={(event) => setDraft((current) => ({ ...current, apiKey: event.target.value }))}
              />
              <input
                placeholder="Endpoint, e.g. https://api.openai.com/v1"
                aria-label="Endpoint"
                value={draft.endpoint}
                onChange={(event) => setDraft((current) => ({ ...current, endpoint: event.target.value }))}
              />
              <input
                placeholder="Model, e.g. gpt-4o-mini"
                aria-label="Model"
                value={draft.model}
                onChange={(event) => setDraft((current) => ({ ...current, model: event.target.value }))}
              />
              <button type="button" className="primary-button" onClick={saveConfig}>Save key</button>
            </>
          ) : (
            <>
              <p className="ai-hint">
                Key saved on this device · {config.model} @ {config.endpoint.replace(/^https?:\/\//u, "")}
              </p>
              <div className="ai-actions">
                <button type="button" className="primary-button" onClick={() => void runSummary()} disabled={busy}>
                  {busy ? "Summarizing…" : "Summarize this note"}
                </button>
                <button
                  type="button"
                  className="danger-link"
                  onClick={() => {
                    setConfig(null);
                    localStorage.removeItem("tether-ai-config");
                    setDraft({ apiKey: "", endpoint: "https://api.openai.com/v1", model: "gpt-4o-mini" });
                  }}
                >
                  Remove key
                </button>
              </div>
            </>
          )}
          {error ? <p className="form-error" role="alert">{error}</p> : null}
          {result ? (
            <div className="ai-result" role="status">
              <pre>{result}</pre>
              <button type="button" className="secondary-button" onClick={() => setResult(null)}>Dismiss</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
