// coding.sh score add|list|config|configs|recode: typed scores from the command line.
//
//   coding.sh score add latest helpfulness 4 --comment "fixed it first try"
//   coding.sh score add event:evt_123 correct false --source code
//   coding.sh score list --name helpfulness --json
//   coding.sh score config helpfulness --type numeric --min 0 --max 5
//   coding.sh score recode task-type --map question=feature --dry-run
import { parseSince, positiveInt, UsageError } from "../cli/args.ts";
import { autoIngest, list, num, readIngest, resolveSession, str, withContext } from "../cli/common.ts";
import { cliCommand, rerunWith } from "../cli/next-steps.ts";
import { ago, CliError, plural } from "../cli/output.ts";
import type { CommandContext } from "../cli/types.ts";
import type { Context } from "../core/context.ts";
import { shortener } from "../core/session-ref.ts";
import { FileEvalStore } from "../datasets/store.ts";
import { scoreClauseText } from "../query/where.ts";
import type { Score, ScoreConfig, ScoreDataType, ScoreFilter, ScoreSource, ScoreTarget } from "../core/types.ts";
import { ABSTAINED } from "../judge/label.ts";
import { addScore, addScoreConfig, listScoreConfigs, listScores, MAX_CATEGORIES, recodeScores, SCORE_DATA_TYPES, SCORE_TARGETS, ScoreError, whoami, type RecodePair, type StrandedCategory } from "./scores.ts";

/** ScoreError → the CLI's errors: bad input exits 2, the rest 1. */
export function cliError(e: unknown): unknown {
  if (!(e instanceof ScoreError)) return e;
  if (e.status === 400) return new UsageError(e.message, { reason: "invalid_score" });
  if (e.status === 404) return new CliError(e.message, { reason: "not_found", next: ["List sessions:", "coding.sh sessions"] });
  if (e.status === 409) return new CliError(e.message, { reason: "conflict", next: ["List configs:", "coding.sh score configs"] });
  if (e.status === 501) return new CliError(e.message, { reason: "unsupported_store", next: ["coding.sh config get store.index shows which store is in use"] });
  return new CliError(e.message, { reason: "error" });
}

const TARGET_HELP = "session:<id>, event:<id>, case:<id> or run:<id> (an eval run or fan-out run id)";

/** Whether `id` names a stored eval run or any session's fan-out runId. */
async function runExists(ctx: Context, id: string): Promise<boolean> {
  if ((await ctx.index.listRuns()).some((r) => r.id === id)) return true;
  return (await ctx.index.listSessions({ runId: id, limit: 1 })).length > 0;
}

/** Whether any version of any dataset has a case with this id. */
async function caseExists(ctx: Context, id: string): Promise<boolean> {
  const store = new FileEvalStore({ env: ctx.env, index: ctx.index });
  for (const d of await store.listDatasets()) {
    for (const v of await store.listDatasetVersions(d.id)) {
      if ((await store.getDataset(d.id, v.version))?.cases.some((c) => c.id === id)) return true;
    }
  }
  return false;
}

