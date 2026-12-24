import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createUser, setupDatabase, tokenFor } from "./helpers";
import { createServer } from "../src/server";
import { errorDetails } from "../src/log-error";

const PROTOCOL = "2026-07-28";

type RpcResult = {
  isError?: boolean;
  content?: { text: string }[];
  structuredContent?: unknown;
  tools?: { name: string; inputSchema?: { properties?: Record<string, unknown> }; outputSchema?: unknown; annotations?: Record<string, boolean> }[];
};

type RpcResponse = { id: number; result?: RpcResult; error?: { message: string } };

let nextRequestId = 1;

// Every /mcp request needs a token now, so these tests sign in as one user.
let bearer = "";
beforeAll(async () => {
  await setupDatabase();
  bearer = await tokenFor(await createUser());
});

// One self-contained request: no handshake and no session, as the 2026-07-28 spec works.
async function rpc(method: string, params: Record<string, unknown>, toolName?: string): Promise<RpcResult> {
  const id = nextRequestId++;
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real client always sends Host, and the handler rejects requests without it.
      host: "localhost",
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": method,
      ...(toolName ? { "mcp-name": toolName } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL,
          "io.modelcontextprotocol/clientInfo": { name: "sales-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  const body = await response.text();
  expect(response.status, body).toBe(200);

  // The server may answer with plain JSON or with a one-message event stream.
  const isStream = response.headers.get("content-type")?.includes("text/event-stream");
  const lastData = body.split("\n").filter((line) => line.startsWith("data:")).pop();
  const message = JSON.parse(isStream ? (lastData ?? "").slice("data:".length) : body) as RpcResponse;

  expect(message.id).toBe(id);
  expect(message.error).toBeUndefined();
  return message.result ?? {};
}

async function callTool(name: string, args: Record<string, unknown>) {
  const result = await rpc("tools/call", { name, arguments: args }, name);
  return {
    isError: result.isError ?? false,
    text: result.content?.[0]?.text ?? "",
    data: result.structuredContent,
  };
}

describe("what hosts and readers get", () => {
  it("says which tools write, and gives each an output schema", async () => {
    const { tools = [] } = await rpc("tools/list", {});
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        "add_policy_document", "add_to_draft", "answer_business_question", "clear_draft", "compare_designs", "create_order", "describe_schema", "find_products", "get_company_settings", "get_sales_summary", "invite_member",
        "list_company_members", "list_my_companies", "list_orders", "remove_member", "search_sales_policy", "show_order_form", "submit_draft", "update_company_playbook", "update_company_settings", "view_draft", "whoami",
      ],
    );
    for (const tool of tools) {
      // [readOnly, destructive, idempotent]. create_order and submit_draft add a new order, never
      // delete or overwrite, and twice makes two orders. add_to_draft adds to the draft, and twice
      // adds twice. The company tools and clear_draft overwrite or remove.
      const adding = ["create_order", "submit_draft", "add_to_draft"];
      const overwrites = ["update_company_settings", "update_company_playbook", "invite_member", "remove_member", "add_policy_document", "clear_draft"];
      const expected = adding.includes(tool.name) ? [false, false, false] : overwrites.includes(tool.name) ? [false, true, true] : [true, false, undefined];
      const { readOnlyHint, destructiveHint, idempotentHint } = tool.annotations ?? {};
      expect([readOnlyHint, destructiveHint, idempotentHint], tool.name).toEqual(expected);
      expect(tool.outputSchema, tool.name).toBeTruthy();
    }
  });

  it("takes no SQL, company or user from the model", async () => {
    const { tools = [] } = await rpc("tools/list", {});
    const inputs = Object.fromEntries(tools.map((tool) => [tool.name, Object.keys(tool.inputSchema?.properties ?? {}).sort()]));
    expect(inputs).toEqual({
      add_policy_document: ["content", "documentId"],
      add_to_draft: ["customer", "items"],
      answer_business_question: ["from", "limit", "question", "to"],
      clear_draft: [],
      compare_designs: ["question"],
      create_order: ["customer", "items", "orderDate"],
      describe_schema: [],
      find_products: ["limit", "query"],
      get_company_settings: [],
      get_sales_summary: ["from", "groupBy", "limit", "to"],
      invite_member: ["email", "role"],
      list_company_members: ["cursor", "limit"],
      list_my_companies: [],
      list_orders: ["cursor", "customer", "from", "limit", "product", "to"],
      remove_member: ["email"],
      search_sales_policy: ["question"],
      show_order_form: ["customer", "items"],
      submit_draft: [],
      update_company_playbook: ["productTerms", "salesTargets", "signOffSteps"],
      update_company_settings: ["currency", "fiscalYearStartMonth", "salesThreshold"],
      view_draft: [],
      whoami: [],
    });
  });

  it("offers ten named business questions", async () => {
    const { tools = [] } = await rpc("tools/list", {});
    const question = tools.find((tool) => tool.name === "answer_business_question")?.inputSchema?.properties?.question;
    expect((question as { enum: string[] }).enum).toHaveLength(10);
  });
});

describe("errors the model can act on", () => {
  it("says how to fix each kind of bad input", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["answer_business_question", { question: "select * from customers" }, "monthly_revenue"],
      ["answer_business_question", { question: "top_products", from: "2026-02-30" }, "YYYY-MM-DD"],
      ["answer_business_question", { question: "top_products", limit: 500 }, "1 to 100"],
      ["answer_business_question", { question: "top_products", from: "2026-03-01", to: "2026-02-01" }, "Swap the dates"],
      ["compare_designs", { question: "everything" }, "revenue_by_city"],
    ];
    for (const [name, args, advice] of cases) {
      const reply = await callTool(name, args);
      expect(reply.isError, reply.text).toBe(true);
      expect(reply.text).toContain(advice);
    }
  });

  it("hides the connection details when the database can't be reached", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["describe_schema", {}],
      ["answer_business_question", { question: "monthly_revenue" }],
      ["compare_designs", {}],
    ];
    for (const [name, args] of calls) {
      const reply = await callTool(name, args);
      expect(reply.isError, name).toBe(true);
      expect(reply.text).toContain("could not be read");
      expect(reply.text).not.toMatch(/never-log-this|127\.0\.0\.1|ECONN/);
    }
  });
});

describe("what a failure writes to the log", () => {
  it("names the cause and never the password, user or host", () => {
    const url = "postgresql://some_user:S3cretPassw0rd@db.example.test/neondb";
    const leaky = new Error(`connect to db.example.test:5432 as some_user with S3cretPassw0rd failed, see ${url}`);
    const logged = JSON.stringify(errorDetails(leaky, url));
    expect(logged).toContain("failed");
    expect(logged).not.toMatch(/S3cretPassw0rd|some_user|example.test|postgresql:/);

    expect(errorDetails(new TypeError("Invalid URL: S3cretPassw0rd"), "junk").reason).toBe("the connection string could not be read");
    const fromPostgres = Object.assign(new Error('password authentication failed for user "some_user"'), { name: "error", code: "28P01" });
    expect(errorDetails(fromPostgres, url)).toEqual({ name: "error", code: "28P01" });
  });
});

describe("the server factory", () => {
  it("builds a new McpServer on every call", () => {
    expect(createServer()).not.toBe(createServer());
  });
});

