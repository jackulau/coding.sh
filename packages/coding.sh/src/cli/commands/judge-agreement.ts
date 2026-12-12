// coding.sh judge agreement <name> [--where <QUERY>] [--grain session|turn] [--threshold K] [--min-n N]:
// the labels judge label stored under <name> against a person's labels of the same name, on
// the sessions or turns that have both (src/judge/agreement.ts). It exits 0 only when the
// judge is trusted, as judge calibrate does.
//
// Below the table it estimates how many of the judged items a person would put in each category,
// from the checks (CategoryAgreement.estimate), with its CI and the judge's own count beside it.
//
// With no labels from a person yet, it prints how to get some: a score config for the label,
// a review queue of sessions stratified by the judge's label (review create --stratify), and
// the review commands. With --where the queue picks only in it and the comparison keeps it; the
// config takes every category the judge used in the store. judge label prints the same steps
// after a run. When the judge is trusted, it prints how to use the labels in the comparison's
// scope: count each category, read the largest (at turn grain, a few of its turns with show
// --turn), make it a dataset, for turn labels in categories A/B a harness edit on its turns
// (exp ab --label), label the rest, and while the kappa CI is wide, check more by hand. When it is
// not trusted, it prints how to read the items behind the top confusion in the same scope: the
// sessions by query, or each example turn with show --turn.
// The judge_agreement MCP tool (src/judge/mcp.ts) returns what --json prints, through
// agreementResult and agreementJson.
//
// When the judge's labels mix versions from more than one run, it warns, names each version,
// and the verdict counts the newest run's labels only. --by version or --by month adds a
// report for each judge version, or each UTC month of the judge's label time.
//
// When compared labels have a value the score config's categories leave out (a config that
// dropped a category keeps the labels in it), it warns and names each value with its counts.
//
// A number field (judge extract --type number, or a numeric score config) gets a report of its
// own in place of kappa: how far the judge's numbers are from people's, against --tolerance
// (judge-agreement-number.ts).
import type { Context } from "../../core/context.ts";
import { printedRefs, shortener, wholeRef } from "../../core/session-ref.ts";
import type { IndexStore, Score, ScoreConfig, ScoreSource, SessionFilter } from "../../core/types.ts";
import { agreement, readLabels, weakCategories, weakCategoryText, type AgreementBy, type AgreementOptions, type AgreementReport, type ConfusionPair, type Grain, type ReadLabelsOptions } from "../../judge/agreement.ts";
import { ABSTAINED } from "../../judge/label.ts";
import { isNumberField, type NumberAgreementReport } from "../../judge/number-agreement.ts";
import { findSessions } from "../../query/run.ts";
import { resolveWhereRefs } from "../../query/refs.ts";
import { andQuery, parseWhere, printScoreRef, printWhere, scopesSubagents, scoreClauseText, type Query } from "../../query/where.ts";
import { labelCategories } from "../../scores/cli.ts";
import { QUEUE_NAME_RE, queueConfigs } from "../../scores/review.ts";
import { hasScores, listScoreConfigs, listScores, MAX_CATEGORIES, NAME_RE } from "../../scores/scores.ts";
import { positiveInt, UsageError } from "../args.ts";
import { num, queryCliError, str, withContext } from "../common.ts";
import { cliCommand, quoteArg } from "../next-steps.ts";
import { CliError, plural } from "../output.ts";
import type { CommandContext } from "../types.ts";
import { numberResult, printNumber } from "./judge-agreement-number.ts";

/** Labels to ask a person for: 30, or 5 per category when there are more than 6. */
export const checkSampleSize = (categories: number) => Math.max(30, 5 * categories);

export interface CheckPlan {
  name: string;
  grain: Grain;
  /** The judge's categories. */
  categories: readonly string[];
  /** The score config step's categories, when they are not `categories`: with a scope, every category the judge used in the store, since a config applies to it all. */
  configCategories?: readonly string[];
  /** The comparison's --where, as given and parsed: the review queue picks only in it, and the comparison after reads it. */
  scope?: { where: string; query: Query };
  /** Whether a score config named `name` exists (a person's labels need one). */
  config: boolean;
  /** The review queue to make (checkQueue). */
  queue: string;
  /** A review queue for this label with items left to label (openQueue): the steps go on with it instead of making one. */
  open?: string;
  /** The judge's scores are yes/no (judge extract --type yes-no): the score config is boolean. */
  boolean?: true;
  /** --threshold and --min-n of judge agreement, when given: the comparison passes them on, and the queue samples at least --min-n items. */
  threshold?: number;
  minN?: number;
}

/** --threshold, --tolerance and --min-n when given, for a step that compares again: its verdict uses the same gate. */
export function gateArgs(g: { threshold?: number | undefined; tolerance?: number | undefined; minN?: number | undefined }): string[] {
  const out: string[] = [];
  if (g.threshold !== undefined) out.push("--threshold", String(g.threshold));
  if (g.tolerance !== undefined) out.push("--tolerance", String(g.tolerance));
  if (g.minN !== undefined) out.push("--min-n", String(g.minN));
  return out;
}

/**
 * The commands that get a person's labels on a sample of the judged items, the same number from
 * each of the judge's categories, and then compare: the score config (when there is none), then
 * a stratified review queue of sessions, or of turns (--grain turn), then judge agreement. The
 * queue leaves out the items a person labelled already (a queue of turns checks each turn's own
 * labels), so a second pass adds pairs instead of replacing the first labels. With a scope, the
 * queue picks only in it, and the comparison reads only it. The comparison keeps the plan's
 * --threshold and --min-n, and the queue samples at least --min-n items.
 */
export function checkCommands(env: NodeJS.ProcessEnv, p: CheckPlan): string[] {
  const out: string[] = [];
  if (!p.config) out.push(cliCommand(env, ["score", "config", p.name, ...(p.boolean ? ["--type", "boolean"] : ["--type", "categorical", "--categories", [...(p.configCategories ?? p.categories), ABSTAINED].join(",")])]));
  const n = Math.max(checkSampleSize(p.categories.length), p.minN ?? 0);
  const turn = p.grain === "turn" ? ["--grain", "turn"] : [];
  if (p.open !== undefined) {
    out.push(cliCommand(env, ["review", "next", p.open]));
  } else {
    const where = p.scope ? inScope(uncheckedWhere(p.name), p.scope.query) : uncheckedWhere(p.name);
    out.push(cliCommand(env, ["review", "create", p.queue, ...turn, "--where", where, "--config", p.name, "--sample", String(n), "--stratify", p.name]));
    out.push(cliCommand(env, ["review", "next", p.queue]));
  }
  const compare = ["judge", "agreement", p.name, ...turn, ...gateArgs(p)];
  if (p.scope) compare.push("--where", p.scope.where);
  out.push(cliCommand(env, compare));
  return out;
}

/**
 * `terms` AND-joined to a scope as parsed (andQuery), the terms first: an OR or a negation in the
 * scope keeps its meaning, and its sort: and limit: stay.
 */
export function inScope(terms: string, scope: Query | undefined): string {
  return printWhere(andQuery({ ...scope, root: parseWhere(terms).root! }, scope?.root));
}

