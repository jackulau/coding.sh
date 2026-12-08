// coding.sh review create <queue> --where <q> --config <name>[,<name>...] [--grain session|turn] [--sample n [--stratify <label>]] [--assign <name>]
//                  | list | status <queue> | next <queue> | done <queue> <item> <value>|<name>=<value>... | skip <queue> <item>
//
// A review queue (src/scores/review.ts): the sessions a query matched, or with --grain turn their
// turns, scored by hand one at a time with one or more score configs. done writes human scores
// through addScore, the path `coding.sh score add` takes, so a value that does not fit its config
// is refused (exit 2). A turn's score is on its opening prompt event, as judge label --grain turn's.
import type { Context } from "../../core/context.ts";
import type { ReviewItem } from "../../core/types.ts";
import { QueryError } from "../../query/where.ts";
import { shortener } from "../../core/session-ref.ts";
import type { Session } from "../../schema/index.ts";
import { cliError as scoreCliError, readValue } from "../../scores/cli.ts";
import { completeItem, completeItemMulti, configValues, createQueue, getQueue, listQueues, nextItem, queueConfigs, queueStatus, ReviewError, skipItem, type NextItem, type NextOptions, type QueueTurn } from "../../scores/review.ts";
import { addScore, listScoreConfigs, ScoreError, whoami } from "../../scores/scores.ts";
import { positiveInt, shellQuote, UsageError } from "../args.ts";
import { list as listFlag, queryCliError, str, withContext } from "../common.ts";
import { cliCommand } from "../next-steps.ts";
import { ago, CliError, plural } from "../output.ts";
import type { CommandContext } from "../types.ts";

/**
 * A ReviewError, QueryError or ScoreError as the CLI reports it: bad input exits 2, the rest 1.
 * With `env`, a query that matched nothing is printed for the user's shell.
 */
export function reviewCliError(e: unknown, raw?: string, config?: string, env?: NodeJS.ProcessEnv): unknown {
  if (e instanceof QueryError) return queryCliError(e, raw);
  if (e instanceof ScoreError) return scoreCliError(e);
  if (!(e instanceof ReviewError)) return e;
  switch (e.reason) {
    case "bad_name":
    case "bad_value":
      return new UsageError(e.message, { reason: "invalid_value" });
    case "no_review":
      return new CliError(e.message, { reason: "unsupported_store", next: ["coding.sh config get store.index shows which store is in use"] });
    case "unknown_config":
      // Name the config the user asked for, when it is one `score config` would take as typed.
      return new CliError(e.message, { reason: "not_found", next: ["Add a config, e.g.:", `coding.sh score config ${config && /^[\w.-]+$/.test(config) ? config : "<name>"} --type boolean`] });
    case "unknown_queue":
      return new CliError(e.message, { reason: "not_found", next: ["List the queues:", "coding.sh review list"] });
    case "unknown_item":
      return new CliError(e.message, { reason: "not_found" });
    case "queue_exists":
      return new CliError(e.message, { reason: "conflict", next: ["List the queues:", "coding.sh review list"] });
    case "no_match":
      return new CliError(e.message, { reason: "not_found", next: ["See what a query matches:", raw && env ? cliCommand(env, ["sessions", "--where", raw]) : "coding.sh sessions --where '<query>'"] });
    default:
      return new CliError(e.message, { reason: e.reason });
  }
}

const fail = (raw?: string, config?: string, env?: NodeJS.ProcessEnv) => (e: unknown) => Promise.reject(reviewCliError(e, raw, config, env));

/** A queue's next item, its command named for the user's shell, as --json prints it. */
const shown = (c: CommandContext, it: NextItem | undefined) => (it ? { ...it, command: c.out.command(it.command) } : null);

// Loaded when called, not at the top: judge-label.ts brings the model clients with it.

/** Each turn of the sessions that opens with a prompt, from the turns view (judge-label.ts turnRefs). */
const queueTurns = (ctx: Context) => async (sessions: readonly Session[]): Promise<QueueTurn[]> => {
  const { turnRefs } = await import("./judge-label.ts");
  return (await turnRefs(ctx, sessions, "review create")).map((r) => ({ sessionId: r.session.id, turn: r.turn ?? 0, promptId: r.targetId }));
};

