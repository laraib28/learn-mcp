import { beforeAll, describe, expect, it } from "vitest";
import { userState, WRITE_LIMIT, WRITE_WINDOW_MS } from "../src/user-state";
import { createUser, mcpAs, setupDatabase, tokenFor, toolAs } from "./helpers";

// ---- The counter itself, in a UserState object ----
// takeWriteSlot takes the time as an argument only so these tests can move the clock.

describe("the write counter in a UserState object", () => {
  const who = (name: string) => userState({ orgId: "limitOrg", userId: name });
  const T0 = 1_800_000_000_000;

  it("lets 20 calls in a minute through and refuses the 21st, saying how long to wait", async () => {
    const user = who("twenty");
    for (let i = 0; i < WRITE_LIMIT; i++) {
      expect(await user.takeWriteSlot(T0 + i * 1000), `call ${i + 1}`).toMatchObject({ allowed: true });
    }
    // The first call was at T0, so a slot frees 60 seconds after T0. This call is at T0 + 25 s.
    expect(await user.takeWriteSlot(T0 + 25_000)).toEqual({ allowed: false, retryAfterMs: WRITE_WINDOW_MS - 25_000 });
  });

  it("counts down what is left", async () => {
    const user = who("remaining");
    expect(await user.takeWriteSlot(T0)).toEqual({ allowed: true, remaining: WRITE_LIMIT - 1 });
    expect(await user.takeWriteSlot(T0)).toEqual({ allowed: true, remaining: WRITE_LIMIT - 2 });
  });

  it("is let through again exactly when it was told to come back, and not a moment before", async () => {
    const user = who("waits");
    for (let i = 0; i < WRITE_LIMIT; i++) await user.takeWriteSlot(T0);
    const refused = await user.takeWriteSlot(T0 + 10_000);
    expect(refused).toMatchObject({ allowed: false });
    const wait = (refused as { retryAfterMs: number }).retryAfterMs;

    // A refused call is not counted, so asking again early does not push the time back.
    expect(await user.takeWriteSlot(T0 + 10_000 + wait - 1)).toMatchObject({ allowed: false });
    expect(await user.takeWriteSlot(T0 + 10_000 + wait)).toMatchObject({ allowed: true });
  });

  it("slides: 20 calls at the end of one minute do not give 20 more at the start of the next", async () => {
    const user = who("slides");
    for (let i = 0; i < WRITE_LIMIT; i++) await user.takeWriteSlot(T0 + 59_000);
    expect(await user.takeWriteSlot(T0 + 61_000)).toMatchObject({ allowed: false });
    expect(await user.takeWriteSlot(T0 + 59_000 + WRITE_WINDOW_MS)).toMatchObject({ allowed: true });
  });

  it("lets exactly 20 through when 30 arrive at once, because an object does one thing at a time", async () => {
    const user = who("parallel");
    const slots = await Promise.all(Array.from({ length: 30 }, () => user.takeWriteSlot(T0)));
    expect(slots.filter((slot) => slot.allowed)).toHaveLength(WRITE_LIMIT);
  });

  // A client that runs "parallel" calls one after another while the limit refills: the window
  // slides, so the pace decides. One call every 3 seconds is exactly 20 a minute and is never
  // refused; anything faster is refused from the 21st call on, and keeps getting through at 20 a minute.
  it("never refuses a call every 3 seconds, and refuses a faster pace once its minute is full", async () => {
    const slow = who("every3s");
    for (let i = 0; i < 100; i++) expect(await slow.takeWriteSlot(T0 + i * 3000), `call ${i + 1}`).toMatchObject({ allowed: true });

    const quick = who("every1s");
    const results: boolean[] = [];
    for (let i = 0; i < 120; i++) results.push((await quick.takeWriteSlot(T0 + i * 1000)).allowed);
    expect(results.slice(0, WRITE_LIMIT).every(Boolean)).toBe(true);
    expect(results[WRITE_LIMIT]).toBe(false);
    // However long it keeps going, no minute holds more than 20 allowed calls.
    for (let start = 0; start + 60 <= 120; start++) {
      expect(results.slice(start, start + 60).filter(Boolean).length, `seconds ${start} to ${start + 60}`).toBeLessThanOrEqual(WRITE_LIMIT);
    }
    expect(results.filter(Boolean).length).toBeGreaterThan(WRITE_LIMIT);
  });

  it("gives each user and each company a counter of their own", async () => {
    const heavy = userState({ orgId: "limitOrg", userId: "heavy" });
    for (let i = 0; i < WRITE_LIMIT; i++) await heavy.takeWriteSlot(T0);
    expect(await heavy.takeWriteSlot(T0)).toMatchObject({ allowed: false });

    expect(await userState({ orgId: "limitOrg", userId: "light" }).takeWriteSlot(T0)).toMatchObject({ allowed: true });
    expect(await userState({ orgId: "otherOrg", userId: "heavy" }).takeWriteSlot(T0)).toMatchObject({ allowed: true });
  });

  it("does not let writing the draft use up or reset the counter", async () => {
    const user = who("draftAndLimit");
    for (let i = 0; i < WRITE_LIMIT; i++) await user.takeWriteSlot(T0);
    await user.addToDraft({ customer: "X" });
    await user.clearDraft();
    expect(await user.takeWriteSlot(T0)).toMatchObject({ allowed: false });
  });
});

