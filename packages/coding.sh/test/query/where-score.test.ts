// `score.<name>` --where keys: parsing and printing (quoted names, @source, has:score.<name>, the
// errors), the same sessions from SqliteIndexStore (SQL) and MemoryIndexStore (scan) over every
// target, source and data type, the same answer on the CLI, MCP and viewer, and a clear error on
// a store that keeps no scores instead of an empty match.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { openContext, type Context } from "../../src/core/context.ts";
import type { IndexStore, Score } from "../../src/core/types.ts";
import { buildTools, type ToolCtx } from "../../src/mcp/tools.ts";
import { scanSessions } from "../../src/mcp/data.ts";
import { sessionsOf } from "../../src/query/export.ts";
import { matchesSession } from "../../src/query/match.ts";
import { facetCounts, findEvents, findSessions, searchWhere, sessionMatcher } from "../../src/query/run.ts";
import { keyDocs, keyGuide, needsScores, parseWhere, printWhere, QueryError, QueryUnsupported, SCORE_NAME_RE, SCORE_SOURCE_LIST, scoreClauseText } from "../../src/query/where.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { NAME_RE, SCORE_SOURCES } from "../../src/scores/scores.ts";
import { FsBlobStore } from "../../src/store/fs-blobs.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { loadMetricRows } from "../../src/viewer/metrics.ts";
import { startViewer, type Viewer } from "../../src/viewer/server.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { cli, event, ok, seed, session, T0 } from "./_seed.ts";

const H = 3_600_000;
const NOW = T0 + 86_400_000;

/** The error parseWhere throws for q (fails when it parses). */
function parseError(q: string): QueryError {
  try {
    parseWhere(q);
  } catch (e) {
    if (e instanceof QueryError) return e;
    throw e;
  }
  assert.fail(`${q} parsed`);
}

