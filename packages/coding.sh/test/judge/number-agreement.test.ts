// judge agreement on a number field: the judge's numbers against people's, by the difference on
// each item. The expected values are worked out by hand in the comments.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Score, ScoreConfig } from "../../src/core/types.ts";
import { defaultTolerance, FURTHEST, isNumberField, numberAgreement, numberPairs } from "../../src/judge/number-agreement.ts";

const T0 = Date.UTC(2026, 0, 1);
let seq = 0;
function score(source: "judge" | "human", targetId: string, value: number | string, o: { by?: string; ts?: number; id?: string } = {}): Score {
  return {
    id: o.id ?? `id${String(++seq).padStart(4, "0")}`,
    target: "session",
    targetId,
    sessionId: targetId,
    name: "files",
    dataType: typeof value === "number" ? "numeric" : "categorical",
    value,
    source,
    by: o.by ?? (source === "judge" ? "judge" : "alice"),
    ts: o.ts ?? T0,
  } as Score;
}

/** One judge and one person's number on each of s01, s02, ... */
function pairs(list: readonly (readonly [number, number])[]): { judge: Score[]; human: Score[] } {
  const judge: Score[] = [];
  const human: Score[] = [];
  list.forEach(([j, h], i) => {
    const id = `s${String(i + 1).padStart(2, "0")}`;
    judge.push(score("judge", id, j));
    human.push(score("human", id, h));
  });
  return { judge, human };
}

const opts = { name: "files", grain: "session" as const };

