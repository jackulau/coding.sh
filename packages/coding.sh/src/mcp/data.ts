// Read-side queries behind the MCP tools: small, model-sized summaries over
// the index (never raw event dumps). Pure functions of an IndexStore so they
// test against the memory store.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { AgentEvent, IndexStore, Score, Session, SessionFilter } from "../core/types.ts";
import type { CacheBreakCause, CostByTokenType } from "../schema/index.ts";
import { CACHE_BREAK_FIX, CACHE_IDLE_FIX } from "../core/cache-breaks.ts";
import { cacheBaseline, CACHE_BASELINE_NOTE } from "../core/cache-baselines.ts";
import { mergeCallCopies } from "../core/call-copies.ts";
import { dateMs, isoMs } from "../core/dates.ts";
import { apportion, splitOf, TOKEN_TYPES } from "../core/pricing.ts";
import { isPushback } from "../core/pushback.ts";
import { failureFlags, isBackfillEvent } from "../core/sessions.ts";
import { weightsEventText } from "../core/weights.ts";
import { waitKind } from "../core/wait-tools.ts";
import { isAgentPromptMark } from "../core/waiting.ts";
import { isInvariantViolationFor, sortSessions } from "../query/match.ts";
import { assertScoresKept, QUERY_SCAN_CAP, sessionMatcher } from "../query/run.ts";
import { repoGroup, windowsSpelling, type Node, type Query } from "../query/where.ts";
import { isBare, repoPath } from "../core/git.ts";

type Obj = Record<string, unknown>;

/** Sessions read per aggregate query, newest first. Reported as `truncated` when hit. */
export const SCAN_CAP = 2000;
/**
 * Sessions a window's totals (usage, cache doctor) read. They fold over the scan and keep no
 * rows, so this is a stop for a runaway store, not a page size. Same as METRICS_SCAN_CAP.
 */
export const TOTALS_SCAN_CAP = 100_000;
/** Sessions whose events an event-level aggregate (latency, failures) reads. */
export const EVENT_SCAN_CAP = 300;

// ------------------------------------------------------------ formatting

