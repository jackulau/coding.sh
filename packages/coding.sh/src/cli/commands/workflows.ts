// coding.sh workflows list|import|show|stats|score|run|compare|replay
// (docs/design/workflows.md §10). Runs live in the workflow store
// (~/.coding.sh/workflows); agent transcripts go to the index as child sessions.
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { median } from "../../stats/index.ts";
import { loadConfig } from "../../core/config.ts";
import { isoMs } from "../../core/dates.ts";
import { profileCache } from "../../core/ingest.ts";
import { claudeWorkflowDriver } from "../../workflows/drivers/claude-workflow.ts";
import { commandDriver } from "../../workflows/drivers/command.ts";
import { compareWorkflowVariants, runWorkflowExperiment, scheduleWorkflowJobs } from "../../workflows/experiment.ts";
import { buildGantt, ganttTsv } from "../../workflows/gantt.ts";
import { claudeProjectsDir, importClaudeWorkflows, type ImportResult } from "../../workflows/import.ts";
import { loadCases } from "../../workflows/cases.ts";
import { replayWorkflow } from "../../workflows/replay.ts";
import { scoreWorkflowCase, verifyEntries, type CaseScore, type ScoreCaseDeps } from "../../workflows/score/case.ts";
import { validateCase } from "../../workflows/seed/bugs.ts";
import { WorkflowStore, type RunFilter } from "../../workflows/store.ts";
import { DETAIL_KINDS, runSummary } from "../../workflows/viewer.ts";
import { buildWorkflowTree, markStalled } from "../../workflows/tree.ts";
import { totalTokens } from "../../workflows/metrics.ts";
import type { DeploymentRule, WorkflowCase, WorkflowDriver,WorkflowFramework, WorkflowNode, WorkflowRun, WorkflowVariant } from "../../workflows/types.ts";
import { sortableId } from "../../core/ids.ts";
import { jobConfig, taskFingerprint } from "../../jobs/config.ts";
import { captureRedactor } from "../../runner/verifier-output.ts";
import { parseSince, positiveInt, suggest, UsageError } from "../args.ts";
import { finishJob, openJob, resumeField, resumeNote, retryFlag, trialTimeout } from "../jobs.ts";
import { jsonArg, lockContention, num, oneLine, list, requireConsent, resolveSession, shellQuote, spawnDetachedCli, str, withContext } from "../common.ts";
import { acquireLock } from "../../core/lock.ts";
import { ingestCli } from "../../mcp/launch.ts";
import { paths } from "../../core/paths.ts";
import { IdSet, matchRef, MAX_CANDIDATES, MIN_ID_PREFIX } from "../../core/session-ref.ts";
import { readTextFile } from "../../core/text-file.ts";
import { ago, clean, CliError, duration, LABEL_WIDTH, localTime, plural, tokens, usd, type Output } from "../output.ts";
import { cliCommand, rerunWithYes } from "../next-steps.ts";
import type { CommandContext } from "../types.ts";

const FRAMEWORKS: WorkflowFramework[] = ["claude-code-workflow", "claude-agent-sdk", "openai-agents", "langgraph", "crewai", "mastra", "otel", "command", "vercel-workflow", "temporal", "inngest", "restate", "dbos"];

export async function run(c: CommandContext): Promise<number> {
  switch (c.action) {
    case "list":
    case undefined:
      return listRuns(c);
    case "import":
      return importRuns(c);
    case "show":
      return show(c);
    case "stats":
      return stats(c);
    case "score":
      return score(c);
    case "run":
      return runExperiment(c);
    case "compare":
      return compare(c);
    case "replay":
      return replay(c);
    default:
      throw new UsageError(`Unknown workflows action ${JSON.stringify(c.action)}`, { reason: "unknown_action" });
  }
}

// ------------------------------------------------------------ helpers

/** How long `workflows list` spends looking for new project dirs before it answers from what is stored. */
const LIST_SCAN_BUDGET_MS = 1500;

/**
 * Bytes of changed run transcripts `workflows list` reads before it answers (about 0.3 s). A live run's dir can hold
 * tens of MB that change every few seconds; those runs are imported by a background `workflows import` instead,
 * and the list shows them as last imported.
 */
const LIST_LOAD_BUDGET_BYTES = 2 * 1024 * 1024;

/** Set on the `workflows import` that `list` starts in the background: one runs at a time, and it prints nothing. */
const BACKGROUND_IMPORT_ENV = "CODING_SH_WORKFLOWS_BACKGROUND_IMPORT";

const storeOf = (c: CommandContext) => WorkflowStore.forEnv(c.env);

/** Cost above which `run` and `replay` ask first (CODING_SH_CONFIRM_ABOVE_USD, default $1). */
export function confirmAboveUsd(env: NodeJS.ProcessEnv): number {
  const v = Number(env.CODING_SH_CONFIRM_ABOVE_USD);
  return env.CODING_SH_CONFIRM_ABOVE_USD !== undefined && env.CODING_SH_CONFIRM_ABOVE_USD !== "" && Number.isFinite(v) && v >= 0 ? v : 1;
}

/**
 * The stored run `ref` names: its id, or a prefix of at least MIN_ID_PREFIX characters that one
 * run's id starts with, matched as session ids are (core/session-ref.ts matchRef). Undefined when
 * none matches; a prefix several runs share fails, listing them.
 */
async function findRun(store: WorkflowStore, ref: string): Promise<{ run: WorkflowRun; nodes: WorkflowNode[] } | undefined> {
  const exact = await store.getRun(ref);
  if (exact || ref.length < MIN_ID_PREFIX) return exact;
  const runs = await store.listRuns();
  const m = matchRef(new IdSet(runs.map((r) => r.id)), ref);
  if (!m) return undefined;
  if ("id" in m) return store.getRun(m.id);
  const ids = new Set(m.ambiguous);
  throw ambiguousRunError(ref, runs.filter((r) => ids.has(r.id)));
}

/** A prefix several runs share, worded as the CLI words an ambiguous session id prefix (resolveSession), newest first. */
function ambiguousRunError(ref: string, runs: WorkflowRun[]): CliError {
  const shown = runs.slice(0, MAX_CANDIDATES);
  const lines = shown.map((r) => `  ${r.id}  ${oneLine(clean(r.name), 40)}  ${r.status}  ${ago(r.startedAt)}`);
  if (runs.length > shown.length) lines.push(`  …and more`);
  return new CliError(`Workflow run id prefix ${JSON.stringify(ref)} is ambiguous. It matches:\n${lines.join("\n")}`, {
    reason: "ambiguous",
    next: ["Pass one of these ids, more of the id, or list workflow runs:", "coding.sh workflows list"],
    data: { candidates: shown.map((r) => ({ id: r.id, name: r.name, status: r.status, startedAt: isoMs(r.startedAt) ?? null })), more: runs.length > shown.length },
  });
}

function runNotFound(ref: string): CliError {
  const short = ref.length < MIN_ID_PREFIX ? ` (an id prefix needs at least ${MIN_ID_PREFIX} characters)` : "";
  return new CliError(`Can't find workflow run ${JSON.stringify(ref)}${short}`, { reason: "not_found", next: ["List workflow runs:", "coding.sh workflows list"] });
}

async function getRunOrFail(store: WorkflowStore, ref: string): Promise<{ run: WorkflowRun; nodes: WorkflowNode[] }> {
  const r = await findRun(store, ref);
  if (!r) throw runNotFound(ref);
  return r;
}

/**
 * A stored workflow run (findRun), else the tree of a captured durable workflow session
 * (OTLP spans from Vercel Workflow, Temporal, …: Session.stats.durable), built
 * from its events on the fly.
 */
