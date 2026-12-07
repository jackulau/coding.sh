// Time-bucketed metrics over sessions: sessions, failures, cost, tokens, tool
// calls and errors, model calls and latency, per day or week, split by agent,
// model, repo, flag, prompt or a score's values. One engine behind
// GET /api/metrics, the viewer's Metrics page and `coding.sh stats`.
//
// Both store paths reduce each session to a MetricRow first (SQLite reads only
// those numbers with json_extract; other stores map listSessions rows), and the
// sums happen here, so the two paths agree to the last digit.
import { isFailureFlag } from "../core/failure-flags.ts";
import type { IndexStore, MetricRow, SessionFilter } from "../core/types.ts";
import { assertScoresKept, scoreValuesBySession, sessionMatcher } from "../query/run.ts";
import { repoGroup, SCORE_NAME_RE, SCORE_SOURCE_LIST, type Query, type ScoreRef } from "../query/where.ts";
import type { Session } from "../schema/index.ts";
import { NAME_RE, ScoreError, scoreNumber } from "../scores/scores.ts";

export const METRIC_GROUPS = ["agent", "model", "repo", "flag", "prompt"] as const;
export type BuiltinMetricGroup = (typeof METRIC_GROUPS)[number];
/** `score:<name>` or `score:<name>@<source>`: one group per value of that score. */
export type ScoreMetricGroup = `score:${string}`;
export type MetricGroup = BuiltinMetricGroup | ScoreMetricGroup;
export const METRIC_BUCKETS = ["day", "week"] as const;
export type MetricBucket = (typeof METRIC_BUCKETS)[number];

/** Per-bucket measures, in the order `coding.sh stats` lists them. */
export const METRIC_MEASURES = ["sessions", "failures", "failure-rate", "cost", "tokens", "tool-calls", "tool-errors", "tool-error-rate", "llm-calls", "llm-p95", "ttft-p50"] as const;
export type BuiltinMetricMeasure = (typeof METRIC_MEASURES)[number];
export type ScoreMetricMeasure = `score:${string}`;
export type MetricMeasure = BuiltinMetricMeasure | ScoreMetricMeasure;

/** Returns `<name>` when `m` is a valid `score:<name>` measure, else undefined. */
export function scoreMeasureName(m: string): string | undefined {
  if (!m.startsWith("score:")) return undefined;
  const name = m.slice("score:".length);
  return NAME_RE.test(name) ? name : undefined;
}

/** Validates a built-in measure or `score:<name>`, or throws MetricsError. */
export function parseMetricMeasure(raw: string): MetricMeasure {
  if ((METRIC_MEASURES as readonly string[]).includes(raw)) return raw as BuiltinMetricMeasure;
  if (raw.startsWith("score:")) {
    const name = raw.slice("score:".length);
    if (!NAME_RE.test(name)) throw new MetricsError("score measure name must be 1-100 chars of [A-Za-z0-9_.:/-]");
    return raw as ScoreMetricMeasure;
  }
  throw new MetricsError(`measure must be one of ${METRIC_MEASURES.join(", ")}, or score:<name>`);
}

export const DAY_MS = 86_400_000;
/** Most buckets one query returns (a bit over a year of days). */
export const MAX_BUCKETS = 400;
/** Most series a split returns; the rest add up in "other" ("(other)" for a score split). */
export const MAX_GROUPS = 6;
/** Most sessions the scan fallback reads. */
export const METRICS_SCAN_CAP = 100_000;
export const OTHER = "other";
/** The rollup's key in a score split, where "other" is a common category. */
export const SCORE_OTHER = "(other)";
export const NONE = "(none)";

/** The score a `score:<name>[@<source>]` group splits by, else undefined. */
export function scoreGroupRef(by: string): ScoreRef | undefined {
  if (!by.startsWith("score:")) return undefined;
  const rest = by.slice("score:".length);
  const at = rest.indexOf("@");
  const name = at < 0 ? rest : rest.slice(0, at);
  if (!SCORE_NAME_RE.test(name)) return undefined;
  if (at < 0) return { name };
  const source = SCORE_SOURCE_LIST.find((s) => s === rest.slice(at + 1).toLowerCase());
  return source ? { name, source } : undefined;
}

/**
 * Validates a group: one of METRIC_GROUPS, or score:<name> with an optional @<source> (the source
 * in lower case). Throws MetricsError naming `label`, the caller's parameter or flag.
 */
