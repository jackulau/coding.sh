// A captured session as an ATIF trajectory (Agent Trajectory Interchange
// Format, ATIF-v1.8: Harbor RFC 0001, harbor-framework/harbor
// src/harbor/models/trajectories). `coding.sh eval export --format atif` writes
// one, and `--format harbor` puts one in solution/trajectory.json.
//
// Mapping:
//   user.message          → step source "user"
//   llm.call              → step source "agent": model_name, metrics (prompt_tokens counts
//                           cached and cache-write tokens, as ATIF defines it), llm_call_count 1,
//                           message = the assistant.message with the same messageId
//   tool.start / tool.end → tool_calls and observation.results on the agent step that made them
//                           (the last model call before the tool started)
//   subagent.start        → the Agent tool call's observation gets a subagent_trajectory_ref, and
//                           the child session is embedded in subagent_trajectories (depth ≤ 3)
//   context.compact       → step source "system"
//   user.message that opens with a compaction summary (COPIED_CONTEXT) → step source "user" with
//                           is_copied_context: true (context carried over, not a turn the person typed)
//   opts.systemPrompt     → a first step with source "system" (extra.coding_sh.kind "system_prompt")
//   opts.toolDefinitions  → agent.tool_definitions
//   assistant.message with no model call (agents that don't record llm.call) → an agent step
//   llm.call of an advisor (payload.advisor, Claude Code) → no step of its own: its tokens and cost add
//                           to the executor's step (the one with its executorMessageId), llm_call_count
//                           counts it, and extra.coding_sh.advisor_calls names its model
//   opts.cut              → extra.coding_sh.cut: true on a message, tool call or result that is still a
//                           preview (its blob is gone), counted in the trajectory's extra.coding_sh.cut_fields
// Everything coding.sh knows that ATIF has no field for goes under extra.coding_sh.
// Every string of the finished trajectory, its subagents' included, goes through
// the redactor (src/core/redact.ts: opts.redactor, else the secrets rules) in one
// pass. `mode: "metadata"` drops text, tool input and output as
// capture.mode="metadata" does.
import { isoMs } from "../core/dates.ts";
import { isAdvisorCall } from "../core/models.ts";
import { createRedactor, toMetadata, type Redactor } from "../core/redact.ts";
import type { AgentEvent, Session } from "../core/types.ts";

export const ATIF_VERSION = "ATIF-v1.8";
/** Subagents nested deeper than this are referenced, not embedded. */
export const ATIF_MAX_DEPTH = 3;
const OBS_MAX = 16_000;

/**
 * The opening words of the summary an agent puts in place of the conversation
 * when it compacts its context: Claude Code's, then Codex's. A user message
 * that starts with one is context carried over, not a turn the person typed.
 */
export const COPIED_CONTEXT = /^\s*(?:This session is being continued from a previous conversation that ran out of context|Another language model started to solve this problem and produced a summary of its thinking process)/;

