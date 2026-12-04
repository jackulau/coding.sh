// Multi-objective acceptance for `refine test|run --suite`: is a harness edit
// better, and on what? Quality is the per-task pass rate of an eval suite;
// efficiency is cost, tokens, wall time, LLM time, turns per run and the
// harness file size. Every test is paired by task and reuses src/stats:
//
//   quality      per-task pass-rate difference (candidate − base);
//                nonInferiority (one-sided empirical-Bernstein lower bound,
//                valid at any number of tasks) against --margin,
//                pairedPermutation (one-sided) for "better", and
//                hardRegressions for tasks the base always solved and the
//                candidate now mostly fails.
//   efficiency   per-task log ratio ln(mean_cand / mean_base) of the metric
//                (tasks where either arm has no value or a zero are left
//                out); the relative change is exp(mean) − 1 with its bootstrap
//                CI mapped the same way, and "better" / "worse" are one-sided
//                pairedPermutation tests that must also clear --min-gain.
//                "Better" is Holm-adjusted across the sampled measures listed
//                (as `exp metrics` does), so listing five measures does not
//                give a neutral candidate five chances to be kept.
//   size         the bytes of the instruction files, compared directly (no
//                sampling, so no test).
//
// A candidate is kept when
//   - quality is significantly better (or the SAGE gate says ship), no hard
//     regression, and no listed objective significantly worse by more than
//     --max-cost-rise (default +50%): a gain beyond noise outranks a cost rise
//     up to that limit, and the verdict prints the trade; or
//   - quality is non-inferior within the margin, no hard regression, the gate
//     does not say don't ship, a listed efficiency objective is significantly
//     better (after Holm) by at least --min-gain, and none is significantly worse.
// It is rejected when quality fell (mean below 0 and not non-inferior), a hard
// regression, the gate says don't ship, a listed objective got worse with no
// quality gain, or got worse past the limit with one; else it is inconclusive.
// So a faster candidate that loses quality beyond the margin is kept at most
// α of the time. The price: with no change on any task, a hold within the
// default 2-point margin takes 411 tasks (`nonInferiorityTasksNeeded`), so on a
// suite of a few dozen tasks the efficiency branch keeps nothing.
//
// Pure: the CLI gathers runs and sizes and writes the result to the ledger.
import { pairedBootstrap } from "../stats/interval.ts";
import { hardRegressions, holm, nonInferiority, nonInferiorityTasksNeeded, pairedPermutation } from "../stats/tests.ts";
import { createEDetector, plateauRoundsNeeded, type EDetectorResult } from "../stats/edetector.ts";
import { dominates } from "../stats/pareto.ts";

export type Objective = "pass" | "cost" | "tokens" | "wall" | "llm" | "turns" | "size";
export type Measure = Exclude<Objective, "pass" | "size">;
export const OBJECTIVES: readonly Objective[] = ["pass", "cost", "tokens", "wall", "llm", "turns", "size"];
export const MEASURES: readonly Measure[] = ["cost", "tokens", "wall", "llm", "turns"];

export const OBJECTIVE_LABEL: Record<Objective, string> = {
  pass: "pass rate",
  cost: "cost / run",
  tokens: "tokens / run",
  wall: "wall time / run",
  llm: "LLM time / run",
  turns: "turns / run",
  size: "harness size",
};

/** Defaults: quality may drop at most 2 points; an efficiency gain must be at least 10%. */
export const DEFAULT_MARGIN = 0.02;
export const DEFAULT_MIN_GAIN = 0.1;
/** How far a listed efficiency objective may rise for a significant pass-rate gain (0.5 = +50%). */
export const DEFAULT_MAX_COST_RISE = 0.5;
/** The smallest one-sided permutation p over n tasks is 2^−n: below 5 tasks no test reaches α = 0.05. */
export const MIN_TASKS = 5;

/**
 * The fewest tasks that must improve for a one-sided sign-flip p below α. With
 * u tasks improving, every sign assignment that keeps them positive sums at
 * least as high as the observed one, so p ≥ 2^−u whatever the others did. The
 * acceptance gate needs as many clean wins (its break-even share is ≥ 1/2).
 */
export function tasksToImprove(alpha: number): number {
  let u = 0;
  while (2 ** -u >= alpha && u < 1100) u++;
  return u;
}

