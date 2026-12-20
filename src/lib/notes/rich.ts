import DOMPurify from "dompurify";
import { parseBlocks, parseInline } from "@/lib/notes/format";
import { normalizeHighlightColor } from "@/lib/notes/highlight-colors";

const HTML_PATTERN =
  /^\s*<(?:p|div|h[1-6]|ul|ol|li|blockquote|pre|code|table|thead|tbody|tr|th|td|hr|br|img|audio|a|strong|em|u|s|mark|span|label|input|details|summary)(?:\s[^>]*|\/?)>/i;

/** Notes written by the rich editor store HTML; older notes store markdown. */
export function isHtmlBody(body: string): boolean {
  return HTML_PATTERN.test(body);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineToHtml(text: string): string {
  return parseInline(text)
    .map((token) => {
      if (token.type === "bold") return `<strong>${escapeHtml(token.text)}</strong>`;
      if (token.type === "italic") return `<em>${escapeHtml(token.text)}</em>`;
      if (token.type === "code") return `<code>${escapeHtml(token.text)}</code>`;
      if (token.type === "highlight") {
        return `<mark data-color="yellow">${escapeHtml(token.text)}</mark>`;
      }
      return escapeHtml(token.text);
    })
    .join("");
}

/** Converts the legacy markdown subset into editor HTML. */
export function markdownToHtml(body: string): string {
  if (isHtmlBody(body)) {
    return typeof window !== "undefined" ? sanitizeHtml(body) : body;
  }
  if (!body.trim()) return "<p></p>";

  const blocks = parseBlocks(body);
  const html: string[] = [];
  let list: { type: "bullet" | "task" | "ordered"; items: string[] } | null = null;

  const flush = () => {
    if (!list) return;
    if (list.type === "ordered") {
      html.push(`<ol>${list.items.map((item) => `<li><p>${item}</p></li>`).join("")}</ol>`);
    } else if (list.type === "task") {
      html.push(
        `<ul data-type="taskList">${list.items
          .map(
            (item) =>
              `<li data-type="taskItem" data-checked="${item.startsWith("[x]")}">` +
              `<p>${item.replace(/^\[[ x]\]\s?/, "")}</p></li>`,
          )
          .join("")}</ul>`,
      );
    } else {
      html.push(`<ul>${list.items.map((item) => `<li><p>${item}</p></li>`).join("")}</ul>`);
    }
    list = null;
  };

  for (const block of blocks) {
    if (block.type === "bullet" || block.type === "checklist" || block.type === "ordered") {
      const type = block.type === "checklist" ? "task" : block.type;
      if (!list || list.type !== type) {
        flush();
        list = { type, items: [] };
      }
      const prefix = block.type === "checklist" ? (block.checked ? "[x] " : "[ ] ") : "";
      list.items.push(`${prefix}${inlineToHtml(block.text || "")}`);
      continue;
    }

    flush();

    if (block.type === "heading") html.push(`<h1>${inlineToHtml(block.text)}</h1>`);
    else if (block.type === "subheading") html.push(`<h2>${inlineToHtml(block.text)}</h2>`);
    else if (block.type === "code") {
      html.push(`<pre><code>${escapeHtml(block.text)}</code></pre>`);
    } else if (block.text.trim().length > 0) {
      html.push(`<p>${inlineToHtml(block.text)}</p>`);
    }
  }

  flush();
  return html.join("") || "<p></p>";
}

/**
 * Schemes a note may link to (`<a href>`). Relative in-app paths are allowed
 * separately, but protocol-relative URLs (`//evil.com` or `\\evil.com`) are
 * always rejected so an external link cannot masquerade as an in-app route.
 */
const SAFE_HREF_SCHEME = /^(?:https?:|mailto:)/i;
/**
 * Schemes a note image (`<img src>`) may load. Arbitrary third-party `http(s):`
 * origins are blocked to prevent blind SSRF / tracking pixels / IP leaks in
 * shared notes; only inline base64 data URLs and in-app relative paths survive.
 */
const SAFE_IMG_SRC_SCHEME = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i;
const SAFE_AUDIO_SRC_SCHEME = /^data:audio\/(?:webm|ogg|mp4|mpeg|wav|aac);base64,/i;
const SAFE_PDF_HREF_SCHEME = /^data:application\/pdf;base64,/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const PROTOCOL_RELATIVE = /^[/\\]{2}/;
// Reject ASCII C0/DEL control chars so leading/embedded \x01 or \t cannot
// disguise `https:` or `//evil.com` as a relative URL before browser normalization.
const HAS_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isSafeRelativeUrl(trimmed: string): boolean {
  if (!trimmed) return false;
  if (HAS_CONTROL_CHARS.test(trimmed)) return false;
  if (PROTOCOL_RELATIVE.test(trimmed)) return false;
  return !HAS_SCHEME.test(trimmed);
}

export function isSafeHref(value: string): boolean {
  const trimmed = value.trim();
  if (HAS_CONTROL_CHARS.test(trimmed)) return false;
  if (PROTOCOL_RELATIVE.test(trimmed)) return false;
  if (SAFE_HREF_SCHEME.test(trimmed)) return true;
  if (isSafePdfHref(trimmed)) return true;
  return isSafeRelativeUrl(trimmed);
}

export function isSafePdfHref(value: string): boolean {
  const trimmed = value.trim();
  if (HAS_CONTROL_CHARS.test(trimmed)) return false;
  if (!SAFE_PDF_HREF_SCHEME.test(trimmed)) return false;
  const payload = trimmed.slice(trimmed.indexOf(",") + 1).trim();
  // "%PDF-" in base64 always begins with "JVBERi0" (prevents arbitrary binary/script smuggling under application/pdf).
  return payload.startsWith("JVBERi0");
}

export function sanitizePdfDownloadName(raw: string | null | undefined): string {
  const cleaned = (raw ?? "document")
    .replace(/\.pdf$/i, "")
    .replace(/[^\w()\- ]+/gu, "_")
    .replace(/_+/gu, "_")
    .slice(0, 100)
    .trim()
    .replace(/^[_ ]+|[_ ]+$/gu, "");
  return `${cleaned || "document"}.pdf`;
}

export function isSafeImgSrc(value: string): boolean {
  const trimmed = value.trim();
  if (HAS_CONTROL_CHARS.test(trimmed)) return false;
  if (SAFE_IMG_SRC_SCHEME.test(trimmed)) return true;
  return isSafeRelativeUrl(trimmed);
}

export function isSafeAudioSrc(value: string): boolean {
  const trimmed = value.trim();
  if (HAS_CONTROL_CHARS.test(trimmed)) return false;
  if (SAFE_AUDIO_SRC_SCHEME.test(trimmed)) return true;
  return isSafeRelativeUrl(trimmed);
}

function closestTaskItem(element: Element): Element | null {
  let node: Element | null = element.parentElement;
  while (node) {
    if (node.tagName === "LI" && node.getAttribute("data-type") === "taskItem") return node;
    node = node.parentElement;
  }
  return null;
}

let hooksInstalled = false;

/**
 * Lazily binds DOMPurify hooks only when a DOM window exists (browser or jsdom
 * tests). Keeping top-level module evaluation free of jsdom/DOMPurify calls
 * prevents Node 26 ESM require crashes during Next.js server rendering.
 */
function ensurePurify(): typeof DOMPurify | null {
  if (typeof DOMPurify.addHook !== "function" || typeof DOMPurify.sanitize !== "function") {
    return null;
  }

  if (!hooksInstalled) {
    hooksInstalled = true;

    // Hooks run for every sanitizeHtml() call, which is the only path that writes
    // remote HTML into the DOM. They narrow what DOMPurify's allowlist already lets
    // through, rather than replacing it.
    DOMPurify.addHook("uponSanitizeAttribute", (node, data) => {
      // DOMPurify's global ALLOWED_URI_REGEXP also vets unrelated attributes, which
      // dropped start="3" and type="checkbox". Scheme checks live here instead.
      if (data.attrName === "href") {
        if (!isSafeHref(data.attrValue)) data.keepAttr = false;
      } else if (data.attrName === "src") {
        const tag = (node as Element | null)?.tagName;
        if (tag === "AUDIO") {
          if (!isSafeAudioSrc(data.attrValue)) data.keepAttr = false;
        } else if (!isSafeImgSrc(data.attrValue)) {
          data.keepAttr = false;
        }
      }
    });

    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      const element = node as Element;

      // Highlight color is a closed vocabulary and only belongs on <mark>; a
      // data-color elsewhere is either a mistake or an attempt to smuggle state.
      if (element.tagName === "MARK") {
        element.setAttribute(
          "data-color",
          normalizeHighlightColor(element.getAttribute("data-color")),
        );
      } else if (element.hasAttribute("data-color")) {
        element.removeAttribute("data-color");
      }

      if (element.tagName === "INPUT") {
        // Only the disabled checkbox a task list renders survives; this removes the
        // fake-password-field shape a phishing overlay needs.
        const type = (element.getAttribute("type") ?? "").toLowerCase();
        const parent = element.parentElement;
        const taskItem = closestTaskItem(element);
        const validTaskCheckbox =
          type === "checkbox" && parent?.tagName === "LABEL" && taskItem !== null;
        if (!validTaskCheckbox) {
          element.remove();
          return;
        }
        for (const attribute of [...element.attributes]) {
          if (attribute.name !== "type" && attribute.name !== "disabled" && attribute.name !== "checked") {
            element.removeAttribute(attribute.name);
          }
        }
        element.setAttribute("type", "checkbox");
        element.setAttribute("disabled", "");
        if (taskItem.getAttribute("data-checked") === "true") {
          element.setAttribute("checked", "");
        } else {
          element.removeAttribute("checked");
        }
        return;
      }

      if (element.tagName === "LABEL" && closestTaskItem(element) === null) {
        element.remove();
        return;
      }

      if (element.tagName === "A") {
        element.setAttribute("rel", "noopener noreferrer nofollow ugc");
        const href = (element.getAttribute("href") ?? "").trim();
        if (HAS_CONTROL_CHARS.test(href)) {
          element.removeAttribute("href");
          element.removeAttribute("target");
          element.removeAttribute("download");
        } else if (/^(?:https?:|mailto:)/i.test(href)) {
          // Relative links stay in-app; external ones open in a new tab safely.
          element.setAttribute("target", "_blank");
          element.removeAttribute("download");
        } else {
          element.removeAttribute("target");
          if (element.hasAttribute("download")) {
            if (!isSafePdfHref(href)) {
              element.removeAttribute("download");
            } else {
              element.setAttribute("download", sanitizePdfDownloadName(element.getAttribute("download")));
            }
          }
        }
      }
    });
  }

  return DOMPurify;
}

