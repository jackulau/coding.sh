// How far the labels `judge label` stores (source judge) agree with a person's labels of the
// same name (source human), on the sessions or turns that have both: Cohen's κ over every
// category with a bootstrap CI, precision and recall per category with the person as truth,
// the pairs most often confused, and a verdict against a κ threshold (`judge agreement`).
//
// A person's sample is often stratified by the judge's label (`review create --stratify`), so
// that rare categories get items. Each compared item then stands for N/n items of its judge
// category (N: the judge's labels in that category in scope, n: the compared ones), and
// agreement, κ and recall are weighted by it. The κ CI then draws each category's mix of the
// person's labels from its posterior (splitDraws) instead of resampling items. With
// every judged item compared the weights are equal and change nothing. A simple random sample
// has about equal weights, so weighting it by category (post-stratification) changes little.
//
// The checks also estimate how many items are really in each category, which a judge that is not
// trusted can't give. For a person category h, each judge category j with checks adds its checked
// items the person put in h, plus its unchecked items split the way its checks split:
// n_jh + (N_j − n_j) · n_jh / n_j. The CI takes the split from the same posterior draws as the κ
// CI, so a judge category with every item checked adds its count with no width. The judge's
// abstentions, and its categories with no check (unchecked), are not in the estimates.
//
// κ can clear the threshold while the judge gets one category wrong almost every time, when
// that category is small. A category with enough checks that a person mostly contradicts keeps
// the verdict from trusted (weakCategories).
//
// Several people: each person's latest label per item, then the most common value that is
// not "abstained". A tie is left out (excluded.tied), and so is an item every person marked
// "abstained" (excluded.humanAbstained). An item the judge abstained on is left out too
// (excluded.judgeAbstained), the way calibrate leaves out tied votes.
//
// Judge versions: each judge label carries the version of the prompt and model that gave it
// (labelVersion), and judge label stores every label of a run with the run's start time. When
// the labels in scope come from more than one run of different versions, only the newest run's
// labels count, and the report lists each version (versions). The newest run is the one with the
// most recent label time. Versions that share a label time are one run: a cascade (judge label
// --escalate-to) stores two. A label with no version is a version of its own (null). --by
// version or --by month adds a report for each version, or each UTC month of the label's time.
//
// The score config's categories (AgreementOptions.categories): a compared label, the judge's or
// a person's, whose value the config no longer has is listed (offConfig) and named in reasons.
// It still counts as before; a config that drops a category leaves the stored labels in it.
import type { IndexStore, Score, ScoreFilter } from "../core/types.ts";
import { listScores } from "../scores/scores.ts";
import { gamma } from "../stats/posterior.ts";
import { mulberry32 } from "../stats/prng.ts";
import { quantileSorted } from "../stats/summary.ts";
import { DEFAULT_KAPPA_THRESHOLD, DEFAULT_MIN_N } from "./calibrate.ts";
import { ABSTAINED } from "./label.ts";

export type Grain = "session" | "turn";

export interface AgreementOptions {
  name: string;
  grain: Grain;
  /** Minimum κ for "trusted". Default 0.6, as judge calibrate. */
  threshold?: number;
  /** Minimum compared items before κ counts. Default 20, as judge calibrate. */
  minN?: number;
  /** Bootstrap resamples for the κ CI. Default 2000. */
  iters?: number;
  seed?: number;
  /** The CI is 1 − alpha. Default 0.05. */
  alpha?: number;
  /** Also report each judge version, or each UTC month of the judge's label time (groups). */
  by?: AgreementBy;
  /** The categories of the score config named `name`. Compared labels outside them are listed (offConfig). */
  categories?: readonly string[];
}

export type AgreementBy = "version" | "month";

/** One judge version in scope, when there are several. */
export interface VersionCount {
  /** The judge version; null for labels stored without one. */
  version: string | null;
  /** Items in scope whose judge label has this version. */
  judged: number;
  /** In the newest run: only these versions count toward the verdict. */
  newest?: true;
}

/** The report for one version or month (--by), without the fields every group shares. */
export type AgreementGroup = { version?: string | null; month?: string } & Omit<AgreementReport, "name" | "grain" | "threshold" | "minN" | "versions" | "by" | "groups">;

