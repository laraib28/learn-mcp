import { describe, expect, it } from "vitest";
import { splitPolicy } from "../src/policy-text";

const files = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("splitPolicy", () => {
  it("makes one passage per numbered rule, with the line it starts on", () => {
    const doc = splitPolicy("# Returns policy\nOwner: Sales manager\n\n1. Unopened items can be returned.\n2. Opened items\n   only if faulty.\n\n3. Cold items cannot.\n");
    expect(doc.title).toBe("Returns policy");
    expect(doc.rules).toEqual([
      { number: 1, line: 4, text: "Unopened items can be returned." },
      { number: 2, line: 5, text: "Opened items only if faulty." },
      { number: 3, line: 8, text: "Cold items cannot." },
    ]);
  });

  it("gives the same lines for Windows line endings", () => {
    const text = "# T\r\nOwner: X\r\n\r\n1. One.\r\n2. Two.\r\n";
    expect(splitPolicy(text)).toEqual(splitPolicy(text.replaceAll("\r\n", "\n")));
  });

  it.each([
    ["no title", "1. One.", /title/],
    ["no rules", "# T\nOwner: X\n", /No numbered rules/],
    ["rules out of order", "# T\n\n2. Two.\n1. One.\n", /out of order/],
    ["prose no rule owns", "# T\n\n1. One.\n\nA stray paragraph.\n", /Line 5 is not part of a numbered rule/],
  ])("refuses a document with %s", (_name, text, message) => {
    expect(() => splitPolicy(text)).toThrow(message);
  });
});

describe("the sample policies", () => {
  const byCompany = (company: string) => Object.entries(files).filter(([path]) => path.includes(`/${company}/`));

  it.each(["brightline", "cedar-ridge"])("%s has discounts, returns and credit terms, five numbered rules each", (company) => {
    const documents = byCompany(company);
    expect(documents.map(([path]) => path.split("/").at(-1)).sort()).toEqual(["credit-terms.md", "discounts.md", "returns.md"]);
    for (const [path, source] of documents) {
      const { rules } = splitPolicy(source);
      expect(rules.map((r) => r.number), path).toEqual([1, 2, 3, 4, 5]);
      expect(rules.map((r) => r.line), path).toEqual([4, 5, 6, 7, 8]);
      for (const rule of rules) expect(rule.text.length, path).toBeLessThan(200);
    }
  });

  it("gives one company a lower discount limit than the other", () => {
    const limit = (company: string) => {
      const [, source] = byCompany(company).find(([path]) => path.endsWith("/discounts.md"))!;
      return Number(/up to (\d+)% off/.exec(splitPolicy(source).rules[0]!.text)![1]);
    };
    expect(limit("cedar-ridge")).toBeLessThan(limit("brightline"));
  });
});