export function parseMetricGroup(raw: string, label = "by"): MetricGroup {
  const builtin = METRIC_GROUPS.find((g) => g === raw);
  if (builtin) return builtin;
  if (!raw.startsWith("score:")) throw new MetricsError(`${label} must be one of ${METRIC_GROUPS.join(", ")}, or score:<name>, got ${JSON.stringify(raw)}`);
  const ref = scoreGroupRef(raw);
  if (ref) return `score:${ref.name}${ref.source ? `@${ref.source}` : ""}`;
  const rest = raw.slice("score:".length);
  const at = rest.indexOf("@");
  const name = at < 0 ? rest : rest.slice(0, at);
  if (!SCORE_NAME_RE.test(name)) throw new MetricsError(`${label} ${raw}: a score name is 1 to 100 letters, digits and _ . : / -`);
  throw new MetricsError(`${label} ${raw}: the source must be one of ${SCORE_SOURCE_LIST.join(", ")}`);
}

export class MetricsError extends Error {
  readonly reason = "invalid_params";
  /** Set when the range needs more than MAX_BUCKETS buckets of this size, so a caller can name its own flags. */
  readonly tooManyBuckets?: MetricBucket;
  constructor(message: string, opts: { tooManyBuckets?: MetricBucket } = {}) {
    super(message);
    this.name = "MetricsError";
    if (opts.tooManyBuckets) this.tooManyBuckets = opts.tooManyBuckets;
  }
}

export interface MetricsSpec {
  /** Start of the range, ms (inclusive). Rounded down to its bucket. */
  since: number;
  /** End of the range, ms (exclusive). */
  until: number;
  bucket: MetricBucket;
  by?: MetricGroup;
  /** Minutes to add to local time to get UTC (Date#getTimezoneOffset): buckets start at local midnight. Default 0 (UTC). */
  tzOffsetMin?: number;
  /** Sessions must match this query too. */
  where?: Query;
  /**
   * project, top-level only (parentSessionId: null), …; since/until come from the spec.
   * Top-level only counts top-level sessions, and adds each subagent's cost, tokens,
   * tool calls and model calls to the top-level session it ran under, and ranks its
   * model-call latency with the top session's (rollUpSubagents).
   */
  filter?: Omit<SessionFilter, "limit" | "offset" | "since" | "until">;
  maxGroups?: number;
  /** Optional measure: a built-in measure or `score:<name>` to also compute per-bucket score averages. */
  measure?: MetricMeasure;
}

/** Sums over a set of sessions. Rates and percentiles are absent when there is nothing to divide or rank. */
export interface MetricTotals {
  sessions: number;
  /** Sessions with a failure flag (core/failure-flags.ts: tags such as `skill:pdf` and context flags such as `compaction` are not failures). */
  failures: number;
  failureRate?: number;
  /** Reported or estimated cost of the priced sessions. */
  costUsd: number;
  /** The part of costUsd estimated from list prices. */
  estimatedCostUsd: number;
  pricedSessions: number;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  toolCalls: number;
  toolErrors: number;
  toolErrorRate?: number;
  llmCalls: number;
  llmErrors: number;
  /** 95th percentile of the sessions' own p95 model-call latency (a rolled-up subagent's p95 counts as one more). */
  llmP95Ms?: number;
  /** Median of the sessions' own median time to first token. */
  ttftP50Ms?: number;
  /** Mean of numeric and boolean (true=1, false=0) scores for `measure=score:<name>`; absent when none. */
  scoreMean?: number;
  /** Count of numeric and boolean scores averaged into `scoreMean` (present when `measure=score:<name>`). */
  scoreCount?: number;
}

/** One series: a group's value in every bucket (arrays line up with MetricSeries.buckets). */
export interface MetricLine {
  key: string;
  /** Set on the rollup of the groups past the largest maxGroups (its key is "other", or "(other)" for a score split). */
  other?: true;
  totals: MetricTotals;
  sessions: number[];
  failures: number[];
  costUsd: number[];
  tokens: number[];
  toolCalls: number[];
  toolErrors: number[];
  llmCalls: number[];
  llmP95Ms: (number | null)[];
  ttftP50Ms: (number | null)[];
  /** Per-bucket mean of `score:<name>` (null when the bucket has no numeric or boolean score). */
  scoreMean?: (number | null)[];
  /** Per-bucket count of numeric and boolean scores averaged into `scoreMean`. */
  scoreCount?: number[];
}

