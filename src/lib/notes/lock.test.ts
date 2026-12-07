import { describe, expect, it } from "vitest";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { NotesDatabase } from "@/lib/db/database";
import { NotesRepository } from "@/lib/db/repository";
import {
  createLockSecret,
  decryptBodyWithKey,
  decryptLockedBody,
  deriveLockedBodyKey,
  encryptBodyWithKey,
  encryptLockedBody,
  isEncryptedBody,
  isLockSecret,
  verifyLockPin,
} from "@/lib/notes/lock";
import { tagColor } from "@/lib/notes/tags";

describe("tagColor", () => {
  it("is stable for the same label regardless of case or padding", () => {
    expect(tagColor("Work")).toEqual(tagColor("  work "));
  });

  it("separates different labels", () => {
    const samples = new Set(
      ["work", "ideas", "release", "home", "travel", "finance"].map(
        (tag) => `${tagColor(tag).bg}/${tagColor(tag).ink}`,
      ),
    );
    expect(samples.size).toBeGreaterThan(1);
  });
});

describe("note lock", () => {
  it("verifies the correct PIN and rejects others", async () => {
    const secret = await createLockSecret("4821");

    expect(isLockSecret(secret)).toBe(true);
    await expect(verifyLockPin("4821", secret)).resolves.toBe(true);
    await expect(verifyLockPin("1111", secret)).resolves.toBe(false);
  });

  it("uses a fresh salt for every lock", async () => {
    const [first, second] = await Promise.all([createLockSecret("4821"), createLockSecret("4821")]);
    expect(first).not.toBe(second);
  });

  it("rejects malformed secrets", async () => {
    await expect(verifyLockPin("4821", "garbage")).resolves.toBe(false);
    expect(isLockSecret("nope")).toBe(false);
  });

  it("encrypts and decrypts locked note bodies with AES-256-GCM", async () => {
    const secret = await createLockSecret("9081");
    const plaintext = "<p>Top secret <strong>VPS credentials</strong> — root@10.0.0.1</p>";
    const encrypted = await encryptLockedBody(plaintext, "9081", secret);

    expect(isEncryptedBody(encrypted)).toBe(true);
    expect(encrypted).not.toContain("VPS credentials");
    expect(encrypted).not.toContain("root@10.0.0.1");

    await expect(decryptLockedBody(encrypted, "9081", secret)).resolves.toBe(plaintext);
    await expect(decryptLockedBody(encrypted, "0000", secret)).resolves.toBeNull();
  });

  it("remains backward-compatible with legacy unencrypted locked bodies", async () => {
    const secret = await createLockSecret("4821");
    await expect(decryptLockedBody("<p>legacy</p>", "4821", secret)).resolves.toBe("<p>legacy</p>");
    await expect(decryptLockedBody("<p>legacy</p>", "9999", secret)).resolves.toBeNull();
  });

  it("uses PBKDF2 600k v2 format and still verifies legacy v1 150k secrets", async () => {
    const v2Secret = await createLockSecret("4821");
    expect(v2Secret.startsWith("v2:600000:")).toBe(true);

    // Derive a legacy v1 (2-part, 150k) secret directly via WebCrypto
    const salt = new Uint8Array(16).fill(7);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("4821"), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 150_000, hash: "SHA-256" }, key, 256);
    const v1Secret = `${btoa(String.fromCharCode(...salt))}:${btoa(String.fromCharCode(...new Uint8Array(bits)))}`;
    expect(isLockSecret(v1Secret)).toBe(true);
    await expect(verifyLockPin("4821", v1Secret)).resolves.toBe(true);
    const cipher = await encryptLockedBody("<p>v1 secret</p>", "4821", v1Secret);
    await expect(decryptLockedBody(cipher, "4821", v1Secret)).resolves.toBe("<p>v1 secret</p>");
  });

  it("keeps locked note bodies encrypted at rest in Dexie notes and outbox tables", async () => {
    const secret = await createLockSecret("7319");
    const plaintext = "<p>Bank PIN 998877 — do not leak at rest</p>";
    const encrypted = await encryptLockedBody(plaintext, "7319", secret);

    const db = new NotesDatabase(`lock-at-rest-${crypto.randomUUID()}`, { indexedDB, IDBKeyRange });
    const repo = new NotesRepository(db, { now: () => "2026-12-07T00:00:00.000Z" });
    const saved = await repo.localUpsert({
      id: crypto.randomUUID(),
      userId: "u1",
      title: "Secret Note",
      body: encrypted,
      tags: [],
      isPinned: false,
      isArchived: false,
      lockHash: secret,
      deletedAt: null,
      createdAt: "2026-12-07T00:00:00.000Z",
      updatedAt: "2026-12-07T00:00:00.000Z",
      syncStatus: "pending",
    });

    const rawStored = await db.notes.get(saved.id);
    const rawOutbox = await db.outbox.get(saved.id);
    expect(rawStored?.body).toBe(encrypted);
    expect(isEncryptedBody(rawStored?.body)).toBe(true);
    expect(rawStored?.body).not.toContain("998877");
    expect(rawOutbox?.payload.body).toBe(encrypted);
    expect(rawOutbox?.payload.body).not.toContain("998877");
    await db.delete();
  });

  it("derives a reusable AES-GCM CryptoKey that roundtrips with encryptBodyWithKey and decryptBodyWithKey", async () => {
    const secret = await createLockSecret("55221100");
    const wrongSecret = await createLockSecret("55221100");
    const key = await deriveLockedBodyKey("55221100", secret);
    const wrongKey = await deriveLockedBodyKey("55221100", wrongSecret);

    const plaintext = "<p>Fast cached keystroke encryption test</p>";
    const ciphertext = await encryptBodyWithKey(plaintext, key);

    expect(isEncryptedBody(ciphertext)).toBe(true);
    await expect(decryptBodyWithKey(ciphertext, key)).resolves.toBe(plaintext);
    await expect(decryptBodyWithKey(ciphertext, wrongKey)).resolves.toBeNull();
    await expect(decryptLockedBody(ciphertext, "55221100", secret)).resolves.toBe(plaintext);
  });
});
