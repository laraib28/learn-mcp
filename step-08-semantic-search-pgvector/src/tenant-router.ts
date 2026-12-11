import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { forTenant } from "./db";
import type { TenantContext, Tier } from "./tenant";

// The one place that turns a company into a database. Tools call tenantTransaction() and never
// learn which tier the company is on or which database answered.
//
//   shared tier      the HYPERDRIVE binding: one database, kept apart by row-level security
//   enterprise tier  the company's own binding, such as HYPERDRIVE_ENTERPRISE, to its own database
//
// Both run the same transaction with the company set (see forTenant), so row-level security
// still applies in a dedicated database.

export type Placement = Readonly<{ tier: Tier; binding: string }>;

const SHARED_BINDING = "HYPERDRIVE";
const DEDICATED_BINDING = /^HYPERDRIVE(_[A-Z0-9]+)+$/;
const SHARED: Placement = Object.freeze({ tier: "shared", binding: SHARED_BINDING });

type TenantRow = { tier: string; database_binding: string };

// No row means shared. A row that makes no sense is an error: guessing "shared" would send an
// enterprise company's orders into the shared database.
export function placementFromRow(row: TenantRow | undefined): Placement {
  if (!row) return SHARED;
  if (row.tier === "shared" && row.database_binding === SHARED_BINDING) return SHARED;
  if (row.tier === "enterprise" && DEDICATED_BINDING.test(row.database_binding)) {
    return Object.freeze({ tier: "enterprise", binding: row.database_binding });
  }
  throw new Error("This company's database setting is not valid.");
}

// Looks the company up in the shared database. tenant.ts calls this at most once per request.
export async function findPlacement(orgId: string): Promise<Placement> {
  const { rows } = await forTenant(
    { orgId },
    (db) => db.query<TenantRow>("select tier, database_binding from public.tenants where org_id = $1", [orgId]),
    { readOnly: true, connectionString: connectionFor(SHARED_BINDING) },
  );
  return placementFromRow(rows[0]);
}

// A binding that is named but not configured is an error, never a fallback to another database.
export function connectionFor(binding: string): string {
  const found = (env as unknown as Record<string, { connectionString?: unknown } | undefined>)[binding];
  if (typeof found?.connectionString !== "string") throw new Error(`The ${binding} binding is not set.`);
  return found.connectionString;
}

// Every database address the Worker has, so the log scrubber can hide all of them.
export function allConnectionStrings(): string[] {
  return Object.keys(env)
    .filter((name) => name === SHARED_BINDING || DEDICATED_BINDING.test(name))
    .map(connectionFor);
}

// The ONLY way a tool reaches business data: one transaction, in the company's own database,
// with the company set for that transaction.
export async function tenantTransaction<T>(
  tenant: Pick<TenantContext, "orgId" | "placement">,
  work: (db: Client) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  const { tier, binding } = await tenant.placement();
  // Shows in `wrangler tail` which database each company reached. The binding is a name, never
  // a connection string.
  console.log(JSON.stringify({ event: "db_route", orgId: tenant.orgId, tier, binding }));
  return forTenant(tenant, work, { ...options, connectionString: connectionFor(binding) });
}
