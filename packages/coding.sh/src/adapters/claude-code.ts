// Claude Code adapter (tier A): settings.json hooks, transcript backfill,
// `claude -p --output-format stream-json` headless runs, CLAUDE_CONFIG_DIR
// isolation. See docs/ADAPTERS.md.
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { paths, userHome } from "../core/paths.ts";
import { durationBefore } from "../core/dates.ts";
import type { Adapter, AgentRunOutput, BackfillOpts, HarnessBundle, InstallOpts, NormalizeContext, RunSpec, SpoolLine } from "../core/types.ts";
import type { AgentEvent, Usage } from "../schema/index.ts";
import {
  ClaudeTranscriptConverter,
  Emitter,
  cursorView,
  anthropicUsage,
  arr,
  applyChanges,
  applyHookInstall,
  applyHookUninstall,
  blobList,
  childSessionId,
  clipText,
  clipValue,
  copyIfExists,
  detectAgent,
  emitDerived,
  hasFlag,
  hasOurHooks,
  INTERRUPT_PROMPT,
  isObj,
  isolatedHome,
  lineRaw,
  mcpServer,
  parentLink,
  num,
  obj,
  outputText,
  planNestedInstall,
  planNestedUninstall,
  promptText,
  readHead,
  readJsonl,
  readJsonlTail,
  splitLines,
  runEnv,
  runHeadless,
  str,
  toMs,
  typedText,
  walkFiles,
  which,
  firingKey,
  type HookEventSpec,
  mcpInstaller,
} from "./_shared/index.ts";
import { isWrapperLine, normalizeWrapperLine } from "./more/wrapper.ts";
import { pluginDirIn } from "../runner/plugins.ts";
import { pluginHookCommands } from "./_shared/claude-plugins.ts";

export const CLAUDE_AGENT = "claude-code";

/** Hook events we register. Tool events use matcher "*"; Task matchers are dead upstream (use Agent). */
export const CLAUDE_HOOK_EVENTS: HookEventSpec[] = [
  { event: "SessionStart", timeout: 10 },
  { event: "UserPromptSubmit", timeout: 10 },
  { event: "PreToolUse", matcher: "*", timeout: 10 },
  { event: "PostToolUse", matcher: "*", timeout: 10 },
  { event: "PostToolUseFailure", matcher: "*", timeout: 10 },
  { event: "Stop", timeout: 10 },
  { event: "StopFailure", timeout: 10 },
  { event: "SubagentStart", timeout: 10 },
  { event: "SubagentStop", timeout: 10 },
  { event: "PreCompact", timeout: 10 },
  { event: "SessionEnd", timeout: 5 },
  { event: "Notification", timeout: 10 },
];

/** $CLAUDE_CONFIG_DIR or ~/.claude. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(userHome(env), ".claude");
}

/** ~/.claude.json (or $CLAUDE_CONFIG_DIR/.claude.json): user state, including user-scope MCP servers. */
export function claudeUserJson(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(userHome(env), ".claude.json");
}

function settingsFiles(opts: { scope: "user" | "project"; projectDir?: string }, env = process.env): string[] {
  if (opts.scope === "user") return [join(claudeConfigDir(env), "settings.json")];
  if (!opts.projectDir) throw new Error("claude-code: project scope needs projectDir");
  // settings.local.json is git-ignored by Claude Code, so teammates without coding.sh are unaffected.
  return [join(opts.projectDir, ".claude", "settings.local.json"), join(opts.projectDir, ".claude", "settings.json")];
}

/**
 * Cursor (and Codex, which also reads Claude settings files) can execute Claude
 * Code hooks from .claude/settings.json ("third-party hooks"). Those payloads
 * carry the host agent's fields (Cursor: cursor_version/workspace_roots/
 * conversation_id; Codex: turn_id, which Claude Code never sends); that agent's
 * own adapter captures the same events natively, so drop them here.
 */
export function isForeignClaudePayload(raw: Record<string, unknown>): boolean {
  return raw.cursor_version !== undefined || (raw.conversation_id !== undefined && raw.generation_id !== undefined) || Array.isArray(raw.workspace_roots) || typeof raw.turn_id === "string";
}

// ---------------------------------------------------------------- normalize

const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;
const FLUSH_SLACK_MS = 2_000;

/**
 * Transcript window for a Stop at `untilTs`: the turn it ended, from the last
 * real prompt at or before untilTs up to untilTs (+slack, transcripts are
 * flushed around Stop). A prompt after untilTs opens the next turn and ends
 * the window: an ingest that runs once a `--resume` has started, or a re-parse
 * with the whole transcript on disk, reads the same turn the Stop's own ingest did.
 * A turn the person stopped (Esc) fires no Stop: Claude Code writes an interrupt
 * prompt after it, and the window reads back over each such turn before its own.
 *
 * `lost`: the window can't be read as it was when the line was captured. The
 * file is gone, or it has grown and the turn starts before the tail read here.
 */
async function transcriptWindow(path: string, untilTs: number, whole = false): Promise<{ entries: unknown[]; lost: boolean }> {
  const size = (await stat(path).catch(() => undefined))?.size;
  if (size === undefined) return { entries: [], lost: true };
  const entries = (await readJsonlTail(path, TRANSCRIPT_TAIL_BYTES)).filter((e) => {
    const ts = isObj(e) ? toMs(e.timestamp, 0) : 0;
    return ts === 0 || ts <= untilTs + FLUSH_SLACK_MS;
  });
  if (whole) return { entries, lost: false };
  let start = -1;
  let end = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!isObj(e) || promptText(e) === undefined) continue;
    if (toMs(e.timestamp, 0) <= untilTs) {
      start = i;
      break;
    }
    end = i;
  }
  let lost = start < 0 && size > TRANSCRIPT_TAIL_BYTES;
  start = Math.max(start, 0);
  let prev = promptBefore(entries, start);
  while (isInterrupt(entries[start]) || (prev >= 0 && isInterrupt(entries[prev]))) {
    if (prev < 0) {
      // The stopped turn starts before the tail read here.
      lost ||= size > TRANSCRIPT_TAIL_BYTES;
      start = 0;
      break;
    }
    start = prev;
    prev = promptBefore(entries, start);
  }
  // Hook output written before the prompt (SessionStart's, on the first turn or
  // after a compaction) reaches no Stop window otherwise: since the previous prompt.
  const hooks = entries.slice(Math.max(prev, 0), start).filter((e) => isObj(e) && e.type === "attachment" && /^hook_/.test(str(obj(e.attachment).type) ?? ""));
  return { entries: [...hooks, ...entries.slice(start, end)], lost };
}

