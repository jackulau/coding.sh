// Review queues: the sessions a --where query matched, scored by hand one at a time with
// one score config. `coding.sh review` and /api/review (src/viewer/server.ts) both go
// through here; a done item's score is written by the caller's own score path (addScore
// for the CLI, postScore for the API), so it is checked against the config the same way
// a score from `coding.sh score add` or POST /api/scores is.
import { findSessionRef } from "../core/session-ref.ts";
import { isEmptySession } from "../core/sessions.ts";
import type { IndexStore, ReviewItem, ReviewQueue, Score, ScoreConfig, SessionFilter } from "../core/types.ts";
import { resolveWhereRefs } from "../query/refs.ts";
import { findSessions } from "../query/run.ts";
import { parseWhere, scopesSubagents } from "../query/where.ts";
import type { Session } from "../schema/index.ts";
import { listScoreConfigs, listScores, parseScore } from "./scores.ts";

export const QUEUE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const NO_REVIEW = "review queues need the local index (this store has no review queues)";
/** The most items one queue holds: --sample picks from every match, the queue keeps at most this many. */
export const MAX_QUEUE_ITEMS = 5000;

type ReviewReason = "bad_name" | "bad_value" | "no_review" | "unknown_queue" | "unknown_item" | "unknown_config" | "queue_exists" | "no_match" | "not_yours";
const STATUS: Partial<Record<ReviewReason, number>> = { no_review: 501, unknown_queue: 404, unknown_item: 404, unknown_config: 404, queue_exists: 409, not_yours: 403 };

/** Why a queue could not be made, read or changed. `status` is the HTTP status the viewer answers with. */
export class ReviewError extends Error {
  readonly reason: ReviewReason;
  readonly status: number;
  constructor(reason: ReviewReason, message: string) {
    super(message);
    this.name = "ReviewError";
    this.reason = reason;
    this.status = STATUS[reason] ?? 400;
  }
}

type ReviewStore = Required<Pick<IndexStore, "createReviewQueue" | "listReviewQueues" | "listReviewItems" | "putReviewItem">>;

/** The store's review methods, or a ReviewError when it has none (the postgres and clickhouse plugins). */
export function reviewStore(index: IndexStore): ReviewStore {
  const { createReviewQueue, listReviewQueues, listReviewItems, putReviewItem } = index;
  if (!createReviewQueue || !listReviewQueues || !listReviewItems || !putReviewItem) throw new ReviewError("no_review", NO_REVIEW);
  return {
    createReviewQueue: createReviewQueue.bind(index),
    listReviewQueues: listReviewQueues.bind(index),
    listReviewItems: listReviewItems.bind(index),
    putReviewItem: putReviewItem.bind(index),
  };
}

export function checkQueueName(name: unknown): string {
  if (typeof name !== "string" || !QUEUE_NAME_RE.test(name)) throw new ReviewError("bad_name", `queue names are 1 to 64 letters, digits, '-', '_' and '.', got ${JSON.stringify(name)}`);
  return name;
}

function queuesText(queues: readonly ReviewQueue[]): string {
  return queues.length ? `Review queues: ${queues.map((q) => q.name).join(", ")}.` : "No review queues yet.";
}

function configsText(configs: readonly ScoreConfig[]): string {
  return configs.length ? `Score configs: ${configs.map((c) => c.name).join(", ")}.` : "No score configs yet.";
}

/** Every score config name on a queue, in order (always at least one). */
export function queueConfigs(q: Pick<ReviewQueue, "config" | "configs">): string[] {
  return q.configs && q.configs.length > 0 ? [...q.configs] : [q.config];
}

export interface CreateQueueOptions {
  name: string;
  where: string;
  /** A score config's name (use `configs` for multiple rubrics). */
  config?: string;
  /** One or more score config names, in order (duplicates removed). */
  configs?: readonly string[];
  /** Pick this many of the matches at random. */
  sample?: number;
  /**
   * With `sample`: the name of a judge label (`judge label`). The sample is split evenly across
   * the label's categories, so rare ones get items; sessions without the label, or that the
   * judge abstained on, are left out.
   */
  stratify?: string;
  /** Every item is for this person or API key name. */
  assign?: string;
  now?: number;
  /** Uniform in [0, 1); for tests. */
  random?: () => number;
}