/** The number of the turn a prompt event opens, from the turns view (NextOptions.turnOf); a store without one throws. */
export function turnOfPrompt(ctx: Context): NonNullable<NextOptions["turnOf"]> {
  return async (sessionId, promptId) => {
    const s = await ctx.index.getSession(sessionId);
    if (!s) return undefined;
    const { turnPrompts } = await import("./judge-label.ts");
    return (await turnPrompts(ctx, [s], "review next")).get(sessionId)?.find((t) => t.promptId === promptId)?.turn;
  };
}

/** The next item of a queue, with a turn's number when the store has a turns view. */
const nextOf = (ctx: Context, name: string): Promise<NextItem | undefined> => nextItem(ctx.index, name, { turnOf: turnOfPrompt(ctx) });

export async function run(c: CommandContext): Promise<number> {
  switch (c.action) {
    case "create":
      return create(c);
    case "list":
      return list(c);
    case "status":
      return status(c);
    case "next":
      return next(c);
    case "done":
      return done(c);
    case "skip":
      return skip(c);
    default:
      throw new UsageError(`unknown action ${JSON.stringify(c.action)}`);
  }
}

async function create(c: CommandContext): Promise<number> {
  const { out } = c;
  const name = c.positionals[0]!;
  const where = str(c.flags.where);
  if (where === undefined) throw new UsageError("--where is required: the sessions to review, e.g. --where 'is:flagged agent:codex'", { reason: "missing_value" });
  const rawConfigs = listFlag(c.flags.config).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  const configs: string[] = [];
  for (const cfg of rawConfigs) if (!configs.includes(cfg)) configs.push(cfg);
  if (!configs.length) throw new UsageError("--config is required: one or more score configs every item is scored with (coding.sh score configs)", { reason: "missing_value" });
  const grain = str(c.flags.grain) === "turn" ? "turn" : "session";
  const unit = grain === "turn" ? "turn" : "session";
  const sample = positiveInt(c.flags.sample, "sample");
  const stratify = str(c.flags.stratify)?.trim();
  if (c.flags.stratify !== undefined && !stratify) throw new UsageError("--stratify needs the name of a judge label, e.g. --stratify task-type", { reason: "missing_value" });
  if (stratify !== undefined && sample === undefined) throw new UsageError(`--stratify needs --sample <n>: how many ${unit}s to pick across the label's categories`, { reason: "missing_value" });
  const assign = str(c.flags.assign);
  if (assign !== undefined && !assign.trim()) throw new UsageError("--assign needs a name", { reason: "missing_value" });
  return withContext(c, async (ctx) => {
    const turns = grain === "turn" ? queueTurns(ctx) : undefined;
    const r = await createQueue(ctx.index, { name, where, configs, grain, turns, sample, stratify, assign: assign?.trim() }).catch(fail(where.trim(), configs[0], c.env));
    if (out.json) {
      // `sample` is the number --sample asked for; `total` is less when fewer could be picked.
      const data: Record<string, unknown> = { queue: r.queue, total: r.items.length, matched: r.matched };
      if (sample !== undefined) data.sample = sample;
      if (r.strata) data.strata = r.strata;
      out.data(data);
      return 0;
    }
    const of = r.items.length < r.matched ? ` (of ${r.matched} matching)` : "";
    const cfgLabel = r.queue.configs ? r.queue.configs.join(", ") : r.queue.config;
    out.ok(`Made review queue ${r.queue.name}: ${plural(r.items.length, unit)}${of}, scored with ${cfgLabel}${assign ? `, for ${assign.trim()}` : ""}`);
    if (r.strata) {
      const st = r.strata;
      out.print(`  By the judge's ${st.label}: ${Object.entries(st.categories).map(([k, v]) => `${k} ${v.picked} of ${v.matched}`).join(", ")}`);
      const left = [st.abstained ? `${st.abstained} the judge abstained on` : "", st.unlabelled ? `${plural(st.unlabelled, unit)} without the label` : ""].filter(Boolean);
      if (left.length) out.note(`Left out: ${left.join(", ")}`);
    }
    if (sample !== undefined && r.items.length < sample) out.note(`Only ${plural(r.items.length, unit)} of the ${sample} --sample asked for could be picked`);
    out.next("Review the first one", `coding.sh review next ${r.queue.name}`);
    return 0;
  });
}

