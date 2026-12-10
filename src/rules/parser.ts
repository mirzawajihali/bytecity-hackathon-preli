// Deterministic parser for the desk's spoken rules (Rule Language §1.7).
//
// The desk follows fixed conventions: outcome words are always the same,
// grouping is always explicit ("both ... and", "either ... or", "all of
// these:", "it is not the case that"), numbers are digits and open text is
// quoted. So the parser works in three steps:
//   1. pull out the outcome (decision, reason, freeze, stop);
//   2. split the condition into its groups;
//   3. map each leaf phrase to a keyword, an operator and a value.
import { Condition } from "./engine";

export interface ParsedRule {
  when: Condition;
  then: { decision: string; reason: string; freeze: boolean };
  stop: boolean;
}

const REASONS: [RegExp, string][] = [
  [/account takeover/, "ACCOUNT_TAKEOVER"],
  [/mule activity/, "MULE_ACTIVITY"],
  [/social engineering scam/, "SOCIAL_ENGINEERING_SCAM"],
  [/card testing/, "CARD_TESTING"],
  [/dormant reactivation/, "DORMANT_REACTIVATION"],
  [/no fraud reason/, "NONE"],
];

// Undefined things in a rule read a missing fact. This name is never in the table.
export const UNDEFINED = "undefined";
// A phrase we couldn't map. Also reads as missing, but marks the rule as
// worth a second opinion from the AI fallback.
export const UNREAD = "?unread";

// ---------------------------------------------------------------- text prep

interface Text {
  s: string; // lower-cased text with placeholders
  quotes: string[]; // original quoted strings, by index
}

function prepare(raw: string): Text {
  const quotes: string[] = [];
  let s = raw.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  // quoted values keep their exact case and spacing
  s = s.replace(/"([^"]*)"/g, (_m, q) => {
    quotes.push(q);
    return ` qq${quotes.length - 1} `;
  });
  s = s.toLowerCase();
  // parentheses only explain a term, e.g. "(transfers, MFS cash-outs, ...)";
  // glue their content into one token so it can't be mistaken for grouping
  s = s.replace(/\(([^()]*)\)/g, (_m, inner) => " paren_" + inner.replace(/[^a-z0-9]+/g, "_") + " ");
  s = s.replace(/\bcan't\b/g, "cannot").replace(/n't\b/g, " not").replace(/\bit's\b/g, "it is");
  s = s.replace(/\bthey've\b/g, "they have").replace(/\bwe've\b/g, "we have");
  s = s.replace(/\blog-ins?\b/g, (m) => (m.endsWith("s") ? "logins" : "login"));
  s = s.replace(/\bcash outs?\b/g, (m) => (m.endsWith("s") ? "cash-outs" : "cash-out"));
  // age bands look like numbers; turn them into one token each
  s = s.replace(/\b60\+/g, "band_60plus").replace(/\b(18|26|36|46)-(25|35|45|59)\b/g, "band_$1_$2");
  // these "or"s are part of a comparison, not grouping
  s = s.replace(/\bor (more|less|fewer|greater|higher|lower)\b/g, "or_$1");
  s = s.replace(/\b(missing or null|null or missing)\b/g, "missing_or_null");
  s = s.replace(/\b(contains?|includes?) any of (these|the following)( words| values| strings)?,? (ignoring case|case-insensitively|regardless of case)?\s*:?/g, "contains any of ");
  s = s.replace(/\s+/g, " ").replace(/ ([,;:.])/g, "$1").trim();
  return { s, quotes };
}

// Glue lists of event kinds ("transfers, MFS cash-outs, card payments or bill
// payments") into one token, so their commas and "or" are not grouping.
const KIND = String.raw`(?:(?:a|an|any) )?(?:transfers?|mfs cash-outs?|cash-outs?|card payments?|bill payments?|logins?|payments?)`;
const KIND_LIST = new RegExp(`${KIND}(?:(?:,? (?:or|and) |, )${KIND})+`, "g");

// Values that can appear in a list: quoted text, numbers, enum words, booleans.
const ENUM_WORDS = [
  "npsb", "beftn", "rtgs", "internal", "student", "students", "salaried", "business", "elderly",
  "expat family", "expat_family", "general", "online", "pos", "fraud", "legit", "true", "false", "null",
  "band_\\w+",
];
const VAL = String.raw`(?:the (?:number|string) )?(?:qq\d+|-?\d+|${ENUM_WORDS.join("|")})`;
const VAL_LIST = new RegExp(`${VAL}(?:(?:,? (?:or|and) |, )${VAL})+`, "g");

function glueLists(s: string): string {
  s = s.replace(KIND_LIST, (m) => "kinds_" + m.replace(/[^a-z0-9]+/g, "_"));
  // only glue value lists that follow a list operator
  s = s.replace(
    new RegExp(`(one of|none of|any of|contains_any)( these| the following| the values| the list)?:? (${VAL_LIST.source})`, "g"),
    (_m, op, _t, list) => `${op} list_${list.replace(/, | or | and |,/g, "|").replace(/ /g, "~")}`,
  );
  return s;
}

// ---------------------------------------------------------------- outcome

export function outcomeOf(raw: string) {
  return parseOutcome(prepare(raw).s);
}