/** Index of the last prompt entry before `i`, or -1. */
function promptBefore(entries: unknown[], i: number): number {
  let j = i - 1;
  while (j >= 0 && !(isObj(entries[j]) && promptText(entries[j] as Record<string, unknown>) !== undefined)) j--;
  return j;
}

/** The prompt Claude Code writes after a turn the person stopped. */
function isInterrupt(e: unknown): boolean {
  return isObj(e) && INTERRUPT_PROMPT.test(promptText(e) ?? "");
}

/**
 * How far before its UserPromptSubmit line a prompt's transcript entry may be stamped (Claude Code 2.1.319
 * stamped it 85 to 98 ms before the hook ran), and how far after. Narrow before: the same prompt sent
 * again seconds later must not take the first one's time while its own entry is not yet written.
 */
const PROMPT_ENTRY_BEFORE_MS = 2_000;
const PROMPT_ENTRY_AFTER_MS = 10_000;
/** A transcript line that can hold a prompt: a user entry. Checked before parsing; typedText leaves out tool results. */
const USER_LINE = /"type"\s*:\s*"user"/;
const foldSpace = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The prompt entries in the last TRANSCRIPT_TAIL_BYTES of a transcript, read at one size and mtime. */
interface PromptIndex {
  size: number;
  mtimeMs: number;
  /** Each entry's time, by its whitespace-folded typed text. */
  times: Map<string, number[]>;
  /** The time on the first full line read that has one, whatever its type: where the tail starts. Infinity for none. */
  first: number;
  /** The tail read is the whole file. */
  whole: boolean;
}

/** Indexes by transcript path, the one used last at the end: the prompt lines of one ingest read each transcript once. */
const promptIndexes = new Map<string, PromptIndex>();
const PROMPT_INDEXES_KEPT = 16;

/** For tests: forget the transcripts read. */
export function resetPromptIndexes(): void {
  promptIndexes.clear();
}

async function promptIndex(path: string): Promise<PromptIndex> {
  const st = await stat(path);
  let index = promptIndexes.get(path);
  if (index?.size !== st.size || index.mtimeMs !== st.mtimeMs) index = await readPromptIndex(path);
  promptIndexes.delete(path);
  promptIndexes.set(path, index);
  if (promptIndexes.size > PROMPT_INDEXES_KEPT) promptIndexes.delete(promptIndexes.keys().next().value!);
  return index;
}

async function readPromptIndex(path: string): Promise<PromptIndex> {
  const fh = await open(path, "r");
  let text: string;
  let st: { size: number; mtimeMs: number };
  let whole: boolean;
  try {
    st = await fh.stat();
    const from = Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(st.size - from);
    const { bytesRead } = await fh.read(buf, 0, buf.length, from);
    text = buf.subarray(0, bytesRead).toString("utf8");
    if (from > 0) text = text.slice(text.indexOf("\n") + 1); // the first line is partial
    whole = from === 0;
  } finally {
    await fh.close();
  }
  const times = new Map<string, number[]>();
  let first = Infinity;
  for (const l of text.split("\n")) {
    const user = USER_LINE.test(l);
    if (!user && first !== Infinity) continue;
    let e: unknown;
    try {
      e = JSON.parse(l);
    } catch {
      continue;
    }
    if (!isObj(e)) continue;
    const ts = toMs(e.timestamp, 0);
    if (first === Infinity && ts > 0) first = ts;
    if (!user || e.isSidechain === true) continue;
    const typed = typedText(e);
    if (typed === undefined) continue;
    const key = foldSpace(typed);
    const list = times.get(key);
    if (list) list.push(ts);
    else times.set(key, [ts]);
  }
  return { size: st.size, mtimeMs: st.mtimeMs, times, first, whole };
}

/**
 * The time on the transcript entry of the prompt a UserPromptSubmit line
 * carries: the entry with the same typed text, the latest at or before the line
 * within PROMPT_ENTRY_BEFORE_MS, else the first after it within
 * PROMPT_ENTRY_AFTER_MS. Claude Code stamps the entry before the hook runs, but
 * may write it after. Undefined when no entry matches. `ctx.missing` hears of a
 * transcript that is gone, or that has grown past the line: no entry matches and
 * the tail read starts later than PROMPT_ENTRY_BEFORE_MS before the line.
 */
async function promptEntryTs(ctx: NormalizeContext, path: string | undefined, sessionId: string, prompt: string, at: number): Promise<number | undefined> {
  if (!path) return undefined;
  let index: PromptIndex;
  try {
    index = await promptIndex(path);
  } catch {
    ctx.missing?.(path, sessionId);
    return undefined;
  }
  let before: number | undefined;
  let after: number | undefined;
  for (const ts of index.times.get(foldSpace(prompt)) ?? []) {
    if (ts <= at - PROMPT_ENTRY_BEFORE_MS || ts > at + PROMPT_ENTRY_AFTER_MS) continue;
    if (ts <= at) before = Math.max(before ?? ts, ts);
    else after = Math.min(after ?? ts, ts);
  }
  // No entry, and the tail read starts inside the window or after it: the entry may be in the part not read.
  const reached = index.whole || index.first <= at - PROMPT_ENTRY_BEFORE_MS;
  if (before === undefined && after === undefined && !reached) ctx.missing?.(path, sessionId);
  return before ?? after;
}

/** The plugins' hook commands under the config dir a transcript lives in (<dir>/projects/<slug>/…). */
function pluginHooksFor(transcript: string): ReadonlyMap<string, string> {
  let dir = dirname(transcript);
  while (basename(dir) !== "projects" && dirname(dir) !== dir) dir = dirname(dir);
  return pluginHookCommands(basename(dir) === "projects" ? dirname(dir) : dirname(dirname(transcript)));
}

async function windowEvents(ctx: NormalizeContext, path: string | undefined, untilTs: number, sessionId: string, subagentId: string | undefined, runId: string | undefined, whole: boolean): Promise<{ events: AgentEvent[]; model?: string; turnId?: string }> {
  if (!path) return { events: [] };
  let entries: unknown[];
  try {
    const w = await transcriptWindow(path, untilTs, whole);
    if (w.lost) ctx.missing?.(path, sessionId);
    entries = w.entries;
  } catch {
    return { events: [] };
  }
  // A subagent's prompt reaches no hook: its window records it (same id as the backfill's).
  const forkToolUseId = subagentId !== undefined ? forkCall(await subagentMeta(path)) : undefined;
  const conv = new ClaudeTranscriptConverter(ctx, { agent: CLAUDE_AGENT, mode: "assistant", sessionId, subagentId, runId, source: basename(path), sidechain: subagentId !== undefined, prompts: subagentId !== undefined, pluginHooks: pluginHooksFor(path), forkToolUseId });
  let i = 0;
  for (const e of entries) await conv.add(e, i++);
  return { events: await conv.finish(), model: conv.model, turnId: conv.currentTurnId };
}