/** What a suite of `tasks` tasks can show before any round runs. */
export interface SuiteFloor {
  tasks: number;
  alpha: number;
  /**
   * The smallest one-sided sign-flip p over the tasks: 2^−tasks. Above 20 tasks
   * that holds only when every changed task moved by the same amount; otherwise
   * `pairedPermutation` samples sign flips and its floor is `MC_MIN_P`.
   */
  minP: number;
  /** Tasks that must improve for a keep (`tasksToImprove`). */
  improve: number;
  /** A cut climb (primary not `pass`): tasks with no change that `nonInferiority` needs to hold within the margin. */
  hold?: number;
  /** False when no round on this suite can keep anything. */
  canKeep: boolean;
}

export function suiteFloor(tasks: number, o: { objectives: readonly Objective[]; margin: number; alpha?: number }): SuiteFloor {
  const alpha = o.alpha ?? 0.05;
  const minP = 2 ** -tasks;
  // Size needs no test, so a smaller file keeps when quality holds: possible on
  // fewer tasks than a test needs only if every task improving could hold.
  const sizeHolds = tasks > 0 && alpha < 0.5 && o.objectives.includes("size") && nonInferiority(new Array<number>(tasks).fill(1), o.margin, { alpha }).nonInferior;
  const primary = o.objectives[0] ?? "pass";
  const floor: SuiteFloor = { tasks, alpha, minP, improve: tasksToImprove(alpha), canKeep: minP < alpha || sizeHolds };
  if (primary !== "pass") floor.hold = nonInferiorityTasksNeeded(o.margin, alpha);
  return floor;
}

const pText = (p: number) => (p >= 0.001 ? p.toFixed(3) : p.toExponential(1));
/** `pairedPermutation` enumerates every sign flip up to this many tasks (its default `exactMaxN`). */
const EXACT_MAX_TASKS = 20;
/** Above that it samples 20,000 sign flips, so p is at least 1/20,001 unless every changed task moved by the same amount. */
const MC_MIN_P = 1 / 20_001;
/** The smallest one-sided p a suite of n tasks can reach, in words. */
const minPText = (n: number) =>
  n <= EXACT_MAX_TASKS
    ? `2^-${n} = ${pText(2 ** -n)}`
    : `2^-${n} = ${pText(2 ** -n)} when every changed task moved by the same amount, else ${pText(MC_MIN_P)} (above ${EXACT_MAX_TASKS} tasks the test samples 20,000 sign flips)`;
/** How many tasks with no change a hold within the margin takes, in words; `need` is `nonInferiorityTasksNeeded`. */
const holdTasksText = (margin: number, need: number) =>
  Number.isFinite(need) ? `with no change on any task that takes ${need} tasks` : margin > 0 ? "with no change on any task that takes over a million tasks" : "with a margin of 0 no number of tasks can show it";

/** The dry run's line: the smallest p the suite can reach, the tasks a keep needs, and for a cut the hold's cost. */
export function suiteFloorLine(f: SuiteFloor, margin: number): string {
  const head = `Floor: ${f.tasks} task${f.tasks === 1 ? "" : "s"}, so the smallest one-sided p is ${minPText(f.tasks)}`;
  const need = `a significant gain needs at least ${f.improve} tasks to improve`;
  if (!f.canKeep) return `${head}, not below α ${f.alpha}: no round can keep anything (${need})`;
  const hold =
    f.hold === undefined
      ? ""
      : `. A cut is kept on efficiency only when the pass rate also holds within ${(margin * 100).toFixed(1)} pts: ${holdTasksText(margin, f.hold)}${Number.isFinite(f.hold) && f.tasks < f.hold ? `, and this suite has ${f.tasks}` : ""}`;
  return `${head} (α ${f.alpha}); ${need}${hold}`;
}

/** One run of the agent on one task. A measure is absent when the run did not report it. */
export interface RunPoint {
  pass: boolean;
  cost?: number;
  tokens?: number;
  wall?: number;
  llm?: number;
  turns?: number;
}

export interface TaskPair {
  task: string;
  base: readonly RunPoint[];
  cand: readonly RunPoint[];
}

