"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  EditorContent,
  Extension,
  InputRule,
  mergeAttributes,
  Node,
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type Editor,
  type NodeViewProps,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import CodeBlock from "@tiptap/extension-code-block";
import BoldMark from "@tiptap/extension-bold";
import ItalicMark from "@tiptap/extension-italic";
import StrikeMark from "@tiptap/extension-strike";
import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import Underline from "@tiptap/extension-underline";
import Link from "@tiptap/extension-link";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import {
  SafeHighlight,
  getLastHighlightColor,
  setLastHighlightColor,
  HIGHLIGHT_COLORS,
  normalizeHighlightColor,
  type HighlightColor,
} from "@/lib/notes/highlight";
import { NoteHighlightsPanel } from "@/components/notes/highlight-panel";
import Placeholder from "@tiptap/extension-placeholder";
import { Table } from "@tiptap/extension-table";
import { TableRow } from "@tiptap/extension-table-row";
import { TableCell } from "@tiptap/extension-table-cell";
import { TableHeader } from "@tiptap/extension-table-header";
import Image from "@tiptap/extension-image";
import {
  ArrowDownWideNarrow,
  Bold,
  Check,
  Code,
  Copy,
  ChevronDown,
  FileText,
  Highlighter,
  ImagePlus,
  Mic,
  Minus,
  NotebookTabs,
  PanelRight,
  PenTool,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Quote,
  Redo2,
  SlidersHorizontal,
  Strikethrough,
  Table2,
  Underline as UnderlineIcon,
  Undo2,
} from "lucide-react";
import {
  countWords,
  isSafeAudioSrc,
  isSafeHref,
  isSafeImgSrc,
  isSafePdfHref,
  markdownToHtml,
  sanitizeHtml,
  sanitizePdfDownloadName,
} from "@/lib/notes/rich";
import { copyTextToClipboard } from "@/lib/notes/clipboard";
import { SketchModal } from "@/components/notes/sketch-modal";
import { VoiceRecorderModal, type VoiceNotePayload } from "@/components/notes/voice-recorder-modal";

const MAX_INLINE_IMAGE_BYTES = 1_200_000;
const MAX_INLINE_PDF_BYTES = 1_200_000;
const MAX_INLINE_HTML_BUDGET_BYTES = 1_750_000;
const ALLOWED_IMAGE_MIME = /^image\/(?:png|jpe?g|gif|webp)$/i;
const inlineUtf8Encoder = new TextEncoder();

function fitsInlineBudget(currentHtml: string, dataUrl: string): boolean {
  return inlineUtf8Encoder.encode(currentHtml).byteLength + dataUrl.length <= MAX_INLINE_HTML_BUDGET_BYTES;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function insertPdfFileIntoEditor(editor: Editor, file: File | undefined): boolean {
  if (!file || file.type !== "application/pdf") return false;
  if (file.size > MAX_INLINE_PDF_BYTES) {
    window.alert("Inline PDF must be under 1.2 MB. Use the Attachments panel for larger files.");
    return true;
  }
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result === "string") {
      if (!fitsInlineBudget(editor.getHTML(), reader.result)) {
        window.alert("Note exceeds 1.8 MB inline size limit. Use the Attachments panel instead.");
        return;
      }
      editor
        .chain()
        .focus()
        .insertContent({
          type: "pdfCard",
          attrs: {
            src: reader.result,
            name: file.name || "document.pdf",
            size: formatFileSize(file.size),
          },
        })
        .run();
    }
  };
  reader.readAsDataURL(file);
  return true;
}

const VoiceNoteBlock = Node.create({
  name: "voiceNote",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      src: { default: "" },
      duration: { default: "00:00" },
      transcript: { default: "" },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'div[data-type="voice-note"]',
        getAttrs: (el) => {
          const element = el as HTMLElement;
          const audio = element.querySelector("audio");
          const rawSrc = audio?.getAttribute("src") ?? "";
          return {
            src: isSafeAudioSrc(rawSrc) ? rawSrc : "",
            duration: element.getAttribute("data-duration") ?? "00:00",
            transcript: element.getAttribute("data-transcript") ?? "",
          };
        },
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    const rawSrc = String(HTMLAttributes.src ?? "");
    const src = isSafeAudioSrc(rawSrc) ? rawSrc : "";
    const duration = String(HTMLAttributes.duration ?? "00:00");
    const transcript = String(HTMLAttributes.transcript ?? "");
    const children: unknown[] = [
      ["div", { class: "voice-note-card-head" }, ["span", {}, `Voice Note (${duration})`]],
      src ? ["audio", { controls: "", src }] : ["audio", { controls: "" }],
    ];
    if (transcript) {
      children.push(["p", { class: "voice-note-transcript" }, transcript]);
    }
    return [
      "div",
      mergeAttributes({
        "data-type": "voice-note",
        "data-duration": duration,
        "data-transcript": transcript,
        class: "voice-note-card",
      }),
      ...children,
    ];
  },
});

const PdfCardBlock = Node.create({
  name: "pdfCard",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      src: { default: "" },
      name: { default: "document.pdf" },
      size: { default: "" },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'div[data-type="pdf-card"]',
        getAttrs: (el) => {
          const element = el as HTMLElement;
          const link = element.querySelector("a");
          const rawSrc = link?.getAttribute("href") ?? "";
          return {
            src: isSafePdfHref(rawSrc) ? rawSrc : "",
            name: element.getAttribute("data-pdf-name") ?? "document.pdf",
            size: element.getAttribute("data-pdf-size") ?? "",
          };
        },
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    const rawSrc = String(HTMLAttributes.src ?? "");
    const src = isSafePdfHref(rawSrc) ? rawSrc : "";
    const name = String(HTMLAttributes.name ?? "document.pdf");
    const safeDownloadName = sanitizePdfDownloadName(name);
    const size = String(HTMLAttributes.size ?? "");
    const linkAttrs: Record<string, string> = {
      download: safeDownloadName,
      "data-pdf-download": "true",
      rel: "noopener noreferrer",
    };
    if (src) linkAttrs.href = src;
    return [
      "div",
      mergeAttributes({
        "data-type": "pdf-card",
        "data-pdf-name": name,
        "data-pdf-size": size,
        class: "pdf-inline-card",
      }),
      ["span", { class: "pdf-inline-title" }, `PDF: ${name}${size ? ` (${size})` : ""}`],
      ["a", linkAttrs, "Open / Download"],
    ];
  },
});

