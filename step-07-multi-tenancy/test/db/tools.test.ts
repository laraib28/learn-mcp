// The three sales tools through /mcp, against real data, as signed-in users.
import { beforeAll, describe, expect, it, vi } from "vitest";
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

type Page = { orders: { order_no: string; customer: string; lines: number; value: number }[]; nextCursor: string | null };

async function list(token: string, args: Record<string, unknown> = {}): Promise<Page> {
  const reply = await toolAs(token, "list_orders", args);
  expect(reply.isError, reply.text).toBe(false);
  return reply.data as Page;
}

describe("list_orders", () => {
  it("lists newest first with each order's value and number of lines", async () => {
    const page = await list(mine);
    expect(page.orders).toEqual([
      { order_no: "O3", order_date: "2026-02-05", customer: "Alpha", lines: 1, value: 120 },
      { order_no: "O2", order_date: "2026-01-20", customer: "Beta", lines: 1, value: 200 },
      { order_no: "O1", order_date: "2026-01-10", customer: "Alpha", lines: 2, value: 230 },
    ]);
    expect(page.nextCursor).toBeNull();
  });

  it("pages with a cursor, without repeating or skipping an order", async () => {
    const first = await list(mine, { limit: 2 });
    expect(first.orders.map((o) => o.order_no)).toEqual(["O3", "O2"]);
    expect(first.nextCursor).toBeTruthy();
    const second = await list(mine, { limit: 2, cursor: first.nextCursor });
    expect(second.orders.map((o) => o.order_no)).toEqual(["O1"]);
    expect(second.nextCursor).toBeNull();
  });

  it("filters by date range, customer and product", async () => {
    expect((await list(mine, { from: "2026-01-15", to: "2026-01-31" })).orders.map((o) => o.order_no)).toEqual(["O2"]);
    expect((await list(mine, { customer: "alp" })).orders.map((o) => o.order_no)).toEqual(["O3", "O1"]);
    expect((await list(mine, { product: "SOAP" })).orders.map((o) => o.order_no)).toEqual(["O1"]);
    expect((await list(mine, { customer: "%" })).orders).toEqual([]); // % is plain text, not a wildcard
  });

  it("refuses a cursor that is not one of ours, and reversed dates", async () => {
    const bad = await toolAs(mine, "list_orders", { cursor: "not-a-cursor" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("without cursor");
    expect((await toolAs(mine, "list_orders", { from: "2026-03-01", to: "2026-01-01" })).isError).toBe(true);
  });

  it("shows each company only its own orders, even with the other company's cursor", async () => {
    const theirPage = await list(theirs, { limit: 5 });
    expect(theirPage.orders).toHaveLength(5);
    expect(theirPage.orders.map((o) => o.customer)).not.toContain("Alpha");
    const mineWithTheirCursor = await list(mine, { cursor: theirPage.nextCursor });
    expect(mineWithTheirCursor.orders.every((o) => ["O1", "O2", "O3"].includes(o.order_no))).toBe(true);
  });
});

type Summary = { totalRevenue: number; totalOrders: number; rows: Record<string, unknown>[]; truncated: boolean };

async function summary(token: string, args: Record<string, unknown>): Promise<Summary> {
  const reply = await toolAs(token, "get_sales_summary", args);
  expect(reply.isError, reply.text).toBe(false);
  return reply.data as Summary;
}

describe("get_sales_summary", () => {
  it("totals by month, product and customer with the hand-worked figures", async () => {
    const byMonth = await summary(mine, { groupBy: "month" });
    expect(byMonth).toMatchObject({ totalRevenue: 550, totalOrders: 3, rows: expected.monthly_revenue, truncated: false });
    expect((await summary(mine, { groupBy: "product" })).rows).toEqual(expected.top_products);
    expect((await summary(mine, { groupBy: "customer" })).rows).toEqual(expected.best_customers);
  });

  it("keeps the overall totals when the groups are cut off or the dates narrow", async () => {
    const cut = await summary(mine, { groupBy: "product", limit: 1 });
    expect(cut).toMatchObject({ totalRevenue: 550, totalOrders: 3, truncated: true });
    expect(cut.rows).toHaveLength(1);
    expect(await summary(mine, { groupBy: "month", from: "2026-02-01" })).toMatchObject({ totalRevenue: 120, totalOrders: 1 });
  });

  it("says so when nothing matches, and shows another company only its own totals", async () => {
    expect(await summary(mine, { groupBy: "month", from: "2030-01-01" })).toMatchObject({ totalRevenue: 0, totalOrders: 0, rows: [] });
    expect((await summary(theirs, { groupBy: "month", limit: 50 })).totalRevenue).toBe(2846550);
  });
});

describe("create_order", () => {
  // A company of its own with the demo data, so these writes never change the figures above.
  let writer = "";
  let writerOrg = "";
  const orderCount = (org: string) =>
    asOwner(async (db) => Number((await db.query("select count(*)::int as n from public.orders where org_id = $1", [org])).rows[0].n));

  beforeAll(async () => {
    const user = await createUser();
    writer = await tokenFor(user);
    writerOrg = user.orgId;
    await asOwner((db) => seedCompany(db, writerOrg));
  });

  it("saves the order and its lines together, copying today's price into unit_price", async () => {
    const before = await orderCount(writerOrg);
    const reply = await toolAs(writer, "create_order", {
      customer: "bilal general store", // name, any case
      items: [{ product: "Sugar 5kg", quantity: 2 }, { product: "Floor Cleaner 1L", quantity: 1 }],
      orderDate: "2026-11-01",
    });
    expect(reply.isError, reply.text).toBe(false);
    const order = reply.data as { orderNo: string; customer: string; total: number; lines: { product: string; unit_price: number }[] };
    expect(order.customer).toBe("Bilal General Store");
    expect(order.total).toBe(2 * 800 + 450);
    expect(order.lines).toMatchObject([{ product: "Floor Cleaner 1L", unit_price: 450 }, { product: "Sugar 5kg", unit_price: 800 }]);
    expect(await orderCount(writerOrg)).toBe(before + 1);

    // The price on the saved line stays when the product's price changes later.
    await asOwner((db) => db.query("update public.products set list_price = 900 where org_id = $1 and name = 'Sugar 5kg'", [writerOrg]));
    const stored = await asOwner((db) =>
      db.query("select i.unit_price::float8 as p from public.order_items i join public.orders o using (org_id, order_id) where o.org_id = $1 and o.order_no = $2 and i.quantity = 2", [writerOrg, order.orderNo]),
    );
    expect(stored.rows[0].p).toBe(800);

    const listed = await list(writer, { from: "2026-11-01", to: "2026-11-01" });
    expect(listed.orders.map((o) => o.order_no)).toContain(order.orderNo);
  });

  it("refuses bad input with a message the model can act on, and saves nothing", async () => {
    const before = await orderCount(writerOrg);
    const cases: [Record<string, unknown>, string][] = [
      [{ customer: "Nobody Ltd", items: [{ product: "Sugar 5kg", quantity: 1 }] }, "No customer matches"],
      [{ customer: "Bilal General Store", items: [{ product: "Gold Bars", quantity: 1 }] }, "No product matches \"Gold Bars\""],
      [{ customer: "Bilal General Store", items: [{ product: "Sugar 5kg", quantity: 1 }, { product: "sugar 5KG", quantity: 2 }] }, "appears twice"],
      [{ customer: "Bilal General Store", items: [{ product: "Sugar 5kg", quantity: 0 }] }, "whole number from 1 to 1000"],
      [{ customer: "Bilal General Store", items: [] }, "at least one item"],
      [{ customer: "Bilal General Store", items: [{ product: "Sugar 5kg", quantity: 1 }], orderDate: "2999-01-01" }, "in the future"],
    ];
    for (const [args, message] of cases) {
      const reply = await toolAs(writer, "create_order", args);
      expect(reply.isError, JSON.stringify(args)).toBe(true);
      expect(reply.text, JSON.stringify(args)).toContain(message);
    }
    expect(await orderCount(writerOrg)).toBe(before);
  });

  it("cannot use another company's customers or products", async () => {
    // "mine" has Alpha, Rice and Tea. "theirs" (the demo data) has neither.
    const reply = await toolAs(theirs, "create_order", { customer: "Alpha", items: [{ product: "Rice", quantity: 1 }] });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("No customer matches");
  });

  it("rolls the whole order back if saving a line fails", async () => {
    const before = await orderCount(writerOrg);
    await asOwner((db) => db.query("revoke insert on public.order_items from stockroom_app"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const reply = await toolAs(writer, "create_order", { customer: "Bilal General Store", items: [{ product: "Sugar 5kg", quantity: 1 }] });
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain("may not have been saved");
      // The log says what failed, never the rows, names or company involved.
      const log = JSON.stringify(logged.mock.calls);
      expect(log).toContain("create_order failed");
      for (const secret of ["Bilal", "Sugar", writerOrg]) expect(log).not.toContain(secret);
    } finally {
      logged.mockRestore();
      await asOwner((db) => db.query("grant insert on public.order_items to stockroom_app"));
    }
    expect(await orderCount(writerOrg)).toBe(before); // no order without its lines
  });
});
