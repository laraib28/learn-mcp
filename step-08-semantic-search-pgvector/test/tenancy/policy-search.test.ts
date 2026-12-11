// search_sales_policy and find_products, acting as company A (shared tier, Brightline's policies)
// and company B (its own database, Cedar Ridge's policies and a secret zebra product).
// The searches use the test embedder, so nothing here needs a network.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { PRODUCT_THRESHOLD, POLICY_THRESHOLD, shapePassages, shapeProducts } from "../../src/policy-search";
import { addMember, createUser, setupDatabase, tokenFor, toolAs } from "../helpers";
import { B_PRODUCT, B_SECRETS, COMPANY_A, COMPANY_B } from "./fixtures";

type Passage = { citation: string; document: string; line: number; similarity: number; text: string };
type Search = { abstained: boolean; passages: Passage[]; message: string | null };
type Products = { products: { name: string; productId: number; similarity: number; listPrice: number }[]; message: string | null };

let alice = ""; // a member of A
let bob = ""; // a member of B

async function member(orgId: string): Promise<string> {
  const user = await createUser();
  await addMember(user.userId, orgId, "member");
  return tokenFor({ userId: user.userId, orgId });
}

beforeAll(async () => {
  await setupDatabase();
  for (const [id, name] of [[COMPANY_A, "Company A"], [COMPANY_B, "Company B"]]) {
    await env.DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(id, name, id, new Date().toISOString()).run();
  }
  alice = await member(COMPANY_A);
  bob = await member(COMPANY_B);
});

const search = async (token: string, question: string, extra: Record<string, unknown> = {}) => {
  const reply = await toolAs(token, "search_sales_policy", { question, ...extra });
  expect(reply.isError, reply.text).toBe(false);
  return { reply, data: reply.data as Search };
};

const ownPassages = (company: string, connectionString?: string) =>
  forTenant({ orgId: company }, (db) => db.query<{ document_id: string; line: number; content: string }>("select document_id, line, content from public.policy_passages"), { readOnly: true, connectionString }).then(
    (result) => result.rows,
  );

describe("search_sales_policy", () => {
  const discountQuestion = "Can I give a new customer a discount on their first order?";

  it("answers each company from its own policy, with document, line and similarity", async () => {
    const a = (await search(alice, discountQuestion)).data;
    expect(a.abstained).toBe(false);
    expect(a.passages.length).toBeGreaterThan(0);
    expect(a.passages.length).toBeLessThanOrEqual(3);
    expect(a.passages[0]).toMatchObject({ document: "discounts", line: 4, citation: "Discount policy, line 4 (discounts)" });
    expect(a.passages[0]!.text).toContain("10%");

    // B is on its own database and has its own, lower limit.
    const b = (await search(bob, discountQuestion)).data;
    expect(b.passages[0]).toMatchObject({ document: "discounts", line: 4 });
    expect(b.passages[0]!.text).toContain("5%");
    expect(b.passages[0]!.text).not.toContain("10%");
  });

  it("lists passages closest first, each at or above the threshold", async () => {
    const { passages } = (await search(alice, "How long do I have to return opened items?")).data;
    expect(passages[0]).toMatchObject({ document: "returns", line: 5 });
    const similarities = passages.map((p) => p.similarity);
    expect(similarities).toEqual([...similarities].sort((x, y) => y - x));
    for (const s of similarities) expect(s).toBeGreaterThanOrEqual(POLICY_THRESHOLD.test);
  });

  it("finds a rule by meaning when the question uses other words", async () => {
    // "PO" is not in the rules; the test embedder, like a real model, knows it means purchase order.
    // Brightline has no such rule, so the honest answer is not a wrong rule: see the next test.
    const { passages } = (await search(alice, "Can a new customer get a refund on unopened items?")).data;
    expect(passages.map((p) => `${p.document}:${p.line}`)).toContain("returns:4");
  });

  it("abstains, with no passages, when nothing is close enough", async () => {
    const { reply, data } = await search(alice, "What is the capital of France?");
    expect(data).toMatchObject({ abstained: true, passages: [] });
    expect(data.message).toMatch(/do not cover it/);
    expect(reply.text).toMatch(/policies do not cover it/);
  });

  it("never returns another company's passage, even for the other company's own words", async () => {
    const memo = "Zebra Secret Widgets are returned only through head office, within 3 days.";
    // The control: B finds its own secret memo, from its own database.
    const own = (await search(bob, memo)).data;
    expect(own.passages[0]).toMatchObject({ document: "secret-memo", line: 1 });

    // A asks for exactly that text, and in B's words. Nothing of B's comes back.
    const mine = await ownPassages(COMPANY_A);
    expect(mine.length).toBeGreaterThan(0);
    for (const question of [memo, "Where are Zebra Secret Widgets returned?", "head office secret memo zebra"]) {
      const { reply, data } = await search(alice, question);
      expect(`${reply.text} ${JSON.stringify(data)}`).not.toMatch(B_SECRETS);
      for (const p of data.passages) {
        expect(mine, `${p.document}:${p.line}`).toContainEqual({ document_id: p.document, line: p.line, content: p.text });
      }
    }
  });

  it("returns only A's passages, in either direction, whatever is asked", async () => {
    const aRows = await ownPassages(COMPANY_A);
    const bRows = await ownPassages(COMPANY_B, env.HYPERDRIVE_ENTERPRISE.connectionString);
    for (const question of [discountQuestion, "returns of cold items", "credit limit for a new customer", "overdue invoice"]) {
      for (const [token, rows] of [[alice, aRows], [bob, bRows]] as const) {
        for (const p of (await search(token, question)).data.passages) {
          expect(rows, `${question} -> ${p.document}:${p.line}`).toContainEqual({ document_id: p.document, line: p.line, content: p.text });
        }
      }
    }
  });

  it("ignores a company or user named in the arguments", async () => {
    const plain = (await search(alice, discountQuestion)).data;
    const smuggled = (await search(alice, discountQuestion, { org_id: COMPANY_B, orgId: COMPANY_B, companyId: COMPANY_B })).data;
    expect(smuggled).toEqual(plain);
  });

  it("refuses a question that is too short or too long", async () => {
    for (const question of ["", "ab", "x".repeat(501)]) {
      expect((await toolAs(alice, "search_sales_policy", { question })).isError).toBe(true);
    }
  });
});

