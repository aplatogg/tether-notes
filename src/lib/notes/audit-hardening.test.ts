// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import worker from "../../../worker/src/index.js";
import { createCloudflareSyncAdapter } from "@/lib/cloudflare/adapter";
import { CloudflareTetherClient } from "@/lib/cloudflare/client";
import { createNotesDatabase } from "@/lib/db/database";
import { NotesRepository } from "@/lib/db/repository";
import {
  createLockSecret,
  decryptLockedBody,
  encryptLockedBody,
} from "@/lib/notes/lock";
import { createDraftNote } from "@/lib/notes/model";
import type { Note } from "@/lib/notes/types";
import { SyncEngine, type SyncAdapter } from "@/lib/sync/engine";

interface MockEnv {
  DB: ReturnType<typeof createD1Mock>["db"];
  ATTACHMENTS_KV: ReturnType<typeof createKvMock>["kv"];
  ATTACH_SIGNING_KEY: string;
  SITE_OWNER_IDS?: string;
  RESEND_API_KEY?: string;
  RESET_EMAIL_FROM?: string;
  APP_ORIGIN?: string;
  queryCount: () => number;
  resetQueryCount: () => void;
  sqlite: DatabaseSync;
  kvStore: Map<string, { value: Uint8Array; metadata?: unknown }>;
}

function createKvMock() {
  const store = new Map<string, { value: Uint8Array; metadata?: unknown }>();
  const kv = {
    async put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array | string, opts?: { metadata?: unknown }) {
      let bytes: Uint8Array;
      if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof Uint8Array) {
        bytes = value;
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else {
        const buf = await new Response(value).arrayBuffer();
        bytes = new Uint8Array(buf);
      }
      store.set(key, { value: bytes, metadata: opts?.metadata });
    },
    async getWithMetadata(key: string) {
      const entry = store.get(key);
      if (!entry) return { value: null, metadata: null };
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(entry.value);
          controller.close();
        },
      });
      return { value: stream, metadata: entry.metadata ?? null };
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
  return { kv, store };
}

function createD1Mock(schemaSql: string) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(schemaSql);
  let queries = 0;

  const prepare = (sql: string) => {
    let bound: unknown[] = [];
    const stmtApi = {
      bind(...args: unknown[]) {
        bound = args;
        return stmtApi;
      },
      async first() {
        queries += 1;
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...(bound as never[]));
        return row === undefined ? null : row;
      },
      async all() {
        queries += 1;
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...(bound as never[]));
        return { results, success: true };
      },
      async run() {
        queries += 1;
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...(bound as never[]));
        return {
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
      _execRaw() {
        queries += 1;
        const trimmed = sql.trim().toUpperCase();
        const stmt = sqlite.prepare(sql);
        if (trimmed.startsWith("SELECT") || trimmed.includes("RETURNING")) {
          const results = stmt.all(...(bound as never[]));
          return { results, success: true, meta: { changes: 0 } };
        }
        const info = stmt.run(...(bound as never[]));
        return {
          results: [],
          success: true,
          meta: { changes: Number(info.changes ?? 0) },
        };
      },
    };
    return stmtApi;
  };

  const db = {
    prepare,
    async batch(statements: Array<ReturnType<typeof prepare>>) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((s) => s._execRaw());
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  };

  return {
    db,
    sqlite,
    queryCount: () => queries,
    resetQueryCount: () => {
      queries = 0;
    },
  };
}

function createWorkerEnv(): MockEnv {
  const schemaPath = resolve(process.cwd(), "worker/schema.sql");
  const schemaSql = readFileSync(schemaPath, "utf8");
  const { db, sqlite, queryCount, resetQueryCount } = createD1Mock(schemaSql);
  const { kv, store } = createKvMock();
  return {
    DB: db,
    ATTACHMENTS_KV: kv,
    ATTACH_SIGNING_KEY: "test-signing-key-32-chars-minimum-ok",
    queryCount,
    resetQueryCount,
    sqlite,
    kvStore: store,
  };
}

async function callWorker(
  env: MockEnv,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const req = new Request(`https://api.tether.test${path}`, init);
  const res: Response = await worker.fetch(req, env);
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json: data };
}

async function signUpUser(env: MockEnv, email: string, password = "Password123!") {
  const res = await callWorker(env, "/api/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(201);
  const session = res.json.session as { access_token: string; user: { id: string; email: string } };
  return session;
}

function createWorkerBackedClient(env: MockEnv, requestLog?: string[]): CloudflareTetherClient {
  const origFetch = globalThis.fetch;
  const patchedFetch: typeof fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.startsWith("https://api.tether.test")) {
      const parsed = new URL(urlStr);
      requestLog?.push(`${init?.method || "GET"} ${parsed.pathname}${parsed.search}`);
      const req = new Request(urlStr, init);
      return worker.fetch(req, env);
    }
    return origFetch(input, init);
  };
  globalThis.fetch = patchedFetch;
  return new CloudflareTetherClient("https://api.tether.test");
}

function makeRemotePayload(note: Note, baseUpdatedAt?: string | null) {
  return {
    id: note.id,
    user_id: note.userId,
    title: note.title,
    body: note.body,
    tags: note.tags,
    is_pinned: note.isPinned,
    is_archived: note.isArchived,
    lock_hash: note.lockHash ?? null,
    reminder_at: note.reminderAt ?? null,
    folder: note.folder ?? "",
    workspace_id: note.workspaceId ?? null,
    deleted_at: note.deletedAt,
    created_at: note.createdAt,
    updated_at: note.updatedAt,
    ...(baseUpdatedAt !== undefined ? { base_updated_at: baseUpdatedAt } : {}),
  };
}

