# Tenancy: how this server keeps companies apart

A **tenant** is one customer company. One deployment of this server serves all of them, and no company may ever see another's data.

Status: the tenant module (`src/tenant.ts`) and the tenant router (`src/tenant-router.ts`) are built. Company settings and member tools are built. The cross-tenant suite passes (see Test results). The dedicated Neon database has been created. "Today" below means the code as copied from step 6, before that work.

## The three isolation models

- **Shared schema with row-level security (RLS):** every company's rows sit in the same tables. Each row has an `org_id`, and Postgres hides the rows of other companies.
- **Schema per tenant:** one database, with a separate set of tables for each company.
- **Database or Neon project per tenant:** each company has its own database. On Neon the recommended form is one **project** per company, which also gives it its own compute.

| | Shared schema with RLS | Schema per tenant | Database or project per tenant |
| --- | --- | --- | --- |
| **Isolation** | Depends on the policies, the connector role and the server setting the right company. A missing policy or a role with `BYPASSRLS` exposes everyone. | Separated by name. A query pointed at the wrong schema, or a role with too many grants, crosses over. | Strongest. A forgotten filter cannot reach another company's rows. Sending a request to the wrong database still can. |
| **Cost** | Lowest. A new company is a few more rows. | Low on compute, but each company adds a full set of tables, and thousands of them strain Postgres's catalog. | Highest to run and look after. Idle Neon projects scale to zero, but each one counts against the plan's project limit. |
| **Migrations** | Run once. | Run once per company. | Run once per database, so it needs a script, and a failed one leaves databases on different versions. |
| **Noisy neighbours** | One company's heavy queries slow the others. | The same: compute is shared. | A separate project has its own compute, so a spike stays with its owner. Two databases in one project still share compute. |
| **Backups and restore** | Restoring to a point in time rewinds everyone. Recovering one company means copying its rows out of a restored branch by hand. | The same in practice: one company cannot be restored on its own with Neon's instant restore. | A project per company can be restored by itself. |
| **Compliance** | One region and one set of backups for all. Hard to meet "our data must be kept apart" or "our data must stay in our country". | Same region and backups, so it adds little. | A project can be in the region the contract names, and deleting the company can mean deleting its project. |

## Decision

1. **Most companies use the shared schema with RLS.** This is the `shared` tier. It is cheap, one migration covers everyone, and step 6 already built and tested it.
2. **A company that pays or must comply gets a dedicated Neon database, in its own Neon project.** This is the `enterprise` tier. A separate project, not just a second database, is what gives it its own compute, restore history and region.
3. **No schema per tenant.** It costs nearly as much work as a database per tenant, without the separate compute or restore. Neon does not generally recommend it.

A company moves to `enterprise` only for a reason we can write down: a contract asking for separate storage or a region, its own restore point, or traffic that slows others.

**The same code and the same migrations serve both tiers.** The dedicated database keeps `org_id` and RLS too, so a routing mistake meets a second wall: the policy returns nothing for a company whose rows are not there.

**What this does not protect against.** RLS trusts the company the server sets. It cannot tell whether that value was right. So the real boundary is the token check, the one place in code that sets the company, and who holds the database passwords. The sign-in database (D1) is shared by every company in both tiers.

## Where the server touches company data today

The server has **8 tools, no resources, no prompts and no KV**.

### The tenant context

Today `identityFromClaims` in `src/mcp-auth.ts` builds `{ userId, orgId, role }` for each request: the user and company from the verified token, and the role from the `member` table. `currentIdentity()` in `src/identity.ts` hands it to tools.

The plan is a `src/tenant.ts` module that resolves `{ orgId, userId, role, tier, requestId }` once per request, in the same place. Membership and role are still checked on every call, so removing or demoting someone works at once. Nothing is kept between requests.

### Tools

| Tool | Data it touches | How it gets the tenant context today | Plan |
| --- | --- | --- | --- |
| `whoami` | The context itself | `currentIdentity()` | Read the tenant context. |
| `list_company_members` | D1 `member` and `user` | `orgId` and `role` from `currentIdentity()`; the query filters by company (`src/members.ts`) | Pass the context to `listMembers`, not a bare `orgId`. |
| `describe_schema` | Neon table design, no rows | `forTenant(currentIdentity())` | Go through the tenant router. |
| `answer_business_question` | Neon sales rows | `forTenant({ orgId })` plus `org_id = $1` | Go through the tenant router. |
| `list_orders` | Neon sales rows, and a page cursor | The same | Router. Also put the company and user in the cursor and refuse a mismatch (book lesson 18.12). Today a forged cursor only moves within the caller's own orders. |
| `get_sales_summary` | Neon sales rows | The same | Go through the tenant router. |
| `create_order` | **Writes** Neon orders | The same | Router. |
| `compare_designs` | Neon sales rows and `staging.flat_sales` | The same | Router. |

No tool takes a company or user ID as input. That stays true for the new tools.

### Resources and prompts

