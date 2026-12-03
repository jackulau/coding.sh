// Work items: what needs the user now, across every agent's sessions
// (docs/design/work.md). An item is a root session plus every session linked to
// it by parent (subagents, forks); a child that a harness or a host started for
// a separate task is its own item, and the agents of one workflow run are one
// item with phases. Items are derived on read from stored sessions and the acks
// and snoozes in work.json (core/work-overlay.ts): nothing is filed. Everything
// here is pure except loadWorkSessions and gitFileAt (a .git file check that
// ownCheckout makes for a session in a folder under its repo on another branch).
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentEvent, ProofLang, PullRequestRef, Session, SupervisionRisk, Waiting } from "../schema/index.ts";
import { shellQuote } from "../cli/args.ts";
import { iso, isRunning, lastActivity, matchesPlace, type Place } from "../mcp/data.ts";
import { worktreeRepo } from "../query/where.ts";
import { DERAIL_THRESHOLDS } from "./derail.ts";
import { failureState, foldFailure } from "./failures.ts";
import { changeKey, FLAGS } from "./sessions.ts";
import { shellCallFiles } from "./shell-files.ts";
import { isTrialSession } from "./trials.ts";
import type { IndexStore, SessionFilter } from "./types.ts";
import { ackedFingerprint, snoozeOf, type WorkOverlay } from "./work-overlay.ts";

/** The queue's buckets, most urgent first. */
export const BUCKETS = ["blocked", "failed", "stalled", "turn", "review"] as const;
export type Bucket = (typeof BUCKETS)[number];
export const BUCKET_LABELS: Record<Bucket, string> = {
  blocked: "Blocked on you",
  failed: "Failed",
  stalled: "Stalled",
  turn: "Your turn",
  review: "Ready for review",
};
/** Why an item with nothing to act on is hidden (`work --all` shows it). */
export type HiddenReason = "running" | "done" | "acked" | "snoozed";
/**
 * Where an item is in its life, whatever needs the person now (docs/design/work.md#stages-and-kinds).
 * A bucket is what a person must do; a stage is where the work is.
 */
export const STAGES = ["planning", "executing", "review", "approval", "done"] as const;
export type Stage = (typeof STAGES)[number];
/** A change touched files; research stopped without changing one. */
export const WORK_KINDS = ["research", "change"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];
/** Execution mode of a work item: interactive human-in-the-loop vs autonomous run. */
export const WORK_MODES = ["hitl", "autonomous"] as const;
export type WorkMode = (typeof WORK_MODES)[number];
/** Grouping dimensions for `coding.sh work --by`. */
export const WORK_GROUP_BY = ["repo", "branch", "stage"] as const;
export type WorkGroupBy = (typeof WORK_GROUP_BY)[number];
/** Deterministic supervision risk levels surfaced on work items (`medium` or `high`). */
export const SUPERVISION_RISKS = ["medium", "high"] as const satisfies readonly SupervisionRisk[];
export type { ProofLang, SupervisionRisk };

/** One named group of work items produced by `groupWorkBy`. */
export interface WorkByGroup {
  key: string;
  label: string;
  count: number;
  items: WorkItem[];
}

/** Aggregated formal-verification proof loop telemetry across an item's member sessions. */
export interface WorkProof {
  langs: ProofLang[];
  checks: number;
  passed: number;
  failed: number;
  escapeRemaining?: number;
  oscillatingChecks?: number;
}

/** A wait or a stall older than this may be a closed terminal that sent no session end. */
export const PROBABLY_CLOSED_MS = 12 * 3600e3;
/** Quiet this long mid-turn is a stall: the derail stall threshold (core/derail.ts). */
export const STALL_MS = DERAIL_THRESHOLDS.stallMs;
/** Agents whose hooks (or, for T3 Code, its store) report permission prompts. Waits in the others show up as stalls. */
export const PROMPT_SIGNAL_AGENTS: ReadonlySet<string> = new Set(["claude-code", "gemini-cli", "devin", "t3code"]);
/** A session whose end is only its last activity seen (stats.endInferred) is running when it was active this recently. */
export const INFERRED_RUNNING_MS = 15 * 60e3;
/** Parent links that start a separate item: a harness child (`codex exec` from an orchestrator). */
const OWN_ITEM_PARENT = new Set(["harness"]);
/** Host apps whose threads are separate tasks (a T3 Code thread), unless the link is the same thread on another provider. */
const HOST_AGENTS = new Set(["t3code"]);

/** One thing that would put an item in a bucket. Its fingerprint is what an ack covers. */
export interface WorkCause {
  bucket: Bucket;
  sessionId: string;
  /** When the cause began: the wait's time, the last activity, or the end. */
  at: number;
  fingerprint: string;
  waiting?: Waiting;
  /** Failed: what it failed on, e.g. "api 529" or "tests failing". */
  failure?: string;
  /**
   * The causes this one joins, when it joins more than one (the main session's own failure and its
   * subagents' failures). An ack records each beside the cause's own fingerprint, so an ack of the
   * subagents' part holds when the main session's part goes away.
   */
  parts?: readonly WorkCausePart[];
}

/** One part of a joined cause (WorkCause.parts): the fingerprint a cause of its own would have. */
export interface WorkCausePart {
  sessionId: string;
  fingerprint: string;
}

export interface WorkItem {
  /** `w` + 6 hex characters of a hash of the root session id: stable between reads. */
  id: string;
  /** The root session id. It may name a session not stored (a workflow agent whose parent transcript is missing). */
  rootId: string;
  /** The bucket it is in, or unset when hidden. */
  bucket?: Bucket;
  hidden?: HiddenReason;
  /** The cause behind the bucket (the most urgent one not acknowledged). */
  cause?: WorkCause;
  title?: string;
  agent: string;
  agents: string[];
  provider?: string;
  cwd?: string;
  repo?: string;
  /** The main worktree's root when the main session ran in a linked worktree (RepoState.main): it names the item's repo. Unset in a main checkout. */
  repoMain?: string;
  branch?: string;
  /** The stored root session id, or the first member when the root is not stored. */
  primaryId: string;
  /** Member session ids, the primary first. */
  sessionIds: string[];
  startedAt: number;
  lastActivity: number;
  running: boolean;
  costUsd?: number;
  filesChanged: number;
  /** Pull requests the item's sessions opened, merged, closed or linked (their stats.prs): one per PR, its newest state. Unset when none. */
  prs?: PullRequestRef[];
  /** A wait, a stall or a failure older than PROBABLY_CLOSED_MS. */
  probablyClosed?: boolean;
  /** A failed item that a later item in the same repo and branch replaced: that item's id. */
  supersededBy?: string;
  /** The item that started this one (a harness or host child, or the session that ran a workflow). */
  startedBy?: string;
  /** Set on the item of one workflow run: its agents by phase. */
  workflow?: WorkWorkflow;
  /** Set on the item of one fan-out run (shared CODING_SH_RUN_ID): its top-level agents by state. */
  run?: WorkRun;
  /** For an agent that reports no prompts: the stall may be an approval wait. */
  hint?: string;
  /** The short id `next` names the cause's session by (WorkOptions.shortId), when it names one. */
  causeShortId?: string;
  reason: string;
  next: string;
  stage: Stage;
  /** Unset while an item that changed no file still plans or executes: not known yet. */
  kind?: WorkKind;
  /** Execution mode (`hitl` or `autonomous`), absent when no launch or interaction signal is recorded. */
  mode?: WorkMode;
  /** The evidence for the stage, one short line: "changed 3 files, last active 12m ago" (the item's last activity, over all its sessions). */
  stageWhy: string;
  /** Highest supervision risk across member sessions (`medium` or `high`). Absent when low. */
  supervisionRisk?: SupervisionRisk;
  /** Sorted unique supervision risk reasons across member sessions. Present only when `supervisionRisk` is set. */
  riskReasons?: string[];
  /** Aggregated formal-verification proof loop telemetry across member sessions. Absent when no member has proof activity. */
  proof?: WorkProof;
}

/** Where a workflow agent is: still going, ended on a failure, or ended without one. */
export type AgentState = "running" | "failed" | "done";

/** One phase of a workflow run: its agents by state, and what its sessions cost. */
export interface WorkPhase {
  /** Unset for the agents that named no phase. */
  name?: string;
  agents: number;
  running: number;
  failed: number;
  done: number;
  costUsd?: number;
}

/** A workflow run: the id its agents' parent links share, its name, and its phases in order of their first start. */
export interface WorkWorkflow {
  id: string;
  name?: string;
  phases: WorkPhase[];
}

/** A fan-out run: the shared run id (CODING_SH_RUN_ID) and its top-level agents by state. */
export interface WorkRun {
  id: string;
  agents: number;
  blocked: number;
  failed: number;
  stalled: number;
  running: number;
  done: number;
}

/** Failed items that share one API cause ("api 529 x4"). */
export interface WorkGroup {
  bucket: "failed";
  cause: string;
  count: number;
  items: string[];
}

export interface WorkQueue {
  now: number;
  /** Items in queue order: visible ones, then (with all) hidden ones. */
  items: WorkItem[];
  counts: Record<Bucket, number>;
  /** Items per stage over every item in the window, hidden ones included, before the stage filter. */
  stages: Record<Stage, number>;
  /** Items hidden (running, done, acknowledged or snoozed). */
  hidden: number;
  groups: WorkGroup[];
  /** Agents in view whose hooks report no prompt signal. */
  noPromptSignal: string[];
  /** Visible blocked and failed items that are neither probably closed nor superseded. */
  needYou: number;
}

export interface WorkOptions {
  now?: number;
  /** Also return hidden items. */
  all?: boolean;
  overlay?: WorkOverlay;
  /** Only items with a session from one of these agents (or hosted by one, via Session.host). */
  agents?: readonly string[];
  /** Only items whose root (or first session) ran under this place. */
  place?: Place;
  /** Only items in these stages, hidden ones included. */
  stages?: readonly Stage[];
  /** Only items with one of these kinds (`research` or `change`). */
  kinds?: readonly WorkKind[];
  /** Only items with one of these execution modes (`hitl` or `autonomous`). */
  modes?: readonly WorkMode[];
  /** Only active items currently in one of these buckets. */
  buckets?: readonly Bucket[];
  /** Only items with one of these supervision risk levels (`medium` or `high`), including still-running items. */
  risks?: readonly SupervisionRisk[];
  /** Trimmed case-insensitive substring match against title, repo, branch, id, primaryId, workflow name or reason. */
  q?: string;
  /** Whether a folder between a cwd and its repo root holds a `.git` file (a linked worktree). Default gitFileAt. */
  isCheckout?: (dir: string, root: string) => boolean;
  /** The id a next step prints for a session: core/session-ref.ts shortener, the shortest that resolves. Default the full id. */
  shortId?: (id: string) => string;
}

