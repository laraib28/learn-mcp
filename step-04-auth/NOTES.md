https://learn-mcp-step-04.laraib28.workers.dev (MCP endpoint: https://learn-mcp-step-04.laraib28.workers.dev/mcp)

# Step 04 notes

Dates in these notes are shown in UTC.

## Single sign-on (SSO) and the connector's sign-in

**What I added.** The `@better-auth/sso` plugin, so a company can register its own identity provider (Okta, Microsoft Entra ID and so on, over OIDC or SAML) and its staff sign in with their company accounts when they connect the server from Claude or ChatGPT.

**Two different sign-ins that fit together.** They are easy to mix up:

| | The connector's OAuth sign-in | SSO |
| --- | --- | --- |
| Who asks for it | The AI app (Claude, ChatGPT), on its first call to `/mcp` | Our sign-in page, for one person |
| Our server is | The **authorization server**: it issues the token the AI app sends to `/mcp` | A **client** of the company's identity provider (a relying party) |
| What it proves | This AI app may act for this person, in this company, on this server | Who the person is |
| What it produces | An access token for `/mcp` | A Better Auth session (a cookie) |

The browser journey when someone at a company connects:

1. The AI app calls `/mcp` with no token and gets `401` with a `WWW-Authenticate` link to our discovery documents.
2. It starts our OAuth sign-in (Authorization Code + PKCE) and opens `/api/auth/oauth2/authorize` in the browser.
3. We have no session yet, so Better Auth sends the browser to our `loginPage`.
4. The sign-in page offers "Sign in with your company". It posts the person's email domain (or the provider ID) to `POST /api/auth/sign-in/sso` with a `callbackURL` that returns to step 3's authorize URL, and redirects the browser to the answer's `url`.
5. The company's identity provider checks the person (password, MFA) and sends the browser back to `/api/auth/sso/callback/<providerId>`.
6. The SSO plugin checks the ID token, creates or finds the user, adds them to the company as a **member**, and sets our session cookie.
7. The browser carries on with the OAuth flow from step 3, now signed in: the company picker (only if they belong to several), the consent screen, and then **our own** access token for `/mcp`, with the chosen company in the `org_id` claim.
8. The AI app sends that token on every call, and the `/mcp` guard checks it.

The company's token never reaches `/mcp`. It was made for our sign-in server, not for this server, so passing it on would break the audience rule.

**What stays ours.** SSO only answers "who is this?". Everything about what they may do is decided by our own rules, exactly as before:

- Company: only from the verified token, chosen when they connected. Membership and role are looked up in the `member` table on every request.
- Role: staff who arrive through SSO are added as `member` (`organizationProvisioning.defaultRole`). There is no `getRole`, so a `role` or `groups` claim from the identity provider can never make someone an admin. Admins are named inside our system. A test sends `role: "admin"` in the ID token and checks the person is still a plain member.
- Notes and tools: unchanged. Keys are `org:<orgId>:user:<userId>:note:<noteId>`, and `list_company_members` is still admin-only.
- Staff who sign in through SSO are not given a personal company, because they already belong to their company.

**Rules I set (in `src/auth.ts`).**

- **Domain verification is on.** A provider cannot sign anyone in until the company proves, with a DNS TXT record, that it owns the domain. Without it, any user could register a provider for someone else's domain.
- **Only admins register providers, one company each.** The `/sso/register` request must name an `organizationId` (my own check), the plugin then requires the caller to be an admin of that company, and `providersLimit` is 3 for admins and 0 for everyone else.
- **Only identity providers Stockroom has checked.** Better Auth fetches the provider's discovery document and trusts its address for requests from that origin. So the addresses go in `TRUSTED_IDP_ORIGINS` in `wrangler.jsonc`, a reviewed change by the FDE, not something a user can do alone. Empty means no company can use SSO yet.
- **No editing a provider in place** (`/sso/update-provider` is disabled). Changing the domain or issuer means deleting and registering again, which makes the company prove the domain again. Better Auth's own edit guard needs database transactions, which D1 does not have.
- **No account takeover.** If a password account already exists with the same email and its email is not verified, SSO does not link to it. A test checks the existing account gains no link and no membership.
- IdP-initiated SAML stays off, and PKCE stays on for OIDC.

