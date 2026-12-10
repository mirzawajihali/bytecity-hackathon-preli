// Optional AI fallback for rule texts the parser can't fully read.
//
// Only used when LLM_API_KEY is set, and only for a rule whose parse failed or
// mapped some phrase to nothing we know. Talks to any OpenAI-compatible chat
// API (OpenRouter by default). The answer is checked strictly against the
// keyword table before it's used, results are cached by rule text, there's a
// hard limit on calls (to keep the bill small), and a timeout well inside the
// 8 second budget. If anything goes wrong we just keep the parser's result.
import { BUILTINS, FEATURE_NAMES } from "../features";
import { Condition } from "./engine";
import { ParsedRule, UNDEFINED } from "./parser";

const KEY = process.env.LLM_API_KEY;
const MODEL = process.env.LLM_MODEL || "anthropic/claude-haiku-5.5";
const BASE_URL = (process.env.LLM_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/$/, "");
const MAX_CALLS = Number(process.env.LLM_MAX_CALLS) || 300;
const TIMEOUT_MS = 4500;

export const llmStats = { llmEnabled: !!KEY, llmModel: MODEL, llmCalls: 0, llmUsed: 0, llmRejected: 0, llmErrors: 0 };

const EVENT_FIELDS = [
  "event.type", "event.amount", "event.account_id", "event.customer.id", "event.customer.segment",
  "event.customer.age_band", "event.customer.account_age_days", "event.customer.last_active_days",
  "event.customer.avg_monthly_out", "event.customer.home_geo", "event.geo", "event.device_id", "event.rail",
  "event.memo", "event.counterparty.account_id", "event.counterparty.bank", "event.counterparty.name",
  "event.counterparty.first_seen", "event.agent_id", "event.card_id", "event.merchant.id",
  "event.merchant.category", "event.merchant.country", "event.entry_mode", "event.biller_category",
  "event.source", "event.source_country", "event.success", "event.old_device_id", "event.new_device_id",
  "event.method", "event.beneficiary.account_id", "event.beneficiary.bank", "event.beneficiary.name",
  "event.ref_seq", "event.verdict",
];
const KNOWN = new Set([...EVENT_FIELDS, ...BUILTINS, ...FEATURE_NAMES]);

const PROMPT = `You translate one bank fraud rule, spoken in English, into JSON. Reply with JSON only:
{"when": <condition>, "then": {"decision": "APPROVE"|"HOLD"|"DECLINE", "reason": "ACCOUNT_TAKEOVER"|"MULE_ACTIVITY"|"SOCIAL_ENGINEERING_SCAM"|"CARD_TESTING"|"DORMANT_REACTIVATION"|"NONE", "freeze": bool}, "stop": bool}
condition = {"fact": keyword, "op": op, "value": v} | {"all": [..]} | {"any": [..]} | {"not": condition}
ops: eq, neq (same JSON type as the fact), gt, gte, lt, lte (integers), in, not_in (array), contains_any (array of strings), is_missing (value null).

Conventions: "X or more"/"at least X" = gte; "X or less"/"no more than X" = lte; "more than X" = gt; "less than X" = lt; "is not equal to"/"is something other than" = neq; "it is not the case that ..." = not over that group; "is missing or null" = is_missing; "is one of"/"is none of" = in/not_in; "contains any of these, ignoring case" = contains_any. "both..and" = all, "either..or" = any, "all of these"/"N things" = all, "any one of these" = any. Quoted text is an exact string value. "the number 1" is a number, "the string \\"7000\\"" is a string, booleans are true/false. Enum words: rails NPSB BEFTN RTGS INTERNAL; segments STUDENT SALARIED BUSINESS ELDERLY EXPAT_FAMILY GENERAL; age bands 18-25 26-35 36-45 46-59 60+ ("aged 60 or more" = eq "60+"); entry modes ONLINE POS; event types TRANSFER MFS_CASHOUT CARD_TXN BILL_PAY etc. "a transfer to a payee they have never paid before" = counterparty.is_new eq true. Outcome: "freeze the account" = freeze true; "don't check any further rules" = stop true; "keep checking the rest" = stop false.
If the rule names something not in the keyword list below (a risk score, a window that isn't listed), use fact "undefined". Never pick a nearby window instead.

Keywords:
event.<field>: fields of the current event (event.amount, event.rail, event.memo, event.customer.segment, event.customer.age_band, event.customer.account_age_days, event.customer.last_active_days, event.customer.avg_monthly_out, event.customer.home_geo, event.geo, event.device_id, event.counterparty.bank/name/account_id, event.merchant.category/country/id, event.entry_mode, event.biller_category, event.agent_id, event.card_id, event.type, ...)
account.balance: what the customer could still spend just before this event
txn.hour: Dhaka clock hour 0-23; txn.geo_is_home: geo equals customer home_geo; txn.amount_pct_of_monthly_avg: amount*100/avg monthly outgoing
counterparty.is_new: payee never paid before; counterparty.first_seen_days: days since first paid this payee; counterparty.confirmed_fraud: payee confirmed fraudster by analysts; counterparty.mins_since_beneficiary_add: minutes since this payee was added as beneficiary
"outgoing payments" = transfers, MFS cash-outs, card payments or bill payments, same account, current one NOT counted unless said:
f.out_count_{10,15,20,25,30}m count; f.out_cnt_60m count in 60 min; f.out_sum_{15,30,60,90}m sum; f.out_sum_30m_inc sum in 30 min INCLUDING this one; f.mins_since_out minutes since latest
f.failed_logins_{20,30,45,60}m failed logins of the customer; f.failed_25m failed logins in 25 min; f.mins_since_fail since latest failed login; f.mins_since_login since latest successful login
f.dev_fail_30m failed logins on the same device in 30 min; f.devices_60m different devices the customer logged in from in 60 min; f.dev_people_60m different customers with logins or transfers on the same device in 60 min; f.dev_big_60m transfers or MFS cash-outs of at least 10000 on the same device in 60 min
f.mins_since_sim_swap; f.mins_since_device_change; f.new_device (new device id of latest device change); f.mins_since_reset; f.last_reset_method (method of latest password reset)
f.card_cnt_5m, f.card_count_10m, f.card_txn_15m, f.card_30m: card payments on the same card in 5/10/15/30 min; f.small_card_10m: card payments of at most 100 on the same card in 10 min; f.card_max_30m largest card payment in 30 min (excl. this one); f.card_max_120m largest in 120 min including this one
f.cashouts_10m MFS cash-outs of the account in 10 min; f.cash_count_60m MFS cash-outs of the customer in 60 min; f.cash_max_45m largest MFS cash-out in 45 min; f.agents_90m different MFS agents in 90 min including this one
f.bills_20m bill payments in 20 min; f.tr_max_60m largest transfer of the account in 60 min; f.out_new_sum_90m sum of transfers to never-paid-before payees in 90 min; f.cust_amt_60m sum of the customer's transfers and logins in 60 min
f.senders_15m (incl. this one), f.cp_senders_30m (incl.), f.senders_to_cp_60m (incl.), f.payers_60m (NOT incl.): different sender accounts of transfers to this payee
f.last_memo memo of latest earlier transfer; f.last_out_memo memo of latest earlier transfer or MFS cash-out`;