async function getRunOrSession(c: CommandContext, id: string): Promise<{ run: WorkflowRun; nodes: WorkflowNode[] }> {
  const stored = await findRun(storeOf(c), id);
  if (stored) return stored;
  const fromSession = await withContext(c, async (ctx) => {
    const s = await resolveSession(ctx, id).catch(() => undefined);
    if (!s?.stats.durable) return undefined;
    const spans = (await ctx.index.listEvents(s.id)).filter((e) => e.spanId);
    return spans.length ? buildWorkflowTree({ spans, runId: s.id }) : undefined;
  });
  if (!fromSession) throw runNotFound(id);
  return fromSession;
}

function wallOf(run: WorkflowRun): number | undefined {
  return run.stats.wallMs ?? (run.endedAt !== undefined ? run.endedAt - run.startedAt : undefined);
}

/** One run as `workflows list --json` prints it; /api/workflows serves the same shape. */
const runJson = runSummary;

/** Imports new or changed Claude Code workflow run dirs (journal + transcripts). */
async function doImport(c: CommandContext, root: string, force: boolean, budgetMs?: number, loadBudgetBytes?: number): Promise<ImportResult> {
  const store = storeOf(c);
  // The user-level capture profile: redaction, metadata mode and prices, as backfill uses.
  // Scanning the whole projects dir remembers what it found (a dir can hold tens of thousands of files);
  // `budgetMs` bounds the scan of new project dirs, and the next call goes on from where it stopped.
  const scan: { scanCache?: string; scanBudgetMs?: number } = {};
  if (root === claudeProjectsDir(c.env)) {
    scan.scanCache = join(store.root, "scan-cache.json");
    if (budgetMs !== undefined) scan.scanBudgetMs = budgetMs;
  }
  return withContext(c, (ctx) => importClaudeWorkflows({ root, store, index: ctx.index, blobs: ctx.blobs, force, profile: profileCache(ctx.config, c.env, () => {})(undefined), ...scan, loadBudgetBytes, signal: c.signal }));
}

// ------------------------------------------------------------ list / import

async function listRuns(c: CommandContext): Promise<number> {
  const { out } = c;
  const limit = positiveInt(c.flags.limit, "limit") ?? 20;
  const since = str(c.flags.since) !== undefined ? parseSince(str(c.flags.since)!) : undefined;
  const framework = str(c.flags.framework);
  if (framework !== undefined && !FRAMEWORKS.includes(framework as WorkflowFramework)) {
    throw new UsageError(`--framework must be one of ${FRAMEWORKS.join(", ")}`, { reason: "invalid_value" });
  }
  let pending: { runs: number; importing: boolean } | undefined;
  // Every run dir the import before the list could not read: the text prints the first 3, --json every one.
  let importErrors: ImportResult["errors"] = [];
  if (c.flags.import !== false) {
    const root = claudeProjectsDir(c.env);
    if (existsSync(root)) {
      const r = await doImport(c, root, false, LIST_SCAN_BUDGET_MS, LIST_LOAD_BUDGET_BYTES);
      if (r.interrupted) return 130;
      if (r.deferred) {
        const started = c.env.CODING_SH_NO_AUTO_INGEST !== "1" && !!spawnDetachedCli(ingestCli(paths(c.env).cliPointer), ["workflows", "import", root], { ...c.env, [BACKGROUND_IMPORT_ENV]: "1" });
        pending = { runs: r.deferred, importing: started };
        out.note(`${plural(r.deferred, "workflow run")} changed since the last import; ${started ? "importing in the background" : "run coding.sh workflows import to read them"}; showing the last import`);
      }
      if (r.scanComplete === false) out.note("Still looking for workflow runs in your Claude Code projects; run again, or run coding.sh workflows import, to finish");
      if (r.imported.length) out.note(`Imported ${plural(r.imported.length, "workflow run")}`);
      importErrors = r.errors;
      for (const e of r.errors.slice(0, 3)) out.warn(`Couldn't import ${e.path}: ${e.error}`);
      if (r.errors.length > 3) {
        out.warn(`${plural(r.errors.length - 3, "more workflow run")} couldn't be imported`);
        out.next("See every import error", cliCommand(c.env, ["workflows", "import"]));
      }
    }
  }
  // The filters other than --since, which the empty state looks past.
  const filter: RunFilter = {};
  if (framework) filter.framework = framework as WorkflowFramework;
  if (str(c.flags.name)) filter.name = str(c.flags.name)!;
  if (str(c.flags.experiment)) filter.experimentId = str(c.flags.experiment)!;
  const store = storeOf(c);
  const query: RunFilter = { ...filter, limit };
  if (since !== undefined) query.since = since;
  const runs = await store.listRuns(query);
  if (out.json) {
    out.data({ runs: runs.map(runJson), pending, errors: importErrors.length ? importErrors : undefined });
    return 0;
  }
  if (!runs.length) {
    await emptyList(out, store, filter, since);
    return 0;
  }
  const tty = out.stdoutTTY;
  out.table(
    ["ID", "NAME", "FRAMEWORK", "STATUS", "STARTED", "WALL", "AGENTS", "COST"],
    runs.map((r) => [
      r.id,
      tty ? oneLine(clean(r.name), 40) : clean(r.name).replace(/[\t\n]+/g, " "),
      r.framework,
      r.status,
      ago(r.startedAt),
      duration(wallOf(r)),
      r.stats.failedAgents || r.stats.nullAgents ? `${r.stats.agents} (${r.stats.failedAgents} failed, ${r.stats.nullAgents} null)` : String(r.stats.agents),
      usd(r.stats.costUsd),
    ]),
  );
  return 0;
}

/**
 * What `workflows list` says when nothing matched. With no filter, the store is empty: say how to import runs. With
 * --since, say when the newest older run started and how to list it; with another filter that matches no run, how to
 * list every run.
 */
async function emptyList(out: Output, store: WorkflowStore, filter: RunFilter, since: number | undefined): Promise<void> {
  const what: string[] = [];
  if (filter.name !== undefined) what.push(`named ${JSON.stringify(clean(filter.name))}`);
  if (filter.framework !== undefined) what.push(`from ${filter.framework}`);
  if (filter.experimentId !== undefined) what.push(`in experiment ${JSON.stringify(clean(filter.experimentId))}`);
  if (since !== undefined) what.push(`since ${localTime(since)}`);
  out.note(["No workflow runs", ...what].join(" "));
  if (since !== undefined) {
    // None in the window: the same filters without it, newest first.
    const older = await store.listRuns(filter);
    if (older.length) {
      out.note(`${plural(older.length, "older run")}; the newest started ${ago(older[0]!.startedAt)}`);
      let cmd = "coding.sh workflows list";
      if (filter.name !== undefined) cmd += ` --name ${shellQuote(filter.name)}`;
      if (filter.framework !== undefined) cmd += ` --framework ${filter.framework}`;
      if (filter.experimentId !== undefined) cmd += ` --experiment ${shellQuote(filter.experimentId)}`;
      out.next("See older runs", cmd);
      return;
    }
  }
  if (what.length && (await store.listRuns({ limit: 1 })).length) {
    out.next("List every workflow run", "coding.sh workflows list");
    return;
  }
  out.next("Import the workflow runs in your Claude Code projects, or in a run directory", "coding.sh workflows import [path]");
}

