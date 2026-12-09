import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuth } from "../src/auth";
import { addMember, createUser, freshAddress, HOST, ORIGIN, setupDatabase } from "./helpers";

// A company's own identity provider (here a pretend one at idp.example.com) is registered by a
// company admin, proven with DNS, and then its staff sign in. These tests stand in for the
// identity provider by answering the few web requests Better Auth makes to it.
const IDP = "https://idp.example.com";
const CLIENT_ID = "stockroom-at-acme";

// The Worker as configured for a company whose identity provider Stockroom has checked.
const auth = createAuth({ ...env, TRUSTED_IDP_ORIGINS: IDP });
// And as deployed with no providers vetted yet.
const authWithNoProviders = createAuth({ ...env, TRUSTED_IDP_ORIGINS: "" });

beforeAll(setupDatabase);
afterEach(() => vi.restoreAllMocks());

type Called = ReturnType<typeof createAuth>;

function call(instance: Called, path: string, init: { method?: string; cookie?: string; body?: unknown } = {}) {
  return instance.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: {
        host: HOST,
        origin: ORIGIN,
        "content-type": "application/json",
        ...freshAddress(),
        ...(init.cookie ? { cookie: init.cookie } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    }),
  );
}

function providerBody(organizationId: string, providerId = "acme") {
  return {
    providerId,
    issuer: IDP,
    domain: "acme.test",
    organizationId,
    oidcConfig: { clientId: CLIENT_ID, clientSecret: "shh", pkce: true },
  };
}

