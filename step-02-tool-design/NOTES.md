https://learn-mcp-step-02.laraib28.workers.dev/mcp

# Step 02 notes

## What I built

A notes toolset on my remote MCP server, with the notes stored in Workers KV (bound as `NOTES`), not in the Worker's memory:

- `list_notes`: lists saved notes, newest first, a page at a time
- `get_note`: reads one note's full text
- `create_note`: saves a new note
- `delete_note`: permanently deletes one note

## Tool selection tests

I did not run the five planned prompts word for word. I ran similar prompts of my own. The results were correct, but I did not see the tool names, so the tools below are the **expected** ones and I cannot confirm which were actually called.

| # | Planned prompt (mine were similar) | Expected tool | Tool actually called | Result |
|---|---|---|---|---|
| 1 | "Note that I called Ali at Karachi Foods today and he wants a price list on Friday." | `create_note` | Not seen | Pass: correct result |
| 2 | "What have I written down about my customers lately?" | `list_notes` | Not seen | Pass: correct result |
| 3 | "What exactly did I say about Ali? Give me the whole thing." | `list_notes`, then `get_note` | Not seen | Pass: showed the full note |
| 4 | "Remind me that I still need to visit Lahore Mart next week." | `create_note` | Not seen | **Partial pass:** the note was created, and Claude also made its own reminder |
| 5 | "Get rid of the Lahore Mart one, I don't need it anymore." | `list_notes`, then `delete_note` | Not seen | Pass: asked for confirmation before deleting |

## Dates are in UTC

Note dates are in UTC. Pakistan is five hours ahead, so a note saved between midnight and 5 a.m. Pakistan time shows the previous day's date.
## ChatGPT test

I connected the server in ChatGPT and sent "Note that I called Ali at Karachi Foods and he wants a price list on Friday." ChatGPT showed "Saved successfully to Stockroom" and listed the note. I did not see the tool name there either. Screenshots: `claude.png` and `chatgpt.png` in this folder.
Practice: 1 B, 2 A, 3 C, 4 C, 5 D, 6 B, 7 D, 8 A, 9 C, 10 B (7/10)
## Reflection

- What I learned: I learned how to build another MCP server, deploy it successfully, and connect it to ChatGPT and Claude.
- What was hard and how I got past it: Answering the practice questions was hard. I got past it by checking the answer key and reading why my wrong answers were wrong.
- What I will learn next: I want to learn how to handle problems when something goes wrong, and how to build more servers like this.