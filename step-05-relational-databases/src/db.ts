import { env } from "cloudflare:workers";
import { Client } from "pg";

// The business database is Neon Postgres. D1 stays for sign-in data only.

// An error's code (such as "28P01", wrong password) or its type. Never its message: a driver's
// message can quote the host, the user or the data, and logs are not the place for those.
function kind(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return error instanceof Error ? error.name : "unknown";
}

// Opens one connection, runs the work, and always closes it. A Worker may not reuse a socket
// opened by another request, so there is no pool or shared client here. Step 6 adds Hyperdrive,
// which keeps the real connections open for us.
export async function withDatabase<T>(
  work: (db: Client) => Promise<T>,
  connectionString: string | undefined = env.DATABASE_URL,
): Promise<T> {
  if (!connectionString) throw new Error("DATABASE_URL is not set.");

  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000, query_timeout: 15_000 });
  // pg reports a connection dropped between queries as an "error" event. An event with no
  // listener is thrown as an unhandled error, so every client gets one.
  client.on("error", (error) => {
    console.error(JSON.stringify({ event: "db_connection_error", kind: kind(error) }));
  });

  try {
    await client.connect();
    return await work(client);
  } finally {
    // A failure while closing must not replace the result, or the real error, of the work.
    await client.end().catch((error: unknown) => {
      console.error(JSON.stringify({ event: "db_close_error", kind: kind(error) }));
    });
  }
}

// For tools that only read. The database itself refuses any write inside this transaction, and
// every query in it sees the data as it was at one moment.
export function readDatabase<T>(work: (db: Client) => Promise<T>): Promise<T> {
  return withDatabase(async (db) => {
    await db.query("begin transaction isolation level repeatable read read only");
    const result = await work(db);
    await db.query("commit");
    return result;
  });
}
