import { env } from "cloudflare:workers";
import { getAuth, PAGES } from "./auth";
import type { Role, TenantContext } from "./tenant";

// Who belongs to which company. This is sign-in data, so it lives in D1 and is changed through
// Better Auth's database adapter. The organization plugin's own endpoints need a signed-in
// browser, and a connector only has an OAuth token, so these functions do the writing and the
// tools check that the caller is an admin first.
//
// Every function takes the company from the tenant context, never from tool input.

const INVITATION_HOURS = 48;

async function adapter() {
  return (await getAuth(env).$context).adapter;
}

export type MyCompany = { companyId: string; name: string; role: Role; current: boolean };

// The companies the signed-in user belongs to: their own memberships and nobody else's.
export async function listMyCompanies(tenant: TenantContext): Promise<MyCompany[]> {
  const { results } = await env.DB.prepare(
    `select o.id as companyId, o.name as name, m.role as role
       from member m join organization o on o.id = m.organizationId
      where m.userId = ?
      order by o.name, o.id
      limit 100`,
  )
    .bind(tenant.userId)
    .all<{ companyId: string; name: string; role: string }>();
  return results.map((row) => ({
    companyId: row.companyId,
    name: row.name,
    role: row.role === "admin" || row.role === "owner" ? "admin" : "member",
    current: row.companyId === tenant.orgId,
  }));
}

type UserRow = { id: string };
type MemberRow = { id: string; userId: string };
type InvitationRow = { id: string };

async function findMember(orgId: string, email: string): Promise<MemberRow | null> {
  const db = await adapter();
  const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
  if (!user) return null;
  return db.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: user.id },
    ],
  });
}

const pendingFor = (orgId: string, email: string) => [
  { field: "organizationId", value: orgId },
  { field: "email", value: email },
  { field: "status", value: "pending" },
];

export type Invitation = { invitationId: string; email: string; role: Role; expiresAt: string; acceptUrl: string };

// Creates an invitation, or renews the one already waiting for that email.
export async function inviteMember(tenant: TenantContext, email: string, role: Role): Promise<Invitation | { problem: string }> {
  if (await findMember(tenant.orgId, email)) return { problem: `${email} is already a member of your company. Nothing was changed.` };

  const db = await adapter();
  const expiresAt = new Date(Date.now() + INVITATION_HOURS * 60 * 60 * 1000);
  const waiting = await db.findOne<InvitationRow>({ model: "invitation", where: pendingFor(tenant.orgId, email) });
  let id: string;
  if (waiting) {
    id = waiting.id;
    await db.update({ model: "invitation", where: [{ field: "id", value: id }], update: { role, expiresAt, inviterId: tenant.userId } });
  } else {
    const created = await db.create<Record<string, unknown>, InvitationRow>({
      model: "invitation",
      data: { organizationId: tenant.orgId, email, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: tenant.userId },
    });
    id = created.id;
  }
  const acceptUrl = `${env.BETTER_AUTH_URL.replace(/\/$/, "")}${PAGES.acceptInvitation}?id=${encodeURIComponent(id)}`;
  return { invitationId: id, email, role, expiresAt: expiresAt.toISOString(), acceptUrl };
}

export type Removal = { email: string; removedMember: boolean; cancelledInvitations: number };

// Takes someone out of the company, and cancels any invitation that would let them back in.
// Their next call fails, because membership is checked on every request (tenant.ts).
export async function removeMember(tenant: TenantContext, email: string): Promise<Removal | { problem: string }> {
  const member = await findMember(tenant.orgId, email);
  // Which also means a company always keeps at least one admin: the one doing the removing.
  if (member?.userId === tenant.userId) return { problem: "You can't remove yourself. Ask another admin to do it." };

  const db = await adapter();
  const cancelledInvitations = await db.updateMany({ model: "invitation", where: pendingFor(tenant.orgId, email), update: { status: "canceled" } });
  if (!member && !cancelledInvitations) return { problem: `No member or waiting invitation in your company has the email ${email}.` };

  if (member) {
    await db.delete({ model: "member", where: [{ field: "id", value: member.id }] });
    // End their connections to this company too, so they can't come back to life if the person
    // is invited again later. Connections to their other companies are left alone.
    for (const model of ["oauthRefreshToken", "oauthConsent"]) {
      await db.deleteMany({
        model,
        where: [
          { field: "userId", value: member.userId },
          { field: "referenceId", value: tenant.orgId },
        ],
      });
    }
  }
  return { email, removedMember: member !== null, cancelledInvitations };
}

export type WaitingInvitation = { id: string; email: string; role: string; companyName: string };

// An invitation that can still be accepted, for the page where the invited person accepts it.
export async function findWaitingInvitation(db: D1Database, id: string): Promise<WaitingInvitation | null> {
  const row = await db
    .prepare(
      `select i.id as id, i.email as email, i.role as role, i.expiresAt as expiresAt, o.name as companyName
         from invitation i join organization o on o.id = i.organizationId
        where i.id = ? and i.status = 'pending'`,
    )
    .bind(id)
    .first<WaitingInvitation & { expiresAt: string | number }>();
  if (!row || new Date(row.expiresAt).getTime() < Date.now()) return null;
  return { id: row.id, email: row.email, role: row.role, companyName: row.companyName };
}
