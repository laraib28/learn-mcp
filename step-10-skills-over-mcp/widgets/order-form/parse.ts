// The order form's data in and out. Every shape here mirrors a tool in src/sales-tools.ts:
//   show_order_form's structuredContent: the choices to suggest, and what to pre-fill.
//   create_order's arguments and structuredContent.
// The server checks every order again when it is placed. These checks only save the user a round trip.

export type Choices = {
  customers: { name: string; email: string }[];
  products: { name: string; unit_price: number }[];
  customersTruncated: boolean;
  productsTruncated: boolean;
  prefill: { customer: string; items: { product: string; quantity: number }[] };
};

export function parseChoices(value: unknown): Choices | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.customers) || !Array.isArray(v.products)) return null;
  if (typeof v.customersTruncated !== "boolean" || typeof v.productsTruncated !== "boolean") return null;

  const customers: Choices["customers"] = [];
  for (const row of v.customers) {
    const c = row as Record<string, unknown> | null;
    if (typeof c?.name !== "string" || typeof c.email !== "string") return null;
    customers.push({ name: c.name, email: c.email });
  }
  const products: Choices["products"] = [];
  for (const row of v.products) {
    const p = row as Record<string, unknown> | null;
    if (typeof p?.name !== "string" || typeof p.unit_price !== "number") return null;
    products.push({ name: p.name, unit_price: p.unit_price });
  }

  const prefill: Choices["prefill"] = { customer: "", items: [] };
  const given = v.prefill as { customer?: unknown; items?: unknown } | null | undefined;
  if (typeof given?.customer === "string") prefill.customer = given.customer;
  if (Array.isArray(given?.items)) {
    for (const row of given.items) {
      const item = row as Record<string, unknown> | null;
      // A bad pre-filled row is dropped, not an error: the user is about to check the form anyway.
      if (typeof item?.product === "string" && typeof item.quantity === "number") prefill.items.push({ product: item.product, quantity: item.quantity });
    }
  }
  return { customers, products, customersTruncated: v.customersTruncated, productsTruncated: v.productsTruncated, prefill };
}

export type Created = {
  orderNo: string;
  orderDate: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; amount: number }[];
  total: number;
};

export function parseCreated(value: unknown): Created | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.orderNo !== "string" || typeof v.orderDate !== "string" || typeof v.customer !== "string" || typeof v.total !== "number" || !Array.isArray(v.lines)) return null;
  const lines: Created["lines"] = [];
  for (const row of v.lines) {
    const l = row as Record<string, unknown> | null;
    if (typeof l?.product !== "string" || typeof l.quantity !== "number" || typeof l.unit_price !== "number" || typeof l.amount !== "number") return null;
    lines.push({ product: l.product, quantity: l.quantity, unit_price: l.unit_price, amount: l.amount });
  }
  return { orderNo: v.orderNo, orderDate: v.orderDate, customer: v.customer, total: v.total, lines };
}

// ---- The draft the user is filling in ----

// Quantities stay text while typing, so a half-typed number is not thrown away.
export type Draft = { customer: string; items: { product: string; quantity: string }[]; orderDate: string };
export type Problems = { customer?: string; date?: string; form?: string; items: (string | undefined)[] };
export type OrderArguments = { customer: string; items: { product: string; quantity: number }[]; orderDate?: string };

export const MAX_ITEMS = 20;
export const emptyDraft = (): Draft => ({ customer: "", items: [{ product: "", quantity: "1" }], orderDate: "" });

export function draftFrom(prefill: Choices["prefill"]): Draft {
  const items = prefill.items.slice(0, MAX_ITEMS).map((item) => ({ product: item.product, quantity: String(item.quantity) }));
  return { customer: prefill.customer, items: items.length > 0 ? items : emptyDraft().items, orderDate: "" };
}

// The same rules as create_order's schema and checks. `today` is the server's idea of today (UTC),
// so a date the form accepts is one the server accepts.
export function validateDraft(draft: Draft, today: string): { problems: Problems; order: OrderArguments | null } {
  const problems: Problems = { items: draft.items.map(() => undefined) };
  const customer = draft.customer.trim();
  if (!customer) problems.customer = "Choose or type the customer's name or email.";
  else if (customer.length > 120) problems.customer = "The customer is at most 120 characters.";

  const items: OrderArguments["items"] = [];
  const seen = new Set<string>();
  draft.items.forEach((row, index) => {
    const product = row.product.trim();
    const quantity = Number(row.quantity);
    if (!product) problems.items[index] = "Choose or type a product.";
    else if (product.length > 80) problems.items[index] = "A product name is at most 80 characters.";
    else if (!/^\d+$/.test(row.quantity.trim()) || quantity < 1 || quantity > 1000) problems.items[index] = "The quantity is a whole number from 1 to 1000.";
    else if (seen.has(product.toLowerCase())) problems.items[index] = "This product is already on the order. Add its quantity to that line instead.";
    else {
      seen.add(product.toLowerCase());
      items.push({ product, quantity });
    }
  });
  if (draft.items.length === 0) problems.form = "An order needs at least one product.";
  if (draft.items.length > MAX_ITEMS) problems.form = `An order has at most ${MAX_ITEMS} products. Place two orders instead.`;

  if (draft.orderDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.orderDate) || Number.isNaN(Date.parse(draft.orderDate))) problems.date = "Use a real date, or leave it blank for today.";
    else if (draft.orderDate > today) problems.date = `The date cannot be after today (${today}).`;
    else if (draft.orderDate < "2000-01-01") problems.date = "The date must be 2000-01-01 or later.";
  }

  const ok = !problems.customer && !problems.date && !problems.form && problems.items.every((p) => p === undefined);
  return { problems, order: ok ? { customer, items, ...(draft.orderDate ? { orderDate: draft.orderDate } : {}) } : null };
}

// What a line is expected to cost: today's list price, which is what create_order charges.
export function estimate(order: OrderArguments, products: Choices["products"]): { lines: { product: string; quantity: number; unit_price: number | null; amount: number | null }[]; total: number | null } {
  const price = new Map(products.map((p) => [p.name.toLowerCase(), p.unit_price]));
  const lines = order.items.map((item) => {
    const unit = price.get(item.product.toLowerCase()) ?? null;
    return { product: item.product, quantity: item.quantity, unit_price: unit, amount: unit === null ? null : Math.round(unit * item.quantity * 100) / 100 };
  });
  const known = lines.every((line) => line.amount !== null);
  return { lines, total: known ? Math.round(lines.reduce((sum, line) => sum + (line.amount ?? 0), 0) * 100) / 100 : null };
}

// create_order says this when the database failed after the order may have been written. The one
// thing the user must not do then is place it again.
export const MAY_BE_SAVED = "may not have been saved";