/** `kind:id`, or a session id (prefix or "latest"). `exists`: a run target must be a stored run (score add). */
async function resolveTarget(ctx: Context, raw: string, exists = false): Promise<{ target: ScoreTarget; targetId: string }> {
  const colon = raw.indexOf(":");
  const kind = colon > 0 ? raw.slice(0, colon) : "";
  if ((SCORE_TARGETS as readonly string[]).includes(kind)) {
    const id = raw.slice(colon + 1);
    if (!id) throw new UsageError(`${kind}: needs an id, e.g. ${kind}:abc123`, { reason: "bad_arg" });
    if (kind === "run" && exists && !(await runExists(ctx, id))) {
      throw new CliError(`run not found: ${id}`, {
        reason: "not_found",
        next: ["A run id is an eval run's run_… id or a fan-out run's id (CODING_SH_RUN_ID). Score a session instead:", "coding.sh score add latest outcome true"],
      });
    }
    if (kind === "case" && exists && !(await caseExists(ctx, id))) {
      throw new CliError(`case not found: ${id}`, { reason: "not_found", next: ["A case id is the id of a case in a dataset. List the datasets:", "coding.sh dataset list"] });
    }
    if (kind !== "session") return { target: kind as ScoreTarget, targetId: id };
    return { target: "session", targetId: (await resolveSession(ctx, id)).id };
  }
  if (kind === "exp" || kind === "experiment") {
    throw new UsageError(`an experiment is not a score target: score its runs or cases instead (${TARGET_HELP})`, { reason: "bad_arg" });
  }
  const s = await resolveSession(ctx, raw).catch((e: unknown) => {
    // `foo:bar` that is not a session either: name the targets, not "can't find session".
    if (/^[a-z]+$/.test(kind) && e instanceof CliError && e.reason === "not_found") throw new UsageError(`unknown score target ${kind}: use ${TARGET_HELP}, or a session id`, { reason: "bad_arg" });
    throw e;
  });
  return { target: "session", targetId: s.id };
}

/** The value as typed, read as its data type (or as the type it looks like). */
export function readValue(raw: string, type: ScoreDataType | undefined): unknown {
  const t = type ?? (/^(true|false)$/i.test(raw) ? "boolean" : raw.trim() !== "" && Number.isFinite(Number(raw)) ? "numeric" : "categorical");
  if (t === "numeric") return raw.trim() !== "" && Number.isFinite(Number(raw)) ? Number(raw) : raw;
  if (t === "boolean") {
    const v = raw.toLowerCase();
    if (["true", "1", "pass", "yes"].includes(v)) return true;
    if (["false", "0", "fail", "no"].includes(v)) return false;
    return raw;
  }
  return raw;
}

function shown(s: Score): string {
  return typeof s.value === "string" ? s.value : String(s.value);
}

async function add(c: CommandContext, ctx: Context): Promise<number> {
  const [rawTarget, name, rawValue] = c.positionals;
  if (!rawTarget || !name || rawValue === undefined) throw new UsageError("score add needs <target> <name> <value>, e.g. coding.sh score add latest outcome true", { reason: "missing_arg" });
  const { target, targetId } = await resolveTarget(ctx, rawTarget, true);
  const type = str(c.flags.type) as ScoreDataType | undefined;
  const configs = await listScoreConfigs(ctx.index).catch((e) => Promise.reject(cliError(e)));
  const configId = str(c.flags.config);
  const config = configId !== undefined ? configs.find((x) => x.id === configId) : configs.find((x) => x.name === name);
  if (configId !== undefined && !config) throw new CliError(`unknown score config ${JSON.stringify(configId)}`, { reason: "not_found", exitCode: 2, next: ["List configs:", "coding.sh score configs"] });
  const body: Record<string, unknown> = { target, targetId, name, value: readValue(rawValue, type ?? config?.dataType) };
  if (type) body.dataType = type;
  if (configId !== undefined) body.configId = configId;
  for (const [flag, key] of [["comment", "comment"], ["id", "id"], ["judge-version", "judgeVersion"], ["source", "source"]] as const) {
    const v = str(c.flags[flag]);
    if (v !== undefined) body[key] = v;
  }
  const session = str(c.flags.session);
  if (session !== undefined && target !== "session") body.sessionId = (await resolveSession(ctx, session)).id;
  // The same --id replaces the score it held on any target and name: keep that score to say which.
  const [held] = typeof body.id === "string" ? await listScores(ctx.index, { id: body.id }).catch(() => []) : [];
  const r = await addScore(ctx.index, body, { by: whoami(ctx.env), source: "human", now: Date.now() }).catch((e) => Promise.reject(cliError(e)));
  const replaced = held && r.changed && (held.target !== r.score.target || held.targetId !== r.score.targetId || held.name !== r.score.name) ? held : undefined;
  if (c.out.json) {
    const doc: Record<string, unknown> = { score: r.score, created: r.created, changed: r.changed };
    if (replaced) doc.replaced = replaced;
    c.out.data(doc);
    return 0;
  }
  c.out.print(r.score.id);
  // A session by a reference that opens it when pasted (core/session-ref.ts): a full id can need quoting, or be `latest`.
  const ref = r.score.target === "session" || replaced?.target === "session" ? await shortener(ctx.index) : undefined;
  const on = (s: Score) => `on ${s.target} ${ref && s.target === "session" ? ref(s.targetId) : s.targetId}`;
  c.out.ok(`${r.changed ? (r.created || replaced ? "Scored" : "Updated") : "Unchanged:"} ${r.score.name} = ${shown(r.score)} (${r.score.dataType}) ${on(r.score)}`);
  if (replaced) c.out.warn(`--id ${r.score.id} held ${replaced.name} = ${shown(replaced)} ${on(replaced)}; that score is replaced. Give another --id to keep both.`);
  return 0;
}

