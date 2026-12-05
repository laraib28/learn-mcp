# A bad tool and a good one

`process` in [src/bad-tool.ts](src/bad-tool.ts) and `create_note` in [src/tools.ts](src/tools.ts) both save a note. The bad one is never registered, so the deployed server doesn't offer it.

## Side by side

| | `process` (bad) | `create_note` (good) |
|---|---|---|
| Name | Says nothing about notes or saving | The action and the thing |
| Description | None | When to use it ("note, record, save or remember"), and that it can't edit |
| Input | `data` is anything, `type` is any string, both optional | `title` and `body` required with length limits; `category` is one of five values |
| Result | `ok` | A summary and structured content, including the new id |
| Annotations | None | A write that only adds |

## Why the good one gets called correctly more often

The model never reads the code. It chooses and fills in a tool from its name, description and schema.

1. **It can be found.** A user says "note that Ali wants a price list". `create_note` shares those words; `process` shares none. This matters even more in clients that search for tools by the user's words before showing them to the model.
2. **It is clear when to use it.** Without a description, the model has to guess what `process` does. It may skip it, or call it for any "process this" request.
3. **The arguments are clear.** `data` and `type` don't say what to put in them. Named fields, descriptions and a list of categories leave little to guess.
4. **Mistakes are caught.** The good schema rejects a bad call and says how to fix it, so the model can retry. The bad one accepts it and reports success.
5. **The next step is possible.** `ok` gives no id, so the model can't open or delete what it just saved without searching for it.
6. **The host knows less.** With no annotations, a host must assume the worst about the tool.

## What the bad tool actually did

I ran its schema and handler against the local, simulated KV store:

| Call | Result |
|---|---|
| `{}` | Accepted, replied `ok`, and saved a note titled `"undefined"` |
| `{ "data": { "customer": "Ali" }, "type": "urgent" }` | Saved a note titled `"[object Object]"` in a category that doesn't exist |
| `list_notes` afterwards | **Failed completely**, because that one category breaks its output schema |

The last row is the main lesson: a loose input on one tool broke a different, well-designed tool.

## Not measured yet

Points 1 to 3 are design reasoning. Nobody has counted how often a model picks either tool. To test it, offer one version at a time (never against real notes, for the reason above), start a new chat for each try, and count the correct calls.

| Prompt | `process`: picked and filled correctly | `create_note`: picked and filled correctly |
|---|---|---|
| "Note that I called Ali and he wants a price list on Friday." | | |
| "Remember to visit Lahore Mart next week." | | |
| "Save this: Karachi Foods asked about delivery times." | | |
