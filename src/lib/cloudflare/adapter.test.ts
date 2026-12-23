import { describe, expect, it } from "vitest";
import {
  combinePulledNotes,
  grantedRowToNote,
  noteToRemoteRow,
  remoteRowToNote,
} from "./adapter";
import type { Note } from "@/lib/notes/types";

function makeNote(overrides: Partial<Note> = {}): Note {
  const now = "2026-12-20T00:00:00.000Z";
  return {
    id: "11111111-1111-4111-8111-111111111111",
    userId: "22222222-2222-4222-8222-222222222222",
    title: "Title",
    body: "<p>Body</p>",
    tags: ["work"],
    isPinned: false,
    isArchived: false,
    lockHash: null,
    reminderAt: null,
    folder: "",
    workspaceId: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
    syncStatus: "synced",
    ...overrides,
  };
}

describe("Cloudflare sync adapter mappers", () => {
  it("roundtrips noteToRemoteRow and remoteRowToNote", () => {
    const note = makeNote({ isPinned: true, tags: ["a", "b"] });
    const row = noteToRemoteRow(note);
    expect(row.is_pinned).toBe(true);
    const roundtripped = remoteRowToNote(row, note.userId ?? undefined);
    expect(roundtripped.title).toBe("Title");
    expect(roundtripped.shared).toBe(false);
  });

  it("forces workspace_id null for locked notes", () => {
    const note = makeNote({
      lockHash: "hash",
      workspaceId: "33333333-3333-4333-8333-333333333333",
    });
    expect(noteToRemoteRow(note).workspace_id).toBeNull();
  });

  it("masks locked granted notes and enriches share metadata without duplicates", () => {
    const uid = "22222222-2222-4222-8222-222222222222";
    const own = noteToRemoteRow(makeNote());
    const lockedGranted = {
      id: "44444444-4444-4444-8444-444444444444",
      user_id: "55555555-5555-4555-8555-555555555555",
      title: "Secret",
      body: "Secret body",
      tags: [],
      is_pinned: false,
      is_archived: false,
      is_locked: true,
      reminder_at: null,
      folder: "",
      workspace_id: "66666666-6666-4666-8666-666666666666",
      deleted_at: null,
      created_at: "2026-12-20T00:00:00.000Z",
      updated_at: "2026-12-20T00:00:00.000Z",
    };

    const g = grantedRowToNote(lockedGranted, uid);
    expect(g.title).toBe("");
    expect(g.body).toBe("");
    expect(g.lockHash).toBe("locked");
    expect(g.workspaceId).toBeNull();

    const combined = combinePulledNotes([own], [own, lockedGranted], uid, {
      ownerEmailByNote: new Map([[lockedGranted.id, "owner@example.com"]]),
      groupByNote: new Map([[lockedGranted.id, "Team"]]),
    });
    expect(combined).toHaveLength(2);
    expect(combined[1]?.ownerEmail).toBe("owner@example.com");
    expect(combined[1]?.shareGroup).toBe("Team");
  });
});
