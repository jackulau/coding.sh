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
// text costs nothing and changed text is labelled again. This command is the
// only place labelling calls a model; the hook never does.
import type { Context } from "../../core/context.ts";
import { createRedactor } from "../../core/redact.ts";
import { pricesFor } from "../../core/pricing.ts";
import { isEmptySession } from "../../core/sessions.ts";
import type { AgentEvent, Session, SessionFilter } from "../../core/types.ts";
import { providerFromSpec, type LlmProviderSpec } from "../../graders/index.ts";
import { FileJudgeCache, type CachedVerdict } from "../../judge/cache.ts";
import {
  ABSTAINED,
  byTime,
  inputHash,
  LABEL_SYSTEM,
  labelPrompt,
  labelSchema,
  labelVersion,
  parseLabel,
  REPLY_TOKENS,
  sampleItems,
  sessionEndState,
  turnEndState,
  type LabelItem,
  type LabelQuestion,
  type ParsedLabel,
} from "../../judge/label.ts";
import { callCost, KEY_ENV, metered, providerKind, textTokens } from "../../judge/meter.ts";
import type { ChatProvider, ChatRequest } from "../../judge/providers.ts";
import { findSessions } from "../../query/run.ts";
import { runSql, SqlFailed, SqlTimeout } from "../../query/sql.ts";
import { parseWhere, scopesSubagents, scoreClauseText } from "../../query/where.ts";
import { addScore, hasScores, listScoreConfigs, NAME_RE } from "../../scores/scores.ts";
import { fileUrlPath, parseStoreUrl } from "../../store/factory.ts";
import { positiveInt, UsageError } from "../args.ts";
import { autoIngest, list, num, queryCliError, readIngest, str, withContext } from "../common.ts";
import { cliCommand, envLine, envRef } from "../next-steps.ts";
import { CliError, plural, usd } from "../output.ts";
import type { CommandContext } from "../types.ts";

/** Providers --provider takes: the API-key ones the meter prices, and the offline mock. */
export const LABEL_PROVIDERS = ["anthropic", "openai", "gateway", "gemini", "mock"] as const;
/** Score configs allow 100 categories; one is kept for "abstained". */
const MAX_CATEGORIES = 99;
const MAX_CATEGORY = 200;
const MAX_PROMPT = 2000;
/** Sessions per turns-view query. */
const TURN_QUERY_CHUNK = 200;

export interface LabelDeps {
  /** The model to call instead of the one --provider and --model pick (tests). */
  provider?: ChatProvider;
  now?: () => number;
}

interface Plan {
  name: string;
  categories: string[];
  grain: "session" | "turn";
  where: string;
  prompt?: string;
  sample?: number;
  seed: number;
  maxUsd?: number;
  dryRun: boolean;
}

/** The flags, checked before the store opens. */
function readPlan(c: CommandContext): Plan {
  const name = c.positionals[0];
  if (!name) throw new UsageError("Missing <name>: the score name the labels are stored under", { reason: "missing_argument" });
  if (!NAME_RE.test(name)) throw new UsageError(`<name> must be 1-100 letters, digits, or . _ : / - characters, got ${JSON.stringify(name)}`, { reason: "invalid_argument" });
  const where = str(c.flags.where)?.trim();
  if (!where) throw new UsageError("Missing --where <QUERY>: the sessions to label, e.g. --where 'agent:codex since:7d'", { reason: "missing_argument" });
  const categories = [...new Set(list(c.flags.categories).map((s) => s.trim()).filter((s) => s !== ""))];
  if (categories.length < 2) throw new UsageError("--categories needs at least two categories, e.g. --categories bug,feature,question", { reason: "missing_argument" });
  if (categories.length > MAX_CATEGORIES) throw new UsageError(`--categories takes at most ${MAX_CATEGORIES} categories, got ${categories.length}`, { reason: "invalid_argument" });
  const long = categories.find((x) => x.length > MAX_CATEGORY);
  if (long) throw new UsageError(`each category is at most ${MAX_CATEGORY} characters; ${JSON.stringify(long.slice(0, 40))}... is ${long.length}`, { reason: "invalid_argument" });
  if (categories.includes(ABSTAINED)) throw new UsageError(`"${ABSTAINED}" can't be a category: it is the value an answer off the list gets`, { reason: "invalid_argument" });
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
  const plan: Plan = { name, categories, grain, where, seed, dryRun };
  if (prompt) plan.prompt = prompt;
  if (sample !== undefined) plan.sample = sample;
  if (maxUsd !== undefined) plan.maxUsd = maxUsd;
  return plan;
}

