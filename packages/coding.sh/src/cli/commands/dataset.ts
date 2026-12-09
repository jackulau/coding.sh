// coding.sh dataset add|import|list|mine|pairs|stats|filter
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { scoreNumber } from "../../alerts/measure.ts";
import { isProofLang, PROOF_LANGS, type ProofLang } from "../../core/proof.ts";
import { createRedactor, type Redactor } from "../../core/redact.ts";
import { isEmptySession } from "../../core/sessions.ts";
import type { IndexStore, Session, SessionFilter } from "../../core/types.ts";
import {
  computeDatasetStats,
  DEDUPE_METHODS,
  DEFAULT_DEDUPE_METHOD,
  DEFAULT_NEAR_THRESHOLD,
  filterDatasetCases,
  mineDatasetSessions,
  parseMinScore,
  validateThreshold,
  type DedupeMethod,
  type Difficulty,
  type MinScoreFilter,
} from "../../datasets/curate.ts";
import { addCases, assignSplits, caseFromSession, caseFromTurn, createDataset, DatasetError, loadDatasetFile, redactSessionText, sessionCaseId, slugify, turnCaseId, type TurnRef } from "../../datasets/dataset.ts";
import { canonicalJson } from "../../datasets/hash.ts";
import { DEFAULT_PAIR_SIMILARITY, minePreferencePairs, pairsToJsonl } from "../../datasets/pairs.ts";
import { isProofStepOutcomeFilter, mineProofSteps, PROOF_STEP_OUTCOMES, type ProofStepOutcomeFilter } from "../../datasets/proof-mine.ts";
import { caseLabels, countLabels } from "../../datasets/labels.ts";
import { isDedupeMethod } from "../../datasets/similarity.ts";
import { FileEvalStore } from "../../datasets/store.ts";
import type { Case, CaseKind, Dataset, Split } from "../../datasets/types.ts";
import { sampleItems } from "../../judge/label.ts";
import { findSessions } from "../../query/run.ts";
import { scopesSubagents, splitTurnTerms, turnPicks, type Node, type Query } from "../../query/where.ts";
import type { AgentEvent } from "../../schema/index.ts";
import { labelledTurns } from "../../scores/review.ts";
import { DatasetConflict } from "../../store/common.ts";
import { parseSinceWhen, positiveInt, UsageError, type FlagValue } from "../args.ts";
import { agentScope, agentsFlag, autoIngest, jsonArg, list, num, queryCliError, readIngest, resolveSession, resolveWhere, str, whereFlag, withContext } from "../common.ts";
import { quoteArg } from "../next-steps.ts";
import { CliError, plural, type Output } from "../output.ts";
import type { Context } from "../../core/context.ts";
import type { CommandContext } from "../types.ts";
import { scopesRuns, withRepo } from "./sessions.ts";

/** Tries to save a dataset that other writers keep changing before giving up. */
const SAVE_ATTEMPTS = 20;
/** Maximum sessions fetched per `dataset mine` query. */
const MINE_SCAN_CAP = 10_000;
/** Most cases one `dataset add --where` adds; past it the query must be narrowed or sampled. */
const ADD_WHERE_CAP = 1000;

/**
 * What `dataset add --where` did with the sessions its query matched. With --grain turn, grain,
 * turns and labelMismatch are set, and alreadyIn, noPrompt and unsampled count turns.
 */
interface WhereReport {
  /** Sessions the query matched. */
  matched: number;
  /** Matched sessions with no turns, tool calls or model calls. */
  empty: number;
  /** Sessions already in the dataset (a case's sourceSessionId), or turns (a case's id). */
  alreadyIn: number;
  /** Sessions with no user message to use as input, or turns whose prompt has no text. */
  noPrompt: number;
  /** Cases made from the rest. */
  cases: number;
  /** Of those, cases per value of each label (`name@source` → value → cases). */
  labels: Record<string, Record<string, number>>;
  /** --sample: the seed, and the non-empty sessions (or turns) the sample left out. */
  seed?: number;
  unsampled?: number;
  grain?: "turn";
  /** The turns that open with a prompt in the non-empty matched sessions. */
  turns?: number;
  /** Of those, the turns whose own labels do not match the query's label terms. */
  labelMismatch?: number;
  /** With a top-level sql:<name> that returns prompt_event_id: the turns left that it does not pick (turnPicks). */
  unpicked?: number;
  /** Cases already in the dataset, of the sessions (or turns) the query matches before --sample, whose labels moved to the current ones. Absent when none did. */
  labelsChanged?: number;
}

/** Labels to rewrite on cases already in a dataset: case id → the new `metadata.labels`, or undefined to remove them. */
type Relabel = Map<string, unknown>;

/**
 * The cases among `have` whose labels are no longer their session's (or turn's) current ones: the
 * categorical and boolean scores on `targetId` now, redacted as sessionCase and turnCase redact
 * them. Empty when the store keeps no scores.
 */
async function staleLabels(index: IndexStore, have: readonly { c: Case; target: "session" | "event"; targetId: string }[], redact: Redactor): Promise<Relabel> {
  const out: Relabel = new Map();
  if (!index.listScores) return out;
  for (const { c, target, targetId } of have) {
    const labels = caseLabels(await index.listScores({ target, targetId }));
    const now = labels.length ? redact.value(labels) : undefined;
    if (canonicalJson(now ?? null) !== canonicalJson(c.metadata?.labels ?? null)) out.set(c.id, now);
  }
  return out;
}

/** The case with `metadata.labels` set to `labels` (removed when undefined); every other field as it was. */
function withLabels(c: Case, labels: unknown): Case {
  const metadata = { ...c.metadata };
  if (labels === undefined) delete metadata.labels;
  else metadata.labels = labels;
  return { ...c, metadata };
}

/** Capture's redaction, with secrets always on, so a case's text is redacted at least as its session was. */
function caseRedactor(ctx: Context): Redactor {
  return createRedactor({ redact: [...new Set(["secrets", ...ctx.config.capture.redact])], patterns: ctx.config.capture.redactPatterns, env: ctx.env });
}

/**
 * A case from one session: its first prompt and last reply, redacted, and the session's
 * categorical and boolean scores in `metadata.labels`. Throws DatasetError for a session with no prompt.
 */
async function sessionCase(index: IndexStore, s: Session, redact: Redactor, opts: { split?: Split; kind?: CaseKind }): Promise<Case> {
  const text = redactSessionText(s, await index.listEvents(s.id, { kinds: ["user.message", "assistant.message"] }), redact);
  const harvested = caseFromSession(text.session, text.events, opts.split ? { split: opts.split } : {});
  const labels = index.listScores ? caseLabels(await index.listScores({ target: "session", targetId: s.id })) : [];
  const c: Case = { ...harvested };
  if (labels.length) c.metadata = { ...harvested.metadata, labels: redact.value(labels) };
  if (opts.kind) c.kind = opts.kind;
  return c;
}

/**
 * A case from one turn: its prompt and its last reply before the next prompt, and the
 * categorical and boolean scores on its prompt event in `metadata.labels`, all redacted.
 * `events` are the session's messages, already redacted. Throws DatasetError for a prompt with no text.
 */
