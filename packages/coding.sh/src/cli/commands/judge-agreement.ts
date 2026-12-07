// coding.sh judge agreement <name> [--where <QUERY>] [--grain session|turn] [--threshold K] [--min-n N]:
// the labels judge label stored under <name> against a person's labels of the same name, on
// the sessions or turns that have both (src/judge/agreement.ts). It exits 0 only when the
// judge is trusted, as judge calibrate does.
//
// With no labels from a person yet, it prints how to get some: a score config for the label,
// a review queue of sessions stratified by the judge's label (review create --stratify), and
// the review commands. judge label prints the same steps after a run.
import type { Context } from "../../core/context.ts";
import { shortener } from "../../core/session-ref.ts";
import type { IndexStore, SessionFilter } from "../../core/types.ts";
import { agreement, readLabels, type AgreementOptions, type AgreementReport, type Grain, type ReadLabelsOptions } from "../../judge/agreement.ts";
import { ABSTAINED } from "../../judge/label.ts";
import { findSessions } from "../../query/run.ts";
import { parseWhere, printScoreRef, scopesSubagents, scoreClauseText } from "../../query/where.ts";
import { QUEUE_NAME_RE, queueConfigs } from "../../scores/review.ts";
import { hasScores, listScoreConfigs, NAME_RE } from "../../scores/scores.ts";
import { positiveInt, UsageError } from "../args.ts";
import { num, queryCliError, str, withContext } from "../common.ts";
import { cliCommand, quoteArg } from "../next-steps.ts";
import { CliError, plural } from "../output.ts";
import type { CommandContext } from "../types.ts";

/** Labels to ask a person for: 30, or 5 per category when there are more than 6. */
export const checkSampleSize = (categories: number) => Math.max(30, 5 * categories);

export interface CheckPlan {
  name: string;
  grain: Grain;
  /** The judge's categories. */
  categories: readonly string[];
  /** Whether a score config named `name` exists (a person's labels need one). */
  config: boolean;
  /** The review queue to make (checkQueue). */
  queue: string;
  /** A review queue for this label with items left to label (openQueue): the steps go on with it instead of making one. */
  open?: string;
}

/** The SQL that picks a sample of the judge's labelled turns, the same number from each category, without showing the label. */
export function turnSampleSql(name: string, perCategory: number): string {
  return `SELECT t.session_id, t.turn, t.prompt, j.target_id AS event FROM (SELECT target_id, row_number() OVER (PARTITION BY string_value ORDER BY random()) AS r FROM scores WHERE target = 'event' AND name = '${name}' AND source = 'judge' AND string_value <> '${ABSTAINED}') j JOIN turns t ON t.prompt_event_id = j.target_id WHERE j.r <= ${perCategory} ORDER BY random()`;
}

/**
 * The commands that get a person's labels on a sample of the judged items, the same number from
 * each of the judge's categories, and then compare: the score config (when there is none), then
 * a stratified review queue of sessions, or for turns a SQL sample and score add, then judge agreement.
 */
export function checkCommands(env: NodeJS.ProcessEnv, p: CheckPlan): string[] {
  const out: string[] = [];
  if (!p.config) out.push(cliCommand(env, ["score", "config", p.name, "--type", "categorical", "--categories", [...p.categories, ABSTAINED].join(",")]));
  const n = checkSampleSize(p.categories.length);
  if (p.grain === "session" && p.open !== undefined) {
    out.push(cliCommand(env, ["review", "next", p.open]));
    out.push(cliCommand(env, ["judge", "agreement", p.name]));
  } else if (p.grain === "session") {
    out.push(cliCommand(env, ["review", "create", p.queue, "--where", `has:${printScoreRef({ name: p.name, source: "judge" })}`, "--config", p.name, "--sample", String(n), "--stratify", p.name]));
    out.push(cliCommand(env, ["review", "next", p.queue]));
    out.push(cliCommand(env, ["judge", "agreement", p.name]));
  } else {
    out.push(cliCommand(env, ["sql", turnSampleSql(p.name, Math.ceil(n / Math.max(1, p.categories.length)))]));
    out.push(`${cliCommand(env, ["score", "add"])} event:<EVENT> ${quoteArg(p.name, env)} <VALUE>`);
    out.push(cliCommand(env, ["judge", "agreement", p.name, "--grain", "turn"]));
  }
  return out;
}