/**
 * Makes a queue of the sessions the query matches (as `sessions --where` lists them: root
 * sessions unless the query names subagents, empty sessions left out), or `sample` of them
 * at random. The query is checked first (a QueryError), then the config(s), then the name.
 */
export async function createQueue(index: IndexStore, o: CreateQueueOptions): Promise<{ queue: ReviewQueue; items: ReviewItem[]; matched: number; strata?: Strata }> {
  const store = reviewStore(index);
  checkQueueName(o.name);
  const now = o.now ?? Date.now();
  const where = o.where.trim();
  if (!where) throw new ReviewError("bad_value", "a review queue needs a query, e.g. --where 'is:flagged agent:codex'");
  if (o.stratify !== undefined && o.sample === undefined) throw new ReviewError("bad_value", "stratify needs sample: how many sessions to pick across the label's categories");
  const q = await resolveWhereRefs(index, parseWhere(where, { now }), { now });
  const rawNames = o.configs !== undefined ? [...o.configs] : o.config !== undefined ? [o.config] : [];
  const requested: string[] = [];
  for (const raw of rawNames) {
    const n = raw.trim();
    if (n && !requested.includes(n)) requested.push(n);
  }
  if (!requested.length) throw new ReviewError("bad_value", "a review queue needs at least one score config");
  const allConfigs = await listScoreConfigs(index);
  const resolved: ScoreConfig[] = [];
  for (const cfgName of requested) {
    const foundCfg = allConfigs.find((c) => c.name === cfgName);
    if (!foundCfg) throw new ReviewError("unknown_config", `No score config named ${JSON.stringify(cfgName)}. ${configsText(allConfigs)}`);
    resolved.push(foundCfg);
  }
  if ((await store.listReviewQueues()).some((x) => x.name === o.name)) throw new ReviewError("queue_exists", `A review queue named ${JSON.stringify(o.name)} exists already: pick another name`);
  const filter: SessionFilter = scopesSubagents(q.root) ? {} : { parentSessionId: null };
  const findOpts: { filter: SessionFilter; limit?: number } = { filter };
  if (q.limit !== undefined) findOpts.limit = q.limit;
  const found = (await findSessions(index, q, findOpts)).sessions.filter((s) => !isEmptySession(s));
  if (!found.length) throw new ReviewError("no_match", `No sessions match ${JSON.stringify(where)}: there is nothing to review`);
  const random = o.random ?? Math.random;
  let strata: Strata | undefined;
  let picked: Session[];
  if (o.stratify !== undefined) ({ picked, strata } = await stratified(index, found, o.stratify, o.sample!, random, where));
  else picked = o.sample !== undefined ? sample(found, o.sample, random) : found;
  const items: ReviewItem[] = picked.slice(0, MAX_QUEUE_ITEMS).map((s, i) => {
    const it: ReviewItem = { queue: o.name, id: i + 1, target: "session", targetId: s.id, sessionId: s.id, status: "pending" };
    if (o.assign) it.assignee = o.assign;
    return it;
  });
  const queue: ReviewQueue = {
    name: o.name,
    where,
    config: resolved[0]!.name,
    createdAt: now,
  };
  if (resolved.length > 1) queue.configs = resolved.map((c) => c.name);
  if (!(await store.createReviewQueue(queue, items))) throw new ReviewError("queue_exists", `A review queue named ${JSON.stringify(o.name)} exists already: pick another name`);
  return strata ? { queue, items, matched: found.length, strata } : { queue, items, matched: found.length };
}

/** A stratified queue's sessions by the judge's label: how many matched and how many were picked. */
export interface Strata {
  label: string;
  categories: Record<string, { matched: number; picked: number }>;
  /** Matched sessions the judge abstained on, left out. */
  abstained?: number;
  /** Matched sessions without the label, left out. */
  unlabelled?: number;
}

/**
 * `n` of the sessions, split evenly across the judge's categories of the label `name`: each
 * category gets an equal share, a category with fewer sessions gives its rest to the others.
 * The picks are shuffled, so the queue's order does not give away the judge's label.
 */