/** Moves checked items to the bottom of the active task list (Apple Notes style). */
function sortCompletedTasks(editor: Editor): boolean {
  const { state, view } = editor;
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d -= 1) {
    const node = $from.node(d);
    if (node.type.name === "taskList") {
      const items: typeof node.content extends { child: (i: number) => infer R } ? R[] : never[] = [];
      for (let i = 0; i < node.childCount; i += 1) {
        items.push(node.child(i));
      }
      const unchecked = items.filter((item) => !item.attrs.checked);
      const checked = items.filter((item) => Boolean(item.attrs.checked));
      if (checked.length === 0 || unchecked.length === 0) return false;
      const sorted = node.type.create(node.attrs, [...unchecked, ...checked]);
      const pos = $from.before(d);
      view.dispatch(state.tr.replaceWith(pos, pos + node.nodeSize, sorted));
      return true;
    }
  }
  return false;
}

function insertImageFileIntoEditor(editor: Editor, file: File | undefined): boolean {
  if (!file || !ALLOWED_IMAGE_MIME.test(file.type)) return false;
  if (file.size > MAX_INLINE_IMAGE_BYTES) {
    window.alert("Inline image must be under 1.2 MB. Use the Attachments panel for larger files.");
    return true;
  }
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result === "string") {
      if (!fitsInlineBudget(editor.getHTML(), reader.result)) {
        window.alert("Note exceeds 1.8 MB inline size limit. Use the Attachments panel instead.");
        return;
      }
      editor.chain().focus().setImage({ src: reader.result, alt: file.name }).run();
    }
  };
  reader.readAsDataURL(file);
  return true;
}

function insertImageFileIntoView(view: EditorView, file: File | undefined): boolean {
  if (!file || !ALLOWED_IMAGE_MIME.test(file.type)) return false;
  if (file.size > MAX_INLINE_IMAGE_BYTES) {
    window.alert("Inline image must be under 1.2 MB. Use the Attachments panel for larger files.");
    return true;
  }
  const imageType = view.state.schema.nodes.image;
  if (!imageType) return false;
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result === "string") {
      if (!fitsInlineBudget(view.dom.innerHTML, reader.result)) {
        window.alert("Note exceeds 1.8 MB inline size limit. Use the Attachments panel instead.");
        return;
      }
      const node = imageType.create({ src: reader.result, alt: file.name });
      view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView());
    }
  };
  reader.readAsDataURL(file);
  return true;
}

function CopyableCodeBlockView({ node }: NodeViewProps) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    const text = node.textContent ?? "";
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }
  }

  return (
    <NodeViewWrapper className="code-block-wrap">
      <button
        type="button"
        contentEditable={false}
        className={copied ? "code-copy-button is-copied" : "code-copy-button"}
        onClick={() => void handleCopy()}
        aria-label="Copy code block"
        title="Copy code"
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
      <pre>
        <NodeViewContent as={"code" as never} />
      </pre>
    </NodeViewWrapper>
  );
}

const CopyableCodeBlock = CodeBlock.extend({
  addNodeView() {
    return ReactNodeViewRenderer(CopyableCodeBlockView);
  },
});

export interface SlashActions {
  openSketch?: () => void;
  openVoice?: () => void;
  openImage?: () => void;
  openPdf?: () => void;
  openNoteLink?: () => void;
}

export interface SlashCommandItem {
  id: string;
  label: string;
  shortcut: string;
  keywords: string[];
  run: (editor: Editor, actions?: SlashActions) => void;
}

export const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: "h1",
    label: "Heading 1",
    shortcut: "/h1",
    keywords: ["h1", "heading1", "title", "header"],
    run: (editor) => editor.chain().focus().toggleHeading({ level: 1 }).run(),
  },
  {
    id: "h2",
    label: "Heading 2",
    shortcut: "/h2",
    keywords: ["h2", "heading2", "subtitle", "subheading"],
    run: (editor) => editor.chain().focus().toggleHeading({ level: 2 }).run(),
  },
  {
    id: "h3",
    label: "Heading 3",
    shortcut: "/h3",
    keywords: ["h3", "heading3"],
    run: (editor) => editor.chain().focus().toggleHeading({ level: 3 }).run(),
  },
  {
    id: "todo",
    label: "Checklist",
    shortcut: "/todo",
    keywords: ["todo", "task", "check", "checklist", "checkbox"],
    run: (editor) => editor.chain().focus().toggleTaskList().run(),
  },
  {
    id: "bullet",
    label: "Bulleted list",
    shortcut: "/bullet",
    keywords: ["bullet", "list", "ul"],
    run: (editor) => editor.chain().focus().toggleBulletList().run(),
  },
  {
    id: "numbered",
    label: "Numbered list",
    shortcut: "/num",
    keywords: ["num", "numbered", "ordered", "ol"],
    run: (editor) => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    id: "code",
    label: "Code block",
    shortcut: "/code",
    keywords: ["code", "pre", "snippet", "terminal"],
    run: (editor) => editor.chain().focus().toggleCodeBlock().run(),
  },
  {
    id: "quote",
    label: "Quote",
    shortcut: "/quote",
    keywords: ["quote", "blockquote", "callout"],
    run: (editor) => editor.chain().focus().toggleBlockquote().run(),
  },
  {
    id: "table",
    label: "Table (3×3)",
    shortcut: "/table",
    keywords: ["table", "grid"],
    run: (editor) =>
      editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: "divider",
    label: "Divider line",
    shortcut: "/divider",
    keywords: ["divider", "hr", "line", "rule"],
    run: (editor) => editor.chain().focus().setHorizontalRule().run(),
  },
  {
    id: "sketch",
    label: "Sketch drawing",
    shortcut: "/sketch",
    keywords: ["sketch", "draw", "drawing", "canvas", "pen"],
    run: (_editor, actions) => actions?.openSketch?.(),
  },
  {
    id: "voice",
    label: "Voice note",
    shortcut: "/voice",
    keywords: ["voice", "audio", "mic", "record"],
    run: (_editor, actions) => actions?.openVoice?.(),
  },
  {
    id: "image",
    label: "Insert image",
    shortcut: "/image",
    keywords: ["image", "photo", "picture", "img"],
    run: (_editor, actions) => actions?.openImage?.(),
  },
  {
    id: "pdf",
    label: "Attach PDF card",
    shortcut: "/pdf",
    keywords: ["pdf", "document", "file"],
    run: (_editor, actions) => actions?.openPdf?.(),
  },
  {
    id: "note-link",
    label: "Link another note",
    shortcut: "[[",
    keywords: ["link", "note", "backlink", "wikilink"],
    run: (_editor, actions) => actions?.openNoteLink?.(),
  },
];

