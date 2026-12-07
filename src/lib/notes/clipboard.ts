import { isTauriDesktop } from "@/lib/notes/local-mirror";

interface TauriInvokeGlobal {
  __TAURI__?: {
    core?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  };
}

let pendingBridgeTimer: number | null = null;

function clearPendingBridgeTimer() {
  if (pendingBridgeTimer !== null) {
    window.clearTimeout(pendingBridgeTimer);
    pendingBridgeTimer = null;
  }
}

async function invokeDesktopClipboard(text: string, html?: string | null): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  const invoke = (window as unknown as TauriInvokeGlobal).__TAURI__?.core?.invoke;
  if (typeof invoke !== "function") return false;
  try {
    await invoke("copy_to_clipboard", { text, html: html ?? null });
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies plain text to the system clipboard. On Windows Tauri desktop builds,
 * writes via the native Win32 clipboard command so Windows Clipboard History
 * (Win+V) records the entry; falls back to navigator.clipboard on web.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  clearPendingBridgeTimer();
  if (await invokeDesktopClipboard(text, null)) {
    return true;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function isInsideCodeElement(node: Node | null): boolean {
  let current: Node | null = node;
  while (current) {
    if (
      current instanceof HTMLElement &&
      (current.tagName === "PRE" || current.tagName === "CODE")
    ) {
      return true;
    }
    current = current.parentNode;
  }
  return false;
}

function captureCurrentSelection(): { text: string; html: string | null } {
  const active = document.activeElement;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement
  ) {
    const start = active.selectionStart ?? 0;
    const end = active.selectionEnd ?? 0;
    if (end > start) {
      return { text: active.value.slice(start, end), html: null };
    }
  }

  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return { text: "", html: null };
  }

  const range = selection.getRangeAt(0);
  const plainSelection = selection.toString();

  // Plain-text code selections should not drag rich HTML wrappers or UI copy buttons.
  if (isInsideCodeElement(range.commonAncestorContainer)) {
    return { text: plainSelection, html: null };
  }

  let html: string | null = null;
  const cleanText = plainSelection;
  try {
    const wrapper = document.createElement("div");
    wrapper.appendChild(range.cloneContents());
    wrapper
      .querySelectorAll('[contenteditable="false"], .code-copy-button')
      .forEach((el) => el.remove());
    const serialized = wrapper.innerHTML.trim();
    if (serialized) html = serialized;
  } catch {
    html = null;
  }

  return { text: cleanText, html };
}

/**
 * WebView2 copy/cut events on Windows often bypass Windows Clipboard History
 * (Win+V). This bridge mirrors copied text/HTML through the native Win32
 * clipboard immediately after WebView2 finishes its copy/cut dispatch.
 */
export function installDesktopClipboardBridge(): () => void {
  if (!isTauriDesktop()) return () => {};

  const onCopyOrCut = (event: ClipboardEvent) => {
    const target = event.target;
    if (target instanceof Element && target.closest(".ProseMirror")) {
      // TipTap / ProseMirror writes its own structured data-pm-slice clipboard
      // payload; overwriting it 45ms later strips node metadata on paste.
      return;
    }
    const { text, html } = captureCurrentSelection();
    if (!text) return;

    clearPendingBridgeTimer();
    pendingBridgeTimer = window.setTimeout(() => {
      pendingBridgeTimer = null;
      void invokeDesktopClipboard(text, html);
    }, 45);
  };

  // Capture phase ensures selection is read before cut mutates the DOM.
  document.addEventListener("copy", onCopyOrCut, true);
  document.addEventListener("cut", onCopyOrCut, true);

  return () => {
    clearPendingBridgeTimer();
    document.removeEventListener("copy", onCopyOrCut, true);
    document.removeEventListener("cut", onCopyOrCut, true);
  };
}
