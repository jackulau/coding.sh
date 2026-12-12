// coding.sh score add|list|config|configs, and the score_list / score_add MCP tools.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { openContext } from "../../src/core/context.ts";
import type { Score } from "../../src/core/types.ts";
import { readValue } from "../../src/scores/cli.ts";
import { scoreTools } from "../../src/scores/mcp.ts";
import { ToolError } from "../../src/mcp/protocol.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { join } from "node:path";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { shellWords } from "../cli/_cmd.ts";
import { cli, event, ok, seed, session, T0 } from "../query/_seed.ts";

let env: TmpEnv;

before(async () => {
  env = tmpEnv();
  await seed(env.dataHome, {
    sessions: [session("sess-aaaa1111"), session("sess-bbbb2222", { startedAt: T0 + 3600_000 })],
    events: [{ id: "evt-1", v: 0, sessionId: "sess-aaaa1111", ts: T0 + 1000, agent: "claude-code", kind: "notification", payload: {} }],
    labels: [{ id: "l1", sessionId: "sess-aaaa1111", criterion: "outcome", value: "fail", note: "looped", by: "me", ts: T0 }],
  });
  // A run target must be a stored run.
  const store = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
  try {
    await store.putRun({ id: "r-1", taskId: "t1", bundleId: "b1", attempt: 1, pass: true, verifierExit: 0, agent: { exitCode: 0, timedOut: false, durationMs: 1, stdoutTail: "", stderrTail: "" }, startedAt: T0, endedAt: T0 + 1 });
  } finally {
    await store.close();
  }
  // A case target must be a case in a dataset.
  ok(["dataset", "add", "ds", "--case", JSON.stringify({ id: "c-1", input: "x" })]);
});
after(() => env.restore());

const json = (args: string[]) => JSON.parse(ok([...args, "--json"]).stdout);

describe("readValue", () => {
  test("reads the value as its type, or as what it looks like", () => {
    assert.equal(readValue("4", undefined), 4);
    assert.equal(readValue("-0.5", undefined), -0.5);
    assert.equal(readValue("TRUE", undefined), true);
    assert.equal(readValue("neutral", undefined), "neutral");
    assert.equal(readValue("pass", "boolean"), true);
    assert.equal(readValue("no", "boolean"), false);
    assert.equal(readValue("4", "categorical"), "4");
    assert.equal(readValue("high", "numeric"), "high", "left as typed so validation names the problem");
  });
});

