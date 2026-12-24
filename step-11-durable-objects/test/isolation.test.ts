import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, createUser, setupDatabase, toolAs, tokenFor } from "./helpers";

type Members = { members: { userId: string; role: string }[]; nextCursor: string | null };

beforeAll(setupDatabase);

describe("list_company_members is for admins only", () => {
  it("lists the company's people for an admin", async () => {
    const admin = await createUser();
    const teammate = await createUser();
    await addMember(teammate.userId, admin.orgId, "member");

    const reply = await toolAs(await tokenFor(admin), "list_company_members");
    expect(reply.isError, reply.text).toBe(false);
    const { members } = reply.data as Members;
    expect(members.map((m) => [m.userId, m.role]).sort()).toEqual(
      [[admin.userId, "admin"], [teammate.userId, "member"]].sort(),
    );
  });

  it("answers a member with a clear 403 and no member data", async () => {
    const admin = await createUser();
    const member = await createUser();
    await addMember(member.userId, admin.orgId, "member");

    const reply = await toolAs(await tokenFor({ userId: member.userId, orgId: admin.orgId }), "list_company_members");
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("403 Forbidden");
    expect(reply.text).not.toContain("@example.com");
  });

  it("stops working for an admin who is demoted, on the same token", async () => {
    const admin = await createUser();
    const token = await tokenFor(admin);
    expect((await toolAs(token, "list_company_members")).isError).toBe(false);

    await env.DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?").bind(admin.userId, admin.orgId).run();
    expect((await toolAs(token, "list_company_members")).text).toContain("403 Forbidden");
  });

  it("never lists another company's people", async () => {
    const admin = await createUser();
    const outsider = await createUser();
    const { members } = (await toolAs(await tokenFor(admin), "list_company_members")).data as Members;
    expect(members.map((m) => m.userId)).not.toContain(outsider.userId);
  });
});