export type WorkQueueOptions = WorkOptions;

export const workItemId = (rootId: string): string => `w${createHash("sha256").update(rootId).digest("hex").slice(0, 6)}`;

/**
 * Running: no end and active lately (mcp/data.ts isRunning), or an end that is
 * only the last activity seen (a session read from its transcript) within
 * INFERRED_RUNNING_MS.
 */
export function workRunning(s: Session, now: number): boolean {
  if (s.endedAt === undefined) return isRunning(s, now);
  return s.stats.endInferred === true && now - lastActivity(s) < INFERRED_RUNNING_MS;
}

/** The agent that would report a prompt: a host app that reports its own (T3 Code's store), else the agent it ran, else the session's own. */
const promptAgent = (s: Session): string => {
  const host = s.host ?? s.agent;
  return HOST_AGENTS.has(host) && s.provider && !PROMPT_SIGNAL_AGENTS.has(host) ? s.provider : host;
};

/** True when the session's prompts reach coding.sh: its agent reports them, or a permission prompt was seen. */
const reportsPrompts = (s: Session): boolean => PROMPT_SIGNAL_AGENTS.has(promptAgent(s)) || s.stats.waiting?.kind === "permission";

/** True when this session starts an item of its own though it has a parent. */
function ownItem(s: Session): boolean {
  if (!s.parent) return true;
  if (s.parent.type && OWN_ITEM_PARENT.has(s.parent.type)) return true;
  return HOST_AGENTS.has(s.host ?? s.agent) && s.parent.type !== "provider-switch";
}

interface RawItem {
  rootId: string;
  members: Session[];
  /** Key of the item that started this one: a session id, or a workflow/fan-out run's key. */
  startedByRoot?: string;
  /** Set on a workflow or fan-out run: the run's key (workflowRunKey / fanoutRunKey), which the item's id hashes. */
  key?: string;
  /** Set on a workflow run: its id, and for each member the workflow agent it belongs to. */
  workflow?: { id: string; agentOf: Map<string, string> };
  /** Set on a fan-out run: its CODING_SH_RUN_ID, and for each member the top-level fan-out agent it belongs to. */
  fanout?: { id: string; agentOf: Map<string, string> };
}

/** The key of one workflow run's item: the session that ran the workflow and the run's id. */
export const workflowRunKey = (parentId: string, workflowId: string): string => `${parentId}/workflow/${workflowId}`;

/** The key of one fan-out run's item: its shared run id (CODING_SH_RUN_ID). */
export const fanoutRunKey = (runId: string): string => `run/${runId}`;

/**
 * Sessions grouped into items by parent links. A session whose parent is not
 * among `sessions` groups under the parent's id, so the subagents of a session
 * whose transcript is missing still form one item, and its id does not change
 * when the root arrives. A link with a workflowId (a workflow agent) puts the
 * session, and every session under it, in the run's item, keyed by the parent's
 * id and the workflowId; the session that ran the workflow stays its own item.
 * A non-trial session with a shared runId (CODING_SH_RUN_ID) that does not
 * belong to a workflow groups with its subagents under fanoutRunKey(runId).
 */
export function groupWorkItems(sessions: readonly Session[]): RawItem[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const keyOf = new Map<string, string>();
  // The top-level workflow or fan-out agent each member descends from (itself for the agent).
  const agentOf = new Map<string, string>();
  const runs = new Map<string, { parentId: string; workflowId: string }>();
  const fanouts = new Map<string, string>();
  const hasAncestorWorkflowOrRun = (start: Session, runId: string): boolean => {
    const visited = new Set<string>([start.id]);
    let p: Session | undefined = start;
    while (p) {
      if (p.parent?.workflowId) return true;
      if (p.runId === runId && !isTrialSession(p)) return true;
      if (ownItem(p)) return false;
      const up = byId.get(p.parent!.sessionId);
      if (!up || visited.has(up.id)) return false;
      visited.add(up.id);
      p = up;
    }
    return false;
  };
  const find = (s: Session): string => {
    const seen: Session[] = [];
    let cur: Session | undefined = s;
    let key = s.id;
    let agent: string | undefined;
    while (cur) {
      const known = keyOf.get(cur.id);
      if (known !== undefined) {
        key = known;
        agent = agentOf.get(cur.id);
        break;
      }
      seen.push(cur);
      const wf = cur.parent?.workflowId;
      if (wf) {
        key = workflowRunKey(cur.parent!.sessionId, wf);
        runs.set(key, { parentId: cur.parent!.sessionId, workflowId: wf });
        agent = cur.id;
        break;
      }
      if (cur.runId && !isTrialSession(cur)) {
        const next: Session | undefined = !ownItem(cur) ? byId.get(cur.parent!.sessionId) : undefined;
        if (next && !seen.includes(next) && hasAncestorWorkflowOrRun(next, cur.runId)) {
          cur = next;
          continue;
        }
        key = fanoutRunKey(cur.runId);
        fanouts.set(key, cur.runId);
        agent = cur.id;
        break;
      }
      if (ownItem(cur)) {
        key = cur.id;
        break;
      }
      const pid: string = cur.parent!.sessionId;
      const next = byId.get(pid);
      if (!next || seen.includes(next)) {
        key = pid;
        break;
      }
      cur = next;
    }
    for (const x of seen) {
      keyOf.set(x.id, key);
      if (agent !== undefined) agentOf.set(x.id, agent);
    }
    return key;
  };
  const items = new Map<string, RawItem>();
  for (const s of sessions) {
    const key = find(s);
    let it = items.get(key);
    if (!it) {
      const run = runs.get(key);
      const fanoutId = fanouts.get(key);
      it = run
        ? { rootId: run.parentId, key, members: [], workflow: { id: run.workflowId, agentOf: new Map() } }
        : fanoutId !== undefined
          ? { rootId: key, key, members: [], fanout: { id: fanoutId, agentOf: new Map() } }
          : { rootId: key, members: [] };
      items.set(key, it);
    }
    it.members.push(s);
    const agent = agentOf.get(s.id);
    if (it.workflow && agent !== undefined) it.workflow.agentOf.set(s.id, agent);
    if (it.fanout && agent !== undefined) it.fanout.agentOf.set(s.id, agent);
  }
  for (const it of items.values()) {
    if (it.workflow) {
      // A workflow run is started by the session that ran it: its item, or the id that item would have.
      const parent = byId.get(it.rootId);
      it.startedByRoot = parent ? find(parent) : it.rootId;
      continue;
    }
    if (it.fanout) {
      // A fan-out whose top-level agents share one external orchestrator parent records it as startedByRoot.
      const parents = new Set<string>();
      for (const m of it.members) {
        if (it.fanout.agentOf.get(m.id) !== m.id || !m.parent?.sessionId) continue;
        const pid = m.parent.sessionId;
        const parent = byId.get(pid);
        const parentKey = parent ? find(parent) : pid;
        if (parentKey !== it.key) parents.add(parentKey);
      }
      if (parents.size === 1) it.startedByRoot = [...parents][0]!;
      continue;
    }
    const root = byId.get(it.rootId);
    if (root?.parent && ownItem(root)) {
      const parent = byId.get(root.parent.sessionId);
      it.startedByRoot = parent ? find(parent) : root.parent.sessionId;
    }
  }
  return [...items.values()];
}

const BLOCKING: ReadonlySet<Waiting["kind"]> = new Set(["permission", "question", "plan"]);

/**
 * The member's API failure cause ("api 529"), when it ended on API errors: the API held it up
 * (api-stall) and it never got past the last failed call. A session that got going again after
 * the errors did not fail on them. The status is that of the errors it never got past.
 */
function apiFailure(s: Session): string | undefined {
  const e = s.stats.llmErrors;
  if (!s.flags.includes(FLAGS.apiStall) || !e?.unresolved) return undefined;
  return `api ${e.lastStatusCode ?? "error"}`;
}

/** What a session ended on: its API failure, or its failing tests. Undefined when neither. */
function failureOf(s: Session): string | undefined {
  const failed = s.stats.testsFailed ?? 0;
  return apiFailure(s) ?? (failed > 0 ? `${failed} failing ${failed === 1 ? "test" : "tests"}` : undefined);
}

/** A subagent that failed (Session.stats.failedSubagents): its own session when it is a member, else the one that started it. */
interface SubagentFailure {
  session: Session;
  name: string;
  at: number;
}

/** Names this many failed subagents in a cause; the rest are counted. */
const FAILED_SUBAGENT_NAMES = 3;

/**
 * The subagents of an item's sessions that failed, as the sessions that started them saw it
 * (core/subagent-failures.ts), oldest failure first. Each is named by its session's title, else
 * the task its call described, else its id.
 */
