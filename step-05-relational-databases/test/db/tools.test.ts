// The three sales tools through /mcp, against real data, as signed-in users.
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../../scripts/seed";
import { createUser, setupDatabase, toolAs, tokenFor } from "../helpers";
import { asOwner } from "./owner";

// "mine" has a tiny set of sales whose totals are worked out by hand below. "theirs" has the demo
// data. Both have data at once, so any leak between them would change these exact figures.
let mine = "";
let theirs = "";

beforeAll(async () => {
  await setupDatabase();
  const me = await createUser();
  const them = await createUser();
  mine = await tokenFor(me);
  theirs = await tokenFor(them);

  await asOwner(async (db) => {
    await seedCompany(db, them.orgId);
    const add = (sql: string) => db.query(sql, [me.orgId]);
    await add("insert into public.customers (org_id, customer_id, name, email, city) values ($1, 1, 'Alpha', 'a@x.example', 'Karachi'), ($1, 2, 'Beta', 'b@x.example', 'Lahore')");
    await add("insert into public.categories (org_id, category_id, name) values ($1, 1, 'Food'), ($1, 2, 'Home')");
    await add("insert into public.products (org_id, product_id, category_id, name, list_price) values ($1, 1, 1, 'Rice', 120), ($1, 2, 1, 'Tea', 50), ($1, 3, 2, 'Soap', 30)");
    await add("insert into public.orders (org_id, order_id, order_no, customer_id, order_date) values ($1, 1, 'O1', 1, '2026-01-10'), ($1, 2, 'O2', 2, '2026-01-20'), ($1, 3, 'O3', 1, '2026-02-05')");
    await add("insert into public.order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, 1, 1, 2, 100), ($1, 1, 3, 1, 30), ($1, 2, 2, 4, 50), ($1, 3, 1, 1, 120)");
  });
});

type Answer = { rows: Record<string, unknown>[]; truncated: boolean; salesOnRecord: { first: string; last: string } };

async function ask(token: string, args: Record<string, unknown>): Promise<Answer> {
  const reply = await toolAs(token, "answer_business_question", args);
  expect(reply.isError, reply.text).toBe(false);
  return reply.data as Answer;
}

// Order 1 = 2 x 100 + 1 x 30 = 230. Order 2 = 4 x 50 = 200. Order 3 = 1 x 120 = 120. Total 550.
const expected: Record<string, Record<string, unknown>[]> = {
  monthly_revenue: [{ month: "2026-01", revenue: 430, orders: 2 }, { month: "2026-02", revenue: 120, orders: 1 }],
  top_products: [
    { product: "Rice", category: "Food", revenue: 320, units: 3 },
    { product: "Tea", category: "Food", revenue: 200, units: 4 },
    { product: "Soap", category: "Home", revenue: 30, units: 1 },
  ],
  best_customers: [
    { customer: "Alpha", city: "Karachi", revenue: 350, orders: 2 },
    { customer: "Beta", city: "Lahore", revenue: 200, orders: 1 },
  ],
  revenue_by_category: [{ category: "Food", revenue: 520, units: 7 }, { category: "Home", revenue: 30, units: 1 }],
  revenue_by_city: [{ city: "Karachi", revenue: 350, customers: 1 }, { city: "Lahore", revenue: 200, customers: 1 }],
  average_order_value: [
    { month: "2026-01", average_order_value: 215, orders: 2 },
    { month: "2026-02", average_order_value: 120, orders: 1 },
  ],
  units_sold_by_product: [
    { product: "Tea", units: 4, orders: 1 },
    { product: "Rice", units: 3, orders: 2 },
    { product: "Soap", units: 1, orders: 1 },
  ],
  customer_last_order: [
    { customer: "Beta", city: "Lahore", last_order: "2026-01-20", orders: 1 },
    { customer: "Alpha", city: "Karachi", last_order: "2026-02-05", orders: 2 },
  ],
  largest_orders: [
    { order_no: "O1", order_date: "2026-01-10", customer: "Alpha", value: 230 },
    { order_no: "O2", order_date: "2026-01-20", customer: "Beta", value: 200 },
    { order_no: "O3", order_date: "2026-02-05", customer: "Alpha", value: 120 },
  ],
  price_changes: [{ product: "Rice", lowest_charged: 100, highest_charged: 120, list_price_today: 120 }],
};

describe("answer_business_question", () => {
  it.each(Object.keys(expected))("answers %s with the hand-worked figures", async (question) => {
    const answer = await ask(mine, { question });
    expect(answer.rows).toEqual(expected[question]);
    expect(answer.salesOnRecord).toEqual({ first: "2026-01-10", last: "2026-02-05" });
  });

  it("applies the date range and the limit", async () => {
    expect((await ask(mine, { question: "monthly_revenue", from: "2026-02-01" })).rows).toEqual([expected.monthly_revenue![1]]);
    expect((await ask(mine, { question: "monthly_revenue", to: "2026-01-31" })).rows).toEqual([expected.monthly_revenue![0]]);
    const one = await ask(mine, { question: "top_products", limit: 1 });
    expect(one.rows).toHaveLength(1);
    expect(one.truncated).toBe(true);
  });

  it("shows each company only its own sales", async () => {
    const answer = await ask(theirs, { question: "best_customers", limit: 100 });
    const names = answer.rows.map((row) => row.customer);
    expect(names).toHaveLength(12);
    expect(names).not.toContain("Alpha");
    expect(answer.rows.reduce((sum, row) => sum + (row.revenue as number), 0)).toBe(2846550);
  });

  it("says so when a company has no sales", async () => {
    const empty = await tokenFor(await createUser());
    for (const name of ["answer_business_question", "compare_designs"]) {
      const reply = await toolAs(empty, name, name === "compare_designs" ? {} : { question: "top_products" });
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain("no sales data yet");
    }
  });
});

describe("compare_designs", () => {
  it("finds the missing money and the customer with two cities", async () => {
    const reply = await toolAs(theirs, "compare_designs");
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.data).toMatchObject({
      flatTotal: 2778370,
      normalizedTotal: 2846550,
      anomalies: {
        customersWithSeveralCities: [{ customer: "Madina Mart", cities: ["Faisalabad", "Lahore"] }],
        rowsWithSeveralValuesInACell: 4,
      },
    });
  });
});

describe("describe_schema", () => {
  it("shows the five tables with the company in every key", async () => {
    const reply = await toolAs(mine, "describe_schema");
    expect(reply.isError, reply.text).toBe(false);
    const { tables } = reply.data as { tables: { name: string; primaryKey: string; foreignKeys: string[] }[] };
    expect(tables.map((t) => t.name)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    for (const table of tables) {
      expect(table.primaryKey).toContain("(org_id, ");
      for (const key of table.foreignKeys) expect(key).toContain("FOREIGN KEY (org_id, ");
    }
    expect(tables.flatMap((t) => t.foreignKeys)).toHaveLength(4);
  });
});
