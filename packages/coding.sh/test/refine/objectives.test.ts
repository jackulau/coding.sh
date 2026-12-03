// Multi-objective acceptance for `refine run --suite` (src/refine/objectives.ts):
// keep on quality, keep on efficiency with quality held, and never keep a
// cheaper or faster candidate whose pass rate fell beyond the margin.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { climbFront, climbPlateau, DEFAULT_MAX_COST_RISE, frontKey, judgeObjectives, parseObjectives, parseRise, parseShare, taskGains, type ClimbRound, type RunPoint, type TaskPair } from "../../src/refine/objectives.ts";
import { keepRate } from "./_efficiency-sim.ts";

/** k runs of one arm: `passes` of them pass, each with this cost and wall time. */
const runs = (k: number, passes: number, m: Omit<RunPoint, "pass"> = {}): RunPoint[] => Array.from({ length: k }, (_, i) => ({ pass: i < passes, ...m }));

/** n tasks, both arms 3 runs. */
function suite(n: number, base: (i: number) => RunPoint[], cand: (i: number) => RunPoint[]): TaskPair[] {
  return Array.from({ length: n }, (_, i) => ({ task: `t${i}`, base: base(i), cand: cand(i) }));
}

const opts = { margin: 0.05, minGain: 0.1, seed: 7 };

