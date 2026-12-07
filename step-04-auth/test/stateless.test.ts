import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { noteKey } from "../src/notes";
import { createUser, setupDatabase, tokenFor } from "./helpers";
import { createServer } from "../src/server";

const PROTOCOL = "2026-07-28";

type RpcResult = {
  isError?: boolean;
  content?: { text: string }[];
  structuredContent?: unknown;
  tools?: { name: string; outputSchema?: unknown; annotations?: Record<string, boolean> }[];
};

type RpcResponse = { id: number; result?: RpcResult; error?: { message: string } };

let nextRequestId = 1;

// Every /mcp request needs a token now, so these tests sign in as one user.
let bearer = "";
let signedIn = { userId: "", orgId: "" };
beforeAll(async () => {
  await setupDatabase();
  signedIn = await createUser();
  bearer = await tokenFor(signedIn);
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
          "io.modelcontextprotocol/clientInfo": { name: "notes-test", version: "1.0.0" },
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

async function callForJson<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await callTool(name, args);
  expect(result.isError, result.text).toBe(false);
  return result.data as T;
}

type Created = { id: string; title: string; category: string };
type Listed = { notes: { id: string; title: string; body?: string }[]; nextCursor: string | null };

describe("the notes tools", () => {
  it("creates, lists, reads and deletes a note across separate requests", async () => {
    const created = await callForJson<Created>("create_note", {
      title: "Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
    });
    expect(created.category).toBe("general");

    const listed = await callForJson<Listed>("list_notes", {});
    const summary = listed.notes.find((note) => note.id === created.id);
    expect(summary?.title).toBe("Ali at Karachi Foods");
    expect(summary?.body).toBeUndefined();

    const read = await callForJson<{ body: string }>("get_note", { id: created.id });
    expect(read.body).toBe("Wants a price list on Friday.");

    await callForJson("delete_note", { id: created.id });
    const gone = await callTool("get_note", { id: created.id });
    expect(gone.isError).toBe(true);
    expect(gone.text).toContain("list_notes");
  });

  it("keeps 20 concurrent creates apart", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Customer-${i + 1}`);
    const created = await Promise.all(titles.map((title) => callForJson<Created>("create_note", { title, body: title })));

    expect(created.map((note) => note.title)).toEqual(titles);
    expect(new Set(created.map((note) => note.id)).size).toBe(20);
  });

  it("pages through notes with a cursor", async () => {
    await callForJson("create_note", { title: "First", body: "1" });
    await callForJson("create_note", { title: "Second", body: "2" });

    const first = await callForJson<Listed>("list_notes", { limit: 1 });
    expect(first.notes).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();

    const second = await callForJson<Listed>("list_notes", { limit: 1, cursor: first.nextCursor });
    expect(second.notes[0]?.id).not.toBe(first.notes[0]?.id);
  });

  it("rejects input that breaks the schema", async () => {
    const badCalls: [string, Record<string, unknown>][] = [
      ["create_note", { title: "x".repeat(101), body: "ok" }],
      ["create_note", { title: "ok", body: "   " }],
      ["create_note", { title: "ok", body: "ok", category: "urgent" }],
      ["list_notes", { limit: 51 }],
      ["get_note", { id: "1" }],
    ];

    for (const [name, args] of badCalls) {
      expect((await callTool(name, args)).isError, JSON.stringify(args)).toBe(true);
    }
  });

  it("says so when deleting a note that doesn't exist", async () => {
    const result = await callTool("delete_note", { id: "0000000000000-000000000000" });
    expect(result.isError).toBe(true);
  });
});

describe("what hosts and readers get", () => {
  it("advertises an output schema and the right hints for every tool", async () => {
    const { tools = [] } = await rpc("tools/list", {});
    const hints = Object.fromEntries(
      tools.map((tool) => [tool.name, [tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint]]),
    );

    // [readOnlyHint, destructiveHint]
    expect(hints).toEqual({
      list_notes: [true, false],
      get_note: [true, false],
      create_note: [false, false],
      delete_note: [false, true],
      whoami: [true, false],
      list_company_members: [true, false],
    });
    expect(tools.every((tool) => tool.outputSchema)).toBe(true);
  });

  it("writes a readable summary that keeps the id", async () => {
    const created = await callTool("create_note", { title: "Visit to Lahore Mart", body: "Asked about delivery." });
    const { id } = created.data as Created;
    expect(created.text).toBe(`Saved general note "Visit to Lahore Mart", id ${id}.`);

    expect((await callTool("list_notes", { limit: 50 })).text).toContain(id);
    expect((await callTool("get_note", { id })).text).toContain("Asked about delivery.");
    expect((await callTool("delete_note", { id })).data).toEqual({ deletedId: id, title: "Visit to Lahore Mart" });
  });
});

describe("errors the model can act on", () => {
  it("says how to fix each kind of bad input", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["get_note", {}, "list_notes"],
      ["delete_note", { id: "1" }, "list_notes"],
      ["list_notes", { limit: 500 }, "nextCursor"],
      ["create_note", { body: "ok" }, "short summary"],
      ["create_note", { title: "x".repeat(101), body: "ok" }, "put the detail in body"],
      ["create_note", { title: "ok", body: "x".repeat(4001) }, "split it"],
      ["create_note", { title: "ok", body: "ok", category: "urgent" }, "follow_up"],
    ];

    for (const [name, args, advice] of cases) {
      const result = await callTool(name, args);
      expect(result.isError, result.text).toBe(true);
      expect(result.text).toContain(advice);
    }
  });

  it("hides the raw exception when a stored note can't be read", async () => {
    const id = "0000000000001-aaaaaaaaaaaa";
    await env.NOTES.put(noteKey(signedIn, id), "not json");

    for (const name of ["get_note", "delete_note"]) {
      const result = await callTool(name, { id });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("Could not");
      expect(result.text).not.toContain("JSON");
    }

    await env.NOTES.delete(noteKey(signedIn, id));
  });

  it("warns about duplicates when a save fails", async () => {
    const put = vi.spyOn(env.NOTES, "put").mockRejectedValueOnce(new Error("KV PUT failed: 429"));

    const result = await callTool("create_note", { title: "ok", body: "ok" });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("duplicate");
    expect(result.text).not.toContain("429");
    put.mockRestore();
  });
});

describe("the server factory", () => {
  it("builds a new McpServer on every call", () => {
    expect(createServer()).not.toBe(createServer());
  });
});

describe("notes as resources", () => {
  type Listing = { resources?: { uri: string; name: string }[]; resourceTemplates?: { uriTemplate: string }[] };
  type Reading = { contents?: { uri: string; text: string }[] };

  // Same request shape as rpc(), but returns the error instead of failing on it.
  async function rpcError(method: string, params: Record<string, unknown>) {
    const response = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        "mcp-method": method,
        // The server checks that this header matches params.uri.
        "mcp-name": String(params.uri),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextRequestId++,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": { name: "notes-test", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const body = await response.text();
    const isStream = response.headers.get("content-type")?.includes("text/event-stream");
    const lastData = body.split("\n").filter((line) => line.startsWith("data:")).pop();
    return (JSON.parse(isStream ? (lastData ?? "").slice("data:".length) : body) as RpcResponse).error;
  }

  it("offers the note://{id} template", async () => {
    const result = (await rpc("resources/templates/list", {})) as Listing;
    expect(result.resourceTemplates?.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists a new note, reads its text, and stops listing it once deleted", async () => {
    const created = await callForJson<Created>("create_note", { title: "Resource note", body: "Call Ali back." });
    const uri = `note://${created.id}`;

    const listed = (await rpc("resources/list", {})) as Listing;
    expect(listed.resources?.find((r) => r.uri === uri)?.name).toBe("Resource note");

    const read = (await rpc("resources/read", { uri }, uri)) as Reading;
    expect(read.contents?.[0]?.text).toContain("Call Ali back.");

    await callForJson("delete_note", { id: created.id });
    const after = (await rpc("resources/list", {})) as Listing;
    expect(after.resources?.some((r) => r.uri === uri)).toBe(false);
  });

  it("answers Invalid Params for a missing or malformed note address", async () => {
    for (const uri of ["note://0000000000000-000000000000", "note://not-an-id"]) {
      const error = (await rpcError("resources/read", { uri })) as { code?: number } | undefined;
      expect(error?.code, uri).toBe(-32602);
    }
  });
});

describe("the summarize_notes prompt", () => {
  type Prompting = { prompts?: { name: string }[]; messages?: { role: string; content: { text: string } }[] };

  it("is listed and builds a message that points at the notes tools", async () => {
    const listed = (await rpc("prompts/list", {})) as Prompting;
    expect(listed.prompts?.map((p) => p.name)).toContain("summarize_notes");

    const all = (await rpc("prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes")) as Prompting;
    expect(all.messages?.[0]?.content.text).toContain("list_notes");

    const tagged = (await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "call" } }, "summarize_notes")) as Prompting;
    expect(tagged.messages?.[0]?.content.text).toContain('"call"');
  });
});
