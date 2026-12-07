// `coding.sh sessions --where score.<name>` and `--facets score.<name>` with a name no score has:
// the empty result says so and lists the score names that exist, so a typo is plain. A name that
// exists makes no line (the values did not match), a match prints none, a name inside a negation
// is left alone, and --json is unchanged.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import * as sessions from "../../src/cli/commands/sessions.ts";
import type { Score } from "../../src/core/types.ts";
import { missingScoreLines, scoreRefs } from "../../src/query/missing-scores.ts";
import { parseWhere } from "../../src/query/where.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");

function score(id: string, sessionId: string, name: string, value: Score["value"], source: Score["source"], ts: number): Score {
  const dataType: Score["dataType"] = typeof value === "boolean" ? "boolean" : "categorical";
  return { id, target: "session", targetId: sessionId, sessionId, name, dataType, value, source, by: source, ts };
}

/** kind (judge) on s1 and s2, helpful (human) on s1. */
const SCORES = [score("a", "s1", "kind", "bug", "judge", T0), score("b", "s2", "kind", "feature", "judge", T0 + 1), score("c", "s1", "helpful", true, "human", T0 + 2)];

describe("sessions: a score name no score has", () => {
  let sb: Sandbox;
  before(async () => {
    sb = sandbox();
    assert.ok(sb.env.CODING_SH_HOME?.startsWith(sb.root), "CODING_SH_HOME must be a temp dir");
    await sb.seed([mkSession("s1", T0), mkSession("s2", T0 + 1000, { agent: "codex" })]);
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const s of SCORES) await index.putScore(s);
    } finally {
      await index.close();
    }
  });
  after(() => sb.cleanup());

  const run = (flags: Record<string, string | boolean>, json = false) => runCmd(sessions, sb, { flags, json });

  test("--where with a mistyped name says no score has it, the nearest name, and the names there are", async () => {
    const r = await run({ where: "score.kindd:bug" });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    assert.match(r.stderr, /No sessions/);
    assert.match(r.stderr, /No score is named "kindd"; did you mean score\.kind\? Scores here: score\.kind, score\.helpful\n/);
  });

  test("a name far from every score lists the names without a guess", async () => {
    const r = await run({ where: "has:score.zzzzzzzz" });
    assert.match(r.stderr, /No score is named "zzzzzzzz"\. Scores here: score\.kind, score\.helpful\n/);
  });

  test("a name that exists from another source names the sources it has", async () => {
    const r = await run({ where: "score.kind@human:bug" });
    assert.match(r.stderr, /No "kind" score comes from human; its scores come from judge, e\.g\. score\.kind@judge\n/);
  });

  test("a name that exists makes no line: only its values missed", async () => {
    const r = await run({ where: "score.kind:question" });
    assert.match(r.stderr, /No sessions/);
    assert.doesNotMatch(r.stderr, /No score|Scores here/);
  });

  test("a match prints no line, nor does a name inside a negation", async () => {
    const hit = await run({ where: "score.kind:bug" });
    assert.match(hit.stdout, /s1/);
    assert.doesNotMatch(hit.stderr, /No score/);
    const negated = await run({ where: "-score.kindd:bug agent:gemini" });
    assert.match(negated.stderr, /No sessions/);
    assert.doesNotMatch(negated.stderr, /No score/);
  });

  test("--json is unchanged", async () => {
    const r = await run({ where: "score.kindd:bug" }, true);
    assert.deepEqual(r.json.sessions, []);
    assert.doesNotMatch(r.stderr, /No score/);
  });

  test("--facets with a mistyped score key says so after its empty table; a known key that counts nothing does not", async () => {
    const r = await run({ facets: "agent,score.kindd" });
    assert.equal(r.error, undefined, String(r.error));
    assert.match(r.stdout, /SCORE\.KINDD\s+SESSIONS\n\(none\)\s+0/);
    assert.match(r.stderr, /No score is named "kindd"; did you mean score\.kind\?/);
    const known = await run({ facets: "score.kind", where: "agent:gemini" });
    assert.match(known.stdout, /\(none\)\s+0/);
    assert.doesNotMatch(known.stderr, /No score/);
  });

  test("--facets on no match at all checks the query's scores too", async () => {
    const r = await run({ facets: "agent", where: "score.helpfull:true" });
    assert.match(r.stdout, /\(none\)\s+0/);
    assert.match(r.stderr, /No score is named "helpfull"; did you mean score\.helpful\?/);
  });
});

describe("missingScoreLines", () => {
  test("reads the names once, only on a miss, and says when no score exists at all", async () => {
    const index = new MemoryIndexStore();
    const refs = scoreRefs(parseWhere("score.a:x (score.b:y OR has:score.a) -score.c:z").root);
    assert.deepEqual(refs, [{ name: "a" }, { name: "b" }]);
    assert.deepEqual(await missingScoreLines(index, refs), ['No score is named "a": no session or turn has a score yet', 'No score is named "b": no session or turn has a score yet']);

    for (const s of SCORES) await index.putScore(s);
    let reads = 0;
    const names = index.scoreNames.bind(index);
    index.scoreNames = async () => (reads++, names());
    assert.deepEqual(await missingScoreLines(index, scoreRefs(parseWhere("score.kind:bug has:score.helpful@human").root)), []);
    assert.equal(reads, 0, "a name that exists reads no names");
    const lines = await missingScoreLines(index, scoreRefs(parseWhere("score.x:a score.y:b").root));
    assert.equal(lines.length, 2);
    assert.equal(reads, 1, "the names are read once");
  });

  test("lists five names, the most scored first, and how many more", async () => {
    const index = new MemoryIndexStore();
    const names = ["n1", "n2", "n3", "n4", "n5", "n6", "n7"];
    let n = 0;
    for (const [i, name] of names.entries()) for (let k = 0; k <= i; k++) await index.putScore(score(`x${n++}`, `s${k}`, name, "v", "judge", T0 + n));
    const [line] = await missingScoreLines(index, [{ name: "zzzzzz" }]);
    assert.equal(line, 'No score is named "zzzzzz". Scores here: score.n7, score.n6, score.n5, score.n4, score.n3, and 2 more');
  });
});
