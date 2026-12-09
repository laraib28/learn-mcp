# Step 06 notes

**Live MCP server:** https://learn-mcp-step-06.laraib28.workers.dev/mcp

## What Hyperdrive does, and why caching is off

My Worker runs for a moment, answers one request and stops. Opening a new database connection every time is slow, and many requests at once could use up all the connections Neon allows.

Hyperdrive sits between the Worker and Neon. It keeps a few real connections open and lends one to each request. The Worker never holds the Neon address or password: it only knows the `HYPERDRIVE` binding.

Hyperdrive can also cache query results. I turned that off. A cache recognises a query by its text and values, and it cannot see which company the transaction is acting for. With row-level security, two companies can send exactly the same query and should get different rows. A cache could hand the first company's rows to the second.

## The two database roles

| Role | Who uses it | What it can do |
| --- | --- | --- |
| `neondb_owner` (owner) | Me, for migrations and seeding, from a git-ignored file | Creates and changes tables |
| `stockroom_app` (connector) | The Worker, through Hyperdrive | Reads the business tables and adds orders. It cannot update, delete, truncate or change the schema |

`stockroom_app` has no `BYPASSRLS`. That attribute lets a role skip every row-level security policy, so one company could see all the others. A role created in the Neon console gets it automatically (through `neon_superuser`), so this role is created in SQL instead. Migration 006 stops if the role has it, and a test checks it too.

Neon's owner role does bypass row-level security. That is one more reason the Worker never connects as the owner.

## How row-level security and `forTenant` work

Row-level security (RLS) means Postgres itself decides which rows a query may touch. If a tool forgets to filter by company, the database still does.

1. **The company comes from the sign-in.** No tool accepts a company ID as input.
2. **`forTenant` sets it for one transaction.** It starts a transaction, runs `set_config('app.tenant_id', $1, true)`, runs the tool's queries and commits. The `true` means the setting disappears when the transaction ends. This matters because Hyperdrive gives the same connection to another request next, possibly from another company.
3. **`USING` controls what a query can see:** only rows whose `org_id` matches the setting.
4. **`WITH CHECK` controls what a query can write:** it refuses a row for any other company.
5. **`FORCE ROW LEVEL SECURITY`** applies the policy to the table's owner too, which Postgres normally skips. (A role with `BYPASSRLS` still gets through.)
6. **It fails closed.** If no company is set, nothing matches, so a query sees no rows and can write none.

RLS does not cover everything, so I also removed the `TRUNCATE` right (RLS does not apply to it), check that there are no functions or views that run with someone else's rights, give the same "not found" message whether a row is missing or belongs to another company, and keep rows out of the logs.

## The tools

- **`list_orders`** shows orders newest first, a page at a time (10 by default, at most 25). It can filter by date range, customer or product. When there are more, it returns a `nextCursor` that fetches the next page without repeating or skipping an order.
- **`get_sales_summary`** gives total revenue and order count, grouped by month, product or customer. It reuses the queries behind `answer_business_question`, so the figures agree.
- **`create_order`** records an order from a customer name or email and a list of products and quantities. It copies each product's current price onto the order line, so later price changes don't rewrite old sales. The order and its lines are saved in one transaction: all or nothing. If something is wrong, such as an unknown customer or product, it says how to fix it and saves nothing.

**Order dates use UTC.** "Today" is the date in UTC, so shortly after midnight in Pakistan a new order still gets the previous day's date.

## How the tests prove it

All 54 database tests passed on a separate Neon test branch (`npm run test:db`). They cover the migrations, the role's limits, the tools and the company separation.

The main one is a **data matrix** (`test/db/matrix.test.ts`): it acts as company A against every table and tool, and must find nothing belonging to company B.

A test that always passes proves nothing, so I planted three bugs on purpose:

| Planted bug | Caught by | How |
| --- | --- | --- |
| 1. A policy with `WITH CHECK (true)` | The data matrix | Acting as A, it manages to add an order for B, which should be refused |
| 2. A query that skips `forTenant` | The data matrix | No company is set, so A sees 0 of its own 3 orders |
| 3. A query with no `org_id` in its `WHERE` | Only the query check | The matrix passes, because RLS still hides B's rows |

For bug 3, the query check runs each tool's queries twice for company A: once as the owner, which skips RLS, and once through `forTenant`. The two answers must be the same. A query with no `org_id` filter returns other companies' rows in the first run, so the check fails. This matters because such a query would leak as soon as RLS was missing or misconfigured.

## Practice

Practice (first attempt, without AI): 1 B, 2 B, 3 D, 4 B, 5 B, 6 A, 7 B, 8 A, 9 A, 10 A, 11 A, 12 C, 13 A, 14 C, 15 skipped (4/14). Weak area: row-level security (lessons 19.8, 19.9, 19.10).

## Reflection

1. I learned how row-level security lets the database itself keep each company's rows apart, and how Hyperdrive pools connections so the Worker never holds the Neon password.
2. The hardest part was understanding the row-level security concepts: I got several practice questions about them wrong, so I know I need to study them more.
3. Next I will re-read book lessons 19.8, 19.9 and 19.10 on row-level security on my own.