async function stratified(index: IndexStore, found: readonly Session[], name: string, n: number, random: () => number, where: string): Promise<{ picked: Session[]; strata: Strata }> {
  const latest = new Map<string, Score>();
  for (const s of await listScores(index, { name, source: "judge", target: "session" })) {
    const prev = latest.get(s.targetId);
    if (!prev || s.ts > prev.ts || (s.ts === prev.ts && s.id > prev.id)) latest.set(s.targetId, s);
  }
  const groups = new Map<string, Session[]>();
  let abstained = 0;
  let unlabelled = 0;
  for (const s of found) {
    const label = latest.get(s.id);
    if (!label) unlabelled++;
    else if (label.value === "abstained") abstained++;
    else {
      const v = String(label.value);
      const group = groups.get(v);
      if (group) group.push(s);
      else groups.set(v, [s]);
    }
  }
  if (!groups.size) {
    const turns = (await listScores(index, { name, source: "judge", target: "event", limit: 1 })).length > 0;
    throw new ReviewError(
      "no_match",
      turns
        ? `${JSON.stringify(name)} labels turns, and a review queue holds sessions: there is nothing to stratify by`
        : `None of the ${found.length} sessions ${JSON.stringify(where)} matches has a judge label ${JSON.stringify(name)} other than "abstained": there is nothing to stratify by`,
    );
  }
  const sizes = new Map([...groups].map(([k, v]) => [k, v.length]));
  const share = allocate(sizes, n);
  const categories: Strata["categories"] = {};
  const picked: Session[] = [];
  for (const [k, v] of [...groups].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))) {
    const take = sample(v, share.get(k) ?? 0, random);
    categories[k] = { matched: v.length, picked: take.length };
    picked.push(...take);
  }
  const strata: Strata = { label: name, categories };
  if (abstained) strata.abstained = abstained;
  if (unlabelled) strata.unlabelled = unlabelled;
  return { picked: sample(picked, picked.length, random), strata };
}

/**
 * `n` split across groups of the given sizes as evenly as they allow: each gets an equal share,
 * capped at its size, and what a small group can't take goes to the others. A remainder smaller
 * than the groups left goes one each to the largest.
 */
export function allocate(sizes: ReadonlyMap<string, number>, n: number): Map<string, number> {
  const out = new Map([...sizes.keys()].map((k) => [k, 0]));
  let left = Math.min(n, [...sizes.values()].reduce((a, b) => a + b, 0));
  let open = [...sizes.keys()].filter((k) => sizes.get(k)! > 0);
  while (left > 0 && open.length) {
    const each = Math.floor(left / open.length);
    if (each === 0) {
      const room = (k: string) => sizes.get(k)! - out.get(k)!;
      for (const k of [...open].sort((a, b) => room(b) - room(a) || (a < b ? -1 : 1)).slice(0, left)) out.set(k, out.get(k)! + 1);
      break;
    }
    for (const k of open) {
      const take = Math.min(each, sizes.get(k)! - out.get(k)!);
      out.set(k, out.get(k)! + take);
      left -= take;
    }
    open = open.filter((k) => out.get(k)! < sizes.get(k)!);
  }
  return out;
}

/** `n` of `xs` at random, in the order they were drawn (a partial Fisher-Yates shuffle). */
export function sample<T>(xs: readonly T[], n: number, random: () => number): T[] {
  const a = [...xs];
  const k = Math.min(n, a.length);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(random() * (a.length - i));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a.slice(0, k);
}

/** The queue named `name`; a ReviewError naming the queues that exist when there is none. */
export async function getQueue(index: IndexStore, name: string): Promise<ReviewQueue> {
  const queues = await reviewStore(index).listReviewQueues();
  const q = queues.find((x) => x.name === name);
  if (!q) throw new ReviewError("unknown_queue", `No review queue named ${JSON.stringify(name)}. ${queuesText(queues)}`);
  return q;
}

export interface QueueStatus {
  queue: string;
  config: string;
  /** Present when the queue has more than one score config. */
  configs?: string[];
  done: number;
  skipped: number;
  total: number;
  /** Who the items are for, by name; absent when every item is for anyone. */
  assignees?: string[];
}

