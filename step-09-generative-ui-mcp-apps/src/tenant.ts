import { AsyncLocalStorage } from "node:async_hooks";
import type { JWTPayload } from "jose";
import { ORG_CLAIM } from "./auth";
import { findPlacement, type Placement } from "./tenant-router";

// The one place that decides which company a request is for, and what the caller may do there.
//
// Two separate questions:
//   membership  which company's data may this call touch?
//   role        what may this call do there?
// The company comes only from the verified token, chosen when the user connected. A token speaks
// for that one company for its whole life: to work in another, the user connects again. No tool
// takes a company or user as an argument, because a model can be talked into sending any value.

export type Role = "member" | "admin";
// Where the company's data lives (see TENANCY.md).
export type Tier = "shared" | "enterprise";

export type TenantContext = Readonly<{
  orgId: string;
  userId: string;
  // Read from the database on this request, so a demotion applies on the next call.
  role: Role;
  // The company's tier and database. Looked up the first time a request needs its data, then
  // kept for the rest of that request. Only the tenant router calls this.
  placement: () => Promise<Placement>;
  // New for every request. It ties background work back to the request that started it.
  requestId: string;
}>;

export type Denied = { ok: false; status: number; error: string; message: string };
export type Resolved = { ok: true; tenant: TenantContext } | Denied;

function deny(status: number, error: string, message: string): Denied {
  return { ok: false, status, error, message };
}

// Turns verified token claims into the tenant context. Call it only with claims whose signature,
// issuer, audience and expiry have already been checked (see mcp-auth.ts).
export async function resolveTenant(db: D1Database, claims: JWTPayload): Promise<Resolved> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims[ORG_CLAIM] === "string" ? (claims[ORG_CLAIM] as string) : "";
  if (!userId || !orgId) {
    // A token with no company can't be used. The client must sign in again to get one.
    return deny(401, "invalid_token", "This token has no company. Disconnect and connect again, and choose a company.");
  }

  // Asked on every request, never remembered: a removed member's token is still validly signed
  // until it expires, and this is what stops it.
  const membership = await db
    .prepare("select role from member where userId = ? and organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!membership) {
    return deny(403, "access_denied", "You are no longer a member of this company. Connect again and choose another company.");
  }

  // owner is not used here, but would be at least an admin. Any other role gets the least access.
  const role: Role = membership.role === "admin" || membership.role === "owner" ? "admin" : "member";
  // Not looked up yet, so signing in and tools that need no business data work without it.
  let found: Promise<Placement> | undefined;
  const placement = () => (found ??= findPlacement(orgId));

  // Frozen, so no handler can change which company the rest of the request acts for.
  return { ok: true, tenant: Object.freeze({ orgId, userId, role, placement, requestId: crypto.randomUUID() }) };
}

// Each request runs inside its own store, so two requests that overlap never see each other's
// tenant, and nothing is kept in a variable between requests.
const storage = new AsyncLocalStorage<TenantContext>();

export function runAsTenant<T>(tenant: TenantContext, work: () => T): T {
  return storage.run(tenant, work);
}

// Wraps a tool, resource or prompt handler so it receives the tenant as its first argument.
// Every handler is registered through this. It throws if there is no tenant, which cannot happen
// for requests that passed the /mcp guard, so a throw means a handler ran outside a request.
export function withTenant<Args extends unknown[], Result>(
  handler: (tenant: TenantContext, ...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => {
    const tenant = storage.getStore();
    if (!tenant) throw new Error("No signed-in user for this request.");
    return handler(tenant, ...args);
  };
}

// ---- Names that carry the company ----

// ":" separates the parts of a name. A part containing one could spell another company's name
// (or make two different lists of parts into the same key), so it is refused.
function part(value: string): string {
  if (typeof value !== "string" || value === "" || value.includes(":")) {
    throw new Error("A tenant name part must be a non-empty string without ':'.");
  }
  return value;
}

// A Workers KV key (or cache key) that belongs to one company: org:<orgId>:settings
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: [string, ...string[]]): string {
  if (parts.length === 0) throw new Error("A tenant key needs at least one part after the company.");
  return ["org", part(ctx.orgId), ...parts.map(part)].join(":");
}

// The name of the Durable Object that holds one user's state in one company.
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${part(ctx.orgId)}:user:${part(ctx.userId)}`;
}

// What travels with queue messages, Workflow params, tasks and events. It deliberately has no
// role: background work can run long after the request, so its handler must check the user's
// current membership and role before it changes anything.
export type TenantEnvelope = Readonly<{ orgId: string; userId: string; requestId: string }>;

// Picks exactly those three fields, so nothing else in the context travels along by accident.
export function tenantEnvelope({ orgId, userId, requestId }: TenantContext): TenantEnvelope {
  return { orgId, userId, requestId };
}
