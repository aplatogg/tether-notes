import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudflareTetherClient, isCloudflareClient } from "./client";
import { createCloudflareSyncAdapter } from "./adapter";
import { listMyWorkspaces } from "./workspaces";

describe("CloudflareTetherClient", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("identifies CloudflareTetherClient via isCloudflareClient and clears legacy sb-* tokens", () => {
    localStorage.setItem("sb-legacy-test-auth-token", '{"access_token":"old"}');
    const cf = new CloudflareTetherClient("https://example.workers.dev");
    expect(isCloudflareClient(cf)).toBe(true);
    expect(isCloudflareClient({})).toBe(false);
    expect(isCloudflareClient(null)).toBe(false);
    expect(localStorage.getItem("sb-legacy-test-auth-token")).toBeNull();
  });

  it("throws on non-JSON HTTP 200 responses and returns error on signOut scope others failure", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("Unexpected token <");
        },
      })
      .mockRejectedValueOnce(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);

    localStorage.setItem(
      "tether:cf:session",
      JSON.stringify({
        access_token: "cf-tok-1234567890abcdef1234567890abcdef",
        user: { id: "d3771376-b6af-4630-8159-b8165d82056d", email: "plato@example.com" },
      }),
    );

    const client = new CloudflareTetherClient("https://tether-api.example.workers.dev");
    await expect(client.request("/api/notes", { method: "GET" })).rejects.toThrow(
      "Unexpected non-JSON response from server",
    );

    const signOutRes = await client.auth.signOut({ scope: "others" });
    expect(signOutRes.error).toBeInstanceOf(Error);
    expect(signOutRes.error?.message).toBe("network down");

    localStorage.removeItem("tether:cf:session");
    const afterClear = await client.auth.getSession();
    expect(afterClear.data.session).toBeNull();
  });

  it("persists session on signInWithPassword and sends Bearer token on pull", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          session: {
            access_token: "cf-tok-1234567890abcdef1234567890abcdef",
            user: { id: "d3771376-b6af-4630-8159-b8165d82056d", email: "plato@example.com" },
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          workspaces: [{ workspace_id: "90b40e54-7493-484e-b43c-bc61395c74de", name: "VPS HERMES", role: "owner" }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          ownRows: [],
          grantedRows: [],
          shareMeta: { owners: [], groups: [] },
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const client = new CloudflareTetherClient("https://tether-api.example.workers.dev");
    const events: string[] = [];
    client.auth.onAuthStateChange((ev) => events.push(ev));

    const signInRes = await client.auth.signInWithPassword({
      email: "plato@example.com",
      password: "password123",
    });
    expect(signInRes.error).toBeNull();
    expect(signInRes.data.user?.id).toBe("d3771376-b6af-4630-8159-b8165d82056d");
    expect(events).toEqual(["SIGNED_IN"]);

    const workspaces = await listMyWorkspaces(client);
    expect(workspaces).toEqual([
      { id: "90b40e54-7493-484e-b43c-bc61395c74de", name: "VPS HERMES", role: "owner" },
    ]);

    const adapter = createCloudflareSyncAdapter(client);
    expect(adapter.managesOwnPolling).toBe(true);
    const notes = await adapter.pull("d3771376-b6af-4630-8159-b8165d82056d");
    expect(notes).toEqual([]);

    const secondInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    const authHeader = new Headers(secondInit.headers).get("Authorization");
    expect(authHeader).toBe("Bearer cf-tok-1234567890abcdef1234567890abcdef");
  });

  it("emits auth changes across tabs on storage events", () => {
    const client = new CloudflareTetherClient("https://tether-api.example.workers.dev");
    const events: Array<{ event: string; userId: string | null }> = [];
    client.auth.onAuthStateChange((event, session) => {
      events.push({ event, userId: session?.user.id ?? null });
    });

    const nextSession = {
      access_token: "cf-tok-new-1234567890abcdef1234567890",
      user: { id: "7a9d6574-d5ac-4753-aec9-494d52a2d3ae", email: "other@example.com" },
    };
    localStorage.setItem("tether:cf:session", JSON.stringify(nextSession));
    window.dispatchEvent(new StorageEvent("storage", { key: "tether:cf:session" }));

    localStorage.removeItem("tether:cf:session");
    window.dispatchEvent(new StorageEvent("storage", { key: "tether:cf:session" }));

    expect(events).toEqual([
      { event: "SIGNED_IN", userId: "7a9d6574-d5ac-4753-aec9-494d52a2d3ae" },
      { event: "SIGNED_OUT", userId: null },
    ]);
  });

  it("polls lightweight /api/notes/digest and dispatches workspace change event on wsHash change", async () => {
    vi.useFakeTimers();
    localStorage.setItem(
      "tether:cf:session",
      JSON.stringify({
        access_token: "cf-tok-1234567890abcdef1234567890abcdef",
        user: { id: "d3771376-b6af-4630-8159-b8165d82056d", email: "plato@example.com" },
      }),
    );

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          ownRows: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              user_id: "d3771376-b6af-4630-8159-b8165d82056d",
              title: "Note",
              body: "<p>hi</p>",
              tags: [],
              is_pinned: false,
              is_archived: false,
              lock_hash: null,
              reminder_at: null,
              folder: "",
              workspace_id: null,
              deleted_at: null,
              created_at: "2026-12-20T00:00:00.000Z",
              updated_at: "2026-12-20T00:00:00.000Z",
            },
          ],
          grantedRows: [],
          shareMeta: { owners: [], groups: [] },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          notes: [{ id: "11111111-1111-4111-8111-111111111111", updated_at: "2026-12-20T00:00:00.000Z" }],
          wsCount: 2,
          inviteCount: 0,
          wsHash: "ws1:VPS:owner|",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          notes: [{ id: "11111111-1111-4111-8111-111111111111", updated_at: "2026-12-20T00:00:00.000Z" }],
          wsCount: 2,
          inviteCount: 0,
          wsHash: "ws1:VPS RENAMED:owner|",
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const wsEventSpy = vi.fn();
    window.addEventListener("tether:workspaces-changed", wsEventSpy);

    const client = new CloudflareTetherClient("https://tether-api.example.workers.dev");
    const adapter = createCloudflareSyncAdapter(client);
    await adapter.pull("d3771376-b6af-4630-8159-b8165d82056d");
    const onRemoteNote = vi.fn();
    const onWorkspaceChange = vi.fn();
    const stop = await adapter.subscribe?.(
      "d3771376-b6af-4630-8159-b8165d82056d",
      onRemoteNote,
      vi.fn(),
      undefined,
      onWorkspaceChange,
    );

    await vi.advanceTimersByTimeAsync(30_000);
    await stop?.();
    window.removeEventListener("tether:workspaces-changed", wsEventSpy);
    vi.useRealTimers();

    const calledUrls = fetchMock.mock.calls.slice(1).map((c) => String(c[0]));
    expect(calledUrls.every((u) => u.endsWith("/api/notes/digest"))).toBe(true);
    expect(onRemoteNote).not.toHaveBeenCalled();
    expect(onWorkspaceChange).toHaveBeenCalledTimes(1);
    expect(wsEventSpy).toHaveBeenCalledTimes(1);
  });

  it("emits onRemoteNote only for changed notes and defaults signOut to scope local", async () => {
    vi.useFakeTimers();
    localStorage.setItem(
      "tether:cf:session",
      JSON.stringify({
        access_token: "cf-tok-1234567890abcdef1234567890abcdef",
        user: { id: "d3771376-b6af-4630-8159-b8165d82056d", email: "plato@example.com" },
      }),
    );

    const n1 = {
      id: "11111111-1111-4111-8111-111111111111",
      user_id: "d3771376-b6af-4630-8159-b8165d82056d",
      title: "Unchanged",
      body: "<p>same</p>",
      tags: [],
      is_pinned: false,
      is_archived: false,
      lock_hash: null,
      reminder_at: null,
      folder: "",
      workspace_id: null,
      deleted_at: null,
      created_at: "2026-12-20T00:00:00.000Z",
      updated_at: "2026-12-20T00:00:00.000Z",
    };
    const n2Old = {
      ...n1,
      id: "22222222-2222-4222-8222-222222222222",
      title: "Changed",
      updated_at: "2026-12-20T00:00:00.000Z",
    };
    const n2 = {
      ...n2Old,
      updated_at: "2026-12-20T00:05:00.000Z",
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          ownRows: [n1, n2Old],
          grantedRows: [],
          shareMeta: { owners: [], groups: [] },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          notes: [
            { id: n1.id, updated_at: n1.updated_at },
            { id: n2.id, updated_at: "2026-12-20T00:00:00.000Z" },
          ],
          wsHash: "ws1:VPS:owner|",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          notes: [
            { id: n1.id, updated_at: n1.updated_at },
            { id: n2.id, updated_at: n2.updated_at },
          ],
          wsHash: "ws1:VPS:owner|",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          ownRows: [n1, n2],
          grantedRows: [],
          shareMeta: { owners: [], groups: [] },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const client = new CloudflareTetherClient("https://tether-api.example.workers.dev");
    const adapter = createCloudflareSyncAdapter(client);
    await adapter.pull("d3771376-b6af-4630-8159-b8165d82056d");
    const onRemoteNote = vi.fn();
    const stop = await adapter.subscribe?.(
      "d3771376-b6af-4630-8159-b8165d82056d",
      onRemoteNote,
      vi.fn(),
    );

    await vi.advanceTimersByTimeAsync(30_000);
    await stop?.();
    vi.useRealTimers();

    expect(onRemoteNote).toHaveBeenCalledTimes(1);
    expect(onRemoteNote.mock.calls[0]?.[0]?.id).toBe(n2.id);

    await client.auth.signOut();
    const signOutCall = fetchMock.mock.calls.at(-1);
    expect(String(signOutCall?.[0])).toContain("/api/auth/signout");
    expect(JSON.parse(String((signOutCall?.[1] as RequestInit).body))).toEqual({ scope: "local" });
  });

  it("returns local session immediately in getSession() and clears revoked token in background", async () => {
    localStorage.setItem(
      "tether:cf:session",
      JSON.stringify({
        access_token: "cf-tok-revoked-1234567890abcdef123456",
        user: { id: "d3771376-b6af-4630-8159-b8165d82056d", email: "plato@example.com" },
      }),
    );

    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: "Authentication required" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new CloudflareTetherClient("https://tether-api.example.workers.dev");
    const events: string[] = [];
    client.auth.onAuthStateChange((ev) => events.push(ev));

    const immediateRes = await client.auth.getSession();
    expect(immediateRes.data.session?.user.id).toBe("d3771376-b6af-4630-8159-b8165d82056d");

    await Promise.resolve();
    await Promise.resolve();
    expect(events).toContain("SIGNED_OUT");
    expect(localStorage.getItem("tether:cf:session")).toBeNull();
  });

  it("does not let a stale 401 wipe a newer session and handles storage clear (key: null)", async () => {
    localStorage.setItem(
      "tether:cf:session",
      JSON.stringify({
        access_token: "cf-tok-old-1234567890abcdef1234567890",
        user: { id: "old-user", email: "old@example.com" },
      }),
    );

    let resolveOldFetch: ((value: unknown) => void) | undefined;
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOldFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new CloudflareTetherClient("https://tether-api.example.workers.dev");
    const events: string[] = [];
    client.auth.onAuthStateChange((ev) => events.push(ev));

    const pendingOldReq = client.request("/api/notes", { method: "GET" }).catch(() => "rejected");

    localStorage.setItem(
      "tether:cf:session",
      JSON.stringify({
        access_token: "cf-tok-new-1234567890abcdef1234567890",
        user: { id: "new-user", email: "new@example.com" },
      }),
    );

    resolveOldFetch?.({
      ok: false,
      status: 401,
      json: async () => ({ error: "Expired" }),
    });
    await pendingOldReq;

    const current = JSON.parse(localStorage.getItem("tether:cf:session") || "{}");
    expect(current.access_token).toBe("cf-tok-new-1234567890abcdef1234567890");
    expect(events).not.toContain("SIGNED_OUT");

    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(events).toContain("SIGNED_OUT");
  });
});