/** The model to call: the one tests pass, else --provider (or the first provider with a key set) and --model. */
function pickProvider(c: CommandContext, deps: LabelDeps, dryRun: boolean): { provider: ChatProvider; keyless: boolean } {
  if (deps.provider) return { provider: deps.provider, keyless: false };
  const flag = str(c.flags.provider);
  const model = str(c.flags.model);
  const kind = providerKind(flag, c.env);
  if (!kind && !dryRun) {
    const keys = flag ? [KEY_ENV[flag]!] : Object.values(KEY_ENV);
    throw new CliError(flag ? `judge label calls ${flag} with your own key, and ${envRef(c.env, keys[0]!)} is not set` : `judge label calls a model with your own key, and none of ${keys.map((k) => envRef(c.env, k)).join(", ")} is set`, {
      reason: "missing_api_key",
      next: [envLine(c.env, keys[0]!, "..."), "Or label offline with the mock provider (it answers the first category): --provider mock"],
    });
  }
  // A dry run with no key prices the calls for the provider named, else Anthropic's default model.
  const named = kind ?? flag ?? "anthropic";
  const spec: LlmProviderSpec = {};
  for (const p of LABEL_PROVIDERS) if (p === named) spec.provider = p;
  if (model) spec.model = model;
  return { provider: providerFromSpec(spec, { env: c.env }), keyless: !kind };
}

