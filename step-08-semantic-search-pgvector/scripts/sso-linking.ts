// Links one company's OIDC identity provider to its organization, through the server's own
// endpoints and signed in as an admin of that company. So every rule the server has applies: only
// that company's admin, only a provider address listed in TRUSTED_IDP_ORIGINS, and nobody can
// sign in through it until the company has proved with DNS that it owns the email domain.
//
// No imports, so the tests can run it against the Worker.

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<Response>;

const NEEDED = ["SSO_SERVER_URL", "SSO_ADMIN_EMAIL", "SSO_ADMIN_PASSWORD", "SSO_PROVIDER_ID"] as const;
const NEEDED_TO_REGISTER = ["SSO_COMPANY_ID", "SSO_ISSUER", "SSO_DOMAIN", "SSO_CLIENT_ID", "SSO_CLIENT_SECRET"] as const;

export async function linkSso(
  command: "register" | "verify",
  env: Record<string, string | undefined>,
  send: Fetch,
  log: (line: string) => void,
): Promise<void> {
  const names = command === "register" ? [...NEEDED, ...NEEDED_TO_REGISTER] : [...NEEDED];
  const missing = names.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`Set ${missing.join(", ")} in .env.sso (see .env.example).`);
  const value = (name: (typeof NEEDED)[number] | (typeof NEEDED_TO_REGISTER)[number]) => env[name]!.trim();

  const server = new URL(value("SSO_SERVER_URL"));
  // The admin's password and the client secret are about to be sent there.
  if (server.protocol !== "https:" && server.hostname !== "localhost") throw new Error("SSO_SERVER_URL must start with https://.");
  const providerId = value("SSO_PROVIDER_ID");
  // The ID becomes part of a DNS name, which limits its length and characters.
  if (!/^[a-z0-9-]{1,40}$/.test(providerId)) throw new Error("SSO_PROVIDER_ID: use up to 40 lowercase letters, digits and hyphens.");

  let cookie = "";
  async function post(path: string, body: Record<string, unknown>): Promise<Response> {
    const response = await send(`${server.origin}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.origin, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      // The server's message only: never the request, which holds the password or secret.
      const reply = (await response.json().catch(() => ({}))) as { message?: string };
      throw new Error(`${path} was refused (${response.status}): ${reply.message ?? "no reason given"}`);
    }
    return response;
  }

  const signedIn = await post("/sign-in/email", { email: value("SSO_ADMIN_EMAIL"), password: env.SSO_ADMIN_PASSWORD });
  cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

  if (command === "verify") {
    await post("/sso/verify-domain", { providerId });
    log("The domain is verified. Staff can now use company sign-in.");
    return;
  }

  const domain = value("SSO_DOMAIN").toLowerCase();
  const response = await post("/sso/register", {
    providerId,
    issuer: value("SSO_ISSUER"),
    domain,
    organizationId: value("SSO_COMPANY_ID"),
    oidcConfig: { clientId: value("SSO_CLIENT_ID"), clientSecret: value("SSO_CLIENT_SECRET"), pkce: true },
  });
  const { domainVerificationToken } = (await response.json()) as { domainVerificationToken: string };

  log("Linked. Two things to do before staff can sign in:");
  log(`1. In the identity provider, allow this redirect address:\n   ${server.origin}/api/auth/sso/callback/${providerId}`);
  log(`2. Add this DNS TXT record, wait for it to appear, then run \`npm run sso:link -- verify\`:\n   name:  _better-auth-token-${providerId}.${domain}\n   value: ${domainVerificationToken}`);
}