export interface ObjectiveOpts {
  /** Primary first. "pass" is always judged, listed or not. */
  objectives: readonly Objective[];
  /** How far the pass rate may drop (0.02 = 2 points). */
  margin: number;
  /** Smallest relative efficiency gain that counts (0.1 = 10%). */
  minGain: number;
  /** How far a listed efficiency objective may rise for a significant pass-rate gain (0.5 = +50%; Infinity: no limit). Default DEFAULT_MAX_COST_RISE. */
  maxCostRise?: number;
  alpha?: number;
  /** Instruction bytes per arm, for "size". */
  size?: { base: number; cand: number };
  /** The SAGE acceptance gate's verdict on the same runs (compare --gate). */
  gate?: "ship" | "hold" | "dont-ship";
  seed?: number;
}

export interface QualityResult {
  /** Pass rate per run, per arm. */
  base: number;
  cand: number;
  /** Mean per-task difference with its 95% bootstrap CI. */
  mean: number;
  lo: number;
  hi: number;
  /** One-sided (1 − α) empirical-Bernstein lower bound, for non-inferiority. */
  lower: number;
  /** p over tasks of "the pass rate fell by the margin or more": the smallest α at which `lower` clears −margin. */
  pHold: number;
  /** lower > −margin (so pHold < α). */
  nonInferior: boolean;
  /** One-sided permutation p for "better". */
  p: number;
  better: boolean;
  /** Tasks the base passed every time and the candidate passes at most a third of the time. */
  regressions: string[];
  n: number;
}

export interface MetricResult {
  objective: Exclude<Objective, "pass">;
  /** Mean per run, per arm (runs that reported it). */
  base: number;
  cand: number;
  /** Candidate over base − 1 (geometric mean of per-task ratios; size: the byte ratio). */
  relative: number;
  /** 95% CI of `relative`; equal to it for size. */
  lo: number;
  hi: number;
  /** One-sided permutation p in the direction of the change (absent for size). */
  p?: number;
  /**
   * Holm-adjusted one-sided p for "lower", across the sampled measures listed
   * that could be tested (absent for size, an untested measure, or when only
   * one measure was tested: then it equals `p`). `better` uses this.
   */
  pHolm?: number;
  /** Tasks with a value in both arms. */
  n: number;
  /** Share of runs per arm that reported the measure. */
  coverage: { base: number; cand: number };
  /** Lower by at least --min-gain, significant after the Holm correction across the sampled measures listed. */
  better: boolean;
  worse: boolean;
}

export type ObjectiveVerdict = "keep" | "reject" | "inconclusive";

export interface ObjectiveDecision {
  verdict: ObjectiveVerdict;
  /** Why a kept candidate was kept: quality got better, or it held and something got cheaper or faster. */
  branch?: "quality" | "efficiency";
  reasons: string[];
  quality: QualityResult;
  metrics: MetricResult[];
  warnings: string[];
  /** Per-task gain in [−1, 1] on the primary objective, for the e-detector. */
  gains: number[];
  /**
   * A significant quality gain met a significant rise on a listed objective:
   * the limit, the objectives that rose, and whether every rise stayed within
   * it (kept) or not (rejected). Absent otherwise.
   */
  trade?: { limit: number; rose: Exclude<Objective, "pass">[]; within: boolean };
}

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
const rate = (rs: readonly RunPoint[]) => (rs.length ? rs.filter((r) => r.pass).length / rs.length : NaN);
const valuesOf = (rs: readonly RunPoint[], m: Measure) => rs.map((r) => r[m]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(Math.abs(x) < 0.1 ? 1 : 0)}%`;
const pts = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)} pts`;
/** At least this share of each arm's runs must report a measure for it to decide anything. */
const COVERAGE_MIN = 0.8;

function quality(pairs: readonly TaskPair[], o: ObjectiveOpts, alpha: number): QualityResult {
  const usable = pairs.filter((t) => t.base.length && t.cand.length);
  const diffs = usable.map((t) => rate(t.cand) - rate(t.base));
  const all = (k: "base" | "cand") => usable.flatMap((t) => t[k]);
  const boot = pairedBootstrap(diffs, { seed: o.seed ?? 0x5eed });
  const ni = nonInferiority(diffs, o.margin, { alpha });
  const perm = pairedPermutation(diffs, { alternative: "greater" });
  const base = new Map(usable.map((t) => [t.task, t.base.map((r) => r.pass)]));
  const cand = new Map(usable.map((t) => [t.task, t.cand.map((r) => r.pass)]));
  const m = mean(diffs);
  return {
    base: rate(all("base")),
    cand: rate(all("cand")),
    mean: m,
    lo: boot.lo,
    hi: boot.hi,
    lower: ni.lower,
    pHold: ni.p,
    nonInferior: ni.nonInferior,
    p: perm.p,
    better: diffs.length > 0 && m > 0 && perm.p < alpha,
    regressions: hardRegressions(base, cand),
    n: diffs.length,
  };
}

