import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createUser, HOST, mcpAs, ORIGIN, setupDatabase, tokenFor } from "./helpers";

// Skills over MCP, as a client sees it: skills/list, skills/get and resources/read, with the checks
// a client makes before it loads a skill. The SDK's extension does the serving. These tests pin what
// we decide: which skills exist, that every caller gets them, how they may be cached, and that the
// skill and the tools it names stay in step.

const URI = "skill://monthly-sales-review/SKILL.md";
const REFERENCE_URI = "skill://monthly-sales-review/references/summary-template.md";

type SkillResource = { uri: string; digest: string; size: number };
type Skill = { uri: string; frontmatter: { name: string; description: string; [key: string]: unknown }; resources: SkillResource[] | "dynamic" };
type Cacheable = { resultType: string; ttlMs: number; cacheScope: string };
type ListResult = Cacheable & { skills: Skill[] };
type GetResult = Cacheable & { skill: Skill };
type ReadResult = Cacheable & { contents: { uri: string; mimeType?: string; text?: string }[] };

let aliceToken = "";
let bobToken = "";
beforeAll(async () => {
  await setupDatabase();
  // Two users, each in their own company.
  aliceToken = await tokenFor(await createUser());
  bobToken = await tokenFor(await createUser());
});

async function call<T>(token: string, method: string, params: Record<string, unknown>, name?: string) {
  const message = await mcpAs(token, method, params, name);
  return { result: message.result as unknown as T, error: message.error };
}

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return "sha256:" + [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function theSkill(): Promise<Skill> {
  const { result } = await call<ListResult>(aliceToken, "skills/list", {});
  const skill = result.skills.find((entry) => entry.uri === URI);
  expect(skill, "monthly-sales-review is listed").toBeDefined();
  return skill!;
}

describe("skills/list and skills/get", () => {
  it("declares the extension and the resources capability", async () => {
    const { result } = await call<{ capabilities: { resources?: unknown; extensions?: Record<string, unknown> } }>(aliceToken, "server/discover", {});
    expect(result.capabilities.resources).toBeDefined();
    expect(result.capabilities.extensions?.["io.modelcontextprotocol/skills"]).toBeDefined();
  });

  // These tests have no database, so the company playbook is left out of the list and the shared skill
  // still comes back (the spec allows a partial list). The playbook is tested in test/tenancy/playbook-skill.test.ts.
  it("lists the skill with its frontmatter and a complete manifest", async () => {
    const { result } = await call<ListResult>(aliceToken, "skills/list", {});
    expect(result.resultType).toBe("complete");
    expect(result.skills.map((skill) => skill.uri)).toEqual([URI]);

    const skill = result.skills[0]!;
    expect(skill.frontmatter.name).toBe("monthly-sales-review");
    expect(skill.frontmatter.description).toMatch(/monthly/i);
    expect(skill.resources).not.toBe("dynamic");
    expect((skill.resources as SkillResource[]).map((file) => file.uri).sort()).toEqual([URI, REFERENCE_URI]);
  });

  it("answers skills/get with the same entry, and refuses a skill it does not serve", async () => {
    const listed = await theSkill();
    const { result } = await call<GetResult>(aliceToken, "skills/get", { uri: URI });
    expect(result.skill).toEqual(listed);

    const unknown = await call(aliceToken, "skills/get", { uri: "skill://not-a-skill/SKILL.md" });
    expect(unknown.error?.code).toBe(-32602);
  });
});

describe("reading the files", () => {
  it("serves every file in the manifest with the digest and size it advertises", async () => {
    const skill = await theSkill();
    for (const file of skill.resources as SkillResource[]) {
      const { result } = await call<ReadResult>(aliceToken, "resources/read", { uri: file.uri }, file.uri);
      const text = result.contents[0]?.text ?? "";
      expect(await sha256(text), file.uri).toBe(file.digest);
      expect(new TextEncoder().encode(text).length, file.uri).toBe(file.size);
    }
  });

  it("serves a SKILL.md whose frontmatter is the one listed, and whose reference is in the manifest", async () => {
    const skill = await theSkill();
    const { result } = await call<ReadResult>(aliceToken, "resources/read", { uri: URI }, URI);
    const text = result.contents[0]!.text!;
    expect(text.startsWith("---\n")).toBe(true);
    expect(text).toContain(`name: ${skill.frontmatter.name}`);
    // The relative link in SKILL.md resolves to a file the manifest lists, so a client can read it.
    expect(text).toContain("references/summary-template.md");
    expect((skill.resources as SkillResource[]).map((file) => file.uri)).toContain(REFERENCE_URI);
  });

  it("refuses to read a file that is not in the skill", async () => {
    const missing = "skill://monthly-sales-review/references/not-here.md";
    const { error } = await call(aliceToken, "resources/read", { uri: missing }, missing);
    expect(error).toBeDefined();
  });
});

describe("who may see it, and how it may be cached", () => {
  it("gives every signed-in caller the same skill, whichever company they chose", async () => {
    const alice = await call<ListResult>(aliceToken, "skills/list", {});
    const bob = await call<ListResult>(bobToken, "skills/list", {});
    expect(bob.result.skills).toEqual(alice.result.skills);
  });

  it("refuses a caller who is not signed in", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        host: HOST,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "skills/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "skills/list", params: {} }),
    });
    expect(response.status).toBe(401);
  });

  it("marks every skills answer private, with a short lifetime", async () => {
    const list = await call<ListResult>(aliceToken, "skills/list", {});
    const get = await call<GetResult>(aliceToken, "skills/get", { uri: URI });
    const read = await call<ReadResult>(aliceToken, "resources/read", { uri: URI }, URI);
    for (const answer of [list.result, get.result, read.result]) {
      expect(answer.cacheScope).toBe("private");
      expect(answer.ttlMs).toBeGreaterThan(0);
      expect(answer.ttlMs).toBeLessThanOrEqual(10 * 60 * 1000);
    }
  });
});

