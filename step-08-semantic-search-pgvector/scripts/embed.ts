// `npm run embed -- <company ID> <policy folder>`: splits the policies in policies/<folder>/ into one
// passage per rule, embeds them (and the company's product descriptions) with Workers AI, and
// loads them into the company's database. Run it again after any change; it replaces what is there.
//   npm run embed -- <company ID> brightline
//   npm run embed -- <company ID> cedar-ridge --dry-run     (reads and splits only: no token, no database)
//
// It runs on your computer, so it calls Workers AI over Cloudflare's REST API. The token is read
// from .env.embed as WORKERS_AI_API_TOKEN (not CLOUDFLARE_API_TOKEN: cf and Wrangler use that name
// for deploys), and is never printed.
import { join } from "node:path";
import { Client } from "pg";
import { embedOverRest, embeddingMode, modelFor } from "../src/embeddings.ts";
import { loadCompany, readPolicyFolder } from "./load-policies.ts";
import { migrateVariable, whereIs } from "./tenant-databases.ts";

const root = join(import.meta.dirname, "..");
const DEDICATED = /^HYPERDRIVE(_[A-Z0-9]+)+$/;

function connect(variable: string): Promise<Client> {
  const url = process.env[variable];
  if (!url) throw new Error(`Set ${variable} in .env.migrate (see .env.example).`);
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  client.on("error", (error) => console.error(`Connection error: ${error.name}`));
  return client.connect().then(() => client);
}

// Which database holds this company: the shared one unless the tenants table there says otherwise.
async function databaseFor(orgId: string): Promise<{ variable: string; tier: string }> {
  const shared = await connect(migrateVariable("HYPERDRIVE"));
  try {
    await shared.query("begin transaction read only");
    await shared.query("select set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await shared.query<{ tier: string; database_binding: string }>(
      "select tier, database_binding from public.tenants where org_id = $1",
      [orgId],
    );
    await shared.query("commit");
    const row = rows[0];
    if (!row) return { variable: migrateVariable("HYPERDRIVE"), tier: "shared" };
    if (row.tier === "enterprise" && DEDICATED.test(row.database_binding)) {
      return { variable: migrateVariable(row.database_binding), tier: "enterprise" };
    }
    if (row.tier === "shared") return { variable: migrateVariable("HYPERDRIVE"), tier: "shared" };
    throw new Error("This company's database setting is not valid.");
  } finally {
    await shared.end();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const [orgId, folder, ...extra] = args.filter((arg) => arg !== "--dry-run");
  if (!orgId || !folder || extra.length > 0) {
    throw new Error("Usage: npm run embed -- <company ID from the whoami tool> <folder in policies/> [--dry-run]");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(orgId)) throw new Error("Give the company ID exactly as the whoami tool shows it.");
  if (!/^[a-z0-9-]+$/.test(folder)) throw new Error("The policy folder is a name such as brightline, not a path.");

  const documents = await readPolicyFolder(join(root, "policies", folder));
  for (const doc of documents) console.log(`${doc.documentId}: "${doc.title}", ${doc.rules.length} rules (lines ${doc.rules.map((r) => r.line).join(", ")})`);
  if (dryRun) {
    console.log("Dry run: nothing was embedded or written.");
    return;
  }

  const mode = embeddingMode(process.env.EMBEDDINGS ?? "workers-ai");
  if (mode === "test") {
    throw new Error("EMBEDDINGS=test is for tests. Loaded into a real database it would make every search meaningless.");
  }
  const token = process.env.WORKERS_AI_API_TOKEN;
  const accountId = process.env.WORKERS_AI_ACCOUNT_ID;
  if (!token || !accountId) throw new Error("Set WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in .env.embed (see .env.example).");

  const { variable, tier } = await databaseFor(orgId);
  console.log(`\nCompany is on the ${tier} tier: loading into ${whereIs(process.env[variable]!, variable)}`);
  const client = await connect(variable);
  try {
    const report = await loadCompany(client, orgId, documents, (texts) => embedOverRest({ accountId, token }, texts), modelFor(mode));
    console.table(report);
    console.log(`Embedded with ${modelFor(mode)}.`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Embedding failed.");
  process.exitCode = 1;
});
