import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { installDesktopClipboardBridge } from "./clipboard";

describe("desktop clipboard bridge", () => {
  let invokeSpy: ReturnType<typeof vi.fn>;
  let origTauriInternals: unknown;
  let origTauri: unknown;

  beforeEach(() => {
    vi.useFakeTimers();
    invokeSpy = vi.fn().mockResolvedValue(undefined);
    const w = window as unknown as Record<string, unknown>;
    origTauriInternals = w.__TAURI_INTERNALS__;
    origTauri = w.__TAURI__;
    w.__TAURI_INTERNALS__ = { invoke: invokeSpy };
    w.__TAURI__ = { core: { invoke: invokeSpy } };
  });

  afterEach(() => {
    vi.useRealTimers();
    const w = window as unknown as Record<string, unknown>;
    w.__TAURI_INTERNALS__ = origTauriInternals;
    w.__TAURI__ = origTauri;
    document.body.innerHTML = "";
  });

  test("blocks password input selections from reaching the desktop clipboard bridge", () => {
    const input = document.createElement("input");
    input.type = "password";
    input.value = "super-secret-pin";
    document.body.appendChild(input);
    input.focus();
    input.setSelectionRange(0, input.value.length);

    const dispose = installDesktopClipboardBridge();
    document.dispatchEvent(new Event("copy", { bubbles: true }));
    vi.advanceTimersByTime(100);

    expect(invokeSpy).not.toHaveBeenCalled();
    dispose();
  });

  test("mirrors normal text input selections to the desktop clipboard bridge", () => {
    const input = document.createElement("input");
    input.type = "text";
    input.value = "public note snippet";
    document.body.appendChild(input);
    input.focus();
    input.setSelectionRange(0, input.value.length);

    const dispose = installDesktopClipboardBridge();
    document.dispatchEvent(new Event("copy", { bubbles: true }));
    vi.advanceTimersByTime(100);

    expect(invokeSpy).toHaveBeenCalledWith("copy_to_clipboard", {
      text: "public note snippet",
      html: null,
    });
    dispose();
  });
});
