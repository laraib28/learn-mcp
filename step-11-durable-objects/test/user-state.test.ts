import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_DRAFT_LINES, userState } from "../src/user-state";

// Each test uses its own company and user names, so no test depends on what another left behind.

// The same user ID can exist in two companies (a person who works for both, or IDs that happen to
// match). Their drafts must never meet, because the object name starts with the company.
describe("UserState object names", () => {
  const sameUserInA = { orgId: "orgA", userId: "user1" };
  const sameUserInB = { orgId: "orgB", userId: "user1" };

  it("gives the same user ID in two companies two different objects", async () => {
    const a = userState(sameUserInA);
    const b = userState(sameUserInB);

    expect(await a.ownName()).toBe("org:orgA:user:user1");
    expect(await b.ownName()).toBe("org:orgB:user:user1");
    expect(env.USER_STATE.idFromName("org:orgA:user:user1").equals(env.USER_STATE.idFromName("org:orgB:user:user1"))).toBe(false);
  });

  it("keeps what one writes out of the other, and gives the same user the same object again", async () => {
    await userState(sameUserInA).addToDraft({ customer: "Customer of A" });

    expect((await userState(sameUserInA).viewDraft()).customer).toBe("Customer of A");
    expect((await userState(sameUserInB).viewDraft()).customer).toBeNull();

    await userState(sameUserInB).addToDraft({ customer: "Customer of B" });
    expect((await userState(sameUserInA).viewDraft()).customer).toBe("Customer of A");
    expect((await userState(sameUserInB).viewDraft()).customer).toBe("Customer of B");
  });

  it("gives two users of one company two different objects", async () => {
    await userState({ orgId: "orgC", userId: "alice" }).addToDraft({ customer: "Alice's customer" });
    expect((await userState({ orgId: "orgC", userId: "bob" }).viewDraft()).customer).toBeNull();
  });

  it("refuses a name built from parts that could spell another object", () => {
    // A ":" in a part would let one user's parts read as another company's name.
    expect(() => userState({ orgId: "orgA:user:user1", userId: "x" })).toThrow();
    expect(() => userState({ orgId: "orgA", userId: "" })).toThrow();
  });
});

describe("the draft in a UserState object", () => {
  const who = (name: string) => userState({ orgId: "draftOrg", userId: name });

  it("starts empty", async () => {
    expect(await who("empty").viewDraft()).toEqual({ customer: null, lines: [], revision: 0, updatedAt: null });
  });

  it("builds up over several calls and adds to a product already in it, ignoring letter case", async () => {
    const draft = who("builder");
    await draft.addToDraft({ customer: "Karachi Foods" });
    await draft.addToDraft({ items: [{ product: "Sugar 5kg", quantity: 3 }] });
    const second = await draft.addToDraft({ items: [{ product: "sugar 5KG", quantity: 2 }, { product: "Rice 10kg", quantity: 1 }] });

    expect(second).toMatchObject({ ok: true, draft: { customer: "Karachi Foods" } });
    // The product keeps the spelling it was first added with.
    expect((await draft.viewDraft()).lines).toEqual([{ product: "Rice 10kg", quantity: 1 }, { product: "Sugar 5kg", quantity: 5 }]);
  });

  it("keeps the customer when only products are added, and changes it when a new one is given", async () => {
    const draft = who("customer");
    await draft.addToDraft({ customer: "First" });
    await draft.addToDraft({ items: [{ product: "A", quantity: 1 }] });
    expect((await draft.viewDraft()).customer).toBe("First");
    await draft.addToDraft({ customer: "Second" });
    expect((await draft.viewDraft()).customer).toBe("Second");
  });

  it("refuses a line over 1000 or a 21st product, and then changes nothing at all", async () => {
    const draft = who("limits");
    await draft.addToDraft({ items: [{ product: "Sugar 5kg", quantity: 900 }] });
    const before = await draft.viewDraft();

    const tooMany = await draft.addToDraft({ customer: "Would be set", items: [{ product: "Sugar 5kg", quantity: 101 }, { product: "Other", quantity: 1 }] });
    expect(tooMany).toMatchObject({ ok: false, problem: expect.stringContaining("at most 1000") });
    expect(await draft.viewDraft()).toEqual(before);

    const many = Array.from({ length: MAX_DRAFT_LINES }, (_, i) => ({ product: `Product ${i}`, quantity: 1 }));
    const full = await draft.addToDraft({ items: many });
    expect(full).toMatchObject({ ok: false, problem: expect.stringContaining(`at most ${MAX_DRAFT_LINES} products`) });
    expect(await draft.viewDraft()).toEqual(before);
  });

  it("clears everything, and says whether there was a draft", async () => {
    const draft = who("clearer");
    expect(await draft.clearDraft()).toBe(false);
    await draft.addToDraft({ customer: "X", items: [{ product: "A", quantity: 1 }] });
    expect(await draft.clearDraft()).toBe(true);
    expect(await draft.viewDraft()).toMatchObject({ customer: null, lines: [], updatedAt: null });
    expect(await draft.clearDraft()).toBe(false);
  });

  it("clears only the draft that was read: a change made since keeps it", async () => {
    const draft = who("submitter");
    await draft.addToDraft({ customer: "X", items: [{ product: "A", quantity: 1 }] });
    const read = await draft.viewDraft();

    await draft.addToDraft({ items: [{ product: "B", quantity: 2 }] });
    expect(await draft.clearIfUnchanged(read.revision)).toBe(false);
    expect((await draft.viewDraft()).lines).toHaveLength(2);

    const latest = await draft.viewDraft();
    expect(await draft.clearIfUnchanged(latest.revision)).toBe(true);
    expect((await draft.viewDraft()).lines).toEqual([]);
  });

  it("does not mistake a new draft for the one it read, even if the new one has the same number of changes", async () => {
    const draft = who("aba");
    await draft.addToDraft({ customer: "Old" });
    const read = await draft.viewDraft();
    // Cleared by someone else, then a new draft started: its revision must not equal the old one.
    await draft.clearDraft();
    await draft.addToDraft({ customer: "New" });
    expect(await draft.clearIfUnchanged(read.revision)).toBe(false);
    expect((await draft.viewDraft()).customer).toBe("New");
  });

  it("counts every one of many parallel additions, because an object does one thing at a time", async () => {
    const draft = who("parallel");
    await Promise.all(Array.from({ length: 30 }, () => draft.addToDraft({ items: [{ product: "Sugar 5kg", quantity: 1 }] })));
    expect((await draft.viewDraft()).lines).toEqual([{ product: "Sugar 5kg", quantity: 30 }]);
  });
});
