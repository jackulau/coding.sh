// The stored rows of llm_calls, tool_calls, steps and turns (src/query/derived-cache.ts): a query
// that reads them over the whole store returns the rows of the live views, cold and warm, on real
// captures; every write to an event or to a session's id or parent drops the session's rows; a fill
// keeps only sessions no writer touched while it ran; a cache another build made is rebuilt; a query
// by session_id never fills; and a migration drops the cache.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync as Db } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { CACHE_CHILD, CACHED_VIEWS, cachedRefs, cacheJob, END_MARGIN_MS, FIT_SHARE, MAX_STALE, TRIGGERS, type CacheJob } from "../../src/query/derived-cache.ts";
import { DERIVED, viewStatements } from "../../src/query/relations.ts";
import { runSql } from "../../src/query/sql.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { loadSqlite } from "../../src/store/sqlite-open.ts";
import { dropDerivedCache, MIGRATIONS, SQLITE_SCHEMA_VERSION, SqliteIndexStore } from "../../src/store/sqlite.ts";
import { FIXTURES, local, tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { event, ok, seed, session, T0 } from "./_seed.ts";

const { DatabaseSync } = await loadSqlite();
const OPTS = { limit: 1_000_000, timeoutMs: 60_000 };
const ALL = CACHED_VIEWS.map((v) => v.name);
const TABLES = ALL.map((v) => `derived_${v}`);

/** The child's cache functions, run in this process on connections the test controls. */
interface Fns {
  cacheValid(conn: unknown, c: CacheJob): boolean;
  cacheSetup(w: unknown, c: CacheJob): void;
  cacheFill(w: unknown, c: CacheJob, started: number): void;
  cacheRead(db: unknown, c: CacheJob): void;
}
const fns = new Function("DatabaseSync", `${CACHE_CHILD}\nreturn { cacheValid, cacheSetup, cacheFill, cacheRead };`)(DatabaseSync) as Fns;

/** A connection to `path` with the live views, as the query child makes it. */
function connect(path: string, readOnly = false): Db {
  const db = new DatabaseSync(path, { readOnly });
  db.exec("PRAGMA busy_timeout = 1000");
  for (const v of viewStatements()) db.exec(v.sql);
  return db;
}

/** Each row of `view` with each value's SQLite type, as sorted JSON lines: equal lists are the same rows. */
async function viewRows(db: string, view: string, cache: boolean, where = ""): Promise<string[]> {
  const cols = DERIVED.find((d) => d.name === view)!.columns.map((c) => c.name);
  const r = await runSql(db, `SELECT ${cols.map((c) => `${c}, typeof(${c})`).join(", ")} FROM ${view} ${where}`, { ...OPTS, cache });
  return r.rows.map((row) => JSON.stringify(row)).sort();
}

/** Each row of `view`'s columns, with their types, from `relation` on an open connection, as viewRows gives them. */
function connRows(db: Db, view: string, relation = view): string[] {
  const cols = DERIVED.find((d) => d.name === view)!.columns.map((c) => c.name);
  const st = db.prepare(`SELECT ${cols.map((c) => `${c}, typeof(${c})`).join(", ")} FROM ${relation}`);
  st.setReturnArrays(true);
  const rows: unknown[] = st.all();
  return rows
    .map((row) => {
      assert.ok(Array.isArray(row), "a row is an array");
      return JSON.stringify(row.map((v: unknown) => (typeof v === "bigint" ? Number(v) : v)));
    })
    .sort();
}

/** The cache's tables in the file, by name. */
function cacheTables(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'derived_*' ORDER BY type, name").all() as { name: string }[]).map((r) => r.name);
  } finally {
    db.close();
  }
}

/** derived_sessions as session id → bits. */
function freshness(db: Db): Map<string, number> {
  return new Map((db.prepare("SELECT session_id, fresh FROM derived_sessions").all() as { session_id: string; fresh: number }[]).map((r) => [r.session_id, Number(r.fresh)]));
}

/** How many stored rows each cached view has for `sid`. */
function storedRows(db: Db, sid: string): number[] {
  return TABLES.map((t) => Number((db.prepare(`SELECT count(*) AS n FROM ${t} WHERE session_id = ?`).get(sid) as { n: number }).n));
}

