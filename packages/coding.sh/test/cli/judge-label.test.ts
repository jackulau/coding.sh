// coding.sh judge label: one categorical score per session or turn, picked by a model.
// Every model here is the offline mock or a fake that records what it was sent; no test
// calls a real model API. Each test runs in a sandbox with its own CODING_SH_HOME.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { parseArgs, UsageError } from "../../src/cli/args.ts";
import * as judgeCmd from "../../src/cli/commands/judge.ts";
import { byModelSql, label } from "../../src/cli/commands/judge-label.ts";
import * as reviewCmd from "../../src/cli/commands/review.ts";
import * as showCmd from "../../src/cli/commands/show.ts";
import * as statsCmd from "../../src/cli/commands/stats.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { findCommand } from "../../src/cli/registry.ts";
import { localDate } from "../../src/core/outline.ts";
import type { AgentEvent, Session } from "../../src/core/types.ts";
import { examplesSystem, LABEL_CONFIDENCE_SYSTEM, LABEL_SYSTEM } from "../../src/judge/label.ts";
import type { ChatProvider, ChatRequest, ChatResponse } from "../../src/judge/providers.ts";
import { findSessions } from "../../src/query/run.ts";
import { runSql } from "../../src/query/sql.ts";
import { parseWhere } from "../../src/query/where.ts";
import { addScore, addScoreConfig } from "../../src/scores/scores.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { mkSession, runCmd, sandbox, shellWords, type Sandbox } from "./_cmd.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");
const CATS = "bug,feature,question";

function ev(sessionId: string, n: number, kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent {
  return { id: `${sessionId}-e${n}`, v: 0, sessionId, ts: T0 + n * 1000, agent: "claude-code", kind, payload };
}

/** A session with one prompt and one reply, the same length for every id of the same length. */
function oneTurn(id: string, prompt: string, extra: Parameters<typeof mkSession>[2] = {}): { session: Session; events: AgentEvent[] } {
  return {
    session: mkSession(id, T0, { model: "model-a", ...extra }),
    events: [ev(id, 1, "user.message", { text: prompt }), ev(id, 2, "assistant.message", { text: "done" })],
  };
}

interface Fake extends ChatProvider {
  reqs: ChatRequest[];
}

/** A model that records each request and answers what `answer` returns (an object is sent as JSON). */
function fake(answer: (req: ChatRequest) => unknown = () => ({ category: "bug", reason: "it fixes a bug" }), usage?: ChatResponse["usage"], model = "unpriced-test-model"): Fake {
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

function run(sb: Sandbox, provider: ChatProvider | undefined, flags: Record<string, string | number | boolean | string[]>, name = "kind") {
  const deps = provider ? { provider } : {};
  return runCmd({ run: (c) => label(c, deps) }, sb, { action: "label", positionals: [name], flags: { where: "agent:claude-code", categories: CATS.split(","), ...flags }, json: true });
}

function dbPath(sb: Sandbox): string {
  return join(sb.env.CODING_SH_HOME!, "index.db");
}

/** The ids of the sessions a --where query finds in the sandbox's index. */
async function matching(sb: Sandbox, where: string): Promise<string[]> {
  const index = await SqliteIndexStore.open(dbPath(sb));
  try {
    return (await findSessions(index, parseWhere(where))).sessions.map((s) => s.id).sort();
  } finally {
    await index.close();
  }
}

async function sql(sb: Sandbox, query: string): Promise<unknown[][]> {
  return (await runSql(dbPath(sb), query, { limit: 1000, timeoutMs: 30_000 })).rows;
}

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  // Every store this test opens is under the sandbox, never ~/.coding.sh.
  assert.ok(sb.env.CODING_SH_HOME && sb.env.CODING_SH_HOME.startsWith(sb.root), "CODING_SH_HOME must be a temp dir");
});
afterEach(() => sb.cleanup());

