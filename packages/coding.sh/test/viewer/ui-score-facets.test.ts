// The sidebar's score facets and the Explore page's score splits, run straight from the page's own
// script: the clause a click writes parses on the server and finds the sessions the facet counted,
// on SQLite and on the scan.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { after, before, describe, test } from "node:test";
import type { IndexStore, Score } from "../../src/core/types.ts";
import { facetCounts, findSessions } from "../../src/query/run.ts";
import { parseWhere, printScoreRef } from "../../src/query/where.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { session } from "./fakes.ts";

const html = readFileSync(new URL("../../src/viewer/ui/index.html", import.meta.url), "utf8");

function slice(from: string, to: string): string {
  const a = html.indexOf(from);
  const b = html.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `markers ${from} .. ${to}`);
  return html.slice(a, b);
}

const src = [
  slice("function whereTerms(", "/** The rows the sessions list shows"),
  slice("function pickedScoreKeys(", "async function fetchFacets("),
  slice("function qs(params)", "\n}\n") + "\n}",
  slice("const EXPLORE_BY = ", "\n"),
  slice("const SCORE_BY_RE = ", "/** Parses #/explore's query"),
  slice("/** A session-list link for one group", "\nasync function showExplore("),
].join("\n");
const ui: any = runInNewContext(`${src}\n({ whereTerms, scoreKey, toggleFacet, facetState, pickedScoreKeys, scoreLabel, exploreByLabel, exploreSessionsHref })`, { URLSearchParams });

// One session per value, so a clause's sessions name the values it matched.
const VALUES: [string, string, Score["source"], Score["dataType"], Score["value"]][] = [
  ["s-timeout", "failure", "judge", "categorical", "timeout"],
  ["s-words", "failure", "judge", "categorical", "two words"],
  ["s-star", "failure", "judge", "categorical", "a*b"],
  ["s-decoy", "failure", "judge", "categorical", "axxb"],
  ["s-quote", "failure", "judge", "categorical", 'say "hi"'],
  ["s-dot", "failure", "judge", "categorical", "v1.2"],
  ["s-or", "failure", "human", "categorical", "OR"],
  ["s-colon", "judge:x", "judge", "categorical", "ok"],
  ["s-true", "helpful", "human", "boolean", true],
  ["s-false", "helpful", "human", "boolean", false],
];