/** The sessions with events. */
function sessionsWithEvents(db: Db): string[] {
  return (db.prepare("SELECT DISTINCT session_id FROM events ORDER BY session_id").all() as { session_id: string }[]).map((r) => r.session_id);
}

describe("stored rows over every Claude Code and Codex adapter fixture", () => {
  // Every Claude Code transcript fixture, every Codex rollout and both hook spools, ingested by the
  // CLI into a throwaway store: subagents, code-mode cells, advisor calls and idless tool calls.
  let env: TmpEnv;
  let db = "";

  before(() => {
    env = tmpEnv();
    const claude = join(env.root, "claude");
    const codex = join(env.root, "codex");
    const cc = join(FIXTURES, "claude-code");
    for (const dir of readdirSync(cc)) {
      const projects = dir === "config" ? join(cc, dir, "projects") : join(cc, dir, "config", "projects");
      if (existsSync(projects)) cpSync(projects, join(claude, "projects"), { recursive: true });
    }
    const cx = join(FIXTURES, "codex");
    for (const dir of readdirSync(cx)) if (existsSync(join(cx, dir, "sessions"))) cpSync(join(cx, dir, "sessions"), join(codex, "sessions"), { recursive: true });
    const rollout = "rollout-2026-11-01T10-00-00-0193dddd-1111-7222-8333-444455556666.jsonl";
    cpSync(join(cx, "code-mode", rollout), join(codex, "sessions", "2026", "11", "01", rollout));
    for (const agent of ["claude-code", "codex"]) {
      const dir = join(env.dataHome, "spool", agent);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "2026-11-01.jsonl"), local(readFileSync(join(FIXTURES, agent, "hooks.spool.jsonl"), "utf8")));
    }
    ok(["ingest", "--backfill", "--since", "3650d"], { CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude });
    db = join(env.dataHome, "index.db");
  });
  after(() => env.restore());

  test("each view returns the live view's rows, cold and then warm, and the cold query stores every session", async () => {
    assert.deepEqual(cacheTables(db), [], "ingest made no cache");
    for (const view of ALL) {
      const live = await viewRows(db, view, false);
      assert.ok(live.length > 10, `${view} has rows (${live.length})`);
      assert.deepEqual(await viewRows(db, view, true), live, `${view} cold`);
      const conn = new DatabaseSync(db, { readOnly: true });
      try {
        const bit = CACHED_VIEWS.find((v) => v.name === view)!.bit;
        const fresh = freshness(conn);
        const ids = sessionsWithEvents(conn);
        assert.ok(ids.length >= 16, `the fixtures' sessions (${ids.length})`);
        assert.deepEqual(ids.filter((id) => !((fresh.get(id) ?? 0) & bit)), [], `${view}: every session stored`);
      } finally {
        conn.close();
      }
      assert.deepEqual(await viewRows(db, view, true), live, `${view} warm`);
    }
    assert.deepEqual(cacheTables(db).sort(), ["derived_meta", "derived_sessions", ...TABLES, ...TRIGGERS.map((t) => t.name)].sort());
  });

  test("a warm query reads the stored rows", async () => {
    await viewRows(db, "tool_calls", true);
    const w = new DatabaseSync(db);
    const sid = (w.prepare("SELECT session_id FROM derived_tool_calls ORDER BY session_id, _seq LIMIT 1").get() as { session_id: string }).session_id;
    w.prepare("UPDATE derived_tool_calls SET tool = 'stored' WHERE session_id = ?").run(sid);
    w.close();
    const r = await runSql(db, "SELECT DISTINCT tool FROM tool_calls WHERE tool = 'stored'", OPTS);
    assert.deepEqual(r.rows, [["stored"]]);
    // A query by session_id reads the live view.
    const keyed = await runSql(db, `SELECT count(*) FROM tool_calls WHERE session_id = '${sid}' AND tool = 'stored'`, OPTS);
    assert.deepEqual(keyed.rows, [[0]]);
    const w2 = new DatabaseSync(db);
    w2.exec("DELETE FROM derived_meta");
    w2.close();
  });

  test("after writes to some sessions, a query with the write lock held reads stored rows plus the live view for those sessions", async () => {
    for (const view of ALL) await viewRows(db, view, true);
    const w = new DatabaseSync(db);
    const ids = sessionsWithEvents(w);
    const [a, b] = [ids[0]!, ids[ids.length - 1]!];
    // A new tool call in one session, a changed event in another.
    w.prepare(`INSERT INTO events (id, session_id, ts, agent, kind, tool, payload) VALUES ('late-start', ?, ?, 'claude-code', 'tool.start', 'Late', '{"tool":"Late","toolUseId":"late"}')`).run(a, T0 + 9e9);
    w.prepare(`UPDATE events SET payload = json_set(payload, '$.text', 'changed') WHERE id = (SELECT id FROM events WHERE session_id = ? AND kind = 'user.message' ORDER BY ts LIMIT 1)`).run(b);
    assert.equal(freshness(w).has(a), false);
    assert.equal(freshness(w).has(b), false);
    const lock = new DatabaseSync(db);
    lock.exec("BEGIN IMMEDIATE");
    try {
      for (const view of ALL) assert.deepEqual(await viewRows(db, view, true), await viewRows(db, view, false), `${view} with ${a} and ${b} live`);
      const late = await runSql(db, "SELECT count(*) FROM tool_calls WHERE tool = 'Late'", OPTS);
      assert.deepEqual(late.rows, [[1]]);
    } finally {
      lock.exec("ROLLBACK");
      lock.close();
    }
    assert.equal(freshness(w).has(a), false, "the fill could not write");
    w.close();
    for (const view of ALL) assert.deepEqual(await viewRows(db, view, true), await viewRows(db, view, false), `${view} once filled again`);
    const conn = new DatabaseSync(db, { readOnly: true });
    assert.equal(freshness(conn).get(a), 15);
    conn.close();
  });

  test("--schema leaves out the cache's tables", () => {
    assert.ok(cacheTables(db).length > 0);
    const { relations } = JSON.parse(ok(["sql", "--schema", "--json"]).stdout) as { relations: { name: string }[] };
    assert.deepEqual(relations.filter((r) => r.name.startsWith("derived_")), []);
    assert.doesNotMatch(ok(["sql", "--schema"]).stdout, /derived_/);
  });
});

