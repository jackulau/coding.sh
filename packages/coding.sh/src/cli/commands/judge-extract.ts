// coding.sh judge extract <name> --where <QUERY> --type text|number|yes-no --prompt <TEXT>:
// one typed field named <name> on each session the query matches, or on each turn of
// those sessions with --grain turn, filled in by a model (src/judge/field.ts). Each
// answer is a judge score: text is a text score, a number a numeric one, yes/no a
// boolean one. Its target is the session, or the turn's opening user.message event, as
// judge label's (judge-label.ts, whose flags, provider choice and items this command
// shares). So score.<name>@judge in --where, stats --by score:<name>@judge and
// coding.sh sql read it, and a yes/no field filters sessions by what the model saw.
//
// An abstained answer (the model's, a number outside --min/--max, a reply that can't be
// read) stores no score, and removes the judge score this field had on that item, so
// the stored answers are the ones this run gave.
//
// After a yes/no or number field it prints the check: a review queue a person scores, then
// judge agreement, which compares a yes/no field by kappa and a number field by how far apart
// the numbers are (judge-agreement-number.ts).
//
// Spend: as judge label. --max-usd caps it (required unless --dry-run); answers are
// cached by the field's version and the input hash, so a rerun on the same text costs
// nothing. A run the cap stops prints that rerun, with the cap raised by what the rest
// should cost. The value and the comment go through the redactor before they are stored.
import { createRedactor } from "../../core/redact.ts";
import { pricesFor } from "../../core/pricing.ts";
import type { AgentEvent } from "../../core/types.ts";
import { FileJudgeCache, type CachedVerdict } from "../../judge/cache.ts";
import {
  DEFAULT_MAX_CHARS,
  FIELD_DATA_TYPE,
  FIELD_SYSTEM,
  FIELD_TYPES,
  fieldPrompt,
  fieldReplyTokens,
  fieldSchema,
  fieldVersion,
  MAX_TEXT_CHARS,
  parseField,
  rangeText,
  type FieldQuestion,
  type FieldType,
  type FieldValue,
  type ParsedField,
} from "../../judge/field.ts";
import { inputHash } from "../../judge/label.ts";
import { estimator, metered } from "../../judge/meter.ts";
import type { ChatRequest } from "../../judge/providers.ts";
import { printScoreRef, scoreClauseText } from "../../query/where.ts";
import { addScore, defaultScoreId, hasScores, listScoreConfigs } from "../../scores/scores.ts";
import { positiveInt, UsageError } from "../args.ts";
import { autoIngest, num, readIngest, str, withContext } from "../common.ts";
import { cliCommand, rerunWith } from "../next-steps.ts";
import { CliError, plural, usd } from "../output.ts";
import type { CommandContext } from "../types.ts";
import { checkCommands, checkQueue, openQueue, type CheckPlan } from "./judge-agreement.ts";
import { numberCheckCommands, type NumberCheckPlan } from "./judge-agreement-number.ts";
import { findItems, itemOf, oldestStart, pickProvider, readItemsPlan, statsStep, type ItemsPlan, type LabelDeps } from "./judge-label.ts";

const OFFLINE = "Or try it offline with the mock provider (it answers yes, the low end of the range, or the text mock value): --provider mock";
/** Most distinct text values the report lists. */
const TOP_TEXT = 5;

interface Plan extends ItemsPlan {
  type: FieldType;
  prompt: string;
  min?: number;
  max?: number;
  maxChars?: number;
}

