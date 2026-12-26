Live URL: https://learn-mcp-step-11.tabbassumlaraib.workers.dev/mcp

## Client support

- Claude (web): I built a draft order over several messages (3 Basmati Rice, then 2 more and 2 Black Tea). A new chat showed the same draft. "Place the draft order" created order MCP-20261226-4E8D90 and the draft became empty. After 19 write calls the server returned the rate-limit error and told me to wait 8 seconds.
- ChatGPT: it showed the draft that I made in Claude, so the draft belongs to the user, not to one client. I placed order MCP-20261226-7A281D there. With 25 calls one after another, 20 worked and the 21st returned the rate-limit error (wait 15 seconds).
- One difference: when I asked ChatGPT for 30 calls in parallel, it stopped by itself at 20 with its own "Code Mode" limit, so I used sequential calls to see the server's error.

## Changes I made

- I used Wrangler instead of cf because Windows Application Control blocked cf. So the Durable Object binding and migration are in wrangler.jsonc.
- The free Cloudflare plan allows 10 Hyperdrive configs, and steps 6 to 10 used 9. I made a second free Cloudflare account, so the URL has tabbassumlaraib and not laraib28.
- Order dates use UTC, so my order made on 27 December in Karachi shows 26 December.

Practice: (to be added)

## Reflection

1. I learned how to finish a draft order and manage orders.
2. Switching to a second Cloudflare account and managing the account limit was hard. I made a new account and moved this step there.
3. I will work on my weak areas.
