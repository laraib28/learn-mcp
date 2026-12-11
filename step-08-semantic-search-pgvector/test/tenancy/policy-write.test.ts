// add_policy_document: admins only, size limits, replacing a document in one transaction, and
// writing only to the signed-in company. Uses the test embedder, so no network.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { MAX_DOCUMENT_CHARS, MAX_RULE_CHARS, MAX_RULES, prepareDocument, replaceDocument } from "../../src/policy-write";
import { splitPolicy } from "../../src/policy-text";
import { testEmbed, TEST_MODEL } from "../../src/embeddings";
import { addMember, createUser, mcpAs, setupDatabase, tokenFor, toolAs, type ToolReply } from "../helpers";
import { COMPANY_A, COMPANY_B } from "./fixtures";

let adminA = "";
let memberA = "";
let adminB = "";

async function person(orgId: string, role: "admin" | "member"): Promise<string> {
  const user = await createUser();
  await addMember(user.userId, orgId, role);
  return tokenFor({ userId: user.userId, orgId });
}

beforeAll(async () => {
  await setupDatabase();
  for (const [id, name] of [[COMPANY_A, "Company A"], [COMPANY_B, "Company B"]]) {
    await env.DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)").bind(id, name, id, new Date().toISOString()).run();
  }
  adminA = await person(COMPANY_A, "admin");
  memberA = await person(COMPANY_A, "member");
  adminB = await person(COMPANY_B, "admin");
});

const DOC = "write-test";
const passagesOf = (company: string, documentId = DOC, connectionString?: string) =>
  forTenant(
    { orgId: company },
    (db) => db.query<{ line: number; content: string; embedding_model: string }>("select line, content, embedding_model from public.policy_passages where document_id = $1 order by line", [documentId]),
    { readOnly: true, connectionString },
  ).then((result) => result.rows);

// Leaves no passages behind. (The connector may not delete a document row, only its passages.)
afterAll(async () => {
  await forTenant({ orgId: COMPANY_A }, (db) => db.query("delete from public.policy_passages where document_id = $1", [DOC]));
  await forTenant({ orgId: COMPANY_B }, (db) => db.query("delete from public.policy_passages where document_id = $1", [DOC]), { connectionString: env.HYPERDRIVE_ENTERPRISE.connectionString });
});

const SHIPPING = "# Shipping policy\nOwner: Operations\n\n1. Orders placed before noon ship the same day.\n2. Free delivery applies to orders above Rs 20,000.\n3. Remote areas need two extra days.\n";

const add = (token: string, content: string, extra: Record<string, unknown> = {}, documentId = DOC) =>
  toolAs(token, "add_policy_document", { documentId, content, ...extra });

type Saved = { documentId: string; title: string; rules: number; lines: number[]; replaced: boolean; removed: number };

describe("who may add a document", () => {
  it("refuses a member with a 403 and a next step, and writes nothing", async () => {
    const reply = await add(memberA, SHIPPING);
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("403 Forbidden");
    expect(reply.text).toMatch(/ask an admin/);
    expect(await passagesOf(COMPANY_A)).toEqual([]);
  });

  it("refuses a token that is not a member of any company", async () => {
    const outsider = await createUser();
    const token = await tokenFor({ userId: outsider.userId, orgId: COMPANY_A });
    const message = await mcpAs(token, "tools/call", { name: "add_policy_document", arguments: { documentId: DOC, content: SHIPPING } }, "add_policy_document");
    expect(message.result).toBeUndefined();
    expect(message.error?.message).toContain("no longer a member");
    expect(await passagesOf(COMPANY_A)).toEqual([]);
  });
});