describe("filling and dropping stored rows", () => {
  // Three short sessions, each a prompt, a model call and a tool call, plus a subagent session.
  let env: TmpEnv;
  let path = "";
  const S = ["a", "b", "c"];
  const SUB = "a:sub:x";
  const c = cacheJob(ALL, 60_000);
  const evs = (sid: string): AgentEvent[] => [
    event(sid, 1, { kind: "user.message", payload: { text: `do ${sid}` } }),
    event(sid, 2, { kind: "llm.call", model: "m", payload: { responseId: `r-${sid}` }, usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.001 } }),
    event(sid, 3, { kind: "tool.start", payload: { tool: "Read", toolUseId: `u-${sid}` } }),
    event(sid, 4, { kind: "tool.end", payload: { tool: "Read", toolUseId: `u-${sid}`, ok: true } }),
  ];

  before(async () => {
    env = tmpEnv();
    path = await seed(env.dataHome, {
      sessions: [...S.map((s) => session(s)), session(SUB, { parent: { sessionId: "a", subagentId: "x" } })],
      events: [...S, SUB].flatMap(evs),
    });
  });
  after(() => env.restore());

  /** A connection to a cache with every view stored for every session. */
  function fill(): Db {
    const w = connect(path);
    fns.cacheSetup(w, c);
    fns.cacheFill(w, c, Date.now());
    const fresh = freshness(w);
    for (const sid of [...S, SUB]) assert.equal(fresh.get(sid), 15, `${sid} stored`);
    return w;
  }

  test("the setup makes the tables and triggers, and the stamp, triggers and tables decide whether the cache is valid", () => {
    const w = fill();
    try {
      assert.ok(fns.cacheValid(w, c));
      assert.equal(fns.cacheValid(w, { ...c, stamp: "other" }), false, "another build's views");
      w.exec("DROP TRIGGER derived_event_insert");
      assert.equal(fns.cacheValid(w, c), false, "a trigger is missing");
      fns.cacheSetup(w, c);
      assert.ok(fns.cacheValid(w, c));
      w.exec("CREATE TRIGGER derived_extra AFTER INSERT ON events BEGIN SELECT 1; END");
      assert.equal(fns.cacheValid(w, c), false, "a trigger this build does not make");
      w.exec("DROP TRIGGER derived_extra");
      w.exec("DROP TRIGGER derived_event_delete");
      w.exec(TRIGGERS.find((t) => t.name === "derived_event_delete")!.sql.replace("AFTER DELETE", "BEFORE DELETE"));
      assert.equal(fns.cacheValid(w, c), false, "a trigger that differs");
      w.exec("INSERT INTO derived_tool_calls (session_id, _seq) VALUES ('ghost', 1)");
      fns.cacheSetup(w, c);
      assert.ok(fns.cacheValid(w, c));
      assert.equal(Number((w.prepare("SELECT count(*) AS n FROM derived_tool_calls WHERE session_id = 'ghost'").get() as { n: number }).n), 0, "the rebuild dropped the old rows");
      assert.equal(freshness(w).size, 0);
    } finally {
      w.close();
    }
  });

  test("the stored rows are the live view's, with the live view's types", () => {
    const w = fill();
    const live = connect(path, true);
    try {
      for (const v of ALL) {
        const got = connRows(w, v, `derived_${v}`);
        assert.deepEqual(got, connRows(live, v), v);
        assert.ok(got.length >= 4, `${v} has rows`);
      }
    } finally {
      live.close();
      w.close();
    }
  });

  const cases: { what: string; write: (w: Db) => void; dropped: string[] }[] = [
    { what: "an event inserted", write: (w) => w.exec(`INSERT INTO events (id, session_id, ts, agent, kind, payload) VALUES ('new', 'a', ${T0 + 9000}, 'claude-code', 'user.message', '{"text":"more"}')`), dropped: ["a"] },
    { what: "an event's payload rewritten, as purge does", write: (w) => w.exec(`UPDATE events SET payload = '{"text":"[redacted]"}' WHERE id = 'b-e1'`), dropped: ["b"] },
    { what: "an event's cost repriced", write: (w) => w.exec(`UPDATE events SET usage = json_set(usage, '$.costUsd', 1) WHERE id = 'c-e2'`), dropped: ["c"] },
    { what: "an event moved to another session", write: (w) => w.exec("UPDATE events SET session_id = 'b' WHERE id = 'a-e1'"), dropped: ["a", "b"] },
    { what: "an event deleted", write: (w) => w.exec("DELETE FROM events WHERE id = 'c-e4'"), dropped: ["c"] },
    { what: "a session's parent changed", write: (w) => w.exec(`UPDATE sessions SET parent = '{"sessionId":"a","subagentId":"y"}' WHERE id = '${SUB}'`), dropped: [SUB] },
    { what: "a session's row deleted", write: (w) => w.exec("DELETE FROM sessions WHERE id = 'b'"), dropped: ["b"] },
    { what: "a session's id changed", write: (w) => w.exec("UPDATE sessions SET id = 'b2' WHERE id = 'b'"), dropped: ["b"] },
    { what: "a session's title, stats and end changed, as ingest does", write: (w) => w.exec(`UPDATE sessions SET title = 'new', stats = '{}', ended_at = ended_at + 1, parent = parent WHERE id = 'a'`), dropped: [] },
    { what: "an event of a session the cache does not track", write: (w) => w.exec(`INSERT INTO events (id, session_id, ts, agent, kind, payload) VALUES ('d-1', 'd', ${T0}, 'claude-code', 'user.message', '{}')`), dropped: [] },
  ];
  for (const k of cases) {
    test(`${k.what}: ${k.dropped.length ? `drops the stored rows of ${k.dropped.join(" and ")}` : "drops nothing"}`, () => {
      const w = fill();
      try {
        w.exec("SAVEPOINT t");
        k.write(w);
        const fresh = freshness(w);
        for (const sid of [...S, SUB]) {
          const gone = k.dropped.includes(sid);
          assert.equal(fresh.has(sid), !gone, `${sid} tracked`);
          if (gone) assert.deepEqual(storedRows(w, sid), [0, 0, 0, 0], `${sid} rows`);
          else assert.ok(storedRows(w, sid).every((n) => n > 0), `${sid} rows kept`);
        }
        assert.equal(fresh.has("d"), false);
        w.exec("ROLLBACK TO t");
        w.exec("RELEASE t");
      } finally {
        w.close();
      }
    });
  }

  test("the read replaces each view with its stored rows plus the live view of the sessions not stored", () => {
    const w = fill();
    w.exec("INSERT INTO events (id, session_id, ts, agent, kind, tool, payload) VALUES ('late', 'b', 1, 'claude-code', 'tool.start', 'Late', '{\"tool\":\"Late\"}')");
    w.close();
    const live = connect(path, true);
    const db = connect(path, true);
    try {
      db.exec("BEGIN");
      fns.cacheRead(db, c);
      for (const v of ALL) {
        const sql = (db.prepare("SELECT sql FROM sqlite_temp_schema WHERE name = ?").get(v) as { sql: string }).sql;
        assert.match(sql, new RegExp(`FROM main\\.derived_${v} UNION ALL SELECT \\* FROM temp\\._live_${v} WHERE session_id IN \\('b'\\)$`), v);
        assert.deepEqual(connRows(db, v), connRows(live, v), v);
      }
      db.exec("ROLLBACK");
      // Past MAX_STALE sessions not stored, or with none stored, the view stays live.
      db.exec("BEGIN");
      fns.cacheRead(db, { ...c, maxStale: 0 });
      for (const v of ALL) assert.doesNotMatch((db.prepare("SELECT sql FROM sqlite_temp_schema WHERE name = ?").get(v) as { sql: string }).sql, /derived_/, v);
      db.exec("ROLLBACK");
    } finally {
      db.close();
      live.close();
    }
    const w2 = connect(path);
    w2.exec("DELETE FROM events WHERE id = 'late'");
    w2.exec("DELETE FROM derived_sessions");
    for (const t of TABLES) w2.exec(`DELETE FROM ${t}`);
    w2.close();
    const db2 = connect(path, true);
    try {
      db2.exec("BEGIN");
      fns.cacheRead(db2, c);
      for (const v of ALL) assert.doesNotMatch((db2.prepare("SELECT sql FROM sqlite_temp_schema WHERE name = ?").get(v) as { sql: string }).sql, /derived_/, `${v} with nothing stored`);
      db2.exec("ROLLBACK");
    } finally {
      db2.close();
    }
  });

  test("a session written while its rows are worked out is not stored, and the next fill stores it", () => {
    const w = fill();
    w.exec("DELETE FROM derived_sessions");
    for (const t of TABLES) w.exec(`DELETE FROM ${t}`);
    const other = new DatabaseSync(path);
    let raced = false;
    const racing = {
      prepare: (s: string) => w.prepare(s),
      exec: (s: string) => {
        w.exec(s);
        if (!raced && s.startsWith("CREATE TEMP TABLE _rows")) {
          raced = true;
          other.exec(`INSERT INTO events (id, session_id, ts, agent, kind, payload) VALUES ('race', 'b', ${T0 + 9000}, 'claude-code', 'user.message', '{"text":"during"}')`);
        }
      },
    };
    try {
      fns.cacheFill(racing, { ...c, refs: ["tool_calls"] }, Date.now());
      assert.ok(raced);
      const fresh = freshness(w);
      assert.equal(fresh.has("b"), false, "b changed during the fill");
      assert.deepEqual(storedRows(w, "b"), [0, 0, 0, 0]);
      for (const sid of ["a", "c", SUB]) assert.equal(fresh.get(sid), 2, sid);
      fns.cacheFill(w, { ...c, refs: ["tool_calls"] }, Date.now());
      assert.equal(freshness(w).get("b"), 2);
      const stored = (w.prepare("SELECT tool_use_id FROM derived_tool_calls WHERE session_id = 'b'").all() as { tool_use_id: string }[]).map((r) => r.tool_use_id);
      assert.deepEqual(stored, ["u-b"]);
    } finally {
      other.exec("DELETE FROM events WHERE id = 'race'");
      other.close();
      w.close();
    }
  });

  // Four sessions of four events, one session per batch, on a clock where computing a batch's rows
  // takes rowsMs and storing them storeMs. The first batch measures the view.
  const clocks: { what: string; fitMs: number; hardMs: number; rowsMs: number; storeMs: number; ago?: number; maxStale?: number; stored: number }[] = [
    { what: "while the query would end before fitMs after each batch, the fill stores every session", fitMs: 1000, hardMs: 1100, rowsMs: 100, storeMs: 0, stored: 4 },
    { what: "when one more batch would make the query end after fitMs, the fill stops", fitMs: 550, hardMs: 900, rowsMs: 100, storeMs: 100, stored: 1 },
    { what: "when the query would end between fitMs and hardMs, the fill stops", fitMs: 1000, hardMs: 1300, rowsMs: 300, storeMs: 0, stored: 1 },
    { what: "when the query would end after hardMs anyway, the fill stores batches until fitMs", fitMs: 1000, hardMs: 1100, rowsMs: 300, storeMs: 0, stored: 3 },
    { what: "past fitMs, the fill stores nothing", fitMs: 1000, hardMs: 1100, rowsMs: 0, storeMs: 0, ago: 2000, stored: 0 },
    // Three sessions to read live are more than maxStale, so the query would read the whole view:
    // 400 ms, past fitMs. The next batch leaves two, and the query reading only theirs ends in time.
    { what: "when the next batch leaves no more than maxStale sessions to read live, the fill stores it", fitMs: 450, hardMs: 600, rowsMs: 100, storeMs: 0, maxStale: 2, stored: 4 },
    { what: "when the query would still read the whole live view after the next batch, the fill stops", fitMs: 450, hardMs: 600, rowsMs: 100, storeMs: 0, maxStale: 0, stored: 1 },
  ];
  for (const k of clocks) {
    test(`${k.what}, and the next fill stores the rest`, () => {
      const w = fill();
      w.exec("DELETE FROM derived_sessions");
      for (const t of TABLES) w.exec(`DELETE FROM ${t}`);
      const now = Date.now;
      let t = now();
      const timed = {
        prepare: (s: string) => w.prepare(s),
        exec: (s: string) => {
          w.exec(s);
          if (s.startsWith("CREATE TEMP TABLE _rows")) t += k.rowsMs;
          if (s.startsWith("UPDATE main.derived_sessions")) t += k.storeMs;
        },
      };
      try {
        const one = { ...c, refs: ["tool_calls"], batchEvents: 1, fitMs: k.fitMs, hardMs: k.hardMs, maxStale: k.maxStale ?? c.maxStale };
        const started = t - (k.ago ?? 0);
        Date.now = () => t;
        fns.cacheFill(timed, one, started);
        Date.now = now;
        assert.equal([...freshness(w).values()].filter((b) => b & 2).length, k.stored, "sessions stored");
        fns.cacheFill(w, { ...one, fitMs: 60_000, hardMs: 60_000 }, Date.now());
        assert.equal([...freshness(w).values()].filter((b) => b & 2).length, 4, "the next fill stores the rest");
      } finally {
        Date.now = now;
        w.close();
      }
    });
  }
});