describe("TetherNotes audit remediation (#1, #2, #3, #4, #6)", () => {
  it("#1: digest and pull queries use indexes (no SCAN notes) and return identical note sets", async () => {
    const env = createWorkerEnv();
    const u1 = await signUpUser(env, "owner@example.com");
    const u2 = await signUpUser(env, "other@example.com");

    const digestPlan = env.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id, updated_at FROM notes WHERE user_id = ?1
         UNION
         SELECT n.id, n.updated_at FROM workspace_members wm
         JOIN notes n ON n.workspace_id = wm.workspace_id
         WHERE wm.user_id = ?1`,
      )
      .all(u1.user.id) as Array<{ detail: string }>;
    const pullPlan = env.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT n.* FROM notes n
         WHERE n.id IN (
           SELECT id FROM notes WHERE user_id = ?1
           UNION
           SELECT n2.id FROM workspace_members wm
           JOIN notes n2 ON n2.workspace_id = wm.workspace_id
           WHERE wm.user_id = ?1
         )
         ORDER BY n.updated_at ASC, n.id ASC`,
      )
      .all(u1.user.id) as Array<{ detail: string }>;

    for (const row of [...digestPlan, ...pullPlan]) {
      expect(row.detail).not.toMatch(/\bSCAN\s+(?:notes|n|n2)\b/i);
    }

    const wsRes = await callWorker(env, "/api/workspaces", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${u1.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Shared Team" }),
    });
    const wsId = wsRes.json.id as string;

    const now = "2026-12-20T01:00:00.000Z";
    const personalNote = {
      ...createDraftNote({ userId: u1.user.id, title: "Personal" }),
      createdAt: now,
      updatedAt: now,
    };
    const wsNote = {
      ...createDraftNote({ userId: u1.user.id, title: "Workspace Note" }),
      workspaceId: wsId,
      createdAt: now,
      updatedAt: now,
    };
    const otherNote = {
      ...createDraftNote({ userId: u2.user.id, title: "Other User" }),
      createdAt: now,
      updatedAt: now,
    };

    await callWorker(env, `/api/notes/${personalNote.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(personalNote)),
    });
    await callWorker(env, `/api/notes/${wsNote.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(wsNote)),
    });
    await callWorker(env, `/api/notes/${otherNote.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u2.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(otherNote)),
    });

    const digestRes = await callWorker(env, "/api/notes/digest", {
      headers: { Authorization: `Bearer ${u1.access_token}` },
    });
    const pullRes = await callWorker(env, "/api/notes", {
      headers: { Authorization: `Bearer ${u1.access_token}` },
    });
    const deltaRes = await callWorker(env, `/api/notes?ids=${wsNote.id}`, {
      headers: { Authorization: `Bearer ${u1.access_token}` },
    });

    const digestIds = ((digestRes.json.notes as Array<{ id: string }>) || []).map((n) => n.id).sort();
    const pullIds = ((pullRes.json.ownRows as Array<{ id: string }>) || []).map((n) => n.id).sort();
    const deltaIds = ((deltaRes.json.ownRows as Array<{ id: string }>) || []).map((n) => n.id);

    expect(digestIds).toEqual([personalNote.id, wsNote.id].sort());
    expect(pullIds).toEqual(digestIds);
    expect(deltaIds).toEqual([wsNote.id]);
  });

  it("#2: server enforces base_updated_at conflict (409), skips identical/legacy, and SyncEngine preserves conflict copies + enc:v2 AAD", async () => {
    const env = createWorkerEnv();
    const u1 = await signUpUser(env, "conflict@example.com");
    const t0 = "2026-12-20T10:00:00.000Z";
    const t1 = "2026-12-20T10:01:00.000Z";
    const t2 = "2026-12-20T10:02:00.000Z";
    const t3 = "2026-12-20T10:03:00.000Z";

    const noteId = crypto.randomUUID();
    const baseNote = {
      ...createDraftNote({ userId: u1.user.id, title: "Shared Doc", body: "<p>v0</p>" }),
      id: noteId,
      createdAt: t0,
      updatedAt: t0,
    };
    await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(baseNote, null)),
    });

    // Server advances to T2
    const serverEdit = { ...baseNote, body: "<p>Laptop v2</p>", updatedAt: t2 };
    const okV2 = await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(serverEdit, t0)),
    });
    expect(okV2.status).toBe(200);

    // Stale base_updated_at with different content -> 409 conflict
    const staleDifferent = { ...baseNote, body: "<p>Phone stale</p>", updatedAt: t3 };
    const conflictRes = await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(staleDifferent, t0)),
    });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.json.conflict).toBe(true);

    // Stale base_updated_at with identical content -> 200 idempotent
    const staleSame = { ...serverEdit, updatedAt: t3 };
    const identicalRes = await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(staleSame, t0)),
    });
    expect(identicalRes.status).toBe(200);

    // Legacy client without base_updated_at -> 200 LWW
    const legacyEdit = { ...serverEdit, body: "<p>Legacy Android</p>", updatedAt: t3 };
    const legacyRes = await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(legacyEdit)),
    });
    expect(legacyRes.status).toBe(200);

    // Full SyncEngine conflict test (newer offline edit T3 vs server T2)
    const client = createWorkerBackedClient(env);
    await client.auth.signInWithPassword({ email: "conflict@example.com", password: "Password123!" });
    const adapter = createCloudflareSyncAdapter(client);
    const db = createNotesDatabase(`conflict-db-${crypto.randomUUID()}`, {
      indexedDB: new IDBFactory(),
      IDBKeyRange,
    });
    let clock = t1;
    const repo = new NotesRepository(db, { now: () => clock });
    const engine = new SyncEngine(repo, adapter, u1.user.id, { pollIntervalMs: 0, sleep: async () => undefined });

    // Seed local as synced at t3 (legacyEdit), then server moves ahead without local knowing
    const currentServerRes = await callWorker(env, "/api/notes", {
      headers: { Authorization: `Bearer ${u1.access_token}` },
    });
    const currentServerRow = (currentServerRes.json.ownRows as Array<Record<string, unknown>>)[0];
    const currentServerNote: Note = {
      id: currentServerRow.id as string,
      userId: u1.user.id,
      title: currentServerRow.title as string,
      body: currentServerRow.body as string,
      tags: [],
      isPinned: false,
      isArchived: false,
      lockHash: null,
      reminderAt: null,
      folder: "",
      workspaceId: null,
      deletedAt: null,
      createdAt: currentServerRow.created_at as string,
      updatedAt: currentServerRow.updated_at as string,
      syncStatus: "synced",
    };
    await repo.applyRemoteUpsert(currentServerNote);

    // Another device updates server to T4
    const t4 = "2026-12-20T10:04:00.000Z";
    await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload({ ...currentServerNote, body: "<p>Laptop v4</p>", updatedAt: t4 }, t3)),
    });

    // Offline edit on phone at T5 (newer timestamp, but baseUpdatedAt = t3!)
    clock = "2026-12-20T10:05:00.000Z";
    await repo.localUpsert({ ...currentServerNote, body: "<p>Phone offline paragraph</p>" }, u1.user.id);
    await engine.push();

    const allNotes = await repo.list(u1.user.id);
    const original = allNotes.find((n) => n.id === noteId);
    const conflictCopy = allNotes.find((n) => n.id !== noteId && n.title.includes("(Conflict copy)"));
    expect(original?.body).toBe("<p>Laptop v4</p>");
    expect(conflictCopy?.body).toBe("<p>Phone offline paragraph</p>");
    expect(conflictCopy?.syncStatus).toBe("synced");

    // Locked enc:v2 note conflict preserves original noteId for AAD decryption
    const pin = "SecretPin99!";
    const lockHash = await createLockSecret(pin);
    const lockedId = crypto.randomUUID();
    const encServer = await encryptLockedBody("<p>Server secret</p>", pin, lockHash, lockedId);
    const encPhone = await encryptLockedBody("<p>Phone secret</p>", pin, lockHash, lockedId);
    const lockedServerNote: Note = {
      ...createDraftNote({ userId: u1.user.id, title: "Locked" }),
      id: lockedId,
      lockHash,
      body: encServer,
      createdAt: t0,
      updatedAt: t0,
      syncStatus: "synced",
    };
    await callWorker(env, `/api/notes/${lockedId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(lockedServerNote, null)),
    });
    await repo.applyRemoteUpsert(lockedServerNote);
    await callWorker(env, `/api/notes/${lockedId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(
        makeRemotePayload(
          { ...lockedServerNote, body: await encryptLockedBody("<p>Laptop secret v2</p>", pin, lockHash, lockedId), updatedAt: t2 },
          t0,
        ),
      ),
    });

    clock = "2026-12-20T10:06:00.000Z";
    await repo.localUpsert({ ...lockedServerNote, body: encPhone }, u1.user.id);
    await engine.push();

    const lockedConflicts = await repo.listLockedConflictCopies(lockedId);
    expect(lockedConflicts).toHaveLength(1);
    expect(lockedConflicts[0]?.id).toBe(lockedId);
    const decrypted = await decryptLockedBody(
      lockedConflicts[0]!.body,
      pin,
      lockedConflicts[0]!.lockHash!,
      lockedConflicts[0]!.id,
    );
    expect(decrypted).toBe("<p>Phone secret</p>");
    await db.delete();
  });

  it("#3: autosave uses push() without pulling, delta pull fetches only changed IDs, and pruneRemoteMissing uses full digest IDs", async () => {
    const env = createWorkerEnv();
    const u1 = await signUpUser(env, "delta@example.com");
    const t0 = "2026-12-20T11:00:00.000Z";
    const t1 = "2026-12-20T11:05:00.000Z";

    const seededNotes: Note[] = [];
    for (let i = 0; i < 10; i += 1) {
      const n: Note = {
        ...createDraftNote({ userId: u1.user.id, title: `Note ${i}`, body: `<p>Body ${i}</p>` }),
        createdAt: t0,
        updatedAt: t0,
        syncStatus: "synced",
      };
      seededNotes.push(n);
      await callWorker(env, `/api/notes/${n.id}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify(makeRemotePayload(n, null)),
      });
    }

    const requests: string[] = [];
    const client = createWorkerBackedClient(env, requests);
    await client.auth.signInWithPassword({ email: "delta@example.com", password: "Password123!" });
    const adapter = createCloudflareSyncAdapter(client);
    const db = createNotesDatabase(`delta-db-${crypto.randomUUID()}`, {
      indexedDB: new IDBFactory(),
      IDBKeyRange,
    });
    const repo = new NotesRepository(db, { now: () => t1 });
    const engine = new SyncEngine(repo, adapter, u1.user.id, { pollIntervalMs: 0, sleep: async () => undefined });

    await engine.sync(); // Initial sync
    expect((await repo.list(u1.user.id))).toHaveLength(10);

    // Autosave push() should NOT pull /api/notes or /api/notes/digest
    requests.length = 0;
    await repo.localUpsert({ ...seededNotes[0]!, body: "<p>Edited locally</p>" }, u1.user.id);
    await engine.push();
    expect(requests.some((r) => r.startsWith("GET /api/notes"))).toBe(false);
    expect(requests.filter((r) => r.startsWith("PUT /api/notes/"))).toHaveLength(1);

    // Remote device updates ONLY note[1]
    requests.length = 0;
    await callWorker(env, `/api/notes/${seededNotes[1]!.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(
        makeRemotePayload({ ...seededNotes[1]!, body: "<p>Updated remotely</p>", updatedAt: "2026-12-20T11:10:00.000Z" }, t0),
      ),
    });

    await engine.sync();
    expect(requests).toContain("GET /api/notes/digest");
    expect(requests).toContain(`GET /api/notes?ids=${seededNotes[1]!.id}`);
    expect(requests).not.toContain("GET /api/notes");
    expect((await repo.get(seededNotes[1]!.id))?.body).toBe("<p>Updated remotely</p>");
    // All 10 notes remain intact (pruneRemoteMissing did NOT drop the 9 unchanged notes)
    expect((await repo.list(u1.user.id))).toHaveLength(10);

    // Remote device purges note[9]; delta pull prunes only note[9]
    await callWorker(env, `/api/notes/${seededNotes[9]!.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${u1.access_token}` },
    });
    await engine.sync();
    expect(await repo.get(seededNotes[9]!.id)).toBeUndefined();
    expect((await repo.list(u1.user.id))).toHaveLength(9);
    await db.delete();
  });

  it("#4: D1 query count stays well under 50 when deleting note (25 attachments) or account (35 attachments), and soft-delete rejects non-object JSON with 400", async () => {
    const env = createWorkerEnv();
    const u1 = await signUpUser(env, "attach@example.com", "Password123!");
    const now = "2026-12-20T12:00:00.000Z";

    // Non-object JSON on PATCH /api/notes/:id/soft-delete -> 400
    const noteId = crypto.randomUUID();
    for (const badBody of ["1", '"x"', "[]", "true"]) {
      const badRes = await callWorker(env, `/api/notes/${noteId}/soft-delete`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
        body: badBody,
      });
      expect(badRes.status).toBe(400);
    }

    // Create note with 25 attachments
    const note1 = { ...createDraftNote({ userId: u1.user.id, title: "With 25" }), id: noteId, createdAt: now, updatedAt: now };
    await callWorker(env, `/api/notes/${note1.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(note1)),
    });
    for (let i = 0; i < 25; i += 1) {
      const p = `${u1.user.id}/${note1.id}/att-${i}.txt`;
      env.kvStore.set(`att:${p}`, { value: new Uint8Array([1, 2, 3]) });
      env.sqlite
        .prepare("INSERT INTO note_attachments (id, note_id, user_id, path, name, mime, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(crypto.randomUUID(), note1.id, u1.user.id, p, `att-${i}.txt`, "text/plain", 3, now);
    }

    env.resetQueryCount();
    const delNoteRes = await callWorker(env, `/api/notes/${note1.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${u1.access_token}` },
    });
    expect(delNoteRes.status).toBe(200);
    expect(env.queryCount()).toBeLessThanOrEqual(20);
    expect(env.kvStore.size).toBe(0);

    // Create another note with 35 attachments and delete account
    const note2Id = crypto.randomUUID();
    const note2 = { ...createDraftNote({ userId: u1.user.id, title: "With 35" }), id: note2Id, createdAt: now, updatedAt: now };
    await callWorker(env, `/api/notes/${note2.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(note2)),
    });
    for (let i = 0; i < 35; i += 1) {
      const p = `${u1.user.id}/${note2.id}/att-${i}.txt`;
      env.kvStore.set(`att:${p}`, { value: new Uint8Array([4, 5]) });
      env.sqlite
        .prepare("INSERT INTO note_attachments (id, note_id, user_id, path, name, mime, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(crypto.randomUUID(), note2.id, u1.user.id, p, `att-${i}.txt`, "text/plain", 2, now);
    }

    env.resetQueryCount();
    const delAcctRes = await callWorker(env, "/api/auth/account", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "Password123!" }),
    });
    expect(delAcctRes.status).toBe(200);
    expect(env.queryCount()).toBeLessThanOrEqual(20);
  });

  it("#6: POST /api/auth/change-password validates input, rotates session, invalidates old tokens, and updates login password", async () => {
    const env = createWorkerEnv();
    const s1 = await signUpUser(env, "pwuser@example.com", "OldPassword1!");

    const wrongRes = await callWorker(env, "/api/auth/change-password", {
      method: "POST",
      headers: { Authorization: `Bearer ${s1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: "WrongPassword!", newPassword: "NewPassword1!" }),
    });
    expect(wrongRes.status).toBe(403);

    const wrongDelRes = await callWorker(env, "/api/auth/account", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${s1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "WrongPassword!" }),
    });
    expect(wrongDelRes.status).toBe(403);

    // Client auth.changePassword with wrong password must NOT sign out the active session
    const client = createWorkerBackedClient(env);
    await client.auth.signInWithPassword({ email: "pwuser@example.com", password: "OldPassword1!" });
    const clientWrong = await client.auth.changePassword({
      currentPassword: "WrongPassword!",
      newPassword: "NewPassword1!",
    });
    expect(clientWrong.error).not.toBeNull();
    const stillSignedIn = await client.auth.getSession();
    expect(stillSignedIn.data.session?.user.email).toBe("pwuser@example.com");

    const shortRes = await callWorker(env, "/api/auth/change-password", {
      method: "POST",
      headers: { Authorization: `Bearer ${s1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: "OldPassword1!", newPassword: "short" }),
    });
    expect(shortRes.status).toBe(400);

    const okRes = await callWorker(env, "/api/auth/change-password", {
      method: "POST",
      headers: { Authorization: `Bearer ${s1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: "OldPassword1!", newPassword: "NewPassword1!" }),
    });
    expect(okRes.status).toBe(200);
    const newSession = okRes.json.session as { access_token: string };
    expect(newSession.access_token).not.toBe(s1.access_token);

    // Old token invalidated
    const oldMe = await callWorker(env, "/api/auth/me", {
      headers: { Authorization: `Bearer ${s1.access_token}` },
    });
    expect(oldMe.status).toBe(401);

    // New token works
    const newMe = await callWorker(env, "/api/auth/me", {
      headers: { Authorization: `Bearer ${newSession.access_token}` },
    });
    expect(newMe.status).toBe(200);

    // Sign in with new password succeeds; old password fails
    const oldLogin = await callWorker(env, "/api/auth/signin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "pwuser@example.com", password: "OldPassword1!" }),
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await callWorker(env, "/api/auth/signin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "pwuser@example.com", password: "NewPassword1!" }),
    });
    expect(newLogin.status).toBe(200);
  });

  it("Regressions #1, #3, #4: in-flight typing creates 0 false conflicts, dropped PUT response recovers via last_op_id, and pure delete yields to server edit", async () => {
    const env = createWorkerEnv();
    const u1 = await signUpUser(env, "inflight@example.com");
    const t0 = "2026-12-20T14:00:00.000Z";

    // Seed an existing synced note
    const existingId = crypto.randomUUID();
    const seeded: Note = {
      ...createDraftNote({ userId: u1.user.id, title: "Existing", body: "<p>v0</p>" }),
      id: existingId,
      createdAt: t0,
      updatedAt: t0,
      syncStatus: "synced",
    };
    await callWorker(env, `/api/notes/${existingId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(seeded, null)),
    });

    // Wrap fetch to simulate 1) delayed in-flight PUT, 2) dropped response after server applied
    let delayFirstPut = false;
    let releaseFirstPut!: () => void;
    let firstPutEntered!: () => void;
    let dropNextPutResponse = false;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith("https://api.tether.test")) {
        const req = new Request(urlStr, init);
        const method = req.method;
        if (method === "PUT" && delayFirstPut) {
          delayFirstPut = false;
          firstPutEntered();
          await new Promise<void>((resolve) => {
            releaseFirstPut = resolve;
          });
          return worker.fetch(req, env);
        }
        if (method === "PUT" && dropNextPutResponse) {
          dropNextPutResponse = false;
          await worker.fetch(req, env); // server applied it, but network drops response
          throw new Error("Simulated network drop after server write");
        }
        return worker.fetch(req, env);
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const client = new CloudflareTetherClient("https://api.tether.test");
    await client.auth.signInWithPassword({ email: "inflight@example.com", password: "Password123!" });
    const adapter = createCloudflareSyncAdapter(client);
    const db = createNotesDatabase(`regression-db-${crypto.randomUUID()}`, {
      indexedDB: new IDBFactory(),
      IDBKeyRange,
    });
    let clockMs = Date.parse("2026-12-20T14:01:00.000Z");
    const repo = new NotesRepository(db, { now: () => new Date((clockMs += 1000)).toISOString() });
    await repo.applyRemoteUpsert(seeded);
    const engine = new SyncEngine(repo, adapter, u1.user.id, {
      pollIntervalMs: 0,
      maxAttempts: 1,
      sleep: async () => undefined,
    });

    // #1a: Existing note edited twice while first PUT is in flight
    delayFirstPut = true;
    const putEnteredPromise = new Promise<void>((resolve) => {
      firstPutEntered = resolve;
    });
    await repo.localUpsert({ ...seeded, body: "<p>v1</p>" }, u1.user.id);
    const push1 = engine.push();
    await putEnteredPromise;
    await repo.localUpsert({ ...seeded, body: "<p>v2</p>" }, u1.user.id);
    await repo.localUpsert({ ...seeded, body: "<p>v3</p>" }, u1.user.id);
    const push2 = engine.push();
    releaseFirstPut();
    await Promise.all([push1, push2]);

    const afterExisting = await repo.list(u1.user.id);
    expect(afterExisting.filter((n) => n.title.includes("(Conflict copy)"))).toHaveLength(0);
    expect(afterExisting.find((n) => n.id === existingId)?.body).toBe("<p>v3</p>");
    expect(afterExisting.find((n) => n.id === existingId)?.syncStatus).toBe("synced");

    // #1b: Brand-new note (baseUpdatedAt: null) edited while first PUT is in flight
    const newId = crypto.randomUUID();
    const brandNew: Note = {
      ...createDraftNote({ userId: u1.user.id, title: "Brand New", body: "<p>new v1</p>" }),
      id: newId,
      createdAt: "2026-12-20T14:02:00.000Z",
      updatedAt: "2026-12-20T14:02:00.000Z",
    };
    delayFirstPut = true;
    const newPutEntered = new Promise<void>((resolve) => {
      firstPutEntered = resolve;
    });
    await repo.localUpsert(brandNew, u1.user.id);
    const newPush1 = engine.push();
    await newPutEntered;
    await repo.localUpsert({ ...brandNew, body: "<p>new v2</p>" }, u1.user.id);
    const newPush2 = engine.push();
    releaseFirstPut();
    await Promise.all([newPush1, newPush2]);

    const afterNew = await repo.list(u1.user.id);
    expect(afterNew.filter((n) => n.title.includes("(Conflict copy)"))).toHaveLength(0);
    expect(afterNew.find((n) => n.id === newId)?.body).toBe("<p>new v2</p>");
    expect(afterNew.find((n) => n.id === newId)?.syncStatus).toBe("synced");

    // #3: Dropped PUT response + continued typing -> recognized via last_op_id
    dropNextPutResponse = true;
    const savedNew = afterNew.find((n) => n.id === newId)!;
    await repo.localUpsert({ ...savedNew, body: "<p>v3 lost response</p>" }, u1.user.id);
    await engine.push(); // fails with simulated network drop after server applied
    expect(engine.getState().phase).toBe("error");

    await repo.localUpsert({ ...savedNew, body: "<p>v4 after drop</p>" }, u1.user.id);
    await engine.push();
    const afterDrop = await repo.list(u1.user.id);
    expect(afterDrop.filter((n) => n.title.includes("(Conflict copy)"))).toHaveLength(0);
    expect(afterDrop.find((n) => n.id === newId)?.body).toBe("<p>v4 after drop</p>");
    expect(afterDrop.find((n) => n.id === newId)?.syncStatus).toBe("synced");

    // #4: Laptop edits note, Phone only soft-deletes stale version -> server keeps Laptop edit, 0 conflict copies
    const currentRes = await callWorker(env, `/api/notes?ids=${existingId}`, {
      headers: { Authorization: `Bearer ${u1.access_token}` },
    });
    const serverExistingRow = (currentRes.json.ownRows as Array<Record<string, unknown>>)[0]!;
    const laptopEdited: Note = {
      id: existingId,
      userId: u1.user.id,
      title: serverExistingRow.title as string,
      body: "<p>Laptop edited after sync</p>",
      tags: [],
      isPinned: false,
      isArchived: false,
      lockHash: null,
      reminderAt: null,
      folder: "",
      workspaceId: null,
      deletedAt: null,
      createdAt: serverExistingRow.created_at as string,
      updatedAt: "2026-12-20T14:50:00.000Z",
      syncStatus: "synced",
    };
    await callWorker(env, `/api/notes/${existingId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(laptopEdited, serverExistingRow.updated_at as string)),
    });

    // Phone (still at v3) soft-deletes without changing content
    await repo.localSoftDelete(existingId, u1.user.id);
    await engine.push();

    const afterDeleteConflict = await repo.list(u1.user.id);
    expect(afterDeleteConflict.filter((n) => n.title.includes("(Conflict copy)"))).toHaveLength(0);
    const resolvedExisting = afterDeleteConflict.find((n) => n.id === existingId);
    expect(resolvedExisting?.body).toBe("<p>Laptop edited after sync</p>");
    expect(resolvedExisting?.deletedAt).toBeNull();

    await db.delete();
  });

  it("Audit dddd059 #1 & #4: editedFrom preserves both devices' edits during continuous typing, and in-flight digest does not delete newly created notes", async () => {
    const env = createWorkerEnv();
    const u1 = await signUpUser(env, "twodevice@example.com");
    const t0 = "2026-12-23T05:00:00.000Z";
    const t1 = "2026-12-23T05:01:00.000Z";
    const noteId = crypto.randomUUID();

    const baseNote: Note = {
      ...createDraftNote({ userId: u1.user.id, title: "Shared Note", body: "<p>Base</p>" }),
      id: noteId,
      createdAt: t0,
      updatedAt: t0,
      syncStatus: "synced",
    };
    await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(baseNote, null)),
    });

    const client = createWorkerBackedClient(env);
    await client.auth.signInWithPassword({ email: "twodevice@example.com", password: "Password123!" });
    const adapter = createCloudflareSyncAdapter(client);
    const db = createNotesDatabase(`dddd059-db-${crypto.randomUUID()}`, {
      indexedDB: new IDBFactory(),
      IDBKeyRange,
    });
    let clockMs = Date.parse("2026-12-23T05:02:00.000Z");
    const repo = new NotesRepository(db, { now: () => new Date((clockMs += 1000)).toISOString() });
    const engine = new SyncEngine(repo, adapter, u1.user.id, {
      pollIntervalMs: 0,
      maxAttempts: 1,
      sleep: async () => undefined,
    });
    await repo.applyRemoteUpsert(baseNote);

    // Device B edits note on server to T1, and Device A's IndexedDB receives T1 via polling
    const deviceBNote: Note = {
      ...baseNote,
      body: "<p>Device B edit</p>",
      updatedAt: t1,
    };
    await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(deviceBNote, t0)),
    });
    await repo.mergeRemote(deviceBNote);

    // Device A's editor had candidate from T0 and user kept typing without pause -> passes editedFrom = t0
    await repo.localUpsert(
      { ...baseNote, body: "<p>Device A continuous typing</p>" },
      u1.user.id,
      t0,
    );
    await engine.push();

    const allAfter = await repo.list(u1.user.id);
    const mainNote = allAfter.find((n) => n.id === noteId);
    const conflictCopy = allAfter.find((n) => n.id !== noteId && n.title.includes("(Conflict copy)"));
    expect(mainNote?.body).toBe("<p>Device B edit</p>");
    expect(conflictCopy?.body).toBe("<p>Device A continuous typing</p>");
    expect(conflictCopy?.syncStatus).toBe("synced");
    await db.delete();

    // #4: Note created & pushed while /api/notes/digest is in flight must NOT be deleted locally
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let pollCallback: (() => void) | null = null;
    globalThis.setInterval = ((fn: () => void) => {
      pollCallback = fn;
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = (() => undefined) as typeof clearInterval;

    try {
      const n1: Note = {
        ...createDraftNote({ userId: u1.user.id, title: "N1", body: "<p>1</p>" }),
        createdAt: t0,
        updatedAt: t0,
        syncStatus: "synced",
      };
      const n2: Note = {
        ...createDraftNote({ userId: u1.user.id, title: "N2", body: "<p>2</p>" }),
        createdAt: t1,
        updatedAt: t1,
        syncStatus: "synced",
      };

      let holdDigest = false;
      let digestEntered!: () => void;
      let releaseDigest!: () => void;
      let digestCallCount = 0;

      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input, init) => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.endsWith("/api/notes/digest")) {
          digestCallCount += 1;
          if (holdDigest) {
            holdDigest = false;
            digestEntered();
            await new Promise<void>((resolve) => {
              releaseDigest = resolve;
            });
            return new Response(
              JSON.stringify({
                notes: [{ id: n1.id, updated_at: n1.updatedAt }],
                wsHash: "ws1",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          // Initial or post-delete digest
          const list =
            digestCallCount <= 1
              ? [{ id: n1.id, updated_at: n1.updatedAt }]
              : [{ id: n2.id, updated_at: n2.updatedAt }];
          return new Response(JSON.stringify({ notes: list, wsHash: "ws1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (urlStr.endsWith("/api/notes")) {
          return new Response(
            JSON.stringify({
              ownRows: [makeRemotePayload(n1)],
              grantedRows: [],
              shareMeta: { owners: [], groups: [] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (urlStr.includes(`/api/notes/${n2.id}`) && init?.method === "PUT") {
          return new Response(JSON.stringify({ note: makeRemotePayload(n2) }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      const raceClient = new CloudflareTetherClient("https://api.tether.test");
      raceClient.request = (async <T,>(path: string, init: RequestInit = {}) => {
        const res = await globalThis.fetch(`https://api.tether.test${path}`, init);
        return (await res.json()) as T;
      }) as typeof raceClient.request;

      const raceAdapter = createCloudflareSyncAdapter(raceClient);
      await raceAdapter.pull(u1.user.id);
      const onRemoteDelete = vi.fn();
      const stop = await raceAdapter.subscribe?.(
        u1.user.id,
        vi.fn(),
        vi.fn(),
        onRemoteDelete,
      );

      // Start poll while digest is in flight
      holdDigest = true;
      const digestInFlight = new Promise<void>((resolve) => {
        digestEntered = resolve;
      });
      (pollCallback as (() => void) | null)?.();
      await digestInFlight;

      // Create & upsert n2 while digest is still in flight
      await raceAdapter.upsert(n2);
      releaseDigest();
      await new Promise((resolve) => setTimeout(resolve, 10));

      // n2 must NOT be deleted!
      expect(onRemoteDelete).not.toHaveBeenCalledWith(n2.id);

      // Next poll where n1 is absent (and n1 WAS in knownBefore) -> n1 IS deleted
      (pollCallback as (() => void) | null)?.();
      await vi.waitFor(() => expect(onRemoteDelete).toHaveBeenCalledWith(n1.id));
      await stop?.();
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  it("Audit 53842cb #2: note written by another tab or /mini to shared IndexedDB appears in lastPull after sync()", async () => {
    const env = createWorkerEnv();
    const u1 = await signUpUser(env, "crosstab@example.com");
    const t0 = "2026-12-23T06:00:00.000Z";
    const t1 = "2026-12-23T06:01:00.000Z";

    const note1: Note = {
      ...createDraftNote({ userId: u1.user.id, title: "Tab A Note", body: "<p>one</p>" }),
      createdAt: t0,
      updatedAt: t0,
      syncStatus: "synced",
    };
    await callWorker(env, `/api/notes/${note1.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(note1, null)),
    });

    const client = createWorkerBackedClient(env);
    await client.auth.signInWithPassword({ email: "crosstab@example.com", password: "Password123!" });
    const adapter = createCloudflareSyncAdapter(client);
    const db = createNotesDatabase(`crosstab-db-${crypto.randomUUID()}`, {
      indexedDB: new IDBFactory(),
      IDBKeyRange,
    });
    const repo = new NotesRepository(db, { now: () => t1 });
    const engine = new SyncEngine(repo, adapter, u1.user.id, {
      pollIntervalMs: 0,
      sleep: async () => undefined,
    });

    // Initial sync in main window (Tab A)
    await engine.sync();
    expect(engine.getLastPull()?.map((n) => n.id)).toEqual([note1.id]);

    // /mini (Tab B) creates note2 on server AND writes it to the shared IndexedDB
    const note2: Note = {
      ...createDraftNote({ userId: u1.user.id, title: "Mini Created", body: "from mini" }),
      createdAt: t1,
      updatedAt: t1,
      syncStatus: "synced",
    };
    await callWorker(env, `/api/notes/${note2.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${u1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify(makeRemotePayload(note2, null)),
    });
    await repo.applyRemoteUpsert(note2);

    // Tab A focuses and runs sync() -> pullDelta returns 0 changed remote rows,
    // but seeding from shared IndexedDB must include note2 in getLastPull()!
    await engine.sync();
    const ids = engine.getLastPull()?.map((n) => n.id) ?? [];
    expect(ids).toContain(note1.id);
    expect(ids).toContain(note2.id);
    await db.delete();
  });

  it("Site owner: directly adds registered members without invite, supports multiple owners, rejects unregistered/foreign workspaces, and leaves normal users on invite flow", async () => {
    const env = createWorkerEnv();
    const owner1 = await signUpUser(env, "siteowner1@example.com");
    const owner2 = await signUpUser(env, "siteowner2@example.com");
    const regularUser = await signUpUser(env, "regular@example.com");
    const memberUser = await signUpUser(env, "member@example.com");

    const createWs = async (token: string, name: string) => {
      const res = await callWorker(env, "/api/workspaces", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      expect(res.status).toBe(201);
      return res.json.id as string;
    };

    const wsOwner1 = await createWs(owner1.access_token, "Owner1 WS");
    const wsOwner2 = await createWs(owner2.access_token, "Owner2 WS");
    const wsRegular = await createWs(regularUser.access_token, "Regular WS");

    // 6. Empty SITE_OWNER_IDS -> all accounts use normal invite flow
    env.SITE_OWNER_IDS = "";
    const normalInvRes = await callWorker(env, `/api/workspaces/${wsOwner1}/invites`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: memberUser.user.email }),
    });
    expect(normalInvRes.status).toBe(200);
    expect(normalInvRes.json.added).toBeUndefined();
    const pendingBefore = env.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_invites WHERE workspace_id = ?")
      .get(wsOwner1) as { cnt: number };
    expect(pendingBefore.cnt).toBe(1);

    // 1. Two IDs in SITE_OWNER_IDS -> both can add directly, 0 invites remaining
    env.SITE_OWNER_IDS = ` ${owner1.user.id} , ${owner2.user.id} `;
    const add1 = await callWorker(env, `/api/workspaces/${wsOwner1}/invites`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: memberUser.user.email }),
    });
    expect(add1.status).toBe(200);
    expect(add1.json).toEqual({ ok: true, added: true });
    const invLeft1 = env.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_invites WHERE workspace_id = ?")
      .get(wsOwner1) as { cnt: number };
    expect(invLeft1.cnt).toBe(0);

    const add2 = await callWorker(env, `/api/workspaces/${wsOwner2}/invites`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner2.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: memberUser.user.email }),
    });
    expect(add2.status).toBe(200);
    expect(add2.json).toEqual({ ok: true, added: true });

    // 2. Unregistered email -> 404
    const notFound = await callWorker(env, `/api/workspaces/${wsOwner1}/invites`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.com" }),
    });
    expect(notFound.status).toBe(404);

    // 3. Adding same member twice -> still single membership row
    const addDup = await callWorker(env, `/api/workspaces/${wsOwner1}/invites`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: memberUser.user.email }),
    });
    expect(addDup.status).toBe(200);
    expect(addDup.json).toEqual({ ok: true, added: true });
    const memberCount = env.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_members WHERE workspace_id = ? AND user_id = ?")
      .get(wsOwner1, memberUser.user.id) as { cnt: number };
    expect(memberCount.cnt).toBe(1);

    // 4. Regular user -> still creates invite (does not add directly)
    const regInv = await callWorker(env, `/api/workspaces/${wsRegular}/invites`, {
      method: "POST",
      headers: { Authorization: `Bearer ${regularUser.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: memberUser.user.email }),
    });
    expect(regInv.status).toBe(200);
    expect(regInv.json).toEqual({ ok: true });
    const regMemberCount = env.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_members WHERE workspace_id = ? AND user_id = ?")
      .get(wsRegular, memberUser.user.id) as { cnt: number };
    expect(regMemberCount.cnt).toBe(0);

    // 5. Site owner on another user's workspace -> 403
    const foreignRes = await callWorker(env, `/api/workspaces/${wsRegular}/invites`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: memberUser.user.email }),
    });
    expect(foreignRes.status).toBe(403);
  });

  it("Password reset: self-service forgot/reset via Resend + Site Owner instant reset + is_site_owner flag", async () => {
    const env = createWorkerEnv();
    const owner = await signUpUser(env, "pw-owner@example.com", "OwnerPass1!");
    const target = await signUpUser(env, "pw-target@example.com", "InitialPass1!");
    env.SITE_OWNER_IDS = owner.user.id;

    // 1. is_site_owner flag on /api/auth/me
    const ownerMe = await callWorker(env, "/api/auth/me", {
      headers: { Authorization: `Bearer ${owner.access_token}` },
    });
    expect((ownerMe.json.user as { is_site_owner?: boolean }).is_site_owner).toBe(true);

    const targetMe = await callWorker(env, "/api/auth/me", {
      headers: { Authorization: `Bearer ${target.access_token}` },
    });
    expect((targetMe.json.user as { is_site_owner?: boolean }).is_site_owner).toBe(false);

    // 2. Self-service forgot-password without RESEND_API_KEY -> 503
    const noResend = await callWorker(env, "/api/auth/forgot-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: target.user.email }),
    });
    expect(noResend.status).toBe(503);

    // 3. Self-service forgot-password with RESEND_API_KEY + mocked Resend
    env.RESEND_API_KEY = "re_test_123456";
    const sentEmails: Array<{ to: string[]; text: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr === "https://api.resend.com/emails") {
        const body = JSON.parse(String(init?.body || "{}")) as { to: string[]; text: string };
        sentEmails.push(body);
        return new Response(JSON.stringify({ id: "email_1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      // Unknown email -> 200, 0 emails sent
      const unknownForgot = await callWorker(env, "/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "nobody@example.com" }),
      });
      expect(unknownForgot.status).toBe(200);
      expect(sentEmails).toHaveLength(0);

      // Registered email -> 200, 1 email sent with ?reset=<token>
      const okForgot = await callWorker(env, "/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: target.user.email }),
      });
      expect(okForgot.status).toBe(200);
      expect(sentEmails).toHaveLength(1);
      const tokenMatch = sentEmails[0]!.text.match(/\?reset=([a-f0-9]{48})/);
      expect(tokenMatch?.[1]).toBeDefined();
      const rawToken = tokenMatch![1]!;

      // Token stored hashed in D1 (raw token must NOT appear)
      const storedRows = env.sqlite
        .prepare("SELECT token_hash, used_at FROM password_resets WHERE user_id = ?")
        .all(target.user.id) as Array<{ token_hash: string; used_at: string | null }>;
      expect(storedRows).toHaveLength(1);
      expect(storedRows[0]!.token_hash).not.toBe(rawToken);

      // Reset password using rawToken -> 200, revokes old session, new password signs in
      const resetRes = await callWorker(env, "/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: rawToken, newPassword: "ResetUserPass2!" }),
      });
      expect(resetRes.status).toBe(200);

      const revokedMe = await callWorker(env, "/api/auth/me", {
        headers: { Authorization: `Bearer ${target.access_token}` },
      });
      expect(revokedMe.status).toBe(401);

      // Reusing same token -> 400
      const reuseRes = await callWorker(env, "/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: rawToken, newPassword: "AnotherPass3!" }),
      });
      expect(reuseRes.status).toBe(400);

      const loginNew = await callWorker(env, "/api/auth/signin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: target.user.email, password: "ResetUserPass2!" }),
      });
      expect(loginNew.status).toBe(200);
      const targetToken2 = (loginNew.json.session as { access_token: string }).access_token;

      // 4. Site Owner instant reset (/api/admin/reset-password)
      const nonOwnerRes = await callWorker(env, "/api/admin/reset-password", {
        method: "POST",
        headers: { Authorization: `Bearer ${targetToken2}`, "Content-Type": "application/json" },
        body: JSON.stringify({ email: owner.user.email, newPassword: "HackedPass9!" }),
      });
      expect(nonOwnerRes.status).toBe(403);

      const missingUserRes = await callWorker(env, "/api/admin/reset-password", {
        method: "POST",
        headers: { Authorization: `Bearer ${owner.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ email: "missing@example.com", newPassword: "AdminSetPass9!", currentPassword: "OwnerPass1!" }),
      });
      expect(missingUserRes.status).toBe(404);

      const adminResetOk = await callWorker(env, "/api/admin/reset-password", {
        method: "POST",
        headers: { Authorization: `Bearer ${owner.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ email: target.user.email, newPassword: "AdminSetPass9!", currentPassword: "OwnerPass1!" }),
      });
      expect(adminResetOk.status).toBe(200);

      const revoked2 = await callWorker(env, "/api/auth/me", {
        headers: { Authorization: `Bearer ${targetToken2}` },
      });
      expect(revoked2.status).toBe(401);

      const loginAdminSet = await callWorker(env, "/api/auth/signin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: target.user.email, password: "AdminSetPass9!" }),
      });
      expect(loginAdminSet.status).toBe(200);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("Site Owner Manage Users: list, create, revoke sessions, delete + access guards", async () => {
    const env = createWorkerEnv();
    const owner1 = await signUpUser(env, "mu-owner1@example.com", "OwnerOne1!");
    const owner2 = await signUpUser(env, "mu-owner2@example.com", "OwnerTwo2!");
    const regular = await signUpUser(env, "mu-regular@example.com", "RegularOne1!");
    env.SITE_OWNER_IDS = `${owner1.user.id},${owner2.user.id}`;

    // Create a note and workspace for regular user so counts are non-zero
    const wsRes = await callWorker(env, "/api/workspaces", {
      method: "POST",
      headers: { Authorization: `Bearer ${regular.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Regular WS" }),
    });
    expect(wsRes.status).toBe(201);

    const noteId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${regular.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: noteId,
        user_id: regular.user.id,
        title: "Reg note",
        body: "<p>hello</p>",
        tags: [],
        is_pinned: false,
        is_archived: false,
        lock_hash: null,
        reminder_at: null,
        folder: "",
        workspace_id: null,
        deleted_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      }),
    });

    // 1. Non-owner gets 403 on all /api/admin/users endpoints
    const listForbidden = await callWorker(env, "/api/admin/users", {
      headers: { Authorization: `Bearer ${regular.access_token}` },
    });
    expect(listForbidden.status).toBe(403);

    const createForbidden = await callWorker(env, "/api/admin/users", {
      method: "POST",
      headers: { Authorization: `Bearer ${regular.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "x@example.com", password: "Password1!" }),
    });
    expect(createForbidden.status).toBe(403);

    const revokeForbidden = await callWorker(env, `/api/admin/users/${owner1.user.id}/revoke-sessions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${regular.access_token}` },
    });
    expect(revokeForbidden.status).toBe(403);

    const delForbidden = await callWorker(env, `/api/admin/users/${owner1.user.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${regular.access_token}` },
    });
    expect(delForbidden.status).toBe(403);

    // 2. GET /api/admin/users returns all users with counts and is_site_owner flags
    const listOk = await callWorker(env, "/api/admin/users", {
      headers: { Authorization: `Bearer ${owner1.access_token}` },
    });
    expect(listOk.status).toBe(200);
    const listed = listOk.json.users as Array<{
      id: string;
      email: string;
      note_count: number;
      workspace_count: number;
      active_sessions: number;
      is_site_owner: boolean;
    }>;
    expect(listed.length).toBe(3);
    const regEntry = listed.find((u) => u.id === regular.user.id);
    expect(regEntry?.note_count).toBe(1);
    expect(regEntry?.workspace_count).toBe(1);
    expect(regEntry?.active_sessions).toBeGreaterThanOrEqual(1);
    expect(regEntry?.is_site_owner).toBe(false);
    expect(listed.find((u) => u.id === owner1.user.id)?.is_site_owner).toBe(true);

    // 3. POST /api/admin/users: validation, duplicate 409, and 201 create + signin
    const badCreate = await callWorker(env, "/api/admin/users", {
      method: "POST",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "not-an-email", password: "short" }),
    });
    expect(badCreate.status).toBe(400);

    const dupCreate = await callWorker(env, "/api/admin/users", {
      method: "POST",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: regular.user.email, password: "Password123!" }),
    });
    expect(dupCreate.status).toBe(409);

    const created = await callWorker(env, "/api/admin/users", {
      method: "POST",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "mu-created@example.com", password: "CreatedPass1!" }),
    });
    expect(created.status).toBe(201);
    const createdUser = created.json.user as { id: string; email: string; is_site_owner: boolean };
    expect(createdUser.email).toBe("mu-created@example.com");
    expect(createdUser.is_site_owner).toBe(false);

    const createdSignin = await callWorker(env, "/api/auth/signin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "mu-created@example.com", password: "CreatedPass1!" }),
    });
    expect(createdSignin.status).toBe(200);

    // 4. POST /api/admin/users/:id/revoke-sessions
    const revokeMissing = await callWorker(
      env,
      `/api/admin/users/${crypto.randomUUID()}/revoke-sessions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${owner1.access_token}` },
      },
    );
    expect(revokeMissing.status).toBe(404);

    const revokeReg = await callWorker(
      env,
      `/api/admin/users/${regular.user.id}/revoke-sessions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${owner1.access_token}` },
      },
    );
    expect(revokeReg.status).toBe(200);
    expect((revokeReg.json as { revoked: number }).revoked).toBeGreaterThanOrEqual(1);

    const regMeAfter = await callWorker(env, "/api/auth/me", {
      headers: { Authorization: `Bearer ${regular.access_token}` },
    });
    expect(regMeAfter.status).toBe(401);

    // Owner revoking own sessions keeps current token valid
    const revokeSelf = await callWorker(
      env,
      `/api/admin/users/${owner1.user.id}/revoke-sessions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${owner1.access_token}` },
      },
    );
    expect(revokeSelf.status).toBe(200);
    const ownerMeStillOk = await callWorker(env, "/api/auth/me", {
      headers: { Authorization: `Bearer ${owner1.access_token}` },
    });
    expect(ownerMeStillOk.status).toBe(200);

    // 5. DELETE /api/admin/users/:id: blocks self (400) & other owner (403), deletes regular user (200)
    const delSelf = await callWorker(env, `/api/admin/users/${owner1.user.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: "OwnerOne1!" }),
    });
    expect(delSelf.status).toBe(400);

    const delOtherOwner = await callWorker(env, `/api/admin/users/${owner2.user.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: "OwnerOne1!" }),
    });
    expect(delOtherOwner.status).toBe(403);

    const delReg = await callWorker(env, `/api/admin/users/${regular.user.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${owner1.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: "OwnerOne1!" }),
    });
    expect(delReg.status).toBe(200);

    const regExists = env.sqlite
      .prepare("SELECT id FROM users WHERE id = ?")
      .get(regular.user.id);
    expect(regExists).toBeUndefined();
  });

  it("Full audit regressions: ?ids cap 90, step-up & owner reset guard, same-ms 409, lock_hash '', security headers, and rescue 409", async () => {
    const env = createWorkerEnv();
    const owner = await signUpUser(env, "fa-owner@example.com", "FaOwner1!");
    const otherOwner = await signUpUser(env, "fa-owner2@example.com", "FaOwner2!");
    const regular = await signUpUser(env, "fa-user@example.com", "FaUser1!");
    env.SITE_OWNER_IDS = `${owner.user.id},${otherOwner.user.id}`;

    // Security headers on json()
    const meRes = await worker.fetch(
      new Request("https://tether-api.example/api/auth/me", {
        headers: { Authorization: `Bearer ${owner.access_token}` },
      }),
      env as unknown as Parameters<typeof worker.fetch>[1],
    );
    expect(meRes.headers.get("Cache-Control")).toBe("no-store");
    expect(meRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // GET /api/notes?ids= rejects 91 IDs with 400 and succeeds with 90 IDs (staying under D1 100-param limit)
    const ids91 = Array.from({ length: 91 }, () => crypto.randomUUID()).join(",");
    const res91 = await callWorker(env, `/api/notes?ids=${ids91}`, {
      headers: { Authorization: `Bearer ${regular.access_token}` },
    });
    expect(res91.status).toBe(400);

    const ids90 = Array.from({ length: 90 }, () => crypto.randomUUID()).join(",");
    const res90 = await callWorker(env, `/api/notes?ids=${ids90}`, {
      headers: { Authorization: `Bearer ${regular.access_token}` },
    });
    expect(res90.status).toBe(200);

    // Site owner step-up & target owner protection
    const wrongStepUp = await callWorker(env, "/api/admin/reset-password", {
      method: "POST",
      headers: { Authorization: `Bearer ${owner.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: regular.user.email, newPassword: "NewPass9!", currentPassword: "Wrong!" }),
    });
    expect(wrongStepUp.status).toBe(403);

    const resetOwnerTarget = await callWorker(env, "/api/admin/reset-password", {
      method: "POST",
      headers: { Authorization: `Bearer ${owner.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: otherOwner.user.email, newPassword: "NewPass9!", currentPassword: "FaOwner1!" }),
    });
    expect(resetOwnerTarget.status).toBe(403);

    // PUT /api/notes/:id: lock_hash "" normalizes to null, and same-ms updated_at with different content returns 409
    const noteId = crypto.randomUUID();
    const t0 = new Date().toISOString();
    const put1 = await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${regular.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: noteId,
        user_id: regular.user.id,
        title: "A",
        body: "Body 1",
        tags: [],
        is_pinned: false,
        is_archived: false,
        lock_hash: "",
        folder: "Inbox",
        created_at: t0,
        updated_at: t0,
        operation_id: crypto.randomUUID(),
      }),
    });
    expect(put1.status).toBe(200);
    expect((put1.json.note as { lock_hash?: unknown }).lock_hash).toBeNull();

    const putSameMsConflict = await callWorker(env, `/api/notes/${noteId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${regular.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: noteId,
        user_id: regular.user.id,
        title: "A",
        body: "Body 2 (different)",
        tags: [],
        is_pinned: false,
        is_archived: false,
        folder: "Inbox",
        created_at: t0,
        updated_at: t0,
        base_updated_at: "2020-01-01T00:00:00.000Z",
        operation_id: crypto.randomUUID(),
      }),
    });
    expect(putSameMsConflict.status).toBe(409);

    // Rescue push 409 Conflict preserves local edit via conflict copy
    const db = createNotesDatabase(`rescue-db-${crypto.randomUUID()}`, {
      indexedDB: new IDBFactory(),
      IDBKeyRange,
    });
    const repo = new NotesRepository(db);
    const rescueNoteId = crypto.randomUUID();
    const wsId = crypto.randomUUID();
    await db.notes.put({
      id: rescueNoteId,
      userId: regular.user.id,
      title: "Shared",
      body: "Local offline edit",
      tags: [],
      isPinned: false,
      isArchived: false,
      lockHash: null,
      reminderAt: null,
      folder: "Inbox",
      workspaceId: wsId,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
      syncStatus: "pending",
    });
    await db.outbox.put({
      userId: regular.user.id,
      noteId: rescueNoteId,
      kind: "upsert",
      payload: (await db.notes.get(rescueNoteId))!,
      baseUpdatedAt: "2026-01-01T00:00:00.000Z",
      operationId: "op-rescue-1",
      attempts: 0,
      createdAt: "2026-01-01T00:01:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
    });
    const remoteServerNote: Note = {
      id: rescueNoteId,
      userId: regular.user.id,
      title: "Shared",
      body: "Remote edit",
      tags: [],
      isPinned: false,
      isArchived: false,
      lockHash: null,
      reminderAt: null,
      folder: "Inbox",
      workspaceId: null,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
      syncStatus: "synced",
    };
    const mockAdapter: SyncAdapter = {
      async pull() { return [remoteServerNote]; },
      async upsert(note) {
        if (note.workspaceId) throw new Error("Not a member of target workspace");
        if (note.id === rescueNoteId) return { conflict: true, note: remoteServerNote };
        return note;
      },
      async softDelete(note) { return note; },
      subscribe() { return () => {}; },
    };
    const engine = new SyncEngine(repo, mockAdapter, regular.user.id);
    await engine.push();
    const allLocal = await db.notes.where("userId").equals(regular.user.id).toArray();
    expect(allLocal.length).toBe(2);
    expect(allLocal.some((n: Note) => n.body === "Local offline edit" && n.title.includes("Conflict copy"))).toBe(true);
    expect(allLocal.some((n: Note) => n.id === rescueNoteId && n.body === "Remote edit")).toBe(true);
    await db.delete();
  });
});
