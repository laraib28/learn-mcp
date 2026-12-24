import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth";
import { protectMcp } from "./mcp-auth";
import { handlePage, isPagePath } from "./pages";
import { createServer } from "./server";

// A Durable Object class must be exported from the Worker's main file, or the binding can't find it.
export { UserState } from "./user-state";

// Created once, because it holds no request data. It serves /mcp by default.
const handler = createMcpHandler(createServer);

// Wrapped in an object: Wrangler would treat a function default export as a class.
export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    // Better Auth answers its own routes (/api/auth/...) and the discovery documents clients
    // fetch first: /.well-known/oauth-authorization-server/... and /.well-known/oauth-protected-resource/mcp.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return getAuth(env).handler(request);
    }
    // The screens Better Auth sends people to while they connect (see pages.ts).
    if (isPagePath(pathname)) return handlePage(request, env);
    // Every MCP request needs a valid token. The browser's CORS preflight (OPTIONS) carries no
    // token by design, so it goes straight to the handler, which answers it with the CORS headers.
    if (pathname === "/mcp" && request.method !== "OPTIONS") {
      return protectMcp(env, ctx, handler)(request);
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
