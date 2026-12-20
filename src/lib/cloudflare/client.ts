import { getNotesDatabase } from "@/lib/db/database";

export const DEFAULT_TETHER_API_URL =
  "https://tether-api.halfeast-mail-d868ddc3.workers.dev";

const SESSION_STORAGE_KEY = "tether:cf:session";
const IDB_OUTBOX_CLEAN_KEY = "tether:cf:idb_clean_v1";

function clearLegacySupabaseArtifacts(): void {
  if (typeof globalThis.localStorage === "undefined") return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < globalThis.localStorage.length; i += 1) {
      const k = globalThis.localStorage.key(i);
      if (k && /^sb-.*-auth-token/i.test(k)) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      globalThis.localStorage.removeItem(k);
    }
    if (!globalThis.localStorage.getItem(IDB_OUTBOX_CLEAN_KEY)) {
      globalThis.localStorage.setItem(IDB_OUTBOX_CLEAN_KEY, "1");
      const db = getNotesDatabase();
      if (db) {
        void db.outbox.clear().catch(() => {});
      }
    }
  } catch {
    // ignore storage access errors
  }
}

export interface CloudflareUser {
  id: string;
  email?: string;
}

export interface CloudflareSession {
  access_token: string;
  user: CloudflareUser;
}

type AuthChangeCallback = (
  event: "SIGNED_IN" | "SIGNED_OUT" | "INITIAL_SESSION",
  session: CloudflareSession | null,
) => void;

export function readCloudflareApiUrl(): string {
  const configured = process.env.NEXT_PUBLIC_TETHER_API_URL?.trim();
  return (configured || DEFAULT_TETHER_API_URL).replace(/\/+$/u, "");
}

function readStoredSession(): CloudflareSession | null {
  if (typeof globalThis.localStorage === "undefined") return null;
  try {
    const raw = globalThis.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CloudflareSession> | null;
    if (
      !parsed ||
      typeof parsed.access_token !== "string" ||
      !parsed.access_token ||
      typeof parsed.user?.id !== "string" ||
      !parsed.user.id
    ) {
      return null;
    }
    return {
      access_token: parsed.access_token,
      user: {
        id: parsed.user.id,
        email: typeof parsed.user.email === "string" ? parsed.user.email : undefined,
      },
    };
  } catch {
    return null;
  }
}

function writeStoredSession(session: CloudflareSession | null): void {
  if (typeof globalThis.localStorage === "undefined") return;
  try {
    if (!session) {
      globalThis.localStorage.removeItem(SESSION_STORAGE_KEY);
    } else {
      globalThis.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    }
  } catch {
    // ignore storage quota errors
  }
}

export class CloudflareTetherClient {
  readonly isCloudflareClient = true;
  readonly baseUrl: string;
  private listeners = new Set<AuthChangeCallback>();
  private storageListenerInstalled = false;
  private verifiedSessionToken: string | null = null;

  constructor(baseUrl: string = readCloudflareApiUrl()) {
    this.baseUrl = baseUrl.replace(/\/+$/u, "");
    clearLegacySupabaseArtifacts();
    this.installStorageListener();
  }

  private installStorageListener(): void {
    if (this.storageListenerInstalled || typeof window === "undefined") return;
    this.storageListenerInstalled = true;
    window.addEventListener("storage", (event) => {
      if (event.key !== SESSION_STORAGE_KEY && event.key !== null) return;
      this.verifiedSessionToken = null;
      const next = readStoredSession();
      this.emitAuth(next ? "SIGNED_IN" : "SIGNED_OUT", next);
    });
  }

  private async verifySessionInBackground(token: string): Promise<void> {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller
      ? globalThis.setTimeout(() => controller.abort(), 5_000)
      : null;
    try {
      await this.request<{ user: CloudflareUser }>(
        "/api/auth/me",
        { method: "GET", signal: controller?.signal },
        true,
      );
      if (readStoredSession()?.access_token === token) {
        this.verifiedSessionToken = token;
      }
    } catch {
      // Transient network/timeout error: preserve local-first session; 401 is handled in request().
    } finally {
      if (timer !== null) globalThis.clearTimeout(timer);
    }
  }

