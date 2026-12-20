import { z } from "zod";
import { isLockSecret } from "./lock";
import type { Note } from "./types";
import { bodyToPlainText, isHtmlBody, sanitizeHtml } from "./rich";

/* ---------- Markdown export ---------- */

function escapeMd(text: string): string {
  return text.replace(/([\\`*_[\]{}()#+\-.!|])/gu, "\\$1");
}

/** Very small HTML → Markdown converter covering the editor's node set. */
export function htmlToMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");

  const inline = (el: Element): string => {
    let out = "";
    el.childNodes.forEach((child) => {
      if (child.nodeType === Node.TEXT_NODE) {
        out += (child.textContent ?? "").replace(/\s+/gu, " ");
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const node = child as Element;
        const inner = inline(node);
        switch (node.tagName.toLowerCase()) {
          case "strong":
          case "b":
            return void (out += `**${inner}**`);
          case "em":
          case "i":
            return void (out += `*${inner}*`);
          case "u":
            return void (out += inner);
          case "s":
          case "del":
            return void (out += `~~${inner}~~`);
          case "mark":
            return void (out += `==${inner}==`);
          case "code":
            return void (out += `\`${inner}\``);
          case "a": {
            const href = (node.getAttribute("href") ?? "")
              .replace(/[\r\n]/gu, "")
              .replace(/\(/gu, "%28")
              .replace(/\)/gu, "%29");
            return void (out += href ? `[${inner}](${href})` : inner);
          }
          case "img": {
            const src = (node.getAttribute("src") ?? "")
              .replace(/[\r\n]/gu, "")
              .replace(/\(/gu, "%28")
              .replace(/\)/gu, "%29");
            const alt = (node.getAttribute("alt") ?? "image")
              .replace(/[\r\n]+/gu, " ")
              .replace(/([[\]])/gu, "\\$1");
            return void (out += `![${alt}](${src})`);
          }
          case "audio": {
            if (node.closest('[data-type="voice-note"]')) return void (out += "");
            const duration = node.getAttribute("data-duration");
            const transcript = node.getAttribute("data-transcript")?.trim();
            const label = duration ? `[Voice note (${duration})]` : "[Voice note]";
            return void (out += transcript ? `${label} ${transcript}` : label);
          }
          case "br":
            return void (out += "  \n");
          default:
            out += inner;
        }
      }
    });
    return out;
  };

  const collectLiParts = (container: Element, depth: number, textParts: string[], nestedParts: string[]) => {
    container.childNodes.forEach((child) => {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as Element;
        const tag = el.tagName.toLowerCase();
        if (tag === "label") return;
        if (tag === "ul" || tag === "ol") {
          nestedParts.push(renderList(el, depth + 1));
          return;
        }
        if (tag === "div") {
          collectLiParts(el, depth, textParts, nestedParts);
          return;
        }
        if (tag === "p") {
          const t = inline(el).trim();
          if (t) textParts.push(t);
          return;
        }
      }
      const t =
        child.nodeType === Node.TEXT_NODE
          ? (child.textContent ?? "").replace(/\s+/gu, " ").trim()
          : inline(child as Element).trim();
      if (t) textParts.push(t);
    });
  };

  const renderList = (listEl: Element, depth = 0): string => {
    const indent = "  ".repeat(depth);
    const ordered = listEl.tagName.toLowerCase() === "ol";
    const items = [...listEl.querySelectorAll(":scope > li")].map((li, index) => {
      const isTask =
        listEl.getAttribute("data-type") === "taskList" || li.hasAttribute("data-checked");
      const checked = li.getAttribute("data-checked") === "true";
      const prefix = ordered
        ? `${index + 1}. `
        : isTask
          ? `- [${checked ? "x" : " "}] `
          : "- ";

      const textParts: string[] = [];
      const nestedParts: string[] = [];
      collectLiParts(li, depth, textParts, nestedParts);

      const line = `${indent}${prefix}${textParts.join(" ")}`.trimEnd();
      return nestedParts.length > 0 ? `${line}\n${nestedParts.join("\n")}` : line;
    });
    return items.join("\n");
  };

  const block = (el: Element): string => {
    if (el.tagName.toLowerCase() === "div" && el.getAttribute("data-type") === "voice-note") {
      const duration = el.getAttribute("data-duration")?.trim();
      const transcript = el.getAttribute("data-transcript")?.trim();
      const label = duration ? `[Voice note (${duration})]` : "[Voice note]";
      return `${transcript ? `${label} ${transcript}` : label}\n`;
    }
    if (el.tagName.toLowerCase() === "div" && el.getAttribute("data-type") === "pdf-card") {
      const name = (el.getAttribute("data-pdf-name") ?? el.getAttribute("data-name"))?.trim() || "Document.pdf";
      const size = (el.getAttribute("data-pdf-size") ?? el.getAttribute("data-size"))?.trim();
      return `${size ? `[PDF: ${name} (${size})]` : `[PDF: ${name}]`}\n`;
    }
    switch (el.tagName.toLowerCase()) {
      case "hr":
        return "\n---\n";
      case "h1":
        return `\n# ${inline(el).trim()}\n`;
      case "h2":
        return `\n## ${inline(el).trim()}\n`;
      case "h3":
        return `\n### ${inline(el).trim()}\n`;
      case "p":
        return `${inline(el).trim()}\n`;
      case "blockquote": {
        const inner =
          el.children.length > 0
            ? [...el.children].map(block).join("\n").trim()
            : inline(el).trim();
        return `${inner.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n")}\n`;
      }
      case "pre":
        return `\n\`\`\`\n${(el.textContent ?? "").replace(/\n$/u, "")}\n\`\`\`\n`;
      case "ul":
      case "ol":
        return `${renderList(el)}\n`;
      case "table": {
        const rows = [...el.querySelectorAll("tr")].map((tr) =>
          [...tr.querySelectorAll("th,td")]
            .map((cell) => inline(cell).trim().replace(/\|/g, "\\|").replace(/\n+/g, " "))
            .join(" | "),
        );
        if (rows.length === 0) return "";
        const header = rows[0];
        const separator = header.split(" | ").map(() => "---");
        return `\n${header}\n${separator.join(" | ")}\n${rows.slice(1).join("\n")}\n`;
      }
      default:
        return [...el.children].map(block).join("") || inline(el);
    }
  };

  const parts = [...doc.body.childNodes].map((node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent ?? "").trim();
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      return block(node as Element);
    }
    return "";
  });

  return parts.join("\n").replace(/\n{3,}/gu, "\n\n").trim() + "\n";
}

