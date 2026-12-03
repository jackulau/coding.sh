// Events captured twice: once live (a hook, plugin or OTel) and once from the
// agent's own transcript (backfill). Most events share a natural id across the
// two paths, so the store dedupes them. The ones that cannot are matched here,
// in both directions.
//
// Prompts and replies: a hook prompt has no natural id (Claude's
// UserPromptSubmit carries no entry uuid), so copies are matched by text:
// - backfill: a transcript prompt/reply whose text a live copy of the same
//   session already has is dropped (live wins);
// - spool ingest: a live prompt/reply that a backfill already stored for the
//   same moment is dropped (the live path saw it first, but too late).
// A stop prompt ("[Request interrupted by user") is the exception both ways:
// every stop writes the same text, and a live window stores it at its
// transcript entry's time, so it is a copy only of one stored at that time.
// A transcript without timestamps (Cursor) marks its prompts and replies
// `untimed` with the time the file was last written when read: the n-th live
// copy of a text in a session pairs with the n-th transcript copy of it, in
// either direction; a live one after that time is not in the transcript read.
// Matching runs on stored form (after redaction and metadata stripping), the
// form the stored copy has. Metadata mode keeps no text, so there two copies
// of one kind match by time alone.
//
// Session start and end: each path records its own (a hook fires SessionStart
// on every resume, a transcript import opens the session at its first line and
// may close it when the file has gone idle), so a session keeps the starts and
// ends of whichever path stored them first:
// - session.start: dropped when the other path already stored one, unless it
//   alone links the session to a parent;
// - session.end: dropped when the other path already stored an end at or
//   after it with no activity in between (a live end that follows a resume
//   the backfill closed early is kept).
//
// Compactions: a hook fires before the agent compacts (PreCompact) and the
// transcript records the compaction when it is written, seconds to minutes
// later, with no id the hook could know. Each compaction one path stored pairs
// with at most one of the other's: a transcript compaction is a copy of the
// latest unpaired live one up to COMPACT_SLACK_MS before it, and a live one of
// the earliest unpaired transcript one up to COMPACT_SLACK_MS after it.
// What only the live path knows: the run (runId), the gateway its model calls
// went through, the host app that launched the agent (via, hostThreadId) and the
// start commit an old hook read (session.start's git). When the import stored
// its copy first, the live copy stays out (an event under an id already stored,
// or a copy dropped above), and these are carried onto the stored copy
// (carryLiveMarks), so a session ends up with them in either order.
import type { AgentEvent } from "../schema/index.ts";
import { INTERRUPT_PROMPT } from "../adapters/_shared/claude-transcript.ts";
import type { IndexStore } from "./types.ts";
import { isBackfillEvent } from "./sessions.ts";

export const MESSAGE_KINDS = ["user.message", "assistant.message"];
const SESSION_KINDS = ["session.start", "session.end"];
const COMPACT = "context.compact";

/**
 * Max distance between the two copies of one prompt: the hook fires and the
 * transcript line is written at submit time, milliseconds apart.
 */
export const COPY_SLACK_MS = 5_000;

/** Max distance from a compaction hook to the transcript's record of it (the summary call runs in between). */
export const COMPACT_SLACK_MS = 10 * 60_000;

/** Natural key for a prompt/reply: kind + whitespace-folded text. */
export function messageKey(e: AgentEvent): string | undefined {
  if (!MESSAGE_KINDS.includes(e.kind) || typeof e.payload.text !== "string") return undefined;
  const t = e.payload.text.replace(/\s+/g, " ").trim().slice(0, 4000);
  return t ? `${e.kind}\u0000${t}` : undefined;
}

interface Stored {
  kind: string;
  ts: number;
  key?: string;
  parent?: boolean;
  /** Untimed transcript entry: written at or before this time. */
  untimed?: number;
}

interface SessionCopies {
  live: Stored[];
  backfill: Stored[];
  /** Latest stored event that is not a session.end; read only when a live end needs it. */
  lastActivity?: number;
}