export interface CategoryAgreement {
  category: string;
  /** Items the judge put in this category, in scope. */
  judged: number;
  /** Compared items the judge put here. */
  judge: number;
  /** Compared items the person put here. */
  human: number;
  /** Compared items both put here. */
  both: number;
  /** Of the compared items the judge put here, the share the person put here too. Absent when judge is 0. */
  precision?: number;
  /** Of the items the person put here, the share the judge put here too, weighted. Absent when human is 0. */
  recall?: number;
  /**
   * Judged items a person would put here: in each judge category with checks, the checked items
   * the person put here plus the rest split as its checks split. Unrounded. Absent when n is 0.
   */
  estimate?: number;
  /** CI of estimate, from draws of each judge category's split; iters 0 and no width when every item it covers was checked. */
  estimateCI?: { lo: number; hi: number; level: number; iters: number };
}

export interface ConfusionPair {
  judge: string;
  human: string;
  count: number;
  /**
   * Up to three of the items. At turn grain, `turn` is the number of the turn the item's prompt
   * event opens, as `show --turn` takes it; the CLI adds it (agreement leaves it out), and leaves it
   * out where the store has no turns view.
   */
  examples: { sessionId?: string; targetId: string; turn?: number }[];
}

export interface AgreementReport {
  name: string;
  grain: Grain;
  /** Items the judge labelled in scope, "abstained" included. */
  judged: number;
  /** Items with a label from the judge and from a person, compared. */
  n: number;
  /** People whose labels are on items the judge labelled. */
  people: number;
  /** Share of compared items both put in the same category (weighted). Absent when n is 0. */
  agreement?: number;
  /** Cohen's κ over every category (weighted). Absent when n is 0 or both used one category only. */
  kappa?: number;
  /** CI of κ: a percentile bootstrap, or on a stratified sample a draw per judge category from its posterior; with no disagreement, an exact lower bound and 1. */
  kappaCI?: { lo: number; hi: number; level: number; iters: number };
  /** True when the compared items stand for different numbers of judged items (a stratified sample). */
  weighted?: true;
  /** Each category the judge gave in scope or a person gave on a compared item. */
  categories: CategoryAgreement[];
  /** Judge and person disagree: the pairs, most frequent first. */
  confusions: ConfusionPair[];
  /** Values people gave that the judge never gave in scope. They count as disagreements. */
  outside?: { value: string; count: number }[];
  /** Items in scope the judge abstained on. */
  abstained?: number;
  /** Judged items in judge categories with no compared item, which the estimates leave out. Absent when 0, or when n is 0. */
  unchecked?: number;
  /** Items a person labelled that are not compared, by why. */
  excluded?: { noJudge?: number; judgeAbstained?: number; humanAbstained?: number; tied?: number; olderVersion?: number };
  /** When the verdict is not-trusted: the pairs of categories confused most, either way round. */
  confused?: { categories: [string, string]; count: number }[];
  /** With AgreementOptions.categories: values on compared labels that the config's categories leave out, with how many came from people and from the judge, most first. */
  offConfig?: { value: string; human: number; judge: number }[];
  threshold: number;
  minN: number;
  verdict: "trusted" | "not-trusted" | "too-few" | "undefined";
  reasons: string[];
  /** When the judge's labels in scope mix versions from more than one run: each version, oldest first. The report counts the newest run's only. */
  versions?: VersionCount[];
  /** With AgreementOptions.by: what the groups split by, and a report for each, oldest first. */
  by?: AgreementBy;
  groups?: AgreementGroup[];
}

interface Pair {
  targetId: string;
  sessionId?: string;
  judge: string;
  human: string;
}

const text = (s: Score) => String(s.value);

/** The newest score per key. */
function latest(scores: readonly Score[], key: (s: Score) => string): Map<string, Score> {
  const out = new Map<string, Score>();
  for (const s of scores) {
    const k = key(s);
    const prev = out.get(k);
    if (!prev || s.ts > prev.ts || (s.ts === prev.ts && s.id > prev.id)) out.set(k, s);
  }
  return out;
}

/** The most common value that is not "abstained", or why there is none. */
export function humanVote(values: readonly string[]): { value: string } | { none: "humanAbstained" | "tied" } {
  const counts = new Map<string, number>();
  for (const v of values) if (v !== ABSTAINED) counts.set(v, (counts.get(v) ?? 0) + 1);
  if (!counts.size) return { none: "humanAbstained" };
  const top = Math.max(...counts.values());
  const winners = [...counts].filter(([, n]) => n === top);
  return winners.length === 1 ? { value: winners[0]![0] } : { none: "tied" };
}

