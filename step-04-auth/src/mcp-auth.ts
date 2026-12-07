import { requireMcpAuth } from "@better-auth/mcp";
import type { JWTPayload } from "jose";
import { getAuth, ORG_CLAIM } from "./auth";
import { type Identity, runAsUser } from "./identity";

// The guard in front of /mcp. A request gets through only with a valid access token that
// was issued for this server (right signature, issuer, audience and expiry; the checks are done
// by Better Auth's requireMcpAuth). Everything else gets the 401 that tells a client how to sign in.

type Denied = { ok: false; status: number; error: string; message: string };
type Allowed = { ok: true; identity: Identity };

// A JSON-RPC style error body, like the 401 that requireMcpAuth sends, so clients read both alike.
function deny(status: number, error: string, message: string): Denied {
  return { ok: false, status, error, message };
}

export function deniedResponse({ status, message }: Denied): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// Turns verified token claims into an Identity.
// - The user is the token's subject, and the company is the claim added when they connected.
// - The role is NOT taken from the token. It is read from the membership table on every request,
//   so removing someone or demoting them takes effect on their next call.
export async function identityFromClaims(db: D1Database, claims: JWTPayload): Promise<Allowed | Denied> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims[ORG_CLAIM] === "string" ? (claims[ORG_CLAIM] as string) : "";
  if (!userId || !orgId) {
    // A token with no company can't be used. The client must sign in again to get one.
    return deny(401, "invalid_token", "This token has no company. Disconnect and connect again, and choose a company.");
  }

  const row = await db
    .prepare("select role from member where userId = ? and organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) {
    return deny(403, "access_denied", "You are no longer a member of this company. Connect again and choose another company.");
  }

  // owner is not used here, but would be at least an admin. Any other role gets the least access.
  const role = row.role === "admin" || row.role === "owner" ? "admin" : "member";
  return { ok: true, identity: { userId, orgId, role } };
}

// Wraps the MCP handler: verify the token, work out who is calling, then run the handler with
// that identity available to the tools.
export function protectMcp(
  env: Env,
  ctx: ExecutionContext,
  serve: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>,
): (request: Request) => Promise<Response> {
  const resource = `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/mcp`;

  return requireMcpAuth(
    getAuth(env),
    async (request, claims) => {
      const result = await identityFromClaims(env.DB, claims);
      if (!result.ok) return deniedResponse(result);
      return runAsUser(result.identity, () => serve(request, env, ctx));
    },
    { resource },
  );
}
