// coding.sh judge label <name> --where <QUERY> --categories a,b,c: one categorical
// score named <name> on each session the query matches, or on each turn of those
// sessions with --grain turn, picked by a model from the categories
// (src/judge/label.ts). The score's target is the session, or the turn's opening
// user.message event, so it joins `sessions.id` or `turns.prompt_event_id` in
// `coding.sh sql`. An answer off the list is stored as "abstained".
//
// Spend: --max-usd caps it (required unless --dry-run). Before each model call the
// call's cost is estimated, and the run stops when it would pass the cap.
// Verdicts are cached by label version and input hash, so a rerun on the same
// text costs nothing and changed text is labelled again. This command and judge
// discover (judge-discover.ts, which shares the flags, the provider choice and the
// items below) are the only places labelling calls a model; the hook never does.
//
// --categories-file reads the categories with a one-line definition each, as
// judge discover --json prints them; the definitions go in the prompt.
//
// --escalate-to <MODEL> makes it a cascade: the first model labels every item, and
// each label it is unsure of goes on to the stronger model, whose label replaces it.
// Unsure means abstained, or (with --escalate-below above 0, the default 0.8) a
// confidence under the threshold or none at all; both models are asked for one. The
// stored score's judge version is the version of the model that gave the label.
// --max-usd caps all passes together. --agreement-sample <N> also sends a seeded N of
// the items to the stronger model, confident or not, and reports how often the two agree. It
// names each item they disagree on by its session's short ref (and turn number at --grain
// turn), and a next step opens the first with `show` (`show --turn` for a turn).
//
// --examples <N> shows the model N items people already labelled under the name (anywhere in
// the store, at the run's grain), picked evenly across the categories with --seed, each with
// the person's label and comment. Those items are left out of the run, before --sample picks:
// judge agreement compares the newest run's labels only, so it never scores the judge on an
// item it was shown with its answer. In a cascade both models see the same examples.
//
// Every label a run gives is stored with the run's start time, unchanged ones too: judge
// agreement counts the newest run's labels only, and a cascade's two versions as one run.
//
// After a run it counts the items in scope (the sessions or turns --where matches, before
// --sample) whose judge label has another version than this run's, and prints the command
// that labels them again: this one without --sample.
import { resolve } from "node:path";
import type { Context } from "../../core/context.ts";
import { createRedactor } from "../../core/redact.ts";
import { pricesFor } from "../../core/pricing.ts";
import { localDate } from "../../core/outline.ts";
import { isEmptySession } from "../../core/sessions.ts";
import { printedRefs } from "../../core/session-ref.ts";
import { readTextFile } from "../../core/text-file.ts";
import type { AgentEvent, Score, Session, SessionFilter } from "../../core/types.ts";
import { turnEvents } from "../../datasets/dataset.ts";
import { providerFromSpec, type LlmProviderSpec } from "../../graders/index.ts";
import { mockProvider } from "../../graders/mock.ts";
import { peopleLabels } from "../../judge/agreement.ts";
import { FileJudgeCache, type CachedVerdict } from "../../judge/cache.ts";
import {
  ABSTAINED,
  exampleBlock,
  examplesSystem,
  inputHash,
  isUnsure,
  LABEL_CONFIDENCE_SYSTEM,
  LABEL_SYSTEM,
  labelPrompt,
  labelSchema,
  labelVersion,
  parseLabel,
  pickExamples,
  REPLY_TOKENS,
  sampleItems,
  sessionEndState,
  turnEndState,
  type Examples,
  type LabelExample,
  type LabelItem,
  type LabelQuestion,
  type ParsedLabel,
} from "../../judge/label.ts";
import { estimator, KEY_ENV, metered, providerKind, type CallEstimator } from "../../judge/meter.ts";
import type { ChatProvider, ChatRequest } from "../../judge/providers.ts";
import { findSessions } from "../../query/run.ts";
import { runSql, SqlFailed, SqlTimeout } from "../../query/sql.ts";
import { resolveWhereRefs } from "../../query/refs.ts";
import { andQuery, parseWhere, printWhere, scopesSubagents, scoreClauseText, splitTurnTerms, turnPicks, type Node } from "../../query/where.ts";
import { categoriesCommand } from "../../scores/cli.ts";
import { labelledTurns } from "../../scores/review.ts";
import { addScore, hasScores, listScoreConfigs, listScores, NAME_RE } from "../../scores/scores.ts";
import { wilson } from "../../stats/interval.ts";
import { fileUrlPath, parseStoreUrl } from "../../store/factory.ts";
import { positiveInt, UsageError } from "../args.ts";
import { autoIngest, list, num, queryCliError, readIngest, str, withContext } from "../common.ts";
import { cliCommand, envLine, envRef, rerunWith } from "../next-steps.ts";
import { checkCommands, checkQueue, checkSampleSize, openQueue, type CheckPlan } from "./judge-agreement.ts";
import { CliError, plural, usd } from "../output.ts";
import type { CommandContext } from "../types.ts";

/** Providers --provider takes: the API-key ones the meter prices, and the offline mock. */
export const LABEL_PROVIDERS = ["anthropic", "openai", "gateway", "gemini", "mock"] as const;
/** Score configs allow 100 categories; one is kept for "abstained". */
const MAX_CATEGORIES = 99;
const MAX_CATEGORY = 200;
const MAX_PROMPT = 2000;
/** Longest category definition --categories-file takes, and the largest file. */
const MAX_DEFINITION = 500;
const MAX_CATEGORIES_FILE = 256 * 1024;
/** Sessions per turns-view query. */
const TURN_QUERY_CHUNK = 200;
/** --escalate-below's default: a first-pass confidence under it sends the label on. */
export const DEFAULT_ESCALATE_BELOW = 0.8;
/** The share of the first-pass labels not yet cached that a dry run assumes go on to the stronger model. */
export const ASSUMED_ESCALATION_SHARE = 0.25;
/** Disagreements the text report lists. */
const SHOWN_DISAGREEMENTS = 5;
/** The most --examples takes: each one goes in every call. */
export const MAX_EXAMPLES = 20;

export interface LabelDeps {
  /** The model to call instead of the one --provider and --model pick (tests). */
  provider?: ChatProvider;
  /** The model to call instead of --escalate-to (tests). A test that passes `provider` and --escalate-to passes this too. */
  escalate?: ChatProvider;
  now?: () => number;
}

/** The flags judge label and judge discover share. */
export interface ItemsPlan {
  name: string;
  grain: "session" | "turn";
  where: string;
  prompt?: string;
  sample?: number;
  seed: number;
  maxUsd?: number;
  dryRun: boolean;
}

interface Plan extends ItemsPlan {
  categories: string[];
  definitions?: Record<string, string>;
  /** --escalate-to: the stronger model the unsure labels go on to. */
  escalateTo?: string;
  /** --escalate-below: a first-pass confidence under it is unsure. 0 asks for none, so only abstained labels go on. */
  escalateBelow: number;
  /** --agreement-sample: how many items both models label, whatever the confidence. */
  agreementSample?: number;
  /** --examples: how many items people labelled the model sees with each item. */
  examples?: number;
}

