// The --where language: parser (table-driven, errors with offsets, round trip, fuzz),
// and the same ids from compiled SQL (SQLite) and the scan fallback (memory store).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { IndexStore, Score } from "../../src/core/types.ts";
import { compileWhere } from "../../src/query/compile.ts";
import { leafMatches, matchesEvent, matchesSession } from "../../src/query/match.ts";
import { facetCounts, findEvents, findSessions, searchWhere, sessionMatcher } from "../../src/query/run.ts";
import { FACET_KEYS, fullFilePath, hasRefs, keyDocs, needsScores, parseWhere, printWhere, QueryError, QueryUnsupported, scopesSubagents, splitTurnTerms, withoutKey, type Node } from "../../src/query/where.ts";
import { searchTerms } from "../../src/store/common.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { loadSqlite, SqliteIndexStore } from "../../src/store/sqlite.ts";
import { event, session, T0 } from "./_seed.ts";
import { fixture, QUERIES, REPO_NAMES, repoNameSessions } from "./_where-fixture.ts";

const NOW = T0 + 3 * 86_400_000;
const p = (q: string) => parseWhere(q, { now: NOW });

describe("parseWhere", () => {
  const ok: [string, string][] = [
    ["agent:codex", "agent:codex"],
    ["agent:codex,claude-code", "agent:codex,claude-code"],
    ["  agent:codex   model:gpt-5*  ", "agent:codex model:gpt-5*"],
    ["cost>0.5 duration>=10m turns:5..20", "cost>0.5 duration>=10m turns:5..20"],
    ["-flag:compaction", "-flag:compaction"],
    ["agent:codex OR agent:claude-code", "agent:codex OR agent:claude-code"],
    ["(tool:Bash OR tool:Edit) ok:false", "(tool:Bash OR tool:Edit) ok:false"],
    ["-(agent:codex model:x)", "-(agent:codex model:x)"],
    ['title:"fix the build"', 'title:"fix the build"'],
    ['migration "rm -rf"', 'migration "rm -rf"'],
    ["has:tests is:root", "has:tests is:root"],
    ["sort:-cost limit:5 agent:codex", "agent:codex sort:-cost limit:5"],
    ["(a OR b) sort:cost", "(a OR b) sort:cost"],
    ['"agent:codex"', '"agent:codex"'],
    ["skill:pdf flag:skill:pdf", "skill:pdf flag:skill:pdf"],
    ["tokens>1M tokens.in<100k", "tokens>1M tokens.in<100k"],
    ["since:7d until:2026-11-02", "since:7d until:2026-11-02"],
  ];
  for (const [q, norm] of ok) {
    test(`parses ${q}`, () => {
      const ast = p(q);
      assert.equal(printWhere(ast), norm);
      // Round trip: the normalized string parses to the same tree.
      assert.deepEqual(stripAt(p(printWhere(ast))), stripAt(ast));
    });
  }

  test("resolves values for the key's type", () => {
    const q = p("cost>$0.5 duration>10m tokens>1.5k since:2d ok:false turns:3..7");
    const items = (q.root as { items: { values: { n?: number; lo?: number; hi?: number }[] }[] }).items;
    assert.deepEqual(items.map((i) => i.values[0]!.n ?? [i.values[0]!.lo, i.values[0]!.hi]), [0.5, 600_000, 1500, NOW - 2 * 86_400_000, 0, [3, 7]]);
  });

  test("adjacent words are one text clause", () => {
    assert.deepEqual((p("fix the build").root as { words: string[] }).words, ["fix", "the", "build"]);
  });

  const bad: [string, string, number][] = [
    ["agnet:codex", "unknown_key", 0],
    ["agent:codex modle:x", "unknown_key", 12],
    ["cost>abc", "bad_value", 5],
    ["duration>10", "bad_value", 9],
    ["agent>codex", "bad_value", 6],
    ["turns:9..2", "bad_value", 6],
    ["(agent:codex", "unbalanced_parens", 12],
    ["agent:codex)", "unbalanced_parens", 11],
    ['title:"open', "unterminated_quote", 6],
    ["OR agent:codex", "dangling_or", 0],
    ["agent:codex OR", "dangling_or", 12],
    ["has:nope", "bad_value", 4],
    ["sort:title", "bad_value", 5],
    ["(sort:cost)", "bad_directive", 1],
    ["limit:0", "bad_value", 6],
    ["ok:maybe", "bad_value", 3],
    ["agent:", "bad_value", 6],
    ["()", "empty_group", 0],
    ["tests.failed=0", "bad_operator", 12],
    ["agent:codex cost!=1", "bad_operator", 16],
    ["agent==codex", "bad_operator", 5],
    ["limit=5", "bad_operator", 5],
  ];
  for (const [q, reason, offset] of bad) {
    test(`rejects ${q}`, () => {
      assert.throws(() => p(q), (e: unknown) => e instanceof QueryError && e.reason === reason && e.offset === offset);
    });
  }

  test("an unknown key suggests the closest one", () => {
    assert.throws(() => p("modle:x"), (e: QueryError) => e.next.some((n) => n.includes("model:")));
    assert.throws(() => p("https://example.com"), (e: QueryError) => e.next.some((n) => n.includes("quote it")));
  });

  test("a known key with = names the clause to write, and any other word with = is text", () => {
    assert.throws(() => p("tests.failed=0 tool.errors=0"), (e: QueryError) => e.next[0] === "write tests.failed:0");
    assert.throws(() => p("cost!=1"), (e: QueryError) => e.next[0] === "write -cost:1");
    assert.equal(p('"tests.failed=0"').root?.t, "text");
    assert.equal(p("a=b").root?.t, "text");
    assert.equal(p("x=1").root?.t, "text");
  });

  test("fuzz: random strings either parse and round-trip or throw QueryError", () => {
    const alphabet = ['a', 'g', 'e', 'n', 't', ':', ' ', '(', ')', '"', '-', ',', '*', '.', '>', '<', '=', 'O', 'R', '0', '5', 'm', 'c', 'o', 's', '\\', 'x'];
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 3000; i++) {
      let q = "";
      const len = Math.floor(rnd() * 24);
      for (let j = 0; j < len; j++) q += alphabet[Math.floor(rnd() * alphabet.length)];
      // Real keys mixed in so some clauses parse.
      if (rnd() < 0.5) q = `${["agent:", "cost>", "tool:", "-flag:", "("][Math.floor(rnd() * 5)]}${q}`;
      try {
        const ast = p(q);
        let again;
        try {
          again = p(printWhere(ast));
        } catch (e) {
          throw new Error(`${JSON.stringify(q)} printed as ${JSON.stringify(printWhere(ast))}: ${(e as Error).message}`);
        }
        assert.deepEqual(stripAt(again), stripAt(ast), `round trip of ${JSON.stringify(q)} via ${JSON.stringify(printWhere(ast))}`);
      } catch (e) {
        if (e instanceof assert.AssertionError) throw e;
        if (!(e instanceof QueryError)) throw new Error(`${JSON.stringify(q)} threw ${(e as Error).stack}`);
        assert.ok(e.offset >= 0 && e.offset <= q.length, `offset ${e.offset} in ${JSON.stringify(q)}`);
      }
    }
  });

  test("scopesSubagents: id:, parent: and is:root/child decide whether subagents are in", () => {
    const yes = ["id:abc:sub:a1", "agent:codex id:x", "id:x OR agent:codex", "parent:s1", "is:child", "is:root", "-is:root", "-(-id:x)"];
    const no = ["agent:codex", "-id:x", "-parent:s1", "is:flagged", "title:id", '"id:x"', "sort:-cost"];
    for (const q of yes) assert.equal(scopesSubagents(p(q).root), true, q);
    for (const q of no) assert.equal(scopesSubagents(p(q).root), false, q);
  });

  test("splitTurnTerms: score terms go to the turns, and narrow the sessions unless negated", () => {
    const split = (q: string) => {
      const r = splitTurnTerms(p(q).root);
      return { session: r.session && printWhere({ root: r.session }), turn: r.turn && printWhere({ root: r.turn }) };
    };
    assert.deepEqual(split("agent:codex"), { session: "agent:codex", turn: undefined });
    assert.deepEqual(split("score.outcome:stuck"), { session: "score.outcome:stuck", turn: "score.outcome:stuck" });
    assert.deepEqual(split("agent:codex -score.outcome:stuck"), { session: "agent:codex", turn: "-score.outcome:stuck" });
    assert.deepEqual(split("score.a:x OR score.b@human:y"), { session: "score.a:x OR score.b@human:y", turn: "score.a:x OR score.b@human:y" });
    assert.deepEqual(split("has:score.outcome is:flagged -score.outcome:done"), { session: "has:score.outcome is:flagged", turn: "has:score.outcome -score.outcome:done" });
    assert.deepEqual(splitTurnTerms(undefined), {});
    // A score clause and another key in one OR or - group: the error points at the group.
    for (const [q, at] of [["agent:codex (score.a:x OR agent:claude-code)", 13], ["score.a:x OR agent:codex", 0], ["-(score.a:x agent:codex)", 2]] as const) {
      assert.throws(() => splitTurnTerms(p(q).root), (e: unknown) => e instanceof QueryError && e.offset === at && /cannot share an `OR` or `-` group/.test(e.message), q);
    }
  });

  test("every key has a doc and an example that parses", () => {
    for (const k of keyDocs()) {
      assert.ok(k.doc.length > 3, k.name);
      p(k.example);
    }
  });

  test("view:<name> is a ref to a saved view, alone or beside other terms", () => {
    assert.deepEqual(p("view:red-tests"), { root: { t: "ref", kind: "view", name: "red-tests", at: 0 } });
    const joined = p("view:red-tests since:7d tool:Bash");
    assert.equal(joined.root?.t, "and");
    assert.deepEqual((joined.root as Extract<Node, { t: "and" }>).items.map((n) => n.t), ["ref", "cmp", "cmp"]);
    for (const q of ["view:red-tests since:7d tool:Bash", "-(view:a OR agent:codex)", "agent:codex view:v1.2_x sort:-cost"]) assert.equal(printWhere(p(q)), q);
    assert.equal(hasRefs(joined.root), true);
    assert.equal(hasRefs(p("-(agent:codex OR view:a)").root), true);
    assert.equal(hasRefs(p("agent:codex -tool:Bash").root), false);
  });

  test("view: takes ':' and one view name; a config file's query refuses it", () => {
    for (const [q, reason, at] of [["view:a/b", "bad_value", 5], ["view:", "bad_value", 5], ["view:a,b", "bad_value", 5], ["view:a*", "bad_value", 5], ["view>a", "bad_operator", 0], [`view:${"x".repeat(65)}`, "bad_value", 5]] as const) {
      assert.throws(() => p(q), (e: unknown) => e instanceof QueryError && e.reason === reason && e.offset === at, q);
    }
    assert.throws(() => p("view:a/b"), (e: unknown) => e instanceof QueryError && e.next.includes("coding.sh views list shows the saved views"));
    assert.throws(() => parseWhere("agent:codex view:red", { refs: false }), (e: unknown) => e instanceof QueryError && e.reason === "ref_not_allowed" && e.offset === 12 && /a saved view can't be used here/.test(e.message));
    assert.equal(printWhere(parseWhere("agent:codex", { refs: false })), "agent:codex");
  });

  test("sql:<name> is a ref to a saved SQL query, alone or beside other terms and views", () => {
    assert.deepEqual(p("sql:slow-tool-loops"), { root: { t: "ref", kind: "sql", name: "slow-tool-loops", at: 0 } });
    const joined = p("sql:slow since:7d -(view:a OR sql:b)");
    assert.deepEqual((joined.root as Extract<Node, { t: "and" }>).items.map((n) => (n.t === "ref" ? `${n.kind}:${n.name}` : n.t)), ["sql:slow", "cmp", "not"]);
    for (const q of ["sql:slow since:7d tool:Bash", "-(sql:a OR agent:codex)", "agent:codex sql:v1.2_x view:red sort:-cost"]) assert.equal(printWhere(p(q)), q);
    assert.equal(hasRefs(joined.root), true);
    assert.equal(hasRefs(p("-(agent:codex OR sql:a)").root), true);
  });

  test("sql: takes ':' and one saved query name; a config file's query refuses it", () => {
    for (const [q, reason, at] of [["sql:a/b", "bad_value", 4], ["sql:", "bad_value", 4], ["sql:a,b", "bad_value", 4], ["sql:a*", "bad_value", 4], ["sql>a", "bad_operator", 0], [`sql:${"x".repeat(65)}`, "bad_value", 4]] as const) {
      assert.throws(() => p(q), (e: unknown) => e instanceof QueryError && e.reason === reason && e.offset === at, q);
    }
    assert.throws(() => p("sql:a/b"), (e: unknown) => e instanceof QueryError && e.next.includes("coding.sh sql --saved lists the saved queries"));
    assert.throws(() => parseWhere("agent:codex sql:slow", { refs: false }), (e: unknown) => e instanceof QueryError && e.reason === "ref_not_allowed" && e.offset === 12 && /a saved SQL query can't be used here/.test(e.message));
  });

  test("the compiler and the matcher refuse a view: that was not resolved", () => {
    const unresolved = (e: unknown) => e instanceof QueryUnsupported && /^view:red was not resolved to its query/.test(e.message);
    for (const q of ["view:red", "agent:codex view:red", "-(tool:Bash OR view:red)"]) {
      assert.throws(() => compileWhere(p(q).root!, "session"), unresolved, q);
      assert.throws(() => compileWhere(p(q).root!, "event"), unresolved, q);
    }
    const s = session("s1", { agent: "codex" });
    const e = event("s1", 1);
    assert.throws(() => matchesSession(p("view:red").root, s, () => [e]), unresolved);
    assert.throws(() => matchesSession(p("agent:codex view:red").root, s, () => [e]), unresolved);
    assert.throws(() => matchesEvent(p("view:red").root, e, s), unresolved);
    assert.throws(() => leafMatches({ t: "ref", kind: "view", name: "red", at: 0 }, s), unresolved);
    const sql = (e: unknown) => e instanceof QueryUnsupported && /^sql:slow was not resolved to its query/.test(e.message);
    assert.throws(() => compileWhere(p("agent:codex -sql:slow").root!, "session"), sql);
    assert.throws(() => compileWhere(p("sql:slow").root!, "event"), sql);
    assert.throws(() => matchesSession(p("agent:codex sql:slow").root, s, () => [e]), sql);
    assert.throws(() => matchesEvent(p("sql:slow").root, e, s), sql);
  });
});

describe("compileWhere", () => {
  test("values are bound parameters, never part of the SQL", () => {
    const evil = [`x' OR 1=1 --`, `"; DROP TABLE sessions; --`, `%_\\`, `') UNION SELECT * FROM kv --`, "a\u0000b"];
    const shapes = new Set<string>();
    for (const v of evil) {
      const qt = (x: string) => `"${x.replace(/[\\"*]/g, (ch) => `\\${ch}`)}"`;
      const q = p(`agent:${qt(v)} title:${qt(v)} tool:${qt(v)} ${qt(v + " word")}`);
      const c = compileWhere(q.root!, "session");
      for (const piece of ["DROP", "UNION", "1=1", "\u0000"]) assert.ok(!c.sql.includes(piece), c.sql);
      shapes.add(c.sql);
      assert.ok(c.params.includes(v));
    }
    assert.equal(shapes.size, 1, "every value compiles to the same statement");
  });
});

// ------------------------------------------------------------ SQL vs scan (QUERIES: _where-fixture.ts)

describe("repo names", () => {
  for (const [name, st] of [["sqlite", () => SqliteIndexStore.open(":memory:")], ["scan", async () => new MemoryIndexStore()]] as const) {
    test(`name the macOS temp dir tmp, not T (${name})`, async () => {
      const index: IndexStore = await st();
      for (const x of repoNameSessions()) await index.upsertSession(x);
      const facet = (await facetCounts(index, p(""), ["repo"])).repo!.map((f): [string, number] => [f.value, f.count]).sort();
      assert.deepEqual(facet, REPO_NAMES);
      const ids = async (q: string) => (await findSessions(index, p(q), {})).sessions.map((s) => s.id).sort();
      assert.deepEqual(await ids("repo:tmp"), ["linux-tmp", "mac-private-tmp", "mac-tmp"]);
      assert.deepEqual(await ids("repo:T"), ["win-t"], "a repo named T keeps its name");
    });
  }
});

describe("SQL and the scan fallback agree", () => {
  let sqlite: SqliteIndexStore;
  let memory: MemoryIndexStore;
  before(async () => {
    const { sessions, events } = fixture();
    sqlite = await SqliteIndexStore.open(":memory:");
    memory = new MemoryIndexStore();
    for (const st of [sqlite, memory] as IndexStore[]) {
      await st.putEvents(events);
      for (const s of sessions) await st.upsertSession(s);
    }
  });

  const ids = async (st: IndexStore, q: string, filter = {}) => {
    const parsed = p(q);
    return (await findSessions(st, parsed, { filter, ...(parsed.limit ? { limit: parsed.limit } : {}) })).sessions.map((s) => s.id);
  };

  for (const q of QUERIES) {
    test(q, async () => {
      const a = await ids(sqlite, q);
      const b = await ids(memory, q);
      assert.deepEqual(a, b, `sqlite ${JSON.stringify(a)} vs scan ${JSON.stringify(b)}`);
    });
  }

  test("the fixture exercises both sides: some queries match none, most match some", async () => {
    let empty = 0;
    let all = 0;
    for (const q of QUERIES) {
      const n = (await ids(sqlite, q)).length;
      if (n === 0) empty++;
      if (n === 5) all++;
    }
    assert.ok(empty <= 4, `${empty} queries match nothing`);
    assert.ok(all <= 8, `${all} queries match everything`);
  });

  test("user:, env: and release: read the session's start event, beside other event keys", async () => {
    const want: [string, string[]][] = [
      ["user:u1", ["s1"]],
      ["-user:u1", ["s5", "s4", "s3", "s2"]],
      // The SDKs' trace({userId}) records payload.userId on the start event.
      ["user:u3", ["s3"]],
      ["user:u1,u3", ["s3", "s1"]],
      ["-user:u3", ["s5", "s4", "s2", "s1"]],
      // The start event and the Bash call are two events of s1: both match.
      ["user:u1 tool:Bash", ["s1"]],
      ["user:u1 tool:Bash ok:false", ["s1"]],
      ["user:u2 tool:Bash", []],
      ["-(user:u1 tool:Edit)", ["s5", "s4", "s3", "s2"]],
      ["env:staging kind:error", ["s2"]],
      ["release:1.4.0", ["s1"]],
      ["release:*", ["s1"]],
    ];
    for (const [q, expected] of want) {
      assert.deepEqual(await ids(sqlite, q), expected, `sqlite ${q}`);
      assert.deepEqual(await ids(memory, q), expected, `scan ${q}`);
    }
  });

  test("is:flagged leaves out tags and the notes compaction, step-retried and resumed", async () => {
    // s3's only flag is resumed and s4 has only tags; s2 has compaction beside unapproved-action.
    for (const st of [sqlite, memory]) {
      assert.deepEqual(await ids(st, "is:flagged"), ["s5", "s2", "s1"]);
      assert.deepEqual(await ids(st, "-is:flagged"), ["s4", "s3"]);
    }
  });

  test("spot checks", async () => {
    assert.deepEqual(await ids(sqlite, "tool:Bash ok:false"), ["s4", "s1"]);
    assert.deepEqual(await ids(sqlite, "-tool:Bash"), ["s5", "s2"]);
    assert.deepEqual(await ids(sqlite, "repo:proj"), ["s3"]);
    assert.deepEqual(await ids(sqlite, "sort:-cost"), ["s1", "s2", "s5", "s4", "s3"]);
    assert.deepEqual(await ids(sqlite, "migration"), ["s3", "s1"]);
    assert.deepEqual(await ids(sqlite, 'title:"50%"'), ["s3"]);
    // Cache breaks are queryable and sortable (AE-8): s1 lost 30k ($0.14), s4 lost 5k (unpriced).
    assert.deepEqual(await ids(sqlite, "cache.breaks>0 sort:-cache.lost"), ["s1", "s4"]);
    assert.deepEqual(await ids(sqlite, "cache.cost>0.1"), ["s1"]);
  });

  test("the base filter applies with the query", async () => {
    assert.deepEqual(await ids(sqlite, "agent:codex", { parentSessionId: null }), ["s1"]);
    assert.deepEqual(await ids(memory, "agent:codex", { parentSessionId: null }), ["s1"]);
  });

  test("facets agree and leave out the key's own clause", async () => {
    for (const q of ["", "agent:codex", "agent:codex cost>0.1", "tool:Bash", "is:root"]) {
      for (const key of FACET_KEYS) {
        const a = await facetCounts(sqlite, p(q), [key]);
        const b = await facetCounts(memory, p(q), [key]);
        assert.deepEqual(a, b, `${key} over ${JSON.stringify(q)}`);
      }
    }
    const f = await facetCounts(sqlite, p("agent:codex"), ["agent", "skill", "tool"]);
    assert.deepEqual(f.agent, [{ value: "claude-code", count: 2 }, { value: "codex", count: 2 }, { value: "gemini", count: 1 }]);
    assert.deepEqual(f.skill, [{ value: "docx", count: 1 }, { value: "pdf", count: 1 }]);
    assert.deepEqual(f.tool, [{ value: "Bash", count: 2 }, { value: "Edit", count: 1 }, { value: "Grep", count: 1 }]);
    assert.deepEqual(stripAt(withoutKey(p("agent:codex cost>1"), "agent").root), stripAt(p("cost>1").root));
  });

  test("search --where filters hits at event level", async () => {
    for (const [text, q, want] of [
      ["migration", "agent:codex", ["s1-e1"]],
      ["deploy", "kind:tool.start", ["s2-e2"]],
      ["migration", "-agent:codex", ["s3-e1"]],
    ] as [string, string, string[]][]) {
      const a = (await searchWhere(sqlite, text, p(q))).map((h) => h.event.id).sort();
      const b = (await searchWhere(memory, text, p(q))).map((h) => h.event.id).sort();
      assert.deepEqual(a, want, `${text} where ${q}`);
      assert.deepEqual(b, want, `${text} where ${q} (scan)`);
    }
  });

  test("a store without an event index refuses event keys and text with a clear error", async () => {
    const pg = Object.assign(Object.create(memory) as IndexStore, { kind: "postgres" });
    assert.throws(() => sessionMatcher(pg, p("tool:Bash").root), (e: unknown) => e instanceof QueryUnsupported && /postgres store answers --where with session keys only/.test(e.message));
    assert.throws(() => sessionMatcher(pg, p("migration").root), QueryUnsupported);
    // file: and file.read: too, never an empty answer, and the message names them among the event keys.
    for (const q of ["file:a.ts", "-file:a.ts", "file.read:a.ts"]) {
      assert.throws(() => sessionMatcher(pg, p(q).root), (e: unknown) => e instanceof QueryUnsupported && /event keys \([^)]*\bfile, file\.read\)/.test(e.message), q);
      await assert.rejects(() => findSessions(pg, p(q)), QueryUnsupported, q);
    }
    // Session keys still work there.
    assert.deepEqual((await findSessions(pg, p("agent:codex"))).sessions.map((s) => s.id), ["s4", "s1"]);
  });
});

