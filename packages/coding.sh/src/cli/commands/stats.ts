// coding.sh stats [--measure M] [--by agent|model|repo|flag|prompt|score:<name>] [--per day|week] [--since 30d] [--until ...] [--where q] [--all] [--json]
// coding.sh stats --scorecard [--by model|agent] [--since 30d] [--until ...] [--where q] [--json]
//
// Time-bucketed metrics (src/viewer/metrics.ts, the same engine as GET
// /api/metrics and the viewer's Metrics page). Without --by: one row per day
// or week. With --by: one row per group with its totals and a trend of the
// chosen measure. --json prints the MetricSeries document. --scorecard prints
// the model scorecard instead (stats-scorecard.ts).
import { bucketTimes, groupValues, loadMetricRows, loadSessionScores, MAX_BUCKETS, metricsOf, METRIC_GROUPS, METRIC_MEASURES, MetricsError, measureAt, measureOf, parseMetricGroup, parseMetricMeasure, scoreGroupRef, scoreMeasureName, type MetricBucket, type MetricGroup, type MetricLine, type MetricMeasure, type MetricsSpec, type MetricTotals } from "../../viewer/metrics.ts";
import { cliError as scoreCliError } from "../../scores/cli.ts";
import { ScoreError } from "../../scores/scores.ts";
import { parseSince, parseSinceWhen, suggest, UsageError } from "../args.ts";
import { autoIngest, pendingField, queryCliError, readIngest, resolveWhere, str, timeWindow, whereFlag, windowJson, windowNote, withContext } from "../common.ts";
import { noSessionsNext } from "../first-session.ts";
import { cliCommand, widerSince } from "../next-steps.ts";
import { duration, plural, tokens, usd } from "../output.ts";
import type { CommandContext } from "../types.ts";
import type { IndexStore } from "../../core/types.ts";
import { findSessions } from "../../query/run.ts";
import { andQuery, parseWhere, type Query } from "../../query/where.ts";
import { retrievalTotals, type RetrievalTotals } from "../../core/retrieval.ts";
import type { WaitKind } from "../../schema/index.ts";
import { runScorecard, scorecardBy } from "./stats-scorecard.ts";

interface WaitSum {
  count: number;
  ms: number;
}

/** A sum of waits in the JSON: its milliseconds and the same in minutes, to a tenth. */
const waitJson = (w: WaitSum) => ({ count: w.count, ms: w.ms, minutes: Math.round(w.ms / 6000) / 10 });

/**
 * The window's waits on the person (Session.stats.waits) for --json: summed over every session
 * that started in [since, until) and matches --where, subagents included (a subagent's waits are
 * in its own session, so none counts twice). Read as metrics read the window (loadMetricRows:
 * only the waits on SQLite, whole sessions elsewhere), with `truncated` when that read stopped at
 * METRICS_SCAN_CAP sessions. Undefined when no session read has any.
 */
export async function windowWaits(index: IndexStore, since: number, until: number, where: Query | undefined): Promise<Record<string, unknown> | undefined> {
  // No parentSessionId filter: each subagent is a row of its own, not rolled into its parent's.
  const spec: Pick<MetricsSpec, "since" | "until" | "where"> = { since, until };
  if (where) spec.where = where;
  const { rows, truncated } = await loadMetricRows(index, spec);
  let sessions = 0;
  let steers = 0;
  let capped = 0;
  const all: WaitSum = { count: 0, ms: 0 };
  const open: WaitSum = { count: 0, ms: 0 };
  const agent: WaitSum = { count: 0, ms: 0 };
  const byKind: Partial<Record<WaitKind, WaitSum>> = {};
  const add = (to: WaitSum, w: WaitSum | undefined) => {
    to.count += w?.count ?? 0;
    to.ms += w?.ms ?? 0;
  };
  for (const { waits: w } of rows) {
    if (!w) continue;
    sessions++;
    add(all, w);
    add(open, w.open);
    add(agent, w.agent);
    steers += w.steers ?? 0;
    capped += w.capped ?? 0;
    for (const [k, t] of Object.entries(w.byKind)) add((byKind[k as WaitKind] ??= { count: 0, ms: 0 }), t);
  }
  if (!sessions) return undefined;
  const kinds: Record<string, unknown> = {};
  for (const k of ["permission", "question", "plan", "request", "turn"] as const) if (byKind[k]?.count) kinds[k] = waitJson(byKind[k]);
  const out: Record<string, unknown> = { sessions, ...waitJson(all), byKind: kinds };
  if (open.count) out.open = waitJson(open);
  if (agent.count) out.agent = waitJson(agent);
  if (steers) out.steers = steers;
  if (capped) out.capped = capped;
  if (truncated) out.truncated = true;
  return out;
}

