// Runs a parsed `--where` query against any index store: the store's own query
// path when it has one (SQLite compiles to SQL), else a scan of listSessions that
// evaluates the query in memory. The scan answers session keys on every store;
// event keys and text need events, which only a store with a query compiler (SQLite,
// the Postgres and ClickHouse plugins) or the in-memory store (cheap) can afford, so
// other stores get a clear QueryUnsupported error.
import type { EventPage, EventQueryOpts, FacetCount, IndexStore, QueryOpts, Score, SearchHit, SearchOpts } from "../core/types.ts";
import { loadTrialSets } from "../core/trials.ts";
import type { AgentEvent, Session } from "../schema/index.ts";
import { matchesEvent, matchesSession, scoreRefMatches, scoreValueText, sortSessions, type MatchContext, type ScoresOf } from "./match.ts";
import { andQuery, assertTextHasTerms, FACET_KEYS, KEYS, needsEvents, needsScores, parseScoreKey, printScoreRef, QueryError, QueryUnsupported, scoreNames, usesTrial, withoutKey, withoutScore, type Node, type Query, type ScoreRef } from "./where.ts";

/** Most sessions the scan fallback reads per query. */
export const QUERY_SCAN_CAP = 20_000;
/** Stores whose listEvents is cheap enough to load per scanned session. */
const SCAN_EVENTS = new Set(["memory"]);

export interface FindResult {
  sessions: Session[];
  /** The scan fallback stopped at QUERY_SCAN_CAP before reading every session. */
  truncated?: boolean;
}

/** The event keys an unsupported store names, from KEYS so a new key is listed. */
const EVENT_KEY_NAMES = [...KEYS.values()].filter((k) => k.level === "event").map((k) => k.name).join(", ");

function unsupported(index: IndexStore, what: string): QueryUnsupported {
  return new QueryUnsupported(
    `${what} need the event index: this ${index.kind} store answers --where with session keys only (agent, model, repo, flag, cost, duration, …), since it has no query compiler. Drop the event keys (${EVENT_KEY_NAMES}) and free text, upgrade the store's plugin, or use the SQLite store.`,
  );
}

function unsupportedScores(index: IndexStore): QueryUnsupported {
  return new QueryUnsupported(
    `Score filters (score.<name>, has:score.<name>, invariant:, is:violating) need scores: this ${index.kind} store does not keep scores. Drop those clauses or use the SQLite store.`,
  );
}

/** Throws when the query reads scores and the store keeps none, so a score filter never answers "no sessions". */
export function assertScoresKept(index: IndexStore, root: Node | undefined): void {
  if (needsScores(root) && !index.listScores) throw unsupportedScores(index);
}

/** True when a clause reads invariant violations (`invariant:`, `is:violating`), not just any score. */
function readsInvariants(n: Node | undefined): boolean {
  if (!n) return false;
  if (n.t === "and" || n.t === "or") return n.items.some(readsInvariants);
  if (n.t === "not") return readsInvariants(n.item);
  return (n.t === "cmp" && n.key === "invariant") || (n.t === "is" && n.name === "violating");
}

/** Loads the scores named by the query's score.<name> clauses, once per name, by session id. scoreMatches decides which targets count. */
async function buildSessionScores(index: IndexStore, names: readonly string[]): Promise<ScoresOf> {
  const lists = await Promise.all(names.map((name) => index.listScores!({ name })));
  const bySession = new Map<string, Score[]>();
  for (const sc of lists.flat()) {
    if (sc.sessionId === undefined) continue;
    const arr = bySession.get(sc.sessionId);
    if (arr) arr.push(sc);
    else bySession.set(sc.sessionId, [sc]);
  }
  return (s: Session): readonly Score[] => bySession.get(s.id) ?? [];
}

/** Loads violated invariant scores once and indexes them by session id and run id. */
async function buildScoresLookup(index: IndexStore): Promise<ScoresOf> {
  const list = await index.listScores!({ source: "monitor", by: "invariant" });
  const bySession = new Map<string, Score[]>();
  const byRun = new Map<string, Score[]>();
  for (const sc of list) {
    if (sc.source !== "monitor" || sc.by !== "invariant" || sc.dataType !== "boolean" || sc.value !== false) continue;
    if (sc.target === "session") {
      const arr = bySession.get(sc.targetId);
      if (arr) arr.push(sc);
      else bySession.set(sc.targetId, [sc]);
    } else if (sc.target === "run") {
      const arr = byRun.get(sc.targetId);
      if (arr) arr.push(sc);
      else byRun.set(sc.targetId, [sc]);
    }
  }
  return (s: Session): readonly Score[] => {
    const direct = bySession.get(s.id);
    const fromRun = s.runId !== undefined ? byRun.get(s.runId) : undefined;
    if (!direct) return fromRun ?? [];
    if (!fromRun) return direct;
    return [...direct, ...fromRun];
  };
}

