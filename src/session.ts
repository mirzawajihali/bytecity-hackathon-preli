// One night: its ledger, history, live rules and the seq sequencer.
import { canonical } from "./json";
import { FactContext, HistEvent, factValue, isReportedFact } from "./features";
import { CompiledRule, Ruleset, factsOf, runRules } from "./rules/engine";
import { compileRuleset } from "./rules/compile";
import { hourKey, toMs } from "./time";
import { MONEY_IN, MONEY_OUT, RequestError, isMoney } from "./validate";
import { saveEvent } from "./store";

export interface Reply {
  status: number;
  body: Record<string, any>;
}

interface Pending {
  ev: Record<string, any>;
  key: string; // canonical payload
  waiters: { resolve: (r: Reply) => void }[];
}

interface Hold {
  accountId: string;
  amount: number;
  receiver?: string; // INTERNAL transfer receiver
  open: boolean;
}

const ACK = () => ({ decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] });

// Duplicates are compared without received_at, which can differ per delivery.
export function payloadKey(ev: Record<string, any>): string {
  const { received_at, ...rest } = ev;
  return canonical(rest);
}

export class Session {
  // sequencer
  private nextSeq = 1;
  private pending = new Map<number, Pending>();
  private stored = new Map<number, { key: string; reply: Reply }>();
  private gapTimer: NodeJS.Timeout | null = null;
  private draining = false;

  // bank state
  private gapTimeoutMs: number;
  private holdCapacity: number;
  private balances = new Map<string, number>();
  private frozen = new Set<string>();
  private holds = new Map<number, Hold>();
  private holdsPerHour = new Map<string, number>();
  private confirmedFraud = new Set<string>();
  private history: HistEvent[] = [];
  private processed = new Map<number, HistEvent>();
  private rules: Ruleset;

  constructor(public id: string, config: Record<string, any>) {
    this.gapTimeoutMs = config.gap_timeout_ms;
    this.holdCapacity = config.hold_capacity_per_hour;
    for (const a of config.accounts) this.balances.set(a.account_id, a.balance);
    // Until the first ruleset compiles, everything gets the default.
    this.rules = { version: "", default: config.rules.default, rules: [] };
  }

  hasAccount(id: string): boolean {
    return this.balances.has(id);
  }

  // Entry point for a valid event. Resolves when its turn has been processed.
  submit(ev: Record<string, any>): Promise<Reply> {
    const seq: number = ev.seq;
    const key = payloadKey(ev);

    const done = this.stored.get(seq);
    if (done) {
      if (done.key !== key) throw new RequestError(409, "PAYLOAD_MISMATCH");
      return Promise.resolve(done.reply);
    }
    if (seq < this.nextSeq) throw new RequestError(409, "STALE_SEQ");

    let p = this.pending.get(seq);
    if (p) {
      if (p.key !== key) throw new RequestError(409, "PAYLOAD_MISMATCH");
    } else {
      p = { ev, key, waiters: [] };
      this.pending.set(seq, p);
      // Start compiling rules right away so the turn itself is quick.
      if (ev.type === "RULES_UPDATE") compileRuleset(ev.rules).catch(() => {});
    }
    const promise = new Promise<Reply>((resolve) => p!.waiters.push({ resolve }));
    this.drain();
    return promise;
  }

  // Rebuild state after a restart by running the saved events again, in order.
  async restore(events: Record<string, any>[]) {
    for (const ev of events) {
      const reply = await this.process(ev);
      this.stored.set(ev.seq, { key: payloadKey(ev), reply });
      this.nextSeq = ev.seq + 1;
    }
  }

