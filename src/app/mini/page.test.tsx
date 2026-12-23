import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Note } from "@/lib/notes/types";
import MiniPage from "./page";

const mockSaveNote = vi.fn();
const mockCreateNote = vi.fn();

const seedNote: Note = {
  id: "11111111-1111-4111-8111-111111111111",
  userId: "user-1",
  title: "Old title",
  body: "Old body",
  tags: [],
  isPinned: false,
  isArchived: false,
  lockHash: null,
  reminderAt: null,
  folder: "General",
  workspaceId: null,
  deletedAt: null,
  createdAt: "2026-12-23T06:00:00.000Z",
  updatedAt: "2026-12-23T06:00:00.000Z",
  syncStatus: "synced",
};

let currentWorkspaceNotes: Note[] = [seedNote];

vi.mock("@/lib/cloudflare/client", () => ({
  getCloudflareBrowserClient: () => null,
}));

vi.mock("@/lib/cloudflare/adapter", () => ({
  createCloudflareSyncAdapter: () => null,
}));

vi.mock("@/hooks/use-notes-workspace", () => ({
  useNotesWorkspace: () => ({
    notes: currentWorkspaceNotes,
    isLoading: false,
    syncState: { phase: "synced", pending: 0, attempt: 0 },
    saveNote: mockSaveNote,
    createNote: mockCreateNote,
  }),
}));

describe("MiniPage conflict base version", () => {
  beforeEach(() => {
    mockSaveNote.mockReset().mockResolvedValue(seedNote);
    mockCreateNote.mockReset();
    currentWorkspaceNotes = [seedNote];
  });

  it("passes original note.updatedAt (editingBaseRef) to saveNote even if main window updated the note afterward", async () => {
    render(<MiniPage />);

    const recentBtn = await screen.findByRole("button", { name: "Old title" });
    fireEvent.click(recentBtn);

    const textarea = screen.getByLabelText("Quick note") as HTMLTextAreaElement;
    expect(textarea.value).toBe("Old title\nOld body");

    // Main window updates the same note to a newer updatedAt while mini is editing
    currentWorkspaceNotes = [
      {
        ...seedNote,
        title: "Main title",
        body: "Main edit",
        updatedAt: "2026-12-23T06:05:00.000Z",
      },
    ];

    fireEvent.change(textarea, { target: { value: "Mini title\nMini edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => {
      expect(mockSaveNote).toHaveBeenCalledTimes(1);
    });
    expect(mockSaveNote).toHaveBeenCalledWith(
      expect.objectContaining({
        id: seedNote.id,
        title: "Mini title",
        body: "Mini edit",
      }),
      "2026-12-23T06:00:00.000Z",
    );
  });
});
