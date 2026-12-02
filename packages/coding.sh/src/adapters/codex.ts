// Codex CLI adapter (tier A): $CODEX_HOME/hooks.json hooks (Claude-shaped),
// rollout backfill ($CODEX_HOME/sessions/**/rollout-*.jsonl[.zst]), `codex exec --json`
// headless runs, CODEX_HOME isolation.
//
// Verified against codex-rs rust-v0.166.0 (hooks crate + generated schemas):
// - hooks.json top level allows only `description` and `hooks` (deny_unknown_fields);
//   unknown keys on groups/handlers are ignored and are not part of the trust
//   hash, so `_codingsh: true` goes on our handlers.
// - Omitted matcher = all tools. Timeouts are seconds; SessionEnd is capped at 3.
// - New or changed hooks run only once trusted (state keyed by
//   "<file>:<snake_event>:<group>:<handler>" in the user config.toml). We NEVER
//   write trust state: install/detect tell the user to approve via /hooks, and
//   eval runs pass --dangerously-bypass-hook-trust.
// - `[features] hooks` is stable and on by default; we only report it when the
//   user disabled it.
// - Stdout must stay empty (plain text becomes model context on SessionStart /
//   UserPromptSubmit / SubagentStart and fails Stop) — hook.mjs prints nothing.
// - Codex has no per-call timing in hooks (PostModelRequest carries usage but no
//   latency), so llm.call events come from the rollout at Stop time, keyed by
//   response_id so live and backfilled copies dedupe.
import { execFile } from "../core/spawn.ts";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { paths, userHome } from "../core/paths.ts";
import { tokenCount } from "../core/pricing.ts";
import { parseToml } from "../core/toml.ts";
import { dateMs } from "../core/dates.ts";
import { T3_AGENT, T3_ORIGINATOR } from "../spool/host.ts";
import type { Adapter, AgentRunOutput, BackfillOpts, FileChange, HarnessBundle, InstallOpts, NormalizeContext, RunSpec, SpoolLine } from "../core/types.ts";
import type { AgentEvent, Usage } from "../schema/index.ts";
import {
  Emitter,
  cursorView,
  addUsage,
  applyChanges,
  applyHookInstall,
  applyHookUninstall,
  arr,
  blobList,
  buildHookCommand,
  clipDiff,
  clipText,
  clipValue,
  diffHeader,
  errorClass,
  copyIfExists,
  detectAgent,
  emitDerived,
  hasFlag,
  hasOurHooks,
  installRecord,
  isObj,
  isOurEntry,
  isolatedHome,
  lineRaw,
  num,
  obj,
  outputCutOf,
  outputText,
  parentLink,
  planNestedInstall,
  planNestedUninstall,
  readJsonl,
  readJsonlHead,
  readJsonlTail,
  readTextIfExists,
  runEnv,
  runHeadless,
  shellCommandOf,
  str,
  toMs,
  unifiedDiff,
  walkFiles,
  which,
  lineKey,
  type HookEventSpec,
  mcpInstaller,
} from "./_shared/index.ts";
import { removeEmptyDirs } from "./more/_util.ts";
import { isWrapperLine, normalizeWrapperLine } from "./more/wrapper.ts";

export const CODEX_AGENT = "codex";

/** Hook events we register (no matcher = every tool). */
export const CODEX_HOOK_EVENTS: HookEventSpec[] = [
  { event: "SessionStart", timeout: 10 },
  { event: "UserPromptSubmit", timeout: 10 },
  { event: "PreToolUse", timeout: 10 },
  { event: "PostToolUse", timeout: 10 },
  { event: "PreCompact", timeout: 10 },
  { event: "SubagentStart", timeout: 10 },
  { event: "SubagentStop", timeout: 10 },
  { event: "Stop", timeout: 10 },
  { event: "SessionEnd", timeout: 3 },
];

export const TRUST_NOTE =
  "Codex runs new or changed hooks only after you trust them: start `codex`, run /hooks and approve the coding.sh entries (coding.sh never writes trust hashes; eval runs use --dangerously-bypass-hook-trust).";

/** $CODEX_HOME or ~/.codex. */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(userHome(env), ".codex");
}

function hooksFile(opts: { scope: "user" | "project"; projectDir?: string }, env = process.env): string {
  if (opts.scope === "user") return join(codexHome(env), "hooks.json");
  if (!opts.projectDir) throw new Error("codex: project scope needs projectDir");
  return join(opts.projectDir, ".codex", "hooks.json");
}

const snake = (event: string) => event.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** Events whose trust hash ignores the matcher (codex-rs hooks/src/engine/discovery.rs). */
const MATCHERLESS = new Set(["UserPromptSubmit", "Stop", "Interrupt", "PreModelRequest", "PostModelRequest"]);

function sortedJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(sortedJson).join(",")}]`;
  if (isObj(v)) {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${sortedJson(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** The trust hash Codex expects for one handler. Read-only use: we compare, never write. */
export function codexTrustHash(event: string, matcher: string | undefined, handler: Record<string, unknown>): string {
  const h: Record<string, unknown> = { type: "command", command: handler.command, timeout: num(handler.timeout) ?? 600, async: handler.async === true };
  if (str(handler.statusMessage)) h.statusMessage = handler.statusMessage;
  if (handler.additionalContextLimit !== undefined) h.additionalContextLimit = handler.additionalContextLimit;
  const id: Record<string, unknown> = { event_name: snake(event), hooks: [h] };
  if (matcher !== undefined && !MATCHERLESS.has(event)) id.matcher = matcher;
  return `sha256:${createHash("sha256").update(sortedJson(id)).digest("hex")}`;
}

/** Our handlers in a hooks.json that Codex will skip because they are not (or no longer) trusted. */
export function untrustedHooks(file: string, env = process.env): string[] {
  let cfg: Record<string, unknown>;
  try {
    cfg = obj(JSON.parse(readTextIfExists(file) ?? "{}"));
  } catch {
    return [];
  }
  let state: Record<string, unknown> = {};
  try {
    state = obj(obj(parseToml(readTextIfExists(join(codexHome(env), "config.toml")) ?? "").hooks).state);
  } catch {
    // unreadable config: everything counts as untrusted
  }
  const out: string[] = [];
  for (const [event, groups] of Object.entries(obj(cfg.hooks))) {
    arr(groups).forEach((g, gi) => {
      arr(obj(g).hooks).forEach((h, hi) => {
        if (!isOurEntry(h, CODEX_AGENT)) return;
        const s = obj(state[`${file}:${snake(event)}:${gi}:${hi}`]);
        if (s.trusted_hash !== codexTrustHash(event, str(obj(g).matcher), obj(h))) out.push(event);
      });
    });
  }
  return out;
}

function featureDisabled(env = process.env): boolean {
  try {
    const f = obj(parseToml(readTextIfExists(join(codexHome(env), "config.toml")) ?? "").features);
    return f.hooks === false || f.codex_hooks === false;
  } catch {
    return false;
  }
}

/** Where config.toml switches hooks off, for doctor: `<file>:<line>` of the `hooks = false` line, or the file when the line can't be told. */
function featureDisabledAt(env = process.env): string {
  const file = join(codexHome(env), "config.toml");
  let table = "";
  for (const [i, raw] of (readTextIfExists(file) ?? "").split("\n").entries()) {
    const line = raw.replace(/#.*$/, "").trim();
    const head = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (head) table = head[1]!;
    else if (table === "features" ? /^(codex_)?hooks\s*=\s*false\b/.test(line) : table === "" && /^features\s*(\.\s*(codex_)?hooks\s*=\s*false\b|=\s*\{[^}]*\b(codex_)?hooks\s*=\s*false\b)/.test(line)) return `${file}:${i + 1}`;
  }
  return file;
}

// ---------------------------------------------------------------- usage

/**
 * Codex usage: OpenAI-style (input includes cached reads/writes; output includes reasoning).
 * A count that is not a whole number from 0 to 2^53 - 1 (pricing.ts tokenCount) reads as
 * missing before the uncached input is worked out, so it is not subtracted: with no cached
 * count, the whole input is uncached.
 */
export function codexUsage(u: unknown): Usage | undefined {
  if (!isObj(u)) return undefined;
  const input = tokenCount(u.input_tokens);
  const cached = tokenCount(u.cached_input_tokens);
  const written = tokenCount(u.cache_write_input_tokens) ?? 0;
  const output = tokenCount(u.output_tokens);
  const out: Usage = {};
  if (input !== undefined) out.inputTokens = Math.max(0, input - (cached ?? 0) - written);
  if (cached !== undefined) out.cacheReadTokens = cached;
  if (written > 0) out.cacheWriteTokens = written;
  if (output !== undefined) out.outputTokens = output;
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------- rollout conversion

export interface RolloutOpts {
  /** "full" (backfill) or "assistant" (Stop window: assistant messages + llm.call only). */
  mode: "full" | "assistant";
  /** Override the session id (default: session_meta.id, the thread id; without one, the thread id in the file name). */
  sessionId?: string;
  /** Only records of this turn (Stop window). */
  turnId?: string;
  /** Emit subagent.start/end into the parent session (backfill of a subagent thread). */
  edges?: boolean;
  runId?: string;
  /** Backfill: emit session.end at the last record when it is older than this (ms). */
  endIfIdleMs?: number;
}

interface Call {
  tool: string;
  input: unknown;
  ts: number;
  /** A code-mode exec cell. */
  wrapper?: true;
}

const MODEL_OUTPUT = new Set(["reasoning", "function_call", "custom_tool_call", "local_shell_call"]);

/**
 * A record is written late when its line timestamp is this far past the time
 * the record itself says the thing happened. Codex stamps a line when it writes
 * it, and at times holds a stretch of records back and writes them together (a
 * call's input and output within a few ms of each other). On time, the gap is
 * under 100 ms; written late, it is seconds.
 */
const LATE_WRITE_MS = 1_000;

/**
 * When a record says its own item happened, apart from the line's timestamp: a
 * tool output's or inter-agent message's `create_time` (seconds), an
 * item_completed event's `completed_at_ms`. Other items' create_time is when
 * streaming began, not when the line was due, so it says nothing about lateness.
 * A time out of the Date range says nothing either.
 */
function ownTime(type: unknown, p: Record<string, unknown>): number | undefined {
  if (type === "event_msg") return p.type === "item_completed" ? dateMs(num(p.completed_at_ms)) : undefined;
  if (type !== "response_item" || !(str(p.type)?.endsWith("_output") || p.type === "agent_message")) return undefined;
  const s = num(obj(p.internal_chat_message_metadata_passthrough).create_time);
  return s !== undefined ? dateMs(s * 1000) : undefined;
}

/** A backfilled rollout whose last record is older than this is treated as finished (gets a session.end). */
export const ROLLOUT_IDLE_MS = 30 * 60_000;

function textOf(content: unknown): string {
  return arr(content)
    .map((c) => (isObj(c) && typeof c.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * Codex inter-agent mail text: a header ("Message Type: NEW_TASK", "Task name:
 * /root/audit", "Sender: /root") up to "Payload:", then the message. Text with no
 * header is all body.
 */
export function parseAgentMail(text: string): { messageType?: string; taskName?: string; body: string } {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^payload:\s*$/i.test(l.trim()));
  if (at < 0) return { body: text.trim() };
  const head: Record<string, string> = {};
  for (const l of lines.slice(0, at)) {
    const m = /^([A-Za-z][A-Za-z ]*):\s*(.*)$/.exec(l.trim());
    if (m) head[m[1]!.toLowerCase()] = m[2]!.trim();
  }
  return { messageType: head["message type"] || undefined, taskName: head["task name"] || undefined, body: lines.slice(at + 1).join("\n").trim() };
}

function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

function toolName(p: Record<string, unknown>): { tool: string; server?: string; namespace?: string } {
  const name = str(p.name) ?? (p.type === "local_shell_call" ? "local_shell" : "unknown");
  const ns = str(p.namespace);
  if (ns?.startsWith("mcp__")) return { tool: `${ns}__${name}`, server: ns.slice(5) };
  return { tool: name, namespace: ns };
}

const mcpServerOf = (tool: string) => (tool.startsWith("mcp__") ? tool.split("__")[1] : undefined);

function relPath(p: string, cwd?: string): string {
  if (cwd && isAbsolute(p)) {
    const r = relative(cwd, p);
    if (r && !r.startsWith("..") && !isAbsolute(r)) return r.split("\\").join("/");
  }
  return p;
}

function diffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+") && !l.startsWith("+++")) additions++;
    else if (l.startsWith("-") && !l.startsWith("---")) deletions++;
  }
  return { additions, deletions };
}

/** Unified diff for one entry of a Codex FileChange item: its unified_diff (+ header), or the added file's content. */
function fileDiff(rel: string, op: "add" | "modify" | "delete", c: Record<string, unknown>): string | undefined {
  if (typeof c.unified_diff === "string" && c.unified_diff.trim()) return /^(---|diff --git) /m.test(c.unified_diff) ? c.unified_diff : diffHeader(rel, op) + c.unified_diff;
  if (op === "add" && typeof c.content === "string") return unifiedDiff(rel, "", c.content, "add");
  return undefined;
}

/** First line of a tool output (string, or content items as code-mode cells write them). */
function statusLine(output: unknown): string {
  return (typeof output === "string" ? output : textOf(output)).split("\n", 1)[0] ?? "";
}

/**
 * The exit code in a shell output's header ("Chunk ID: …\nWall time: …\nProcess exited with code 127\nOutput:\n…"),
 * the form Codex gives the model and the hook. Only the lines before "Output:" count, so a command that prints the
 * phrase does not set it.
 */
export function exitCodeOfText(output: unknown): number | undefined {
  if (typeof output !== "string") return undefined;
  for (const line of output.split("\n", 6)) {
    if (line === "Output:") return undefined;
    const m = /^Process exited with code (-?\d+)$/.exec(line);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** The exit code the rollout tail holds for a call: a finished command item, or the call's output text. */
function exitCodeFromTail(recs: unknown[], callId: string): number | undefined {
  for (let i = recs.length - 1; i >= 0; i--) {
    const p = obj(obj(recs[i]).payload);
    if (p.type === "item_completed" && obj(p.item).id === callId) {
      const it = obj(p.item);
      return num(it.exit_code);
    }
    if (p.call_id === callId && (p.type === "function_call_output" || p.type === "custom_tool_call_output" || p.type === "local_shell_call_output")) {
      return exitCodeOfText(p.output);
    }
  }
  return undefined;
}

const runningCell = (status: string) => /^Script running with cell ID (\S+)/.exec(status)?.[1];

/** A cell's output chunk for a command that exited nonzero (`text(await tools.exec_command(…))` prints the result JSON). */
function cellChunkFailed(output: unknown): boolean {
  return arr(output).some((c) => {
    const v = parseMaybeJson(obj(c).text);
    return isObj(v) && (num(v.exit_code) ?? 0) !== 0;
  });
}

/**
 * Codex's verdict on a Code Mode `exec` cell from its output (a string, content items, or content items as JSON
 * text, as T3 Code stores them): true when the script completed with no chunk exiting nonzero, or still runs; false
 * for any other "Script …" status; undefined when the output is not a cell's.
 */
export function codeModeCellOk(output: unknown): boolean | undefined {
  const v = parseMaybeJson(output);
  const items = Array.isArray(v) ? v : output;
  const status = statusLine(items);
  if (!/^Script \w/.test(status)) return undefined;
  return /^Script (completed|running)\b/.test(status) && !cellChunkFailed(items);
}

/**
 * Code mode: Codex runs commands through an `exec` call, a JS cell whose tool
 * calls are nested calls with their own ids (`exec-<uuid>`) and item_completed
 * records, written between the exec call and its output (the last one can land
 * just after it). A cell that outlives its call ("Script running with cell ID
 * N") keeps running, and a later `wait {cell_id}` polls it until it reports
 * done. Feed rollout records in order; parent() is the exec call a nested call
 * made now belongs to.
 */
class CodeCells {
  private open?: string;
  private polled?: string;
  /** The cell that finished last: a nested record written after its output belongs to it. */
  private closed?: string;
  /** Cell id → the exec call that started it, while the cell runs past its call. */
  private readonly running = new Map<string, string>();
  /** Open `wait` call id → the cell it polls. */
  private readonly waits = new Map<string, string>();

  static isExec(p: Record<string, unknown>): boolean {
    return p.type === "custom_tool_call" && p.name === "exec" && !p.namespace;
  }

  add(rec: unknown): void {
    if (!isObj(rec) || rec.type !== "response_item") return;
    const p = obj(rec.payload);
    const id = str(p.call_id);
    if (!id) return;
    if (CodeCells.isExec(p)) this.open = id;
    else if (p.type === "custom_tool_call_output" && id === this.open) {
      this.open = undefined;
      const cell = runningCell(statusLine(p.output));
      if (cell) this.running.set(cell, id);
      else this.closed = id;
    } else if (p.type === "function_call" && p.name === "wait") {
      const a = obj(parseMaybeJson(p.arguments));
      const cell = str(a.cell_id) ?? num(a.cell_id)?.toString();
      if (cell === undefined) return;
      this.waits.set(id, cell);
      this.polled = this.running.get(cell);
    } else if (p.type === "function_call_output" && this.waits.has(id)) {
      const cell = this.waits.get(id)!;
      this.waits.delete(id);
      this.polled = undefined;
      const exec = this.running.get(cell);
      if (exec && !runningCell(statusLine(p.output))) {
        this.running.delete(cell);
        this.closed = exec;
      }
    }
  }

  parent(): string | undefined {
    const live = this.open ?? this.polled;
    if (live) return live;
    if (this.running.size) return this.running.size === 1 ? this.running.values().next().value : undefined;
    return this.closed;
  }
}

/** Codex ids the tools a code-mode cell calls `exec-<uuid>` (codex-rs tools/code_mode/delegate.rs); top-level calls are `call_…`. */
const isNested = (id: string) => id.startsWith("exec-");

/** parentId of a nested call: the exec call's tool.start (keyed by its call id on both capture paths). */
const execStartId = (ctx: NormalizeContext, sessionId: string, execCallId: string) => ctx.id(CODEX_AGENT, sessionId, "tool.start", execCallId);

/**
 * Converts rollout records to events. Handles both rollout generations:
 * - ≥0.160: event_msg item_completed (UserMessage/AgentMessage/CommandExecution/
 *   FileChange/McpToolCall) + token_usage_record (per response, with response_id);
 * - older: event_msg user_message/agent_message + token_count.
 * Tool calls come from response_item function_call/custom_tool_call (+ outputs).
 */
export class CodexRolloutConverter {
  readonly ctx: NormalizeContext;
  readonly opts: RolloutOpts;
  readonly flags: { items: boolean; usageRecords: boolean };
  sessionId: string;
  parent?: { sessionId: string; type?: string; description?: string };
  cwd?: string;
  model?: string;
  version?: string;
  provider?: string;
  turnId?: string;
  /** This thread's agent path in a multi-agent session ("/root" for the main thread). */
  agentPath = "/root";
  /** The thread id in the rollout's file name, when it has one. */
  private readonly nameId?: string;
  private historyStart?: number;
  private started = false;
  private lastInputTs?: number;
  private firstOutputTs?: number;
  /** A record of the call now open was written late (LATE_WRITE_MS): its line times don't time it. */
  private lateWrite = false;
  private lastTs = 0;
  private lastOk?: boolean;
  /** How the child's last turn ended: completed, failed (an error), or interrupted (turn_aborted). */
  private lastStatus?: "completed" | "failed" | "interrupted";
  /** A task_started not yet closed by task_complete/turn_aborted. */
  private turnOpen = false;
  private lastTotal?: number;
  /** The error message already emitted in the open turn, so an `error` event_msg and the task_complete error of one failure count once. */
  private turnError?: string;
  /** A compaction was recorded and no model or user line followed yet (one compaction writes a `compacted` item and a context_compacted event). */
  private compacted = false;
  private readonly calls = new Map<string, Call>();
  private readonly cells = new CodeCells();
  /** Exec (code-mode) calls with a failed nested call. */
  private readonly failedCells = new Set<string>();
  /** Exec calls' tool.end: a nested call recorded after its cell's output (or a yielded cell's) can still fail it. */
  private readonly cellEnds = new Map<string, AgentEvent>();
  /** tool.end from an item_completed record (the produced output), by call id: the delivered output's cut goes on it. */
  private readonly itemEnds = new Map<string, AgentEvent>();
  private readonly prompts = new Map<string, number>();
  private readonly seen = new Set<string>();
  readonly events: AgentEvent[] = [];

  constructor(ctx: NormalizeContext, opts: RolloutOpts, flags: { items: boolean; usageRecords: boolean }, fallbackSessionId: string, nameId?: string) {
    this.ctx = ctx;
    this.opts = opts;
    this.flags = flags;
    this.sessionId = opts.sessionId ?? fallbackSessionId;
    this.nameId = nameId;
  }

  /** First pass: which rollout generation is this file? */
  static scan(rec: unknown, flags: { items: boolean; usageRecords: boolean }): void {
    if (!isObj(rec)) return;
    if (rec.type === "token_usage_record") flags.usageRecords = true;
    if (rec.type === "event_msg" && obj(rec.payload).type === "item_completed") {
      const t = obj(obj(rec.payload).item).type;
      if (t === "UserMessage" || t === "AgentMessage") flags.items = true;
    }
  }

  private emitter(ts: number, ord: number, turnId = this.turnId): Emitter {
    return new Emitter(
      this.ctx,
      { agent: CODEX_AGENT, sessionId: this.sessionId, ts, cwd: this.cwd, model: this.model, agentVersion: this.version, runId: this.opts.runId, turnId, subagentId: this.parent ? this.sessionId : undefined },
      ["rollout", ord],
    );
  }

  private push(em: Emitter): void {
    for (const e of em.events) {
      if (this.seen.has(e.id)) continue;
      this.seen.add(e.id);
      this.events.push(e);
    }
  }

  private inTurn(turnId: string | undefined): boolean {
    return this.opts.turnId === undefined || (turnId ?? this.turnId) === this.opts.turnId;
  }

  async add(rec: unknown, lineNo: number): Promise<void> {
    if (!isObj(rec)) return;
    const p = obj(rec.payload);
    const ts = toMs(rec.timestamp, this.lastTs);
    const ord = num(rec.ordinal) ?? lineNo;
    const full = this.opts.mode === "full";
    if (rec.type === "session_meta") {
      if (this.started) return;
      this.started = true;
      const spawn = obj(obj(obj(p.source).subagent).thread_spawn);
      // A subagent thread's session_id is its root thread's id, so the thread id in the file name comes first.
      this.sessionId = this.opts.sessionId ?? str(p.id) ?? this.nameId ?? str(p.session_id) ?? this.sessionId;
      this.cwd = str(p.cwd);
      this.version = str(p.cli_version);
      this.provider = str(p.model_provider);
      this.historyStart = num(p.subagent_history_start_ordinal);
      const parentId = str(p.parent_thread_id) ?? str(spawn.parent_thread_id);
      if (parentId && parentId !== this.sessionId) this.parent = { sessionId: parentId, type: str(p.agent_role) ?? str(spawn.agent_role) ?? undefined, description: str(p.agent_path) ?? str(spawn.agent_path) };
      this.agentPath = str(p.agent_path) ?? str(spawn.agent_path) ?? this.agentPath;
      if (!full) return;
      const em = this.emitter(toMs(p.timestamp, ts), ord);
      const git = obj(p.git);
      const payload: Record<string, unknown> = { source: "rollout", originator: str(p.originator), launch: typeof p.source === "string" ? p.source : undefined, provider: this.provider, gitBranch: str(git.branch), gitCommit: str(git.commit_hash) };
      if (this.parent) Object.assign(payload, parentLink(this.ctx, CODEX_AGENT, this.parent.sessionId, this.sessionId, this.parent.type));
      // Threads T3 Code ran (codex app-server with its originator) belong to T3 Code.
      if (payload.originator && T3_ORIGINATOR.test(payload.originator as string)) payload.via = T3_AGENT;
      em.emit("session.start", payload, { key: ["start"] });
      if (this.parent && this.opts.edges !== false) {
        em.emit("subagent.start", { subagentId: this.sessionId, type: this.parent.type, description: this.parent.description, childSessionId: this.sessionId }, { sessionId: this.parent.sessionId, subagentId: undefined, turnId: undefined, key: [this.sessionId] });
      }
      this.push(em);
      return;
    }
    // Subagent threads start with a copy of the parent's history: skip it.
    if (this.historyStart !== undefined && ord < this.historyStart) return;
    this.lastTs = Math.max(this.lastTs, ts);

    const type = rec.type;
    const pt = str(p.type);
    if (type === "turn_context") {
      this.turnId = str(p.turn_id) ?? this.turnId;
      this.model = str(p.model) ?? this.model;
      this.cwd = str(p.cwd) ?? this.cwd;
      return;
    }
    const em = this.emitter(ts, ord);
    const compaction = type === "compacted" || (type === "event_msg" && pt === "context_compacted");
    const fresh = compaction && !this.compacted;
    if (compaction) this.compacted = true;
    else if (type === "response_item" || pt === "task_started" || pt === "user_message") this.compacted = false;
    if (type === "event_msg") {
      if (pt === "task_started") {
        this.turnOpen = true;
        this.turnError = undefined;
        this.turnId = str(p.turn_id) ?? this.turnId;
        em.base.turnId = this.turnId;
        this.markInput(ts);
      } else if (pt === "task_complete" || pt === "turn_aborted") {
        this.turnOpen = false;
        if (full && this.inTurn(str(p.turn_id))) {
          const ok = pt === "task_complete" && p.error == null;
          this.lastOk = ok;
          this.lastStatus = ok ? "completed" : pt === "turn_aborted" ? "interrupted" : "failed";
          const turn = str(p.turn_id) ?? this.turnId;
          const failure = pt === "task_complete" ? turnFailure(p.error) : undefined;
          if (failure && failure.message !== this.turnError) em.emit("error", failure, { key: [turn ?? ord, "turn-error"], turnId: turn });
          em.emit("turn.end", { ok, status: pt === "turn_aborted" ? (str(p.reason) ?? "aborted") : undefined, ttftMs: num(p.time_to_first_token_ms) }, { key: [turn ?? ord], turnId: turn, durationMs: num(p.duration_ms) });
        }
      } else if (pt === "item_completed") {
        await this.item(em, p, ts, full);
      } else if ((pt === "user_message" || pt === "agent_message") && !this.flags.items) {
        if (pt === "user_message") {
          this.markInput(ts);
          if (full) await this.userMessage(em, str(p.message) ?? "", ["um", ord]);
        } else if (this.inTurn(undefined)) {
          const t = await clipText(this.ctx, str(p.message) ?? "");
          if (t.value) em.emit("assistant.message", { text: t.value, truncated: t.truncated || undefined }, { key: ["am", ord], blobs: blobList(t.blob) });
        }
      } else if (pt === "token_count" && !this.flags.usageRecords) {
        const info = obj(p.info);
        const total = num(obj(info.total_token_usage).total_tokens);
        if (isObj(info.last_token_usage) && total !== this.lastTotal && this.inTurn(undefined)) {
          this.lastTotal = total;
          this.llmCall(em, ts, info.last_token_usage, ["tc", ord]);
        }
      } else if (pt === "context_compacted" && full && fresh) {
        em.emit("context.compact", {}, { key: ["compact", ord] });
      } else if (pt === "error" && full) {
        const message = (str(p.message) ?? "error").slice(0, 1000);
        this.turnError = message;
        em.emit("error", { message });
      }
    } else if (type === "token_usage_record") {
      if (this.inTurn(str(p.turn_id))) this.llmCall(em, ts, p.usage, [str(p.response_id) ?? `ord:${ord}`], str(p.turn_id), str(p.response_id));
    } else if (type === "compacted") {
      this.markInput(ts);
      if (full && fresh) em.emit("context.compact", { windowNumber: num(p.window_number) }, { key: ["compact", str(p.window_id) ?? ord] });
    } else if (type === "response_item") {
      this.cells.add(rec);
      if (pt && MODEL_OUTPUT.has(pt)) this.firstOutputTs ??= ts;
      // Inter-agent mail: only what this thread sends is model output; a message from another agent is input.
      if (pt === "agent_message") {
        const author = str(p.author);
        if (author === undefined || author === this.agentPath) this.firstOutputTs ??= ts;
        else this.markInput(ts);
      }
      if (pt === "message" && p.role === "assistant") this.firstOutputTs ??= ts;
      if (pt?.endsWith("_output")) this.markInput(ts); // a tool result starts the next model call
      if (full) await this.responseItem(em, p, pt, ts);
    }
    // After markInput: a late input record leaves the call it starts untimed.
    const own = ownTime(type, p);
    if (own !== undefined && ts - own > LATE_WRITE_MS) this.lateWrite = true;
    this.push(em);
  }

  private markInput(ts: number): void {
    this.lastInputTs = ts;
    this.firstOutputTs = undefined;
    this.lateWrite = false;
  }

  /**
   * One model call, from its input (the last prompt, tool result or message, or
   * the previous call's end) to its usage record. When a record in between was
   * written late (LATE_WRITE_MS), the line times are write times, not when the
   * call ran: no durationMs, ttftMs or tokensPerSec, stamped at the usage record.
   */
  private llmCall(em: Emitter, ts: number, u: unknown, key: (string | number)[], turnId?: string, responseId?: string): void {
    const usage = codexUsage(u);
    const timed = !this.lateWrite;
    const start = timed && this.lastInputTs !== undefined && this.lastInputTs <= ts ? this.lastInputTs : ts;
    const durationMs = timed ? ts - start : undefined;
    const ttftMs = timed && this.firstOutputTs !== undefined && this.firstOutputTs >= start ? this.firstOutputTs - start : undefined;
    const out = usage?.outputTokens;
    em.emit(
      "llm.call",
      { provider: this.provider, responseModel: this.model, ok: true, ttftMs, tokensPerSec: out && durationMs ? Math.round((out / (durationMs / 1000)) * 10) / 10 : undefined, responseId },
      { key, ts: start, durationMs, usage, turnId: turnId ?? this.turnId },
    );
    // The next call starts when this one ended, unless a tool result/prompt arrives later.
    this.markInput(ts);
  }

  private async userMessage(em: Emitter, text: string, fallbackKey: (string | number)[], extra?: Record<string, unknown>): Promise<void> {
    const t = await clipText(this.ctx, text);
    if (!t.value) return;
    const turn = this.turnId;
    const n = turn ? (this.prompts.get(turn) ?? 0) : 1;
    if (turn) this.prompts.set(turn, n + 1);
    em.emit("user.message", { text: t.value, truncated: t.truncated || undefined, ...extra }, { key: n === 0 ? ["prompt", turn!] : fallbackKey, blobs: blobList(t.blob) });
  }

  /**
   * Inter-agent mail addressed to this child thread (its task from the agent that
   * spawned it, or a later message): the child's prompt. Mail this thread sends, and
   * mail from its own subagents (their answers), is not.
   */
  private async agentMessage(em: Emitter, p: Record<string, unknown>): Promise<void> {
    const author = str(p.author);
    const recipient = str(p.recipient);
    if (!this.parent || !author || author === this.agentPath || author.startsWith(`${this.agentPath}/`)) return;
    if (recipient !== undefined && recipient !== this.agentPath) return;
    const mail = parseAgentMail(textOf(p.content));
    const encrypted = arr(p.content).some((c) => isObj(c) && c.type === "encrypted_content") || undefined;
    const task = mail.taskName ?? recipient ?? this.agentPath;
    // Codex encrypts the task itself: the header still says who asked for what.
    const text = mail.body || (encrypted ? `New task for ${task} from ${author} (content encrypted)` : "");
    await this.userMessage(em, text, [str(p.id) ?? `amsg:${author}:${mail.body.slice(0, 64)}`], { from: author, messageType: mail.messageType, taskName: mail.taskName, encrypted });
  }

  private async item(em: Emitter, p: Record<string, unknown>, ts: number, full: boolean): Promise<void> {
    const it = obj(p.item);
    const id = str(it.id) ?? `item:${ts}`;
    const turn = str(p.turn_id) ?? this.turnId;
    const t0 = toMs(p.started_at_ms, ts);
    const t1 = toMs(p.completed_at_ms, ts);
    switch (it.type) {
      case "UserMessage":
        this.markInput(ts);
        if (full) await this.userMessage(em, textOf(it.content), [id]);
        return;
      case "AgentMessage": {
        if (!this.inTurn(turn)) return;
        const t = await clipText(this.ctx, textOf(it.content));
        if (t.value) em.emit("assistant.message", { text: t.value, truncated: t.truncated || undefined, phase: str(it.phase) }, { key: [id], ts: t1, turnId: turn, blobs: blobList(t.blob) });
        return;
      }
    }
    if (!full) return;
    const cell = isNested(id) ? this.cells.parent() : undefined;
    const parentId = cell ? execStartId(this.ctx, this.sessionId, cell) : undefined;
    switch (it.type) {
      case "CommandExecution": {
        const input = { command: shellCommandOf("shell", { command: it.command }) ?? "" };
        const ok = it.status === "completed" && (num(it.exit_code) ?? 0) === 0;
        const text = str(it.aggregated_output) ?? [str(it.stdout), str(it.stderr)].filter(Boolean).join("\n");
        await this.toolPair(em, { id, tool: "Bash", input, t0, t1, ok, text, turn, exitCode: num(it.exit_code), cell });
        return;
      }
      case "McpToolCall": {
        const tool = `mcp__${str(it.server) ?? "unknown"}__${str(it.tool) ?? "unknown"}`;
        const ok = it.status === "completed" && it.error == null;
        await this.toolPair(em, { id, tool, input: it.arguments, t0, t1, ok, text: ok ? (outputText(obj(it.result).content) ?? "") : JSON.stringify(it.error ?? "").slice(0, 2000), turn, server: str(it.server), cell });
        return;
      }
      case "FileChange": {
        if (it.status === "failed" || it.status === "declined") {
          if (cell) this.failCell(cell);
          return;
        }
        for (const [path, ch] of Object.entries(obj(it.changes))) {
          const c = obj(ch);
          const op = c.type === "add" ? "add" : c.type === "delete" ? "delete" : "modify";
          const stats = typeof c.unified_diff === "string" ? diffStats(c.unified_diff) : typeof c.content === "string" ? { additions: c.content === "" ? 0 : c.content.replace(/\n$/, "").split("\n").length, deletions: 0 } : {};
          const moved = str(c.move_path);
          const rel = relPath(path, this.cwd);
          const d = await clipDiff(this.ctx, fileDiff(rel, op, c));
          em.emit(
            "file.change",
            { path: rel, op, ...stats, movedTo: moved && moved !== "None" ? relPath(moved, this.cwd) : undefined, tool: "apply_patch", toolUseId: id, diff: d.diff, diffTruncated: d.diffTruncated },
            { key: [id, rel], ts: t1, turnId: turn, parentId, blobs: blobList(d.blob) },
          );
        }
        return;
      }
    }
  }

  private failCell(cell: string): void {
    this.failedCells.add(cell);
    const end = this.cellEnds.get(cell);
    if (end) end.payload.ok = false;
  }

  /** `cell`: the exec (code-mode) call that made this call. */
  private async toolPair(em: Emitter, o: { id: string; tool: string; input: unknown; t0: number; t1: number; ok: boolean; text: string; turn?: string; server?: string; exitCode?: number; cell?: string }): Promise<void> {
    const parentId = o.cell ? execStartId(this.ctx, this.sessionId, o.cell) : undefined;
    if (o.cell && !o.ok) this.failCell(o.cell);
    const inp = await clipValue(this.ctx, o.input);
    em.emit("tool.start", { tool: o.tool, toolUseId: o.id, input: inp.value, server: o.server }, { key: [o.id], ts: o.t0, turnId: o.turn, parentId, blobs: blobList(inp.blob) });
    const out = await clipText(this.ctx, o.text);
    const end = em.emit("tool.end", { tool: o.tool, toolUseId: o.id, ok: o.ok, durationMs: o.t1 - o.t0, output: out.value, exitCode: o.exitCode }, { key: [o.id], ts: o.t1, turnId: o.turn, durationMs: o.t1 - o.t0, parentId, blobs: blobList(out.blob) });
    if (!isNested(o.id)) this.itemEnds.set(o.id, end); // a cell's calls get no output record of their own
    await emitDerived(em, { tool: o.tool === "Bash" ? "shell" : o.tool, toolUseId: o.id, input: o.input, output: o.text, ok: o.ok, cwd: this.cwd, extra: { ts: o.t1, turnId: o.turn } });
  }

  private async responseItem(em: Emitter, p: Record<string, unknown>, pt: string | undefined, ts: number): Promise<void> {
    if (pt === "agent_message") return this.agentMessage(em, p);
    if (pt === "function_call" || pt === "custom_tool_call" || pt === "local_shell_call") {
      const id = str(p.call_id) ?? str(p.id);
      if (!id) return;
      const { tool, server, namespace } = toolName(p);
      const input = pt === "function_call" ? parseMaybeJson(p.arguments) : pt === "custom_tool_call" ? p.input : obj(p.action);
      // A code-mode cell wraps the tools it calls: they are counted, not it.
      const wrapper = CodeCells.isExec(p) || undefined;
      this.calls.set(id, { tool, input, ts, wrapper });
      const inp = await clipValue(this.ctx, input);
      em.emit("tool.start", { tool, toolUseId: id, input: inp.value, server, namespace, wrapper }, { key: [id], blobs: blobList(inp.blob) });
    } else if (pt === "function_call_output" || pt === "custom_tool_call_output" || pt === "local_shell_call_output") {
      const id = str(p.call_id);
      if (!id) return;
      const call = this.calls.get(id);
      this.calls.delete(id);
      const tool = call?.tool ?? "unknown";
      const parsed = parseMaybeJson(p.output);
      const meta = obj(obj(parsed).metadata);
      const wrapper = call?.wrapper;
      const exit = num(meta.exit_code) ?? num(obj(parsed).exit_code) ?? (wrapper ? undefined : exitCodeOfText(p.output));
      // A cell is ok when its script finished (or still runs) and every tool it called succeeded:
      // no failed nested record (now or later, see failCell) and no printed result with a nonzero exit.
      const ok = wrapper
        ? codeModeCellOk(p.output) === true && !this.failedCells.has(id)
        : (exit ?? 0) === 0 && obj(p.output).success !== false;
      const text = (isObj(parsed) && typeof parsed.output === "string" ? parsed.output : outputText(parsed)) ?? "";
      // What the model got, cut by Codex or not: on this tool.end, or on the item's when that came first.
      const cut = outputCutOf(text);
      const item = this.itemEnds.get(id);
      if (item) this.itemEnds.delete(id);
      if (item && cut) item.payload.cut = cut;
      const o = await clipText(this.ctx, text);
      const durationMs = call ? ts - call.ts : undefined;
      const e = em.emit("tool.end", { tool, toolUseId: id, ok, durationMs, output: o.value, exitCode: exit, wrapper, cut }, { key: [id], durationMs, blobs: blobList(o.blob) });
      if (wrapper) this.cellEnds.set(id, e);
      await emitDerived(em, { tool, toolUseId: id, input: call?.input, output: text, ok, cwd: this.cwd });
    }
  }

  finish(): AgentEvent[] {
    // A child thread has ended when its last turn closed, or it went quiet; a backfill of a
    // running child adds no subagent.end (its real end has the same id and would be dropped).
    const childDone = !this.turnOpen || Date.now() - this.lastTs > (this.opts.endIfIdleMs ?? ROLLOUT_IDLE_MS);
    if (this.parent && this.opts.mode === "full" && this.opts.edges !== false && this.started && childDone) {
      const em = this.emitter(this.lastTs, -1, undefined);
      em.emit("subagent.end", { subagentId: this.sessionId, ok: this.lastOk, status: this.lastStatus, childSessionId: this.sessionId }, { sessionId: this.parent.sessionId, subagentId: undefined, turnId: undefined, key: [this.sessionId] });
      this.push(em);
    }
    const idle = this.opts.endIfIdleMs;
    if (this.opts.mode === "full" && this.started && this.lastTs > 0 && idle !== undefined && Date.now() - this.lastTs > idle) {
      const em = this.emitter(this.lastTs, -2, undefined);
      // Keyed by the last record's time: a resumed thread gets a later end instead of keeping a stale one.
      em.emit("session.end", { reason: "idle" }, { key: ["idle", this.lastTs], turnId: undefined });
      this.push(em);
    }
    return this.events;
  }
}

/** Codex compresses a rollout to `<path>.zst` after a week: when the named file is gone, read the compressed one. */
function rolloutPath(path: string): string {
  return !existsSync(path) && !path.endsWith(".zst") && existsSync(`${path}.zst`) ? `${path}.zst` : path;
}

/** codex_error_info (a name, or {name: details}) → coarse errorClass. */
const CODEX_ERROR_CLASS: Record<string, string> = {
  usage_limit_exceeded: "rate_limit",
  context_window_exceeded: "too_large",
  server_overloaded: "overloaded",
  internal_server_error: "server",
  unauthorized: "auth",
  bad_request: "invalid_request",
  http_connection_failed: "network",
  response_stream_connection_failed: "network",
  response_stream_disconnected: "network",
  response_too_many_failed_attempts: "server",
};

/**
 * A task_complete's `error` ({message, codex_error_info}, or a bare string) as an error payload:
 * `{message, source: "api", errorType, errorClass, statusCode}`, the shape Claude Code's api_error lines get.
 */
export function turnFailure(raw: unknown): Record<string, unknown> | undefined {
  if (raw == null || raw === false) return undefined;
  const e = obj(raw);
  const message = (str(raw) ?? str(e.message) ?? "turn failed").slice(0, 1000);
  const info = e.codex_error_info;
  const errorType = typeof info === "string" ? info : isObj(info) ? Object.keys(info)[0] : undefined;
  const detail = isObj(info) && errorType ? obj(info[errorType]) : {};
  const statusCode = num(detail.http_status_code) ?? num(detail.status_code);
  return { message, source: "api", statusCode, errorType, errorClass: (errorType && CODEX_ERROR_CLASS[errorType]) ?? (statusCode !== undefined ? errorClass(statusCode, errorType) : "api") };
}

/** Convert one rollout file (two streaming passes: detect generation, then convert). */
export async function convertRollout(ctx: NormalizeContext, rawPath: string, opts: RolloutOpts): Promise<AgentEvent[]> {
  const path = rolloutPath(rawPath);
  const flags = { items: false, usageRecords: false };
  try {
    for await (const r of readJsonl(path)) CodexRolloutConverter.scan(r.value, flags);
  } catch {
    return [];
  }
  const nameId = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/.exec(path)?.[1];
  const conv = new CodexRolloutConverter(ctx, opts, flags, nameId ?? basename(path).replace(/\.jsonl(?:\.zst)?$/, ""), nameId);
  try {
    for await (const r of readJsonl(path)) await conv.add(r.value, r.lineNo);
  } catch {
    // truncated file: keep what was converted
  }
  return conv.finish();
}

// ---------------------------------------------------------------- normalize

const CALL_TAIL_BYTES = 2 * 1024 * 1024;

/**
 * Codex hooks carry no tool timing. The rollout records the model's tool call
 * (response_item with call_id = tool_use_id) before PostToolUse fires, so the
 * duration is PostToolUse ts − that record's timestamp. Best effort: undefined
 * when the call is not in the transcript tail.
 */
function callStartTs(recs: unknown[], callId: string, endTs: number): number | undefined {
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = obj(recs[i]);
    const p = obj(r.payload);
    if (r.type === "response_item" && p.call_id === callId && (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call")) {
      const t = toMs(r.timestamp, NaN);
      return Number.isFinite(t) && t <= endTs ? endTs - t : undefined;
    }
  }
  return undefined;
}

/** The rollout tail, read at most once per hook line. */
function transcriptTail(path: string | undefined): () => Promise<unknown[]> {
  let recs: Promise<unknown[]> | undefined;
  return () => (recs ??= path ? readJsonlTail(rolloutPath(path), CALL_TAIL_BYTES).catch(() => []) : Promise.resolve([]));
}

/**
 * The exec (code-mode) call a hooked tool call runs inside, from the rollout
 * tail: the cell running now, or the one running when the call's
 * item_completed was written (the point the backfill reads it at).
 */
function execCellOf(recs: unknown[], callId: string): string | undefined {
  const cells = new CodeCells();
  for (const r of recs) {
    const p = obj(obj(r).payload);
    if (obj(r).type === "response_item" && p.call_id === callId) return undefined; // a top-level call
    if (p.type === "item_completed" && obj(p.item).id === callId) break;
    cells.add(r);
  }
  return cells.parent();
}

export async function normalizeCodexLine(line: SpoolLine, ctx: NormalizeContext): Promise<AgentEvent[]> {
  // `coding.sh run --agent <id> -- …` spools its session.start/file.change/session.end under this agent id.
  if (isWrapperLine(line)) return normalizeWrapperLine(line, ctx);
  const raw = obj(lineRaw(line));
  const event = str(raw.hook_event_name) ?? line.event;
  const rootSid = str(raw.session_id) ?? `ppid-${line.ppid ?? line.pid}`;
  const agentId = str(raw.agent_id);
  // Subagents are real Codex threads; their hook events carry agent_id (the thread id).
  const inChild = agentId !== undefined && agentId !== rootSid && event !== "SubagentStart" && event !== "SubagentStop";
  const sessionId = inChild ? agentId : rootSid;
  const turnId = str(raw.turn_id);
  const em = new Emitter(
    ctx,
    { agent: CODEX_AGENT, sessionId, ts: line.ts, cwd: str(raw.cwd) ?? line.cwd, model: str(raw.model), runId: line.runId, turnId, subagentId: inChild ? agentId : undefined },
    ["hook", ...lineKey(line, ctx), event],
  );
  const tool = str(raw.tool_name) ?? "unknown";
  const toolUseId = str(raw.tool_use_id) ?? ctx.id(sessionId, "tool", ...lineKey(line, ctx));
  const extra: AgentEvent[] = [];
  const tail = transcriptTail(str(raw.transcript_path));
  const nestedParent = async () => {
    const cell = isNested(toolUseId) ? execCellOf(await tail(), toolUseId) : undefined;
    return cell ? execStartId(ctx, sessionId, cell) : undefined;
  };

  switch (event) {
    case "SessionStart": {
      // How Codex was launched (`codex exec`, the TUI, …) is only in the rollout's session_meta, as the backfill's start records it.
      const head = obj(raw.transcript_path ? await readJsonlHead(rolloutPath(str(raw.transcript_path)!)) : undefined);
      const meta = head.type === "session_meta" ? obj(head.payload) : {};
      const launch = { originator: str(meta.originator), launch: typeof meta.source === "string" ? meta.source : undefined };
      em.emit("session.start", { source: "hook", startSource: str(raw.source), transcriptPath: str(raw.transcript_path), permissionMode: str(raw.permission_mode), ...launch }, { key: ["start"] });
      break;
    }
    case "UserPromptSubmit": {
      const t = await clipText(ctx, str(raw.prompt) ?? "");
      em.emit("user.message", { text: t.value, truncated: t.truncated || undefined }, { key: turnId ? ["prompt", turnId] : undefined, blobs: blobList(t.blob) });
      break;
    }
    case "PreToolUse": {
      const inp = await clipValue(ctx, raw.tool_input);
      em.emit("tool.start", { tool, toolUseId, input: inp.value, server: mcpServerOf(tool) }, { key: [toolUseId], parentId: await nestedParent(), blobs: blobList(inp.blob) });
      break;
    }
    case "PostToolUse": {
      // tool_response is what the tool produced, before Codex cut it for the model: no `cut` here (the rollout has it).
      const resp = raw.tool_response;
      const r = obj(resp);
      // Bash's tool_response is the output text, with the exit code in its header; the rollout tail is the fallback.
      const exit = num(r.exit_code) ?? num(r.exitCode) ?? exitCodeOfText(resp) ?? (typeof resp === "string" && tool === "Bash" ? exitCodeFromTail(await tail(), toolUseId) : undefined);
      const ok = (exit ?? 0) === 0 && r.success !== false && r.error == null;
      const text = outputText(resp) ?? "";
      const o = await clipText(ctx, text);
      const durationMs = num(r.duration_ms) ?? num(raw.duration_ms) ?? callStartTs(await tail(), toolUseId, line.ts);
      em.emit("tool.end", { tool, toolUseId, ok, durationMs, output: o.value, exitCode: exit }, { key: [toolUseId], durationMs, parentId: await nestedParent(), blobs: blobList(o.blob) });
      await emitDerived(em, { tool, toolUseId, input: raw.tool_input, output: text, ok, cwd: em.base.cwd });
      break;
    }
    case "PreCompact":
    case "PostCompact":
      em.emit("context.compact", { trigger: str(raw.trigger) }, { key: ["compact", turnId ?? line.ts, event] });
      break;
    case "Stop": {
      const path = str(raw.transcript_path);
      if (path && turnId) extra.push(...(await convertRollout(ctx, path, { mode: "assistant", sessionId, turnId, runId: line.runId })));
      if (!extra.some((e) => e.kind === "assistant.message") && str(raw.last_assistant_message)) {
        const t = await clipText(ctx, raw.last_assistant_message as string);
        em.emit("assistant.message", { text: t.value, truncated: t.truncated || undefined }, { blobs: blobList(t.blob) });
      }
      em.emit("turn.end", { ok: true, stopHookActive: raw.stop_hook_active === true || undefined }, { key: turnId ? [turnId] : undefined });
      break;
    }
    case "SubagentStart": {
      const id = agentId ?? toolUseId;
      const type = str(raw.agent_type);
      em.emit("subagent.start", { subagentId: id, type, childSessionId: id }, { key: [id] });
      em.emit("session.start", { source: "subagent", ...parentLink(ctx, CODEX_AGENT, rootSid, id, type) }, { sessionId: id, subagentId: id, turnId: undefined, key: ["start"] });
      break;
    }
    case "SubagentStop": {
      const id = agentId ?? toolUseId;
      const path = str(raw.agent_transcript_path);
      // Tools/prompts inside the subagent arrive as their own hook events; take model calls + replies from its rollout.
      if (path) extra.push(...(await convertRollout(ctx, path, { mode: "assistant", sessionId: id, edges: false, runId: line.runId })));
      const r = str(raw.last_assistant_message) ? await clipText(ctx, raw.last_assistant_message as string) : undefined;
      em.emit("subagent.end", { subagentId: id, type: str(raw.agent_type), ok: true, result: r?.value, childSessionId: id }, { key: [id], blobs: blobList(r?.blob) });
      em.emit("session.end", { reason: "subagent-stop" }, { sessionId: id, subagentId: id, turnId: undefined, key: ["end"] });
      break;
    }
    case "SessionEnd":
      // Keyed by spool position: a resumed thread (same id) ends again later, and that end must not be dropped as a copy of the first.
      em.emit("session.end", { reason: str(raw.reason) });
      break;
    default:
      em.emit("notification", { hookEvent: event });
  }
  await em.attachRaw(lineRaw(line));
  const seen = new Set<string>();
  return [...em.events, ...extra].filter((e) => !seen.has(e.id) && !!seen.add(e.id));
}

// ---------------------------------------------------------------- backfill

async function* backfillCodex(ctx: NormalizeContext, opts: BackfillOpts = {}): AsyncIterable<AgentEvent> {
  const home = codexHome();
  for (const dir of ["sessions", "archived_sessions"]) {
    for await (const f of walkFiles(join(home, dir), { match: (n) => /^rollout-.*\.jsonl(\.zst)?$/.test(n), maxDepth: 4, since: opts.since })) {
      if (f.path.endsWith(".zst") && existsSync(f.path.slice(0, -4))) continue; // the plain file wins when both exist
      const view = cursorView(f, ROLLOUT_IDLE_MS);
      if (opts.changed && !(await opts.changed(view))) continue; // unchanged since the last backfill (or since it went idle)
      // A rollout written inside the window is imported whole, as Claude Code's transcripts are: cutting it at
      // `since` left a session without session.start, its first prompt as title, or its earlier turns.
      // (walkFiles already left out rollouts last written before `since`.)
      yield* await convertRollout(ctx, f.path, { mode: "full", endIfIdleMs: ROLLOUT_IDLE_MS });
      opts.whole?.(view);
    }
  }
}

// ---------------------------------------------------------------- run

function execHelp(bin: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(bin, ["exec", "--help"], { timeout: 5000, env, maxBuffer: 1 << 20 }, (_e, out, err) => resolve(`${out ?? ""}\n${err ?? ""}`));
    } catch {
      resolve("");
    }
  });
}

/**
 * `codex exec --json` argv for a run (exported for tests). With
 * `resumeSessionId`: `codex exec <options> resume <id> -`, which continues that
 * thread with the instruction as its next prompt (exec's options go before the
 * subcommand, which has no -s or -C of its own).
 */
export function codexExecArgs(spec: Pick<RunSpec, "cwd" | "model" | "flags" | "resumeSessionId">, help: string, opts: { isolatedHome?: boolean } = {}): string[] {
  const args = ["exec", "--json"];
  // Our run-local hooks are not trusted in the isolated CODEX_HOME; without this they are skipped silently.
  if (help.includes("--dangerously-bypass-hook-trust") && !hasFlag(spec.flags, "--dangerously-bypass-hook-trust")) args.push("--dangerously-bypass-hook-trust");
  // Codex 0.169+ keeps a project's .codex/config.toml and MCP servers off in an untrusted dir. --trust saves
  // project trust, so only in the run's own CODEX_HOME (never the user's), and not when the run asked for no user config.
  // It trusts the project dir; it writes no hook trust hash.
  if (opts.isolatedHome && /(^|\s)--trust\b/.test(help) && !hasFlag(spec.flags, "--trust", "--ignore-user-config")) args.push("--trust");
  if (!hasFlag(spec.flags, "-s", "--sandbox", "--dangerously-bypass-approvals-and-sandbox")) args.push("-s", "workspace-write");
  if (spec.model && !hasFlag(spec.flags, "-m", "--model")) args.push("-m", spec.model);
  if (!hasFlag(spec.flags, "-C", "--cd")) args.push("-C", spec.cwd);
  if (!hasFlag(spec.flags, "--skip-git-repo-check")) args.push("--skip-git-repo-check");
  args.push(...spec.flags);
  if (spec.resumeSessionId) args.push("resume", spec.resumeSessionId);
  args.push("-"); // instruction on stdin
  return args;
}

export async function runCodex(spec: RunSpec): Promise<AgentRunOutput> {
  const env = runEnv(spec);
  const bin = which("codex", env as NodeJS.ProcessEnv) ?? "codex";
  const ownHome = !!env.CODEX_HOME && resolvePath(env.CODEX_HOME) !== resolvePath(codexHome(process.env)); // the overlay's home, not the user's
  const args = codexExecArgs(spec, await execHelp(bin, env as NodeJS.ProcessEnv), { isolatedHome: ownHome });
  let sessionId: string | undefined;
  let usage: Usage | undefined;
  const res = await runHeadless({
    stdoutFile: spec.stdoutFile,
    bin,
    args,
    cwd: spec.cwd,
    env,
    timeoutMs: spec.timeoutMs,
    stdin: spec.instruction,
    onJson: (v) => {
      const o = obj(v);
      if (o.type === "thread.started") sessionId ??= str(o.thread_id);
      if (o.type === "turn.completed") usage = addUsage(usage, codexUsage(o.usage));
    },
  });
  const out: AgentRunOutput = { ...res };
  if (sessionId) out.sessionId = sessionId;
  if (usage) out.usage = usage;
  return out;
}

// ---------------------------------------------------------------- overlay

/** Isolated CODEX_HOME with our hooks and the user's auth. Harness files (config.toml, AGENTS.md) come from the bundle. */
export async function overlayCodex(_bundle: HarnessBundle, runDir: string): Promise<{ env: Record<string, string>; flags: string[] }> {
  const home = join(isolatedHome(runDir), ".codex");
  await applyChanges([planNestedInstall({ agent: CODEX_AGENT, file: join(home, "hooks.json"), hookCommand: paths().hook, events: CODEX_HOOK_EVENTS, marker: true })], { agent: CODEX_AGENT, dryRun: false, noBackup: true });
  await copyIfExists(join(codexHome(), "auth.json"), join(home, "auth.json"));
  return { env: { CODEX_HOME: home }, flags: [] };
}

// ---------------------------------------------------------------- adapter

function withTrustNote(c: FileChange | undefined, project: boolean): FileChange | undefined {
  if (!c || c.action === "delete") return c;
  return { ...c, summary: `${c.summary}. ${TRUST_NOTE}${project ? " Project hooks also load only when the project's .codex/ layer is trusted." : ""}` };
}

export const codex: Adapter = {
  id: CODEX_AGENT,
  displayName: "Codex CLI",
  tier: "A",
  // 2 (0.1.2): code-mode exec cells parent their commands and count once; one compaction across hooks and backfill.
  // 3 (0.1.2): a hook SessionStart records how Codex was launched (originator, launch) from the rollout.
  // 4 (0.1.2): tool.end records a tool output Codex cut before the model saw it (cut).
  // 5 (0.1.5): a subagent thread's task (the agent mail addressed to it) is its user.message, so it has a title. A tool call that loads a skill names it (payload.skill).
  // 7 (0.1.7): an llm.call with a record written late in it (a stretch of the rollout written at once) has no
  //    durationMs, ttftMs or tokensPerSec.
  // 8 (0.1.5): backfill reads rollout-*.jsonl.zst, the compressed rollouts Codex writes after a week.
  // 9 (0.1.5): a task_complete with an error keeps it as an error event (source api, errorType, errorClass).
  // 10 (0.1.8): a shell call's test.result reads the last jest, vitest, node:test or mocha summary in its output, not the first.
  // 11 (0.1.8): a rollout written inside the --since window is imported whole, not cut at since.
  // 12 (0.1.8): a line holding a raw U+2028 or U+2029 inside a string is read whole, not split and dropped.
  // 13 (0.1.8): a test.result comes only from a command that runs tests (runsTests): a command that prints a log holding a summary (tail, grep, cat, Get-Content) gives none.
  // 14 (0.1.8): a test.result reads the summary of the runner the command names first (node --test: node's own pass and fail lines), and a pytest or cargo summary only at the start of a line, not inside an assertion message, a diff or a printed fixture. A heredoc's body and a log file's name (ci-tsc.log) run no tests.
  // 15 (0.1.8): a session record with no id takes the thread id in the rollout's file name before its session_id,
  //    which a subagent thread shares with its root thread, so the subagent thread stays its own session.
  // 16 (0.1.8): a time out of the Date range (more than 8.64e15 ms from 1970) is read as missing, also an item's own time.
  // 17 (0.1.8): a token count in a usage record that is not a whole number from 0 to 2^53 - 1 (a fraction, a number too large
  //    to be exact, or one below 0) reads as missing before the uncached input is worked out: with no cached count, the whole input is uncached.
  // 18 (0.1.9): a child thread's subagent.end carries the status of its last turn (completed, failed or interrupted), so a
  //    turn_aborted child is a stop, not a failure (core/subagent-failures.ts).
  parseVersion: 18,

  detect() {
    const home = codexHome();
    const file = join(home, "hooks.json");
    return detectAgent({
      bins: ["codex"],
      configDir: home,
      hooked: () => hasOurHooks(CODEX_AGENT, file),
      notes: () => {
        const notes: string[] = [];
        if (featureDisabled()) notes.push(`hooks are disabled in config.toml ([features] hooks = false); coding.sh hooks will not run. Set it to true or delete the line: ${featureDisabledAt()}`);
        if (hasOurHooks(CODEX_AGENT, file)) {
          const untrusted = untrustedHooks(file);
          if (untrusted.length) notes.push(`${untrusted.length} coding.sh hook(s) not trusted yet (${[...new Set(untrusted)].join(", ")}). ${TRUST_NOTE}`);
        }
        return notes;
      },
    });
  },

  async install(opts: InstallOpts) {
    const change = planNestedInstall({ agent: CODEX_AGENT, file: hooksFile(opts), hookCommand: opts.hookCommand, events: CODEX_HOOK_EVENTS, marker: true });
    return applyHookInstall([withTrustNote(change, opts.scope === "project")], { agent: CODEX_AGENT, dryRun: opts.dryRun });
  },

  async uninstall(opts) {
    const file = hooksFile(opts);
    const changes = await applyHookUninstall([planNestedUninstall(CODEX_AGENT, file)], { agent: CODEX_AGENT, dryRun: opts.dryRun });
    // Init made $CODEX_HOME (or .codex/) to hold hooks.json; `uninstall` drops the MCP block in config.toml first.
    // Drop the folder when nothing else is in it, so a bare one does not read as a Codex install.
    if (!opts.dryRun && changes.some((c) => c.action === "delete")) removeEmptyDirs(dirname(file), dirname(file));
    return changes;
  },

  // [mcp_servers.coding-sh] in $CODEX_HOME/config.toml, as a marked block (comments and formatting kept).
  ...mcpInstaller((env) => ({ agent: CODEX_AGENT, file: join(codexHome(env), "config.toml"), format: "toml" })),

  normalize: normalizeCodexLine,
  backfill: backfillCodex,
  // The rollouts are the capture path while our hooks can't fire:
  // - no hooks in $CODEX_HOME/hooks.json (never inited, or project hooks
  //   only): import every rollout, as Claude Code does before `init`. Imports
  //   key on the session id, so a session a project hook also captured is not
  //   doubled. No sessions folder: nothing to read.
  // - our hooks there but not approved in /hooks, or [features] hooks = false:
  //   Codex skips them; import from the install time.
  tailWhenUnhooked: () => {
    const home = codexHome();
    const file = join(home, "hooks.json");
    if (!hasOurHooks(CODEX_AGENT, file)) return existsSync(join(home, "sessions")) || existsSync(join(home, "archived_sessions")) ? {} : false;
    if (!featureDisabled() && untrustedHooks(file).length === 0) return false;
    const since = installRecord(file)?.ts;
    return since !== undefined ? { since } : {};
  },
  run: runCodex,
  canResume: true,
  overlay: overlayCodex,

  harnessFiles() {
    return {
      project: ["AGENTS.md", "AGENTS.override.md", "**/AGENTS.md", ".codex/config.toml", ".codex/hooks.json", ".codex/prompts/**", ".codex/skills/**", ".agents/skills/**"],
      user: ["~/.codex/AGENTS.md", "~/.codex/AGENTS.override.md", "~/.codex/config.toml", "~/.codex/prompts/**", "~/.codex/skills/**", "~/.agents/skills/**"],
    };
  },
};

/** The command we install for one event (exported for tests). */
export const codexHookCommand = (hookPath: string, event: string) => buildHookCommand(hookPath, CODEX_AGENT, event);