/** The items the check's review queue picks from: those with a judge label and no person's label. */
const uncheckedWhere = (name: string) => `has:${printScoreRef({ name, source: "judge" })} -has:${printScoreRef({ name, source: "human" })}`;

/** A name for the check's review queue that no queue has yet: <name>-check, then <name>-check-2 and on. */
export async function checkQueue(index: IndexStore, name: string): Promise<string> {
  const base = `${name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+/, "").slice(0, 54) || "label"}-check`;
  const taken = new Set((await index.listReviewQueues?.())?.map((q) => q.name) ?? []);
  let queue = base;
  for (let i = 2; taken.has(queue); i++) queue = `${base}-${i}`;
  return QUEUE_NAME_RE.test(queue) ? queue : base;
}

/** The newest review queue that scores this label at this grain (a queue of turns holds their prompt events) and still has pending items, if any. */
export async function openQueue(index: IndexStore, name: string, grain: Grain = "session"): Promise<string | undefined> {
  if (!index.listReviewQueues || !index.listReviewItems) return undefined;
  const target = grain === "turn" ? "event" : "session";
  const queues = (await index.listReviewQueues()).filter((q) => queueConfigs(q).includes(name)).sort((a, b) => b.createdAt - a.createdAt);
  for (const q of queues) if ((await index.listReviewItems(q.name)).some((it) => it.status === "pending" && it.target === target)) return q.name;
  return undefined;
}

const pct = (x: number | undefined) => (x === undefined ? "-" : `${Math.round(x * 100)}%`);
const fixed = (x: number) => x.toFixed(2);

export interface AgreementRequest {
  name: string;
  /** Default: the grain of the judge's labels (readLabels). */
  grain?: Grain;
  threshold?: number;
  minN?: number;
  /** Only the sessions this query matches, as sessions --where lists them. */
  where?: string;
  /** For the query's relative times. Default: now. */
  now?: number;
  /** Also report each judge version, or each UTC month of the judge's label time. */
  by?: AgreementBy;
  /** A number field: the largest difference that counts as close (default: 10% of the score config's range). */
  tolerance?: number;
}

/** A step after the report, with its commands named for the user's shell. */
export interface NextStep {
  label: string;
  commands: string[];
}

/**
 * The report judge agreement prints and the steps after it. A CliError when the store keeps no
 * scores (unsupported_store) or no item in scope has a judge label named `name` (not_found); a
 * QueryError or QueryUnsupported, as parseWhere and findSessions throw them, for a bad `where`.
 * On a number field (isNumberField) the report is a NumberAgreementReport, `kind: "number"`;
 * --by and --threshold are for labels, --tolerance for numbers, and each is refused on the other.
 */
export async function agreementResult(ctx: Context, env: NodeJS.ProcessEnv, req: AgreementRequest): Promise<{ report: AgreementReport | NumberAgreementReport; next: NextStep[] }> {
  const { name, where } = req;
  const { index } = ctx;
  const now = req.now ?? Date.now();
  if (!hasScores(index)) throw new CliError(`the ${index.kind} store does not keep scores, so it has no labels to compare`, { reason: "unsupported_store", next: ["Use the default SQLite store"] });
  const sessions = where !== undefined ? await sessionsMatching(index, where, now) : undefined;
  const readOpts: ReadLabelsOptions = { name };
  if (req.grain) readOpts.grain = req.grain;
  if (sessions) readOpts.sessions = sessions;
  const read = await readLabels(index, readOpts);
  const { grain } = read;
  if (!read.judge.length) {
    // The same comparison at the other grain, with the gate as given: a label's or a number field's.
    const other = ["judge", "agreement", name, "--grain", grain === "session" ? "turn" : "session", ...gateArgs(req)];
    if (where !== undefined) other.push("--where", where);
    const next = read.otherGrain
      ? [`${name} has ${plural(read.otherGrain, "judge label")} on ${grain === "session" ? "turns" : "sessions"}:`, cliCommand(env, other)]
      : ["Label them with a model first, e.g.:", `${cliCommand(env, ["judge", "label", name])} --where '<QUERY>' --categories <A,B,C>${grain === "turn" ? " --grain turn" : ""} --max-usd 1`];
    throw new CliError(`No ${grain === "session" ? "sessions" : "turns"} have a judge label named ${JSON.stringify(name)}${scopeText(where)}`, { reason: "not_found", next });
  }

  const configs = await listScoreConfigs(index);
  const config = configs.find((x) => x.name === name);
  if (isNumberField(config, read.judge, read.human)) {
    const flag = req.by ? "--by" : req.threshold !== undefined ? "--threshold" : undefined;
    if (flag) throw new CliError(`${flag} is for labels, and ${name} holds numbers: its report has no kappa and no judge versions`, { reason: "invalid_argument", exitCode: 2, next: ["Pass --tolerance with the largest difference that still counts as close"] });
    return numberResult(env, { name, grain, judge: read.judge, human: read.human, config, where, tolerance: req.tolerance, minN: req.minN, queue: await checkQueue(index, name), open: await openQueue(index, name, grain) });
  }
  if (req.tolerance !== undefined) throw new CliError(`--tolerance is for number fields, and ${name} holds labels`, { reason: "invalid_argument", exitCode: 2, next: ["Pass --threshold with the lowest kappa that counts as trusted"] });

  const opts: AgreementOptions = { name, grain };
  if (req.threshold !== undefined) opts.threshold = req.threshold;
  if (req.minN !== undefined) opts.minN = req.minN;
  if (req.by) opts.by = req.by;
  if (config?.dataType === "categorical" && config.categories?.length) opts.categories = config.categories;
  const report = agreement(read.judge, read.human, opts);
  if (grain === "turn") await numberTurns(ctx, report);
  const plan: CheckPlan = { name, grain, categories: judgedCategories(report), config: configs.some((x) => x.name === name), queue: await checkQueue(index, name) };
  if (req.threshold !== undefined) plan.threshold = req.threshold;
  if (req.minN !== undefined) plan.minN = req.minN;
  if (read.judge.length && read.judge.every((s) => s.dataType === "boolean")) plan.boolean = true;
  else if (sessions && !plan.config) {
    // A score config applies to the whole store, so its categories are every one the judge used, as the
    // comparison without --where counts them, then any other the judge used in scope (from an older run).
    const all = await listScores(index, { name, source: "judge", target: grain === "session" ? "session" : "event" });
    plan.configCategories = [...new Set([...judgedCategories(agreement(all, [], { name, grain })), ...plan.categories])];
  }
  const open = await openQueue(index, name, grain);
  if (open !== undefined) plan.open = open;
  const scope = where !== undefined ? parseWhere(where, { now }) : undefined;
  const about: StepContext = { scope, where, config };
  if ((report.verdict === "too-few" || report.verdict === "undefined") && open === undefined) about.left = await leftToLabel(ctx, env, name, grain, scope, now);
  else if (report.verdict === "trusted") about.left = await leftToLabel(ctx, env, name, grain, scope, now, { check: wideCI(report) && open === undefined });
  const top = largest(report);
  if (report.verdict === "trusted" && grain === "turn" && top !== undefined) {
    const turns = await largestTurns(ctx, env, name, topClause(name, top, plan.boolean === true), scope, now);
    if (turns) about.largest = turns;
  }
  const next = nextSteps(env, report, plan, about);
  // Labels from more than one run: the report on each version shows which one drifted.
  if (report.versions && !req.by) {
    const args = ["judge", "agreement", name, "--by", "version"];
    if (grain === "turn") args.push("--grain", "turn");
    args.push(...gateArgs(req));
    if (where !== undefined) args.push("--where", where);
    next.push({ label: "Compare each judge version:", commands: [cliCommand(env, args)] });
  }
  return { report, next };
}