describe("when a query fills", () => {
  let env: TmpEnv;
  let path = "";

  before(async () => {
    env = tmpEnv();
    path = await seed(env.dataHome, {
      sessions: [session("a"), session("b")],
      events: ["a", "b"].flatMap((sid) => [
        event(sid, 1, { kind: "tool.start", payload: { tool: "Read", toolUseId: `u-${sid}` } }),
        event(sid, 2, { kind: "tool.end", payload: { tool: "Read", toolUseId: `u-${sid}`, ok: true } }),
      ]),
    });
  });
  after(() => env.restore());

  test("a query by session_id, a query that names no cached view and a query with the cache off store nothing", async () => {
    for (const sql of [
      "SELECT * FROM tool_calls WHERE session_id = 'a'",
      "SELECT t.* FROM sessions s JOIN turns t ON t.session_id = s.id WHERE s.id = 'b'",
      "SELECT count(*) FROM events WHERE kind <> 'tool_calls' /* steps */",
      "SELECT count(*) FROM file_changes",
    ]) {
      await runSql(path, sql, OPTS);
      assert.deepEqual(cacheTables(path), [], sql);
    }
    await runSql(path, "SELECT count(*) FROM tool_calls", { ...OPTS, cache: false });
    assert.deepEqual(cacheTables(path), [], "cache: false");
    assert.deepEqual((await runSql(path, "SELECT count(*) FROM tool_calls", OPTS)).rows, [[2]]);
    assert.ok(cacheTables(path).includes("derived_tool_calls"));
  });

  test("cachedRefs names the cached views among a query's words, and cacheJob sets the fill's limits from the timeout", () => {
    assert.deepEqual(cachedRefs(["SELECT", "COUNT", "FROM", "TURNS", "JOIN", "TOOL_CALLS", "SESSIONS"]), ["tool_calls", "turns"]);
    assert.deepEqual(cachedRefs(["SELECT", "FROM", "FILE_CHANGES", "SUBAGENTS"]), []);
    const job = cacheJob(["steps"], 10_000);
    assert.equal(job.fitMs, Math.floor(10_000 * FIT_SHARE));
    assert.equal(job.hardMs, 10_000 - END_MARGIN_MS);
    const short = cacheJob(["steps"], 1_000);
    assert.equal(short.hardMs, short.fitMs, "hardMs is never before fitMs");
    assert.equal(job.maxStale, MAX_STALE);
    assert.equal(job.stamp, cacheJob(["turns"], 1).stamp, "the stamp does not depend on the query");
    const scan = new RegExp(job.scan);
    const keyed = new RegExp(job.keyed);
    assert.ok(scan.test("SCAN e") && !keyed.test("SCAN e"));
    assert.ok(scan.test("SEARCH e USING INDEX events_session_ts (session_id=?)") && keyed.test("SEARCH e USING INDEX events_session_ts (session_id=?)"));
    assert.ok(scan.test("SEARCH p USING INDEX sqlite_autoindex_events_1 (id=?)") && keyed.test("SEARCH p USING INDEX sqlite_autoindex_events_1 (id=?)"));
    assert.ok(!scan.test("SCAN s") && !scan.test("SCAN events_fts VIRTUAL TABLE INDEX 0:"));
  });
});

