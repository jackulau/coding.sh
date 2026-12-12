// Typed scores: validation, configs and the one write path every surface uses
// (the viewer/serve API, `coding.sh score`, the MCP tools).
//
// A score is a number, a boolean, a category or a text on a session, an event,
// a dataset case or an eval run. A ScoreConfig fixes the type and the allowed
// values of one score name: a value outside its range or categories is refused.
import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import { readConfiguredUser } from "../core/config.ts";
import type { IndexStore, Score, ScoreConfig, ScoreDataType, ScoreFilter, ScoreSource, ScoreTarget } from "../core/types.ts";

export const SCORE_TARGETS: readonly ScoreTarget[] = ["session", "event", "case", "run"];
export const SCORE_DATA_TYPES: readonly ScoreDataType[] = ["numeric", "boolean", "categorical", "text"];
export const SCORE_SOURCES: readonly ScoreSource[] = ["human", "judge", "code", "api", "monitor"];

/** Score and config names: what labels allow for a criterion, plus "/". */
export const NAME_RE = /^[\w.:/-]{1,100}$/;
const MAX_ID = 200;
const MAX_CATEGORY = 200;
const MAX_TEXT = 4000;
/** The most categories a categorical config allows. */
export const MAX_CATEGORIES = 100;

/** A bad score or config (status 400), an unknown target (404), or a clash (409). Surfaces map it to their own errors. */
export class ScoreError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ScoreError";
    this.status = status;
  }
}

const bad = (message: string) => new ScoreError(400, message);
type Obj = Record<string, unknown>;

function obj(body: unknown, what: string): Obj {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad(`${what} must be a JSON object`);
  return body as Obj;
}

export function checkScoreId(v: unknown, what: string): string {
  if (typeof v !== "string" || !v || v.length > MAX_ID || /[\u0000-\u001f]/.test(v)) throw bad(`${what} must be 1-${MAX_ID} characters with no control characters`);
  return v;
}

function checkName(v: unknown, what = "name"): string {
  if (typeof v !== "string" || !NAME_RE.test(v)) throw bad(`${what} must be 1-100 chars of [A-Za-z0-9_.:/-]`);
  return v;
}

function optString(b: Obj, k: string, max: number): string | undefined {
  const v = b[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length > max) throw bad(`${k} must be a string of at most ${max} chars`);
  return v;
}

function oneOf<T extends string>(v: unknown, all: readonly T[], what: string): T {
  if (typeof v !== "string" || !(all as readonly string[]).includes(v)) throw bad(`${what} must be one of ${all.join(", ")}`);
  return v as T;
}

/** The data type a value has when none is given: number → numeric, boolean → boolean, string → categorical. */
function inferType(v: unknown): ScoreDataType {
  if (typeof v === "number") return "numeric";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "string") return "categorical";
  throw bad("value must be a number, a boolean or a string");
}

/** The value checked against its type and config (400 when it does not fit). Booleans may be given as 0 or 1. */
export function checkValue(dataType: ScoreDataType, v: unknown, config?: ScoreConfig): Score["value"] {
  switch (dataType) {
    case "numeric": {
      if (typeof v !== "number" || !Number.isFinite(v)) throw bad("value must be a finite number for a numeric score");
      if (config?.min !== undefined && v < config.min) throw bad(`value ${v} is below ${config.name}'s minimum ${config.min}`);
      if (config?.max !== undefined && v > config.max) throw bad(`value ${v} is above ${config.name}'s maximum ${config.max}`);
      return v;
    }
    case "boolean": {
      if (v === 0 || v === 1) return v === 1;
      if (typeof v !== "boolean") throw bad("value must be true or false for a boolean score");
      return v;
    }
    case "categorical": {
      if (typeof v !== "string" || !v.trim() || v.length > MAX_CATEGORY) throw bad(`value must be a non-empty string of at most ${MAX_CATEGORY} chars for a categorical score`);
      if (config?.categories && !config.categories.includes(v)) throw bad(`value ${JSON.stringify(v)} is not one of ${config.name}'s categories: ${config.categories.join(", ")}`);
      return v;
    }
    case "text": {
      if (typeof v !== "string" || v.length > MAX_TEXT) throw bad(`value must be a string of at most ${MAX_TEXT} chars for a text score`);
      return v;
    }
  }
}

