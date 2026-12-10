# Night Watch: Real-Time Fraud Rule Engine

A real-time fraud decision service built for **RUET CSE Fest 2K27, Byte City Hackathon, Mission 01: Night Watch**.

The service receives every event of many simulated banking nights on one endpoint. It keeps each night's state in memory (balances, holds, freezes and history), turns the risk desk's plain-English rules into exact conditions, and answers every event synchronously with a decision.

**Live service:** https://bytecity-hackathon-preli-production.up.railway.app

| Check | URL |
|-------|-----|
| Health | [`/health`](https://bytecity-hackathon-preli-production.up.railway.app/health) |
| Decisions | `POST /decide` |

---

## Contents

1. [How it works](#how-it-works)
2. [Features at a glance](#features-at-a-glance)
3. [Architecture](#architecture)
4. [Request lifecycle](#request-lifecycle)
5. [Event ordering and idempotency](#event-ordering-and-idempotency)
6. [Decision pipeline](#decision-pipeline)
7. [Rule language and compiler](#rule-language-and-compiler)
8. [Rule engine semantics](#rule-engine-semantics)
9. [Ledger: balances, holds and freezes](#ledger-balances-holds-and-freezes)
10. [Validation and error codes](#validation-and-error-codes)
11. [Project structure](#project-structure)
12. [Running locally](#running-locally)
13. [Configuration](#configuration)
14. [Testing](#testing)
15. [Deployment](#deployment)

---

## How it works

```
request ─► validate ─► session (per session_id) ─► sequencer ─► pipeline ─► stored response
                                                    │                │
                                       waits for missing seqs   rules + facts + ledger
```

- **Validation** (`src/validate.ts`): malformed JSON, missing or invalid fields, an unknown type, session or
  account give `400` with the right code. Bodies are parsed by hand, so `100.0` is rejected as a non-integer.
- **Sequencer** (`src/session.ts`): each night processes events strictly in `seq` order. An event that
  arrives early is held (the HTTP request stays open) until the ones before it are done. If a seq is
  missing for `gap_timeout_ms`, it is given up and a late copy gets `409 STALE_SEQ`. Duplicates get the
  stored response, and the same seq with a different payload gets `409 PAYLOAD_MISMATCH`.
  Node runs one event at a time per night, so a rush of requests on one account can never over-spend it.
- **Pipeline** (`Session.money`): money in, frozen, funds, rules, hold capacity, freeze, apply,
  exactly as in section 10.2 of the problem statement. Analyst verdicts settle open holds and
  mark FRAUD payees as confirmed fraudsters.
- **Rule parser** (`src/rules/parser.ts`): deterministic, with no network calls. It pulls out the outcome words
  (decision, reason, freeze, stop), splits the condition on the grouping the desk always says out loud
  (`both … and`, `either … or`, `all of these:`, `it is not the case that`), and maps each leaf to a
  keyword, operator and value. Anything the keyword table doesn't define (a "risk score", a window that
  doesn't exist) becomes a missing fact, as the spec requires.
- **LLM fallback** (`src/rules/llm.ts`, optional): when `LLM_API_KEY` is set and the parser can't map part
  of a rule, that one rule is sent to an OpenAI-compatible API (OpenRouter by default). The answer is
  checked strictly against the keyword table, and the parser's own result is used if anything fails.
- **Engine** (`src/rules/engine.ts`): strict types, missing facts make every operator false except
  `is_missing`, and rules run by priority then id. When several rules match, the most severe decision wins
  (DECLINE > HOLD > APPROVE) and reason codes come only from the matched rules with that decision.
- **Facts** (`src/features.ts`): every built-in fact and feature from the keyword table, computed from
  the night's history with inclusive windows.
- **Backup** (`src/store.ts`, optional): with `DATABASE_URL` set (Neon Postgres), each processed event
  is saved in the background and replayed on startup, so a restart keeps every live night.

The sections below explain each part in more detail, with diagrams.

---

## Features at a glance

| Area | What the service does |
|------|-----------------------|
| **Rules** | Compiles constrained English rules into JSON conditions with a deterministic parser |
| **Facts** | Computes every built-in fact and feature from the keyword table over the night's history |
| **Ordering** | Processes each night strictly in `seq` order, holding early events and giving up a missing seq after the gap timeout |
| **Idempotency** | Replays the stored response for duplicates and rejects a reused seq with a different payload |
| **Ledger** | Tracks balances, holds and freezes, and applies analyst verdicts to open holds |
| **Concurrency** | One event at a time per night, so a rush of requests can never over-spend an account |
| **Isolation** | Every `session_id` has its own state, so nights never see each other's data |
| **Taka** | Integer-only amounts. Values such as `100.0` are rejected, so there is no floating-point drift |
| **Durability** | Optional Postgres backup. Events are replayed on startup, so a restart keeps every live night |

---

## Architecture

```mermaid
flowchart LR
    C["Client / Judge harness"] -->|"POST /decide"| S["Fastify server<br/>src/server.ts"]
    S --> V["Validator<br/>src/validate.ts"]
    V -->|"400 / 409"| C
    V --> M["Session map<br/>one Session per session_id"]
    M --> Q["Sequencer<br/>orders by seq"]
    Q --> P["Decision pipeline<br/>src/session.ts"]
    P --> F["Facts and features<br/>src/features.ts"]
    P --> E["Rule engine<br/>src/rules/engine.ts"]
    E --> R["Compiled rules"]
    RC["Rule compiler<br/>src/rules/compile.ts"] --> R
    RC --> PA["Deterministic parser<br/>src/rules/parser.ts"]
    RC -. "only if the parser cannot read a phrase" .-> L["LLM fallback<br/>src/rules/llm.ts"]
    P --> LD["Ledger<br/>balances, holds, freezes"]
    P -. "background save" .-> DB[("Postgres backup<br/>src/store.ts")]
    DB -. "replay on startup" .-> M
```

Everything a night needs lives in one `Session` object in memory. The service runs as a single always-on process. Because Node.js handles one event at a time per night, there are no locks and no race conditions.

---

## Request lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant Client
    participant Server as Server
    participant Val as Validator
    participant Sess as Session (per night)
    participant Pipe as Pipeline

    Client->>Server: POST /decide (event JSON)
    Server->>Val: parse body by hand, check fields
    alt invalid
        Val-->>Client: 400 with error code
    else valid
        Val->>Sess: hand over event
        Sess->>Sess: duplicate? same seq, different payload?
        alt duplicate
            Sess-->>Client: stored response (same body)
        else seq already given up
            Sess-->>Client: 409 STALE_SEQ
        else payload mismatch
            Sess-->>Client: 409 PAYLOAD_MISMATCH
        else new event
            Sess->>Sess: wait until all earlier seqs are done
            Sess->>Pipe: process in order
            Pipe-->>Sess: decision, facts, matched rules
            Sess-->>Client: 200 decision
        end
    end
```

Every response is stored by `seq`, so a retry of the same event always gets the same answer.

---

## Event ordering and idempotency

Events of a night can arrive out of order. The sequencer keeps the HTTP request of an early event open until every earlier event has been processed.

```mermaid
sequenceDiagram
    participant H as Harness
    participant S as Sequencer
    H->>S: seq 3 (arrives early)
    Note over S: seq 2 missing, hold seq 3
    H->>S: seq 2
    S-->>H: answer seq 2
    S-->>H: answer seq 3
    H->>S: seq 5 (seq 4 never arrives)
    Note over S: wait gap_timeout_ms (1500 ms)
    Note over S: give up seq 4
    S-->>H: answer seq 5
    H->>S: seq 4 (too late)
    S-->>H: 409 STALE_SEQ
```

| Situation | Response |
|-----------|----------|
| Exact duplicate of a processed event | The stored response, byte for byte |
| Same `seq`, different payload | `409 PAYLOAD_MISMATCH` |
| `seq` that was already given up | `409 STALE_SEQ` |

Duplicates are compared without `received_at`, so a harmless resend with a new timestamp is still a duplicate.

---

## Decision pipeline

Each money event passes through the same fixed steps, in the order section 10.2 of the problem statement requires.

```mermaid
flowchart TD
    A["Money event"] --> B{"Money in?<br/>deposit / cash-in"}
    B -->|"yes"| B1["Credit balance, APPROVE"]
    B -->|"no"| C{"Account frozen?"}
    C -->|"yes"| C1["DECLINE: ACCOUNT_FROZEN"]
    C -->|"no"| D{"Enough available funds?"}
    D -->|"no"| D1["DECLINE: INSUFFICIENT_FUNDS"]
    D -->|"yes"| E["Evaluate rules<br/>priority, then id"]
    E --> F{"Winning decision"}
    F -->|"DECLINE"| G["DECLINE with reason codes"]
    F -->|"HOLD"| H{"Hold capacity left?"}
    H -->|"no"| H1["Apply over-capacity outcome"]
    H -->|"yes"| H2["Place hold on funds"]
    F -->|"APPROVE"| I["Debit balance"]
    G --> J{"Rule asks to freeze?"}
    H2 --> J
    I --> J
    J -->|"yes"| K["Freeze account"]
    J -->|"no"| L["Store and return response"]
    K --> L
```

Analyst verdict events then settle open holds: `FRAUD` returns the funds to the sender and records the payee as a confirmed fraudster, while `LEGIT` completes the payment to the receiver.

---

## Rule language and compiler

The risk desk sends rules as constrained English in `RULES_UPDATE` events. Each rule is compiled once and cached by its text.

```mermaid
flowchart LR
    T["English rule text"] --> O["Extract outcome words<br/>decision, reason, freeze, stop"]
    O --> G["Split on spoken grouping<br/>both ... and, either ... or,<br/>all of these:, it is not the case that"]
    G --> K["Map each leaf to<br/>keyword + operator + value"]
    K --> X{"Every part mapped<br/>and nothing lost?"}
    X -->|"yes"| J["JSON condition"]
    X -->|"no, key set"| LL["LLM fallback<br/>strictly validated"]
    LL --> J
    X -->|"no, no key"| J
```

- **Deterministic parser** (`src/rules/parser.ts`). It needs no network calls. It handles all 68 known phrasings in the test set.
- **Unknown terms.** A word the keyword table does not define, such as a "risk score" or a window that does not exist, becomes a *missing fact*, as the specification requires.
- **Misread guard.** If a number, quoted value or enum word (for example `NPSB`) from the rule text is absent from the compiled condition, or the rule says "N times the", the parse is treated as incomplete.
- **Optional LLM fallback** (`src/rules/llm.ts`). Only when `LLM_API_KEY` is set, an incomplete rule is sent once to an OpenAI-compatible API (OpenRouter by default). The answer is checked strictly: only keywords from the table, correct operator and value types, and limited nesting. Decision, reason, freeze and stop still come from the parser. Calls are capped and time out after 4.5 s, so the 8 s response limit is always kept. If anything fails, the parser's own result is used.
- A rule that cannot be read is skipped and the ruleset is still acknowledged.

---

## Rule engine semantics

| Topic | Behaviour |
|-------|-----------|
| Evaluation order | By priority, then by rule id |
| Types | Strict. Booleans are never treated as numbers |
| Missing facts | Every operator is false except `is_missing` |
| Stop rules | A matched rule with `stop` ends evaluation |
| Several matches | The most severe decision wins: **DECLINE > HOLD > APPROVE** |
| Reason codes | Only from matched rules whose decision equals the winner, in evaluation order, de-duplicated. `NONE` is dropped when other codes exist |
| `matched_rules` | Lists every matched rule |
| Echoed facts | Every fact any enabled rule reads, with `null` when missing |

Facts and features (`src/features.ts`) cover every entry of the keyword table and are computed from the night's history with inclusive time windows.

---

## Ledger: balances, holds and freezes

```mermaid
stateDiagram-v2
    [*] --> Available: deposit / cash-in
    Available --> Held: rule decides HOLD
    Held --> Available: verdict FRAUD, funds return to sender
    Held --> Captured: verdict LEGIT, receiver is paid
    Available --> Spent: APPROVE debit
    Captured --> [*]
    Spent --> [*]
```

- Held funds are not spendable until a verdict arrives.
- A frozen account declines every outgoing payment for the rest of the night.
- All amounts are integer Taka.

---

## Validation and error codes

Request bodies are parsed by hand, so number formats are checked exactly as sent. For example, `100.0` is rejected as a non-integer.

| Status | When |
|--------|------|
| `200` | Event processed (decision returned) |
| `400` | Malformed JSON, missing or invalid fields, unknown event type, unknown session or account |
| `409 STALE_SEQ` | The sequence number was already given up |
| `409 PAYLOAD_MISMATCH` | Same `seq` reused with a different payload |

---

## Project structure

```
.
├── src/
│   ├── server.ts         Fastify app: /health, /decide, /status
│   ├── validate.ts       Hand-written body parsing and field checks
│   ├── session.ts        Per-night state, sequencer and decision pipeline
│   ├── features.ts       Built-in facts and windowed features
│   ├── json.ts           Exact JSON number handling
│   ├── time.ts           Timestamp helpers
│   ├── store.ts          Optional Postgres backup and startup replay
│   └── rules/
│       ├── parser.ts     Deterministic English rule parser
│       ├── compile.ts    Compile and cache rules, fallback hook
│       ├── llm.ts        Optional LLM fallback for unreadable phrases
│       └── engine.ts     Condition evaluation and decision combining
├── test/
│   ├── parse.ts          Rule phrasing tests
│   ├── phrases.json      Known phrasings and expected output
│   ├── replay.ts         Replays a night file against a server
│   ├── scenarios.ts      Validation, ordering, ledger and burst checks
│   ├── edge.ts           Edge cases and concurrency rushes
│   └── night0.json       Official Night 0 practice data
├── Dockerfile
├── package.json
└── tsconfig.json
```

---

## Running locally

Requirements: **Node.js 22 or newer**.

```bash
npm install
npm run build
npm start              # listens on PORT, default 3000
```

For development with auto-reload:

```bash
npm run dev
```

Quick check:

```bash
curl http://localhost:3000/health
# {"status":"ok"}
```

---

## Configuration

All settings are optional environment variables.

| Variable | Purpose | Default |
|----------|---------|---------|
| `PORT` | Port to listen on | `3000` |
| `DATABASE_URL` | Postgres connection string for the restart backup | off |
| `LLM_API_KEY` | Key for the optional rule fallback (OpenRouter or any OpenAI-compatible API) | off |
| `LLM_MODEL` | Model id for the fallback | see `src/rules/llm.ts` |
| `LLM_BASE_URL` | API base URL | OpenRouter |
| `LLM_MAX_CALLS` | Cap on fallback calls | `300` |

---

## Testing

Offline parser tests:

```bash
npx tsx test/parse.ts                          # 68 known rule phrasings compile as expected
npx tsx test/parse.ts "If the amount is ..."   # shows what one rule text compiles to
```

With the server running (add a base URL as the last argument to test a deployment):

```bash
npx tsx test/replay.ts test/night0.json        # replays Night 0 and diffs every response
npx tsx test/scenarios.ts                      # validation, ordering, ledger and burst checks
npx tsx test/edge.ts                           # 86 edge-case checks, including concurrent rushes
```

Night 0 passes exactly, both locally and on the deployed service.

---

## Deployment

The included `Dockerfile` builds and runs the service on Railway or Fly.io.

> **Run exactly one instance.** Each night's state lives in memory, so several replicas would split the nights between them. With `DATABASE_URL` set, a restarted instance replays its saved events and continues every live night.

`GET /status` reports live counters (sessions, backup writes and fallback calls) for monitoring.