/** Whitespace-folded, cut to n chars. */
export function clip(s: unknown, n = 160): string | undefined {
  if (typeof s !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ").trim();
  if (!t) return undefined;
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

export const iso = (ms: number | undefined): string | undefined => isoMs(ms);

/**
 * 850ms, 4.2s, 42s, 3m07s, 2h05m, as the CLI prints a duration (cli/output.ts duration()). It
 * rounds the whole value to the unit shown before splitting it, so 119.6s is 2m00s, not 1m60s.
 */
export function fmtMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "-";
  if (Math.round(ms) < 1000) return `${Math.round(ms)}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 100) return `${(tenths / 10).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  const m = Math.round(ms / 60e3);
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/** Local calendar day (YYYY-MM-DD) of an instant, in the server's time zone; "unknown" when out of the Date range. */
export function localDay(ms: number): string {
  const t = dateMs(ms);
  if (t === undefined) return "unknown";
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

// ------------------------------------------------------------ session summary

export interface SessionSummary extends Obj {
  id: string;
  agent: string;
}

/**
 * A session with no session.end and no activity for this long is reported as
 * not running. Backfilled transcripts never get a session.end, so endedAt alone
 * would call every one of them running forever.
 */
export const IDLE_MS = 30 * 60e3;

/** End of the last event seen: endedAt when known, else startedAt + wall time. */
export function lastActivity(s: Session): number {
  if (s.endedAt !== undefined) return s.endedAt;
  const wall = s.stats.latency?.wallMs;
  return typeof wall === "number" && Number.isFinite(wall) ? s.startedAt + wall : s.startedAt;
}

/** No end seen and active within IDLE_MS of `now`. */
export function isRunning(s: Session, now: number): boolean {
  return s.endedAt === undefined && now - lastActivity(s) < IDLE_MS;
}

export function sessionSummary(s: Session, now: number = Date.now()): SessionSummary {
  const u = s.stats.usage;
  return {
    id: s.id,
    agent: s.agent,
    // The host app that drove the agent (t3code), absent when none did.
    host: s.host,
    title: clip(s.title, 120),
    model: s.model,
    repo: s.repo?.root,
    // A linked worktree's session: the main checkout's root (RepoState.main), as show --json has it.
    repoMain: s.repo?.main,
    branch: s.repo?.branch,
    cwd: s.cwd && s.cwd !== s.repo?.root ? s.cwd : undefined,
    startedAt: iso(s.startedAt),
    endedAt: iso(s.endedAt),
    durationMs: s.endedAt !== undefined ? Math.max(0, s.endedAt - s.startedAt) : undefined,
    lastActivityAt: s.endedAt === undefined ? iso(lastActivity(s)) : undefined,
    running: isRunning(s, now),
    turns: s.stats.turns,
    toolCalls: s.stats.toolCalls,
    toolErrors: s.stats.toolErrors,
    llmErrors: s.stats.llmErrors,
    filesChanged: s.stats.filesChanged,
    tests: s.stats.testsPassed !== undefined || s.stats.testsFailed !== undefined ? { passed: s.stats.testsPassed ?? 0, failed: s.stats.testsFailed ?? 0 } : undefined,
    tokens: u && (u.inputTokens !== undefined || u.outputTokens !== undefined) ? { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cacheReadTokens ?? 0, cacheWrite: u.cacheWriteTokens ?? 0 } : undefined,
    costUsd: u?.costUsd !== undefined ? round4(u.costUsd) : undefined,
    costEstimated: (u?.estimatedCostUsd ?? 0) > 0 ? true : undefined,
    flags: s.flags.length ? s.flags : undefined,
    derails: s.stats.derails?.length ? s.stats.derails.map((d) => ({ flag: d.flag, at: iso(d.ts), index: d.index, eventId: d.eventId, detail: d.detail })) : undefined,
    waste: s.stats.waste,
    cacheBreaks: s.stats.cacheBreaks,
    weightEdits: s.stats.weightEdits,
    parentSessionId: s.parent?.sessionId,
    subagentType: s.parent?.type,
  };
}

// ------------------------------------------------------------ invariant violations

export interface ViolationSummary extends Obj {
  name: string;
  scope: "session" | "run";
  comment?: string;
}

export interface ViolationList {
  violations: ViolationSummary[];
  more: number;
}

/** Max violated invariants listed on one session summary or digest; `violationsMore` counts the rest. */
export const VIOLATION_CAP = 20;

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function formatViolations(scores: readonly Score[], s: Session, commentMax: number, cap = VIOLATION_CAP): ViolationList {
  const matched = scores.filter((sc) => isInvariantViolationFor(sc, s));
  if (!matched.length) return { violations: [], more: 0 };
  matched.sort(
    (a, b) =>
      b.ts - a.ts ||
      cmpStr(a.name, b.name) ||
      (a.target === "session" ? 0 : 1) - (b.target === "session" ? 0 : 1) ||
      cmpStr(a.id, b.id),
  );
  const violations = matched.slice(0, cap).map((sc): ViolationSummary => {
    const comment = clip(sc.comment, commentMax);
    const scope: "session" | "run" = sc.target === "run" ? "run" : "session";
    return comment ? { name: sc.name, scope, comment } : { name: sc.name, scope };
  });
  return { violations, more: Math.max(0, matched.length - cap) };
}

/**
 * Violated invariant monitor scores on `s` (direct session scores and, when `s.runId` is set,
 * run-level scores), newest first then by name. Empty when the store does not keep scores.
 */
export async function sessionViolations(index: IndexStore, s: Session, opts: { commentMax?: number; cap?: number } = {}): Promise<ViolationList> {
  if (!index.listScores) return { violations: [], more: 0 };
  const [direct, fromRun] = await Promise.all([
    index.listScores({ source: "monitor", by: "invariant", target: "session", targetId: s.id }),
    s.runId !== undefined ? index.listScores({ source: "monitor", by: "invariant", target: "run", targetId: s.runId }) : Promise.resolve<Score[]>([]),
  ]);
  const all = fromRun.length ? [...direct, ...fromRun] : direct;
  return formatViolations(all, s, opts.commentMax ?? 200, opts.cap ?? VIOLATION_CAP);
}

/**
 * Violated invariant monitor scores for a page of sessions, fetched with targeted `(target, targetId)`
 * lookups per session and unique `runId`. Returns an empty map when the store does not keep scores.
 */
export async function violationsBySession(index: IndexStore, sessions: readonly Session[], opts: { commentMax?: number; cap?: number } = {}): Promise<Map<string, ViolationList>> {
  const out = new Map<string, ViolationList>();
  if (!index.listScores || !sessions.length) return out;
  const listScores = index.listScores.bind(index);
  const runIds = [...new Set(sessions.map((s) => s.runId).filter((id): id is string => id !== undefined))];
  const [perSession, perRun] = await Promise.all([
    Promise.all(sessions.map((s) => listScores({ source: "monitor", by: "invariant", target: "session", targetId: s.id }))),
    Promise.all(runIds.map((runId) => listScores({ source: "monitor", by: "invariant", target: "run", targetId: runId }))),
  ]);
  const byRun = new Map<string, Score[]>();
  for (let i = 0; i < runIds.length; i++) byRun.set(runIds[i]!, perRun[i]!);
  const commentMax = opts.commentMax ?? 160;
  const cap = opts.cap ?? VIOLATION_CAP;
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i]!;
    const direct = perSession[i]!;
    const fromRun = s.runId !== undefined ? (byRun.get(s.runId) ?? []) : [];
    const all = fromRun.length ? [...direct, ...fromRun] : direct;
    const list = formatViolations(all, s, commentMax, cap);
    if (list.violations.length) out.set(s.id, list);
  }
  return out;
}

// ------------------------------------------------------------ filters

export interface Place {
  /** Absolute path: matches a repo root or cwd at or under it. */
  path?: string;
  /** Bare name: matches the basename of the repo root or cwd, or the name of the repo a worktree belongs to. */
  name?: string;
  /**
   * Set when `path` is a checkout's root or inside a linked worktree: the root of the repo's
   * main worktree. Sessions in any worktree of that repo match (repoGroup).
   */
  repo?: string;
}

/** "~/x", "./x", "/abs" → a path; "coding-sh" → a repo name. A path inside a worktree stands for its whole repo. */
export function parsePlace(v: string, cwd: string, home: string): Place {
  const t = v.trim();
  if (t === "~" || t.startsWith("~/")) return pathPlace(resolve(home, t.slice(2)));
  if (isAbsolute(t) || t.startsWith(".") || t.includes("/") || t.includes(sep)) return pathPlace(resolve(cwd, t));
  return { name: t };
}

/** A folder as a place: the folder, and its repo when it is a checkout's root or inside a linked worktree. */
export function pathPlace(dir: string): Place {
  const path = driveUpper(resolve(dir));
  const repo = checkoutRepo(path);
  return repo ? { path, repo } : { path };
}

/**
 * The repo `dir` stands for as a whole, read from the .git files (no git run): the main
 * worktree's root when dir is in a linked worktree (its .git file names a git dir whose
 * commondir is <main>/.git), dir itself when it is a main checkout's root, else undefined
 * (a folder inside a main checkout stays a folder; a submodule and a bare repo's worktree
 * have no main checkout, a bare clone kept at proj/.git included). In the spelling
 * RepoState.main and .root are stored in (repoPath), whatever spelling dir has.
 */
export function checkoutRepo(dir: string): string | undefined {
  const root = gitRoot(dir);
  if (!root) return undefined;
  const dotGit = join(root, ".git");
  try {
    if (!statSync(dotGit).isFile()) return pathKey(root) === pathKey(resolve(dir)) && !isBare(dotGit) ? repoPath(root) : undefined;
    const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
    if (!gitDir) return undefined;
    const own = resolve(root, gitDir);
    const common = resolve(own, readFileSync(join(own, "commondir"), "utf8").trim());
    return basename(common) === ".git" && pathKey(common) !== pathKey(own) && !isBare(common) ? repoPath(dirname(common)) : undefined;
  } catch {
    return undefined;
  }
}

/** On Windows, an upper-case drive letter and backslashes: the form stored paths have, which facets (a query, not pathKey) match exactly. */
const driveUpper = (p: string) => (process.platform === "win32" ? windowsSpelling(p) : p);

/** A path as it is compared: on Windows, case and slash direction do not count (c:/a and C:\A are one folder). */
export function pathKey(p: string, platform: string = process.platform): string {
  return platform === "win32" ? p.replace(/\//g, "\\").toLowerCase() : p;
}

/** Whether path x is p or inside it, compared by pathKey. */
export function pathUnder(x: string | undefined, p: string | undefined, platform: string = process.platform): boolean {
  if (!x || !p) return false;
  const kx = pathKey(x, platform);
  const s = platform === "win32" ? "\\" : "/";
  let kp = pathKey(p, platform);
  // A trailing separator names the same folder ("/a/" is "/a"), except on a root ("/", "c:\").
  if (kp.length > 1 && kp.endsWith(s) && !/^[a-z]:\\$/.test(kp)) kp = kp.slice(0, -1);
  return kx === kp || kx.startsWith(kp.endsWith(s) ? kp : kp + s);
}

const under = (x: string | undefined, p: string | undefined) => pathUnder(x, p);
const sameName = (path: string, name: string) => pathKey(basename(path)) === pathKey(name);

export function matchesPlace(s: Session, p: Place): boolean {
  if (p.path) return under(s.repo?.root, p.path) || under(s.cwd, p.path) || (!!p.repo && inRepo(s, p.repo));
  if (p.name) return (!!s.repo?.root && sameName(s.repo.root, p.name)) || (!!s.cwd && sameName(s.cwd, p.name)) || pathKey(repoGroup(s).name ?? "") === pathKey(p.name);
  return true;
}

/**
 * Whether a session ran in the repo whose main worktree is at `root`, or in a worktree of it:
 * its repoGroup path is root, or (a T3 Code or Codex worktree git no longer knows) its repo name is root's.
 */
export function inRepo(s: Session, root: string): boolean {
  const g = repoGroup(s);
  if (g.path !== undefined) return pathKey(g.path) === pathKey(root);
  return g.name !== undefined && sameName(root, g.name);
}

export interface ScanQuery {
  agent?: string;
  since?: number;
  until?: number;
  flag?: string;
  place?: Place;
  /** Only sessions in this serve project. */
  project?: string;
  /** true = top-level sessions only; false = every session (subagents too). */
  topLevel: boolean;
  /** Extra in-memory predicate. */
  where?: (s: Session) => boolean;
  /** `where` query (src/query): the store's query path when it has one, else evaluated per session. Its sort orders pageSessions only (aggregates read newest first); its limit is the caller's. */
  query?: Query;
}

/** The store-side part of a ScanQuery (place, where and query filter on top). */
export function scanFilter(q: ScanQuery): SessionFilter {
  return {
    ...(q.agent ? { agent: q.agent } : {}),
    ...(q.since !== undefined ? { since: q.since } : {}),
    ...(q.until !== undefined ? { until: q.until } : {}),
    ...(q.flag ? { flag: q.flag } : {}),
    ...(q.project ? { project: q.project } : {}),
    ...(q.topLevel ? { parentSessionId: null } : {}),
  };
}

/** A place as query clauses (for facets, which take a query, not a predicate). */
export function placeNode(p: Place): Node | undefined {
  const cmp = (key: string, raw: string, glob: boolean): Node => ({ t: "cmp", key, op: ":", values: [{ raw, quoted: !glob, kind: glob ? "glob" : "eq" }], at: 0 });
  if (p.name) return { t: "or", items: [cmp("repo", p.name, false), cmp("dir", `*${sep}${p.name}`, true)] };
  if (p.path) {
    const under = p.path.endsWith(sep) ? p.path : p.path + sep;
    // repo:<main root> matches a worktree's sessions too (RepoState.main, or a Claude Code worktree's path);
    // a T3 Code or Codex worktree git no longer knows has only a name, which matchesPlace compares and this cannot.
    const repo = p.repo ? [cmp("repo", p.repo, false)] : [];
    return { t: "or", items: [cmp("repo", p.path, false), cmp("repo", `${under}*`, true), cmp("dir", p.path, false), cmp("dir", `${under}*`, true), ...repo] };
  }
  return undefined;
}

/**
 * Sessions matching q, newest first, scanning at most `cap` index rows. `sort` orders them
 * instead, on a store with a query path (pageSessions sorts on the others itself); aggregates
 * pass none, so a sort: in their where changes neither their speed nor which sessions they read.
 */
export async function* scanSessions(index: IndexStore, q: ScanQuery, cap = SCAN_CAP, sort?: Query["sort"]): AsyncGenerator<Session, { truncated: boolean }> {
  const base = scanFilter(q);
  // An exact repo root narrows in the store; anything looser filters here.
  const batch = 500;
  const root = q.query?.root;
  assertScoresKept(index, root);
  const native = (root || sort) && index.querySessions ? index.querySessions.bind(index) : undefined;
  const match = root && !native ? sessionMatcher(index, root) : undefined;
  // The query without its limit (the caller's page size wins).
  const asked: Query = {};
  if (root) asked.root = root;
  if (sort && native) asked.sort = sort;
  let truncated = true;
  for (let offset = 0; offset < cap; offset += batch) {
    const page = { limit: Math.min(batch, cap - offset), offset };
    const rows = native ? await native(asked, { filter: base, ...page }) : await index.listSessions({ ...base, ...page });
    for (const s of rows) {
      if (q.place && !matchesPlace(s, q.place)) continue;
      if (q.where && !q.where(s)) continue;
      if (match && !(await match(s))) continue;
      yield s;
    }
    if (rows.length < page.limit) {
      truncated = false;
      break;
    }
  }
  return { truncated };
}

/**
 * One page of sessions, in q.query's sort or newest first, plus whether the scan cap cut the
 * result short. A store without a query path sorts the same newest `sortCap` sessions for
 * every page, and gives `sortedNewest` (with `truncated`) when there were more.
 */
export async function pageSessions(index: IndexStore, q: ScanQuery, offset: number, limit: number, sortCap = QUERY_SCAN_CAP): Promise<{ sessions: Session[]; hasMore: boolean; truncated: boolean; sortedNewest?: number }> {
  const sort = q.query?.sort;
  if (sort && !index.querySessions) {
    const { sessions, truncated } = await collectSessions(index, q, sortCap);
    const sorted = sortSessions(sessions, { sort });
    const page: { sessions: Session[]; hasMore: boolean; truncated: boolean; sortedNewest?: number } = { sessions: sorted.slice(offset, offset + limit), hasMore: sorted.length > offset + limit, truncated };
    if (truncated) page.sortedNewest = sortCap;
    return page;
  }
  const out: Session[] = [];
  let seen = 0;
  const it = scanSessions(index, q, Math.max(SCAN_CAP, offset + limit + 1), sort);
  for (;;) {
    const n = await it.next();
    if (n.done) return { sessions: out, hasMore: false, truncated: n.value.truncated };
    if (seen++ < offset) continue;
    if (out.length === limit) {
      await it.return({ truncated: false });
      return { sessions: out, hasMore: true, truncated: false };
    }
    out.push(n.value);
  }
}

export async function collectSessions(index: IndexStore, q: ScanQuery, cap = SCAN_CAP): Promise<{ sessions: Session[]; truncated: boolean }> {
  const sessions: Session[] = [];
  const it = scanSessions(index, q, cap);
  for (;;) {
    const n = await it.next();
    if (n.done) return { sessions, truncated: n.value.truncated };
    sessions.push(n.value);
  }
}

// ------------------------------------------------------------ timeline digest

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

/** Short description of a tool input (command, path, pattern…). */
export function toolArg(input: unknown): string {
  if (typeof input === "string") return input;
  if (!isObjLike(input)) return "";
  for (const k of ["command", "cmd", "file_path", "path", "pattern", "query", "url", "description", "prompt"]) {
    const v = input[k];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.join(" ");
  }
  return "";
}

const isObjLike = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Text of a tool failure: payload.error, else the output head. */
export function toolErrorText(e: AgentEvent): string | undefined {
  const p = e.payload;
  return clip(str(p.error) ?? str(p.output) ?? str(p.stderr) ?? (isObjLike(p.output) ? JSON.stringify(p.output) : undefined), 200);
}

export interface TimelineEntry extends Obj {
  /** Milliseconds since the session started. */
  at: number;
  kind: string;
  text: string;
}

/** Tool duration: event.durationMs, payload.durationMs, else end − start. */
export function toolDuration(e: AgentEvent, start?: AgentEvent): number | undefined {
  const d = typeof e.durationMs === "number" ? e.durationMs : typeof e.payload.durationMs === "number" ? (e.payload.durationMs as number) : start ? e.ts - start.ts : undefined;
  return d !== undefined && Number.isFinite(d) && d >= 0 ? d : undefined;
}

/**
 * One line per meaningful event. tool.start/tool.end pairs collapse into the
 * end, and a model call the proxy and the agent both logged into one line
 * (core/call-copies.ts); session/turn bookkeeping is dropped.
 */
export function timeline(events: AgentEvent[], startedAt: number): TimelineEntry[] {
  const starts = new Map<string, AgentEvent>();
  const out: TimelineEntry[] = [];
  const pendingStarts = new Set<AgentEvent>();
  for (const e of mergeCallCopies(events)) {
    const p = e.payload;
    const at = Math.max(0, e.ts - startedAt);
    // `steady`: the text without what changes from one repeat to the next, as foldRepeats compares rows.
    const push = (kind: string, text: string | undefined, steady?: string) => {
      if (!text) return;
      const row = { at, kind, text };
      if (steady !== undefined) steadyText.set(row, steady);
      out.push(row);
    };
    switch (e.kind) {
      case "user.message":
        push("user", clip(p.text, 240));
        break;
      case "assistant.message":
        push("assistant", clip(p.text, 240));
        break;
      case "tool.start": {
        const id = str(p.toolUseId);
        if (id) {
          starts.set(id, e);
          pendingStarts.add(e);
        } else push("tool", `${str(p.tool) ?? "?"} ${clip(toolArg(p.input), 120) ?? ""}`.trim());
        break;
      }
      case "tool.end": {
        const id = str(p.toolUseId);
        const start = id ? starts.get(id) : undefined;
        if (start) pendingStarts.delete(start);
        const tool = str(p.tool) ?? str(start?.payload.tool) ?? "?";
        const arg = clip(toolArg(start?.payload.input ?? p.input), 120);
        const ok = p.ok !== false;
        const d = toolDuration(e, start);
        const err = ok ? undefined : toolErrorText(e);
        const head = `${tool}${arg ? ` ${arg}` : ""} → ${ok ? "ok" : "FAILED"}`;
        push("tool", `${head}${d !== undefined ? ` ${fmtMs(d)}` : ""}${err ? `: ${err}` : ""}`, `${head}${err ? `: ${err}` : ""}`);
        break;
      }
      case "llm.call": {
        const model = e.model ?? str(p.responseModel) ?? str(p.requestModel) ?? "model";
        const failed = p.ok === false ? " FAILED" : "";
        push("llm", `${model} ${fmtMs(e.durationMs)}${e.usage?.outputTokens !== undefined ? ` out ${e.usage.outputTokens} tok` : ""}${failed}`, `${model}${failed}`);
        break;
      }
      case "subagent.start":
        push("subagent", `start ${str(p.type) ?? str(p.subagentType) ?? ""} ${clip(str(p.description) ?? str(p.prompt), 120) ?? ""}`.replace(/\s+/g, " ").trim());
        break;
      case "subagent.end":
        push("subagent", `end${e.durationMs !== undefined ? ` ${fmtMs(e.durationMs)}` : ""}${p.ok === false ? " FAILED" : ""}`, `end${p.ok === false ? " FAILED" : ""}`);
        break;
      case "file.change":
        push("file", `${str(p.op) ?? "change"} ${str(p.path) ?? ""}`.trim());
        break;
      case "test.result":
        push("tests", `${p.passed ?? "?"} passed, ${p.failed ?? "?"} failed${str(p.runner) ? ` (${p.runner})` : ""}`);
        break;
      case "error":
        push("error", clip(str(p.message) ?? str(p.error), 200));
        break;
      case "context.compact":
        push("compact", `context compacted (${str(p.trigger) ?? "auto"})`);
        break;
      case "notification": {
        // A host's marker that an agent sent the next prompt is bookkeeping, at a time it made up.
        if (isAgentPromptMark(e)) break;
        // A weight edit or a checkpoint. An edit with no readable field still gets its line: push() leaves out an empty one.
        const weights = weightsEventText(p);
        if (weights !== undefined) push("weights", clip(weights, 240) || "no details recorded");
        else push("notification", clip(str(p.message) ?? str(p.text), 160));
        break;
      }
      default:
        break;
    }
  }
  // Tools that started and never ended (still running, or the end was lost).
  for (const s of pendingStarts) {
    out.push({ at: Math.max(0, s.ts - startedAt), kind: "tool", text: `${str(s.payload.tool) ?? "?"} ${clip(toolArg(s.payload.input), 120) ?? ""} → no result`.trim() });
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

/** A timeline row's text without its duration and token count, for the rows that have them. */
const steadyText = new WeakMap<TimelineEntry, string>();

/** What two rows must share to fold: kind, and text apart from durations and token counts. ok and FAILED, the error and the command stay. */
const foldKey = (r: TimelineEntry): string => `${r.kind}
${steadyText.get(r) ?? r.text}`;

/** A folded row: `repeat` rows in a row alike, or with `then`, `repeat` pairs of this row and `then` in turn. */
export interface FoldedEntry extends TimelineEntry {
  repeat?: number;
  then?: { kind: string; text: string };
}

/** The text a folded row shows: the rows' text when they all have the same, else the part they share. */
function foldedText(rows: TimelineEntry[]): string {
  const t = rows[0]!.text;
  return rows.every((r) => r.text === t) ? t : (steadyText.get(rows[0]!) ?? t);
}

/**
 * Timeline rows with each run of alike rows (foldKey) folded into one row with `repeat`, and each run of
 * two rows that alternate (llm, tool, llm, tool) into one row with `repeat` and `then`. A run must be at
 * least two rows, or two pairs. A failed row never folds into an ok one, nor one error into another.
 * `spans[i]` is how many rows of `rows` the i-th folded row stands for, so a cursor counts unfolded rows.
 */
export function foldRepeats(rows: TimelineEntry[]): { rows: FoldedEntry[]; spans: number[] } {
  const keys = rows.map(foldKey);
  const out: FoldedEntry[] = [];
  const spans: number[] = [];
  for (let i = 0; i < rows.length; ) {
    let run = 1;
    while (i + run < rows.length && keys[i + run] === keys[i]) run++;
    if (run > 1) {
      out.push({ at: rows[i]!.at, kind: rows[i]!.kind, text: foldedText(rows.slice(i, i + run)), repeat: run });
      spans.push(run);
      i += run;
      continue;
    }
    let pairs = 1;
    while (i + 2 * pairs + 1 < rows.length && keys[i + 2 * pairs] === keys[i] && keys[i + 2 * pairs + 1] === keys[i + 1]) pairs++;
    if (pairs > 1) {
      const span = rows.slice(i, i + 2 * pairs);
      const first = span.filter((_, k) => k % 2 === 0);
      const second = span.filter((_, k) => k % 2 === 1);
      out.push({ at: rows[i]!.at, kind: rows[i]!.kind, text: foldedText(first), repeat: pairs, then: { kind: rows[i + 1]!.kind, text: foldedText(second) } });
      spans.push(2 * pairs);
      i += 2 * pairs;
      continue;
    }
    out.push(rows[i]!);
    spans.push(1);
    i++;
  }
  return { rows: out, spans };
}

export interface TurnInfo extends Obj {
  turn: number;
  prompt?: string;
  at: number;
  toolCalls: number;
  toolErrors: number;
  durationMs?: number;
  /** The turn is still under way: listed, but not in turnCount or stats.turns. */
  open?: boolean;
}

/** A turn.end that closes a turn: one a blocked Stop hook fired again continues the same turn. */
const closesTurn = (e: AgentEvent) => e.kind === "turn.end" && e.payload.stopHookActive !== true;
/** Main-thread kinds that show a turn is under way: events after the last turn.end with none of them (a session.end, a background subagent finishing) are that turn's tail. */
const TURN_WORK = new Set(["user.message", "assistant.message", "llm.call", "tool.start", "tool.end"]);
const turnWork = (e: AgentEvent) => TURN_WORK.has(e.kind) && e.subagentId === undefined;

/**
 * Splits events into turns. Where every turn.end comes from one capture path,
 * each turn.end closes a turn, as stats.turns counts them: a turn a background
 * task's notification started is a turn of its own, and prompts sent while a
 * turn runs (Codex steering) stay in it. Events after the last turn.end make a
 * turn only once one is under way. A session seen both live and from its
 * transcript has two turn.end rows per turn, so it is split at each
 * user.message instead (events before the first prompt join turn 1).
 */
export function splitTurns(events: AgentEvent[]): AgentEvent[][] {
  const ends = events.filter(closesTurn);
  const backfill = ends.filter(isBackfillEvent).length;
  const byEnds = ends.length > 0 && (backfill === 0 || backfill === ends.length);
  const turns: AgentEvent[][] = [];
  let cur: AgentEvent[] = [];
  let closed = false;
  for (const e of events) {
    const split = byEnds ? closed : e.kind === "user.message" && cur.some((x) => x.kind === "user.message");
    if (split) {
      turns.push(cur);
      cur = [];
      closed = false;
    }
    cur.push(e);
    if (closesTurn(e)) closed = true;
  }
  if (cur.length) {
    // A session.end, an idle notice or a background subagent's events after the last turn.end is that turn's tail, not a new turn.
    if (byEnds && turns.length && !cur.some(turnWork)) turns[turns.length - 1]!.push(...cur);
    else turns.push(cur);
  }
  return turns;
}

/**
 * True when the last turn is still under way: some turn closed with a turn.end
 * and the last one has none yet. stats.turns counts closed turns only (a
 * backfill closes an idle transcript's turn), so the digest lists this turn but
 * leaves it out of the count. Without any turn.end every prompt counts.
 */
export function lastTurnOpen(turns: AgentEvent[][]): boolean {
  const last = turns[turns.length - 1];
  return !!last && !last.some(closesTurn) && turns.some((t) => t.some(closesTurn));
}

export function turnIndex(turns: AgentEvent[][], startedAt: number): TurnInfo[] {
  return turns.map((t, i) => {
    const first = t[0]!;
    const last = t[t.length - 1]!;
    const prompt = t.find((e) => e.kind === "user.message");
    return {
      turn: i + 1,
      prompt: clip(prompt?.payload.text, 100),
      at: Math.max(0, first.ts - startedAt),
      toolCalls: t.filter((e) => e.kind === "tool.end" && e.payload.wrapper !== true).length,
      toolErrors: t.filter((e) => e.kind === "tool.end" && e.payload.wrapper !== true && e.payload.ok === false).length,
      durationMs: Math.max(0, last.ts + (last.durationMs ?? 0) - first.ts),
    };
  });
}

// ------------------------------------------------------------ aggregates

export interface FailuresOut extends Obj {
  window: Obj;
  flaggedSessions: Obj[];
  moreFlaggedSessions?: number;
  flagCounts: Record<string, number>;
  topToolErrors: Obj[];
  moreToolErrors?: number;
  pushback: Obj[];
  morePushback?: number;
}

export async function failures(index: IndexStore, q: ScanQuery, limit: number): Promise<FailuresOut> {
  const { sessions, truncated } = await collectSessions(index, { ...q, topLevel: false });
  const flagCounts: Record<string, number> = {};
  for (const s of sessions) for (const f of failureFlags(s.flags)) flagCounts[f] = (flagCounts[f] ?? 0) + 1;
  const flagged = sessions.filter((s) => failureFlags(s.flags).length || (s.stats.testsFailed ?? 0) > 0);
  const flaggedSessions = flagged
    .slice(0, limit)
    .map((s) => ({ id: s.id, agent: s.agent, title: clip(s.title, 100), startedAt: iso(s.startedAt), flags: failureFlags(s.flags), toolErrors: s.stats.toolErrors, testsFailed: s.stats.testsFailed, parentSessionId: s.parent?.sessionId }));

  // Event-level: tool errors and pushback over the most recent sessions that have any.
  const byTool = new Map<string, { tool: string; count: number; sessions: Set<string>; sample?: string; sampleSession?: string; sampleInput?: string }>();
  const pushback: Obj[] = [];
  // Pushback prompts the scanned sessions had past the first `limit`.
  let morePushback = 0;
  let scanned = 0;
  for (const s of sessions) {
    if (scanned >= EVENT_SCAN_CAP) break;
    const wantErrors = s.stats.toolErrors > 0;
    const wantPrompts = s.stats.turns > 1 || s.stats.turns === 0;
    if (!wantErrors && !wantPrompts) continue;
    scanned++;
    const kinds = [...(wantErrors ? ["tool.start", "tool.end"] : []), ...(wantPrompts ? ["user.message"] : [])];
    const evs = await index.listEvents(s.id, { kinds, limit: 5000 });
    const starts = new Map<string, AgentEvent>();
    let prompts = 0;
    for (const e of evs) {
      if (e.kind === "tool.start" && typeof e.payload.toolUseId === "string") starts.set(e.payload.toolUseId, e);
      else if (e.kind === "tool.end" && e.payload.ok === false) {
        const start = typeof e.payload.toolUseId === "string" ? starts.get(e.payload.toolUseId) : undefined;
        const tool = str(e.payload.tool) ?? str(start?.payload.tool) ?? "?";
        const g = byTool.get(tool) ?? { tool, count: 0, sessions: new Set<string>() };
        g.count++;
        g.sessions.add(s.id);
        if (!g.sample) {
          g.sample = toolErrorText(e);
          g.sampleSession = s.id;
          g.sampleInput = clip(toolArg(start?.payload.input ?? e.payload.input), 120);
        }
        byTool.set(tool, g);
      } else if (e.kind === "user.message") {
        prompts++;
        const text = str(e.payload.text);
        if (prompts > 1 && text && isPushback(text)) {
          if (pushback.length < limit) pushback.push({ sessionId: s.id, agent: s.agent, at: iso(e.ts), text: clip(text, 200) });
          else morePushback++;
        }
      }
    }
  }
  const topToolErrors = [...byTool.values()]
    .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool))
    .slice(0, limit)
    .map((g) => ({ tool: g.tool, errors: g.count, sessions: g.sessions.size, sample: g.sample, sampleInput: g.sampleInput, sampleSessionId: g.sampleSession }));
  const doc: FailuresOut = {
    window: windowOf(q, sessions.length, truncated || scanned >= EVENT_SCAN_CAP),
    flaggedSessions,
    flagCounts,
    topToolErrors,
    pushback,
  };
  // How many each list left out past `limit`, only when it left some out.
  if (flagged.length > limit) doc.moreFlaggedSessions = flagged.length - limit;
  if (byTool.size > limit) doc.moreToolErrors = byTool.size - limit;
  if (morePushback) doc.morePushback = morePushback;
  return doc;
}

function windowOf(q: ScanQuery, sessions: number, truncated: boolean): Obj {
  return { since: iso(q.since), until: iso(q.until), agent: q.agent, sessions, ...(truncated ? { truncated: true } : {}) };
}

interface Dist {
  n: number;
  p50Ms?: number;
  p95Ms?: number;
  maxMs?: number;
}

function dist(values: number[]): Dist {
  if (!values.length) return { n: 0 };
  // Sorted once, for the nearest-rank percentiles (core/sessions.ts percentile) and the max:
  // Math.max(...values) overflows the call stack on a store with a few hundred thousand calls.
  const sorted = Float64Array.from(values).sort();
  const at = (p: number) => sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1];
  return { n: values.length, p50Ms: at(50), p95Ms: at(95), maxMs: sorted[sorted.length - 1] };
}

export { waitKind, type WaitKind } from "../core/wait-tools.ts";

/** Events of one kind set latency reads per session; a session with more is read in part and counted in `window.eventsTruncated`. */
export const LATENCY_SESSION_EVENTS = 50_000;
/**
 * Wall time latency reads for before it stops and says so (the newest sessions are read first).
 * An MCP call answers within a few seconds, so a host does not time out on a big store, the
 * first call after an upgrade included: a cut answer names what it read and how to narrow it.
 */
export const LATENCY_TIME_BUDGET_MS = 2_000;
/** Slowest calls kept while reading (the answer shows at most 5). */
const SLOWEST_KEEP = 50;

export async function latency(index: IndexStore, q: ScanQuery, opts: { model?: string; limit: number; budgetMs?: number; now?: () => number }): Promise<Obj> {
  // Every session in the window: a sample of the newest ones misses the slowest calls, and a
  // filter (agent:codex) then finds a slower call than the unfiltered answer.
  const now = opts.now ?? Date.now;
  // The budget covers finding the sessions too.
  const deadline = now() + (opts.budgetMs ?? LATENCY_TIME_BUDGET_MS);
  const { sessions, truncated } = await collectSessions(index, { ...q, topLevel: false }, TOTALS_SCAN_CAP);
  const llm: number[] = [];
  const ttft: number[] = [];
  const byModel = new Map<string, { d: number[]; ttft: number[] }>();
  const byTool = new Map<string, number[]>();
  let slowest: { tool: string; ms: number; sessionId: string; input?: string; ok: boolean }[] = [];
  const keepSlowest = () => {
    slowest.sort((a, b) => b.ms - a.ms);
    slowest = slowest.slice(0, SLOWEST_KEEP);
  };
  let withCalls = 0;
  let read = 0;
  let eventsRead = 0;
  let partial = 0;
  let outOfTime = false;
  for (const s of sessions) {
    if (!s.stats.toolCalls && !s.stats.latency?.llmCalls) continue;
    withCalls++;
    if (outOfTime) continue;
    if (now() > deadline) {
      outOfTime = true;
      continue;
    }
    read++;
    // A call the proxy and the agent both logged is one sample.
    const raw = await index.listEvents(s.id, { kinds: ["llm.call", "tool.start", "tool.end"], limit: LATENCY_SESSION_EVENTS });
    if (raw.length >= LATENCY_SESSION_EVENTS) partial++;
    eventsRead += raw.length;
    const evs = mergeCallCopies(raw);
    const starts = new Map<string, AgentEvent>();
    for (const e of evs) {
      if (e.kind === "llm.call") {
        const model = e.model ?? str(e.payload.responseModel) ?? str(e.payload.requestModel) ?? s.model ?? "unknown";
        if (opts.model && !model.includes(opts.model)) continue;
        const g = byModel.get(model) ?? { d: [], ttft: [] };
        if (typeof e.durationMs === "number" && e.durationMs >= 0) {
          llm.push(e.durationMs);
          g.d.push(e.durationMs);
        }
        if (typeof e.payload.ttftMs === "number" && e.payload.ttftMs >= 0) {
          ttft.push(e.payload.ttftMs);
          g.ttft.push(e.payload.ttftMs);
        }
        byModel.set(model, g);
      } else if (e.kind === "tool.start") {
        if (typeof e.payload.toolUseId === "string") starts.set(e.payload.toolUseId, e);
      } else {
        const start = typeof e.payload.toolUseId === "string" ? starts.get(e.payload.toolUseId) : undefined;
        const d = toolDuration(e, start);
        if (d === undefined) continue;
        const tool = str(e.payload.tool) ?? str(start?.payload.tool) ?? "?";
        const arr = byTool.get(tool) ?? [];
        arr.push(d);
        byTool.set(tool, arr);
        if (!waitKind(tool)) slowest.push({ tool, ms: d, sessionId: s.id, input: clip(toolArg(start?.payload.input ?? e.payload.input), 100), ok: e.payload.ok !== false });
      }
    }
    if (slowest.length > SLOWEST_KEEP * 4) keepSlowest();
  }
  keepSlowest();
  const l = dist(llm);
  const t = dist(ttft);
  const toolRow = ([tool, v]: [string, number[]]) => {
    const d = dist(v);
    return { tool, calls: d.n, p50Ms: d.p50Ms, p95Ms: d.p95Ms, maxMs: d.maxMs, totalMs: v.reduce((a, b) => a + b, 0) };
  };
  const byP95 = (a: { p95Ms?: number }, b: { p95Ms?: number }) => (b.p95Ms ?? 0) - (a.p95Ms ?? 0);
  const tools = [...byTool];
  const waiting = tools.filter(([tool]) => waitKind(tool));
  // What was read, so a cut answer says how much it covers.
  const window: Obj = { ...windowOf(q, sessions.length, truncated || outOfTime || partial > 0), sessionsWithCalls: withCalls, sessionsRead: read, eventsRead };
  if (partial) window.eventsTruncated = partial;
  const cut = [
    truncated ? `the window holds more than ${TOTALS_SCAN_CAP} sessions; only the newest ${TOTALS_SCAN_CAP} were considered` : "",
    outOfTime ? `stopped after ${Math.round((opts.budgetMs ?? LATENCY_TIME_BUDGET_MS) / 1000)}s: read ${read} of ${withCalls} sessions with calls (the newest), ${eventsRead} events; narrow since/agent/repo for the rest` : "",
    partial ? `${partial} session(s) have more than ${LATENCY_SESSION_EVENTS} call events; only their first ${LATENCY_SESSION_EVENTS} were read` : "",
  ].filter(Boolean);
  const head: Obj = { window };
  if (cut.length) head.truncatedNote = cut.join("; ");
  return {
    ...head,
    llm: { calls: l.n, p50Ms: l.p50Ms, p95Ms: l.p95Ms, maxMs: l.maxMs, ttftP50Ms: t.p50Ms, ttftP95Ms: t.p95Ms },
    byModel: [...byModel]
      .map(([model, g]) => {
        const d = dist(g.d);
        const tt = dist(g.ttft);
        return { model, calls: d.n, p50Ms: d.p50Ms, p95Ms: d.p95Ms, ttftP50Ms: tt.p50Ms };
      })
      .sort((a, b) => b.calls - a.calls)
      .slice(0, opts.limit),
    slowestTools: tools
      .filter(([tool]) => !waitKind(tool))
      .map(toolRow)
      .sort(byP95)
      .slice(0, opts.limit),
    slowestCalls: slowest.slice(0, Math.min(5, opts.limit)),
    ...(waiting.length
      ? {
          waitingTools: waiting
            .map((e) => ({ ...toolRow(e), waitsOn: waitKind(e[0]) }))
            .sort(byP95)
            .slice(0, opts.limit),
          note: "waitingTools (user prompts, subagent runs, explicit waits) are left out of slowestTools and slowestCalls: their time is the user's or a subagent's, not tool latency.",
        }
      : {}),
  };
}

export type UsageGroup = "day" | "agent" | "model" | "agent-model" | "repo";
export const USAGE_GROUPS: readonly UsageGroup[] = ["day", "agent", "model", "agent-model", "repo"];

/** Usage options: `baseline` adds each agent row's published prompt-cache hit rate (core/cache-baselines.ts). */
export interface UsageOpts {
  baseline?: boolean;
  /** Index rows read at most (default TOTALS_SCAN_CAP); `window.truncated` when it stopped there. */
  cap?: number;
}

/** The `n` first items of a stream under `cmp`; among equals the earlier one stays ahead, as a stable sort leaves them. */
function topN<T>(n: number, cmp: (a: T, b: T) => number): { items: T[]; add(x: T): void } {
  const items: T[] = [];
  return {
    items,
    add(x) {
      let i = items.length;
      while (i > 0 && cmp(x, items[i - 1]!) < 0) i--;
      if (i >= n) return;
      items.splice(i, 0, x);
      if (items.length > n) items.pop();
    },
  };
}

/**
 * A usage row's estimate by token type: dollars to 4 decimals that add up to the
 * estimate less its unsplit part, each part's share of them (3 decimals, adding
 * up to 1), and the unsplit part. Only the fields that have a value.
 */
function byTokenType(parts: CostByTokenType, estimated: number, unsplit: number): SplitFields {
  const out: SplitFields = {};
  const units = Math.round(estimated * 10_000) - Math.round(unsplit * 10_000);
  if (units > 0 && TOKEN_TYPES.some((k) => parts[k] > 0)) {
    const usd = apportion(parts, units);
    const share = apportion(parts, 1000);
    for (const k of TOKEN_TYPES) {
      usd[k] /= 10_000;
      share[k] /= 1000;
    }
    out.estimatedCostByTokenType = usd;
    out.estimatedCostShareByTokenType = share;
  }
  if (unsplit > 0) out.estimatedCostUnsplitUsd = unsplit;
  return out;
}

/** How notes name each token type, in TOKEN_TYPES order. */
export const SPLIT_LABEL: Record<keyof CostByTokenType, string> = { cacheRead: "cache reads", cacheWrite: "cache writes", input: "uncached input", output: "output" };

/** The cost fields of a usage row that a split note reads. */
export interface SplitFields {
  costUsd?: number;
  estimatedCostUsd?: number;
  estimatedCostByTokenType?: CostByTokenType;
  estimatedCostShareByTokenType?: CostByTokenType;
  estimatedCostUnsplitUsd?: number;
}

/** The usage note on what the estimate paid for, by token type, and what has no split. */
function splitNote(t: SplitFields): string | undefined {
  const usd = t.estimatedCostByTokenType;
  const share = t.estimatedCostShareByTokenType;
  if (!usd || !share) return undefined;
  const pct = apportion(share, 100);
  const parts = TOKEN_TYPES.map((k) => `${SPLIT_LABEL[k]} $${usd[k]} (${pct[k]}%)`).join(", ");
  const reported = round4((t.costUsd ?? 0) - (t.estimatedCostUsd ?? 0));
  const rest = [t.estimatedCostUnsplitUsd ? `$${t.estimatedCostUnsplitUsd} of the estimate (estimatedCostUnsplitUsd)` : "", reported > 0 ? `$${reported} reported or billed` : ""].filter(Boolean);
  return `The estimate by token type: ${parts} (estimatedCostByTokenType; shares in estimatedCostShareByTokenType).${rest.length ? ` Not split by token type: ${rest.join(" and ")}.` : ""}`;
}

export async function usage(index: IndexStore, q: ScanQuery, groupBy: UsageGroup, limit: number, opts: UsageOpts = {}): Promise<Obj> {
  interface Acc {
    sessions: number;
    /** User turns: the turns of top-level sessions (a subagent's prompt comes from its parent's turn). */
    turns: number;
    /** Input + output + cache-write tokens of top-level sessions: tokensPerTurn divides these, not subagents' tokens, by `turns`. */
    turnTokens: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
    /** Part of costUsd computed from the price table. */
    estimatedCostUsd: number;
    /** Part of estimatedCostUsd at tier or long-context rates, by `payload.priceTier`. */
    estimatedCostByTier: Record<string, number>;
    /** Part of estimatedCostUsd split by token type: the sum of the sessions' `estimatedCostByTokenType`. */
    estimatedCostByTokenType: CostByTokenType;
    /** Part of estimatedCostUsd in sessions with no split by token type. */
    estimatedCostUnsplitUsd: number;
    /** Sessions that have a cost (reported or estimated). */
    priced: number;
    /** Sessions with tokens but no reported cost. */
    unpriced: number;
    /** Read-only calls repeated with an unchanged result (Session.stats.waste) and the tokens they re-sent. */
    duplicateFetches: number;
    duplicateFetchTokens: number;
    /** Prompt-cache breaks (Session.stats.cacheBreaks): prompt tokens billed again, and what that cost. */
    cacheBreaks: number;
    cacheBreakTokens: number;
    cacheBreakUsd: number;
    /** Cache breaks by cause (compaction, model-switch, idle, other), so `usage --cache` can name what to change. */
    cacheBreakCauses: Record<string, number>;
    /** Idle cache breaks by where the wait was (wait, subagent, away): count and extra USD. */
    cacheBreakIdle: Record<string, { count: number; extraUsd: number }>;
    /** Sessions tagged cache:low: paid to write a prompt cache they barely read back. */
    cacheLowSessions: number;
  }
  const zero = (): Acc => ({ sessions: 0, turns: 0, turnTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, estimatedCostUsd: 0, estimatedCostByTier: {}, estimatedCostByTokenType: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 }, estimatedCostUnsplitUsd: 0, priced: 0, unpriced: 0, duplicateFetches: 0, duplicateFetchTokens: 0, cacheBreaks: 0, cacheBreakTokens: 0, cacheBreakUsd: 0, cacheBreakCauses: {}, cacheBreakIdle: {}, cacheLowSessions: 0 });
  const tokens = (s: Session) => {
    const u = s.stats.usage ?? {};
    return (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  };
  const add = (a: Acc, s: Session) => {
    const u = s.stats.usage ?? {};
    a.sessions++;
    if (!s.parent) {
      a.turns += s.stats.turns ?? 0;
      a.turnTokens += (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheWriteTokens ?? 0);
    }
    a.inputTokens += u.inputTokens ?? 0;
    a.outputTokens += u.outputTokens ?? 0;
    a.cacheReadTokens += u.cacheReadTokens ?? 0;
    a.cacheWriteTokens += u.cacheWriteTokens ?? 0;
    if (typeof u.costUsd === "number" && Number.isFinite(u.costUsd)) {
      a.costUsd += u.costUsd;
      const est = u.estimatedCostUsd ?? 0;
      a.estimatedCostUsd += est;
      for (const [k, v] of Object.entries(u.estimatedCostByTier ?? {})) if (typeof v === "number" && Number.isFinite(v)) a.estimatedCostByTier[k] = (a.estimatedCostByTier[k] ?? 0) + v;
      // A session's split adds up to its estimate; without one, its estimate counts as unsplit.
      const parts = est > 0 ? splitOf(u.estimatedCostByTokenType, est) : undefined;
      if (parts) for (const k of TOKEN_TYPES) a.estimatedCostByTokenType[k] += parts[k];
      else if (est > 0) a.estimatedCostUnsplitUsd += est;
      a.priced++;
    } else if (tokens(s) > 0) a.unpriced++;
    a.duplicateFetches += s.stats.waste?.duplicateFetches ?? 0;
    a.duplicateFetchTokens += s.stats.waste?.duplicateFetchTokens ?? 0;
    a.cacheBreaks += s.stats.cacheBreaks?.count ?? 0;
    a.cacheBreakTokens += s.stats.cacheBreaks?.lostTokens ?? 0;
    a.cacheBreakUsd += s.stats.cacheBreaks?.extraUsd ?? 0;
    for (const [c, v] of Object.entries(s.stats.cacheBreaks?.byCause ?? {})) a.cacheBreakCauses[c] = (a.cacheBreakCauses[c] ?? 0) + (v?.count ?? 0);
    for (const [k, v] of Object.entries(s.stats.cacheBreaks?.byIdle ?? {})) {
      const t = (a.cacheBreakIdle[k] ??= { count: 0, extraUsd: 0 });
      t.count += v?.count ?? 0;
      t.extraUsd += v?.extraUsd ?? 0;
    }
    if ((s.flags ?? []).includes("cache:low")) a.cacheLowSessions++;
  };
  const unpricedModels = new Map<string, number>();
  const total = zero();
  const groups = new Map<string, Acc>();
  // By repo, a worktree's sessions count under its main repo's root (repoGroup).
  const byNameOnly: Session[] = [];
  const repoKey = (s: Session): string | undefined => {
    const g = repoGroup(s);
    // One key per repo however a stored root was spelled (c:\w and C:\w; sessions stored before repoPath).
    return g.path !== undefined ? driveUpper(g.path) : g.name === undefined ? "unknown" : undefined;
  };
  // The five sessions to name, under both rankings: which one applies is known only at the end.
  const cost = (s: Session) => s.stats.usage?.costUsd ?? 0;
  const out = (s: Session) => s.stats.usage?.outputTokens ?? 0;
  const topByCost = topN<Session>(5, (a, b) => cost(b) - cost(a) || out(b) - out(a));
  const topByOutput = topN<Session>(5, (a, b) => out(b) - out(a));
  // Folded one session at a time, so a long window costs time, not memory.
  const it = scanSessions(index, { ...q, topLevel: false }, opts.cap ?? TOTALS_SCAN_CAP);
  let truncated = false;
  for (;;) {
    const next = await it.next();
    if (next.done) {
      truncated = next.value.truncated;
      break;
    }
    const s = next.value;
    if (cost(s) > 0 || out(s) > 0) {
      topByCost.add(s);
      topByOutput.add(s);
    }
    add(total, s);
    if (typeof s.stats.usage?.costUsd !== "number" && tokens(s) > 0) unpricedModels.set(s.model ?? "unknown", (unpricedModels.get(s.model ?? "unknown") ?? 0) + 1);
    const key =
      groupBy === "day" ? localDay(s.startedAt)
      : groupBy === "agent" ? s.agent
      : groupBy === "model" ? (s.model ?? "unknown")
      : groupBy === "agent-model" ? `${s.agent} ${s.model ?? "unknown"}`
      : repoKey(s);
    if (key === undefined) {
      byNameOnly.push(s);
      continue;
    }
    const g = groups.get(key) ?? zero();
    add(g, s);
    groups.set(key, g);
  }
  // A session in a worktree git no longer knows (T3 Code, Codex) has only its repo's name:
  // it joins the one repo row of that name, else a row keyed by the name.
  for (const s of byNameOnly) {
    const name = repoGroup(s).name!;
    const paths = [...groups.keys()].filter((k) => k !== name && (isAbsolute(k) || k.includes("/")) && pathKey(basename(k)) === pathKey(name));
    const key = paths.length === 1 ? paths[0]! : name;
    const g = groups.get(key) ?? zero();
    add(g, s);
    groups.set(key, g);
  }
  // Cost is reported only when some session in the group carried one: a missing
  // cost is unknown, not $0. Partial coverage is flagged as a lower bound.
  // tokensPerTurn and cacheReadShare (cache reads / all prompt tokens) compare
  // harnesses at a fixed model: same work, fewer tokens or more cache hits.
  // tokensPerTurn is input + output + cache-write tokens of top-level sessions
  // per user turn. Subagents' tokens are left out: their sessions have no user
  // turns, and a group can hold a subagent without its parent (another model,
  // another day), so dividing them by the group's turns gave millions per turn.
  // Cache reads are left out too: every model call re-reads the whole context,
  // so they grow with the number of calls, not with the work.
  const fix = ({ priced, unpriced, costUsd, estimatedCostUsd, estimatedCostByTier, estimatedCostByTokenType, estimatedCostUnsplitUsd, duplicateFetches, duplicateFetchTokens, cacheBreaks, cacheBreakTokens, cacheBreakUsd, cacheBreakCauses, cacheBreakIdle, cacheLowSessions, turnTokens, ...a }: Acc) => {
    const tiers = Object.entries(estimatedCostByTier).sort((x, y) => y[1] - x[1]);
    const totalTokens = a.inputTokens + a.outputTokens + a.cacheReadTokens + a.cacheWriteTokens;
    const prompt = a.inputTokens + a.cacheReadTokens + a.cacheWriteTokens;
    return {
      ...a,
      ...(priced ? { costUsd: round4(costUsd) } : {}),
      ...(priced && estimatedCostUsd > 0 ? { estimatedCostUsd: round4(estimatedCostUsd) } : {}),
      ...(priced && tiers.length ? { estimatedCostByTier: Object.fromEntries(tiers.map(([k, v]) => [k, round4(v)])) } : {}),
      // Only priced sessions add to the parts and the unsplit part, so an unpriced row has neither.
      ...byTokenType(estimatedCostByTokenType, estimatedCostUsd, round4(estimatedCostUnsplitUsd)),
      ...(priced && unpriced ? { costPartial: true, unpricedSessions: unpriced } : {}),
      totalTokens,
      ...(a.turns ? { tokensPerTurn: Math.round(turnTokens / a.turns) } : {}),
      ...(prompt ? { cacheReadShare: Math.round((a.cacheReadTokens / prompt) * 1000) / 1000 } : {}),
      ...(a.cacheWriteTokens ? { cacheReadWriteRatio: Math.round((a.cacheReadTokens / a.cacheWriteTokens) * 100) / 100 } : {}),
      ...(duplicateFetches ? { duplicateFetches, duplicateFetchTokens } : {}),
      ...(cacheBreaks ? { cacheBreaks, cacheBreakTokens, ...(cacheBreakUsd > 0 ? { cacheBreakUsd: round4(cacheBreakUsd) } : {}), cacheBreakCauses } : {}),
      ...(Object.keys(cacheBreakIdle).length ? { cacheBreakIdle: Object.fromEntries(Object.entries(cacheBreakIdle).map(([k, v]) => [k, { count: v.count, ...(v.extraUsd > 0 ? { extraUsd: round4(v.extraUsd) } : {}) }])) } : {}),
      ...(cacheLowSessions ? { cacheLowSessions } : {}),
    };
  };
  // Published hit rates apply to an agent, so only rows keyed by one carry them; never a guess for an unlisted agent.
  const withBaseline = opts.baseline === true && (groupBy === "agent" || groupBy === "agent-model");
  const baselineOf = (key: string, share: number | undefined) => {
    const b = withBaseline && share !== undefined ? cacheBaseline(groupBy === "agent" ? key : key.split(" ")[0]!) : undefined;
    return b ? { cacheBaseline: { rate: b.rate, source: b.source, period: b.period, delta: Math.round((share! - b.rate) * 1000) / 1000 } } : {};
  };
  const rows = [...groups].map(([key, a]) => {
    const row = { key, ...fix(a) };
    return { ...row, ...baselineOf(key, row.cacheReadShare) };
  });
  if (groupBy === "day") rows.sort((a, b) => b.key.localeCompare(a.key));
  else rows.sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0) || b.totalTokens - a.totalTokens);
  const anyCost = total.priced > 0;
  const top = (anyCost ? topByCost : topByOutput).items
    .map((s) => ({ id: s.id, agent: s.agent, title: clip(s.title, 80), costUsd: s.stats.usage?.costUsd !== undefined ? round4(s.stats.usage.costUsd) : undefined, costEstimated: (s.stats.usage?.estimatedCostUsd ?? 0) > 0 ? true : undefined, outputTokens: s.stats.usage?.outputTokens }));
  const notes: string[] = [];
  if (!anyCost && total.unpriced) notes.push("No session in this window has a cost (none reported one and their models have no price), so costUsd is omitted rather than shown as $0. Compare spend by totalTokens; topSessions is ranked by output tokens.");
  else if (total.unpriced) notes.push(`${total.unpriced} of ${total.sessions} sessions have tokens but no cost (none reported, no price for the model); costUsd counts only the priced ones (a lower bound) and rows with unpriced sessions say costPartial.`);
  if (total.estimatedCostUsd > 0) notes.push(`$${round4(total.estimatedCostUsd)} of costUsd is estimated: token counts times list prices (estimatedCostUsd), not a bill. Reported and gateway-billed costs are used as is.`);
  const tierUsd = Object.values(total.estimatedCostByTier).reduce((x, y) => x + y, 0);
  if (tierUsd > 0) notes.push(`$${round4(tierUsd)} of the estimate used batch, flex, priority, fast, long-context or US-only rates rather than standard ones (estimatedCostByTier, by the calls' payload.priceTier).`);
  const totalRow = fix(total);
  const split = splitNote(totalRow);
  if (split) notes.push(split);
  if (total.cacheBreaks) {
    const topCause = Object.entries(total.cacheBreakCauses).sort((a, b) => b[1] - a[1])[0]?.[0] as CacheBreakCause | undefined;
    const fix = topCause ? ` Top cause ${topCause} (${total.cacheBreakCauses[topCause]}): ${CACHE_BREAK_FIX[topCause]}.` : "";
    const idle = Object.entries(total.cacheBreakIdle).sort((a, b) => b[1].extraUsd - a[1].extraUsd || b[1].count - a[1].count);
    const idleText = idle.length ? ` Idle breaks by where the wait was: ${idle.map(([k, v]) => `${k} ${v.count}${v.extraUsd > 0 ? ` (~$${round4(v.extraUsd)})` : ""}: ${CACHE_IDLE_FIX[k as keyof typeof CACHE_IDLE_FIX]}`).join("; ")}.` : "";
    notes.push(`${total.cacheBreaks} prompt-cache ${total.cacheBreaks === 1 ? "break" : "breaks"} billed ${total.cacheBreakTokens} prompt tokens again${total.cacheBreakUsd > 0 ? ` (~$${round4(total.cacheBreakUsd)} more than reading them from cache)` : ""}.${fix}${idleText} Fields: cacheBreaks, cacheBreakTokens, cacheBreakUsd, cacheBreakCauses, cacheBreakIdle; causes per session in session_get stats.cacheBreaks.`);
  }
  if (total.duplicateFetches) notes.push(`${total.duplicateFetches} read-only ${total.duplicateFetches === 1 ? "call was" : "calls were"} repeated with the same result while the earlier result was still in context (duplicateFetches, ~${total.duplicateFetchTokens} tokens re-sent).`);
  if (withBaseline) notes.push(CACHE_BASELINE_NOTE);
  if (unpricedModels.size) notes.push(`No price for: ${[...unpricedModels].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([m, n]) => `${m} (${n})`).join(", ")}. Add [prices."<model>"] to config.toml to price them.`);
  const doc: Obj = { window: windowOf(q, total.sessions, truncated), groupBy, total: totalRow, groups: rows.slice(0, limit) };
  // The rows past the limit, only when it left some out.
  if (rows.length > limit) doc.moreGroups = rows.length - limit;
  return Object.assign(doc, {
    topSessions: top,
    topSessionsRankedBy: anyCost ? "costUsd" : "outputTokens",
    ...(unpricedModels.size ? { unpricedModels: Object.fromEntries(unpricedModels) } : {}),
    ...(notes.length ? { notes } : {}),
  });
}