export interface MetricSeries {
  bucket: MetricBucket;
  by: MetricGroup | null;
  since: number;
  until: number;
  tzOffsetMin: number;
  /** Selected measure when requested (e.g. `score:<name>`). */
  measure?: MetricMeasure;
  /** Bucket start times, ms. */
  buckets: number[];
  /** Every matching session in the range, whatever its group. */
  totals: MetricTotals;
  /** The whole range per bucket. */
  all: MetricLine;
  /** With `by`: the largest groups by sessions, then "other". A session with several flags, or several values of a score, counts in each. */
  series: MetricLine[];
  /** The scan fallback stopped at METRICS_SCAN_CAP sessions. */
  truncated?: boolean;
}

// ---------------------------------------------------------------- buckets

/** Start of the bucket holding `t`: local midnight (day) or local Monday midnight (week). */
export function bucketStart(t: number, bucket: MetricBucket, tzOffsetMin = 0): number {
  const off = tzOffsetMin * 60_000;
  const day = Math.floor((t - off) / DAY_MS);
  // 1970-01-01 was a Thursday: (day + 3) % 7 is days since Monday.
  const start = bucket === "week" ? day - (((day + 3) % 7) + 7) % 7 : day;
  return start * DAY_MS + off;
}

function nextBucket(t: number, bucket: MetricBucket, tzOffsetMin: number): number {
  // Whole days in local time; DST is ignored (tzOffsetMin is fixed for the query).
  return bucketStart(t + (bucket === "week" ? 7 : 1) * DAY_MS + DAY_MS / 2, bucket, tzOffsetMin);
}

/** The bucket starts covering [since, until). Throws MetricsError past MAX_BUCKETS. */
export function bucketTimes(since: number, until: number, bucket: MetricBucket, tzOffsetMin = 0): number[] {
  if (!(since < until)) throw new MetricsError("since must be before until");
  const out: number[] = [];
  for (let t = bucketStart(since, bucket, tzOffsetMin); t < until; t = nextBucket(t, bucket, tzOffsetMin)) {
    out.push(t);
    if (out.length > MAX_BUCKETS) throw new MetricsError(`the range needs more than ${MAX_BUCKETS} ${bucket} buckets${bucket === "day" ? "; use bucket=week" : "; narrow since/until"}`, { tooManyBuckets: bucket });
  }
  return out;
}

// ---------------------------------------------------------------- rows

/** A session as metrics read it: the same fields SqliteIndexStore.metricRows selects. */
export function metricRow(s: Session): MetricRow {
  const m: MetricRow = { id: s.id, startedAt: s.startedAt, agent: s.agent, flags: s.flags ?? [], toolCalls: s.stats.toolCalls ?? 0, toolErrors: s.stats.toolErrors ?? 0 };
  if (s.parent?.sessionId) m.parentSessionId = s.parent.sessionId;
  if (s.model !== undefined) m.model = s.model;
  const dir = s.repo?.main ?? s.repo?.root ?? s.cwd;
  if (dir !== undefined) m.dir = dir;
  if (s.stats.prompt?.name) {
    m.promptName = s.stats.prompt.name;
    if (s.stats.prompt.version) m.promptVersion = s.stats.prompt.version;
  }
  const u = s.stats.usage;
  const put = (k: keyof MetricRow, v: unknown) => {
    if (typeof v === "number" && Number.isFinite(v)) (m as unknown as Record<string, number>)[k] = v;
  };
  put("inputTokens", u?.inputTokens);
  put("outputTokens", u?.outputTokens);
  put("cacheReadTokens", u?.cacheReadTokens);
  put("cacheWriteTokens", u?.cacheWriteTokens);
  put("costUsd", u?.costUsd);
  put("estimatedCostUsd", u?.estimatedCostUsd);
  put("llmCalls", s.stats.latency?.llmCalls);
  put("llmErrors", s.stats.llmErrors?.count);
  put("llmP95Ms", s.stats.latency?.llmP95Ms);
  put("ttftP50Ms", s.stats.latency?.ttftP50Ms);
  if (s.stats.waits) m.waits = s.stats.waits;
  return m;
}

