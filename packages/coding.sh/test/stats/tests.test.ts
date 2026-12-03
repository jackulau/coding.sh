import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clusterSignFlip, hardRegressions, mulberry32, nonInferiority, nonInferiorityTasksNeeded, pairedLcb, pairedPermutation } from "../../src/stats/index.ts";

describe("pairedPermutation", () => {
  it("matches hand counts: [1,1,1,1,1] is 2/32 two-sided and 1/32 greater", () => {
    const two = pairedPermutation([1, 1, 1, 1, 1]);
    assert.equal(two.p, 2 / 32);
    assert.equal(two.method, "exact");
    assert.equal(two.n, 5);
    assert.equal(two.observed, 1);
    assert.equal(pairedPermutation([1, 1, 1, 1, 1], { alternative: "greater" }).p, 1 / 32);
    assert.equal(pairedPermutation([1, 1, 1, 1, 1], { alternative: "less" }).p, 1);
  });

  it("is 1 for all zeros, for a symmetric set and for no pairs", () => {
    assert.equal(pairedPermutation([0, 0, 0, 0]).p, 1);
    assert.equal(pairedPermutation([1, -1, 2, -2]).p, 1);
    const empty = pairedPermutation([]);
    assert.equal(empty.p, 1);
    assert.equal(empty.n, 0);
  });

  // Reference: scipy 1.18.1, scipy.stats.permutation_test((d, zeros), mean(x - y),
  // permutation_type="samples", n_resamples=np.inf, alternative=…), computed once on 2026-11-07.
  const SCIPY: { d: number[]; two: number; greater: number; less: number }[] = [
    { d: [1, -1, 2, -2], two: 1, greater: 0.625, less: 0.625 },
    { d: [0.5, -0.25, 1, 0.75, 0, 0.5, -0.5, 1, 0.25, 0.333], two: 0.06640625, greater: 0.033203125, less: 0.98046875 },
    { d: [-0.012, -0.004, 0.001, -0.02, -0.007, 0.003, -0.015, -0.009], two: 0.0390625, greater: 0.98828125, less: 0.01953125 },
  ];
  for (const ref of SCIPY) {
    it(`matches scipy on [${ref.d.join(", ")}]`, () => {
      assert.equal(pairedPermutation(ref.d).p, ref.two);
      assert.equal(pairedPermutation(ref.d, { alternative: "greater" }).p, ref.greater);
      assert.equal(pairedPermutation(ref.d, { alternative: "less" }).p, ref.less);
    });
  }

  it("does not depend on the order of the pairs", () => {
    const d = [0.5, -0.25, 1, 0.75, 0, 0.5, -0.5, 1, 0.25, 0.333];
    const rand = mulberry32(3);
    const shuffled = [...d].sort(() => rand() - 0.5);
    assert.equal(pairedPermutation(shuffled).p, pairedPermutation(d).p);
  });

  it("Monte Carlo above exactMaxN is reproducible and within 0.01 of the exact p (n = 25)", () => {
    const rand = mulberry32(11);
    const d = Array.from({ length: 25 }, () => Math.round((rand() - 0.4) * 8) / 4);
    const exact = pairedPermutation(d, { exactMaxN: 25 });
    assert.equal(exact.method, "exact");
    const mc = pairedPermutation(d, { seed: 7 });
    assert.equal(mc.method, "monte-carlo");
    assert.equal(mc.iters, 20_000);
    assert.deepEqual(pairedPermutation(d, { seed: 7 }), mc);
    assert.ok(Math.abs(mc.p - exact.p) < 0.01, `MC ${mc.p} vs exact ${exact.p}`);
    assert.ok(mc.p > 0);
  });

  it("enumerates 2^20 sign flips in under a second", () => {
    const d = Array.from({ length: 20 }, (_, i) => ((i % 5) - 1.5) / 3);
    const t0 = performance.now();
    const r = pairedPermutation(d);
    assert.equal(r.method, "exact");
    assert.ok(performance.now() - t0 < 1000, `took ${performance.now() - t0} ms`);
  });

  it("rejects non-finite differences", () => {
    assert.throws(() => pairedPermutation([1, NaN]), RangeError);
  });
});