/**
 * The id a score gets when none is given: one current score per target, name,
 * source and person, so scoring again replaces it. A person's session score
 * shares the viewer label's id, so a label and a boolean score are the same row.
 */
export function defaultScoreId(s: Pick<Score, "target" | "targetId" | "name" | "source" | "by">): string {
  const key = s.source === "human" && s.target === "session" ? `label\0${s.targetId}\0${s.name}\0${s.by}` : `score\0${s.target}\0${s.targetId}\0${s.name}\0${s.source}\0${s.by}`;
  return createHash("sha256").update(key).digest("hex");
}

export interface ScoreDefaults {
  /** Who is scoring (never read from the body). */
  by: string;
  /** Source when the body gives none. */
  source: ScoreSource;
  now: number;
}

/**
 * A score from a request body, checked: target, name, value against its type and
 * the config (by configId, else the config with the score's name), and the rest.
 * sessionId is taken as given; addScore resolves and checks it.
 */
export function parseScore(body: unknown, d: ScoreDefaults, configs: readonly ScoreConfig[]): Score {
  const b = obj(body, "body");
  const target = b.target === undefined ? "session" : oneOf(b.target, SCORE_TARGETS, "target");
  const targetId = checkScoreId(b.targetId ?? (target === "session" ? b.sessionId : undefined), "targetId");
  let config: ScoreConfig | undefined;
  if (b.configId !== undefined) {
    const id = checkScoreId(b.configId, "configId");
    config = configs.find((c) => c.id === id);
    if (!config) throw bad(`unknown configId ${JSON.stringify(id)} (list them: GET /api/score-configs)`);
  }
  const name = b.name === undefined && config ? config.name : checkName(b.name);
  if (config && config.name !== name) throw bad(`name ${JSON.stringify(name)} does not match config ${config.id}'s name ${JSON.stringify(config.name)}`);
  config ??= configs.find((c) => c.name === name);
  const dataType = b.dataType !== undefined ? oneOf(b.dataType, SCORE_DATA_TYPES, "dataType") : (config?.dataType ?? inferType(b.value));
  if (config && config.dataType !== dataType) throw bad(`dataType ${dataType} does not match ${config.name}'s config (${config.dataType})`);
  const value = checkValue(dataType, b.value, config);
  const source = b.source === undefined ? d.source : oneOf(b.source, SCORE_SOURCES, "source");
  let sessionId: string | undefined;
  if (target === "session") {
    if (b.sessionId !== undefined && b.sessionId !== targetId) throw bad("sessionId must equal targetId for a session score");
    sessionId = targetId;
  } else if (b.sessionId !== undefined && b.sessionId !== null) sessionId = checkScoreId(b.sessionId, "sessionId");
  let ts = d.now;
  if (b.ts !== undefined) {
    if (typeof b.ts !== "number" || !Number.isSafeInteger(b.ts) || b.ts < 0) throw bad("ts must be a non-negative integer (epoch ms)");
    ts = b.ts;
  }
  const score: Score = { id: "", target, targetId, ...(sessionId !== undefined ? { sessionId } : {}), name, dataType, value, source, by: d.by, ts };
  if (config) score.configId = config.id;
  const judgeVersion = optString(b, "judgeVersion", MAX_ID);
  if (judgeVersion) score.judgeVersion = judgeVersion;
  if (b.calibrated !== undefined && b.calibrated !== null) {
    if (typeof b.calibrated !== "boolean") throw bad("calibrated must be true or false");
    score.calibrated = b.calibrated;
  }
  const comment = optString(b, "comment", MAX_TEXT);
  if (comment) score.comment = comment;
  score.id = b.id === undefined ? defaultScoreId(score) : checkScoreId(b.id, "id");
  return score;
}

