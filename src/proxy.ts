import { NextResponse, type NextRequest } from "next/server";

/**
 * Per-request CSP with a nonce. Inline scripts are the highest-value XSS target
 * (localStorage holds the AI key and the note cache), so script-src uses a
 * fresh nonce plus 'strict-dynamic' on every document. Next.js picks the nonce
 * up from the request CSP header and stamps its own script tags with it.
 *
 * The desktop build is a static export (Tauri) and cannot run request-time proxy code; its
 * CSP stays static in src-tauri/tauri.conf.json. The web deployment is the
 * only place user-supplied HTML can reach a browser from another party.
 */
const DEFAULT_API_ORIGIN = "https://tether-api.halfeast-mail-d868ddc3.workers.dev";

function resolveApiOrigin(): string {
  const raw = process.env.NEXT_PUBLIC_TETHER_API_URL?.trim();
  if (!raw) return DEFAULT_API_ORIGIN;
  try {
    return new URL(raw).origin;
  } catch {
    return DEFAULT_API_ORIGIN;
  }
}

const isDevelopment = process.env.NODE_ENV === "development";

function createNonce(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function proxy(request: NextRequest) {
  const nonce = createNonce();

  const scriptSrc = [
    "'self'",
    `'nonce-${nonce}'`,
    // CSP3 browsers ignore 'self' here and trust scripts loaded by trusted code,
    // which is what Next's chunk loader needs. Older browsers fall back to 'self'.
    "'strict-dynamic'",
    ...(isDevelopment ? ["'unsafe-eval'"] : []),
  ].join(" ");

  const apiOrigin = resolveApiOrigin();
  const contentSecurityPolicy = [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    // Inline styles remain: Next and the editor emit style attributes.
    "style-src 'self' 'unsafe-inline'",
    // Attachment previews and voice notes load from private signed URLs on the
    // backend origin; arbitrary third-party tracking pixel hosts remain blocked.
    `img-src 'self' data: blob: ${apiOrigin}`,
    `media-src 'self' data: blob: ${apiOrigin}`,
    "font-src 'self' data:",
    // BYOK AI summary posts to the user's own OpenAI-compatible endpoint, so any
    // https origin (or local loopback Ollama/LM Studio) must be allowed.
    "connect-src 'self' https: http://localhost:* http://127.0.0.1:* http://[::1]:*",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", contentSecurityPolicy);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", contentSecurityPolicy);
  return response;
}

export const config = {
  // Static assets and the service worker carry no user HTML; skipping them
  // avoids pinning a nonce onto cached build files.
  matcher: [
    "/((?!_next/static|_next/image|favicon\\.ico|icon(?:-[^/]+)?\\.(?:png|svg)|apple-touch-icon\\.png|manifest\\.webmanifest|robots\\.txt|sitemap\\.xml|sw\\.js|workbox).*)",
  ],
};