/** Loads the auxiliary lookup context (`is:trial`, `invariant:`, `is:violating`, `score.<name>`) only when the query needs it. */
async function loadMatchContext(index: IndexStore, root: Node | undefined): Promise<MatchContext | undefined> {
  const wantTrial = usesTrial(root);
  const wantInvariants = readsInvariants(root);
  const names = scoreNames(root);
  if (!wantTrial && !wantInvariants && !names.length) return undefined;
  const ctx: MatchContext = {};
  const [trial, scoresOf, sessionScores] = await Promise.all([
    wantTrial ? loadTrialSets(index) : undefined,
    wantInvariants ? buildScoresLookup(index) : undefined,
    names.length ? buildSessionScores(index, names) : undefined,
  ]);
  if (trial) ctx.trial = trial;
  if (scoresOf) ctx.scoresOf = scoresOf;
  if (sessionScores) ctx.sessionScores = sessionScores;
  return ctx;
}

/** A predicate for one session; loads events, trial sets, and scores only when a clause needs them. */
export function sessionMatcher(index: IndexStore, root: Node | undefined): (s: Session) => Promise<boolean> {
  if (!root) return async () => true;
  assertTextHasTerms(root);
  const wantEvents = needsEvents(root);
  const wantScores = needsScores(root);
  const wantTrial = usesTrial(root);
  if (wantEvents && !SCAN_EVENTS.has(index.kind)) throw unsupported(index, "Event keys and free text");
  assertScoresKept(index, root);
  if (!wantEvents && !wantScores && !wantTrial) return async (s) => matchesSession(root, s, () => []);
  let ctxPromise: Promise<MatchContext | undefined> | undefined;
  const getCtx = wantTrial || wantScores ? () => (ctxPromise ??= loadMatchContext(index, root)) : undefined;
  return async (s) => {
    const [events, ctx] = await Promise.all([
      wantEvents ? index.listEvents(s.id) : Promise.resolve<AgentEvent[]>([]),
      getCtx ? getCtx() : Promise.resolve(undefined),
    ]);
    return matchesSession(root, s, () => events, ctx);
  };
}

/** Sessions newest first (or by q.sort) matching the filter and the query. */
export async function findSessions(index: IndexStore, q: Query, o: QueryOpts = {}): Promise<FindResult> {
  assertScoresKept(index, q.root);
  if (index.querySessions) return { sessions: await index.querySessions(q, o) };
  const match = sessionMatcher(index, q.root);
  const sorted = q.sort !== undefined;
  const want = o.limit === undefined ? Infinity : (o.offset ?? 0) + o.limit;
  const hits: Session[] = [];
  const page = 500;
  let truncated = false;
  for (let offset = 0; ; offset += page) {
    if (offset >= QUERY_SCAN_CAP) {
      truncated = true;
      break;
    }
    const rows = await index.listSessions({ ...o.filter, limit: page, offset });
    for (const s of rows) if (await match(s)) hits.push(s);
    // Unsorted: newest first is the store's order, so stop once the page is full.
    if (rows.length < page || (!sorted && hits.length >= want)) break;
  }
  const ordered = sorted ? sortSessions(hits, q) : hits;
  const start = o.offset ?? 0;
  return { sessions: ordered.slice(start, o.limit === undefined ? undefined : start + o.limit), ...(truncated ? { truncated } : {}) };
}

/** The values a session has for a facet key (event keys: across its events). */
function facetValues(key: string, s: Session, events: () => AgentEvent[]): string[] {
  const def = KEYS.get(key)!;
  const get = def.facet?.get ?? def.get;
  const raw = def.level === "event" ? events().flatMap((e) => get(e as Session & AgentEvent)) : get(s as Session & AgentEvent);
  const prefix = def.multi?.prefix ?? "";
  const out = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string" || v === "") continue;
    if (prefix) {
      if (v.startsWith(prefix) && v.length > prefix.length) out.add(v.slice(prefix.length));
    } else out.add(v);
  }
  return [...out];
}

/**
 * Sessions per value for each key, most first. Each key is counted over the
 * query without that key's own top-level clauses, like a facet sidebar.
 */
