// OTLP spans and log records → coding.sh/trace AgentEvents.
//
// Dialects understood (first match wins per field):
//   OTel GenAI semconv   gen_ai.operation.name, gen_ai.request/response.model,
//                        gen_ai.usage.*, gen_ai.agent.name, gen_ai.tool.*,
//                        gen_ai.input/output.messages, legacy gen_ai.prompt/
//                        gen_ai.completion (attributes, flattened, or span events)
//   OpenInference        openinference.span.kind, llm.model_name, llm.token_count.*,
//                        llm.input/output_messages.*, input.value/output.value, tool.*
//   Vercel AI SDK        ai.* (ai.generateText[.doGenerate], ai.toolCall, ai.usage.*)
//   Claude Code / Codex / Gemini CLI log events (claude_code.api_request, …)
//
// Span → events (slot numbers are part of the event id, keep them stable):
//   root span (no parent)   0 session.start · 1 turn.end · 2 user.message (root input)
//                           6 session.end (only when the session is the trace)
//   model call (llm)        0 llm.call (usage, model, durationMs) · 3 assistant.message (text)
//                           The newest user message of a model call under an agent span (an
//                           invoke_agent > chat trace with the content on the chat span) is that
//                           agent's prompt: it takes the nearest subagent's slot 8 id, or the root's
//                           slot 2 id, and the agent span's start time. The agent's own input, or
//                           the earliest call's, wins in the batch and ingest keeps one. When the
//                           agent span has not arrived yet, the prompt is held (SpanTree.holdPrompt).
//                           A subagent's answer that repeats its last call's answer is shown once.
//   tool                    0 tool.start · 1 tool.end
//   agent (non-root)        0 subagent.start · 1 subagent.end (parent session)
//                           7 session.start · 8 user.message · 9 assistant.message
//                           10 session.end (child session, see childSessionId)
//   anything else           0 span { name, spanKind, scope, ok, attributes }
//   span events             100+i error (for "exception")
//   A root span that is itself a model/tool call keeps its own events in slots 4/5 (and 3).
//   A Vercel AI SDK loop that arrived before the ai.toolCall that runs it is mapped again as a
//   subagent once the tool call arrives; Rehome.replace swaps its stored events.
//   A span with coding_sh.sdk_parent = true has a coding.sh SDK trace() or step span as its
//   parent, which the SDK sends as events, never as a span (see sdkParented). It is a step of
//   that trace's turn: an agent span maps as "anything else", not as a subagent, and nothing
//   waits for its parent.
//
// Session = trace, unless a span (or its trace, or its resource) carries a
// conversation id (gen_ai.conversation.id, session.id, langfuse.session.id, ai.telemetry.metadata.sessionId);
// then every trace of that conversation is a turn of one session. Spans under a
// nested agent span go to that subagent's child session instead (childSessionId).
//
// Usage is only taken from model-call spans: agent/chain spans (invoke_agent,
// ai.generateText) often repeat the sum of their children, and counting both
// would double the session's tokens. Their reported totals stay in payload.
import type { AgentEvent, AgentId, BlobRef, EventKind, Usage, UsageNumberKey } from "../schema/index.ts";
import { SCHEMA_VERSION } from "../schema/index.ts";
import { hashParts, sha256Hex } from "../core/ids.ts";
import { MAX_DATE_MS } from "../core/dates.ts";
import { noteBlobHits, type RedactionTally, type Redactor, redactBlobValue, redactionTally } from "../core/redact.ts";
import { geoValue, tierValue, tokenCount } from "../core/pricing.ts";
import { WEIGHTS_CHECKPOINT_ATTRS, WEIGHTS_CHECKPOINT_KIND, WEIGHTS_EDIT_ATTRS, WEIGHTS_EDIT_KIND, weightsCheckpointOf, weightsEditOf } from "../core/weights.ts";
import { anthropicPriceHints } from "../adapters/_shared/normalize.ts";
import type { Seen } from "../proxy/blocks.ts";
import { type DurableTag, durableOf, durableSessionId } from "./durable.ts";
import { pageRaw } from "./raw.ts";
import {
  type Attrs,
  nanosDiffMs,
  nanosToMs,
  type OtelLogRecord,
  type OtelScope,
  type OtelSpan,
  type OtelValue,
  type ResourceLogs,
  type ResourceSpans,
  STATUS_CODE,
  unsetTime,
} from "./model.ts";

export interface MapContext {
  maxInlineBytes: number;
  /** Stores content as a blob; returns its ref. */
  blob(data: string | Uint8Array): Promise<BlobRef>;
  /** Remembers trace → conversation session across batches (spans of one trace arrive in pieces). */
  traceSessions?: TraceSessionMap;
  /** Remembers span ancestry across batches, so a subagent's descendants find it (see SpanTree). */
  spanTree?: SpanTree;
  /** Keep the normalized source span/log as blobs[0] (default true). */
  keepRaw?: boolean;
  /**
   * Store a model call's input history in a kept source span or details log record
   * once, as blocks shared across calls (otel/raw.ts). Default true; false keeps
   * the whole document in one blob, as before.
   */
  pageHistory?: boolean;
  /** Blocks known stored, whose puts the history paging skips (proxy/blocks.ts RecentBlobs). */
  seen?: Seen;
  /**
   * Which refs the blob store holds, to confirm those `seen` remembers before a put is
   * skipped (another process may have deleted one). Without it they are put again.
   */
  has?: (refs: string[]) => Promise<boolean[]>;
  /**
   * Redacts what goes into a blob before it is serialized: each string of a source
   * span or log record, or of an oversize structured value, on its own, and a
   * string that holds a JSON document as that document. The JSON text is not
   * enough: a `NAME=value` line after an escaped newline and a JSON field inside
   * a JSON string no longer match there. Undefined: blobs are stored as given.
   */
  redactor?: Redactor;
  /**
   * Enrichment hook, called once per span after the built-in mapping. This is
   * where framework integrations plug in, e.g. src/integrations/eve's
   * `enrichFromEve(span, events)`. Return a replacement event list, or mutate
   * `events` in place and return nothing. Keep event ids deterministic
   * (derive new ones with spanEventId) so re-posted spans stay idempotent.
   * A throw rejects the span (counted in partial_success).
   */
  enrichSpan?: SpanEnricher;
}

export interface SpanEnrichInfo {
  resource: Attrs;
  scope: OtelScope;
  sessionId: string;
  agent: AgentId;
}

export type SpanEnricher = (span: OtelSpan, events: AgentEvent[], info: SpanEnrichInfo) => AgentEvent[] | void | Promise<AgentEvent[] | void>;

export interface MapResult {
  events: AgentEvent[];
  /**
   * Spans that arrived after descendants stored earlier (a subagent's model and tool spans exported
   * before its invoke_agent span): see Rehome. Traces only.
   */
  rehome?: Rehome[];
  /** Spans/log records that could not be mapped (counted in partial_success). */
  rejected: number;
  errors: string[];
}

/** AgentEvent.source for events mapped from OTLP spans / log records (ingest dedupe keys on it). */
export const SPAN_SOURCE = "otel-span";
export const LOG_SOURCE = "otel-log";

/**
 * Bounded LRU of traceId → conversation session id. The receiver persists new
 * entries (takeDirty) to the index kv and seeds misses from it, so a trace
 * whose spans straddle a receiver restart still lands in its conversation.
 */
export class TraceSessionMap {
  private readonly map = new Map<string, string>();
  private readonly dirty = new Map<string, string>();
  private readonly max: number;
  constructor(max = 10_000) {
    this.max = max;
  }
  get(traceId: string): string | undefined {
    const v = this.map.get(traceId);
    if (v !== undefined) {
      this.map.delete(traceId);
      this.map.set(traceId, v);
    }
    return v;
  }
  has(traceId: string): boolean {
    return this.map.has(traceId);
  }
  set(traceId: string, sessionId: string): void {
    if (this.map.get(traceId) !== sessionId) this.dirty.set(traceId, sessionId);
    this.seed(traceId, sessionId);
  }
  /** Set without marking the entry for persistence (it came from storage). */
  seed(traceId: string, sessionId: string): void {
    this.map.delete(traceId);
    this.map.set(traceId, sessionId);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
  /** Entries set since the last call. */
  takeDirty(): [string, string][] {
    const out = [...this.dirty];
    this.dirty.clear();
    return out;
  }
}

/** What the mapper needs to know about a span to route its descendants. */
export interface SpanNode {
  parentSpanId?: string;
  /** A nested (non-root) agent span: it has a child session. */
  subagent: boolean;
  /** A root agent span (invoke_agent): a model call under it gives the turn its prompt. */
  turn?: boolean;
  /** A durable-workflow replay span: model calls under it were made before (see durable.ts). */
  replay?: boolean;
  /** A Vercel AI SDK ai.toolCall span: an ai.streamText & co. under it is a subagent (vercelSubagent). */
  aiTool?: boolean;
  /** An agent span's (turn or subagent) start, in ms: a prompt a model call under it gives its session sits there. */
  startMs?: number;
  /** An agent span's session (for a subagent, the session that dispatched it) and whether it is a conversation, once mapped. */
  sessionId?: string;
  conversation?: boolean;
}

/** A span kept to map again once its parent arrives (a Vercel AI SDK loop whose ai.toolCall came later). */
export interface HeldSpan {
  span: OtelSpan;
  resource: Attrs;
  scope: OtelScope;
}

/** A model call's prompt whose agent span (turn root or subagent) was not known yet: given to that span's session once it is. */
interface HeldPrompt {
  event: AgentEvent;
  parentSpanId: string;
  /** The model call's start: the earliest call's prompt wins. */
  callStart: number;
}

/** Sets `k` in a bounded insertion-ordered map, dropping the oldest entry past `max`. */
function bounded<K, V>(map: Map<K, V>, k: K, v: V, max: number): void {
  map.delete(k);
  map.set(k, v);
  if (map.size > max) map.delete(map.keys().next().value!);
}

/** Short hash of a reply, to tell an agent span's result from its model calls' replies without keeping the text. */
const replyHash = (text: string): string => sha256Hex(text).slice(0, 24);

/**
 * Bounded LRU of `${traceId}:${spanId}` → SpanNode for spans already mapped,
 * so a span whose subagent ancestor came in an earlier batch is still routed
 * into that subagent's session. In memory only: ancestry lost to a receiver
 * restart just leaves descendants in the parent session.
 */
export class SpanTree {
  private readonly map = new Map<string, SpanNode>();
  /** Parents that spans already seen name but that have not arrived (`${traceId}:${spanId}`). */
  private readonly waiting = new Set<string>();
  /** Traces with spans already mapped. */
  private readonly traces = new Set<string>();
  private readonly max: number;
  constructor(max = 50_000) {
    this.max = max;
  }
  /** Records that spans of `traceId` were mapped; true when an earlier call already had. */
  noteTrace(traceId: string): boolean {
    const had = this.traces.delete(traceId);
    this.traces.add(traceId);
    if (this.traces.size > this.max) this.traces.delete(this.traces.values().next().value!);
    return had;
  }
  /** A span seen named `spanId` as its parent before it arrived. */
  wait(traceId: string, spanId: string): void {
    const k = `${traceId}:${spanId}`;
    this.waiting.delete(k);
    this.waiting.add(k);
    if (this.waiting.size > this.max) this.waiting.delete(this.waiting.values().next().value!);
  }
  /** True once if earlier spans were waiting for `spanId`. */
  takeWaiting(traceId: string, spanId: string): boolean {
    return this.waiting.delete(`${traceId}:${spanId}`);
  }
  get(traceId: string, spanId: string): SpanNode | undefined {
    return this.map.get(`${traceId}:${spanId}`);
  }
  set(traceId: string, spanId: string, node: SpanNode): void {
    bounded(this.map, `${traceId}:${spanId}`, node, this.max);
  }

