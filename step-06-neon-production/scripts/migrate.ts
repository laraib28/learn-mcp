// `npm run db:migrate`: applies db/migrations/ to the database in MIGRATE_DATABASE_URL.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { migrate } from "./migrations.ts";

const folder = join(import.meta.dirname, "..", "db", "migrations");
const connectionString = process.env.MIGRATE_DATABASE_URL;

// Say which database is about to change, without ever printing the user or password. The URL
// parser's own error would quote the whole string, so it is replaced.
function target(value: string): string {
  try {
    const url = new URL(value);
    return `${url.hostname}${url.pathname}`;
  } catch {
    throw new Error("MIGRATE_DATABASE_URL is not a valid connection string.");
  }
}

async function main(): Promise<void> {
  if (!connectionString) throw new Error("Set MIGRATE_DATABASE_URL in .env.migrate (see .env.example).");
  console.log(`Migrating ${target(connectionString)}`);

  const names = (await readdir(folder)).filter((name) => name.endsWith(".sql"));
  const files = await Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(folder, name), "utf8") })));

  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  client.on("error", (error) => console.error(`Connection error: ${error.name}`));
  try {
    await client.connect();
    const applied = await migrate(client, files);
    console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Nothing to apply.");
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Migration failed.");
  process.exitCode = 1;
});