async function list(c: CommandContext): Promise<number> {
  const { out } = c;
  return withContext(c, async (ctx) => {
    const queues = await listQueues(ctx.index).catch(fail());
    if (out.json) {
      out.data({ queues });
      return 0;
    }
    if (!queues.length) {
      out.note("No review queues yet");
      out.next("Make one from a query", "coding.sh review create <queue> --where '<query>' --config <score config>");
      return 0;
    }
    out.table(
      ["QUEUE", "CONFIG", "DONE", "SKIPPED", "TOTAL", "CREATED", "WHERE"],
      queues.map((q) => [q.queue, q.configs ? q.configs.join(", ") : q.config, String(q.done), String(q.skipped), String(q.total), ago(q.createdAt), q.where]),
    );
    return 0;
  }, { create: false });
}

async function status(c: CommandContext): Promise<number> {
  const { out } = c;
  const name = c.positionals[0]!;
  return withContext(c, async (ctx) => {
    const s = await queueStatus(ctx.index, name).catch(fail());
    if (out.json) {
      out.data(s);
      return 0;
    }
    const pending = s.total - s.done - s.skipped;
    const cfgText = s.configs ? `configs ${s.configs.join(", ")}` : `config ${s.config}`;
    out.print(`${s.queue}: ${s.done} done, ${s.skipped} skipped, ${pending} pending of ${s.total} (${cfgText})`);
    if (pending) out.next("Review the next one", `coding.sh review next ${s.queue}`);
    return 0;
  }, { create: false });
}

async function next(c: CommandContext): Promise<number> {
  const { out } = c;
  const name = c.positionals[0]!;
  return withContext(c, async (ctx) => {
    const it = await nextOf(ctx, name).catch(fail());
    if (out.json) {
      out.data({ next: shown(c, it) });
      return 0;
    }
    if (!it) {
      out.ok(`Review queue ${name} is done: no pending items`);
      out.next("See its counts", `coding.sh review status ${name}`);
      return 0;
    }
    // The session by a reference that opens it when pasted (core/session-ref.ts): a full id can need quoting, or be `latest`.
    const session = (await shortener(ctx.index))(it.sessionId ?? it.targetId);
    out.print(`Item ${it.item} of ${name} (${plural(it.pending, "pending item")})`);
    out.print(`  session  ${session}`);
    if (it.target === "event") out.print(`  turn     ${it.turn !== undefined ? `${it.turn}, ` : ""}event ${it.targetId}`);
    if (it.prompt !== undefined) out.print(`  prompt   ${it.prompt.replace(/\s+/g, " ").trim().slice(0, 200)}`);
    if (it.agent) out.print(`  agent    ${it.agent}`);
    if (it.title) out.print(`  title    ${it.title.replace(/[\r\n\t]+/g, " ").slice(0, 120)}`);
    if (it.flags.length) out.print(`  flags    ${it.flags.join(", ")}`);
    if (it.assignee) out.print(`  for      ${it.assignee}`);
    out.next(it.target === "event" ? "Read its session" : "Read it", `coding.sh show ${shellQuote(session)}`);
    const scoreHint = it.configs ? it.configs.map((cfg) => `${cfg.name}: ${cfg.values}`).join("; ") : `${it.config}: ${it.values}`;
    out.next(`Score it (${scoreHint})`, it.command);
    return 0;
  }, { create: false });
}

