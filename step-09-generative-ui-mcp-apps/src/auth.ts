import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";

// Better Auth is the OAuth server for this MCP server: it signs users in, asks for consent,
// issues the tokens Claude and ChatGPT send to /mcp, and keeps its data in D1 (binding DB).

// Only what auth needs, so the CLI that generates the schema can build it without a full Env.
// (Spelled out, because Wrangler types a plain variable by its exact value in wrangler.jsonc.)
export type AuthEnv = {
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  TRUSTED_IDP_ORIGINS?: string;
};

// Where the sign-in, company picker and consent screens live (built in a later prompt).
// Better Auth sends the browser here during an OAuth sign-in.
export const PAGES = {
  login: "/sign-in",
  selectCompany: "/select-company",
  consent: "/consent",
  // Where an invited person accepts. Not part of connecting: the admin sends them the link.
  acceptInvitation: "/accept-invitation",
} as const;

// The claim that carries the company chosen when the user connected. Step 4's /mcp guard reads
// it from the verified token, so a tool never has to be told which company to use.
export const ORG_CLAIM = "org_id";

// The hooks below need the auth instance they are part of. Typing them through it would make
// TypeScript's inference circular, so they use this small view of it, filled in once it exists.
type SelfView = {
  api: { createOrganization(input: { body: { name: string; slug: string; userId: string } }): Promise<unknown> };
  $context: Promise<{
    adapter: {
      findMany<T>(query: { model: string; where: { field: string; value: string }[]; limit?: number }): Promise<T[]>;
    };
  }>;
};

// A secret that is missing, short or still the example placeholder would make every cookie and
// stored key guessable, so refuse to start rather than run with it.
function checkSecret(secret: string | undefined): string {
  if (!secret || secret.length < 32 || secret.startsWith("replace-with")) {
    throw new Error("BETTER_AUTH_SECRET must be a random string of at least 32 characters (see .dev.vars.example).");
  }
  return secret;
}

