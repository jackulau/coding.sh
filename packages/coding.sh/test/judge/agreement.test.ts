// judge agreement: the judge's labels (source judge) against a person's (source human), by
// session or by turn. The κ, precision and recall values below are worked out by hand in the
// comments; readLabels runs on the SQLite and the memory store.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AgentEvent, IndexStore, Score } from "../../src/core/types.ts";
import { agreement, humanVote, readLabels } from "../../src/judge/agreement.ts";
import { addScore } from "../../src/scores/scores.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { session, T0 } from "../query/_seed.ts";

let seq = 0;
function score(source: "judge" | "human", targetId: string, value: string, o: { by?: string; ts?: number; target?: Score["target"]; sessionId?: string } = {}): Score {
  const target = o.target ?? "session";
  return {
    id: `id${++seq}`,
    target,
    targetId,
    sessionId: o.sessionId ?? (target === "session" ? targetId : undefined),
    name: "kind",
    dataType: "categorical",
    value,
    source,
    by: o.by ?? (source === "judge" ? "judge" : "alice"),
    ts: o.ts ?? T0,
  } as Score;
}

/** Judge and human scores from [judge, human] pairs, one session each (s01, s02, …). */
function pairs(list: readonly (readonly [string, string])[], from = 0): { judge: Score[]; human: Score[] } {
  const judge: Score[] = [];
  const human: Score[] = [];
  list.forEach(([j, h], i) => {
    const id = `s${String(from + i + 1).padStart(2, "0")}`;
    judge.push(score("judge", id, j));
    human.push(score("human", id, h));
  });
  return { judge, human };
}