  // Loop spans (ai.streamText & co.) whose parent had not arrived, by `${traceId}:${parentSpanId}`.
  private readonly loops = new Map<string, HeldSpan[]>();
  // Model-call prompts whose agent span was not known, by trace.
  private readonly prompts = new Map<string, HeldPrompt[]>();
  // Reply hashes of model calls by `${traceId}:${parentSpanId}`, and the result hash an agent span stored as its child's reply.
  private readonly replies = new Map<string, Set<string>>();
  private readonly results = new Map<string, string>();
  /** Fewer held spans and prompts than nodes: they hold content. */
  private get heldMax(): number {
    return Math.max(1, Math.floor(this.max / 25));
  }
  holdLoop(traceId: string, parentSpanId: string, held: HeldSpan): void {
    const k = `${traceId}:${parentSpanId}`;
    const list = this.loops.get(k) ?? [];
    if (!list.some((h) => h.span.spanId === held.span.spanId)) list.push(held);
    bounded(this.loops, k, list, this.heldMax);
  }
  /** Loop spans held for `spanId` as their parent (once). */
  takeLoops(traceId: string, spanId: string): HeldSpan[] {
    const k = `${traceId}:${spanId}`;
    const list = this.loops.get(k);
    if (list) this.loops.delete(k);
    return list ?? [];
  }
  holdPrompt(traceId: string, p: HeldPrompt): void {
    const list = this.prompts.get(traceId) ?? [];
    if (list.length < 64) list.push(p);
    bounded(this.prompts, traceId, list, this.heldMax);
  }
  takePrompts(traceId: string): HeldPrompt[] {
    const list = this.prompts.get(traceId);
    if (list) this.prompts.delete(traceId);
    return list ?? [];
  }
  /** A model call under `parentSpanId` replied `text`. */
  noteReply(traceId: string, parentSpanId: string, text: string): void {
    const k = `${traceId}:${parentSpanId}`;
    const set = this.replies.get(k) ?? new Set<string>();
    set.add(replyHash(text));
    bounded(this.replies, k, set, this.max);
  }
  /** A model call right under `spanId` replied `text`. */
  replied(traceId: string, spanId: string, text: string): boolean {
    return this.replies.get(`${traceId}:${spanId}`)?.has(replyHash(text)) === true;
  }
  /** Agent span `spanId` stored `text` as its child session's reply. */
  noteResult(traceId: string, spanId: string, text: string): void {
    bounded(this.results, `${traceId}:${spanId}`, replyHash(text), this.max);
  }
  resultIs(traceId: string, spanId: string, text: string): boolean {
    return this.results.get(`${traceId}:${spanId}`) === replyHash(text);
  }
}

/**
 * A span that earlier spans were waiting for has arrived and puts some of them under a subagent:
 * stored events of `traceId` in session `from` whose span now resolves to a subagent belong to that
 * subagent's child session (see rehomeTarget, rehomeStored in receiver.ts).
 */
export interface Rehome {
  traceId: string;
  /** The session those earlier spans were stored in. */
  from: string;
  /**
   * The conversation the trace turned out to belong to: a span that names it (often the root, which
   * a batching exporter sends last) arrived after spans of the trace were stored in the trace's own
   * session (`from`, the trace id). Every event of the trace there moves to it, or to a subagent's session.
   */
  to?: string;
  /**
   * Events of a span mapped again now that its parent says what it is (a Vercel AI SDK loop whose ai.toolCall
   * came later is a subagent): a stored event of `from` with one of their ids is replaced by it, since ingest
   * keeps the stored copy of an id. The rest of them are new ids and are stored as usual.
   */
  replace?: AgentEvent[];
}

/**
 * Where a stored event of session `from` belongs now that the span tree knows more: the child session
 * of its nearest enclosing subagent, else the conversation the trace joined (Rehome.to). Undefined when
 * it stays (no known subagent above it and no conversation, or not in `from`).
 */
export function rehomeTarget(tree: SpanTree, e: AgentEvent, r: Rehome): { sessionId: string; subagentId?: string; turnId?: string } | undefined {
  if (e.sessionId !== r.from || e.traceId !== r.traceId) return undefined;
  const node = e.spanId ? tree.get(r.traceId, e.spanId) : undefined;
  const sub = node ? enclosingSubagent(tree, r.traceId, node.parentSpanId) : undefined;
  if (sub) return { sessionId: childSessionId(r.traceId, sub), subagentId: sub };
  // In a conversation each trace is a turn (as mapSpan tags it).
  if (!r.to || r.to === r.from) return undefined;
  const at: { sessionId: string; subagentId?: string; turnId?: string } = { sessionId: r.to, turnId: r.traceId };
  if (e.subagentId) at.subagentId = e.subagentId;
  return at;
}

/** Index kv key of a persisted trace → conversation entry (defined apart, for the spool ingest). */
export { traceKvKey } from "./ingest-shared.ts";

// ---------------------------------------------------------------- attribute helpers

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** First non-empty string among keys (numbers are stringified). */
function str(a: Attrs, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = a[k];
    if (typeof v === "string" && v !== "") return v;
    if (typeof v === "number") return String(v);
  }
  return undefined;
}

/** First finite number among keys; numeric strings count. */
function num(a: Attrs, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = a[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

/**
 * First token count among keys (pricing.ts tokenCount): a whole number from 0 to 2^53 - 1, as a
 * number or as numeric text. Any other value is skipped, as an absent key is: a count below 0,
 * a fraction, or one too large to read exactly.
 */
function tokens(a: Attrs, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = a[k];
    const n = tokenCount(typeof v === "string" && v.trim() !== "" ? Number(v) : v);
    if (n !== undefined) return n;
  }
  return undefined;
}

/**
 * First cost in USD among keys: a finite number from 0 up, as a number or as numeric text. Any
 * other value is skipped, as an absent key is.
 */
function usd(a: Attrs, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = num(a, k);
    if (v !== undefined && v >= 0) return v;
  }
  return undefined;
}

function bool(a: Attrs, ...keys: string[]): boolean | undefined {
  for (const k of keys) {
    const v = a[k];
    if (typeof v === "boolean") return v;
    if (v === "true" || v === "1" || v === 1) return true;
    if (v === "false" || v === "0" || v === 0) return false;
  }
  return undefined;
}

