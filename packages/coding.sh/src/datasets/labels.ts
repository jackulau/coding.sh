// Case labels: the categorical and boolean scores a session had when it became a
// case (`dataset add --where` or `--session`), or when `dataset add --where` last
// matched it, kept in the case's `metadata.labels` as `{name, source, value}`. An
// experiment copies them onto its runs and splits its pass rate by each label's
// values, so a change can be read per failure category. A label's key is
// `name@source`, as in the query language's `score.<name>@<source>`.
import type { Score } from "../core/types.ts";
import { groupSummary } from "./kinds.ts";
import type { Case, KindSummary } from "./types.ts";

export interface CaseLabel {
  name: string;
  source: string;
  value: string | boolean;
}

export function labelKey(l: Pick<CaseLabel, "name" | "source">): string {
  return `${l.name}@${l.source}`;
}

/**
 * The labels in a session's scores: the newest categorical or boolean score for each
 * name and source, sorted by name, then source. Numeric and text scores are left out.
 */
export function caseLabels(scores: readonly Pick<Score, "id" | "name" | "source" | "dataType" | "value" | "ts">[]): CaseLabel[] {
  const newest = new Map<string, Pick<Score, "id" | "name" | "source" | "value" | "ts">>();
  for (const s of scores) {
    if (s.dataType !== "categorical" && s.dataType !== "boolean") continue;
    if (typeof s.value !== "string" && typeof s.value !== "boolean") continue;
    const key = labelKey(s);
    const cur = newest.get(key);
    if (!cur || s.ts > cur.ts || (s.ts === cur.ts && s.id > cur.id)) newest.set(key, s);
  }
  return [...newest.values()]
    .sort((a, b) => (a.name === b.name ? (a.source < b.source ? -1 : 1) : a.name < b.name ? -1 : 1))
    .map((s) => ({ name: s.name, source: s.source, value: s.value as string | boolean }));
}

