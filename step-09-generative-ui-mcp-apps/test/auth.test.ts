import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { setupDatabase } from "./helpers";
import { isAllowedMetadataUrl } from "../src/cimd-fetch";

// The Worker runs with the BETTER_AUTH_URL from wrangler.jsonc, and its issuer is that plus /api/auth.
const ORIGIN = env.BETTER_AUTH_URL;
const get = (path: string) => exports.default.fetch(`${ORIGIN}${path}`, { headers: { host: new URL(ORIGIN).host } });

beforeAll(setupDatabase);

describe("discovery metadata", () => {
  it("advertises the authorization server, with Client ID Metadata Documents and the registration fallback", async () => {
    const response = await get("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("describes /mcp as the protected resource and points to the authorization server", async () => {
    const response = await get("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
    expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
  });

  it("publishes the signing keys that /mcp will check tokens against", async () => {
    const response = await get("/api/auth/jwks");
    expect(response.status).toBe(200);
    const { keys } = (await response.json()) as { keys: { kty: string }[] };
    expect(keys.length).toBeGreaterThan(0);
  });
});

describe("first sign-in", () => {
  it("creates a personal company with the new user as its admin", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { host: new URL(ORIGIN).host, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ name: "Ali Raza", email: "ali@example.com", password: "a-long-test-password" }),
    });
    expect(response.status).toBe(200);
    const { user } = (await response.json()) as { user: { id: string } };

    // The company is created just after the user, so give it a moment.
    let row: { role: string; name: string } | null = null;
    for (let attempt = 0; attempt < 20 && !row; attempt++) {
      row = await env.DB.prepare(
        "select m.role as role, o.name as name from member m join organization o on o.id = m.organizationId where m.userId = ?",
      )
        .bind(user.id)
        .first();
      if (!row) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(row).toEqual({ role: "admin", name: "Ali Raza's company" });
  });
});

describe("client metadata downloads", () => {
  it("allows public HTTPS addresses", () => {
    expect(isAllowedMetadataUrl(new URL("https://chatgpt.com/oauth/client.json"))).toBe(true);
  });

  it.each([
    "http://example.com/client.json",
    "https://localhost/client.json",
    "https://127.0.0.1/client.json",
    "https://10.0.0.5/client.json",
    "https://192.168.1.10/client.json",
    "https://169.254.169.254/latest",
    "https://[::1]/client.json",
    "https://printer.local/client.json",
  ])("refuses %s", (address) => {
    expect(isAllowedMetadataUrl(new URL(address))).toBe(false);
  });
});
