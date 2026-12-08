// coding.sh review create <queue> --where <q> --config <name>[,<name>...] [--grain session|turn] [--sample n [--stratify <label>]] [--assign <name>]
//                  | list | status <queue> | next <queue> | done <queue> <item> <value>|<name>=<value>... | skip <queue> <item>
//
// A review queue (src/scores/review.ts): the sessions a query matched, or with --grain turn their
// turns, scored by hand one at a time with one or more score configs. done writes human scores
// through addScore, the path `coding.sh score add` takes, so a value that does not fit its config
// is refused (exit 2). A turn's score is on its opening prompt event, as judge label --grain turn's.
// A queue with no pending items names what to do with its labels (finishedSteps). next shows the
// reviewer's own earlier notes on the item (earlierNotes), and the show that reads it: a turn's
// with --turn (readCommand).
import type { Context } from "../../core/context.ts";
import { createRedactor } from "../../core/redact.ts";
import type { ReviewItem, ScoreConfig } from "../../core/types.ts";
import { QueryError } from "../../query/where.ts";
import { shortener } from "../../core/session-ref.ts";
import type { Session } from "../../schema/index.ts";
import { cliError as scoreCliError, labelCategories, readValue } from "../../scores/cli.ts";
import { completeItem, completeItemMulti, configValues, createQueue, doneArgs, getQueue, listQueues, nextItem, queueConfigs, queueStatus, ReviewError, reviewStore, skipItem, type NextItem, type NextOptions, type QueueTurn } from "../../scores/review.ts";
import { addScore, hasScores, listScoreConfigs, listScores, ScoreError, whoami } from "../../scores/scores.ts";
import { positiveInt, UsageError } from "../args.ts";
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

/** The `review done` that completes an item, for the user's shell, its placeholder value quoted. */
const doneCommand = (c: CommandContext, it: NextItem) => cliCommand(c.env, doneArgs(it.queue, it.item, it.configs ?? [{ name: it.config, values: it.values }]));

/**
 * The `show` that reads an item, for the user's shell: its session by `ref`, and for a turn whose
 * number the turns view gave (NextItem.turn) only that turn's events, with --turn.
 */
function readCommand(env: NodeJS.ProcessEnv, ref: string, it: NextItem): string {
  const args = ["show", ref];
  if (it.target === "event" && it.turn !== undefined) args.push("--turn", String(it.turn));
  return cliCommand(env, args);
}

/** A queue's next item, its commands named for the user's shell, and the reviewer's earlier notes on it, as --json prints it. */
const shown = async (c: CommandContext, ctx: Context, it: NextItem | undefined) => {
  if (!it) return null;
  const ref = (await shortener(ctx.index))(it.sessionId ?? it.targetId);
  return { ...it, command: doneCommand(c, it), read: readCommand(c.env, ref, it), ...(await earlierNotes(ctx, it)) };
};

/** Most of a reviewer's earlier notes review next shows on an item, newest first. */
const NOTES_SHOWN = 3;
/** Longest note review next prints on a line, as its prompt line. */
const NOTE_CHARS = 200;

interface EarlierNote {
  /** The score's name. */
  score: string;
  /** Its note (scoreNote): a text score's value, then its comment, redacted, on one line. */
  note: string;
  ts: number;
}

/**
 * The notes the person running the command wrote on the item before: their own human scores
 * (whoami) on the item's target, a session or a turn's prompt event (where review done puts a
 * turn's score), that carry a note (scoreNote). Scores under the queue's own configs are the labels
 * it collects, not notes, so they are left out, as are judge scores and other people's. Newest
 * first, at most NOTES_SHOWN; moreNotes counts the rest. Both absent when there are none.
 */
async function earlierNotes(ctx: Context, it: NextItem): Promise<{ notes?: EarlierNote[]; moreNotes?: number }> {
  if (!hasScores(ctx.index)) return {};
  const own = new Set(it.configs ? it.configs.map((x) => x.name) : [it.config]);
  const scores = (await listScores(ctx.index, { target: it.target, targetId: it.targetId, source: "human", by: whoami(ctx.env) }).catch(fail())).filter((s) => !own.has(s.name));
  if (!scores.length) return {};
  // Loaded when called, as finishedSteps loads judge/label.ts: discover.ts brings it.
  const { scoreNote } = await import("../../judge/discover.ts");
  const redactor = createRedactor({ redact: ctx.config.capture.redact, patterns: ctx.config.capture.redactPatterns, env: ctx.env });
  const all: (EarlierNote & { id: string })[] = [];
  for (const s of scores) {
    const note = scoreNote(s, redactor);
    if (note !== undefined) all.push({ score: s.name, note, ts: s.ts, id: s.id });
  }
  if (!all.length) return {};
  all.sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const notes = all.slice(0, NOTES_SHOWN).map(({ score, note, ts }) => ({ score, note, ts }));
  return all.length > NOTES_SHOWN ? { notes, moreNotes: all.length - NOTES_SHOWN } : { notes };
}

/** A step a finished queue prints: what it does, and the command. */
interface Step {
  label: string;
  command: string;
}