export interface CopyFilter {
  /** True when `e` (stored form) is a copy of what the other capture path already stored for its session. */
  isCopy(e: AgentEvent): Promise<boolean>;
}

const untimedBy = (e: AgentEvent): number | undefined => (typeof e.payload.untimed === "number" ? e.payload.untimed : undefined);
const hasParent = (e: AgentEvent): boolean => typeof e.payload.parentSessionId === "string" && e.payload.parentSessionId !== "";

/** Per-run filter; each session's stored prompts, replies, starts, ends and compactions are read once. */
export function copyFilter(index: IndexStore): CopyFilter {
  const cache = new Map<string, SessionCopies>();
  // Latest event of this run per session (not yet stored, or stored after the cache was read).
  const seen = new Map<string, number>();
  // Stored compactions of the other path that this run already paired.
  const paired = new Set<Stored>();
  // Prompts/replies of this run per session, path and text, copies included: the next one's position.
  const runCount = new Map<string, number>();
  const position = (e: AgentEvent, backfill: boolean, key: string): number => {
    const k = `${e.sessionId}\u0000${backfill ? "b" : "l"}\u0000${key}`;
    const n = runCount.get(k) ?? 0;
    runCount.set(k, n + 1);
    return n;
  };
  const load = async (sessionId: string) => {
    let c = cache.get(sessionId);
    if (!c) {
      c = { live: [], backfill: [] };
      for (const e of await index.listEvents(sessionId, { kinds: [...MESSAGE_KINDS, ...SESSION_KINDS, COMPACT] })) {
        (isBackfillEvent(e) ? c.backfill : c.live).push({ kind: e.kind, ts: e.ts, key: messageKey(e), parent: hasParent(e), untimed: untimedBy(e) });
      }
      cache.set(sessionId, c);
    }
    return c;
  };
  const lastActivity = async (sessionId: string, c: SessionCopies): Promise<number> => {
    if (c.lastActivity === undefined) {
      c.lastActivity = -Infinity;
      for (const e of await index.listEvents(sessionId)) if (e.kind !== "session.end" && e.ts > c.lastActivity) c.lastActivity = e.ts;
    }
    return Math.max(c.lastActivity, seen.get(sessionId) ?? -Infinity);
  };
  const sessionCopy = async (e: AgentEvent, backfill: boolean): Promise<boolean> => {
    const c = await load(e.sessionId);
    const other = (backfill ? c.live : c.backfill).filter((o) => o.kind === e.kind);
    if (!other.length) return false;
    if (e.kind === "session.start") return !hasParent(e) || other.some((o) => o.parent);
    // A transcript end is a copy of a live end at or after it.
    if (backfill) return other.some((o) => o.ts >= e.ts - COPY_SLACK_MS);
    // A live end is a copy of a transcript end before it when nothing happened in between.
    const before = other.filter((o) => o.ts <= e.ts + COPY_SLACK_MS);
    if (!before.length) return false;
    const last = Math.max(...before.map((o) => o.ts));
    return (await lastActivity(e.sessionId, c)) <= last + COPY_SLACK_MS;
  };
  const compactCopy = async (e: AgentEvent, backfill: boolean): Promise<boolean> => {
    const c = await load(e.sessionId);
    // Live compactions come first: a transcript one looks back for its hook, a hook looks ahead.
    const gap = (o: Stored) => (backfill ? e.ts - o.ts : o.ts - e.ts);
    let best: Stored | undefined;
    for (const o of backfill ? c.live : c.backfill) {
      if (o.kind !== COMPACT || paired.has(o) || gap(o) < -COPY_SLACK_MS || gap(o) > COMPACT_SLACK_MS) continue;
      if (!best || gap(o) < gap(best)) best = o;
    }
    if (best) paired.add(best);
    return best !== undefined;
  };
  return {
    async isCopy(e) {
      const backfill = isBackfillEvent(e);
      if (SESSION_KINDS.includes(e.kind)) return sessionCopy(e, backfill);
      if (!backfill) seen.set(e.sessionId, Math.max(e.ts, seen.get(e.sessionId) ?? -Infinity));
      if (e.kind === COMPACT) return compactCopy(e, backfill);
      if (!MESSAGE_KINDS.includes(e.kind)) return false;
      const c = await load(e.sessionId);
      const key = messageKey(e);
      // Untimed transcript: pair the n-th copy of a text on one path with the n-th on the other.
      // A transcript replays whole each run; a live copy counts the stored live ones before it, and
      // only transcript entries read after it happened.
      if (key !== undefined) {
        const same = (o: Stored) => o.key === key;
        if (backfill) {
          if (untimedBy(e) !== undefined) return position(e, true, key) < c.live.filter(same).length;
        } else if (c.backfill.some((o) => same(o) && o.untimed !== undefined)) {
          const n = position(e, false, key) + c.live.filter(same).length;
          return n < c.backfill.filter((o) => same(o) && o.untimed !== undefined && o.untimed >= e.ts - COPY_SLACK_MS).length;
        }
      }
      // A stop prompt: every stop writes the same text, and a live window stores it at its entry's time, so
      // it is a copy only of one the other path stored at that time. Two stops can be seconds apart.
      const stop = key !== undefined && e.kind === "user.message" && INTERRUPT_PROMPT.test(String(e.payload.text));
      const near = (o: Stored) => (stop ? o.ts === e.ts : Math.abs(o.ts - e.ts) <= COPY_SLACK_MS);
      // A transcript copy matches live text anywhere in the session (other live paths stamp their own times).
      // A live event is new: it is a copy only of the same moment's transcript entry. No text: time alone.
      const anywhere = backfill && !stop;
      return (backfill ? c.live : c.backfill).some((o) => o.kind === e.kind && (key !== undefined && o.key !== undefined ? o.key === key && (anywhere || near(o)) : near(o)));
    },
  };
}

