import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TetherApp } from "./tether-app";

describe("TetherApp Delete Account wrong password", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(
      "tether:cf:session",
      JSON.stringify({
        access_token: "cf-tok-1234567890abcdef1234567890abcdef",
        user: { id: "d3771376-b6af-4630-8159-b8165d82056d", email: "plato@example.com" },
      }),
    );

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.endsWith("/api/auth/me")) {
        return new Response(
          JSON.stringify({ user: { id: "d3771376-b6af-4630-8159-b8165d82056d", email: "plato@example.com" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (urlStr.endsWith("/api/notes/digest")) {
        return new Response(JSON.stringify({ notes: [], wsCount: 0, inviteCount: 0, wsHash: "empty" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (urlStr.includes("/api/notes")) {
        return new Response(
          JSON.stringify({ ownRows: [], grantedRows: [], shareMeta: { owners: [], groups: [] } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (urlStr.endsWith("/api/workspaces")) {
        return new Response(JSON.stringify({ workspaces: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (urlStr.endsWith("/api/workspace-invites")) {
        return new Response(JSON.stringify({ invites: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (urlStr.endsWith("/api/auth/account") && init?.method === "DELETE") {
        return new Response(JSON.stringify({ error: "Invalid password." }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    localStorage.clear();
  });

  it("keeps the Delete account dialog open and displays the error when password is wrong", async () => {
    render(<TetherApp />);

    const accountBtn = await screen.findByRole("button", { name: "Account menu" });
    fireEvent.click(accountBtn);

    const deleteMenuBtn = await screen.findByRole("button", { name: "Delete account…" });
    fireEvent.click(deleteMenuBtn);

    const dialog = await screen.findByRole("dialog", { name: "Delete account" });
    expect(dialog).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Type DELETE"), { target: { value: "DELETE" } });
    fireEvent.change(screen.getByPlaceholderText("Account password"), {
      target: { value: "wrong-password" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Delete account" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Invalid password.");
    });
    expect(screen.getByRole("dialog", { name: "Delete account" })).toBeInTheDocument();
  });
});
