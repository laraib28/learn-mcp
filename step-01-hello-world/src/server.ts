import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools";

// The handler calls this for every request, so no two requests ever share a server.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  registerTools(server);

  return server;
}