describe("score facet clauses from the page", () => {
  const dir = mkdtempSync(join(tmpdir(), "csh-ui-score-facets-"));
  const memory = new MemoryIndexStore();
  let sqlite: SqliteIndexStore;
  let stores: IndexStore[];

  before(async () => {
    sqlite = await SqliteIndexStore.open(join(dir, "index.db"));
    stores = [sqlite, memory];
    for (const store of stores) {
      for (const [i, [id, name, source, dataType, value]] of VALUES.entries()) {
        await store.upsertSession(session(id, { startedAt: 1_700_000_000_000 + i * 1000 }));
        await store.putScore!({ id: `sc-${id}`, target: "session", targetId: id, sessionId: id, name, dataType, value, source, by: source, ts: 1_700_000_000_000 + i });
      }
    }
  });
  after(async () => {
    await sqlite?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const ids = async (store: IndexStore, where: string) => (await findSessions(store, parseWhere(where))).sessions.map((s) => s.id).sort();

  test("the page's key for a score is the server's, quoted when the name holds a colon", () => {
    for (const ref of [{ name: "failure", source: "judge" }, { name: "judge:x", source: "judge" }, { name: "a/b.c-d", source: "code" }, { name: "failure" }] as const) {
      assert.equal(ui.scoreKey(ref.name, "source" in ref ? ref.source : ""), printScoreRef(ref));
    }
  });

  test("a click on each counted value writes a clause that finds the sessions it counted", async () => {
    for (const store of stores) {
      for (const key of ["score.failure@judge", "score.failure@human", "score.failure", 'score."judge:x"@judge', "score.helpful@human"]) {
        const counted = (await facetCounts(store, {}, [key]))[key]!;
        assert.ok(counted.length > 0, `${store.kind}: ${key}`);
        for (const { value, count } of counted) {
          const where = ui.toggleFacet("", key, value);
          const at = `${store.kind}: ${key} ${JSON.stringify(value)} as ${where}`;
          assert.equal((await ids(store, where)).length, count, at);
          assert.equal(ui.facetState(ui.whereTerms(where), key, value), "in", at);
          // The same click again takes it out.
          assert.equal(ui.toggleFacet(where, key, value), "", at);
        }
      }
    }
  });

  test("a star in a value is that character, two picks of one score OR together, and exclude negates", async () => {
    const key = "score.failure@judge";
    const star = ui.toggleFacet("", key, "a*b");
    const both = ui.toggleFacet(ui.toggleFacet("", key, "timeout"), key, "two words");
    assert.equal(both, 'score.failure@judge:timeout,"two words"');
    const out = ui.toggleFacet("", key, "a*b", true);
    assert.equal(out, "-" + star);
    for (const store of stores) {
      assert.deepEqual(await ids(store, star), ["s-star"], store.kind);
      assert.deepEqual(await ids(store, both), ["s-timeout", "s-words"], store.kind);
      const rest = await ids(store, out);
      assert.ok(!rest.includes("s-star") && rest.includes("s-decoy"), `${store.kind}: ${rest}`);
      // Picking a value next to another clause keeps both.
      assert.deepEqual(await ids(store, ui.toggleFacet("score.helpful@human:true", key, "timeout")), [], store.kind);
      assert.deepEqual(await ids(store, ui.toggleFacet("score.helpful@human:false", "score.helpful@human", "true")), ["s-false", "s-true"], store.kind);
    }
  });

  test("the score groups a query picks values of, and their headings", () => {
    const picked = [...ui.pickedScoreKeys('agent:codex score.failure@judge:timeout -score."judge:x"@judge:ok score.rubric>0.5 score.failure@judge:auth (score.deep:x)')];
    assert.deepEqual(picked, ["score.failure@judge", 'score."judge:x"@judge']);
    assert.deepEqual([...ui.pickedScoreKeys("")], []);
    assert.equal(ui.scoreLabel("score.failure@judge"), "failure · judge");
    assert.equal(ui.scoreLabel('score."judge:x"@judge'), "judge:x · judge");
    assert.equal(ui.scoreLabel("score.failure"), "failure");
  });

  test("Explore: a score split's heading, and its rows link to the sessions with that value", async () => {
    assert.equal(ui.exploreByLabel("agent"), "Agent");
    assert.equal(ui.exploreByLabel("score:failure@judge"), "Score: failure · judge");
    assert.equal(ui.exploreByLabel("score:judge:x"), "Score: judge:x");
    const m = { since: 1, until: 2 };
    const whereOf = (by: string, key: string, where = "") => {
      const href: string | undefined = ui.exploreSessionsHref({ by, where, scope: "top" }, m, key);
      return href === undefined ? undefined : new URLSearchParams(href.slice(href.indexOf("?"))).get("where");
    };
    assert.equal(whereOf("score:failure@judge", "(other)"), undefined);
    assert.equal(whereOf("score:failure@judge", "(none)"), undefined);
    // Under a score split a category named other is its own row.
    assert.equal(whereOf("score:failure@judge", "other"), "score.failure@judge:other");
    assert.equal(whereOf("agent", "other"), undefined);
    const colon = whereOf("score:judge:x@judge", "ok", "agent:claude-code")!;
    assert.equal(colon, 'agent:claude-code score."judge:x"@judge:ok');
    for (const store of stores) {
      assert.deepEqual(await ids(store, colon), ["s-colon"], store.kind);
      assert.deepEqual(await ids(store, whereOf("score:failure@judge", "a*b")!), ["s-star"], store.kind);
      assert.deepEqual(await ids(store, whereOf("score:helpful", "true")!), ["s-true"], store.kind);
    }
  });
});
