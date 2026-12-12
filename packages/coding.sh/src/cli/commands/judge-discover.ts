// coding.sh judge discover <name> --where <QUERY>: the categories for judge label,
// found by error analysis on a seeded sample of the sessions (or, with --grain
// turn, the turns) the query matches. Open coding: one model call per item writes
// a short note on it. Axial coding: one more call groups the notes into at most
// --max-categories categories, each with a one-line definition
// (src/judge/discover.ts). It prints each category's count and example sessions, by
// the short ref `show` opens, the `show` command that reads one (with --turn N for a
// turn), and the judge label command that applies the categories to every item the query
// matches. When a score config of the name allows other categories, that command would
// stop, so it prints two ways instead: label with the config's categories, or add the
// found ones to the config, label with them, and recode people's labels. A way that
// would take the config past its 100 categories is left out and named. A config of
// the name that is not categorical stops the run before any model call.
//
// It stores nothing. The notes are a working step on a sample; the labels judge
// label stores are the result that lasts. Both steps go through the verdict cache,
// so a rerun on the same sample costs nothing, and --json prints the categories
// with their definitions in the shape judge label --categories-file reads.
//
// With --notes <SCORE>, the notes are the ones people wrote while reviewing: the
// human text scores named <SCORE>, and the comments on human scores named <SCORE>,
// on the items the query matches. They are redacted and go straight to the
// grouping call, so the run makes one model call and none per item. The examples
// are the noted items. People have read those items, so they are the first check
// of the categories: before judge label, the steps make a review queue of them
// under the label's name, and after it run judge agreement. Not when people have
// labelled one of them under the name already.
//
// Spend: as judge label (judge-label.ts), whose flags, provider choice and items
// this command shares. While the notes are written, the grouping call's estimate
// is held back from --max-usd, so the run does not write notes it can't group. A
// run the cap stops prints the command that finishes it, with the cap raised by
// what the notes left out and the grouping call should cost.
import { createRedactor, type Redactor } from "../../core/redact.ts";
import { pricesFor } from "../../core/pricing.ts";
import { shortener } from "../../core/session-ref.ts";
import type { AgentEvent, IndexStore, ScoreConfig } from "../../core/types.ts";
import { FileJudgeCache, type CachedVerdict } from "../../judge/cache.ts";
import {
  discoverVersion,
  GROUP_SCHEMA,
  GROUP_SYSTEM,
  groupPrompt,
  groupReplyTokens,
  MAX_NOTE,
  MAX_PROPOSED,
  NOTE_REPLY_TOKENS,
  NOTE_SCHEMA,
  NOTE_SYSTEM,
  notePrompt,
  OTHER,
  parseGroups,
  parseNote,
  scoreNote,
  type DiscoverQuestion,
  type ParsedGroups,
} from "../../judge/discover.ts";
import { ABSTAINED, inputHash, LABEL_SYSTEM, labelPrompt, REPLY_TOKENS, sampleItems, type LabelItem, type LabelQuestion } from "../../judge/label.ts";
import { estimator, metered } from "../../judge/meter.ts";
import type { ChatRequest, ChatResponse } from "../../judge/providers.ts";
import { andQuery, parseWhere, printScoreRef, printWhere } from "../../query/where.ts";
import { labelCategories } from "../../scores/cli.ts";
import { hasScores, listScoreConfigs, listScores, MAX_CATEGORIES, NAME_RE } from "../../scores/scores.ts";
import { positiveInt, UsageError } from "../args.ts";
import { autoIngest, readIngest, str, withContext } from "../common.ts";
import { cliCommand, rerunWith } from "../next-steps.ts";
import { CliError, plural, usd } from "../output.ts";
import type { CommandContext } from "../types.ts";
import { findItems, itemOf, pickProvider, readItemsPlan, type ItemRef, type ItemsPlan, type LabelDeps } from "./judge-label.ts";

/** Items noted when --sample is not given. */
export const DEFAULT_SAMPLE = 50;
/** Most items --sample takes (with --notes, most notes): every note goes into the one grouping call. */
export const MAX_SAMPLE = 200;
/** The --sample of the review queue the no-notes error suggests. */
const REVIEW_SAMPLE = 30;
/** With --notes: the --sample of the review queue of the noted items, when they are more. */
const NOTED_SAMPLE = 100;
/** Example items kept per category. */
const EXAMPLES = 3;
const OTHER_DEFINITION = "Fits none of the other categories.";
const OFFLINE = "Or try it offline with the mock provider (its notes say how each item ended): --provider mock";
/** The printed judge label command's --max-usd, as a multiple of its estimate. */
const LABEL_HEADROOM = 2;

/** A cap for an estimate: LABEL_HEADROOM times it, rounded up to a cent, at least a cent (--max-usd must be above 0). */
export function labelCap(estimateUsd: number): number {
  return Math.max(1, Math.ceil(estimateUsd * LABEL_HEADROOM * 100 - 1e-9)) / 100;
}

/** An item a category names, for `coding.sh show`: the session, and the turn for a turn. */
export interface DiscoverExample {
  target: "session" | "event";
  targetId: string;
  sessionId: string;
  turn?: number;
}

/** A category's example, with the command that reads it. */
export interface CategoryExample extends DiscoverExample {
  /** `coding.sh show <ref>`, with `--turn N` for a turn: the session's short ref, which opens it. */
  command: string;
}