  private emitAuth(
    event: "SIGNED_IN" | "SIGNED_OUT" | "INITIAL_SESSION",
    session: CloudflareSession | null,
  ): void {
    for (const cb of this.listeners) {
      try {
        cb(event, session);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  async request<T>(path: string, init: RequestInit = {}, authRequired = true): Promise<T> {
    const session = readStoredSession();
    const sentToken = session?.access_token ?? null;
    const headers = new Headers(init.headers);
    if (authRequired && sentToken && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${sentToken}`);
    }
    if (
      init.body &&
      typeof init.body === "string" &&
      !headers.has("Content-Type")
    ) {
      headers.set("Content-Type", "application/json");
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });

    const payload = (await res.json().catch(() => null)) as
      | { error?: string; message?: string }
      | null;

    if (!res.ok) {
      if (res.status === 401 && authRequired) {
        const currentToken = readStoredSession()?.access_token ?? null;
        if (sentToken && currentToken === sentToken) {
          this.verifiedSessionToken = null;
          writeStoredSession(null);
          this.emitAuth("SIGNED_OUT", null);
        }
      }
      throw new Error(payload?.error || payload?.message || `Request failed (${res.status})`);
    }

    return payload as T;
  }

  readonly auth = {
    getSession: async (): Promise<{
      data: { session: CloudflareSession | null };
      error: Error | null;
    }> => {
      const session = readStoredSession();
      if (!session) {
        this.verifiedSessionToken = null;
        return { data: { session: null }, error: null };
      }
      const isOnline = typeof navigator === "undefined" || navigator.onLine !== false;
      if (isOnline && this.verifiedSessionToken !== session.access_token) {
        void this.verifySessionInBackground(session.access_token);
      }
      return { data: { session }, error: null };
    },

    getUser: async (): Promise<{
      data: { user: CloudflareUser | null };
      error: Error | null;
    }> => {
      const session = readStoredSession();
      return { data: { user: session?.user ?? null }, error: null };
    },

    onAuthStateChange: (
      callback: AuthChangeCallback,
    ): { data: { subscription: { unsubscribe: () => void } } } => {
      this.listeners.add(callback);
      return {
        data: {
          subscription: {
            unsubscribe: () => {
              this.listeners.delete(callback);
            },
          },
        },
      };
    },

    signInWithPassword: async ({
      email,
      password,
    }: {
      email: string;
      password: string;
    }): Promise<{
      data: { session: CloudflareSession | null; user: CloudflareUser | null };
      error: Error | null;
    }> => {
      try {
        const res = await this.request<{ session: CloudflareSession }>(
          "/api/auth/signin",
          {
            method: "POST",
            body: JSON.stringify({ email, password }),
          },
          false,
        );
        writeStoredSession(res.session);
        this.verifiedSessionToken = res.session.access_token;
        this.emitAuth("SIGNED_IN", res.session);
        return {
          data: { session: res.session, user: res.session.user },
          error: null,
        };
      } catch (err) {
        return {
          data: { session: null, user: null },
          error: err instanceof Error ? err : new Error("Authentication failed."),
        };
      }
    },

    signUp: async ({
      email,
      password,
    }: {
      email: string;
      password: string;
    }): Promise<{
      data: { session: CloudflareSession | null; user: CloudflareUser | null };
      error: Error | null;
    }> => {
      try {
        const res = await this.request<{ session: CloudflareSession }>(
          "/api/auth/signup",
          {
            method: "POST",
            body: JSON.stringify({ email, password }),
          },
          false,
        );
        writeStoredSession(res.session);
        this.verifiedSessionToken = res.session.access_token;
        this.emitAuth("SIGNED_IN", res.session);
        return {
          data: { session: res.session, user: res.session.user },
          error: null,
        };
      } catch (err) {
        return {
          data: { session: null, user: null },
          error: err instanceof Error ? err : new Error("Sign up failed."),
        };
      }
    },

    signOut: async (options?: { scope?: "global" | "local" | "others" }): Promise<{
      error: Error | null;
    }> => {
      const session = readStoredSession();
      const scope = options?.scope ?? "local";
      if (session?.access_token) {
        try {
          await this.request(
            "/api/auth/signout",
            {
              method: "POST",
              body: JSON.stringify({ scope }),
            },
            true,
          );
        } catch {
          // ignore network errors on remote signout
        }
      }
      if (scope !== "others") {
        this.verifiedSessionToken = null;
        writeStoredSession(null);
        this.emitAuth("SIGNED_OUT", null);
      }
      return { error: null };
    },
  };
}

export function isCloudflareClient(client: unknown): client is CloudflareTetherClient {
  return Boolean(
    client &&
      typeof client === "object" &&
      (client as { isCloudflareClient?: unknown }).isCloudflareClient === true,
  );
}

let browserClient: CloudflareTetherClient | null | undefined;

export function getCloudflareBrowserClient(): CloudflareTetherClient | null {
  if (typeof window === "undefined") {
    return null;
  }
  if (browserClient !== undefined) {
    return browserClient;
  }
  const apiUrl = readCloudflareApiUrl();
  browserClient = apiUrl ? new CloudflareTetherClient(apiUrl) : null;
  return browserClient;
}
