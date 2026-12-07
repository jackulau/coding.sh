// A score as a dimension: `--facets score.<name>[@<source>]` counts sessions per value, and
// `stats --by score:<name>[@<source>]` gives one row per value with its trend. SQLite and the scan
// agree; session and turn (event) scores, categorical, boolean and numeric, count; a session with
// two values counts in each; an unknown name is empty; a category named "other" keeps its row next
// to the "(other)" rollup; a store that keeps no scores refuses; the CLI, viewer and MCP agree.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { openContext, type Context } from "../../src/core/context.ts";
import type { IndexStore, MetricRow, Score } from "../../src/core/types.ts";
import { buildTools, type ToolCtx } from "../../src/mcp/tools.ts";
import { facetCounts, scoreFacetRef, scoreValuesBySession, topScoreFacets } from "../../src/query/run.ts";
import { parseWhere, QueryUnsupported } from "../../src/query/where.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { FsBlobStore } from "../../src/store/fs-blobs.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { computeMetrics, metricsOf, MetricsError, NONE, OTHER, parseMetricGroup, SCORE_OTHER, scoreGroupRef, type MetricsSpec } from "../../src/viewer/metrics.ts";
import { startViewer, type Viewer } from "../../src/viewer/server.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { FakeBlobs } from "../viewer/fakes.ts";
import { cli, event, ok, seed, session, T0 } from "./_seed.ts";

const H = 3_600_000;
const SINCE = T0 - 2 * H;
const UNTIL = T0 + 86_400_000;

// failure (categorical): s1 timeout and s2 other (session, judge), s3 timeout and auth on two
// turns (judge), s4 timeout (session, human). helpful (boolean): s1 true (human), s2 false, s3
// true on a turn. rubric (numeric): s1 0.5, s2 1, s4 0.5. s5 has no scores; a case score and an
// event score with no session id count for no session.
function fixture(): { sessions: Session[]; events: AgentEvent[]; scores: Score[] } {
  const ids = ["s1", "s2", "s3", "s4", "s5"];
  const sessions = ids.map((id, i) => session(id, { startedAt: T0 + i * H, endedAt: T0 + i * H + 60_000, agent: i % 2 ? "codex" : "claude-code" }));
  const events = ids.flatMap((id) => [event(id, 1), event(id, 2)]);
  let n = 0;
  const score = (target: Score["target"], targetId: string, sessionId: string | undefined, name: string, dataType: Score["dataType"], value: Score["value"], source: Score["source"] = "judge"): Score => {
    const s: Score = { id: `sc${++n}`, target, targetId, name, dataType, value, source, by: source, ts: T0 + n };
    if (sessionId !== undefined) s.sessionId = sessionId;
    return s;
  };
  const scores: Score[] = [
    score("session", "s1", "s1", "failure", "categorical", "timeout"),
    score("session", "s2", "s2", "failure", "categorical", "other"),
    score("event", "s3-e1", "s3", "failure", "categorical", "timeout"),
    score("event", "s3-e2", "s3", "failure", "categorical", "auth"),
    score("session", "s4", "s4", "failure", "categorical", "timeout", "human"),
    score("session", "s1", "s1", "helpful", "boolean", true, "human"),
    score("session", "s2", "s2", "helpful", "boolean", false),
    score("event", "s3-e1", "s3", "helpful", "boolean", true),
    score("session", "s1", "s1", "rubric", "numeric", 0.5),
    score("session", "s2", "s2", "rubric", "numeric", 1),
    score("session", "s4", "s4", "rubric", "numeric", 0.5),
    score("case", "case-1", "s5", "failure", "categorical", "crash"),
    score("event", "s5-e1", undefined, "failure", "categorical", "crash"),
  ];
  return { sessions, events, scores };
}