// ------------------------------------------------------------ subagents

export interface SubagentNode extends Obj {
  type?: string;
  description?: string;
  sessionId?: string;
  subagentId?: string;
  durationMs?: number;
  toolCalls?: number;
  toolErrors?: number;
  ok?: boolean;
  children: SubagentNode[];
}

/** One subagent as the parent session recorded it (subagent.start / subagent.end). */
interface SubEvents {
  start?: AgentEvent;
  end?: AgentEvent;
  used?: boolean;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/**
 * Child sessions (linked by parent.sessionId) plus in-session subagents seen
 * only as events. A child session's node merges what the parent recorded about
 * it (matched by childSessionId or subagentId): the short task description,
 * ok, and the duration the parent measured.
 */
export async function subagentTree(index: IndexStore, id: string, depth = 0, seen = new Set<string>()): Promise<SubagentNode[]> {
  if (depth > 5 || seen.has(id)) return [];
  seen.add(id);
  const kids = await index.listSessions({ parentSessionId: id, limit: 500 });
  kids.sort((a, b) => a.startedAt - b.startedAt);
  const evs = await index.listEvents(id, { kinds: ["subagent.start", "subagent.end"], limit: 2000 });
  const all: SubEvents[] = [];
  const bySub = new Map<string, SubEvents>();
  const byChild = new Map<string, SubEvents>();
  for (const e of evs) {
    const sid = str(e.payload.subagentId) ?? e.subagentId;
    const child = str(e.payload.childSessionId);
    let rec = (child ? byChild.get(child) : undefined) ?? (sid ? bySub.get(sid) : undefined);
    if (e.kind === "subagent.start") {
      // A second start under the same id is a new subagent.
      if (!rec || rec.start) all.push((rec = {}));
      rec.start = e;
    } else {
      if (!rec) all.push((rec = {}));
      rec.end = e;
    }
    if (sid) bySub.set(sid, rec);
    if (child) byChild.set(child, rec);
  }
  const ok = (r: SubEvents | undefined) => (typeof r?.end?.payload.ok === "boolean" ? (r.end.payload.ok as boolean) : undefined);
  const type = (r: SubEvents | undefined) => str(r?.start?.payload.type) ?? str(r?.start?.payload.subagentType) ?? str(r?.end?.payload.type);
  const pairMs = (r: SubEvents | undefined) => (r?.start && r.end ? r.end.ts - r.start.ts : undefined);

  const nodes: SubagentNode[] = [];
  for (const k of kids) {
    const rec = byChild.get(k.id) ?? (k.parent?.subagentId ? bySub.get(k.parent.subagentId) : undefined);
    if (rec) rec.used = true;
    // Duration: what the parent measured, else the child's own end, else its
    // last activity (backfilled children have no end), else the start→end gap.
    const wall = k.stats.latency?.wallMs;
    const durationMs = [rec?.end?.durationMs, k.endedAt !== undefined ? k.endedAt - k.startedAt : undefined, wall, pairMs(rec)].find(finite);
    nodes.push({
      sessionId: k.id,
      type: k.parent?.type ?? type(rec) ?? k.agent,
      description: clip(str(rec?.start?.payload.description) ?? k.title ?? str(rec?.start?.payload.prompt), 120),
      subagentId: k.parent?.subagentId ?? str(rec?.start?.payload.subagentId) ?? str(rec?.end?.payload.subagentId),
      durationMs,
      toolCalls: k.stats.toolCalls,
      toolErrors: k.stats.toolErrors,
      ok: ok(rec),
      children: await subagentTree(index, k.id, depth + 1, seen),
    });
  }
  for (const r of all) {
    if (r.used || !r.start) continue;
    const e = r.start;
    nodes.push({
      type: type(r),
      description: clip(str(e.payload.description) ?? str(e.payload.prompt), 120),
      subagentId: str(e.payload.subagentId) ?? e.subagentId,
      durationMs: [r.end?.durationMs, pairMs(r)].find(finite),
      ok: ok(r),
      children: [],
    });
  }
  return nodes;
}

export function countNodes(t: SubagentNode[]): number {
  return t.reduce((a, n) => a + 1 + countNodes(n.children), 0);
}

// ------------------------------------------------------------ current session

/** A `.git` git itself accepts: a gitdir file (worktree, submodule) or a dir with HEAD (not a stray empty dir). */
function hasGit(d: string): boolean {
  const g = join(d, ".git");
  try {
    return statSync(g).isFile() || existsSync(join(g, "HEAD"));
  } catch {
    return false;
  }
}

/** Nearest directory at or above `dir` holding a .git, else undefined. */
export function gitRoot(dir: string): string | undefined {
  let d = resolve(dir);
  for (let i = 0; i < 64; i++) {
    if (hasGit(d)) return d;
    const up = dirname(d);
    if (up === d) return undefined;
    d = up;
  }
  return undefined;
}

/**
 * The session that ran in `cwd` (or its repo), child sessions included, so a delegate working in a
 * worktree is found from that worktree. Ranked: running first; then the same checkout as `cwd`, then
 * a folder under it, then a folder above it (the main checkout a nested worktree sits in); then a
 * top-level session before a child in the same place; then the newest.
 */
export async function currentByCwd(index: IndexStore, cwd: string, now: number = Date.now()): Promise<{ session: Session; matchedBy: "cwd-running" | "cwd-recent" } | undefined> {
  const root = gitRoot(cwd);
  const same = (a: string, b: string) => pathKey(a) === pathKey(b);
  const here = (s: Session) => under(cwd, s.cwd) || under(s.cwd, cwd) || (!!root && ((!!s.repo?.root && same(s.repo.root, root)) || under(s.cwd, root)));
  const place = (s: Session): number => {
    if (s.cwd && same(s.cwd, cwd)) return 2;
    if (root && (s.repo?.root ? same(s.repo.root, root) : under(s.cwd, root))) return 2;
    return under(s.cwd, cwd) ? 1 : 0;
  };
  const rank = (s: Session) => (isRunning(s, now) ? 8 : 0) + place(s) * 2 + (s.parent?.sessionId ? 0 : 1);
  let best: Session | undefined;
  let bestRank = -1;
  const it = scanSessions(index, { topLevel: false, where: here }, SCAN_CAP);
  for (;;) {
    const n = await it.next();
    if (n.done) break;
    const r = rank(n.value);
    // Newest first, so a later row wins only by ranking higher.
    if (r > bestRank) [best, bestRank] = [n.value, r];
    if (bestRank === 8 + 4 + 1) {
      await it.return({ truncated: false });
      break;
    }
  }
  return best ? { session: best, matchedBy: isRunning(best, now) ? "cwd-running" : "cwd-recent" } : undefined;
}

export const SESSION_ENV_VARS = ["CODING_SH_SESSION_ID", "CLAUDE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_SESSION_ID"] as const;

export { round2 };
