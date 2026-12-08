// coding.sh judge agreement, end to end: judge label labels 30 sessions, review create
// --stratify picks the same number from each category, a person labels them with review done,
// and judge agreement compares. The model is a fake that labels by the prompt; no test calls a
// real model API. Each test runs in a sandbox with its own CODING_SH_HOME.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { parseArgs, type FlagValue } from "../../src/cli/args.ts";
import * as dataset from "../../src/cli/commands/dataset.ts";
import * as exp from "../../src/cli/commands/exp.ts";
import * as judgeCmd from "../../src/cli/commands/judge.ts";
import { openQueue } from "../../src/cli/commands/judge-agreement.ts";
import { label } from "../../src/cli/commands/judge-label.ts";
import * as review from "../../src/cli/commands/review.ts";
import * as sessionsCmd from "../../src/cli/commands/sessions.ts";
import * as showCmd from "../../src/cli/commands/show.ts";
import * as sqlCmd from "../../src/cli/commands/sql.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { findCommand } from "../../src/cli/registry.ts";
import type { AgentEvent, IndexStore, Session } from "../../src/core/types.ts";
import type { ChatProvider } from "../../src/judge/providers.ts";
import * as score from "../../src/scores/cli.ts";
import { addScore, listScores } from "../../src/scores/scores.ts";
import { registerIndexStore } from "../../src/store/factory.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { mkSession, runCmd, sandbox, shellWords, type Sandbox } from "./_cmd.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");

/** 18 bug sessions, 8 feature sessions and 4 question sessions, each with one prompt. */
function seedData(): { sessions: Session[]; events: AgentEvent[] } {
  const sessions: Session[] = [];
  const events: AgentEvent[] = [];
  const add = (prefix: string, count: number, title: string, prompt: string) => {
    for (let i = 1; i <= count; i++) {
      const id = `${prefix}${String(i).padStart(2, "0")}`;
      sessions.push(mkSession(id, T0 + sessions.length * 60_000, { title: `${title} ${i}` }));
      events.push({ id: `${id}-e1`, v: 0, sessionId: id, ts: T0, agent: "claude-code", kind: "user.message", payload: { text: `${prompt} ${i}` } });
    }
  };
  add("b", 18, "crash fix", "fix the crash in module");
  add("f", 8, "new widget", "build a widget for page");
  add("q", 4, "how it works", "how does the cache work in module");
  return { sessions, events };
}

/** A model that labels by the prompt: crash is a bug, widget a feature, the rest a question. */
const byPrompt: ChatProvider = {
  name: "fake",
  model: "unpriced-test-model",
  params: {},
  async complete(req) {
    const category = req.user.includes("crash") ? "bug" : req.user.includes("widget") ? "feature" : "question";
    return { text: JSON.stringify({ category, reason: "from the prompt" }), model: "unpriced-test-model" };
  },
};

function agreement(sb: Sandbox, positionals: string[], flags: Record<string, string | number> = {}, json = true) {
  return runCmd(judgeCmd, sb, { action: "agreement", positionals, flags, json });
}

/** Label every session as kind with the fake model. */
async function judge(sb: Sandbox): Promise<void> {
  const r = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], "max-usd": 1 }, json: true });
  assert.equal(r.error, undefined, String(r.error));
  assert.deepEqual(r.json.counts, { bug: 18, feature: 8, question: 4, abstained: 0 });
}

/** Work through the queue as a person: the judge's question sessions are a feature to them, the rest match. */
async function labelByHand(sb: Sandbox, queue: string): Promise<number> {
  let done = 0;
  for (;;) {
    const r = await runCmd(review, sb, { action: "next", positionals: [queue], json: true });
    assert.equal(r.error, undefined, String(r.error));
    const it = r.json.next;
    if (!it) return done;
    const value = it.targetId.startsWith("q") ? "feature" : it.targetId.startsWith("f") ? "feature" : "bug";
    const d = await runCmd(review, sb, { action: "done", positionals: [queue, String(it.item), value], json: true });
    assert.equal(d.error, undefined, String(d.error));
    done++;
  }
}

/** The score config for kind: the judge's three categories and abstained. */
async function config(): Promise<void> {
  const cfg = await runCmd(score, sb, { action: "config", positionals: ["kind"], flags: { type: "categorical", categories: ["bug,feature,question,abstained"] } });
  assert.equal(cfg.error, undefined, String(cfg.error));
}

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox({ CODING_SH_USER: "ana" });
  assert.ok(sb.env.CODING_SH_HOME && sb.env.CODING_SH_HOME.startsWith(sb.root), "CODING_SH_HOME must be a temp dir");
});
afterEach(() => sb.cleanup());