/** The where query, the facet key and the counts. */
const CASES: [string, string, [string, number][]][] = [
  // s3 has two values: it counts once in each.
  ["", "score.failure", [["timeout", 3], ["auth", 1], ["other", 1]]],
  ["", "score.failure@judge", [["timeout", 2], ["auth", 1], ["other", 1]]],
  ["", "score.failure@Human", [["timeout", 1]]],
  ["", "score.helpful", [["true", 2], ["false", 1]]],
  ["", "score.helpful@human", [["true", 1]]],
  // Numeric scores count per value.
  ["", "score.rubric", [["0.5", 2], ["1", 1]]],
  ["", "score.missing", []],
  ["", "score.failure@code", []],
  // The key's own clauses are dropped, so every category still shows.
  ["score.failure:other", "score.failure", [["timeout", 3], ["auth", 1], ["other", 1]]],
  // As with the built-in keys, a negated clause stays.
  ["has:score.failure -score.failure:timeout", "score.failure", [["other", 1]]],
  // Another source's clause is another score: it stays.
  ["score.failure@human:timeout", "score.failure", [["timeout", 1]]],
  ["score.failure:auth", "score.failure@judge", [["auth", 1], ["timeout", 1]]],
  // Other clauses stay.
  ["agent:codex", "score.failure", [["other", 1], ["timeout", 1]]],
  ["score.helpful:true", "score.failure", [["timeout", 2], ["auth", 1]]],
  // Under OR the clause is not top-level, so it stays.
  ["score.failure:other OR agent:none", "score.failure", [["other", 1]]],
];