function counts(q: ReviewQueue, items: readonly ReviewItem[]): QueueStatus {
  let done = 0;
  let skipped = 0;
  const assignees = new Set<string>();
  for (const it of items) {
    if (it.status === "done") done++;
    else if (it.status === "skipped") skipped++;
    if (it.assignee !== undefined) assignees.add(it.assignee);
  }
  const out: QueueStatus = {
    queue: q.name,
    config: q.config,
    done,
    skipped,
    total: items.length,
  };
  if (q.configs && q.configs.length > 1) out.configs = [...q.configs];
  if (assignees.size) out.assignees = [...assignees].sort();
  return out;
}

export interface QueueScopeOptions {
  /** Whether the caller may see this session (a project-scoped key). Default: every session. */
  visible?: (sessionId: string) => Promise<boolean>;
}

async function visibleItems(
  items: readonly ReviewItem[],
  visible: ((sessionId: string) => Promise<boolean>) | undefined,
  cache?: Map<string, boolean>,
): Promise<ReviewItem[]> {
  if (!visible) return [...items];
  const seen = cache ?? new Map<string, boolean>();
  const out: ReviewItem[] = [];
  for (const it of items) {
    if (it.sessionId !== undefined) {
      let ok = seen.get(it.sessionId);
      if (ok === undefined) {
        ok = await visible(it.sessionId);
        seen.set(it.sessionId, ok);
      }
      if (!ok) continue;
    }
    out.push(it);
  }
  return out;
}

export async function queueStatus(index: IndexStore, name: string, o: QueueScopeOptions = {}): Promise<QueueStatus> {
  const q = await getQueue(index, name);
  const items = await visibleItems(await reviewStore(index).listReviewItems(q.name), o.visible);
  return counts(q, items);
}

/** Every queue with its counts and query, by name. */
export async function listQueues(index: IndexStore, o: QueueScopeOptions = {}): Promise<(QueueStatus & { where: string; createdAt: number })[]> {
  const store = reviewStore(index);
  const seen = o.visible ? new Map<string, boolean>() : undefined;
  const out = [];
  for (const q of await store.listReviewQueues()) {
    const items = await visibleItems(await store.listReviewItems(q.name), o.visible, seen);
    out.push({ ...counts(q, items), where: q.where, createdAt: q.createdAt });
  }
  return out;
}

export interface NextItemConfig {
  name: string;
  values: string;
}

/** What `review next` and GET /api/review/<queue>/next show of an item. */
export interface NextItem {
  queue: string;
  item: number;
  target: ReviewItem["target"];
  targetId: string;
  sessionId?: string;
  assignee?: string;
  title?: string;
  agent?: string;
  flags: string[];
  config: string;
  /** All score configs and their value hints when the queue has more than one config. */
  configs?: NextItemConfig[];
  /** What values fit the config: "true|false", "0..5", "a|b|c" or "text". */
  values: string;
  /** The command that completes it, with a placeholder value. */
  command: string;
  /** Pending items this caller may take, this one included. */
  pending: number;
}

/** "true|false", "0..5", "a|b|c", "number" or "text". */
export function configValues(c: ScoreConfig | undefined): string {
  if (!c) return "value";
  if (c.dataType === "boolean") return "true|false";
  if (c.dataType === "categorical") return (c.categories ?? []).join("|");
  if (c.dataType === "numeric") return c.min === undefined && c.max === undefined ? "number" : `${c.min ?? ""}..${c.max ?? ""}`;
  return "text";
}

export interface NextOptions extends QueueScopeOptions {
  /** Only items for this person or key, or for no one. Undefined: every item. */
  assignee?: string;
}

