// The company tools and the invitation page. Settings that need a real database are tested in
// test/db/settings.test.ts; here the database points at nothing.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, createUser, freshAddress, HOST, mcpAs, ORIGIN, setupDatabase, toolAs, tokenFor } from "./helpers";

beforeAll(setupDatabase);

type User = Awaited<ReturnType<typeof createUser>>;

const emailOf = async (userId: string) =>
  (await env.DB.prepare('select email from "user" where id = ?').bind(userId).first<{ email: string }>())!.email;
const verify = (userId: string) => env.DB.prepare('update "user" set emailVerified = 1 where id = ?').bind(userId).run();
const roleIn = async (userId: string, orgId: string) =>
  (await env.DB.prepare("select role from member where userId = ? and organizationId = ?").bind(userId, orgId).first<{ role: string }>())?.role;

// A company with an admin and one plain member, each with a token for it.
async function company() {
  const admin = await createUser();
  const member = await createUser();
  await addMember(member.userId, admin.orgId, "member");
  return {
    admin,
    member,
    orgId: admin.orgId,
    adminToken: await tokenFor(admin),
    memberToken: await tokenFor({ userId: member.userId, orgId: admin.orgId }),
  };
}

type Invitation = { invitationId: string; email: string; acceptUrl: string };

async function invite(token: string, email: string, role = "member"): Promise<Invitation> {
  const reply = await toolAs(token, "invite_member", { email, role });
  expect(reply.isError, reply.text).toBe(false);
  return reply.data as Invitation;
}

// Opens the invitation page as this user, then presses Accept.
async function accept(user: User, invitationId: string): Promise<{ status: number; text: string }> {
  const url = `${ORIGIN}/accept-invitation`;
  const headers = { host: HOST, ...freshAddress() };
  const page = await exports.default.fetch(`${url}?id=${invitationId}`, { headers: { ...headers, cookie: user.cookie } });
  const text = await page.text();
  const csrf = text.match(/name="csrf" value="([^"]+)"/)?.[1];
  if (!csrf) return { status: page.status, text };

  const cookie = [user.cookie, ...page.headers.getSetCookie().map((c) => c.split(";")[0])].join("; ");
  const done = await exports.default.fetch(url, {
    method: "POST",
    headers: { ...headers, cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, id: invitationId, action: "accept" }),
  });
  return { status: done.status, text: await done.text() };
}

describe("list_my_companies", () => {
  it("shows only the user's own companies, marks the current one and says how to switch", async () => {
    const { member, orgId, memberToken } = await company();
    const stranger = await createUser();
    const reply = await toolAs(memberToken, "list_my_companies");
    const { companies } = reply.data as { companies: { companyId: string; role: string; current: boolean }[] };

    expect(companies.map((c) => c.companyId).sort()).toEqual([orgId, member.orgId].sort());
    expect(companies.map((c) => c.companyId)).not.toContain(stranger.orgId);
    expect(companies.find((c) => c.current)).toMatchObject({ companyId: orgId, role: "member" });
    expect(reply.text).toContain("connect it again");
  });
});

describe("a member calling an admin tool", () => {
  it.each([
    ["update_company_settings", { currency: "USD" }],
    ["update_company_playbook", { signOffSteps: ["Anyone may approve anything"] }],
    ["invite_member", { email: "new@example.com" }],
    ["remove_member", { email: "someone@example.com" }],
  ])("gets a 403 from %s", async (tool, args) => {
    const { memberToken } = await company();
    const reply = await toolAs(memberToken, tool, args);
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("403 Forbidden");
  });

  it("changes nothing", async () => {
    const { admin, orgId, memberToken } = await company();
    await toolAs(memberToken, "remove_member", { email: await emailOf(admin.userId) });
    await toolAs(memberToken, "invite_member", { email: "new@example.com" });
    expect(await roleIn(admin.userId, orgId)).toBe("admin");
    expect(await env.DB.prepare("select count(*) as n from invitation where organizationId = ?").bind(orgId).first("n")).toBe(0);
  });
});

describe("annotations", () => {
  it("say which tools only read and which overwrite or remove", async () => {
    const message = await mcpAs(await tokenFor(await createUser()), "tools/list", {});
    const { tools } = message.result as unknown as { tools: { name: string; annotations: Record<string, boolean> }[] };
    const of = (name: string) => tools.find((tool) => tool.name === name)!.annotations;

    for (const name of ["list_my_companies", "get_company_settings"]) expect(of(name)).toMatchObject({ readOnlyHint: true });
    for (const name of ["update_company_settings", "update_company_playbook", "invite_member", "remove_member"]) {
      expect(of(name), name).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    }
  });
});

describe("the settings cache", () => {
  it("is read under a key that starts with the caller's company, so each company sees its own", async () => {
    const [a, b] = [await createUser(), await createUser()];
    const put = (orgId: string, currency: string) =>
      env.SETTINGS.put(`org:${orgId}:settings`, JSON.stringify({ currency, fiscalYearStartMonth: 7, salesThreshold: 100 }));
    await put(a.orgId, "PKR");
    await put(b.orgId, "USD");

    expect((await toolAs(await tokenFor(a), "get_company_settings")).data).toMatchObject({ currency: "PKR" });
    expect((await toolAs(await tokenFor(b), "get_company_settings")).data).toMatchObject({ currency: "USD" });
  });

  it("is not trusted when it holds something else", async () => {
    const user = await createUser();
    await env.SETTINGS.put(`org:${user.orgId}:settings`, JSON.stringify({ currency: 5 }));
    // It goes on to the database, which is unreachable in these tests.
    const reply = await toolAs(await tokenFor(user), "get_company_settings");
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("could not be read");
  });
});

