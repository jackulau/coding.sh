// Eval, experiment, and benchmark trial classification.
//
// Trial runners set CODING_SH_TRIAL alongside CODING_SH_RUN_ID, which ingest
// carries onto events and sessions fold as the `run:trial` tag (not a failure).
// Legacy trials stored before CODING_SH_TRIAL are still recognized by their
// run_id matching a stored run or experiment, or the `bench_` contender prefix.
// User fan-outs that set CODING_SH_RUN_ID without CODING_SH_TRIAL are not trials.
import type { Session } from "../schema/index.ts";
import type { IndexStore } from "./types.ts";

/** Session tag emitted when an event carries `payload.trial === true` (CODING_SH_TRIAL). */
export const RUN_TRIAL_FLAG = "run:trial";

/** Max length (in UTF-16 code units) kept for `CODING_SH_SCOPE`. */
export const MAX_SCOPE_LEN = 128;

/**
 * True when `CODING_SH_TRIAL` marks this process as an eval, experiment, or bench trial.
 * Rejects unset, blank/whitespace, `"0"`, and `"false"` (case-insensitive).
 */
export function isTrialEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CODING_SH_TRIAL?.trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  return lower !== "0" && lower !== "false";
}

/** Trims `CODING_SH_SCOPE` and caps it at `MAX_SCOPE_LEN`; returns `undefined` when unset or blank. */
export function normalizeScopeEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.CODING_SH_SCOPE?.trim();
  if (!raw) return undefined;
  if (raw.length <= MAX_SCOPE_LEN) return raw;
  let end = MAX_SCOPE_LEN;
  // Avoid splitting a UTF-16 surrogate pair at the cap.
  const last = raw.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return raw.slice(0, end);
}

/** Stored run and experiment ids, used to classify legacy trials in memory. */
export interface TrialSets {
  runIds: { has(id: string): boolean };
  expIds: { has(id: string): boolean };
}

/** True when `runId` uses the bench contender prefix (`bench_<id>:<case>:<trial>`). */
export const isBenchRunId = (runId: string | undefined): boolean => runId !== undefined && runId.startsWith("bench_");

/**
 * True when `s` is an eval, experiment, or bench trial:
 * - carries the `run:trial` tag, OR
 * - its `runId` uses the `bench_` prefix, OR
 * - its `runId` is in `sets.runIds` or `sets.expIds` (legacy trials).
 */
export function isTrialSession(s: { flags?: readonly string[]; runId?: string }, sets?: TrialSets): boolean {
  if (s.flags?.includes(RUN_TRIAL_FLAG)) return true;
  if (!s.runId) return false;
  if (isBenchRunId(s.runId)) return true;
  if (sets && (sets.runIds.has(s.runId) || sets.expIds.has(s.runId))) return true;
  return false;
}

/** Load stored run and experiment ids from `index` for legacy trial detection. */
export async function loadTrialSets(index: Partial<Pick<IndexStore, "listRuns" | "listExperiments">>): Promise<TrialSets> {
  const [runs, exps] = await Promise.all([
    index.listRuns ? index.listRuns() : Promise.resolve([]),
    index.listExperiments ? index.listExperiments() : Promise.resolve([]),
  ]);
  return {
    runIds: new Set(runs.map((r) => r.id)),
    expIds: new Set(exps.map((e) => e.id)),
  };
}

/** SQLite boolean expression for whether a row in `sessions` (optional alias prefix `p`, e.g. `"s."`) is a trial. Never NULL. */
export function sqliteTrialSql(p = ""): string {
  const flags = `${p || "sessions."}flags`;
  return `(EXISTS (SELECT 1 FROM json_each(${flags}) WHERE value = '${RUN_TRIAL_FLAG}') OR (${p}run_id IS NOT NULL AND (${p}run_id IN (SELECT id FROM runs) OR ${p}run_id IN (SELECT id FROM experiments) OR ${p}run_id GLOB 'bench_*')))`;
}
