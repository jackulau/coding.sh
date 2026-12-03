// Cache breaks: a model call that finds the prompt cache gone. Every prompt
// token after the first change is billed again at the write (or full input)
// rate instead of the cache-read rate, so a context rewrite can cost more than
// it saves ("The Hidden Costs of Forgetting", arXiv 2610.35496: total tokens
// fell in 31 of 42 trajectory-deletion configs, caching-aware cost in none).
// Pure over a session's events, as a fold (foldCacheBreaks) live ingest keeps.
//
// Per scope (sessionId, subagentId), over llm.call events with usage, P = input
// + cache reads + cache writes. A call breaks the cache when the previous call
// in its scope used the cache (has a cache field), had P > 4096, and this call
// read less than half of that from cache, losing more than 2048 tokens:
// lost = min(prev P, this P) − this call's cache reads. A token count that is
// not a whole number from 0 to 2^53 - 1 is absent, as in stats.usage: it adds
// nothing to P or the reads, and it is not a cache field.
// Cause, first match: a context.compact in the scope between the two calls;
// a different model; a gap past the cache lifetime (5 minutes, or 1 hour when
// the previous call wrote to the 1-hour cache); else other.
// An idle break also says where the wait was (CacheBreak.idle): `wait` when one
// tool call in the scope between the two calls ran at least the cache lifetime
// (a foreground wait, such as a subagent polling a job with a 10-minute Bash
// timeout); else `subagent` when the scope is a subagent (idle between turns,
// waiting for its coordinator or a notification); else `away` (the main session
// idle between turns: the person was away).
import type { AgentEvent, CacheBreakCause, CacheBreakStats, CacheIdleKind, Usage } from "../schema/index.ts";
import { isAdvisorCall, modelOf } from "./models.ts";
import { billableUsage, cacheWrite1h, callRates, callTier, eventPrice, geoValue, pricesFor, promptTokens, tokenCount, type Prices } from "./pricing.ts";

export interface CacheBreak {
  /** The llm.call that paid again, and the one before it in the same scope. */
  eventId: string;
  prevEventId: string;
  cause: CacheBreakCause;
  /** For an idle break: where the wait was. */
  idle?: CacheIdleKind;
  lostTokens: number;
  /** Time from the end of the previous call to the start of this one. */
  gapMs: number;
  /** lostTokens × (write or input rate − cache-read rate); unset when the model has no price. */
  extraUsd?: number;
}

export const CACHE_BREAK_MIN_PREV = 4096;
export const CACHE_BREAK_MIN_LOST = 2048;
export const CACHE_BREAK_READ_SHARE = 0.5;
/** cache:low wants enough turns that the cache had a real chance to be reused. */
export const CACHE_LOW_MIN_TURNS = 3;
/** And enough cache written that there was something worth reusing (one Anthropic cache block). */
export const CACHE_LOW_MIN_WRITE = 4096;
/** Anthropic's default cache lifetime, and the 1-hour cache's. */
export const CACHE_TTL_MS = 5 * 60_000;
export const CACHE_TTL_1H_MS = 60 * 60_000;

/** A generic, data-grounded fix per break cause — the thing to change to keep the cache warm. */
export const CACHE_BREAK_FIX: Record<CacheBreakCause, string> = {
  compaction: "compact less often, or start a fresh session for a new task, so the prefix is not rewritten mid-session",
  "model-switch": "pin one model — a mid-session model change, often a settings.json fallbackModel, drops the cache since it belongs to one model",
  idle: "the cache expired during a wait longer than its lifetime (5 minutes by default); split long waits, such as a subagent polling a job, into chunks shorter than that",
  other: "keep the prompt prefix — tools, the system prompt, then the early messages — stable between turns",
};

/** The fix per idle kind: what to change depends on where the wait was. */
export const CACHE_IDLE_FIX: Record<CacheIdleKind, string> = {
  wait: "cap foreground waits under the 5-minute subagent cache lifetime; poll in chunks",
  subagent: "a subagent sat idle between turns, waiting for its coordinator or a notification; finish it and start a fresh one for later work, or answer it within 5 minutes",
  away: "unavoidable while you're away; the 1-hour cache helps if you return often",
};

