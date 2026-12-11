import { describe, expect, it, vi } from "vitest";
import {
  checkVectors,
  EMBEDDING_DIMENSIONS,
  embed,
  embeddingMode,
  embedOverRest,
  testEmbed,
  vectorLiteral,
  WORKERS_AI_MODEL,
} from "../src/embeddings";

const cosine = (a: number[], b: number[]) => a.reduce((sum, n, i) => sum + n * b[i]!, 0);
const full = (value = 0.5) => new Array<number>(EMBEDDING_DIMENSIONS).fill(value);

describe("checkVectors: fails loudly unless every vector has 1,024 numbers", () => {
  it("accepts the binding's shape and the REST shape", () => {
    expect(checkVectors({ data: [full(), full()] }, 2)).toHaveLength(2);
    expect(checkVectors({ result: { data: [full()] } }, 1)).toHaveLength(1);
  });

  it.each([
    ["a vector that is too short", { data: [new Array(768).fill(0.1)] }, 1, /has 768 numbers; expected 1024/],
    ["a vector that is too long", { data: [new Array(1025).fill(0.1)] }, 1, /has 1025 numbers/],
    ["one bad vector among good ones", { data: [full(), new Array(3).fill(0)] }, 2, /Embedding 1 has 3 numbers/],
    ["a missing vector", { data: [full()] }, 2, /Asked for 2 embeddings and got 1/],
    ["no data at all", {}, 1, /no list of vectors/],
    ["a response that is not an object", null, 1, /no list of vectors/],
    ["a vector that holds NaN", { data: [[...full().slice(1), Number.NaN]] }, 1, /not a finite number/],
    ["a vector that holds text", { data: [[...full().slice(1), "0.1"]] }, 1, /not a finite number/],
  ])("refuses %s", (_name, response, count, message) => {
    expect(() => checkVectors(response, count)).toThrow(message);
  });

  it("makes a pgvector literal of exactly 1,024 numbers, and refuses anything else", () => {
    expect(vectorLiteral(full(0.25)).split(",")).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(() => vectorLiteral([1, 2, 3])).toThrow(/expected 1024/);
  });
});

describe("the test embedder", () => {
  it("is deterministic, 1,024 numbers long and unit length", () => {
    const a = testEmbed("Can I give a new customer a discount?");
    expect(a).toEqual(testEmbed("Can I give a new customer a discount?"));
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(cosine(a, a)).toBeCloseTo(1, 10);
  });

  it("puts texts with the same meaning close together and different ones far apart", () => {
    const question = testEmbed("Do we need a PO for a repair?");
    expect(cosine(question, testEmbed("A purchase order is needed for any repair."))).toBeGreaterThan(0.5);
    expect(cosine(question, testEmbed("Chilled drinks cannot be returned."))).toBeLessThan(0.1);
    // Same idea, different words.
    expect(cosine(testEmbed("a refund for opened items"), testEmbed("Opened items can be returned"))).toBeGreaterThan(0.4);
  });

  it("refuses empty text", () => {
    expect(() => testEmbed("   ")).toThrow(/empty/);
  });
});

describe("embed(): which embedder runs", () => {
  it("uses the test embedder, and never touches the AI binding, when EMBEDDINGS is test", async () => {
    const run = vi.fn();
    const vectors = await embed({ EMBEDDINGS: "test", AI: { run } }, ["one", "two"]);
    expect(vectors).toHaveLength(2);
    expect(run).not.toHaveBeenCalled();
  });

  it("calls bge-m3 through the AI binding, in batches of 20, and checks every answer", async () => {
    const run = vi.fn(async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => full()) }));
    const texts = Array.from({ length: 45 }, (_, i) => `rule ${i}`);
    const vectors = await embed({ EMBEDDINGS: "workers-ai", AI: { run } }, texts);
    expect(vectors).toHaveLength(45);
    expect(run.mock.calls.map(([model, input]) => [model, input.text.length])).toEqual([
      [WORKERS_AI_MODEL, 20],
      [WORKERS_AI_MODEL, 20],
      [WORKERS_AI_MODEL, 5],
    ]);
  });

  it("fails when the model returns vectors of another length", async () => {
    const run = async () => ({ data: [new Array(768).fill(0.1)] });
    await expect(embed({ EMBEDDINGS: "workers-ai", AI: { run } }, ["x"])).rejects.toThrow(/768 numbers/);
  });

  it("fails when the AI binding is missing, and for an unknown EMBEDDINGS value", async () => {
    await expect(embed({ EMBEDDINGS: "workers-ai" }, ["x"])).rejects.toThrow(/AI binding/);
    await expect(embed({ EMBEDDINGS: "fake" }, ["x"])).rejects.toThrow(/must be/);
    await expect(embed({}, ["x"])).rejects.toThrow(/must be/);
    expect(() => embeddingMode(undefined)).toThrow();
  });

  it("refuses empty text before calling anything", async () => {
    const run = vi.fn();
    await expect(embed({ EMBEDDINGS: "workers-ai", AI: { run } }, ["ok", " "])).rejects.toThrow(/empty/);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("embedOverRest (the embed script)", () => {
  const credentials = { accountId: "0123456789abcdef0123456789abcdef", token: "never-log-this-token" };

  it("posts to the model's address with the token, and reads the wrapped answer", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ success: true, result: { data: [full()] } }));
    const vectors = await embedOverRest(credentials, ["one"], fetchImpl as unknown as typeof fetch);
    expect(vectors).toHaveLength(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${credentials.accountId}/ai/run/@cf/baai/bge-m3`);
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${credentials.token}`);
    expect(JSON.parse(init.body as string)).toEqual({ text: ["one"] });
  });

  it("reports only the status when it fails, never the token or the texts", async () => {
    const fetchImpl = async () => new Response("secret body", { status: 403 });
    const error = await embedOverRest(credentials, ["private rule text"], fetchImpl as unknown as typeof fetch).catch((e: Error) => e);
    expect((error as Error).message).toBe("Workers AI answered with status 403.");
    expect((error as Error).message).not.toMatch(/never-log-this|private rule|secret body/);
  });

  it("refuses an account ID that is not 32 hex characters", async () => {
    await expect(embedOverRest({ ...credentials, accountId: "my-account" }, ["x"])).rejects.toThrow(/32-character/);
  });
});