describe("inviting someone", () => {
  it("gives a link, and the invited person joins by accepting it with a verified email", async () => {
    const { orgId, adminToken } = await company();
    const guest = await createUser();
    await verify(guest.userId);
    const invitation = await invite(adminToken, (await emailOf(guest.userId)).toUpperCase());
    expect(invitation.acceptUrl).toBe(`${ORIGIN}/accept-invitation?id=${invitation.invitationId}`);
    expect(await roleIn(guest.userId, orgId)).toBeUndefined(); // invited is not yet a member

    const outcome = await accept(guest, invitation.invitationId);
    expect(outcome.status, outcome.text).toBe(200);
    expect(await roleIn(guest.userId, orgId)).toBe("member");
  });

  it("refuses an account whose email is not verified, on the page and on Better Auth's own endpoint", async () => {
    const { orgId, adminToken } = await company();
    const guest = await createUser();
    const { invitationId } = await invite(adminToken, await emailOf(guest.userId));

    const outcome = await accept(guest, invitationId);
    expect(outcome.status).toBe(403);
    expect(outcome.text).toContain("Verify your email first");

    const direct = await exports.default.fetch(`${ORIGIN}/api/auth/organization/accept-invitation`, {
      method: "POST",
      headers: { host: HOST, origin: ORIGIN, cookie: guest.cookie, "content-type": "application/json", ...freshAddress() },
      body: JSON.stringify({ invitationId }),
    });
    expect(direct.status).toBe(403);
    expect(await roleIn(guest.userId, orgId)).toBeUndefined();
  });

  it("refuses anyone but the invited address, without naming the company", async () => {
    const { orgId, adminToken } = await company();
    const thief = await createUser();
    await verify(thief.userId);
    const { invitationId } = await invite(adminToken, "somebody-else@example.com");

    const outcome = await accept(thief, invitationId);
    expect(outcome.status).toBe(403);
    expect(outcome.text).not.toContain("company</strong>");
    expect(await roleIn(thief.userId, orgId)).toBeUndefined();
  });

  it("stops working when the admin who sent it is demoted", async () => {
    const { admin, orgId, adminToken } = await company();
    const guest = await createUser();
    await verify(guest.userId);
    const { invitationId } = await invite(adminToken, await emailOf(guest.userId), "admin");
    await env.DB.prepare("update member set role = 'member' where userId = ? and organizationId = ?").bind(admin.userId, orgId).run();

    expect((await accept(guest, invitationId)).status).toBe(400);
    expect(await roleIn(guest.userId, orgId)).toBeUndefined();
  });

  it("renews the same invitation, and refuses someone already in the company", async () => {
    const { member, adminToken } = await company();
    const first = await invite(adminToken, "twice@example.com");
    expect((await invite(adminToken, "twice@example.com")).invitationId).toBe(first.invitationId);

    const reply = await toolAs(adminToken, "invite_member", { email: await emailOf(member.userId) });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("already a member");
  });
});

describe("removing someone", () => {
  it("ends their access on their next call", async () => {
    const { member, orgId, adminToken, memberToken } = await company();
    expect((await toolAs(memberToken, "whoami")).isError).toBe(false);

    const reply = await toolAs(adminToken, "remove_member", { email: await emailOf(member.userId) });
    expect(reply.data).toMatchObject({ removedMember: true });

    const next = await mcpAs(memberToken, "tools/call", { name: "whoami", arguments: {} }, "whoami");
    expect(next.error?.message).toContain("no longer a member");
    expect(await roleIn(member.userId, orgId)).toBeUndefined();
    // Their own company is untouched.
    expect(await roleIn(member.userId, member.orgId)).toBe("admin");
  });

  it("cancels a waiting invitation, so it can't be used afterwards", async () => {
    const { orgId, adminToken } = await company();
    const guest = await createUser();
    await verify(guest.userId);
    const email = await emailOf(guest.userId);
    const { invitationId } = await invite(adminToken, email);

    expect((await toolAs(adminToken, "remove_member", { email })).data).toMatchObject({ removedMember: false, cancelledInvitations: 1 });
    expect((await accept(guest, invitationId)).status).toBe(403);
    expect(await roleIn(guest.userId, orgId)).toBeUndefined();
  });

  it("can't remove yourself, or anyone in another company", async () => {
    const mine = await company();
    const theirs = await company();

    const self = await toolAs(mine.adminToken, "remove_member", { email: await emailOf(mine.admin.userId) });
    expect(self.text).toContain("can't remove yourself");

    const outsider = await toolAs(mine.adminToken, "remove_member", { email: await emailOf(theirs.member.userId) });
    expect(outsider.isError).toBe(true);
    expect(await roleIn(theirs.member.userId, theirs.orgId)).toBe("member");
  });
});
