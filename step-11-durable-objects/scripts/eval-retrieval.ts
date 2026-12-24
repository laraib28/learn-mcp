// `npm run eval:retrieval`: measures the retrieval question set (evals/retrieval.json).
//   npm run eval:retrieval                   real model (bge-m3 over REST: needs .env.embed)
//   npm run eval:retrieval -- --threshold 0.45   score at another threshold
//   npm run eval:retrieval -- --products         also compare words and meaning on three product codes
//   EMBEDDINGS=test npm run eval:retrieval       the test embedder (offline), as CI runs it
// Reports found-in-the-top-three (out of 10) and correct abstentions (out of 2), a sweep over
// thresholds, and the threshold the question set supports. Exits 1 if a recorded gate is missed.
import { embedOverRest, embeddingMode, testEmbed, type EmbeddingMode } from "../src/embeddings.ts";
import { POLICY_THRESHOLD } from "../src/policy-query.ts";
import {
  askAll,
  compareProductCodes,
  createEvalContext,
  readEvalSet,
  readProductSet,
  score,
  separation,
  summarizeCodes,
  SWEEP,
} from "./retrieval-eval.ts";

function embedderFor(mode: EmbeddingMode) {
  if (mode === "test") return async (texts: string[]) => texts.map(testEmbed);
  const token = process.env.WORKERS_AI_API_TOKEN;
  const accountId = process.env.WORKERS_AI_ACCOUNT_ID;
  if (!token || !accountId) {
    throw new Error("Set WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in .env.embed (see .env.example), or run with EMBEDDINGS=test.");
  }
  return (texts: string[]) => embedOverRest({ accountId, token }, texts);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = embeddingMode(process.env.EMBEDDINGS ?? "workers-ai");
  const at = args.indexOf("--threshold");
  const threshold = at >= 0 ? Number(args[at + 1]) : POLICY_THRESHOLD[mode];
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new Error("--threshold takes a number from 0 to 1.");

  const set = await readEvalSet();
  console.log(`Embedder: ${mode}. Loading both companies' policies into an in-memory database...`);
  const context = await createEvalContext(mode, embedderFor(mode));
  let failed = false;
  try {
    const asked = await askAll(context, set.questions);
    const result = score(asked, threshold);

    console.log(`\nThreshold ${threshold}`);
    for (const o of result.outcomes) {
      console.log(`${o.passed ? "pass" : "FAIL"}  ${o.question.company.padEnd(11)} ${o.question.question}\n        ${o.detail}`);
    }
    console.log(`\nFound in the top three:  ${result.foundInTopThree} of ${result.answerable}`);
    console.log(`Correct abstentions:     ${result.correctAbstentions} of ${result.abstainQuestions}`);

    console.log("\nThreshold sweep");
    console.table(
      SWEEP.map((t) => {
        const s = score(asked, t);
        return { threshold: t, found: `${s.foundInTopThree}/${s.answerable}`, abstained: `${s.correctAbstentions}/${s.abstainQuestions}` };
      }),
    );
    const gap = separation(asked);
    console.log(
      `Lowest score of an expected passage: ${gap.lowestAnswer?.toFixed(3)}. Highest score of a question that should abstain: ${gap.highestOffTopic?.toFixed(3)}.`,
    );
    console.log(
      gap.suggested === null
        ? "No single threshold gets every question right: the two ranges overlap. Look at the failures above before changing it."
        : `Some threshold gets every question right. The middle of the gap is ${gap.suggested}; put it in POLICY_THRESHOLD in src/policy-query.ts.`,
    );

    const gate = set.gates[mode];
    if (!gate) {
      console.log(`\nNo gate is recorded for "${mode}". After you tune the threshold, put its two numbers under gates in evals/retrieval.json.`);
    } else if (result.foundInTopThree < gate.foundInTopThree || result.correctAbstentions < gate.correctAbstentions) {
      console.log(`\nBELOW THE GATE: needs ${gate.foundInTopThree} found and ${gate.correctAbstentions} abstentions.`);
      failed = true;
    } else {
      console.log("\nAt or above the gate.");
    }

    if (args.includes("--products")) {
      const products = await readProductSet();
      const results = await compareProductCodes(context, products.company, products.questions);
      console.log("\nProduct codes: meaning, words, and both merged (top three of each)");
      for (const r of results) {
        console.log(`${r.question}  (expect ${r.expect})`);
        console.log(`   meaning: ${r.semantic.slice(0, 3).join(" | ")}`);
        console.log(`   words:   ${r.words.slice(0, 3).join(" | ") || "nothing"}`);
        console.log(`   both:    ${r.hybrid.slice(0, 3).join(" | ")}`);
      }
      const { summary, hybridHelps } = summarizeCodes(results);
      console.table(summary);
      console.log(hybridHelps ? "Hybrid found more of the right products than meaning alone." : "Hybrid did not find more than meaning alone: don't add it.");
    }
  } finally {
    await context.close();
  }
  if (failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The eval failed.");
  process.exitCode = 1;
});