describe("judge agreement: from the judge's labels to a verdict", () => {
  test("a stratified sample labelled by hand gives the hand-computed weighted kappa, and the verdict follows the flags", async () => {
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);

    // Before anyone labels a session: too few, with every step to a hand-labelled sample.
    const none = await agreement(sb, ["kind"]);
    assert.equal(none.error, undefined, String(none.error));
    assert.equal(none.code, 1);
    assert.deepEqual([none.json.judged, none.json.n, none.json.people, none.json.verdict], [30, 0, 0, "too-few"]);
    assert.deepEqual(none.json.reasons, ["no sessions have a label from the judge and from a person (need 20)"]);
    assert.equal(none.json.next.length, 4);
    assert.match(none.json.next[0], /score config kind --type categorical --categories .?bug,feature,question,abstained.?$/);
    assert.match(none.json.next[1], /review create kind-check --where (['\"]?)has:score\.kind@judge -has:score\.kind@human\1 --config kind --sample 30 --stratify kind$/);
    assert.match(none.json.next[2], /review next kind-check$/);
    assert.match(none.json.next[3], /judge agreement kind$/);
    const noneText = await agreement(sb, ["kind"], {}, false);
    assert.equal(noneText.code, 1);
    assert.equal(noneText.stdout, "No one has labelled any of the 30 sessions the judge labelled as kind.\n");
    // No pairs: no estimates in --json, and no block in the text above.
    assert.ok(!none.json.categories.some((x: object) => "estimate" in x || "estimateCI" in x), JSON.stringify(none.json.categories));
    assert.equal(none.json.unchecked, undefined);
    assert.match(noneText.stderr, /Label a sample of sessions by hand, the same number from each of the judge's categories, then compare:/);
    assert.match(noneText.stderr, /review create kind-check .*--stratify kind\n.*review next kind-check\n.*judge agreement kind\n/);

    const cfg = await runCmd(score, sb, { action: "config", positionals: ["kind"], flags: { type: "categorical", categories: ["bug,feature,question,abstained"] } });
    assert.equal(cfg.error, undefined, String(cfg.error));

    // 12 across 3 categories: 4 from each, all 4 question sessions among them.
    const made = await runCmd(review, sb, { action: "create", positionals: ["kind-check"], flags: { where: "has:score.kind@judge", config: "kind", sample: 12, stratify: "kind" } });
    assert.equal(made.error, undefined, String(made.error));
    assert.match(made.stderr + made.stdout, /bug 4 of 18, feature 4 of 8, question 4 of 4/);
    // With the queue made and not yet done, the steps go on with it, from judge agreement and judge label alike.
    const started = await agreement(sb, ["kind"]);
    assert.equal(started.json.next.length, 2);
    assert.match(started.json.next[0], /review next kind-check$/);
    assert.match(started.json.next[1], /judge agreement kind$/);
    const relabel = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], "max-usd": 1 }, json: true });
    assert.match(relabel.json.next[1], /review next kind-check$/);
    assert.match(relabel.json.next[2], /judge agreement kind$/);
    assert.equal(await labelByHand(sb, "kind-check"), 12);

    // Weighted by 18/4, 8/4 and 4/4: po = 26/30, pe = (18*18 + 8*12 + 4*0)/900 = 420/900,
    // kappa = (26/30 - 420/900) / (1 - 420/900) = 0.75. Each category's 4 checks agree all the way
    // or not at all, and 4 checks leave its agreement uncertain, so the CI has width.
    const few = await agreement(sb, ["kind"]);
    assert.equal(few.error, undefined, String(few.error));
    assert.equal(few.code, 1);
    const r = few.json;
    assert.deepEqual(Object.keys(r), ["name", "grain", "judged", "n", "people", "agreement", "kappa", "kappaCI", "weighted", "categories", "confusions", "threshold", "minN", "verdict", "reasons", "next"]);
    assert.equal(r.name, "kind");
    assert.equal(r.grain, "session");
    assert.equal(r.judged, 30);
    assert.equal(r.n, 12);
    assert.equal(r.people, 1);
    assert.ok(Math.abs(r.agreement - 26 / 30) < 1e-12, String(r.agreement));
    assert.ok(Math.abs(r.kappa - 0.75) < 1e-12, String(r.kappa));
    assert.ok(r.kappaCI.lo < 0.6 && r.kappaCI.hi > 0.75, JSON.stringify(r.kappaCI));
    assert.equal(r.kappaCI.level, 0.95);
    assert.equal(r.weighted, true);
    const cat = Object.fromEntries(r.categories.map((x: { category: string }) => [x.category, x]));
    assert.equal(cat.bug.judged, 18);
    assert.equal(cat.bug.precision, 1);
    assert.equal(cat.bug.recall, 1);
    assert.equal(cat.feature.precision, 1);
    assert.ok(Math.abs(cat.feature.recall - 8 / 12) < 1e-12);
    assert.equal(cat.question.precision, 0);
    assert.equal(cat.question.recall, undefined);
    assert.equal(r.confusions.length, 1);
    assert.equal(r.confusions[0].judge, "question");
    assert.equal(r.confusions[0].human, "feature");
    assert.equal(r.confusions[0].count, 4);
    assert.match(r.confusions[0].examples[0].sessionId, /^q0[1-4]$/);
    assert.equal(r.verdict, "too-few");
    assert.deepEqual(r.reasons, ["only 12 sessions have a label from the judge and from a person (need 20)"]);
    // Label more: a new queue, since kind-check is taken; no score config step, since kind has one now.
    assert.ok(r.next.some((s: string) => /review create kind-check-2 .*--stratify kind$/.test(s)), r.next.join("\n"));
    assert.ok(!r.next.some((s: string) => /score config/.test(s)), r.next.join("\n"));

    const ok = await agreement(sb, ["kind"], { "min-n": 10 });
    assert.equal(ok.code, 0);
    assert.equal(ok.json.verdict, "trusted");
    // 4 question checks are too few to call the category, so kappa decides; the CI says to label more.
    assert.deepEqual(ok.json.reasons, [`the κ CI's lower bound ${ok.json.kappaCI.lo.toFixed(2)} is below 0.6: label more sessions to tighten it`]);
    // Trusted: count, read the largest category (bug, about 18), make it a dataset, then a new
    // queue while the CI is wide. No label step: the judge labelled every session.
    assert.equal(ok.json.next.length, 6, ok.json.next.join("\n"));
    assert.match(ok.json.next[0], /sessions --facets .?score\.kind@judge.?$/);
    assert.match(ok.json.next[1], /sessions --where .?score\.kind@judge:bug.?$/);
    assert.match(ok.json.next[2], /dataset add kind-bug --where .?score\.kind@judge:bug.? --sample 50 --dry-run$/);
    assert.match(ok.json.next[3], /review create kind-check-2 --where (['\"]?)has:score\.kind@judge -has:score\.kind@human\1 --config kind --sample 30 --stratify kind$/);
    assert.match(ok.json.next[4], /review next kind-check-2$/);
    // The comparison after keeps --min-n, so it checks the gate this one did.
    assert.match(ok.json.next[5], /judge agreement kind --min-n 10$/);
    assert.equal(ok.json.confused, undefined);

    // The text report: the numbers, the table, the confusion with an example, the verdict.
    const text = await agreement(sb, ["kind"], { "min-n": 10 }, false);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /^Agreement on kind, by session: 12 compared of 30 judged, 1 person$/m);
    assert.match(text.stdout, /^ {2}agreement {2}87%$/m);
    const printed = /^ {2}kappa {6}0\.75 \(95% CI (\d\.\d\d) to (\d\.\d\d)\)$/m.exec(text.stdout);
    assert.ok(printed, text.stdout);
    assert.notEqual(printed[1], printed[2], "the interval is not one value");
    assert.deepEqual([printed[1], printed[2]], [ok.json.kappaCI.lo.toFixed(2), ok.json.kappaCI.hi.toFixed(2)]);
    assert.match(text.stdout, /^CATEGORY\s+JUDGED\s+JUDGE\s+PERSON\s+PRECISION\s+RECALL\nbug\s+18\s+4\s+4\s+100%\s+100%\nfeature\s+8\s+4\s+8\s+100%\s+67%\nquestion\s+4\s+4\s+0\s+0%\s+-\n/m);
    assert.match(text.stdout, /^ {2}Weighted: each item counts JUDGED \/ JUDGE times, so the numbers stand for every item the judge labelled\.$/m);
    assert.match(text.stdout, /^ {2}question -> feature +4 {2}e\.g\. session q0[1-4]/m);
    // The estimates: bug's 4 checks of 18 are all bug, so 18; feature's 4 of 8 are all feature, and
    // question's 4 of 4 are a feature to the person, so feature 8 + 4 = 12 and question 0.
    const est = Object.fromEntries(ok.json.categories.map((x: { category: string }) => [x.category, x]));
    assert.deepEqual([est.bug.estimate, est.feature.estimate, est.question.estimate], [18, 12, 0]);
    const block = /^Estimated sessions in each category, from 12 checks of 30 judged \(95% CI\):\n((?: {2}.*\n){3})/m.exec(text.stdout);
    assert.ok(block, text.stdout);
    const span = (c: string) => `(${Math.round(est[c].estimateCI.lo)} to ${Math.round(est[c].estimateCI.hi)})`;
    assert.deepEqual(
      block[1]!.trimEnd().split("\n").map((l) => l.trim().split(/ {2,}/)),
      [
        ["bug", "18", span("bug"), "judge said 18"],
        ["feature", "12", span("feature"), "judge said 8"],
        ["question", "0", span("question"), "judge said 4"],
      ],
    );
    assert.notEqual(span("feature"), "(12 to 12)", "4 checks of 8 leave the split uncertain");
    assert.match(text.stdout, /Trusted: kappa 0\.75 is at or above 0\.6, on 12 sessions \(at least 10\)\n {2}the κ CI's lower bound \d\.\d\d is below 0\.6: label more sessions to tighten it\n/);

    // A stricter threshold: not trusted, the confused pair named, and the step to read those sessions.
    const strict = await agreement(sb, ["kind"], { threshold: 0.8, "min-n": 10 }, false);
    assert.equal(strict.code, 1);
    assert.match(strict.stdout, /Not trusted: kappa 0\.75 is below 0\.8/);
    assert.match(strict.stdout, /Confused most: feature and question \(4\)\. Merge each pair into one category, or sharpen their definitions in the categories file\./);
    const sj = await agreement(sb, ["kind"], { threshold: 0.8, "min-n": 10 });
    assert.equal(sj.json.verdict, "not-trusted");
    assert.deepEqual(sj.json.confused, [{ categories: ["feature", "question"], count: 4 }]);
    assert.match(sj.json.next[0], /sessions --where .?score\.kind@judge:question score\.kind@human:feature.?$/);
    assert.match(sj.json.next[1], /judge label kind --where .?has:score\.kind@judge.? --categories .?bug,feature,question.? --max-usd 1$/);
    assert.match(strict.stderr, /Then label again with the categories of the kind score config\. To sharpen their definitions, pass a categories file with --categories-file in place of --categories: judge discover --json writes one, or write one by hand\. Keep the category names of the kind score config, or add new ones to it with score config first\. Add --dry-run to see the count and the cost first:\n.*judge label kind --where /);

    // --where scopes both sides to the sessions it matches: the crash sessions are all bug.
    const scoped = await agreement(sb, ["kind"], { where: "title:crash" });
    assert.equal(scoped.json.judged, 18);
    assert.equal(scoped.json.n, 4);
    assert.equal(scoped.json.weighted, undefined);
    assert.equal(scoped.json.verdict, "too-few");
    const one = await agreement(sb, ["kind"], { where: "title:crash", "min-n": 2 });
    assert.equal(one.json.verdict, "undefined");
    assert.equal(one.json.kappa, undefined);
    assert.equal(one.json.agreement, 1);
  });

  test("turn labels: the check is a stratified review queue of turns, labelled on each turn's prompt", async () => {
    // 8 sessions of two turns: each opens with a crash (bug), then asks for a widget (feature) or about the cache (question).
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    const ev = (id: string, n: number, kind: AgentEvent["kind"], text: string): AgentEvent => ({ id: `${id}-e${n}`, v: 0, sessionId: id, ts: T0 + n * 1000, agent: "claude-code", kind, payload: { text } });
    for (let i = 1; i <= 8; i++) {
      const id = `t${i}`;
      sessions.push(mkSession(id, T0 + i * 60_000));
      events.push(ev(id, 1, "user.message", `fix the crash in module ${i}`), ev(id, 2, "assistant.message", "done"));
      events.push(ev(id, 3, "user.message", i <= 4 ? `build a widget for page ${i}` : `how does the cache work in module ${i}`), ev(id, 4, "assistant.message", "done"));
    }
    await sb.seed(sessions, events);
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], grain: "turn", "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
    assert.deepEqual(judged.json.counts, { bug: 8, feature: 4, question: 4, abstained: 0 });

    // The plan is a review queue of turns, stratified by the label, not a SQL sample and score add.
    const none = await agreement(sb, ["kind"], { grain: "turn" });
    assert.equal(none.error, undefined, String(none.error));
    assert.deepEqual([none.json.grain, none.json.judged, none.json.n, none.json.verdict], ["turn", 16, 0, "too-few"]);
    assert.equal(none.json.next.length, 4, none.json.next.join("\n"));
    assert.match(none.json.next[0], /score config kind --type categorical --categories .?bug,feature,question,abstained.?$/);
    assert.match(none.json.next[1], /review create kind-check --grain turn --where (['\"]?)has:score\.kind@judge -has:score\.kind@human\1 --config kind --sample 30 --stratify kind$/);
    assert.match(none.json.next[2], /review next kind-check$/);
    assert.match(none.json.next[3], /judge agreement kind --grain turn$/);
    assert.doesNotMatch(none.json.next.join("\n"), /event:<EVENT>| sql /);
    assert.ok(judged.json.next.some((x: string) => /review create kind-check --grain turn .*--stratify kind$/.test(x)), judged.json.next.join("\n"));

    const cfg = await runCmd(score, sb, { action: "config", positionals: ["kind"], flags: { type: "categorical", categories: ["bug,feature,question,abstained"] } });
    assert.equal(cfg.error, undefined, String(cfg.error));
    const made = await runCmd(review, sb, { action: "create", positionals: ["kind-check"], flags: { where: "has:score.kind@judge", config: "kind", grain: "turn", sample: 9, stratify: "kind" } });
    assert.equal(made.error, undefined, String(made.error));
    assert.match(made.stderr + made.stdout, /Made review queue kind-check: 9 turns \(of 16 matching\)/);
    assert.match(made.stderr + made.stdout, /bug 3 of 8, feature 3 of 4, question 3 of 4/);
    // With the queue made, the turn plan goes on with it; a session plan for the label would not.
    const started = await agreement(sb, ["kind"], { grain: "turn" });
    assert.match(started.json.next[0], /review next kind-check$/);
    assert.match(started.json.next[1], /judge agreement kind --grain turn$/);
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      assert.equal(await openQueue(index, "kind", "session"), undefined);
      assert.equal(await openQueue(index, "kind", "turn"), "kind-check");
    } finally {
      await index.close();
    }

    // A person labels each turn from the prompt review next shows; to them a cache question is a feature.
    let done = 0;
    for (;;) {
      const r = await runCmd(review, sb, { action: "next", positionals: ["kind-check"], json: true });
      assert.equal(r.error, undefined, String(r.error));
      const it = r.json.next;
      if (!it) break;
      assert.equal(it.target, "event");
      assert.equal(it.turn, it.targetId.endsWith("-e1") ? 1 : 2, it.targetId);
      const value = /crash/.test(it.prompt) ? "bug" : "feature";
      const d = await runCmd(review, sb, { action: "done", positionals: ["kind-check", String(it.item), value], json: true });
      assert.equal(d.error, undefined, String(d.error));
      assert.deepEqual([d.json.score.target, d.json.score.targetId], ["event", it.targetId]);
      done++;
    }
    assert.equal(done, 9);
    const after = await agreement(sb, ["kind"], { grain: "turn", "min-n": 5 });
    assert.equal(after.error, undefined, String(after.error));
    assert.deepEqual([after.json.judged, after.json.n, after.json.people], [16, 9, 1]);
    assert.deepEqual(
      after.json.confusions.map((x: { judge: string; human: string; count: number }) => [x.judge, x.human, x.count]),
      [["question", "feature", 3]],
    );
  });

  test("labels on the other grain, an unknown name and bad flags", async () => {
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);

    const turns = await agreement(sb, ["kind"], { grain: "turn" });
    assert.equal(turns.error?.reason, "not_found");
    assert.match(turns.error.message, /No turns have a judge label named "kind"/);
    assert.match(turns.error.next[0], /kind has 30 judge labels on sessions/);
    assert.match(turns.error.next[1], /judge agreement kind --grain session$/);
    // The step at the other grain keeps the gate as given.
    const gated = await agreement(sb, ["kind"], { grain: "turn", threshold: 0.7, "min-n": 40 });
    assert.equal(gated.error?.reason, "not_found");
    assert.match(gated.error.next[1], /judge agreement kind --grain session --threshold 0\.7 --min-n 40$/);

    const unknown = await agreement(sb, ["mood"]);
    assert.equal(unknown.error?.reason, "not_found");
    assert.match(unknown.error.next[1], /judge label mood --where '<QUERY>' --categories <A,B,C> --max-usd 1$/);

    assert.equal((await agreement(sb, [])).error?.reason, "missing_argument");
    assert.equal((await agreement(sb, ["a b"])).error?.reason, "invalid_argument");
    assert.equal((await agreement(sb, ["kind"], { grain: "day" })).error?.reason, "invalid_argument");
    assert.equal((await agreement(sb, ["kind"], { threshold: 2 })).error?.reason, "invalid_argument");
    assert.equal((await agreement(sb, ["kind"], { "min-n": 0 })).error?.name, "UsageError");
    assert.equal((await agreement(sb, ["kind"], { where: "(" })).error?.name, "CliError");

    // --stratify picks across categories, so it needs a sample size.
    const noSample = await runCmd(review, sb, { action: "create", positionals: ["q1"], flags: { where: "has:score.kind@judge", config: "kind", stratify: "kind" } });
    assert.equal(noSample.error?.reason, "missing_value");
  });

  test("labels from two judge versions: a warning, a verdict on the newest run's, and --by version or month", async () => {
    // November: a model that calls every session a feature labels all 30. December: the model
    // that labels by the prompt, with a prompt of its own (another version), labels again the 12
    // that are not crash sessions. A person labels all 30 as what they are.
    const allFeature: ChatProvider = { ...byPrompt, complete: async () => ({ text: JSON.stringify({ category: "feature", reason: "always" }), model: "unpriced-test-model" }) };
    const labelAt = async (provider: ChatProvider, at: string, flags: Record<string, FlagValue>) => {
      const r = await runCmd({ run: (c) => label(c, { provider, now: () => Date.parse(at) }) }, sb, { action: "label", positionals: ["kind"], flags: { categories: ["bug", "feature", "question"], "max-usd": 1, ...flags }, json: true });
      assert.equal(r.error, undefined, String(r.error));
      return r.json;
    };
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    const nov = await labelAt(allFeature, "2026-11-20T10:00:00Z", { where: "agent:claude-code" });
    const dec = await labelAt(byPrompt, "2026-12-02T10:00:00Z", { where: "-title:crash", prompt: "Label by what the prompt asks for." });
    assert.notEqual(nov.judgeVersion, dec.judgeVersion);
    assert.equal(dec.items, 12);
    assert.equal(dec.olderVersion, undefined, "every session in its scope has its label");
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const s of sessions) {
        const value = s.id.startsWith("b") ? "bug" : s.id.startsWith("f") ? "feature" : "question";
        await addScore(index, { target: "session", targetId: s.id, name: "kind", dataType: "categorical", value }, { by: "ana", source: "human", now: T0 });
      }
    } finally {
      await index.close();
    }

    // Pooled, 12 of 30 agree and kappa is about 0.2. The newest run agrees on all 12 it labelled.
    const r = await agreement(sb, ["kind"], { "min-n": 10 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.code, 0);
    assert.deepEqual(r.json.versions, [
      { version: nov.judgeVersion, judged: 18 },
      { version: dec.judgeVersion, judged: 12, newest: true },
    ]);
    assert.deepEqual([r.json.judged, r.json.n, r.json.kappa, r.json.verdict], [12, 12, 1, "trusted"]);
    assert.deepEqual(r.json.excluded, { olderVersion: 18 });
    assert.equal(r.json.reasons.at(-1), `the judge's labels mix 2 versions: only the labels of the newest run count (${dec.judgeVersion}, on 12 sessions); 18 sessions with an older label are left out`);
    assert.equal(r.json.by, undefined);
    assert.equal(r.json.groups, undefined);
    // The step keeps the gate as given: --min-n here, --threshold below.
    assert.match(r.json.next.at(-1), /judge agreement kind --by version --min-n 10$/);
    const gated = await agreement(sb, ["kind"], { threshold: 0.7 });
    assert.match(gated.json.next.at(-1), /judge agreement kind --by version --threshold 0\.7$/);
    assert.match((await agreement(sb, ["kind"])).json.next.at(-1), /judge agreement kind --by version$/);

    const text = await agreement(sb, ["kind"], { "min-n": 10 }, false);
    assert.equal(text.code, 0);
    assert.ok(
      text.stderr.includes(`The judge's labels of kind come from 2 versions: ${nov.judgeVersion} on 18 sessions, ${dec.judgeVersion} on 12 sessions (newest). Only the newest run's labels count toward the verdict. A run with --examples leaves the items it shows the model out of the run on purpose, so they keep an older label; to see how each version agrees, add --by version.`),
      text.stderr,
    );
    assert.match(text.stdout, /^Agreement on kind, by session: 12 compared of 12 judged, 1 person$/m);
    assert.match(text.stdout, /^Left out of 18 labelled items: 18 with a judge label from an older version.$/m);
    assert.match(text.stdout, /Trusted: kappa 1\.00 is at or above 0\.6/);

    // --by version: November's version never agrees (kappa 0), December's always does.
    const byVersion = await agreement(sb, ["kind"], { "min-n": 10, by: "version" });
    assert.equal(byVersion.code, 0);
    assert.equal(byVersion.json.by, "version");
    assert.deepEqual(
      byVersion.json.groups.map((g: Record<string, unknown>) => [g.version, g.judged, g.n, g.agreement, g.kappa, g.verdict, g.excluded]),
      [
        [nov.judgeVersion, 18, 18, 0, 0, "not-trusted", undefined],
        [dec.judgeVersion, 12, 12, 1, 1, "trusted", undefined],
      ],
    );
    assert.equal(byVersion.json.verdict, "trusted");
    assert.ok(!(byVersion.json.next ?? []).some((x: string) => x.includes("--by")), "the report on each version is here already");
    const versionText = await agreement(sb, ["kind"], { "min-n": 10, by: "version" }, false);
    assert.match(versionText.stdout, /^Agreement on kind for each judge version, by session:\nVERSION\s+JUDGED\s+COMPARED\s+AGREEMENT\s+KAPPA\s+CI\s+VERDICT\n/m);
    assert.match(versionText.stdout, new RegExp(`^${nov.judgeVersion}\\s+18\\s+18\\s+0%\\s+0\\.00\\s+\\S+ to \\S+\\s+not-trusted$`, "m"));
    assert.match(versionText.stdout, new RegExp(`^${dec.judgeVersion} \\(newest\\)\\s+12\\s+12\\s+100%\\s+1\\.00\\s+\\S+ to 1\\.00\\s+trusted$`, "m"));
    assert.match(versionText.stdout, /^ {2}JUDGED counts the sessions whose judge label is in the row; COMPARED, those a person labelled too\.$/m);
    assert.ok(!versionText.stderr.includes("add --by version"), versionText.stderr);

    // --by month: the UTC month of each run's label time.
    const byMonth = await agreement(sb, ["kind"], { "min-n": 10, by: "month" });
    assert.deepEqual(
      byMonth.json.groups.map((g: Record<string, unknown>) => [g.month, g.judged, g.n, g.kappa, g.verdict]),
      [
        ["2026-11", 18, 18, 0, "not-trusted"],
        ["2026-12", 12, 12, 1, "trusted"],
      ],
    );
    assert.equal(byMonth.json.by, "month");
    const monthText = await agreement(sb, ["kind"], { "min-n": 10, by: "month" }, false);
    assert.match(monthText.stdout, /^Agreement on kind for each month the judge's labels were stored \(UTC\), by session:\nMONTH\s+JUDGED/m);
    assert.match(monthText.stdout, /^2026-11\s+18\s+18\s+0%\s+0\.00\s.*not-trusted$/m);
    assert.match(monthText.stdout, /^2026-12\s+12\s+12\s+100%\s+1\.00\s.*\strusted$/m);

    const bad = await agreement(sb, ["kind"], { by: "day" });
    assert.equal(bad.error?.reason, "invalid_argument");
    assert.match(bad.error.message, /--by must be version or month, got "day"/);
  });

  test("kappa clears the threshold, but a person contradicts most of one judge category: not trusted, and the report says which", async () => {
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);
    // A person labels all 30: 5 of the judge's 8 feature sessions are a bug to them, the rest match.
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const s of sessions) {
        const value = s.id.startsWith("b") || /^f0[1-5]$/.test(s.id) ? "bug" : s.id.startsWith("f") ? "feature" : "question";
        await addScore(index, { target: "session", targetId: s.id, name: "kind", dataType: "categorical", value }, { by: "ana", source: "human", now: T0 });
      }
    } finally {
      await index.close();
    }

    // po = 25/30, pe = (18*23 + 8*3 + 4*4)/900 = 454/900, kappa = 296/446 = 0.66.
    const r = await agreement(sb, ["kind"]);
    assert.equal(r.code, 1);
    assert.ok(Math.abs(r.json.kappa - 296 / 446) < 1e-12, String(r.json.kappa));
    assert.equal(r.json.verdict, "not-trusted");
    assert.deepEqual(r.json.reasons, ["the judge's feature labels match a person in 3 of 8 checks"]);
    assert.deepEqual(r.json.confused, [{ categories: ["bug", "feature"], count: 5 }]);
    assert.match(r.json.next[0], /sessions --where .?score\.kind@judge:feature score\.kind@human:bug.?$/);

    const text = await agreement(sb, ["kind"], {}, false);
    assert.equal(text.code, 1);
    assert.match(text.stdout, /Not trusted: kappa 0\.66 is at or above 0\.6, but the judge's feature labels match a person in 3 of 8 checks; count by the estimates above, not by the judge's labels/);
    // Every session checked: the estimates are the person's counts, exactly.
    assert.match(text.stdout, /^Estimated sessions in each category, from 30 checks of 30 judged:\n {2}bug {7}23 {2}\(exact\) {2}judge said 18\n {2}feature {4}3 {2}\(exact\) {2}judge said 8\n {2}question {3}4 {2}\(exact\) {2}judge said 4\n/m);
    assert.match(text.stdout, /Confused most: bug and feature \(5\)\./);
  });

  test("a judge category with no check: the estimates leave its sessions out, and the report names them", async () => {
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);
    // A person checks 4 of the judge's bug sessions and 4 of its feature ones, and no question one.
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const id of ["b01", "b02", "b03", "b04", "f01", "f02", "f03", "f04"]) {
        await addScore(index, { target: "session", targetId: id, name: "kind", dataType: "categorical", value: id.startsWith("b") ? "bug" : "feature" }, { by: "ana", source: "human", now: T0 });
      }
    } finally {
      await index.close();
    }

    const r = await agreement(sb, ["kind"], { "min-n": 5 });
    assert.equal(r.json.unchecked, 4);
    const est = Object.fromEntries(r.json.categories.map((x: { category: string }) => [x.category, x]));
    assert.deepEqual([est.bug.estimate, est.feature.estimate, est.question.estimate], [18, 8, 0]);
    const text = await agreement(sb, ["kind"], { "min-n": 5 }, false);
    assert.match(text.stdout, /^Estimated sessions in each category, from 8 checks of 26 judged \(95% CI\):$/m);
    assert.match(text.stdout, /^ {2}question {3}0 {2}\(0 to \d+\) +judge said 4, none checked$/m);
    assert.match(text.stdout, /^ {2}Not in the estimates: 4 sessions the judge put in question \(4\), with no check yet\. A check queue \(review create --stratify\) takes some from every category\.$/m);
  });

  test("labels in a category the score config dropped: score config counts them, and judge agreement warns", async () => {
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const s of sessions) {
        const value = s.id.startsWith("b") ? "bug" : s.id.startsWith("f") ? "feature" : "question";
        await addScore(index, { target: "session", targetId: s.id, name: "kind", dataType: "categorical", value }, { by: "ana", source: "human", now: T0 });
      }
    } finally {
      await index.close();
    }
    const config = (categories: string) => runCmd(score, sb, { action: "config", positionals: ["kind"], flags: { type: "categorical", categories: [categories] } });

    const before = await agreement(sb, ["kind"]);
    assert.equal(before.json.offConfig, undefined, "no config, nothing to check against");
    const all = await config("bug,feature,question");
    assert.equal(all.error, undefined, String(all.error));
    assert.doesNotMatch(all.stderr, /no longer has/);
    const kept = await agreement(sb, ["kind"], {}, false);
    assert.doesNotMatch(kept.stderr, /no longer has/);

    // Dropping question strands the judge's 4 labels and the person's 4.
    const dropped = await config("bug,feature");
    assert.equal(dropped.error, undefined, String(dropped.error));
    assert.match(dropped.stderr, /8 labels named kind are in categories this config no longer has: question \(8: 4 from people, 4 from the judge\)\./);
    assert.match(dropped.stderr, /review create kind-relabel --where .?score\.kind:question.? --config kind\n/);
    const r = await agreement(sb, ["kind"]);
    assert.deepEqual(r.json.offConfig, [{ value: "question", human: 4, judge: 4 }]);
    assert.equal(r.json.reasons.at(-1), "4 compared sessions have labels outside the categories of the score config kind: question (4 from people, 4 from the judge); relabel them, or add the category back to the config");
    assert.deepEqual([r.json.n, r.json.kappa, r.json.verdict, r.json.categories], [before.json.n, before.json.kappa, before.json.verdict, before.json.categories], "the numbers do not move");
    const text = await agreement(sb, ["kind"], {}, false);
    assert.ok(
      text.stderr.includes("! Compared labels of kind have values its score config no longer has: question (4 from people, 4 from the judge). They still count toward the verdict. Relabel them in the config's categories, or add the category back with score config."),
      text.stderr,
    );
  });

  test("after a merge, score recode moves the labels and judge agreement stops counting the old category", async () => {
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const s of sessions) {
        const value = s.id.startsWith("b") ? "bug" : s.id.startsWith("f") ? "feature" : "question";
        await addScore(index, { target: "session", targetId: s.id, name: "kind", dataType: "categorical", value }, { by: "ana", source: "human", now: T0 });
      }
    } finally {
      await index.close();
    }
    for (const categories of ["bug,feature,question", "bug,feature"]) {
      const r = await runCmd(score, sb, { action: "config", positionals: ["kind"], flags: { type: "categorical", categories: [categories] } });
      assert.equal(r.error, undefined, String(r.error));
    }
    const recode = (flags: Record<string, FlagValue>) => runCmd(score, sb, { action: "recode", positionals: ["kind"], flags: { map: ["question=feature"], ...flags }, json: true });

    // Question folded into feature: the person's 4 move, the judge's 4 stay until --source judge.
    const people = await recode({});
    assert.equal(people.error, undefined, String(people.error));
    assert.deepEqual(people.json, { outcome: "recoded", name: "kind", sources: ["human"], moved: [{ from: "question", to: "feature", count: 4 }], left: [{ category: "question", count: 4, sources: { judge: 4 } }] });
    const half = await agreement(sb, ["kind"]);
    assert.deepEqual(half.json.offConfig, [{ value: "question", human: 0, judge: 4 }]);
    const judged = await recode({ source: ["judge"] });
    assert.equal(judged.error, undefined, String(judged.error));
    assert.deepEqual(judged.json.moved, [{ from: "question", to: "feature", count: 4 }]);
    const r = await agreement(sb, ["kind"]);
    assert.equal(r.json.offConfig, undefined);
    assert.ok(!r.json.reasons.some((x: string) => /outside the categories/.test(x)), r.json.reasons.join("\n"));
    const text = await agreement(sb, ["kind"], {}, false);
    assert.doesNotMatch(text.stderr, /no longer has/);
  });

  test("a store without scores refuses with unsupported_store", async () => {
    registerIndexStore("noscores", () => {
      const index: IndexStore = new MemoryIndexStore();
      Object.assign(index, { putScore: undefined, listScores: undefined, putScoreConfig: undefined, listScoreConfigs: undefined });
      return index;
    });
    const store = sandbox({ CODING_SH_STORE_URL: "noscores://x" });
    try {
      const r = await agreement(store, ["kind"]);
      assert.equal(r.error?.reason, "unsupported_store");
      assert.match(r.error.message, /does not keep scores/);
    } finally {
      store.cleanup();
    }
  });
});

