https://learn-mcp-step-03.laraib28.workers.dev/mcp

# Step 03 notes

## Tool, resource or prompt? A review of the whole server

The test for each feature is **who decides to use it**. The model decides to call a tool, the host app or the user decides to attach a resource, and the user decides to run a prompt. Resources and prompts have no side effects, so anything that changes data has to be a tool.

| Feature | Primitive | Why | Keep or move? |
|---|---|---|---|
| `list_notes` | Tool | The model picks it when the user asks to browse or find notes. It takes parameters the model chooses (`limit`, `cursor`) and pages through every note. | Keep |
| `get_note` | Tool | The model decides to open a note once it has an id. It also returns structured output, and every client can call tools. | Keep |
| `create_note` | Tool | It writes data, and a resource or prompt cannot. The model chooses the title, body and category from the conversation. | Keep |
| `delete_note` | Tool | It removes data for good, so it has to be a tool, with `destructiveHint` set so hosts can ask first. | Keep. Step 16 adds a confirmation. |
| `note://{id}` template, with `resources/list` and `resources/read` | Resource | A note is fixed data at an address that a person or the app attaches to a chat on purpose ("attach this account's note"). It is read, never called. | Keep |
| List-changed notification | Part of the resource | It is not a feature of its own. It tells a client that is listening to list the resources again after `create_note` or `delete_note`. | Keep. It is a best-effort hint. |
| `summarize_notes` | Prompt | A person picks it from a menu to start a task they repeat ("summarize this week's notes"). The prompt only builds a message and does nothing itself. | Keep, but see below |

## Anything that should move?

Nothing has to move between primitives. These are the places where I considered it:

- **`get_note` and `note://{id}` return the same data, and that is deliberate.** The resource is for when a person or app attaches a note. The tool is for when the model decides it needs a note, and it still works in clients that don't show resources. If I removed the tool, those clients would lose the ability to read notes at all. So I am keeping both.
- **`list_notes` should not become a resource.** It takes a page size and a cursor that the model chooses, and the full list can be large. The resource list only shows the newest 50 notes, so it is a convenience, not a replacement.
- **`summarize_notes` should not become a tool.** A tool that summarizes would need the server to call a model itself, and the server would then be doing work the client's model already does. The prompt only asks the client's model to use `list_notes`, `get_note` and the `note://` resources.
- **`summarize_notes` is the one feature that may move later.** Prompts are rarely used today, and a skill served over MCP (step 10) is the usual way to ship a reusable procedure. When I get there, the weekly-summary steps should live in a skill, and the prompt should shrink to a short message that points to it.
- **`tag` does not match my data.** Notes have a `category`, not a tag. I will keep the argument name `tag` as the step says, accept the five category values, and say so in the prompt's description.
- **`src/bad-tool.ts` is a step 2 teaching file.** Nothing imports it, so the server does not offer it. It can be deleted from this step.

## Why MCP prompts are rarely used today, and how a skill differs

A prompt is a fixed message template. It is still in the spec and not deprecated, but few servers use it, and the step's brief says MCP's maintainers think it has mostly fallen out of use. These are the reasons I can see from building `summarize_notes`:

- **Only a person can start it.** The spec says prompts are user-controlled, usually a slash command or menu item. The model never sees the list and cannot decide "this task needs that prompt", so it does nothing unless someone finds the menu entry first.
- **It depends on the client's menu.** A prompt is only useful if the client shows it. Clients differ in whether and how they do (I have not checked every client yet), so a procedure that lives only in a prompt is invisible in some of them.
- **It is one fixed message.** Its arguments are strings only, and it cannot hold a longer method with supporting files.

A skill served over MCP (step 10) does the same job differently. This comes from book lesson 20.11, and Skills over MCP is an extension that some clients still don't support, so I can't test it yet:

| | Prompt (`summarize_notes`) | Skill served over MCP |
|---|---|---|
| **Who picks it** | The person, from a menu | The model, by reading each skill's name and description (the app may ask the person first) |
| **When it loads** | When the person runs it, as one message | Only when the task needs it. The app lists skills with `skills/list`, then reads `SKILL.md` and any extra file with an ordinary `resources/read` at a `skill://` address. |
| **What it holds** | One message with string arguments | A `SKILL.md` plus supporting files, with a manifest listing every file's size and fingerprint |
| **Checks** | None | The app checks each file against the manifest, and approves the skill in its own way |

**Why a skill should work better across clients.** A skill rides on resources, which the client already has to support, and the model chooses it with no menu to find. The app checks that it got exactly the files the server sent. The lesson's operating rule is to keep anything worth paying for in the tools, because a loaded skill can be read by the person, so it is easier to keep up to date but not secret.

For this server, that means the weekly-summary method should become a skill in step 10, and `summarize_notes` can stay as a short, optional shortcut for people who like a menu.

## ChatGPT test

I connected "stockroom step3" in ChatGPT and selected only that plugin. It listed my one note, "Rizwan at Karachi Pharma", so the tools work there. In the / menu and the + menu I could not find the `summarize_notes` prompt or a way to attach a note as a resource (checked on 6 December 2026). Claude showed the prompt.

## Not done yet in this step

- Screenshots (`claude.png` and `chatgpt.png`), and an MCP Inspector check if I want to confirm the server shows resources.
- The practice answers and the Reflection, which are mine to write.


Practice: 1 B, 2 A, 3 D, 4 D, 5 D, 6 A, 7 B, 8 C, 9 B, 10 A (6/10)

## Reflection

- What I learned: I learned what tools, resources and prompts are, who chooses each one (the model chooses tools, the user or the app chooses resources, and the user chooses prompts), and how to connect to my server with the MCP Inspector to test them.
- What was hard and how I got past it: At first Claude used my Step 2 connector instead of Step 3, so my test note was saved on the wrong server. I fixed it by turning off the Step 2 connector, starting a new chat and checking that the tool line said "stockroom step3".
- What I will learn next: I will work on my weak areas: Field guide F8, lesson 17.7 and lesson 17.6.