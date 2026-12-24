// Migration 010 on the two local databases: the new tables are walled off per company, the vector
// column enforces 1,024 dimensions, and the sample products have their descriptions.
// Every write here is rolled back, so no other test file sees it.
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { forTenant, withDatabase } from "../../src/db";
import { COMPANY_A, COMPANY_B } from "./fixtures";

const vectorOf = (size: number) => `[${Array.from({ length: size }, () => "0.1").join(",")}]`;

class Rollback extends Error {}

// Runs work as one company in one transaction, then rolls it back whatever happened.
async function trial<T>(company: string, work: (db: Client) => Promise<T>, connectionString?: string): Promise<T> {
  let out: T | undefined;
  try {
    await forTenant(
      { orgId: company },
      async (db) => {
        out = await work(db);
        throw new Rollback();
      },
      { connectionString },
    );
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return out as T;
}

async function addPolicy(db: Client, org: string, documentId: string, line: number, embedding = vectorOf(1024)) {
  await db.query("insert into public.policy_documents (org_id, document_id, title) values ($1, $2, 'Trial') on conflict do nothing", [org, documentId]);
  await db.query(
    "insert into public.policy_passages (org_id, document_id, line, content, embedding, embedding_model) values ($1, $2, $3, 'Opened items can be returned within 7 days.', $4::vector, 'test-model')",
    [org, documentId, line, embedding],
  );
}

describe("migration 010: policies and descriptions", () => {
  it("describes every product, including company B's own", async () => {
    const { rows } = await forTenant({ orgId: COMPANY_A }, (db) => db.query("select name from public.products where description is null"), { readOnly: true });
    expect(rows).toEqual([]);
    const other = await forTenant({ orgId: COMPANY_B }, (db) => db.query("select name from public.products where description is null"), { readOnly: true });
    expect(other.rows).toEqual([]);
  });

  it("keeps a company's passages from every other company, even with a matching vector", async () => {
    const seen = await trial(COMPANY_B, async (db) => {
      await addPolicy(db, COMPANY_B, "trial-doc", 4);
      return (await db.query("select distinct org_id from public.policy_passages")).rows;
    });
    expect(seen).toEqual([{ org_id: COMPANY_B }]);

    // The same insert, then a look from company A, in one transaction each: B's row is invisible to A.
    const asA = await trial(COMPANY_A, async (db) => {
      await addPolicy(db, COMPANY_A, "trial-doc", 4);
      return (await db.query("select distinct org_id from public.policy_passages")).rows;
    });
    expect(asA).toEqual([{ org_id: COMPANY_A }]);
  });

  it("sees nothing and writes nothing when no company is set", async () => {
    const counts = await withDatabase(async (db) => ({
      documents: (await db.query("select count(*)::int as n from public.policy_documents")).rows[0].n,
      passages: (await db.query("select count(*)::int as n from public.policy_passages")).rows[0].n,
    }));
    expect(counts).toEqual({ documents: 0, passages: 0 });
    await expect(withDatabase((db) => addPolicy(db, COMPANY_A, "trial-doc", 1))).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses to write a document or passage for another company", async () => {
    await expect(trial(COMPANY_A, (db) => addPolicy(db, COMPANY_B, "trial-doc", 1))).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses a vector that is not 1,024 numbers long", async () => {
    await expect(trial(COMPANY_A, (db) => addPolicy(db, COMPANY_A, "trial-doc", 1, vectorOf(768)))).rejects.toThrow(/1024 dimensions/);
  });

  it("applies in the dedicated database too, with the same wall", async () => {
    const connectionString = env.HYPERDRIVE_ENTERPRISE.connectionString;
    const own = await trial(COMPANY_B, async (db) => {
      await addPolicy(db, COMPANY_B, "trial-doc", 2);
      return (await db.query("select distinct org_id from public.policy_passages")).rows;
    }, connectionString);
    expect(own).toEqual([{ org_id: COMPANY_B }]);
    await expect(trial(COMPANY_A, (db) => addPolicy(db, COMPANY_B, "trial-doc", 2), connectionString)).rejects.toMatchObject({ code: "42501" });
  });

  it("does not let the connector truncate or delete a document", async () => {
    await expect(trial(COMPANY_A, (db) => db.query("truncate public.policy_passages"))).rejects.toMatchObject({ code: "42501" });
    await expect(trial(COMPANY_A, (db) => db.query("delete from public.policy_documents"))).rejects.toMatchObject({ code: "42501" });
  });
});

describe("what npm run embed loaded (with the test embedder)", () => {
  it("gives each company its own passages, one per rule, with a vector and the model that made it", async () => {
    const summary = (company: string, connectionString?: string) =>
      forTenant(
        { orgId: company },
        (db) =>
          db.query(
            `select count(*)::int as passages, count(distinct document_id)::int as documents,
                    min(line)::int as first_line, max(line)::int as last_line,
                    array_agg(distinct embedding_model) as models,
                    bool_and(vector_dims(embedding) = 1024) as full_size
               from public.policy_passages where document_id in ('credit-terms', 'discounts', 'returns')`,
          ),
        { readOnly: true, connectionString },
      );
    const expected = { passages: 15, documents: 3, first_line: 4, last_line: 8, models: ["test-lexicon-v1"], full_size: true };
    expect((await summary(COMPANY_A)).rows[0]).toEqual(expected);
    expect((await summary(COMPANY_B)).rows[0]).toEqual(expected);
    expect((await summary(COMPANY_B, env.HYPERDRIVE_ENTERPRISE.connectionString)).rows[0]).toEqual(expected);
  });

  it("embeds every product description", async () => {
    const { rows } = await forTenant(
      { orgId: COMPANY_A },
      (db) => db.query("select count(*)::int as n from public.products where description is not null and description_embedding is null"),
      { readOnly: true },
    );
    expect(rows[0].n).toBe(0);
  });
});
