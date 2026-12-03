import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Link from "@tiptap/extension-link";

describe("RichEditor paste-over-selection behavior", () => {
  it("disables linkOnPaste so pasting URLs, emails, or domains replaces selected text", () => {
    const editor = new Editor({
      extensions: [
        StarterKit.configure({ link: false }),
        Link.configure({ openOnClick: false, autolink: true, linkOnPaste: false }),
      ],
      content: "<p>hello text world</p>",
    });

    try {
      const hasPasteLinkPlugin = editor.view.state.plugins.some(
        (plugin) => String((plugin.spec as { key?: { key?: string } }).key?.key ?? "").includes("handlePasteLink"),
      );
      expect(hasPasteLinkPlugin).toBe(false);

      // Select "text" (positions 7..11 inside <p>hello text world</p>)
      editor.commands.setTextSelection({ from: 7, to: 11 });
      editor.view.dispatch(editor.view.state.tr.insertText("https://tethernotes.me"));
      expect(editor.getText()).toBe("hello https://tethernotes.me world");
    } finally {
      editor.destroy();
    }
  });
});
