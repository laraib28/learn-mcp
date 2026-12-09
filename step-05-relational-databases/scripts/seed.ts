import type { Client } from "pg";

// Copies the demo company's sample data into another company, so a signed-in user has sales to
// look at. IDs are copied too: every key starts with org_id, so the same number in two companies
// is two different rows.

// The order matters: a row is copied after the rows it points to.
const TABLES = [
  ["staging.flat_sales", "line_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity"],
  ["public.customers", "customer_id, name, email, city"],
  ["public.categories", "category_id, name"],
  ["public.products", "product_id, category_id, name, list_price"],
  ["public.orders", "order_id, order_no, customer_id, order_date"],
  ["public.order_items", "order_id, product_id, quantity, unit_price"],
] as const;

export const DEMO_ORG = "demo";

export async function seedCompany(client: Client, orgId: string): Promise<Record<string, number>> {
  if (!/^[A-Za-z0-9_-]+$/.test(orgId) || orgId === DEMO_ORG) {
    throw new Error("Give your own company ID, exactly as the whoami tool shows it.");
  }
  await client.query("begin");
  try {
    // Refuse rather than mix: the company must have no sales data yet.
    for (const [table] of TABLES) {
      const { rowCount } = await client.query(`select 1 from ${table} where org_id = $1 limit 1`, [orgId]);
      if (rowCount) throw new Error(`That company already has rows in ${table}. Nothing was changed.`);
    }
    const copied: Record<string, number> = {};
    for (const [table, columns] of TABLES) {
      // Table and column names come from the fixed list above; only values are parameters.
      const result = await client.query(
        `insert into ${table} (org_id, ${columns}) select $1, ${columns} from ${table} where org_id = $2`,
        [orgId, DEMO_ORG],
      );
      copied[table] = result.rowCount ?? 0;
    }
    await client.query("commit");
    return copied;
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}
