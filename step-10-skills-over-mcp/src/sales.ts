import type { Client } from "pg";

// Every SQL statement the sales tools can run is written in this file. The model chooses a name
// from a list and supplies dates and a row limit as parameters; it never supplies SQL.
// In every query $1 is the company, taken from the sign-in by the caller of these functions.

export const SALES_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

// ---- The ten business questions ----

// One row per order line with its order, customer, product and category. Every join includes
// org_id, and the only rows read are the caller's company's. $2 and $3 are an optional date range.
const LINES = `
  with lines as (
    select o.order_id, o.order_no, o.order_date, c.customer_id, c.name as customer, c.city,
           p.product_id, p.name as product, p.list_price, cat.name as category,
           i.quantity, i.unit_price, i.quantity * i.unit_price as amount
      from public.order_items i
      join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
      join public.customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
      join public.products p on p.org_id = i.org_id and p.product_id = i.product_id
      join public.categories cat on cat.org_id = p.org_id and cat.category_id = p.category_id
     where i.org_id = $1
       and ($2::date is null or o.order_date >= $2::date)
       and ($3::date is null or o.order_date <= $3::date)
  )`;

// Money is rounded and sent as a number, counts as integers and dates as text.
const money = (expression: string) => `round(${expression}, 2)::float8`;

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month, oldest first",
    sql: `select to_char(order_date, 'YYYY-MM') as month, ${money("sum(amount)")} as revenue,
                 count(distinct order_id)::int as orders
            from lines group by 1 order by 1`,
  },
  top_products: {
    title: "Products by revenue, highest first",
    sql: `select product, category, ${money("sum(amount)")} as revenue, sum(quantity)::int as units
            from lines group by product_id, product, category order by sum(amount) desc, product`,
  },
  best_customers: {
    title: "Customers by amount bought, highest first",
    sql: `select customer, city, ${money("sum(amount)")} as revenue, count(distinct order_id)::int as orders
            from lines group by customer_id, customer, city order by sum(amount) desc, customer`,
  },
  revenue_by_category: {
    title: "Revenue by product category, highest first",
    sql: `select category, ${money("sum(amount)")} as revenue, sum(quantity)::int as units
            from lines group by category order by sum(amount) desc, category`,
  },
  revenue_by_city: {
    title: "Revenue by the customer's city, highest first",
    sql: `select city, ${money("sum(amount)")} as revenue, count(distinct customer_id)::int as customers
            from lines group by city order by sum(amount) desc, city`,
  },
  average_order_value: {
    title: "Average order value by month, oldest first",
    sql: `select to_char(order_date, 'YYYY-MM') as month,
                 ${money("sum(amount) / count(distinct order_id)")} as average_order_value,
                 count(distinct order_id)::int as orders
            from lines group by 1 order by 1`,
  },
  units_sold_by_product: {
    title: "Products by units sold, most first",
    sql: `select product, sum(quantity)::int as units, count(distinct order_id)::int as orders
            from lines group by product_id, product order by sum(quantity) desc, product`,
  },
  customer_last_order: {
    title: "Each customer's latest order, longest ago first",
    sql: `select customer, city, to_char(max(order_date), 'YYYY-MM-DD') as last_order,
                 count(distinct order_id)::int as orders
            from lines group by customer_id, customer, city order by max(order_date), customer`,
  },
  largest_orders: {
    title: "Orders by value, largest first",
    sql: `select order_no, to_char(order_date, 'YYYY-MM-DD') as order_date, customer,
                 ${money("sum(amount)")} as value
            from lines group by order_id, order_no, order_date, customer order by sum(amount) desc, order_no`,
  },
  price_changes: {
    title: "Products charged at more than one price",
    sql: `select product, ${money("min(unit_price)")} as lowest_charged, ${money("max(unit_price)")} as highest_charged,
                 ${money("max(list_price)")} as list_price_today
            from lines group by product_id, product having count(distinct unit_price) > 1 order by product`,
  },
} as const;

export type Question = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [Question, ...Question[]];

export type Row = Record<string, string | number | null>;

export async function answerQuestion(
  db: Client,
  orgId: string,
  question: Question,
  options: { from?: string; to?: string; limit: number },
): Promise<{ rows: Row[]; truncated: boolean }> {
  // One row more than asked for shows whether anything was left out.
  const { rows } = await db.query<Row>(`${LINES} ${QUESTIONS[question].sql} limit $4`, [
    orgId,
    options.from ?? null,
    options.to ?? null,
    options.limit + 1,
  ]);
  return { rows: rows.slice(0, options.limit), truncated: rows.length > options.limit };
}

// ---- Totals for the summary tool ----