/** The flags of judge extract, checked before the store opens. */
function readPlan(c: CommandContext): Plan {
  if (!c.positionals[0]) throw new UsageError("Missing <name>: the score name the answers are stored under", { reason: "missing_argument" });
  if (!str(c.flags.where)?.trim()) throw new UsageError("Missing --where <QUERY>: the sessions to read, e.g. --where 'agent:codex since:7d'", { reason: "missing_argument" });
  const items = readItemsPlan(c);
  const type = str(c.flags.type);
  if (type === undefined) throw new UsageError(`Missing --type <TYPE>: what the field holds, one of ${FIELD_TYPES.join(", ")}`, { reason: "missing_argument" });
  if (!(FIELD_TYPES as readonly string[]).includes(type)) throw new UsageError(`--type must be one of ${FIELD_TYPES.join(", ")}, got ${JSON.stringify(type)}`, { reason: "invalid_argument" });
  if (!items.prompt) throw new UsageError("Missing --prompt <TEXT>: the question the field answers, e.g. --prompt 'Did the agent run the tests?'", { reason: "missing_argument" });
  const plan: Plan = { ...items, type: type as FieldType, prompt: items.prompt };
  const min = num(c.flags.min);
  const max = num(c.flags.max);
  if ((min !== undefined || max !== undefined) && type !== "number") throw new UsageError(`--${min !== undefined ? "min" : "max"} bounds a number field: pass it with --type number`, { reason: "invalid_argument" });
  for (const [flag, x] of [["min", min], ["max", max]] as const) {
    if (x !== undefined && !Number.isFinite(x)) throw new UsageError(`--${flag} must be a finite number, got ${JSON.stringify(c.flags[flag])}`, { reason: "invalid_argument" });
  }
  if (min !== undefined && max !== undefined && min > max) throw new UsageError(`--min ${min} is above --max ${max}`, { reason: "invalid_argument" });
  if (min !== undefined) plan.min = min;
  if (max !== undefined) plan.max = max;
  const maxChars = positiveInt(c.flags["max-chars"], "max-chars");
  if (maxChars !== undefined && type !== "text") throw new UsageError("--max-chars bounds a text field: pass it with --type text", { reason: "invalid_argument" });
  if (maxChars !== undefined && maxChars > MAX_TEXT_CHARS) throw new UsageError(`--max-chars is at most ${MAX_TEXT_CHARS}, the longest text score, got ${maxChars}`, { reason: "invalid_argument" });
  if (type === "text") plan.maxChars = maxChars ?? DEFAULT_MAX_CHARS;
  return plan;
}

/**
 * This judge extract command's arguments, from its flags: the same field on the same items
 * (--sample keeps its --seed). A rerun run in-process, with no command line, is built from them.
 */
function extractArgs(c: CommandContext, plan: Plan): string[] {
  const args = ["judge", "extract", plan.name, "--where", plan.where, "--type", plan.type, "--prompt", plan.prompt];
  if (plan.min !== undefined) args.push("--min", String(plan.min));
  if (plan.max !== undefined) args.push("--max", String(plan.max));
  if (c.flags["max-chars"] !== undefined && plan.maxChars !== undefined) args.push("--max-chars", String(plan.maxChars));
  if (plan.grain === "turn") args.push("--grain", "turn");
  if (plan.sample !== undefined) {
    args.push("--sample", String(plan.sample));
    if (plan.seed !== 0) args.push("--seed", String(plan.seed));
  }
  for (const flag of ["provider", "model"]) {
    const v = str(c.flags[flag]);
    if (v !== undefined) args.push(`--${flag}`, v);
  }
  args.push("--max-usd", String(plan.maxUsd));
  return args;
}

interface Answer {
  target: string;
  targetId: string;
  sessionId: string;
  value?: FieldValue;
  /** No score stored: the model abstained, or its answer did not fit the field. */
  abstained?: true;
  reason?: string;
}

/** What the stored answers add up to: yes and no counts, the range and mean of the numbers, or the most common texts. */
function summarize(type: FieldType, values: readonly FieldValue[]): Record<string, unknown> {
  if (type === "yes-no") return { yes: values.filter((v) => v === true).length, no: values.filter((v) => v === false).length };
  if (type === "number") {
    const xs = values.filter((v): v is number => typeof v === "number");
    if (!xs.length) return {};
    return { min: Math.min(...xs), mean: xs.reduce((a, b) => a + b, 0) / xs.length, max: Math.max(...xs) };
  }
  const counts = new Map<string, number>();
  for (const v of values) counts.set(String(v), (counts.get(String(v)) ?? 0) + 1);
  const top = [...counts]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, TOP_TEXT)
    .map(([value, n]) => ({ value, n }));
  return { distinct: counts.size, top };
}

/** A number for the report: at most three decimals. */
const short = (x: number) => String(Math.round(x * 1000) / 1000);