describe("migrations and the cache", () => {
  const root = mkdtempSync(join(tmpdir(), "csh-derived-cache-"));
  after(() => rmSync(root, { recursive: true, force: true }));

  test("an upgrade drops the cache's triggers and tables before it migrates", async () => {
    const file = join(root, "index.db");
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
    for (const m of MIGRATIONS.filter((m) => m.version < SQLITE_SCHEMA_VERSION)) {
      db.exec(m.sql);
      m.after?.(db);
      db.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, 0)").run(m.version);
    }
    db.exec("CREATE TABLE derived_meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID");
    db.exec("CREATE TABLE derived_sessions (session_id TEXT PRIMARY KEY, fresh INTEGER NOT NULL) WITHOUT ROWID");
    for (const t of TABLES) db.exec(`CREATE TABLE ${t} (session_id TEXT, _seq INTEGER, PRIMARY KEY (session_id, _seq)) WITHOUT ROWID`);
    for (const t of TRIGGERS) db.exec(t.sql);
    db.exec("INSERT INTO derived_sessions VALUES ('s', 15)");
    db.close();
    const store = await SqliteIndexStore.open(file, { backup: false });
    await store.close();
    assert.deepEqual(cacheTables(file), []);
  });

  test("dropDerivedCache leaves the other tables", () => {
    const file = join(root, "plain.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL)");
    db.exec("CREATE TABLE derived_sessions (session_id TEXT PRIMARY KEY, fresh INTEGER NOT NULL)");
    db.exec("CREATE TABLE derived_tool_calls (session_id TEXT)");
    db.exec("CREATE TRIGGER derived_event_insert AFTER INSERT ON events BEGIN DELETE FROM derived_sessions WHERE session_id = NEW.session_id; END");
    dropDerivedCache(db);
    assert.deepEqual((db.prepare("SELECT type, name FROM sqlite_schema ORDER BY name").all() as { type: string; name: string }[]).map((r) => `${r.type} ${r.name}`), ["table events", "index sqlite_autoindex_events_1"]);
    db.close();
  });
});
