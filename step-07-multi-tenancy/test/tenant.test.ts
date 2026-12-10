// Unit tests for the tenant module: resolving the context, and the names that carry the company.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveTenant, tenantEnvelope, tenantKey, tenantObjectName, withTenant, type TenantContext } from "../src/tenant";
import { createUser, setupDatabase } from "./helpers";

beforeAll(setupDatabase);

const ctx: TenantContext = {
  orgId: "orgA",
  userId: "user1",
  role: "admin",
  requestId: "req1",
  placement: async () => ({ tier: "shared", binding: "HYPERDRIVE" }),
};

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctx, "cache", "summary")).toBe("org:orgA:cache:summary");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(ctx, "settings")).not.toBe(tenantKey({ orgId: "orgB" }, "settings"));
  });

  it("refuses a part that is empty or could spell another name", () => {
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx, "a:b")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "orgA:settings" }, "x")).toThrow();
  });

  it("refuses a key with nothing after the company", () => {
    // @ts-expect-error: the type already asks for at least one part
    expect(() => tenantKey(ctx)).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names one user's state in one company", () => {
    expect(tenantObjectName(ctx)).toBe("org:orgA:user:user1");
  });

  it("keeps the same user apart in two companies, and two users apart in one", () => {
    expect(tenantObjectName({ ...ctx, orgId: "orgB" })).not.toBe(tenantObjectName(ctx));
    expect(tenantObjectName({ ...ctx, userId: "user2" })).not.toBe(tenantObjectName(ctx));
  });

  it("refuses a missing or crafted ID", () => {
    expect(() => tenantObjectName({ orgId: "orgA", userId: "" })).toThrow();
    expect(() => tenantObjectName({ orgId: "orgA:user:user1", userId: "x" })).toThrow();
  });
});

describe("tenantEnvelope", () => {
  it("carries the company, user and request ID, and never the role or database", () => {
    expect(tenantEnvelope(ctx)).toStrictEqual({ orgId: "orgA", userId: "user1", requestId: "req1" });
  });
});

describe("resolveTenant", () => {
  it("builds the context from the claims and the membership table", async () => {
    const { userId, orgId } = await createUser();
    const resolved = await resolveTenant(env.DB, { sub: userId, org_id: orgId });
    expect(resolved).toEqual({ ok: true, tenant: { orgId, userId, role: "admin", requestId: expect.any(String), placement: expect.any(Function) } });
  });

  it("ignores a role claimed in the token", async () => {
    const { userId, orgId } = await createUser();
    await env.DB.prepare("update member set role = 'member' where userId = ?").bind(userId).run();
    const resolved = await resolveTenant(env.DB, { sub: userId, org_id: orgId, role: "admin" });
    expect(resolved.ok && resolved.tenant.role).toBe("member");
  });

  it("gives each request its own ID, in a context nothing can change", async () => {
    const { userId, orgId } = await createUser();
    const claims = { sub: userId, org_id: orgId };
    const [first, second] = [await resolveTenant(env.DB, claims), await resolveTenant(env.DB, claims)];
    if (!first.ok || !second.ok) throw new Error("Expected both to resolve.");
    expect(first.tenant.requestId).not.toBe(second.tenant.requestId);
    expect(Object.isFrozen(first.tenant)).toBe(true);
  });

  it("refuses claims with no user or no company", async () => {
    for (const claims of [{}, { sub: "someone" }, { org_id: "somewhere" }]) {
      expect(await resolveTenant(env.DB, claims)).toMatchObject({ ok: false, status: 401 });
    }
  });
});

describe("withTenant", () => {
  it("refuses to run a handler outside a signed-in request", () => {
    expect(() => withTenant(() => "ran")()).toThrow("No signed-in user");
  });
});
