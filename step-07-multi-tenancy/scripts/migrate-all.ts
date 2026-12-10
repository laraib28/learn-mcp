// `npm run db:migrate:all`: applies db/migrations/ to every tenant database, shared and dedicated.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { migrate, type Migration } from "./migrations.ts";
import { migrateVariable, tenantDatabases, whereIs } from "./tenant-databases.ts";

const root = join(import.meta.dirname, "..");
const folder = join(root, "db", "migrations");

async function migrateOne(url: string, files: Migration[]): Promise<string[]> {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  client.on("error", (error) => console.error(`Connection error: ${error.name}`));
  try {
    await client.connect();
    return await migrate(client, files);
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const databases = tenantDatabases(await readFile(join(root, "wrangler.jsonc"), "utf8"), process.env);
  const names = (await readdir(folder)).filter((name) => name.endsWith(".sql"));
  const files = await Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(folder, name), "utf8") })));

  // One database failing doesn't stop the others, but the run still reports failure.
  const failed: string[] = [];
  for (const { binding, url } of databases) {
    console.log(`\n${binding}: migrating ${whereIs(url, migrateVariable(binding))}`);
    try {
      const applied = await migrateOne(url, files);
      console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Nothing to apply.");
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Migration failed.");
      failed.push(binding);
    }
  }

  if (failed.length > 0) throw new Error(`\nNOT up to date: ${failed.join(", ")}. Fix the cause and run this again.`);
  console.log(`\nAll ${databases.length} databases are up to date.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Migration failed.");
  process.exitCode = 1;
});