async function importRuns(c: CommandContext): Promise<number> {
  const { out } = c;
  const root = c.positionals[0] !== undefined ? resolve(c.cwd, c.positionals[0]) : claudeProjectsDir(c.env);
  if (!existsSync(root)) throw new CliError(`Can't find ${root}`, { reason: "not_found", next: ["Pass a Claude Code projects, session or workflow run directory:", "coding.sh workflows import <path>"] });
  if (c.env[BACKGROUND_IMPORT_ENV] === "1") return backgroundImport(c, root);
  const spin = out.spin(`Importing workflow runs from ${root}`);
  let r: ImportResult;
  try {
    r = await doImport(c, root, c.flags.force === true);
  } finally {
    spin.stop();
  }
  if (r.interrupted) {
    // Stopped at a run boundary: the runs imported so far are stored; the next import skips them.
    if (out.json) out.data({ outcome: "interrupted", found: r.found, imported: r.imported.map(runJson), skipped: r.skipped, copies: r.copies, left: r.left ?? 0, errors: r.errors });
    else {
      for (const run of r.imported) out.print(`${run.id}\t${clean(run.name)}\t${run.status}\t${run.stats.agents} agents`);
      const left = [r.left ? `${plural(r.left, "workflow run")} left to import` : "", r.scanComplete === false ? "the search for runs did not finish" : ""].filter(Boolean);
      out.note(`Stopped: ${plural(r.imported.length, "workflow run")} imported${left.length ? `, ${left.join(", ")}` : ""}; run coding.sh workflows import to finish`);
    }
    return 130;
  }
  if (out.json) {
    out.data({ found: r.found, imported: r.imported.map(runJson), skipped: r.skipped, copies: r.copies, errors: r.errors });
    return r.errors.length && !r.imported.length && r.found ? 1 : 0;
  }
  for (const run of r.imported) out.print(`${run.id}\t${clean(run.name)}\t${run.status}\t${run.stats.agents} agents`);
  out.ok(`Imported ${plural(r.imported.length, "workflow run")} (${r.skipped} unchanged, ${r.copies ? `${plural(r.copies, "copy", "copies")} of another session's run, ` : ""}${r.found} found)`);
  for (const e of r.errors) out.warn(`Couldn't import ${e.path}: ${e.error}`);
  return r.errors.length && !r.imported.length && r.found ? 1 : 0;
}

/** The import `list` started: skips when another one runs, reads the whole projects dir, says nothing. */
async function backgroundImport(c: CommandContext, root: string): Promise<number> {
  let lock;
  try {
    lock = await acquireLock(join(storeOf(c).root, "import.lock"), { waitMs: 0 });
  } catch (e) {
    if (lockContention(e)) return 0;
    throw e;
  }
  try {
    await doImport(c, root, false);
  } finally {
    lock.release();
  }
  return 0;
}

// ------------------------------------------------------------ show / stats

function nodeLine(n: WorkflowNode): string {
  const dur = n.startedAt !== undefined && n.endedAt !== undefined ? duration(n.endedAt - n.startedAt) : "-";
  const attempt = n.attempt !== undefined && (n.attempts ?? 1) > 1 ? ` #${n.attempt}` : "";
  const label = n.kind === "wait" && n.name === "wait" ? "wait" : `${n.kind} ${clean(n.name) || "(unnamed)"}${attempt}`;
  const parts = [label, n.stalledMs !== undefined && n.status === "running" ? "stalled" : n.status, dur];
  if (n.stalledMs !== undefined) parts.push(`no activity for ${duration(n.stalledMs)}`);
  if (n.cacheHit) parts.push("replayed on resume");
  if (n.resume) parts.push(n.resume === "wait" ? "resumed after wait" : `resumed after ${n.resume}`);
  if (n.lost) parts.push(n.lostMs ? `lost, then down ${duration(n.lostMs)}` : "lost");
  if (n.usage?.costUsd !== undefined) parts.push(usd(n.usage.costUsd));
  const t = totalTokens(n.usage);
  if (t) parts.push(`${tokens(t)} tok`);
  if (n.model) parts.push(n.model);
  if (n.error) parts.push(`error: ${oneLine(clean(n.error), 60)}`);
  return parts.join("  ");
}

/** Indented tree, children in start order (then ordinal). */
export function renderTree(nodes: readonly WorkflowNode[], full: boolean): string[] {
  const keep = nodes.filter((n) => full || !DETAIL_KINDS.has(n.kind));
  const ids = new Set(keep.map((n) => n.id));
  const kids = new Map<string, WorkflowNode[]>();
  const roots: WorkflowNode[] = [];
  for (const n of keep) {
    if (n.parentId !== undefined && ids.has(n.parentId)) kids.set(n.parentId, [...(kids.get(n.parentId) ?? []), n]);
    else roots.push(n);
  }
  const order = (a: WorkflowNode, b: WorkflowNode) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || (a.ordinal ?? 0) - (b.ordinal ?? 0) || a.id.localeCompare(b.id);
  const lines: string[] = [];
  const walk = (n: WorkflowNode, depth: number) => {
    lines.push(`${"  ".repeat(depth)}${nodeLine(n)}`);
    for (const k of (kids.get(n.id) ?? []).sort(order)) walk(k, depth + 1);
  };
  for (const r of roots.sort(order)) walk(r, 0);
  return lines;
}

/**
 * A run still marked running is read again from its run dir first, as `list` does for every run:
 * what is stored is as old as the last import, and its agents would otherwise read as idle since then.
 */
async function refreshRunning(c: CommandContext, id: string): Promise<void> {
  try {
    const stored = await storeOf(c).getRun(id);
    const src = stored?.run.source;
    if (stored?.run.status !== "running" || src?.kind !== "journal" || !src.path || !existsSync(src.path)) return;
    await doImport(c, src.path, false);
  } catch {
    // show what is stored
  }
}

async function show(c: CommandContext): Promise<number> {
  const { out } = c;
  const ref = c.positionals[0];
  if (!ref) throw new UsageError("Missing <run>", { reason: "missing_argument" });
  const store = storeOf(c);
  // A prefix names its run first: the refresh reads the run by its whole id.
  const id = (await findRun(store, ref))?.run.id ?? ref;
  await refreshRunning(c, id);
  const { run, nodes } = await getRunOrSession(c, id);
  const stalled = run.status === "running" ? markStalled(nodes, Date.now(), (n) => transcriptMtime(run, n)) : 0;
  const gantt = buildGantt(run, nodes);
  if (out.json) {
    const full = c.flags.tree === true;
    const output = await storedOutput(store, run);
    out.data({ run: { ...runJson(run), stats: run.stats, output: output ?? null }, nodes: full ? nodes : nodes.filter((n) => !DETAIL_KINDS.has(n.kind)), ...(c.flags.gantt === true ? { gantt } : {}) });
    return 0;
  }
  if (c.flags.gantt === true) {
    for (const l of ganttTsv(gantt).replace(/\n$/, "").split("\n")) out.print(l);
    return 0;
  }
  out.row("Run", `${run.id} (${run.framework})`);
  out.row("Workflow", clean(run.name));
  out.row("Status", stalled ? `${run.status} (${plural(stalled, "agent")} stalled)` : run.status, run.status === "ok" ? "ok" : run.status === "running" && !stalled ? "none" : "fail");
  if (run.error) {
    // The first line on the row, the rest under it.
    const [first = "", ...rest] = clean(run.error).split("\n");
    out.row("Error", first);
    for (const l of rest) out.note(`${" ".repeat(LABEL_WIDTH)}${l}`);
  }
  out.row("Wall", `${duration(wallOf(run))}${segmentsText(run.stats)}${run.stats.criticalPathMs !== undefined ? `, critical path ${duration(run.stats.criticalPathMs)}${run.stats.criticalPathExact ? "" : " (approx)"}` : ""}`);
  out.row("Cost", `${usd(run.stats.costUsd)}, ${tokens(totalTokens(run.stats.tokens))} tokens`);
  if (run.resumedFrom) out.row("Resumed from", `${run.resumedFrom} (${run.stats.cacheHits} cached)`);
  else if (run.stats.cacheHits) out.row("Cache hits", `${run.stats.cacheHits} replayed on resume${run.stats.resumeSavedMs !== undefined ? `, saved ${duration(run.stats.resumeSavedMs)}${run.stats.resumeSavedUsd !== undefined ? ` and ${usd(run.stats.resumeSavedUsd)}` : ""}` : ""}`);
  const stopped = stoppedText(run.stats);
  if (stopped) out.row("Stopped", `${stopped} (not failures)`);
  if (run.stats.stepRetries !== undefined || run.stats.waitMs !== undefined) {
    const resumes = nodes.filter((n) => n.resume && n.resume !== "wait").map((n) => `${n.resume} at ${clean(n.name)}`);
    const bits = [plural(run.stats.stepRetries ?? 0, "retry", "retries")];
    if (run.stats.waitMs) bits.push(`${duration(run.stats.waitMs)} waiting`);
    if (run.stats.lostMs) bits.push(`${duration(run.stats.lostMs)} lost to crashes`);
    if (resumes.length) bits.push(`resumed after ${resumes.join(", ")}`);
    out.row("Durable", bits.join(", "));
  }
  const output = await storedOutput(store, run);
  if (output !== undefined) {
    // The first lines, the first on the row and the rest under it, as for Error.
    const lines = clean(typeof output === "string" ? output : JSON.stringify(output, null, 2)).replace(/\n+$/, "").split("\n");
    const cut = (l: string) => (l.length > OUTPUT_LINE_CHARS ? `${l.slice(0, OUTPUT_LINE_CHARS - 1)}…` : l);
    out.row("Output", cut(lines[0] ?? ""));
    for (const l of lines.slice(1, OUTPUT_LINES)) out.note(`${" ".repeat(LABEL_WIDTH)}${cut(l)}`);
    if (lines.length > OUTPUT_LINES) out.note(out.style(`${" ".repeat(LABEL_WIDTH)}… ${plural(lines.length - OUTPUT_LINES, "more line", "more lines")} (--json for all)`, "faint", "err"));
  }
  out.note();
  for (const l of renderTree(nodes, c.flags.tree === true)) out.print(l);
  return 0;
}

/** Lines of a run's output `show` prints, and characters of each, before --json for the rest. */
const OUTPUT_LINES = 6;
const OUTPUT_LINE_CHARS = 160;

/**
 * What the run returned, as stored (redacted) in the workflow store: undefined when it stored
 * nothing (a run that returned nothing, capture.mode "metadata" on import, a durable session's
 * tree) or the blob is gone.
 */
async function storedOutput(store: WorkflowStore, run: WorkflowRun): Promise<unknown> {
  if (!run.output) return undefined;
  try {
    return await store.getValue(run.output);
  } catch {
    return undefined;
  }
}

/** When a Claude Code agent's transcript was last written (its file's mtime), read at show time. */
function transcriptMtime(run: WorkflowRun, n: WorkflowNode): number | undefined {
  const dir = run.source?.kind === "journal" ? run.source.path : undefined;
  if (!dir) return undefined;
  for (const f of [n.agentId ? `agent-${n.agentId}.jsonl` : undefined, "journal.jsonl"]) {
    if (!f) continue;
    try {
      return statSync(join(dir, f)).mtimeMs;
    } catch {
      // not written yet, or moved: try the journal
    }
  }
  return undefined;
}

const pct = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? "-" : `${(x * 100).toFixed(0)}%`);