function first(a: Attrs, ...keys: string[]): OtelValue | undefined {
  for (const k of keys) {
    const v = a[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

/** Parses JSON-looking strings; anything else is returned unchanged. */
function maybeJson(v: OtelValue | undefined): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

/** Lowercase, words joined by "-": "Ünïcode Bot" → "unicode-bot", "客服" stays "客服". Letters and digits of any script are kept. */
export function kebab(s: string): string {
  // NFKD splits an accented letter into the letter and a combining accent (U+0300-036F), which goes; other marks (Devanagari vowel signs) stay.
  const plain = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase();
  return [...plain.replace(/[^\p{L}\p{N}\p{M}]+/gu, "-").replace(/^-+|-+$/g, "")].slice(0, 64).join("").replace(/-+$/, "");
}

// ---------------------------------------------------------------- agent detection

const KNOWN: [RegExp, AgentId][] = [
  [/^claude[-_ .]?code|^com\.anthropic\.claude[-_]code/i, "claude-code"],
  [/^codex/i, "codex"],
  [/^gemini[-_ ]?cli/i, "gemini-cli"],
  [/^opencode/i, "opencode"],
  [/^goose/i, "goose"],
  [/^(github[-_ ]?)?copilot[-_ ]?cli/i, "copilot-cli"],
  [/^cursor([-_ ]?(agent|cli))?$/i, "cursor"],
  [/^(factory[-_ ]?)?droid$/i, "droid"],
  [/^amp$/i, "amp"],
  [/^aider/i, "aider"],
  // Devin CLI: service.name "devin-local", log scope "ai.devin.local.events".
  [/^devin(?:[-_ ]?(?:local|cli))?$|^ai\.devin\./i, "devin"],
];

/** Log event-name prefixes that identify an agent (claude_code.api_request → claude-code). */
const EVENT_PREFIX: [string, AgentId][] = [
  ["claude_code.", "claude-code"],
  ["gemini_cli.", "gemini-cli"],
  ["codex.", "codex"],
];

/**
 * Agent id for a resource: a known agent when service.name / scope name
 * identify one, else the kebab-cased service.name, else "otel".
 */
export function detectAgent(resource: Attrs, scope?: OtelScope, eventName?: string): AgentId {
  const service = str(resource, "service.name");
  const main = str(resource, "gen_ai.main_agent.name");
  for (const [re, id] of KNOWN) if ((service && re.test(service)) || (scope?.name && re.test(scope.name))) return id;
  if (eventName) for (const [p, id] of EVENT_PREFIX) if (eventName.startsWith(p)) return id;
  // GenAI semconv: the process's top-level agent names it better than the service does.
  const named = main ? kebab(main) : undefined;
  if (named) return named;
  if (service && !service.startsWith("unknown_service")) {
    const k = kebab(service);
    if (k) return k;
  }
  return "otel";
}

// ---------------------------------------------------------------- span classification

export type SpanClass = "llm" | "embedding" | "tool" | "agent" | "other";

const VERCEL_LLM = /^ai\.(generateText|streamText|generateObject|streamObject)\.do(Generate|Stream)$/;
const VERCEL_EMBED = /^ai\.embed(Many)?(\.doEmbed)?$/;
const VERCEL_LOOP = /^ai\.(generateText|streamText|generateObject|streamObject)$/;
const vercelOp = (span: OtelSpan): string => str(span.attributes, "ai.operationId") ?? span.name;
/**
 * Vercel AI SDK: the loop around model calls (ai.streamText & co.) run by a tool's execute, a child of an
 * ai.toolCall span. That is the SDK's subagent pattern, so the loop is a nested agent with its own session.
 */
const vercelSubagent = (span: OtelSpan, parentIsToolCall: boolean): boolean => parentIsToolCall && VERCEL_LOOP.test(vercelOp(span));
/** A span's start in ms (its end when the start is unset), as its first event's ts. */
const spanStartMs = (span: OtelSpan): number => nanosToMs(unsetTime(span.startTimeUnixNano) ? span.endTimeUnixNano : span.startTimeUnixNano);

/** Claude Code's beta trace spans (CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1). */
const CLAUDE_CODE_SPANS: Record<string, SpanClass> = {
  "claude_code.llm_request": "llm",
  "claude_code.tool": "tool",
  "claude_code.interaction": "other",
};

/** A provider name as stored: semconv-genai v0.1.0 renamed mistral_ai to mistral. */
const providerName = (p: string | undefined): string | undefined => (p === "mistral_ai" ? "mistral" : p);

/** An MCP tool call's failure (semconv-genai v0.1.0: rpc.status_code, older rpc.response.status_code): any code but OK or 0. */
function rpcError(a: Attrs): string | undefined {
  const code = str(a, "rpc.status_code", "rpc.response.status_code");
  return code && code !== "OK" && code !== "0" ? `rpc status ${code}` : undefined;
}

/**
 * The coding.sh SDKs set coding_sh.sdk_parent on a span that would be a root inside trace()
 * (aiSdkTracer() in TypeScript, coding_sh.otel in Python): its parent is the trace's root or step
 * span, sent as native events.
 */
const sdkParented = (span: OtelSpan): boolean => !!span.parentSpanId && bool(span.attributes, "coding_sh.sdk_parent") === true;

export function classifySpan(span: OtelSpan): SpanClass {
  const a = span.attributes;
  const cc = CLAUDE_CODE_SPANS[str(a, "span.type") ?? span.name];
  if (cc) return cc;
  if (span.name.startsWith("claude_code.")) return "other"; // tool.execution, tool.blocked_on_user, hook
  const op = str(a, "gen_ai.operation.name")?.toLowerCase();
  if (op) {
    if (op === "chat" || op === "text_completion" || op === "generate_content" || op === "completion") return "llm";
    if (op === "embeddings" || op === "embedding") return "embedding";
    if (op === "execute_tool") return "tool";
    // semconv-genai v0.1.0 merged invoke_workflow into invoke_agent (an internal agent span); the operation name stays.
    if (op === "invoke_agent" || op === "create_agent" || op === "invoke_workflow") return "agent";
    return "other"; // agent_step, plan, retrieval, memory ops, …
  }
  const oi = str(a, "openinference.span.kind")?.toUpperCase();
  if (oi) {
    if (oi === "LLM") return "llm";
    if (oi === "EMBEDDING") return "embedding";
    if (oi === "TOOL") return "tool";
    if (oi === "AGENT") return "agent";
    return "other"; // CHAIN, RETRIEVER, RERANKER, GUARDRAIL, EVALUATOR, PROMPT, DECISION
  }
  const ls = str(a, "langsmith.span.kind")?.toLowerCase();
  if (ls === "llm") return "llm";
  if (ls === "tool") return "tool";
  if (ls === "embedding") return "embedding";
  const vop = str(a, "ai.operationId") ?? span.name;
  if (VERCEL_LLM.test(vop)) return "llm";
  if (vop === "ai.toolCall") return "tool";
  if (VERCEL_EMBED.test(vop)) return vop.endsWith(".doEmbed") || !a["ai.operationId"] ? "embedding" : "other";
  if (vop.startsWith("ai.")) return "other"; // ai.generateText & co. are the loop around model calls
  if (first(a, "gen_ai.tool.name", "tool.name") !== undefined) return "tool";
  if (first(a, "gen_ai.request.model", "gen_ai.response.model", "llm.model_name") !== undefined) return "llm";
  return "other";
}

// ---------------------------------------------------------------- message extraction

interface Msg {
  role?: string;
  text: string;
}

const ROLE_ALIASES: Record<string, string> = { human: "user", ai: "assistant", model: "assistant", bot: "assistant" };
const normRole = (r: unknown): string | undefined => (typeof r === "string" && r ? (ROLE_ALIASES[r.toLowerCase()] ?? r.toLowerCase()) : undefined);

function contentText(c: unknown, depth = 0): string {
  if (depth > 8 || c === null || c === undefined) return "";
  if (typeof c === "string") return c;
  if (typeof c === "number" || typeof c === "boolean") return String(c);
  if (Array.isArray(c)) return c.map((p) => contentText(p, depth + 1)).filter(Boolean).join("\n");
  if (isObj(c)) {
    // Parts: { type: "text", text } (OpenAI/Vercel), { type: "text", content } (semconv), { text } (Gemini).
    const type = typeof c.type === "string" ? c.type : undefined;
    if (type && !/text|output_text|input_text/.test(type)) return "";
    for (const k of ["text", "content", "value"]) if (c[k] !== undefined) return contentText(c[k], depth + 1);
  }
  return "";
}

function msgFromObj(o: Record<string, unknown>, depth: number): Msg[] {
  // contentText reads no text past depth 8: a message at depth 8 keeps its role without its text, and
  // past it no message is read.
  if (depth > 8) return [];
  if (isObj(o.kwargs)) return msgFromObj({ ...o.kwargs, role: o.kwargs.role ?? o.kwargs.type }, depth + 1); // LangChain serialized
  if (isObj(o.message) && !("role" in o)) return msgFromObj(o.message, depth + 1); // gen_ai.choice body, OpenAI choices
  const role = normRole(o.role ?? (typeof o.type === "string" && /^(human|ai|user|assistant|system|tool)$/.test(o.type) ? o.type : undefined));
  const text = contentText(o.parts ?? o.content ?? o.text, depth + 1);
  return text || role ? [{ ...(role ? { role } : {}), text }] : [];
}

/** Best-effort list of chat messages from any of the dialects' shapes. */
function messagesFrom(v: unknown, parseJson: boolean, depth = 0): Msg[] {
  if (depth > 6 || v === null || v === undefined) return [];
  if (typeof v === "string") {
    if (parseJson) {
      const parsed = maybeJson(v);
      if (parsed !== v) {
        const m = messagesFrom(parsed, false, depth + 1);
        if (m.length) return m;
      }
    }
    return v.trim() ? [{ text: v }] : [];
  }
  if (Array.isArray(v)) return v.flatMap((x) => messagesFrom(x, parseJson, depth + 1));
  if (isObj(v)) {
    if (Array.isArray(v.messages)) return messagesFrom(v.messages, false, depth + 1);
    if (Array.isArray(v.choices)) return messagesFrom(v.choices, false, depth + 1);
    if (Array.isArray(v.input) && !("role" in v)) return messagesFrom(v.input, false, depth + 1); // OpenAI Responses
    if (Array.isArray(v.output) && !("role" in v)) return messagesFrom(v.output, false, depth + 1);
    if (typeof v.prompt === "string" && !("role" in v)) return [{ role: "user", text: v.prompt }]; // Vercel ai.prompt
    if (typeof v.input === "string" && !("role" in v)) return [{ role: "user", text: v.input }];
    return msgFromObj(v, depth);
  }
  return [];
}

/** Flattened lists: `${prefix}.{i}.role` / `.content` / `.message.role` / `.message.contents.{j}.message_content.text`. */
function flattened(a: Attrs, prefix: string): Msg[] {
  const byIndex = new Map<number, Record<string, OtelValue>>();
  const head = `${prefix}.`;
  for (const [k, v] of Object.entries(a)) {
    if (!k.startsWith(head)) continue;
    const m = /^(\d+)\.(.+)$/.exec(k.slice(head.length));
    if (!m) continue;
    const i = Number(m[1]);
    let rec = byIndex.get(i);
    if (!rec) byIndex.set(i, (rec = {}));
    rec[m[2]!] = v;
  }
  return [...byIndex.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([, rec]) => {
      const role = normRole(rec["message.role"] ?? rec.role);
      let text = contentText(rec["message.content"] ?? rec.content);
      if (!text) {
        text = Object.entries(rec)
          .filter(([k, v]) => typeof v === "string" && /(^|\.)(text|message_content\.text)$/.test(k))
          .map(([, v]) => v as string)
          .join("\n");
      }
      return { ...(role ? { role } : {}), text };
    })
    .filter((m) => m.text || m.role);
}

function eventMessages(span: OtelSpan, names: string[], keys: string[]): Msg[] {
  const out: Msg[] = [];
  for (const e of span.events) {
    if (!names.includes(e.name)) continue;
    for (const k of keys) {
      const v = e.attributes[k];
      if (v !== undefined) out.push(...messagesFrom(v, true));
    }
  }
  return out;
}

// GenAI semconv: the opt-in content event of a model call carries the messages as its attributes.
const DETAILS_EVENTS = ["gen_ai.client.inference.operation.details", "gen_ai.client.operation.details"];

function inputMessages(a: Attrs, span?: OtelSpan): Msg[] {
  let m = messagesFrom(first(a, "gen_ai.input.messages", "gen_ai.prompt", "ai.prompt.messages", "ai.prompt"), true);
  if (!m.length) m = flattened(a, "llm.input_messages");
  if (!m.length) m = flattened(a, "gen_ai.prompt");
  if (!m.length) m = messagesFrom(first(a, "input.value"), str(a, "input.mime_type") !== "text/plain");
  if (!m.length && span) {
    m = eventMessages(span, DETAILS_EVENTS, ["gen_ai.input.messages"]);
    if (!m.length) m = eventMessages(span, ["gen_ai.content.prompt"], ["gen_ai.prompt"]);
    if (!m.length) m = eventMessages(span, ["gen_ai.user.message", "gen_ai.system.message"], ["content", "gen_ai.event.content"]);
  }
  return m;
}

function outputMessages(a: Attrs, span?: OtelSpan): Msg[] {
  let m = messagesFrom(first(a, "gen_ai.output.messages", "gen_ai.completion"), true);
  if (!m.length) m = flattened(a, "llm.output_messages");
  if (!m.length) m = flattened(a, "gen_ai.completion");
  if (!m.length) {
    const t = str(a, "ai.response.text");
    if (t) m = [{ role: "assistant", text: t }];
  }
  if (!m.length) m = messagesFrom(first(a, "output.value", "ai.response.object"), str(a, "output.mime_type") !== "text/plain");
  if (!m.length && span) {
    m = eventMessages(span, DETAILS_EVENTS, ["gen_ai.output.messages"]);
    if (!m.length) m = eventMessages(span, ["gen_ai.content.completion"], ["gen_ai.completion"]);
    if (!m.length) m = eventMessages(span, ["gen_ai.choice"], ["message", "content", "gen_ai.event.content"]);
  }
  return m;
}

/** The newest user turn (the prompt that started this call). */
function userText(msgs: Msg[]): string | undefined {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]!.role === "user" && msgs[i]!.text) return msgs[i]!.text;
  if (msgs.some((m) => m.role)) return undefined;
  return msgs.map((m) => m.text).filter(Boolean).join("\n") || undefined;
}

function assistantText(msgs: Msg[]): string | undefined {
  return msgs.filter((m) => !m.role || m.role === "assistant").map((m) => m.text).filter(Boolean).join("\n") || undefined;
}

// ---------------------------------------------------------------- usage & model

// Usage.inputTokens is the UNCACHED input only (adapters/_shared/normalize.ts
// openaiUsage), so in + cacheRead + cacheWrite is the whole prompt.
//   Totals (include cached): OTel GenAI semconv gen_ai.usage.input_tokens,
//   OpenInference llm.token_count.prompt, AI SDK ai.usage.inputTokens. Their
//   cache parts (same namespaces) are subtracted.
//   Agent log attributes (Claude Code's input_tokens + cache_read_tokens,
//   Anthropic semantics; Codex / Gemini CLI input_token_count) are kept as is,
//   matching how the transcript adapters store the same agents.
// Each count is read with tokens(): one that is not a whole number from 0 to 2^53 - 1 is
// absent, so it is neither stored nor subtracted (a total of -500 is no input, not 0).
const INPUT_TOTAL = ["gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.token_count.prompt", "ai.usage.inputTokens", "ai.usage.promptTokens"];
const CACHE_READ = ["gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_read_input_tokens", "llm.token_count.prompt_details.cache_read", "ai.usage.cachedInputTokens", "ai.usage.inputTokenDetails.cacheReadTokens"];
const CACHE_WRITE = ["gen_ai.usage.cache_write.input_tokens", "gen_ai.usage.cache_creation.input_tokens", "gen_ai.usage.cache_creation_input_tokens", "llm.token_count.prompt_details.cache_write", "ai.usage.inputTokenDetails.cacheWriteTokens"];
// Reasoning (thinking) tokens, a part of the output tokens: GenAI semconv, OpenInference, AI SDK
// (v5 reasoningTokens, v6+ outputTokenDetails), Codex sse_event, Gemini CLI api_response.
const REASONING = [
  "gen_ai.usage.reasoning.output_tokens",
  "gen_ai.usage.reasoning_tokens",
  "llm.token_count.completion_details.reasoning",
  "ai.usage.reasoningTokens",
  "ai.usage.outputTokenDetails.reasoningTokens",
  "reasoning_token_count",
  "thoughts_token_count",
];
/** Reasoning tokens a model call reports (payload.reasoningTokens, as the gateway and the OTLP sink name it); 0 is none. */
const reasoningTokens = (a: Attrs): number | undefined => {
  const v = tokens(a, ...REASONING);
  return v !== undefined && v > 0 ? v : undefined;
};
// Cache counts that mean "none" when 0: semconv usage counters record only positive
// contributions, and the transcript adapters leave a zero cache count out, so a
// reported 0 is omitted (Usage stays deep-equal across exporter versions).
const OMIT_ZERO = new Set<UsageNumberKey>(["cacheReadTokens", "cacheWriteTokens"]);

function usageOf(a: Attrs): Usage | undefined {
  const u: Usage = {};
  const set = (k: UsageNumberKey, v: number | undefined) => {
    if (v !== undefined && (v > 0 || (v === 0 && !OMIT_ZERO.has(k)))) u[k] = v;
  };
  const total = tokens(a, ...INPUT_TOTAL);
  const read = tokens(a, ...CACHE_READ);
  const write = tokens(a, ...CACHE_WRITE);
  if (total !== undefined) {
    // AI SDK v6 also reports the uncached part itself.
    set("inputTokens", tokens(a, "ai.usage.inputTokenDetails.noCacheTokens") ?? Math.max(0, total - (read ?? 0) - (write ?? 0)));
  } else {
    set("inputTokens", tokens(a, "input_tokens", "input_token_count"));
  }
  set("outputTokens", tokens(a, "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.token_count.completion", "ai.usage.outputTokens", "ai.usage.completionTokens", "output_tokens", "output_token_count"));
  set("cacheReadTokens", read ?? tokens(a, "cache_read_tokens", "cached_content_token_count", "cached_token_count"));
  // Claude Code api_request: cache_creation_tokens, else its 5-minute + 1-hour split.
  const m5 = tokens(a, "cache_creation_5m_tokens");
  const h1 = tokens(a, "cache_creation_1h_tokens");
  set("cacheWriteTokens", write ?? tokens(a, "cache_creation_tokens") ?? (m5 || h1 ? tokenCount((m5 ?? 0) + (h1 ?? 0)) : undefined));
  set("costUsd", usd(a, "gen_ai.usage.cost", "llm.cost.total", "coding_sh.cost_usd", "cost_usd"));
  return Object.keys(u).length ? u : undefined;
}

// ---------------------------------------------------------------- skills, compaction, agents

/** Names agents put in place of a user-defined skill or agent unless detailed logging is on (Claude Code). */
const PLACEHOLDER_NAMES = new Set(["custom_skill", "custom", "third-party", "third_party"]);

/**
 * The skill a span or log record names: GenAI semconv gen_ai.skill.name, Claude Code's
 * skill_name (Skill tool spans) and skill.name (api_request attribution, skill_activated),
 * Codex's skill.name (codex.skill_invocation). Redaction placeholders are no name.
 */
function skillTag(a: Attrs): string | undefined {
  const name = str(a, "gen_ai.skill.name", "skill_name", "skill.name");
  return name && !PLACEHOLDER_NAMES.has(name) ? name : undefined;
}

/** GenAI semconv: the operation ran on a compacted view of the conversation (only ever set to true). */
const compacted = (a: Attrs): true | undefined => (bool(a, "gen_ai.conversation.compacted") === true ? true : undefined);

/**
 * A skill's script or command exit code: GenAI semconv skill executions
 * (gen_ai.skill.script.exit_code) or process.exit.code on a tool span.
 */
const exitCode = (a: Attrs): number | undefined => num(a, "gen_ai.skill.script.exit_code", "process.exit.code");

const requestModel = (a: Attrs) => str(a, "gen_ai.request.model", "llm.model_name", "ai.model.id", "model");
const responseModel = (a: Attrs) => str(a, "gen_ai.response.model", "ai.response.model");

// The service tier a call ran at (payload.serviceTier, priced by pricing.ts callTier). A response
// attribute, when there is one, says what was served (a `flex` request can be served `default`).
const TIER_RESPONSE = ["openai.response.service_tier", "gen_ai.openai.response.service_tier", "gen_ai.response.service_tier"];
const TIER_REQUEST = ["openai.request.service_tier", "gen_ai.openai.request.service_tier", "gen_ai.request.service_tier", "service_tier"];
function serviceTier(a: Attrs): string | undefined {
  const res = str(a, ...TIER_RESPONSE);
  if (res !== undefined) return tierValue(res);
  // AI SDK: providerMetadata.openai.serviceTier, or Anthropic's raw usage.service_tier.
  const meta = maybeJson(a["ai.response.providerMetadata"]);
  if (isObj(meta)) {
    const openai = isObj(meta.openai) ? meta.openai.serviceTier : undefined;
    const anthropic = isObj(meta.anthropic) && isObj(meta.anthropic.usage) ? meta.anthropic.usage.service_tier : undefined;
    if (typeof openai === "string" || typeof anthropic === "string") return tierValue(openai ?? anthropic);
  }
  return tierValue(str(a, ...TIER_REQUEST));
}

/**
 * Price hints for the llm.call payload (pricing.ts priceEvent): `cacheWrite1hTokens`,
 * the 1-hour part of the cache writes (Claude Code api_request `cache_creation_1h_tokens`,
 * or AI SDK provider metadata `anthropic.usage.cache_creation.ephemeral_1h_input_tokens`),
 * and `inferenceGeo` (`inference_geo`, or the same metadata's `usage.inference_geo`).
 */
function priceHints(a: Attrs): { cacheWrite1hTokens?: number; inferenceGeo?: string } {
  const meta = maybeJson(a["ai.response.providerMetadata"]);
  const fromMeta = isObj(meta) && isObj(meta.anthropic) ? anthropicPriceHints(meta.anthropic.usage) : {};
  const h1 = tokens(a, "cache_creation_1h_tokens");
  const geo = geoValue(str(a, "inference_geo", "gen_ai.anthropic.inference_geo"));
  return { ...fromMeta, ...(h1 ? { cacheWrite1hTokens: h1 } : {}), ...(geo ? { inferenceGeo: geo } : {}) };
}

function finishReason(a: Attrs): string | undefined {
  const fr = maybeJson(a["gen_ai.response.finish_reasons"]);
  if (Array.isArray(fr) && typeof fr[0] === "string") return fr[0];
  return str(a, "gen_ai.response.finish_reasons", "ai.response.finishReason", "llm.finish_reason", "stop_reason");
}

// ---------------------------------------------------------------- payload builder

const PREVIEW_BYTES = 512;
const SESSION_KEYS = [
  "gen_ai.conversation.id",
  "session.id",
  "langfuse.session.id",
  "ai.telemetry.metadata.sessionId",
  "ai.telemetry.metadata.session_id",
  "langsmith.metadata.thread_id",
  "langsmith.metadata.session_id",
  "conversation.id",
];
/** Claude Code redacts content unless OTEL_LOG_USER_PROMPTS / OTEL_LOG_ASSISTANT_RESPONSES are set. */
const REDACTED = /^<REDACTED>$/i;
const content = (s: string | undefined): string | undefined => (s && !REDACTED.test(s.trim()) ? s : undefined);
const RUN_KEYS = ["coding_sh.run_id", "codingsh.run_id"];

function truncateUtf8(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s) <= maxBytes) return s;
  let out = s.slice(0, maxBytes);
  while (Buffer.byteLength(out) > maxBytes - 3) out = out.slice(0, -Math.max(1, Math.ceil((Buffer.byteLength(out) - maxBytes + 3) / 4)));
  // Don't leave a lone high surrogate at the cut.
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  return `${out}…`;
}