// ---- The tools ----

type ListedTool = { name: string; annotations?: { readOnlyHint?: boolean } };

// One call each that passes input validation, so a refusal can only come from the rate limit.
// A new write tool has no entry here, and the test below fails until it gets one.
const WRITE_CALLS: Record<string, Record<string, unknown>> = {
  add_to_draft: { customer: "Karachi Foods" },
  clear_draft: {},
  submit_draft: {},
  create_order: { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 1 }] },
  update_company_settings: { fiscalYearStartMonth: 7 },
  update_company_playbook: { signOffSteps: ["Ask the owner"] },
  add_policy_document: { documentId: "rate-limit-test", content: "# Test\n\n1. A rule.\n" },
  invite_member: { email: "newcomer@example.com", role: "member" },
  remove_member: { email: "newcomer@example.com" },
};

let token: string;
let writeTools: string[];

beforeAll(async () => {
  await setupDatabase();
  token = await tokenFor(await createUser());
  const listed = (await mcpAs(token, "tools/list", {})).result as unknown as { tools: ListedTool[] };
  writeTools = listed.tools.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name).sort();
});

describe("the limit on write tools", () => {
  it("has a sample call for every write tool the server offers", () => {
    expect(writeTools).toEqual(Object.keys(WRITE_CALLS).sort());
  });

  it("lets a user make 20 write calls, then refuses every write tool with a clear, recoverable error", async () => {
    for (let i = 0; i < WRITE_LIMIT; i++) {
      const reply = await toolAs(token, "clear_draft");
      expect(reply.isError, `call ${i + 1}: ${reply.text}`).toBe(false);
    }

    for (const tool of writeTools) {
      const reply = await toolAs(token, tool, WRITE_CALLS[tool]);
      expect(reply.isError, tool).toBe(true);
      // Says what happened, that nothing was done, how long to wait, and to repeat the same call.
      expect(reply.text, tool).toMatch(/^Rate limit reached: at most 20 changes per 60 seconds/);
      expect(reply.text, tool).toContain("Nothing was done");
      expect(reply.text, tool).toMatch(/Wait (\d+) seconds?, then call this tool again with the same input/);
      const seconds = Number(/Wait (\d+) second/.exec(reply.text)![1]);
      expect(seconds, tool).toBeGreaterThanOrEqual(1);
      expect(seconds, tool).toBeLessThanOrEqual(60);
    }
  });

  // The 30 calls really are in flight together (Promise.all sends them before any answer is back),
  // so this is the proof that the limit holds when nothing is waiting for the limit to refill.
  it("lets exactly 20 of 30 simultaneous calls through, and refuses the other 10 with the retry error", async () => {
    const racer = await tokenFor(await createUser());
    const replies = await Promise.all(Array.from({ length: 30 }, (_, i) => toolAs(racer, "add_to_draft", { items: [{ product: `Product ${i}`, quantity: 1 }] })));

    const refused = replies.filter((reply) => reply.isError && reply.text.startsWith("Rate limit reached"));
    expect(replies.filter((reply) => !reply.isError)).toHaveLength(WRITE_LIMIT);
    expect(refused).toHaveLength(30 - WRITE_LIMIT);
    for (const reply of refused) expect(reply.text).toMatch(/Wait \d+ seconds?, then call this tool again/);
    // Only the 20 that were let through changed the draft.
    expect(((await toolAs(racer, "view_draft")).data as { lines: unknown[] }).lines).toHaveLength(WRITE_LIMIT);
  });

  it("refuses before doing anything: the refused draft call changed nothing", async () => {
    const view = await toolAs(token, "view_draft");
    expect(view.data).toMatchObject({ customer: null, lines: [] });
  });

  it("keeps reading tools working while writes are refused", async () => {
    for (const tool of ["view_draft", "whoami", "list_my_companies"]) {
      expect((await toolAs(token, tool)).isError, tool).toBe(false);
    }
  });

  it("limits each user separately", async () => {
    const other = await tokenFor(await createUser());
    expect((await toolAs(other, "clear_draft")).isError).toBe(false);
  });
});
