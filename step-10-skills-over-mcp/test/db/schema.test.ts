// The migration runner, the constraints, the read-only role and the seed, on real Postgres.
import { describe, expect, it } from "vitest";
import m1 from "../../db/migrations/001_create_flat_sales.sql?raw";
import m2 from "../../db/migrations/002_first_normal_form.sql?raw";
import m3 from "../../db/migrations/003_second_normal_form.sql?raw";
import m4 from "../../db/migrations/004_third_normal_form.sql?raw";
import m5 from "../../db/migrations/005_read_only_role.sql?raw";
import m6 from "../../db/migrations/006_connector_role.sql?raw";
import m7 from "../../db/migrations/007_row_level_security.sql?raw";
import m8 from "../../db/migrations/008_tenants.sql?raw";
import m9 from "../../db/migrations/009_company_settings.sql?raw";
import m10 from "../../db/migrations/010_pgvector_policies.sql?raw";
import m11 from "../../db/migrations/011_policy_vector_index.sql?raw";
import m12 from "../../db/migrations/012_company_playbook.sql?raw";
import { migrate, type Migration } from "../../scripts/migrations";
import { seedCompany } from "../../scripts/seed";
import { forTenant, withDatabase } from "../../src/db";
import { asOwner } from "./owner";

const files: Migration[] = [
  { name: "001_create_flat_sales.sql", sql: m1 },
  { name: "002_first_normal_form.sql", sql: m2 },
  { name: "003_second_normal_form.sql", sql: m3 },
  { name: "004_third_normal_form.sql", sql: m4 },
  { name: "005_read_only_role.sql", sql: m5 },
  { name: "006_connector_role.sql", sql: m6 },
  { name: "007_row_level_security.sql", sql: m7 },
  { name: "008_tenants.sql", sql: m8 },
  { name: "009_company_settings.sql", sql: m9 },
  { name: "010_pgvector_policies.sql", sql: m10 },
  { name: "011_policy_vector_index.sql", sql: m11 },
  { name: "012_company_playbook.sql", sql: m12 },
];

// The error code Postgres gives, so a test fails if a statement is refused for the wrong reason.
const code = (work: Promise<unknown>) =>
  work.then(
    () => "no error",
    (error: { code?: string }) => error.code,
  );

