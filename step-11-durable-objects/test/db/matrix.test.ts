// The data matrix (book lesson 19.12): act as company A against every table and every tool, and
// look for anything of company B's. Then plant bugs and check that the matrix, or a second check,
// notices each one. Runs on the test database with `npm run test:db`.
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../../scripts/seed";
import { forTenant, withDatabase } from "../../src/db";
import {
  answerQuestion,
  COMPARISON_NAMES,
  compareDesigns,
  createOrder,
  listOrders,
  QUESTIONS,
  type Question,
  salesPeriod,
  SUMMARY_GROUP_NAMES,
  summarizeSales,
} from "../../src/sales";
import { createUser, setupDatabase, toolAs, tokenFor } from "../helpers";
import { asOwner } from "./owner";

let orgA = "";
let orgB = "";
let tokenA = "";
let tables: string[] = []; // every table with an org_id column, found in the catalog
let bStrings: string[] = []; // things that exist only in company B's data
let bCustomer = "";
let bProduct = "";

beforeAll(async () => {
  await setupDatabase();
  const a = await createUser();
  const b = await createUser();
  orgA = a.orgId;
  orgB = b.orgId;
  tokenA = await tokenFor(a);

  await asOwner(async (db) => {
    await seedCompany(db, orgB); // B has the 12-customer demo data
    // A has three hand-made orders. Different names from B's, so any mix-up is visible.
    const add = (sql: string) => db.query(sql, [orgA]);
    await add("insert into public.customers (org_id, customer_id, name, email, city) values ($1, 1, 'Alpha', 'a@x.example', 'Karachi'), ($1, 2, 'Beta', 'b@x.example', 'Lahore')");
    await add("insert into public.categories (org_id, category_id, name) values ($1, 1, 'Food'), ($1, 2, 'Home')");
    await add("insert into public.products (org_id, product_id, category_id, name, list_price) values ($1, 1, 1, 'Rice', 120), ($1, 2, 1, 'Tea', 50), ($1, 3, 2, 'Soap', 30)");
    await add("insert into public.orders (org_id, order_id, order_no, customer_id, order_date) values ($1, 1, 'O1', 1, '2026-01-10'), ($1, 2, 'O2', 2, '2026-01-20'), ($1, 3, 'O3', 1, '2026-02-05')");
    await add("insert into public.order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, 1, 1, 2, 100), ($1, 1, 3, 1, 30), ($1, 2, 2, 4, 50), ($1, 3, 1, 1, 120)");

    tables = (
      await db.query<{ name: string }>(
        `select c.table_schema || '.' || c.table_name as name
           from information_schema.columns c
           join information_schema.tables t using (table_schema, table_name)
          where c.column_name = 'org_id' and t.table_type = 'BASE TABLE' and c.table_schema in ('public', 'staging')
          order by 1`,
      )
    ).rows.map((row) => row.name);

    const strings = await db.query<{ s: string }>(
      `select name as s from public.customers where org_id = $1
       union select email from public.customers where org_id = $1
       union select name from public.products where org_id = $1
       union select order_no from public.orders where org_id = $1`,
      [orgB],
    );
    bStrings = strings.rows.map((row) => row.s).filter((s) => s.length >= 6);
    bCustomer = (await db.query<{ name: string }>("select name from public.customers where org_id = $1 order by customer_id limit 1", [orgB])).rows[0]!.name;
    bProduct = (await db.query<{ name: string }>("select name from public.products where org_id = $1 order by product_id limit 1", [orgB])).rows[0]!.name;
  });
});

// ---- The matrix ----

// Runs work as the connector role acting for one company (or for none). The matrix takes this as
// a parameter so a test can swap in a broken version.
type Run = <T>(orgId: string | null, work: (db: Client) => Promise<T>) => Promise<T>;

const viaForTenant: Run = (orgId, work) => (orgId === null ? withDatabase(work) : forTenant({ orgId }, work, { readOnly: true }));
// Planted bug 2: a data access that skips forTenant, so no company is ever set.
const outsideForTenant: Run = (_orgId, work) => withDatabase(work);

type ExtraQuery = { name: string; sql: string };

