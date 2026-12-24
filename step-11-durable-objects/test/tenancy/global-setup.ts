// Runs once, in Node, before the cross-tenant tests: starts two real Postgres databases in
// memory (PGlite), applies the same migrations Neon gets, and fills them. Nothing leaves this
// computer and nothing is kept afterwards.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Client } from "pg";
import { loadCompany, readPolicyFolder } from "../../scripts/load-policies";
import { migrate } from "../../scripts/migrations";
import { seedCompany } from "../../scripts/seed";
import { TEST_MODEL, testEmbed } from "../../src/embeddings";
import { B_CUSTOMER, B_ORDER_ID, B_PRODUCT, COMPANY_A, COMPANY_B, databaseUrl, DEDICATED_PORT, SHARED_PORT } from "./fixtures";

const folder = join(import.meta.dirname, "..", "..", "db", "migrations");

async function startDatabase(port: number, fill: (client: Client) => Promise<void>) {
  // pgvector is loaded here so migration 010 can create the extension, as it does on Neon.
  const db = await PGlite.create({ extensions: { vector } });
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
  await add("insert into public.products (org_id, product_id, category_id, name, list_price, description) values ($1, $2, $2, $3, 777777, 'A secret zebra widget kept at head office, never sold to other companies.')", [id, B_PRODUCT]);
  await add("insert into public.orders (org_id, order_id, order_no, customer_id, order_date) values ($1, $2, 'ZEBRA-9001', $2, '2026-01-15')", [id]);
  await add("insert into public.order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, $2, $2, 3, 777777)", [id]);
  await add(
    `insert into staging.flat_sales (org_id, line_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
     values ($1, $2, 'ZEBRA-9001', '2026-01-15', $3, 'zebra@secret.example.com', 'Zebraville', $4, 'Zebra Secrets', '777777', '3')`,
    [id, B_CUSTOMER, B_PRODUCT],
  );
  await add("insert into public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold) values ($1, 'JPY', 3, 987654)", []);
  await loadPolicies(client, COMPANY_B, "cedar-ridge");
  await client.query(
    `insert into public.company_playbook (org_id, sales_targets, product_terms, sign_off_steps) values ($1, $2::jsonb, $3::jsonb, $4::jsonb)`,
    [
      COMPANY_B,
      JSON.stringify([{ period: "2026-Zebra", amount: 777777 }]),
      JSON.stringify([{ product: B_PRODUCT, terms: "Sold only at head office, paid in JPY" }]),
      JSON.stringify(["Zebra Secret Widgets need the head office director"]),
    ],
  );
  // A passage with words that exist only in company B's data, like the rest of B's secrets.
  const memo = "Zebra Secret Widgets are returned only through head office, within 3 days.";
  await client.query("insert into public.policy_documents (org_id, document_id, title) values ($1, 'secret-memo', 'Secret memo')", [COMPANY_B]);
  await client.query(
    "insert into public.policy_passages (org_id, document_id, line, content, embedding, embedding_model) values ($1, 'secret-memo', 1, $2, $3::vector, $4)",
    [COMPANY_B, memo, `[${testEmbed(memo).join(",")}]`, TEST_MODEL],
  );
}

// The same loader as `npm run embed`, with the test embedder: real passages and real vectors.
async function loadPolicies(client: Client, orgId: string, company: string) {
  const documents = await readPolicyFolder(join(import.meta.dirname, "..", "..", "policies", company));
  await loadCompany(client, orgId, documents, async (texts) => texts.map(testEmbed), TEST_MODEL);
}

export default async function setup() {
  const stopShared = await startDatabase(SHARED_PORT, async (client) => {
    await seedCompany(client, COMPANY_A);
    await client.query("insert into public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold) values ($1, 'PKR', 7, 1000)", [COMPANY_A]);
    await loadPolicies(client, COMPANY_A, "brightline");
    await client.query(
      `insert into public.company_playbook (org_id, sales_targets, product_terms, sign_off_steps) values ($1, $2::jsonb, $3::jsonb, $4::jsonb)`,
      [
        COMPANY_A,
        JSON.stringify([{ period: "2026-07", amount: 50000 }]),
        JSON.stringify([{ product: "Sugar 5kg", terms: "Net 30, minimum 20 units" }]),
        JSON.stringify(["Orders over 5000 need the finance lead"]),
      ],
    );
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