// get_sales_summary reuses three of the named questions above, so the figures always agree.
export const SUMMARY_GROUPS = { month: "monthly_revenue", product: "top_products", customer: "best_customers" } as const;
export type SummaryGroup = keyof typeof SUMMARY_GROUPS;
export const SUMMARY_GROUP_NAMES = Object.keys(SUMMARY_GROUPS) as [SummaryGroup, ...SummaryGroup[]];

export async function summarizeSales(
  db: Client,
  orgId: string,
  groupBy: SummaryGroup,
  options: { from?: string; to?: string; limit: number },
): Promise<{ rows: Row[]; truncated: boolean; totalRevenue: number; totalOrders: number }> {
  const grouped = await answerQuestion(db, orgId, SUMMARY_GROUPS[groupBy], options);
  const { rows } = await db.query<{ revenue: number | null; orders: number }>(
    `${LINES} select ${money("coalesce(sum(amount), 0)")} as revenue, count(distinct order_id)::int as orders from lines`,
    [orgId, options.from ?? null, options.to ?? null],
  );
  return { ...grouped, totalRevenue: rows[0]?.revenue ?? 0, totalOrders: rows[0]?.orders ?? 0 };
}

// ---- A page of orders ----

// Newest first. Ties on the date are broken by the order's number, so the order is total and a
// page never repeats or skips an order. The cursor is the last order of the page: the next page
// asks for orders older than it (keyset paging), which stays fast however deep the user pages.
export type OrderFilters = { from?: string; to?: string; customer?: string; product?: string };
export type OrderCursor = { date: string; id: number };
export type OrderRow = { order_no: string; order_date: string; customer: string; lines: number; value: number };

// A name filter matches part of a name, ignoring case. % and _ typed by the user are plain text.
const contains = (text: string | undefined) => (text ? `%${text.replace(/[\\%_]/g, "\\$&")}%` : null);

export async function listOrders(
  db: Client,
  orgId: string,
  filters: OrderFilters,
  after: OrderCursor | null,
  limit: number,
): Promise<{ rows: OrderRow[]; next: OrderCursor | null }> {
  const { rows } = await db.query<OrderRow & { order_id: number }>(
    `select o.order_id, o.order_no, to_char(o.order_date, 'YYYY-MM-DD') as order_date, c.name as customer,
            count(*)::int as lines, ${money("sum(i.quantity * i.unit_price)")} as value
       from public.orders o
       join public.customers c on c.org_id = o.org_id and c.customer_id = o.customer_id
       join public.order_items i on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
        and ($2::date is null or o.order_date >= $2::date)
        and ($3::date is null or o.order_date <= $3::date)
        and ($4::text is null or c.name ilike $4::text)
        and ($5::text is null or exists (
              select 1 from public.order_items pi
                join public.products p on p.org_id = pi.org_id and p.product_id = pi.product_id
               where pi.org_id = o.org_id and pi.order_id = o.order_id and p.name ilike $5::text))
        and ($6::date is null or (o.order_date, o.order_id) < ($6::date, $7::int))
      group by o.order_id, o.order_no, o.order_date, c.name
      order by o.order_date desc, o.order_id desc
      limit $8`,
    [
      orgId,
      filters.from ?? null,
      filters.to ?? null,
      contains(filters.customer),
      contains(filters.product),
      after?.date ?? null,
      after?.id ?? null,
      limit + 1,
    ],
  );
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page[page.length - 1] : undefined;
  return {
    rows: page.map(({ order_id: _id, ...row }) => row),
    next: last ? { date: last.order_date, id: last.order_id } : null,
  };
}

// So the model can tell "no sales in that period" from "no sales at all", and work out dates.
export async function salesPeriod(db: Client, orgId: string): Promise<{ first: string; last: string } | null> {
  const { rows } = await db.query<{ first: string | null; last: string | null }>(
    `select to_char(min(order_date), 'YYYY-MM-DD') as first, to_char(max(order_date), 'YYYY-MM-DD') as last
       from public.orders where org_id = $1`,
    [orgId],
  );
  const row = rows[0];
  return row?.first && row.last ? { first: row.first, last: row.last } : null;
}

// ---- The schema ----

export type Table = {
  name: string;
  columns: { name: string; type: string; nullable: boolean }[];
  primaryKey: string;
  foreignKeys: string[];
  unique: string[];
};

