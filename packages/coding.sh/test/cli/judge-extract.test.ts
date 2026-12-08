// coding.sh judge extract: one typed field per session or turn, filled in by a model and
// stored as a judge score. Every model here is the offline mock or a fake that records what
// it was sent; no test calls a real model API. Each test runs in a sandbox with its own
// CODING_SH_HOME.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { extract } from "../../src/cli/commands/judge-extract.ts";
import { label } from "../../src/cli/commands/judge-label.ts";
import type { AgentEvent, Session } from "../../src/core/types.ts";
import { FIELD_SYSTEM } from "../../src/judge/field.ts";
import type { ChatProvider, ChatRequest, ChatResponse } from "../../src/judge/providers.ts";
import { findSessions } from "../../src/query/run.ts";
import { runSql } from "../../src/query/sql.ts";
import { parseWhere, scoreClauseText } from "../../src/query/where.ts";
import { addScore, addScoreConfig } from "../../src/scores/scores.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");
const RAN_TESTS = { type: "yes-no", prompt: "Did the agent run the tests?" };

function ev(sessionId: string, n: number, kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent {
  return { id: `${sessionId}-e${n}`, v: 0, sessionId, ts: T0 + n * 1000, agent: "claude-code", kind, payload };
}

function oneTurn(id: string, prompt: string, extra: Parameters<typeof mkSession>[2] = {}): { session: Session; events: AgentEvent[] } {
  return {
    session: mkSession(id, T0, { model: "model-a", ...extra }),
    events: [ev(id, 1, "user.message", { text: prompt }), ev(id, 2, "assistant.message", { text: "done" })],
  };
}

async function seedTurns(...items: { session: Session; events: AgentEvent[] }[]): Promise<void> {
  await sb.seed(
    items.map((x) => x.session),
    items.flatMap((x) => x.events),
  );
}

interface Fake extends ChatProvider {
  reqs: ChatRequest[];
}

/** A model that records each request and answers what `answer` returns (an object is sent as JSON). */
function fake(answer: (req: ChatRequest) => unknown = () => ({ value: true, abstain: false, reason: "it ran npm test" }), model = "unpriced-test-model"): Fake {
  const reqs: ChatRequest[] = [];
  return {
    name: "fake",
    model,
    params: {},
    reqs,
    async complete(req) {
      reqs.push(req);
      const body = answer(req);
      const res: ChatResponse = { text: typeof body === "string" ? body : JSON.stringify(body), model };
      return res;
    },
  };
}

function run(provider: ChatProvider | undefined, flags: Record<string, string | number | boolean | string[]>, name = "ran-tests") {
  const deps = provider ? { provider } : {};
  return runCmd({ run: (c) => extract(c, deps) }, sb, { action: "extract", positionals: [name], flags: { where: "agent:claude-code", ...RAN_TESTS, ...flags }, json: true });
}

function dbPath(): string {
  return join(sb.env.CODING_SH_HOME!, "index.db");
}

/** The ids of the sessions a --where query finds in the sandbox's index. */
async function matching(where: string): Promise<string[]> {
  const index = await SqliteIndexStore.open(dbPath());
  try {
    return (await findSessions(index, parseWhere(where))).sessions.map((s) => s.id).sort();
  } finally {
    await index.close();
  }
}

async function sql(query: string): Promise<unknown[][]> {
  return (await runSql(dbPath(), query, { limit: 1000, timeoutMs: 30_000 })).rows;
}

async function config(body: Record<string, unknown>): Promise<void> {
  const index = await SqliteIndexStore.open(dbPath());
  try {
    await index.migrate();
    await addScoreConfig(index, body, T0);
  } finally {
    await index.close();
  }
}

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  // Every store this test opens is under the sandbox, never ~/.coding.sh.
  assert.ok(sb.env.CODING_SH_HOME && sb.env.CODING_SH_HOME.startsWith(sb.root), "CODING_SH_HOME must be a temp dir");
});
afterEach(() => sb.cleanup());

