// submit_draft against a real sales database: the draft becomes an order, and is cleared only once
// the order is saved. Company A is on the shared tier and has "Karachi Foods" and "Sugar 5kg".
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addMember, createUser, setupDatabase, tokenFor, toolAs } from "../helpers";
import { COMPANY_A, COMPANY_B } from "./fixtures";

type Draft = { customer: string | null; lines: { product: string; quantity: number }[]; readyToSubmit: boolean };
type Order = { orderNo: string; customer: string; total: number; draftCleared: boolean; lines: { product: string; quantity: number }[] };

let carol: string;
let dave: string;

beforeAll(async () => {
  await setupDatabase();
  for (const id of [COMPANY_A, COMPANY_B]) {
    await env.DB.prepare("insert or ignore into organization (id, name, slug, createdAt) values (?, ?, ?, ?)")
      .bind(id, id, id, new Date().toISOString())
      .run();
  }
  const carolUser = await createUser();
  await addMember(carolUser.userId, COMPANY_A, "member");
  carol = await tokenFor({ userId: carolUser.userId, orgId: COMPANY_A });
  const daveUser = await createUser();
  await addMember(daveUser.userId, COMPANY_A, "member");
  dave = await tokenFor({ userId: daveUser.userId, orgId: COMPANY_A });
});

const draftOf = async (token: string) => (await toolAs(token, "view_draft")).data as Draft;
const orderNumbersOf = async (token: string, customer: string) =>
  ((await toolAs(token, "list_orders", { customer, limit: 25 })).data as { orders: { order_no: string }[] }).orders.map((o) => o.order_no);

describe("submit_draft", () => {
  // A user's object keeps its draft between tests in this file, so each one starts from an empty draft.
  beforeEach(async () => {
    await toolAs(carol, "clear_draft");
    await toolAs(dave, "clear_draft");
  });

  it("saves the draft as an order in the company's database and then clears the draft", async () => {
    await toolAs(carol, "add_to_draft", { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 2 }] });
    await toolAs(carol, "add_to_draft", { items: [{ product: "sugar 5kg", quantity: 3 }] });
    const before = await orderNumbersOf(carol, "Karachi Foods");

    const reply = await toolAs(carol, "submit_draft");
    expect(reply.isError, reply.text).toBe(false);
    const order = reply.data as Order;
    expect(order).toMatchObject({ customer: "Karachi Foods", draftCleared: true });
    expect(order.lines).toEqual([expect.objectContaining({ product: "Sugar 5kg", quantity: 5 })]);

    // It is a real order, and exactly one was added.
    const after = await orderNumbersOf(carol, "Karachi Foods");
    expect(after).toContain(order.orderNo);
    expect(after).toHaveLength(before.length + 1);
    // The draft is gone, so a second submit has nothing to place.
    expect(await draftOf(carol)).toEqual({ customer: null, lines: [], readyToSubmit: false });
    expect((await toolAs(carol, "submit_draft")).isError).toBe(true);
    expect(await orderNumbersOf(carol, "Karachi Foods")).toHaveLength(after.length);
  });

  it("keeps the draft, and saves nothing, when the order is refused", async () => {
    await toolAs(carol, "add_to_draft", { customer: "No Such Customer", items: [{ product: "Sugar 5kg", quantity: 1 }] });
    const reply = await toolAs(carol, "submit_draft");
    expect(reply).toMatchObject({ isError: true, text: expect.stringContaining("No customer matches") });
    expect(reply.text).toContain("The draft is unchanged");
    expect(await draftOf(carol)).toMatchObject({ customer: "No Such Customer", lines: [{ product: "Sugar 5kg", quantity: 1 }] });

    // Fixing the draft is enough: add_to_draft changes the customer, and the same draft goes through.
    await toolAs(carol, "add_to_draft", { customer: "Karachi Foods" });
    const fixed = await toolAs(carol, "submit_draft");
    expect(fixed.isError, fixed.text).toBe(false);
    expect(await draftOf(carol)).toMatchObject({ customer: null, lines: [] });
  });

  it("keeps the draft when a product does not exist", async () => {
    await toolAs(carol, "add_to_draft", { customer: "Karachi Foods", items: [{ product: "Nonexistent Gadget", quantity: 1 }] });
    expect(await toolAs(carol, "submit_draft")).toMatchObject({ isError: true, text: expect.stringContaining("No product matches") });
    expect((await draftOf(carol)).lines).toEqual([{ product: "Nonexistent Gadget", quantity: 1 }]);
    await toolAs(carol, "clear_draft");
  });

  it("places only the caller's own draft, never a colleague's in the same company", async () => {
    await toolAs(dave, "add_to_draft", { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 1 }] });
    // carol has no draft of her own, so there is nothing for her submit to place.
    expect(await toolAs(carol, "submit_draft")).toMatchObject({ isError: true, text: expect.stringContaining("no customer") });
    expect((await draftOf(dave)).lines).toHaveLength(1);
    expect((await toolAs(dave, "submit_draft")).isError).toBe(false);
  });
});
