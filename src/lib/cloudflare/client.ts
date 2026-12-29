export const DEFAULT_TETHER_API_URL =
  "https://tether-api.halfeast-mail-d868ddc3.workers.dev";

const SESSION_STORAGE_KEY = "tether:cf:session";

function clearLegacyAuthTokens(): void {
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
  } catch {
    // ignore storage access errors
  }
}

export interface CloudflareUser {
  id: string;
  email?: string;
  is_site_owner?: boolean;
}

export interface AdminUserSummary {
  id: string;
  email: string;
  created_at: string;
  note_count: number;
  workspace_count: number;
  active_sessions: number;
  is_site_owner: boolean;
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

type StoredSessionRead =
  | { readable: true; session: CloudflareSession | null }
  | { readable: false };

function readStoredSession(): StoredSessionRead {
  if (typeof globalThis.localStorage === "undefined") return { readable: false };
  try {
    const raw = globalThis.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return { readable: true, session: null };
    const parsed = JSON.parse(raw) as Partial<CloudflareSession> | null;
    if (
      !parsed ||
      typeof parsed.access_token !== "string" ||
      !parsed.access_token ||
      typeof parsed.user?.id !== "string" ||
      !parsed.user.id
    ) {
      return { readable: true, session: null };
    }
    return {
      readable: true,
      session: {
        access_token: parsed.access_token,
        user: {
          id: parsed.user.id,
          email: typeof parsed.user.email === "string" ? parsed.user.email : undefined,
          ...(typeof parsed.user.is_site_owner === "boolean"
            ? { is_site_owner: parsed.user.is_site_owner }
            : {}),
        },
      },
    };
  } catch {
    return { readable: false };
  }
}

function writeStoredSession(session: CloudflareSession | null): boolean {
  if (typeof globalThis.localStorage === "undefined") return false;
  try {
    if (!session) {
      globalThis.localStorage.removeItem(SESSION_STORAGE_KEY);
    } else {
      globalThis.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    }
    return true;
  } catch {
    return false;
  }
}

export class CloudflareRequestError extends Error {
  readonly status: number;
  readonly payload: unknown;

  constructor(message: string, status: number, payload: unknown) {
    super(message);
    this.name = "CloudflareRequestError";
    this.status = status;
    this.payload = payload;
  }
}

export class CloudflareTetherClient {
  readonly isCloudflareClient = true;
  readonly baseUrl: string;
  private listeners = new Set<AuthChangeCallback>();
  private storageListenerInstalled = false;
  private verifiedSessionToken: string | null = null;
  private memorySession: CloudflareSession | null = null;
  private storageWriteFailed = false;

  constructor(baseUrl: string = readCloudflareApiUrl()) {
    this.baseUrl = baseUrl.replace(/\/+$/u, "");
    clearLegacyAuthTokens();
    const initial = readStoredSession();
    this.memorySession = initial.readable ? initial.session : null;
    this.installStorageListener();
  }

  private getActiveSession(): CloudflareSession | null {
    const stored = readStoredSession();
    if (stored.readable && !this.storageWriteFailed) {
      this.memorySession = stored.session;
      return stored.session;
    }
    return this.memorySession;
  }

  private setActiveSession(session: CloudflareSession | null): void {
    this.memorySession = session;
    const wrote = writeStoredSession(session);
    this.storageWriteFailed = session !== null && !wrote;
  }

  private installStorageListener(): void {
    if (this.storageListenerInstalled || typeof window === "undefined") return;
    this.storageListenerInstalled = true;
    window.addEventListener("storage", (event) => {
      if (event.key !== SESSION_STORAGE_KEY && event.key !== null) return;
      this.verifiedSessionToken = null;
      this.storageWriteFailed = false;
      const next = readStoredSession();
      const session = next.readable ? next.session : null;
      this.memorySession = session;
      this.emitAuth(session ? "SIGNED_IN" : "SIGNED_OUT", session);
    });
  }

  private async verifySessionInBackground(token: string): Promise<void> {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller
      ? globalThis.setTimeout(() => controller.abort(), 5_000)
      : null;
    try {
      const me = await this.request<{ user: CloudflareUser }>(
        "/api/auth/me",
        { method: "GET", signal: controller?.signal },
        true,
      );
      const current = this.getActiveSession();
      if (current && current.access_token === token) {
        this.verifiedSessionToken = token;
        if (
          me?.user &&
          typeof me.user.is_site_owner === "boolean" &&
          me.user.is_site_owner !== current.user.is_site_owner
        ) {
          const updated: CloudflareSession = {
            ...current,
            user: { ...current.user, is_site_owner: me.user.is_site_owner },
          };
          this.setActiveSession(updated);
          this.emitAuth("SIGNED_IN", updated);
        }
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
    const session = this.getActiveSession();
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
        const currentToken = this.getActiveSession()?.access_token ?? null;
        if (sentToken && currentToken === sentToken) {
          this.verifiedSessionToken = null;
          this.setActiveSession(null);
          this.emitAuth("SIGNED_OUT", null);
        }
      }
      throw new CloudflareRequestError(
        payload?.error || payload?.message || `Request failed (${res.status})`,
        res.status,
        payload,
      );
    }

    if (res.status !== 204 && payload === null) {
      throw new Error("Unexpected non-JSON response from server");
    }

    return payload as T;
  }

