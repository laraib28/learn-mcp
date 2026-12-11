// The retrieval eval: runs the fixed question set against the same search code the Worker uses
// (src/policy-query.ts), on a throwaway Postgres with pgvector that lives in memory (PGlite) and
// is migrated with the same files Neon gets. Nothing here touches your Neon branches.
//
// It plays both companies, loads their policies with the embedder you choose, then asks each
// question as that company, under the same forced row-level security (the connector role).
// Used by `npm run eval:retrieval` (real model, tunable) and by the test run (test embedder, gated).
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Client } from "pg";
import { modelFor, vectorLiteral, type EmbeddingMode } from "../src/embeddings.ts";
import { nearestPassages, nearestProducts, PASSAGE_LIMIT, type PassageRow, type ProductRow } from "../src/policy-query.ts";
import { loadCompany, readPolicyFolder, type Embedder } from "./load-policies.ts";
import { migrate } from "./migrations.ts";
import { seedCompany } from "./seed.ts";

const root = join(import.meta.dirname, "..");

// ---- The question sets ----

export type Expect = { document: string; line: number } | "abstain";
export type Question = { company: string; question: string; expect: Expect };
export type Gate = { foundInTopThree: number; correctAbstentions: number };
export type EvalSet = { gates: Record<string, Gate | null>; questions: Question[] };

export async function readEvalSet(): Promise<EvalSet> {
  const set = JSON.parse(await readFile(join(root, "evals", "retrieval.json"), "utf8")) as EvalSet;
  const answerable = set.questions.filter((q) => q.expect !== "abstain").length;
  const abstains = set.questions.length - answerable;
  if (set.questions.length !== 12 || answerable !== 10 || abstains !== 2) {
    throw new Error("evals/retrieval.json must hold twelve questions: ten answerable and two that expect abstain.");
  }
  return set;
}

export type ProductQuestion = { question: string; expect: string };
export async function readProductSet(): Promise<{ company: string; questions: ProductQuestion[] }> {
  return JSON.parse(await readFile(join(root, "evals", "product-codes.json"), "utf8"));
}

// ---- A throwaway database, filled like production ----

export type EvalContext = {
  mode: EmbeddingMode;
  embedder: Embedder;
  orgOf: Record<string, string>;
  ask: <T>(company: string, work: (db: Client) => Promise<T>) => Promise<T>;
  close: () => Promise<void>;
};

const DEFAULT_PORT = Number(process.env.EVAL_DB_PORT ?? 55440);
const COMPANIES = ["brightline", "cedar-ridge"];