function failedSubagents(members: readonly Session[]): SubagentFailure[] {
  const byId = new Map(members.map((s) => [s.id, s]));
  const out: SubagentFailure[] = [];
  for (const m of members) {
    for (const f of m.stats.failedSubagents ?? []) {
      const child = f.sessionId ? byId.get(f.sessionId) : undefined;
      out.push({ session: child ?? m, name: child?.title ?? f.description ?? f.subagentId, at: f.at });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** "failed subagent: Audit fixture 064", or "4 failed subagents: D, C, B, 1 more" (newest first). */
function subagentFailureText(failed: readonly SubagentFailure[]): string {
  const names = failed.map((f) => f.name).reverse();
  if (names.length === 1) return `failed subagent: ${names[0]}`;
  const shown = names.slice(0, FAILED_SUBAGENT_NAMES);
  const more = names.length - shown.length;
  return `${names.length} failed subagents: ${shown.join(", ")}${more ? `, ${more} more` : ""}`;
}

/**
 * A workflow agent's failure: its own (failureOf), and the subagents that failed under it. `under` is the
 * agent's sessions (itself and the subagents below it), so a failure a nested subagent saw counts too.
 */
function agentFailure(s: Session, under: readonly Session[] = [s]): string | undefined {
  const own = failureOf(s);
  const subs = failedSubagents(under);
  if (!subs.length) return own;
  const text = subagentFailureText(subs);
  return own ? `${own}; ${text}` : text;
}

/**
 * A workflow agent's state: running while it has no end (until it has been quiet
 * for PROBABLY_CLOSED_MS) or an end that is only its last activity seen lately;
 * failed when it ended on an API failure or failing tests, or a subagent under it
 * (`under`: its sessions) failed; done otherwise.
 */
export function agentState(s: Session, now: number, under: readonly Session[] = [s]): AgentState {
  if (s.endedAt === undefined ? now - lastActivity(s) < PROBABLY_CLOSED_MS : workRunning(s, now)) return "running";
  return agentFailure(s, under) ? "failed" : "done";
}

/**
 * A workflow run's agents for its failed cause: the failed ones, and whether one
 * still runs (then the run has no failed cause). The one failed cause covers every
 * failed agent, so one ack settles them, and an agent failing later brings it back.
 */
export interface RunFailure {
  failed: readonly Session[];
  running: boolean;
  /** Each failed agent's sessions (itself and the subagents below it), by the agent's session id. */
  under?: ReadonlyMap<string, readonly Session[]>;
}

/**
 * Every cause the item has, most urgent first. `run`, for a workflow run, gives
 * its failed agents: the failed cause comes from them instead of the primary.
 */
export function workCauses(members: readonly Session[], primary: Session, now: number, run?: RunFailure, landed = false): WorkCause[] {
  const out: WorkCause[] = [];
  const fp = (bucket: Bucket, s: Session, key: string | number): string => `${bucket}:${s.id}:${key}`;
  const cause = (bucket: Bucket, s: Session, at: number, key: string | number, extra: Partial<WorkCause> = {}) =>
    out.push({ bucket, sessionId: s.id, at, fingerprint: fp(bucket, s, key), ...extra });
  const blocked = members.filter((s) => s.stats.waiting && BLOCKING.has(s.stats.waiting.kind)).sort((a, b) => a.stats.waiting!.at - b.stats.waiting!.at);
  for (const s of blocked) cause("blocked", s, s.stats.waiting!.at, s.stats.waiting!.toolUseId ?? s.stats.waiting!.at, { waiting: s.stats.waiting });
  const running = members.some((s) => workRunning(s, now));
  // Only blocking waits (any member) or the primary's turn wait hold the item open; a non-primary
  // member sitting on `waiting.kind === "turn"` emits no turn cause and must not suppress failures.
  const anyWait = blocked.length > 0 || primary.stats.waiting?.kind === "turn";
  const stopped = !running && !anyWait;
  if (run) {
    const failed = stopped && !run.running ? [...run.failed] : [];
    failed.sort((a, b) => lastActivity(b) - lastActivity(a));
    const newest = failed[0];
    if (newest) {
      const end = lastActivity(newest);
      const kinds = [...new Set(failed.map((s) => agentFailure(s, run.under?.get(s.id))!))];
      const failure = failed.length === 1 ? kinds[0]! : `${failed.length} failed agents (${kinds.join(", ")})`;
      cause("failed", newest, end, `${end}x${failed.length}`, { failure });
    }
  } else if (stopped) {
    const end = lastActivity(primary);
    const failure = failureOf(primary);
    // A subagent that failed (a crash its parent got back as an error) fails the item though the main session went on.
    const subs = failedSubagents(members);
    const newest = subs[subs.length - 1];
    if (newest) {
      const text = subagentFailureText(subs);
      // Keyed by the newest failure, not the end: an ack holds until another subagent fails. When the main
      // session failed too, the cause joins two parts, the main session's failure (keyed by its end) and the
      // subagents': a new end on its own failure brings the item back, and a clean end keeps the ack.
      const key = `sub${newest.at}x${subs.length}`;
      if (failure) {
        const parts = [
          { sessionId: primary.id, fingerprint: fp("failed", primary, end) },
          { sessionId: newest.session.id, fingerprint: fp("failed", newest.session, key) },
        ];
        cause("failed", newest.session, end, `${end}:${key}`, { failure: `${failure}; ${text}`, parts });
      } else cause("failed", newest.session, end, key, { failure: text });
    } else if (failure) cause("failed", primary, end, end, { failure });
  }
  // Quiet mid-turn: no end, nothing waited on (an interactive turn that ended waits as `turn`).
  const quiet = members.filter((s) => s.endedAt === undefined && !s.stats.waiting && now - lastActivity(s) >= STALL_MS).sort((a, b) => lastActivity(a) - lastActivity(b));
  for (const s of quiet) cause("stalled", s, lastActivity(s), lastActivity(s));
  if (primary.stats.waiting?.kind === "turn") cause("turn", primary, primary.stats.waiting.at, primary.stats.waiting.at, { waiting: primary.stats.waiting });
  if (stopped) {
    const files = members.reduce((n, s) => n + (s.stats.filesChanged ?? 0), 0);
    const end = Math.max(...members.map(lastActivity));
    // Work whose PRs all merged (`landed`, prsOfItem) was reviewed there: the checkout's diff is not this work's any more.
    if (files > 0 && !landed) cause("review", primary, end, end);
  }
  return out;
}

const rank = (b: Bucket): number => BUCKETS.indexOf(b);

export interface WorkStage {
  stage: Stage;
  kind?: WorkKind;
  /** The evidence in one line: a free-text part (a failure, a quoted question) is cut to keep it within STAGE_WHY_MAX characters; counts and ages are never cut. */
  why: string;
}

/** The longest stageWhy. */
export const STAGE_WHY_MAX = 80;
const clip = (text: string, n = STAGE_WHY_MAX): string => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
/** `free`, cut to the room the facts after it leave in STAGE_WHY_MAX (at least 24 characters), then the facts, whole: a cut never lands in a count. */
const withFacts = (prefix: string, free: string | undefined, facts: readonly (string | undefined)[]): string => {
  const tail = facts.filter(Boolean).join(", ");
  if (!free) return prefix + tail;
  const room = Math.max(24, STAGE_WHY_MAX - prefix.length - (tail ? tail.length + 2 : 0));
  return prefix + [clip(free, room), tail].filter(Boolean).join(", ");
};
const changedText = (n: number): string => `changed ${n} ${n === 1 ? "file" : "files"}`;
const WAIT_FOR: Record<Waiting["kind"], string> = { permission: "permission", question: "an answer", plan: "plan approval", turn: "your turn" };
/** The buckets a person settles by looking at the result: an ack of each moves the item to done. */
const REVIEW_BUCKETS: ReadonlySet<Bucket> = new Set(["failed", "turn", "review"]);

/** "tests: 3 passed, 2 failed", or undefined when no count is set. */
function testsText(passed: number | undefined, failed: number | undefined): string | undefined {
  if (passed === undefined && failed === undefined) return undefined;
  const parts = [passed ? `${passed} passed` : "", failed ? `${failed} failed` : ""].filter(Boolean);
  return `tests: ${parts.length ? parts.join(", ") : "none run"}`;
}

/** The sum of a stat over the sessions that set it, or undefined when none does. */
function sumSet(members: readonly Session[], pick: (s: Session) => number | undefined): number | undefined {
  let out: number | undefined;
  for (const s of members) {
    const v = pick(s);
    if (v !== undefined) out = (out ?? 0) + v;
  }
  return out;
}

/**
 * The item's stage and kind from its sessions and causes, with no store read. First match wins:
 * approval (a member waits on a permission, a question or a plan, acked or not); executing or
 * planning while a member runs or is stalled (executing once a file changed or tests ran);
 * review while a failed, turn or review cause is not acknowledged; done otherwise. A snooze does
 * not change it. `causes` are workCauses' (every one, acked or not); `acked` says which the person acked.
 */
export function workStage(members: readonly Session[], primary: Session, now: number, causes: readonly WorkCause[] = workCauses(members, primary, now), acked: (c: WorkCause) => boolean = () => false): WorkStage {
  const files = members.reduce((n, s) => n + (s.stats.filesChanged ?? 0), 0);
  const changed = files > 0 ? changedText(files) : undefined;
  const kind: WorkKind | undefined = files > 0 ? "change" : undefined;
  const blocked = members.filter((s) => s.stats.waiting && BLOCKING.has(s.stats.waiting.kind)).sort((a, b) => a.stats.waiting!.at - b.stats.waiting!.at);
  if (blocked.length) {
    const w = blocked[0]!.stats.waiting!;
    return { stage: "approval", kind, why: clip(`waits ${short(now - w.at)} for ${WAIT_FOR[w.kind]}${w.text ? `: ${w.text}` : ""}`) };
  }
  // Running or stalled: no end (or a recent inferred one) and nothing waited on.
  const working = members.filter((s) => !s.stats.waiting && (s.endedAt === undefined || workRunning(s, now)));
  if (working.length) {
    const tests = testsText(sumSet(members, (s) => s.stats.testsPassed), sumSet(members, (s) => s.stats.testsFailed));
    // Active inside the stall threshold reads as running; else every working member is stalled.
    const active = working.some((s) => now - lastActivity(s) < STALL_MS);
    const lead = active ? `running ${short(now - Math.min(...members.map((s) => s.startedAt)))}` : `quiet ${short(now - Math.max(...working.map(lastActivity)))}`;
    const evidence = [changed, tests].filter(Boolean);
    return { stage: evidence.length ? "executing" : "planning", kind, why: `${lead}, ${evidence.length ? evidence.join(", ") : "no file changed yet"}` };
  }
  const end = Math.max(...members.map(lastActivity));
  const own = causes.filter((c) => REVIEW_BUCKETS.has(c.bucket));
  if (own.length) {
    const open = own.filter((c) => !acked(c));
    const turn = own.find((c) => c.bucket === "turn");
    const failure = apiFailure(primary) ?? ((primary.stats.testsFailed ?? 0) > 0 ? `tests: ${primary.stats.testsFailed} failed` : undefined) ?? own.find((c) => c.bucket === "failed")?.failure;
    const tail = turn ? `your turn for ${short(now - turn.at)}` : `last active ${short(now - end)} ago`;
    return { stage: open.length ? "review" : "done", kind: kind ?? "research", why: withFacts(open.length ? "" : "acknowledged: ", failure, [changed, tail]) };
  }
  const tests = testsText(primary.stats.testsPassed, primary.stats.testsFailed);
  const why = [tests, changed, `last active ${short(now - end)} ago`].filter(Boolean).join(", ");
  return { stage: "done", kind: kind ?? "research", why: tests || changed ? why : `${why}, no file changed` };
}

/** The command that resumes a session, when the agent has one. */
export function resumeCommand(s: Pick<Session, "id" | "agent" | "provider" | "host">): string | undefined {
  // A host app's thread (T3 Code) is resumed in the host, not by the agent's CLI.
  const agent = s.agent === "t3code" || s.host ? undefined : s.agent;
  // A subagent's id is coding.sh's own (`<session>:sub:<agent>`): the agent resumes the session that ran it.
  const cut = s.id.indexOf(":sub:");
  const id = cut > 0 ? s.id.slice(0, cut) : s.id;
  if (agent === "claude-code") return `claude --resume ${id}`;
  if (agent === "codex") return `codex resume ${id}`;
  return undefined;
}

/** An age as the CLI's `ago` gives it, floored, so one instant reads the same in a reason and a "Started" row: 27s, 4m, 1h, 3d. */
function short(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1e3));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

const WAIT_WORDS: Record<Waiting["kind"], string> = {
  permission: "waiting on a permission prompt",
  question: "asked you a question",
  plan: "waiting on plan approval",
  turn: "turn ended; waiting for your next prompt",
};

function quote(text: string | undefined, n = 80): string {
  if (!text) return "";
  return `: "${text.length > n ? `${text.slice(0, n - 1)}…` : text}"`;
}

/** "finished 3m ago with 2 files changed"; with `sessions`, the count is a sum over that many sessions: "with up to 9 files changed in 3 sessions". */
function reviewReason(age: string, files: number, sessions?: number): string {
  const n = `${files} ${files === 1 ? "file" : "files"} changed`;
  return `finished ${age} ago with ${sessions ? `up to ${n} in ${sessions} sessions` : n}`;
}

/** Reason and next step for an item in a bucket. */
function describe(item: WorkItem, cause: WorkCause, members: readonly Session[], now: number, shortId: (id: string) => string = (id) => id): { reason: string; next: string; hint?: string } {
  const s = members.find((m) => m.id === cause.sessionId) ?? members[0]!;
  const age = short(now - cause.at);
  const place = s.cwd ? ` in ${s.cwd}` : "";
  const where = `${s.agent}${place}`;
  const resume = resumeCommand(s);
  const closedNext = resume ? `resume with \`${resume}\`, or \`coding.sh work ack ${item.id}\`` : `open ${where}, or \`coding.sh work ack ${item.id}\``;
  switch (cause.bucket) {
    case "blocked": {
      const w = cause.waiting!;
      const reason = `${WAIT_WORDS[w.kind]} for ${age}${quote(w.text)}`;
      return { reason, next: item.probablyClosed ? `probably closed: ${closedNext}` : `answer in ${where}` };
    }
    case "failed": {
      // With several sessions, say whose end the age is, since the stage's "last active" is the whole
      // item's: a run's newest failed agent, or else the main session (workCauses fails no other).
      const runFailed = item.workflow?.phases.reduce((n, p) => n + p.failed, 0) ?? item.run?.failed ?? 0;
      const who = members.length < 2 ? "" : item.workflow || item.run ? (runFailed > 1 ? "last failed agent " : "failed agent ") : "main session ";
      // The agent's own resume command keeps the full id: the agent's CLI takes no prefix.
      return { reason: `${who}ended ${age} ago on ${cause.failure}`, next: resume ? `\`coding.sh show ${shortId(s.id)}\`, then \`${resume}\`` : `\`coding.sh show ${shortId(s.id)}\`` };
    }
    case "stalled": {
      const hint = reportsPrompts(s) ? undefined : `${promptAgent(s)} reports no prompts: it may be waiting on approval`;
      const reason = `quiet for ${age} mid-turn${hint ? `; ${hint}` : ""}`;
      const out: { reason: string; next: string; hint?: string } = { reason, next: item.probablyClosed ? `probably closed: ${closedNext}` : `check ${where}` };
      if (hint) out.hint = hint;
      return out;
    }
    case "turn":
      return { reason: `${WAIT_WORDS.turn} (${age})`, next: item.probablyClosed ? `probably closed: ${closedNext}` : `reply in ${where}` };
    case "review": {
      // Each session counts its own distinct paths, so a sum over several may count a path more than once.
      const changers = members.filter((m) => (m.stats.filesChanged ?? 0) > 0).length;
      const reason = reviewReason(age, item.filesChanged, changers > 1 ? changers : undefined);
      const diff = item.repo ? `\`git -C ${shellQuote(item.repo)} diff\`` : `\`coding.sh work show ${item.id}\``;
      return { reason, next: `review: ${diff}, then \`coding.sh work ack ${item.id}\`` };
    }
  }
}

/** A path for comparing: forward slashes, no trailing slash, lower case on Windows. */
const pathKey = (p: string): string => {
  const k = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:/.test(k) ? k.toLowerCase() : k;
};

/** The branches recorded by sessions that ran at a repo root itself, keyed by pathKey(root): the main checkout's. */
export type Checkouts = ReadonlyMap<string, readonly { at: number; branch: string }[]>;

/** The branch of each repo root's own checkout, from the sessions whose cwd is that root. */
export function rootCheckouts(sessions: readonly Session[]): Checkouts {
  const out = new Map<string, { at: number; branch: string }[]>();
  for (const s of sessions) {
    if (!s.cwd || !s.repo?.root || !s.repo.branch || pathKey(s.cwd) !== pathKey(s.repo.root)) continue;
    const k = pathKey(s.repo.root);
    const list = out.get(k);
    if (list) list.push({ at: s.startedAt, branch: s.repo.branch });
    else out.set(k, [{ at: s.startedAt, branch: s.repo.branch }]);
  }
  return out;
}

/** True when `dir`, or a folder above it, holds a `.git` file (a linked worktree's root), stopping at `root`. */
export function gitFileAt(dir: string, root: string): boolean {
  const stop = pathKey(root);
  for (let d = dir; pathKey(d) !== stop; ) {
    try {
      if (statSync(join(d, ".git")).isFile()) return true;
    } catch {
      // No .git here.
    }
    const up = dirname(d);
    if (up === d) return false;
    d = up;
  }
  return false;
}

/** Folder names under a repo that hold worktrees: `worktrees` and `.worktrees` (and the agents' layouts worktreeRepo knows). */
const WORKTREE_DIRS = /(^|\/)\.?worktrees\/[^/]/;

/**
 * True when `s` ran in a folder under its repo root on a branch other than the
 * one the root's own checkout had nearest in time, and something says the folder
 * is a separate checkout: the repo's main worktree is another folder (repo.main),
 * the path is in a worktree layout (a `worktrees` folder, or one worktreeRepo
 * knows), or a folder between the cwd and the root holds a `.git` file
 * (`isCheckout`). A branch difference alone is a subfolder of a checkout that
 * changed branch. Its diff is in the cwd.
 */
export function ownCheckout(s: Session, checkouts: Checkouts | undefined, isCheckout: (dir: string, root: string) => boolean = gitFileAt): boolean {
  const root = s.repo?.root;
  if (!checkouts || !s.cwd || !root || !s.repo?.branch) return false;
  if (!pathKey(s.cwd).startsWith(`${pathKey(root)}/`)) return false;
  const seen = checkouts.get(pathKey(root));
  if (!seen?.length) return false;
  const nearest = seen.reduce((a, b) => (Math.abs(b.at - s.startedAt) < Math.abs(a.at - s.startedAt) ? b : a));
  if (nearest.branch === s.repo.branch) return false;
  if (s.repo.main && pathKey(s.repo.main) !== pathKey(root)) return true;
  const below = pathKey(s.cwd).slice(pathKey(root).length + 1);
  if (WORKTREE_DIRS.test(below) || worktreeRepo(s.cwd)) return true;
  return isCheckout(s.cwd, root);
}

// costUsd is the whole cost; estimatedCostUsd is only the part of it priced from token counts.
// A session with an estimate and no costUsd is not one the fold writes; its estimate still counts.
const sessionCost = (s: Session): number => s.stats.usage?.costUsd ?? s.stats.usage?.estimatedCostUsd ?? 0;
const roundUsd = (n: number): number => Math.round(n * 1e4) / 1e4;

/** One workflow agent of a run: its phase, label and state, and what it and the sessions under it cost (`work show`). */
export interface WorkflowAgent {
  sessionId: string;
  phase?: string;
  label?: string;
  title?: string;
  agent: string;
  state: AgentState;
  costUsd?: number;
  /** Sessions under the agent (its subagents). */
  sessions: number;
  startedAt: number;
}

/** A run's sessions by the workflow agent they are under (the agent's session id), the agent's own included. */
function agentSessions(raw: Pick<RawItem, "members" | "workflow">): Map<string, Session[]> {
  const byAgent = new Map<string, Session[]>();
  if (!raw.workflow) return byAgent;
  for (const s of raw.members) {
    const a = raw.workflow.agentOf.get(s.id) ?? s.id;
    const list = byAgent.get(a);
    if (list) list.push(s);
    else byAgent.set(a, [s]);
  }
  return byAgent;
}

/** Rollup counts and failed top-level agents for a fan-out run (`raw.fanout`). */
function fanoutSummary(raw: Pick<RawItem, "members" | "fanout">, now: number): { run: WorkRun; failed: Session[]; under: Map<string, Session[]> } | undefined {
  if (!raw.fanout) return undefined;
  const { id, agentOf } = raw.fanout;
  const under = new Map<string, Session[]>();
  for (const s of raw.members) {
    const a = agentOf.get(s.id) ?? s.id;
    const list = under.get(a);
    if (list) list.push(s);
    else under.set(a, [s]);
  }
  const run: WorkRun = { id, agents: 0, blocked: 0, failed: 0, stalled: 0, running: 0, done: 0 };
  const failed: Session[] = [];
  for (const s of raw.members) {
    if ((agentOf.get(s.id) ?? s.id) !== s.id) continue;
    run.agents++;
    const group = under.get(s.id) ?? [s];
    if (group.some((m) => m.stats.waiting && BLOCKING.has(m.stats.waiting.kind))) run.blocked++;
    else if (group.some((m) => m.endedAt === undefined && !m.stats.waiting && now - lastActivity(m) >= STALL_MS)) run.stalled++;
    else if (group.some((m) => workRunning(m, now))) run.running++;
    else if (agentFailure(s, group)) {
      run.failed++;
      failed.push(s);
    } else run.done++;
  }
  return { run, failed, under };
}

/** Shared title when every titled top-level fan-out agent agrees; otherwise `Run <id>`. */
function fanoutTitle(runId: string, members: readonly Session[], agentOf: ReadonlyMap<string, string>): string {
  let shared: string | undefined;
  for (const s of members) {
    if ((agentOf.get(s.id) ?? s.id) !== s.id) continue;
    if (!s.title) continue;
    if (shared === undefined) shared = s.title;
    else if (shared !== s.title) return `Run ${runId}`;
  }
  return shared ?? `Run ${runId}`;
}

/** A run's workflow agents in order of start. Empty for an item that is not a run. */
export function workflowAgents(raw: Pick<RawItem, "members" | "workflow">, now: number): WorkflowAgent[] {
  if (!raw.workflow) return [];
  const { agentOf } = raw.workflow;
  const byAgent = agentSessions(raw);
  const out: WorkflowAgent[] = [];
  for (const s of raw.members) {
    if ((agentOf.get(s.id) ?? s.id) !== s.id) continue;
    const under = byAgent.get(s.id) ?? [s];
    const cost = under.reduce((n, m) => n + sessionCost(m), 0);
    const a: WorkflowAgent = { sessionId: s.id, agent: s.agent, state: agentState(s, now, under), sessions: under.length, startedAt: s.startedAt };
    if (s.parent?.phase) a.phase = s.parent.phase;
    if (s.parent?.label) a.label = s.parent.label;
    if (s.title) a.title = s.title;
    if (cost > 0) a.costUsd = roundUsd(cost);
    out.push(a);
  }
  return out.sort((a, b) => a.startedAt - b.startedAt || (a.sessionId < b.sessionId ? -1 : 1));
}

/**
 * The workflow agents of a run item, from its sessions (`coding.sh work show`):
 * each member joins the agent its parent links reach first. Empty for an item
 * that is not a run.
 */
export function itemWorkflowAgents(item: Pick<WorkItem, "workflow" | "sessionIds">, sessions: readonly Session[], now: number): WorkflowAgent[] {
  if (!item.workflow) return [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const members = item.sessionIds.map((id) => byId.get(id)).filter((s): s is Session => !!s);
  const inRun = new Set(members.map((s) => s.id));
  const agentOf = new Map<string, string>();
  for (const s of members) {
    let cur: Session | undefined = s;
    for (let n = 0; cur && n < 50; n++) {
      if (cur.parent?.workflowId) {
        agentOf.set(s.id, cur.id);
        break;
      }
      const pid: string | undefined = cur.parent?.sessionId;
      cur = pid && inRun.has(pid) ? byId.get(pid) : undefined;
    }
  }
  return workflowAgents({ members, workflow: { id: item.workflow.id, agentOf } }, now);
}

/** A run's phases in order of their first start, then one unnamed phase for the agents that named none. */
function workflowPhases(agents: readonly WorkflowAgent[]): WorkPhase[] {
  const named = new Map<string, WorkPhase>();
  let unnamed: WorkPhase | undefined;
  for (const a of agents) {
    let ph = a.phase === undefined ? unnamed : named.get(a.phase);
    if (!ph) {
      ph = { agents: 0, running: 0, failed: 0, done: 0 };
      if (a.phase === undefined) unnamed = ph;
      else named.set(a.phase, (ph = { name: a.phase, ...ph }));
    }
    ph.agents++;
    ph[a.state]++;
    if (a.costUsd !== undefined) ph.costUsd = roundUsd((ph.costUsd ?? 0) + a.costUsd);
  }
  return unnamed ? [...named.values(), unnamed] : [...named.values()];
}

/** An item and what buildWorkQueue reads beside it: every cause, acked or not. */
interface BuiltItem {
  item: WorkItem;
  causes: WorkCause[];
  ended: boolean;
  /** The primary session's run id (CODING_SH_RUN_ID), shared by the members of one fan-out. */
  runId?: string;
}

/** Whether `p` is a newer state of a PR than `old`: a `linked` entry never replaces another state, else the later one wins. */
const newerPr = (p: Pick<PullRequestRef, "state" | "at">, old: Pick<PullRequestRef, "state" | "at">): boolean =>
  p.state === "linked" && old.state !== "linked" ? false : old.state === "linked" && p.state !== "linked" ? true : p.at >= old.at;

/** The newest state any session saw for each PR, by URL. */
export type PrStates = ReadonlyMap<string, Pick<PullRequestRef, "state" | "at">>;

/** The newest state every session in `sessions` saw for each PR URL (newerPr), so an item shows a merge another item's session ran. */
export function storePrStates(sessions: readonly Pick<Session, "stats">[]): PrStates {
  const out = new Map<string, Pick<PullRequestRef, "state" | "at">>();
  for (const s of sessions) {
    for (const p of s.stats.prs ?? []) {
      if (!p.url) continue;
      const old = out.get(p.url);
      if (!old || newerPr(p, old)) out.set(p.url, { state: p.state, at: p.at });
    }
  }
  return out;
}

/** An item's PRs (itemPrs), and whether every PR it opened, merged, closed or pushed to has merged. */
interface ItemPrs {
  prs?: PullRequestRef[];
  merged: boolean;
}

/**
 * An item's pull requests, as itemPrs gives them, with what the rest of the store knows: a PR only
 * linked (viewed, commented on) in another repo than the item's is left out, and each PR takes the
 * newest state any stored session saw for its URL (`states`). `merged` is true when the item opened,
 * merged or closed a PR, or pushed to one or linked it to its thread (PullRequestRef.own), and every
 * such PR has merged: the work landed. A PR it only viewed does not count.
 */
function prsOfItem(members: readonly Session[], primary: Session, states?: PrStates): ItemPrs {
  const own = itemPrs(members);
  if (!own) return { merged: false };
  // The repos the item changed a PR in, and its checkout's folder name: a linked PR elsewhere is one it only read.
  const acted = new Set(own.filter((p) => p.state !== "linked" && p.repo).map((p) => p.repo!.toLowerCase()));
  const root = primary.repo?.main ?? primary.repo?.root;
  const folder = root?.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop()?.toLowerCase();
  const mine = (p: PullRequestRef): boolean => p.state !== "linked" || !p.repo || !folder || acted.has(p.repo.toLowerCase()) || p.repo.split("/").pop()!.toLowerCase() === folder;
  const kept = own.filter(mine);
  const changed = new Set(kept.filter((p) => p.state !== "linked" || p.own));
  for (const p of kept) {
    const g = p.url ? states?.get(p.url) : undefined;
    if (g && g.state !== "linked" && newerPr(g, p)) {
      p.state = g.state;
      p.at = g.at;
    }
  }
  kept.sort((a, b) => a.at - b.at || a.number - b.number);
  const out: ItemPrs = { merged: changed.size > 0 && [...changed].every((p) => p.state === "merged") };
  if (kept.length) out.prs = kept;
  return out;
}

/**
 * An item's pull requests: its sessions' stats.prs, one per PR, with the newest state any of them saw.
 * A `linked` entry never replaces another state; one with no repo joins the one PR of its number that has one.
 */
export function itemPrs(members: readonly Pick<Session, "stats">[]): PullRequestRef[] | undefined {
  const all = members.flatMap((s) => s.stats.prs ?? []).sort((a, b) => a.at - b.at);
  if (!all.length) return undefined;
  const byKey = new Map<string, PullRequestRef>();
  const withRepo = (n: number) => [...byKey.values()].filter((p) => p.number === n && p.repo);
  // Entries with a repo first, so an entry with none can find the PR it names.
  for (const p of [...all.filter((p) => p.repo), ...all.filter((p) => !p.repo)]) {
    const named = p.repo ? undefined : withRepo(p.number);
    const key = p.repo ? `${p.repo}#${p.number}` : named?.length === 1 ? `${named[0]!.repo}#${p.number}` : `#${p.number}`;
    const old = byKey.get(key);
    if (!old) {
      byKey.set(key, { ...p });
      continue;
    }
    if (!newerPr(p, old)) continue;
    const next = { ...p };
    if (old.own) next.own = true;
    if (old.url && !p.url) next.url = old.url;
    if (old.repo && !p.repo) next.repo = old.repo;
    byKey.set(key, next);
  }
  return [...byKey.values()].sort((a, b) => a.at - b.at || a.number - b.number);
}

const RISK_RANK: Record<SupervisionRisk, number> = { medium: 1, high: 2 };

/** Highest supervision risk and sorted unique reasons across member sessions. Absent when low. */
function riskOfItem(members: readonly Session[]): { supervisionRisk?: SupervisionRisk; riskReasons?: string[] } {
  let best: SupervisionRisk | undefined;
  const reasons = new Set<string>();
  for (const s of members) {
    const ch = s.stats.contextHygiene;
    if (!ch?.supervisionRisk) continue;
    if (!best || RISK_RANK[ch.supervisionRisk] > RISK_RANK[best]) best = ch.supervisionRisk;
    for (const r of ch.riskReasons ?? []) if (r) reasons.add(r);
  }
  if (!best) return {};
  const sorted = [...reasons].sort();
  return sorted.length ? { supervisionRisk: best, riskReasons: sorted } : { supervisionRisk: best };
}

/** Aggregated formal-verification proof telemetry across member sessions. Absent when none has proof activity. */
function proofOfItem(members: readonly Session[]): WorkProof | undefined {
  const langs = new Set<ProofLang>();
  let any = false;
  let checks = 0;
  let passed = 0;
  let failed = 0;
  let escapeRemaining = 0;
  let oscillatingChecks = 0;
  for (const s of members) {
    const p = s.stats.verification?.proof;
    if (!p) continue;
    any = true;
    for (const l of p.langs) langs.add(l);
    checks += p.checks;
    passed += p.passed;
    failed += p.failed;
    escapeRemaining += p.escapeRemaining ?? 0;
    oscillatingChecks += p.oscillatingChecks ?? 0;
  }
  if (!any) return undefined;
  const out: WorkProof = { langs: [...langs].sort(), checks, passed, failed };
  if (escapeRemaining > 0) out.escapeRemaining = escapeRemaining;
  if (oscillatingChecks > 0) out.oscillatingChecks = oscillatingChecks;
  return out;
}

/**
 * Execution mode of a work item:
 * - `autonomous`: workflow run, harness child, headless launch (`claude -p`, SDK, `codex exec`),
 *   durable workflow run, or delegated host child without interactive signals.
 * - `hitl`: interactive launch, root host UI thread, session waiting or having waited on a person,
 *   or multi-turn human conversation.
 * Undefined when no signal is present.
 */
export function workMode(raw: Pick<RawItem, "workflow" | "fanout">, primary: Session, members: readonly Session[]): WorkMode | undefined {
  if (raw.workflow || raw.fanout || primary.parent?.type === "harness" || primary.stats.launch === "headless" || members.some((s) => s.stats.durable !== undefined)) {
    return "autonomous";
  }
  if (
    primary.stats.launch === "interactive" ||
    (primary.host !== undefined && !primary.parent) ||
    members.some((s) => s.stats.waiting !== undefined || (s.stats.waits?.count ?? 0) > 0) ||
    primary.stats.turns > 1
  ) {
    return "hitl";
  }
  if (primary.host !== undefined && primary.parent) return "autonomous";
  return undefined;
}

/** Builds one item from its sessions. `checkouts` (rootCheckouts) tells a worktree nested in its repo from a subfolder. */
export function workItem(raw: RawItem, now: number, overlay?: WorkOverlay, checkouts?: Checkouts, isCheckout?: (dir: string, root: string) => boolean, shortId?: (id: string) => string, prStates?: PrStates): WorkItem {
  return buildItem(raw, now, overlay, checkouts, isCheckout, shortId, prStates).item;
}

function buildItem(raw: RawItem, now: number, overlay?: WorkOverlay, checkouts?: Checkouts, isCheckout?: (dir: string, root: string) => boolean, shortId?: (id: string) => string, prStates?: PrStates): BuiltItem {
  const members = [...raw.members].sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const root = raw.workflow || raw.fanout ? undefined : members.find((s) => s.id === raw.rootId);
  const primary = root ?? members[0]!;
  const ordered = [primary, ...members.filter((s) => s !== primary)];
  const cost = members.reduce((n, s) => n + sessionCost(s), 0);
  const agents = workflowAgents(raw, now);
  const fanout = fanoutSummary(raw, now);
  const runName = raw.workflow ? members.find((s) => s.parent?.workflowName)?.parent?.workflowName : undefined;
  const item: WorkItem = {
    id: workItemId(raw.key ?? raw.rootId),
    rootId: raw.rootId,
    title: raw.workflow ? (runName ?? `Workflow ${raw.workflow.id.slice(0, 8)}`) : raw.fanout ? fanoutTitle(raw.fanout.id, members, raw.fanout.agentOf) : (primary.title ?? members.find((s) => s.title)?.title),
    agent: primary.agent,
    agents: [...new Set(members.map((s) => s.agent))],
    primaryId: primary.id,
    sessionIds: ordered.map((s) => s.id),
    startedAt: members[0]!.startedAt,
    lastActivity: Math.max(...members.map(lastActivity)),
    running: members.some((s) => workRunning(s, now)),
    filesChanged: members.reduce((n, s) => n + (s.stats.filesChanged ?? 0), 0),
    reason: "",
    next: "",
    stage: "done",
    stageWhy: "",
  };
  if (primary.provider) item.provider = primary.provider;
  if (primary.cwd) item.cwd = primary.cwd;
  // A checkout of its own is where the agent worked: Where names it and the review diffs it.
  if (primary.repo?.root) item.repo = ownCheckout(primary, checkouts, isCheckout) ? primary.cwd : primary.repo.root;
  if (primary.repo?.main && pathKey(primary.repo.main) !== pathKey(primary.repo.root)) item.repoMain = primary.repo.main;
  if (primary.repo?.branch) item.branch = primary.repo.branch;
  if (cost > 0) item.costUsd = roundUsd(cost);
  const { prs, merged } = prsOfItem(members, primary, prStates);
  if (prs) item.prs = prs;
  const risk = riskOfItem(members);
  if (risk.supervisionRisk) item.supervisionRisk = risk.supervisionRisk;
  if (risk.riskReasons) item.riskReasons = risk.riskReasons;
  const proof = proofOfItem(members);
  if (proof) item.proof = proof;
  if (raw.startedByRoot) item.startedBy = workItemId(raw.startedByRoot);
  if (raw.workflow) {
    item.workflow = { id: raw.workflow.id, phases: workflowPhases(agents) };
    if (runName) item.workflow.name = runName;
  }
  if (fanout) item.run = fanout.run;
  const ids = item.sessionIds;
  const byId = new Map(members.map((s) => [s.id, s]));
  const run: RunFailure | undefined = raw.workflow
    ? { failed: agents.filter((a) => a.state === "failed").map((a) => byId.get(a.sessionId)!), running: agents.some((a) => a.state === "running"), under: agentSessions(raw) }
    : fanout
      ? { failed: fanout.failed, running: fanout.run.running > 0, under: fanout.under }
      : undefined;
  const causes = workCauses(members, primary, now, run, merged);
  const isAcked = (c: WorkCause): boolean => !!overlay && ackedFingerprint(overlay, c.sessionId, c.fingerprint);
  const open = causes.filter((c) => !isAcked(c));
  const cause = open[0];
  const st = workStage(members, primary, now, causes, isAcked);
  item.stage = st.stage;
  if (st.kind) item.kind = st.kind;
  const mode = workMode(raw, primary, members);
  if (mode) item.mode = mode;
  item.stageWhy = st.why;
  const snooze = overlay ? snoozeOf(overlay, ids, now) : undefined;
  if (cause && snooze && rank(cause.bucket) >= rank(snooze.bucket)) item.hidden = "snoozed";
  else if (cause) item.bucket = cause.bucket;
  else item.hidden = causes.length ? "acked" : item.running ? "running" : "done";
  const shown = cause ?? causes[0];
  if (shown) {
    item.cause = shown;
    if (shown.bucket !== "review" && now - shown.at >= PROBABLY_CLOSED_MS) item.probablyClosed = true;
    const d = describe(item, shown, members, now, shortId);
    if (shortId && shown.bucket === "failed") item.causeShortId = shortId(shown.sessionId);
    item.reason = d.reason;
    item.next = d.next;
    if (d.hint) item.hint = d.hint;
  } else if (item.running) {
    item.reason = `running, active ${short(now - item.lastActivity)} ago`;
    item.next = `nothing to do yet`;
  } else {
    const landed = merged ? (prs ?? []).filter((p) => p.state === "merged").map((p) => `#${p.number}`) : [];
    item.reason = `done ${short(now - item.lastActivity)} ago${landed.length ? `, ${landed.length === 1 ? "PR" : "PRs"} ${landed.join(", ")} merged` : ""}`;
    item.next = "nothing to do";
  }
  if (item.hidden === "acked") item.next = "acknowledged: it comes back when something new happens";
  if (item.hidden === "snoozed" && snooze) {
    const until = iso(snooze.until);
    item.next = until ? `snoozed until ${until}` : "snoozed";
  }
  const built: BuiltItem = { item, causes, ended: !item.running && members.every((s) => s.endedAt !== undefined) };
  if (primary.runId) built.runId = primary.runId;
  return built;
}

/** Sort key inside a bucket: oldest wait or stall first; newest failure or finished work first. */
function compare(a: WorkItem, b: WorkItem): number {
  const ra = a.bucket ? rank(a.bucket) : BUCKETS.length;
  const rb = b.bucket ? rank(b.bucket) : BUCKETS.length;
  if (ra !== rb) return ra - rb;
  const at = (x: WorkItem) => x.cause?.at ?? x.lastActivity;
  if (a.bucket === "review") {
    const ka = `${a.repo ?? "~"}\u0000${a.branch ?? ""}`;
    const kb = `${b.repo ?? "~"}\u0000${b.branch ?? ""}`;
    if (ka !== kb) return ka < kb ? -1 : 1;
    return at(b) - at(a);
  }
  if (a.bucket === "failed" || !a.bucket) return at(b) - at(a) || (a.id < b.id ? -1 : 1);
  return at(a) - at(b) || (a.id < b.id ? -1 : 1);
}

/** Where an item ran, for superseding: its repo and branch, else its cwd. */
const placeKey = (i: WorkItem): string | undefined => (i.repo ? `repo:${pathKey(i.repo)}\u0000${i.branch ?? ""}` : i.cwd ? `cwd:${pathKey(i.cwd)}` : undefined);

/**
 * True when `a` and `b` are siblings of one fan-out that do different work:
 * the same item started both, or they share a run id, and their titles differ.
 * A sibling with the same title is a retry of the same task. An untitled item
 * matches no title, so untitled siblings never count as retries.
 */
function otherSibling(a: BuiltItem, b: BuiltItem): boolean {
  const sameParent = a.item.startedBy !== undefined && a.item.startedBy === b.item.startedBy;
  const sameRun = a.runId !== undefined && a.runId === b.runId;
  if (!sameParent && !sameRun) return false;
  return a.item.title === undefined || a.item.title !== b.item.title;
}

/**
 * Marks each failed item that a later item replaced: one in the same repo and
 * branch (the same cwd when there is no repo) that started after the failure and
 * ended with no failure. A sibling in the same fan-out (same starting item or run
 * id) replaces it only when it carries the same title. The earliest such item is
 * named, and the reason says so.
 */
function supersede(built: readonly BuiltItem[]): void {
  const passed = new Map<string, BuiltItem[]>();
  for (const b of built) {
    const k = placeKey(b.item);
    if (!k || !b.ended || b.causes.some((c) => c.bucket === "failed")) continue;
    const list = passed.get(k);
    if (list) list.push(b);
    else passed.set(k, [b]);
  }
  for (const list of passed.values()) list.sort((a, b) => a.item.startedAt - b.item.startedAt);
  for (const b of built) {
    const { item } = b;
    const k = placeKey(item);
    if (item.cause?.bucket !== "failed" || !k) continue;
    const list = passed.get(k);
    if (!list?.length) continue;
    const at = item.cause.at;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]!.item.startedAt <= at) lo = mid + 1;
      else hi = mid;
    }
    let later: WorkItem | undefined;
    for (let i = lo; i < list.length; i++) {
      if (!otherSibling(b, list[i]!)) {
        later = list[i]!.item;
        break;
      }
    }
    if (!later) continue;
    item.supersededBy = later.id;
    item.reason += `; superseded by ${later.id}, which started later ${item.repo ? "on the same branch" : "in the same folder"} and ended with no failure`;
  }
}