describe("coding.sh score", () => {
  test("configs: empty state names the next step, then config prints the bare id", () => {
    const empty = ok(["score", "configs"]);
    assert.equal(empty.stdout, "");
    assert.match(empty.stderr, /coding\.sh score config helpfulness/);
    assert.equal(ok(["score", "config", "helpfulness", "--type", "numeric", "--min", "0", "--max", "5"]).stdout, "helpfulness\n");
    assert.equal(ok(["score", "config", "tone", "--type", "categorical", "--categories", "positive,neutral", "--categories", "negative"]).stdout, "tone\n");
    assert.deepEqual(json(["score", "configs"]).items.map((c: { name: string; categories?: string[] }) => [c.name, c.categories]), [["helpfulness", undefined], ["tone", ["positive", "neutral", "negative"]]]);
    const bad = cli(["score", "config", "x", "--type", "numeric", "--min", "3", "--max", "1"]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /min must not be above max/);
    assert.equal(cli(["score", "config", "x"]).status, 2, "--type is required");
  });

  test("add: a session prefix, the bare id on stdout, a value out of range exits 2, and the same score again is unchanged", () => {
    const out = ok(["score", "add", "sess-aaaa", "helpfulness", "4", "--comment", "fixed it"]);
    const id = out.stdout.trim();
    assert.match(id, /^[0-9a-f]{64}$/);
    // The session by its shortest reference: the first 8 characters open it here.
    assert.match(out.stderr, /Scored helpfulness = 4 \(numeric\) on session sess-aaa$/m);
    const again = json(["score", "add", "sess-aaaa1111", "helpfulness", "4", "--comment", "fixed it"]);
    assert.equal(again.created, false);
    assert.equal(again.changed, false);
    assert.equal(again.score.id, id);
    const out7 = cli(["score", "add", "sess-aaaa1111", "helpfulness", "7"]);
    assert.equal(out7.status, 2);
    assert.match(out7.stderr, /above helpfulness's maximum 5/);
    const angry = cli(["score", "add", "sess-aaaa1111", "tone", "angry"]);
    assert.equal(angry.status, 2);
    assert.match(angry.stderr, /not one of tone's categories/);
    const missing = cli(["score", "add", "nope-nope", "ok", "1"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Can't find session/);
    assert.equal(cli(["score", "add", "sess-aaaa1111", "ok"]).status, 2);
  });

  test("add: events, cases and runs; types from the value or --type", () => {
    const ev = json(["score", "add", "event:evt-1", "correct", "false", "--source", "code"]).score as Score;
    assert.deepEqual([ev.target, ev.sessionId, ev.dataType, ev.value, ev.source], ["event", "sess-aaaa1111", "boolean", false, "code"]);
    // --session never stands in for the event: an unknown event is not scored, and another session is refused.
    const ghost = cli(["score", "add", "event:evt_nope", "correct", "false", "--source", "code", "--session", "sess-aaaa"]);
    assert.equal(ghost.status, 1);
    assert.match(ghost.stderr, /event not found: evt_nope/);
    const other = cli(["score", "add", "event:evt-1", "correct", "false", "--source", "code", "--session", "sess-bbbb"]);
    assert.equal(other.status, 2);
    assert.match(other.stderr, /event evt-1 belongs to session sess-aaaa1111, not sess-bbbb2222/);
    assert.equal(json(["score", "add", "event:evt-1", "correct", "false", "--source", "code", "--session", "sess-aaaa"]).changed, false, "its own session is fine");
    assert.deepEqual((json(["score", "list", "--name", "correct"]).items as Score[]).map((s) => [s.targetId, s.sessionId]), [["evt-1", "sess-aaaa1111"]]);
    const cs = json(["score", "add", "case:c-1", "tone", "neutral", "--session", "sess-bbbb"]).score as Score;
    assert.deepEqual([cs.target, cs.targetId, cs.sessionId, cs.configId], ["case", "c-1", "sess-bbbb2222", "tone"]);
    const run = json(["score", "add", "run:r-1", "summary", "clean diff", "--type", "text", "--id", "my-id", "--judge-version", "j@2"]).score as Score;
    assert.deepEqual([run.id, run.dataType, run.value, run.judgeVersion, run.sessionId], ["my-id", "text", "clean diff", "j@2", undefined]);
    const unknown = cli(["score", "add", "trace:x", "ok", "1"]);
    assert.equal(unknown.status, 2, "an unknown kind that is not a session id either is a usage error");
    assert.match(unknown.stderr, /unknown score target trace/);
    assert.equal(cli(["score", "add", "event:", "ok", "1"]).status, 2);
  });

  test("add: a typo does not retype a stored score; --type does", () => {
    assert.match(ok(["score", "add", "sess-bbbb2222", "n1", "-5"]).stderr, /Scored n1 = -5 \(numeric\) on session sess-bbb$/m);
    const typo = cli(["score", "add", "sess-bbbb2222", "n1", "1,5"]);
    assert.equal(typo.status, 2);
    assert.match(typo.stderr, /n1 is a numeric score on session sess-bbbb2222, and "1,5" reads as categorical/);
    assert.match(typo.stderr, /--type categorical/);
    assert.match(typo.stderr, /coding\.sh score config n1 --type numeric/);
    assert.deepEqual((json(["score", "list", "--name", "n1"]).items as Score[]).map((s) => [s.dataType, s.value]), [["numeric", -5]]);
    // A number over a person's pass/fail label would drop the label from export labels.
    ok(["score", "add", "sess-aaaa1111", "resolved", "true"]);
    assert.equal(cli(["score", "add", "sess-aaaa1111", "resolved", "0.5"]).status, 2);
    assert.match(ok(["export", "labels"]).stdout, /"sessionId":"sess-aaaa1111","criterion":"resolved","value":"pass"/);
    assert.match(ok(["score", "add", "sess-bbbb2222", "n1", "1,5", "--type", "categorical"]).stderr, /Updated n1 = 1,5 \(categorical\)/);
  });

  test("list: newest first, filters, and labels show up as human boolean scores", () => {
    const all = json(["score", "list"]).items as Score[];
    assert.ok(all.length >= 5);
    assert.deepEqual(all.map((s) => s.ts), [...all.map((s) => s.ts)].sort((a, b) => b - a));
    const label = all.find((s) => s.id === "l1")!;
    assert.deepEqual([label.dataType, label.value, label.source, label.comment], ["boolean", false, "human", "looped"]);
    assert.deepEqual((json(["score", "list", "--name", "helpfulness"]).items as Score[]).map((s) => s.value), [4]);
    assert.deepEqual((json(["score", "list", "--session", "sess-aaaa1111", "--source", "code"]).items as Score[]).map((s) => s.name), ["correct"]);
    assert.deepEqual((json(["score", "list", "--target", "case:c-1"]).items as Score[]).map((s) => s.name), ["tone"]);
    assert.equal(json(["score", "list", "-n", "1"]).items.length, 1);
    const table = ok(["score", "list", "--name", "helpfulness"]).stdout;
    assert.match(table, /^WHEN\tTARGET\tNAME\tVALUE\tSOURCE\tBY\n/);
    assert.match(table, /session:sess-aaaa1111\thelpfulness\t4\thuman\t/);
    // judge calibrate's label source: the label and a human boolean score read back as labels.
    ok(["score", "add", "sess-bbbb2222", "outcome", "true"]);
    assert.match(ok(["export", "labels"]).stdout, /"sessionId":"sess-bbbb2222","criterion":"outcome","value":"pass"/);
  });

  test("list: a list cut by --limit says how many scores are stored and prints the rerun that shows them all", () => {
    const n = (json(["score", "list"]).items as Score[]).length;
    assert.ok(n >= 5);
    assert.equal(json(["score", "list"]).total, undefined, "under the default limit nothing is cut");
    const two = json(["score", "list", "-n", "2"]);
    assert.deepEqual([two.items.length, two.total], [2, n]);
    const cut = ok(["score", "list", "-n", "2"]);
    assert.match(cut.stderr, new RegExp(`\\b2 of ${n} scores\\b`));
    // A typed -n is replaced, not kept beside the new --limit.
    assert.ok(cut.stderr.includes(cliCommand(process.env, ["score", "list", "--limit", String(n)])), cut.stderr);
    assert.match(cut.stderr, new RegExp(`See all ${n}`));
    // Exactly --limit stored is not cut.
    const exact = ok(["score", "list", "--limit", String(n)]);
    assert.match(exact.stderr, new RegExp(`\\b${n} scores\\b`));
    assert.doesNotMatch(exact.stderr, / of \d+ scores|See all/);
    assert.equal(json(["score", "list", "--limit", String(n)]).total, undefined);
    // A filter keeps its own count: one score is one score, with no step.
    assert.equal(json(["score", "list", "--name", "helpfulness"]).items.length, 1);
    const one = ok(["score", "list", "--name", "helpfulness"]);
    assert.match(one.stderr, /\b1 score\b/);
    assert.doesNotMatch(one.stderr, / of \d+ score|See all/);
  });

  test("add: --id again on another target or name replaces the score it held, and says which", () => {
    ok(["score", "add", "sess-aaaa1111", "helpfulness", "2", "--id", "pick-1"]);
    const moved = ok(["score", "add", "sess-bbbb2222", "tone", "neutral", "--id", "pick-1"]);
    assert.equal(moved.stdout, "pick-1\n");
    assert.match(moved.stderr, /Scored tone = neutral \(categorical\) on session sess-bbb$/m);
    assert.match(moved.stderr, /--id pick-1 held helpfulness = 2 on session sess-aaa; that score is replaced/);
    assert.deepEqual((json(["score", "list", "--name", "helpfulness"]).items as Score[]).map((s) => s.value), [4], "the score left its old target");
    const back = json(["score", "add", "sess-aaaa1111", "helpfulness", "2", "--id", "pick-1"]);
    assert.deepEqual([back.replaced?.name, back.replaced?.target, back.replaced?.targetId, back.replaced?.value], ["tone", "session", "sess-bbbb2222", "neutral"]);
    // The same target and name again is an update: nothing else is replaced.
    const update = json(["score", "add", "sess-aaaa1111", "helpfulness", "3", "--id", "pick-1"]);
    assert.deepEqual([update.created, update.changed, update.replaced], [false, true, undefined]);
    const again = ok(["score", "add", "sess-aaaa1111", "helpfulness", "1", "--id", "pick-1"]);
    assert.match(again.stderr, /Updated helpfulness = 1/);
    assert.doesNotMatch(again.stderr, /replaced/);
  });

  test("config: dropping categories that labels use says how many and how to find them; --json has stranded only then", () => {
    const set = (categories: string, ...flags: string[]) => ok(["score", "config", "failure-mode", "--type", "categorical", "--categories", categories, ...flags]);
    assert.doesNotMatch(set("flaky,timeout,other").stderr, /no longer has/);
    ok(["score", "add", "sess-aaaa1111", "failure-mode", "flaky"]);
    ok(["score", "add", "sess-bbbb2222", "failure-mode", "flaky", "--source", "judge"]);
    ok(["score", "add", "event:evt-1", "failure-mode", "timeout"]);
    // Unchanged or widened: nothing new, and no stranded field.
    const same = JSON.parse(set("flaky,timeout,other", "--json").stdout);
    assert.deepEqual(Object.keys(same), ["config", "created"]);
    const wider = set("flaky,timeout,other,docs");
    assert.doesNotMatch(wider.stderr, /no longer has|relabel/i);

    const dropped = set("other,docs");
    assert.equal(dropped.stdout, "failure-mode\n");
    assert.match(dropped.stderr, /Saved config failure-mode \(categorical: other, docs\)/);
    assert.match(dropped.stderr, /3 labels named failure-mode are in categories this config no longer has: flaky \(2: 1 from people, 1 from the judge\), timeout \(1 from people\)\. Relabel them in the config's categories, or add the categories back\./);
    const where = "score.failure-mode:flaky OR score.failure-mode:timeout";
    const step = new RegExp(`(coding\\.sh|codingsh) review create failure-mode-relabel --where ['"]${where.replace(/\./g, "\\.")}['"] --config failure-mode`);
    assert.match(dropped.stderr, step);
    // The step runs as printed: a queue of the sessions the labels are on, then the next name is free.
    assert.equal(JSON.parse(ok(["review", "create", "failure-mode-relabel", "--where", where, "--config", "failure-mode", "--json"]).stdout).total, 2);
    set("flaky,timeout,other,docs");
    const doc = JSON.parse(set("flaky,docs", "--json").stdout);
    assert.deepEqual(Object.keys(doc), ["config", "created", "stranded"]);
    assert.deepEqual(doc.stranded, [{ category: "timeout", count: 1, sources: { human: 1 } }]);
    set("flaky,timeout,docs");
    const one = set("flaky,docs");
    assert.match(one.stderr, /1 label named failure-mode is in a category this config no longer has: timeout \(1 from people\)\. Relabel it in the config's categories, or add the category back\./);
    assert.match(one.stderr, /review create failure-mode-relabel-2 --where ['"]?score\.failure-mode:timeout['"]? --config failure-mode/);
  });
});

describe("score config: dropping categories that turn labels use queues the turns", () => {
  let turnEnv: TmpEnv;
  // sh quoting, whatever the platform, so shellWords reads the printed line back.
  const SH = { SHELL: "/bin/sh", MSYSTEM: undefined, npm_command: undefined };
  // Two sessions of two turns each: the user.message events e1 and e3 open the turns.
  const SESSIONS = ["t1", "t2"].map((id, i) => session(id, { agent: "opencode", startedAt: T0 + i * 1000, stats: { events: 4, turns: 2, toolCalls: 0, toolErrors: 0, filesChanged: 0, usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 } } }));
  const EVENTS = ["t1", "t2"].flatMap((id) => [1, 2, 3, 4].map((n) => event(id, n, n % 2 ? { agent: "opencode", payload: { text: `${id} asks ${n}` } } : { agent: "opencode", kind: "assistant.message", payload: { text: "done" } })));
  /** The printed `coding.sh review create` step, as the words a shell reads. */
  const step = (stderr: string) => {
    const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("coding.sh review create "));
    assert.equal(lines.length, 1, stderr);
    return shellWords(lines[0]!).slice(1);
  };
  const set = (categories: string) => ok(["score", "config", "step", "--type", "categorical", "--categories", categories], SH);

  before(async () => {
    turnEnv = tmpEnv();
    await seed(turnEnv.dataHome, { sessions: SESSIONS, events: EVENTS });
  });
  after(() => turnEnv.restore());

  test("the review step adds --grain turn, runs as printed, and review done replaces each label", () => {
    set("ask,fix,other");
    for (const id of ["t1-e1", "t2-e1"]) ok(["score", "add", `event:${id}`, "step", "ask"]);
    const dropped = set("fix,other");
    assert.match(dropped.stderr, /2 labels named step are in categories this config no longer has: ask \(2 from people\)/);
    assert.match(dropped.stderr, /review the turns they are on and relabel them/);
    const args = step(dropped.stderr);
    assert.deepEqual(args, ["review", "create", "step-relabel", "--where", "score.step:ask", "--config", "step", "--grain", "turn"]);
    // The step runs as printed: a queue of the two turns, each on its prompt event.
    assert.equal(JSON.parse(ok([...args, "--json"]).stdout).total, 2);
    const seen: string[] = [];
    for (;;) {
      const it = JSON.parse(ok(["review", "next", "step-relabel", "--json"]).stdout).next;
      if (!it) break;
      assert.equal(it.target, "event");
      seen.push(it.targetId);
      ok(["review", "done", "step-relabel", String(it.item), "fix"]);
    }
    assert.deepEqual(seen.sort(), ["t1-e1", "t2-e1"]);
    // Each person's label on a turn is replaced, not added beside: no ask is left.
    const labels = (json(["score", "list", "--name", "step"]).items as Score[]).map((s) => [s.target, s.targetId, s.value, s.source]).sort();
    assert.deepEqual(labels, [["event", "t1-e1", "fix", "human"], ["event", "t2-e1", "fix", "human"]]);

    // A label on a session beside one on a turn: the queue of sessions, which holds both.
    set("ask,fix,other");
    ok(["score", "add", "event:t1-e3", "step", "ask"]);
    ok(["score", "add", "session:t2", "step", "ask"]);
    const mixed = set("fix,other");
    assert.match(mixed.stderr, /review the sessions they are on and relabel them/);
    assert.deepEqual(step(mixed.stderr), ["review", "create", "step-relabel-2", "--where", "score.step:ask", "--config", "step"]);
  });
});

describe("MCP score tools", () => {
  const [list, add, batch] = scoreTools();
  const ctx = { env: process.env, cwd: process.cwd(), now: () => Date.now(), store: () => openContext({ env: process.env, cwd: process.cwd() }) };
  // Each call opens the store; close it after.
  const run = async (tool: typeof list, args: Record<string, unknown>) => {
    const c = await ctx.store();
    try {
      return await tool!.run(args, { ...ctx, store: async () => c });
    } finally {
      await c.close();
    }
  };

  test("score_add stores a checked score (latest works), idempotent on a repeat; score_list reads it back", async () => {
    const r = (await run(add!, { targetId: "latest", name: "helpfulness", value: 3, comment: "ok" })) as { score: Score; created: boolean };
    assert.equal(r.created, true);
    assert.deepEqual([r.score.targetId, r.score.source, r.score.configId], ["sess-bbbb2222", "api", "helpfulness"]);
    const again = (await run(add!, { targetId: "latest", name: "helpfulness", value: 3, comment: "ok" })) as { changed: boolean };
    assert.equal(again.changed, false);
    await assert.rejects(run(add!, { targetId: "latest", name: "helpfulness", value: 9 }), (e) => e instanceof ToolError && /maximum 5/.test(e.message));
    await assert.rejects(run(add!, { target: "session", targetId: "missing", name: "x", value: 1 }), (e) => e instanceof ToolError && /session not found/.test(e.message));
    const items = ((await run(list!, { sessionId: "latest", name: "helpfulness", source: "api" })) as { items: Score[] }).items;
    assert.deepEqual(items.map((s) => s.value), [3]);
    assert.equal(((await run(list!, { limit: 1 })) as { items: Score[] }).items.length, 1);
    // The agent passes since, not the CLI's --since.
    await assert.rejects(run(list!, { since: "yesterday-ish" }), (e) => e instanceof ToolError && /^Invalid since "yesterday-ish"/.test(e.message) && !e.message.includes("--since"));
  });

  test("a session id reads as in the CLI: a short id, and latest skips a newer empty session", async () => {
    const r = (await run(add!, { targetId: "sess-aaaa", name: "mcp-prefix", value: true })) as { score: Score };
    assert.equal(r.score.targetId, "sess-aaaa1111");
    const items = ((await run(list!, { sessionId: "sess-aaaa", name: "mcp-prefix" })) as { items: Score[] }).items;
    assert.deepEqual(items.map((s) => s.targetId), ["sess-aaaa1111"]);
    assert.equal(((await run(list!, { target: "session", targetId: "sess-aaaa", name: "mcp-prefix" })) as { items: Score[] }).items.length, 1);
    const cs = (await run(add!, { target: "case", targetId: "c-1", sessionId: "sess-bbbb", name: "mcp-case", value: true })) as { score: Score };
    assert.equal(cs.score.sessionId, "sess-bbbb2222");
    const b = (await run(batch!, { scores: [{ targetId: "sess-bbbb", name: "mcp-prefix", value: false }] })) as { items: { score: Score }[] };
    assert.equal(b.items[0]!.score.targetId, "sess-bbbb2222");
    await assert.rejects(
      run(add!, { targetId: "sess-", name: "mcp-prefix", value: true }),
      (e) => e instanceof ToolError && /^Session id prefix "sess-" matches more than one session: /.test(e.message) && e.error?.reason === "ambiguous" && (e.error.candidates as unknown[]).length === 2,
    );
    // A hook with no work behind it is newer; latest is still the session the CLI's latest names.
    await seed(env.dataHome, { sessions: [session("hook-cccc3333", { startedAt: T0 + 7200_000, stats: { events: 1, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 } })] });
    assert.equal(((await run(add!, { targetId: "latest", name: "mcp-latest", value: true })) as { score: Score }).score.targetId, "sess-bbbb2222");
  });
});