const OPS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains_any", "is_missing"]);
const DECISIONS = new Set(["APPROVE", "HOLD", "DECLINE"]);
const REASONS = new Set(["ACCOUNT_TAKEOVER", "MULE_ACTIVITY", "SOCIAL_ENGINEERING_SCAM", "CARD_TESTING", "DORMANT_REACTIVATION", "NONE"]);

const scalar = (v: unknown) => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isInteger(v));

// Checks the shape strictly. Unknown keywords become "undefined" (missing).
function checkCondition(c: any, depth: number): Condition {
  if (depth > 8 || !c || typeof c !== "object" || Array.isArray(c)) throw new Error("bad condition");
  const keys = Object.keys(c);
  if (keys.length === 1 && Array.isArray(c.all)) return { all: c.all.map((x: any) => checkCondition(x, depth + 1)) };
  if (keys.length === 1 && Array.isArray(c.any)) return { any: c.any.map((x: any) => checkCondition(x, depth + 1)) };
  if (keys.length === 1 && "not" in c) return { not: checkCondition(c.not, depth + 1) };
  if (typeof c.fact !== "string" || !OPS.has(c.op)) throw new Error("bad leaf");
  const fact = KNOWN.has(c.fact) ? c.fact : UNDEFINED;
  const v = c.value;
  switch (c.op) {
    case "is_missing":
      return { fact, op: "is_missing", value: null };
    case "gt": case "gte": case "lt": case "lte":
      if (typeof v !== "number" || !Number.isInteger(v)) throw new Error("bad number");
      break;
    case "in": case "not_in":
      if (!Array.isArray(v) || !v.every(scalar)) throw new Error("bad list");
      break;
    case "contains_any":
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error("bad string list");
      break;
    default:
      if (!scalar(v)) throw new Error("bad value");
  }
  return { fact, op: c.op, value: v };
}

function checkRule(r: any): ParsedRule {
  if (!r || typeof r !== "object" || !r.then) throw new Error("bad rule");
  const { decision, reason, freeze } = r.then;
  if (!DECISIONS.has(decision) || !REASONS.has(reason)) throw new Error("bad outcome");
  return {
    when: checkCondition(r.when, 0),
    then: { decision, reason, freeze: decision === "DECLINE" && freeze === true },
    stop: r.stop === true,
  };
}

async function ask(text: string): Promise<ParsedRule | null> {
  if (!KEY || llmStats.llmCalls >= MAX_CALLS) return null;
  llmStats.llmCalls++;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0,
        max_tokens: 800,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: PROMPT },
          { role: "user", content: text },
        ],
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data: any = await res.json();
    let content: string = data?.choices?.[0]?.message?.content ?? "";
    content = content.replace(/^```(?:json)?\s*|\s*```$/g, "");
    try {
      const rule = checkRule(JSON.parse(content));
      llmStats.llmUsed++;
      return rule;
    } catch (err) {
      llmStats.llmRejected++;
      console.warn("AI answer rejected:", (err as Error).message);
      return null;
    }
  } catch (err) {
    llmStats.llmErrors++;
    cache.delete(text); // a failed call may be retried by a later ruleset
    console.warn("AI call failed:", (err as Error).message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const cache = new Map<string, Promise<ParsedRule | null>>();

export const llmEnabled = () => !!KEY;

export function translateWithLlm(text: string): Promise<ParsedRule | null> {
  if (!KEY) return Promise.resolve(null);
  let p = cache.get(text);
  if (!p) {
    p = ask(text);
    cache.set(text, p);
  }
  return p;
}