/** A config from a request body, checked. Its id defaults to its name. */
export function parseScoreConfig(body: unknown, now: number): ScoreConfig {
  const b = obj(body, "body");
  const name = checkName(b.name);
  const id = b.id === undefined ? name : checkScoreId(b.id, "id");
  const dataType = oneOf(b.dataType, SCORE_DATA_TYPES, "dataType");
  const c = { id, name, dataType } as ScoreConfig;
  const numberOr = (k: "min" | "max") => {
    const v = b[k];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v)) throw bad(`${k} must be a finite number`);
    return v;
  };
  const min = numberOr("min");
  const max = numberOr("max");
  if ((min !== undefined || max !== undefined) && dataType !== "numeric") throw bad("min and max apply to numeric configs only");
  if (min !== undefined && max !== undefined && min > max) throw bad("min must not be above max");
  if (min !== undefined) c.min = min;
  if (max !== undefined) c.max = max;
  if (b.categories !== undefined && b.categories !== null) {
    if (dataType !== "categorical") throw bad("categories apply to categorical configs only");
    const cats = b.categories;
    if (!Array.isArray(cats) || !cats.length || cats.length > MAX_CATEGORIES) throw bad(`categories must be a list of 1-${MAX_CATEGORIES} strings`);
    for (const x of cats) if (typeof x !== "string" || !x.trim() || x.length > MAX_CATEGORY) throw bad(`each category must be a non-empty string of at most ${MAX_CATEGORY} chars`);
    if (new Set(cats).size !== cats.length) throw bad("categories must be distinct");
    c.categories = [...(cats as string[])];
  } else if (dataType === "categorical") throw bad("a categorical config needs categories");
  const description = optString(b, "description", 1000);
  if (description) c.description = description;
  c.ts = now;
  return c;
}

/** Whether the store keeps scores (sqlite and memory do). */
export function hasScores(index: IndexStore): index is IndexStore & Required<Pick<IndexStore, "putScore" | "listScores" | "putScoreConfig" | "listScoreConfigs">> {
  return !!(index.putScore && index.listScores && index.putScoreConfig && index.listScoreConfigs);
}

function requireScores(index: IndexStore) {
  if (!hasScores(index)) throw new ScoreError(501, `the ${index.kind} store does not keep scores yet (use the default SQLite store)`);
  return index;
}

/** Two scores equal in everything but ts. */
function sameButTs(a: Score, b: Score): boolean {
  const strip = ({ ts: _ts, ...rest }: Score) => rest;
  const x = strip(a);
  const y = strip(b);
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  for (const k of keys) if ((x as Obj)[k] !== (y as Obj)[k]) return false;
  return true;
}

export interface AddScoreOptions extends ScoreDefaults {
  /**
   * The session a score must belong to be visible to the caller: called with the
   * resolved sessionId (or undefined when there is none); throws (404) when it is
   * not visible. Default: a session target must exist.
   */
  checkSession?: (sessionId: string | undefined) => Promise<void>;
  /**
   * Called with the stored score when the id is already taken, before anything
   * about it is compared or returned; throws (404) when the caller may not
   * replace it. Default: anyone may.
   */
  checkPrev?: (prev: Score) => Promise<void>;
  /**
   * When true, a given id shaped like a default id (64 hex characters) must be
   * this score's own default id, so a caller cannot take the id another person's
   * score would get. Default: any id.
   */
  ownDefaultIds?: boolean;
}

