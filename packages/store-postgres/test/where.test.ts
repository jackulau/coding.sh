// `--where` in Postgres: the compiler without a database (shape, bound values,
// unknown keys), then, with CODING_SH_TEST_PG_URL, the same ids and facet counts
// as coding.sh's scan fallback (the memory store) on the shared fixture.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { HAS, IS, KEYS, QueryError, QueryUnsupported, type IndexStore, type Node, type QueryOpts } from "coding.sh/store";
import { facetCounts, findSessions } from "../../coding.sh/src/query/run.ts";
import { FACET_KEYS, parseWhere } from "../../coding.sh/src/query/where.ts";
import { MemoryIndexStore } from "../../coding.sh/src/store/memory.ts";
import { T0 } from "../../coding.sh/test/query/_seed.ts";
import { FILE_EDGE_QUERIES, fileEdges, fixture, QUERIES, REPO_NAMES, repoNameSessions } from "../../coding.sh/test/query/_where-fixture.ts";
import { PgIndexStore } from "../src/index.ts";
import { compileWhere, facetSource, HAS_SQL, IS_SQL, KEY_SQL, orderBy } from "../src/where.ts";
import { SKIP, schemaUrl } from "./helpers.ts";

const NOW = T0 + 3 * 86_400_000;
const p = (q: string) => parseWhere(q, { now: NOW });

function compile(q: string): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const sql = compileWhere(p(q).root!, (v) => (params.push(v), `$${params.length}`), `"t".events`);
  return { sql, params };
}

