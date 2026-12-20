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

  it("identifies CloudflareTetherClient via isCloudflareClient", () => {
    const cf = new CloudflareTetherClient("https://example.workers.dev");
    expect(isCloudflareClient(cf)).toBe(true);
    expect(isCloudflareClient({})).toBe(false);
    expect(isCloudflareClient(null)).toBe(false);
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
    const notes = await adapter.pull("d3771376-b6af-4630-8159-b8165d82056d");
    expect(notes).toEqual([]);

    const secondInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    const authHeader = new Headers(secondInit.headers).get("Authorization");
    expect(authHeader).toBe("Bearer cf-tok-1234567890abcdef1234567890abcdef");
  });

  it("polls lightweight /api/notes/digest without re-pulling full /api/notes when unchanged", async () => {
    vi.useFakeTimers();
    localStorage.setItem(
      "tether:cf:session",
      JSON.stringify({
        access_token: "cf-tok-1234567890abcdef1234567890abcdef",
        user: { id: "d3771376-b6af-4630-8159-b8165d82056d", email: "plato@example.com" },
      }),
    );

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        notes: [{ id: "11111111-1111-4111-8111-111111111111", updated_at: "2026-12-20T00:00:00.000Z" }],
        wsCount: 2,
        inviteCount: 0,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new CloudflareTetherClient("https://tether-api.example.workers.dev");
    const adapter = createSupabaseSyncAdapter(client as unknown as SupabaseClient);
    const onRemoteNote = vi.fn();
    const stop = await adapter.subscribe?.(
      "d3771376-b6af-4630-8159-b8165d82056d",
      onRemoteNote,
      vi.fn(),
    );

    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(30_000);
    await stop?.();
    vi.useRealTimers();

    const calledUrls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.every((u) => u.endsWith("/api/notes/digest"))).toBe(true);
    expect(onRemoteNote).not.toHaveBeenCalled();
  });
});