/** Printed under the table when subagents were rolled up: why stats and usage book their spend apart. */
export const ROLLUP_NOTE = "Subagents' cost, tokens and tool calls count on their top-level session's day, agent, model and repo; usage books each subagent on its own. --all lists them as their own rows.";

/** Whether any subagent session started in the window (and matches --where): its spend was rolled up. */
export async function hasSubagents(index: IndexStore, since: number, until: number, where: Query | undefined): Promise<boolean> {
  try {
    const q = andQuery(where ?? {}, parseWhere("parent:*", { now: Date.now() }).root);
    return (await findSessions(index, q, { filter: { since, until }, limit: 1 })).sessions.length > 0;
  } catch {
    return false; // only a note
  }
}

/**
 * --json's `retrieval`: the stats.retrieval totals of every session in the window that matches
 * --where, subagent sessions included (each on its own); undefined when none read, searched or fetched.
 */
export async function retrievalInWindow(index: IndexStore, since: number, until: number, where: Query | undefined): Promise<(RetrievalTotals & { truncated?: true }) | undefined> {
  let found;
  try {
    found = await findSessions(index, where ?? {}, { filter: { since, until } });
  } catch (e) {
    throw queryCliError(e);
  }
  const totals = retrievalTotals(found.sessions);
  return totals && found.truncated ? { ...totals, truncated: true } : totals;
}

const BARS = "▁▂▃▄▅▆▇█";

/** A MetricsError in this command's flags (the engine's text names /api/metrics parameters). */
function metricsErrorText(e: MetricsError): string {
  if (e.tooManyBuckets === "day") return `the range needs more than ${MAX_BUCKETS} days: use --per week, or a shorter --since/--until`;
  if (e.tooManyBuckets === "week") return `the range needs more than ${MAX_BUCKETS} weeks: use a shorter --since/--until`;
  return e.message;
}

/** A one-line trend; blank cells for buckets with nothing to show. */
export function sparkline(vals: readonly (number | null)[]): string {
  const nums = vals.filter((v): v is number => v !== null);
  const min = Math.min(0, ...nums);
  const max = Math.max(0, ...nums);
  const span = max - min;
  return vals.map((v) => (v === null ? " " : span <= 0 ? BARS[0] : BARS[Math.max(0, Math.min(BARS.length - 1, Math.round(((v - min) / span) * (BARS.length - 1))))])).join("");
}

const pct = (x: number | undefined | null): string => (x === undefined || x === null ? "-" : `${(x * 100).toFixed(x < 0.1 && x > 0 ? 1 : 0)}%`);
const ms = (x: number | undefined | null): string => (x === undefined || x === null ? "-" : duration(x));
const fmtScore = (x: number): string => (Number.isInteger(x) ? String(x) : String(Math.round(x * 1000) / 1000));

/** A measure as a table cell. */
function cell(m: MetricMeasure, v: number | null): string {
  if (v === null) return "-";
  if (m === "cost") return usd(v);
  if (m === "tokens") return tokens(v);
  if (m === "failure-rate" || m === "tool-error-rate") return pct(v);
  if (m === "llm-p95" || m === "ttft-p50") return ms(v);
  if (scoreMeasureName(m) !== undefined) return fmtScore(v);
  return String(v);
}

const header = ["SESSIONS", "FAIL%", "COST", "TOKENS", "TOOLS", "TOOL ERR%", "P95 LLM", "TTFT"];
const totalsCells = (t: MetricTotals): string[] => [
  String(t.sessions),
  pct(t.failureRate),
  t.pricedSessions ? `${t.estimatedCostUsd ? "~" : ""}${usd(t.costUsd)}` : "-",
  tokens(t.tokens),
  String(t.toolCalls),
  pct(t.toolErrorRate),
  ms(t.llmP95Ms),
  ms(t.ttftP50Ms),
];

/**
 * The window --since and --until leave is empty. Without --until the window ends now, so --since
 * is in the future: say that, not "before --until", which was never given. Both times print as
 * ISO instants, since a date without a zone is local time.
 */
