import { beforeAll, describe, expect, it } from "vitest";
import { createUser, setupDatabase, tokenFor, toolAs } from "./helpers";

// The four draft tools, called through /mcp as signed-in users. Saving the order (submit_draft)
// needs a real sales database, so that part is in test/tenancy/draft-submit.test.ts.

type Draft = { customer: string | null; lines: { product: string; quantity: number }[]; readyToSubmit: boolean };

let alice: string;
let bob: string;

beforeAll(async () => {
  await setupDatabase();
  // Two different people, each with their own company: their drafts must stay apart.
  alice = await tokenFor(await createUser());
  bob = await tokenFor(await createUser());
});

describe("add_to_draft, view_draft and clear_draft", () => {
  it("builds a draft over several calls and shows it back", async () => {
    expect(((await toolAs(alice, "view_draft")).data as Draft)).toEqual({ customer: null, lines: [], readyToSubmit: false });

    await toolAs(alice, "add_to_draft", { customer: "Karachi Foods" });
    const added = await toolAs(alice, "add_to_draft", { items: [{ product: "Sugar 5kg", quantity: 3 }] });
    expect(added.isError, added.text).toBe(false);
    expect(added.data).toEqual({ customer: "Karachi Foods", lines: [{ product: "Sugar 5kg", quantity: 3 }], readyToSubmit: true });

    const viewed = await toolAs(alice, "view_draft");
    expect(viewed.data).toEqual(added.data);
    expect(viewed.text).toContain("3 x Sugar 5kg");
  });

  it("keeps one user's draft out of another's", async () => {
    expect(((await toolAs(bob, "view_draft")).data as Draft).customer).toBeNull();
  });

  it("is not told whose draft to use: a user or company in the arguments changes nothing", async () => {
    await toolAs(bob, "add_to_draft", { customer: "Bob's customer", userId: "someone-else", orgId: "another-company" });
    expect(((await toolAs(bob, "view_draft")).data as Draft).customer).toBe("Bob's customer");
    expect(((await toolAs(alice, "view_draft")).data as Draft).customer).toBe("Karachi Foods");
  });

  it("asks for something to add, and refuses what the order rules refuse", async () => {
    expect(await toolAs(alice, "add_to_draft", {})).toMatchObject({ isError: true, text: expect.stringContaining("Give a customer, items, or both") });
    expect((await toolAs(alice, "add_to_draft", { items: [{ product: "Sugar 5kg", quantity: 0 }] })).isError).toBe(true);
    expect((await toolAs(alice, "add_to_draft", { items: [{ product: "Sugar 5kg", quantity: 1001 }] })).isError).toBe(true);
    const over = await toolAs(alice, "add_to_draft", { items: [{ product: "Sugar 5kg", quantity: 999 }] });
    expect(over).toMatchObject({ isError: true, text: expect.stringContaining("at most 1000") });
    expect(((await toolAs(alice, "view_draft")).data as Draft).lines).toEqual([{ product: "Sugar 5kg", quantity: 3 }]);
  });

  it("clears the user's own draft and says so, then says there was none", async () => {
    expect((await toolAs(alice, "clear_draft")).data).toEqual({ cleared: true });
    expect(((await toolAs(alice, "view_draft")).data as Draft)).toEqual({ customer: null, lines: [], readyToSubmit: false });
    expect((await toolAs(alice, "clear_draft")).data).toEqual({ cleared: false });
    // Bob's draft was not touched by alice clearing hers.
    expect(((await toolAs(bob, "view_draft")).data as Draft).customer).toBe("Bob's customer");
  });
});

describe("submit_draft refuses an unfinished draft before it reaches the database", () => {
  it("needs a customer and at least one product, and keeps the draft", async () => {
    await toolAs(bob, "clear_draft");
    expect(await toolAs(bob, "submit_draft")).toMatchObject({ isError: true, text: expect.stringContaining("no customer") });

    await toolAs(bob, "add_to_draft", { customer: "Karachi Foods" });
    expect(await toolAs(bob, "submit_draft")).toMatchObject({ isError: true, text: expect.stringContaining("no products") });
    expect(((await toolAs(bob, "view_draft")).data as Draft).customer).toBe("Karachi Foods");
  });
});