describe("numberAgreement", () => {
  test("gives n, the mean absolute and signed differences and the share within the tolerance", () => {
    // Differences judge - person: 1, 0, -2, 0. Mean absolute 3/4, mean signed -1/4; within 1: three of four.
    const { judge, human } = pairs([
      [5, 4],
      [3, 3],
      [10, 12],
      [7, 7],
    ]);
    judge.push(score("judge", "s05", 9)); // judged, with no person's number
    const r = numberAgreement(judge, human, { ...opts, tolerance: 1 });
    assert.equal(r.kind, "number");
    assert.equal(r.judged, 5);
    assert.equal(r.n, 4);
    assert.equal(r.unchecked, 1);
    assert.equal(r.people, 1);
    assert.equal(r.meanAbsDiff, 0.75);
    assert.equal(r.meanDiff, -0.25);
    assert.equal(r.tolerance, 1);
    assert.equal(r.within, 0.75);
    assert.equal(r.verdict, "too-few");
    assert.match(r.reasons[0]!, /only 4 sessions have a number from the judge and from a person \(need 20\)/);
    const ci = r.meanAbsDiffCI!;
    assert.equal(ci.level, 0.95);
    assert.equal(ci.iters, 2000);
    assert.ok(ci.lo <= 0.75 && 0.75 <= ci.hi && ci.lo >= 0 && ci.hi <= 2, `CI ${ci.lo} to ${ci.hi}`);
  });

  test("the judge's newest number counts, whoever wrote it", () => {
    // s01: the judge wrote 2, then another tool wrote 6 later; the person says 5. Diff 1, not -3.
    const judge = [score("judge", "s01", 2, { ts: T0 }), score("judge", "s01", 6, { ts: T0 + 1000, by: "other-tool" })];
    const human = [score("human", "s01", 5)];
    const r = numberAgreement(judge, human, opts);
    assert.equal(r.judged, 1);
    assert.equal(r.meanDiff, 1);
    assert.equal(r.meanAbsDiff, 1);
    // At the same time the larger id wins.
    const tied = [score("judge", "s01", 6, { id: "b" }), score("judge", "s01", 2, { id: "a" })];
    assert.equal(numberAgreement(tied, human, opts).meanDiff, 1);
  });

  test("each person's newest number counts, and two people on one item count as their mean", () => {
    // s01: the judge says 6; alice said 2, then 4; bob says 8. People: (4 + 8) / 2 = 6, so diff 0.
    const judge = [score("judge", "s01", 6)];
    const human = [score("human", "s01", 2, { ts: T0, by: "alice" }), score("human", "s01", 4, { ts: T0 + 1000, by: "alice" }), score("human", "s01", 8, { by: "bob" })];
    const r = numberAgreement(judge, human, opts);
    assert.equal(r.n, 1);
    assert.equal(r.people, 2);
    assert.equal(r.meanDiff, 0);
    assert.deepEqual(numberPairs(judge, human), [{ targetId: "s01", sessionId: "s01", judge: 6, people: 6, diff: 0, by: ["alice", "bob"] }]);
  });

  test("scores that are not numbers are left out", () => {
    const judge = [score("judge", "s01", 3), score("judge", "s02", "three")];
    const human = [score("human", "s01", "three"), score("human", "s02", 3)];
    const r = numberAgreement(judge, human, opts);
    assert.equal(r.judged, 1);
    assert.equal(r.n, 0);
    assert.equal(r.meanAbsDiff, undefined);
    assert.equal(r.meanAbsDiffCI, undefined);
    assert.equal(r.within, undefined);
    assert.match(r.reasons[0]!, /^no sessions have a number/);
  });

  test("close when the CI's upper bound is at or below the tolerance, not close above it, no verdict without one", () => {
    // 20 items, each 0.5 apart: every resample's mean is 0.5.
    const { judge, human } = pairs(Array.from({ length: 20 }, (_, i) => [i + 0.5, i] as const));
    const close = numberAgreement(judge, human, { ...opts, tolerance: 0.5 });
    assert.deepEqual(close.meanAbsDiffCI, { lo: 0.5, hi: 0.5, level: 0.95, iters: 2000 });
    assert.equal(close.verdict, "close");
    assert.equal(close.within, 1);
    assert.deepEqual(close.reasons, []);
    const not = numberAgreement(judge, human, { ...opts, tolerance: 0.4 });
    assert.equal(not.verdict, "not-close");
    assert.equal(not.within, 0);
    assert.match(not.reasons[0]!, /CI reaches 0.5, above the tolerance 0.4/);
    const none = numberAgreement(judge, human, opts);
    assert.equal(none.verdict, undefined);
    assert.equal(none.tolerance, undefined);
    assert.equal(none.within, undefined);
    assert.match(none.reasons[0]!, /no tolerance/);
    // --min-n lowers the bar for too-few.
    assert.equal(numberAgreement(judge.slice(0, 5), human.slice(0, 5), { ...opts, tolerance: 1, minN: 5 }).verdict, "close");
  });

  test("furthest: the largest |judge - people| first, ties by target id, at most FURTHEST, none with no difference", () => {
    // Differences: s01 -1, s02 3, s03 0, s04 -3, s05 1, s06 0.5.
    const { judge, human } = pairs([
      [2, 3],
      [7, 4],
      [5, 5],
      [1, 4],
      [6, 5],
      [3.5, 3],
    ]);
    const r = numberAgreement(judge, human, opts);
    assert.equal(r.verdict, "too-few");
    assert.deepEqual(r.furthest, [
      { targetId: "s02", sessionId: "s02", judge: 7, people: 4, diff: 3 },
      { targetId: "s04", sessionId: "s04", judge: 1, people: 4, diff: -3 },
      { targetId: "s01", sessionId: "s01", judge: 2, people: 3, diff: -1 },
      { targetId: "s05", sessionId: "s05", judge: 6, people: 5, diff: 1 },
      { targetId: "s06", sessionId: "s06", judge: 3.5, people: 3, diff: 0.5 },
    ]);
    // A turn's score names its session; one with no session id leaves it out.
    const turn = (source: "judge" | "human", targetId: string, value: number, sessionId?: string): Score => ({ ...score(source, targetId, value), target: "event", sessionId }) as Score;
    const turns = numberAgreement([turn("judge", "e1", 4, "sA"), turn("judge", "e2", 1)], [turn("human", "e1", 2, "sA"), turn("human", "e2", 2)], { ...opts, grain: "turn" });
    assert.deepEqual(turns.furthest, [
      { targetId: "e1", sessionId: "sA", judge: 4, people: 2, diff: 2 },
      { targetId: "e2", judge: 1, people: 2, diff: -1 },
    ]);
    // 25 items, each off by its number: the FURTHEST largest, s25 first. A rounding residue such as
    // 0.7 - 0.4 - 0.3 is no difference.
    const many = pairs(Array.from({ length: 25 }, (_, i) => [i + 1, 0] as const));
    const top = numberAgreement(many.judge, many.human, { ...opts, tolerance: 1 }).furthest!;
    assert.equal(top.length, FURTHEST);
    assert.deepEqual([top[0]!.targetId, top.at(-1)!.targetId], ["s25", "s06"]);
    const residue = pairs([[0.7 - 0.4, 0.3]]);
    assert.notEqual(residue.judge[0]!.value, 0.3);
    assert.equal(numberAgreement(residue.judge, residue.human, opts).furthest, undefined);
  });

  test("furthest is absent when no item was compared, and when the verdict is close", () => {
    const { judge, human } = pairs(Array.from({ length: 20 }, (_, i) => [i + 0.5, i] as const));
    const close = numberAgreement(judge, human, { ...opts, tolerance: 0.5 });
    assert.equal(close.verdict, "close");
    assert.equal(close.furthest, undefined);
    assert.equal("furthest" in close, false);
    const not = numberAgreement(judge, human, { ...opts, tolerance: 0.4 });
    assert.equal(not.verdict, "not-close");
    assert.equal(not.furthest?.length, FURTHEST);
    assert.equal(numberAgreement(judge, human, opts).furthest?.length, FURTHEST);
    const none = numberAgreement(judge, [], { ...opts, tolerance: 0.5 });
    assert.equal(none.n, 0);
    assert.equal("furthest" in none, false);
  });

  test("the CI is seeded: the same scores give the same interval", () => {
    const { judge, human } = pairs(Array.from({ length: 25 }, (_, i) => [i % 7, (i * 3) % 7] as const));
    const a = numberAgreement(judge, human, { ...opts, tolerance: 1 });
    const b = numberAgreement([...judge].reverse(), [...human].reverse(), { ...opts, tolerance: 1 });
    assert.deepEqual(a.meanAbsDiffCI, b.meanAbsDiffCI);
    assert.ok(a.meanAbsDiffCI!.lo < a.meanAbsDiff! && a.meanAbsDiff! < a.meanAbsDiffCI!.hi);
  });
});

describe("number fields", () => {
  const config = (o: Partial<ScoreConfig>): ScoreConfig => ({ id: "c1", name: "files", dataType: "numeric", createdAt: T0, ...o }) as ScoreConfig;

  test("the default tolerance is 10% of a numeric score config's range", () => {
    assert.equal(defaultTolerance(config({ min: 0, max: 10 })), 1);
    assert.equal(defaultTolerance(config({ min: 1, max: 5 })), 0.4);
    assert.equal(defaultTolerance(config({ min: 0 })), undefined);
    assert.equal(defaultTolerance(config({ dataType: "categorical", categories: ["a", "b"] })), undefined);
    assert.equal(defaultTolerance(undefined), undefined);
  });

  test("a field is a number field when its config is numeric, or every value is a number", () => {
    const nums = [score("judge", "s01", 3)];
    const words = [score("human", "s01", "three")];
    assert.equal(isNumberField(config({}), words, words), true);
    assert.equal(isNumberField(undefined, nums, nums), true);
    assert.equal(isNumberField(undefined, nums, []), true);
    assert.equal(isNumberField(undefined, nums, words), false);
    assert.equal(isNumberField(undefined, [], []), false);
  });
});