/** The report as --json prints it: `next` holds the steps' commands when there are any. */
export function agreementJson<R extends AgreementReport | NumberAgreementReport>(r: { report: R; next: readonly NextStep[] }): R & { next?: string[] } {
  const next = r.next.flatMap((s) => s.commands);
  return next.length ? { ...r.report, next } : r.report;
}

const scopeText = (where: string | undefined) => (where !== undefined ? ` in the sessions ${JSON.stringify(where)} matches` : "");

/** The categories the judge put items in, most first: not abstained, and not the values only people gave. */
const judgedCategories = (r: AgreementReport) => r.categories.filter((x) => x.judged > 0).map((x) => x.category);

export async function agreementCmd(c: CommandContext): Promise<number> {
  const { out, env } = c;
  const name = c.positionals[0];
  if (!name) throw new UsageError("Missing <name>: the score name judge label stored the labels under", { reason: "missing_argument" });
  if (!NAME_RE.test(name)) throw new UsageError(`<name> must be 1-100 letters, digits, or . _ : / - characters, got ${JSON.stringify(name)}`, { reason: "invalid_argument" });
  const rawGrain = str(c.flags.grain);
  if (rawGrain !== undefined && rawGrain !== "session" && rawGrain !== "turn") throw new UsageError(`--grain must be session or turn, got ${JSON.stringify(rawGrain)}`, { reason: "invalid_argument" });
  const threshold = num(c.flags.threshold);
  if (threshold !== undefined && !(Number.isFinite(threshold) && threshold >= -1 && threshold <= 1)) throw new UsageError(`--threshold is a kappa from -1 to 1, got ${JSON.stringify(c.flags.threshold)}`, { reason: "invalid_argument" });
  const minN = positiveInt(c.flags["min-n"], "min-n");
  const where = str(c.flags.where)?.trim() || undefined;
  const by = str(c.flags.by);
  if (by !== undefined && by !== "version" && by !== "month") throw new UsageError(`--by must be version or month, got ${JSON.stringify(by)}`, { reason: "invalid_argument" });
  const tolerance = num(c.flags.tolerance);
  if (tolerance !== undefined && !(Number.isFinite(tolerance) && tolerance >= 0)) throw new UsageError(`--tolerance is a difference of 0 or more, got ${JSON.stringify(c.flags.tolerance)}`, { reason: "invalid_argument" });

  return withContext(c, async (ctx) => {
    const req: AgreementRequest = { name };
    if (by) req.by = by;
    if (rawGrain) req.grain = rawGrain as Grain;
    if (threshold !== undefined) req.threshold = threshold;
    if (minN !== undefined) req.minN = minN;
    if (where !== undefined) req.where = where;
    if (tolerance !== undefined) req.tolerance = tolerance;
    const result = await agreementResult(ctx, env, req).catch((e) => Promise.reject(queryCliError(e, where)));
    if ("kind" in result.report) {
      const config = (await listScoreConfigs(ctx.index)).find((x) => x.name === name);
      return printNumber(c, { report: result.report, next: result.next }, where, config, tolerance !== undefined);
    }
    const report = result.report;
    const next = result.next;
    if (out.json) {
      out.data(agreementJson({ report, next }));
      return report.verdict === "trusted" ? 0 : 1;
    }
    const items = report.grain === "session" ? "sessions" : "turns";
    const scope = scopeText(where);
    if (report.versions) {
      const list = report.versions.map((v) => `${v.version ?? "(no version)"} on ${v.judged} ${v.judged === 1 ? items.slice(0, -1) : items}${v.newest ? " (newest)" : ""}`).join(", ");
      out.warn(
        `The judge's labels of ${name}${scope} come from ${report.versions.length} versions: ${list}. Only the newest run's labels count toward the verdict. A run with --examples leaves the items it shows the model out of the run on purpose, so they keep an older label${report.by === "version" ? "" : "; to see how each version agrees, add --by version"}.`,
      );
    }
    if (report.offConfig) {
      const list = report.offConfig.map((x) => `${x.value} (${[x.human ? `${x.human} from people` : "", x.judge ? `${x.judge} from the judge` : ""].filter(Boolean).join(", ")})`).join(", ");
      out.warn(
        `Compared labels of ${name}${scope} have values its score config no longer has: ${list}. They still count toward the verdict. Relabel them in the config's categories, or add ${report.offConfig.length === 1 ? "the category" : "the categories"} back with score config.`,
      );
    }
    if (report.groups) renderGroups(c, report);
    // No one has labelled a judged item yet: say so, and how to get labels, in place of an empty report.
    const onJudged = report.n + (report.excluded?.judgeAbstained ?? 0) + (report.excluded?.humanAbstained ?? 0) + (report.excluded?.tied ?? 0);
    if (onJudged === 0) {
      const noJudge = report.excluded?.noJudge ?? 0;
      const why = noJudge ? ` (${plural(noJudge, "label")} from people ${noJudge === 1 ? "is" : "are"} on ${items} the judge did not label)` : "";
      out.print(`No one has labelled any of the ${report.judged} ${items} the judge labelled as ${name}${scope}${why}.`);
    } else await render(c, ctx, report);
    for (const s of next) {
      if (s.commands.length === 1) out.next(s.label, s.commands[0]!);
      else {
        out.note("");
        out.note(s.label);
        for (const cmd of s.commands) out.note(`  ${out.style(cmd, "cyan", "err")}`);
      }
    }
    return report.verdict === "trusted" ? 0 : 1;
  }, { create: false });
}

/** The ids of the sessions a query matches, as sessions --where lists them. */
async function sessionsMatching(index: IndexStore, where: string, now: number): Promise<Set<string>> {
  const q = await resolveWhereRefs(index, parseWhere(where, { now }), { now });
  const filter: SessionFilter = scopesSubagents(q.root) ? {} : { parentSessionId: null };
  const findOpts: { filter: SessionFilter; limit?: number } = { filter };
  if (q.limit !== undefined) findOpts.limit = q.limit;
  return new Set((await findSessions(index, q, findOpts)).sessions.map((s) => s.id));
}

/** What nextSteps reads besides the report. */
interface StepContext {
  /** The comparison's --where, parsed, and as given. */
  scope: Query | undefined;
  where: string | undefined;
  /** The score config named as the label, if any. */
  config: ScoreConfig | undefined;
  /** With too few pairs and no open review queue, or a trusted judge: what is left to label (leftToLabel). */
  left?: Left;
  /** A trusted judge at turn grain: a few turns of the largest category in scope, and how many it has there (largestTurns). */
  largest?: LargestTurns;
}

