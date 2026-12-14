// Splits a policy document into one passage per numbered rule, each with the line it starts on, so
// every answer can cite "document, line". No imports: the embed script, the add_policy_document
// tool and the tests all run this same code.
//
// A document looks like this (rule 1 is on line 4, which is what a citation says):
//
//   # Returns policy
//   Owner: Sales manager
//
//   1. Unopened items can be returned within 30 days.
//   2. Opened items can be returned only if they are faulty.
//      A rule may continue on the next lines, with no blank line between.

export type Rule = { number: number; line: number; text: string };
export type PolicyDocument = { title: string; rules: Rule[] };

const RULE = /^\s*(\d{1,3})\.\s+(\S.*)$/;

export function splitPolicy(source: string): PolicyDocument {
  const lines = source.replace(/^﻿/, "").split(/\r\n|\r|\n/);
  const heading = lines.find((line) => line.trim() !== "");
  const title = heading && /^#\s+\S/.test(heading) ? heading.replace(/^#\s+/, "").trim() : "";
  if (!title) throw new Error('The first line must be a title that starts with "# ".');

  const rules: Rule[] = [];
  let open: Rule | undefined; // the rule that the next non-blank line may continue

  lines.forEach((raw, index) => {
    const lineNo = index + 1;
    const text = raw.trim();
    if (text === "") {
      open = undefined;
      return;
    }
    const match = RULE.exec(raw);
    if (match) {
      const number = Number(match[1]);
      if (rules.length > 0 && number <= rules.at(-1)!.number) {
        throw new Error(`Line ${lineNo}: rule ${number} is out of order. Number the rules 1, 2, 3 and so on.`);
      }
      open = { number, line: lineNo, text: match[2]!.trim() };
      rules.push(open);
    } else if (open) {
      open.text = `${open.text} ${text}`;
    } else if (rules.length > 0) {
      // Prose after the first rule that no rule owns would be silently left out of search.
      throw new Error(`Line ${lineNo} is not part of a numbered rule. Start it with a number and a full stop, or join it to the rule above.`);
    }
    // Before the first rule: the title and an owner line. They are not rules.
  });

  if (rules.length === 0) throw new Error("No numbered rules found. Write each rule on its own line, starting with 1.");
  return { title, rules };
}
