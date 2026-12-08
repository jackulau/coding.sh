// judge agreement on a number field (src/judge/number-agreement.ts): how far the judge's numbers
// are from people's, with a verdict against a tolerance, in place of kappa. agreementResult in
// judge-agreement.ts reads the scores and calls numberResult when the score config is numeric or
// every value in scope is a number; the judge_agreement MCP tool gets the same report.
//
// The steps: with too few items, the check queue a person scores (numberCheckCommands, which judge
// extract --type number prints too), in the --where scope; when the numbers are not close, or there
// is no tolerance, show on the session where they differ most (the report lists the items furthest
// apart, in scope); when they are close, none.
import { wholeRef } from "../../core/session-ref.ts";
import type { Score, ScoreConfig } from "../../core/types.ts";
import type { Grain } from "../../judge/agreement.ts";
import { defaultTolerance, numberAgreement, round, type NumberAgreementOptions, type NumberAgreementReport } from "../../judge/number-agreement.ts";
import { parseWhere, printScoreRef, type Query } from "../../query/where.ts";
import { cliCommand } from "../next-steps.ts";
import { plural } from "../output.ts";
import type { CommandContext } from "../types.ts";
import { gateArgs, inScope, type NextStep } from "./judge-agreement.ts";

/** How many items the check of a number field asks a person to score. */
export const NUMBER_CHECK_SAMPLE = 30;

/** How many of the report's furthest items the text prints; --json has them all. */
const FURTHEST_SHOWN = 10;

export interface NumberCheckPlan {
  name: string;
  grain: Grain;
  /** Whether a score config named `name` exists (a person's scores need one). */
  config: boolean;
  /** The bounds the score config gets when there is none. */
  min?: number;
  max?: number;
  /** The review queue to make (checkQueue). */
  queue: string;
  /** A review queue for this field with items left to score (openQueue): the steps go on with it. */
  open?: string;
  /** --tolerance as given: the comparison step passes it on. */
  tolerance?: number;
  /** --min-n as given: the comparison step passes it on, and the queue samples at least this many items. */
  minN?: number;
  /** The comparison's --where, as given and parsed: the review queue picks only in it, and the comparison after reads it. */
  scope?: { where: string; query: Query };
}

/**
 * The commands that get a person's numbers on a sample of the items the judge scored, then
 * compare: a numeric score config (when there is none), a review queue of the items with a judge
 * number and no person's (or review next on an open one), and judge agreement. With a scope, the
 * queue picks only in it, and the comparison reads only it. The comparison keeps --tolerance and
 * --min-n, and the queue samples at least --min-n items.
 */
export function numberCheckCommands(env: NodeJS.ProcessEnv, p: NumberCheckPlan): string[] {
  const out: string[] = [];
  if (!p.config) {
    const bounds: string[] = [];
    if (p.min !== undefined) bounds.push("--min", String(p.min));
    if (p.max !== undefined) bounds.push("--max", String(p.max));
    out.push(cliCommand(env, ["score", "config", p.name, "--type", "numeric", ...bounds]));
  }
  const turn = p.grain === "turn" ? ["--grain", "turn"] : [];
  if (p.open !== undefined) out.push(cliCommand(env, ["review", "next", p.open]));
  else {
    const unchecked = `has:${printScoreRef({ name: p.name, source: "judge" })} -has:${printScoreRef({ name: p.name, source: "human" })}`;
    const where = p.scope ? inScope(unchecked, p.scope.query) : unchecked;
    out.push(cliCommand(env, ["review", "create", p.queue, ...turn, "--where", where, "--config", p.name, "--sample", String(Math.max(NUMBER_CHECK_SAMPLE, p.minN ?? 0))]));
    out.push(cliCommand(env, ["review", "next", p.queue]));
  }
  const compare = ["judge", "agreement", p.name, ...turn, ...gateArgs(p)];
  if (p.scope) compare.push("--where", p.scope.where);
  out.push(cliCommand(env, compare));
  return out;
}

