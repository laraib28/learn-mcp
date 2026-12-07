import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, createUser, mcpAs, setupDatabase, toolAs, tokenFor } from "./helpers";

type Created = { id: string };
type Listed = { notes: { id: string }[] };
type Members = { members: { userId: string; role: string }[]; nextCursor: string | null };

beforeAll(setupDatabase);

// Alice saves a note. Everyone else below tries to reach it.
async function aliceWithNote() {
  const alice = await createUser();
  const token = await tokenFor(alice);
  const created = await toolAs(token, "create_note", { title: "Alice's price list", body: "Secret prices for Karachi Foods." });
  expect(created.isError, created.text).toBe(false);
  return { alice, token, noteId: (created.data as Created).id };
}

describe("one user's notes are private", () => {
  it("stores each note under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const { alice, noteId } = await aliceWithNote();
    const stored = await env.NOTES.get(`org:${alice.orgId}:user:${alice.userId}:note:${noteId}`);
    expect(stored).not.toBeNull();
    // Nothing is left under a key without the company and user.
    expect(await env.NOTES.get(`note:${noteId}`)).toBeNull();
  });

  it("hides a note from a user in another company", async () => {
    const { token: aliceToken, noteId } = await aliceWithNote();
    const bobToken = await tokenFor(await createUser());

    const read = await toolAs(bobToken, "get_note", { id: noteId });
    expect(read.isError).toBe(true);
    expect(read.text).not.toContain("Secret prices");

    const listed = (await toolAs(bobToken, "list_notes")).data as Listed;
    expect(listed.notes.map((n) => n.id)).not.toContain(noteId);

    // Deleting someone else's note finds nothing, and Alice's note is still there.
    expect((await toolAs(bobToken, "delete_note", { id: noteId })).isError).toBe(true);
    expect((await toolAs(aliceToken, "get_note", { id: noteId })).isError).toBe(false);

    // The same goes for reading it as a resource.
    const resource = await mcpAs(bobToken, "resources/read", { uri: `note://${noteId}` }, `note://${noteId}`);
    expect(resource.error?.code).toBe(-32602);
  });

  it("hides a note from a colleague in the same company", async () => {
    const { alice, noteId } = await aliceWithNote();
    const colleague = await createUser();
    await addMember(colleague.userId, alice.orgId, "member");
    // The colleague connected as Alice's company, so the company matches but the user does not.
    const colleagueToken = await tokenFor({ userId: colleague.userId, orgId: alice.orgId });

    const read = await toolAs(colleagueToken, "get_note", { id: noteId });
    expect(read.isError).toBe(true);
    const listed = (await toolAs(colleagueToken, "list_notes")).data as Listed;
    expect(listed.notes).toEqual([]);
  });

  it("lists only the caller's own notes", async () => {
    const { token: aliceToken, noteId } = await aliceWithNote();
    const bob = await createUser();
    const bobToken = await tokenFor(bob);
    const bobNote = ((await toolAs(bobToken, "create_note", { title: "Bob's note", body: "Mine." })).data as Created).id;

    const aliceSees = ((await toolAs(aliceToken, "list_notes")).data as Listed).notes.map((n) => n.id);
    const bobSees = ((await toolAs(bobToken, "list_notes")).data as Listed).notes.map((n) => n.id);
    expect(aliceSees).toEqual([noteId]);
    expect(bobSees).toEqual([bobNote]);
  });
});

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
