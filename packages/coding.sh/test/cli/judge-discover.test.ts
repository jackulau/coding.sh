// coding.sh judge discover: notes on a seeded sample, grouped into the categories judge
// label applies. Every model here is the offline mock or a fake that records what it was
// sent; no test calls a real model API. Each test runs in a sandbox with its own
// CODING_SH_HOME.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { discover, labelCap } from "../../src/cli/commands/judge-discover.ts";
import { label } from "../../src/cli/commands/judge-label.ts";
import type { AgentEvent, Session } from "../../src/core/types.ts";
import { LABEL_SYSTEM } from "../../src/judge/label.ts";
import type { ChatProvider, ChatRequest, ChatResponse } from "../../src/judge/providers.ts";
import { runSql } from "../../src/query/sql.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");

function ev(sessionId: string, n: number, kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent {
  return { id: `${sessionId}-e${n}`, v: 0, sessionId, ts: T0 + n * 1000, agent: "claude-code", kind, payload };
}

/** A session with one prompt and one reply; `errors` tool errors make the mock's note differ. */
function oneTurn(id: string, prompt: string, errors = 0): { session: Session; events: AgentEvent[] } {
  return {
    session: mkSession(id, T0, { model: "model-a", stats: { toolCalls: errors ? 3 : 0, toolErrors: errors } }),
    events: [ev(id, 1, "user.message", { text: prompt }), ev(id, 2, "assistant.message", { text: "done" })],
  };
}

async function seed(sb: Sandbox, items: { session: Session; events: AgentEvent[] }[]): Promise<void> {
  await sb.seed(
    items.map((x) => x.session),
    items.flatMap((x) => x.events),
  );
}

const isGroup = (req: ChatRequest) => !!(req.jsonSchema?.properties as Record<string, unknown> | undefined)?.categories;

interface Fake extends ChatProvider {
  reqs: ChatRequest[];
}

/**
 * A model that records each request. A note request gets `note(req)`; the grouping gets
 * `group(req)`, by default one category holding every note. An object is sent as JSON.
 */
function fake(opts: { note?: (req: ChatRequest) => unknown; group?: (req: ChatRequest) => unknown; usage?: ChatResponse["usage"] } = {}): Fake {
  const reqs: ChatRequest[] = [];
  const allNotes = (req: ChatRequest) => ({ categories: [{ name: "all", definition: "Every note.", notes: [...req.user.matchAll(/^\[(\d+)\] /gm)].map((m) => Number(m[1])) }] });
  return {
    name: "fake",
    model: "unpriced-test-model",
    params: {},
    reqs,
    async complete(req) {
      reqs.push(req);
      const body = isGroup(req) ? (opts.group ?? allNotes)(req) : (opts.note ?? (() => ({ note: "the agent ran no tests" })))(req);
      const res: ChatResponse = { text: typeof body === "string" ? body : JSON.stringify(body), model: "unpriced-test-model" };
      if (opts.usage) res.usage = opts.usage;
      return res;
    },
  };
}

type Flags = Record<string, string | number | boolean | string[]>;

function run(sb: Sandbox, provider: ChatProvider | undefined, flags: Flags, opts: { name?: string; json?: boolean } = {}) {
  const deps = provider ? { provider } : {};
  return runCmd({ run: (c) => discover(c, deps) }, sb, { action: "discover", positionals: [opts.name ?? "failure"], flags: { where: "agent:claude-code", ...flags }, json: opts.json ?? true });
}

async function sql(sb: Sandbox, query: string): Promise<unknown[][]> {
  return (await runSql(join(sb.env.CODING_SH_HOME!, "index.db"), query, { limit: 1000, timeoutMs: 30_000 })).rows;
}

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  // Every store this test opens is under the sandbox, never ~/.coding.sh.
  assert.ok(sb.env.CODING_SH_HOME && sb.env.CODING_SH_HOME.startsWith(sb.root), "CODING_SH_HOME must be a temp dir");
});
afterEach(() => sb.cleanup());