const MARKS = ["gateway", "via", "hostThreadId", "git", "trial", "scope"] as const;

/** A live event that carries something only the live path knows (see the top of this file). */
export function hasLiveMarks(e: AgentEvent): boolean {
  return !isBackfillEvent(e) && (e.runId !== undefined || MARKS.some((k) => e.payload[k] !== undefined));
}

/** `to` with the marks of `from` it lacks; `to` itself when it lacks none. */
function withMarks(to: AgentEvent, from: AgentEvent): AgentEvent {
  let payload = to.payload;
  for (const k of MARKS) if (from.payload[k] !== undefined && payload[k] === undefined) payload = { ...payload, [k]: from.payload[k] };
  const runId = to.runId ?? from.runId;
  if (payload === to.payload && runId === to.runId) return to;
  const out: AgentEvent = { ...to, payload };
  if (runId !== undefined) out.runId = runId;
  return out;
}

/**
 * Carries the marks of live events that were not stored (`late`: hasLiveMarks events whose id was
 * already stored, or dropped by copyFilter) onto the import's stored copies: the event under the same
 * id, or for a session.start the import's starts. Needs replaceSessionEvents (a store without it keeps
 * the import's copies as they are).
 */
export async function carryLiveMarks(index: IndexStore, late: readonly AgentEvent[]): Promise<void> {
  if (!late.length || !index.replaceSessionEvents) return;
  const bySession = new Map<string, AgentEvent[]>();
  for (const e of late) bySession.set(e.sessionId, [...(bySession.get(e.sessionId) ?? []), e]);
  for (const [sessionId, events] of bySession) {
    const stored = await index.listEvents(sessionId, { kinds: [...new Set(events.map((e) => e.kind))] });
    const byId = new Map(stored.map((e) => [e.id, e]));
    const out = new Map<string, AgentEvent>();
    for (const e of events) {
      const same = byId.get(e.id);
      const targets = same ? [same] : e.kind === "session.start" ? stored.filter((o) => o.kind === "session.start") : [];
      for (const t of targets) {
        if (!isBackfillEvent(t)) continue;
        const cur = out.get(t.id) ?? t;
        const next = withMarks(cur, e);
        if (next !== cur) out.set(t.id, next);
      }
    }
    if (out.size) await index.replaceSessionEvents(sessionId, [...out.keys()], [...out.values()]);
  }
}
