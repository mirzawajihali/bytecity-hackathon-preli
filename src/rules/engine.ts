// Evaluates compiled rules (Rule Language §1.3, §1.4).

export type Condition =
  | { fact: string; op: string; value: unknown }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };

export interface CompiledRule {
  id: string;
  priority: number;
  when: Condition;
  then: { decision: string; reason: string; freeze: boolean };
  stop: boolean;
}

export interface Ruleset {
  version: string;
  default: { decision: string; reason: string };
  rules: CompiledRule[]; // enabled + compiled, already sorted
}

type Lookup = (fact: string) => unknown;

const isNum = (v: unknown): v is number => typeof v === "number";

// Strict JSON equality: booleans are never numbers, no coercion.
function same(a: unknown, b: unknown): boolean {
  return a !== null && a !== undefined && typeof a === typeof b && a === b;
}

function leaf(value: unknown, op: string, target: unknown): boolean {
  if (op === "is_missing") return value === null || value === undefined;
  if (value === null || value === undefined) return false;

  switch (op) {
    case "eq":
      return same(value, target);
    case "neq":
      return typeof value === typeof target && target !== null && value !== target;
    case "gt":
      return isNum(value) && isNum(target) && value > target;
    case "gte":
      return isNum(value) && isNum(target) && value >= target;
    case "lt":
      return isNum(value) && isNum(target) && value < target;
    case "lte":
      return isNum(value) && isNum(target) && value <= target;
    case "in":
      return Array.isArray(target) && target.some((t) => same(value, t));
    case "not_in":
      return Array.isArray(target) && !target.some((t) => same(value, t));
    case "contains_any": {
      if (typeof value !== "string" || !Array.isArray(target)) return false;
      const hay = value.normalize("NFC").toLowerCase();
      return target.some((t) => typeof t === "string" && hay.includes(t.normalize("NFC").toLowerCase()));
    }
  }
  return false;
}

export function evaluate(c: Condition, get: Lookup): boolean {
  if ("all" in c) return c.all.every((x) => evaluate(x, get));
  if ("any" in c) return c.any.some((x) => evaluate(x, get));
  if ("not" in c) return !evaluate(c.not, get);
  return leaf(get(c.fact), c.op, c.value);
}

// Every fact a condition reads.
export function factsOf(c: Condition, out: Set<string> = new Set()): Set<string> {
  if ("all" in c) c.all.forEach((x) => factsOf(x, out));
  else if ("any" in c) c.any.forEach((x) => factsOf(x, out));
  else if ("not" in c) factsOf(c.not, out);
  else out.add(c.fact);
  return out;
}

const SEVERITY: Record<string, number> = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

export interface RuleResult {
  decision: string;
  reasons: string[];
  matched: CompiledRule[];
}

// Runs the rules in order. When several rules match, the strictest decision
// wins (DECLINE > HOLD > APPROVE), and reason_codes lists the reasons of the
// matched rules with that decision only, in order, without duplicates. NONE
// is dropped when there is any other reason.
export function runRules(rs: Ruleset, get: Lookup): RuleResult {
  const matched: CompiledRule[] = [];
  for (const rule of rs.rules) {
    if (evaluate(rule.when, get)) {
      matched.push(rule);
      if (rule.stop) break;
    }
  }
  if (matched.length === 0) {
    return { decision: rs.default.decision, reasons: [rs.default.reason], matched };
  }

  let decision = matched[0].then.decision;
  for (const r of matched) {
    if (SEVERITY[r.then.decision] > SEVERITY[decision]) decision = r.then.decision;
  }
  const reasons: string[] = [];
  for (const r of matched) {
    if (r.then.decision !== decision) continue;
    if (r.then.reason !== "NONE" && !reasons.includes(r.then.reason)) reasons.push(r.then.reason);
  }
  if (reasons.length === 0) reasons.push("NONE");
  return { decision, reasons, matched };
}

// Lower priority first, ties by id in code-point order (not localeCompare).
export function sortRules(rules: CompiledRule[]): CompiledRule[] {
  return [...rules].sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