/** The first pending item the caller may take, or undefined when there is none. */
export async function nextItem(index: IndexStore, name: string, o: NextOptions = {}): Promise<NextItem | undefined> {
  const q = await getQueue(index, name);
  const items = await reviewStore(index).listReviewItems(q.name);
  const candidates = items.filter((it) => it.status === "pending" && (o.assignee === undefined || it.assignee === undefined || it.assignee === o.assignee));
  const pending = await visibleItems(candidates, o.visible);
  const it = pending[0];
  if (!it) return undefined;
  const s: Session | undefined = it.sessionId !== undefined ? await index.getSession(it.sessionId) : undefined;
  const allConfigs = await listScoreConfigs(index);
  const names = queueConfigs(q);
  const multi = names.length > 1;
  const configSpecs: NextItemConfig[] = names.map((cfgName) => ({
    name: cfgName,
    values: configValues(allConfigs.find((c) => c.name === cfgName)),
  }));
  const values = multi ? configSpecs.map((c) => `${c.name}=<${c.values}>`).join(" ") : configSpecs[0]!.values;
  const command = multi
    ? `coding.sh review done ${q.name} ${it.id} ${values}`
    : `coding.sh review done ${q.name} ${it.id} <${values}>`;
  const about: Pick<NextItem, "sessionId" | "assignee" | "title" | "agent"> = {};
  if (it.sessionId !== undefined) about.sessionId = it.sessionId;
  if (it.assignee !== undefined) about.assignee = it.assignee;
  if (s?.title !== undefined) about.title = s.title;
  if (s) about.agent = s.agent;
  const out: NextItem = {
    queue: q.name,
    item: it.id,
    target: it.target,
    targetId: it.targetId,
    ...about,
    flags: s?.flags ?? [],
    config: q.config,
    values,
    command,
    pending: pending.length,
  };
  if (multi) out.configs = configSpecs;
  return out;
}

/**
 * The item `id` of the queue: a number, or the item's session, by its id or by a reference that opens
 * it (findSessionRef, so the one review next prints). A number no item has is read as a session
 * reference, since a printed one can be all digits. A ReviewError when there is none.
 */
export async function getItem(index: IndexStore, q: ReviewQueue, id: string | number): Promise<ReviewItem> {
  const items = await reviewStore(index).listReviewItems(q.name);
  const raw = String(id);
  const it = (/^\d+$/.test(raw) ? items.find((x) => x.id === Number(raw)) : undefined) ?? items.find((x) => x.targetId === raw) ?? (await itemOfSession(index, items, raw));
  if (!it) throw new ReviewError("unknown_item", `Review queue ${q.name} has no item ${raw}: its items are 1 to ${items.length}`);
  return it;
}

/** The item whose session `ref` opens anywhere a session id is taken (findSessionRef), when the queue holds it. */
async function itemOfSession(index: IndexStore, items: readonly ReviewItem[], ref: string): Promise<ReviewItem | undefined> {
  const s = await findSessionRef(index, ref).catch(() => undefined);
  return s ? items.find((x) => x.targetId === s.id) : undefined;
}

export interface CompleteOptions {
  /** Who is taking the item: refused (403) when it is assigned to someone else. Undefined: anyone may. */
  assignee?: string;
  now?: number;
}

/** The body that scores an item with the queue's config: a human score on the item's target. */
export function itemScoreBody(q: ReviewQueue, config: ScoreConfig, it: ReviewItem, value: unknown, comment?: string): Record<string, unknown> {
  const body: Record<string, unknown> = { target: it.target, targetId: it.targetId };
  if (it.target !== "session" && it.sessionId !== undefined) body.sessionId = it.sessionId;
  body.name = config.name;
  body.configId = config.id;
  body.value = value;
  body.source = "human";
  if (comment !== undefined) body.comment = comment;
  return body;
}

function checkTaker(it: ReviewItem, assignee: string | undefined): void {
  if (assignee !== undefined && it.assignee !== undefined && it.assignee !== assignee) throw new ReviewError("not_yours", `item ${it.id} is assigned to ${it.assignee}`);
}

/**
 * Scores the item with the queue's config through `write` (the caller's score path, which
 * checks the value against the config and throws a ScoreError when it does not fit), then
 * marks it done with the score's id. Doing an item again replaces its score.
 */
