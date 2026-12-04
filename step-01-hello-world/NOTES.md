Live MCP URL: `Live MCP URL: https://learn-mcp-step-01.laraib28.workers.dev/mcp` (replace after deploying)

# Step 01 notes

A remote MCP server on Cloudflare Workers with two read-only tools and no auth:

- `greet`: takes a required `name` and returns a greeting.
- `get_time`: takes an optional IANA `timezone` and returns the current time (UTC if omitted).

Run all commands from this folder.

## Run locally

```powershell
npm install
```

```powershell
npm run dev
```

The server is at `http://localhost:8787/mcp`. Other paths return "Not Found".

To try it in the MCP Inspector, keep the server running and, in a second terminal:

```powershell
npx -y @modelcontextprotocol/inspector@2.17.0 --web --transport http --server-url http://localhost:8787/mcp --protocol-era modern
```

## Test

```powershell
npm test
```

```powershell
npm run typecheck
```

The tests run in the Workers runtime. They send 20 concurrent `greet` calls and check that each gets its own name, and check that the factory builds a new `McpServer` every time. `get_time` has no automated test; try it in the Inspector.

`typecheck` also regenerates `worker-configuration.d.ts`.

## Deploy

```powershell
npx wrangler login
```

```powershell
npm run deploy
```

Add `/mcp` to the `workers.dev` address that the deploy prints, and put that URL on the first line of this file. The server has no auth, so anyone with the URL can call it.

## Code

- `src/index.ts`: creates the MCP handler once and serves requests.
- `src/server.ts`: builds a new `McpServer` for every request.
- `src/tools.ts`: the two tools and their schemas.
- `test/stateless.test.ts`: the tests.

Nothing about a request is kept in module scope. A shared `McpServer` can serve only one request at a time, so overlapping requests would fail.

## Reflection

Write these in your own words:

## Reflection

- **What I learned:** I learned how to build a remote MCP server, deploy it to Cloudflare, and connect it to Claude and ChatGPT. It is running successfully.
- **What was hard:** The commands, the installation, and the Cloudflare login were difficult at first. I got past them by following Claude's plan step by step and asking for help when an error appeared.
- **What I will learn next:** I want to build more MCP servers, starting with better tool design in Step 2.
