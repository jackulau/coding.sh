// dataset add --where: a case from every session a query matches, with the session's categorical
// and boolean scores kept as labels. Real Claude Code captures (test/fixtures/adapters/claude-code:
// edge, fallback, outage, real, unapproved and subagents) are ingested into a throwaway store and
// scored here; a few synthetic sessions cover empty sessions, a session with no prompt and a secret.
// Two experiments on the labelled cases check that exp compare splits them by label.
import assert from "node:assert/strict";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Score } from "../../src/core/types.ts";
import { turnCaseId } from "../../src/datasets/dataset.ts";
import { FileEvalStore } from "../../src/datasets/store.ts";
import type { Case, Dataset } from "../../src/datasets/types.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { cli, event, ok, seed, session } from "../query/_seed.ts";

const FIXTURES = fileURLToPath(new URL("../fixtures/adapters/claude-code/", import.meta.url));
const EDGE = "f3205161-efab-4b61-bb5e-4f1195467e35";
const OUTAGE = "a02db658-05c8-4147-9d3b-1bceaf81e223";
const REAL = "cd0185b0-305a-4df2-92fa-6fc6caffdb55";
const PARENT = "36d2966a-1c53-47f1-891d-aae1827d0e95";
// Built at run time so the source holds no token-shaped string.
const TOKEN = ["ghp", "_", "Zx9".repeat(12)].join("");

interface WhereDoc {
  outcome: string;
  dataset: { id: string; name: string; cases: number } | null;
  duplicates: number;
  where: { matched: number; empty: number; seed?: number; unsampled?: number; alreadyIn: number; noPrompt: number; cases: number; labels: Record<string, Record<string, number>>; labelsChanged?: number };
}

const score = (over: Partial<Score> & Pick<Score, "id" | "targetId" | "value">): Score => ({ target: "session", sessionId: over.targetId, name: "failure", dataType: "categorical", source: "judge", by: "test", ts: Date.parse("2026-11-02T00:00:00Z"), ...over });

