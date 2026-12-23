import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RichEditor } from "./rich-editor";

describe("RichEditor remote sync & focus regressions", () => {
  it("opening a note without typing emits 0 onChange updates (0 PUTs)", async () => {
    const onChange = vi.fn();
    render(
      <RichEditor
        value="<p>Existing note content</p>"
        readOnly={false}
        isDirty={false}
        currentNoteId="note-open-0"
        onChange={onChange}
        onSaveShortcut={vi.fn()}
      />,
    );

    await waitFor(() => {
      const pm = document.querySelector(".ProseMirror");
      expect(pm?.textContent).toContain("Existing note content");
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("applies incoming remote content while editor is focused and not dirty, and holds when dirty", async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <RichEditor
        value="<p>Initial text</p>"
        readOnly={false}
        isDirty={false}
        currentNoteId="note-focus-sync"
        onChange={onChange}
        onSaveShortcut={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent).toContain("Initial text");
    });

    const pm = document.querySelector(".ProseMirror") as HTMLElement;
    await act(async () => {
      pm.focus();
      pm.dispatchEvent(new FocusEvent("focus", { bubbles: true }));
    });

    // While focused and NOT dirty, remote update arrives -> applied immediately without firing onChange
    rerender(
      <RichEditor
        value="<p>Updated by Device B</p>"
        readOnly={false}
        isDirty={false}
        currentNoteId="note-focus-sync"
        onChange={onChange}
        onSaveShortcut={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent).toContain("Updated by Device B");
    });
    expect(onChange).not.toHaveBeenCalled();

    // While focused AND dirty, incoming remote update is held until isDirty becomes false
    rerender(
      <RichEditor
        value="<p>Updated by Device B</p>"
        readOnly={false}
        isDirty={true}
        currentNoteId="note-focus-sync"
        onChange={onChange}
        onSaveShortcut={vi.fn()}
      />,
    );
    rerender(
      <RichEditor
        value="<p>Queued remote v3</p>"
        readOnly={false}
        isDirty={true}
        currentNoteId="note-focus-sync"
        onChange={onChange}
        onSaveShortcut={vi.fn()}
      />,
    );
    expect(document.querySelector(".ProseMirror")?.textContent).toContain("Updated by Device B");

    // Once clean (saved), queued remote content flushes cleanly even while still focused
    rerender(
      <RichEditor
        value="<p>Queued remote v3</p>"
        readOnly={false}
        isDirty={false}
        currentNoteId="note-focus-sync"
        onChange={onChange}
        onSaveShortcut={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent).toContain("Queued remote v3");
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});
