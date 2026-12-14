import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { TenantContext } from "./tenant";

// The business database is Neon Postgres. D1 stays for sign-in data only.

// An error's code (such as "28P01", wrong password) or its type. Never its message: a driver's
// message can quote the host, the user or the data, and logs are not the place for those.
function kind(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return error instanceof Error ? error.name : "unknown";
}

// Opens one connection, runs the work, and always closes it. A Worker may not reuse a socket
// opened by another request, so there is no pool or shared client here. Hyperdrive keeps the real
// connections to Neon open, so a new Client per request is cheap.
//
// Hyperdrive pools in transaction mode: two requests can share one real connection, one after
// the other. Anything set for the "session" would leak to the next request. Only settings made
// inside a transaction, with set_config(..., true), are safe (see forTenant, added later).
export async function withDatabase<T>(
  work: (db: Client) => Promise<T>,
  connectionString: string | undefined = env.HYPERDRIVE?.connectionString,
): Promise<T> {
  if (!connectionString) throw new Error("The HYPERDRIVE binding is not set.");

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

// Every business query goes through this (tools call it through the tenant router, which picks
// the company's database). It opens one transaction, tells Postgres which
// company it is for with set_config('app.tenant_id', $1, true), runs the work, and commits.
//
// The "true" makes the setting local to this transaction: it disappears at commit or rollback.
// That matters because Hyperdrive (and Neon's pooler) hand the same real connection to different
// requests, one after another. A setting made for the whole connection would still be there for
// the next caller, possibly another company (book lesson 19.9).
//
// Row-level security (migration 007) reads that setting, so every query inside only sees and
// writes this company's rows, even one that forgets its own "where org_id = ...".
//
// readOnly: true makes the database itself refuse any write and gives every query the same
// snapshot of the data. Anything that writes leaves it false: its changes commit together, or if
// the work throws, none of them do.
export function forTenant<T>(
  // Only the company is needed here. It comes from the verified sign-in, never from tool input.
  ctx: Pick<TenantContext, "orgId">,
  work: (db: Client) => Promise<T>,
  // connectionString: the company's database. Leave it out for the shared one.
  options: { readOnly?: boolean; connectionString?: string } = {},
): Promise<T> {
  if (typeof ctx.orgId !== "string" || ctx.orgId === "") return Promise.reject(new Error("No company for this request."));
  return withDatabase(async (db) => {
    await db.query(options.readOnly ? "begin transaction isolation level repeatable read read only" : "begin");
    try {
      await db.query("select set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await work(db);
      await db.query("commit");
      return result;
    } catch (error) {
      await db.query("rollback").catch(() => undefined); // the original error is the one to report
      throw error;
    }
  }, options.connectionString);
}