/** True when `needle` (already trimmed and lowercased) appears in any searchable item field. */
function matchesWorkQuery(item: WorkItem, needle: string): boolean {
  const fields = [item.title, item.repo, item.branch, item.id, item.primaryId, item.workflow?.name, item.run?.id, item.reason];
  return fields.some((v) => v !== undefined && v.toLowerCase().includes(needle));
}

/** Criteria for selecting active work items to acknowledge as a batch. */
export interface BatchAckSelector {
  /** Active items marked probably closed (older than PROBABLY_CLOSED_MS). */
  probablyClosed?: boolean;
  /** Active items matching a failure group label (e.g. "api 529", "api 529 x4"), normalized cause text, or cause fingerprint. */
  group?: string;
  /** Active items currently in this bucket. */
  bucket?: Bucket;
  /** Explicit item ids to acknowledge. */
  ids?: readonly string[];
}

const normalizeCauseText = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, " ");
const normalizeGroupText = (text: string): string => normalizeCauseText(text).replace(/\s+x\d+(?::.*)?$/, "");

/**
 * Selects active items with an ackable cause matching `selector`.
 * Multiple selector fields narrow (AND); an empty selector returns [].
 */
export function selectBatchAckTargets(items: readonly WorkItem[], selector: BatchAckSelector): WorkItem[] {
  const hasClosed = selector.probablyClosed === true;
  const groupRaw = selector.group ? normalizeCauseText(selector.group) : "";
  const groupNorm = groupRaw ? normalizeGroupText(groupRaw) : "";
  const hasGroup = groupNorm.length > 0;
  const hasBucket = selector.bucket !== undefined;
  const idSet = selector.ids?.length ? new Set(selector.ids) : undefined;
  if (!hasClosed && !hasGroup && !hasBucket && !idSet) return [];
  return items.filter((item) => {
    if (!item.bucket || !item.cause) return false;
    if (hasClosed && item.probablyClosed !== true) return false;
    if (hasBucket && item.bucket !== selector.bucket) return false;
    if (idSet && !idSet.has(item.id)) return false;
    if (hasGroup) {
      const fpMatch = item.cause.fingerprint.toLowerCase() === groupRaw;
      const failureMatch = item.cause.failure !== undefined && normalizeCauseText(item.cause.failure) === groupNorm;
      if (!fpMatch && !failureMatch) return false;
    }
    return true;
  });
}

