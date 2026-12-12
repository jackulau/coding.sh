// The scan fallback for `--where`: evaluates a parsed query on rows in memory,
// with exactly the semantics src/query/compile.ts gives SQLite (a test runs both
// on the same fixtures and compares ids).
//
// Session level: an event clause means "the session has an event that matches";
// positive event clauses ANDed together must hold for the same event, and a
// negated one means "no such event". Text means one event holds every word.
import type { Score } from "../core/types.ts";
import type { AgentEvent, Session } from "../schema/index.ts";
import { isTrialSession, type TrialSets } from "../core/trials.ts";
import { searchableText, searchTerms, termMatches } from "../store/common.ts";
import { assertTextHasTerms, globParts, HAS, IS, KEYS, levelOf, pathPattern, QueryUnsupported, scoreBool, unresolvedRef, type Cmp, type Ids, type KeyDef, type Leaf, type Node, type Query, type ScoreRef, type Value } from "./where.ts";

/** Scores applicable to a session, read only when a query names `invariant:` or `is:violating`. */
export type ScoresOf = (s: Session) => readonly Score[];

/** Extra store context needed for clauses that cross-check other tables (`is:trial`, `invariant:`, `is:violating`, `score.<name>`). */
export interface MatchContext {
  trial?: TrialSets;
  scoresOf?: ScoresOf;
  /** The scores with a session id of s.id, for the names the query's score.<name> clauses read (query/run.ts loads them). */
  sessionScores?: ScoresOf;
}

function resolveCtx(ctx?: MatchContext | ScoresOf): MatchContext | undefined {
  return typeof ctx === "function" ? { scoresOf: ctx } : ctx;
}

/** Whether `sc` is an invariant violation score for session `s` (directly or via `s.runId`). */
export function isInvariantViolationFor(sc: Score, s: Session): boolean {
  if (sc.source !== "monitor" || sc.by !== "invariant" || sc.dataType !== "boolean" || sc.value !== false) return false;
  if (sc.target === "session" && sc.targetId === s.id) return true;
  return s.runId !== undefined && sc.target === "run" && sc.targetId === s.runId;
}

/** ASCII-only lower case, as SQLite's LIKE folds case. */
function asciiLower(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      let out = s.slice(0, i);
      for (let j = i; j < s.length; j++) {
        const ch = s.charCodeAt(j);
        out += ch >= 65 && ch <= 90 ? String.fromCharCode(ch + 32) : s[j];
      }
      return out;
    }
  }
  return s;
}

/**
 * Linear-time glob / LIKE matcher over ASCII-lowered text: `parts` are the literal pieces between
 * wildcards. Greedy earliest-match is exact for `*`-only patterns and avoids per-row RegExp
 * compilation and catastrophic backtracking.
 */
function matchWildcard(text: string, parts: readonly string[], contains: boolean): boolean {
  const hay = asciiLower(text);
  if (contains) {
    let pos = 0;
    for (let i = 0; i < parts.length; i++) {
      const p = asciiLower(parts[i]!);
      if (p.length === 0) continue;
      const at = hay.indexOf(p, pos);
      if (at < 0) return false;
      pos = at + p.length;
    }
    return true;
  }
  if (parts.length === 1) return hay === asciiLower(parts[0]!);
  const first = asciiLower(parts[0]!);
  const last = asciiLower(parts[parts.length - 1]!);
  if (first.length + last.length > hay.length) return false;
  if (first.length > 0 && !hay.startsWith(first)) return false;
  if (last.length > 0 && !hay.endsWith(last)) return false;
  let pos = first.length;
  const end = hay.length - last.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const p = asciiLower(parts[i]!);
    if (p.length === 0) continue;
    const at = hay.indexOf(p, pos);
    if (at < 0 || at + p.length > end) return false;
    pos = at + p.length;
  }
  return true;
}

/** A path value (pathPattern) against a full path, as compile.ts pathSql. */
function pathValueMatches(v: Value, x: string): boolean {
  const { absolute, parts } = pathPattern(v);
  if (v.kind === "glob") return absolute ? matchWildcard(x, parts, false) : matchWildcard(`/${x}`, ["", `/${parts[0]!}`, ...parts.slice(1)], false);
  return absolute ? x === parts[0] : `/${x}`.endsWith(`/${parts[0]!}`);
}