/** The flags judge label and judge discover share, checked before the store opens. */
export function readItemsPlan(c: CommandContext): ItemsPlan {
  const name = c.positionals[0];
  if (!name) throw new UsageError("Missing <name>: the score name the labels are stored under", { reason: "missing_argument" });
  if (!NAME_RE.test(name)) throw new UsageError(`<name> must be 1-100 letters, digits, or . _ : / - characters, got ${JSON.stringify(name)}`, { reason: "invalid_argument" });
  const where = str(c.flags.where)?.trim();
  if (!where) throw new UsageError(`Missing --where <QUERY>: the sessions to ${c.action === "discover" ? "sample" : "label"}, e.g. --where 'agent:codex since:7d'`, { reason: "missing_argument" });
  const grain = str(c.flags.grain) ?? "session";
  if (grain !== "session" && grain !== "turn") throw new UsageError(`--grain must be session or turn, got ${JSON.stringify(grain)}`, { reason: "invalid_argument" });
  const prompt = str(c.flags.prompt)?.trim();
  if (prompt !== undefined && prompt.length > MAX_PROMPT) throw new UsageError(`--prompt is at most ${MAX_PROMPT} characters, got ${prompt.length}`, { reason: "invalid_argument" });
  const sample = positiveInt(c.flags.sample, "sample");
  const seed = num(c.flags.seed) ?? 0;
  if (!(Number.isSafeInteger(seed) && seed >= 0)) throw new UsageError(`--seed must be a non-negative integer, got ${JSON.stringify(c.flags.seed)}`, { reason: "invalid_argument" });
  const dryRun = c.flags["dry-run"] === true;
  const maxUsd = num(c.flags["max-usd"]);
  if (maxUsd !== undefined && !(Number.isFinite(maxUsd) && maxUsd > 0)) throw new UsageError(`--max-usd must be a number of dollars above 0, got ${JSON.stringify(c.flags["max-usd"])}`, { reason: "invalid_argument" });
  if (maxUsd === undefined && !dryRun) throw new UsageError("Missing --max-usd <USD>: the most the model calls may cost. See the count and the estimate first with --dry-run", { reason: "missing_argument" });
  const plan: ItemsPlan = { name, grain, where, seed, dryRun };
  if (prompt) plan.prompt = prompt;
  if (sample !== undefined) plan.sample = sample;
  if (maxUsd !== undefined) plan.maxUsd = maxUsd;
  return plan;
}

/** The flags of judge label, checked before the store opens. */
async function readPlan(c: CommandContext): Promise<Plan> {
  const items = readItemsPlan(c);
  const file = str(c.flags["categories-file"]);
  if (file !== undefined && c.flags.categories !== undefined) throw new UsageError("Pass --categories or --categories-file, not both", { reason: "invalid_argument" });
  const read = file !== undefined ? await readCategoriesFile(resolve(c.cwd, file), file) : { categories: list(c.flags.categories), definitions: {} };
  const flag = file !== undefined ? "--categories-file" : "--categories";
  const categories = read.categories.map((s) => s.trim()).filter((s) => s !== "");
  // A category listed twice, or in two cases (A and a): the model can't tell them apart.
  const seen = new Map<string, string>();
  for (const x of categories) {
    const first = seen.get(x.toLowerCase());
    if (first === undefined) seen.set(x.toLowerCase(), x);
    else if (first === x) throw new UsageError(`${flag} lists ${JSON.stringify(x)} twice: list each category once`, { reason: "invalid_argument" });
    else throw new UsageError(`${flag} lists ${JSON.stringify(first)} and ${JSON.stringify(x)}, which differ only in case: the model can't tell them apart, so keep one`, { reason: "invalid_argument" });
  }
  if (categories.length < 2) throw new UsageError(`${flag} needs at least two categories, e.g. --categories bug,feature,question`, { reason: "missing_argument" });
  if (categories.length > MAX_CATEGORIES) throw new UsageError(`${flag} takes at most ${MAX_CATEGORIES} categories, got ${categories.length}`, { reason: "invalid_argument" });
  const long = categories.find((x) => x.length > MAX_CATEGORY);
  if (long) throw new UsageError(`each category is at most ${MAX_CATEGORY} characters; ${JSON.stringify(long.slice(0, 40))}... is ${long.length}`, { reason: "invalid_argument" });
  if (categories.includes(ABSTAINED)) throw new UsageError(`"${ABSTAINED}" can't be a category: it is the value an answer off the list gets`, { reason: "invalid_argument" });
  const escalateTo = str(c.flags["escalate-to"])?.trim();
  if (escalateTo === "") throw new UsageError("--escalate-to needs a model name: the stronger model unsure labels go on to", { reason: "invalid_argument" });
  const below = num(c.flags["escalate-below"]);
  const agreementSample = positiveInt(c.flags["agreement-sample"], "agreement-sample");
  if (escalateTo === undefined && (below !== undefined || agreementSample !== undefined)) {
    throw new UsageError(`${below !== undefined ? "--escalate-below" : "--agreement-sample"} needs --escalate-to <MODEL>: the stronger model unsure labels go on to`, { reason: "missing_argument" });
  }
  if (below !== undefined && !(below >= 0 && below <= 1)) throw new UsageError(`--escalate-below must be a confidence from 0 to 1, got ${JSON.stringify(c.flags["escalate-below"])}`, { reason: "invalid_argument" });
  const examples = positiveInt(c.flags.examples, "examples");
  if (examples !== undefined && examples > MAX_EXAMPLES) throw new UsageError(`--examples is at most ${MAX_EXAMPLES}, got ${examples}: each example goes in every call`, { reason: "invalid_argument" });
  const plan: Plan = { ...items, categories, escalateBelow: below ?? DEFAULT_ESCALATE_BELOW };
  if (Object.keys(read.definitions).length) plan.definitions = read.definitions;
  if (escalateTo !== undefined) plan.escalateTo = escalateTo;
  if (agreementSample !== undefined) plan.agreementSample = agreementSample;
  if (examples !== undefined) plan.examples = examples;
  return plan;
}

/**
 * The categories in a --categories-file, with their definitions: the --json output of judge
 * discover, or a JSON list of names or of {"name", "definition"} objects.
 */
async function readCategoriesFile(path: string, shown: string): Promise<{ categories: string[]; definitions: Record<string, string> }> {
  const bad = (why: string) => new UsageError(`--categories-file ${shown}: ${why}`, { reason: "invalid_argument" });
  let text: string;
  try {
    text = await readTextFile(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // No such file: say how to make one.
    const make = code === "ENOENT" ? `. Make one with judge discover <NAME> --where '<QUERY>' --json > ${shown}, or write a JSON list of names or of {"name", "definition"} objects` : "";
    throw bad(`can't read it (${code ?? String(e)})${make}`);
  }
  if (text.length > MAX_CATEGORIES_FILE) throw bad(`it is over ${MAX_CATEGORIES_FILE / 1024} KiB`);
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw bad(`not JSON (${(e as Error).message})`);
  }
  const items = Array.isArray(doc) ? doc : doc && typeof doc === "object" && Array.isArray((doc as { categories?: unknown }).categories) ? ((doc as { categories: unknown[] }).categories as unknown[]) : undefined;
  if (!items) throw bad(`it needs a JSON list of categories, or an object that has one as "categories" (the --json output of judge discover)`);
  const categories: string[] = [];
  const definitions: Record<string, string> = {};
  for (const x of items) {
    const o = x && typeof x === "object" ? (x as { name?: unknown; definition?: unknown }) : undefined;
    const name = typeof x === "string" ? x : typeof o?.name === "string" ? o.name : undefined;
    if (name === undefined) throw bad(`each category is a name, or an object with a "name"; got ${JSON.stringify(x)?.slice(0, 60)}`);
    categories.push(name);
    const def = typeof o?.definition === "string" ? o.definition.replace(/\s+/g, " ").trim() : "";
    if (def.length > MAX_DEFINITION) throw bad(`each definition is at most ${MAX_DEFINITION} characters; the one of ${JSON.stringify(name.slice(0, 40))} is ${def.length}`);
    if (def && !(name.trim() in definitions)) definitions[name.trim()] = def;
  }
  return { categories, definitions };
}

/**
 * The model to call: the one tests pass, else --provider (or the first provider with a key set)
 * and --model. `offline` is the hint the missing-key error ends with.
 */