/** The queue: items from sessions, bucketed, ordered, with the failed groups and the header's agents. */
export function buildWorkQueue(sessions: readonly Session[], opts: WorkOptions = {}): WorkQueue {
  const now = opts.now ?? Date.now();
  const agents = opts.agents?.length ? new Set(opts.agents) : undefined;
  const place = opts.place;
  const kinds = opts.kinds?.length ? new Set(opts.kinds) : undefined;
  const modes = opts.modes?.length ? new Set(opts.modes) : undefined;
  const risks = opts.risks?.length ? new Set(opts.risks) : undefined;
  const needle = opts.q?.trim().toLowerCase() || undefined;
  const keep = (raw: RawItem, item: WorkItem): boolean => {
    if (agents && !raw.members.some((s) => agents.has(s.agent) || (s.host !== undefined && agents.has(s.host)))) return false;
    if (place) {
      const primary = raw.members.find((s) => s.id === raw.rootId) ?? raw.members.reduce((a, b) => (b.startedAt < a.startedAt ? b : a));
      if (!matchesPlace(primary, place)) return false;
    }
    if (kinds && (!item.kind || !kinds.has(item.kind))) return false;
    if (modes && (!item.mode || !modes.has(item.mode))) return false;
    if (risks && (!item.supervisionRisk || !risks.has(item.supervisionRisk))) return false;
    if (needle && !matchesWorkQuery(item, needle)) return false;
    return true;
  };
  const checkouts = rootCheckouts(sessions);
  // Every item is built, so an item outside the filter can still supersede one inside it.
  const raws = groupWorkItems(sessions);
  const states = storePrStates(sessions);
  const built = raws.map((raw) => buildItem(raw, now, opts.overlay, checkouts, opts.isCheckout, opts.shortId, states));
  supersede(built);
  const all = built.filter((b, n) => keep(raws[n]!, b.item)).map((b) => b.item);
  all.sort(compare);
  const stages = Object.fromEntries(STAGES.map((st) => [st, 0])) as Record<Stage, number>;
  for (const i of all) stages[i.stage]++;
  const visible = all.filter((i) => i.bucket);
  const counts = Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<Bucket, number>;
  for (const i of visible) counts[i.bucket!]++;
  const need = visible.filter((i) => (i.bucket === "blocked" || i.bucket === "failed") && !i.probablyClosed && !i.supersededBy).length;
  const stageOnly = opts.stages?.length ? new Set(opts.stages) : undefined;
  const bucketOnly = opts.buckets?.length ? new Set(opts.buckets) : undefined;
  const byCause = new Map<string, string[]>();
  if (!bucketOnly || bucketOnly.has("failed")) {
    for (const i of visible) {
      const f = i.bucket === "failed" ? i.cause?.failure : undefined;
      if (f?.startsWith("api ")) {
        const list = byCause.get(f);
        if (list) list.push(i.id);
        else byCause.set(f, [i.id]);
      }
    }
  }
  const groups: WorkGroup[] = [...byCause].filter(([, ids]) => ids.length > 1).map(([cause, items]) => ({ bucket: "failed", cause, count: items.length, items }));
  const base = stageOnly
    ? all.filter((i) => stageOnly.has(i.stage))
    : opts.all && !bucketOnly
      ? all
      : risks && !bucketOnly
        ? all.filter((i) => i.bucket !== undefined || i.hidden === "running")
        : visible;
  const shown = bucketOnly ? base.filter((i) => i.bucket !== undefined && bucketOnly.has(i.bucket)) : base;
  const shownIds = new Set(shown.flatMap((i) => i.sessionIds));
  const inView = sessions.filter((s) => shownIds.has(s.id));
  const signaled = new Set(inView.filter(reportsPrompts).map(promptAgent));
  const noPromptSignal = [...new Set(inView.map(promptAgent))].filter((a) => !signaled.has(a)).sort();
  return { now, items: shown, counts, stages, hidden: all.length - visible.length, groups, noPromptSignal, needYou: need };
}