/** " (active 6h42m over 3 segments)" for a run resumed in place, else "". */
function segmentsText(s: { activeMs?: number; segments?: number }): string {
  return s.segments !== undefined && s.activeMs !== undefined ? ` (active ${duration(s.activeMs)} over ${s.segments} segments)` : "";
}

/** "1 cancelled, 6 superseded", or "" when the run stopped no agent. */
function stoppedText(s: { cancelledAgents?: number; supersededAgents?: number; cancelled?: number; superseded?: number }): string {
  const c = s.cancelledAgents ?? s.cancelled;
  const r = s.supersededAgents ?? s.superseded;
  return [c ? `${c} cancelled` : "", r ? `${r} superseded` : ""].filter(Boolean).join(", ");
}

async function stats(c: CommandContext): Promise<number> {
  const { out } = c;
  const id = c.positionals[0];
  if (!id) throw new UsageError("Missing <run>", { reason: "missing_argument" });
  const { run } = await getRunOrSession(c, id);
  const s = run.stats;
  if (out.json) {
    out.data({ runId: run.id, stats: s });
    return 0;
  }
  const rows: [string, string][] = [
    ["wall", `${duration(s.wallMs)}${segmentsText(s)}`],
    ["critical path", `${duration(s.criticalPathMs)}${s.criticalPathExact ? " (exact)" : " (approx)"}`],
    ["orchestration gap", duration(s.orchestrationGapMs)],
    ...(s.waitMs !== undefined ? [["durable waits", duration(s.waitMs)] as [string, string]] : []),
    ...(s.lostMs !== undefined ? [["lost to crashes", duration(s.lostMs)] as [string, string]] : []),
    ...(s.stepRetries !== undefined ? [["step retries", String(s.stepRetries)] as [string, string]] : []),
    ["agent time", duration(s.agentMs)],
    ["parallelism", s.parallelism !== undefined ? s.parallelism.toFixed(2) : "-"],
    ["utilization", `${pct(s.utilization)}${run.concurrencyCap !== undefined ? ` of cap ${run.concurrencyCap}` : ""}`],
    ["peak concurrency", String(s.peakConcurrency)],
    ["barrier idle", duration(s.barrierIdleMs)],
    ["pipeline savings", duration(s.pipelineSavingsMs)],
    ["queue wait", duration(s.queueWaitMs)],
    ["agents", `${s.agents} (${s.failedAgents} failed ${pct(s.failRate)}, ${s.nullAgents} null ${pct(s.nullRate)})`],
    ...(stoppedText(s) ? [["stopped", `${stoppedText(s)} (not failures)`] as [string, string]] : []),
    ["api retries", String(s.apiRetries)],
    ["schema failures", `${s.schemaFailures} (${s.schemaFinalInvalid} still invalid)`],
    ["cache hits", `${s.cacheHits} (${pct(s.cacheHitRate)})`],
    ["resume saved", s.resumeSavedMs !== undefined || s.resumeSavedUsd !== undefined ? `${duration(s.resumeSavedMs)}, ${usd(s.resumeSavedUsd)}` : "-"],
    ["tokens", tokens(totalTokens(s.tokens))],
    ["cost", usd(s.costUsd)],
  ];
  out.table(["METRIC", "VALUE"], rows);
  if (s.perPhase?.length) {
    out.print();
    out.table(
      ["PHASE", "WALL", "AGENTS", "AGENT TIME", "TOKENS", "COST", "SHARE", "FAILED"],
      s.perPhase.map((p) => [clean(p.phase), duration(p.wallMs), String(p.agents), duration(p.agentMs), tokens(p.tokens), usd(p.costUsd), pct(s.costShareByPhase?.[p.phase]), stoppedText(p) ? `${p.failures} (+${stoppedText(p)})` : String(p.failures)]),
    );
  }
  if (s.perAgent?.length) {
    out.print();
    out.table(
      ["AGENT", "PHASE", "STATUS", "TIME", "TOKENS", "COST", "LLM P50", "TOOLS"],
      s.perAgent.map((a) => [
        oneLine(clean(a.label) + ((a.attempt ?? 1) > 1 ? ` #${a.attempt}` : ""), 40),
        clean(a.phase ?? "-"),
        a.status,
        duration(a.durationMs),
        tokens(a.tokens),
        usd(a.costUsd),
        duration(a.llmP50Ms),
        a.toolErrors ? `${a.toolCalls ?? 0} (${a.toolErrors} failed)` : String(a.toolCalls ?? "-"),
      ]),
    );
  }
  return 0;
}

// ------------------------------------------------------------ score

export { verifyEntries };

export interface ScoreReport extends CaseScore {
  runId: string;
}

/** Score deps for a run: verifiers run in the cwd, judges look up their stored calibration. */
function scoreDeps(c: CommandContext, runId: string | undefined, getJudge?: ScoreCaseDeps["getJudge"]): ScoreCaseDeps {
  const slack = num(c.flags.slack);
  return { cwd: c.cwd, env: c.env, signal: c.signal, ...(runId ? { runId } : {}), ...(slack !== undefined ? { slack } : {}), ...(getJudge ? { getJudge } : {}) };
}

