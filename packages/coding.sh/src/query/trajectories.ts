// `coding.sh export trajectories`: one trajectory per session, as an ATIF-v1.8
// trajectory (src/eval/atif.ts) or an OpenAI chat fine-tuning example
// (src/eval/openai.ts), one JSON object per line.
//
// Events are read with their whole text (src/core/whole-payload.ts), not the
// previews stored on them, and every string goes through the redactor. A text
// whose blob gc removed stays a preview: the line marks it and counts it in
// cut_fields. The system prompt and the tools come from the session's first
// model call that coding.sh proxy logged with its tools (or, with none, its
// system prompt); sessions captured without the proxy have neither. A session
// with no prompt text or no reply stored is skipped with a reason.
import { createHash, randomBytes } from "node:crypto";
import { isAdvisorCall } from "../core/models.ts";
import type { Redactor } from "../core/redact.ts";
import type { AgentEvent, BlobStore, IndexStore, Session } from "../core/types.ts";
import { mapWhole, wholeEventRead } from "../core/whole-payload.ts";
import { atifFromStore, compact, type AtifTrajectory } from "../eval/atif.ts";
import { openAITool, toOpenAI, type OpenAIExample } from "../eval/openai.ts";

export const TRAJECTORY_FORMATS = ["atif", "openai"] as const;
export type TrajectoryFormat = (typeof TRAJECTORY_FORMATS)[number];

/** Why a session was not written. */
export const SKIP = {
  metadata: "capture.mode is metadata: text is not exported",
  noPrompt: "no prompt text stored (captured in metadata mode, or the source records none)",
  noReply: "no reply stored",
} as const;

export interface TrajectoryEntry {
  session_id: string;
  agent: string;
}

export interface TrajectoryExported extends TrajectoryEntry {
  /** Texts in the line that are still previews because the blob with their whole text is gone; absent when none. */
  cut_fields?: number;
}

export interface TrajectorySkip extends TrajectoryEntry {
  reason: string;
}