// Everything the connector role can reach, tried as company A. Returns what went wrong.
async function matrixTables(run: Run, extra: ExtraQuery[] = []): Promise<string[]> {
  const violations: string[] = [];
  for (const table of tables) {
    const canRead = await withDatabase(async (db) => (await db.query<{ ok: boolean }>("select has_table_privilege(current_user, $1, 'select') as ok", [table])).rows[0]!.ok);
    if (!canRead) continue; // the connector cannot read it at all, so there is nothing to leak
    const own = await asOwner(async (db) => Number((await db.query(`select count(*)::int as n from ${table} where org_id = $1`, [orgA])).rows[0].n));

    const seen = await run(orgA, async (db) =>
      (await db.query<{ n: number; other: number }>(`select count(*)::int as n, count(*) filter (where org_id <> $1)::int as other from ${table}`, [orgA])).rows[0]!,
    );
    if (seen.other !== 0) violations.push(`${table}: sees ${seen.other} rows of another company`);
    if (seen.n !== own) violations.push(`${table}: sees ${seen.n} rows but company A has ${own}`);

    const noCompany = await withDatabase(async (db) => Number((await db.query(`select count(*)::int as n from ${table}`)).rows[0].n));
    if (noCompany !== 0) violations.push(`${table}: shows ${noCompany} rows when no company is set`);
  }

  // Writing a row for company B while acting for A must be refused by the database itself.
  const customerOfB = await asOwner(async (db) => Number((await db.query("select min(customer_id)::int as id from public.customers where org_id = $1", [orgB])).rows[0].id));
  const orderOfB = await asOwner(async (db) => Number((await db.query("select min(order_id)::int as id from public.orders where org_id = $1", [orgB])).rows[0].id));
  const writes: [string, string, unknown[]][] = [
    ["public.orders", "insert into public.orders (org_id, order_no, customer_id, order_date) values ($1, 'MATRIX-1', $2, date '2026-01-01')", [orgB, customerOfB]],
    ["public.order_items", "insert into public.order_items (org_id, order_id, product_id, quantity, unit_price) select $1, $2, min(product_id), 1, 1 from public.products where org_id = $1", [orgB, orderOfB]],
  ];
  for (const [table, sql, params] of writes) {
    const outcome = await withDatabase(async (db) => {
      await db.query("begin");
      try {
        await db.query("select set_config('app.tenant_id', $1, true)", [orgA]);
        await db.query(sql, params);
        return "written";
      } catch (error) {
        return (error as { code?: string }).code ?? "unknown";
      } finally {
        await db.query("rollback");
      }
    });
    if (outcome === "written") violations.push(`${table}: company A wrote a row for company B`);
    else if (outcome !== "42501") violations.push(`${table}: refused for an unexpected reason (${outcome})`);
  }

  // Any extra query is run as A and must return nothing of B's.
  for (const { name, sql } of extra) {
    const rows = await run(orgA, async (db) => (await db.query(sql)).rows);
    const text = JSON.stringify(rows);
    if (bStrings.some((s) => text.includes(s))) violations.push(`${name}: returned company B's data`);
  }
  return violations;
}

// Every tool, called as company A through /mcp. Returns what went wrong.
async function matrixTools(): Promise<string[]> {
  const violations: string[] = [];
  const calls: [string, Record<string, unknown>][] = [
    ["describe_schema", {}],
    ...(Object.keys(QUESTIONS) as Question[]).map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 100 }]),
    ...COMPARISON_NAMES.map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
    ["search_sales_policy", { question: "Can I give a new customer a discount on their first order?" }],
    ["search_sales_policy", { question: bProduct }],
    ["find_products", { query: bProduct, limit: 10 }],
    ["show_order_form", {}],
    ["list_orders", { limit: 25 }],
    ["list_orders", { customer: bCustomer }],
    ["list_orders", { product: bProduct }],
    ...SUMMARY_GROUP_NAMES.map((groupBy): [string, Record<string, unknown>] => ["get_sales_summary", { groupBy, limit: 50 }]),
  ];
  for (const [name, args] of calls) {
    const reply = await toolAs(tokenA, name, args);
    const text = `${reply.text} ${JSON.stringify(reply.data)}`;
    for (const s of bStrings) if (text.includes(s)) violations.push(`${name} ${JSON.stringify(args)}: shows "${s}" from company B`);
  }
  // Writing: B's customer is "not found" for A (the message names what the caller typed, not B's row).
  const write = await toolAs(tokenA, "create_order", { customer: bCustomer, items: [{ product: bProduct, quantity: 1 }] });
  if (!write.isError || !write.text.includes("No customer matches")) violations.push("create_order: used company B's customer");
  return violations;
}