/** The result, and the one-sided p for "lower" when the measure could be tested. `better` is set later, after Holm. */
function measure(pairs: readonly TaskPair[], m: Measure, o: ObjectiveOpts, alpha: number): { result: MetricResult; down?: number } {
  const ratios: number[] = [];
  let runsB = 0;
  let runsC = 0;
  const allB: number[] = [];
  const allC: number[] = [];
  for (const t of pairs) {
    runsB += t.base.length;
    runsC += t.cand.length;
    const b = valuesOf(t.base, m);
    const c = valuesOf(t.cand, m);
    allB.push(...b);
    allC.push(...c);
    const mb = mean(b);
    const mc = mean(c);
    if (b.length && c.length && mb > 0 && mc > 0) ratios.push(Math.log(mc / mb));
  }
  const coverage = { base: runsB ? allB.length / runsB : 0, cand: runsC ? allC.length / runsC : 0 };
  const boot = pairedBootstrap(ratios, { seed: o.seed ?? 0x5eed });
  const relative = ratios.length ? Math.exp(boot.mean) - 1 : NaN;
  const known = ratios.length > 0 && coverage.base >= COVERAGE_MIN && coverage.cand >= COVERAGE_MIN;
  const down = known ? pairedPermutation(ratios, { alternative: "less" }).p : 1;
  const up = known ? pairedPermutation(ratios, { alternative: "greater" }).p : 1;
  const p = relative <= 0 ? down : up;
  const result: MetricResult = {
    objective: m,
    base: mean(allB),
    cand: mean(allC),
    relative,
    lo: ratios.length ? Math.exp(boot.lo) - 1 : NaN,
    hi: ratios.length ? Math.exp(boot.hi) - 1 : NaN,
    ...(known ? { p } : {}),
    n: ratios.length,
    coverage,
    better: false,
    worse: known && up < alpha && relative >= o.minGain,
  };
  return known ? { result, down } : { result };
}

function sizeResult(size: { base: number; cand: number }, minGain: number): MetricResult {
  const relative = size.base > 0 ? size.cand / size.base - 1 : size.cand > 0 ? Infinity : 0;
  return { objective: "size", base: size.base, cand: size.cand, relative, lo: relative, hi: relative, n: 1, coverage: { base: 1, cand: 1 }, better: relative <= -minGain, worse: relative >= minGain };
}

/** Per-task gain on the primary objective, in [−1, 1]: the pass-rate difference, or 1 − cand/base capped by any pass-rate drop. */
export function taskGains(pairs: readonly TaskPair[], primary: Objective, size?: { base: number; cand: number }): number[] {
  const clamp = (x: number) => Math.max(-1, Math.min(1, x));
  const out: number[] = [];
  for (const t of pairs) {
    if (!t.base.length || !t.cand.length) continue;
    const d = rate(t.cand) - rate(t.base);
    if (primary === "pass") {
      out.push(d);
      continue;
    }
    let g: number;
    if (primary === "size") g = size && size.base > 0 ? 1 - size.cand / size.base : 0;
    else {
      const b = mean(valuesOf(t.base, primary));
      const c = mean(valuesOf(t.cand, primary));
      g = b > 0 && Number.isFinite(c) ? 1 - c / b : d;
    }
    out.push(clamp(d < 0 ? Math.min(g, d) : g));
  }
  return out;
}

