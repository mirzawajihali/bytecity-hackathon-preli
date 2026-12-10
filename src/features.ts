// Built-in facts and history features from the keyword table.
import { daysBetween, dhakaHour, minutesBetween } from "./time";
import { MONEY_OUT } from "./validate";

export interface HistEvent {
  seq: number;
  type: string;
  tsMs: number;
  ev: Record<string, any>;
}

// What a fact computation can see.
export interface FactContext {
  ev: Record<string, any>; // current event
  tsMs: number;
  history: HistEvent[]; // earlier processed events, in seq order
  balanceBefore: number; // available balance of account_id before this event
  confirmedFraud: Set<string>;
}

type Key = "account" | "customer" | "card" | "device" | "payee";

function keyOf(ev: Record<string, any>, key: Key): unknown {
  switch (key) {
    case "account":
      return ev.account_id;
    case "customer":
      return ev.customer?.id;
    case "card":
      return ev.card_id;
    case "device":
      return ev.device_id;
    case "payee":
      return ev.counterparty?.account_id;
  }
}

const OUT = ["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"];

interface Feature {
  types: string[];
  key: Key;
  window?: number; // minutes; undefined = whole night
  current?: boolean; // the current event counts too
  filter?: (ev: Record<string, any>) => boolean;
  agg:
    | { kind: "count" }
    | { kind: "distinct"; field: (ev: any) => unknown }
    | { kind: "sum" }
    | { kind: "max" }
    | { kind: "minsSince" }
    | { kind: "latest"; field: (ev: any) => unknown };
}

const count = { kind: "count" } as const;
const failed = (ev: any) => ev.success === false;
const succeeded = (ev: any) => ev.success === true;

