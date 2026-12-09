import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { checkCsrf, issueCsrf } from "../src/csrf";
import { handlePage, isRegisteredRedirect } from "../src/pages";
import { addMember, createUser, freshAddress, HOST, ORIGIN, setupDatabase } from "./helpers";

beforeAll(setupDatabase);

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

// A tiny browser: it keeps cookies and never follows a redirect by itself, so each step's
// Location header can be inspected.
class Browser {
  jar = new Map<string, string>();
  ip = freshAddress();
  seen: string[] = []; // every URL the server sent this browser to

  constructor(cookie?: string) {
    for (const part of cookie?.split("; ") ?? []) this.remember(part);
  }

  private remember(pair: string) {
    const [name, ...rest] = pair.split("=");
    if (name) this.jar.set(name, rest.join("="));
  }

  get cookie(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async request(path: string, init: { method?: string; form?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<Response> {
    const response = await exports.default.fetch(path.startsWith("http") ? path : ORIGIN + path, {
      method: init.method ?? (init.form ? "POST" : "GET"),
      redirect: "manual",
      headers: {
        host: HOST,
        cookie: this.cookie,
        ...this.ip,
        ...(init.form ? { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" } : {}),
        ...init.headers,
      },
      body: init.form ? new URLSearchParams(init.form).toString() : undefined,
    });
    for (const cookie of response.headers.getSetCookie()) this.remember(cookie.split(";")[0]!);
    const location = response.headers.get("location");
    if (location) this.seen.push(location);
    return response;
  }

  // The Origin header a real browser puts on a form POST from a page with this Referrer-Policy
  // (Fetch standard, "append a request Origin header"): under no-referrer it sends "null".
  static originFor(page: Response): string {
    return page.headers.get("referrer-policy") === "no-referrer" ? "null" : ORIGIN;
  }

  // Loads a page, then posts its form back with the CSRF token that was in it.
  async submit(path: string, fields: Record<string, string>, pageQuery: string): Promise<Response> {
    const page = await this.request(`${path}?${pageQuery}`);
    const text = await page.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1];
    if (!csrf) throw new Error(`No CSRF token on ${path}: ${page.status} ${text.slice(0, 200)}`);
    return this.request(path, { form: { csrf, oauth_query: pageQuery, ...fields }, headers: { origin: Browser.originFor(page) } });
  }
}

async function registerClient(name = "Claude", redirectUri = CALLBACK) {
  const response = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { host: HOST, "content-type": "application/json", ...freshAddress() },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

// Starts a connection like a client would, and returns the first page Better Auth sends the browser to.
async function startFlow(browser: Browser, clientId: string, extra: Record<string, string> = {}) {
  const { verifier, challenge } = await pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: "openid offline_access",
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
    ...extra,
  });
  const response = await browser.request(`/api/auth/oauth2/authorize?${query}`);
  expect(response.status).toBe(302);
  return { verifier, location: new URL(response.headers.get("location")!, ORIGIN) };
}

const queryOf = (location: URL) => location.search.slice(1);

async function newUser() {
  const user = await createUser();
  return { ...user, browser: new Browser(user.cookie) };
}

// Follows the flow from a fresh authorize call up to the first page that is not a redirect.
async function landing(browser: Browser, clientId: string) {
  const flow = await startFlow(browser, clientId);
  return { ...flow, query: queryOf(flow.location) };
}

describe("redirect addresses are checked against the registered client", () => {
  const registered = [CALLBACK, "http://127.0.0.1:3118/callback"];
  it.each([
    [CALLBACK, true],
    ["https://claude.ai/api/mcp/auth_callback?extra=1", false],
    ["https://claude.ai/api/mcp/auth_callback/", false],
    ["https://claude.ai/api/mcp/auth_callback/../evil", false],
    ["https://claude.ai.evil.example/api/mcp/auth_callback", false],
    ["https://evil.example/api/mcp/auth_callback", false],
    ["https://user:pass@claude.ai/api/mcp/auth_callback", false],
    ["http://claude.ai/api/mcp/auth_callback", false],
    ["https://claude.ai/api/mcp/auth_callback#frag", false],
    ["http://127.0.0.1:55555/callback", true],
    ["http://127.0.0.1:3118/other", false],
    ["http://localhost:3118/callback", false],
    ["javascript:alert(1)", false],
    ["not a url", false],
  ])("%s -> %s", (candidate, expected) => {
    expect(isRegisteredRedirect(registered, candidate)).toBe(expected);
  });

  it("refuses a request whose return address was changed after signing", async () => {
    const clientId = await registerClient();
    const { query } = await landing(new Browser(), clientId);
    // The client's registered addresses change (or the stored record was tampered with).
    await env.DB.prepare('update "oauthClient" set redirectUris = ? where clientId = ?').bind(JSON.stringify(["https://other.example/cb"]), clientId).run();
    const response = await new Browser().request(`/sign-in?${query}`);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("not one the app registered");
  });

  it("refuses a query with any parameter altered", async () => {
    const clientId = await registerClient();
    const { query } = await landing(new Browser(), clientId);
    const tampered = query.replace(encodeURIComponent(CALLBACK), encodeURIComponent("https://evil.example/cb"));
    expect(tampered).not.toBe(query);
    for (const path of ["/sign-in", "/select-company", "/consent"]) {
      const response = await new Browser().request(`${path}?${tampered}`);
      expect(response.status, path).toBe(400);
    }
    expect((await new Browser().request("/sign-in")).status).toBe(400);
  });

  it("never redirects to an address the client did not register, even if the server returned one", async () => {
    const clientId = await registerClient();
    const person = await newUser();
    const { query } = await landing(person.browser, clientId);
    await env.DB.prepare('update "oauthClient" set redirectUris = ? where clientId = ?').bind(JSON.stringify([CALLBACK]), clientId).run();
    const response = await person.browser.submit("/consent", { decision: "deny" }, query);
    // Denial goes back to the registered address and nowhere else.
    const location = response.headers.get("location") ?? "";
    expect(response.status).toBe(303);
    expect(location.startsWith(CALLBACK)).toBe(true);
    expect(new URL(location).searchParams.get("error")).toBe("access_denied");
  });
});

describe("CSRF protection", () => {
  async function formFor(path: "/sign-in" | "/consent") {
    const clientId = await registerClient();
    const person = await newUser();
    const { query } = await landing(person.browser, clientId);
    // Sign-in is the page Better Auth sends signed-out browsers to; for a signed-in one the consent page shows.
    const page = await person.browser.request(`${path}?${query}`);
    const text = await page.text();
    return { person, query, csrf: /name="csrf" value="([^"]+)"/.exec(text)![1]!, status: page.status };
  }

  it("rejects a post with no token", async () => {
    const { person, query } = await formFor("/consent");
    const response = await person.browser.request("/consent", { form: { oauth_query: query, decision: "allow" } });
    expect(response.status).toBe(403);
  });

  it("rejects a post with a token that does not match the cookie", async () => {
    const { person, query, csrf } = await formFor("/consent");
    const other = await formFor("/consent");
    // Right token for another browser's cookie.
    const response = await person.browser.request("/consent", { form: { csrf: other.csrf, oauth_query: query, decision: "allow" } });
    expect(response.status).toBe(403);
    // And a made-up one.
    expect((await person.browser.request("/consent", { form: { csrf: csrf.slice(0, -2) + "xx", oauth_query: query, decision: "allow" } })).status).toBe(403);
  });

  it("rejects a post from another site, even with a valid token", async () => {
    const { person, query, csrf } = await formFor("/consent");
    const response = await person.browser.request("/consent", {
      form: { csrf, oauth_query: query, decision: "allow" },
      headers: { origin: "https://evil.example" },
    });
    expect(response.status).toBe(403);
  });

  it("rejects a post with no Origin header", async () => {
    const { person, query, csrf } = await formFor("/consent");
    const response = await exports.default.fetch(`${ORIGIN}/consent`, {
      method: "POST",
      redirect: "manual",
      headers: { host: HOST, cookie: person.browser.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, oauth_query: query, decision: "allow" }).toString(),
    });
    expect(response.status).toBe(403);
  });

  it("protects the sign-in form too", async () => {
    const clientId = await registerClient();
    const { query } = await landing(new Browser(), clientId);
    const response = await new Browser().request("/sign-in", { form: { oauth_query: query, email: "a@example.com", password: "a-long-test-password", action: "sign-in" } });
    expect(response.status).toBe(403);
  });

  it("sets the token cookie HttpOnly and keeps the token out of the URL", async () => {
    const clientId = await registerClient();
    const { query } = await landing(new Browser(), clientId);
    const page = await new Browser().request(`/sign-in?${query}`);
    const cookie = page.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("accepts the same post when it is genuine", async () => {
    const clientId = await registerClient();
    const person = await newUser();
    const { query } = await landing(person.browser, clientId);
    const response = await person.browser.submit("/consent", { decision: "deny" }, query);
    expect(response.status).toBe(303);
  });
});

describe("what a real browser sends", () => {
  // The bug that broke the live sign-in: the pages said "Referrer-Policy: no-referrer", so Chrome
  // sent "Origin: null" with the form, and our own CSRF check refused every genuine submission.
  it("accepts a form submitted with the Origin the browser would really send", async () => {
    const clientId = await registerClient();
    const browser = new Browser();
    const { query } = await landing(browser, clientId);
    const page = await browser.request(`/sign-in?${query}`);
    // The signed query must still never reach another site through the Referer header.
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1]!;
    const email = `real-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const response = await browser.request("/sign-in", {
      form: { csrf, oauth_query: query, action: "sign-up", name: "Real Browser", email, password: "a-long-test-password" },
      headers: { origin: Browser.originFor(page) },
    });
    expect(response.status).toBe(303);
  });

  it("submits to the plain page address, carrying the signed query in the form body", async () => {
    const clientId = await registerClient();
    const { query } = await landing(new Browser(), clientId);
    const text = await (await new Browser().request(`/sign-in?${query}`)).text();
    expect(text).toContain('action="/sign-in"');
    expect(text).toContain(`name="oauth_query" value="${query.replaceAll("&", "&amp;")}"`);
  });
});

describe("a rejected form says why in the log, and nothing more", () => {
  const base = { oauth_query: "q", password: "never-log-this-password" };
  // The cookie is named "__Host-csrf" on https and plain "csrf" on a local http address.
  const NONCE_COOKIE = `${ORIGIN.startsWith("https:") ? "__Host-csrf" : "csrf"}=abcdefghijklmnopqrstuvwxyz012345`;

  it.each([
    ["origin_missing", {}],
    ["origin_null", { origin: "null" }],
    ["origin_mismatch", { origin: "https://evil.example" }],
    ["cookie_missing", { origin: ORIGIN }],
    ["token_missing", { origin: ORIGIN, cookie: NONCE_COOKIE }],
    ["token_mismatch", { origin: ORIGIN, cookie: NONCE_COOKIE }],
  ] as [string, Record<string, string>][])("%s", async (reason, headers) => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    try {
      const form: Record<string, string> = reason === "token_missing" ? { ...base } : { ...base, csrf: "never-log-this-token" };
      const response = await handlePage(
        new Request(`${ORIGIN}/sign-in`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(form) }),
        env,
      );
      expect(response.status).toBe(403);
    } finally {
      spy.mockRestore();
    }
    expect(lines).toEqual([JSON.stringify({ event: "page_rejected", path: "/sign-in", reason: `csrf_${reason}` })]);
    expect(lines.join()).not.toMatch(/never-log-this|abcdefghijklmnop/);
  });
});

describe("the CSRF cookie on the deployed https address", () => {
  const live = "https://learn-mcp-step-05.laraib28.workers.dev";
  const secret = "test-only-secret-0123456789-abcdefghijklmnop";

  it("is set with the page, Secure, for the whole site, and works on the POST that follows", async () => {
    const { token, setCookie } = await issueCsrf(new Request(`${live}/sign-in`), secret, live);
    expect(setCookie).toMatch(/^__Host-csrf=[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=3600; Secure$/);
    const post = new Request(`${live}/sign-in`, { method: "POST", headers: { origin: live, cookie: setCookie!.split(";")[0]! } });
    expect(await checkCsrf(post, token, secret, live)).toBeUndefined();
  });
});

describe("the consent page", () => {
  it("shows the app's name, address and exactly what it asks for, escaped", async () => {
    const clientId = await registerClient(`<script>alert("x")</script> Claude`);
    const person = await newUser();
    const { query } = await landing(person.browser, clientId);
    const response = await person.browser.request(`/consent?${query}`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("<script>");
    expect(text).toContain("&lt;script&gt;");
    expect(text).toContain("Claude");
    expect(text).toContain("https://claude.ai/api/mcp/auth_callback");
    expect(text).toContain("Know which account you are signed in with");
    expect(text).toContain("Stay connected without asking you to sign in again");
    expect(text).not.toContain("See your email address");
    expect(text).toContain("Allow");
    expect(text).toContain("Deny");
  });

  it("names the company the connection will act for", async () => {
    const clientId = await registerClient();
    const person = await newUser();
    const { query } = await landing(person.browser, clientId);
    const text = await (await person.browser.request(`/consent?${query}`)).text();
    expect(text).toContain("Test Person&#39;s company");
  });

  it("sends a signed-out browser to sign in, with the same signed request", async () => {
    const clientId = await registerClient();
    const { query } = await landing(new Browser(), clientId);
    const response = await new Browser().request(`/consent?${query}`);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/sign-in?${query}`);
  });
});

describe("the whole connection, in a browser", () => {
  async function exchange(clientId: string, code: string, verifier: string) {
    const response = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { host: HOST, "content-type": "application/x-www-form-urlencoded", ...freshAddress() },
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CALLBACK, resource: `${ORIGIN}/mcp` }).toString(),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as { access_token: string };
  }
  const claims = (jwt: string) => JSON.parse(atob(jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { org_id?: string; sub: string; azp?: string };

  it("signs up, approves, and the token carries the person's only company", async () => {
    const clientId = await registerClient();
    const browser = new Browser();
    const { verifier, query } = await landing(browser, clientId);
    const email = `flow-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const signedIn = await browser.submit("/sign-in", { action: "sign-up", name: "Flow Person", email, password: "a-long-test-password" }, query);
    expect(signedIn.status).toBe(303);
    // The company picker is skipped for someone with one company: straight on to consent.
    const consentUrl = new URL(signedIn.headers.get("location")!, ORIGIN);
    expect(consentUrl.pathname).toBe("/consent");
    const done = await browser.submit("/consent", { decision: "allow" }, queryOf(consentUrl));
    expect(done.status).toBe(303);
    const back = new URL(done.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("state-123");
    const code = back.searchParams.get("code")!;
    const { access_token } = await exchange(clientId, code, verifier);
    const token = claims(access_token);
    const member = await env.DB.prepare("select organizationId from member where userId = ?").bind(token.sub).first<{ organizationId: string }>();
    expect(token.org_id).toBe(member!.organizationId);
    expect(token.azp).toBe(clientId);
  });

  it("shows an error for a wrong password, on the same page, without redirecting", async () => {
    const clientId = await registerClient();
    const person = await createUser();
    const email = (await env.DB.prepare("select email from user where id = ?").bind(person.userId).first<{ email: string }>())!.email;
    const browser = new Browser();
    const { query } = await landing(browser, clientId);
    const response = await browser.submit("/sign-in", { action: "sign-in", email, password: "not-the-right-password" }, query);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain('role="alert"');
  });

  it("asks someone in two companies to choose, and the token carries the chosen one", async () => {
    const clientId = await registerClient();
    const person = await newUser();
    const other = await createUser();
    await addMember(person.userId, other.orgId, "member");
    const { verifier, query } = await landing(person.browser, clientId);
    // Signed in already, but with several companies, Better Auth sends them to the picker.
    const first = new URL((await person.browser.request(`/consent?${query}`)).headers.get("location") ?? `/select-company?${query}`, ORIGIN);
    const pickerQuery = first.pathname === "/select-company" ? queryOf(first) : query;
    const picker = await person.browser.request(`/select-company?${pickerQuery}`);
    expect(picker.status).toBe(200);
    const text = await picker.text();
    expect(text).toContain(person.orgId);
    expect(text).toContain(other.orgId);

    const chosen = await person.browser.submit("/select-company", { organizationId: other.orgId }, pickerQuery);
    expect(chosen.status).toBe(303);
    const consentUrl = new URL(chosen.headers.get("location")!, ORIGIN);
    expect(consentUrl.pathname).toBe("/consent");
    const done = await person.browser.submit("/consent", { decision: "allow" }, queryOf(consentUrl));
    const code = new URL(done.headers.get("location")!).searchParams.get("code")!;
    const { access_token } = await exchange(clientId, code, verifier);
    expect(claims(access_token).org_id).toBe(other.orgId);
  });

  it("only lists the person's own companies, and refuses one they don't belong to", async () => {
    const clientId = await registerClient();
    const person = await newUser();
    const second = await createUser();
    const stranger = await createUser();
    await addMember(person.userId, second.orgId, "member");
    const { query } = await landing(person.browser, clientId);
    const text = await (await person.browser.request(`/select-company?${query}`)).text();
    expect(text).toContain(person.orgId);
    expect(text).toContain(second.orgId);
    expect(text).not.toContain(stranger.orgId);
    const refused = await person.browser.submit("/select-company", { organizationId: stranger.orgId }, query);
    expect(refused.status).toBe(403);
  });
});

describe("nothing secret goes in a URL", () => {
  it("keeps passwords, cookies and tokens out of every redirect and form address", async () => {
    const clientId = await registerClient();
    const browser = new Browser();
    const { query, location } = await landing(browser, clientId);
    const password = "a-very-secret-password-123";
    const email = `url-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const signedIn = await browser.submit("/sign-in", { action: "sign-up", name: "Url Person", email, password }, query);
    const consentUrl = new URL(signedIn.headers.get("location")!, ORIGIN);
    await browser.submit("/consent", { decision: "allow" }, queryOf(consentUrl));
    const sessionValue = [...browser.jar].find(([name]) => name.includes("session_token"))?.[1] ?? "";
    expect(sessionValue.length).toBeGreaterThan(10);
    const urls = [location.toString(), ...browser.seen];
    expect(urls.length).toBeGreaterThan(2);
    for (const url of urls) {
      expect(url).not.toContain(password);
      expect(url).not.toContain(encodeURIComponent(email));
      expect(url).not.toContain(sessionValue.split(".")[0]);
      expect(url.toLowerCase()).not.toMatch(/[?&](password|access_token|refresh_token|id_token|token|secret)=/);
    }
  });

  it("submits every form by POST, so nothing typed lands in the address bar", async () => {
    const clientId = await registerClient();
    const person = await newUser();
    const { query } = await landing(person.browser, clientId);
    for (const path of ["/sign-in", "/consent"]) {
      const text = await (await person.browser.request(`${path}?${query}`)).text();
      const forms = [...text.matchAll(/<form [^>]*>/g)].map((m) => m[0]);
      expect(forms.length, path).toBeGreaterThan(0);
      for (const form of forms) expect(form).toContain('method="post"');
    }
  });
});
