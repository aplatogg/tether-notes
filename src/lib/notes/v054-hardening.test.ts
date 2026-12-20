import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { createNotesDatabase } from "@/lib/db/database";
import { NotesRepository } from "@/lib/db/repository";
import {
  createLockSecret,
  decryptBodyWithKey,
  deriveLockedBodyKey,
  encryptBodyWithKey,
} from "@/lib/notes/lock";
import { compareIsoTimestamps, createDraftNote } from "@/lib/notes/model";
import { isSafePdfHref, sanitizePdfDownloadName } from "@/lib/notes/rich";
import { safeAttachmentMime } from "@/lib/cloudflare/attachments";
import { SyncEngine, type SyncAdapter } from "@/lib/sync/engine";

describe("v0.5.4 security & sync hardening regressions", () => {
  it("compares microsecond and Postgres wire timestamps without Date.parse precision loss", () => {
    const older = "2026-12-17T04:00:00.123111Z";
    const newer = "2026-12-17 04:00:00.123456+00";
    expect(compareIsoTimestamps(older, newer)).toBe(-1);
    expect(compareIsoTimestamps(newer, older)).toBe(1);
    expect(compareIsoTimestamps("2026-12-17T04:00:00.123000Z", "2026-12-17 04:00:00.123+00")).toBe(0);
  });

  it("binds enc:v2 AES-256-GCM ciphertext to noteId AAD and blocks cross-note ciphertext swap", async () => {
    const pin = "CorrectHorse99!";
    const secret = await createLockSecret(pin);
    const key = await deriveLockedBodyKey(pin, secret);
    const noteA = "11111111-1111-4111-8111-111111111111";
    const noteB = "22222222-2222-4222-8222-222222222222";

    const ct = await encryptBodyWithKey("<p>Top secret</p>", key, noteA);
    expect(ct.startsWith("enc:v2:")).toBe(true);
    expect(await decryptBodyWithKey(ct, key, noteA)).toBe("<p>Top secret</p>");
    expect(await decryptBodyWithKey(ct, key, noteB)).toBeNull();
    expect(await decryptBodyWithKey(ct, key)).toBeNull();
  });

  it("enforces %PDF- base64 magic bytes on inline PDFs and sanitizes download filenames", () => {
    const validPdfBase64 = btoa("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
    const fakePdfBase64 = btoa("<script>alert(1)</script>");

    expect(isSafePdfHref(`data:application/pdf;base64,${validPdfBase64}`)).toBe(true);
    expect(isSafePdfHref(`data:application/pdf;base64,${fakePdfBase64}`)).toBe(false);
    expect(sanitizePdfDownloadName("../../payload.html")).toBe("payload_html.pdf");
  });

  it("forces active web MIME types and extensions to application/octet-stream", () => {
    expect(safeAttachmentMime("text/html", "doc.html")).toBe("application/octet-stream");
    expect(safeAttachmentMime("image/svg+xml", "icon.svg")).toBe("application/octet-stream");
    expect(safeAttachmentMime("text/plain", "sneaky.html")).toBe("application/octet-stream");
    expect(safeAttachmentMime("image/png", "diagram.png")).toBe("image/png");
  });

  it("preserves deletedAt on localImport and evicts hard-deleted notes from SyncEngine.getLastPull", async () => {
    const db = createNotesDatabase(`test-v054-${crypto.randomUUID()}`, {
      indexedDB: new IDBFactory(),
      IDBKeyRange,
    });
    const repo = new NotesRepository(db);
    const userId = "33333333-3333-4333-8333-333333333333";

    const trashed = {
      ...createDraftNote({ userId, title: "Stay in trash" }),
      deletedAt: "2026-12-16T00:00:00.000Z",
    };
    const imported = await repo.localImport(trashed, userId);
    expect(imported.deletedAt).toBe("2026-12-16T00:00:00.000Z");
    const outbox = await repo.listOutbox(userId);
    expect(outbox[0]?.kind).toBe("delete");

    const liveNote = createDraftNote({ userId, title: "Live note" });
    const adapter: SyncAdapter = {
      pull: async () => [liveNote],
      upsert: async (n) => n,
      softDelete: async (n) => n,
    };
    const engine = new SyncEngine(repo, adapter, userId, { pollIntervalMs: 0 });
    await engine.sync();
    expect(engine.getLastPull()?.some((n) => n.id === liveNote.id)).toBe(true);

    engine.evictLocal(liveNote.id);
    expect(engine.getLastPull()?.some((n) => n.id === liveNote.id)).toBe(false);
    await db.delete();
  });
});