/** What an idle break is called where it is listed: "wait", "subagent", "away". */
export const CACHE_IDLE_LABEL: Record<CacheIdleKind, string> = {
  wait: "a long tool call",
  subagent: "a subagent idle between turns",
  away: "the main session idle between turns",
};

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const hasCacheField = (u: Usage): boolean => tokenCount(u.cacheReadTokens) !== undefined || tokenCount(u.cacheWriteTokens) !== undefined;

/** USD per re-billed token for this call: what it paid to write (or send) them minus what reading them from cache costs. */
function extraRate(e: AgentEvent, prices: Prices): number | undefined {
  const r = eventPrice(e, prices);
  if (!r) return undefined;
  // The counts as the estimate bills them, so the long-context tier is the one priceEvent picks.
  const u = billableUsage(e.usage);
  const { rates } = callRates(r.price, callTier(e.payload), promptTokens(u), geoValue(e.payload.inferenceGeo));
  const read = rates.cacheRead ?? rates.input;
  const write = u.cacheWriteTokens ?? 0;
  if (write <= 0) return (rates.input - read) / 1e6;
  // Writes split between the 5-minute and the 1-hour cache, priced by their shares.
  const w5 = rates.cacheWrite ?? rates.input;
  const long = Math.min(cacheWrite1h(e.payload), write) / write;
  return ((1 - long) * w5 + long * (rates.cacheWrite1h ?? w5) - read) / 1e6;
}

/** The previous call in a scope: what the next call is measured against. */
interface Prev {
  id: string;
  p: number;
  end: number;
  compacted: boolean;
  /** It reported cache reads or writes, wrote to the 1-hour cache, and its model. */
  cache: boolean;
  long: boolean;
  model?: string;
  /** The longest tool call in the scope since this call (tool.end durationMs). */
  toolMs?: number;
}

/** What foldCacheBreaks carries from one event to the next. Serializable (node:v8), so live ingest can keep it. */
export interface CacheBreakState {
  last: Map<string, Prev>;
  breaks: CacheBreak[];
}

export const cacheBreakState = (): CacheBreakState => ({ last: new Map(), breaks: [] });

/** Folds the next event, in time order, priced from `prices` (the built-in table by default). */
export function foldCacheBreaks(s: CacheBreakState, e: AgentEvent, prices: Prices = pricesFor()): void {
  const scope = `${e.sessionId}\u0000${e.subagentId ?? ""}`;
  if (e.kind === "context.compact") {
    const prev = s.last.get(scope);
    if (prev) prev.compacted = true;
    return;
  }
  if (e.kind === "tool.end") {
    const prev = s.last.get(scope);
    const d = num(e.durationMs) ?? num(e.payload.durationMs);
    if (prev && d !== undefined && d > (prev.toolMs ?? 0)) prev.toolMs = d;
    return;
  }
  // Gateway companions repeat a call's usage; replayed calls were never sent again.
  // An advisor call reads its own context, not the main thread's cache.
  if (e.kind !== "llm.call" || !e.usage || e.payload.replay === true || e.source === "gateway" || isAdvisorCall(e)) return;
  const u = e.usage;
  const p = promptTokens(billableUsage(u));
  if (p <= 0) return;
  const prev = s.last.get(scope);
  const model = modelOf(e);
  s.last.set(scope, { id: e.id, p, end: e.ts + (num(e.durationMs) ?? 0), compacted: false, cache: hasCacheField(u), long: cacheWrite1h(e.payload) > 0, ...(model ? { model } : {}) });
  if (!prev || !prev.cache || prev.p <= CACHE_BREAK_MIN_PREV) return;
  const read = tokenCount(u.cacheReadTokens) ?? 0;
  const lost = Math.min(prev.p, p) - read;
  if (read >= CACHE_BREAK_READ_SHARE * prev.p || lost <= CACHE_BREAK_MIN_LOST) return;
  const gapMs = Math.max(0, e.ts - prev.end);
  const ttl = prev.long ? CACHE_TTL_1H_MS : CACHE_TTL_MS;
  const cause: CacheBreakCause = prev.compacted ? "compaction" : model && prev.model && model !== prev.model ? "model-switch" : gapMs >= ttl ? "idle" : "other";
  const rate = extraRate(e, prices);
  const b: CacheBreak = { eventId: e.id, prevEventId: prev.id, cause, lostTokens: lost, gapMs };
  if (cause === "idle") b.idle = (prev.toolMs ?? 0) >= ttl ? "wait" : e.subagentId ? "subagent" : "away";
  if (rate !== undefined) b.extraUsd = Math.max(0, lost * rate);
  s.breaks.push(b);
}

