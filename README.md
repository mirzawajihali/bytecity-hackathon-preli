# Night Watch

Real-time fraud rule engine for the RUET CSE Fest 2K27 "Night Watch" challenge (Mission 01).

The service receives every event of many simulated banking nights on `POST /decide`, keeps each night's
state in memory (balances, holds, freezes, history), compiles the risk desk's English rules into exact
conditions, and answers every event synchronously.

## Endpoints

| Method | Path      | What it does                                         |
|--------|-----------|------------------------------------------------------|
| GET    | `/health` | `{"status":"ok"}`                                    |
| POST   | `/decide` | One event in, one decision (or error) out            |

## How it works

```
request ─► validate ─► session (per session_id) ─► sequencer ─► pipeline ─► stored response
                                                    │                │
                                       waits for missing seqs   rules + facts + ledger
```

- **Validation** (`src/validate.ts`): malformed JSON, missing/invalid fields, unknown type, session or
  account give `400` with the right code. Bodies are parsed by hand so `100.0` is rejected as a non-integer.
- **Sequencer** (`src/session.ts`): each night processes events strictly in `seq` order. An event that
  arrives early is held (the HTTP request stays open) until the ones before it are done. If a seq is
  missing for `gap_timeout_ms`, it is given up and a late copy gets `409 STALE_SEQ`. Duplicates get the
  stored response; the same seq with a different payload gets `409 PAYLOAD_MISMATCH`.
  Node runs one event at a time per night, so a rush of requests on one account can never over-spend it.
- **Pipeline** (`Session.money`): money in → frozen → funds → rules → hold capacity → freeze → apply,
  exactly as in section 10.2 of the problem statement. Analyst verdicts release or capture open holds and
  mark FRAUD payees as confirmed fraudsters.
- **Rule parser** (`src/rules/parser.ts`): deterministic, no AI calls. It pulls out the outcome words
  (decision, reason, freeze, stop), splits the condition on the grouping the desk always says out loud
  (`both … and`, `either … or`, `all of these:`, `it is not the case that`), and maps each leaf to a
  keyword, operator and value. Anything the keyword table doesn't define (a "risk score", a window that
  doesn't exist) becomes a missing fact, as the spec requires. A rule that can't be read is skipped and
  the ruleset is still ACKed, because a 422 would fail the event anyway.
- **AI fallback** (`src/rules/llm.ts`, optional): when `LLM_API_KEY` is set and the parser can't map some
  phrase of a rule, or its result seems to have dropped part of the text (a number, quoted value or enum word
  like NPSB that appears nowhere in the compiled condition, or a multiplier like "3 times"), that one rule is sent to an OpenAI-compatible API (OpenRouter by default). The answer
  is checked strictly against the keyword table and operator types, the outcome words still come from the
  parser, results are cached per rule text, calls are capped (`LLM_MAX_CALLS`, default 300) and time out
  after 4.5 s. If anything fails, the parser's own result is used.
- **Engine** (`src/rules/engine.ts`): strict types (booleans are never numbers), missing facts make every
  operator false except `is_missing`, rules run by priority then id. When several rules match, the most
  severe decision wins (DECLINE > HOLD > APPROVE) and reason codes come only from the matched rules with
  that decision, in evaluation order (NONE dropped when there are others), as the organisers clarified.
- **Facts** (`src/features.ts`): every built-in fact and feature from the keyword table, computed from
  the night's history with inclusive windows. The response echoes every fact any enabled rule reads,
  with `null` when missing.
- **Backup** (`src/store.ts`, optional): with `DATABASE_URL` set (Neon Postgres), each processed event
  is saved in the background and replayed on startup, so a restart keeps every live night.

## Running

```bash
npm install
npm run build
npm start            # PORT defaults to 3000
```

Development: `npm run dev`.

Environment variables:

- `PORT`: port to listen on.
- `DATABASE_URL`: optional Postgres connection string for the restart backup.
- `LLM_API_KEY`: optional OpenRouter (or other OpenAI-compatible) key for the AI fallback.
- `LLM_MODEL`: model for the fallback, default `anthropic/claude-haiku-5.5`.
- `LLM_BASE_URL`, `LLM_MAX_CALLS`: API base URL (default OpenRouter) and the call cap.

Deploy as **one** always-on instance (the Dockerfile works on Railway and Fly.io). Several replicas
would each have their own memory and split the nights.

## Testing

```bash
npx tsx test/parse.ts                          # 68 known rule phrasings compile as expected
npx tsx test/parse.ts "If the amount is ..."   # shows what one rule text compiles to
```

With the server running (pass a base URL as the last argument to test a deployment):

```bash
npx tsx test/replay.ts test/night0.json        # replays Night 0 and diffs every response
npx tsx test/scenarios.ts                      # validation, ordering, ledger and burst checks
```

Night 0 passes exactly, locally and on the deployed service.