export function judgeObjectives(pairs: readonly TaskPair[], o: ObjectiveOpts): ObjectiveDecision {
  const alpha = o.alpha ?? 0.05;
  const objectives = o.objectives.length ? o.objectives : (["pass"] as const);
  const primary = objectives[0]!;
  const q = quality(pairs, o, alpha);
  const metrics: MetricResult[] = [];
  const tested: { m: MetricResult; down: number }[] = [];
  for (const ob of objectives) {
    if (ob === "pass" || metrics.some((m) => m.objective === ob)) continue;
    if (ob === "size") {
      if (o.size) metrics.push(sizeResult(o.size, o.minGain));
      continue;
    }
    const r = measure(pairs, ob, o, alpha);
    metrics.push(r.result);
    if (r.down !== undefined) tested.push({ m: r.result, down: r.down });
  }
  // Any one listed measure can keep the candidate, so "better" is corrected
  // for the number of measures tested (Holm, as `exp metrics`); size has no
  // sampling and stays out of the family.
  const adjusted = holm(tested.map((t) => t.down));
  for (const [i, t] of tested.entries()) {
    if (tested.length > 1) t.m.pHolm = adjusted[i]!;
    t.m.better = adjusted[i]! < alpha && t.m.relative <= -o.minGain;
  }
  /** Lower by the minimum gain and significant on its own, but not after Holm. */
  const lost = tested.filter((t) => !t.m.better && t.down < alpha && t.m.relative <= -o.minGain).map((t) => t.m);
  const holmText = `Holm over ${tested.length} measures`;
  const warnings: string[] = [];
  if (q.n < MIN_TASKS) warnings.push(`${q.n} paired task${q.n === 1 ? "" : "s"}: below ${MIN_TASKS} no one-sided test can reach α ${alpha} (the smallest p is 2^-n), so nothing sampled can be significant`);
  else if (tested.length > 1 && tested.length * 2 ** -q.n >= alpha) {
    // Holm multiplies the smallest p (2^-n over n tasks) by the number of measures.
    const need = Math.ceil(Math.log2(tested.length / alpha) + 1e-9);
    warnings.push(`${tested.length} efficiency measures listed: after the Holm correction the smallest p over ${q.n} tasks is ${tested.length} × 2^-${q.n} = ${(tested.length * 2 ** -q.n).toFixed(3)} ≥ α ${alpha}, so none can keep the candidate: list fewer measures or use at least ${need} tasks`);
  }
  for (const m of metrics) {
    if (m.objective === "size") continue;
    if (!(m.coverage.base >= COVERAGE_MIN && m.coverage.cand >= COVERAGE_MIN)) warnings.push(`${OBJECTIVE_LABEL[m.objective]}: reported by ${Math.round(m.coverage.base * 100)}% / ${Math.round(m.coverage.cand * 100)}% of runs (base / candidate), under ${COVERAGE_MIN * 100}%, so it decides nothing`);
  }
  if (o.size === undefined && objectives.includes("size")) warnings.push("harness size: unknown for these arms");

  const reasons: string[] = [];
  const qText = `pass rate ${(q.base * 100).toFixed(0)}% → ${(q.cand * 100).toFixed(0)}% (${pts(q.mean)} per task, bootstrap 95% [${pts(q.lo)}, ${pts(q.hi)}], one-sided lower bound ${pts(q.lower)} vs margin −${(o.margin * 100).toFixed(1)} pts, hold p ${q.pHold.toFixed(3)})`;
  const better = metrics.filter((m) => m.better);
  const worse = metrics.filter((m) => m.worse);
  const mText = (m: MetricResult) => `${OBJECTIVE_LABEL[m.objective]} ${pct(m.relative)}${m.objective === "size" ? "" : ` [${pct(m.lo)}, ${pct(m.hi)}], p ${m.p === undefined ? "—" : m.p.toFixed(3)}`}${m.better && m.pHolm !== undefined ? ` (${holmText}: p ${m.pHolm.toFixed(3)})` : ""}`;
  const lostText = lost.length ? `${lost.map(mText).join("; ")}: significant alone, not after ${holmText} (p ${lost.map((m) => m.pHolm!.toFixed(3)).join(", ")})` : "";
  const gains = taskGains(pairs, primary, o.size);
  // The pass rate rose when the change prints as at least +0.1 pts, not float noise.
  const rose = q.mean * 100 >= 0.05;
  // A round whose pass rate did not rise significantly: say whether it rose, how
  // many tasks moved, the sign-flip p that decides, and what this suite can reach.
  const passText = (): string => {
    const passGains = primary === "pass" ? gains : taskGains(pairs, "pass");
    const up = passGains.filter((g) => g > 0).length;
    const down = passGains.filter((g) => g < 0).length;
    const need = tasksToImprove(alpha);
    const head = `pass rate ${rose ? `rose ${pts(q.mean)} per task but not significantly` : `did not rise (${pts(q.mean)} per task)`}: ${up} of ${q.n} task${q.n === 1 ? "" : "s"} improved, ${down} got worse, sign-flip p ${q.p.toFixed(3)}, not below α ${alpha} (this test decides, not the bootstrap interval)`;
    const floor = `The smallest p ${q.n} task${q.n === 1 ? "" : "s"} can reach is ${minPText(q.n)}`;
    if (q.n < need) return `${head}. ${floor}: a significant gain needs at least ${need} tasks to improve, so add tasks`;
    return `${head}. ${floor}${up < need ? `, and a significant gain needs at least ${need} of ${q.n} to improve${rose ? ": add tasks or trials" : ""}` : ""}`;
  };
  const out =(verdict: ObjectiveVerdict, branch?: "quality" | "efficiency", trade?: ObjectiveDecision["trade"]): ObjectiveDecision => ({ verdict, ...(branch ? { branch } : {}), reasons, quality: q, metrics, warnings, gains, ...(trade ? { trade } : {}) });

  if (!q.n) {
    reasons.push("no task ran in both arms");
    return out("inconclusive");
  }
  if (q.regressions.length) {
    reasons.push(`hard regression: the base passed ${q.regressions.join(", ")} every time and the candidate now mostly fails`, qText);
    return out("reject");
  }
  if (o.gate === "dont-ship") {
    reasons.push("the acceptance gate says don't ship: the candidate broke tasks the base solved", qText);
    return out("reject");
  }
  const gained = q.better || o.gate === "ship";
  if (gained && worse.length) {
    // A pass-rate gain beyond noise outranks a rise up to the limit (DF-3):
    // listing cost must not throw away +30 pts for a few cents more a run.
    const limit = o.maxCostRise ?? DEFAULT_MAX_COST_RISE;
    const over = worse.filter((m) => m.relative > limit);
    const limitText = Number.isFinite(limit) ? `(limit ${pct(limit)})` : "(no limit)";
    const gain = `${pts(q.mean)} per task, bootstrap 95% [${pts(q.lo)}, ${pts(q.hi)}], ${q.better ? `p ${q.p.toFixed(3)}` : "the acceptance gate says ship"}`;
    const trade = { limit, rose: worse.map((m) => m.objective as Exclude<Objective, "pass">), within: !over.length };
    if (over.length) {
      reasons.push(`cost rose past the limit: ${over.map(mText).join("; ")} ${limitText} for ${gain}`, qText);
      return out("reject", undefined, trade);
    }
    reasons.push(`quality improved: ${gain}, for ${worse.map(mText).join("; ")} ${limitText}`, qText, ...better.map(mText));
    return out("keep", "quality", trade);
  }
  if (worse.length) {
    reasons.push(`worse on ${worse.map(mText).join("; ")}`, qText);
    return out("reject");
  }
  if (gained) {
    reasons.push(`quality improved: ${qText}${q.better ? `, p ${q.p.toFixed(3)}` : ", the acceptance gate says ship"}`, ...better.map(mText));
    return out("keep", "quality");
  }
  if (!q.nonInferior) {
    // Quality fell (mean below 0): a gain that costs quality is never kept.
    if (q.mean < 0) {
      reasons.push(`quality fell: ${qText}`, ...better.map((m) => `${mText(m)}, but a gain that costs quality is not kept`));
      return out("reject");
    }
    // Quality held on average (mean ≥ 0) but the interval is too wide to prove
    // it stays within the margin: a hold the suite can't yet confirm, not a
    // quality loss. Say so, and when something is cheaper or faster, that the
    // win is real but unprovable here — the common outcome on a small suite.
    reasons.push(
      // A pass-rate rise reads as one in a cut climb too; with none, the hold is what failed.
      ...(primary === "pass" || rose ? [passText(), qText] : [`quality not shown to hold: ${qText}`]),
      ...better.map((m) => `${mText(m)}, but the quality interval is too wide to adopt it within the margin at ${q.n} task${q.n === 1 ? "" : "s"}: add tasks or trials`),
    );
    const need = nonInferiorityTasksNeeded(o.margin, alpha);
    const floor =
      q.n >= need
        ? ""
        : o.margin > 0
          ? ` (with no change on any task, a hold within ${(o.margin * 100).toFixed(1)} pts needs ${Number.isFinite(need) ? need : "over a million"} tasks)`
          : " (with a margin of 0 no number of tasks can show a hold)";
    const why = `the quality lower bound ${pts(q.lower)} is below the −${(o.margin * 100).toFixed(1)} pt margin${floor}`;
    if (better.length) warnings.push(`${why}, so this cheaper or faster candidate can't be adopted yet: add tasks or trials to narrow the interval, or raise --margin if the drop is acceptable`);
    return out("inconclusive");
  }
  if (better.length) {
    // The primary objective first, then the rest in the order given.
    const order = objectives.filter((x) => x !== "pass");
    better.sort((a, b) => order.indexOf(a.objective) - order.indexOf(b.objective));
    reasons.push(`${better.map(mText).join("; ")} with quality held: ${qText}`);
    if (lostText) reasons.push(lostText);
    return out("keep", "efficiency");
  }
  const tried = metrics.length ? metrics.map(mText).join("; ") : "no efficiency objective listed";
  const nothing = `nothing listed got significantly better by ${(o.minGain * 100).toFixed(0)}%${tested.length > 1 ? ` after ${holmText}` : ""}: ${tried}`;
  if (primary === "pass") {
    reasons.push(passText());
    if (metrics.length) reasons.push(`quality held, but ${nothing}`);
    reasons.push(qText);
  }
  else reasons.push(`quality held but ${nothing}`, qText);
  if (lostText) reasons.push(lostText);
  return out("inconclusive");
}