/**
 * Every matching session in [since, until) as a MetricRow: the store's own path, else
 * the store's query path a page at a time, else a scan. With the top-level filter
 * (parentSessionId: null), subagents are read too and rolled up into their sessions.
 */
export async function loadMetricRows(index: IndexStore, spec: Pick<MetricsSpec, "since" | "until" | "where" | "filter">, opts: { scan?: boolean } = {}): Promise<{ rows: MetricRow[]; truncated?: boolean }> {
  const { parentSessionId, ...rest } = spec.filter ?? {};
  const rollUp = parentSessionId === null;
  const filter: Omit<SessionFilter, "limit" | "offset"> = { ...rest, since: spec.since, until: spec.until };
  if (!rollUp && parentSessionId !== undefined) filter.parentSessionId = parentSessionId;
  const loaded = await loadRows(index, spec.where ?? {}, filter, opts);
  return rollUp ? { ...loaded, rows: rollUpSubagents(loaded.rows) } : loaded;
}

async function loadRows(index: IndexStore, q: Query, filter: Omit<SessionFilter, "limit" | "offset">, opts: { scan?: boolean }): Promise<{ rows: MetricRow[]; truncated?: boolean }> {
  assertScoresKept(index, q.root);
  if (index.metricRows && !opts.scan) return { rows: await index.metricRows({ root: q.root }, { filter }) };
  const rows: MetricRow[] = [];
  const page = 1000;
  // A store that compiles --where (Postgres, ClickHouse) answers event keys and text itself.
  const query = index.querySessions && !opts.scan && q.root ? index.querySessions.bind(index) : undefined;
  const match = query ? async () => true : sessionMatcher(index, q.root);
  for (let offset = 0; ; offset += page) {
    if (offset >= METRICS_SCAN_CAP) return { rows, truncated: true };
    const batch = query ? await query({ root: q.root }, { filter, limit: page, offset }) : await index.listSessions({ ...filter, limit: page, offset });
    for (const s of batch) if (await match(s)) rows.push(metricRow(s));
    if (batch.length < page) return { rows };
  }
}

/** Adds b's value to a's, keeping a field absent when neither has it. */
function addTo(a: MetricRow, b: MetricRow, k: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd" | "estimatedCostUsd" | "llmCalls" | "llmErrors"): void {
  if (b[k] !== undefined) a[k] = (a[k] ?? 0) + b[k];
}

/**
 * Top-level sessions with their subagents' spend. Each subagent's cost, tokens, tool
 * calls and model calls are added to the session at the top of its parent chain, so a
 * total counts every dollar once and `sessions` counts top-level sessions. The top
 * session keeps its own start (bucket), agent, model, repo and flags; its subagents'
 * latency joins its own as separate samples (subagentLlmP95Ms, subagentTtftP50Ms). A
 * subagent whose parent is not among the rows (it started before the range, or does not
 * match the query) stays a row of its own.
 */
export function rollUpSubagents(rows: readonly MetricRow[]): MetricRow[] {
  const byId = new Map<string, MetricRow>();
  for (const r of rows) if (r.id !== undefined) byId.set(r.id, r);
  const topOf = (r: MetricRow): MetricRow => {
    const seen = new Set<MetricRow>([r]);
    let cur = r;
    for (let p = cur.parentSessionId; p !== undefined && byId.has(p); p = cur.parentSessionId) {
      cur = byId.get(p)!;
      if (seen.has(cur)) return r; // a loop of parents: no top to add to
      seen.add(cur);
    }
    return cur;
  };
  // A fixed order, so float sums are the same whatever order the store listed the rows in.
  const sorted = [...rows].sort((a, b) => a.startedAt - b.startedAt || cmp(a.id ?? "", b.id ?? ""));
  const out = new Map<MetricRow, MetricRow>();
  for (const r of sorted) {
    const top = topOf(r);
    let acc = out.get(top);
    if (!acc) out.set(top, (acc = { ...top, flags: [...top.flags] }));
    if (top === r) continue;
    for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd", "estimatedCostUsd", "llmCalls", "llmErrors"] as const) addTo(acc, r, k);
    acc.toolCalls += r.toolCalls;
    acc.toolErrors += r.toolErrors;
    // Latency does not add up: each subagent's p95 and TTFT stay samples of their own.
    if (r.llmP95Ms !== undefined) (acc.subagentLlmP95Ms ??= []).push(r.llmP95Ms);
    if (r.ttftP50Ms !== undefined) (acc.subagentTtftP50Ms ??= []).push(r.ttftP50Ms);
  }
  return [...out.values()];
}

