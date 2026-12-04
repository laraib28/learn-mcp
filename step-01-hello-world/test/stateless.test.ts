import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";

const PROTOCOL = "2026-07-28";

type ToolCallResponse = {
  id: number;
  result?: { isError?: boolean; structuredContent?: { greeting: string } };
  error?: { message: string };
};

// One self-contained request: no handshake and no session, as the 2026-07-28 spec works.
async function callGreet(id: number, name: string): Promise<ToolCallResponse> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real client always sends Host, and the handler rejects requests without it.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": "tools/call",
      "mcp-name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL,
          "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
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
  return JSON.parse(isStream ? (lastData ?? "").slice("data:".length) : body) as ToolCallResponse;
}

describe("a stateless server", () => {
  it("gives each of 20 concurrent greet calls its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer-${i + 1}`);

    // Every request uses a different id and name, and all are sent without waiting for each other.
    const responses = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    responses.forEach((response, i) => {
      expect(response.error).toBeUndefined();
      expect(response.id).toBe(i + 1);
      expect(response.result?.isError).toBeFalsy();
      expect(response.result?.structuredContent?.greeting).toBe(
        `Hello, ${names[i]}! Greetings from the Stockroom server.`,
      );
    });
  });
});

describe("the server factory", () => {
  // The test above can pass even with a shared server, because greet answers so fast that
  // requests rarely overlap. This check catches that mistake every time.
  it("builds a new McpServer on every call", () => {
    expect(createServer()).not.toBe(createServer());
  });
});
