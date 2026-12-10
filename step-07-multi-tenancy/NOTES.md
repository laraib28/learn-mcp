# Step 07 notes

**Live MCP server:** https://learn-mcp-step-07.laraib28.workers.dev/mcp

## What this step adds

One server now serves many companies, and no company can see another company's data.

| Tier | Where its data lives | Used for |
| --- | --- | --- |
| `shared` | One Neon database, separated by row-level security | Most companies |
| `enterprise` | Its own Neon project and database | A company that pays or must comply |

I did not use a schema per company. It costs nearly as much work as a database per company, without separate compute or restore. The full comparison is in [TENANCY.md](TENANCY.md).

## How a request finds its company

1. The company comes from the verified sign-in token. No tool accepts a company or user ID as input.
2. On every request the server checks that the user is still a member and reads their current role, so a removed member loses access on the next call.
3. A tenant router picks the database: `HYPERDRIVE` for shared, `HYPERDRIVE_ENTERPRISE` for enterprise. Tool code does not know which tier it is using.
4. The company is then set for one transaction, and row-level security hides all other rows.

## One setting that differs: compatibility_date

`wrangler.jsonc` uses `2026-12-06`, not the day I made this step. It is the newest date that the pinned tools support, because a newer runtime was blocked on my Windows PC by Application Control.

## How I tested it

`npm test`: 220 passed, including 53 cross-tenant tests. `npm run typecheck` passed.

The suite was also checked with two leaks planted on purpose (one shared KV key, and row-level security turned off on orders). It caught both, and the files were restored.

On the deployed server I used two users in different companies:

| User | Tier | App | Result |
| --- | --- | --- | --- |
| Ali | shared | Claude | Saw his own order FA974B. Sara's order F73338 was not found |
| Sara | enterprise | ChatGPT | Saw her own order F73338. Ali's order FA974B was not found |

Screenshots: `claude.png`, `claude2.png`, `claude3.png`, `chatgpt.png`, `chatgpt2.png`.

## Reflection

1. I learned how to keep each company's data separate.
2. The hardest part was separating the two companies, and I got past it by working on my weak area.
3. Next I will keep working on my weak area on my own.