describe("judge extract", () => {
  test("a yes/no field is a boolean judge score with its version, and --where finds the sessions by it", async () => {
    await seedTurns(oneTurn("s1", "run the tests please"), oneTurn("s2", "fix the typo"), oneTurn("s3", "run npm test"));
    const model = fake((req) => ({ value: req.user.includes("typo") ? "no" : true, abstain: false, reason: "from the prompt" }));

    const r = await run(model, { "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    assert.equal(r.json.dataType, "boolean");
    assert.equal(r.json.extracted, 3);
    assert.equal(r.json.abstained, 0);
    assert.deepEqual(r.json.summary, { yes: 2, no: 1 });
    assert.match(r.json.judgeVersion, /^extract:ran-tests@[0-9a-f]{12}$/);
    // The model is asked the question in the field's type, with the guarded system text.
    assert.equal(model.reqs[0]!.system, FIELD_SYSTEM);
    assert.match(model.reqs[0]!.user, /^Field: ran-tests\nQuestion about this session: Did the agent run the tests\?\nAnswer type: yes or no\./);
    assert.deepEqual((model.reqs[0]!.jsonSchema!.properties as Record<string, unknown>).value, { type: "boolean" });

    const rows = await sql("SELECT target, target_id, session_id, data_type, value, source, judge_version FROM scores WHERE name = 'ran-tests' ORDER BY target_id");
    assert.deepEqual(
      rows.map((x) => x.slice(0, 6)),
      [
        ["session", "s1", "s1", "boolean", 1, "judge"],
        ["session", "s2", "s2", "boolean", 0, "judge"],
        ["session", "s3", "s3", "boolean", 1, "judge"],
      ],
    );
    assert.ok(rows.every((x) => x[6] === r.json.judgeVersion));

    // The field filters sessions as a --where clause, and the printed next step is that query.
    assert.deepEqual(await matching("score.ran-tests@judge:true"), ["s1", "s3"]);
    assert.deepEqual(await matching("score.ran-tests@judge:false"), ["s2"]);
    assert.match(r.json.next[0], /sessions --where .?score\.ran-tests@judge:true.?$/);
    assert.match(r.json.next[1], /stats --by .?score:ran-tests@judge.?$/);

    // A rerun replaces each score; it never adds a second one.
    const again = await run(fake(), { "max-usd": 1 });
    assert.equal(again.code, 0);
    assert.deepEqual(await sql("SELECT count(*), count(DISTINCT target_id), sum(value) FROM scores WHERE name = 'ran-tests'"), [[3, 3, 2]]);
  });

  test("a number field is numeric; an answer outside --min/--max is abstained and stores nothing", async () => {
    await seedTurns(oneTurn("s1", "count-alpha"), oneTurn("s2", "count-bravo"), oneTurn("s3", "count-charlie"));
    const answers: [string, unknown][] = [
      ["count-alpha", 3],
      ["count-bravo", "12"],
      ["count-charlie", -1],
    ];
    const model = fake((req) => ({ value: answers.find(([k]) => req.user.includes(k))![1], abstain: false, reason: "counted" }));
    const r = await run(model, { type: "number", prompt: "How many files changed?", min: 0, max: 10, "max-usd": 1 }, "files");
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.dataType, "numeric");
    assert.match(model.reqs[0]!.user, /Answer type: a number, from 0 to 10\./);
    assert.equal(r.json.extracted, 1);
    assert.equal(r.json.abstained, 2);
    assert.deepEqual(await sql("SELECT target_id, data_type, value FROM scores WHERE name = 'files'"), [["s1", "numeric", 3]]);
    const s2 = r.json.scores.find((x: { targetId: string }) => x.targetId === "s2");
    assert.deepEqual([s2.abstained, s2.reason], [true, "answered 12, not from 0 to 10: counted"]);
    assert.deepEqual(r.json.summary, { min: 3, mean: 3, max: 3 });
    assert.match(r.json.next[0], /sessions --where .?has:score\.files@judge.?$/);
  });

  test("a text field is a text score, cut to --max-chars", async () => {
    await seedTurns(oneTurn("s1", "add dark mode to the settings page"));
    const model = fake(() => ({ value: "  dark mode for the settings page  ", abstain: false, reason: "the prompt says so" }));
    const r = await run(model, { type: "text", prompt: "What did the user ask for?", "max-chars": 9, "max-usd": 1 }, "ask");
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.dataType, "text");
    assert.match(model.reqs[0]!.user, /Answer type: short text, at most 9 characters\./);
    assert.deepEqual(await sql("SELECT data_type, string_value FROM scores WHERE name = 'ask'"), [["text", "dark mode"]]);
    assert.deepEqual(r.json.summary, { distinct: 1, top: [{ value: "dark mode", n: 1 }] });
    assert.match(r.json.next[0], /sessions --where /);
    assert.deepEqual(await matching(scoreClauseText("ask", "dark mode", "judge")), ["s1"]);
  });

  test("--grain turn stores each answer on the turn's opening user.message event", async () => {
    const s1 = mkSession("s1", T0, { model: "model-a" });
    const s2 = mkSession("s2", T0, { model: "model-b" });
    await sb.seed(
      [s1, s2],
      [
        ev("s1", 1, "user.message", { text: "first prompt: run the tests" }),
        ev("s1", 2, "tool.end", { name: "Bash", ok: true, output: "npm test: 4 passing" }),
        ev("s1", 3, "assistant.message", { text: "first reply" }),
        ev("s1", 4, "user.message", { text: "second prompt: add dark mode" }),
        ev("s1", 5, "assistant.message", { text: "second reply" }),
        ev("s2", 1, "user.message", { text: "only prompt" }),
      ],
    );
    const model = fake((req) => ({ value: req.user.includes("first prompt") ? "yes" : "no", abstain: false, reason: "from the turn" }));
    const r = await run(model, { grain: "turn", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.items, 3);
    assert.match(model.reqs[0]!.user, /Question about this turn 1 of a session: /);
    assert.deepEqual(await sql("SELECT target, target_id, session_id, value FROM scores WHERE name = 'ran-tests' ORDER BY target_id"), [
      ["event", "s1-e1", "s1", 1],
      ["event", "s1-e4", "s1", 0],
      ["event", "s2-e1", "s2", 0],
    ]);
    // A session matches through any of its turns.
    assert.deepEqual(await matching("score.ran-tests@judge:true"), ["s1"]);
    assert.deepEqual(await matching("score.ran-tests@judge:false"), ["s1", "s2"]);
  });

  test("a configured redact pattern in the value or the reason is stored redacted, and never reaches the model", async () => {
    await sb.seed([mkSession("s1", T0)], [ev("s1", 1, "user.message", { text: "deploy with SECRET-abc123 please" })]);
    writeFileSync(join(sb.env.CODING_SH_HOME!, "config.toml"), "[capture]\nredactPatterns = ['SECRET-\\w+']\n");
    const model = fake(() => ({ value: "the key SECRET-def456", abstain: false, reason: "it names SECRET-ghi789" }));
    const r = await run(model, { type: "text", prompt: "Which key was used?", "max-usd": 1 }, "key");
    assert.equal(r.error, undefined, String(r.error));
    assert.doesNotMatch(model.reqs[0]!.user, /SECRET-/);
    const [[value, comment]] = (await sql("SELECT string_value, comment FROM scores WHERE name = 'key'")) as [[string, string]];
    assert.equal(value, "the key [redacted:pattern]");
    assert.equal(comment, "it names [redacted:pattern]");
    assert.doesNotMatch(JSON.stringify(r.json), /SECRET-/);

    // A cached reply is redacted again when it is read back.
    const again = await run(fake(), { type: "text", prompt: "Which key was used?", "max-usd": 1 }, "key");
    assert.equal(again.json.cached, 1);
    assert.deepEqual(await sql("SELECT string_value FROM scores WHERE name = 'key'"), [["the key [redacted:pattern]"]]);
  });

  test("a score config of another type, or narrower bounds, exits 2 before any call", async () => {
    await seedTurns(oneTurn("s1", "a"));
    await config({ name: "ran-tests", dataType: "numeric", min: 0, max: 5 });
    const model = fake();
    const r = await run(model, { "max-usd": 1 });
    assert.equal(r.error?.exitCode, 2);
    assert.equal(r.error?.reason, "invalid_value");
    assert.match(r.error.message, /score config ran-tests is numeric; a yes-no field is stored as boolean/);
    assert.ok(r.error.next.some((x: string) => /score config ran-tests --type boolean$/.test(x)));

    // A number field takes a numeric config's bounds, and is refused bounds wider than them.
    const wide = await run(model, { type: "number", prompt: "How many?", max: 9, "max-usd": 1 });
    assert.equal(wide.error?.exitCode, 2);
    assert.match(wide.error.message, /allows from 0 to 5; the field asks for at most 9/);
    assert.equal(model.reqs.length, 0);
    const fits = await run(fake(() => ({ value: 7, abstain: false, reason: "seven" })), { type: "number", prompt: "How many?", "max-usd": 1 });
    assert.equal(fits.code, 0);
    assert.equal(fits.json.abstained, 1, "7 is outside the config's 0 to 5");
  });

  test("judge scores of another type under the name, such as judge label's, exit 2 and stay as they are", async () => {
    await seedTurns(oneTurn("s1", "a"), oneTurn("s2", "b"));
    const labelled = await runCmd({ run: (c) => label(c) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature"], provider: "mock", "max-usd": 1 }, json: true });
    assert.equal(labelled.code, 0, String(labelled.error));
    const model = fake();
    const r = await run(model, { "max-usd": 1 }, "kind");
    assert.equal(r.error?.exitCode, 2);
    assert.equal(r.error?.reason, "invalid_value");
    assert.match(r.error.message, /^The judge scores named kind are categorical \(judge version label:kind@[0-9a-f]{12}\); a yes-no field is stored as boolean$/);
    assert.equal(model.reqs.length, 0);
    assert.deepEqual(await sql("SELECT data_type, string_value, count(*) FROM scores WHERE name = 'kind' GROUP BY 1, 2"), [["categorical", "bug", 2]]);

    // So does this field's own scores under another --type.
    await run(fake(), { "max-usd": 1 });
    const retyped = await run(fake(), { type: "number", prompt: "How many?", "max-usd": 1 });
    assert.equal(retyped.error?.exitCode, 2);
    assert.match(retyped.error.message, /are boolean \(judge version extract:ran-tests@/);
  });

  test("refuses to run without --max-usd, and --dry-run calls no model", async () => {
    await seedTurns(oneTurn("s1", "a"), oneTurn("s2", "b"));
    const model = fake();
    const noCap = await run(model, {});
    assert.equal(noCap.error?.reason, "missing_argument");
    assert.match(noCap.error.message, /--max-usd/);
    const dry = await run(model, { "dry-run": true });
    assert.equal(dry.code, 0);
    assert.equal(dry.json.dryRun, true);
    assert.equal(dry.json.calls, 2);
    assert.ok(dry.json.estimatedUsd > 0);
    assert.equal(model.reqs.length, 0);
    assert.deepEqual(await sql("SELECT count(*) FROM scores"), [[0]]);
  });

  test("a rerun on the same text is served from the cache; another prompt asks again", async () => {
    await seedTurns(oneTurn("s1", "first"), oneTurn("s2", "second"));
    assert.equal((await run(fake(), { "max-usd": 1 })).json.calls, 2);

    const second = fake();
    const r = await run(second, { "max-usd": 1 });
    assert.equal(second.reqs.length, 0);
    assert.equal(r.json.cached, 2);
    assert.equal(r.json.extracted, 2);
    assert.equal(r.json.spentUsd, 0);

    const third = fake();
    await run(third, { "max-usd": 1, prompt: "Did the agent run the linter?" });
    assert.equal(third.reqs.length, 2);
  });

  test("an abstained answer removes the earlier answer on that item", async () => {
    await seedTurns(oneTurn("s1", "first"), oneTurn("s2", "second"));
    await run(fake(), { "max-usd": 1 });
    assert.deepEqual(await matching("score.ran-tests@judge:true"), ["s1", "s2"]);
    // New text in s2 changes its input hash, so only s2 is asked again, and the model abstains.
    await sb.seed([], [ev("s2", 3, "assistant.message", { text: "a later reply" })]);
    const model = fake(() => ({ value: null, abstain: true, reason: "can't tell" }));
    const r = await run(model, { "max-usd": 1 });
    assert.equal(model.reqs.length, 1);
    assert.equal(r.json.abstained, 1);
    assert.equal(r.json.removed, 1);
    assert.deepEqual(await matching("score.ran-tests@judge:true"), ["s1"]);
    assert.deepEqual(await matching("has:score.ran-tests"), ["s1"]);
  });

  test("the mock fills every type offline and for free", async () => {
    await seedTurns(oneTurn("s1", "a"));
    const yes = await run(undefined, { provider: "mock", "max-usd": 0.000001 });
    assert.equal(yes.code, 0, String(yes.error));
    assert.deepEqual(yes.json.summary, { yes: 1, no: 0 });
    const n = await run(undefined, { provider: "mock", type: "number", prompt: "How many?", min: 2, max: 8, "max-usd": 1 }, "count");
    assert.deepEqual(n.json.summary, { min: 2, mean: 2, max: 2 });
    const t = await run(undefined, { provider: "mock", type: "text", prompt: "What?", "max-usd": 1 }, "what");
    assert.deepEqual(t.json.summary, { distinct: 1, top: [{ value: "mock value", n: 1 }] });
  });

  test("a query that matches no sessions exits not_found and says there is nothing to extract from", async () => {
    await seedTurns(oneTurn("s1", "run the tests"));
    const r = await run(fake(), { where: "agent:codex", "max-usd": 1 });
    assert.equal(r.error?.reason, "not_found");
    assert.equal(r.error.message, 'No sessions match "agent:codex": there is nothing to extract from');
  });

  test("checks its flags before it opens the store", async () => {
    const flags = (f: Record<string, string | number | boolean>) => runCmd({ run: (c) => extract(c) }, sb, { action: "extract", positionals: ["f"], flags: { where: "x", "dry-run": true, ...f } });
    assert.equal((await flags({ prompt: "q" })).error?.reason, "missing_argument");
    assert.equal((await flags({ type: "date", prompt: "q" })).error?.reason, "invalid_argument");
    assert.equal((await flags({ type: "number" })).error?.reason, "missing_argument");
    assert.equal((await flags({ type: "yes-no", prompt: "q", min: 0 })).error?.reason, "invalid_argument");
    assert.equal((await flags({ type: "number", prompt: "q", min: 5, max: 1 })).error?.reason, "invalid_argument");
    assert.equal((await flags({ type: "number", prompt: "q", "max-chars": 10 })).error?.reason, "invalid_argument");
    assert.equal((await flags({ type: "text", prompt: "q", "max-chars": 4001 })).error?.reason, "invalid_argument");
    const missing = await runCmd({ run: (c) => extract(c) }, sb, { action: "extract", positionals: [], flags: { where: "x", type: "text", prompt: "q", "dry-run": true } });
    assert.equal(missing.error?.reason, "missing_argument");
  });
});

describe("judge extract --grain turn: a score term in --where is checked against each turn's own labels", () => {
  test("has:score.<name>@judge fills the field on the 2 judged turns, not every turn of their sessions", async () => {
    // Three sessions of two turns each (6 turns), with a judge label on s1's second turn and s2's first.
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    for (const id of ["s1", "s2", "s3"]) {
      sessions.push(mkSession(id, T0, { model: "model-a" }));
      events.push(ev(id, 1, "user.message", { text: `first prompt of ${id}` }), ev(id, 2, "assistant.message", { text: "done" }));
      events.push(ev(id, 3, "user.message", { text: `second prompt of ${id}` }), ev(id, 4, "assistant.message", { text: "done" }));
    }
    await sb.seed(sessions, events);
    const index = await SqliteIndexStore.open(dbPath());
    try {
      for (const targetId of ["s1-e3", "s2-e1"]) await addScore(index, { target: "event", targetId, name: "kind", dataType: "categorical", value: "bug" }, { by: "judge", source: "judge", now: T0 });
    } finally {
      await index.close();
    }

    const dry = await run(undefined, { provider: "mock", where: "has:score.kind@judge", grain: "turn", "dry-run": true });
    assert.equal(dry.error, undefined, String(dry.error));
    assert.deepEqual([dry.json.grain, dry.json.matched, dry.json.items], ["turn", 2, 2]);
    const r = await run(undefined, { provider: "mock", where: "has:score.kind@judge", grain: "turn", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(await sql("SELECT target, target_id FROM scores WHERE name = 'ran-tests' ORDER BY target_id"), [
      ["event", "s1-e3"],
      ["event", "s2-e1"],
    ]);
  });
});
