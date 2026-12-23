import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { RichEditor } from "./rich-editor";

beforeAll(() => {
  if (typeof Range !== "undefined") {
    Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect ??= () =>
      ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  }
  if (typeof Element !== "undefined") {
    Element.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  }
});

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

  it("Link note button inserts [[, filters beyond 8 items, and Enter links without leaving typed text", async () => {
    const onChange = vi.fn();
    const allNotes = [
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `n-${idx}`,
        title: `Alpha Note ${idx}`,
      })),
      { id: "target-zeta", title: "Zeta Roadmap" },
    ];

    render(
      <RichEditor
        value="<p>See </p>"
        readOnly={false}
        isDirty={false}
        allNotes={allNotes}
        currentNoteId="n-current"
        onChange={onChange}
        onSaveShortcut={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent).toContain("See");
    });

    const user = userEvent.setup();
    const linkNoteBtn = screen.getByRole("button", { name: "Link note" });
    await user.click(linkNoteBtn);

    await waitFor(() => {
      expect(screen.getByRole("listbox", { name: "Link to note" })).toBeInTheDocument();
    });

    // Type "Zeta" into the focused editor after "[["
    await user.keyboard("Zeta");

    await waitFor(() => {
      const options = screen.getAllByRole("option");
      expect(options).toHaveLength(1);
      expect(options[0]).toHaveTextContent("Zeta Roadmap");
    });

    await user.keyboard("{Enter}");

    await waitFor(() => {
      const link = document.querySelector('.ProseMirror a[data-note-id="target-zeta"]');
      expect(link).not.toBeNull();
      expect(link?.textContent).toBe("Zeta Roadmap");
    });
    expect(document.querySelector(".ProseMirror")?.textContent).not.toContain("[[");
    expect(document.querySelector(".ProseMirror")?.textContent?.trim()).toBe("SeeZeta Roadmap");
  });
});
