// How far a judge's numbers (numeric scores, as judge extract --type number stores them) are from
// people's numbers of the same name, on the sessions or turns both scored (`judge agreement` on a
// number field). Cohen's κ (agreement.ts) reads 3 and 4 as two categories, as far apart as 3 and
// 30; here each item gives the judge's number minus people's.
//
// Pairing: the judge's newest numeric score per item, from any writer (judge extract writes as
// "judge", another tool may write as itself), by time and then id. Each person's newest numeric
// score per item, and several people on one item count as their mean.
//
// The report: n (items both scored), the mean absolute difference with a percentile bootstrap CI
// over items (the seeded source and iteration count of the κ CI), the mean signed difference
// (above 0 the judge reads higher), and the share of items within a tolerance. The verdict, in the
// spirit of the κ one (trusted when the CI clears the threshold): too-few below minN items, close
// when the CI's upper bound is at or below the tolerance, else not-close. With no tolerance there
// is no verdict past too-few. Past too-few, unless close, the report lists the items where the
// judge and people differ most (furthest), from the pairs in scope, so a person can read why.
import type { Score, ScoreConfig } from "../core/types.ts";
import { mulberry32 } from "../stats/prng.ts";
import { quantileSorted } from "../stats/summary.ts";
import type { Grain } from "./agreement.ts";
import { DEFAULT_MIN_N } from "./calibrate.ts";

export interface NumberAgreementOptions {
  name: string;
  grain: Grain;
  /** The largest |judge - people| that still counts as close. Without it there is no verdict past too-few. */
  tolerance?: number;
  /** Minimum items both scored before a verdict. Default 20, as the κ verdict. */
  minN?: number;
  /** Bootstrap resamples for the CI. Default 2000, as the κ CI. */
  iters?: number;
  seed?: number;
  /** The CI is 1 - alpha. Default 0.05. */
  alpha?: number;
}

export interface NumberAgreementReport {
  kind: "number";
  name: string;
  grain: Grain;
  /** Items the judge scored in scope. */
  judged: number;
  /** Items with a number from the judge and from a person. */
  n: number;
  /** People whose numbers are on the compared items. */
  people: number;
  /** Mean of |judge - people| over the compared items. Absent when n is 0. */
  meanAbsDiff?: number;
  /** Percentile bootstrap CI of meanAbsDiff, resampling items. Absent when n is 0. */
  meanAbsDiffCI?: { lo: number; hi: number; level: number; iters: number };
  /** Mean of judge - people: above 0 the judge reads higher. Absent when n is 0. */
  meanDiff?: number;
  /** The largest difference that counts as close, when there is one. */
  tolerance?: number;
  /** Share of compared items with |judge - people| at or below the tolerance. Absent with no tolerance, or when n is 0. */
  within?: number;
  /** Judged items with no person's number. */
  unchecked: number;
  minN: number;
  /** Absent when n is at least minN and there is no tolerance. */
  verdict?: "close" | "not-close" | "too-few";
  reasons: string[];
  /** Up to FURTHEST items where |judge - people| is largest, largest first and then by target id; items with no difference are left out. Absent when n is 0, when the verdict is close, or when every item has the same number from both. */
  furthest?: FurthestItem[];
}

/** One compared item: the judge's number, people's mean, and the difference judge minus people. */
export interface FurthestItem {
  targetId: string;
  /** The session the item belongs to, as the judge's score names it (the item itself for a session). */
  sessionId?: string;
  judge: number;
  people: number;
  diff: number;
}

/** How many items the report lists in furthest. */
export const FURTHEST = 20;

/** A pair from numberPairs: an item both scored. */
export interface NumberPair extends FurthestItem {
  /** Who gave people's numbers. */
  by: string[];
}

/** The default tolerance: 10% of a numeric score config's range, when it has both bounds. */
export function defaultTolerance(config: ScoreConfig | undefined): number | undefined {
  if (config?.dataType !== "numeric" || config.min === undefined || config.max === undefined) return undefined;
  return Math.round((config.max - config.min) * 0.1 * 1e9) / 1e9;
}

/** Whether `judge agreement` compares numbers: the score config is numeric, or every judge and person value in scope is a number. */
export function isNumberField(config: ScoreConfig | undefined, judgeScores: readonly Score[], humanScores: readonly Score[]): boolean {
  if (config?.dataType === "numeric") return true;
  return judgeScores.length > 0 && judgeScores.every((s) => typeof s.value === "number") && humanScores.every((s) => typeof s.value === "number");
}

const numeric = (s: Score): s is Score & { value: number } => s.dataType === "numeric" && typeof s.value === "number" && Number.isFinite(s.value);

/** The newest score per key, by time and then id. */
function newest(scores: readonly Score[], key: (s: Score) => string): Map<string, Score & { value: number }> {
  const out = new Map<string, Score & { value: number }>();
  for (const s of scores) {
    if (!numeric(s)) continue;
    const k = key(s);
    const prev = out.get(k);
    if (!prev || s.ts > prev.ts || (s.ts === prev.ts && s.id > prev.id)) out.set(k, s);
  }
  return out;
}

/**
 * Each item both scored, in target id order: the judge's newest number, people's mean of each
 * person's newest number, and the difference judge minus people.
 */
