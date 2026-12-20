import { describe, expect, test } from "vitest";
import {
  exportNotesJson,
  htmlToMarkdown,
  noteToMarkdown,
  noteToTxt,
  parseImportFileContent,
  parseImportJson,
} from "./export";
import type { Note } from "./types";

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: "n1",
    userId: "u1",
    title: "Trip",
    body: "<h2>Pack</h2><p>Bring <strong>charger</strong> and <a href=\"https://example.com\">passport</a></p><ul data-type=\"taskList\"><li data-checked=\"true\"><div><p>Book hotel</p></div></li><li data-checked=\"false\"><div><p>Print ticket</p></div></li></ul>",
    tags: ["travel"],
    isPinned: false,
    isArchived: false,
    deletedAt: null,
    createdAt: "2026-11-24T10:00:00.000Z",
    updatedAt: "2026-11-24T11:00:00.000Z",
    syncStatus: "synced",
    folder: "Personal",
    reminderAt: "2026-11-25T09:00:00.000Z",
    ...overrides,
  };
}

describe("htmlToMarkdown", () => {
  test("converts headings, marks, links, and task lists", () => {
    const md = htmlToMarkdown(makeNote().body);
    expect(md).toContain("## Pack");
    expect(md).toContain("**charger**");
    expect(md).toContain("[passport](https://example.com)");
    expect(md).toContain("- [x] Book hotel");
    expect(md).toContain("- [ ] Print ticket");
  });
});

describe("noteToMarkdown", () => {
  test("includes title, folder and reminder metadata", () => {
    const md = noteToMarkdown(makeNote());
    expect(md).toContain("# Trip");
    expect(md).toContain("<!-- folder: Personal -->");
    expect(md).toContain("<!-- reminder: 2026-11-25T09:00:00.000Z -->");
    expect(md).toContain("Tags: #travel");
  });
});

