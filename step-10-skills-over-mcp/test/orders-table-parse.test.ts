import { describe, expect, it } from "vitest";
import { filtersFrom, parseOrdersPage } from "../widgets/orders-table/parse";

const row = { order_no: "SO-1001", order_date: "2026-03-14", customer: "Noor Traders", lines: 3, value: 1250.5 };

describe("parseOrdersPage", () => {
  it("accepts what list_orders returns", () => {
    expect(parseOrdersPage({ orders: [row], nextCursor: "abc" })).toEqual({ orders: [row], nextCursor: "abc" });
    expect(parseOrdersPage({ orders: [], nextCursor: null })).toEqual({ orders: [], nextCursor: null });
  });

  it("gives null, not a crash, for anything else", () => {
    // A host that over-runs its size cap passes a pointer string where the result should be.
    expect(parseOrdersPage("The result is too large; it was saved to a file.")).toBeNull();
    expect(parseOrdersPage(null)).toBeNull();
    expect(parseOrdersPage(undefined)).toBeNull();
    expect(parseOrdersPage({ orders: "x", nextCursor: null })).toBeNull();
    expect(parseOrdersPage({ orders: [row] })).toBeNull();
    expect(parseOrdersPage({ orders: [{ ...row, value: "1250.5" }], nextCursor: null })).toBeNull();
    expect(parseOrdersPage({ orders: [{ ...row, customer: undefined }], nextCursor: null })).toBeNull();
    expect(parseOrdersPage({ orders: [row, 7], nextCursor: null })).toBeNull();
  });
});

describe("filtersFrom", () => {
  it("keeps the search the model asked for and drops the cursor and anything unknown", () => {
    expect(filtersFrom({ customer: "Noor", from: "2026-03-01", limit: 10, cursor: "old", company: "other", product: 5 })).toEqual({
      customer: "Noor",
      from: "2026-03-01",
      limit: 10,
      product: 5,
    });
    expect(filtersFrom(undefined)).toEqual({});
  });
});
