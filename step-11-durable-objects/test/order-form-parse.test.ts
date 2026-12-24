import { describe, expect, it } from "vitest";
import { type Draft, draftFrom, emptyDraft, estimate, parseChoices, parseCreated, validateDraft } from "../widgets/order-form/parse";

const TODAY = "2026-12-14";
const draft = (change: Partial<Draft> = {}): Draft => ({ customer: "Noor Traders", items: [{ product: "Sugar 5kg", quantity: "3" }], orderDate: "", ...change });

describe("parseChoices", () => {
  const good = { customers: [{ name: "Noor Traders", email: "n@example.com" }], products: [{ name: "Sugar 5kg", unit_price: 12.5 }], customersTruncated: false, productsTruncated: false, prefill: { items: [] } };

  it("accepts what show_order_form returns, with or without a pre-fill", () => {
    expect(parseChoices(good)?.products).toEqual([{ name: "Sugar 5kg", unit_price: 12.5 }]);
    expect(parseChoices({ ...good, prefill: { customer: "Noor", items: [{ product: "Rice", quantity: 2 }] } })?.prefill).toEqual({ customer: "Noor", items: [{ product: "Rice", quantity: 2 }] });
  });

  it("drops a bad pre-filled row instead of failing", () => {
    expect(parseChoices({ ...good, prefill: { items: [{ product: "Rice", quantity: "2" }, { product: "Tea", quantity: 1 }] } })?.prefill.items).toEqual([{ product: "Tea", quantity: 1 }]);
  });

  it("gives null for anything that is not the choices", () => {
    expect(parseChoices("pointer")).toBeNull();
    expect(parseChoices({ ...good, customers: [{ name: 1, email: "x" }] })).toBeNull();
    expect(parseChoices({ ...good, products: [{ name: "x" }] })).toBeNull();
    expect(parseChoices({ ...good, productsTruncated: undefined })).toBeNull();
  });
});

describe("validateDraft", () => {
  it("builds the arguments create_order takes, with nothing about a company or user", () => {
    const { order } = validateDraft(draft({ customer: "  Noor Traders ", items: [{ product: " Sugar 5kg ", quantity: "3" }] }), TODAY);
    expect(order).toEqual({ customer: "Noor Traders", items: [{ product: "Sugar 5kg", quantity: 3 }] });
    expect(validateDraft(draft({ orderDate: "2026-12-01" }), TODAY).order).toMatchObject({ orderDate: "2026-12-01" });
  });

  it.each([
    ["no customer", draft({ customer: "  " }), "customer"],
    ["no product", draft({ items: [{ product: "", quantity: "1" }] }), "items"],
    ["a quantity of 0", draft({ items: [{ product: "Sugar", quantity: "0" }] }), "items"],
    ["a quantity over 1000", draft({ items: [{ product: "Sugar", quantity: "1001" }] }), "items"],
    ["a fractional quantity", draft({ items: [{ product: "Sugar", quantity: "1.5" }] }), "items"],
    ["a quantity in words", draft({ items: [{ product: "Sugar", quantity: "two" }] }), "items"],
    ["the same product twice", draft({ items: [{ product: "Sugar", quantity: "1" }, { product: "sugar", quantity: "2" }] }), "items"],
    ["a date in the future", draft({ orderDate: "2026-12-15" }), "date"],
    ["a date before 2000", draft({ orderDate: "1999-12-31" }), "date"],
    ["a date that is not a date", draft({ orderDate: "2026-02-31x" }), "date"],
  ])("refuses %s, and says where", (_name, input, field) => {
    const { problems, order } = validateDraft(input, TODAY);
    expect(order).toBeNull();
    const where = field === "items" ? problems.items.some(Boolean) : Boolean(problems[field as "customer" | "date"]);
    expect(where).toBe(true);
  });

  it("allows today, and at most 20 products", () => {
    expect(validateDraft(draft({ orderDate: TODAY }), TODAY).order).not.toBeNull();
    const many = Array.from({ length: 21 }, (_, i) => ({ product: `P${i}`, quantity: "1" }));
    expect(validateDraft(draft({ items: many }), TODAY).problems.form).toMatch(/at most 20/);
  });
});

describe("estimate", () => {
  it("prices each line at today's list price and totals them", () => {
    const sum = estimate({ customer: "x", items: [{ product: "sugar 5kg", quantity: 3 }, { product: "Rice", quantity: 2 }] }, [{ name: "Sugar 5kg", unit_price: 12.5 }, { name: "Rice", unit_price: 4.1 }]);
    expect(sum.lines.map((l) => l.amount)).toEqual([37.5, 8.2]);
    expect(sum.total).toBe(45.7);
  });

  it("gives no total when a product is not in the suggestions, because the server will price it", () => {
    expect(estimate({ customer: "x", items: [{ product: "Unlisted", quantity: 1 }] }, []).total).toBeNull();
  });
});

describe("parseCreated and the starting draft", () => {
  it("reads create_order's answer", () => {
    const created = { orderNo: "MCP-1", orderDate: "2026-12-14", customer: "Noor", total: 10, lines: [{ product: "Sugar", quantity: 1, unit_price: 10, amount: 10 }] };
    expect(parseCreated(created)).toEqual(created);
    expect(parseCreated({ ...created, total: "10" })).toBeNull();
    expect(parseCreated(null)).toBeNull();
  });

  it("starts with one empty line, or the lines the model pre-filled", () => {
    expect(emptyDraft().items).toHaveLength(1);
    expect(draftFrom({ customer: "Noor", items: [{ product: "Rice", quantity: 2 }] })).toEqual({ customer: "Noor", items: [{ product: "Rice", quantity: "2" }], orderDate: "" });
    expect(draftFrom({ customer: "", items: [] }).items).toHaveLength(1);
  });
});