describe("user: reads both start-event fields, on every start event of a session", () => {
  // Both fields on one start event (an OTel user and an SDK user id), a user id that is not text,
  // an SDK conversation with one start event per trace() turn, an empty start event, and none.
  const sessions = ["both", "number", "turns", "empty", "none"].map((id, k) => session(id, { startedAt: T0 + k * 60_000 }));
  const start = (sid: string, n: number, payload: Record<string, unknown>) => event(sid, n, { kind: "session.start", payload });
  const events = [start("both", 0, { user: "alice", userId: "bob" }), start("number", 0, { userId: 17 }), start("turns", 0, { userId: "dave" }), start("turns", 5, { userId: "erin" }), start("empty", 0, {}), event("none", 1)];
  const want: [string, string[]][] = [
    ["user:alice", ["both"]],
    ["user:bob", ["both"]],
    ["user:alice,bob", ["both"]],
    ["-user:bob", ["none", "empty", "turns", "number"]],
    ["user:17", []],
    ["-user:17", ["none", "empty", "turns", "number", "both"]],
    ["user:dave", ["turns"]],
    ["user:erin", ["turns"]],
    ["-user:dave", ["none", "empty", "number", "both"]],
    ["user:*", ["turns", "both"]],
    ["-user:*", ["none", "empty", "number"]],
  ];

  test("SQL and the scan return the same sessions and events", async () => {
    const sqlite = await SqliteIndexStore.open(":memory:");
    const memory = new MemoryIndexStore();
    try {
      for (const st of [sqlite, memory] as IndexStore[]) {
        await st.putEvents(events);
        for (const s of sessions) await st.upsertSession(s);
      }
      const ids = async (st: IndexStore, q: string) => (await findSessions(st, p(q), {})).sessions.map((s) => s.id);
      // Sorted: these start events share a time, and the two stores order equal times differently.
      const eventIds = async (st: IndexStore, q: string) => (await findEvents(st, p(q), { limit: 100 })).items.map((e) => e.id).sort();
      for (const [q, expected] of want) {
        assert.deepEqual(await ids(sqlite, q), expected, `sqlite ${q}`);
        assert.deepEqual(await ids(memory, q), expected, `scan ${q}`);
        assert.deepEqual(await eventIds(sqlite, q), await eventIds(memory, q), `events ${q}`);
      }
    } finally {
      await sqlite.close();
    }
  });
});