export async function facetCounts(index: IndexStore, q: Query, keys: readonly string[], o: QueryOpts = {}): Promise<Record<string, FacetCount[]>> {
  assertScoresKept(index, q.root);
  const out: Record<string, FacetCount[]> = {};
  const limit = o.limit ?? 20;
  for (const key of keys) {
    const ref = scoreFacetRef(key);
    if (ref) {
      out[key] = await scoreFacet(index, q, ref, { ...o, limit });
      continue;
    }
    if (!FACET_KEYS.includes(key)) throw new RangeError(`can't count ${key}: facets work on ${FACET_KEYS.join(", ")} and score.<name>`);
    const sub = withoutKey(q, key);
    if (index.queryFacets) {
      out[key] = await index.queryFacets(sub, key, { ...o, limit });
      continue;
    }
    const event = KEYS.get(key)!.level === "event";
    if (event && !SCAN_EVENTS.has(index.kind)) throw unsupported(index, `Facets on ${key}`);
    const match = sessionMatcher(index, sub.root);
    const counts = new Map<string, number>();
    for (let offset = 0; offset < QUERY_SCAN_CAP; offset += 500) {
      const rows = await index.listSessions({ ...o.filter, limit: 500, offset });
      for (const s of rows) {
        if (!(await match(s))) continue;
        const events = event ? await index.listEvents(s.id) : [];
        for (const v of facetValues(key, s, () => events)) counts.set(v, (counts.get(v) ?? 0) + 1);
      }
      if (rows.length < 500) break;
    }
    out[key] = ranked(counts, o.prefix, limit);
  }
  return out;
}

/** Counts most first (ties by value), only the values starting with what was typed. */
function ranked(counts: ReadonlyMap<string, number>, prefix: string | undefined, limit: number): FacetCount[] {
  const typed = prefix ? asciiLower(prefix) : "";
  return [...counts]
    .filter(([value]) => !typed || asciiLower(value).startsWith(typed))
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0))
    .slice(0, limit);
}

/** The score a `score.<name>[@<source>]` facet key counts, else undefined; a bad name or source is a RangeError. */
export function scoreFacetRef(key: string): ScoreRef | undefined {
  try {
    return parseScoreKey(key);
  } catch (e) {
    if (!(e instanceof QueryError)) throw e;
    // The where hints (e.g. score.helpful:true) name clauses; only a rewrite of the key fits here.
    const fix = e.next.filter((n) => n.startsWith("write "));
    throw new RangeError(`can't count ${key}: ${e.message.startsWith(`${key}: `) ? e.message.slice(key.length + 2) : e.message}${fix.length ? ` (${fix.join("; ")})` : ""}`);
  }
}

/**
 * The values each session has for a score, each once: from scores on the session and on its events
 * (a turn), as score.<name> clauses match them. A category, true or false, or a number as text.
 * Throws QueryUnsupported on a store that keeps no scores.
 */
export async function scoreValuesBySession(index: IndexStore, ref: ScoreRef): Promise<Map<string, string[]>> {
  if (!index.listScores) {
    throw new QueryUnsupported(`Counting sessions per value of ${printScoreRef(ref)} needs scores: this ${index.kind} store does not keep scores. Use the SQLite store.`);
  }
  const sets = new Map<string, Set<string>>();
  for (const sc of await index.listScores(ref.source ? { name: ref.name, source: ref.source } : { name: ref.name })) {
    if (!scoreRefMatches(ref, sc)) continue;
    const v = scoreValueText(sc);
    if (v === undefined) continue;
    const set = sets.get(sc.sessionId!);
    if (set) set.add(v);
    else sets.set(sc.sessionId!, new Set([v]));
  }
  const out = new Map<string, string[]>();
  for (const [id, set] of sets) out.set(id, [...set]);
  return out;
}

/**
 * Sessions per value of a score: the sessions that match the query (without its own top-level
 * clauses on this score and source) and have such a score. A session with several values counts
 * once in each.
 */
async function scoreFacet(index: IndexStore, q: Query, ref: ScoreRef, o: QueryOpts & { limit: number }): Promise<FacetCount[]> {
  const values = await scoreValuesBySession(index, ref);
  if (!values.size) return [];
  const has: Node = { t: "cmp", key: "score", op: ":", values: [], at: 0, score: ref };
  // Only the clauses: the query's sort: and limit: order and cut the list, not the counts.
  const sub = withoutScore(q, ref);
  const found = await findSessions(index, andQuery(sub.root ? { root: sub.root } : {}, has), o.filter ? { filter: o.filter } : {});
  const counts = new Map<string, number>();
  for (const s of found.sessions) for (const v of values.get(s.id) ?? []) counts.set(v, (counts.get(v) ?? 0) + 1);
  return ranked(counts, o.prefix, o.limit);
}

