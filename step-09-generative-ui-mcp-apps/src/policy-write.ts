import { env } from "cloudflare:workers";
import { embed, embeddingMode, modelFor, vectorLiteral } from "./embeddings";
import { splitPolicy, type PolicyDocument } from "./policy-text";
import type { TenantContext } from "./tenant";
import { tenantTransaction } from "./tenant-router";

// Adding or replacing one policy document for the signed-in company. The tool checks the caller is
// an admin before anything here runs.

// Limits, so one call can't make a huge embedding bill or a huge transaction.
export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 100;
export const MAX_RULE_CHARS = 1_000;

// A problem the admin can fix by editing the document. Its message is safe to show.
export class PolicyRejected extends Error {}

// Splits the document and applies the limits. Nothing is embedded or written yet.
export function prepareDocument(content: string): PolicyDocument {
  if (content.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyRejected(
      `The document is ${content.length.toLocaleString("en-US")} characters; the limit is ${MAX_DOCUMENT_CHARS.toLocaleString("en-US")}. Split it into several documents, one per topic, and add each with its own documentId.`,
    );
  }
  let doc: PolicyDocument;
  try {
    doc = splitPolicy(content);
  } catch (error) {
    throw new PolicyRejected(error instanceof Error ? error.message : "The document could not be read.");
  }
  if (doc.rules.length > MAX_RULES) {
    throw new PolicyRejected(`The document has ${doc.rules.length} rules; the limit is ${MAX_RULES}. Split it into several documents and add each with its own documentId.`);
  }
  const long = doc.rules.find((rule) => rule.text.length > MAX_RULE_CHARS);
  if (long) {
    throw new PolicyRejected(`The rule on line ${long.line} is ${long.text.length.toLocaleString("en-US")} characters; the limit is ${MAX_RULE_CHARS.toLocaleString("en-US")}. Split it into shorter rules, one idea each.`);
  }
  return doc;
}

export type ReplaceReport = { replaced: boolean; removed: number; added: number };

// Replaces the previous version of the document in ONE transaction: the document row, the old
// passages' removal and the new passages' insertion commit together, or (if anything fails) none
// of them does and the old version stays exactly as it was.
export async function replaceDocument(
  tenant: Pick<TenantContext, "orgId" | "placement">,
  documentId: string,
  doc: PolicyDocument,
  vectors: number[][],
  model: string,
): Promise<ReplaceReport> {
  if (vectors.length !== doc.rules.length) throw new Error("There must be one vector for every rule.");
  const { orgId } = tenant;
  return tenantTransaction(tenant, async (db) => {
    const existing = await db.query("select 1 from public.policy_documents where org_id = $1 and document_id = $2", [orgId, documentId]);
    await db.query(
      `insert into public.policy_documents (org_id, document_id, title) values ($1, $2, $3)
       on conflict (org_id, document_id) do update set title = excluded.title, updated_at = now()`,
      [orgId, documentId, doc.title],
    );
    const removed = await db.query("delete from public.policy_passages where org_id = $1 and document_id = $2", [orgId, documentId]);
    for (const [index, rule] of doc.rules.entries()) {
      await db.query(
        `insert into public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         values ($1, $2, $3, $4, $5::vector, $6)`,
        [orgId, documentId, rule.line, rule.text, vectorLiteral(vectors[index]!), model],
      );
    }
    return { replaced: (existing.rowCount ?? 0) > 0, removed: removed.rowCount ?? 0, added: doc.rules.length };
  });
}

// Embeds first, with no transaction open, so no connection waits on the model.
export async function saveDocument(tenant: TenantContext, documentId: string, doc: PolicyDocument): Promise<ReplaceReport> {
  const mode = embeddingMode(env.EMBEDDINGS);
  const vectors = await embed(env as unknown as Parameters<typeof embed>[0], doc.rules.map((rule) => rule.text));
  return replaceDocument(tenant, documentId, doc, vectors, modelFor(mode));
}