**Setting up a company (the order).**

1. The FDE checks the company's identity provider, adds its address to `TRUSTED_IDP_ORIGINS` and redeploys.
2. A company admin registers it with `POST /api/auth/sso/register` (`providerId`, `issuer`, `domain`, `organizationId`, `oidcConfig` or `samlConfig`) and gets a `domainVerificationToken`.
3. The company publishes the TXT record `_better-auth-token-<providerId>.<domain>` with that value, then calls `POST /api/auth/sso/verify-domain`.
4. The company's IT team registers our redirect address with its identity provider: `<BETTER_AUTH_URL>/api/auth/sso/callback/<providerId>` (OIDC) or `<BETTER_AUTH_URL>/api/auth/sso/saml2/sp/acs/<providerId>` (SAML).
5. Staff connect the server from Claude or ChatGPT and choose "Sign in with your company".

**Not tested yet.** The sign-in, company picker and consent pages now exist, but I have not run the SSO journey above against a real identity provider. The tests cover registering, domain proof, the redirect to the identity provider (with PKCE), the callback and the membership and role rules. The mock identity provider in `test/sso.test.ts` answers the few requests Better Auth makes to it.

Sources: Better Auth's SSO plugin docs, the field guide's SSO section (read through a summary, because the page text was cut off before that section, and the guide says that part was not built or run), and the package's own types.

## Enterprise-Managed Authorization (EMA)

**How it differs from SSO.**

| | SSO (what I built) | Enterprise-Managed Authorization |
| --- | --- | --- |
| Is a person present? | Yes: a browser sign-in, then a consent screen | No: nobody clicks anything |
| Who decides if this person may use this server? | Our server, after the person consents | The company's identity provider, by admin policy set once |
| What does our server trust the identity provider for? | Authentication only ("this is Farah") | Authentication and authorization ("Farah may use this server, for these scopes") |
| What does the AI app do? | Opens a browser and follows our OAuth flow | Signs in to the company once, then trades its identity token at the identity provider for a pass, and sends the pass to our token endpoint |
| What reaches our server? | A browser redirect to `/sso/callback` | A `POST` to our token endpoint |

The EMA flow:

1. The employee signs in to the AI app through the company's identity provider. The app keeps the identity assertion (an ID token, or a SAML assertion).
2. The app sends a token exchange to the **identity provider's** token endpoint (`grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `requested_token_type=urn:ietf:params:oauth:token-type:id-jag`, `audience=` our issuer, `resource=` our `/mcp` address). The identity provider checks the admin's policy and returns an **ID-JAG** (Identity Assertion Authorization Grant), valid for about five minutes.
3. The app sends the ID-JAG to **our** token endpoint with `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` and `assertion=<the ID-JAG>`, with no browser.
4. Our server validates it and answers with **our own** access token, for `/mcp` only.

**What our auth server would need to accept an ID-JAG.**

