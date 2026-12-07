// Stored rows for the derived views that cost the most over a whole store: llm_calls, tool_calls,
// steps and turns. Each is a stack of window functions over the session's events, so a query over
// every session sorts every event several times. The query child (sql.ts) keeps their rows in the
// index, per session, and reads stored rows for the sessions that have not changed since.
//
// The cache is four tables, derived_<view>, plus two bookkeeping tables:
// - derived_<view> has the view's columns, each with the affinity it has in the view (the child
//   takes them from CREATE TABLE AS on the view), and _seq, the row's place in the view's output.
//   Its key is (session_id, _seq), so a scan returns the rows in the order the view gives them.
// - derived_sessions: one row per session the cache tracks. `fresh` holds a bit per view, set while
//   the view's rows for the session are stored. A view's table holds rows for a session only while
//   its bit is set.
// - derived_meta: the stamp, a hash of the view definitions and the triggers plus the SQLite
//   version. A stamp that differs from the running build's, or a trigger that is missing or
//   different, makes the next fill drop the cache and start again; until then queries read the
//   live views.
//
// Triggers on events and sessions keep it correct for every writer, an older coding.sh included:
// an insert, update or delete of an event, or a change of a session's id or parent, deletes the
// session's stored rows and its derived_sessions row in the same transaction. So text that purge
// rewrites leaves the cache too. A trigger first looks for the session's derived_sessions row, so a
// write to a session the cache does not track costs one primary key lookup.
//
// The query child fills the cache when a query reads a cached view over many sessions (its plan
// reads events other than by session_id or id), in batches of sessions:
// 1. A short write transaction adds a derived_sessions row with no bits for each session. From then
//    on, a write to one of its events or to its sessions row deletes that row.
// 2. Outside any write transaction, the batch's rows are computed into a temp table.
// 3. A short write transaction stores them for the sessions whose row is still there.
// A write lock is held only for steps 1 and 3, so a fill does not hold up ingest. The batches a fill
// stored stay for the next query.
//
// How far a fill goes depends on the query's timeout. The first batch of each view measures how long
// the view takes per event, computed live (step 2) and filled (all three steps). Before each later
// batch the fill estimates when the query would end if it read the rest live:
// - before the timeout, less END_MARGIN_MS: it stores the batch only if the query would still end
//   within FIT_SHARE of the timeout after it, so a query that runs in time on the live views still
//   gets its answer;
// - later: the query would time out anyway, so it stores batches until FIT_SHARE of the timeout,
//   and the next query has fewer sessions to read live.
//
// Such a query then reads each cached view as its stored rows plus, for the sessions not stored, the
// live view limited to those sessions, all in one read transaction. With more than MAX_STALE such
// sessions it reads the live view. A query that reads events by session_id only keeps the live views.
import { createHash } from "node:crypto";
import { DERIVED } from "./relations.ts";

/** The cached views and their bit in derived_sessions.fresh. llm_calls comes before turns, which reads it. */
export const CACHED_VIEWS: readonly { name: string; bit: number }[] = [
  { name: "llm_calls", bit: 1 },
  { name: "tool_calls", bit: 2 },
  { name: "steps", bit: 4 },
  { name: "turns", bit: 8 },
];

/** Above this many sessions with no stored rows, a query reads the live view: the list of them goes into the SQL. */
export const MAX_STALE = 2000;

/** About this many events per fill batch: a batch of turns takes a few hundred milliseconds. */
export const BATCH_EVENTS = 10_000;

/** A fill keeps the query's estimated end within this share of its timeout. */
export const FIT_SHARE = 0.85;

/** A query estimated to end less than this before its timeout would time out: the child's start and the reply take part of it. */
export const END_MARGIN_MS = 300;

const TABLES = CACHED_VIEWS.map((v) => `derived_${v.name}`);

/** Statements that drop the stored rows of the session `id` (NEW.x or OLD.x in a trigger). */
const dropSession = (id: string): string =>
  [...TABLES.map((t) => `DELETE FROM ${t} WHERE session_id = ${id};`), `DELETE FROM derived_sessions WHERE session_id = ${id};`].join(" ");
/** True when the cache tracks session `id`. */
const tracked = (id: string): string => `EXISTS (SELECT 1 FROM derived_sessions WHERE session_id = ${id})`;

