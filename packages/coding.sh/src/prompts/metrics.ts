// Prompt-to-trace attribution metrics: joins local versioned prompts (FilePromptStore)
// with session metrics (loadMetricRows / totalsOf / loadSessionScores) by prompt_name and
// prompt_version so each prompt version shows its sessions, failures, cost, latency, and scores.
import type { IndexStore, MetricRow, SessionFilter } from "../core/types.ts";
import { andQuery, type Node, type Query } from "../query/where.ts";
import {
  loadMetricRows,
  loadSessionScores,
  parseMetricMeasure,
  scoreMeasureName,
  totalsOf,
  type MetricMeasure,
  type MetricTotals,
} from "../viewer/metrics.ts";
import { FilePromptStore, validatePromptSlug } from "./store.ts";
import type { PromptLabels } from "./types.ts";

export const UNVERSIONED = "(unversioned)";

const NUMERIC_VER_RE = /^[1-9]\d*$/;
const V_VER_RE = /^v([1-9]\d*)$/;

export interface PromptVersionMetrics {
  /** Version identifier (e.g. "v1", "v2"), custom version string, or "(unversioned)". */
  version: string;
  /** Active registry labels pointing at this version, sorted alphabetically. */
  labels: string[];
  /** True when this version exists in the local prompt registry. */
  registered: boolean;
  /** Session metrics summed across sessions attributed to this version. */
  totals: MetricTotals;
}

export interface PromptMetricsReport {
  prompt: string;
  registered: boolean;
  since: number;
  until: number;
  measure?: MetricMeasure;
  totals: MetricTotals;
  versions: PromptVersionMetrics[];
  truncated?: boolean;
}

export interface PromptMetricsOptions {
  since: number;
  until: number;
  where?: Query;
  filter?: Omit<SessionFilter, "limit" | "offset" | "since" | "until">;
  measure?: MetricMeasure | string;
  /** Include registered versions that have 0 attributed sessions in the window (default: true). */
  includeEmptyVersions?: boolean;
}

function labelsForVersion(labels: PromptLabels, version: string): string[] {
  return Object.entries(labels)
    .filter(([, v]) => v === version)
    .map(([k]) => k)
    .sort();
}

function canonicalVersion(
  raw: string | undefined,
  registeredVersions: ReadonlySet<string>,
  seenVVersions: ReadonlySet<string>,
): string {
  if (!raw) return UNVERSIONED;
  if (NUMERIC_VER_RE.test(raw)) {
    const v = `v${raw}`;
    if (registeredVersions.has(v) || seenVVersions.has(v)) return v;
  }
  return raw;
}

function compareVersionKeys(a: string, b: string): number {
  if (a === UNVERSIONED && b !== UNVERSIONED) return 1;
  if (b === UNVERSIONED && a !== UNVERSIONED) return -1;
  const ma = V_VER_RE.exec(a);
  const mb = V_VER_RE.exec(b);
  if (ma && mb) return Number(mb[1]) - Number(ma[1]);
  if (ma) return -1;
  if (mb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compute per-version session metrics for a prompt name, enriched with active registry labels
 * from `FilePromptStore`. Works for both locally registered prompts and traces that sent
 * `prompt_name` before registering the prompt locally.
 */
export async function computePromptMetrics(
  index: IndexStore,
  store: FilePromptStore,
  name: string,
  opts: PromptMetricsOptions,
): Promise<PromptMetricsReport> {
  const slug = validatePromptSlug(name);
  const measure = opts.measure !== undefined ? parseMetricMeasure(opts.measure) : undefined;
  const scoreName = measure !== undefined ? scoreMeasureName(measure) : undefined;

  const [history, labels] = await Promise.all([store.listVersions(slug), store.getLabels(slug)]);
  const registeredVersions = new Set(history.map((h) => h.version));
  const registered = registeredVersions.size > 0 || Object.keys(labels).length > 0;

  const promptClause: Node = {
    t: "cmp",
    key: "prompt",
    op: ":",
    values: [{ raw: slug, quoted: true, kind: "eq" }],
    at: 0,
  };
  const where = andQuery(opts.where ?? {}, promptClause);
  const loadSpec: { since: number; until: number; where: Query; filter?: Omit<SessionFilter, "limit" | "offset" | "since" | "until"> } = {
    since: opts.since,
    until: opts.until,
    where,
  };
  if (opts.filter !== undefined) loadSpec.filter = opts.filter;
  const { rows, truncated } = await loadMetricRows(index, loadSpec);
  const scores = scoreName !== undefined ? await loadSessionScores(index, scoreName, rows) : undefined;

  const seenVVersions = new Set<string>();
  for (const r of rows) {
    if (r.promptVersion && V_VER_RE.test(r.promptVersion)) seenVVersions.add(r.promptVersion);
  }

  const byVersion = new Map<string, MetricRow[]>();
  if (opts.includeEmptyVersions !== false) {
    for (const v of registeredVersions) byVersion.set(v, []);
  }
  for (const r of rows) {
    const key = canonicalVersion(r.promptVersion, registeredVersions, seenVVersions);
    const list = byVersion.get(key);
    if (list) list.push(r);
    else byVersion.set(key, [r]);
  }

  const keys = [...byVersion.keys()].sort(compareVersionKeys);
  const versions: PromptVersionMetrics[] = keys.map((version) => ({
    version,
    labels: labelsForVersion(labels, version),
    registered: registeredVersions.has(version),
    totals: totalsOf(byVersion.get(version)!, scores),
  }));

  const report: PromptMetricsReport = {
    prompt: slug,
    registered,
    since: opts.since,
    until: opts.until,
    totals: totalsOf(rows, scores),
    versions,
  };
  if (measure !== undefined) report.measure = measure;
  if (truncated) report.truncated = true;
  return report;
}