// ---------------------------------------------------------------- sums

const isFailure = (r: MetricRow): boolean => r.flags.some(isFailureFlag);
const tokensOf = (r: MetricRow): number => (r.inputTokens ?? 0) + (r.outputTokens ?? 0) + (r.cacheReadTokens ?? 0) + (r.cacheWriteTokens ?? 0);
/** Sums in a fixed order and rounded, so two paths that list sessions differently agree exactly. */
const round = (x: number, places = 9): number => {
  const f = 10 ** places;
  return Math.round(x * f) / f;
};

/** Nearest-rank percentile of `vals` (sorted in place). */
function percentile(vals: number[], p: number): number | undefined {
  if (!vals.length) return undefined;
  vals.sort((a, b) => a - b);
  return vals[Math.max(0, Math.ceil(p * vals.length) - 1)];
}

/**
 * Numeric and boolean session scores named `name` for `rows`, keyed by session id.
 * Categorical and text scores are skipped, matching `alert --measure score:<name>`.
 */
export async function loadSessionScores(index: IndexStore, name: string, rows: readonly MetricRow[]): Promise<Map<string, number[]>> {
  if (!index.listScores) throw new ScoreError(501, `the ${index.kind} store does not keep scores yet (use the default SQLite store)`);
  const ids = new Set<string>();
  for (const r of rows) if (r.id !== undefined) ids.add(r.id);
  const out = new Map<string, number[]>();
  if (!ids.size) return out;
  for (const s of await index.listScores({ target: "session", name })) {
    const v = scoreNumber(s);
    if (v === undefined || !ids.has(s.targetId)) continue;
    const list = out.get(s.targetId);
    if (list) list.push(v);
    else out.set(s.targetId, [v]);
  }
  return out;
}

/** The rows' totals. */
export function totalsOf(rows: readonly MetricRow[], scores?: ReadonlyMap<string, readonly number[]>): MetricTotals {
  const t: MetricTotals = {
    sessions: rows.length, failures: 0, costUsd: 0, estimatedCostUsd: 0, pricedSessions: 0, tokens: 0, inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, toolCalls: 0, toolErrors: 0, llmCalls: 0, llmErrors: 0,
  };
  const p95: number[] = [];
  const ttft: number[] = [];
  let scoreSum = 0;
  let scoreCount = 0;
  for (const r of rows) {
    if (isFailure(r)) t.failures++;
    if (r.costUsd !== undefined) {
      t.costUsd += r.costUsd;
      t.estimatedCostUsd += r.estimatedCostUsd ?? 0;
      t.pricedSessions++;
    }
    t.inputTokens += r.inputTokens ?? 0;
    t.outputTokens += r.outputTokens ?? 0;
    t.cacheReadTokens += r.cacheReadTokens ?? 0;
    t.cacheWriteTokens += r.cacheWriteTokens ?? 0;
    t.toolCalls += r.toolCalls;
    t.toolErrors += r.toolErrors;
    t.llmCalls += r.llmCalls ?? 0;
    t.llmErrors += r.llmErrors ?? 0;
    if (r.llmP95Ms !== undefined) p95.push(r.llmP95Ms);
    if (r.ttftP50Ms !== undefined) ttft.push(r.ttftP50Ms);
    if (r.subagentLlmP95Ms) p95.push(...r.subagentLlmP95Ms);
    if (r.subagentTtftP50Ms) ttft.push(...r.subagentTtftP50Ms);
    if (scores && r.id !== undefined) {
      const vals = scores.get(r.id);
      if (vals) {
        for (const v of vals) {
          scoreSum += v;
          scoreCount++;
        }
      }
    }
  }
  t.tokens = t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
  t.costUsd = round(t.costUsd);
  t.estimatedCostUsd = round(t.estimatedCostUsd);
  if (t.sessions) t.failureRate = round(t.failures / t.sessions, 6);
  if (t.toolCalls) t.toolErrorRate = round(t.toolErrors / t.toolCalls, 6);
  const lp = percentile(p95, 0.95);
  if (lp !== undefined) t.llmP95Ms = lp;
  const tp = percentile(ttft, 0.5);
  if (tp !== undefined) t.ttftP50Ms = tp;
  if (scores !== undefined) {
    t.scoreCount = scoreCount;
    if (scoreCount > 0) t.scoreMean = round(scoreSum / scoreCount, 6);
  }
  return t;
}

