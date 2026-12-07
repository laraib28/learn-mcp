import { McpServer } from "@modelcontextprotocol/server";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { registerTools } from "./tools";

// The handler calls this for every request, so no two requests ever share a server.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });

  registerTools(server);
  registerResources(server);
  registerPrompts(server);

  return server;
}