/** A few turns the judge put in one category, as show --turn opens them, and how many turns it put there. */
interface LargestTurns {
  /** Each turn's session, as a list prints it whole (printedRefs), and its number. Sorted by session, then turn. */
  turns: { session: string; turn: number }[];
  of: number;
}

/** How many turns of the largest category the trusted read step opens. */
const READ_TURNS = 3;

/** What is left to label, counted as the printed steps find it. */
interface Left {
  /** Items with a judge label in a category (not abstained) and no person's label: what the check's review queue picks from. */
  unchecked?: number;
  /** When unchecked is 0, or the judge is trusted: the items in scope with no judge label, what judge label would label next. */
  unjudged?: number;
}

/** The kappa CI's lower bound is below the threshold: a trusted judge whose CI more checks would tighten. */
const wideCI = (r: AgreementReport) => r.kappaCI !== undefined && r.kappaCI.lo < r.threshold;

/**
 * What to do after the report: when κ is low, read the items behind the top confusion, then
 * sharpen or merge categories and label again; with too few, label more by hand in scope, or,
 * when a person labelled every item in scope the judge put in a category, label more with the
 * judge first; when trusted, use the labels (trustedSteps). Every step runs as printed: a step
 * that can't is a label without a command that says why.
 */
function nextSteps(env: NodeJS.ProcessEnv, r: AgreementReport, plan: CheckPlan, about: StepContext): NextStep[] {
  const steps: NextStep[] = [];
  if (r.verdict === "not-trusted") {
    const top = r.confusions[0];
    if (top) steps.push(confusedStep(env, r, top, about));
    steps.push(relabelStep(env, r, plan, about));
  } else if (r.verdict === "too-few" || r.verdict === "undefined") {
    // The check's review queue would find nothing to pick: review create exits with no_match.
    if (about.left?.unchecked === 0) {
      steps.push(judgeMoreStep(env, r, about));
      return steps;
    }
    const items = r.grain === "session" ? "sessions" : "turns";
    const where = scopeText(about.where);
    const label =
      plan.open !== undefined
        ? `Label the rest of the ${plan.open} queue, then compare${r.n ? " again" : ""}:`
        : r.verdict === "undefined"
          ? `Label items from more of the judge's categories${where}, then compare again:`
          : r.n === 0
            ? `Label a sample of ${items} by hand${where}, the same number from each of the judge's categories, then compare:`
            : `Label more ${items}${where}, the same number from each category, then compare again:`;
    steps.push({ label, commands: checkCommands(env, withScope(plan, about)) });
  } else if (r.verdict === "trusted") steps.push(...trustedSteps(env, r, plan, about));
  return steps;
}

/**
 * What to do with a trusted judge, in the comparison's scope: count the items in each category,
 * read the largest, make a dataset of it, at turn grain with categories test a harness edit on its
 * turns (abStep), label the rest of the scope with the judge, and while
 * the kappa CI's lower bound is below the threshold, check more by hand. At turn grain the read
 * opens a few turns of the largest category in scope with show --turn (largestTurns). The count,
 * and the read when the turns can't be found, as off the SQLite index, are SQL on the turns view
 * (a turn's labels are on its prompt event); sql takes no --where, so they read every judged turn.
 */
function trustedSteps(env: NodeJS.ProcessEnv, r: AgreementReport, plan: CheckPlan, about: StepContext): NextStep[] {
  const steps: NextStep[] = [];
  const turn = r.grain === "turn";
  const boolean = plan.boolean === true;
  const every = turn && about.where !== undefined ? " (every judged turn: sql takes no --where)" : "";
  if (turn) steps.push({ label: `Count the turns in each of the judge's categories${every}:`, commands: [cliCommand(env, ["sql", countTurnsSql(r.name, boolean)])] });
  else {
    const args = ["sessions", "--facets", printScoreRef({ name: r.name, source: "judge" })];
    // --facets lists 10 values unless --limit says more.
    const values = new Set([...r.categories.map((x) => x.category), ABSTAINED]).size;
    if (values > 10) args.push("--limit", String(values));
    if (about.where !== undefined) args.push("--where", about.where);
    steps.push({ label: `Count the sessions in each of the judge's categories${scopeText(about.where)}:`, commands: [cliCommand(env, args)] });
  }
  const top = largest(r);
  if (top !== undefined) {
    const where = inScope(topClause(r.name, top, boolean), about.scope);
    steps.push(
      !turn
        ? { label: `Read the sessions the judge called ${top}, the largest category:`, commands: [cliCommand(env, ["sessions", "--where", where])] }
        : about.largest
          ? readTurnsStep(env, top, about.largest, about.where)
          : { label: `Read the turns the judge called ${top}, the largest category${every}:`, commands: [cliCommand(env, ["sql", labelledTurnsSql(r.name, top, boolean)])] },
    );
    const args = ["dataset", "add", `${r.name}-${top}`, "--where", where];
    if (turn) args.push("--grain", "turn");
    args.push("--sample", "50", "--dry-run");
    steps.push({ label: `Make a dataset of up to 50 of them, a case for each ${turn ? "turn" : "session"}. This shows what it would add; without --dry-run it adds them:`, commands: [cliCommand(env, args)] });
    if (turn && !boolean) steps.push(abStep(env, r.name, top, about));
  }
  const rest = labelRestStep(env, r, plan, about);
  if (rest) steps.push(rest);
  if (wideCI(r)) steps.push(tightenStep(env, r, plan, about));
  return steps;
}

/** The judge's label `top` as a --where clause: score.<name>@judge:<top>, for a yes/no label true or false. */
const topClause = (name: string, top: string, boolean: boolean) => (boolean ? `${printScoreRef({ name, source: "judge" })}:${top}` : scoreClauseText(name, top, "judge"));

/** Open each of a few turns the judge called `top` with show --turn: they are in scope, so the label names it. */
function readTurnsStep(env: NodeJS.ProcessEnv, top: string, read: LargestTurns, where: string | undefined): NextStep {
  const which = read.turns.length < read.of ? `${read.turns.length} of the ${read.of} turns` : read.of === 1 ? "the turn" : `the ${read.of} turns`;
  return {
    label: `Read ${which} the judge called ${top}, the largest category${scopeText(where)}:`,
    commands: read.turns.map((t) => cliCommand(env, ["show", t.session, "--turn", String(t.turn)])),
  };
}

/**
 * A few turns in scope with the judge label `clause` (READ_TURNS, a seeded sample), found with judge
 * label's own item search (findItems), and how many it found. Undefined when it finds none or
 * can't read them, as off the SQLite index: the read step is then SQL over every judged turn.
 */
