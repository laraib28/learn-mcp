// The whole journey of an employee: connect the server from an AI app, choose "company sign-in",
// sign in at the company's identity provider (a pretend one), and end up with a token for that
// company as a plain member.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { linkSso } from "../scripts/sso-linking";
import { getAuth } from "../src/auth";
import { addMember, createUser, freshAddress, HOST, ORIGIN, setupDatabase, toolAs } from "./helpers";

const IDP = "https://idp.example.com";
const CLIENT_ID = "stockroom-at-acme";
const PROVIDER = "acme-oidc";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

// The Worker keeps one auth instance, made from the first settings it sees. Making it here, before
// any request, configures the whole Worker as if this provider's address had been checked.
const auth = getAuth({ ...env, TRUSTED_IDP_ORIGINS: IDP });

// What the identity provider says about whoever signs in next.
let staff: Record<string, unknown> = {};
let acme: Awaited<ReturnType<typeof createUser>>;

beforeAll(async () => {
  await setupDatabase();
  await pretendIdentityProvider();
  acme = await createUser(); // the company's admin
  const registered = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sso/register`, {
      method: "POST",
      headers: { host: HOST, origin: ORIGIN, cookie: acme.cookie, "content-type": "application/json", ...freshAddress() },
      body: JSON.stringify({ providerId: PROVIDER, issuer: IDP, domain: "acme.test", organizationId: acme.orgId, oidcConfig: { clientId: CLIENT_ID, clientSecret: "shh", pkce: true } }),
    }),
  );
  expect(registered.status, await registered.clone().text()).toBe(200);
  // Stands in for the DNS check, which needs a real domain.
  await env.DB.prepare("update ssoProvider set domainVerified = 1 where providerId = ?").bind(PROVIDER).run();
});

afterAll(() => vi.restoreAllMocks());

async function pretendIdentityProvider() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "idp-key", alg: "ES256", use: "sig" };
  const b64 = (value: string | ArrayBuffer) =>
    btoa(typeof value === "string" ? value : String.fromCharCode(...new Uint8Array(value))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const idToken = async () => {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "idp-key" }))}.${b64(JSON.stringify({ iss: IDP, aud: CLIENT_ID, iat: now, exp: now + 300, ...staff }))}`;
    return `${input}.${b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(input)))}`;
  };

  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== IDP) return real(input, init);
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.pathname === "/.well-known/openid-configuration") {
      return json({
        issuer: IDP,
        authorization_endpoint: `${IDP}/authorize`,
        token_endpoint: `${IDP}/token`,
        jwks_uri: `${IDP}/jwks`,
        userinfo_endpoint: `${IDP}/userinfo`,
        id_token_signing_alg_values_supported: ["ES256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      });
    }
    if (url.pathname === "/userinfo") return json(staff);
    if (url.pathname === "/jwks") return json({ keys: [jwk] });
    if (url.pathname === "/token") return json({ access_token: "idp-access", token_type: "Bearer", id_token: await idToken() });
    return new Response("not found", { status: 404 });
  });
}

// A tiny browser: keeps cookies and never follows a redirect by itself.
function browser() {
  const jar = new Map<string, string>();
  const ip = freshAddress();
  return async (path: string, form?: Record<string, string>) => {
    const response = await exports.default.fetch(new URL(path, ORIGIN).toString(), {
      method: form ? "POST" : "GET",
      redirect: "manual",
      headers: {
        host: HOST,
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
        ...ip,
        // What a real browser says when it is loading a page. Without it, Better Auth thinks a
        // script is calling and answers with JSON instead of a redirect.
        "sec-fetch-mode": "navigate",
        accept: "text/html",
        ...(form ? { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair!.indexOf("=");
      jar.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return response;
  };
}

type Browser = ReturnType<typeof browser>;
const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const location = (response: Response) => new URL(response.headers.get("location")!, ORIGIN);

async function submit(go: Browser, page: URL, fields: Record<string, string>) {
  const text = await (await go(page.pathname + page.search)).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1];
  expect(csrf, text.slice(0, 300)).toBeTruthy();
  return go(page.pathname, { csrf: csrf!, oauth_query: page.search.slice(1), ...fields });
}

// Starts a connection as an AI app would, then signs in with company sign-in. Returns the page the
// person lands on after coming back from the identity provider.
async function companySignIn(go: Browser, email: string) {
  const registered = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { host: HOST, "content-type": "application/json", ...freshAddress() },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
  });
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: "openid offline_access",
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });
  const signInPage = location(await go(`/api/auth/oauth2/authorize?${query}`));

  const toProvider = location(await submit(go, signInPage, { action: "sso", email }));
  expect(toProvider.origin + toProvider.pathname).toBe(`${IDP}/authorize`);

  const back = await go(`/api/auth/sso/callback/${PROVIDER}?code=abc&state=${encodeURIComponent(toProvider.searchParams.get("state")!)}`);
  return { landed: location(back), clientId, verifier };
}

