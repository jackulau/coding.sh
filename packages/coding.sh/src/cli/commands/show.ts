// coding.sh show <session>: header, latency, the event timeline, and the
// subagent tree (child sessions linked by parent.sessionId). A session too
// long to list (more events than --limit) shows as phases (core/outline.ts)
// with its derails; --all lists every event, --follow tails a running one.
// --turn N lists one turn's events, numbered as the turns view and `review next` number them.
// An id that names no session but a model call (`<call id>`, `<session>#3`)
// shows that call: system prompt, tools, cache and usage (diff-calls.ts).
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "../../core/context.ts";
import { callCopies } from "../../core/call-copies.ts";
import { dateMs } from "../../core/dates.ts";
import { sessionOutline, phaseLabel, storedOutline, type Outline, type Phase } from "../../core/outline.ts";
import { apportion, costNote, TOKEN_TYPES } from "../../core/pricing.ts";
import { shortener } from "../../core/session-ref.ts";
import { changeKey, failureFlags, FLAGS, llmCallFailed } from "../../core/sessions.ts";
import { SKILL_EVENT_KINDS, SKILL_TAG_PREFIX, skillUse, type SkillUseReport } from "../../core/skills-use.ts";
import { isAgentPromptMark } from "../../core/waiting.ts";
import { pageTree, subagentsOf, type TreeNode } from "../../core/tree.ts";
import { checkpointRunsText, weightsEventText, weightsSummaryText } from "../../core/weights.ts";
import { keptOf, mapWhole, wholeText, withWholePayload } from "../../core/whole-payload.ts";
import type { AgentEvent, ScoreSource, Session } from "../../core/types.ts";
import type { CheckpointRun } from "../../experiments/checkpoints.ts";
import type { DurableStats, Usage, WaitKind } from "../../schema/index.ts";
import { positiveInt, UsageError } from "../args.ts";
import { CallRefError, loadCall, resolveCall } from "../../proxy/calls.ts";
import { autoIngest, fieldsFlag, oneLine, pickFields, resolveSession, sessionJson, withContext, notFoundWithBacklog, pendingField, readIngest } from "../common.ts";
import { cliCommand } from "../next-steps.ts";
import { ago, clean, CliError, duration, localTime, plural, tokens, usd, type Output } from "../output.ts";
import { printCall } from "./diff-calls.ts";
import type { CommandContext } from "../types.ts";
import type { BlobStore, IndexStore } from "../../core/types.ts";
import type { SessionDerail } from "../../schema/index.ts";
import type { FileDiff } from "../../core/snapshot.ts";

/** Subagent sessions `show` lists, the first in tree order (as `tree` prints them); `tree` has them all. */
const SUBAGENT_JSON_LIMIT = 50;
const SUBAGENT_TEXT_LIMIT = 500;

const countTree = (t: readonly TreeNode[]): number => t.reduce((n, x) => n + 1 + countTree(x.children), 0);

function treeJson(t: readonly TreeNode[]): unknown[] {
  return t.map((x) => ({ session: sessionJson(x.session), subagents: treeJson(x.children) }));
}