describe("nonInferiority", () => {
  const L05 = Math.log(2 / 0.05);

  it("is the empirical-Bernstein bound at L = ln(2/α), and p < α exactly when it clears −δ", () => {
    const rand = mulberry32(9);
    for (let r = 0; r < 40; r++) {
      const d = Array.from({ length: 5 + Math.floor(rand() * 200) }, (): number => (rand() < 0.15 ? -1 : rand() < 0.2 ? 1 : rand() < 0.3 ? 0.5 : 0));
      const delta = [0.02, 0.1, 0.3][r % 3]!;
      const res = nonInferiority(d, delta);
      assert.equal(res.lower, Math.max(-1, pairedLcb(d, L05)));
      assert.ok(res.lower <= res.mean);
      assert.equal(res.nonInferior, res.lower > -delta);
      assert.equal(res.p < 0.05, res.nonInferior, `n ${d.length} δ ${delta}: p ${res.p}, lower ${res.lower}`);
    }
  });

  it("ties prove nothing on a few tasks: no hold within 2 pts until 411 tied tasks", () => {
    for (const n of [3, 6, 12, 24, 100]) {
      const r = nonInferiority(new Array(n).fill(0), 0.02);
      assert.equal(r.nonInferior, false, `${n} ties`);
      assert.ok(r.p > 0.05);
    }
    assert.equal(nonInferiorityTasksNeeded(0.02), 411);
    assert.equal(nonInferiorityTasksNeeded(0.05), 165);
    assert.equal(nonInferiorityTasksNeeded(0.05, 0.025), 195);
    assert.equal(nonInferiority(new Array(410).fill(0), 0.02).nonInferior, false);
    assert.equal(nonInferiority(new Array(411).fill(0), 0.02).nonInferior, true);
    assert.equal(nonInferiorityTasksNeeded(0), Infinity);
    assert.equal(nonInferiorityTasksNeeded(1e-9), Infinity);
  });

  it("a tie-heavy candidate exactly δ worse is held at most α of the time", () => {
    // Most pairs tie and one in five drops a whole point: mean −0.2 = −δ. A
    // sign-flip on d + δ turned each tie into +δ and held whenever all 12
    // pairs tied (0.8¹² = 6.9% of runs) and more.
    const rand = mulberry32(77);
    for (const n of [12, 60, 200]) {
      let held = 0;
      const reps = 2000;
      for (let r = 0; r < reps; r++) {
        const d = Array.from({ length: n }, () => (rand() < 0.2 ? -1 : 0));
        if (nonInferiority(d, 0.2).nonInferior) held++;
      }
      assert.ok(held / reps <= 0.05, `n ${n}: held ${held / reps}`);
    }
  });

  it("a mean of −0.1 with a small spread is not non-inferior at δ 0.05; a clear hold is", () => {
    const rand = mulberry32(5);
    const d = Array.from({ length: 80 }, () => -0.1 + (rand() - 0.5) * 0.04);
    const r = nonInferiority(d, 0.05);
    assert.ok(r.lower < -0.05, String(r.lower));
    assert.equal(r.nonInferior, false);
    assert.equal(r.p, 1);
    const up = nonInferiority(Array.from({ length: 100 }, () => 0.3 + (rand() - 0.5) * 0.1), 0.05);
    assert.equal(up.nonInferior, true);
    assert.ok(up.p < 0.001, String(up.p));
  });

  it("no pairs: not non-inferior, lower NaN", () => {
    const r = nonInferiority([], 0.05);
    assert.equal(r.nonInferior, false);
    assert.ok(Number.isNaN(r.lower));
    assert.equal(r.p, 1);
  });

  it("rejects a negative margin and differences outside [−1, 1]", () => {
    assert.throws(() => nonInferiority([0], -0.1), RangeError);
    assert.throws(() => nonInferiority([0, 1.5], 0.1), RangeError);
    assert.throws(() => nonInferiority([NaN], 0.1), RangeError);
    assert.throws(() => nonInferiority([0, 0], 0.1, { clusterIds: ["a"] }), RangeError);
  });

  it("clusters: one unit per cluster, a cluster of one pair each is the plain bound", () => {
    const d = [0.5, 0.5, -0.5, -0.5, 0, 0];
    assert.deepEqual(nonInferiority(d, 0.2, { clusterIds: ["a", "b", "c", "d", "e", "f"] }), nonInferiority(d, 0.2));
    const r = nonInferiority(Array(10).fill(0), 0.05, { clusterIds: ["a", "a", "a", "a", "b", "b", "b", "c", "c", "c"] });
    assert.equal(r.units, 3);
    assert.equal(r.n, 10);
    assert.equal(r.nonInferior, false);
    // Units are cluster sums over the largest size (4), scaled back by 3·4/10.
    const c = nonInferiority([0.5, 0.5, 0.5, 0.5, 0, 0, 0, 1, 1, 1], 0.5, { clusterIds: ["a", "a", "a", "a", "b", "b", "b", "c", "c", "c"] });
    assert.equal(c.lower, Math.max(-1, 1.2 * pairedLcb([0.5, 0, 0.75], L05)));
    assert.equal(c.mean, 0.5);
  });
});

describe("clusterSignFlip", () => {
  it("is pairedPermutation on the shifted differences, or on the clusters' shifted sums", () => {
    const d = [0.5, -0.2, 0.1, 0.3, -0.4];
    assert.equal(clusterSignFlip(d, { alternative: "greater" }).p, pairedPermutation(d, { alternative: "greater" }).p);
    assert.equal(clusterSignFlip(d, { shift: 0.1 }).p, pairedPermutation(d.map((x) => x + 0.1)).p);
    const r = clusterSignFlip(d, { clusterIds: ["a", "a", "b", "b", "c"], shift: 0.1, alternative: "less" });
    assert.equal(r.units, 3);
    assert.equal(r.p, pairedPermutation([0.5, 0.6, -0.3], { alternative: "less" }).p);
    assert.equal(r.method, "exact");
  });

  it("3 units that all improve: one-sided 1/8, two-sided 1/4", () => {
    assert.equal(clusterSignFlip([1, 1, 1], { alternative: "greater" }).p, 0.125);
    assert.equal(clusterSignFlip([1, 1, 1]).p, 0.25);
    assert.throws(() => clusterSignFlip([1], { clusterIds: [] }), RangeError);
  });
});

describe("hardRegressions", () => {
  it("flags pass^k cases the candidate now mostly fails, not cases the baseline only sometimes passed", () => {
    const base = new Map([
      ["a", [true, true, true]],
      ["b", [true, false, true]],
      ["c", [true, true, true]],
      ["d", [true, true, true]],
    ]);
    const cand = new Map([
      ["a", [false, false, true]],
      ["b", [false, false, false]],
      ["c", [true, false, true]],
    ]);
    assert.deepEqual(hardRegressions(base, cand), ["a"]);
    assert.deepEqual(hardRegressions(base, cand, 2 / 3), ["a", "c"]);
  });
});