/**
 * Cases that would not load. The message says what is wrong and, for a case file, what to do. The
 * `--cases` hint comes when the cases came from the default folder, or when `--cases` named no
 * folder (a file, or nothing there): a folder passed with `--cases` was chosen on purpose.
 */
function casesError(dir: string, e: unknown, given: string | undefined, retry: string): CliError {
  return new CliError(`Can't read cases from ${dir}: ${e instanceof Error ? e.message : String(e)}`, {
    reason: "invalid_cases",
    next: given === undefined || !isFolder(dir) ? ["Point at the cases directory:", retry] : [],
  });
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function score(c: CommandContext): Promise<number> {
  const { out } = c;
  const id = c.positionals[0];
  if (!id) throw new UsageError("Missing <run>", { reason: "missing_argument" });
  const store = storeOf(c);
  const { run } = await getRunOrFail(store, id);
  const caseId = str(c.flags.case) ?? run.caseId;
  if (!caseId) throw new UsageError("Pass --case <id>: the run is not part of an experiment", { reason: "missing_value" });
  const given = str(c.flags.cases);
  const dir = given !== undefined ? resolve(c.cwd, given) : join(c.cwd, "evals", "workflows", run.name, "cases");
  let cases: WorkflowCase[];
  try {
    cases = await loadCases(dir, run.name, store.blobs);
  } catch (e) {
    throw casesError(dir, e, given, `coding.sh workflows score ${run.id} --case ${caseId} --cases <dir>`);
  }
  const kase = cases.find((k) => k.id === caseId);
  if (!kase) throw new CliError(`Can't find case ${JSON.stringify(caseId)} in ${dir}`, { reason: "not_found", details: [["cases", cases.map((k) => k.id).join(", ") || "(none)"]] });
  const output = run.output ? await store.getValue(run.output) : undefined;
  let scored: CaseScore;
  try {
    scored =
      kase.truth.kind === "judge"
        ? await withContext(c, (ctx) => scoreWorkflowCase(output, kase, scoreDeps(c, run.id, ctx.index.getJudge ? (jid) => ctx.index.getJudge!(jid) : undefined)))
        : await scoreWorkflowCase(output, kase, scoreDeps(c, run.id));
  } catch (e) {
    if (e instanceof CliError || e instanceof UsageError) throw e;
    throw new CliError(`Couldn't score ${run.id} on ${caseId}: ${e instanceof Error ? e.message : String(e)}`, { reason: "score_failed" });
  }
  const report: ScoreReport = { runId: run.id, ...scored };
  if (run.experimentId) {
    if (await store.getExperiment(run.experimentId)) await store.setExperimentScore(run.experimentId, run.id, report.score);
  }
  if (out.json) {
    out.data(report);
    return 0;
  }
  out.row("Run", run.id);
  out.row("Case", `${caseId} (${kase.truth.kind})`);
  out.row("Score", report.score.toFixed(3));
  if (report.findings) {
    const f = report.findings;
    out.table(
      ["METRIC", "VALUE"],
      [
        ["findings", String(f.count)],
        ["precision", f.precision.toFixed(3)],
        ["recall", f.recall.toFixed(3)],
        ["f1", f.f1.toFixed(3)],
        ["weighted recall", f.weightedRecall.toFixed(3)],
        ["duplicates", `${f.duplicates} (${pct(f.duplicateRate)})`],
        ["missed bugs", f.missed.join(", ") || "-"],
        ["unmatched findings", f.unmatched.length ? f.unmatched.join(", ") : "-"],
      ],
    );
  }
  if (report.verify) {
    const v = report.verify;
    out.print();
    out.table(
      ["VERIFY", "VALUE"],
      [
        ["entered", String(v.n)],
        ["refute accuracy", pct(v.refuteAccuracy)],
        ["false kill rate", pct(v.falseKillRate)],
        ["false keep rate", pct(v.falseKeepRate)],
        ["kappa", Number.isFinite(v.kappa) ? v.kappa.toFixed(3) : "-"],
      ],
    );
  }
  const vr = report.verifier;
  if (vr?.tests) {
    out.print();
    out.table(
      ["TEST", "RESULT", "BEFORE", "EXIT"],
      vr.tests.map((t) => [clean(t.id), t.regression ? "regression" : t.passed ? "pass" : t.timedOut ? "timed out" : "fail", t.before ?? "-", String(t.exitCode ?? "-")]),
    );
    out.row("Pass rate", `${vr.passed} of ${vr.total} (${pct(vr.passRate)})${vr.regressions.length ? `, ${plural(vr.regressions.length, "regression")}: ${vr.regressions.join(", ")}` : ""}`, vr.regressions.length ? "fail" : vr.passed === vr.total ? "ok" : "none");
  } else if (vr) out.print(`verifier exit ${vr.exitCode ?? "-"}${vr.timedOut ? " (timed out)" : ""}`);
  if (report.judge) {
    const j = report.judge;
    out.row("Judge", `${j.judgeVersion}: ${j.pass ? "pass" : "fail"}${j.reason ? ` (${oneLine(clean(j.reason), 80)})` : ""}`);
    if (j.uncalibrated) out.warn(`Uncalibrated judge (${j.calibration.state}${j.calibration.reason ? `: ${j.calibration.reason}` : ""}); calibrate it with coding.sh judge calibrate`);
  }
  return 0;
}

// ------------------------------------------------------------ run / compare

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The fields a JSON variant may set. */
const VARIANT_FIELDS = ["name", "script", "command", "args", "resumeFromRunId", "fromCheckpoint", "replayFrom"];

/** `name=script` (claude), `name=cmd args…` (command), a JSON object, or a .json path. `warn` hears of JSON fields it ignores. */
export async function parseVariant(raw: string, driver: "claude" | "command", warn?: (message: string) => void): Promise<WorkflowVariant> {
  const t = raw.trim();
  let v: unknown;
  if (t.startsWith("{")) v = await jsonArg(t, "--variant");
  else if (!t.includes("=") && extname(t) === ".json") v = await jsonArg(t, "--variant");
  else {
    const eq = t.indexOf("=");
    const name = eq > 0 ? t.slice(0, eq).trim() : basename(t, extname(t));
    const value = eq > 0 ? t.slice(eq + 1).trim() : t;
    if (!name || !value) throw new UsageError(`--variant ${JSON.stringify(raw)} needs a name and a ${driver === "claude" ? "script" : "command"}`, { reason: "invalid_value" });
    return driver === "claude" ? { name, script: value } : { name, command: value.split(/\s+/) };
  }
  if (!isObj(v) || typeof v.name !== "string" || !v.name) throw new UsageError(`--variant JSON needs a "name"`, { reason: "invalid_value" });
  const keys = Object.keys(v);
  const unknown = keys.filter((k) => !VARIANT_FIELDS.includes(k));
  if (unknown.length && warn) {
    // Suggest only a field the variant leaves unset: "note" next to "name" suggests nothing.
    const unset = VARIANT_FIELDS.filter((f) => !keys.includes(f));
    const named = unknown.map((k) => {
      const near = suggest(k, unset);
      return `${JSON.stringify(k)}${near ? ` (did you mean ${near}?)` : ""}`;
    });
    warn(`Variant ${JSON.stringify(v.name)}: ignored unknown ${unknown.length > 1 ? "fields" : "field"} ${named.join(", ")}. Known fields: ${VARIANT_FIELDS.join(", ")}`);
  }
  const out: WorkflowVariant = { name: v.name };
  if (typeof v.script === "string") out.script = v.script;
  if (Array.isArray(v.command) && v.command.every((x) => typeof x === "string")) out.command = v.command as string[];
  else if (typeof v.command === "string") out.command = v.command.split(/\s+/);
  if (v.args !== undefined) out.args = v.args;
  if (typeof v.resumeFromRunId === "string") out.resumeFromRunId = v.resumeFromRunId;
  if (typeof v.fromCheckpoint === "string" && v.fromCheckpoint) out.fromCheckpoint = v.fromCheckpoint;
  if (typeof v.replayFrom === "string" && v.replayFrom) out.replayFrom = v.replayFrom;
  if ((out.fromCheckpoint || out.replayFrom) && driver !== "command") throw new UsageError(`Variant ${JSON.stringify(out.name)}: fromCheckpoint and replayFrom need --driver command`, { reason: "invalid_value" });
  return out;
}

/** Median cost of past runs of this workflow × jobs, when any past run has a cost. */
export async function estimateCost(store: WorkflowStore, workflow: string, jobs: number): Promise<{ perRun: number; total: number; basis: number } | undefined> {
  const costs = (await store.listRuns({ name: workflow, limit: 50 })).map((r) => r.stats.costUsd).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  if (!costs.length) return undefined;
  const perRun = median(costs);
  return { perRun, total: perRun * jobs, basis: costs.length };
}

/** Why there is no estimate: no past run, or past runs that recorded no cost (the command driver records none). */
export function noEstimateText(jobs: number, workflow: string, pastRuns: number): string {
  if (!pastRuns) return `${plural(jobs, "run")}; no past runs of ${workflow} to estimate cost from`;
  const past = pastRuns >= 50 ? "50 or more past runs" : plural(pastRuns, "past run");
  return `${plural(jobs, "run")}; ${past} of ${workflow} recorded no cost to estimate from`;
}

/**
 * `workflows run` from its flags: what the printed reruns name when the command runs in-process,
 * with no command line (c.argv). From main() they rerun the command line as given.
 */
function runArgs(c: CommandContext, workflow: string): string[] {
  const args = ["workflows", "run", workflow];
  const driver = str(c.flags.driver);
  if (driver !== undefined) args.push("--driver", driver);
  for (const v of list(c.flags.variant)) args.push("--variant", v);
  for (const flag of ["cases", "k", "split", "concurrency", "retries", "stop-after-infra", "trial-timeout", "bin"]) {
    const v = c.flags[flag];
    if (typeof v === "number" || typeof v === "string") args.push(`--${flag}`, String(v));
  }
  if (c.flags.resume === true) args.push("--resume");
  else if (typeof c.flags.resume === "string") args.push("--resume", c.flags.resume);
  if (c.flags.validate === false) args.push("--no-validate");
  if (c.flags.yes === true) args.push("--yes");
  return args;
}

/** `workflows replay` from its flags, for the rerun a cost prompt names in-process (runArgs). */
function replayArgs(c: CommandContext, id: string, script: string): string[] {
  const args = ["workflows", "replay", id, "--script", script];
  for (const flag of ["base-script", "args", "bin"]) {
    const v = str(c.flags[flag]);
    if (v !== undefined) args.push(`--${flag}`, v);
  }
  return args;
}

async function confirmCost(c: CommandContext, what: string, est: number | undefined, rerun: string): Promise<void> {
  const limit = confirmAboveUsd(c.env);
  if (est !== undefined && est <= limit) return;
  const cost = est === undefined ? "unknown cost" : `estimated ${usd(est)}`;
  await requireConsent(c, `${what} (${cost}, confirm threshold ${usd(limit)})?`, rerun);
}

function driverFor(c: CommandContext, kind: "claude" | "command"): WorkflowDriver {
  const bin = str(c.flags.bin);
  const timeoutMs = trialTimeout(c);
  const t = timeoutMs !== undefined ? { timeoutMs } : {};
  return kind === "claude" ? claudeWorkflowDriver({ cwd: c.cwd, env: c.env, ...(bin ? { bin } : {}), ...t }) : commandDriver({ cwd: c.cwd, ...t });
}

/**
 * Seeded cases are checked before use (docs/design/workflows.md §5): on each case's seeded
 * snapshot, every bug with a test fails, and passes with its own patch reverted.
 */
async function validateCases(c: CommandContext, cases: readonly WorkflowCase[], store: WorkflowStore, workflow: string): Promise<void> {
  const bad: [string, string][] = [];
  let checked = 0;
  const spin = c.out.spin("Validating seeded cases");
  try {
    for (const kase of cases) {
      const v = await validateCase(kase, (ref) => store.getText(ref));
      if (!v) continue;
      checked += v.length;
      for (const b of v.filter((x) => !x.ok)) {
        bad.push([`${kase.id}/${b.id}`, b.error ?? (!b.failsSeeded ? "its test passes on the seeded snapshot" : "its test still fails with the bug reverted")]);
      }
    }
  } finally {
    spin.stop();
  }
  if (bad.length) {
    throw new CliError(`${plural(bad.length, "seeded bug")} failed validation`, {
      reason: "invalid_cases",
      details: bad,
      next: ["Fix the bug patches or tests, or run without the check:", cliCommand(c.env, [...(c.argv ?? runArgs(c, workflow)), "--no-validate"])],
    });
  }
  if (checked) c.out.note(`Validated ${plural(checked, "seeded bug")}`);
}

async function runExperiment(c: CommandContext): Promise<number> {
  const { out } = c;
  const workflow = c.positionals[0];
  if (!workflow) throw new UsageError("Missing <workflow>", { reason: "missing_argument" });
  const driverKind = (str(c.flags.driver) ?? "claude") as "claude" | "command";
  if (driverKind !== "claude" && driverKind !== "command") throw new UsageError("--driver must be claude or command", { reason: "invalid_value" });
  const rawVariants = list(c.flags.variant);
  if (!rawVariants.length) throw new UsageError("Pass at least one --variant", { reason: "missing_value" });
  const variants = await Promise.all(rawVariants.map((v) => parseVariant(v, driverKind, (m) => out.warn(m))));
  const names = new Set<string>();
  for (const v of variants) {
    if (names.has(v.name)) throw new UsageError(`Variant name ${JSON.stringify(v.name)} is used twice`, { reason: "invalid_value" });
    names.add(v.name);
    if (driverKind === "claude" && !v.script) throw new UsageError(`Variant ${JSON.stringify(v.name)} needs a script for the claude driver`, { reason: "invalid_value" });
    if (driverKind === "command" && !v.command && !v.script) throw new UsageError(`Variant ${JSON.stringify(v.name)} needs a command`, { reason: "invalid_value" });
  }
  const k = positiveInt(c.flags.k, "k") ?? 3;
  const concurrency = positiveInt(c.flags.concurrency, "concurrency") ?? 1;
  const split = str(c.flags.split) as WorkflowCase["split"] | undefined;
  if (split !== undefined && split !== "dev" && split !== "heldout") throw new UsageError("--split must be dev or heldout", { reason: "invalid_value" });
  const store = storeOf(c);
  const given = str(c.flags.cases);
  const dir = given !== undefined ? resolve(c.cwd, given) : join(c.cwd, "evals", "workflows", workflow, "cases");
  let cases: WorkflowCase[];
  try {
    cases = await loadCases(dir, workflow, store.blobs, split);
  } catch (e) {
    throw casesError(dir, e, given, `coding.sh workflows run ${shellQuote(workflow)} --cases <dir> --variant …`);
  }
  if (!cases.length) throw new CliError(`No cases in ${dir}${split ? ` for split ${split}` : ""}`, { reason: "no_cases", next: ["Add cases as TOML files:", join(dir, "<case>.toml")] });
  if (c.flags.validate !== false) await validateCases(c, cases, store, workflow);
  const jobs = scheduleWorkflowJobs(cases, variants, k).length;
  const est = await estimateCost(store, workflow, jobs);
  if (est) out.note(`Estimated cost ${usd(est.total)} (${plural(jobs, "run")} × median ${usd(est.perRun)} over ${plural(est.basis, "past run")})`);
  else out.note(noEstimateText(jobs, workflow, (await store.listRuns({ name: workflow, limit: 50 })).length));
  await confirmCost(c, `Run ${plural(jobs, "workflow run")}`, est?.total, rerunWithYes(c, runArgs(c, workflow)));
  const driver = driverFor(c, driverKind);
  if (loadConfig({ env: c.env }).capture.mode === "metadata") out.warn(`capture.mode is "metadata", but workflow runs keep what their agents return, redacted, so they can be scored`);
  // Durable: each finished run is checkpointed; --resume continues an interrupted experiment.
  const config = jobConfig({
    workflow,
    driver: driverKind,
    variants: variants.map((v) => ({ ...v, files: taskFingerprint({ kind: "command", command: v.script ?? v.command?.[0] ?? "", args: v.command?.slice(1) ?? [] }, c.cwd) })),
    cases,
    k,
    timeoutMs: trialTimeout(c),
  });
  const job = await openJob(c, { kind: "workflows run", name: workflow, config, newId: () => sortableId("wfx_"), concurrency });
  const spin = out.spin(`Running ${plural(jobs, "workflow run")}`);
  let result: Awaited<ReturnType<typeof runWorkflowExperiment>>;
  try {
    result = await job.guard(() =>
      withContext(c, (ctx) =>
        runWorkflowExperiment({
          workflow,
          variants,
          cases,
          k,
          driver,
          store,
          index: ctx.index,
          concurrency,
          signal: c.signal,
          ...(c.drain ? { drain: c.drain } : {}),
          job: job.scope(),
          retry: retryFlag(c),
          experimentId: job.id,
          // The capture profile's redaction, as everything else a run keeps.
          redactor: captureRedactor(ctx.config, c.env),
          // Every truth kind, as `workflows score` grades it: seeded bugs, verifier tests, judge.
          score: async (r, output, kase) => (await scoreWorkflowCase(output, kase, scoreDeps(c, r.id, ctx.index.getJudge ? (jid) => ctx.index.getJudge!(jid) : undefined))).score,
          onProgress: (p) =>
            spin.update(`Running workflow runs: ${p.done}/${p.total} (${p.run.variant} on ${p.run.caseId}: ${p.run.status}${p.score !== undefined ? `, score ${p.score.toFixed(2)}` : ""})`),
        }),
      ),
    );
  } finally {
    spin.stop();
  }
  await finishJob(job, result.cancelled);
  const failed = result.runs.filter((r) => r.status === "failed").length;
  const infra = result.runs.filter((r) => r.infra).length;
  if (out.json) {
    out.data({
      outcome: result.cancelled ? "cancelled" : "completed",
      experimentId: result.experimentId,
      runs: result.runs.map((r) => ({ ...runJson(r), score: result.scores.get(r.id) ?? null })),
      failed,
      ...(infra ? { infra } : {}),
      ...resumeField(job),
    });
    return result.cancelled ? 1 : 0;
  }
  out.print(result.experimentId);
  if (result.cancelled) {
    out.warn(`Cancelled after ${plural(result.runs.length, "workflow run")} of ${jobs}`);
    warnFailed(out, result.runs, k);
    resumeNote(c, job);
    return 1;
  }
  out.ok(`Ran ${plural(result.runs.length, "workflow run")}${failed ? `, ${failed} failed` : ""}${infra ? `, ${infra} hit infrastructure errors` : ""}`);
  warnFailed(out, result.runs, k);
  resumeNote(c, job);
  if (variants.length >= 2) out.next("Compare two variants", `coding.sh workflows compare ${result.experimentId} --baseline ${shellQuote(variants[0]!.name)} --candidate ${shellQuote(variants[1]!.name)}`);
  return 0;
}

/** Failed runs `workflows run` names, each with why it failed. */
const FAILED_SHOWN = 5;

/** One line per failed run that kept an error: variant, case, the error on one line, and the run id for `workflows show`. */
function warnFailed(out: Output, runs: readonly WorkflowRun[], k: number): void {
  const failed = runs.filter((r) => r.status === "failed" && r.error);
  for (const r of failed.slice(0, FAILED_SHOWN)) {
    const attempt = k > 1 && r.attempt !== undefined ? `, attempt ${r.attempt}` : "";
    out.warn(`${clean(r.variant ?? "")} on ${clean(r.caseId ?? "")}${attempt} failed: ${oneLine(clean(r.error ?? ""), 160)} (${r.id})`);
  }
  if (failed.length > FAILED_SHOWN) out.note(`${failed.length - FAILED_SHOWN} more failed; coding.sh workflows show <run> prints why a run failed`);
}

const ci = (b: { mean: number; lo: number; hi: number }, f: (x: number) => string) => `${f(b.mean)} [${f(b.lo)}, ${f(b.hi)}]`;
const signedMs = (x: number) => `${x < 0 ? "-" : "+"}${duration(Math.abs(x))}`;
const signedUsd = (x: number) => `${x < 0 ? "-" : "+"}${usd(Math.abs(x))}`;
const fixed3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "-");