describe("adding and replacing", () => {
  it("adds a new document: one passage per rule, with its line, and search finds it at once", async () => {
    const reply = await add(adminA, SHIPPING);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.data).toEqual({ documentId: DOC, title: "Shipping policy", rules: 3, lines: [4, 5, 6], replaced: false, removed: 0 } satisfies Saved);
    expect(reply.text).toContain("This is a new document");

    const rows = await passagesOf(COMPANY_A);
    expect(rows.map((r) => r.line)).toEqual([4, 5, 6]);
    expect(rows.map((r) => r.embedding_model)).toEqual([TEST_MODEL, TEST_MODEL, TEST_MODEL]);

    // The same search tool cites it.
    const found = (await toolAs(adminA, "search_sales_policy", { question: "When do orders placed in the morning ship?" })).data as { passages: { document: string; line: number }[] };
    expect(found.passages[0]).toMatchObject({ document: DOC, line: 4 });
  });

  it("replaces the previous version completely, and says so", async () => {
    const reply = await add(adminA, "# Shipping policy v2\n\n1. Orders ship within two days.\n2. Delivery is free everywhere.\n");
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.data).toMatchObject({ title: "Shipping policy v2", rules: 2, lines: [3, 4], replaced: true, removed: 3 });
    expect(reply.text).toContain("Replaced the previous version, which had 3 rules");
    // Only the new version is left: no rule of the old one survives, not even at a line it shares.
    expect((await passagesOf(COMPANY_A)).map((r) => [r.line, r.content])).toEqual([
      [3, "Orders ship within two days."],
      [4, "Delivery is free everywhere."],
    ]);
  });

  it("is idempotent: sending the same document again leaves the same passages", async () => {
    await add(adminA, SHIPPING);
    const first = await passagesOf(COMPANY_A);
    const again = await add(adminA, SHIPPING);
    expect(again.data).toMatchObject({ replaced: true, removed: 3, rules: 3 });
    expect(await passagesOf(COMPANY_A)).toEqual(first);
  });

  it("writes only to the signed-in company, whatever the arguments name", async () => {
    const reply = await add(adminA, SHIPPING, { org_id: COMPANY_B, orgId: COMPANY_B, companyId: COMPANY_B });
    expect(reply.isError, reply.text).toBe(false);
    expect((await passagesOf(COMPANY_A)).length).toBe(3);
    expect(await passagesOf(COMPANY_B, DOC, env.HYPERDRIVE_ENTERPRISE.connectionString)).toEqual([]);
    expect(await passagesOf(COMPANY_B)).toEqual([]);
  });

  it("keeps the same document name separate in each company, each in its own database", async () => {
    await add(adminB, "# Their shipping\n\n1. Everything ships on Monday.\n");
    expect((await passagesOf(COMPANY_B, DOC, env.HYPERDRIVE_ENTERPRISE.connectionString)).map((r) => r.content)).toEqual(["Everything ships on Monday."]);
    // A's version is untouched, and A's search never shows B's rule.
    expect((await passagesOf(COMPANY_A)).map((r) => r.content)).toContain("Orders placed before noon ship the same day.");
    const reply = await toolAs(adminA, "search_sales_policy", { question: "Everything ships on Monday" });
    expect(JSON.stringify(reply.data)).not.toContain("Monday");
  });
});

describe("one transaction", () => {
  it("keeps the old version exactly as it was when the new one can't be written", async () => {
    await add(adminA, SHIPPING);
    const before = await passagesOf(COMPANY_A);
    // The second vector is the wrong length, which fails inside the transaction, after the old
    // passages were deleted and the first new one inserted.
    const doc = splitPolicy("# Broken\n\n1. First rule.\n2. Second rule.\n");
    const tenant = { orgId: COMPANY_A, placement: async () => ({ tier: "shared" as const, binding: "HYPERDRIVE" }) };
    await expect(replaceDocument(tenant, DOC, doc, [testEmbed("First rule."), [1, 2, 3]], TEST_MODEL)).rejects.toThrow(/expected 1024/);
    expect(await passagesOf(COMPANY_A)).toEqual(before);
    const title = await forTenant({ orgId: COMPANY_A }, (db) => db.query<{ title: string }>("select title from public.policy_documents where document_id = $1", [DOC]), { readOnly: true });
    expect(title.rows).toEqual([{ title: "Shipping policy" }]);
  });
});

describe("documents that are too large or malformed", () => {
  const rule = (n: number, text = "A short rule.") => `${n}. ${text}`;

  it("refuses a document over the size limit, naming the limit and what to do, and saves nothing", async () => {
    const reply = await add(adminA, `# Big\n\n${rule(1, "x".repeat(MAX_DOCUMENT_CHARS))}`);
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/too large/);
    expect(reply.text).toContain("20,000");
    expect(reply.text).toMatch(/Split it into several documents/);
    expect(await passagesOf(COMPANY_A, DOC)).toHaveLength(3); // the earlier version is still there
  });

  it("refuses more rules than the limit", async () => {
    const many = `# Many\n\n${Array.from({ length: MAX_RULES + 1 }, (_, i) => rule(i + 1)).join("\n")}`;
    expect(many.length).toBeLessThan(MAX_DOCUMENT_CHARS);
    const reply = await add(adminA, many);
    expect(reply).toMatchObject({ isError: true });
    expect(reply.text).toContain(`${MAX_RULES + 1} rules; the limit is ${MAX_RULES}`);
  });

  it("refuses a rule that is too long, naming its line", async () => {
    const reply = await add(adminA, `# Long\n\n${rule(1)}\n${rule(2, "y".repeat(MAX_RULE_CHARS + 1))}`);
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/rule on line 4 is 1,001 characters; the limit is 1,000/);
  });

  it.each([
    ["no title", "1. A rule.", /title/],
    ["no numbered rules", "# Title\n\nJust some prose.\n", /No numbered rules/],
    ["rules out of order", "# Title\n\n2. B.\n1. A.\n", /out of order/],
    ["prose no rule owns", "# Title\n\n1. A.\n\nStray paragraph.\n", /not part of a numbered rule/],
  ])("refuses %s, with a message that says how to fix it", async (_name, content, message) => {
    const reply = await add(adminA, content);
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(message);
    expect(reply.text).toContain("Nothing was saved");
  });

  it.each(["", "Bad Id!", "../escape", "UPPER", "x".repeat(61)])("refuses the document name %j", async (documentId) => {
    const reply: ToolReply = await add(adminA, SHIPPING, {}, documentId);
    expect(reply.isError).toBe(true);
  });

  it("checks the limits before embedding anything", () => {
    expect(() => prepareDocument("x".repeat(MAX_DOCUMENT_CHARS + 1))).toThrow(/too large|characters; the limit/);
  });
});