/**
 * The triggers, by name. Unqualified names: a trigger reads the tables of its own schema. No UPSERT
 * or other newer syntax, so a tool with an older SQLite still reads the schema. Any update of an
 * event counts, so a column the views read cannot be missed.
 */
export const TRIGGERS: readonly { name: string; sql: string }[] = [
  {
    name: "derived_event_insert",
    sql: `CREATE TRIGGER derived_event_insert AFTER INSERT ON events WHEN ${tracked("NEW.session_id")} BEGIN ${dropSession("NEW.session_id")} END`,
  },
  {
    name: "derived_event_delete",
    sql: `CREATE TRIGGER derived_event_delete AFTER DELETE ON events WHEN ${tracked("OLD.session_id")} BEGIN ${dropSession("OLD.session_id")} END`,
  },
  {
    name: "derived_event_update",
    sql: `CREATE TRIGGER derived_event_update AFTER UPDATE ON events WHEN ${tracked("OLD.session_id")} OR ${tracked("NEW.session_id")} BEGIN ${dropSession("OLD.session_id")} ${dropSession("NEW.session_id")} END`,
  },
  // The views read sessions.parent (a subagent's session has its subagent id there) by sessions.id.
  // Ingest rewrites a session's row often, so only a change of id or parent counts.
  {
    name: "derived_session_insert",
    sql: `CREATE TRIGGER derived_session_insert AFTER INSERT ON sessions WHEN ${tracked("NEW.id")} BEGIN ${dropSession("NEW.id")} END`,
  },
  {
    name: "derived_session_delete",
    sql: `CREATE TRIGGER derived_session_delete AFTER DELETE ON sessions WHEN ${tracked("OLD.id")} BEGIN ${dropSession("OLD.id")} END`,
  },
  {
    name: "derived_session_update",
    sql: `CREATE TRIGGER derived_session_update AFTER UPDATE OF id, parent ON sessions WHEN (OLD.id IS NOT NEW.id OR OLD.parent IS NOT NEW.parent) AND (${tracked("OLD.id")} OR ${tracked("NEW.id")}) BEGIN ${dropSession("OLD.id")} ${dropSession("NEW.id")} END`,
  },
];

/** The bookkeeping tables. The child creates the view tables, whose column types it reads from the live views. */
const SETUP = [
  "CREATE TABLE main.derived_meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID",
  "CREATE TABLE main.derived_sessions (session_id TEXT PRIMARY KEY, fresh INTEGER NOT NULL) WITHOUT ROWID",
];

/** Every session that has events: one index seek per session on events_session_ts, not a scan. */
const UNIVERSE = `WITH RECURSIVE u(id) AS (SELECT (SELECT min(session_id) FROM main.events)
  UNION ALL SELECT (SELECT min(session_id) FROM main.events WHERE session_id > u.id) FROM u WHERE u.id IS NOT NULL)
SELECT id FROM u WHERE id IS NOT NULL`;

/** The cache part of the query child's job. */
export interface CacheJob {
  /** Hash of the view definitions and the triggers; the child adds the SQLite version. */
  stamp: string;
  tables: string[];
  triggers: { name: string; sql: string }[];
  setup: string[];
  universe: string;
  views: { name: string; bit: number; columns: string[]; live: string }[];
  /** The cached views the query names: those a fill covers. */
  refs: string[];
  /** A plan step that reads the views' events (aliases e and p)... */
  scan: string;
  /** ...other than by session_id or id reads many sessions. */
  keyed: string;
  maxStale: number;
  batchEvents: number;
  /** In milliseconds from the child's start: a fill keeps the query's estimated end before fitMs... */
  fitMs: number;
  /** ...and, when the query would end after hardMs anyway, stores batches until fitMs. */
  hardMs: number;
}

let base: Omit<CacheJob, "refs" | "fitMs" | "hardMs"> | undefined;