export interface TrajectoryOptions {
  index: Pick<IndexStore, "getSession" | "listEvents">;
  blobs: BlobStore;
  format: TrajectoryFormat;
  /** Applied to every string written: the capture rules and the secret rules. */
  redactor: Redactor;
  /** capture.mode is "metadata": no session is written. */
  metadata?: boolean;
  write: (line: string) => void | Promise<void>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

async function blobJson(blobs: BlobStore, ref: string | undefined): Promise<unknown> {
  if (!ref) return undefined;
  const text = await blobs.getText(ref).catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A stored system value as text: an Anthropic string or text blocks, or a Responses `instructions` string. */
function systemText(v: unknown): string | undefined {
  if (typeof v === "string") return v || undefined;
  if (!Array.isArray(v)) return undefined;
  const parts = v.map((b) => (b && typeof b === "object" ? str((b as Record<string, unknown>).text) : str(b))).filter((t): t is string => !!t);
  return parts.length ? parts.join("\n\n") : undefined;
}

/**
 * The system prompt and tools the agent ran with: from the first model call
 * coding.sh proxy logged with a tools array (the agent's own loop; a side call
 * such as a title usually sends none), else the first with a system prompt.
 */
export async function promptAndTools(events: readonly AgentEvent[], blobs: BlobStore): Promise<{ systemPrompt?: string; toolDefinitions?: Record<string, unknown>[] }> {
  const calls = events.filter((e) => e.kind === "llm.call" && !isAdvisorCall(e));
  const call = calls.find((e) => str(e.payload.toolsRef)) ?? calls.find((e) => str(e.payload.systemRef));
  if (!call) return {};
  const systemPrompt = systemText(await blobJson(blobs, str(call.payload.systemRef)));
  const tools = await blobJson(blobs, str(call.payload.toolsRef));
  const toolDefinitions = Array.isArray(tools) ? tools.map(openAITool).filter((t) => t !== undefined) : [];
  return compact({ systemPrompt, toolDefinitions: toolDefinitions.length ? toolDefinitions : undefined });
}

/** Why `t` cannot be written whole, or undefined when it can. */
function emptyReason(t: AtifTrajectory): string | undefined {
  if (!t.steps.some((s) => s.source === "user" && !s.is_copied_context && s.message.trim())) return SKIP.noPrompt;
  if (!t.steps.some((s) => s.source === "agent" && (s.message.trim() || s.tool_calls?.length))) return SKIP.noReply;
  return undefined;
}

/** Why `x` is not a usable chat example, or undefined when it is. */
function openAIReason(x: OpenAIExample): string | undefined {
  if (!x.messages.some((m) => m.role === "user")) return SKIP.noPrompt;
  if (!x.messages.some((m) => m.role === "assistant")) return SKIP.noReply;
  return undefined;
}

/** The cut_fields of `t` and of every subagent trajectory in it. */
function atifCut(t: AtifTrajectory): number {
  const own = (t.extra?.coding_sh as { cut_fields?: number } | undefined)?.cut_fields ?? 0;
  return own + (t.subagent_trajectories ?? []).reduce((n, s) => n + atifCut(s), 0);
}

/** One session read with its whole text, its subagents with it (atifFromStore). */
async function trajectoryOf(session: Session, o: TrajectoryOptions): Promise<AtifTrajectory> {
  const cache = new Map<string, Promise<AgentEvent[]>>();
  const cut = new Map<string, string[]>();
  const whole = async (e: AgentEvent, blobs: BlobStore): Promise<AgentEvent> => {
    const r = await wholeEventRead(e, blobs);
    if (r.cut.length) cut.set(e.id, r.cut);
    return r.event;
  };
  const events = (id: string): Promise<AgentEvent[]> => {
    let p = cache.get(id);
    if (!p) cache.set(id, (p = o.index.listEvents(id).then((evs) => mapWhole(evs, o.blobs, whole))));
    return p;
  };
  const index = { getSession: (id: string) => (id === session.id ? Promise.resolve(session) : o.index.getSession(id)), listEvents: events };
  const { systemPrompt, toolDefinitions } = await promptAndTools(await events(session.id), o.blobs);
  return atifFromStore(index, session.id, { redactor: o.redactor, obsMax: Infinity, systemPrompt, toolDefinitions, cut });
}

/**
 * Write one line per session that has its text; say why each other one was
 * skipped. `cut_fields`: the texts still previews over every line written.
 */
export async function exportTrajectories(sessions: Iterable<Session>, o: TrajectoryOptions): Promise<{ exported: TrajectoryExported[]; skipped: TrajectorySkip[]; cut_fields: number }> {
  const exported: TrajectoryExported[] = [];
  const skipped: TrajectorySkip[] = [];
  let total = 0;
  for (const s of sessions) {
    const entry = { session_id: s.id, agent: s.agent };
    if (o.metadata) {
      skipped.push({ ...entry, reason: SKIP.metadata });
      continue;
    }
    const t = await trajectoryOf(s, o);
    let reason = emptyReason(t);
    let line = "";
    let cut = 0;
    if (!reason && o.format === "openai") {
      const x = toOpenAI(t);
      reason = openAIReason(x);
      line = JSON.stringify(x);
      cut = (x.metadata.cut_fields as number | undefined) ?? 0;
    } else if (!reason) {
      line = JSON.stringify(t);
      cut = atifCut(t);
    }
    if (reason) {
      skipped.push({ ...entry, reason });
      continue;
    }
    await o.write(`${line}\n`);
    exported.push(cut ? { ...entry, cut_fields: cut } : entry);
    total += cut;
  }
  return { exported, skipped, cut_fields: total };
}

/** A seed for --sample when none is given: 8 hex characters. */
export const newSeed = (): string => randomBytes(4).toString("hex");

/** mulberry32 seeded from the sha256 of `seed`: the same seed gives the same numbers. */
function rng(seed: string): () => number {
  let a = createHash("sha256").update(seed).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * `n` of `items` picked at random (reservoir sampling), in the order they
 * came. The same items in the same order and the same seed pick the same ones.
 */
export async function sample<T>(items: AsyncIterable<T>, n: number, seed: string): Promise<{ picked: T[]; seen: number }> {
  const next = rng(seed);
  const kept: { x: T; i: number }[] = [];
  let seen = 0;
  for await (const x of items) {
    const i = seen++;
    if (kept.length < n) kept.push({ x, i });
    else {
      const j = Math.floor(next() * seen);
      if (j < n) kept[j] = { x, i };
    }
  }
  return { picked: kept.sort((a, b) => a.i - b.i).map((k) => k.x), seen };
}
