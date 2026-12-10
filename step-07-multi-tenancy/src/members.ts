import { env } from "cloudflare:workers";

export type Member = { memberId: string; userId: string; name: string; email: string; role: string };

// One page of a company's members, oldest membership first. The company is passed in by the
// caller from the verified sign-in; nothing here reads it from tool input. The cursor is the
// last membership ID of the previous page, so a page never repeats or skips someone.
export async function listMembers(orgId: string, limit: number, cursor?: string) {
  const { results } = await env.DB.prepare(
    `select m.id as memberId, m.userId as userId, u.name as name, u.email as email, m.role as role
       from member m join "user" u on u.id = m.userId
      where m.organizationId = ? and m.id > ?
      order by m.id
      limit ?`,
  )
    .bind(orgId, cursor ?? "", limit + 1)
    .all<Member>();

  const page = results.slice(0, limit);
  return { members: page, nextCursor: results.length > limit ? page[page.length - 1]!.memberId : null };
}