export interface AtifToolCall {
  tool_call_id: string;
  function_name: string;
  arguments: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

export interface AtifSubagentRef {
  trajectory_id?: string;
  session_id?: string;
  trajectory_path?: string;
  extra?: Record<string, unknown>;
}

export interface AtifObservationResult {
  source_call_id?: string;
  content?: string;
  subagent_trajectory_ref?: AtifSubagentRef[];
  extra?: Record<string, unknown>;
}

export interface AtifMetrics {
  prompt_tokens?: number;
  completion_tokens?: number;
  cached_tokens?: number;
  cost_usd?: number;
  extra?: Record<string, unknown>;
}

export interface AtifStep {
  step_id: number;
  timestamp?: string;
  source: "system" | "user" | "agent";
  model_name?: string;
  message: string;
  reasoning_content?: string;
  tool_calls?: AtifToolCall[];
  observation?: { results: AtifObservationResult[] };
  metrics?: AtifMetrics;
  llm_call_count?: number;
  /** Context carried over from before a compaction (ATIF: not for training). */
  is_copied_context?: boolean;
  extra?: Record<string, unknown>;
}

export interface AtifTrajectory {
  schema_version: typeof ATIF_VERSION;
  session_id?: string;
  trajectory_id?: string;
  agent: { name: string; version: string; model_name?: string; tool_definitions?: Record<string, unknown>[]; extra?: Record<string, unknown> };
  steps: AtifStep[];
  notes?: string;
  final_metrics?: { total_prompt_tokens?: number; total_completion_tokens?: number; total_cached_tokens?: number; total_cost_usd?: number; total_steps?: number; extra?: Record<string, unknown> };
  extra?: Record<string, unknown>;
  subagent_trajectories?: AtifTrajectory[];
}

export interface AtifOpts {
  /** "full" (default): text kept, secrets redacted. "metadata": no text, tool input or output. */
  mode?: "full" | "metadata";
  /** Child sessions by id, for subagents (Session.parent or a subagent.end childSessionId). */
  children?: ReadonlyMap<string, { session: Session; events: readonly AgentEvent[] }>;
  redactor?: Redactor;
  /** Cut each tool output at this many characters (default 16,000); Infinity keeps outputs whole. */
  obsMax?: number;
  /** The system prompt the agent ran with, as the first step (root trajectory only, full mode only). */
  systemPrompt?: string;
  /** The tools the agent was given, in OpenAI function form (root trajectory only, full mode only). */
  toolDefinitions?: Record<string, unknown>[];
  /** Event id to the payload fields still cut because the blob with their whole text is gone (wholeEventRead). */
  cut?: ReadonlyMap<string, readonly string[]>;
  /** Internal: how deep this trajectory is (root 0). */
  depth?: number;
}

const iso = (ts: number): string | undefined => isoMs(ts);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const clip = (s: string, n = OBS_MAX): string => (s.length > n ? `${s.slice(0, n)}\n[cut at ${n} chars]` : s);

/** Drops undefined values so the JSON has no null-for-missing fields. */
export function compact<T extends object>(o: T): T {
  const r = o as Record<string, unknown>;
  for (const k of Object.keys(r)) if (r[k] === undefined) delete r[k];
  return o;
}

function metricsOf(e: AgentEvent): AtifMetrics | undefined {
  const u = e.usage;
  if (!u) return undefined;
  const cached = u.cacheReadTokens ?? 0;
  const write = u.cacheWriteTokens ?? 0;
  const hasPrompt = u.inputTokens !== undefined || u.cacheReadTokens !== undefined || u.cacheWriteTokens !== undefined;
  const m = compact<AtifMetrics>({
    prompt_tokens: hasPrompt ? (u.inputTokens ?? 0) + cached + write : undefined,
    completion_tokens: u.outputTokens,
    cached_tokens: u.cacheReadTokens !== undefined ? cached : undefined,
    cost_usd: u.costUsd,
    extra: write ? { coding_sh: { cache_write_tokens: write } } : undefined,
  });
  return Object.keys(m).length ? m : undefined;
}

/** Two calls' metrics in one step: each count summed where either has it. */
function addMetrics(a: AtifMetrics | undefined, b: AtifMetrics | undefined): AtifMetrics | undefined {
  if (!a || !b) return a ?? b;
  const add = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  const writes = (m: AtifMetrics) => (m.extra?.coding_sh as { cache_write_tokens?: number } | undefined)?.cache_write_tokens;
  const write = add(writes(a), writes(b));
  return compact<AtifMetrics>({
    prompt_tokens: add(a.prompt_tokens, b.prompt_tokens),
    completion_tokens: add(a.completion_tokens, b.completion_tokens),
    cached_tokens: add(a.cached_tokens, b.cached_tokens),
    cost_usd: add(a.cost_usd, b.cost_usd),
    extra: write ? { coding_sh: { cache_write_tokens: write } } : undefined,
  });
}

function argumentsOf(input: unknown): Record<string, unknown> {
  if (isObj(input)) return input;
  if (input === undefined || input === null) return {};
  return { input };
}

/** A tool.end's result fields, the first one set is the tool's result. */
const OUTPUT_KEYS = ["output", "result", "error"] as const;

function outputOf(e: AgentEvent | undefined, max: number): string | undefined {
  if (!e) return undefined;
  const o = e.payload.output ?? e.payload.result ?? e.payload.error;
  if (o === undefined || o === null) return undefined;
  return clip(typeof o === "string" ? o : JSON.stringify(o), max);
}

/** Events in time order; ties keep their stored order. */
function ordered(events: readonly AgentEvent[]): AgentEvent[] {
  return events.map((e, i) => ({ e, i })).sort((a, b) => a.e.ts - b.e.ts || a.i - b.i).map((x) => x.e);
}

/** One session as an ATIF-v1.8 trajectory. Pure apart from reading `opts.children`. */
export function toAtif(session: Session, events: readonly AgentEvent[], opts: AtifOpts = {}): AtifTrajectory {
  const mode = opts.mode ?? "full";
  const depth = opts.depth ?? 0;
  const redactor = opts.redactor ?? createRedactor();
  let cutFields = 0;
  /** True when field `k` of `e` is still a cut preview (opts.cut); each one counts in cut_fields. */
  const isCut = (e: AgentEvent, k: string): true | undefined => {
    if (!opts.cut?.get(e.id)?.includes(k)) return undefined;
    cutFields++;
    return true;
  };
  const evs = ordered(events.filter((e) => e.sessionId === session.id)).map((e) => (mode === "metadata" ? toMetadata(e) : e));

  const ends = new Map<string, AgentEvent>();
  for (const e of evs) if (e.kind === "tool.end" && typeof e.payload.toolUseId === "string") ends.set(e.payload.toolUseId, e);
  const replies = new Map<string, AgentEvent>();
  for (const e of evs) if (e.kind === "assistant.message" && typeof e.payload.messageId === "string") replies.set(e.payload.messageId, e);
  // Agent tool calls that started a subagent: toolUseId → child session id.
  const spawned = new Map<string, { child?: string; subagentId?: string; type?: string }>();
  for (const e of evs) {
    if (e.kind !== "subagent.start" && e.kind !== "subagent.end") continue;
    const id = str(e.payload.toolUseId) ?? [...spawned.entries()].find(([, v]) => v.subagentId && v.subagentId === e.payload.subagentId)?.[0];
    if (!id) continue;
    const prev = spawned.get(id) ?? {};
    spawned.set(id, compact({ child: prev.child ?? str(e.payload.childSessionId), subagentId: prev.subagentId ?? str(e.payload.subagentId), type: prev.type ?? str(e.payload.type) }));
  }

  const steps: AtifStep[] = [];
  const full = mode !== "metadata";
  if (full && opts.systemPrompt) steps.push({ step_id: 1, source: "system", message: opts.systemPrompt, extra: { coding_sh: { kind: "system_prompt" } } });
  /** The agent step of each model call, by its messageId: where an advisor call's usage goes. */
  const callSteps = new Map<string, AtifStep>();
  const usedReplies = new Set<string>();
  let agentStep: AtifStep | undefined;
  const subs: AtifTrajectory[] = [];
  const subIds = new Set<string>();

  const newAgentStep = (e: AgentEvent, fromCall: boolean): AtifStep => {
    const step: AtifStep = compact({
      step_id: steps.length + 1,
      timestamp: iso(e.ts),
      source: "agent" as const,
      model_name: str(e.payload.responseModel) ?? str(e.payload.requestModel) ?? e.model,
      message: "",
      metrics: fromCall ? metricsOf(e) : undefined,
      llm_call_count: fromCall ? 1 : undefined,
    });
    const extra: Record<string, unknown> = { event_id: e.id };
    if (fromCall) {
      for (const k of ["provider", "stopReason", "ttftMs", "tokensPerSec", "ok", "error"] as const) if (e.payload[k] !== undefined) extra[k] = e.payload[k];
      if (e.durationMs !== undefined) extra.durationMs = e.durationMs;
      const id = str(e.payload.messageId);
      if (id) callSteps.set(id, step);
      const reply = id ? replies.get(id) : undefined;
      if (reply) {
        step.message = str(reply.payload.text) ?? "";
        if (isCut(reply, "text")) extra.cut = true;
        usedReplies.add(reply.id);
      }
    }
    step.extra = { coding_sh: extra };
    steps.push(step);
    return step;
  };

  for (const e of evs) {
    switch (e.kind) {
      case "user.message": {
        agentStep = undefined;
        const text = str(e.payload.text) ?? "";
        steps.push(compact({ step_id: steps.length + 1, timestamp: iso(e.ts), source: "user" as const, message: text, is_copied_context: COPIED_CONTEXT.test(text) || undefined, extra: { coding_sh: compact({ event_id: e.id, cut: isCut(e, "text") }) } }));
        break;
      }
      case "llm.call": {
        const exec = isAdvisorCall(e) ? callSteps.get(str(e.payload.executorMessageId) ?? "") : undefined;
        if (!exec) {
          agentStep = newAgentStep(e, true);
          break;
        }
        // An advisor call made inside the executor's response: part of that step, not a turn of its own.
        const m = metricsOf(e);
        exec.metrics = addMetrics(exec.metrics, m);
        exec.llm_call_count = (exec.llm_call_count ?? 1) + 1;
        const extra = (exec.extra ??= {}).coding_sh as Record<string, unknown>;
        ((extra.advisor_calls ??= []) as unknown[]).push(compact({ event_id: e.id, model_name: str(e.payload.responseModel) ?? e.model, metrics: m }));
        break;
      }
      case "assistant.message": {
        if (usedReplies.has(e.id)) break;
        const id = str(e.payload.messageId);
        // Its model call comes later in the stream (stamped at the call's start): the call takes it then.
        if (id && evs.some((x) => x.kind === "llm.call" && x.payload.messageId === id)) break;
        if (!agentStep || agentStep.message || agentStep.tool_calls) agentStep = newAgentStep(e, false);
        agentStep.message = str(e.payload.text) ?? "";
        if (isCut(e, "text")) (agentStep.extra!.coding_sh as Record<string, unknown>).cut = true;
        break;
      }
      case "tool.start": {
        if (e.payload.wrapper === true) break;
        const id = str(e.payload.toolUseId) ?? e.id;
        if (!agentStep) agentStep = newAgentStep(e, false);
        const end = ends.get(id);
        const call: AtifToolCall = compact({
          tool_call_id: id,
          function_name: str(e.payload.tool) ?? "tool",
          arguments: argumentsOf(e.payload.input),
          extra: compact({ coding_sh: compact({ event_id: e.id, server: e.payload.server, ok: end?.payload.ok, durationMs: (end?.payload.durationMs as number | undefined) ?? end?.durationMs, cut: isCut(e, "input") }) }),
        });
        (agentStep.tool_calls ??= []).push(call);
        const shown = end && OUTPUT_KEYS.find((k) => end.payload[k] !== undefined && end.payload[k] !== null);
        const resultCut = end && shown ? isCut(end, shown) : undefined;
        const result: AtifObservationResult = compact({ source_call_id: id, content: end ? outputOf(end, opts.obsMax ?? OBS_MAX) : undefined, extra: !end ? { coding_sh: { no_result: true } } : resultCut ? { coding_sh: { cut: true } } : undefined });
        const sp = spawned.get(id);
        if (sp?.child) {
          result.subagent_trajectory_ref = [compact({ trajectory_id: sp.child, session_id: sp.child, extra: compact({ coding_sh: compact({ subagent_id: sp.subagentId, type: sp.type }) }) })];
          const child = opts.children?.get(sp.child);
          if (child && depth + 1 <= ATIF_MAX_DEPTH && !subIds.has(sp.child)) {
            subIds.add(sp.child);
            subs.push(toAtif(child.session, child.events, { ...opts, redactor, depth: depth + 1, systemPrompt: undefined, toolDefinitions: undefined }));
          }
        }
        (agentStep.observation ??= { results: [] }).results.push(result);
        break;
      }
      case "context.compact": {
        agentStep = undefined;
        const before = e.payload.tokensBefore;
        steps.push(compact({
          step_id: steps.length + 1,
          timestamp: iso(e.ts),
          source: "system" as const,
          message: `Context compacted (${str(e.payload.trigger) ?? "auto"}${typeof before === "number" ? `, ${before} tokens before` : ""})`,
          extra: { coding_sh: compact({ event_id: e.id, kind: "context.compact", trigger: e.payload.trigger, tokensBefore: before, tokensAfter: e.payload.tokensAfter }) },
        }));
        break;
      }
      default:
        break;
    }
  }
  if (!steps.length) steps.push({ step_id: 1, source: "system", message: "The session recorded no messages or model calls", extra: { coding_sh: { empty: true } } });

  // Totals over this trajectory's steps, plus every embedded subagent's cost.
  const sum = (f: (m: AtifMetrics) => number | undefined): number | undefined => {
    let any = false;
    let t = 0;
    for (const s of steps) {
      const v = s.metrics ? f(s.metrics) : undefined;
      if (v !== undefined) {
        any = true;
        t += v;
      }
    }
    return any ? t : undefined;
  };
  const ownCost = sum((m) => m.cost_usd) ?? session.stats.usage?.costUsd;
  const subCost = subs.reduce((t, s) => t + (s.final_metrics?.total_cost_usd ?? 0), 0);
  const cost = ownCost !== undefined || subCost ? (ownCost ?? 0) + subCost : undefined;
  const models = [...new Set(steps.map((s) => s.model_name).filter((m): m is string => !!m))];
  const out = compact<AtifTrajectory>({
    schema_version: ATIF_VERSION,
    session_id: session.id,
    trajectory_id: session.id,
    agent: compact({
      name: session.agent,
      version: session.agentVersion ?? evs.find((e) => e.agentVersion)?.agentVersion ?? "unknown",
      model_name: session.model ?? models[0],
      tool_definitions: full && opts.toolDefinitions?.length ? opts.toolDefinitions : undefined,
    }),
    steps,
    final_metrics: compact({
      total_prompt_tokens: sum((m) => m.prompt_tokens),
      total_completion_tokens: sum((m) => m.completion_tokens),
      total_cached_tokens: sum((m) => m.cached_tokens),
      total_cost_usd: cost,
      total_steps: steps.length,
    }),
    extra: {
      coding_sh: compact({
        session_id: session.id,
        agent: session.agent,
        provider: session.provider,
        started_at: iso(session.startedAt),
        ended_at: session.endedAt !== undefined ? iso(session.endedAt) : undefined,
        flags: session.flags,
        repo: session.repo && mode !== "metadata" ? compact({ root: session.repo.root, head: session.repo.head, snapshot: session.repo.snapshot, branch: session.repo.branch }) : undefined,
        end_snapshot: session.endSnapshot,
        parent_session_id: session.parent?.sessionId,
        cut_fields: cutFields || undefined,
        stats: compact({ turns: session.stats.turns, tool_calls: session.stats.toolCalls, tool_errors: session.stats.toolErrors, files_changed: session.stats.filesChanged, tests_passed: session.stats.testsPassed, tests_failed: session.stats.testsFailed }),
        mode,
      }),
    },
    subagent_trajectories: subs.length ? subs : undefined,
  });
  // One pass over everything written, the subagents' trajectories with the root's.
  return depth === 0 ? redactor.value(out) : out;
}

/** Load a session, its events and its subagents (to ATIF_MAX_DEPTH) from the store, then convert. */
export async function atifFromStore(
  index: { getSession(id: string): Promise<Session | undefined>; listEvents(sessionId: string): Promise<AgentEvent[]> },
  sessionId: string,
  opts: Omit<AtifOpts, "children" | "depth"> = {},
): Promise<AtifTrajectory> {
  const session = await index.getSession(sessionId);
  if (!session) throw new Error(`session not found: ${sessionId}`);
  const events = await index.listEvents(sessionId);
  const children = new Map<string, { session: Session; events: AgentEvent[] }>();
  const walk = async (evs: readonly AgentEvent[], depth: number): Promise<void> => {
    if (depth > ATIF_MAX_DEPTH) return;
    for (const e of evs) {
      const child = (e.kind === "subagent.start" || e.kind === "subagent.end") && typeof e.payload.childSessionId === "string" ? e.payload.childSessionId : undefined;
      if (!child || children.has(child)) continue;
      const s = await index.getSession(child);
      if (!s) continue;
      const ce = await index.listEvents(child);
      children.set(child, { session: s, events: ce });
      await walk(ce, depth + 1);
    }
  };
  await walk(events, 1);
  return toAtif(session, events, { ...opts, children });
}