  readonly auth = {
    getSession: async (): Promise<{
      data: { session: CloudflareSession | null };
      error: Error | null;
    }> => {
      const session = this.getActiveSession();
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
      const session = this.getActiveSession();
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
        this.setActiveSession(res.session);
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
        this.setActiveSession(res.session);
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

    hasActiveSession: (): boolean => {
      return Boolean(this.getActiveSession()?.access_token);
    },

    clearLocalSession: (): void => {
      this.verifiedSessionToken = null;
      this.setActiveSession(null);
      this.emitAuth("SIGNED_OUT", null);
    },

    signOut: async (options?: { scope?: "global" | "local" | "others" }): Promise<{
      error: Error | null;
    }> => {
      const session = this.getActiveSession();
      const scope = options?.scope ?? "local";
      let remoteError: Error | null = null;
      if (session?.access_token) {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = controller
          ? globalThis.setTimeout(() => controller.abort(), 3_000)
          : null;
        try {
          await this.request(
            "/api/auth/signout",
            {
              method: "POST",
              body: JSON.stringify({ scope }),
              signal: controller?.signal,
            },
            true,
          );
        } catch (err) {
          remoteError = err instanceof Error ? err : new Error("Failed to revoke remote sessions");
        } finally {
          if (timer !== null) globalThis.clearTimeout(timer);
        }
      }
      if (scope !== "others") {
        this.verifiedSessionToken = null;
        this.setActiveSession(null);
        this.emitAuth("SIGNED_OUT", null);
        return { error: null };
      }
      return { error: remoteError };
    },

    changePassword: async ({
      currentPassword,
      newPassword,
    }: {
      currentPassword: string;
      newPassword: string;
    }): Promise<{ error: Error | null }> => {
      try {
        const res = await this.request<{ ok: boolean; session: CloudflareSession }>(
          "/api/auth/change-password",
          {
            method: "POST",
            body: JSON.stringify({ currentPassword, newPassword }),
          },
          true,
        );
        if (res?.session) {
          this.setActiveSession(res.session);
          this.verifiedSessionToken = res.session.access_token;
          this.emitAuth("SIGNED_IN", res.session);
        }
        return { error: null };
      } catch (err) {
        return {
          error: err instanceof Error ? err : new Error("Failed to change password."),
        };
      }
    },

    requestPasswordReset: async (
      email: string,
    ): Promise<{ message: string | null; error: Error | null }> => {
      try {
        const res = await this.request<{ ok: boolean; message?: string }>(
          "/api/auth/forgot-password",
          {
            method: "POST",
            body: JSON.stringify({ email }),
          },
          false,
        );
        return {
          message:
            res?.message ||
            "If an account exists for that email, a password reset link has been sent.",
          error: null,
        };
      } catch (err) {
        return {
          message: null,
          error: err instanceof Error ? err : new Error("Failed to request password reset."),
        };
      }
    },

    resetPassword: async ({
      token,
      newPassword,
    }: {
      token: string;
      newPassword: string;
    }): Promise<{ error: Error | null }> => {
      try {
        await this.request<{ ok: boolean }>(
          "/api/auth/reset-password",
          {
            method: "POST",
            body: JSON.stringify({ token, newPassword }),
          },
          false,
        );
        return { error: null };
      } catch (err) {
        return {
          error: err instanceof Error ? err : new Error("Failed to reset password."),
        };
      }
    },

    adminResetPassword: async ({
      email,
      newPassword,
      currentPassword,
    }: {
      email: string;
      newPassword: string;
      currentPassword: string;
    }): Promise<{ email: string | null; error: Error | null }> => {
      try {
        const res = await this.request<{ ok: boolean; email?: string }>(
          "/api/admin/reset-password",
          {
            method: "POST",
            body: JSON.stringify({ email, newPassword, currentPassword }),
          },
          true,
        );
        return { email: res?.email ?? email, error: null };
      } catch (err) {
        return {
          email: null,
          error: err instanceof Error ? err : new Error("Failed to reset user password."),
        };
      }
    },

    adminListUsers: async (): Promise<{
      users: AdminUserSummary[];
      error: Error | null;
    }> => {
      try {
        const res = await this.request<{ users?: AdminUserSummary[] }>(
          "/api/admin/users",
          { method: "GET" },
          true,
        );
        return { users: Array.isArray(res?.users) ? res.users : [], error: null };
      } catch (err) {
        return {
          users: [],
          error: err instanceof Error ? err : new Error("Failed to load users."),
        };
      }
    },

    adminCreateUser: async ({
      email,
      password,
    }: {
      email: string;
      password: string;
    }): Promise<{ user: AdminUserSummary | null; error: Error | null }> => {
      try {
        const res = await this.request<{ ok: boolean; user?: AdminUserSummary }>(
          "/api/admin/users",
          {
            method: "POST",
            body: JSON.stringify({ email, password }),
          },
          true,
        );
        return { user: res?.user ?? null, error: null };
      } catch (err) {
        return {
          user: null,
          error: err instanceof Error ? err : new Error("Failed to create user."),
        };
      }
    },

    adminRevokeUserSessions: async (
      userId: string,
    ): Promise<{ revoked: number; error: Error | null }> => {
      try {
        const res = await this.request<{ ok: boolean; revoked?: number }>(
          `/api/admin/users/${encodeURIComponent(userId)}/revoke-sessions`,
          { method: "POST" },
          true,
        );
        return { revoked: Number(res?.revoked ?? 0), error: null };
      } catch (err) {
        return {
          revoked: 0,
          error: err instanceof Error ? err : new Error("Failed to revoke sessions."),
        };
      }
    },

    adminDeleteUser: async (
      userId: string,
      currentPassword: string,
    ): Promise<{ error: Error | null }> => {
      try {
        await this.request<{ ok: boolean }>(
          `/api/admin/users/${encodeURIComponent(userId)}`,
          {
            method: "DELETE",
            body: JSON.stringify({ currentPassword }),
          },
          true,
        );
        return { error: null };
      } catch (err) {
        return {
          error: err instanceof Error ? err : new Error("Failed to delete user."),
        };
      }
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