describe("postgres --where compiler", () => {
  it("has SQL for every key, has: and is: value in coding.sh", () => {
    // Score-backed filters need the scores table, which this plugin does not store yet.
    const scoreKeys = new Set(["invariant", "score"]);
    const scoreIs = new Set(["violating"]);
    for (const k of KEYS.keys()) if (!scoreKeys.has(k)) assert.ok(KEY_SQL[k], `no SQL for ${k}`);
    for (const k of Object.keys(HAS)) assert.ok(HAS_SQL[k], `no SQL for has:${k}`);
    for (const k of Object.keys(IS)) if (!scoreIs.has(k)) assert.ok(IS_SQL[k], `no SQL for is:${k}`);
    for (const q of ["invariant:foo", "is:violating", "score.helpful:true", "-score.rubric@judge>=0.5", "has:score.helpful"]) {
      assert.throws(() => compile(q), (e: Error) => e instanceof QueryUnsupported && /does not keep scores/.test(e.message), q);
    }
  });

  it("compiles to one condition with numbered placeholders", () => {
    const c = compile("agent:codex -title:Fix cost>0.5 tool:Bash ok:false");
    const cost = "(CASE WHEN json_typeof(s.stats::json #> '{usage,costUsd}') = 'number' THEN (s.stats::json #>> '{usage,costUsd}')::float8 END)";
    // agent: matches the agent that ran or the host app that drove it (stats.host).
    const host = "(CASE WHEN json_typeof(s.stats::json #> '{host}') = 'string' THEN s.stats::json #>> '{host}' END)";
    assert.equal(
      c.sql,
      `(EXISTS (SELECT 1 FROM "t".events e WHERE e.session_id = s.id AND (e.tool = $1 AND e.ok = $2)) AND (s.agent = $3 OR ${host} = $4)` +
        ` AND NOT (coalesce(translate(s.title, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE $5, false)) AND ${cost} > $6)`,
    );
    assert.deepEqual(c.params, ["Bash", false, "codex", "codex", "%fix%", 0.5]);
    assert.equal(compile("-agent:codex").sql, `NOT (coalesce((s.agent = $1 OR ${host} = $2), false))`);
    assert.equal(compile("-(-tool:Bash)").sql, `NOT (NOT EXISTS (SELECT 1 FROM "t".events e WHERE e.session_id = s.id AND e.tool = $1))`);
    assert.equal(
      compile("-(tool:Bash -ok:true)").sql,
      `NOT ((EXISTS (SELECT 1 FROM "t".events e WHERE e.session_id = s.id AND e.tool = $1) AND NOT EXISTS (SELECT 1 FROM "t".events e WHERE e.session_id = s.id AND e.ok = $2)))`,
    );
    assert.equal(orderBy(p("sort:-cost").sort), `(${cost}) IS NULL, (${cost}) DESC, s.started_at DESC, s.id`);
    assert.equal(orderBy(undefined), "s.started_at DESC, s.id");
  });

  it("binds every value: hostile input never changes the SQL", () => {
    const evil = [`x' OR 1=1 --`, `"; DROP TABLE sessions; --`, `%_\\`, `$1`, `') UNION SELECT * FROM kv --`, "a\u0000b"];
    // Inside quotes \\, \" and \* stand for the character itself (a bare * is a wildcard).
    const qt = (x: string) => `"${x.replace(/[\\"*]/g, (ch) => `\\${ch}`)}"`;
    const shapes = new Set<string>();
    for (const v of evil) {
      const c = compile(`agent:${qt(v)} title:${qt(v)} skill:${qt(v)} tool:${qt(v)} ${qt(`${v} word`)}`);
      for (const piece of ["DROP", "UNION", "1=1", "\u0000", "kv"]) assert.ok(!c.sql.includes(piece), c.sql);
      shapes.add(c.sql);
      assert.ok(c.params.includes(v), `${JSON.stringify(v)} is bound as is`);
      assert.ok(c.params.includes(`skill:${v}`));
    }
    assert.equal(shapes.size, 1, "every value compiles to the same statement");
  });

  it("binds file: and file.read: values, spelled as paths", () => {
    const evil = [`x' OR 1=1 --`, `"; DROP TABLE sessions; --`, `%_\\`, `$1`, `') UNION SELECT * FROM kv --`];
    const qt = (x: string) => `"${x.replace(/[\\"*]/g, (ch) => `\\${ch}`)}"`;
    const shapes = new Set<string>();
    for (const v of evil) {
      const c = compile(`file:${qt(v)} file.read:${qt(v)} -file:${qt(v)}`);
      for (const piece of ["DROP", "UNION", "1=1", "kv"]) assert.ok(!c.sql.includes(piece), c.sql);
      shapes.add(c.sql);
      // A relative value matches the end of the path after a /: bound as a LIKE pattern, its %, _ and \ escaped.
      const tail = `/${v.replace(/\\/g, "/")}`.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      assert.ok(c.params.includes(`%${tail}`), `${JSON.stringify(v)} is bound: ${JSON.stringify(c.params)}`);
    }
    assert.equal(shapes.size, 1, "every value compiles to the same statement");
    // file: binds the value once for the path and once for movedTo.
    assert.deepEqual(compile("file:/w/a.ts").params, ["/w/a.ts", "/w/a.ts"]);
    assert.deepEqual(compile("file.read:C:\\w\\*.TS").params, ["c:/w/%.ts"]);
  });

  it("refuses keys it has no SQL for, and text with no words", () => {
    const bind = () => "$1";
    const node = (n: unknown) => n as Node;
    assert.throws(() => compileWhere(node({ t: "cmp", key: "nope", op: ":", values: [{ raw: "x", quoted: false, kind: "eq" }], at: 0 }), bind, "e"), QueryUnsupported);
    assert.throws(() => compileWhere(node({ t: "not", item: { t: "is", name: "nope", at: 0 } }), bind, "e"), /can't filter on is:nope/);
    assert.throws(() => compileWhere(node({ t: "text", words: ["#!"], quoted: [true], at: 0 }), bind, "e"), (e: unknown) => e instanceof QueryError && e.reason === "bad_value");
    assert.throws(() => p('"#!"'), (e: unknown) => e instanceof QueryError && e.reason === "bad_value");
  });

  it("refuses a view:<name> coding.sh did not resolve: saved views need the local index", () => {
    assert.throws(() => compile("agent:codex view:red"), (e: unknown) => e instanceof QueryUnsupported && e.reason === "unsupported_store" && /keeps no saved views, so it can't read view:red/.test(e.message));
    assert.throws(() => compile("-(view:red OR agent:codex)"), (e: unknown) => e instanceof QueryUnsupported && e.reason === "unsupported_store");
  });

  it("refuses sql:<name>, and the ids coding.sh puts in its place: saved SQL queries need the SQLite store", () => {
    const refused = (e: unknown) => e instanceof QueryUnsupported && e.reason === "unsupported_store" && /keeps no saved SQL queries, so it can't read sql:red/.test(e.message);
    assert.throws(() => compile("agent:codex sql:red"), refused);
    assert.throws(() => compile("-(sql:red OR agent:codex)"), refused);
    const ids: Node = { t: "ids", ids: ["s1"], from: "sql:red", at: 0 };
    assert.throws(() => compileWhere(ids, () => "$1", "e"), refused);
    assert.throws(() => compileWhere({ t: "not", item: ids } as Node, () => "$1", "e"), refused);
  });

  it("errors from a bundled copy of coding.sh still read as QueryUnsupported and QueryError", () => {
    assert.ok(Object.assign(new Error("x"), { name: "QueryUnsupported" }) instanceof QueryUnsupported);
    assert.ok(Object.assign(new Error("x"), { name: "QueryError" }) instanceof QueryError);
    assert.ok(!(new Error("x") instanceof QueryUnsupported));
  });

  it("facets on a prefixed flag bind the prefix", () => {
    const params: unknown[] = [];
    const src = facetSource("skill", (v) => (params.push(v), `$${params.length}`), "s_", "e_");
    assert.equal(src.value, "substr(ff.v, 7)");
    assert.equal(src.where, "ff.v LIKE $1");
    assert.deepEqual(params, ["skill:%"]);
    assert.match(facetSource("tool", () => "$1", "S", "E").from, /^E e JOIN S s ON s\.id = e\.session_id$/);
  });

  it("refuses a score facet: it keeps no scores", () => {
    for (const key of ["score.failure", "score.helpful@judge"]) {
      assert.throws(() => facetSource(key, () => "$1", "S", "E"), (e: Error) => e instanceof QueryUnsupported && e.reason === "unsupported_store" && e.message.includes(`count sessions per ${key}`), key);
    }
  });

  it("is:flagged leaves out tags and the notes compaction, step-retried and resumed", () => {
    assert.equal(IS_SQL.flagged, "EXISTS (SELECT 1 FROM json_array_elements_text(s.flags::json) AS f(v) WHERE strpos(f.v, ':') = 0 AND f.v NOT IN ('compaction', 'step-retried', 'resumed'))");
  });

  it("is:trial compiles with schema-qualified runs and experiments tables and NULL-safe run_id check", () => {
    const c = compile("is:trial");
    assert.ok(c.sql.includes("f.v = 'run:trial'"), c.sql);
    assert.ok(c.sql.includes('SELECT id FROM "t".runs'), c.sql);
    assert.ok(c.sql.includes('SELECT id FROM "t".experiments'), c.sql);
    assert.ok(c.sql.includes("s.run_id IS NOT NULL"), c.sql);
    assert.deepEqual(c.params, []);
  });
});

describe("postgres --where matches the scan", { skip: SKIP }, () => {
  let pg: PgIndexStore;
  const memory = new MemoryIndexStore();
  before(async () => {
    pg = await PgIndexStore.open(schemaUrl(), { dropSchemaOnClose: true });
    const { sessions, events } = fixture();
    // One more session in another project, for project scoping.
    sessions.push({ ...sessions[0]!, id: "p1", project: "acme", startedAt: T0 + 5 * 3_600_000 });
    // Sessions in temp dirs, whose repo name is not the path's last part.
    sessions.push(...repoNameSessions());
    for (const st of [pg, memory] as IndexStore[]) {
      await st.putEvents(events);
      for (const s of sessions) await st.upsertSession(s);
    }
  });
  after(async () => {
    await pg?.close();
  });

  const ids = async (st: IndexStore, q: string, o: QueryOpts = {}) => {
    const parsed = p(q);
    return (await findSessions(st, parsed, { ...o, ...(parsed.limit ? { limit: parsed.limit } : {}) })).sessions.map((s) => s.id);
  };

  for (const q of QUERIES) {
    it(q, async () => {
      assert.deepEqual(await ids(pg, q), await ids(memory, q));
    });
  }

  it("applies the filter, project, limit and offset with the query", async () => {
    for (const [q, o] of [
      ["agent:codex", { filter: { parentSessionId: null } }],
      ["agent:codex", { filter: { project: "acme" } }],
      ["agent:codex", { filter: { project: "default" } }],
      ["-is:child", { filter: { agent: "claude-code" } }],
      ["has:cost", { filter: { flag: "compaction" } }],
      ["sort:-cost", { limit: 2, offset: 1 }],
      ["", { limit: 3 }],
    ] as [string, QueryOpts][]) {
      assert.deepEqual(await ids(pg, q, o), await ids(memory, q, o), `${q} ${JSON.stringify(o)}`);
    }
    assert.deepEqual(await ids(pg, "agent:codex", { filter: { project: "acme" } }), ["p1"]);
  });

  it("facets agree with the scan and leave out the key's own clause", async () => {
    for (const q of ["", "agent:codex", "agent:codex cost>0.1", "tool:Bash", "is:root", "-skill:pdf", "migration"]) {
      for (const key of FACET_KEYS) {
        assert.deepEqual(await facetCounts(pg, p(q), [key]), await facetCounts(memory, p(q), [key]), `${key} over ${JSON.stringify(q)}`);
      }
    }
    assert.deepEqual(await facetCounts(pg, p(""), ["agent"], { filter: { project: "acme" } }), { agent: [{ value: "codex", count: 1 }] });
  });

  it("names the macOS temp dir tmp, as the scan does", async () => {
    const tmp = (await facetCounts(pg, p(""), ["repo"])).repo!.filter((f) => REPO_NAMES.some(([v]) => v === f.value)).map((f): [string, number] => [f.value, f.count]).sort();
    assert.deepEqual(tmp, REPO_NAMES);
    assert.deepEqual((await ids(pg, "repo:tmp")).sort(), ["linux-tmp", "mac-private-tmp", "mac-tmp"]);
  });

  it("hostile values run as values", async () => {
    for (const v of [`x' OR 1=1 --`, `%`, `_`, `\\`, `$1`, `*`]) {
      const q = `title:"${v.replace(/\\/g, "\\\\")}" OR agent:"${v.replace(/\\/g, "\\\\")}"`;
      assert.deepEqual(await ids(pg, q), await ids(memory, q), q);
    }
  });
});

describe("postgres file: and file.read: match the scan on odd paths", { skip: SKIP }, () => {
  let pg: PgIndexStore;
  const memory = new MemoryIndexStore();
  before(async () => {
    pg = await PgIndexStore.open(schemaUrl(), { dropSchemaOnClose: true });
    const { sessions, events } = fileEdges();
    for (const st of [pg, memory] as IndexStore[]) {
      await st.putEvents(events);
      for (const s of sessions) await st.upsertSession(s);
    }
  });
  after(async () => {
    await pg?.close();
  });

  const ids = async (st: IndexStore, q: string) => (await findSessions(st, p(q), { limit: 1000 })).sessions.map((s) => s.id).sort();

  for (const [q, want] of FILE_EDGE_QUERIES) {
    it(q, async () => {
      assert.deepEqual(await ids(pg, q), want, "postgres");
      assert.deepEqual(await ids(memory, q), want, "scan");
    });
  }

  it("hostile path values run as values", async () => {
    for (const v of [`x' OR 1=1 --`, `%`, `_`, `\\`, `$1`, `/%`, `*_*`, `*\\*`]) {
      const q = `file:"${v.replace(/\\/g, "\\\\")}" OR file.read:"${v.replace(/\\/g, "\\\\")}"`;
      assert.deepEqual(await ids(pg, q), await ids(memory, q), q);
    }
  });
});
