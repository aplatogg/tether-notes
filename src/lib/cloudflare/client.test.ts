import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CloudflareTetherClient, isCloudflareClient } from "./client";
import { createSupabaseSyncAdapter } from "@/lib/supabase/adapter";
import { listMyWorkspaces } from "@/lib/supabase/workspaces";

describe("CloudflareTetherClient", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("identifies CloudflareTetherClient via isCloudflareClient and clears legacy sb-* tokens", () => {
    localStorage.setItem("sb-xfvhggkrpjsltmxnlagt-auth-token", '{"access_token":"old"}');
    const cf = new CloudflareTetherClient("https://example.workers.dev");
    expect(isCloudflareClient(cf)).toBe(true);
    expect(isCloudflareClient({})).toBe(false);
    expect(isCloudflareClient(null)).toBe(false);
    expect(localStorage.getItem("sb-xfvhggkrpjsltmxnlagt-auth-token")).toBeNull();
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

    const workspaces = await listMyWorkspaces(client as unknown as SupabaseClient);
    expect(workspaces).toEqual([
      { id: "90b40e54-7493-484e-b43c-bc61395c74de", name: "VPS HERMES", role: "owner" },
    ]);

    const adapter = createSupabaseSyncAdapter(client as unknown as SupabaseClient);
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
    const adapter = createSupabaseSyncAdapter(client as unknown as SupabaseClient);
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

    const calledUrls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.every((u) => u.endsWith("/api/notes/digest"))).toBe(true);
    expect(onRemoteNote).not.toHaveBeenCalled();
    expect(onWorkspaceChange).toHaveBeenCalledTimes(1);
    expect(wsEventSpy).toHaveBeenCalledTimes(1);
  });
});