async function listCmd(c: CommandContext, ctx: Context): Promise<number> {
  const limit = positiveInt(c.flags.limit, "limit") ?? 50;
  // One more than --limit says whether the list is cut; only then are the rest counted.
  const f: ScoreFilter = { limit: limit + 1 };
  const rawTarget = str(c.flags.target);
  if (rawTarget !== undefined) Object.assign(f, await resolveTarget(ctx, rawTarget));
  const name = str(c.flags.name);
  if (name) f.name = name;
  const source = str(c.flags.source) as ScoreFilter["source"];
  if (source) f.source = source;
  const session = str(c.flags.session);
  if (session !== undefined) f.sessionId = (await resolveSession(ctx, session)).id;
  const since = str(c.flags.since);
  if (since !== undefined) f.since = parseSince(since);
  const found = await listScores(ctx.index, f).catch((e) => Promise.reject(cliError(e)));
  const cut = found.length > limit;
  const items = found.slice(0, limit);
  // An undefined limit lists every score that matches the filters.
  const total = cut ? (await listScores(ctx.index, { ...f, limit: undefined })).length : items.length;
  if (c.out.json) {
    const doc: Record<string, unknown> = { items };
    if (cut) doc.total = total;
    c.out.data(doc);
    return 0;
  }
  if (!items.length) {
    const filtered = Object.keys(f).some((k) => k !== "limit");
    c.out.note(filtered ? "No scores match these filters." : "No scores yet.");
    if (filtered) c.out.next("List every score", "coding.sh score list");
    else c.out.next("Score the latest session", "coding.sh score add latest outcome true");
    return 0;
  }
  c.out.table(
    ["WHEN", "TARGET", "NAME", "VALUE", "SOURCE", "BY"],
    items.map((s) => [ago(s.ts), `${s.target}:${s.targetId}`, s.name, shown(s), s.source, s.by]),
  );
  c.out.note(cut ? `${items.length} of ${plural(total, "score")}` : plural(items.length, "score"));
  if (cut) c.out.next(`See all ${total}`, rerunWith(c, ["score", "list"], "limit", String(total), { short: "n" }));
  return 0;
}

async function config(c: CommandContext, ctx: Context): Promise<number> {
  const [name] = c.positionals;
  if (!name) throw new UsageError("score config needs <name>, e.g. coding.sh score config helpfulness --type numeric --min 0 --max 5", { reason: "missing_arg" });
  const type = str(c.flags.type);
  if (!type) throw new UsageError(`score config needs --type (${SCORE_DATA_TYPES.join(", ")})`, { reason: "missing_flag" });
  const body: Record<string, unknown> = { name, dataType: type };
  const id = str(c.flags.id);
  if (id !== undefined) body.id = id;
  const min = num(c.flags.min);
  if (min !== undefined) body.min = min;
  const max = num(c.flags.max);
  if (max !== undefined) body.max = max;
  const cats = list(c.flags.categories).flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean);
  if (cats.length) body.categories = cats;
  const description = str(c.flags.description);
  if (description !== undefined) body.description = description;
  const r = await addScoreConfig(ctx.index, body, Date.now()).catch((e) => Promise.reject(cliError(e)));
  if (c.out.json) {
    c.out.data(r.stranded ? { config: r.config, created: r.created, stranded: r.stranded } : { config: r.config, created: r.created });
    return 0;
  }
  c.out.print(r.config.id);
  c.out.ok(`${r.created ? "Created" : "Saved"} config ${r.config.name} (${describe(r.config)})`);
  if (r.stranded) await strandedNote(c, ctx, r.config, r.stranded, r.added ?? []);
  return 0;
}