/** "2 blocked on you · 1 failed · 3 ready for review", or "nothing needs you". */
export function countsLine(counts: Readonly<Record<Bucket, number>>): string {
  const parts = BUCKETS.filter((b) => counts[b]).map((b) => `${counts[b]} ${BUCKET_LABELS[b].toLowerCase()}`);
  return parts.length ? parts.join(" · ") : "nothing needs you";
}

/** "1 approval · 2 executing · 4 done", or "no items". */
export function stagesLine(stages: Readonly<Record<Stage, number>>): string {
  const parts = STAGES.filter((st) => stages[st]).map((st) => `${stages[st]} ${st}`);
  return parts.length ? parts.join(" · ") : "no items";
}

/** Items blocked on the user or failed, less those probably closed or superseded: the statusline's "N need you". */
export const needYou = (q: Pick<WorkQueue, "needYou">): number => q.needYou;

export interface WorkLoad {
  sessions: Session[];
  /** The window held more sessions than the cap; the oldest were left out. */
  truncated: boolean;
}

/** The window `work`, `status` and the statusline read by default: sessions started in the last 7 days. */
export const WORK_WINDOW_MS = 7 * 86400e3;

/** The moment the work queue and its relative `since` window anchor to: the last ingest while the index is stale, else `now`. */
export const workAsOf = (age: { stale?: boolean; at: number } | undefined, now = Date.now()): number => (age?.stale ? age.at : now);

