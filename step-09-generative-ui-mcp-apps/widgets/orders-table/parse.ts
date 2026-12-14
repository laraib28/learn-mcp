// What list_orders returns in structuredContent (its outputSchema in src/sales-tools.ts).
export type Order = { order_no: string; order_date: string; customer: string; lines: number; value: number };
export type OrdersPage = { orders: Order[]; nextCursor: string | null };

// The widget trusts nothing it is handed: a host can pass a pointer string where a big result
// should be (payload-budgeting in the skill), or an older server may send another shape. Anything
// that is not exactly a page of orders gives null, and the widget shows a message instead of crashing.
export function parseOrdersPage(value: unknown): OrdersPage | null {
  if (typeof value !== "object" || value === null) return null;
  const { orders, nextCursor } = value as { orders?: unknown; nextCursor?: unknown };
  if (!Array.isArray(orders)) return null;
  if (nextCursor !== null && typeof nextCursor !== "string") return null;

  const rows: Order[] = [];
  for (const row of orders) {
    if (typeof row !== "object" || row === null) return null;
    const { order_no, order_date, customer, lines, value: amount } = row as Record<string, unknown>;
    if (typeof order_no !== "string" || typeof order_date !== "string" || typeof customer !== "string") return null;
    if (typeof lines !== "number" || typeof amount !== "number") return null;
    rows.push({ order_no, order_date, customer, lines, value: amount });
  }
  return { orders: rows, nextCursor };
}

// The filters the model gave list_orders, so Load more asks for the next page of the same search.
// The cursor is dropped: each page brings its own.
export function filtersFrom(args: Record<string, unknown> | undefined): Record<string, string | number> {
  const kept: Record<string, string | number> = {};
  for (const key of ["from", "to", "customer", "product", "limit"]) {
    const value = args?.[key];
    if (typeof value === "string" || typeof value === "number") kept[key] = value;
  }
  return kept;
}
