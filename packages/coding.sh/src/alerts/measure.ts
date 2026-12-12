// What an alert measures, over its window, with the engine behind `coding.sh stats`
// (viewer/metrics.ts): the same session rows (top-level sessions, each with its
// subagents' spend rolled in, unless `--where` scopes subagents or a run), the same
// failure definition and the same cost sums. score:<name> is the mean of that score
// on those sessions (src/scores).
import { isFailureFlag } from "../core/failure-flags.ts";
import type { IndexStore, MetricRow } from "../core/types.ts";
import { parseWhere, scopesSubagents, type Node } from "../query/where.ts";
import { scoreNumber } from "../scores/scores.ts";
import { loadMetricRows, totalsOf } from "../viewer/metrics.ts";
import { ALERT_WINDOWS, type AlertDef } from "./store.ts";

export { scoreNumber };

export const ALERT_MEASURES = ["failure-rate", "cost", "sessions"] as const;
export type AlertMeasure = { kind: (typeof ALERT_MEASURES)[number] } | { kind: "flag"; flag: string } | { kind: "score"; name: string };

/** failure-rate, cost, sessions, flag:<flag> or score:<name>; undefined for anything else. */
export function parseMeasure(s: string): AlertMeasure | undefined {
  if ((ALERT_MEASURES as readonly string[]).includes(s)) return { kind: s as (typeof ALERT_MEASURES)[number] };
  const m = /^(flag|score):(.+)$/.exec(s);
  const v = m?.[2]!.trim();
  if (!m || !v) return undefined;
  return m[1] === "flag" ? { kind: "flag", flag: v } : { kind: "score", name: v };
}

/** The mean of the numbers the sessions' scores give; null when none has one. */
export function meanScore(rows: readonly MetricRow[], scores: ReadonlyMap<string, readonly number[]>): number | null {
  let sum = 0;
  let n = 0;
  for (const r of rows) {
    for (const v of (r.id !== undefined && scores.get(r.id)) || []) {
      sum += v;
      n++;
    }
  }
  return n ? Math.round((sum / n) * 1e6) / 1e6 : null;
}

/**
 * The measure over a set of sessions; null when there is nothing to measure: no
 * sessions, or (cost) no session with a price.
 */
export function measureRows(m: AlertMeasure, rows: readonly MetricRow[], scores: ReadonlyMap<string, readonly number[]> = new Map()): number | null {
  if (!rows.length) return null;
  if (m.kind === "score") return meanScore(rows, scores);
  if (m.kind === "flag") return rows.filter((r) => r.flags.includes(m.flag)).length;
  const t = totalsOf(rows);
  if (m.kind === "failure-rate") return t.failureRate ?? null;
  if (m.kind === "cost") return t.pricedSessions ? t.costUsd : null;
  return t.sessions;
}

export interface ScoreThreshold {
  op: "over" | "under";
  threshold: number;
}

export interface Reading {
  /** By group: "" for the whole window, else the agent. A group with no sessions is absent (with by: agent) or null. */
  values: Map<string, number | null>;
  /** Matching or violating session ids across the reading, newest first and deduplicated; absent when empty. */
  sessionIds?: string[];
  /** Matching or violating session ids per group (keyed like `values`), newest first and deduplicated; absent when empty. */
  groupSessionIds?: Map<string, string[]>;
  truncated?: boolean;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Unique session ids of `rows`, newest first (ties broken deterministically by id). */
function orderedIds(rows: readonly MetricRow[]): string[] {
  const sorted = rows
    .filter((r): r is MetricRow & { id: string } => r.id !== undefined)
    .sort((a, b) => b.startedAt - a.startedAt || cmpStr(a.id, b.id));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of sorted) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r.id);
  }
  return out;
}

/** True when the query explicitly scopes a run (`run:*` or `is:run`, not negated), so subagents in that run stay in. */
function scopesRun(n: Node | undefined, negated = false): boolean {
  if (!n) return false;
  if (n.t === "and" || n.t === "or") return n.items.some((x) => scopesRun(x, negated));
  if (n.t === "not") return scopesRun(n.item, !negated);
  if (negated) return false;
  return (n.t === "is" && n.name === "run") || (n.t === "cmp" && n.key === "run");
}

/**
 * Matching or violating session ids for a measure, newest first and deduplicated.
 * Cost is an aggregate sum across sessions and returns no per-session list.
 */