async function turnCase(index: IndexStore, s: Session, events: readonly AgentEvent[], turn: TurnRef, redact: Redactor, opts: { split?: Split; kind?: CaseKind }): Promise<Case> {
  const session = s.title ? { ...s, title: redact.string(s.title) } : s;
  const harvested = caseFromTurn(session, events, turn, opts.split ? { split: opts.split } : {});
  const labels = index.listScores ? caseLabels(await index.listScores({ target: "event", targetId: turn.promptId })) : [];
  const c: Case = { ...harvested };
  if (labels.length) c.metadata = { ...harvested.metadata, labels: redact.value(labels) };
  if (opts.kind) c.kind = opts.kind;
  return c;
}

/**
 * The cases `dataset add --where --grain turn` makes: each turn that opens with a prompt in the
 * non-empty matching sessions, less those whose own labels (the scores on the prompt event) miss
 * the query's label terms (`labelTerms`, from splitTurnTerms), those a top-level sql:<name> does not
 * pick (`picks`, from turnPicks), those outside --sample and those already in the dataset. Over
 * ADD_WHERE_CAP turns is a usage error, as sessions are.
 */
async function turnWhereCases(
  ctx: Context,
  sessions: readonly Session[],
  labelTerms: Node | undefined,
  picks: ReturnType<typeof turnPicks>,
  existing: Dataset | undefined,
  redact: Redactor,
  o: { sample?: number; seed: number; split?: Split; kind?: CaseKind },
): Promise<{ report: WhereReport; cases: Case[]; relabel: Relabel }> {
  const index = ctx.index;
  const nonEmpty = sessions.filter((s) => !isEmptySession(s));
  // Loaded here, not at the top: judge-label.ts brings the model clients with it.
  const { turnPrompts } = await import("./judge-label.ts");
  const prompts = await turnPrompts(ctx, nonEmpty, "dataset add");
  const turns = nonEmpty.flatMap((s) => {
    const list = prompts.get(s.id) ?? [];
    return list.map((t, i) => {
      const ref: TurnRef = { turn: t.turn, promptId: t.promptId };
      const next = list[i + 1];
      if (next) ref.nextPromptId = next.promptId;
      return { targetId: t.promptId, s, ref };
    });
  });
  const matching = labelTerms ? await labelledTurns(index, labelTerms, turns, (t) => ({ session: t.s, promptId: t.ref.promptId })) : turns;
  const picked = picks ? matching.filter((t) => picks.ids.has(t.ref.promptId)) : matching;
  const sampled = o.sample === undefined ? picked : sampleItems(picked, o.sample, o.seed);
  const have = new Map((existing?.cases ?? []).map((c) => [c.id, c]));
  const fresh = sampled.filter((t) => !have.has(turnCaseId(t.s.id, t.ref.promptId)));
  if (fresh.length > ADD_WHERE_CAP) {
    throw new UsageError(`--where matches ${fresh.length} turns to add, more than the ${ADD_WHERE_CAP} one add takes: narrow the query or pass --sample <N>`, {
      reason: "invalid_argument",
    });
  }
  // The turns the query matches that are already in: their labels move to the turn's current ones.
  const relabel = await staleLabels(
    index,
    picked.flatMap((t) => {
      const c = have.get(turnCaseId(t.s.id, t.ref.promptId));
      return c ? [{ c, target: "event" as const, targetId: t.ref.promptId }] : [];
    }),
    redact,
  );
  const cases: Case[] = [];
  let noPrompt = 0;
  // A session's messages, redacted, loaded once: its turns come one after another.
  let loaded: { id: string; events: AgentEvent[] } | undefined;
  for (const t of fresh) {
    if (loaded?.id !== t.s.id) loaded = { id: t.s.id, events: (await index.listEvents(t.s.id, { kinds: ["user.message", "assistant.message"] })).map((e) => redact.event(e)) };
    try {
      cases.push(await turnCase(index, t.s, loaded.events, t.ref, redact, o));
    } catch (e) {
      if (!(e instanceof DatasetError)) throw e;
      noPrompt++;
    }
  }
  const report: WhereReport = {
    matched: sessions.length,
    empty: sessions.length - nonEmpty.length,
    alreadyIn: sampled.length - fresh.length,
    noPrompt,
    cases: cases.length,
    labels: countLabels(cases),
  };
  if (o.sample !== undefined) {
    report.seed = o.seed;
    report.unsampled = picked.length - sampled.length;
  }
  report.grain = "turn";
  report.turns = turns.length;
  report.labelMismatch = turns.length - matching.length;
  if (picks) report.unpicked = matching.length - picked.length;
  if (relabel.size) report.labelsChanged = relabel.size;
  return { report, cases, relabel };
}

/**
 * The cases `dataset add --where` makes: every matching session, less empty ones, those outside
 * --sample and those already in the dataset. Over ADD_WHERE_CAP is a usage error, not a cut.
 * `relabel` holds the session cases already in the dataset whose session the query matches and
 * whose labels are no longer the session's (cases a session made by caseFromSession, by id).
 */
async function whereCases(
  index: IndexStore,
  sessions: readonly Session[],
  existing: Dataset | undefined,
  redact: Redactor,
  o: { sample?: number; seed: number; split?: Split; kind?: CaseKind },
): Promise<{ report: WhereReport; cases: Case[]; relabel: Relabel }> {
  const nonEmpty = sessions.filter((s) => !isEmptySession(s));
  const sampled = o.sample === undefined ? nonEmpty : sampleItems(nonEmpty.map((s) => ({ targetId: s.id, s })), o.sample, o.seed).map((x) => x.s);
  const have = new Set((existing?.cases ?? []).flatMap((c) => (c.sourceSessionId ? [c.sourceSessionId] : [])));
  const fresh = sampled.filter((s) => !have.has(s.id));
  if (fresh.length > ADD_WHERE_CAP) {
    throw new UsageError(`--where matches ${fresh.length} sessions to add, more than the ${ADD_WHERE_CAP} one add takes: narrow the query or pass --sample <N>`, {
      reason: "invalid_argument",
    });
  }
  // The session cases already in whose session the query matches: their labels move to the session's current ones.
  const ids = new Set(nonEmpty.map((s) => s.id));
  const relabel = await staleLabels(
    index,
    (existing?.cases ?? []).flatMap((c) =>
      c.sourceSessionId && ids.has(c.sourceSessionId) && typeof c.input === "string" && c.id === sessionCaseId(c.sourceSessionId, c.input) ? [{ c, target: "session" as const, targetId: c.sourceSessionId }] : [],
    ),
    redact,
  );
  const cases: Case[] = [];
  let noPrompt = 0;
  for (const s of fresh) {
    try {
      cases.push(await sessionCase(index, s, redact, o));
    } catch (e) {
      if (!(e instanceof DatasetError)) throw e;
      noPrompt++;
    }
  }
  const report: WhereReport = {
    matched: sessions.length,
    empty: sessions.length - nonEmpty.length,
    alreadyIn: sampled.length - fresh.length,
    noPrompt,
    cases: cases.length,
    labels: countLabels(cases),
  };
  if (o.sample !== undefined) {
    report.seed = o.seed;
    report.unsampled = nonEmpty.length - sampled.length;
  }
  if (relabel.size) report.labelsChanged = relabel.size;
  return { report, cases, relabel };
}