/** The score config command that makes `config` categorical with `categories`, keeping its id and description. */
export function categoriesCommand(env: NodeJS.ProcessEnv, config: ScoreConfig, categories: readonly string[]): string {
  const args = ["score", "config", config.name, "--type", "categorical", "--categories", categories.join(",")];
  if (config.description !== undefined) args.push("--description", config.description);
  if (config.id !== config.name) args.push("--id", config.id);
  return cliCommand(env, args);
}

/** A judge label run under a categorical score config, from labelCategories. */
export interface LabelCategories {
  /** Its --categories: the ones asked for, without abstained. */
  categories: string[];
  /** The score config command to run first when the config lacks one of them or abstained. It keeps every category the config has. */
  first?: string;
  /** How many categories the config would need, when that is more than MAX_CATEGORIES. No score config command can add them, so the label run can't run; `first` is absent. */
  over?: number;
}

/**
 * The categories a judge label run can take under the categorical score config `config`: `categories`
 * (by default the config's own) without abstained, which judge label stores for an answer off the
 * list and so refuses as a category. The config must allow each of them and abstained, at most
 * MAX_CATEGORIES in all; `first` adds what it lacks, and `over` says it can't. Fewer than two
 * categories is the caller's to check: judge label needs two.
 */
export function labelCategories(env: NodeJS.ProcessEnv, config: ScoreConfig, categories: readonly string[] = config.categories ?? []): LabelCategories {
  const have = config.categories ?? [];
  const out: LabelCategories = { categories: [...new Set(categories)].filter((x) => x !== ABSTAINED) };
  const add = [...out.categories, ABSTAINED].filter((x) => !have.includes(x));
  if (have.length + add.length > MAX_CATEGORIES) out.over = have.length + add.length;
  else if (add.length) out.first = categoriesCommand(env, config, [...have, ...add]);
  return out;
}

/**
 * Labels left in categories the new config dropped: how many in each, and the next step. When the
 * config adds at most one category besides abstained, the change reads as a merge or a rename, so it
 * names the score recode that moves the people's labels (to the one new category, else to a
 * <CATEGORY> to pick from the config's, abstained left out). A review queue of the sessions they are
 * on follows, or of the turns when every one is on a turn's prompt event (onTurnPrompts), except for
 * a plain rename: one dropped category with labels and one new category.
 */
