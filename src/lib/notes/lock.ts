const LEGACY_ITERATIONS = 150_000;
const CURRENT_ITERATIONS = 600_000;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 2_000_000;
const KEY_LENGTH = 32;
const ENCRYPTED_V1_PREFIX = "enc:v1:";
const ENCRYPTED_V2_PREFIX = "enc:v2:";

function aadBytes(noteId?: string): BufferSource | undefined {
  if (!noteId) return undefined;
  return new TextEncoder().encode(`tether:note:v2:${noteId}`) as unknown as BufferSource;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

interface ParsedLockSecret {
  iterations: number;
  salt: Uint8Array;
  expected: Uint8Array;
}

function parseLockSecret(secret: string): ParsedLockSecret | null {
  if (typeof secret !== "string" || !secret) return null;
  const parts = secret.split(":");
  let iterations: number;
  let saltPart: string;
  let hashPart: string;

  if (parts.length === 4 && parts[0] === "v2") {
    const parsedIter = Number(parts[1]);
    if (!Number.isInteger(parsedIter) || parsedIter < MIN_ITERATIONS || parsedIter > MAX_ITERATIONS) {
      return null;
    }
    iterations = parsedIter;
    saltPart = parts[2] ?? "";
    hashPart = parts[3] ?? "";
  } else if (parts.length === 2) {
    iterations = LEGACY_ITERATIONS;
    saltPart = parts[0] ?? "";
    hashPart = parts[1] ?? "";
  } else {
    return null;
  }

  if (!saltPart || !hashPart) return null;
  try {
    const salt = fromBase64(saltPart);
    const expected = fromBase64(hashPart);
    if (salt.length === 0 || expected.length === 0) return null;
    return { iterations, salt, expected };
  } catch {
    return null;
  }
}

async function importPinKey(pin: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pin),
    "PBKDF2",
    false,
    usages,
  );
}

async function derive(pin: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await importPinKey(pin, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as unknown as BufferSource, iterations, hash: "SHA-256" },
    key,
    KEY_LENGTH * 8,
  );
  return new Uint8Array(bits);
}

async function deriveAesKey(
  pin: string,
  salt: Uint8Array,
  iterations: number,
  usages: ("encrypt" | "decrypt")[],
): Promise<CryptoKey> {
  // Domain-separated salt for encryption so the AES key is cryptographically
  // independent from the verification hash stored in lock_hash.
  const encSalt = new Uint8Array(salt.length + 4);
  encSalt.set(salt, 0);
  encSalt.set([0x65, 0x6e, 0x63, 0x31], salt.length); // "enc1"

  const baseKey = await importPinKey(pin, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: encSalt as unknown as BufferSource,
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    usages,
  );
}

/** Creates the `v2:<iterations>:<salt>:<hash>` string stored with a locked note. */
export async function createLockSecret(pin: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(pin, salt, CURRENT_ITERATIONS);
  return `v2:${CURRENT_ITERATIONS}:${toBase64(salt)}:${toBase64(hash)}`;
}

export async function verifyLockPin(pin: string, secret: string): Promise<boolean> {
  const parsed = parseLockSecret(secret);
  if (!parsed) return false;

  const hash = await derive(pin, parsed.salt, parsed.iterations);

  // Constant-time comparison over equal-length byte arrays.
  if (parsed.expected.length !== hash.length) return false;

  let difference = 0;
  for (let index = 0; index < parsed.expected.length; index += 1) {
    difference |= parsed.expected[index] ^ hash[index];
  }

  return difference === 0;
}

export function isLockSecret(value: string | null | undefined): boolean {
  return typeof value === "string" && parseLockSecret(value) !== null;
}

/** True when a note body carries an AES-256-GCM encrypted payload. */
export function isEncryptedBody(body: string | null | undefined): boolean {
  return (
    typeof body === "string" &&
    (body.startsWith(ENCRYPTED_V1_PREFIX) || body.startsWith(ENCRYPTED_V2_PREFIX))
  );
}