/** An event for --json without what `session` already says for every one of them: the session id, the agent and the cwd. */
function eventJson(e: AgentEvent, s: Session): Record<string, unknown> {
  const { sessionId: _id, agent, cwd, ...rest } = e;
  const out: Record<string, unknown> = rest;
  if (agent !== s.agent) out.agent = agent;
  if (cwd !== undefined && cwd !== s.cwd) out.cwd = cwd;
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

/**
 * " $0.0123" for a reported cost, " $0.0123 est" from the price table, " $0.0123 est (as <model>)"
 * from a sibling model's price, " $0.0123 est (batch+long-context)" at tier or long-context rates.
 */
function callCost(e: AgentEvent): string {
  const c = e.usage?.costUsd;
  if (c === undefined) return "";
  if (e.payload.costEstimated !== true) return ` ${usd(c)}`;
  const how = [typeof e.payload.pricedAs === "string" ? `as ${e.payload.pricedAs}` : "", typeof e.payload.priceTier === "string" ? e.payload.priceTier : ""].filter(Boolean);
  return ` ${usd(c)} est${how.length ? ` (${how.join(", ")})` : ""}`;
}

const SPLIT_LABEL = { cacheRead: "cache read", cacheWrite: "cache write", input: "in", output: "out" } as const;

/**
 * "cache read 61% $0.2512  cache write 22% $0.0907  in 4% $0.0165  out 13% $0.0539": the
 * estimate by token type, under Tokens. Labelled "Est. split" when part of the cost was
 * reported or billed, which has no split: the parts then add up to the estimate the
 * Tokens row names ("incl. $0.4123 estimated"), not to the cost.
 */
function costSplitRow(u: Usage | undefined): [string, string] | undefined {
  const by = u?.estimatedCostByTokenType;
  const est = u?.estimatedCostUsd;
  if (!by || !(est !== undefined && est > 0)) return undefined;
  const pct = apportion(by, 100);
  const partial = u.costUsd !== undefined && est < u.costUsd - 1e-9;
  return [partial ? "Est. split" : "Cost split", TOKEN_TYPES.map((k) => `${SPLIT_LABEL[k]} ${pct[k]}% ${usd(by[k])}`).join("  ")];
}

/** Short description of a tool input (command, path, pattern…). */
function toolArg(input: unknown): string {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  for (const k of ["command", "cmd", "file_path", "path", "pattern", "query", "url", "description", "prompt"]) {
    const v = o[k];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.join(" ");
  }
  return "";
}

/** The last lines of a failed tool's output, indented under its line: what went wrong, not just that it did. */
export function failedTail(output: unknown): string {
  if (typeof output !== "string") return "";
  const lines = clean(output).split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  return lines.slice(-3).map((l) => `\n${"".padStart(18)}${oneLine(l.trim(), 150)}`).join("");
}

/**
 * Failed tool calls whose stored output was cut, with the full output read back
 * from its blob: the tail shown under the line is then the real end of the
 * output, not the end of the stored preview. A blob counts only when it starts
 * with the preview, so a raw payload blob is never shown as the output.
 */
export async function withFullFailedOutputs(events: AgentEvent[], blobs: BlobStore): Promise<AgentEvent[]> {
  return Promise.all(
    events.map(async (e) => {
      const p = e.payload;
      if (e.kind !== "tool.end" || p.ok !== false || typeof p.output !== "string") return e;
      const own = str(p.outputBlob);
      if (!own && !p.truncated && keptOf(p.output) === undefined) return e;
      const refs = [...(e.blobs ?? [])].reverse();
      if (own) refs.unshift(own);
      const full = await wholeText(p.output, refs, blobs);
      return full === undefined ? e : { ...e, payload: { ...p, output: full } };
    }),
  );
}

/** Events for --json with every cut text read back whole (withWholePayload). The text view keeps its clip. */
const withWholePayloads = (events: AgentEvent[], blobs: BlobStore): Promise<AgentEvent[]> => mapWhole(events, blobs, withWholePayload);

/** "3 tool calls (1 failed)", or what the source cannot see: an SDK call outside trace() and the proxy record model calls only. */
function toolsText(s: Session): string {
  if (!s.stats.toolCalls && s.flags.includes(FLAGS.toolsUnseen)) return "tool calls not recorded (the source records model calls only)";
  return `${plural(s.stats.toolCalls, "tool call")}${s.stats.toolErrors ? ` (${s.stats.toolErrors} failed)` : ""}`;
}

/** One timeline line per event; tool.start/tool.end pairs collapse into the end line. */
function describe(e: AgentEvent, starts: Map<string, AgentEvent>): string | undefined {
  const p = e.payload;
  switch (e.kind) {
    case "user.message":
      return `user        ${oneLine(clean(str(p.text) ?? ""), 100)}`;
    case "assistant.message":
      return `assistant   ${oneLine(clean(str(p.text) ?? ""), 100)}`;
    case "tool.start": {
      const id = str(p.toolUseId);
      if (id) {
        starts.set(id, e);
        return undefined;
      }
      return `tool        ${str(p.tool) ?? "?"} ${oneLine(clean(toolArg(p.input)), 80)}`;
    }
    case "tool.end": {
      const id = str(p.toolUseId);
      const start = id ? starts.get(id) : undefined;
      const input = start?.payload.input ?? p.input;
      const status = p.ok === false ? "failed" : "ok";
      return `tool        ${str(p.tool) ?? str(start?.payload.tool) ?? "?"} ${oneLine(clean(toolArg(input)), 70)}  ${status} ${duration(e.durationMs)}${p.ok === false ? failedTail(p.output) : ""}`;
    }
    case "llm.call": {
      // Proxy calls: cache use, and the id that `show`, `diff-calls` and `exp replay` take.
      const u = e.usage;
      const proxied = e.source === "proxy" ? `${u?.cacheReadTokens || u?.cacheWriteTokens ? ` cache r${tokens(u.cacheReadTokens ?? 0)}/w${tokens(u.cacheWriteTokens ?? 0)}` : ""}  ${e.id.slice(0, 12)}` : "";
      // A failed call says so, with what the API or the client said (an SDK fetch that threw records only that).
      const failed = llmCallFailed(p) ? `  failed${typeof p.statusCode === "number" ? ` ${p.statusCode}` : ""}${str(p.error) ?? str(p.message) ? `: ${oneLine(clean(str(p.error) ?? str(p.message)!), 150)}` : ""}` : "";
      return `llm         ${e.model ?? str(p.model) ?? ""} ${duration(e.durationMs)} in ${tokens(e.usage?.inputTokens)} out ${tokens(e.usage?.outputTokens)}${callCost(e)}${proxied}${failed}`;
    }
    case "subagent.start":
      return `subagent    start ${str(p.type) ?? str(p.subagentType) ?? ""} ${oneLine(clean(str(p.description) ?? str(p.prompt) ?? ""), 70)}`;
    case "subagent.end":
      return `subagent    end ${duration(e.durationMs)}`;
    case "file.change":
      return `file        ${str(p.op) ?? "change"} ${str(p.path) ?? ""}`;
    case "test.result":
      return `tests       ${p.passed ?? "?"} passed, ${p.failed ?? "?"} failed`;
    case "error":
      return `error       ${oneLine(clean(str(p.message) ?? str(p.error) ?? ""), 100)}`;
    case "session.start":
    case "session.end":
    case "turn.end":
    case "context.compact":
    case "notification": {
      // A host's marker that an agent sent the next prompt: no line, at a time it made up.
      if (isAgentPromptMark(e)) return undefined;
      if (p.kind === "harness.loaded") return `harness     ${oneLine(clean(harnessText(p)), 90)}`;
      // A weight edit or a checkpoint: one line from core/weights.ts.
      const weights = weightsEventText(p);
      if (weights !== undefined) return `weights     ${oneLine(clean(weights), 140)}`;
      if (p.kind === "hook.context") return `hook        ${str(p.hookEvent) ?? ""} ${str(p.hookSource) ?? "unknown"} ~${tokens(typeof p.tokens === "number" ? p.tokens : undefined)} tok  ${oneLine(clean(str(p.text) ?? ""), 70)}`;
      return `${`${e.kind} `.padEnd(12)}${oneLine(clean(str(p.text) ?? str(p.message) ?? str(p.reason) ?? ""), 80)}`;
    }
    default:
      return `${`${e.kind} `.padEnd(12)}${oneLine(clean(str(p.name) ?? ""), 80)}`;
  }
}

const list = (v: unknown): string => (Array.isArray(v) ? v.filter((x) => typeof x === "string").join(", ") : "");

/** A mid-session harness load (Claude Code attachments): what reached the agent's context. */
function harnessText(p: Record<string, unknown>): string {
  switch (p.loadedBy) {
    case "nested_memory":
      return `loaded ${list(p.paths)}`;
    case "dynamic_skill":
      return `skills listed: ${list(p.skills)}${str(p.dir) ? ` (${str(p.dir)})` : ""}`;
    case "skill":
      return `skill ${list(p.skills)} loaded${list(p.sources) ? ` from ${list(p.sources)}` : ""}`;
    case "invoked_skills":
      return `skills restored: ${list(p.skills)}`;
    default:
      return `loaded ${list(p.paths) || list(p.skills)}`;
  }
}

const VIA_TEXT = { invoke: "invoked", read: "read", run: "ran" } as const;

/** "pdf (project, invoked, first, before any edit) · pdf-tools (personal, read)". */
export function skillsText(r: SkillUseReport): string {
  return r.used
    .map((u, i) => {
      const parts: string[] = [u.scope, ...u.via.map((v) => VIA_TEXT[v])];
      if (i === 0) parts.push("first");
      if (u.beforeFirstChange) parts.push("before any edit");
      return `${u.name} (${parts.join(", ")})`;
    })
    .join(" · ");
}

/** What redaction replaced in the session, by kind, with the rotate hint when a vendor token was among them. */
export function redactedRow(s: Session): [string, string] | undefined {
  const r = s.stats.redactions;
  if (!r) return undefined;
  const kinds = Object.entries(r).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");
  return ["Redacted", s.flags.includes("secret:exposed") ? `${kinds}. The agent saw these credentials: rotate them` : kinds];
}

/** Text hooks added to the context: how many, how many tokens, and whose hooks (largest first). */
export function hookContextRow(s: Session): [string, string] | undefined {
  const h = s.stats.hookContext;
  if (!h) return undefined;
  const by = Object.entries(h.bySource)
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .map(([k, v]) => `${k} ~${tokens(v.tokens)} (${v.count})`)
    .join(", ");
  return ["Hook context", `${h.count} ${h.count === 1 ? "text" : "texts"}, ~${tokens(h.tokens)} tokens: ${by}`];
}

const TRIGGER_TEXT = { fallback: "after a fallback", refusal: "after a refusal", error: "after a failed call", command: "after /model" } as const;

/** What a switch's calls cost over the model it left: "4 calls on the other model, $0.0123 extra" (or "… less"). */
export function switchCostText(sw: NonNullable<Session["stats"]["modelSwitch"]>): string | undefined {
  if (!sw.switchedCalls) return undefined;
  const calls = `${sw.switchedCalls} ${sw.switchedCalls === 1 ? "call" : "calls"} on the other model`;
  if (sw.extraUsd === undefined) return calls;
  if (sw.extraUsd === 0) return `${calls}, at the same list prices as ${sw.from}`;
  return `${calls}, ${usd(Math.abs(sw.extraUsd))} ${sw.extraUsd < 0 ? "less" : "extra"} than at ${sw.from}'s prices`;
}

/**
 * Calls per model when more than one model made them, and the first switch:
 * "claude-opus-5-5 3, claude-opus-4-8 2; switched from claude-opus-5-5 to claude-opus-4-8 at +12s after a fallback (overloaded); 2 calls on the other model, $0.0123 extra than at claude-opus-5-5's prices".
 */
export function modelsRow(s: Session): [string, string] | undefined {
  const m = s.stats.models;
  const sw = s.stats.modelSwitch;
  if (!m && !sw) return undefined;
  const parts: string[] = [];
  if (m) parts.push(Object.entries(m).map(([k, n]) => `${k} ${n}`).join(", "));
  if (sw) {
    const why = sw.trigger ? ` ${TRIGGER_TEXT[sw.trigger] ?? `after ${sw.trigger}`}${sw.reason ? ` (${sw.reason})` : ""}` : "";
    const where = sw.subagent ? " in a subagent" : "";
    parts.push(`switched from ${sw.from} to ${sw.to}${where} at +${duration(Math.max(0, sw.at - s.startedAt))}${why}${sw.count ? ` (${sw.count} switches)` : ""}`);
    const cost = switchCostText(sw);
    if (cost) parts.push(cost);
  }
  return ["Models", parts.join("; ")];
}

/** Header rows for waste: repeated read-only calls and prompt-cache breaks. */
export function wasteRows(s: Session): [string, string][] {
  const rows: [string, string][] = [];
  const w = s.stats.waste;
  if (w) rows.push(["Re-fetches", `${w.duplicateFetches} of ${w.readOnlyCalls} read-only calls repeated with the same result (~${tokens(w.duplicateFetchTokens)} tokens re-sent)`]);
  const b = s.stats.cacheBreaks;
  if (b) {
    const idle = Object.entries(b.byIdle ?? {}).map(([k, c]) => `${k} ${c!.count}`).join(", ");
    const causes = Object.entries(b.byCause)
      .sort((x, y) => y[1]!.lostTokens - x[1]!.lostTokens)
      .map(([k, c]) => `${k} ${c!.count}${k === "idle" && idle ? ` (${idle})` : ""}`)
      .join(", ");
    const cost = b.extraUsd !== undefined ? `, ${usd(b.extraUsd)} extra` : "";
    rows.push(["Cache breaks", `${b.count}: ${tokens(b.lostTokens)} prompt tokens billed again${cost} (${causes})`]);
  }
  return rows;
}

const WAIT_WORDS: Record<WaitKind, string> = { permission: "permission prompt", question: "question", plan: "plan", request: "request", turn: "turn" };

/**
 * How often and how long the session waited on the person, and on what:
 * "4 times, 23m00s, median 4m00s (1 question, 3 turns); 1 unanswered; 2 steers".
 * The median sits beside the total, which a few waits capped at 12 hours can fill.
 */
export function waitsRow(s: Session): [string, string] | undefined {
  const w = s.stats.waits;
  if (!w) return undefined;
  const kinds = Object.entries(w.byKind).map(([k, t]) => plural(t.count, WAIT_WORDS[k as WaitKind] ?? k));
  const median = w.medianMs !== undefined ? `, median ${duration(w.medianMs)}` : "";
  // A session the person only steered never waited on them.
  const parts = [w.count ? `${plural(w.count, "time")}, ${duration(w.ms)}${median} (${kinds.join(", ")})` : "never"];
  if (w.open) parts.push(`${w.open.count} unanswered`);
  if (w.capped) parts.push(`${w.capped} capped at 12h`);
  if (w.steers) parts.push(plural(w.steers, "steer"));
  return ["Waited on you", parts.join("; ")];
}

/** The Retrieval header row: reads, searches and web calls, the files read and then edited, and the calls before the first edit. */
export function retrievalRow(s: Session): [string, string] | undefined {
  const r = s.stats.retrieval;
  if (!r) return undefined;
  const parts: string[] = [];
  if (r.reads) {
    const edited = r.filesRead && r.beforeFirstEdit !== undefined ? ` (${r.editedAfterRead} later edited)` : "";
    parts.push(`${plural(r.reads, "read")}${r.filesRead ? ` of ${plural(r.filesRead, "file")}${edited}` : ""}`);
  }
  if (r.searches) parts.push(`${plural(r.searches, "search", "searches")}${r.emptySearches ? ` (${r.emptySearches} found nothing)` : ""}`);
  if (r.web) parts.push(plural(r.web, "web call"));
  if (r.beforeFirstEdit !== undefined) {
    const [one, many] = !r.searches ? ["read", "reads"] : !r.reads ? ["search", "searches"] : ["read or search", "reads and searches"];
    parts.push(r.beforeFirstEdit ? `first edit after ${plural(r.beforeFirstEdit, one, many)}` : `first edit before any ${one}`);
  }
  return ["Retrieval", parts.join(", ")];
}

/**
 * The Verify header row: checks, pass/fail counts, median latency, unverified edit streaks and
 * formal proof loop stats. Absent when the session has no checks, fewer than 3 unverified edits
 * and no proof activity.
 */
export function verifyRow(s: Session): [string, string] | undefined {
  const v = s.stats.verification;
  if (!v) return undefined;
  const relevant = v.checks > 0 || v.maxUnverifiedEdits >= 3 || (v.unverifiedTailEdits ?? 0) >= 3 || !!v.proof;
  if (!relevant) return undefined;
  const parts: string[] = [];
  if (v.checks > 0) {
    const detail: string[] = [];
    if (v.passed) detail.push(`${v.passed} passed`);
    if (v.failed) detail.push(`${v.failed} failed`);
    const med = v.medianCheckMs !== undefined ? `, median ${duration(v.medianCheckMs)}` : "";
    parts.push(`${plural(v.checks, "check")} (${detail.join(", ")}${med})`);
  }
  if (v.maxUnverifiedEdits >= 3) parts.push(`max ${plural(v.maxUnverifiedEdits, "unverified edit")}`);
  if (v.unverifiedTailEdits) parts.push(`${v.unverifiedTailEdits} unverified at end`);
  if (v.proof) {
    const p = v.proof;
    const pp: string[] = [];
    if (p.langs.length) pp.push(p.langs.join("/"));
    if (p.checks) pp.push(`${p.passed}/${p.checks} passed`);
    if (p.escapeRemaining) pp.push(`${p.escapeRemaining} escape remaining`);
    else if (p.escapeRemoved) pp.push(`${p.escapeRemoved} escape removed`);
    if (p.oscillatingChecks) pp.push(`${p.oscillatingChecks} oscillating`);
    if (p.wholeProjectChecks) pp.push(`${p.wholeProjectChecks} whole-project`);
    if (pp.length) parts.push(`proof: ${pp.join(", ")}`);
  }
  return ["Verify", parts.join("; ")];
}

/**
 * The Context header row: supervision risk level, reasons and key context-hygiene counts.
 * Absent when supervisionRisk is not set (low risk).
 */
export function contextHygieneRow(s: Session): [string, string] | undefined {
  const h = s.stats.contextHygiene;
  if (!h?.supervisionRisk) return undefined;
  const head = `${h.supervisionRisk} risk${h.riskReasons?.length ? ` (${h.riskReasons.join(", ")})` : ""}`;
  const parts: string[] = [head];
  if (h.compactions) parts.push(plural(h.compactions, "compaction"));
  if (h.postCompactionFailedRepeats) parts.push(plural(h.postCompactionFailedRepeats, "post-compaction repeat"));
  if (h.deadEndStreak) parts.push(`dead-end streak ${h.deadEndStreak}`);
  return ["Context", parts.join("; ")];
}

/** Skill use recomputed from the session's events (only the `skill:` tags are stored); undefined when it has none. */
async function sessionSkills(index: IndexStore, s: Session): Promise<SkillUseReport | undefined> {
  if (!s.flags.some((f) => f.startsWith(SKILL_TAG_PREFIX))) return undefined;
  return skillUse(await index.listEvents(s.id, { kinds: SKILL_EVENT_KINDS }), { cwd: s.cwd });
}

const RESUME_TEXT = { crash: "a crash", deploy: "a deploy", restart: "a worker restart", wait: "a wait" } as const;

/** Header rows for a durable workflow run: what ran, and where the time went. */
export function durableRows(d: DurableStats): [string, string][] {
  const steps = d.stepCount ?? d.steps.length;
  const parts = [`${steps} ${steps === 1 ? "step" : "steps"}`, `${d.retries} ${d.retries === 1 ? "retry" : "retries"}`];
  if (d.waits.length) parts.push(`${d.waits.length} ${d.waits.length === 1 ? "wait" : "waits"}`);
  if (d.replays) parts.push(`${d.replays} replayed`);
  if (d.instances > 1) parts.push(`${d.instances} processes`);
  const rows: [string, string][] = [
    ["Workflow", `${d.engine}${d.workflow ? ` ${d.workflow}` : ""} (run ${d.runId}): ${parts.join(", ")}`],
    // idleMs includes the waits; shown apart, the three parts add up to the wall time.
    ["Time", `wall ${duration(d.wallMs)}: busy ${duration(d.activeMs)}, ${d.waitMs ? `waiting ${duration(d.waitMs)}, ` : ""}idle ${duration(Math.max(0, d.idleMs - d.waitMs))}`],
  ];
  const resumes = d.resumes.filter((r) => r.reason !== "wait");
  if (resumes.length) {
    const text = resumes.map((r) => {
      const v = r.fromVersion && r.toVersion ? ` (${r.fromVersion} → ${r.toVersion})` : "";
      return `after ${RESUME_TEXT[r.reason]}${v}${r.step ? ` at ${clean(r.step)}` : ""}${r.afterMs ? `, ${duration(r.afterMs)} later` : ""}`;
    });
    rows.push(["Resumed", text.join("; ")]);
  }
  if (d.replayedCalls) rows.push(["Replayed", `${d.replayedCalls} model ${d.replayedCalls === 1 ? "call" : "calls"} re-run from history, not counted in tokens`]);
  return rows;
}

/** One line per durable step: its attempts in order, failures with their error, lost attempts. */
export function durableSteps(d: DurableStats, t0: number): string[] {
  const width = Math.min(24, Math.max(6, ...d.steps.map((s) => clean(s.name).length)));
  const rel = (t: number) => `+${duration(Math.max(0, t - t0))}`.padStart(8);
  const lines: [number, string][] = d.steps.map((s) => {
    const attempts: string[] = [];
    if (s.unreported) {
      const ms = s.unreportedMs;
      const seen = ms !== undefined && s.unreportedRanMs !== undefined ? `; seen ${duration(s.unreportedRanMs)}, then down ${duration(ms - s.unreportedRanMs)}` : "";
      const time = ms !== undefined && !seen ? ` ${duration(ms)}` : "";
      attempts.push(`${s.unreported} lost${time} (its process stopped${seen})`);
    }
    for (const a of s.attempts) {
      const what = a.replay ? "replayed" : a.ok ? "ok" : "failed";
      const err = !a.ok && a.error ? ` (${oneLine(clean(a.error), 50)})` : "";
      attempts.push(`#${a.n} ${what} ${duration(a.endedAt - a.startedAt)}${err}`);
    }
    const t = (s.attempts[0]?.startedAt ?? t0) - (s.unreportedMs ?? 0);
    return [t, `${rel(t)}  ${oneLine(clean(s.name), width).padEnd(width)}  ${s.ok ? "ok    " : "failed"}  ${attempts.join(" → ")}`];
  });
  for (const w of d.waits) {
    const status = (w.endedAt !== undefined ? "done" : "open").padEnd(6);
    lines.push([w.startedAt, `${rel(w.startedAt)}  ${"(wait)".padEnd(width)}  ${status}  ${clean(w.name ?? "wait")} ${w.endedAt !== undefined ? duration(w.endedAt - w.startedAt) : "still waiting"}`]);
  }
  return lines.sort((a, b) => a[0] - b[0]).map(([, l]) => l);
}

function printTree(out: Output, t: readonly TreeNode[], depth = 1): void {
  for (const x of t) {
    const s = x.session;
    const d = s.endedAt !== undefined ? duration(s.endedAt - s.startedAt) : "-";
    out.print(`${"  ".repeat(depth)}└ ${s.id}  ${s.parent?.type === "harness" ? `harness ${s.agent}` : (s.parent?.type ?? s.agent)}  ${d}  ${s.stats.toolCalls} tools  ${oneLine(clean(s.title ?? ""), 60)}`);
    printTree(out, x.children, depth + 1);
  }
}

export interface SnapshotChanges {
  /** Start state: the pre-agent snapshot, else HEAD at session start. */
  start: string;
  /** "head" when no pre-agent snapshot exists: the diff then also holds edits that predate the session. */
  startKind: "snapshot" | "head";
  end: string;
  files: FileDiff[];
}

/**
 * Each checkpoint of the session that an experiment ran, in the order the session recorded them, with those
 * experiments (newest first). Empty for a session with no checkpoint, which reads no experiment.
 */
async function ranIn(index: IndexStore, s: Session, env: NodeJS.ProcessEnv): Promise<CheckpointRun[]> {
  const hashes = s.stats.weightEdits?.checkpoints;
  if (!hashes?.length) return [];
  // Loaded here, so showing a session with no checkpoint loads no experiment code.
  const [{ FileEvalStore }, { checkpointRuns }] = await Promise.all([import("../../datasets/store.ts"), import("../../experiments/checkpoints.ts")]);
  return checkpointRuns(new FileEvalStore({ env, index }), hashes);
}

/**
 * What the working tree gained between the session's start state and its end
 * snapshot. Hooks only emit file.change for edit tools, so a file written by
 * Bash (or by a subagent's shell) shows up here and nowhere else.
 */
export async function snapshotChanges(s: Session, env: NodeJS.ProcessEnv): Promise<SnapshotChanges | undefined> {
  const root = s.repo?.root;
  const start = s.repo?.snapshot ?? s.repo?.head;
  if (!root || !start || !s.endSnapshot || start === s.endSnapshot) return undefined;
  try {
    const { diffSnapshots, hasShadow } = await import("../../core/snapshot.ts");
    // No shadow repo here (a store copied from another machine, or one gc removed): the end snapshot
    // is not on this machine, and show writes nothing into the store to find that out.
    if (!hasShadow(root, env)) return undefined;
    const { files } = await diffSnapshots(root, start, s.endSnapshot, env);
    return { start, startKind: s.repo?.snapshot ? "snapshot" : "head", end: s.endSnapshot, files };
  } catch {
    return undefined; // shadow repo gone or history pruned: the header just omits it
  }
}

/** "Nov 6 14:02 (3m ago)" within a day, else "Nov 6 14:02"; --json keeps the ISO timestamp. */
export function startedText(ts: number, now = Date.now()): string {
  const rel = ago(ts, { now });
  return rel.endsWith("ago") ? `${localTime(ts, now)} (${rel})` : localTime(ts, now);
}

/** The top-level fields of `show --json` (a session, or a model call), for --fields. */
const SHOW_FIELDS = ["session", "snapshot", "eventCount", "turn", "turnEventCount", "events", "phases", "days", "subagentCount", "subagents", "subagentsTruncated", "subagentsRest", "skills", "comments", "scores", "turnScores", "pending", "call", "request", "response"];

/** Sessions with more events than this show as phases unless --all or --limit is given. */
const DEFAULT_LIMIT = 200;

/**
 * One turn of a session for --turn: its number, the last turn's number, its prompt event (the
 * target of the turn's scores, as judge label and review store them), its events in time order,
 * and every event of the session.
 */
interface ShownTurn {
  n: number;
  last: number;
  promptId: string;
  events: AgentEvent[];
  ids: Set<string>;
  all: AgentEvent[];
}

/**
 * Turn `n` of the session, numbered as the turns view and `review next` number turns
 * (judge-label.ts turnRefs): its events run from its prompt up to the next turn's
 * (datasets/dataset.ts turnEvents). not_found when the session has no turn `n`, naming how
 * many it has; unsupported_store off the SQLite index, which keeps the turns view.
 */
async function sessionTurn(c: CommandContext, ctx: Context, s: Session, n: number): Promise<ShownTurn> {
  // Loaded here, so a show without --turn loads no judge or dataset code.
  const [{ turnRefs }, { turnEvents }] = await Promise.all([import("./judge-label.ts"), import("../../datasets/dataset.ts")]);
  const whole = async () => ["Show the whole session:", cliCommand(c.env, ["show", (await shortener(ctx.index))(s.id)])];
  let refs: Awaited<ReturnType<typeof turnRefs>>;
  try {
    refs = await turnRefs(ctx, [s], "show");
  } catch (e) {
    if (!(e instanceof CliError) || e.reason !== "unsupported_store") throw e;
    const { parseStoreUrl } = await import("../../store/factory.ts");
    throw new CliError(`--turn reads the turns view of the SQLite index; this store is ${parseStoreUrl(ctx.config.store.index).scheme}`, { reason: "unsupported_store", next: await whole() });
  }
  const ref = refs.find((r) => r.turn === n);
  if (!ref) {
    const nums = refs.map((r) => r.turn ?? 0);
    const has = !nums.length ? "no turn that opens with a prompt" : `${plural(nums.length, "turn")}${nums.every((t, i) => t === i + 1) ? "" : ` (numbered ${nums[0]} to ${nums.at(-1)})`}`;
    throw new CliError(`Session ${s.id} has ${has}; there is no turn ${n}`, { reason: "not_found", next: await whole(), data: { turns: nums.length } });
  }
  const all = await ctx.index.listEvents(s.id);
  const events = turnEvents(all, ref.targetId, ref.nextPromptId);
  return { n, last: refs.at(-1)!.turn ?? n, promptId: ref.targetId, events, ids: new Set(events.map((e) => e.id)), all };
}

export async function run(c: CommandContext): Promise<number> {
  const { out } = c;
  const explicitLimit = positiveInt(c.flags.limit, "limit");
  const limit = explicitLimit ?? DEFAULT_LIMIT;
  const all = c.flags.all === true;
  const fields = fieldsFlag(c, SHOW_FIELDS);
  const turnN = positiveInt(c.flags.turn, "turn");
  if (turnN !== undefined && c.flags.follow === true) throw new UsageError("--turn shows one stored turn and --follow tails a running session: pass one of them", { reason: "invalid_argument" });
  return withContext(c, async (ctx) => {
    const backlog = await autoIngest(ctx, readIngest(c));
    const ref = c.positionals[0]!;
    let s: Session;
    try {
      s = await resolveSession(ctx, ref);
    } catch (err) {
      // Not a session: maybe a model call.
      if (!(err instanceof CliError) || err.reason !== "not_found" || c.flags.follow === true || turnN !== undefined) throw notFoundWithBacklog(err, backlog);
      let call: AgentEvent | undefined;
      try {
        call = await resolveCall(ctx.index, ref);
      } catch (e) {
        // "Session X has 0 model calls; no #-1" says more than "can't find session". "Can't find" says nothing new.
        if (e instanceof CallRefError && (e.reason === "ambiguous" || !/^Can't find/.test(e.message))) {
          throw new CliError(e.message, { reason: e.reason, next: e.reason === "ambiguous" ? ["Use more of the id, or list sessions:", "coding.sh sessions"] : ["List sessions:", "coding.sh sessions"], data: e.candidates.length ? { candidates: e.candidates } : undefined });
        }
      }
      if (!call) throw notFoundWithBacklog(err, backlog);
      const loaded = await loadCall(ctx.blobs, call);
      if (out.json) {
        const doc = { call: call, request: loaded.request ?? null, response: loaded.response ?? null };
        out.data(fields ? pickFields(doc, fields) : doc);
      }
      else printCall(out, loaded, all);
      return 0;
    }
    if (c.flags.follow === true) return follow(c, ctx, s);
    const turn = turnN !== undefined ? await sessionTurn(c, ctx, s, turnN) : undefined;
    // The phase view reads the phases kept at ingest; only a session stored before they were kept needs every event.
    const phased = !turn && !all && explicitLimit === undefined && s.stats.events > limit;
    const derails = s.stats.derails ?? [];
    const stored = all ? undefined : storedOutline(s);
    const full = turn ? turn.all : all || (phased && !stored) ? await ctx.index.listEvents(s.id) : undefined;
    // --json of a phased session lists no events, so it reads none. A turn lists its first `limit` events, or all with --all.
    const events = turn ? (all ? turn.events : turn.events.slice(0, limit)) : full && !all ? full.slice(0, limit) : (full ?? (out.json && phased ? [] : await ctx.index.listEvents(s.id, { limit })));
    const outline = stored ?? (full ? sessionOutline(full, derails) : events.length >= s.stats.events ? sessionOutline(events, derails) : undefined);
    // The walk `tree` does, so the count here is the count there.
    const tree = await subagentsOf(ctx.index, s);
    const subagentCount = countTree(tree);
    const changes = await snapshotChanges(s, c.env);
    // Each path keyed as stats.filesChanged keys it (changeKey), so this count, the fold's and `work show`'s agree.
    const changed = new Set(events.filter((e) => e.kind === "file.change" && typeof e.payload.path === "string").map((e) => changeKey(e.payload.path as string, e.cwd, s.cwd)));
    // A HEAD-based diff can include edits from before the session; count it only against a real start snapshot.
    if (changes?.startKind === "snapshot") for (const f of changes.files) changed.add(changeKey(f.path, s.repo?.root, s.cwd));
    const filesChanged = Math.max(s.stats.filesChanged, changed.size);
    const skills = await sessionSkills(ctx.index, s);
    // The experiments that ran each weights file the session recorded as a checkpoint (exp run --weights with the same hash).
    const runs = await ranIn(ctx.index, s, c.env);
    const comments = await sessionComments(ctx.index, s);
    // The scores on the session, and with --turn those on the turn's prompt event.
    const scores = await sessionScores(ctx.index, s, "session", s.id);
    const turnScores = turn ? await sessionScores(ctx.index, s, "event", turn.promptId) : undefined;
    if (out.json) {
      // A phased session answers with its phases, as the text does; --all or --limit lists the events.
      const listed = turn ? events : phased ? [] : ((all ? full : events) ?? []);
      const subagents = pageTree(tree, 0, SUBAGENT_JSON_LIMIT);
      const doc: Record<string, unknown> = {
        session: sessionJson(s, { derailEvents: true, turnDurations: true }),
        snapshot: changes ?? null,
        eventCount: s.stats.events,
      };
      // With --turn: the turn shown and how many events it has (events lists the first --limit of them).
      if (turn) Object.assign(doc, { turn: turn.n, turnEventCount: turn.events.length });
      Object.assign(doc, {
        events: (await withWholePayloads(listed, ctx.blobs)).map((e) => eventJson(e, s)),
        phases: outline?.phases ?? [],
        days: outline?.days ?? [],
        subagentCount,
        subagents: treeJson(subagents.roots),
      });
      // The count alone does not say where the rest are. The command names the session by a
      // reference that opens it when pasted (core/session-ref.ts): an id can hold a space or be `latest`.
      if (subagents.next !== undefined) Object.assign(doc, { subagentsTruncated: true, subagentsRest: `coding.sh tree ${(await shortener(ctx.index))(s.id)} --json` });
      doc.skills = skills?.used ?? [];
      doc.comments = comments;
      if (scores.items.length) doc.scores = scores.items;
      if (turnScores?.items.length) doc.turnScores = turnScores.items;
      if (runs.length) doc.checkpointExperiments = runs;
      Object.assign(doc, pendingField(backlog));
      out.data(fields ? pickFields(doc, fields) : doc);
      return 0;
    }
    const lat = s.stats.latency;
    const u = s.stats.usage;
    out.print(out.style(oneLine(clean(s.title ?? s.id), 100), "bold"));
    const rows: [string, string][] = [
      ["Session", s.id],
      ["Agent", [s.agent, s.agentVersion, s.host && `via ${s.host}`, s.model].filter(Boolean).join("  ")],
      ["Repo", s.repo ? `${s.repo.root}${s.repo.branch ? ` (${s.repo.branch})` : ""}` : (s.cwd ?? "-")],
      ["Started", startedText(s.startedAt)],
      ["Duration", s.endedAt !== undefined ? duration(s.endedAt - s.startedAt) : "running or not ended"],
      ["Turns", `${s.stats.turns}, ${toolsText(s)}, ${plural(filesChanged, "file")} changed`],
    ];
    const llmErrors = s.stats.llmErrors;
    if (llmErrors?.count) rows.push(["Model errors", `${plural(llmErrors.count, "failed model call")}${llmErrors.error ? `, first: ${oneLine(clean(llmErrors.error), 150)}` : ""}`]);
    // Tags (a colon in the name) and context flags (compaction) are not failures; what is left is why `sessions --where is:flagged` listed it.
    const flags = failureFlags(s.flags);
    if (flags.length) rows.push(["Flags", flags.join(", ")]);
    if (u) rows.push(["Tokens", `in ${tokens(u.inputTokens)}  out ${tokens(u.outputTokens)}  cache ${tokens(u.cacheReadTokens)}  ${usd(u.costUsd)}${costNote(u)}`]);
    const split = costSplitRow(u);
    if (split) rows.push(split);
    if (lat) {
      const parts: string[] = [];
      if (lat.llmCalls) parts.push(`${lat.llmCalls} llm calls, p50 ${duration(lat.llmP50Ms)}, p95 ${duration(lat.llmP95Ms)}`);
      if (lat.ttftP50Ms !== undefined) parts.push(`ttft p50 ${duration(lat.ttftP50Ms)}`);
      if (lat.toolMs !== undefined) parts.push(`tools ${duration(lat.toolMs)} (p95 ${duration(lat.toolP95Ms)})`);
      if (parts.length) rows.push(["Latency", parts.join("; ")]);
    }
    const waits = waitsRow(s);
    if (waits) rows.push(waits);
    if (changes) {
      const add = changes.files.reduce((n, f) => n + f.additions, 0);
      const del = changes.files.reduce((n, f) => n + f.deletions, 0);
      const names = changes.files.map((f) => f.path);
      const list = names.length ? `: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` +${names.length - 5} more` : ""}` : "";
      const from = `${changes.startKind === "head" ? "HEAD " : ""}${changes.start.slice(0, 7)}`;
      rows.push(["Snapshot", `${from} → ${changes.end.slice(0, 7)}: ${changes.files.length} ${changes.files.length === 1 ? "file" : "files"} (+${add} -${del})${list}`]);
    }
    const models = modelsRow(s);
    if (models) rows.push(models);
    if (s.parent) rows.push(["Parent", s.parent.sessionId]);
    const d = s.stats.durable;
    if (d) rows.push(...durableRows(d));
    if (outline && outline.phases.length > 1) rows.push(["Phases", phaseCounts(outline)]);
    rows.push(...wasteRows(s));
    const retrieval = retrievalRow(s);
    if (retrieval) rows.push(retrieval);
    const verify = verifyRow(s);
    if (verify) rows.push(verify);
    const context = contextHygieneRow(s);
    if (context) rows.push(context);
    const red = redactedRow(s);
    if (red) rows.push(red);
    const hooks = hookContextRow(s);
    if (hooks) rows.push(hooks);
    if (s.stats.weightEdits) rows.push(["Weight edits", weightsSummaryText(s.stats.weightEdits)]);
    for (const x of runs) rows.push(["Experiments", oneLine(clean(checkpointRunsText(x.sha256, x.experiments)), 140)]);
    if (skills?.used.length) rows.push(["Skills", skillsText(skills)]);
    if (derails.length) rows.push(["Derails", derails.slice(0, 4).map((d) => `${d.flag} at +${duration(Math.max(0, d.ts - s.startedAt))}`).join(", ") + (derails.length > 4 ? ` +${derails.length - 4} more` : "")]);
    for (const [k, v] of rows) out.print(`  ${k.padEnd(14)}${v}`);
    out.print();
    const onSession = comments.filter((x) => x.target === "session");
    if (onSession.length) {
      out.print(out.style("Comments", "bold"));
      for (const x of onSession) printComment(out, x, 2);
      out.print();
    }
    await printScores(out, c.env, "Scores", scores, async () => `session:${(await shortener(ctx.index))(s.id)}`);
    const onSteps = comments.filter((x) => x.target !== "session");
    let unplaced = onSteps;
    if (d?.steps.length) {
      out.print(out.style("Steps", "bold"));
      for (const l of durableSteps(d, s.startedAt)) out.print(`  ${l}`);
      out.print();
    }
    if (turn) {
      out.print(out.style(`Turn ${turn.n} of ${turn.last}`, "bold"));
      if (turnScores) await printScores(out, c.env, "Scores on this turn", turnScores, async () => `event:${turn.promptId}`);
      // Comments on steps outside the turn are not about it.
      unplaced = printEvents(out, s, await withFullFailedOutputs(events, ctx.blobs), undefined, derails, onSteps.filter((x) => turn.ids.has(x.targetId)));
      if (!all && turn.events.length > limit) out.note(`Showing the first ${limit} of the turn's ${turn.events.length.toLocaleString("en-US")} events; pass --limit for more or --all for every event`);
    } else if (phased) {
      printPhases(out, s, outline!);
      out.note(`${s.stats.events.toLocaleString("en-US")} events in ${outline!.phases.length} ${outline!.phases.length === 1 ? "phase" : "phases"}; --all lists every event, --limit N the first N; --turn N shows one turn`);
    } else {
      unplaced = printEvents(out, s, await withFullFailedOutputs(events, ctx.blobs), all ? outline : undefined, derails, onSteps);
      if (!all && events.length >= limit && s.stats.events > limit) out.note(`Showing the first ${limit} events; pass --limit for more or --all for every event`);
    }
    if (unplaced.length) {
      // On steps not listed above (a phased session, or past --limit): each names its step.
      out.print();
      out.print(out.style("Comments on steps", "bold"));
      for (const x of unplaced) {
        out.print(`  ${out.style(`on ${x.target} ${x.targetId}`, "faint")}`);
        printComment(out, x, 4);
      }
    }
    if (tree.length) {
      out.print();
      out.print(out.style("Subagents", "bold"));
      printTree(out, pageTree(tree, 0, SUBAGENT_TEXT_LIMIT).roots);
      if (subagentCount > SUBAGENT_TEXT_LIMIT) out.note(`Showing the first ${SUBAGENT_TEXT_LIMIT} of ${subagentCount.toLocaleString("en-US")} subagents; coding.sh tree ${(await shortener(ctx.index))(s.id)} lists them all`);
    }
    return 0;
  }, { create: false });
}

// ---------------------------------------------------------------- long sessions

function phaseCounts(o: Outline): string {
  const n = (k: Phase["kind"]) => o.phases.filter((p) => p.kind === k).length;
  const parts = [[n("resume"), "resume"], [n("compaction"), "compaction"], [n("idle"), "idle gap"]]
    .filter(([c]) => (c as number) > 0)
    .map(([c, w]) => `${c} ${w}${c === 1 ? "" : "s"}`);
  return `${o.phases.length}${parts.length ? ` (${parts.join(", ")})` : ""}${o.days.length ? `, across ${o.days.length + 1} days` : ""}`;
}

/** "+2h38m" from the session start ("+0s" at it). */
const rel = (ms: number) => (ms < 1000 ? "+0s" : `+${duration(ms)}`);
const clock = (ts: number) => (dateMs(ts) !== undefined ? new Date(ts).toTimeString().slice(0, 5) : "-".padEnd(5));
const dayLine = (ts: number) => (dateMs(ts) !== undefined ? `── ${new Date(ts).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} ──` : undefined);
const derailLine = (s: Session, d: SessionDerail) => `⚠ ${d.flag} at +${duration(Math.max(0, d.ts - s.startedAt))}: ${d.detail}`;

/** One line per phase, day lines between them, derails under the phase they started in. */
function printPhases(out: Output, s: Session, o: Outline): void {
  out.print(out.style("Phases", "bold"));
  let day = 0;
  for (const p of o.phases) {
    while (day < o.days.length && o.days[day]!.index <= p.from) {
      const line = dayLine(o.days[day++]!.ts);
      if (line) out.print(`  ${out.style(line, "faint")}`);
    }
    const stats = [
      `${p.prompts} ${p.prompts === 1 ? "prompt" : "prompts"}`,
      `${p.toolCalls} tools${p.toolErrors ? ` (${p.toolErrors} failed)` : ""}`,
      p.filesChanged ? plural(p.filesChanged, "file") : "",
      p.tests ? (p.tests.failed ? `${p.tests.failed} tests failing` : `${p.tests.passed} tests passing`) : "",
      p.tokens ? `${tokens(p.tokens)} tok` : "",
      p.costUsd ? usd(p.costUsd) : "",
    ].filter(Boolean);
    out.print(`  ${String(p.n).padStart(3)}  ${clock(p.startTs)}  ${rel(p.startTs - s.startedAt).padStart(8)}  ${phaseLabel(p).padEnd(24)}${duration(p.endTs - p.startTs).padStart(8)}  ${stats.join(", ")}`);
    if (p.title) out.print(`  ${" ".repeat(25)}${out.style(oneLine(clean(p.title), 80), "faint")}`);
    for (const d of p.derails) out.print(`  ${" ".repeat(25)}${out.style(derailLine(s, d), "yellow")}`);
  }
}

/** A comment on a session or a step: a text score named "comment" (the viewer's comment box writes them). */
export interface ShowComment {
  id: string;
  target: string;
  targetId: string;
  text: string;
  by: string;
  ts: number;
}

/** The session's comments, oldest first; none from a store that keeps no scores. */
export async function sessionComments(index: IndexStore, s: Session): Promise<ShowComment[]> {
  if (!index.listScores) return [];
  const scores = await index.listScores({ sessionId: s.id, name: "comment" });
  return scores
    .filter((x) => typeof x.value === "string" && (x.target !== "session" || x.targetId === s.id))
    .map((x) => ({ id: x.id, target: x.target, targetId: x.targetId, text: x.value as string, by: x.by, ts: x.ts }))
    .sort((a, b) => a.ts - b.ts);
}

/** A score on the session or on a turn's prompt, as show lists it. Comments are listed apart (sessionComments). */
export interface ShowScore {
  name: string;
  value: number | boolean | string;
  source: ScoreSource;
  by: string;
  ts: number;
  /** The reason a judge or monitor gave, or a note the scorer added. */
  comment?: string;
}

/** The scores on one target, and how many scores `score list` finds on it (comments too). */
export interface ShowScores {
  items: ShowScore[];
  stored: number;
}

/** A Scores block lists this many; a note names the command that lists the rest. */
const SHOWN_SCORES = 10;
/** What `score list` lists without --limit (scores/cli.ts). */
const SCORE_LIST_LIMIT = 50;
/** A reason longer than this is cut on its line. */
const SCORE_REASON_CHARS = 300;

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The scores on the session (target session) or on one of its events (target event), comments
 * left out: by name, then source, then newest first. None from a store that keeps no scores.
 */
export async function sessionScores(index: IndexStore, s: Session, target: "session" | "event", targetId: string): Promise<ShowScores> {
  if (!index.listScores) return { items: [], stored: 0 };
  const all = await index.listScores({ sessionId: s.id, target, targetId });
  const items = all
    .filter((x) => !(x.name === "comment" && typeof x.value === "string"))
    .sort((a, b) => byText(a.name, b.name) || byText(a.source, b.source) || b.ts - a.ts || byText(b.id, a.id))
    .map((x) => {
      const shown: ShowScore = { name: x.name, value: x.value, source: x.source, by: x.by, ts: x.ts };
      if (x.comment) shown.comment = x.comment;
      return shown;
    });
  return { items, stored: all.length };
}

/**
 * A titled block, one line per score: "kind  bug  judge, 5m ago: the reason". The source and who
 * scored print once when they are the same word, as for judge and monitor scores. The first 10;
 * a note names the `score list` command for `target` that lists them all. Nothing when there are none.
 */
async function printScores(out: Output, env: NodeJS.ProcessEnv, title: string, list: ShowScores, target: () => Promise<string>): Promise<void> {
  if (!list.items.length) return;
  out.print(out.style(title, "bold"));
  const rows = list.items.slice(0, SHOWN_SCORES).map((x) => ({ x, name: clean(x.name), value: oneLine(clean(String(x.value)), 60) }));
  const nameW = Math.max(...rows.map((r) => r.name.length));
  const valueW = Math.max(...rows.map((r) => r.value.length));
  for (const { x, name, value } of rows) {
    const reason = oneLine(clean(x.comment ?? ""), SCORE_REASON_CHARS);
    const who = x.by === x.source ? x.source : `${x.source} ${clean(x.by)}`;
    out.print(`  ${name.padEnd(nameW)}  ${value.padEnd(valueW)}  ${out.style(`${who}, ${ago(x.ts)}${reason ? ":" : ""}`, "faint")}${reason ? ` ${reason}` : ""}`);
  }
  if (list.items.length > SHOWN_SCORES) {
    const args = ["score", "list", "--target", await target()];
    if (list.stored > SCORE_LIST_LIMIT) args.push("--limit", String(list.stored));
    out.note(`Showing ${SHOWN_SCORES} of ${list.items.length} scores; ${cliCommand(env, args)} lists them all`);
  }
  out.print();
}

/** "jack, 5m ago: text", the text's later lines indented under its first. */
function printComment(out: Output, x: ShowComment, indent: number): void {
  const pad = " ".repeat(indent);
  const [first = "", ...rest] = clean(x.text).split(/\r?\n/);
  out.print(`${pad}${out.style(`${clean(x.by)}, ${ago(x.ts)}:`, "faint")} ${first}`);
  for (const l of rest) out.print(`${pad}  ${l}`);
}

/**
 * The event list; with an outline (--all), phase and day lines between events and derail markers at their onset.
 * Comments print under the line of the step they target; the ones whose step has no line here are returned.
 */
function printEvents(out: Output, s: Session, events: AgentEvent[], o: Outline | undefined, derails: readonly SessionDerail[], comments: readonly ShowComment[] = []): ShowComment[] {
  const starts = new Map<string, AgentEvent>();
  const phaseAt = new Map((o?.phases ?? []).filter((p) => p.n > 1).map((p) => [p.from, p]));
  const dayAt = new Map((o?.days ?? []).map((d) => [d.index, d]));
  const derailAt = new Map<string, SessionDerail[]>();
  for (const d of derails) derailAt.set(d.eventId, [...(derailAt.get(d.eventId) ?? []), d]);
  // A model call the proxy and the agent's own capture both logged: one line, at the proxy's copy.
  const copies = callCopies(events);
  // A comment on a tool call's start shows at its end line, one on a folded copy at the proxy's line.
  const ends = new Map<string, string>();
  for (const e of events) if (e.kind === "tool.end" && typeof e.payload.toolUseId === "string") ends.set(e.payload.toolUseId, e.id);
  const lineOf = new Map<string, string>();
  for (const e of events) {
    const use = e.kind === "tool.start" ? str(e.payload.toolUseId) : undefined;
    lineOf.set(e.id, copies.folded.get(e.id) ?? (use ? ends.get(use) ?? e.id : e.id));
  }
  const notes = new Map<string, ShowComment[]>();
  for (const x of comments) {
    const at = lineOf.get(x.targetId);
    if (at !== undefined) notes.set(at, [...(notes.get(at) ?? []), x]);
  }
  const placed = new Set<ShowComment>();
  events.forEach((e, i) => {
    const day = dayAt.get(i);
    const dline = day ? dayLine(day.ts) : undefined;
    if (dline) out.print(out.style(dline, "faint"));
    const p = phaseAt.get(i);
    if (p) out.print(out.style(`── phase ${p.n}: ${phaseLabel(p)} at ${clock(p.startTs)} ──`, "faint"));
    for (const d of derailAt.get(e.id) ?? []) out.print(out.style(`${"".padStart(8)}  ${derailLine(s, d)}`, "yellow"));
    if (copies.folded.has(e.id)) return;
    e = copies.merged.get(e.id) ?? e;
    const line = describe(e, starts);
    if (line === undefined) return;
    const rel = `+${duration(Math.max(0, e.ts - s.startedAt))}`.padStart(8);
    out.print(`${rel}  ${line}`);
    for (const x of notes.get(e.id) ?? []) {
      printComment(out, x, 10);
      placed.add(x);
    }
  });
  return comments.filter((x) => !placed.has(x));
}

/** How often --follow polls for new events. */
const FOLLOW_POLL_MS = 1500;
/** Events a poll re-reads from the end, to catch rows that arrive out of order. */
const FOLLOW_WINDOW = 400;

/**
 * --follow: the last few events, then new ones as they are ingested, until the
 * session ends (a session.end and a quiet poll after it) or Ctrl-C. New derails
 * print as they are detected.
 */
async function follow(c: CommandContext, ctx: Parameters<Parameters<typeof withContext>[1]>[0], first: Session): Promise<number> {
  const { out, signal } = c;
  const id = first.id;
  let s = first;
  const seen = new Set<string>();
  const starts = new Map<string, AgentEvent>();
  const shown = new Set((s.stats.derails ?? []).map((d) => d.eventId + d.flag));
  const tail = () => ctx.index.listEvents(id, { offset: Math.max(0, s.stats.events - FOLLOW_WINDOW) });
  out.print(out.style(oneLine(clean(s.title ?? s.id), 100), "bold"));
  out.print(`  ${"Session".padEnd(14)}${s.id}`);
  out.print(`  ${"Started".padEnd(14)}${startedText(s.startedAt)}, ${s.stats.events.toLocaleString("en-US")} events so far`);
  for (const d of s.stats.derails ?? []) out.print(out.style(`  ${derailLine(s, d)}`, "yellow"));
  out.print();
  let batch = await tail();
  // Print the last 20; the rest only primes tool starts so a later end shows its input.
  for (const e of batch.slice(0, -20)) {
    seen.add(e.id);
    describe(e, starts);
  }
  let ended = false;
  for (;;) {
    const fresh = await withFullFailedOutputs(batch.filter((e) => !seen.has(e.id)), ctx.blobs);
    // One line per model call the proxy and the agent's own capture both logged:
    // the merged copy when both are new, nothing when the other was printed before.
    const copies = callCopies(batch);
    const into = new Map([...copies.folded].map(([other, proxy]) => [proxy, other]));
    const freshIds = new Set(fresh.map((e) => e.id));
    for (const e of fresh) {
      const twin = copies.folded.get(e.id) ?? into.get(e.id);
      const printed = twin !== undefined && (freshIds.has(twin) ? copies.folded.has(e.id) : seen.has(twin));
      seen.add(e.id);
      if (printed) continue;
      const shownAs = copies.merged.get(e.id) ?? e;
      const line = describe(shownAs, starts);
      if (line !== undefined) out.print(`${`+${duration(Math.max(0, shownAs.ts - s.startedAt))}`.padStart(8)}  ${line}`);
    }
    for (const d of s.stats.derails ?? []) {
      if (shown.has(d.eventId + d.flag)) continue;
      shown.add(d.eventId + d.flag);
      out.print(out.style(`${"".padStart(8)}  ${derailLine(s, d)}`, "yellow"));
    }
    // Done once a session.end has come and a poll after it brought nothing (a resume would).
    if (ended && !fresh.length) break;
    if (fresh.length) ended = fresh.at(-1)!.kind === "session.end";
    try {
      await sleep(FOLLOW_POLL_MS, undefined, { signal });
    } catch {
      break; // Ctrl-C
    }
    await autoIngest(ctx, readIngest(c));
    s = (await ctx.index.getSession(id)) ?? s;
    batch = await tail();
  }
  out.note(signal.aborted ? "Stopped following" : "Session ended");
  return 0;
}