function textValueMatches(def: KeyDef, v: Value, x: unknown): boolean {
  if (typeof x !== "string") return false;
  if (def.path) return pathValueMatches(v, x);
  const p = def.multi?.prefix ?? "";
  if (def.match === "contains") return matchWildcard(x, v.kind === "glob" ? globParts(v) : [v.raw], true);
  if (v.kind === "glob") {
    const parts = globParts(v);
    return matchWildcard(x, p ? [p + parts[0]!, ...parts.slice(1)] : parts, false);
  }
  return x === p + v.raw;
}

/**
 * Whether a score counts for score.<name>[@<source>], whatever its value: that name, that source
 * when the reference names one, on a session or one of its events (a session id to count it under).
 */
export function scoreRefMatches(ref: ScoreRef, sc: Score): boolean {
  if (sc.name !== ref.name || (ref.source !== undefined && sc.source !== ref.source)) return false;
  return sc.sessionId !== undefined && (sc.target === "session" || sc.target === "event");
}

/**
 * A score's value as a facet or group counts it: the category or text, true or false, or the
 * number as text (0.5). Undefined for a value that does not fit its data type.
 */
export function scoreValueText(sc: Pick<Score, "dataType" | "value">): string | undefined {
  const x = sc.value;
  if (sc.dataType === "numeric") return typeof x === "number" && Number.isFinite(x) ? String(x) : undefined;
  if (sc.dataType === "boolean") return typeof x === "boolean" ? String(x) : undefined;
  return typeof x === "string" && x !== "" ? x : undefined;
}

/**
 * One score against a score.<name> clause, as compile.ts scoreCmp: the name, the source when the
 * clause names one, a session or event target, then any value. Text matches categorical and text
 * scores, a number numeric ones, true or false boolean ones.
 */
export function scoreMatches(c: Cmp, sc: Score): boolean {
  if (!scoreRefMatches(c.score!, sc)) return false;
  if (!c.values.length) return true;
  const x = sc.value;
  return c.values.some((v) => {
    if (sc.dataType === "numeric") return (c.op !== ":" || v.kind === "range" || v.n !== undefined) && numberMatches(c, v, x);
    if (c.op !== ":" || v.kind === "range") return false;
    if (sc.dataType === "boolean") return typeof x === "boolean" && scoreBool(v) === x;
    if (typeof x !== "string") return false;
    return v.kind === "glob" ? matchWildcard(x, globParts(v), false) : x === v.raw;
  });
}

function numberMatches(c: Cmp, v: Value, x: unknown): boolean {
  if (typeof x !== "number" || !Number.isFinite(x)) return false;
  if (v.kind === "range") return x >= v.lo! && x <= v.hi!;
  const n = v.n!;
  switch (c.op) {
    case ">":
      return x > n;
    case ">=":
      return x >= n;
    case "<":
      return x < n;
    case "<=":
      return x <= n;
    default:
      return x === n;
  }
}

/** Each ids clause's ids as a set, built on its first use. */
const ID_SETS = new WeakMap<Ids, Set<string>>();

function idSet(n: Ids): Set<string> {
  let set = ID_SETS.get(n);
  if (!set) ID_SETS.set(n, (set = new Set(n.ids)));
  return set;
}

/** One clause on one row (a session for session keys, an event for event keys). */
export function leafMatches(n: Leaf, row: Session | AgentEvent, ctx?: MatchContext | ScoresOf): boolean {
  if (n.t === "ref") throw unresolvedRef(n);
  if (n.t === "ids") return idSet(n).has((row as Session).id);
  const resolved = resolveCtx(ctx);
  if (n.t === "is" && n.name === "trial") return isTrialSession(row as Session, resolved?.trial);
  if (n.t === "is" && n.name === "violating") {
    const scoresOf = resolved?.scoresOf;
    if (!scoresOf) return false;
    const s = row as Session;
    return scoresOf(s).some((sc) => isInvariantViolationFor(sc, s));
  }
  if (n.t === "has" || n.t === "is") return (n.t === "has" ? HAS : IS)[n.name]!.get(row as Session);
  if (n.t === "text") {
    assertTextHasTerms(n);
    return textMatches(n.words, row as AgentEvent);
  }
  if (n.key === "score") {
    // Never a silent "no match": a caller that reads score.<name> loads the scores (query/run.ts).
    const of = resolved?.sessionScores;
    if (!of) throw new QueryUnsupported("score.<name> clauses need the store's scores, and they were not loaded here.");
    return of(row as Session).some((sc) => scoreMatches(n, sc));
  }
  const def = KEYS.get(n.key)!;
  if (n.key === "invariant") {
    const scoresOf = resolved?.scoresOf;
    if (!scoresOf) return false;
    const s = row as Session;
    const names = scoresOf(s).filter((sc) => isInvariantViolationFor(sc, s)).map((sc) => sc.name);
    if (!names.length) return false;
    return n.values.some((v) => names.some((name) => textValueMatches(def, v, name)));
  }
  const xs = def.get(row as Session & AgentEvent);
  return n.values.some((v) => {
    if (def.type === "text") return xs.some((x) => textValueMatches(def, v, x));
    if (def.type === "bool") return xs.some((x) => typeof x === "boolean" && (x ? 1 : 0) === v.n);
    if (def.type === "time") return xs.some((x) => typeof x === "number" && (def.bound === "since" ? x >= v.n! : x < v.n!));
    return xs.some((x) => numberMatches(n, v, x));
  });
}