describe("event results and indexed keys (V-2, V-6)", () => {
  let sqlite: SqliteIndexStore;
  let memory: MemoryIndexStore;
  let dir: string;
  before(async () => {
    const { sessions, events } = fixture();
    dir = mkdtempSync(join(tmpdir(), "csh-where-"));
    sqlite = await SqliteIndexStore.open(join(dir, "index.db"));
    memory = new MemoryIndexStore();
    for (const st of [sqlite, memory] as IndexStore[]) {
      await st.putEvents(events);
      for (const s of sessions) await st.upsertSession(s);
    }
  });
  after(async () => {
    await sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const EVENT_QUERIES = ["", "tool:Bash", "tool:Bash ok:false", "-tool:Bash", "ok:false", "kind:tool.end", "mcp:github", "-mcp:github", "error:enoent", "event.duration>1s", "agent:codex", "agent:codex kind:tool.end", "tool:Bash OR kind:llm.call", "migration", "repo:demo tool:Edit,Grep", "cost>1", "is:child", "user:u3", "user:u1,u3", "-user:u3", "user:u3 OR tool:Bash"];

  const all = async (st: IndexStore, q: string, limit: number) => {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const page = await findEvents(st, p(q), { limit, ...(cursor ? { cursor } : {}) });
      ids.push(...page.items.map((e) => e.id));
      if (!page.next) return ids;
      cursor = page.next;
    }
    throw new Error("cursor never ended");
  };

  for (const q of EVENT_QUERIES) {
    test(`events ${JSON.stringify(q)}: SQL equals the scan, one page or many`, async () => {
      const want = await all(memory, q, 100);
      assert.deepEqual(await all(sqlite, q, 100), want);
      assert.deepEqual(await all(sqlite, q, 2), want, "paged by 2");
      assert.deepEqual(await all(memory, q, 2), want, "scan paged by 2");
      const first = await findEvents(sqlite, p(q), { limit: 2, countUpTo: 3 });
      assert.equal(first.total, Math.min(want.length, 3));
      assert.equal(first.totalCapped, want.length > 3 ? true : undefined);
    });
  }

  test("events spot checks: newest first, session keys apply to the event's session", async () => {
    assert.deepEqual(await all(sqlite, "tool:Bash ok:false", 50), ["s1-e3", "s4-e1"]);
    assert.deepEqual(await all(sqlite, "mcp:github", 50), ["s2-e2"]);
    assert.deepEqual(await all(sqlite, "agent:gemini", 50), []);
  });

  test("a bad cursor is a RangeError", async () => {
    await assert.rejects(findEvents(sqlite, p(""), { cursor: "nope" }), RangeError);
    await assert.rejects(findEvents(memory, p(""), { cursor: "nope" }), RangeError);
  });

  test("facet values filter by a typed prefix, case-insensitive", async () => {
    for (const [key, prefix, want] of [["tool", "b", ["Bash"]], ["tool", "MCP__", ["mcp__github__search"]], ["agent", "c", ["claude-code", "codex"]], ["mcp", "x", []], ["tool", "%", []], ["tool", "_", []]] as [string, string, string[]][]) {
      for (const st of [sqlite, memory]) {
        const got = (await facetCounts(st, p(""), [key], { prefix }))[key]!.map((f) => f.value).sort();
        assert.deepEqual(got, want, `${st.kind} ${key} ${prefix}`);
      }
    }
  });

  test("the indexed event keys never scan the events table", async () => {
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(join(dir, "index.db"), { readOnly: true });
    // The file keys call the function the store defines on its own connection (store/sqlite.ts).
    db.function("coding_sh_file_path", { deterministic: true }, (path, cwd) => fullFilePath(path, cwd) ?? null);
    try {
      for (const q of ["tool:Bash", "tool:Bash ok:false", "ok:false", "kind:tool.end", "mcp:github", "tool:Bash agent:codex", "-tool:Bash", "file:app.ts", "file:src/*.ts", "file:app.ts tool:Edit", "file.read:package.json", "-file:app.ts"]) {
        const c = compileWhere(parseWhere(q).root!, "session");
        const e = compileWhere(parseWhere(q).root!, "event");
        const plans = {
          session: `SELECT s.id FROM sessions s WHERE ${c.sql} ORDER BY s.started_at DESC LIMIT 50`,
          // The inner page query of queryEvents; a negated clause may walk events_ts newest first.
          ...(q.startsWith("-") ? {} : { event: `SELECT e.rowid FROM events e JOIN sessions s ON s.id = e.session_id WHERE ${e.sql} ORDER BY e.ts DESC, e.rowid DESC LIMIT 51` }),
        };
        for (const [level, sql] of Object.entries(plans)) {
          const params = level === "session" ? c.params : e.params;
          const detail = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail);
          assert.ok(!detail.some((d) => /^SCAN e\b/.test(d)), `${q} at ${level} level scans events: ${detail.join(" | ")}`);
        }
      }
    } finally {
      db.close();
    }
  });

  // EZ-5: with no other clause these read every event (`SCAN e`: 43 s and 46 s on 1.75M events) until
  // index schema v11 added events_duration and events.error with events_error.
  const ALONE: [string, string][] = [
    ["event.duration>60s", "events_duration"],
    ["event.duration>30s", "events_duration"],
    ["event.duration:1s..2s", "events_duration"],
    ["-event.duration>30s", "events_duration"],
    ["error:*timeout*", "events_error"],
    ["error:enoent", "events_error"],
    ["error:enoent,denied", "events_error"],
    ["-error:enoent", "events_error"],
  ];

  test("sessions by event.duration or error alone read an index, never the events table", async () => {
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(join(dir, "index.db"), { readOnly: true });
    try {
      for (const [q, index] of ALONE) {
        const c = compileWhere(parseWhere(q).root!, "session");
        // The statement querySessions runs.
        const detail = (db.prepare(`EXPLAIN QUERY PLAN SELECT s.* FROM sessions s WHERE ${c.sql} ORDER BY s.started_at DESC, s.id LIMIT 50 OFFSET 0`).all(...c.params) as { detail: string }[]).map((r) => r.detail);
        assert.ok(!detail.some((d) => /^SCAN e\b/.test(d)), `${q} scans events: ${detail.join(" | ")}`);
        assert.ok(detail.some((d) => d.startsWith(`SEARCH e USING COVERING INDEX ${index} `)), `${q} is not answered from ${index}: ${detail.join(" | ")}`);
      }
    } finally {
      db.close();
    }
  });

  for (const [q] of ALONE) {
    test(`sessions ${q}: SQL equals the scan`, async () => {
      const ids = async (st: IndexStore) => (await findSessions(st, p(q), {})).sessions.map((s) => s.id);
      assert.deepEqual(await ids(sqlite), await ids(memory));
    });
  }

  test("the fixture has sessions for the alone filters to find and to leave out", async () => {
    const ids = async (q: string) => (await findSessions(sqlite, p(q), {})).sessions.map((s) => s.id).sort();
    assert.deepEqual(await ids("event.duration>30s"), ["s1"]);
    assert.deepEqual(await ids("error:enoent,denied"), ["s1", "s4"]);
    assert.deepEqual(await ids("-error:enoent"), ["s2", "s3", "s4", "s5"]);
    assert.deepEqual(await ids("error:*timeout*"), []);
  });
});