// ---------------------------------------------------------------- flags

/** `--objective cost,pass` → ["cost", "pass"]; "time" means wall time. */
export function parseObjectives(values: readonly string[]): Objective[] {
  const out: Objective[] = [];
  for (const raw of values.flatMap((v) => v.split(","))) {
    const v = raw.trim().toLowerCase();
    if (!v) continue;
    const ob = (v === "time" ? "wall" : v === "quality" ? "pass" : v === "llm-time" ? "llm" : v) as Objective;
    if (!OBJECTIVES.includes(ob)) throw new RangeError(`unknown objective ${JSON.stringify(raw)} (one of ${OBJECTIVES.join(", ")})`);
    if (!out.includes(ob)) out.push(ob);
  }
  return out;
}

/** A share from "2pp", "2%", "0.02" or "2" (points from 1 up). */
export function parseShare(raw: string | number, what: string): number {
  const s = String(raw).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(pp|pts?|%)?$/.exec(s);
  if (!m) throw new RangeError(`${what} must be a share like 0.02, 2% or 2pp, got ${JSON.stringify(String(raw))}`);
  const n = Number(m[1]);
  const v = m[2] || n >= 1 ? n / 100 : n;
  if (!(v >= 0 && v < 1)) throw new RangeError(`${what} must be between 0 and 100%, got ${JSON.stringify(String(raw))}`);
  return v;
}