// Reads only the design (no company's rows), and only of the five sales tables.
export async function describeTables(db: Client): Promise<Table[]> {
  const columns = await db.query<{ table: string; name: string; type: string; nullable: boolean }>(
    `select table_name as table, column_name as name, data_type as type, is_nullable = 'YES' as nullable
       from information_schema.columns
      where table_schema = 'public' and table_name = any($1::text[])
      order by table_name, ordinal_position`,
    [SALES_TABLES],
  );
  const keys = await db.query<{ table: string; type: "p" | "f" | "u"; definition: string }>(
    `select t.relname as table, k.contype as type, pg_get_constraintdef(k.oid) as definition
       from pg_constraint k
       join pg_class t on t.oid = k.conrelid
       join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = 'public' and t.relname = any($1::text[]) and k.contype in ('p', 'f', 'u')
      order by t.relname, k.conname`,
    [SALES_TABLES],
  );

  return SALES_TABLES.map((name) => {
    const of = (type: string) => keys.rows.filter((k) => k.table === name && k.type === type).map((k) => k.definition);
    return {
      name,
      columns: columns.rows.filter((c) => c.table === name).map(({ name, type, nullable }) => ({ name, type, nullable })),
      primaryKey: of("p")[0] ?? "",
      foreignKeys: of("f"),
      unique: of("u"),
    };
  });
}

// ---- The old spreadsheet against the new tables ----

// A cell can be multiplied only if it holds one number. Cells such as '990, 660' do not, so a
// spreadsheet-style total silently leaves those rows out.
const ONE_VALUE = `quantity ~ '^[0-9]+$' and unit_price ~ '^[0-9]+(\\.[0-9]+)?$'`;
const FLAT_AMOUNT = `case when ${ONE_VALUE} then quantity::numeric * unit_price::numeric else 0 end`;

// Each comparison is one question written twice: against the flat sheet and against the tables.
export const COMPARISONS = {
  revenue_by_city: {
    flat: "customer_city",
    normalized: { label: "c.city", join: "join public.customers c on c.org_id = o.org_id and c.customer_id = o.customer_id" },
  },
  revenue_by_product: {
    flat: "product_name",
    normalized: { label: "p.name", join: "join public.products p on p.org_id = i.org_id and p.product_id = i.product_id" },
  },
  monthly_revenue: {
    flat: "to_char(order_date, 'YYYY-MM')",
    normalized: { label: "to_char(o.order_date, 'YYYY-MM')", join: "" },
  },
} as const;

export type Comparison = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [Comparison, ...Comparison[]];

type Total = { label: string; revenue: number };

const MAX_LISTED = 30;

export async function compareDesigns(db: Client, orgId: string, question: Comparison) {
  const { flat: flatLabel, normalized } = COMPARISONS[question];

  const flat = await db.query<Total>(
    `select ${flatLabel} as label, ${money(`sum(${FLAT_AMOUNT})`)} as revenue
       from staging.flat_sales where org_id = $1 group by 1 order by 1`,
    [orgId],
  );
  const tables = await db.query<Total>(
    `select ${normalized.label} as label, ${money("sum(i.quantity * i.unit_price)")} as revenue
       from public.order_items i
       join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
       ${normalized.join}
      where i.org_id = $1 group by 1 order by 1`,
    [orgId],
  );
  const cities = await db.query<{ customer: string; cities: string[] }>(
    `select max(customer_name) as customer, array_agg(distinct customer_city order by customer_city) as cities
       from staging.flat_sales where org_id = $1
      group by customer_email having count(distinct customer_city) > 1 order by 1 limit ${MAX_LISTED}`,
    [orgId],
  );
  const crammed = await db.query<{ rows: number }>(
    `select count(*)::int as rows from staging.flat_sales where org_id = $1 and not (${ONE_VALUE})`,
    [orgId],
  );

  const labels = [...new Set([...flat.rows, ...tables.rows].map((row) => row.label))].sort();
  const revenueOf = (rows: Total[], label: string) => rows.find((row) => row.label === label)?.revenue ?? 0;
  const differences = labels
    .map((label) => ({ label, flat: revenueOf(flat.rows, label), normalized: revenueOf(tables.rows, label) }))
    .filter((row) => Math.abs(row.flat - row.normalized) >= 0.01);
  const total = (rows: Total[]) => Math.round(rows.reduce((sum, row) => sum + row.revenue, 0) * 100) / 100;

  return {
    question,
    flatTotal: total(flat.rows),
    normalizedTotal: total(tables.rows),
    differences: differences.slice(0, MAX_LISTED),
    differencesLeftOut: Math.max(0, differences.length - MAX_LISTED),
    anomalies: { customersWithSeveralCities: cities.rows, rowsWithSeveralValuesInACell: crammed.rows[0]?.rows ?? 0 },
  };
}

// ---- Creating an order ----

export type NewOrder = { customer: string; items: { product: string; quantity: number }[]; orderDate: string };
export type CreatedOrder = {
  orderNo: string;
  orderDate: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; amount: number }[];
  total: number;
};