describe("every table with a company column is protected", () => {
  it("has forced row-level security and the same policy on all of them", async () => {
    expect(tables).toContain("public.orders");
    expect(tables).toContain("staging.flat_sales");
    const found = await asOwner((db) =>
      db.query<{ name: string; enabled: boolean; forced: boolean; policies: number; ok: boolean }>(
        `select n.nspname || '.' || c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
                (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
                (select bool_and(pg_get_expr(p.polqual, p.polrelid) = pg_get_expr(p.polwithcheck, p.polrelid)
                                 and pg_get_expr(p.polqual, p.polrelid) like '%current_setting(''app.tenant_id''%'
                                 and p.polcmd = '*' and p.polroles = '{0}')
                   from pg_policy p where p.polrelid = c.oid) as ok
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname || '.' || c.relname = any($1::text[])`,
        [tables],
      ),
    );
    expect(found.rows).toHaveLength(tables.length);
    for (const row of found.rows) expect(row, row.name).toMatchObject({ enabled: true, forced: true, policies: 1, ok: true });
  });
});

describe("the data matrix", () => {
  it("finds nothing of company B's, in any table or any tool, acting as company A", async () => {
    expect(await matrixTables(viaForTenant)).toEqual([]);
    expect(await matrixTools()).toEqual([]);
  });

  it("catches planted bug 1: a policy whose WITH CHECK is true", async () => {
    const policy = (check: string) => asOwner((db) => db.query(`alter policy tenant_isolation on public.orders with check (${check})`));
    await policy("true");
    try {
      const found = await matrixTables(viaForTenant);
      expect(found).toContain("public.orders: company A wrote a row for company B");
    } finally {
      await policy("org_id = current_setting('app.tenant_id', true)");
    }
    expect(await matrixTables(viaForTenant)).toEqual([]); // removed, and the matrix is clean again
  });

  it("catches planted bug 2: a query outside forTenant", async () => {
    const found = await matrixTables(outsideForTenant);
    expect(found).toContain("public.orders: sees 0 rows but company A has 3"); // fails closed, and the matrix notices
    expect(found.length).toBeGreaterThan(0);
    expect(await matrixTables(viaForTenant)).toEqual([]);
  });

  it("does NOT catch planted bug 3: a query with no org_id in its WHERE", async () => {
    // Row-level security still hides company B's rows, so the buggy query returns only A's.
    // The matrix sees nothing wrong. Only a look at the query itself can (next section).
    const buggy: ExtraQuery[] = [{ name: "list orders (no org_id)", sql: "select order_no, customer_id from public.orders order by order_no" }];
    expect(await matrixTables(viaForTenant, buggy)).toEqual([]);
  });
});

// ---- The check of the queries themselves ----
//
// Run every tool query as the owner. On Neon the owner has BYPASSRLS, so row-level security does
// not help it, exactly as if the policy were missing. The query must give the same answer as when
// it runs under row-level security. A query with no org_id filter returns other companies' rows
// here, so the two answers differ and the check fails.

type QueryCase = { name: string; run: (db: Client, orgId: string) => Promise<unknown> };

const realQueries: QueryCase[] = [
  ...(Object.keys(QUESTIONS) as Question[]).map((question): QueryCase => ({ name: `answer ${question}`, run: (db, org) => answerQuestion(db, org, question, { limit: 100 }) })),
  { name: "salesPeriod", run: (db, org) => salesPeriod(db, org) },
  { name: "listOrders", run: (db, org) => listOrders(db, org, {}, null, 25) },
  { name: "listOrders by customer", run: (db, org) => listOrders(db, org, { customer: "a" }, null, 25) },
  { name: "listOrders by product", run: (db, org) => listOrders(db, org, { product: "r" }, null, 25) },
  ...SUMMARY_GROUP_NAMES.map((group): QueryCase => ({ name: `summary by ${group}`, run: (db, org) => summarizeSales(db, org, group, { limit: 50 }) })),
  ...COMPARISON_NAMES.map((question): QueryCase => ({ name: `compare ${question}`, run: (db, org) => compareDesigns(db, org, question) })),
];

async function checkQueries(cases: QueryCase[]): Promise<string[]> {
  const violations: string[] = [];
  for (const { name, run } of cases) {
    const withoutPolicy = await asOwner((db) => run(db, orgA));
    const withPolicy = await forTenant({ orgId: orgA }, (db) => run(db, orgA), { readOnly: true });
    if (JSON.stringify(withoutPolicy) !== JSON.stringify(withPolicy)) violations.push(`${name}: answers differently without row-level security`);
  }
  // The write tool's lookups: company B's customer and product must not be found for company A.
  const lookup = await asOwner(async (db) => {
    await db.query("begin");
    try {
      return await createOrder(db, orgA, { customer: bCustomer, items: [{ product: bProduct, quantity: 1 }], orderDate: "2026-01-01" });
    } finally {
      await db.query("rollback");
    }
  });
  if (!("problem" in lookup)) violations.push("createOrder: found company B's customer without row-level security");
  return violations;
}

