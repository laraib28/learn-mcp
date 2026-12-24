import { McpServer } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "./company-tools";
import { registerDraftTools } from "./draft-tools";
import { registerPlaybookTools } from "./playbook-tools";
import { registerPolicyTools } from "./policy-tools";
import { registerSalesTools } from "./sales-tools";
import { skills } from "./skills";
import { registerTools } from "./tools";
import { registerWidgets } from "./widgets";

// The handler calls this for every request, so no two requests ever share a server.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-11", version: "1.0.0" });

  registerTools(server);
  registerSalesTools(server);
  registerDraftTools(server);
  registerCompanyTools(server);
  registerPlaybookTools(server);
  registerPolicyTools(server);
  registerWidgets(server);
  // Adds skills/list, skills/get and the skill files. It must run before the server connects.
  skills.attach(server);

  return server;
}
