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
import { FileEvalStore } from "../../src/datasets/store.ts";
import type { Dataset } from "../../src/datasets/types.ts";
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
  where: { matched: number; empty: number; seed?: number; unsampled?: number; alreadyIn: number; noPrompt: number; cases: number; labels: Record<string, Record<string, number>> };
}

const score = (over: Partial<Score> & Pick<Score, "id" | "targetId" | "value">): Score => ({ target: "session", sessionId: over.targetId, name: "failure", dataType: "categorical", source: "judge", by: "test", ts: Date.parse("2026-11-02T00:00:00Z"), ...over });

describe("dataset add --where", () => {
  let env: TmpEnv;
  let config: string;

  const json = (args: string[]): WhereDoc => JSON.parse(ok(["dataset", "add", ...args, "--json"]).stdout) as WhereDoc;
  const dataset = async (id: string): Promise<Dataset | undefined> => {
    const index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    try {
      return await new FileEvalStore({ env: process.env, index }).getDataset(id);
    } finally {
      await index.close();
    }
  };
  const sources = (ds: Dataset | undefined) => (ds?.cases ?? []).map((c) => c.sourceSessionId).sort();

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

  test("exp compare splits the cases it made by label", () => {
    // The new version fixes the tool errors and nothing else; the old one fixes nothing. The task
    // gets the case metadata (envelope), so it can read each case's failure label.
    const fix = join(env.root, "fix.mjs");
    writeFileSync(
      fix,
      `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const e=JSON.parse(s);const f=(e.metadata?.labels??[]).find(l=>l.name==="failure");
process.stdout.write(JSON.stringify({fixed:process.env.MODEL==="new"&&f?.value==="tool-error"}))});\n`,
    );
    const task = (model: string) => JSON.stringify({ kind: "command", command: process.execPath, args: [fix], envelope: true, env: { MODEL: model } });
    const grader = '{"kind":"json-path","name":"fixed","path":"$.fixed","equals":true}';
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
