import { createMcpHandler } from "agents/mcp/server";
import { setNotifier } from "./events";
import { createServer } from "./server";

// Created once, because it holds no request data. It serves /mcp by default.
const handler = createMcpHandler(createServer);

// Lets tools announce that the list of notes changed (see events.ts).
setNotifier(handler.notify);

// Wrapped in an object: Wrangler would treat a function default export as a class.
export default {
  fetch: (request, env, ctx) => handler(request, env, ctx),
} satisfies ExportedHandler<Env>;