// port: where this database listens on 127.0.0.1. Two contexts open at once need two ports.
export async function createEvalContext(mode: EmbeddingMode, embedder: Embedder, port = DEFAULT_PORT): Promise<EvalContext> {
  const db = await PGlite.create({ extensions: { vector } });
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 5 });
  await server.start();
  const url = `postgresql://stockroom_app:local-eval-only@127.0.0.1:${port}/postgres?sslmode=disable`;
  const client = new Client({ connectionString: url });
  await client.connect();
  const close = async () => {
    await client.end().catch(() => undefined);
    await server.stop();
    await db.close();
  };

  try {
    const folder = join(root, "db", "migrations");
    const names = (await readdir(folder)).filter((name) => name.endsWith(".sql"));
    await migrate(client, await Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(folder, name), "utf8") }))));

    const orgOf: Record<string, string> = {};
    for (const company of COMPANIES) {
      const orgId = `eval${company.replace(/(^|-)([a-z])/g, (_m, _d, c: string) => c.toUpperCase())}`;
      orgOf[company] = orgId;
      await seedCompany(client, orgId);
      const documents = await readPolicyFolder(join(root, "policies", company));
      await loadCompany(client, orgId, documents, embedder, modelFor(mode));
    }
    // From here every query is the connector role, which row-level security applies to. PGlite has
    // one session, so this lasts until the database is closed.
    await db.exec("set session authorization stockroom_app");

    const ask: EvalContext["ask"] = async (company, work) => {
      await client.query("begin transaction isolation level repeatable read read only");
      try {
        await client.query("select set_config('app.tenant_id', $1, true)", [orgOf[company]!]);
        const out = await work(client);
        await client.query("commit");
        return out;
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    };
    return { mode, embedder, orgOf, ask, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// ---- Asking and scoring ----

export type Asked = { question: Question; rows: PassageRow[] };

// Every question, with its three nearest passages (any score), so a threshold can be applied or
// swept afterwards without asking the model again.
export async function askAll(context: EvalContext, questions: Question[]): Promise<Asked[]> {
  const vectors = await context.embedder(questions.map((q) => q.question));
  const model = modelFor(context.mode);
  const out: Asked[] = [];
  for (const [index, question] of questions.entries()) {
    const text = vectorLiteral(vectors[index]!);
    const rows = await context.ask(question.company, (db) => nearestPassages(db, context.orgOf[question.company]!, text, model));
    out.push({ question, rows });
  }
  return out;
}

export type Outcome = { question: Question; passed: boolean; kind: "answerable" | "abstain"; detail: string };
export type Score = {
  threshold: number;
  foundInTopThree: number;
  answerable: number;
  correctAbstentions: number;
  abstainQuestions: number;
  outcomes: Outcome[];
};

// The tool returns the passages at or above the threshold, so that is what "found" and "abstained" mean.
export function score(asked: Asked[], threshold: number): Score {
  const outcomes: Outcome[] = asked.map(({ question, rows }) => {
    const kept = rows.filter((row) => Number(row.similarity) >= threshold);
    const top = rows[0] ? `${rows[0].document_id}:${rows[0].line} (${Number(rows[0].similarity).toFixed(3)})` : "no passages";
    if (question.expect === "abstain") {
      return { question, kind: "abstain", passed: kept.length === 0, detail: kept.length === 0 ? `abstained; nearest ${top}` : `answered with ${top}` };
    }
    const { document, line } = question.expect;
    const hit = kept.findIndex((row) => row.document_id === document && row.line === line);
    return {
      question,
      kind: "answerable",
      passed: hit >= 0,
      detail: hit >= 0 ? `found at place ${hit + 1} of ${PASSAGE_LIMIT}` : kept.length === 0 ? `abstained; nearest ${top}` : `missed; got ${kept.map((r) => `${r.document_id}:${r.line}`).join(", ")}`,
    };
  });
  const of = (kind: Outcome["kind"]) => outcomes.filter((o) => o.kind === kind);
  return {
    threshold,
    foundInTopThree: of("answerable").filter((o) => o.passed).length,
    answerable: of("answerable").length,
    correctAbstentions: of("abstain").filter((o) => o.passed).length,
    abstainQuestions: of("abstain").length,
    outcomes,
  };
}

// The score of the expected passage for each answerable question, and the best score of each
// question that should abstain. If the lowest of the first is above the highest of the second,
// some threshold gets everything right, and the middle of that gap is the safest one.
export function separation(asked: Asked[]): { lowestAnswer: number | null; highestOffTopic: number | null; suggested: number | null } {
  const answers: number[] = [];
  const off: number[] = [];
  for (const { question, rows } of asked) {
    if (question.expect === "abstain") off.push(rows[0] ? Number(rows[0].similarity) : 0);
    else {
      const { document, line } = question.expect;
      const hit = rows.find((row) => row.document_id === document && row.line === line);
      answers.push(hit ? Number(hit.similarity) : -1); // not in the top three at all
    }
  }
  const lowestAnswer = answers.length ? Math.min(...answers) : null;
  const highestOffTopic = off.length ? Math.max(...off) : null;
  const separable = lowestAnswer !== null && highestOffTopic !== null && lowestAnswer > highestOffTopic;
  return { lowestAnswer, highestOffTopic, suggested: separable ? Math.round(((lowestAnswer + highestOffTopic) / 2) * 1000) / 1000 : null };
}

export const SWEEP = [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75];

// ---- Words beside meaning, for product codes ----

export type CodeResult = { question: string; expect: string; semantic: string[]; words: string[]; hybrid: string[] };

// Reciprocal rank fusion: each list gives 1 / (60 + place) to the products in it, and the scores add.
export function fuse(...lists: string[][]): string[] {
  const scores = new Map<string, number>();
  for (const list of lists) list.forEach((name, place) => scores.set(name, (scores.get(name) ?? 0) + 1 / (60 + place + 1)));
  return [...scores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
}

// Search by words: any word of the query found in the name or description, best match first.
async function wordSearch(db: Client, orgId: string, query: string): Promise<string[]> {
  const terms = [...new Set(query.toLowerCase().match(/[a-z0-9]+/g) ?? [])];
  if (terms.length === 0) return [];
  const { rows } = await db.query<{ name: string }>(
    `select p.name
       from public.products p, to_tsquery('simple', $2) q
      where p.org_id = $1 and to_tsvector('simple', p.name || ' ' || coalesce(p.description, '')) @@ q
      order by ts_rank(to_tsvector('simple', p.name || ' ' || coalesce(p.description, '')), q) desc, p.name
      limit 5`,
    [orgId, terms.join(" | ")],
  );
  return rows.map((row) => row.name);
}

export async function compareProductCodes(context: EvalContext, company: string, questions: ProductQuestion[]): Promise<CodeResult[]> {
  const vectors = await context.embedder(questions.map((q) => q.question));
  const out: CodeResult[] = [];
  for (const [index, { question, expect }] of questions.entries()) {
    const orgId = context.orgOf[company]!;
    const text = vectorLiteral(vectors[index]!);
    const semantic = (await context.ask(company, (db) => nearestProducts(db, orgId, text, 5))).map((row: ProductRow) => row.name);
    const words = await context.ask(company, (db) => wordSearch(db, orgId, question));
    out.push({ question, expect, semantic, words, hybrid: fuse(semantic, words) });
  }
  return out;
}

export type CodeSummary = Record<"semantic" | "words" | "hybrid", { top1: number; top3: number }>;
export function summarizeCodes(results: CodeResult[]): { summary: CodeSummary; hybridHelps: boolean } {
  const tally = (key: "semantic" | "words" | "hybrid") => ({
    top1: results.filter((r) => r[key][0] === r.expect).length,
    top3: results.filter((r) => r[key].slice(0, 3).includes(r.expect)).length,
  });
  const summary = { semantic: tally("semantic"), words: tally("words"), hybrid: tally("hybrid") };
  // Hybrid earns its place only if it finds more of the right products than meaning alone.
  const hybridHelps = summary.hybrid.top1 > summary.semantic.top1 || summary.hybrid.top3 > summary.semantic.top3;
  return { summary, hybridHelps };
}
