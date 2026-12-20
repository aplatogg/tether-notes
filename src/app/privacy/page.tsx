import Link from "next/link";

export const metadata = {
  title: "Privacy",
  description: "How Tether Notes handles your notes, encryption, sharing, and local storage.",
};

export default function PrivacyPage() {
  return (
    <main className="auth-frame">
      <section className="auth-sheet privacy-sheet" aria-labelledby="privacy-title">
        <div className="brand-lockup auth-brand">
          <span className="brand-mark" aria-hidden="true">
            <span />
            <span />
          </span>
          <span>Tether Notes</span>
        </div>

        <h1 id="privacy-title">Privacy</h1>

        <p>
          Tether Notes is local-first: your notes live in your device&apos;s IndexedDB and sync
          through Cloudflare Workers &amp; D1 only when you sign in. We run no analytics, no ads,
          and no third-party trackers.
        </p>

        <h2>What we store &amp; where it lives</h2>
        <ul>
          <li>
            <strong>Account:</strong> email + PBKDF2-SHA256 password hash, stored in Cloudflare D1.
            Passwords are never stored or visible in plain text.
          </li>
          <li>
            <strong>Notes &amp; PIN encryption:</strong> note rows sync to Cloudflare D1 (SQLite)
            with per-user &amp; workspace access checks. When you lock a note with a PIN, its body
            is encrypted client-side with PBKDF2-SHA256 (600,000 iterations) and AES-256-GCM before
            leaving your device; note titles and tags remain unencrypted so you can identify notes
            in your list.
          </li>
          <li>
            <strong>Sharing &amp; workspaces:</strong> notes stay private unless you explicitly
            invite collaborators to a workspace (read/write for active workspace members), share a
            read-only note with a specific account email, or generate a public read-only share
            link (<code>/s?t=…</code>, readable by anyone with the link until revoked). Locked
            notes cannot be shared.
          </li>
          <li>
            <strong>Inline media &amp; attachments:</strong> small inline images, sketches, PDFs,
            and voice clips inserted directly into the editor are stored inside the note body
            (and encrypted with it when PIN-locked). Larger files uploaded through the Attachments
            panel are stored privately in Cloudflare Workers KV (25 MB max per file) and served
            via short-lived HMAC-signed URLs.
          </li>
          <li>
            <strong>Windows local auto-backup:</strong> on the Windows desktop app (and Chromium
            browsers when you select a local backup folder), your own notes are mirrored to a
            local JSON backup on your PC. Signing out clears account-scoped desktop backups when
            all changes have synced.
          </li>
          <li>
            <strong>Opt-in AI summary &amp; live transcript:</strong> if you configure a
            Bring-Your-Own-Key AI endpoint, your API key stays in localStorage on your device and
            up to 20,000 characters of the selected note are sent directly to your chosen endpoint
            only when you click Summarize. Live voice transcript preview is off by default and
            uses your browser&apos;s speech recognition engine only when you check the opt-in box.
          </li>
        </ul>

        <h2>What we don&apos;t do</h2>
        <ul>
          <li>No tracking, fingerprinting, or advertising cookies.</li>
          <li>No selling or sharing of your data with third parties.</li>
          <li>No background AI training on your notes — open source at github.com/aplatogg/tether-notes.</li>
        </ul>

        <h2>Your controls</h2>
        <ul>
          <li>Export all notes to JSON or permanently delete your account and cloud notes at any time from the Account menu.</li>
          <li>Revoke public share links, remove email grants, or leave shared notes and workspaces whenever you choose.</li>
          <li>Remove a stored AI key from the AI panel (&quot;Remove key&quot;), or clear all local data by signing out.</li>
        </ul>

        <p>
          Questions or takedown requests: open an issue on{" "}
          <a href="https://github.com/aplatogg/tether-notes">github.com/aplatogg/tether-notes</a>.
        </p>

        <p className="auth-foot">
          <Link href="/">← Back to Tether Notes</Link>
        </p>
      </section>
    </main>
  );
}