describe("judge label", () => {
  test("stores one categorical score per session, and the printed SQL joins it to sessions by model", async () => {
    const a = oneTurn("s1", "fix the crash");
    const b = oneTurn("s2", "fix the leak");
    const c = oneTurn("s3", "add a button", { model: "model-b" });
    await sb.seed([a.session, b.session, c.session], [...a.events, ...b.events, ...c.events]);

    // The offline mock answers the first category, so every session is "bug". It is free,
    // so even a cap of a millionth of a dollar labels them all.
    const r = await run(sb, undefined, { provider: "mock", "max-usd": 0.000001 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    assert.equal(r.json.labelled, 3);
    assert.deepEqual(r.json.counts, { bug: 3, feature: 0, question: 0, abstained: 0 });
    assert.equal(r.json.spentUsd, 0);
    assert.match(r.json.next[0], /JOIN sessions/);
    // Then the check against a person's labels: a config for them (there is none yet), a review
    // queue of judged sessions stratified by the label, the review itself, and the comparison.
    assert.match(r.json.next[1], /score config kind --type categorical --categories .?bug,feature,question,abstained.?$/);
    assert.match(r.json.next[2], /review create kind-check --where (['\"]?)has:score\.kind@judge -has:score\.kind@human\1 --config kind --sample 30 --stratify kind$/);
    assert.match(r.json.next[3], /review next kind-check$/);
    assert.match(r.json.next[4], /judge agreement kind$/);
    // The next step slices by the most common label, and that query finds the labelled sessions.
    assert.match(r.json.next[5], /sessions --where .?score\.kind@judge:bug.?$/);
    // The last step splits sessions, failures and cost by the label.
    assert.match(r.json.next[6], /stats --by .?score:kind@judge.? --where .?has:score\.kind@judge agent:claude-code.?( --since \S+)?( --per week)?$/);
    assert.equal(r.json.next.length, 7);
    assert.deepEqual(await matching(sb, "score.kind@judge:bug"), ["s1", "s2", "s3"]);
    assert.deepEqual(await matching(sb, "score.kind:feature"), []);

    const rows = await sql(sb, "SELECT target, target_id, session_id, data_type, string_value, source, judge_version FROM scores WHERE name = 'kind' ORDER BY target_id");
    assert.deepEqual(
      rows.map((x) => x.slice(0, 6)),
      [
        ["session", "s1", "s1", "categorical", "bug", "judge"],
        ["session", "s2", "s2", "categorical", "bug", "judge"],
        ["session", "s3", "s3", "categorical", "bug", "judge"],
      ],
    );
    assert.match(String(rows[0]![6]), /^label:kind@[0-9a-f]{12}$/);
    assert.deepEqual(await sql(sb, byModelSql("kind", "session")), [
      ["model-a", "bug", 2],
      ["model-b", "bug", 1],
    ]);

    // A rerun replaces each score; it never adds a second one.
    const again = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.equal(again.code, 0);
    assert.deepEqual(await sql(sb, "SELECT count(*), count(DISTINCT target_id) FROM scores WHERE name = 'kind'"), [[3, 3]]);
  });

  test("--grain turn labels each turn on its opening user.message event, with that turn's text only", async () => {
    const s1 = mkSession("s1", T0, { model: "model-a" });
    const s2 = mkSession("s2", T0, { model: "model-b" });
    const events = [
      ev("s1", 1, "user.message", { text: "first prompt: the login page crashes" }),
      ev("s1", 2, "tool.end", { name: "Bash", ok: false, output: "npm test failed: 2 failing" }),
      ev("s1", 3, "assistant.message", { text: "first reply" }),
      ev("s1", 4, "user.message", { text: "second prompt: add dark mode" }),
      ev("s1", 5, "assistant.message", { text: "second reply" }),
      ev("s2", 1, "user.message", { text: "only prompt" }),
    ];
    await sb.seed([s1, s2], events);
    const model = fake((req) => ({ category: req.user.includes("dark mode") ? "feature" : "bug", reason: "from the prompt" }));

    const r = await run(sb, model, { grain: "turn", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.items, 3);
    const rows = await sql(sb, "SELECT target, target_id, session_id, string_value FROM scores WHERE name = 'kind' ORDER BY target_id");
    assert.deepEqual(rows, [
      ["event", "s1-e1", "s1", "bug"],
      ["event", "s1-e4", "s1", "feature"],
      ["event", "s2-e1", "s2", "bug"],
    ]);

    // Turn 1 sees its failed tool output and not turn 2's prompt; turn 2 sees neither.
    const turn1 = model.reqs.find((q) => q.user.includes("first prompt"))!;
    const turn2 = model.reqs.find((q) => q.user.includes("second prompt"))!;
    assert.match(turn1.user, /npm test failed/);
    assert.doesNotMatch(turn1.user, /second prompt/);
    assert.doesNotMatch(turn2.user, /first prompt|npm test failed/);
    assert.match(turn2.user, /turn 2 of a session/);

    assert.deepEqual(await sql(sb, byModelSql("kind", "turn")), [
      ["model-a", "bug", 1],
      ["model-a", "feature", 1],
      ["model-b", "bug", 1],
    ]);

    // A turn label is on an event, and a session matches through any of its turns.
    assert.deepEqual(await matching(sb, "score.kind:feature"), ["s1"]);
    assert.deepEqual(await matching(sb, "score.kind@judge:bug"), ["s1", "s2"]);
    assert.deepEqual(await matching(sb, "-score.kind:feature"), ["s2"]);
    assert.deepEqual(await matching(sb, "has:score.kind -score.kind@human:bug"), ["s1", "s2"]);

    // The check for turns: a review queue of the judged turns, the same number from each category,
    // then judge agreement --grain turn.
    assert.ok(r.json.next.some((x: string) => /review create kind-check --grain turn --where (['\"]?)has:score\.kind@judge -has:score\.kind@human\1 --config kind --sample 30 --stratify kind$/.test(x)), r.json.next.join("\n"));
    assert.ok(r.json.next.some((x: string) => /judge agreement kind --grain turn$/.test(x)));
    assert.ok(!r.json.next.some((x: string) => /event:<EVENT>/.test(x)));

    // The text output names the third step, which for turns lists the sessions with such a turn.
    const text = await runCmd({ run: (c) => label(c, { provider: model }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: CATS.split(","), grain: "turn", "max-usd": 1 } });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /List the sessions with a turn labelled bug:\n {2}\S.* sessions --where .?score\.kind@judge:bug.?\n/);
  });

  test("an answer off the list, or no answer, is stored as abstained and counted", async () => {
    const items = [oneTurn("s1", "spam spam"), oneTurn("s2", "fix it now"), oneTurn("s3", "garbled")];
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    const model = fake((req) => {
      if (req.user.includes("spam spam")) return { category: "spam", reason: "looks like spam" };
      if (req.user.includes("garbled")) return "I cannot tell.";
      return { category: "bug", reason: "a fix" };
    });
    const r = await run(sb, model, { "max-usd": 1 });
    assert.equal(r.code, 0);
    assert.equal(r.json.abstained, 2);
    assert.deepEqual(r.json.counts, { bug: 1, feature: 0, question: 0, abstained: 2 });
    const rows = await sql(sb, "SELECT target_id, string_value, comment FROM scores WHERE name = 'kind' ORDER BY target_id");
    assert.deepEqual(
      rows.map((x) => x.slice(0, 2)),
      [
        ["s1", "abstained"],
        ["s2", "bug"],
        ["s3", "abstained"],
      ],
    );
    assert.match(String(rows[0]![2]), /answered "spam", not one of bug, feature, question: looks like spam/);
    assert.match(String(rows[2]![2]), /no category/);
  });

  test("--max-usd stops before the call that would pass it and reports what was left", async () => {
    const items = [oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six")];
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    // Each reply reports a million input tokens: $3 at the fallback rates for an unpriced model.
    const model = fake(undefined, { inputTokens: 1_000_000, outputTokens: 0 });
    const r = await run(sb, model, { "max-usd": 7 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 1);
    assert.equal(model.reqs.length, 2);
    assert.equal(r.json.labelled, 2);
    assert.equal(r.json.left, 1);
    assert.equal(r.json.stopped, true);
    assert.ok(Math.abs(r.json.spentUsd - 6) < 1e-9, String(r.json.spentUsd));
    assert.deepEqual(await sql(sb, "SELECT count(*) FROM scores WHERE name = 'kind'"), [[2]]);

    const text = await runCmd({ run: (c) => label(c, { provider: fake(undefined, { inputTokens: 1_000_000, outputTokens: 0 }) }) }, sb, { action: "label", positionals: ["other"], flags: { where: "agent:claude-code", categories: CATS.split(","), "max-usd": 4 } });
    assert.equal(text.code, 1);
    assert.match(text.stderr, /Stopped at --max-usd \$4\.00: the next call would pass it, so 2 sessions were left unlabelled \(about \$6\.01 more\)\. Labels already made are cached\./);
    // Run in-process with no command line, the rerun is built from the flags: $4 and the $6.006 the rest should cost, rounded up to the cent.
    assert.ok(text.stderr.includes(`Label the rest:\n    ${cliCommand(sb.env, ["judge", "label", "other", "--where", "agent:claude-code", "--categories", CATS, "--max-usd", "10.01"])}\n`), text.stderr);
  });

  test("a run --max-usd stopped names the rerun: the same command, with the cap raised by what the rest should cost", async () => {
    sb.env.SHELL = "/bin/sh";
    const items = [oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six")];
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    // Each call costs $3. Once a reply has shown what the text costs, the next call is estimated at
    // $3.003: its million input tokens, and 200 reply tokens at $15 a million.
    const usage = { inputTokens: 1_000_000, outputTokens: 0 };
    const argv = ["judge", "label", "kind", "--where", "agent:claude-code", "--categories", CATS, "--max-usd", "7"];
    const r = await runCmd({ run: (c) => label(c, { provider: fake(undefined, usage) }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: CATS.split(","), "max-usd": 7 }, json: true, argv });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 1);
    assert.equal(r.json.labelled, 2);
    assert.equal(r.json.rest.items, 1);
    assert.ok(Math.abs(r.json.rest.estimatedUsd - 3.003) < 1e-5, String(r.json.rest.estimatedUsd));
    // $7 and the $3.003 the rest should cost, rounded up to the cent.
    assert.equal(r.json.rest.maxUsd, 10.01);
    assert.equal(r.json.rest.command, cliCommand(sb.env, [...argv.slice(0, -2), "--max-usd", "10.01"]));
    assert.equal(r.json.next[0], r.json.rest.command);

    // The rerun as printed: the two labels made come from the cache, and the third fits under the raised cap.
    const [, , action, ...args] = shellWords(r.json.rest.command);
    const { flags, positionals } = parseArgs(args, findCommand("judge")!.actions!.find((a) => a.name === "label")!.flags!);
    const model = fake(undefined, usage);
    const again = await runCmd({ run: (c) => label(c, { provider: model }) }, sb, { action, flags, positionals, json: true });
    assert.equal(again.error, undefined, String(again.error));
    assert.equal(again.code, 0);
    assert.equal(model.reqs.length, 1);
    assert.equal(again.json.cached, 2);
    assert.equal(again.json.labelled, 3);
    assert.equal(again.json.stopped, false);
    assert.equal(again.json.rest, undefined);
    assert.match(again.json.next[0], /JOIN sessions/);
    assert.deepEqual(await sql(sb, "SELECT count(*) FROM scores WHERE name = 'kind'"), [[3]]);
  });

  test("a run --max-usd stopped before its first label still names the rerun", async () => {
    const items = [oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six")];
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    // Even the first call, estimated from its text alone, costs more than a tenth of a cent.
    const flags = { where: "agent:claude-code", categories: CATS.split(","), "max-usd": 0.001, sample: 3, seed: 2 };
    const model = fake();
    const r = await runCmd({ run: (c) => label(c, { provider: model }) }, sb, { action: "label", positionals: ["kind"], flags, json: true });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 1);
    assert.equal(model.reqs.length, 0);
    assert.equal(r.json.labelled, 0);
    assert.equal(r.json.rest.items, 3);
    assert.ok(r.json.rest.estimatedUsd > 0.001, String(r.json.rest.estimatedUsd));
    // With no command line the rerun keeps the sample: it labels the same three, not every session in scope.
    const cap = r.json.rest.maxUsd.toFixed(2);
    assert.equal(r.json.rest.command, cliCommand(sb.env, ["judge", "label", "kind", "--where", "agent:claude-code", "--categories", CATS, "--sample", "3", "--seed", "2", "--max-usd", cap]));

    const text = await runCmd({ run: (c) => label(c, { provider: fake() }) }, sb, { action: "label", positionals: ["kind"], flags });
    assert.equal(text.code, 1);
    assert.match(text.stderr, /so 3 sessions were left unlabelled/);
    assert.ok(text.stderr.includes(`Label the rest:\n    ${r.json.rest.command}\n`), text.stderr);
    // The steps about the labels made wait for a label.
    assert.doesNotMatch(text.stdout, /Count the labels by model/);
  });

  test("Ctrl-C during a call stops the run, keeps the labels made and says how to finish", async () => {
    const items = [oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six")];
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    // The first call answers; Ctrl-C lands while the second is in flight, which rejects as fetch does.
    const ctl = new AbortController();
    const model = fake();
    const answer = model.complete.bind(model);
    model.complete = async (req) => {
      if (model.reqs.length === 0) return answer(req);
      ctl.abort();
      throw new DOMException("This operation was aborted", "AbortError");
    };
    const argv = ["judge", "label", "kind", "--where", "agent:claude-code", "--categories", CATS, "--max-usd", "1"];
    const r = await runCmd({ run: (c) => label(c, { provider: model }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: CATS.split(","), "max-usd": 1 }, json: true, signal: ctl.signal, argv });
    assert.equal(r.error?.reason, "canceled", String(r.error));
    assert.equal(r.error.exitCode, 130);
    assert.equal(r.error.message, "Canceled after 1 session was labelled; their scores are stored");
    // main() prints the error of an interrupted command only when it names a next step: here, the command as run.
    assert.match(r.error.next[0], /again/);
    assert.equal(r.error.next[1], cliCommand(sb.env, argv));
    assert.deepEqual(await sql(sb, "SELECT count(*) FROM scores WHERE name = 'kind'"), [[1]]);
  });

  test("a rerun on the same text is served from the cache, and changed text is labelled again", async () => {
    const items = [oneTurn("s1", "first"), oneTurn("s2", "second")];
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    const first = fake();
    assert.equal((await run(sb, first, { "max-usd": 1 })).json.calls, 2);

    const second = fake();
    const r = await run(sb, second, { "max-usd": 1 });
    assert.equal(second.reqs.length, 0);
    assert.equal(r.json.cached, 2);
    assert.equal(r.json.labelled, 2);
    assert.equal(r.json.spentUsd, 0);

    // New text in s2 changes its input hash: only s2 is sent to the model.
    await sb.seed([], [ev("s2", 3, "assistant.message", { text: "a later reply" })]);
    const third = fake();
    const r3 = await run(sb, third, { "max-usd": 1 });
    assert.equal(third.reqs.length, 1);
    assert.match(third.reqs[0]!.user, /a later reply/);
    assert.equal(r3.json.cached, 1);

    // Another prompt is another label version: nothing is reused.
    const fourth = fake();
    await run(sb, fourth, { "max-usd": 1, prompt: "What did the user ask for?" });
    assert.equal(fourth.reqs.length, 2);
  });

  test("--dry-run prints the count and the estimate and calls no model", async () => {
    const items = [oneTurn("s1", "first"), oneTurn("s2", "second")];
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    const model = fake();
    const r = await run(sb, model, { "dry-run": true });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    assert.equal(model.reqs.length, 0);
    assert.equal(r.json.dryRun, true);
    assert.equal(r.json.items, 2);
    assert.equal(r.json.calls, 2);
    assert.ok(r.json.estimatedUsd > 0);
    assert.deepEqual(await sql(sb, "SELECT count(*) FROM scores"), [[0]]);

    // With no key and no provider, a dry run still prices the calls.
    const keyless = await run(sb, undefined, { "dry-run": true });
    assert.equal(keyless.code, 0);
    assert.equal(keyless.json.keyless, true);
    assert.equal(keyless.json.provider, "anthropic");
    assert.ok(keyless.json.estimatedUsd > 0);
    // The mock is free, and so is its estimate.
    const mock = await run(sb, undefined, { "dry-run": true, provider: "mock" });
    assert.equal(mock.json.calls, 2);
    assert.equal(mock.json.estimatedUsd, 0);
    // Without --dry-run, the cap and a key are required.
    const noCap = await run(sb, model, {});
    assert.equal(noCap.error?.reason, "missing_argument");
    assert.match(noCap.error.message, /--max-usd/);
    const noKey = await run(sb, undefined, { "max-usd": 1 });
    assert.equal(noKey.error?.reason, "missing_api_key");
    assert.equal(model.reqs.length, 0);
  });

  test("a configured redact pattern never reaches the model or the stored comment", async () => {
    const s1 = mkSession("s1", T0, { model: "model-a" });
    await sb.seed(
      [s1],
      [
        ev("s1", 1, "user.message", { text: "deploy with SECRET-abc123 please" }),
        ev("s1", 2, "tool.end", { name: "Bash", ok: false, output: "auth failed for SECRET-abc123" }),
        ev("s1", 3, "assistant.message", { text: "I used SECRET-abc123" }),
      ],
    );
    writeFileSync(join(sb.env.CODING_SH_HOME!, "config.toml"), "[capture]\nredactPatterns = ['SECRET-\\w+']\n");
    const model = fake(() => ({ category: "bug", reason: "it leaks SECRET-def456" }));
    const r = await run(sb, model, { "max-usd": 1 });
    assert.equal(r.code, 0);
    assert.equal(model.reqs.length, 1);
    const sent = `${model.reqs[0]!.system}\n${model.reqs[0]!.user}`;
    assert.doesNotMatch(sent, /SECRET-/);
    assert.match(sent, /\[redacted:pattern\]/);
    const [[comment]] = (await sql(sb, "SELECT comment FROM scores WHERE name = 'kind'")) as [[string]];
    assert.doesNotMatch(comment, /SECRET-/);
  });

  test("--sample picks a seeded random N: the same seed the same items, another seed others", async () => {
    const items = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"].map((id) => oneTurn(id, `task ${id}`));
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    const picked = async (seed: number): Promise<string[]> => {
      const r = await run(sb, fake(), { sample: 3, seed, "max-usd": 1 }, `pick${seed}`);
      assert.equal(r.code, 0);
      assert.equal(r.json.matched, 8);
      assert.equal(r.json.items, 3);
      return r.json.scores.map((x: { targetId: string }) => x.targetId).sort();
    };
    const a = await picked(1);
    assert.equal(a.length, 3);
    assert.deepEqual(await picked(1), a);
    const others = await Promise.all([2, 3, 4].map(async (seed) => (await picked(seed)).join(",")));
    assert.ok(others.some((x) => x !== a.join(",")), `seeds 2-4 all picked ${a.join(",")}`);
  });

  test("after a run on a sample, it counts the items in scope with an older version's label and prints the command that labels them again", async () => {
    const items = ["s1", "s2", "s3", "s4", "s5"].map((id) => oneTurn(id, `task ${id}`));
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    const a = await run(sb, fake(), { "max-usd": 1, prompt: "Prompt A." });
    assert.equal(a.json.labelled, 5);
    assert.equal(a.json.olderVersion, undefined);

    // Another prompt is another version. It labels a sample of 2; the other 3 in scope keep prompt A's label.
    const b = await run(sb, fake(), { "max-usd": 1, prompt: "Prompt B.", sample: 2, seed: 1 });
    assert.equal(b.error, undefined, String(b.error));
    assert.notEqual(b.json.judgeVersion, a.json.judgeVersion);
    assert.deepEqual([b.json.matched, b.json.items], [5, 2]);
    assert.equal(b.json.olderVersion.items, 3);
    assert.match(b.json.olderVersion.command, /judge label kind --where .?agent:claude-code.? --categories .?bug,feature,question.? --prompt .?Prompt B\..? --max-usd 1$/);
    assert.deepEqual(Object.keys(b.json).slice(-3), ["olderVersion", "scores", "next"]);

    const text = await runCmd({ run: (c) => label(c, { provider: fake() }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: CATS.split(","), "max-usd": 1, prompt: "Prompt B.", sample: 2, seed: 1 } });
    assert.equal(text.code, 0);
    assert.match(text.stderr, /3 sessions in scope still have a kind label from an older judge version; judge agreement counts only this run's\. Label them again with this version:\n {4}.*judge label kind --where .?agent:claude-code.? --categories .?bug,feature,question.? --prompt .?Prompt B\..? --max-usd 1\n/);

    // The printed command: the 2 from the sample come from the cache, and no older label is left.
    const all = await run(sb, fake(), { "max-usd": 1, prompt: "Prompt B." });
    assert.deepEqual([all.json.calls, all.json.cached], [3, 2]);
    assert.equal(all.json.olderVersion, undefined);
  });

  test("--categories-file gives the model a definition for each category, and is another label version", async () => {
    const a = oneTurn("s1", "fix the crash");
    await sb.seed([a.session], a.events);
    writeFileSync(join(sb.env.HOME!, "cats.json"), JSON.stringify([{ name: "bug", definition: "Something\n broke." }, "feature", { name: "question" }]));
    const model = fake();
    const r = await runCmd({ run: (c) => label(c, { provider: model }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", "categories-file": "cats.json", "max-usd": 1 }, json: true });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.json.counts, { bug: 1, feature: 0, question: 0, abstained: 0 });
    assert.match(model.reqs[0]!.user, /\nCategories \(answer exactly one\):\n- bug: Something broke\.\n- feature\n- question\n/);

    // The same categories without definitions: one line, as before, and another version.
    const plain = fake();
    const r2 = await run(sb, plain, { "max-usd": 1 });
    assert.match(plain.reqs[0]!.user, /\nCategories \(answer exactly one\): bug, feature, question\n/);
    assert.notEqual(r2.json.judgeVersion, r.json.judgeVersion);
  });

  test("--categories-file is checked: not with --categories, readable, JSON, a list, short definitions", async () => {
    const home = sb.env.HOME!;
    const r = (flags: Record<string, string | string[] | boolean>) => runCmd({ run: (c) => label(c) }, sb, { action: "label", positionals: ["kind"], flags: { where: "x", "dry-run": true, ...flags } });
    writeFileSync(join(home, "ok.json"), '["a", "b"]');
    writeFileSync(join(home, "bad.json"), "a, b");
    writeFileSync(join(home, "obj.json"), '{"names": ["a", "b"]}');
    writeFileSync(join(home, "num.json"), "[1, 2]");
    writeFileSync(join(home, "long.json"), JSON.stringify([{ name: "a", definition: "x".repeat(501) }, "b"]));
    writeFileSync(join(home, "one.json"), '{"categories": [{"name": "a"}]}');
    const cases: [Record<string, string | string[] | boolean>, string, RegExp][] = [
      [{ "categories-file": "ok.json", categories: ["a", "b"] }, "invalid_argument", /not both/],
      [{ "categories-file": "missing.json" }, "invalid_argument", /--categories-file missing\.json: can't read it \(ENOENT\)\. Make one with judge discover <NAME> --where '<QUERY>' --json > missing\.json, or write a JSON list/],
      [{ "categories-file": "bad.json" }, "invalid_argument", /not JSON/],
      [{ "categories-file": "obj.json" }, "invalid_argument", /a JSON list of categories/],
      [{ "categories-file": "num.json" }, "invalid_argument", /each category is a name/],
      [{ "categories-file": "long.json" }, "invalid_argument", /at most 500 characters/],
      [{ "categories-file": "one.json" }, "missing_argument", /--categories-file needs at least two categories/],
    ];
    for (const [flags, reason, message] of cases) {
      const res = await r(flags);
      assert.equal(res.error?.reason, reason, JSON.stringify(flags));
      assert.match(res.error.message, message);
    }
  });

  test("checks its flags before it opens the store", async () => {
    const r1 = await runCmd({ run: (c) => label(c) }, sb, { action: "label", positionals: ["kind"], flags: { where: "x", categories: ["bug", "abstained"], "dry-run": true } });
    assert.equal(r1.error?.reason, "invalid_argument");
    const r2 = await runCmd({ run: (c) => label(c) }, sb, { action: "label", positionals: ["kind"], flags: { where: "x", categories: ["bug"], "dry-run": true } });
    assert.equal(r2.error?.reason, "missing_argument");
    const r3 = await runCmd({ run: (c) => label(c) }, sb, { action: "label", positionals: ["bad name"], flags: { where: "x", categories: ["a", "b"], "dry-run": true } });
    assert.equal(r3.error?.reason, "invalid_argument");
  });

  test("names a category listed twice, or in two cases, instead of asking for two categories", async () => {
    const home = sb.env.HOME!;
    writeFileSync(join(home, "twice.json"), JSON.stringify([{ name: "bug", definition: "Something broke." }, "feature", " bug"]));
    writeFileSync(join(home, "cased.json"), '{"categories": ["Bug", "feature", "bug"]}');
    const r = (flags: Record<string, string | string[] | boolean>) => runCmd({ run: (c) => label(c) }, sb, { action: "label", positionals: ["kind"], flags: { where: "x", "dry-run": true, ...flags } });
    const cases: [Record<string, string | string[] | boolean>, RegExp][] = [
      [{ categories: ["a", "a"] }, /^--categories lists "a" twice: list each category once$/],
      [{ categories: ["bug", "feature", " bug "] }, /^--categories lists "bug" twice/],
      [{ categories: ["A", "a"] }, /^--categories lists "A" and "a", which differ only in case: the model can't tell them apart, so keep one$/],
      [{ "categories-file": "twice.json" }, /^--categories-file lists "bug" twice/],
      [{ "categories-file": "cased.json" }, /^--categories-file lists "Bug" and "bug", which differ only in case/],
    ];
    for (const [flags, message] of cases) {
      const res = await r(flags);
      assert.equal(res.error?.reason, "invalid_argument", JSON.stringify(flags));
      assert.match(res.error.message, message);
      assert.doesNotMatch(res.error.message, /at least two/);
    }
  });

  test("on sessions older than stats' 30 days, the stats step reaches back to the oldest, scoped to --where, and runs as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    const a = oneTurn("s1", "fix the crash");
    const b = oneTurn("s2", "fix the leak");
    const c = oneTurn("x1", "add a button", { agent: "codex" });
    await sb.seed([a.session, b.session, c.session], [...a.events, ...b.events, ...c.events]);
    const DAY = 86_400_000;
    const at = T0 + 90 * DAY;
    const r = await runCmd({ run: (ctx) => label(ctx, { now: () => at }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: CATS.split(","), provider: "mock", "max-usd": 1 }, json: true });
    assert.equal(r.error, undefined, String(r.error));
    const stats: string = r.json.next.at(-1);
    assert.deepEqual(shellWords(stats), ["coding.sh", "stats", "--by", "score:kind@judge", "--where", "has:score.kind@judge agent:claude-code", "--since", localDate(T0), "--per", "week"]);
    // stats takes every flag as printed, and counts the two labelled sessions.
    const [, , ...args] = shellWords(stats);
    const { flags, positionals } = parseArgs(args, findCommand("stats")!.flags!);
    const ran = await runCmd(statsCmd, sb, { flags, positionals, json: true });
    assert.equal(ran.error, undefined, String(ran.error));
    assert.deepEqual(
      ran.json.series.map((x: { key: string; totals: { sessions: number } }) => [x.key, x.totals.sessions]),
      [["bug", 2]],
    );
  });
});

/** A first-pass model and a stronger one; each answers by the prompt's text. */
function cascade(sb: Sandbox, first: ChatProvider, strong: ChatProvider, flags: Record<string, string | number | boolean | string[]>, opts: { name?: string; json?: boolean } = {}) {
  return runCmd({ run: (c) => label(c, { provider: first, escalate: strong }) }, sb, {
    action: "label",
    positionals: [opts.name ?? "kind"],
    flags: { where: "agent:claude-code", categories: CATS.split(","), "escalate-to": strong.model, ...flags },
    json: opts.json ?? true,
  });
}

/** Seeds sessions s1..sN, each with its own prompt "task <id>". */
async function seedTasks(sb: Sandbox, n: number): Promise<void> {
  const items = Array.from({ length: n }, (_, i) => oneTurn(`s${i + 1}`, `task s${i + 1}`));
  await sb.seed(
    items.map((x) => x.session),
    items.flatMap((x) => x.events),
  );
}

/** A session with two turns: prompts "task <id> turn 1" and "task <id> turn 2", each with a reply. */
function twoTurns(id: string): { session: Session; events: AgentEvent[] } {
  return {
    session: mkSession(id, T0, { model: "model-a", stats: { events: 4, turns: 2 } }),
    events: [1, 2].flatMap((t) => [ev(id, 2 * t - 1, "user.message", { text: `task ${id} turn ${t}` }), ev(id, 2 * t, "assistant.message", { text: "done" })]),
  };
}

/** The id of the task a label prompt is about. */
function taskOf(req: ChatRequest): string {
  return /task (s\d+)/.exec(req.user)?.[1] ?? "";
}

const STRONG = "strong-test-model";

describe("judge label --escalate-to", () => {
  test("an abstained label goes on to the stronger model, whose label is stored under its own judge version", async () => {
    await seedTasks(sb, 3);
    const first = fake((req) => (taskOf(req) === "s3" ? "I cannot tell." : { category: "bug", reason: "a fix" }));
    const strong = fake(() => ({ category: "feature", reason: "adds something" }), undefined, STRONG);
    // --escalate-below 0: no confidence is asked, so only an abstained label goes on.
    const r = await cascade(sb, first, strong, { "max-usd": 1, "escalate-below": 0 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    assert.equal(first.reqs.length, 3);
    assert.equal(first.reqs[0]!.system, LABEL_SYSTEM);
    assert.deepEqual(Object.keys((first.reqs[0]!.jsonSchema as { properties: object }).properties), ["category", "reason"]);
    assert.deepEqual(strong.reqs.map(taskOf), ["s3"]);
    assert.deepEqual(r.json.counts, { bug: 2, feature: 1, question: 0, abstained: 0 });
    assert.equal(r.json.calls, 3);
    assert.deepEqual(
      { unsure: r.json.escalation.unsure, abstained: r.json.escalation.abstained, lowConfidence: r.json.escalation.lowConfidence, escalated: r.json.escalation.escalated, calls: r.json.escalation.calls, model: r.json.escalation.model },
      { unsure: 1, abstained: 1, lowConfidence: 0, escalated: 1, calls: 1, model: STRONG },
    );

    // Provenance: each label's judge version is the version of the model that gave it.
    const strongVersion = r.json.escalation.judgeVersion;
    assert.match(strongVersion, /^label:kind@[0-9a-f]{12}$/);
    assert.notEqual(strongVersion, r.json.judgeVersion);
    const rows = await sql(sb, "SELECT target_id, string_value, source, judge_version FROM scores WHERE name = 'kind' ORDER BY target_id");
    assert.deepEqual(rows, [
      ["s1", "bug", "judge", r.json.judgeVersion],
      ["s2", "bug", "judge", r.json.judgeVersion],
      ["s3", "feature", "judge", strongVersion],
    ]);
    const byId = Object.fromEntries(r.json.scores.map((x: { targetId: string }) => [x.targetId, x]));
    assert.deepEqual([byId.s1.model, byId.s1.escalated, byId.s3.model, byId.s3.escalated], ["unpriced-test-model", false, STRONG, true]);
    // The label keeps its name and source: --where finds it as before.
    assert.deepEqual(await matching(sb, "score.kind@judge:feature"), ["s3"]);
    assert.deepEqual(await matching(sb, "score.kind@judge:bug"), ["s1", "s2"]);

    // With no confidence asked, the first pass is the plain run's: a plain rerun is served from the cache.
    const plain = fake();
    const p = await run(sb, plain, { "max-usd": 1 });
    assert.equal(plain.reqs.length, 0);
    assert.equal(p.json.cached, 3);
    assert.equal(p.json.judgeVersion, r.json.judgeVersion);
  });

  test("--escalate-below sends on a confidence under it or a missing one, and asks both models for one", async () => {
    await seedTasks(sb, 4);
    const conf: Record<string, unknown> = { s1: 0.95, s2: "60%", s4: 0.8 };
    const first = fake((req) => {
      const id = taskOf(req);
      return id in conf ? { category: "bug", reason: "a fix", confidence: conf[id] } : { category: "bug", reason: "a fix" };
    });
    const strong = fake(() => ({ category: "question", reason: "asks", confidence: 0.99 }), undefined, STRONG);
    const r = await cascade(sb, first, strong, { "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    for (const req of [...first.reqs, ...strong.reqs]) {
      assert.equal(req.system, LABEL_CONFIDENCE_SYSTEM);
      assert.deepEqual((req.jsonSchema as { required: string[] }).required, ["category", "reason", "confidence"]);
    }
    // s2 is under the default 0.8 and s3 gave none; s4's 0.8 is not under it.
    assert.deepEqual(strong.reqs.map(taskOf).sort(), ["s2", "s3"]);
    assert.equal(r.json.escalation.escalateBelow, 0.8);
    assert.deepEqual([r.json.escalation.unsure, r.json.escalation.abstained, r.json.escalation.lowConfidence, r.json.escalation.escalated], [2, 0, 2, 2]);
    assert.deepEqual(r.json.counts, { bug: 2, feature: 0, question: 2, abstained: 0 });

    // The threshold is not part of either version: at 0.5 every verdict comes from the cache, s2 is confident, and s3 still goes on.
    const first2 = fake();
    const strong2 = fake(undefined, undefined, STRONG);
    const r2 = await cascade(sb, first2, strong2, { "max-usd": 1, "escalate-below": 0.5 });
    assert.equal(first2.reqs.length + strong2.reqs.length, 0);
    assert.equal(r2.json.cached, 4);
    assert.equal(r2.json.escalation.cached, 1);
    assert.equal(r2.json.escalation.escalated, 1);
    assert.deepEqual(await sql(sb, "SELECT target_id, string_value FROM scores WHERE name = 'kind' ORDER BY target_id"), [
      ["s1", "bug"],
      ["s2", "bug"],
      ["s3", "question"],
      ["s4", "bug"],
    ]);
  });

  test("the cache keeps the two models' verdicts apart", async () => {
    await seedTasks(sb, 2);
    const unsure = () => ({ category: "bug", reason: "maybe", confidence: 0.3 });
    const r1 = await cascade(sb, fake(unsure), fake(() => ({ category: "feature", reason: "x", confidence: 0.9 }), undefined, STRONG), { "max-usd": 1 });
    assert.equal(r1.json.escalation.calls, 2);

    // The same two models again: nothing is called.
    const first = fake(unsure);
    const strong = fake(undefined, undefined, STRONG);
    const r2 = await cascade(sb, first, strong, { "max-usd": 1 });
    assert.equal(first.reqs.length + strong.reqs.length, 0);
    assert.deepEqual([r2.json.cached, r2.json.escalation.cached], [2, 2]);
    assert.deepEqual(r2.json.counts, { bug: 0, feature: 2, question: 0, abstained: 0 });

    // Another stronger model gets none of the first one's verdicts, and the first pass is still cached.
    const other = fake(() => ({ category: "question", reason: "x", confidence: 0.9 }), undefined, "other-strong-model");
    const r3 = await cascade(sb, fake(unsure), other, { "max-usd": 1 });
    assert.equal(other.reqs.length, 2);
    assert.equal(r3.json.cached, 2);
    assert.deepEqual(r3.json.counts, { bug: 0, feature: 0, question: 2, abstained: 0 });
    assert.notEqual(r3.json.escalation.judgeVersion, r1.json.escalation.judgeVersion);

    // The cache is keyed by model, not by pass: the stronger model as the first model gets its own verdicts back.
    const swapped = fake(undefined, undefined, STRONG);
    const r4 = await cascade(sb, swapped, fake(undefined, undefined, "unpriced-test-model"), { "max-usd": 1 });
    assert.equal(swapped.reqs.length, 0);
    assert.equal(r4.json.judgeVersion, r1.json.escalation.judgeVersion);
    assert.deepEqual(r4.json.counts, { bug: 0, feature: 2, question: 0, abstained: 0 });
  });

  test("--max-usd caps both passes together, and a rerun sends on what the cap held back", async () => {
    await seedTasks(sb, 2);
    // Every reply reports a million input tokens: $3 at the fallback rates, on either model.
    const usage = { inputTokens: 1_000_000, outputTokens: 0 };
    const unsure = () => ({ category: "bug", reason: "maybe", confidence: 0.3 });
    const first = fake(unsure, usage);
    const strong = fake(() => ({ category: "feature", reason: "x", confidence: 0.9 }), usage, STRONG);
    // Item one: $3 + $3. Item two: $3 more is $9, and its escalation would make $12.
    const r = await cascade(sb, first, strong, { "max-usd": 10 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 1);
    assert.equal(first.reqs.length, 2);
    assert.equal(strong.reqs.length, 1);
    assert.equal(r.json.stopped, true);
    assert.equal(r.json.labelled, 1);
    assert.equal(r.json.left, 1);
    assert.ok(Math.abs(r.json.spentUsd - 9) < 1e-9, String(r.json.spentUsd));
    assert.ok(Math.abs(r.json.escalation.firstPassUsd - 6) < 1e-9, String(r.json.escalation.firstPassUsd));
    assert.ok(Math.abs(r.json.escalation.spentUsd - 3) < 1e-9, String(r.json.escalation.spentUsd));
    assert.ok(r.json.spentUsd <= 10);
    // The rest is the escalation the cap held back, estimated at $3.003 (200 reply tokens included).
    assert.equal(r.json.rest.items, 1);
    assert.ok(Math.abs(r.json.rest.estimatedUsd - 3.003) < 1e-5, String(r.json.rest.estimatedUsd));
    assert.equal(r.json.rest.maxUsd, 13.01);

    // The held-back item's first label is cached: the rerun makes only its escalation call.
    const first2 = fake(unsure, usage);
    const strong2 = fake(() => ({ category: "feature", reason: "x", confidence: 0.9 }), usage, STRONG);
    const r2 = await cascade(sb, first2, strong2, { "max-usd": 10 });
    assert.equal(r2.code, 0);
    assert.equal(first2.reqs.length, 0);
    assert.equal(strong2.reqs.length, 1);
    assert.equal(r2.json.labelled, 2);
    assert.ok(Math.abs(r2.json.spentUsd - 3) < 1e-9, String(r2.json.spentUsd));
  });

  test("a run --max-usd stopped at an agreement check raises the cap by what the skipped checks cost", async () => {
    await seedTasks(sb, 2);
    const usage = { inputTokens: 1_000_000, outputTokens: 0 };
    const sure = () => ({ category: "bug", reason: "x", confidence: 0.9 });
    // The first labels are made and cached; checking them costs $3 a call on the stronger model.
    await cascade(sb, fake(sure), fake(undefined, undefined, STRONG), { "max-usd": 1 });
    const strong = fake(undefined, usage, STRONG);
    const r = await cascade(sb, fake(sure), strong, { "max-usd": 4, "agreement-sample": 2 });
    assert.equal(r.code, 1);
    assert.equal(strong.reqs.length, 1);
    assert.equal(r.json.left, 0);
    assert.equal(r.json.agreement.skipped, 1);
    // $4 and the $3.003 the skipped check should cost, rounded up to the cent: a rerun under the old cap would stop again.
    assert.equal(r.json.rest.items, 0);
    assert.ok(Math.abs(r.json.rest.estimatedUsd - 3.003) < 1e-5, String(r.json.rest.estimatedUsd));
    assert.equal(r.json.rest.maxUsd, 7.01);

    // Another stronger model has no checks cached, so its run stops at the same place.
    const text = await cascade(sb, fake(sure), fake(undefined, usage, "other-strong-model"), { "max-usd": 4, "agreement-sample": 2 }, { json: false });
    assert.ok(text.stderr.includes("so 1 agreement check was skipped (about $3.00 more)."), text.stderr);

    const again = fake(undefined, usage, STRONG);
    const r2 = await cascade(sb, fake(sure), again, { "max-usd": 7.01, "agreement-sample": 2 });
    assert.equal(r2.code, 0);
    assert.equal(again.reqs.length, 1);
    assert.equal(r2.json.agreement.skipped, 0);
  });

  test("--dry-run estimates both passes: an assumed share of uncached first labels, the known ones as they are", async () => {
    await seedTasks(sb, 4);
    const first = fake();
    const strong = fake(undefined, undefined, STRONG);
    const r = await cascade(sb, first, strong, { "dry-run": true, "agreement-sample": 2 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(first.reqs.length + strong.reqs.length, 0);
    const e = r.json.escalation;
    assert.equal(r.json.calls, 4);
    assert.equal(e.assumedShare, 0.25);
    assert.equal(e.expectedCalls, 1);
    assert.ok(e.firstPassEstimatedUsd > 0);
    // Both models are unpriced, so a call costs the same on either.
    const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);
    near(e.estimatedUsd, e.firstPassEstimatedUsd * 0.25);
    near(e.allStrongEstimatedUsd, e.firstPassEstimatedUsd);
    near(r.json.agreement.expectedCalls, 2 * 0.75);
    near(r.json.agreement.estimatedUsd, (e.firstPassEstimatedUsd / 4) * 2 * 0.75);
    near(r.json.estimatedUsd, e.firstPassEstimatedUsd + e.estimatedUsd + r.json.agreement.estimatedUsd);
    near(e.worstCaseUsd, 2 * e.firstPassEstimatedUsd);

    const text = await cascade(sb, fake(), fake(undefined, undefined, STRONG), { "dry-run": true }, { json: false });
    assert.match(text.stdout, /Escalation to strong-test-model: about 1 call, estimated \$/);
    assert.match(text.stdout, /--max-usd caps all passes together/);
    assert.match(text.stderr, /assumes 25% of the first labels not yet cached go on to strong-test-model/);

    // Once the first labels are cached, the share is known: two of four are unsure.
    const conf: Record<string, number> = { s1: 0.9, s2: 0.9, s3: 0.2, s4: 0.2 };
    await cascade(sb, fake((req) => ({ category: "bug", reason: "x", confidence: conf[taskOf(req)] })), fake(undefined, undefined, STRONG), { "max-usd": 1 });
    const known = await cascade(sb, fake(), fake(undefined, undefined, "other-strong-model"), { "dry-run": true });
    assert.equal(known.json.calls, 0);
    assert.equal(known.json.cached, 4);
    assert.equal(known.json.escalation.expectedCalls, 2);
  });

  test("--agreement-sample labels a seeded sample with both models and reports how often they agree", async () => {
    await seedTasks(sb, 6);
    const first = fake((req) => ({ category: "bug", reason: "x", confidence: taskOf(req) === "s6" ? 0.3 : 0.9 }));
    const strong = fake((req) => ({ category: ["s4", "s5"].includes(taskOf(req)) ? "feature" : "bug", reason: "y", confidence: 0.9 }), undefined, STRONG);
    const r = await cascade(sb, first, strong, { "max-usd": 1, "agreement-sample": 6 });
    assert.equal(r.error, undefined, String(r.error));
    // Five checks and one escalation.
    assert.equal(strong.reqs.length, 6);
    const a = r.json.agreement;
    assert.deepEqual([a.items, a.calls, a.skipped, a.seed], [6, 5, 0, 0]);
    assert.deepEqual([a.confident.n, a.confident.agree, a.unsure.n, a.unsure.agree], [5, 3, 1, 1]);
    assert.equal(a.confident.rate, 0.6);
    assert.ok(a.confident.lo < 0.6 && a.confident.hi > 0.6 && a.confident.lo > 0 && a.confident.hi < 1);
    assert.deepEqual(
      a.disagreements.map((d: { targetId: string; first: string; firstConfidence: number; second: string }) => [d.targetId, d.first, d.firstConfidence, d.second]).sort(),
      [
        ["s4", "bug", 0.9, "feature"],
        ["s5", "bug", 0.9, "feature"],
      ],
    );
    // A next step opens the session of the first disagreement.
    assert.ok(r.json.next.includes(cliCommand(sb.env, ["show", a.disagreements[0].sessionId])), r.json.next.join("\n"));
    // A check does not replace a confident label: s4 keeps the first model's label and version.
    assert.deepEqual(await sql(sb, "SELECT string_value, judge_version FROM scores WHERE name = 'kind' AND target_id = 's4'"), [["bug", r.json.judgeVersion]]);
    assert.equal(r.json.escalation.escalated, 1);

    // A smaller sample is seeded: the same seed checks the same items, from the cache.
    const sample = async (seed: number) => {
      const s = await cascade(sb, fake(), fake(undefined, undefined, STRONG), { "max-usd": 1, "agreement-sample": 3, seed });
      assert.equal(s.json.agreement.calls, 0);
      return s.json.agreement;
    };
    const s1 = await sample(7);
    assert.equal(s1.items, 3);
    assert.equal(s1.confident.n + s1.unsure.n, 3);
    assert.deepEqual(await sample(7), s1);

    const text = await cascade(sb, fake(), fake(undefined, undefined, STRONG), { "max-usd": 1, "agreement-sample": 6 }, { json: false });
    assert.match(text.stdout, /Escalated 1 of 6 sessions to strong-test-model: 1 unsure \(0 abstained, 1 under 0\.8 confidence\)/);
    assert.match(text.stdout, /Cost: first pass \$[0-9.]+, escalation \$[0-9.]+, agreement check \$[0-9.]+; all 6 sessions on strong-test-model alone: about \$[0-9.]+ \(estimated\)/);
    assert.match(text.stdout, /Judge versions: label:kind@[0-9a-f]{12} is unpriced-test-model, label:kind@[0-9a-f]{12} is strong-test-model/);
    assert.match(text.stdout, /strong-test-model gave the same label to 3 of 5 confident first labels \(60%, 95% CI \d+% to \d+%\)/);
    assert.match(text.stdout, /s4: bug \(0\.9\), strong-test-model says feature/);
  });

  test("--agreement-sample at --grain turn names each disagreement by its session's short ref and turn, and a next step shows that turn", async () => {
    const ids = ["a1b2c3d4-1111-4111-8111-111111111111", "b2c3d4e5-2222-4222-8222-222222222222", "c3d4e5f6-3333-4333-8333-333333333333"];
    const items = ids.map(twoTurns);
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    const off = ids[1]!;
    const first = fake(() => ({ category: "bug", reason: "x", confidence: 0.9 }));
    // The stronger model disagrees on one turn only: turn 2 of the second session.
    const strong = fake((req) => ({ category: req.user.includes(`task ${off} turn 2`) ? "feature" : "bug", reason: "y", confidence: 0.9 }), undefined, STRONG);
    const r = await cascade(sb, first, strong, { grain: "turn", "max-usd": 1, "agreement-sample": 6 });
    assert.equal(r.error, undefined, String(r.error));
    const a = r.json.agreement;
    assert.deepEqual([a.items, a.confident.n, a.confident.agree], [6, 6, 5]);
    assert.deepEqual(a.disagreements, [{ target: "event", targetId: `${off}-e3`, sessionId: off, first: "bug", firstConfidence: 0.9, second: "feature", turn: 2 }]);

    // The step that shows the turn comes right after the check against a person's labels.
    const read = cliCommand(sb.env, ["show", off, "--turn", "2"]);
    const check = r.json.next.findIndex((x: string) => /judge agreement kind --grain turn$/.test(x));
    assert.ok(check >= 0, r.json.next.join("\n"));
    assert.equal(r.json.next[check + 1], read);
    // show takes the step as printed, and shows turn 2 of that session.
    const [, cmd, ...args] = shellWords(read);
    assert.equal(cmd, "show");
    const { flags, positionals } = parseArgs(args, findCommand("show")!.flags!);
    const shown = await runCmd(showCmd, sb, { flags, positionals, json: true });
    assert.equal(shown.error, undefined, String(shown.error));
    assert.equal(shown.json.session.id, off);
    assert.equal(shown.json.turn, 2);
    assert.deepEqual(
      shown.json.events.map((e: { id: string }) => e.id),
      [`${off}-e3`, `${off}-e4`],
    );

    // The text names the session by its short ref and the turn by its number, then prints the step.
    const text = await cascade(sb, fake(), fake(undefined, undefined, STRONG), { grain: "turn", "max-usd": 1, "agreement-sample": 6 }, { json: false });
    assert.equal(text.error, undefined, String(text.error));
    assert.match(text.stdout, /^ {2}b2c3d4e5, turn 2: bug \(0\.9\), strong-test-model says feature$/m);
    assert.ok(text.stdout.includes(`Read the first turn the two models disagree on:\n  ${read}\n`), text.stdout);
  });

  test("the mock is a stand-in for both models, offline: an item that ended with an error goes on", async () => {
    const a = oneTurn("s1", "fix the crash");
    const b = oneTurn("s2", "fix the leak", { stats: { toolCalls: 2, toolErrors: 1 } });
    await sb.seed([a.session, b.session], [...a.events, ...b.events]);
    const r = await run(sb, undefined, { provider: "mock", "escalate-to": "mock-strong", "max-usd": 0.000001 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.escalation.provider, "mock");
    assert.equal(r.json.escalation.model, "mock-strong");
    assert.equal(r.json.escalation.escalated, 1);
    assert.equal(r.json.spentUsd, 0);
    const rows = await sql(sb, "SELECT target_id, judge_version FROM scores WHERE name = 'kind' ORDER BY target_id");
    assert.deepEqual(rows, [
      ["s1", r.json.judgeVersion],
      ["s2", r.json.escalation.judgeVersion],
    ]);
  });

  test("checks the cascade flags before it opens the store", async () => {
    const r = (flags: Record<string, string | number | string[] | boolean>) => runCmd({ run: (c) => label(c) }, sb, { action: "label", positionals: ["kind"], flags: { where: "x", categories: ["a", "b"], "dry-run": true, ...flags } });
    const cases: [Record<string, string | number | string[] | boolean>, string, RegExp][] = [
      [{ "escalate-below": 0.5 }, "missing_argument", /^--escalate-below needs --escalate-to <MODEL>/],
      [{ "agreement-sample": 5 }, "missing_argument", /^--agreement-sample needs --escalate-to <MODEL>/],
      [{ "escalate-to": " " }, "invalid_argument", /^--escalate-to needs a model name/],
      [{ "escalate-to": "big", "escalate-below": 1.5 }, "invalid_argument", /^--escalate-below must be a confidence from 0 to 1, got 1\.5/],
      [{ "escalate-to": "big", "escalate-below": -0.1 }, "invalid_argument", /^--escalate-below must be a confidence from 0 to 1/],
      [{ "escalate-to": "big", "agreement-sample": 0 }, "", /^--agreement-sample must be a whole number/],
      [{ "escalate-to": "mock", provider: "mock" }, "invalid_argument", /^--escalate-to names the model the first pass calls \(mock\)/],
    ];
    for (const [flags, reason, message] of cases) {
      const res = await r(flags);
      if (reason) assert.equal(res.error?.reason, reason, JSON.stringify(flags));
      else assert.ok(res.error, JSON.stringify(flags));
      assert.match(res.error.message, message);
    }
  });
});

describe("judge label --examples", () => {
  /** What a person labelled kind: h1 to h3 a bug, h4 and h5 a feature, h6 a question. */
  const PEOPLE: Record<string, string> = { h1: "bug", h2: "bug", h3: "bug", h4: "feature", h5: "feature", h6: "question" };
  const HOUR = 3_600_000;

  interface ByHand {
    target: "session" | "event";
    targetId: string;
    value: string;
    comment?: string;
    by?: string;
  }

  async function byHand(labels: readonly ByHand[]): Promise<void> {
    const index = await SqliteIndexStore.open(dbPath(sb));
    try {
      for (const l of labels) {
        const input: Record<string, string> = { target: l.target, targetId: l.targetId, name: "kind", dataType: "categorical", value: l.value };
        if (l.comment) input.comment = l.comment;
        await addScore(index, input, { by: l.by ?? "ana", source: "human", now: T0 });
      }
    } finally {
      await index.close();
    }
  }

  /** The sessions in PEOPLE with their labels and a comment on each, `extra` sessions, and u1 to u4 on model-b with no label. */
  async function seedLabelled(extra: readonly string[] = []): Promise<void> {
    const items = [...[...Object.keys(PEOPLE), ...extra].map((id) => oneTurn(id, `prompt of ${id}`)), ...["u1", "u2", "u3", "u4"].map((id) => oneTurn(id, `prompt of ${id}`, { model: "model-b" }))];
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    await byHand(Object.entries(PEOPLE).map(([id, value]) => ({ target: "session", targetId: id, value, comment: `why ${id} is a ${value}` })));
  }

  function runAt(provider: ChatProvider, flags: Record<string, string | number | boolean | string[]>, at: number) {
    return runCmd({ run: (c) => label(c, { provider, now: () => at }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: CATS.split(","), ...flags }, json: true });
  }

  function textRun(flags: Record<string, string | number | boolean | string[]>) {
    return runCmd({ run: (c) => label(c, { provider: fake() }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: CATS.split(","), ...flags } });
  }

  const agreement = () => runCmd(judgeCmd, sb, { action: "agreement", positionals: ["kind"], flags: { "min-n": 1 }, json: true });

  async function judged(): Promise<string[]> {
    return (await sql(sb, "SELECT target_id FROM scores WHERE name = 'kind' AND source = 'judge' ORDER BY target_id")).map((row) => String(row[0]));
  }

  test("every prompt shows people's labels and comments inside the examples tags, and the examples are not labelled", async () => {
    await seedLabelled();
    const model = fake();
    const r = await run(sb, model, { "max-usd": 1, examples: 3 });
    assert.equal(r.error, undefined, String(r.error));
    const ex = r.json.examples;
    assert.deepEqual([ex.asked, ex.shown, ex.available, ex.leftOut, ex.seed], [3, 3, 6, 3, 0]);
    // One from each category: each has at least one.
    assert.deepEqual(
      ex.items.map((x: { value: string }) => x.value),
      ["bug", "feature", "question"],
    );
    for (const x of ex.items) assert.deepEqual([x.target, x.sessionId, PEOPLE[x.targetId]], ["session", x.targetId, x.value]);
    const shown: string[] = ex.items.map((x: { targetId: string }) => x.targetId);

    assert.equal(r.json.matched, 10);
    assert.equal(r.json.labelled, 7);
    assert.equal(model.reqs.length, 7);
    for (const req of model.reqs) {
      assert.equal(req.system, examplesSystem(LABEL_SYSTEM));
      const open = req.user.indexOf("<examples>");
      const close = req.user.indexOf("</examples>");
      assert.ok(open > 0 && close > open, req.user);
      for (const id of shown) {
        const at = req.user.indexOf(`<input>\nprompt of ${id}\n</input>`);
        assert.ok(at > open && at < close, `${id} is shown inside the tags`);
        assert.ok(req.user.includes(`The person's label: ${PEOPLE[id]}\nThe person's comment: why ${id} is a ${PEOPLE[id]}\n</example>`), req.user);
        assert.ok(!req.user.slice(close).includes(`prompt of ${id}`), `${id} is not the item`);
      }
      assert.ok(req.user.slice(close).startsWith("</examples>\n\nThe session to label:\n\nThe material is one session.\n\n<input>\nprompt of "), req.user);
    }
    const rest = [...Object.keys(PEOPLE), "u1", "u2", "u3", "u4"].filter((id) => !shown.includes(id)).sort();
    assert.deepEqual(await judged(), rest);

    // judge agreement compares the three labelled items that were not examples; the examples have no judge label.
    const a = await agreement();
    assert.equal(a.error, undefined, String(a.error));
    assert.deepEqual([a.json.judged, a.json.n, a.json.excluded], [7, 3, { noJudge: 3 }]);

    // The text report says what the model sees and how many items were left out.
    const text = await textRun({ "dry-run": true, examples: 3 });
    assert.equal(text.error, undefined, String(text.error));
    assert.match(text.stderr, /The model sees 3 examples people labelled \(bug 1, feature 1, question 1\) with each session\. 3 of the 10 sessions --where matches are examples, left out of the run\./);
  });

  test("an older judge label on an example does not count in judge agreement", async () => {
    await seedLabelled();
    const first = await runAt(fake(), { "max-usd": 1 }, T0 + HOUR);
    assert.equal(first.json.labelled, 10);
    const second = await runAt(fake(), { "max-usd": 1, examples: 3 }, T0 + 2 * HOUR);
    assert.equal(second.error, undefined, String(second.error));
    assert.equal(second.json.labelled, 7);
    assert.notEqual(second.json.judgeVersion, first.json.judgeVersion);
    // Every item the run could label has the new label: there is nothing to label again.
    assert.equal(second.json.olderVersion, undefined);
    const shown: string[] = second.json.examples.items.map((x: { targetId: string }) => x.targetId);
    const rows = await sql(sb, "SELECT target_id, judge_version FROM scores WHERE name = 'kind' AND source = 'judge' ORDER BY target_id");
    assert.equal(rows.length, 10);
    for (const [id, version] of rows) assert.equal(version, shown.includes(String(id)) ? first.json.judgeVersion : second.json.judgeVersion, String(id));

    // The examples' labels are from the older run: judge agreement leaves them out.
    const a = await agreement();
    assert.equal(a.error, undefined, String(a.error));
    assert.deepEqual([a.json.judged, a.json.n, a.json.excluded], [7, 3, { olderVersion: 3 }]);
  });

  test("the same seed picks the same examples and version, other picks another version, and --sample picks from the rest", async () => {
    await seedLabelled();
    const dry = (flags: Record<string, string | number | boolean>) => run(sb, fake(), { "dry-run": true, ...flags });
    const plain = await dry({});
    const byPick = new Map<string, string>();
    for (const seed of [0, 1, 2, 3, 4, 5]) {
      const r = await dry({ examples: 2, seed });
      assert.equal(r.error, undefined, String(r.error));
      const again = await dry({ examples: 2, seed });
      assert.deepEqual(again.json.examples, r.json.examples);
      assert.equal(again.json.judgeVersion, r.json.judgeVersion);
      assert.notEqual(r.json.judgeVersion, plain.json.judgeVersion);
      const ids = r.json.examples.items.map((x: { targetId: string }) => x.targetId).join(",");
      assert.equal(byPick.get(ids) ?? r.json.judgeVersion, r.json.judgeVersion, "the same picks, the same version");
      byPick.set(ids, r.json.judgeVersion);
    }
    assert.ok(byPick.size > 1, "the seeds pick different examples");
    assert.equal(new Set(byPick.values()).size, byPick.size, "other picks, another version");

    // --sample draws from the 8 sessions that are not examples.
    const sampled = await textRun({ "dry-run": true, examples: 2, sample: 3, seed: 1 });
    assert.equal(sampled.error, undefined, String(sampled.error));
    assert.match(sampled.stdout, /^3 sessions to label as kind \(a seeded sample of 8, seed 1\)/m);
    // With all six people's labels shown, a sample of 4 is the four sessions nobody labelled.
    const rest = await run(sb, fake(), { "max-usd": 1, examples: 6, sample: 4 });
    assert.equal(rest.error, undefined, String(rest.error));
    assert.deepEqual(await judged(), ["u1", "u2", "u3", "u4"]);
  });

  test("picks are spread across the categories; ties, abstentions and values off the list are no examples", async () => {
    await seedLabelled(["h7", "h8", "h9"]);
    await byHand([
      { target: "session", targetId: "h7", value: "bug", by: "ana" },
      { target: "session", targetId: "h7", value: "feature", by: "bo" },
      { target: "session", targetId: "h8", value: "abstained" },
      { target: "session", targetId: "h9", value: "chore" },
    ]);
    const counts = (r: { json?: { examples: { items: { value: string }[] } } }) => Object.fromEntries(CATS.split(",").map((k) => [k, r.json!.examples.items.filter((x) => x.value === k).length]));
    const five = await run(sb, fake(), { "dry-run": true, examples: 5 });
    assert.equal(five.error, undefined, String(five.error));
    assert.deepEqual(counts(five), { bug: 2, feature: 2, question: 1 });
    assert.equal(five.json.examples.available, 6);

    // Asked for more than people labelled: the model sees all six, and the run says so.
    const eight = await run(sb, fake(), { "dry-run": true, examples: 8 });
    assert.deepEqual([eight.json.examples.asked, eight.json.examples.shown], [8, 6]);
    assert.deepEqual(counts(eight), { bug: 3, feature: 2, question: 1 });
    const text = await textRun({ "dry-run": true, examples: 8 });
    assert.match(text.stderr, /--examples 8: only 6 sessions have a person's kind label in one of the categories, so the model sees 6/);
  });

  test("with no person's label it exits 2 and names the steps that make them; over 20 is a usage error", async () => {
    const items = [oneTurn("s1", "fix the crash"), oneTurn("s2", "add a page")];
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    // A person's label off the list is no example either.
    await byHand([{ target: "session", targetId: "s1", value: "chore" }]);
    const model = fake();
    const none = await run(sb, model, { "max-usd": 1, examples: 2 });
    assert.equal(none.error?.reason, "not_found");
    assert.equal(none.error.exitCode, 2);
    assert.match(none.error.message, /no session has a person's kind label in bug, feature, question/);
    // An error prints one step: the line names them all, and --json's data has every command.
    assert.deepEqual(none.error.next, ["Label some sessions by hand, then run this again: add the score config kind, then create the review queue kind-check, then label its sessions with review next kind-check. The first step:", none.error.data.steps[0]]);
    const steps: string[] = none.error.data.steps;
    assert.equal(steps.length, 3);
    assert.match(steps[0]!, /score config kind --type categorical --categories .?bug,feature,question,abstained.?$/);
    assert.match(steps[1]!, /review create kind-check --where .?agent:claude-code.? --config kind --sample \d+$/);
    assert.match(steps[2]!, /review next kind-check$/);
    assert.equal(model.reqs.length, 0);
    assert.deepEqual(await judged(), []);

    // With the config in place, the first step is the queue.
    const index = await SqliteIndexStore.open(dbPath(sb));
    try {
      await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "feature", "question", "abstained"] }, T0);
    } finally {
      await index.close();
    }
    const configured = await run(sb, model, { "max-usd": 1, examples: 2 });
    assert.equal(configured.error?.next[0], "Label some sessions by hand, then run this again: create the review queue kind-check, then label its sessions with review next kind-check. The first step:");
    assert.match(configured.error.next[1], /review create kind-check --where .?agent:claude-code.? --config kind --sample \d+$/);

    // Once the judge has labelled, the steps are the check judge label prints: a queue stratified by its label.
    await run(sb, fake(), { "max-usd": 1 });
    const after = await run(sb, model, { "max-usd": 1, examples: 2 });
    assert.equal(after.error?.exitCode, 2);
    assert.deepEqual(after.error.data.steps.length, 2);
    assert.match(after.error.next[1], /review create kind-check --where (['"]?)has:score\.kind@judge -has:score\.kind@human\1 --config kind --sample \d+ --stratify kind$/);
    assert.match(after.error.data.steps[1], /review next kind-check$/);
    assert.equal(model.reqs.length, 0);

    const tooMany = await run(sb, model, { "max-usd": 1, examples: 21 });
    assert.ok(tooMany.error instanceof UsageError, String(tooMany.error));
    assert.match(tooMany.error.message, /--examples is at most 20, got 21/);
    const zero = await run(sb, model, { "max-usd": 1, examples: 0 });
    assert.ok(zero.error instanceof UsageError, String(zero.error));
    assert.match(zero.error.message, /--examples must be a whole number from 1/);
  });

  test("the dry-run estimate and the --max-usd check count the examples in every call", async () => {
    await seedLabelled();
    // The scope is the four sessions nobody labelled: the examples come from outside it.
    const scope = { where: "model:model-b" };
    const plain = await run(sb, fake(), { ...scope, "dry-run": true });
    const shown = await run(sb, fake(), { ...scope, "dry-run": true, examples: 6 });
    assert.equal(shown.error, undefined, String(shown.error));
    assert.deepEqual([plain.json.calls, shown.json.calls, shown.json.examples.shown, shown.json.examples.leftOut], [4, 4, 6, 0]);
    // Each call's estimate counts its reply too, which the examples do not change.
    assert.ok(shown.json.estimatedUsd > plain.json.estimatedUsd * 1.2, `${shown.json.estimatedUsd} vs ${plain.json.estimatedUsd}`);

    // A cap just above what the run without examples spent stops the run with them before its last call.
    const fits = fake();
    const plainRun = await run(sb, fits, { ...scope, "max-usd": 1 });
    assert.deepEqual([fits.reqs.length, plainRun.json.stopped], [4, false]);
    const cap = plainRun.json.spentUsd * 1.01;
    const model = fake();
    const capped = await run(sb, model, { ...scope, "max-usd": cap, examples: 6 });
    assert.equal(capped.error, undefined, String(capped.error));
    assert.equal(capped.json.stopped, true);
    assert.ok(model.reqs.length < 4, String(model.reqs.length));
    assert.ok(capped.json.spentUsd <= cap, `${capped.json.spentUsd} vs ${cap}`);
  });

  test("--grain turn shows turns people labelled on their prompt events", async () => {
    const two = (id: string) => ({
      session: mkSession(id, T0, { model: "model-a" }),
      events: [ev(id, 1, "user.message", { text: `first prompt of ${id}` }), ev(id, 2, "assistant.message", { text: "done" }), ev(id, 3, "user.message", { text: `second prompt of ${id}` }), ev(id, 4, "assistant.message", { text: "done again" })],
    });
    const items = ["t1", "t2", "t3"].map(two);
    await sb.seed(
      items.map((x) => x.session),
      items.flatMap((x) => x.events),
    );
    await byHand([
      { target: "event", targetId: "t1-e3", value: "bug", comment: "the second turn fixed a crash" },
      { target: "event", targetId: "t2-e1", value: "feature", comment: "asked for a page" },
      // A label on a whole session is no turn's label: it is not an example at --grain turn.
      { target: "session", targetId: "t3", value: "question", comment: "a whole session" },
    ]);
    const model = fake();
    const r = await run(sb, model, { "max-usd": 1, grain: "turn", examples: 3 });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(
      r.json.examples.items.map((x: Record<string, string>) => [x.target, x.targetId, x.sessionId, x.value]),
      [
        ["event", "t1-e3", "t1", "bug"],
        ["event", "t2-e1", "t2", "feature"],
      ],
    );
    assert.deepEqual([r.json.examples.shown, r.json.examples.leftOut], [2, 2]);
    assert.equal(model.reqs.length, 4);
    for (const req of model.reqs) {
      const close = req.user.indexOf("</examples>");
      const turn2 = req.user.indexOf("The material is one turn 2 of a session.\n<input>\nsecond prompt of t1\n</input>\n<output>\ndone again\n</output>");
      const turn1 = req.user.indexOf("The material is one turn 1 of a session.\n<input>\nfirst prompt of t2\n</input>\n<output>\ndone\n</output>");
      assert.ok(turn2 > 0 && turn2 < close && turn1 > 0 && turn1 < close, req.user);
      assert.ok(req.user.includes("The person's label: bug\nThe person's comment: the second turn fixed a crash\n</example>"));
      assert.doesNotMatch(req.user, /a whole session/);
    }
    assert.deepEqual(await judged(), ["t1-e1", "t2-e3", "t3-e1", "t3-e3"]);
  });
});

describe("judge label --grain turn: a score term in --where is checked against each turn's own labels", () => {
  /** Three sessions of two turns each (6 turns), with a judge label on 2 of them: s1's second turn and s2's first. */
  async function twoJudgedTurns(): Promise<void> {
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    for (const id of ["s1", "s2", "s3"]) {
      sessions.push(mkSession(id, T0, { model: "model-a" }));
      events.push(ev(id, 1, "user.message", { text: `first prompt of ${id}` }), ev(id, 2, "assistant.message", { text: "done" }));
      events.push(ev(id, 3, "user.message", { text: `second prompt of ${id}` }), ev(id, 4, "assistant.message", { text: "done" }));
    }
    await sb.seed(sessions, events);
    const index = await SqliteIndexStore.open(dbPath(sb));
    try {
      for (const targetId of ["s1-e3", "s2-e1"]) await addScore(index, { target: "event", targetId, name: "kind", dataType: "categorical", value: "bug" }, { by: "judge", source: "judge", now: T0 });
    } finally {
      await index.close();
    }
  }

  test("has:score.<name>@judge picks the 2 judged turns, not every turn of their sessions", async () => {
    await twoJudgedTurns();
    const r = await run(sb, undefined, { provider: "mock", where: "has:score.kind@judge", grain: "turn", "dry-run": true });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.grain, r.json.matched, r.json.items], ["turn", 2, 2]);
    // Under a negation the term keeps every other turn: s1's first, s2's second and both of s3's.
    const rest = await run(sb, undefined, { provider: "mock", where: "-has:score.kind@judge", grain: "turn", "dry-run": true });
    assert.equal(rest.error, undefined, String(rest.error));
    assert.equal(rest.json.matched, 4);
    // Whole sessions still match through any of their turns.
    const sessions = await run(sb, undefined, { provider: "mock", where: "has:score.kind@judge", "dry-run": true });
    assert.deepEqual([sessions.json.grain, sessions.json.matched], ["session", 2]);
  });

  test("a score term in an OR with another key exits 2 with review create's message; at session grain it runs", async () => {
    await twoJudgedTurns();
    const where = "has:score.kind@judge OR agent:codex";
    const r = await run(sb, undefined, { provider: "mock", where, grain: "turn", "dry-run": true });
    assert.equal(r.error?.exitCode, 2);
    assert.equal(r.error.message, "--where: with --grain turn a score.<name> clause is checked against each turn's labels, so it cannot share an `OR` or `-` group with other keys at character 1");
    const review = await runCmd(reviewCmd, sb, { action: "create", positionals: ["kind-check"], flags: { where, config: "kind", grain: "turn" } });
    assert.equal(review.error?.exitCode, 2);
    assert.equal(review.error.message, r.error.message);
    const sessions = await run(sb, undefined, { provider: "mock", where, "dry-run": true });
    assert.equal(sessions.error, undefined, String(sessions.error));
    assert.equal(sessions.json.matched, 2);
  });

  test("a turn query whose score terms leave no turn exits not_found", async () => {
    await twoJudgedTurns();
    // s1 has a judged turn and a turn with no label, but no turn has both.
    const index = await SqliteIndexStore.open(dbPath(sb));
    try {
      await addScore(index, { target: "event", targetId: "s1-e1", name: "mood", dataType: "categorical", value: "calm" }, { by: "ana", source: "human", now: T0 });
    } finally {
      await index.close();
    }
    const r = await run(sb, undefined, { provider: "mock", where: "has:score.kind@judge has:score.mood", grain: "turn", "dry-run": true });
    assert.equal(r.error?.reason, "not_found");
    assert.equal(r.error.message, 'None of the 2 turns of the sessions "has:score.kind@judge has:score.mood" matches has the labels it asks for: there is nothing to label');
  });
});