/** A rise limit from "50%", "+150%", "0.5" or "50" (as parseShare: points from 1 up), or none / inf for no limit. */
export function parseRise(raw: string | number, what: string): number {
  const s = String(raw).trim().toLowerCase();
  if (/^\+?(none|inf|infinity)$/.test(s)) return Infinity;
  const m = /^\+?(\d+(?:\.\d+)?)\s*(pp|pts?|%)?$/.exec(s);
  if (!m) throw new RangeError(`${what} must be a rise like 50%, 0.5 or none, got ${JSON.stringify(String(raw))}`);
  const n = Number(m[1]);
  return m[2] || n >= 1 ? n / 100 : n;
}

// ---------------------------------------------------------------- the climb across rounds

/** One arm of one round, as point estimates (pass rate and mean per run). */
export interface ArmPoint {
  pass: number;
  cost?: number;
  tokens?: number;
  wall?: number;
  llm?: number;
  turns?: number;
  size?: number;
}

/** Point estimates per arm from the runs. */
export function armPoint(pairs: readonly TaskPair[], arm: "base" | "cand", size?: number): ArmPoint {
  const runs = pairs.flatMap((t) => t[arm]);
  const p: ArmPoint = { pass: rate(runs) };
  for (const m of MEASURES) {
    const v = valuesOf(runs, m);
    if (v.length) p[m] = mean(v);
  }
  if (size !== undefined) p.size = size;
  return p;
}