function parseOutcome(s: string) {
  const dm = /\b(approve|hold|decline)\b/.exec(s);
  if (!dm) throw new Error("no decision");
  const decision = dm[1].toUpperCase();
  let reason = "";
  for (const [re, code] of REASONS) {
    if (re.test(s)) {
      reason = code;
      break;
    }
  }
  if (!reason) throw new Error("no reason");
  const freeze = decision === "DECLINE" && /\bfreez(e|ing) the account\b/.test(s);
  const stop = /(do not|don't|not) check any (further|more|other) rules/.test(s);
  return { decision, reason, freeze, stop };
}

// Remove the outcome phrases; what's left is the condition.
function stripOutcome(s: string): string {
  const reasonWords = "(?:as (?:an? )?(?:account takeover|mule activity|social engineering scam|card testing|dormant reactivation)|with no fraud reason)";
  const pieces = [
    new RegExp(String.raw`(?:then )?(?:you should |we )?(?:approve|hold|decline) (?:it|the (?:payment|event|transaction|transfer))(?: for (?:the )?analysts?(?: to review| review| to look at)?)?(?: ${reasonWords})?`, "g"),
    new RegExp(reasonWords, "g"),
    /(?:,? ?and )?(?:also )?freez(?:e|ing) the account/g,
    /(?:,? ?and )?(?:do not|don't) check any (?:further|more|other) rules/g,
    /(?:,? ?and )?keep checking the rest/g,
    /once (?:that|this|it|the rule) (?:matches|has matched)/g,
    /(?:in that case|in this case)/g,
  ];
  for (const re of pieces) s = s.replace(re, " ");
  return s;
}

// ---------------------------------------------------------------- grouping

type Tok = string;

function tokenize(s: string): Tok[] {
  return s
    .replace(/([,;:])/g, " $1 ")
    .replace(/\.(\s|$)/g, " . ")
    .split(/\s+/)
    .filter(Boolean);
}

const FILLER_START = new Set(["if", "when", "whenever", "where", "that", ",", ";", ":", ".", "and", "then", "so", "only"]);
const FILLER_END = new Set([",", ";", ":", ".", "and", "then", "or"]);

function trim(t: Tok[]): Tok[] {
  let a = 0;
  let b = t.length;
  while (a < b && FILLER_START.has(t[a])) a++;
  while (b > a && FILLER_END.has(t[b - 1])) b--;
  return t.slice(a, b);
}

function startsWith(t: Tok[], words: string): boolean {
  const w = words.split(" ");
  return w.every((x, i) => t[i] === x);
}

// Phrases that introduce a list: "all of these:", "three things come together:" ...
function listHeader(t: Tok[]): { kind: "all" | "any"; rest: Tok[] } | null {
  const colon = t.indexOf(":");
  if (colon < 0 || colon > 9) return null;
  const head = t.slice(0, colon).join(" ");
  if (/^(any one|any|at least one|one) of (these|the following)( things| conditions)?( is true| holds| applies)?$/.test(head)) {
    return { kind: "any", rest: t.slice(colon + 1) };
  }
  if (/^(all|each|every one) of (these|the following)( things| conditions)?( are true| hold| apply)?$/.test(head) ||
      /^(two|three|four|five|six|\d+) (things|conditions)( come together| all hold| are all true| are true| hold| happen together| apply)?$/.test(head)) {
    return { kind: "all", rest: t.slice(colon + 1) };
  }
  return null;
}

// Index of the "and"/"or" that closes a "both"/"either" opened at `start`.
function findPair(t: Tok[], start: number): number {
  const stack: string[] = [];
  for (let i = start; i < t.length; i++) {
    const w = t[i];
    if (w === "both" && t[i + 1] !== "of") stack.push("and");
    else if (w === "either") stack.push("or");
    else if ((w === "and" || w === "or") && stack[stack.length - 1] === w) {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

// Split at top-level "and"/"or"/commas. Returns parts and the connective.
function splitTop(t: Tok[]): { parts: Tok[][]; op: "all" | "any" } | null {
  const stack: string[] = [];
  const cuts: { at: number; len: number; word: string }[] = [];
  for (let i = 0; i < t.length; i++) {
    const w = t[i];
    if (w === "both" && t[i + 1] !== "of") stack.push("and");
    else if (w === "either") stack.push("or");
    else if ((w === "and" || w === "or") && stack.length && stack[stack.length - 1] === w) stack.pop();
    else if (stack.length === 0 && (w === "and" || w === "or")) {
      const comma = t[i - 1] === ",";
      cuts.push({ at: comma ? i - 1 : i, len: comma ? 2 : 1, word: w });
    } else if (stack.length === 0 && (w === "," || w === ";") && t[i + 1] !== "and" && t[i + 1] !== "or") {
      cuts.push({ at: i, len: 1, word: "," });
    }
  }
  if (!cuts.some((c) => c.word !== ",")) return null;

  // Cut into pieces, then glue back any piece that is not a whole condition
  // on its own (e.g. "logged in or made transfers on the same device").
  const pieces: { toks: Tok[]; sep: string; sepToks: Tok[] }[] = [];
  let from = 0;
  for (const c of cuts) {
    pieces.push({ toks: t.slice(from, c.at), sep: c.word, sepToks: t.slice(c.at, c.at + c.len) });
    from = c.at + c.len;
  }
  pieces.push({ toks: t.slice(from), sep: "", sepToks: [] });

  const parts: Tok[][] = [];
  const used: string[] = [];
  let cur: Tok[] = [];
  for (let i = 0; i < pieces.length; i++) {
    cur = cur.concat(pieces[i].toks);
    const last = i === pieces.length - 1;
    if (!last && !looksLikeCondition(trim(cur))) {
      cur = cur.concat(pieces[i].sepToks);
      continue;
    }
    parts.push(cur);
    if (!last) used.push(pieces[i].sep);
    cur = [];
  }
  const clean = parts.map(trim).filter((p) => p.length > 0);
  if (clean.length < 2) return null;
  const words = used.filter((w) => w !== ",");
  const op = words.length > 0 && words.every((w) => w === "or") ? "any" : "all";
  return { parts: clean, op };
}

// A comma only separates conditions when the piece before it is a whole
// condition on its own (has a comparison, or is a group).
function looksLikeCondition(t: Tok[]): boolean {
  const s = dropFluff(t).join(" ");
  if (/^(both|either|it is not the case|it is not true|all of|any one of|any of|\w+ things)\b/.test(s)) return true;
  if (/^(it|this|the event) (is|was) an? (transfer|mfs cash-out|cash-out|card payment|bill payment)/.test(s)) return true;
  return readComparison(s, { s, quotes: [] }) !== null || impliedLeaf(s) !== null;
}

function parseGroup(t: Tok[], text: Text, depth = 0): Condition {
  if (depth > 12) throw new Error("nesting too deep");
  t = trim(t);
  // connective fluff between groups
  t = dropFluff(t);
  if (t.length === 0) throw new Error("empty condition");

  // explicit empty groups
  const joined = t.join(" ");
  if (/^all of an empty (list|group) of conditions/.test(joined)) return { all: [] };
  if (/^(any|any one|one) of an empty (list|group) of conditions/.test(joined)) return { any: [] };

  const header = listHeader(t);
  if (header) {
    const split = splitTop(header.rest);
    const parts = split ? split.parts : [trim(header.rest)];
    return { [header.kind]: parts.map((p) => parseGroup(p, text, depth + 1)) } as Condition;
  }

  // "it is not the case that any one of these: ..." covers the whole list
  if (startsWith(t, "it is not the case that") || startsWith(t, "it is not true that")) {
    const rest = t.slice(t[3] === "the" ? 6 : 5);
    if (listHeader(rest)) return { not: parseGroup(rest, text, depth + 1) };
  }

  const split = splitTop(t);
  if (split) {
    return { [split.op]: split.parts.map((p) => parseGroup(p, text, depth + 1)) } as Condition;
  }

  if (startsWith(t, "it is not the case that") || startsWith(t, "it is not true that")) {
    const skip = t[3] === "the" ? 6 : 5;
    return { not: parseGroup(t.slice(skip), text, depth + 1) };
  }
  if (t[0] === "both" || t[0] === "either") {
    const pair = findPair(t, 0);
    if (pair > 0) {
      const a = t.slice(1, pair);
      const b = t.slice(pair + 1);
      const kind = t[0] === "both" ? "all" : "any";
      return { [kind]: [parseGroup(a, text, depth + 1), parseGroup(b, text, depth + 1)] } as Condition;
    }
  }
  return parseLeaf(joined.replace(/ [,;:] /g, " "), text);
}

function dropFluff(t: Tok[]): Tok[] {
  let s = t.join(" ");
  s = s
    .replace(/^(on top of (both|all|each) of (those|these|that|them)|on top of (that|this)|in addition|as well as that|additionally|also|besides that|plus)\s*,?\s*/g, "")
    .replace(/^(the following is true|the following holds)\s*:?\s*/g, "");
  return trim(s.split(" ").filter(Boolean));
}

// ---------------------------------------------------------------- leaves

interface Comparison {
  op: string;
  value: unknown;
  rest: string; // the phrase with the comparison removed
}

function readValue(raw: string, text: Text): unknown {
  raw = raw.trim().replace(/^(the value |exactly |equal to )/, "");
  let m: RegExpExecArray | null;
  if ((m = /^band_(\w+)/.exec(raw))) return m[1] === "60plus" ? "60+" : m[1].replace("_", "-");
  if ((m = /^the number (-?\d+)/.exec(raw))) return Number(m[1]);
  if ((m = /^the string qq(\d+)/.exec(raw))) return text.quotes[Number(m[1])];
  if ((m = /^the string (-?\d+)/.exec(raw))) return m[1];
  if ((m = /^qq(\d+)/.exec(raw))) return text.quotes[Number(m[1])];
  if ((m = /^(-?\d+)/.exec(raw))) return Number(m[1]);
  if (/^true\b/.test(raw)) return true;
  if (/^false\b/.test(raw)) return false;
  if (/^null\b/.test(raw)) return null;
  return raw.split(" ")[0]; // a plain enum word, resolved per fact later
}

function readList(raw: string, text: Text): unknown[] {
  raw = raw.trim();
  if (/^an empty list/.test(raw) || /^(an )?empty/.test(raw)) return [];
  const m = /^list_(\S+)/.exec(raw);
  const items = m ? m[1].split("|") : [raw.split(" ")[0]];
  return items.map((x) => readValue(x.replace(/~/g, " "), text));
}

// Finds the operator and value in a leaf phrase.
function readComparison(s: string, text: Text): Comparison | null {
  const tries: [RegExp, (m: RegExpExecArray) => { op: string; value: unknown }][] = [
    [/\b(is|are|was|were) missing_or_null\b/, () => ({ op: "is_missing", value: null })],
    [/\b(?:contains|contain|includes) any of (?:these|the following)?\s*,?\s*(?:ignoring case)?\s*:?\s*(.*)$/, (m) => ({ op: "contains_any", value: readList(m[1], text) })],
    [/\b(?:is|are|was) none of (?:these|the following)?\s*:?\s*(.*)$/, (m) => ({ op: "not_in", value: readList(m[1], text) })],
    [/\b(?:is|are|was) not (?:one|any) of (?:these|the following)?\s*:?\s*(.*)$/, (m) => ({ op: "not_in", value: readList(m[1], text) })],
    [/\b(?:is|are|was) (?:one|any) of (?:these|the following)?\s*:?\s*(.*)$/, (m) => ({ op: "in", value: readList(m[1], text) })],
    [/\b(?:is|are|was) not equal to (.*)$/, (m) => ({ op: "neq", value: readValue(m[1], text) })],
    [/\b(?:is|are|was) something other than (.*)$/, (m) => ({ op: "neq", value: readValue(m[1], text) })],
    [/\bat least (?:the number )?(-?\d+)/, (m) => ({ op: "gte", value: Number(m[1]) })],
    [/\bno more than (?:the number )?(-?\d+)/, (m) => ({ op: "lte", value: Number(m[1]) })],
    [/\bat most (?:the number )?(-?\d+)/, (m) => ({ op: "lte", value: Number(m[1]) })],
    [/(?:the number )?(-?\d+)(?: taka| minutes?| days?| times| percent| hours?|%)?(?: ago| old)? or_(?:more|greater|higher)\b/, (m) => ({ op: "gte", value: Number(m[1]) })],
    [/(?:the number )?(-?\d+)(?: taka| minutes?| days?| times| percent| hours?|%)?(?: ago| old)? or_(?:less|fewer|lower)\b/, (m) => ({ op: "lte", value: Number(m[1]) })],
    [/\b(?:more|greater|later|higher) than (?:the number )?(-?\d+)/, (m) => ({ op: "gt", value: Number(m[1]) })],
    [/\b(?:less|fewer|earlier|lower) than (?:the number )?(-?\d+)/, (m) => ({ op: "lt", value: Number(m[1]) })],
    [/\b(?:is|are|was|were) (?:exactly |equal to |set to )?(band_\w+|the number -?\d+|the string \S+|qq\d+|-?\d+|true|false|null)\b/, (m) => ({ op: "eq", value: readValue(m[1], text) })],
    [new RegExp(`\\b(?:is|are|was|equals?) (?:exactly |equal to )?(${ENUM_WORDS.join("|")})\\b`), (m) => ({ op: "eq", value: readValue(m[1], text) })],
    [/\b(?:done|made|reset|paid|sent) (?:by|via|through|using|with) (qq\d+)/, (m) => ({ op: "eq", value: readValue(m[1], text) })],
    [/\b(?:equals?|equal to|is exactly) (the number -?\d+|the string \S+|qq\d+|-?\d+|true|false|null)\b/, (m) => ({ op: "eq", value: readValue(m[1], text) })],
  ];
  for (const [re, make] of tries) {
    const m = re.exec(s);
    if (m) {
      const r = make(m);
      return { ...r, rest: (s.slice(0, m.index) + " " + s.slice(m.index + m[0].length)).trim() };
    }
  }
  return null;
}

// Window "in the 45 minutes before this event" -> 45.
function readWindow(s: string): { window: number | null; rest: string } {
  const re = /\b(?:in|during|over|within|across|for) (?:the )?(?:last |past |previous |preceding )?(\d+) minutes?(?: (?:before|leading up to|prior to|up to) (?:this|the current) (?:one|event|payment|transfer|transaction|card payment|cash-out|bill payment))?/;
  const m = re.exec(s);
  if (!m) {
    const m2 = /\bthe (?:last |past |previous )?(\d+) minutes? (?:before|leading up to|prior to)/.exec(s);
    if (m2) return { window: Number(m2[1]), rest: s.replace(m2[0], " ") };
    return { window: null, rest: s };
  }
  return { window: Number(m[1]), rest: s.replace(m[0], " ") };
}

const has = (s: string, re: RegExp) => re.test(s);

const OUT_WORDS = /(outgoing (payments?|transactions?)|kinds_\w*transfer\w*cash_outs?\w*card_payments?\w*bill_payments?|paren_transfers?_mfs_cash_outs?_card_payments?_or_bill_payments?|payments? out\b)/;

function windowName(base: Record<number, string>, w: number | null): string {
  return w !== null && base[w] ? base[w] : UNDEFINED;
}

// Includes the current event? ("counting this one", "this transfer included")
function includesCurrent(s: string): boolean {
  if (/\bnot (counting|including)\b|\bexcluding\b|\bother than this\b/.test(s)) return false;
  return /\b(counting|including|together with|plus|as well as|along with) (this|the current)\b|\b(this|the current) (one|transfer|payment|event) (is |being )?(counted|included)\b|\b(this|the current) (one|transfer|payment|event)( also)? (counts|included|counted)\b|\bincluding it\b|\binclusive of\b/.test(s);
}

// Maps a leaf phrase (without its comparison) to a keyword.
function identify(s: string, w: number | null, full: string = s): string {
  const swap = has(s, /\bsim\b/);
  const since = has(full, /\b(ago|since|minutes? (have )?passed|minutes? (have )?gone by|how long|how many minutes)\b/);
  const login = has(s, /\blog(ged)? ?in|logins?\b|sign(ed)? ?in/);
  const failedLogin = login && has(s, /\b(fail|failed|failing|unsuccessful|did not work|wrong)\b/);
  const sameDevice = has(s, /\b(same|this|that|the) device\b|\bdevice (used|it was made on)/);
  const card = has(s, /\bcard\b/);
  const cashout = has(s, /\bcash-outs?\b|kinds_\w*cash_out/);
  const payee = has(s, /\bpayee|recipient|receiving account|counterparty|beneficiary\b/);
  const count = has(s, /\b(number of|how many|times|count)\b/) || /\b(made|sent|had|done) (at least |\d|no more)/.test(s);
  const sum = has(s, /\b(total|totals|totalling|totaling|totalled|sum|added up|combined|altogether|in all|worth)\b/);
  const largest = has(s, /\b(largest|biggest|highest|maximum|max|largest single)\b/);
  const distinct = has(s, /\b(different|distinct|separate|unique)\b/);
  const memo = has(s, /\bmemo|note\b/);

  // --- built-ins and payee facts
  if (has(s, /\bconfirmed\b|\bknown fraudster|as a fraudster\b/) && payee) return "counterparty.confirmed_fraud";
  if (payee && has(s, /\bbeneficiary|saved|added\b/) && (since || has(full, /minutes/))) return "counterparty.mins_since_beneficiary_add";
  if (payee && has(full, /\bdays?\b/) && has(s, /\bfirst\b/)) return "counterparty.first_seen_days";
  if (w === null && has(s, /\bnever (paid|sent|transferred)|not paid before|new payee|payee (is|was) new|first time (paying|sending)|whether the payee is new|is_new\b/)) return "counterparty.is_new";

  // --- SIM / device / password / login timing
  if (swap) return "f.mins_since_sim_swap";
  if (has(s, /\bpassword\b/)) return has(full, /\bmethod|how\b|\b(by|via|through|using)\b/) && !since ? "f.last_reset_method" : "f.mins_since_reset";
  if (has(s, /\bdevice change|changed (the |their |its )?device|moved (the account )?to a new device|switched devices?|new device\b/) && !distinct && !sameDevice) {
    if (has(s, /\bnew device (id|was|is)\b|\bid of the new device|\bthe new device\b/) && !since) return "f.new_device";
    return "f.mins_since_device_change";
  }

  if (login) {
    if (distinct && has(s, /\b(customers?|people|persons|users)\b/) && !has(s, /\bdifferent devices\b/)) return w === 60 ? "f.dev_people_60m" : UNDEFINED;
    if (distinct && has(s, /\bdevices?\b/)) return w === 60 ? "f.devices_60m" : UNDEFINED;
    if (failedLogin && sameDevice && w !== null) return w === 30 ? "f.dev_fail_30m" : UNDEFINED;
    if (failedLogin && w !== null) return w === 25 ? "f.failed_25m" : windowName({ 20: "f.failed_logins_20m", 30: "f.failed_logins_30m", 45: "f.failed_logins_45m", 60: "f.failed_logins_60m" }, w);
    if (failedLogin && since) return "f.mins_since_fail";
    if (since) return "f.mins_since_login";
    if (sum && has(s, /\bamount|taka\b/)) return w === 60 ? "f.cust_amt_60m" : UNDEFINED;
    if (has(s, /\b(worked|succeeded|successful|success)\b/)) return "event.success";
  }
  if (distinct && has(s, /\b(customers?|people|persons|users)\b/) && has(s, /\bdevice\b/)) return w === 60 ? "f.dev_people_60m" : UNDEFINED;

  // --- memos of earlier events
  if (memo && has(s, /\b(latest|last|most recent|previous)\b/)) {
    return cashout || OUT_WORDS.test(s) ? "f.last_out_memo" : "f.last_memo";
  }

  // --- payee sender counts
  if (payee && distinct && has(s, /\b(accounts?|senders?|people|customers?|payers?)\b/)) {
    if (w === 15) return "f.senders_15m";
    if (w === 30) return "f.cp_senders_30m";
    if (w === 60) return includesCurrent(s) ? "f.senders_to_cp_60m" : "f.payers_60m";
    return UNDEFINED;
  }

  // --- MFS cash-outs
  if (cashout && !OUT_WORDS.test(s) && !has(s, /\btransfers? or\b|kinds_\w*transfer/)) {
    if (distinct && has(s, /\bagents?\b/)) return w === 90 ? "f.agents_90m" : UNDEFINED;
    if (largest) return w === 45 ? "f.cash_max_45m" : UNDEFINED;
    if (has(s, /\bcustomer\b/) && w === 60) return "f.cash_count_60m";
    if (w === 10) return "f.cashouts_10m";
    if (w === 60) return "f.cash_count_60m";
    if (w !== null) return UNDEFINED;
  }

  // --- device with big transfers / cash-outs
  if (has(s, /\bdevice\b/) && has(s, /10000/) && w !== null) return w === 60 ? "f.dev_big_60m" : UNDEFINED;

  // --- outgoing payments
  if (OUT_WORDS.test(s)) {
    if (since && w === null) return "f.mins_since_out";
    if (sum || has(s, /\bamount|taka\b/) && !count) {
      if (includesCurrent(s)) return w === 30 ? "f.out_sum_30m_inc" : UNDEFINED;
      return windowName({ 15: "f.out_sum_15m", 30: "f.out_sum_30m", 60: "f.out_sum_60m", 90: "f.out_sum_90m" }, w);
    }
    if (w === 60) return "f.out_cnt_60m";
    return windowName({ 10: "f.out_count_10m", 15: "f.out_count_15m", 20: "f.out_count_20m", 25: "f.out_count_25m", 30: "f.out_count_30m" }, w);
  }

  // --- card payments
  if (card && has(s, /\bcard payments?|payments? (on|with|from) (the|this|that) (same )?card|charges?|kinds_\w*card/) && w !== null) {
    if (largest) return windowName({ 30: "f.card_max_30m", 120: "f.card_max_120m" }, w);
    if (has(s, /\b100\b/)) return w === 10 ? "f.small_card_10m" : UNDEFINED;
    return windowName({ 5: "f.card_cnt_5m", 10: "f.card_count_10m", 15: "f.card_txn_15m", 30: "f.card_30m" }, w);
  }

  // --- bills
  if (has(s, /\bbill payments?\b|\bbills\b|paid (\d+ )?(or_more )?bills?\b/) && w !== null) return w === 20 ? "f.bills_20m" : UNDEFINED;

  // --- transfers
  if (has(s, /\btransfers?\b/) && w !== null) {
    if (has(s, /\bnever paid|new payees?|not paid before|first_seen|payees? (they|the customer) (had )?never/) && (sum || has(s, /\bamount\b/))) {
      return w === 90 ? "f.out_new_sum_90m" : UNDEFINED;
    }
    if (largest) return w === 60 ? "f.tr_max_60m" : UNDEFINED;
    if (has(s, /\blogins?\b/) && sum) return w === 60 ? "f.cust_amt_60m" : UNDEFINED;
  }

  if (w !== null) return UNREAD; // some history feature we didn't recognise

  // --- built-in facts of the current event
  if (has(s, /\bbalance\b|could still spend|available (to spend|funds)/)) return "account.balance";
  if (has(s, /\bpercent|%|per ?cent|percentage\b/)) return "txn.amount_pct_of_monthly_avg";
  if (has(s, /\bhour\b|o'clock/)) return "txn.hour";
  if (has(s, /\bhome\b/) && has(s, /\b(made|done|sent|from|happened|place|geo|where|location)\b/) && !has(s, /\bhome (city|district|geo|area|town)\b.*\b(is|was)\b/)) return "txn.geo_is_home";
  if (has(s, /\b(at|from|in) (the customer's |their )?home\b|\bhome (city|district)\b.*\bsame\b/)) return "txn.geo_is_home";
  if (has(s, /\brisk score|score\b/)) return UNDEFINED;

  // --- fields of the current event
  if (payee && has(s, /\bbank\b/)) return "event.counterparty.bank";
  if (payee && has(s, /\bname\b/)) return "event.counterparty.name";
  if (payee && has(s, /\baccount\b/)) return "event.counterparty.account_id";
  if (has(s, /\bbeneficiary\b/) && has(s, /\bbank\b/)) return "event.beneficiary.bank";
  if (has(s, /\bmerchant\b/)) {
    if (has(s, /\bcountry\b/)) return "event.merchant.country";
    if (has(s, /\bcategory|sells|kind|type\b/)) return "event.merchant.category";
    return "event.merchant.id";
  }
  if (has(s, /\bentry mode|online|point of sale|in person|pos\b/)) return "event.entry_mode";
  if (has(s, /\bbill(er)?\b/)) return "event.biller_category";
  if (has(s, /\bagent\b/)) return "event.agent_id";
  if (has(s, /\bsource country|country (the remittance|it) came from|remittance came from|sent from abroad\b/)) return "event.source_country";
  if (has(s, /\bsalary\b|who paid\b/)) return "event.source";
  if (has(s, /\brail\b|sent (by|over|via|through)\b/)) return "event.rail";
  if (memo) return "event.memo";
  if (has(s, /\baverage monthly|monthly average\b/)) return "event.customer.avg_monthly_out";
  if (has(s, /\bsegment\b/)) return "event.customer.segment";
  if (has(s, /\b(age band|aged?)\b/)) return "event.customer.age_band";
  if (has(s, /\baccount (was )?opened|account age|old is the account|account has been open\b/)) return "event.customer.account_age_days";
  if (has(s, /\blast active|inactive|last activity|since (the customer|they) (was|were) last\b/)) return "event.customer.last_active_days";
  if (has(s, /\baverage monthly|monthly average\b/)) return "event.customer.avg_monthly_out";
  if (has(s, /\bhome (city|district|geo|area|town)|usual (city|district)\b/)) return "event.customer.home_geo";
  if (has(s, /\bgeo|city|district|place|location|where\b/)) return "event.geo";
  if (has(s, /\bcard\b/)) return "event.card_id";
  if (has(s, /\bdevice\b/)) return "event.device_id";
  if (has(s, /\bcustomer (id|identifier)\b/)) return "event.customer.id";
  if (has(s, /\bevent type|type of event|kind of event\b/)) return "event.type";
  if (has(s, /\bamount|taka\b/)) return "event.amount";
  return UNREAD;
}

const ENUMS: Record<string, Record<string, string>> = {
  "event.rail": { npsb: "NPSB", beftn: "BEFTN", rtgs: "RTGS", internal: "INTERNAL" },
  "event.customer.segment": {
    student: "STUDENT", students: "STUDENT", salaried: "SALARIED", business: "BUSINESS", elderly: "ELDERLY",
    "expat family": "EXPAT_FAMILY", expat_family: "EXPAT_FAMILY", expat: "EXPAT_FAMILY", general: "GENERAL",
  },
  "event.customer.age_band": { "18-25": "18-25", "26-35": "26-35", "36-45": "36-45", "46-59": "46-59", "60+": "60+" },
  "event.entry_mode": { online: "ONLINE", pos: "POS" },
  "event.verdict": { fraud: "FRAUD", legit: "LEGIT" },
};

function fixEnum(fact: string, v: unknown): unknown {
  const map = ENUMS[fact];
  if (!map || typeof v !== "string") return v;
  return map[v.toLowerCase()] ?? v;
}

// Leaves said without an explicit operator ("it is a transfer to a payee they
// have never paid before", "sent by RTGS", "elderly customers", "aged 60 or more").
type Leaf = { fact: string; op: string; value: unknown };

function impliedLeaf(s: string): Leaf | null {
  const negated = /\b(not|never been|isn't|wasn't)\b/.test(s);
  if (/\bnever (paid|sent money to|transferred to)|have not paid before|not paid before|new payee|payee (is|was) new\b/.test(s)) {
    return { fact: "counterparty.is_new", op: "eq", value: true };
  }
  if (/\b(paid|sent money to) (this payee |them |it )?before\b/.test(s)) return { fact: "counterparty.is_new", op: "eq", value: false };
  if (/\b(payee|recipient|counterparty)\b/.test(s) && /\bconfirmed\b|\bfraudster\b/.test(s)) {
    return { fact: "counterparty.confirmed_fraud", op: "eq", value: !negated };
  }
  let m: RegExpExecArray | null;
  if ((m = /\b(?:sent |made |going )?(?:by|over|via|through|on) (npsb|beftn|rtgs|internal)\b/.exec(s))) {
    return { fact: "event.rail", op: "eq", value: m[1].toUpperCase() };
  }
  if ((m = /\baged? (60 or_more|band_\w+|18 to 25|26 to 35|36 to 45|46 to 59)\b/.exec(s))) {
    const band = m[1] === "60 or_more" || m[1] === "band_60plus" ? "60+" : m[1].replace(/^band_/, "").replace(/ to |_/, "-");
    return { fact: "event.customer.age_band", op: "eq", value: band };
  }
  if ((m = /\b(student|salaried|business|elderly|expat family|general)( segment)? customers?\b|\bcustomer is (an? )?(student|salaried|business|elderly|expat family)\b/.exec(s))) {
    const word = (m[1] || m[4]) as string;
    return { fact: "event.customer.segment", op: "eq", value: ENUMS["event.customer.segment"][word] };
  }
  if (/\b(made|done|used|paid) online\b|\bonline (card )?payment\b/.test(s)) return { fact: "event.entry_mode", op: "eq", value: "ONLINE" };
  if (/\b(point of sale|at a pos|in person)\b/.test(s)) return { fact: "event.entry_mode", op: "eq", value: "POS" };
  if (/\b(made|happened|done|sent) (from )?(at |in )?(the customer's |their )?home\b|\bat home\b/.test(s)) {
    return { fact: "txn.geo_is_home", op: "eq", value: !negated };
  }
  if (/\b(away from|outside|not in|not at) (the customer's |their )?home\b/.test(s)) return { fact: "txn.geo_is_home", op: "eq", value: false };
  return null;
}

const TYPE_WORDS: [RegExp, string][] = [
  [/\btransfer\b/, "TRANSFER"],
  [/\bmfs cash-out|cash-out\b/, "MFS_CASHOUT"],
  [/\bcard payment\b/, "CARD_TXN"],
  [/\bbill payment\b/, "BILL_PAY"],
];

function parseLeaf(s: string, text: Text): Condition {
  // "the amount is 50000 Taka or more" style
  const implied = impliedLeaf(s);
  const { window, rest } = readWindow(s);

  const phrase = rest;
  let cmp = readComparison(phrase, text);
  // a filter like "of 10000 Taka or more" was taken as the comparison: try again without it
  if (cmp && (/\bdevice\b/.test(phrase) && cmp.value === 10000 && cmp.op === "gte" || /\bcard\b/.test(phrase) && cmp.value === 100 && cmp.op === "lte")) {
    const again = readComparison(cmp.rest, text);
    if (again) cmp = { ...again, rest: cmp.rest + " " + (cmp.value === 10000 ? "10000" : "100") };
  }

  if (!cmp) {
    if (implied) return implied;
    // "it is a card payment" -> event.type
    if (/^(it|this|the event) (is|was) an? /.test(s)) {
      for (const [re, type] of TYPE_WORDS) if (re.test(s)) return { fact: "event.type", op: "eq", value: type };
    }
    // We can't read this part. Treat it as a fact we don't have (always
    // false) so the rest of the rule still works.
    console.warn(`could not read condition "${s}"`);
    return { fact: UNREAD, op: "eq", value: true };
  }

  // implied leaves win when the comparison is only part of their wording (e.g. "aged 60 or more")
  if (implied && implied.fact === "event.customer.age_band") {
    return implied;
  }

  let fact = identify(cmp.rest, window, s);
  // "it is 5000 Taka or more" / "the payment is at least 100": the amount
  if (fact === UNREAD && window === null && typeof cmp.value === "number" &&
      /^(it|this one|this|the (payment|transfer|transaction|cash-out|card payment|bill payment|event))( is| was)?( worth| for)?( taka)?$/.test(cmp.rest.trim())) {
    fact = "event.amount";
  }
  let value = cmp.value;
  if (Array.isArray(value)) value = value.map((v) => fixEnum(fact, v));
  else value = fixEnum(fact, value);
  if (fact === "event.type" && typeof value === "string") {
    const lower = value.toLowerCase();
    for (const [re, type] of TYPE_WORDS) if (re.test(lower)) value = type;
  }
  return { fact, op: cmp.op, value };
}

// ---------------------------------------------------------------- entry

export function parseRule(raw: string): ParsedRule {
  const text = prepare(raw);
  const outcome = parseOutcome(text.s);
  let cond = stripOutcome(text.s);
  cond = glueLists(cond);
  const tokens = tokenize(cond).filter((t) => t !== ".");
  const when = parseGroup(tokens, text);
  return {
    when,
    then: { decision: outcome.decision, reason: outcome.reason, freeze: outcome.freeze },
    stop: outcome.stop,
  };
}

// True when some part of the rule mapped to nothing we know. That is either a
// thing the keyword table doesn't define (correct) or a phrase we misread, so
// it's worth a second opinion.
export function hasUnknown(c: Condition): boolean {
  if ("all" in c) return c.all.some(hasUnknown);
  if ("any" in c) return c.any.some(hasUnknown);
  if ("not" in c) return hasUnknown(c.not);
  return c.fact === UNREAD;
}

// A second safety net for confident misreads. Every value written in the rule
// (numbers, quoted text, enum words like NPSB or STUDENT) should show up
// somewhere in what we compiled; if one didn't, part of the rule was dropped.
// Multipliers ("3 times the average") aren't something the parser handles.
// Returns what looks lost, so the caller can ask the AI fallback instead.
const CHECKED_WORDS: Record<string, string> = {
  npsb: "NPSB", beftn: "BEFTN", rtgs: "RTGS", internal: "INTERNAL",
  student: "STUDENT", students: "STUDENT", salaried: "SALARIED", business: "BUSINESS",
  elderly: "ELDERLY", "expat family": "EXPAT_FAMILY", online: "ONLINE", pos: "POS",
};

export function lostParts(raw: string, when: Condition): string[] {
  const text = prepare(raw);
  const cond = stripOutcome(text.s).replace(/\bparen_\w+/g, " ");
  const values = new Set<string>();
  const digits = new Set<string>();
  (function walk(c: Condition) {
    if ("all" in c) return c.all.forEach(walk);
    if ("any" in c) return c.any.forEach(walk);
    if ("not" in c) return walk(c.not);
    for (const d of c.fact.match(/\d+/g) ?? []) digits.add(d);
    // keyword features with a fixed amount filter in the table
    if (c.fact.startsWith("f.small_card_")) digits.add("100");
    if (c.fact.startsWith("f.dev_big_")) digits.add("10000");
    for (const v of Array.isArray(c.value) ? c.value : [c.value]) {
      if (typeof v === "string") values.add(v);
      else if (typeof v === "number") digits.add(String(v));
    }
  })(when);

  const lost: string[] = [];
  for (const m of cond.matchAll(/\bqq(\d+)\b/g)) {
    const q = text.quotes[Number(m[1])];
    if (!values.has(q)) lost.push(`"${q}"`);
  }
  // a fact the keyword table leaves undefined (say a 15-minute window) was
  // read on purpose, and its numbers have nowhere to go
  const undef = JSON.stringify(when).includes(`"fact":"${UNDEFINED}"`);
  for (const m of cond.matchAll(/(?<![\w.])\d+(?:\.\d+)?(?![\w.])/g)) {
    if (!undef && !digits.has(String(Number(m[0])))) lost.push(m[0]);
  }
  for (const [word, value] of Object.entries(CHECKED_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(cond) && !values.has(value)) lost.push(word);
  }
  const bands: Record<string, string> = { band_60plus: "60+", band_18_25: "18-25", band_26_35: "26-35", band_36_45: "36-45", band_46_59: "46-59" };
  for (const [tok, value] of Object.entries(bands)) {
    if (cond.includes(tok) && !values.has(value)) lost.push(value);
  }
  const mult = /\b(\d+(?:\.\d+)? times (?:the|their|his|her|its|of|as)|twice|double|triple|half (?:of|the))\b/.exec(cond);
  if (mult) lost.push(mult[0]);
  return lost;
}
