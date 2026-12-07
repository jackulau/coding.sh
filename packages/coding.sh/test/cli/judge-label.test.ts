// coding.sh judge label: one categorical score per session or turn, picked by a model.
// Every model here is the offline mock or a fake that records what it was sent; no test
// calls a real model API. Each test runs in a sandbox with its own CODING_SH_HOME.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { turnSampleSql } from "../../src/cli/commands/judge-agreement.ts";
import { byModelSql, label } from "../../src/cli/commands/judge-label.ts";
import type { AgentEvent, Session } from "../../src/core/types.ts";
import type { ChatProvider, ChatRequest, ChatResponse } from "../../src/judge/providers.ts";
import { findSessions } from "../../src/query/run.ts";
import { runSql } from "../../src/query/sql.ts";
import { parseWhere } from "../../src/query/where.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");
const CATS = "bug,feature,question";

function ev(sessionId: string, n: number, kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent {
  return { id: `${sessionId}-e${n}`, v: 0, sessionId, ts: T0 + n * 1000, agent: "claude-code", kind, payload };
}

/** A session with one prompt and one reply, the same length for every id of the same length. */
function oneTurn(id: string, prompt: string, extra: Partial<Session> = {}): { session: Session; events: AgentEvent[] } {
  return {
    session: mkSession(id, T0, { model: "model-a", ...extra }),
    events: [ev(id, 1, "user.message", { text: prompt }), ev(id, 2, "assistant.message", { text: "done" })],
  };
}

interface Fake extends ChatProvider {
  reqs: ChatRequest[];
}

/** A model that records each request and answers what `answer` returns (an object is sent as JSON). */
function fake(answer: (req: ChatRequest) => unknown = () => ({ category: "bug", reason: "it fixes a bug" }), usage?: ChatResponse["usage"]): Fake {
  const reqs: ChatRequest[] = [];
  return {
    name: "fake",
    model: "unpriced-test-model",
    params: {},
    reqs,
    async complete(req) {
      reqs.push(req);
      const body = answer(req);
      const res: ChatResponse = { text: typeof body === "string" ? body : JSON.stringify(body), model: "unpriced-test-model" };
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
    assert.match(r.json.next[2], /review create kind-check --where .?has:score\.kind@judge.? --config kind --sample 30 --stratify kind$/);
    assert.match(r.json.next[3], /review next kind-check$/);
    assert.match(r.json.next[4], /judge agreement kind$/);
    // The next step slices by the most common label, and that query finds the labelled sessions.
    assert.match(r.json.next[5], /sessions --where .?score\.kind@judge:bug.?$/);
    // The last step splits sessions, failures and cost by the label.
    assert.match(r.json.next[6], /stats --by .?score:kind@judge.?$/);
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

    // The check for turns: a SQL sample of the judged turns (the same number from each category,
    // label hidden), score add on each, then judge agreement --grain turn.
    assert.ok(r.json.next.some((x: string) => / sql .*PARTITION BY string_value/.test(x)), r.json.next.join("\n"));
    assert.ok(r.json.next.some((x: string) => /score add event:<EVENT> kind <VALUE>$/.test(x)));
    assert.ok(r.json.next.some((x: string) => /judge agreement kind --grain turn$/.test(x)));
    const sample = await sql(sb, turnSampleSql("kind", 1));
    assert.equal(sample.length, 2, "one turn from each of bug and feature");
    assert.deepEqual(new Set(sample.map((x) => x[3])).size, 2);
    assert.ok(sample.every((x) => ["s1-e1", "s1-e4", "s2-e1"].includes(String(x[3]))));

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
    assert.match(text.stderr, /Stopped at --max-usd \$4\.00: the next call would pass it, so 2 sessions were left unlabelled/);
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
    const r = await runCmd({ run: (c) => label(c, { provider: model }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: CATS.split(","), "max-usd": 1 }, json: true, signal: ctl.signal });
    assert.equal(r.error?.reason, "canceled", String(r.error));
    assert.equal(r.error.exitCode, 130);
    assert.equal(r.error.message, "Canceled after 1 session was labelled; their scores are stored");
    // main() prints the error of an interrupted command only when it names a next step.
    assert.match(r.error.next.join("\n"), /again/);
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
      [{ "categories-file": "missing.json" }, "invalid_argument", /--categories-file missing\.json: can't read it/],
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
});
