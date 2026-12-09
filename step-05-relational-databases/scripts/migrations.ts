import type { Client } from "pg";

// Applies numbered SQL files once, in order. It takes the files as text and a connected client,
// so the command line (migrate.ts) and the tests run exactly the same code.

export type Migration = { name: string; sql: string };

const NAME = /^(\d{3})_[a-z0-9_]+\.sql$/;
// Any fixed number works. It names the lock that stops two runs from migrating at once.
const LOCK_ID = 505_005;

function versionOf(name: string): number {
  const match = NAME.exec(name);
  if (!match) throw new Error(`${name}: name migrations like 001_create_customers.sql.`);
  return Number(match[1]);
}

// A fingerprint of the file, to notice an edit after it ran. Windows and Unix line endings count
// as the same text, because Git may convert them between machines.
async function checksum(sql: string): Promise<string> {
  const bytes = new TextEncoder().encode(sql.replaceAll("\r\n", "\n"));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Returns the names of the files it applied. Each file runs in its own transaction together with
// the row that records it, so a file is either fully applied and recorded, or not at all.
// A migration file must therefore not contain its own BEGIN or COMMIT.
export async function migrate(client: Client, migrations: Migration[]): Promise<string[]> {
  const files = migrations
    .map((file) => ({ ...file, version: versionOf(file.name) }))
    .sort((a, b) => a.version - b.version);
  files.forEach((file, index) => {
    if (files[index - 1]?.version === file.version) throw new Error(`Two migrations are numbered ${file.version}.`);
  });

  await client.query("select pg_advisory_lock($1)", [LOCK_ID]);
  try {
    await client.query(`
      create table if not exists public.schema_migrations (
        version    integer primary key,
        name       text not null,
        checksum   text not null,
        applied_at timestamptz not null default now()
      )`);
    const { rows } = await client.query<{ version: number; name: string; checksum: string }>(
      "select version, name, checksum from public.schema_migrations order by version",
    );

    // Check the whole history before changing anything.
    for (const row of rows) {
      const file = files.find((candidate) => candidate.version === row.version);
      if (!file || file.name !== row.name) throw new Error(`${row.name} ran on this database but its file is missing or renamed.`);
      if ((await checksum(file.sql)) !== row.checksum) {
        throw new Error(`${row.name} was edited after it ran. Restore it and make the change in a new migration.`);
      }
    }

    const done = new Set(rows.map((row) => row.version));
    const latest = rows.at(-1)?.version ?? 0;
    const pending = files.filter((file) => !done.has(file.version));
    const late = pending.find((file) => file.version < latest);
    if (late) throw new Error(`${late.name} is numbered below a migration that already ran. Give it the next free number.`);

    const applied: string[] = [];
    for (const file of pending) {
      await client.query("begin");
      try {
        await client.query(file.sql);
        await client.query("insert into public.schema_migrations (version, name, checksum) values ($1, $2, $3)", [
          file.version,
          file.name,
          await checksum(file.sql),
        ]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(`${file.name} failed and was rolled back: ${error instanceof Error ? error.message : "unknown error"}`);
      }
      applied.push(file.name);
    }
    return applied;
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_ID]);
  }
}
