// Replays a night file (like Night_Watch_Night_0.json) against a running
// service and compares every response with the expected one.
//   npx tsx test/replay.ts test/night0.json [baseUrl]
import { readFileSync } from "fs";

const file = process.argv[2] ?? "test/night0.json";
const base = process.argv[3] ?? "http://localhost:3000";
const night = JSON.parse(readFileSync(file, "utf8"));

// fresh session id per run so the replay can be repeated
const sid = `${night.deliveries[0].event.session_id}-${Date.now()}`;

async function send(d: any) {
  const ev = { ...d.event, session_id: sid };
  const res = await fetch(`${base}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(ev),
  });
  return { d, status: res.status, body: await res.json() };
}

function compare(r: { d: any; status: number; body: any }): string[] {
  const errs: string[] = [];
  const exp = r.d.body;
  if (r.status !== r.d.status) errs.push(`status ${r.status} != ${r.d.status}`);
  for (const k of ["error", "decision", "reason_codes", "matched_rules", "actions", "balance_after"]) {
    if (exp[k] === undefined) continue;
    if (JSON.stringify(r.body[k]) !== JSON.stringify(exp[k])) errs.push(`${k}: ${JSON.stringify(r.body[k])} != ${JSON.stringify(exp[k])}`);
  }
  for (const [k, v] of Object.entries(exp.facts ?? {})) {
    if (JSON.stringify(r.body.facts?.[k]) !== JSON.stringify(v)) errs.push(`facts.${k}: ${JSON.stringify(r.body.facts?.[k])} != ${JSON.stringify(v)}`);
  }
  return errs;
}

async function main() {
  const results: any[] = [];
  const ds = night.deliveries;
  for (let i = 0; i < ds.length; ) {
    if (ds[i].wave === "seq") {
      results.push(await send(ds[i]));
      i++;
      continue;
    }
    // a wave: everything in the same wave/block goes out together, staggered
    const group = [];
    const { wave, block } = ds[i];
    while (i < ds.length && ds[i].wave === wave && ds[i].block === block) group.push(ds[i++]);
    const pending = group.map((d, k) => new Promise((r) => setTimeout(r, k * 50)).then(() => send(d)));
    results.push(...(await Promise.all(pending)));
  }
  let bad = 0;
  for (const r of results) {
    const errs = compare(r);
    if (errs.length) bad++;
    console.log(`seq ${r.d.event.seq} ${r.d.event.type}: ${errs.length ? "FAIL " + errs.join("; ") : "ok"}`);
  }
  console.log(bad ? `${bad} deliveries failed` : "all deliveries match");
  process.exit(bad ? 1 : 0);
}
main();