async function done(c: CommandContext): Promise<number> {
  const { out } = c;
  const [name, item, ...rawValues] = c.positionals as [string, string, ...string[]];
  return withContext(c, async (ctx) => {
    const q = await getQueue(ctx.index, name).catch(fail());
    const configs = await listScoreConfigs(ctx.index).catch((e) => Promise.reject(scoreCliError(e)));
    const qConfigs = queueConfigs(q);
    const comment = str(c.flags.comment);
    const by = whoami(ctx.env);
    const now = Date.now();
    if (qConfigs.length === 1 && rawValues.length === 1) {
      const raw = rawValues[0]!;
      const write = async (body: Record<string, unknown>) => {
        const config = configs.find((x) => x.id === body.configId);
        const value = readValue(raw, config?.dataType);
        return (await addScore(ctx.index, { ...body, value }, { by, source: "human", now })).score;
      };
      const r = await completeItem(ctx.index, name, item, raw, write, { comment, now }).catch(fail());
      const after = await nextOf(ctx, name).catch(fail());
      if (out.json) {
        out.data({ item: r.item, score: r.score, next: shown(c, after) });
        return 0;
      }
      out.ok(`Scored item ${r.item.id} of ${name}: ${r.score.name} = ${String(r.score.value)} on ${await itemText(ctx, r.item)}`);
      if (after) out.next(`Next: item ${after.item} (${after.config}: ${configValues(configs.find((x) => x.name === after.config))})`, `coding.sh review next ${name}`);
      else out.note(`Review queue ${name} is done`);
      return 0;
    }
    if (qConfigs.length === 1 && rawValues.length > 1) {
      throw new UsageError(`Review queue ${name} uses one config (${qConfigs[0]}): pass a single <value>`, { reason: "invalid_argument" });
    }
    const parsed: Record<string, unknown> = {};
    for (const token of rawValues) {
      const eq = token.indexOf("=");
      if (eq <= 0) {
        const expected = qConfigs.map((cfgName) => `${cfgName}=<${configValues(configs.find((x) => x.name === cfgName))}>`).join(" ");
        throw new UsageError(`Expected <config>=<value> pairs for multi-score queue ${name} (e.g. ${expected}), got ${JSON.stringify(token)}`, { reason: "invalid_value" });
      }
      const k = token.slice(0, eq).trim();
      const rawVal = token.slice(eq + 1);
      if (k in parsed) throw new UsageError(`Duplicate score for config ${JSON.stringify(k)}`, { reason: "invalid_value" });
      const cfg = configs.find((x) => x.name === k);
      parsed[k] = readValue(rawVal, cfg?.dataType);
    }
    const write = async (body: Record<string, unknown>) => (await addScore(ctx.index, body, { by, source: "human", now })).score;
    const r = await completeItemMulti(ctx.index, name, item, parsed, write, { comment, now }).catch(fail());
    const after = await nextOf(ctx, name).catch(fail());
    if (out.json) {
      out.data({ item: r.item, score: r.score, scores: r.scores, next: shown(c, after) });
      return 0;
    }
    const summary = r.scores.map((s) => `${s.name} = ${String(s.value)}`).join(", ");
    out.ok(`Scored item ${r.item.id} of ${name}: ${summary} on ${await itemText(ctx, r.item)}`);
    if (after) {
      const afterHint = after.configs ? after.configs.map((cfg) => `${cfg.name}: ${cfg.values}`).join("; ") : `${after.config}: ${after.values}`;
      out.next(`Next: item ${after.item} (${afterHint})`, `coding.sh review next ${name}`);
    } else out.note(`Review queue ${name} is done`);
    return 0;
  });
}

async function skip(c: CommandContext): Promise<number> {
  const { out } = c;
  const [name, item] = c.positionals as [string, string];
  return withContext(c, async (ctx) => {
    const it = await skipItem(ctx.index, name, item).catch(fail());
    const after = await nextOf(ctx, name).catch(fail());
    if (out.json) {
      out.data({ item: it, next: shown(c, after) });
      return 0;
    }
    out.ok(`Skipped item ${it.id} of ${name}`);
    if (after) out.next(`Next: item ${after.item}`, `coding.sh review next ${name}`);
    else out.note(`Review queue ${name} is done`);
    return 0;
  });
}

/** "session <ref>", or for a turn "the prompt event <id> of session <ref>": the session by a reference that opens it when pasted. */
async function itemText(ctx: Context, it: ReviewItem): Promise<string> {
  const session = (await shortener(ctx.index))(it.sessionId ?? it.targetId);
  return it.target === "event" ? `the prompt event ${it.targetId} of session ${session}` : `session ${session}`;
}