async function strandedNote(c: CommandContext, ctx: Context, config: ScoreConfig, stranded: readonly StrandedCategory[], added: readonly string[]): Promise<void> {
  const name = config.name;
  const total = stranded.reduce((n, x) => n + x.count, 0);
  const from = (x: StrandedCategory) => {
    const sources = (Object.entries(x.sources) as [ScoreSource, number][]).map(([source, n]) => `${n} from ${SOURCE_WORDS[source]}`);
    return sources.length === 1 ? sources[0] : `${x.count}: ${sources.join(", ")}`;
  };
  const one = total === 1;
  c.out.warn(
    `${plural(total, "label")} named ${name} ${one ? "is in a category" : "are in categories"} this config no longer has: ${stranded.map((x) => `${x.category} (${from(x)})`).join(", ")}. ` +
      `Relabel ${one ? "it" : "them"} in the config's categories, or add ${stranded.length === 1 ? "the category" : "the categories"} back.`,
  );
  const people = stranded.reduce((n, x) => n + (x.sources.human ?? 0), 0);
  // No person's label belongs in abstained, the value judge label stores for an answer off the list: it is no target.
  const targets = labelCategories(ctx.env, config).categories;
  const fresh = added.filter((x) => x !== ABSTAINED);
  const rename = stranded.length === 1 && fresh.length === 1;
  const recode = people > 0 && fresh.length <= 1 && targets.length > 0;
  if (recode) {
    const to = fresh[0] ?? "<CATEGORY>";
    const them = `the ${plural(people, "label")} from people`;
    const step = rename
      ? `Renamed ${stranded[0]!.category} to ${to}? Move ${them} there in place`
      : fresh.length
        ? `Merged them into ${to}? Move ${them} there in place`
        : `Merged into another category? Move ${them} there in place, with one of ${targets.join(", ")} for ${to}`;
    c.out.next(step, cliCommand(ctx.env, ["score", "recode", name, "--map", stranded.map((x) => `${x.category}=${to}`).join(",")]));
  }
  if (rename && people) return;
  const where = stranded.map((x) => scoreClauseText(name, x.category)).join(" OR ");
  const args = ["review", "create", await relabelQueue(ctx, name), "--where", where, "--config", name];
  const turns = await onTurnPrompts(ctx, name, stranded);
  if (turns) args.push("--grain", "turn");
  c.out.next(`${recode ? "Or review" : "Review"} the ${turns ? "turns" : "sessions"} they are on and relabel them`, cliCommand(ctx.env, args));
}

/**
 * Whether every label in the stranded categories is on the prompt event that opens a turn
 * (turnPrompts), so a queue of turns holds each of them. A label on a session or on another event,
 * a store without a turns view, or an error is false: the queue of sessions.
 */
async function onTurnPrompts(ctx: Context, name: string, stranded: readonly StrandedCategory[]): Promise<boolean> {
  const labels = (await listScores(ctx.index, { name }).catch(() => [])).filter((s) => stranded.some((x) => x.category === s.value));
  if (!labels.length || labels.some((s) => s.target !== "event" || s.sessionId === undefined)) return false;
  const prompts = await (async () => {
    const sessions = await Promise.all([...new Set(labels.map((s) => s.sessionId!))].map((id) => ctx.index.getSession(id)));
    const { turnPrompts } = await import("../cli/commands/judge-label.ts");
    return turnPrompts(ctx, sessions.filter((s) => s !== undefined), "score config");
  })().catch(() => undefined);
  if (!prompts) return false;
  const ids = new Set([...prompts.values()].flat().map((t) => t.promptId));
  return labels.every((s) => ids.has(s.targetId));
}

const SOURCE_WORDS: Record<ScoreSource, string> = { human: "people", judge: "the judge", code: "code", api: "the API", monitor: "monitors" };

/** The sources in words: people, people or the judge, people, the judge or code. */
const whose = (sources: readonly ScoreSource[]) => sources.map((s) => SOURCE_WORDS[s]).join(", ").replace(/, (?=[^,]*$)/, " or ");

/** A review queue name no queue has yet, in the names `review create` takes: <name>-relabel, then <name>-relabel-2 and on. */
async function relabelQueue(ctx: Context, name: string): Promise<string> {
  const base = `${name.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 54) || "label"}-relabel`;
  const taken = new Set((await ctx.index.listReviewQueues?.())?.map((q) => q.name) ?? []);
  let queue = base;
  for (let i = 2; taken.has(queue); i++) queue = `${base}-${i}`;
  return queue.length <= 64 ? queue : base;
}

function describe(x: ScoreConfig): string {
  if (x.dataType === "numeric") return x.min === undefined && x.max === undefined ? "numeric" : `numeric ${x.min ?? "-∞"}..${x.max ?? "∞"}`;
  if (x.dataType === "categorical") return `categorical: ${x.categories?.join(", ")}`;
  return x.dataType;
}