// Presses Allow and swaps the code for a token, then asks the server who that token is.
async function finish(go: Browser, consentPage: URL, clientId: string, verifier: string) {
  expect(consentPage.pathname).toBe("/consent");
  const done = location(await submit(go, consentPage, { decision: "allow" }));
  const response = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { host: HOST, "content-type": "application/x-www-form-urlencoded", ...freshAddress() },
    body: new URLSearchParams({ grant_type: "authorization_code", code: done.searchParams.get("code")!, code_verifier: verifier, client_id: clientId, redirect_uri: CALLBACK, resource: `${ORIGIN}/mcp` }).toString(),
  });
  const { access_token } = (await response.json()) as { access_token: string };
  return (await toolAs(access_token, "whoami")).data as { userId: string; companyId: string; role: string };
}

describe("linking a provider with npm run sso:link", () => {
  // The script talks to the Worker here instead of over the internet.
  const send: Parameters<typeof linkSso>[2] = (url, init) => exports.default.fetch(url, { ...init, headers: { ...init.headers, host: HOST, ...freshAddress() } });
  const settings = async (userId: string, orgId: string) => ({
    SSO_SERVER_URL: ORIGIN,
    SSO_ADMIN_EMAIL: (await env.DB.prepare('select email from "user" where id = ?').bind(userId).first<{ email: string }>())!.email,
    SSO_ADMIN_PASSWORD: "a-long-test-password",
    SSO_COMPANY_ID: orgId,
    SSO_PROVIDER_ID: "beta-oidc",
    SSO_ISSUER: IDP,
    SSO_DOMAIN: "beta.test",
    SSO_CLIENT_ID: CLIENT_ID,
    SSO_CLIENT_SECRET: "never-print-this",
  });

  it("links the admin's company and says what to do next, without printing a secret", async () => {
    const admin = await createUser();
    const lines: string[] = [];
    await linkSso("register", await settings(admin.userId, admin.orgId), send, (line) => lines.push(line));

    const row = await env.DB.prepare("select organizationId, domainVerified from ssoProvider where providerId = 'beta-oidc'").first();
    expect(row).toMatchObject({ organizationId: admin.orgId });
    expect(row?.domainVerified ?? 0).toBeFalsy();
    const printed = lines.join("\n");
    expect(printed).toContain(`${ORIGIN}/api/auth/sso/callback/beta-oidc`);
    expect(printed).toContain("_better-auth-token-beta-oidc.beta.test");
    expect(printed).not.toMatch(/never-print-this|a-long-test-password/);
  });

  it("can't link a company the person doesn't administer", async () => {
    const outsider = await createUser();
    const attempt = linkSso("register", { ...(await settings(outsider.userId, acme.orgId)), SSO_PROVIDER_ID: "hijack" }, send, () => {});
    await expect(attempt).rejects.toThrow("was refused");
    expect(await env.DB.prepare("select 1 from ssoProvider where providerId = 'hijack'").first()).toBeNull();
  });
});

describe("connecting through a company's identity provider", () => {
  it("lands a new employee in that company as a member", async () => {
    staff = { sub: "staff-1", email: "farah@acme.test", email_verified: true, name: "Farah Khan", role: "admin" };
    const go = browser();
    const { landed, clientId, verifier } = await companySignIn(go, "farah@acme.test");

    // One company, so no picker: straight to consent.
    expect(await finish(go, landed, clientId, verifier)).toMatchObject({ companyId: acme.orgId, role: "member" });
  });

  it("asks someone who belongs to two companies to choose", async () => {
    staff = { sub: "staff-2", email: "omar@acme.test", email_verified: true, name: "Omar Ali" };
    // A first connection creates the account, in Acme only.
    const first = browser();
    const one = await companySignIn(first, "omar@acme.test");
    const { userId } = await finish(first, one.landed, one.clientId, one.verifier);
    // Later they are also invited to a second company.
    const other = await createUser();
    await addMember(userId, other.orgId, "admin");

    const go = browser();
    const { landed, clientId, verifier } = await companySignIn(go, "omar@acme.test");
    expect(landed.pathname).toBe("/select-company");
    const picker = await (await go(landed.pathname + landed.search)).text();
    expect(picker).toContain(acme.orgId);
    expect(picker).toContain(other.orgId);

    // Signing in through Acme does not force Acme: the person chooses, and gets their role there.
    const consent = location(await submit(go, landed, { organizationId: other.orgId }));
    expect(await finish(go, consent, clientId, verifier)).toMatchObject({ companyId: other.orgId, role: "admin" });
  });
});