export interface DiscoveredCategory {
  name: string;
  definition: string;
  /** Notes in it. */
  count: number;
  /** Up to three of its items, in sample order. */
  examples: CategoryExample[];
}

/** A way to label every match: the commands in order, and the label run's estimate. */
interface LabelWay {
  commands: string[];
  usd: number;
  /** The first command is score config: it adds abstained, the found categories, or the config itself. */
  config: boolean;
}

/** With --notes: the review queue that has a person label the noted items before the model labels every match. */
interface NotedQueue {
  name: string;
  /** The query's terms and has:score.<notes>@human, AND-joined. */
  where: string;
  /** The items it takes before --sample: the matched items with a person's score named <notes>, which holds every noted one. */
  noted: number;
}

/** With a categorical score config of the label's name that lacks some found categories: the two ways to label. */
interface LabelWays {
  config: ScoreConfig;
  /** The found categories, and abstained, that the config lacks. */
  lacks: string[];
  /** Label with the config's categories. Absent when it has fewer than two besides abstained, or when it has MAX_CATEGORIES and lacks abstained. */
  keep?: LabelWay;
  /** Add the found categories to the config, label with them, then move people's labels. Absent when the config would pass MAX_CATEGORIES. */
  adopt?: LabelWay;
  /** The config's categories the found ones leave out that hold people's labels, and how many labels. */
  moved: string[];
  people: number;
}

/** a, b and c, or a, b or c. */
const wordList = (xs: readonly string[], last: "and" | "or") => xs.join(", ").replace(/, (?=[^,]*$)/, ` ${last} `);

/** A label name no score config in `taken` has: <name>-category, then <name>-category-2 and on, at most 100 characters as a score name. */
function freeName(name: string, taken: ReadonlySet<string>): string {
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? "-category" : `-category-${i}`;
    const free = name.slice(0, 100 - suffix.length) + suffix;
    if (!taken.has(free)) return free;
  }
}

function exampleOf(item: LabelItem): DiscoverExample {
  const e: DiscoverExample = { target: item.target, targetId: item.targetId, sessionId: item.sessionId };
  if (item.turn !== undefined) e.turn = item.turn;
  return e;
}

/** An example as printed: the session's short ref (`ref`), and the turn number for a turn. */
function shownExample(e: DiscoverExample, ref: (id: string) => string): string {
  return e.turn !== undefined ? `${ref(e.sessionId)} turn ${e.turn}` : ref(e.sessionId);
}

/** --notes: the score name the people's notes are under, or undefined without the flag. */
function readNotesFlag(c: CommandContext): string | undefined {
  const raw = c.flags.notes;
  if (raw === undefined) return undefined;
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!NAME_RE.test(name)) throw new UsageError(`--notes takes the score name the notes are under: 1-100 letters, digits, or . _ : / - characters, got ${JSON.stringify(raw)}`, { reason: "invalid_argument" });
  return name;
}

/** A person's note on an item, with its score's id (the seeded sample ranks notes by it). */
interface NoteRow {
  ref: ItemRef;
  note: string;
  targetId: string;
}

/**
 * The notes people wrote under `name` on `refs`: each human score on one of them that carries a
 * note (scoreNote), in the items' order, then oldest first. `elsewhere` counts the notes on the
 * same sessions at the other grain (on events with session grain, on whole sessions with turn grain).
 * `scored` holds the refs (their targetId) that has:score.<name>@human finds, with or without a
 * note: a session with the score on it or on one of its events, a turn with it on its prompt event.
 */