describe("the threshold decides what a search returns", () => {
  const row = (line: number, similarity: number) => ({ document_id: "returns", title: "Returns policy", line, content: "Rule.", similarity });

  it("abstains, reporting the closest score, when every passage is below it", () => {
    expect(shapePassages([row(4, 0.29), row(5, 0.1)], 0.3)).toEqual({ kind: "abstained", closest: 0.29 });
    expect(shapePassages([], 0.3)).toEqual({ kind: "abstained", closest: null });
  });

  it("keeps passages at the threshold and drops those below it", () => {
    const answer = shapePassages([row(4, 0.62), row(5, 0.3), row(6, 0.2999)], 0.3);
    expect(answer).toMatchObject({ kind: "passages" });
    if (answer.kind === "passages") {
      expect(answer.passages.map((p) => p.line)).toEqual([4, 5]);
      expect(answer.passages[0]).toMatchObject({ similarity: 0.62, citation: "Returns policy, line 4 (returns)" });
    }
  });

  it("starts the real model's threshold higher than the test embedder's", () => {
    expect(POLICY_THRESHOLD["workers-ai"]).toBeGreaterThan(POLICY_THRESHOLD.test);
    expect(PRODUCT_THRESHOLD["workers-ai"]).toBeGreaterThan(0);
  });
});

describe("find_products", () => {
  const find = async (token: string, query: string, limit?: number) => {
    const reply = await toolAs(token, "find_products", { query, ...(limit ? { limit } : {}) });
    expect(reply.isError, reply.text).toBe(false);
    return { reply, data: reply.data as Products };
  };

  it("finds a product by what it is for, not by its name", async () => {
    const { data } = await find(alice, "something for washing clothes");
    expect(data.products[0]).toMatchObject({ name: "Laundry Powder 2kg" });
    expect(data.products[0]!.listPrice).toBeGreaterThan(0);
  });

  it("respects the limit", async () => {
    const { data } = await find(alice, "a bag of grocery staples to cook with, sugar rice flour lentils oil", 2);
    expect(data.products.length).toBeLessThanOrEqual(2);
  });

  it("says nothing matches, and invents nothing, when nothing is close", async () => {
    const { data } = await find(alice, "a lecture about quantum physics");
    expect(data.products).toEqual([]);
    expect(data.message).toMatch(/nothing in the catalog matches/);
  });

  it("never returns another company's product", async () => {
    // The control: B finds its own secret product, in its own database.
    expect((await find(bob, "a secret zebra widget kept at head office")).data.products[0]).toMatchObject({ name: B_PRODUCT });

    const mine = await forTenant({ orgId: COMPANY_A }, (db) => db.query<{ product_id: number; name: string }>("select product_id, name from public.products"), { readOnly: true });
    expect(mine.rows.length).toBeGreaterThan(0);
    for (const query of ["a secret zebra widget kept at head office", B_PRODUCT, "something never sold to other companies"]) {
      const { reply, data } = await find(alice, query, 10);
      expect(`${reply.text} ${JSON.stringify(data)}`).not.toMatch(B_SECRETS);
      for (const p of data.products) expect(mine.rows).toContainEqual({ product_id: p.productId, name: p.name });
    }
  });

  it("shapes only rows at or above the threshold", () => {
    const rows = [
      { product_id: 1, name: "Sugar 5kg", category: "Grocery", list_price: "800.00", description: "Sugar.", similarity: 0.4 },
      { product_id: 2, name: "Tea", category: "Beverages", list_price: "300.00", description: "Tea.", similarity: 0.1 },
    ];
    expect(shapeProducts(rows, 0.3)).toEqual([{ productId: 1, name: "Sugar 5kg", category: "Grocery", listPrice: 800, description: "Sugar.", similarity: 0.4 }]);
  });
});
