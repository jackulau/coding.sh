// Subagents a session started whose run failed (Session.stats.failedSubagents), as the session
// that started them saw it: the subagent's end said it failed (subagent.end ok false), or the
// Agent or Task call that started it failed for real. A Claude Code transcript writes no failure
// on the subagent's own end, so the call's error result is what tells: a subagent that crashed on
// a TypeError hands back an error, and the parent goes on. A subagent that was stopped (an
// interrupt, a cancel, a declined call) did not fail: its end's status or text says so. `coding.sh work` reads the stat
// (core/work.ts), so a fan-out whose subagent crashed needs the person, not "done".
import type { AgentEvent, FailedSubagent } from "../schema/index.ts";
import { classifyToolFailure, isStopStatus, type FailureClass } from "./failures.ts";
import { SPAWN_TOOL } from "./unapproved.ts";

/** Session.stats.failedSubagents keeps at most this many, the latest. */
export const FAILED_SUBAGENTS_MAX = 20;
const DESCRIPTION_MAX = 120;

interface Started {
  sessionId?: string;
  description?: string;
}

/** Plain data, saved with the session's fold. */
export interface SubagentFailState {
  /** Spawn calls (SPAWN_TOOL): their tool.start event id to their toolUseId. */
  calls: Map<string, string>;
  /** Started subagents by subagentId. */
  started: Map<string, Started>;
  /** The subagent each spawn call started, by the call's toolUseId. */
  byCall: Map<string, string>;
  /** Spawn calls that failed for real, by toolUseId: when. */
  failedCalls: Map<string, number>;
  /** Subagents whose end said they failed, by subagentId: when. */
  failedEnds: Map<string, number>;
}

export const subagentFailState = (): SubagentFailState => ({ calls: new Map(), started: new Map(), byCall: new Map(), failedCalls: new Map(), failedEnds: new Map() });

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Folds the next event (in time order). `failure` is how a failed tool.end failed (core/failures.ts foldFailure). */
export function foldSubagentFailures(s: SubagentFailState, e: AgentEvent, failure?: FailureClass): void {
  const p = e.payload;
  if (e.kind === "tool.start") {
    const id = str(p.toolUseId);
    if (id && SPAWN_TOOL.test(str(p.tool) ?? "")) s.calls.set(e.id, id);
    return;
  }
  if (e.kind === "tool.end") {
    const id = str(p.toolUseId);
    // A call the user or the harness stopped is not a crash.
    if (id && p.ok === false && failure === "real" && SPAWN_TOOL.test(str(p.tool) ?? "") && !s.failedCalls.has(id)) s.failedCalls.set(id, e.ts);
    return;
  }
  const sub = str(p.subagentId) ?? e.subagentId;
  if (!sub) return;
  if (e.kind === "subagent.start") {
    const prev = s.started.get(sub) ?? {};
    const child = str(p.childSessionId) ?? prev.sessionId;
    const description = str(p.description)?.slice(0, DESCRIPTION_MAX) ?? prev.description;
    const st: Started = {};
    if (child) st.sessionId = child;
    if (description) st.description = description;
    s.started.set(sub, st);
    // The call that started it: its toolUseId, or the tool.start the event hangs off.
    const call = str(p.toolUseId) ?? (e.parentId ? s.calls.get(e.parentId) : undefined);
    if (call) s.byCall.set(call, sub);
  } else if (e.kind === "subagent.end" && p.ok === false && !s.failedEnds.has(sub) && endFailure(p) === "real") {
    s.failedEnds.set(sub, e.ts);
    if (!s.started.has(sub)) s.started.set(sub, str(p.childSessionId) ? { sessionId: str(p.childSessionId) } : {});
  }
}

/** How a subagent.end with ok false ended: interrupted when its status or its text says it was stopped, else as a tool's end with that text. */
function endFailure(p: Record<string, unknown>): FailureClass {
  const interrupted = p.interrupted === true || isStopStatus(p.status) || isStopStatus(p.stopReason);
  return classifyToolFailure("subagent", undefined, p.error ?? p.result, undefined, { interrupted }).cls;
}

/** Session.stats.failedSubagents: undefined when no subagent failed. */
export function failedSubagentsOf(s: SubagentFailState): FailedSubagent[] | undefined {
  const at = new Map(s.failedEnds);
  for (const [call, ts] of s.failedCalls) {
    const sub = s.byCall.get(call);
    if (sub !== undefined) at.set(sub, Math.min(ts, at.get(sub) ?? ts));
  }
  if (!at.size) return undefined;
  const out = [...at].map(([subagentId, ts]): FailedSubagent => {
    const st = s.started.get(subagentId);
    const f: FailedSubagent = { subagentId, at: ts };
    if (st?.sessionId) f.sessionId = st.sessionId;
    if (st?.description) f.description = st.description;
    return f;
  });
  out.sort((a, b) => a.at - b.at || (a.subagentId < b.subagentId ? -1 : 1));
  return out.slice(-FAILED_SUBAGENTS_MAX);
}
