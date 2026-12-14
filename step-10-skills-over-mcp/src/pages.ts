import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { getAuth, PAGES, type AuthEnv } from "./auth";
import { checkCsrf, issueCsrf } from "./csrf";
import { findWaitingInvitation } from "./memberships";

// The three screens a person sees while connecting: sign in, pick a company, approve the client.
// A fourth, on its own, is where an invited person accepts an invitation.
// They are plain server-rendered HTML with no scripts. Better Auth decides WHEN each one appears and
// sends the browser here with a signed copy of the OAuth request in the query string; these pages
// only show it and post the person's answer back to Better Auth's own endpoints.
//
// Rules every page follows:
//  - The signed OAuth query is checked before anything is shown, and its redirect_uri must be one
//    the client registered. Anything else is a dead end with an error, never a redirect.
//  - Every POST needs the CSRF token and a same-origin Origin header (csrf.ts).
//  - Passwords, tokens and cookies only travel in POST bodies and cookies, never in a URL.
//    The only URL data is the signed OAuth request itself: client_id, redirect_uri, scope, state
//    and a PKCE challenge. None of it is a secret.

type Flow = {
  // The signed query string exactly as Better Auth sent it, to hand back on every POST.
  query: string;
  client: Client;
  redirectUri: string;
  scopes: string[];
};

type Client = { clientId: string; name: string; uri: string | null; redirectUris: string[] };

const base = (env: AuthEnv): string => env.BETTER_AUTH_URL.replace(/\/$/, "");

// One line per refusal, so `wrangler tail` says why. Only the path, a fixed reason code and, for a
// refusal from Better Auth, its HTTP status: never a token, cookie, password, email or query string.
function logRejection(path: string, reason: string, status?: number): void {
  console.warn(JSON.stringify({ event: "page_rejected", path, reason, ...(status ? { status } : {}) }));
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// ---- The registered client and its redirect addresses -------------------------------------------

async function loadClient(env: AuthEnv, clientId: string): Promise<Client | undefined> {
  const row = await env.DB.prepare('select clientId, name, uri, redirectUris, disabled from "oauthClient" where clientId = ?')
    .bind(clientId)
    .first<{ clientId: string; name: string | null; uri: string | null; redirectUris: string; disabled: number | null }>();
  if (!row || row.disabled) return undefined;
  let redirectUris: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.redirectUris);
    if (Array.isArray(parsed)) redirectUris = parsed.filter((u): u is string => typeof u === "string");
  } catch {
    redirectUris = row.redirectUris.split(",").map((u) => u.trim()).filter(Boolean);
  }
  return { clientId: row.clientId, name: row.name ?? "", uri: row.uri, redirectUris };
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

// A redirect address is acceptable only if the client registered it: same scheme, host, path and
// query. Desktop apps listening on the loopback address may use any port (RFC 8252), because the
// port is picked at run time. Never a prefix or "starts with" match.
export function isRegisteredRedirect(registered: string[], candidate: string): boolean {
  let target: URL;
  try {
    target = new URL(candidate);
  } catch {
    return false;
  }
  if (target.username || target.password || target.hash) return false;
  if (!["https:", "http:"].includes(target.protocol)) return false;
  if (target.protocol === "http:" && !LOOPBACK.has(target.hostname)) return false;
  return registered.some((entry) => {
    let known: URL;
    try {
      known = new URL(entry);
    } catch {
      return false;
    }
    if (known.protocol !== target.protocol || known.hostname !== target.hostname) return false;
    if (known.pathname !== target.pathname || known.search !== target.search) return false;
    return known.port === target.port || (LOOPBACK.has(known.hostname) && target.protocol === "http:");
  });
}

// ---- Reading the signed request ------------------------------------------------------------------

type Failure = { error: Response };