export async function extract(c: CommandContext, deps: LabelDeps = {}): Promise<number> {
  const { out, env } = c;
  const plan = readPlan(c);
  const now = deps.now ?? Date.now;
  const { provider: base, keyless } = pickProvider(c, deps, plan.dryRun, OFFLINE);
  return withContext(c, async (ctx) => {
    if (!hasScores(ctx.index)) throw new CliError(`the ${ctx.index.kind} store does not keep scores, so it can't keep extracted fields`, { reason: "unsupported_store", next: ["Use the default SQLite store"] });
    await autoIngest(ctx, readIngest(c));
    const dataType = FIELD_DATA_TYPE[plan.type];
    const q: FieldQuestion = { name: plan.name, type: plan.type, prompt: plan.prompt };
    if (plan.min !== undefined) q.min = plan.min;
    if (plan.max !== undefined) q.max = plan.max;
    if (plan.maxChars !== undefined) q.maxChars = plan.maxChars;
    const config = (await listScoreConfigs(ctx.index)).find((x) => x.name === plan.name);
    if (config) {
      const refuse = (msg: string, fix: string[]) => new CliError(msg, { reason: "invalid_value", next: ["Store the field under another name, or change the config:", cliCommand(env, ["score", "config", plan.name, ...fix])], exitCode: 2 });
      if (config.dataType !== dataType) throw refuse(`The score config ${plan.name} is ${config.dataType}; a ${plan.type} field is stored as ${dataType}`, ["--type", dataType]);
      // A numeric config's bounds are the field's, unless --min or --max narrows them.
      if (dataType === "numeric") {
        if (q.min === undefined && config.min !== undefined) q.min = config.min;
        if (q.max === undefined && config.max !== undefined) q.max = config.max;
        const lo = config.min !== undefined && q.min !== undefined && q.min < config.min;
        const hi = config.max !== undefined && q.max !== undefined && q.max > config.max;
        const crossed = q.min !== undefined && q.max !== undefined && q.min > q.max;
        if (lo || hi || crossed) {
          const fix = ["--type", "numeric"];
          if (plan.min !== undefined) fix.push("--min", String(plan.min));
          if (plan.max !== undefined) fix.push("--max", String(plan.max));
          throw refuse(`The score config ${plan.name} allows ${rangeText(config) || "any number"}; the field asks for ${rangeText({ min: plan.min, max: plan.max })}`, fix);
        }
      }
    }
    // Judge scores already stored under the name (judge label's, or this field's with another
    // --type) keep their type: each answer would retype one of them.
    const [prior] = (await ctx.index.listScores?.({ name: plan.name, source: "judge", limit: 1 })) ?? [];
    if (prior && prior.dataType !== dataType) {
      const from = prior.judgeVersion ? ` (judge version ${prior.judgeVersion})` : "";
      throw new CliError(`The judge scores named ${plan.name} are ${prior.dataType}${from}; a ${plan.type} field is stored as ${dataType}`, { reason: "invalid_value", next: ["Store the field under another name"], exitCode: 2 });
    }

    const what = plan.grain === "session" ? "session" : "turn";
    const { refs, matched } = await findItems(c, ctx, plan, now);

    const system = FIELD_SYSTEM;
    const schema = fieldSchema(plan.type);
    const version = fieldVersion(q, base, system);
    const replyTokens = fieldReplyTokens(q);
    const redactor = createRedactor({ redact: ctx.config.capture.redact, patterns: ctx.config.capture.redactPatterns, env });
    const redact = (s: string) => redactor.string(s);
    // The mock answers instantly and for free: its answers never go in the shared cache.
    const cache = base.name !== "mock" ? new FileJudgeCache(ctx.paths.judgeCache) : undefined;
    const prices = pricesFor(ctx.config.pricing);
    let spent = 0;
    const provider = metered(base, prices, (x) => (spent += x));
    const est = estimator(base, prices, replyTokens);

    let calls = 0;
    let cached = 0;
    let estimated = 0;
    let left = 0;
    // What the rest would cost: each call an item left unanswered still needs, as estimated when it didn't fit.
    let leftUsd = 0;
    let stopped = false;
    let removed = 0;
    const answers: Answer[] = [];
    const values: FieldValue[] = [];
    const canceled = () =>
      new CliError(`Canceled after ${plural(values.length, what)} ${values.length === 1 ? "was" : "were"} answered; their scores are stored`, {
        reason: "canceled",
        exitCode: 130,
        next: ["Run the same command again for the rest (answers already made are cached and cost nothing):", cliCommand(env, c.argv ?? extractArgs(c, plan))],
      });
    // Whether a call of this cost fits under --max-usd. Once one doesn't, the run makes no more calls.
    const fits = (cost: number): boolean => {
      if (!stopped && spent + cost > plan.maxUsd!) stopped = true;
      return !stopped;
    };
    // A cached reply is read again, so the value goes through the redactor as it is now.
    const fromCache = async (hash: string): Promise<ParsedField | undefined> => {
      const hit = cache ? await cache.get(version, hash) : undefined;
      return hit && typeof hit.raw === "string" ? parseField(hit.raw, q, redact) : undefined;
    };
    const ask = async (user: string, hash: string): Promise<ParsedField> => {
      const req: ChatRequest = { system, user, jsonSchema: schema };
      if (c.signal) req.signal = c.signal;
      const res = await provider.complete(req).catch((e: unknown) => {
        if (c.signal?.aborted) throw canceled();
        throw new CliError(`the model failed after ${plural(answers.length, what)} were answered: ${e instanceof Error ? e.message : String(e)}`, {
          reason: "judge_error",
          next: ["Check --provider, --model and the API key, then run again (answers already made are cached and cost nothing):", "coding.sh judge extract --help"],
        });
      });
      calls++;
      est.seen(system.length + user.length, res);
      const parsed = parseField(res.text, q, redact);
      if (cache) {
        const cv: CachedVerdict = { score: parsed.abstained ? 0 : 1, pass: !parsed.abstained, confidence: 0, reason: parsed.reason, model: res.model || base.model, raw: res.text, ts: now() };
        if (parsed.abstained) cv.abstained = true;
        await cache.set(version, hash, cv);
      }
      return parsed;
    };

    // One session's events are read once, for all its turns.
    let eventsOf: { id: string; events: AgentEvent[] } | undefined;
    for (const ref of refs) {
      if (c.signal?.aborted) break;
      if (eventsOf?.id !== ref.session.id) eventsOf = { id: ref.session.id, events: await ctx.index.listEvents(ref.session.id) };
      const item = itemOf(ref, eventsOf.events);
      const user = fieldPrompt(q, item, redactor);
      const chars = system.length + user.length;
      const hash = inputHash(system, user);
      let answer = await fromCache(hash);
      if (answer) cached++;
      if (plan.dryRun) {
        if (!answer) {
          estimated += est.cost(chars);
          calls++;
        }
        continue;
      }
      if (!answer) {
        const cost = est.cost(chars);
        if (!fits(cost)) {
          left++;
          leftUsd += cost;
          continue;
        }
        answer = await ask(user, hash);
      }
      const row: Answer = { target: item.target, targetId: item.targetId, sessionId: item.sessionId };
      const comment = redactor.string(answer.reason).slice(0, 4000);
      if (answer.abstained || answer.value === undefined) {
        // An answer from an earlier run no longer stands.
        const id = defaultScoreId({ target: item.target, targetId: item.targetId, name: plan.name, source: "judge", by: "judge" });
        removed += (await ctx.index.deleteScores?.({ id })) ?? 0;
        row.abstained = true;
        row.reason = comment;
      } else {
        await addScore(ctx.index, { target: item.target, targetId: item.targetId, name: plan.name, dataType, value: answer.value, source: "judge", judgeVersion: version, comment }, { by: "judge", source: "judge", now: now() });
        row.value = answer.value;
        values.push(answer.value);
      }
      answers.push(row);
    }
    if (c.signal?.aborted) throw canceled();

    const items = refs.length;
    const sampleNote = plan.sample !== undefined && items < matched ? ` (a seeded sample of ${matched}, seed ${plan.seed})` : "";
    if (plan.dryRun) {
      if (out.json) out.data({ dryRun: true, name: plan.name, type: plan.type, dataType, grain: plan.grain, judgeVersion: version, provider: base.name, model: base.model, keyless, matched, items, cached, calls, estimatedUsd: estimated });
      else {
        out.print(`${plural(items, what)} to extract ${plan.name} from${sampleNote}: ${cached} cached, ${plural(calls, "call")} to ${base.model}, estimated ${usd(estimated)}`);
        out.note(`The estimate counts four characters a token and ${replyTokens} reply tokens a call${keyless ? `; no API key is set, so it prices ${base.model}` : ""}.`);
      }
      return 0;
    }

    const abstained = answers.length - values.length;
    const summary = summarize(plan.type, values);
    const ref = printScoreRef({ name: plan.name, source: "judge" });
    const steps: { label: string; commands: string[] }[] = [];
    const withTurn = plan.grain === "turn" ? "with a turn " : "";
    if (plan.type === "yes-no") steps.push({ label: `List the sessions ${withTurn}where ${plan.name} is yes:`, commands: [cliCommand(env, ["sessions", "--where", `${ref}:true`])] });
    else if (plan.type === "text") {
      const top = (summary.top as { value: string }[] | undefined)?.[0]?.value;
      if (top !== undefined && top.length <= 80) steps.push({ label: `List the sessions ${withTurn}where ${plan.name} is ${JSON.stringify(top)}:`, commands: [cliCommand(env, ["sessions", "--where", scoreClauseText(plan.name, top, "judge")])] });
    } else steps.push({ label: `List the sessions ${withTurn}that have ${plan.name}:`, commands: [cliCommand(env, ["sessions", "--where", `has:${ref}`])] });
    // A yes/no or number field: a person answers a sample too, and the steps compare the two.
    if (values.length && plan.type !== "text") {
      // A check already under way (a review queue for this field with items left) goes on; otherwise a new one.
      const open = await openQueue(ctx.index, plan.name, plan.grain);
      const queue = await checkQueue(ctx.index, plan.name);
      const check = `Check the answers against your own before you trust them: ${open !== undefined ? `answer the rest of the ${open} queue` : plan.type === "yes-no" ? "answer a sample by hand, the same number of each answer" : "score a sample by hand"}, then `;
      if (plan.type === "yes-no") {
        const checkPlan: CheckPlan = { name: plan.name, grain: plan.grain, categories: ["true", "false"], config: config !== undefined, queue, boolean: true };
        if (open !== undefined) checkPlan.open = open;
        steps.push({ label: `${check}compare:`, commands: checkCommands(env, checkPlan) });
      } else {
        const checkPlan: NumberCheckPlan = { name: plan.name, grain: plan.grain, config: config !== undefined, queue };
        if (plan.min !== undefined) checkPlan.min = plan.min;
        if (plan.max !== undefined) checkPlan.max = plan.max;
        if (open !== undefined) checkPlan.open = open;
        steps.push({ label: `${check}see how far the judge's numbers are from yours:`, commands: numberCheckCommands(env, checkPlan) });
      }
    }
    const scored = new Set(answers.filter((a) => !a.abstained).map((a) => a.targetId));
    steps.push(statsStep(env, plan, oldestStart(refs, scored), now(), "value"));
    // A run --max-usd stopped: the command that answers the rest, the user's own with the cap raised
    // by what the rest should cost. Answers already made are cached, so they cost nothing on it.
    let rest: { items: number; estimatedUsd: number; maxUsd: number; command: string } | undefined;
    if (stopped) {
      const cap = Math.ceil((plan.maxUsd! + leftUsd) * 100) / 100;
      rest = { items: left, estimatedUsd: leftUsd, maxUsd: cap, command: rerunWith(c, extractArgs(c, plan), "max-usd", cap.toFixed(2)) };
    }
    const next = steps.flatMap((st) => st.commands);
    if (rest) next.unshift(rest.command);

    if (out.json) {
      out.data({
        name: plan.name,
        type: plan.type,
        dataType,
        grain: plan.grain,
        judgeVersion: version,
        provider: base.name,
        model: base.model,
        matched,
        items,
        extracted: values.length,
        abstained,
        removed,
        cached,
        calls,
        spentUsd: spent,
        maxUsd: plan.maxUsd,
        stopped,
        left,
        rest,
        summary,
        scores: answers,
        next,
      });
    } else {
      out.print(`Extracted ${plan.name} from ${plural(answers.length, what)}${sampleNote}: ${values.length} answered, ${abstained} abstained; ${plural(calls, "model call")}, ${cached} cached, ${usd(spent)} of ${usd(plan.maxUsd)}`);
      if (plan.type === "yes-no") {
        out.print(`  yes  ${summary.yes}`);
        out.print(`  no   ${summary.no}`);
      } else if (plan.type === "number") {
        if (values.length) out.print(`  min ${short(summary.min as number)}, mean ${short(summary.mean as number)}, max ${short(summary.max as number)}`);
      } else {
        const top = summary.top as { value: string; n: number }[];
        for (const t of top) out.print(`  ${t.n}  ${JSON.stringify(t.value.length > 60 ? `${t.value.slice(0, 60)}...` : t.value)}`);
        if ((summary.distinct as number) > top.length) out.print(`  and ${(summary.distinct as number) - top.length} more distinct values (--json lists every answer)`);
      }
      if (rest) out.warn(`Stopped at --max-usd ${usd(plan.maxUsd)}: the next call would pass it, so ${plural(left, what)} ${left === 1 ? "was" : "were"} left unanswered (about ${usd(rest.estimatedUsd)} more). Answers already made are cached.`);
      if (abstained) out.note(`${plural(abstained, what)} got no answer: the model abstained, or its answer did not fit the field (--json says why). No score is stored for them.`);
      if (removed) out.note(`Removed ${plural(removed, "earlier answer")} of ${plan.name} on ${removed === 1 ? "an item" : "items"} abstained this time.`);
      if (rest) out.next("Answer the rest", rest.command);
      if (values.length) {
        out.print("");
        for (const st of steps) {
          out.print(st.label);
          for (const command of st.commands) out.print(`  ${command}`);
        }
      }
    }
    return stopped ? 1 : 0;
  });
}