/** A case's labels as label key → value (`true`/`false` for a boolean), from `metadata.labels`. Malformed entries are skipped; undefined when none is left. */
export function labelsOf(c: Pick<Case, "metadata">): Record<string, string> | undefined {
  const raw = c.metadata?.labels;
  if (!Array.isArray(raw)) return undefined;
  const entries: [string, string][] = [];
  for (const l of raw) {
    if (l === null || typeof l !== "object") continue;
    const { name, source, value } = l as Record<string, unknown>;
    if (typeof name !== "string" || !name || typeof source !== "string" || !source) continue;
    if (typeof value !== "string" && typeof value !== "boolean") continue;
    entries.push([labelKey({ name, source }), String(value)]);
  }
  // fromEntries defines own keys, so a value such as "__proto__" stays data.
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Copy each case's labels onto its runs, so a stored result can be split without the dataset. Runs of unlabelled cases are left as they are. */
export function stampLabels<R extends { caseId: string; labels?: Record<string, string> }>(runs: readonly R[], cases: readonly Pick<Case, "id" | "metadata">[]): R[] {
  const byCase = new Map<string, Record<string, string>>();
  for (const c of cases) {
    const l = labelsOf(c);
    if (l) byCase.set(c.id, l);
  }
  if (!byCase.size) return runs as R[];
  return runs.map((r) => {
    const l = byCase.get(r.caseId);
    return l && JSON.stringify(r.labels) !== JSON.stringify(l) ? { ...r, labels: l } : r;
  });
}

/** The least a run must say to be split by label. */
export interface LabelRun {
  caseId: string;
  labels?: Record<string, string>;
  pass: boolean;
  ungraded?: boolean;
}

/**
 * Pass rate per value of each label (label key → value → share), over graded runs, as
 * `summarizeKinds` computes it per kind. A case without a label is left out of that label.
 * Undefined when no run has a label.
 */
export function summarizeLabels(runs: readonly LabelRun[], trials: number, boot: { iters: number; seed: number } = { iters: 2000, seed: 0x5eed }): Record<string, Record<string, KindSummary>> | undefined {
  const groups = new Map<string, Map<string, LabelRun[]>>();
  for (const r of runs) {
    for (const [key, value] of Object.entries(r.labels ?? {})) {
      let byValue = groups.get(key);
      if (!byValue) groups.set(key, (byValue = new Map()));
      const list = byValue.get(value);
      if (list) list.push(r);
      else byValue.set(value, [r]);
    }
  }
  if (!groups.size) return undefined;
  return Object.fromEntries(
    [...groups.keys()].sort().map((key) => {
      const byValue = groups.get(key)!;
      return [key, Object.fromEntries([...byValue.keys()].sort().map((v) => [v, groupSummary(byValue.get(v)!, trials, boot)]))];
    }),
  );
}

/** One label value in an old-vs-new comparison, over its cases graded on both sides. */
export interface LabelComparison {
  /** Cases with this value graded on both sides. */
  paired: number;
  /** Mean per-case pass rate over those cases on A and on B. */
  a: number;
  b: number;
  /** Mean per-case B − A, with the comparison's paired interval. */
  diff: { mean: number; lo: number; hi: number };
}

/**
 * Split an old-vs-new comparison by each label's values, as `compareKinds` splits it by kind.
 * A case takes its labels from its runs on either side. When the sides disagree on a label (the
 * dataset's labels moved between the runs, as after `score recode` and `dataset add --where`),
 * the candidate's value wins, and `changed` counts those cases. `a` and `b` map case id → pass
 * rate over that side's graded trials, and `interval` is the comparison's paired bootstrap over
 * per-case differences. `labels` is undefined when no case graded on both sides has a label.
 */
export function compareLabels(
  runs: { a: readonly Pick<LabelRun, "caseId" | "labels">[]; b: readonly Pick<LabelRun, "caseId" | "labels">[] },
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>,
  interval: (caseIds: readonly string[], diffs: readonly number[]) => { mean: number; lo: number; hi: number },
): { labels?: Record<string, Record<string, LabelComparison>>; changed: number } {
  // label key → case id → value on each side. A side's runs carry the labels of one dataset version.
  const valueOf = new Map<string, Map<string, { a?: string; b?: string }>>();
  for (const [side, list] of [["a", runs.a], ["b", runs.b]] as const) {
    for (const r of list) {
      if (!a.has(r.caseId) || !b.has(r.caseId)) continue;
      for (const [key, value] of Object.entries(r.labels ?? {})) {
        let byCase = valueOf.get(key);
        if (!byCase) valueOf.set(key, (byCase = new Map()));
        const cur = byCase.get(r.caseId);
        if (cur) cur[side] = value;
        else byCase.set(r.caseId, { [side]: value });
      }
    }
  }
  const changed = new Set<string>();
  const out: [string, Record<string, LabelComparison>][] = [];
  for (const key of [...valueOf.keys()].sort()) {
    const groups = new Map<string, string[]>();
    for (const [id, sides] of valueOf.get(key)!) {
      if (sides.a !== undefined && sides.b !== undefined && sides.a !== sides.b) changed.add(id);
      const value = (sides.b ?? sides.a)!;
      const list = groups.get(value);
      if (list) list.push(id);
      else groups.set(value, [id]);
    }
    const values = [...groups.keys()].sort().map((value): [string, LabelComparison] => {
      const ids = groups.get(value)!.sort();
      const ra = ids.map((id) => a.get(id)!);
      const rb = ids.map((id) => b.get(id)!);
      const d = interval(
        ids,
        ids.map((_, i) => rb[i]! - ra[i]!),
      );
      return [value, { paired: ids.length, a: mean(ra), b: mean(rb), diff: { mean: d.mean, lo: d.lo, hi: d.hi } }];
    });
    out.push([key, Object.fromEntries(values)]);
  }
  const result: { labels?: Record<string, Record<string, LabelComparison>>; changed: number } = { changed: changed.size };
  if (out.length) result.labels = Object.fromEntries(out);
  return result;
}

function mean(xs: readonly number[]): number {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;
}

/** Cases per value of each label (label key → value → cases), for what `dataset add` prints. */
export function countLabels(cases: readonly Pick<Case, "metadata">[]): Record<string, Record<string, number>> {
  const counts = new Map<string, Map<string, number>>();
  for (const c of cases) {
    for (const [key, value] of Object.entries(labelsOf(c) ?? {})) {
      let byValue = counts.get(key);
      if (!byValue) counts.set(key, (byValue = new Map()));
      byValue.set(value, (byValue.get(value) ?? 0) + 1);
    }
  }
  return Object.fromEntries([...counts.keys()].sort().map((key) => [key, Object.fromEntries(byCount(counts.get(key)!, (x) => x))]));
}

/** Values with the most cases (`n`) first, then by value. */
export function byCount<T>(m: ReadonlyMap<string, T> | Record<string, T>, n: (x: T) => number): [string, T][] {
  const entries = m instanceof Map ? [...m.entries()] : Object.entries(m);
  return entries.sort((a, b) => n(b[1]) - n(a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