export function measureSessionIds(
  m: AlertMeasure,
  rows: readonly MetricRow[],
  scores: ReadonlyMap<string, readonly number[]> = new Map(),
  scoreThreshold?: ScoreThreshold,
): string[] {
  if (!rows.length || m.kind === "cost") return [];
  if (m.kind === "sessions") return orderedIds(rows);
  if (m.kind === "flag") return orderedIds(rows.filter((r) => r.flags.includes(m.flag)));
  if (m.kind === "failure-rate") return orderedIds(rows.filter((r) => r.flags.some(isFailureFlag)));
  if (!scoreThreshold) return [];
  const crosses = scoreThreshold.op === "under" ? (v: number) => v < scoreThreshold.threshold : (v: number) => v > scoreThreshold.threshold;
  return orderedIds(rows.filter((r) => r.id !== undefined && (scores.get(r.id)?.some(crosses) ?? false)));
}

/** Score threshold for a group value: `--warn`/`--warn-under` in the warning band, else `--over`/`--under`. */
function groupScoreThreshold(def: AlertDef, value: number | null, explicit?: ScoreThreshold): ScoreThreshold {
  if (explicit) return explicit;
  const op: "over" | "under" = def.direction === "under" ? "under" : "over";
  if (def.warn !== undefined && value !== null) {
    const past = op === "under" ? (t: number) => value < t : (t: number) => value > t;
    if (!past(def.over) && past(def.warn)) return { op, threshold: def.warn };
  }
  return { op, threshold: def.over };
}

/** The alert's measure over the sessions that started in [now - window, now). */
export async function readMeasure(index: IndexStore, def: AlertDef, now = Date.now(), scoreThreshold?: ScoreThreshold): Promise<Reading> {
  const m = parseMeasure(def.measure);
  if (!m) throw new Error(`unknown measure ${JSON.stringify(def.measure)}`);
  const since = now - ALERT_WINDOWS[def.window];
  const where = def.where ? parseWhere(def.where, { refs: false }) : undefined;
  const query: Parameters<typeof loadMetricRows>[1] = { since, until: now };
  if (!scopesSubagents(where?.root) && !scopesRun(where?.root)) query.filter = { parentSessionId: null };
  if (where) query.where = where;
  const loaded = await loadMetricRows(index, query);
  const rows = loaded.rows.filter((r) => r.startedAt >= since && r.startedAt < now);
  const scores = m.kind === "score" ? await sessionScores(index, m.name, since, rows) : undefined;
  const values = new Map<string, number | null>();
  const groupSessionIds = new Map<string, string[]>();
  let allIds: string[];
  if (def.by === "agent") {
    const groups = new Map<string, MetricRow[]>();
    for (const r of rows) (groups.get(r.agent) ?? groups.set(r.agent, []).get(r.agent)!).push(r);
    const matchedRows: MetricRow[] = [];
    for (const [k, rs] of groups) {
      const v = measureRows(m, rs, scores);
      values.set(k, v);
      const ids = measureSessionIds(m, rs, scores, m.kind === "score" ? groupScoreThreshold(def, v, scoreThreshold) : undefined);
      if (ids.length) {
        groupSessionIds.set(k, ids);
        const idSet = new Set(ids);
        for (const r of rs) if (r.id !== undefined && idSet.has(r.id)) matchedRows.push(r);
      }
    }
    allIds = orderedIds(matchedRows);
  } else {
    const v = measureRows(m, rows, scores);
    values.set("", v);
    allIds = measureSessionIds(m, rows, scores, m.kind === "score" ? groupScoreThreshold(def, v, scoreThreshold) : undefined);
    if (allIds.length) groupSessionIds.set("", allIds);
  }
  const reading: Reading = { values };
  if (allIds.length) reading.sessionIds = allIds;
  if (groupSessionIds.size) reading.groupSessionIds = groupSessionIds;
  if (loaded.truncated) reading.truncated = true;
  return reading;
}

/**
 * The numbers of the session scores named `name` given since `since` (a session in the
 * window is scored after it starts), by session id, for the rows only.
 */
async function sessionScores(index: IndexStore, name: string, since: number, rows: readonly MetricRow[]): Promise<Map<string, number[]>> {
  if (!index.listScores) throw new Error(`this ${index.kind} store keeps no scores, so score:${name} can't be read`);
  const ids = new Set<string>();
  for (const r of rows) if (r.id !== undefined) ids.add(r.id);
  const out = new Map<string, number[]>();
  if (!ids.size) return out;
  for (const s of await index.listScores({ target: "session", name, since })) {
    const v = scoreNumber(s);
    if (v === undefined || !ids.has(s.targetId)) continue;
    (out.get(s.targetId) ?? out.set(s.targetId, []).get(s.targetId)!).push(v);
  }
  return out;
}