/** Each turn's opening prompt event, per session, from the turns view of the SQLite index. */
async function turnPrompts(ctx: Context, sessions: readonly Session[]): Promise<Map<string, { turn: number; promptId: string }[]>> {
  const { scheme, rest } = parseStoreUrl(ctx.config.store.index);
  if (scheme !== "sqlite" || rest === ":memory:") {
    throw new CliError(`--grain turn reads the turns view of the SQLite index; this store is ${scheme}`, { reason: "unsupported_store", next: ["Label whole sessions instead (leave out --grain turn):", "coding.sh judge label --help"] });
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

interface ItemRef {
  target: "session" | "event";
  targetId: string;
  session: Session;
  turn?: number;
  /** The next turn's prompt event: the turn's events end before it. */
  nextPromptId?: string;
}

/** The item with its events: the whole session, or the turn's slice from its prompt to the next turn's. */
function itemOf(ref: ItemRef, events: readonly AgentEvent[]): LabelItem {
  let item: LabelItem;
  if (ref.target === "session") item = { target: ref.target, targetId: ref.targetId, sessionId: ref.session.id, events, endState: sessionEndState(ref.session) };
  else {
    const sorted = byTime(events);
    const from = sorted.findIndex((e) => e.id === ref.targetId);
    const end = ref.nextPromptId === undefined ? -1 : sorted.findIndex((e) => e.id === ref.nextPromptId);
    const slice = from < 0 ? [] : sorted.slice(from, end > from ? end : sorted.length);
    item = { target: ref.target, targetId: ref.targetId, sessionId: ref.session.id, events: slice, endState: turnEndState(slice) };
    if (ref.turn !== undefined) item.turn = ref.turn;
  }
  if (ref.session.model) item.model = ref.session.model;
  return item;
}

/** The SQL that counts the label by model, joined through sessions (or turns, then sessions). */
export function byModelSql(name: string, grain: "session" | "turn"): string {
  const pred = `s.name = '${name}' AND s.source = 'judge'`;
  return grain === "session"
    ? `SELECT sessions.model, s.string_value AS label, count(*) AS n FROM scores s JOIN sessions ON sessions.id = s.target_id WHERE s.target = 'session' AND ${pred} GROUP BY 1, 2 ORDER BY 1, 3 DESC, 2`
    : `SELECT sessions.model, s.string_value AS label, count(*) AS n FROM scores s JOIN turns t ON t.prompt_event_id = s.target_id JOIN sessions ON sessions.id = t.session_id WHERE s.target = 'event' AND ${pred} GROUP BY 1, 2 ORDER BY 1, 3 DESC, 2`;
}

export async function label(c: CommandContext, deps: LabelDeps = {}): Promise<number> {
  const { out, env } = c;
  const plan = readPlan(c);
  const now = deps.now ?? Date.now;
  const { provider: base, keyless } = pickProvider(c, deps, plan.dryRun);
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
          { reason: "invalid_value", next: ["Store the labels under another name, or change the config to allow them:", cliCommand(env, ["score", "config", plan.name, "--type", "categorical", "--categories", [...plan.categories, ABSTAINED].join(",")])], exitCode: 2 },
        );
      }
    }

    let found: Session[];
    try {
      const q = parseWhere(plan.where, { now: now() });
      const filter: SessionFilter = scopesSubagents(q.root) ? {} : { parentSessionId: null };
      const findOpts: { filter: SessionFilter; limit?: number } = { filter };
      if (q.limit !== undefined) findOpts.limit = q.limit;
      found = (await findSessions(ctx.index, q, findOpts)).sessions.filter((s) => !isEmptySession(s));
    } catch (e) {
      throw queryCliError(e, plan.where);
    }
    const what = plan.grain === "session" ? "session" : "turn";
    if (!found.length) throw new CliError(`No sessions match ${JSON.stringify(plan.where)}: there is nothing to label`, { reason: "not_found", next: ["See what the query matches:", cliCommand(env, ["sessions", "--where", plan.where])] });

    let refs: ItemRef[];
    if (plan.grain === "session") refs = found.map((s) => ({ target: "session", targetId: s.id, session: s }));
    else {
      const prompts = await turnPrompts(ctx, found);
      refs = found.flatMap((s) => {
        const turns = prompts.get(s.id) ?? [];
        return turns.map((t, i) => {
          const r: ItemRef = { target: "event", targetId: t.promptId, session: s, turn: t.turn };
          const next = turns[i + 1];
          if (next) r.nextPromptId = next.promptId;
          return r;
        });
      });
      if (!refs.length) throw new CliError(`The ${plural(found.length, "session")} ${JSON.stringify(plan.where)} matches have no turn that opens with a prompt`, { reason: "not_found", next: ["Label whole sessions instead (leave out --grain turn)"] });
    }
    const matched = refs.length;
    if (plan.sample !== undefined) refs = sampleItems(refs, plan.sample, plan.seed);

    const q: LabelQuestion = { name: plan.name, categories: plan.categories };
    if (plan.prompt) q.prompt = plan.prompt;
    const version = labelVersion(q, base);
    const schema = labelSchema(plan.categories);
    const redactor = createRedactor({ redact: ctx.config.capture.redact, patterns: ctx.config.capture.redactPatterns, env });
    // The mock answers instantly and for free: its verdicts never go in the shared cache.
    const cache = base.name !== "mock" ? new FileJudgeCache(ctx.paths.judgeCache) : undefined;
    const prices = pricesFor(ctx.config.pricing);
    let spent = 0;
    const provider = metered(base, prices, (x) => (spent += x));
    // The estimate of a call: its text at four characters a token, scaled by the most the
    // reported input tokens have run over that so far, and the longest reply seen.
    let inputRatio = 1;
    let replyTokens = REPLY_TOKENS;
    // The mock is never charged (metered), so its calls are estimated at nothing too.
    const estimate = (user: string) => (base.name === "mock" ? 0 : callCost(Math.ceil(textTokens(LABEL_SYSTEM.length + user.length) * inputRatio), replyTokens, base.model, prices));

    const counts = new Map<string, number>([...plan.categories, ABSTAINED].map((x) => [x, 0]));
    let cached = 0;
    let called = 0;
    let estimated = 0;
    let left = 0;
    let stopped = false;
    const labelled: { target: string; targetId: string; sessionId: string; value: string }[] = [];
    // One session's events are read once, for all its turns.
    let eventsOf: { id: string; events: AgentEvent[] } | undefined;
    for (const ref of refs) {
      if (c.signal?.aborted) break;
      if (eventsOf?.id !== ref.session.id) eventsOf = { id: ref.session.id, events: await ctx.index.listEvents(ref.session.id) };
      const item = itemOf(ref, eventsOf.events);
      const user = labelPrompt(q, item, redactor);
      const hash = inputHash(LABEL_SYSTEM, user);
      const hit = cache ? await cache.get(version, hash) : undefined;
      let parsed: ParsedLabel | undefined;
      if (hit && typeof hit.label === "string" && (hit.label === ABSTAINED || plan.categories.includes(hit.label))) {
        parsed = { value: hit.label, reason: hit.reason ?? "", abstained: hit.abstained === true };
        cached++;
      } else if (plan.dryRun) {
        estimated += estimate(user);
        called++;
        continue;
      } else if (stopped || spent + estimate(user) > plan.maxUsd!) {
        stopped = true;
        left++;
        continue;
      } else {
        const req: ChatRequest = { system: LABEL_SYSTEM, user, jsonSchema: schema };
        if (c.signal) req.signal = c.signal;
        const res = await provider.complete(req).catch((e: unknown) => {
          if (c.signal?.aborted) throw e;
          throw new CliError(`the label model failed after ${plural(labelled.length, what)} were labelled: ${e instanceof Error ? e.message : String(e)}`, {
            reason: "judge_error",
            next: ["Check --provider, --model and the API key, then run again (labels already made are cached and cost nothing):", "coding.sh judge label --help"],
          });
        });
        called++;
        const sent = textTokens(LABEL_SYSTEM.length + user.length);
        if (res.usage?.inputTokens !== undefined) inputRatio = Math.max(inputRatio, res.usage.inputTokens / sent);
        replyTokens = Math.max(replyTokens, res.usage?.outputTokens ?? textTokens(res.text.length));
        parsed = parseLabel(res.text, plan.categories);
        if (cache) {
          const v: CachedVerdict = { score: parsed.abstained ? 0 : 1, pass: !parsed.abstained, confidence: 0, label: parsed.value, reason: parsed.reason, model: res.model || base.model, raw: res.text, ts: now() };
          if (parsed.abstained) v.abstained = true;
          await cache.set(version, hash, v);
        }
      }
      if (plan.dryRun) continue;
      await addScore(ctx.index, { target: item.target, targetId: item.targetId, name: plan.name, dataType: "categorical", value: parsed.value, source: "judge", judgeVersion: version, comment: redactor.string(parsed.reason).slice(0, 4000) }, { by: "judge", source: "judge", now: now() });
      counts.set(parsed.value, (counts.get(parsed.value) ?? 0) + 1);
      labelled.push({ target: item.target, targetId: item.targetId, sessionId: item.sessionId, value: parsed.value });
    }
    if (c.signal?.aborted) throw new CliError(`Canceled after ${plural(labelled.length, what)} ${labelled.length === 1 ? "was" : "were"} labelled; their scores are stored`, { reason: "canceled", exitCode: 130 });

    const items = refs.length;
    const sampleNote = plan.sample !== undefined && items < matched ? ` (a seeded sample of ${matched}, seed ${plan.seed})` : "";
    if (plan.dryRun) {
      if (out.json) out.data({ dryRun: true, name: plan.name, grain: plan.grain, judgeVersion: version, provider: base.name, model: base.model, keyless, matched, items, cached, calls: called, estimatedUsd: estimated });
      else {
        out.print(`${plural(items, what)} to label as ${plan.name}${sampleNote}: ${cached} cached, ${plural(called, "call")} to ${base.model}, estimated ${usd(estimated)}`);
        out.note(`The estimate counts four characters a token and ${REPLY_TOKENS} reply tokens a call${keyless ? `; no API key is set, so it prices ${base.model}` : ""}.`);
      }
      return 0;
    }

    const abstained = counts.get(ABSTAINED) ?? 0;
    const next = [cliCommand(env, ["sql", byModelSql(plan.name, plan.grain)]), cliCommand(env, ["score", "list", "--name", plan.name, "--source", "judge"])];
    // The most common category as a --where clause: the sessions with it, or with a turn that has it.
    const top = [...counts].filter(([k, n]) => k !== ABSTAINED && n > 0).sort((a, b) => b[1] - a[1])[0]?.[0];
    if (top !== undefined) next.push(cliCommand(env, ["sessions", "--where", scoreClauseText(plan.name, top, "judge")]));
    if (out.json) {
      out.data({
        name: plan.name,
        grain: plan.grain,
        judgeVersion: version,
        provider: base.name,
        model: base.model,
        matched,
        items,
        labelled: labelled.length,
        cached,
        calls: called,
        abstained,
        counts: Object.fromEntries(counts),
        spentUsd: spent,
        maxUsd: plan.maxUsd,
        stopped,
        left,
        scores: labelled,
        next,
      });
    } else {
      out.print(`Labelled ${plural(labelled.length, what)} as ${plan.name}${sampleNote}: ${plural(called, "model call")}, ${cached} cached, ${usd(spent)} of ${usd(plan.maxUsd)}`);
      const width = Math.max(...[...counts.keys()].map((k) => k.length));
      for (const [k, n] of counts) out.print(`  ${k.padEnd(width)}  ${n}`);
      if (stopped) out.warn(`Stopped at --max-usd ${usd(plan.maxUsd)}: the next call would pass it, so ${plural(left, what)} ${left === 1 ? "was" : "were"} left unlabelled. Raise --max-usd and run again; labels already made are cached.`);
      if (abstained) out.note(`${plural(abstained, what)} got "${ABSTAINED}": the model's answer was not one of the categories (the score comment says what it said).`);
      if (labelled.length) {
        out.print("");
        out.print("Count the labels by model:");
        out.print(`  ${next[0]}`);
        out.print("Check labels by hand:");
        out.print(`  ${next[1]}`);
        if (next[2]) {
          out.print(`List the sessions ${plan.grain === "turn" ? "with a turn " : ""}labelled ${top}:`);
          out.print(`  ${next[2]}`);
        }
      }
    }
    return stopped ? 1 : 0;
  });
}
