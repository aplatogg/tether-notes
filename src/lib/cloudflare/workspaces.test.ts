import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  clearCachedWorkspaces,
  mergeDisplayWorkspaces,
  readCachedWorkspaces,
  workspaceCacheKey,
  writeCachedWorkspaces,
  type Workspace,
} from "./workspaces";

describe("workspace cache and fallback helpers", () => {
  const originalLocalStorage = globalThis.localStorage;
  let store = new Map<string, string>();

  beforeEach(() => {
    store = new Map();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: originalLocalStorage,
    });
  });

  it("writes, reads, and clears cached workspaces while ignoring fallback entries", () => {
    const uid = "user-123";
    const list: Workspace[] = [
      { id: "ws-1", name: "hermes", role: "owner" },
      { id: "ws-2", name: "abd jgo hack", role: "member" },
      { id: "ws-3", name: "Workspace (syncing…)", role: "member", isFallback: true },
    ];
    writeCachedWorkspaces(uid, list);
    expect(readCachedWorkspaces(uid)).toEqual([
      { id: "ws-1", name: "hermes", role: "owner" },
      { id: "ws-2", name: "abd jgo hack", role: "member" },
    ]);

    store.set(workspaceCacheKey(uid), "{bad-json");
    expect(readCachedWorkspaces(uid)).toEqual([]);

    clearCachedWorkspaces(uid);
    expect(store.has(workspaceCacheKey(uid))).toBe(false);
  });

  it("adds fallback sidebar workspaces only for active notes whose workspace is not loaded", () => {
    const serverList: Workspace[] = [{ id: "ws-1", name: "hermes", role: "owner" }];
    const merged = mergeDisplayWorkspaces(serverList, [
      { workspaceId: "ws-1", deletedAt: null },
      { workspaceId: "ws-2", deletedAt: null },
      { workspaceId: "ws-2", deletedAt: null },
      { workspaceId: "ws-trashed", deletedAt: "2026-12-20T00:00:00Z" },
      { workspaceId: "ws-shared-foreign", deletedAt: null, shared: true },
      { workspaceId: null, deletedAt: null },
    ]);

    expect(merged).toEqual([
      { id: "ws-1", name: "hermes", role: "owner" },
      { id: "ws-2", name: "Workspace (syncing…)", role: "member", isFallback: true },
    ]);
  });
});
