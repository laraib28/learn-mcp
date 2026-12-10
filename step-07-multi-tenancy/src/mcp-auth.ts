import { requireMcpAuth } from "@better-auth/mcp";
import { getAuth } from "./auth";
import { type Denied, resolveTenant, runAsTenant } from "./tenant";

// The guard in front of /mcp. A request gets through only with a valid access token that
// was issued for this server (right signature, issuer, audience and expiry; the checks are done
// by Better Auth's requireMcpAuth). Everything else gets the 401 that tells a client how to sign in.

// A JSON-RPC style error body, like the 401 that requireMcpAuth sends, so clients read both alike.
export function deniedResponse({ status, message }: Denied): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// Wraps the MCP handler: verify the token, resolve the tenant once, then run the handler with
// that tenant available to every tool, resource and prompt.
export function protectMcp(
  env: Env,
  ctx: ExecutionContext,
  serve: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>,
): (request: Request) => Promise<Response> {
  const resource = `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/mcp`;

  return requireMcpAuth(
    getAuth(env),
    async (request, claims) => {
      const resolved = await resolveTenant(env.DB, claims);
      if (!resolved.ok) return deniedResponse(resolved);
      return runAsTenant(resolved.tenant, () => serve(request, env, ctx));
    },
    { resource },
  );
}