describe("score.<name>: parsing and printing", () => {
  test("names, sources, operators and values read back as typed", () => {
    for (const q of [
      "score.helpful:true",
      "score.helpful@human:false",
      "score.rubric>=0.5",
      "score.rubric@judge<0.25",
      "score.rubric:0.5..1",
      "score.task-type:bug,feature",
      "score.task-type:b*",
      "-score.helpful:true",
      "has:score.helpful",
      "has:score.rubric@judge",
      "-has:score.helpful",
      'score."judge:tone":polite',
      'score."judge:tone"@judge>0.5',
      'score.note:"a b"',
      "score.v1.quality/overall_x:3",
      "score.helpful:true OR score.rubric>0.5",
    ]) {
      assert.equal(printWhere(parseWhere(q)), q, q);
    }
  });

  test("the clause holds the name, the source and typed values", () => {
    const c = parseWhere("score.rubric@judge>=0.5").root;
    assert.ok(c?.t === "cmp");
    assert.deepEqual([c.key, c.op, c.score, c.values[0]?.n], ["score", ">=", { name: "rubric", source: "judge" }, 0.5]);
    const has = parseWhere("has:score.helpful").root;
    assert.ok(has?.t === "cmp");
    assert.deepEqual([has.key, has.values, has.score], ["score", [], { name: "helpful" }]);
    // A source reads in any case and prints in lower case.
    assert.equal(printWhere(parseWhere("score.helpful@Human:true")), "score.helpful@human:true");
    // A quoted name may hold ':'; the source after it still reads.
    const q = parseWhere('score."judge:tone"@judge:polite').root;
    assert.ok(q?.t === "cmp");
    assert.deepEqual(q.score, { name: "judge:tone", source: "judge" });
  });

  test("score.<name> with no operator is a word to search, and score.<name> needs scores", () => {
    assert.equal(parseWhere("score.helpful").root?.t, "text");
    assert.equal(needsScores(parseWhere("score.helpful").root), false);
    assert.equal(needsScores(parseWhere("agent:codex -score.helpful:true").root), true);
    assert.equal(needsScores(parseWhere("has:score.x").root), true);
  });

  test("=, == and != are bad_operator, with the clause to write", () => {
    for (const [q, fix] of [
      ["score.helpful=true", "write score.helpful:true"],
      ["score.helpful==true", "write score.helpful:true"],
      ["score.helpful!=true", "write -score.helpful:true"],
      ["score=bug", "write score.<name>:bug"],
    ] as const) {
      const e = parseError(q);
      assert.equal(e.reason, "bad_operator", q);
      assert.equal(e.next?.[0], fix, q);
    }
  });

  test("a bare score: is an unknown key that names the score.<name> form", () => {
    const e = parseError("score:bug");
    assert.equal(e.reason, "unknown_key");
    assert.match(e.message, /score\.<name>/);
    // A near miss suggests the key as it is typed.
    assert.match(parseError("scor:1").next?.join(" ") ?? "", /score\.<name>:/);
  });

  test("a name holding ':' unquoted is never read as an operator: the error gives both readings", () => {
    const e = parseError("score.judge:tone:polite");
    assert.equal(e.reason, "bad_value");
    assert.match(e.message, /reads two ways/);
    assert.deepEqual(e.next, ['write score."judge:tone":polite for the score named judge:tone', 'write score.judge:"tone:polite" for the value "tone:polite"']);
    const cmp = parseError("score.judge:tone>0.5");
    assert.match(cmp.next?.[0] ?? "", /score\."judge:tone">0\.5/);
    // A tail that reads as no clause gives only the quoted value.
    const plain = parseError("score.x:a:");
    assert.match(plain.message, /quote a value/);
    assert.equal(plain.next?.length, 1);
    // A quoted value holding ':' parses.
    assert.equal(printWhere(parseWhere('score.x:"a:b"')), 'score.x:"a:b"');
  });

  test("bad names, sources and values are bad_value", () => {
    for (const q of [
      "score.:true",
      "score.@judge:true",
      `score.${"n".repeat(101)}:1`,
      'score."a b":1',
      "score.helpful@robot:true",
      "score.helpful@judge",
      'score."judge:tone"',
      "score.rubric>high",
      "score.rubric>=1k",
      "score.rubric:a..b",
      "score.rubric:1..0",
      "score.helpful:",
      "has:score.helpful:true",
      "has:score.",
      "has:score.x@nobody",
    ]) {
      assert.equal(parseError(q).reason, "bad_value", q);
    }
    assert.match(parseError("score.rubric:1..0").message, /runs backwards/);
    assert.match(parseError("score.helpful@robot:true").message, /human, judge, code, api, monitor/);
    assert.match(parseError("has:score.helpful:true").next?.join(" ") ?? "", /score\.helpful:true to match a value/);
  });

  test("score names and sources are the ones scores take", () => {
    assert.equal(SCORE_NAME_RE.source, NAME_RE.source);
    assert.deepEqual([...SCORE_SOURCE_LIST], [...SCORE_SOURCES]);
  });

  test("scoreClauseText quotes what must be quoted, and reads back as the same value", () => {
    for (const [name, value, source, want] of [
      ["task-type", "bug", "judge", "score.task-type@judge:bug"],
      ["task-type", "needs review", "judge", 'score.task-type@judge:"needs review"'],
      ["judge:tone", "a:b", undefined, 'score."judge:tone":"a:b"'],
      ["kind", "true", undefined, 'score.kind:"true"'],
      ["kind", "False", undefined, 'score.kind:"False"'],
      ["kind", "1.5", undefined, 'score.kind:"1.5"'],
      ["kind", "1..2", undefined, 'score.kind:"1..2"'],
      ["kind", "50%*", undefined, 'score.kind:"50%\\*"'],
      ["kind", "v1.2", undefined, "score.kind:v1.2"],
    ] as const) {
      const text = scoreClauseText(name, value, source);
      assert.equal(text, want);
      const c = parseWhere(text).root;
      assert.ok(c?.t === "cmp", text);
      assert.deepEqual(c.score, source ? { name, source } : { name });
      assert.equal(c.values[0]?.raw.replace(/\\\*/g, "*"), value, text);
      assert.equal(c.values[0]?.kind, "eq", text);
    }
  });

  test("help and the viewer show the key as score.<name>, and has: offers score.", () => {
    assert.ok(keyDocs().some((k) => k.name === "score.<name>"));
    const g = keyGuide();
    assert.equal(g.find((k) => k.name === "score.<name>")?.insert, "score.");
    assert.ok(g.find((k) => k.name === "has")?.values?.some((v) => v.value === "score."));
  });
});

