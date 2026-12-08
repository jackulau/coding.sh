// coding.sh judge discover: notes on a seeded sample, grouped into the categories judge
// label applies. Every model here is the offline mock or a fake that records what it was
// sent; no test calls a real model API. Each test runs in a sandbox with its own
// CODING_SH_HOME.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { parseArgs } from "../../src/cli/args.ts";
import { discover, labelCap } from "../../src/cli/commands/judge-discover.ts";
import { label } from "../../src/cli/commands/judge-label.ts";
import * as judgeCmd from "../../src/cli/commands/judge.ts";
import * as reviewCmd from "../../src/cli/commands/review.ts";
import * as showCmd from "../../src/cli/commands/show.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { findCommand } from "../../src/cli/registry.ts";
import type { AgentEvent, Session } from "../../src/core/types.ts";
import { LABEL_SYSTEM } from "../../src/judge/label.ts";
import type { ChatProvider, ChatRequest, ChatResponse } from "../../src/judge/providers.ts";
import { runSql } from "../../src/query/sql.ts";
import * as scoreCmd from "../../src/scores/cli.ts";
import { addScore } from "../../src/scores/scores.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { mkSession, runCmd, sandbox, shellWords, type Ran, type Sandbox } from "./_cmd.ts";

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

/** Runs a printed judge discover command as printed, its words parsed as the CLI parses them, with `provider`. */
async function runAs(cmd: string, provider: ChatProvider): Promise<Ran> {
  const [, , action, ...args] = shellWords(cmd);
  const { flags, positionals } = parseArgs(args, findCommand("judge")!.actions!.find((a) => a.name === action)!.flags!);
  const r = await runCmd({ run: (c) => discover(c, { provider }) }, sb, { action, positionals, flags, json: true });
  assert.equal(r.error, undefined, `${cmd}\n${String(r.error)}`);
  return r;
}

async function sql(sb: Sandbox, query: string): Promise<unknown[][]> {
  return (await runSql(join(sb.env.CODING_SH_HOME!, "index.db"), query, { limit: 1000, timeoutMs: 30_000 })).rows;
}

/**
 * Runs a printed judge, score, review or show step: its words, unquoted, parsed with the command's flags as the CLI parses them.
 * `code` is the exit it must give: judge agreement exits 1 for a judge it does not trust yet.
 */