export interface NumberRequest {
  name: string;
  grain: Grain;
  judge: readonly Score[];
  human: readonly Score[];
  config: ScoreConfig | undefined;
  where: string | undefined;
  /** --tolerance; default 10% of the score config's range when it has both bounds. */
  tolerance?: number;
  minN?: number;
  queue: string;
  open: string | undefined;
}

/** The report on a number field and the steps after it. */
export function numberResult(env: NodeJS.ProcessEnv, req: NumberRequest): { report: NumberAgreementReport; next: NextStep[] } {
  const opts: NumberAgreementOptions = { name: req.name, grain: req.grain };
  const tolerance = req.tolerance ?? defaultTolerance(req.config);
  if (tolerance !== undefined) opts.tolerance = tolerance;
  if (req.minN !== undefined) opts.minN = req.minN;
  const report = numberAgreement(req.judge, req.human, opts);
  return { report, next: numberSteps(env, report, req) };
}

function numberSteps(env: NodeJS.ProcessEnv, r: NumberAgreementReport, req: NumberRequest): NextStep[] {
  const item = r.grain === "session" ? "session" : "turn";
  if (r.verdict === "too-few") {
    // Every judged item has a person's number: a check queue would find nothing to pick.
    if (req.open === undefined && r.unchecked === 0) {
      return [{ label: `A person scored every ${item} the judge scored${scopeText(req.where)}. Extract ${r.name} from more ${item}s with judge extract, with the same --type number and --prompt, then compare again.`, commands: [] }];
    }
    const scope = scopeText(req.where);
    const label =
      req.open !== undefined ? `Score the rest of the ${req.open} queue, then compare${r.n ? " again" : ""}:` : r.n === 0 ? `Score a sample of ${item}s by hand${scope}, then compare:` : `Score more ${item}s by hand${scope}, then compare again:`;
    const plan: NumberCheckPlan = { name: r.name, grain: r.grain, config: req.config !== undefined, queue: req.queue };
    if (req.open !== undefined) plan.open = req.open;
    if (req.tolerance !== undefined) plan.tolerance = req.tolerance;
    if (req.minN !== undefined) plan.minN = req.minN;
    // The scope as given and parsed. agreementResult parsed it already, so it parses here too; a
    // relative time prints as typed (printWhere), so the parse needs no clock.
    if (req.where !== undefined) plan.scope = { where: req.where, query: parseWhere(req.where) };
    return [{ label, commands: numberCheckCommands(env, plan) }];
  }
  // Close, or no item differs: nothing to read.
  const top = r.furthest?.[0];
  const session = top && (r.grain === "session" ? top.targetId : top.sessionId);
  if (r.verdict === "close" || session === undefined) return [];
  // The whole id, as a list prints it (wholeRef): show opens it alone.
  const what = r.grain === "session" ? "the session" : "the session of the turn";
  return [{ label: `Read ${what} where the judge's number is furthest from people's:`, commands: [cliCommand(env, ["show", wholeRef(session)])] }];
}

const scopeText = (where: string | undefined) => (where !== undefined ? ` in the sessions ${JSON.stringify(where)} matches` : "");

/** The report as --json prints it: `next` holds the steps' commands when there are any. */
export function numberJson(r: { report: NumberAgreementReport; next: readonly NextStep[] }): NumberAgreementReport & { next?: string[] } {
  const next = r.next.flatMap((s) => s.commands);
  return next.length ? { ...r.report, next } : r.report;
}

