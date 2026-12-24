// Company settings against real data: saved under row-level security, cached, and the cache
// cleared on update. Runs on the test database with `npm run test:db`.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { createUser, setupDatabase, toolAs, tokenFor } from "../helpers";

beforeAll(setupDatabase);

describe("company settings", () => {
  it("start unset, are saved by an admin, and replace the cached copy", async () => {
    const user = await createUser();
    const token = await tokenFor(user);
    const key = `org:${user.orgId}:settings`;
    const read = async () => (await toolAs(token, "get_company_settings")).data;

    expect(await read()).toEqual({ currency: null, fiscalYearStartMonth: null, salesThreshold: null });
    expect(await env.SETTINGS.get(key)).not.toBeNull();

    const saved = await toolAs(token, "update_company_settings", { currency: "pkr", fiscalYearStartMonth: 7 });
    expect(saved.isError, saved.text).toBe(false);
    expect(await env.SETTINGS.get(key)).toBeNull();
    expect(await read()).toEqual({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: null });

    // A later change keeps the values it doesn't mention.
    await toolAs(token, "update_company_settings", { salesThreshold: 5000.5 });
    expect(await read()).toEqual({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 5000.5 });
  });

  it("can't be read or written for another company", async () => {
    const [a, b] = [await createUser(), await createUser()];
    await toolAs(await tokenFor(a), "update_company_settings", { currency: "PKR" });

    const seen = await forTenant({ orgId: b.orgId }, (db) => db.query("select * from public.company_settings"), { readOnly: true });
    expect(seen.rows).toEqual([]);
    const write = forTenant({ orgId: b.orgId }, (db) => db.query("insert into public.company_settings (org_id, currency) values ($1, 'USD')", [a.orgId]));
    await expect(write).rejects.toMatchObject({ code: "42501" });
  });
});