const FEATURES: Record<string, Feature> = {
  "f.agents_90m": { types: ["MFS_CASHOUT"], key: "account", window: 90, current: true, agg: { kind: "distinct", field: (e) => e.agent_id } },
  "f.bills_20m": { types: ["BILL_PAY"], key: "account", window: 20, agg: count },
  "f.card_30m": { types: ["CARD_TXN"], key: "card", window: 30, agg: count },
  "f.card_cnt_5m": { types: ["CARD_TXN"], key: "card", window: 5, agg: count },
  "f.card_count_10m": { types: ["CARD_TXN"], key: "card", window: 10, agg: count },
  "f.card_max_120m": { types: ["CARD_TXN"], key: "card", window: 120, current: true, agg: { kind: "max" } },
  "f.card_max_30m": { types: ["CARD_TXN"], key: "card", window: 30, agg: { kind: "max" } },
  "f.card_txn_15m": { types: ["CARD_TXN"], key: "card", window: 15, agg: count },
  "f.cash_count_60m": { types: ["MFS_CASHOUT"], key: "customer", window: 60, agg: count },
  "f.cash_max_45m": { types: ["MFS_CASHOUT"], key: "account", window: 45, agg: { kind: "max" } },
  "f.cashouts_10m": { types: ["MFS_CASHOUT"], key: "account", window: 10, agg: count },
  "f.cp_senders_30m": { types: ["TRANSFER"], key: "payee", window: 30, current: true, agg: { kind: "distinct", field: (e) => e.account_id } },
  "f.cust_amt_60m": { types: ["TRANSFER", "LOGIN"], key: "customer", window: 60, agg: { kind: "sum" } },
  "f.dev_big_60m": { types: ["TRANSFER", "MFS_CASHOUT"], key: "device", window: 60, filter: (e) => typeof e.amount === "number" && e.amount >= 10000, agg: count },
  "f.dev_fail_30m": { types: ["LOGIN"], key: "device", window: 30, filter: failed, agg: count },
  "f.dev_people_60m": { types: ["LOGIN", "TRANSFER"], key: "device", window: 60, agg: { kind: "distinct", field: (e) => e.customer?.id } },
  "f.devices_60m": { types: ["LOGIN"], key: "customer", window: 60, agg: { kind: "distinct", field: (e) => e.device_id } },
  "f.failed_25m": { types: ["LOGIN"], key: "customer", window: 25, filter: failed, agg: count },
  "f.last_memo": { types: ["TRANSFER"], key: "account", agg: { kind: "latest", field: (e) => e.memo } },
  "f.last_out_memo": { types: ["TRANSFER", "MFS_CASHOUT"], key: "account", agg: { kind: "latest", field: (e) => e.memo } },
  "f.last_reset_method": { types: ["PASSWORD_RESET"], key: "customer", agg: { kind: "latest", field: (e) => e.method } },
  "f.mins_since_device_change": { types: ["DEVICE_CHANGE"], key: "customer", agg: { kind: "minsSince" } },
  "f.mins_since_fail": { types: ["LOGIN"], key: "customer", filter: failed, agg: { kind: "minsSince" } },
  "f.mins_since_login": { types: ["LOGIN"], key: "customer", filter: succeeded, agg: { kind: "minsSince" } },
  "f.mins_since_out": { types: OUT, key: "account", agg: { kind: "minsSince" } },
  "f.mins_since_reset": { types: ["PASSWORD_RESET"], key: "customer", agg: { kind: "minsSince" } },
  "f.mins_since_sim_swap": { types: ["SIM_SWAP"], key: "customer", agg: { kind: "minsSince" } },
  "f.new_device": { types: ["DEVICE_CHANGE"], key: "customer", agg: { kind: "latest", field: (e) => e.new_device_id } },
  "f.out_cnt_60m": { types: OUT, key: "account", window: 60, agg: count },
  "f.out_new_sum_90m": { types: ["TRANSFER"], key: "account", window: 90, filter: (e) => e.counterparty?.first_seen == null, agg: { kind: "sum" } },
  "f.out_sum_30m_inc": { types: OUT, key: "account", window: 30, current: true, agg: { kind: "sum" } },
  "f.payers_60m": { types: ["TRANSFER"], key: "payee", window: 60, agg: { kind: "distinct", field: (e) => e.account_id } },
  "f.senders_15m": { types: ["TRANSFER"], key: "payee", window: 15, current: true, agg: { kind: "distinct", field: (e) => e.account_id } },
  "f.senders_to_cp_60m": { types: ["TRANSFER"], key: "payee", window: 60, current: true, agg: { kind: "distinct", field: (e) => e.account_id } },
  "f.small_card_10m": { types: ["CARD_TXN"], key: "card", window: 10, filter: (e) => typeof e.amount === "number" && e.amount <= 100, agg: count },
  "f.tr_max_60m": { types: ["TRANSFER"], key: "account", window: 60, agg: { kind: "max" } },
};
for (const n of [20, 30, 45, 60]) {
  FEATURES[`f.failed_logins_${n}m`] = { types: ["LOGIN"], key: "customer", window: n, filter: failed, agg: count };
}
for (const n of [10, 15, 20, 25, 30]) {
  FEATURES[`f.out_count_${n}m`] = { types: OUT, key: "account", window: n, agg: count };
}
for (const n of [15, 30, 60, 90]) {
  FEATURES[`f.out_sum_${n}m`] = { types: OUT, key: "account", window: n, agg: { kind: "sum" } };
}

export const BUILTINS = [
  "account.balance",
  "txn.hour",
  "txn.geo_is_home",
  "txn.amount_pct_of_monthly_avg",
  "counterparty.is_new",
  "counterparty.first_seen_days",
  "counterparty.confirmed_fraud",
  "counterparty.mins_since_beneficiary_add",
];

export const FEATURE_NAMES = Object.keys(FEATURES);

// Facts that go into the response (built-ins and features, never event.*).
export function isReportedFact(name: string): boolean {
  return BUILTINS.includes(name) || name in FEATURES;
}

// A JSON-typed key so that 1 and "1" stay different in distinct counts.
const typedKey = (v: unknown) => typeof v + ":" + String(v);

