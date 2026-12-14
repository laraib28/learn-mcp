import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createUser, HOST, mcpAs, ORIGIN, setupDatabase, tokenFor } from "./helpers";

const MIME = "text/html;profile=mcp-app";
const URI = {
  "orders-table": "ui://stockroom/orders-table.html",
  "sales-chart": "ui://stockroom/sales-chart.html",
  "order-form": "ui://stockroom/order-form.html",
} as const;

type Tool = { name: string; outputSchema?: unknown; _meta?: { ui?: { resourceUri?: string; visibility?: string[] }; [key: string]: unknown } };
type Resource = { uri: string; mimeType?: string };
type Content = { uri: string; mimeType?: string; text?: string };

let token = "";
beforeAll(async () => {
  await setupDatabase();
  token = await tokenFor(await createUser());
});

async function listTools(): Promise<Tool[]> {
  return ((await mcpAs(token, "tools/list", {})).result as unknown as { tools: Tool[] }).tools;
}

async function readPage(uri: string): Promise<Content | undefined> {
  const read = await mcpAs(token, "resources/read", { uri }, uri);
  return (read.result as unknown as { contents: Content[] }).contents[0];
}

describe("which tool shows which widget", () => {
  it("links exactly these tools to their widgets", async () => {
    const linked = Object.fromEntries((await listTools()).filter((tool) => tool._meta?.ui?.resourceUri).map((tool) => [tool.name, tool._meta?.ui?.resourceUri]));
    expect(linked).toEqual({
      list_orders: URI["orders-table"],
      get_sales_summary: URI["sales-chart"],
      show_order_form: URI["order-form"],
    });
  });

  it("fills in the older flat key too, and keeps typed output for hosts with no screens", async () => {
    const tools = await listTools();
    for (const [name, uri] of [["list_orders", URI["orders-table"]], ["get_sales_summary", URI["sales-chart"]], ["show_order_form", URI["order-form"]]] as const) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta?.["ui/resourceUri"], name).toBe(uri);
      expect(tool?.outputSchema, name).toBeTruthy();
    }
  });

  it("leaves create_order callable by the order form, and not tied to a screen of its own", async () => {
    const createOrder = (await listTools()).find((tool) => tool.name === "create_order");
    expect(createOrder?._meta?.ui?.resourceUri).toBeUndefined();
    // The form calls it through the host, so it must not be hidden from "app" callers.
    const visibility = createOrder?._meta?.ui?.visibility;
    expect(visibility === undefined || visibility.includes("app")).toBe(true);
  });
});

describe("the widget pages", () => {
  it("are listed and read as MCP App pages", async () => {
    const listed = await mcpAs(token, "resources/list", {});
    const resources = (listed.result as unknown as { resources: Resource[] }).resources;
    for (const uri of Object.values(URI)) {
      expect(resources.find((resource) => resource.uri === uri)?.mimeType, uri).toBe(MIME);
      const content = await readPage(uri);
      expect(content?.uri).toBe(uri);
      expect(content?.mimeType).toBe(MIME);
      expect(content?.text).toMatch(/^<!doctype html>/i);
    }
  });

  it("are each one self-contained page that loads nothing from another address", async () => {
    for (const uri of Object.values(URI)) {
      const html = (await readPage(uri))?.text ?? "";
      // The sandboxed frame blocks other addresses, so a script, style or image from one would leave it blank.
      expect(html, uri).not.toMatch(/<(?:script|link|img|iframe)\b[^>]*\b(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i);
      expect(html, uri).toMatch(/<script\b[^>]*>/i);
      // Hosts slow down or refuse very large pages. Each should stay under a megabyte.
      expect(new TextEncoder().encode(html).length, uri).toBeLessThan(1_000_000);
    }
  });

  it("use only the standard MCP Apps keys, so they work in Claude and ChatGPT alike", async () => {
    const listed = await mcpAs(token, "resources/list", {});
    const tools = await mcpAs(token, "tools/list", {});
    const wire = JSON.stringify([listed.result, tools.result]);
    expect(wire).not.toMatch(/openai\/|anthropic\/|window\.openai/);
    // And the widget code itself never reaches for a client-specific global.
    for (const uri of Object.values(URI)) expect((await readPage(uri))?.text ?? "", uri).not.toContain("window.openai");
  });

  it("are not served without a token", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        host: HOST,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "resources/read",
        // The 2026-07-28 spec makes a client name what it reads in a header too, and the server checks it matches the body.
        "mcp-name": URI["order-form"],
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: URI["order-form"] } }),
    });
    expect(response.status).toBe(401);
  });
});