describe("score facets: SQLite and the scan agree", () => {
  let env: TmpEnv;
  let sqlite: SqliteIndexStore;
  const memory = new MemoryIndexStore();

  before(async () => {
    env = tmpEnv();
    const { sessions, events, scores } = fixture();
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

  for (const [q, key, want] of CASES) {
    test(`${key} over ${JSON.stringify(q)}`, async () => {
      for (const store of [sqlite, memory] as IndexStore[]) {
        const got = await facetCounts(store, parseWhere(q), [key]);
        assert.deepEqual(got[key]!.map((f) => [f.value, f.count]), want, `${store.kind}: ${key} over ${q}`);
      }
    });
  }

  test("a score facet sits next to the built-in ones, with the session filter and the limit", async () => {
    for (const store of [sqlite, memory] as IndexStore[]) {
      const got = await facetCounts(store, parseWhere("score.failure:auth"), ["agent", "score.failure"], { limit: 2 });
      assert.deepEqual(got.agent, [{ value: "claude-code", count: 1 }], store.kind);
      assert.deepEqual(got["score.failure"], [{ value: "timeout", count: 3 }, { value: "auth", count: 1 }], store.kind);
      const late = await facetCounts(store, {}, ["score.failure"], { filter: { since: T0 + 2 * H } });
      assert.deepEqual(late["score.failure"], [{ value: "timeout", count: 2 }, { value: "auth", count: 1 }], store.kind);
      const typed = await facetCounts(store, {}, ["score.failure"], { prefix: "T" });
      assert.deepEqual(typed["score.failure"], [{ value: "timeout", count: 3 }], store.kind);
    }
  });

  test("the most scored categorical and boolean scores, one facet per source, under the query and filter", async () => {
    const pairsOf = (f: Record<string, { value: string; count: number }[]>) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.map((c) => [c.value, c.count])]));
    for (const store of [sqlite, memory] as IndexStore[]) {
      // failure@judge has the most scores. rubric is numeric, so it is left out.
      const all = await topScoreFacets(store, {}, 4);
      assert.deepEqual(Object.keys(all), ["score.failure@judge", "score.helpful@judge", "score.failure@human", "score.helpful@human"], store.kind);
      assert.deepEqual(pairsOf(all), {
        "score.failure@judge": [["timeout", 2], ["auth", 1], ["other", 1]],
        "score.helpful@judge": [["false", 1], ["true", 1]],
        "score.failure@human": [["timeout", 1]],
        "score.helpful@human": [["true", 1]],
      }, store.kind);
      assert.deepEqual(Object.keys(await topScoreFacets(store, {}, 2)), ["score.failure@judge", "score.helpful@judge"], store.kind);
      assert.deepEqual(await topScoreFacets(store, {}, 0), {}, store.kind);
      // Only s1 has helpful@human: a score no session under the query has is left out, so a
      // caller kept to one project learns nothing of another project's scores.
      const codex = await topScoreFacets(store, parseWhere("agent:codex"), 4);
      assert.deepEqual(pairsOf(codex), { "score.failure@judge": [["other", 1]], "score.helpful@judge": [["false", 1]], "score.failure@human": [["timeout", 1]] }, store.kind);
      const late = await topScoreFacets(store, {}, 4, { filter: { since: T0 + 2 * H } });
      assert.deepEqual(pairsOf(late), { "score.failure@judge": [["auth", 1], ["timeout", 1]], "score.helpful@judge": [["true", 1]], "score.failure@human": [["timeout", 1]] }, store.kind);
      // A picked value drops out of its own facet, as with facetCounts.
      const picked = await topScoreFacets(store, parseWhere("score.failure@judge:auth"), 1);
      assert.deepEqual(pairsOf(picked), { "score.failure@judge": [["timeout", 2], ["auth", 1], ["other", 1]] }, store.kind);
    }
  });

  test("each session's values, once each, from the session and its turns", async () => {
    const values = await scoreValuesBySession(sqlite, { name: "failure" });
    assert.deepEqual(Object.fromEntries([...values].map(([id, v]) => [id, [...v].sort()]).sort()), { s1: ["timeout"], s2: ["other"], s3: ["auth", "timeout"], s4: ["timeout"] });
  });

  test("a bad key is a RangeError that names the key", async () => {
    assert.equal(scoreFacetRef("agent"), undefined);
    assert.deepEqual(scoreFacetRef("score.failure@JUDGE"), { name: "failure", source: "judge" });
    for (const [key, msg] of [
      ["score.", /can't count score\./],
      ["score.x@robot", /human, judge, code, api, monitor/],
      ["score.x:bug", /takes a score's name/],
      ["score.a b", /can't count score\.a b/],
    ] as const) {
      assert.throws(() => scoreFacetRef(key), (e: unknown) => e instanceof RangeError && msg.test(e.message), key);
      await assert.rejects(facetCounts(sqlite, {}, [key]), RangeError, key);
    }
  });
});

describe("stats --by score: the metrics engine", () => {
  const row = (id: string, startedAt: number): MetricRow => ({ id, startedAt, agent: "claude-code", flags: [], toolCalls: 1, toolErrors: 0, costUsd: 0.01 });
  const spec = (by: NonNullable<MetricsSpec["by"]>): MetricsSpec => ({ since: T0 - 12 * H, until: T0 + 12 * H, bucket: "day", tzOffsetMin: 0, by });

  test("parseMetricGroup takes the built-in groups and score:<name>[@<source>]", () => {
    for (const g of ["agent", "model", "repo", "flag", "prompt"]) assert.equal(parseMetricGroup(g), g);
    assert.equal(parseMetricGroup("score:failure"), "score:failure");
    assert.equal(parseMetricGroup("score:failure@Judge"), "score:failure@judge");
    assert.equal(parseMetricGroup('score:v1.quality/overall_x'), "score:v1.quality/overall_x");
    assert.deepEqual(scoreGroupRef("score:judge:tone@human"), { name: "judge:tone", source: "human" });
    assert.equal(scoreGroupRef("model"), undefined);
    for (const [raw, msg] of [
      ["tool", /^--by must be one of agent, model, repo, flag, prompt, or score:<name>, got "tool"$/],
      ["score:", /a score name is 1 to 100/],
      ["score:a b", /a score name is 1 to 100/],
      ["score:x@robot", /the source must be one of human, judge, code, api, monitor/],
    ] as const) {
      assert.throws(() => parseMetricGroup(raw, "--by"), (e: unknown) => e instanceof MetricsError && msg.test(e.message), raw);
    }
  });

  test("one series per value, several values in each, none in (none), the total once", () => {
    const rows = ["s1", "s2", "s3", "s4", "s5"].map((id, i) => row(id, T0 + i * H));
    const values = new Map([["s1", ["timeout"]], ["s2", ["other"]], ["s3", ["timeout", "auth"]], ["s4", ["timeout"]]]);
    const m = metricsOf(rows, spec("score:failure"), undefined, undefined, values);
    assert.deepEqual(m.series.map((s) => [s.key, s.totals.sessions, s.other]), [["timeout", 3, undefined], [NONE, 1, undefined], ["auth", 1, undefined], ["other", 1, undefined]]);
    assert.equal(m.totals.sessions, 5);
    assert.equal(m.by, "score:failure");
  });

  test("past 6 groups the rest add up in (other), and a category named other keeps its own row", () => {
    // other: 3 sessions; a: 2; b to g: 1 each. The top 6 are other, a, b, c, d, e; f and g roll up.
    const cats = ["other", "other", "other", "a", "a", "b", "c", "d", "e", "f", "g"];
    const rows = cats.map((_, i) => row(`k${i}`, T0 + i * 60_000));
    const values = new Map(cats.map((c, i) => [`k${i}`, [c]]));
    const m = metricsOf(rows, spec("score:kind"), undefined, undefined, values);
    assert.deepEqual(m.series.map((s) => [s.key, s.totals.sessions, s.other ?? false]), [
      ["other", 3, false],
      ["a", 2, false],
      ["b", 1, false],
      ["c", 1, false],
      ["d", 1, false],
      ["e", 1, false],
      [SCORE_OTHER, 2, true],
    ]);
    // Other splits keep "other" for the rollup, now marked.
    const flagged = cats.map((c, i) => ({ ...row(`k${i}`, T0 + i * 60_000), flags: [c] }));
    const byFlag = metricsOf(flagged, spec("flag"));
    assert.deepEqual(byFlag.series.filter((s) => s.other).map((s) => [s.key, s.totals.sessions]), [[OTHER, 2]]);
    assert.equal(byFlag.series.filter((s) => s.key === OTHER).length, 2);
  });
});

describe("score facets and stats --by score on a store that keeps no scores", () => {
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

  const unsupported = (e: unknown) => e instanceof QueryUnsupported && e.reason === "unsupported_store" && /does not keep scores/.test(e.message);

  test("refuses instead of counting nothing", async () => {
    await assert.rejects(facetCounts(scoreless, {}, ["score.failure"]), unsupported);
    await assert.rejects(computeMetrics(scoreless, { since: SINCE, until: UNTIL, bucket: "day", by: "score:failure" }), unsupported);
    // The sidebar's top scores add nothing there rather than failing.
    assert.deepEqual(await topScoreFacets(scoreless, {}, 4), {});
    // The built-in keys still count there.
    assert.deepEqual(await facetCounts(scoreless, {}, ["agent"]), { agent: [{ value: "claude-code", count: 1 }] });
    assert.equal((await computeMetrics(scoreless, { since: SINCE, until: UNTIL, bucket: "day", by: "agent" })).series.length, 1);
  });

  test("the viewer's sidebar facets leave scores out there, with no error", async () => {
    const viewer = await startViewer({ index: scoreless, blobs: new FakeBlobs(), port: 0 });
    try {
      const r = await fetch(`http://127.0.0.1:${viewer.port}/api/facets?keys=agent&scores=4`, { headers: { authorization: `Bearer ${viewer.token}`, connection: "close" } });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { facets: { agent: [{ value: "claude-code", count: 1 }] } });
    } finally {
      await viewer.close();
    }
  });
});

describe("score facets and stats --by score on the CLI, viewer and MCP", () => {
  let env: TmpEnv;
  let viewer: Viewer;
  let index: SqliteIndexStore;
  const tools = buildTools();
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  let ctx: ToolCtx;
  let opened: Context;
  const window = ["--since", "2026-10-30", "--until", "2026-11-03"];

  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, fixture());
    index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    viewer = await startViewer({ index, blobs: new FsBlobStore(join(env.dataHome, "blobs")), port: 0 });
    opened = await openContext({ env: process.env });
    ctx = { env: process.env, cwd: env.root, now: () => UNTIL, store: async () => opened };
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
  type Facets = Record<string, { value: string; count: number }[]>;
  const pairs = (facets: Facets, key: string) => (facets[key] ?? []).map((f) => [f.value, f.count]);

  test("sessions --facets, /api/facets and MCP sessions_list count the same", async () => {
    // score.failure:other drops out of its own facet, and stays for score.helpful@judge (only s2).
    const want: Record<string, [string, number][]> = { "score.failure": [["timeout", 3], ["auth", 1], ["other", 1]], "score.helpful@judge": [["false", 1]] };
    const keys = Object.keys(want);
    const viaCli = JSON.parse(ok(["sessions", "--facets", keys.join(","), "--where", "score.failure:other", "--json"]).stdout) as { facets: Facets };
    const viaHttp = await http(`/api/facets?keys=${encodeURIComponent(keys.join(","))}&where=${encodeURIComponent("score.failure:other")}`);
    assert.equal(viaHttp.status, 200);
    const httpFacets = viaHttp.json.facets as Facets;
    const viaMcp = (await tool("sessions_list").run({ where: "score.failure:other", facets: keys }, ctx)) as { sessions: { id: string }[]; facets: Facets };
    for (const key of keys) {
      assert.deepEqual(pairs(viaCli.facets, key), want[key], `CLI ${key}`);
      assert.deepEqual(pairs(httpFacets, key), want[key], `HTTP ${key}`);
      assert.deepEqual(pairs(viaMcp.facets, key), want[key], `MCP ${key}`);
    }
    // The list itself still applies the clause.
    assert.deepEqual(viaMcp.sessions.map((s) => s.id), ["s2"]);
  });

  test("GET /api/facets?scores=N adds the N most scored categorical and boolean scores", async () => {
    const r = await http("/api/facets?keys=agent&scores=4");
    assert.equal(r.status, 200);
    const facets = r.json.facets as Facets;
    assert.deepEqual(Object.keys(facets), ["agent", "score.failure@judge", "score.helpful@judge", "score.failure@human", "score.helpful@human"]);
    assert.deepEqual(pairs(facets, "score.failure@judge"), [["timeout", 2], ["auth", 1], ["other", 1]]);
    assert.deepEqual(pairs(facets, "score.helpful@human"), [["true", 1]]);
    // Under a filter, with the facets' own limit; a score no matching session has is left out.
    const codex = (await http(`/api/facets?keys=agent&scores=4&limit=1&where=${encodeURIComponent("agent:codex")}`)).json.facets as Facets;
    assert.deepEqual(Object.keys(codex), ["agent", "score.failure@judge", "score.helpful@judge", "score.failure@human"]);
    assert.deepEqual(pairs(codex, "score.failure@judge"), [["other", 1]]);
    // A key asked for by name is counted as asked, and not twice.
    const both = (await http(`/api/facets?keys=${encodeURIComponent("score.failure@judge")}&scores=1&prefix=t`)).json.facets as Facets;
    assert.deepEqual(both, { "score.failure@judge": [{ value: "timeout", count: 2 }] });
    // No scores= asks for none.
    assert.deepEqual(Object.keys((await http("/api/facets?keys=agent")).json.facets as Facets), ["agent"]);
    for (const bad of ["9", "x", "-1"]) assert.equal((await http(`/api/facets?keys=agent&scores=${bad}`)).status, 400, bad);
  });

  test("sessions --facets prints a table per key, and an unknown score an empty one", () => {
    const text = ok(["sessions", "--facets", "score.failure,score.missing"]).stdout;
    assert.match(text, /SCORE\.FAILURE\s+SESSIONS\n\s*timeout\s+3\n\s*auth\s+1\n\s*other\s+1/);
    assert.match(text, /SCORE\.MISSING\s+SESSIONS\n\s*\(none\)\s+0/);
    const json = JSON.parse(ok(["sessions", "--facets", "score.missing", "--json"]).stdout) as { facets: Record<string, unknown> };
    assert.deepEqual(json.facets, { "score.missing": [] });
  });

  test("a bad facet key is a usage error on every surface", async () => {
    for (const key of ["score.", "score.x@robot", "score.x:bug", "nope"]) {
      const r = cli(["sessions", "--facets", key, "--json"]);
      assert.equal(r.status, 2, key);
      assert.equal(JSON.parse(r.stderr.trim().split("\n").pop()!).reason, "bad_flag", key);
      if (key !== "nope") assert.equal((await http(`/api/facets?keys=${encodeURIComponent(key)}`)).status, 400, key);
      await assert.rejects(tool("sessions_list").run({ facets: [key] }, ctx), (e: unknown) => e instanceof Error && e.name === "ToolError" && /facets: /.test(e.message), key);
    }
  });

  test("stats --by score:<name> and GET /api/metrics?by=score:<name> give one row per value", async () => {
    const want = { timeout: 3, [NONE]: 1, auth: 1, other: 1 };
    const viaCli = JSON.parse(ok(["stats", ...window, "--measure", "cost", "--by", "score:failure", "--json"]).stdout) as { by: string; totals: { sessions: number }; series: { key: string; totals: { sessions: number; costUsd?: number } }[] };
    assert.equal(viaCli.by, "score:failure");
    assert.equal(viaCli.totals.sessions, 5);
    assert.deepEqual(Object.fromEntries(viaCli.series.map((s) => [s.key, s.totals.sessions])), want);
    assert.equal(viaCli.series.find((s) => s.key === "timeout")?.totals.costUsd, 0.03);
    const viaHttp = await http(`/api/metrics?since=${SINCE}&until=${UNTIL}&by=score:failure`);
    assert.equal(viaHttp.status, 200);
    assert.deepEqual(Object.fromEntries((viaHttp.json.series as { key: string; totals: { sessions: number } }[]).map((s) => [s.key, s.totals.sessions])), want);
    // @source counts only that source's scores: s4's human timeout moves to (none).
    const judge = JSON.parse(ok(["stats", ...window, "--by", "score:failure@JUDGE", "--json"]).stdout) as { by: string; series: { key: string; totals: { sessions: number } }[] };
    assert.equal(judge.by, "score:failure@judge");
    assert.deepEqual(Object.fromEntries(judge.series.map((s) => [s.key, s.totals.sessions])), { timeout: 2, [NONE]: 2, auth: 1, other: 1 });
    const bool = JSON.parse(ok(["stats", ...window, "--by", "score:helpful", "--json"]).stdout) as { series: { key: string; totals: { sessions: number } }[] };
    assert.deepEqual(Object.fromEntries(bool.series.map((s) => [s.key, s.totals.sessions])), { true: 2, false: 1, [NONE]: 2 });
    const unknown = JSON.parse(ok(["stats", ...window, "--by", "score:missing", "--json"]).stdout) as { series: { key: string; totals: { sessions: number } }[] };
    assert.deepEqual(unknown.series.map((s) => [s.key, s.totals.sessions]), [[NONE, 5]]);
  });

  test("the stats table names the group and says how sessions with several values count", () => {
    const text = ok(["stats", ...window, "--by", "score:failure"]).stdout;
    assert.match(text, /^SCORE:FAILURE\s+SESSIONS/m);
    assert.match(text, /^timeout\s+3\s/m);
    assert.match(text, /^\(none\)\s+1\s/m);
    assert.match(text, /^total\s+5\s/m);
    const r = cli(["stats", ...window, "--by", "score:failure"]);
    assert.match(r.stderr, /A session with several values of failure counts in each row, and one with none in \(none\); the total counts it once\./);
  });

  test("a bad --by is a usage error, and a bad by= is a 400", async () => {
    for (const [by, msg] of [
      ["tool", /--by must be one of agent, model, repo, flag, prompt, or score:<name>, got "tool"/],
      ["score:", /a score name is 1 to 100/],
      ["score:x@robot", /the source must be one of/],
    ] as const) {
      const r = cli(["stats", "--by", by, "--json"]);
      assert.equal(r.status, 2, by);
      assert.equal(r.stdout, "", by);
      const err = JSON.parse(r.stderr.trim().split("\n").pop()!) as { message: string; reason: string };
      assert.equal(err.reason, "invalid_usage", by);
      assert.match(err.message, msg, by);
      const h = await http(`/api/metrics?since=${SINCE}&until=${UNTIL}&by=${encodeURIComponent(by)}`);
      assert.equal(h.status, 400, by);
      assert.match(String(h.json.error), /^by /, by);
    }
    // A near miss of a built-in group still suggests it.
    assert.match(cli(["stats", "--by", "agnet"]).stderr, /--by agent/);
  });
});