/** Every word is a word in the event's searchable text, the last a word prefix (the FTS query, ftsQuery). */
export function textMatches(words: string[], e: AgentEvent): boolean {
  const terms = words.flatMap((w) => searchTerms(w));
  if (!terms.length) return false;
  const body = searchableText(e);
  if (!body) return false;
  const have = searchTerms(body);
  return terms.every((_, i) => have.some((w) => termMatches(w, terms, i)));
}

/** The query on one event and its session (event level: `search --where`). */
export function matchesEvent(n: Node | undefined, e: AgentEvent, s: Session | undefined, ctx?: MatchContext | ScoresOf): boolean {
  if (!n) return true;
  switch (n.t) {
    case "and":
      return n.items.every((x) => matchesEvent(x, e, s, ctx));
    case "or":
      return n.items.some((x) => matchesEvent(x, e, s, ctx));
    case "not":
      return !matchesEvent(n.item, e, s, ctx);
    case "text":
      assertTextHasTerms(n);
      return textMatches(n.words, e);
    case "cmp":
      if (KEYS.get(n.key)!.level === "event") return leafMatches(n, e, ctx);
      return s !== undefined && leafMatches(n, s, ctx);
    case "ref":
      throw unresolvedRef(n);
    default:
      return s !== undefined && leafMatches(n, s, ctx);
  }
}

/**
 * The query on one session. `events` is called only when a clause needs them
 * (and at most once per session by the caller's cache); `scoresOf` is called
 * only when a clause names `invariant:` or `is:violating`, `sessionScores` only for `score.<name>`.
 */
export function matchesSession(n: Node | undefined, s: Session, events: () => AgentEvent[], ctx?: MatchContext | ScoresOf): boolean {
  if (!n) return true;
  const anyEvent = (node: Node) => events().some((e) => matchesEvent(node, e, undefined, ctx));
  switch (n.t) {
    case "text":
      assertTextHasTerms(n);
      return events().some((e) => textMatches(n.words, e));
    case "cmp":
      return KEYS.get(n.key)!.level === "event" ? anyEvent(n) : leafMatches(n, s, ctx);
    case "has":
    case "is":
    case "ids":
      return leafMatches(n, s, ctx);
    case "ref":
      throw unresolvedRef(n);
    case "not":
      return !matchesSession(n.item, s, events, ctx);
    case "or":
      return levelOf(n) === "event" ? anyEvent(n) : n.items.some((x) => matchesSession(x, s, events, ctx));
    case "and": {
      // Positive event clauses hold for one event together; the rest one by one.
      const together = n.items.filter((x) => x.t !== "not" && levelOf(x) === "event");
      const rest = n.items.filter((x) => !together.includes(x));
      if (together.length && !anyEvent(together.length === 1 ? together[0]! : { t: "and", items: together })) return false;
      return rest.every((x) => matchesSession(x, s, events, ctx));
    }
  }
}

/** Sort value of a session for `sort:` (undefined sorts last). */
export function sortValue(s: Session, key: string): number | undefined {
  if (key === "started") return s.startedAt;
  const v = KEYS.get(key)!.get(s as Session & AgentEvent)[0];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Orders sessions as the SQLite path does: by the sort key (missing last), then newest first, then id. */
export function sortSessions(list: Session[], q: Query): Session[] {
  const sort = q.sort ?? { key: "started", desc: true };
  return list.sort((a, b) => {
    const x = sortValue(a, sort.key);
    const y = sortValue(b, sort.key);
    if (x === undefined || y === undefined) {
      if (x !== y) return x === undefined ? 1 : -1;
    } else if (x !== y) return sort.desc ? y - x : x - y;
    return b.startedAt - a.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}