export function pickProvider(c: CommandContext, deps: LabelDeps, dryRun: boolean, offline = "Or label offline with the mock provider (it answers the first category): --provider mock"): { provider: ChatProvider; keyless: boolean; kind: string } {
  if (deps.provider) return { provider: deps.provider, keyless: false, kind: deps.provider.name };
  const flag = str(c.flags.provider);
  const model = str(c.flags.model);
  const kind = providerKind(flag, c.env);
  if (!kind && !dryRun) {
    const keys = flag ? [KEY_ENV[flag]!] : Object.values(KEY_ENV);
    const cmd = `judge ${c.action ?? "label"}`;
    throw new CliError(flag ? `${cmd} calls ${flag} with your own key, and ${envRef(c.env, keys[0]!)} is not set` : `${cmd} calls a model with your own key, and none of ${keys.map((k) => envRef(c.env, k)).join(", ")} is set`, {
      reason: "missing_api_key",
      next: [envLine(c.env, keys[0]!, "..."), offline],
    });
  }
  // A dry run with no key prices the calls for the provider named, else Anthropic's default model.
  const named = kind ?? flag ?? "anthropic";
  const spec: LlmProviderSpec = {};
  for (const p of LABEL_PROVIDERS) if (p === named) spec.provider = p;
  if (model) spec.model = model;
  return { provider: providerFromSpec(spec, { env: c.env }), keyless: !kind, kind: named };
}

/**
 * The stronger model of a cascade: --escalate-to on the provider the first pass calls. The mock
 * stands in for it under the name given, so its labels get a judge version of their own.
 */
function escalationProvider(c: CommandContext, deps: LabelDeps, base: ChatProvider, kind: string, model: string): ChatProvider {
  if (deps.escalate) return deps.escalate;
  if (deps.provider) throw new Error("judge label: a test that passes deps.provider with --escalate-to passes deps.escalate too");
  if (base.name === "mock") return { ...mockProvider(), model };
  const spec: LlmProviderSpec = { model };
  for (const p of LABEL_PROVIDERS) if (p === kind) spec.provider = p;
  return providerFromSpec(spec, { env: c.env });
}

/** What one pass of a run did: the first model's labels, the escalations, or the agreement check. */
interface PassTally {
  calls: number;
  cached: number;
  spent: number;
  /** Dry run: the calls the pass is expected to make (a share of an item each when it is not known), and their cost. */
  expected: number;
  estimated: number;
}

const tally = (): PassTally => ({ calls: 0, cached: 0, spent: 0, expected: 0, estimated: 0 });

/** A fraction as a whole percent. */
const pct = (x: number) => `${Math.round(x * 100)}%`;

interface Labelled {
  target: string;
  targetId: string;
  sessionId: string;
  value: string;
  /** With --escalate-to: the model that gave the label, and whether it was the stronger one. */
  model?: string;
  escalated?: boolean;
}

interface Disagreement {
  target: string;
  targetId: string;
  sessionId: string;
  first: string;
  firstConfidence?: number;
  second: string;
  /** At --grain turn: the turn's number in its session, as `show --turn` takes it. */
  turn?: number;
}

/**
 * Each turn's opening prompt event, per session, from the turns view of the SQLite index. Another
 * store is an unsupported_store error that names `cmd`.
 */
export async function turnPrompts(ctx: Context, sessions: readonly Session[], cmd: string): Promise<Map<string, { turn: number; promptId: string }[]>> {
  const { scheme, rest } = parseStoreUrl(ctx.config.store.index);
  if (scheme !== "sqlite" || rest === ":memory:") {
    throw new CliError(`--grain turn reads the turns view of the SQLite index; this store is ${scheme}`, { reason: "unsupported_store", next: ["Use whole sessions instead (leave out --grain turn):", `coding.sh ${cmd} --help`] });
  }
  const path = fileUrlPath(rest);
  const byId = new Map<string, { turn: number; promptId: string }[]>();
  for (let i = 0; i < sessions.length; i += TURN_QUERY_CHUNK) {
    const ids = sessions
      .slice(i, i + TURN_QUERY_CHUNK)
      .map((s) => `'${s.id.replaceAll("'", "''")}'`)
      .join(", ");
    let rows: unknown[][];
    try {
      ({ rows } = await runSql(path, `SELECT session_id, turn, prompt_event_id FROM turns WHERE session_id IN (${ids}) AND prompt_event_id IS NOT NULL ORDER BY session_id, turn`, { limit: 1_000_000, timeoutMs: 120_000 }));
    } catch (e) {
      if (e instanceof SqlTimeout) throw new CliError(`reading the turns took too long: ${e.message}`, { reason: "timeout", next: ["Label fewer sessions: narrow --where, or add --sample <N>"] });
      if (e instanceof SqlFailed) throw new CliError(`SQLite: ${e.message}`, { reason: "sql_error" });
      throw e;
    }
    for (const [sid, turn, promptId] of rows) {
      if (typeof sid !== "string" || typeof turn !== "number" || typeof promptId !== "string") continue;
      const turns = byId.get(sid) ?? [];
      turns.push({ turn, promptId });
      byId.set(sid, turns);
    }
  }
  return byId;
}

export interface ItemRef {
  target: "session" | "event";
  targetId: string;
  session: Session;
  turn?: number;
  /** The next turn's prompt event: the turn's events end before it. */
  nextPromptId?: string;
}

/**
 * Each turn of `sessions` that opens with a prompt, in session order, as items on its prompt
 * event (turnPrompts). `judge label --grain turn` and `review create --grain turn` both read it.
 */
export async function turnRefs(ctx: Context, sessions: readonly Session[], cmd: string): Promise<ItemRef[]> {
  const prompts = await turnPrompts(ctx, sessions, cmd);
  return sessions.flatMap((s) => {
    const turns = prompts.get(s.id) ?? [];
    return turns.map((t, i) => {
      const r: ItemRef = { target: "event", targetId: t.promptId, session: s, turn: t.turn };
      const next = turns[i + 1];
      if (next) r.nextPromptId = next.promptId;
      return r;
    });
  });
}

/**
 * The items a query names: each top-level session it matches (subagents too when the query
 * asks for them), or with --grain turn each turn of those that opens with a prompt. At turn grain
 * the query's score.<name> terms are checked against each turn's own labels (splitTurnTerms), and
 * a top-level sql:<name> that returns prompt_event_id keeps only its turns (turnPicks), as review
 * create --grain turn does. Throws not_found when there are none. `all` is every one and
 * `matched` counts them; `refs` is the seeded sample of `sample` of them, or all of them without one.
 */
