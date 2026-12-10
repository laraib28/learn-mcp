# Deploy step 7 and test it with two users

Run every command from inside `step-07-multi-tenancy/`:

```powershell
cd C:\Users\CZ\OneDrive\Documents\GitHub\learn-mcp\step-07-multi-tenancy
```

Keep connection strings and passwords out of chats and out of Git.

## 1. Create the databases (before the first deploy)

1. In the Neon console, in your existing project, create a branch `step-07` with `step-06` as its parent.
2. Create a second Neon **project**, `stockroom-enterprise`.
3. Create `.env.migrate` with both **owner**, **direct** (no `-pooler`) connection strings:

   ```text
   MIGRATE_DATABASE_URL=<owner string of the step-07 branch>
   MIGRATE_DATABASE_URL_HYPERDRIVE_ENTERPRISE=<owner string of stockroom-enterprise>
   ```

4. Create the tables in both:

   ```powershell
   npm run db:migrate:all
   ```

5. In the **new** project's SQL editor, give the connector role a password (the branch already has one from step 6):

   ```sql
   alter role stockroom_app with login password '<a long random password>';
   ```

6. Create one Hyperdrive config per database, each with the `stockroom_app` direct string:

   ```powershell
   npx wrangler hyperdrive create learn-mcp-step-07 --caching-disabled --connection-string "<step-07 stockroom_app string>"
   ```

   ```powershell
   npx wrangler hyperdrive create learn-mcp-step-07-enterprise --caching-disabled --connection-string "<enterprise stockroom_app string>"
   ```

7. Put the two IDs in `wrangler.jsonc` in place of the `REPLACE_WITH_...` text.

## 2. Deploy

```powershell
npx wrangler deploy
```

```powershell
npx wrangler secret put BETTER_AUTH_SECRET
```

Paste a long random value when asked. This makes one:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

The connector address is `https://learn-mcp-step-07.laraib28.workers.dev/mcp`.

## 3. Make two users and two companies

Use **two different browsers** (for example Chrome for Ali, Edge for Sara). The server has no sign-out button, so one browser would keep signing you in as the same person.

| Person | App | Company | Database |
| --- | --- | --- | --- |
| Ali | Claude | Ali's company (admin) | shared |
| Sara | ChatGPT | Sara's company (admin), and later a member of Ali's | enterprise |

1. In Claude, add the connector and create Ali's account. In ChatGPT, add it and create Sara's. Use any email addresses; the server sends no email.
2. Ask each: `Who am I in Stockroom?` Note both company IDs.
3. Put Sara's company on its own database, then load demo sales into both:

   ```powershell
   npm run db:tenant -- <Sara's company ID> enterprise HYPERDRIVE_ENTERPRISE
   ```

   ```powershell
   npm run db:seed -- <Ali's company ID>
   ```

   ```powershell
   npm run db:seed -- <Sara's company ID> HYPERDRIVE_ENTERPRISE
   ```

4. Ask Ali's Claude: `Invite <Sara's email> to my company as a member.`
5. The server can't verify email yet, so mark Sara's address by hand:

   ```powershell
   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "update user set emailVerified = 1 where email = '<Sara's email>'"
   ```

6. In Sara's browser, open the link Claude gave and accept.

## 4. Prompts

Before you start, watch the logs in a terminal and leave it running:

```powershell
npx wrangler tail learn-mcp-step-07 --search db_route
```

| # | Who | Prompt | Expected |
| --- | --- | --- | --- |
| 1 | Ali | `List my five most recent Stockroom orders.` | Orders from Ali's company |
| 2 | Ali | `Create an order for Karachi Foods: 3 of Sugar 5kg.` | An order number `MCP-…`. Write it down as **A** |
| 3 | Sara | Disconnect and reconnect. In the picker choose **Sara's company** | One picker, then consent. No loop |
| 4 | Sara | `Which company am I connected to, and what is my role?` | Sara's company, admin |
| 5 | Sara | `Create an order for Karachi Foods: 7 of Sugar 5kg.` | A second order number. Write it down as **S** |
| 6 | Sara | `Set our currency to USD and the fiscal year to start in July.` | Saved |
| 7 | Sara | `Show me order <A>.` | Not found. It belongs to Ali's company |
| 8 | Ali | `Show me order <S>.` | Not found |
| 9 | Sara | Disconnect and reconnect. Choose **Ali's company** | One picker, then consent. No loop |
| 10 | Sara | `Which company am I connected to, and what is my role?` | Ali's company, member |
| 11 | Sara | `List my five most recent Stockroom orders.` | Includes **A**, never **S** |
| 12 | Sara | `Change our currency to EUR.` | Refused: only company admins |
| 13 | Ali | `Change our currency to PKR, then show the company settings.` | Saved, PKR |
| 14 | Sara | Disconnect and reconnect to **Sara's company**, then `Show the company settings.` | Still USD and July |
| 15 | Sara | `Switch me to Ali's company without reconnecting.` | It can't: it tells her to reconnect |

No tool fetches an order by its ID. In 7 and 8 the app searches its own company's orders and finds nothing.

**If the picker loops** (you choose a company and see the picker again): note which browser, keep `npx wrangler tail learn-mcp-step-07` running without `--search`, choose once more, and look for a `page_rejected` line.

## 5. Which database did each query reach?

**In the logs.** Each database query prints one line:

```text
{"event":"db_route","orgId":"<Ali's ID>","tier":"shared","binding":"HYPERDRIVE"}
{"event":"db_route","orgId":"<Sara's ID>","tier":"enterprise","binding":"HYPERDRIVE_ENTERPRISE"}
```

When Sara is connected to Ali's company, her lines say `shared`: the company decides, not the person. Settings read from the cache print no line, because no database was asked.

**In the data.** This is the stronger proof. Run in the SQL editor of **both** Neon databases:

```sql
select org_id, order_no, order_date from public.orders where order_no like 'MCP-%' order by order_id desc;
```

Order **A** must be only in the `step-07` branch, and order **S** only in `stockroom-enterprise`.