async function runPrinted(cmd: string, code = 0): Promise<Ran> {
  const words = (cmd.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^(['"])(.*)\1$/, "$2"));
  const at = words.findIndex((w) => w === "judge" || w === "score" || w === "review" || w === "show");
  if (words[at] === "show") {
    const { flags, positionals } = parseArgs(words.slice(at + 1), findCommand("show")!.flags ?? []);
    const r = await runCmd(showCmd, sb, { positionals, flags, json: true });
    assert.equal(r.error, undefined, `${cmd}\n${String(r.error)}`);
    assert.equal(r.code, code, cmd);
    return r;
  }
  const [group, action] = [words[at]!, words[at + 1]!];
  const specs = findCommand(group)!.actions!.find((a) => a.name === action)!.flags ?? [];
  const { flags, positionals } = parseArgs(words.slice(at + 2), specs);
  const mod = group === "review" ? reviewCmd : group === "score" ? scoreCmd : action === "label" ? { run: (c: Parameters<typeof label>[0]) => label(c) } : judgeCmd;
  const r = await runCmd(mod, sb, { action, positionals, flags, json: true });
  assert.equal(r.error, undefined, `${cmd}\n${String(r.error)}`);
  assert.equal(r.code, code, cmd);
  return r;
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
    // Each session example names the command that reads it, with no --turn.
    for (const c of r.json.categories) for (const e of c.examples) assert.equal(e.command, cliCommand(sb.env, ["show", e.sessionId]));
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
    // No score config of the name, so one way to label.
    assert.equal(r.json.choices, undefined);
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
    assert.ok(text.stdout.includes(`\n\nRead an example of mock-1:\n  ${cliCommand(sb.env, ["show", "s1"])}\n\nLabel all 5 sessions`), text.stdout);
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
    // The saved file carries each example's show command; judge label reads the categories past it.
    assert.equal(found.json.categories[0].examples[0].command, cliCommand(sb.env, ["show", "s1"]));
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
    assert.match(r2.stderr, /Stopped at --max-usd \$0\.0000: the next note and the grouping call would pass it, so 3 sessions were left out \(about \$0\.\d{4} more\)\. Notes already written are cached\./);
    assert.doesNotMatch(r2.stdout, /judge label/);
  });

  test("a run --max-usd stopped prints the command that finishes it, which runs as printed and pays for no note twice", async () => {
    await seed(sb, [oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six")]);
    sb.env.SHELL = "/bin/sh";
    const argv = ["judge", "discover", "failure", "--where", "agent:claude-code", "--max-usd", "10"];
    // Each reply reports a million input tokens: $3 at the fallback rates for an unpriced model.
    const usage = { inputTokens: 1_000_000, outputTokens: 0 };
    const model = fake({ usage });
    const r = await runCmd({ run: (c) => discover(c, { provider: model }) }, sb, { action: "discover", positionals: ["failure"], flags: { where: "agent:claude-code", "max-usd": 10 }, json: true, argv });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 1);
    const { rest } = r.json;
    assert.ok(rest.items >= 1, `left ${rest.items}`);
    assert.equal(rest.items, r.json.left);
    // Each note left out, about $3 after the first reply, and a grouping call over every note.
    assert.ok(rest.estimatedUsd > 3 * rest.items, `estimated ${rest.estimatedUsd}`);
    assert.equal(rest.maxUsd, Math.ceil((10 + rest.estimatedUsd) * 100) / 100);
    assert.equal(rest.command, cliCommand(sb.env, [...argv.slice(0, -2), "--max-usd", rest.maxUsd.toFixed(2)]));
    assert.equal(r.json.next[0], rest.command);

    // The command as printed: the notes written are cached, so only the rest and the grouping are asked.
    const again = fake({ usage });
    const done = await runAs(rest.command, again);
    assert.equal(done.code, 0);
    assert.equal(done.json.left, 0);
    assert.equal(done.json.rest, undefined);
    assert.equal(again.reqs.filter((q) => !isGroup(q)).length, rest.items);
    assert.ok(isGroup(again.reqs.at(-1)!), "the grouping call was made");
    assert.equal(done.json.categories[0].count, 3);
  });

  test("run in-process with no command line, the finishing command keeps --sample and --seed, and the text says what the rest costs", async () => {
    await seed(sb, [oneTurn("s1", "task one"), oneTurn("s2", "task two"), oneTurn("s3", "task six"), oneTurn("s4", "task ten")]);
    const flags = { "max-usd": 0.000001, sample: 3, seed: 2 };
    const model = fake();
    const r = await run(sb, model, flags);
    assert.equal(r.code, 1);
    assert.equal(model.reqs.length, 0);
    const { rest } = r.json;
    assert.equal(rest.items, 3);
    assert.ok(rest.estimatedUsd > 0, `estimated ${rest.estimatedUsd}`);
    assert.equal(rest.maxUsd, Math.ceil((0.000001 + rest.estimatedUsd) * 100) / 100);
    assert.equal(rest.command, cliCommand(sb.env, ["judge", "discover", "failure", "--where", "agent:claude-code", "--sample", "3", "--seed", "2", "--max-usd", rest.maxUsd.toFixed(2)]));
    assert.equal(r.json.next[0], rest.command);

    const text = await run(sb, model, flags, { json: false });
    assert.equal(text.code, 1);
    assert.match(text.stderr, /Stopped at --max-usd \$0\.0000: the next note and the grouping call would pass it, so 3 sessions were left out \(about \$0\.\d{4} more\)\. Notes already written are cached\./);
    assert.ok(text.stderr.includes(`Finish the run:\n    ${rest.command}\n`), text.stderr);
    assert.doesNotMatch(text.stderr, /Raise --max-usd/);
  });

  test("Ctrl-C during a note or the grouping stops the run and says how to finish", async () => {
    await seed(sb, [oneTurn("s1", "task one"), oneTurn("s2", "task two")]);
    // Ctrl-C lands while the call `at` (0-based) is in flight, which rejects as fetch does.
    const argv = (name: string) => ["judge", "discover", name, "--where", "agent:claude-code", "--max-usd", "1"];
    const interrupted = async (at: number, name: string) => {
      const ctl = new AbortController();
      const model = fake();
      const answer = model.complete.bind(model);
      model.complete = async (req) => {
        if (model.reqs.length < at) return answer(req);
        ctl.abort();
        throw new DOMException("This operation was aborted", "AbortError");
      };
      // The run during the note has a command line; the other is in-process, its command built from the flags.
      return runCmd({ run: (c) => discover(c, { provider: model }) }, sb, { action: "discover", positionals: [name], flags: { where: "agent:claude-code", "max-usd": 1 }, json: true, signal: ctl.signal, argv: at === 1 ? argv(name) : undefined });
    };
    for (const [at, name, notes] of [[1, "during-note", "1 note"], [2, "during-group", "2 notes"]] as const) {
      const r = await interrupted(at, name);
      assert.equal(r.error?.reason, "canceled", `${name}: ${String(r.error)}`);
      assert.equal(r.error.exitCode, 130);
      assert.equal(r.error.message, `Canceled after ${notes}; notes already written are cached`);
      // main() prints the error of an interrupted command only when it names a next step.
      assert.match(r.error.next[0], /again/);
      assert.equal(r.error.next[1], cliCommand(sb.env, argv(name)));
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
    // The step that reads an example opens its turn, and --json names the same command.
    const read = cliCommand(sb.env, ["show", "s1", "--turn", "1"]);
    assert.ok(text.stdout.includes(`\nRead an example of ${r.json.categories[0].name}:\n  ${read}\n`), text.stdout);
    assert.equal(r.json.categories[0].examples[0].command, read);
    const shown = await runPrinted(read);
    assert.equal(shown.json.turn, 1);
    assert.deepEqual(
      shown.json.events.map((e: { id: string }) => e.id),
      ["s1-e1", "s1-e2", "s1-e3"],
    );
  });

  test("examples print by the short ref show opens, never the whole UUID", async () => {
    const ids = ["a02db658-1c2d-4e3f-8a9b-0c1d2e3f4a5b", "a02db659-1c2d-4e3f-8a9b-0c1d2e3f4a5b", "7f3e9d21-4b5c-4d6e-9f80-a1b2c3d4e5f6"];
    await seed(sb, [oneTurn(ids[0]!, "a", 2), oneTurn(ids[1]!, "b", 1), oneTurn(ids[2]!, "c")]);
    const r = await run(sb, undefined, { provider: "mock", "max-usd": 1 }, { json: false });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    // The first two share 7 characters, so each takes 8; the third is unique in 8.
    assert.match(r.stdout, /\n {13}e\.g\. a02db658, a02db659\n/);
    assert.match(r.stdout, /\n {13}e\.g\. 7f3e9d21\n/);
    for (const id of ids) assert.doesNotMatch(r.stdout, new RegExp(id));
    const read = cliCommand(sb.env, ["show", "a02db658"]);
    assert.ok(r.stdout.includes(`\nRead an example of mock-1:\n  ${read}\n`), r.stdout);
    // The ref opens the session it names.
    const shown = await runPrinted(read);
    assert.equal(shown.json.session.id, ids[0]);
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

/** Review every matched session in a new queue scored with `config`: done with values[targetId] when there is one, skip otherwise. */
async function reviewAll(sb: Sandbox, config: string, values: Record<string, { value: string; comment?: string }>): Promise<void> {
  const queue = `${config}-q`;
  const made = await runCmd(reviewCmd, sb, { action: "create", positionals: [queue], flags: { where: "agent:claude-code", config }, json: true });
  assert.equal(made.error, undefined, String(made.error));
  for (;;) {
    const r = await runCmd(reviewCmd, sb, { action: "next", positionals: [queue], json: true });
    assert.equal(r.error, undefined, String(r.error));
    const it = r.json.next;
    if (!it) return;
    const v = values[it.targetId];
    const d = v
      ? await runCmd(reviewCmd, sb, { action: "done", positionals: [queue, String(it.item), v.value], flags: v.comment ? { comment: v.comment } : {}, json: true })
      : await runCmd(reviewCmd, sb, { action: "skip", positionals: [queue, String(it.item)], json: true });
    assert.equal(d.error, undefined, String(d.error));
  }
}

async function scoreConfig(sb: Sandbox, name: string, type: string): Promise<void> {
  const r = await runCmd(scoreCmd, sb, { action: "config", positionals: [name], flags: { type }, json: true });
  assert.equal(r.error, undefined, String(r.error));
}

async function scoreAdd(sb: Sandbox, target: string, name: string, value: string, flags: Flags = {}): Promise<void> {
  const r = await runCmd(scoreCmd, sb, { action: "add", positionals: [target, name, value], flags, json: true });
  assert.equal(r.error, undefined, String(r.error));
}

/** Seven sessions; a person wrote a text note named note on five of them in a review queue. */
async function seedNotes(sb: Sandbox): Promise<void> {
  await seed(
    sb,
    ["s1", "s2", "s3", "s4", "s5", "s6", "s7"].map((id) => oneTurn(id, `task ${id}`)),
  );
  await scoreConfig(sb, "note", "text");
  await reviewAll(sb, "note", {
    s1: { value: "ran no tests" },
    s2: { value: "edited the wrong file" },
    s3: { value: "ran no tests" },
    s4: { value: "ran no tests" },
    s5: { value: "edited the wrong file" },
  });
}

const sortedTargets = (rows: { targetId: string }[]) => rows.map((x) => x.targetId).sort();

describe("judge discover --notes", () => {
  test("groups the notes people wrote in review with one model call, and the examples are the noted sessions", async () => {
    await seedNotes(sb);
    const model = fake();
    const r = await run(sb, model, { notes: "note", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    // One grouping call and no call per item.
    assert.equal(model.reqs.length, 1);
    assert.ok(isGroup(model.reqs[0]!));
    assert.equal(r.json.calls, 1);
    const sent = model.reqs[0]!.user;
    assert.match(sent, /what a person wrote while reviewing one session or turn \(the score note\)/);
    assert.equal([...sent.matchAll(/^\[\d+\] ran no tests$/gm)].length, 3);
    assert.equal([...sent.matchAll(/^\[\d+\] edited the wrong file$/gm)].length, 2);
    assert.equal(r.json.notesFrom, "note");
    assert.equal(r.json.noteVersion, undefined);
    assert.equal(r.json.matched, 7);
    assert.equal(r.json.items, 5);
    assert.equal(r.json.notesFound, 5);
    assert.deepEqual(sortedTargets(r.json.notes), ["s1", "s2", "s3", "s4", "s5"]);
    const [all] = r.json.categories;
    assert.equal(all.name, "all");
    assert.equal(all.count, 5);
    assert.equal(all.examples.length, 3);
    for (const e of all.examples) assert.ok(["s1", "s2", "s3", "s4", "s5"].includes(e.sessionId), e.sessionId);
    // The judge label command covers every match, not only the noted sessions.
    assert.ok(r.json.next.some((x: string) => /judge label failure --where .?agent:claude-code.? --categories .?all,other.? --max-usd/.test(x)), r.json.next.join("\n"));
  });

  test("a run --max-usd stopped before the grouping call prints the command that makes it", async () => {
    await seedNotes(sb);
    sb.env.SHELL = "/bin/sh";
    const model = fake();
    const r = await run(sb, model, { notes: "note", "max-usd": 0.000001 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 1);
    assert.equal(model.reqs.length, 0);
    assert.equal(r.json.left, 0);
    const { rest } = r.json;
    // No note is left out: what is left is the grouping call, at its estimate.
    assert.equal(rest.items, 0);
    assert.ok(rest.estimatedUsd > 0, `estimated ${rest.estimatedUsd}`);
    assert.equal(rest.maxUsd, Math.ceil((0.000001 + rest.estimatedUsd) * 100) / 100);
    assert.equal(rest.command, cliCommand(sb.env, ["judge", "discover", "failure", "--where", "agent:claude-code", "--notes", "note", "--max-usd", rest.maxUsd.toFixed(2)]));
    assert.equal(r.json.next[0], rest.command);

    const text = await run(sb, model, { notes: "note", "max-usd": 0.000001 }, { json: false });
    assert.equal(text.code, 1);
    assert.match(text.stderr, /Stopped at --max-usd \$0\.0000: the grouping call would pass it \(about \$0\.\d{4} more\)\./);
    assert.doesNotMatch(text.stderr, /left out|are cached/);
    assert.ok(text.stderr.includes(`Finish the run:\n    ${rest.command}\n`), text.stderr);

    const done = await runAs(rest.command, model);
    assert.equal(done.code, 0);
    assert.equal(done.json.rest, undefined);
    assert.equal(model.reqs.length, 1);
    assert.equal(done.json.categories[0].count, 5);
  });

  test("with the mock: identical notes form a category, and the text names the notes and the sessions", async () => {
    await seedNotes(sb);
    const r = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 0.000001 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.calls, 1);
    assert.deepEqual(
      r.json.categories.map((c: { name: string; count: number; examples: { sessionId: string }[] }) => [c.name, c.count, sortedTargets(c.examples.map((e) => ({ targetId: e.sessionId })))]),
      [
        ["mock-1", 3, ["s1", "s3", "s4"]],
        ["mock-2", 2, ["s2", "s5"]],
        ["other", 0, []],
      ],
    );
    const text = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 0.000001 }, { json: false });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^2 categories from 5 notes people wrote as note on 5 sessions, for failure: /m);
    assert.match(text.stdout, /judge label failure --where agent:claude-code --categories .?mock-1,mock-2,other.? --provider mock --max-usd /);
  });

  test("with no notes it exits 1, calls no model and names the review step that writes them", async () => {
    await seed(sb, [oneTurn("s1", "a"), oneTurn("s2", "b")]);
    const model = fake();
    const r = await run(sb, model, { notes: "note", "max-usd": 1 });
    assert.equal(r.error?.reason, "not_found");
    assert.equal(r.error.exitCode, 1);
    assert.equal(model.reqs.length, 0);
    assert.match(r.error.message, /No notes named note are on the 2 sessions "agent:claude-code" matches/);
    // No score config named note yet: make one, then a review queue; review done writes each note.
    assert.match(r.error.next[0], /score config note --type text$/);
    assert.match(r.error.next[1], /review create note-notes --where .?agent:claude-code.? --config note --sample 30$/);
    assert.match(r.error.message, /review done note-notes <ITEM> '<what went wrong>'/);

    // With the config, the steps are the queue and review done; a taken queue name gets a number.
    await scoreConfig(sb, "note", "text");
    const made = await runCmd(reviewCmd, sb, { action: "create", positionals: ["note-notes"], flags: { where: "agent:claude-code", config: "note" }, json: true });
    assert.equal(made.error, undefined, String(made.error));
    const again = await run(sb, model, { notes: "note", "max-usd": 1 });
    assert.equal(again.error?.exitCode, 1);
    assert.match(again.error.next[0], /review create note-notes-2 /);
    assert.match(again.error.next[1], /review done note-notes-2 <ITEM> '<what went wrong>'$/);
    assert.equal(model.reqs.length, 0);
  });

  test("a secret inside a note is redacted before the grouping call", async () => {
    await seed(sb, [oneTurn("s1", "a"), oneTurn("s2", "b")]);
    writeFileSync(join(sb.env.CODING_SH_HOME!, "config.toml"), "[capture]\nredactPatterns = ['SECRET-\\w+']\n");
    await scoreAdd(sb, "session:s1", "note", "pasted SECRET-abc123 into the log", { type: "text" });
    await scoreAdd(sb, "session:s2", "note", "stopped early", { type: "text", comment: "the token SECRET-def456 was in the prompt" });
    const model = fake();
    const r = await run(sb, model, { notes: "note", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(model.reqs.length, 1);
    const sent = `${model.reqs[0]!.system}\n${model.reqs[0]!.user}`;
    assert.doesNotMatch(sent, /SECRET-/);
    assert.equal([...sent.matchAll(/\[redacted:pattern\]/g)].length, 2);
    assert.match(sent, /stopped early; the token \[redacted:pattern\] was in the prompt/);
    assert.doesNotMatch(JSON.stringify(r.json), /SECRET-/);
  });

  test("reads the comments on human scores of any type, and only human scores", async () => {
    await seed(sb, [oneTurn("s1", "a"), oneTurn("s2", "b"), oneTurn("s3", "c")]);
    await scoreConfig(sb, "correct", "boolean");
    await reviewAll(sb, "correct", { s1: { value: "false", comment: "claimed tests passed; they did not run" }, s2: { value: "true" }, s3: { value: "false", comment: "claimed tests passed; they did not run" } });
    // A score from the API is not a person's note.
    await scoreAdd(sb, "session:s2", "correct", "false", { source: "api", comment: "an api comment" });
    const model = fake();
    const r = await run(sb, model, { notes: "correct", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.notesFound, 2);
    assert.deepEqual(sortedTargets(r.json.notes), ["s1", "s3"]);
    assert.doesNotMatch(model.reqs[0]!.user, /api comment|true/);
    assert.equal([...model.reqs[0]!.user.matchAll(/^\[\d+\] claimed tests passed; they did not run$/gm)].length, 2);
  });

  test("--sample caps the notes with a seeded sample, and says so", async () => {
    await seedNotes(sb);
    // Before any run, so the grouping is not cached yet.
    const dry = await run(sb, fake(), { notes: "note", sample: 2, "dry-run": true });
    assert.equal(dry.error, undefined, String(dry.error));
    assert.equal(dry.json.notesFound, 5);
    assert.equal(dry.json.notesGrouped, 2);
    assert.equal(dry.json.calls, 1);
    const picked = async (seed: number): Promise<string> => {
      const r = await run(sb, fake(), { notes: "note", sample: 2, seed, "max-usd": 1 });
      assert.equal(r.error, undefined, String(r.error));
      assert.equal(r.json.notesFound, 5);
      assert.equal(r.json.notes.length, 2);
      return sortedTargets(r.json.notes).join(",");
    };
    assert.equal(await picked(1), await picked(1));
    const seeds = new Set<string>();
    for (let s = 0; s < 6; s++) seeds.add(await picked(s));
    assert.ok(seeds.size > 1, "another seed picks other notes");
    const text = await run(sb, fake(), { notes: "note", sample: 2, "max-usd": 1 }, { json: false });
    assert.match(text.stdout, /from 2 notes people wrote as note on 2 sessions, for failure \(a seeded sample of 5 notes, seed 0\)/);
  });

  test("--grain turn reads the notes on each turn's opening prompt, and a session-grain run points there", async () => {
    const s1 = mkSession("s1", T0, { model: "model-a" });
    await sb.seed(
      [s1],
      [
        ev("s1", 1, "user.message", { text: "first" }),
        ev("s1", 2, "assistant.message", { text: "ok" }),
        ev("s1", 3, "user.message", { text: "second" }),
        ev("s1", 4, "assistant.message", { text: "ok" }),
      ],
    );
    await scoreAdd(sb, "event:s1-e3", "note", "ignored the second ask", { type: "text" });
    const model = fake();
    const r = await run(sb, model, { notes: "note", grain: "turn", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(model.reqs.length, 1);
    assert.equal(r.json.matched, 2);
    assert.deepEqual(
      r.json.notes.map((n: { targetId: string; turn: number }) => [n.targetId, n.turn]),
      [["s1-e3", 2]],
    );
    assert.deepEqual(r.json.categories[0].examples, [{ target: "event", targetId: "s1-e3", sessionId: "s1", turn: 2, command: cliCommand(sb.env, ["show", "s1", "--turn", "2"]) }]);
    const sessions = await run(sb, model, { notes: "note", "max-usd": 1 });
    assert.equal(sessions.error?.reason, "not_found");
    assert.match(sessions.error.message, /1 note named note is on events in these sessions: --grain turn groups/);
  });

  test("--grain turn with no notes names a review queue of turns, and its review done notes a turn's prompt", async () => {
    await sb.seed(
      [mkSession("s1", T0, { model: "model-a" })],
      [
        ev("s1", 1, "user.message", { text: "first" }),
        ev("s1", 2, "assistant.message", { text: "ok" }),
        ev("s1", 3, "user.message", { text: "second" }),
        ev("s1", 4, "assistant.message", { text: "ok" }),
      ],
    );
    const model = fake();
    const r = await run(sb, model, { notes: "note", grain: "turn", "max-usd": 1 });
    assert.equal(r.error?.reason, "not_found");
    assert.match(r.error.message, /No notes named note are on the 2 turns "agent:claude-code" matches/);
    assert.match(r.error.next[0], /score config note --type text$/);
    assert.match(r.error.next[1], /review create note-notes --grain turn --where .?agent:claude-code.? --config note --sample 30$/);
    assert.match(r.error.message, /review done note-notes <ITEM> '<what went wrong>'/);
    assert.doesNotMatch(r.error.next.join("\n"), /event:<EVENT>/);

    // The queue it names holds the two turns; a note on the second lands on its prompt event.
    await scoreConfig(sb, "note", "text");
    const made = await runCmd(reviewCmd, sb, { action: "create", positionals: ["note-notes"], flags: { where: "agent:claude-code", config: "note", grain: "turn" }, json: true });
    assert.equal(made.error, undefined, String(made.error));
    assert.equal(made.json.total, 2);
    const done = await runCmd(reviewCmd, sb, { action: "done", positionals: ["note-notes", "s1-e3", "ignored the second ask"], json: true });
    assert.equal(done.error, undefined, String(done.error));
    const again = await run(sb, model, { notes: "note", grain: "turn", "max-usd": 1 });
    assert.equal(again.error, undefined, String(again.error));
    assert.deepEqual(
      again.json.notes.map((n: { targetId: string; turn: number }) => [n.targetId, n.turn]),
      [["s1-e3", 2]],
    );
  });

  test("--notes takes a score name", async () => {
    const r = await runCmd({ run: (c) => discover(c) }, sb, { action: "discover", positionals: ["failure"], flags: { where: "x", "dry-run": true, notes: "not a name" } });
    assert.equal(r.error?.reason, "invalid_argument");
    assert.match(r.error.message, /--notes takes the score name/);
  });
});

describe("judge discover --notes: a review queue of the noted items before judge label", () => {
  const q = `["']?`;
  const cmds = (xs: string[]) => xs.map((x) => `  ${x}\n`).join("");

  /** Takes every item of `queue` with review next, as printed, and labels each with values[targetId]; returns the target ids in the order they came. */
  async function labelQueue(next: string, queue: string, values: Record<string, string>): Promise<string[]> {
    const seen: string[] = [];
    for (;;) {
      const it = (await runPrinted(next)).json.next;
      if (!it) return seen;
      seen.push(it.targetId);
      const d = await runCmd(reviewCmd, sb, { action: "done", positionals: [queue, String(it.item), values[it.targetId]!], json: true });
      assert.equal(d.error, undefined, String(d.error));
    }
  }

  test("the steps make a queue of the noted sessions, then label every match and compare; each runs as printed", async () => {
    await seedNotes(sb);
    const r = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.noted, 5);
    assert.equal(r.json.next.length, 5, r.json.next.join("\n"));
    const [config, create, next, labelStep, compare] = r.json.next as string[];
    // No score config named failure yet: the first step makes it, since the queue's labels are scored under it.
    assert.match(config!, new RegExp(`score config failure --type categorical --categories ${q}mock-1,mock-2,other,abstained${q}$`));
    assert.match(create!, new RegExp(`review create failure-notes --where ${q}agent:claude-code has:score\\.note@human${q} --config failure$`));
    assert.match(next!, /review next failure-notes$/);
    assert.match(labelStep!, new RegExp(`judge label failure --where ${q}agent:claude-code${q} --categories ${q}mock-1,mock-2,other${q} --provider mock --max-usd 0\\.01$`));
    assert.match(compare!, /judge agreement failure$/);

    const text = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 1 }, { json: false });
    assert.equal(text.code, 0, text.stderr);
    assert.ok(
      text.stdout.includes(
        "\nMake the score config failure with these categories and abstained, the value an answer off the list gets; then label the 5 sessions people scored with note by hand, since they have read them; then label all 7 sessions the query matches with a model, estimated $0.0000 (add --dry-run to check the cost first); then compare the two:\n" +
          cmds(r.json.next),
      ),
      text.stdout,
    );

    await runPrinted(config!);
    // The queue holds the five noted sessions and no other.
    assert.equal((await runPrinted(create!)).json.total, 5);
    const seen = await labelQueue(next!, "failure-notes", { s1: "mock-1", s3: "mock-1", s4: "mock-1", s2: "mock-2", s5: "mock-2" });
    assert.deepEqual(seen.sort(), ["s1", "s2", "s3", "s4", "s5"]);
    assert.equal((await runPrinted(labelStep!)).json.labelled, 7);
    // The comparison pairs the model's labels with the five a person gave; three of five agree, so it exits 1.
    assert.equal((await runPrinted(compare!, 1)).json.n, 5);

    // People have labelled the noted sessions under failure now: no queue again, and no comparison step.
    const again = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 1 });
    assert.equal(again.error, undefined, String(again.error));
    assert.equal(again.json.noted, undefined);
    assert.equal(again.json.next.length, 1, again.json.next.join("\n"));
    assert.match(again.json.next[0], / judge label failure /);
  });

  test("a person's label under the name on a noted item drops the queue; one on another item does not", async () => {
    await seedNotes(sb);
    const made = await runCmd(scoreCmd, sb, { action: "config", positionals: ["failure"], flags: { type: "categorical", categories: ["mock-1,mock-2,other,abstained"] }, json: true });
    assert.equal(made.error, undefined, String(made.error));
    // s6 has no note; a label from the API is not a person's.
    await scoreAdd(sb, "session:s6", "failure", "mock-1");
    await scoreAdd(sb, "session:s1", "failure", "mock-1", { source: "api" });
    // A queue of that name is taken: the next free one is used.
    const taken = await runCmd(reviewCmd, sb, { action: "create", positionals: ["failure-notes"], flags: { where: "agent:claude-code", config: "failure" }, json: true });
    assert.equal(taken.error, undefined, String(taken.error));

    const r = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.noted, 5);
    // The config has every category and abstained, so no score config step.
    assert.equal(r.json.next.length, 4, r.json.next.join("\n"));
    assert.match(r.json.next[0], new RegExp(`review create failure-notes-2 --where ${q}agent:claude-code has:score\\.note@human${q} --config failure$`));
    assert.match(r.json.next[1], /review next failure-notes-2$/);
    assert.match(r.json.next[2], / judge label failure /);
    assert.match(r.json.next[3], /judge agreement failure$/);
    assert.equal((await runPrinted(r.json.next[0])).json.total, 5);
    const text = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 1 }, { json: false });
    assert.ok(text.stdout.includes("\nLabel the 5 sessions people scored with note by hand with these categories, since they have read them; then label all 7 sessions the query matches"), text.stdout);

    await scoreAdd(sb, "session:s3", "failure", "mock-2");
    const after = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 1 });
    assert.equal(after.error, undefined, String(after.error));
    assert.equal(after.json.noted, undefined);
    assert.equal(after.json.next.length, 1, after.json.next.join("\n"));
    assert.match(after.json.next[0], / judge label failure /);
    const plain = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 1 }, { json: false });
    assert.match(plain.stdout, /\nLabel all 7 sessions the query matches with these categories, estimated \$0\.0000 \(add --dry-run to check the cost first\):\n/);
  });

  test("at --grain turn the queue, the label and the comparison are of turns, and the queue holds the noted turns", async () => {
    // Three sessions of two turns each; people noted four of the six turns.
    const turns = (id: string) => [ev(id, 1, "user.message", { text: "first" }), ev(id, 2, "assistant.message", { text: "ok" }), ev(id, 3, "user.message", { text: "second" }), ev(id, 4, "assistant.message", { text: "ok" })];
    await sb.seed(
      ["s1", "s2", "s3"].map((id) => mkSession(id, T0, { model: "model-a" })),
      ["s1", "s2", "s3"].flatMap(turns),
    );
    const notes: Record<string, string> = { "s1-e1": "ran no tests", "s1-e3": "edited the wrong file", "s2-e3": "ran no tests", "s3-e1": "edited the wrong file" };
    for (const [id, note] of Object.entries(notes)) await scoreAdd(sb, `event:${id}`, "note", note, { type: "text" });

    const r = await run(sb, undefined, { notes: "note", grain: "turn", provider: "mock", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.matched, 6);
    assert.equal(r.json.noted, 4);
    assert.equal(r.json.next.length, 5, r.json.next.join("\n"));
    const [config, create, next, labelStep, compare] = r.json.next as string[];
    assert.match(create!, new RegExp(`review create failure-notes --grain turn --where ${q}agent:claude-code has:score\\.note@human${q} --config failure$`));
    assert.match(labelStep!, / --grain turn /);
    assert.match(compare!, /judge agreement failure --grain turn$/);

    await runPrinted(config!);
    assert.equal((await runPrinted(create!)).json.total, 4);
    const label = (id: string) => (notes[id] === "ran no tests" ? "mock-1" : "mock-2");
    const seen = await labelQueue(next!, "failure-notes", Object.fromEntries(Object.keys(notes).map((id) => [id, label(id)])));
    assert.deepEqual(seen.sort(), Object.keys(notes).sort());
    assert.equal((await runPrinted(labelStep!)).json.labelled, 6);
    assert.equal((await runPrinted(compare!, 1)).json.n, 4);
  });

  test("more than 100 noted items: the queue takes a sample of 100, and the text says so", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `s${i}`);
    await sb.seed(ids.map((id) => mkSession(id, T0, { model: "model-a" })));
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const id of ids) await addScore(index, { target: "session", targetId: id, name: "note", dataType: "text", value: "ran no tests" }, { by: "ana", source: "human", now: T0 });
    } finally {
      await index.close();
    }
    const r = await run(sb, fake(), { notes: "note", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.noted, 101);
    const create = (r.json.next as string[]).find((x) => / review create /.test(x))!;
    assert.match(create, new RegExp(`review create failure-notes --where ${q}agent:claude-code has:score\\.note@human${q} --config failure --sample 100$`));
    const text = await run(sb, fake(), { notes: "note", "max-usd": 1 }, { json: false });
    assert.match(text.stdout, /; then label 100 of the 101 sessions people scored with note by hand, since they have read them; /);
    await runPrinted(r.json.next[0]);
    assert.equal((await runPrinted(create)).json.total, 100);
  });

  test("with a config of other categories, each way has the queue before its judge label and the comparison at its end", async () => {
    await seedNotes(sb);
    const made = await runCmd(scoreCmd, sb, { action: "config", positionals: ["failure"], flags: { type: "categorical", categories: ["wrong-tool,gave-up,looped,abstained"] }, json: true });
    assert.equal(made.error, undefined, String(made.error));
    const r = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.noted, 5);
    const { keep, adopt } = r.json.choices as { keep: string[]; adopt: string[] };
    assert.deepEqual(r.json.next, [...keep, ...adopt]);
    // Keep: the queue under the config as it is, then label with its categories.
    assert.equal(keep.length, 4, keep.join("\n"));
    assert.match(keep[0]!, / review create failure-notes /);
    assert.match(keep[1]!, /review next failure-notes$/);
    assert.match(keep[2]!, new RegExp(`judge label failure --where ${q}agent:claude-code${q} --categories ${q}wrong-tool,gave-up,looped${q} `));
    assert.match(keep[3]!, /judge agreement failure$/);
    // Adopt: widen the config first, so the queue's labels can be the new categories.
    assert.equal(adopt.length, 5, adopt.join("\n"));
    assert.match(adopt[0]!, new RegExp(`score config failure --type categorical --categories ${q}wrong-tool,gave-up,looped,abstained,mock-1,mock-2,other${q}$`));
    assert.equal(adopt[1], keep[0]);
    assert.equal(adopt[2], keep[1]);
    assert.match(adopt[3]!, new RegExp(`judge label failure --where ${q}agent:claude-code${q} --categories ${q}mock-1,mock-2,other${q} `));
    assert.match(adopt[4]!, /judge agreement failure$/);
    const text = await run(sb, undefined, { notes: "note", provider: "mock", "max-usd": 1 }, { json: false });
    assert.ok(
      text.stdout.includes(
        "Label all 7 sessions the query matches one of two ways (add --dry-run to check the cost first). Either way, label the 5 sessions people scored with note by hand before the model does, since they have read them; the last step compares the two.\n",
      ),
      text.stdout,
    );

    // The adopt way runs as printed.
    await runPrinted(adopt[0]!);
    assert.equal((await runPrinted(adopt[1]!)).json.total, 5);
    await labelQueue(adopt[2]!, "failure-notes", { s1: "mock-1", s3: "mock-1", s4: "mock-1", s2: "mock-2", s5: "mock-2" });
    assert.equal((await runPrinted(adopt[3]!)).json.labelled, 7);
    assert.equal((await runPrinted(adopt[4]!, 1)).json.n, 5);
  });
});