export function numberPairs(judgeScores: readonly Score[], humanScores: readonly Score[]): NumberPair[] {
  const judge = newest(judgeScores, (s) => s.targetId);
  const byItem = new Map<string, (Score & { value: number })[]>();
  for (const s of newest(humanScores, (x) => `${x.targetId}\0${x.by}`).values()) {
    const list = byItem.get(s.targetId) ?? [];
    list.push(s);
    byItem.set(s.targetId, list);
  }
  const out: NumberPair[] = [];
  for (const [targetId, j] of judge) {
    const hs = byItem.get(targetId);
    if (!hs) continue;
    const people = hs.reduce((a, s) => a + s.value, 0) / hs.length;
    const pair: NumberPair = { targetId, judge: j.value, people, diff: j.value - people, by: hs.map((s) => s.by) };
    if (j.sessionId !== undefined) pair.sessionId = j.sessionId;
    out.push(pair);
  }
  return out.sort((a, b) => byTarget(a, b));
}

const byTarget = (a: { targetId: string }, b: { targetId: string }) => (a.targetId < b.targetId ? -1 : a.targetId > b.targetId ? 1 : 0);

/**
 * The FURTHEST pairs with the largest |judge - people|, largest first and then by target id. A
 * pair with no difference (past the rounding in a difference such as 0.7 - 0.4) is left out: it
 * is not a disagreement to read.
 */
export function furthestPairs(pairs: readonly NumberPair[]): FurthestItem[] {
  const differ = pairs.filter((p) => Math.abs(p.diff) > 1e-9 * Math.max(1, Math.abs(p.judge), Math.abs(p.people)));
  const sorted = differ.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff) || byTarget(a, b));
  return sorted.slice(0, FURTHEST).map((p) => {
    const item: FurthestItem = { targetId: p.targetId, sessionId: p.sessionId, judge: p.judge, people: p.people, diff: p.diff };
    if (item.sessionId === undefined) delete item.sessionId;
    return item;
  });
}

/** The report for one number field and grain, from its judge and human scores (already narrowed to the grain's target and the sessions in scope). */
export function numberAgreement(judgeScores: readonly Score[], humanScores: readonly Score[], o: NumberAgreementOptions): NumberAgreementReport {
  const minN = o.minN ?? DEFAULT_MIN_N;
  const iters = o.iters ?? 2000;
  const alpha = o.alpha ?? 0.05;
  const judged = newest(judgeScores, (s) => s.targetId).size;
  const pairs = numberPairs(judgeScores, humanScores);
  const n = pairs.length;
  const people = new Set(pairs.flatMap((p) => p.by));
  const r: NumberAgreementReport = { kind: "number", name: o.name, grain: o.grain, judged, n, people: people.size, unchecked: judged - n, minN, reasons: [] };
  // Room for the rounding in a difference such as 0.7 - 0.4.
  const tol = o.tolerance;
  const close = (x: number) => tol !== undefined && x <= tol + 1e-9 * Math.max(1, Math.abs(tol));
  const abs = pairs.map((p) => Math.abs(p.diff));
  if (n > 0) {
    const meanAbs = abs.reduce((a, b) => a + b, 0) / n;
    const rand = mulberry32(o.seed ?? 0x5eed);
    const samples: number[] = [];
    for (let it = 0; it < iters; it++) {
      let sum = 0;
      for (let x = 0; x < n; x++) sum += abs[(rand() * n) | 0]!;
      samples.push(sum / n);
    }
    samples.sort((a, b) => a - b);
    r.meanAbsDiff = meanAbs;
    // As the κ CI does, the interval holds the point.
    r.meanAbsDiffCI = { lo: Math.min(meanAbs, quantileSorted(samples, alpha / 2)), hi: Math.max(meanAbs, quantileSorted(samples, 1 - alpha / 2)), level: 1 - alpha, iters };
    r.meanDiff = pairs.reduce((a, p) => a + p.diff, 0) / n;
  }
  if (tol !== undefined) {
    r.tolerance = tol;
    if (n > 0) r.within = abs.filter(close).length / n;
  }
  const items = o.grain === "session" ? "sessions" : "turns";
  if (n < minN) {
    r.verdict = "too-few";
    r.reasons.push(`${n === 0 ? "no" : `only ${n}`} ${n === 1 ? items.slice(0, -1) : items} ${n === 1 ? "has" : "have"} a number from the judge and from a person (need ${minN})`);
  } else if (tol === undefined) {
    r.reasons.push(`no tolerance to compare the difference with: pass one, or give the score config ${o.name} both a min and a max`);
  } else if (close(r.meanAbsDiffCI!.hi)) {
    r.verdict = "close";
  } else {
    r.verdict = "not-close";
    r.reasons.push(`the mean absolute difference's CI reaches ${round(r.meanAbsDiffCI!.hi)}, above the tolerance ${tol}`);
  }
  if (n > 0 && r.verdict !== "close") {
    const furthest = furthestPairs(pairs);
    if (furthest.length) r.furthest = furthest;
  }
  return r;
}

/** A number for text: at most three decimals. */
export const round = (x: number) => String(Math.round(x * 1000) / 1000);