const serialize = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v) ?? "");

/** A stored blob: its ref and the text behind it (redacted when the context has a redactor). */
interface StoredBlob {
  ref: BlobRef;
  text: string;
}

/** A kept source document. `whole`: set when `ref` is a paged (v1) document, the v0 text it stands for. */
interface RawBlob {
  ref: BlobRef;
  whole?: string;
}

class Blobs {
  private readonly cache = new Map<string, Promise<StoredBlob>>();
  private readonly ctx: MapContext;
  constructor(ctx: MapContext) {
    this.ctx = ctx;
  }
  /** An oversize value (`text`: serialize(v)). The same content is redacted and written once per batch. */
  put(v: unknown, text: string): Promise<StoredBlob> {
    const key = sha256Hex(text);
    let p = this.cache.get(key);
    if (!p) this.cache.set(key, (p = this.store(v, text)));
    return p;
  }
  /**
   * The source span or log record (MapContext.keepRaw), redacted as store() does
   * but uncounted: several events share it and count its content inline.
   * `page`: a model call's, whose input history is stored as blocks when there
   * is one (otel/raw.ts).
   */
  async raw(v: unknown, page: boolean): Promise<RawBlob> {
    const r = this.ctx.redactor;
    const text = r ? redactBlobValue(r, v, redactionTally()) : serialize(v);
    if (page && this.ctx.pageHistory !== false) {
      const has = this.ctx.has ?? (async (refs: string[]) => refs.map(() => false));
      const paged = await pageRaw(text, { put: (t) => this.ctx.blob(t), has }, this.ctx.seen);
      if (paged !== undefined) return { ref: await this.ctx.blob(paged), whole: text };
    }
    return { ref: await this.ctx.blob(text) };
  }
  /** Stores `text` as it is. */
  async text(text: string): Promise<BlobRef> {
    return this.ctx.blob(text);
  }
  /**
   * Redacts `v` (redactBlobValue), then serializes; the JSON text gets the string
   * rules too, as it did before. The hits count for the event that points at the
   * blob (redactEventCounted).
   */
  private async store(v: unknown, unredacted: string): Promise<StoredBlob> {
    const r = this.ctx.redactor;
    if (!r) return { ref: await this.ctx.blob(unredacted), text: unredacted };
    const tally = redactionTally();
    const text = redactBlobValue(r, v, tally);
    const ref = await this.ctx.blob(text);
    noteBlobHits(ref, tally.kinds);
    return { ref, text };
  }
}

/** Builds one event's payload, moving oversize values to blobs. */
class Draft {
  readonly payload: Record<string, unknown> = {};
  readonly blobs: BlobRef[] = [];
  private readonly store: Blobs;
  private readonly maxInline: number;
  constructor(store: Blobs, maxInline: number, raw: BlobRef | undefined) {
    this.store = store;
    this.maxInline = maxInline;
    if (raw) this.blobs.push(raw);
  }

  set(key: string, v: unknown): this {
    // NaN, or a number past what a double holds, is no JSON value: stored, it would read back as null.
    if (v === undefined || v === null || v === "" || (typeof v === "number" && !Number.isFinite(v))) return this;
    this.payload[key] = v;
    return this;
  }

  /** Inline when small; else a preview plus `${key}Blob` (and the ref in blobs). */
  async content(key: string, v: unknown): Promise<this> {
    if (v === undefined || v === null || v === "") return this;
    const text = serialize(v);
    if (Buffer.byteLength(text) <= this.maxInline) {
      this.payload[key] = v;
      return this;
    }
    // The preview is cut from the stored (redacted) text: a prefix of the blob.
    const { ref, text: stored } = await this.store.put(v, text);
    this.payload[key] = truncateUtf8(stored, Math.min(PREVIEW_BYTES, this.maxInline));
    this.payload[`${key}Blob`] = ref;
    this.payload.truncated = true;
    if (!this.blobs.includes(ref)) this.blobs.push(ref);
    return this;
  }

  /** Attribute map with each oversize value replaced by { blob, bytes }. */
  async attributes(key: string, a: Attrs, omit: Set<string> = new Set()): Promise<this> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(a)) {
      if (omit.has(k)) continue;
      const text = serialize(v);
      if (Buffer.byteLength(text) <= this.maxInline) {
        Object.defineProperty(out, k, { value: v, writable: true, enumerable: true, configurable: true });
        continue;
      }
      const { ref } = await this.store.put(v, text);
      if (!this.blobs.includes(ref)) this.blobs.push(ref);
      Object.defineProperty(out, k, { value: { blob: ref, bytes: Buffer.byteLength(text) }, writable: true, enumerable: true, configurable: true });
    }
    if (Object.keys(out).length) this.payload[key] = out;
    return this;
  }
}

// ---------------------------------------------------------------- spans

interface SpanCtx {
  resource: Attrs;
  scope: OtelScope;
  span: OtelSpan;
  traceId: string;
  spanId: string;
  sessionId: string;
  /** Session is a conversation spanning traces (vs. the trace itself). */
  conversation: boolean;
  agent: AgentId;
  agentVersion?: string;
  runId?: string;
  /** Span id of the nearest enclosing subagent; sessionId is then its child session. */
  subagentId?: string;
  /** What the span is in a durable workflow run (payload.durable on its first event). */
  durable?: DurableTag;
  /** The span sits under a durable replay span. */
  replayed?: boolean;
  /** service.instance.id of a span whose parent ran in another process (payload.instance on its first event). */
  instance?: string;
  /**
   * A model call's prompt is its agent's: the root agent span's turn (slot 2) or the nearest subagent's child
   * session (slot 8), with that event's id, at the agent span's start. "held": that agent span is not known yet.
   */
  promptTo?: { id: string; ts?: number } | "held";
  /** Set by mapSpan when promptTo is "held": the prompt event to place once the agent span is known. */
  heldPrompt?: HeldPrompt;
  /** The span tree (MapContext.spanTree, or this batch's). */
  tree?: SpanTree;
  /** A span classifySpan does not call an agent that is one by its place in the trace (vercelSubagent). */
  asAgent?: boolean;
}

export const spanEventId = (traceId: string, spanId: string, slot: number): string => hashParts("otel", traceId, spanId, slot);

/**
 * user.message events a nested model call gave its agent (they carry the root's slot 2 or the subagent's slot 8
 * id), with the call's start: the agent span's own copy wins, else the earliest call's.
 */
const derivedPrompts = new WeakMap<AgentEvent, number>();

/**
 * Session of a nested agent span. The subagent's own start/prompt/result/end
 * live there (with session.start.payload.parentSessionId, so buildSession sets
 * Session.parent), and so do the events of its descendant spans (model calls,
 * tools, nested subagents), tagged with subagentId, whenever the descendant's
 * ancestry up to the agent span is known: same batch, or an earlier batch via
 * MapContext.spanTree. Spans exported before their agent ancestor (a long
 * subagent under a batching exporter) are stored in the parent session first;
 * when the ancestor arrives, mapTraces reports a Rehome and the receiver moves
 * them (rehomeStored in receiver.ts), so the result does not depend on how
 * spans were split across requests.
 */
export const childSessionId = (traceId: string, spanId: string): string => `otel-sub-${traceId}-${spanId}`;

const SPAN_TTFT_MS = ["ai.response.msToFirstChunk", "ai.stream.msToFirstChunk", "ttft_ms"];
/** The GenAI semconv server metric (seconds). OpenLIT sets it on its spans too, in seconds. */
const SERVER_TTFT = "gen_ai.server.time_to_first_token";
// In seconds. The semconv span attribute comes first, so a span that carries both is read by it.
const SPAN_TTFT_S = ["gen_ai.response.time_to_first_chunk", SERVER_TTFT];
/** Strands Agents' Python tracer, which sets SERVER_TTFT on its chat spans in milliseconds. */
const STRANDS_SCOPE = "strands.telemetry.tracer";
const FIRST_CHUNK_EVENT = /first[._ -]?(chunk|token)/i;

/** Time to first token in ms: span attributes, else a streaming "first chunk" span event. */
function ttftMs(span: OtelSpan, scope: string): number | undefined {
  const a = span.attributes;
  const ms = num(a, ...SPAN_TTFT_MS);
  if (ms !== undefined) return ms;
  for (const k of SPAN_TTFT_S) {
    const s = num(a, k);
    if (s !== undefined) return k === SERVER_TTFT && scope === STRANDS_SCOPE ? s : Math.round(s * 1e6) / 1e3;
  }
  const ev = span.events.find((e) => FIRST_CHUNK_EVENT.test(e.name));
  if (!ev) return undefined;
  const evMs = num(ev.attributes, ...SPAN_TTFT_MS);
  if (evMs !== undefined) return evMs;
  if (unsetTime(ev.timeUnixNano) || unsetTime(span.startTimeUnixNano)) return undefined;
  return nanosDiffMs(span.startTimeUnixNano, ev.timeUnixNano);
}

// Claude Code can export the same model/tool call twice: as a log event
// (claude_code.api_request / tool_result) and as a beta trace span
// (claude_code.llm_request / claude_code.tool). Keying those events on the
// agent's own request/tool-use ids makes the second copy a no-op insert.
// Only for claude-code: other frameworks don't guarantee unique call ids.
const ccLlmId = (sessionId: string, requestId: string, part: "call" | "text"): string => hashParts("otel-cc-llm", sessionId, requestId, part);
const ccToolId = (sessionId: string, toolUseId: string, part: "start" | "end"): string => hashParts("otel-cc-tool", sessionId, toolUseId, part);
const ccPromptId = (sessionId: string, promptId: string): string => hashParts("otel-cc-prompt", sessionId, promptId);

/** What applyPricing (core/pricing.ts) sets with an estimated cost. */
const ESTIMATE_KEYS = ["costEstimated", "pricedAs", "priceTier", "costByTokenType"];
/** Timing a span measures better than a log record (whose ts is its end less duration_ms). */
const SPAN_TIMING_KEYS = ["ttftMs", "tokensPerSec"];

/**
 * One Claude Code model call stored from one signal (an api_request log record or a
 * claude_code.llm_request span) and then sent again by the other, under the same id (ccLlmId):
 * the one llm.call with the fields of both. A reported cost wins over an estimate, the span's
 * timing (ts, durationMs, ttftMs, tokensPerSec) wins over the log's, and for any other field
 * both carry, the stored copy wins. Claude Code exports logs and traces on their own intervals,
 * so either copy can come first.
 */
