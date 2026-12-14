// The retrieval question set as a test: if a change makes search find fewer of the right passages,
// or answer where it should abstain, this fails the build (book lesson 19.16). It runs with the test
// embedder, so no network and no Cloudflare login. The real model is measured with
// `npm run eval:retrieval`.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testEmbed } from "../../src/embeddings";
import { POLICY_THRESHOLD } from "../../src/policy-query";
import { splitPolicy } from "../../src/policy-text";
import {
  askAll,
  compareProductCodes,
  createEvalContext,
  fuse,
  readEvalSet,
  readProductSet,
  score,
  separation,
  summarizeCodes,
  type Asked,
  type EvalContext,
  type EvalSet,
} from "../../scripts/retrieval-eval";

let set: EvalSet;
let context: EvalContext;
let asked: Asked[];

beforeAll(async () => {
  set = await readEvalSet();
  context = await createEvalContext("test", async (texts) => texts.map(testEmbed));
  asked = await askAll(context, set.questions);
});

afterAll(async () => {
  await context?.close();
});

describe("the question set", () => {
  it("has six questions per company: five the policies answer and one they don't", () => {
    for (const company of ["brightline", "cedar-ridge"]) {
      const mine = set.questions.filter((q) => q.company === company);
      expect(mine).toHaveLength(6);
      expect(mine.filter((q) => q.expect === "abstain")).toHaveLength(1);
    }
  });

  it("expects only passages that exist, at the line the policy puts them", async () => {
    for (const q of set.questions) {
      if (q.expect === "abstain") continue;
      const source = await readFile(join(import.meta.dirname, "..", "..", "policies", q.company, `${q.expect.document}.md`), "utf8");
      expect(splitPolicy(source).rules.map((r) => r.line), `${q.company} ${q.question}`).toContain(q.expect.line);
    }
  });

  it("asks each question in the user's own words, not the policy's", async () => {
    // A question copied from a rule would make the eval a test of word matching.
    for (const q of set.questions) {
      if (q.expect === "abstain") continue;
      const folder = join(import.meta.dirname, "..", "..", "policies", q.company);
      for (const name of await readdir(folder)) {
        for (const rule of splitPolicy(await readFile(join(folder, name), "utf8")).rules) {
          expect(rule.text.toLowerCase().includes(q.question.toLowerCase().replace(/\?$/, ""))).toBe(false);
        }
      }
    }
  });
});

describe("retrieval with the test embedder", () => {
  it("finds the right passage in the top three, and abstains where it should, at or above the recorded gate", () => {
    const gate = set.gates.test;
    expect(gate, "evals/retrieval.json needs a gate for the test embedder").toBeTruthy();
    const result = score(asked, POLICY_THRESHOLD.test);
    expect(result.outcomes.filter((o) => !o.passed).map((o) => `${o.question.question}: ${o.detail}`)).toEqual([]);
    expect(result.foundInTopThree).toBeGreaterThanOrEqual(gate!.foundInTopThree);
    expect(result.correctAbstentions).toBeGreaterThanOrEqual(gate!.correctAbstentions);
  });

  it("uses a threshold inside the range the question set supports", () => {
    const gap = separation(asked);
    expect(gap.suggested).not.toBeNull();
    expect(POLICY_THRESHOLD.test).toBeGreaterThan(gap.highestOffTopic!);
    expect(POLICY_THRESHOLD.test).toBeLessThanOrEqual(gap.lowestAnswer!);
  });

  it("would fail the build if the threshold were set too high (found drops) or too low (abstentions drop)", () => {
    const gate = set.gates.test!;
    expect(score(asked, 0.9).foundInTopThree).toBeLessThan(gate.foundInTopThree);
    expect(score(asked, 0).correctAbstentions).toBeLessThan(gate.correctAbstentions);
  });
});

describe("a search that got worse is caught", () => {
  it("scores below the gate when every text gets the same embedding", async () => {
    const broken = await createEvalContext("test", async (texts) => texts.map(() => testEmbed("everything is the same")), 55441);
    try {
      const result = score(await askAll(broken, set.questions), POLICY_THRESHOLD.test);
      const gate = set.gates.test!;
      expect(result.foundInTopThree < gate.foundInTopThree || result.correctAbstentions < gate.correctAbstentions).toBe(true);
    } finally {
      await broken.close();
    }
  });
});

describe("search by words beside search by meaning, on product codes", () => {
  it("fuses two ranked lists with reciprocal rank fusion", () => {
    // B is second in one list and first in the other, so it beats A, which is first in only one.
    expect(fuse(["A", "B"], ["B", "C"])).toEqual(["B", "A", "C"]);
  });

  it("runs the three code questions through meaning, words and both, and reports whether hybrid helps", async () => {
    const products = await readProductSet();
    expect(products.questions).toHaveLength(3);
    const results = await compareProductCodes(context, products.company, products.questions);
    const { summary, hybridHelps } = summarizeCodes(results);
    for (const key of ["semantic", "words", "hybrid"] as const) {
      expect(summary[key].top1).toBeGreaterThanOrEqual(0);
      expect(summary[key].top3).toBeLessThanOrEqual(3);
    }
    expect(typeof hybridHelps).toBe("boolean");
  });
});