async function largestTurns(ctx: Context, env: NodeJS.ProcessEnv, name: string, clause: string, scope: Query | undefined, now: number): Promise<LargestTurns | undefined> {
  // judge-label.ts imports this file, so it loads here, and only when needed.
  const { findItems } = await import("./judge-label.ts");
  let found: Awaited<ReturnType<typeof findItems>>;
  try {
    found = await findItems({ action: "label", env }, ctx, { name, grain: "turn", where: inScope(clause, scope), seed: 0, dryRun: true }, () => now, READ_TURNS);
  } catch (e) {
    if (e instanceof CliError) return undefined;
    throw e;
  }
  const picked = found.refs.flatMap((x) => (x.turn !== undefined ? [{ id: x.session.id, turn: x.turn }] : []));
  if (!picked.length) return undefined;
  picked.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.turn - b.turn));
  const refs = await printedRefs(ctx.index, { whole: picked.map((x) => x.id) });
  return { turns: picked.map((x) => ({ session: refs.whole(x.id), turn: x.turn })), of: found.matched };
}

/**
 * Test a harness edit on the turns the judge called `top`: exp ab --label cuts before each such
 * turn and judges the next turn on avoiding `top`, with and without the edit. --label takes the
 * clause as --where reads it, less its `score.`, so the name and category quote as there. exp ab
 * takes no --where and, with --label, reads every repo: in a scope, the label says so.
 */
function abStep(env: NodeJS.ProcessEnv, name: string, top: string, about: StepContext): NextStep {
  const clause = scoreClauseText(name, top, "judge").slice("score.".length);
  const where = about.where !== undefined ? " (every one, in any repo: exp ab takes no --where)" : ", in any repo,";
  return {
    label: `Edit AGENTS.md or another instructions file, a rule or a skill, then replay the turns the judge called ${top}${where} with and without the edit. This shows the decision points and the cost; without --dry-run it runs them:`,
    commands: [cliCommand(env, ["exp", "ab", "--label", clause, "--dry-run"])],
  };
}

/**
 * The judge category a person would put the most items in (CategoryAgreement.estimate), else the
 * one the judge put the most in: never abstained, and one the judge used, so its items can be read.
 */
function largest(r: AgreementReport): string | undefined {
  const size = (x: AgreementReport["categories"][number]) => x.estimate ?? x.judged;
  const rows = r.categories.filter((x) => x.category !== ABSTAINED && x.judged > 0);
  rows.sort((a, b) => size(b) - size(a) || b.judged - a.judged || (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));
  return rows[0]?.category;
}

/**
 * Label the items in scope the judge has not labelled (judgeMoreWhere), with the categories of the
 * run (runCategories). The command has --dry-run, which shows the count and the cost. None when
 * the judge labelled every item in scope; a label without a command for yes/no labels, which
 * judge extract makes from a prompt the stored labels do not keep.
 */
function labelRestStep(env: NodeJS.ProcessEnv, r: AgreementReport, plan: CheckPlan, about: StepContext): NextStep | undefined {
  if (about.left?.unjudged === 0) return undefined;
  const items = r.grain === "session" ? "sessions" : "turns";
  const rest = `the ${items} the judge has not labelled${scopeText(about.where)}`;
  const where = judgeMoreWhere(r.name, about.scope);
  if (plan.boolean) return { label: `Label ${rest} with the judge extract run you checked, its --type and --prompt, and --where ${quoteArg(where, env)}.`, commands: [] };
  const run = runCategories(env, r, about.config);
  if (run.why) return { label: `Label ${rest} with the judge: ${run.why}.`, commands: [] };
  const args = ["judge", "label", r.name, "--where", where, "--categories", run.categories.join(",")];
  if (r.grain === "turn") args.push("--grain", "turn");
  args.push("--dry-run");
  return {
    label: `Label ${rest}, with ${categoriesText(r, run)}. This shows the count and the cost; with --max-usd <USD> in place of --dry-run it labels them. Pass the flags of the run you checked too (its categories file, --prompt, --model): other settings make a new judge version, which this comparison did not check:`,
    commands: runCommands(run, cliCommand(env, args)),
  };
}

/**
 * The kappa CI's lower bound is below the threshold: label more items in scope by hand, the same number
 * from each category, and compare again (checkCommands, its queue and comparison in the scope, the
 * comparison with the threshold the label names when --threshold gave it).
 * When a person labelled every item the judge put in a category in scope, review create would
 * find none, and the step says so without a command.
 */
function tightenStep(env: NodeJS.ProcessEnv, r: AgreementReport, plan: CheckPlan, about: StepContext): NextStep {
  const item = r.grain === "session" ? "session" : "turn";
  const why = `The kappa CI's lower bound ${fixed(r.kappaCI!.lo)} is below ${r.threshold}`;
  if (plan.open === undefined && about.left?.unchecked === 0) {
    const then = about.left.unjudged ? "label more with the judge first, as above, then check a sample of them" : `capture more sessions${about.where !== undefined ? ", or widen --where" : ""}, then check a sample of them`;
    return { label: `${why}, and a person labelled every ${item} the judge put in a category${scopeText(about.where)}: ${then}.`, commands: [] };
  }
  const label = plan.open !== undefined ? `${why}: label the rest of the ${plan.open} queue, then compare again:` : `${why}: label more ${item}s by hand${scopeText(about.where)}, the same number from each category, then compare again:`;
  return { label, commands: checkCommands(env, withScope(plan, about)) };
}

/** The check plan with the comparison's scope, if it has one: its queue picks only in the scope, and its comparison keeps --where. */
function withScope(plan: CheckPlan, about: StepContext): CheckPlan {
  return about.where !== undefined && about.scope ? { ...plan, scope: { where: about.where, query: about.scope } } : plan;
}

/**
 * What is left to label in scope, found with judge label's own item search (findItems): the items
 * the check's review queue picks from (uncheckedWhere in the scope, less those whose newest judge
 * label is abstained, which review create --stratify leaves out too), and when there are none, the
 * items judge label would label next (judgeMoreWhere). Undefined when they can't be counted, as at
 * turn grain on a store without the turns view: the steps then stay as they were.
 *
 * For a trusted judge (`trusted`) the items judge label would label next count always, and the
 * unchecked ones only with `check`, when a review step may follow.
 */
async function leftToLabel(ctx: Context, env: NodeJS.ProcessEnv, name: string, grain: Grain, scope: Query | undefined, now: number, trusted?: { check: boolean }): Promise<Left | undefined> {
  // judge-label.ts imports this file, so it loads here, and only when needed.
  const { findItems } = await import("./judge-label.ts");
  const items = async (where: string) => {
    try {
      return (await findItems({ action: "label", env }, ctx, { name, grain, where, seed: 0, dryRun: true }, () => now)).all;
    } catch (e) {
      if (e instanceof CliError && e.reason === "not_found") return [];
      throw e;
    }
  };
  try {
    if (trusted) {
      const left: Left = { unjudged: (await items(judgeMoreWhere(name, scope))).length };
      if (trusted.check) left.unchecked = await checkable(await items(inScope(uncheckedWhere(name), scope)));
      return left;
    }
    const unchecked = await checkable(await items(inScope(uncheckedWhere(name), scope)));
    if (unchecked) return { unchecked };
    return { unchecked, unjudged: (await items(judgeMoreWhere(name, scope))).length };
  } catch (e) {
    if (e instanceof CliError) return undefined;
    throw e;
  }

  /** Of the items with no person's label, those whose newest judge label is not abstained. */
  async function checkable(unlabelled: readonly { targetId: string }[]): Promise<number> {
    if (!unlabelled.length) return 0;
    const newest = new Map<string, Score>();
    for (const s of await listScores(ctx.index, { name, source: "judge", target: grain === "session" ? "session" : "event" })) {
      const prev = newest.get(s.targetId);
      if (!prev || s.ts > prev.ts || (s.ts === prev.ts && s.id > prev.id)) newest.set(s.targetId, s);
    }
    return unlabelled.filter((x) => {
      const s = newest.get(x.targetId);
      return s !== undefined && s.value !== ABSTAINED;
    }).length;
  }
}

