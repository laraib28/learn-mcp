import { createOrder, type CreatedOrder, type NewOrder } from "./sales";
import { errorDetails } from "./log-error";
import type { TenantContext } from "./tenant";
import { allConnectionStrings, tenantTransaction } from "./tenant-router";

// Saving one order: the checks and the write behind both create_order and submit_draft, so a
// draft is saved by exactly the same rules as an order made in one call.

export type PlacedOrder =
  // The order is saved.
  | { ok: true; created: CreatedOrder }
  // Nothing was written. The message says what to fix.
  | { ok: false; saved: false; message: string }
  // The database failed, so the order may or may not be saved. Check list_orders before a retry.
  | { ok: false; saved: "unknown"; message: string };

export const MAYBE_SAVED_ADVICE =
  "The order may not have been saved. Do not retry yet: check list_orders for it first, and only create it again if it is missing. If you cannot tell, ask the user.";

export async function placeOrder(
  tenant: TenantContext,
  { customer, items, orderDate }: { customer: string; items: NewOrder["items"]; orderDate?: string },
  tool: string,
  maybeSavedAdvice: string = MAYBE_SAVED_ADVICE,
): Promise<PlacedOrder> {
  const today = new Date().toISOString().slice(0, 10);
  const day = orderDate ?? today;
  if (day > today) return { ok: false, saved: false, message: `orderDate ${day} is in the future. Use today (${today}) or an earlier date.` };
  if (day < "2000-01-01") return { ok: false, saved: false, message: "orderDate must be 2000-01-01 or later." };
  const names = items.map((item) => item.product.toLowerCase());
  const repeated = items.find((item, index) => names.indexOf(item.product.toLowerCase()) !== index);
  if (repeated) {
    return { ok: false, saved: false, message: `The product "${repeated.product}" appears twice. List each product once and add the quantities.` };
  }
  try {
    const { orgId } = tenant;
    const created = await tenantTransaction(tenant, (db) => createOrder(db, orgId, { customer, items, orderDate: day }));
    if ("problem" in created) return { ok: false, saved: false, message: created.problem };
    return { ok: true, created };
  } catch (error) {
    // Same scrubbed log line as the other tools (see recoverably in results.ts).
    console.error(`${tool} failed: ${JSON.stringify(errorDetails(error, ...allConnectionStrings()))}`);
    return { ok: false, saved: "unknown", message: maybeSavedAdvice };
  }
}

// The text a person (or a client that reads only text) sees after an order is saved.
export function describeSavedOrder(created: CreatedOrder): string {
  const lines = created.lines.map((l) => `- ${l.quantity} x ${l.product} at ${l.unit_price} = ${l.amount}`);
  return `Order ${created.orderNo} saved for ${created.customer} on ${created.orderDate}, total ${created.total}:\n${lines.join("\n")}`;
}