/**
 * The subagent an Agent (or Task) call ran, from the parent's PostToolUse. Some
 * agents (web-fetch) fire no SubagentStart or SubagentStop, so this is the only
 * record that links them to the parent. Every event uses the key the
 * SubagentStart/Stop path uses, so a hooked agent is stored once. Returns the
 * child transcript's events; the rest go to `em`.
 */
async function subagentFromResult(ctx: NormalizeContext, em: Emitter, raw: Record<string, unknown>, line: SpoolLine, parentSid: string, toolUseId: string, ok: boolean): Promise<AgentEvent[]> {
  const res = obj(raw.tool_response);
  const agentId = str(res.agentId);
  if (!agentId) return [];
  const input = obj(raw.tool_input);
  const child = childSessionId(parentSid, agentId);
  const type = str(res.agentType) ?? str(input.subagent_type);
  const description = str(input.description);
  const tp = str(raw.transcript_path);
  const w = await windowEvents(ctx, tp && join(dirname(tp), basename(tp, ".jsonl"), "subagents", `agent-${agentId}.jsonl`), line.ts, child, agentId, line.runId, true);
  // A duration whose start falls out of the Date range is left out, as when the result gives none.
  const durationMs = durationBefore(line.ts, num(res.totalDurationMs));
  const startTs = durationMs !== undefined ? line.ts - durationMs : (w.events[0]?.ts ?? line.ts);
  const parentId = em.ctx.id(em.base.agent, parentSid, "tool.start", toolUseId);
  const childBase = { sessionId: child, subagentId: agentId, ts: startTs };
  em.emit("subagent.start", { subagentId: agentId, type, description, childSessionId: child, toolUseId }, { key: [agentId], ts: startTs, parentId });
  em.emit("session.start", { source: "subagent", description, ...parentLink(ctx, em.base.agent, parentSid, agentId, type) }, { ...childBase, key: ["start"] });
  const prompt = str(input.prompt);
  if (prompt && !w.events.some((e) => e.kind === "user.message")) {
    const t = await clipText(ctx, prompt);
    em.emit("user.message", { text: t.value, truncated: t.truncated || undefined }, { ...childBase, key: ["prompt"], blobs: blobList(t.blob) });
  }
  // A background agent returns at once ("async_launched"): it ends later, on its own SubagentStop.
  const status = str(res.status);
  if (status === "async_launched" || status === "running") return w.events;
  const r = await clipText(ctx, outputText(res.content) ?? "", 1024);
  em.emit("subagent.end", { subagentId: agentId, type, ok: ok && (status === undefined || status === "completed"), childSessionId: child, result: r.value || undefined }, { key: [agentId], parentId, durationMs, blobs: blobList(r.blob) });
  em.emit("session.end", { reason: "subagent-stop" }, { sessionId: child, subagentId: agentId, key: ["end"], model: str(res.resolvedModel) ?? w.model });
  return w.events;
}

/** The tool_use_id of the tool call started last, by agent and session, in this process. Bounded, oldest out first. */
const lastToolStarts = new Map<string, string>();
const LAST_TOOL_STARTS_KEPT = 4096;

function lastToolStart(at: string, toolUseId: string): void {
  lastToolStarts.delete(at);
  lastToolStarts.set(at, toolUseId);
  if (lastToolStarts.size > LAST_TOOL_STARTS_KEPT) lastToolStarts.delete(lastToolStarts.keys().next().value!);
}