describe("export/import JSON round-trip", () => {
  test("exported notes parse back with sync reset to pending", () => {
    const notes = [makeNote(), makeNote({ id: "n2", title: "Second", shared: true, ownerEmail: "a@x.io" })];
    const json = exportNotesJson(notes);
    const parsed = parseImportJson(json);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ id: "n1", title: "Trip", syncStatus: "pending", folder: "Personal" });
    // Client-only share markers are stripped on export.
    expect(json).not.toContain("ownerEmail");
    expect(parsed[1].syncStatus).toBe("pending");
  });

  test("rejects files that are not tether-notes exports", () => {
    expect(() => parseImportJson(JSON.stringify({ app: "other", notes: [] }))).toThrow();
  });

  test("exports plain text (.txt) and imports .md and .txt files", () => {
    const txt = noteToTxt(makeNote());
    expect(txt).toContain("Trip");
    expect(txt).toContain("Tags: #travel");

    const [fromMd] = parseImportFileContent(
      "server-guide.md",
      "<!-- folder: Ops -->\n# VPS Setup\n\nRun `systemctl status`\n\nTags: #vps #linux\n",
      "u1",
    );
    expect(fromMd.title).toBe("VPS Setup");
    expect(fromMd.folder).toBe("Ops");
    expect(fromMd.tags).toEqual(["vps", "linux"]);
    expect(fromMd.body).toContain("systemctl status");

    const [fromTxt] = parseImportFileContent("quick-note.txt", "Line one\nLine two", null);
    expect(fromTxt.title).toBe("quick-note");
    expect(fromTxt.body).toBe("Line one\nLine two");
  });

  test("strips unknown/foreign fields on JSON import and escapes parentheses/brackets in Markdown", () => {
    const bundle = JSON.stringify({
      app: "tether-notes",
      version: 1,
      exportedAt: "2026-12-07T00:00:00.000Z",
      notes: [
        {
          ...makeNote(),
          unknownExtra: "should-strip",
          workspaceId: "00000000-0000-0000-0000-000000000099",
          shared: true,
        },
      ],
    });
    const [imported] = parseImportJson(bundle);
    expect("unknownExtra" in imported).toBe(false);
    expect(imported.workspaceId).toBeUndefined();
    expect(imported.shared).toBeUndefined();

    const md = noteToMarkdown(
      makeNote({
        body: '<p><a href="https://en.wikipedia.org/wiki/Rust_(programming_language)">Rust</a> <img src="https://example.com/a(1).png" alt="chart [v1]"></p>',
      }),
    );
    expect(md).toContain("[Rust](https://en.wikipedia.org/wiki/Rust_%28programming_language%29)");
    expect(md).toContain("![chart \\[v1\\]](https://example.com/a%281%29.png)");
  });

  it("roundtrips noteToMarkdown -> parseImportFileContent preserving folder, reminder, title, tags cleanly", () => {
    const original = makeNote({
      title: "Project Alpha: v2.0",
      folder: "Work/Q4",
      reminderAt: "2026-12-20T09:30:00.000Z",
      tags: ["planning", "urgent"],
      body: "First line of body",
    });

    const md = noteToMarkdown(original);
    const [reimported] = parseImportFileContent("project-alpha.md", md, "u1");

    expect(reimported.title).toBe("Project Alpha: v2.0");
    expect(reimported.folder).toBe("Work/Q4");
    expect(reimported.reminderAt).toBe("2026-12-20T09:30:00.000Z");
    expect(reimported.tags).toEqual(["planning", "urgent"]);
    expect(reimported.body).toBe("First line of body");
    expect(reimported.body).not.toContain("<!-- folder:");
    expect(reimported.body).not.toContain("<!-- reminder:");
  });

  it("handles nested lists, multi-paragraph blockquotes, table pipes, and normalizes timestamps", () => {
    const md = htmlToMarkdown(
      '<blockquote><p>Line A</p><p>Line B</p></blockquote><ul><li><p>Parent</p><ul><li><p>Child</p></li></ul></li></ul><table><tr><th>Col | 1</th></tr><tr><td>Val | 1</td></tr></table>',
    );
    expect(md).toContain("> Line A");
    expect(md).toContain("> Line B");
    expect(md).toContain("- Parent\n  - Child");
    expect(md).toContain("Col \\| 1");
    expect(md).toContain("Val \\| 1");

    const bundle = JSON.stringify({
      app: "tether-notes",
      version: 1,
      exportedAt: "2026-12-07T00:00:00Z",
      notes: [
        {
          ...makeNote(),
          createdAt: "2026-12-01 09:00:00Z",
          updatedAt: "2026-12-01 09:30:00Z",
          reminderAt: "2026-12-10 10:00:00Z",
        },
      ],
    });
    const [imported] = parseImportJson(bundle);
    expect(imported.createdAt).toBe("2026-12-01T09:00:00.000Z");
    expect(imported.updatedAt).toBe("2026-12-01T09:30:00.000Z");
    expect(imported.reminderAt).toBe("2026-12-10T10:00:00.000Z");

    const tiptapTaskAndVoice = htmlToMarkdown(
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>Parent task</p><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked><span></span></label><div><p>Nested child</p></div></li></ul></div></li></ul><div data-type="voice-note" data-duration="01:23" data-transcript="hello world"><div class="voice-note-card-head"><span>Voice Note (01:23)</span></div><audio controls src="data:audio/webm;base64,AA=="></audio><p>hello world</p></div>',
    );
    expect(tiptapTaskAndVoice).toContain("- [ ] Parent task\n  - [x] Nested child");
    expect(tiptapTaskAndVoice).toContain("[Voice note (01:23)] hello world");
  });

  it("includes workspaces metadata and preserves workspace notes authored by other members", () => {
    const personal = makeNote({ id: "p-1", userId: "u-me", workspaceId: null });
    const memberWsNote = makeNote({ id: "w-1", userId: "u-hermes", workspaceId: "ws-hermes" });
    const raw = exportNotesJson(
      [personal, memberWsNote],
      [
        { id: "ws-hermes", name: "hermes", role: "owner" },
        { id: "ws-abd", name: "abd jgo hack", role: "member", isFallback: true },
      ],
    );
    const parsed = JSON.parse(raw);
    expect(parsed.workspaces).toEqual([
      { id: "ws-hermes", name: "hermes", role: "owner" },
      { id: "ws-abd", name: "abd jgo hack", role: "member" },
    ]);
    expect(parsed.notes).toHaveLength(2);
    expect(parsed.notes[1].workspaceId).toBe("ws-hermes");

    const reimported = parseImportJson(raw);
    expect(reimported).toHaveLength(2);
  });
});