/**
 * Derives a reusable non-extractable AES-256-GCM key from the user's PIN and
 * `lockSecret` so editing an unlocked note does not re-run 600k PBKDF2 rounds
 * on every keystroke.
 */
export async function deriveLockedBodyKey(pin: string, lockSecret: string): Promise<CryptoKey> {
  const parsed = parseLockSecret(lockSecret);
  if (!parsed) throw new Error("Invalid lock secret");
  return deriveAesKey(pin, parsed.salt, parsed.iterations, ["encrypt", "decrypt"]);
}

/** Encrypts a plaintext note body with a pre-derived AES-256-GCM `CryptoKey`. */
export async function encryptBodyWithKey(
  plaintext: string,
  key: CryptoKey,
  noteId?: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const aad = aadBytes(noteId);
  const cipherBuffer = await crypto.subtle.encrypt(
    aad
      ? { name: "AES-GCM", iv: iv as unknown as BufferSource, additionalData: aad }
      : { name: "AES-GCM", iv: iv as unknown as BufferSource },
    key,
    encoded as unknown as BufferSource,
  );
  const prefix = aad ? ENCRYPTED_V2_PREFIX : ENCRYPTED_V1_PREFIX;
  return `${prefix}${toBase64(iv)}:${toBase64(new Uint8Array(cipherBuffer))}`;
}

/**
 * Decrypts an `enc:v1:<iv>:<ciphertext>` or `enc:v2:<iv>:<ciphertext>` note body
 * with a pre-derived AES-256-GCM `CryptoKey`. Returns `null` if decryption fails
 * or if the body is not encrypted.
 */
export async function decryptBodyWithKey(
  body: string,
  key: CryptoKey,
  noteId?: string,
): Promise<string | null> {
  if (!isEncryptedBody(body)) return null;

  const isV2 = body.startsWith(ENCRYPTED_V2_PREFIX);
  const payload = body.slice(isV2 ? ENCRYPTED_V2_PREFIX.length : ENCRYPTED_V1_PREFIX.length);
  const parts = payload.split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [ivPart, cipherPart] = parts;

  try {
    const iv = fromBase64(ivPart);
    const ciphertext = fromBase64(cipherPart);
    if (iv.length !== 12 || ciphertext.length < 16) return null;
    if (isV2 && !noteId) return null;
    const aad = isV2 ? aadBytes(noteId) : undefined;
    const plainBuffer = await crypto.subtle.decrypt(
      aad
        ? { name: "AES-GCM", iv: iv as unknown as BufferSource, additionalData: aad }
        : { name: "AES-GCM", iv: iv as unknown as BufferSource },
      key,
      ciphertext as unknown as BufferSource,
    );
    return new TextDecoder().decode(plainBuffer);
  } catch {
    return null;
  }
}

/**
 * Encrypts a plaintext note body with AES-256-GCM using a key derived from the
 * user's PIN and the salt/iteration count inside `lockSecret`.
 */
export async function encryptLockedBody(
  plaintext: string,
  pin: string,
  lockSecret: string,
  noteId?: string,
): Promise<string> {
  const key = await deriveLockedBodyKey(pin, lockSecret);
  return encryptBodyWithKey(plaintext, key, noteId);
}

/**
 * Decrypts an `enc:v1:` or `enc:v2:` note body with the user's PIN and
 * `lockSecret`. Legacy unencrypted bodies are returned as-is after verifying PIN.
 * Returns `null` if the PIN, AAD, or ciphertext is invalid.
 */
export async function decryptLockedBody(
  body: string,
  pin: string,
  lockSecret: string,
  noteId?: string,
): Promise<string | null> {
  if (!isEncryptedBody(body)) {
    const ok = await verifyLockPin(pin, lockSecret);
    return ok ? body : null;
  }

  const parsed = parseLockSecret(lockSecret);
  if (!parsed) return null;

  try {
    const key = await deriveAesKey(pin, parsed.salt, parsed.iterations, ["decrypt"]);
    return decryptBodyWithKey(body, key, noteId);
  } catch {
    return null;
  }
}