async function readFlow(env: AuthEnv, path: string, query: string): Promise<Flow | Failure> {
  const fail = (reason: string, message: string): Failure => (logRejection(path, reason), { error: html(page("Cannot continue", `<p>${escapeHtml(message)}</p><p>Go back to the app that sent you here and start the connection again.</p>`), 400) });
  const clean = query.startsWith("?") ? query.slice(1) : query;
  if (!clean || !(await verifyOAuthQueryParams(clean, env.BETTER_AUTH_SECRET))) return fail("query_invalid", "This sign-in link is not valid.");
  const params = new URLSearchParams(clean);
  const expires = Number(params.get("exp"));
  if (!Number.isFinite(expires) || expires * 1000 < Date.now()) return fail("query_expired", "This sign-in link has expired.");
  const clientId = params.get("client_id");
  const redirectUri = params.get("redirect_uri");
  if (!clientId || !redirectUri) return fail("query_incomplete", "The request is missing its client or return address.");
  const client = await loadClient(env, clientId);
  if (!client) return fail("client_unknown", "This app is not known to this server.");
  // The check that stops an attacker sending the signed-in person's authorization code to a
  // address of their own choosing.
  if (!isRegisteredRedirect(client.redirectUris, redirectUri)) return fail("redirect_unregistered", "The return address in this request is not one the app registered.");
  return { query: clean, client, redirectUri, scopes: (params.get("scope") ?? "").split(" ").filter(Boolean) };
}

const isFailure = (value: Flow | Failure): value is Failure => "error" in value;

// ---- HTML ----------------------------------------------------------------------------------------

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Stockroom</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a}h1{font-size:1.4rem}label{display:block;margin:.8rem 0 .2rem}input[type=text],input[type=email],input[type=password]{width:100%;padding:.5rem;box-sizing:border-box}button{margin:.8rem .5rem 0 0;padding:.5rem 1rem;cursor:pointer}.error{background:#fdeaea;border:1px solid #c33;padding:.5rem .8rem}dl{margin:1rem 0}dt{font-weight:600}dd{margin:0 0 .6rem}fieldset{margin-top:1.5rem}code{background:#f0f0f0;padding:0 .2rem}</style>
</head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}

function html(body: string, status = 200, extra: HeadersInit = {}): Response {
  const headers = new Headers(extra);
  headers.set("content-type", "text/html; charset=utf-8");
  // No scripts at all, so nothing injected can run. No framing, so the buttons can't be clicked
  // through an invisible overlay. The signed query must not leak to other sites through the Referer
  // header. "same-origin" does that. Do NOT use "no-referrer" here: it also makes the browser send
  // "Origin: null" with our own forms, and the CSRF check then refuses every genuine submission.
  headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "same-origin");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  return new Response(body, { status, headers });
}

// A page with a form: adds the CSRF token (and cookie, the first time) to the response.
async function formPage(request: Request, env: AuthEnv, title: string, render: (csrf: string) => string, status = 200): Promise<Response> {
  const { token, setCookie } = await issueCsrf(request, env.BETTER_AUTH_SECRET, base(env));
  const headers = new Headers();
  if (setCookie) headers.append("set-cookie", setCookie);
  return html(page(title, render(token)), status, headers);
}

function hidden(csrf: string, query: string): string {
  return `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="oauth_query" value="${escapeHtml(query)}">`;
}

// ---- Talking to Better Auth ----------------------------------------------------------------------

type AuthReply = { ok: boolean; status: number; url?: string; message?: string; cookies: string[] };

