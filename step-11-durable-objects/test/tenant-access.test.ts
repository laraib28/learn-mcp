// Negative tests through /mcp: each one tries something that must not work.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, createUser, HOST, mcpAs, ORIGIN, setupDatabase, toolAs, tokenFor } from "./helpers";

beforeAll(setupDatabase);

const remove = (userId: string, orgId: string) =>
  env.DB.prepare("delete from member where userId = ? and organizationId = ?").bind(userId, orgId).run();

// The HTTP status of a request carrying this token.
async function statusFor(token: string): Promise<number> {
  const response = await exports.default.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { host: HOST, authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await response.body?.cancel();
  return response.status;
}

describe("a removed member's token", () => {
  it("is refused on the next call, although it has not expired", async () => {
    const owner = await createUser();
    const leaver = await createUser();
    await addMember(leaver.userId, owner.orgId, "admin");
    const token = await tokenFor({ userId: leaver.userId, orgId: owner.orgId });
    expect((await toolAs(token, "list_company_members")).isError).toBe(false);

    await remove(leaver.userId, owner.orgId);

    expect(await statusFor(token)).toBe(403);
    const reply = await mcpAs(token, "tools/call", { name: "list_company_members", arguments: {} }, "list_company_members");
    expect(reply.result).toBeUndefined();
    expect(reply.error?.message).toContain("no longer a member");
  });

  it("does not fall back to another company the person still belongs to", async () => {
    const owner = await createUser();
    const leaver = await createUser();
    await addMember(leaver.userId, owner.orgId, "member");
    const oldToken = await tokenFor({ userId: leaver.userId, orgId: owner.orgId });

    await remove(leaver.userId, owner.orgId);

    expect(await statusFor(oldToken)).toBe(403);
    // Their own company still works, with a token that names it.
    expect((await toolAs(await tokenFor(leaver), "whoami")).data).toMatchObject({ companyId: leaver.orgId });
  });
});

describe("a demoted admin", () => {
  it("cannot call an admin tool with the token they had as an admin", async () => {
    const owner = await createUser();
    const deputy = await createUser();
    await addMember(deputy.userId, owner.orgId, "admin");
    const token = await tokenFor({ userId: deputy.userId, orgId: owner.orgId });
    expect((await toolAs(token, "list_company_members")).isError).toBe(false);

    await env.DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?").bind(deputy.userId, owner.orgId).run();

    const reply = await toolAs(token, "list_company_members");
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("403 Forbidden");
    expect(reply.data).toBeUndefined();
    // Still a member, so still signed in to this company, now with less access.
    expect((await toolAs(token, "whoami")).data).toMatchObject({ companyId: owner.orgId, role: "member" });
  });
});

describe("a tool argument that names another company", () => {
  it("changes nothing: the answer is still about the token's company", async () => {
    const me = await createUser();
    const them = await createUser();
    const token = await tokenFor(me);
    const forged = { orgId: them.orgId, org_id: them.orgId, companyId: them.orgId, userId: them.userId, user_id: them.userId };

    expect((await toolAs(token, "whoami", forged)).data).toEqual({ userId: me.userId, companyId: me.orgId, role: "admin" });

    const reply = await toolAs(token, "list_company_members", forged);
    const members = (reply.data as { members: { userId: string }[] }).members;
    expect(members.map((m) => m.userId)).toEqual([me.userId]);
  });
});

describe("tool inputs", () => {
  // Every property name anywhere in a JSON Schema, including inside lists and nested objects.
  function propertyNames(schema: unknown): string[] {
    if (!schema || typeof schema !== "object") return [];
    return Object.entries(schema).flatMap(([key, value]) => [
      ...(key === "properties" ? Object.keys(value as object) : []),
      ...propertyNames(value),
    ]);
  }

  it("never ask for a company or user", async () => {
    const message = await mcpAs(await tokenFor(await createUser()), "tools/list", {});
    const { tools } = message.result as unknown as { tools: { name: string; inputSchema: unknown }[] };
    expect(tools.length).toBeGreaterThanOrEqual(8);

    const names = tools.flatMap((tool) => propertyNames(tool.inputSchema).map((property) => `${tool.name}.${property}`));
    expect(names.length).toBeGreaterThan(0);
    // org, orgId, org_id, organizationId, companyId, tenant_id, userId and the like.
    expect(names.filter((name) => /\.(org|organi[sz]ation|company|tenant|user)(_?id)?$/i.test(name))).toEqual([]);
  });
});