export function sanitizeHtml(html: string): string {
  const purify = ensurePurify();
  if (!purify) return "";

  return purify.sanitize(html, {
    ADD_DATA_URI_TAGS: ["a"],
    ALLOWED_TAGS: [
      "p", "h1", "h2", "h3", "h4", "strong", "em", "u", "s", "code", "pre",
      "ul", "ol", "li", "blockquote", "br", "hr", "a", "img", "mark", "audio",
      "table", "tbody", "thead", "tr", "th", "td", "colgroup", "col", "span", "div",
      "label", "input", "details", "summary",
    ],
    // No style and no class: a shared note must not restyle or overlay the page.
    // Links are checked by the hook above; data-* and list attrs stay for the editor.
    ALLOWED_ATTR: [
      "href", "target", "rel", "src", "alt", "title", "controls", "download",
      "data-type", "data-checked", "data-color", "data-note-link", "data-note-id",
      "data-pdf-name", "data-pdf-size", "data-pdf-download", "data-duration",
      "data-transcript", "colspan", "rowspan", "colwidth", "start",
      "type", "disabled", "checked",
    ],
  });
}

const PLAIN_TEXT_CACHE_LIMIT = 500;
const plainTextCache = new Map<string, string>();

function asciiLower(str: string): string {
  return str.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) | 32));
}