describe("judge discover: a score config of the name with other categories", () => {
  async function categorical(categories: string, flags: Flags = {}): Promise<void> {
    const r = await runCmd(scoreCmd, sb, { action: "config", positionals: ["failure"], flags: { type: "categorical", categories: [categories], ...flags }, json: true });
    assert.equal(r.error, undefined, String(r.error));
  }

  // The mock notes s1, s3 and s4 (tool errors) as mock-1, s2 and s5 as mock-2.
  const five = () => [oneTurn("s1", "a", 2), oneTurn("s2", "b"), oneTurn("s3", "c", 1), oneTurn("s4", "d", 4), oneTurn("s5", "e")];
  const q = `["']?`;

  test("prints two ways that each run: label with the config's categories, or widen it, label and move people's labels", async () => {
    await seed(sb, five());
    await categorical("wrong-tool,gave-up,looped,abstained", { description: "Why the run failed", id: "failure-v1" });
    await scoreAdd(sb, "session:s1", "failure", "wrong-tool");
    await scoreAdd(sb, "session:s2", "failure", "gave-up");
    await scoreAdd(sb, "session:s3", "failure", "wrong-tool");

    const r = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    // One command to keep the config's categories, three to adopt the found ones.
    assert.equal(r.json.next.length, 4);
    const keep = r.json.next.slice(0, 1);
    const adopt = r.json.next.slice(1);
    assert.deepEqual(r.json.choices, { keep, adopt });
    // Keep: the label command with the config's categories and the same flags.
    assert.match(keep[0], new RegExp(`judge label failure --where agent:claude-code --categories ${q}wrong-tool,gave-up,looped${q} --provider mock --max-usd 0\\.01$`));
    // Adopt: widen the config (its categories first, its description and id kept), label with the found ones,
    // then move people's labels. looped holds none, so the recode leaves it out.
    assert.match(adopt[0], new RegExp(`score config failure --type categorical --categories ${q}wrong-tool,gave-up,looped,abstained,mock-1,mock-2,other${q} --description ${q}Why the run failed${q} --id failure-v1$`));
    assert.match(adopt[1], new RegExp(`judge label failure --where agent:claude-code --categories ${q}mock-1,mock-2,other${q} --provider mock --max-usd 0\\.01$`));
    assert.match(adopt[2], new RegExp(`score recode failure --map ${q}wrong-tool=<CATEGORY>,gave-up=<CATEGORY>${q} --dry-run$`));

    const text = await run(sb, undefined, { provider: "mock", "max-usd": 1 }, { json: false });
    assert.equal(text.code, 0);
    const cmds = (xs: string[]) => xs.map((x) => `  ${x}\n`).join("");
    assert.ok(
      text.stdout.includes(
        "\nThe score config failure allows wrong-tool, gave-up, looped and abstained, not mock-1, mock-2 or other. Label all 5 sessions the query matches one of two ways (add --dry-run to check the cost first).\n" +
          `Keep its categories, estimated $0.0000:\n${cmds(keep)}` +
          "Or adopt the new ones, estimated $0.0000: add them to the config, which keeps every category it has, label with them, then move the 3 labels from people in wrong-tool and gave-up, with one of mock-1, mock-2 or other for each <CATEGORY>:\n" +
          cmds(adopt),
      ),
      text.stdout,
    );
    assert.match(text.stderr, /pass the file as --categories-file in place of --categories when you adopt the new ones\./);

    // Each printed command runs. Keep: the mock answers the first category.
    const kept = await runPrinted(keep[0]);
    assert.equal(kept.json.labelled, 5);
    assert.equal(kept.json.counts["wrong-tool"], 5);
    // Adopt: widening strands no label and keeps the config's description and id.
    const widened = await runPrinted(adopt[0]);
    assert.equal(widened.json.stranded, undefined);
    assert.equal(widened.json.created, false);
    assert.deepEqual(widened.json.config.categories, ["wrong-tool", "gave-up", "looped", "abstained", "mock-1", "mock-2", "other"]);
    assert.equal(widened.json.config.id, "failure-v1");
    assert.equal(widened.json.config.description, "Why the run failed");
    const labelled = await runPrinted(adopt[1]);
    assert.equal(labelled.json.labelled, 5);
    assert.equal(labelled.json.counts["mock-1"], 5);
    // The recode, with a category picked for the placeholder, moves people's three labels and no judge label.
    const recoded = await runPrinted(adopt[2].replaceAll("<CATEGORY>", "mock-1"));
    assert.equal(recoded.json.outcome, "planned");
    assert.deepEqual(
      recoded.json.moved.map((x: { from: string; to: string; count: number }) => [x.from, x.to, x.count]),
      [
        ["wrong-tool", "mock-1", 2],
        ["gave-up", "mock-1", 1],
      ],
    );
  });

  test("a config with one category besides abstained: one way, which widens it and labels; no labels from people, so no recode", async () => {
    await seed(sb, five());
    await categorical("wrong-tool");
    const r = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.equal(r.code, 0);
    assert.equal(r.json.next.length, 2);
    const adopt = r.json.next;
    assert.deepEqual(r.json.choices, { adopt });
    assert.match(adopt[0], new RegExp(`score config failure --type categorical --categories ${q}wrong-tool,mock-1,mock-2,other,abstained${q}$`));

    const text = await run(sb, undefined, { provider: "mock", "max-usd": 1 }, { json: false });
    assert.ok(
      text.stdout.includes(
        "\nThe score config failure allows wrong-tool, not mock-1, mock-2, other or abstained. Label all 5 sessions the query matches this way (add --dry-run to check the cost first).\n" +
          `Adopt the new ones, estimated $0.0000: add them to the config, which keeps every category it has, then label with them:\n  ${adopt[0]}\n  ${adopt[1]}\n`,
      ),
      text.stdout,
    );

    assert.equal((await runPrinted(adopt[0])).json.stranded, undefined);
    assert.equal((await runPrinted(adopt[1])).json.labelled, 5);
  });

  test("found categories the config allows: one runnable command, after adding abstained when the config lacks it", async () => {
    await seed(sb, five());
    await categorical("mock-1,mock-2,other,flaky");
    const r = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.equal(r.code, 0);
    assert.equal(r.json.choices, undefined);
    assert.equal(r.json.next.length, 2);
    assert.match(r.json.next[0], new RegExp(`score config failure --type categorical --categories ${q}mock-1,mock-2,other,flaky,abstained${q}$`));
    assert.match(r.json.next[1], new RegExp(`judge label failure --where agent:claude-code --categories ${q}mock-1,mock-2,other${q} --provider mock --max-usd 0\\.01$`));
    const text = await run(sb, undefined, { provider: "mock", "max-usd": 1 }, { json: false });
    assert.ok(
      text.stdout.includes(
        "\nLabel all 5 sessions the query matches with these categories, estimated $0.0000 (add --dry-run to check the cost first); first add abstained, the value an answer off the list gets, to the score config failure:\n" +
          `  ${r.json.next[0]}\n  ${r.json.next[1]}\n`,
      ),
      text.stdout,
    );
    assert.equal((await runPrinted(r.json.next[0])).json.stranded, undefined);
    assert.equal((await runPrinted(r.json.next[1])).json.labelled, 5);

    // With abstained in the config, the label command alone runs.
    const again = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.equal(again.json.choices, undefined);
    assert.equal(again.json.next.length, 1);
    assert.equal((await runPrinted(again.json.next[0])).json.labelled, 5);
  });

  test("judge label's error names a score config command that keeps the config's categories, description and id", async () => {
    await seed(sb, five());
    await categorical("wrong-tool,gave-up,abstained", { description: "Why the run failed", id: "failure-v1" });
    await scoreAdd(sb, "session:s1", "failure", "wrong-tool");
    const labelCmd = { run: (c: Parameters<typeof label>[0]) => label(c) };
    const flags = { where: "agent:claude-code", categories: ["mock-1", "mock-2"], provider: "mock", "max-usd": 1 };
    const refused = await runCmd(labelCmd, sb, { action: "label", positionals: ["failure"], flags, json: true });
    assert.equal(refused.error?.reason, "invalid_value");
    assert.equal(refused.error.exitCode, 2);
    assert.match(refused.error.message, /does not allow "mock-1", "mock-2"; its categories are wrong-tool, gave-up, abstained/);
    assert.match(refused.error.next[1], new RegExp(`score config failure --type categorical --categories ${q}wrong-tool,gave-up,abstained,mock-1,mock-2${q} --description ${q}Why the run failed${q} --id failure-v1$`));
    // It strands no label, and the same label command then runs.
    const widened = await runPrinted(refused.error.next[1]);
    assert.equal(widened.json.stranded, undefined);
    assert.equal(widened.json.config.id, "failure-v1");
    const labelled = await runCmd(labelCmd, sb, { action: "label", positionals: ["failure"], flags, json: true });
    assert.equal(labelled.error, undefined, String(labelled.error));
    assert.equal(labelled.json.labelled, 5);
  });
});