/**
 * The people's label of each item, as the comparison reads it: each person's newest label, then
 * the most common value that is not "abstained" (humanVote). An item with a tie, or that every
 * person marked "abstained", has none. The comment is the newest one among the labels with that
 * value. judge label --examples picks its examples from these.
 */
export function peopleLabels(humanScores: readonly Score[]): Map<string, { value: string; sessionId?: string; comment?: string }> {
  const byItem = new Map<string, Score[]>();
  for (const s of latest(humanScores, (x) => `${x.targetId}\0${x.by}`).values()) {
    const list = byItem.get(s.targetId) ?? [];
    list.push(s);
    byItem.set(s.targetId, list);
  }
  const out = new Map<string, { value: string; sessionId?: string; comment?: string }>();
  for (const [targetId, labels] of byItem) {
    const vote = humanVote(labels.map(text));
    if ("none" in vote) continue;
    const r: { value: string; sessionId?: string; comment?: string } = { value: vote.value };
    const sessionId = labels.find((s) => s.sessionId !== undefined)?.sessionId;
    if (sessionId !== undefined) r.sessionId = sessionId;
    const said = labels.filter((s) => text(s) === vote.value && s.comment?.trim()).sort((a, b) => b.ts - a.ts || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0))[0];
    if (said?.comment) r.comment = said.comment;
    out.set(targetId, r);
  }
  return out;
}

/** Weighted Cohen's κ from category indices; NaN when there is no weight or p_e is 1. */
function kappaOf(js: ArrayLike<number>, hs: ArrayLike<number>, ws: ArrayLike<number>, k: number, pick?: ArrayLike<number>): { po: number; pe: number; kappa: number } {
  const row = new Float64Array(k);
  const col = new Float64Array(k);
  let total = 0;
  let agree = 0;
  const n = pick ? pick.length : js.length;
  for (let x = 0; x < n; x++) {
    const i = pick ? pick[x]! : x;
    const w = ws[i]!;
    total += w;
    row[js[i]!]! += w;
    col[hs[i]!]! += w;
    if (js[i] === hs[i]) agree += w;
  }
  return kappaFrom(row, col, agree, total, k);
}

/** Cohen's κ from a k × k table of weights, judge category by row (cells[j * k + h]). */
function kappaOfCells(cells: Float64Array, k: number): { po: number; pe: number; kappa: number } {
  const row = new Float64Array(k);
  const col = new Float64Array(k);
  let total = 0;
  let agree = 0;
  for (let j = 0; j < k; j++) {
    for (let h = 0; h < k; h++) {
      const w = cells[j * k + h]!;
      total += w;
      row[j]! += w;
      col[h]! += w;
      if (j === h) agree += w;
    }
  }
  return kappaFrom(row, col, agree, total, k);
}

/** κ from the weight in each judge category (row) and person category (col), the weight on which they agree, and the total. */
function kappaFrom(row: Float64Array, col: Float64Array, agree: number, total: number, k: number): { po: number; pe: number; kappa: number } {
  if (total <= 0) return { po: NaN, pe: NaN, kappa: NaN };
  let pe = 0;
  for (let c = 0; c < k; c++) pe += (row[c]! / total) * (col[c]! / total);
  const po = agree / total;
  if (1 - pe < 1e-12) return { po, pe, kappa: NaN };
  const kappa = (po - pe) / (1 - pe);
  // Rounding po and pe apart can leave ±1e-16 where κ is 0; that printed as "-0.00".
  return { po, pe, kappa: Math.abs(kappa) < 1e-12 ? 0 : kappa };
}

/**
 * Draws of how a person splits each judge category c in `strata`, given its checks (counts,
 * c * k + h). Resampling items within a judge category adds no variance when its checks all
 * agree or all disagree, so a κ CI made that way had no width. Instead, each draw takes the mix
 * of the person's categories within c from its posterior, Dirichlet(count[c][h] + prior[h]),
 * and passes `each` the unnormalized gamma draws (g, c * k + h) and their sum per c: the share is
 * g / sum. The prior gives ½ to c itself and splits ½ over the other categories, so the share
 * that agrees is Beta(agree + ½, disagree + ½) (Jeffreys) however many categories there are;
 * ½ on every category would add k/2 items to each category and pull κ down as k grows.
 * The κ CI on a stratified sample and the CI of each category's estimate use the same draws.
 */
