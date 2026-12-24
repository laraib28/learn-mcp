# Step 11 testing: drafts, submit and the rate limit

Not deployed yet. Connector URL once it is: `https://learn-mcp-step-11.laraib28.workers.dev/mcp`

## Before the first deploy (what is still open)

1. Free one Hyperdrive slot (the account has 9 of 10 and step 11 needs 2): delete the config of a step that has been graded, after approving it.
2. Neon: create branch `step-11` (parent `step-10`) in the main project and in `stockroom-enterprise`.
3. In your own terminal (the commands carry the database password), create the two Hyperdrive configs from the `stockroom_app` direct strings of the `step-11` branches, and send me the two IDs:
   `npx wrangler hyperdrive create learn-mcp-step-11 --caching-disabled --connection-string "<stockroom_app string, main project>"`
   `npx wrangler hyperdrive create learn-mcp-step-11-enterprise --caching-disabled --connection-string "<stockroom_app string, enterprise project>"`
4. I create `learn-mcp-step-11-auth` (D1) and the `SETTINGS` KV namespace, put all the IDs in `wrangler.jsonc`, apply the auth migrations (`--local` first, then remote after you say yes).
5. In your own terminal: `npx wrangler secret put BETTER_AUTH_SECRET` (a new value, not step 10's).
6. `npm run deploy`. The first deploy also runs the Durable Object migration `v1`, which creates the `UserState` class.

## Prompts

Use the Stockroom connector in a new chat. Connect the step 11 URL, choose your company, and approve the tools.

### 1. Build a draft over several messages, then submit it

Send these one at a time and wait for each answer.

1. `Who am I in Stockroom, and which company is this? Then show my current draft order.`
   Expect `whoami` and `view_draft`, and an empty draft.
2. `Look at my recent orders and pick one real customer and two real products from them. Tell me which you picked. Do not place any order.`
3. `Start a draft order for that customer, and add 3 of the first product.`
4. `Add 2 of the second product, and 2 more of the first. Then show me the draft.`
   Expect the first product at 5 (quantities add up) and the second at 2.
5. In a **new chat** (same client, then once in the other client): `Show my draft order.`
   Expect the same draft. It belongs to you, not to the chat.
6. `Place the draft order.`
   Expect one order number. Then: `Show my draft again, and list that customer's orders.`
   Expect an empty draft and the new order once, not twice.
7. Optional, a refused order keeps the draft: `Start a draft for the customer "No Such Customer" with 1 of the first product, then place it.`
   Expect "No customer matches" and "The draft is unchanged". Then: `Change the draft's customer to the real one and place it.`

### 2. Trigger the rate limit

The limit is 20 write calls per user in any 60 seconds, counted as a sliding window. A client that runs its calls one after another is only refused if it makes more than 20 in a minute, which is faster than one call every 3 seconds, so ask for plenty.

Send as one message:

```text
Rate-limit test with the Stockroom connector. Call add_to_draft 60 separate times, each time adding 1 of <a real product>, as fast as you can, one tool call per addition (do not combine them), without asking me anything in between. If a call comes back with an error, stop at once and tell me: how many calls succeeded, the exact error text, and how many seconds it told you to wait. Do not call clear_draft or any other write tool yet.
```

Expect the error to start with `Rate limit reached: at most 20 changes per 60 seconds`, say `Nothing was done`, and give a number of seconds to wait. Then:

1. `Show my draft.` Reading tools still work. Expect the product at 20 (or a little more, if the client was slow enough for the window to free some).
2. Wait that many seconds, then: `Add 1 more of the same product.` Expect it to work.
3. Clean up: `Clear my draft.` (Clearing is a write call too, so it needs a free slot.)

If a client makes all 60 calls with no error, it was slower than 20 a minute, which the limit allows. Ask for `150` calls, or in ChatGPT ask: `Call add_to_draft 30 times in parallel, in one step.` A client that really sends them together is refused after 20 (the unit test `lets exactly 20 of 30 simultaneous calls through` shows this).

## Checks that run without a client

- `npm test` runs the object, tool, rate-limit, alarm and cross-company tests.
- `npx cf durable-objects namespaces list` (needs `npx cf auth login` first, which opens your browser) should list `UserState` for `learn-mcp-step-11` after the first deploy.
