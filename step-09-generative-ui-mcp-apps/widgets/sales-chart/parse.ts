// What get_sales_summary returns in structuredContent (its outputSchema in src/sales-tools.ts).
// Each group is a row whose columns depend on groupBy (the SQL is in src/sales.ts):
//   month:    { month, revenue, orders }
//   product:  { product, category, revenue, units }
//   customer: { customer, city, revenue, orders }
export type GroupBy = "month" | "product" | "customer";

export type Bar = {
  label: string; // the month ("2026-03"), product or customer
  note: string | null; // the product's category or the customer's city
  value: number; // revenue
  count: string; // "12 orders" or "340 units"
};

export type Summary = { groupBy: GroupBy; totalRevenue: number; totalOrders: number; truncated: boolean; bars: Bar[] };

const NAME_COLUMN: Record<GroupBy, string> = { month: "month", product: "product", customer: "customer" };
const NOTE_COLUMN: Record<GroupBy, string | null> = { month: null, product: "category", customer: "city" };
const COUNT_COLUMN: Record<GroupBy, [string, string]> = { month: ["orders", "order"], product: ["units", "unit"], customer: ["orders", "order"] };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// The widget trusts nothing it is handed. A host can pass a pointer string where a big result
// should be, so anything that is not exactly a summary gives null and the widget says so.
export function parseSummary(value: unknown): Summary | null {
  if (typeof value !== "object" || value === null) return null;
  const { groupBy, totalRevenue, totalOrders, truncated, rows } = value as Record<string, unknown>;
  if (groupBy !== "month" && groupBy !== "product" && groupBy !== "customer") return null;
  if (typeof totalRevenue !== "number" || typeof totalOrders !== "number" || typeof truncated !== "boolean" || !Array.isArray(rows)) return null;

  const [countKey, countWord] = COUNT_COLUMN[groupBy];
  const noteKey = NOTE_COLUMN[groupBy];
  const bars: Bar[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) return null;
    const cells = row as Record<string, unknown>;
    const label = cells[NAME_COLUMN[groupBy]];
    const revenue = cells.revenue;
    const count = cells[countKey];
    if (typeof label !== "string" || typeof revenue !== "number" || typeof count !== "number") return null;
    const note = noteKey ? cells[noteKey] : null;
    bars.push({ label, note: typeof note === "string" ? note : null, value: revenue, count: plural(count, countWord, `${countWord}s`) });
  }
  return { groupBy, totalRevenue, totalOrders, truncated, bars };
}

// How wide a bar is, as a share of the longest one. A tiny but real figure still shows a sliver.
export function barPercent(value: number, max: number): number {
  if (!(max > 0) || !(value > 0)) return 0;
  return Math.max(1, Math.round((value / max) * 1000) / 10);
}