  // Process everything that is next in line, then arm the gap timer if blocked.
  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pending.has(this.nextSeq)) {
        this.clearGapTimer();
        const seq = this.nextSeq;
        const p = this.pending.get(seq)!;
        let reply: Reply;
        try {
          reply = await this.process(p.ev);
        } catch (err) {
          console.error(`[${this.id}] seq ${seq} failed`, err);
          reply = { status: 200, body: ACK() };
        }
        this.stored.set(seq, { key: p.key, reply });
        this.pending.delete(seq);
        this.nextSeq = seq + 1;
        for (const w of p.waiters) w.resolve(reply);
        saveEvent(this.id, seq, JSON.stringify(p.ev));
      }
    } finally {
      this.draining = false;
    }
    if (this.pending.size > 0 && !this.gapTimer) {
      this.gapTimer = setTimeout(() => this.giveUp(), this.gapTimeoutMs);
    }
  }

  // The missing seqs did not arrive in time: skip all of them at once.
  private giveUp() {
    this.gapTimer = null;
    if (this.pending.size === 0 || this.pending.has(this.nextSeq)) return;
    this.nextSeq = Math.min(...this.pending.keys());
    this.drain();
  }

  private clearGapTimer() {
    if (this.gapTimer) clearTimeout(this.gapTimer);
    this.gapTimer = null;
  }

  // Runs one event in its turn.
  private async process(ev: Record<string, any>): Promise<Reply> {
    const type: string = ev.type;
    let reply: Reply;

    if (type === "SESSION_START") {
      reply = await this.applyRuleset(ev.config.rules);
    } else if (type === "RULES_UPDATE") {
      reply = await this.applyRuleset(ev.rules);
    } else if (type === "ANALYST_VERDICT") {
      this.verdict(ev);
      reply = { status: 200, body: ACK() };
    } else if (isMoney(type)) {
      reply = { status: 200, body: this.money(ev) };
    } else {
      reply = { status: 200, body: ACK() };
    }

    const h: HistEvent = { seq: ev.seq, type, tsMs: toMs(ev.ts), ev };
    this.history.push(h);
    this.processed.set(ev.seq, h);
    return reply;
  }

  private async applyRuleset(raw: Record<string, any>): Promise<Reply> {
    try {
      this.rules = await compileRuleset(raw);
      return { status: 200, body: ACK() };
    } catch (err) {
      console.error(`[${this.id}] ruleset failed to compile`, err);
      return { status: 422, body: { error: "COMPILATION_FAILED" } };
    }
  }

  private verdict(ev: Record<string, any>) {
    const ref: number = ev.ref_seq;
    const target = this.processed.get(ref);
    if (!target || ref >= ev.seq) return;

    if (ev.verdict === "FRAUD" && target.type === "TRANSFER") {
      this.confirmedFraud.add(target.ev.counterparty.account_id);
    }
    const hold = this.holds.get(ref);
    if (!hold || !hold.open) return;
    hold.open = false;
    if (ev.verdict === "FRAUD") {
      this.credit(hold.accountId, hold.amount); // release the reservation
    } else if (hold.receiver) {
      this.credit(hold.receiver, hold.amount); // captured; pay the receiver
    }
  }

  private credit(account: string, amount: number) {
    this.balances.set(account, (this.balances.get(account) ?? 0) + amount);
  }

  // The decision pipeline of Problem Statement §10.2.
  private money(ev: Record<string, any>): Record<string, any> {
    const account: string = ev.account_id;
    const amount: number = ev.amount;
    const before = this.balances.get(account)!;
    const result = (decision: string, reasons: string[], extra: Record<string, any> = {}) => ({
      decision,
      reason_codes: reasons,
      matched_rules: [] as string[],
      actions: [] as any[],
      balance_after: this.balances.get(account)!,
      ...extra,
    });

    // 1. money in
    if (MONEY_IN.has(ev.type)) {
      this.credit(account, amount);
      return result("APPROVE", ["NONE"], { explanation: `${ev.type} of ${amount} credited.` });
    }
    // 2. frozen
    if (this.frozen.has(account)) {
      return result("DECLINE", ["ACCOUNT_FROZEN"], { explanation: `Account ${account} is frozen.` });
    }
    // 3. funds
    if (before < amount) {
      return result("DECLINE", ["INSUFFICIENT_FUNDS"], {
        explanation: `Available balance ${before} is lower than ${amount}.`,
      });
    }

    // 4. rules
    const ctx: FactContext = {
      ev,
      tsMs: toMs(ev.ts),
      history: this.history,
      balanceBefore: before,
      confirmedFraud: this.confirmedFraud,
    };
    const cache = new Map<string, unknown>();
    const get = (name: string) => {
      if (!cache.has(name)) cache.set(name, factValue(name, ctx));
      return cache.get(name);
    };
    const res = runRules(this.rules, get);
    let decision = res.decision;
    let reasons = res.reasons;

    // facts: every reported fact any enabled rule reads
    const facts: Record<string, unknown> = {};
    for (const rule of this.rules.rules) {
      for (const f of factsOf(rule.when)) {
        if (isReportedFact(f)) facts[f] = get(f) ?? null;
      }
    }

    // 5. hold capacity
    if (decision === "HOLD") {
      const hk = hourKey(ev.ts);
      const used = this.holdsPerHour.get(hk) ?? 0;
      if (used >= this.holdCapacity) {
        decision = "APPROVE";
        reasons = ["HOLD_CAPACITY_EXCEEDED"];
      } else {
        this.holdsPerHour.set(hk, used + 1);
      }
    }

    // 6. freeze
    const actions: any[] = [];
    if (decision === "DECLINE" && res.matched.some((r) => r.then.decision === "DECLINE" && r.then.freeze)) {
      this.frozen.add(account);
      actions.push({ type: "FREEZE", account_id: account });
    }

    // 7. apply
    const receiver = ev.type === "TRANSFER" && ev.rail === "INTERNAL" ? ev.counterparty.account_id : undefined;
    if (decision === "APPROVE") {
      this.credit(account, -amount);
      if (receiver) this.credit(receiver, amount);
    } else if (decision === "HOLD") {
      this.credit(account, -amount);
      this.holds.set(ev.seq, { accountId: account, amount, receiver, open: true });
    }

    return {
      decision,
      reason_codes: reasons,
      matched_rules: res.matched.map((r) => r.id),
      actions,
      balance_after: this.balances.get(account)!,
      facts,
      explanation: explain(decision, reasons, res.matched, facts),
    };
  }
}

function explain(decision: string, reasons: string[], matched: CompiledRule[], facts: Record<string, unknown>) {
  const by = matched.length ? `by ${matched.map((r) => r.id).join(", ")}` : "by default";
  const list = Object.entries(facts)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(", ");
  return `${decision} ${by} (${reasons.join(", ")})` + (list ? `; facts: ${list}.` : ".");
}