interface SlashMatch {
  query: string;
  from: number;
  to: number;
}

function detectNoteLinkMatch(editor: Editor): SlashMatch | null {
  const { selection } = editor.state;
  if (!selection.empty) return null;
  if (editor.isActive("codeBlock")) return null;
  const { $from } = selection;
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\n", "\0");
  const match = /\[\[([^\n\]]{0,40})$/.exec(textBefore);
  if (!match) return null;
  const query = (match[1] ?? "").toLowerCase();
  return {
    query,
    from: $from.pos - (query.length + 2),
    to: $from.pos,
  };
}

function detectSlashMatch(editor: Editor): SlashMatch | null {
  const { selection } = editor.state;
  if (!selection.empty) return null;
  if (editor.isActive("codeBlock")) return null;

  const { $from } = selection;
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\n", "\0");
  const match = /(?:^|\s)\/([a-z0-9-]{0,16})$/i.exec(textBefore);
  if (!match) return null;

  const query = (match[1] ?? "").toLowerCase();
  const slashLength = query.length + 1;
  return {
    query,
    from: $from.pos - slashLength,
    to: $from.pos,
  };
}

/**
 * Word-like autoformat. Markdown markers convert only when the closing marker is
 * followed by a space (typing `**bold**x` stays literal), and only asterisks are
 * supported — underscore variants are never converted because they destroy
 * snake_case and __dunder__ code text.
 */
const WordLikeMarks = Extension.create({
  name: "wordLikeMarks",
  priority: 1000,
  addInputRules() {
    const build = (markName: "bold" | "italic", find: RegExp) =>
      new InputRule({
        find,
        handler: ({ state, range, match }) => {
          const inner = match[1];
          const mark = state.schema.marks[markName]?.create();
          if (!inner || !mark) return null;

          // Mutate the rule's transaction: replace the whole `**text** ` run with
          // the marked text plus the space that triggered the rule.
          state.tr.replaceWith(range.from, range.to, [
            state.schema.text(inner, [mark]),
            state.schema.text(" "),
          ]);
          state.tr.setSelection(
            TextSelection.create(state.tr.doc, range.from + inner.length + 1),
          );
        },
      });

    return [
      build("bold", /(?<!\S)\*\*([^*\n]+)\*\*\s$/),
      build("italic", /(?<!\S)\*(?!\*)([^*\n]+)\*\s$/),
    ];
  },
});

/** Tab nests list items, moves through tables, or inserts spaces in prose. */
const TabKeymap = Extension.create({
  name: "tabKeymap",
  // Run before the task/list Enter handlers so our behaviour wins.
  priority: 1000,
  addKeyboardShortcuts() {
    return {
      Tab: () => {
        const { editor } = this;
        if (editor.isActive("table")) return editor.commands.goToNextCell();
        if (editor.can().sinkListItem("taskItem")) return editor.commands.sinkListItem("taskItem");
        if (editor.can().sinkListItem("listItem")) return editor.commands.sinkListItem("listItem");
        // In prose Tab stays inert instead of inserting loose spaces.
        return true;
      },
      Enter: () => {
        const { editor } = this;
        if (!editor.isActive("taskItem")) return false;

        const { state } = editor;
        const { $from } = state.selection;
        const item = $from.node($from.depth - 1);
        if (!item || item.type.name !== "taskItem") return false;

        // An empty checklist item used to end the list; append a sibling task
        // item instead so the checkbox stays on screen.
        if (item.textContent.trim().length === 0) {
          const after = $from.after($from.depth - 1);
          return editor
            .chain()
            .focus()
            .insertContentAt(after, {
              type: "taskItem",
              attrs: { checked: false },
              content: [{ type: "paragraph" }],
            })
            .run();
        }

        return false;
      },
      Backspace: () => {
        const { editor } = this;
        const { selection } = editor.state;
        if (!selection.empty) return false;

        const { $from } = selection;
        if ($from.parentOffset !== 0) return false;

        if (editor.isActive("taskItem") && $from.depth > 2) {
          return editor.commands.liftListItem("taskItem");
        }
        if (editor.isActive("listItem") && $from.depth > 2) {
          return editor.commands.liftListItem("listItem");
        }

        return false;
      },
      "Shift-Tab": () => {
        const { editor } = this;
        if (editor.isActive("table")) return editor.commands.goToPreviousCell();
        if (editor.can().liftListItem("taskItem")) return editor.commands.liftListItem("taskItem");
        if (editor.can().liftListItem("listItem")) return editor.commands.liftListItem("listItem");
        return true;
      },
    };
  },
});

interface NoteLinkTarget {
  id: string;
  title: string;
}

interface RichEditorProps {
  value: string;
  readOnly?: boolean;
  isDirty?: boolean;
  allNotes?: NoteLinkTarget[];
  currentNoteId?: string;
  onOpenNoteById?: (id: string) => void;
  onChange: (html: string) => void;
  onSaveShortcut?: () => void;
}

interface ToolButtonProps {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}

function ToolButton({ label, active, disabled, onClick, children }: ToolButtonProps) {
  return (
    <button
      type="button"
      className={active ? "format-button is-active" : "format-button"}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      aria-label={label}
      title={label}
      aria-pressed={active}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

function HighlightControl({ editor }: { editor: Editor }) {
  const [open, setOpen] = useState(false);
  const [color, setColor] = useState<HighlightColor>(() => getLastHighlightColor());
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (!rect) return;
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 196));
      const top = Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - 220));
      setMenuPos({ top, left });
    };
    updatePosition();
    const close = (event: MouseEvent | TouchEvent) => {
      const target = event.target as globalThis.Node | null;
      if (wrapRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("touchstart", close);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("touchstart", close);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open]);

  const active = editor.isActive("highlight");
  const activeColor = normalizeHighlightColor(editor.getAttributes("highlight").color);
  const shownColor = active ? activeColor : color;

  function apply(next: HighlightColor) {
    setColor(next);
    setLastHighlightColor(next);
    editor.chain().focus().setHighlight({ color: next }).run();
    setOpen(false);
  }

  return (
    <div className="highlight-control" ref={wrapRef}>
      <button
        type="button"
        className={active ? "format-button is-active has-caret" : "format-button has-caret"}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (active) {
            editor.chain().focus().unsetHighlight().run();
          } else {
            apply(color);
          }
        }}
        aria-label="Highlight"
        title="Highlight (Ctrl/Cmd+Shift+H)"
        aria-pressed={active}
      >
        <Highlighter aria-hidden="true" />
        <span className="highlight-current" data-color={shownColor} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="format-caret"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((value) => !value)}
        aria-label="Highlight colors"
        aria-expanded={open}
        title="Highlight colors"
      >
        <ChevronDown aria-hidden="true" />
      </button>
      {open && menuPos && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              className="highlight-menu is-portalled"
              role="menu"
              style={{ position: "fixed", top: `${menuPos.top}px`, left: `${menuPos.left}px`, zIndex: 90 }}
            >
              {HIGHLIGHT_COLORS.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="menuitem"
                  className={
                    name === shownColor ? "highlight-menu-item is-active" : "highlight-menu-item"
                  }
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => apply(name)}
                >
                  <span className="highlight-dot" data-color={name} aria-hidden="true" />
                  {name}
                </button>
              ))}
              <button
                type="button"
                role="menuitem"
                className="highlight-menu-item"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  editor.chain().focus().unsetHighlight().run();
                  setOpen(false);
                }}
              >
                Remove highlight
              </button>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function Toolbar({
  editor,
  panelOpen,
  onTogglePanel,
  onOpenImage,
  onOpenPdf,
  onOpenSketch,
  onOpenVoice,
  onOpenNoteLink,
  className = "",
}: {
  editor: Editor;
  panelOpen: boolean;
  onTogglePanel: () => void;
  onOpenImage: () => void;
  onOpenPdf: () => void;
  onOpenSketch: () => void;
  onOpenVoice: () => void;
  onOpenNoteLink: () => void;
  className?: string;
}) {
  const [, force] = useState(0);

  useEffect(() => {
    const rerender = () => force((value) => value + 1);
    editor.on("transaction", rerender);
    editor.on("selectionUpdate", rerender);
    return () => {
      editor.off("transaction", rerender);
      editor.off("selectionUpdate", rerender);
    };
  }, [editor]);

  function promptLink() {
    const previous = editor.getAttributes("link").href as string | undefined;
    const url = window.prompt("Link URL", previous ?? "https://");
    if (url === null) return;
    const trimmed = url.trim();
    if (trimmed === "") {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
      return;
    }
    if (!isSafeHref(trimmed)) return;
    editor.chain().focus().extendMarkRange("link").setLink({ href: trimmed }).run();
  }

  return (
    <div className={`editor-format-bar rich-toolbar ${className}`.trim()} role="toolbar" aria-label="Text formatting">
      <ToolButton label="Bold" active={editor.isActive("bold")} onClick={() => editor.chain().focus().toggleBold().run()}>
        <Bold aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Italic" active={editor.isActive("italic")} onClick={() => editor.chain().focus().toggleItalic().run()}>
        <Italic aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Underline" active={editor.isActive("underline")} onClick={() => editor.chain().focus().toggleUnderline().run()}>
        <UnderlineIcon aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Strikethrough" active={editor.isActive("strike")} onClick={() => editor.chain().focus().toggleStrike().run()}>
        <Strikethrough aria-hidden="true" />
      </ToolButton>
      <HighlightControl editor={editor} />

      <span className="format-divider" aria-hidden="true" />

      <button
        type="button"
        className={editor.isActive("heading", { level: 1 }) ? "format-button is-active" : "format-button"}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
        aria-label="Heading 1"
        aria-pressed={editor.isActive("heading", { level: 1 })}
        title="Heading 1"
      >
        H1
      </button>
      <button
        type="button"
        className={editor.isActive("heading", { level: 2 }) ? "format-button is-active" : "format-button"}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
        aria-label="Heading 2"
        aria-pressed={editor.isActive("heading", { level: 2 })}
        title="Heading 2"
      >
        H2
      </button>
      <button
        type="button"
        className={editor.isActive("heading", { level: 3 }) ? "format-button is-active" : "format-button"}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
        aria-label="Heading 3"
        aria-pressed={editor.isActive("heading", { level: 3 })}
        title="Heading 3"
      >
        H3
      </button>

      <span className="format-divider" aria-hidden="true" />

      <ToolButton label="Bulleted list" active={editor.isActive("bulletList")} onClick={() => editor.chain().focus().toggleBulletList().run()}>
        <List aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Numbered list" active={editor.isActive("orderedList")} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
        <ListOrdered aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Checklist" active={editor.isActive("taskList")} onClick={() => editor.chain().focus().toggleTaskList().run()}>
        <ListChecks aria-hidden="true" />
      </ToolButton>
      {editor.isActive("taskList") ? (
        <ToolButton label="Move checked to bottom" onClick={() => sortCompletedTasks(editor)}>
          <ArrowDownWideNarrow aria-hidden="true" />
        </ToolButton>
      ) : null}
      <ToolButton label="Quote" active={editor.isActive("blockquote")} onClick={() => editor.chain().focus().toggleBlockquote().run()}>
        <Quote aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Code block" active={editor.isActive("codeBlock")} onClick={() => editor.chain().focus().toggleCodeBlock().run()}>
        <Code aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Divider" onClick={() => editor.chain().focus().setHorizontalRule().run()}>
        <Minus aria-hidden="true" />
      </ToolButton>

      <span className="format-divider" aria-hidden="true" />

      <ToolButton label="Link" active={editor.isActive("link")} onClick={promptLink}>
        <Link2 aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Link note ([[" onClick={onOpenNoteLink}>
        <NotebookTabs aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Image" onClick={onOpenImage}>
        <ImagePlus aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Attach PDF" onClick={onOpenPdf}>
        <FileText aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Sketch" onClick={onOpenSketch}>
        <PenTool aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Voice note" onClick={onOpenVoice}>
        <Mic aria-hidden="true" />
      </ToolButton>
      <ToolButton
        label="Table"
        active={editor.isActive("table")}
        onClick={() =>
          editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
        }
      >
        <Table2 aria-hidden="true" />
      </ToolButton>

      <span className="format-divider" aria-hidden="true" />

      <ToolButton label="Highlights" active={panelOpen} onClick={onTogglePanel}>
        <PanelRight aria-hidden="true" />
      </ToolButton>

      <span className="format-divider" aria-hidden="true" />

      <ToolButton label="Undo" disabled={!editor.can().undo()} onClick={() => editor.chain().focus().undo().run()}>
        <Undo2 aria-hidden="true" />
      </ToolButton>
      <ToolButton label="Redo" disabled={!editor.can().redo()} onClick={() => editor.chain().focus().redo().run()}>
        <Redo2 aria-hidden="true" />
      </ToolButton>
    </div>
  );
}

const NoteAwareLink = Link.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      "data-note-link": { default: null },
      "data-note-id": { default: null },
    };
  },
});