function lineOf(key: string, rows: readonly MetricRow[], buckets: readonly number[], spec: Pick<MetricsSpec, "bucket" | "tzOffsetMin">, scores?: ReadonlyMap<string, readonly number[]>): MetricLine {
  const at = new Map(buckets.map((t, i) => [t, i]));
  const per: MetricRow[][] = buckets.map(() => []);
  for (const r of rows) {
    const i = at.get(bucketStart(r.startedAt, spec.bucket, spec.tzOffsetMin ?? 0));
    if (i !== undefined) per[i]!.push(r);
  }
  const sums = per.map((b) => totalsOf(b, scores));
  const line: MetricLine = {
    key,
    totals: totalsOf(rows, scores),
    sessions: sums.map((s) => s.sessions),
    failures: sums.map((s) => s.failures),
    costUsd: sums.map((s) => s.costUsd),
    tokens: sums.map((s) => s.tokens),
    toolCalls: sums.map((s) => s.toolCalls),
    toolErrors: sums.map((s) => s.toolErrors),
    llmCalls: sums.map((s) => s.llmCalls),
    llmP95Ms: sums.map((s) => s.llmP95Ms ?? null),
    ttftP50Ms: sums.map((s) => s.ttftP50Ms ?? null),
  };
  if (scores !== undefined) {
    line.scoreMean = sums.map((s) => s.scoreMean ?? null);
    line.scoreCount = sums.map((s) => s.scoreCount ?? 0);
  }
  return line;
}

/**
 * The values a row has for a split (several for flags, and for a score whose turns got several
 * values). A score split reads the values from `values` (scoreValuesBySession), by session id.
 */
export function groupKeys(r: MetricRow, by: MetricGroup, values?: ReadonlyMap<string, readonly string[]>): string[] {
  if (by === "agent") return [r.agent];
  if (by === "model") return [r.model || NONE];
  // A worktree's dir is its main repo's root (RepoState.main), or a path repoGroup reads the repo from.
  if (by === "repo") return [repoGroup({ cwd: r.dir }).name || NONE];
  if (by === "prompt") return [r.promptName ? (r.promptVersion ? `${r.promptName}@${r.promptVersion}` : r.promptName) : NONE];
  if (by === "flag") return r.flags.length ? [...new Set(r.flags)] : [NONE];
  const vs = r.id !== undefined ? values?.get(r.id) : undefined;
  return vs?.length ? [...vs] : [NONE];
}

/** A stable order, so sums run the same way whatever order the store listed the sessions in. */
function byStart(a: MetricRow, b: MetricRow): number {
  return a.startedAt - b.startedAt || cmp(a.agent, b.agent) || cmp(a.model ?? "", b.model ?? "") || cmp(a.dir ?? "", b.dir ?? "") || (a.costUsd ?? -1) - (b.costUsd ?? -1) || tokensOf(a) - tokensOf(b);
}
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** MetricSeries over rows already loaded (the engine behind computeMetrics, also for tests). */
export function metricsOf(
  rows: readonly MetricRow[],
  spec: MetricsSpec,
  buckets = bucketTimes(spec.since, spec.until, spec.bucket, spec.tzOffsetMin ?? 0),
  scores?: ReadonlyMap<string, readonly number[]>,
  /** For a score split: each session's values of that score (scoreValuesBySession). */
  values?: ReadonlyMap<string, readonly string[]>,
): MetricSeries {
  const tz = spec.tzOffsetMin ?? 0;
  const inRange = rows.filter((r) => r.startedAt >= spec.since && r.startedAt < spec.until).sort(byStart);
  const all = lineOf("all", inRange, buckets, spec, scores);
  let series: MetricLine[] = [];
  if (spec.by) {
    const groups = new Map<string, MetricRow[]>();
    const by = spec.by;
    for (const r of inRange) for (const k of groupKeys(r, by, values)) (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
    const ranked = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || cmp(a[0], b[0]));
    const max = spec.maxGroups ?? MAX_GROUPS;
    const top = ranked.slice(0, ranked.length > max ? max : ranked.length);
    series = top.map(([k, rs]) => lineOf(k, rs, buckets, spec, scores));
    if (ranked.length > max) {
      // "other": each session once, even when several of its flags fell outside the top groups.
      const shown = new Set(top.map(([k]) => k));
      const rest = inRange.filter((r) => groupKeys(r, by, values).some((k) => !shown.has(k)));
      const other = lineOf(scoreGroupRef(by) ? SCORE_OTHER : OTHER, rest, buckets, spec, scores);
      other.other = true;
      series.push(other);
    }
  }
  const result: MetricSeries = { bucket: spec.bucket, by: spec.by ?? null, since: spec.since, until: spec.until, tzOffsetMin: tz, buckets, totals: all.totals, all, series };
  if (spec.measure !== undefined) result.measure = spec.measure;
  return result;
}