/** The cache job for a query that names the cached views `refs`, with `timeoutMs` to run in. */
export function cacheJob(refs: string[], timeoutMs: number): CacheJob {
  if (!base) {
    const views = CACHED_VIEWS.map((v) => {
      const r = DERIVED.find((d) => d.name === v.name)!;
      const columns = r.columns.map((c) => c.name);
      return { name: v.name, bit: v.bit, columns, live: `CREATE TEMP VIEW _live_${v.name}(${columns.join(", ")}) AS ${r.select}`, select: r.select };
    });
    const aliases = [...new Set(views.flatMap((v) => [...v.select.matchAll(/\bevents\s+(?:AS\s+)?([a-z_]\w*)/gi)].map((m) => m[1]!)))].sort();
    const triggers = TRIGGERS.map((t) => ({ ...t }));
    const stamp = createHash("sha256")
      .update(JSON.stringify({ format: 1, views: views.map((v) => [v.name, v.bit, v.columns, v.select]), setup: SETUP, triggers }))
      .digest("hex")
      .slice(0, 32);
    base = {
      stamp,
      tables: ["derived_meta", "derived_sessions", ...TABLES],
      triggers,
      setup: SETUP,
      universe: UNIVERSE,
      views: views.map(({ select: _, ...v }) => v),
      scan: `^(?:SCAN|SEARCH) (?:${aliases.join("|")})(?: |$)`,
      keyed: "\\((?:session_id|id)=\\?",
      maxStale: MAX_STALE,
      batchEvents: BATCH_EVENTS,
    };
  }
  const fitMs = Math.floor(timeoutMs * FIT_SHARE);
  return { ...base, refs, fitMs, hardMs: Math.max(fitMs, timeoutMs - END_MARGIN_MS) };
}

/** The cached views a query names, from its words outside strings, quoted names and comments (upper case). */
export function cachedRefs(words: readonly string[]): string[] {
  const named = new Set(words);
  return CACHED_VIEWS.filter((v) => named.has(v.name.toUpperCase())).map((v) => v.name);
}