// a: helpful true (human), rubric 0.8 (judge). b: helpful false (human) and true on an event (judge),
// rubric 0.3. c: task-type Bug, rubric 1 (human), note "true". d: task-type feature on an event,
// judge:tone polite, note "1". e: only scores that do not count (a case, a run, and an event score with
// no session id).
function scoreFixture(): { sessions: Session[]; events: AgentEvent[]; scores: Score[] } {
  const ids = ["a", "b", "c", "d", "e"];
  const sessions = ids.map((id, i) => session(id, { startedAt: T0 + i * H, endedAt: T0 + i * H + 60_000, title: `task ${id}`, agent: i % 2 ? "codex" : "claude-code" }));
  const events = ids.flatMap((id) => [event(id, 1, { payload: { text: `fix the widget ${id}` } }), event(id, 2)]);
  let n = 0;
  const score = (target: Score["target"], targetId: string, sessionId: string | undefined, name: string, dataType: Score["dataType"], value: Score["value"], source: Score["source"] = "judge"): Score => {
    const s: Score = { id: `sc${++n}`, target, targetId, name, dataType, value, source, by: source, ts: T0 + n };
    if (sessionId !== undefined) s.sessionId = sessionId;
    return s;
  };
  const scores: Score[] = [
    score("session", "a", "a", "helpful", "boolean", true, "human"),
    score("session", "b", "b", "helpful", "boolean", false, "human"),
    score("event", "b-e1", "b", "helpful", "boolean", true, "judge"),
    score("session", "c", "c", "task-type", "categorical", "Bug"),
    score("event", "d-e1", "d", "task-type", "categorical", "feature"),
    score("session", "a", "a", "rubric", "numeric", 0.8),
    score("session", "b", "b", "rubric", "numeric", 0.3),
    score("session", "c", "c", "rubric", "numeric", 1, "human"),
    score("session", "d", "d", "judge:tone", "text", "polite"),
    score("session", "c", "c", "note", "text", "true", "code"),
    score("session", "d", "d", "note", "text", "1", "code"),
    // These count for no session: a case, a run, and an event score with no session id.
    score("case", "case-1", "e", "helpful", "boolean", true),
    score("run", "run-1", "e", "rubric", "numeric", 0.9),
    score("event", "e-e1", undefined, "helpful", "boolean", true),
  ];
  return { sessions, events, scores };
}

/** Each query and the sessions it matches. */
const CASES: [string, string[]][] = [
  ["score.helpful:true", ["a", "b"]],
  ["score.helpful:TRUE", ["a", "b"]],
  ["score.helpful:false", ["b"]],
  ["score.helpful@human:true", ["a"]],
  ["score.helpful@judge:true", ["b"]],
  ["score.helpful@human:false", ["b"]],
  // Quoted true is text: a boolean score does not match it, a text score does.
  ['score.helpful:"true"', []],
  ["score.note:true", ["c"]],
  ['score.note:"true"', ["c"]],
  // 1 matches a number or the text "1", never a boolean.
  ["score.helpful:1", []],
  ["score.note:1", ["d"]],
  ["score.rubric:1", ["c"]],
  ["score.rubric:1.0", ["c"]],
  ['score.rubric:"1"', []],
  ["score.rubric>=0.5", ["a", "c"]],
  ["score.rubric>0.8", ["c"]],
  ["score.rubric<0.5", ["b"]],
  ["score.rubric<=0.3", ["b"]],
  ["score.rubric:0.3..0.8", ["a", "b"]],
  ["score.rubric:0.8,1", ["a", "c"]],
  ["score.rubric@judge>0.5", ["a"]],
  // A run's score (0.9) counts for no session.
  ["score.rubric>=0.9", ["c"]],
  // Numbers compare numeric scores only.
  ["score.note>0", []],
  ["score.task-type:Bug", ["c"]],
  ["score.task-type:bug", []],
  ["score.task-type:b*", ["c"]],
  ["score.task-type:*EAT*", ["d"]],
  ["score.task-type:bug*,feature", ["c", "d"]],
  ["score.task-type@human:feature", []],
  ['score."judge:tone":polite', ["d"]],
  ['score."judge:tone"@judge:pol*', ["d"]],
  ["score.Helpful:true", []],
  ["score.missing:true", []],
  // Negation: no matching score, so a session with no score of that name matches.
  ["-score.helpful:true", ["c", "d", "e"]],
  ["-score.helpful@human:true", ["b", "c", "d", "e"]],
  ["-score.rubric>0.5", ["b", "d", "e"]],
  ["has:score.helpful", ["a", "b"]],
  ["has:score.helpful@judge", ["b"]],
  ["has:score.task-type", ["c", "d"]],
  ["-has:score.helpful", ["c", "d", "e"]],
  ["has:score.helpful -score.helpful@human:true", ["b"]],
  ["score.helpful:true score.rubric>0.5", ["a"]],
  ["score.helpful:true OR score.task-type:feature", ["a", "b", "d"]],
  ["agent:codex has:score.rubric", ["b"]],
  ["(score.rubric<0.5 OR score.note:1) -agent:claude-code", ["b", "d"]],
];