/** `--where` split for --grain turn (splitTurnTerms); a label term mixed with other keys is a usage error at its offset. */
function turnTerms(c: CommandContext, q: Query): { session?: Node; turn?: Node } {
  try {
    return splitTurnTerms(q.root);
  } catch (e) {
    throw queryCliError(e, str(c.flags.where));
  }
}

/** What `dataset add --where` prints: where the matched sessions (or their turns) went, then cases per label value. */
function printWhere(out: Output, r: WhereReport, name: string, line: (s: string) => void): void {
  const turns = r.grain === "turn";
  const parts = [
    !turns && r.empty ? `${r.empty} empty` : "",
    r.labelMismatch ? `${r.labelMismatch} whose labels do not match` : "",
    r.unpicked ? `${r.unpicked} the saved query does not pick` : "",
    r.unsampled ? `${r.unsampled} left out of the sample (seed ${r.seed})` : "",
    r.alreadyIn ? `${r.alreadyIn} already in ${name}` : "",
    r.noPrompt ? `${r.noPrompt} with no prompt` : "",
  ].filter(Boolean);
  const matched = turns ? `${plural(r.matched, "session")}${r.empty ? ` (${r.empty} empty)` : ""}, ${plural(r.turns ?? 0, "turn")}` : plural(r.matched, "session");
  line(`Matched ${matched}${parts.length ? `: ${parts.join(", ")}` : ""}; ${plural(r.cases, "new case")}${r.labelsChanged ? `; labels changed on ${r.labelsChanged}` : ""}`);
  if (!r.cases) return;
  const keys = Object.keys(r.labels);
  if (!keys.length) {
    out.note(turns ? "No new case has a label: the categorical and boolean scores on a turn's prompt become its case's labels" : "No new case has a label: a session's categorical and boolean scores become its case's labels");
    return;
  }
  for (const key of keys) {
    const values = Object.entries(r.labels[key]!);
    const n = values.reduce((a, [, x]) => a + x, 0);
    line(`  ${key} (${n} of ${plural(r.cases, "case")}): ${values.map(([v, x]) => `${v} ${x}`).join(", ")}`);
  }
}

function summary(ds: Dataset) {
  const kinds: Partial<Record<CaseKind, number>> = {};
  for (const c of ds.cases) if (c.kind) kinds[c.kind] = (kinds[c.kind] ?? 0) + 1;
  return { id: ds.id, name: ds.name, version: ds.version, cases: ds.cases.length, ...(Object.keys(kinds).length ? { kinds } : {}) };
}

/** A field given in the case JSON (split, kind) wins over the flag; malformed cases pass through for normalizeCase to report. */
function withDefault(v: unknown, key: "split" | "kind", value: string): unknown {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
  const own = (v as Record<string, unknown>)[key];
  return own === undefined || own === null || own === "" ? { ...v, [key]: value } : v;
}

function safeSlug(name: string): string {
  try {
    return slugify(name);
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e), { reason: "invalid_argument" });
  }
}

function nonNegativeInt(v: FlagValue, name: string): number | undefined {
  const n = num(v);
  if (n === undefined) return undefined;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new UsageError(`--${name} must be a whole number of at least 0, got ${n}`, { reason: "invalid_argument" });
  }
  return n;
}

function thresholdFlag(v: FlagValue, name: string): number | undefined {
  const n = num(v);
  if (n === undefined) return undefined;
  try {
    return validateThreshold(n, `--${name}`);
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e), { reason: "invalid_argument" });
  }
}

function dedupeMethodFlag(v: FlagValue): DedupeMethod | undefined {
  const raw = str(v);
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase();
  if (!isDedupeMethod(norm)) {
    throw new UsageError(`--dedupe-method must be one of ${DEDUPE_METHODS.join(", ")}, got ${JSON.stringify(raw)}`, { reason: "invalid_argument" });
  }
  return norm;
}

function nonNegativeNumber(v: FlagValue, name: string): number | undefined {
  const n = num(v);
  if (n === undefined) return undefined;
  if (!Number.isFinite(n) || n < 0) {
    throw new UsageError(`--${name} must be a non-negative number, got ${n}`, { reason: "invalid_argument" });
  }
  return n;
}

function formatBreakdown(droppedBy: Record<string, number | undefined>): string {
  return Object.entries(droppedBy)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([k, n]) => `${k}: ${n}`)
    .join(", ");
}

async function loadSessionScores(
  index: IndexStore,
  sessionIds: ReadonlySet<string>,
  filters: readonly MinScoreFilter[],
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  if (!filters.length || !sessionIds.size) return out;
  if (!index.listScores) {
    throw new CliError(`this ${index.kind} store keeps no scores, so --min-score cannot be used`, {
      reason: "unsupported_store",
      next: ["coding.sh config get store.index shows which store is in use"],
    });
  }
  const names = [...new Set(filters.map((f) => f.name))];
  for (const name of names) {
    const sums = new Map<string, { sum: number; n: number }>();
    for (const score of await index.listScores({ target: "session", name })) {
      if (!sessionIds.has(score.targetId)) continue;
      const val = scoreNumber(score);
      if (val === undefined) continue;
      const cur = sums.get(score.targetId) ?? { sum: 0, n: 0 };
      cur.sum += val;
      cur.n++;
      sums.set(score.targetId, cur);
    }
    for (const [sid, agg] of sums) {
      let map = out.get(sid);
      if (!map) {
        map = new Map<string, number>();
        out.set(sid, map);
      }
      map.set(name, agg.sum / agg.n);
    }
  }
  return out;
}

async function putWithRetry(
  store: FileEvalStore,
  id: string,
  note: string | undefined,
  build: (existing: Dataset | undefined) => Promise<Dataset>,
): Promise<{ ds: Dataset; version: string; created: boolean }> {
  for (let attempt = 1; ; attempt++) {
    const existing = await store.getDataset(id);
    const ds = assignSplits(await build(existing));
    try {
      const opts: { note?: string; parent: string | null } = { parent: existing?.version ?? null };
      if (note) opts.note = note;
      const put = await store.putDataset(ds, opts);
      return { ds, version: put.version, created: put.created };
    } catch (e) {
      if (!(e instanceof DatasetConflict)) throw e;
      if (attempt >= SAVE_ATTEMPTS) {
        throw new CliError(`${ds.name} kept changing while saving (${SAVE_ATTEMPTS} tries). Run the command again`, { reason: "conflict" });
      }
      await delay(10 + Math.random() * 40 * attempt);
    }
  }
}