export async function normalizeClaudeLine(line: SpoolLine, ctx: NormalizeContext, agent = CLAUDE_AGENT): Promise<AgentEvent[]> {
  // `coding.sh run --agent <id> -- …` spools its session.start/file.change/session.end under this agent id.
  if (isWrapperLine(line)) return normalizeWrapperLine(line, ctx);
  const payload = lineRaw(line); // read once: a large payload sits in a side file
  const raw = obj(payload);
  if (agent === CLAUDE_AGENT && isForeignClaudePayload(raw)) return [];
  const event = str(raw.hook_event_name) ?? line.event;
  const parentSid = str(raw.session_id) ?? `ppid-${line.ppid ?? line.pid}`;
  const subagentId = str(raw.agent_id);
  // Tool/prompt events fired inside a subagent belong to its child session.
  const inChild = subagentId !== undefined && event !== "SubagentStart" && event !== "SubagentStop";
  const sessionId = inChild ? childSessionId(parentSid, subagentId) : parentSid;
  // Hooks in two settings files whose commands differ both run: ids come from the firing, not the spool line.
  // A Notification's payload names no tool: the same permission prompt for two tool calls in a row (parallel
  // calls, approved one after the other) is one payload, often under 2 s apart. The tool call started last
  // in the session tells the two firings apart; both copies of one firing follow the same tool call.
  const at = `${agent}\0${sessionId}`;
  if (event === "PreToolUse" && str(raw.tool_use_id)) lastToolStart(at, str(raw.tool_use_id)!);
  const after = event === "Notification" ? lastToolStarts.get(at) : undefined;
  const scope: string[] = [agent, sessionId, event];
  if (after) scope.push("after", after);
  const firing = firingKey(line, ctx, payload, ...scope);
  const em = new Emitter(
    ctx,
    {
      agent,
      sessionId,
      ts: line.ts,
      cwd: str(raw.cwd) ?? line.cwd,
      model: str(raw.model) ?? str(obj(raw.model).id),
      runId: line.runId,
      subagentId: inChild ? subagentId : undefined,
    },
    ["hook", ...firing, event],
  );
  const tool = str(raw.tool_name) ?? "unknown";
  const toolUseId = str(raw.tool_use_id) ?? ctx.id(sessionId, "tool", ...firing);
  const extra: AgentEvent[] = [];

  switch (event) {
    case "SessionStart":
      // Same key as the transcript's session.start: a backfill of a hooked session adds no second start.
      // A `claude --resume` start keeps its own row: it marks where the session picked up again.
      em.emit("session.start", { source: str(raw.source), transcriptPath: str(raw.transcript_path), permissionMode: str(raw.permission_mode), entrypoint: line.entrypoint }, raw.source === "resume" ? {} : { key: ["start"] });
      break;
    case "UserPromptSubmit": {
      const prompt = str(raw.prompt) ?? "";
      const t = await clipText(ctx, prompt);
      // The turn's first model call starts at the time on the prompt's transcript entry, before this hook ran:
      // the prompt takes that time, less 1 ms so it sorts before the call.
      const entry = inChild ? undefined : await promptEntryTs(ctx, str(raw.transcript_path), sessionId, prompt, line.ts);
      const said = em.emit("user.message", { text: t.value, truncated: t.truncated || undefined }, { blobs: blobList(t.blob) });
      if (entry !== undefined) said.ts = entry - 1;
      break;
    }
    case "PreToolUse": {
      const inp = await clipValue(ctx, raw.tool_input);
      em.emit("tool.start", { tool, toolUseId, input: inp.value, server: mcpServer(tool) }, { key: [toolUseId], blobs: blobList(inp.blob) });
      break;
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      const ok = event === "PostToolUse";
      // tool_response is what the tool produced, before Claude Code persisted a large one to a file: no `cut` here (the transcript has it).
      const response = ok ? raw.tool_response : (raw.error ?? raw.tool_response);
      const text = outputText(response) ?? "";
      const o = await clipText(ctx, text);
      const durationMs = num(raw.duration_ms) ?? num(obj(raw.tool_response).durationMs);
      em.emit("tool.end", { tool, toolUseId, ok, durationMs, output: o.value, interrupted: raw.is_interrupt === true || undefined }, { key: [toolUseId], durationMs, blobs: blobList(o.blob) });
      await emitDerived(em, { tool, toolUseId, input: raw.tool_input, output: ok ? raw.tool_response : text, ok, cwd: str(raw.cwd) ?? line.cwd });
      if (!inChild && (tool === "Agent" || tool === "Task")) extra.push(...(await subagentFromResult(ctx, em, raw, line, parentSid, toolUseId, ok)));
      break;
    }
    case "Stop":
    case "StopFailure": {
      const w = await windowEvents(ctx, str(raw.transcript_path), line.ts, sessionId, undefined, line.runId, false);
      extra.push(...w.events);
      if (w.model) em.base.model ??= w.model;
      // The window can also hold turns the person stopped: only a reply in the turn that ended counts here.
      if (!w.events.some((e) => e.kind === "assistant.message" && e.turnId === w.turnId) && str(raw.last_assistant_message)) {
        const t = await clipText(ctx, raw.last_assistant_message as string);
        em.emit("assistant.message", { text: t.value, truncated: t.truncated || undefined }, { blobs: blobList(t.blob) });
      }
      if (event === "StopFailure") em.emit("error", { message: (str(raw.error) ?? str(obj(raw.error).message) ?? "stop failure").slice(0, 1000), errorType: str(raw.error_type) });
      // Keyed by the turn the transcript window ends in (the transcript keys its turn.end the
      // same way), so a backfill of this session and a Stop-hook continuation
      // (stop_hook_active) add no second end for the turn. No transcript: keyed by the firing.
      em.emit("turn.end", { ok: event === "Stop", stopHookActive: raw.stop_hook_active === true || undefined }, w.turnId ? { key: [w.turnId, "end"], turnId: w.turnId } : {});
      break;
    }
    case "SubagentStart": {
      const id = subagentId ?? toolUseId;
      const child = childSessionId(parentSid, id);
      const type = str(raw.agent_type);
      const tp = str(raw.transcript_path);
      const meta = tp && subagentId ? await subagentMeta(join(dirname(tp), basename(tp, ".jsonl"), "subagents", `agent-${subagentId}.jsonl`)) : {};
      const description = str(meta.description);
      // A subagent another subagent spawned starts in that subagent's session.
      const up = subagentParent(parentSid, meta);
      em.emit("subagent.start", { subagentId: id, type, description, childSessionId: child, spawnDepth: up.spawnDepth }, { key: [id], ...up.at });
      em.emit("session.start", { source: "subagent", description, ...parentLink(ctx, agent, up.sessionId, id, type) }, { sessionId: child, subagentId: id, key: ["start"] });
      break;
    }
    case "SubagentStop": {
      const id = subagentId ?? toolUseId;
      const child = childSessionId(parentSid, id);
      const agentPath = str(raw.agent_transcript_path);
      const up = subagentParent(parentSid, agentPath ? await subagentMeta(agentPath) : {});
      const w = await windowEvents(ctx, agentPath, line.ts, child, id, line.runId, true);
      // Claude Code's internal forks (the compaction summarizer, prompt suggestions) fire a
      // SubagentStop with no agent type, no SubagentStart and no transcript on disk: no session.
      if (!str(raw.agent_type) && !w.events.length) return [];
      extra.push(...w.events);
      const r = str(raw.last_assistant_message) ? await clipText(ctx, raw.last_assistant_message as string, 1024) : undefined;
      em.emit("subagent.end", { subagentId: id, type: str(raw.agent_type), ok: true, childSessionId: child, result: r?.value }, { key: [id], blobs: blobList(r?.blob), ...up.at });
      em.emit("session.end", { reason: "subagent-stop" }, { sessionId: child, subagentId: id, key: ["end"], model: w.model });
      break;
    }
    case "PreCompact":
      em.emit("context.compact", { trigger: str(raw.trigger) ?? "auto", customInstructions: str(raw.custom_instructions) ? true : undefined });
      break;
    case "SessionEnd":
      em.emit("session.end", { reason: str(raw.reason) });
      break;
    case "Notification":
      em.emit("notification", { text: str(raw.message)?.slice(0, 1000), type: str(raw.notification_type) });
      break;
    default:
      em.emit("notification", { hookEvent: event });
  }
  await em.attachRaw(payload);
  return [...em.events, ...extra];
}

// ---------------------------------------------------------------- backfill

/** Subagent transcripts: <sid>/subagents/agent-<id>.jsonl, and Workflow-tool agents at <sid>/subagents/workflows/<wf>/agent-<id>.jsonl. */
const SUBAGENT_FILE = /[\\/]([^\\/]+)[\\/]subagents[\\/](?:workflows[\\/]([^\\/]+)[\\/])?agent-([^\\/]+)\.jsonl$/;

/**
 * The session that wrote a subagent transcript: the `sessionId` of its first
 * entry that has one (read from the first 64 KB). Claude Code copies subagent
 * transcripts into other session dirs (a fork, a workflow run resumed with
 * `resumeFromRunId`, a symlinked run dir) and the copies keep the writer's
 * `sessionId`. A line that does not parse is skipped, as the converter skips
 * it, unless it runs past those 64 KB.
 */
export async function subagentOwner(path: string): Promise<string | undefined> {
  const head = await readHead(path, 64 * 1024);
  const lines = head?.text.split("\n") ?? [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // A line longer than the head (a first entry over 64 KB): its sessionId key comes before the message.
      if (head?.more && i === lines.length - 1) return /"sessionId":"([^"\\]+)"/.exec(line)?.[1];
      continue; // cut short or corrupt
    }
    const sid = str(obj(entry).sessionId);
    if (sid) return sid;
  }
  return undefined;
}