/** The items in scope with no judge label: the scope's terms, then -has:score.<name>@judge, AND-joined (andQuery). */
function judgeMoreWhere(name: string, scope: Query | undefined): string {
  const unjudged = parseWhere(`-has:${printScoreRef({ name, source: "judge" })}`).root!;
  return printWhere(andQuery(scope ?? {}, unjudged));
}

/** The categories a printed judge label run takes, without abstained. */
interface RunCategories {
  categories: string[];
  /** The score config's categories, or, when it has fewer than two, the values the judge and the people used. */
  from: "config" | "labels";
  /** What judge label needs and the score config lacks (the categories, and abstained), and the score config command that adds it. */
  add?: string[];
  first?: string;
  /** Why no run can be printed. */
  why?: string;
}

/**
 * The categories to label with: the score config's, without abstained. When it has fewer than two,
 * or there is none, the values the judge and the people used. judge label refuses a run whose
 * categories, or abstained, the config lacks, so `first` adds them; a config over its limit, or
 * fewer than two categories, is a `why` instead.
 */
function runCategories(env: NodeJS.ProcessEnv, r: AgreementReport, config: ScoreConfig | undefined): RunCategories {
  if (config && config.dataType !== "categorical") return { categories: [], from: "config", why: `the ${r.name} score config is ${config.dataType}, and judge label stores categories` };
  const have = config?.categories ?? [];
  const own = have.filter((x) => x !== ABSTAINED);
  const out: RunCategories = own.length >= 2 ? { categories: own, from: "config" } : { categories: [...new Set(r.categories.map((x) => x.category))].filter((x) => x !== ABSTAINED), from: "labels" };
  if (out.categories.length < 2) {
    const given = out.categories.length ? `only ${out.categories[0]}` : "none";
    out.why = `judge label needs two categories or more, and ${config ? `the ${r.name} score config and ` : ""}the labels give ${given} besides ${ABSTAINED}`;
    return out;
  }
  if (!config) {
    if (out.categories.length + 1 > MAX_CATEGORIES) out.why = `judge label takes at most ${MAX_CATEGORIES - 1} categories, and the labels give ${out.categories.length}`;
    return out;
  }
  const add = [...out.categories, ABSTAINED].filter((x) => !have.includes(x));
  const run = labelCategories(env, config, out.categories);
  if (run.over !== undefined) out.why = `adding ${add.join(", ")} would give the ${r.name} score config ${run.over} categories, over its limit of ${MAX_CATEGORIES}`;
  else if (run.first) {
    out.add = add;
    out.first = run.first;
  }
  return out;
}

/** A printed run's commands: the score config step it needs first, if any, then the run. */
const runCommands = (run: RunCategories, cmd: string): string[] => (run.first ? [run.first, cmd] : [cmd]);

/** Where the categories of a printed run come from, and the score config change it needs first, as label text. */
function categoriesText(r: AgreementReport, run: RunCategories): string {
  const from = run.from === "config" ? `the categories of the ${r.name} score config` : "the categories the judge and the people used";
  return run.add ? `${from} (first add ${run.add.join(", ")} to the score config: judge label needs ${run.add.length === 1 ? "it" : "them"} there)` : from;
}

/**
 * A person labelled every item in scope the judge put in a category, so the check's review queue
 * would find none: label more items in scope with the judge first. The command has --dry-run, which
 * shows the count and the cost; with --max-usd in its place judge label labels them and prints
 * the check's steps. When the judge labelled every item in scope too, nothing is left, and the
 * step says so without a command.
 */
function judgeMoreStep(env: NodeJS.ProcessEnv, r: AgreementReport, about: StepContext): NextStep {
  const item = r.grain === "session" ? "session" : "turn";
  const done = `A person labelled every ${item} the judge put in a category`;
  if (about.left?.unjudged === 0) {
    return { label: `${done}, and the judge labelled every ${item}${scopeText(about.where)}: nothing is left to label. Capture more sessions${about.where !== undefined ? ", or widen --where" : ""}, then compare again.`, commands: [] };
  }
  const run = runCategories(env, r, about.config);
  const inWhere = `${done}${scopeText(about.where)}`;
  if (run.why) return { label: `${inWhere}. Label more ${item}s with the judge first: ${run.why}.`, commands: [] };
  const args = ["judge", "label", r.name, "--where", judgeMoreWhere(r.name, about.scope), "--categories", run.categories.join(",")];
  if (r.grain === "turn") args.push("--grain", "turn");
  args.push("--dry-run");
  return {
    label: `${inWhere}. Label more ${item}s with the judge first, with ${categoriesText(r, run)}. This shows the count and the cost; with --max-usd <USD> in place of --dry-run it labels them and prints how to check a sample by hand. Pass the flags of the run you are checking too (its categories file, --prompt, --model): other settings make a new judge version, and the comparison counts only the newest run's labels:`,
    commands: runCommands(run, cliCommand(env, args)),
  };
}

/**
 * Read the items the judge called one category and a person another, in the comparison's scope:
 * the sessions by query, the scope AND-joined to it (inScope). At turn grain, each example turn
 * with show --turn (numberTurns); the examples come from the scoped report, so they are in scope.
 * Without turn numbers, as off the SQLite index, the turns by SQL over every judged turn (a turn's
 * labels are on its prompt event).
 */
function confusedStep(env: NodeJS.ProcessEnv, r: AgreementReport, top: ConfusionPair, about: StepContext): NextStep {
  const pair = `the judge called ${top.judge} and a person called ${top.human}`;
  if (r.grain === "turn") {
    const turns = top.examples.flatMap((e) => (e.sessionId !== undefined && e.turn !== undefined ? [{ sessionId: e.sessionId, turn: e.turn }] : []));
    if (!turns.length) return { label: `Read the turns ${pair}:`, commands: [cliCommand(env, ["sql", confusedTurnsSql(r.name, top.judge, top.human)])] };
    const which = turns.length < top.count ? `${turns.length} of the ${top.count} turns` : top.count === 1 ? "the turn" : `the ${top.count} turns`;
    return { label: `Read ${which} ${pair}:`, commands: turns.map((t) => cliCommand(env, ["show", wholeRef(t.sessionId), "--turn", String(t.turn)])) };
  }
  const where = inScope(`${scoreClauseText(r.name, top.judge, "judge")} ${scoreClauseText(r.name, top.human, "human")}`, about.scope);
  return { label: `Read the sessions ${pair}:`, commands: [cliCommand(env, ["sessions", "--where", where])] };
}

