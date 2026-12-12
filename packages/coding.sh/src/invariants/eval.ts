// Runtime invariant evaluator: evaluates compiled per-session and group
// invariants in-process, persists idempotent boolean monitor scores
// (`source: "monitor"`, `by: "invariant"`), and supports dry-run testing,
// live ingest/serve passes, and stale score pruning.
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Config, IndexStore, Score, SessionFilter } from "../core/types.ts";
import { isFailureFlag } from "../core/failure-flags.ts";
import { paths } from "../core/paths.ts";
import { createRedactor, type Redactor } from "../core/redact.ts";
import { isTrialSession, loadTrialSets, type TrialSets } from "../core/trials.ts";
import { shortHash } from "../datasets/hash.ts";
import type { TraceEvent } from "../datasets/types.ts";
import { normalizePredicateResult, predicateContext } from "../judge/predicates.ts";
import { lastActivity } from "../mcp/data.ts";
import { matchesSession, type MatchContext, type ScoresOf } from "../query/match.ts";
import { findSessions } from "../query/run.ts";
import { parseWhere, type Node, type Query } from "../query/where.ts";
import type { AgentEvent, Session } from "../schema/index.ts";
import {
  hasAnyInvariantsFile,
  loadCompiledInvariants,
  type CompiledInvariant,
} from "./compile.ts";
import {
  fileChangeRawPaths,
  matchAllowedPaths,
  normalizeRelPath,
  resolveSessionScope,
} from "./paths.ts";
import {
  DEFAULT_AFTER_MS,
  InvariantConfigError,
  type GroupComparison,
  type GroupMetric,
  type InvariantGroup,
  type InvariantSeverity,
} from "./schema.ts";

const DAY_MS = 86_400_000;
const LIVE_LOOKBACK_MS = 7 * DAY_MS;
const SCAN_LIMIT = 5000;
const MAX_COMMENT_LEN = 4000;

export type InvariantScoreKeyKind = "session" | "run" | "tree" | "workflow";

/**
 * Deterministic score ID keyed on immutable target/group identity so
 * re-evaluation updates in place without duplicating or stranding rows:
 * - per-session: `("session", sessionId, name)`
 * - run group:   `("run", runId, name)`
 * - tree group:  `("tree", rootId, name)`
 * - workflow:    `("workflow", groupKey, name)`
 */
export function invariantScoreId(kind: InvariantScoreKeyKind, keyId: string, name: string): string {
  return `inv_${shortHash(`${kind}\0${keyId}\0${name}`, 16)}`;
}

export interface InvariantDeps {
  index: IndexStore;
  env: NodeJS.ProcessEnv;
  config?: Config;
  paths?: { invariants?: string };
}

export interface RunInvariantsOptions {
  /** Explicit compiled invariants (skips file discovery when provided). */
  invariants?: readonly CompiledInvariant[];
  /** Explicit TOML file path (`--file PATH`). */
  file?: string;
  /** Override user-level file (`null` disables it). */
  userFile?: string | null;
  /** Active cwd repository root (registered even with 0 sessions; never leaked onto repo-less sessions). */
  repoRoot?: string;
  /** Optional `--where` filter limiting which sessions/groups are evaluated. */
  where?: Query;
  /** Optional `CODING_SH_RUN_ID` filter. */
  runId?: string;
  /** Optional `since` timestamp (ms epoch). */
  since?: number;
  /** Explicit pre-loaded session list (skips querying `index.listSessions`). */
  sessions?: readonly Session[];
  /** Clock override (tests). */
  now?: () => number;
  /** Abort signal (serve / ingest shutdown). */
  signal?: AbortSignal;
  /** Wraps each score write/delete (serve's writer lane). */
  write?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** True: do not write or delete any scores in the store. */
  dryRun?: boolean;
  /** True: evaluate active (non-ended, non-quiet) sessions too (used by `invariants test`). */
  includeActive?: boolean;
  /** True: live ingest/serve pass (skips unchanged already-scored ended sessions; config errors are logged, never thrown). */
  live?: boolean;
  /** True: record config errors for unrelated other repositories instead of failing the run (used by CLI `check`). */
  tolerantOtherRepos?: boolean;
  /** True: include eval/experiment/bench trials even when `applies` does not scope them. */
  includeTrials?: boolean;
  /** Non-fatal warning/error sink. */
  log?: (message: string) => void;
}

export interface InvariantViolation {
  name: string;
  severity: InvariantSeverity;
  target: "session" | "run";
  targetId: string;
  group?: InvariantGroup;
  comment: string;
  eventIds?: string[];
}

export interface InvariantSummary {
  name: string;
  source: string;
  origin: CompiledInvariant["origin"];
  kind: "session" | "group";
  group?: InvariantGroup;
  severity: InvariantSeverity;
  version: string;
  checked: number;
  passed: number;
  failed: number;
  violations: InvariantViolation[];
}

export interface RunInvariantsResult {
  ran: boolean;
  checked: number;
  passed: number;
  violations: number;
  errors: number;
  warnings: number;
  written: number;
  skipped: number;
  invariants: InvariantSummary[];
  configErrors?: string[];
}

export interface SessionTestOutcome {
  name: string;
  source: string;
  kind: "session" | "group";
  group?: InvariantGroup;
  severity: InvariantSeverity;
  status: "pass" | "fail" | "n/a";
  explanation?: string;
  eventIds?: string[];
}

export interface PruneResult {
  deleted: number;
  pruned: string[];
}

interface CheckVerdict {
  status: "pass" | "fail" | "n/a";
  explanation?: string;
  eventIds?: string[];
}

function makeRedactor(deps: InvariantDeps): Redactor {
  if (deps.config) {
    return createRedactor({
      redact: deps.config.capture.redact,
      patterns: deps.config.capture.redactPatterns,
      env: deps.env,
    });
  }
  return createRedactor({ redact: ["secrets"], env: deps.env });
}

function round9(x: number): number {
  return Math.round(x * 1e9) / 1e9;
}

function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function isSessionEligible(s: Session, now: number, afterMs: number): boolean {
  if (s.endedAt !== undefined) return true;
  return now - lastActivity(s) >= afterMs;
}

function sameRealPath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

function appliesNodeAt(inv: CompiledInvariant, now: number): Node | undefined {
  if (!inv.appliesQuery) return undefined;
  if (!inv.appliesHasRelativeTime || inv.def.applies === undefined) return inv.appliesQuery.root;
  return parseWhere(inv.def.applies, { now, refs: false }).root;
}

