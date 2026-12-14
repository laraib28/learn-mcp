import { env, exports } from "cloudflare:workers";
import schema from "../migrations/0001_better_auth.sql?raw";
import rateLimitSchema from "../migrations/0002_rate_limit.sql?raw";
import ssoSchema from "../migrations/0003_sso.sql?raw";
import { getAuth } from "../src/auth";

// The Worker's public address from wrangler.jsonc. Its issuer is this plus /api/auth, and the MCP
// resource (the token audience) is this plus /mcp.
export const ORIGIN = env.BETTER_AUTH_URL;
export const HOST = new URL(ORIGIN).host;

// Creates the auth tables once, from the same SQL that `wrangler d1 migrations apply` runs.
export async function setupDatabase(): Promise<void> {
  const existing = await env.DB.prepare("select name from sqlite_master where name = 'user'").first();
  if (existing) return;
  for (const sql of [schema, rateLimitSchema, ssoSchema]) {
    await env.DB.exec(sql.split("\n").filter((line: string) => line.trim()).join("\n"));
  }
}

let counter = 0;

// Sign-in routes are rate limited per IP address, so each test user comes from its own address.
// (Cloudflare tells the Worker the caller's address in this header.)
export function freshAddress(): { "cf-connecting-ip": string } {
  const n = ++counter + Math.floor(Math.random() * 60_000);
  return { "cf-connecting-ip": `198.51.${(n >> 8) & 255}.${n & 255}` };
}

// Signs a user up through the real route, which also creates their personal company.
export async function createUser(): Promise<{ userId: string; orgId: string; cookie: string }> {
  const email = `person-${++counter}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const response = await exports.default.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { host: HOST, origin: ORIGIN, "content-type": "application/json", ...freshAddress() },
    body: JSON.stringify({ name: "Test Person", email, password: "a-long-test-password" }),
  });
  if (response.status !== 200) throw new Error(`Sign-up failed: ${response.status} ${await response.text()}`);
  const { user } = (await response.json()) as { user: { id: string } };
  // The sign-in cookie, for tests that act as this user in a browser.
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

  // The personal company is created just after the user, so wait for it.
  for (let attempt = 0; attempt < 40; attempt++) {
    const row = await env.DB.prepare("select organizationId from member where userId = ?").bind(user.id).first<{ organizationId: string }>();
    if (row) return { userId: user.id, orgId: row.organizationId, cookie };
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The personal company was not created.");
}

type TokenOptions = { userId: string; orgId?: string; audience?: string; issuer?: string; expiresIn?: string };

// A real access token, signed with the Worker's own signing key, shaped like the ones the
// authorization server issues (it has to carry azp, the client that asked for it).
export async function tokenFor({ userId, orgId, audience = `${ORIGIN}/mcp`, issuer = `${ORIGIN}/api/auth`, expiresIn = "5m" }: TokenOptions): Promise<string> {
  const { token } = await getAuth(env).api.signJWT({
    body: {
      payload: { sub: userId, azp: "test-client", scope: "openid", ...(orgId ? { org_id: orgId } : {}) },
      overrideOptions: { jwt: { issuer, audience, expirationTime: expiresIn } },
    },
  });
  return token;
}

// Adds an existing user to a company with a role, as an invitation would.
export async function addMember(userId: string, orgId: string, role: "member" | "admin"): Promise<void> {
  await env.DB.prepare("insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID().replaceAll("-", ""), orgId, userId, role, new Date().toISOString())
    .run();
}

export type ToolReply = { isError: boolean; text: string; data: unknown };

// Calls an MCP method as whoever owns the token, and returns the JSON-RPC message.
export async function mcpAs(token: string, method: string, params: Record<string, unknown>, name?: string) {
  const protocol = "2026-07-28";
  const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      host: HOST,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": protocol,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": protocol,
          "io.modelcontextprotocol/clientInfo": { name: "isolation-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const body = await response.text();
  const data = body.split("\n").filter((line) => line.startsWith("data:")).pop();
  return JSON.parse(data ? data.slice(5) : body) as {
    result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: unknown };
    error?: { code: number; message: string };
  };
}

// Calls a tool as whoever owns the token.
export async function toolAs(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
  const message = await mcpAs(token, "tools/call", { name, arguments: args }, name);
  return {
    isError: message.result?.isError ?? false,
    text: message.result?.content?.[0]?.text ?? "",
    data: message.result?.structuredContent,
  };
}