export function mergeCallCopies(stored: AgentEvent, incoming: AgentEvent): AgentEvent {
  const reported = (e: AgentEvent) => typeof e.usage?.costUsd === "number" && e.payload.costEstimated !== true;
  const costOf = reported(stored) ? stored : reported(incoming) ? incoming : typeof stored.usage?.costUsd === "number" ? stored : incoming;
  const sansEstimate = (pl: Record<string, unknown>) => Object.fromEntries(Object.entries(pl).filter(([k]) => !ESTIMATE_KEYS.includes(k)));
  const payload: Record<string, unknown> = { ...sansEstimate(incoming.payload), ...sansEstimate(stored.payload) };
  for (const k of ESTIMATE_KEYS) if (costOf.payload[k] !== undefined) payload[k] = costOf.payload[k];
  const merged: AgentEvent = { ...incoming, ...stored, payload };
  const usage: Usage = { ...incoming.usage, ...stored.usage };
  if (typeof costOf.usage?.costUsd === "number") usage.costUsd = costOf.usage.costUsd;
  else delete usage.costUsd;
  if (Object.keys(usage).length) merged.usage = usage;
  const span = stored.source === SPAN_SOURCE ? stored : incoming.source === SPAN_SOURCE ? incoming : undefined;
  if (span) {
    merged.ts = span.ts;
    if (span.durationMs !== undefined) merged.durationMs = span.durationMs;
    for (const k of SPAN_TIMING_KEYS) if (span.payload[k] !== undefined) payload[k] = span.payload[k];
  }
  const blobs = [...new Set([...(stored.blobs ?? []), ...(incoming.blobs ?? [])])];
  if (blobs.length) merged.blobs = blobs;
  return merged;
}

const conversationOf = (a: Attrs): string | undefined => str(a, ...SESSION_KEYS);

/**
 * Who, where and with which prompt a session ran, as Langfuse's trace attributes, coding.sh's
 * prompt attributes and the OTel semconv name them: payload.user, payload.environment,
 * payload.release, payload.promptName and payload.promptVersion on its session.start (the --where
 * keys user:, env:, release:, prompt: and prompt.version:). A span attribute wins over a resource
 * attribute. Langfuse's trace tags go to payload.tags (traceTags), which the fold turns into
 * tag:<name> flags.
 */
const PROMPT_NAME_ATTRS: readonly string[] = [
  "coding_sh.prompt.name",
  "langfuse.observation.prompt.name",
  "langfuse.prompt.name",
  "gen_ai.prompt.name",
  "prompt.name",
  "prompt_name",
  "ai.telemetry.metadata.promptName",
  "ai.telemetry.metadata.prompt_name",
];
const PROMPT_VERSION_ATTRS: readonly string[] = [
  "coding_sh.prompt.version",
  "langfuse.observation.prompt.version",
  "langfuse.prompt.version",
  "gen_ai.prompt.version",
  "prompt.version",
  "prompt_version",
  "ai.telemetry.metadata.promptVersion",
  "ai.telemetry.metadata.prompt_version",
];
const START_META: readonly (readonly [key: string, attrs: readonly string[]])[] = [
  ["user", ["langfuse.user.id", "user.id", "enduser.id"]],
  ["environment", ["langfuse.environment", "deployment.environment.name", "deployment.environment"]],
  ["release", ["langfuse.release", "service.version"]],
  ["promptName", PROMPT_NAME_ATTRS],
  ["promptVersion", PROMPT_VERSION_ATTRS],
];
/** Longest user, environment or release kept, in UTF-16 code units. */
export const START_META_CHARS = 200;

/** Longest Langfuse trace tag kept, in UTF-16 code units, and the most tags a span gives. */
export const TRACE_TAG_CHARS = 64;
export const TRACE_TAGS_MAX = 20;