export async function run(c: CommandContext): Promise<number> {
  const { out, env } = c;
  // Validate pure flags up front before opening the store so bad usage exits 2 cleanly.
  if (c.action === "mine") {
    safeSlug(c.positionals[0]!);
    whereFlag(c);
    if (str(c.flags.since) !== undefined) parseSinceWhen(str(c.flags.since)!);
    positiveInt(c.flags.limit, "limit");
    nonNegativeInt(c.flags["min-turns"], "min-turns");
    thresholdFlag(c.flags["dedupe-near"], "dedupe-near");
    dedupeMethodFlag(c.flags["dedupe-method"]);
    const proofSteps = c.flags["proof-steps"] === true;
    const rawProofLangs = list(c.flags["proof-lang"]);
    const rawProofOutcome = str(c.flags["proof-outcome"]);
    if (rawProofLangs.length && !proofSteps) {
      throw new UsageError("--proof-lang requires --proof-steps", { reason: "invalid_argument" });
    }
    if (rawProofOutcome !== undefined && !proofSteps) {
      throw new UsageError("--proof-outcome requires --proof-steps", { reason: "invalid_argument" });
    }
    for (const lang of rawProofLangs) {
      if (!isProofLang(lang)) {
        throw new UsageError(`--proof-lang must be one of ${PROOF_LANGS.join(", ")}, got ${JSON.stringify(lang)}`, { reason: "invalid_argument" });
      }
    }
    if (rawProofOutcome !== undefined && !isProofStepOutcomeFilter(rawProofOutcome)) {
      throw new UsageError(`--proof-outcome must be one of ${PROOF_STEP_OUTCOMES.join(", ")}, got ${JSON.stringify(rawProofOutcome)}`, { reason: "invalid_argument" });
    }
    for (const raw of list(c.flags["min-score"])) {
      try {
        parseMinScore(raw, (arg) => quoteArg(arg, env));
      } catch (e) {
        throw new UsageError(e instanceof Error ? e.message : String(e), { reason: "invalid_argument" });
      }
    }
  } else if (c.action === "pairs") {
    safeSlug(c.positionals[0]!);
    whereFlag(c);
    if (str(c.flags.since) !== undefined) parseSinceWhen(str(c.flags.since)!);
    positiveInt(c.flags.limit, "limit");
    thresholdFlag(c.flags.similarity, "similarity");
    dedupeMethodFlag(c.flags["dedupe-method"]);
    nonNegativeNumber(c.flags["min-margin"], "min-margin");
    const scoreName = str(c.flags.score);
    if (scoreName !== undefined && !scoreName.trim()) {
      throw new UsageError("--score needs a non-empty score name", { reason: "invalid_argument" });
    }
  } else if (c.action === "add") {
    const typed = whereFlag(c);
    const sample = positiveInt(c.flags.sample, "sample");
    if (sample !== undefined && typed === undefined) throw new UsageError("--sample requires --where <QUERY>", { reason: "invalid_argument" });
    if (sample !== undefined && sample > ADD_WHERE_CAP) throw new UsageError(`--sample must be at most ${ADD_WHERE_CAP}, got ${sample}`, { reason: "invalid_argument" });
    nonNegativeInt(c.flags.seed, "seed");
    if (c.flags.grain !== undefined && typed === undefined) throw new UsageError("--grain requires --where <QUERY>", { reason: "invalid_argument" });
    if (str(c.flags.grain) === "turn" && typed !== undefined) turnTerms(c, typed);
  } else if (c.action === "stats") {
    safeSlug(c.positionals[0]!);
    thresholdFlag(c.flags["near-threshold"], "near-threshold");
    dedupeMethodFlag(c.flags["dedupe-method"]);
  } else if (c.action === "filter") {
    safeSlug(c.positionals[0]!);
    const dst = str(c.flags.out);
    if (!dst) throw new UsageError("Missing --out <DST>", { reason: "missing_argument" });
    safeSlug(dst);
    const minChars = nonNegativeInt(c.flags["min-chars"], "min-chars");
    const maxChars = nonNegativeInt(c.flags["max-chars"], "max-chars");
    if (minChars !== undefined && maxChars !== undefined && minChars > maxChars) {
      throw new UsageError(`--min-chars (${minChars}) cannot exceed --max-chars (${maxChars})`, { reason: "invalid_argument" });
    }
    thresholdFlag(c.flags["dedupe-near"], "dedupe-near");
    dedupeMethodFlag(c.flags["dedupe-method"]);
    positiveInt(c.flags.limit, "limit");
  }

  const createStore = c.action !== "list" && c.action !== "stats" && c.flags["dry-run"] !== true;
  return withContext(c, async (ctx) => {
    const store = new FileEvalStore({ env, index: ctx.index });
    // Read, merge and write with the version read as the parent: a writer that lost a
    // race (DatasetConflict) reads the new latest and merges again, so no case is lost.
    const save = async (
      id: string,
      build: (existing: Dataset | undefined) => Dataset & { duplicates: unknown[] },
      extra?: { json: Record<string, unknown>; print(): void },
    ) => {
      const note = str(c.flags.note);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.getDataset(id);
        // Every written version has a split on every case: a case without one is
        // invisible to split-filtered runs and to `judge calibrate`. Splits hash
        // the case id, so they are stable, and splits already set are kept.
        const built = build(existing);
        const ds = { ...assignSplits(built), duplicates: built.duplicates };
        let put;
        try {
          const opts: { note?: string; parent: string | null } = { parent: existing?.version ?? null };
          if (note) opts.note = note;
          put = await store.putDataset(ds, opts);
        } catch (e) {
          if (!(e instanceof DatasetConflict)) throw e;
          if (attempt >= SAVE_ATTEMPTS) throw new CliError(`${ds.name} kept changing while saving (${SAVE_ATTEMPTS} tries). Run the command again`, { reason: "conflict" });
          await delay(10 + Math.random() * 40 * attempt);
          continue;
        }
        const { version, created } = put;
        if (out.json) out.data({ outcome: created ? "created" : "unchanged", dataset: { ...summary(ds), version }, duplicates: ds.duplicates.length, ...extra?.json });
        else {
          extra?.print();
          if (ds.duplicates.length) out.warn(`${plural(ds.duplicates.length, "duplicate case")} dropped`);
          out.ok(created ? `${ds.name}: ${plural(ds.cases.length, "case")}` : `${ds.name} is unchanged`);
          out.print(`${ds.id}@${version}`);
        }
        return 0;
      }
    };
    switch (c.action) {
      case "add": {
        const name = c.positionals[0]!;
        const id = slugify(name);
        // Registry `choices` validates the value.
        const split = str(c.flags.split) as Split | undefined;
        const kind = str(c.flags.kind) as CaseKind | undefined;
        const typed = await resolveWhere(ctx, whereFlag(c), str(c.flags.where));
        const dryRun = c.flags["dry-run"] === true;
        const raw: unknown[] = [];
        for (const j of list(c.flags.case)) {
          let v = await jsonArg(j, "--case");
          if (split) v = withDefault(v, "split", split);
          if (kind) v = withDefault(v, "kind", kind);
          raw.push(v);
        }
        const sessionIds = list(c.flags.session);
        // Session text is redacted as capture redacts it before it is written to a dataset.
        const redact = sessionIds.length || typed !== undefined ? caseRedactor(ctx) : undefined;
        const caseOpts: { split?: Split; kind?: CaseKind } = {};
        if (split) caseOpts.split = split;
        if (kind) caseOpts.kind = kind;
        for (const sid of sessionIds) raw.push(await sessionCase(ctx.index, await resolveSession(ctx, sid), redact!, caseOpts));
        let where: WhereReport | undefined;
        let relabel: Relabel = new Map();
        if (typed !== undefined) {
          await autoIngest(ctx, readIngest(c));
          // Top-level sessions and no eval runs, unless the query names them (as `dataset mine`).
          const filter: SessionFilter = {};
          if (!scopesSubagents(typed.root)) filter.parentSessionId = null;
          if (!scopesRuns(typed.root)) filter.excludeTrials = true;
          // --grain turn: the label terms are checked against each turn; the rest pick the sessions.
          const split = str(c.flags.grain) === "turn" ? turnTerms(c, typed) : undefined;
          const query: Query = split ? { ...typed, root: split.session } : typed;
          let found;
          try {
            found = await findSessions(ctx.index, query, { filter, limit: MINE_SCAN_CAP + 1 });
          } catch (e) {
            throw queryCliError(e);
          }
          if (found.sessions.length > MINE_SCAN_CAP) {
            throw new UsageError(`--where matches more than ${MINE_SCAN_CAP} sessions: narrow the query`, { reason: "invalid_argument" });
          }
          const sample = positiveInt(c.flags.sample, "sample");
          const seed = nonNegativeInt(c.flags.seed, "seed") ?? 0;
          const whereOpts: Parameters<typeof whereCases>[4] = { ...caseOpts, seed };
          if (sample !== undefined) whereOpts.sample = sample;
          const existing = await store.getDataset(id);
          const got = split ? await turnWhereCases(ctx, found.sessions, split.turn, turnPicks(typed.root), existing, redact!, whereOpts) : await whereCases(ctx.index, found.sessions, existing, redact!, whereOpts);
          where = got.report;
          relabel = got.relabel;
          raw.push(...got.cases);
        }
        if (!raw.length && !where) throw new UsageError("Nothing to add. Pass --case <JSON|FILE>, --session <ID> or --where <QUERY>", { reason: "missing_argument" });
        // Labels move on the version being written, so a writer that lost a race moves them again.
        const build = (existing: Dataset | undefined) => {
          try {
            if (!existing) return createDataset({ name, cases: raw });
            return addCases(relabel.size ? { ...existing, cases: existing.cases.map((x) => (relabel.has(x.id) ? withLabels(x, relabel.get(x.id)) : x)) } : existing, raw);
          } catch (e) {
            throw new UsageError(e instanceof Error ? e.message : String(e), { reason: "invalid_case" });
          }
        };
        if (dryRun || (!raw.length && !relabel.size)) {
          // A dry run, or a query that left nothing new and no label to move: report and write nothing.
          const existing = await store.getDataset(id);
          const built = raw.length ? build(existing) : undefined;
          const before = existing?.cases.length ?? 0;
          const added = built ? built.cases.length - before : 0;
          const duplicates = built?.duplicates.length ?? 0;
          if (out.json) {
            const outcome = dryRun ? "dry-run" : existing ? "unchanged" : "empty";
            const dataset = dryRun ? { id, name: existing?.name ?? name, cases: built?.cases.length ?? before } : existing ? summary(existing) : null;
            const doc: Record<string, unknown> = { outcome, dataset, duplicates };
            if (where) doc.where = where;
            out.data(doc);
            return 0;
          }
          if (where) printWhere(out, where, existing?.name ?? name, dryRun ? (l) => out.print(l) : (l) => out.note(l));
          if (dryRun) {
            if (duplicates) out.note(`${plural(duplicates, "duplicate case")} would be dropped`);
            out.print(`Would add ${plural(added, "case")} to ${existing?.name ?? name} (${plural(before + added, "case")})${relabel.size ? ` and change the labels on ${plural(relabel.size, "case")}` : ""}`);
            out.note("Dry run: nothing written");
          } else if (existing) out.ok(`${existing.name} is unchanged`);
          else out.note(`Nothing to add, so ${name} was not created`);
          return 0;
        }
        const report = where;
        const code = await save(id, build, report ? { json: { where: report }, print: () => printWhere(out, report, name, (l) => out.note(l)) } : undefined);
        // Runs copy a case's labels when they run, so only a new run splits by the new ones.
        if (relabel.size && !out.json) out.next("Split a new experiment by the new labels; past experiments keep theirs", "coding.sh exp run spec.json");
        return code;
      }
      case "import": {
        const file = resolve(c.cwd, c.positionals[0]!);
        const name = str(c.flags.name);
        let ds;
        try {
          ds = await loadDatasetFile(file, name ? { name } : {});
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new CliError(`Can't read ${file}: no such file`, { reason: "not_found" });
          throw new CliError(`Couldn't import ${file}: ${e instanceof Error ? e.message : String(e)}`, { reason: "invalid_file" });
        }
        if (!ds.cases.length) throw new CliError(`${file} has no cases`, { reason: "invalid_file" });
        const loaded = ds;
        return save(ds.id, (existing) => (existing ? { ...addCases({ ...existing, cases: [] }, loaded.cases), duplicates: loaded.duplicates } : loaded));
      }
      case "list": {
        const all = await store.listDatasets();
        if (out.json) {
          out.data({ datasets: all });
          return 0;
        }
        if (!all.length) {
          out.note("No datasets");
          out.next("Add a dataset with its first case", `coding.sh dataset add smoke --case '{"input":"2+2","expected":"4"}'`);
          return 0;
        }
        out.table(["ID", "NAME", "LATEST", "VERSIONS", "CASES"], all.map((d) => [d.id, d.name, d.latest, String(d.versions), String(d.cases)]));
        return 0;
      }
      case "mine": {
        const name = c.positionals[0]!;
        const id = safeSlug(name);
        const typed = await resolveWhere(ctx, whereFlag(c), str(c.flags.where));
        const sinceWhen = str(c.flags.since) !== undefined ? parseSinceWhen(str(c.flags.since)!) : undefined;
        const agents = agentsFlag(c);
        const repo = str(c.flags.repo);
        const limit = positiveInt(c.flags.limit, "limit");
        const minTurns = nonNegativeInt(c.flags["min-turns"], "min-turns");
        const minScores = list(c.flags["min-score"]).map((raw) => parseMinScore(raw));
        const excludeFlagged = c.flags["exclude-flagged"] === true;
        const dedupeNear = thresholdFlag(c.flags["dedupe-near"], "dedupe-near");
        const dedupeMethod = dedupeMethodFlag(c.flags["dedupe-method"]);
        const split = str(c.flags.split) as Split | undefined;
        const tags = list(c.flags.tag);
        const proofSteps = c.flags["proof-steps"] === true;
        const proofLangs = list(c.flags["proof-lang"]) as ProofLang[];
        const proofOutcome = str(c.flags["proof-outcome"]) as ProofStepOutcomeFilter | undefined;
        const dryRun = c.flags["dry-run"] === true;
        const note = str(c.flags.note);

        await autoIngest(ctx, readIngest(c));
        const scope = agentScope(agents, typed);
        const scoped = withRepo(scope.where, repo, c);
        const filter: SessionFilter = {};
        if (scope.agent) filter.agent = scope.agent;
        if (sinceWhen !== undefined) filter.since = sinceWhen.ms;
        if (!scopesSubagents(typed?.root)) filter.parentSessionId = null;
        if (!scopesRuns(typed?.root)) filter.excludeTrials = true;

        let found;
        try {
          found = await findSessions(ctx.index, scoped ?? {}, { filter, limit: MINE_SCAN_CAP });
        } catch (e) {
          throw queryCliError(e);
        }
        const sessions = found.sessions;
        const scores = await loadSessionScores(ctx.index, new Set(sessions.map((s) => s.id)), minScores);
        const eventCache = new Map<string, AgentEvent[]>();
        const getEvents = async (sid: string): Promise<readonly AgentEvent[]> => {
          let evs = eventCache.get(sid);
          if (!evs) {
            evs = await ctx.index.listEvents(sid);
            eventCache.set(sid, evs);
          }
          return evs;
        };
        // Session text is redacted as capture redacts it before it is written to a dataset.
        const redact = caseRedactor(ctx);

        const runMine = (existing: Dataset | undefined) => {
          if (proofSteps) {
            const proofOpts: Parameters<typeof mineProofSteps>[0] = {
              sessions,
              getEvents,
              scores,
              minScores,
              excludeFlagged,
              redact,
            };
            if (minTurns !== undefined) proofOpts.minTurns = minTurns;
            if (dedupeNear !== undefined) proofOpts.dedupeNear = dedupeNear;
            if (dedupeMethod !== undefined) proofOpts.dedupeMethod = dedupeMethod;
            if (split) proofOpts.split = split;
            if (tags.length) proofOpts.tags = tags;
            if (limit !== undefined) proofOpts.limit = limit;
            if (proofLangs.length) proofOpts.proofLangs = proofLangs;
            if (proofOutcome !== undefined) proofOpts.outcome = proofOutcome;
            if (existing) proofOpts.existing = existing.cases;
            return mineProofSteps(proofOpts);
          }
          const mineOpts: Parameters<typeof mineDatasetSessions>[0] = {
            sessions,
            getEvents,
            scores,
            minScores,
            excludeFlagged,
            redact,
          };
          if (minTurns !== undefined) mineOpts.minTurns = minTurns;
          if (dedupeNear !== undefined) mineOpts.dedupeNear = dedupeNear;
          if (dedupeMethod !== undefined) mineOpts.dedupeMethod = dedupeMethod;
          if (split) mineOpts.split = split;
          if (tags.length) mineOpts.tags = tags;
          if (limit !== undefined) mineOpts.limit = limit;
          if (existing) mineOpts.existing = existing.cases;
          return mineDatasetSessions(mineOpts);
        };

        const matchedLabel = (n: number) =>
          proofSteps ? `${plural(n, "proof step")} across ${plural(sessions.length, "session")}` : plural(n, "session");

        if (dryRun) {
          const existing = await store.getDataset(id);
          const report = await runMine(existing);
          if (out.json) {
            const doc: Record<string, unknown> = {
              outcome: "dry-run",
              dataset: { id, name },
              matched: report.matched,
              kept: report.kept,
              dropped: report.dropped,
              droppedBy: report.droppedBy,
              duplicates: report.duplicates.length,
            };
            if (proofSteps) doc.sessions = sessions.length;
            out.data(doc);
          } else {
            out.print(`Matched ${matchedLabel(report.matched)}: ${report.kept} kept, ${report.dropped} dropped`);
            const detail = formatBreakdown(report.droppedBy);
            if (detail) out.note(`Dropped: ${detail}`);
            out.note("Dry run: nothing written");
          }
          return 0;
        }

        let lastReport: Awaited<ReturnType<typeof runMine>> | undefined;
        let saved: { ds: Dataset; version: string; created: boolean } | undefined;
        let existingWhenEmpty: Dataset | undefined;
        for (let attempt = 1; ; attempt++) {
          const existing = await store.getDataset(id);
          const report = await runMine(existing);
          lastReport = report;
          if (report.kept === 0) {
            existingWhenEmpty = existing;
            break;
          }
          let built: Dataset;
          try {
            built = existing ? addCases(existing, report.cases) : createDataset({ name, cases: report.cases });
          } catch (e) {
            if (e instanceof DatasetError) throw new UsageError(e.message, { reason: "invalid_case" });
            throw e;
          }
          const ds = assignSplits(built);
          try {
            const putOpts: { note?: string; parent: string | null } = { parent: existing?.version ?? null };
            if (note) putOpts.note = note;
            const put = await store.putDataset(ds, putOpts);
            saved = { ds, version: put.version, created: put.created };
            break;
          } catch (e) {
            if (!(e instanceof DatasetConflict)) throw e;
            if (attempt >= SAVE_ATTEMPTS) {
              throw new CliError(`${name} kept changing while saving (${SAVE_ATTEMPTS} tries). Run the command again`, { reason: "conflict" });
            }
            await delay(10 + Math.random() * 40 * attempt);
          }
        }

        const report = lastReport!;
        if (!saved) {
          const outcome = existingWhenEmpty ? "unchanged" : "empty";
          if (out.json) {
            const doc: Record<string, unknown> = {
              outcome,
              dataset: existingWhenEmpty ? summary(existingWhenEmpty) : null,
              matched: report.matched,
              kept: 0,
              dropped: report.dropped,
              droppedBy: report.droppedBy,
              duplicates: report.duplicates.length,
            };
            if (proofSteps) doc.sessions = sessions.length;
            out.data(doc);
          } else {
            out.note(`Matched ${matchedLabel(report.matched)}: 0 kept, ${report.dropped} dropped`);
            const detail = formatBreakdown(report.droppedBy);
            if (detail) out.note(`Dropped: ${detail}`);
            if (existingWhenEmpty) out.ok(`${existingWhenEmpty.name} is unchanged`);
          }
          return 0;
        }

        if (out.json) {
          const doc: Record<string, unknown> = {
            outcome: saved.created ? "created" : "unchanged",
            dataset: { ...summary(saved.ds), version: saved.version },
            matched: report.matched,
            kept: report.kept,
            dropped: report.dropped,
            droppedBy: report.droppedBy,
            duplicates: report.duplicates.length,
          };
          if (proofSteps) doc.sessions = sessions.length;
          out.data(doc);
        } else {
          const detail = formatBreakdown(report.droppedBy);
          if (detail) out.note(`Dropped ${report.dropped} (${detail})`);
          out.ok(saved.created ? `${saved.ds.name}: ${plural(saved.ds.cases.length, "case")} (+${report.kept} mined)` : `${saved.ds.name} is unchanged`);
          out.print(`${saved.ds.id}@${saved.version}`);
        }
        return 0;
      }
      case "pairs": {
        const name = c.positionals[0]!;
        const id = safeSlug(name);
        const typed = await resolveWhere(ctx, whereFlag(c), str(c.flags.where));
        const sinceWhen = str(c.flags.since) !== undefined ? parseSinceWhen(str(c.flags.since)!) : undefined;
        const agents = agentsFlag(c);
        const repo = str(c.flags.repo);
        const limit = positiveInt(c.flags.limit, "limit");
        const scoreName = str(c.flags.score)?.trim() || undefined;
        const minMargin = nonNegativeNumber(c.flags["min-margin"], "min-margin");
        const similarity = thresholdFlag(c.flags.similarity, "similarity") ?? DEFAULT_PAIR_SIMILARITY;
        const dedupeMethod = dedupeMethodFlag(c.flags["dedupe-method"]) ?? DEFAULT_DEDUPE_METHOD;
        const split = str(c.flags.split) as Split | undefined;
        const tags = list(c.flags.tag);
        const outPath = str(c.flags.out) ? resolve(c.cwd, str(c.flags.out)!) : undefined;
        const dryRun = c.flags["dry-run"] === true;
        const note = str(c.flags.note);

        await autoIngest(ctx, readIngest(c));
        const scope = agentScope(agents, typed);
        const scoped = withRepo(scope.where, repo, c);
        const filter: SessionFilter = {};
        if (scope.agent) filter.agent = scope.agent;
        if (sinceWhen !== undefined) filter.since = sinceWhen.ms;
        if (!scopesSubagents(typed?.root)) filter.parentSessionId = null;
        if (!scopesRuns(typed?.root)) filter.excludeTrials = true;

        let found;
        try {
          found = await findSessions(ctx.index, scoped ?? {}, { filter, limit: MINE_SCAN_CAP });
        } catch (e) {
          throw queryCliError(e);
        }
        const sessions = found.sessions;
        const scoreMap = new Map<string, number>();
        if (scoreName !== undefined) {
          const allScores = await loadSessionScores(ctx.index, new Set(sessions.map((s) => s.id)), [{ name: scoreName, min: 0 }]);
          for (const [sid, map] of allScores) {
            const v = map.get(scoreName);
            if (v !== undefined) scoreMap.set(sid, v);
          }
        }
        const eventCache = new Map<string, AgentEvent[]>();
        const getEvents = async (sid: string): Promise<readonly AgentEvent[]> => {
          let evs = eventCache.get(sid);
          if (!evs) {
            evs = await ctx.index.listEvents(sid);
            eventCache.set(sid, evs);
          }
          return evs;
        };
        const redact = caseRedactor(ctx);

        const runPairs = (existing: Dataset | undefined) => {
          const pairOpts: Parameters<typeof minePreferencePairs>[0] = {
            sessions,
            getEvents,
            similarity,
            method: dedupeMethod,
            redact,
          };
          if (scoreName !== undefined) {
            pairOpts.scoreName = scoreName;
            pairOpts.scores = scoreMap;
          }
          if (minMargin !== undefined) pairOpts.minMargin = minMargin;
          if (split) pairOpts.split = split;
          if (tags.length) pairOpts.tags = tags;
          if (limit !== undefined) pairOpts.limit = limit;
          if (existing) pairOpts.existing = existing.cases;
          return minePreferencePairs(pairOpts);
        };

        if (dryRun) {
          const existing = await store.getDataset(id);
          const report = await runPairs(existing);
          if (out.json) {
            const doc: Record<string, unknown> = {
              outcome: "dry-run",
              dataset: { id, name },
              sessions: report.sessions,
              clusters: report.clusters,
              kept: report.kept,
              dropped: report.dropped,
              droppedBy: report.droppedBy,
              pairs: report.pairs,
            };
            if (outPath) doc.out = outPath;
            out.data(doc);
          } else {
            out.print(`Scanned ${plural(report.sessions, "session")} (${plural(report.clusters, "prompt cluster")}): ${plural(report.kept, "pair")} mined, ${report.dropped} dropped`);
            const detail = formatBreakdown(report.droppedBy);
            if (detail) out.note(`Dropped: ${detail}`);
            out.note("Dry run: nothing written");
          }
          return 0;
        }

        let lastReport: Awaited<ReturnType<typeof runPairs>> | undefined;
        let saved: { ds: Dataset; version: string; created: boolean } | undefined;
        let existingWhenEmpty: Dataset | undefined;
        for (let attempt = 1; ; attempt++) {
          const existing = await store.getDataset(id);
          const report = await runPairs(existing);
          lastReport = report;
          if (report.kept === 0) {
            existingWhenEmpty = existing;
            break;
          }
          let built: Dataset;
          try {
            built = existing ? addCases(existing, report.cases) : createDataset({ name, cases: report.cases });
          } catch (e) {
            if (e instanceof DatasetError) throw new UsageError(e.message, { reason: "invalid_case" });
            throw e;
          }
          const ds = assignSplits(built);
          try {
            const putOpts: { note?: string; parent: string | null } = { parent: existing?.version ?? null };
            if (note) putOpts.note = note;
            const put = await store.putDataset(ds, putOpts);
            saved = { ds, version: put.version, created: put.created };
            break;
          } catch (e) {
            if (!(e instanceof DatasetConflict)) throw e;
            if (attempt >= SAVE_ATTEMPTS) {
              throw new CliError(`${name} kept changing while saving (${SAVE_ATTEMPTS} tries). Run the command again`, { reason: "conflict" });
            }
            await delay(10 + Math.random() * 40 * attempt);
          }
        }

        const report = lastReport!;
        if (outPath && report.pairs.length > 0) {
          mkdirSync(dirname(outPath), { recursive: true });
          writeFileSync(outPath, pairsToJsonl(report.pairs), "utf8");
        }
        if (!saved) {
          const outcome = existingWhenEmpty ? "unchanged" : "empty";
          if (out.json) {
            const doc: Record<string, unknown> = {
              outcome,
              dataset: existingWhenEmpty ? summary(existingWhenEmpty) : null,
              sessions: report.sessions,
              clusters: report.clusters,
              kept: 0,
              dropped: report.dropped,
              droppedBy: report.droppedBy,
            };
            out.data(doc);
          } else {
            out.note(`Scanned ${plural(report.sessions, "session")}: 0 pairs mined, ${report.dropped} dropped`);
            const detail = formatBreakdown(report.droppedBy);
            if (detail) out.note(`Dropped: ${detail}`);
            if (existingWhenEmpty) out.ok(`${existingWhenEmpty.name} is unchanged`);
          }
          return 0;
        }
        if (out.json) {
          const doc: Record<string, unknown> = {
            outcome: saved.created ? "created" : "unchanged",
            dataset: { ...summary(saved.ds), version: saved.version },
            sessions: report.sessions,
            clusters: report.clusters,
            kept: report.kept,
            dropped: report.dropped,
            droppedBy: report.droppedBy,
          };
          if (outPath) doc.out = outPath;
          out.data(doc);
        } else {
          const detail = formatBreakdown(report.droppedBy);
          if (detail) out.note(`Dropped ${report.dropped} (${detail})`);
          out.ok(saved.created ? `${saved.ds.name}: ${plural(saved.ds.cases.length, "case")} (+${plural(report.kept, "pair")})` : `${saved.ds.name} is unchanged`);
          out.print(`${saved.ds.id}@${saved.version}`);
          if (outPath) out.note(`Wrote ${plural(report.pairs.length, "pair")} to ${outPath}`);
        }
        return 0;
      }
      case "stats": {
        const name = c.positionals[0]!;
        const id = safeSlug(name);
        const version = str(c.flags.version) ?? "latest";
        const nearThreshold = thresholdFlag(c.flags["near-threshold"], "near-threshold") ?? DEFAULT_NEAR_THRESHOLD;
        const dedupeMethod = dedupeMethodFlag(c.flags["dedupe-method"]);
        const ds = await store.getDataset(id, version);
        if (!ds) {
          throw new CliError(`Can't find dataset ${JSON.stringify(name)}${version !== "latest" ? `@${version}` : ""}`, {
            reason: "not_found",
            next: ["List datasets:", "coding.sh dataset list"],
          });
        }
        const statsOpts: Parameters<typeof computeDatasetStats>[1] = { nearThreshold };
        if (dedupeMethod) statsOpts.dedupeMethod = dedupeMethod;
        const stats = computeDatasetStats(ds, statsOpts);
        if (out.json) {
          out.data(stats);
          return 0;
        }
        const splitParts = [`train ${stats.splits.train}`, `dev ${stats.splits.dev}`, `test ${stats.splits.test}`];
        if (stats.splits.unassigned) splitParts.push(`unassigned ${stats.splits.unassigned}`);
        const rows: [string, string][] = [
          ["Dataset", `${stats.name} (${stats.id}@${stats.version})`],
          ["Cases", String(stats.total)],
          ["Splits", splitParts.join(", ")],
        ];
        if (stats.kinds) {
          rows.push(["Kinds", Object.entries(stats.kinds).map(([k, n]) => `${k} ${n}`).join(", ")]);
        }
        if (stats.difficulty) {
          rows.push(["Difficulty", Object.entries(stats.difficulty).map(([k, n]) => `${k} ${n}`).join(", ")]);
        }
        const tagEntries = Object.entries(stats.tags);
        if (tagEntries.length) {
          const shown = tagEntries.slice(0, 10).map(([k, n]) => `${k} (${n})`).join(", ");
          rows.push(["Tags", tagEntries.length > 10 ? `${shown}, +${tagEntries.length - 10} more` : shown]);
        }
        rows.push([
          "Input chars",
          stats.inputChars ? `min ${stats.inputChars.min}, median ${stats.inputChars.median}, max ${stats.inputChars.max}` : "-",
        ]);
        rows.push([
          "Near-dupes",
          `${plural(stats.nearDuplicates.pairs, "pair")} (threshold ${stats.nearDuplicates.threshold})`,
        ]);
        out.table(["METRIC", "VALUE"], rows);
        return 0;
      }
      case "filter": {
        const src = c.positionals[0]!;
        const dst = str(c.flags.out)!;
        const srcId = safeSlug(src);
        const dstId = safeSlug(dst);
        const version = str(c.flags.version) ?? "latest";
        const splits = list(c.flags.split) as Split[];
        const tags = list(c.flags.tag);
        const difficulties = list(c.flags.difficulty) as Difficulty[];
        const minChars = nonNegativeInt(c.flags["min-chars"], "min-chars");
        const maxChars = nonNegativeInt(c.flags["max-chars"], "max-chars");
        const dedupeNear = thresholdFlag(c.flags["dedupe-near"], "dedupe-near");
        const dedupeMethod = dedupeMethodFlag(c.flags["dedupe-method"]);
        const limit = positiveInt(c.flags.limit, "limit");
        const dryRun = c.flags["dry-run"] === true;
        const note = str(c.flags.note);

        const source = await store.getDataset(srcId, version);
        if (!source) {
          throw new CliError(`Can't find dataset ${JSON.stringify(src)}${version !== "latest" ? `@${version}` : ""}`, {
            reason: "not_found",
            next: ["List datasets:", "coding.sh dataset list"],
          });
        }

        const filterOpts: Parameters<typeof filterDatasetCases>[1] = {};
        if (splits.length) filterOpts.splits = splits;
        if (tags.length) filterOpts.tags = tags;
        if (difficulties.length) filterOpts.difficulties = difficulties;
        if (minChars !== undefined) filterOpts.minChars = minChars;
        if (maxChars !== undefined) filterOpts.maxChars = maxChars;
        if (dedupeNear !== undefined) filterOpts.dedupeNear = dedupeNear;
        if (dedupeMethod !== undefined) filterOpts.dedupeMethod = dedupeMethod;
        if (limit !== undefined) filterOpts.limit = limit;

        const report = filterDatasetCases(source.cases, filterOpts);
        const sourceInfo = { id: source.id, name: source.name, version: source.version };

        if (dryRun) {
          if (out.json) {
            out.data({
              outcome: "dry-run",
              source: sourceInfo,
              destination: { id: dstId, name: dst },
              total: report.total,
              kept: report.kept,
              dropped: report.dropped,
              droppedBy: report.droppedBy,
              duplicates: report.duplicates.length,
            });
          } else {
            out.print(`${source.name}: ${report.kept} of ${plural(report.total, "case")} kept, ${report.dropped} dropped`);
            const detail = formatBreakdown(report.droppedBy);
            if (detail) out.note(`Dropped: ${detail}`);
            out.note("Dry run: nothing written");
          }
          return 0;
        }

        if (report.kept === 0) {
          if (out.json) {
            out.data({
              outcome: "empty",
              source: sourceInfo,
              destination: { id: dstId, name: dst },
              dataset: null,
              total: report.total,
              kept: 0,
              dropped: report.dropped,
              droppedBy: report.droppedBy,
              duplicates: report.duplicates.length,
            });
          } else {
            out.note(`${source.name}: 0 of ${plural(report.total, "case")} kept, ${report.dropped} dropped`);
            const detail = formatBreakdown(report.droppedBy);
            if (detail) out.note(`Dropped: ${detail}`);
          }
          return 0;
        }

        const saved = await putWithRetry(store, dstId, note, async () => createDataset({ name: dst, cases: report.cases, dedupe: false }));
        if (out.json) {
          out.data({
            outcome: saved.created ? "created" : "unchanged",
            source: sourceInfo,
            dataset: { ...summary(saved.ds), version: saved.version },
            total: report.total,
            kept: report.kept,
            dropped: report.dropped,
            droppedBy: report.droppedBy,
            duplicates: report.duplicates.length,
          });
        } else {
          const detail = formatBreakdown(report.droppedBy);
          if (detail) out.note(`Dropped ${report.dropped} (${detail})`);
          out.ok(saved.created ? `${saved.ds.name}: ${plural(saved.ds.cases.length, "case")} from ${source.name}` : `${saved.ds.name} is unchanged`);
          out.print(`${saved.ds.id}@${saved.version}`);
        }
        return 0;
      }
    }
    throw new UsageError(`Unknown dataset command ${c.action}`);
  }, { create: createStore });
}