describe("score.<name>: SQLite and the scan agree", () => {
  let env: TmpEnv;
  let sqlite: SqliteIndexStore;
  const memory = new MemoryIndexStore();

  before(async () => {
    env = tmpEnv();
    const { sessions, events, scores } = scoreFixture();
    sqlite = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    for (const store of [sqlite, memory] as IndexStore[]) {
      await store.putEvents(events);
      for (const s of sessions) await store.upsertSession(s);
      for (const sc of scores) await store.putScore!(sc);
    }
  });
  after(async () => {
    await sqlite.close();
    env.restore();
  });

  const ids = async (store: IndexStore, q: string) => (await findSessions(store, parseWhere(q))).sessions.map((s) => s.id).sort();

  for (const [q, want] of CASES) {
    test(q, async () => {
      assert.deepEqual(await ids(sqlite, q), want, `SQLite: ${q}`);
      assert.deepEqual(await ids(memory, q), want, `scan: ${q}`);
    });
  }

  test("facets, events and search read the same clause", async () => {
    const q = parseWhere("score.helpful:true");
    for (const store of [sqlite, memory] as IndexStore[]) {
      assert.deepEqual(await facetCounts(store, q, ["agent"]), { agent: [{ value: "claude-code", count: 1 }, { value: "codex", count: 1 }] }, store.kind);
      const events = await findEvents(store, parseWhere("score.task-type:feature kind:user.message"));
      assert.deepEqual(events.items.map((e) => e.id), ["d-e2", "d-e1"], store.kind);
      const hits = await searchWhere(store, "widget", parseWhere("-has:score.rubric"));
      assert.deepEqual(hits.map((h) => h.event.sessionId).sort(), ["d", "e"], store.kind);
    }
  });

  test("the scan never reads a score clause as no match: without the scores it throws", () => {
    const root = parseWhere("-score.helpful:true").root;
    assert.throws(() => matchesSession(root, session("x"), () => []), QueryUnsupported);
  });
});