None. If one is added, its handler takes the same tenant context, and a result that depends on the caller is marked `cacheScope: "private"`.

### KV and caches

None today. Company settings will add the first:

- Key: `tenantKey(ctx, "settings")`, which gives `org:<orgId>:settings`. No code builds a key by hand.
- Neon holds the real values; KV is a copy that is cleared on update and may be up to a minute stale.
- Hyperdrive query caching stays **off** for every config, because the cache cannot see which company is asking.

### Database access

| Place | What it does | Plan |
| --- | --- | --- |
| `forTenant` in `src/db.ts` | Sets the company for one transaction | The router picks the connection, then calls this. It stays the only place that sets the company. |
| `withDatabase` in `src/db.ts` | Opens a connection | Only the router and `forTenant` use it. |
| Policies in `db/migrations/007_row_level_security.sql` | Hide other companies' rows | Unchanged. Every new table gets its own policy in the migration that creates it. |

### Sign-in data (D1)

| Place | What it does | Plan |
| --- | --- | --- |
| `src/mcp-auth.ts` | Checks membership and reads the role on every request | Moves into the tenant module. |
| `src/auth.ts` | Creates a personal company, lists a user's companies, puts the chosen company in the token | Unchanged. This is where the company in the token comes from. |
| `src/pages.ts` | Company picker and consent screen | Unchanged: it lists only the user's own companies and refuses any other. A new page lets an invited person accept. |

### Logs

| Log line today | Company in it? | Plan |
| --- | --- | --- |
| `<tool> failed: …` (`src/results.ts`) | No | One structured line for **every** tool call, including refused ones: company, user, request ID, tier, tool, outcome, duration. |
| `db_connection_error`, `db_close_error` (`src/db.ts`) | No | Add the company and request ID. |
| `page_rejected` (`src/pages.ts`) | No | Unchanged: it can happen before we know the company. |

Logs never hold tokens, tool inputs, rows or connection strings.

### Scripts run by a person

These use the owner's connection string, which skips RLS, from a git-ignored file. The Worker never has it.

| Script | Plan |
| --- | --- |
| `scripts/migrate.ts` | Add a script that runs it across every tenant database. |
| `scripts/seed-company.ts` | Takes the company ID from the person running it. Point it at the right database for an enterprise company. |
| `scripts/anomalies.ts` | Teaching demo on one database. Unchanged. |

## What gets built, in order

1. **Tenant module:** the context above, plus `tenantKey()`, `tenantObjectName()` and the `TenantEnvelope` type (`{ orgId, userId, requestId }`) for later background work.
2. **Tenant router:** a `tenants` table (`org_id`, `tier`, binding name) in the shared database, under RLS. A company with no row is `shared`. A row naming a binding that doesn't exist is an error, **never** a fallback to the shared database. The enterprise company gets its own Neon project and its own Hyperdrive config with caching off.
3. **Settings and members:** `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`. All take the tenant context; the three that change things check for admin.
4. **Cross-tenant tests** in `test/tenancy/`, with one shared and one dedicated company.

## Running both tiers

| Task | Command |
| --- | --- |
| Migrate every tenant database | `npm run db:migrate:all` |
| Give a company the dedicated database | `npm run db:tenant -- <company ID> enterprise HYPERDRIVE_ENTERPRISE` |
| Move it back to shared | `npm run db:tenant -- <company ID> shared` |
| Load demo sales into a dedicated company | `npm run db:seed -- <company ID> HYPERDRIVE_ENTERPRISE` |

`db:tenant` changes where the server looks. It does not move rows.

## Settings and members

**Settings** (currency, fiscal year start month, sales threshold) are in `company_settings` in the company's own database, under row-level security. Workers KV caches them under `org:<orgId>:settings`. An update clears the cache, but KV can serve the old value for about a minute elsewhere, and never longer than 5 minutes.

**The company playbook** (sales targets, product terms and sign-off steps) is in `company_playbook` in the company's own database, under row-level security, with the list sizes checked in the table too. Only `update_company_playbook` writes it, and only for admins. Everyone in the company reads it through the `company-playbook` skill (step 10), which the server builds for the company in the token on every call, so one company's playbook is never listed or served to another. Every value is shown as quoted data, and every skills answer is cached `private`.

**Members** live in the sign-in database (D1). The tools write there through Better Auth's database adapter, after checking that the caller is an admin of the company in the token.

- `remove_member` takes effect on the person's next call. It also cancels invitations waiting for them and ends their saved connections to this company.
- An admin can't remove themselves, so a company keeps an admin.
- An invitation lasts 48 hours, and stops working if the admin who sent it is removed or demoted.
- If a company uses single sign-on, a removed person who can still sign in through its identity provider is added back as a member. Remove them there too.

## Single sign-on for one company

A company can link its own OIDC identity provider to its organization. Staff who sign in through it join that company as **members**; whatever the provider says about their role is ignored.

