const MAX_NOTE_BODY_BYTES = 1_800_000;
const MAX_JSON_NOTE_BYTES = 2_200_000;
const MAX_JSON_SMALL_BYTES = 64_000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_NOTE = 25;
const MAX_USER_ATTACHMENT_BYTES = 200 * 1024 * 1024;
const MAX_KV_DELETE_BATCH = 30;
const MAX_SHARE_AUTOGROUPS = 200;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ISO_YEAR_MS = Date.UTC(2100, 0, 1);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const HEX_TOKEN_RE = /^[a-f0-9]{16,128}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RFC_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const DUMMY_PBKDF2_HASH =
  "pbkdf2:100000:00112233445566778899aabbccddeeff:0000000000000000000000000000000000000000000000000000000000000000";

const ALLOWED_ORIGIN_PATTERNS = [
  /^https:\/\/tethernotes\.me$/i,
  /^https:\/\/tether-notes\.vercel\.app$/i,
  /^https:\/\/app\.tethernotes\.local$/i,
  /^http:\/\/(?:localhost|127\.0\.0\.1):3000$/i,
  /^tauri:\/\/localhost$/i,
  /^http:\/\/tauri\.localhost$/i,
  /^https:\/\/tauri\.localhost$/i,
  /^capacitor:\/\/localhost$/i,
];

function corsHeadersFor(request) {
  const origin = request.headers.get("Origin") || "";
  const isAllowed = ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin));
  return {
    ...(isAllowed ? { "Access-Control-Allow-Origin": origin } : {}),
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...corsHeadersFor(request),
    },
  });
}

function errorJson(request, message, status = 400) {
  return json(request, { error: message }, status);
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  const clean = hex.trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function sha256Hex(input) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return toHex(new Uint8Array(digest));
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
    key,
    256,
  );
  return `pbkdf2:100000:${toHex(salt)}:${toHex(new Uint8Array(bits))}`;
}

async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || "").split(":");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations < 10_000) return false;
  const salt = fromHex(parts[2]);
  const expected = parts[3];
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256,
  );
  return constantTimeEqual(toHex(new Uint8Array(bits)), expected);
}

async function signAttachmentUrl(env, uid, path, exp, download) {
  const secret = env.ATTACH_SIGNING_KEY;
  if (!secret) {
    throw new Error("Attachment signing key is not configured");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = `${uid}:${path}:${exp}:${download || ""}`;
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return toHex(new Uint8Array(sig));
}

function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For") || "";
  return xff.split(",")[0]?.trim() || "unknown";
}

async function checkD1RateLimit(env, bucket, subject, maxRequests, windowSeconds) {
  const nowSec = Math.floor(Date.now() / 1000);
  const resetAt = nowSec + windowSeconds;
  const key = `rl:${bucket}:${subject}`;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket_key, count, reset_at)
     VALUES (?, 1, ?)
     ON CONFLICT(bucket_key) DO UPDATE SET
       count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
       reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
     RETURNING count, reset_at`,
  )
    .bind(key, resetAt, nowSec, nowSec)
    .first();
  if (Math.random() < 0.05) {
    await env.DB.prepare("DELETE FROM rate_limits WHERE reset_at <= ?")
      .bind(nowSec)
      .run()
      .catch(() => {});
  }
  const count = Number(row?.count ?? 1);
  const retryAfter = Math.max(1, Number(row?.reset_at ?? resetAt) - nowSec);
  return { allowed: count <= maxRequests, retryAfter };
}

function rateLimitJson(request, message, retryAfter) {
  return new Response(JSON.stringify({ error: message }), {
    status: 429,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Retry-After": String(Math.max(1, retryAfter || 60)),
      ...corsHeadersFor(request),
    },
  });
}

async function readBoundedJson(request, maxBytes) {
  const rawLen = request.headers.get("Content-Length");
  const contentLen = rawLen ? Number.parseInt(rawLen, 10) : NaN;
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    return { status: 413, data: null };
  }
  if (!request.body) {
    return { status: 200, data: null };
  }
  let streamedBytes = 0;
  let tooLarge = false;
  const limiter = new TransformStream({
    transform(chunk, controller) {
      streamedBytes += chunk.byteLength;
      if (streamedBytes > maxBytes) {
        tooLarge = true;
        controller.error(new Error("JSON_TOO_LARGE"));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  try {
    const text = await new Response(request.body.pipeThrough(limiter)).text();
    if (!text) return { status: 200, data: null };
    return { status: 200, data: JSON.parse(text) };
  } catch {
    if (tooLarge) return { status: 413, data: null };
    return { status: 400, data: null };
  }
}

async function createSession(env, userId) {
  const rawToken = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(rawToken);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?").bind(userId, nowIso),
    env.DB.prepare(
      "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    ).bind(tokenHash, userId, expiresAt, nowIso),
  ]);
  return rawToken;
}

async function authenticate(request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token || token.length < 32 || token.length > 256) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.token_hash, s.expires_at, u.id, u.email
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
  )
    .bind(tokenHash)
    .first();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    return null;
  }
  return { user: { id: row.id, email: row.email }, tokenHash };
}

function parseTags(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function sanitizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t) => typeof t === "string")
    .slice(0, 20)
    .map((t) => t.slice(0, 50));
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseOpId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
}

function parsePriorOpIds(arr, operationId) {
  const out = [];
  const seen = new Set();
  if (Array.isArray(arr)) {
    for (const item of arr) {
      const id = parseOpId(item);
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
        if (out.length >= 10) break;
      }
    }
  }
  if (operationId && !seen.has(operationId)) {
    out.push(operationId);
  }
  return out;
}

function noteContentMatches(existing, candidate) {
  const existingTags = JSON.stringify(parseTags(existing.tags));
  const candidateTags = JSON.stringify(candidate.tags);
  return (
    String(existing.title ?? "") === String(candidate.title ?? "") &&
    String(existing.body ?? "") === String(candidate.body ?? "") &&
    existingTags === candidateTags &&
    Boolean(existing.is_pinned) === Boolean(candidate.is_pinned) &&
    Boolean(existing.is_archived) === Boolean(candidate.is_archived) &&
    (existing.lock_hash ?? null) === (candidate.lock_hash ?? null) &&
    (existing.reminder_at ?? null) === (candidate.reminder_at ?? null) &&
    String(existing.folder ?? "") === String(candidate.folder ?? "") &&
    (existing.workspace_id ?? null) === (candidate.workspace_id ?? null) &&
    (existing.deleted_at ?? null) === (candidate.deleted_at ?? null)
  );
}

function isValidIsoTimestamp(value) {
  return typeof value === "string" && ISO_DATE_RE.test(value) && Number.isFinite(Date.parse(value));
}

function canonicalIso(value, { clampFutureMs = null } = {}) {
  if (!isValidIsoTimestamp(value)) return null;
  let ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_ISO_YEAR_MS) return null;
  if (clampFutureMs !== null) {
    ms = Math.min(ms, Date.now() + clampFutureMs);
  }
  return new Date(ms).toISOString();
}

function serializeNoteRow(row) {
  return {
    id: row.id,
    user_id: row.user_id,
    title: row.title ?? "",
    body: row.body ?? "",
    tags: parseTags(row.tags),
    is_pinned: Boolean(row.is_pinned),
    is_archived: Boolean(row.is_archived),
    lock_hash: row.lock_hash ?? null,
    reminder_at: row.reminder_at ?? null,
    folder: row.folder ?? "",
    workspace_id: row.workspace_id ?? null,
    deleted_at: row.deleted_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function isWorkspaceMember(env, workspaceId, userId) {
  if (!workspaceId) return false;
  const row = await env.DB.prepare(
    "SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?",
  )
    .bind(workspaceId, userId)
    .first();
  return Boolean(row);
}

async function getWorkspaceRole(env, workspaceId, userId) {
  const row = await env.DB.prepare(
    "SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?",
  )
    .bind(workspaceId, userId)
    .first();
  return row ? row.role : null;
}

function isSiteOwner(env, userId) {
  return String(env.SITE_OWNER_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(userId);
}

async function canReadNote(env, noteId, userId) {
  const note = await env.DB.prepare(
    "SELECT id, user_id, workspace_id, lock_hash, deleted_at FROM notes WHERE id = ?",
  )
    .bind(noteId)
    .first();
  if (!note) return { allowed: false, note: null, canEdit: false };
  if (note.user_id === userId) return { allowed: true, note, canEdit: true };
  if (note.lock_hash !== null) {
    return { allowed: false, note, canEdit: false };
  }
  if (note.workspace_id && (await isWorkspaceMember(env, note.workspace_id, userId))) {
    return { allowed: true, note, canEdit: true };
  }
  if (note.deleted_at !== null) {
    return { allowed: false, note, canEdit: false };
  }
  const grant = await env.DB.prepare(
    "SELECT 1 AS ok FROM note_grants WHERE note_id = ? AND grantee_id = ?",
  )
    .bind(noteId, userId)
    .first();
  return { allowed: Boolean(grant), note, canEdit: false };
}

function sanitizeFileName(name) {
  const cleaned = String(name || "file")
    .replace(/[^\w.()\- ]+/gu, "_")
    .replace(/\.{2,}/gu, "_")
    .replace(/^\.+/u, "")
    .slice(0, 120);
  return cleaned || "file";
}

const ACTIVE_MIME_RE = /(?:html|svg|xml|javascript|ecmascript)/i;
const ACTIVE_EXT_RE = /\.(?:html?|svgz?|xhtml|xht|shtml|mhtml?|xml|m?js)$/i;

function safeAttachmentMime(rawMime, fileName) {
  const base = String(rawMime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base || !RFC_MIME_RE.test(base) || ACTIVE_MIME_RE.test(base)) {
    return "application/octet-stream";
  }
  if (fileName && ACTIVE_EXT_RE.test(fileName.trim())) return "application/octet-stream";
  return base;
}

function enqueueKvDeleteStmts(env, paths, nowIso) {
  const unique = Array.from(new Set(paths.filter(Boolean)));
  return unique.map((p) =>
    env.DB.prepare("INSERT OR IGNORE INTO kv_delete_queue (path, created_at) VALUES (?, ?)").bind(
      p,
      nowIso,
    ),
  );
}

async function drainKvDeleteQueue(env, maxDeletes = MAX_KV_DELETE_BATCH) {
  const queued = await env.DB.prepare("SELECT path FROM kv_delete_queue LIMIT ?")
    .bind(maxDeletes)
    .all()
    .catch(() => ({ results: [] }));
  const paths = (queued.results || []).map((r) => r.path).filter(Boolean);
  if (paths.length === 0) return;
  const settled = await Promise.allSettled(paths.map((p) => env.ATTACHMENTS_KV.delete(`att:${p}`)));
  const succeeded = [];
  for (let i = 0; i < paths.length; i += 1) {
    if (settled[i]?.status === "fulfilled") succeeded.push(paths[i]);
  }
  if (succeeded.length > 0) {
    const placeholders = succeeded.map(() => "?").join(", ");
    await env.DB.prepare(`DELETE FROM kv_delete_queue WHERE path IN (${placeholders})`)
      .bind(...succeeded)
      .run()
      .catch(() => {});
  }
}

function buildSingleDetachStmt(env, whereSql, bindArgs, nowIso) {
  return env.DB.prepare(
    `UPDATE notes
     SET workspace_id = NULL,
         updated_at = CASE
           WHEN updated_at >= ?
             THEN COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'), ?)
           ELSE ?
         END
     WHERE ${whereSql}`,
  ).bind(nowIso, nowIso, nowIso, ...bindArgs);
}

async function deleteUserAccountData(env, targetUserId, targetEmail) {
  const now = new Date().toISOString();
  const detachStmt = buildSingleDetachStmt(
    env,
    "workspace_id IN (SELECT id FROM workspaces WHERE owner_id = ?)",
    [targetUserId],
    now,
  );
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO kv_delete_queue (path, created_at)
       SELECT a.path, ? FROM note_attachments a
       JOIN notes n ON n.id = a.note_id
       WHERE n.user_id = ?`,
    ).bind(now, targetUserId),
    env.DB.prepare(
      `UPDATE note_attachments
       SET user_id = (SELECT user_id FROM notes WHERE notes.id = note_attachments.note_id)
       WHERE user_id = ? AND EXISTS (SELECT 1 FROM notes n WHERE n.id = note_attachments.note_id AND n.user_id != ?)`,
    ).bind(targetUserId, targetUserId),
    env.DB.prepare("DELETE FROM workspace_invites WHERE email = ?").bind(
      String(targetEmail || "").toLowerCase(),
    ),
    detachStmt,
    env.DB.prepare("DELETE FROM workspaces WHERE owner_id = ?").bind(targetUserId),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(targetUserId),
  ]);
  await drainKvDeleteQueue(env, MAX_KV_DELETE_BATCH);
}