function stripTagBlock(html: string, tagName: string): string {
  const lower = asciiLower(html);
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  let cursor = 0;
  let out = "";
  let noMoreClose = false;

  while (cursor < html.length) {
    const start = lower.indexOf(openPrefix, cursor);
    if (start === -1) {
      out += html.slice(cursor);
      break;
    }
    const nextChar = lower[start + openPrefix.length] ?? "";
    if (nextChar !== ">" && !/\s|\//.test(nextChar)) {
      out += html.slice(cursor, start + openPrefix.length);
      cursor = start + openPrefix.length;
      continue;
    }
    const openEnd = html.indexOf(">", start + openPrefix.length);
    if (openEnd === -1) {
      out += html.slice(cursor);
      break;
    }
    const closeStart = noMoreClose ? -1 : lower.indexOf(closeTag, openEnd + 1);
    if (closeStart === -1) {
      noMoreClose = true;
      // No closing tag exists anywhere after this point: strip only the open tag token in O(1).
      out += html.slice(cursor, start);
      cursor = openEnd + 1;
      continue;
    }
    out += html.slice(cursor, start);
    cursor = closeStart + closeTag.length;
  }

  return out;
}

/**
 * Strips HTML tags and decodes common entities into plain text without spinning
 * up a full DOMPurify DOM tree parse on every list row and search keystroke.
 */
function htmlToPlainTextFast(html: string): string {
  const withoutScripts = stripTagBlock(stripTagBlock(html, "script"), "style");
  return withoutScripts
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h1|h2|h3|h4|li|blockquote|pre|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

export function clearPlainTextCache(): void {
  plainTextCache.clear();
}

/** Plain text used for list previews, search and titles. */
export function bodyToPlainText(body: string, options?: { skipCache?: boolean }): string {
  if (!body || body.startsWith("enc:v1:") || body.startsWith("enc:v2:")) return "";

  if (!options?.skipCache) {
    const cached = plainTextCache.get(body);
    if (cached !== undefined) return cached;
  }

  const html = isHtmlBody(body) ? body : markdownToHtml(body);
  const text = htmlToPlainTextFast(html);

  if (!options?.skipCache) {
    if (plainTextCache.size >= PLAIN_TEXT_CACHE_LIMIT) {
      const oldestKey = plainTextCache.keys().next().value;
      if (oldestKey !== undefined) plainTextCache.delete(oldestKey);
    }
    plainTextCache.set(body, text);
  }

  return text;
}

export function countWords(body: string): number {
  const text = bodyToPlainText(body);
  if (!text) return 0;
  return text.split(/\s+/).filter(Boolean).length;
}