/** Session.stats.cacheBreaks for the events folded so far. */
export const cacheBreaksOf = (s: CacheBreakState): CacheBreakStats | undefined => cacheBreakStats(s.breaks);

/**
 * True when a session paid to write a prompt cache it barely read back: over at
 * least CACHE_LOW_MIN_TURNS turns it wrote at least one cache block yet read
 * fewer tokens from cache than it wrote to it. A pure fact about the session's
 * token totals — the cache was re-created faster than it was reused — so it
 * tags the session `cache:low` (a tag, not a failure). Short sessions and ones
 * that never wrote a cache are left alone: that is the agent's behaviour, not a
 * setup the user can improve.
 */
export function cacheUnderused(usage: Usage, turns: number): boolean {
  const write = num(usage.cacheWriteTokens) ?? 0;
  const read = num(usage.cacheReadTokens) ?? 0;
  return turns >= CACHE_LOW_MIN_TURNS && write >= CACHE_LOW_MIN_WRITE && read < write;
}

/** Cache breaks in time-sorted events, priced from `prices` (the built-in table by default). */
export function findCacheBreaks(sorted: readonly AgentEvent[], prices: Prices = pricesFor()): CacheBreak[] {
  const s = cacheBreakState();
  for (const e of sorted) foldCacheBreaks(s, e, prices);
  return s.breaks;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Session.stats.cacheBreaks from the breaks; undefined when there are none. */
export function cacheBreakStats(breaks: readonly CacheBreak[]): CacheBreakStats | undefined {
  if (!breaks.length) return undefined;
  const byCause: CacheBreakStats["byCause"] = {};
  const byIdle: NonNullable<CacheBreakStats["byIdle"]> = {};
  const unpricedBy = new Map<CacheBreakCause, number>();
  const unpricedIdle = new Set<CacheIdleKind>();
  let lost = 0;
  let usd = 0;
  let unpriced = 0;
  for (const b of breaks) {
    const c = (byCause[b.cause] ??= { count: 0, lostTokens: 0, extraUsd: 0 });
    c.count++;
    c.lostTokens += b.lostTokens;
    lost += b.lostTokens;
    if (b.idle) {
      const k = (byIdle[b.idle] ??= { count: 0, lostTokens: 0, extraUsd: 0 });
      k.count++;
      k.lostTokens += b.lostTokens;
      if (b.extraUsd === undefined) unpricedIdle.add(b.idle);
      else k.extraUsd! += b.extraUsd;
    }
    if (b.extraUsd === undefined) {
      unpriced++;
      unpricedBy.set(b.cause, (unpricedBy.get(b.cause) ?? 0) + 1);
    } else {
      c.extraUsd! += b.extraUsd;
      usd += b.extraUsd;
    }
  }
  for (const [k, c] of Object.entries(byCause) as [CacheBreakCause, NonNullable<CacheBreakStats["byCause"][CacheBreakCause]>][]) {
    if (unpricedBy.has(k)) delete c.extraUsd;
    else c.extraUsd = round6(c.extraUsd!);
  }
  for (const [k, c] of Object.entries(byIdle) as [CacheIdleKind, NonNullable<CacheBreakStats["byCause"][CacheBreakCause]>][]) {
    if (unpricedIdle.has(k)) delete c.extraUsd;
    else c.extraUsd = round6(c.extraUsd!);
  }
  const idle = Object.keys(byIdle).length ? { byIdle } : {};
  return { count: breaks.length, lostTokens: lost, ...(unpriced ? { unpriced } : { extraUsd: round6(usd) }), byCause, ...idle };
}