function computeFeature(f: Feature, ctx: FactContext): unknown {
  const keyVal = keyOf(ctx.ev, f.key);
  if (keyVal === undefined || keyVal === null) return null;

  const t = ctx.tsMs;
  const from = f.window === undefined ? -Infinity : t - f.window * 60000;
  const items: HistEvent[] = [];
  const qualifies = (h: HistEvent) =>
    f.types.includes(h.type) &&
    keyOf(h.ev, f.key) === keyVal &&
    h.tsMs >= from &&
    h.tsMs <= t &&
    (!f.filter || f.filter(h.ev));

  for (const h of ctx.history) if (qualifies(h)) items.push(h);
  if (f.current) {
    const cur: HistEvent = { seq: -1, type: ctx.ev.type, tsMs: t, ev: ctx.ev };
    if (qualifies(cur)) items.push(cur);
  }

  const agg = f.agg;
  switch (agg.kind) {
    case "count":
      return items.length;
    case "distinct": {
      const seen = new Set<string>();
      for (const h of items) {
        const v = agg.field(h.ev);
        if (v !== undefined && v !== null) seen.add(typedKey(v));
      }
      return seen.size;
    }
    case "sum": {
      let s = 0;
      for (const h of items) if (typeof h.ev.amount === "number") s += h.ev.amount;
      return s;
    }
    case "max": {
      let m: number | null = null;
      for (const h of items) if (typeof h.ev.amount === "number" && (m === null || h.ev.amount > m)) m = h.ev.amount;
      return m;
    }
    case "minsSince": {
      const last = items[items.length - 1];
      return last ? minutesBetween(last.tsMs, t) : null;
    }
    case "latest": {
      const last = items[items.length - 1];
      if (!last) return null;
      const v = agg.field(last.ev);
      return v === undefined ? null : v;
    }
  }
}

function computeBuiltin(name: string, ctx: FactContext): unknown {
  const ev = ctx.ev;
  const isOut = MONEY_OUT.has(ev.type);
  const isTransfer = ev.type === "TRANSFER";
  if (!isOut) return null;

  switch (name) {
    case "account.balance":
      return ctx.balanceBefore;
    case "txn.hour":
      return dhakaHour(ev.ts);
    case "txn.geo_is_home":
      return typeof ev.geo === "string" ? ev.geo === ev.customer.home_geo : null;
    case "txn.amount_pct_of_monthly_avg":
      return Math.floor((ev.amount * 100) / Math.max(1, ev.customer.avg_monthly_out));
    case "counterparty.is_new":
      return isTransfer ? ev.counterparty.first_seen === null : null;
    case "counterparty.first_seen_days":
      return isTransfer && ev.counterparty.first_seen ? daysBetween(ev.counterparty.first_seen, ev.ts) : null;
    case "counterparty.confirmed_fraud":
      return isTransfer ? ctx.confirmedFraud.has(ev.counterparty.account_id) : null;
    case "counterparty.mins_since_beneficiary_add": {
      if (!isTransfer) return null;
      for (let i = ctx.history.length - 1; i >= 0; i--) {
        const h = ctx.history[i];
        if (
          h.type === "BENEFICIARY_ADD" &&
          h.ev.customer?.id === ev.customer.id &&
          h.ev.beneficiary?.account_id === ev.counterparty.account_id
        ) {
          return minutesBetween(h.tsMs, ctx.tsMs);
        }
      }
      return null;
    }
  }
  return null;
}

// Value of one fact for the current event. null means missing.
export function factValue(name: string, ctx: FactContext): unknown {
  if (name.startsWith("event.")) {
    let v: any = ctx.ev;
    for (const part of name.slice(6).split(".")) {
      if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
      v = v[part];
    }
    if (v === undefined || v === null || typeof v === "object") return null;
    return v;
  }
  if (name in FEATURES) return computeFeature(FEATURES[name], ctx);
  if (BUILTINS.includes(name)) return computeBuiltin(name, ctx);
  return null; // not in the keyword table
}