// Calls one of Better Auth's own endpoints from inside the Worker, as the browser would, so its
// rate limits, origin checks and hooks all apply.
async function callAuth(request: Request, env: AuthEnv, path: string, body: Record<string, unknown>): Promise<AuthReply> {
  const headers = new Headers({ "content-type": "application/json", accept: "application/json", origin: new URL(base(env)).origin });
  for (const name of ["cookie", "cf-connecting-ip", "user-agent"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const response = await getAuth(env).handler(new Request(`${base(env)}/api/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
  let data: { url?: string; message?: string; error_description?: string } = {};
  try {
    data = (await response.json()) as typeof data;
  } catch {
    // An empty or non-JSON body: handled below as a plain failure.
  }
  return { ok: response.ok, status: response.status, url: data.url, message: data.message ?? data.error_description, cookies: response.headers.getSetCookie() };
}

const OWN_PATHS = [PAGES.login, PAGES.selectCompany, PAGES.consent];

// Sends the browser on to wherever Better Auth said, but only after checking the address. It must
// be one of our own three pages, or the client's registered redirect address (the authorization
// code or the denial), or, for company sign-in, an https address of the identity provider.
function proceed(env: AuthEnv, reply: AuthReply, flow: Flow, allowIdentityProvider = false): Response {
  if (!reply.url) return logRejection("redirect", "next_address_missing", reply.status), html(page("Cannot continue", "<p>The server did not say where to go next. Start the connection again.</p>"), 502);
  let target: URL;
  try {
    target = new URL(reply.url, base(env));
  } catch {
    logRejection("redirect", "next_address_unreadable");
    return html(page("Cannot continue", "<p>The server returned an address that could not be read.</p>"), 502);
  }
  const ours = target.origin === new URL(base(env)).origin;
  const ok = ours
    ? OWN_PATHS.includes(target.pathname as (typeof OWN_PATHS)[number]) || target.pathname.startsWith("/api/auth/")
    : isRegisteredRedirect(flow.client.redirectUris, target.origin + target.pathname + stripResult(target)) ||
      (allowIdentityProvider && target.protocol === "https:");
  if (!ok) return logRejection("redirect", "redirect_blocked"), html(page("Cannot continue", "<p>The server tried to send you to an address that the app did not register, so it was blocked.</p>"), 400);
  const headers = new Headers({ location: ours ? target.pathname + target.search : target.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" });
  for (const cookie of reply.cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

// The redirect back to the client carries ?code=...&state=...&iss=... (or ?error=...). Those are
// results, not part of the registered address, so compare without them.
function stripResult(target: URL): string {
  const kept = new URLSearchParams(target.search);
  for (const name of ["code", "state", "iss", "error", "error_description"]) kept.delete(name);
  const text = kept.toString();
  return text ? `?${text}` : "";
}

// ---- The pages -----------------------------------------------------------------------------------

type Company = { id: string; name: string };

async function companiesFor(env: AuthEnv, userId: string): Promise<Company[]> {
  const { results } = await env.DB.prepare(
    'select o.id as id, o.name as name from member m join organization o on o.id = m.organizationId where m.userId = ? order by o.name',
  )
    .bind(userId)
    .all<Company>();
  return results;
}

async function currentSession(request: Request, env: AuthEnv) {
  return getAuth(env).api.getSession({ headers: request.headers });
}

function signInForm(csrf: string, query: string, message?: string): string {
  return `${message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : ""}
<form method="post" action="${PAGES.login}">${hidden(csrf, query)}
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password (at least 12 characters)</label><input id="password" name="password" type="password" autocomplete="current-password" minlength="12" required>
<label for="name">Your name (only when creating an account)</label><input id="name" name="name" type="text" autocomplete="name">
<button type="submit" name="action" value="sign-in">Sign in</button><button type="submit" name="action" value="sign-up">Create account</button>
</form>
<fieldset><legend>Sign in with your company</legend>
<form method="post" action="${PAGES.login}">${hidden(csrf, query)}
<label for="work-email">Work email</label><input id="work-email" name="email" type="email" autocomplete="username" required>
<button type="submit" name="action" value="sso">Continue with company sign-in</button></form></fieldset>`;
}

async function showSignIn(request: Request, env: AuthEnv, url: URL): Promise<Response> {
  const flow = await readFlow(env, url.pathname, url.search);
  if (isFailure(flow)) return flow.error;
  return formPage(request, env, "Sign in to Stockroom", (csrf) => `<p>to connect <strong>${escapeHtml(flow.client.name || "an app")}</strong></p>${signInForm(csrf, flow.query)}`);
}

async function submitSignIn(request: Request, env: AuthEnv, form: FormData): Promise<Response> {
  const flow = await readFlow(env, PAGES.login, String(form.get("oauth_query") ?? ""));
  if (isFailure(flow)) return flow.error;
  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  const action = String(form.get("action") ?? "");
  const again = (message: string, status = 400) =>
    formPage(request, env, "Sign in to Stockroom", (csrf) => `<p>to connect <strong>${escapeHtml(flow.client.name || "an app")}</strong></p>${signInForm(csrf, flow.query, message)}`, status);

  if (action === "sso") {
    // Better Auth finds the company's identity provider from the email's domain, and brings the
    // person back to the same authorization request after they sign in there.
    const reply = await callAuth(request, env, "/sign-in/sso", { email, callbackURL: `${base(env)}/`, oauth_query: flow.query });
    if (!reply.ok) return logRejection(PAGES.login, "sso_refused", reply.status), again(reply.message ?? "Company sign-in is not set up for that email address.");
    return proceed(env, reply, flow, true);
  }
  if (action !== "sign-in" && action !== "sign-up") return again("Choose Sign in or Create account.");
  const reply =
    action === "sign-up"
      ? await callAuth(request, env, "/sign-up/email", { name: String(form.get("name") ?? "").trim() || email, email, password, oauth_query: flow.query })
      : await callAuth(request, env, "/sign-in/email", { email, password, oauth_query: flow.query });
  if (!reply.ok) return logRejection(PAGES.login, `${action === "sign-up" ? "sign_up" : "sign_in"}_refused`, reply.status), again(reply.message ?? "That did not work. Check your email and password.", reply.status === 429 ? 429 : 400);
  return proceed(env, reply, flow);
}

async function showSelectCompany(request: Request, env: AuthEnv, url: URL): Promise<Response> {
  const flow = await readFlow(env, url.pathname, url.search);
  if (isFailure(flow)) return flow.error;
  const session = await currentSession(request, env);
  if (!session) return signInRedirect(env, flow.query);
  // Only this person's own companies are offered.
  const companies = await companiesFor(env, session.user.id);
  const active = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
  return formPage(
    request,
    env,
    "Which company is this for?",
    (csrf) => `<p><strong>${escapeHtml(flow.client.name || "The app")}</strong> will act for you inside one company. Choose it now. To use another one later, connect again.</p>
<form method="post" action="${PAGES.selectCompany}">${hidden(csrf, flow.query)}
${companies.map((c, i) => `<label><input type="radio" name="organizationId" value="${escapeHtml(c.id)}" ${c.id === active || (!active && i === 0) ? "checked" : ""} required> ${escapeHtml(c.name)}</label>`).join("\n")}
<button type="submit">Continue</button></form>`,
  );
}

async function submitSelectCompany(request: Request, env: AuthEnv, form: FormData): Promise<Response> {
  const flow = await readFlow(env, PAGES.selectCompany, String(form.get("oauth_query") ?? ""));
  if (isFailure(flow)) return flow.error;
  const session = await currentSession(request, env);
  if (!session) return signInRedirect(env, flow.query);
  const organizationId = String(form.get("organizationId") ?? "");
  // Whatever the form says, the company must be one this person belongs to.
  const companies = await companiesFor(env, session.user.id);
  if (!companies.some((c) => c.id === organizationId)) return logRejection(PAGES.selectCompany, "company_not_member"), html(page("Cannot continue", "<p>You are not a member of that company.</p>"), 403);
  const chosen = await callAuth(request, env, "/organization/set-active", { organizationId });
  if (!chosen.ok) return logRejection(PAGES.selectCompany, "set_company_refused", chosen.status), html(page("Cannot continue", `<p>${escapeHtml(chosen.message ?? "Could not switch company.")}</p>`), 400);
  const reply = await callAuth(request, env, "/oauth2/continue", { postLogin: true, oauth_query: flow.query });
  if (!reply.ok) return logRejection(PAGES.selectCompany, "continue_refused", reply.status), html(page("Cannot continue", `<p>${escapeHtml(reply.message ?? "Could not continue.")}</p>`), 400);
  reply.cookies.unshift(...chosen.cookies);
  return proceed(env, reply, flow);
}

// What each scope means, in words a person can decide on.
const SCOPE_TEXT: Record<string, string> = {
  openid: "Know which account you are signed in with",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected without asking you to sign in again",
};

async function showConsent(request: Request, env: AuthEnv, url: URL): Promise<Response> {
  const flow = await readFlow(env, url.pathname, url.search);
  if (isFailure(flow)) return flow.error;
  const session = await currentSession(request, env);
  if (!session) return signInRedirect(env, flow.query);
  const companies = await companiesFor(env, session.user.id);
  const active = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
  const company = companies.find((c) => c.id === active) ?? (companies.length === 1 ? companies[0] : undefined);
  const clientName = flow.client.name || "An app with no name";
  const returnTo = new URL(flow.redirectUri);
  // Anyone can register a client with any name (registration is open), so the page also shows where
  // the result will be sent. A look-alike name cannot fake the address.
  return formPage(
    request,
    env,
    `Allow ${clientName}?`,
    (csrf) => `<p><strong>${escapeHtml(clientName)}</strong> is asking to use your Stockroom account.</p>
<dl>
<dt>Signed in as</dt><dd>${escapeHtml(session.user.email)}</dd>
<dt>Company</dt><dd>${company ? escapeHtml(company.name) : "(none chosen)"}</dd>
<dt>App address</dt><dd><code>${escapeHtml(flow.client.clientId)}</code></dd>
<dt>It will send you back to</dt><dd><code>${escapeHtml(returnTo.origin + returnTo.pathname)}</code></dd>
<dt>It is asking to</dt><dd><ul>${
      flow.scopes.length
        ? flow.scopes.map((s) => `<li>${escapeHtml(SCOPE_TEXT[s] ?? `Custom permission: ${s}`)}</li>`).join("")
        : "<li>Basic access only (no extra permissions)</li>"
    }<li>Use the Stockroom tools in the company above, as you, with your role there</li></ul></dd>
</dl>
<form method="post" action="${PAGES.consent}">${hidden(csrf, flow.query)}
<button type="submit" name="decision" value="allow">Allow</button><button type="submit" name="decision" value="deny">Deny</button></form>`,
  );
}

async function submitConsent(request: Request, env: AuthEnv, form: FormData): Promise<Response> {
  const flow = await readFlow(env, PAGES.consent, String(form.get("oauth_query") ?? ""));
  if (isFailure(flow)) return flow.error;
  const session = await currentSession(request, env);
  if (!session) return signInRedirect(env, flow.query);
  const decision = form.get("decision");
  if (decision !== "allow" && decision !== "deny") return html(page("Cannot continue", "<p>Choose Allow or Deny.</p>"), 400);
  const reply = await callAuth(request, env, "/oauth2/consent", { accept: decision === "allow", oauth_query: flow.query });
  if (!reply.ok) return logRejection(PAGES.consent, "consent_refused", reply.status), html(page("Cannot continue", `<p>${escapeHtml(reply.message ?? "Could not record your answer.")}</p>`), 400);
  return proceed(env, reply, flow);
}

function signInRedirect(env: AuthEnv, query: string): Response {
  return new Response(null, { status: 303, headers: { location: `${PAGES.login}?${query}`, "cache-control": "no-store" } });
}

// ---- Accepting an invitation ---------------------------------------------------------------------

// The link an admin sends: /accept-invitation?id=... The ID alone gets nobody in. The person must
// be signed in as the invited email address, and that address must be verified.

const INVITE_TITLE = "Join a company on Stockroom";
const invitationPath = (id: string) => `${PAGES.acceptInvitation}?id=${encodeURIComponent(id)}`;
const isInvitationId = (id: string) => /^[A-Za-z0-9_-]{8,64}$/.test(id);

function badInvitationLink(): Response {
  logRejection(PAGES.acceptInvitation, "invitation_link_invalid");
  return html(page("Cannot continue", "<p>This invitation link is not valid. Ask for it again.</p>"), 400);
}

function invitationSignInForm(csrf: string, id: string, message?: string): string {
  return `${message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : ""}
<p>Sign in with the email address the invitation was sent to, or create an account with it.</p>
<form method="post" action="${PAGES.acceptInvitation}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="id" value="${escapeHtml(id)}">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password (at least 12 characters)</label><input id="password" name="password" type="password" autocomplete="current-password" minlength="12" required>
<label for="name">Your name (only when creating an account)</label><input id="name" name="name" type="text" autocomplete="name">
<button type="submit" name="action" value="sign-in">Sign in</button><button type="submit" name="action" value="sign-up">Create account</button>
</form>`;
}

// The invitation, if the signed-in person may accept it. Otherwise the page saying why not.
async function invitationFor(env: AuthEnv, id: string, user: { email: string; emailVerified: boolean }) {
  const invitation = await findWaitingInvitation(env.DB, id);
  // One answer for "no such invitation" and "it is someone else's", so the link tells a stranger nothing.
  if (!invitation || invitation.email.toLowerCase() !== user.email.toLowerCase()) {
    logRejection(PAGES.acceptInvitation, "invitation_unavailable");
    return { error: html(page("Cannot continue", `<p>There is no invitation here for <strong>${escapeHtml(user.email)}</strong>. It may have expired or been cancelled, or it was sent to another address.</p>`), 403) };
  }
  if (!user.emailVerified) {
    logRejection(PAGES.acceptInvitation, "email_not_verified");
    return { error: html(page("Verify your email first", "<p>Your email address has not been verified, so you can't accept this invitation yet. This server does not send verification emails: ask the person who invited you to have your address verified.</p>"), 403) };
  }
  return { invitation };
}

async function showInvitation(request: Request, env: AuthEnv, url: URL): Promise<Response> {
  const id = url.searchParams.get("id") ?? "";
  if (!isInvitationId(id)) return badInvitationLink();
  const session = await currentSession(request, env);
  if (!session) return formPage(request, env, INVITE_TITLE, (csrf) => invitationSignInForm(csrf, id));
  const found = await invitationFor(env, id, session.user);
  if (found.error) return found.error;
  const { companyName, role } = found.invitation;
  return formPage(
    request,
    env,
    INVITE_TITLE,
    (csrf) => `<p>You are signed in as <strong>${escapeHtml(session.user.email)}</strong>.</p>
<p>You have been invited to join <strong>${escapeHtml(companyName)}</strong> as ${role === "admin" ? "an admin" : "a member"}.</p>
<form method="post" action="${PAGES.acceptInvitation}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="id" value="${escapeHtml(id)}">
<button type="submit" name="action" value="accept">Accept invitation</button></form>`,
  );
}

async function submitInvitation(request: Request, env: AuthEnv, form: FormData): Promise<Response> {
  const id = String(form.get("id") ?? "");
  if (!isInvitationId(id)) return badInvitationLink();
  const action = String(form.get("action") ?? "");

  if (action === "sign-in" || action === "sign-up") {
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    const reply =
      action === "sign-up"
        ? await callAuth(request, env, "/sign-up/email", { name: String(form.get("name") ?? "").trim() || email, email, password })
        : await callAuth(request, env, "/sign-in/email", { email, password });
    if (!reply.ok) {
      logRejection(PAGES.acceptInvitation, `${action === "sign-up" ? "sign_up" : "sign_in"}_refused`, reply.status);
      return formPage(request, env, INVITE_TITLE, (csrf) => invitationSignInForm(csrf, id, reply.message ?? "That did not work. Check your email and password."), reply.status === 429 ? 429 : 400);
    }
    // Back to the invitation, now signed in.
    const headers = new Headers({ location: invitationPath(id), "cache-control": "no-store" });
    for (const cookie of reply.cookies) headers.append("set-cookie", cookie);
    return new Response(null, { status: 303, headers });
  }

  const session = await currentSession(request, env);
  if (!session || action !== "accept") return new Response(null, { status: 303, headers: { location: invitationPath(id), "cache-control": "no-store" } });
  const found = await invitationFor(env, id, session.user);
  if (found.error) return found.error;
  // Better Auth checks the email, the verification and the expiry again, and adds the member.
  const reply = await callAuth(request, env, "/organization/accept-invitation", { invitationId: id });
  if (!reply.ok) return logRejection(PAGES.acceptInvitation, "accept_refused", reply.status), html(page("Cannot continue", `<p>${escapeHtml(reply.message ?? "Could not accept the invitation.")}</p>`), 400);
  const headers = new Headers();
  for (const cookie of reply.cookies) headers.append("set-cookie", cookie);
  return html(page("You're in", `<p>You have joined <strong>${escapeHtml(found.invitation.companyName)}</strong>.</p><p>To work in it, connect Stockroom in your app again and choose this company.</p>`), 200, headers);
}

// ---- Entry point ---------------------------------------------------------------------------------

const ROUTES = {
  [PAGES.login]: { show: showSignIn, submit: submitSignIn },
  [PAGES.selectCompany]: { show: showSelectCompany, submit: submitSelectCompany },
  [PAGES.consent]: { show: showConsent, submit: submitConsent },
  [PAGES.acceptInvitation]: { show: showInvitation, submit: submitInvitation },
} as const;

export function isPagePath(pathname: string): pathname is keyof typeof ROUTES {
  return Object.hasOwn(ROUTES, pathname);
}

export async function handlePage(request: Request, env: AuthEnv): Promise<Response> {
  const url = new URL(request.url);
  const route = ROUTES[url.pathname as keyof typeof ROUTES];
  if (request.method === "GET") return route.show(request, env, url);
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  // A form posted from another site, or without our token, goes no further.
  if (request.headers.get("content-type")?.includes("application/x-www-form-urlencoded") !== true) return (logRejection(url.pathname, "content_type_unsupported"), new Response("Unsupported content type", { status: 415 }));
  const form = await request.formData();
  const refused = await checkCsrf(request, form.get("csrf"), env.BETTER_AUTH_SECRET, base(env));
  if (refused) {
    logRejection(url.pathname, refused);
    return html(page("Cannot continue", "<p>This form could not be checked. Go back, reload the page and try again.</p>"), 403);
  }
  return route.submit(request, env, form);
}
