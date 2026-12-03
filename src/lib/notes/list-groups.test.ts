import { describe, expect, it } from "vitest";
import { extractFirstThumbnail, groupNotesByTime } from "@/lib/notes/list-groups";
import type { Note } from "@/lib/notes/types";

function makeNote(id: string, updatedAt: string, overrides: Partial<Note> = {}): Note {
  return {
    id,
    userId: null,
    title: `Note ${id}`,
    body: "<p>hello</p>",
    tags: [],
    isPinned: false,
    isArchived: false,
    deletedAt: null,
    lockHash: null,
    reminderAt: null,
    createdAt: updatedAt,
    updatedAt,
    syncStatus: "synced",
    ...overrides,
  };
}

describe("list-groups", () => {
  it("extracts safe base64 image thumbnails and ignores unsafe URLs or encrypted bodies", () => {
    expect(extractFirstThumbnail('<p>hi</p><img src="data:image/png;base64,AAA=" alt="x">')).toBe(
      "data:image/png;base64,AAA=",
    );
    expect(extractFirstThumbnail('<img src="https://evil.test/a.png">')).toBeNull();
    expect(extractFirstThumbnail("enc:v1:abc:def")).toBeNull();
  });

  it("groups notes into Pinned, Today, Yesterday, Previous 7 Days, Previous 30 Days, Older", () => {
    const now = new Date(2026, 11, 3, 15, 0, 0).getTime();
    const iso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString();
    const notes = [
      makeNote("pin", iso(20), { isPinned: true }),
      makeNote("t1", iso(0)),
      makeNote("y1", iso(1)),
      makeNote("w1", iso(4)),
      makeNote("m1", iso(15)),
      makeNote("o1", iso(45)),
    ];

    const groups = groupNotesByTime(notes, "updated", now);
    expect(groups.map((g) => g.label)).toEqual([
      "Pinned",
      "Today",
      "Yesterday",
      "Previous 7 Days",
      "Previous 30 Days",
      "Older",
    ]);
    expect(groups[0].notes.map((n) => n.id)).toEqual(["pin"]);
  });

  it("keeps a single flat group when sorted by title", () => {
    const notes = [makeNote("a", new Date().toISOString(), { isPinned: true })];
    const groups = groupNotesByTime(notes, "title");
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe("all");
  });
});
