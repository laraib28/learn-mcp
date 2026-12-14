# Step 09 testing: widgets in Claude and ChatGPT

Deployed: https://learn-mcp-step-09.laraib28.workers.dev (Worker `learn-mcp-step-09`, version 617010a0-8f49-4085-aaae-490dcb1ab0b7).
Connector URL to add in each client: `https://learn-mcp-step-09.laraib28.workers.dev/mcp`

Checked after deploy: the OAuth metadata answers, and `/mcp` without a token returns 401 with a `WWW-Authenticate` pointer. Widgets themselves were checked only in a fake host and in tests, not in a real client. Everything below is for you to run and fill in.

## Before you start
- Use a test company. The form and the direct prompt both save real orders.
- Start a NEW chat for each prompt, so earlier answers do not steer the model.
- Claude Desktop: fully quit (tray icon too) and reopen after any deploy. It caches widget pages.
- ChatGPT: after a deploy, open the connector's settings and press Refresh, so it re-reads the tool list and widget pages. Custom connectors need Developer mode switched on.
- Claude web and Desktop share connectors on one account. Add it once, then check it shows in both.

## Prompts
| # | Prompt | Expect |
|---|--------|--------|
| P1 | Show me our 10 most recent orders. | Table |
| P2 | Show me the orders from Noor Traders in March. | Table, filtered |
| P3 | How have sales gone month by month this year? | Chart, by month |
| P4 | Which products sell best? | Chart, by product |
| P5 | Who are our biggest customers? | Chart, by customer |
| P6 | I want to place an order. | Empty form |
| P7 | New order for Noor Traders, 3 of Sugar 5kg. | Form, pre-filled |
| P8 | Place an order for Noor Traders: 3 Sugar 5kg. | No widget; `create_order` runs (ask-first prompt in the host is normal) |
| P9 | Revenue by product category. | Text only |
| P10 | What was our biggest order? | Text only |

Tick each cell: `ok`, `fail` (say what you saw), or `n/a`.

## 1. Rendering
| Check | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| P1 shows the orders table inline in the chat | | | |
| P2 table only has Noor Traders' orders | | | |
| P3 chart: 3+ bars, oldest month first, totals line above | | | |
| P4 / P5 chart: right grouping, bars sorted high to low | | | |
| P6 empty form, one product line | | | |
| P7 form pre-filled with customer, product and quantity | | | |
| P8 / P9 / P10 no widget, and the answer is in the text | | | |
| Widget height fits its content: no inner scrollbar, no big blank gap | | | |
| Model says one sentence about the result and does not repeat every row | | | |
| Reload the page and reopen the chat: widgets still render from history | | | |
| Narrow window or phone width: table and form stay usable | | | |
| Nothing blocked: browser console has no CSP or "refused to load" errors | | | |

## 2. Theming
Switch the app theme (not just the OS) and reopen the same chat.

| Check | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| Light: text readable, no white box on a dark chat or the reverse | | | |
| Dark: text readable, bars and borders visible | | | |
| Switch theme while a widget is on screen: it follows without a reload | | | |
| Fonts look like the host's own, or a plain system font | | | |
| Table header, input borders and focus ring are visible in both themes | | | |
| Bars keep contrast against their track in both themes | | | |

## 3. Tool callbacks (widget calls the server through the host)
| Check | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| Table: "Load more" appends the next orders, same filter, no duplicates | | | |
| Table: "Load more" disappears on the last page | | | |
| Form: customer and product suggestions appear as you type | | | |
| Form: Review shows the right lines and total (list prices) | | | |
| Form: Place order shows "Order MCP-... saved" with the right total | | | |
| Pressing Place order twice quickly makes ONE order (check P1 afterwards) | | | |
| The new order appears in a fresh "show recent orders" (P1) | | | |
| Form "New order" button resets it | | | |
| After placing, ask "what was the order number I just placed?" The model knows it without a lookup | | | |
| Host asks you to approve the write, and Place order waits for you | | | |

## 4. Error states
| Check | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| Form: Review with everything empty shows messages on the customer and product | | | |
| Form: quantity 0, 1.5, "two" or 1001 is refused with a message | | | |
| Form: same product twice is refused | | | |
| Form: a future date is refused (date picker also stops at today) | | | |
| Form: customer "Nobody Ltd" goes back to editing with the server's message, nothing saved | | | |
| Form: product that does not exist is refused by the server, nothing saved | | | |
| Table: a customer with no orders shows an empty message, not a blank box | | | |
| Chart: a date range with no sales shows "No matching sales" | | | |
| Sign out or let the token expire, then press Place order: a clear error, and no order saved | | | |
| Go offline mid-click (or block the request), then Place order: "Check before you try again", Place order not offered, "Ask Claude to check" sends a message | | | |
| Member role (not admin): P1 to P8 still work | | | |

## Where clients may differ (my expectations, not yet seen)
I wrote the widgets against the standard MCP Apps API only, so the same bundle runs everywhere. These are the places where hosts are known to make their own choices. Treat each as a thing to confirm and write down what you see.

1. **Caching and refresh.** Claude Desktop caches widget pages until fully restarted. ChatGPT keeps its own copy of the tool list and pages until you press Refresh on the connector. Claude web should pick up changes on a new chat.
2. **Sandbox rules.** Each host puts the widget in its own sandboxed frame with its own permissions. I removed the `<form>` element because a frame without `allow-forms` makes submit buttons do nothing; the form uses click and Enter handlers so it works either way. If something works in one host and is dead in another, suspect the sandbox first (the console will say).
3. **Theme and fonts.** The widgets read the host's theme and style variables and fall back to their own. Hosts may send different variable sets, so colours and fonts can look slightly different between clients even when both are correct. A host that sends none gets the fallback palette.
4. **Optional host features.** `updateModelContext` (silent note to the model), `sendMessage` ("Ask Claude to check") and `openLink` are optional in the standard. A host may ignore them or ask the user first. The widgets do not depend on them: if one is missing, placing the order still works, and the model just will not know about it until you ask.
5. **Write approval.** Hosts differ in how they ask before a write tool runs, and in whether they ask on a call made from inside a widget as well as on one the model makes. Note what each shows for P8 and for Place order.
6. **Widget sizing.** Hosts differ in maximum height, whether the widget grows with content and whether it can go full width. Look for clipping, an inner scrollbar or extra blank space.
7. **Result size.** Hosts may cut or summarise very large tool results. The orders table and chart are capped well below that, but check a filter that returns the full 25 rows.
8. **Model choice.** Different models read the descriptions differently. If a prompt gives the wrong widget in one client, write the prompt and the tool it picked, so the "Do NOT use" lines can be sharpened.
9. **History.** Whether an old widget stays interactive after a reload is up to the host. Note whether Place order still works, or the widget shows as read-only.

## Results
Record the date, the client and version, and any fail with what you saw:

-
