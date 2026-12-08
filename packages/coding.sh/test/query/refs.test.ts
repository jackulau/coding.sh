// resolveWhereRefs: view:<name> in a --where becomes the saved view's query, on the memory store.
// Views inside views, loops, a missing view, directives, and a query with no ref left alone.
// sql:<name> becomes the ids its saved query returns, on a SQLite store in a temp folder.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { MAX_REF_DEPTH, MAX_SQL_REF_ROWS, resolveWhereRefs, type RefSource } from "../../src/query/refs.ts";
import { parseWhere, printWhere, QueryError, QueryUnsupported, timeBounds, turnPicks, type Node, type Query } from "../../src/query/where.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { session, T0 } from "./_seed.ts";

const NOW = T0 + 3 * 86_400_000;

async function store(views: Record<string, string>): Promise<MemoryIndexStore> {
  const s = new MemoryIndexStore();
  for (const [name, where] of Object.entries(views)) await s.putView({ name, where, createdAt: 1, updatedAt: 1 });
  return s;
}

const resolve = (s: RefSource, q: string): Promise<Query> => resolveWhereRefs(s, parseWhere(q, { now: NOW }), { now: NOW });
const printed = async (s: RefSource, q: string): Promise<string> => printWhere(await resolve(s, q));

describe("resolveWhereRefs", () => {
  test("a view becomes its query, joined with the other terms", async () => {
    const s = await store({ "red-tests": "tool:Bash ok:false", wide: "agent:codex OR agent:gemini" });
    assert.equal(await printed(s, "view:red-tests"), "tool:Bash ok:false");
    assert.equal(await printed(s, "view:red-tests since:7d"), "tool:Bash ok:false since:7d");
    assert.equal(await printed(s, "agent:codex view:red-tests"), "agent:codex tool:Bash ok:false");
    // A view with an OR keeps it as one group beside the other terms.
    assert.equal(await printed(s, "view:wide -flag:x"), "(agent:codex OR agent:gemini) -flag:x");
    // Inside an OR or a negation, the view is one group (AND binds tighter than OR, so it prints bare).
    const or = await resolve(s, "view:red-tests OR agent:gemini");
    assert.equal(printWhere(or), "tool:Bash ok:false OR agent:gemini");
    assert.deepEqual(or.root?.t === "or" && or.root.items.map((n) => n.t), ["and", "cmp"]);
    assert.equal(await printed(s, "-view:red-tests"), "-(tool:Bash ok:false)");
  });

  test("a view's since: and until: reach the time window, as the query's own do", async () => {
    const s = await store({ week: "since:7d agent:codex" });
    const q = await resolve(s, "view:week tool:Bash");
    assert.equal(q.root?.t, "and");
    assert.equal(printWhere(q), "since:7d agent:codex tool:Bash");
    assert.deepEqual(timeBounds(q), timeBounds(parseWhere("since:7d", { now: NOW })));
    assert.equal(timeBounds(q).since, NOW - 7 * 86_400_000);
  });

  test("a view inside a view", async () => {
    const s = await store({ codex: "agent:codex", "red-codex": "view:codex ok:false", top: "view:red-codex sort:-cost" });
    assert.equal(await printed(s, "view:red-codex since:2d"), "agent:codex ok:false since:2d");
    assert.equal(await printed(s, "view:top"), "agent:codex ok:false sort:-cost");
    // The same view twice is not a loop.
    assert.equal(await printed(s, "view:codex OR view:red-codex"), "agent:codex OR agent:codex ok:false");
  });

  test("a loop is refused, and the error names the chain", async () => {
    const s = await store({ a: "view:b agent:codex", b: "tool:Bash view:c", c: "view:a", self: "view:self" });
    await assert.rejects(resolve(s, "agent:x view:a"), (e: unknown) => {
      assert.ok(e instanceof QueryError);
      assert.equal(e.reason, "ref_cycle");
      assert.equal(e.message, "views form a loop: view:a -> view:b -> view:c -> view:a");
      // The error points at the view the query names, not into another view's text.
      assert.equal(e.offset, 8);
      return true;
    });
    await assert.rejects(resolve(s, "view:self"), (e: unknown) => e instanceof QueryError && e.message === "views form a loop: view:self -> view:self");
  });

  test(`views nest at most ${MAX_REF_DEPTH} deep`, async () => {
    const chain: Record<string, string> = {};
    for (let i = 0; i < MAX_REF_DEPTH + 1; i++) chain[`v${i}`] = i === MAX_REF_DEPTH ? "agent:codex" : `view:v${i + 1}`;
    const s = await store(chain);
    assert.equal(await printed(s, `view:v1`), "agent:codex");
    await assert.rejects(resolve(s, "view:v0"), (e: unknown) => e instanceof QueryError && e.reason === "ref_too_deep");
  });

  test("a missing view is an error that names coding.sh views and the views that exist", async () => {
    const s = await store({ keep: "agent:codex" });
    await assert.rejects(resolve(s, "agent:codex view:nope"), (e: unknown) => {
      assert.ok(e instanceof QueryError);
      assert.equal(e.reason, "unknown_view");
      assert.equal(e.offset, 12);
      assert.equal(e.message, 'no view named "nope". Saved views: keep.');
      assert.ok(e.next.some((n) => n.startsWith("coding.sh views list")), e.next.join("; "));
      return true;
    });
    // A missing view deeper down points at the view the query names.
    await store({}).then((empty) => assert.rejects(resolve(empty, "view:x"), (e: unknown) => e instanceof QueryError && /No views are saved\./.test(e.message)));
    await s.putView({ name: "outer", where: "view:gone", createdAt: 1, updatedAt: 1 });
    await assert.rejects(resolve(s, "tool:Bash view:outer"), (e: unknown) => e instanceof QueryError && e.reason === "unknown_view" && e.offset === 10 && /"gone"/.test(e.message));
  });

  test("a view that holds sort: or limit: is refused inside an OR, a negation or parentheses", async () => {
    const s = await store({ top: "agent:codex sort:-cost limit:5", plain: "agent:codex" });
    for (const [q, at] of [["view:top OR agent:gemini", 0], ["agent:gemini OR view:top", 16], ["-view:top", 1], ["tool:Bash (view:top OR agent:x)", 11], ["(view:top tool:Bash) agent:x", 1]] as const) {
      await assert.rejects(resolve(s, q), (e: unknown) => e instanceof QueryError && e.reason === "bad_directive" && e.offset === at && /can't sit inside parentheses, OR or a negation/.test(e.message), q);
    }
    // At the top level its sort: and limit: apply, and the query's own win.
    const top = await resolve(s, "view:top tool:Bash");
    assert.deepEqual([top.sort, top.limit], [{ key: "cost", desc: true }, 5]);
    const own = await resolve(s, "view:top limit:2 sort:turns");
    assert.deepEqual([own.sort, own.limit], [{ key: "turns", desc: false }, 2]);
    // A view without directives is fine anywhere.
    assert.equal(await printed(s, "-view:plain OR tool:Bash"), "-agent:codex OR tool:Bash");
  });

  test("a saved view that no longer parses names the view", async () => {
    const s = await store({ old: "agent:(" });
    await assert.rejects(resolve(s, "view:old"), (e: unknown) => e instanceof QueryError && /^view:old does not parse: /.test(e.message) && e.offset === 0);
  });

  test("a query with no ref is returned as it is, without reading the store", async () => {
    const untouched: RefSource = { listViews: async () => assert.fail("read the store") };
    const q = parseWhere("agent:codex since:7d", { now: NOW });
    assert.equal(await resolveWhereRefs(untouched, q), q);
    const empty: Query = {};
    assert.equal(await resolveWhereRefs(untouched, empty), empty);
  });

  test("a store that keeps no views refuses view: as unsupported_store", async () => {
    // A plugin store: no listViews.
    const plugin: RefSource = {};
    await assert.rejects(resolve(plugin, "view:x"), (e: unknown) => e instanceof QueryUnsupported && e.reason === "unsupported_store" && /saved views need the local index/.test(e.message));
  });
});

describe("resolveWhereRefs: sql:<name>", () => {
  let dir: string;
  let s: SqliteIndexStore;
  /** The store, counting the times a loader read the saved queries. */
  let reads = 0;
  let counted: RefSource;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "refs-sql-"));
    s = await SqliteIndexStore.open(join(dir, "index.db"));
    for (const id of ["a", "b", "c"]) await s.upsertSession(session(id, { agent: id === "c" ? "codex" : "claude-code" }));
    const queries: Record<string, string> = {
      codex: "SELECT id AS session_id FROM sessions WHERE agent = 'codex'",
      // Duplicates, a NULL and an empty string; the column name in another case.
      dupes: "SELECT 'a' AS Session_ID UNION ALL SELECT NULL UNION ALL SELECT 'a' UNION ALL SELECT '' UNION ALL SELECT 'b' UNION ALL SELECT 'gone'",
      none: "SELECT id AS session_id FROM sessions WHERE agent = 'nobody'",
      "by-agent": "SELECT id AS session_id FROM sessions WHERE agent = :agent",
      "no-id": "SELECT id, agent FROM sessions",
      many: `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${MAX_SQL_REF_ROWS + 1}) SELECT x AS session_id FROM n`,
      broken: "SELECT session_id FROM no_such_table",
      // Turns too: duplicates, a NULL and an empty string, the column name in another case.
      turns: "SELECT 'a' AS session_id, 'p1' AS Prompt_Event_ID UNION ALL SELECT 'a', 'p1' UNION ALL SELECT 'a', NULL UNION ALL SELECT 'b', '' UNION ALL SELECT 'b', 'p2'",
      "more-turns": "SELECT 'a' AS session_id, 'p2' AS prompt_event_id UNION ALL SELECT 'c', 'p3'",
      "turns-only": "SELECT 'p1' AS prompt_event_id",
      "null-turns": "SELECT 'a' AS session_id, NULL AS prompt_event_id",
      // Not something sql --save keeps, but a store written another way may hold it.
      writes: "DELETE FROM sessions",
    };
    for (const [name, sql] of Object.entries(queries)) await s.putSavedQuery({ name, sql, createdAt: 1, updatedAt: 1 });
    const views: Record<string, string> = { "codex-or-b": "sql:codex OR id:b", "holds-nope": "sql:nope", la: "sql:codex view:lb", lb: "agent:codex view:la", picks: "agent:claude-code sql:turns", "turns-or-b": "sql:turns OR id:b" };
    for (const [name, where] of Object.entries(views)) await s.putView({ name, where, createdAt: 1, updatedAt: 1 });
    counted = {
      kind: s.kind,
      path: s.path,
      listViews: () => s.listViews(),
      listSavedQueries: () => {
        reads++;
        return s.listSavedQueries();
      },
    };
  });
  after(async () => {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const ids = (n: Node | undefined): Node & { t: "ids" } => {
    assert.equal(n?.t, "ids", JSON.stringify(n));
    return n as Node & { t: "ids" };
  };

  test("sql:<name> becomes the ids of the sessions its query returns, each once and no NULL", async () => {
    assert.deepEqual((await resolve(s, "sql:codex")).root, { t: "ids", ids: ["c"], from: "sql:codex", at: 0 });
    const q = await resolve(s, "agent:x sql:dupes");
    assert.equal(q.root?.t, "and");
    const dupes = ids(q.root?.t === "and" ? q.root.items[1] : undefined);
    assert.deepEqual([...dupes.ids].sort(), ["a", "b", "gone"]);
    assert.equal(dupes.at, 8);
    // It prints as the ref it came from, inside OR and a negation too.
    assert.equal(printWhere(q), "agent:x sql:dupes");
    assert.equal(await printed(s, "-sql:codex OR tool:Bash"), "-sql:codex OR tool:Bash");
    // A query that returns no rows matches no session.
    assert.deepEqual(ids((await resolve(s, "sql:none")).root).ids, []);
    // No prompt_event_id column, no turns field.
    assert.equal("turns" in ids((await resolve(s, "sql:codex")).root), false);
  });

  test("a prompt_event_id column gives the turns too, each once and no NULL", async () => {
    const t = ids((await resolve(s, "sql:turns")).root);
    assert.deepEqual([[...t.ids].sort(), [...t.turns!].sort()], [["a", "b"], ["p1", "p2"]]);
    // A column of NULLs is still the column: it picks no turn.
    assert.deepEqual(ids((await resolve(s, "sql:null-turns")).root).turns, []);
  });

  test("turnPicks: the turns of the top-level sql: terms, through AND groups, intersected; under - or OR it picks none", async () => {
    const picks = async (q: string) => {
      const r = turnPicks((await resolve(s, q)).root);
      return r && { ids: [...r.ids].sort(), from: r.from };
    };
    assert.deepEqual(await picks("sql:turns"), { ids: ["p1", "p2"], from: ["sql:turns"] });
    assert.deepEqual(await picks("(sql:turns)"), { ids: ["p1", "p2"], from: ["sql:turns"] });
    assert.deepEqual(await picks("agent:x sql:turns sql:codex"), { ids: ["p1", "p2"], from: ["sql:turns"] });
    // A top-level view joins the AND, so the sql: in it picks too.
    assert.deepEqual(await picks("view:picks"), { ids: ["p1", "p2"], from: ["sql:turns"] });
    // Several intersect, and each names itself once.
    assert.deepEqual(await picks("sql:turns sql:more-turns sql:turns"), { ids: ["p2"], from: ["sql:turns", "sql:more-turns"] });
    // An AND group inside the AND is the same AND.
    assert.deepEqual(await picks("agent:x (sql:turns id:a)"), { ids: ["p1", "p2"], from: ["sql:turns"] });
    for (const q of ["-sql:turns", "sql:turns OR id:b", "view:turns-or-b", "agent:x (sql:turns OR id:a)", "sql:codex", "agent:x"]) assert.equal(await picks(q), undefined, q);
    assert.equal(turnPicks(undefined), undefined);
  });

  test("a view may hold sql:, the same sql: twice runs once, and a loop through it is still refused", async () => {
    reads = 0;
    const q = await resolve(counted, "tool:Bash view:codex-or-b");
    assert.equal(printWhere(q), "tool:Bash (sql:codex OR id:b)");
    // The ids point at the view the query names.
    const inner = q.root?.t === "and" && q.root.items[1]?.t === "or" ? q.root.items[1].items[0] : undefined;
    assert.equal(ids(inner).at, 10);
    reads = 0;
    assert.equal(await printed(counted, "sql:codex OR view:codex-or-b"), "sql:codex OR (sql:codex OR id:b)");
    assert.equal(reads, 1);
    await assert.rejects(resolve(s, "view:la"), (e: unknown) => e instanceof QueryError && e.reason === "ref_cycle" && e.message === "views form a loop: view:la -> view:lb -> view:la");
  });

  test("a view with no sql: reads no saved query", async () => {
    const views = await store({ plain: "agent:codex" });
    const viewsOnly: RefSource = { listViews: () => views.listViews(), listSavedQueries: async () => assert.fail("read the saved queries") };
    assert.equal(await printed(viewsOnly, "view:plain"), "agent:codex");
  });

  test("a sql: query that gives no session ids is refused with the next step", async () => {
    const refused = async (q: string, reason: string, at: number, message: RegExp, next: RegExp) =>
      assert.rejects(resolve(s, q), (e: unknown) => {
        assert.ok(e instanceof QueryError, String(e));
        assert.equal(e.reason, reason, q);
        assert.equal(e.offset, at, q);
        assert.match(e.message, message, q);
        assert.ok(e.next.some((n) => next.test(n)), `${q}: ${e.next.join("; ")}`);
        return true;
      });
    await refused("agent:x sql:nope", "unknown_query", 8, /^no saved query named "nope"\. Saved queries: broken, by-agent, codex, dupes, many, more-turns, no-id, none, null-turns, turns, turns-only, writes\.$/, /^coding\.sh sql --saved/);
    // Inside a view, the error points at the view.
    await refused("tool:Bash view:holds-nope", "unknown_query", 10, /"nope"/, /^coding\.sh sql --saved/);
    await refused("sql:by-agent", "query_params", 0, /^sql:by-agent takes parameters \(:agent\), and a --where can't give them values$/, /coding\.sh sql --save/);
    await refused("sql:no-id", "no_session_id", 0, /^sql:no-id returns no session_id column; its columns are id, agent$/, /AS session_id/);
    // Turns alone are not enough: the next step says to return session_id beside them.
    await refused("sql:turns-only", "no_session_id", 0, /^sql:turns-only returns no session_id column; its columns are prompt_event_id$/, /return session_id beside prompt_event_id/);
    await refused("sql:many", "too_many_rows", 0, /^sql:many returns more than 50,000 rows/, /narrow the query/);
    await refused("sql:broken", "sql_error", 0, /^sql:broken: SQLite: .*no_such_table/, /coding\.sh sql --run broken/);
    await refused("sql:writes", "read_only", 0, /^sql:writes is not one read-only query/, /coding\.sh sql --save writes/);
  });

  test("a store with no SQLite index file refuses sql: as unsupported_store", async () => {
    const unsupported = (e: unknown) => e instanceof QueryUnsupported && e.reason === "unsupported_store";
    // A plugin store keeps no saved queries; the memory store and an in-memory SQLite store have no file to run them on.
    await assert.rejects(resolve({}, "sql:codex"), (e: unknown) => unsupported(e) && /saved queries need the local index/.test((e as Error).message));
    await assert.rejects(resolve(new MemoryIndexStore(), "sql:codex"), (e: unknown) => unsupported(e) && /needs the SQLite index file; this store is memory/.test((e as Error).message));
    const mem = await SqliteIndexStore.open(":memory:");
    try {
      await assert.rejects(resolve(mem, "sql:codex"), unsupported);
    } finally {
      await mem.close();
    }
  });
});
