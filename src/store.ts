// Optional Postgres (Neon) backup of every processed event.
//
// Memory stays the source of truth. After an event is processed we append it
// to an event log in the background; on startup we replay the log, which
// rebuilds balances, holds, history and stored responses exactly, since the
// pipeline is deterministic. Without DATABASE_URL this does nothing, and a
// slow or failing database never blocks /decide.
import { Pool } from "pg";

const url = process.env.DATABASE_URL;
const local = !!url && /localhost|127\.0\.0\.1/.test(url);
const pool = url ? new Pool({
      connectionString: url,
      max: 5,
      connectionTimeoutMillis: 5000, // a dead database must never hang startup
      keepAlive: true,
      ssl: local ? false : { rejectUnauthorized: false },
    }) : null;

// Neon can drop idle connections (for example when its compute sleeps). The
// pool reports that as an "error" event, which would crash the process if
// nobody listened, so just log it; the pool opens a new connection next time.
pool?.on("error", (err) => console.error("db connection dropped:", errorText(err)));

// Small counters for GET /status, to check the backup is working.
export const stats = { saved: 0, failed: 0, lastError: "", restoredSessions: 0 };

export const storeEnabled = () => pool !== null;

// Connection failures can come as an AggregateError with an empty message,
// so dig out something readable for /status and the logs.
export function errorText(err: any): string {
  const inner = err?.errors?.[0];
  return err?.message || err?.code || inner?.message || inner?.code || String(err);
}

export async function initStore() {
  if (!pool) return;
  await pool.query(`
    create table if not exists night_events (
      session_id text not null,
      seq integer not null,
      payload text not null,
      created_at timestamptz not null default now(),
      primary key (session_id, seq)
    )`);
}

// Fire and forget. The pool runs a few inserts at once, which keeps up with
// a rush better than one at a time; order doesn't matter because restore
// sorts by seq. A failed insert is retried a few times (the network to the
// database can blip); inserting twice is harmless thanks to the primary key.
export function saveEvent(sessionId: string, seq: number, payload: string, attempt = 1) {
  if (!pool) return;
  pool
    .query(
      "insert into night_events (session_id, seq, payload) values ($1, $2, $3) on conflict do nothing",
      [sessionId, seq, payload],
    )
    .then(() => stats.saved++)
    .catch((err) => {
      stats.lastError = errorText(err);
      console.error(`db save failed (try ${attempt}):`, stats.lastError);
      if (attempt < 4) setTimeout(() => saveEvent(sessionId, seq, payload, attempt + 1), 2000 * attempt);
      else stats.failed++;
    });
}

// Events of the nights that were active in the last 6 hours, grouped by
// session in seq order. Older nights are finished, and skipping them keeps
// startup quick after two days of traffic.
export async function loadEvents(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!pool) return out;
  const res = await pool.query(
    `select session_id, payload from night_events
     where session_id in (
       select session_id from night_events group by session_id
       having max(created_at) > now() - interval '6 hours')
     order by session_id, seq`,
  );
  for (const row of res.rows) {
    if (!out.has(row.session_id)) out.set(row.session_id, []);
    out.get(row.session_id)!.push(row.payload);
  }
  return out;
}