// A mistake the model can fix and try again. Nothing was written when one is returned.
export type OrderProblem = { problem: string };

// Run inside one transaction (forTenant). Every check comes before the first insert, so a
// refusal writes nothing, and a failure after the first insert rolls the whole order back.
export async function createOrder(db: Client, orgId: string, order: NewOrder): Promise<CreatedOrder | OrderProblem> {
  const customers = await db.query<{ customer_id: number; name: string }>(
    `select customer_id, name from public.customers
      where org_id = $1 and (lower(email) = lower($2) or lower(name) = lower($2))`,
    [orgId, order.customer],
  );
  if (customers.rows.length === 0) {
    return { problem: `No customer matches "${order.customer}". Check the spelling or use the customer's email address; list_orders or get_sales_summary (by customer) shows the names.` };
  }
  if (customers.rows.length > 1) {
    return { problem: `Several customers are named "${order.customer}". Call again with the customer's email address.` };
  }
  const customer = customers.rows[0]!;

  const wanted = order.items.map((item) => item.product.toLowerCase());
  const products = await db.query<{ product_id: number; name: string }>(
    `select product_id, name from public.products where org_id = $1 and lower(name) = any($2::text[])`,
    [orgId, wanted],
  );
  const byName = new Map(products.rows.map((row) => [row.name.toLowerCase(), row]));
  const missing = order.items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => item.product);
  if (missing.length > 0) {
    return { problem: `No product matches ${missing.map((name) => `"${name}"`).join(", ")}. Nothing was saved. Check the spelling; get_sales_summary (by product) shows the product names.` };
  }

  // The number is made here so two orders never collide, and a retry is a new order: the tool's
  // description tells the model to look before it retries.
  const orderNo = `MCP-${order.orderDate.replaceAll("-", "")}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
  const inserted = await db.query<{ order_id: number }>(
    `insert into public.orders (org_id, order_no, customer_id, order_date) values ($1, $2, $3, $4::date) returning order_id`,
    [orgId, orderNo, customer.customer_id, order.orderDate],
  );
  const orderId = inserted.rows[0]!.order_id;

  // unit_price is a copy of the product's price at this moment (step 5): later price changes
  // must not rewrite past sales.
  const productIds = order.items.map((item) => byName.get(item.product.toLowerCase())!.product_id);
  const lines = await db.query<{ product: string; quantity: number; unit_price: number }>(
    `with new_lines as (
       insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, $2, p.product_id, i.quantity, p.list_price
         from unnest($3::int[], $4::int[]) as i(product_id, quantity)
         join public.products p on p.org_id = $1 and p.product_id = i.product_id
       returning product_id, quantity, unit_price
     )
     select p.name as product, n.quantity, n.unit_price::float8 as unit_price
       from new_lines n join public.products p on p.org_id = $1 and p.product_id = n.product_id
      order by p.name`,
    [orgId, orderId, productIds, order.items.map((item) => item.quantity)],
  );
  if (lines.rows.length !== order.items.length) throw new Error("Not every line was saved.");

  const priced = lines.rows.map((line) => ({ ...line, amount: Math.round(line.quantity * line.unit_price * 100) / 100 }));
  const total = Math.round(priced.reduce((sum, line) => sum + line.amount, 0) * 100) / 100;
  return { orderNo, orderDate: order.orderDate, customer: customer.name, lines: priced, total };
}

// ---- Choices for the order form ----

// The customers and products an order can name, so the order form can suggest them instead of
// making the user type each one exactly as stored. Only the caller's company's rows are read. More
// than the cap and the form still works: the user can type a name, and create_order checks it.
export const FORM_CHOICES_MAX = 200;
export type OrderFormChoices = {
  customers: { name: string; email: string }[];
  products: { name: string; unit_price: number }[];
  customersTruncated: boolean;
  productsTruncated: boolean;
};

export async function orderFormChoices(db: Client, orgId: string): Promise<OrderFormChoices> {
  const customers = await db.query<{ name: string; email: string }>(
    `select name, email from public.customers where org_id = $1 order by name, customer_id limit $2`,
    [orgId, FORM_CHOICES_MAX + 1],
  );
  const products = await db.query<{ name: string; unit_price: number }>(
    `select name, ${money("list_price")} as unit_price from public.products where org_id = $1 order by name, product_id limit $2`,
    [orgId, FORM_CHOICES_MAX + 1],
  );
  return {
    customers: customers.rows.slice(0, FORM_CHOICES_MAX),
    products: products.rows.slice(0, FORM_CHOICES_MAX),
    customersTruncated: customers.rows.length > FORM_CHOICES_MAX,
    productsTruncated: products.rows.length > FORM_CHOICES_MAX,
  };
}