export async function completeItem(
  index: IndexStore,
  name: string,
  itemId: string | number,
  value: unknown,
  write: (body: Record<string, unknown>) => Promise<Score>,
  o: CompleteOptions & { comment?: string } = {},
): Promise<{ item: ReviewItem; score: Score }> {
  const q = await getQueue(index, name);
  const names = queueConfigs(q);
  if (names.length > 1) {
    throw new ReviewError("bad_value", `Review queue ${q.name} requires scores for all configs (${names.join(", ")}): pass scores by config name`);
  }
  const it = await getItem(index, q, itemId);
  checkTaker(it, o.assignee);
  const configs = await listScoreConfigs(index);
  const config = configs.find((c) => c.name === q.config);
  if (!config) throw new ReviewError("unknown_config", `Review queue ${q.name} scores with config ${JSON.stringify(q.config)}, which is gone. ${configsText(configs)}`);
  const score = await write(itemScoreBody(q, config, it, value, o.comment));
  const done: ReviewItem = { ...it, status: "done", completedAt: o.now ?? Date.now(), scoreId: score.id };
  delete done.scoreIds;
  await reviewStore(index).putReviewItem(done);
  return { item: done, score };
}

/**
 * Scores an item across every config on the queue (works for both single- and multi-config queues).
 * All config names and values are validated before any score is written so an invalid score never
 * leaves partial writes on the item.
 */
export async function completeItemMulti(
  index: IndexStore,
  name: string,
  itemId: string | number,
  values: Record<string, unknown>,
  write: (body: Record<string, unknown>) => Promise<Score>,
  o: CompleteOptions & { comment?: string } = {},
): Promise<{ item: ReviewItem; score: Score; scores: Score[] }> {
  const q = await getQueue(index, name);
  const it = await getItem(index, q, itemId);
  checkTaker(it, o.assignee);
  const names = queueConfigs(q);
  const nameSet = new Set(names);
  for (const k of Object.keys(values)) {
    if (!nameSet.has(k)) {
      throw new ReviewError("bad_value", `Review queue ${q.name} does not include score config ${JSON.stringify(k)} (expected: ${names.join(", ")})`);
    }
  }
  const missing = names.filter((n) => values[n] === undefined);
  if (missing.length) {
    throw new ReviewError("bad_value", `Missing score for ${missing.join(", ")} in review queue ${q.name}`);
  }
  const allConfigs = await listScoreConfigs(index);
  const resolved: ScoreConfig[] = [];
  for (const cfgName of names) {
    const cfg = allConfigs.find((c) => c.name === cfgName);
    if (!cfg) throw new ReviewError("unknown_config", `Review queue ${q.name} scores with config ${JSON.stringify(cfgName)}, which is gone. ${configsText(allConfigs)}`);
    resolved.push(cfg);
  }
  const now = o.now ?? Date.now();
  const bodies = resolved.map((cfg) => itemScoreBody(q, cfg, it, values[cfg.name], o.comment));
  // Pre-validate every score body before writing any of them so a bad second score leaves nothing written.
  for (const body of bodies) parseScore(body, { by: "validate", source: "human", now }, allConfigs);
  const scores: Score[] = [];
  for (const body of bodies) scores.push(await write(body));
  const done: ReviewItem = {
    ...it,
    status: "done",
    completedAt: now,
    scoreId: scores[0]!.id,
  };
  if (scores.length > 1) done.scoreIds = Object.fromEntries(scores.map((s) => [s.name, s.id]));
  else delete done.scoreIds;
  await reviewStore(index).putReviewItem(done);
  return { item: done, score: scores[0]!, scores };
}

/** Marks a pending or skipped item skipped. A done item keeps its score and stays done. */
export async function skipItem(index: IndexStore, name: string, itemId: string | number, o: CompleteOptions = {}): Promise<ReviewItem> {
  const q = await getQueue(index, name);
  const it = await getItem(index, q, itemId);
  checkTaker(it, o.assignee);
  if (it.status === "done") throw new ReviewError("bad_value", `item ${it.id} is done already (score ${it.scoreId ?? "?"}): review done scores it again`);
  const skipped: ReviewItem = { ...it, status: "skipped", completedAt: o.now ?? Date.now() };
  delete skipped.scoreId;
  delete skipped.scoreIds;
  await reviewStore(index).putReviewItem(skipped);
  return skipped;
}
