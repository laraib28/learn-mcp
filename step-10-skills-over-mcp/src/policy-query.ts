// The policy search itself: the SQL and the threshold rule. It imports nothing at runtime, so the
// Worker (policy-search.ts) and the retrieval eval (scripts/retrieval-eval.ts) run exactly this code.
import type { EmbeddingMode } from "./embeddings";

export const PASSAGE_LIMIT = 3;

// The lowest similarity (1 - cosine distance) accepted, for each embedder. Below it, a search says
// it found nothing close enough instead of offering the nearest wrong thing.
// workers-ai (bge-m3), tuned on evals/retrieval.json on 2026-12-12: the lowest score of an expected
// passage was 0.623 and the highest score of a question that must abstain was 0.559, so 0.59 sits in
// the middle of that gap (about 0.03 from each side: rerun npm run eval:retrieval after any policy change).
export const POLICY_THRESHOLD: Record<EmbeddingMode, number> = { test: 0.3, "workers-ai": 0.59 };

export type Passage = {
  document: string;
  title: string;
  line: number;
  similarity: number;
  text: string;
  citation: string;
};

export type PassageRow = { document_id: string; title: string; line: number; content: string; similarity: number };

// What the pg driver, PGlite over a socket, or a transaction callback offers: just query().
export type Queryable = { query<R = unknown>(text: string, values?: unknown[]): Promise<{ rows: R[] }> };

export const round = (n: number) => Math.round(n * 1000) / 1000;

// The nearest passages are picked in a subquery that reads one table and orders by the distance
// itself, with LIMIT: that is the only shape a vector index can serve (the join to the title comes
// after, on three rows). org_id is named here in addition to row-level security: a second wall.
export const NEAREST_PASSAGES_SQL = `select n.document_id, d.title, n.line, n.content, n.similarity
       from (select p.org_id, p.document_id, p.line, p.content, 1 - (p.embedding <=> $1::vector) as similarity
               from public.policy_passages p
              where p.org_id = $2 and p.embedding_model = $3
              order by p.embedding <=> $1::vector
              limit ${PASSAGE_LIMIT}) n
       join public.policy_documents d on d.org_id = n.org_id and d.document_id = n.document_id
      order by n.similarity desc`;

// The three nearest passages of one company by this model, closest first, whatever their score.
export async function nearestPassages(db: Queryable, orgId: string, vectorText: string, model: string): Promise<PassageRow[]> {
  const { rows } = await db.query<PassageRow>(NEAREST_PASSAGES_SQL, [vectorText, orgId, model]);
  return rows;
}

export type PolicyAnswer =
  | { kind: "passages"; passages: Passage[] }
  | { kind: "abstained"; closest: number | null }
  | { kind: "no_documents" }
  | { kind: "wrong_model"; embeddedWith: string };

// Decides what a search returns from the rows the database gave. Pure, so the threshold and the
// shape of a citation are tested without a database.
export function shapePassages(rows: PassageRow[], threshold: number): PolicyAnswer {
  const close = rows.filter((row) => Number(row.similarity) >= threshold);
  if (close.length === 0) return { kind: "abstained", closest: rows[0] ? round(Number(rows[0].similarity)) : null };
  return {
    kind: "passages",
    passages: close.map((row) => ({
      document: row.document_id,
      title: row.title,
      line: row.line,
      similarity: round(Number(row.similarity)),
      text: row.content,
      citation: `${row.title}, line ${row.line} (${row.document_id})`,
    })),
  };
}

export type ProductRow = { product_id: number; name: string; category: string; list_price: string; description: string; similarity: number };

// The products of one company whose descriptions are nearest in meaning, closest first, whatever
// their score. Same two walls as nearestPassages.
export async function nearestProducts(db: Queryable, orgId: string, vectorText: string, limit: number): Promise<ProductRow[]> {
  const { rows } = await db.query<ProductRow>(
    `select p.product_id, p.name, c.name as category, p.list_price, p.description,
            1 - (p.description_embedding <=> $1::vector) as similarity
       from public.products p
       join public.categories c on c.org_id = p.org_id and c.category_id = p.category_id
      where p.org_id = $2 and p.description_embedding is not null
      order by p.description_embedding <=> $1::vector
      limit $3`,
    [vectorText, orgId, limit],
  );
  return rows;
}