describe("the migration runner", () => {
  it("does nothing on a second run, and ignores Windows line endings", async () => {
    const windows = files.map((f) => ({ ...f, sql: f.sql.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n") }));
    expect(await asOwner((db) => migrate(db, files))).toEqual([]);
    expect(await asOwner((db) => migrate(db, windows))).toEqual([]);
  });

  it("refuses a file edited after it ran", async () => {
    const edited = files.map((f, i) => (i === 0 ? { ...f, sql: `${f.sql}\n-- changed` } : f));
    await expect(asOwner((db) => migrate(db, edited))).rejects.toThrow("was edited after it ran");
  });

  it("refuses two files with one number", async () => {
    const twice = [...files, { name: "007_again.sql", sql: "select 1" }];
    await expect(asOwner((db) => migrate(db, twice))).rejects.toThrow("Two migrations are numbered 7");
  });

  it("rolls back a failing file completely and does not record it", async () => {
    const bad = { name: "012_bad.sql", sql: "create table public.half_done (id int); select * from no_such_table;" };
    await expect(asOwner((db) => migrate(db, [...files, bad]))).rejects.toThrow("rolled back");
    const left = await asOwner(async (db) => ({
      table: (await db.query("select to_regclass('public.half_done') as t")).rows[0].t,
      recorded: (await db.query("select count(*)::int as n from public.schema_migrations")).rows[0].n,
    }));
    expect(left).toEqual({ table: null, recorded: 11 });
  });
});

describe("the migrated data", () => {
  it("has the expected rows and loses no money on the way to 3NF", async () => {
    const found = await asOwner(async (db) => {
      const count = async (table: string) =>
        (await db.query(`select count(*)::int as n from ${table} where org_id = 'demo'`)).rows[0].n as number;
      const total = await db.query("select sum(quantity * unit_price)::int as n from public.order_items where org_id = 'demo'");
      return {
        sheet: await count("staging.flat_sales"),
        customers: await count("public.customers"),
        categories: await count("public.categories"),
        products: await count("public.products"),
        orders: await count("public.orders"),
        lines: await count("public.order_items"),
        total: total.rows[0].n as number,
      };
    });
    expect(found).toEqual({ sheet: 290, customers: 12, categories: 4, products: 14, orders: 123, lines: 295, total: 2846550 });
  });
});

describe("constraints", () => {
  it("refuses a row that points at another company's row", async () => {
    // Customer 1 exists for 'demo', not for 'other'.
    const insert = asOwner((db) =>
      db.query(
        `insert into public.orders (org_id, order_no, customer_id, order_date)
         select 'other', 'X-1', min(customer_id), date '2026-01-01' from public.customers where org_id = 'demo'`,
      ),
    );
    expect(await code(insert)).toBe("23503"); // foreign key violation
  });

  it("refuses bad values", async () => {
    const cases: [string, string][] = [
      ["update public.order_items set quantity = 0 where org_id = 'demo'", "23514"], // check
      ["update public.customers set email = 'nobody' where org_id = 'demo'", "23514"],
      ["update public.customers set city = null where org_id = 'demo'", "23502"], // not null
      ["update public.products set name = 'Same' where org_id = 'demo'", "23505"], // unique
    ];
    for (const [sql, expected] of cases) {
      expect(await code(asOwner((db) => db.query(sql))), sql).toBe(expected);
    }
  });
});

describe("the Worker's database role", () => {
  it("is a plain role: it does not bypass row-level security and is not a superuser", async () => {
    const { rows } = await asOwner((db) =>
      db.query<{ rolbypassrls: boolean; rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean }>(
        "select rolbypassrls, rolsuper, rolcreaterole, rolcreatedb from pg_roles where rolname = 'stockroom_app'",
      ),
    );
    // A role made in the Neon console joins neon_superuser and gets BYPASSRLS, which skips every policy.
    expect(rows[0]).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });

  it("is not a member of neon_superuser or any other role", async () => {
    const { rows } = await asOwner((db) =>
      db.query<{ n: number }>(
        "select count(*)::int as n from pg_auth_members where member = (select oid from pg_roles where rolname = 'stockroom_app')",
      ),
    );
    expect(rows[0].n).toBe(0);
  });

  it("can add an order and its lines, but nothing is kept (rolled back here)", async () => {
    const added = await withDatabase(async (db) => {
      await db.query("begin");
      try {
        await db.query("select set_config('app.tenant_id', 'demo', true)");
        await db.query("insert into public.orders (org_id, order_no, customer_id, order_date) select org_id, 'ROLE-TEST', min(customer_id), date '2026-01-01' from public.customers where org_id = 'demo' group by org_id");
        const line = await db.query("insert into public.order_items (org_id, order_id, product_id, quantity, unit_price) select 'demo', o.order_id, min(p.product_id), 1, 1 from public.orders o, public.products p where o.org_id = 'demo' and o.order_no = 'ROLE-TEST' and p.org_id = 'demo' group by o.order_id");
        return line.rowCount;
      } finally {
        await db.query("rollback");
      }
    });
    expect(added).toBe(1);
  });

  it("signs in as stockroom_app and can read", async () => {
    const { rows } = await forTenant({ orgId: "demo" }, (db) => db.query("select current_user as who, count(*)::int as n from public.orders where org_id = 'demo'"), { readOnly: true });
    expect(rows[0]).toEqual({ who: "stockroom_app", n: 123 });
  });

  it("cannot write, delete, create or read the other staging tables", async () => {
    const refused = [
      "update public.customers set city = 'x'",
      "delete from public.order_items",
      "insert into public.categories (org_id, name) values ('x', 'y')",
      "truncate staging.flat_sales",
      "create table public.mine (id int)",
      "select * from staging.sales_1nf",
      "select * from public.schema_migrations",
    ];
    for (const sql of refused) {
      expect(await code(withDatabase((db) => db.query(sql))), sql).toBe("42501"); // insufficient privilege
    }
  });
});

describe("seeding a company", () => {
  it("copies the demo data once, and refuses a second copy", async () => {
    const orgId = `seed-${crypto.randomUUID().slice(0, 8)}`;
    const copied = await asOwner((db) => seedCompany(db, orgId));
    expect(copied["public.order_items"]).toBe(295);
    expect(copied["staging.flat_sales"]).toBe(290);
    await expect(asOwner((db) => seedCompany(db, orgId))).rejects.toThrow("already has rows");
  });

  it("refuses the demo company and odd IDs", async () => {
    for (const orgId of ["demo", "a b", "x'; drop table public.orders; --"]) {
      await expect(asOwner((db) => seedCompany(db, orgId)), orgId).rejects.toThrow("your own company ID");
    }
  });
});