describe("judgeObjectives", () => {
  it("keeps a cheaper and faster candidate whose pass rate holds (efficiency branch)", () => {
    // 165 tied tasks: the fewest that show a hold within 5 pts (nonInferiorityTasksNeeded).
    const pairs = suite(165, (i) => runs(3, 3, { cost: 0.1 + i * 0.01, wall: 20_000 }), (i) => runs(3, 3, { cost: (0.1 + i * 0.01) * 0.6, wall: 14_000 }));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["cost", "wall"] });
    assert.equal(d.verdict, "keep");
    assert.equal(d.branch, "efficiency");
    const cost = d.metrics.find((m) => m.objective === "cost")!;
    assert.ok(Math.abs(cost.relative + 0.4) < 1e-9, `relative ${cost.relative}`);
    assert.ok(cost.better && !cost.worse);
    assert.ok(cost.p! < 0.05);
    assert.equal(d.quality.nonInferior, true);
    assert.match(d.reasons[0]!, /^cost \/ run -40%/);
    assert.deepEqual(d.warnings, []);
    // The e-detector's per-task gains are the primary objective's relative cut.
    for (const g of d.gains) assert.ok(Math.abs(g - 0.4) < 1e-9);
    assert.equal(judgeObjectives(pairs.slice(1), { ...opts, objectives: ["cost", "wall"] }).verdict, "inconclusive");
  });

  it("does not hold quality on 6 tied tasks: the one that lost 8 pts may have tied by chance", () => {
    // Each task passes 2 of 2 in both arms, as a candidate that drops one task
    // from 100% to 50% does a quarter of the time. Ties are no evidence of a hold.
    const pairs = suite(6, () => runs(2, 2, { cost: 0.2 }), () => runs(2, 2, { cost: 0.1 }));
    const d = judgeObjectives(pairs, { ...opts, margin: 0.02, objectives: ["cost"] });
    assert.equal(d.quality.nonInferior, false);
    assert.equal(d.verdict, "inconclusive");
    assert.match(d.warnings.join("\n"), /with no change on any task, a hold within 2\.0 pts needs 411 tasks/);
  });

  it("rejects a much cheaper candidate that loses quality beyond the margin", () => {
    // Half the cost, but 4 of 8 tasks go from 3/3 to 2/3: pass rate falls ~17 pts.
    const pairs = suite(8, () => runs(3, 3, { cost: 0.2 }), (i) => runs(3, i < 4 ? 2 : 3, { cost: 0.1 }));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["cost"] });
    assert.equal(d.verdict, "reject");
    assert.equal(d.branch, undefined);
    assert.equal(d.quality.nonInferior, false);
    assert.ok(d.metrics[0]!.better, "the cost cut itself is significant");
    assert.match(d.reasons[0]!, /^quality fell/);
    assert.match(d.reasons[1]!, /but a gain that costs quality is not kept/);
    // The gains are capped by the pass-rate drop, so the climb does not count it as progress.
    assert.ok(d.gains.slice(0, 4).every((g) => g < 0));
  });

  it("holds a cheaper candidate whose quality is even on average but unproven, and says so", () => {
    // Base 2/3 on every task; candidate 3/3 on half and 1/3 on half: the mean
    // pass-rate difference is 0, but the spread is wide, so the lower bound
    // dips past the margin. The cost cut is real; the hold is a data problem.
    const pairs = suite(8, () => runs(3, 2, { cost: 0.2 }), (i) => runs(3, i < 4 ? 3 : 1, { cost: 0.1 }));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["cost"] });
    assert.equal(d.verdict, "inconclusive");
    assert.equal(d.branch, undefined);
    assert.ok(d.quality.mean >= 0, `mean ${d.quality.mean}`);
    assert.equal(d.quality.nonInferior, false);
    assert.ok(d.metrics[0]!.better, "the cost cut itself is significant");
    assert.deepEqual(d.quality.regressions, []);
    // Not framed as a quality loss: the real reason is the wide interval.
    assert.match(d.reasons[0]!, /^quality not shown to hold/);
    assert.ok(!d.reasons.some((r) => /a gain that costs quality is not kept/.test(r)), "does not claim the gain cost quality");
    assert.match(d.reasons[1]!, /quality interval is too wide to adopt it within the margin at 8 tasks: add tasks or trials/);
    assert.match(d.warnings.join("\n"), /quality lower bound .* below the −5\.0 pt margin.*add tasks or trials/);
  });

  it("rejects on a hard regression even when everything else improves", () => {
    const pairs = suite(8, () => runs(3, 3, { cost: 0.2 }), (i) => runs(3, i === 0 ? 0 : 3, { cost: 0.1 }));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["cost"], margin: 0.5 });
    assert.equal(d.verdict, "reject");
    assert.deepEqual(d.quality.regressions, ["t0"]);
    assert.match(d.reasons[0]!, /hard regression/);
  });

  it("rejects when a listed objective gets significantly worse", () => {
    const pairs = suite(8, () => runs(3, 3, { cost: 0.1, wall: 10_000 }), () => runs(3, 3, { cost: 0.05, wall: 20_000 }));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["cost", "wall"] });
    assert.equal(d.verdict, "reject");
    assert.match(d.reasons[0]!, /^worse on wall time \/ run/);
  });

  it("keeps on quality when the pass rate is significantly better", () => {
    const pairs = suite(8, () => runs(3, 1), () => runs(3, 3));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["pass"] });
    assert.equal(d.verdict, "keep");
    assert.equal(d.branch, "quality");
    assert.ok(d.quality.p < 0.05);
  });

  it("follows the acceptance gate: don't-ship rejects, ship keeps", () => {
    const same = suite(8, () => runs(3, 2), () => runs(3, 2));
    assert.equal(judgeObjectives(same, { ...opts, objectives: ["pass"], gate: "dont-ship" }).verdict, "reject");
    const kept = judgeObjectives(same, { ...opts, objectives: ["pass"], gate: "ship" });
    assert.equal(kept.verdict, "keep");
    assert.equal(kept.branch, "quality");
  });

  it("is inconclusive when quality holds and nothing got cheaper by the minimum gain", () => {
    const pairs = suite(165, () => runs(3, 3, { cost: 0.1 }), () => runs(3, 3, { cost: 0.095 }));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["cost"] });
    assert.equal(d.verdict, "inconclusive");
    assert.match(d.reasons[0]!, /nothing listed got significantly better by 10%/);
  });

  it("warns below 5 tasks, where no one-sided test can reach significance", () => {
    const pairs = suite(4, () => runs(3, 3, { cost: 0.2 }), () => runs(3, 3, { cost: 0.1 }));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["cost"] });
    assert.equal(d.verdict, "inconclusive");
    assert.match(d.warnings[0]!, /^4 paired tasks: below 5/);
    assert.equal(d.metrics[0]!.better, false);
  });

  it("does not decide on a measure most runs did not report", () => {
    const pairs = suite(8, () => runs(3, 3, { wall: 10_000 }), () => runs(3, 3, { wall: 5_000 }));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["cost"] });
    assert.equal(d.verdict, "inconclusive");
    assert.match(d.warnings.join("\n"), /cost \/ run: reported by 0% \/ 0% of runs/);
  });

  it("judges size from the byte counts and keeps a smaller file of equal quality", () => {
    const pairs = suite(165, () => runs(2, 2), () => runs(2, 2));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["size"], size: { base: 4000, cand: 1000 } });
    assert.equal(d.verdict, "keep");
    assert.equal(d.branch, "efficiency");
    assert.equal(d.metrics[0]!.relative, -0.75);
    assert.deepEqual(taskGains(pairs, "size", { base: 4000, cand: 1000 }), Array(165).fill(0.75));
  });

  it("does not keep a smaller file on 2 tied tasks: the bound for 2 values in [−1, 1] is −100 pts", () => {
    const pairs = suite(2, () => runs(1, 1), () => runs(1, 1));
    const d = judgeObjectives(pairs, { ...opts, objectives: ["size"], size: { base: 4000, cand: 1000 } });
    assert.equal(d.quality.lower, -1);
    assert.equal(d.quality.pHold, 1);
    assert.equal(d.quality.nonInferior, false);
    assert.equal(d.verdict, "inconclusive");
    assert.match(d.warnings.join("\n"), /quality lower bound -100\.0 pts is below the −5\.0 pt margin \(with no change on any task, a hold within 5\.0 pts needs 165 tasks\)/);
  });

  // DF-3: a beyond-noise pass-rate gain outranks a cost rise up to --max-cost-rise.
  describe("trading a quality gain against a cost rise", () => {
    /** 8 tasks: the base passes 2 of 3 runs, the candidate `passes` of 3; cost per run scales by `rise`. */
    const trade = (passes: number, rise: number) => suite(8, (i) => runs(3, 2, { cost: 0.01 * (1 + i / 10) }), (i) => runs(3, passes, { cost: 0.01 * (1 + i / 10) * (1 + rise) }));

    it("keeps +33 pts at +20% cost and prints the trade", () => {
      const d = judgeObjectives(trade(3, 0.2), { ...opts, objectives: ["pass", "cost"] });
      assert.equal(d.verdict, "keep", d.reasons.join("\n"));
      assert.equal(d.branch, "quality");
      assert.ok(d.quality.better && d.quality.p < 0.05, "the gain passes the exact permutation test");
      const cost = d.metrics.find((m) => m.objective === "cost")!;
      assert.ok(cost.worse, "the cost rise is itself beyond noise");
      assert.match(d.reasons[0]!, /^quality improved: \+33\.3 pts per task \[\+33\.3 pts, \+33\.3 pts\], p 0\.004, for cost \/ run \+20% \[\+20%, \+20%\], p 0\.004 \(limit \+50%\)$/);
      assert.deepEqual(d.trade, { limit: 0.5, rose: ["cost"], within: true });
    });

    it("rejects +0 pts at +20% cost: a rise with no gain beyond noise", () => {
      const d = judgeObjectives(trade(2, 0.2), { ...opts, objectives: ["pass", "cost"] });
      assert.equal(d.verdict, "reject");
      assert.match(d.reasons[0]!, /^worse on cost \/ run \+20%/);
      assert.equal(d.trade, undefined);
    });

    it("rejects +33 pts at +80% cost under the default limit, and keeps it at --max-cost-rise 100%", () => {
      assert.equal(DEFAULT_MAX_COST_RISE, 0.5);
      const d = judgeObjectives(trade(3, 0.8), { ...opts, objectives: ["pass", "cost"] });
      assert.equal(d.verdict, "reject", d.reasons.join("\n"));
      assert.match(d.reasons[0]!, /^cost rose past the limit: cost \/ run \+80% \[\+80%, \+80%\], p 0\.004 \(limit \+50%\) for \+33\.3 pts per task/);
      assert.deepEqual(d.trade, { limit: 0.5, rose: ["cost"], within: false });
      const wide = judgeObjectives(trade(3, 0.8), { ...opts, objectives: ["pass", "cost"], maxCostRise: 1 });
      assert.equal(wide.verdict, "keep", wide.reasons.join("\n"));
      assert.match(wide.reasons[0]!, /for cost \/ run \+80% .*\(limit \+100%\)$/);
      const none = judgeObjectives(trade(3, 5), { ...opts, objectives: ["pass", "cost"], maxCostRise: Infinity });
      assert.equal(none.verdict, "keep");
      assert.match(none.reasons[0]!, /\(no limit\)$/);
    });

    it("needs the gain itself beyond noise: an unproven gain at +20% cost is rejected", () => {
      // +33 pts on 4 of 8 tasks only (p 1/16 > 0.05): not a gain the exact test accepts.
      const pairs = suite(8, (i) => runs(3, 2, { cost: 0.01 }), (i) => runs(3, i < 4 ? 3 : 2, { cost: 0.012 }));
      const d = judgeObjectives(pairs, { ...opts, objectives: ["pass", "cost"] });
      assert.equal(d.quality.better, false);
      assert.equal(d.verdict, "reject");
      assert.match(d.reasons[0]!, /^worse on cost/);
    });

    it("trades every listed efficiency objective, and an acceptance-gate ship counts as the gain", () => {
      const pairs = suite(8, () => runs(3, 2, { wall: 10_000 }), () => runs(3, 2, { wall: 13_000 }));
      const d = judgeObjectives(pairs, { ...opts, objectives: ["pass", "wall"], gate: "ship" });
      assert.equal(d.verdict, "keep", d.reasons.join("\n"));
      assert.match(d.reasons[0]!, /^quality improved: .*the acceptance gate says ship, for wall time \/ run \+30% .*\(limit \+50%\)$/);
      const size = judgeObjectives(trade(3, 0), { ...opts, objectives: ["pass", "size"], size: { base: 1000, cand: 1800 } });
      assert.equal(size.verdict, "reject");
      assert.match(size.reasons[0]!, /^cost rose past the limit: harness size \+80% \(limit \+50%\)/);
    });
  });

  // Any one listed measure can keep the candidate, so "better" is Holm-adjusted across them.
  describe("the Holm correction across efficiency measures", () => {
    // Per-task log ratio of tokens: 6 tasks −0.3, 2 tasks +0.2 (−16%, one-sided p 10/256 = 0.039 alone).
    // The hold is tested above. A margin this wide holds tied tasks, so these cases test the correction.
    const held = { ...opts, margin: 0.99 };
    const tokenLog = (i: number) => (i < 6 ? -0.3 : 0.2);
    const pairs = suite(8, (i) => runs(3, 3, { cost: 0.1 + i * 0.01, tokens: 1000, wall: 10_000 }), (i) => runs(3, 3, { cost: (0.1 + i * 0.01) * 0.6, tokens: 1000 * Math.exp(tokenLog(i)), wall: 10_000 }));

    it("keeps on the measures that survive it and names the ones that do not", () => {
      const d = judgeObjectives(pairs, { ...held, objectives: ["cost", "tokens", "wall"] });
      assert.equal(d.verdict, "keep", d.reasons.join("\n"));
      assert.equal(d.branch, "efficiency");
      const [cost, tokens, wall] = d.metrics;
      assert.ok(Math.abs(tokens!.p! - 10 / 256) < 1e-12, `p ${tokens!.p}`);
      // Holm over 3: cost 3 × 1/256, then tokens max(that, 2 × 10/256).
      assert.ok(Math.abs(cost!.pHolm! - 3 / 256) < 1e-12);
      assert.ok(Math.abs(tokens!.pHolm! - 20 / 256) < 1e-12);
      assert.equal(wall!.pHolm, 1);
      assert.deepEqual(d.metrics.map((m) => m.better), [true, false, false]);
      assert.match(d.reasons[0]!, /^cost \/ run -40% \[-40%, -40%\], p 0\.004 \(Holm over 3 measures: p 0\.012\) with quality held/);
      assert.equal(d.reasons[1], "tokens / run -16% [-26%, +1.3%], p 0.039: significant alone, not after Holm over 3 measures (p 0.078)");
    });

    it("does not keep on a measure that is significant only before the correction", () => {
      const d = judgeObjectives(pairs, { ...held, objectives: ["tokens", "wall"] });
      assert.equal(d.verdict, "inconclusive", d.reasons.join("\n"));
      assert.match(d.reasons[0]!, /^quality held but nothing listed got significantly better by 10% after Holm over 2 measures: /);
      assert.match(d.reasons.at(-1)!, /^tokens \/ run -16% .*: significant alone, not after Holm over 2 measures \(p 0\.078\)$/);
      // One measure alone is not corrected.
      const alone = judgeObjectives(pairs, { ...held, objectives: ["tokens"] });
      assert.equal(alone.verdict, "keep");
      assert.equal(alone.metrics[0]!.pHolm, undefined);
      assert.match(alone.reasons[0]!, /^tokens \/ run -16% \[-26%, \+1\.3%\], p 0\.039 with quality held/);
    });

    it("leaves size out of the family and warns when the suite is too small for any measure to survive", () => {
      const six = suite(6, () => runs(3, 3, { cost: 0.2, tokens: 1000, wall: 10_000, turns: 8 }), () => runs(3, 3, { cost: 0.1, tokens: 500, wall: 5_000, turns: 4 }));
      const d = judgeObjectives(six, { ...held, objectives: ["pass", "cost", "tokens", "wall", "turns", "size"], size: { base: 1000, cand: 1000 } });
      // Every measure halved on every task: p 1/64 each, 4 × 1/64 = 0.0625 after Holm.
      assert.equal(d.verdict, "inconclusive");
      assert.ok(d.metrics.filter((m) => m.objective !== "size").every((m) => m.pHolm === 4 / 64 && !m.better));
      assert.equal(d.metrics.find((m) => m.objective === "size")!.pHolm, undefined);
      assert.match(d.warnings.join("\n"), /4 efficiency measures listed: after the Holm correction the smallest p over 6 tasks is 4 × 2\^-6 = 0\.063 ≥ α 0\.05, so none can keep the candidate: list fewer measures or use at least 7 tasks/);
      // Three measures fit at 6 tasks (3/64 < 0.05), so there is no Holm warning and each survives it.
      // 6 tied tasks cannot show a hold at any margin, so the verdict stays inconclusive.
      const three = judgeObjectives(six, { ...held, objectives: ["pass", "cost", "tokens", "wall"] });
      assert.ok(three.metrics.every((m) => m.pHolm === 3 / 64 && m.better), JSON.stringify(three.metrics));
      assert.doesNotMatch(three.warnings.join("\n"), /Holm/);
    });

    it("caps the false-keep rate of a neutral candidate across five listed measures (seeded simulation)", () => {
      // Identical arms, independent log-normal noise (sd 0.35) per measure and run, 12 tasks x 3 runs,
      // every run passing, at a 99 pt margin so the hold passes and the efficiency keep decides.
      // This seed keeps 9 of 200 (4.5%); without the correction it kept 33 (16.5%).
      const rate = keepRate({ objectives: ["pass", "cost", "tokens", "wall", "turns"], tasks: 12, k: 3, noise: "independent", draws: 200, seed: 20261203, margin: 0.99 });
      assert.ok(rate <= 0.08, `false-keep rate ${(rate * 100).toFixed(1)}%`);
    });
  });

  it("is inconclusive when no task ran in both arms", () => {
    const d = judgeObjectives([{ task: "a", base: runs(2, 2), cand: [] }], { ...opts, objectives: ["cost"] });
    assert.equal(d.verdict, "inconclusive");
    assert.deepEqual(d.reasons, ["no task ran in both arms"]);
  });
});

