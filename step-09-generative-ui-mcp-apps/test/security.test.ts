import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { createUser, freshAddress, HOST, ORIGIN, setupDatabase, tokenFor, toolAs } from "./helpers";

const ISSUER = `${ORIGIN}/api/auth`;
const AUDIENCE = `${ORIGIN}/mcp`;

beforeAll(setupDatabase);

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  exports.default.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { host: HOST, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

// A call to /mcp with a hand-made Authorization header, to see which tokens get in.
async function mcpStatus(token: string): Promise<number> {
  const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      host: HOST,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  await response.text();
  return response.status;
}

const base64url = (value: string | ArrayBuffer) =>
  btoa(typeof value === "string" ? value : String.fromCharCode(...new Uint8Array(value)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

function claimsFor(userId: string, orgId: string) {
  const now = Math.floor(Date.now() / 1000);
  return { sub: userId, org_id: orgId, azp: "attacker", iss: ISSUER, aud: AUDIENCE, iat: now, exp: now + 300 };
}

describe("forged and borrowed tokens", () => {
  it("refuses a token whose algorithm is none", async () => {
    const { userId, orgId } = await createUser();
    const token = `${base64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${base64url(JSON.stringify(claimsFor(userId, orgId)))}.`;
    expect(await mcpStatus(token)).toBe(401);
  });

  it("refuses a token signed with the shared secret (HS256 instead of the server's key)", async () => {
    const { userId, orgId } = await createUser();
    const signingInput = `${base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${base64url(JSON.stringify(claimsFor(userId, orgId)))}`;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.BETTER_AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
    expect(await mcpStatus(`${signingInput}.${base64url(signature)}`)).toBe(401);
  });

  it("refuses a real token with its signature tampered with", async () => {
    const { userId, orgId } = await createUser();
    const [header, payload, signature] = (await tokenFor({ userId, orgId })).split(".");
    const flipped = signature!.startsWith("A") ? `B${signature!.slice(1)}` : `A${signature!.slice(1)}`;
    expect(await mcpStatus(`${header}.${payload}.${flipped}`)).toBe(401);
  });

  it("refuses the user's own session token, which was not issued for this server", async () => {
    const response = await post("/api/auth/sign-up/email", { name: "Session Holder", email: `s-${crypto.randomUUID()}@example.com`, password: "a-long-test-password" }, { origin: ORIGIN, ...freshAddress() });
    const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const tokenResponse = await exports.default.fetch(`${ORIGIN}/api/auth/token`, { headers: { host: HOST, cookie } });
    expect(tokenResponse.status).toBe(200);
    const { token } = (await tokenResponse.json()) as { token: string };
    expect(await mcpStatus(token)).toBe(401);
  });

  it("accepts a correctly signed token (so the refusals above are about the token, not the setup)", async () => {
    const user = await createUser();
    const reply = await toolAs(await tokenFor(user), "whoami");
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(user.userId);
  });
});

describe("redirect URIs", () => {
  const register = (redirectUri: string) =>
    post("/api/auth/oauth2/register", {
      client_name: "Test client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });

  it.each(["http://evil.example/callback", "javascript:alert(1)", "https://example.com/cb#fragment", "ftp://example.com/cb"])(
    "refuses to register %s",
    async (uri) => {
      const response = await register(uri);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
    },
  );

  it("registers an https callback, with PKCE required", async () => {
    const response = await register("https://claude.ai/api/mcp/auth_callback");
    expect(response.status).toBe(201);
    const client = (await response.json()) as { client_id: string; token_endpoint_auth_method: string };
    expect(client.token_endpoint_auth_method).toBe("none");
    const stored = await env.DB.prepare("select requirePKCE from oauthClient where clientId = ?").bind(client.client_id).first<{ requirePKCE: number | null }>();
    // null means "use the default", which is to require PKCE.
    expect(stored?.requirePKCE ?? 1).toBe(1);
  });

  it("only offers the grants it needs", async () => {
    const metadata = (await (await exports.default.fetch(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`, { headers: { host: HOST } })).json()) as {
      grant_types_supported: string[];
      code_challenge_methods_supported: string[];
    };
    expect(metadata.grant_types_supported.sort()).toEqual(["authorization_code", "refresh_token"]);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
  });
});

describe("browser requests from other sites", () => {
  it("refuses a sign-in posted from another origin", async () => {
    const response = await post("/api/auth/sign-in/email", { email: "nobody@example.com", password: "whatever-long-password" }, { origin: "https://evil.example" });
    expect(response.status).toBe(403);
  });

  it("does not let the browser's cookie stand in for a token on /mcp", async () => {
    const response = await post("/api/auth/sign-up/email", { name: "Cookie Holder", email: `c-${crypto.randomUUID()}@example.com`, password: "a-long-test-password" }, { origin: ORIGIN, ...freshAddress() });
    const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const mcp = await exports.default.fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { host: HOST, cookie, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    expect(mcp.status).toBe(401);
  });
});

describe("sign-in rate limit", () => {
  it("slows repeated wrong passwords from one address, counting them in D1", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const response = await post("/api/auth/sign-in/email", { email: "victim@example.com", password: "wrong-password-123" }, { origin: ORIGIN, "cf-connecting-ip": "203.0.113.7" });
      statuses.push(response.status);
    }
    expect(statuses).toContain(429);
    const row = await env.DB.prepare("select count(*) as n from rateLimit").first<{ n: number }>();
    expect(row?.n).toBeGreaterThan(0);
  });
});

describe("the signing secret", () => {
  const settings = { DB: env.DB, BETTER_AUTH_URL: ORIGIN, TRUSTED_IDP_ORIGINS: "" };

  it.each(["", "too-short", "replace-with-a-long-random-string-0123456789"])("refuses to start with %j", (secret) => {
    expect(() => createAuth({ ...settings, BETTER_AUTH_SECRET: secret })).toThrow(/at least 32 characters/);
  });

  it("answers a member's tool call without exposing the secret anywhere", async () => {
    const reply = await toolAs(await tokenFor(await createUser()), "whoami");
    expect(JSON.stringify(reply)).not.toContain(env.BETTER_AUTH_SECRET);
  });
});
