// Runs once, in Node, before the database tests: empties the test database, applies every
// migration, and lets the read-only role sign in for this run only.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, escapeLiteral } from "pg";
import { migrate } from "../../scripts/migrations";
import { testDatabaseUrl } from "./target";

const folder = join(import.meta.dirname, "..", "..", "db", "migrations");

async function asOwner(work: (db: Client) => Promise<void>): Promise<void> {
  const db = new Client({ connectionString: testDatabaseUrl().href, connectionTimeoutMillis: 30_000 });
  db.on("error", (error) => console.error(`Connection error: ${error.name}`));
  await db.connect();
  try {
    await work(db);
  } finally {
    await db.end();
  }
}

export default async function setup() {
  const password = process.env.TEST_APP_PASSWORD;
  if (!password) throw new Error("No password for the test run.");

  await asOwner(async (db) => {
    await db.query("drop schema if exists staging cascade; drop schema if exists public cascade; create schema public");
    const names = (await readdir(folder)).filter((name) => name.endsWith(".sql"));
    const files = await Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(folder, name), "utf8") })));
    const applied = await migrate(db, files);
    if (applied.length !== files.length) throw new Error("Not every migration ran on the empty database.");
    // The tests prepare and check data as the owner. Neon's owner bypasses row-level security (it is in
    // neon_superuser), which also lets the query check run tool queries "without the policy".
    const owner = await db.query<{ rolbypassrls: boolean }>("select rolbypassrls from pg_roles where rolname = current_user");
    if (!owner.rows[0]?.rolbypassrls) throw new Error("The test database's owner role must have BYPASSRLS (Neon's default owner does).");
    await db.query(`alter role stockroom_app with login password ${escapeLiteral(password)}`);
  });

  // Teardown: the role can no longer sign in.
  return () => asOwner(async (db) => void (await db.query("alter role stockroom_app with nologin password null")));
}