describe("query compiler and matcher regressions", () => {
  let sqlite: SqliteIndexStore;
  let memory: MemoryIndexStore;

  before(async () => {
    sqlite = await SqliteIndexStore.open(":memory:");
    memory = new MemoryIndexStore();
    const sessions = [
      // Multi-event session: Bash succeeds, Edit fails (no host).
      session("r1", { agent: "codex", model: "gpt-5", startedAt: T0, flags: ["skill:pdf", "SKILL:UPPER", "skill:", "hook:plugin:terse", "HOOK:settings"] }),
      // Hosted session (host set): Bash fails.
      session("r2", { agent: "claude-code", host: "t3code", model: "claude-sonnet", startedAt: T0 + 60_000, flags: ["skill:docx", "Skill:Mixed", "hook:settings"] }),
      // 0-event session with NULL host.
      session("r3", { agent: "gemini", startedAt: T0 + 120_000, flags: [] }),
    ];
    const events = [
      event("r1", 1, { agent: "codex", kind: "tool.end", payload: { tool: "Bash", ok: true }, ts: T0 + 1000 }),
      event("r1", 2, { agent: "codex", kind: "tool.end", payload: { tool: "Edit", ok: false }, ts: T0 + 2000 }),
      event("r2", 1, { agent: "claude-code", kind: "tool.end", payload: { tool: "Bash", ok: false }, ts: T0 + 61_000 }),
    ];
    for (const st of [sqlite, memory] as IndexStore[]) {
      await st.putEvents(events);
      for (const s of sessions) await st.upsertSession(s);
    }
  });

  after(async () => {
    await sqlite?.close();
  });

  const ids = async (st: IndexStore, q: string) => (await findSessions(st, p(q), {})).sessions.map((s) => s.id);

  test("negation laws hold for event clauses on SQLite and Memory", async () => {
    const cases: [string, string[]][] = [
      ["tool:Bash", ["r2", "r1"]],
      ["-tool:Bash", ["r3"]],
      ["-(-tool:Bash)", ["r2", "r1"]],
      ["tool:Bash -ok:true", ["r2"]],
      ["-(tool:Bash -ok:true)", ["r3", "r1"]],
      ["(-tool:Bash OR -ok:true)", ["r3", "r2"]],
      ["-(tool:Bash OR tool:Edit)", ["r3"]],
      ["-tool:Bash -tool:Edit", ["r3"]],
      ["-(tool:Bash ok:false)", ["r3", "r1"]],
      ["(tool:Bash -tool:Grep) tool:Edit", ["r1"]],
      ["tool:Bash -tool:Grep tool:Edit", []],
    ];
    for (const [q, want] of cases) {
      assert.deepEqual(await ids(sqlite, q), want, `sqlite ${q}`);
      assert.deepEqual(await ids(memory, q), want, `memory ${q}`);
    }
  });

  test("an ids clause (what sql:<name> resolves to) matches the same sessions and events on SQLite and Memory", async () => {
    const picked: Node = { t: "ids", ids: ["r1", "r3", "gone"], from: "sql:picked", at: 0 };
    const none: Node = { t: "ids", ids: [], from: "sql:none", at: 0 };
    const cases: [Node, string[]][] = [
      [picked, ["r3", "r1"]],
      [{ t: "not", item: picked }, ["r2"]],
      [{ t: "or", items: [picked, p("agent:claude-code").root!] }, ["r3", "r2", "r1"]],
      [{ t: "and", items: [picked, p("tool:Bash").root!] }, ["r1"]],
      [{ t: "and", items: [p("-tool:Bash").root!, { t: "not", item: picked }] }, []],
      [{ t: "or", items: [p("tool:Edit").root!, { t: "not", item: picked }] }, ["r2", "r1"]],
      [none, []],
      [{ t: "not", item: none }, ["r3", "r2", "r1"]],
    ];
    for (const [root, want] of cases) {
      const q = printWhere({ root });
      assert.deepEqual((await findSessions(sqlite, { root })).sessions.map((x) => x.id), want, `sqlite ${q}`);
      assert.deepEqual((await findSessions(memory, { root })).sessions.map((x) => x.id), want, `memory ${q}`);
    }
    // At event level it reads each event's session.
    for (const st of [sqlite, memory] as IndexStore[]) {
      const page = await findEvents(st, { root: { t: "and", items: [picked, p("tool:Bash").root!] } });
      assert.deepEqual(page.items.map((x) => x.sessionId), ["r1"], st.kind);
    }
    // It prints as the ref it came from, so a printed query reads it again.
    assert.equal(printWhere({ root: { t: "and", items: [p("agent:codex").root!, { t: "not", item: picked }] } }), "agent:codex -sql:picked");
    assert.equal(hasRefs(picked), false);
  });

  test("symbol-only and combining-mark text is rejected consistently across parser, SQLite and Memory", async () => {
    for (const raw of ['"#!"', "---", "🚀", "\u0301", '"\u0301"', "\uFF9E", "\uFF9F", "\u037A", "\uFE70"]) {
      assert.throws(() => p(raw), (e: unknown) => e instanceof QueryError && e.reason === "bad_value", raw);
    }
    assert.deepEqual(searchTerms("\u0301"), []);
    assert.deepEqual(searchTerms("\uFF9E\uFF9F"), []);
    assert.deepEqual(searchTerms("\u037A \uFE70"), []);
    const badText: Node = { t: "text", words: ["#!"], quoted: [true], at: 0 };
    const isBad = (e: unknown) => e instanceof QueryError && e.reason === "bad_value";
    assert.throws(() => compileWhere(badText, "session"), isBad);
    assert.throws(() => compileWhere(badText, "event"), isBad);
    assert.throws(() => leafMatches(badText, event("r1", 1)), isBad);
    assert.throws(() => matchesEvent(badText, event("r1", 1), undefined), isBad);
    assert.throws(() => matchesSession(badText, session("r1"), () => []), isBad);
    await assert.rejects(() => findSessions(sqlite, { root: badText }), isBad);
    await assert.rejects(() => findSessions(memory, { root: badText }), isBad);
    await assert.rejects(() => findEvents(sqlite, { root: badText }), isBad);
    await assert.rejects(() => findEvents(memory, { root: badText }), isBad);
    await assert.rejects(() => searchWhere(memory, "migration", { root: badText }), isBad);
  });

  test("agent: with NULL host does not match empty string and negates cleanly", async () => {
    const emptyAgent: Node = { t: "cmp", key: "agent", op: ":", values: [{ raw: "", quoted: true, kind: "eq" }], at: 0 };
    assert.deepEqual((await findSessions(sqlite, { root: emptyAgent })).sessions, []);
    assert.deepEqual((await findSessions(memory, { root: emptyAgent })).sessions, []);
    for (const [q, want] of [
      ["agent:t3code", ["r2"]],
      ["-agent:t3code", ["r3", "r1"]],
      ["-agent:codex", ["r3", "r2"]],
    ] as [string, string[]][]) {
      assert.deepEqual(await ids(sqlite, q), want, `sqlite ${q}`);
      assert.deepEqual(await ids(memory, q), want, `memory ${q}`);
    }
  });

  test("rejects trailing characters after closing quote on comparison operators", () => {
    for (const [q, offset] of [
      ['cost>"0.5"junk', 10],
      ['turns>="1"extra', 10],
      ['turns>=1"extra"', 7],
      ['duration<"5m"abc', 13],
      ['cost>="1""2"', 9],
    ] as [string, number][]) {
      assert.throws(() => p(q), (e: unknown) => e instanceof QueryError && e.reason === "bad_value" && e.offset === offset, q);
    }
  });

  test("prefixed flag facets match exact prefix case identically on SQLite and Memory", async () => {
    for (const key of ["skill", "hook"] as const) {
      const a = await facetCounts(sqlite, p(""), [key]);
      const b = await facetCounts(memory, p(""), [key]);
      assert.deepEqual(a, b, key);
    }
    assert.deepEqual((await facetCounts(sqlite, p(""), ["skill"])).skill, [
      { value: "docx", count: 1 },
      { value: "pdf", count: 1 },
    ]);
    assert.deepEqual((await facetCounts(sqlite, p(""), ["hook"])).hook, [
      { value: "plugin:terse", count: 1 },
      { value: "settings", count: 1 },
    ]);
  });

  test("wildcard matcher handles overlapping ends and avoids ReDoS in linear time", () => {
    const short = session("w0", { model: "aba", title: "aba" });
    assert.equal(matchesSession(p("model:ab*ba").root, short, () => []), false);
    assert.equal(matchesSession(p("title:ab*ba").root, short, () => []), false);

    const long = session("w1", { model: "a".repeat(50_000), title: "a".repeat(50_000) });
    const anchoredMiss = p(`model:${"*a".repeat(40)}*b`).root;
    const anchoredHit = p(`model:${"*a".repeat(40)}*`).root;
    const containsMiss = p(`title:${"*a".repeat(40)}*b`).root;
    const t0 = performance.now();
    assert.equal(matchesSession(anchoredMiss, long, () => []), false);
    assert.equal(matchesSession(anchoredHit, long, () => []), true);
    assert.equal(matchesSession(containsMiss, long, () => []), false);
    assert.ok(performance.now() - t0 < 1500, "wildcard matching exceeded 1500 ms budget");
  });

  test("printWhere preserves parentheses on nested AND/OR groups", () => {
    for (const q of ["(tool:Bash -ok:false) tool:Edit", "(agent:codex migration) flaky", "(agent:codex OR agent:gemini) OR agent:cursor"]) {
      const ast = p(q);
      const printed = printWhere(ast);
      assert.equal(printed, q);
      assert.deepEqual(stripAt(p(printed)), stripAt(ast));
    }
  });
});

