// Runs once, in Node, before the cross-tenant tests: starts two real Postgres databases in
// memory (PGlite), applies the same migrations Neon gets, and fills them. Nothing leaves this
// computer and nothing is kept afterwards.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Client } from "pg";
import { migrate } from "../../scripts/migrations";
import { seedCompany } from "../../scripts/seed";
import { B_CUSTOMER, B_ORDER_ID, B_PRODUCT, COMPANY_A, COMPANY_B, databaseUrl, DEDICATED_PORT, SHARED_PORT } from "./fixtures";

const folder = join(import.meta.dirname, "..", "..", "db", "migrations");

async function startDatabase(port: number, fill: (client: Client) => Promise<void>) {
  const db = await PGlite.create();
  // The default is one connection at a time, which refuses a request that arrives while the one
  // before is still closing, and makes a test fail now and then.
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 20 });
  await server.start();

  const client = new Client({ connectionString: databaseUrl(port) });
  await client.connect();
  const names = (await readdir(folder)).filter((name) => name.endsWith(".sql"));
  await migrate(client, await Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(folder, name), "utf8") }))));
  await fill(client);
  await client.end();

  // From here on every connection is the Worker's role, which row-level security applies to.
  // PGlite has one session, so this lasts until the database is closed.
  await db.exec("set session authorization stockroom_app");

  return async () => {
    await server.stop();
    await db.close();
  };
}

// Company B's sales, including rows nobody else has.
async function fillCompanyB(client: Client) {
  await seedCompany(client, COMPANY_B);
  const id = B_ORDER_ID;
  const add = (sql: string, values: unknown[]) => client.query(sql, [COMPANY_B, ...values]);
  await add("insert into public.customers (org_id, customer_id, name, email, city) values ($1, $2, $3, 'zebra@secret.example.com', 'Zebraville')", [id, B_CUSTOMER]);
  await add("insert into public.categories (org_id, category_id, name) values ($1, $2, 'Zebra Secrets')", [id]);
  await add("insert into public.products (org_id, product_id, category_id, name, list_price) values ($1, $2, $2, $3, 777777)", [id, B_PRODUCT]);
  await add("insert into public.orders (org_id, order_id, order_no, customer_id, order_date) values ($1, $2, 'ZEBRA-9001', $2, '2026-01-15')", [id]);
  await add("insert into public.order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $2, 3, 777777)", [id]);
  await add(
    `insert into staging.flat_sales (org_id, line_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
     values ($1, $2, 'ZEBRA-9001', '2026-01-15', $3, 'zebra@secret.example.com', 'Zebraville', $4, 'Zebra Secrets', '777777', '3')`,
    [id, B_CUSTOMER, B_PRODUCT],
  );
  await add("insert into public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold) values ($1, 'JPY', 3, 987654)", []);
}

export default async function setup() {
  const stopShared = await startDatabase(SHARED_PORT, async (client) => {
    await seedCompany(client, COMPANY_A);
    await client.query("insert into public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold) values ($1, 'PKR', 7, 1000)", [COMPANY_A]);
    // B's rows are ALSO left in the shared database, as if B had moved to its own database and
    // the old copy stayed behind. Here only row-level security stands between A and them.
    await fillCompanyB(client);
    await client.query("insert into public.tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [COMPANY_B]);
  });
  const stopDedicated = await startDatabase(DEDICATED_PORT, fillCompanyB);

  return async () => {
    await stopShared();
    await stopDedicated();
  };
}
