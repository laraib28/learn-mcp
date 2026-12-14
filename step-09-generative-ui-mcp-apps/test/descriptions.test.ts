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