/** --select and its knobs as a DeploymentRule; min-cost defaults to 10 points below the baseline (PS-MinCost). */
function deploymentRule(c: CommandContext, baseline: string): DeploymentRule | undefined {
  const kind = str(c.flags.select);
  const qMin = num(c.flags["q-min"]);
  const qDrop = num(c.flags["q-drop"]);
  const lambda = num(c.flags.lambda);
  const stray = (names: [string, number | undefined][]) => names.filter(([, v]) => v !== undefined).map(([n]) => `--${n}`);
  const usage = (msg: string) => new UsageError(msg, { reason: "invalid_value" });
  if (kind === undefined) {
    const given = stray([["q-min", qMin], ["q-drop", qDrop], ["lambda", lambda]]);
    if (given.length) throw usage(`${given.join(" and ")} needs --select (min-cost for --q-min / --q-drop, weighted for --lambda)`);
    return undefined;
  }
  if (kind === "min-cost") {
    if (lambda !== undefined) throw usage("--lambda goes with --select weighted, not min-cost");
    if (qMin !== undefined && qDrop !== undefined) throw usage("Pass --q-min or --q-drop, not both");
    if (qDrop !== undefined && !(qDrop >= 0)) throw usage("--q-drop is points of quality, 0 or more");
    return qMin !== undefined ? { kind, qMin } : { kind, qDropFrom: { variant: baseline, pp: qDrop ?? 10 } };
  }
  if (kind === "weighted") {
    const given = stray([["q-min", qMin], ["q-drop", qDrop]]);
    if (given.length) throw usage(`${given.join(" and ")} go${given.length === 1 ? "es" : ""} with --select min-cost, not weighted`);
    if (lambda === undefined || !(lambda >= 0)) throw usage("--select weighted needs --lambda <λ ≥ 0> (quality given up per USD)");
    return { kind, lambda };
  }
  if (kind === "pareto") {
    const given = stray([["q-min", qMin], ["q-drop", qDrop], ["lambda", lambda]]);
    if (given.length) throw usage(`--select pareto takes no ${given.join(" or ")}`);
    return { kind };
  }
  throw usage(`--select must be one of min-cost, weighted, pareto, got ${JSON.stringify(kind)}`);
}

