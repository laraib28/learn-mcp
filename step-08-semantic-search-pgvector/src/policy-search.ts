import { env } from "cloudflare:workers";
import { embed, embeddingMode, modelFor, vectorLiteral, type EmbeddingMode } from "./embeddings";
import { nearestPassages, nearestProducts, POLICY_THRESHOLD, round, shapePassages, type PolicyAnswer, type ProductRow } from "./policy-query";
import type { TenantContext } from "./tenant";
import { tenantTransaction } from "./tenant-router";

// Search by meaning, for the signed-in company only.
//
// How the company stays out of reach of the caller:
//   * the company is tenant.orgId, from the verified token; no tool argument names a company;
//   * every query runs through tenantTransaction, in the company's own database, with
//     app.tenant_id set for that transaction, so forced row-level security applies;
//   * each query ALSO says org_id = $2 (the same company), a second wall that holds even if a
//     policy were ever dropped;
//   * the vector and the company sit on the same row, so the filter and the nearest-neighbour
//     order happen in one query.
//
// The question is embedded BEFORE the transaction opens, so no database connection waits on the model.


// The passage search lives in policy-query.ts, free of the Worker runtime, so the retrieval eval
// runs the very same SQL and threshold rule. These re-exports keep this file the one place tools import from.
export { PASSAGE_LIMIT, POLICY_THRESHOLD, shapePassages } from "./policy-query";
export type { Passage, PassageRow, PolicyAnswer } from "./policy-query";

export const PRODUCT_LIMIT = 5;

// Like the policy threshold, tuned on a question set; see POLICY_THRESHOLD.
export const PRODUCT_THRESHOLD: Record<EmbeddingMode, number> = { test: 0.3, "workers-ai": 0.5 };

// Finds the passages of the signed-in company nearest in meaning to the question.
export async function searchPolicy(tenant: TenantContext, question: string): Promise<PolicyAnswer> {
  const mode = embeddingMode(env.EMBEDDINGS);
  const model = modelFor(mode);
  const [vector] = await embed(env as unknown as Parameters<typeof embed>[0], [question]);
  const literal = vectorLiteral(vector!);

  return tenantTransaction(
    tenant,
    async (db) => {
      const rows = await nearestPassages(db, tenant.orgId, literal, model);
      if (rows.length > 0) return shapePassages(rows, POLICY_THRESHOLD[mode]);

      // Nothing from this model. Either the company has no policies, or they were embedded with
      // another model, which can't be compared with this question (see embeddings.ts).
      const other = await db.query<{ embedding_model: string }>(
        "select embedding_model from public.policy_passages where org_id = $1 limit 1",
        [tenant.orgId],
      );
      return other.rows[0] ? { kind: "wrong_model" as const, embeddedWith: other.rows[0].embedding_model } : { kind: "no_documents" as const };
    },
    { readOnly: true },
  );
}

export type Product = { productId: number; name: string; category: string; listPrice: number; description: string; similarity: number };

export function shapeProducts(rows: ProductRow[], threshold: number): Product[] {
  return rows
    .filter((row) => Number(row.similarity) >= threshold)
    .map((row) => ({
      productId: row.product_id,
      name: row.name,
      category: row.category,
      listPrice: Number(row.list_price),
      description: row.description,
      similarity: round(Number(row.similarity)),
    }));
}

// Finds the signed-in company's products whose descriptions are nearest in meaning to the query.
export async function findProducts(tenant: TenantContext, query: string, limit: number): Promise<Product[]> {
  const mode = embeddingMode(env.EMBEDDINGS);
  const [vector] = await embed(env as unknown as Parameters<typeof embed>[0], [query]);
  const literal = vectorLiteral(vector!);

  return tenantTransaction(
    tenant,
    async (db) => {
      const rows = await nearestProducts(db, tenant.orgId, literal, limit);
      return shapeProducts(rows, PRODUCT_THRESHOLD[mode]);
    },
    { readOnly: true },
  );
}