describe("judge discover --grain turn: a score term in --where is checked against each turn's own labels", () => {
  test("has:score.<name>@judge samples the 2 judged turns, not every turn of their sessions", async () => {
    // Three sessions of two turns each (6 turns), with a judge label on s1's second turn and s2's first.
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    for (const id of ["s1", "s2", "s3"]) {
      sessions.push(mkSession(id, T0, { model: "model-a" }));
      events.push(ev(id, 1, "user.message", { text: `first prompt of ${id}` }), ev(id, 2, "assistant.message", { text: "done" }));
      events.push(ev(id, 3, "user.message", { text: `second prompt of ${id}` }), ev(id, 4, "assistant.message", { text: "done" }));
    }
    await sb.seed(sessions, events);
    for (const target of ["event:s1-e3", "event:s2-e1"]) await scoreAdd(sb, target, "kind", "bug", { source: "judge" });

    const dry = await run(sb, undefined, { provider: "mock", where: "has:score.kind@judge", grain: "turn", "dry-run": true });
    assert.equal(dry.error, undefined, String(dry.error));
    assert.deepEqual([dry.json.grain, dry.json.matched, dry.json.items], ["turn", 2, 2]);
    const r = await run(sb, undefined, { provider: "mock", where: "has:score.kind@judge", grain: "turn", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.json.notes.map((n: { targetId: string }) => n.targetId).sort(), ["s1-e3", "s2-e1"]);
  });
});

describe("judge discover: a score config of the name it can't label under", () => {
  /** Runs a printed judge label or score step as the CLI parses it, a judge label as a dry run: it must exit 0. */
  async function runPrinted(cmd: string): Promise<Ran> {
    const words = (cmd.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^(['"])(.*)\1$/, "$2"));
    const at = words.findIndex((w) => w === "judge" || w === "score");
    const [group, action] = [words[at]!, words[at + 1]!];
    const specs = findCommand(group)!.actions!.find((a) => a.name === action)!.flags ?? [];
    const args = words.slice(at + 2);
    if (group === "judge") args.push("--dry-run");
    const { flags, positionals } = parseArgs(args, specs);
    const r = await runCmd(group === "judge" ? { run: (c) => label(c) } : scoreCmd, sb, { action, positionals, flags, json: true });
    assert.equal(r.error, undefined, `${cmd}\n${String(r.error)}`);
    assert.equal(r.code, 0, cmd);
    return r;
  }

  /** The categories a printed score config step sets. */
  const configured = (cmd: string) => (cmd.match(/--categories ['"]?([^'"\s]+)/)?.[1] ?? "").split(",");
  const numbered = (n: number) => Array.from({ length: n }, (_, i) => `c${String(i + 1).padStart(3, "0")}`);
  // The mock notes s1, s3 and s4 (tool errors) as mock-1, s2 and s5 as mock-2.
  const five = () => [oneTurn("s1", "a", 2), oneTurn("s2", "b"), oneTurn("s3", "c", 1), oneTurn("s4", "d", 4), oneTurn("s5", "e")];

  test("a numeric or text config of the name stops with exit 2 before any model call or stored note, with --dry-run and --json too", async () => {
    await seed(sb, five());
    await scoreConfig(sb, "rating", "numeric");
    await scoreConfig(sb, "rating-category", "text");
    const model = fake();
    let step = "";
    for (const flags of [{ "max-usd": 1 }, { "dry-run": true }] as Flags[]) {
      for (const json of [true, false]) {
        const r = await run(sb, model, flags, { name: "rating", json });
        assert.equal(r.code, undefined);
        assert.equal(r.error?.reason, "invalid_value", String(r.error));
        assert.equal(r.error.exitCode, 2);
        // It names the type and a name no config has yet.
        assert.equal(r.error.message, "The score config rating is numeric: judge label stores the categories this finds as categorical labels, so it would refuse them under rating. Run judge discover again under another name, such as rating-category-2.");
        assert.match(r.error.next[1], /score configs$/);
        assert.equal(r.stdout, "");
        step = r.error.next[1];
      }
    }
    // No model was called and no note was written: the verdict cache holds nothing, and no score was stored.
    assert.equal(model.reqs.length, 0);
    assert.equal(existsSync(join(sb.env.CODING_SH_HOME!, "judge-cache")), false);
    assert.deepEqual(await sql(sb, "SELECT count(*) FROM scores"), [[0]]);
    // The next step it names runs.
    assert.equal((await runPrinted(step)).json.items.length, 2);

    // Under the name it suggests, discover runs.
    const other = await run(sb, model, { "max-usd": 1 }, { name: "rating-category-2" });
    assert.equal(other.error, undefined, String(other.error));
    assert.equal(other.code, 0);
  });

  test("a config of 99 categories that can't take the 3 found: the steps it prints stay within 100 and each runs", async () => {
    await seed(sb, five());
    const ninetyNine = numbered(99);
    const r0 = await runCmd(scoreCmd, sb, { action: "config", positionals: ["failure"], flags: { type: "categorical", categories: [ninetyNine.join(",")] }, json: true });
    assert.equal(r0.error, undefined, String(r0.error));

    const r = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    // No printed score config step sets more than 100 categories, the most a config allows.
    for (const cmd of r.json.next) if (/ score config /.test(cmd)) assert.ok(configured(cmd).length <= 100, `${configured(cmd).length} categories: ${cmd.slice(0, 60)}...`);
    // Keeping the config's categories adds abstained, its 100th; adopting mock-1, mock-2 and other too would need 103.
    assert.equal(r.json.next.length, 2);
    assert.deepEqual(r.json.choices, { keep: r.json.next });
    assert.deepEqual(r.json.configFull, { needs: 103, max: 100 });
    assert.deepEqual(configured(r.json.next[0]), [...ninetyNine, "abstained"]);
    assert.match(r.json.next[1], /judge label failure --where agent:claude-code --categories ["']?c001,c002,.*,c099["']? --provider mock --max-usd 0\.01$/);

    const text = await run(sb, undefined, { provider: "mock", "max-usd": 1 }, { json: false });
    assert.equal(text.code, 0);
    assert.match(text.stdout, /, not mock-1, mock-2, other or abstained\. Label all 5 sessions the query matches this way \(add --dry-run to check the cost first\)\.\nKeep its categories, estimated \$0\.0000; first add abstained, the value an answer off the list gets, to the score config failure:\n/);
    assert.match(text.stdout, /\nThe new ones don't fit: the config would need 103 categories, and a config allows 100\.\n$/);
    assert.doesNotMatch(text.stdout, /adopt|mock-1,mock-2,other/i);
    assert.doesNotMatch(text.stderr, /--categories-file/);

    // Each printed step runs: the config takes abstained as its 100th category, and the label run is checked.
    assert.equal((await runPrinted(r.json.next[0])).json.config.categories.length, 100);
    const dry = await runPrinted(r.json.next[1]);
    assert.equal(dry.json.dryRun, true);
    assert.equal(dry.json.matched, 5);
  });

  test("a config of 100 categories without abstained: no label step at all, only why", async () => {
    await seed(sb, five());
    const full = async (categories: string[]) => {
      const r = await runCmd(scoreCmd, sb, { action: "config", positionals: ["failure"], flags: { type: "categorical", categories: [categories.join(",")] }, json: true });
      assert.equal(r.error, undefined, String(r.error));
    };
    // The found categories aren't in it, and keeping its own would need abstained as a 101st.
    await full(numbered(100));
    const r = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.equal(r.code, 0);
    assert.deepEqual(r.json.next, []);
    assert.equal(r.json.choices, undefined);
    assert.deepEqual(r.json.configFull, { needs: 104, max: 100 });
    const text = await run(sb, undefined, { provider: "mock", "max-usd": 1 }, { json: false });
    assert.match(text.stdout, /, not mock-1, mock-2, other or abstained\.\nThe new ones don't fit: the config would need 104 categories, and a config allows 100\. Label under another name, or take categories out of the config first\.\n$/);
    assert.doesNotMatch(text.stdout, /^ {2}\S+ (judge label|score config) /m);
    assert.doesNotMatch(text.stderr, /The estimate prices/);

    // The found categories are in it, but abstained would be a 101st.
    await full(["mock-1", "mock-2", "other", ...numbered(97)]);
    const inside = await run(sb, undefined, { provider: "mock", "max-usd": 1 });
    assert.deepEqual(inside.json.next, []);
    assert.deepEqual(inside.json.configFull, { needs: 101, max: 100 });
    const said = await run(sb, undefined, { provider: "mock", "max-usd": 1 }, { json: false });
    assert.match(said.stdout, /\nLabelling all 5 sessions the query matches with these categories needs abstained, the value an answer off the list gets, in the score config failure too: the config would need 101 categories, and a config allows 100\. Label under another name, or take categories out of the config first\.\n$/);
  });
});
