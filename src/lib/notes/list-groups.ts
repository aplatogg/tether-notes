import type { Note, NoteSortMode } from "@/lib/notes/types";

export interface NoteTimeGroup {
  key: string;
  label: string;
  isPinnedGroup?: boolean;
  notes: Note[];
}

const SAFE_THUMBNAIL_RE =
  /<img\b[^>]*\bsrc\s*=\s*(?:"(data:image\/(?:png|jpe?g|gif|webp);base64,[^"]+)"|'(data:image\/(?:png|jpe?g|gif|webp);base64,[^']+)')/i;

/** Extracts the first safe inline data-URI image from note HTML for list thumbnails. */
export function extractFirstThumbnail(body: string): string | null {
  if (!body || body.startsWith("enc:v1:")) return null;
  const match = SAFE_THUMBNAIL_RE.exec(body);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Groups notes into Apple Notes-style sections (Pinned, Today, Yesterday,
 * Previous 7 Days, Previous 30 Days, Older). Title sort stays flat.
 */
export function groupNotesByTime(
  notes: Note[],
  sortMode: NoteSortMode = "updated",
  nowMs = Date.now(),
): NoteTimeGroup[] {
  if (notes.length === 0) return [];
  if (sortMode === "title") {
    return [{ key: "all", label: "", notes }];
  }

  const now = new Date(nowMs);
  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  const sevenDaysStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7).getTime();
  const thirtyDaysStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30).getTime();

  const pinned: Note[] = [];
  const today: Note[] = [];
  const yesterday: Note[] = [];
  const prev7: Note[] = [];
  const prev30: Note[] = [];
  const older: Note[] = [];

  for (const note of notes) {
    if (note.isPinned) {
      pinned.push(note);
      continue;
    }
    const rawTs = sortMode === "created" ? note.createdAt : note.updatedAt;
    const ts = Date.parse(rawTs);
    if (!Number.isFinite(ts) || ts >= todayStart) {
      today.push(note);
    } else if (ts >= yesterdayStart) {
      yesterday.push(note);
    } else if (ts >= sevenDaysStart) {
      prev7.push(note);
    } else if (ts >= thirtyDaysStart) {
      prev30.push(note);
    } else {
      older.push(note);
    }
  }

  const groups: NoteTimeGroup[] = [];
  if (pinned.length) groups.push({ key: "pinned", label: "Pinned", isPinnedGroup: true, notes: pinned });
  if (today.length) groups.push({ key: "today", label: "Today", notes: today });
  if (yesterday.length) groups.push({ key: "yesterday", label: "Yesterday", notes: yesterday });
  if (prev7.length) groups.push({ key: "prev7", label: "Previous 7 Days", notes: prev7 });
  if (prev30.length) groups.push({ key: "prev30", label: "Previous 30 Days", notes: prev30 });
  if (older.length) groups.push({ key: "older", label: "Older", notes: older });
  return groups;
}
