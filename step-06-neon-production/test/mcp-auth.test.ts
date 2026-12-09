import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createUser, HOST, ORIGIN, setupDatabase, tokenFor } from "./helpers";

const PROTOCOL = "2026-07-28";

// One MCP tools/call, with whatever Authorization header the test wants (or none).
async function call(authorization: string | undefined, name: string) {
  return exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      host: HOST,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": "tools/call",
      "mcp-name": name,
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL,
          "io.modelcontextprotocol/clientInfo": { name: "auth-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

async function whoAmI(token: string) {
  const response = await call(`Bearer ${token}`, "whoami");
  const body = await response.text();
  expect(response.status, body).toBe(200);
  const data = body.split("\n").filter((line) => line.startsWith("data:")).pop();
  const message = JSON.parse(data ? data.slice(5) : body) as { result: { structuredContent: { userId: string; companyId: string; role: string } } };
  return message.result.structuredContent;
}

beforeAll(setupDatabase);

describe("the /mcp guard", () => {
  it("answers a request with no token with 401 and where to find the sign-in", async () => {
    const response = await call(undefined, "whoami");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    // The client follows this link to learn which authorization server to use.
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("rejects tokens that are garbled, expired, for another server or from another issuer", async () => {
    const { userId, orgId } = await createUser();
    const bad = [
      "not-a-token",
      await tokenFor({ userId, orgId, expiresIn: "-1m" }),
      await tokenFor({ userId, orgId, audience: "https://other.example.com/mcp" }),
      await tokenFor({ userId, orgId, issuer: "https://other.example.com/api/auth" }),
    ];
    for (const token of bad) {
      const response = await call(`Bearer ${token}`, "whoami");
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
    }
  });

  it("lets the CORS preflight through without a token", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "OPTIONS",
      headers: { host: HOST, origin: ORIGIN, "access-control-request-method": "POST" },
    });
    expect(response.status).not.toBe(401);
  });

  it("refuses a valid token that carries no company", async () => {
    const { userId } = await createUser();
    const response = await call(`Bearer ${await tokenFor({ userId })}`, "whoami");
    expect(response.status).toBe(401);
  });

  it("refuses a company the user does not belong to", async () => {
    const mine = await createUser();
    const someoneElse = await createUser();
    const response = await call(`Bearer ${await tokenFor({ userId: mine.userId, orgId: someoneElse.orgId })}`, "whoami");
    expect(response.status).toBe(403);
  });
});

describe("identity inside tools", () => {
  it("gives a tool the user and company from the token, and the role from the database", async () => {
    const { userId, orgId } = await createUser();
    const identity = await whoAmI(await tokenFor({ userId, orgId }));
    expect(identity).toEqual({ userId, companyId: orgId, role: "admin" });
  });

  it("looks the role up on every request, so a demotion applies to the same token", async () => {
    const { userId, orgId } = await createUser();
    const token = await tokenFor({ userId, orgId });
    expect((await whoAmI(token)).role).toBe("admin");

    await env.DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?").bind(userId, orgId).run();
    expect((await whoAmI(token)).role).toBe("member");

    // Removing the membership ends access altogether, even though the token has not expired.
    await env.DB.prepare("delete from member where userId = ? and organizationId = ?").bind(userId, orgId).run();
    expect((await call(`Bearer ${token}`, "whoami")).status).toBe(403);
  });

  it("keeps two requests at the same moment apart", async () => {
    const [a, b] = await Promise.all([createUser(), createUser()]);
    const [seenA, seenB] = await Promise.all([
      whoAmI(await tokenFor(a)),
      whoAmI(await tokenFor(b)),
    ]);
    expect(seenA.userId).toBe(a.userId);
    expect(seenB.userId).toBe(b.userId);
    expect(seenA.companyId).not.toBe(seenB.companyId);
  });
});