function splitDraws(counts: Float64Array, strata: readonly number[], k: number, iters: number, rand: () => number, each: (g: Float64Array, sum: Float64Array) => void): void {
  const g = new Float64Array(k * k);
  const sum = new Float64Array(k);
  for (let it = 0; it < iters; it++) {
    for (const c of strata) {
      sum[c] = 0;
      for (let h = 0; h < k; h++) {
        g[c * k + h] = gamma(counts[c * k + h]! + (h === c ? 0.5 : 0.5 / (k - 1)), rand);
        sum[c]! += g[c * k + h]!;
      }
    }
    each(g, sum);
  }
}

// A judge category with at least MIN_CATEGORY_CHECKS compared items, where the person agrees
// with fewer than MIN_CATEGORY_PRECISION of them, keeps the verdict from trusted: the judge's
// label there is wrong more often than right. κ can still clear the threshold when the category
// is small next to the others. Below 5 checks one or two odd items decide the share.
const MIN_CATEGORY_CHECKS = 5;
const MIN_CATEGORY_PRECISION = 0.5;

/** The judge categories that keep a verdict from trusted (MIN_CATEGORY_CHECKS, MIN_CATEGORY_PRECISION). */
export function weakCategories(categories: readonly CategoryAgreement[]): CategoryAgreement[] {
  return categories.filter((c) => c.judge >= MIN_CATEGORY_CHECKS && c.both < MIN_CATEGORY_PRECISION * c.judge);
}

/** Why a weak category keeps the verdict from trusted, in the report's reasons and the printed verdict. */
export const weakCategoryText = (c: CategoryAgreement): string => `the judge's ${c.category} labels match a person in ${c.both} of ${c.judge} checks`;

/** A judge label's version key: null when it was stored without one. */
const versionOf = (s: Score): string | null => s.judgeVersion ?? null;

/** The UTC month of a judge label's time, as YYYY-MM. */
export function monthOf(ts: number): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "unknown" : d.toISOString().slice(0, 7);
}

/**
 * The versions of the judge's labels, joined into runs: versions with a label stored at the same
 * time are one run (a cascade). Runs come oldest first, by their most recent label.
 */
function runsOf(labels: readonly Score[]): { versions: (string | null)[]; last: number }[] {
  const parent = new Map<string | null, string | null>();
  const find = (v: string | null): string | null => {
    let r = v;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(v, r);
    return r;
  };
  const atTs = new Map<number, string | null>();
  for (const s of labels) {
    const v = versionOf(s);
    if (!parent.has(v)) parent.set(v, v);
    const other = atTs.get(s.ts);
    if (other === undefined) atTs.set(s.ts, v);
    else {
      const a = find(other);
      const b = find(v);
      if (a !== b) parent.set(a, b);
    }
  }
  const runs = new Map<string | null, { versions: (string | null)[]; last: number }>();
  const last = new Map<string | null, number>();
  for (const s of labels) last.set(versionOf(s), Math.max(last.get(versionOf(s)) ?? -Infinity, s.ts));
  for (const v of parent.keys()) {
    const root = find(v);
    const run = runs.get(root) ?? { versions: [], last: -Infinity };
    run.versions.push(v);
    run.last = Math.max(run.last, last.get(v)!);
    runs.set(root, run);
  }
  return [...runs.values()].sort((a, b) => a.last - b.last);
}

/** Version keys in a fixed order: by their most recent label, then by name; null (no version) sorts as "". */
function versionOrder(labels: readonly Score[]): (string | null)[] {
  const last = new Map<string | null, number>();
  for (const s of labels) last.set(versionOf(s), Math.max(last.get(versionOf(s)) ?? -Infinity, s.ts));
  return [...last.keys()].sort((a, b) => last.get(a)! - last.get(b)! || ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0));
}

/**
 * The report for one label name and grain, from its judge scores and human scores (already
 * narrowed to the grain's target and to the sessions in scope). When the judge's labels come
 * from more than one run of different versions, only the newest run's count (versions).
 */