export function noteToMarkdown(note: Note): string {
  const title = note.title.trim() ? `# ${escapeMd(note.title.trim())}\n\n` : "";
  const folder = note.folder?.trim() ? `<!-- folder: ${note.folder.trim()} -->\n` : "";
  const reminder = note.reminderAt ? `<!-- reminder: ${note.reminderAt} -->\n` : "";
  const tags = note.tags.length > 0 ? `\nTags: ${note.tags.map((tag) => `#${tag}`).join(" ")}\n` : "";
  const body = isHtmlBody(note.body) ? htmlToMarkdown(note.body) : `${note.body}\n`;

  return `${title}${folder}${reminder}${body}${tags}`;
}

/* ---------- JSON export / import ---------- */

const exportFileSchema = z.object({
  app: z.literal("tether-notes"),
  version: z.literal(1),
  exportedAt: z.string(),
  notes: z.array(z.unknown()),
});

const exportUtf8Encoder = new TextEncoder();

const importNoteSchema = z
  .object({
    id: z.string().min(1),
    userId: z.string().min(1).nullable(),
    title: z.string().max(500),
    body: z
      .string()
      .max(1_800_000)
      .refine(
        (value) => value.length <= 600_000 || exportUtf8Encoder.encode(value).byteLength <= 1_800_000,
        "Note body exceeds 1.8 MB sync limit",
      ),
    tags: z.array(z.string().max(50)).max(20),
    isPinned: z.boolean(),
    isArchived: z.boolean(),
    lockHash: z.string().max(256).nullable().optional(),
    reminderAt: z.string().nullable().optional(),
    folder: z.string().max(60).optional(),
    deletedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    syncStatus: z.enum(["local", "pending", "synced", "error"]).optional(),
  })
  .strip();

export interface ExportWorkspace {
  id: string;
  name: string;
  role: string;
  isFallback?: boolean;
}

export function exportNotesJson(
  notes: readonly Note[],
  workspaces?: readonly ExportWorkspace[],
): string {
  const payload: Record<string, unknown> = {
    app: "tether-notes",
    version: 1,
    exportedAt: new Date().toISOString(),
  };
  if (workspaces && workspaces.length > 0) {
    payload.workspaces = workspaces.map(({ id, name, role }) => ({ id, name, role }));
  }
  payload.notes = notes.map((note) => {
    const copy = { ...note } as Record<string, unknown>;
    delete copy.lastSyncError;
    delete copy.shared;
    delete copy.sharedFor;
    delete copy.ownerEmail;
    return copy;
  });
  return JSON.stringify(payload, null, 2);
}

function normalizeIsoTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseImportJson(text: string): Note[] {
  const parsed = exportFileSchema.parse(JSON.parse(text));
  const now = new Date().toISOString();
  return parsed.notes.map((value) => {
    const note = importNoteSchema.parse(value) as Note;
    const lockHash = note.lockHash && isLockSecret(note.lockHash) ? note.lockHash : null;
    const body =
      isHtmlBody(note.body) && typeof window !== "undefined"
        ? sanitizeHtml(note.body)
        : note.body;
    return {
      ...note,
      lockHash,
      body,
      createdAt: normalizeIsoTimestamp(note.createdAt) ?? now,
      updatedAt: normalizeIsoTimestamp(note.updatedAt) ?? now,
      deletedAt: normalizeIsoTimestamp(note.deletedAt),
      reminderAt: normalizeIsoTimestamp(note.reminderAt),
      syncStatus: "pending",
      lastSyncError: undefined,
    };
  });
}

export function downloadText(filename: string, text: string, mime = "application/json"): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function notePlainText(note: Note, options?: { skipCache?: boolean }): string {
  return isHtmlBody(note.body) ? bodyToPlainText(note.body, options) : note.body;
}

/** Formats a single note as a clean plain-text (.txt) file. */
export function noteToTxt(note: Note): string {
  const title = note.title.trim();
  const body = notePlainText(note).trim();
  const tags = note.tags.length > 0 ? `Tags: ${note.tags.map((t) => `#${t}`).join(" ")}` : "";
  return [title, body, tags].filter(Boolean).join("\n\n") + "\n";
}

/**
 * Parses an imported file by extension/content:
 * - `.json` (Tether Notes export bundle) -> returns all notes in the bundle
 * - `.md` / `.markdown` / `.txt` -> creates a new note from the file's title and body
 */
export function parseImportFileContent(
  filename: string,
  text: string,
  userId: string | null = null,
): Note[] {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith(".json")) {
    return parseImportJson(text);
  }

  const now = new Date().toISOString();
  const baseName = filename.replace(/\.(?:md|markdown|txt)$/i, "").trim();
  const normalized = text.replace(/\r\n?/g, "\n");

  let title = baseName;
  let bodyText = normalized;
  let folder = "";
  let reminderAt: string | null = null;
  const tags: string[] = [];

  if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
    const consumeLeadingComments = () => {
      let matched = true;
      while (matched) {
        matched = false;
        const folderMatch = /^\s*<!--\s*folder:\s*([^\n]+?)\s*-->\n?/i.exec(bodyText);
        if (folderMatch) {
          if (!folder) folder = folderMatch[1].trim().slice(0, 60);
          bodyText = bodyText.slice(folderMatch[0].length);
          matched = true;
        }
        const reminderMatch = /^\s*<!--\s*reminder:\s*([^\n]+?)\s*-->\n?/i.exec(bodyText);
        if (reminderMatch) {
          const normalizedReminder = normalizeIsoTimestamp(reminderMatch[1].trim());
          if (!reminderAt && normalizedReminder) {
            reminderAt = normalizedReminder;
          }
          bodyText = bodyText.slice(reminderMatch[0].length);
          matched = true;
        }
      }
    };

    consumeLeadingComments();
    const headingMatch = /^\s*#\s+([^\n]+)\n+/.exec(bodyText);
    if (headingMatch) {
      title = headingMatch[1].replace(/\\([\\`*_[\]{}()#+\-.!|])/g, "$1").trim() || baseName;
      bodyText = bodyText.slice(headingMatch[0].length);
    }
    consumeLeadingComments();

    const tagsMatch = /\nTags:\s*((?:#[^\s#]+\s*)+)\s*$/i.exec(bodyText);
    if (tagsMatch) {
      for (const raw of tagsMatch[1].split(/\s+/)) {
        const clean = raw.replace(/^#+/, "").trim().toLowerCase();
        if (clean && tags.length < 20) tags.push(clean.slice(0, 50));
      }
      bodyText = bodyText.slice(0, tagsMatch.index);
    }
  }

  return [
    {
      id: globalThis.crypto.randomUUID(),
      userId,
      title: (title || "Imported note").slice(0, 500),
      body: bodyText.trim().slice(0, 1_800_000),
      tags,
      isPinned: false,
      isArchived: false,
      lockHash: null,
      reminderAt,
      folder: folder || undefined,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      syncStatus: "pending",
    },
  ];
}

