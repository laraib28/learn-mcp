// `npm run db:tenant -- <company ID> enterprise HYPERDRIVE_ENTERPRISE`: gives a company its own
// database. `-- <company ID> shared` moves it back. It only changes where the server LOOKS: it
// does not move any rows, so do it before the company has data, or copy the data first.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { hyperdriveBindings } from "./tenant-databases.ts";

const usage = "Usage: npm run db:tenant -- <company ID> shared\n   or: npm run db:tenant -- <company ID> enterprise <binding>";

async function main(): Promise<void> {
  const [orgId, tier, named] = process.argv.slice(2);
  if (!orgId || !/^[A-Za-z0-9_-]+$/.test(orgId) || (tier !== "shared" && tier !== "enterprise")) throw new Error(usage);
  const binding = tier === "shared" ? "HYPERDRIVE" : named;
  const bindings = hyperdriveBindings(await readFile(join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8"));
  if (!binding || (tier === "enterprise" && binding === "HYPERDRIVE") || !bindings.includes(binding)) {
    throw new Error(`${usage}\nDedicated bindings in wrangler.jsonc: ${bindings.filter((b) => b !== "HYPERDRIVE").join(", ") || "none"}`);
  }

  // The tenants table is read from the shared database, so that is where the row goes.
  const connectionString = process.env.MIGRATE_DATABASE_URL;
  if (!connectionString) throw new Error("Set MIGRATE_DATABASE_URL in .env.migrate (see .env.example).");

  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  client.on("error", (error) => console.error(`Connection error: ${error.name}`));
  try {
    await client.connect();
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      `insert into public.tenants (org_id, tier, database_binding) values ($1, $2, $3)
       on conflict (org_id) do update set tier = excluded.tier, database_binding = excluded.database_binding`,
      [orgId, tier, binding],
    );
    await client.query("commit");
    console.log(`Company ${orgId} is now on the ${tier} tier (${binding}).`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Nothing was changed.");
  process.exitCode = 1;
});
