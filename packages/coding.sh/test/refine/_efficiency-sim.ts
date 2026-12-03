// A seeded simulation of the efficiency keep in judgeObjectives: how often a
// candidate is kept on a saturated suite (every run passes) when its only
// differences from the base are per-run noise, or a real cut on cost.
//
// The noise model is an assumption: each measure of each run is the task's
// level times exp(N(0, sd)). "shared" draws one noise value per run for every
// measure (a slow run is slow, long and costly together); "independent" draws
// one per measure.
import { mulberry32 } from "../../src/stats/prng.ts";
import { DEFAULT_MARGIN, DEFAULT_MIN_GAIN, judgeObjectives, type Objective, type RunPoint, type TaskPair } from "../../src/refine/objectives.ts";

export interface EfficiencySim {
  objectives: readonly Objective[];
  tasks: number;
  /** Runs per task and arm. */
  k: number;
  noise: "shared" | "independent";
  draws: number;
  seed: number;
  /** Candidate cost over base cost (1: no real change). */
  costRatio?: number;
  sd?: number;
  /** The hold margin; the default margin holds no saturated suite under 411 tasks. */
  margin?: number;
}

const MEASURES = ["cost", "tokens", "wall", "llm", "turns"] as const;

/** Share of draws in which judgeObjectives keeps the candidate. */
export function keepRate(s: EfficiencySim): number {
  const rand = mulberry32(s.seed);
  const sd = s.sd ?? 0.35;
  const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  const ratio = s.costRatio ?? 1;
  let kept = 0;
  for (let d = 0; d < s.draws; d++) {
    const pairs: TaskPair[] = [];
    for (let t = 0; t < s.tasks; t++) {
      // Task levels differ by a lot; only the per-run noise and the cost ratio separate the arms.
      const level = Object.fromEntries(MEASURES.map((m) => [m, Math.exp(normal())]));
      const arm = (costScale: number): RunPoint[] =>
        Array.from({ length: s.k }, () => {
          const z = normal();
          const run: RunPoint = { pass: true };
          for (const m of MEASURES) run[m] = level[m]! * Math.exp(sd * (s.noise === "shared" ? z : normal())) * (m === "cost" ? costScale : 1);
          return run;
        });
      pairs.push({ task: `t${t}`, base: arm(1), cand: arm(ratio) });
    }
    const decision = judgeObjectives(pairs, { objectives: s.objectives, margin: s.margin ?? DEFAULT_MARGIN, minGain: DEFAULT_MIN_GAIN, seed: s.seed + d });
    if (decision.verdict === "keep") kept++;
  }
  return kept / s.draws;
}