/**
 * At turn grain, the number of each confusion example's turn, as show --turn takes it: both read
 * turnPrompts (judge-label.ts), over the sessions in the examples only. The examples of each --by
 * group get theirs too. Off the SQLite index (unsupported_store), or on any error reading the
 * turns, the examples keep no number.
 */
async function numberTurns(ctx: Context, r: AgreementReport): Promise<void> {
  const examples = [r, ...(r.groups ?? [])].flatMap((g) => g.confusions.flatMap((x) => x.examples));
  const ids = [...new Set(examples.flatMap((e) => (e.sessionId !== undefined ? [e.sessionId] : [])))];
  if (!ids.length) return;
  try {
    // judge-label.ts imports this file, so it loads here, and only when needed.
    const { turnPrompts } = await import("./judge-label.ts");
    const sessions = (await Promise.all(ids.map((id) => ctx.index.getSession(id)))).filter((s) => s !== undefined);
    const prompts = await turnPrompts(ctx, sessions, "judge agreement");
    for (const e of examples) {
      const turn = e.sessionId !== undefined ? prompts.get(e.sessionId)?.find((t) => t.promptId === e.targetId)?.turn : undefined;
      if (turn !== undefined) e.turn = turn;
    }
  } catch {
    // The step reads the turns by SQL instead, and the report names each example's event.
  }
}

/**
 * The turns whose prompt event has a judge label `judge` and a person's label `human` under
 * `name`, as one SELECT on the turns view. It returns prompt_event_id, so saved with sql --save
 * it picks those turns as sql:<name> in judge label --grain turn or review create --grain turn.
 */
function confusedTurnsSql(name: string, judge: string, human: string): string {
  const labelled = (source: ScoreSource, value: string) => `prompt_event_id IN (SELECT target_id FROM scores WHERE target = 'event' AND name = ${lit(name)} AND source = ${lit(source)} AND string_value = ${lit(value)})`;
  return `SELECT session_id, turn, prompt_event_id, prompt FROM turns WHERE ${labelled("judge", judge)} AND ${labelled("human", human)} ORDER BY session_id, turn`;
}

/** A SQL string literal. */
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** A judge label's value on the scores table: a yes/no label is stored as 1 or 0 in value, a category in string_value. */
const judgeValueSql = (boolean: boolean) => (boolean ? "CASE WHEN value <> 0 THEN 'true' ELSE 'false' END" : "string_value");

/** How many turns the judge put in each category: its labels of `name` on prompt events, most first. */
function countTurnsSql(name: string, boolean: boolean): string {
  return `SELECT ${judgeValueSql(boolean)} AS category, COUNT(DISTINCT target_id) AS turns FROM scores WHERE target = 'event' AND name = ${lit(name)} AND source = 'judge' GROUP BY 1 ORDER BY 2 DESC, 1`;
}

/** The turns whose prompt event has a judge label `value` under `name`, as confusedTurnsSql lists them. */
function labelledTurnsSql(name: string, value: string, boolean: boolean): string {
  return `SELECT session_id, turn, prompt_event_id, prompt FROM turns WHERE prompt_event_id IN (SELECT target_id FROM scores WHERE target = 'event' AND name = ${lit(name)} AND source = 'judge' AND ${judgeValueSql(boolean)} = ${lit(value)}) ORDER BY session_id, turn`;
}

/**
 * Label again with sharper definitions, on the items the judge labelled in the comparison's
 * scope: has:score.<name>@judge AND-joined to the scope as parsed (andQuery), so an OR or a
 * negation in it keeps its meaning. The scope's sort: and limit: stay: judge label then takes the
 * first N judged sessions in that order, which hold every judged session the comparison read.
 * The command names its categories (runCategories); the label says how to pass definitions.
 *
 * At turn grain judge label checks the has: term against each turn's own labels, so the command
 * labels the judged turns again and no other turn of their sessions. A scope that puts a
 * score.<name> term in an OR or a negation with other keys makes judge label exit 2 there. The
 * label says to check the count with --dry-run first.
 */
function relabelStep(env: NodeJS.ProcessEnv, r: AgreementReport, plan: CheckPlan, about: StepContext): NextStep {
  const run = runCategories(env, r, about.config);
  if (run.why) return { label: `Then label again with sharper definitions: ${run.why}.`, commands: [] };
  const judged = parseWhere(`has:${printScoreRef({ name: r.name, source: "judge" })}`).root!;
  const where = printWhere(andQuery({ ...about.scope, root: judged }, about.scope?.root));
  const args = ["judge", "label", r.name, "--where", where, "--categories", run.categories.join(",")];
  if (r.grain === "turn") args.push("--grain", "turn");
  args.push("--max-usd", "1");
  const names = plan.config ? ` Keep the category names of the ${r.name} score config, or add new ones to it with score config first.` : "";
  return {
    label: `Then label again with ${categoriesText(r, run)}. To sharpen their definitions, pass a categories file with --categories-file in place of --categories: judge discover --json writes one, or write one by hand.${names} Add --dry-run to see the count and the cost first:`,
    commands: runCommands(run, cliCommand(env, args)),
  };
}

/** --by: one row for each judge version or month, oldest first. */
function renderGroups(c: CommandContext, r: AgreementReport): void {
  const { out } = c;
  const items = r.grain === "session" ? "sessions" : "turns";
  const newest = new Set(r.versions?.filter((v) => v.newest).map((v) => v.version));
  out.print(r.by === "version" ? `Agreement on ${r.name} for each judge version, by ${r.grain}:` : `Agreement on ${r.name} for each month the judge's labels were stored (UTC), by ${r.grain}:`);
  out.table(
    [r.by === "version" ? "VERSION" : "MONTH", "JUDGED", "COMPARED", "AGREEMENT", "KAPPA", "CI", "VERDICT"],
    (r.groups ?? []).map((g) => [
      r.by === "version" ? `${g.version ?? "(no version)"}${newest.has(g.version ?? null) ? " (newest)" : ""}` : (g.month ?? ""),
      String(g.judged),
      String(g.n),
      pct(g.agreement),
      g.kappa === undefined ? "-" : fixed(g.kappa),
      g.kappaCI ? `${fixed(g.kappaCI.lo)} to ${fixed(g.kappaCI.hi)}` : "-",
      g.verdict,
    ]),
    { keep: ["VERSION"] },
  );
  out.print(`  JUDGED counts the ${items} whose judge label is in the row; COMPARED, those a person labelled too.`);
  out.print("");
}