export async function findItems(c: Pick<CommandContext, "action" | "env">, ctx: Context, plan: ItemsPlan, now: () => number, sample = plan.sample): Promise<{ refs: ItemRef[]; matched: number; all: ItemRef[] }> {
  const cmd = `judge ${c.action ?? "label"}`;
  const verb = c.action === "discover" ? "sample" : c.action === "extract" ? "extract from" : "label";
  let found: Session[];
  let picks: ReturnType<typeof turnPicks>;
  let labelTerms: Node | undefined;
  try {
    const at = now();
    const q = await resolveWhereRefs(ctx.index, parseWhere(plan.where, { now: at }), { now: at });
    picks = turnPicks(q.root);
    // Turns: the score.<name> terms are checked against each turn's labels, the rest pick the sessions.
    const split = plan.grain === "turn" ? splitTurnTerms(q.root) : undefined;
    labelTerms = split?.turn;
    const filter: SessionFilter = scopesSubagents(q.root) ? {} : { parentSessionId: null };
    const findOpts: { filter: SessionFilter; limit?: number } = { filter };
    if (q.limit !== undefined) findOpts.limit = q.limit;
    found = (await findSessions(ctx.index, split ? { ...q, root: split.session } : q, findOpts)).sessions.filter((s) => !isEmptySession(s));
  } catch (e) {
    throw queryCliError(e, plan.where);
  }
  if (!found.length) throw new CliError(`No sessions match ${JSON.stringify(plan.where)}: there is nothing to ${verb}`, { reason: "not_found", next: ["See what the query matches:", cliCommand(c.env, ["sessions", "--where", plan.where])] });

  let refs: ItemRef[];
  if (plan.grain === "session") refs = found.map((s) => ({ target: "session", targetId: s.id, session: s }));
  else {
    refs = await turnRefs(ctx, found, cmd);
    if (!refs.length) throw new CliError(`The ${plural(found.length, "session")} ${JSON.stringify(plan.where)} matches have no turn that opens with a prompt`, { reason: "not_found", next: ["Use whole sessions instead (leave out --grain turn)"] });
    if (labelTerms) {
      const n = refs.length;
      refs = await labelledTurns(ctx.index, labelTerms, refs, (r) => ({ session: r.session, promptId: r.targetId }));
      if (!refs.length) throw new CliError(`None of the ${plural(n, "turn")} of the sessions ${JSON.stringify(plan.where)} matches has the labels it asks for: there is nothing to ${verb}`, { reason: "not_found" });
    }
    if (picks) {
      const n = refs.length;
      refs = refs.filter((r) => picks.ids.has(r.targetId));
      if (!refs.length) throw new CliError(`None of the ${plural(n, "turn")} of the sessions ${JSON.stringify(plan.where)} matches is in the prompt_event_id column of ${picks.from.join(" and ")}`, { reason: "not_found", next: ["See the turns it returns:", cliCommand(c.env, ["sql", "--run", picks.from[0]!.slice("sql:".length)])] });
    }
  }
  const all = refs;
  if (sample !== undefined) refs = sampleItems(refs, sample, plan.seed);
  return { refs, matched: all.length, all };
}

/**
 * How many of `items` have a judge label named `name` (the newest, as judge agreement reads it)
 * with a version not in `versions`: a label from another run, older than this one.
 */
async function olderLabels(ctx: Context, name: string, grain: "session" | "turn", items: readonly ItemRef[], versions: ReadonlySet<string>): Promise<number> {
  const newest = new Map<string, Score>();
  for (const s of await listScores(ctx.index, { name, source: "judge", target: grain === "session" ? "session" : "event" })) {
    const prev = newest.get(s.targetId);
    if (!prev || s.ts > prev.ts || (s.ts === prev.ts && s.id > prev.id)) newest.set(s.targetId, s);
  }
  let n = 0;
  for (const ref of items) {
    const s = newest.get(ref.targetId);
    if (s && !(s.judgeVersion !== undefined && versions.has(s.judgeVersion))) n++;
  }
  return n;
}

/**
 * This judge label command's arguments, from its flags. `every` leaves out --sample (and
 * --agreement-sample, which picks from it), so the command labels every item in scope; --seed
 * then stays only with --examples, whose picks (and so the version) it decides.
 */
function labelArgs(c: CommandContext, plan: Plan, every = false): string[] {
  const args = ["judge", "label", plan.name, "--where", plan.where];
  if (plan.grain === "turn") args.push("--grain", "turn");
  const file = str(c.flags["categories-file"]);
  if (file !== undefined) args.push("--categories-file", file);
  else args.push("--categories", plan.categories.join(","));
  if (plan.prompt) args.push("--prompt", plan.prompt);
  for (const flag of ["provider", "model"]) {
    const v = str(c.flags[flag]);
    if (v !== undefined) args.push(`--${flag}`, v);
  }
  if (plan.escalateTo !== undefined) {
    args.push("--escalate-to", plan.escalateTo);
    if (c.flags["escalate-below"] !== undefined) args.push("--escalate-below", String(plan.escalateBelow));
    if (!every && plan.agreementSample !== undefined) args.push("--agreement-sample", String(plan.agreementSample));
  }
  if (plan.examples !== undefined) args.push("--examples", String(plan.examples));
  if (!every && plan.sample !== undefined) args.push("--sample", String(plan.sample));
  const seeded = plan.examples !== undefined || (!every && (plan.sample !== undefined || plan.agreementSample !== undefined));
  if (seeded && plan.seed !== 0) args.push("--seed", String(plan.seed));
  args.push("--max-usd", String(plan.maxUsd));
  return args;
}

/** This judge label command without --sample: it labels every item in scope (labelArgs). */
function relabelCommand(c: CommandContext, plan: Plan): string {
  return cliCommand(c.env, labelArgs(c, plan, true));
}

/** The item with its events: the whole session, or the turn's slice from its prompt to the next turn's. */
export function itemOf(ref: ItemRef, events: readonly AgentEvent[]): LabelItem {
  let item: LabelItem;
  if (ref.target === "session") item = { target: ref.target, targetId: ref.targetId, sessionId: ref.session.id, events, endState: sessionEndState(ref.session) };
  else {
    const slice = turnEvents(events, ref.targetId, ref.nextPromptId);
    item = { target: ref.target, targetId: ref.targetId, sessionId: ref.session.id, events: slice, endState: turnEndState(slice) };
    if (ref.turn !== undefined) item.turn = ref.turn;
  }
  if (ref.session.model) item.model = ref.session.model;
  return item;
}

/** An item a person labelled, ready to be an example. */
interface ExampleRef {
  ref: ItemRef;
  targetId: string;
  value: string;
  comment?: string;
}

/**
 * The items --examples picks from: each one people labelled `plan.name` at the run's grain,
 * anywhere in the store, with the label judge agreement reads (peopleLabels) when it is one
 * of the categories. An item whose session is gone or empty, or an event that opens no turn,
 * is left out.
 */
async function examplePool(ctx: Context, plan: Plan): Promise<ExampleRef[]> {
  const human = await listScores(ctx.index, { name: plan.name, source: "human", target: plan.grain === "session" ? "session" : "event" });
  const voted = [...peopleLabels(human)].filter(([, v]) => plan.categories.includes(v.value));
  const sessions = new Map<string, Session>();
  for (const [id, v] of voted) {
    const sid = plan.grain === "session" ? id : v.sessionId;
    if (sid === undefined || sessions.has(sid)) continue;
    const s = await ctx.index.getSession(sid);
    if (s && !isEmptySession(s)) sessions.set(sid, s);
  }
  const refs = plan.grain === "session" ? [...sessions.values()].map((s): ItemRef => ({ target: "session", targetId: s.id, session: s })) : await turnRefs(ctx, [...sessions.values()], "judge label");
  const byId = new Map(refs.map((r) => [r.targetId, r]));
  const pool: ExampleRef[] = [];
  for (const [id, v] of voted) {
    const ref = byId.get(id);
    if (!ref) continue;
    const x: ExampleRef = { ref, targetId: id, value: v.value };
    if (v.comment) x.comment = v.comment;
    pool.push(x);
  }
  return pool;
}

/**
 * The steps that get a person's labels to show as examples, and a line that names them all (an
 * error prints one command: the first). With the judge's labels at this grain, the check judge
 * label prints after a run (checkCommands, before its comparison): a queue stratified by the
 * judge's label. Without them, a queue of a sample of the run's own scope.
 */