export interface ClimbRound {
  id: string;
  round: number;
  kept: boolean;
  base: ArmPoint;
  cand: ArmPoint;
  gains: readonly number[];
}

export interface FrontPoint {
  /** "base" for the starting files, else the candidate id. */
  id: string;
  round: number;
  pass: number;
  value: number;
  kept: boolean;
}

/**
 * The Pareto front over every version measured (the first base, then each
 * candidate): higher pass rate, lower `key`. Point estimates from different
 * rounds are not paired, so the front is a map, not a test.
 */
export function climbFront(rounds: readonly ClimbRound[], key: Exclude<Objective, "pass">): { points: FrontPoint[]; front: FrontPoint[] } {
  const points: FrontPoint[] = [];
  const first = rounds[0];
  if (first && first.base[key] !== undefined) points.push({ id: "base", round: 0, pass: first.base.pass, value: first.base[key]!, kept: true });
  for (const r of rounds) if (r.cand[key] !== undefined) points.push({ id: r.id, round: r.round, pass: r.cand.pass, value: r.cand[key]!, kept: r.kept });
  const qc = (p: FrontPoint) => ({ q: p.pass, c: p.value });
  const front = points.filter((p) => !points.some((x) => x !== p && dominates(qc(x), qc(p))));
  return { points, front };
}

/** The objective the front trades quality against: the primary when it is not pass, else cost, then wall time, then size. */
export function frontKey(primary: Objective, rounds: readonly ClimbRound[]): Exclude<Objective, "pass"> | undefined {
  if (primary !== "pass") return primary;
  for (const k of ["cost", "wall", "size"] as const) if (rounds.some((r) => r.cand[k] !== undefined)) return k;
  return undefined;
}

export interface ClimbPlateau {
  status: "stop" | "continue" | "insufficient";
  result: EDetectorResult;
  /** Rounds a flat plateau needs before the detector can alarm, at this suite size. */
  floor?: number;
  /** At an alarm: the version to keep (the incumbent before the plateau began). */
  keep?: string;
}

/**
 * The restart e-detector over the rounds' per-task gains (src/stats/edetector.ts,
 * as `exp plateau` uses it). On an alarm the version to keep is the last kept
 * candidate before the change point (or the starting files).
 */
export function climbPlateau(rounds: readonly ClimbRound[], o: { eps?: number; delta?: number } = {}): ClimbPlateau {
  const eps = o.eps ?? 0.05;
  const delta = o.delta ?? 0.05;
  const det = createEDetector({ eps, delta });
  for (const r of rounds) if (r.gains.length) det.push(r.gains);
  const result = det.result();
  const n = rounds.find((r) => r.gains.length)?.gains.length;
  const floor = n ? plateauRoundsNeeded(n, eps, delta) : undefined;
  if (!result.rounds) return { status: "insufficient", result, ...(floor ? { floor } : {}) };
  if (!result.alarm) return { status: "continue", result, ...(floor ? { floor } : {}) };
  const counted = rounds.filter((r) => r.gains.length);
  const before = counted.slice(0, (result.changePoint ?? 1) - 1).filter((r) => r.kept);
  return { status: "stop", result, ...(floor ? { floor } : {}), keep: before.at(-1)?.id ?? "base" };
}

export function climbPlateauLine(p: ClimbPlateau): string {
  const r = p.result;
  const wealth = `log wealth ${r.logWealth.toFixed(2)} of ${r.logThreshold.toFixed(2)}`;
  if (p.status === "stop") return `climb: plateau at round ${r.changePoint} (alarm at round ${r.alarmRound}, ${wealth}); keep ${p.keep}`;
  if (p.status === "insufficient") return "climb: no rounds with paired tasks yet";
  return `climb: still gaining after ${r.rounds} round${r.rounds === 1 ? "" : "s"} (${wealth}${p.floor ? `; a flat plateau needs at least ${p.floor} rounds to show at this suite size` : ""})`;
}