// CommonJS for the query child, which runs it before the query. Plain quotes and concatenation only:
// this text sits in sql.ts's template literal. `db` is the read-only connection with the live views.
export const CACHE_CHILD = `
const cacheLit = (s) => "'" + s.split("'").join("''") + "'";
const cacheIdent = (s) => '"' + s.split('"').join('""') + '"';
const cacheNul = String.fromCharCode(0);
const cacheRollback = (conn) => { try { conn.exec("ROLLBACK"); } catch {} };
const cacheStamp = (conn, c) => c.stamp + ":" + conn.prepare("SELECT sqlite_version() AS v").get().v;
// True when the cache's tables and triggers are this build's and its stamp matches.
function cacheValid(conn, c) {
  const have = new Map();
  for (const r of conn.prepare("SELECT type, name, sql FROM main.sqlite_schema WHERE type IN ('table', 'trigger') AND name GLOB 'derived_*'").all()) have.set(r.type + " " + r.name, r.sql);
  for (const t of c.tables) if (!have.has("table " + t)) return false;
  let triggers = 0;
  for (const k of have.keys()) if (k.startsWith("trigger ")) triggers++;
  if (triggers !== c.triggers.length) return false;
  for (const t of c.triggers) if (have.get("trigger " + t.name) !== t.sql) return false;
  const row = conn.prepare("SELECT value FROM main.derived_meta WHERE key = 'stamp'").get();
  return !!row && row.value === cacheStamp(conn, c);
}
// True when the query's plan reads the views' events other than by session_id or id.
function cacheWide(db, sql, c) {
  let plan;
  try { plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(); } catch { return false; }
  const scan = new RegExp(c.scan);
  const keyed = new RegExp(c.keyed);
  return plan.some((r) => scan.test(r.detail) && !keyed.test(r.detail));
}
// Drops any cache that is not this build's and creates this one, in one write transaction.
function cacheSetup(w, c) {
  w.exec("BEGIN IMMEDIATE");
  try {
    if (!cacheValid(w, c)) {
      for (const r of w.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'trigger' AND name GLOB 'derived_*'").all()) w.exec("DROP TRIGGER main." + cacheIdent(r.name));
      for (const r of w.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name GLOB 'derived_*'").all()) w.exec("DROP TABLE main." + cacheIdent(r.name));
      for (const s of c.setup) w.exec(s);
      for (const v of c.views) {
        w.exec("CREATE TEMP TABLE _shape AS SELECT * FROM temp." + v.name + " LIMIT 0");
        const cols = w.prepare("SELECT name, type FROM pragma_table_info('_shape', 'temp') ORDER BY cid").all();
        w.exec("DROP TABLE temp._shape");
        w.exec("CREATE TABLE main.derived_" + v.name + " (" + cols.map((k) => cacheIdent(k.name) + " " + k.type).join(", ") +
          ", _seq INTEGER NOT NULL, PRIMARY KEY (session_id, _seq)) WITHOUT ROWID");
      }
      for (const t of c.triggers) w.exec(t.sql);
      w.exec("INSERT INTO main.derived_meta (key, value) VALUES ('stamp', " + cacheLit(cacheStamp(w, c)) + ")");
    }
    w.exec("COMMIT");
  } catch (e) {
    cacheRollback(w);
    throw e;
  }
}
// Stores the rows of the views the query names for the sessions that have none stored, a batch of
// sessions at a time, as far as the query's timeout allows. started is the child's start.
function cacheFill(w, c, started) {
  const fitEnd = started + c.fitMs;
  const hardEnd = started + c.hardMs;
  const universe = w.prepare(c.universe).all().map((r) => r.id).filter((id) => typeof id === "string" && !id.includes(cacheNul));
  const fresh = new Map(w.prepare("SELECT session_id, fresh FROM main.derived_sessions").all().map((r) => [r.session_id, Number(r.fresh)]));
  const count = w.prepare("SELECT count(*) AS n FROM main.events WHERE session_id = ?");
  const mark = w.prepare("INSERT OR IGNORE INTO main.derived_sessions (session_id, fresh) SELECT ?, 0 WHERE EXISTS (SELECT 1 FROM main.events WHERE session_id = ?)");
  const sizes = new Map();
  const size = (id) => {
    if (!sizes.has(id)) sizes.set(id, Number(count.get(id).n));
    return sizes.get(id);
  };
  let total;
  const all = () => (total === undefined ? (total = Number(w.prepare("SELECT count(*) AS n FROM main.events").get().n)) : total);
  // One job per view to fill: its sessions with no rows stored, how many it has stored since, and
  // the time its batches took, computing the rows (live) and in all (fill), over the events they had.
  const jobs = [];
  for (const v of c.views) {
    if (!c.refs.includes(v.name)) continue;
    const stale = universe.filter((id) => !((fresh.get(id) || 0) & v.bit));
    if (!stale.length) continue;
    let events = 0;
    for (const id of stale) events += size(id);
    jobs.push({ v, stale, events, stored: universe.length - stale.length, i: 0, done: 0, liveMs: 0, fillMs: 0 });
  }
  // The next batch of j's sessions: about batchEvents events.
  const next = (j) => {
    const ids = [];
    let events = 0;
    for (let k = j.i; k < j.stale.length && events < c.batchEvents && ids.length < 500; k++) {
      ids.push(j.stale[k]);
      events += size(j.stale[k]);
    }
    return { ids, events };
  };
  // How long the query would take to read j's view live, with batch b stored too: the events of the
  // sessions with none stored, or every event when the query would read the whole live view.
  const live = (j, b) => {
    if (!j.done) return 0;
    const n = b ? b.ids.length : 0;
    const whole = j.stored + j.i + n === 0 || j.stale.length - j.i - n > c.maxStale;
    return (j.liveMs / j.done) * (whole ? all() : j.events - j.done - (b ? b.events : 0));
  };
  // Stores batch b of j's view. False when the cache is no longer this build's.
  const store = (j, b) => {
    const t0 = Date.now();
    const lits = b.ids.map(cacheLit).join(", ");
    const cols = j.v.columns.map(cacheIdent).join(", ");
    w.exec("BEGIN IMMEDIATE");
    try {
      if (!cacheValid(w, c)) { cacheRollback(w); return false; }
      for (const id of b.ids) mark.run(id, id);
      w.exec("COMMIT");
    } catch (e) {
      cacheRollback(w);
      throw e;
    }
    try {
      const t1 = Date.now();
      w.exec("CREATE TEMP TABLE _rows AS SELECT * FROM temp." + j.v.name + " WHERE session_id IN (" + lits + ")");
      j.liveMs += Date.now() - t1;
      w.exec("BEGIN IMMEDIATE");
      try {
        if (!cacheValid(w, c)) { cacheRollback(w); return false; }
        w.exec("CREATE TEMP TABLE _keep AS SELECT session_id FROM main.derived_sessions WHERE session_id IN (" + lits + ") AND fresh & " + j.v.bit + " = 0");
        w.exec("INSERT INTO main.derived_" + j.v.name + " (" + cols + ", _seq) SELECT " + cols + ", rowid FROM temp._rows WHERE session_id IN (SELECT session_id FROM temp._keep)");
        w.exec("UPDATE main.derived_sessions SET fresh = fresh | " + j.v.bit + " WHERE session_id IN (SELECT session_id FROM temp._keep)");
        w.exec("COMMIT");
      } catch (e) {
        cacheRollback(w);
        throw e;
      }
    } finally {
      w.exec("DROP TABLE IF EXISTS temp._rows");
      w.exec("DROP TABLE IF EXISTS temp._keep");
    }
    j.i += b.ids.length;
    j.done += b.events;
    j.fillMs += Date.now() - t0;
    return true;
  };
  // The first batch of each view measures it.
  for (const j of jobs) {
    if (Date.now() > fitEnd) return;
    if (!store(j, next(j))) return;
  }
  for (const j of jobs) {
    while (j.i < j.stale.length) {
      const b = next(j);
      const now = Date.now();
      const rest = jobs.reduce((s, k) => s + live(k), 0);
      const fill = j.done ? (b.events * j.fillMs) / j.done : 0;
      // A query that would time out anyway fills until fitEnd; any other stays within it.
      const late = now + rest > hardEnd;
      if (late ? now + fill > fitEnd : now + fill + rest - live(j) + live(j, b) > fitEnd) return;
      if (!store(j, b)) return;
    }
  }
}
// Fills the cache on a second, read-write connection. Any failure (a read-only file, a busy
// writer, a newer schema) leaves the cache as it is: the query reads what is stored.
function cacheRefresh(job, c, started) {
  let w;
  try {
    w = new DatabaseSync(job.path);
    w.exec("PRAGMA busy_timeout = 1000");
    w.exec("PRAGMA cache_size = -16000");
    w.exec("PRAGMA temp_store = MEMORY");
    for (const v of job.views) w.exec(v);
    if (!cacheValid(w, c)) cacheSetup(w, c);
    cacheFill(w, c, started);
  } catch {
    if (w) cacheRollback(w);
  } finally {
    try { if (w) w.close(); } catch {}
  }
}
// Inside the read transaction on db: replaces each cached view with its stored rows plus the live
// view for the sessions that have none stored, when some are stored and at most maxStale are not.
function cacheRead(db, c) {
  if (!cacheValid(db, c)) return;
  const universe = db.prepare(c.universe).all().map((r) => r.id);
  const fresh = new Map(db.prepare("SELECT session_id, fresh FROM main.derived_sessions").all().map((r) => [r.session_id, Number(r.fresh)]));
  for (const v of c.views) {
    const stale = universe.filter((id) => !((fresh.get(id) || 0) & v.bit));
    if (stale.length === universe.length || stale.length > c.maxStale || stale.some((id) => typeof id !== "string" || id.includes(cacheNul))) continue;
    const cols = v.columns.map(cacheIdent).join(", ");
    db.exec("DROP VIEW temp." + v.name);
    let sql = "CREATE TEMP VIEW " + v.name + "(" + cols + ") AS SELECT " + cols + " FROM main.derived_" + v.name;
    if (stale.length) {
      db.exec(v.live);
      sql += " UNION ALL SELECT * FROM temp._live_" + v.name + " WHERE session_id IN (" + stale.map(cacheLit).join(", ") + ")";
    }
    db.exec(sql);
  }
}
// Runs before query_only goes on. A query that reads cached views over many sessions fills the
// cache, then reads stored rows inside one read transaction; on any failure it reads the live views.
function cacheUse(db, job, started) {
  const c = job.cache;
  if (!c || !c.refs.length || !cacheWide(db, job.sql, c)) return;
  cacheRefresh(job, c, started);
  db.exec("BEGIN");
  try {
    cacheRead(db, c);
  } catch {
    cacheRollback(db);
    db.exec("BEGIN");
  }
}
`;