export function agreement(judgeScores: readonly Score[], humanScores: readonly Score[], o: AgreementOptions): AgreementReport {
  const judgeBy = latest(judgeScores, (s) => s.targetId);
  const labels = [...judgeBy.values()];
  const runs = runsOf(labels);
  let r: AgreementReport;
  if (runs.length > 1) {
    const newest = new Set(runs.at(-1)!.versions);
    const keep = new Map([...judgeBy].filter(([, s]) => newest.has(versionOf(s))));
    const older = new Set([...judgeBy.keys()].filter((id) => !keep.has(id)));
    r = compare(keep, humanScores, o, older);
    const counts = new Map<string | null, number>();
    for (const s of labels) counts.set(versionOf(s), (counts.get(versionOf(s)) ?? 0) + 1);
    r.versions = versionOrder(labels).map((version) => {
      const v: VersionCount = { version, judged: counts.get(version)! };
      if (newest.has(version)) v.newest = true;
      return v;
    });
    const count = (n: number) => `${n} ${o.grain}${n === 1 ? "" : "s"}`;
    r.reasons.push(
      `the judge's labels mix ${r.versions.length} versions: only the labels of the newest run count (${[...newest].map((v) => v ?? "no version").join(" and ")}, on ${count(keep.size)}); ${count(older.size)} with an older label ${older.size === 1 ? "is" : "are"} left out`,
    );
  } else r = compare(judgeBy, humanScores, o);
  if (o.by) {
    const by = o.by;
    const keyOf = (s: Score) => (by === "version" ? versionOf(s) : monthOf(s.ts));
    const order = by === "version" ? versionOrder(labels) : [...new Set(labels.map((s) => monthOf(s.ts)))].sort();
    r.by = by;
    r.groups = order.map((key) => {
      const mine = new Map([...judgeBy].filter(([, s]) => keyOf(s) === key));
      const others = new Set([...judgeBy.keys()].filter((id) => !mine.has(id)));
      const { name: _n, grain: _g, threshold: _t, minN: _m, ...rest } = compare(mine, humanScores, o, others, false);
      return by === "version" ? { version: key, ...rest } : { month: key as string, ...rest };
    });
  }
  return r;
}

/**
 * The report on one set of judge labels (the newest per item). Human labels on `others` (items
 * whose judge label is left out) are not compared; with `countOthers` they count as
 * excluded.olderVersion.
 */
