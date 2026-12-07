// How far the labels `judge label` stores (source judge) agree with a person's labels of the
// same name (source human), on the sessions or turns that have both: Cohen's κ over every
// category with a bootstrap CI, precision and recall per category with the person as truth,
// the pairs most often confused, and a verdict against a κ threshold (`judge agreement`).
//
// A person's sample is often stratified by the judge's label (`review create --stratify`), so
// that rare categories get items. Each compared item then stands for N/n items of its judge
// category (N: the judge's labels in that category in scope, n: the compared ones), and
// agreement, κ and recall are weighted by it; the bootstrap resamples within each category.
// With every judged item compared the weights are equal and change nothing. A simple random
// sample has about equal weights, so weighting it by category (post-stratification) changes
// little.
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
}

export interface ConfusionPair {
  judge: string;
  human: string;
  count: number;
  /** Up to three of the items. */
  examples: { sessionId?: string; targetId: string }[];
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
  /** Percentile bootstrap CI of κ; with no disagreement, an exact lower bound and 1. */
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
  /** Items a person labelled that are not compared, by why. */
  excluded?: { noJudge?: number; judgeAbstained?: number; humanAbstained?: number; tied?: number; olderVersion?: number };
  /** When κ is below the threshold: the pairs of categories confused most, either way round. */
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
  if (total <= 0) return { po: NaN, pe: NaN, kappa: NaN };
  let pe = 0;
  for (let c = 0; c < k; c++) pe += (row[c]! / total) * (col[c]! / total);
  const po = agree / total;
  if (1 - pe < 1e-12) return { po, pe, kappa: NaN };
  const kappa = (po - pe) / (1 - pe);
  // Rounding po and pe apart can leave ±1e-16 where κ is 0; that printed as "-0.00".
  return { po, pe, kappa: Math.abs(kappa) < 1e-12 ? 0 : kappa };
}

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
  let ci: AgreementReport["kappaCI"];
  if (n > 0 && !Number.isNaN(kappa)) {
    if (pairs.every((p) => p.judge === p.human)) {
      // No disagreement: every resample is κ = 1, a CI of no width. Bound it by the exact
      // (Clopper-Pearson) lower limit on agreement with no misses, (α/2)^(1/n), as calibrate does.
      ci = { lo: Math.max(-1, ((alpha / 2) ** (1 / n) - pe) / (1 - pe)), hi: 1, level: 1 - alpha, iters: 0 };
    } else {
      // Resample within each judge category when the sample was stratified, else over all items.
      const strata = weighted ? cats.map((_, c) => pairs.flatMap((_p, i) => (js[i] === c ? [i] : []))).filter((s) => s.length) : [pairs.map((_p, i) => i)];
      const rand = mulberry32(o.seed ?? 0x5eed);
      const pick = new Int32Array(n);
      const samples: number[] = [];
      for (let it = 0; it < iters; it++) {
        let x = 0;
        for (const s of strata) for (let r = 0; r < s.length; r++) pick[x++] = s[(rand() * s.length) | 0]!;
        const kk = kappaOf(js, hs, ws, k, pick).kappa;
        if (!Number.isNaN(kk)) samples.push(kk);
      }
      samples.sort((a, b) => a - b);
      if (samples.length) ci = { lo: quantileSorted(samples, alpha / 2), hi: quantileSorted(samples, 1 - alpha / 2), level: 1 - alpha, iters };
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
    return row;
  });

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
