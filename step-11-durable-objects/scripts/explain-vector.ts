// `npm run explain:vector`: shows with EXPLAIN whether the policy search uses a vector index, first
// at this step's real size (30 passages) and then with thousands of rows, with and without the HNSW
// index from migration 011. It runs on an in-memory Postgres with pgvector (PGlite), under the same
// forced row-level security as the Worker, so it touches nothing of yours and needs no network.
//   npm run explain:vector                  3,000 extra rows
//   EXPLAIN_ROWS=10000 npm run explain:vector   more rows (slower to build)
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { TEST_MODEL, testEmbed, vectorLiteral } from "../src/embeddings.ts";
import { NEAREST_PASSAGES_SQL } from "../src/policy-query.ts";
import { splitPolicy } from "../src/policy-text.ts";

const root = join(import.meta.dirname, "..");
const EXTRA = Number(process.env.EXPLAIN_ROWS ?? 3000);
const COMPANIES = 6; // the extra rows are spread over this many companies
const REAL = "brightline"; // a company with the real 15 passages

// The search itself, exactly as the Worker runs it.
const SEARCH = NEAREST_PASSAGES_SQL;

const db = await PGlite.create({ extensions: { vector } });
const migrations = (await readdir(join(root, "db", "migrations"))).filter((n) => n.endsWith(".sql")).sort();
const indexFile = migrations.find((n) => n.startsWith("011_"));
if (!indexFile) throw new Error("db/migrations has no 011_ index migration.");
for (const name of migrations.filter((n) => n !== indexFile)) await db.exec(await readFile(join(root, "db", "migrations", name), "utf8"));

// ---- Data: the real policies, then lots of random rows ----

for (const company of [REAL, "cedar-ridge"]) {
  const folder = join(root, "policies", company);
  for (const file of (await readdir(folder)).filter((n) => n.endsWith(".md"))) {
    const id = file.slice(0, -3);
    const doc = splitPolicy(await readFile(join(folder, file), "utf8"));
    await db.query("insert into public.policy_documents (org_id, document_id, title) values ($1, $2, $3)", [company, id, doc.title]);
    for (const rule of doc.rules) {
      await db.query(
        "insert into public.policy_passages (org_id, document_id, line, content, embedding, embedding_model) values ($1, $2, $3, $4, $5::vector, $6)",
        [company, id, rule.line, rule.text, vectorLiteral(testEmbed(rule.text)), TEST_MODEL],
      );
    }
  }
}
const question = vectorLiteral(testEmbed("Can I give a new customer a discount on their first order?"));

// Runs one statement as the connector role, with the company set, like a tool call.
async function asCompany<T>(org: string, work: () => Promise<T>): Promise<T> {
  await db.exec("begin read only; set local role stockroom_app");
  try {
    await db.query("select set_config('app.tenant_id', $1, true)", [org]);
    return await work();
  } finally {
    await db.exec("rollback");
  }
}

async function plan(org: string, label: string, settings: string[] = []): Promise<void> {
  const lines = (await asCompany(org, async () => {
    for (const s of settings) await db.exec(s);
    const { rows } = await db.query<{ "QUERY PLAN": string }>(`explain (analyze, costs off, timing off, summary on) ${SEARCH}`, [question, org, TEST_MODEL]);
    return rows.map((r) => r["QUERY PLAN"]);
  })).map((l) => l.replace(/\'\[[^\]]*\]\'::vector/g, "$question"));
  const scan = lines.find((l) => /Index Scan|Seq Scan|Bitmap/.test(l))?.trim() ?? "";
  const rowsBack = lines.find((l) => /Limit/.test(l) && /actual/.test(l))?.match(/rows=(\d+)/)?.[1] ?? "?";
  const time = lines.find((l) => /Execution Time/.test(l))?.trim() ?? "";
  console.log(`\n--- ${label}\n${lines.filter((l) => /Scan on|Scan using|Execution Time/.test(l)).map((l) => `    ${l.trim()}`).join("\n")}`);
  console.log(`    => ${scan.replace(/\s+\(.*$/, "")}; ${rowsBack} rows returned; ${time}`);
}

async function sizes(): Promise<void> {
  const { rows } = await db.query<Record<string, string>>(`
    select count(*)::int as passages,
           pg_size_pretty(pg_relation_size('public.policy_passages')) as table_size,
           pg_size_pretty(pg_total_relation_size('public.policy_passages') - pg_relation_size('public.policy_passages')) as indexes_and_toast,
           (select pg_column_size(embedding) from public.policy_passages limit 1) as bytes_per_vector from public.policy_passages`);
  console.table(rows);
}

// ---- 1. This step's real size ----

await db.exec("analyze");
console.log(`==== 1. This step's size: ${(await db.query<{ n: number }>("select count(*)::int as n from public.policy_passages")).rows[0]!.n} passages, no vector index`);
await plan(REAL, "search, no vector index");
await db.exec(await readFile(join(root, "db", "migrations", indexFile), "utf8"));
await db.exec("analyze");
await plan(REAL, "search, HNSW index exists (the planner chooses)");
await plan(REAL, "search, HNSW index exists, sequential scans switched off (forces the index, to see it used)", ["set local enable_seqscan = off"]);

// ---- 2. Many rows ----

if (EXTRA > 0) {
  const perCompany = Math.ceil(EXTRA / COMPANIES);
  console.log(`\n==== 2. After adding ${perCompany * COMPANIES} random passages for ${COMPANIES} other companies (${perCompany} each)`);
  await db.exec("drop index public.policy_passages_embedding_hnsw"); // build it after the load, which is faster
  console.time("insert");
  for (let c = 1; c <= COMPANIES; c++) {
    await db.query("insert into public.policy_documents (org_id, document_id, title) values ($1, 'bulk', 'Bulk')", [`bulk${c}`]);
    for (let g = 1; g <= perCompany; g++) {
      const v = Array.from({ length: 1024 }, () => (Math.random() * 2 - 1).toFixed(3));
      await db.query(
        "insert into public.policy_passages (org_id, document_id, line, content, embedding, embedding_model) values ($1, 'bulk', $2, $3, $4::vector, $5)",
        [`bulk${c}`, g, `Random rule ${g}`, `[${v.join(",")}]`, TEST_MODEL],
      );
    }
  }
  console.timeEnd("insert");
  await db.exec("analyze");
  await sizes();
  await plan("bulk1", "a company with many rows, NO vector index");
  console.time("build the HNSW index");
  await db.exec(await readFile(join(root, "db", "migrations", indexFile), "utf8"));
  console.timeEnd("build the HNSW index");
  await db.exec("analyze");
  await sizes();

  await plan("bulk1", "a company with many rows, HNSW index exists (the planner chooses)");
  await plan("bulk1", "same, sequential scans off (still not the vector index: the company key is cheaper)", ["set local enable_seqscan = off"]);
  await plan(REAL, "the small company (15 passages) among thousands, planner chooses");
}

console.log("\nDone.");
await db.close();
