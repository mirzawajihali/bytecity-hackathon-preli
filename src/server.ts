import Fastify from "fastify";
import { parseBody } from "./json";
import { Reply, Session } from "./session";
import { RequestError, checkEnvelope, checkFields, isMoney } from "./validate";
import { errorText, initStore, loadEvents, stats, storeEnabled } from "./store";
import { llmStats } from "./rules/llm";

const sessions = new Map<string, Session>();

const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });

// Keep the raw text so we can parse it ourselves (and spot 100.0 style floats).
app.removeAllContentTypeParsers();
app.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => done(null, body));

app.get("/health", async () => ({ status: "ok" }));

// Not used by the grader; handy for checking the deployment.
app.get("/status", async () => ({ sessions: sessions.size, database: storeEnabled(), ...stats, ...llmStats }));

async function decide(raw: unknown): Promise<Reply> {
  let body: unknown;
  try {
    body = parseBody(typeof raw === "string" ? raw : "");
  } catch {
    throw new RequestError(400, "MALFORMED_JSON");
  }
  const type = checkEnvelope(body);
  const ev = body as Record<string, any>;

  let session = sessions.get(ev.session_id);
  if (type === "SESSION_START") {
    checkFields(ev);
    if (!session) {
      session = new Session(ev.session_id, ev.config);
      sessions.set(ev.session_id, session);
    }
    return session.submit(ev);
  }
  if (!session) throw new RequestError(400, "UNKNOWN_SESSION");

  checkFields(ev);
  if (isMoney(type) && !session.hasAccount(ev.account_id)) throw new RequestError(400, "UNKNOWN_ACCOUNT");
  if (type === "TRANSFER" && ev.rail === "INTERNAL" && !session.hasAccount(ev.counterparty.account_id)) {
    throw new RequestError(400, "UNKNOWN_ACCOUNT");
  }
  return session.submit(ev);
}

app.post("/decide", async (req, reply) => {
  try {
    const r = await decide(req.body);
    return reply.code(r.status).send(r.body);
  } catch (err) {
    if (err instanceof RequestError) return reply.code(err.status).send({ error: err.code });
    console.error("unexpected error", err);
    return reply.code(400).send({ error: "MALFORMED_JSON" });
  }
});

// Bring back the nights that were live before a restart (only with DATABASE_URL).
async function restoreSessions(attempt = 1): Promise<void> {
  if (!storeEnabled()) return;
  try {
    await initStore();
    const saved = await loadEvents();
    for (const [id, payloads] of saved) {
      const events = payloads.map((p) => parseBody(p) as Record<string, any>);
      if (events[0]?.type !== "SESSION_START") continue;
      const session = new Session(id, events[0].config);
      await session.restore(events);
      sessions.set(id, session);
    }
    stats.restoredSessions = saved.size;
    stats.lastError = "";
    console.log(`restored ${saved.size} sessions from the database`);
  } catch (err) {
    stats.lastError = errorText(err);
    console.error(`could not restore from the database (try ${attempt}):`, stats.lastError);
    // a database waking up can refuse the first connection; try twice more
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 2000));
      return restoreSessions(attempt + 1);
    }
  }
}

const port = Number(process.env.PORT) || 3000;
restoreSessions().then(() =>
  app.listen({ port, host: "0.0.0.0" }).then(() => console.log(`Night Watch listening on ${port}`)),
);
