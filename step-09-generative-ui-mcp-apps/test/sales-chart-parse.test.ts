import { describe, expect, it } from "vitest";
import { barPercent, parseSummary } from "../widgets/sales-chart/parse";

const base = { totalRevenue: 5000.5, totalOrders: 12, truncated: false };

describe("parseSummary", () => {
  it("reads each grouping's own columns", () => {
    expect(parseSummary({ ...base, groupBy: "month", rows: [{ month: "2026-03", revenue: 100, orders: 1 }] })?.bars).toEqual([
      { label: "2026-03", note: null, value: 100, count: "1 order" },
    ]);
    expect(parseSummary({ ...base, groupBy: "product", rows: [{ product: "Sugar 5kg", category: "Grocery", revenue: 80.5, units: 40 }] })?.bars).toEqual([
      { label: "Sugar 5kg", note: "Grocery", value: 80.5, count: "40 units" },
    ]);
    expect(parseSummary({ ...base, groupBy: "customer", rows: [{ customer: "Noor Traders", city: "Lahore", revenue: 9, orders: 3 }] })?.bars).toEqual([
      { label: "Noor Traders", note: "Lahore", value: 9, count: "3 orders" },
    ]);
  });

  it("gives null, not a crash, for anything else", () => {
    expect(parseSummary("The result is too large; saved to a file.")).toBeNull();
    expect(parseSummary(null)).toBeNull();
    expect(parseSummary({ ...base, groupBy: "city", rows: [] })).toBeNull();
    expect(parseSummary({ ...base, groupBy: "month", rows: "x" })).toBeNull();
    expect(parseSummary({ ...base, groupBy: "month", rows: [{ month: "2026-03", revenue: "100", orders: 1 }] })).toBeNull();
    // A product row sent under month: the column the chart needs is missing.
    expect(parseSummary({ ...base, groupBy: "month", rows: [{ product: "Sugar", revenue: 1, units: 1 }] })).toBeNull();
    expect(parseSummary({ groupBy: "month", rows: [] })).toBeNull();
  });
});

describe("barPercent", () => {
  it("scales to the longest bar and keeps a tiny figure visible", () => {
    expect(barPercent(50, 100)).toBe(50);
    expect(barPercent(100, 100)).toBe(100);
    expect(barPercent(0.01, 1000)).toBe(1);
    expect(barPercent(0, 100)).toBe(0);
    expect(barPercent(5, 0)).toBe(0);
    expect(barPercent(-5, 100)).toBe(0);
  });
});