export function emptyWindow(sinceText: string, since: number, untilText: string | undefined, until: number): UsageError {
  const at = (t: number) => new Date(t).toISOString();
  const message =
    untilText === undefined
      ? `--since is ${since > until ? "after" : "not before"} now: ${JSON.stringify(sinceText)} is ${at(since)}, and now is ${at(until)}`
      : `--since must be before --until: ${JSON.stringify(sinceText)} is ${at(since)}, and --until ${JSON.stringify(untilText)} is ${at(until)}`;
  return new UsageError(message, { reason: "invalid_argument" });
}

/** Whether [since, until) fits in day rows: past MAX_BUCKETS days stats refuses --per day. */
function fitsInDays(since: number, until: number, tzOffsetMin: number): boolean {
  try {
    bucketTimes(since, until, "day", tzOffsetMin);
    return true;
  } catch {
    return false;
  }
}

function bucketLabel(t: number, per: MetricBucket): string {
  const d = new Date(t);
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return per === "week" ? `wk ${ymd}` : ymd;
}

export async function run(c: CommandContext): Promise<number> {
  const { out } = c;
  const card = c.flags.scorecard === true ? scorecardBy(c) : undefined;
  const rawMeasure = str(c.flags.measure) ?? "sessions";
  let measure: MetricMeasure;
  try {
    measure = parseMetricMeasure(rawMeasure);
  } catch (e) {
    const msg = rawMeasure.startsWith("score:")
      ? `--measure: ${e instanceof Error ? e.message : String(e)}`
      : `--measure must be one of ${METRIC_MEASURES.join(", ")}, or score:<name>, got ${JSON.stringify(rawMeasure)}`;
    throw new UsageError(msg);
  }
  const scoreName = scoreMeasureName(measure);
  const byRaw = str(c.flags.by);
  let by: MetricGroup | undefined;
  if (byRaw !== undefined && !card) {
    try {
      by = parseMetricGroup(byRaw, "--by");
    } catch (e) {
      if (!(e instanceof MetricsError)) throw e;
      const near = byRaw.startsWith("score") ? undefined : suggest(byRaw, METRIC_GROUPS);
      throw new UsageError(e.message, near ? { suggestion: `--by ${near}` } : {});
    }
  }
  const per = (str(c.flags.per) ?? "day") as MetricBucket;
  const now = Date.now();
  const untilWhen = str(c.flags.until) !== undefined ? parseSinceWhen(str(c.flags.until)!, now, "until") : { ms: now, zoned: false };
  const sinceWhen = parseSinceWhen(str(c.flags.since) ?? "30d", now);
  const until = untilWhen.ms;
  const since = sinceWhen.ms;
  if (!(since < until)) throw emptyWindow(str(c.flags.since) ?? "30d", since, str(c.flags.until), until);
  const typed = whereFlag(c);
  return withContext(c, async (ctx) => {
    const where = await resolveWhere(ctx, typed, str(c.flags.where));
    const window = timeWindow({ since: sinceWhen, until: untilWhen }, where);
    const backlog = await autoIngest(ctx, readIngest(c));
    if (card) return runScorecard(c, ctx, { by: card, since, until, where, window, backlog });
    let m;
    let waits: Record<string, unknown> | undefined;
    try {
      const spec: MetricsSpec = {
        since,
        until,
        bucket: per,
        ...(by ? { by } : {}),
        tzOffsetMin: new Date(now).getTimezoneOffset(),
        ...(where ? { where } : {}),
        filter: c.flags.all === true ? {} : { parentSessionId: null },
      };
      // Rows from --since itself, not from its day's midnight: the first day's row is labelled by
      // its day but counts only the sessions at or after --since, as usage and sessions do.
      const buckets = bucketTimes(since, until, per, spec.tzOffsetMin);
      const { rows, truncated } = await loadMetricRows(ctx.index, spec);
      const scores = scoreName !== undefined ? await loadSessionScores(ctx.index, scoreName, rows) : undefined;
      m = metricsOf(rows, spec, buckets, scores, await groupValues(ctx.index, by));
      if (truncated) m = { ...m, truncated };
      if (out.json) waits = await windowWaits(ctx.index, since, until, where);
    } catch (e) {
      if (e instanceof MetricsError) throw new UsageError(metricsErrorText(e), { reason: e.reason });
      if (e instanceof ScoreError) throw scoreCliError(e);
      throw queryCliError(e);
    }
    if (out.json) {
      const data: Record<string, unknown> = { ...m };
      if (waits) data.waits = waits;
      Object.assign(data, { window: windowJson(window), measure }, pendingField(backlog));
      const retrieval = await retrievalInWindow(ctx.index, since, until, where);
      if (retrieval) data.retrieval = retrieval;
      out.data(data);
      return 0;
    }
    windowNote(out, window);
    if (!m.totals.sessions) {
      out.note(`No sessions from ${bucketLabel(m.since, "day")} to ${bucketLabel(until, "day")}${where ? " matching the query" : ""}`);
      if (!(await ctx.index.listSessions({ limit: 1 })).length) {
        // An empty store, not just an empty window: say how the first session gets here.
        const n = noSessionsNext(c.env);
        out.next(n.label, n.command);
      } else {
        // The flags as the person typed them: a step drops --where or widens the window, and keeps the rest.
        const typed = (f: "measure" | "by" | "per" | "since" | "until" | "all") => (c.flags[f] === true ? [`--${f}`] : str(c.flags[f]) === undefined ? [] : [`--${f}`, str(c.flags[f])!]);
        const again = (...more: string[]) => cliCommand(c.env, ["stats", ...typed("measure"), ...typed("by"), ...more, ...typed("all")]);
        if (where) out.next("Drop --where to see every session in the window", again(...typed("since"), ...typed("until"), ...typed("per")));
        else {
          // Further back than --since, up to the same --until. By week, unless --per day was typed and the wider window still fits in day rows.
          const wider = widerSince(since, now);
          const perDay = str(c.flags.per) === "day" && fitsInDays(parseSince(wider, now), until, new Date(now).getTimezoneOffset());
          out.next("Widen the window", again("--since", wider, ...typed("until"), "--per", perDay ? "day" : "week"));
        }
      }
      return 0;
    }
    const trend = (line: MetricLine) => sparkline(m.buckets.map((_, i) => measureAt(line, measure, i)));
    const scoreCol = scoreName !== undefined ? `SCORE:${scoreName.toUpperCase()}` : undefined;
    if (by) {
      const cols = [by.toUpperCase(), ...header];
      if (scoreCol) cols.push(scoreCol);
      cols.push(`${measure.toUpperCase()} PER ${per.toUpperCase()}`);
      const makeRow = (label: string, totals: MetricTotals, line: MetricLine): string[] => {
        const row = [label, ...totalsCells(totals)];
        if (scoreCol) row.push(cell(measure, measureOf(totals, measure)));
        row.push(trend(line));
        return row;
      };
      out.table(cols, [...m.series.map((s) => makeRow(s.key, s.totals, s)), makeRow("total", m.totals, m.all)]);
      const scored = scoreGroupRef(by);
      if (by === "flag") out.note("A session with several flags counts in each row; the total counts it once.");
      else if (scored) out.note(`A session with several values of ${scored.name} counts in each row, and one with none in (none); the total counts it once.`);
    } else {
      // Newest first, like every list in the CLI; empty buckets stay so gaps show.
      const cols = [per.toUpperCase(), ...header];
      if (scoreCol) cols.push(scoreCol);
      const rows = m.buckets.map((t, i) => {
        const day = m.all;
        const one = (k: MetricMeasure) => cell(k, measureAt(day, k, i));
        const row = [bucketLabel(t, per), one("sessions"), one("failure-rate"), day.costUsd[i] ? usd(day.costUsd[i]) : "-", one("tokens"), one("tool-calls"), one("tool-error-rate"), one("llm-p95"), one("ttft-p50")];
        if (scoreCol) row.push(one(measure));
        return row;
      });
      const totalRow = ["total", ...totalsCells(m.totals)];
      if (scoreCol) totalRow.push(cell(measure, measureOf(m.totals, measure)));
      out.table(cols, [...rows.reverse(), totalRow]);
      const countNote = scoreName !== undefined ? ` (${plural(m.totals.scoreCount ?? 0, "score")})` : "";
      out.note(`${measure}: ${trend(m.all)}  ${cell(measure, measureOf(m.totals, measure))} in all${countNote}`);
    }
    if (m.totals.pricedSessions && m.totals.pricedSessions < m.totals.sessions) out.note(`COST covers the ${m.totals.pricedSessions} of ${plural(m.totals.sessions, "session")} with a price.`);
    if (c.flags.all !== true && (await hasSubagents(ctx.index, since, until, where))) out.note(ROLLUP_NOTE);
    if (m.truncated) out.warn("Stopped after 100,000 sessions: narrow --since or --where.");
    return 0;
  }, { create: false });
}