Someone who is already a member keeps their current role. Someone with a pending invitation to the company is **not** added by single sign-on: they have to accept the invitation, or wait for it to expire (48 hours). So don't invite staff who will arrive through single sign-on.

To link one:

1. Add the provider's address to `TRUSTED_IDP_ORIGINS` in `wrangler.jsonc` and deploy.
2. Copy the `SSO_` lines from `.env.example` into `.env.sso` and fill them in.
3. Run `npm run sso:link`. It prints the redirect address for the identity provider and a DNS record to add.
4. Once the DNS record is live, run `npm run sso:link -- verify`.

### How this differs from step 4

Step 4 added the SSO plugin and its safety rules. The rules are unchanged here. What step 7 adds is that the company SSO leads to is now a full tenant:

| | Step 4 | Step 7 |
| --- | --- | --- |
| What SSO gives you | A signed-in person in a company | The same person, whose company decides which database, settings and cache keys they get |
| Linking a provider | By calling the endpoints by hand | `npm run sso:link` |
| Tested | Registration, the redirect and the callback | Also the whole journey, from connecting an AI app to a token for the right company |
| Removing someone | Takes away their membership | `remove_member` does it from the chat, but see the warning above: SSO adds them back at their next sign-in |

### Someone who belongs to two companies

- Signing in through Acme's provider does **not** lock the connection to Acme. After signing in, they see the company picker and choose either one.
- Their role is the one they have in the chosen company: they can be a member of Acme and an admin elsewhere.
- One connection works in one company. To use the other, they connect again.
- The other company does not get Acme's protection: someone who joined it with a password can still sign in with that password. Neither company can require its own sign-in yet.
- If a password account with the same email already exists and the email is unverified, company sign-in is **refused**, so a stranger can't claim an account. Today that is every password account (see the next section).

## Known limit: invitations need a verified email, and this server can't verify one

The server sends no email. An invitation is accepted only by a signed-in user whose **verified** email matches it, because otherwise anyone who signed up with that address first could join the company.

Today **nothing on this server marks an email as verified**: not password sign-up, and not single sign-on as it is configured. So until email verification is added, a person with the server's Cloudflare account has to confirm who the invitee is (for example by phone) and then mark the address by hand:

```powershell
npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "update user set emailVerified = 1 where email = 'person@example.com'"
```

The fix is to add an email provider and turn on Better Auth's email verification.

## Test results

Run on 11 December 2026. `npm test`: **220 passed, 0 failed** (167 existing tests, then 53 cross-tenant tests). `npm run typecheck`: passed.

The cross-tenant suite is in `test/tenancy/`. Company A (shared tier) attacks company B (enterprise tier). It runs on two local Postgres databases (PGlite) built from the same migrations, as the `stockroom_app` role. B's rows are in its own database, and a copy is deliberately left in the shared one, so row-level security has something to block.

| Attack, acting as company A | What was tried | Result |
| --- | --- | --- |
| Every tool (all 13) | Each called with B's company and user IDs added to the arguments. A new tool without an attack fails the suite | Blocked |
| Guessed order IDs | Forged page cursors pointing at B's order; B's customer and product names as filters and in a new order | Blocked |
| Resources and prompts | The server has none: the lists are empty, and reading four guessed URIs or getting a prompt fails | Blocked |
| KV keys | A reads settings while B's are cached; B's key passed as an argument; key parts containing `:` | Blocked |
| Query with no `WHERE` | `select *` on all 8 tables with an `org_id`, an update with no `WHERE`, an insert into B, and no company set at all | Blocked by row-level security |
| Switching company | A token naming B for a user who isn't in B, on every tool; making B active in A's browser session | Refused |
| Access after removal | A member of B is removed, then reuses the same token on every tool | Refused on the next call |

### Proof that the suite can catch a leak

Each leak was planted on purpose, the suite was run, and the file was restored.

| Planted leak | Result | What the tests reported |
| --- | --- | --- |
| `src/settings.ts`: one KV key, `"settings"`, for every company | 2 failed, 51 passed | A asked for its settings and got B's currency, `JPY`, instead of `PKR` |
| Row-level security turned off on `public.orders` | 5 failed, 48 passed | A's query with no `WHERE` saw B's orders |

With the second leak the tool tests still passed, because every tool query also filters by `org_id`. Only the tests that query the database without that filter noticed. That is why both kinds of test are needed.

### What this does not cover

- It runs on PGlite, not on Neon or through the real Hyperdrive service. Check the deployed server with [DEPLOY.md](DEPLOY.md).
- Single sign-on and the invitation page have their own tests in `test/`.

## Sources

- [Neon: multitenancy](https://neon.com/docs/guides/multitenancy)
- Book: [19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9 One company per transaction](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.10 Where the guarantee stops](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/), [19.11 Each company's own rules and data](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/), [19.12 Proving the data stays apart](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/)
- Book: [18.9 What a tenant is](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [18.10 Where the tenant comes from](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12 What else carries the company](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [18.14 A company's life](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/)