function expectNodeAt(inv: CompiledInvariant, now: number): Node | undefined {
  if (!inv.expectQuery) return undefined;
  if (!inv.expectHasRelativeTime || inv.def.expect === undefined) return inv.expectQuery.root;
  return parseWhere(inv.def.expect, { now, refs: false }).root;
}

function firstEventText(events: readonly AgentEvent[], kind: "user.message" | "assistant.message", reverse = false): string {
  const step = reverse ? -1 : 1;
  const start = reverse ? events.length - 1 : 0;
  for (let i = start; i >= 0 && i < events.length; i += step) {
    const e = events[i]!;
    if (e.kind !== kind) continue;
    if (typeof e.payload?.text === "string") return e.payload.text;
    if (typeof e.payload?.content === "string") return e.payload.content;
  }
  return "";
}

function buildPredicateCtx(session: Session, events: readonly AgentEvent[]) {
  const sorted = events
    .map((e, i) => [e, i] as const)
    .sort((a, b) => a[0].ts - b[0].ts || a[1] - b[1])
    .map(([e]) => e);
  const input = firstEventText(sorted, "user.message", false) || session.title || "";
  const output = firstEventText(sorted, "assistant.message", true);
  const metadata: Record<string, unknown> = { agent: session.agent, sessionId: session.id };
  if (session.model) metadata.model = session.model;
  if (session.title) metadata.title = session.title;
  const trace: TraceEvent[] = sorted.map((e) => {
    const row: TraceEvent & {
      sessionId: string;
      agent: AgentEvent["agent"];
      subagentId?: string;
      durationMs?: number;
      parentId?: string;
      cwd?: string;
      repo?: AgentEvent["repo"];
    } = {
      id: e.id,
      kind: e.kind,
      ts: e.ts,
      sessionId: e.sessionId,
      agent: e.agent,
      payload: (e.payload ?? {}) as Record<string, unknown>,
    };
    if (e.subagentId !== undefined) row.subagentId = e.subagentId;
    if (e.durationMs !== undefined) row.durationMs = e.durationMs;
    if (e.parentId !== undefined) row.parentId = e.parentId;
    const cwd = e.cwd ?? session.cwd;
    const repo = e.repo ?? session.repo;
    if (cwd !== undefined) row.cwd = cwd;
    if (repo !== undefined) row.repo = repo;
    return row;
  });
  return predicateContext({ input, output, metadata, trace });
}

function evaluatePaths(inv: CompiledInvariant, session: Session, events: readonly AgentEvent[]): CheckVerdict {
  const pspec = inv.paths;
  if (!pspec) return { status: "n/a" };

  const scopeRes = resolveSessionScope(session, events, pspec.scopeMode);
  if (pspec.allRequireScope) {
    if (scopeRes.status === "absent") {
      return { status: "n/a", explanation: "no scope set on session" };
    }
    if (scopeRes.status === "invalid") {
      return {
        status: "fail",
        explanation: `invalid ${scopeRes.source} scope ${JSON.stringify(scopeRes.raw)} rejected`,
      };
    }
  }

  const validScope = scopeRes.status === "ok" ? scopeRes.value : undefined;
  const bad: { display: string; eventId: string }[] = [];
  const eventIds: string[] = [];

  for (const e of events) {
    if (e.kind !== "file.change") continue;
    const raws = fileChangeRawPaths(e);
    for (const rawPath of raws) {
      const rel = normalizeRelPath(rawPath, e.cwd ?? session.cwd, session.repo?.root);
      if (rel === undefined) {
        bad.push({ display: `${JSON.stringify(rawPath)} [outside repo]`, eventId: e.id });
        eventIds.push(e.id);
      } else if (!matchAllowedPaths(rel, pspec.raw, validScope)) {
        bad.push({ display: rel, eventId: e.id });
        eventIds.push(e.id);
      }
    }
  }

  if (bad.length === 0) return { status: "pass" };

  const shown = bad.slice(0, 5).map((b) => `${b.display} (${b.eventId})`);
  const more = bad.length > 5 ? ` (+${bad.length - 5} more)` : "";
  const uniqueIds = [...new Set(eventIds)].slice(0, 20);
  return {
    status: "fail",
    explanation: `disallowed file changes: ${shown.join(", ")}${more}`,
    eventIds: uniqueIds,
  };
}

/** Evaluates `expect` + `paths` for a session that already passed `applies`. */
function evaluateSessionChecks(
  inv: CompiledInvariant,
  session: Session,
  getEvents: () => AgentEvent[],
  getPredicateCtx: () => ReturnType<typeof predicateContext>,
  matchCtx: MatchContext,
  now: number,
): CheckVerdict {
  let expectVerdict: CheckVerdict = { status: "n/a" };
  if (inv.expectKind === "predicate" && inv.predicate) {
    const raw = inv.predicate(getPredicateCtx());
    const outcome = normalizePredicateResult(raw);
    if (outcome.answer === null) {
      expectVerdict = outcome.explanation ? { status: "n/a", explanation: outcome.explanation } : { status: "n/a" };
    } else if (outcome.answer) {
      expectVerdict = { status: "pass" };
      if (outcome.explanation) expectVerdict.explanation = outcome.explanation;
      if (outcome.eventIds?.length) expectVerdict.eventIds = outcome.eventIds;
    } else {
      const ids = outcome.eventIds?.length ? [...new Set(outcome.eventIds)] : undefined;
      let expl = outcome.explanation ?? `predicate "${inv.def.expect}" failed`;
      if (ids?.length && !ids.some((id) => expl.includes(id))) {
        expl = `${expl} (events: ${ids.slice(0, 5).join(", ")})`;
      }
      expectVerdict = { status: "fail", explanation: expl };
      if (ids?.length) expectVerdict.eventIds = ids;
    }
  } else if (inv.expectKind === "where") {
    const expectNode = expectNodeAt(inv, now);
    const ok = matchesSession(expectNode, session, getEvents, matchCtx);
    if (ok) {
      expectVerdict = { status: "pass" };
    } else {
      let expl = `session did not satisfy "${inv.def.expect}"`;
      if (session.endedAt === undefined && inv.def.expect?.includes("is:ended")) {
        expl = `session has not ended (quiet for ${formatAge(now - lastActivity(session))})`;
      }
      expectVerdict = { status: "fail", explanation: expl };
    }
  }

  const pathsVerdict = inv.paths ? evaluatePaths(inv, session, getEvents()) : { status: "n/a" as const };

  if (expectVerdict.status === "fail" || pathsVerdict.status === "fail") {
    const parts: string[] = [];
    const ids: string[] = [];
    if (expectVerdict.status === "fail") {
      if (expectVerdict.explanation) parts.push(expectVerdict.explanation);
      if (expectVerdict.eventIds) ids.push(...expectVerdict.eventIds);
    }
    if (pathsVerdict.status === "fail") {
      if (pathsVerdict.explanation) parts.push(pathsVerdict.explanation);
      if (pathsVerdict.eventIds) ids.push(...pathsVerdict.eventIds);
    }
    const verdict: CheckVerdict = {
      status: "fail",
      explanation: parts.join("; ") || `invariant "${inv.name}" violated`,
    };
    if (ids.length) verdict.eventIds = [...new Set(ids)];
    return verdict;
  }

  if (expectVerdict.status === "pass" || pathsVerdict.status === "pass") {
    const verdict: CheckVerdict = { status: "pass" };
    if (expectVerdict.explanation) verdict.explanation = expectVerdict.explanation;
    if (expectVerdict.eventIds?.length) verdict.eventIds = expectVerdict.eventIds;
    return verdict;
  }

  const na: CheckVerdict = { status: "n/a" };
  if (expectVerdict.explanation ?? pathsVerdict.explanation) {
    na.explanation = expectVerdict.explanation ?? pathsVerdict.explanation;
  }
  return na;
}