/** `v` cut to `max` UTF-16 code units, never leaving a lone high surrogate at the cut. */
function cutChars(v: string, max: number): string {
  let cut = v.slice(0, max);
  if (cut.length < v.length && /[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}

/**
 * Langfuse's trace tags (langfuse.trace.tags), from the span, else its resource: an array of
 * strings, a string that holds a JSON array of strings, or any other string as one tag. Trimmed,
 * without empty ones and repeats, at most TRACE_TAGS_MAX of at most TRACE_TAG_CHARS each.
 */
export function traceTags(a: Attrs, resource: Attrs): string[] | undefined {
  const read = (v: OtelValue | undefined): unknown[] | undefined => {
    if (Array.isArray(v)) return v;
    if (typeof v !== "string" || !v.trim()) return undefined;
    const parsed = maybeJson(v);
    return Array.isArray(parsed) ? parsed : [v];
  };
  const list = read(a["langfuse.trace.tags"]) ?? read(resource["langfuse.trace.tags"]);
  if (!list) return undefined;
  const tags: string[] = [];
  for (const t of list) {
    if (typeof t !== "string") continue;
    const tag = cutChars(t.trim(), TRACE_TAG_CHARS).trim();
    if (tag && !tags.includes(tag)) tags.push(tag);
    if (tags.length === TRACE_TAGS_MAX) break;
  }
  return tags.length ? tags : undefined;
}

function startMeta(d: Draft, a: Attrs, resource: Attrs): Draft {
  d.set("tags", traceTags(a, resource));
  // The Restate server's version is not the app's (as for agentVersion).
  const restate = str(resource, "service.namespace") === "Restate";
  for (const [key, names] of START_META) {
    const fromResource = restate && key === "release" ? names.filter((n) => n !== "service.version") : names;
    const v = (str(a, ...names) ?? str(resource, ...fromResource))?.trim();
    if (!v) continue;
    d.set(key, cutChars(v, START_META_CHARS));
  }
  return d;
}

function toolInput(v: unknown): unknown {
  const parsed = maybeJson(v as OtelValue);
  if (isObj(parsed) && parsed.command === undefined) {
    // Claude Code's tool_parameters name the Bash command bash_command/full_command.
    const cmd = parsed.full_command ?? parsed.bash_command;
    if (typeof cmd === "string") return { ...parsed, command: cmd };
  }
  return parsed;
}

function errorMessage(span: OtelSpan): string | undefined {
  if (span.status.message) return span.status.message;
  const ex = span.events.find((e) => e.name === "exception");
  return ex ? str(ex.attributes, "exception.message", "exception.type") : undefined;
}

/**
 * The payload of a span or log record named `weights.edit`: `kind` plus the well-formed
 * coding_sh.weights.* attributes (WEIGHTS_EDIT_ATTRS), the event the SDKs' weights_edit helpers send.
 * A number or a shape sent as a string is read as the number or the list it spells.
 */
function weightsEditDraft(d: Draft, a: Attrs): Draft {
  const K = WEIGHTS_EDIT_ATTRS;
  const w = weightsEditOf({
    tensor: str(a, K.tensor),
    shape: maybeJson(a[K.shape]),
    changed: num(a, K.changed),
    l2: num(a, K.l2),
    maxAbs: num(a, K.maxAbs),
    baseSha256: str(a, K.baseSha256),
    editedSha256: str(a, K.editedSha256),
    note: str(a, K.note),
  });
  d.payload.kind = WEIGHTS_EDIT_KIND;
  // Assigned, not set(): an empty shape is a scalar's shape and a zero is a number.
  Object.assign(d.payload, w);
  return d;
}

/**
 * The payload of a span or log record named `weights.checkpoint`: `kind` plus the hash of the
 * saved weights file, the base file's and the note (WEIGHTS_CHECKPOINT_ATTRS), the event the SDKs'
 * weights_checkpoint helpers send. Without a `coding_sh.weights.sha256` of 64 hex characters the
 * payload is `kind` alone, which nothing reads as a checkpoint.
 */
function weightsCheckpointDraft(d: Draft, a: Attrs): Draft {
  const K = WEIGHTS_CHECKPOINT_ATTRS;
  d.payload.kind = WEIGHTS_CHECKPOINT_KIND;
  Object.assign(d.payload, weightsCheckpointOf({ kind: WEIGHTS_CHECKPOINT_KIND, sha256: str(a, K.sha256), baseSha256: str(a, K.baseSha256), note: str(a, K.note) }));
  return d;
}

/** The draft a span or log record of this name fills: a weight edit's or a checkpoint's. Undefined for any other name. */
const weightsDraft = (name: string | undefined): ((d: Draft, a: Attrs) => Draft) | undefined => (name === WEIGHTS_EDIT_KIND ? weightsEditDraft : name === WEIGHTS_CHECKPOINT_KIND ? weightsCheckpointDraft : undefined);

/**
 * A paged source document (RawBlob.whole) is read by gc through the event marked
 * payload.rawPaged: the first of `kind` that points at it. With no such event
 * (an enricher replaced it) the events that point at it get the whole document
 * instead, so gc never sees a paged document it cannot reach.
 */
async function anchorRaw(events: AgentEvent[], kept: RawBlob | undefined, kind: EventKind, store: Blobs, held?: AgentEvent): Promise<void> {
  if (kept?.whole === undefined) return;
  const anchor = events.find((e) => e.kind === kind && e.blobs?.[0] === kept.ref);
  if (anchor) {
    anchor.payload.rawPaged = true;
    return;
  }
  const users = events.filter((e) => e.blobs?.includes(kept.ref));
  if (held?.blobs?.includes(kept.ref)) users.push(held);
  if (!users.length) return;
  const whole = await store.text(kept.whole);
  for (const e of users) e.blobs = e.blobs!.map((b) => (b === kept.ref ? whole : b));
}

async function mapSpan(c: SpanCtx, ctx: MapContext, store: Blobs): Promise<AgentEvent[]> {
  const { span, traceId, spanId } = c;
  const a = span.attributes;
  const klass = c.asAgent ? "agent" : classifySpan(span);
  const isRoot = !span.parentSpanId;
  const startMs = nanosToMs(unsetTime(span.startTimeUnixNano) ? span.endTimeUnixNano : span.startTimeUnixNano);
  const endMs = unsetTime(span.endTimeUnixNano) ? startMs : nanosToMs(span.endTimeUnixNano);
  const durationMs = nanosDiffMs(span.startTimeUnixNano, span.endTimeUnixNano);
  const failed = span.status.code === STATUS_CODE.ERROR || bool(a, "success") === false;
  const error = failed ? (errorMessage(span) ?? str(a, "error")) : undefined;
  const cc = c.agent === "claude-code";
  const max = ctx.maxInlineBytes;

  let kept: RawBlob | undefined;
  if (ctx.keepRaw !== false) {
    // A model call's span carries its input history: paged, when it maps to an llm.call to mark (anchorRaw).
    const page = (klass === "llm" || klass === "embedding") && (isRoot || !weightsDraft(span.name));
    kept = await store.raw({ format: "otlp.span", v: 0, resource: c.resource, scope: { name: c.scope.name, version: c.scope.version }, span }, page);
  }
  const raw = kept?.ref;

  const out: AgentEvent[] = [];
  const parentId = span.parentSpanId ? spanEventId(traceId, span.parentSpanId, 0) : undefined;
  const emit = (slot: number, kind: EventKind, ts: number, d: Draft, extra: Partial<AgentEvent> = {}, id?: string): AgentEvent => {
    const e: AgentEvent = {
      id: id ?? spanEventId(traceId, spanId, slot),
      v: SCHEMA_VERSION,
      sessionId: c.sessionId,
      ts,
      agent: c.agent,
      kind,
      traceId,
      spanId,
      source: SPAN_SOURCE,
      payload: d.payload,
    };
    if (span.parentSpanId) e.parentSpanId = span.parentSpanId;
    if (parentId) e.parentId = parentId;
    if (c.conversation) e.turnId = traceId;
    if (c.agentVersion) e.agentVersion = c.agentVersion;
    if (c.runId) e.runId = c.runId;
    if (c.subagentId) e.subagentId = c.subagentId;
    if (d.blobs.length) e.blobs = d.blobs;
    Object.assign(e, extra);
    out.push(e);
    return e;
  };
  const draft = () => new Draft(store, max, raw);
  // A span named weights.edit or weights.checkpoint is that event, whatever else its attributes say.
  const weights = weightsDraft(span.name);
  // gen_ai.workflow.name is the pre-v0.1.0 name of a workflow span's gen_ai.agent.name.
  const agentName =
    str(a, "gen_ai.agent.name", "agent.name", "gen_ai.workflow.name") ??
    (/^invoke_(?:agent|workflow)\s+(.+)$/.exec(span.name)?.[1] || (c.asAgent ? str(a, "ai.telemetry.functionId") : undefined));

  // ---- model call
  const llm = async (slot: number) => {
    const req = requestModel(a);
    const res = responseModel(a);
    const usage = usageOf(a);
    const hints = priceHints(a);
    const d = draft()
      .set("provider", providerName(str(a, "gen_ai.provider.name", "gen_ai.system", "llm.provider", "llm.system", "ai.model.provider")))
      .set("requestModel", req)
      .set("responseModel", res)
      .set("serviceTier", serviceTier(a))
      .set("cacheWrite1hTokens", hints.cacheWrite1hTokens)
      .set("inferenceGeo", hints.inferenceGeo)
      .set("operation", klass === "embedding" ? "embeddings" : (str(a, "gen_ai.operation.name") ?? "chat"))
      .set("name", span.name)
      .set("ttftMs", ttftMs(span, c.scope.name))
      .set("stopReason", finishReason(a))
      .set("reasoningTokens", reasoningTokens(a))
      .set("reasoningEffort", str(a, "gen_ai.request.reasoning.level"))
      .set("compacted", compacted(a))
      .set("ok", !failed)
      .set("error", error)
      .set("replay", c.replayed || undefined);
    const pName = str(a, ...PROMPT_NAME_ATTRS)?.trim();
    if (pName) d.set("promptName", cutChars(pName, START_META_CHARS));
    const pVer = str(a, ...PROMPT_VERSION_ATTRS)?.trim();
    if (pVer) d.set("promptVersion", cutChars(pVer, START_META_CHARS));
    const outTokens = usage?.outputTokens;
    const tps = num(a, "ai.response.avgOutputTokensPerSecond", "ai.response.avgCompletionTokensPerSecond");
    if (tps !== undefined) d.set("tokensPerSec", tps);
    else if (outTokens && durationMs > 0) d.set("tokensPerSec", Math.round((outTokens / (durationMs / 1000)) * 100) / 100);
    const model = res ?? req;
    const requestId = cc ? str(a, "request_id") : undefined;
    const callId = requestId ? ccLlmId(c.sessionId, requestId, "call") : undefined;
    emit(slot, "llm.call", startMs, d.set("requestId", requestId), { durationMs, ...(model ? { model } : {}), ...(usage ? { usage } : {}) }, callId);
    if (c.promptTo) {
      const prompt = userText(inputMessages(a, span));
      if (prompt) {
        const to = c.promptTo === "held" ? undefined : c.promptTo;
        const e = emit(2, "user.message", to?.ts ?? startMs, await draft().content("text", prompt), {}, to?.id);
        if (to) derivedPrompts.set(e, startMs);
        else {
          // Placed by mapTraces once the agent span above is known.
          out.pop();
          c.heldPrompt = { event: e, parentSpanId: span.parentSpanId!, callStart: startMs };
        }
      }
    }
    const text = assistantText(outputMessages(a, span));
    // The subagent's own span already stored this reply in its session (it arrived first): once is enough.
    const repeat = text !== undefined && c.subagentId !== undefined && span.parentSpanId === c.subagentId && c.tree?.resultIs(traceId, c.subagentId, text);
    if (text && !repeat) {
      const m = await draft().content("text", text);
      emit(3, "assistant.message", endMs, m, model ? { model } : {}, requestId ? ccLlmId(c.sessionId, requestId, "text") : undefined);
    }
  };

  // ---- tool call
  const tool = async (startSlot: number, endSlot: number) => {
    const name =
      str(a, "gen_ai.tool.name", "tool.name", "ai.toolCall.name", "tool_name") ?? (/^execute_tool\s+(.+)$/.exec(span.name)?.[1] || span.name || "tool");
    const explicitId = str(a, "gen_ai.tool.call.id", "ai.toolCall.id", "tool.id", "tool_call.id", "tool_use_id");
    const toolUseId = explicitId ?? spanId;
    const ids = cc && explicitId ? [ccToolId(c.sessionId, explicitId, "start"), ccToolId(c.sessionId, explicitId, "end")] : [];
    const input = first(a, "gen_ai.tool.call.arguments", "tool.parameters", "ai.toolCall.args", "ai.toolCall.input", "input.value", "tool_input", "tool_parameters");
    const output = first(a, "gen_ai.tool.call.result", "ai.toolCall.result", "ai.toolCall.output", "output.value");
    // An Agent Skill the call loads or runs (GenAI semconv execute_tool load_skill / command, Claude Code's Skill tool span):
    // payload.skill is what session skill tags (skill:<name>) read.
    const s = draft()
      .set("tool", name)
      .set("toolUseId", toolUseId)
      .set("description", str(a, "gen_ai.tool.description", "tool.description"))
      .set("skill", skillTag(a))
      .set("skillSource", str(a, "gen_ai.skill.source.uri"))
      .set("skillResource", str(a, "gen_ai.skill.resource.name"))
      .set("subagentType", cc ? str(a, "subagent_type") : undefined);
    await s.content("input", toolInput(input));
    emit(startSlot, "tool.start", startMs, s, {}, ids[0]);
    const rpc = rpcError(a);
    const e = draft()
      .set("tool", name)
      .set("toolUseId", toolUseId)
      .set("ok", !failed && !rpc)
      .set("durationMs", durationMs)
      .set("exitCode", exitCode(a))
      .set("error", error ?? rpc);
    await e.content("output", maybeJson(output));
    emit(endSlot, "tool.end", endMs, e, { durationMs }, ids[1]);
  };

  // A durable engine's root span (a queue delivery, StartWorkflow, a recovery write) is
  // plumbing of a longer run, not a turn: it stays a plain span in the run's session.
  if (isRoot && !(c.durable && klass === "other")) {
    const s = draft().set("name", span.name).set("agentName", agentName).set("traceId", traceId).set("scope", c.scope.name || undefined);
    emit(0, "session.start", startMs, startMeta(s, a, c.resource));
    const resumed = c.durable?.recovered || c.durable?.waitEdge === "end";
    const prompt = resumed ? undefined : (content(str(a, "user_prompt")) ?? userText(inputMessages(a, klass === "llm" ? span : undefined)));
    const promptId = cc ? str(a, "prompt.id") : undefined;
    if (prompt) emit(2, "user.message", startMs, await draft().content("text", prompt), {}, promptId ? ccPromptId(c.sessionId, promptId) : undefined);
    if (klass === "llm" || klass === "embedding") await llm(4);
    else if (klass === "tool") await tool(4, 5);
    if (weights) emit(12, "notification", startMs, weights(draft(), a));
    const end = draft().set("ok", !failed).set("error", error).set("durationMs", durationMs);
    if (klass !== "llm") await end.content("output", assistantText(outputMessages(a)));
    const reported = klass === "llm" || klass === "embedding" ? undefined : usageOf(a);
    if (reported) end.set("reportedUsage", reported);
    emit(1, "turn.end", endMs, end, { durationMs });
    if (!c.conversation) {
      emit(6, "session.end", endMs, draft().set("reason", failed ? "error" : "completed").set("error", error), { durationMs });
    }
  } else if (weights) {
    emit(0, "notification", startMs, weights(draft(), a), durationMs > 0 ? { durationMs } : {});
  } else if (klass === "llm" || klass === "embedding") {
    await llm(0);
  } else if (klass === "tool") {
    await tool(0, 1);
  } else if (klass === "agent" && !sdkParented(span)) {
    const child = childSessionId(traceId, spanId);
    const prompt = userText(inputMessages(a));
    const result = assistantText(outputMessages(a));
    const s = draft().set("subagentId", spanId).set("type", agentName).set("description", str(a, "gen_ai.agent.description"));
    await s.content("prompt", prompt);
    s.set("childSessionId", child);
    const startEv = emit(0, "subagent.start", startMs, s, { subagentId: spanId });
    const e = draft().set("subagentId", spanId).set("ok", !failed).set("error", error);
    await e.content("result", result);
    const reported = usageOf(a);
    if (reported) e.set("reportedUsage", reported);
    e.set("childSessionId", child);
    emit(1, "subagent.end", endMs, e, { subagentId: spanId, durationMs });

    // The subagent's own session, linked back to the subagent.start above.
    const inChild = { sessionId: child, subagentId: spanId };
    const cs = draft()
      .set("parentSessionId", c.sessionId)
      .set("parentEventId", startEv.id)
      .set("subagentId", spanId)
      .set("subagentType", agentName)
      .set("name", span.name)
      .set("traceId", traceId);
    emit(7, "session.start", startMs, startMeta(cs, a, c.resource), inChild);
    if (prompt) emit(8, "user.message", startMs, await draft().content("text", prompt), inChild);
    // The result is most often the last model call's reply, which that call already put in the child
    // session: like a root's output (on its turn.end), it is then not a second assistant message.
    if (result && !c.tree?.replied(traceId, spanId, result)) {
      emit(9, "assistant.message", endMs, await draft().content("text", result), inChild);
      c.tree?.noteResult(traceId, spanId, result);
    }
    emit(10, "session.end", endMs, draft().set("reason", failed ? "error" : "completed").set("error", error), { ...inChild, durationMs });
  } else {
    // No better mapping: keep it as a generic span (schema kind "span": { name, attributes }).
    const d = draft().set("name", span.name).set("spanKind", span.kind).set("scope", c.scope.name || undefined).set("ok", !failed).set("error", error);
    await d.attributes("attributes", a);
    emit(0, "span", startMs, d, { durationMs });
  }

  // ---- durable workflow tag on the span's first event (model and tool calls are never steps or waits).
  if (c.durable && out[0]) {
    const stepLike = c.durable.role === "step" || c.durable.role === "wait";
    out[0].payload.durable = stepLike && klass !== "other" && klass !== "agent" ? { ...c.durable, role: "other" } : c.durable;
  }
  // Where a span from another process runs (code a Restate server attempt invoked): core/durable.ts reads the attempt's process off it.
  if (c.instance && out[0]) out[0].payload.instance = c.instance;
  // Claude Code: the agent that spawned this span's subagent (absent for the main session and its direct children).
  if (cc && out[0]) {
    const parentAgent = str(a, "parent_agent_id");
    if (parentAgent) out[0].payload.parentAgentId = parentAgent;
  }

  // ---- GenAI semconv gen_ai.conversation.compacted: the context was compacted before this
  // operation. Every later operation may say so too, so it is one context.compact per
  // (sub)session, keyed on the session: the first compacted span to arrive places it.
  if (compacted(a)) {
    const d = draft().set("source", "gen_ai.conversation.compacted").set("spanId", spanId);
    emit(11, "context.compact", startMs, d, {}, hashParts("otel-compacted", c.sessionId, c.subagentId ?? ""));
  }

  // ---- span events: exceptions become error events; content events were folded in above.
  for (const [i, ev] of span.events.entries()) {
    if (ev.name !== "exception") continue;
    const d = draft()
      .set("message", str(ev.attributes, "exception.message") ?? "exception")
      .set("type", str(ev.attributes, "exception.type"))
      .set("escaped", bool(ev.attributes, "exception.escaped"));
    await d.content("stacktrace", str(ev.attributes, "exception.stacktrace"));
    emit(100 + i, "error", unsetTime(ev.timeUnixNano) ? endMs : nanosToMs(ev.timeUnixNano), d);
  }

  // ---- integration hook (e.g. enrichFromEve from src/integrations/eve)
  if (ctx.enrichSpan) {
    const replaced = await ctx.enrichSpan(span, out, { resource: c.resource, scope: c.scope, sessionId: c.sessionId, agent: c.agent });
    if (replaced) {
      // A copy of this call's derived prompt is still the call's, not the agent span's.
      const derived = c.promptTo && c.promptTo !== "held" ? c.promptTo.id : undefined;
      for (const e of replaced) {
        e.source ??= SPAN_SOURCE;
        if (derived && e.kind === "user.message" && e.id === derived) derivedPrompts.set(e, startMs);
      }
      await anchorRaw(replaced, kept, "llm.call", store, c.heldPrompt?.event);
      return replaced;
    }
    for (const e of out) e.source ??= SPAN_SOURCE;
  }
  await anchorRaw(out, kept, "llm.call", store, c.heldPrompt?.event);
  return out;
}

/** Span id of the nearest nested agent span at or above `spanId`, if the chain up to it is known. */
function enclosingSubagent(tree: SpanTree, traceId: string, spanId: string | undefined): string | undefined {
  for (let depth = 0; spanId && depth < 256; depth++) {
    const node = tree.get(traceId, spanId);
    if (!node) return undefined;
    if (node.subagent) return spanId;
    spanId = node.parentSpanId;
  }
  return undefined;
}

/**
 * The agent span whose session a model call's prompt opens: the nearest subagent at or above `spanId`, else
 * the trace's root agent span (a turn). "unknown" when a span of the chain has not arrived yet; undefined
 * when the chain is known and ends at a root that is no agent.
 */
function promptAgent(tree: SpanTree, traceId: string, spanId: string | undefined): { spanId: string; node: SpanNode } | "unknown" | undefined {
  for (let depth = 0; spanId && depth < 256; depth++) {
    const node = tree.get(traceId, spanId);
    if (!node) return "unknown";
    if (node.subagent) return { spanId, node };
    if (!node.parentSpanId) return node.turn ? { spanId, node } : undefined;
    spanId = node.parentSpanId;
  }
  return undefined;
}

/** The id a prompt given to agent span `spanId` takes: the subagent's own slot 8, or the root's slot 2. */
const promptId = (traceId: string, spanId: string, node: SpanNode): string => spanEventId(traceId, spanId, node.subagent ? 8 : 2);

/** True when `spanId` or a known ancestor is a durable replay span. */
function underReplay(tree: SpanTree, traceId: string, spanId: string | undefined): boolean {
  for (let depth = 0; spanId && depth < 256; depth++) {
    const node = tree.get(traceId, spanId);
    if (!node) return false;
    if (node.replay) return true;
    spanId = node.parentSpanId;
  }
  return false;
}

/** Maps decoded ExportTraceServiceRequest content to events. */
export async function mapTraces(batch: ResourceSpans[], ctx: MapContext): Promise<MapResult> {
  const store = new Blobs(ctx);
  const result: MapResult = { events: [], rejected: 0, errors: [] };

  // Pass 1: which traces in this batch belong to a conversation (any span may
  // carry the id), and the span tree (spans arrive in any order).
  // A durable workflow run id keys the session too (one run = one session across
  // traces, processes and days), below an explicit conversation id.
  const traceConv = new Map<string, string>();
  const traceRun = new Map<string, string>();
  const durable = new Map<OtelSpan, DurableTag>();
  // Durable spans that name no run (Restate's run spans): their trace's run, below.
  const unkeyed: [OtelSpan, DurableTag][] = [];
  const traceRunId = new Map<string, string>();
  const tree = ctx.spanTree ?? new SpanTree();
  // Spans that earlier batches' spans were waiting for, and this batch's spans whose parent is not known yet.
  const waited = new Set<OtelSpan>();
  const orphans: { sp: OtelSpan; resource: Attrs; scope: OtelScope }[] = [];
  // Loop spans of earlier batches that this batch's ai.toolCall spans make subagents: mapped again (see Rehome.replace).
  const late: HeldSpan[] = [];
  const rehome = new Map<string, Rehome>();
  // Traces of this batch whose spans an earlier batch mapped.
  const batchTraces = new Set<string>();
  const earlier = new Set<string>();
  // Vercel AI SDK ai.toolCall spans of this batch (`${traceId}:${spanId}`): a batching exporter sends them after their children.
  const aiTools = new Set<string>();
  for (const rs of batch) for (const ss of rs.scopeSpans) for (const sp of ss.spans) if (sp.traceId && sp.spanId && vercelOp(sp) === "ai.toolCall") aiTools.add(`${sp.traceId}:${sp.spanId}`);
  const nestedLoops = new Set<OtelSpan>();
  for (const rs of batch)
    for (const ss of rs.scopeSpans)
      for (const sp of ss.spans) {
        if (sp.traceId && !batchTraces.has(sp.traceId)) {
          batchTraces.add(sp.traceId);
          if (tree.noteTrace(sp.traceId)) earlier.add(sp.traceId);
        }
        const conv = conversationOf(sp.attributes);
        if (sp.traceId && conv && !traceConv.has(sp.traceId)) traceConv.set(sp.traceId, conv);
        const d = durableOf(sp, rs.resource.attributes, ss.scope);
        if (d && !d.run) unkeyed.push([sp, d]);
        else if (d) {
          if (sp.traceId && !traceRunId.has(sp.traceId)) traceRunId.set(sp.traceId, d.run);
          durable.set(sp, d);
          // One Restate invocation is one trace, and the user's spans in it can arrive
          // before any server span names the invocation: the trace keys the session.
          const sid = d.engine === "restate" && sp.traceId ? sp.traceId : durableSessionId(d);
          if (sp.traceId && !traceRun.has(sp.traceId)) traceRun.set(sp.traceId, sid);
          // Traces a run span links to belong to the run too (Vercel continuous mode
          // links each invocation to its HTTP handler's own trace).
          for (const l of sp.links) if (l.traceId && l.traceId !== sp.traceId && !traceRun.has(l.traceId)) traceRun.set(l.traceId, sid);
        }
        if (sp.traceId && sp.spanId) {
          const underTool = !!sp.parentSpanId && (aiTools.has(`${sp.traceId}:${sp.parentSpanId}`) || tree.get(sp.traceId, sp.parentSpanId)?.aiTool === true);
          const loop = vercelSubagent(sp, underTool);
          if (loop) nestedLoops.add(sp);
          const klass = classifySpan(sp);
          const agentSpan = loop || klass === "agent";
          // Under an SDK trace() or step span: a step of that turn, and its parent never arrives as a span.
          const sdk = sdkParented(sp);
          const node: SpanNode = { subagent: !!sp.parentSpanId && agentSpan && !sdk };
          if (!sp.parentSpanId && agentSpan) node.turn = true;
          if (agentSpan) node.startMs = spanStartMs(sp);
          const aiTool = aiTools.has(`${sp.traceId}:${sp.spanId}`);
          if (aiTool) node.aiTool = true;
          if (sp.parentSpanId) node.parentSpanId = sp.parentSpanId;
          if (d?.replay) node.replay = true;
          tree.set(sp.traceId, sp.spanId, node);
          if (tree.takeWaiting(sp.traceId, sp.spanId)) waited.add(sp);
          // A loop that came before this span, its parent: a subagent if this is the ai.toolCall that ran it.
          for (const h of tree.takeLoops(sp.traceId, sp.spanId)) {
            if (!aiTool || !h.span.spanId) continue;
            tree.set(sp.traceId, h.span.spanId, { subagent: true, parentSpanId: sp.spanId, startMs: spanStartMs(h.span) });
            nestedLoops.add(h.span);
            late.push(h);
          }
          if (sp.parentSpanId && !sdk) {
            orphans.push({ sp, resource: rs.resource.attributes, scope: ss.scope });
            // What a model call replied, so its agent span's result equal to it is not stored twice (see mapSpan).
            if (klass === "llm") {
              const text = assistantText(outputMessages(sp.attributes, sp));
              if (text) tree.noteReply(sp.traceId, sp.parentSpanId, text);
            }
          }
        }
      }
  for (const { sp, resource, scope } of orphans) {
    if (tree.get(sp.traceId!, sp.parentSpanId!)) continue;
    tree.wait(sp.traceId!, sp.parentSpanId!);
    // A loop (ai.streamText & co.) before its parent: if that parent is an ai.toolCall, the loop is a subagent.
    if (ctx.spanTree && !nestedLoops.has(sp) && VERCEL_LOOP.test(vercelOp(sp))) tree.holdLoop(sp.traceId!, sp.parentSpanId!, { span: sp, resource, scope });
  }
  for (const [sp, d] of unkeyed) {
    const known = sp.traceId ? ctx.traceSessions?.get(sp.traceId) : undefined;
    const run = (sp.traceId && traceRunId.get(sp.traceId)) || (known?.startsWith(`${d.engine}:`) ? known.slice(d.engine.length + 1) : undefined);
    durable.set(sp, run ? { ...d, run } : d);
    // No run known yet (a client's start span exported before any worker's): the
    // trace keys the session, so the run's spans that come later join it.
    if (!run && sp.traceId && !known && !traceRun.has(sp.traceId) && !traceConv.has(sp.traceId)) traceRun.set(sp.traceId, sp.traceId);
  }
  for (const [t, s] of traceConv) {
    // The trace's earlier spans named no conversation, so they were stored in the trace's own session:
    // they move to the conversation (the exporter's split must not change the sessions).
    if (earlier.has(t) && s !== t && !ctx.traceSessions?.has(t)) rehome.set(`${t}\0${t}`, { traceId: t, from: t, to: s });
    ctx.traceSessions?.set(t, s);
  }
  // A trace already keyed (an explicit conversation, or an earlier batch) keeps its session.
  for (const [t, s] of traceRun) if (!traceConv.has(t) && !ctx.traceSessions?.has(t)) ctx.traceSessions?.set(t, s);
  const compactIds = new Set<string>();
  const prompts = new Map<string, number>();
  const dropped = new Set<number>();
  const add = (e: AgentEvent) => {
    // One context.compact per session (see mapSpan): the first compacted span of the batch places it.
    if (e.kind === "context.compact") {
      if (compactIds.has(e.id)) return;
      compactIds.add(e.id);
    }
    // One prompt per turn or subagent: the agent span's own input over a model call's, else the earliest call's.
    // The kept copy moves to where the later one sits, so the root's prompt stays after its session.start.
    const i = e.kind === "user.message" ? prompts.get(e.id) : undefined;
    if (i !== undefined && (derivedPrompts.has(e) || derivedPrompts.has(result.events[i]!))) {
      const had = derivedPrompts.get(result.events[i]!);
      const mine = derivedPrompts.get(e);
      if (mine !== undefined && !(had !== undefined && mine < had)) return;
      dropped.add(i);
    }
    if (e.kind === "user.message") prompts.set(e.id, result.events.length);
    result.events.push(e);
  };
  const lateSpans = new Set(late.map((h) => h.span));
  const work: ResourceSpans[] = [...batch, ...late.map((h) => ({ resource: { attributes: h.resource }, scopeSpans: [{ scope: h.scope, spans: [h.span] }] }))];

  for (const rs of work) {
    const resource = rs.resource.attributes;
    const resourceConv = conversationOf(resource);
    const instance = str(resource, "service.instance.id");
    const local = instance ? new Set(rs.scopeSpans.flatMap((ss) => ss.spans.map((sp) => sp.spanId))) : undefined;
    // The Restate server's version is not the app's.
    const ownVersion = str(resource, "service.namespace") === "Restate" ? undefined : str(resource, "service.version");
    for (const ss of rs.scopeSpans) {
      // DBOS checks the global tracer at launch with an empty "probe" span: nothing happened.
      if (ss.scope.name === "otel-bootstrap-check") continue;
      const agent = detectAgent(resource, ss.scope);
      for (const span of ss.spans) {
        if (!span.traceId || !span.spanId) {
          result.rejected++;
          if (result.errors.length < 5) result.errors.push(`span ${JSON.stringify(span.name)} has no valid traceId/spanId`);
          continue;
        }
        const conv =
          conversationOf(span.attributes) ?? traceConv.get(span.traceId) ?? ctx.traceSessions?.get(span.traceId) ?? resourceConv ?? traceRun.get(span.traceId);
        const c: SpanCtx = {
          resource,
          scope: ss.scope,
          span,
          traceId: span.traceId,
          spanId: span.spanId,
          sessionId: conv ?? span.traceId,
          conversation: conv !== undefined && conv !== span.traceId,
          agent,
          tree,
        };
        const version = ownVersion ?? str(span.attributes, "app.version");
        if (version) c.agentVersion = version;
        if (instance && span.parentSpanId && !local!.has(span.parentSpanId)) c.instance = instance;
        if (nestedLoops.has(span)) c.asAgent = true;
        const runId = str(span.attributes, ...RUN_KEYS) ?? str(resource, ...RUN_KEYS);
        if (runId) c.runId = runId;
        const d = durable.get(span);
        if (d) c.durable = d;
        if (underReplay(tree, span.traceId, span.spanId)) c.replayed = true;
        const sub = enclosingSubagent(tree, span.traceId, span.parentSpanId);
        // Earlier spans were waiting for this one and it puts them under a subagent: stored events may need to move.
        if (waited.has(span) && (sub || tree.get(span.traceId, span.spanId)?.subagent)) {
          rehome.set(`${span.traceId}\0${c.sessionId}`, { traceId: span.traceId, from: conv ?? span.traceId });
        }
        if (sub) {
          c.subagentId = sub;
          c.sessionId = childSessionId(span.traceId, sub);
        } else if (agent === "claude-code") {
          // Claude Code's beta spans name the subagent that issued them (agent_id), as its log events do:
          // they stay in the main session, tagged with that subagent.
          const aid = str(span.attributes, "agent_id");
          if (aid) c.subagentId = aid;
        }
        // An agent span's own session, where a prompt that a model call under it gives goes (placeHeld).
        const node = tree.get(span.traceId, span.spanId);
        if (node && (node.turn || node.subagent)) {
          node.sessionId = c.sessionId;
          node.conversation = c.conversation;
        }
        // A nested span gives its agent its prompt (not a durable run's: its traces are steps, not turns).
        if (!d && agent !== "claude-code" && span.parentSpanId) {
          const to = promptAgent(tree, span.traceId, span.parentSpanId);
          if (to === "unknown") c.promptTo = ctx.spanTree ? "held" : undefined;
          else if (to) {
            c.promptTo = { id: promptId(span.traceId, to.spanId, to.node) };
            if (to.node.startMs !== undefined) c.promptTo.ts = to.node.startMs;
          }
        }
        try {
          const events = await mapSpan(c, ctx, store);
          for (const e of events) add(e);
          if (c.heldPrompt) tree.holdPrompt(span.traceId, c.heldPrompt);
          // A loop stored as a plain span before its ai.toolCall arrived: its subagent events replace the stored ones.
          if (lateSpans.has(span)) {
            const key = `${span.traceId}\0${c.sessionId}`;
            const r = rehome.get(key) ?? { traceId: span.traceId, from: c.sessionId };
            r.replace = [...(r.replace ?? []), ...events];
            rehome.set(key, r);
          }
        } catch (err) {
          result.rejected++;
          if (result.errors.length < 5) result.errors.push(`span ${span.spanId}: ${(err as Error).message}`);
        }
      }
    }
  }
  // Prompts of model calls whose agent span was not known: placed once it is (else held for a later batch).
  if (ctx.spanTree) {
    for (const t of batchTraces) {
      for (const p of tree.takePrompts(t)) {
        const to = promptAgent(tree, t, p.parentSpanId);
        if (to === "unknown") tree.holdPrompt(t, p);
        else if (to) add(placeHeld(p, t, to.spanId, to.node));
      }
    }
  }
  if (dropped.size) result.events = result.events.filter((_, i) => !dropped.has(i));
  result.events = startsFirst(result.events);
  if (rehome.size) result.rehome = [...rehome.values()];
  return result;
}

/**
 * Each session.start before the events of its session and trace at its time that came before it.
 * An exporter sends a span after its children (they end first), so a model call gives its agent
 * the prompt at the agent's start before the agent's session.start is mapped, and the store lists
 * events of one time in the order they came. A conversation's other traces keep their places.
 */
function startsFirst(events: AgentEvent[]): AgentEvent[] {
  // The first event of each session, trace and time that is not a session.start.
  const first = new Map<string, number>();
  let moved = false;
  const rank = events.map((e, i) => {
    const key = `${e.sessionId}\0${e.traceId ?? ""}\0${e.ts}`;
    if (e.kind !== "session.start") {
      if (!first.has(key)) first.set(key, i);
      return i;
    }
    const at = first.get(key);
    if (at === undefined) return i;
    moved = true;
    return at - 0.5;
  });
  if (!moved) return events;
  return events.map((e, i) => ({ e, i, r: rank[i]! })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.e);
}

/** A held model-call prompt given to agent span `spanId` (see HeldPrompt): its id, session and time are the agent's. */
function placeHeld(p: HeldPrompt, traceId: string, spanId: string, node: SpanNode): AgentEvent {
  const { subagentId: _s, turnId: _t, ...rest } = p.event;
  const e: AgentEvent = { ...rest, id: promptId(traceId, spanId, node), ts: node.startMs ?? p.event.ts };
  if (node.subagent) {
    e.sessionId = childSessionId(traceId, spanId);
    e.subagentId = spanId;
  } else if (node.sessionId) e.sessionId = node.sessionId;
  const conversation = node.conversation ?? p.event.turnId !== undefined;
  if (conversation) e.turnId = traceId;
  derivedPrompts.set(e, p.callStart);
  return e;
}

// ---------------------------------------------------------------- logs

/** Agent event namespaces: claude_code.api_request → ("claude_code", "api_request"). */
const AGENT_EVENT = /^(claude_code|gemini_cli|codex|qwen_code)\.(.+)$/;

/**
 * Event name of a log record: the event_name field, the event.name attribute
 * (Claude Code puts the short form there: "api_request"), or a dotted body.
 * A namespaced candidate wins over a short one.
 */
function logEventName(rec: OtelLogRecord): string | undefined {
  const fromAttr = str(rec.attributes, "event.name");
  const fromBody = typeof rec.body === "string" && /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/i.test(rec.body) ? rec.body : undefined;
  const candidates = [rec.eventName, fromAttr, fromBody].filter((x): x is string => !!x);
  return candidates.find((n) => n.includes(".")) ?? candidates[0];
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Log time in ms: time_unix_nano, else observed time, else an ISO event.timestamp attribute. */
function logTime(rec: OtelLogRecord): { ms: number; nanos: string } {
  if (!unsetTime(rec.timeUnixNano)) return { ms: nanosToMs(rec.timeUnixNano), nanos: rec.timeUnixNano };
  if (!unsetTime(rec.observedTimeUnixNano)) return { ms: nanosToMs(rec.observedTimeUnixNano), nanos: rec.observedTimeUnixNano };
  const iso = str(rec.attributes, "event.timestamp");
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? { ms, nanos: `${ms}000000` } : { ms: Date.now(), nanos: "0" };
}

/** Maps decoded ExportLogsServiceRequest content to events. */
export async function mapLogs(batch: ResourceLogs[], ctx: MapContext): Promise<MapResult> {
  const store = new Blobs(ctx);
  const result: MapResult = { events: [], rejected: 0, errors: [] };
  for (const rl of batch) {
    for (const sl of rl.scopeLogs) {
      for (const rec of sl.logRecords) {
        try {
          result.events.push(...(await mapLog(rec, rl.resource.attributes, sl.scope, ctx, store)));
        } catch (err) {
          result.rejected++;
          if (result.errors.length < 5) result.errors.push(`log record: ${(err as Error).message}`);
        }
      }
    }
  }
  return result;
}

async function mapLog(rec: OtelLogRecord, resource: Attrs, scope: OtelScope, ctx: MapContext, store: Blobs): Promise<AgentEvent[]> {
  const a = rec.attributes;
  const name = logEventName(rec);
  const agent = detectAgent(resource, scope, name);
  const cc = agent === "claude-code";
  const { ms: ts, nanos } = logTime(rec);
  const conv = conversationOf(a) ?? (rec.traceId ? ctx.traceSessions?.get(rec.traceId) : undefined) ?? conversationOf(resource);
  const sessionId = conv ?? rec.traceId ?? `otel-logs-${agent}-${dayOf(ts)}`;
  // Logs have no id: hash what identifies the record (same record → same id on re-export).
  const key = hashParts(
    "otel-log",
    nanos,
    name ?? "",
    rec.traceId ?? "",
    rec.spanId ?? "",
    str(resource, "service.name") ?? "",
    sha256Hex(stableJson({ a, b: rec.body ?? null })),
  );
  // The details record of a model call carries its input history: paged, marked on its assistant.message (anchorRaw).
  const kept =
    ctx.keepRaw === false
      ? undefined
      : await store.raw({ format: "otlp.log", v: 0, resource, scope: { name: scope.name, version: scope.version }, log: rec }, name === "gen_ai.client.inference.operation.details");
  const raw = kept?.ref;
  const version = str(resource, "service.version") ?? str(a, "app.version");
  const runId = str(a, ...RUN_KEYS) ?? str(resource, ...RUN_KEYS);
  const promptId = str(a, "prompt.id");
  const subagentId = str(a, "agent_id");
  // Claude Code: the agent that spawned this subagent (absent for the main session and its direct children).
  const parentAgent = str(a, "parent_agent_id");
  const out: AgentEvent[] = [];
  const draft = () => new Draft(store, ctx.maxInlineBytes, raw);
  const emit = (slot: number, kind: EventKind, at: number, d: Draft, extra: Partial<AgentEvent> = {}, id?: string) => {
    const e: AgentEvent = { id: id ?? hashParts(key, slot), v: SCHEMA_VERSION, sessionId, ts: at, agent, kind, source: LOG_SOURCE, payload: d.payload };
    if (rec.traceId) e.traceId = rec.traceId;
    if (rec.spanId) e.spanId = rec.spanId;
    if (version) e.agentVersion = version;
    if (runId) e.runId = runId;
    if (promptId) e.turnId = promptId;
    if (subagentId) e.subagentId = subagentId;
    if (parentAgent) e.payload.parentAgentId = parentAgent;
    if (d.blobs.length) e.blobs = d.blobs;
    Object.assign(e, extra);
    out.push(e);
  };

  const suffix = name ? (AGENT_EVENT.exec(name)?.[2] ?? name) : undefined;
  // The start is the log's time less its duration. A duration that reaches past what a Date holds
  // on either side of the log's time is dropped, and the start is then the log's time: a session
  // ends at its last activity, and a compaction is placed at the log's time and ends a duration later.
  const logged = num(a, "duration_ms");
  const back = logged !== undefined ? ts - Math.round(logged) : ts;
  const durationMs = logged !== undefined && Math.abs(back) <= MAX_DATE_MS && Math.abs(ts + logged) <= MAX_DATE_MS ? logged : undefined;
  const startTs = durationMs !== undefined ? back : ts;
  const timing = durationMs !== undefined ? { durationMs } : {};
  const usage = usageOf(a);
  const model = str(a, "model", "gen_ai.response.model", "gen_ai.request.model");
  const requestId = cc ? str(a, "request_id") : undefined;

  if (suffix === "user_prompt") {
    const d = draft().set("promptLength", num(a, "prompt_length")).set("command", str(a, "command_name"));
    await d.content("text", content(str(a, "prompt_text", "prompt")));
    emit(0, "user.message", ts, d, {}, cc && promptId ? ccPromptId(sessionId, promptId) : undefined);
  } else if ((suffix === "api_request" || suffix === "api_response" || suffix === "sse_event") && usage) {
    // A completed model call. Gemini CLI's and Codex's api_request carry no
    // tokens and fall through to notification, so each call is counted once.
    const hints = priceHints(a);
    const d = draft()
      .set("provider", cc ? "anthropic" : providerName(str(a, "gen_ai.provider.name", "gen_ai.system", "provider")))
      .set("requestModel", model)
      .set("ok", true)
      .set("statusCode", num(a, "status_code"))
      .set("requestId", requestId)
      .set("serviceTier", serviceTier(a))
      .set("speed", tierValue(str(a, "speed")))
      .set("cacheWrite1hTokens", hints.cacheWrite1hTokens)
      .set("inferenceGeo", hints.inferenceGeo)
      .set("reasoningTokens", reasoningTokens(a))
      .set("skill", skillTag(a))
      .set("event", name);
    emit(0, "llm.call", startTs, d, { ...timing, ...(model ? { model } : {}), usage }, requestId ? ccLlmId(sessionId, requestId, "call") : undefined);
  } else if (suffix === "api_error") {
    const d = draft()
      .set("requestModel", model)
      .set("ok", false)
      .set("error", str(a, "error", "error.message"))
      .set("statusCode", num(a, "status_code"))
      .set("attempt", num(a, "attempt"))
      .set("requestId", requestId)
      .set("event", name);
    emit(0, "llm.call", startTs, d, { ...timing, ...(model ? { model } : {}) });
  } else if (suffix === "assistant_response") {
    const text = content(str(a, "response"));
    const d = draft().set("responseLength", num(a, "response_length"));
    await d.content("text", text);
    emit(0, "assistant.message", ts, d, model ? { model } : {}, requestId ? ccLlmId(sessionId, requestId, "text") : undefined);
  } else if (suffix === "tool_result" || suffix === "tool_call") {
    const tool = str(a, "tool_name", "function_name", "gen_ai.tool.name") ?? "tool";
    const explicitId = str(a, "tool_use_id", "call_id", "gen_ai.tool.call.id");
    const toolUseId = explicitId ?? key.slice(0, 16);
    const ok = bool(a, "success") ?? !str(a, "error", "error_type");
    const input = toolInput(first(a, "tool_input", "tool_parameters", "function_args", "arguments", "gen_ai.tool.call.arguments"));
    const s = draft().set("tool", tool).set("toolUseId", toolUseId).set("server", str(a, "mcp_server_name", "mcp_server.name"));
    await s.content("input", input);
    emit(1, "tool.start", startTs, s, {}, cc && explicitId ? ccToolId(sessionId, explicitId, "start") : undefined);
    const e = draft()
      .set("tool", tool)
      .set("toolUseId", toolUseId)
      .set("ok", ok)
      .set("durationMs", durationMs)
      .set("error", str(a, "error", "error_type"))
      .set("decision", str(a, "decision", "decision_type"))
      .set("source", str(a, "decision_source", "source"));
    await e.content("output", maybeJson(first(a, "tool_result", "output", "gen_ai.tool.call.result")));
    emit(0, "tool.end", ts, e, timing, cc && explicitId ? ccToolId(sessionId, explicitId, "end") : undefined);
  } else if (suffix === "compaction") {
    const ok = bool(a, "success");
    const d = draft()
      .set("trigger", str(a, "trigger") === "manual" ? "manual" : "auto")
      .set("tokensBefore", num(a, "tokens_before", "pre_tokens", "input_tokens"))
      .set("tokensAfter", num(a, "tokens_after", "post_tokens"))
      .set("ok", ok)
      .set("error", ok === false ? str(a, "error") : undefined);
    emit(0, "context.compact", ts, d, timing);
  } else if ((suffix === "skill_activated" || suffix === "skill_invocation") && skillTag(a)) {
    // Claude Code's skill_activated (the Skill tool or a /command) and Codex's skill_invocation:
    // the skill was invoked. Recorded as the transcript adapters record a skill the harness
    // loaded (harness.loaded, loadedBy invoked_skills), which is what session skill tags read.
    const d = draft()
      .set("kind", "harness.loaded")
      .set("loadedBy", "invoked_skills")
      .set("skills", [skillTag(a)])
      .set("trigger", str(a, "invocation_trigger", "skill.invocation_type"))
      .set("scope", str(a, "skill.source", "skill.scope"))
      .set("plugin", str(a, "plugin.name", "skill.plugin_id"))
      .set("event", name);
    emit(0, "notification", ts, d);
  } else if (weightsDraft(suffix)) {
    emit(0, "notification", ts, weightsDraft(suffix)!(draft(), a));
  } else if (suffix === "agent_response" && content(str(a, "response"))) {
    // Codex: a final answer of the main agent or of a spawned subagent (otel.log_agent_responses).
    const d = draft().set("responseLength", num(a, "response_length")).set("truncated", bool(a, "response_truncated") || undefined);
    await d.content("text", content(str(a, "response")));
    emit(0, "assistant.message", ts, d, model ? { model } : {});
    // A subagent's thread is its own conversation: link it to the thread that spawned it.
    const parent = str(a, "parent.conversation.id");
    if (str(a, "agent.type") === "subagent" && parent && parent !== sessionId) {
      const s = draft().set("parentSessionId", parent).set("source", "subagent").set("event", name);
      emit(1, "session.start", ts, s, {}, hashParts("otel-codex-subagent", sessionId));
    }
  } else if (name === "gen_ai.choice" || name === "gen_ai.client.inference.operation.details") {
    const text = assistantText(name === "gen_ai.choice" ? messagesFrom(rec.body, true) : outputMessages(a));
    if (text) emit(0, "assistant.message", ts, await draft().content("text", text), model ? { model } : {});
    await anchorRaw(out, kept, "assistant.message", store);
  } else {
    const d = draft()
      .set("type", suffix && name !== suffix ? suffix : "log")
      .set("event", name)
      .set("severity", rec.severityText || (rec.severityNumber ? rec.severityNumber : undefined));
    if (rec.body !== undefined && rec.body !== name) await d.content("body", rec.body);
    await d.attributes("attributes", a, new Set(["event.name", "event.timestamp", "session.id"]));
    emit(0, "notification", ts, d);
  }
  return out;
}
