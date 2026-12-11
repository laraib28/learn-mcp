// `npm run db:anomalies`: runs db/anomalies.sql one statement at a time and prints each result.
// The whole run is inside a transaction that is rolled back, so the data does not change.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";

const connectionString = process.env.MIGRATE_DATABASE_URL;

async function main(): Promise<void> {
  if (!connectionString) throw new Error("Set MIGRATE_DATABASE_URL in .env.migrate (see .env.example).");

  const text = await readFile(join(import.meta.dirname, "..", "db", "anomalies.sql"), "utf8");
  // Good enough for this file, whose statements each end with a semicolon at the end of a line.
  const statements = text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(/;\s*\n/)
    .map((statement) => statement.trim())
    .filter(Boolean);

  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  client.on("error", (error) => console.error(`Connection error: ${error.name}`));
  try {
    await client.connect();
    for (const statement of statements) {
      console.log(`\n${statement};`);
      try {
        const result = await client.query(statement);
        if (result.command === "SELECT") console.table(result.rows);
        else if (result.rowCount !== null) console.log(`-> ${result.rowCount} row(s)`);
      } catch (error) {
        // The insert is expected to fail; the next statement rolls back to the savepoint.
        console.log(`-> ERROR: ${error instanceof Error ? error.message : "unknown"}`);
      }
    }
  } finally {
    // Closing without a commit also rolls back, if the file ever lost its last line.
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not run the queries.");
  process.exitCode = 1;
});