async function readNotes(index: IndexStore, name: string, refs: readonly ItemRef[], grain: "session" | "turn", redactor: Redactor): Promise<{ rows: NoteRow[]; elsewhere: number; scored: Set<string> }> {
  const target = grain === "session" ? "session" : "event";
  const at = new Map(refs.map((r, i) => [r.targetId, i]));
  const sessions = new Set(refs.map((r) => r.session.id));
  const found: { i: number; ts: number; id: string; note: string }[] = [];
  let elsewhere = 0;
  const scored = new Set<string>();
  for (const s of await listScores(index, { name, source: "human" })) {
    if (grain === "session" ? (s.target === "session" || s.target === "event") && s.sessionId !== undefined && sessions.has(s.sessionId) : s.target === "event" && at.has(s.targetId)) {
      scored.add(grain === "session" ? s.sessionId! : s.targetId);
    }
    const note = scoreNote(s, redactor);
    if (note === undefined) continue;
    const i = s.target === target ? at.get(s.targetId) : undefined;
    if (i !== undefined) found.push({ i, ts: s.ts, id: s.id, note });
    else if (s.target === (grain === "session" ? "event" : "session") && sessions.has(s.sessionId ?? s.targetId)) elsewhere++;
  }
  found.sort((a, b) => a.i - b.i || a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { rows: found.map((f) => ({ ref: refs[f.i]!, note: f.note, targetId: f.id })), elsewhere, scored };
}

/**
 * The review queue of the items people scored under `notes` (`scored`, readNotes), labelled under
 * plan.name: <name>-notes, or the next free name. Undefined when a person labelled one of them under
 * plan.name already, or when its query would not parse.
 */
async function notedQueue(index: IndexStore, plan: ItemsPlan, notes: string, scored: ReadonlySet<string>): Promise<NotedQueue | undefined> {
  if (!scored.size) return undefined;
  const target = plan.grain === "session" ? "session" : "event";
  for (const s of await listScores(index, { name: plan.name, source: "human", target })) if (scored.has(s.targetId)) return undefined;
  let where: string;
  try {
    const noted = parseWhere(`has:${printScoreRef({ name: notes, source: "human" })}`).root;
    where = printWhere(andQuery(parseWhere(plan.where), noted));
    // review create parses it again: a query past the length limit would stop it.
    parseWhere(where);
  } catch {
    return undefined;
  }
  return { name: await notesQueue(index, plan.name), where, noted: scored.size };
}

/** A name for the review queue the no-notes error suggests that no queue has yet: <name>-notes, then <name>-notes-2 and on. */
async function notesQueue(index: IndexStore, name: string): Promise<string> {
  const base = `${name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+/, "").slice(0, 54) || "review"}-notes`;
  const taken = new Set((await index.listReviewQueues?.())?.map((x) => x.name) ?? []);
  let queue = base;
  for (let i = 2; taken.has(queue); i++) queue = `${base}-${i}`;
  return queue;
}

/**
 * This judge discover command's arguments, from its flags: the same sample (--sample and --seed),
 * noted and grouped the same way. A rerun run in-process, with no command line, is built from them.
 */
function discoverArgs(c: CommandContext, plan: ItemsPlan, notes: string | undefined, maxCategories: number): string[] {
  const args = ["judge", "discover", plan.name, "--where", plan.where];
  if (plan.grain === "turn") args.push("--grain", "turn");
  if (plan.sample !== undefined) args.push("--sample", String(plan.sample));
  if (plan.seed !== 0) args.push("--seed", String(plan.seed));
  if (c.flags["max-categories"] !== undefined) args.push("--max-categories", String(maxCategories));
  if (plan.prompt) args.push("--prompt", plan.prompt);
  if (notes !== undefined) args.push("--notes", notes);
  for (const flag of ["provider", "model"]) {
    const v = str(c.flags[flag]);
    if (v !== undefined) args.push(`--${flag}`, v);
  }
  args.push("--max-usd", String(plan.maxUsd));
  return args;
}

/** The error when the matched items carry no notes: it names the step that writes them. */
async function noNotes(c: CommandContext, index: IndexStore, plan: ItemsPlan, notes: string, matched: number, elsewhere: number): Promise<CliError> {
  const what = plan.grain === "session" ? "session" : "turn";
  const config = (await listScoreConfigs(index)).find((x) => x.name === notes);
  // A text score's value is the note; any other score carries it as its comment.
  const write = config === undefined || config.dataType === "text" ? "'<what went wrong>'" : "<VALUE> --comment '<what went wrong>'";
  const other = !elsewhere
    ? ""
    : plan.grain === "session"
      ? ` ${plural(elsewhere, "note")} named ${notes} ${elsewhere === 1 ? "is" : "are"} on events in these sessions: --grain turn groups the ones on a turn's opening prompt.`
      : ` ${plural(elsewhere, "note")} named ${notes} ${elsewhere === 1 ? "is" : "are"} on these sessions as a whole: leave out --grain turn to group them.`;
  let message = `No notes named ${notes} are on the ${plural(matched, what)} ${JSON.stringify(plan.where)} matches, so there is nothing to group.${other} A note is a text score, or a score's comment, that a person writes while reviewing.`;
  let next: string[];
  // A queue of turns (--grain turn) puts each note on the turn's opening prompt event.
  const queue = await notesQueue(index, notes);
  const turn = plan.grain === "turn" ? ["--grain", "turn"] : [];
  const create = cliCommand(c.env, ["review", "create", queue, ...turn, "--where", plan.where, "--config", notes, "--sample", String(REVIEW_SAMPLE)]);
  const done = `${cliCommand(c.env, ["review", "done", queue])} <ITEM> ${write}`;
  if (config) next = [create, done];
  else {
    next = [cliCommand(c.env, ["score", "config", notes, "--type", "text"]), create];
    message += ` Then write a note on each item with ${done}`;
  }
  return new CliError(message, { reason: "not_found", next });
}

export async function discover(c: CommandContext, deps: LabelDeps = {}): Promise<number> {
  const { out, env } = c;
  const plan = readItemsPlan(c);
  const notesFrom = readNotesFlag(c);
  const sample = plan.sample ?? (notesFrom !== undefined ? MAX_SAMPLE : DEFAULT_SAMPLE);
  if (sample > MAX_SAMPLE) throw new UsageError(`--sample is at most ${MAX_SAMPLE} (every note goes into one grouping call), got ${sample}`, { reason: "invalid_argument" });
  const maxCategories = positiveInt(c.flags["max-categories"], "max-categories") ?? MAX_PROPOSED;
  if (maxCategories > MAX_PROPOSED) throw new UsageError(`--max-categories is at most ${MAX_PROPOSED}, got ${maxCategories}`, { reason: "invalid_argument" });
  const now = deps.now ?? Date.now;
  const { provider: base, keyless } = pickProvider(c, deps, plan.dryRun, OFFLINE);
  return withContext(c, async (ctx) => {
    await autoIngest(ctx, readIngest(c));
    const what = plan.grain === "session" ? "session" : "turn";
    if (notesFrom !== undefined && !hasScores(ctx.index)) throw new CliError(`the ${ctx.index.kind} store does not keep scores, so it has no notes to group`, { reason: "unsupported_store", next: ["Use the default SQLite store"] });
    // judge label stores categorical labels only, so under a name whose config is of another type the label run it would print stops: stop here, before any note is paid for.
    if (hasScores(ctx.index)) {
      const configs = await listScoreConfigs(ctx.index);
      const config = configs.find((x) => x.name === plan.name);
      if (config && config.dataType !== "categorical") {
        throw new CliError(
          `The score config ${plan.name} is ${config.dataType}: judge label stores the categories this finds as categorical labels, so it would refuse them under ${plan.name}. Run judge discover again under another name, such as ${freeName(plan.name, new Set(configs.map((x) => x.name)))}.`,
          { reason: "invalid_value", next: ["See the score configs and the names they take:", cliCommand(env, ["score", "configs"])], exitCode: 2 },
        );
      }
    }
    // With --notes every match is read, and --sample caps the notes instead.
    const every: ItemsPlan = { ...plan };
    delete every.sample;
    const { refs, matched } = notesFrom !== undefined ? await findItems(c, ctx, every, now) : await findItems(c, ctx, plan, now, sample);

    const q: DiscoverQuestion = { name: plan.name, maxCategories };
    if (plan.prompt) q.prompt = plan.prompt;
    if (notesFrom !== undefined) q.notes = notesFrom;
    const noteVersion = discoverVersion("note", q, base);
    const groupVersion = discoverVersion("group", q, base);
    const redactor = createRedactor({ redact: ctx.config.capture.redact, patterns: ctx.config.capture.redactPatterns, env });
    // The mock answers instantly and for free: its replies never go in the shared cache.
    const cache = base.name !== "mock" ? new FileJudgeCache(ctx.paths.judgeCache) : undefined;
    const prices = pricesFor(ctx.config.pricing);
    let spent = 0;
    const provider = metered(base, prices, (x) => (spent += x));
    const est = estimator(base, prices, NOTE_REPLY_TOKENS);
    const noteCost = (user: string) => est.cost(NOTE_SYSTEM.length + user.length);
    // The longest grouping prompt the sample can make: every item noted, each note at its longest.
    const groupChars = GROUP_SYSTEM.length + groupPrompt(q, [], redactor).length + refs.length * (MAX_NOTE + 8);
    const reserve = () => est.cost(groupChars, groupReplyTokens(refs.length));

    const entries: { item: LabelItem; note?: string }[] = [];
    // With --notes nothing is cached before the grouping call, so the steps don't promise it.
    const cachedNotes = notesFrom === undefined ? " (notes already written are cached and cost nothing)" : "";
    // Ctrl-C, between calls or during one. main() prints an interrupted command's error only when it names a next step.
    const canceled = () =>
      new CliError(notesFrom !== undefined ? "Canceled during the grouping call" : `Canceled after ${plural(entries.length, "note")}; notes already written are cached`, {
        reason: "canceled",
        exitCode: 130,
        next: [`Run the same command again to finish${cachedNotes}:`, cliCommand(env, c.argv ?? discoverArgs(c, plan, notesFrom, maxCategories))],
      });
    const call = async (req: ChatRequest, failed: string): Promise<ChatResponse> => {
      if (c.signal) req.signal = c.signal;
      return provider.complete(req).catch((e: unknown) => {
        if (c.signal?.aborted) throw canceled();
        throw new CliError(`${failed}: ${e instanceof Error ? e.message : String(e)}`, {
          reason: "judge_error",
          next: [`Check --provider, --model and the API key, then run again${cachedNotes}:`, "coding.sh judge discover --help"],
        });
      });
    };

    let cached = 0;
    let called = 0;
    let estimated = 0;
    let left = 0;
    // What the notes left out would cost, as estimated when they didn't fit.
    let leftUsd = 0;
    let stopped = false;
    /** With --notes: every note found on the matched items, before --sample. */
    let notesFound = 0;
    /** With --notes: the matched items a person scored under its name (readNotes). */
    let scored: ReadonlySet<string> = new Set();
    // One session's events are read once, for all its turns.
    let eventsOf: { id: string; events: AgentEvent[] } | undefined;
    if (notesFrom !== undefined) {
      const people = await readNotes(ctx.index, notesFrom, refs, plan.grain, redactor);
      const { rows } = people;
      if (!rows.length) throw await noNotes(c, ctx.index, plan, notesFrom, matched, people.elsewhere);
      notesFound = rows.length;
      scored = people.scored;
      // An item with several notes is read once.
      const read = new Map<string, LabelItem>();
      for (const row of sampleItems(rows, sample, plan.seed)) {
        if (eventsOf?.id !== row.ref.session.id) eventsOf = { id: row.ref.session.id, events: await ctx.index.listEvents(row.ref.session.id) };
        let item = read.get(row.ref.targetId);
        if (!item) read.set(row.ref.targetId, (item = itemOf(row.ref, eventsOf.events)));
        entries.push({ item, note: row.note });
      }
    } else {
      for (const ref of refs) {
        if (c.signal?.aborted) break;
        if (eventsOf?.id !== ref.session.id) eventsOf = { id: ref.session.id, events: await ctx.index.listEvents(ref.session.id) };
        const item = itemOf(ref, eventsOf.events);
        const user = notePrompt(q, item, redactor);
        const hash = inputHash(NOTE_SYSTEM, user);
        const hit = cache ? await cache.get(noteVersion, hash) : undefined;
        let note: string | undefined;
        if (hit) {
          note = parseNote(hit.raw);
          cached++;
        } else if (plan.dryRun) {
          estimated += noteCost(user);
          called++;
          continue;
        } else if (stopped || spent + noteCost(user) + reserve() > plan.maxUsd!) {
          stopped = true;
          left++;
          leftUsd += noteCost(user);
          continue;
        } else {
          const res = await call({ system: NOTE_SYSTEM, user, jsonSchema: NOTE_SCHEMA }, `the note model failed after ${plural(entries.length, "note")}`);
          called++;
          est.seen(NOTE_SYSTEM.length + user.length, res);
          note = parseNote(res.text);
          if (cache) {
            const v: CachedVerdict = { score: note ? 1 : 0, pass: note !== undefined, confidence: 0, reason: note ?? "the reply had no note", model: res.model || base.model, raw: res.text, ts: now() };
            if (note === undefined) v.abstained = true;
            await cache.set(noteVersion, hash, v);
          }
        }
        entries.push(note !== undefined ? { item, note } : { item });
      }
    }
    if (c.signal?.aborted) throw canceled();

    const written = entries.filter((e): e is { item: LabelItem; note: string } => e.note !== undefined);
    const abstained = entries.length - written.length;
    const groupUser = written.length ? groupPrompt(q, written.map((e) => e.note), redactor) : undefined;
    const groupHash = groupUser !== undefined ? inputHash(GROUP_SYSTEM, groupUser) : undefined;
    // The items noted, once each (with --notes an item can carry several notes).
    const noted = notesFrom !== undefined ? [...new Map(entries.map((e) => [e.item.targetId, e])).values()] : entries;
    const items = notesFrom !== undefined ? noted.length : refs.length;
    const sampleNote =
      notesFrom !== undefined ? (written.length < notesFound ? ` (a seeded sample of ${notesFound} notes, seed ${plan.seed})` : "") : items < matched ? ` (a seeded sample of ${matched}, seed ${plan.seed})` : "";
    const notedBy = notesFrom !== undefined ? ` people wrote as ${notesFrom} on ${plural(items, what)}, for` : " on";

    if (plan.dryRun) {
      // With every note cached, the grouping prompt is known and may be cached too; otherwise it is priced at its longest.
      const groupCached = called === 0 && (groupHash === undefined || (cache !== undefined && (await cache.get(groupVersion, groupHash)) !== undefined));
      const groupUsd = groupCached ? 0 : called === 0 && groupUser !== undefined ? est.cost(GROUP_SYSTEM.length + groupUser.length, groupReplyTokens(written.length)) : reserve();
      estimated += groupUsd;
      const groupCalls = groupCached ? 0 : 1;
      if (out.json) {
        out.data({
          dryRun: true,
          name: plan.name,
          grain: plan.grain,
          ...(notesFrom !== undefined ? { notesFrom, notesFound, notesGrouped: written.length } : { noteVersion }),
          groupVersion,
          provider: base.name,
          model: base.model,
          keyless,
          matched,
          items,
          seed: plan.seed,
          cached,
          calls: called + groupCalls,
          estimatedUsd: estimated,
        });
      } else if (notesFrom !== undefined) {
        out.print(`${plural(written.length, "note")}${notedBy} ${plan.name}${sampleNote}, to group: ${groupCalls ? `1 grouping call to ${base.model}` : "the grouping is cached"}, estimated ${usd(estimated)}`);
        out.note(`The estimate counts four characters a token and ${groupReplyTokens(written.length)} reply tokens for the grouping${keyless ? `; no API key is set, so it prices ${base.model}` : ""}.`);
      } else {
        out.print(`${plural(items, what)} to note for ${plan.name}${sampleNote}: ${cached} cached, ${plural(called, "note call")} and ${plural(groupCalls, "grouping call")} to ${base.model}, estimated ${usd(estimated)}`);
        out.note(`The estimate counts four characters a token, ${NOTE_REPLY_TOKENS} reply tokens a note and ${groupReplyTokens(items)} for the grouping${keyless ? `; no API key is set, so it prices ${base.model}` : ""}.`);
      }
      return 0;
    }

    let groups: ParsedGroups | undefined;
    let groupStopped = false;
    /** The grouping call's estimate, when --max-usd held it back. */
    let groupLeftUsd = 0;
    if (groupUser !== undefined && groupHash !== undefined) {
      const hit = cache ? await cache.get(groupVersion, groupHash) : undefined;
      groups = hit ? parseGroups(hit.raw, written.length, maxCategories) : undefined;
      const groupUsd = est.cost(GROUP_SYSTEM.length + groupUser.length, groupReplyTokens(written.length));
      if (groups) cached++;
      else if (spent + groupUsd > plan.maxUsd!) {
        groupStopped = stopped = true;
        groupLeftUsd = groupUsd;
      } else {
        const res = await call({ system: GROUP_SYSTEM, user: groupUser, jsonSchema: GROUP_SCHEMA }, `the grouping call failed after ${plural(written.length, "note")}`);
        called++;
        groups = parseGroups(res.text, written.length, maxCategories);
        if (!groups) {
          throw new CliError("the grouping reply had no list of categories", {
            reason: "judge_error",
            next: [notesFrom !== undefined ? "Run again, or try another --model:" : "Run again: the notes are cached, so only the grouping call is made again", "coding.sh judge discover --help"],
          });
        }
        if (cache) await cache.set(groupVersion, groupHash, { score: 1, pass: true, confidence: 0, model: res.model || base.model, raw: res.text, ts: now() });
      }
    }
    // A run --max-usd stopped: the command that finishes it, the user's own with the cap raised by what
    // the rest should cost. With notes left out, that is those notes and a grouping call over every note,
    // estimated at its longest as the notes hold it back (a grouping call this run made grouped fewer, so
    // the rerun makes another); else the grouping call held back. Notes already written are cached.
    let rest: { items: number; estimatedUsd: number; maxUsd: number; command: string } | undefined;
    if (stopped) {
      const estimatedUsd = left ? leftUsd + reserve() : groupLeftUsd;
      const cap = Math.ceil((plan.maxUsd! + estimatedUsd) * 100) / 100;
      rest = { items: left, estimatedUsd, maxUsd: cap, command: rerunWith(c, discoverArgs(c, plan, notesFrom, maxCategories), "max-usd", cap.toFixed(2)) };
    }

    const categories: DiscoveredCategory[] = [];
    // Each example is named by its session's shortest ref among every stored id, which `show` opens.
    let ref: (id: string) => string = (id) => id;
    if (groups) {
      ref = await shortener(ctx.index);
      const category = (name: string, definition: string, notes: readonly number[]): DiscoveredCategory => {
        // An item named once, though it may carry more than one of the notes (--notes).
        const examples = new Map<string, CategoryExample>();
        for (const i of notes) {
          if (examples.size === EXAMPLES) break;
          const item = written[i]!.item;
          if (examples.has(item.targetId)) continue;
          const e = exampleOf(item);
          const turn = e.turn !== undefined ? ["--turn", String(e.turn)] : [];
          examples.set(item.targetId, { ...e, command: cliCommand(env, ["show", ref(e.sessionId), ...turn]) });
        }
        return { name, definition: redactor.string(definition), count: notes.length, examples: [...examples.values()] };
      };
      for (const g of groups.categories) categories.push(category(g.name, g.definition, g.notes));
      // other is always offered: the label run covers every match, not only this sample.
      categories.push(category(OTHER, OTHER_DEFINITION, groups.other));
    }
    const categoryOf = new Map<number, string>();
    for (const g of groups?.categories ?? []) for (const i of g.notes) categoryOf.set(i, g.name);
    // judge label needs two categories: one found and other.
    const names = categories.length >= 2 ? categories.map((x) => x.name) : [];
    const next: string[] = [];
    // What judge label would spend on every match with `cats`: each noted item's label call priced as
    // judge label prices it (with the input ratio the note replies showed), the mean scaled to all matches.
    const labelCost = (cats: string[]): number => {
      const lq: LabelQuestion = { name: plan.name, categories: cats };
      if (plan.prompt) lq.prompt = plan.prompt;
      const priced = noted.map((e) => est.cost(LABEL_SYSTEM.length + labelPrompt(lq, e.item, redactor).length, REPLY_TOKENS));
      return (priced.reduce((a, b) => a + b, 0) / priced.length) * matched;
    };
    const labelCommand = (cats: readonly string[], estimate: number): string => {
      const args = ["judge", "label", plan.name, "--where", plan.where, "--categories", cats.join(",")];
      if (plan.grain === "turn") args.push("--grain", "turn");
      if (plan.prompt) args.push("--prompt", plan.prompt);
      const flag = str(c.flags.provider);
      if (flag) args.push("--provider", flag);
      const model = str(c.flags.model);
      if (model) args.push("--model", model);
      args.push("--max-usd", String(labelCap(estimate)));
      return cliCommand(env, args);
    };
    let labelUsd: number | undefined;
    let ways: LabelWays | undefined;
    /** How many categories the score config would need for the found ones, when that passes MAX_CATEGORIES: that label run is left out. */
    let full: number | undefined;
    /** The one way to label when the found categories fit the score config, or there is none. */
    let one: LabelWay | undefined;
    /** A categorical score config of the label's name exists. */
    let configured = false;
    // People have read the items they noted, so those are the first check of the categories: a review queue
    // of them comes before judge label, and judge agreement after it. Not when people labelled one already.
    const queue = notesFrom !== undefined && names.length ? await notedQueue(ctx.index, plan, notesFrom, scored) : undefined;
    const turn = plan.grain === "turn" ? ["--grain", "turn"] : [];
    const queueSteps: string[] = [];
    if (queue) {
      const create = ["review", "create", queue.name, ...turn, "--where", queue.where, "--config", plan.name];
      if (queue.noted > NOTED_SAMPLE) create.push("--sample", String(NOTED_SAMPLE));
      queueSteps.push(cliCommand(env, create), cliCommand(env, ["review", "next", queue.name]));
    }
    const compareStep = queue ? [cliCommand(env, ["judge", "agreement", plan.name, ...turn])] : [];
    if (names.length) {
      labelUsd = labelCost(names);
      // judge label stores only what a categorical score config of the name allows: its categories and abstained.
      const config = hasScores(ctx.index) ? (await listScoreConfigs(ctx.index)).find((x) => x.name === plan.name && x.dataType === "categorical") : undefined;
      const have = config?.categories ?? [];
      configured = config !== undefined;
      // Labelling with `cats`: first the score config command that adds what the config lacks, keeping every category it has,
      // then the review queue of the noted items, then judge label. A number instead when the config can't take them: how many
      // categories it would need.
      const steps = (cats: string[], estimate: number): LabelWay | number => {
        const run = config ? labelCategories(env, config, cats) : undefined;
        if (run?.over !== undefined) return run.over;
        // The queue's items are scored under a config of the name, so a run with none makes it first.
        const first = run?.first ?? (queue && !config ? cliCommand(env, ["score", "config", plan.name, "--type", "categorical", "--categories", [...cats, ABSTAINED].join(",")]) : undefined);
        const commands = first ? [first] : [];
        commands.push(...queueSteps, labelCommand(cats, estimate));
        return { commands, usd: estimate, config: first !== undefined };
      };
      if (!config || names.every((x) => have.includes(x))) {
        const way = steps(names, labelUsd);
        if (typeof way === "number") full = way;
        else {
          one = way;
          next.push(...way.commands, ...compareStep);
        }
      } else {
        // Two ways: label with the config's categories, or widen the config to the found ones and move people's labels to them.
        const kept = have.filter((x) => x !== ABSTAINED);
        // People's labels in the config's categories the found ones leave out.
        const old = new Map(kept.filter((x) => !names.includes(x)).map((x) => [x, 0]));
        if (old.size) {
          for (const s of await listScores(ctx.index, { name: plan.name, source: "human" })) {
            const n = s.dataType === "categorical" && typeof s.value === "string" ? old.get(s.value) : undefined;
            if (n !== undefined) old.set(s.value as string, n + 1);
          }
        }
        const moved = [...old].filter(([, n]) => n > 0).map(([x]) => x);
        ways = { config, lacks: [...names, ABSTAINED].filter((x) => !have.includes(x)), moved, people: moved.reduce((n, x) => n + old.get(x)!, 0) };
        const adopt = steps(names, labelUsd);
        // A config full to MAX_CATEGORIES can't take the found ones: no step is printed that would stop, only how many it would need.
        if (typeof adopt === "number") full = adopt;
        else {
          // Which new category each old one maps to is the person's choice: <CATEGORY> stands in for it.
          if (moved.length) adopt.commands.push(cliCommand(env, ["score", "recode", plan.name, "--map", moved.map((x) => `${x}=<CATEGORY>`).join(","), "--dry-run"]));
          adopt.commands.push(...compareStep);
          ways.adopt = adopt;
        }
        // judge label needs two categories.
        if (kept.length >= 2) {
          const keep = steps(kept, labelCost(kept));
          if (typeof keep !== "number") {
            keep.commands.push(...compareStep);
            ways.keep = keep;
          }
        }
        next.push(...(ways.keep?.commands ?? []), ...(ways.adopt?.commands ?? []));
      }
    }

    if (out.json) {
      let w = 0;
      const notes = entries.map((e) => {
        const row: DiscoverExample & { note?: string; category: string } = { ...exampleOf(e.item), category: ABSTAINED };
        if (e.note !== undefined) {
          row.note = redactor.string(e.note);
          row.category = groups ? (categoryOf.get(w) ?? OTHER) : OTHER;
          w++;
        }
        return row;
      });
      const data: Record<string, unknown> = {
        name: plan.name,
        grain: plan.grain,
        where: plan.where,
        ...(notesFrom !== undefined ? { notesFrom, notesFound } : { noteVersion }),
        groupVersion,
        provider: base.name,
        model: base.model,
        matched,
        items,
        seed: plan.seed,
        notes,
        abstained,
        cached,
        calls: called,
        spentUsd: spent,
        maxUsd: plan.maxUsd,
        stopped,
        left,
        rest,
        overCap: groups?.overCap ?? 0,
        categories,
        next: rest ? [rest.command, ...next] : next,
      };
      // The steps hold the review queue of the noted items only when a label way is printed.
      if (queue && next.length) data.noted = queue.noted;
      if (labelUsd !== undefined) data.labelEstimatedUsd = labelUsd;
      if (ways?.keep || ways?.adopt) {
        const choices: Record<string, string[]> = {};
        if (ways.keep) choices.keep = ways.keep.commands;
        if (ways.adopt) choices.adopt = ways.adopt.commands;
        data.choices = choices;
      }
      if (full !== undefined) data.configFull = { needs: full, max: MAX_CATEGORIES };
      out.data(data);
      return stopped ? 1 : 0;
    }

    out.print(`${plural(Math.max(0, categories.length - 1), "category", "categories")} from ${plural(written.length, "note")}${notedBy} ${plan.name}${sampleNote}: ${plural(called, "model call")}, ${cached} cached, ${usd(spent)} of ${usd(plan.maxUsd)}`);
    if (categories.length) {
      const width = Math.max(...categories.map((x) => x.name.length));
      const countWidth = Math.max(...categories.map((x) => String(x.count).length));
      const indent = " ".repeat(2 + width + 2 + countWidth + 2);
      for (const x of categories) {
        out.print(`  ${x.name.padEnd(width)}  ${String(x.count).padStart(countWidth)}  ${x.definition}`);
        if (x.examples.length) out.print(`${indent}e.g. ${x.examples.map((e) => shownExample(e, ref)).join(", ")}`);
      }
      // Reading an example checks that a category means what its definition says, before labelling with it.
      const read = categories.find((x) => x.examples.length);
      if (read) {
        out.print("");
        out.print(`Read an example of ${read.name}:`);
        out.print(`  ${read.examples[0]!.command}`);
      }
    }
    if (rest) {
      const leftOut = `${plural(left, what)} ${left === 1 ? "was" : "were"} left out`;
      const held = groupStopped ? `the grouping call would pass it${left ? `, and ${leftOut}` : ""}` : `the next note and the grouping call would pass it, so ${leftOut}`;
      const cachedNote = notesFrom !== undefined ? "" : left ? " Notes already written are cached." : " The notes are cached.";
      out.warn(`Stopped at --max-usd ${usd(plan.maxUsd)}: ${held} (about ${usd(rest.estimatedUsd)} more).${cachedNote}`);
    }
    if (abstained) out.note(`${plural(abstained, what)} got no note: the model's reply had none, so ${abstained === 1 ? "it is" : "they are"} left out of the grouping.`);
    if (groups?.overCap) out.note(`The model proposed ${plural(groups.overCap, "category", "categories")} past --max-categories ${maxCategories}; their ${notesFrom !== undefined ? "note" : what}s count as ${OTHER}.`);
    if (groups && !names.length) out.warn(`The grouping found no category, so every note counts as ${OTHER}. ${notesFrom !== undefined ? "Write more notes" : "Try a larger --sample"} or a narrower --where.`);
    else if (!groups && !groupStopped && !stopped) out.warn(`No ${what} got a note, so there was nothing to group.`);
    if (rest) out.next("Finish the run", rest.command);
    if (labelUsd !== undefined) {
      const all = matched === 1 ? `the ${what}` : `all ${plural(matched, what)}`;
      // A config that lacks abstained, the value an answer off the list gets, has it added first.
      const firstAbstained = `first add ${ABSTAINED}, the value an answer off the list gets, to the score config ${plan.name}`;
      // A config can't grow past MAX_CATEGORIES: no step is printed that would, only what to do instead.
      const needs = (n: number) => `the config would need ${n} categories, and a config allows ${MAX_CATEGORIES}`;
      const instead = "Label under another name, or take categories out of the config first.";
      // The review queue of the noted items: a person labels them first.
      const noted = queue ? `${queue.noted > NOTED_SAMPLE ? `${NOTED_SAMPLE} of the` : "the"} ${plural(queue.noted, what)} people scored with ${notesFrom}` : "";
      out.print("");
      if (!ways) {
        if (full !== undefined) out.print(`Labelling ${all} the query matches with these categories needs ${ABSTAINED}, the value an answer off the list gets, in the score config ${plan.name} too: ${needs(full)}. ${instead}`);
        else if (one) {
          if (!queue) out.print(`Label ${all} the query matches with these categories, estimated ${usd(labelUsd)} (add --dry-run to check the cost first)${one.config ? `; ${firstAbstained}` : ""}:`);
          else {
            const parts: string[] = [];
            // Without a score config of the name, the first step makes one: the queue's items are scored under it.
            if (one.config) parts.push(configured ? `add ${ABSTAINED}, the value an answer off the list gets, to the score config ${plan.name}` : `make the score config ${plan.name} with these categories and ${ABSTAINED}, the value an answer off the list gets`);
            parts.push(`label ${noted} by hand${one.config && !configured ? "" : " with these categories"}, since they have read them`);
            parts.push(`label ${all} the query matches with a model, estimated ${usd(labelUsd)} (add --dry-run to check the cost first)`, "compare the two");
            const text = parts.join("; then ");
            out.print(`${text[0]!.toUpperCase()}${text.slice(1)}:`);
          }
          for (const cmd of next) out.print(`  ${cmd}`);
        }
      } else {
        const count = (ways.keep ? 1 : 0) + (ways.adopt ? 1 : 0);
        const how = count ? ` Label ${all} the query matches ${count === 2 ? "one of two ways" : "this way"} (add --dry-run to check the cost first).` : "";
        const byHand = count && queue ? ` ${count === 2 ? "Either way, label" : "Label"} ${noted} by hand before the model does, since they have read them; the last step compares the two.` : "";
        out.print(`The score config ${plan.name} allows ${wordList(ways.config.categories ?? [], "and")}, not ${wordList(ways.lacks, "or")}.${how}${byHand}`);
        if (ways.keep) {
          out.print(`Keep its categories, estimated ${usd(ways.keep.usd)}${ways.keep.config ? `; ${firstAbstained}` : ""}:`);
          for (const cmd of ways.keep.commands) out.print(`  ${cmd}`);
        }
        if (ways.adopt) {
          const then = ways.people
            ? `label with them, then move the ${plural(ways.people, "label")} from people in ${wordList(ways.moved, "and")}, with one of ${wordList(names, "or")} for each <CATEGORY>`
            : "then label with them";
          out.print(`${ways.keep ? "Or adopt" : "Adopt"} the new ones, estimated ${usd(ways.adopt.usd)}: add them to the config, which keeps every category it has, ${then}:`);
          for (const cmd of ways.adopt.commands) out.print(`  ${cmd}`);
        } else if (full !== undefined) {
          out.print(`The new ones don't fit: ${needs(full)}.${ways.keep ? "" : ` ${instead}`}`);
        }
      }
      if (next.length) out.note(`The estimate prices each noted ${what}'s label call and scales the mean to all ${matched}; --max-usd is twice it, rounded up to a cent.`);
      if (!ways || ways.adopt) out.note(`To give the label model each category's definition too, save this run with --json (a rerun is cached) and pass the file as --categories-file in place of --categories${ways ? " when you adopt the new ones" : ""}.`);
    }
    return stopped ? 1 : 0;
  });
}