const times = <T>(n: number, x: T): T[] => Array.from({ length: n }, () => x);
const close = (a: number | undefined, b: number, msg?: string) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${msg ?? ""} ${a} != ${b}`);

describe("agreement: kappa, precision and recall", () => {
  test("kappa over three categories matches the hand-worked value", () => {
    // judge→person: a→a ×3, a→b, b→b ×3, b→c, c→c, c→a.
    // Judge a 4, b 4, c 2; person a 4, b 4, c 2. p_o = 7/10.
    // p_e = .4·.4 + .4·.4 + .2·.2 = .36. κ = (.7 − .36) / (1 − .36) = .34/.64 = 0.53125.
    const { judge, human } = pairs([...times(3, ["a", "a"] as const), ["a", "b"], ...times(3, ["b", "b"] as const), ["b", "c"], ["c", "c"], ["c", "a"]]);
    const r = agreement(judge, human, { name: "kind", grain: "session", minN: 10 });
    assert.equal(r.n, 10);
    assert.equal(r.judged, 10);
    assert.equal(r.people, 1);
    close(r.agreement, 0.7);
    close(r.kappa, 0.53125);
    assert.equal(r.weighted, undefined, "every judged session is compared, so no weights");
    assert.deepEqual(
      r.categories.map((c) => [c.category, c.judged, c.judge, c.human, c.both, c.precision, c.recall]),
      [
        ["a", 4, 4, 4, 3, 0.75, 0.75],
        ["b", 4, 4, 4, 3, 0.75, 0.75],
        ["c", 2, 2, 2, 1, 0.5, 0.5],
      ],
    );
    // Each disagreement once; ties go by name. Each has an example session.
    assert.deepEqual(
      r.confusions.map((c) => [c.judge, c.human, c.count, c.examples]),
      [
        ["a", "b", 1, [{ sessionId: "s04", targetId: "s04" }]],
        ["b", "c", 1, [{ sessionId: "s08", targetId: "s08" }]],
        ["c", "a", 1, [{ sessionId: "s10", targetId: "s10" }]],
      ],
    );
    assert.equal(r.verdict, "not-trusted");
    assert.deepEqual(r.reasons, ["κ = 0.53 is below the 0.6 threshold"]);
    // The pairs to merge or define better, either way round.
    assert.deepEqual(r.confused, [
      { categories: ["a", "b"], count: 1 },
      { categories: ["a", "c"], count: 1 },
      { categories: ["b", "c"], count: 1 },
    ]);
    assert.ok(r.kappaCI && r.kappaCI.lo < 0.53125 && r.kappaCI.hi > 0.53125 && r.kappaCI.iters === 2000 && r.kappaCI.level === 0.95);
    // The same scores in another order give the same CI.
    const again = agreement([...judge].reverse(), [...human].reverse(), { name: "kind", grain: "session", minN: 10 });
    assert.deepEqual(again.kappaCI, r.kappaCI);
  });

  test("a stratified sample weights each compared item by the judged items it stands for", () => {
    // The judge put 20 sessions in a and 4 in b. The person labelled 4 of each:
    // a→a ×3, a→b ×1, b→b ×4. Each a stands for 20/4 = 5 sessions, each b for 4/4 = 1.
    // Weighted: total 24, agree 3·5 + 4 = 19, p_o = 19/24. Judge a 20/24, b 4/24; person a 15/24, b 9/24.
    // p_e = (20·15 + 4·9) / 576 = 336/576. κ = (456 − 336) / (576 − 336) = 0.5.
    // Unweighted it would be p_o 7/8, p_e .5, κ .75: the rare category would count as much as the common one.
    const sampled = pairs([...times(3, ["a", "a"] as const), ["a", "b"], ...times(4, ["b", "b"] as const)]);
    const unlabelled = Array.from({ length: 16 }, (_, i) => score("judge", `u${String(i).padStart(2, "0")}`, "a"));
    const r = agreement([...sampled.judge, ...unlabelled], sampled.human, { name: "kind", grain: "session", minN: 8, threshold: 0.4 });
    assert.equal(r.weighted, true);
    assert.equal(r.judged, 24);
    assert.equal(r.n, 8);
    close(r.agreement, 19 / 24);
    close(r.kappa, 0.5);
    const b = r.categories.find((c) => c.category === "b")!;
    // Precision counts the compared items: 4 of 4. Recall is weighted: 4 of 5 + 4.
    assert.deepEqual([b.judged, b.judge, b.human, b.both, b.precision], [4, 4, 5, 4, 1]);
    close(b.recall, 4 / 9);
    close(r.categories.find((c) => c.category === "a")!.recall, 1);
    assert.equal(r.verdict, "trusted");
    assert.equal(r.confused, undefined, "named only when κ is below the threshold");
    // The CI draws each judge category's mix of the person's labels, weighted by its judged items.
    assert.ok(r.kappaCI && r.kappaCI.lo <= 0.5 && r.kappaCI.hi >= 0.5);
    assert.match(r.reasons.join(), /lower bound .* is below 0\.4: label more sessions/);

    // A simple random sample (the same share of each category) gives equal weights: none applied.
    const even = agreement([...sampled.judge, ...Array.from({ length: 4 }, (_, i) => score("judge", `v${i}`, "a")), ...Array.from({ length: 4 }, (_, i) => score("judge", `w${i}`, "b"))], sampled.human, { name: "kind", grain: "session", minN: 8 });
    assert.equal(even.weighted, undefined);
    close(even.kappa, 0.75);
  });

  test("with no disagreement the CI is an exact lower bound and 1", () => {
    // 20 items, a and b 10 each: p_e = .5. lo = ((.025)^(1/20) − .5) / .5.
    const r = agreement(...Object.values(pairs([...times(10, ["a", "a"] as const), ...times(10, ["b", "b"] as const)])) as [Score[], Score[]], { name: "kind", grain: "session" });
    assert.equal(r.kappa, 1);
    close(r.kappaCI?.lo, (0.025 ** (1 / 20) - 0.5) / 0.5);
    assert.equal(r.kappaCI?.hi, 1);
    assert.equal(r.kappaCI?.iters, 0);
    assert.equal(r.verdict, "trusted");
    assert.deepEqual(r.reasons, []);
    assert.deepEqual(r.confusions, []);
  });

  test("too few compared items, or one category on both sides, gives no verdict on kappa", () => {
    const few = agreement(...Object.values(pairs([["a", "a"], ["b", "a"], ["b", "b"]])) as [Score[], Score[]], { name: "kind", grain: "session" });
    assert.equal(few.verdict, "too-few");
    assert.deepEqual(few.reasons, ["only 3 sessions have a label from the judge and from a person (need 20)"]);
    assert.ok(few.kappa !== undefined, "κ is still reported");

    const one = agreement(...Object.values(pairs(times(20, ["a", "a"] as const))) as [Score[], Score[]], { name: "kind", grain: "turn" });
    assert.equal(one.verdict, "undefined");
    assert.equal(one.kappa, undefined);
    assert.equal(one.kappaCI, undefined);
    close(one.agreement, 1);
    assert.match(one.reasons[0]!, /one category only/);

    const none = agreement([score("judge", "s1", "a")], [], { name: "kind", grain: "session", minN: 1 });
    assert.deepEqual([none.n, none.agreement, none.kappa, none.verdict, none.people], [0, undefined, undefined, "too-few", 0]);
    assert.equal(none.excluded, undefined, "absent when nothing is left out");
    assert.deepEqual(none.reasons, ["no sessions have a label from the judge and from a person (need 1)"]);
  });
});

/**
 * A stratified sample: for each judge category, how many items the judge put there and the
 * person's labels on the checked ones, as [value, count]. Ids sort by category, then number.
 */
function stratified(spec: readonly (readonly [string, number, readonly (readonly [string, number])[]])[], prefix = ""): { judge: Score[]; human: Score[] } {
  const judge: Score[] = [];
  const human: Score[] = [];
  for (const [category, judged, checks] of spec) {
    let i = 0;
    const id = () => `${prefix}${category}${String(i++).padStart(3, "0")}`;
    for (const [value, count] of checks) {
      for (let x = 0; x < count; x++) {
        const t = id();
        judge.push(score("judge", t, category));
        human.push(score("human", t, value));
      }
    }
    while (i < judged) judge.push(score("judge", id(), category));
  }
  return { judge, human };
}

describe("agreement: a stratified sample's CI, and a category the judge gets wrong", () => {
  // The judge put 100 sessions in bug, 100 in feature and 40 in question; a person checked 10 of
  // each. Bug and feature agree in all 10; every question one is a feature to the person.
  // Weighted: bug 100, feature 100 + 40, question 0 → p_o = 200/240. Judge 100, 100, 40; person
  // 100, 140, 0. p_e = (100·100 + 100·140) / 240² = 24000/57600. κ = (48000 − 24000) / (57600 − 24000) = 5/7.
  const wrongQuestion = stratified([
    ["bug", 100, [["bug", 10]]],
    ["feature", 100, [["feature", 10]]],
    ["question", 40, [["feature", 10]]],
  ]);

  test("a category whose checks all agree, or all disagree, still widens the CI", () => {
    const r = agreement(wrongQuestion.judge, wrongQuestion.human, { name: "kind", grain: "session" });
    assert.equal(r.weighted, true);
    close(r.kappa, 5 / 7);
    // Resampling items within each category drew the same 10 every time: a CI of 0.71 to 0.71.
    const ci = r.kappaCI!;
    assert.ok(ci.hi - ci.lo > 0.1, JSON.stringify(ci));
    assert.ok(ci.lo < r.kappa! && ci.hi >= r.kappa!, JSON.stringify(ci));
    assert.deepEqual([ci.level, ci.iters], [0.95, 2000]);
    // The draws are seeded: the same seed, or the scores in another order, give the same CI; another seed does not.
    assert.deepEqual(agreement([...wrongQuestion.judge].reverse(), [...wrongQuestion.human].reverse(), { name: "kind", grain: "session" }).kappaCI, ci);
    assert.deepEqual(agreement(wrongQuestion.judge, wrongQuestion.human, { name: "kind", grain: "session", seed: 7 }).kappaCI, agreement(wrongQuestion.judge, wrongQuestion.human, { name: "kind", grain: "session", seed: 7 }).kappaCI);
    assert.notDeepEqual(agreement(wrongQuestion.judge, wrongQuestion.human, { name: "kind", grain: "session", seed: 7 }).kappaCI, ci);
  });

  test("with every category agreeing but for one mixed item, the CI still reaches well below kappa", () => {
    // Bug and feature: 10 of 10 agree. Question: 9 of 10. The old resampling drew variance from the
    // question category alone, 40 of 240 judged items, and the 20 agreeing checks counted as certain.
    // 10 of 10 is consistent with agreement near 0.7 (the exact 95% bound), so the CI must reach well below κ.
    const { judge, human } = stratified([
      ["bug", 100, [["bug", 10]]],
      ["feature", 100, [["feature", 10]]],
      ["question", 40, [["question", 9], ["feature", 1]]],
    ]);
    const r = agreement(judge, human, { name: "kind", grain: "session" });
    assert.equal(r.weighted, true);
    const ci = r.kappaCI!;
    assert.ok(r.kappa! - ci.lo > 0.1, `κ ${r.kappa}, CI ${JSON.stringify(ci)}`);
    assert.ok(ci.hi >= r.kappa!, JSON.stringify(ci));
    // 9 of 10 question checks agree: not a category the judge gets wrong.
    assert.equal(r.verdict, "trusted");
  });

  test("a judge category a person contradicts in most checks keeps the verdict from trusted", () => {
    const r = agreement(wrongQuestion.judge, wrongQuestion.human, { name: "kind", grain: "session" });
    assert.ok(r.kappa! >= r.threshold, "κ alone would trust it");
    assert.equal(r.verdict, "not-trusted");
    assert.deepEqual(r.reasons, ["the judge's question labels match a person in 0 of 10 checks"]);
    // The pair to merge or define better.
    assert.deepEqual(r.confused, [{ categories: ["feature", "question"], count: 10 }]);

    // At 4 of 10 the rule still holds; at 5 of 10 it does not.
    const four = stratified([
      ["bug", 100, [["bug", 10]]],
      ["feature", 100, [["feature", 10]]],
      ["question", 40, [["question", 4], ["feature", 6]]],
    ]);
    const atFour = agreement(four.judge, four.human, { name: "kind", grain: "session" });
    assert.deepEqual([atFour.verdict, atFour.reasons], ["not-trusted", ["the judge's question labels match a person in 4 of 10 checks"]]);
    const five = stratified([
      ["bug", 100, [["bug", 10]]],
      ["feature", 100, [["feature", 10]]],
      ["question", 40, [["question", 5], ["feature", 5]]],
    ]);
    assert.equal(agreement(five.judge, five.human, { name: "kind", grain: "session" }).verdict, "trusted");

    // Fewer than 5 checks: too few to call the category, so κ decides.
    const fewChecks = stratified([
      ["bug", 100, [["bug", 10]]],
      ["feature", 100, [["feature", 10]]],
      ["question", 40, [["feature", 4]]],
    ]);
    const few = agreement(fewChecks.judge, fewChecks.human, { name: "kind", grain: "session" });
    assert.ok(few.kappa! >= few.threshold);
    assert.equal(few.verdict, "trusted");
    assert.ok(!few.reasons.some((x) => x.includes("checks")), few.reasons.join("; "));

    // κ below the threshold: the reason stays the κ one.
    const low = agreement(wrongQuestion.judge, wrongQuestion.human, { name: "kind", grain: "session", threshold: 0.8 });
    assert.deepEqual([low.verdict, low.reasons], ["not-trusted", ["κ = 0.71 is below the 0.8 threshold"]]);
  });
});

describe("agreement: how many items are really in each category", () => {
  // The judge put 20 sessions in a and 20 in b. A person checked 10 of each: a's split 8 a, 2 b;
  // b's split 5 a, 5 b. Each judge category's 10 unchecked items split as its checks did:
  // a = 8 + 10·8/10 + 5 + 10·5/10 = 26; b = 2 + 10·2/10 + 5 + 10·5/10 = 14.
  const half = stratified([
    ["a", 20, [["a", 8], ["b", 2]]],
    ["b", 20, [["a", 5], ["b", 5]]],
  ]);
  const of = (r: ReturnType<typeof agreement>, category: string) => r.categories.find((c) => c.category === category)!;

  test("each category's estimate counts the unchecked items as their judge category's checks split", () => {
    const r = agreement(half.judge, half.human, { name: "kind", grain: "session" });
    close(of(r, "a").estimate, 26);
    close(of(r, "b").estimate, 14);
    for (const c of r.categories) {
      const ci = c.estimateCI!;
      assert.ok(ci.lo <= c.estimate! && c.estimate! <= ci.hi, `${c.category}: ${c.estimate} in ${JSON.stringify(ci)}`);
      assert.ok(ci.hi - ci.lo > 2, `${c.category}: ${JSON.stringify(ci)}`);
      assert.deepEqual([ci.level, ci.iters], [0.95, 2000]);
    }
    // Each judged item is in one category: the estimates add up to the judged items.
    close(r.categories.reduce((sum, c) => sum + c.estimate!, 0), 40);
    // Seeded, as the κ CI is: the scores in another order give the same CIs.
    const again = agreement([...half.judge].reverse(), [...half.human].reverse(), { name: "kind", grain: "session" });
    assert.deepEqual(again.categories.map((c) => c.estimateCI), r.categories.map((c) => c.estimateCI));
    assert.equal(r.unchecked, undefined, "every judge category has checks");
  });

  test("with every judged item checked, the estimates are the person's counts and have no width", () => {
    // Person a 4, b 4, c 2 over 10 sessions, each one checked.
    const { judge, human } = pairs([...times(3, ["a", "a"] as const), ["a", "b"], ...times(3, ["b", "b"] as const), ["b", "c"], ["c", "c"], ["c", "a"]]);
    const r = agreement(judge, human, { name: "kind", grain: "session", minN: 10 });
    assert.deepEqual(
      r.categories.map((c) => [c.category, c.human, c.estimate, c.estimateCI]),
      [
        ["a", 4, 4, { lo: 4, hi: 4, level: 0.95, iters: 0 }],
        ["b", 4, 4, { lo: 4, hi: 4, level: 0.95, iters: 0 }],
        ["c", 2, 2, { lo: 2, hi: 2, level: 0.95, iters: 0 }],
      ],
    );
  });

  test("a judge category with no check is counted as unchecked and left out of the estimates", () => {
    const withC = stratified([
      ["a", 20, [["a", 8], ["b", 2]]],
      ["b", 20, [["a", 5], ["b", 5]]],
      ["c", 7, []],
    ]);
    const r = agreement(withC.judge, withC.human, { name: "kind", grain: "session" });
    assert.equal(r.unchecked, 7);
    close(of(r, "a").estimate, 26);
    close(of(r, "b").estimate, 14);
    // No person put a checked item in c, and c's own 7 are not split anywhere.
    close(of(r, "c").estimate, 0);
    close(r.categories.reduce((sum, c) => sum + c.estimate!, 0), r.judged - r.unchecked!);
    // In --json, where abstained would be, before the verdict fields.
    const keys = Object.keys(r);
    assert.deepEqual(keys.slice(keys.indexOf("confusions"), keys.indexOf("threshold")), ["confusions", "unchecked", "confused"]);
  });

  test("with no compared item there are no estimates", () => {
    const judge = ["s1", "s2", "s3"].map((id) => score("judge", id, "a"));
    const r = agreement(judge, [], { name: "kind", grain: "session" });
    assert.equal(r.n, 0);
    assert.ok(!r.categories.some((c) => "estimate" in c || "estimateCI" in c), JSON.stringify(r.categories));
    assert.ok(!("unchecked" in r), "nothing is compared, so nothing is unchecked either");
  });
});

describe("agreement: people, abstentions and values off the judge's list", () => {
  test("each person's latest label counts once; the most common value wins and a tie is left out", () => {
    assert.deepEqual(humanVote(["a", "b", "a"]), { value: "a" });
    assert.deepEqual(humanVote(["a", "b"]), { none: "tied" });
    assert.deepEqual(humanVote(["abstained", "b"]), { value: "b" });
    assert.deepEqual(humanVote(["abstained", "abstained"]), { none: "humanAbstained" });

    const judge = ["x", "y", "z", "w"].map((id) => score("judge", id, "a"));
    const human = [
      // x: alice first said b, then a; bob says b; carol says a. Latest per person: a, b, a → a.
      score("human", "x", "b", { by: "alice", ts: T0 }),
      score("human", "x", "a", { by: "alice", ts: T0 + 1 }),
      score("human", "x", "b", { by: "bob" }),
      score("human", "x", "a", { by: "carol" }),
      // y: a against b, a tie.
      score("human", "y", "a", { by: "alice" }),
      score("human", "y", "b", { by: "bob" }),
      // z: everyone abstained.
      score("human", "z", "abstained", { by: "alice" }),
      // w: one abstains, one says b: b.
      score("human", "w", "abstained", { by: "alice" }),
      score("human", "w", "b", { by: "dave" }),
    ];
    const r = agreement(judge, human, { name: "kind", grain: "session", minN: 1 });
    assert.equal(r.n, 2);
    assert.equal(r.people, 4);
    assert.deepEqual(r.excluded, { tied: 1, humanAbstained: 1 });
    assert.deepEqual(r.confusions.map((c) => [c.judge, c.human, c.count]), [["a", "b", 1]]);
  });

  test("items the judge abstained on, or did not label, are counted apart", () => {
    const judge = [score("judge", "s1", "a"), score("judge", "s2", "b"), score("judge", "s3", "abstained"), score("judge", "s4", "abstained")];
    const human = [score("human", "s1", "a"), score("human", "s2", "b"), score("human", "s3", "a"), score("human", "s9", "b")];
    const r = agreement(judge, human, { name: "kind", grain: "session", minN: 1 });
    assert.equal(r.judged, 4);
    assert.equal(r.abstained, 2);
    assert.equal(r.n, 2);
    assert.deepEqual(r.excluded, { noJudge: 1, judgeAbstained: 1 });
    assert.ok(!r.categories.some((c) => c.category === "abstained"));
    // A later judge label replaces the earlier one.
    const relabelled = agreement([...judge, score("judge", "s3", "a", { ts: T0 + 5 })], human, { name: "kind", grain: "session", minN: 1 });
    assert.deepEqual([relabelled.n, relabelled.abstained, relabelled.excluded], [3, 1, { noJudge: 1 }]);
  });

  test("a value people gave that the judge never gave is a category of its own, counted as outside", () => {
    const { judge, human } = pairs([["a", "a"], ["a", "d"], ["b", "b"], ["b", "d"]]);
    const r = agreement(judge, human, { name: "kind", grain: "session", minN: 1 });
    assert.deepEqual(r.outside, [{ value: "d", count: 2 }]);
    const d = r.categories.find((c) => c.category === "d")!;
    // Every judged session is checked, so its estimate is the person's count, exactly.
    assert.deepEqual(d, { category: "d", judged: 0, judge: 0, human: 2, both: 0, recall: 0, estimate: 2, estimateCI: { lo: 2, hi: 2, level: 0.95, iters: 0 } });
    assert.equal(r.categories.at(-1)!.category, "d", "after the judge's categories");
    close(r.agreement, 0.5);
  });

  test("labels outside the score config's categories are listed with their counts; kappa is unchanged", () => {
    // The config dropped flaky and slow. People gave flaky 3 times and slow once; the judge gave flaky twice.
    const { judge, human } = pairs([...times(3, ["a", "a"] as const), ...times(2, ["a", "flaky"] as const), ["flaky", "flaky"], ...times(3, ["b", "b"] as const), ["flaky", "b"], ["a", "slow"]]);
    const plain = agreement(judge, human, { name: "kind", grain: "session", minN: 1 });
    const r = agreement(judge, human, { name: "kind", grain: "session", minN: 1, categories: ["a", "b", "other"] });
    assert.deepEqual(r.offConfig, [
      { value: "flaky", human: 3, judge: 2 },
      { value: "slow", human: 1, judge: 0 },
    ]);
    const added = r.reasons.slice(plain.reasons.length);
    assert.deepEqual(r.reasons.slice(0, plain.reasons.length), plain.reasons);
    assert.deepEqual(added, ["5 compared sessions have labels outside the categories of the score config kind: flaky (3 from people, 2 from the judge), slow (1 from people); relabel them, or add the categories back to the config"]);
    // Nothing else moves: the same κ, CI, categories and verdict.
    const { offConfig: _o, reasons: _r, ...rest } = r;
    const { reasons: _p, ...same } = plain;
    assert.deepEqual(rest, same);
    assert.deepEqual(Object.keys(r).slice(-5), ["offConfig", "threshold", "minN", "verdict", "reasons"]);
    // A config with every value: no field and no reason.
    const all = agreement(judge, human, { name: "kind", grain: "session", minN: 1, categories: ["a", "b", "flaky", "slow"] });
    assert.deepEqual(["offConfig" in all, all.reasons], [false, plain.reasons]);
    // One label: the reason says so.
    const one = pairs([["a", "a"], ["b", "b"], ["a", "gone"]]);
    assert.match(agreement(one.judge, one.human, { name: "kind", grain: "session", minN: 1, categories: ["a", "b"] }).reasons.at(-1)!, /^1 compared session has a label outside the categories of the score config kind: gone \(1 from people\); relabel it, or add the category back/);
  });

  test("the --json shape: optional fields are absent when empty", () => {
    const { judge, human } = pairs([...times(12, ["a", "a"] as const), ...times(8, ["b", "b"] as const), ["a", "b"]]);
    const r = agreement(judge, human, { name: "kind", grain: "session" });
    assert.deepEqual(Object.keys(r), ["name", "grain", "judged", "n", "people", "agreement", "kappa", "kappaCI", "categories", "confusions", "threshold", "minN", "verdict", "reasons"]);
    assert.deepEqual(Object.keys(r.categories[0]!), ["category", "judged", "judge", "human", "both", "precision", "recall", "estimate", "estimateCI"]);
    assert.deepEqual(Object.keys(r.confusions[0]!), ["judge", "human", "count", "examples"]);
    assert.deepEqual(Object.keys(r.kappaCI!), ["lo", "hi", "level", "iters"]);
    assert.deepEqual([r.threshold, r.minN], [0.6, 20]);
    assert.equal(JSON.parse(JSON.stringify(r)).kappa, r.kappa);
  });
});

describe("agreement: judge versions", () => {
  /** The judge's labels from `list`, stored by one run: each with the version and time given. */
  const run = (list: readonly (readonly [string, string])[], from: number, judgeVersion: string | undefined, ts: number) => {
    const { judge, human } = pairs(list, from);
    return { judge: judge.map((s) => (judgeVersion === undefined ? { ...s, ts } : { ...s, judgeVersion, ts })), human };
  };
  // The older run disagrees with the person on every session (κ = −1); the newest agrees on 23 of
  // 24: judge a 13, b 11, person a 12, b 12, p_o = 23/24, p_e = 1/2, κ = 11/12.
  const older = run([...times(12, ["a", "b"] as const), ...times(12, ["b", "a"] as const)], 0, "label:kind@old", T0);
  const newer = run([...times(12, ["a", "a"] as const), ...times(11, ["b", "b"] as const), ["a", "b"]], 24, "label:kind@new", T0 + 60_000);
  const judge = [...older.judge, ...newer.judge];
  const human = [...older.human, ...newer.human];

  test("labels from two runs: a warning naming each version, and a verdict on the newest run's only", () => {
    const r = agreement(judge, human, { name: "kind", grain: "session" });
    assert.deepEqual(r.versions, [
      { version: "label:kind@old", judged: 24 },
      { version: "label:kind@new", judged: 24, newest: true },
    ]);
    assert.equal(r.judged, 24, "the newest run's labels only");
    assert.equal(r.n, 24);
    close(r.kappa, 11 / 12);
    assert.equal(r.verdict, "trusted", "pooled, the two runs agree on 23 of 48 and κ is near 0");
    assert.deepEqual(r.excluded, { olderVersion: 24 });
    assert.ok(r.reasons.some((x) => x.includes("mix 2 versions") && x.includes("label:kind@new") && x.includes("24 sessions with an older label")), r.reasons.join("; "));
    // The JSON keeps every field it had, in its order, and adds versions after them.
    assert.deepEqual(Object.keys(r).slice(-5), ["threshold", "minN", "verdict", "reasons", "versions"]);
  });

  test("--by version: a report for each version, oldest first", () => {
    const r = agreement(judge, human, { name: "kind", grain: "session", by: "version" });
    assert.equal(r.by, "version");
    assert.deepEqual(
      r.groups!.map((g) => [g.version, g.judged, g.n, g.verdict]),
      [
        ["label:kind@old", 24, 24, "not-trusted"],
        ["label:kind@new", 24, 24, "trusted"],
      ],
    );
    close(r.groups![0]!.kappa, -1);
    close(r.groups![1]!.kappa, 11 / 12);
    // A person's labels on the other version's sessions are not this version's to compare.
    assert.equal(r.groups![0]!.excluded, undefined);
    assert.equal(r.verdict, "trusted", "the verdict is still the newest run's");
  });

  test("--by month: a report for each UTC month of the judge's label time", () => {
    const nov = run(times(20, ["a", "a"] as const), 0, "label:kind@x", Date.parse("2026-11-30T23:59:00Z"));
    const dec = run(times(20, ["a", "b"] as const), 20, "label:kind@x", Date.parse("2026-12-01T00:01:00Z"));
    const r = agreement([...nov.judge, ...dec.judge], [...nov.human, ...dec.human], { name: "kind", grain: "session", by: "month" });
    assert.equal(r.versions, undefined, "one version");
    assert.deepEqual(
      r.groups!.map((g) => [g.month, g.judged, g.n, g.agreement]),
      [
        ["2026-11", 20, 20, 1],
        ["2026-12", 20, 20, 0],
      ],
    );
    assert.equal(r.n, 40);
  });

  test("a cascade's two versions share the run's time: one run, no warning", () => {
    const first = run(times(15, ["a", "a"] as const), 0, "label:kind@first", T0);
    const strong = run(times(10, ["b", "b"] as const), 15, "label:kind@strong", T0);
    const r = agreement([...first.judge, ...strong.judge], [...first.human, ...strong.human], { name: "kind", grain: "session" });
    assert.equal(r.versions, undefined);
    assert.deepEqual([r.judged, r.n, r.excluded], [25, 25, undefined]);
    assert.ok(!r.reasons.some((x) => x.includes("versions")));
  });

  test("labels with no version are a version of their own, and a newer run of them wins", () => {
    const plain = run(times(4, ["a", "a"] as const), 0, undefined, T0);
    const labelled = run(times(3, ["b", "b"] as const), 4, "label:kind@v", T0 + 1);
    const r = agreement([...plain.judge, ...labelled.judge], [...plain.human, ...labelled.human], { name: "kind", grain: "session", minN: 1, by: "version" });
    assert.deepEqual(r.versions, [
      { version: null, judged: 4 },
      { version: "label:kind@v", judged: 3, newest: true },
    ]);
    assert.deepEqual(
      r.groups!.map((g) => [g.version, g.judged]),
      [
        [null, 4],
        ["label:kind@v", 3],
      ],
    );
    const flipped = agreement([...plain.judge.map((s) => ({ ...s, ts: T0 + 2 })), ...labelled.judge], [...plain.human, ...labelled.human], { name: "kind", grain: "session", minN: 1 });
    assert.deepEqual(
      flipped.versions!.map((v) => [v.version, v.newest]),
      [
        ["label:kind@v", undefined],
        [null, true],
      ],
    );
    assert.equal(flipped.judged, 4);
  });
});

describe("readLabels on SQLite and memory", () => {
  const stores = [
    ["sqlite", () => SqliteIndexStore.open(":memory:")],
    ["memory", async () => new MemoryIndexStore()],
  ] as const;
  const ev = (sessionId: string, n: number): AgentEvent => ({ id: `${sessionId}-e${n}`, v: 0, sessionId, ts: T0 + n, agent: "claude-code", kind: "user.message", payload: { text: `prompt ${n}` } });
  const add = (index: IndexStore, source: "judge" | "human", target: string, value: string, by = source === "judge" ? "judge" : "alice") =>
    addScore(index, { ...(target.startsWith("event:") ? { target: "event", targetId: target.slice(6) } : { target: "session", targetId: target }), name: "kind", dataType: "categorical", value, source }, { by, source, now: T0 });

  for (const [kind, open] of stores) {
    test(`${kind}: sessions by default, turns when only turns have judge labels, and --where scope`, async () => {
      const index: IndexStore = await open();
      try {
        for (const id of ["s1", "s2", "s3"]) await index.upsertSession(session(id));
        await index.putEvents([ev("s1", 1), ev("s1", 2), ev("s2", 1)]);
        await add(index, "judge", "s1", "a");
        await add(index, "judge", "s2", "b");
        await add(index, "human", "s1", "a");
        await add(index, "human", "s2", "a", "bob");
        await add(index, "judge", "event:s1-e1", "a");
        await add(index, "judge", "event:s1-e2", "b");
        await add(index, "human", "event:s1-e2", "b");
        // A human label of another name is never read.
        await addScore(index, { target: "session", targetId: "s3", name: "other", dataType: "categorical", value: "a", source: "human" }, { by: "alice", source: "human", now: T0 });

        const bySession = await readLabels(index, { name: "kind" });
        assert.equal(bySession.grain, "session", "both grains: sessions first");
        assert.deepEqual(bySession.judge.map((s) => s.targetId).sort(), ["s1", "s2"]);
        assert.deepEqual(bySession.human.map((s) => [s.targetId, s.by]).sort(), [["s1", "alice"], ["s2", "bob"]]);
        assert.equal(bySession.otherGrain, 2);

        const byTurn = await readLabels(index, { name: "kind", grain: "turn" });
        assert.deepEqual(byTurn.judge.map((s) => [s.targetId, s.sessionId]).sort(), [["s1-e1", "s1"], ["s1-e2", "s1"]]);
        assert.deepEqual(byTurn.human.map((s) => s.targetId), ["s1-e2"]);
        const turns = agreement(byTurn.judge, byTurn.human, { name: "kind", grain: "turn", minN: 1 });
        assert.deepEqual([turns.n, turns.judged, turns.agreement], [1, 2, 1]);

        const scoped = await readLabels(index, { name: "kind", sessions: new Set(["s2"]) });
        assert.deepEqual([scoped.judge.map((s) => s.targetId), scoped.human.map((s) => s.targetId), scoped.otherGrain], [["s2"], ["s2"], 0]);

        // With judge labels on turns only, the grain follows them.
        await addScore(index, { target: "event", targetId: "s2-e1", name: "steps", dataType: "categorical", value: "a", source: "judge" }, { by: "judge", source: "judge", now: T0 });
        const onlyTurns = await readLabels(index, { name: "steps" });
        assert.deepEqual([onlyTurns.grain, onlyTurns.judge.length, onlyTurns.otherGrain], ["turn", 1, 0]);
      } finally {
        await index.close();
      }
    });
  }
});