/** At most this many sessions are read for one queue. */
export const WORK_SCAN_CAP = 20_000;
/** At most this many parents outside the window are looked up. */
const PARENT_LOOKUPS = 500;

/**
 * Sessions started in the window, plus the stored parents of those whose parent
 * started before it (so a long-running root keeps its children), up to PARENT_LOOKUPS.
 */
export async function loadWorkSessions(index: IndexStore, filter: Pick<SessionFilter, "since">, cap = WORK_SCAN_CAP): Promise<WorkLoad> {
  const sessions = await index.listSessions({ ...filter, excludeTrials: true, limit: cap + 1 });
  const truncated = sessions.length > cap;
  if (truncated) sessions.length = cap;
  const have = new Set(sessions.map((s) => s.id));
  let lookups = 0;
  for (let i = 0; i < sessions.length && lookups < PARENT_LOOKUPS; i++) {
    const pid = sessions[i]!.parent?.sessionId;
    if (!pid || have.has(pid)) continue;
    have.add(pid);
    lookups++;
    const p = await index.getSession(pid);
    if (p) sessions.push(p);
  }
  return { sessions, truncated };
}

/**
 * The distinct paths a session's events changed, keyed as stats.filesChanged
 * counts them (core/sessions.ts changeKey): each path resolved against its
 * event's cwd, then made relative to the session's cwd, and the files a shell
 * call wrote, unless it was stopped. `sorted` is in time order.
 */