describe("judge agreement: a second check queue leaves out what a person labelled", () => {
  /** Runs a printed `review create` step: its words, unquoted, parsed with the command's flags as the CLI parses them. */
  async function runCreate(cmd: string) {
    const words = (cmd.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^(['"])(.*)\1$/, "$2"));
    const specs = findCommand("review")!.actions!.find((a) => a.name === "create")!.flags!;
    const { flags, positionals } = parseArgs(words.slice(words.indexOf("create") + 1), specs);
    const r = await runCmd(review, sb, { action: "create", positionals, flags });
    assert.equal(r.error, undefined, String(r.error));
    return { queue: positionals[0]!, out: r.stderr + r.stdout };
  }

  /** The printed `review create` step of a judge agreement report. */
  async function printedCreate(flags: Record<string, string | number>): Promise<string> {
    const r = await agreement(sb, ["kind"], flags);
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.verdict, "too-few");
    const cmd = r.json.next.find((x: string) => / review create /.test(x));
    assert.ok(cmd, r.json.next.join("\n"));
    return cmd;
  }

  /** The target ids of a queue's items, from the store. */
  async function queueTargets(queue: string): Promise<string[]> {
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      return (await index.listReviewItems!(queue)).map((it) => it.targetId).sort();
    } finally {
      await index.close();
    }
  }

  test("sessions: the next queue holds only sessions no one labelled, and says it found fewer than --sample asked for", async () => {
    // 24 bug, 12 feature and 6 question sessions.
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    for (const [prefix, count, prompt] of [["b", 24, "fix the crash in module"], ["f", 12, "build a widget for page"], ["q", 6, "how does the cache work in module"]] as const) {
      for (let i = 1; i <= count; i++) {
        const id = `${prefix}${String(i).padStart(2, "0")}`;
        sessions.push(mkSession(id, T0 + sessions.length * 60_000));
        events.push({ id: `${id}-e1`, v: 0, sessionId: id, ts: T0, agent: "claude-code", kind: "user.message", payload: { text: `${prompt} ${i}` } });
      }
    }
    await sb.seed(sessions, events);
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
    assert.deepEqual(judged.json.counts, { bug: 24, feature: 12, question: 6, abstained: 0 });
    await config();

    // The first pass: 30 of the 42, 12 bug, 12 feature and every question session.
    const first = await runCreate(await printedCreate({}));
    assert.equal(first.queue, "kind-check");
    assert.match(first.out, /Made review queue kind-check: 30 sessions \(of 42 matching\)/);
    assert.equal(await labelByHand(sb, first.queue), 30);
    const labelled = await queueTargets(first.queue);

    // --min-n 100 keeps the verdict at too few, so the steps make a second queue, which asks for 100.
    const cmd = await printedCreate({ "min-n": 100 });
    assert.match(cmd, /review create kind-check-2 --where (['"]?)has:score\.kind@judge -has:score\.kind@human\1 --config kind --sample 100 --stratify kind$/);
    const second = await runCreate(cmd);
    assert.equal(second.queue, "kind-check-2");
    const picked = await queueTargets(second.queue);
    assert.deepEqual(picked.filter((id) => labelled.includes(id)), [], "no session a person labelled comes back");
    assert.deepEqual(picked, sessions.map((s) => s.id).filter((id) => !labelled.includes(id)).sort(), "every session no one labelled");
    assert.match(second.out, /Made review queue kind-check-2: 12 sessions, scored with kind/);
    assert.match(second.out, /Only 12 sessions of the 100 --sample asked for could be picked/);
  });

  test("turns: the next queue skips each turn a person labelled, not the whole session", async () => {
    // 20 sessions of two turns: a crash (bug), then a widget (feature) or the cache (question).
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    const ev = (id: string, n: number, kind: AgentEvent["kind"], text: string): AgentEvent => ({ id: `${id}-e${n}`, v: 0, sessionId: id, ts: T0 + n * 1000, agent: "claude-code", kind, payload: { text } });
    for (let i = 1; i <= 20; i++) {
      const id = `t${String(i).padStart(2, "0")}`;
      sessions.push(mkSession(id, T0 + i * 60_000));
      events.push(ev(id, 1, "user.message", `fix the crash in module ${i}`), ev(id, 2, "assistant.message", "done"));
      events.push(ev(id, 3, "user.message", i <= 10 ? `build a widget for page ${i}` : `how does the cache work in module ${i}`), ev(id, 4, "assistant.message", "done"));
    }
    await sb.seed(sessions, events);
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], grain: "turn", "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
    assert.deepEqual(judged.json.counts, { bug: 20, feature: 10, question: 10, abstained: 0 });
    await config();

    // The first pass: 10 turns from each category, so every second turn and half the first turns.
    const first = await runCreate(await printedCreate({ grain: "turn" }));
    assert.equal(first.queue, "kind-check");
    assert.match(first.out, /Made review queue kind-check: 30 turns \(of 40 matching\)/);
    // A person labels every turn: the first (a crash) a bug, the second a feature.
    const labelled = await queueTargets(first.queue);
    assert.equal(labelled.length, 30);
    for (const id of labelled) {
      const d = await runCmd(review, sb, { action: "done", positionals: [first.queue, id, id.endsWith("-e1") ? "bug" : "feature"], json: true });
      assert.equal(d.error, undefined, String(d.error));
    }

    const cmd = await printedCreate({ grain: "turn", "min-n": 100 });
    assert.match(cmd, /review create kind-check-2 --grain turn --where (['"]?)has:score\.kind@judge -has:score\.kind@human\1 --config kind --sample 100 --stratify kind$/);
    const second = await runCreate(cmd);
    const picked = await queueTargets(second.queue);
    assert.deepEqual(picked.filter((id) => labelled.includes(id)), [], "no turn a person labelled comes back");
    // The 10 first turns no one labelled, each in a session whose second turn a person did label.
    assert.equal(picked.length, 10);
    for (const id of picked) {
      assert.match(id, /^t\d\d-e1$/);
      assert.ok(labelled.includes(id.replace(/-e1$/, "-e3")), id);
    }
    assert.match(second.out, /Made review queue kind-check-2: 10 turns, scored with kind/);
    assert.match(second.out, /Only 10 turns of the 100 --sample asked for could be picked/);
  });
});

describe("judge agreement: the printed steps run as printed", () => {
  /** A person's labels under `name`: on sessions, or on turns' prompt events. */
  async function humanLabels(name: string, target: "session" | "event", labels: readonly (readonly [string, string])[]): Promise<void> {
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const [targetId, value] of labels) await addScore(index, { target, targetId, name, dataType: "categorical", value }, { by: "ana", source: "human", now: T0 });
    } finally {
      await index.close();
    }
  }

  /** A folder holding a categories file in the config's category names, as judge discover --json writes one. */
  function workDir(): string {
    const dir = join(sb.root, "work");
    mkdirSync(dir, { recursive: true });
    const categories = [
      { name: "bug", definition: "Something that worked is broken." },
      { name: "feature", definition: "Asks for something new." },
      { name: "question", definition: "Asks how something works, and changes nothing." },
    ];
    writeFileSync(join(dir, "categories.json"), JSON.stringify({ categories }));
    return dir;
  }

  /** A folder with nothing in it: a printed step needs no file of its own. */
  function emptyDir(): string {
    const dir = join(sb.root, "empty");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Runs a printed step in this process, with `extra` after its words: the words as sh passes them
   * (each test sets SHELL, so the steps are printed for sh on every platform), parsed with the
   * command's flags as the CLI parses them. judge label runs in `cwd`, with the fake model; exp ab
   * runs in `cwd` too. With `json` false, sql, sessions and show print text.
   */
  async function runPrinted(line: string | readonly string[], extra: string[] = [], cwd?: string, json = true) {
    const [bin, cmd, ...args] = [...(typeof line === "string" ? shellWords(line) : line), ...extra];
    assert.equal(bin, "coding.sh", String(line));
    const at: { cwd?: string } = cwd ? { cwd } : {};
    if (cmd === "sql" || cmd === "sessions" || cmd === "show") {
      const { flags, positionals } = parseArgs(args, findCommand(cmd)!.flags!);
      return runCmd(cmd === "sql" ? sqlCmd : cmd === "sessions" ? sessionsCmd : showCmd, sb, { flags, positionals, json });
    }
    if (cmd === "exp") {
      const { flags, positionals } = parseArgs(args.slice(1), findCommand(cmd)!.actions!.find((a) => a.name === args[0])!.flags ?? []);
      return runCmd(exp, sb, { action: args[0]!, flags, positionals, json: true, ...at });
    }
    if (cmd === "score" || cmd === "dataset" || cmd === "review" || (cmd === "judge" && args[0] === "agreement")) {
      const { flags, positionals } = parseArgs(args.slice(1), findCommand(cmd)!.actions!.find((a) => a.name === args[0])!.flags ?? []);
      return runCmd(cmd === "score" ? score : cmd === "dataset" ? dataset : cmd === "review" ? review : judgeCmd, sb, { action: args[0]!, flags, positionals, json: true });
    }
    assert.deepEqual([cmd, args[0]], ["judge", "label"], String(line));
    const { flags, positionals } = parseArgs(args.slice(1), findCommand("judge")!.actions!.find((a) => a.name === "label")!.flags!);
    return runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", flags, positionals, json: true, ...at });
  }

  test("sessions: the relabel step keeps the comparison's scope, an OR in it too, and each step runs as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    // seedData's 30 sessions, which the judge labels, and 6 codex sessions it does not.
    const { sessions, events } = seedData();
    for (let i = 1; i <= 6; i++) {
      const id = `x0${i}`;
      sessions.push(mkSession(id, T0 + sessions.length * 60_000, { agent: "codex", title: `codex ${i}` }));
      events.push({ id: `${id}-e1`, v: 0, sessionId: id, ts: T0, agent: "codex", kind: "user.message", payload: { text: `how does the cache work in module ${i}` } });
    }
    await sb.seed(sessions, events);
    await judge(sb);
    await config();
    // A person agrees on every judged session, except that a question is a feature to them.
    await humanLabels("kind", "session", sessions.filter((s) => !s.id.startsWith("x")).map((s) => [s.id, s.id.startsWith("b") ? "bug" : "feature"] as const));

    // po = 26/30, pe = (18*18 + 8*12)/900, kappa = 0.75: not trusted at 0.8.
    const all = await agreement(sb, ["kind"], { threshold: 0.8 });
    assert.equal(all.json.verdict, "not-trusted");
    assert.deepEqual(shellWords(all.json.next[1]), ["coding.sh", "judge", "label", "kind", "--where", "has:score.kind@judge", "--categories", "bug,feature,question", "--max-usd", "1"]);
    const allText = await agreement(sb, ["kind"], { threshold: 0.8 }, false);
    assert.match(allText.stderr, /Then label again with the categories of the kind score config. To sharpen their definitions, pass a categories file with --categories-file in place of --categories: judge discover --json writes one, or write one by hand./);
    // As the label says: a categories file in place of --categories, in the config's category names.
    const words = shellWords(all.json.next[1]);
    words.splice(words.indexOf("--categories"), 2, "--categories-file", "categories.json");
    const filed = await runPrinted(words, ["--dry-run"], workDir());
    assert.equal(filed.error, undefined, String(filed.error));
    assert.deepEqual([filed.json.dryRun, filed.json.matched], [true, 30]);
    const scoped = await agreement(sb, ["kind"], { threshold: 0.8, where: "agent:claude-code" });
    assert.equal(scoped.json.verdict, "not-trusted");
    assert.deepEqual(shellWords(scoped.json.next[1]).slice(4, 6), ["--where", "has:score.kind@judge agent:claude-code"]);

    // The scope is an OR. Of its 28 sessions the judge labelled 22: po = 18/22, kappa 0.45. The
    // relabel step puts the OR in parentheses, so it labels those 22, not the judged crash
    // sessions and every how-it-works or codex session (28).
    const where = "title:crash OR title:how OR agent:codex";
    const or = await agreement(sb, ["kind"], { where });
    assert.equal(or.error, undefined, String(or.error));
    assert.deepEqual([or.json.verdict, or.json.judged, or.json.n], ["not-trusted", 22, 22]);
    const [read, relabel] = or.json.next;
    assert.deepEqual(shellWords(relabel).slice(4, 6), ["--where", `has:score.kind@judge (${where})`]);
    const dry = await runPrinted(relabel, ["--dry-run"], emptyDir());
    assert.equal(dry.error, undefined, String(dry.error));
    assert.equal(dry.code, 0);
    assert.deepEqual([dry.json.dryRun, dry.json.grain, dry.json.matched], [true, "session", 22]);

    // A limit: in the scope stays, after the terms.
    const limited = await agreement(sb, ["kind"], { where: `(${where}) limit:40` });
    assert.deepEqual([limited.json.verdict, limited.json.judged], ["not-trusted", 22]);
    assert.deepEqual(shellWords(limited.json.next[1]).slice(4, 6), ["--where", `has:score.kind@judge (${where}) limit:40`]);
    const dryLimited = await runPrinted(limited.json.next[1], ["--dry-run"], emptyDir());
    assert.equal(dryLimited.code, 0);
    assert.equal(dryLimited.json.matched, 22);

    // The read step lists the sessions behind the top confusion.
    const listed = await runPrinted(read);
    assert.equal(listed.error, undefined, String(listed.error));
    assert.deepEqual(listed.json.sessions.map((s: { id: string }) => s.id).sort(), ["q01", "q02", "q03", "q04"]);
  });

  /** 8 sessions of two turns: a crash (bug), then a widget (feature, t1 to t4) or the cache (question, t5 to t8). */
  function twoTurns(): { sessions: Session[]; events: AgentEvent[] } {
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    const ev = (id: string, n: number, kind: AgentEvent["kind"], text: string): AgentEvent => ({ id: `${id}-e${n}`, v: 0, sessionId: id, ts: T0 + n * 1000, agent: "claude-code", kind, payload: { text } });
    for (let i = 1; i <= 8; i++) {
      const id = `t${i}`;
      sessions.push(mkSession(id, T0 + i * 60_000));
      events.push(ev(id, 1, "user.message", `fix the crash in module ${i}`), ev(id, 2, "assistant.message", "done"));
      events.push(ev(id, 3, "user.message", i <= 4 ? `build a widget for page ${i}` : `how does the cache work in module ${i}`), ev(id, 4, "assistant.message", "done"));
    }
    return { sessions, events };
  }

  /** A person's labels of twoTurns: the same as the judge's on every turn, except that the cache questions of t5 to t7 are a feature to them. */
  const twoTurnLabels = (sessions: readonly Session[]) => sessions.flatMap((s, i) => [[`${s.id}-e1`, "bug"], [`${s.id}-e3`, i < 7 ? "feature" : "question"]] as const);

  /** Label every turn as kind with the fake model. */
  async function judgeTurns(): Promise<void> {
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], grain: "turn", "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
  }

  /** `s` as a regular expression that matches it literally. */
  const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  test("turns: the read step opens each turn the judge and a person disagreed on with show --turn, and the relabel runs as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    const { sessions, events } = twoTurns();
    await sb.seed(sessions, events);
    await judgeTurns();
    await config();
    // Under another name, t8's question is a feature too: not a confused turn of kind.
    await humanLabels("kind", "event", twoTurnLabels(sessions));
    await humanLabels("mood", "event", [["t8-e3", "feature"]]);

    // po = 13/16, pe = (8*8 + 4*7 + 4*1)/256, kappa = 0.7: not trusted at 0.8.
    const r = await agreement(sb, ["kind"], { grain: "turn", threshold: 0.8, "min-n": 10 });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.verdict, "not-trusted");
    assert.deepEqual(r.json.confusions.map((x: { judge: string; human: string; count: number }) => [x.judge, x.human, x.count]), [["question", "feature", 3]]);
    // Each example names the turn its prompt event opens, as show --turn numbers turns.
    const confused = ["t5", "t6", "t7"];
    assert.deepEqual(r.json.confusions[0].examples, confused.map((id) => ({ sessionId: id, targetId: `${id}-e3`, turn: 2 })));
    const shows = confused.map((id) => cliCommand(sb.env, ["show", id, "--turn", "2"]));
    assert.deepEqual(r.json.next.slice(0, -1), shows);
    const relabel = r.json.next.at(-1);
    const text = await agreement(sb, ["kind"], { grain: "turn", threshold: 0.8, "min-n": 10 }, false);
    assert.match(text.stderr, new RegExp(`Read the 3 turns the judge called question and a person called feature:\\n${shows.map((x) => ` {4}${literal(x)}\\n`).join("")}`));
    assert.match(text.stdout, /\n {2}question -> feature {4}3 {2}e\.g\. session t5, turn 2\n/);
    assert.doesNotMatch(text.stdout, /event t5-e3/);

    // Each printed command shows that turn of a confused session: the cache question, and no event of turn 1.
    for (const [i, cmd] of shows.entries()) {
      const shown = await runPrinted(cmd);
      assert.equal(shown.error, undefined, String(shown.error));
      const id = confused[i]!;
      assert.deepEqual([shown.json.session.id, shown.json.turn], [id, 2]);
      assert.deepEqual(shown.json.events.map((e: { id: string }) => e.id), [`${id}-e3`, `${id}-e4`]);
      assert.match(shown.json.events[0].payload.text, /^how does the cache work/);
    }

    // The relabel step labels every judged turn again.
    assert.deepEqual(shellWords(relabel), ["coding.sh", "judge", "label", "kind", "--where", "has:score.kind@judge", "--categories", "bug,feature,question", "--grain", "turn", "--max-usd", "1"]);
    const dry = await runPrinted(relabel, ["--dry-run"], emptyDir());
    assert.equal(dry.error, undefined, String(dry.error));
    assert.equal(dry.code, 0);
    assert.deepEqual([dry.json.dryRun, dry.json.grain, dry.json.matched], [true, "turn", 16]);
  });

  test("turns, on a store without the turns view: no turn numbers, so the read step is a SQL query, which lists the confused turns", async () => {
    sb.env.SHELL = "/bin/sh";
    const { sessions, events } = twoTurns();
    // The same labels on a store with no turns view: the judge's from the prompt, a person's as above.
    const index = new MemoryIndexStore();
    registerIndexStore("noturns", () => index);
    const store = sandbox({ CODING_SH_USER: "ana", CODING_SH_STORE_URL: "noturns://x", SHELL: "/bin/sh" });
    let read: string;
    try {
      for (const s of sessions) await index.upsertSession(s);
      await index.putEvents(events);
      const prompts = events.filter((e) => e.kind === "user.message");
      for (const e of prompts) {
        const value = /crash/.test(String(e.payload.text)) ? "bug" : /widget/.test(String(e.payload.text)) ? "feature" : "question";
        await addScore(index, { target: "event", targetId: e.id, sessionId: e.sessionId, name: "kind", dataType: "categorical", value }, { by: "judge:fake", source: "judge", now: T0 });
      }
      for (const [targetId, value] of twoTurnLabels(sessions)) await addScore(index, { target: "event", targetId, sessionId: targetId.split("-")[0], name: "kind", dataType: "categorical", value }, { by: "ana", source: "human", now: T0 });

      const r = await agreement(store, ["kind"], { grain: "turn", threshold: 0.8, "min-n": 10 });
      assert.equal(r.error, undefined, String(r.error));
      assert.equal(r.json.verdict, "not-trusted");
      assert.deepEqual(r.json.confusions[0].examples, ["t5", "t6", "t7"].map((id) => ({ sessionId: id, targetId: `${id}-e3` })));
      assert.equal(r.json.next.length, 2, r.json.next.join("\n"));
      read = r.json.next[0];
      const text = await agreement(store, ["kind"], { grain: "turn", threshold: 0.8, "min-n": 10 }, false);
      assert.match(text.stderr, new RegExp(`Read the turns the judge called question and a person called feature:\\n {4}${literal(cliCommand(store.env, ["sql"]))} `));
      assert.match(text.stdout, /e\.g\. session t5, event t5-e3\n/);
    } finally {
      store.cleanup();
    }

    // On the SQLite index, the SQL returns exactly the confused turns, with the columns that pick them when it is saved.
    await sb.seed(sessions, events);
    await judgeTurns();
    await humanLabels("kind", "event", twoTurnLabels(sessions));
    await humanLabels("mood", "event", [["t8-e3", "feature"]]);
    const [, , sql] = shellWords(read);
    assert.deepEqual(shellWords(read), ["coding.sh", "sql", sql]);
    const rows = await runPrinted(read);
    assert.equal(rows.error, undefined, String(rows.error));
    assert.deepEqual(
      rows.json.rows.map((x: { session_id: string; turn: number; prompt_event_id: string }) => [x.session_id, x.turn, x.prompt_event_id]),
      [["t5", 2, "t5-e3"], ["t6", 2, "t6-e3"], ["t7", 2, "t7-e3"]],
    );
    const saved = await runCmd(sqlCmd, sb, { flags: { save: "confused" }, positionals: [sql!] });
    assert.equal(saved.error, undefined, String(saved.error));
    const picked = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "sql:confused", grain: "turn", categories: ["bug", "feature", "question"], "dry-run": true }, json: true });
    assert.equal(picked.error, undefined, String(picked.error));
    assert.equal(picked.json.matched, 3);
  });

  test("sessions: the read step keeps the comparison's scope, so it lists no confused session outside it", async () => {
    sb.env.SHELL = "/bin/sh";
    // seedData's 30 sessions in repo a, and in repo b one more how-it-works session: a question to the judge, a feature to a person.
    const { sessions, events } = seedData();
    for (const s of sessions) s.repo = { root: "/work/a", head: "" } as Session["repo"];
    sessions.push(mkSession("o01", T0 + sessions.length * 60_000, { title: "how it works 9", repo: { root: "/work/b", head: "" } as Session["repo"] }));
    events.push({ id: "o01-e1", v: 0, sessionId: "o01", ts: T0, agent: "claude-code", kind: "user.message", payload: { text: "how does the cache work in module 9" } });
    await sb.seed(sessions, events);
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
    assert.deepEqual(judged.json.counts, { bug: 18, feature: 8, question: 5, abstained: 0 });
    await config();
    await humanLabels("kind", "session", sessions.map((s) => [s.id, s.id.startsWith("b") ? "bug" : "feature"] as const));

    // In repo a, po = 26/30 and kappa 0.75: not trusted at 0.8.
    const scoped = await agreement(sb, ["kind"], { where: "repo:a", threshold: 0.8 });
    assert.equal(scoped.error, undefined, String(scoped.error));
    assert.deepEqual([scoped.json.verdict, scoped.json.judged], ["not-trusted", 30]);
    const read = scoped.json.next[0];
    assert.equal(read, cliCommand(sb.env, ["sessions", "--where", "score.kind@judge:question score.kind@human:feature repo:a"]));
    const listed = await runPrinted(read);
    assert.equal(listed.error, undefined, String(listed.error));
    assert.deepEqual(listed.json.sessions.map((s: { id: string }) => s.id).sort(), ["q01", "q02", "q03", "q04"]);

    // Without --where, the step lists o01 too: it has the same confusion.
    const all = await agreement(sb, ["kind"], { threshold: 0.8 });
    assert.equal(all.json.verdict, "not-trusted");
    assert.equal(all.json.next[0], cliCommand(sb.env, ["sessions", "--where", "score.kind@judge:question score.kind@human:feature"]));
    const every = await runPrinted(all.json.next[0]);
    assert.deepEqual(every.json.sessions.map((s: { id: string }) => s.id).sort(), ["o01", "q01", "q02", "q03", "q04"]);
  });

  test("turns: the relabel step labels the judged turns again, and no other turn of their sessions", async () => {
    sb.env.SHELL = "/bin/sh";
    // The 8 sessions of the test above, each with a third turn. The judge labels the first two
    // turns of each (16), through a saved query that returns their prompt events, and not the third.
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    const ev = (id: string, n: number, kind: AgentEvent["kind"], text: string): AgentEvent => ({ id: `${id}-e${n}`, v: 0, sessionId: id, ts: T0 + n * 1000, agent: "claude-code", kind, payload: { text } });
    for (let i = 1; i <= 8; i++) {
      const id = `t${i}`;
      sessions.push(mkSession(id, T0 + i * 60_000));
      events.push(ev(id, 1, "user.message", `fix the crash in module ${i}`), ev(id, 2, "assistant.message", "done"));
      events.push(ev(id, 3, "user.message", i <= 4 ? `build a widget for page ${i}` : `how does the cache work in module ${i}`), ev(id, 4, "assistant.message", "done"));
      events.push(ev(id, 5, "user.message", `thanks, that is all ${i}`), ev(id, 6, "assistant.message", "done"));
    }
    await sb.seed(sessions, events);
    const saved = await runCmd(sqlCmd, sb, { flags: { save: "early" }, positionals: ["SELECT session_id, turn, prompt_event_id FROM turns WHERE turn <= 2"] });
    assert.equal(saved.error, undefined, String(saved.error));
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "sql:early", categories: ["bug", "feature", "question"], grain: "turn", "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
    assert.equal(judged.json.labelled, 16);
    await config();
    // As above: a person agrees on every judged turn except the cache questions of t5 to t7.
    await humanLabels("kind", "event", sessions.flatMap((s, i) => [[`${s.id}-e1`, "bug"], [`${s.id}-e3`, i < 7 ? "feature" : "question"]] as const));

    const r = await agreement(sb, ["kind"], { grain: "turn", threshold: 0.8, "min-n": 10 });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.judged], ["not-trusted", 16]);
    const relabel = r.json.next.at(-1);
    assert.deepEqual(shellWords(relabel), ["coding.sh", "judge", "label", "kind", "--where", "has:score.kind@judge", "--categories", "bug,feature,question", "--grain", "turn", "--max-usd", "1"]);
    // The 16 judged turns, not the 24 turns of the sessions that hold them.
    const dry = await runPrinted(relabel, ["--dry-run"], emptyDir());
    assert.equal(dry.error, undefined, String(dry.error));
    assert.deepEqual([dry.json.dryRun, dry.json.grain, dry.json.matched], [true, "turn", 16]);
  });

  /** What a session of seedData is: the judge's label, and a person's in these tests. */
  const kindOf = (id: string) => (id.startsWith("b") ? "bug" : id.startsWith("f") ? "feature" : "question");

  /** The targets of the judge's labels under `name`, sorted. */
  async function judgedIds(name: string, target: "session" | "event"): Promise<string[]> {
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      return [...new Set((await listScores(index, { name, source: "judge", target })).map((s) => s.targetId))].sort();
    } finally {
      await index.close();
    }
  }

  test("a score config without abstained: the relabel step adds it first, and both steps run as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);
    // A config made by hand after the run, without abstained: judge label refuses to label under it.
    const made = await runCmd(score, sb, { action: "config", positionals: ["kind"], flags: { type: "categorical", categories: ["bug,feature,question"] } });
    assert.equal(made.error, undefined, String(made.error));
    await humanLabels("kind", "session", sessions.map((s) => [s.id, s.id.startsWith("b") ? "bug" : "feature"] as const));

    const r = await agreement(sb, ["kind"], { threshold: 0.8 });
    assert.equal(r.json.verdict, "not-trusted");
    const [, first, relabel] = r.json.next;
    assert.deepEqual(shellWords(first), ["coding.sh", "score", "config", "kind", "--type", "categorical", "--categories", "bug,feature,question,abstained"]);
    assert.deepEqual(shellWords(relabel), ["coding.sh", "judge", "label", "kind", "--where", "has:score.kind@judge", "--categories", "bug,feature,question", "--max-usd", "1"]);
    const text = await agreement(sb, ["kind"], { threshold: 0.8 }, false);
    assert.match(text.stderr, /Then label again with the categories of the kind score config \(first add abstained to the score config: judge label needs it there\)\./);
    const refused = await runPrinted(relabel, ["--dry-run"], emptyDir());
    // Without the first step, judge label refuses.
    assert.equal(refused.error?.reason, "invalid_value");
    assert.match(refused.error.message, /does not allow "abstained"/);
    const added = await runPrinted(first);
    assert.equal(added.error, undefined, String(added.error));
    const dry = await runPrinted(relabel, ["--dry-run"], emptyDir());
    assert.equal(dry.error, undefined, String(dry.error));
    assert.deepEqual([dry.code, dry.json.dryRun, dry.json.matched], [0, true, 30]);
  });

  test("values only people gave: the text says to add them to the categories only when the score config lacks them", async () => {
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    // The judge labels the 26 sessions that are not how-it-works ones: bug or feature, never question.
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "-title:how", categories: ["bug", "feature", "question"], "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
    assert.equal(judged.json.labelled, 26);
    // To a person, three widget sessions are a question.
    await humanLabels("kind", "session", sessions.filter((s) => !s.id.startsWith("q")).map((s) => [s.id, ["f01", "f02", "f03"].includes(s.id) ? "question" : kindOf(s.id)] as const));
    const outside = "People gave values the judge never gave: question (3). They count as disagreements: ";

    // No score config: question is in no categories yet.
    const before = await agreement(sb, ["kind"], {}, false);
    assert.ok(before.stdout.includes(`${outside}add them to the categories, or define them so the judge can pick them.`), before.stdout);
    // The score config has question: the text says to pass it, not to add it.
    await config();
    const after = await agreement(sb, ["kind"], {}, false);
    assert.ok(after.stdout.includes(`${outside}the kind score config has it already, so label again with it in --categories, defined so the judge can pick it.`), after.stdout);
    assert.ok(!after.stdout.includes("add them to the categories"), after.stdout);
  });

  test("sessions: when a person labelled every judged session, the step labels more with the judge, and runs as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await config();
    // The judge labels a seeded 15 of the 30 sessions, and a person labels all 15.
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], sample: 15, "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
    const ids = await judgedIds("kind", "session");
    assert.equal(ids.length, 15);
    await humanLabels("kind", "session", ids.map((id) => [id, kindOf(id)] as const));

    // The check's review queue would find no session to pick, so the step labels the 15 others with the judge.
    const r = await agreement(sb, ["kind"]);
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.n], ["too-few", 15]);
    assert.deepEqual(r.json.next.map((x: string) => shellWords(x)), [["coding.sh", "judge", "label", "kind", "--where", "-has:score.kind@judge", "--categories", "bug,feature,question", "--dry-run"]]);
    const dry = await runPrinted(r.json.next[0], [], emptyDir());
    assert.equal(dry.error, undefined, String(dry.error));
    assert.equal(dry.code, 0);
    assert.deepEqual([dry.json.dryRun, dry.json.grain, dry.json.matched], [true, "session", 15]);
    const text = await agreement(sb, ["kind"], {}, false);
    assert.match(text.stderr, /A person labelled every session the judge put in a category\. Label more sessions with the judge first, with the categories of the kind score config\. This shows the count and the cost/);
    assert.ok(!text.stderr.includes("review create"), text.stderr);

    // A scope stays in the step, before the term that leaves out the judged sessions.
    const scoped = await agreement(sb, ["kind"], { where: "agent:claude-code" });
    assert.deepEqual(shellWords(scoped.json.next[0]).slice(4, 6), ["--where", "agent:claude-code -has:score.kind@judge"]);
    const dryScoped = await runPrinted(scoped.json.next[0], [], emptyDir());
    assert.deepEqual([dryScoped.code, dryScoped.json.matched], [0, 15]);
  });

  test("turns: when a person labelled every judged turn, the step labels the other turns with the judge, and runs as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    // 8 sessions of two turns: a crash (bug), then a widget (feature, t1 to t4) or the cache (question, t5 to t8).
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    const ev = (id: string, n: number, kind: AgentEvent["kind"], text: string): AgentEvent => ({ id: `${id}-e${n}`, v: 0, sessionId: id, ts: T0 + n * 1000, agent: "claude-code", kind, payload: { text } });
    for (let i = 1; i <= 8; i++) {
      const id = `t${i}`;
      sessions.push(mkSession(id, T0 + i * 60_000));
      events.push(ev(id, 1, "user.message", `fix the crash in module ${i}`), ev(id, 2, "assistant.message", "done"));
      events.push(ev(id, 3, "user.message", i <= 4 ? `build a widget for page ${i}` : `how does the cache work in module ${i}`), ev(id, 4, "assistant.message", "done"));
    }
    await sb.seed(sessions, events);
    await config();
    // The judge labels a seeded 6 of the 16 turns, and a person labels those 6 as the judge did.
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], grain: "turn", sample: 6, "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
    const ids = await judgedIds("kind", "event");
    assert.equal(ids.length, 6);
    await humanLabels("kind", "event", ids.map((id) => [id, id.endsWith("-e1") ? "bug" : Number(id.slice(1, id.indexOf("-"))) <= 4 ? "feature" : "question"] as const));

    const r = await agreement(sb, ["kind"], { grain: "turn" });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.n], ["too-few", 6]);
    assert.deepEqual(r.json.next.map((x: string) => shellWords(x)), [["coding.sh", "judge", "label", "kind", "--where", "-has:score.kind@judge", "--categories", "bug,feature,question", "--grain", "turn", "--dry-run"]]);
    // The 10 turns the judge did not label, the other turns of their sessions too.
    const dry = await runPrinted(r.json.next[0], [], emptyDir());
    assert.equal(dry.error, undefined, String(dry.error));
    assert.deepEqual([dry.code, dry.json.dryRun, dry.json.grain, dry.json.matched], [0, true, "turn", 10]);
  });

  test("sessions: when the judge and a person labelled every session, the step says nothing is left and prints no command", async () => {
    sb.env.SHELL = "/bin/sh";
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);
    await config();
    await humanLabels("kind", "session", sessions.map((s) => [s.id, kindOf(s.id)] as const));

    const r = await agreement(sb, ["kind"], { "min-n": 100 });
    assert.deepEqual([r.json.verdict, r.json.n], ["too-few", 30]);
    assert.equal(r.json.next, undefined, "no command runs");
    const text = await agreement(sb, ["kind"], { "min-n": 100 }, false);
    assert.match(text.stderr, /A person labelled every session the judge put in a category, and the judge labelled every session: nothing is left to label\. Capture more sessions, then compare again\./);
    assert.ok(!/judge label kind|review create/.test(text.stderr), text.stderr);
    const scoped = await agreement(sb, ["kind"], { "min-n": 100, where: "title:crash" }, false);
    assert.match(scoped.stderr, /and the judge labelled every session in the sessions "title:crash" matches: nothing is left to label\. Capture more sessions, or widen --where, then compare again\./);
  });

  test("a run with --examples after one without: the warning says the examples keep their older label on purpose", async () => {
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await config();
    await humanLabels("kind", "session", sessions.map((s) => [s.id, kindOf(s.id)] as const));
    await judge(sb);
    // The same labels, with 2 of the person's shown to the model: a new version, without those 2.
    const shown = await runCmd({ run: (c) => label(c, { provider: byPrompt, now: () => Date.now() + 60_000 }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "agent:claude-code", categories: ["bug", "feature", "question"], examples: 2, "max-usd": 1 }, json: true });
    assert.equal(shown.error, undefined, String(shown.error));

    const r = await agreement(sb, ["kind"]);
    assert.equal(r.json.versions.length, 2);
    assert.deepEqual([r.json.judged, r.json.excluded], [28, { olderVersion: 2 }]);
    const text = await agreement(sb, ["kind"], {}, false);
    assert.match(text.stderr, /Only the newest run's labels count toward the verdict\. A run with --examples leaves the items it shows the model out of the run on purpose, so they keep an older label; to see how each version agrees, add --by version\./);
    assert.ok(!text.stderr.includes("label the rest again"), text.stderr);
  });

  test("too few: the steps keep --threshold and --min-n, the queue asks for --min-n items, and the comparison as printed checks that gate", async () => {
    sb.env.SHELL = "/bin/sh";
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);

    // --min-n 40 is more than the 30 a check queue takes for three categories: the queue asks for 40.
    const r = await agreement(sb, ["kind"], { threshold: 0.8, "min-n": 40 });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.threshold, r.json.minN], ["too-few", 0.8, 40]);
    assert.deepEqual(r.json.next.map((x: string) => shellWords(x)), [
      ["coding.sh", "score", "config", "kind", "--type", "categorical", "--categories", "bug,feature,question,abstained"],
      ["coding.sh", "review", "create", "kind-check", "--where", "has:score.kind@judge -has:score.kind@human", "--config", "kind", "--sample", "40", "--stratify", "kind"],
      ["coding.sh", "review", "next", "kind-check"],
      ["coding.sh", "judge", "agreement", "kind", "--threshold", "0.8", "--min-n", "40"],
    ]);
    const text = await agreement(sb, ["kind"], { threshold: 0.8, "min-n": 40 }, false);
    assert.match(text.stderr, / judge agreement kind --threshold 0\.8 --min-n 40\n/);

    // Each step as printed: the queue takes all 30 judged sessions, a person labels them, and the
    // comparison checks them against the gate given, where 30 is still too few. Without the
    // flags it would check at 0.6 and 20.
    for (const line of r.json.next.slice(0, 2)) {
      const step = await runPrinted(line);
      assert.equal(step.error, undefined, `${line}: ${String(step.error)}`);
    }
    assert.equal(await labelByHand(sb, "kind-check"), 30);
    const again = await runPrinted(r.json.next[3]);
    assert.equal(again.error, undefined, String(again.error));
    assert.deepEqual([again.code, again.json.n, again.json.threshold, again.json.minN, again.json.verdict], [1, 30, 0.8, 40, "too-few"]);
  });

  /** seedData's 30 sessions, which judge() labels, and 6 codex sessions it does not. */
  async function seedWithCodex(): Promise<Session[]> {
    const { sessions, events } = seedData();
    for (let i = 1; i <= 6; i++) {
      const id = `x0${i}`;
      sessions.push(mkSession(id, T0 + sessions.length * 60_000, { agent: "codex", title: `codex ${i}` }));
      events.push({ id: `${id}-e1`, v: 0, sessionId: id, ts: T0, agent: "codex", kind: "user.message", payload: { text: `how does the cache work in module ${i}` } });
    }
    await sb.seed(sessions, events);
    await judge(sb);
    await config();
    return sessions;
  }

  /** The scope of the trusted tests: 18 crash sessions and 4 how-it-works ones the judge labelled, and 6 codex sessions it did not. */
  const SCOPE = "title:crash OR title:how OR agent:codex";

  test("trusted, sessions: count, read the largest category, make it a dataset, label the rest, all in the scope, each run as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    await seedWithCodex();
    // A person agrees with the judge on every session it labelled in the scope: kappa 1, on 22.
    // With no misses the CI's lower bound is the exact one, about 0.48: at a 0.4 threshold, narrow.
    await humanLabels("kind", "session", [...Array.from({ length: 18 }, (_, i) => `b${String(i + 1).padStart(2, "0")}`), "q01", "q02", "q03", "q04"].map((id) => [id, kindOf(id)] as const));

    const r = await agreement(sb, ["kind"], { where: SCOPE, threshold: 0.4 });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.judged, r.json.n, r.json.kappa], ["trusted", 22, 22, 1]);
    assert.ok(r.json.kappaCI.lo >= 0.4, JSON.stringify(r.json.kappaCI));
    assert.deepEqual(r.json.next.map((x: string) => shellWords(x)), [
      ["coding.sh", "sessions", "--facets", "score.kind@judge", "--where", SCOPE],
      ["coding.sh", "sessions", "--where", `score.kind@judge:bug (${SCOPE})`],
      ["coding.sh", "dataset", "add", "kind-bug", "--where", `score.kind@judge:bug (${SCOPE})`, "--sample", "50", "--dry-run"],
      ["coding.sh", "judge", "label", "kind", "--where", `(${SCOPE}) -has:score.kind@judge`, "--categories", "bug,feature,question", "--dry-run"],
    ]);
    const [count, read, add, rest] = r.json.next;

    const counted = await runPrinted(count);
    assert.equal(counted.error, undefined, String(counted.error));
    assert.deepEqual(counted.json.facets["score.kind@judge"], [{ value: "bug", count: 18 }, { value: "question", count: 4 }]);
    const listed = await runPrinted(read);
    assert.equal(listed.error, undefined, String(listed.error));
    assert.equal(listed.json.sessions.length, 18);
    assert.ok(listed.json.sessions.every((s: { id: string }) => s.id.startsWith("b")), JSON.stringify(listed.json.sessions));
    const dry = await runPrinted(add);
    assert.equal(dry.error, undefined, String(dry.error));
    assert.deepEqual([dry.code, dry.json.outcome, dry.json.dataset.cases], [0, "dry-run", 18]);
    const labelled = await runPrinted(rest, [], emptyDir());
    assert.equal(labelled.error, undefined, String(labelled.error));
    assert.deepEqual([labelled.code, labelled.json.dryRun, labelled.json.matched], [0, true, 6]);

    // The text names each step, and no review step: the CI's lower bound clears the threshold.
    const text = await agreement(sb, ["kind"], { where: SCOPE, threshold: 0.4 }, false);
    assert.equal(text.code, 0);
    assert.match(text.stderr, /Count the sessions in each of the judge's categories in the sessions "title:crash OR title:how OR agent:codex" matches:/);
    assert.match(text.stderr, /Read the sessions the judge called bug, the largest category:/);
    assert.match(text.stderr, /Make a dataset of up to 50 of them, a case for each session\. This shows what it would add; without --dry-run it adds them:/);
    assert.match(text.stderr, /Label the sessions the judge has not labelled in the sessions "title:crash OR title:how OR agent:codex" matches, with the categories of the kind score config\./);
    assert.ok(!/review create|review next/.test(text.stderr), text.stderr);

    // With no scope, the steps have no --where of their own.
    const all = await agreement(sb, ["kind"], { threshold: 0.4 });
    assert.equal(all.json.verdict, "trusted");
    assert.deepEqual(shellWords(all.json.next[0]), ["coding.sh", "sessions", "--facets", "score.kind@judge"]);
    assert.deepEqual(shellWords(all.json.next[2]), ["coding.sh", "dataset", "add", "kind-bug", "--where", "score.kind@judge:bug", "--sample", "50", "--dry-run"]);
  });

  test("trusted with a wide CI: the steps add a check queue in the scope, and each runs as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    await seedWithCodex();
    // A person checks 12 of the judge's 18 bug sessions and agrees, and its 4 question sessions,
    // one of which is a feature to them. Weighted by 18/12 and 4/4: po = 21/22,
    // pe = (18*18 + 4*3)/22^2, kappa about 0.85, and on 16 checks the CI's lower bound is below 0.8.
    await humanLabels("kind", "session", [...Array.from({ length: 12 }, (_, i) => `b${String(i + 1).padStart(2, "0")}`), "q01", "q02", "q03", "q04"].map((id) => [id, id === "q01" ? "feature" : kindOf(id)] as const));

    const r = await agreement(sb, ["kind"], { where: SCOPE, "min-n": 10, threshold: 0.8 });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.n], ["trusted", 16]);
    const po = 21 / 22, pe = (18 * 18 + 4 * 3) / 22 ** 2;
    assert.ok(Math.abs(r.json.kappa - (po - pe) / (1 - pe)) < 1e-12, String(r.json.kappa));
    assert.ok(r.json.kappaCI.lo < 0.8, JSON.stringify(r.json.kappaCI));
    const words = r.json.next.map((x: string) => shellWords(x));
    assert.deepEqual(
      words.map((w: string[]) => w.slice(1, 3).join(" ")),
      ["sessions --facets", "sessions --where", "dataset add", "judge label", "review create", "review next", "judge agreement"],
    );
    assert.deepEqual(words.slice(4), [
      ["coding.sh", "review", "create", "kind-check", "--where", `has:score.kind@judge -has:score.kind@human (${SCOPE})`, "--config", "kind", "--sample", "30", "--stratify", "kind"],
      ["coding.sh", "review", "next", "kind-check"],
      // The threshold the label names, and --min-n, as given.
      ["coding.sh", "judge", "agreement", "kind", "--threshold", "0.8", "--min-n", "10", "--where", SCOPE],
    ]);
    const text = await agreement(sb, ["kind"], { where: SCOPE, "min-n": 10, threshold: 0.8 }, false);
    assert.match(text.stderr, /The kappa CI's lower bound \d\.\d\d is below 0\.8: label more sessions by hand in the sessions "title:crash OR title:how OR agent:codex" matches, the same number from each category, then compare again:/);
    // The queue holds the 6 judged sessions in the scope no one labelled, and the comparison runs.
    const [create, next, compare] = r.json.next.slice(4);
    const made = await runPrinted(create);
    assert.equal(made.error, undefined, String(made.error));
    const items = await runPrinted(next);
    assert.equal(items.error, undefined, String(items.error));
    assert.match(items.json.next.targetId, /^b1[3-8]$/);
    // As printed, with no flags added: the comparison checks the gate this one did.
    const again = await runPrinted(compare);
    assert.equal(again.error, undefined, String(again.error));
    assert.deepEqual([again.json.verdict, again.json.threshold, again.json.minN], ["trusted", 0.8, 10]);
    // The queue is open now: the step goes on with it.
    assert.deepEqual(again.json.next.slice(-2).map((x: string) => shellWords(x)), [
      ["coding.sh", "review", "next", "kind-check"],
      ["coding.sh", "judge", "agreement", "kind", "--threshold", "0.8", "--min-n", "10", "--where", SCOPE],
    ]);
  });

  /**
   * 8 sessions of three turns, t1 to t8: a crash (bug), a widget (feature, t1 to t4) or the cache
   * (question, t5 to t8), then thanks. With `others`, that many more, o1 on, whose second turn is a
   * widget, in repo b, and t1 to t8 in repo a.
   */
  function threeTurns(others = 0): { sessions: Session[]; events: AgentEvent[] } {
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    const ev = (id: string, n: number, kind: AgentEvent["kind"], text: string): AgentEvent => ({ id: `${id}-e${n}`, v: 0, sessionId: id, ts: T0 + n * 1000, agent: "claude-code", kind, payload: { text } });
    const repo = (name: string) => (others ? { repo: { root: `/work/${name}`, head: "" } as Session["repo"] } : {});
    const add = (id: string, i: number, second: string, inRepo: string) => {
      sessions.push(mkSession(id, T0 + sessions.length * 60_000, repo(inRepo)));
      events.push(ev(id, 1, "user.message", `fix the crash in module ${i}`), ev(id, 2, "assistant.message", "done"));
      events.push(ev(id, 3, "user.message", second), ev(id, 4, "assistant.message", "done"));
      events.push(ev(id, 5, "user.message", `thanks, that is all ${i}`), ev(id, 6, "assistant.message", "done"));
    };
    for (let i = 1; i <= 8; i++) add(`t${i}`, i, i <= 4 ? `build a widget for page ${i}` : `how does the cache work in module ${i}`, "a");
    for (let i = 1; i <= others; i++) add(`o${i}`, 8 + i, `build a widget for page ${8 + i}`, "b");
    return { sessions, events };
  }

  /** The judge labels the first two turns of each session as kind, as a saved query picks them. */
  async function judgeEarlyTurns(): Promise<void> {
    const saved = await runCmd(sqlCmd, sb, { flags: { save: "early" }, positionals: ["SELECT session_id, turn, prompt_event_id FROM turns WHERE turn <= 2"] });
    assert.equal(saved.error, undefined, String(saved.error));
    const judged = await runCmd({ run: (c) => label(c, { provider: byPrompt }) }, sb, { action: "label", positionals: ["kind"], flags: { where: "sql:early", categories: ["bug", "feature", "question"], grain: "turn", "max-usd": 1 }, json: true });
    assert.equal(judged.error, undefined, String(judged.error));
  }

  /** A person's labels of the first two turns of t1 to t8, the same as the judge's. */
  const earlyTurnLabels = (sessions: readonly Session[]) => sessions.filter((s) => s.id.startsWith("t")).flatMap((s, i) => [[`${s.id}-e1`, "bug"], [`${s.id}-e3`, i < 4 ? "feature" : "question"]] as const);

  test("trusted, turns: SQL counts the turns, show --turn opens 3 of the largest category, the dataset and the label take --grain turn, and each runs as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    // The judge labels the first two turns of each session (16): 8 bug turns, 4 feature, 4 question.
    const { sessions, events } = threeTurns();
    await sb.seed(sessions, events);
    await judgeEarlyTurns();
    await config();
    // A person agrees with the judge on every judged turn.
    await humanLabels("kind", "event", earlyTurnLabels(sessions));

    const r = await agreement(sb, ["kind"], { grain: "turn", "min-n": 10 });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.grain, r.json.n, r.json.kappa], ["trusted", "turn", 16, 1]);
    // 16 checks with no misses: the CI's lower bound is about 0.67, so no review step.
    assert.ok(r.json.kappaCI.lo >= 0.6, JSON.stringify(r.json.kappaCI));
    // Five steps: the count, the read (a show command for each of 3 turns), the dataset, exp ab and the label.
    assert.equal(r.json.next.length, 7, r.json.next.join("\n"));
    const words = r.json.next.map((x: string) => shellWords(x));
    assert.deepEqual(words[0].slice(0, 2), ["coding.sh", "sql"]);
    // 3 of the 8 bug turns, each the first turn of its session, in session order.
    const shows: string[] = r.json.next.slice(1, 4);
    const ids: string[] = words.slice(1, 4).map((w: string[]) => w[2]!);
    for (const [i, w] of words.slice(1, 4).entries()) assert.deepEqual(w, ["coding.sh", "show", ids[i], "--turn", "1"]);
    assert.deepEqual(ids, [...new Set(ids)].sort());
    assert.ok(ids.every((id: string) => /^t[1-8]$/.test(id)), ids.join(" "));
    assert.deepEqual(words[4], ["coding.sh", "dataset", "add", "kind-bug", "--where", "score.kind@judge:bug", "--grain", "turn", "--sample", "50", "--dry-run"]);
    assert.deepEqual(words[5], ["coding.sh", "exp", "ab", "--label", "kind@judge:bug", "--dry-run"]);
    assert.deepEqual(words[6], ["coding.sh", "judge", "label", "kind", "--where", "-has:score.kind@judge", "--categories", "bug,feature,question", "--grain", "turn", "--dry-run"]);
    const [count, , , , add, ab, rest] = r.json.next;
    const readText = await agreement(sb, ["kind"], { grain: "turn", "min-n": 10 }, false);
    assert.match(readText.stderr, new RegExp(`\\n {2}Read 3 of the 8 turns the judge called bug, the largest category:\\n${shows.map((x) => ` {4}${literal(x)}\\n`).join("")}`));

    const counted = await runPrinted(count);
    assert.equal(counted.error, undefined, String(counted.error));
    assert.deepEqual(counted.json.rows, [{ category: "bug", turns: 8 }, { category: "feature", turns: 4 }, { category: "question", turns: 4 }]);
    // Each printed command opens that session's first turn, the crash, of its three.
    for (const [i, cmd] of shows.entries()) {
      const shown = await runPrinted(cmd);
      assert.equal(shown.error, undefined, String(shown.error));
      assert.deepEqual([shown.json.session.id, shown.json.turn], [ids[i], 1]);
      assert.deepEqual(shown.json.events.map((e: { id: string }) => e.id), [`${ids[i]}-e1`, `${ids[i]}-e2`]);
      assert.match(shown.json.events[0].payload.text, /^fix the crash/);
      const shownText = await runPrinted(cmd, [], undefined, false);
      assert.equal(shownText.error, undefined, String(shownText.error));
      assert.match(shownText.stdout, /Turn 1 of 3/);
    }
    const dry = await runPrinted(add);
    assert.equal(dry.error, undefined, String(dry.error));
    assert.deepEqual([dry.code, dry.json.outcome, dry.json.where.grain, dry.json.dataset.cases], [0, "dry-run", "turn", 8]);
    // The 8 thanks turns: the ones the judge did not label.
    const labelled = await runPrinted(rest, [], emptyDir());
    assert.equal(labelled.error, undefined, String(labelled.error));
    assert.deepEqual([labelled.code, labelled.json.dryRun, labelled.json.grain, labelled.json.matched], [0, true, "turn", 8]);

    // exp ab, from a repo with an edit to CLAUDE.md, as its label says: the 8 bug turns are the
    // decision points, and the dry run asks the model nothing.
    const repo = join(sb.root, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "CLAUDE.md"), "Keep answers short.\n");
    for (const a of [["init", "-q"], ["add", "-A"], ["commit", "-qm", "init"]]) {
      const g = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, env: sb.env, encoding: "utf8" });
      assert.equal(g.status, 0, `git ${a.join(" ")}: ${g.stderr}`);
    }
    writeFileSync(join(repo, "CLAUDE.md"), "Keep answers short.\nRun the tests before you say a crash is fixed.\n");
    let calls = 0;
    const model = createServer((_req, res) => {
      calls++;
      res.writeHead(500).end();
    });
    await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
    sb.env.ANTHROPIC_API_KEY = "sk-stub";
    sb.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
    try {
      const replay = await runPrinted(ab, [], repo);
      assert.equal(replay.error, undefined, String(replay.error));
      assert.deepEqual([replay.code, replay.json.dryRun, replay.json.dataset.cases], [0, true, 8]);
      assert.deepEqual(replay.json.label, { clause: "kind@judge:bug", turns: 8, sessions: 8 });
      assert.deepEqual(replay.json.arms, { a: "git:HEAD", b: "your edits" });
      assert.equal(calls, 0);
    } finally {
      await new Promise((done) => model.close(done));
    }

    // In a scope, the read, dataset and label steps keep to it; the SQL count and exp ab say they read every judged turn.
    const text = await agreement(sb, ["kind"], { grain: "turn", "min-n": 10, where: "agent:claude-code" }, false);
    assert.match(text.stderr, /Count the turns in each of the judge's categories \(every judged turn: sql takes no --where\):/);
    assert.match(text.stderr, /Read 3 of the 8 turns the judge called bug, the largest category in the sessions "agent:claude-code" matches:/);
    assert.match(text.stderr, /Edit AGENTS\.md or another instructions file, a rule or a skill, then replay the turns the judge called bug \(every one, in any repo: exp ab takes no --where\) with and without the edit\. This shows the decision points and the cost; without --dry-run it runs them:/);
    const scoped = await agreement(sb, ["kind"], { grain: "turn", "min-n": 10, where: "agent:claude-code" });
    assert.deepEqual(scoped.json.next.slice(1, 4), shows);
    assert.deepEqual(shellWords(scoped.json.next[4]).slice(4, 6), ["--where", "score.kind@judge:bug agent:claude-code"]);
    assert.deepEqual(shellWords(scoped.json.next[5]), ["coding.sh", "exp", "ab", "--label", "kind@judge:bug", "--dry-run"]);
    assert.deepEqual(shellWords(scoped.json.next[6]).slice(4, 6), ["--where", "agent:claude-code -has:score.kind@judge"]);
    const unscoped = await agreement(sb, ["kind"], { grain: "turn", "min-n": 10 }, false);
    assert.match(unscoped.stderr, /then replay the turns the judge called bug, in any repo, with and without the edit\./);
  });

  test("trusted, turns, in a scope: the read step opens turns of the largest category in the scope only, and says so", async () => {
    sb.env.SHELL = "/bin/sh";
    // t1 to t8 in repo a and o1 to o8 in repo b. The judge labels the first two turns of each: 8
    // bug turns in each repo. A person agrees on every judged turn in repo a.
    const { sessions, events } = threeTurns(8);
    await sb.seed(sessions, events);
    await judgeEarlyTurns();
    await config();
    await humanLabels("kind", "event", earlyTurnLabels(sessions));

    const r = await agreement(sb, ["kind"], { grain: "turn", "min-n": 10, where: "repo:a" });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.judged, r.json.n], ["trusted", 16, 16]);
    const shows: string[] = r.json.next.filter((x: string) => shellWords(x)[1] === "show");
    assert.equal(shows.length, 3, r.json.next.join("\n"));
    const text = await agreement(sb, ["kind"], { grain: "turn", "min-n": 10, where: "repo:a" }, false);
    assert.match(text.stderr, new RegExp(`\\n {2}Read 3 of the 8 turns the judge called bug, the largest category in the sessions "repo:a" matches:\\n${shows.map((x) => ` {4}${literal(x)}\\n`).join("")}`));
    // Each opens a bug turn of a session in repo a.
    for (const cmd of shows) {
      const shown = await runPrinted(cmd);
      assert.equal(shown.error, undefined, String(shown.error));
      assert.equal(shown.json.session.repo, "/work/a", cmd);
      assert.equal(shown.json.turn, 1);
      assert.match(shown.json.events[0].payload.text, /^fix the crash/);
    }

    // Without --where, the step picks from the 16 bug turns of both repos.
    const all = await agreement(sb, ["kind"], { grain: "turn", "min-n": 10 }, false);
    assert.match(all.stderr, /\n {2}Read 3 of the 16 turns the judge called bug, the largest category:\n/);
  });

  test("trusted, yes/no turn labels: no exp ab step, which judges a turn on avoiding a category", async () => {
    sb.env.SHELL = "/bin/sh";
    const sessions: Session[] = [];
    const events: AgentEvent[] = [];
    for (let i = 1; i <= 16; i++) {
      const id = `y${String(i).padStart(2, "0")}`;
      sessions.push(mkSession(id, T0 + i * 60_000));
      events.push({ id: `${id}-e1`, v: 0, sessionId: id, ts: T0 + 1000, agent: "claude-code", kind: "user.message", payload: { text: `fix the crash in module ${i}` } });
      events.push({ id: `${id}-e2`, v: 0, sessionId: id, ts: T0 + 2000, agent: "claude-code", kind: "assistant.message", payload: { text: "done" } });
    }
    await sb.seed(sessions, events);
    // The judge and a person agree on every turn: the first 10 ran the tests, the rest did not.
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const [i, s] of sessions.entries()) {
        const body = { target: "event", targetId: `${s.id}-e1`, name: "ran-tests", dataType: "boolean", value: i < 10 };
        await addScore(index, { ...body, judgeVersion: "v1" }, { by: "judge", source: "judge", now: T0 });
        await addScore(index, body, { by: "ana", source: "human", now: T0 });
      }
    } finally {
      await index.close();
    }

    const r = await agreement(sb, ["ran-tests"], { grain: "turn", "min-n": 10 });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.grain, r.json.n], ["trusted", "turn", 16]);
    // Count, read 3 of the true turns and make them a dataset; the label step has no command for yes/no labels.
    assert.deepEqual(r.json.next.map((x: string) => shellWords(x)[1]), ["sql", "show", "show", "show", "dataset"], r.json.next.join("\n"));
    assert.deepEqual(shellWords(r.json.next[4]).slice(3, 6), ["ran-tests-true", "--where", "score.ran-tests@judge:true"]);
    const text = await agreement(sb, ["ran-tests"], { grain: "turn", "min-n": 10 }, false);
    assert.match(text.stderr, /Read 3 of the 10 turns the judge called true, the largest category:/);
    assert.ok(!/exp ab|replay the turns/.test(text.stderr), text.stderr);
    // Each opens a turn the judge called true: one of the first 10 sessions.
    for (const cmd of r.json.next.slice(1, 4)) {
      const shown = await runPrinted(cmd);
      assert.equal(shown.error, undefined, String(shown.error));
      assert.match(shown.json.session.id, /^y(0\d|10)$/, cmd);
    }
  });

  test("too few, in a scope: the check's queue picks only in it, the comparison keeps it, the config takes every category, and each step runs as printed", async () => {
    sb.env.SHELL = "/bin/sh";
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);
    // The scope is two title groups: the widget sessions (feature) and the how-it-works ones (question). Every bug session is outside it.
    const where = "title:widget OR title:how";
    const r = await agreement(sb, ["kind"], { where });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.judged, r.json.n], ["too-few", 12, 0]);
    assert.deepEqual(r.json.next.map((x: string) => shellWords(x)), [
      ["coding.sh", "score", "config", "kind", "--type", "categorical", "--categories", "bug,feature,question,abstained"],
      ["coding.sh", "review", "create", "kind-check", "--where", `has:score.kind@judge -has:score.kind@human (${where})`, "--config", "kind", "--sample", "30", "--stratify", "kind"],
      ["coding.sh", "review", "next", "kind-check"],
      ["coding.sh", "judge", "agreement", "kind", "--where", where],
    ]);
    const text = await agreement(sb, ["kind"], { where }, false);
    assert.match(text.stderr, /Label a sample of sessions by hand in the sessions "title:widget OR title:how" matches, the same number from each of the judge's categories, then compare:/);

    const [config, create, next, compare] = r.json.next;
    const made = await runPrinted(config);
    assert.equal(made.error, undefined, String(made.error));
    const queued = await runPrinted(create);
    assert.equal(queued.error, undefined, String(queued.error));
    // The queue holds the 12 sessions in the scope, and no bug session.
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    let picked: string[];
    try {
      picked = (await index.listReviewItems!("kind-check")).map((it) => it.targetId).sort();
    } finally {
      await index.close();
    }
    assert.deepEqual(picked, sessions.map((s) => s.id).filter((id) => !id.startsWith("b")));
    const first = await runPrinted(next);
    assert.equal(first.error, undefined, String(first.error));
    assert.match(first.json.next.targetId, /^[fq]0\d$/);
    // A person may call a widget session a bug, a category the judge used only outside the scope: the printed config takes it.
    const done = await runCmd(review, sb, { action: "done", positionals: ["kind-check", String(first.json.next.item), "bug"], json: true });
    assert.equal(done.error, undefined, String(done.error));
    const again = await runPrinted(compare);
    assert.equal(again.error, undefined, String(again.error));
    assert.deepEqual([again.json.verdict, again.json.judged, again.json.n], ["too-few", 12, 1]);
    assert.deepEqual(again.json.next.map((x: string) => shellWords(x)), [
      ["coding.sh", "review", "next", "kind-check"],
      ["coding.sh", "judge", "agreement", "kind", "--where", where],
    ]);
  });

  test("too few, in a scope: when a person labelled every judged session in it, the step labels more with the judge, though sessions outside it are left to check", async () => {
    sb.env.SHELL = "/bin/sh";
    const sessions = await seedWithCodex();
    // A person labels the 18 bug sessions; the feature and question ones, outside the scope, have no label.
    await humanLabels("kind", "session", sessions.filter((s) => s.id.startsWith("b")).map((s) => [s.id, "bug"] as const));
    const where = "title:crash OR agent:codex";

    const r = await agreement(sb, ["kind"], { where });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.judged, r.json.n], ["too-few", 18, 18]);
    assert.deepEqual(r.json.next.map((x: string) => shellWords(x)), [["coding.sh", "judge", "label", "kind", "--where", `(${where}) -has:score.kind@judge`, "--categories", "bug,feature,question", "--dry-run"]]);
    // The 6 codex sessions: those in the scope the judge did not label.
    const dry = await runPrinted(r.json.next[0], [], emptyDir());
    assert.equal(dry.error, undefined, String(dry.error));
    assert.deepEqual([dry.code, dry.json.dryRun, dry.json.matched], [0, true, 6]);
    const text = await agreement(sb, ["kind"], { where }, false);
    assert.match(text.stderr, /A person labelled every session the judge put in a category in the sessions "title:crash OR agent:codex" matches\. Label more sessions with the judge first/);
    assert.ok(!text.stderr.includes("review create"), text.stderr);

    // Without the scope, the 12 feature and question sessions are left to check: the step makes a queue.
    const all = await agreement(sb, ["kind"]);
    assert.deepEqual(all.json.next.map((x: string) => shellWords(x).slice(1, 3).join(" ")), ["review create", "review next", "judge agreement"]);
  });
});