describe("parseObjectives and parseShare", () => {
  it("reads lists, aliases and duplicates", () => {
    assert.deepEqual(parseObjectives(["cost,time", "quality", "llm-time", "cost"]), ["cost", "wall", "pass", "llm"]);
    assert.throws(() => parseObjectives(["speed"]), /unknown objective "speed"/);
  });

  it("reads points, percents and fractions", () => {
    assert.equal(parseShare("2pp", "--margin"), 0.02);
    assert.equal(parseShare("10%", "--min-gain"), 0.1);
    assert.equal(parseShare("0.05", "--margin"), 0.05);
    assert.equal(parseShare("5", "--margin"), 0.05);
    assert.throws(() => parseShare("lots", "--margin"), /--margin must be a share/);
    assert.throws(() => parseShare("100%", "--margin"), /between 0 and 100%/);
  });

  it("reads a rise limit, which may pass 100%, or none", () => {
    assert.equal(parseRise("50%", "--max-cost-rise"), 0.5);
    assert.equal(parseRise("+150%", "--max-cost-rise"), 1.5);
    assert.equal(parseRise("0.2", "--max-cost-rise"), 0.2);
    assert.equal(parseRise("50", "--max-cost-rise"), 0.5);
    assert.equal(parseRise(0.5, "--max-cost-rise"), 0.5);
    assert.equal(parseRise("none", "--max-cost-rise"), Infinity);
    assert.equal(parseRise("inf", "--max-cost-rise"), Infinity);
    assert.throws(() => parseRise("-10%", "--max-cost-rise"), /--max-cost-rise must be a rise like 50%, 0\.5 or none/);
  });
});