function compare(judgeBy: ReadonlyMap<string, Score>, humanScores: readonly Score[], o: AgreementOptions, others?: ReadonlySet<string>, countOthers = true): AgreementReport {
  const threshold = o.threshold ?? DEFAULT_KAPPA_THRESHOLD;
  const minN = o.minN ?? DEFAULT_MIN_N;
  const iters = o.iters ?? 2000;
  const alpha = o.alpha ?? 0.05;

  const population = new Map<string, number>();
  let abstained = 0;
  for (const s of judgeBy.values()) {
    const v = text(s);
    if (v === ABSTAINED) abstained++;
    else population.set(v, (population.get(v) ?? 0) + 1);
  }

  // Each person's newest label per item, grouped by item.
  const byItem = new Map<string, Score[]>();
  for (const s of latest(humanScores, (x) => `${x.targetId}\0${x.by}`).values()) {
    const list = byItem.get(s.targetId) ?? [];
    list.push(s);
    byItem.set(s.targetId, list);
  }
  const excluded = { noJudge: 0, judgeAbstained: 0, humanAbstained: 0, tied: 0, olderVersion: 0 };
  const people = new Set<string>();
  const pairs: Pair[] = [];
  for (const [targetId, labels] of byItem) {
    const j = judgeBy.get(targetId);
    if (!j) {
      if (!others?.has(targetId)) excluded.noJudge++;
      else if (countOthers) excluded.olderVersion++;
      continue;
    }
    for (const s of labels) people.add(s.by);
    if (text(j) === ABSTAINED) {
      excluded.judgeAbstained++;
      continue;
    }
    const vote = humanVote(labels.map(text));
    if ("none" in vote) {
      excluded[vote.none]++;
      continue;
    }
    const p: Pair = { targetId, judge: text(j), human: vote.value };
    const sessionId = j.sessionId ?? labels.find((s) => s.sessionId !== undefined)?.sessionId;
    if (sessionId !== undefined) p.sessionId = sessionId;
    pairs.push(p);
  }
  // A fixed order, so the bootstrap gives the same CI whatever order the store lists scores in.
  pairs.sort((a, b) => (a.targetId < b.targetId ? -1 : a.targetId > b.targetId ? 1 : 0));
  const n = pairs.length;

  // Every category: the judge's in scope, then values only people gave.
  const compared = (k: "judge" | "human", c: string) => pairs.filter((p) => p[k] === c).length;
  const cats = [...new Set([...population.keys(), ...pairs.map((p) => p.human)])].sort(
    (a, b) => (population.get(b) ?? 0) - (population.get(a) ?? 0) || compared("human", b) - compared("human", a) || (a < b ? -1 : a > b ? 1 : 0),
  );
  const index = new Map(cats.map((c, i) => [c, i]));
  const k = cats.length;
  const js = Int32Array.from(pairs, (p) => index.get(p.judge)!);
  const hs = Int32Array.from(pairs, (p) => index.get(p.human)!);
  // Each item stands for N/n judged items of its judge category.
  const nJudge = new Float64Array(k);
  for (const j of js) nJudge[j]!++;
  const weightOf = (c: number) => (population.get(cats[c]!) ?? 0) / nJudge[c]!;
  const ws = Float64Array.from(js, (j) => weightOf(j));
  const used = [...new Set(js)].map(weightOf);
  const weighted = used.length > 1 && Math.max(...used) / Math.min(...used) - 1 > 1e-9;
  if (!weighted) ws.fill(1);

  const { po, pe, kappa } = kappaOf(js, hs, ws, k);
  const allAgree = pairs.every((p) => p.judge === p.human);

  // How a person split each judge category's checks (j * k + h), and the judge categories with
  // checks, in category order so the draws depend on the counts alone.
  const counts = new Float64Array(k * k);
  for (let i = 0; i < n; i++) counts[js[i]! * k + hs[i]!]!++;
  const strata = Array.from({ length: k }, (_, c) => c).filter((c) => nJudge[c]! > 0);
  const judgedIn = Float64Array.from(cats, (c) => population.get(c) ?? 0);
  // Each category's estimate: the checked items count as they are, the rest as the checks split.
  const estimate = new Float64Array(k);
  for (const c of strata) for (let h = 0; h < k; h++) estimate[h]! += counts[c * k + h]! + ((judgedIn[c]! - nJudge[c]!) * counts[c * k + h]!) / nJudge[c]!;
  // One set of draws for both CIs: κ's on a stratified sample, and each estimate's whenever a
  // judge category has unchecked items. Without them the estimates are exact.
  const kappaFromDraws = n > 0 && !Number.isNaN(kappa) && !allAgree && weighted;
  const estimateDraws = strata.some((c) => judgedIn[c]! > nJudge[c]!) ? Array.from({ length: k }, () => new Float64Array(iters)) : undefined;
  const drawnKappas: number[] = [];
  if (kappaFromDraws || estimateDraws) {
    const cells = new Float64Array(k * k);
    let it = 0;
    splitDraws(counts, strata, k, iters, mulberry32(o.seed ?? 0x5eed), (g, sum) => {
      if (kappaFromDraws) {
        // Cell (c, h): c's judged items times the share drawn for h.
        cells.fill(0);
        for (const c of strata) for (let h = 0; h < k; h++) cells[c * k + h] = (judgedIn[c]! * g[c * k + h]!) / sum[c]!;
        const kk = kappaOfCells(cells, k).kappa;
        if (!Number.isNaN(kk)) drawnKappas.push(kk);
      }
      if (estimateDraws) {
        for (let h = 0; h < k; h++) {
          let e = 0;
          for (const c of strata) e += counts[c * k + h]! + ((judgedIn[c]! - nJudge[c]!) * g[c * k + h]!) / sum[c]!;
          estimateDraws[h]![it] = e;
        }
      }
      it++;
    });
  }

  let ci: AgreementReport["kappaCI"];
  if (n > 0 && !Number.isNaN(kappa)) {
    if (allAgree) {
      // No disagreement: every resample is κ = 1, a CI of no width. Bound it by the exact
      // (Clopper-Pearson) lower limit on agreement with no misses, (α/2)^(1/n), as calibrate does.
      ci = { lo: Math.max(-1, ((alpha / 2) ** (1 / n) - pe) / (1 - pe)), hi: 1, level: 1 - alpha, iters: 0 };
    } else {
      // A stratified sample: a draw per judge category from its posterior (splitDraws). A simple
      // random one: the percentile bootstrap over all items, which has width whenever some items
      // agree and some do not.
      let samples: number[];
      if (weighted) samples = drawnKappas;
      else {
        const rand = mulberry32(o.seed ?? 0x5eed);
        const pick = new Int32Array(n);
        samples = [];
        for (let it = 0; it < iters; it++) {
          for (let x = 0; x < n; x++) pick[x] = (rand() * n) | 0;
          const kk = kappaOf(js, hs, ws, k, pick).kappa;
          if (!Number.isNaN(kk)) samples.push(kk);
        }
      }
      samples.sort((a, b) => a - b);
      // The interval holds κ itself: with most categories in full agreement, every posterior draw
      // falls a little below it, as a Jeffreys interval for x of x stops short of 1.
      if (samples.length) ci = { lo: Math.min(kappa, quantileSorted(samples, alpha / 2)), hi: Math.max(kappa, quantileSorted(samples, 1 - alpha / 2)), level: 1 - alpha, iters };
    }
  }

  // Weighted cells for recall: cell[j][h].
  const cell = Array.from({ length: k }, () => new Float64Array(k));
  for (let i = 0; i < n; i++) cell[js[i]!]![hs[i]!]! += ws[i]!;
  const categories: CategoryAgreement[] = cats.map((c, ci2) => {
    const judge = nJudge[ci2]!;
    const human = compared("human", c);
    const both = pairs.filter((p) => p.judge === c && p.human === c).length;
    const row: CategoryAgreement = { category: c, judged: population.get(c) ?? 0, judge, human, both };
    if (judge > 0) row.precision = both / judge;
    if (human > 0) {
      let col = 0;
      for (let j = 0; j < k; j++) col += cell[j]![ci2]!;
      row.recall = cell[ci2]![ci2]! / col;
    }
    if (n > 0) {
      const point = estimate[ci2]!;
      row.estimate = point;
      // As the κ CI does, the interval holds the point: with every check of a category agreeing,
      // each draw puts a little of it elsewhere, so all of them fall short of the point.
      const draws = estimateDraws && Array.from(estimateDraws[ci2]!).sort((a, b) => a - b);
      row.estimateCI = draws
        ? { lo: Math.min(point, quantileSorted(draws, alpha / 2)), hi: Math.max(point, quantileSorted(draws, 1 - alpha / 2)), level: 1 - alpha, iters }
        : { lo: point, hi: point, level: 1 - alpha, iters: 0 };
    }
    return row;
  });
  // Judged items in judge categories with no check: no split to estimate them from.
  const unchecked = n > 0 ? cats.reduce((sum, _, c) => sum + (nJudge[c] ? 0 : judgedIn[c]!), 0) : 0;

  const confusionMap = new Map<string, ConfusionPair>();
  for (const p of pairs) {
    if (p.judge === p.human) continue;
    const key = `${p.judge}\0${p.human}`;
    const c = confusionMap.get(key) ?? { judge: p.judge, human: p.human, count: 0, examples: [] };
    c.count++;
    if (c.examples.length < 3) c.examples.push(p.sessionId !== undefined ? { sessionId: p.sessionId, targetId: p.targetId } : { targetId: p.targetId });
    confusionMap.set(key, c);
  }
  const byCount = <T extends { count: number }>(name: (x: T) => string) => (a: T, b: T) => b.count - a.count || (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0);
  const confusions = [...confusionMap.values()].sort(byCount((x) => `${x.judge}\0${x.human}`));

  const reasons: string[] = [];
  const items = o.grain === "session" ? "sessions" : "turns";
  let verdict: AgreementReport["verdict"];
  if (n < minN) {
    verdict = "too-few";
    reasons.push(`${n === 0 ? "no" : `only ${n}`} ${n === 1 ? items.slice(0, -1) : items} ${n === 1 ? "has" : "have"} a label from the judge and from a person (need ${minN})`);
  } else if (Number.isNaN(kappa)) {
    verdict = "undefined";
    reasons.push("κ is undefined: the judge and the people each used one category only; label items from more categories");
  } else if (kappa < threshold) {
    verdict = "not-trusted";
    reasons.push(`κ = ${kappa.toFixed(2)} is below the ${threshold} threshold`);
  } else if (weakCategories(categories).length) {
    verdict = "not-trusted";
    for (const c of weakCategories(categories)) reasons.push(weakCategoryText(c));
  } else {
    verdict = "trusted";
    if (ci && ci.lo < threshold) reasons.push(`the κ CI's lower bound ${ci.lo.toFixed(2)} is below ${threshold}: label more ${items} to tighten it`);
  }
  // The pairs of categories confused most, either way round: what to merge or define better.
  let confused: AgreementReport["confused"];
  if (verdict === "not-trusted") {
    const mixed = new Map<string, { categories: [string, string]; count: number }>();
    for (const c of confusions) {
      const pair: [string, string] = c.judge < c.human ? [c.judge, c.human] : [c.human, c.judge];
      const key = pair.join("\0");
      const m = mixed.get(key) ?? { categories: pair, count: 0 };
      m.count += c.count;
      mixed.set(key, m);
    }
    const top = [...mixed.values()].sort(byCount((x) => x.categories.join("\0"))).slice(0, 3);
    if (top.length) confused = top;
  }
  const outside = cats.filter((c) => !population.has(c)).map((value) => ({ value, count: compared("human", value) }));
  const ex = Object.fromEntries(Object.entries(excluded).filter(([, v]) => v > 0));
  // Compared labels whose value the score config no longer has: they count as before, and are named.
  let offConfig: AgreementReport["offConfig"];
  if (o.categories) {
    const kept = new Set(o.categories);
    const off = cats.filter((c) => !kept.has(c)).map((value) => ({ value, human: compared("human", value), judge: compared("judge", value) }));
    if (off.length) {
      offConfig = off.sort((a, b) => b.human + b.judge - (a.human + a.judge) || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
      const on = pairs.filter((p) => !kept.has(p.human) || !kept.has(p.judge)).length;
      const labels = offConfig.reduce((n, x) => n + x.human + x.judge, 0);
      const from = (x: { human: number; judge: number }) => [x.human ? `${x.human} from people` : "", x.judge ? `${x.judge} from the judge` : ""].filter(Boolean).join(", ");
      reasons.push(
        `${on} compared ${on === 1 ? items.slice(0, -1) : items} ${on === 1 ? "has" : "have"} ${labels === 1 ? "a label" : "labels"} outside the categories of the score config ${o.name}: ${offConfig.map((x) => `${x.value} (${from(x)})`).join(", ")}; relabel ${labels === 1 ? "it" : "them"}, or add the ${offConfig.length === 1 ? "category" : "categories"} back to the config`,
      );
    }
  }

  // Built in this order so --json keeps it; a field with nothing to report is left out.
  const r: Partial<AgreementReport> = { name: o.name, grain: o.grain, judged: judgeBy.size, n, people: people.size };
  if (n > 0) r.agreement = po;
  if (!Number.isNaN(kappa)) r.kappa = kappa;
  if (ci) r.kappaCI = ci;
  if (weighted) r.weighted = true;
  r.categories = categories;
  r.confusions = confusions;
  if (outside.length) r.outside = outside;
  if (abstained) r.abstained = abstained;
  if (unchecked) r.unchecked = unchecked;
  if (Object.keys(ex).length) r.excluded = ex;
  if (confused) r.confused = confused;
  if (offConfig) r.offConfig = offConfig;
  Object.assign(r, { threshold, minN, verdict, reasons });
  return r as AgreementReport;
}

export interface ReadLabelsOptions {
  name: string;
  /** Default: the grain of the judge's labels, sessions when it has both. */
  grain?: Grain;
  /** Only items in these sessions. */
  sessions?: ReadonlySet<string>;
}

/**
 * The judge's and the people's scores named `name` at one grain, in scope. `otherGrain` counts
 * the judge's labels at the other grain, so a caller can say when they are there instead.
 */
export async function readLabels(index: IndexStore, o: ReadLabelsOptions): Promise<{ grain: Grain; judge: Score[]; human: Score[]; otherGrain: number }> {
  const read = (f: ScoreFilter) => listScores(index, { name: o.name, ...f });
  const inScope = (s: Score) => !o.sessions || (s.sessionId !== undefined && o.sessions.has(s.sessionId));
  const judgeAll = (await read({ source: "judge" })).filter(inScope);
  const onSessions = judgeAll.filter((s) => s.target === "session");
  const onTurns = judgeAll.filter((s) => s.target === "event");
  const grain = o.grain ?? (onSessions.length || !onTurns.length ? "session" : "turn");
  const target = grain === "session" ? "session" : "event";
  const human = (await read({ source: "human", target })).filter(inScope);
  return { grain, judge: grain === "session" ? onSessions : onTurns, human, otherGrain: grain === "session" ? onTurns.length : onSessions.length };
}