// ---------------------------------------------------------------- groups

export interface GroupBucket {
  kind: InvariantGroup;
  /** Immutable group identity used for deterministic score IDs (`runId`, `rootId`, or `${hostId}/workflow/${workflowId}`). */
  key: string;
  /** Human-readable identifier included in explanations (includes `workflowId` for workflow groups). */
  label: string;
  target: "session" | "run";
  targetId: string;
  members: Session[];
}

export interface GroupMetricsSnapshot {
  cost: number;
  tokens: number;
  "tool.errors": number;
  sessions: number;
  "files.shared": number;
  "failed.rate": number;
  unended: number;
  sharedFiles: { path: string; sessions: number }[];
}

function cmpSessionOrder(a: Session, b: Session): number {
  return a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Finds the top-most parent session id of `s` within `byId` (cycle-safe; groups orphan siblings under their missing parent id). */
function treeRootId(s: Session, byId: ReadonlyMap<string, Session>): string {
  const seen = new Set<string>([s.id]);
  let cur = s;
  while (cur.parent?.sessionId) {
    const pid = cur.parent.sessionId;
    if (seen.has(pid)) break;
    const parent = byId.get(pid);
    if (!parent) return pid;
    seen.add(pid);
    cur = parent;
  }
  return cur.id;
}

/** Finds the workflow key `(hostSessionId, workflowId)` of `s` (or its nearest ancestor with `workflowId`). */
function workflowOfSession(s: Session, byId: ReadonlyMap<string, Session>): { key: string; hostId: string; workflowId: string } | undefined {
  const seen = new Set<string>([s.id]);
  let cur: Session | undefined = s;
  while (cur) {
    if (cur.parent?.workflowId) {
      const hostId = cur.parent.sessionId;
      const wfId = cur.parent.workflowId;
      return { key: `${hostId}/workflow/${wfId}`, hostId, workflowId: wfId };
    }
    const pid = cur.parent?.sessionId;
    if (!pid || seen.has(pid)) return undefined;
    seen.add(pid);
    cur = byId.get(pid);
  }
  return undefined;
}

/** Resolves the top-level host session id for `hostId` if present in `byId`. */
function resolveTopLevelHost(hostId: string, byId: ReadonlyMap<string, Session>): string | undefined {
  const host = byId.get(hostId);
  if (!host) return undefined;
  const top = treeRootId(host, byId);
  return byId.has(top) ? top : host.id;
}

/** Returns the group key of `s` for `kind`, or `undefined` when `s` does not belong to a group of that kind. */
function groupKeyOfSession(kind: InvariantGroup, s: Session, allById: ReadonlyMap<string, Session>): string | undefined {
  if (kind === "run") return s.runId;
  if (kind === "tree") return treeRootId(s, allById);
  return workflowOfSession(s, allById)?.key;
}

/**
 * Hydrates complete group membership from `index` for every `run`, `tree`, and
 * `workflow` touched by `seeds` so narrowed queries (`--since`, `--where`, live
 * lookback) never evaluate partial groups or overwrite violations with false passes.
 */
async function hydrateGroupsForSessions(
  index: IndexStore,
  seeds: readonly Session[],
  needRun: boolean,
  needTreeOrWorkflow: boolean,
): Promise<Map<string, Session>> {
  const byId = new Map<string, Session>();
  for (const s of seeds) byId.set(s.id, s);

  if (needRun) {
    const runIds = new Set<string>();
    for (const s of seeds) {
      if (s.runId) runIds.add(s.runId);
    }
    for (const runId of runIds) {
      const siblings = await index.listSessions({ runId, limit: SCAN_LIMIT });
      for (const sib of siblings) {
        if (!byId.has(sib.id)) byId.set(sib.id, sib);
      }
    }
  }

  if (needTreeOrWorkflow) {
    const rootsToExpand = new Set<string>();
    const fetchedUp = new Set<string>();
    const queueUp: Session[] = [...seeds];
    while (queueUp.length > 0) {
      const cur = queueUp.pop()!;
      const pid = cur.parent?.sessionId;
      if (!pid) {
        rootsToExpand.add(cur.id);
        continue;
      }
      if (byId.has(pid)) {
        if (!fetchedUp.has(pid)) {
          fetchedUp.add(pid);
          queueUp.push(byId.get(pid)!);
        }
        continue;
      }
      if (fetchedUp.has(pid)) continue;
      fetchedUp.add(pid);
      const parent = await index.getSession(pid);
      if (parent) {
        byId.set(parent.id, parent);
        queueUp.push(parent);
      } else {
        // Parent is absent from the store; still expand siblings sharing this parentSessionId.
        rootsToExpand.add(pid);
        rootsToExpand.add(cur.id);
      }
    }

    const expanded = new Set<string>();
    const bfs: string[] = [...rootsToExpand];
    for (const s of seeds) bfs.push(s.id);
    while (bfs.length > 0) {
      const id = bfs.pop()!;
      if (expanded.has(id)) continue;
      expanded.add(id);
      const children = await index.listSessions({ parentSessionId: id, limit: SCAN_LIMIT });
      for (const ch of children) {
        if (!byId.has(ch.id)) byId.set(ch.id, ch);
        if (!expanded.has(ch.id)) bfs.push(ch.id);
      }
    }
  }

  return byId;
}

/**
 * Groups `applicable` sessions by `kind` (`run`, `tree`, or `workflow`).
 * `allById` holds hydrated ancestor/sibling sessions so `tree` targets the
 * top-level `rootId` and `workflow` targets the top-level host session (falling
 * back to earliest member only when the root/host is absent from the store).
 */
export function buildGroups(
  kind: InvariantGroup,
  applicable: readonly Session[],
  allById: ReadonlyMap<string, Session>,
): GroupBucket[] {
  const buckets = new Map<string, { label: string; target: "session" | "run"; targetId?: string; members: Session[] }>();

  for (const s of applicable) {
    if (kind === "run") {
      if (!s.runId) continue;
      let b = buckets.get(s.runId);
      if (!b) {
        b = { label: s.runId, target: "run", targetId: s.runId, members: [] };
        buckets.set(s.runId, b);
      }
      b.members.push(s);
    } else if (kind === "tree") {
      const rootId = treeRootId(s, allById);
      let b = buckets.get(rootId);
      if (!b) {
        b = { label: rootId, target: "session", targetId: allById.has(rootId) ? rootId : undefined, members: [] };
        buckets.set(rootId, b);
      }
      b.members.push(s);
    } else {
      const wf = workflowOfSession(s, allById);
      if (!wf) continue;
      let b = buckets.get(wf.key);
      if (!b) {
        // Anchor on the workflow's top-level host session (when present in the store) so
        // default `sessions --where 'is:violating'` and alerts surface workflow violations.
        // Score IDs are keyed on `("workflow", wf.key, name)`, so multiple workflows under
        // one host never collide and late-arriving hosts update target_id in place.
        const hostTarget = resolveTopLevelHost(wf.hostId, allById);
        b = { label: wf.workflowId, target: "session", targetId: hostTarget, members: [] };
        buckets.set(wf.key, b);
      }
      b.members.push(s);
    }
  }

  const out: GroupBucket[] = [];
  for (const [key, b] of buckets) {
    if (b.members.length === 0) continue;
    b.members.sort(cmpSessionOrder);
    const targetId = b.targetId ?? b.members[0]!.id;
    out.push({ kind, key, label: b.label, target: b.target, targetId, members: b.members });
  }
  out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return out;
}

/** Computes all group metrics for one group bucket. Loads events only when `needSharedFiles` is true. */
export async function computeGroupMetrics(
  members: readonly Session[],
  needSharedFiles: boolean,
  loadEvents: (s: Session) => Promise<AgentEvent[]>,
): Promise<GroupMetricsSnapshot> {
  let cost = 0;
  let tokens = 0;
  let toolErrors = 0;
  let failed = 0;
  let unended = 0;

  for (const s of members) {
    const u = s.stats?.usage;
    if (u) {
      if (typeof u.costUsd === "number" && Number.isFinite(u.costUsd)) cost += u.costUsd;
      tokens += (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
    }
    toolErrors += s.stats?.toolErrors ?? 0;
    if ((s.flags ?? []).some(isFailureFlag)) failed++;
    if (s.endedAt === undefined) unended++;
  }

  const sharedFiles: { path: string; sessions: number }[] = [];
  if (needSharedFiles) {
    const byKey = new Map<string, { path: string; sessions: Set<string> }>();
    for (const s of members) {
      const events = await loadEvents(s);
      // Key by `(repo.main ?? repo.root ?? "", rel)` so edits to same-named files in
      // different repos don't collide while worktrees of the same repo still conflict.
      const repoScope = s.repo?.main ?? s.repo?.root ?? "";
      const seenInSession = new Set<string>();
      for (const e of events) {
        if (e.kind !== "file.change") continue;
        for (const rawPath of fileChangeRawPaths(e)) {
          const rel = normalizeRelPath(rawPath, e.cwd ?? s.cwd, s.repo?.root);
          if (rel === undefined) continue;
          const fileKey = `${repoScope}\0${rel}`;
          if (seenInSession.has(fileKey)) continue;
          seenInSession.add(fileKey);
          let entry = byKey.get(fileKey);
          if (!entry) {
            entry = { path: rel, sessions: new Set<string>() };
            byKey.set(fileKey, entry);
          }
          entry.sessions.add(s.id);
        }
      }
    }
    for (const entry of byKey.values()) {
      if (entry.sessions.size > 1) sharedFiles.push({ path: entry.path, sessions: entry.sessions.size });
    }
    sharedFiles.sort((a, b) => b.sessions - a.sessions || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  return {
    cost: round9(cost),
    tokens,
    "tool.errors": toolErrors,
    sessions: members.length,
    "files.shared": sharedFiles.length,
    "failed.rate": members.length === 0 ? 0 : failed / members.length,
    unended,
    sharedFiles,
  };
}

function compareMetric(actual: number, op: GroupComparison["op"], expected: number): boolean {
  switch (op) {
    case ":":
      return actual === expected;
    case "<":
      return actual < expected;
    case "<=":
      return actual <= expected;
    case ">":
      return actual > expected;
    case ">=":
      return actual >= expected;
  }
}

function formatMetricValue(metric: GroupMetric, value: number): string {
  if (metric === "cost") return `$${value.toFixed(value < 1 ? 4 : 2)}`;
  if (metric === "failed.rate") return `${round9(value)}`;
  return String(value);
}

function evaluateGroupComparisons(
  inv: CompiledInvariant,
  group: GroupBucket,
  metrics: GroupMetricsSnapshot,
): CheckVerdict {
  const comparisons = inv.groupComparisons ?? [];
  const failedParts: string[] = [];
  for (const c of comparisons) {
    const actual = metrics[c.metric];
    if (!compareMetric(actual, c.op, c.value)) {
      let detail = `${c.metric}=${formatMetricValue(c.metric, actual)} (expected ${c.raw})`;
      if (c.metric === "files.shared" && metrics.sharedFiles.length > 0) {
        const shown = metrics.sharedFiles
          .slice(0, 5)
          .map((f) => `${f.path} (${f.sessions} sessions)`)
          .join(", ");
        const more = metrics.sharedFiles.length > 5 ? ` (+${metrics.sharedFiles.length - 5} more)` : "";
        detail += `: ${shown}${more}`;
      }
      failedParts.push(detail);
    }
  }
  if (failedParts.length === 0) return { status: "pass" };
  return {
    status: "fail",
    explanation: `${group.kind} ${group.label}: ${failedParts.join("; ")}`,
  };
}

// ---------------------------------------------------------------- main evaluation engine

function buildExistingScoreLookup(existing: readonly Score[]): ScoresOf {
  const bySession = new Map<string, Score[]>();
  const byRun = new Map<string, Score[]>();
  for (const sc of existing) {
    if (sc.source !== "monitor" || sc.by !== "invariant" || sc.dataType !== "boolean" || sc.value !== false) continue;
    if (sc.target === "session") {
      const arr = bySession.get(sc.targetId);
      if (arr) arr.push(sc);
      else bySession.set(sc.targetId, [sc]);
    } else if (sc.target === "run") {
      const arr = byRun.get(sc.targetId);
      if (arr) arr.push(sc);
      else byRun.set(sc.targetId, [sc]);
    }
  }
  return (s: Session): readonly Score[] => {
    const direct = bySession.get(s.id);
    const fromRun = s.runId !== undefined ? byRun.get(s.runId) : undefined;
    if (!direct) return fromRun ?? [];
    if (!fromRun) return direct;
    return [...direct, ...fromRun];
  };
}

/** Resolves the repo root to read `.coding.sh/invariants.toml` for one session (prefers `repo.root`, falling back to `repo.main` when a worktree was deleted). */
export function sessionRepoRoot(s: Session): string | undefined {
  if (s.repo?.root) {
    if (existsSync(s.repo.root)) return s.repo.root;
    if (s.repo.main && existsSync(s.repo.main)) return s.repo.main;
    return s.repo.root;
  }
  return undefined;
}

/**
 * Evaluates compiled invariants over sessions in `deps.index`, persisting boolean
 * monitor scores (`source: "monitor"`, `by: "invariant"`) with deterministic IDs
 * and skipping unchanged rows.
 */
export async function runInvariants(deps: InvariantDeps, opts: RunInvariantsOptions = {}): Promise<RunInvariantsResult> {
  const now = (opts.now ?? Date.now)();
  const dryRun = opts.dryRun === true;
  const live = opts.live === true;
  const includeActive = opts.includeActive === true;

  if (!dryRun && (!deps.index.putScore || !deps.index.listScores)) {
    throw new Error(`the ${deps.index.kind} store does not keep scores`);
  }

  const userFile = opts.userFile === null ? null : (opts.userFile ?? deps.paths?.invariants ?? paths(deps.env).invariants);

  // Load explicit invariants up front when supplied (or `--file`).
  let sharedInvariants: readonly CompiledInvariant[] | undefined = opts.invariants;
  if (!sharedInvariants && opts.file !== undefined) {
    sharedInvariants = loadCompiledInvariants({ env: deps.env, file: opts.file }).invariants;
  }

  // Load candidate sessions.
  let sessions: Session[];
  if (opts.sessions !== undefined) {
    sessions = [...opts.sessions];
  } else {
    const filter: SessionFilter = {};
    if (opts.runId !== undefined) filter.runId = opts.runId;
    if (opts.since !== undefined) filter.since = opts.since;
    // Subagents are INCLUDED by default (no parentSessionId: null).
    // Trials are filtered per-invariant below so invariants with `applies = "is:trial"` still see them.
    if (opts.where?.root) {
      const found = await findSessions(deps.index, { root: opts.where.root }, { filter, limit: SCAN_LIMIT });
      sessions = found.sessions;
    } else {
      sessions = await deps.index.listSessions({ ...filter, limit: SCAN_LIMIT });
    }
  }

  // Map each session to the compiled invariants active for its OWN repository (never leaking cwdRepo onto repo-less sessions!).
  const configErrors: string[] = [];
  const invariantsByRepo = new Map<string, readonly CompiledInvariant[]>();
  const activeByKey = new Map<string, { inv: CompiledInvariant; sessions: Session[] }>();

  const registerForRepo = (invList: readonly CompiledInvariant[], s: Session) => {
    for (const inv of invList) {
      const key = `${inv.origin}\0${inv.source}\0${inv.name}\0${inv.version}`;
      let entry = activeByKey.get(key);
      if (!entry) {
        entry = { inv, sessions: [] };
        activeByKey.set(key, entry);
      }
      entry.sessions.push(s);
    }
  };

  if (sharedInvariants) {
    for (const inv of sharedInvariants) {
      const key = `${inv.origin}\0${inv.source}\0${inv.name}\0${inv.version}`;
      activeByKey.set(key, { inv, sessions: [...sessions] });
    }
  } else {
    // Register invariants from explicit repoRoot or userFile even when 0 sessions match,
    // without attaching repo-less sessions to `opts.repoRoot`.
    if (opts.repoRoot !== undefined || (userFile && existsSync(userFile))) {
      try {
        const baseSet = loadCompiledInvariants({ env: deps.env, userFile, repoRoot: opts.repoRoot });
        for (const inv of baseSet.invariants) {
          const key = `${inv.origin}\0${inv.source}\0${inv.name}\0${inv.version}`;
          if (!activeByKey.has(key)) activeByKey.set(key, { inv, sessions: [] });
        }
      } catch (err) {
        if (live && err instanceof InvariantConfigError) {
          configErrors.push(err.message);
          opts.log?.(`invariants: ${err.message}`);
        } else {
          throw err;
        }
      }
    }

    for (const s of sessions) {
      const repoRoot = sessionRepoRoot(s);
      const repoKey = repoRoot ?? "";
      let invList = invariantsByRepo.get(repoKey);
      if (invList === undefined) {
        try {
          invList = loadCompiledInvariants({ env: deps.env, userFile, repoRoot }).invariants;
        } catch (err) {
          const canTolerate =
            err instanceof InvariantConfigError &&
            (live || (opts.tolerantOtherRepos === true && repoRoot !== undefined && !sameRealPath(repoRoot, opts.repoRoot)));
          if (canTolerate) {
            configErrors.push(err.message);
            opts.log?.(`invariants: ${err.message}`);
            invList = [];
          } else {
            throw err;
          }
        }
        invariantsByRepo.set(repoKey, invList);
      }
      registerForRepo(invList, s);
    }
  }

  if (activeByKey.size === 0) {
    const empty: RunInvariantsResult = {
      ran: false,
      checked: 0,
      passed: 0,
      violations: 0,
      errors: 0,
      warnings: 0,
      written: 0,
      skipped: 0,
      invariants: [],
    };
    if (configErrors.length) empty.configErrors = configErrors;
    return empty;
  }

  // Hydrate complete group membership from the store whenever any group invariant is active (H4).
  const activeEntries = [...activeByKey.values()];
  const needRunHydrate = activeEntries.some((e) => e.inv.group === "run");
  const needTreeOrWfHydrate = activeEntries.some((e) => e.inv.group === "tree" || e.inv.group === "workflow");
  const hydratedById =
    needRunHydrate || needTreeOrWfHydrate
      ? await hydrateGroupsForSessions(deps.index, sessions, needRunHydrate, needTreeOrWfHydrate)
      : new Map(sessions.map((s) => [s.id, s]));

  // Batch-load existing invariant scores ONCE.
  const existingScores = deps.index.listScores ? await deps.index.listScores({ source: "monitor", by: "invariant" }) : [];
  const existingById = new Map<string, Score>();
  for (const sc of existingScores) existingById.set(sc.id, sc);

  // Lazy caches for trial sets, score lookup, per-session events, and PredicateContext.
  let trialSetsPromise: Promise<TrialSets> | undefined;
  const getTrialSets = (): Promise<TrialSets> => {
    trialSetsPromise ??= loadTrialSets(deps.index);
    return trialSetsPromise;
  };
  const trialSets = hydratedById.size > 0 ? await getTrialSets() : { runIds: new Set<string>(), expIds: new Set<string>() };

  const anyNeedsScores = activeEntries.some((e) => e.inv.needsScores);
  const scoresOf = anyNeedsScores ? buildExistingScoreLookup(existingScores) : undefined;
  const matchCtx: MatchContext = { trial: trialSets };
  if (scoresOf) matchCtx.scoresOf = scoresOf;

  const eventsCache = new Map<string, AgentEvent[]>();
  const predicateCtxCache = new Map<string, ReturnType<typeof predicateContext>>();
  const loadEvents = async (s: Session): Promise<AgentEvent[]> => {
    const cached = eventsCache.get(s.id);
    if (cached !== undefined) return cached;
    const loaded = await deps.index.listEvents(s.id);
    eventsCache.set(s.id, loaded);
    return loaded;
  };
  const getPredCtx = (s: Session, evs: readonly AgentEvent[]) => {
    let ctx = predicateCtxCache.get(s.id);
    if (!ctx) {
      ctx = buildPredicateCtx(s, evs);
      predicateCtxCache.set(s.id, ctx);
    }
    return ctx;
  };

  const redactor = makeRedactor(deps);

  let totalChecked = 0;
  let totalPassed = 0;
  let totalViolations = 0;
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalWritten = 0;
  let totalSkipped = 0;

  const summaries: InvariantSummary[] = [];

  const clearStaleScore = async (scoreId: string): Promise<void> => {
    if (dryRun || !deps.index.deleteScores || !existingById.has(scoreId)) return;
    const doDelete = () => deps.index.deleteScores!({ id: scoreId });
    await (opts.write ? opts.write(doDelete) : doDelete());
    existingById.delete(scoreId);
  };

  const persistScore = async (
    inv: CompiledInvariant,
    scoreId: string,
    target: "session" | "run",
    targetId: string,
    passed: boolean,
    rawComment: string | undefined,
  ): Promise<string | undefined> => {
    const redactedComment = !passed && rawComment ? redactor.string(rawComment).slice(0, MAX_COMMENT_LEN) : undefined;
    if (dryRun) return redactedComment;

    const expectedSessionId = target === "session" ? targetId : undefined;
    const prev = existingById.get(scoreId);
    if (
      prev &&
      prev.target === target &&
      prev.targetId === targetId &&
      prev.sessionId === expectedSessionId &&
      prev.judgeVersion === inv.version &&
      prev.value === passed &&
      prev.comment === redactedComment
    ) {
      totalSkipped++;
      return redactedComment;
    }

    const score: Score = {
      id: scoreId,
      target,
      targetId,
      name: inv.name,
      dataType: "boolean",
      value: passed,
      source: "monitor",
      by: "invariant",
      judgeVersion: inv.version,
      ts: now,
    };
    if (expectedSessionId !== undefined) score.sessionId = expectedSessionId;
    if (redactedComment !== undefined) score.comment = redactedComment;

    const doWrite = () => deps.index.putScore!(score);
    await (opts.write ? opts.write(doWrite) : doWrite());
    existingById.set(scoreId, score);
    totalWritten++;
    return redactedComment;
  };

  for (const { inv, sessions: scopeSessions } of activeEntries) {
    if (opts.signal?.aborted) break;

    const summary: InvariantSummary = {
      name: inv.name,
      source: inv.source,
      origin: inv.origin,
      kind: inv.group ? "group" : "session",
      severity: inv.severity,
      version: inv.version,
      checked: 0,
      passed: 0,
      failed: 0,
      violations: [],
    };
    if (inv.group) summary.group = inv.group;
    summaries.push(summary);

    const allowTrials = opts.includeTrials === true || opts.runId !== undefined || inv.appliesScopesTrials;

    if (!inv.group) {
      // ---- per-session invariant
      const applies = appliesNodeAt(inv, now);
      const canLiveSkip =
        live &&
        !inv.needsScores &&
        !inv.appliesHasRelativeTime &&
        !inv.expectHasRelativeTime;

      for (const s of scopeSessions) {
        if (opts.signal?.aborted) break;
        if (!allowTrials && isTrialSession(s, trialSets)) continue;
        if (!includeActive && !isSessionEligible(s, now, inv.afterMs)) continue;

        const scoreId = invariantScoreId("session", s.id, inv.name);

        // H2: In live mode, skip reloading events for unchanged already-scored ended sessions.
        if (canLiveSkip && s.endedAt !== undefined) {
          const prev = existingById.get(scoreId);
          if (prev && prev.judgeVersion === inv.version && prev.ts >= lastActivity(s)) {
            summary.checked++;
            totalChecked++;
            if (prev.value === true) {
              summary.passed++;
              totalPassed++;
            } else {
              summary.failed++;
              totalViolations++;
              if (inv.severity === "error") totalErrors++;
              else totalWarnings++;
              summary.violations.push({
                name: inv.name,
                severity: inv.severity,
                target: "session",
                targetId: s.id,
                comment: prev.comment ?? `invariant "${inv.name}" violated`,
              });
            }
            totalSkipped++;
            continue;
          }
        }

        // Evaluate `applies` ONCE (L5): check session-only applies before loading events.
        if (applies && !inv.appliesNeedsEvents) {
          if (!matchesSession(applies, s, () => [], matchCtx)) {
            await clearStaleScore(scoreId);
            continue;
          }
        }

        // Load events lazily ONLY when this applicable invariant actually needs them.
        let evs: AgentEvent[] = [];
        if (inv.needsEvents) {
          evs = await loadEvents(s);
        }
        const getEvents = () => evs;

        if (applies && inv.appliesNeedsEvents) {
          if (!matchesSession(applies, s, getEvents, matchCtx)) {
            await clearStaleScore(scoreId);
            continue;
          }
        }

        const verdict = evaluateSessionChecks(inv, s, getEvents, () => getPredCtx(s, evs), matchCtx, now);
        if (verdict.status === "n/a") {
          await clearStaleScore(scoreId);
          continue;
        }

        const passed = verdict.status === "pass";
        const comment = await persistScore(inv, scoreId, "session", s.id, passed, verdict.explanation);
        summary.checked++;
        totalChecked++;
        if (passed) {
          summary.passed++;
          totalPassed++;
        } else {
          summary.failed++;
          totalViolations++;
          if (inv.severity === "error") totalErrors++;
          else totalWarnings++;
          const v: InvariantViolation = {
            name: inv.name,
            severity: inv.severity,
            target: "session",
            targetId: s.id,
            comment: comment ?? `invariant "${inv.name}" violated`,
          };
          if (verdict.eventIds?.length) v.eventIds = verdict.eventIds;
          summary.violations.push(v);
        }
      }
    } else {
      // ---- group invariant (run | tree | workflow)
      const groupKind = inv.group;
      const applies = appliesNodeAt(inv, now);

      // Determine which groups are touched by `scopeSessions` (respecting repo boundaries).
      const touchedKeys = new Set<string>();
      for (const s of scopeSessions) {
        const k = groupKeyOfSession(groupKind, s, hydratedById);
        if (k !== undefined) touchedKeys.add(k);
      }

      if (touchedKeys.size === 0) continue;

      // Gather COMPLETE hydrated membership across all touched groups (H4).
      const applicable: Session[] = [];
      for (const s of hydratedById.values()) {
        if (opts.signal?.aborted) break;
        const k = groupKeyOfSession(groupKind, s, hydratedById);
        if (k === undefined || !touchedKeys.has(k)) continue;
        if (!allowTrials && isTrialSession(s, trialSets)) continue;
        if (applies) {
          let evs: AgentEvent[] = [];
          if (inv.appliesNeedsEvents) evs = await loadEvents(s);
          if (!matchesSession(applies, s, () => evs, matchCtx)) continue;
        }
        applicable.push(s);
      }

      const groups = buildGroups(groupKind, applicable, hydratedById);
      const evaluatedKeys = new Set<string>();
      const checksUnended = (inv.groupComparisons ?? []).some((c) => c.metric === "unended");

      for (const g of groups) {
        if (opts.signal?.aborted) break;
        if (!touchedKeys.has(g.key)) continue;
        evaluatedKeys.add(g.key);

        if (live && !includeActive) {
          const ready = checksUnended
            ? g.members.every((m) => isSessionEligible(m, now, DEFAULT_AFTER_MS))
            : g.members.some((m) => isSessionEligible(m, now, DEFAULT_AFTER_MS));
          if (!ready) continue;
        }

        const scoreId = invariantScoreId(groupKind, g.key, inv.name);
        const metrics = await computeGroupMetrics(g.members, inv.needsFilesShared, loadEvents);
        const verdict = evaluateGroupComparisons(inv, g, metrics);
        if (verdict.status === "n/a") {
          await clearStaleScore(scoreId);
          continue;
        }

        const passed = verdict.status === "pass";
        const comment = await persistScore(inv, scoreId, g.target, g.targetId, passed, verdict.explanation);
        summary.checked++;
        totalChecked++;
        if (passed) {
          summary.passed++;
          totalPassed++;
        } else {
          summary.failed++;
          totalViolations++;
          if (inv.severity === "error") totalErrors++;
          else totalWarnings++;
          summary.violations.push({
            name: inv.name,
            severity: inv.severity,
            target: g.target,
            targetId: g.targetId,
            group: g.kind,
            comment: comment ?? `invariant "${inv.name}" violated`,
          });
        }
      }

      // M3: Clear stale group scores when `applies` narrowed out every member of a touched group.
      for (const key of touchedKeys) {
        if (!evaluatedKeys.has(key)) {
          await clearStaleScore(invariantScoreId(groupKind, key, inv.name));
        }
      }
    }
  }

  const out: RunInvariantsResult = {
    ran: true,
    checked: totalChecked,
    passed: totalPassed,
    violations: totalViolations,
    errors: totalErrors,
    warnings: totalWarnings,
    written: totalWritten,
    skipped: totalSkipped,
    invariants: summaries,
  };
  if (configErrors.length) out.configErrors = configErrors;
  return out;
}

/**
 * Dry-run evaluation of every active invariant against one session (used by
 * `coding.sh invariants test <session>`). Never writes to the store.
 */
export async function testSessionInvariants(
  deps: InvariantDeps,
  session: Session,
  invariants: readonly CompiledInvariant[],
  opts: { now?: () => number } = {},
): Promise<SessionTestOutcome[]> {
  const now = (opts.now ?? Date.now)();
  const trialSets = await loadTrialSets(deps.index);
  const existingScores = deps.index.listScores ? await deps.index.listScores({ source: "monitor", by: "invariant" }) : [];
  const anyNeedsScores = invariants.some((i) => i.needsScores);
  const matchCtx: MatchContext = { trial: trialSets };
  if (anyNeedsScores) matchCtx.scoresOf = buildExistingScoreLookup(existingScores);

  const eventsCache = new Map<string, AgentEvent[]>();
  const loadEvents = async (s: Session): Promise<AgentEvent[]> => {
    const cached = eventsCache.get(s.id);
    if (cached !== undefined) return cached;
    const loaded = await deps.index.listEvents(s.id);
    eventsCache.set(s.id, loaded);
    return loaded;
  };

  let hydratedPromise: Promise<Map<string, Session>> | undefined;
  const needRun = invariants.some((i) => i.group === "run");
  const needTreeOrWf = invariants.some((i) => i.group === "tree" || i.group === "workflow");
  const getHydrated = (): Promise<Map<string, Session>> => {
    hydratedPromise ??= hydrateGroupsForSessions(deps.index, [session], needRun, needTreeOrWf);
    return hydratedPromise;
  };

  let sessionPredCtx: ReturnType<typeof predicateContext> | undefined;
  const getSessionPredCtx = (evs: readonly AgentEvent[]) => {
    sessionPredCtx ??= buildPredicateCtx(session, evs);
    return sessionPredCtx;
  };

  const redactor = makeRedactor(deps);
  const results: SessionTestOutcome[] = [];

  for (const inv of invariants) {
    if (!inv.group) {
      if (!inv.appliesScopesTrials && isTrialSession(session, trialSets)) {
        results.push({
          name: inv.name,
          source: inv.source,
          kind: "session",
          severity: inv.severity,
          status: "n/a",
          explanation: "eval trial excluded (applies does not scope trials)",
        });
        continue;
      }
      const applies = appliesNodeAt(inv, now);
      if (applies && !inv.appliesNeedsEvents && !matchesSession(applies, session, () => [], matchCtx)) {
        results.push({
          name: inv.name,
          source: inv.source,
          kind: "session",
          severity: inv.severity,
          status: "n/a",
          explanation: `does not match applies "${inv.def.applies}"`,
        });
        continue;
      }
      const evs = inv.needsEvents ? await loadEvents(session) : [];
      if (applies && inv.appliesNeedsEvents && !matchesSession(applies, session, () => evs, matchCtx)) {
        results.push({
          name: inv.name,
          source: inv.source,
          kind: "session",
          severity: inv.severity,
          status: "n/a",
          explanation: `does not match applies "${inv.def.applies}"`,
        });
        continue;
      }
      const verdict = evaluateSessionChecks(inv, session, () => evs, () => getSessionPredCtx(evs), matchCtx, now);
      const row: SessionTestOutcome = {
        name: inv.name,
        source: inv.source,
        kind: "session",
        severity: inv.severity,
        status: verdict.status,
      };
      if (verdict.explanation) row.explanation = redactor.string(verdict.explanation).slice(0, MAX_COMMENT_LEN);
      if (verdict.eventIds?.length) row.eventIds = verdict.eventIds;
      results.push(row);
    } else {
      const byId = await getHydrated();
      const allowTrials = inv.appliesScopesTrials;
      const applies = appliesNodeAt(inv, now);
      const applicable: Session[] = [];
      for (const s of byId.values()) {
        if (!allowTrials && isTrialSession(s, trialSets)) continue;
        if (applies) {
          const evs = inv.appliesNeedsEvents ? await loadEvents(s) : [];
          if (!matchesSession(applies, s, () => evs, matchCtx)) continue;
        }
        applicable.push(s);
      }
      const groups = buildGroups(inv.group, applicable, byId);
      const matchingGroup = groups.find(
        (g) => g.members.some((m) => m.id === session.id) || (g.target === "session" && g.targetId === session.id),
      );
      if (!matchingGroup) {
        results.push({
          name: inv.name,
          source: inv.source,
          kind: "group",
          group: inv.group,
          severity: inv.severity,
          status: "n/a",
          explanation: `session is not in a ${inv.group} group`,
        });
        continue;
      }
      const metrics = await computeGroupMetrics(matchingGroup.members, inv.needsFilesShared, loadEvents);
      const verdict = evaluateGroupComparisons(inv, matchingGroup, metrics);
      const row: SessionTestOutcome = {
        name: inv.name,
        source: inv.source,
        kind: "group",
        group: inv.group,
        severity: inv.severity,
        status: verdict.status,
      };
      if (verdict.explanation) row.explanation = redactor.string(verdict.explanation).slice(0, MAX_COMMENT_LEN);
      results.push(row);
    }
  }

  return results;
}

/**
 * Deletes stored invariant scores whose names are no longer in `activeNames`.
 * Uses `IndexStore.deleteScores({ source: "monitor", by: "invariant", name })`.
 */
export async function pruneInvariantScores(
  index: IndexStore,
  activeNames: ReadonlySet<string>,
): Promise<PruneResult> {
  if (!index.listScores || !index.deleteScores) {
    throw new Error(`the ${index.kind} store does not support deleting scores`);
  }
  const scores = await index.listScores({ source: "monitor", by: "invariant" });
  const stale = new Set<string>();
  for (const sc of scores) {
    if (!activeNames.has(sc.name)) stale.add(sc.name);
  }
  const pruned = [...stale].sort();
  let deleted = 0;
  for (const name of pruned) {
    deleted += await index.deleteScores({ source: "monitor", by: "invariant", name });
  }
  return { deleted, pruned };
}

/**
 * Runs runtime invariants after an ingest pass or on the serve timer.
 * Completely independent of `monitors.json`: returns `undefined` cheaply when
 * neither `<codingShHome>/invariants.toml` nor any recent session's repo has
 * `.coding.sh/invariants.toml`. Never throws.
 */
export async function invariantsAfterIngest(
  deps: InvariantDeps,
  opts: Pick<RunInvariantsOptions, "since" | "now" | "signal" | "write" | "log"> = {},
): Promise<RunInvariantsResult | undefined> {
  if (!deps.index.putScore || !deps.index.listScores) return undefined;
  const now = (opts.now ?? Date.now)();
  const userFile = deps.paths?.invariants ?? paths(deps.env).invariants;
  const since = opts.since ?? now - LIVE_LOOKBACK_MS;

  try {
    const sessions = await deps.index.listSessions({ since, limit: SCAN_LIMIT });
    const repoRoots = new Set<string>();
    for (const s of sessions) {
      const r = sessionRepoRoot(s);
      if (r) repoRoots.add(r);
    }
    if (!hasAnyInvariantsFile(userFile, repoRoots)) return undefined;
    const runOpts: RunInvariantsOptions = {
      sessions,
      live: true,
      now: () => now,
    };
    if (opts.signal) runOpts.signal = opts.signal;
    if (opts.write) runOpts.write = opts.write;
    if (opts.log) runOpts.log = opts.log;
    return await runInvariants(deps, runOpts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    opts.log?.(`invariants: ${message}`);
    return {
      ran: false,
      checked: 0,
      passed: 0,
      violations: 0,
      errors: 0,
      warnings: 0,
      written: 0,
      skipped: 0,
      invariants: [],
      configErrors: [message],
    };
  }
}