/** Read as a flag when it follows a space (args.ts), so a printed command can't pass it as a value. */
const flagLike = (v: string) => /^-\D/.test(v);
/** --examples in the judge label step, when the queue has more items than this. */
const EXAMPLES = 4;
const DRY_RUN = "--dry-run prints the cost and calls no model";

/**
 * What to do with the labels of a queue that has no pending items, each a command that runs as
 * printed: score a skipped item, then for each config with labels, by its type. Text: judge
 * discover --notes groups the notes into categories. Categorical, boolean or numeric with the
 * judge's scores on the queue's items: judge agreement, which compares numbers on a numeric config.
 * Categorical without: judge label on the queue's query with some of the people's labels as
 * --examples, after the config gets abstained, which judge label needs. Boolean without, when the
 * config has a description: judge extract asks it. Numeric without: no step.
 * A config that can't make a valid command gets no step.
 */
async function finishedSteps(ctx: Context, env: NodeJS.ProcessEnv, name: string): Promise<Step[]> {
  const q = await getQueue(ctx.index, name);
  const items = await reviewStore(ctx.index).listReviewItems(q.name);
  const configs = await listScoreConfigs(ctx.index);
  const names = queueConfigs(q);
  const steps: Step[] = [];
  const skipped = items.filter((it) => it.status === "skipped");
  if (skipped[0]) {
    const specs = names.map((n) => ({ name: n, values: configValues(configs.find((x) => x.name === n)) }));
    steps.push({ label: `${skipped.length} skipped. Score item ${skipped[0].id}`, command: cliCommand(env, doneArgs(q.name, skipped[0].id, specs)) });
  }
  if (!items.some((it) => it.status === "done")) return steps;
  const turn = items.some((it) => it.target === "event");
  const target = turn ? "event" : "session";
  const grain = turn ? ["--grain", "turn"] : [];
  const ids = new Set(items.map((it) => it.targetId));
  const { ABSTAINED } = await import("../../judge/label.ts");
  const { peopleLabels } = await import("../../judge/agreement.ts");
  for (const cfgName of names) {
    const config = configs.find((x) => x.name === cfgName);
    if (!config || flagLike(cfgName)) continue;
    if (config.dataType === "text") {
      const label = categoryName(configs, cfgName);
      steps.push({ label: `Group the notes in ${cfgName} into categories for judge label (${DRY_RUN})`, command: cliCommand(env, ["judge", "discover", label, "--notes", cfgName, "--where", q.where, ...grain, "--dry-run"]) });
      continue;
    }
    const numeric = config.dataType === "numeric";
    if (config.dataType !== "categorical" && config.dataType !== "boolean" && !numeric) continue;
    if ((await listScores(ctx.index, { name: cfgName, source: "judge", target })).some((s) => ids.has(s.targetId))) {
      steps.push({ label: `Check the judge's ${cfgName} ${numeric ? "numbers" : "labels"} against yours`, command: cliCommand(env, ["judge", "agreement", cfgName, ...grain]) });
      continue;
    }
    if (numeric) continue;
    if (config.dataType === "boolean") {
      const prompt = config.description?.replace(/\s+/g, " ").trim();
      if (prompt && !flagLike(prompt)) steps.push({ label: `Have a model answer ${cfgName} too, then compare with judge agreement (${DRY_RUN})`, command: cliCommand(env, ["judge", "extract", cfgName, "--where", q.where, ...grain, "--type", "yes-no", "--prompt", prompt, "--dry-run"]) });
      continue;
    }
    // The config's categories without abstained; `first` adds abstained, and `over` means the config has no room for it.
    const run = labelCategories(env, config);
    const cats = run.categories;
    // judge label reads --categories as a trimmed comma list with no two in different cases.
    const clean = cats.every((x) => x === x.trim() && !x.includes(",")) && new Set(cats.map((x) => x.toLowerCase())).size === cats.length;
    if (run.over !== undefined || cats.length < 2 || !clean || flagLike(cats.join(","))) continue;
    if (run.first) steps.push({ label: `First add ${ABSTAINED}, the value an answer off the list gets, to the score config ${cfgName}`, command: run.first });
    // The examples are people's labels (peopleLabels, as judge label picks them); fewer than the queue's items leaves one to label.
    const labelled = [...peopleLabels(await listScores(ctx.index, { name: cfgName, source: "human", target }))].some(([id, v]) => ids.has(id) && cats.includes(v.value));
    const n = Math.min(EXAMPLES, items.length - 1);
    const examples = labelled && n > 0 ? ["--examples", String(n)] : [];
    const shownN = examples.length ? `, shown ${n} of your labels as examples` : "";
    steps.push({ label: `Have a model label the queue's query${shownN} (${DRY_RUN})`, command: cliCommand(env, ["judge", "label", cfgName, "--where", q.where, ...grain, "--categories", cats.join(","), ...examples, "--dry-run"]) });
  }
  return steps;
}