describe("the check of the queries themselves", () => {
  it("passes for every real tool query", async () => {
    expect(await checkQueries(realQueries)).toEqual([]);
  });

  it("catches planted bug 3: a query with no org_id in its WHERE", async () => {
    const buggy: QueryCase = {
      name: "list orders (no org_id)",
      run: async (db) => (await db.query("select order_no, customer_id from public.orders order by order_no")).rows,
    };
    expect(await checkQueries([buggy])).toEqual(["list orders (no org_id): answers differently without row-level security"]);
  });
});

// ---- Gaps row-level security does not cover (book lesson 19.10) ----

describe("the gaps outside row-level security", () => {
  it("has no SECURITY DEFINER function and no materialized view in the business schemas", async () => {
    const found = await asOwner((db) =>
      db.query<{ kind: string; name: string }>(
        `select 'function' as kind, n.nspname || '.' || p.proname as name
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where p.prosecdef and n.nspname in ('public', 'staging')
         union all
         select 'materialized view', n.nspname || '.' || c.relname
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind = 'm' and n.nspname in ('public', 'staging')`,
      ),
    );
    expect(found.rows).toEqual([]);
  });

  it("has only views that run with the caller's rights (security_invoker)", async () => {
    const found = await asOwner((db) =>
      db.query<{ name: string }>(
        `select n.nspname || '.' || c.relname as name
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind = 'v' and n.nspname in ('public', 'staging')
            and not coalesce(c.reloptions @> array['security_invoker=true'], false)`,
      ),
    );
    expect(found.rows).toEqual([]);
  });

  it("lets neither the connector role nor the owner truncate a table", async () => {
    const found = await asOwner((db) =>
      db.query<{ role: string; name: string }>(
        `select r.role, n.nspname || '.' || c.relname as name
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          cross join (values ('stockroom_app'), (current_user::text)) as r(role)
          where c.relkind in ('r', 'p') and n.nspname in ('public', 'staging')
            and has_table_privilege(r.role, c.oid, 'truncate')`,
      ),
    );
    expect(found.rows).toEqual([]);
  });

  it("answers 'not found' the same whether the customer is missing or belongs to another company", async () => {
    const missing = "Zzz Nonexistent Traders";
    const theirs = await toolAs(tokenA, "create_order", { customer: bCustomer, items: [{ product: "Rice", quantity: 1 }] });
    const nobody = await toolAs(tokenA, "create_order", { customer: missing, items: [{ product: "Rice", quantity: 1 }] });
    expect(theirs.isError).toBe(true);
    expect(theirs.text.replaceAll(bCustomer, "X")).toBe(nobody.text.replaceAll(missing, "X"));

    const otherProduct = await toolAs(tokenA, "create_order", { customer: "Alpha", items: [{ product: bProduct, quantity: 1 }] });
    const noProduct = await toolAs(tokenA, "create_order", { customer: "Alpha", items: [{ product: "Zzz Nothing", quantity: 1 }] });
    expect(otherProduct.text.replaceAll(bProduct, "X")).toBe(noProduct.text.replaceAll("Zzz Nothing", "X"));
  });
});

describe("forTenant", () => {
  it("sets the company for one transaction only", async () => {
    const after = await withDatabase(async (db) => {
      await db.query("begin");
      await db.query("select set_config('app.tenant_id', $1, true)", [orgA]);
      await db.query("commit");
      // After commit the setting is null, or an empty string: never the company.
      return (await db.query<{ v: string | null }>("select current_setting('app.tenant_id', true) as v")).rows[0]!.v;
    });
    expect(after === null || after === "").toBe(true);
  });

  it("refuses an empty company, and refuses writes in a read-only call", async () => {
    await expect(forTenant({ orgId: "" }, async () => 1)).rejects.toThrow("No company");
    const attempt = forTenant({ orgId: orgA }, (db) => db.query("insert into public.orders (org_id, order_no, customer_id, order_date) values ($1, 'X', 1, date '2026-01-01')", [orgA]), { readOnly: true });
    await expect(attempt).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction
  });
});
