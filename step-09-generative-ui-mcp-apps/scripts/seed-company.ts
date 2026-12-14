// `npm run db:seed -- <your company ID>`: copies the demo sales data into your company.
// For a company with its own database, add its binding: `-- <company ID> HYPERDRIVE_ENTERPRISE`.
import { Client } from "pg";
import { seedCompany } from "./seed.ts";
import { migrateVariable } from "./tenant-databases.ts";

async function main(): Promise<void> {
  const orgId = process.argv[2];
  if (!orgId) throw new Error("Usage: npm run db:seed -- <company ID from the whoami tool>");
  const variable = migrateVariable(process.argv[3] ?? "HYPERDRIVE");
  const connectionString = process.env[variable];
  if (!connectionString) throw new Error(`Set ${variable} in .env.migrate (see .env.example).`);

  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  client.on("error", (error) => console.error(`Connection error: ${error.name}`));
  try {
    await client.connect();
    console.table(await seedCompany(client, orgId));
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Seeding failed.");
  process.exitCode = 1;
});