export function createAuth(env: AuthEnv) {
  const baseURL = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const self: { view?: SelfView } = {};

  // The identity providers a company may sign in with must come from addresses Stockroom has
  // checked: Better Auth fetches the provider's discovery document from them, and trusts them
  // for requests from their own origin. They are listed in TRUSTED_IDP_ORIGINS (wrangler.jsonc),
  // so adding a customer's provider is a reviewed change, never something a user can do alone.
  const idpOrigins = (env.TRUSTED_IDP_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  // How many companies a user administers. Only admins may register an identity provider.
  async function companiesAdministeredBy(userId: string): Promise<number> {
    const context = await self.view!.$context;
    const rows = await context.adapter.findMany<{ organizationId: string }>({
      model: "member",
      where: [
        { field: "userId", value: userId },
        { field: "role", value: "admin" },
      ],
    });
    return rows.length;
  }

  // The company IDs a user belongs to, read straight from the membership table.
  async function companiesOf(userId: string, limit?: number): Promise<string[]> {
    const context = await self.view!.$context;
    const rows = await context.adapter.findMany<{ organizationId: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
      limit,
    });
    return rows.map((row) => row.organizationId);
  }

  const auth = betterAuth({
    // The address clients use. It becomes the token issuer (baseURL + basePath).
    baseURL,
    // Every Better Auth route lives under this path, for example /api/auth/sign-in/email.
    basePath: "/api/auth",
    // Signs and encrypts cookies and stored secrets. Never commit it; .dev.vars locally, a Wrangler secret when deployed.
    secret: checkSecret(env.BETTER_AUTH_SECRET),
    // D1 is detected from the binding. It is used for auth data only, never business data.
    database: env.DB,

    // Email and password is the simplest sign-in with no outside accounts. Email verification is
    // off because this server sends no email yet; turn it on when you add an email provider.
    // Limits sign-in attempts per IP. Counts are kept in D1, because the default (memory) is
    // per Worker copy, so an attacker would just reach another copy and start again.
    rateLimit: { enabled: true, storage: "database" },

    emailAndPassword: { enabled: true, minPasswordLength: 12 },

    // Where the browser may come from on requests that carry a sign-in cookie: this server, plus
    // the identity providers listed above.
    trustedOrigins: [baseURL, ...idpOrigins],

    // Companies change a provider by removing it and registering it again, which forces the
    // domain check to run again. (Better Auth's own guard for edits needs database transactions,
    // which D1 does not offer.)
    disabledPaths: ["/sso/update-provider"],

    advanced: {
      // Behind Cloudflare the caller's real IP is in this header, which rate limits rely on.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    databaseHooks: {
      user: {
        create: {
          // A user's first sign-in creates a personal company they administer. Only the user's
          // own ID and name are used, never anything the client sent.
          after: async (user, context): Promise<void> => {
            // Staff who arrive through their company's identity provider belong to that company
            // already (the SSO plugin adds them as members), so they don't get a personal one.
            if (context?.path?.startsWith("/sso/")) return;
            await self.view!.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // Start each session in one of the user's companies, so people who belong to just
          // one never see a company picker. The picker only appears for several (see postLogin).
          before: async (session) => {
            const [first] = await companiesOf(session.userId, 1);
            return { data: { ...session, activeOrganizationId: first ?? null } };
          },
        },
      },
    },

    // Our own rule for identity providers: every provider belongs to one company, so the people
    // who sign in through it end up in that company and nowhere else.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/sso/register" && typeof ctx.body?.organizationId !== "string") {
          throw new APIError("BAD_REQUEST", { message: "organizationId is required: a provider belongs to one company." });
        }
      }),
    },

    plugins: [
      // Signs the access tokens with keys stored in D1 and publishes them at /api/auth/jwks, so /mcp can
      // check a token locally. disableSettingJwtHeader stops it adding a JWT to ordinary responses.
      jwt({ disableSettingJwtHeader: true }),

      // Companies and roles. The creator of a company is its admin; everyone else is a member.
      organization({
        allowUserToCreateOrganization: true,
        creatorRole: "admin",
        // Only someone who has PROVED they own the invited address may accept. Without this,
        // anyone who signs up with that email first could join the company. (It is off by default.)
        requireEmailVerificationOnInvitation: true,
        organizationHooks: {
          // An invitation is only as good as the person who sent it: if they have since been
          // removed or demoted, it can't be accepted.
          beforeAcceptInvitation: async ({ invitation }) => {
            const context = await self.view!.$context;
            const inviter = await context.adapter.findMany<{ role: string }>({
              model: "member",
              where: [
                { field: "userId", value: invitation.inviterId },
                { field: "organizationId", value: invitation.organizationId },
              ],
              limit: 1,
            });
            if (inviter[0]?.role !== "admin" && inviter[0]?.role !== "owner") {
              throw new APIError("FORBIDDEN", { message: "This invitation is no longer valid. Ask a company admin for a new one." });
            }
          },
        },
      }),

      // Single sign-on: a company registers its own identity provider (OIDC or SAML) and its
      // staff sign in with their company accounts. It proves WHO someone is, and nothing more:
      // what they may do is still decided by the membership table and the role checks above.
      sso({
        // A provider starts unverified and cannot sign anyone in until its owner proves, with a
        // DNS record, that they control the domain. Without this, any user could register a
        // provider for someone else's domain and sign in as their staff.
        domainVerification: { enabled: true },

        // Staff who sign in are added to the provider's company as plain members. There is no
        // getRole, so a role claim from the identity provider can never make anyone an admin;
        // admins are named inside our own system.
        organizationProvisioning: { defaultRole: "member" },

        // Only admins of a company may register providers, and at most three each.
        providersLimit: async (user) => ((await companiesAdministeredBy(user.id)) > 0 ? 3 : 0),
      }),

      // The OAuth 2.1 authorization server, set up as the MCP server's sign-in. Do not add
      // oauthProvider() as well: mcp() already is one.
      mcp({
        // The MCP endpoint these tokens are for (RFC 8707). A token minted for anything else is rejected.
        resource: `${baseURL}/mcp`,
        loginPage: PAGES.login,
        consentPage: PAGES.consent,

        // After sign-in and before consent, the user picks which company this connection is for.
        // The chosen company becomes the consent's reference ID, and then a claim in the token.
        postLogin: {
          page: PAGES.selectCompany,
          // Ask only people in several companies, and ask every time they connect. When the page
          // sends them back, check the session really holds one of their companies.
          shouldRedirect: async ({ session, user, isContinuation }): Promise<boolean> => {
            const companies = await companiesOf(user.id);
            if (companies.length <= 1) return false;
            const active = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
            return !(isContinuation && active != null && companies.includes(active));
          },
          // The company this connection is for. People in several companies chose one on the picker
          // page. For everyone else it is their only company, which can't be read from the session
          // on a first sign-in, because the personal company is created just after the session.
          consentReferenceId: async ({ session, user }): Promise<string> => {
            const active = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
            const companies = await companiesOf(user.id);
            if (active && companies.includes(active)) return active;
            if (companies.length === 1) return companies[0]!;
            throw new APIError("BAD_REQUEST", { message: "Choose a company before connecting." });
          },
        },

        // Puts the chosen company in the token. The role is NOT put here: it is looked up in the
        // database on every request, so a demotion takes effect on the next call.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),

        // Only the user-consent flow. client_credentials (a client acting with no person behind
        // it) is on by default, but nothing here needs it and Claude does not support it.
        grantTypes: ["authorization_code", "refresh_token"],

        // Dynamic Client Registration, kept only as the fallback the spec still allows for clients
        // that do not publish a metadata document. Registration is open, because a client has no
        // account yet; each client still needs the user's consent before it gets a token.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),

      // Client ID Metadata Documents: a client's client_id is the HTTPS address of its own
      // description, so there is nothing to register. This is what the 2026-07-28 spec prefers.
      cimd({
        // Our Workers-safe downloader (see cimd-fetch.ts).
        fetchClientMetadataResource,
        // Apply the MCP 2026-07-28 rules: documents must include client_name and redirect_uris.
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });

  self.view = auth as unknown as SelfView;
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

// One instance per Worker copy: it holds no request data, only settings and small caches.
let instance: Auth | undefined;

export function getAuth(env: AuthEnv): Auth {
  instance ??= createAuth(env);
  return instance;
}
