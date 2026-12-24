import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, userState, WRITE_LIMIT } from "../src/user-state";

// The alarm that throws away a draft nobody has touched for 24 hours. Tests move a draft back in
// time by rewriting its last-change time, then run the alarm at once instead of waiting a day.

const HOUR = 60 * 60 * 1000;
const who = (name: string) => userState({ orgId: "alarmOrg", userId: name });
type Stub = ReturnType<typeof who>;

const alarmOf = (stub: Stub) => runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
const ageDraft = (stub: Stub, ms: number) =>
  runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("update draft set updated_at = updated_at - ? where id = 1", ms);
  });

describe("the draft alarm", () => {
  it("is set to 24 hours after a change, and moves later with the next change", async () => {
    const stub = who("sets");
    expect(await alarmOf(stub)).toBeNull();

    const before = Date.now();
    await stub.addToDraft({ customer: "X" });
    const first = (await alarmOf(stub))!;
    expect(first).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(first).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await stub.addToDraft({ items: [{ product: "A", quantity: 1 }] });
    expect((await alarmOf(stub))!).toBeGreaterThan(first);
  });

  it("is not moved by a change that was refused", async () => {
    const stub = who("refused");
    await stub.addToDraft({ items: [{ product: "A", quantity: 900 }] });
    const set = await alarmOf(stub);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await stub.addToDraft({ items: [{ product: "A", quantity: 200 }] })).toMatchObject({ ok: false });
    expect(await alarmOf(stub)).toBe(set);
  });

  it("throws away a draft untouched for 24 hours, and leaves no alarm behind", async () => {
    const stub = who("stale");
    await stub.addToDraft({ customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 3 }] });
    const read = await stub.viewDraft();
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const after = await stub.viewDraft();
    expect(after).toMatchObject({ customer: null, lines: [], updatedAt: null });
    // It counts as a change: a submit that read the old draft must not match the empty one.
    expect(after.revision).toBeGreaterThan(read.revision);
    expect(await stub.clearIfUnchanged(read.revision)).toBe(false);
    expect(await alarmOf(stub)).toBeNull();
  });

  it("keeps a draft that was changed after the alarm was set, and sets the alarm for when it is due", async () => {
    const stub = who("touched");
    await stub.addToDraft({ customer: "X" });
    await ageDraft(stub, 23 * HOUR);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await stub.viewDraft()).toMatchObject({ customer: "X" });
    const updatedAt = (await stub.viewDraft()).updatedAt!;
    expect(await alarmOf(stub)).toBe(updatedAt + DRAFT_TTL_MS);
  });

  it("is cancelled when the draft is cleared or submitted, so the object is not woken for nothing", async () => {
    const cleared = who("cleared");
    await cleared.addToDraft({ customer: "X" });
    expect(await alarmOf(cleared)).not.toBeNull();
    await cleared.clearDraft();
    expect(await alarmOf(cleared)).toBeNull();

    const submitted = who("submitted");
    await submitted.addToDraft({ customer: "X" });
    await submitted.clearIfUnchanged((await submitted.viewDraft()).revision);
    expect(await alarmOf(submitted)).toBeNull();
  });

  it("does nothing, and sets no new alarm, when there is no draft", async () => {
    const stub = who("empty");
    await stub.addToDraft({ customer: "X" });
    // The draft was emptied some other way without the alarm being cancelled.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("update draft set customer = null where id = 1");
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await alarmOf(stub)).toBeNull();
  });

  it("also forgets write calls older than the rate-limit window", async () => {
    const stub = who("counter");
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.takeWriteSlot(Date.now() - 10 * 60_000);
    await stub.addToDraft({ customer: "X" });
    expect(await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("select count(*) as n from write_call").one().n)).toBe(WRITE_LIMIT);

    await runDurableObjectAlarm(stub);
    expect(await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("select count(*) as n from write_call").one().n)).toBe(0);
  });

  it("tries again later if the clean-up fails, instead of leaving the draft for good", async () => {
    const stub = who("failing");
    await stub.addToDraft({ customer: "X" });
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);
    const before = Date.now();

    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { sweep: () => Promise<void> }).sweep = async () => {
        throw new Error("disk trouble");
      };
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const retry = (await alarmOf(stub))!;
    expect(retry).toBeGreaterThan(before);
    expect(retry).toBeLessThan(before + HOUR);
    expect(await stub.viewDraft()).toMatchObject({ customer: "X" });
  });
});

describe("a UserState object that stops getting requests", () => {
  it("keeps its draft and its alarm when the running copy is evicted, and wakes for the alarm", async () => {
    const stub = who("evicted");
    await stub.addToDraft({ customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 2 }] });
    const alarm = await alarmOf(stub);

    // The running copy is torn down, as happens after a quiet spell: whatever was in memory is gone.
    await evictDurableObject(stub);

    // Storage is not: the draft and the alarm are both still there, and the next request starts a fresh copy.
    expect(await alarmOf(stub)).toBe(alarm);
    expect(await stub.viewDraft()).toMatchObject({ customer: "Karachi Foods", lines: [{ product: "Sugar 5kg", quantity: 2 }] });

    // The alarm wakes it again after another eviction, and a stale draft is cleared.
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);
    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.viewDraft()).customer).toBeNull();
  });
});
