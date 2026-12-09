// `npm run db:seed -- <your company ID>`: copies the demo sales data into your company.
import { Client } from "pg";
import { seedCompany } from "./seed.ts";

const connectionString = process.env.MIGRATE_DATABASE_URL;

async function main(): Promise<void> {
  const orgId = process.argv[2];
  if (!orgId) throw new Error("Usage: npm run db:seed -- <company ID from the whoami tool>");
  if (!connectionString) throw new Error("Set MIGRATE_DATABASE_URL in .env.migrate (see .env.example).");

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