describe("invariant:<name> and is:violating", () => {
  let dir = "";
  let sqlite: SqliteIndexStore;
  let memory: MemoryIndexStore;

  const sc = (id: string, over: Partial<Score> & Pick<Score, "target" | "targetId" | "name">): Score => ({
    id,
    dataType: "boolean",
    value: false,
    source: "monitor",
    by: "invariant",
    ts: T0 + 1000,
    ...over,
  });

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "csh-where-inv-"));
    sqlite = await SqliteIndexStore.open(join(dir, "index.db"));
    memory = new MemoryIndexStore();
    const sessions = [
      session("i1", { agent: "codex", startedAt: T0 }),
      session("i2", { agent: "claude-code", runId: "fanout-1", startedAt: T0 + 60_000 }),
      session("i3", { agent: "codex", runId: "fanout-1", startedAt: T0 + 120_000 }),
      session("i4", { agent: "gemini", startedAt: T0 + 180_000 }),
      session("i5", { agent: "opencode", startedAt: T0 + 240_000 }),
      session("i6", { agent: "claude-code", startedAt: T0 + 300_000 }),
    ];
    const events = [
      event("i1", 1, { agent: "codex", kind: "user.message", ts: T0 + 1000, payload: { text: "invariant migration check" } }),
      event("i1", 2, { agent: "codex", kind: "tool.end", ts: T0 + 2000, payload: { tool: "Bash", ok: false } }),
      event("i2", 1, { agent: "claude-code", kind: "user.message", ts: T0 + 61_000, payload: { text: "invariant migration fanout" } }),
      event("i3", 1, { agent: "codex", kind: "tool.end", ts: T0 + 121_000, payload: { tool: "Bash", ok: true } }),
      event("i4", 1, { agent: "gemini", kind: "tool.end", ts: T0 + 181_000, payload: { tool: "Bash", ok: false } }),
      event("i5", 1, { agent: "opencode", kind: "user.message", ts: T0 + 241_000, payload: { text: "invariant migration clean" } }),
    ];
    const scores: Score[] = [
      // Direct session violations on i1 plus a passing invariant score.
      sc("v1", { target: "session", targetId: "i1", sessionId: "i1", name: "tests-before-done" }),
      sc("v2", { target: "session", targetId: "i1", sessionId: "i1", name: "proof-no-sorry" }),
      sc("v3", { target: "session", targetId: "i1", sessionId: "i1", name: "no-secrets", value: true }),
      // Run-targeted violation + passing invariant on fanout-1 (covers i2 and i3).
      sc("v4", { target: "run", targetId: "fanout-1", name: "run-budget" }),
      sc("v5", { target: "run", targetId: "fanout-1", name: "run-clean", value: true }),
      // Direct session violation on i3 in addition to its run violation.
      sc("v6", { target: "session", targetId: "i3", sessionId: "i3", name: "proof-escape" }),
      // Non-matching noise scores on i4: passing, wrong by, wrong source, wrong dataType, wrong target.
      sc("n1", { target: "session", targetId: "i4", sessionId: "i4", name: "noise-pass", value: true }),
      sc("n2", { target: "session", targetId: "i4", sessionId: "i4", name: "noise-monitor-by", by: "monitor" }),
      sc("n3", { target: "session", targetId: "i4", sessionId: "i4", name: "noise-human", source: "human" }),
      sc("n4", { target: "session", targetId: "i4", sessionId: "i4", name: "noise-code", source: "code" }),
      sc("n5", { target: "session", targetId: "i4", sessionId: "i4", name: "noise-numeric", dataType: "numeric", value: 0 }),
      sc("n6", { target: "session", targetId: "i4", sessionId: "i4", name: "noise-cat", dataType: "categorical", value: "false" }),
      sc("n7", { target: "session", targetId: "i4", sessionId: "i4", name: "noise-text", dataType: "text", value: "0" }),
      sc("n8", { target: "event", targetId: "i4-e1", sessionId: "i4", name: "noise-event" }),
      sc("n9", { target: "case", targetId: "c1", sessionId: "i4", name: "noise-case" }),
      // Special characters (LIKE metacharacters, literal star, non-ASCII) on i6.
      sc("v7", { target: "session", targetId: "i6", sessionId: "i6", name: "50%_check" }),
      sc("v8", { target: "session", targetId: "i6", sessionId: "i6", name: "star*name" }),
      sc("v9", { target: "session", targetId: "i6", sessionId: "i6", name: "Café-rule" }),
    ];
    for (const st of [sqlite, memory] as IndexStore[]) {
      await st.putEvents(events);
      for (const s of sessions) await st.upsertSession(s);
      for (const row of scores) await st.putScore!(row);
    }
  });

  after(async () => {
    await sqlite?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("needsScores detects invariant: and is:violating anywhere in the AST", () => {
    assert.equal(needsScores(undefined), false);
    for (const q of ["agent:codex", "tool:Bash ok:false", "is:flagged", "is:root", "has:tests", "migration", "-agent:codex"]) {
      assert.equal(needsScores(p(q).root), false, q);
    }
    for (const q of [
      "invariant:tests-before-done",
      "-invariant:proof-*",
      "is:violating",
      "-is:violating",
      "agent:codex invariant:a,b",
      "(agent:codex OR is:violating) tool:Bash",
      "-(agent:codex OR invariant:foo)",
    ]) {
      assert.equal(needsScores(p(q).root), true, q);
    }
  });

  test("parses, round-trips and validates invariant: and is:violating", () => {
    for (const q of ["invariant:tests-before-done", "invariant:a,b", "invariant:proof-*", "-invariant:tests-before-done", "is:violating", "-is:violating"]) {
      const ast = p(q);
      assert.equal(printWhere(ast), q);
      assert.deepEqual(stripAt(p(printWhere(ast))), stripAt(ast));
    }
    assert.throws(() => p("invariant:"), (e: unknown) => e instanceof QueryError && e.reason === "bad_value");
    assert.throws(() => p("invariant>a"), (e: unknown) => e instanceof QueryError && e.reason === "bad_value");
    assert.ok(!FACET_KEYS.includes("invariant"), "invariant is not a facet key");
  });

  test("SQLite and Memory agree on session, run, wildcard, negation and compound invariant queries", async () => {
    const ids = async (st: IndexStore, q: string) => (await findSessions(st, p(q), {})).sessions.map((s) => s.id);
    const cases: [string, string[]][] = [
      ["invariant:tests-before-done", ["i1"]],
      ["invariant:TESTS-BEFORE-DONE", []],
      ["invariant:TESTS-*", ["i1"]],
      ["invariant:proof-*", ["i3", "i1"]],
      ["invariant:PROOF-*", ["i3", "i1"]],
      ["invariant:tests-before-done,run-budget", ["i3", "i2", "i1"]],
      ["invariant:run-budget", ["i3", "i2"]],
      ["invariant:run-clean", []],
      ["invariant:no-secrets", []],
      ["invariant:noise-*", []],
      ["invariant:noise-pass,noise-monitor-by,noise-human,noise-code,noise-numeric,noise-cat,noise-text,noise-event,noise-case", []],
      ["invariant:50%_check", ["i6"]],
      ["invariant:50%*", ["i6"]],
      ["invariant:50X_check", []],
      ['invariant:"star\\*name"', ["i6"]],
      ['invariant:"star*name"', ["i6"]],
      ['invariant:"star\\*other"', []],
      ["invariant:Café-rule", ["i6"]],
      ["invariant:CAFé-*", ["i6"]],
      ["invariant:cafÉ-*", []],
      ["-invariant:tests-before-done", ["i6", "i5", "i4", "i3", "i2"]],
      ["-(-invariant:tests-before-done)", ["i1"]],
      ["-invariant:run-budget", ["i6", "i5", "i4", "i1"]],
      ["is:violating", ["i6", "i3", "i2", "i1"]],
      ["-is:violating", ["i5", "i4"]],
      ["-(-is:violating)", ["i6", "i3", "i2", "i1"]],
      ["is:violating tool:Bash ok:false", ["i1"]],
      ["-is:violating tool:Bash ok:false", ["i4"]],
      ["(invariant:run-budget OR tool:Bash) -invariant:proof-escape", ["i4", "i2", "i1"]],
      ["-(is:violating OR agent:gemini)", ["i5"]],
      ["-is:violating -agent:gemini", ["i5"]],
    ];
    for (const [q, want] of cases) {
      assert.deepEqual(await ids(sqlite, q), want, `sqlite ${q}`);
      assert.deepEqual(await ids(memory, q), want, `memory ${q}`);
    }
  });

  test("event results, search --where and facets agree on SQLite and Memory with invariant filters", async () => {
    for (const q of ["is:violating", "-is:violating", "invariant:tests-before-done", "invariant:run-budget", "is:violating tool:Bash"]) {
      const sqlEvs = (await findEvents(sqlite, p(q), { limit: 50 })).items.map((e) => e.id);
      const memEvs = (await findEvents(memory, p(q), { limit: 50 })).items.map((e) => e.id);
      assert.deepEqual(sqlEvs, memEvs, `events ${q}`);
      const sqlSearch = (await searchWhere(sqlite, "migration", p(q))).map((h) => h.event.id).sort();
      const memSearch = (await searchWhere(memory, "migration", p(q))).map((h) => h.event.id).sort();
      assert.deepEqual(sqlSearch, memSearch, `search ${q}`);
      const sqlFacets = await facetCounts(sqlite, p(q), ["agent"]);
      const memFacets = await facetCounts(memory, p(q), ["agent"]);
      assert.deepEqual(sqlFacets, memFacets, `facets ${q}`);
    }
  });

  test("scan fallback loads scores only when needed and refuses stores without listScores", async () => {
    let calls = 0;
    const orig = memory.listScores.bind(memory);
    const spy: IndexStore = Object.assign(Object.create(memory) as IndexStore, {
      listScores: async (f?: Parameters<typeof orig>[0]) => {
        calls++;
        return orig(f);
      },
    });
    await findSessions(spy, p("agent:codex"), {});
    assert.equal(calls, 0, "non-invariant query never calls listScores");
    const violating = await findSessions(spy, p("is:violating"), {});
    assert.equal(calls, 1, "invariant query calls listScores once for the whole scan");
    assert.deepEqual(violating.sessions.map((s) => s.id), ["i6", "i3", "i2", "i1"]);

    const noScores: IndexStore = Object.assign(Object.create(memory) as IndexStore, { listScores: undefined });
    assert.throws(() => sessionMatcher(noScores, p("invariant:foo").root), QueryUnsupported);
    assert.throws(() => sessionMatcher(noScores, p("is:violating").root), QueryUnsupported);
    await assert.rejects(() => findEvents(noScores, p("is:violating")), QueryUnsupported);
    await assert.rejects(() => searchWhere(noScores, "migration", p("invariant:foo")), QueryUnsupported);
    assert.deepEqual((await findSessions(noScores, p("agent:codex"))).sessions.map((s) => s.id), ["i3", "i1"]);
  });

  test("SQLite creates and uses partial index scores_invariant_viol", async () => {
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(join(dir, "index.db"), { readOnly: true });
    try {
      const idx = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'scores_invariant_viol'").get() as { sql?: string } | undefined;
      assert.ok(idx?.sql, "scores_invariant_viol index exists");
      for (const q of ["invariant:tests-before-done", "invariant:proof-*", "is:violating", "-invariant:tests-before-done", "-is:violating"]) {
        const c = compileWhere(p(q).root!, "session");
        const detail = (
          db
            .prepare(`EXPLAIN QUERY PLAN SELECT s.* FROM sessions s WHERE ${c.sql} ORDER BY s.started_at DESC, s.id LIMIT 50 OFFSET 0`)
            .all(...c.params) as { detail: string }[]
        ).map((r) => r.detail);
        assert.ok(!detail.some((d) => /^SCAN sc\b/.test(d)), `${q} scans scores: ${detail.join(" | ")}`);
        const hits = detail.filter((d) => /SEARCH sc USING (?:COVERING )?INDEX scores_invariant_viol\b/.test(d));
        assert.equal(hits.length, 2, `${q} should use index scores_invariant_viol for both session and run subqueries: ${detail.join(" | ")}`);
      }
    } finally {
      db.close();
    }
  });
});

/** The AST without source offsets (round trips move them). */
function stripAt(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripAt);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => k !== "at").map(([k, x]) => [k, stripAt(x)]));
  return v;
}