/**
 * For a subagent transcript under `<slug>/<host>/subagents/`: the owner's
 * session id when the file is a copy and the owner still holds it at the same
 * place under `<slug>/<owner>/`, so it is stored once, as `<owner>:sub:<id>`.
 * Undefined for the owner's own file and for a copy whose owner is gone.
 */
export async function copiedSubagentOwner(path: string): Promise<string | undefined> {
  const sub = SUBAGENT_FILE.exec(path);
  if (!sub) return undefined;
  const host = sub[1]!;
  const owner = await subagentOwner(path);
  if (!owner || owner === host || /[\\/]|^\.\.?$/.test(owner)) return undefined;
  const rel = path.slice(sub.index + host.length + 2); // below <slug>/<host>/
  try {
    return (await stat(join(path.slice(0, sub.index), owner, rel))).isFile() ? owner : undefined;
  } catch {
    return undefined;
  }
}

/** A backfilled session whose last entry is older than this is treated as finished (gets a session.end). */
export const TRANSCRIPT_IDLE_MS = 30 * 60_000;

async function* backfillClaude(base: NormalizeContext, opts: BackfillOpts = {}, env = process.env): AsyncIterable<AgentEvent> {
  const root = join(claudeConfigDir(env), "projects");
  const since = opts.since;
  const workflows = new WorkflowIndex();
  // A failed blob write is the store's fault (bad S3 secret, DB down), not a bad
  // transcript: it must abort the backfill (reported, cursors left unset) rather
  // than silently drop the file.
  let blobError: { err: unknown } | undefined;
  const ctx: NormalizeContext = {
    ...base,
    blob: async (data) => {
      try {
        return await base.blob(data);
      } catch (err) {
        blobError ??= { err };
        throw err;
      }
    },
  };
  for await (const f of walkFiles(root, { match: (n) => n.endsWith(".jsonl") && n !== "journal.jsonl", maxDepth: 5, since })) {
    const sub = SUBAGENT_FILE.exec(f.path);
    // Main transcripts sit directly in projects/<slug>/; any other .jsonl (workflow journals, …) is not a session.
    if (!sub && relative(root, f.path).split(/[\\/]/).length !== 2) continue;
    const view = cursorView(f, TRANSCRIPT_IDLE_MS);
    if (opts.changed && !(await opts.changed(view))) continue; // unchanged since the last backfill (or since it went idle)
    // A copy of another session's subagent (fork, resumed or symlinked workflow run): the owner's file is stored instead.
    if (sub) {
      const owner = await copiedSubagentOwner(f.path);
      if (owner) {
        opts.copied?.(childSessionId(sub[1]!, sub[3]!), childSessionId(owner, sub[3]!));
        continue;
      }
    }
    let events: AgentEvent[];
    try {
      events = sub ? await convertSubagentFile(ctx, f.path, sub[1]!, sub[3]!, sub[2] ? (firstTs) => workflows.link(f.path, sub[1]!, sub[2]!, sub[3]!, firstTs) : undefined) : await convertMainFile(ctx, f.path);
    } catch {
      if (blobError) throw blobError.err;
      continue; // unreadable transcript: skip, never abort the whole backfill
    }
    if (blobError) throw blobError.err; // in case a converter swallowed it
    // A transcript written inside the window is imported whole: cutting it at `since` would leave a session
    // without its first prompt, title or start time. (walkFiles already left out files last written before `since`.)
    yield* events;
    opts.whole?.(view);
  }
}

async function convertFile(path: string, conv: ClaudeTranscriptConverter): Promise<AgentEvent[]> {
  for await (const r of readJsonl(path)) await conv.add(r.value, r.lineNo);
  return conv.finish();
}

async function convertMainFile(ctx: NormalizeContext, path: string): Promise<AgentEvent[]> {
  const sessionId = basename(path, ".jsonl");
  return convertFile(path, new ClaudeTranscriptConverter(ctx, { agent: CLAUDE_AGENT, mode: "full", sessionId, source: basename(path), endIfIdleMs: TRANSCRIPT_IDLE_MS, pluginHooks: pluginHooksFor(path) }));
}

/** How a Workflow-tool subagent ties back to its parent session. */
interface SubagentLink {
  /** The parent's Workflow tool_use id that launched (or resumed) the run. */
  toolUseId?: string;
  workflowId: string;
  /** The workflow's name: the Workflow call's input name, else its script's meta.name. */
  workflowName?: string;
  label?: string;
  phase?: string;
  /** The run's journal has this agent's result. */
  done?: boolean;
}

/** A parent transcript's Workflow calls: run id → its launches (from their results), and tool_use id → workflow name. */
interface WorkflowCalls {
  runs: Map<string, { toolUseId: string; ts: number }[]>;
  names: Map<string, string>;
}

/**
 * Workflow runs, per backfill: the parent's Workflow tool calls (their result
 * names the run's transcript dir, …/subagents/workflows/<wf>) and the run's
 * journal.jsonl (agentId → label/phase). Each file is read once.
 */
class WorkflowIndex {
  private readonly calls = new Map<string, Promise<WorkflowCalls>>();
  private readonly journals = new Map<string, Promise<Map<string, { label?: string; phase?: string; done?: boolean }>>>();

  async link(agentPath: string, parentSid: string, workflowId: string, agentId: string, firstTs: number | undefined): Promise<SubagentLink> {
    const wfDir = dirname(agentPath);
    const parentFile = join(dirname(dirname(dirname(dirname(wfDir)))), `${parentSid}.jsonl`); // <slug>/<sid>/subagents/workflows/<wf>
    if (!this.calls.has(parentFile)) this.calls.set(parentFile, scanWorkflowCalls(parentFile));
    if (!this.journals.has(wfDir)) this.journals.set(wfDir, readWorkflowJournal(join(wfDir, "journal.jsonl")));
    const scanned = await this.calls.get(parentFile)!;
    const calls = scanned.runs.get(workflowId) ?? [];
    const j = (await this.journals.get(wfDir)!).get(agentId);
    // A run can be resumed by later Workflow calls: take the last launch at or before the agent's first entry.
    const at = firstTs ?? Infinity;
    const call = calls.filter((c) => c.ts <= at + FLUSH_SLACK_MS).at(-1) ?? calls[0];
    const workflowName = call ? scanned.names.get(call.toolUseId) : undefined;
    return { workflowId, toolUseId: call?.toolUseId, workflowName, label: j?.label, phase: j?.phase, done: j?.done };
  }
}

