// Checks the rule parser against known phrasings (test/phrases.json), or
// prints what given texts compile to:
//   npx tsx test/parse.ts                  run the phrase checks
//   npx tsx test/parse.ts "If the ..."     show one rule
import { readFileSync } from "fs";
import { lostParts, parseRule } from "../src/rules/parser";

const args = process.argv.slice(2);
if (args.length) {
  for (const t of args) console.log(JSON.stringify(parseRule(t), null, 1));
} else {
  const cases: { text: string; expect: unknown }[] = JSON.parse(readFileSync("test/phrases.json", "utf8"));
  let bad = 0;
  for (const c of cases) {
    const got = JSON.stringify(parseRule(c.text));
    if (got !== JSON.stringify(c.expect)) {
      bad++;
      console.log(`FAIL ${c.text}\n  got  ${got}\n  want ${JSON.stringify(c.expect)}`);
    }
  }
  // known phrases must not look like they lost a part (that would send them to the AI)
  for (const c of cases) {
    const lost = lostParts(c.text, parseRule(c.text).when);
    if (lost.length) {
      bad++;
      console.log(`FAIL ${c.text}\n  flagged as dropping ${lost.join(", ")}`);
    }
  }
  // and these misreads must be caught
  const misreads = [
    "If the transfer is sent by NPSB or BEFTN and the amount is 5000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest.",
    'If the merchant country is not "BD" and the card is used online, decline it as card testing and keep checking the rest.',
    "If the customer is a student or elderly and the amount is 2000 Taka or more, hold it for the analysts as a social engineering scam, and keep checking the rest.",
    "If the amount is more than 3 times the customer's average monthly outgoing amount, hold it for the analysts as mule activity, and keep checking the rest.",
  ];
  for (const t of misreads) {
    if (!lostParts(t, parseRule(t).when).length) {
      bad++;
      console.log(`FAIL misread not caught: ${t}`);
    }
  }
  console.log(bad ? `${bad} phrase checks failed` : `all ${cases.length} phrases parse as expected, ${misreads.length} misreads caught`);
  process.exit(bad ? 1 : 0);
}