function createByteRangeStream(start, end) {
  let offset = 0;
  return new TransformStream({
    transform(chunk, controller) {
      const len = chunk.byteLength;
      const chunkStart = offset;
      const chunkEnd = offset + len - 1;
      offset += len;

      if (chunkEnd < start) return;
      if (chunkStart > end) {
        controller.terminate();
        return;
      }

      const sliceStart = Math.max(0, start - chunkStart);
      const sliceEnd = Math.min(len, end - chunkStart + 1);
      if (sliceEnd > sliceStart) {
        controller.enqueue(
          sliceStart === 0 && sliceEnd === len ? chunk : chunk.subarray(sliceStart, sliceEnd),
        );
      }
      if (chunkEnd >= end) {
        controller.terminate();
      }
    },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeadersFor(request) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/u, "") || "/";

    try {
      if (request.method === "GET" && path === "/api/health") {
        return json(request, { ok: true, backend: "cloudflare-d1" });
      }

      // Public shared note (always return { note: null } for invalid tokens so it never leaks 401)
      const sharedMatch = path.match(/^\/api\/shared\/([^/]+)$/i);
      if (request.method === "GET" && sharedMatch) {
        const ip = getClientIp(request);
        const rl = await checkD1RateLimit(env, "shared-read", ip, 60, 300);
        if (!rl.allowed) {
          return rateLimitJson(request, "Too many requests. Please wait.", rl.retryAfter);
        }
        const token = sharedMatch[1];
        if (!HEX_TOKEN_RE.test(token)) {
          return json(request, { note: null });
        }
        const row = await env.DB.prepare(
          `SELECT n.id, n.title, n.body, n.lock_hash, n.updated_at
           FROM note_shares s
           JOIN notes n ON n.id = s.note_id
           WHERE s.token = ? AND s.revoked_at IS NULL AND n.deleted_at IS NULL`,
        )
          .bind(token)
          .first();
        if (!row) return json(request, { note: null });
        const isLocked = Boolean(row.lock_hash);
        return json(request, {
          note: {
            id: row.id,
            title: isLocked ? "" : row.title,
            body: isLocked ? null : row.body,
            updated_at: row.updated_at,
            is_locked: isLocked,
          },
        });
      }

      // Signed attachment download/preview (re-verifies ACL & streams from KV with Range support)
      if (request.method === "GET" && path === "/api/attachments/file") {
        const ip = getClientIp(request);
        const rl = await checkD1RateLimit(env, "att-read", ip, 120, 300);
        if (!rl.allowed) {
          return rateLimitJson(request, "Too many attachment requests. Please wait.", rl.retryAfter);
        }
        const uid = url.searchParams.get("uid") || "";
        const attPath = url.searchParams.get("path") || "";
        const exp = Number.parseInt(url.searchParams.get("exp") || "0", 10);
        const sig = url.searchParams.get("sig") || "";
        const download = url.searchParams.get("download") || "";
        if (!UUID_RE.test(uid) || !attPath || !Number.isFinite(exp) || !sig || exp < Math.floor(Date.now() / 1000)) {
          return errorJson(request, "Signed URL expired or invalid", 403);
        }
        const expectedSig = await signAttachmentUrl(env, uid, attPath, exp, download);
        if (!constantTimeEqual(sig, expectedSig)) {
          return errorJson(request, "Invalid signature", 403);
        }
        const attRow = await env.DB.prepare("SELECT note_id, size_bytes FROM note_attachments WHERE path = ?")
          .bind(attPath)
          .first();
        if (!attRow) return errorJson(request, "Attachment not found", 404);
        const perm = await canReadNote(env, attRow.note_id, uid);
        if (!perm.allowed) return errorJson(request, "Forbidden", 403);

        const total = Number(attRow.size_bytes);
        const rangeHeader = request.headers.get("Range");
        const isSingleRange = Boolean(rangeHeader && !download && !rangeHeader.includes(","));

        if (isSingleRange) {
          if (!Number.isFinite(total) || total <= 0) {
            return new Response(null, {
              status: 416,
              headers: {
                ...corsHeadersFor(request),
                "Content-Range": `bytes */${Number.isFinite(total) && total >= 0 ? total : 0}`,
              },
            });
          }
          const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
          if (!m || (!m[1] && !m[2])) {
            return new Response(null, {
              status: 416,
              headers: {
                ...corsHeadersFor(request),
                "Content-Range": `bytes */${total}`,
              },
            });
          }
          const start = m[1] ? Number.parseInt(m[1], 10) : Math.max(0, total - Number.parseInt(m[2], 10));
          let end = m[1] && m[2] ? Number.parseInt(m[2], 10) : total - 1;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
            return new Response(null, {
              status: 416,
              headers: {
                ...corsHeadersFor(request),
                "Content-Range": `bytes */${total}`,
              },
            });
          }
          end = Math.min(end, total - 1);

          const { value, metadata } = await env.ATTACHMENTS_KV.getWithMetadata(`att:${attPath}`, {
            type: "stream",
          });
          if (!value) return errorJson(request, "Attachment not found", 404);
          const safeName = sanitizeFileName(metadata?.name || "file");
          const safeMime = safeAttachmentMime(metadata?.mime, safeName);
          const slicedStream = value.pipeThrough(createByteRangeStream(start, end));
          return new Response(slicedStream, {
            status: 206,
            headers: {
              ...corsHeadersFor(request),
              "Content-Type": safeMime,
              "Content-Length": String(end - start + 1),
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Accept-Ranges": "bytes",
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy": "sandbox",
              "Cache-Control": "private, no-store",
            },
          });
        }

        const { value, metadata } = await env.ATTACHMENTS_KV.getWithMetadata(`att:${attPath}`, {
          type: "stream",
        });
        if (!value) return errorJson(request, "Attachment not found", 404);
        const safeName = sanitizeFileName(metadata?.name || "file");
        const safeMime = safeAttachmentMime(metadata?.mime, safeName);
        const headers = new Headers({
          ...corsHeadersFor(request),
          "Content-Type": safeMime,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox",
          "Cache-Control": "private, no-store",
        });
        if (!download) {
          headers.set("Accept-Ranges", "bytes");
        }
        if (Number.isFinite(total) && total >= 0) {
          headers.set("Content-Length", String(total));
        }
        if (download) {
          const fname = download === "1" ? safeName : sanitizeFileName(download);
          headers.set("Content-Disposition", `attachment; filename="${fname}"`);
        }
        return new Response(value, { status: 200, headers });
      }

      // Auth routes (D1 atomic rate limiting)
      if (request.method === "POST" && path === "/api/auth/signup") {
        const ip = getClientIp(request);
        const rl = await checkD1RateLimit(env, "signup", ip, 5, 3600);
        if (!rl.allowed) {
          return rateLimitJson(request, "Too many signup attempts. Please try again later.", rl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || (parsed.data !== null && !isPlainObject(parsed.data))) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const body = parsed.data;
        const email = String(body?.email || "").trim().toLowerCase();
        const password = String(body?.password || "");
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
          return errorJson(request, "Valid email is required.", 400);
        }
        if (password.length < 8) {
          return errorJson(request, "Use at least 8 characters for your password.", 400);
        }
        if (password.length > 128) {
          return errorJson(request, "Password cannot exceed 128 characters.", 400);
        }

        const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?")
          .bind(email)
          .first();
        if (existing) return errorJson(request, "An account with this email already exists.", 409);

        const id = crypto.randomUUID();
        const passwordHash = await hashPassword(password);
        const now = new Date().toISOString();
        try {
          await env.DB.prepare(
            "INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
          )
            .bind(id, email, passwordHash, now)
            .run();
        } catch (err) {
          const msg = String(err?.message || err || "");
          if (/unique|constraint/i.test(msg)) {
            return errorJson(request, "An account with this email already exists.", 409);
          }
          throw err;
        }

        const accessToken = await createSession(env, id);
        return json(
          request,
          { session: { access_token: accessToken, user: { id, email, is_site_owner: isSiteOwner(env, id) } } },
          201,
        );
      }

      if (request.method === "POST" && path === "/api/auth/signin") {
        const ip = getClientIp(request);
        const ipRl = await checkD1RateLimit(env, "signin-ip", ip, 15, 900);
        if (!ipRl.allowed) {
          return rateLimitJson(request, "Too many login attempts. Please try again later.", ipRl.retryAfter);
        }

        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || (parsed.data !== null && !isPlainObject(parsed.data))) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const body = parsed.data;
        const email = String(body?.email || "").trim().toLowerCase();
        const password = String(body?.password || "");

        if (email && email.length <= 254 && email.includes("@")) {
          const emailHash = await sha256Hex(email);
          const pairRl = await checkD1RateLimit(env, "signin-ip-email", `${ip}:${emailHash}`, 10, 900);
          if (!pairRl.allowed) {
            return rateLimitJson(request, "Too many login attempts. Please try again later.", pairRl.retryAfter);
          }
          const globalRl = await checkD1RateLimit(env, "signin-email", emailHash, 40, 900);
          if (!globalRl.allowed) {
            return rateLimitJson(request, "Too many login attempts. Please try again later.", globalRl.retryAfter);
          }
        }

        if (!email || email.length > 254 || !password || password.length > 128) {
          return errorJson(request, "Invalid login credentials", 401);
        }

        const user = await env.DB.prepare("SELECT id, email, password_hash FROM users WHERE email = ?")
          .bind(email)
          .first();
        const hashToVerify =
          user && user.password_hash.startsWith("pbkdf2:") ? user.password_hash : DUMMY_PBKDF2_HASH;
        const verified = await verifyPassword(password, hashToVerify);
        const authenticated = Boolean(user && user.password_hash.startsWith("pbkdf2:") && verified);

        if (!authenticated || !user) {
          return errorJson(request, "Invalid login credentials", 401);
        }

        const accessToken = await createSession(env, user.id);
        return json(request, {
          session: {
            access_token: accessToken,
            user: { id: user.id, email: user.email, is_site_owner: isSiteOwner(env, user.id) },
          },
        });
      }

      if (request.method === "POST" && path === "/api/auth/forgot-password") {
        const ip = getClientIp(request);
        const ipRl = await checkD1RateLimit(env, "forgot-ip", ip, 10, 900);
        if (!ipRl.allowed) {
          return rateLimitJson(request, "Too many reset requests. Please try again later.", ipRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const resendKey = String(env.RESEND_API_KEY || "").trim();
        if (!resendKey) {
          return errorJson(
            request,
            "Email password reset is not configured yet. Ask the site owner to reset your password.",
            503,
          );
        }
        const email = String(parsed.data?.email || "").trim().toLowerCase();
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
          return errorJson(request, "Valid email is required.", 400);
        }
        const emailHash = await sha256Hex(email);
        const emailRl = await checkD1RateLimit(env, "forgot-email", emailHash, 3, 900);
        if (!emailRl.allowed) {
          return rateLimitJson(request, "Too many reset requests. Please try again later.", emailRl.retryAfter);
        }

        const user = await env.DB.prepare("SELECT id, email FROM users WHERE email = ?")
          .bind(email)
          .first();
        if (user) {
          const rawToken = toHex(crypto.getRandomValues(new Uint8Array(24)));
          const tokenHash = await sha256Hex(rawToken);
          const now = new Date();
          const nowIso = now.toISOString();
          const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
          await env.DB.batch([
            env.DB.prepare(
              "DELETE FROM password_resets WHERE expires_at <= ? OR (user_id = ? AND used_at IS NULL)",
            ).bind(nowIso, user.id),
            env.DB.prepare(
              "INSERT INTO password_resets (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
            ).bind(tokenHash, user.id, expiresAt, nowIso),
          ]);

          const appOrigin = String(env.APP_ORIGIN || "https://tethernotes.me").trim().replace(/\/+$/u, "");
          const fromAddr = String(env.RESET_EMAIL_FROM || "Tether Notes <noreply@tethernotes.me>").trim();
          const resetUrl = `${appOrigin}/?reset=${rawToken}`;
          let emailRes;
          try {
            emailRes = await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${resendKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                from: fromAddr,
                to: [user.email],
                subject: "Reset your Tether Notes password",
                text: [
                  "A password reset was requested for your Tether Notes account.",
                  "",
                  `Open this link to set a new password (expires in 15 minutes):`,
                  resetUrl,
                  "",
                  `Or paste this reset code in the app (Desktop / Mobile):`,
                  rawToken,
                  "",
                  "If you did not request this, you can ignore this email.",
                ].join("\n"),
              }),
            });
          } catch {
            await env.DB.prepare("DELETE FROM password_resets WHERE token_hash = ?")
              .bind(tokenHash)
              .run()
              .catch(() => {});
            return errorJson(request, "Failed to send password reset email. Please try again later.", 502);
          }
          if (!emailRes.ok) {
            await env.DB.prepare("DELETE FROM password_resets WHERE token_hash = ?")
              .bind(tokenHash)
              .run()
              .catch(() => {});
            return errorJson(request, "Failed to send password reset email. Please try again later.", 502);
          }
        }
        return json(request, {
          ok: true,
          message: "If an account exists for that email, a password reset link has been sent.",
        });
      }

      if (request.method === "POST" && path === "/api/auth/reset-password") {
        const ip = getClientIp(request);
        const ipRl = await checkD1RateLimit(env, "reset-ip", ip, 15, 900);
        if (!ipRl.allowed) {
          return rateLimitJson(request, "Too many reset attempts. Please try again later.", ipRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const token = String(parsed.data?.token || "").trim();
        const newPassword =
          typeof parsed.data?.newPassword === "string" ? parsed.data.newPassword : "";
        if (!HEX_TOKEN_RE.test(token) || token.length < 32 || token.length > 128) {
          return errorJson(request, "This reset link or code is invalid.", 400);
        }
        if (newPassword.length < 8) {
          return errorJson(request, "Use at least 8 characters for your new password.", 400);
        }
        if (newPassword.length > 128) {
          return errorJson(request, "Password cannot exceed 128 characters.", 400);
        }

        const tokenHash = await sha256Hex(token);
        const nowIso = new Date().toISOString();
        const resetRow = await env.DB.prepare(
          "SELECT user_id, expires_at, used_at FROM password_resets WHERE token_hash = ?",
        )
          .bind(tokenHash)
          .first();
        if (!resetRow || resetRow.used_at !== null || Date.parse(resetRow.expires_at) <= Date.now()) {
          return errorJson(request, "This reset link or code is invalid or has expired.", 400);
        }

        const claim = await env.DB.prepare(
          "UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
        )
          .bind(nowIso, tokenHash, nowIso)
          .run();
        if (Number(claim?.meta?.changes ?? 0) !== 1) {
          return errorJson(request, "This reset link or code is invalid or has expired.", 400);
        }

        const newHash = await hashPassword(newPassword);
        await env.DB.batch([
          env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(
            newHash,
            resetRow.user_id,
          ),
          env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(resetRow.user_id),
          env.DB.prepare("DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL").bind(
            resetRow.user_id,
          ),
        ]);
        return json(request, { ok: true });
      }

      const auth = await authenticate(request, env);

      if (request.method === "POST" && path === "/api/auth/signout") {
        if (auth) {
          const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
          if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
          if (parsed.status === 400 || (parsed.data !== null && !isPlainObject(parsed.data))) {
            return errorJson(request, "Invalid JSON payload", 400);
          }
          const body = parsed.data;
          const scope = body?.scope;
          if (scope === "global") {
            await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?")
              .bind(auth.user.id)
              .run();
          } else if (scope === "others") {
            await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
              .bind(auth.user.id, auth.tokenHash)
              .run();
          } else {
            await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
              .bind(auth.tokenHash)
              .run();
          }
        }
        return json(request, { ok: true });
      }

      if (!auth) return errorJson(request, "Authentication required", 401);

      if (request.method === "GET" && path === "/api/auth/me") {
        return json(request, {
          user: { ...auth.user, is_site_owner: isSiteOwner(env, auth.user.id) },
        });
      }

      if (request.method === "POST" && path === "/api/auth/change-password") {
        const cpRl = await checkD1RateLimit(env, "change-password", auth.user.id, 10, 3600);
        if (!cpRl.allowed) {
          return rateLimitJson(request, "Too many password change attempts. Please try again later.", cpRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const currentPassword =
          typeof parsed.data.currentPassword === "string" ? parsed.data.currentPassword : "";
        const newPassword =
          typeof parsed.data.newPassword === "string" ? parsed.data.newPassword : "";
        if (!currentPassword || currentPassword.length > 128) {
          return errorJson(request, "Current password is required.", 400);
        }
        if (newPassword.length < 8) {
          return errorJson(request, "Use at least 8 characters for your new password.", 400);
        }
        if (newPassword.length > 128) {
          return errorJson(request, "Password cannot exceed 128 characters.", 400);
        }
        if (newPassword === currentPassword) {
          return errorJson(request, "New password must be different from your current password.", 400);
        }

        const userRow = await env.DB.prepare("SELECT id, email, password_hash FROM users WHERE id = ?")
          .bind(auth.user.id)
          .first();
        if (
          !userRow ||
          !userRow.password_hash.startsWith("pbkdf2:") ||
          !(await verifyPassword(currentPassword, userRow.password_hash))
        ) {
          return errorJson(request, "Current password is incorrect.", 403);
        }

        const newHash = await hashPassword(newPassword);
        const rawToken = toHex(crypto.getRandomValues(new Uint8Array(32)));
        const tokenHash = await sha256Hex(rawToken);
        const now = new Date();
        const nowIso = now.toISOString();
        const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
        await env.DB.batch([
          env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(newHash, userRow.id),
          env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userRow.id),
          env.DB.prepare(
            "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
          ).bind(tokenHash, userRow.id, expiresAt, nowIso),
        ]);
        return json(request, {
          ok: true,
          session: {
            access_token: rawToken,
            user: { id: userRow.id, email: userRow.email, is_site_owner: isSiteOwner(env, userRow.id) },
          },
        });
      }

      if (request.method === "POST" && path === "/api/admin/reset-password") {
        if (!isSiteOwner(env, auth.user.id)) {
          return errorJson(request, "Forbidden", 403);
        }
        const adminRl = await checkD1RateLimit(env, "admin-reset-pw", auth.user.id, 60, 3600);
        if (!adminRl.allowed) {
          return rateLimitJson(request, "Too many reset requests. Please wait.", adminRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const email = String(parsed.data?.email || "").trim().toLowerCase();
        const newPassword =
          typeof parsed.data?.newPassword === "string" ? parsed.data.newPassword : "";
        const currentPassword =
          typeof parsed.data?.currentPassword === "string" ? parsed.data.currentPassword : "";
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
          return errorJson(request, "Valid email is required.", 400);
        }
        if (newPassword.length < 8) {
          return errorJson(request, "Use at least 8 characters for the new password.", 400);
        }
        if (newPassword.length > 128) {
          return errorJson(request, "Password cannot exceed 128 characters.", 400);
        }
        if (!currentPassword || currentPassword.length > 128) {
          return errorJson(request, "Current password is incorrect.", 403);
        }
        const actorRow = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
          .bind(auth.user.id)
          .first();
        if (!actorRow || !(await verifyPassword(currentPassword, actorRow.password_hash))) {
          return errorJson(request, "Current password is incorrect.", 403);
        }
        const target = await env.DB.prepare("SELECT id, email FROM users WHERE email = ?")
          .bind(email)
          .first();
        if (!target) {
          return errorJson(request, "No account is registered with that email.", 404);
        }
        if (isSiteOwner(env, target.id)) {
          return errorJson(request, "Site owner accounts cannot be reset here.", 403);
        }
        const newHash = await hashPassword(newPassword);
        await env.DB.batch([
          env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(newHash, target.id),
          env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(target.id),
          env.DB.prepare("DELETE FROM password_resets WHERE user_id = ?").bind(target.id),
        ]);
        return json(request, { ok: true, email: target.email });
      }

      if (request.method === "GET" && path === "/api/admin/users") {
        if (!isSiteOwner(env, auth.user.id)) {
          return errorJson(request, "Forbidden", 403);
        }
        const listRl = await checkD1RateLimit(env, "admin-users-list", auth.user.id, 120, 3600);
        if (!listRl.allowed) {
          return rateLimitJson(request, "Too many requests. Please wait.", listRl.retryAfter);
        }
        const nowIso = new Date().toISOString();
        const limitParam = Number.parseInt(url.searchParams.get("limit") || "200", 10);
        const offsetParam = Number.parseInt(url.searchParams.get("offset") || "0", 10);
        const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(500, limitParam)) : 200;
        const offset = Number.isFinite(offsetParam) ? Math.max(0, offsetParam) : 0;
        const res = await env.DB.prepare(
          `SELECT
             u.id,
             u.email,
             u.created_at,
             (SELECT COUNT(*) FROM notes n WHERE n.user_id = u.id AND n.deleted_at IS NULL) AS note_count,
             (SELECT COUNT(*) FROM workspace_members wm WHERE wm.user_id = u.id) AS workspace_count,
             (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS active_sessions
           FROM users u
           ORDER BY u.created_at DESC
           LIMIT ? OFFSET ?`,
        )
          .bind(nowIso, limit, offset)
          .all();
        const users = (res.results || []).map((row) => ({
          id: row.id,
          email: row.email,
          created_at: row.created_at,
          note_count: Number(row.note_count || 0),
          workspace_count: Number(row.workspace_count || 0),
          active_sessions: Number(row.active_sessions || 0),
          is_site_owner: isSiteOwner(env, row.id),
        }));
        return json(request, { users });
      }

      if (request.method === "POST" && path === "/api/admin/users") {
        if (!isSiteOwner(env, auth.user.id)) {
          return errorJson(request, "Forbidden", 403);
        }
        const createRl = await checkD1RateLimit(env, "admin-users-create", auth.user.id, 60, 3600);
        if (!createRl.allowed) {
          return rateLimitJson(request, "Too many create requests. Please wait.", createRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const email = String(parsed.data?.email || "").trim().toLowerCase();
        const password = typeof parsed.data?.password === "string" ? parsed.data.password : "";
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
          return errorJson(request, "Valid email is required.", 400);
        }
        if (password.length < 8) {
          return errorJson(request, "Use at least 8 characters for the password.", 400);
        }
        if (password.length > 128) {
          return errorJson(request, "Password cannot exceed 128 characters.", 400);
        }
        const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?")
          .bind(email)
          .first();
        if (existing) {
          return errorJson(request, "An account with this email already exists.", 409);
        }
        const id = crypto.randomUUID();
        const passwordHash = await hashPassword(password);
        const nowIso = new Date().toISOString();
        try {
          await env.DB.prepare(
            "INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
          )
            .bind(id, email, passwordHash, nowIso)
            .run();
        } catch (err) {
          const msg = String(err?.message || err || "");
          if (/unique|constraint/i.test(msg)) {
            return errorJson(request, "An account with this email already exists.", 409);
          }
          throw err;
        }
        return json(
          request,
          {
            ok: true,
            user: {
              id,
              email,
              created_at: nowIso,
              note_count: 0,
              workspace_count: 0,
              active_sessions: 0,
              is_site_owner: isSiteOwner(env, id),
            },
          },
          201,
        );
      }

      const adminRevokeMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/revoke-sessions$/);
      if (request.method === "POST" && adminRevokeMatch) {
        if (!isSiteOwner(env, auth.user.id)) {
          return errorJson(request, "Forbidden", 403);
        }
        const targetId = adminRevokeMatch[1];
        if (!UUID_RE.test(targetId)) {
          return errorJson(request, "Invalid user ID", 400);
        }
        const revokeRl = await checkD1RateLimit(env, "admin-users-revoke", auth.user.id, 60, 3600);
        if (!revokeRl.allowed) {
          return rateLimitJson(request, "Too many revoke requests. Please wait.", revokeRl.retryAfter);
        }
        const target = await env.DB.prepare("SELECT id FROM users WHERE id = ?")
          .bind(targetId)
          .first();
        if (!target) {
          return errorJson(request, "Account not found.", 404);
        }
        const delRes =
          target.id === auth.user.id
            ? await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
                .bind(target.id, auth.tokenHash)
                .run()
            : await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?")
                .bind(target.id)
                .run();
        return json(request, { ok: true, revoked: Number(delRes?.meta?.changes ?? 0) });
      }

      const adminDeleteMatch = path.match(/^\/api\/admin\/users\/([^/]+)$/);
      if (request.method === "DELETE" && adminDeleteMatch) {
        if (!isSiteOwner(env, auth.user.id)) {
          return errorJson(request, "Forbidden", 403);
        }
        const targetId = adminDeleteMatch[1];
        if (!UUID_RE.test(targetId)) {
          return errorJson(request, "Invalid user ID", 400);
        }
        const delRl = await checkD1RateLimit(env, "admin-users-delete", auth.user.id, 30, 3600);
        if (!delRl.allowed) {
          return rateLimitJson(request, "Too many delete requests. Please wait.", delRl.retryAfter);
        }
        const parsedDel = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsedDel.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsedDel.status === 400 || !isPlainObject(parsedDel.data)) {
          return errorJson(request, "Current password is required.", 403);
        }
        const currentPassword =
          typeof parsedDel.data?.currentPassword === "string" ? parsedDel.data.currentPassword : "";
        if (!currentPassword || currentPassword.length > 128) {
          return errorJson(request, "Current password is incorrect.", 403);
        }
        const actorRow = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
          .bind(auth.user.id)
          .first();
        if (!actorRow || !(await verifyPassword(currentPassword, actorRow.password_hash))) {
          return errorJson(request, "Current password is incorrect.", 403);
        }
        const target = await env.DB.prepare("SELECT id, email FROM users WHERE id = ?")
          .bind(targetId)
          .first();
        if (!target) {
          return errorJson(request, "Account not found.", 404);
        }
        if (target.id === auth.user.id) {
          return errorJson(request, "You cannot delete your own account from Manage users.", 400);
        }
        if (isSiteOwner(env, target.id)) {
          return errorJson(request, "Site owner accounts cannot be deleted here.", 403);
        }
        await deleteUserAccountData(env, target.id, target.email);
        return json(request, { ok: true, id: target.id, email: target.email });
      }

      if (request.method === "DELETE" && path === "/api/auth/account") {
        const acctRl = await checkD1RateLimit(env, "account-delete", auth.user.id, 5, 3600);
        if (!acctRl.allowed) {
          return rateLimitJson(request, "Too many account deletion attempts.", acctRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const password = typeof parsed.data.password === "string" ? parsed.data.password : "";
        const userRow = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
          .bind(auth.user.id)
          .first();
        if (
          !userRow ||
          !userRow.password_hash.startsWith("pbkdf2:") ||
          !password ||
          password.length > 128 ||
          !(await verifyPassword(password, userRow.password_hash))
        ) {
          return errorJson(request, "Invalid password.", 403);
        }

        await deleteUserAccountData(env, auth.user.id, auth.user.email);
        return json(request, { ok: true });
      }

      // Notes digest (lightweight poll check — indexed UNION avoids full-table SCAN)
      if (request.method === "GET" && path === "/api/notes/digest") {
        const ownDigest = await env.DB.prepare(
          `SELECT id, updated_at FROM notes WHERE user_id = ?1
           UNION
           SELECT n.id, n.updated_at FROM workspace_members wm
           JOIN notes n ON n.workspace_id = wm.workspace_id
           WHERE wm.user_id = ?1`,
        )
          .bind(auth.user.id)
          .all();
        const grantedDigest = await env.DB.prepare(
          `SELECT n.id, n.updated_at
           FROM note_grants g
           JOIN notes n ON n.id = g.note_id
           WHERE g.grantee_id = ? AND n.deleted_at IS NULL`,
        )
          .bind(auth.user.id)
          .all();
        const wsRows = await env.DB.prepare(
          `SELECT w.id, w.name, wm.role
           FROM workspace_members wm
           JOIN workspaces w ON w.id = wm.workspace_id
           WHERE wm.user_id = ?
           ORDER BY w.id ASC`,
        )
          .bind(auth.user.id)
          .all();
        const invRows = await env.DB.prepare(
          "SELECT workspace_id FROM workspace_invites WHERE email = ? ORDER BY workspace_id ASC",
        )
          .bind(auth.user.email.toLowerCase())
          .all();
        const grantGroupRows = await env.DB.prepare(
          "SELECT note_id, group_name FROM note_grants WHERE grantee_id = ? ORDER BY note_id ASC",
        )
          .bind(auth.user.id)
          .all();
        const autoGroupRows = await env.DB.prepare(
          "SELECT owner_email, group_name FROM share_autogroups WHERE recipient_id = ? ORDER BY owner_email ASC",
        )
          .bind(auth.user.id)
          .all();

        const byId = new Map();
        for (const r of ownDigest.results || []) byId.set(r.id, r.updated_at);
        for (const r of grantedDigest.results || []) {
          if (!byId.has(r.id)) byId.set(r.id, r.updated_at);
        }
        const notes = Array.from(byId.entries()).map(([id, updated_at]) => ({
          id,
          updated_at,
        }));
        const wsList = wsRows.results || [];
        const invList = invRows.results || [];
        const wsHash = await sha256Hex(
          JSON.stringify({
            ws: wsList.map((w) => [w.id, w.name, w.role]),
            inv: invList.map((i) => i.workspace_id),
            grants: (grantGroupRows.results || []).map((g) => [g.note_id, g.group_name]),
            auto: (autoGroupRows.results || []).map((a) => [a.owner_email, a.group_name]),
          }),
        );
        return json(request, {
          notes,
          wsCount: wsList.length,
          inviteCount: invList.length,
          wsHash,
        });
      }

      const leaveSharedMatch = path.match(/^\/api\/notes\/([^/]+)\/leave-shared$/i);
      if (request.method === "DELETE" && leaveSharedMatch) {
        const noteId = leaveSharedMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        await env.DB.prepare("DELETE FROM note_grants WHERE note_id = ? AND grantee_id = ?")
          .bind(noteId, auth.user.id)
          .run();
        return json(request, { ok: true });
      }

      // Notes sync (indexed UNION or delta ?ids=...)
      if (request.method === "GET" && path === "/api/notes") {
        let ownRes;
        let grantedRes;

        if (url.searchParams.has("ids")) {
          const rawIds = (url.searchParams.get("ids") || "")
            .split(",")
            .map((s) => s.trim())
            .filter((s) => UUID_RE.test(s));
          const uniqueIds = Array.from(new Set(rawIds));
          if (uniqueIds.length > 90) {
            return errorJson(request, "Too many note IDs requested (max 90)", 400);
          }
          if (uniqueIds.length === 0) {
            return json(request, {
              ownRows: [],
              grantedRows: [],
              shareMeta: { owners: [], groups: [] },
            });
          }
          const placeholders = uniqueIds.map(() => "?").join(", ");
          ownRes = await env.DB.prepare(
            `SELECT n.* FROM notes n
             WHERE n.id IN (${placeholders})
               AND (
                 n.user_id = ?
                 OR (n.workspace_id IS NOT NULL AND EXISTS (
                       SELECT 1 FROM workspace_members wm
                       WHERE wm.workspace_id = n.workspace_id AND wm.user_id = ?
                     ))
               )
             ORDER BY n.updated_at ASC, n.id ASC`,
          )
            .bind(...uniqueIds, auth.user.id, auth.user.id)
            .all();

          grantedRes = await env.DB.prepare(
            `SELECT n.id, n.user_id, n.title, n.body, n.tags, n.is_pinned, n.is_archived,
                    n.lock_hash, n.reminder_at, n.folder, n.workspace_id, n.deleted_at,
                    n.created_at, n.updated_at, u.email AS owner_email, g.group_name AS explicit_group,
                    sa.group_name AS auto_group
             FROM note_grants g
             JOIN notes n ON n.id = g.note_id
             JOIN users u ON u.id = n.user_id
             LEFT JOIN share_autogroups sa ON sa.recipient_id = ? AND sa.owner_email = u.email
             WHERE g.grantee_id = ? AND n.deleted_at IS NULL AND g.note_id IN (${placeholders})`,
          )
            .bind(auth.user.id, auth.user.id, ...uniqueIds)
            .all();
        } else {
          ownRes = await env.DB.prepare(
            `SELECT n.* FROM notes n
             WHERE n.id IN (
               SELECT id FROM notes WHERE user_id = ?1
               UNION
               SELECT n2.id FROM workspace_members wm
               JOIN notes n2 ON n2.workspace_id = wm.workspace_id
               WHERE wm.user_id = ?1
             )
             ORDER BY n.updated_at ASC, n.id ASC`,
          )
            .bind(auth.user.id)
            .all();

          grantedRes = await env.DB.prepare(
            `SELECT n.id, n.user_id, n.title, n.body, n.tags, n.is_pinned, n.is_archived,
                    n.lock_hash, n.reminder_at, n.folder, n.workspace_id, n.deleted_at,
                    n.created_at, n.updated_at, u.email AS owner_email, g.group_name AS explicit_group,
                    sa.group_name AS auto_group
             FROM note_grants g
             JOIN notes n ON n.id = g.note_id
             JOIN users u ON u.id = n.user_id
             LEFT JOIN share_autogroups sa ON sa.recipient_id = ? AND sa.owner_email = u.email
             WHERE g.grantee_id = ? AND n.deleted_at IS NULL`,
          )
            .bind(auth.user.id, auth.user.id)
            .all();
        }

        const ownRows = (ownRes.results || []).map(serializeNoteRow);
        const grantedRows = [];
        const owners = [];
        const groups = [];

        for (const r of grantedRes.results || []) {
          const isLocked = Boolean(r.lock_hash);
          grantedRows.push({
            id: r.id,
            user_id: r.user_id,
            title: isLocked ? "" : r.title,
            body: isLocked ? null : r.body,
            tags: isLocked ? [] : parseTags(r.tags),
            is_pinned: Boolean(r.is_pinned),
            is_archived: Boolean(r.is_archived),
            is_locked: isLocked,
            reminder_at: isLocked ? null : (r.reminder_at ?? null),
            folder: isLocked ? "" : (r.folder ?? ""),
            workspace_id: isLocked ? null : (r.workspace_id ?? null),
            deleted_at: r.deleted_at ?? null,
            created_at: r.created_at,
            updated_at: r.updated_at,
          });
          if (r.owner_email) {
            owners.push({ note_id: r.id, owner_email: r.owner_email });
          }
          const effectiveGroup = r.explicit_group || r.auto_group || "";
          if (effectiveGroup) {
            groups.push({ note_id: r.id, group_name: effectiveGroup });
          }
        }

        return json(request, { ownRows, grantedRows, shareMeta: { owners, groups } });
      }

      const noteMatch = path.match(/^\/api\/notes\/([^/]+)$/i);
      if (request.method === "PUT" && noteMatch) {
        const noteId = noteMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        const parsed = await readBoundedJson(request, MAX_JSON_NOTE_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload exceeds D1 size limit", 413);
        const row = parsed.data;
        if (parsed.status === 400 || !isPlainObject(row) || row.id !== noteId) {
          return errorJson(request, "Invalid note payload", 400);
        }

        const createdAt = canonicalIso(row.created_at, { clampFutureMs: 60_000 });
        const updatedAt = canonicalIso(row.updated_at, { clampFutureMs: 60_000 });
        if (!createdAt || !updatedAt) {
          return errorJson(request, "Invalid note timestamps", 400);
        }
        const hasBaseVersion = Object.prototype.hasOwnProperty.call(row, "base_updated_at");
        let baseUpdatedAtRaw = null;
        let baseUpdatedAtCanon = null;
        if (hasBaseVersion && row.base_updated_at !== null && row.base_updated_at !== undefined) {
          baseUpdatedAtCanon = canonicalIso(row.base_updated_at);
          if (!baseUpdatedAtCanon) {
            return errorJson(request, "Invalid base_updated_at timestamp", 400);
          }
          baseUpdatedAtRaw = row.base_updated_at;
        }
        const operationId = parseOpId(row.operation_id);
        const knownOpIds = parsePriorOpIds(row.prior_operation_ids, operationId);

        const reminderAt =
          row.reminder_at !== null && row.reminder_at !== undefined
            ? canonicalIso(row.reminder_at)
            : null;
        if (row.reminder_at !== null && row.reminder_at !== undefined && !reminderAt) {
          return errorJson(request, "Invalid reminder timestamp", 400);
        }
        const deletedAt =
          row.deleted_at !== null && row.deleted_at !== undefined
            ? canonicalIso(row.deleted_at, { clampFutureMs: 60_000 })
            : null;
        if (row.deleted_at !== null && row.deleted_at !== undefined && !deletedAt) {
          return errorJson(request, "Invalid deleted timestamp", 400);
        }

        const rawLockHash = row.lock_hash ?? null;
        const lockHash =
          typeof rawLockHash === "string" && rawLockHash.trim() === "" ? null : rawLockHash;
        if (lockHash !== null && (typeof lockHash !== "string" || lockHash.length > 256)) {
          return errorJson(request, "Invalid lock hash", 400);
        }

        const bodyStr = String(row.body ?? "");
        if (new TextEncoder().encode(bodyStr).byteLength > MAX_NOTE_BODY_BYTES) {
          return errorJson(request, "Note body exceeds D1 size limit", 413);
        }

        const targetWs = lockHash ? null : (row.workspace_id ?? null);
        if (targetWs !== null && !UUID_RE.test(String(targetWs))) {
          return errorJson(request, "Invalid workspace ID", 400);
        }
        if (targetWs && !(await isWorkspaceMember(env, targetWs, auth.user.id))) {
          return errorJson(request, "Not a member of target workspace", 403);
        }

        const normTitle = String(row.title ?? "").slice(0, 500);
        const normTags = sanitizeTags(row.tags);
        const normTagsJson = JSON.stringify(normTags);
        const normFolder = String(row.folder ?? "").slice(0, 60);
        const normPinned = row.is_pinned ? 1 : 0;
        const normArchived = row.is_archived ? 1 : 0;

        let existing = await env.DB.prepare(
          "SELECT id, user_id, workspace_id, lock_hash, updated_at, last_op_id FROM notes WHERE id = ?",
        )
          .bind(noteId)
          .first();

        if (!existing) {
          if (row.user_id !== auth.user.id) {
            return errorJson(request, "Cannot create note for another user", 403);
          }
          const insRes = await env.DB.prepare(
            `INSERT OR IGNORE INTO notes (
               id, user_id, title, body, tags, is_pinned, is_archived, lock_hash,
               reminder_at, folder, workspace_id, deleted_at, last_op_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
            .bind(
              noteId,
              auth.user.id,
              normTitle,
              bodyStr,
              normTagsJson,
              normPinned,
              normArchived,
              lockHash,
              reminderAt,
              normFolder,
              targetWs,
              deletedAt,
              operationId,
              createdAt,
              updatedAt,
            )
            .run();
          if (Number(insRes?.meta?.changes ?? 0) === 1) {
            const created = await env.DB.prepare("SELECT * FROM notes WHERE id = ?").bind(noteId).first();
            if (!created) return errorJson(request, "Note not found", 404);
            return json(request, { note: serializeNoteRow(created) });
          }
          existing = await env.DB.prepare(
            "SELECT id, user_id, workspace_id, lock_hash, updated_at, last_op_id FROM notes WHERE id = ?",
          )
            .bind(noteId)
            .first();
          if (!existing) return errorJson(request, "Note not found", 404);
        }

        const isOwner = existing.user_id === auth.user.id;
        const canEdit =
          isOwner ||
          (existing.lock_hash === null &&
            existing.workspace_id &&
            (await isWorkspaceMember(env, existing.workspace_id, auth.user.id)));
        if (!canEdit) return errorJson(request, "You cannot edit this note", 403);
        if (row.user_id !== existing.user_id) {
          return errorJson(request, "Cannot reassign note author", 403);
        }
        if (
          !isOwner &&
          ((lockHash ?? null) !== (existing.lock_hash ?? null) ||
            (targetWs ?? null) !== (existing.workspace_id ?? null))
        ) {
          return errorJson(request, "Only the note owner can lock or move this note", 403);
        }

        if (hasBaseVersion) {
          let writeUpdatedAt = updatedAt;
          const baseMs = baseUpdatedAtCanon ? Date.parse(baseUpdatedAtCanon) : NaN;
          const existingMs = existing.updated_at ? Date.parse(existing.updated_at) : NaN;
          const floorMs = Math.max(
            Number.isFinite(baseMs) ? baseMs : 0,
            Number.isFinite(existingMs) ? existingMs : 0,
          );
          if (floorMs > 0 && Date.parse(writeUpdatedAt) <= floorMs) {
            writeUpdatedAt = new Date(floorMs + 1).toISOString();
          }

          let matchClause = "";
          const matchArgs = [];
          if (baseUpdatedAtRaw !== null && knownOpIds.length > 0) {
            const opPlaceholders = knownOpIds.map(() => "?").join(", ");
            matchClause = `((updated_at = ? OR updated_at = ?) OR last_op_id IN (${opPlaceholders}))`;
            matchArgs.push(baseUpdatedAtRaw, baseUpdatedAtCanon, ...knownOpIds);
          } else if (baseUpdatedAtRaw !== null) {
            matchClause = "(updated_at = ? OR updated_at = ?)";
            matchArgs.push(baseUpdatedAtRaw, baseUpdatedAtCanon);
          } else if (knownOpIds.length > 0) {
            const opPlaceholders = knownOpIds.map(() => "?").join(", ");
            matchClause = `last_op_id IN (${opPlaceholders})`;
            matchArgs.push(...knownOpIds);
          }

          let updatedChanges = 0;
          if (matchClause) {
            if (isOwner) {
              const res = await env.DB.prepare(
                `UPDATE notes SET
                   title = ?, body = ?, tags = ?, is_pinned = ?, is_archived = ?,
                   lock_hash = ?, reminder_at = ?, folder = ?, workspace_id = ?,
                   deleted_at = ?, last_op_id = ?, updated_at = ?
                 WHERE id = ? AND user_id = ? AND ${matchClause}`,
              )
                .bind(
                  normTitle,
                  bodyStr,
                  normTagsJson,
                  normPinned,
                  normArchived,
                  lockHash,
                  reminderAt,
                  normFolder,
                  targetWs,
                  deletedAt,
                  operationId,
                  writeUpdatedAt,
                  noteId,
                  auth.user.id,
                  ...matchArgs,
                )
                .run();
              updatedChanges = Number(res?.meta?.changes ?? 0);
            } else {
              const res = await env.DB.prepare(
                `UPDATE notes SET
                   title = ?, body = ?, tags = ?, is_pinned = ?, is_archived = ?,
                   reminder_at = ?, folder = ?, deleted_at = ?, last_op_id = ?, updated_at = ?
                 WHERE id = ? AND ${matchClause}
                   AND lock_hash IS NULL
                   AND workspace_id = ?
                   AND EXISTS (
                     SELECT 1 FROM workspace_members
                     WHERE workspace_id = notes.workspace_id AND user_id = ?
                   )`,
              )
                .bind(
                  normTitle,
                  bodyStr,
                  normTagsJson,
                  normPinned,
                  normArchived,
                  reminderAt,
                  normFolder,
                  deletedAt,
                  operationId,
                  writeUpdatedAt,
                  noteId,
                  ...matchArgs,
                  existing.workspace_id,
                  auth.user.id,
                )
                .run();
              updatedChanges = Number(res?.meta?.changes ?? 0);
            }
          }

          const postPerm = await canReadNote(env, noteId, auth.user.id);
          if (!postPerm.note) return errorJson(request, "Note not found", 404);
          if (!postPerm.canEdit) return errorJson(request, "You cannot edit this note", 403);
          const current = await env.DB.prepare("SELECT * FROM notes WHERE id = ?").bind(noteId).first();
          if (!current) return errorJson(request, "Note not found", 404);

          if (updatedChanges === 1) {
            return json(request, { note: serializeNoteRow(current) });
          }

          const incomingCandidate = {
            title: normTitle,
            body: bodyStr,
            tags: normTags,
            is_pinned: normPinned,
            is_archived: normArchived,
            lock_hash: lockHash,
            reminder_at: reminderAt,
            folder: normFolder,
            workspace_id: targetWs,
            deleted_at: deletedAt,
          };
          if (
            noteContentMatches(current, incomingCandidate) ||
            Boolean(operationId && current.last_op_id === operationId)
          ) {
            return json(request, { note: serializeNoteRow(current) });
          }
          return json(
            request,
            {
              error: "Conflict: note was modified on another device",
              conflict: true,
              note: serializeNoteRow(current),
            },
            409,
          );
        }

        if (isOwner) {
          await env.DB.prepare(
            `UPDATE notes SET
               title = ?, body = ?, tags = ?, is_pinned = ?, is_archived = ?,
               lock_hash = ?, reminder_at = ?, folder = ?, workspace_id = ?,
               deleted_at = ?, last_op_id = NULL, updated_at = ?
             WHERE id = ? AND user_id = ? AND updated_at <= ?`,
          )
            .bind(
              normTitle,
              bodyStr,
              normTagsJson,
              normPinned,
              normArchived,
              lockHash,
              reminderAt,
              normFolder,
              targetWs,
              deletedAt,
              updatedAt,
              noteId,
              auth.user.id,
              updatedAt,
            )
            .run();
        } else {
          await env.DB.prepare(
            `UPDATE notes SET
               title = ?, body = ?, tags = ?, is_pinned = ?, is_archived = ?,
               reminder_at = ?, folder = ?, deleted_at = ?, last_op_id = NULL, updated_at = ?
             WHERE id = ? AND updated_at <= ?
               AND lock_hash IS NULL
               AND workspace_id = ?
               AND EXISTS (
                 SELECT 1 FROM workspace_members
                 WHERE workspace_id = notes.workspace_id AND user_id = ?
               )`,
          )
            .bind(
              normTitle,
              bodyStr,
              normTagsJson,
              normPinned,
              normArchived,
              reminderAt,
              normFolder,
              deletedAt,
              updatedAt,
              noteId,
              updatedAt,
              existing.workspace_id,
              auth.user.id,
            )
            .run();
        }

        const postPerm = await canReadNote(env, noteId, auth.user.id);
        if (!postPerm.note) return errorJson(request, "Note not found", 404);
        if (!postPerm.canEdit) return errorJson(request, "You cannot edit this note", 403);
        const saved = await env.DB.prepare("SELECT * FROM notes WHERE id = ?").bind(noteId).first();
        if (!saved) return errorJson(request, "Note not found", 404);
        return json(request, { note: serializeNoteRow(saved) });
      }

      const softDelMatch = path.match(/^\/api\/notes\/([^/]+)\/soft-delete$/i);
      if (request.method === "PATCH" && softDelMatch) {
        const noteId = softDelMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        const parsed = await readBoundedJson(request, MAX_JSON_NOTE_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload exceeds D1 size limit", 413);
        if (parsed.status === 400 || (parsed.data !== null && !isPlainObject(parsed.data))) {
          return errorJson(request, "Invalid note payload", 400);
        }
        const row = parsed.data;
        if (row && row.id !== undefined && row.id !== noteId) {
          return errorJson(request, "Invalid note payload", 400);
        }
        if (row && row.deleted_at === null) {
          return errorJson(request, "Use PUT to restore a note", 400);
        }
        const hasBaseVersion = Boolean(
          row && Object.prototype.hasOwnProperty.call(row, "base_updated_at"),
        );
        let baseUpdatedAtRaw = null;
        let baseUpdatedAtCanon = null;
        if (hasBaseVersion && row.base_updated_at !== null && row.base_updated_at !== undefined) {
          baseUpdatedAtCanon = canonicalIso(row.base_updated_at);
          if (!baseUpdatedAtCanon) {
            return errorJson(request, "Invalid base_updated_at timestamp", 400);
          }
          baseUpdatedAtRaw = row.base_updated_at;
        }
        const operationId = parseOpId(row?.operation_id);
        const knownOpIds = parsePriorOpIds(row?.prior_operation_ids, operationId);
        let existing = await env.DB.prepare("SELECT * FROM notes WHERE id = ?").bind(noteId).first();
        const now = new Date().toISOString();

        if (!existing) {
          if (!row || row.user_id !== auth.user.id) {
            return json(request, { ok: true });
          }
          const bodyStr = String(row.body ?? "");
          if (new TextEncoder().encode(bodyStr).byteLength > MAX_NOTE_BODY_BYTES) {
            return errorJson(request, "Note body exceeds D1 size limit", 413);
          }
          const lockHash = row.lock_hash ?? null;
          if (lockHash !== null && (typeof lockHash !== "string" || lockHash.length > 256)) {
            return errorJson(request, "Invalid lock hash", 400);
          }
          const targetWs = lockHash ? null : (row.workspace_id ?? null);
          if (targetWs !== null) {
            if (!UUID_RE.test(String(targetWs))) return errorJson(request, "Invalid workspace ID", 400);
            if (!(await isWorkspaceMember(env, targetWs, auth.user.id))) {
              return errorJson(request, "Not a member of target workspace", 403);
            }
          }
          const createdAt = canonicalIso(row.created_at, { clampFutureMs: 60_000 });
          const updatedAt = canonicalIso(row.updated_at, { clampFutureMs: 60_000 });
          if (!createdAt || !updatedAt) {
            return errorJson(request, "Invalid note timestamps", 400);
          }
          const deletedAt =
            row.deleted_at !== undefined
              ? canonicalIso(row.deleted_at, { clampFutureMs: 60_000 })
              : now;
          if (row.deleted_at !== undefined && !deletedAt) {
            return errorJson(request, "Invalid deleted timestamp", 400);
          }
          const reminderAt =
            row.reminder_at !== null && row.reminder_at !== undefined
              ? canonicalIso(row.reminder_at)
              : null;
          if (row.reminder_at !== null && row.reminder_at !== undefined && !reminderAt) {
            return errorJson(request, "Invalid reminder timestamp", 400);
          }
          const insRes = await env.DB.prepare(
            `INSERT OR IGNORE INTO notes (
               id, user_id, title, body, tags, is_pinned, is_archived, lock_hash,
               reminder_at, folder, workspace_id, deleted_at, last_op_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
            .bind(
              noteId,
              auth.user.id,
              String(row.title ?? "").slice(0, 500),
              bodyStr,
              JSON.stringify(sanitizeTags(row.tags)),
              row.is_pinned ? 1 : 0,
              row.is_archived ? 1 : 0,
              lockHash,
              reminderAt,
              String(row.folder ?? "").slice(0, 60),
              targetWs,
              deletedAt,
              operationId,
              createdAt,
              updatedAt,
            )
            .run();
          if (Number(insRes?.meta?.changes ?? 0) === 1) {
            const created = await env.DB.prepare("SELECT * FROM notes WHERE id = ?").bind(noteId).first();
            if (!created) return errorJson(request, "Note not found", 404);
            return json(request, { note: serializeNoteRow(created) });
          }
          existing = await env.DB.prepare("SELECT * FROM notes WHERE id = ?").bind(noteId).first();
          if (!existing) return errorJson(request, "Note not found", 404);
        }

        const isOwner = existing.user_id === auth.user.id;
        const canEdit =
          isOwner ||
          (existing.lock_hash === null &&
            existing.workspace_id &&
            (await isWorkspaceMember(env, existing.workspace_id, auth.user.id)));
        if (!canEdit) return errorJson(request, "You cannot delete this note", 403);
        if (row && row.user_id !== undefined && row.user_id !== existing.user_id) {
          return errorJson(request, "Cannot reassign note author", 403);
        }

        const nextLockHash = row && "lock_hash" in row ? (row.lock_hash ?? null) : existing.lock_hash;
        if (nextLockHash !== null && (typeof nextLockHash !== "string" || nextLockHash.length > 256)) {
          return errorJson(request, "Invalid lock hash", 400);
        }
        const requestedWs =
          row && "workspace_id" in row ? (row.workspace_id ?? null) : existing.workspace_id;
        const targetWs = nextLockHash ? null : requestedWs;

        if (
          !isOwner &&
          ((nextLockHash ?? null) !== (existing.lock_hash ?? null) ||
            (targetWs ?? null) !== (existing.workspace_id ?? null))
        ) {
          return errorJson(request, "Only the note owner can lock or move this note", 403);
        }
        if (targetWs !== null) {
          if (!UUID_RE.test(String(targetWs))) return errorJson(request, "Invalid workspace ID", 400);
          if (!(await isWorkspaceMember(env, targetWs, auth.user.id))) {
            return errorJson(request, "Not a member of target workspace", 403);
          }
        }

        const bodyStr = row?.body !== undefined ? String(row.body) : existing.body;
        if (new TextEncoder().encode(bodyStr).byteLength > MAX_NOTE_BODY_BYTES) {
          return errorJson(request, "Note body exceeds D1 size limit", 413);
        }
        const updatedAt = row && row.updated_at !== undefined
          ? canonicalIso(row.updated_at, { clampFutureMs: 60_000 })
          : now;
        if (!updatedAt) {
          return errorJson(request, "Invalid note timestamps", 400);
        }
        const deletedAt = row && row.deleted_at !== undefined
          ? canonicalIso(row.deleted_at, { clampFutureMs: 60_000 })
          : now;
        if (row && row.deleted_at !== undefined && !deletedAt) {
          return errorJson(request, "Invalid deleted timestamp", 400);
        }
        let reminderAt = existing.reminder_at;
        if (row && "reminder_at" in row) {
          if (row.reminder_at === null || row.reminder_at === undefined) {
            reminderAt = null;
          } else {
            reminderAt = canonicalIso(row.reminder_at);
            if (!reminderAt) {
              return errorJson(request, "Invalid reminder timestamp", 400);
            }
          }
        }

        const normTitle = row?.title !== undefined ? String(row.title).slice(0, 500) : existing.title;
        const normTags = row?.tags !== undefined ? sanitizeTags(row.tags) : parseTags(existing.tags);
        const normTagsJson = JSON.stringify(normTags);
        const normPinned = row?.is_pinned !== undefined ? (row.is_pinned ? 1 : 0) : existing.is_pinned;
        const normArchived = row?.is_archived !== undefined ? (row.is_archived ? 1 : 0) : existing.is_archived;
        const normFolder = row?.folder !== undefined ? String(row.folder).slice(0, 60) : existing.folder;

        if (hasBaseVersion) {
          let writeUpdatedAt = updatedAt;
          const baseMs = baseUpdatedAtCanon ? Date.parse(baseUpdatedAtCanon) : NaN;
          const existingMs = existing.updated_at ? Date.parse(existing.updated_at) : NaN;
          const floorMs = Math.max(
            Number.isFinite(baseMs) ? baseMs : 0,
            Number.isFinite(existingMs) ? existingMs : 0,
          );
          if (floorMs > 0 && Date.parse(writeUpdatedAt) <= floorMs) {
            writeUpdatedAt = new Date(floorMs + 1).toISOString();
          }

          let matchClause = "";
          const matchArgs = [];
          if (baseUpdatedAtRaw !== null && knownOpIds.length > 0) {
            const opPlaceholders = knownOpIds.map(() => "?").join(", ");
            matchClause = `((updated_at = ? OR updated_at = ?) OR last_op_id IN (${opPlaceholders}))`;
            matchArgs.push(baseUpdatedAtRaw, baseUpdatedAtCanon, ...knownOpIds);
          } else if (baseUpdatedAtRaw !== null) {
            matchClause = "(updated_at = ? OR updated_at = ?)";
            matchArgs.push(baseUpdatedAtRaw, baseUpdatedAtCanon);
          } else if (knownOpIds.length > 0) {
            const opPlaceholders = knownOpIds.map(() => "?").join(", ");
            matchClause = `last_op_id IN (${opPlaceholders})`;
            matchArgs.push(...knownOpIds);
          }

          let updatedChanges = 0;
          if (matchClause) {
            if (isOwner) {
              const res = await env.DB.prepare(
                `UPDATE notes SET
                   title = ?, body = ?, tags = ?, is_pinned = ?, is_archived = ?,
                   lock_hash = ?, reminder_at = ?, folder = ?, workspace_id = ?,
                   deleted_at = ?, last_op_id = ?, updated_at = ?
                 WHERE id = ? AND user_id = ? AND ${matchClause}`,
              )
                .bind(
                  normTitle,
                  bodyStr,
                  normTagsJson,
                  normPinned,
                  normArchived,
                  nextLockHash,
                  reminderAt,
                  normFolder,
                  targetWs,
                  deletedAt,
                  operationId,
                  writeUpdatedAt,
                  noteId,
                  auth.user.id,
                  ...matchArgs,
                )
                .run();
              updatedChanges = Number(res?.meta?.changes ?? 0);
            } else {
              const res = await env.DB.prepare(
                `UPDATE notes SET
                   title = ?, body = ?, tags = ?, is_pinned = ?, is_archived = ?,
                   reminder_at = ?, folder = ?, deleted_at = ?, last_op_id = ?, updated_at = ?
                 WHERE id = ? AND ${matchClause}
                   AND lock_hash IS NULL
                   AND workspace_id = ?
                   AND EXISTS (
                     SELECT 1 FROM workspace_members
                     WHERE workspace_id = notes.workspace_id AND user_id = ?
                   )`,
              )
                .bind(
                  normTitle,
                  bodyStr,
                  normTagsJson,
                  normPinned,
                  normArchived,
                  reminderAt,
                  normFolder,
                  deletedAt,
                  operationId,
                  writeUpdatedAt,
                  noteId,
                  ...matchArgs,
                  existing.workspace_id,
                  auth.user.id,
                )
                .run();
              updatedChanges = Number(res?.meta?.changes ?? 0);
            }
          }

          const postPerm = await canReadNote(env, noteId, auth.user.id);
          if (!postPerm.note) return errorJson(request, "Note not found", 404);
          if (!postPerm.canEdit) return errorJson(request, "You cannot delete this note", 403);
          const current = await env.DB.prepare("SELECT * FROM notes WHERE id = ?").bind(noteId).first();
          if (!current) return errorJson(request, "Note not found", 404);

          if (updatedChanges === 1) {
            return json(request, { note: serializeNoteRow(current) });
          }

          const incomingCandidate = {
            title: normTitle,
            body: bodyStr,
            tags: normTags,
            is_pinned: normPinned,
            is_archived: normArchived,
            lock_hash: nextLockHash,
            reminder_at: reminderAt,
            folder: normFolder,
            workspace_id: targetWs,
            deleted_at: deletedAt,
          };
          if (
            current.deleted_at !== null ||
            noteContentMatches(current, incomingCandidate) ||
            Boolean(operationId && current.last_op_id === operationId)
          ) {
            return json(request, { note: serializeNoteRow(current) });
          }
          return json(
            request,
            {
              error: "Conflict: note was modified on another device",
              conflict: true,
              note: serializeNoteRow(current),
            },
            409,
          );
        }

        if (isOwner) {
          await env.DB.prepare(
            `UPDATE notes SET
               title = ?, body = ?, tags = ?, is_pinned = ?, is_archived = ?,
               lock_hash = ?, reminder_at = ?, folder = ?, workspace_id = ?,
               deleted_at = ?, last_op_id = NULL, updated_at = ?
             WHERE id = ? AND user_id = ? AND updated_at <= ?`,
          )
            .bind(
              normTitle,
              bodyStr,
              normTagsJson,
              normPinned,
              normArchived,
              nextLockHash,
              reminderAt,
              normFolder,
              targetWs,
              deletedAt,
              updatedAt,
              noteId,
              auth.user.id,
              updatedAt,
            )
            .run();
        } else {
          await env.DB.prepare(
            `UPDATE notes SET
               title = ?, body = ?, tags = ?, is_pinned = ?, is_archived = ?,
               reminder_at = ?, folder = ?, deleted_at = ?, last_op_id = NULL, updated_at = ?
             WHERE id = ? AND updated_at <= ?
               AND lock_hash IS NULL
               AND workspace_id = ?
               AND EXISTS (
                 SELECT 1 FROM workspace_members
                 WHERE workspace_id = notes.workspace_id AND user_id = ?
               )`,
          )
            .bind(
              normTitle,
              bodyStr,
              normTagsJson,
              normPinned,
              normArchived,
              reminderAt,
              normFolder,
              deletedAt,
              updatedAt,
              noteId,
              updatedAt,
              existing.workspace_id,
              auth.user.id,
            )
            .run();
        }

        const postPerm = await canReadNote(env, noteId, auth.user.id);
        if (!postPerm.note) return errorJson(request, "Note not found", 404);
        if (!postPerm.canEdit) return errorJson(request, "You cannot delete this note", 403);
        const saved = await env.DB.prepare("SELECT * FROM notes WHERE id = ?").bind(noteId).first();
        if (!saved) return errorJson(request, "Note not found", 404);
        return json(request, { note: serializeNoteRow(saved) });
      }

      if (request.method === "DELETE" && noteMatch) {
        const noteId = noteMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        const onlyTrashed = url.searchParams.get("onlyTrashed") === "1";
        const existing = await env.DB.prepare("SELECT id, user_id, deleted_at FROM notes WHERE id = ?")
          .bind(noteId)
          .first();
        if (!existing) return json(request, { ok: true });
        if (existing.user_id !== auth.user.id) {
          return errorJson(request, "Only the owner can permanently delete this note", 403);
        }
        if (onlyTrashed && existing.deleted_at === null) {
          return json(request, { ok: false, skipped: "not-trashed" }, 409);
        }
        const now = new Date().toISOString();
        const trashedFilter = onlyTrashed ? " AND n.deleted_at IS NOT NULL" : "";
        const delSql = onlyTrashed
          ? "DELETE FROM notes WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL"
          : "DELETE FROM notes WHERE id = ? AND user_id = ?";
        const batchRes = await env.DB.batch([
          env.DB.prepare(
            `INSERT OR IGNORE INTO kv_delete_queue (path, created_at)
             SELECT a.path, ? FROM note_attachments a
             JOIN notes n ON n.id = a.note_id
             WHERE a.note_id = ? AND n.user_id = ?${trashedFilter}`,
          ).bind(now, noteId, auth.user.id),
          env.DB.prepare(delSql).bind(noteId, auth.user.id),
        ]);
        const queuedCount = Number(batchRes[0]?.meta?.changes ?? 0);
        const delCount = Number(batchRes[1]?.meta?.changes ?? 0);
        if (delCount === 0) {
          if (onlyTrashed) {
            return json(request, { ok: false, skipped: "not-trashed" }, 409);
          }
          return json(request, { ok: true });
        }
        if (queuedCount > 0) {
          await drainKvDeleteQueue(env, MAX_KV_DELETE_BATCH);
        }
        return json(request, { ok: true });
      }

      // Workspaces
      if (request.method === "GET" && path === "/api/workspaces") {
        const res = await env.DB.prepare(
          `SELECT w.id AS workspace_id, w.name, wm.role
           FROM workspace_members wm
           JOIN workspaces w ON w.id = wm.workspace_id
           WHERE wm.user_id = ?
           ORDER BY w.created_at ASC`,
        )
          .bind(auth.user.id)
          .all();
        return json(request, { workspaces: res.results || [] });
      }

      if (request.method === "POST" && path === "/api/workspaces") {
        const wsRl = await checkD1RateLimit(env, "ws-create", auth.user.id, 20, 3600);
        if (!wsRl.allowed) {
          return rateLimitJson(request, "Too many workspaces created recently.", wsRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const name = String(parsed.data?.name || "").trim().slice(0, 80);
        if (!name) return errorJson(request, "Workspace name is required", 400);
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)",
          ).bind(id, name, auth.user.id, now),
          env.DB.prepare(
            "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
          ).bind(id, auth.user.id, now),
        ]);
        return json(request, { id }, 201);
      }

      const wsMatch = path.match(/^\/api\/workspaces\/([^/]+)$/i);
      if (request.method === "PATCH" && wsMatch) {
        const wsId = wsMatch[1];
        if (!UUID_RE.test(wsId)) return errorJson(request, "Invalid workspace ID", 400);
        const role = await getWorkspaceRole(env, wsId, auth.user.id);
        if (role !== "owner") return errorJson(request, "Only the workspace owner can rename it", 403);
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const name = String(parsed.data?.name || "").trim().slice(0, 80);
        if (!name) return errorJson(request, "Workspace name is required", 400);
        await env.DB.prepare("UPDATE workspaces SET name = ? WHERE id = ?").bind(name, wsId).run();
        return json(request, { ok: true });
      }

      if (request.method === "DELETE" && wsMatch) {
        const wsId = wsMatch[1];
        if (!UUID_RE.test(wsId)) return errorJson(request, "Invalid workspace ID", 400);
        const role = await getWorkspaceRole(env, wsId, auth.user.id);
        if (role !== "owner") return errorJson(request, "Only the workspace owner can delete it", 403);
        const now = new Date().toISOString();
        await env.DB.batch([
          buildSingleDetachStmt(env, "workspace_id = ?", [wsId], now),
          env.DB.prepare("DELETE FROM workspaces WHERE id = ?").bind(wsId),
        ]);
        return json(request, { ok: true });
      }

      const wsMembersMatch = path.match(/^\/api\/workspaces\/([^/]+)\/members$/i);
      if (request.method === "GET" && wsMembersMatch) {
        const wsId = wsMembersMatch[1];
        if (!UUID_RE.test(wsId)) return errorJson(request, "Invalid workspace ID", 400);
        if (!(await isWorkspaceMember(env, wsId, auth.user.id))) {
          return errorJson(request, "Not a workspace member", 403);
        }
        const res = await env.DB.prepare(
          `SELECT wm.user_id, u.email, wm.role
           FROM workspace_members wm
           JOIN users u ON u.id = wm.user_id
           WHERE wm.workspace_id = ?
           ORDER BY wm.created_at ASC`,
        )
          .bind(wsId)
          .all();
        return json(request, { members: res.results || [] });
      }

      const wsInvitesMatch = path.match(/^\/api\/workspaces\/([^/]+)\/invites$/i);
      if (request.method === "POST" && wsInvitesMatch) {
        const wsId = wsInvitesMatch[1];
        if (!UUID_RE.test(wsId)) return errorJson(request, "Invalid workspace ID", 400);
        const role = await getWorkspaceRole(env, wsId, auth.user.id);
        if (role !== "owner") return errorJson(request, "Only the workspace owner can invite members", 403);
        const siteOwner = isSiteOwner(env, auth.user.id);
        const invRl = await checkD1RateLimit(env, "ws-invite", auth.user.id, siteOwner ? 500 : 30, 3600);
        if (!invRl.allowed) {
          return rateLimitJson(request, "Too many invites sent recently.", invRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const email = String(parsed.data?.email || "").trim().toLowerCase();
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
          return errorJson(request, "Valid email is required", 400);
        }

        const targetUser = await env.DB.prepare("SELECT id FROM users WHERE email = ?")
          .bind(email)
          .first();
        if (siteOwner) {
          if (!targetUser) {
            return errorJson(request, "No account is registered with that email.", 404);
          }
          await env.DB.batch([
            env.DB.prepare(
              `INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, created_at)
               VALUES (?, ?, 'member', ?)`,
            ).bind(wsId, targetUser.id, new Date().toISOString()),
            env.DB.prepare("DELETE FROM workspace_invites WHERE workspace_id = ? AND email = ?").bind(
              wsId,
              email,
            ),
          ]);
          return json(request, { ok: true, added: true });
        }
        if (targetUser && !(await isWorkspaceMember(env, wsId, targetUser.id))) {
          await env.DB.prepare(
            `INSERT OR IGNORE INTO workspace_invites (workspace_id, email, inviter_id, created_at)
             VALUES (?, ?, ?, ?)`,
          )
            .bind(wsId, email, auth.user.id, new Date().toISOString())
            .run();
        }
        return json(request, { ok: true });
      }

      const wsRemoveMemberMatch = path.match(/^\/api\/workspaces\/([^/]+)\/members\/([^/]+)$/i);
      if (request.method === "DELETE" && wsRemoveMemberMatch) {
        const [, wsId, targetUserId] = wsRemoveMemberMatch;
        if (!UUID_RE.test(wsId) || !UUID_RE.test(targetUserId)) {
          return errorJson(request, "Invalid ID", 400);
        }
        const role = await getWorkspaceRole(env, wsId, auth.user.id);
        if (role !== "owner") return errorJson(request, "Only the workspace owner can remove members", 403);
        if (targetUserId === auth.user.id) return errorJson(request, "Owner cannot be removed", 400);
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE note_attachments
             SET user_id = (SELECT user_id FROM notes WHERE notes.id = note_attachments.note_id)
             WHERE user_id = ? AND note_id IN (SELECT id FROM notes WHERE workspace_id = ? AND user_id != ?)`,
          ).bind(targetUserId, wsId, targetUserId),
          env.DB.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").bind(
            wsId,
            targetUserId,
          ),
          buildSingleDetachStmt(env, "workspace_id = ? AND user_id = ?", [wsId, targetUserId], now),
        ]);
        return json(request, { ok: true });
      }

      const wsLeaveMatch = path.match(/^\/api\/workspaces\/([^/]+)\/leave$/i);
      if (request.method === "POST" && wsLeaveMatch) {
        const wsId = wsLeaveMatch[1];
        if (!UUID_RE.test(wsId)) return errorJson(request, "Invalid workspace ID", 400);
        const role = await getWorkspaceRole(env, wsId, auth.user.id);
        if (!role) return errorJson(request, "Not a workspace member", 403);
        if (role === "owner") return errorJson(request, "Owner cannot leave workspace", 400);
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(
            `UPDATE note_attachments
             SET user_id = (SELECT user_id FROM notes WHERE notes.id = note_attachments.note_id)
             WHERE user_id = ? AND note_id IN (SELECT id FROM notes WHERE workspace_id = ? AND user_id != ?)`,
          ).bind(auth.user.id, wsId, auth.user.id),
          env.DB.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").bind(
            wsId,
            auth.user.id,
          ),
          buildSingleDetachStmt(env, "workspace_id = ? AND user_id = ?", [wsId, auth.user.id], now),
        ]);
        return json(request, { ok: true });
      }

      if (request.method === "GET" && path === "/api/workspace-invites") {
        const res = await env.DB.prepare(
          `SELECT wi.workspace_id, w.name, u.email AS inviter_email
           FROM workspace_invites wi
           JOIN workspaces w ON w.id = wi.workspace_id
           JOIN users u ON u.id = wi.inviter_id
           WHERE wi.email = ?`,
        )
          .bind(auth.user.email.toLowerCase())
          .all();
        return json(request, { invites: res.results || [] });
      }

      const acceptInvMatch = path.match(/^\/api\/workspace-invites\/([^/]+)\/accept$/i);
      if (request.method === "POST" && acceptInvMatch) {
        const wsId = acceptInvMatch[1];
        if (!UUID_RE.test(wsId)) return errorJson(request, "Invalid workspace ID", 400);
        const email = auth.user.email.toLowerCase();
        const inv = await env.DB.prepare(
          "SELECT 1 AS ok FROM workspace_invites WHERE workspace_id = ? AND email = ?",
        )
          .bind(wsId, email)
          .first();
        if (!inv) return errorJson(request, "Invite not found", 404);
        await env.DB.batch([
          env.DB.prepare(
            `INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, created_at)
             VALUES (?, ?, 'member', ?)`,
          ).bind(wsId, auth.user.id, new Date().toISOString()),
          env.DB.prepare("DELETE FROM workspace_invites WHERE workspace_id = ? AND email = ?").bind(
            wsId,
            email,
          ),
        ]);
        return json(request, { ok: true });
      }

      const declineInvMatch = path.match(/^\/api\/workspace-invites\/([^/]+)\/decline$/i);
      if (request.method === "POST" && declineInvMatch) {
        const wsId = declineInvMatch[1];
        if (!UUID_RE.test(wsId)) return errorJson(request, "Invalid workspace ID", 400);
        await env.DB.prepare("DELETE FROM workspace_invites WHERE workspace_id = ? AND email = ?")
          .bind(wsId, auth.user.email.toLowerCase())
          .run();
        return json(request, { ok: true });
      }

      // Note sharing & grants
      const shareLinkMatch = path.match(/^\/api\/notes\/([^/]+)\/share-link$/i);
      if (request.method === "POST" && shareLinkMatch) {
        const noteId = shareLinkMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        const note = await env.DB.prepare("SELECT id, user_id, deleted_at FROM notes WHERE id = ?")
          .bind(noteId)
          .first();
        if (!note || note.user_id !== auth.user.id) {
          return errorJson(request, "Only the note owner can create a share link", 403);
        }
        if (note.deleted_at !== null) {
          return errorJson(request, "Cannot share a deleted note", 400);
        }
        const existing = await env.DB.prepare(
          "SELECT token FROM note_shares WHERE note_id = ? AND revoked_at IS NULL LIMIT 1",
        )
          .bind(noteId)
          .first();
        if (existing?.token) return json(request, { token: existing.token });
        const token = toHex(crypto.getRandomValues(new Uint8Array(18)));
        try {
          await env.DB.prepare(
            "INSERT INTO note_shares (id, note_id, owner_id, token, created_at) VALUES (?, ?, ?, ?, ?)",
          )
            .bind(crypto.randomUUID(), noteId, auth.user.id, token, new Date().toISOString())
            .run();
          return json(request, { token });
        } catch {
          const raceExisting = await env.DB.prepare(
            "SELECT token FROM note_shares WHERE note_id = ? AND revoked_at IS NULL LIMIT 1",
          )
            .bind(noteId)
            .first();
          if (raceExisting?.token) return json(request, { token: raceExisting.token });
          throw new Error("Failed to create share link");
        }
      }

      if (request.method === "DELETE" && shareLinkMatch) {
        const noteId = shareLinkMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        const note = await env.DB.prepare("SELECT id, user_id FROM notes WHERE id = ?")
          .bind(noteId)
          .first();
        if (!note || note.user_id !== auth.user.id) {
          return errorJson(request, "Only the note owner can revoke a share link", 403);
        }
        await env.DB.prepare(
          "UPDATE note_shares SET revoked_at = ? WHERE note_id = ? AND revoked_at IS NULL",
        )
          .bind(new Date().toISOString(), noteId)
          .run();
        return json(request, { ok: true });
      }

      const grantsMatch = path.match(/^\/api\/notes\/([^/]+)\/grants$/i);
      if (request.method === "GET" && grantsMatch) {
        const noteId = grantsMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        const note = await env.DB.prepare("SELECT id, user_id FROM notes WHERE id = ?")
          .bind(noteId)
          .first();
        if (!note || note.user_id !== auth.user.id) {
          return errorJson(request, "Only the note owner can view grants", 403);
        }
        const res = await env.DB.prepare(
          `SELECT g.grantee_id, u.email
           FROM note_grants g
           JOIN users u ON u.id = g.grantee_id
           WHERE g.note_id = ?`,
        )
          .bind(noteId)
          .all();
        return json(request, { grants: res.results || [] });
      }

      if (request.method === "POST" && grantsMatch) {
        const noteId = grantsMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        const note = await env.DB.prepare("SELECT id, user_id, deleted_at FROM notes WHERE id = ?")
          .bind(noteId)
          .first();
        if (!note || note.user_id !== auth.user.id) {
          return errorJson(request, "Only the note owner can share this note", 403);
        }
        if (note.deleted_at !== null) {
          return errorJson(request, "Cannot share a deleted note", 400);
        }
        const grantRl = await checkD1RateLimit(env, "note-grant", auth.user.id, 60, 3600);
        if (!grantRl.allowed) {
          return rateLimitJson(request, "Too many share grants recently.", grantRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const email = String(parsed.data?.email || "").trim().toLowerCase();
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
          return errorJson(request, "Valid email is required", 400);
        }
        const target = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
        if (target && target.id !== auth.user.id) {
          await env.DB.prepare(
            "INSERT OR IGNORE INTO note_grants (note_id, grantee_id, group_name, created_at) VALUES (?, ?, '', ?)",
          )
            .bind(noteId, target.id, new Date().toISOString())
            .run();
        }
        return json(request, { ok: true });
      }

      const revokeGrantMatch = path.match(/^\/api\/notes\/([^/]+)\/grants\/([^/]+)$/i);
      if (request.method === "DELETE" && revokeGrantMatch) {
        const [, noteId, granteeId] = revokeGrantMatch;
        if (!UUID_RE.test(noteId) || !UUID_RE.test(granteeId)) {
          return errorJson(request, "Invalid ID", 400);
        }
        const note = await env.DB.prepare("SELECT id, user_id FROM notes WHERE id = ?")
          .bind(noteId)
          .first();
        if (!note || note.user_id !== auth.user.id) {
          return errorJson(request, "Only the note owner can revoke access", 403);
        }
        await env.DB.prepare("DELETE FROM note_grants WHERE note_id = ? AND grantee_id = ?")
          .bind(noteId, granteeId)
          .run();
        return json(request, { ok: true });
      }

      const sharedGroupMatch = path.match(/^\/api\/notes\/([^/]+)\/shared-group$/i);
      if (request.method === "PUT" && sharedGroupMatch) {
        const noteId = sharedGroupMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const group = String(parsed.data?.group || "").trim().slice(0, 60);
        await env.DB.prepare(
          "UPDATE note_grants SET group_name = ? WHERE note_id = ? AND grantee_id = ?",
        )
          .bind(group, noteId, auth.user.id)
          .run();
        return json(request, { ok: true });
      }

      if (request.method === "PUT" && path === "/api/share-autogroups") {
        const agRl = await checkD1RateLimit(env, "share-autogroup", auth.user.id, 60, 3600);
        if (!agRl.allowed) {
          return rateLimitJson(request, "Too many updates. Please wait.", agRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const ownerEmail = String(parsed.data?.ownerEmail || "").trim().toLowerCase();
        const group = String(parsed.data?.group || "").trim().slice(0, 60);
        if (!ownerEmail || ownerEmail.length > 254 || !EMAIL_RE.test(ownerEmail)) {
          return errorJson(request, "Valid ownerEmail is required", 400);
        }
        if (!group) {
          await env.DB.prepare(
            "DELETE FROM share_autogroups WHERE recipient_id = ? AND owner_email = ?",
          )
            .bind(auth.user.id, ownerEmail)
            .run();
        } else {
          const upd = await env.DB.prepare(
            "UPDATE share_autogroups SET group_name = ? WHERE recipient_id = ? AND owner_email = ?",
          )
            .bind(group, auth.user.id, ownerEmail)
            .run();
          if (Number(upd?.meta?.changes ?? 0) === 0) {
            const ins = await env.DB.prepare(
              `INSERT INTO share_autogroups (recipient_id, owner_email, group_name)
               SELECT ?, ?, ?
               WHERE (SELECT COUNT(*) FROM share_autogroups WHERE recipient_id = ?) < ?`,
            )
              .bind(auth.user.id, ownerEmail, group, auth.user.id, MAX_SHARE_AUTOGROUPS)
              .run();
            if (Number(ins?.meta?.changes ?? 0) === 0) {
              return errorJson(request, "Share autogroup limit reached", 413);
            }
          }
        }
        return json(request, { ok: true });
      }

      // Attachments
      const attListMatch = path.match(/^\/api\/notes\/([^/]+)\/attachments$/i);
      if (request.method === "GET" && attListMatch) {
        const noteId = attListMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);
        const perm = await canReadNote(env, noteId, auth.user.id);
        if (!perm.allowed) return errorJson(request, "Forbidden", 403);
        const res = await env.DB.prepare(
          `SELECT id, note_id, user_id, path, name, mime, size_bytes, created_at
           FROM note_attachments
           WHERE note_id = ?
           ORDER BY created_at ASC`,
        )
          .bind(noteId)
          .all();
        return json(request, { attachments: res.results || [] });
      }

      if (request.method === "POST" && attListMatch) {
        const noteId = attListMatch[1];
        if (!UUID_RE.test(noteId)) return errorJson(request, "Invalid note ID", 400);

        const maxUploadBytes = MAX_ATTACHMENT_BYTES + 1024 * 1024;
        const rawLen = request.headers.get("Content-Length");
        const contentLen = rawLen ? Number.parseInt(rawLen, 10) : NaN;
        if (Number.isFinite(contentLen) && contentLen > maxUploadBytes) {
          return errorJson(request, "File exceeds 25 MB limit", 413);
        }

        const upRl = await checkD1RateLimit(env, "att-upload", auth.user.id, 30, 900);
        if (!upRl.allowed) {
          return rateLimitJson(request, "Too many attachment uploads. Please wait.", upRl.retryAfter);
        }

        const perm = await canReadNote(env, noteId, auth.user.id);
        if (!perm.canEdit || !perm.note) {
          return errorJson(request, "You cannot attach files to this note.", 403);
        }
        const noteOwnerId = perm.note.user_id;

        if (!request.body) return errorJson(request, "Missing file payload", 400);
        let streamedBytes = 0;
        let tooLarge = false;
        const limiter = new TransformStream({
          transform(chunk, controller) {
            streamedBytes += chunk.byteLength;
            if (streamedBytes > maxUploadBytes) {
              tooLarge = true;
              controller.error(new Error("PAYLOAD_TOO_LARGE"));
              return;
            }
            controller.enqueue(chunk);
          },
        });

        let form;
        try {
          form = await new Response(request.body.pipeThrough(limiter), {
            headers: request.headers,
          }).formData();
        } catch {
          if (tooLarge) {
            return errorJson(request, "File exceeds 25 MB limit", 413);
          }
          return errorJson(request, "Invalid multipart payload", 400);
        }
        const file = form?.get("file");
        const rawName = String(form?.get("name") || file?.name || "file");
        if (!file || typeof file.stream !== "function") {
          return errorJson(request, "Missing file payload", 400);
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          return errorJson(request, "File exceeds 25 MB limit", 413);
        }

        const noteCountRow = await env.DB.prepare(
          "SELECT COUNT(*) AS cnt FROM note_attachments WHERE note_id = ?",
        )
          .bind(noteId)
          .first();
        if (Number(noteCountRow?.cnt ?? 0) >= MAX_ATTACHMENTS_PER_NOTE) {
          return errorJson(request, `Maximum ${MAX_ATTACHMENTS_PER_NOTE} attachments per note`, 413);
        }

        const userUsageRow = await env.DB.prepare(
          "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM note_attachments WHERE user_id = ?",
        )
          .bind(auth.user.id)
          .first();
        if (Number(userUsageRow?.total_bytes ?? 0) + file.size > MAX_USER_ATTACHMENT_BYTES) {
          return errorJson(request, "Account attachment storage quota exceeded (200 MB)", 413);
        }
        if (noteOwnerId !== auth.user.id) {
          const ownerUsageRow = await env.DB.prepare(
            "SELECT COALESCE(SUM(a.size_bytes), 0) AS total_bytes FROM note_attachments a JOIN notes n ON n.id = a.note_id WHERE n.user_id = ?",
          )
            .bind(noteOwnerId)
            .first();
          if (Number(ownerUsageRow?.total_bytes ?? 0) + file.size > MAX_USER_ATTACHMENT_BYTES) {
            return errorJson(request, "Note owner attachment storage quota exceeded (200 MB)", 413);
          }
        }

        const safeName = sanitizeFileName(rawName);
        const contentType = safeAttachmentMime(file.type, safeName);
        const attId = crypto.randomUUID();
        const attPath = `${auth.user.id}/${noteId}/${attId}-${safeName}`;
        const now = new Date().toISOString();

        await env.ATTACHMENTS_KV.put(`att:${attPath}`, file.stream(), {
          metadata: { mime: contentType, name: safeName },
        });

        try {
          const insertRes = await env.DB.prepare(
            `INSERT INTO note_attachments (id, note_id, user_id, path, name, mime, size_bytes, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?
             WHERE (SELECT COUNT(*) FROM note_attachments WHERE note_id = ?) < ?
               AND (SELECT COALESCE(SUM(size_bytes), 0) FROM note_attachments WHERE user_id = ?) + ? <= ?
               AND (SELECT COALESCE(SUM(a.size_bytes), 0) FROM note_attachments a JOIN notes n ON n.id = a.note_id WHERE n.user_id = ?) + ? <= ?`,
          )
            .bind(
              attId,
              noteId,
              auth.user.id,
              attPath,
              safeName,
              contentType,
              file.size,
              now,
              noteId,
              MAX_ATTACHMENTS_PER_NOTE,
              auth.user.id,
              file.size,
              MAX_USER_ATTACHMENT_BYTES,
              noteOwnerId,
              file.size,
              MAX_USER_ATTACHMENT_BYTES,
            )
            .run();
          if (Number(insertRes?.meta?.changes ?? 0) === 0) {
            try {
              await env.ATTACHMENTS_KV.delete(`att:${attPath}`);
            } catch {
              await env.DB.prepare("INSERT OR IGNORE INTO kv_delete_queue (path, created_at) VALUES (?, ?)")
                .bind(attPath, now)
                .run()
                .catch(() => {});
            }
            return errorJson(request, "Attachment quota exceeded", 413);
          }
        } catch (dbErr) {
          try {
            await env.ATTACHMENTS_KV.delete(`att:${attPath}`);
          } catch {
            await env.DB.prepare("INSERT OR IGNORE INTO kv_delete_queue (path, created_at) VALUES (?, ?)")
              .bind(attPath, now)
              .run()
              .catch(() => {});
          }
          throw dbErr;
        }
        if (Math.random() < 0.05) {
          await drainKvDeleteQueue(env, 10);
        }

        return json(
          request,
          {
            attachment: {
              id: attId,
              note_id: noteId,
              user_id: auth.user.id,
              path: attPath,
              name: safeName,
              mime: contentType,
              size_bytes: file.size,
              created_at: now,
            },
          },
          201,
        );
      }

      const attDelMatch = path.match(/^\/api\/attachments\/([^/]+)$/i);
      if (request.method === "DELETE" && attDelMatch) {
        const attId = attDelMatch[1];
        if (!UUID_RE.test(attId)) return errorJson(request, "Invalid attachment ID", 400);
        const row = await env.DB.prepare(
          `SELECT a.id, a.note_id, a.path, a.user_id, n.user_id AS note_owner_id
           FROM note_attachments a
           JOIN notes n ON n.id = a.note_id
           WHERE a.id = ?`,
        )
          .bind(attId)
          .first();
        if (!row) return errorJson(request, "Attachment not found", 404);
        const isNoteOwner = row.note_owner_id === auth.user.id;
        const isAuthorizedUploader =
          row.user_id === auth.user.id && (await canReadNote(env, row.note_id, auth.user.id)).canEdit;
        if (!isNoteOwner && !isAuthorizedUploader) {
          return errorJson(
            request,
            "Only the attachment uploader (with edit access) or note owner can delete this attachment",
            403,
          );
        }
        const now = new Date().toISOString();
        await env.DB.batch([
          ...enqueueKvDeleteStmts(env, [row.path], now),
          env.DB.prepare("DELETE FROM note_attachments WHERE id = ?").bind(attId),
        ]);
        await drainKvDeleteQueue(env, 10);
        return json(request, { ok: true });
      }

      if (request.method === "POST" && path === "/api/attachments/sign") {
        const signRl = await checkD1RateLimit(env, "att-sign", auth.user.id, 120, 300);
        if (!signRl.allowed) {
          return rateLimitJson(request, "Too many signing requests. Please wait.", signRl.retryAfter);
        }
        const parsed = await readBoundedJson(request, MAX_JSON_SMALL_BYTES);
        if (parsed.status === 413) return errorJson(request, "Payload too large", 413);
        if (parsed.status === 400 || !isPlainObject(parsed.data)) {
          return errorJson(request, "Invalid JSON payload", 400);
        }
        const body = parsed.data;
        const attPath = String(body?.path || "");
        const rawExp = Number(body?.expiresSeconds);
        const expiresSeconds = Number.isFinite(rawExp)
          ? Math.min(3600, Math.max(60, Math.trunc(rawExp)))
          : 3600;
        const rawDl = body?.download;
        const download = rawDl
          ? typeof rawDl === "string" && rawDl !== "1"
            ? sanitizeFileName(rawDl)
            : "1"
          : "";
        const row = await env.DB.prepare("SELECT note_id FROM note_attachments WHERE path = ?")
          .bind(attPath)
          .first();
        if (!row) return errorJson(request, "Attachment not found", 404);
        const perm = await canReadNote(env, row.note_id, auth.user.id);
        if (!perm.allowed) return errorJson(request, "Forbidden", 403);

        const exp = Math.floor(Date.now() / 1000) + expiresSeconds;
        const sig = await signAttachmentUrl(env, auth.user.id, attPath, exp, download);
        const params = new URLSearchParams({
          uid: auth.user.id,
          path: attPath,
          exp: String(exp),
          sig,
        });
        if (download) params.set("download", download);
        return json(request, {
          signedUrl: `${url.origin}/api/attachments/file?${params.toString()}`,
          expiresAt: new Date(exp * 1000).toISOString(),
        });
      }

      return errorJson(request, "Not found", 404);
    } catch (err) {
      console.error("Worker unhandled error:", err);
      return errorJson(request, "Internal server error", 500);
    }
  },
  async scheduled(_event, env) {
    const nowIso = new Date().toISOString();
    const nowEpoch = Math.floor(Date.now() / 1000);
    await drainKvDeleteQueue(env, MAX_KV_DELETE_BATCH).catch((e) =>
      console.warn("scheduled kv drain failed:", e?.message || e),
    );
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(nowIso),
      env.DB.prepare("DELETE FROM password_resets WHERE expires_at <= ?").bind(nowIso),
      env.DB.prepare("DELETE FROM rate_limits WHERE reset_at <= ?").bind(nowEpoch),
    ]).catch((e) => console.warn("scheduled cleanup failed:", e?.message || e));
  },
};
