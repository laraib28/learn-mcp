// Turning text into embeddings, for passages and for questions.
//
// THE SAME MODEL MUST EMBED BOTH SIDES. An embedding is a position in a space that one model
// invented for itself: its 1,024 numbers mean nothing outside that model. Put a passage from model
// A and a question from model B side by side and the distance between them is arbitrary, so the
// "nearest" passage is close to random, and nothing fails: you just get confident wrong answers.
// Even two models with vectors of the same length are not comparable. So every passage stores the
// model that made it (embedding_model), and a search reads only the passages made by the model
// that embeds its question.
//
// This file imports nothing from the Worker runtime or from other files, so the Worker, the
// `npm run embed` script and the tests all run exactly this code.

export const EMBEDDING_DIMENSIONS = 1024;
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
export const TEST_MODEL = "test-lexicon-v1";

export type EmbeddingMode = "workers-ai" | "test";

// The only two values of the EMBEDDINGS variable. Anything else is a mistake, never a fallback:
// quietly using the test embedder in production would make every search meaningless.
export function embeddingMode(value: unknown): EmbeddingMode {
  if (value === "workers-ai" || value === "test") return value;
  throw new Error('EMBEDDINGS must be "workers-ai" or "test".');
}

export function modelFor(mode: EmbeddingMode): string {
  return mode === "test" ? TEST_MODEL : WORKERS_AI_MODEL;
}

// ---- Checking what comes back ----

// Fails loudly unless there is one vector per text and every vector is exactly 1,024 finite
// numbers. A model change that shortened vectors would otherwise fail later, inside Postgres, or
// worse, be padded or cut by something on the way. Errors never quote the text or the response.
export function checkVectors(raw: unknown, expectedCount: number): number[][] {
  const body = raw as { result?: { data?: unknown }; data?: unknown } | null | undefined;
  // The binding returns { data }, the REST API wraps it as { result: { data } }.
  const data = body?.result?.data ?? body?.data;
  if (!Array.isArray(data)) throw new Error("The embeddings response has no list of vectors.");
  if (data.length !== expectedCount) {
    throw new Error(`Asked for ${expectedCount} embeddings and got ${data.length}.`);
  }
  data.forEach((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const got = Array.isArray(vector) ? vector.length : "no";
      throw new Error(`Embedding ${index} has ${got} numbers; expected ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding ${index} holds a value that is not a finite number.`);
    }
  });
  return data as number[][];
}

// pgvector reads a vector as text like [0.1,0.2,...]. Checked again here, so nothing of the wrong
// length ever reaches a query.
export function vectorLiteral(vector: readonly number[]): string {
  checkVectors({ data: [vector] }, 1);
  return `[${vector.join(",")}]`;
}

// ---- The test embedder ----

// Deterministic, offline, and the same in every runtime: it is not a model. It reduces each word
// to a rough stem, adds the words a few phrases stand for (so "PO" and "purchase order" meet),
// drops filler words, and counts each remaining word in one of 1,024 slots chosen by a hash.
// Texts that share words point the same way; texts that share none are about 90 degrees apart.
// It proves the wiring (company, citations, threshold, abstaining), not how good a real model is.
const STOP_WORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its may me my no not of on or our so than that the their them then there these they this to up us was we what when where which who will with you your".split(" "),
);

// Keys are stems (what stem() makes of the word, so "chilled" is "chill"). Each stands for the words after it too.
const MEANS: Record<string, string[]> = {
  po: ["purchase", "order"],
  refund: ["return", "money"],
  rebate: ["discount"],
  markdown: ["discount"],
  reduction: ["discount"],
  cheaper: ["discount"],
  bill: ["invoice"],
  owe: ["payment", "credit"],
  pay: ["payment"],
  unpaid: ["payment", "overdue"],
  late: ["overdue"],
  unseal: ["open"],
  broken: ["damage", "faulty"],
  defective: ["faulty"],
  fridge: ["cold"],
  refrigerat: ["cold"],
  chill: ["cold"],
  frozen: ["cold"],
  freezer: ["cold"],
};

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function slotOf(token: string): number {
  // FNV-1a, 32 bits.
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % EMBEDDING_DIMENSIONS;
}

export function testEmbed(text: string): number[] {
  if (typeof text !== "string" || text.trim() === "") throw new Error("Cannot embed empty text.");
  const tokens = (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((word) => !STOP_WORDS.has(word))
    .map(stem)
    .flatMap((word) => [word, ...(MEANS[word] ?? [])]);
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const token of tokens.length > 0 ? tokens : ["(nothing)"]) vector[slotOf(token)]! += 1;
  const length = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
  return vector.map((n) => n / length);
}

// ---- Asking for embeddings ----

// What the AI binding offers, as far as this file needs it.
export type AiBinding = { run(model: string, input: { text: string[] }): Promise<unknown> };

// Small batches, and the count and size of every answer is checked.
const BATCH_SIZE = 20;

async function inBatches(texts: string[], run: (batch: string[]) => Promise<number[][]>): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) out.push(...(await run(texts.slice(i, i + BATCH_SIZE))));
  return out;
}

function refuseEmpty(texts: string[]): void {
  if (texts.some((text) => typeof text !== "string" || text.trim() === "")) throw new Error("Cannot embed empty text.");
}

// The Worker's helper: embeds texts with the embedder EMBEDDINGS names. Call it BEFORE opening a
// database transaction, so no connection waits on the model.
export async function embed(env: { EMBEDDINGS?: string; AI?: AiBinding }, texts: string[]): Promise<number[][]> {
  const mode = embeddingMode(env.EMBEDDINGS);
  refuseEmpty(texts);
  if (mode === "test") return texts.map(testEmbed);
  const ai = env.AI;
  if (!ai) throw new Error("The AI binding is not set.");
  return inBatches(texts, async (batch) => checkVectors(await ai.run(WORKERS_AI_MODEL, { text: batch }), batch.length));
}

// The same model over Cloudflare's REST API, for the embed script that runs on your computer.
export async function embedOverRest(
  credentials: { accountId: string; token: string },
  texts: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<number[][]> {
  refuseEmpty(texts);
  if (!/^[0-9a-f]{32}$/i.test(credentials.accountId)) throw new Error("WORKERS_AI_ACCOUNT_ID must be the 32-character account ID.");
  const url = `https://api.cloudflare.com/client/v4/accounts/${credentials.accountId}/ai/run/${WORKERS_AI_MODEL}`;
  return inBatches(texts, async (batch) => {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { authorization: `Bearer ${credentials.token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: batch }),
      signal: AbortSignal.timeout(60_000),
    });
    // Only the status goes into the error: never the token, the texts or the response body.
    if (!response.ok) throw new Error(`Workers AI answered with status ${response.status}.`);
    return checkVectors(await response.json(), batch.length);
  });
}
