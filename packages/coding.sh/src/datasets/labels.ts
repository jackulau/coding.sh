// Case labels: the categorical and boolean scores a session had when it became a
// case (`dataset add --where` or `--session`), kept in the case's
// `metadata.labels` as `{name, source, value}`. An experiment copies them onto
// its runs and splits its pass rate by each label's values, so a change can be
// read per failure category. A label's key is `name@source`, as in the query
// language's `score.<name>@<source>`.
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