/** Most score names (each with its source) topScoreFacets reads, most scored first. */
const TOP_SCORE_LOOK = 30;

/**
 * Facets for the `n` most scored categorical and boolean scores, keyed `score.<name>@<source>`,
 * counted like facetCounts. A score with no session under the query and filter is left out, so a
 * caller kept to one project sees no score that only other projects have. Empty on a store that
 * keeps no scores.
 */
export async function topScoreFacets(index: IndexStore, q: Query, n: number, o: QueryOpts = {}): Promise<Record<string, FacetCount[]>> {
  const out: Record<string, FacetCount[]> = {};
  if (n <= 0 || !index.scoreNames || !index.listScores) return out;
  const limit = o.limit ?? 20;
  for (const { name, source } of (await index.scoreNames()).slice(0, TOP_SCORE_LOOK)) {
    if (Object.keys(out).length >= n) break;
    const [newest] = await index.listScores({ name, source, limit: 1 });
    if (newest?.dataType !== "categorical" && newest?.dataType !== "boolean") continue;
    const ref = { name, source };
    const counts = await scoreFacet(index, q, ref, { ...o, limit });
    if (counts.length) out[printScoreRef(ref)] = counts;
  }
  return out;
}

/** ASCII-only lower case, as SQLite's LIKE folds case. */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * Events matching the query (event keys on the event, session keys on its
 * session), newest first, a page at a time. Without a store query path, scans
 * the newest QUERY_SCAN_CAP sessions' events; only the in-memory store can.
 */
export async function findEvents(index: IndexStore, q: Query, o: EventQueryOpts = {}): Promise<EventPage> {
  assertScoresKept(index, q.root);
  if (index.queryEvents) return index.queryEvents(q, o);
  if (!SCAN_EVENTS.has(index.kind)) {
    throw new QueryUnsupported(`Event results need the event index: the ${index.kind} store has no event query path. Use the Sessions results, or query the SQLite store.`);
  }
  if (q.root) assertTextHasTerms(q.root);
  const ctx = await loadMatchContext(index, q.root);
  const hits: AgentEvent[] = [];
  for (let offset = 0; offset < QUERY_SCAN_CAP; offset += 500) {
    const rows = await index.listSessions({ ...o.filter, limit: 500, offset });
    for (const s of rows) for (const e of await index.listEvents(s.id)) if (matchesEvent(q.root, e, s, ctx)) hits.push(e);
    if (rows.length < 500) break;
  }
  // Newest first; the same ts falls back to id, so the cursor `<ts>:<id>` is total.
  hits.sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  let start = 0;
  if (o.cursor) {
    const i = o.cursor.indexOf(":");
    const ts = Number(o.cursor.slice(0, i));
    const id = o.cursor.slice(i + 1);
    if (i < 0 || !Number.isFinite(ts)) throw new RangeError("bad events cursor");
    start = hits.findIndex((e) => e.ts < ts || (e.ts === ts && e.id < id));
    if (start < 0) start = hits.length;
  }
  const limit = o.limit ?? 50;
  const items = hits.slice(start, start + limit);
  const out: EventPage = { items };
  const last = items[items.length - 1];
  if (start + limit < hits.length && last) out.next = `${last.ts}:${last.id}`;
  if (o.countUpTo !== undefined) {
    out.total = Math.min(hits.length, o.countUpTo);
    if (hits.length > o.countUpTo) out.totalCapped = true;
  }
  return out;
}

/**
 * Full-text hits restricted by the query at event level. Without a store query
 * path, filters the top hits in memory (reads up to 10x the limit, at most 2000).
 */
export async function searchWhere(index: IndexStore, text: string, q: Query, opts: SearchOpts = {}): Promise<SearchHit[]> {
  if (!q.root) return index.search(text, opts);
  assertScoresKept(index, q.root);
  if (index.searchWhere) return index.searchWhere(text, q, opts);
  assertTextHasTerms(q.root);
  const limit = opts.limit ?? 50;
  const hits = await index.search(text, { ...opts, limit: Math.min(2000, limit * 10) });
  const ctx = await loadMatchContext(index, q.root);
  const sessions = new Map<string, Session | undefined>();
  const out: SearchHit[] = [];
  for (const h of hits) {
    const id = h.event.sessionId;
    if (!sessions.has(id)) sessions.set(id, await index.getSession(id));
    if (matchesEvent(q.root, h.event, sessions.get(id), ctx)) out.push(h);
    if (out.length >= limit) break;
  }
  return out;
}