describe("the climb across rounds", () => {
  const round = (i: number, kept: boolean, pass: number, cost: number, gains: number[]): ClimbRound => ({ id: `r_${i}`, round: i, kept, base: { pass: 1, cost: 1 }, cand: { pass, cost }, gains });

  it("keeps undominated versions on the front", () => {
    const rounds = [round(1, true, 1, 0.6, []), round(2, false, 0.7, 0.3, []), round(3, false, 0.9, 0.7, [])];
    const { points, front } = climbFront(rounds, "cost");
    assert.deepEqual(points.map((p) => p.id), ["base", "r_1", "r_2", "r_3"]);
    // r_1 dominates the base (same pass, lower cost) and r_3; r_2 is cheaper but worse.
    assert.deepEqual(front.map((p) => p.id), ["r_1", "r_2"]);
    assert.equal(frontKey("pass", rounds), "cost");
    assert.equal(frontKey("wall", rounds), "wall");
  });

  it("alarms after a run of flat rounds and names the version to keep", () => {
    const flat = Array(8).fill(0);
    const rounds = [round(1, true, 1, 0.5, Array(8).fill(0.5)), ...Array.from({ length: 30 }, (_, i) => round(i + 2, false, 1, 0.5, flat))];
    const p = climbPlateau(rounds);
    assert.equal(p.status, "stop");
    assert.equal(p.keep, "r_1");
    assert.ok(p.floor && p.floor > 1);
    assert.equal(climbPlateau([]).status, "insufficient");
    assert.equal(climbPlateau(rounds.slice(0, 2)).status, "continue");
  });
});
