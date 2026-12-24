import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

// One UserState object per signed-in user in one company. It holds that user's draft order and
// their write-call counter (for the rate limit): small, short-lived state that must be exact,
// which is what a Durable Object is for. Business records stay in Neon. A draft nobody touches for
// 24 hours is thrown away by the object's own alarm.
//
// Nothing here knows who the caller is. The object is reached only through userState() below,
// which names it from the verified company and user, so everything inside belongs to that one
// user in that one company.

export const MAX_DRAFT_LINES = 20;
export const MAX_QUANTITY = 1000;

// A draft nobody has touched for this long is thrown away by the object's alarm (see alarm()).
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
// If the clean-up itself fails, try again after this long, so a draft is never left for good.
const SWEEP_RETRY_MS = 10 * 60 * 1000;

// At most this many write-tool calls from one user in any window this long (see rate-limit.ts).
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;

export type WriteSlot = { allowed: true; remaining: number } | { allowed: false; retryAfterMs: number };

export type DraftLine = { product: string; quantity: number };
export type DraftView = {
  customer: string | null;
  lines: DraftLine[];
  // Goes up by one on every change. submit_draft uses it to clear only the draft it saved.
  revision: number;
  // Milliseconds since 1970 of the last change, or null for an empty draft.
  updatedAt: number | null;
};
export type DraftChange = { ok: true; draft: DraftView } | { ok: false; problem: string };

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Runs before the first request is delivered. The tables are created once and kept in the
    // object's own SQLite storage, so nothing is held in memory between requests.
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        create table if not exists draft (
          id integer primary key check (id = 1),
          customer text,
          revision integer not null,
          updated_at integer not null
        );
        create table if not exists draft_line (
          product_key text primary key,
          product text not null,
          quantity integer not null check (quantity between 1 and ${MAX_QUANTITY})
        );
        -- One row for each write call in the last minute: never more than WRITE_LIMIT rows.
        create table if not exists write_call (
          at integer not null
        );
      `);
    });
  }

  // Asks to make one write call now. Allowed calls are recorded; refused ones are not, so a caller
  // who waits retryAfterMs is always let through. A sliding window, not a fixed minute: a fixed
  // one would let a caller make 20 calls at 0:59 and 20 more at 1:00.
  // It never awaits, so two parallel calls can't both see 19 and both go ahead. `now` is only
  // given by tests, to move the clock without waiting a real minute.
  takeWriteSlot(now: number = Date.now()): WriteSlot {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync((): WriteSlot => {
      sql.exec("delete from write_call where at <= ?", now - WRITE_WINDOW_MS);
      const recent = sql.exec<{ count: number; oldest: number | null }>("select count(*) as count, min(at) as oldest from write_call").one();
      if (recent.count >= WRITE_LIMIT) {
        // The oldest call leaves the window WRITE_WINDOW_MS after it was made, and that frees a slot.
        return { allowed: false, retryAfterMs: Math.max(1, (recent.oldest ?? now) + WRITE_WINDOW_MS - now) };
      }
      sql.exec("insert into write_call (at) values (?)", now);
      return { allowed: true, remaining: WRITE_LIMIT - recent.count - 1 };
    });
  }

  // The name this object was made with, so a test (or a log line) can see which one it reached.
  ownName(): string | undefined {
    return this.ctx.id.name;
  }

  // Adds to the draft: sets the customer, adds products, or both. A product already in the draft
  // gets the quantity added to it. Everything is checked before anything is written, so a refusal
  // changes nothing. The checks and the writes happen before the first await, and an object runs
  // one request at a time, so two calls can't interleave their reads and writes.
  async addToDraft(change: { customer?: string; items?: DraftLine[] }): Promise<DraftChange> {
    const sql = this.ctx.storage.sql;
    const items = change.items ?? [];

    const quantities = new Map<string, { product: string; quantity: number }>();
    for (const row of sql.exec<{ product_key: string; product: string; quantity: number }>("select product_key, product, quantity from draft_line")) {
      quantities.set(row.product_key, { product: row.product, quantity: row.quantity });
    }
    for (const item of items) {
      const key = item.product.toLowerCase();
      const known = quantities.get(key);
      quantities.set(key, { product: known?.product ?? item.product, quantity: (known?.quantity ?? 0) + item.quantity });
    }
    if (quantities.size > MAX_DRAFT_LINES) {
      return { ok: false, problem: `A draft has at most ${MAX_DRAFT_LINES} products. Submit this one or clear it first. Nothing was changed.` };
    }
    const tooMany = [...quantities.values()].find((line) => line.quantity > MAX_QUANTITY);
    if (tooMany) {
      return { ok: false, problem: `That would make ${tooMany.quantity} of "${tooMany.product}". A line is at most ${MAX_QUANTITY}. Nothing was changed.` };
    }

    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.touch(change.customer, now);
      for (const item of items) {
        sql.exec(
          `insert into draft_line (product_key, product, quantity) values (?, ?, ?)
             on conflict (product_key) do update set quantity = quantity + excluded.quantity`,
          item.product.toLowerCase(),
          item.product,
          item.quantity,
        );
      }
    });
    // Every change moves the alarm to 24 hours after it. setAlarm replaces the one that was set (an
    // object has only one), so the alarm always stands for "24 hours after the last change".
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: this.viewDraft() };
  }

  viewDraft(): DraftView {
    const sql = this.ctx.storage.sql;
    const head = sql.exec<{ customer: string | null; revision: number; updated_at: number }>("select customer, revision, updated_at from draft where id = 1").toArray()[0];
    const lines = sql.exec<DraftLine>("select product, quantity from draft_line order by product").toArray();
    const customer = head?.customer ?? null;
    const isEmpty = customer === null && lines.length === 0;
    return { customer, lines, revision: head?.revision ?? 0, updatedAt: isEmpty ? null : (head?.updated_at ?? null) };
  }

  // Throws the whole draft away. Returns whether there was one.
  async clearDraft(): Promise<boolean> {
    const draft = this.viewDraft();
    const had = draft.customer !== null || draft.lines.length > 0;
    if (had) await this.empty();
    return had;
  }

  // Clears the draft only if nobody has changed it since the revision the caller read. submit_draft
  // saves an order from a draft it read earlier, and a change made while the order was being saved
  // must not be thrown away with it.
  async clearIfUnchanged(revision: number): Promise<boolean> {
    if (this.viewDraft().revision !== revision) return false;
    await this.empty();
    return true;
  }

  // Runs by itself 24 hours after the last change to the draft, whether or not the object was in
  // memory: if it had been put to sleep, Cloudflare starts a fresh copy (the constructor runs
  // again) and calls this. Deleting a stale draft is safe to repeat, because alarms run at least
  // once and may run twice.
  async alarm(): Promise<void> {
    try {
      await this.sweep();
    } catch (error) {
      // An alarm that throws is retried a few times and then dropped, which would leave the draft
      // here for good. So the failure is logged and the alarm set again.
      console.error(`draft clean-up failed: ${error instanceof Error ? error.name : "error"}`);
      await this.ctx.storage.setAlarm(Date.now() + SWEEP_RETRY_MS);
    }
  }

  private async sweep(): Promise<void> {
    const now = Date.now();
    // Write calls older than the rate-limit window are no use any more.
    this.ctx.storage.sql.exec("delete from write_call where at <= ?", now - WRITE_WINDOW_MS);

    const { updatedAt } = this.viewDraft();
    // No draft, so nothing to wait for. No alarm is set again, and the object can sleep for good.
    if (updatedAt === null) return;
    const dueAt = updatedAt + DRAFT_TTL_MS;
    if (now >= dueAt) {
      await this.empty();
    } else {
      // Changed since this alarm was set (the alarm was already running when the change came in).
      await this.ctx.storage.setAlarm(dueAt);
    }
  }

  // Records a change: a new revision and time, and the customer if one was given.
  private touch(customer: string | undefined, now: number): void {
    this.ctx.storage.sql.exec(
      `insert into draft (id, customer, revision, updated_at) values (1, ?, 1, ?)
         on conflict (id) do update set customer = coalesce(?, customer), revision = revision + 1, updated_at = excluded.updated_at`,
      customer ?? null,
      now,
      customer ?? null,
    );
  }

  // The revision keeps counting up and is never reset. If it went back to 0 or 1 after a clear,
  // a submit that read revision 1 earlier could match a brand new draft and clear it by mistake.
  private async empty(): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("delete from draft_line");
      this.ctx.storage.sql.exec("update draft set customer = null, revision = revision + 1, updated_at = ? where id = 1", Date.now());
    });
    // Nothing left to expire. Without this the object would wake up in 24 hours to find no draft.
    await this.ctx.storage.deleteAlarm();
  }
}

// The signed-in user's own object. The name is built by step 7's tenantObjectName() from the
// company and user the verified token named, never from anything a tool was given. A tool input
// can be written by a model that was talked into it, so if it could pick the name, one user could
// open another user's draft (or another company's) just by asking for that name. With the name
// fixed by the token, a user can only ever reach their own object.
export function userState(tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(tenant));
}
