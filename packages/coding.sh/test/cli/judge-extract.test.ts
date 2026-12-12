// coding.sh judge extract: one typed field per session or turn, filled in by a model and
// stored as a judge score. Every model here is the offline mock or a fake that records what
// it was sent; no test calls a real model API. Each test runs in a sandbox with its own
// CODING_SH_HOME.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { parseArgs } from "../../src/cli/args.ts";
import * as judgeCmd from "../../src/cli/commands/judge.ts";
import { extract } from "../../src/cli/commands/judge-extract.ts";
import { label, statsStep, type LabelDeps } from "../../src/cli/commands/judge-label.ts";
import * as reviewCmd from "../../src/cli/commands/review.ts";
import * as sessionsCmd from "../../src/cli/commands/sessions.ts";
import * as sqlCmd from "../../src/cli/commands/sql.ts";
import * as statsCmd from "../../src/cli/commands/stats.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { findCommand } from "../../src/cli/registry.ts";
import { localDate } from "../../src/core/outline.ts";
import type { AgentEvent, Session } from "../../src/core/types.ts";
import { FIELD_SYSTEM } from "../../src/judge/field.ts";
import type { ChatProvider, ChatRequest, ChatResponse } from "../../src/judge/providers.ts";
import { findSessions } from "../../src/query/run.ts";
import { runSql } from "../../src/query/sql.ts";
import { parseWhere, scoreClauseText } from "../../src/query/where.ts";
import * as scoreCmd from "../../src/scores/cli.ts";
import { addScore, addScoreConfig } from "../../src/scores/scores.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { mkSession, runCmd, sandbox, shellWords, type Sandbox } from "./_cmd.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");
const DAY = 86_400_000;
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

/** A model that records each request and answers what `answer` returns (an object is sent as JSON), reporting `usage` when given. */
function fake(answer: (req: ChatRequest) => unknown = () => ({ value: true, abstain: false, reason: "it ran npm test" }), model = "unpriced-test-model", usage?: ChatResponse["usage"]): Fake {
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
      if (usage) res.usage = usage;
      return res;
    },
  };
}