// `[\\/]+`: the cheap filter runs on raw JSON lines, where a Windows separator is `\\`.
const WORKFLOW_DIR_RE = /subagents[\\/]+workflows[\\/]+(wf_[^\s\\/"'`]+)/;

/** `meta.name` in a workflow script's `export const meta = { name: '…' }`: a name key before any nested `{` (as workflows/sources scanMetaName). */
const META_NAME_RE = /\bmeta\s*=\s*\{[^{}]*?\bname\s*:\s*(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1/;

/** `o` without its undefined fields. */
const defined = (o: Record<string, string | undefined>): Record<string, string> => Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined));

/** The workflow a Workflow tool_use runs: its input's name, else the name in its inline script's meta block, else its scriptPath's file name without the extension. */
function workflowNameOf(input: unknown): string | undefined {
  const i = obj(input);
  const name = str(i.name)?.trim();
  if (name) return name;
  const script = str(i.script);
  const meta = script ? META_NAME_RE.exec(script)?.[2]?.trim() : undefined;
  if (meta) return meta;
  // `scriptPath: ".../coding-sh-improve-r8.js"` → `coding-sh-improve-r8`.
  const file = str(i.scriptPath)?.trim().split(/[\\/]/).filter(Boolean).pop();
  return file?.replace(/\.(?:[cm]?[jt]s)$/i, "") || undefined;
}

async function scanWorkflowCalls(parentFile: string): Promise<WorkflowCalls> {
  const out = new Map<string, { toolUseId: string; ts: number }[]>();
  const names = new Map<string, string>();
  try {
    for await (const line of readLines(parentFile)) {
      const result = line.includes("tool_result") && WORKFLOW_DIR_RE.test(line);
      if (!result && !line.includes('"Workflow"')) continue; // cheap filter before JSON.parse
      let e: Record<string, unknown>;
      try {
        e = obj(JSON.parse(line));
      } catch {
        continue;
      }
      if (e.type === "assistant") {
        for (const b of arr(obj(e.message).content)) {
          const o = obj(b);
          const id = str(o.id);
          const name = o.type === "tool_use" && o.name === "Workflow" && id ? workflowNameOf(o.input) : undefined;
          if (name) names.set(id!, name);
        }
        continue;
      }
      if (e.type !== "user" || !result) continue;
      for (const b of arr(obj(e.message).content)) {
        const id = str(obj(b).tool_use_id);
        const m = obj(b).type === "tool_result" && id ? WORKFLOW_DIR_RE.exec(outputText(obj(b).content) ?? "") : null;
        if (!m) continue;
        const list = out.get(m[1]!) ?? [];
        list.push({ toolUseId: id!, ts: toMs(e.timestamp, 0) });
        out.set(m[1]!, list);
      }
    }
  } catch {
    // parent transcript missing or unreadable: no links
  }
  return { runs: out, names };
}

async function readWorkflowJournal(path: string): Promise<Map<string, { label?: string; phase?: string; done?: boolean }>> {
  const out = new Map<string, { label?: string; phase?: string; done?: boolean }>();
  try {
    for await (const r of readJsonl(path)) {
      const o = obj(r.value);
      const id = str(o.agentId);
      if (!id) continue;
      if (o.type === "started") out.set(id, { ...out.get(id), label: str(o.label), phase: str(o.phase) });
      else if (o.type === "result") out.set(id, { ...out.get(id), done: true });
    }
  } catch {
    // no journal
  }
  return out;
}

async function* readLines(path: string): AsyncGenerator<string> {
  const input = createReadStream(path, { encoding: "utf8" });
  try {
    yield* splitLines(input);
  } finally {
    input.destroy();
  }
}

/**
 * Where a subagent's subagent.start/end go: the main session, or, for a subagent
 * another subagent spawned (meta.parentAgentId, spawnDepth 2+), that subagent's
 * child session. `at` is the emit override for that session (none for the main one).
 */
function subagentParent(mainSid: string, meta: Record<string, unknown>): { sessionId: string; at: { sessionId?: string; subagentId?: string }; spawnDepth?: number } {
  const parentAgentId = str(meta.parentAgentId);
  const depth = num(meta.spawnDepth);
  const spawnDepth = depth !== undefined && depth > 1 ? depth : undefined;
  if (!parentAgentId) return { sessionId: mainSid, at: {}, spawnDepth };
  const sessionId = childSessionId(mainSid, parentAgentId);
  return { sessionId, at: { sessionId, subagentId: parentAgentId }, spawnDepth };
}

/** The `.meta.json` sidecar of a subagent transcript (agentType, description, toolUseId, finished, parentAgentId, spawnDepth); {} when absent. */
async function subagentMeta(transcriptPath: string): Promise<Record<string, unknown>> {
  try {
    return obj(JSON.parse(await readFile(transcriptPath.replace(/\.jsonl$/, ".meta.json"), "utf8")));
  } catch {
    return {}; // older versions write no meta sidecar
  }
}

/** A fork subagent's meta (`isFork`): the parent's Agent call that started it, whose context its transcript opens with. */
const forkCall = (meta: Record<string, unknown>): string | undefined => (meta.isFork === true ? str(meta.toolUseId) : undefined);

async function convertSubagentFile(ctx: NormalizeContext, path: string, parentSid: string, agentId: string, resolveLink?: (firstTs: number | undefined) => Promise<SubagentLink>): Promise<AgentEvent[]> {
  const child = childSessionId(parentSid, agentId);
  const meta = await subagentMeta(path);
  const type = str(meta.agentType);
  const conv = new ClaudeTranscriptConverter(ctx, { agent: CLAUDE_AGENT, mode: "full", sessionId: child, subagentId: agentId, source: basename(path), sidechain: true, pluginHooks: pluginHooksFor(path), forkToolUseId: forkCall(meta) });
  for await (const r of readJsonl(path)) await conv.add(r.value, r.lineNo);
  await conv.release();
  if (!conv.out.length) return conv.finish();
  const link = resolveLink ? await resolveLink(conv.out[0]!.ts) : undefined;
  // Finished per the meta sidecar; without that flag (Workflow agents, old versions), per the run journal or an idle transcript.
  const known = typeof meta.finished === "boolean" ? meta.finished : link?.done;
  const finished = known ?? Date.now() - conv.lastEntryTs > TRANSCRIPT_IDLE_MS;
  // A running subagent's open turn ends later, with its real end.
  const events = await conv.finish(finished);
  const first = events[0]!;
  const last = events[events.length - 1]!;
  const description = str(meta.description) ?? link?.label;
  // A subagent another subagent spawned (meta.parentAgentId) hangs off that subagent's session, under its Agent call.
  const up = subagentParent(parentSid, meta);
  const start = events.find((e) => e.kind === "session.start");
  // A workflow agent names its run, the workflow, its phase and its label (core/sessions.ts parentOf); each absent when unknown.
  const workflow = link ? defined({ workflowId: link.workflowId, workflowName: link.workflowName, workflowPhase: str(meta.workflowPhase) ?? link.phase, workflowLabel: link.label }) : {};
  if (start) start.payload = { ...start.payload, source: "subagent", description, ...parentLink(ctx, CLAUDE_AGENT, up.sessionId, agentId, type), ...workflow };
  const toolUseId = link?.toolUseId ?? str(meta.toolUseId);
  const parentId = toolUseId ? ctx.id(CLAUDE_AGENT, up.sessionId, "tool.start", toolUseId) : undefined;
  const em = new Emitter(ctx, { agent: CLAUDE_AGENT, sessionId: up.sessionId, subagentId: up.at.subagentId, ts: first.ts, cwd: first.cwd, agentVersion: first.agentVersion }, ["subagent", agentId]);
  em.emit("subagent.start", { subagentId: agentId, type, description, childSessionId: child, toolUseId, spawnDepth: up.spawnDepth, workflowId: link?.workflowId, phase: str(meta.workflowPhase) ?? link?.phase }, { key: [agentId], parentId });
  if (finished) {
    const lastText = [...events].reverse().find((e) => e.kind === "assistant.message");
    em.emit("subagent.end", { subagentId: agentId, type, ok: true, childSessionId: child, result: typeof lastText?.payload.text === "string" ? (lastText.payload.text as string).slice(0, 1024) : undefined }, { key: [agentId], ts: last.ts, parentId, durationMs: last.ts - first.ts });
    // The child ends with its subagent.end (same key as the live SubagentStop's session.end, so
    // they dedupe). An end guessed from idleness is keyed by its time instead: if the
    // subagent turns out to be still running, its real end is not dropped as a duplicate.
    em.emit("session.end", { reason: known ? "subagent-stop" : "idle" }, { sessionId: child, subagentId: agentId, key: known ? ["end"] : ["idle", last.ts], ts: last.ts, cwd: last.cwd });
  }
  return [...events, ...em.events];
}

// ---------------------------------------------------------------- run

/**
 * `claude -p` argv for a run (exported for tests): a new session under a fresh
 * id, or with `resumeSessionId` that session continued (`--resume`), unless the
 * bundle's flags already pick the session.
 */
export function claudeRunArgs(spec: Pick<RunSpec, "model" | "flags" | "resumeSessionId">): { args: string[]; sessionId?: string } {
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (!hasFlag(spec.flags, "--permission-mode", "--dangerously-skip-permissions")) args.push("--permission-mode", "bypassPermissions");
  if (spec.model && !hasFlag(spec.flags, "--model")) args.push("--model", spec.model);
  let sessionId: string | undefined;
  if (!hasFlag(spec.flags, "--session-id", "--resume", "-r", "--continue", "-c")) {
    sessionId = spec.resumeSessionId ?? randomUUID();
    args.push(spec.resumeSessionId ? "--resume" : "--session-id", sessionId);
  }
  args.push(...spec.flags);
  return sessionId ? { args, sessionId } : { args };
}

export async function runClaude(spec: RunSpec): Promise<AgentRunOutput> {
  const bin = which("claude", { ...process.env, ...spec.env }) ?? "claude";
  const built = claudeRunArgs(spec);
  const args = built.args;
  let sessionId = built.sessionId;
  let usage: Usage | undefined;
  const res = await runHeadless({
    stdoutFile: spec.stdoutFile,
    bin,
    args,
    cwd: spec.cwd,
    env: runEnv(spec),
    timeoutMs: spec.timeoutMs,
    stdin: spec.instruction,
    onJson: (v) => {
      const o = obj(v);
      sessionId = str(o.session_id) ?? sessionId;
      if (o.type === "result") {
        usage = anthropicUsage(o.usage) ?? {};
        const cost = num(o.total_cost_usd);
        if (cost !== undefined) usage.costUsd = cost;
      }
    },
  });
  const out: AgentRunOutput = { ...res };
  if (sessionId) out.sessionId = sessionId;
  if (usage) out.usage = usage;
  return out;
}

// ---------------------------------------------------------------- overlay

/**
 * Isolated CLAUDE_CONFIG_DIR at <run>/home/.claude: holds the bundle's
 * "~/.claude/…" files (written by the runner) plus our hooks, so the run is
 * captured without reading or touching the user's ~/.claude. Credentials:
 * Linux/Windows keep them in .credentials.json (copied in); macOS keeps them
 * in the keychain, so isolated runs there need ANTHROPIC_API_KEY or
 * CLAUDE_CODE_OAUTH_TOKEN in the bundle/run env. The bundle's plugins were
 * written by the runner under the same isolated home; each is loaded for this
 * run only with `--plugin-dir`.
 */
export async function overlayClaude(bundle: HarnessBundle, runDir: string): Promise<{ env: Record<string, string>; flags: string[] }> {
  const home = isolatedHome(runDir);
  const configDir = join(home, ".claude");
  await applyChanges(
    [planNestedInstall({ agent: CLAUDE_AGENT, file: join(configDir, "settings.json"), hookCommand: paths().hook, events: CLAUDE_HOOK_EVENTS, marker: true })],
    { agent: CLAUDE_AGENT, dryRun: false, noBackup: true },
  );
  await copyIfExists(join(claudeConfigDir(), ".credentials.json"), join(configDir, ".credentials.json"));
  const flags = (bundle.plugins ?? []).flatMap((p) => ["--plugin-dir", pluginDirIn(home, p.name)]);
  return { env: { CLAUDE_CONFIG_DIR: configDir, DISABLE_AUTOUPDATER: "1" }, flags };
}

// ---------------------------------------------------------------- adapter

export const claudeCode: Adapter = {
  id: CLAUDE_AGENT,
  displayName: "Claude Code",
  tier: "A",
  // 2 (0.1.2): one session.end (idle end) and one compaction across hooks and backfill.
  // 3 (0.1.2): harness.loaded (nested CLAUDE.md, skills) and file.change from Bash edits.
  // 4 (0.1.2): subagent prompt and description (turn, title); no session for internal forks; hook-less subagents (web-fetch) linked from the parent's PostToolUse(Agent).
  // 5 (0.1.2): hook.context (text hooks added to the context, with its source and size).
  // 6 (0.1.2): session.start records how Claude Code was launched (entrypoint).
  // 7 (0.1.2): session.end keeps Claude Code's reported cost (cost-state) as reportedUsage.
  // 8 (0.1.2): API errors keep their HTTP status, error class, rate-limit type and retry wait.
  // 9 (0.1.2): tool.end records a tool output Claude Code persisted to a file, so the model got a preview (cut).
  // 10 (0.1.3): a model fallback (system/model_fallback, model_refusal_fallback) is a model.fallback notification.
  // 11 (0.1.5): a fork subagent (meta isFork) skips the parent's context its transcript opens with; the directive opens its turn.
  // 12 (0.1.6): one llm.call per response even when its tool results are written between its blocks (timed from the
  //    api-request record); a subagent another subagent spawned hangs off that subagent's session; a tool call that
  //    loads a skill names it (payload.skill).
  // 13 (0.1.6): a subagent transcript copied into another session (a resumed workflow run, a symlinked run dir, a fork)
  //    is stored once, under the session that wrote it.
  // 14 (0.1.6): a hook event's id comes from the firing (payload hash and a 2 s time slot), not its spool line, so
  //    a firing spooled twice is one event; a Stop line reads its own turn even when the next prompt is already in
  //    the transcript (a late ingest, a re-parse).
  // 15 (0.1.7): an llm.call whose start the lines read don't show (a window that opens mid-response, a line written
  //    out of order) has no durationMs, ttftMs or tokensPerSec; an api-request record stamped after a response's
  //    first line is left for the next call; a prompt command's call is one llm.call, in its own turn.
  // 16 (0.1.8): a shell call's test.result reads the last jest, vitest, node:test or mocha summary in its
  //    output, not the first.
  // 17 (0.1.8): a line holding a raw U+2028 or U+2029 inside a string is read whole, not split and dropped.
  // 18 (0.1.8): a Notification after a new tool call is another firing even when its payload repeats one under
  //    2 s old (the same permission prompt for two tool calls in a row).
  // 19 (0.1.8): a test.result comes only from a command that runs tests (runsTests): a command that prints a log holding a summary (tail, grep, cat, Get-Content) gives none. A workflow agent's session.start names its run (workflowId, workflowName, workflowPhase, workflowLabel); a run launched by scriptPath is named by the script's file name.
  // 20 (0.1.8): a test.result reads the summary of the runner the command names first (node --test: node's own pass and fail lines), and a pytest or cargo summary only at the start of a line, not inside an assertion message, a diff or a printed fixture. A heredoc's body and a log file's name (ci-tsc.log) run no tests. A Bash call's dirty-tree diff keeps only its own edits: no files a git checkout, switch, merge or rebase brought in, and none from a command that writes nothing or runs in another directory.
  // 21 (0.1.8): a fork's inheritedTokens skips a token count below 0 or not a finite number in the parent's Agent call, as an estimate does.
  // 22 (0.1.8): a hook prompt takes the time on its transcript entry, less 1 ms, not the time the hook ran. A Stop's window also reads the turns the person stopped since the last Stop, and keeps the prompt that records each stop ("[Request interrupted by user]"). That prompt carries the stopped turn's promptId, so it opens no turn of its own and a stopped turn ends once (one with no promptId still opens a turn).
  // 23 (0.1.8): a subagent transcript copied into another session whose first line is cut short or corrupt is still
  //    found to be a copy (its owner is read from the next entry), so it is stored once.
  // 24 (0.1.8): a user entry with the promptId of the turn it is in, other than a stop prompt (such as a skill's text
  //    with no isMeta flag), adds to that turn, which ends once: one turn.end, with the turn's own duration.
  // 25 (0.1.8): a time out of the Date range (more than 8.64e15 ms from 1970) is read as missing, also an API error's resetsAt.
  //    A subagent's totalDurationMs whose start falls out of that range is left out.
  // 26 (0.1.8): a fork's inheritedTokens skips a token count that is not a whole number from 0 to 2^53 - 1 in the parent's Agent
  //    call (a fraction, or a number too large to be exact), as an estimate does. A 5-minute or 1-hour cache-write
  //    count (cache_creation) that is not such a whole number reads as missing before the two are summed, and gives
  //    no 1-hour hint. A cache-write total (cache_creation_input_tokens) that is not one reads as missing too, so
  //    the two are summed in its place, as OTLP does.
  // 27 (0.1.9): each advisor_message iteration in a response's usage.iterations is an llm.call of its own, with the
  //    advisor's model and tokens (payload.advisor, executorMessageId), counted once per response.
  parseVersion: 27,

  detect() {
    const dir = claudeConfigDir();
    return detectAgent({
      bins: ["claude"],
      configDir: dir,
      hooked: () => hasOurHooks(CLAUDE_AGENT, join(dir, "settings.json")),
    });
  },

  async install(opts: InstallOpts) {
    const [file] = settingsFiles(opts);
    const change = planNestedInstall({ agent: CLAUDE_AGENT, file: file!, hookCommand: opts.hookCommand, events: CLAUDE_HOOK_EVENTS, marker: true });
    return applyHookInstall([change], { agent: CLAUDE_AGENT, dryRun: opts.dryRun });
  },

  async uninstall(opts) {
    const changes = settingsFiles(opts).map((f) => planNestedUninstall(CLAUDE_AGENT, f));
    return applyHookUninstall(changes, { agent: CLAUDE_AGENT, dryRun: opts.dryRun });
  },

  // User-scope MCP servers live in ~/.claude.json, the file `claude mcp add -s user` edits.
  ...mcpInstaller((env) => ({ agent: CLAUDE_AGENT, file: claudeUserJson(env), format: "json", key: "mcpServers", entry: (s) => ({ type: "stdio", command: s.command, args: s.args, env: {} }) })),

  normalize: (line, ctx) => normalizeClaudeLine(line, ctx),
  backfill: (ctx, opts) => backfillClaude(ctx, opts),
  // Zero-setup reads: until `init` installs our hooks, a read imports the
  // transcripts already on disk, so `coding.sh usage` works with no setup and
  // shows all of a user's Claude Code history. Once hooked, live hooks and the
  // spool capture, so stop re-reading all of history on every read. Imports are
  // keyed by session id, so a later `init` backfill never doubles them. No projects dir: nothing to read.
  tailWhenUnhooked: () => (existsSync(join(claudeConfigDir(), "projects")) && !hasOurHooks(CLAUDE_AGENT, join(claudeConfigDir(), "settings.json")) ? {} : false),
  run: runClaude,
  canResume: true,
  overlay: overlayClaude,

  harnessFiles() {
    return {
      project: [
        "CLAUDE.md",
        "CLAUDE.local.md",
        "**/CLAUDE.md",
        ".claude/CLAUDE.md",
        ".claude/settings.json",
        ".claude/settings.local.json",
        ".claude/agents/**",
        ".claude/commands/**",
        ".claude/skills/**",
        ".claude/hooks/**",
        ".claude/output-styles/**",
        ".claude/rules/**",
        ".mcp.json",
      ],
      user: [
        "~/.claude/CLAUDE.md",
        "~/.claude/settings.json",
        "~/.claude/agents/**",
        "~/.claude/commands/**",
        "~/.claude/skills/**",
        "~/.claude/output-styles/**",
        "~/.claude/rules/**",
        "~/.claude/hooks/**",
      ],
    };
  },
};