const SafeImage = Image.extend({
  renderHTML({ HTMLAttributes }) {
    const rawSrc = String(HTMLAttributes.src ?? "");
    if (!isSafeImgSrc(rawSrc)) {
      const rest = { ...HTMLAttributes };
      delete rest.src;
      return ["img", mergeAttributes(this.options.HTMLAttributes, rest)];
    }
    return ["img", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes)];
  },
});

export function RichEditor({
  value,
  readOnly = false,
  isDirty = false,
  allNotes = [],
  currentNoteId,
  onOpenNoteById,
  onChange,
  onSaveShortcut,
}: RichEditorProps) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [slashMatch, setSlashMatch] = useState<SlashMatch | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [noteLinkMatch, setNoteLinkMatch] = useState<SlashMatch | null>(null);
  const [noteLinkOpenManual, setNoteLinkOpenManual] = useState(false);
  const [noteLinkIndex, setNoteLinkIndex] = useState(0);
  const [sketchOpen, setSketchOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [mobileToolbarOpen, setMobileToolbarOpen] = useState(false);
  const [bubblePos, setBubblePos] = useState<{ top: number; left: number } | null>(null);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const onOpenNoteByIdRef = useRef(onOpenNoteById);
  const lastEmittedHtmlRef = useRef<string | null>(null);
  const pendingExternalValueRef = useRef<string | null>(null);
  const hasLocalEditWhileFocusedRef = useRef(false);
  const isDirtyRef = useRef(isDirty);

  function applyExternalContent(instance: Editor, html: string) {
    const wasFocused = instance.isFocused;
    const prevSelection = wasFocused
      ? { from: instance.state.selection.from, to: instance.state.selection.to }
      : null;
    instance.commands.setContent(html, { emitUpdate: false });
    lastEmittedHtmlRef.current = instance.getHTML();
    if (prevSelection) {
      const maxPos = instance.state.doc.content.size;
      const from = Math.max(0, Math.min(prevSelection.from, maxPos));
      const to = Math.max(from, Math.min(prevSelection.to, maxPos));
      try {
        instance.commands.setTextSelection({ from, to });
      } catch {
        // ignore if selection position cannot be resolved in the updated doc
      }
    }
  }

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  useEffect(() => {
    onOpenNoteByIdRef.current = onOpenNoteById;
  }, [onOpenNoteById]);

  useEffect(() => {
    lastEmittedHtmlRef.current = null;
    pendingExternalValueRef.current = null;
    hasLocalEditWhileFocusedRef.current = false;
  }, [currentNoteId]);

  function updateBubblePosition(instance: Editor) {
    if (
      readOnly ||
      instance.state.selection.empty ||
      !instance.isFocused ||
      (typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches)
    ) {
      setBubblePos(null);
      return;
    }
    const wrap = scrollWrapRef.current;
    if (!wrap) {
      setBubblePos(null);
      return;
    }
    try {
      const { from, to } = instance.state.selection;
      const start = instance.view.coordsAtPos(from);
      const end = instance.view.coordsAtPos(to);
      const rect = wrap.getBoundingClientRect();
      const midX = (start.left + end.left) / 2 - rect.left;
      const top = Math.max(8, start.top - rect.top + wrap.scrollTop - 44);
      const left = Math.max(12, Math.min(rect.width - 220, midX - 95));
      setBubblePos({ top, left });
    } catch {
      setBubblePos(null);
    }
  }

  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: false,
        codeBlock: false,
        // Replaced below: built-in markdown mark rules fired too eagerly.
        bold: false,
        italic: false,
        strike: false,
      }),
      CopyableCodeBlock,
      VoiceNoteBlock,
      PdfCardBlock,
      BoldMark.extend({ addInputRules: () => [] }),
      ItalicMark.extend({ addInputRules: () => [] }),
      StrikeMark.extend({ addInputRules: () => [] }),
      WordLikeMarks,
      TabKeymap,
      Underline,
      NoteAwareLink.configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: false,
        HTMLAttributes: { rel: "noopener noreferrer nofollow ugc" },
        isAllowedUri: (url) => isSafeHref(url),
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      SafeHighlight.configure({ multicolor: true }),
      SafeImage.configure({ inline: false, allowBase64: true }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Placeholder.configure({ placeholder: "Start writing. Type / for blocks or [[ to link a note." }),
    ],
    content: markdownToHtml(value),
    editable: !readOnly,
    editorProps: {
      attributes: { class: "rich-content", spellcheck: "true" },
      transformPastedHTML: (html) => sanitizeHtml(html),
      handleClick: (_view, _pos, event): boolean => {
        const anchor = (event.target as HTMLElement | null)?.closest("a[data-note-link]") as HTMLAnchorElement | null;
        if (!anchor) return false;
        const targetId = anchor.getAttribute("data-note-id") || anchor.getAttribute("href")?.replace(/^#note:/, "");
        if (targetId && onOpenNoteByIdRef.current) {
          event.preventDefault();
          onOpenNoteByIdRef.current(targetId);
          return true;
        }
        return false;
      },
      handlePaste: (view, event): boolean => {
        const plainText = event.clipboardData?.getData("text/plain") ?? "";
        if (plainText.length > 0) return false;
        const items = Array.from(event.clipboardData?.items ?? []);
        const imageItem = items.find((item) => ALLOWED_IMAGE_MIME.test(item.type));
        if (!imageItem) return false;
        const file = imageItem.getAsFile();
        if (!file) return false;
        event.preventDefault();
        return insertImageFileIntoView(view, file);
      },
      handleDrop: (view, event, _slice, moved): boolean => {
        if (moved) return false;
        const files = Array.from(event.dataTransfer?.files ?? []);
        const imageFile = files.find((file) => ALLOWED_IMAGE_MIME.test(file.type));
        if (!imageFile) return false;
        event.preventDefault();
        return insertImageFileIntoView(view, imageFile);
      },
    },
    onUpdate: ({ editor: instance }) => {
      const html = instance.getHTML();
      lastEmittedHtmlRef.current = html;
      hasLocalEditWhileFocusedRef.current = true;
      onChange(html);
      const match = detectSlashMatch(instance);
      setSlashMatch(match);
      setSlashIndex(0);
      const nlMatch = detectNoteLinkMatch(instance);
      setNoteLinkMatch(nlMatch);
      setNoteLinkIndex(0);
      updateBubblePosition(instance);
    },
    onSelectionUpdate: ({ editor: instance }) => {
      const match = detectSlashMatch(instance);
      setSlashMatch(match);
      const nlMatch = detectNoteLinkMatch(instance);
      setNoteLinkMatch(nlMatch);
      updateBubblePosition(instance);
    },
    onBlur: ({ editor: instance }) => {
      hasLocalEditWhileFocusedRef.current = false;
      if (!isDirtyRef.current) {
        const pendingExternal = pendingExternalValueRef.current;
        pendingExternalValueRef.current = null;
        if (pendingExternal && pendingExternal !== instance.getHTML()) {
          applyExternalContent(instance, pendingExternal);
        }
      }
      window.setTimeout(() => {
        setSlashMatch(null);
        setNoteLinkMatch(null);
        setBubblePos(null);
      }, 120);
    },
  });

  const slashActions: SlashActions = {
    openSketch: () => setSketchOpen(true),
    openVoice: () => setVoiceOpen(true),
    openImage: () => imageInputRef.current?.click(),
    openPdf: () => pdfInputRef.current?.click(),
    openNoteLink: () => {
      setNoteLinkOpenManual(true);
      setNoteLinkIndex(0);
    },
  };

  const filteredSlashCommands = useMemo(() => {
    if (!slashMatch) return [];
    const q = slashMatch.query;
    if (!q) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.id.startsWith(q) ||
        cmd.label.toLowerCase().includes(q) ||
        cmd.keywords.some((kw) => kw.startsWith(q)),
    );
  }, [slashMatch]);

  const noteLinkCandidates = useMemo(() => {
    if (!noteLinkMatch && !noteLinkOpenManual) return [];
    const q = noteLinkMatch?.query ?? "";
    const list = allNotes.filter((n) => n.id !== currentNoteId);
    if (!q) return list.slice(0, 8);
    return list.filter((n) => n.title.toLowerCase().includes(q)).slice(0, 8);
  }, [allNotes, currentNoteId, noteLinkMatch, noteLinkOpenManual]);

  function executeSlashCommand(cmd: SlashCommandItem) {
    if (!editor || !slashMatch) return;
    editor.chain().focus().deleteRange({ from: slashMatch.from, to: slashMatch.to }).run();
    cmd.run(editor, slashActions);
    setSlashMatch(null);
  }

  function insertNoteLink(target: NoteLinkTarget) {
    if (!editor) return;
    const chain = editor.chain().focus();
    if (noteLinkMatch) {
      chain.deleteRange({ from: noteLinkMatch.from, to: noteLinkMatch.to });
    }
    chain
      .insertContent([
        {
          type: "text",
          text: target.title,
          marks: [
            {
              type: "link",
              attrs: {
                href: `#note:${target.id}`,
                "data-note-link": "true",
                "data-note-id": target.id,
              },
            },
          ],
        },
        { type: "text", text: " " },
      ])
      .run();
    setNoteLinkMatch(null);
    setNoteLinkOpenManual(false);
  }

  function handleInsertVoice(payload: VoiceNotePayload) {
    if (!editor) return;
    if (!fitsInlineBudget(editor.getHTML(), payload.dataUrl)) {
      window.alert("Note exceeds 1.8 MB inline size limit. Use the Attachments panel instead.");
      return;
    }
    const m = Math.floor(payload.durationSec / 60);
    const s = payload.durationSec % 60;
    const duration = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    editor
      .chain()
      .focus()
      .insertContent({
        type: "voiceNote",
        attrs: {
          src: payload.dataUrl,
          duration,
          transcript: payload.transcript,
        },
      })
      .run();
  }

  useEffect(() => {
    if (!noteLinkOpenManual) return;
    const closeOnOutside = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest('.note-link-menu, [aria-label^="Link note"]')) return;
      setNoteLinkOpenManual(false);
    };
    document.addEventListener("mousedown", closeOnOutside);
    return () => document.removeEventListener("mousedown", closeOnOutside);
  }, [noteLinkOpenManual]);

  useEffect(() => {
    if (!editor) return;
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        onSaveShortcut?.();
        return;
      }

      const inTextControl =
        document.activeElement instanceof HTMLInputElement ||
        document.activeElement instanceof HTMLTextAreaElement;
      const pickerOpen = (noteLinkMatch || noteLinkOpenManual) && !inTextControl && (editor.isFocused || noteLinkOpenManual);
      if (pickerOpen && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setNoteLinkMatch(null);
        setNoteLinkOpenManual(false);
        return;
      }
      const activeNotePicker = pickerOpen && noteLinkCandidates.length > 0;
      if (activeNotePicker) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          setNoteLinkIndex((current) => (current + 1) % noteLinkCandidates.length);
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          event.stopPropagation();
          setNoteLinkIndex((current) => (current - 1 + noteLinkCandidates.length) % noteLinkCandidates.length);
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          event.stopPropagation();
          const picked = noteLinkCandidates[noteLinkIndex] ?? noteLinkCandidates[0];
          if (picked) insertNoteLink(picked);
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setNoteLinkMatch(null);
          setNoteLinkOpenManual(false);
          return;
        }
      }

      if (slashMatch && filteredSlashCommands.length > 0 && editor.isFocused) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          setSlashIndex((current) => (current + 1) % filteredSlashCommands.length);
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          event.stopPropagation();
          setSlashIndex((current) =>
            (current - 1 + filteredSlashCommands.length) % filteredSlashCommands.length,
          );
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          event.stopPropagation();
          const picked = filteredSlashCommands[slashIndex] ?? filteredSlashCommands[0];
          if (picked) executeSlashCommand(picked);
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setSlashMatch(null);
        }
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, onSaveShortcut, slashMatch, filteredSlashCommands, slashIndex, noteLinkMatch, noteLinkOpenManual, noteLinkCandidates, noteLinkIndex]);

  useEffect(() => {
    if (!editor || isDirty) return;
    hasLocalEditWhileFocusedRef.current = false;
    const pendingExternal = pendingExternalValueRef.current;
    pendingExternalValueRef.current = null;
    if (pendingExternal && pendingExternal !== editor.getHTML()) {
      applyExternalContent(editor, pendingExternal);
    }
  }, [editor, isDirty]);

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);

  // Remote updates (Realtime / polling from another device) refresh the document
  // unless the editor is actively focused with unsaved local edits, and preserve
  // selection bounds when updating an idle focused editor.
  useEffect(() => {
    if (!editor) return;
    if (value === lastEmittedHtmlRef.current) {
      pendingExternalValueRef.current = null;
      return;
    }
    const incoming = markdownToHtml(value);
    if (incoming === lastEmittedHtmlRef.current || incoming === editor.getHTML()) {
      pendingExternalValueRef.current = null;
      return;
    }
    if (editor.isFocused && isDirtyRef.current) {
      pendingExternalValueRef.current = incoming;
      return;
    }
    pendingExternalValueRef.current = null;
    applyExternalContent(editor, incoming);
  }, [editor, value]);

  if (!editor) {
    return <div className="rich-editor-skeleton" aria-hidden="true" />;
  }

  return (
    <div className="rich-editor">
      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="sr-only"
        aria-label="Insert image"
        onChange={(event) => {
          insertImageFileIntoEditor(editor, event.target.files?.[0]);
          event.currentTarget.value = "";
        }}
      />
      <input
        ref={pdfInputRef}
        type="file"
        accept="application/pdf"
        className="sr-only"
        aria-label="Attach PDF"
        onChange={(event) => {
          insertPdfFileIntoEditor(editor, event.target.files?.[0]);
          event.currentTarget.value = "";
        }}
      />

      {readOnly ? null : (
        <Toolbar
          editor={editor}
          panelOpen={panelOpen}
          onTogglePanel={() => setPanelOpen((value) => !value)}
          onOpenImage={() => imageInputRef.current?.click()}
          onOpenPdf={() => pdfInputRef.current?.click()}
          onOpenSketch={() => setSketchOpen(true)}
          onOpenVoice={() => setVoiceOpen(true)}
          onOpenNoteLink={() => {
            setNoteLinkOpenManual((prev) => !prev);
            setNoteLinkIndex(0);
          }}
          className={mobileToolbarOpen ? "is-mobile-open" : ""}
        />
      )}
      <div className="rich-editor-body">
        <div className="rich-editor-scroll" ref={scrollWrapRef}>
          {bubblePos && !readOnly ? (
            <div
              className="editor-bubble-menu"
              style={{ top: bubblePos.top, left: bubblePos.left }}
              role="toolbar"
              aria-label="Selection formatting"
              onMouseDown={(event) => event.preventDefault()}
            >
              <button
                type="button"
                className={editor.isActive("bold") ? "is-active" : ""}
                onClick={() => editor.chain().focus().toggleBold().run()}
                aria-label="Bold"
              >
                <Bold aria-hidden="true" />
              </button>
              <button
                type="button"
                className={editor.isActive("italic") ? "is-active" : ""}
                onClick={() => editor.chain().focus().toggleItalic().run()}
                aria-label="Italic"
              >
                <Italic aria-hidden="true" />
              </button>
              <button
                type="button"
                className={editor.isActive("underline") ? "is-active" : ""}
                onClick={() => editor.chain().focus().toggleUnderline().run()}
                aria-label="Underline"
              >
                <UnderlineIcon aria-hidden="true" />
              </button>
              <button
                type="button"
                className={editor.isActive("strike") ? "is-active" : ""}
                onClick={() => editor.chain().focus().toggleStrike().run()}
                aria-label="Strike"
              >
                <Strikethrough aria-hidden="true" />
              </button>
              <button
                type="button"
                className={editor.isActive("highlight") ? "is-active" : ""}
                onClick={() => editor.chain().focus().toggleHighlight({ color: getLastHighlightColor() }).run()}
                aria-label="Highlight"
              >
                <Highlighter aria-hidden="true" />
              </button>
              <button
                type="button"
                className={editor.isActive("code") ? "is-active" : ""}
                onClick={() => editor.chain().focus().toggleCode().run()}
                aria-label="Inline code"
              >
                <Code aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {slashMatch && filteredSlashCommands.length > 0 && !readOnly ? (
            <div className="slash-menu" role="listbox" aria-label="Insert block">
              {filteredSlashCommands.map((cmd, idx) => (
                <button
                  key={cmd.id}
                  type="button"
                  role="option"
                  aria-selected={idx === slashIndex}
                  className={idx === slashIndex ? "slash-menu-item is-active" : "slash-menu-item"}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    executeSlashCommand(cmd);
                  }}
                >
                  <span>{cmd.label}</span>
                  <kbd>{cmd.shortcut}</kbd>
                </button>
              ))}
            </div>
          ) : null}

          {(noteLinkMatch || noteLinkOpenManual) && !readOnly ? (
            <div className="slash-menu note-link-menu" role="listbox" aria-label="Link to note">
              {noteLinkCandidates.length > 0 ? (
                noteLinkCandidates.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={idx === noteLinkIndex}
                    className={idx === noteLinkIndex ? "slash-menu-item is-active" : "slash-menu-item"}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      insertNoteLink(item);
                    }}
                  >
                    <span>{item.title}</span>
                    <kbd>Note</kbd>
                  </button>
                ))
              ) : (
                <div className="slash-menu-empty">No matching notes</div>
              )}
            </div>
          ) : null}

          <EditorContent editor={editor} />
        </div>
        {panelOpen && !readOnly ? (
          <NoteHighlightsPanel editor={editor} onClose={() => setPanelOpen(false)} />
        ) : null}
      </div>

      {!readOnly ? (
        <div className="editor-floating-bar" role="toolbar" aria-label="Quick insert">
          <button
            type="button"
            className={editor.isActive("taskList") ? "is-active" : ""}
            onClick={() => editor.chain().focus().toggleTaskList().run()}
            aria-label="Checklist"
            title="Checklist"
          >
            <ListChecks aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => imageInputRef.current?.click()}
            aria-label="Insert image"
            title="Insert image"
          >
            <ImagePlus aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setSketchOpen(true)}
            aria-label="Sketch"
            title="Sketch"
          >
            <PenTool aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setVoiceOpen(true)}
            aria-label="Voice note"
            title="Voice note"
          >
            <Mic aria-hidden="true" />
          </button>
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setNoteLinkOpenManual((prev) => !prev);
              setNoteLinkIndex(0);
            }}
            aria-label="Link note"
            title="Link note"
          >
            <NotebookTabs aria-hidden="true" />
          </button>
          <button
            type="button"
            className={mobileToolbarOpen ? "is-active" : ""}
            onClick={() => setMobileToolbarOpen((prev) => !prev)}
            aria-label="Toggle formatting bar"
            aria-expanded={mobileToolbarOpen}
            title="Formatting"
          >
            <SlidersHorizontal aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <div className="rich-footer">
        <span>{countWords(editor.getHTML())} words</span>
      </div>

      <SketchModal
        open={sketchOpen}
        onClose={() => setSketchOpen(false)}
        onInsert={(dataUrl) => {
          if (!fitsInlineBudget(editor.getHTML(), dataUrl)) {
            window.alert("Note exceeds 1.8 MB inline size limit. Use the Attachments panel instead.");
            return;
          }
          editor.chain().focus().setImage({ src: dataUrl, alt: "Sketch" }).run();
        }}
      />

      <VoiceRecorderModal
        open={voiceOpen}
        onClose={() => setVoiceOpen(false)}
        onInsert={handleInsertVoice}
      />
    </div>
  );
}