/** Prints the report and its steps, and returns the exit code: 0 only when close. */
export function printNumber(c: CommandContext, res: { report: NumberAgreementReport; next: readonly NextStep[] }, where: string | undefined, config: ScoreConfig | undefined, toleranceFlag: boolean): number {
  const { out } = c;
  const r = res.report;
  const code = r.verdict === "close" ? 0 : 1;
  if (out.json) {
    out.data(numberJson(res));
    return code;
  }
  const items = r.grain === "session" ? "sessions" : "turns";
  if (r.n === 0) out.print(`No one has scored any of the ${r.judged} ${items} the judge scored as ${r.name}${scopeText(where)}.`);
  else {
    const ci = r.meanAbsDiffCI!;
    const d = r.meanDiff!;
    const lean = d > 0 ? `${round(d)} higher than people's` : d < 0 ? `${round(-d)} lower than people's` : "neither higher nor lower than people's";
    const within = r.tolerance !== undefined && r.within !== undefined ? `; ${Math.round(r.within * r.n)} of ${r.n} (${Math.round(r.within * 100)}%) within ${round(r.tolerance)}` : "";
    out.print(
      `${r.name}, by ${r.grain}: ${r.n} compared of ${r.judged} judged, ${plural(r.people, "person", "people")}. The judge's number is ${round(r.meanAbsDiff!)} from people's on average (${Math.round(ci.level * 100)}% CI ${round(ci.lo)} to ${round(ci.hi)}), and ${lean} in the mean${within}.`,
    );
    if (r.tolerance !== undefined && !toleranceFlag && config?.min !== undefined && config.max !== undefined) {
      out.print(`  The tolerance ${round(r.tolerance)} is 10% of the range of the score config ${r.name} (${config.min} to ${config.max}); --tolerance sets another.`);
    }
    out.print("");
    const hi = round(ci.hi);
    const verdict =
      r.verdict === "close"
        ? `${out.style("✓", "green")} Close: the CI's upper bound ${hi} is at or below the tolerance ${round(r.tolerance!)}, on ${r.n} ${items} (at least ${r.minN})`
        : r.verdict === "not-close"
          ? `${out.style("✗", "red")} Not close: the CI's upper bound ${hi} is above the tolerance ${round(r.tolerance!)}`
          : r.verdict === "too-few"
            ? `${out.style("!", "yellow")} Too few to tell: ${r.n} ${items} have both numbers, and a verdict needs at least ${r.minN}`
            : `${out.style("!", "yellow")} No verdict: there is no tolerance. Pass --tolerance with the largest difference that still counts as close, or give the score config ${r.name} a --min and a --max`;
    out.print(verdict);
    if (r.furthest?.length) printFurthest(c, r);
  }
  for (const s of res.next) {
    if (s.commands.length === 1) out.next(s.label, s.commands[0]!);
    else {
      out.note("");
      out.note(s.label);
      for (const cmd of s.commands) out.note(`  ${out.style(cmd, "cyan", "err")}`);
    }
  }
  return code;
}

/** The items where the judge's number is furthest from people's: the first FURTHEST_SHOWN, and how many more --json has. */
function printFurthest(c: CommandContext, r: NumberAgreementReport): void {
  const { out } = c;
  const all = r.furthest ?? [];
  const shown = all.slice(0, FURTHEST_SHOWN);
  const turn = r.grain === "turn";
  const signed = (x: number) => (x > 0 ? `+${round(x)}` : round(x));
  out.print("");
  out.print(`The ${turn ? "turns" : "sessions"} where the judge's number is furthest from people's (DIFF is the judge's minus people's):`);
  out.table(
    turn ? ["SESSION", "EVENT", "JUDGE", "PEOPLE", "DIFF"] : ["SESSION", "JUDGE", "PEOPLE", "DIFF"],
    shown.map((x) => [...(turn ? [x.sessionId !== undefined ? wholeRef(x.sessionId) : "-", x.targetId] : [wholeRef(x.targetId)]), round(x.judge), round(x.people), signed(x.diff)]),
    { keep: ["SESSION", "EVENT"] },
  );
  if (all.length > shown.length) out.print(`  ${all.length - shown.length} more in --json.`);
}
