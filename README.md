# Tether Notes

Local-first rich notes app across Web (PWA), Windows Desktop (Tauri), and Android (Capacitor), backed by **Cloudflare Workers + D1 + Workers KV**.

## Architecture

- **Frontend:** Next.js 16 (App Router) + React 19 + Tiptap + Dexie (IndexedDB local-first cache & outbox).
- **Backend (`worker/`):** Cloudflare Worker (`tether-api`) + Cloudflare D1 (`tether_notes_db`, SQLite) + Cloudflare Workers KV (`tether-attachments`).
- **Auth & Security:** PBKDF2-SHA256 (`100,000` iterations), SHA-256 hashed 30-day sessions, atomic D1 rate limiting, HMAC-signed attachment URLs, strict per-request nonce CSP, and client-side AES-256-GCM PIN note locking.

## Development

```bash
pnpm install
pnpm dev
```

Set `NEXT_PUBLIC_TETHER_API_URL` in `.env.local` if pointing to a custom Worker URL (defaults to `https://tether-api.halfeast-mail-d868ddc3.workers.dev`).

## Verification & Desktop Build

```bash
pnpm test
pnpm typecheck
pnpm lint
pnpm build
pnpm tauri:build
```