async function configs(c: CommandContext, ctx: Context): Promise<number> {
  const items = await listScoreConfigs(ctx.index).catch((e) => Promise.reject(cliError(e)));
  if (c.out.json) {
    c.out.data({ items });
    return 0;
  }
  if (!items.length) {
    c.out.note("No score configs yet. A config fixes a score name's type and allowed values.");
    c.out.next("Add one", "coding.sh score config helpfulness --type numeric --min 0 --max 5");
    return 0;
  }
  c.out.table(["ID", "NAME", "TYPE", "DESCRIPTION"], items.map((x) => [x.id, x.name, describe(x), x.description ?? ""]));
  return 0;
}

/** `--map` pairs: OLD=NEW, split at the first =, both sides trimmed as score config trims its categories. */
function mapPairs(v: CommandContext["flags"][string]): RecodePair[] {
  return list(v).map((x) => {
    const eq = x.indexOf("=");
    const from = x.slice(0, Math.max(eq, 0)).trim();
    const to = x.slice(eq + 1).trim();
    if (eq < 0 || !from || !to) throw new UsageError(`--map takes OLD=NEW, the category the labels are in and the one to move them to, got ${JSON.stringify(x)}`, { reason: "bad_arg", suggestion: "--map question=feature" });
    return { from, to };
  });
}

async function recode(c: CommandContext, ctx: Context): Promise<number> {
  const [name] = c.positionals;
  if (!name) throw new UsageError("score recode needs <name>, e.g. coding.sh score recode task-type --map question=feature", { reason: "missing_arg" });
  const map = mapPairs(c.flags.map);
  if (!map.length) throw new UsageError("score recode needs --map OLD=NEW, e.g. --map question=feature", { reason: "missing_flag" });
  const sources = [...new Set(list(c.flags.source))] as ScoreSource[];
  if (!sources.length) sources.push("human");
  const dryRun = c.flags["dry-run"] === true;
  const r = await recodeScores(ctx.index, { name, map, sources, dryRun }).catch((e) => Promise.reject(cliError(e)));
  const total = r.moved.reduce((n, x) => n + x.count, 0);
  if (c.out.json) {
    const doc: Record<string, unknown> = { outcome: dryRun ? "planned" : "recoded", name, sources, moved: r.moved };
    if (r.left.length) doc.left = r.left;
    c.out.data(doc);
    return 0;
  }
  for (const x of r.moved) {
    if (x.count) c.out.ok(`${dryRun ? "Would move" : "Moved"} ${plural(x.count, "label")} named ${name} from ${x.from} to ${x.to}`);
    else if (!r.left.some((l) => l.category === x.from)) c.out.note(`No label named ${name} is in ${x.from}: nothing to move`);
    else c.out.note(`No label from ${whose(sources)} named ${name} is in ${x.from}`);
  }
  if (r.left.length) leftNote(c, name, sources, r.left);
  if (dryRun && total) {
    c.out.note("Dry run: nothing changed.");
    const args = ["score", "recode", name, "--map", r.moved.filter((x) => x.count).map((x) => `${x.from}=${x.to}`).join(",")];
    if (c.flags.source !== undefined) args.push("--source", sources.join(","));
    c.out.next("Move them", cliCommand(ctx.env, args));
  }
  await judgeAgain(c, ctx, name, r.left, map);
  return 0;
}

/** Labels in a recoded category from sources the recode left alone: how many, and from whom. */
function leftNote(c: CommandContext, name: string, sources: readonly ScoreSource[], left: readonly StrandedCategory[]): void {
  const total = left.reduce((n, x) => n + x.count, 0);
  const from = (x: StrandedCategory) => (Object.entries(x.sources) as [ScoreSource, number][]).map(([source, n]) => `${n} from ${SOURCE_WORDS[source]}`).join(", ");
  c.out.warn(
    `Left ${plural(total, "label")} named ${name} where ${total === 1 ? "it is" : "they are"}: ${left.map((x) => `${x.category} (${from(x)})`).join(", ")}. ` +
      `Only labels from ${whose(sources)} move unless --source names others.`,
  );
}

/**
 * A judge label the recode left came from a judge version that chose among the old categories, so it
 * is not moved by default. The step labels those sessions (or turns) again with the config's
 * categories, abstained left out, as a dry run that prints the count and the cost. A config without
 * abstained gets the score config step that adds it first, as judge label needs it; when that would
 * pass MAX_CATEGORIES, or fewer than two categories are left, a note says why there is no step.
 * With no config, the categories are the label values left after the recode (recodedCategories).
 */
