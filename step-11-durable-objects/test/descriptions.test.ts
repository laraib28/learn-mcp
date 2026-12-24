import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../src/sales";
import { createUser, mcpAs, setupDatabase, tokenFor } from "./helpers";

// The model chooses a tool, and so a screen, from these descriptions alone. These tests cannot say
// the model chooses well (only trying prompts in Claude and ChatGPT can), but they stop the
// guidance from rotting: a renamed tool left behind, a screen tool that stops saying which screen
// it shows, or a description that grows past what a model reads closely.

type Tool = { name: string; description?: string };
let tools: Tool[] = [];
const description = (name: string) => tools.find((tool) => tool.name === name)?.description ?? "";

beforeAll(async () => {
  await setupDatabase();
  const token = await tokenFor(await createUser());
  tools = ((await mcpAs(token, "tools/list", {})).result as unknown as { tools: Tool[] }).tools;
});

describe("tool descriptions", () => {
  it("say which screen a tool shows", () => {
    expect(description("list_orders")).toMatch(/\btable\b/i);
    expect(description("get_sales_summary")).toMatch(/\bchart\b/i);
    expect(description("show_order_form")).toMatch(/\bform\b/i);
  });

  // Each tool that could be mistaken for another names the better one for the other job.
  it.each([
    ["list_orders", ["get_sales_summary"]],
    ["get_sales_summary", ["list_orders", "answer_business_question"]],
    ["show_order_form", ["create_order", "list_orders"]],
    ["create_order", ["show_order_form", "list_orders"]],
    ["answer_business_question", ["get_sales_summary", "list_orders"]],
    ["describe_schema", ["get_sales_summary", "list_orders", "answer_business_question"]],
  ])("%s points to the tool for the neighbouring job", (name, others) => {
    for (const other of others) expect(description(name), `${name} should mention ${other}`).toContain(other);
  });

  it("only name tools and questions that exist", () => {
    const known = new Set([...tools.map((tool) => tool.name), ...QUESTION_NAMES, ...COMPARISON_NAMES]);
    for (const tool of tools) {
      for (const word of tool.description?.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) {
        expect(known.has(word), `${tool.name} mentions "${word}", which is not a tool or a question`).toBe(true);
      }
    }
  });

  it("stay short enough to be read closely", () => {
    for (const tool of tools) expect((tool.description ?? "").length, tool.name).toBeLessThan(1600);
  });
});

// A client that does not load the skills still sees every description. So each description keeps what the
// tool does and the rules that must hold on every call (who may call it, what it overwrites, when to
// confirm, units). Procedures that span several tools live in the skills (skills/ and src/playbook.ts).
describe("what a description keeps even without a skill", () => {
  const ADMIN_TOOLS = ["update_company_settings", "update_company_playbook", "invite_member", "remove_member", "add_policy_document", "list_company_members"];

  it.each(ADMIN_TOOLS)("%s says it is for admins and what a member gets", (name) => {
    expect(description(name)).toMatch(/Admins only/);
    expect(description(name)).toContain("403 Forbidden");
  });

  it.each([
    ["update_company_settings", /overwrites/],
    ["update_company_playbook", /REPLACES[\s\S]*overwrites/],
    ["add_policy_document", /REPLACE/],
    ["remove_member", /cannot be undone[\s\S]*confirm the exact email/],
    ["invite_member", /sends NO email/],
  ])("%s says what it overwrites or removes, or what the user must do", (name, pattern) => {
    expect(description(name)).toMatch(pattern);
  });

  it("warns that create_order makes a NEW order each time, and what to check before a retry", () => {
    expect(description("create_order")).toMatch(/NEW order/);
    expect(description("create_order")).toContain("list_orders");
    expect(description("create_order")).toContain("show_order_form");
  });

  it.each(["answer_business_question", "list_orders", "get_sales_summary"])("%s gives the unit of an amount", (name) => {
    expect(description(name)).toContain("company's currency");
  });

  it("keeps the company out of every input, in the tools that read or write company data", () => {
    for (const name of ["search_sales_policy", "find_products", "add_policy_document", "list_company_members"]) {
      expect(description(name), name).toMatch(/takes no company argument/);
    }
  });
});

describe("procedures that span several tools are not in the descriptions", () => {
  // These were moved into the skills. If one comes back, a description is doing a skill's job.
  it.each([
    [/before giving figures/i, "check the settings before giving figures (monthly-sales-review, step 1)"],
    [/relative dates?/i, "turn a relative date into from and to (monthly-sales-review, step 1)"],
    [/offer a next step/i, "what to say after the orders table (monthly-sales-review, step 3)"],
    [/worth noticing/i, "what to say after a chart (monthly-sales-review, step 3)"],
    [/read the current lists/i, "read the playbook, then write the full list (company-playbook, Changing the playbook)"],
    [/Choose groupBy/i, "the groupBy choice, which the input schema already says"],
  ])("no description says %s", (pattern, _moved) => {
    for (const tool of tools) expect(tool.description ?? "", tool.name).not.toMatch(pattern);
  });
});