// The pretend identity provider: a discovery document, a signing key and a token endpoint.
async function pretendIdentityProvider(claims: Record<string, unknown>) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "idp-key", alg: "ES256", use: "sig" };
  const b64 = (value: string | ArrayBuffer) =>
    btoa(typeof value === "string" ? value : String.fromCharCode(...new Uint8Array(value))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

  async function idToken() {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "idp-key" }))}.${b64(JSON.stringify({ iss: IDP, aud: CLIENT_ID, iat: now, exp: now + 300, ...claims }))}`;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(input));
    return `${input}.${b64(signature)}`;
  }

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
    if (url.pathname === "/userinfo") return json({ sub: claims.sub, email: claims.email, email_verified: claims.email_verified, name: claims.name });
    if (url.pathname === "/jwks") return json({ keys: [jwk] });
    if (url.pathname === "/token") return json({ access_token: "idp-access", token_type: "Bearer", id_token: await idToken() });
    return new Response("not found", { status: 404 });
  });
}

async function registerProvider(admin: { cookie: string; orgId: string }, providerId = `acme-${crypto.randomUUID().slice(0, 8)}`) {
  await pretendIdentityProvider({});
  return call(auth, "/sso/register", { cookie: admin.cookie, body: providerBody(admin.orgId, providerId) });
}

const countProviders = async (organizationId: string) =>
  (await env.DB.prepare("select count(*) as n from ssoProvider where organizationId = ?").bind(organizationId).first<{ n: number }>())?.n ?? 0;

describe("who may register an identity provider", () => {
  it("lets a company admin register one, and starts it unverified", async () => {
    const admin = await createUser();
    const response = await registerProvider(admin, "acme-first");
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as { domainVerificationToken?: string };
    // The company must publish this value in DNS before anyone can sign in through the provider.
    expect(body.domainVerificationToken).toBeTruthy();
    const row = await env.DB.prepare("select domainVerified, organizationId from ssoProvider where providerId = 'acme-first' and organizationId = ?").bind(admin.orgId).first<{ domainVerified: number | null; organizationId: string }>();
    expect(row?.organizationId).toBe(admin.orgId);
    expect(row?.domainVerified ?? 0).toBe(0);
  });

  it("insists the provider belongs to a company", async () => {
    const admin = await createUser();
    await pretendIdentityProvider({});
    const { organizationId: _dropped, ...withoutCompany } = providerBody(admin.orgId, "no-company");
    const response = await call(auth, "/sso/register", { cookie: admin.cookie, body: withoutCompany });
    expect(response.status).toBe(400);
  });

  it("refuses a plain member of the company", async () => {
    const admin = await createUser();
    const member = await createUser();
    await addMember(member.userId, admin.orgId, "member");
    await pretendIdentityProvider({});
    const response = await call(auth, "/sso/register", { cookie: member.cookie, body: providerBody(admin.orgId, "by-member") });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await countProviders(admin.orgId)).toBe(0);
  });

  it("refuses an admin of a different company", async () => {
    const victim = await createUser();
    const stranger = await createUser();
    await pretendIdentityProvider({});
    const response = await call(auth, "/sso/register", { cookie: stranger.cookie, body: providerBody(victim.orgId, "hijack") });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await countProviders(victim.orgId)).toBe(0);
  });

  it("refuses a provider at an address Stockroom has not checked", async () => {
    const admin = await createUser();
    await pretendIdentityProvider({});
    const response = await call(authWithNoProviders, "/sso/register", { cookie: admin.cookie, body: providerBody(admin.orgId, "unvetted") });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await countProviders(admin.orgId)).toBe(0);
  });

  it("does not let a provider be edited in place", async () => {
    const admin = await createUser();
    await registerProvider(admin, "editable");
    const response = await call(auth, "/sso/update-provider", { cookie: admin.cookie, body: { providerId: "editable", domain: "victim.test" } });
    expect(response.status).toBeGreaterThanOrEqual(400);
    const row = await env.DB.prepare("select domain from ssoProvider where providerId = 'editable'").first<{ domain: string }>();
    expect(row?.domain).toBe("acme.test");
  });
});

describe("signing in through a company's identity provider", () => {
  async function verifiedProvider() {
    const admin = await createUser();
    const providerId = `acme-${crypto.randomUUID().slice(0, 8)}`;
    const registered = await registerProvider(admin, providerId);
    expect(registered.status, await registered.clone().text()).toBe(200);
    return { admin, providerId };
  }

  const signInWith = (providerId: string) =>
    call(auth, "/sign-in/sso", { body: { providerId, callbackURL: "/", requestSignUp: true } });

  it("refuses sign-in until the company has proved it owns the domain", async () => {
    const { providerId } = await verifiedProvider();
    const response = await signInWith(providerId);
    expect(response.status).toBe(401);
  });

  it("sends the browser to the identity provider once the domain is verified, with PKCE", async () => {
    const { admin, providerId } = await verifiedProvider();
    await env.DB.prepare("update ssoProvider set domainVerified = 1 where organizationId = ?").bind(admin.orgId).run();

    const response = await signInWith(providerId);
    expect(response.status, await response.clone().text()).toBe(200);
    const { url } = (await response.json()) as { url: string };
    const redirect = new URL(url);
    expect(redirect.origin + redirect.pathname).toBe(`${IDP}/authorize`);
    expect(redirect.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(redirect.searchParams.get("code_challenge_method")).toBe("S256");
    expect(redirect.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/sso/callback/${providerId}`);
  });

  it("adds staff to the company as members and keeps the identity provider's say about roles out of it", async () => {
    // Use a provider of our own so the previous tests' rows can't interfere.
    const admin = await createUser();
    await pretendIdentityProvider({ sub: "acme-staff-1", email: "farah@acme.test", email_verified: true, name: "Farah Khan", role: "admin", groups: ["owners"] });
    expect((await call(auth, "/sso/register", { cookie: admin.cookie, body: providerBody(admin.orgId, "acme-staff") })).status).toBe(200);
    await env.DB.prepare("update ssoProvider set domainVerified = 1 where providerId = 'acme-staff'").run();

    const start = await call(auth, "/sign-in/sso", { body: { providerId: "acme-staff", callbackURL: "/", requestSignUp: true } });
    expect(start.status, await start.clone().text()).toBe(200);
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get("state")!;
    const stateCookie = start.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    const callback = await call(auth, `/sso/callback/acme-staff?code=abc&state=${encodeURIComponent(state)}`, { cookie: stateCookie });
    expect([301, 302, 303, 307, 308], await callback.clone().text()).toContain(callback.status);
    expect(callback.headers.get("location") ?? "").not.toContain("error");

    const user = await env.DB.prepare("select id from user where email = 'farah@acme.test'").first<{ id: string }>();
    expect(user, "the staff member's account should exist").not.toBeNull();

    // A plain member of the company that registered the provider, and nothing else: no admin
    // role from the identity provider's claims, and no personal company of their own.
    const memberships = await env.DB.prepare("select organizationId, role from member where userId = ?").bind(user!.id).all<{ organizationId: string; role: string }>();
    expect(memberships.results).toEqual([{ organizationId: admin.orgId, role: "member" }]);
  });

  it("does not let an identity provider take over an existing account that has the same email", async () => {
    const admin = await createUser();
    // Someone already signed up with a password, and never verified the email address.
    const existing = await call(auth, "/sign-up/email", { body: { name: "Real Owner", email: "owner@acme.test", password: "a-long-test-password" } });
    expect(existing.status).toBe(200);
    const { user } = (await existing.json()) as { user: { id: string } };

    await pretendIdentityProvider({ sub: "acme-staff-2", email: "owner@acme.test", email_verified: true, name: "Someone Else" });
    expect((await call(auth, "/sso/register", { cookie: admin.cookie, body: providerBody(admin.orgId, "acme-takeover") })).status).toBe(200);
    await env.DB.prepare("update ssoProvider set domainVerified = 1 where providerId = 'acme-takeover'").run();

    const start = await call(auth, "/sign-in/sso", { body: { providerId: "acme-takeover", callbackURL: "/", requestSignUp: true } });
    const { url } = (await start.json()) as { url: string };
    const stateCookie = start.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const callback = await call(auth, `/sso/callback/acme-takeover?code=abc&state=${encodeURIComponent(new URL(url).searchParams.get("state")!)}`, { cookie: stateCookie });

    // The sign-in is refused, and the existing account gains no link to the identity provider
    // and no place in the company.
    expect(callback.headers.get("location") ?? "").toContain("error");
    const links = await env.DB.prepare("select count(*) as n from account where userId = ? and providerId = 'acme-takeover'").bind(user.id).first<{ n: number }>();
    expect(links?.n).toBe(0);
    const joined = await env.DB.prepare("select count(*) as n from member where userId = ? and organizationId = ?").bind(user.id, admin.orgId).first<{ n: number }>();
    expect(joined?.n).toBe(0);
  });
});
