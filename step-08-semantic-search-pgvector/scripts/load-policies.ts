// Loads one company's policy documents and product-description embeddings into its database.
// Used by `npm run embed` and by the test setup, so both run exactly this code.
//
// It runs as the owner role. Row-level security still names the company: every transaction sets
// app.tenant_id, and every row is written with its org_id.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "pg";
import { vectorLiteral } from "../src/embeddings.ts";
import { splitPolicy, type PolicyDocument } from "../src/policy-text.ts";

export type PolicyFile = PolicyDocument & { documentId: string };
export type Embedder = (texts: string[]) => Promise<number[][]>;

const DOCUMENT_ID = /^[a-z0-9][a-z0-9_-]*$/;

// Every .md file in a folder is one document, named by its file name: returns.md is "returns".
export async function readPolicyFolder(folder: string): Promise<PolicyFile[]> {
  const names = (await readdir(folder)).filter((name) => name.endsWith(".md")).sort();
  if (names.length === 0) throw new Error("That folder has no .md policy documents.");
  return Promise.all(
    names.map(async (name) => {
      const documentId = name.slice(0, -3);
      if (!DOCUMENT_ID.test(documentId)) throw new Error(`${name}: use lowercase letters, digits, "-" and "_" in a file name.`);
      try {
        return { documentId, ...splitPolicy(await readFile(join(folder, name), "utf8")) };
      } catch (error) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : "could not be read"}`);
      }
    }),
  );
}

export type LoadReport = { documents: number; passages: number; products: number };

// Embeds first, with no transaction open, and writes after: nothing waits on the model while a
// database transaction is held. The write is one transaction, so a failure leaves the company's
// earlier passages exactly as they were.
export async function loadCompany(
  client: Client,
  orgId: string,
  documents: PolicyFile[],
  embedder: Embedder,
  model: string,
): Promise<LoadReport> {
  const actAs = () => client.query("select set_config('app.tenant_id', $1, true)", [orgId]);

  await client.query("begin transaction read only");
  let products: { product_id: number; description: string }[];
  try {
    await actAs();
    products = (
      await client.query<{ product_id: number; description: string }>(
        "select product_id, description from public.products where org_id = $1 and description is not null order by product_id",
        [orgId],
      )
    ).rows;
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }

  const passageTexts = documents.flatMap((doc) => doc.rules.map((rule) => rule.text));
  // Both lists are embedded here, before anything is written.
  const passageVectors = await embedder(passageTexts);
  const productVectors = products.length > 0 ? await embedder(products.map((p) => p.description)) : [];

  await client.query("begin");
  try {
    await actAs();
    let next = 0;
    for (const doc of documents) {
      await client.query(
        `insert into public.policy_documents (org_id, document_id, title) values ($1, $2, $3)
         on conflict (org_id, document_id) do update set title = excluded.title, updated_at = now()`,
        [orgId, doc.documentId, doc.title],
      );
      await client.query("delete from public.policy_passages where org_id = $1 and document_id = $2", [orgId, doc.documentId]);
      for (const rule of doc.rules) {
        await client.query(
          `insert into public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
           values ($1, $2, $3, $4, $5::vector, $6)`,
          [orgId, doc.documentId, rule.line, rule.text, vectorLiteral(passageVectors[next++]!), model],
        );
      }
    }
    for (const [index, product] of products.entries()) {
      await client.query("update public.products set description_embedding = $3::vector where org_id = $1 and product_id = $2", [
        orgId,
        product.product_id,
        vectorLiteral(productVectors[index]!),
      ]);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
  return { documents: documents.length, passages: passageTexts.length, products: products.length };
}