/**
 * Checks and stores one score. A session target must exist; an event target
 * must exist too when the store can find events by id, and its session is the
 * event's own (a different sessionId is a 400). A body with the same value and
 * no comment keeps the stored score's comment. Posting the same id with the
 * same content again changes nothing (`created: false`, the stored score back,
 * its ts kept); with other content it replaces the score. A stored score keeps
 * its data type: a value of another type is a 400 unless the body gives
 * dataType or the name has a config.
 */
export async function addScore(index: IndexStore, body: unknown, o: AddScoreOptions): Promise<{ score: Score; created: boolean; changed: boolean }> {
  const store = requireScores(index);
  const score = parseScore(body, o, await store.listScoreConfigs());
  const givenSession = score.sessionId;
  if (o.ownDefaultIds && /^[0-9a-f]{64}$/.test(score.id) && score.id !== defaultScoreId(score)) {
    throw bad("id: 64 hex characters is the form of a default score id; leave id out to get this score's own, or pick another id");
  }
  if (score.target === "event" && index.eventsByIdPrefix) {
    const [e] = (await index.eventsByIdPrefix(score.targetId, 2)).filter((x) => x.id === score.targetId);
    if (!e) throw new ScoreError(404, `event not found: ${score.targetId}`);
    score.sessionId = e.sessionId;
  }
  if (o.checkSession) await o.checkSession(score.sessionId);
  else if (score.target === "session" && !(await index.getSession(score.targetId))) throw new ScoreError(404, `session not found: ${score.targetId}`);
  // After the session check, so a caller learns an event's session only when it may see it.
  if (givenSession !== undefined && givenSession !== score.sessionId) throw bad(`event ${score.targetId} belongs to session ${score.sessionId}, not ${givenSession}`);
  const [prev] = await store.listScores({ id: score.id });
  if (prev && o.checkPrev) await o.checkPrev(prev);
  // The same value with no comment in the body keeps the stored comment; an empty comment
  // clears it. A new value drops it: the old comment explained the old value.
  if (prev?.comment !== undefined && score.comment === undefined && (body as Obj).comment === undefined && JSON.stringify(prev.value) === JSON.stringify(score.value)) score.comment = prev.comment;
  const givenTs = !!body && typeof body === "object" && (body as Obj).ts !== undefined;
  if (prev && sameButTs(prev, score) && (!givenTs || prev.ts === score.ts)) return { score: prev, created: false, changed: false };
  // The type was only guessed from the value (no dataType, no config): a guess never retypes a stored score.
  if (prev && prev.dataType !== score.dataType && (body as Obj).dataType === undefined && score.configId === undefined) {
    throw bad(
      `${prev.name} is a ${prev.dataType} score on ${prev.target} ${prev.targetId}, and ${JSON.stringify(score.value)} reads as ${score.dataType}. ` +
        `Pass --type ${prev.dataType} to keep its type or --type ${score.dataType} to change it (dataType in the API). ` +
        `To fix the type of every ${score.name} score: coding.sh score config ${score.name} --type ${prev.dataType}`,
    );
  }
  await store.putScore(score);
  return { score, created: !prev, changed: true };
}

/** Stored labels in a category a new config dropped: how many, and from which source. */
export interface StrandedCategory {
  category: string;
  count: number;
  /** The count by source, in SCORE_SOURCES order, e.g. { human: 10, judge: 2 }. */
  sources: Partial<Record<ScoreSource, number>>;
}

/**
 * Stores a config. Another config with the same name is a clash (409): one config per score name.
 * When it replaces a categorical config with one that drops categories, `stranded` counts the
 * stored scores of that name still in each dropped category, most first, and `added` lists the
 * categories the new config has and the old one did not (empty when it adds none), so a caller
 * can tell a rename or a merge. Both are absent when no stored score is stranded.
 */