/** A name for the check's review queue that no queue has yet: <name>-check, then <name>-check-2 and on. */
export async function checkQueue(index: IndexStore, name: string): Promise<string> {
  const base = `${name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+/, "").slice(0, 54) || "label"}-check`;
  const taken = new Set((await index.listReviewQueues?.())?.map((q) => q.name) ?? []);
  let queue = base;
  for (let i = 2; taken.has(queue); i++) queue = `${base}-${i}`;
  return QUEUE_NAME_RE.test(queue) ? queue : base;
}

/** The newest review queue that scores this label and still has pending items, if any. */
export async function openQueue(index: IndexStore, name: string): Promise<string | undefined> {
  if (!index.listReviewQueues || !index.listReviewItems) return undefined;
  const queues = (await index.listReviewQueues()).filter((q) => queueConfigs(q).includes(name)).sort((a, b) => b.createdAt - a.createdAt);
  for (const q of queues) if ((await index.listReviewItems(q.name)).some((it) => it.status === "pending")) return q.name;
  return undefined;
}

const pct = (x: number | undefined) => (x === undefined ? "-" : `${Math.round(x * 100)}%`);
const fixed = (x: number) => x.toFixed(2);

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

  return withContext(c, async (ctx) => {
    if (!hasScores(ctx.index)) throw new CliError(`the ${ctx.index.kind} store does not keep scores, so it has no labels to compare`, { reason: "unsupported_store", next: ["Use the default SQLite store"] });
    const sessions = where !== undefined ? await sessionsIn(ctx, where) : undefined;
    const readOpts: ReadLabelsOptions = { name };
    if (rawGrain) readOpts.grain = rawGrain as Grain;
    if (sessions) readOpts.sessions = sessions;
    const read = await readLabels(ctx.index, readOpts);
    const { grain } = read;
    const items = grain === "session" ? "sessions" : "turns";
    const scope = where !== undefined ? ` in the sessions ${JSON.stringify(where)} matches` : "";
    if (!read.judge.length) {
      const other = ["judge", "agreement", name, "--grain", grain === "session" ? "turn" : "session"];
      if (where !== undefined) other.push("--where", where);
      const next = read.otherGrain
        ? [`${name} has ${plural(read.otherGrain, "judge label")} on ${grain === "session" ? "turns" : "sessions"}:`, cliCommand(env, other)]
        : ["Label them with a model first, e.g.:", `${cliCommand(env, ["judge", "label", name])} --where '<QUERY>' --categories <A,B,C>${grain === "turn" ? " --grain turn" : ""} --max-usd 1`];
      throw new CliError(`No ${items} have a judge label named ${JSON.stringify(name)}${scope}`, { reason: "not_found", next });
    }

    const opts: AgreementOptions = { name, grain };
    if (threshold !== undefined) opts.threshold = threshold;
    if (minN !== undefined) opts.minN = minN;
    const report = agreement(read.judge, read.human, opts);
    const configs = await listScoreConfigs(ctx.index);
    const judgeCategories = report.categories.filter((x) => x.judged > 0).map((x) => x.category);
    const plan: CheckPlan = { name, grain, categories: judgeCategories, config: configs.some((x) => x.name === name), queue: await checkQueue(ctx.index, name) };
    const open = grain === "session" ? await openQueue(ctx.index, name) : undefined;
    if (open !== undefined) plan.open = open;

    const next = nextSteps(env, report, plan);
    if (out.json) {
      out.data(next.length ? { ...report, next: next.flatMap((s) => s.commands) } : report);
      return report.verdict === "trusted" ? 0 : 1;
    }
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
async function sessionsIn(ctx: Context, where: string): Promise<Set<string>> {
  try {
    const q = parseWhere(where, { now: Date.now() });
    const filter: SessionFilter = scopesSubagents(q.root) ? {} : { parentSessionId: null };
    const findOpts: { filter: SessionFilter; limit?: number } = { filter };
    if (q.limit !== undefined) findOpts.limit = q.limit;
    return new Set((await findSessions(ctx.index, q, findOpts)).sessions.map((s) => s.id));
  } catch (e) {
    throw queryCliError(e, where);
  }
}

/** What to do after the report: when κ is low, read the confused items and sharpen or merge categories; with too few, label more. */
function nextSteps(env: NodeJS.ProcessEnv, r: AgreementReport, plan: CheckPlan): { label: string; commands: string[] }[] {
  const steps: { label: string; commands: string[] }[] = [];
  if (r.verdict === "not-trusted") {
    const top = r.confusions[0];
    if (top && r.grain === "session") {
      steps.push({ label: `Read the sessions the judge called ${top.judge} and a person called ${top.human}:`, commands: [cliCommand(env, ["sessions", "--where", `${scoreClauseText(r.name, top.judge, "judge")} ${scoreClauseText(r.name, top.human, "human")}`])] });
    }
    steps.push({ label: "Then sharpen the definitions in a categories file (judge discover --json writes one) and label again:", commands: [`${cliCommand(env, ["judge", "label", r.name])} --where '<QUERY>' --categories-file categories.json${r.grain === "turn" ? " --grain turn" : ""} --max-usd 1`] });
  } else if (r.verdict === "too-few" || r.verdict === "undefined") {
    const items = r.grain === "session" ? "sessions" : "turns";
    const label =
      plan.open !== undefined
        ? `Label the rest of the ${plan.open} queue, then compare${r.n ? " again" : ""}:`
        : r.verdict === "undefined"
          ? "Label items from more of the judge's categories, then compare again:"
          : r.n === 0
            ? `Label a sample of ${items} by hand, the same number from each of the judge's categories, then compare:`
            : `Label more ${items}, the same number from each category, then compare again:`;
    steps.push({ label, commands: checkCommands(env, plan) });
  }
  return steps;
}

async function render(c: CommandContext, ctx: Context, r: AgreementReport): Promise<void> {
  const { out } = c;
  const items = r.grain === "session" ? "sessions" : "turns";
  const ref = await shortener(ctx.index);
  out.print(`Agreement on ${r.name}, by ${r.grain}: ${r.n} compared of ${r.judged} judged, ${plural(r.people, "person", "people")}`);
  out.print(`  agreement  ${pct(r.agreement)}`);
  const ci = r.kappaCI ? ` (${Math.round(r.kappaCI.level * 100)}% CI ${fixed(r.kappaCI.lo)} to ${fixed(r.kappaCI.hi)})` : "";
  out.print(`  kappa      ${r.kappa === undefined ? "undefined" : fixed(r.kappa)}${ci}`);
  if (r.weighted) out.print("  Weighted: the sample takes the same number from each category, so each item counts JUDGED / JUDGE times.");
  out.print("");
  out.table(
    ["CATEGORY", "JUDGED", "JUDGE", "PERSON", "PRECISION", "RECALL"],
    r.categories.map((x) => [x.category, String(x.judged), String(x.judge), String(x.human), pct(x.precision), pct(x.recall)]),
  );
  if (r.confusions.length) {
    out.print("");
    out.print("Confused most (the judge said, a person said):");
    const shown = r.confusions.slice(0, 5);
    const width = Math.max(...shown.map((x) => `${x.judge} -> ${x.human}`.length));
    for (const x of shown) {
      const e = x.examples[0]!;
      const example = e.sessionId !== undefined ? `session ${ref(e.sessionId)}${r.grain === "turn" ? `, event ${e.targetId}` : ""}` : `event ${e.targetId}`;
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
    ].filter(Boolean);
    out.print("");
    out.print(`Left out of ${plural(Object.values(ex).reduce((a, b) => a + (b ?? 0), 0), "labelled item")}: ${parts.join(", ")}.`);
  }
  if (r.abstained) out.print(`The judge abstained on ${r.abstained} of ${r.judged} ${items}; they are not in kappa.`);
  if (r.outside) out.print(`People gave values the judge never gave: ${r.outside.map((x) => `${x.value} (${x.count})`).join(", ")}. They count as disagreements: add them to the categories, or define them so the judge can pick them.`);
  out.print("");
  const k = r.kappa === undefined ? "undefined" : fixed(r.kappa);
  const verdict =
    r.verdict === "trusted"
      ? `${out.style("✓", "green")} Trusted: kappa ${k} is at or above ${r.threshold}, on ${r.n} ${items} (at least ${r.minN})`
      : r.verdict === "not-trusted"
        ? `${out.style("✗", "red")} Not trusted: kappa ${k} is below ${r.threshold}; the counts by label are not yet a stand-in for yours`
        : r.verdict === "too-few"
          ? `${out.style("!", "yellow")} Too few to tell: ${r.n} ${items} have both labels, and the threshold (kappa ${r.threshold}) needs at least ${r.minN}`
          : `${out.style("!", "yellow")} Can't tell: kappa is undefined, since the judge and the people each used one category only`;
  out.print(verdict);
  if (r.verdict === "trusted") for (const reason of r.reasons) out.print(`  ${reason}`);
  if (r.confused) out.print(`  Confused most: ${r.confused.map((x) => `${x.categories[0]} and ${x.categories[1]} (${x.count})`).join(", ")}. Merge each pair into one category, or sharpen their definitions in the categories file.`);
}