async function render(c: CommandContext, ctx: Context, r: AgreementReport): Promise<void> {
  const { out } = c;
  const items = r.grain === "session" ? "sessions" : "turns";
  const ref = await shortener(ctx.index);
  out.print(`Agreement on ${r.name}, by ${r.grain}: ${r.n} compared of ${r.judged} judged, ${plural(r.people, "person", "people")}`);
  out.print(`  agreement  ${pct(r.agreement)}`);
  const ci = r.kappaCI ? ` (${Math.round(r.kappaCI.level * 100)}% CI ${fixed(r.kappaCI.lo)} to ${fixed(r.kappaCI.hi)})` : "";
  out.print(`  kappa      ${r.kappa === undefined ? "undefined" : fixed(r.kappa)}${ci}`);
  if (r.weighted) out.print("  Weighted: each item counts JUDGED / JUDGE times, so the numbers stand for every item the judge labelled.");
  out.print("");
  out.table(
    ["CATEGORY", "JUDGED", "JUDGE", "PERSON", "PRECISION", "RECALL"],
    r.categories.map((x) => [x.category, String(x.judged), String(x.judge), String(x.human), pct(x.precision), pct(x.recall)]),
  );
  renderEstimates(c, r);
  if (r.confusions.length) {
    out.print("");
    out.print("Confused most (the judge said, a person said):");
    const shown = r.confusions.slice(0, 5);
    const width = Math.max(...shown.map((x) => `${x.judge} -> ${x.human}`.length));
    for (const x of shown) {
      const e = x.examples[0]!;
      const at = r.grain !== "turn" ? "" : e.turn !== undefined ? `, turn ${e.turn}` : `, event ${e.targetId}`;
      const example = e.sessionId !== undefined ? `session ${ref(e.sessionId)}${at}` : `event ${e.targetId}`;
      out.print(`  ${`${x.judge} -> ${x.human}`.padEnd(width)}  ${String(x.count).padStart(3)}  e.g. ${example}`);
    }
    if (r.confusions.length > shown.length) out.print(`  ${r.confusions.length - shown.length} more pairs (--json lists them all)`);
  }
  const ex = r.excluded;
  if (ex) {
    const parts = [
      ex.judgeAbstained ? `${ex.judgeAbstained} the judge abstained on` : "",
      ex.humanAbstained ? `${ex.humanAbstained} every person marked ${ABSTAINED}` : "",
      ex.tied ? `${ex.tied} with a tie between people` : "",
      ex.noJudge ? `${ex.noJudge} the judge did not label` : "",
      ex.olderVersion ? `${ex.olderVersion} with a judge label from an older version` : "",
    ].filter(Boolean);
    out.print("");
    out.print(`Left out of ${plural(Object.values(ex).reduce((a, b) => a + (b ?? 0), 0), "labelled item")}: ${parts.join(", ")}.`);
  }
  if (r.abstained) out.print(`The judge abstained on ${r.abstained} of ${r.judged} ${items}; they are not in kappa or the estimates.`);
  if (r.outside) {
    const config = (await listScoreConfigs(ctx.index)).find((x) => x.name === r.name);
    out.print(outsideText(r, r.outside, new Set(config?.dataType === "categorical" ? config.categories : [])));
  }
  out.print("");
  const k = r.kappa === undefined ? "undefined" : fixed(r.kappa);
  // κ clears the threshold, but a category the person mostly contradicts keeps it from trusted.
  const weak = r.verdict === "not-trusted" && r.kappa !== undefined && r.kappa >= r.threshold ? weakCategories(r.categories) : [];
  const verdict =
    r.verdict === "trusted"
      ? `${out.style("✓", "green")} Trusted: kappa ${k} is at or above ${r.threshold}, on ${r.n} ${items} (at least ${r.minN})`
      : r.verdict === "not-trusted"
        ? `${out.style("✗", "red")} Not trusted: kappa ${k} ${weak.length ? `is at or above ${r.threshold}, but ${weak.map(weakCategoryText).join(", and ")}` : `is below ${r.threshold}`}; count by the estimates above, not by the judge's labels`
        : r.verdict === "too-few"
          ? `${out.style("!", "yellow")} Too few to tell: ${r.n} ${items} have both labels, and the threshold (kappa ${r.threshold}) needs at least ${r.minN}`
          : `${out.style("!", "yellow")} Can't tell: kappa is undefined, since the judge and the people each used one category only`;
  out.print(verdict);
  if (r.verdict === "trusted") for (const reason of r.reasons) out.print(`  ${reason}`);
  if (r.confused) out.print(`  Confused most: ${r.confused.map((x) => `${x.categories[0]} and ${x.categories[1]} (${x.count})`).join(", ")}. Merge each pair into one category, or sharpen their definitions in the categories file.`);
}

/**
 * How many of the judged items a person would put in each category, estimated from the checks
 * (CategoryAgreement.estimate), beside the judge's own count. Rounded here only. A judge category
 * with no check is named: its items are not in the estimates.
 */
function renderEstimates(c: CommandContext, r: AgreementReport): void {
  const { out } = c;
  const rows = r.categories.filter((x) => x.estimate !== undefined && x.estimateCI !== undefined);
  if (!rows.length) return;
  const item = r.grain === "session" ? "session" : "turn";
  const covered = r.judged - (r.abstained ?? 0) - (r.unchecked ?? 0);
  // Either every judge category with checks was checked in full, and each estimate is exact, or each has a CI.
  const drawn = rows.some((x) => x.estimateCI!.iters > 0);
  out.print("");
  out.print(`Estimated ${item}s in each category, from ${plural(r.n, "check")} of ${covered} judged${drawn ? ` (${Math.round(rows[0]!.estimateCI!.level * 100)}% CI)` : ""}:`);
  const cells = rows.map((x) => [
    x.category,
    String(Math.round(x.estimate!)),
    drawn ? `(${Math.round(x.estimateCI!.lo)} to ${Math.round(x.estimateCI!.hi)})` : "(exact)",
    `judge said ${x.judged}${x.judged > 0 && x.judge === 0 ? ", none checked" : ""}`,
  ]);
  const width = (i: number) => Math.max(...cells.map((row) => row[i]!.length));
  const [w0, w1, w2] = [width(0), width(1), width(2)];
  for (const [name, est, ci, said] of cells) out.print(`  ${name!.padEnd(w0)}  ${est!.padStart(w1)}  ${ci!.padEnd(w2)}  ${said}`);
  if (r.unchecked) {
    const none = r.categories.filter((x) => x.judged > 0 && x.judge === 0).map((x) => `${x.category} (${x.judged})`);
    out.print(`  Not in the estimates: ${plural(r.unchecked, item)} the judge put in ${none.join(", ")}, with no check yet. A check queue (review create --stratify) takes some from every category.`);
  }
}

/**
 * The values only people gave, and what to do: add a value the score config lacks (`kept`) to the
 * categories; a value the config has goes in --categories, defined so the judge can pick it.
 */
function outsideText(r: AgreementReport, outside: NonNullable<AgreementReport["outside"]>, kept: ReadonlySet<string>): string {
  const values = outside.map((x) => `${x.value} (${x.count})`).join(", ");
  const lack = outside.filter((x) => !kept.has(x.value)).map((x) => x.value);
  const have = outside.filter((x) => kept.has(x.value)).map((x) => x.value);
  const them = have.length === 1 ? "it" : "them";
  const todo = !have.length
    ? "add them to the categories, or define them so the judge can pick them"
    : `${lack.length ? `add ${lack.join(", ")} to the categories; ` : ""}the ${r.name} score config has ${lack.length ? have.join(", ") : them} already, so label again with ${them} in --categories, defined so the judge can pick ${them}`;
  return `People gave values the judge never gave: ${values}. They count as disagreements: ${todo}.`;
}