async function exampleSteps(c: CommandContext, ctx: Context, plan: Plan, config: boolean): Promise<{ label: string; steps: string[] }> {
  const target = plan.grain === "session" ? "session" : "event";
  const p: CheckPlan = { name: plan.name, grain: plan.grain, categories: plan.categories, config, queue: await checkQueue(ctx.index, plan.name) };
  const open = await openQueue(ctx.index, plan.name, plan.grain);
  if (open !== undefined) p.open = open;
  const what = plan.grain === "session" ? "session" : "turn";
  const route: string[] = [];
  if (!config) route.push(`add the score config ${plan.name}`);
  if (open === undefined) route.push(`create the review queue ${p.queue}`);
  route.push(`label ${open === undefined ? "its" : `the open queue ${open}'s`} ${what}s with review next ${open ?? p.queue}`);
  const label = `Label some ${what}s by hand, then run this again: ${route.join(", then ")}. ${route.length > 1 ? "The first step" : "The step"}:`;
  if ((await listScores(ctx.index, { name: plan.name, source: "judge", target })).length) return { label, steps: checkCommands(c.env, p).slice(0, -1) };
  const steps: string[] = [];
  if (!config) steps.push(cliCommand(c.env, ["score", "config", plan.name, "--type", "categorical", "--categories", [...plan.categories, ABSTAINED].join(",")]));
  if (open === undefined) {
    const create = ["review", "create", p.queue];
    if (plan.grain === "turn") create.push("--grain", "turn");
    create.push("--where", plan.where, "--config", plan.name, "--sample", String(checkSampleSize(plan.categories.length)));
    steps.push(cliCommand(c.env, create));
  }
  steps.push(cliCommand(c.env, ["review", "next", open ?? p.queue]));
  return { label, steps };
}

/** The SQL that counts the label by model, joined through sessions (or turns, then sessions). */
export function byModelSql(name: string, grain: "session" | "turn"): string {
  const pred = `s.name = '${name}' AND s.source = 'judge'`;
  return grain === "session"
    ? `SELECT sessions.model, s.string_value AS label, count(*) AS n FROM scores s JOIN sessions ON sessions.id = s.target_id WHERE s.target = 'session' AND ${pred} GROUP BY 1, 2 ORDER BY 1, 3 DESC, 2`
    : `SELECT sessions.model, s.string_value AS label, count(*) AS n FROM scores s JOIN turns t ON t.prompt_event_id = s.target_id JOIN sessions ON sessions.id = t.session_id WHERE s.target = 'event' AND ${pred} GROUP BY 1, 2 ORDER BY 1, 3 DESC, 2`;
}

const DAY_MS = 86_400_000;
/** The window stats reads without --since (its default, 30d). */
const STATS_DAYS = 30;
/** Past this many days back, the stats step counts by week. */
const WEEKLY_DAYS = 60;

/** When the oldest session of the items in `stored` (by target id) started; undefined when none is. */
export function oldestStart(refs: readonly ItemRef[], stored: ReadonlySet<string>): number | undefined {
  let oldest: number | undefined;
  for (const r of refs) if (stored.has(r.targetId) && (oldest === undefined || r.session.startedAt < oldest)) oldest = r.session.startedAt;
  return oldest;
}

/**
 * The stats step after judge label or judge extract stored judge scores named `name`: sessions,
 * failures and cost per value, on the sessions with such a score that the run's --where matches
 * (has:score.<name>@judge AND-joined to its terms; with --grain turn, the terms that picked the
 * sessions). A term of --where that reads this score (any source but human) is left out, since the
 * run changed what it matches: -has:score.<name>@judge matches none of the sessions it labelled.
 * stats reads no sort: or limit:, so they are left out too, and a --where that reaches subagents
 * adds --all, so each counts as a session of its own. When the oldest session the run scored
 * (`oldest`) started before stats' default 30 days, --since names its local day; past 60 days,
 * --per week keeps the table to one row a week.
 */
export function statsStep(env: NodeJS.ProcessEnv, p: Pick<ItemsPlan, "name" | "grain" | "where">, oldest: number | undefined, now: number, noun: "label" | "value"): { label: string; commands: string[] } {
  const reads = (n: Node): boolean => {
    if (n.t === "cmp") return n.score?.name === p.name && n.score.source !== "human";
    if (n.t === "not") return reads(n.item);
    return n.t === "and" || n.t === "or" ? n.items.some(reads) : false;
  };
  const { root } = parseWhere(p.where, { now });
  const terms = p.grain === "turn" ? splitTurnTerms(root).session : root;
  const kept = !terms ? [] : (terms.t === "and" ? terms.items : [terms]).filter((n) => !reads(n));
  const judged: Node = { t: "cmp", key: "score", op: ":", values: [], at: 0, score: { name: p.name, source: "judge" } };
  const scope = printWhere(andQuery({ root: judged }, kept.length > 1 ? { t: "and", items: kept } : kept[0]));
  const args = ["stats", "--by", `score:${p.name}@judge`, "--where", scope];
  let window = ` over the last ${STATS_DAYS} days`;
  if (oldest !== undefined && oldest < now - STATS_DAYS * DAY_MS) {
    const day = localDate(oldest);
    args.push("--since", day);
    window = ` since ${day}`;
    if (oldest < now - WEEKLY_DAYS * DAY_MS) {
      args.push("--per", "week");
      window += ", by week";
    }
  }
  if (scopesSubagents(root)) args.push("--all");
  return { label: `Sessions, failures and cost per ${noun}${window}, on the sessions --where matches that have one:`, commands: [cliCommand(env, args)] };
}

export async function label(c: CommandContext, deps: LabelDeps = {}): Promise<number> {
  const { out, env } = c;
  const plan = await readPlan(c);
  const now = deps.now ?? Date.now;
  const { provider: base, keyless, kind } = pickProvider(c, deps, plan.dryRun);
  if (plan.escalateTo !== undefined && plan.escalateTo === base.model) throw new UsageError(`--escalate-to names the model the first pass calls (${base.model}): name a stronger one`, { reason: "invalid_argument" });
  const strong = plan.escalateTo !== undefined ? escalationProvider(c, deps, base, kind, plan.escalateTo) : undefined;
  return withContext(c, async (ctx) => {
    if (!hasScores(ctx.index)) throw new CliError(`the ${ctx.index.kind} store does not keep scores, so it can't keep labels`, { reason: "unsupported_store", next: ["Use the default SQLite store"] });
    await autoIngest(ctx, readIngest(c));
    const config = (await listScoreConfigs(ctx.index)).find((x) => x.name === plan.name);
    if (config) {
      const missing = [...plan.categories, ABSTAINED].filter((x) => !config.categories?.includes(x));
      if (config.dataType !== "categorical" || missing.length) {
        throw new CliError(
          config.dataType !== "categorical"
            ? `The score config ${plan.name} is ${config.dataType}; labels are categorical`
            : `The score config ${plan.name} does not allow ${missing.map((x) => JSON.stringify(x)).join(", ")}; its categories are ${config.categories?.join(", ")}`,
          // The config's categories stay, so no label in one is left out.
          { reason: "invalid_value", next: ["Store the labels under another name, or change the config to allow them:", categoriesCommand(env, config, [...new Set([...(config.categories ?? []), ...plan.categories, ABSTAINED])])], exitCode: 2 },
        );
      }
    }

    const what = plan.grain === "session" ? "session" : "turn";
    // With --examples, --sample picks once the examples are left out.
    const found = await findItems(c, ctx, plan, now, plan.examples === undefined ? plan.sample : undefined);
    const { matched } = found;
    let { refs, all } = found;
    const redactor = createRedactor({ redact: ctx.config.capture.redact, patterns: ctx.config.capture.redactPatterns, env });
    let shown: { picked: ExampleRef[]; available: number; leftOut: number; block: Examples } | undefined;
    if (plan.examples !== undefined) {
      const pool = await examplePool(ctx, plan);
      if (!pool.length) {
        // An error prints one step; every step is in --json's data.steps.
        const { label: route, steps } = await exampleSteps(c, ctx, plan, config !== undefined);
        throw new CliError(`--examples shows the model ${what}s people labelled as ${plan.name}, and no ${what} has a person's ${plan.name} label in ${plan.categories.join(", ")}`, {
          reason: "not_found",
          exitCode: 2,
          next: [route, steps[0]!],
          data: { steps },
        });
      }
      const picked = pickExamples(pool, plan.examples, plan.seed, plan.categories);
      const ids = new Set(picked.map((x) => x.targetId));
      // An example is not labelled in this run: judge agreement would score the judge on an answer it was shown.
      all = all.filter((r) => !ids.has(r.targetId));
      if (!all.length) throw new CliError(`Every ${what} ${JSON.stringify(plan.where)} matches is one of the examples, so none is left to label`, { reason: "not_found", next: ["Widen --where, or show fewer examples with a smaller --examples"] });
      refs = plan.sample !== undefined ? sampleItems(all, plan.sample, plan.seed) : all;
      const examples: LabelExample[] = [];
      for (const x of picked) {
        const ex: LabelExample = { item: itemOf(x.ref, await ctx.index.listEvents(x.ref.session.id)), value: x.value };
        if (x.comment) ex.comment = x.comment;
        examples.push(ex);
      }
      shown = { picked, available: pool.length, leftOut: matched - all.length, block: exampleBlock(examples, redactor) };
      const mix = plan.categories.map((k) => [k, picked.filter((x) => x.value === k).length] as const).filter(([, n]) => n > 0);
      if (picked.length < plan.examples) out.warn(`--examples ${plan.examples}: only ${plural(picked.length, what)} ${picked.length === 1 ? "has" : "have"} a person's ${plan.name} label in one of the categories, so the model sees ${picked.length}`);
      out.note(`The model sees ${plural(picked.length, "example")} people labelled (${mix.map(([k, n]) => `${k} ${n}`).join(", ")}) with each ${what}. ${shown.leftOut} of the ${plural(matched, what)} --where matches ${shown.leftOut === 1 ? "is an example" : "are examples"}, left out of the run.`);
    }
    // Every label this run gives is stored with this time: judge agreement reads the labels with the newest time as the newest run's.
    const started = now();

    const q: LabelQuestion = { name: plan.name, categories: plan.categories };
    if (plan.prompt) q.prompt = plan.prompt;
    if (plan.definitions) q.definitions = plan.definitions;
    // A cascade with a threshold asks both models for a confidence. With --escalate-below 0 it asks for
    // none, so the first pass has the version (and the cached verdicts) of a run without --escalate-to.
    const askConfidence = strong !== undefined && plan.escalateBelow > 0;
    const plainSystem = askConfidence ? LABEL_CONFIDENCE_SYSTEM : LABEL_SYSTEM;
    // With examples both models of a cascade see them: the same system text and prompt, each in its version.
    const system = shown ? examplesSystem(plainSystem) : plainSystem;
    const schema = labelSchema(plan.categories, askConfidence);
    const version = labelVersion(q, base, system, shown?.block);
    // The mock answers instantly and for free: its verdicts never go in the shared cache.
    const cache = base.name !== "mock" ? new FileJudgeCache(ctx.paths.judgeCache) : undefined;
    const prices = pricesFor(ctx.config.pricing);
    // One total over every pass: --max-usd caps it.
    let spent = 0;
    const charge = (x: number) => (spent += x);
    const provider = metered(base, prices, charge);
    const est = estimator(base, prices, REPLY_TOKENS);
    // Each model's labels have a version of their own: the cache keeps their verdicts apart, and the stored score says which model gave it.
    const cascade = strong ? { provider: strong, model: metered(strong, prices, charge), est: estimator(strong, prices, REPLY_TOKENS), version: labelVersion(q, strong, system, shown?.block) } : undefined;
    const checkSet = cascade && plan.agreementSample !== undefined ? new Set(sampleItems(refs, plan.agreementSample, plan.seed)) : undefined;

    const counts = new Map<string, number>([...plan.categories, ABSTAINED].map((x) => [x, 0]));
    const first = tally();
    const escalation = tally();
    const check = tally();
    let left = 0;
    // What the rest would cost: each call an item left unlabelled, or an agreement check skipped, still
    // needs, as estimated when it didn't fit.
    let leftUsd = 0;
    let stopped = false;
    let unsure = 0;
    let unsureAbstained = 0;
    let escalated = 0;
    // Dry run: what the stronger model's calls would cost if every item went on.
    let worstUsd = 0;
    const itemChars: number[] = [];
    const agreement = { confident: 0, confidentAgree: 0, unsure: 0, unsureAgree: 0, skipped: 0 };
    const disagreements: Disagreement[] = [];
    const labelled: Labelled[] = [];
    // Ctrl-C, between calls or during one. main() prints an interrupted command's error only when it names a next step.
    const canceled = () =>
      new CliError(`Canceled after ${plural(labelled.length, what)} ${labelled.length === 1 ? "was" : "were"} labelled; their scores are stored`, {
        reason: "canceled",
        exitCode: 130,
        next: ["Run the same command again to label the rest (labels already made are cached and cost nothing):", cliCommand(c.env, c.argv ?? labelArgs(c, plan))],
      });
    // Whether a call of this cost fits under --max-usd. Once one doesn't, the run makes no more calls.
    const fits = (cost: number): boolean => {
      if (!stopped && spent + cost > plan.maxUsd!) stopped = true;
      return !stopped;
    };
    const fromCache = async (v: string, hash: string): Promise<ParsedLabel | undefined> => {
      const hit = cache ? await cache.get(v, hash) : undefined;
      if (!hit || typeof hit.label !== "string" || !(hit.label === ABSTAINED || plan.categories.includes(hit.label))) return undefined;
      const p: ParsedLabel = { value: hit.label, reason: hit.reason ?? "", abstained: hit.abstained === true };
      // A verdict with no confidence is cached with 0: either way it is unsure.
      if (askConfidence && !p.abstained && typeof hit.confidence === "number" && hit.confidence > 0) p.confidence = hit.confidence;
      return p;
    };
    const ask = async (model: ChatProvider, estimate: CallEstimator, v: string, user: string, hash: string, pass: PassTally, role: string): Promise<ParsedLabel> => {
      const req: ChatRequest = { system, user, jsonSchema: schema };
      if (c.signal) req.signal = c.signal;
      const before = spent;
      const res = await model.complete(req).catch((e: unknown) => {
        if (c.signal?.aborted) throw canceled();
        throw new CliError(`the ${role} failed after ${plural(labelled.length, what)} were labelled: ${e instanceof Error ? e.message : String(e)}`, {
          reason: "judge_error",
          next: [`Check --provider, ${role === "label model" ? "--model" : "--escalate-to"} and the API key, then run again (labels already made are cached and cost nothing):`, "coding.sh judge label --help"],
        });
      });
      pass.calls++;
      pass.spent += spent - before;
      estimate.seen(system.length + user.length, res);
      const parsed = parseLabel(res.text, plan.categories);
      if (cache) {
        const cv: CachedVerdict = { score: parsed.abstained ? 0 : 1, pass: !parsed.abstained, confidence: parsed.confidence ?? 0, label: parsed.value, reason: parsed.reason, model: res.model || model.model, raw: res.text, ts: now() };
        if (parsed.abstained) cv.abstained = true;
        await cache.set(v, hash, cv);
      }
      return parsed;
    };

    // One session's events are read once, for all its turns.
    let eventsOf: { id: string; events: AgentEvent[] } | undefined;
    for (const ref of refs) {
      if (c.signal?.aborted) break;
      if (eventsOf?.id !== ref.session.id) eventsOf = { id: ref.session.id, events: await ctx.index.listEvents(ref.session.id) };
      const item = itemOf(ref, eventsOf.events);
      const user = labelPrompt(q, item, redactor, shown?.block);
      const chars = system.length + user.length;
      const hash = inputHash(system, user);
      const checked = checkSet?.has(ref) === true;
      itemChars.push(chars);
      const hit = await fromCache(version, hash);
      if (hit) first.cached++;
      if (plan.dryRun) {
        if (!hit) {
          first.estimated += est.cost(chars);
          first.calls++;
        }
        // The stronger model's share: known when the first label is cached, else ASSUMED_ESCALATION_SHARE.
        if (cascade && !(await fromCache(cascade.version, hash))) {
          const share = hit ? (isUnsure(hit, plan.escalateBelow) ? 1 : 0) : ASSUMED_ESCALATION_SHARE;
          const cost = cascade.est.cost(chars);
          escalation.expected += share;
          escalation.estimated += share * cost;
          if (checked) {
            check.expected += 1 - share;
            check.estimated += (1 - share) * cost;
          }
          worstUsd += cost;
        }
        continue;
      }
      let firstLabel = hit;
      if (!firstLabel) {
        const cost = est.cost(chars);
        if (!fits(cost)) {
          left++;
          leftUsd += cost;
          continue;
        }
        firstLabel = await ask(provider, est, version, user, hash, first, "label model");
      }
      let final = firstLabel;
      let finalVersion = version;
      let wentOn = false;
      if (cascade && isUnsure(firstLabel, plan.escalateBelow)) {
        unsure++;
        if (firstLabel.abstained) unsureAbstained++;
        let second = await fromCache(cascade.version, hash);
        const cost = cascade.est.cost(chars);
        if (second) escalation.cached++;
        else if (!fits(cost)) {
          // Its first label is cached; a rerun with a higher --max-usd sends it on.
          left++;
          leftUsd += cost;
          continue;
        } else second = await ask(cascade.model, cascade.est, cascade.version, user, hash, escalation, `escalation model ${cascade.provider.model}`);
        if (checked) {
          agreement.unsure++;
          if (second.value === firstLabel.value) agreement.unsureAgree++;
        }
        final = second;
        finalVersion = cascade.version;
        wentOn = true;
        escalated++;
      } else if (cascade && checked) {
        let second = await fromCache(cascade.version, hash);
        if (second) check.cached++;
        else {
          const cost = cascade.est.cost(chars);
          if (fits(cost)) second = await ask(cascade.model, cascade.est, cascade.version, user, hash, check, `escalation model ${cascade.provider.model}`);
          else leftUsd += cost;
        }
        if (!second) agreement.skipped++;
        else {
          agreement.confident++;
          if (second.value === firstLabel.value) agreement.confidentAgree++;
          else {
            const d: Disagreement = { target: item.target, targetId: item.targetId, sessionId: item.sessionId, first: firstLabel.value, second: second.value };
            if (firstLabel.confidence !== undefined) d.firstConfidence = firstLabel.confidence;
            if (item.turn !== undefined) d.turn = item.turn;
            disagreements.push(d);
          }
        }
      }
      const body = { target: item.target, targetId: item.targetId, name: plan.name, dataType: "categorical", value: final.value, source: "judge", judgeVersion: finalVersion, comment: redactor.string(final.reason).slice(0, 4000) };
      await addScore(ctx.index, { ...body, ts: started }, { by: "judge", source: "judge", now: started });
      counts.set(final.value, (counts.get(final.value) ?? 0) + 1);
      const row: Labelled = { target: item.target, targetId: item.targetId, sessionId: item.sessionId, value: final.value };
      if (cascade) {
        row.model = wentOn ? cascade.provider.model : base.model;
        row.escalated = wentOn;
      }
      labelled.push(row);
    }
    if (c.signal?.aborted) throw canceled();

    const items = refs.length;
    // With --examples the sample is of the items that are not examples.
    const sampleNote = plan.sample !== undefined && items < all.length ? ` (a seeded sample of ${all.length}, seed ${plan.seed})` : "";
    const examplesData = shown && {
      asked: plan.examples,
      shown: shown.picked.length,
      available: shown.available,
      leftOut: shown.leftOut,
      seed: plan.seed,
      items: shown.picked.map((x) => ({ target: x.ref.target, targetId: x.targetId, sessionId: x.ref.session.id, value: x.value })),
    };
    // What labelling every item with the stronger model alone would cost: an estimate, from what its calls cost so far.
    const allStrongUsd = cascade ? itemChars.reduce((n, ch) => n + cascade.est.cost(ch), 0) : 0;
    if (plan.dryRun) {
      const estimatedUsd = first.estimated + escalation.estimated + check.estimated;
      if (out.json) {
        const data: Record<string, unknown> = { dryRun: true, name: plan.name, grain: plan.grain, judgeVersion: version, provider: base.name, model: base.model, keyless, matched, items, cached: first.cached, calls: first.calls, estimatedUsd };
        if (cascade) {
          data.escalation = {
            provider: cascade.provider.name,
            model: cascade.provider.model,
            judgeVersion: cascade.version,
            escalateBelow: plan.escalateBelow,
            assumedShare: ASSUMED_ESCALATION_SHARE,
            expectedCalls: escalation.expected,
            estimatedUsd: escalation.estimated,
            firstPassEstimatedUsd: first.estimated,
            // Every item on the stronger model too; the agreement check then calls it for none.
            worstCaseUsd: first.estimated + worstUsd,
            allStrongEstimatedUsd: allStrongUsd,
          };
          if (checkSet) data.agreement = { sample: plan.agreementSample, seed: plan.seed, items: checkSet.size, expectedCalls: check.expected, estimatedUsd: check.estimated };
        }
        if (examplesData) data.examples = examplesData;
        out.data(data);
      } else {
        out.print(`${plural(items, what)} to label as ${plan.name}${sampleNote}: ${first.cached} cached, ${plural(first.calls, "call")} to ${base.model}, estimated ${usd(first.estimated)}`);
        if (cascade) {
          const m = cascade.provider.model;
          out.print(`Escalation to ${m}: about ${plural(Math.round(escalation.expected * 10) / 10, "call")}, estimated ${usd(escalation.estimated)}; ${usd(worstUsd)} if every ${what} goes on`);
          if (checkSet) out.print(`Agreement check on a seeded ${plural(checkSet.size, what)}: about ${plural(Math.round(check.expected * 10) / 10, "call")} to ${m}, estimated ${usd(check.estimated)}`);
          out.print(`Total estimated ${usd(estimatedUsd)}, at most ${usd(first.estimated + worstUsd)}; --max-usd caps all passes together. All ${plural(items, what)} on ${m} alone: about ${usd(allStrongUsd)}`);
        }
        out.note(
          `The estimate counts four characters a token and ${REPLY_TOKENS} reply tokens a call${keyless ? `; no API key is set, so it prices ${base.model}` : ""}.` +
            (cascade ? ` It assumes ${pct(ASSUMED_ESCALATION_SHARE)} of the first labels not yet cached go on to ${cascade.provider.model}; a cached one counts as it is.` : ""),
        );
      }
      return 0;
    }

    const abstained = counts.get(ABSTAINED) ?? 0;
    // A check already under way (a review queue for this label with items left) goes on; otherwise a new one.
    const open = await openQueue(ctx.index, plan.name, plan.grain);
    const checkPlan: CheckPlan = { name: plan.name, grain: plan.grain, categories: plan.categories, config: config !== undefined, queue: await checkQueue(ctx.index, plan.name) };
    if (open !== undefined) checkPlan.open = open;
    const steps: { label: string; commands: string[] }[] = [
      { label: "Count the labels by model:", commands: [cliCommand(env, ["sql", byModelSql(plan.name, plan.grain)])] },
      {
        label: open !== undefined ? `Check the labels against your own before you trust the counts: label the rest of the ${open} queue, then compare:` : `Check the labels against your own before you trust the counts: label a sample by hand, the same number from each category, then compare:`,
        commands: checkCommands(env, checkPlan),
      },
    ];
    // The sessions of the items the two models disagree on: the text names each by its short ref
    // (the ids are read only then), and the step opens the first by the ref a list prints.
    const disagreed = await printedRefs(ctx.index, { short: out.json ? [] : disagreements.slice(0, SHOWN_DISAGREEMENTS).map((d) => d.sessionId), whole: disagreements.slice(0, 1).map((d) => d.sessionId) });
    const firstOff = disagreements[0];
    if (firstOff) {
      const turn = firstOff.turn !== undefined ? ["--turn", String(firstOff.turn)] : [];
      steps.push({ label: `Read the first ${what} the two models disagree on:`, commands: [cliCommand(env, ["show", disagreed.whole(firstOff.sessionId), ...turn])] });
    }
    // The most common category as a --where clause: the sessions with it, or with a turn that has it.
    const top = [...counts].filter(([k, n]) => k !== ABSTAINED && n > 0).sort((a, b) => b[1] - a[1])[0]?.[0];
    if (top !== undefined) steps.push({ label: `List the sessions ${plan.grain === "turn" ? "with a turn " : ""}labelled ${top}:`, commands: [cliCommand(env, ["sessions", "--where", scoreClauseText(plan.name, top, "judge")])] });
    steps.push(statsStep(env, plan, oldestStart(refs, new Set(labelled.map((x) => x.targetId))), now(), "label"));
    // Items in scope still labelled by another run: judge agreement counts only the newest run's labels.
    const older = await olderLabels(ctx, plan.name, plan.grain, all, new Set(cascade ? [version, cascade.version] : [version]));
    const relabel = older ? relabelCommand(c, plan) : undefined;
    // A run --max-usd stopped: the command that labels the rest, the user's own with the cap raised
    // by what the rest should cost. Labels already made are cached, so they cost nothing on it.
    let rest: { items: number; estimatedUsd: number; maxUsd: number; command: string } | undefined;
    if (stopped) {
      const cap = Math.ceil((plan.maxUsd! + leftUsd) * 100) / 100;
      rest = { items: left, estimatedUsd: leftUsd, maxUsd: cap, command: rerunWith(c, labelArgs(c, plan), "max-usd", cap.toFixed(2)) };
    }
    const next = steps.flatMap((st) => st.commands);
    if (rest) next.unshift(rest.command);
    const agreed = wilson(agreement.confidentAgree, agreement.confident);
    if (out.json) {
      const data: Record<string, unknown> = {
        name: plan.name,
        grain: plan.grain,
        judgeVersion: version,
        provider: base.name,
        model: base.model,
        matched,
        items,
        labelled: labelled.length,
        cached: first.cached,
        calls: first.calls,
        abstained,
        counts: Object.fromEntries(counts),
        spentUsd: spent,
        maxUsd: plan.maxUsd,
        stopped,
        left,
      };
      if (rest) data.rest = rest;
      if (cascade) {
        data.escalation = {
          provider: cascade.provider.name,
          model: cascade.provider.model,
          judgeVersion: cascade.version,
          escalateBelow: plan.escalateBelow,
          unsure,
          abstained: unsureAbstained,
          lowConfidence: unsure - unsureAbstained,
          escalated,
          calls: escalation.calls,
          cached: escalation.cached,
          firstPassUsd: first.spent,
          spentUsd: escalation.spent,
          allStrongEstimatedUsd: allStrongUsd,
        };
        if (checkSet) {
          data.agreement = {
            sample: plan.agreementSample,
            seed: plan.seed,
            items: checkSet.size,
            confident: { n: agreement.confident, agree: agreement.confidentAgree, rate: agreement.confident ? agreed.p : null, lo: agreed.lo, hi: agreed.hi },
            unsure: { n: agreement.unsure, agree: agreement.unsureAgree },
            skipped: agreement.skipped,
            calls: check.calls,
            cached: check.cached,
            spentUsd: check.spent,
            disagreements,
          };
        }
      }
      if (examplesData) data.examples = examplesData;
      if (relabel !== undefined) data.olderVersion = { items: older, command: relabel };
      data.scores = labelled;
      data.next = next;
      out.data(data);
    } else {
      const calls = first.calls + escalation.calls + check.calls;
      out.print(`Labelled ${plural(labelled.length, what)} as ${plan.name}${sampleNote}: ${plural(calls, "model call")}, ${first.cached + escalation.cached + check.cached} cached, ${usd(spent)} of ${usd(plan.maxUsd)}`);
      const width = Math.max(...[...counts.keys()].map((k) => k.length));
      for (const [k, n] of counts) out.print(`  ${k.padEnd(width)}  ${n}`);
      if (cascade) {
        const m = cascade.provider.model;
        const why = [`${unsureAbstained} abstained`];
        if (plan.escalateBelow > 0) why.push(`${unsure - unsureAbstained} under ${plan.escalateBelow} confidence`);
        out.print("");
        out.print(`Escalated ${escalated} of ${plural(labelled.length + (unsure - escalated), what)} to ${m}: ${unsure} unsure (${why.join(", ")})`);
        out.print(`  Cost: first pass ${usd(first.spent)}, escalation ${usd(escalation.spent)}${checkSet ? `, agreement check ${usd(check.spent)}` : ""}; all ${plural(items, what)} on ${m} alone: about ${usd(allStrongUsd)} (estimated)`);
        out.print(`  Judge versions: ${version} is ${base.model}, ${cascade.version} is ${m}`);
        if (checkSet) {
          out.print(
            agreement.confident
              ? `Agreement on a seeded ${plural(checkSet.size, what)}: ${m} gave the same label to ${agreement.confidentAgree} of ${agreement.confident} confident first labels (${pct(agreed.p)}, 95% CI ${pct(agreed.lo)} to ${pct(agreed.hi)})`
              : `Agreement on a seeded ${plural(checkSet.size, what)}: no confident first label was checked`,
          );
          if (agreement.unsure) out.print(`  and to ${agreement.unsureAgree} of the ${agreement.unsure} unsure ones it relabelled`);
          for (const d of disagreements.slice(0, SHOWN_DISAGREEMENTS)) out.print(`  ${disagreed.short(d.sessionId)}${d.target === "session" ? "" : d.turn !== undefined ? `, turn ${d.turn}` : ` ${d.targetId}`}: ${d.first}${d.firstConfidence !== undefined ? ` (${d.firstConfidence})` : ""}, ${m} says ${d.second}`);
          if (disagreements.length > SHOWN_DISAGREEMENTS) out.print(`  and ${disagreements.length - SHOWN_DISAGREEMENTS} more (--json lists them all)`);
          if (agreement.skipped) out.note(`${plural(agreement.skipped, what)} of the agreement sample went unchecked: the check would have passed --max-usd.`);
        }
      }
      if (rest) {
        const held = left ? `${plural(left, what)} ${left === 1 ? "was" : "were"} left unlabelled` : `${plural(agreement.skipped, "agreement check")} ${agreement.skipped === 1 ? "was" : "were"} skipped`;
        out.warn(`Stopped at --max-usd ${usd(plan.maxUsd)}: the next call would pass it, so ${held} (about ${usd(rest.estimatedUsd)} more). Labels already made are cached.`);
      }
      if (abstained) out.note(`${plural(abstained, what)} got "${ABSTAINED}": the model's answer was not one of the categories (the score comment says what it said).`);
      if (relabel !== undefined) {
        out.warn(`${plural(older, what)} in scope still ${older === 1 ? "has" : "have"} a ${plan.name} label from an older judge version; judge agreement counts only this run's. Label ${older === 1 ? "it" : "them"} again with this version:`);
        out.note(`  ${out.style(relabel, "cyan", "err")}`);
      }
      if (rest) out.next("Label the rest", rest.command);
      if (labelled.length) {
        out.print("");
        for (const st of steps) {
          out.print(st.label);
          for (const cmd of st.commands) out.print(`  ${cmd}`);
        }
      }
    }
    return stopped ? 1 : 0;
  });
}