/** The score name judge discover proposes categories for: <config>-category, then -2, -3 and on while a config that is not categorical has it. */
function categoryName(configs: readonly ScoreConfig[], cfgName: string): string {
  // Score names are at most 100 characters.
  const base = `${cfgName.slice(0, 85)}-category`;
  for (let i = 1; ; i++) {
    const n = i === 1 ? base : `${base}-${i}`;
    const c = configs.find((x) => x.name === n);
    if (!c || c.dataType === "categorical") return n;
  }
}

/** Prints the steps of a queue with no pending items (finishedSteps); false when there are none. */
async function printFinished(c: CommandContext, ctx: Context, name: string): Promise<boolean> {
  const steps = await finishedSteps(ctx, c.env, name).catch(fail());
  for (const s of steps) c.out.next(s.label, s.command);
  return steps.length > 0;
}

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
    const pending = s.total - s.done - s.skipped;
    if (out.json) {
      // A finished queue's steps, as commands: absent while items are pending, or when there are none.
      const steps = pending ? [] : await finishedSteps(ctx, c.env, name).catch(fail());
      out.data(steps.length ? { ...s, next: steps.map((x) => x.command) } : s);
      return 0;
    }
    const cfgText = s.configs ? `configs ${s.configs.join(", ")}` : `config ${s.config}`;
    out.print(`${s.queue}: ${s.done} done, ${s.skipped} skipped, ${pending} pending of ${s.total} (${cfgText})`);
    if (pending) out.next("Review the next one", `coding.sh review next ${s.queue}`);
    else await printFinished(c, ctx, name);
    return 0;
  }, { create: false });
}

async function next(c: CommandContext): Promise<number> {
  const { out } = c;
  const name = c.positionals[0]!;
  return withContext(c, async (ctx) => {
    const it = await nextOf(ctx, name).catch(fail());
    if (out.json) {
      out.data({ next: await shown(c, ctx, it) });
      return 0;
    }
    if (!it) {
      out.ok(`Review queue ${name} is done: no pending items`);
      if (!(await printFinished(c, ctx, name))) out.next("See its counts", `coding.sh review status ${name}`);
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
    const { notes, moreNotes } = await earlierNotes(ctx, it);
    if (notes) {
      out.print("  Your earlier notes");
      for (const n of notes) out.print(`    ${n.score} (${ago(n.ts)}): ${n.note.slice(0, NOTE_CHARS)}`);
      // score list has no filter by person: it lists every human score on the item, these among them.
      const target = it.target === "event" ? `event:${it.targetId}` : session;
      if (moreNotes) out.print(`    ${moreNotes} more: ${cliCommand(c.env, ["score", "list", "--target", target, "--source", "human", "--json"])}`);
    }
    // A turn without a number (no turns view) is read in its session: show refuses a --turn it can't number.
    const readLabel = it.target !== "event" ? "Read it" : it.turn !== undefined ? "Read the turn" : "Read its session";
    out.next(readLabel, readCommand(c.env, session, it));
    const scoreHint = it.configs ? it.configs.map((cfg) => `${cfg.name}: ${cfg.values}`).join("; ") : `${it.config}: ${it.values}`;
    out.next(`Score it (${scoreHint})`, doneCommand(c, it));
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
        out.data({ item: r.item, score: r.score, next: await shown(c, ctx, after) });
        return 0;
      }
      out.ok(`Scored item ${r.item.id} of ${name}: ${r.score.name} = ${String(r.score.value)} on ${await itemText(ctx, r.item)}`);
      if (after) out.next(`Next: item ${after.item} (${after.config}: ${configValues(configs.find((x) => x.name === after.config))})`, `coding.sh review next ${name}`);
      else {
        out.note(`Review queue ${name} is done`);
        await printFinished(c, ctx, name);
      }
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
      out.data({ item: r.item, score: r.score, scores: r.scores, next: await shown(c, ctx, after) });
      return 0;
    }
    const summary = r.scores.map((s) => `${s.name} = ${String(s.value)}`).join(", ");
    out.ok(`Scored item ${r.item.id} of ${name}: ${summary} on ${await itemText(ctx, r.item)}`);
    if (after) {
      const afterHint = after.configs ? after.configs.map((cfg) => `${cfg.name}: ${cfg.values}`).join("; ") : `${after.config}: ${after.values}`;
      out.next(`Next: item ${after.item} (${afterHint})`, `coding.sh review next ${name}`);
    } else {
      out.note(`Review queue ${name} is done`);
      await printFinished(c, ctx, name);
    }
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
      out.data({ item: it, next: await shown(c, ctx, after) });
      return 0;
    }
    out.ok(`Skipped item ${it.id} of ${name}`);
    if (after) out.next(`Next: item ${after.item}`, `coding.sh review next ${name}`);
    else {
      out.note(`Review queue ${name} is done`);
      await printFinished(c, ctx, name);
    }
    return 0;
  });
}

/** "session <ref>", or for a turn "the prompt event <id> of session <ref>": the session by a reference that opens it when pasted. */
async function itemText(ctx: Context, it: ReviewItem): Promise<string> {
  const session = (await shortener(ctx.index))(it.sessionId ?? it.targetId);
  return it.target === "event" ? `the prompt event ${it.targetId} of session ${session}` : `session ${session}`;
}
