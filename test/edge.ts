// Edge cases from the problem statement, the rule language and our pitfalls
// list. Runs against a running service:
//   npx tsx test/edge.ts [baseUrl]
// The same code is bundled for the browser to test the live deployment.

type Res = { status: number; body: any; ms: number };

export async function runEdge(base: string, log: (s: string) => void): Promise<number> {
  let failures = 0;
  const uid = Date.now().toString(36);

  async function post(body: unknown, raw = false): Promise<Res> {
    const t = Date.now();
    const res = await fetch(`${base}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw ? (body as string) : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), ms: Date.now() - t };
  }
  // key order doesn't matter in JSON objects
  const stable = (x: any): string =>
    Array.isArray(x) ? `[${x.map(stable).join(",")}]`
    : x && typeof x === "object" ? `{${Object.keys(x).sort().map((k) => JSON.stringify(k) + ":" + stable(x[k])).join(",")}}`
    : JSON.stringify(x);
  function check(name: string, got: unknown, want: unknown) {
    const ok = stable(got) === stable(want);
    if (!ok) failures++;
    log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -> got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // Dhaka time, minutes after 22:30 on 10 Dec 2026
  const at = (m: number) => new Date(Date.UTC(2026, 11, 10, 22, 30) + m * 60000).toISOString().slice(0, 19) + "+06:00";
  const cust = (id: string, extra: any = {}) => ({
    id, segment: "SALARIED", age_band: "26-35", avg_monthly_out: 30000, home_geo: "Rajshahi",
    account_age_days: 1000, last_active_days: 1, ...extra,
  });
  const ACK = { decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] };
  const rule = (id: string, text: string, priority = 10, enabled = true) => ({ id, priority, enabled, text });

  function start(sid: string, rules: any[], o: any = {}) {
    return {
      session_id: sid, seq: 1, type: "SESSION_START", ts: at(0), received_at: at(0),
      config: {
        night_start: at(0), night_end: at(330), hold_capacity_per_hour: o.cap ?? 5, gap_timeout_ms: o.gap ?? 400,
        accounts: o.accounts ?? [
          { account_id: "A-1", customer_id: "C-1", balance: 10000 },
          { account_id: "A-2", customer_id: "C-2", balance: 5000 },
        ],
        rules: { version: "R-1", default: o.def ?? { decision: "APPROVE", reason: "NONE" }, rules },
      },
    };
  }
  const env = (sid: string, seq: number, type: string, m = seq) => ({ session_id: sid, seq, type, ts: at(m), received_at: at(m) });
  const tr = (sid: string, seq: number, amount: number, x: any = {}, m = seq) => ({
    ...env(sid, seq, "TRANSFER", m), customer: cust("C-1"), account_id: "A-1", amount, rail: "NPSB",
    device_id: "D-1", geo: "Dhaka", counterparty: { account_id: "X-9", bank: "B", name: "N", first_seen: null }, ...x,
  });
  const card = (sid: string, seq: number, amount: number, x: any = {}, m = seq) => ({
    ...env(sid, seq, "CARD_TXN", m), customer: cust("C-1"), account_id: "A-1", amount, card_id: "K-1",
    merchant: { id: "M-1", category: "GROCERY", country: "BD" }, entry_mode: "POS", ...x,
  });
  const login = (sid: string, seq: number, success: boolean, x: any = {}, m = seq) => ({
    ...env(sid, seq, "LOGIN", m), customer: cust("C-1"), device_id: "D-1", geo: "Dhaka", success, ...x,
  });
  const verdict = (sid: string, seq: number, ref: number, v: string) => ({ ...env(sid, seq, "ANALYST_VERDICT"), ref_seq: ref, verdict: v });
  const without = (o: any, path: string) => {
    const c = JSON.parse(JSON.stringify(o));
    const parts = path.split(".");
    let x = c;
    for (const p of parts.slice(0, -1)) x = x[p];
    delete x[parts[parts.length - 1]];
    return c;
  };
  const withv = (o: any, path: string, v: unknown) => {
    const c = JSON.parse(JSON.stringify(o));
    const parts = path.split(".");
    let x = c;
    for (const p of parts.slice(0, -1)) x = x[p];
    x[parts[parts.length - 1]] = v;
    return c;
  };
  const err = async (b: any, raw = false) => {
    const r = await post(b, raw);
    return [r.status, r.body.error];
  };

  // ------------------------------------------------------------ validation
  log("-- validation");
  const v = `V-${uid}`;
  check("number body", await err("42", true), [400, "MALFORMED_JSON"]);
  check("string body", await err('"hi"', true), [400, "MALFORMED_JSON"]);
  check("empty body", await err("", true), [400, "MALFORMED_JSON"]);
  check("truncated json", await err('{"a":', true), [400, "MALFORMED_JSON"]);
  check("event before SESSION_START", await err(tr(v, 2, 10)), [400, "UNKNOWN_SESSION"]);
  check("config missing gap_timeout_ms", await err(without(start(`V2-${uid}`, []), "config.gap_timeout_ms")), [400, "MISSING_FIELD"]);
  check("config account balance as string", await err(withv(start(`V3-${uid}`, []), "config.accounts.0.balance", "5")), [400, "INVALID_FIELD"]);
  check("start", (await post(start(v, []))).body, ACK);
  check("duplicate SESSION_START", (await post(start(v, []))).body, ACK);
  check("missing session_id", await err(without(tr(v, 2, 10), "session_id")), [400, "MISSING_FIELD"]);
  check("seq null", await err(withv(tr(v, 2, 10), "seq", null)), [400, "MISSING_FIELD"]);
  check("seq as string", await err(withv(tr(v, 2, 10), "seq", "2")), [400, "INVALID_FIELD"]);
  check("seq 2.0 float", await err(JSON.stringify(tr(v, 2, 10)).replace('"seq":2', '"seq":2.0'), true), [400, "INVALID_FIELD"]);
  check("unknown type", await err(withv(tr(v, 2, 10), "type", "REFUND")), [400, "UNKNOWN_TYPE"]);
  check("ts without +06:00", await err(withv(tr(v, 2, 10), "ts", "2026-12-10T22:32:00Z")), [400, "INVALID_FIELD"]);
  check("ts impossible date", await err(withv(tr(v, 2, 10), "ts", "2026-02-30T22:32:00+06:00")), [400, "INVALID_FIELD"]);
  check("ts with millis", await err(withv(tr(v, 2, 10), "ts", "2026-12-10T22:32:00.000+06:00")), [400, "INVALID_FIELD"]);
  check("amount negative", await err(tr(v, 2, -5)), [400, "INVALID_FIELD"]);
  check("amount boolean", await err(tr(v, 2, true as any)), [400, "INVALID_FIELD"]);
  check("amount 10.5", await err(tr(v, 2, 10.5)), [400, "INVALID_FIELD"]);
  check("amount missing", await err(without(tr(v, 2, 10), "amount")), [400, "MISSING_FIELD"]);
  check("customer.home_geo missing", await err(without(tr(v, 2, 10), "customer.home_geo")), [400, "MISSING_FIELD"]);
  check("customer.segment unknown", await err(withv(tr(v, 2, 10), "customer.segment", "VIP")), [400, "INVALID_FIELD"]);
  check("customer.age_band unknown", await err(withv(tr(v, 2, 10), "customer.age_band", "61+")), [400, "INVALID_FIELD"]);
  check("customer as string", await err(withv(tr(v, 2, 10), "customer", "C-1")), [400, "INVALID_FIELD"]);
  check("counterparty.bank missing", await err(without(tr(v, 2, 10), "counterparty.bank")), [400, "MISSING_FIELD"]);
  check("first_seen bad format", await err(withv(tr(v, 2, 10), "counterparty.first_seen", "2026/01/01")), [400, "INVALID_FIELD"]);
  check("first_seen key missing", await err(without(tr(v, 2, 10), "counterparty.first_seen")), [400, "MISSING_FIELD"]);
  check("rail unknown", await err(tr(v, 2, 10, { rail: "SWIFT" })), [400, "INVALID_FIELD"]);
  check("device_id missing", await err(without(tr(v, 2, 10), "device_id")), [400, "MISSING_FIELD"]);
  check("card entry_mode unknown", await err(card(v, 2, 10, { entry_mode: "SWIPE" })), [400, "INVALID_FIELD"]);
  check("card merchant.country missing", await err(without(card(v, 2, 10), "merchant.country")), [400, "MISSING_FIELD"]);
  check("login success as string", await err(login(v, 2, "true" as any)), [400, "INVALID_FIELD"]);
  check("verdict unknown", await err(verdict(v, 2, 1, "MAYBE")), [400, "INVALID_FIELD"]);
  check("verdict ref_seq string", await err(withv(verdict(v, 2, 1, "FRAUD"), "ref_seq", "1")), [400, "INVALID_FIELD"]);
  check("unknown account", await err(tr(v, 2, 10, { account_id: "A-404" })), [400, "UNKNOWN_ACCOUNT"]);
  check("salary to unknown account", await err({ ...env(v, 2, "SALARY_CREDIT"), customer: cust("C-1"), account_id: "A-9", amount: 5, source: "X" }), [400, "UNKNOWN_ACCOUNT"]);
  check("INTERNAL to X- account", await err(tr(v, 2, 10, { rail: "INTERNAL" })), [400, "UNKNOWN_ACCOUNT"]);
  check("RULES_UPDATE without rules", await err(env(v, 2, "RULES_UPDATE")), [400, "MISSING_FIELD"]);
  let r = await post({ ...tr(v, 2, 10), memo: undefined, extra_field: { anything: [1, 2] } });
  check("memo absent + unknown extra fields accepted", [r.status, r.body.decision, r.body.balance_after], [200, "APPROVE", 9990]);
  r = await post(tr(v, 3, 10, { memo: null }));
  check("memo null accepted", [r.status, r.body.decision], [200, "APPROVE"]);
  check("SESSION_END ack", (await post(env(v, 4, "SESSION_END"))).body, ACK);

  // ------------------------------------------------------------ idempotency and ordering
  log("-- idempotency and out-of-order");
  const o = `O-${uid}`;
  await post(start(o, [rule("R-H", "If the amount is 1000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest.")], { gap: 1500 }));
  r = await post(tr(o, 2, 1000));
  check("first answer HOLD", [r.body.decision, r.body.balance_after], ["HOLD", 9000]);
  await post({ ...env(o, 3, "RULES_UPDATE"), rules: { version: "R-2", default: { decision: "APPROVE", reason: "NONE" }, rules: [] } });
  r = await post({ ...tr(o, 2, 1000), received_at: at(9) });
  check("duplicate after rules changed repeats first answer", [r.body.decision, r.body.balance_after, r.body.matched_rules], ["HOLD", 9000, ["R-H"]]);
  check("same seq, different payload", await err(tr(o, 2, 999)), [409, "PAYLOAD_MISMATCH"]);
  // seq 5 arrives before 4, twice, plus a mismatching copy while buffered
  const p5a = post(tr(o, 5, 100));
  await sleep(30);
  const p5b = post(tr(o, 5, 100));
  await sleep(30);
  check("mismatch while buffered", await err(tr(o, 5, 101)), [409, "PAYLOAD_MISMATCH"]);
  r = await post(tr(o, 4, 100));
  const [a5, b5] = await Promise.all([p5a, p5b]);
  check("seq 4 processed first", r.body.balance_after, 8900);
  check("buffered seq 5 and its duplicate get the same answer", [a5.body.balance_after, b5.body.balance_after], [8800, 8800]);
  // seqs 6, 7, 8 lost; 9 arrives alone and waits one gap timeout, not three
  r = await post(tr(o, 9, 100));
  check("three lost seqs given up together (waited one gap)", [r.body.balance_after, r.ms >= 1450 && r.ms < 4000], [8700, true]);
  check("late copy of given-up seq", await err(tr(o, 7, 100)), [409, "STALE_SEQ"]);
  check("late copy of another given-up seq", await err(tr(o, 6, 100)), [409, "STALE_SEQ"]);
  // a 400 does not take the turn: invalid seq 10 then valid seq 10
  check("invalid copy of seq 10", await err(tr(o, 10, 0)), [400, "INVALID_FIELD"]);
  r = await post(tr(o, 10, 100));
  check("valid seq 10 after its invalid copy", [r.status, r.body.balance_after], [200, 8600]);
  // a 30-request out-of-order rush in one night stays exact
  const rush = [];
  for (let s = 40; s >= 11; s--) rush.push(post(tr(o, s, 100)));
  const rr = await Promise.all(rush);
  check("reversed rush of 30 ends at the right balance", Math.min(...rr.map((x) => x.body.balance_after)), 5600);

  // ------------------------------------------------------------ ledger
  log("-- ledger");
  const l = `L-${uid}`;
  await post(start(l, [
    rule("R-H", "If the amount is 1000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest.", 10),
    rule("R-D", "If the amount is 7000 Taka or more, decline it as an account takeover and keep checking the rest.", 20),
  ], { cap: 1, accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 10000 }, { account_id: "A-2", customer_id: "C-2", balance: 0 }] }));
  r = await post(tr(l, 2, 1000, {}, 10)); // 22:40
  check("hold reserves", [r.body.decision, r.body.balance_after], ["HOLD", 9000]);
  r = await post(tr(l, 3, 1000, {}, 20)); // 22:50, same hour, capacity 1 used
  check("capacity used up -> APPROVE + HOLD_CAPACITY_EXCEEDED, matched kept", [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after], ["APPROVE", ["HOLD_CAPACITY_EXCEEDED"], ["R-H"], 8000]);
  r = await post(tr(l, 4, 1000, {}, 35)); // 23:05, new hour
  check("new clock hour has fresh capacity", [r.body.decision, r.body.balance_after], ["HOLD", 7000]);
  await post(verdict(l, 5, 2, "FRAUD"));
  r = await post(tr(l, 6, 7000, {}, 40));
  check("FRAUD released the hold; DECLINE without freeze has no action", [r.body.decision, r.body.reason_codes, r.body.actions, r.body.balance_after], ["DECLINE", ["MULE_ACTIVITY", "ACCOUNT_TAKEOVER"], [], 8000]);
  await post(verdict(l, 7, 2, "FRAUD")); // repeated
  await post(verdict(l, 8, 2, "LEGIT")); // already resolved
  await post(verdict(l, 9, 3, "LEGIT")); // was a capacity APPROVE, not a hold
  await post(verdict(l, 10, 99, "FRAUD")); // future
  await post(verdict(l, 11, 1, "FRAUD")); // not a money event
  r = await post(tr(l, 12, 10, {}, 45));
  check("repeated / resolved / non-hold / future verdicts change nothing", r.body.balance_after, 7990);
  r = await post(tr(l, 13, 7990, {}, 46));
  check("amount equal to balance passes funds check", [r.body.decision, r.body.reason_codes], ["DECLINE", ["MULE_ACTIVITY", "ACCOUNT_TAKEOVER"]]);
  r = await post(tr(l, 14, 7991, {}, 47));
  check("amount above balance -> INSUFFICIENT_FUNDS, no facts needed", [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.actions, r.body.balance_after], ["DECLINE", ["INSUFFICIENT_FUNDS"], [], [], 7990]);
  r = await post(tr(l, 15, 500, { rail: "INTERNAL", counterparty: { account_id: "A-2", bank: "Byte City", name: "B", first_seen: "2026-01-01" } }, 48));
  check("approved INTERNAL debits sender", [r.body.decision, r.body.balance_after], ["APPROVE", 7490]);
  r = await post({ ...env(l, 16, "BILL_PAY", 49), customer: cust("C-2"), account_id: "A-2", amount: 500, biller_category: "GAS" });
  check("... and credited the receiver at once", [r.body.decision, r.body.balance_after], ["APPROVE", 0]);
  r = await post({ ...env(l, 17, "MFS_CASHOUT", 50), customer: cust("C-1"), account_id: "A-1", amount: 1000, agent_id: "AG-1", geo: "Dhaka" });
  check("cash-out goes through the rules too (hour 23 capacity already used)", [r.body.decision, r.body.reason_codes, r.body.balance_after], ["APPROVE", ["HOLD_CAPACITY_EXCEEDED"], 6490]);
  await post(verdict(l, 18, 17, "LEGIT"));
  r = await post({ ...env(l, 19, "REMITTANCE_IN", 51), customer: cust("C-1"), account_id: "A-1", amount: 10, source_country: "AE" });
  check("LEGIT on a non-hold changes nothing; remittance credits", [r.body.decision, r.body.reason_codes, r.body.balance_after], ["APPROVE", ["NONE"], 6500]);

  await post(verdict(l, 20, 4, "LEGIT"));
  r = await post({ ...env(l, 21, "REMITTANCE_IN", 52), customer: cust("C-1"), account_id: "A-1", amount: 1, source_country: "AE" });
  check("LEGIT on an open hold captures it (no money back)", r.body.balance_after, 6501);

  // capacity 0 and default HOLD / DECLINE
  const z = `Z-${uid}`;
  await post(start(z, [], { cap: 0, def: { decision: "HOLD", reason: "NONE" } }));
  r = await post(tr(z, 2, 10));
  check("capacity 0: default HOLD becomes APPROVE", [r.body.decision, r.body.reason_codes, r.body.matched_rules], ["APPROVE", ["HOLD_CAPACITY_EXCEEDED"], []]);
  const zd = `ZD-${uid}`;
  await post(start(zd, [], { def: { decision: "DECLINE", reason: "MULE_ACTIVITY" } }));
  r = await post(tr(zd, 2, 10));
  check("default DECLINE never freezes", [r.body.decision, r.body.reason_codes, r.body.actions, r.body.balance_after], ["DECLINE", ["MULE_ACTIVITY"], [], 10000]);

  // freeze
  const f = `F-${uid}`;
  await post(start(f, [rule("R-F", "If the amount is 5000 Taka or more, decline it as an account takeover, freeze the account, and don't check any further rules.")],
    { accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 10000 }, { account_id: "A-2", customer_id: "C-2", balance: 0 }] }));
  r = await post(tr(f, 2, 6000));
  check("DECLINE + freeze action", [r.body.decision, r.body.actions, r.body.balance_after], ["DECLINE", [{ type: "FREEZE", account_id: "A-1" }], 10000]);
  r = await post(card(f, 3, 1));
  check("frozen account declines everything out", [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.actions], ["DECLINE", ["ACCOUNT_FROZEN"], [], []]);
  r = await post({ ...env(f, 4, "SALARY_CREDIT"), customer: cust("C-1"), account_id: "A-1", amount: 100, source: "ACME" });
  check("salary still credited to frozen account", [r.body.decision, r.body.balance_after], ["APPROVE", 10100]);
  r = await post(tr(f, 5, 100, { customer: cust("C-2"), account_id: "A-2" }));
  check("other account not frozen (and 0 balance -> insufficient)", r.body.reason_codes, ["INSUFFICIENT_FUNDS"]);

  // ------------------------------------------------------------ rules engine
  log("-- rules engine");
  const e = `E-${uid}`;
  await post(start(e, [
    rule("R-OFF", "If the amount is 1 or more, decline it as card testing, freeze the account, and don't check any further rules.", 1, false),
    rule("R-b", "If the amount is 1 or more, approve it with no fraud reason and keep checking the rest.", 5),
    rule("R-B", "If the amount is 1 or more, hold it for the analysts as mule activity, and don't check any further rules.", 5),
    rule("R-LATE", "If the customer has failed to log in 1 or more times in the 30 minutes before this event, decline it as an account takeover and keep checking the rest.", 50),
    rule("R-NUM", "If whether the payee is new equals the number 1, decline it as card testing and keep checking the rest.", 60),
    rule("R-NOTIN", "If it is not the case that the memo is none of these: \"x\", hold it for the analysts as a social engineering scam, and keep checking the rest.", 70),
  ]));
  r = await post(tr(e, 2, 10));
  check("disabled skipped; ties by id code-point order (R-B before R-b); stop ends evaluation",
    [r.body.decision, r.body.matched_rules], ["HOLD", ["R-B"]]);
  check("facts still list every enabled rule's facts (incl. after stop), event.* not echoed",
    r.body.facts, { "f.failed_logins_30m": 0, "counterparty.is_new": true });

  const e2 = `E2-${uid}`;
  await post(start(e2, [
    rule("R-NUM", "If whether the payee is new equals the number 1, decline it as card testing and keep checking the rest.", 1),
    rule("R-NOTIN", "If it is not the case that the memo is none of these: \"x\", hold it for the analysts as a social engineering scam, and keep checking the rest.", 2),
    rule("R-EMPTY", "If the memo contains any of these, ignoring case: \"\", approve it with no fraud reason and keep checking the rest.", 3),
    rule("R-BN", "If the memo contains any of these, ignoring case: \"LOTTERY\", \"পুরস্কার\", decline it as a social engineering scam and keep checking the rest.", 4),
    rule("R-MISS", "If the device change of the customer's latest device change was 5 minutes ago or less, decline it as an account takeover and keep checking the rest.", 5),
  ]));
  r = await post(tr(e2, 2, 10, { memo: null }));
  check("boolean never equals the number 1; not_in on missing is false so 'not' makes it true; contains on missing false",
    [r.body.decision, r.body.matched_rules], ["HOLD", ["R-NOTIN"]]);
  r = await post(tr(e2, 3, 10, { memo: "You WON the Lottery" }));
  check("contains_any ignores case; empty string matches any present memo", [r.body.decision, r.body.matched_rules], ["DECLINE", ["R-EMPTY", "R-BN"]]);
  r = await post(tr(e2, 4, 10, { memo: "আপনার পুরস্কার" }));
  check("Bangla memo matches", r.body.matched_rules, ["R-EMPTY", "R-BN"]);

  // ------------------------------------------------------------ facts and features
  log("-- facts and features");
  const ft = `FT-${uid}`;
  await post(start(ft, [
    rule("R1", "If the hour on the Dhaka clock is 0 or more, and the customer's home city is \"nowhere\", approve it with no fraud reason and keep checking the rest."),
    rule("R2", "If the payment is not made from the customer's home city, approve it with no fraud reason and keep checking the rest."),
    rule("R3", "If the amount as a percentage of the customer's average monthly outgoing amount is 300 or more, approve it with no fraud reason and keep checking the rest."),
    rule("R4", "If the customer first paid this payee 3 days ago or less, approve it with no fraud reason and keep checking the rest."),
    rule("R5", "If the customer added this payee as a beneficiary 30 minutes ago or less, approve it with no fraud reason and keep checking the rest."),
    rule("R6", "If the same card made 2 or more card payments in the 5 minutes before this one, approve it with no fraud reason and keep checking the rest."),
    rule("R7", "If the number of different accounts that sent transfers to this payee in the 15 minutes before this one, counting this one, is 2 or more, approve it with no fraud reason and keep checking the rest."),
    rule("R8", "If the account made 2 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, approve it with no fraud reason and keep checking the rest."),
    rule("R9", "If the account's available balance just before this event is 1 or more, approve it with no fraud reason and keep checking the rest."),
    rule("R10", "If the largest transfer from this account in the 60 minutes before this one is 1 or more, approve it with no fraud reason and keep checking the rest."),
    rule("R11", "If the payee has been confirmed as a fraudster by the analysts, approve it with no fraud reason and keep checking the rest."),
  ], { accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 100000 }, { account_id: "A-2", customer_id: "C-2", balance: 5000 }] }));
  await post({ ...env(ft, 2, "BENEFICIARY_ADD", 0), customer: cust("C-1"), beneficiary: { account_id: "X-5", bank: "B", name: "N" } });
  r = await post(tr(ft, 3, 100000, { customer: cust("C-1", { avg_monthly_out: 0 }), counterparty: { account_id: "X-5", bank: "B", name: "N", first_seen: "2026-12-08" }, geo: "Rajshahi" }, 12));
  // 100000 > balance 100000? equal -> passes
  check("built-ins on a transfer at 22:42", r.body.facts, {
    "txn.hour": 22, "txn.geo_is_home": true, "txn.amount_pct_of_monthly_avg": 10000000, "counterparty.first_seen_days": 2,
    "counterparty.mins_since_beneficiary_add": 12, "f.card_cnt_5m": null, "f.senders_15m": 1, "f.out_count_10m": 0,
    "account.balance": 100000, "f.tr_max_60m": null, "counterparty.confirmed_fraud": false,
  });
  r = await post(card(ft, 4, 5000, {}, 22));
  check("insufficient-funds event still declined (history keeps it)", r.body.reason_codes, ["INSUFFICIENT_FUNDS"]);
  await post({ ...env(ft, 5, "SALARY_CREDIT", 23), customer: cust("C-1"), account_id: "A-1", amount: 50000, source: "ACME" });
  r = await post(card(ft, 6, 10, {}, 27)); // 22:57, card at 22:52 is exactly 5 min earlier
  check("card features: window [t-5, t] inclusive and declined events count; transfer-only facts null",
    [r.body.facts["f.card_cnt_5m"], r.body.facts["f.out_count_10m"], r.body.facts["txn.geo_is_home"], r.body.facts["counterparty.is_new"], r.body.facts["f.senders_15m"], r.body.facts["counterparty.first_seen_days"]],
    [1, 1, null, undefined, null, null]);
  check("txn.hour after 22:57 still 22; balance before", [r.body.facts["txn.hour"], r.body.facts["account.balance"]], [22, 50000]);
  r = await post(tr(ft, 7, 10, { customer: cust("C-2"), account_id: "A-2", counterparty: { account_id: "X-5", bank: "B", name: "N", first_seen: null } }, 31));
  check("senders to the same payee from 2 accounts (this one counted); hour 23", [r.body.facts["f.senders_15m"], r.body.facts["txn.hour"], r.body.facts["counterparty.first_seen_days"]], [1, 23, null]);
  await post(verdict(ft, 8, 3, "FRAUD"));
  r = await post(tr(ft, 9, 10, { customer: cust("C-2"), account_id: "A-2", counterparty: { account_id: "X-5", bank: "B", name: "N", first_seen: null } }, 33));
  check("FRAUD verdict on an APPROVED transfer marks the payee", [r.body.facts["counterparty.confirmed_fraud"], r.body.facts["f.senders_15m"]], [true, 1]);

  // Night 0's feature over a ruleset added later
  const n = `N-${uid}`;
  await post(start(n, []));
  await post(login(n, 2, false, {}, 10)); // 22:40
  await post(login(n, 3, false, {}, 33)); // 23:03
  await post({ ...env(n, 4, "SIM_SWAP", 35), customer: cust("C-1") });
  await post({ ...env(n, 5, "RULES_UPDATE", 40), rules: { version: "R-2", default: { decision: "APPROVE", reason: "NONE" }, rules: [
    rule("R-ATO-03", "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."),
    rule("R-15", "If the customer has failed to log in 1 or more times in the 15 minutes before this event, decline it as an account takeover and keep checking the rest.", 20)] } });
  r = await post(tr(n, 6, 100, {}, 50)); // 23:20; 22:35 window start includes 22:40
  check("new ruleset's feature sees earlier events; undefined window is missing", [r.body.decision, r.body.matched_rules, r.body.facts], ["HOLD", ["R-ATO-03"], { "f.failed_logins_45m": 2, "f.mins_since_sim_swap": 15 }]);

  // ------------------------------------------------------------ isolation and concurrency
  log("-- isolation and concurrency");
  const nights = [0, 1, 2, 3, 4].map((i) => `I${i}-${uid}`);
  await Promise.all(nights.map((s, i) => post(start(s, [], { accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 1000 * (i + 1) }] }))));
  const all = await Promise.all(nights.map((s) => Promise.all(Array.from({ length: 30 }, (_, k) => post(tr(s, 31 - k, 100))))));
  check("5 nights, same account id, 30-request rushes each: approvals = balance/100",
    all.map((rs) => rs.filter((x) => x.body.decision === "APPROVE").length), [10, 20, 30, 30, 30]);
  check("slowest response in the rush (ms) under 8000", Math.max(...all.flat().map((x) => x.ms)) < 8000, true);

  log(failures ? `${failures} checks failed` : "all edge checks passed");
  return failures;
}

// node entry point
if (typeof process !== "undefined" && process.argv?.[1]?.includes("edge")) {
  runEdge(process.argv[2] ?? "http://localhost:3000", console.log).then((f) => process.exit(f ? 1 : 0));
}
