import { readFileSync } from "node:fs";

const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || "d868ddc3adc8106adcb2b228da338f15";
if (!CLOUDFLARE_API_TOKEN) {
  throw new Error("CLOUDFLARE_API_TOKEN environment variable is required.");
}
const D1_DB_ID = "8230502b-23f2-4007-ae3f-da7e9205b4ed";
const BACKUP_PATH = process.argv[2] || "C:\\Users\\Administrator\\Downloads\\tether-notes-2026-12-20.json";

const OWNER_ID = "d3771376-b6af-4630-8159-b8165d82056d";
const MEMBER_ID = "7a9d6574-d5ac-4753-aec9-494d52a2d3ae";
const MIGRATION_SENTINEL = "__MIGRATE_FROM_SUPABASE__";

async function d1Query(sql, params = []) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/d1/database/${D1_DB_ID}/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sql, params }),
    },
  );
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(`D1 query failed: ${JSON.stringify(data.errors || data)}`);
  }
  return data.result?.[0]?.results || [];
}

async function main() {
  const raw = readFileSync(BACKUP_PATH, "utf8");
  const backup = JSON.parse(raw);
  const notes = Array.isArray(backup.notes) ? backup.notes : [];
  const workspaces = Array.isArray(backup.workspaces) ? backup.workspaces : [];
  const now = new Date().toISOString();

  console.log(`Loaded backup: ${workspaces.length} workspaces, ${notes.length} notes`);

  // 1. Seed users with migration sentinel (emails updated automatically on first login via Supabase bridge)
  await d1Query(
    "INSERT OR IGNORE INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
    [OWNER_ID, `${OWNER_ID}@migrated.local`, MIGRATION_SENTINEL, now],
  );
  await d1Query(
    "INSERT OR IGNORE INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
    [MEMBER_ID, `${MEMBER_ID}@migrated.local`, MIGRATION_SENTINEL, now],
  );

  // 2. Seed workspaces & members
  for (const ws of workspaces) {
    await d1Query(
      "INSERT OR IGNORE INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)",
      [ws.id, ws.name, OWNER_ID, now],
    );
    await d1Query(
      "INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
      [ws.id, OWNER_ID, now],
    );
  }

  // Member 7a9d6574 is a member of VPS HERMES (90b40e54-7493-484e-b43c-bc61395c74de)
  await d1Query(
    "INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
    ["90b40e54-7493-484e-b43c-bc61395c74de", MEMBER_ID, now],
  );

  // 3. Insert all notes
  let inserted = 0;
  for (const n of notes) {
    await d1Query(
      `INSERT OR REPLACE INTO notes (
         id, user_id, title, body, tags, is_pinned, is_archived, lock_hash,
         reminder_at, folder, workspace_id, deleted_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        n.id,
        n.userId || OWNER_ID,
        n.title ?? "",
        n.body ?? "",
        JSON.stringify(Array.isArray(n.tags) ? n.tags : []),
        n.isPinned ? 1 : 0,
        n.isArchived ? 1 : 0,
        n.lockHash ?? null,
        n.reminderAt ?? null,
        n.folder ?? "",
        n.workspaceId ?? null,
        n.deletedAt ?? null,
        n.createdAt || now,
        n.updatedAt || now,
      ],
    );
    inserted += 1;
    if (inserted % 20 === 0 || inserted === notes.length) {
      console.log(`Imported ${inserted}/${notes.length} notes...`);
    }
  }

  const [counts] = await d1Query(
    `SELECT
       (SELECT COUNT(*) FROM users) AS users_count,
       (SELECT COUNT(*) FROM workspaces) AS workspaces_count,
       (SELECT COUNT(*) FROM workspace_members) AS members_count,
       (SELECT COUNT(*) FROM notes) AS notes_count`,
  );
  const [largest] = await d1Query(
    "SELECT id, title, LENGTH(body) AS body_len FROM notes ORDER BY LENGTH(body) DESC LIMIT 1",
  );
  console.log("Verification:", JSON.stringify({ counts, largest }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