export async function addScoreConfig(index: IndexStore, body: unknown, now: number): Promise<{ config: ScoreConfig; created: boolean; stranded?: StrandedCategory[]; added?: string[] }> {
  const store = requireScores(index);
  const config = parseScoreConfig(body, now);
  const all = await store.listScoreConfigs();
  const clash = all.find((c) => c.name === config.name && c.id !== config.id);
  if (clash) throw new ScoreError(409, `config ${clash.id} already covers the name ${JSON.stringify(config.name)}`);
  const prev = all.find((c) => c.id === config.id);
  if (prev) {
    const { ts: _a, ...x } = prev;
    const { ts: _b, ...y } = config;
    if (JSON.stringify(sortKeys(x)) === JSON.stringify(sortKeys(y))) return { config: prev, created: false };
  }
  await store.putScoreConfig(config);
  const stranded = prev ? await strandedBy(store, prev, config) : [];
  if (!stranded.length) return { config, created: !prev };
  const had = new Set(prev?.categories);
  return { config, created: !prev, stranded, added: (config.categories ?? []).filter((c) => !had.has(c)) };
}

/** The categories `prev` had and `next` drops, with the stored categorical scores of the name in each. */
async function strandedBy(store: Required<Pick<IndexStore, "listScores">>, prev: ScoreConfig, next: ScoreConfig): Promise<StrandedCategory[]> {
  if (prev.name !== next.name || !prev.categories || !next.categories) return [];
  const kept = new Set(next.categories);
  const dropped = prev.categories.filter((c) => !kept.has(c));
  if (!dropped.length) return [];
  const byCategory = new Map<string, StrandedCategory>(dropped.map((category) => [category, { category, count: 0, sources: {} }]));
  for (const s of await store.listScores({ name: next.name })) {
    const row = s.dataType === "categorical" && typeof s.value === "string" ? byCategory.get(s.value) : undefined;
    if (row) tally(row, s.source);
  }
  return used(byCategory, dropped);
}

function tally(row: StrandedCategory, source: ScoreSource): void {
  row.count++;
  row.sources[source] = (row.sources[source] ?? 0) + 1;
}

/** The rows with a count, most first, then in `order`; each row's sources in SCORE_SOURCES order, whatever order the store lists scores in. */
function used(rows: Map<string, StrandedCategory>, order: readonly string[]): StrandedCategory[] {
  const out = [...rows.values()].filter((x) => x.count > 0).sort((a, b) => b.count - a.count || order.indexOf(a.category) - order.indexOf(b.category));
  for (const x of out) x.sources = Object.fromEntries(SCORE_SOURCES.filter((src) => x.sources[src]).map((src) => [src, x.sources[src]]));
  return out;
}

/** One pair of a recode: the labels in category `from` move to `to`. */
export interface RecodePair {
  from: string;
  to: string;
}

export interface RecodeResult {
  /** Each pair once, in the order given, with how many stored scores moved (in a dry run, would move). */
  moved: (RecodePair & { count: number })[];
  /** Scores in a `from` category from a source the recode left alone, most first. Empty when there are none. */
  left: StrandedCategory[];
}

/**
 * Moves the categorical scores named `name` from each pair's `from` category to its `to`, in place:
 * a moved score keeps its id, target, source, person, comment and time. Only scores from `sources`
 * move. When the name has a config, it must be categorical and each `to` one of its categories (400).
 * Every score is read before any is written, so the pairs apply together: a=b and b=c move the a's
 * to b and the b's to c. With dryRun nothing is written.
 */