1. **Say so.** List `urn:ietf:params:oauth:grant-type:jwt-bearer` in `grant_types_supported`, and `urn:ietf:params:oauth:grant-profile:id-jag` in `authorization_grant_profiles_supported`, in our metadata.
2. **Know whose passes to accept.** Trust only identity providers a company's admin has registered and we have checked, which we already store (issuer and company in the `ssoProvider` table). An unknown `iss` is refused. The list is never published.
3. **Check the pass against the identity provider's published keys.** Read the header: `typ` must be `oauth-id-jag+jwt`, and the algorithm must be on an allow-list (RS256, ES256), never `none` and never a shared-secret one. Fetch the identity provider's key set from its discovery document (cached, through the same no-redirect, public-HTTPS-only fetcher as Client ID Metadata Documents) and verify the signature with the key named by `kid`.
4. **Check the claims.** `iss` is the identity provider we trust. `aud` is **our** issuer (`<BETTER_AUTH_URL>/api/auth`). `exp` has not passed and `iat` is not in the future (small clock allowance, and a short lifetime). `jti` has not been used before (a replay table in D1). `client_id` equals the client that authenticated at our token endpoint. If `resource` is present it is our `/mcp` address. Any `scope` is cut down to what we allow.
5. **Map the person.** Look up the user by (identity provider, `sub`) first. Only if that finds nothing, fall back to `email`, and only for an existing account when the company's domain is verified and the email is on that domain, the same rule that stops SSO account takeover. If still nothing, create the user and add them to the provider's company as a `member`, as SSO does.
6. **Take the company from the provider, not the pass.** The company is the one the identity provider is registered to, never a value from the request.
7. **Apply our rules, then issue our own token.** Re-check membership and role in the database, refuse if the person has been removed, and issue an access token for `/mcp` with the `org_id` claim, `azp` set to the client, and a short life. Never forward the pass or any token from the identity provider.
8. **Let the company choose.** A per-company switch in our own database for whether EMA is allowed, so an admin opts in.

**Does Better Auth support it yet? No, so I did not build it.** I searched the installed packages (`better-auth`, `@better-auth/oauth-provider`, `@better-auth/mcp`, `@better-auth/sso`, `@better-auth/core`) for the ID-JAG token type, the `jwt-bearer` grant, token exchange and `authorization_grant_profiles_supported`, and found nothing. The only `jwt-bearer` string is the client-assertion type, which is a different thing (how a client proves who it is, not a grant). The provider does have a general `extensions: [{ grants }]` hook for adding a custom grant type, so we could write the eight steps above ourselves, but that is writing the feature, not using Better Auth's support for it.

Two more reasons not to build it now:

- The MCP client matrix I read has rows for Claude, Claude Desktop, Claude Code and ChatGPT, but their Enterprise Auth cells looked blank, so I could not confirm that either sends ID-JAGs yet. I could not test it against a real client. Check the live page before relying on this.
- The ID-JAG specification is still an IETF Internet-Draft (version -06 when I read it), and the MCP extension quotes section numbers from an older one, so details may change.

Sources: the MCP extension overview and specification (`2026-07-28`), the IETF draft `draft-ietf-oauth-identity-assertion-authz-grant`, of which I read the first part directly and the rest through a summary (so replay and scope rules in its processing section are not checked here), and the client matrix.

## What went wrong: "Cannot continue" at live sign-in

- **What happened.** The sign-in page passed the local tests but failed live. Every submit showed "Cannot continue: This form could not be checked".
- **Cause.** The CSRF check requires the form's `Origin` header to be this server. The pages also sent `Referrer-Policy: no-referrer`, which makes the browser send `Origin: null` on a form submit, so the check refused every genuine sign-in. The tests had missed it because they set `Origin` by hand.
- **Fix.** The pages now send `Referrer-Policy: same-origin` (`Origin: null` is still refused), and the test browser picks `Origin` the way a real browser does. Fixed in version `62ab248f`.
- **Now.** A refused form writes a log line with a reason code, such as `csrf_origin_null`, and never a token, cookie or password. `npx wrangler tail learn-mcp-step-04` shows it.

## Practice

Practice: TODO

## Reflection

TODO: what I learned.

TODO: what was hard and how I got past it.

TODO: what I will learn next on my own.

Practice: 1 A, 2 C, 3 D, 4 C, 5 D, 6 C, 7 A, 8 B, 9 C, 10 A (6/10)

I learned how to build an MCP server with sign-in and use it in chat with authentication.
I faced a problem with sign-in: the live form kept saying "Cannot continue" even though it worked locally. I found the cause in the logs with Claude Code (the CSRF origin check), fixed it and redeployed.
I will focus on my weak areas: lessons 18.3, 18.7 and 12.3.