export function changedPaths(sorted: readonly AgentEvent[], cwd?: string): Set<string> {
  const out = new Set<string>();
  const pending = new Map<string, string[]>();
  const failures = failureState();
  for (const e of sorted) {
    const failure = foldFailure(failures, e);
    if (e.source === "gateway") continue;
    if (e.kind === "file.change") {
      if (typeof e.payload.path === "string" && e.payload.path) out.add(changeKey(e.payload.path, e.cwd, cwd));
      continue;
    }
    if ((e.kind !== "tool.start" && e.kind !== "tool.end") || e.payload.wrapper === true) continue;
    const id = typeof e.payload.toolUseId === "string" && e.payload.toolUseId ? e.payload.toolUseId : undefined;
    if (e.kind === "tool.start") {
      const written = shellCallFiles(e.payload.tool, e.payload.input, e.cwd ?? cwd).map((f) => changeKey(f, e.cwd, cwd));
      if (written.length && id) pending.set(id, written);
      else for (const f of written) out.add(f);
    } else if (id && pending.has(id)) {
      if (failure?.cls !== "interrupted") for (const f of pending.get(id)!) out.add(f);
      pending.delete(id);
    }
  }
  return out;
}

/** Event kinds changedPaths reads. */
export const CHANGE_EVENT_KINDS = ["file.change", "tool.start", "tool.end"];
/** At most this many of an item's sessions that changed files are read for its file list. */
export const WORK_FILE_SESSIONS = 200;

/**
 * The distinct paths an item's sessions changed (`coding.sh work show`). When
 * every session was read, the item's filesChanged and a review reason take this
 * count, so the count matches the list.
 */
export async function workFiles(index: Pick<IndexStore, "listEvents">, item: WorkItem, sessions: readonly Session[], now = Date.now()): Promise<string[]> {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  // Each path with the cwd it is relative to (absolute paths need none).
  const found: [string, string | undefined][] = [];
  // A session that counted no changed file has none to list.
  const changers = item.sessionIds.filter((id) => (byId.get(id)?.stats.filesChanged ?? 1) > 0);
  const ids = changers.slice(0, WORK_FILE_SESSIONS);
  for (const id of ids) {
    const cwd = byId.get(id)?.cwd;
    for (const f of changedPaths(await index.listEvents(id, { kinds: CHANGE_EVENT_KINDS }), cwd)) found.push([f, cwd]);
  }
  // One path base: when some paths are absolute (written outside the cwd), every path is.
  const absolute = (p: string) => /^(?:[A-Za-z]:)?[\\/]/.test(p);
  const mixed = found.some(([f]) => absolute(f)) && found.some(([f, cwd]) => !absolute(f) && cwd);
  const files = new Set(found.map(([f, cwd]) => (mixed && cwd && !absolute(f) ? `${cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/${f}` : f)));
  if (ids.length === changers.length && files.size) {
    item.filesChanged = files.size;
    if (item.cause?.bucket === "review") item.reason = reviewReason(short(now - item.cause.at), files.size);
    // An approval item's stageWhy quotes the agent's question, which may itself say "changed 3 files".
    if (item.stage !== "approval") item.stageWhy = item.stageWhy.replace(/\bchanged \d+ files?\b/, changedText(files.size));
    // Every file outside the repo: `git -C <repo> diff` would come back empty, so the review step names the files.
    const repo = item.repo ? pathKey(item.repo) : undefined;
    const inRepo = ([f, cwd]: [string, string | undefined]) => {
      if (!absolute(f) && !cwd) return true;
      const k = pathKey(absolute(f) ? f : `${cwd}/${f}`);
      return k === repo || k.startsWith(`${repo}/`);
    };
    if (repo && !item.hidden && item.cause?.bucket === "review" && !found.some(inRepo)) {
      const list = [...files];
      const what = list.length <= 3 ? list.map((f) => `\`${f}\``).join(", ") : `\`coding.sh work show ${item.id}\``;
      item.next = `review: ${what} (outside ${item.repo}), then \`coding.sh work ack ${item.id}\``;
    }
  }
  return [...files];
}

/**
 * Reads the changed paths of the items a list shows, as `work show` does, so the
 * list gives the same count and review step: an item several sessions changed
 * files in counts each path once, and a review item with a repo names its files
 * when none is inside the repo (workFiles). Items that need neither keep the fold's counts.
 */
export async function settleWorkFiles(index: Pick<IndexStore, "listEvents">, items: readonly WorkItem[], sessions: readonly Session[], now = Date.now()): Promise<void> {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  for (const i of items) {
    const changers = i.sessionIds.filter((id) => (byId.get(id)?.stats.filesChanged ?? 0) > 0).length;
    const review = changers > 0 && !!i.repo && !i.hidden && i.cause?.bucket === "review";
    if (changers > 1 || review) await workFiles(index, i, sessions, now);
  }
}

/** The object without its undefined fields: optional JSON fields are absent, not null. */
function defined(o: Record<string, unknown>): Record<string, unknown> {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/**
 * Groups items by repo (`repoMain ?? repo ?? cwd`), branch, or stage.
 * `stage` follows `STAGES` order (omitting empty stages); `repo` and `branch`
 * keep first-seen urgency order.
 */
export function groupWorkBy(items: readonly WorkItem[], by: WorkGroupBy): WorkByGroup[] {
  if (by === "stage") {
    const map = new Map<Stage, WorkItem[]>();
    for (const i of items) {
      const list = map.get(i.stage);
      if (list) list.push(i);
      else map.set(i.stage, [i]);
    }
    return STAGES.filter((st) => map.has(st)).map((st) => {
      const list = map.get(st)!;
      return { key: st, label: st[0]!.toUpperCase() + st.slice(1), count: list.length, items: list };
    });
  }
  const map = new Map<string, { key: string; label: string; items: WorkItem[] }>();
  for (const i of items) {
    const raw = by === "repo" ? (i.repoMain ?? i.repo ?? i.cwd) : i.branch;
    const label = raw || (by === "repo" ? "(no repo)" : "(no branch)");
    const id = by === "repo" && raw ? pathKey(raw) : label;
    const existing = map.get(id);
    if (existing) existing.items.push(i);
    else map.set(id, { key: label, label, items: [i] });
  }
  return [...map.values()].map((g) => ({ key: g.key, label: g.label, count: g.items.length, items: g.items }));
}

/** Grouped items in JSON form for `work --by <field> --json` and `/api/work?by=`. */
export function workGroupsJson(items: readonly WorkItem[], by: WorkGroupBy): Record<string, unknown>[] {
  return groupWorkBy(items, by).map((g) => ({
    key: g.key,
    label: g.label,
    count: g.count,
    items: g.items.map(workItemJson),
  }));
}

/** One item as `work --json` and the MCP `status` tool's `work` field give it: times as ISO strings. */
export function workItemJson(i: WorkItem): Record<string, unknown> {
  const c = i.cause;
  const out: Record<string, unknown> = defined({
    id: i.id,
    bucket: i.bucket,
    hidden: i.hidden,
    title: i.title || undefined,
    reason: i.reason,
    next: i.next,
    agent: i.agent,
    agents: i.agents,
    provider: i.provider || undefined,
    cwd: i.cwd || undefined,
    repo: i.repo || undefined,
    repoMain: i.repoMain,
    branch: i.branch || undefined,
    sessionId: i.primaryId,
    rootId: i.rootId,
    sessions: i.sessionIds.length,
    startedAt: iso(i.startedAt),
    lastActivity: iso(i.lastActivity),
    running: i.running,
    filesChanged: i.filesChanged,
    stage: i.stage,
    kind: i.kind,
    mode: i.mode,
    stageWhy: i.stageWhy,
  });
  if (c) {
    out.since = iso(c.at);
    out.causeSessionId = c.sessionId;
    if (i.causeShortId) out.causeShortId = i.causeShortId;
    if (c.waiting) out.waiting = { ...c.waiting, at: iso(c.waiting.at) };
    if (c.failure) out.failure = c.failure;
  }
  if (i.probablyClosed) out.probablyClosed = true;
  if (i.hint) out.hint = i.hint;
  if (i.supersededBy) out.supersededBy = i.supersededBy;
  if (i.startedBy) out.startedBy = i.startedBy;
  if (i.costUsd !== undefined) out.costUsd = i.costUsd;
  if (i.prs) out.prs = i.prs.map((p) => defined({ url: p.url, repo: p.repo, number: p.number, state: p.state, at: iso(p.at) }));
  if (i.workflow) out.workflow = defined({ id: i.workflow.id, name: i.workflow.name || undefined, phases: i.workflow.phases.map((p) => ({ ...p })) });
  if (i.run) out.run = { ...i.run };
  if (i.supervisionRisk) out.supervisionRisk = i.supervisionRisk;
  if (i.riskReasons?.length) out.riskReasons = [...i.riskReasons];
  if (i.proof) out.proof = defined({ ...i.proof, langs: [...i.proof.langs] });
  return out;
}

/** The `work --json` document: counts, the header's agents, and the first `limit` items. */
export function workJson(q: WorkQueue, opts: { since: number; limit: number; truncated?: boolean; by?: WorkGroupBy }): Record<string, unknown> {
  const shown = q.items.slice(0, opts.limit);
  return defined({
    since: iso(opts.since),
    counts: q.counts,
    stages: q.stages,
    needYou: q.needYou,
    hidden: q.hidden,
    noPromptSignal: q.noPromptSignal,
    items: shown.map(workItemJson),
    by: opts.by,
    grouped: opts.by ? workGroupsJson(shown, opts.by) : undefined,
    more: q.items.length > opts.limit ? q.items.length - opts.limit : undefined,
    groups: q.groups,
    truncated: opts.truncated || undefined,
  });
}

export interface WorkRead {
  since: number;
  all?: boolean;
  agents?: readonly string[];
  place?: Place;
  stages?: readonly Stage[];
  kinds?: readonly WorkKind[];
  modes?: readonly WorkMode[];
  buckets?: readonly Bucket[];
  risks?: readonly SupervisionRisk[];
  q?: string;
  now?: number;
  overlay: WorkOverlay;
  /** WorkOptions.shortId: the id a next step prints for a session. */
  shortId?: (id: string) => string;
}

/** Loads the window's sessions and builds the queue. */
export async function readWorkQueue(index: IndexStore, r: WorkRead): Promise<{ queue: WorkQueue; sessions: Session[]; truncated: boolean }> {
  const { sessions, truncated } = await loadWorkSessions(index, { since: r.since });
  const queue = buildWorkQueue(sessions, {
    now: r.now,
    all: r.all,
    overlay: r.overlay,
    agents: r.agents,
    place: r.place,
    stages: r.stages,
    kinds: r.kinds,
    modes: r.modes,
    buckets: r.buckets,
    risks: r.risks,
    q: r.q,
    shortId: r.shortId,
  });
  return { queue, sessions, truncated };
}