/** For a score split, each session's values of that score; undefined for the other splits. */
export async function groupValues(index: IndexStore, by: MetricGroup | undefined): Promise<Map<string, string[]> | undefined> {
  const ref = by !== undefined ? scoreGroupRef(by) : undefined;
  return ref ? scoreValuesBySession(index, ref) : undefined;
}

/** Metrics for the spec from the index (store path when it has one). */
export async function computeMetrics(index: IndexStore, spec: MetricsSpec, opts: { scan?: boolean } = {}): Promise<MetricSeries> {
  const measure = spec.measure !== undefined ? parseMetricMeasure(spec.measure) : undefined;
  const scoreName = measure !== undefined ? scoreMeasureName(measure) : undefined;
  const buckets = bucketTimes(spec.since, spec.until, spec.bucket, spec.tzOffsetMin ?? 0);
  // Rows from the first bucket's start: a range that starts mid-day still fills its first day.
  const from = buckets[0]!;
  const { rows, truncated } = await loadMetricRows(index, { ...spec, since: from }, opts);
  const scores = scoreName !== undefined ? await loadSessionScores(index, scoreName, rows) : undefined;
  const values = await groupValues(index, spec.by);
  const effective: MetricsSpec = { ...spec, since: from };
  if (measure !== undefined) effective.measure = measure;
  const out = metricsOf(rows, effective, buckets, scores, values);
  return truncated ? { ...out, truncated } : out;
}

// ---------------------------------------------------------------- measures

/** One measure of a line in bucket i (null: nothing to rank or divide). */
export function measureAt(line: MetricLine, m: MetricMeasure, i: number): number | null {
  if (scoreMeasureName(m) !== undefined) return line.scoreMean?.[i] ?? null;
  switch (m) {
    case "sessions": return line.sessions[i] ?? 0;
    case "failures": return line.failures[i] ?? 0;
    case "failure-rate": return line.sessions[i] ? round(line.failures[i]! / line.sessions[i]!, 6) : null;
    case "cost": return line.costUsd[i] ?? 0;
    case "tokens": return line.tokens[i] ?? 0;
    case "tool-calls": return line.toolCalls[i] ?? 0;
    case "tool-errors": return line.toolErrors[i] ?? 0;
    case "tool-error-rate": return line.toolCalls[i] ? round(line.toolErrors[i]! / line.toolCalls[i]!, 6) : null;
    case "llm-calls": return line.llmCalls[i] ?? 0;
    case "llm-p95": return line.llmP95Ms[i] ?? null;
    case "ttft-p50": return line.ttftP50Ms[i] ?? null;
    default: return null;
  }
}

/** One measure of a set of totals. */
export function measureOf(t: MetricTotals, m: MetricMeasure): number | null {
  if (scoreMeasureName(m) !== undefined) return t.scoreMean ?? null;
  switch (m) {
    case "sessions": return t.sessions;
    case "failures": return t.failures;
    case "failure-rate": return t.failureRate ?? null;
    case "cost": return t.costUsd;
    case "tokens": return t.tokens;
    case "tool-calls": return t.toolCalls;
    case "tool-errors": return t.toolErrors;
    case "tool-error-rate": return t.toolErrorRate ?? null;
    case "llm-calls": return t.llmCalls;
    case "llm-p95": return t.llmP95Ms ?? null;
    case "ttft-p50": return t.ttftP50Ms ?? null;
    default: return null;
  }
}