describe("the skill and the tools it names", () => {
  it("names a question and a result field that answer_business_question really has", async () => {
    const { result } = await call<{ tools: { name: string; inputSchema: { properties: Record<string, { enum?: string[] }> }; outputSchema?: { properties?: Record<string, unknown> } }[] }>(aliceToken, "tools/list", {});
    const ask = result.tools.find((tool) => tool.name === "answer_business_question")!;
    const { result: read } = await call<ReadResult>(aliceToken, "resources/read", { uri: URI }, URI);
    const text = read.contents[0]!.text!;
    const questions = [...text.matchAll(/question: "([a-z_]+)"/g)].map((match) => match[1]!);
    expect(questions.length).toBeGreaterThan(0);
    for (const question of questions) expect(ask.inputSchema.properties.question?.enum, question).toContain(question);
    // The skill tells the model to read salesOnRecord, so the result must still have it.
    expect(text).toContain("salesOnRecord");
    expect(Object.keys(ask.outputSchema?.properties ?? {})).toContain("salesOnRecord");
  });

  it("names only tools this server has, so a renamed tool breaks a test and not a user", async () => {
    const { result } = await call<{ tools: { name: string }[] }>(aliceToken, "tools/list", {});
    const tools = new Set(result.tools.map((tool) => tool.name));

    const skill = await theSkill();
    for (const file of skill.resources as SkillResource[]) {
      const { result: read } = await call<ReadResult>(aliceToken, "resources/read", { uri: file.uri }, file.uri);
      const text = read.contents[0]!.text!;
      // A tool name is written in backticks, in snake_case, as in `get_sales_summary`.
      const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]!);
      for (const name of named) {
        // Words such as `groupBy` have no underscore. Anything with one in backticks is a tool
        // here, except the argument names the skill spells out.
        if (["from", "to", "limit"].includes(name)) continue;
        expect(tools.has(name), `${file.uri} names ${name}, which is not a tool`).toBe(true);
      }
    }
  });

  it("uses only group names, dates and limits the tools accept", async () => {
    const { result } = await call<{ tools: { name: string; inputSchema: { properties: Record<string, { enum?: string[]; maximum?: number }> } }[] }>(aliceToken, "tools/list", {});
    const summary = result.tools.find((tool) => tool.name === "get_sales_summary")!;
    const orders = result.tools.find((tool) => tool.name === "list_orders")!;

    const { result: read } = await call<ReadResult>(aliceToken, "resources/read", { uri: URI }, URI);
    const text = read.contents[0]!.text!;
    for (const group of [...text.matchAll(/groupBy: "([a-z]+)"/g)].map((match) => match[1]!)) {
      expect(summary.inputSchema.properties.groupBy?.enum, group).toContain(group);
    }
    for (const [, limit] of text.matchAll(/`limit: (\d+)`/g)) {
      expect(Number(limit)).toBeLessThanOrEqual(Math.max(summary.inputSchema.properties.limit?.maximum ?? 0, orders.inputSchema.properties.limit?.maximum ?? 0));
    }
  });
});