async function compare(c: CommandContext): Promise<number> {
  const { out } = c;
  const id = c.positionals[0];
  if (!id) throw new UsageError("Missing <experiment>", { reason: "missing_argument" });
  const baseline = str(c.flags.baseline);
  const candidate = str(c.flags.candidate);
  if (!baseline || !candidate) throw new UsageError("Pass --baseline <variant> and --candidate <variant>", { reason: "missing_value" });
  const select = deploymentRule(c, baseline);
  const store = storeOf(c);
  const exp = await store.getExperiment(id);
  if (!exp) throw new CliError(`Can't find workflow experiment ${JSON.stringify(id)}`, { reason: "not_found", next: ["Start one:", "coding.sh workflows run <workflow> --variant …"] });
  for (const v of [baseline, candidate]) {
    if (!exp.variants.some((x) => x.name === v)) throw new UsageError(`Experiment ${id} has no variant ${JSON.stringify(v)} (variants: ${exp.variants.map((x) => x.name).join(", ")})`, { reason: "invalid_value" });
  }
  // Membership: the record's runs plus any run stored under this experiment that
  // never made it into the record (a crash between putRun and the record append).
  const runIds = new Set([...exp.runIds, ...(await store.listRuns({ experimentId: id })).map((r) => r.id)]);
  const runs: WorkflowRun[] = [];
  for (const rid of runIds) {
    const r = await store.getRun(rid);
    if (r) runs.push(r.run);
  }
  // --threshold for every case, else each case's own, as the experiment recorded it; 0.5 for a case with none.
  const threshold = num(c.flags.threshold) ?? (exp.thresholds ? new Map(Object.entries(exp.thresholds)) : undefined);
  const seed = num(c.flags.seed);
  const report = compareWorkflowVariants(runs, new Map(Object.entries(exp.scores)), { baseline, candidate, ...(threshold !== undefined ? { threshold } : {}), ...(seed !== undefined ? { seed } : {}), ...(select ? { select } : {}) });
  if (out.json) {
    out.data({ experimentId: id, ...report });
    return 0;
  }
  printCompare(out, report);
  return 0;
}

