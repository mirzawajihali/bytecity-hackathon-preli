import { FloatValue, isObject } from "./json";
import { isDate, isTimestamp, toMs } from "./time";

export class RequestError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

export const MONEY_IN = new Set(["SALARY_CREDIT", "REMITTANCE_IN"]);
export const MONEY_OUT = new Set(["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"]);
export const isMoney = (type: string) => MONEY_IN.has(type) || MONEY_OUT.has(type);

const SEGMENTS = ["STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL"];
const AGE_BANDS = ["18-25", "26-35", "36-45", "46-59", "60+"];
const RAILS = ["NPSB", "BEFTN", "RTGS", "INTERNAL"];
const ENTRY_MODES = ["ONLINE", "POS"];
const VERDICTS = ["FRAUD", "LEGIT"];
const DECISIONS = ["APPROVE", "HOLD", "DECLINE"];
const REASONS = [
  "ACCOUNT_TAKEOVER",
  "MULE_ACTIVITY",
  "SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING",
  "DORMANT_REACTIVATION",
  "NONE",
];

// A field check: returns true when the value is acceptable.
type Check = (v: any) => boolean;

const str: Check = (v) => typeof v === "string";
const int: Check = (v) => typeof v === "number" && Number.isInteger(v);
const nonNeg: Check = (v) => int(v) && v >= 0;
const positive: Check = (v) => int(v) && v > 0;
const bool: Check = (v) => typeof v === "boolean";
const ts: Check = isTimestamp;
const oneOf = (list: string[]): Check => (v) => typeof v === "string" && list.includes(v);

// Schema: field -> check, or a nested schema for an object block.
type Schema = { [field: string]: Check | Schema };

const CUSTOMER: Schema = {
  id: str,
  segment: oneOf(SEGMENTS),
  age_band: oneOf(AGE_BANDS),
  account_age_days: nonNeg,
  last_active_days: nonNeg,
  avg_monthly_out: nonNeg,
  home_geo: str,
};

const MONEY: Schema = { customer: CUSTOMER, account_id: str, amount: positive };

const TYPES: Record<string, Schema> = {
  SESSION_START: {},
  SESSION_END: {},
  RULES_UPDATE: {},
  ANALYST_VERDICT: { ref_seq: int, verdict: oneOf(VERDICTS) },
  BENEFICIARY_ADD: { customer: CUSTOMER, beneficiary: { account_id: str, bank: str, name: str } },
  BILL_PAY: { ...MONEY, biller_category: str },
  CARD_TXN: {
    ...MONEY,
    card_id: str,
    merchant: { id: str, category: str, country: str },
    entry_mode: oneOf(ENTRY_MODES),
  },
  DEVICE_CHANGE: { customer: CUSTOMER, old_device_id: str, new_device_id: str },
  LOGIN: { customer: CUSTOMER, device_id: str, geo: str, success: bool },
  MFS_CASHOUT: { ...MONEY, agent_id: str, geo: str },
  PASSWORD_RESET: { customer: CUSTOMER, device_id: str, method: str },
  REMITTANCE_IN: { ...MONEY, source_country: str },
  SALARY_CREDIT: { ...MONEY, source: str },
  SIM_SWAP: { customer: CUSTOMER },
  TRANSFER: {
    ...MONEY,
    rail: oneOf(RAILS),
    device_id: str,
    geo: str,
    counterparty: { account_id: str, bank: str, name: str },
  },
};

const fail = (code: string) => {
  throw new RequestError(400, code);
};

function checkSchema(obj: Record<string, any>, schema: Schema) {
  for (const [field, check] of Object.entries(schema)) {
    const v = obj[field];
    if (v === undefined || v === null) fail("MISSING_FIELD");
    if (typeof check === "function") {
      if (v instanceof FloatValue || !check(v)) fail("INVALID_FIELD");
    } else {
      if (!isObject(v)) fail("INVALID_FIELD");
      checkSchema(v, check);
    }
  }
}

function checkRuleset(rs: any) {
  if (!isObject(rs)) fail("INVALID_FIELD");
  checkSchema(rs, { version: str, default: { decision: oneOf(DECISIONS), reason: oneOf(REASONS) } });
  if (rs.rules === undefined || rs.rules === null) fail("MISSING_FIELD");
  if (!Array.isArray(rs.rules)) fail("INVALID_FIELD");
  for (const r of rs.rules) {
    if (!isObject(r)) fail("INVALID_FIELD");
    checkSchema(r, { id: str, priority: int, enabled: bool, text: str });
  }
}

function checkConfig(cfg: any) {
  if (!isObject(cfg)) fail("INVALID_FIELD");
  checkSchema(cfg, {
    night_start: ts,
    night_end: ts,
    hold_capacity_per_hour: nonNeg,
    gap_timeout_ms: nonNeg,
  });
  if (cfg.accounts === undefined || cfg.accounts === null) fail("MISSING_FIELD");
  if (!Array.isArray(cfg.accounts)) fail("INVALID_FIELD");
  for (const a of cfg.accounts) {
    if (!isObject(a)) fail("INVALID_FIELD");
    checkSchema(a, { account_id: str, customer_id: str, balance: nonNeg });
  }
  if (cfg.rules === undefined || cfg.rules === null) fail("MISSING_FIELD");
  checkRuleset(cfg.rules);
}

// Envelope checks. Returns the type so the caller can look up the session.
export function checkEnvelope(body: unknown): string {
  if (!isObject(body)) throw new RequestError(400, "MALFORMED_JSON");
  for (const f of ["session_id", "seq", "type", "ts", "received_at"]) {
    if (body[f] === undefined || body[f] === null) fail("MISSING_FIELD");
  }
  if (typeof body.type !== "string") fail("INVALID_FIELD");
  if (!(body.type in TYPES)) fail("UNKNOWN_TYPE");
  if (!str(body.session_id)) fail("INVALID_FIELD");
  if (body.seq instanceof FloatValue || !int(body.seq) || body.seq < 1) fail("INVALID_FIELD");
  if (!isTimestamp(body.ts) || !isTimestamp(body.received_at)) fail("INVALID_FIELD");
  // received_at is never earlier than ts
  if (toMs(body.received_at) < toMs(body.ts)) fail("INVALID_FIELD");
  return body.type;
}

// Field checks for the event type (envelope already checked).
export function checkFields(body: Record<string, any>) {
  const type = body.type as string;
  checkSchema(body, TYPES[type]);

  if (type === "SESSION_START") {
    if (body.config === undefined || body.config === null) fail("MISSING_FIELD");
    checkConfig(body.config);
  }
  if (type === "RULES_UPDATE") {
    if (body.rules === undefined || body.rules === null) fail("MISSING_FIELD");
    checkRuleset(body.rules);
  }
  if (type === "TRANSFER") {
    const cp = body.counterparty;
    if (!("first_seen" in cp)) fail("MISSING_FIELD");
    if (cp.first_seen !== null && !isDate(cp.first_seen)) fail("INVALID_FIELD");
  }
  if ((type === "TRANSFER" || type === "MFS_CASHOUT") && body.memo != null && !str(body.memo)) {
    fail("INVALID_FIELD");
  }
}