export async function recodeScores(index: IndexStore, o: { name: string; map: readonly RecodePair[]; sources: readonly ScoreSource[]; dryRun?: boolean }): Promise<RecodeResult> {
  const store = requireScores(index);
  const name = checkName(o.name);
  if (!o.map.length) throw bad("recode needs at least one old=new pair");
  if (!o.sources.length) throw bad("recode needs at least one source");
  const sources = new Set(o.sources.map((s) => oneOf(s, SCORE_SOURCES, "source")));
  const config = (await store.listScoreConfigs()).find((c) => c.name === name);
  if (config && config.dataType !== "categorical") throw bad(`${name}'s config is ${config.dataType}: recode moves categorical labels only`);
  const to = new Map<string, string>();
  for (const p of o.map) {
    for (const v of [p.from, p.to]) checkValue("categorical", v);
    if (p.from === p.to) throw bad(`${p.from}=${p.to} moves nothing: name a different new category`);
    if (config?.categories && !config.categories.includes(p.to)) throw bad(`${JSON.stringify(p.to)} is not one of ${name}'s categories: ${config.categories.join(", ")}`);
    const prior = to.get(p.from);
    if (prior !== undefined && prior !== p.to) throw bad(`${p.from} is mapped twice, to ${prior} and to ${p.to}`);
    to.set(p.from, p.to);
  }
  const counts = new Map<string, number>([...to.keys()].map((from) => [from, 0]));
  const left = new Map<string, StrandedCategory>();
  for (const s of await store.listScores({ name })) {
    const next = s.dataType === "categorical" && typeof s.value === "string" ? to.get(s.value) : undefined;
    if (next === undefined) continue;
    const from = s.value as string;
    if (!sources.has(s.source)) {
      const row = left.get(from) ?? { category: from, count: 0, sources: {} };
      left.set(from, row);
      tally(row, s.source);
      continue;
    }
    counts.set(from, counts.get(from)! + 1);
    if (!o.dryRun) await store.putScore({ ...s, value: next });
  }
  return { moved: [...to].map(([from, next]) => ({ from, to: next, count: counts.get(from)! })), left: used(left, [...to.keys()]) };
}

function sortKeys(o: Obj): Obj {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export async function listScores(index: IndexStore, filter: ScoreFilter = {}): Promise<Score[]> {
  return requireScores(index).listScores(filter);
}

export async function listScoreConfigs(index: IndexStore): Promise<ScoreConfig[]> {
  return requireScores(index).listScoreConfigs();
}

/** A ScoreFilter from query parameters (the API and MCP share the names). */
export function scoreFilter(get: (k: string) => string | undefined): ScoreFilter {
  const f: ScoreFilter = {};
  const target = get("target");
  if (target !== undefined) f.target = oneOf(target, SCORE_TARGETS, "target");
  const source = get("source");
  if (source !== undefined) f.source = oneOf(source, SCORE_SOURCES, "source");
  for (const k of ["id", "targetId", "sessionId"] as const) {
    const v = get(k);
    if (v !== undefined) f[k] = checkScoreId(v, k);
  }
  const name = get("name");
  if (name !== undefined) f.name = checkName(name);
  for (const k of ["since", "until"] as const) {
    const v = get(k);
    if (v === undefined) continue;
    if (!/^\d{1,15}$/.test(v)) throw bad(`${k} must be epoch milliseconds`);
    f[k] = Number(v);
  }
  return f;
}

/** A score as a number: numeric as is, boolean as 1 or 0; categorical and text have none. */
export function scoreNumber(s: Pick<Score, "dataType" | "value">): number | undefined {
  if (s.dataType === "numeric" && typeof s.value === "number" && Number.isFinite(s.value)) return s.value;
  if (s.dataType === "boolean" && typeof s.value === "boolean") return s.value ? 1 : 0;
  return undefined;
}

/**
 * Who is scoring from the CLI, MCP, or local viewer:
 * CODING_SH_USER > `[user] name` in config.toml > OS username > "local".
 */
export function whoami(env: NodeJS.ProcessEnv = process.env, configFile?: string): string {
  const fromEnv = env.CODING_SH_USER?.trim();
  if (fromEnv && fromEnv.length <= 100 && !/[\u0000-\u001f]/.test(fromEnv)) return fromEnv;
  const fromConfig = readConfiguredUser(env, configFile);
  if (fromConfig) return fromConfig;
  try {
    return userInfo().username || "local";
  } catch {
    return "local";
  }
}
