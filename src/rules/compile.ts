// Turns an English ruleset into compiled rules. Rules are cached by text,
// so a repeated ruleset (or a duplicate RULES_UPDATE) compiles instantly.
import { CompiledRule, Ruleset, sortRules } from "./engine";
import { hasUnknown, lostParts, outcomeOf, parseRule, ParsedRule } from "./parser";
import { llmEnabled, translateWithLlm } from "./llm";

const cache = new Map<string, ParsedRule | null>();

function parseText(text: string): ParsedRule | null {
  try {
    return parseRule(text);
  } catch (err) {
    console.warn("could not parse rule:", text, "-", (err as Error).message);
    return null;
  }
}

async function compileText(text: string): Promise<ParsedRule | null> {
  if (cache.has(text)) return cache.get(text)!;
  const parsed = parseText(text);
  const lost = parsed ? lostParts(text, parsed.when) : [];
  if (parsed && !hasUnknown(parsed.when) && lost.length === 0) {
    cache.set(text, parsed);
    return parsed;
  }
  if (lost.length) console.warn("parser dropped", lost.join(", "), "from:", text);

  // The parser missed something: ask the AI fallback (if configured).
  const ai = await translateWithLlm(text);
  let result = parsed;
  if (ai) {
    result = ai;
    // the outcome words are fixed, so trust the parser for those when it has them
    try {
      const o = outcomeOf(text);
      result = { when: ai.when, then: { decision: o.decision, reason: o.reason, freeze: o.freeze }, stop: o.stop };
    } catch {}
  }
  // cache unless the AI call failed (then a later ruleset can try again)
  if (result && (ai || !llmEnabled())) cache.set(text, result);
  return result;
}

// Never fails: a rule we can't read is left out and the rest still run.
// Answering 422 would cost the whole event, so we always ACK.
export async function compileRuleset(raw: Record<string, any>): Promise<Ruleset> {
  const enabled = raw.rules.filter((r: any) => r.enabled === true);
  const compiled = await Promise.all(enabled.map((r: any) => compileText(r.text)));
  const rules: CompiledRule[] = [];
  enabled.forEach((r: any, i: number) => {
    const c = compiled[i];
    if (c) rules.push({ id: r.id, priority: r.priority, ...c });
  });
  return { version: raw.version, default: raw.default, rules: sortRules(rules) };
}
