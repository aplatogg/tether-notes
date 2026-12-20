import { describe, expect, test, vi } from "vitest";
import { CloudflareTetherClient } from "./client";
import { MAX_ATTACHMENT_BYTES, safeAttachmentMime, uploadAttachment } from "./attachments";

describe("Cloudflare attachments helpers", () => {
  test("rejects files above the cap before any network call", async () => {
    const client = new CloudflareTetherClient("https://example.workers.dev");
    const spy = vi.spyOn(client, "request");
    const big = new Blob([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)]);
    await expect(uploadAttachment(client, "n", "u", big, "big.bin")).rejects.toThrow(/too large/i);
    expect(spy).not.toHaveBeenCalled();
  });

  test("downgrades active HTML/SVG/JS attachment MIME types to octet-stream", () => {
    expect(safeAttachmentMime("text/html; charset=utf-8", "evil.html")).toBe(
      "application/octet-stream",
    );
    expect(safeAttachmentMime("image/svg+xml", "logo.svg")).toBe("application/octet-stream");
    expect(safeAttachmentMime("text/plain", "payload.svg")).toBe("application/octet-stream");
    expect(safeAttachmentMime("image/png", "photo.png")).toBe("image/png");
    expect(safeAttachmentMime("application/pdf", "doc.pdf")).toBe("application/pdf");
  });
});