function printCompare(out: Output, r: ReturnType<typeof compareWorkflowVariants>): void {
  out.print(r.verdict.text);
  out.print();
  const fmt = (key: string) => (key === "costUsd" ? usd : key === "quality" ? fixed3 : duration);
  const signed = (key: string) => (key === "costUsd" ? signedUsd : key === "quality" ? (x: number) => (x >= 0 ? "+" : "") + fixed3(x) : signedMs);
  out.table(
    ["METRIC", r.baseline.toUpperCase(), r.candidate.toUpperCase(), "DIFF [CI]", "PAIRS"],
    [r.quality, ...r.metrics].map((m) => [m.key, fmt(m.key)(m.baseline), fmt(m.key)(m.candidate), m.pairs ? ci(m.diff, signed(m.key)) : "-", String(m.pairs)]),
  );
  out.print(`mcnemar: ${r.mcnemar.b} baseline-only passes, ${r.mcnemar.c} candidate-only passes, p=${fixed3(r.mcnemar.p)}`);
  if (r.pareto.length) {
    out.print();
    out.table(
      ["VARIANT", "CASES", "QUALITY", "COST", "WALL", "PARETO"],
      r.pareto.map((p) => {
        const front = p.pFront !== undefined ? `front ${p.pFront.toFixed(2)}` : "front";
        return [p.variant, String(p.cases), ci(p.quality, fixed3), Number.isFinite(p.costUsd.mean) ? ci(p.costUsd, usd) : "-", Number.isFinite(p.wallMs.mean) ? ci(p.wallMs, duration) : "-", p.dominated ? `dominated by ${(p.dominatedBy ?? []).join(", ")}${p.pFront !== undefined ? ` (${front})` : ""}` : front];
      }),
    );
  }
  if (r.deployment) {
    const d = r.deployment;
    const rule = d.rule.kind === "weighted" ? `weighted λ=${d.rule.lambda}` : d.rule.kind;
    out.print(`deploy: ${d.picked.length ? d.picked.join(", ") : "none"} (${rule}: ${d.reason})`);
  }
  if (r.stages.length) {
    out.print();
    out.table(
      ["PHASE", "COST DIFF", "WALL DIFF", "AGENT TIME DIFF"],
      r.stages.map((s) => [clean(s.phase), s.deltaCostUsd !== undefined ? signedUsd(s.deltaCostUsd) : "-", s.deltaWallMs !== undefined ? signedMs(s.deltaWallMs) : "-", signedMs(s.deltaAgentMs)]),
    );
  }
  if (r.unpairedCases.length) out.warn(`Unpaired cases (left out): ${r.unpairedCases.join(", ")}`);
  for (const n of r.notes) out.note(n);
}

// ------------------------------------------------------------ replay

async function replay(c: CommandContext): Promise<number> {
  const { out } = c;
  const ref = c.positionals[0];
  if (!ref) throw new UsageError("Missing <run>", { reason: "missing_argument" });
  const scriptFlag = str(c.flags.script);
  if (!scriptFlag) throw new UsageError("Pass --script <path> (the edited workflow script)", { reason: "missing_value" });
  const store = storeOf(c);
  const base = await getRunOrFail(store, ref);
  const id = base.run.id;
  const script = resolve(c.cwd, scriptFlag);
  let editedScript: string;
  try {
    editedScript = await readTextFile(script);
  } catch {
    throw new UsageError(`Can't read --script ${JSON.stringify(scriptFlag)}`, { reason: "invalid_value" });
  }
  let baseScript: string | undefined;
  const baseFlag = str(c.flags["base-script"]);
  if (baseFlag) {
    try {
      baseScript = await readFile(resolve(c.cwd, baseFlag), "utf8");
    } catch {
      throw new UsageError(`Can't read --base-script ${JSON.stringify(baseFlag)}`, { reason: "invalid_value" });
    }
  } else if (base.run.script) baseScript = await store.getText(base.run.script);
  if (baseScript === undefined) throw new CliError(`Run ${id} has no captured script`, { reason: "missing_script", next: ["Pass the script the run used:", `coding.sh workflows replay ${shellQuote(id)} --script ${shellQuote(scriptFlag)} --base-script <path>`] });
  const args = str(c.flags.args) !== undefined ? await jsonArg(str(c.flags.args)!, "--args") : undefined;
  const dryRun = c.flags["dry-run"] === true;
  const config = loadConfig({ env: c.env });
  if (!dryRun && config.capture.mode === "metadata") out.warn(`capture.mode is "metadata", but workflow runs keep what their agents return, redacted, so they can be scored`);
  const opts = { base, baseScript, script, editedScript, driver: driverFor(c, "claude"), store, dryRun, redactor: captureRedactor(config, c.env), ...(args !== undefined ? { args } : {}) };
  const predicted = await replayWorkflow({ ...opts, dryRun: true });
  let res = predicted;
  if (!dryRun) {
    const p = predicted.prediction;
    await confirmCost(c, `Replay ${id} (${p.total - p.hits} of ${p.total} agent calls re-run)`, p.estimatedUsd, rerunWithYes(c, replayArgs(c, id, scriptFlag)));
    const spin = out.spin(`Replaying ${id}`);
    try {
      res = await replayWorkflow(opts);
    } finally {
      spin.stop();
    }
  }
  const p = res.prediction;
  if (out.json) {
    out.data({ baseRunId: id, prediction: p, run: res.run ? { ...runJson(res.run), stats: res.run.stats } : null });
    return 0;
  }
  out.row("Cached (est.)", `${p.hits} of ${p.total} agent calls (heuristic)`);
  if (p.firstMiss) out.row("First re-run", `#${p.firstMiss.ordinal} ${clean(p.firstMiss.label)}`);
  if (p.estimatedUsd !== undefined) out.row("Re-run cost", `${usd(p.estimatedUsd)} (from the base run)`);
  out.note(p.reason);
  if (res.run) {
    out.print(res.run.id);
    out.ok(`Replayed: ${res.run.stats.cacheHits} of ${res.run.stats.agents} agent calls cached${res.run.stats.resumeSavedUsd !== undefined ? `, saved ${usd(res.run.stats.resumeSavedUsd)}` : ""}`);
  } else if (!dryRun) {
    out.warn("The replay ran but its run directory was not found; import it later with: coding.sh workflows import");
  }
  return 0;
}