/** Runs judge extract; `now`, when given, is the clock it runs at. */
function run(provider: ChatProvider | undefined, flags: Record<string, string | number | boolean | string[]>, name = "ran-tests", now?: number) {
  const deps: LabelDeps = provider ? { provider } : {};
  if (now !== undefined) deps.now = () => now;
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
    assert.match(r.json.next.at(-1), /stats --by .?score:ran-tests@judge.? --where .?has:score\.ran-tests@judge agent:claude-code.?( --since \S+)?( --per week)?$/);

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

  test("a run --max-usd stopped prints the command that answers the rest, which runs as printed and pays for no answer twice", async () => {
    await seedTurns(oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six"));
    sb.env.SHELL = "/bin/sh";
    const argv = ["judge", "extract", "ran-tests", "--where", "agent:claude-code", "--type", "yes-no", "--prompt", RAN_TESTS.prompt, "--max-usd", "7"];
    // Each reply reports a million input tokens: $3 at the fallback rates for an unpriced model, and
    // after the first reply each call is estimated at that plus 200 reply tokens, $3.003.
    const usage = { inputTokens: 1_000_000, outputTokens: 0 };
    const model = fake(undefined, undefined, usage);
    const r = await runCmd({ run: (c) => extract(c, { provider: model }) }, sb, { action: "extract", positionals: ["ran-tests"], flags: { where: "agent:claude-code", ...RAN_TESTS, "max-usd": 7 }, json: true, argv });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 1);
    assert.equal(model.reqs.length, 2);
    assert.equal(r.json.stopped, true);
    assert.equal(r.json.left, 1);
    const { rest } = r.json;
    assert.equal(rest.items, 1);
    assert.ok(Math.abs(rest.estimatedUsd - 3.003) < 0.001, `estimated ${rest.estimatedUsd}`);
    assert.equal(rest.maxUsd, 10.01);
    assert.equal(rest.command, cliCommand(sb.env, [...argv.slice(0, -2), "--max-usd", "10.01"]));
    assert.equal(r.json.next[0], rest.command);

    // The command as printed: the two answers are cached, so only the third item is asked.
    const [, , action, ...args] = shellWords(rest.command);
    const { flags, positionals } = parseArgs(args, findCommand("judge")!.actions!.find((a) => a.name === action)!.flags!);
    const again = fake(undefined, undefined, usage);
    const done = await runCmd({ run: (c) => extract(c, { provider: again }) }, sb, { action, positionals, flags, json: true });
    assert.equal(done.error, undefined, String(done.error));
    assert.equal(done.code, 0);
    assert.equal(again.reqs.length, 1);
    assert.equal(done.json.cached, 2);
    assert.equal(done.json.calls, 1);
    assert.equal(done.json.left, 0);
    assert.equal(done.json.rest, undefined);
    assert.equal(done.json.extracted, 3);
  });

  test("run in-process with no command line, the rest command keeps --sample and --seed, and the text says what the rest costs", async () => {
    await seedTurns(oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six"), oneTurn("s4", "task ten"));
    const flags = { "max-usd": 0.001, sample: 3, seed: 2 };
    const model = fake();
    const r = await run(model, flags);
    assert.equal(r.code, 1);
    // The first call's estimate already passes the cap, so no call is made.
    assert.equal(model.reqs.length, 0);
    const { rest } = r.json;
    assert.equal(rest.items, 3);
    assert.ok(rest.estimatedUsd > 0.001, `estimated ${rest.estimatedUsd}`);
    assert.equal(rest.maxUsd, Math.ceil((0.001 + rest.estimatedUsd) * 100) / 100);
    const kept = ["judge", "extract", "ran-tests", "--where", "agent:claude-code", "--type", "yes-no", "--prompt", RAN_TESTS.prompt, "--sample", "3", "--seed", "2"];
    assert.equal(rest.command, cliCommand(sb.env, [...kept, "--max-usd", rest.maxUsd.toFixed(2)]));
    assert.equal(r.json.next[0], rest.command);

    const text = await runCmd({ run: (c) => extract(c, { provider: model }) }, sb, { action: "extract", positionals: ["ran-tests"], flags: { where: "agent:claude-code", ...RAN_TESTS, ...flags } });
    assert.equal(text.code, 1);
    assert.match(text.stderr, /Stopped at --max-usd \$0\.0010: the next call would pass it, so 3 sessions were left unanswered \(about \$0\.\d{4} more\)\. Answers already made are cached\./);
    assert.ok(text.stderr.includes(`Answer the rest:\n    ${rest.command}\n`), text.stderr);
    assert.doesNotMatch(text.stderr, /Raise --max-usd/);
  });

  test("Ctrl-C during a call stops the run, and the step is the command to run again", async () => {
    await seedTurns(oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six"));
    const argv = ["judge", "extract", "ran-tests", "--where", "agent:claude-code", "--type", "yes-no", "--prompt", RAN_TESTS.prompt, "--max-usd", "1"];
    // Ctrl-C lands while the call `at` (0-based) is in flight, which rejects as fetch does.
    const interrupted = (at: number, withArgv: boolean) => {
      const ctl = new AbortController();
      const model = fake();
      const answer = model.complete.bind(model);
      model.complete = async (req) => {
        if (model.reqs.length < at) return answer(req);
        ctl.abort();
        throw new DOMException("This operation was aborted", "AbortError");
      };
      return runCmd({ run: (c) => extract(c, { provider: model }) }, sb, { action: "extract", positionals: ["ran-tests"], flags: { where: "agent:claude-code", ...RAN_TESTS, "max-usd": 1 }, json: true, signal: ctl.signal, argv: withArgv ? argv : undefined });
    };
    // With a command line it is that command; in-process it is built from the flags, the same here.
    // The second run reads s1's answer from the cache and is stopped on its first call, for s2.
    for (const [at, withArgv] of [[1, true], [0, false]] as const) {
      const r = await interrupted(at, withArgv);
      assert.equal(r.error?.reason, "canceled", String(r.error));
      assert.equal(r.error.exitCode, 130);
      assert.equal(r.error.message, "Canceled after 1 session was answered; their scores are stored");
      assert.match(r.error.next[0], /again/);
      assert.equal(r.error.next[1], cliCommand(sb.env, argv));
    }
    assert.deepEqual(await sql("SELECT count(*) FROM scores WHERE name = 'ran-tests'"), [[1]]);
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

describe("judge extract: the printed steps run as printed", () => {
  /**
   * Runs a printed step in this process: its words as sh passes them (each test sets SHELL, so the
   * steps are printed for sh on every platform), parsed with the command's or the action's flags as
   * the CLI parses them.
   */
  async function runPrinted(line: string) {
    const [bin, cmd, ...args] = shellWords(line);
    assert.equal(bin, "coding.sh", line);
    const spec = findCommand(cmd!);
    const mod = ({ judge: judgeCmd, review: reviewCmd, score: scoreCmd, sql: sqlCmd, stats: statsCmd, sessions: sessionsCmd } as const)[cmd as "judge"];
    assert.ok(spec && mod, line);
    const act = spec.actions?.find((a) => a.name === args[0]);
    const { flags, positionals } = parseArgs(act ? args.slice(1) : args, (act ?? spec).flags ?? []);
    const r = await runCmd(mod, sb, { action: act?.name, flags, positionals, json: true });
    assert.equal(r.error, undefined, `${line}: ${String(r.error)}`);
    return r;
  }

  /** Answers every pending item of the queue as a person would, with `value` of its session. */
  async function answerByHand(queue: string, value: (sessionId: string) => string): Promise<number> {
    let done = 0;
    for (;;) {
      const r = await runCmd(reviewCmd, sb, { action: "next", positionals: [queue], json: true });
      assert.equal(r.error, undefined, String(r.error));
      const it = r.json.next;
      if (!it) return done;
      const d = await runCmd(reviewCmd, sb, { action: "done", positionals: [queue, String(it.item), value(it.targetId)], json: true });
      assert.equal(d.error, undefined, String(d.error));
      done++;
    }
  }

  test("a yes/no field: a boolean config, a stratified queue, the review and an agreement report", async () => {
    sb.env.SHELL = "/bin/sh";
    await seedTurns(...["s1", "s2", "s3", "s4", "s5", "s6"].map((id) => oneTurn(id, `prompt of ${id}`)));
    // The mock answers yes on every session.
    const r = await run(undefined, { provider: "mock", "max-usd": 1 }, "ran-tests", T0 + DAY);
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.json.summary, { yes: 6, no: 0 });
    const next: string[] = r.json.next;
    assert.deepEqual(
      next.map((x) => shellWords(x).slice(1, 3).join(" ")),
      ["sessions --where", "score config", "review create", "review next", "judge agreement", "stats --by"],
    );
    // There is no config, so the first step makes a boolean one: judge extract refuses any other type.
    assert.deepEqual(shellWords(next[1]!), ["coding.sh", "score", "config", "ran-tests", "--type", "boolean"]);
    assert.deepEqual(shellWords(next[2]!), ["coding.sh", "review", "create", "ran-tests-check", "--where", "has:score.ran-tests@judge -has:score.ran-tests@human", "--config", "ran-tests", "--sample", "30", "--stratify", "ran-tests"]);
    assert.deepEqual(shellWords(next[3]!), ["coding.sh", "review", "next", "ran-tests-check"]);
    assert.deepEqual(shellWords(next[4]!), ["coding.sh", "judge", "agreement", "ran-tests"]);
    // judge agreement, run first, prints the same boolean config.
    const early = await runPrinted(next[4]!);
    assert.equal(early.json.verdict, "too-few");
    assert.ok(early.json.next.includes(next[1]), early.json.next.join("\n"));
    for (const line of next.slice(1, 4)) await runPrinted(line);
    // A person says s5 and s6 ran no tests.
    assert.equal(await answerByHand("ran-tests-check", (id) => (id === "s5" || id === "s6" ? "false" : "true")), 6);
    const report = await runPrinted(next[4]!);
    assert.equal(report.json.n, 6);
    assert.equal(report.json.agreement, 4 / 6);
    assert.deepEqual(report.json.confusions.map((x: { judge: string; human: string; count: number }) => [x.judge, x.human, x.count]), [["true", "false", 2]]);

    // The field extracted again with the config in place: no config step, and the check goes on
    // with a new queue (the first has nothing left), which judge extract still accepts.
    const again = await run(undefined, { provider: "mock", "max-usd": 1 }, "ran-tests", T0 + DAY);
    assert.equal(again.error, undefined, String(again.error));
    assert.deepEqual(shellWords(again.json.next[1]).slice(1, 4), ["review", "create", "ran-tests-check-2"]);
  });

  test("a number field: a numeric config, a queue a person scores, and judge agreement for how far apart the numbers are", async () => {
    sb.env.SHELL = "/bin/sh";
    await seedTurns(oneTurn("s1", "count-alpha"), oneTurn("s2", "count-bravo"), oneTurn("s3", "count-charlie"));
    const counts: [string, number][] = [
      ["count-alpha", 3],
      ["count-bravo", 5],
      ["count-charlie", 8],
    ];
    const model = fake((req) => ({ value: counts.find(([k]) => req.user.includes(k))![1], abstain: false, reason: "counted" }));
    const r = await run(model, { type: "number", prompt: "How many files changed?", min: 0, max: 10, "max-usd": 1 }, "files", T0 + DAY);
    assert.equal(r.error, undefined, String(r.error));
    const next: string[] = r.json.next;
    assert.equal(next.length, 6);
    assert.deepEqual(shellWords(next[1]!), ["coding.sh", "score", "config", "files", "--type", "numeric", "--min", "0", "--max", "10"]);
    assert.deepEqual(shellWords(next[2]!), ["coding.sh", "review", "create", "files-check", "--where", "has:score.files@judge -has:score.files@human", "--config", "files", "--sample", "30"]);
    assert.deepEqual(shellWords(next[3]!), ["coding.sh", "review", "next", "files-check"]);
    assert.deepEqual(shellWords(next[4]!), ["coding.sh", "judge", "agreement", "files"]);
    assert.match(next[5]!, / stats --by /);
    // judge agreement, run first, prints the same queue.
    const early = await runPrinted(next[4]!);
    assert.deepEqual([early.json.kind, early.json.verdict, early.json.judged, early.json.n], ["number", "too-few", 3, 0]);
    assert.ok(early.json.next.includes(next[2]) && early.json.next.includes(next[3]), early.json.next.join("\n"));
    for (const line of next.slice(1, 4)) await runPrinted(line);
    // A person counts one more file on s1 and two fewer on s3: the judge is off by 1, 0 and 2.
    const person: Record<string, string> = { s1: "4", s2: "5", s3: "6" };
    assert.equal(await answerByHand("files-check", (id) => person[id]!), 3);
    // The score config's range 0 to 10 gives the tolerance 1: s1 and s2 are within it.
    const gap = await runPrinted(next[4]!);
    assert.deepEqual([gap.json.n, gap.json.meanAbsDiff, gap.json.meanDiff, gap.json.tolerance, gap.json.within], [3, 1, 1 / 3, 1, 2 / 3]);

    // Another tool writes a newer judge number on s1 (6), the person changes s2 to 4, and a second
    // person says 8 on s3: only the newest judge number counts, and two people count as their mean
    // (7). The judge is now off by 2, 1 and 1.
    const [[by]] = (await sql("SELECT \"by\" FROM scores WHERE name = 'files' AND source = 'human' LIMIT 1")) as [[string]];
    const later = Date.now() + DAY;
    const index = await SqliteIndexStore.open(dbPath());
    try {
      const score = (targetId: string, value: number) => ({ target: "session" as const, targetId, name: "files", dataType: "numeric" as const, value });
      await addScore(index, score("s1", 6), { by: "ci-judge", source: "judge", now: later });
      await addScore(index, score("s2", 4), { by, source: "human", now: later });
      await addScore(index, score("s3", 8), { by: "someone-else", source: "human", now: later });
    } finally {
      await index.close();
    }
    const after = (await runPrinted(next[4]!)).json;
    assert.deepEqual([after.n, after.meanAbsDiff, after.meanDiff, after.people], [3, 4 / 3, 4 / 3, 2]);
  });

  test("the stats step keeps --where's scope without its terms on this score, and reaches back to the oldest session", async () => {
    sb.env.SHELL = "/bin/sh";
    await seedTurns(oneTurn("s1", "a"), oneTurn("s2", "b"), oneTurn("x1", "c", { agent: "codex" }));
    // A judge answer on a codex session, which the run's --where leaves out: stats must too.
    const index = await SqliteIndexStore.open(dbPath());
    try {
      await addScore(index, { target: "session", targetId: "x1", name: "ran-tests", dataType: "boolean", value: false }, { by: "judge", source: "judge", now: T0 });
    } finally {
      await index.close();
    }
    // 90 days on: past stats' 30-day default, and past 60 days, so it counts by week.
    const r = await run(undefined, { provider: "mock", where: "agent:claude-code -has:score.ran-tests@judge", "max-usd": 1 }, "ran-tests", T0 + 90 * DAY);
    assert.equal(r.error, undefined, String(r.error));
    const stats: string = r.json.next.at(-1);
    assert.deepEqual(shellWords(stats), ["coding.sh", "stats", "--by", "score:ran-tests@judge", "--where", "has:score.ran-tests@judge agent:claude-code", "--since", localDate(T0), "--per", "week"]);
    const ran = await runPrinted(stats);
    assert.deepEqual(
      ran.json.series.map((x: { key: string; totals: { sessions: number } }) => [x.key, x.totals.sessions]),
      [["true", 2]],
    );

    // 40 days on: --since alone; within 30 days: stats' own window.
    const env = { SHELL: "/bin/sh" };
    const plan = { name: "ran-tests", grain: "session" as const, where: "agent:claude-code" };
    assert.deepEqual(shellWords(statsStep(env, plan, T0, T0 + 40 * DAY, "value").commands[0]!).slice(6), ["--since", localDate(T0)]);
    assert.deepEqual(shellWords(statsStep(env, plan, T0, T0 + DAY, "value").commands[0]!).slice(6), []);
    // A --where that reaches subagents counts each as its own session; with --grain turn, the
    // negated turn terms that never picked a session stay out.
    assert.deepEqual(shellWords(statsStep(env, { ...plan, where: "is:child" }, T0, T0 + DAY, "value").commands[0]!).slice(4), ["--where", "has:score.ran-tests@judge is:child", "--all"]);
    assert.deepEqual(shellWords(statsStep(env, { ...plan, grain: "turn", where: "agent:codex -has:score.kind@human" }, T0, T0 + DAY, "value").commands[0]!).slice(4), ["--where", "has:score.ran-tests@judge agent:codex"]);
  });
});