describe("score.<name> on a store that keeps no scores", () => {
  const base = new MemoryIndexStore();
  // A store of another kind with no scores table, as the Postgres and ClickHouse plugins are.
  const scoreless = new Proxy(base, {
    get(target, k) {
      if (k === "listScores") return undefined;
      if (k === "kind") return "postgres";
      const v = Reflect.get(target, k, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as IndexStore;

  before(async () => {
    await base.putEvents([event("a", 1)]);
    await base.upsertSession(session("a"));
  });

  const unsupported = (e: unknown) => e instanceof QueryUnsupported && /does not keep scores/.test(e.message);

  for (const q of ["score.helpful:true", "-score.helpful:true", "has:score.helpful", "agent:codex OR score.rubric>0.5"]) {
    test(q, async () => {
      const query = parseWhere(q);
      await assert.rejects(findSessions(scoreless, query), unsupported, "findSessions");
      assert.throws(() => sessionMatcher(scoreless, query.root), unsupported, "sessionMatcher");
      await assert.rejects(facetCounts(scoreless, query, ["agent"]), unsupported, "facetCounts");
      await assert.rejects(findEvents(scoreless, query), unsupported, "findEvents");
      await assert.rejects(searchWhere(scoreless, "hello", query), unsupported, "searchWhere");
      await assert.rejects(scanSessions(scoreless, { query, since: 0, until: NOW, topLevel: false }).next(), unsupported, "MCP scanSessions");
      await assert.rejects(sessionsOf(scoreless, { filter: {}, query }).next(), unsupported, "export sessionsOf");
      await assert.rejects(loadMetricRows(scoreless, { since: 0, until: NOW, where: query }), unsupported, "viewer metrics");
    });
  }

  test("a query without score clauses still runs there", async () => {
    assert.deepEqual((await findSessions(scoreless, parseWhere("agent:claude-code"))).sessions.map((s) => s.id), ["a"]);
  });
});

describe("score.<name> on the CLI, MCP and viewer", () => {
  let env: TmpEnv;
  let viewer: Viewer;
  let index: SqliteIndexStore;
  const tools = buildTools();
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  let ctx: ToolCtx;
  let opened: Context;

  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, scoreFixture());
    index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    viewer = await startViewer({ index, blobs: new FsBlobStore(join(env.dataHome, "blobs")), port: 0 });
    opened = await openContext({ env: process.env });
    ctx = { env: process.env, cwd: env.root, now: () => NOW, store: async () => opened };
  });
  after(async () => {
    await viewer.close();
    await index.close();
    await opened.close();
    env.restore();
  });

  // A fresh connection per request (see where-surfaces.test.ts).
  const http = async (path: string) => {
    const r = await fetch(`http://127.0.0.1:${viewer.port}${path}`, { headers: { authorization: `Bearer ${viewer.token}`, connection: "close" } });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };

  test("sessions, the viewer list and MCP sessions_list return the same sessions", async () => {
    for (const [q, want] of [["score.helpful:true", ["a", "b"]], ["-score.rubric>0.5", ["b", "d", "e"]], ['score."judge:tone":polite', ["d"]]] as const) {
      const viaCli = (JSON.parse(ok(["sessions", "--limit", "100", "--where", q, "--json"]).stdout) as { sessions: { id: string }[] }).sessions.map((s) => s.id).sort();
      const viaHttp = ((await http(`/api/sessions?limit=100&where=${encodeURIComponent(q)}`)).json.items as { id: string }[]).map((s) => s.id).sort();
      const viaMcp = ((await tool("sessions_list").run({ where: q, limit: 100 }, ctx)) as { sessions: { id: string }[] }).sessions.map((s) => s.id).sort();
      assert.deepEqual(viaCli, [...want], `CLI: ${q}`);
      assert.deepEqual(viaHttp, [...want], `HTTP: ${q}`);
      assert.deepEqual(viaMcp, [...want], `MCP: ${q}`);
    }
  });

  test("search, stats, usage, export and the viewer's metrics take the same clause", async () => {
    const q = "score.rubric>=0.5";
    const hits = JSON.parse(ok(["search", "widget", "--where", q, "--json"]).stdout).hits as { sessionId: string }[];
    assert.deepEqual(hits.map((h) => h.sessionId).sort(), ["a", "c"]);
    const mcpHits = (await tool("search").run({ query: "widget", where: q }, ctx)) as { hits: { sessionId: string }[] };
    assert.deepEqual(mcpHits.hits.map((h) => h.sessionId).sort(), ["a", "c"]);
    const stats = JSON.parse(ok(["stats", "--since", "2026-10-01", "--where", q, "--json"]).stdout) as { totals: { sessions: number } };
    assert.equal(stats.totals.sessions, 2);
    const usage = JSON.parse(ok(["usage", "--since", "2026-10-01", "--where", q, "--json"]).stdout) as { total: { sessions: number } };
    assert.equal(usage.total.sessions, 2);
    const lines = ok(["export", "sessions", "--where", q]).stdout.trim().split("\n").map((l) => (JSON.parse(l) as { id: string }).id).sort();
    assert.deepEqual(lines, ["a", "c"]);
    const metrics = await http(`/api/metrics?since=${T0 - H}&until=${NOW}&where=${encodeURIComponent(q)}`);
    assert.equal(metrics.status, 200);
    assert.equal((metrics.json.totals as { sessions: number }).sessions, 2);
  });

  test("a bad score clause is a usage error with its reason on every surface", async () => {
    for (const [q, reason] of [["score.helpful=true", "bad_operator"], ["score:bug", "unknown_key"], ["score.helpful@robot:true", "bad_value"]] as const) {
      const r = cli(["sessions", "--where", q, "--json"]);
      assert.equal(r.status, 2, q);
      assert.equal(JSON.parse(r.stderr.trim().split("\n").pop()!).reason, reason, q);
      const h = await http(`/api/sessions?where=${encodeURIComponent(q)}`);
      assert.equal(h.status, 400, q);
      assert.equal(h.json.reason, reason, q);
      await assert.rejects(tool("sessions_list").run({ where: q }, ctx), /Invalid where/, q);
    }
  });
});
