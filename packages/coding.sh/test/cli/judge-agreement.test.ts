// coding.sh judge agreement, end to end: judge label labels 30 sessions, review create
// --stratify picks the same number from each category, a person labels them with review done,
// and judge agreement compares. The model is a fake that labels by the prompt; no test calls a
// real model API. Each test runs in a sandbox with its own CODING_SH_HOME.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as judgeCmd from "../../src/cli/commands/judge.ts";
import { label } from "../../src/cli/commands/judge-label.ts";
import * as review from "../../src/cli/commands/review.ts";
import type { AgentEvent, IndexStore, Session } from "../../src/core/types.ts";
import type { ChatProvider } from "../../src/judge/providers.ts";
import * as score from "../../src/scores/cli.ts";
import { registerIndexStore } from "../../src/store/factory.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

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
    assert.match(none.json.next[1], /review create kind-check --where .?has:score\.kind@judge.? --config kind --sample 30 --stratify kind$/);
    assert.match(none.json.next[2], /review next kind-check$/);
    assert.match(none.json.next[3], /judge agreement kind$/);
    const noneText = await agreement(sb, ["kind"], {}, false);
    assert.equal(noneText.code, 1);
    assert.equal(noneText.stdout, "No one has labelled any of the 30 sessions the judge labelled as kind.\n");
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
    // kappa = (26/30 - 420/900) / (1 - 420/900) = 0.75. Every resample within a category is the
    // same 4 pairs, so the CI has no width.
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
    assert.ok(Math.abs(r.kappaCI.lo - 0.75) < 1e-9 && Math.abs(r.kappaCI.hi - 0.75) < 1e-9, JSON.stringify(r.kappaCI));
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
    assert.deepEqual(ok.json.reasons, []);
    assert.equal(ok.json.next, undefined);
    assert.equal(ok.json.confused, undefined);

    // The text report: the numbers, the table, the confusion with an example, the verdict.
    const text = await agreement(sb, ["kind"], { "min-n": 10 }, false);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /^Agreement on kind, by session: 12 compared of 30 judged, 1 person$/m);
    assert.match(text.stdout, /^ {2}agreement {2}87%$/m);
    assert.match(text.stdout, /^ {2}kappa {6}0\.75 \(95% CI 0\.75 to 0\.75\)$/m);
    assert.match(text.stdout, /^CATEGORY\s+JUDGED\s+JUDGE\s+PERSON\s+PRECISION\s+RECALL\nbug\s+18\s+4\s+4\s+100%\s+100%\nfeature\s+8\s+4\s+8\s+100%\s+67%\nquestion\s+4\s+4\s+0\s+0%\s+-\n/m);
    assert.match(text.stdout, /^ {2}Weighted: the sample takes the same number from each category, so each item counts JUDGED \/ JUDGE times\.$/m);
    assert.match(text.stdout, /^ {2}question -> feature +4 {2}e\.g\. session q0[1-4]/m);
    assert.match(text.stdout, /Trusted: kappa 0\.75 is at or above 0\.6, on 12 sessions \(at least 10\)/);

    // A stricter threshold: not trusted, the confused pair named, and the step to read those sessions.
    const strict = await agreement(sb, ["kind"], { threshold: 0.8, "min-n": 10 }, false);
    assert.equal(strict.code, 1);
    assert.match(strict.stdout, /Not trusted: kappa 0\.75 is below 0\.8/);
    assert.match(strict.stdout, /Confused most: feature and question \(4\)\. Merge each pair into one category, or sharpen their definitions in the categories file\./);
    const sj = await agreement(sb, ["kind"], { threshold: 0.8, "min-n": 10 });
    assert.equal(sj.json.verdict, "not-trusted");
    assert.deepEqual(sj.json.confused, [{ categories: ["feature", "question"], count: 4 }]);
    assert.match(sj.json.next[0], /sessions --where .?score\.kind@judge:question score\.kind@human:feature.?$/);
    assert.match(sj.json.next[1], /judge label kind --where '<QUERY>' --categories-file categories\.json --max-usd 1$/);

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

  test("labels on the other grain, an unknown name and bad flags", async () => {
    const { sessions, events } = seedData();
    await sb.seed(sessions, events);
    await judge(sb);

    const turns = await agreement(sb, ["kind"], { grain: "turn" });
    assert.equal(turns.error?.reason, "not_found");
    assert.match(turns.error.message, /No turns have a judge label named "kind"/);
    assert.match(turns.error.next[0], /kind has 30 judge labels on sessions/);
    assert.match(turns.error.next[1], /judge agreement kind --grain session$/);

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