describe("judge agreement: number fields", () => {
  /** Numbers named `name` on sessions, from the judge (as judge extract writes them) or from ana. */
  async function numbers(name: string, source: "judge" | "human", values: readonly (readonly [string, number])[]): Promise<void> {
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      for (const [targetId, value] of values) await addScore(index, { target: "session", targetId, name, dataType: "numeric", value }, { by: source === "judge" ? "judge" : "ana", source, now: T0 });
    } finally {
      await index.close();
    }
  }

  /** Runs a printed step in this process: its words as sh passes them, parsed with the command's or the action's flags. */
  async function runStep(line: string) {
    const [bin, cmd, ...args] = shellWords(line);
    assert.equal(bin, "coding.sh", line);
    const spec = findCommand(cmd!);
    const mod = ({ judge: judgeCmd, review, score, show: showCmd } as const)[cmd as "judge"];
    assert.ok(spec && mod, line);
    const act = spec.actions?.find((a) => a.name === args[0]);
    const { flags, positionals } = parseArgs(act ? args.slice(1) : args, (act ?? spec).flags ?? []);
    return runCmd(mod, sb, { action: act?.name, flags, positionals, json: true });
  }

  const both = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

  /**
   * 24 sessions; the judge numbers n<i> with 2 + (i - 1) % 7. ana numbers n01 to n22: the same as the
   * judge on n01 to n11 ("same"), one less on n12 to n19 and one more on n20 to n22 ("off"). So the
   * judge is off by 1 on 11 of 22: mean absolute difference 0.5, mean difference (8 - 3) / 22.
   */
  async function seedNumbers(): Promise<void> {
    const ids = Array.from({ length: 24 }, (_, i) => `n${String(i + 1).padStart(2, "0")}`);
    await sb.seed(ids.map((id, i) => mkSession(id, T0 + i * 60_000, { title: i < 11 ? `same ${id}` : `off ${id}` })));
    const judged = ids.map((id, i) => [id, 2 + (i % 7)] as const);
    await numbers("files", "judge", judged);
    await numbers("files", "human", judged.slice(0, 22).map(([id, v], i) => [id, i < 11 ? v : i < 19 ? v - 1 : v + 1] as const));
  }

  test("numeric scores: the mean absolute and signed differences in place of kappa, and --tolerance sets the verdict and the exit code", async () => {
    sb.env.SHELL = "/bin/sh";
    await seedNumbers();

    // No score config, and every value is a number. No tolerance: no verdict, and a step that shows a session.
    const none = await agreement(sb, ["files"]);
    assert.equal(none.error, undefined, String(none.error));
    assert.deepEqual([none.code, none.json.kind, none.json.judged, none.json.n, none.json.unchecked, none.json.people], [1, "number", 24, 22, 2, 1]);
    assert.deepEqual([none.json.meanAbsDiff, none.json.meanDiff, none.json.verdict, none.json.kappa], [0.5, 5 / 22, undefined, undefined]);
    assert.ok(none.json.meanAbsDiffCI.lo < 0.5 && 0.5 < none.json.meanAbsDiffCI.hi, JSON.stringify(none.json.meanAbsDiffCI));
    // furthest lists the 11 sessions off by one, in id order; the 11 with no difference are left out.
    const offByOne = [...Array.from({ length: 8 }, (_, i) => [`n${12 + i}`, 1]), ["n20", -1], ["n21", -1], ["n22", -1]];
    assert.deepEqual(none.json.furthest.map((x: { targetId: string; diff: number }) => [x.targetId, x.diff]), offByOne);
    assert.deepEqual(none.json.furthest[0], { targetId: "n12", sessionId: "n12", judge: 6, people: 5, diff: 1 });
    // The step shows the session furthest apart, and runs as printed.
    assert.deepEqual(none.json.next.map(shellWords), [["coding.sh", "show", "n12"]]);
    const shown = await runStep(none.json.next[0]);
    assert.equal(shown.error, undefined, String(shown.error));
    assert.equal(shown.json.session.id, "n12");
    const text = await agreement(sb, ["files"], {}, false);
    assert.match(both(text), /files, by session: 22 compared of 24 judged, 1 person\. The judge's number is 0\.5 from people's on average \(95% CI [\d.]+ to [\d.]+\), and 0\.227 higher than people's in the mean\./);
    assert.match(both(text), /No verdict: there is no tolerance\. Pass --tolerance/);
    // The text prints the first 10 of them, and says --json has the rest.
    assert.match(text.stdout, /The sessions where the judge's number is furthest from people's \(DIFF is the judge's minus people's\):\nSESSION\tJUDGE\tPEOPLE\tDIFF\nn12\t6\t5\t\+1\n/);
    assert.match(text.stdout, /\nn21\t8\t9\t-1\n  1 more in --json\.\n/);
    assert.ok(!/\nn22\t/.test(text.stdout), text.stdout);
    assert.match(both(text), /Read the session where the judge's number is furthest from people's:/);
    assert.ok(!/kappa|categorical/i.test(both(text)), both(text));

    // --tolerance 1: every session is within 1, so the CI's upper bound is too. Close: exit 0, no step, no list.
    const close = await agreement(sb, ["files"], { tolerance: 1 });
    assert.deepEqual([close.code, close.json.verdict, close.json.tolerance, close.json.within, close.json.next, close.json.furthest], [0, "close", 1, 1, undefined, undefined]);
    const closeText = await agreement(sb, ["files"], { tolerance: 1 }, false);
    assert.equal(closeText.code, 0);
    assert.match(both(closeText), /; 22 of 22 \(100%\) within 1\./);
    assert.match(both(closeText), /Close: the CI's upper bound [\d.]+ is at or below the tolerance 1, on 22 sessions \(at least 20\)/);
    assert.ok(!/furthest/.test(both(closeText)), both(closeText));
    // --tolerance 0.5: half are within it, and the CI reaches above it. Not close: exit 1, the show step.
    const not = await agreement(sb, ["files"], { tolerance: 0.5 });
    assert.deepEqual([not.code, not.json.verdict, not.json.within, not.json.next], [1, "not-close", 0.5, none.json.next]);
    assert.match(not.json.reasons[0], /CI reaches [\d.]+, above the tolerance 0\.5/);

    // A score config from 0 to 10 gives the tolerance 1, and the text says where it came from.
    const cfg = await runCmd(score, sb, { action: "config", positionals: ["files"], flags: { type: "numeric", min: 0, max: 10 } });
    assert.equal(cfg.error, undefined, String(cfg.error));
    const fromConfig = await agreement(sb, ["files"]);
    assert.deepEqual([fromConfig.code, fromConfig.json.verdict, fromConfig.json.tolerance], [0, "close", 1]);
    assert.match(both(await agreement(sb, ["files"], {}, false)), /The tolerance 1 is 10% of the range of the score config files \(0 to 10\); --tolerance sets another\./);
    assert.equal((await agreement(sb, ["files"], { tolerance: 0.5 })).json.verdict, "not-close");

    // --where narrows the sessions, as for labels: the 13 "off" ones, 11 of them compared.
    const scoped = await agreement(sb, ["files"], { where: "title:off" });
    assert.deepEqual([scoped.json.judged, scoped.json.n, scoped.json.meanAbsDiff, scoped.json.meanDiff, scoped.json.verdict], [13, 11, 1, 5 / 11, "too-few"]);
    // The judge now says 9 on n01, a "same" session, where ana says 2: the furthest apart in the store.
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      await addScore(index, { target: "session", targetId: "n01", name: "files", dataType: "numeric", value: 9 }, { by: "judge", source: "judge", now: T0 + 1000 });
    } finally {
      await index.close();
    }
    const store = await agreement(sb, ["files"], { tolerance: 0.5 });
    assert.deepEqual([store.json.furthest[0], store.json.next.map(shellWords)], [{ targetId: "n01", sessionId: "n01", judge: 9, people: 2, diff: 7 }, [["coding.sh", "show", "n01"]]]);
    // In the scope, furthest and the step keep to the sessions --where matches: n01 is not one of them.
    const notClose = await agreement(sb, ["files"], { where: "title:off", "min-n": 5, tolerance: 0.5 });
    assert.equal(notClose.json.verdict, "not-close");
    assert.deepEqual(notClose.json.furthest.map((x: { targetId: string; diff: number }) => [x.targetId, x.diff]), offByOne);
    assert.deepEqual(notClose.json.next.map(shellWords), [["coding.sh", "show", "n12"]]);
    const inScope = await runStep(notClose.json.next[0]);
    assert.equal(inScope.error, undefined, String(inScope.error));
    assert.equal(inScope.json.session.id, "n12");
    const scopedText = await agreement(sb, ["files"], { where: "title:off", "min-n": 5, tolerance: 0.5 }, false);
    assert.match(scopedText.stdout, /\nSESSION\tJUDGE\tPEOPLE\tDIFF\nn12\t6\t5\t\+1\n/);
    assert.ok(!/\nn01\t|whole store|\bsql\b/.test(both(scopedText)), both(scopedText));
    assert.match(both(scopedText), /Read the session where the judge's number is furthest from people's:/);

    // --threshold and --by are for labels; --tolerance is for numbers.
    for (const flags of [{ threshold: 0.7 }, { by: "version" }] as Record<string, string | number>[]) {
      const bad = await agreement(sb, ["files"], flags);
      assert.deepEqual([bad.error?.reason, bad.error?.exitCode], ["invalid_argument", 2], JSON.stringify(flags));
    }
    const labels = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      await addScore(labels, { target: "session", targetId: "n01", name: "kind", dataType: "categorical", value: "bug" }, { by: "judge", source: "judge", now: T0 });
    } finally {
      await labels.close();
    }
    const onLabels = await agreement(sb, ["kind"], { tolerance: 1 });
    assert.deepEqual([onLabels.error?.reason, onLabels.error?.exitCode], ["invalid_argument", 2]);
    assert.equal((await agreement(sb, ["files"], { tolerance: -1 })).error?.reason, "invalid_argument");
  });

  test("too few: the check queue for a number field, each step runs as printed, and --tolerance carries over", async () => {
    sb.env.SHELL = "/bin/sh";
    const ids = ["m1", "m2", "m3", "m4", "m5", "m6"];
    await sb.seed(ids.map((id, i) => mkSession(id, T0 + i * 60_000)));
    await numbers("files", "judge", ids.map((id, i) => [id, i + 1] as const));

    const r = await agreement(sb, ["files"]);
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.code, r.json.kind, r.json.verdict, r.json.judged, r.json.n], [1, "number", "too-few", 6, 0]);
    assert.deepEqual(r.json.next.map(shellWords), [
      ["coding.sh", "score", "config", "files", "--type", "numeric"],
      ["coding.sh", "review", "create", "files-check", "--where", "has:score.files@judge -has:score.files@human", "--config", "files", "--sample", "30"],
      ["coding.sh", "review", "next", "files-check"],
      ["coding.sh", "judge", "agreement", "files"],
    ]);
    const text = await agreement(sb, ["files"], {}, false);
    assert.match(both(text), /No one has scored any of the 6 sessions the judge scored as files\./);
    assert.match(both(text), /Score a sample of sessions by hand, then compare:/);
    assert.ok(!/kappa|categorical|--stratify/.test(both(text)), both(text));
    const tolerant = await agreement(sb, ["files"], { tolerance: 2 });
    assert.deepEqual(shellWords(tolerant.json.next[3]), ["coding.sh", "judge", "agreement", "files", "--tolerance", "2"]);
    // --min-n carries over too, and the queue asks for at least that many sessions.
    const gated = await agreement(sb, ["files"], { tolerance: 2, "min-n": 40 });
    assert.deepEqual([gated.json.verdict, gated.json.minN], ["too-few", 40]);
    assert.deepEqual(gated.json.next.slice(1).map(shellWords), [
      ["coding.sh", "review", "create", "files-check", "--where", "has:score.files@judge -has:score.files@human", "--config", "files", "--sample", "40"],
      ["coding.sh", "review", "next", "files-check"],
      ["coding.sh", "judge", "agreement", "files", "--tolerance", "2", "--min-n", "40"],
    ]);
    // At the other grain, where the judge scored nothing, the step keeps the gate as given.
    const turns = await agreement(sb, ["files"], { grain: "turn", tolerance: 2, "min-n": 40 });
    assert.equal(turns.error?.reason, "not_found");
    assert.deepEqual(shellWords(turns.error.next[1]), ["coding.sh", "judge", "agreement", "files", "--grain", "session", "--tolerance", "2", "--min-n", "40"]);

    for (const line of r.json.next.slice(0, 3)) {
      const step = await runStep(line);
      assert.equal(step.error, undefined, `${line}: ${String(step.error)}`);
    }
    // The queue is open: the steps go on with it.
    const open = await agreement(sb, ["files"]);
    assert.deepEqual(open.json.next.map((x: string) => shellWords(x).slice(1).join(" ")), ["review next files-check", "judge agreement files"]);
    assert.match(both(await agreement(sb, ["files"], {}, false)), /Score the rest of the files-check queue, then compare:/);

    // ana scores each session one more than the judge did.
    for (;;) {
      const nx = await runCmd(review, sb, { action: "next", positionals: ["files-check"], json: true });
      const it = nx.json.next;
      if (!it) break;
      const done = await runCmd(review, sb, { action: "done", positionals: ["files-check", String(it.item), String(ids.indexOf(it.targetId) + 2)], json: true });
      assert.equal(done.error, undefined, String(done.error));
    }
    const after = await runStep(r.json.next[3]);
    assert.deepEqual([after.code, after.json.n, after.json.meanAbsDiff, after.json.meanDiff, after.json.unchecked, after.json.verdict], [1, 6, 1, -1, 0, "too-few"]);
    // A person scored every judged session, so a check queue would find none: the step says to extract more.
    assert.equal(after.json.next, undefined);
    const afterText = await agreement(sb, ["files"], {}, false);
    assert.match(both(afterText), /lower than people's in the mean/);
    assert.match(both(afterText), /A person scored every session the judge scored\. Extract files from more sessions with judge extract, with the same --type number and --prompt, then compare again\./);
  });

  test("too few with --where: the check queue picks only in the scope, and the comparison keeps --where", async () => {
    sb.env.SHELL = "/bin/sh";
    // The judge numbers six sessions; no one has yet. --where matches the three "alpha" ones.
    const ids = ["m1", "m2", "m3", "m4", "m5", "m6"];
    await sb.seed(ids.map((id, i) => mkSession(id, T0 + i * 60_000, { title: `${i < 3 ? "alpha" : "beta"} ${id}` })));
    await numbers("files", "judge", ids.map((id, i) => [id, i + 1] as const));

    const r = await agreement(sb, ["files"], { where: "title:alpha" });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual([r.json.verdict, r.json.judged, r.json.n, r.json.furthest], ["too-few", 3, 0, undefined]);
    assert.deepEqual(r.json.next.map(shellWords), [
      ["coding.sh", "score", "config", "files", "--type", "numeric"],
      ["coding.sh", "review", "create", "files-check", "--where", "has:score.files@judge -has:score.files@human title:alpha", "--config", "files", "--sample", "30"],
      ["coding.sh", "review", "next", "files-check"],
      ["coding.sh", "judge", "agreement", "files", "--where", "title:alpha"],
    ]);
    assert.match(both(await agreement(sb, ["files"], { where: "title:alpha" }, false)), /Score a sample of sessions by hand in the sessions "title:alpha" matches, then compare:/);
    for (const line of r.json.next.slice(0, 3)) {
      const step = await runStep(line);
      assert.equal(step.error, undefined, `${line}: ${String(step.error)}`);
    }
    // ana scores the queue, one more than the judge each time: the queue held the alpha sessions only.
    const queued: string[] = [];
    for (;;) {
      const nx = await runCmd(review, sb, { action: "next", positionals: ["files-check"], json: true });
      const it = nx.json.next;
      if (!it) break;
      queued.push(it.targetId);
      const done = await runCmd(review, sb, { action: "done", positionals: ["files-check", String(it.item), String(ids.indexOf(it.targetId) + 2)], json: true });
      assert.equal(done.error, undefined, String(done.error));
    }
    assert.deepEqual(queued.sort(), ["m1", "m2", "m3"]);
    // The comparison as printed reads the scope: 3 judged, 3 compared, not the 6 in the store.
    const after = await runStep(r.json.next[3]);
    assert.equal(after.error, undefined, String(after.error));
    assert.deepEqual([after.json.judged, after.json.n, after.json.meanDiff], [3, 3, -1]);
    assert.deepEqual(after.json.furthest.map((x: { targetId: string }) => x.targetId), ["m1", "m2", "m3"]);
  });
});