async function judgeAgain(c: CommandContext, ctx: Context, name: string, left: readonly StrandedCategory[], map: readonly RecodePair[]): Promise<void> {
  const judged = left.filter((x) => x.sources.judge);
  if (!judged.length) return;
  const config = (await listScoreConfigs(ctx.index).catch(() => [])).find((x) => x.name === name);
  const onTurns = (await listScores(ctx.index, { name, source: "judge" }).catch(() => [])).filter((s) => judged.some((x) => x.category === s.value));
  const args = ["judge", "label", name, "--where", judged.map((x) => scoreClauseText(name, x.category, "judge")).join(" OR ")];
  if (onTurns.length && onTurns.every((s) => s.target === "event")) args.push("--grain", "turn");
  const step = "The judge chose among the old categories: label those again with the new ones";
  if (!config?.categories) {
    const categories = await recodedCategories(ctx, name, map);
    if (categories.length < 2) {
      c.out.note(`The judge chose among the old categories. Labelling those again needs at least two categories besides ${ABSTAINED}; after the recode the labels have ${categories.length ? `only ${categories[0]}` : "none"}.`);
      return;
    }
    // judge label takes one category fewer than a config allows: the config it adds needs abstained too.
    if (categories.length > MAX_CATEGORIES - 1) {
      c.out.note(`The judge chose among the old categories. Labelling those again takes at most ${MAX_CATEGORIES - 1} categories besides ${ABSTAINED}; after the recode the labels have ${categories.length}.`);
      return;
    }
    c.out.next(step, cliCommand(ctx.env, [...args, "--categories", categories.join(","), "--dry-run"]));
    return;
  }
  const run = labelCategories(ctx.env, config);
  if (run.over !== undefined) {
    c.out.note(`The judge chose among the old categories. Labelling those again needs ${ABSTAINED} in the config too, ${run.over} categories, and a config allows ${MAX_CATEGORIES}.`);
    return;
  }
  if (run.categories.length < 2) {
    c.out.note(`The judge chose among the old categories. Labelling those again needs at least two categories besides ${ABSTAINED}; the config has ${run.categories.length}.`);
    return;
  }
  args.push("--categories", run.categories.join(","), "--dry-run");
  if (run.first) {
    c.out.next(`${step}. First add ${ABSTAINED}, the value an answer off the list gets, to the config`, run.first);
    c.out.next("Then label them again", cliCommand(ctx.env, args));
  } else c.out.next(step, cliCommand(ctx.env, args));
}

/**
 * The categories of a score with no config once the recode is done: its categorical label values
 * from every source, each through the map (OLD to NEW), abstained left out, once each and sorted.
 * The judge's labels the recode left count under their new category, as labelling them again puts
 * them there.
 */
async function recodedCategories(ctx: Context, name: string, map: readonly RecodePair[]): Promise<string[]> {
  const to = new Map(map.map((p) => [p.from, p.to]));
  const values = (await listScores(ctx.index, { name }).catch(() => [])).flatMap((s) => (s.dataType === "categorical" && typeof s.value === "string" ? [to.get(s.value) ?? s.value] : []));
  return [...new Set(values)].filter((x) => x !== ABSTAINED).sort();
}

export async function run(c: CommandContext): Promise<number> {
  return withContext(c, async (ctx) => {
    switch (c.action) {
      case "add":
        await autoIngest(ctx, readIngest(c));
        return add(c, ctx);
      case "list":
        await autoIngest(ctx, readIngest(c));
        return listCmd(c, ctx);
      case "config":
        return config(c, ctx);
      case "configs":
        return configs(c, ctx);
      case "recode":
        return recode(c, ctx);
      default:
        throw new UsageError(`Unknown score command ${c.action}`);
    }
  }, { create: c.action !== "list" && c.action !== "configs" });
}
