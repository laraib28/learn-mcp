import { McpServer } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "./company-tools";
import { registerPolicyTools } from "./policy-tools";
import { registerSalesTools } from "./sales-tools";
import { registerTools } from "./tools";

// The handler calls this for every request, so no two requests ever share a server.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-08", version: "1.0.0" });

  registerTools(server);
  registerSalesTools(server);
  registerCompanyTools(server);
  registerPolicyTools(server);

  return server;
}