describe("judge discover", () => {
  test("proposes categories with counts and examples, stores nothing, and prints the judge label command", async () => {
    await seed(sb, [oneTurn("s1", "a", 2), oneTurn("s2", "b"), oneTurn("s3", "c", 1), oneTurn("s4", "d", 4), oneTurn("s5", "e")]);
    // The mock notes how each session ended: three with tool errors, two without. It is free.
    const r = await run(sb, undefined, { provider: "mock", "max-usd": 0.000001 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    assert.equal(r.json.items, 5);
    assert.equal(r.json.calls, 6);
    assert.equal(r.json.spentUsd, 0);
    assert.deepEqual(
      r.json.categories.map((c: { name: string; count: number; examples: { sessionId: string }[] }) => [c.name, c.count, c.examples.map((e) => e.sessionId)]),
      [
        ["mock-1", 3, ["s1", "s3", "s4"]],
        ["mock-2", 2, ["s2", "s5"]],
        ["other", 0, []],
      ],
    );
    assert.match(r.json.categories[0].definition, /some tool errors/);
    assert.deepEqual(
      r.json.notes.map((n: { targetId: string; category: string }) => [n.targetId, n.category]),
      [
        ["s1", "mock-1"],
        ["s2", "mock-2"],
        ["s3", "mock-1"],
        ["s4", "mock-1"],
        ["s5", "mock-2"],
      ],
    );
    assert.equal(r.json.next.length, 1);
    // The mock costs nothing, so the label run is estimated at nothing and capped at a cent, not at this run's --max-usd.
    assert.equal(r.json.labelEstimatedUsd, 0);
    assert.match(r.json.next[0], /judge label failure --where agent:claude-code --categories "?mock-1,mock-2,other"? --provider mock --max-usd 0\.01$/);
    // Nothing is stored: the labels come from judge label.
    assert.deepEqual(await sql(sb, "SELECT count(*) FROM scores"), [[0]]);

    const text = await run(sb, undefined, { provider: "mock", "max-usd": 1 }, { json: false });
    assert.equal(text.code, 0);
    assert.match(text.stdout, /^2 categories from 5 notes on failure: 6 model calls, 0 cached, \$0\.0000 of \$1\.00\n/);
    assert.match(text.stdout, /\n {2}mock-1 {2}3 {2}The items whose mock note reads: ended; some tool calls; some tool errors\n {13}e\.g\. s1, s3, s4\n/);
    assert.match(text.stdout, /\n {2}other {3}0 {2}Fits none of the other categories\.\n/);
    assert.match(text.stdout, /Label all 5 sessions the query matches with these categories, estimated \$0\.0000 \(add --dry-run to check the cost first\):\n {2}\S+ judge label failure --where agent:claude-code --categories "?mock-1,mock-2,other"? --provider mock --max-usd 0\.01\n/);
    assert.match(text.stderr, /The estimate prices each noted session's label call and scales the mean to all 5; --max-usd is twice it, rounded up to a cent\./);
  });

  test("the judge label command's --max-usd covers every match, not this run's cap", async () => {
    // 30 sessions alike; discover notes 5 of them under a cap far below what labelling all 30 costs.
    const long = "x".repeat(4000);
    await seed(sb, Array.from({ length: 30 }, (_, i) => oneTurn(`s${String(i).padStart(2, "0")}`, `${long} ${i}`)));
    const model = fake({ note: (req) => (req.system === LABEL_SYSTEM ? { category: "all", reason: "it fits" } : { note: "the agent ran no tests" }) });
    const found = await run(sb, model, { sample: 5, "max-usd": 0.05 });
    assert.equal(found.error, undefined, String(found.error));
    assert.equal(found.code, 0);
    assert.equal(found.json.items, 5);
    const cap = Number(/ --max-usd (\S+)$/.exec(found.json.next[0])?.[1]);
    assert.equal(cap, labelCap(found.json.labelEstimatedUsd));
    assert.ok(cap > 0.05, `a cap of ${cap} is above discover's own`);

    // The estimate from 5 matches judge label's own for all 30 (the sessions are alike), and the cap leaves room over it.
    const labelFlags = { where: "agent:claude-code", categories: ["all", "other"], "max-usd": cap };
    const dry = await runCmd({ run: (c) => label(c, { provider: model }) }, sb, { action: "label", positionals: ["failure"], flags: { ...labelFlags, "dry-run": true }, json: true });
    assert.equal(dry.error, undefined, String(dry.error));
    assert.equal(dry.json.items, 30);
    assert.ok(Math.abs(found.json.labelEstimatedUsd - dry.json.estimatedUsd) < dry.json.estimatedUsd * 0.01, `${found.json.labelEstimatedUsd} is close to ${dry.json.estimatedUsd}`);
    assert.ok(cap > 1.9 * dry.json.estimatedUsd, `a cap of ${cap} leaves room over ${dry.json.estimatedUsd}`);

    // The printed command labels all 30 without stopping at its cap.
    const labelled = await runCmd({ run: (c) => label(c, { provider: model }) }, sb, { action: "label", positionals: ["failure"], flags: labelFlags, json: true });
    assert.equal(labelled.error, undefined, String(labelled.error));
    assert.equal(labelled.code, 0);
    assert.equal(labelled.json.labelled, 30);
    assert.equal(labelled.json.stopped, false);

    const text = await run(sb, model, { sample: 5, "max-usd": 0.05 }, { json: false });
    assert.match(text.stdout, /Label all 30 sessions the query matches with these categories, estimated \$0\.\d{4} \(add --dry-run to check the cost first\):\n {2}\S+ judge label failure --where agent:claude-code --categories "?all,other"? --max-usd (\S+)\n/);
    assert.equal(Number(/ --max-usd (\S+)\n/.exec(text.stdout)?.[1]), cap);
    assert.match(text.stderr, /scales the mean to all 30; --max-usd is twice it/);
  });

  test("labelCap is twice the estimate, rounded up to a cent, at least a cent", () => {
    assert.equal(labelCap(0), 0.01);
    assert.equal(labelCap(0.001), 0.01);
    assert.equal(labelCap(0.035), 0.07);
    assert.equal(labelCap(0.0351), 0.08);
    assert.equal(labelCap(1.5), 3);
    assert.equal(labelCap(12.344), 24.69);
  });

  test("judge label --categories-file reads its --json output and gives the model each definition", async () => {
    await seed(sb, [oneTurn("s1", "a", 2), oneTurn("s2", "b"), oneTurn("s3", "c", 1)]);
    const found = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.equal(found.code, 0);
    writeFileSync(join(sb.env.HOME!, "categories.json"), JSON.stringify(found.json));

    const model: Fake = fake({ note: () => ({ category: "mock-1", reason: "it fits" }) });
    const labelled = await runCmd({ run: (c) => label(c, { provider: model }) }, sb, { action: "label", positionals: ["failure"], flags: { where: "agent:claude-code", "categories-file": "categories.json", "max-usd": 1 }, json: true });
    assert.equal(labelled.error, undefined, String(labelled.error));
    assert.equal(labelled.code, 0);
    assert.equal(labelled.json.labelled, 3);
    assert.deepEqual(Object.keys(labelled.json.counts), ["mock-1", "mock-2", "other", "abstained"]);
    const user = model.reqs[0]!.user;
    assert.match(user, /Categories \(answer exactly one\):\n- mock-1: The items whose mock note reads: ended; some tool calls; some tool errors\n- mock-2: The items whose mock note reads: ended; no tool calls; no tool errors\n- other: Fits none of the other categories\.\n/);
  });

  test("keeps at most --max-categories, the largest; the rest count as other", async () => {
    await seed(
      sb,
      ["s1", "s2", "s3", "s4", "s5", "s6"].map((id) => oneTurn(id, id)),
    );
    // The model ignores the cap: one category per note, the first holding two.
    const model = fake({ group: () => ({ categories: [{ name: "two", definition: "d", notes: [1, 2] }, ...[3, 4, 5, 6].map((n) => ({ name: `c${n}`, definition: "d", notes: [n] }))] }) });
    const r = await run(sb, model, { "max-usd": 1, "max-categories": 2 });
    assert.equal(r.code, 0);
    assert.deepEqual(
      r.json.categories.map((c: { name: string; count: number }) => [c.name, c.count]),
      [
        ["two", 2],
        ["c3", 1],
        ["other", 3],
      ],
    );
    assert.equal(r.json.overCap, 3);
    assert.match(model.reqs.at(-1)!.user, /Make at most 2 categories\./);
    const text = await run(sb, model, { "max-usd": 1, "max-categories": 2 }, { json: false });
    assert.match(text.stderr, /The model proposed 3 categories past --max-categories 2; their sessions count as other\./);
  });

  test("--max-usd holds back the grouping call: it stops the notes so the grouping still fits", async () => {
    await seed(sb, [oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six")]);
    // Each reply reports a million input tokens: $3 at the fallback rates for an unpriced model.
    const model = fake({ usage: { inputTokens: 1_000_000, outputTokens: 0 } });
    const r = await run(sb, model, { "max-usd": 10 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 1);
    assert.equal(r.json.stopped, true);
    assert.ok(r.json.left >= 1, `left ${r.json.left}`);
    assert.ok(r.json.spentUsd <= 10, `spent ${r.json.spentUsd}`);
    // The last call is the grouping, over the notes written before the stop.
    assert.ok(isGroup(model.reqs.at(-1)!), "the grouping call was made");
    assert.equal(r.json.categories[0].count, 3 - r.json.left);

    // A cap below even one note and the grouping: no call at all.
    const none = fake({ usage: { inputTokens: 1_000_000, outputTokens: 0 } });
    // Another name is another version, so none of the notes above is reused.
    const r2 = await run(sb, none, { "max-usd": 0.000001 }, { json: false, name: "uncached" });
    assert.equal(r2.code, 1);
    assert.equal(none.reqs.length, 0);
    assert.match(r2.stderr, /Stopped at --max-usd \$0\.0000: the next note and the grouping call would pass it, so 3 sessions were left out\./);
    assert.doesNotMatch(r2.stdout, /judge label/);
  });

  test("Ctrl-C during a note or the grouping stops the run and says how to finish", async () => {
    await seed(sb, [oneTurn("s1", "task one"), oneTurn("s2", "task two")]);
    // Ctrl-C lands while the call `at` (0-based) is in flight, which rejects as fetch does.
    const interrupted = async (at: number, name: string) => {
      const ctl = new AbortController();
      const model = fake();
      const answer = model.complete.bind(model);
      model.complete = async (req) => {
        if (model.reqs.length < at) return answer(req);
        ctl.abort();
        throw new DOMException("This operation was aborted", "AbortError");
      };
      return runCmd({ run: (c) => discover(c, { provider: model }) }, sb, { action: "discover", positionals: [name], flags: { where: "agent:claude-code", "max-usd": 1 }, json: true, signal: ctl.signal });
    };
    for (const [at, name, notes] of [[1, "during-note", "1 note"], [2, "during-group", "2 notes"]] as const) {
      const r = await interrupted(at, name);
      assert.equal(r.error?.reason, "canceled", `${name}: ${String(r.error)}`);
      assert.equal(r.error.exitCode, 130);
      assert.equal(r.error.message, `Canceled after ${notes}; notes already written are cached`);
      // main() prints the error of an interrupted command only when it names a next step.
      assert.match(r.error.next.join("\n"), /again/);
    }
  });

  test("a configured redact pattern never reaches the model, in the notes or the grouping", async () => {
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
    // The model writes something shaped like a secret into its note and its definition.
    const model = fake({ note: () => ({ note: "it leaked SECRET-def456" }), group: () => ({ categories: [{ name: "leak", definition: "Leaks SECRET-ghi789.", notes: [1] }] }) });
    const r = await run(sb, model, { "max-usd": 1 });
    assert.equal(r.code, 0);
    assert.equal(model.reqs.length, 2);
    for (const req of model.reqs) {
      const sent = `${req.system}\n${req.user}`;
      assert.doesNotMatch(sent, /SECRET-/);
      assert.match(sent, /\[redacted:pattern\]/);
    }
    assert.doesNotMatch(JSON.stringify(r.json), /SECRET-/);
  });

  test("--sample is seeded: the same seed notes the same items, another seed others", async () => {
    await seed(
      sb,
      ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"].map((id) => oneTurn(id, `task ${id}`)),
    );
    const picked = async (seed: number): Promise<string> => {
      const r = await run(sb, undefined, { provider: "mock", sample: 3, seed, "max-usd": 1 });
      assert.equal(r.code, 0);
      assert.equal(r.json.matched, 8);
      assert.equal(r.json.items, 3);
      return r.json.notes.map((n: { targetId: string }) => n.targetId).join(",");
    };
    const a = await picked(1);
    assert.equal(await picked(1), a);
    const others = await Promise.all([2, 3, 4].map(picked));
    assert.ok(others.some((x) => x !== a), `seeds 2-4 all picked ${a}`);

    // Without --sample it notes at most 50: here, all 8.
    const all = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.equal(all.json.items, 8);
  });

  test("a rerun is served from the cache; another cap regroups the cached notes", async () => {
    await seed(sb, [oneTurn("s1", "first"), oneTurn("s2", "second")]);
    const first = fake();
    const r1 = await run(sb, first, { "max-usd": 1 });
    assert.equal(r1.json.calls, 3);

    const second = fake();
    const r2 = await run(sb, second, { "max-usd": 1 });
    assert.equal(second.reqs.length, 0);
    assert.equal(r2.json.cached, 3);
    assert.deepEqual(r2.json.categories, r1.json.categories);

    // A dry run sees it all cached: nothing to call, nothing to pay.
    const dry = await run(sb, fake(), { "dry-run": true });
    assert.equal(dry.json.calls, 0);
    assert.equal(dry.json.estimatedUsd, 0);

    const third = fake();
    await run(sb, third, { "max-usd": 1, "max-categories": 3 });
    assert.equal(third.reqs.length, 1);
    assert.ok(isGroup(third.reqs[0]!));
  });

  test("a note the model does not write is left out of the grouping; an unreadable grouping is an error and not cached", async () => {
    await seed(sb, [oneTurn("s1", "first"), oneTurn("s2", "second"), oneTurn("s3", "third")]);
    const model = fake({ note: (req) => (/second/.test(req.user) ? "no idea" : { note: "the agent ran no tests" }) });
    const r = await run(sb, model, { "max-usd": 1 });
    assert.equal(r.code, 0);
    assert.equal(r.json.abstained, 1);
    assert.deepEqual(
      r.json.notes.map((n: { targetId: string; category: string }) => [n.targetId, n.category]),
      [
        ["s1", "all"],
        ["s2", "abstained"],
        ["s3", "all"],
      ],
    );
    assert.match(model.reqs.at(-1)!.user, /\[2\] the agent ran no tests\n<\/notes>$/);

    const bad = fake({ group: () => "no categories here" });
    const r2 = await run(sb, bad, { "max-usd": 1, "max-categories": 4 });
    assert.equal(r2.error?.reason, "judge_error");
    const again = fake();
    await run(sb, again, { "max-usd": 1, "max-categories": 4 });
    assert.equal(again.reqs.length, 1, "only the grouping is called again");
  });

  test("--grain turn notes each turn; its examples name the session and the turn", async () => {
    const s1 = mkSession("s1", T0, { model: "model-a" });
    await sb.seed(
      [s1],
      [
        ev("s1", 1, "user.message", { text: "first prompt" }),
        ev("s1", 2, "tool.end", { name: "Bash", ok: false, output: "failed" }),
        ev("s1", 3, "assistant.message", { text: "first reply" }),
        ev("s1", 4, "user.message", { text: "second prompt" }),
        ev("s1", 5, "assistant.message", { text: "second reply" }),
      ],
    );
    const r = await run(sb, undefined, { provider: "mock", grain: "turn", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.items, 2);
    assert.deepEqual(
      r.json.notes.map((n: { target: string; targetId: string; turn: number; note: string }) => [n.target, n.targetId, n.turn, n.note]),
      [
        ["event", "s1-e1", 1, "mock note: some tool calls; some failed; the agent replied"],
        ["event", "s1-e4", 2, "mock note: no tool calls; no failed; the agent replied"],
      ],
    );
    assert.match(r.json.next[0], / --grain turn /);
    const text = await run(sb, undefined, { provider: "mock", grain: "turn", "max-usd": 1 }, { json: false });
    assert.match(text.stdout, /e\.g\. s1 turn 1\n/);
    assert.match(text.stdout, /Label all 2 turns the query matches/);
  });

  test("--dry-run prints the count and the estimate and calls no model", async () => {
    await seed(sb, [oneTurn("s1", "first"), oneTurn("s2", "second")]);
    const model = fake();
    const r = await run(sb, model, { "dry-run": true });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    assert.equal(model.reqs.length, 0);
    assert.equal(r.json.dryRun, true);
    assert.equal(r.json.items, 2);
    assert.equal(r.json.calls, 3);
    assert.ok(r.json.estimatedUsd > 0);
    const text = await run(sb, model, { "dry-run": true }, { json: false });
    assert.match(text.stdout, /^2 sessions to note for failure: 0 cached, 2 note calls and 1 grouping call to unpriced-test-model, estimated \$0\.\d{4}\n/);

    const mock = await run(sb, undefined, { "dry-run": true, provider: "mock" });
    assert.equal(mock.json.estimatedUsd, 0);
    const noCap = await run(sb, model, {});
    assert.equal(noCap.error?.reason, "missing_argument");
    assert.match(noCap.error.message, /--max-usd/);
    const noKey = await run(sb, undefined, { "max-usd": 1 });
    assert.equal(noKey.error?.reason, "missing_api_key");
    assert.match(noKey.error.message, /^judge discover calls a model/);
    assert.match(noKey.error.next.at(-1), /--provider mock/);
  });

  test("checks its flags before it opens the store", async () => {
    const r = (flags: Flags) => runCmd({ run: (c) => discover(c) }, sb, { action: "discover", positionals: ["failure"], flags: { where: "x", "dry-run": true, ...flags } });
    const big = await r({ sample: 201 });
    assert.equal(big.error?.reason, "invalid_argument");
    assert.match(big.error.message, /--sample is at most 200/);
    assert.equal((await r({ "max-categories": 9 })).error?.reason, "invalid_argument");
    assert.ok((await r({ "max-categories": 0 })).error);
    const noWhere = await runCmd({ run: (c) => discover(c) }, sb, { action: "discover", positionals: ["failure"], flags: { "dry-run": true } });
    assert.equal(noWhere.error?.reason, "missing_argument");
    assert.match(noWhere.error.message, /the sessions to sample/);
  });
});