describe("dataset add --where", () => {
  let env: TmpEnv;
  let config: string;

  const json = (args: string[]): WhereDoc => JSON.parse(ok(["dataset", "add", ...args, "--json"]).stdout) as WhereDoc;
  const dataset = async (id: string, version?: string): Promise<Dataset | undefined> => {
    const index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    try {
      return await new FileEvalStore({ env: process.env, index }).getDataset(id, version);
    } finally {
      await index.close();
    }
  };
  const sources = (ds: Dataset | undefined) => (ds?.cases ?? []).map((c) => c.sourceSessionId).sort();
  const caseOf = (ds: Dataset | undefined, session: string) => ds!.cases.find((c) => c.sourceSessionId === session)!;
  const labelsOf = (ds: Dataset | undefined, session: string) => caseOf(ds, session).metadata!.labels;
  // A case less its labels: what a rerun must leave as it was.
  const unlabelled = (c: Case) => ({ ...c, metadata: { ...c.metadata, labels: undefined } });

  before(async () => {
    env = tmpEnv();
    config = join(env.root, "claude");
    for (const f of ["edge", "fallback", "outage", "real", "unapproved", "subagents"]) cpSync(join(FIXTURES, f, "config"), config, { recursive: true });
    ok(["ingest", "--backfill", "--agent", "claude-code"], { CLAUDE_CONFIG_DIR: config });
    const subagents = (await (async () => {
      const index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
      try {
        return (await index.listSessions({})).filter((s) => s.id.startsWith(`${PARENT}:sub:`)).map((s) => s.id).sort();
      } finally {
        await index.close();
      }
    })());
    assert.equal(subagents.length, 2, "the subagents capture has two subagent sessions, one nested in the other");
    const empty = session("syn-empty", { agent: "synthetic", stats: { events: 1, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 } });
    await seed(env.dataHome, {
      sessions: [empty, session("syn-secret", { agent: "synthetic", title: `deploy with ${TOKEN}` }), session("syn-noprompt", { agent: "synthetic" })],
      events: [
        event("syn-empty", 1, { agent: "synthetic", payload: { text: "hello" } }),
        event("syn-secret", 1, { agent: "synthetic", payload: { text: `deploy with ${TOKEN}` } }),
        event("syn-secret", 2, { agent: "synthetic", kind: "assistant.message", payload: { text: `done, pushed with ${TOKEN}` } }),
        event("syn-noprompt", 1, { agent: "synthetic", kind: "assistant.message", payload: { text: "hi" } }),
      ],
      scores: [
        score({ id: "f-edge-old", targetId: EDGE, value: "wrong-file", ts: Date.parse("2026-11-01T00:00:00Z") }),
        score({ id: "f-edge", targetId: EDGE, value: "tool-error" }),
        score({ id: "r-edge", targetId: EDGE, name: "resolved", dataType: "boolean", value: false, source: "human" }),
        score({ id: "q-edge", targetId: EDGE, name: "quality", dataType: "numeric", value: 0.4 }),
        score({ id: "f-outage", targetId: OUTAGE, value: "outage" }),
        score({ id: "f-real", targetId: REAL, value: "tool-error" }),
        score({ id: "f-sub", targetId: subagents[0]!, value: "tool-error" }),
        score({ id: "s-secret", targetId: "syn-secret", value: `leaked ${TOKEN}` }),
      ],
    });
  });
  after(() => env.restore());

  test("adds every top-level session the query matches, with its labels in the case metadata", async () => {
    const doc = json(["failures", "--where", "has:score.failure -agent:synthetic"]);
    assert.equal(doc.outcome, "created");
    assert.deepEqual(doc.where, { matched: 3, empty: 0, alreadyIn: 0, noPrompt: 0, cases: 3, labels: { "failure@judge": { "tool-error": 2, outage: 1 }, "resolved@human": { false: 1 } } });
    const ds = await dataset("failures");
    // The scored subagent session is left out: the query does not name subagents.
    assert.deepEqual(sources(ds), [OUTAGE, REAL, EDGE].sort());
    const edge = ds!.cases.find((c) => c.sourceSessionId === EDGE)!;
    // The newest failure@judge wins; the numeric score is not a label.
    assert.deepEqual(edge.metadata!.labels, [
      { name: "failure", source: "judge", value: "tool-error" },
      { name: "resolved", source: "human", value: false },
    ]);
    assert.equal(typeof edge.input, "string");
    assert.ok((edge.input as string).length > 0);
  });

  test("a rerun skips the sessions already in the dataset and writes nothing", async () => {
    const before = (await dataset("failures"))!.version;
    const doc = json(["failures", "--where", "has:score.failure -agent:synthetic"]);
    assert.equal(doc.outcome, "unchanged");
    assert.equal(doc.where.alreadyIn, 3);
    assert.equal(doc.where.cases, 0);
    assert.equal((await dataset("failures"))!.version, before);
    const text = ok(["dataset", "add", "failures", "--where", "has:score.failure -agent:synthetic"]);
    assert.match(text.stderr, /Matched 3 sessions: 3 already in failures; 0 new cases/);
    assert.match(text.stderr, /failures is unchanged/);
  });

  // The new version fixes the tool errors and nothing else; the old one fixes nothing. The task
  // gets the case metadata (envelope), so it can read each case's failure label.
  const task = (model: string) => JSON.stringify({ kind: "command", command: process.execPath, args: [join(env.root, "fix.mjs")], envelope: true, env: { MODEL: model } });
  const grader = '{"kind":"json-path","name":"fixed","path":"$.fixed","equals":true}';

  test("exp compare splits the cases it made by label", () => {
    writeFileSync(
      join(env.root, "fix.mjs"),
      `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const e=JSON.parse(s);const f=(e.metadata?.labels??[]).find(l=>l.name==="failure");
process.stdout.write(JSON.stringify({fixed:process.env.MODEL==="new"&&f?.value==="tool-error"}))});\n`,
    );
    for (const model of ["old", "new"]) ok(["exp", "run", "-d", "failures", "--task", task(model), "-g", grader, "--name", model]);
    const c = JSON.parse(ok(["exp", "compare", "old", "new", "--json"]).stdout).comparison;
    assert.equal(c.paired, 3);
    const none = { mean: 0, lo: 0, hi: 0 };
    const all = { mean: 1, lo: 1, hi: 1 };
    assert.deepEqual(c.labels, {
      "failure@judge": { outage: { paired: 1, a: 0, b: 0, diff: none }, "tool-error": { paired: 2, a: 0, b: 1, diff: all } },
      "resolved@human": { false: { paired: 1, a: 0, b: 1, diff: all } },
    });
    const text = ok(["exp", "compare", "old", "new"]).stdout;
    assert.match(text, /^label {3}failure@judge \(paired cases per value, 95% paired bootstrap\)$/m);
    // tool-error has more cases, so it comes first.
    assert.match(text, /^tool-error +2 +0\.0% +100\.0% +\+100\.0pp +\[\+100\.0pp, \+100\.0pp\]\noutage +1 +0\.0% +0\.0% +0\.0pp +\[0\.0pp, 0\.0pp\]$/m);
    assert.match(text, /^label {3}resolved@human /m);
  });

  test("subagent sessions come in when the query names them", async () => {
    const doc = json(["children", "--where", "is:child has:score.failure", "--dry-run"]);
    assert.equal(doc.outcome, "dry-run");
    assert.equal(doc.where.matched, 1);
  });

  test("--sample picks the same sessions for the same seed", async () => {
    const a = json(["sample-a", "--where", "agent:claude-code", "--sample", "3", "--seed", "7"]);
    const b = json(["sample-b", "--where", "agent:claude-code", "--sample", "3", "--seed", "7"]);
    assert.equal(a.where.matched, 7, "the seven top-level captures; subagents are left out");
    assert.equal(a.where.seed, 7);
    assert.equal(a.where.unsampled, 4);
    assert.equal(a.where.cases, 3);
    assert.deepEqual(sources(await dataset("sample-a")), sources(await dataset("sample-b")));
    // Another seed draws again.
    const c = json(["sample-c", "--where", "agent:claude-code", "--sample", "3", "--seed", "1", "--dry-run"]);
    assert.equal(c.where.cases, 3);
    // A rerun of the same sample adds nothing.
    assert.equal(json(["sample-a", "--where", "agent:claude-code", "--sample", "3", "--seed", "7"]).where.alreadyIn, 3);
  });

  test("leaves out empty sessions and sessions with no prompt, and redacts session text", async () => {
    const doc = json(["synthetic", "--where", "agent:synthetic"]);
    assert.deepEqual({ ...doc.where, labels: undefined }, { matched: 3, empty: 1, alreadyIn: 0, noPrompt: 1, cases: 1, labels: undefined });
    const ds = await dataset("synthetic");
    assert.deepEqual(sources(ds), ["syn-secret"]);
    const stored = JSON.stringify(ds);
    assert.doesNotMatch(stored, new RegExp(TOKEN));
    assert.equal(ds!.cases[0]!.input, "deploy with [redacted:github-token]");
    assert.equal(ds!.cases[0]!.metadata!.output, "done, pushed with [redacted:github-token]");
    assert.equal(ds!.cases[0]!.metadata!.title, "deploy with [redacted:github-token]");
    assert.deepEqual(ds!.cases[0]!.metadata!.labels, [{ name: "failure", source: "judge", value: "leaked [redacted:github-token]" }]);
  });

  test("--session redacts too", async () => {
    ok(["dataset", "add", "one", "--session", "syn-secret"]);
    const ds = await dataset("one");
    assert.doesNotMatch(JSON.stringify(ds), new RegExp(TOKEN));
    assert.equal(ds!.cases[0]!.input, "deploy with [redacted:github-token]");
  });

  test("--dry-run writes nothing and prints the counts per label value", async () => {
    const r = ok(["dataset", "add", "dry", "--where", "has:score.failure -agent:synthetic", "--dry-run"]);
    assert.match(r.stdout, /^Matched 3 sessions; 3 new cases$/m);
    assert.match(r.stdout, /^ {2}failure@judge \(3 of 3 cases\): tool-error 2, outage 1$/m);
    assert.match(r.stdout, /^ {2}resolved@human \(1 of 3 cases\): false 1$/m);
    assert.match(r.stdout, /^Would add 3 cases to dry \(3 cases\)$/m);
    assert.match(r.stderr, /Dry run: nothing written/);
    assert.equal(await dataset("dry"), undefined);
  });

  test("a rerun after score recode moves the cases of the sessions it matches to their labels now, in a new version", async () => {
    const where = "has:score.failure -agent:synthetic";
    const v1 = (await dataset("failures"))!;
    ok(["score", "recode", "failure", "--map", "tool-error=bad-tool", "--source", "judge"]);
    // --dry-run counts the cases whose labels would move and writes nothing.
    const dry = json(["failures", "--where", where, "--dry-run"]);
    assert.equal(dry.outcome, "dry-run");
    assert.deepEqual([dry.where.alreadyIn, dry.where.cases, dry.where.labelsChanged], [3, 0, 2]);
    const dryText = ok(["dataset", "add", "failures", "--where", where, "--dry-run"]);
    assert.match(dryText.stdout, /^Matched 3 sessions: 3 already in failures; 0 new cases; labels changed on 2$/m);
    assert.match(dryText.stdout, /^Would add 0 cases to failures \(3 cases\) and change the labels on 2 cases$/m);
    assert.equal((await dataset("failures"))!.version, v1.version);
    // A query that matches the edge session alone moves its case only: the real session's case,
    // which the query does not match, keeps its old labels. Nothing but the labels changes.
    const edge = json(["failures", "--where", "has:score.resolved"]);
    assert.equal(edge.outcome, "created");
    assert.deepEqual([edge.where.matched, edge.where.alreadyIn, edge.where.cases, edge.where.labelsChanged], [1, 1, 0, 1]);
    const v2 = (await dataset("failures"))!;
    assert.notEqual(v2.version, v1.version);
    assert.deepEqual(labelsOf(v2, EDGE), [
      { name: "failure", source: "judge", value: "bad-tool" },
      { name: "resolved", source: "human", value: false },
    ]);
    assert.deepEqual(unlabelled(caseOf(v2, EDGE)), unlabelled(caseOf(v1, EDGE)));
    assert.deepEqual(caseOf(v2, REAL), caseOf(v1, REAL));
    assert.deepEqual(caseOf(v2, OUTAGE), caseOf(v1, OUTAGE));
    // The whole query moves the real session's case too, says so and names the next step.
    const text = ok(["dataset", "add", "failures", "--where", where]);
    assert.match(text.stderr, /Matched 3 sessions: 3 already in failures; 0 new cases; labels changed on 1\n/);
    assert.match(text.stderr, /Split a new experiment by the new labels; past experiments keep theirs:\n +\S+ exp run spec\.json/);
    const v3 = (await dataset("failures"))!;
    assert.deepEqual(labelsOf(v3, REAL), [{ name: "failure", source: "judge", value: "bad-tool" }]);
    // With nothing left to move, a rerun writes nothing and has no count.
    const again = json(["failures", "--where", where]);
    assert.equal(again.outcome, "unchanged");
    assert.equal(again.where.labelsChanged, undefined);
    assert.equal((await dataset("failures"))!.version, v3.version);
    // The first version keeps the old labels, and so do the experiments that ran on it.
    assert.deepEqual(labelsOf(await dataset("failures", v1.version), REAL), [{ name: "failure", source: "judge", value: "tool-error" }]);
    const c = JSON.parse(ok(["exp", "compare", "old", "new", "--json"]).stdout).comparison;
    assert.deepEqual(Object.keys(c.labels["failure@judge"]).sort(), ["outage", "tool-error"]);
    assert.equal(c.labelsChanged, undefined);
  });

  test("exp compare keeps the cases whose labels moved between its runs and splits them by the candidate's", () => {
    // "new" ran before the recode, "relabelled" after: its cases say bad-tool, so the task fixes none.
    ok(["exp", "run", "-d", "failures", "--task", task("new"), "-g", grader, "--name", "relabelled"]);
    const c = JSON.parse(ok(["exp", "compare", "new", "relabelled", "--json"]).stdout).comparison;
    assert.equal(c.paired, 3);
    assert.equal(c.labelsChanged, 2);
    const none = { mean: 0, lo: 0, hi: 0 };
    const lost = { mean: -1, lo: -1, hi: -1 };
    assert.deepEqual(c.labels, {
      "failure@judge": { outage: { paired: 1, a: 0, b: 0, diff: none }, "bad-tool": { paired: 2, a: 1, b: 0, diff: lost } },
      "resolved@human": { false: { paired: 1, a: 1, b: 0, diff: lost } },
    });
    const text = ok(["exp", "compare", "new", "relabelled"]).stdout;
    assert.match(text, /^bad-tool +2 +100\.0% +0\.0% /m);
    assert.match(text, /^2 cases have other labels in B than in A: split by B's$/m);
    // The other way round, B is the run from before the recode.
    const back = JSON.parse(ok(["exp", "compare", "relabelled", "new", "--json"]).stdout).comparison;
    assert.equal(back.labelsChanged, 2);
    assert.deepEqual(Object.keys(back.labels["failure@judge"]).sort(), ["outage", "tool-error"]);
    assert.equal(back.labels["failure@judge"]["tool-error"].paired, 2);
  });

  test("usage errors", () => {
    const noWhere = cli(["dataset", "add", "x", "--sample", "2", "--case", '{"input":"a"}']);
    assert.equal(noWhere.status, 2);
    assert.match(noWhere.stderr, /--sample requires --where/);
    const big = cli(["dataset", "add", "x", "--where", "agent:synthetic", "--sample", "1001"]);
    assert.equal(big.status, 2);
    assert.match(big.stderr, /--sample must be at most 1000/);
    const nothing = cli(["dataset", "add", "x"]);
    assert.equal(nothing.status, 2);
    assert.match(nothing.stderr, /--where <QUERY>/);
  });
});

describe("dataset add --where --grain turn", () => {
  let env: TmpEnv;
  interface TurnDoc extends WhereDoc {
    where: WhereDoc["where"] & { grain?: string; turns?: number; labelMismatch?: number };
  }
  const json = (args: string[]): TurnDoc => JSON.parse(ok(["dataset", "add", ...args, "--json"]).stdout) as TurnDoc;
  const dataset = async (id: string, version?: string): Promise<Dataset | undefined> => {
    const index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    try {
      return await new FileEvalStore({ env: process.env, index }).getDataset(id, version);
    } finally {
      await index.close();
    }
  };
  const unlabelled = (c: Case) => ({ ...c, metadata: { ...c.metadata, labels: undefined } });
  const byInput =(ds: Dataset | undefined) => new Map((ds?.cases ?? []).map((c) => [c.input as string, c]));
  const turnLabel = (over: Partial<Score> & Pick<Score, "id" | "targetId" | "sessionId" | "value">): Score => score({ target: "event", name: "outcome", ...over });

  before(async () => {
    env = tmpEnv();
    const turns = { events: 6, turns: 2, toolCalls: 0, toolErrors: 0, filesChanged: 0 };
    await seed(env.dataHome, {
      sessions: [session("two", { agent: "turny", title: `ship it with ${TOKEN}`, stats: turns }), session("one", { agent: "turny" })],
      events: [
        // Turn 1 has two replies; its case keeps the last one before the next prompt.
        event("two", 1, { agent: "turny", payload: { text: "first prompt" } }),
        event("two", 2, { agent: "turny", kind: "assistant.message", payload: { text: "thinking" } }),
        event("two", 3, { agent: "turny", kind: "assistant.message", payload: { text: "first reply" } }),
        event("two", 4, { agent: "turny", payload: { text: `second prompt with ${TOKEN}` } }),
        event("two", 5, { agent: "turny", kind: "assistant.message", payload: { text: `second reply with ${TOKEN}` } }),
        event("one", 1, { agent: "turny", payload: { text: "only prompt" } }),
        event("one", 2, { agent: "turny", kind: "assistant.message", payload: { text: "only reply" } }),
      ],
      scores: [
        // The second turn of "two" is labelled stuck. A session score on "one" says stuck too: a
        // turn-grain query checks a turn's own labels, so it does not make the turn of "one" match.
        turnLabel({ id: "o-two-2", targetId: "two-e4", sessionId: "two", value: "stuck" }),
        turnLabel({ id: "o-two-1", targetId: "two-e1", sessionId: "two", value: "done", source: "human" }),
        score({ id: "o-one", targetId: "one", name: "outcome", value: "stuck" }),
      ],
    });
  });
  after(() => env.restore());

  test("a case per turn: its prompt, its last reply, its turn labels and an id from the session and the prompt", async () => {
    const doc = json(["all-turns", "--where", "agent:turny", "--grain", "turn"]);
    assert.equal(doc.outcome, "created");
    assert.deepEqual(doc.where, {
      matched: 2,
      empty: 0,
      alreadyIn: 0,
      noPrompt: 0,
      cases: 3,
      labels: { "outcome@judge": { stuck: 1 }, "outcome@human": { done: 1 } },
      grain: "turn",
      turns: 3,
      labelMismatch: 0,
    });
    const cases = byInput(await dataset("all-turns"));
    assert.deepEqual([...cases.keys()].sort(), ["first prompt", "only prompt", "second prompt with [redacted:github-token]"]);
    const first = cases.get("first prompt")!;
    assert.equal(first.id, turnCaseId("two", "two-e1"));
    assert.equal(first.sourceSessionId, "two");
    assert.equal(first.metadata!.turn, 1);
    assert.equal(first.metadata!.inputEventId, "two-e1");
    assert.equal(first.metadata!.outputEventId, "two-e3");
    assert.equal(first.metadata!.output, "first reply");
    assert.deepEqual(first.metadata!.labels, [{ name: "outcome", source: "human", value: "done" }]);
    const second = cases.get("second prompt with [redacted:github-token]")!;
    assert.equal(second.id, turnCaseId("two", "two-e4"));
    assert.equal(second.metadata!.turn, 2);
    assert.deepEqual(second.metadata!.labels, [{ name: "outcome", source: "judge", value: "stuck" }]);
    // A session score is not a turn label.
    const only = cases.get("only prompt")!;
    assert.equal(only.id, turnCaseId("one", "one-e1"));
    assert.equal(only.metadata!.labels, undefined);
  });

  test("a turn's prompt, reply and session title are stored redacted", async () => {
    const ds = await dataset("all-turns");
    assert.doesNotMatch(JSON.stringify(ds), new RegExp(TOKEN));
    const second = byInput(ds).get("second prompt with [redacted:github-token]")!;
    assert.equal(second.metadata!.output, "second reply with [redacted:github-token]");
    assert.equal(second.metadata!.title, "ship it with [redacted:github-token]");
  });

  test("a label term keeps only the turns whose own labels match it", async () => {
    const doc = json(["stuck", "--where", "score.outcome:stuck", "--grain", "turn"]);
    assert.equal(doc.where.matched, 2, "both sessions carry a stuck score");
    assert.equal(doc.where.turns, 3);
    assert.equal(doc.where.labelMismatch, 2);
    assert.equal(doc.where.cases, 1);
    const ds = await dataset("stuck");
    assert.deepEqual(ds!.cases.map((c) => c.id), [turnCaseId("two", "two-e4")]);
    // Negated, it keeps the other turns, in every session the rest of the query matches.
    const not = json(["not-stuck", "--where", "agent:turny -score.outcome@judge:stuck", "--grain", "turn", "--dry-run"]);
    assert.deepEqual([not.where.matched, not.where.labelMismatch, not.where.cases], [2, 1, 2]);
    const text = ok(["dataset", "add", "stuck-text", "--where", "score.outcome:stuck", "--grain", "turn", "--dry-run"]);
    assert.match(text.stdout, /^Matched 2 sessions, 3 turns: 2 whose labels do not match; 1 new case$/m);
    assert.match(text.stdout, /^ {2}outcome@judge \(1 of 1 case\): stuck 1$/m);
  });

  test("a rerun skips the turns already in the dataset and writes nothing", async () => {
    const before = (await dataset("stuck"))!.version;
    const doc = json(["stuck", "--where", "score.outcome:stuck", "--grain", "turn"]);
    assert.equal(doc.outcome, "unchanged");
    assert.equal(doc.where.alreadyIn, 1);
    assert.equal(doc.where.cases, 0);
    assert.equal((await dataset("stuck"))!.version, before);
    // The other turns go into the same dataset beside it, and the stuck turn is not added twice.
    const more = json(["stuck", "--where", "agent:turny", "--grain", "turn"]);
    assert.deepEqual([more.where.alreadyIn, more.where.cases], [1, 2]);
    assert.equal((await dataset("stuck"))!.cases.length, 3);
  });

  test("--sample draws turns", async () => {
    const doc = json(["sampled", "--where", "agent:turny", "--grain", "turn", "--sample", "2", "--seed", "3", "--dry-run"]);
    assert.deepEqual([doc.where.turns, doc.where.unsampled, doc.where.cases], [3, 1, 2]);
  });

  test("session grain is unchanged: no turn keys, the same line", async () => {
    const doc = json(["sessions", "--where", "agent:turny", "--grain", "session"]);
    assert.deepEqual(doc.where, { matched: 2, empty: 0, alreadyIn: 0, noPrompt: 0, cases: 2, labels: { "outcome@judge": { stuck: 1 } } });
    assert.deepEqual(json(["sessions-default", "--where", "agent:turny", "--dry-run"]).where, { ...doc.where });
    const text = ok(["dataset", "add", "sessions-text", "--where", "agent:turny", "--dry-run"]);
    assert.match(text.stdout, /^Matched 2 sessions; 2 new cases$/m);
  });

  test("a rerun moves the cases of the turns it matches to their labels now; a turn it does not match keeps its old ones", async () => {
    const v1 = (await dataset("stuck"))!;
    const byId = (ds: Dataset | undefined, id: string) => ds!.cases.find((c) => c.id === id)!;
    const first = turnCaseId("two", "two-e1");
    const only = turnCaseId("one", "one-e1");
    // A person moves the first turn of "two" to stuck, and the judge labels the turn of "one", which had no label.
    await seed(env.dataHome, {
      scores: [
        turnLabel({ id: "o-two-1b", targetId: "two-e1", sessionId: "two", value: "stuck", source: "human", ts: Date.parse("2026-11-03T00:00:00Z") }),
        turnLabel({ id: "o-one-1", targetId: "one-e1", sessionId: "one", value: "done" }),
      ],
    });
    const dry = json(["stuck", "--where", "agent:turny", "--grain", "turn", "--dry-run"]);
    assert.deepEqual([dry.outcome, dry.where.alreadyIn, dry.where.cases, dry.where.labelsChanged], ["dry-run", 3, 0, 2]);
    const dryText = ok(["dataset", "add", "stuck", "--where", "agent:turny", "--grain", "turn", "--dry-run"]);
    assert.match(dryText.stdout, /^Matched 2 sessions, 3 turns: 3 already in stuck; 0 new cases; labels changed on 2$/m);
    assert.match(dryText.stdout, /^Would add 0 cases to stuck \(3 cases\) and change the labels on 2 cases$/m);
    assert.equal((await dataset("stuck"))!.version, v1.version);
    // The label term matches the first turn of "two" alone: the turn of "one" keeps no labels.
    const human = json(["stuck", "--where", "score.outcome@human:stuck", "--grain", "turn"]);
    assert.equal(human.outcome, "created");
    assert.deepEqual([human.where.turns, human.where.labelMismatch, human.where.alreadyIn, human.where.cases, human.where.labelsChanged], [2, 1, 1, 0, 1]);
    const v2 = (await dataset("stuck"))!;
    assert.deepEqual(byId(v2, first).metadata!.labels, [{ name: "outcome", source: "human", value: "stuck" }]);
    assert.deepEqual(unlabelled(byId(v2, first)), unlabelled(byId(v1, first)));
    assert.deepEqual(byId(v2, only), byId(v1, only));
    // Every turn: the turn of "one" moves, then nothing is left to move.
    assert.equal(json(["stuck", "--where", "agent:turny", "--grain", "turn"]).where.labelsChanged, 1);
    assert.deepEqual(byId(await dataset("stuck"), only).metadata!.labels, [{ name: "outcome", source: "judge", value: "done" }]);
    const again = json(["stuck", "--where", "agent:turny", "--grain", "turn"]);
    assert.deepEqual([again.outcome, again.where.labelsChanged], ["unchanged", undefined]);
    assert.deepEqual(byId(await dataset("stuck", v1.version), first).metadata!.labels, [{ name: "outcome", source: "human", value: "done" }]);
  });

  test("usage and store errors", () => {
    const noWhere = cli(["dataset", "add", "x", "--grain", "turn", "--case", '{"input":"a"}']);
    assert.equal(noWhere.status, 2);
    assert.match(noWhere.stderr, /--grain requires --where <QUERY>/);
    const mixed = cli(["dataset", "add", "x", "--where", "score.outcome:stuck OR agent:turny", "--grain", "turn"]);
    assert.equal(mixed.status, 2);
    assert.match(mixed.stderr, /cannot share an `OR` or `-` group with other keys/);
    // The same query is fine at session grain.
    ok(["dataset", "add", "x", "--where", "score.outcome:stuck OR agent:turny", "--dry-run"]);
    const memory = cli(["dataset", "add", "x", "--where", "agent:turny", "--grain", "turn", "--json"], { CODING_SH_STORE_URL: "sqlite://:memory:" });
    // The same refusal as judge label --grain turn.
    assert.equal(memory.status, 1);
    const err = JSON.parse(memory.stderr) as { reason: string; message: string };
    assert.equal(err.reason, "unsupported_store");
    assert.match(err.message, /--grain turn reads the turns view of the SQLite index/);
  });
});

describe("dataset add --where cap", () => {
  let env: TmpEnv;
  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, { sessions: Array.from({ length: 1001 }, (_, i) => session(`bulk-${String(i).padStart(4, "0")}`, { agent: "bulk" })) });
  });
  after(() => env.restore());

  test("refuses more than 1000 new cases and names the way out; a sample under the cap runs", () => {
    const r = cli(["dataset", "add", "big", "--where", "agent:bulk"]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--where matches 1001 sessions to add, more than the 1000 one add takes: narrow the query or pass --sample <N>/);
    // These sessions have no events, so none has a prompt: nothing is written.
    const doc = JSON.parse(ok(["dataset", "add", "big", "--where", "agent:bulk", "--sample", "5", "--json"]).stdout) as WhereDoc;
    assert.equal(doc.outcome, "empty");
    assert.equal(doc.where.noPrompt, 5);
    assert.equal(doc.where.unsampled, 996);
  });
});
