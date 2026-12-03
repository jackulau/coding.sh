// Ingest: spool → adapter.normalize → redact → index + blobs → sinks.
//
// Cursors are byte offsets into spool files, keyed by the file's relative path
// for the local index and by `sink:<name>:<path>` for each sink. A cursor only
// moves after the data before it is durably written (events *and* the session
// rows derived from them), so a crash at any point means re-reading some lines,
// which is harmless: event ids are deterministic and putEvents is idempotent.
//
// Sinks replay from their own cursors by re-normalizing spool lines, so an
// offline remote never blocks local capture and catches up when it returns.
// A sink gets each event once while no run crashes or stalls and no send
// fails: a line new to the index leaves out the events the index already had,
// which the line or import that stored them sends. After a fault, the lines
// the faulty run may have stored and not sent go out with every event, so a
// sink can get one of their events again (the comment above insertedIds in
// ingestLocked lists the cases).
//
// Transcript import (backfill) sends to the sinks too: the events it stores,
// in batches of the sink's size, with the rows of their sessions as they are
// once the import has folded them (see "backfill → sinks" below).
//
// One ingest at a time: a lockfile in the spool dir (core/lock.ts, with stale
// detection). The holder checks it still owns the lock before every cursor
// write and sink send, and stops with LockLostError otherwise. That keeps two
// processes from reading the same range unless one stalls past the stale
// limit (core/lock.ts names the windows); then both can send it to a sink, and
// the index still keeps one copy of each event: event ids are deterministic
// and puts are idempotent.
//
// No lost wakeups: the hook touches `spool/.ingest.pending` after appending an
// end event and before looking at the lock (spool/kick.ts). The holder clears
// the marker before each pass and, after releasing, runs another pass when it
// is back, up to MAX_PASSES. When the last pass ends with the marker back, it
// calls onPassesExhausted, where core/context.ts starts a background ingest,
// so a session that ended mid-ingest is not left waiting for an unrelated
// trigger. A run stopped by its deadline or signal leaves the marker for
// whoever ingests next.
//
// Order: spool files are read oldest first (listSpoolFiles), and cursors move
// at run-level checkpoints, so a tool.end read before its tool.start (another
// hook process, another file) still gets its duration filled in.
//
// Enrichment applied to every event, whatever the adapter:
// - `source` defaults to the capture path ("hook", "wrapper", "transcript").
// - tool.end without durationMs gets end.ts − start.ts from the tool.start
//   with the same toolUseId (this run, or already in the index).
// - A child session named only by a parent's subagent.* childSessionId is
//   linked even when the child arrives in a later run (the link is kept in
//   the index kv when the store has one).
// - Backfilled (transcript) copies of prompts/replies that a live capture
//   path already recorded for the same session are dropped: live wins. A live
//   prompt a backfill already stored is kept out of the local index. A
//   session.start, session.end or compaction the other path already stored
//   for the session is dropped too (./message-copies.ts).
// - Model calls with tokens but no cost get a list-price costUsd (built-in
//   prices with `[prices]` overrides, ./pricing.ts), as serve does.
// - Adapters keep the raw source payload as blobs[0] on the FIRST event each
//   spool line produces (not on every event), so one payload is stored once.
// - A session with a cwd inside a git work tree but no repo state (hooks and
//   transcripts do no git work) gets a HEAD-only start state (./repo-state.ts).
// - A live end-of-turn/session event ingested soon after it happened (the hook
//   kicks an ingest on Stop/SessionEnd) gets a working-tree snapshot as the
//   session's endSnapshot, so `eval new` has a reference patch.
//
// Backfill keeps a per-file cursor (size, mtime, since) for adapters that
// report their source files, skips files unchanged since the last run, and
// recomputes only sessions that received new events.
//
// A fold that throws (a coding.sh bug on some stored events) never stops an
// ingest or a backfill: the session gets a row with what its events say
// directly, tagged fold:error with Session.stats.foldError, and the error is
// reported. Before, one such session ended the run there, and every session
// after it kept its events with no row (RT-11). `repair` (`coding.sh ingest`)
// folds sessions that have events but no row, and fold:error rows, again.
import type { AgentEvent, RepoState, Session } from "../schema/index.ts";
import { isEventKind } from "../schema/index.ts";
import type { Adapter, BackfillFile, BlobStore, Config, IndexStore, NormalizeContext, OpenSession, Sink, SinkAck, SpoolLine } from "./types.ts";
import { resolveRepoConfig, isExcluded } from "./config.ts";
import { acquireLock, LockBusyError, wakeMarker, type Lock, type LockOptions } from "./lock.ts";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { deserialize, serialize } from "node:v8";
import { dirname, join } from "node:path";
import { sha256Hex } from "./ids.ts";
import { dateMs } from "./dates.ts";
import { hash } from "node:crypto";
import { paths } from "./paths.ts";
import { createRedactor, noteBlobHits, redactBlobValue, redactEventCounted, redactionTally, sessionToMetadata, toMetadata, type RedactionTally, type Redactor } from "./redact.ts";
import { buildSession, byTime, FLAGS, foldSession, foldStamp, isBackfillEvent, isFoldState, isRealPrompt, isVerifyToolStart, sessionOf, sessionState, type SessionState } from "./sessions.ts";
import { carryLiveMarks, copyFilter, hasLiveMarks } from "./message-copies.ts";
import { priceEvent, pricesFor } from "./pricing.ts";
import { listSpoolFiles, readSpoolFile, resolveRawFile, spoolFileDay, type SpoolFile } from "./spool-read.ts";
import { scrubRawFile, scrubSpoolFile } from "./spool-scrub.ts";
import { repoResolver, type RepoResolver } from "./repo-state.ts";
import { addDeferred, canDefer, readDeferred, settleDeferred } from "./ingest-deferred.ts";
import { recordLastIngest } from "./ingest-health.ts";
import { version } from "../cli/meta.ts";
import { snapshot } from "./snapshot.ts";
import { isWrapperLine } from "../adapters/more/wrapper.ts";
import { rememberTraceSessions } from "../adapters/_shared/traceparent.ts";
import { InsertedEvents, traceKvKey } from "../otel/ingest-shared.ts";
import { linkSpawned } from "../spool/spawned.ts";
import { readDisabledSessions } from "../spool/write.ts";
import { withSpoolRedactions } from "../spool/redact.ts";
import { matchSpawnedParent, openAt } from "../spool/spawned-match.ts";

export const PUT_BATCH = 500;
/** Backfill file cursors set per transaction (three rows each). */
const CURSOR_BATCH = 2000;
/**
 * Events per checkpoint (one transaction: events, folded sessions, cursors; one pack commit and its fsync).
 * Each commit rewrites the index's hot pages and flushes a search segment, so a bulk drain commits in
 * large windows; a crash redoes at most one. With sinks the window stays small: it is also what they
 * are sent in, and kept in memory until then.
 */
export const DEFAULT_CHECKPOINT_EVENTS = 20_000;
const SINK_CHECKPOINT_EVENTS = 5000;
/** A run that stored more events than this folds the store's write-ahead log back in before it returns. */
export const BULK_WRITE_EVENTS = 10_000;
const DEFAULT_SINK_BATCH = 500;
/** Backoff for a sink that failed without saying when to retry (e.g. 401). */
const PERMANENT_FAILURE_BACKOFF_MS = 10 * 60_000;
const MAX_ERRORS = 500;
/**
 * An end-of-turn/session event older than this when ingested gets no end
 * snapshot: the working tree has likely moved on since, and a later state
 * would be recorded as the agent's work.
 */
export const END_SNAPSHOT_MAX_AGE_MS = 10 * 60_000;
/** Passes one ingest() call runs at most while the wake-up marker keeps coming back. */
const MAX_PASSES = 3;

export const sinkCursorKey = (sink: string, source: string): string => `sink:${sink}:${source}`;
export const sinkRetryKey = (sink: string): string => `sink:${sink}#retryAt`;
/** A spool file's two in-flight keys, kept on a store without transactions: how far the last run to store its lines had read (see insertedIds in ingestLocked). */
export const spoolInFlightKeys = (source: string): [string, string] => [`inflight:a:${source}`, `inflight:b:${source}`];

export interface IngestOptions {
  config: Config;
  index: IndexStore;
  blobs: BlobStore;
  sinks?: Sink[];
  adapters: Map<string, Adapter>;
  env?: NodeJS.ProcessEnv;
  /** Spool directory (default paths(env).spool). */
  spoolDir?: string;
  /** Events buffered before a checkpoint (session recompute + cursor advance). */
  checkpointEvents?: number;
  now?: () => number;
  /** Cross-process lock (default: `<spoolDir>/.ingest.lock`, wait 30 s). false = no lock. */
  lock?: false | (LockOptions & { path?: string });
  /**
   * Stop at the next checkpoint once Date.now() passes this (ms epoch) and at least one
   * file has been read (so every run makes progress). Cursors cover exactly what was stored, so the next ingest resumes there; `pendingFiles` says how
   * many spool files still hold unread lines. Reads use it to answer from what is indexed.
   */
  deadline?: number;
  /** Like `deadline`, on abort: stop at the next checkpoint (`coding.sh ui` shutting down its ingest worker). */
  signal?: AbortSignal;
  /** Called with the number of spool files still holding unread lines: once listed, then after each checkpoint. */
  onProgress?: (p: { filesPending: number }) => void;
  /** Also fold sessions that have events but no row, and rows tagged fold:error (repairSessions), under the lock. */
  repair?: boolean;
  /**
   * Called when the last pass ends with the wake-up marker back: a hook touched it during that pass
   * and, seeing the lock held, started no ingest. core/context.ts starts a background ingest here.
   */
  onPassesExhausted?: () => void;
}

export interface IngestError {
  source?: string;
  offset?: number;
  sink?: string;
  message: string;
}

export interface SinkReport {
  name: string;
  /** Events acknowledged by the sink in this run. */
  sent: number;
  ok: boolean;
  error?: string;
  /** Set when the sink is backing off and was skipped (ms epoch). */
  retryAt?: number;
}

export interface IngestResult {
  /** Spool lines newly consumed by the local index. */
  lines: number;
  /** Events newly inserted (0 on a re-run). */
  events: number;
  /** Sessions recomputed and upserted. */
  sessions: number;
  /** Lines skipped because their cwd matched capture.exclude or their session was paused (CODING_SH_DISABLE). */
  excluded: number;
  errors: IngestError[];
  sinks: SinkReport[];
  /** Spool files left with unread lines because `deadline` passed or `signal` aborted (0 otherwise). */
  pendingFiles: number;
  /** With `repair`: sessions that had events but no row, or a fold:error row, folded again. Unset when there were none. */
  repaired?: number;
  /** The blob store write that stopped this ingest (StoreWriteError): the lines from there on wait for the next run. Unset otherwise. */
  storeWriteFailed?: string;
  /** Sessions whose git work (end snapshot, start repo state) this run left for an ingest without a deadline. Unset when none. */
  deferred?: number;
}

interface LineEvents {
  offset: number;
  nextOffset: number;
  events: AgentEvent[];
  /** The line was read for the index too (not only to catch a sink up): its events were put in this run. */
  stored?: boolean;
  /** Every event of a stored line whose copy check left some out of `events`: a suspect line sends those the index holds. */
  all?: AgentEvent[];
}

export interface CaptureProfile {
  config: Config;
  redactor: Redactor;
}

/** Per-cwd capture settings (repo overrides), cached for one run. A bad repo config falls back to the user one. */
export function profileCache(config: Config, env: NodeJS.ProcessEnv, error: (e: IngestError) => void): (cwd: string | undefined) => CaptureProfile {
  const profiles = new Map<string, CaptureProfile>();
  return (cwd) => {
    const key = cwd ?? "";
    let p = profiles.get(key);
    if (!p) {
      let cfg = config;
      if (cwd) {
        try {
          cfg = resolveRepoConfig(config, cwd, env);
        } catch (err) {
          error({ message: `ignoring repo config for ${cwd}: ${(err as Error).message}` });
        }
      }
      p = { config: cfg, redactor: createRedactor({ redact: cfg.capture.redact, patterns: cfg.capture.redactPatterns, env }) };
      profiles.set(key, p);
    }
    return p;
  };
}

/**
 * Adapter.parseVersion for a session's agent (default 1). A name with no
 * adapter of its own is a `coding.sh run --agent <name>` wrapper session.
 */
export function parseVersionFor(adapters: ReadonlyMap<string, Adapter>, agent: string): number | undefined {
  const a = adapters.get(agent) ?? adapters.get("wrapper");
  return a ? (a.parseVersion ?? 1) : undefined;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function validEvent(e: AgentEvent): string | undefined {
  if (!e || typeof e !== "object") return "adapter returned a non-object event";
  if (typeof e.id !== "string" || !e.id) return "event has no id";
  if (typeof e.sessionId !== "string" || !e.sessionId) return `event ${e.id} has no sessionId`;
  if (typeof e.kind !== "string" || !isEventKind(e.kind)) return `event ${e.id} has unknown kind ${JSON.stringify(e.kind)}`;
  if (typeof e.ts !== "number" || !Number.isFinite(e.ts)) return `event ${e.id} has no numeric ts`;
  if (dateMs(e.ts) === undefined) return `event ${e.id} has a ts out of the Date range`;
  if (typeof e.payload !== "object" || e.payload === null) return `event ${e.id} has no payload object`;
  return undefined;
}

export { BACKFILL_SOURCES } from "./sessions.ts";
const isBackfill = isBackfillEvent;

/** Cursor holding the foldStamp() every stored session was last folded with (core/reparse.ts refolds the rest). */
export const REFOLD_CURSOR = "reparse:fold";

/** A store with no sessions yet has nothing to refold: marks it current before its first session lands. */
async function markFreshStore(index: IndexStore): Promise<void> {
  if ((await index.getCursor(REFOLD_CURSOR)) === foldStamp()) return;
  if (!(await index.listSessions({ limit: 1 })).length) await index.setCursor(REFOLD_CURSOR, foldStamp());
}

/** kv key holding a pending parent link for a child session. */
export const childLinkKey = (childId: string): string => `child-link:${childId}`;
/** kv key holding the ids (a JSON array) of sessions whose hook named this session as their parent when that link did not hold (childLinker). */
export const childWaitKey = (parentId: string): string => `child-wait:${parentId}`;
/** Most children kept waiting on one named parent: a shell with a stale id can start any number. */
const MAX_WAITING = 50;

/**
 * Reads the spool into the index. One that reads every file it lists, with no store write failing,
 * records when it finished (core/ingest-health.ts), even when it found nothing new.
 */
export async function ingest(opts: IngestOptions): Promise<IngestResult> {
  const r = await ingestSpool(opts);
  if (!r.pendingFiles && r.storeWriteFailed === undefined) recordLastIngest(paths(opts.env ?? process.env).root, version());
  return r;
}

async function ingestSpool(opts: IngestOptions): Promise<IngestResult> {
  const env = opts.env ?? process.env;
  const spoolDir = opts.spoolDir ?? paths(env).spool;
  // No spool dir = nothing to read; don't create one just to lock it.
  if (opts.lock === false || !existsSync(spoolDir)) return ingestLocked(opts, env, spoolDir, () => {});
  const lo = opts.lock ?? {};
  const lockPath = lo.path ?? join(spoolDir, ".ingest.lock");
  const marker = wakeMarker(lockPath);
  let total: IngestResult | undefined;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    let lock: Lock;
    try {
      lock = await acquireLock(lockPath, pass === 0 ? lo : { ...lo, waitMs: 0 });
    } catch (e) {
      // Another ingest took over after our release: it clears and handles the marker.
      if (total && e instanceof LockBusyError) break;
      throw e;
    }
    try {
      // Cleared before listing files: a hook appends, then touches the marker,
      // so a file this pass misses always leaves the marker set.
      rmSync(marker, { force: true });
      // Repair once: a later pass only drains what hooks appended meanwhile.
      const r = await ingestLocked(pass === 0 ? opts : { ...opts, repair: false }, env, spoolDir, () => lock.assertHeld());
      total = total ? mergeResults(total, r) : r;
    } finally {
      lock.release();
    }
    // Out of time, or stopped: the marker stays for whoever ingests next.
    if (total.pendingFiles || opts.signal?.aborted) break;
    // Checked after release: a hook that saw the lock held touched the marker before it looked.
    if (!existsSync(marker)) break;
    // The last pass, and the marker is back: hand it to a new ingest rather than run more passes here.
    if (pass === MAX_PASSES - 1) opts.onPassesExhausted?.();
  }
  return total!;
}

/** Spool files whose local cursor is short of their end: what an ingest has yet to read (without taking the lock). */
export async function spoolBacklog(index: IndexStore, spoolDir: string): Promise<number> {
  let n = 0;
  for (const f of await listSpoolFiles(spoolDir)) if ((await index.getCursor(f.source)) < f.size) n++;
  return n;
}

function mergeResults(a: IngestResult, b: IngestResult): IngestResult {
  const sinks = a.sinks.map((s) => ({ ...s }));
  for (const s of b.sinks) {
    const prev = sinks.find((x) => x.name === s.name);
    if (!prev) {
      sinks.push({ ...s });
      continue;
    }
    prev.sent += s.sent;
    prev.ok &&= s.ok;
    if (s.error !== undefined) prev.error = s.error;
    if (s.retryAt !== undefined) prev.retryAt = s.retryAt;
  }
  const merged: IngestResult = {
    lines: a.lines + b.lines,
    events: a.events + b.events,
    sessions: a.sessions + b.sessions,
    excluded: a.excluded + b.excluded,
    errors: [...a.errors, ...b.errors].slice(0, MAX_ERRORS + 1),
    sinks,
    pendingFiles: b.pendingFiles,
  };
  if (a.repaired || b.repaired) merged.repaired = (a.repaired ?? 0) + (b.repaired ?? 0);
  if (a.deferred || b.deferred) merged.deferred = (a.deferred ?? 0) + (b.deferred ?? 0);
  const failed = b.storeWriteFailed ?? a.storeWriteFailed;
  if (failed !== undefined) merged.storeWriteFailed = failed;
  return merged;
}

/** `fence` throws when this run no longer owns the ingest lock; called before every cursor write and sink send. */
async function ingestLocked(opts: IngestOptions, env: NodeJS.ProcessEnv, spoolDir: string, fence: () => void): Promise<IngestResult> {
  const { config, index, blobs, adapters } = opts;
  const now = opts.now ?? Date.now;
  const checkpointEvents = opts.checkpointEvents ?? (opts.sinks?.length ? SINK_CHECKPOINT_EVENTS : DEFAULT_CHECKPOINT_EVENTS);
  const result: IngestResult = { lines: 0, events: 0, sessions: 0, excluded: 0, errors: [], sinks: [], pendingFiles: 0 };
  await markFreshStore(index);
  let droppedErrors = 0;
  const error = (e: IngestError) => {
    if (result.errors.length < MAX_ERRORS) result.errors.push(e);
    else droppedErrors++;
  };

  const profileFor = profileCache(config, env, error);
  // Fail fast on a bad user config (e.g. invalid redact pattern) before touching anything.
  profileFor(undefined);

  // Blob puts write behind; checkpoint() flushes them before any row that references them.
  const blobBatch = blobs.batch?.();
  const blobStore = blobBatch ?? blobs;

  // Sinks currently allowed to send (not backing off).
  const sinkStates = await sinkStatesFor(index, opts.sinks ?? [], now);
  const touchedAll = new Set<string>();

  const durations = toolDurationFiller(index);

  const linker = childLinker(index);
  // Lines whose inline payload redaction already went over and found nothing in, with the
  // redactor it ran under: scrubSpoolFile would leave them as they are.
  const rawClean = new WeakMap<SpoolLine, Redactor>();
  /** Spool files read from their start to this offset in this run, with no line scrubSpoolFile would rewrite (scrubPastDays). */
  const scrubFree = new Map<string, number>();
  const normalize = spoolNormalizer({ adapters, blobs: blobStore, env, profileFor, error, excluded: () => result.excluded++, spawned: (child, link) => linker.offer(child, link), rawClean: (line, redactor) => rawClean.set(line, redactor) });
  // Sessions a hook call saw with CODING_SH_DISABLE set: none of their events are stored.
  const paused = readDisabledSessions(spoolDir);
  const unpaused = (events: AgentEvent[]): AgentEvent[] => {
    if (!paused.size || !events.some((e) => paused.has(e.sessionId))) return events;
    const kept = events.filter((e) => !paused.has(e.sessionId));
    if (!kept.length) result.excluded++;
    return kept;
  };
  // Git work a budgeted or stopped run leaves for a later ingest (ingest-deferred.ts). Only
  // with a store that can keep it; without one the work runs here, as it always did.
  const budgeted = opts.deadline !== undefined;
  const deferring = canDefer(index);
  const gitLate = () => deferring && (!!opts.signal?.aborted || (opts.deadline !== undefined && Date.now() >= opts.deadline));
  /** Sessions folded without their start repo state (gitLate), not yet recorded as deferred. */
  const repoSkipped = new Set<string>();
  const deferredIds = new Set<string>();
  const repo = repoResolver({ stop: gitLate, skipped: (id) => repoSkipped.add(id) });
  const deferRepos = async () => {
    if (!repoSkipped.size) return;
    if (await addDeferred(index, { repos: repoSkipped })) for (const id of repoSkipped) deferredIds.add(id);
    repoSkipped.clear();
  };
  const versionFor = (agent: string) => parseVersionFor(adapters, agent);
  // Latest live end-of-turn/session ts per session, from lines new in this run.
  const freshEnds = new Map<string, number>();
  const deferSnapshots = async () => {
    if (!freshEnds.size) return;
    if (await addDeferred(index, { snapshots: freshEnds })) for (const id of freshEnds.keys()) deferredIds.add(id);
    freshEnds.clear();
  };
  // Work an earlier run deferred: a run without a deadline does it (snapshots with its first checkpoint, repos after its files).
  const due = budgeted ? undefined : await readDeferred(index).catch(() => undefined);
  const dueSnapshots = new Map<string, number>(Object.entries(due?.snapshots ?? {}));
  for (const [id, ts] of dueSnapshots) freshEnds.set(id, ts);
  /** Snapshots taken in one snapshotEnded call, per repo: sessions that ended in one repo get its tree as it is now, taken once. */
  let snapsByRoot = new Map<string, Promise<RepoState | undefined>>();
  const endSnapshot = async (s: Session) => {
    const endTs = freshEnds.get(s.id);
    if (endTs === undefined) return;
    freshEnds.delete(s.id);
    const root = s.repo?.root;
    // Skip eval trials (the runner snapshots and diffs its own worktree) and fan-outs sharing a run id
    // (avoids .git/index.lock contention when many concurrent fan-out agents end together).
    if (!root || s.runId || s.flags.includes(FLAGS.runTrial) || now() - endTs > END_SNAPSHOT_MAX_AGE_MS) return;
    const snap = profileFor(s.cwd).config.snapshot;
    if (!snap.enabled) return;
    const key = `${root}\0${snap.maxFiles}\0${snap.timeoutMs}`;
    let taken = snapsByRoot.get(key);
    if (!taken) {
      taken = snapshot(root, { env, maxFiles: snap.maxFiles, timeoutMs: snap.timeoutMs, message: `coding.sh end ${s.id}` }).catch((err: unknown) => {
        // Reported once per repo: the other sessions that ended there fail the same way.
        error({ message: `end snapshot of ${root} for session ${s.id} failed: ${err instanceof Error ? err.message : String(err)}` });
        return undefined;
      });
      snapsByRoot.set(key, taken);
    }
    const state = await taken;
    if (state?.snapshot && state.root === root) s.endSnapshot = state.snapshot;
  };
  const onFoldError = (f: FoldFailure) => error({ message: foldFailureMessage(f) });
  const recompute = (ids: Iterable<string>) => recomputeSessions(index, ids, { linker, repo, versionFor, onFoldError }, (id) => touchedAll.add(id));
  // After the checkpoint commits: git can take seconds, too long to hold the index's write lock.
  // A budgeted run deferred them already, at its checkpoint; a run stopped part way defers the rest.
  const snapshotEnded = async () => {
    if (!freshEnds.size) return;
    snapsByRoot = new Map();
    const handled: [string, number][] = [];
    for (const id of [...freshEnds.keys()]) {
      if (gitLate()) break;
      const dueTs = dueSnapshots.get(id);
      if (dueTs !== undefined) {
        handled.push([id, dueTs]);
        dueSnapshots.delete(id);
      }
      const s = await index.getSession(id);
      if (!s) {
        freshEnds.delete(id);
        continue;
      }
      const before = s.endSnapshot;
      await endSnapshot(s);
      if (s.endSnapshot === before) continue;
      // Git took a while: the snapshot goes on the row as it is now, which another process may have written meanwhile (storeEnrichment).
      const snap = s.endSnapshot;
      await inTransaction(index, async () => {
        const row = await index.getSession(id);
        if (row) await index.upsertSession({ ...row, endSnapshot: snap });
      });
    }
    if (freshEnds.size && gitLate()) await deferSnapshots();
    if (handled.length) await settleDeferred(index, { snapshots: handled });
  };
  const atomically = <T>(fn: () => Promise<T>): Promise<T> => inTransaction(index, fn);

  // One event can come in two or three lines: Claude Code hands a helper's events over twice (the
  // parent's Agent-tool PostToolUse and the helper's own SubagentStop), and hooks in two settings
  // files spool one firing twice (firingKey gives both copies the same ids). A transcript import
  // can store and send an event before its line is read, under the same id or, for the kinds
  // message-copies.ts matches, an id of its own. An id goes out to a sink at most once per pass
  // (one ingestLocked call), a line new to the index leaves out the events its put found stored
  // (repeats), and a live copy of what an import stored before this pass first read the session's
  // copies goes to neither the index nor a sink. The line or import that stored them sent them,
  // lies below the sink cursor, or is sent when the sink catches up. Each side reads a session's
  // copies once, at its first lookup in the pass or the import, and an import does not take this
  // lock: an import running beside this run can leave both copies in the index and the sinks, on
  // any store.
  //
  // Except on suspect lines, the ones a crash or a stall may have stored and not sent. They send
  // each of their events the index holds, also a live copy that the copy check now leaves out
  // because an import stored its own copy after the crashed or stalled run stored the line's (the
  // index holds the line's own copy, not only the import's under the same id):
  // - A store without transactions makes its writes one at a time, so a run can crash between its
  //   puts and its cursor writes. Before the puts, each file's two in-flight keys are set, after a
  //   fence each, to how far this run read, and never below the larger one a run before it left.
  //   A later run takes the lines from the local cursor up to the larger key as suspect. Two keys,
  //   because a process that stalled past the stale limit carries on after another process took the
  //   lock over until its next fence: it makes the write after the last fence it passed, and the
  //   unfenced puts that follow that write. That write can lower a key: if it is key A, the fence
  //   before key B fails and the stalled process puts nothing; if it is key B, its key A was written
  //   before the takeover.
  // - A store with transactions commits the puts and the cursors together, but a holder that
  //   stalled can commit after the takeover and then not send. So the checkpoint reads each file's
  //   cursor again in its transaction: the lines below a cursor that moved past where this run
  //   started are suspect, and the cursor is set to the larger of the two, so that a later
  //   checkpoint or run still finds them.
  //
  // So a sink can get an event twice only when a run crashes, a holder stalls, a send fails, a sink
  // starts from lines below the local cursor, an older build's gc ran, or a transcript import runs
  // beside this run:
  // - a suspect line carries an event another line or an import sent;
  // - a run crashes between a send and its sink-cursor write, and the next run sends those lines;
  // - a holder that stalled past the stale limit sends lines that the process which took the lock
  //   over sends too, or its late sink-cursor write moves the cursor back over lines that process
  //   sent;
  // - a sink catches up after a failed send or after a run died between its cursor writes and its
  //   sends (the raw scrub, the end snapshots), or a sink new to the file (added later, or renamed)
  //   reads it from the start, from lines that carry an event another line sent, or a live copy of
  //   an event an import sent (lines below the local cursor send every event);
  // - an import running beside this run stores its copy of a live event after this pass read the
  //   session's copies, or this run stores its copy after the import read them (above);
  // - an older build's gc left a deleted file's in-flight keys, and a new file at the same path
  //   grows as long as the larger key: its lines below that key are suspect;
  // - InsertedEvents reads the stored ids of a store with no putEventsReturningIds before the put,
  //   and an import, which holds the sink lock and not this one, stores an event in between: the
  //   put counts it as new, so both send it.
  // On a store without transactions, a run of an older build that crashes between its puts and
  // its cursor writes leaves no in-flight keys, and a sink misses the events of those lines.
  const insertedIds = new InsertedEvents();
  const sentIds = new Map<Sink, Set<string>>();
  let repeats = new Set<string>();
  const sendToSink = async (sink: Sink, file: SpoolFile, window: LineEvents[], readPos: number, suspect: number) => {
    const state = sinkStates.get(sink)!;
    if (state.failed) return;
    const key = sinkCursorKey(sink.name, file.source);
    const from = await index.getCursor(key);
    let seen = sentIds.get(sink);
    if (!seen) sentIds.set(sink, (seen = new Set()));
    // A suspect line also sends the live copies its copy check left out when the index holds the
    // line's own copy: an import stored its own copy after a run that crashed or stalled stored the
    // line's. A transcript row under the line's id is the import's copy, which the import sent.
    const held = new Map<string, Promise<Set<string>>>();
    const isHeld = async (e: AgentEvent) => {
      const k = `${e.sessionId}\u0000${e.kind}`;
      let ids = held.get(k);
      if (!ids) held.set(k, (ids = index.listEvents(e.sessionId, { kinds: [e.kind] }).then((es) => new Set(es.flatMap((s) => (isBackfill(s) ? [] : [s.id]))))));
      return (await ids).has(e.id);
    };
    const pick = async (l: LineEvents): Promise<AgentEvent[]> => {
      if (!l.all || !l.stored || l.offset >= suspect) return l.events;
      const kept = new Set(l.events);
      const out: AgentEvent[] = [];
      for (const e of l.all) if (kept.has(e) || (await isHeld(e))) out.push(e);
      return out;
    };
    const once = (l: LineEvents, events: AgentEvent[]): AgentEvent[] => events.filter((e) => !(l.stored && l.offset >= suspect && repeats.has(e.id)) && !seen.has(e.id) && !!seen.add(e.id));
    const lines: LineEvents[] = [];
    for (const l of window) if (l.offset >= from) lines.push({ ...l, events: once(l, await pick(l)) });
    const size = sinkBatchSize(config, sink);
    let i = 0;
    while (i < lines.length) {
      const batch: AgentEvent[] = [];
      let end = i;
      // Never split a line's events across batches: the cursor is per line.
      while (end < lines.length && (batch.length === 0 || batch.length + lines[end]!.events.length <= size)) {
        batch.push(...lines[end]!.events);
        end++;
      }
      if (batch.length) {
        const sessions = await sessionsFor(index, batch);
        const meta = sink.mode === "metadata";
        const sent = await sinkSend(index, sink, state, () => sink.write(meta ? batch.map(toMetadata) : batch, meta ? sessions.map(sessionToMetadata) : sessions, blobStore), { now, fence, error: (message) => error({ sink: sink.name, source: file.source, message }) });
        if (!sent) return;
        state.sent += batch.length;
      }
      fence();
      await index.setCursor(key, lines[end - 1]!.nextOffset);
      i = end;
    }
    // Covers trailing lines with no events (blank, invalid, excluded).
    if (readPos > from) {
      fence();
      await index.setCursor(key, readPos);
    }
  };

  // Files read since the last checkpoint. Events are buffered across files and
  // cursors move together at run-level checkpoints (flush → recompute → cursors
  // → sinks), so a tool.end read before its tool.start in a later file is
  // still filled in before either is stored or sent.
  interface FileRun {
    file: SpoolFile;
    local: number;
    /** The lines from the local cursor read at the file's turn up to here are suspect: they send even the events the put finds stored (see insertedIds). */
    suspect: number;
    readPos: number;
    active: Sink[];
    window: LineEvents[];
    /** Side files of the lines read, scrubbed once the local cursor is past their line. */
    raws: { path: string; nextOffset: number; cwd: string | undefined }[];
    /** A line read may need scrubSpoolFile: a reader error, or an inline payload not known clean (rawClean). */
    scrub: boolean;
  }
  let open: FileRun[] = [];
  let pending: AgentEvent[] = [];
  /** Live events with marks an import's copy may lack, left out as copies since the last checkpoint (carryLiveMarks). */
  let lateMarks: AgentEvent[] = [];
  const copies = copyFilter(index);
  let windowEvents = 0;
  /** Lines counted in `result.lines` since the last checkpoint: uncounted again when it fails. */
  let windowLines = 0;
  const touched = new Set<string>();
  /**
   * Commits the window. False when the blob store refused its blobs (a write-behind batch
   * fails at flush): nothing of the window commits, its cursors stay, and the next run
   * re-reads it, as when a put fails on its line.
   */
  const checkpoint = async (): Promise<boolean> => {
    // Durable blobs first: no committed row may reference one a power loss could take back.
    try {
      await blobBatch?.flush();
    } catch (err) {
      const message = `blob store write failed: ${(err as Error).message}`;
      error({ message: `${message}; ingest stopped, the next run retries from the last stored line` });
      result.storeWriteFailed = message;
      result.lines -= windowLines;
      windowLines = 0;
      pending = [];
      lateMarks = [];
      touched.clear();
      open = [];
      windowEvents = 0;
      return false;
    }
    // Events, the session rows folded from them and the cursors past their lines commit
    // as one transaction (when the store has them), so a crash leaves the index exactly
    // at the previous checkpoint and the next run re-reads from there.
    const inserted = await atomically(async () => {
      if (!index.transaction) {
        // Before the puts: a run that finds a key past the local cursor sends those lines' events even when the put finds them stored.
        for (const f of open) {
          if (f.readPos <= f.local) continue;
          const to = Math.max(f.suspect, f.readPos);
          for (const key of spoolInFlightKeys(f.file.source)) {
            fence();
            await index.setCursor(key, to);
          }
        }
      }
      let n = 0;
      const fresh = new Set<string>();
      const late = lateMarks;
      for (let i = 0; i < pending.length; i += PUT_BATCH) {
        const batch = pending.slice(i, i + PUT_BATCH);
        if (!sinkStates.size) {
          const { inserted } = await index.putEvents(batch);
          n += inserted;
          // Some ids were stored already: an import's copies may lack the marks of the live ones.
          if (inserted < new Set(batch.map((e) => e.id)).size) late.push(...batch.filter(hasLiveMarks));
        } else {
          const r = await insertedIds.put(index, batch);
          n += r.inserted;
          for (const id of r.ids) fresh.add(id);
          late.push(...batch.filter((e) => !r.ids.has(e.id) && hasLiveMarks(e)));
        }
      }
      await carryLiveMarks(index, late);
      if (sinkStates.size) repeats = new Set(pending.flatMap((e) => (fresh.has(e.id) ? [] : [e.id])));
      // Hook events in an agent's OTel trace (a traceparent): that trace's spans join their session.
      await rememberTraceSessions(index, pending, traceKvKey);
      durations.settle();
      await recompute(touched);
      // Kept with the cursors past the lines they came from: a run killed after this commit loses none of it.
      await deferRepos();
      if (budgeted && deferring) await deferSnapshots();
      for (const f of open) {
        if (f.readPos <= f.local) continue;
        fence();
        if (!index.transaction) {
          await index.setCursor(f.file.source, f.readPos);
          continue;
        }
        // Moved since this run read it: a holder that lost the lock committed the lines below it and may not have sent them.
        const c = await index.getCursor(f.file.source);
        f.suspect = Math.max(f.suspect, c);
        await index.setCursor(f.file.source, Math.max(c, f.readPos));
      }
      return n;
    });
    result.events += inserted;
    pending = [];
    lateMarks = [];
    touched.clear();
    for (const f of open) f.local = Math.max(f.local, f.readPos);
    // The lines are committed: their side files keep the payload for a re-parse, with secrets redacted.
    for (const f of open) {
      const done = f.raws.filter((r) => r.nextOffset <= f.local);
      f.raws = f.raws.filter((r) => r.nextOffset > f.local);
      for (const r of done) {
        fence();
        await scrubRawFile(r.path, profileFor(r.cwd).redactor);
      }
    }
    await snapshotEnded();
    for (const f of open) {
      for (const sink of f.active) await sendToSink(sink, f.file, f.window, f.readPos, f.suspect);
      f.window = [];
    }
    open = [];
    windowEvents = 0;
    windowLines = 0;
    return true;
  };

  // Sessions an earlier run folded without their start repo state: folded again, now with git. First, so a
  // deferred end snapshot (taken at the first checkpoint) finds the session's repo.
  if (due?.repos.length) {
    const done: string[] = [];
    for (const id of due.repos) {
      if (gitLate()) break;
      const s = await index.getSession(id);
      if (s && !s.repo && s.cwd) {
        fence();
        if (await recomputeSession(index, id, { linker, repo, versionFor, onFoldError })) touchedAll.add(id);
      }
      if (!repoSkipped.has(id)) done.push(id);
    }
    await settleDeferred(index, { repos: done });
  }

  const files = await listSpoolFiles(spoolDir);
  // The deadline counts once a file has been read, so a budgeted run always makes progress
  // (a slow start, such as loading the adapters, never leaves a read with nothing new).
  let readAny = false;
  const outOfTime = () => !!opts.signal?.aborted || (readAny && opts.deadline !== undefined && Date.now() >= opts.deadline);
  /** Files read through in this run: past the deadline, a file is left part way only after the first. */
  let filesRead = 0;
  const stopMidFile = () => !!opts.signal?.aborted || (filesRead > 0 && opts.deadline !== undefined && Date.now() >= opts.deadline);
  /** Files from `from` on whose local cursor is short of their end. */
  const unread = async (from: number) => {
    let n = 0;
    for (let i = from; i < files.length; i++) if ((await index.getCursor(files[i]!.source)) < files[i]!.size) n++;
    return n;
  };
  let left = opts.onProgress ? await unread(0) : 0;
  opts.onProgress?.({ filesPending: left });
  let stopped = false;
  for (let fi = 0; fi < files.length && !stopped; fi++) {
    const file = files[fi]!;
    if (outOfTime()) {
      result.pendingFiles = await unread(fi);
      break;
    }
    let local = await index.getCursor(file.source);
    const recreated = local > file.size;
    if (recreated) {
      // Recreated at the same path (pid reuse after gc, say): start over for every consumer.
      error({ source: file.source, message: `cursor ${local} is past the end of the file (${file.size} bytes); re-reading from the start` });
      local = 0;
      fence();
      await index.setCursor(file.source, 0);
    }
    const sinkFrom = new Map<Sink, number>();
    for (const sink of sinkStates.keys()) {
      const key = sinkCursorKey(sink.name, file.source);
      let c = await index.getCursor(key);
      if (c > file.size) {
        error({ sink: sink.name, source: file.source, message: `sink cursor ${c} is past the end of the file (${file.size} bytes); re-sending from the start` });
        c = 0;
        fence();
        await index.setCursor(key, 0);
      }
      sinkFrom.set(sink, c);
    }
    const active = [...sinkStates].filter(([, s]) => !s.failed).map(([sink]) => sink);
    const start = Math.min(local, ...active.map((s) => sinkFrom.get(s)!));
    if (start >= file.size) continue;

    readAny = true;
    let suspect = local;
    if (!index.transaction && !recreated && local < file.size) {
      // A run that crashed between its puts and its cursor writes left the in-flight keys past the local cursor (see insertedIds).
      const keys = spoolInFlightKeys(file.source);
      const mark = Math.max(await index.getCursor(keys[0]), await index.getCursor(keys[1]));
      // Past the end, they were a deleted file's (an older build's gc keeps them): this file's lines are all new.
      if (mark <= file.size) suspect = Math.max(local, mark);
    }
    const fr: FileRun = { file, local, suspect, readPos: start, active, window: [], raws: [], scrub: false };
    open.push(fr);
    const keepWindow = active.length > 0;
    const reader = readSpoolFile(spoolDir, file.path, start, {
      onError: (e) => {
        fr.scrub = true;
        if (e.offset >= fr.local) error({ source: e.source, offset: e.offset, message: e.message });
        fr.readPos = Math.max(fr.readPos, e.nextOffset);
      },
      // A blank line stores nothing, but the cursors pass it: one that ends the file would hold them short of its size, and gc and the scrub wait for it.
      onBlank: (next) => {
        fr.readPos = Math.max(fr.readPos, next);
      },
    });
    for await (const rec of reader) {
      let events: AgentEvent[];
      try {
        events = await durations(unpaused(await normalize(rec.line, rec.source, rec.offset)));
      } catch (err) {
        if (!(err instanceof StoreWriteError)) throw err;
        // The blob store is down: the lines read so far commit, this one and the rest wait for the next run.
        error({ source: rec.source, offset: rec.offset, message: `${err.message}; ingest stopped here, the next run retries from this line` });
        result.storeWriteFailed = err.message;
        stopped = true;
        break;
      }
      fr.readPos = rec.nextOffset;
      // The scrub redacts line.raw and line.scope with the redactor of the line's cwd: clean only if that same redactor found nothing in them here.
      if ((rec.line.raw !== undefined && rawClean.get(rec.line) !== profileFor(rec.line.cwd).redactor) || rec.line.scope !== undefined) fr.scrub = true;
      if (rec.line.rawFile) {
        try {
          fr.raws.push({ path: resolveRawFile(spoolDir, file.path, rec.line.rawFile), nextOffset: rec.nextOffset, cwd: rec.line.cwd });
        } catch {
          // Outside the spool directory: never ours to rewrite.
        }
      }
      // What the line stores and sends. A live event that copies what a transcript import stored first
      // (a prompt, a reply, a session start or end, a compaction) stays out of the index and the sinks:
      // the import sent its own copy. The import does the same with its copies of what the spool stored.
      let kept = events;
      if (rec.offset >= fr.local) {
        result.lines++;
        windowLines++;
        kept = [];
        for (const e of events) {
          if (!(await copies.isCopy(e))) kept.push(e);
          else if (hasLiveMarks(e)) lateMarks.push(e);
        }
        pending.push(...kept);
        for (const e of events) {
          touched.add(e.sessionId);
          if ((e.kind === "turn.end" || e.kind === "session.end") && !isBackfill(e) && !e.repo?.snapshot) {
            freshEnds.set(e.sessionId, Math.max(e.ts, freshEnds.get(e.sessionId) ?? -Infinity));
          }
        }
      }
      if (keepWindow) {
        const line: LineEvents = { offset: rec.offset, nextOffset: rec.nextOffset, events: kept, stored: rec.offset >= fr.local };
        if (kept.length < events.length) line.all = events;
        fr.window.push(line);
      }
      // Bounds memory (buffered events, sink windows) and how much work a crash can force us to redo.
      windowEvents += events.length;
      if (windowEvents >= checkpointEvents) {
        if (!(await checkpoint())) {
          stopped = true;
          break;
        }
        open = [fr];
        opts.onProgress?.({ filesPending: left });
        if (outOfTime()) {
          stopped = true;
          break;
        }
      }
      // Stopped (Ctrl-C) or out of time part way through a file: the lines read commit below, the rest wait.
      if (stopMidFile()) {
        stopped = true;
        break;
      }
    }
    if (stopped) result.pendingFiles = (fr.readPos < file.size ? 1 : 0) + (await unread(fi + 1));
    else if (local < file.size) left--;
    if (!stopped && start === 0 && !fr.scrub) scrubFree.set(file.source, fr.readPos);
    filesRead++;
  }
  if (!(await checkpoint())) stopped = true;
  // A window the blob store refused left its cursors where they were: every file short of its end waits.
  if (result.storeWriteFailed !== undefined) result.pendingFiles = await unread(0);
  opts.onProgress?.({ filesPending: result.pendingFiles });
  await scrubPastDays(index, spoolDir, files, now(), (cwd) => profileFor(cwd).redactor, () => !stopped && !outOfTime(), fence, scrubFree);

  if (opts.repair && !opts.signal?.aborted) {
    fence();
    const repaired = await repairSessions(index, { linker, repo, versionFor, onFoldError });
    for (const id of repaired) touchedAll.add(id);
    if (repaired.length) result.repaired = repaired.length;
  }

  // Applied after every file so a child ingested before its parent is still linked.
  for (const id of await linker.apply()) touchedAll.add(id);
  await deferRepos();
  if (deferredIds.size) result.deferred = deferredIds.size;

  result.sessions = touchedAll.size;
  // A bulk drain leaves a WAL as big as what it wrote until some later read-write close.
  if (result.events > BULK_WRITE_EVENTS) await Promise.all([index.checkpoint?.(), blobs.checkpoint?.()]);
  result.sinks.push(...sinkReports(sinkStates));
  if (droppedErrors) result.errors.push({ message: `…and ${droppedErrors} more errors` });
  return result;
}

/** Cursor key: the size a spool file had when its inline payloads were last redacted (spool-scrub.ts). */
export const spoolScrubKey = (source: string): string => `scrub:${source}`;

/**
 * Spool files of a past UTC day that the index has read to their end get their
 * inline payloads redacted in place, once per size: secrets in short lines then
 * stay in the spool until the day's first ingest after it, not until gc.
 *
 * `clean`: files this run read whole (source → the size it read), where redaction
 * of every line's payload found nothing and no line was bad. The scrub would leave
 * them byte for byte as they are, so only their scrub cursor moves.
 */
async function scrubPastDays(index: IndexStore, spoolDir: string, files: SpoolFile[], now: number, redactorFor: (cwd: string | undefined) => Redactor, more: () => boolean, fence: () => void, clean?: ReadonlyMap<string, number>): Promise<void> {
  const today = new Date(now).toISOString().slice(0, 10);
  for (const file of files) {
    const day = spoolFileDay(file.source.slice(file.source.lastIndexOf("/") + 1));
    if (!day || day >= today) continue;
    if (!more()) return;
    const size = statSync(file.path, { throwIfNoEntry: false })?.size;
    if (size === undefined || (await index.getCursor(spoolScrubKey(file.source))) === size || (await index.getCursor(file.source)) !== size) continue;
    fence();
    if (clean?.get(file.source) !== size) await scrubSpoolFile(spoolDir, file.path, redactorFor);
    await index.setCursor(spoolScrubKey(file.source), size);
  }
}

// ---------------------------------------------------------------- sinks

/** A sink in one run: its report, and `failed` once it is backing off or a send failed (nothing more goes to it in this run). */
type SinkState = SinkReport & { failed: boolean };

/** Every configured sink's state as a run starts: one still backing off (sinkRetryKey) starts failed. */
async function sinkStatesFor(index: IndexStore, sinks: Sink[], now: () => number): Promise<Map<Sink, SinkState>> {
  const states = new Map<Sink, SinkState>();
  for (const sink of sinks) {
    const retryAt = await index.getCursor(sinkRetryKey(sink.name));
    const state: SinkState = { name: sink.name, sent: 0, ok: true, failed: false };
    if (retryAt > now()) {
      state.retryAt = retryAt;
      state.failed = true;
    }
    states.set(sink, state);
  }
  return states;
}

const sinkReports = (states: Map<Sink, SinkState>): SinkReport[] => [...states.values()].map(({ failed: _failed, ...report }) => report);

const sinkBatchSize = (config: Config, sink: Sink): number => config.sinks.find((s) => (s.name ?? s.kind) === sink.name)?.batchSize ?? DEFAULT_SINK_BATCH;

/**
 * One write to a sink. False when it was refused or threw: the sink is failed
 * for the rest of the run, its backoff is stored (so later runs skip it until
 * then) and the error reported. `fence` runs before the send and the cursor write.
 */
async function sinkSend(index: IndexStore, sink: Sink, state: SinkState, write: () => Promise<SinkAck>, o: { now: () => number; fence: () => void; error: (message: string) => void }): Promise<boolean> {
  o.fence();
  let ack: SinkAck;
  try {
    ack = await write();
  } catch (err) {
    ack = { ok: false, error: (err as Error).message };
  }
  if (ack.ok && ack.skipped) state.sent -= ack.skipped; // the caller adds the whole batch; these were left out (the sink's since)
  if (ack.ok) return true;
  state.ok = false;
  state.failed = true;
  state.error = ack.error ?? "sink rejected the batch";
  state.retryAt = o.now() + (ack.retryAfterMs ?? PERMANENT_FAILURE_BACKOFF_MS);
  o.fence();
  await index.setCursor(sinkRetryKey(sink.name), state.retryAt);
  o.error(state.error);
  return false;
}

/** `fn` as one transaction when the store has them. */
const inTransaction = <T>(index: IndexStore, fn: () => Promise<T>): Promise<T> => (index.transaction ? index.transaction(fn) : fn());

// ---------------------------------------------------------------- shared steps

export interface SpoolNormalizerOptions {
  adapters: Map<string, Adapter>;
  blobs: BlobStore;
  env: NodeJS.ProcessEnv;
  profileFor: (cwd: string | undefined) => CaptureProfile;
  error: (e: IngestError) => void;
  /** A line skipped because its cwd matched capture.exclude. */
  excluded: () => void;
  /** A session whose hook's env named another agent's session (SpoolLine.spawnedBy): the parent link it offers, unchecked. */
  spawned?: (childSessionId: string, link: NonNullable<Session["parent"]>) => Promise<void>;
  /** A file a line reads a session's events from is gone or out of reach (NormalizeContext.missing). */
  missing?: (path: string, sessionId: string) => void;
  /** A line whose inline payload (line.raw) went to a blob and redaction found nothing in it, with the redactor that ran. */
  rawClean?: (line: SpoolLine, redactor: Redactor) => void;
}

/**
 * Spool line → stored-form events: the line's adapter (a `coding.sh run` line
 * with no adapter of its own goes to the wrapper), then the enrichment every
 * event gets (runId, capture-path source, gateway, host), redaction, metadata
 * stripping and list prices. Invalid events and adapter failures are reported.
 */
export function spoolNormalizer(o: SpoolNormalizerOptions): (line: SpoolLine, source: string, offset: number) => Promise<AgentEvent[]> {
  const { adapters, blobs, env, profileFor, error } = o;
  return async (line, source, offset) => {
    // The shell hook reads the line's cwd without a JSON parser and falls back to its process
    // cwd when a nested "cwd" (a tool's input) comes first: the payload's own top-level cwd
    // picks the profile and is checked against capture.exclude too.
    const top = line.raw && typeof line.raw === "object" && !Array.isArray(line.raw) ? (line.raw as { cwd?: unknown }).cwd : undefined;
    const payloadCwd = typeof top === "string" && top ? top : undefined;
    const profile = profileFor(payloadCwd ?? line.cwd);
    const capture = profile.config.capture;
    if ((line.cwd && isExcluded(line.cwd, capture.exclude, env)) || (payloadCwd && payloadCwd !== line.cwd && isExcluded(payloadCwd, capture.exclude, env))) {
      o.excluded();
      return [];
    }
    // `coding.sh run --agent my-agent -- …` spools under any name: an id with no
    // adapter of its own is still a wrapper session, recorded under that name.
    const adapter = adapters.get(line.agent) ?? (isWrapperLine(line) ? adapters.get("wrapper") : undefined);
    if (!adapter) {
      error({ source, offset, message: `no adapter registered for agent ${JSON.stringify(line.agent)}; line skipped` });
      return [];
    }
    const metadata = capture.mode === "metadata";
    const rawClean = o.rawClean;
    const redacted = rawClean && line.raw !== undefined ? (value: unknown, hits: boolean) => void (!hits && value === line.raw && rawClean(line, profile.redactor)) : undefined;
    const ctx = normalizeContext(profile, blobs, metadata, { file: source, offset }, redacted);
    if (o.missing) ctx.missing = o.missing;
    let raw: AgentEvent[];
    try {
      raw = await adapter.normalize(line, ctx);
    } catch (err) {
      // The store, not the line: the caller stops before the cursor passes it.
      if (err instanceof StoreWriteError) throw err;
      error({ source, offset, message: `${adapter.id}.normalize failed: ${(err as Error).message}` });
      return [];
    }
    const capturePath = line.agent === "wrapper" || adapter.id === "wrapper" ? "wrapper" : "hook";
    const out: AgentEvent[] = [];
    for (const e of raw) {
      const problem = validEvent(e);
      if (problem) {
        error({ source, offset, message: `${adapter.id}: ${problem}` });
        continue;
      }
      let ev = e;
      if (ev.runId === undefined && line.runId) ev = { ...ev, runId: line.runId };
      // Trial and scope markers from the hook's env (CODING_SH_TRIAL, CODING_SH_SCOPE): carried onto
      // session.start (or the line's first event so a session that missed SessionStart still gets them).
      if (line.trial && ev.payload.trial === undefined && (ev.kind === "session.start" || out.length === 0)) ev = { ...ev, payload: { ...ev.payload, trial: true } };
      if (line.scope && ev.payload.scope === undefined && (ev.kind === "session.start" || out.length === 0)) ev = { ...ev, payload: { ...ev.payload, scope: line.scope } };
      if (ev.source === undefined) ev = { ...ev, source: capturePath };
      // Gateway routing seen in the hook's env: mark model calls, and the line's
      // first event so the session is tagged even when no call is in this line.
      if (line.gateway && ev.payload.gateway === undefined && (ev.kind === "llm.call" || out.length === 0)) ev = { ...ev, payload: { ...ev.payload, gateway: line.gateway } };
      // Host app (T3 Code) that launched the agent: buildSession attributes the session to it.
      if (line.host && ev.payload.via === undefined) ev = { ...ev, payload: { ...ev.payload, via: line.host.id, ...(line.host.thread ? { hostThreadId: line.host.thread } : {}) } };
      // Started from another agent's shell tool (spool/spawned.ts): the linker gets the session the
      // hook's env named. Nothing is written into the event: the marker can be stale, and only the
      // linker, once the run's sessions are in the index, can tell (childLinker.apply).
      if (line.spawnedBy) {
        const link = linkSpawned(line.spawnedBy, ev.sessionId);
        if (link) await o.spawned?.(ev.sessionId, { sessionId: link.parentSessionId!, type: "harness" });
      }
      // HEAD a 0.1.3 hook read from .git as the session started: the start commit (./repo-state.ts).
      // Later hooks do no git work; their sessions' start commit comes from the reflog.
      if (line.git && ev.kind === "session.start" && ev.payload.git === undefined) {
        const git: Record<string, string> = {};
        if (line.git.head) git.commit = line.git.head;
        if (line.git.branch) git.branch = line.git.branch;
        if (git.commit || git.branch) ev = { ...ev, payload: { ...ev.payload, git } };
      }
      const done = finishEvent(ev, profile, metadata);
      // The hook redacted the payload before writing it (spool/redact.ts): its counts go on the line's first event.
      out.push(out.length === 0 && line.redactions ? withSpoolRedactions(done, line.redactions) : done);
    }
    return out;
  };
}

/**
 * A write to the blob store failed (an S3 endpoint that refuses connections, a full
 * disk). Unlike a line an adapter cannot parse, the line is fine: spool ingest stops
 * before its cursor passes the line, so the next run stores it.
 */
export class StoreWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StoreWriteError";
  }
}

async function putBlob(blobs: Pick<BlobStore, "put">, data: string | Uint8Array): Promise<string> {
  try {
    return await blobs.put(data);
  } catch (err) {
    throw new StoreWriteError(`blob store write failed: ${(err as Error).message}`, { cause: err });
  }
}

/**
 * hashParts (ids.ts), the same id, with node:crypto's one-shot hash instead of a Hash
 * object per call: adapters ask for a few ids per event (event ids, firing keys).
 */
export function partsId(...parts: (string | number)[]): string {
  return hash("sha256", parts.map(String).join("\u001f"));
}

/**
 * `redacted`: called after each blobValue with the value and whether redaction found
 * anything in it, so spool ingest knows which lines' payloads the scrub would leave
 * as they are (scrubPastDays).
 */
export function normalizeContext(profile: CaptureProfile, blobs: Pick<BlobStore, "put">, metadata: boolean, source?: { file: string; offset: number }, redacted?: (value: unknown, hits: boolean) => void): NormalizeContext {
  const ctx: NormalizeContext = {
    maxInlineBytes: profile.config.capture.maxInlineBytes,
    id: partsId,
    blob: async (data) => {
      const tally = redactionTally();
      const clean = redactBlob(data, profile.redactor, tally);
      // Metadata mode keeps no content locally either: hand back the ref, store nothing.
      const ref = metadata ? sha256Hex(clean) : await putBlob(blobs, clean);
      noteBlobHits(ref, tally.kinds);
      return ref;
    },
    blobValue: async (value) => {
      const tally = redactionTally();
      const clean = redactBlobValue(profile.redactor, value, tally);
      redacted?.(value, Object.keys(tally.kinds).length > 0);
      const ref = metadata ? sha256Hex(clean) : await putBlob(blobs, clean);
      noteBlobHits(ref, tally.kinds);
      return ref;
    },
  };
  if (source) ctx.source = source;
  return ctx;
}

/**
 * Redaction, then metadata stripping (keeping the "a check ran" signal the
 * no-verification detector needs), then a list-price cost on model calls that
 * report tokens but no cost (built-in prices, `[prices]` overrides), as serve does.
 */
export function finishEvent(e: AgentEvent, profile: CaptureProfile, metadata: boolean): AgentEvent {
  let ev = redactEventCounted(profile.redactor, e);
  if (metadata) {
    const verify = isVerifyToolStart(ev);
    ev = toMetadata(ev);
    if (verify) ev.payload.verify = true;
  }
  return priceEvent(ev, pricesFor(profile.config.pricing));
}

/**
 * Fills tool.end durationMs from the tool.start with the same toolUseId when the
 * adapter could not. Starts seen in this run are remembered; earlier ones are
 * looked up in the index once per session. A tool.end whose start has not been
 * seen yet is kept, and filled in place when the start arrives later in the
 * run (another hook process's file read after this one), as long as that is
 * before the next checkpoint stores it: settle() marks that point.
 */
export type DurationFiller = ((events: AgentEvent[]) => Promise<AgentEvent[]>) & { settle(): void };
export function toolDurationFiller(index: IndexStore): DurationFiller {
  const starts = new Map<string, Map<string, number>>();
  const loaded = new Set<string>();
  // sessionId → toolUseId → tool.end still waiting for its start (not yet stored).
  const orphans = new Map<string, Map<string, AgentEvent>>();
  const remember = (e: AgentEvent) => {
    const id = e.payload.toolUseId;
    if (e.kind !== "tool.start" || typeof id !== "string") return;
    let m = starts.get(e.sessionId);
    if (!m) starts.set(e.sessionId, (m = new Map()));
    if (!m.has(id)) m.set(id, e.ts);
    const end = orphans.get(e.sessionId)?.get(id);
    if (end) {
      orphans.get(e.sessionId)!.delete(id);
      if (end.ts >= e.ts) {
        end.durationMs = end.ts - e.ts;
        end.payload = { ...end.payload, durationMs: end.durationMs };
      }
    }
  };
  const fill = async (events: AgentEvent[]) => {
    for (const e of events) remember(e);
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      const id = e.payload.toolUseId;
      if (e.kind !== "tool.end" || typeof id !== "string") continue;
      const own = typeof e.payload.durationMs === "number" ? e.payload.durationMs : undefined;
      if (e.durationMs !== undefined) continue;
      let ms = own;
      if (ms === undefined) {
        let start = starts.get(e.sessionId)?.get(id);
        if (start === undefined && !loaded.has(e.sessionId)) {
          loaded.add(e.sessionId);
          for (const s of await index.listEvents(e.sessionId, { kinds: ["tool.start"] })) remember(s);
          start = starts.get(e.sessionId)?.get(id);
        }
        if (start === undefined) {
          // Its start may still come later in this run: fill this very object then.
          const copy = { ...e };
          events[i] = copy;
          let m = orphans.get(e.sessionId);
          if (!m) orphans.set(e.sessionId, (m = new Map()));
          m.set(id, copy);
          continue;
        }
        if (e.ts < start) continue;
        ms = e.ts - start;
      }
      events[i] = { ...e, durationMs: ms, payload: own === undefined ? { ...e.payload, durationMs: ms } : e.payload };
    }
    return events;
  };
  return Object.assign(fill, { settle: () => orphans.clear() });
}

export interface ChildLinker {
  /** Remember links named by these (parent) events. */
  observe(parentId: string, events: AgentEvent[]): Promise<void>;
  /** Remember a link the child named itself (a harness child's spool line) for apply() to check, unless one is known already. */
  offer(childId: string, link: NonNullable<Session["parent"]>): Promise<void>;
  /** A pending link for a session that has none, if any. */
  pending(childId: string): Promise<NonNullable<Session["parent"]> | undefined>;
  /** False for a link the child named itself whose parent is not in the index, or was not open when the child started. */
  holds(child: Pick<Session, "startedAt">, link: NonNullable<Session["parent"]>): Promise<boolean>;
  /** A session new to the index that nothing links: apply() matches it to another session's shell call. */
  consider(childId: string): void;
  /**
   * A session's row was written: children that named it before their link held offer it again. When
   * the row gained an end it lacked (`prev`, the row it replaced), a harness child linked while it was
   * open that started after that end is top-level again, and waits.
   */
  arrived(parent: Session, prev?: Session): Promise<void>;
  /** Applies links observed this run to children already in the index. Returns updated ids. */
  apply(): Promise<string[]>;
}

/**
 * Parent links named only by a parent's subagent.start|end { childSessionId }:
 * kept in memory for this run and, when the store has kv, durably, so a child
 * ingested in a later run than its parent is still linked.
 *
 * A child started from another agent's shell tool offers its own link (its
 * spool lines' spawnedBy, type "harness"). The id comes from the hook's env,
 * which can be stale (a shell that outlived the agent that started it), so the
 * link is kept only when it holds(): the named session is in the index and was
 * open when the child started. apply() checks it, after the whole run, so a
 * parent whose lines came later in the run counts. A link that does not hold is
 * not made and the session stays top-level. The named session may still be its
 * parent: one known only from its transcript is read later than the child's
 * hooks. So the child waits under that session's id (kv, the newest
 * MAX_WAITING), and is offered again when the session's row is written
 * (arrived()), as it is by its own later lines. A transcript read as far as
 * the shell call that started the child has no end until the call returns, so
 * the child links at once; when the end arrives, arrived() makes top-level
 * again a child that started after it.
 *
 * New sessions linked by neither are matched at apply() to a shell call of
 * another session that ran their agent's CLI (spool/spawned-match.ts).
 */
export function childLinker(index: IndexStore): ChildLinker {
  const links = new Map<string, NonNullable<Session["parent"]>>();
  /** Links children named themselves this run (the first one each), unchecked until apply(). */
  const offers = new Map<string, NonNullable<Session["parent"]>>();
  const unlinked = new Set<string>();
  const kv = index.kvGet && index.kvSet ? { get: index.kvGet.bind(index), set: index.kvSet.bind(index) } : undefined;
  const waiting = (raw: string | undefined): string[] => {
    try {
      const ids: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return [];
    }
  };
  const wait = async (childId: string, parentId: string): Promise<void> => {
    if (!kv) return;
    const ids = waiting(await kv.get(childWaitKey(parentId)));
    if (!ids.includes(childId)) await kv.set(childWaitKey(parentId), JSON.stringify([...ids, childId].slice(-MAX_WAITING)));
  };
  // A link with a call event was named by the parent's own events, or matched to its shell call: that parent is stored.
  const holds: ChildLinker["holds"] = async (child, link) => {
    if (link.type !== "harness" || link.eventId !== undefined) return true;
    const parent = await index.getSession(link.sessionId);
    return parent !== undefined && openAt(parent, child.startedAt);
  };
  return {
    holds,
    async observe(parentId, events) {
      for (const e of events) {
        const child = e.payload.childSessionId;
        if ((e.kind !== "subagent.start" && e.kind !== "subagent.end") || typeof child !== "string" || child === parentId) continue;
        const link: NonNullable<Session["parent"]> = { sessionId: parentId, eventId: e.id };
        const subagentId = typeof e.payload.subagentId === "string" ? e.payload.subagentId : e.subagentId;
        if (subagentId) link.subagentId = subagentId;
        if (typeof e.payload.type === "string") link.type = e.payload.type;
        // A start names the link; an end only when nothing has (in this run, or stored by an earlier one).
        if (e.kind !== "subagent.start" && (links.has(child) || (kv && (await kv.get(childLinkKey(child)))))) continue;
        const prev = links.get(child);
        links.set(child, link);
        if (kv && JSON.stringify(prev) !== JSON.stringify(link)) await kv.set(childLinkKey(child), JSON.stringify(link));
      }
    },
    async offer(childId, link) {
      if (childId === link.sessionId || offers.has(childId) || links.has(childId)) return;
      offers.set(childId, link);
    },
    async pending(childId) {
      const mem = links.get(childId);
      if (mem) return mem;
      const raw = kv ? await kv.get(childLinkKey(childId)) : undefined;
      if (!raw) return undefined;
      try {
        return JSON.parse(raw) as NonNullable<Session["parent"]>;
      } catch {
        return undefined;
      }
    },
    consider(childId) {
      unlinked.add(childId);
    },
    async arrived(parent, prev) {
      // A transcript that stopped on the shell call that started a child has no end until
      // the call returns (core/sessions.ts midCall); a child that started after that end
      // named it from a shell that outlived the call.
      if (parent.endedAt !== undefined && prev && prev.endedAt === undefined) {
        for (const child of await index.listSessions({ parentSessionId: parent.id, since: parent.endedAt + 1 })) {
          const link = child.parent;
          if (!link || link.type !== "harness" || link.eventId !== undefined || openAt(parent, child.startedAt)) continue;
          const { parent: _dropped, ...rest } = child;
          await index.upsertSession(rest);
          await wait(child.id, parent.id);
        }
      }
      const raw = kv ? await kv.get(childWaitKey(parent.id)) : undefined;
      if (!raw) return;
      const ids = waiting(raw);
      const still: string[] = [];
      for (const childId of ids) {
        const child = await index.getSession(childId);
        // Gone, or linked since: it waits no longer.
        if (!child || child.parent) continue;
        still.push(childId);
        if (openAt(parent, child.startedAt) && !offers.has(childId) && !links.has(childId)) offers.set(childId, { sessionId: parent.id, type: "harness" });
      }
      if (still.length !== ids.length) await kv!.set(childWaitKey(parent.id), still.length ? JSON.stringify(still) : undefined);
    },
    async apply() {
      const updated: string[] = [];
      for (const [childId, link] of links) {
        const child = await index.getSession(childId);
        if (!child || child.parent) continue;
        await index.upsertSession({ ...child, parent: link });
        updated.push(childId);
      }
      // After the whole run, so a parent whose lines came later in it (another agent's spool) is in the index.
      for (const [childId, link] of offers) {
        const child = links.has(childId) ? undefined : await index.getSession(childId);
        if (!child || child.parent) continue;
        if (!(await holds(child, link))) {
          await wait(childId, link.sessionId);
          continue;
        }
        await index.upsertSession({ ...child, parent: link });
        updated.push(childId);
      }
      offers.clear();
      for (const childId of unlinked) {
        const child = links.has(childId) ? undefined : await index.getSession(childId);
        if (!child || child.parent) continue;
        const link = await matchSpawnedParent(index, child);
        if (!link) continue;
        await index.upsertSession({ ...child, parent: link });
        updated.push(childId);
      }
      unlinked.clear();
      return updated;
    },
  };
}

export interface RecomputeOptions {
  linker: ChildLinker;
  repo: RepoResolver;
  /** Parse version a session new to the index is stamped with (an existing one keeps its own). */
  versionFor?: (agent: string) => number | undefined;
  /** Stamp this parse version whatever the stored one (re-parse). */
  parseVersion?: number;
  /** Called when the fold threw and the session got a row tagged fold:error instead. */
  onFoldError?: (f: FoldFailure) => void;
}

/** A session whose fold threw: its row is tagged fold:error (recomputeSession). */
export interface FoldFailure {
  sessionId: string;
  agent: string;
  message: string;
}

/** The ingest/backfill/re-parse error line for a FoldFailure. */
export const foldFailureMessage = (f: FoldFailure): string => `${f.agent} session ${f.sessionId}: folding its events failed (${f.message}); its row is tagged ${FLAGS.foldError}`;

/** What a fold (foldSession or sessionOf) threw on a session's stored events: a coding.sh bug, not a store failure. */
export class FoldError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "FoldError";
    this.sessionId = sessionId;
  }
}

/** foldSession, with what it throws wrapped in a FoldError. */
function foldInto(state: SessionState, e: AgentEvent): void {
  try {
    foldSession(state, e);
  } catch (err) {
    throw new FoldError(e.sessionId, err);
  }
}

/** Longest Session.stats.foldError kept. */
const FOLD_ERROR_MAX = 500;

/**
 * Folds a session's stored events into its row and upserts it. False when it
 * has no events. When the fold throws (FoldError), the session still gets a
 * row, tagged fold:error (flagFoldError), so one bad session never hides the
 * others or stops the run that folds them.
 *
 * The linker and git are awaited between reading the events and writing the
 * row, and another process may store events for the session meanwhile
 * (storeEnrichment, a collector). So the row is written only if the session
 * got no events since they were read (checked and written as one transaction,
 * when the store has them); otherwise it is folded again, REFOLD_TRIES times
 * at most.
 */
export async function recomputeSession(index: IndexStore, id: string, o: RecomputeOptions, ahead?: Prefold): Promise<boolean> {
  if (ahead && "thrown" in ahead) throw ahead.thrown;
  const { linker, repo } = o;
  const prev = ahead ? ahead.prev : await index.getSession(id);
  let start: Awaited<ReturnType<RepoResolver["start"]>>;
  let started = ahead?.start;
  for (let tries = 1; ; tries++) {
    let folded: Awaited<ReturnType<typeof foldRow>>;
    try {
      if (tries > 1 || !ahead) folded = await foldRow(index, id, prev, o.parseVersion !== undefined);
      else if (ahead.failed) throw ahead.failed;
      else folded = ahead.folded;
    } catch (err) {
      if (!(err instanceof FoldError)) throw err;
      return flagFoldError(index, id, prev, err, o);
    }
    if (!folded) return false;
    const { state, session, mark } = folded;
    // parseVersion 0: a row the proxy created before any hook or transcript event (proxy/record.ts).
    const unstamped = !prev || prev.parseVersion === 0;
    const version = o.parseVersion ?? (unstamped ? o.versionFor?.(session.agent) : undefined);
    if (version !== undefined) session.parseVersion = version;
    // A link the child named itself is kept only while it holds (childLinker): an older build stored it unchecked.
    const stale = session.parent !== undefined && !(await linker.holds(session, session.parent));
    if (stale) {
      // Offered again, so it waits for the session it named like any other.
      await linker.offer(id, session.parent!);
      delete session.parent;
    }
    if (!session.parent) {
      const link = await linker.pending(id);
      if (link && (await linker.holds(session, link))) session.parent = link;
      // New to the index (or its named parent was not one) and linked by nothing: maybe started by another session's shell call (spool/spawned-match.ts).
      else if (!prev || stale) linker.consider(id);
    }
    if (!session.repo) {
      start ??= await (started ?? repo.start(session, { start: state.gitStart, live: state.live }));
      if (start) session.repo = start;
    }
    started = undefined;
    const written = await inTransaction(index, async () => {
      if (tries < REFOLD_TRIES && (await storedSince(index, id, mark))) return false;
      await index.upsertSession(session);
      return true;
    });
    if (!written) continue;
    await linker.arrived(session, prev);
    await linker.observe(id, folded.read);
    return true;
  }
}

/** Folds of one session by one recomputeSession call: the last one is written whatever was stored meanwhile (the writer that stored it folds the session too). */
const REFOLD_TRIES = 3;

/**
 * A session's first fold, done before its turn in recomputeSessions, with its
 * start repo state already asked of git. `thrown`: what reading or folding it
 * threw (other than a FoldError), thrown again at its turn.
 */
type Prefold = { prev: Session | undefined; folded: Awaited<ReturnType<typeof foldRow>>; failed?: FoldError; start?: Promise<RepoState | undefined> } | { thrown: unknown };

async function prefold(index: IndexStore, id: string, o: RecomputeOptions): Promise<Prefold> {
  let prev: Session | undefined;
  try {
    prev = await index.getSession(id);
    const folded = await foldRow(index, id, prev, o.parseVersion !== undefined);
    if (!folded || folded.session.repo) return { prev, folded };
    const start = o.repo.start(folded.session, { start: folded.state.gitStart, live: folded.state.live });
    // Awaited at the session's turn; a rejection before then is not unhandled.
    start.catch(() => {});
    return { prev, folded, start };
  } catch (err) {
    return err instanceof FoldError ? { prev, folded: undefined, failed: err } : { thrown: err };
  }
}

/** Sessions recomputeSessions folds ahead of the one it writes. */
const FOLD_AHEAD = 4;

/**
 * recomputeSession for each id, in order, calling `done` with each one it
 * wrote. The next FOLD_AHEAD sessions are folded before a session is written,
 * and their start repo state asked of git then, so the git commands (one or two
 * per session new to the index, tens of milliseconds each) run while the
 * sessions after them fold. Folding a session reads only that session's events,
 * saved fold and row, which writing another session does not change; the
 * linker and the writes still go one session at a time, in order. Nothing runs
 * against the store concurrently: only git does.
 */
export async function recomputeSessions(index: IndexStore, ids: Iterable<string>, o: RecomputeOptions, done: (id: string) => void): Promise<void> {
  const list = [...ids];
  const ahead: Prefold[] = [];
  for (let i = 0; i < list.length; i++) {
    while (ahead.length <= FOLD_AHEAD && i + ahead.length < list.length) ahead.push(await prefold(index, list[i + ahead.length]!, o));
    if (await recomputeSession(index, list[i]!, o, ahead.shift())) done(list[i]!);
  }
}

/**
 * True when the session got events since a fold read them. `mark` is that
 * fold's (foldStoredSession): the store's highest sequence number among the
 * session's events then, or their count for a store without sequence numbers.
 */
async function storedSince(index: IndexStore, id: string, mark: number): Promise<boolean> {
  if (canFold(index)) return (await index.listEventsSince(id, { seq: mark, ts: Number.MAX_VALUE })).events.length > 0;
  return (await index.listEvents(id, { offset: mark, limit: 1 })).length > 0;
}

/**
 * Stores events that add to sessions already in the index (gateway enrich:
 * billed cost and serving provider, as spans next to their llm calls) and
 * builds the rows of those sessions again. Returns the sessions' ids.
 *
 * With a store that has transactions it is one: nothing another process
 * stores lands between the events and the rows built from them. A fold of one
 * of the sessions that runs in another process meanwhile (ingest, backfill,
 * re-parse, refold) read its events either with these or without; without,
 * recomputeSession sees that they were stored since and folds again.
 *
 * It does not take the ingest lock. Whoever holds that lock is taken to be
 * ingesting: a background ingest that finds it held exits and leaves the spool
 * and a due re-parse to the holder, and a hook leaves the holder a wake marker.
 * A re-parse also takes it again the moment it lets go (reparse.ts underLock),
 * so a wait for it lasts as long as the re-parse.
 */
export async function storeEnrichment(index: IndexStore, events: AgentEvent[]): Promise<string[]> {
  const ids = [...new Set(events.map((e) => e.sessionId))];
  if (!ids.length) return ids;
  await inTransaction(index, async () => {
    await index.putEvents(events);
    for (const id of ids) {
      const all = await index.listEvents(id);
      if (all.length) await index.upsertSession(buildSession(all, await index.getSession(id)));
    }
  });
  return ids;
}

/**
 * The row of a session whose fold threw, tagged fold:error with the error in
 * stats.foldError: its stored row as it was, else what its events say
 * directly (agent, start, last event, cwd, event count). False: no events.
 */
async function flagFoldError(index: IndexStore, id: string, prev: Session | undefined, err: FoldError, o: RecomputeOptions): Promise<boolean> {
  const events = await index.listEvents(id);
  if (!events.length && !prev) return false;
  // A saved fold may hold part of the fold that threw.
  await index.putSessionFold?.(id, undefined);
  let row: Session;
  if (prev) row = { ...prev, stats: { ...prev.stats }, flags: prev.flags.filter((f) => f !== FLAGS.foldError) };
  else {
    const sorted = byTime(events);
    const first = sorted[0]!;
    row = { id, agent: first.agent, startedAt: first.ts, endedAt: sorted.at(-1)!.ts, stats: { events: events.length, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 }, flags: [] };
    const cwd = sorted.find((e) => e.cwd)?.cwd;
    if (cwd) row.cwd = cwd;
    if (first.agentVersion) row.agentVersion = first.agentVersion;
    if (first.project && first.project !== "default") row.project = first.project;
    const link = await o.linker.pending(id);
    if (link && (await o.linker.holds(row, link))) row.parent = link;
  }
  const version = o.parseVersion ?? (!prev || prev.parseVersion === 0 ? o.versionFor?.(row.agent) : undefined);
  if (version !== undefined) row.parseVersion = version;
  row.stats.foldError = err.message.length > FOLD_ERROR_MAX ? `${err.message.slice(0, FOLD_ERROR_MAX - 1)}…` : err.message;
  row.flags.push(FLAGS.foldError);
  await index.upsertSession(row);
  await o.linker.observe(id, events);
  o.onFoldError?.({ sessionId: id, agent: row.agent, message: err.message });
  return true;
}

/**
 * Folds again the sessions that have stored events but no row (an import cut
 * short, or one an older build's throwing fold stopped: RT-11), and the rows
 * tagged fold:error. The first kind needs IndexStore.sessionsWithoutRow.
 * Returns the ids now folded cleanly; one that throws again stays tagged
 * (o.onFoldError says so).
 */
export async function repairSessions(index: IndexStore, o: RecomputeOptions): Promise<string[]> {
  const ids = new Set<string>();
  for (const s of (await index.sessionsWithoutRow?.()) ?? []) ids.add(s.sessionId);
  for (const s of await index.listSessions({ flag: FLAGS.foldError })) ids.add(s.id);
  const failed = new Set<string>();
  const each: RecomputeOptions = {
    ...o,
    onFoldError: (f) => {
      failed.add(f.sessionId);
      o.onFoldError?.(f);
    },
  };
  const done: string[] = [];
  for (const id of ids) if ((await recomputeSession(index, id, each)) && !failed.has(id)) done.push(id);
  return done;
}

/**
 * A session's row folded from its stored events, as recomputeSession folds it
 * (from the saved fold when the store keeps one), without the parse version,
 * parent link and repo that recomputeSession adds. Undefined: no events. When
 * the store keeps folds and the session is `simple`, `state` is the fold of
 * every event stored up to `seq`, in time order, for a writer to fold newer
 * events into (proxy/record.ts storeWriter).
 */
export async function foldSessionRow(index: IndexStore, id: string, prev: Session | undefined): Promise<{ session: Session; state: SessionState; seq?: number } | undefined> {
  const folded = await foldRow(index, id, prev, false);
  return folded && { session: folded.session, state: folded.state, ...(folded.seq !== undefined ? { seq: folded.seq } : {}) };
}

/**
 * foldStoredSession, then sessionOf. A saved fold that passed readFold but
 * throws once newer events are folded into it, or once the row is derived from
 * it (another build's fold with the same sub-states holding other data), is
 * dropped: the session is folded again from all its events.
 */
async function foldRow(index: IndexStore, id: string, prev: Session | undefined, rebuild: boolean) {
  const row = async (rebuild: boolean) => {
    const folded = await foldStoredSession(index, id, prev, rebuild);
    if (!folded) return undefined;
    let session: Session;
    try {
      session = sessionOf(folded.state, prev, folded.events);
    } catch (err) {
      throw new FoldError(id, err);
    }
    return { ...folded, session };
  };
  if (rebuild || !prev || !canFold(index)) return row(rebuild);
  try {
    return await row(false);
  } catch {
    return row(true);
  }
}

/**
 * How far a saved session fold stays behind the newest event. Events are not
 * always stored in time order: at a Stop, the Claude Code hook reads the turn's
 * transcript, whose model calls are stamped from the prompt on, after the turn's
 * tool calls were stored. So a fold ends before the last prompt the user typed,
 * and at least this long before the newest event; what comes after is folded
 * again on every recompute. An event stamped before the fold's end still means
 * a rebuild from all the session's events.
 */
export const FOLD_LAG_MS = 15 * 60_000;
/** A prompt's transcript entry and its hook event are stamped this close. */
const PROMPT_SLACK_MS = 5_000;

/** A saved fold: the state of every event stored up to seq and stamped up to upTo. */
interface SavedFold {
  /** foldStamp() of the build that saved it. */
  v: number;
  seq: number;
  upTo: number;
  state: SessionState;
}

/**
 * A saved fold this build can fold on: its stamp is this build's, and its state
 * has every sub-state a fresh one has. Another build's fold (a stamp of the
 * same SESSION_FOLD_VERSION from a differently shaped state, or a state missing
 * a sub-state) is undefined, and the session is folded from all its events.
 */
function readFold(bytes: Uint8Array | undefined): SavedFold | undefined {
  if (!bytes) return undefined;
  try {
    const f = deserialize(bytes) as SavedFold;
    return f?.v === foldStamp() && isFoldState(f.state) && Number.isFinite(f.seq) && typeof f.upTo === "number" ? f : undefined;
  } catch {
    return undefined;
  }
}

type FoldStore = IndexStore & Required<Pick<IndexStore, "listEventsSince" | "getSessionFold" | "putSessionFold">>;
const canFold = (index: IndexStore): index is FoldStore => !!(index.listEventsSince && index.getSessionFold && index.putSessionFold);

/**
 * A session's stored events folded (SessionState), for sessionOf. With a
 * store that keeps folds: from the saved fold plus the events stored or
 * stamped after it, when one applies, else from all events; the fold is then
 * saved again, up to FOLD_LAG_MS (and the last prompt) behind the newest event.
 * `events` (all of them, in time order) is set when the state needs them (see
 * sessionOf); `read` is what was read from the store; `seq`, for a simple
 * state, the store's sequence number it covers; `mark` says how far the store
 * was read (storedSince). Undefined: no events.
 */
async function foldStoredSession(index: IndexStore, id: string, prev: Session | undefined, rebuild: boolean): Promise<{ state: SessionState; events?: AgentEvent[]; read: AgentEvent[]; seq?: number; mark: number } | undefined> {
  const all = (events: AgentEvent[], mark = events.length) => {
    const state = sessionState();
    for (const e of events) foldInto(state, e);
    return { state, events, read: events, mark };
  };
  if (!canFold(index)) {
    const events = await index.listEvents(id);
    return events.length ? all(byTime(events)) : undefined;
  }
  let saved = rebuild || !prev ? undefined : readFold(await index.getSessionFold(id));
  let tail = saved ? await index.listEventsSince(id, { seq: saved.seq, ts: saved.upTo }) : undefined;
  // Stamped before the fold's end: it belongs in the middle of what was folded.
  if (saved && tail!.events.length && tail!.events[0]!.ts < saved.upTo) saved = undefined;
  if (!saved) tail = await index.listEventsSince(id, { seq: 0, ts: -Infinity });
  const { events, seq } = tail!;
  if (!saved && !events.length) {
    await index.putSessionFold(id, undefined);
    return undefined;
  }
  const state = saved?.state ?? sessionState();
  let lastPrompt = state.lastPromptTs;
  for (const e of events) if (isRealPrompt(e)) lastPrompt = e.ts;
  const lastTs = Math.max(state.lastTs ?? -Infinity, events.at(-1)?.ts ?? -Infinity);
  const from = saved?.upTo ?? -Infinity;
  const upTo = Math.max(from, Math.min(lastTs - FOLD_LAG_MS, lastPrompt === undefined ? Infinity : lastPrompt - PROMPT_SLACK_MS));
  let i = 0;
  for (; i < events.length && events[i]!.ts <= upTo; i++) foldInto(state, events[i]!);
  if (state.simple && (!saved || i > 0 || seq !== saved.seq || upTo !== from)) await index.putSessionFold(id, serialize({ v: foldStamp(), seq, upTo, state } satisfies SavedFold));
  for (; i < events.length; i++) foldInto(state, events[i]!);
  if (state.simple) return { state, read: events, seq, mark: seq };
  // Spans or enrichment: sessionOf needs every event, and no fold is kept.
  await index.putSessionFold(id, undefined);
  if (!saved) return { state, events, read: events, mark: seq };
  const whole = await index.listEventsSince(id, { seq: 0, ts: -Infinity });
  return all(whole.events, whole.seq);
}

// ---------------------------------------------------------------- backfill
//
// backfill → sinks. A sink gets each event the import stores, once, with the
// current rows of the sessions the batch touches (stripped for a metadata sink,
// as in spool ingest). Events the store already held are not sent: a live
// capture path stored them and the spool path sends those.
//
// Per sink and transcript source (a file the adapter reports, else the adapter),
// a cursor says whether the sink has what the index stored from it: the file's
// mtime, as the import's own cursor (SINK_CURRENT for an adapter with no files).
// A sink whose cursor says so gets only what this run inserts. Any other value
// means it is behind: the file is read again for it, even when the index has it
// all, and the sink gets every event read (ids are deterministic, so one it had
// is the same span or row again). A sink falls behind when a send fails, when
// events are stored while it backs off, and for the length of a run: its cursor
// is SINK_BEHIND from before the first event is stored until the sink has
// acknowledged the source's last one, so a run that dies in between is made up
// for by the next. A failed sink never stops the import.
//
// A sink that sends its session record only with session.end (otlp) has the
// record refreshed (writeOpenSessions) for sessions that got events without one:
// a transcript read after the session's end changes its totals.
//
// Sends wait until the sessions are folded: at the end of the run, and whenever
// SINK_QUEUE_EVENTS are waiting. With sinks, one import runs at a time (a lock,
// paths.sinkLock): what a sink is owed is what this process inserted, which
// holds only while no other process inserts from the same files.

export interface BackfillOptions {
  config: Config;
  index: IndexStore;
  blobs: BlobStore;
  /** Adapters whose backfill() to run. */
  adapters: Adapter[];
  /** Sinks that get the events this import stores. */
  sinks?: Sink[];
  env?: NodeJS.ProcessEnv;
  since?: number;
  /**
   * Read no further source files (after the first) once Date.now() passes this (ms epoch); they count in
   * `pendingFiles`. With a deadline the cursors of each file read commit as it ends, so a run killed at its
   * deadline keeps what it read, and git work (a session's start repo state) left past it is deferred.
   */
  deadline?: number;
  /** On abort, stop before the next event: the files read through commit, the one part way is read again next time. */
  signal?: AbortSignal;
  /** Called as the import goes: source files read so far and events stored, for the agent being read. */
  onProgress?: (p: BackfillProgress) => void;
  now?: () => number;
  /**
   * Only with sinks: the cross-process lock one import holds while it stores and sends
   * (default: paths(env).sinkLock; wait 30 s, or not at all with a `deadline`). false = no lock.
   */
  lock?: false | (LockOptions & { path?: string });
}

export interface BackfillProgress {
  agent: string;
  /** Changed source files read so far, over every agent. */
  files: number;
  /** Events stored so far, over every agent. */
  events: number;
}

export interface BackfillResult {
  /** Events newly inserted. */
  events: number;
  /** Backfilled prompts/replies dropped because a live capture already had them. */
  duplicates: number;
  sessions: number;
  excluded: number;
  errors: IngestError[];
  agents: { agent: string; events: number; error?: string }[];
  /** Changed source files left unread because `deadline` passed or `signal` aborted (0 otherwise). */
  pendingFiles: number;
  /** Sessions whose start repo state was left for an ingest without a deadline. Unset when none. */
  deferred?: number;
  /** Per sink, what this import sent it. Absent without sinks. */
  sinks?: SinkReport[];
  /** Another import was storing and sending to the sinks: this one read nothing. */
  busy?: true;
}

/** Thrown by the `changed` callback of a backfill that is out of time: the adapter's walk of its source files ends there. */
export class BackfillStop extends Error {
  constructor() {
    super("backfill out of time");
  }
}

/** Cursor keys for one backfill source file: size, mtime (floored ms) and the `since` it was read with. */
export const backfillCursorKey = (agent: string, path: string, field: "size" | "mtime" | "since"): string => `backfill:${agent}:${path}#${field}`;

/** A file a backfill read through, to mark read. `whole`: all of its events were imported, so its cursors record no window. */
interface FileCursor {
  agent: string;
  file: BackfillFile;
  whole: boolean;
}

/**
 * A sink's cursor for one transcript source: a file a backfill reports, else
 * the adapter. It holds the file's mtime (floored ms) once the sink has every
 * event the index stored from the file as it was then, SINK_CURRENT for an
 * adapter with no files, and SINK_BEHIND while it is owed some.
 */
export const sinkBackfillKey = (sink: string, agent: string, path?: string): string => sinkCursorKey(sink, path === undefined ? `backfill:${agent}` : `backfill:${agent}:${path}`);
/** Never a file's mtime, nor 0 (a source the sink has not seen). */
export const SINK_BEHIND = 1;
export const SINK_CURRENT = 2;
/** Events waiting for the sinks before an import folds its sessions and sends them, mid-run. */
const SINK_QUEUE_EVENTS = SINK_CHECKPOINT_EVENTS;

/** One transcript source being read, for the sinks. */
interface SinkSource {
  /** Cursor name after the sink's: `backfill:<agent>[:<path>]`. */
  name: string;
  key: (sink: Sink) => string;
  /** What a sink's cursor holds once it has everything stored from this source. */
  current: number;
  /** Sinks sent to from this source → true: every event read (the sink is behind); false: only what this run inserts. */
  takes: Map<Sink, boolean>;
  /** Events waiting to be sent, per sink. */
  queue: Map<Sink, AgentEvent[]>;
  /** Sinks owed events of this source that they were not sent: marked SINK_BEHIND. */
  owed: Set<Sink>;
  /** Fully read. */
  done: boolean;
}

/**
 * Imports historical sessions from each adapter's local transcripts, with the
 * same redaction, metadata and exclusion rules as spool ingest. Prompts and
 * replies a live path (hook, plugin, OTel) already captured for the session
 * are skipped, since they share no natural id with the transcript copy. The
 * events it stores go to the sinks (see "backfill → sinks" above).
 */
export async function backfill(opts: BackfillOptions): Promise<BackfillResult> {
  const r = await backfillTranscripts(opts);
  // Read every changed file, not turned away by another import: the index is as new as the transcripts.
  if (!r.busy && !r.pendingFiles) recordLastIngest(paths(opts.env ?? process.env).root, version());
  return r;
}

async function backfillTranscripts(opts: BackfillOptions): Promise<BackfillResult> {
  const env = opts.env ?? process.env;
  if (!opts.sinks?.length || opts.lock === false) return backfillLocked(opts, env, () => {});
  const lo = opts.lock ?? {};
  const lockPath = lo.path ?? paths(env).sinkLock;
  mkdirSync(dirname(lockPath), { recursive: true });
  // A budgeted read does not wait: the import holding the lock is reading the same transcripts.
  const waits = lo.waitMs !== undefined || opts.deadline === undefined;
  let lock: Lock;
  try {
    lock = await acquireLock(lockPath, waits ? lo : { ...lo, waitMs: 0 });
  } catch (e) {
    if (!(e instanceof LockBusyError)) throw e;
    const holder = e.holder ? `pid ${e.holder.pid}` : "another process";
    const errors = waits ? [{ message: `transcripts not read: another import (${holder}) is sending to the sinks; run this again when it is done` }] : [];
    return { events: 0, duplicates: 0, sessions: 0, excluded: 0, errors, agents: [], pendingFiles: 0, busy: true };
  }
  try {
    return await backfillLocked(opts, env, () => lock.assertHeld());
  } finally {
    lock.release();
  }
}

/** `fence` throws when this run no longer owns the sink lock; called before every sink send and sink cursor write. */
async function backfillLocked(opts: BackfillOptions, env: NodeJS.ProcessEnv, fence: () => void): Promise<BackfillResult> {
  const { config, index, blobs } = opts;
  const now = opts.now ?? Date.now;
  const result: BackfillResult = { events: 0, duplicates: 0, sessions: 0, excluded: 0, errors: [], agents: [], pendingFiles: 0 };
  await markFreshStore(index);
  const error = (e: IngestError) => {
    if (result.errors.length < MAX_ERRORS) result.errors.push(e);
  };
  const profileFor = profileCache(config, env, (e) => result.errors.push(e));
  const base = profileFor(undefined);
  const metadata = base.config.capture.mode === "metadata";
  // Blobs are redacted with the user-level profile: backfill can't know an event's cwd before normalizing it.
  // Puts write behind and are flushed before the rows that reference them.
  const blobBatch = blobs.batch?.();
  const blobStore = blobBatch ?? blobs;
  const ctx = normalizeContext(base, blobStore, metadata);
  const copies = copyFilter(index);
  const durations = toolDurationFiller(index);
  // Sessions a hook call saw with CODING_SH_DISABLE set stay out of the import too.
  const paused = readDisabledSessions(paths(env).spool);
  // Sessions to recompute: those that received new events, plus every session
  // of a file read for the first time (so sessions imported before file cursors
  // existed get recomputed once) or of an adapter that reports no files.
  const touched = new Set<string>();
  const since = opts.since ?? 0;
  // File cursors to commit once the events they cover are stored and their sessions recomputed.
  const fileCursors: FileCursor[] = [];
  /** Changed files read so far (the deadline only defers files after the first). */
  let accepted = 0;

  const linker = childLinker(index);
  const aborted = () => !!opts.signal?.aborted;
  // Past the deadline or stopped, a session's start repo state waits for an ingest without one (ingest-deferred.ts).
  const deferring = canDefer(index);
  const gitLate = () => deferring && (aborted() || (opts.deadline !== undefined && Date.now() >= opts.deadline));
  const repoSkipped = new Set<string>();
  let deferred = 0;
  const repo = repoResolver({ stop: gitLate, skipped: (id) => repoSkipped.add(id) });
  const deferRepos = async () => {
    if (!repoSkipped.size) return;
    if (await addDeferred(index, { repos: repoSkipped })) deferred += repoSkipped.size;
    repoSkipped.clear();
  };
  const byId = new Map(opts.adapters.map((a) => [a.id, a]));
  const versionFor = (agent: string) => parseVersionFor(byId, agent);
  const updated = new Set<string>();
  const onFoldError = (f: FoldFailure) => error({ message: foldFailureMessage(f) });
  const recompute = async () => {
    await recomputeSessions(index, touched, { linker, repo, versionFor, onFoldError }, (id) => updated.add(id));
    touched.clear();
  };
  /** Marks files read: mtime last, it is what says a file was read. A file read whole records no window. */
  const setFileCursors = async (list: FileCursor[]) => {
    for (const { agent, file, whole } of list) {
      await index.setCursor(backfillCursorKey(agent, file.path, "size"), file.size);
      await index.setCursor(backfillCursorKey(agent, file.path, "since"), whole ? 0 : since);
      await index.setCursor(backfillCursorKey(agent, file.path, "mtime"), Math.floor(file.mtimeMs));
    }
  };
  // With a deadline (a read's tail import, which its parent kills at the deadline) each file commits as it
  // ends, with the sessions it touched folded first; without one they commit at the end, a few thousand
  // to a transaction (a commit per file took over a minute for a 90,000-file projects dir).
  const perFile = opts.deadline !== undefined;

  // ---- sinks (see "backfill → sinks" above). Nothing below runs without one.
  const sinkStates = await sinkStatesFor(index, opts.sinks ?? [], now);
  /** Sources read in this run that a sink still has events or a cursor to get for, in read order. */
  let sources: SinkSource[] = [];
  /** The source the events now being yielded come from. */
  let src: SinkSource | undefined;
  let queued = 0;
  const markBehind = async (s: SinkSource, sink: Sink) => {
    fence();
    await index.setCursor(s.key(sink), SINK_BEHIND);
  };
  /** `sink` did not get events of `s` it should have: behind on it until a later run reads the source again. */
  const owe = async (s: SinkSource, sink: Sink) => {
    s.takes.delete(sink);
    s.queue.delete(sink);
    if (s.owed.has(sink)) return;
    s.owed.add(sink);
    await markBehind(s, sink);
  };
  /**
   * A source about to be read. `had`: what the cursor of a sink that has all the index
   * stored from it holds; `at`: each sink's cursor now; `reading`: the index may get new
   * events from it. Undefined when no sink has anything to get from it.
   */
  const openSource = async (agent: string, path: string | undefined, o: { current: number; had: number; at: Map<Sink, number>; reading: boolean }): Promise<SinkSource | undefined> => {
    const s: SinkSource = { name: path === undefined ? `backfill:${agent}` : `backfill:${agent}:${path}`, key: (sink) => sinkBackfillKey(sink.name, agent, path), current: o.current, takes: new Map(), queue: new Map(), owed: new Set(), done: false };
    for (const [sink, at] of o.at) {
      if (at !== o.had) s.takes.set(sink, true);
      else if (o.reading) {
        // Behind from before anything new is stored until it has it: a run that dies in between owes it.
        await markBehind(s, sink);
        s.takes.set(sink, false);
      }
    }
    if (!s.takes.size && !o.reading) return undefined;
    sources.push(s);
    return s;
  };
  /** Each listening sink's cursor for a source. */
  const sinkCursors = async (agent: string, path?: string): Promise<Map<Sink, number>> => {
    const at = new Map<Sink, number>();
    for (const [sink, state] of sinkStates) if (!state.failed) at.set(sink, await index.getCursor(sinkBackfillKey(sink.name, agent, path)));
    return at;
  };
  /** A flushed batch of `from` (`stored` of its events were new): queued for the sinks that take it. */
  const enqueue = async (from: SinkSource, batch: AgentEvent[], fresh: AgentEvent[] | undefined, stored: number) => {
    for (const [sink, state] of sinkStates) {
      const all = from.takes.get(sink);
      if (all === undefined || state.failed) {
        // Not sent to (it backs off, or a send failed in this run): owed what it would have got.
        if (all ? batch.length : stored) await owe(from, sink);
        continue;
      }
      const list = all ? batch : fresh!;
      if (!list.length) continue;
      const q = from.queue.get(sink);
      if (q) q.push(...list);
      else from.queue.set(sink, [...list]);
      queued += list.length;
    }
  };
  /** Ids each sink was sent in this run: a sink behind on a source gets every event read, and the same id can be read twice. */
  const sentIds = new Map<Sink, Set<string>>();
  /** Folds the sessions that got events, sends what is queued, and moves the cursor of each sink that now has a whole source. */
  const deliver = async () => {
    if (!sources.length) return;
    await recompute();
    for (const [sink, state] of sinkStates) {
      const size = sinkBatchSize(config, sink);
      const meta = sink.mode === "metadata";
      const sent: SinkSource[] = [];
      /** Sessions sent events here with no session.end among them → their latest event. */
      const open = new Map<string, number>();
      const ended = new Set<string>();
      for (const s of sources) {
        const waiting = s.queue.get(sink);
        if (!waiting) continue;
        s.queue.delete(sink);
        let seen = sentIds.get(sink);
        if (!seen) sentIds.set(sink, (seen = new Set()));
        const events = waiting.filter((e) => !seen.has(e.id) && !!seen.add(e.id));
        const send = { now, fence, error: (message: string) => error({ sink: sink.name, source: s.name, message }) };
        for (let i = 0; i < events.length && !state.failed; i += size) {
          const batch = events.slice(i, i + size);
          const sessions = await sessionsFor(index, batch);
          if (!(await sinkSend(index, sink, state, () => sink.write(meta ? batch.map(toMetadata) : batch, meta ? sessions.map(sessionToMetadata) : sessions, blobStore), send))) break;
          state.sent += batch.length;
          for (const e of batch) {
            open.set(e.sessionId, Math.max(open.get(e.sessionId) ?? -Infinity, e.ts));
            if (e.kind === "session.end") ended.add(e.sessionId);
          }
        }
        if (state.failed) await owe(s, sink);
        else sent.push(s);
      }
      for (const id of ended) open.delete(id);
      if (!state.failed && sink.writeOpenSessions && open.size) {
        const rows: OpenSession[] = [];
        for (const [id, lastEventAt] of open) {
          const session = await index.getSession(id);
          if (session) rows.push({ session: meta ? sessionToMetadata(session) : session, lastEventAt });
        }
        const send = { now, fence, error: (message: string) => error({ sink: sink.name, message }) };
        for (let i = 0; i < rows.length; i += size) if (!(await sinkSend(index, sink, state, () => sink.writeOpenSessions!(rows.slice(i, i + size), blobStore), send))) break;
        // Their events went out, the records that total them did not: sent again with the events.
        if (state.failed) for (const s of sent) await owe(s, sink);
      }
      // A source read to its end whose events the sink has (or that had none for it).
      for (const s of sources) {
        if (!s.done || !s.takes.has(sink)) continue;
        s.takes.delete(sink);
        fence();
        await index.setCursor(s.key(sink), s.current);
      }
    }
    sources = sources.filter((s) => !s.done);
    queued = 0;
  };

  for (const adapter of opts.adapters) {
    if (!adapter.backfill) continue;
    const report = { agent: adapter.id, events: 0 } as BackfillResult["agents"][number];
    result.agents.push(report);
    // Out of time before the adapter starts, with an earlier one having read a file (a run always makes
    // progress): its first step can be a scan of tens of thousands of files, which no later check could cut
    // short. It stays for the next run; one file stands for what was not looked at, so the caller starts a
    // background ingest.
    // Stopped (Ctrl-C): one file stands for every adapter left (none more when the stop cut a file short).
    if (aborted()) {
      if (!result.pendingFiles) result.pendingFiles = 1;
      break;
    }
    if (accepted > 0 && opts.deadline !== undefined && Date.now() >= opts.deadline) {
      result.pendingFiles++;
      continue;
    }
    let pending: AgentEvent[] = [];
    const flush = async () => {
      if (!pending.length) return;
      const batch = await durations(pending);
      durations.settle(); // stored next: a later start can no longer fill these in place
      pending = [];
      await blobBatch?.flush();
      // Per session, so a session is recomputed only when it actually gained rows.
      const bySession = new Map<string, AgentEvent[]>();
      for (const e of batch) {
        const list = bySession.get(e.sessionId);
        if (list) list.push(e);
        else bySession.set(e.sessionId, [e]);
      }
      // With a sink that gets only what is new, which events the store lacked matters: putEvents
      // counts them, so each is put by itself (in one transaction when the store has them).
      const from = src;
      const fresh: AgentEvent[] | undefined = from && [...from.takes.values()].includes(false) ? [] : undefined;
      // One transaction for the batch: a commit per session (a projects dir holds tens of thousands of
      // subagent transcripts, each its own session) rewrote the same index and search pages each time.
      const put = await inTransaction(index, async () => {
        const out: { id: string; inserted: number; timed: boolean }[] = [];
        for (const [id, events] of bySession) {
          let inserted: number;
          if (fresh) {
            const before = fresh.length;
            for (const e of events) if ((await index.putEvents([e])).inserted) fresh.push(e);
            inserted = fresh.length - before;
          } else ({ inserted } = await index.putEvents(events));
          // A model call a hook stored first, from part of the response, has no timing: this copy read all of it.
          const timed = !!index.fillCallTiming && inserted < events.length && (await index.fillCallTiming(events)).length > 0;
          out.push({ id, inserted, timed });
        }
        return out;
      });
      let stored = 0;
      for (const { id, inserted, timed } of put) {
        if (inserted || timed) touched.add(id);
        stored += inserted;
        result.events += inserted;
        report.events += inserted;
      }
      if (from) {
        await enqueue(from, batch, fresh, stored);
        if (queued >= SINK_QUEUE_EVENTS) await deliver();
      }
      opts.onProgress?.({ agent: adapter.id, files: accepted, events: result.events });
    };
    /** The source being read has yielded its last event. */
    const endSource = async () => {
      if (!src) return;
      await flush();
      src.done = true;
      src = undefined;
    };
    // Whether events now being yielded come from a file this adapter reported as
    // read for the first time; undefined = the adapter reports no files.
    let firstRead: boolean | undefined;
    let files: BackfillFile[] = [];
    /** The changed file being read: its cursors wait until it is read through. */
    let reading: BackfillFile | undefined;
    /** A changed fingerprint of the whole store (`BackfillFile.covers`): its cursors wait for the walk to end with no file left. */
    let cover: BackfillFile | undefined;
    /** The walk left a file it was asked about for lateness. */
    let left = false;
    /**
     * Files read whole although a window was given (`BackfillOpts.whole`): their cursors record no window.
     * A store's cover always records the window: the walk may have cut other files by it.
     */
    const wholeFiles = new Set<BackfillFile>();
    const whole = (f: BackfillFile) => {
      if (reading && reading.path === f.path) wholeFiles.add(reading);
    };
    const cursorsOf = (list: BackfillFile[]): FileCursor[] => list.map((file) => ({ agent: adapter.id, file, whole: wholeFiles.has(file) }));
    /** Commits the files read through so far, with the sessions they touched. */
    const commitFiles = async () => {
      reading = undefined;
      if (!files.length) return;
      await flush();
      await blobBatch?.flush();
      await recompute();
      const done = cursorsOf(files);
      files = [];
      await inTransaction(index, async () => {
        await deferRepos();
        await setFileCursors(done);
      });
    };
    const changed = async (f: BackfillFile): Promise<boolean> => {
      await endSource();
      if (perFile) await commitFiles();
      reading = undefined;
      if (aborted()) {
        result.pendingFiles++;
        throw new BackfillStop();
      }
      const key = (field: "size" | "mtime" | "since") => backfillCursorKey(adapter.id, f.path, field);
      const [size, mtime, readSince] = await Promise.all([index.getCursor(key("size")), index.getCursor(key("mtime")), index.getCursor(key("since"))]);
      const seen = mtime > 0;
      const current = Math.floor(f.mtimeMs);
      // Unchanged, and last read with a window at least as wide as this one.
      const unchanged = seen && size === f.size && mtime === current && readSince <= since;
      // A sink that lacks what the index stored from the file has it read again.
      const at = sinkStates.size ? await sinkCursors(adapter.id, f.path) : undefined;
      const behind = at !== undefined && [...at.values()].some((c) => c !== mtime);
      const late = opts.deadline !== undefined && Date.now() >= opts.deadline;
      if (unchanged && !behind) {
        // A store nothing changed in since a walk read all of it: the walk is skipped, so nothing waits for it.
        if (!late || f.covers) return false;
        // Out of time on a file nothing changed in: the adapter's walk over the files left is not worth waiting
        // for (a projects dir can hold tens of thousands). Stop it; one file stands for the ones not looked at.
        result.pendingFiles++;
        throw new BackfillStop();
      }
      // Out of time (after reading one, so every run makes progress): left for the next backfill, which finds it still changed.
      if (late && accepted > 0) {
        if (!unchanged) result.pendingFiles++;
        left = true;
        return false;
      }
      if (at) src = await openSource(adapter.id, f.path, { current, had: mtime, at, reading: !unchanged });
      if (f.covers) {
        // Not a file read (the first file after it is, out of time or not): its cursors wait for the walk.
        if (!unchanged) cover = f;
        return true;
      }
      accepted++;
      firstRead = unchanged ? false : !seen;
      // Read only for a sink: the index's own cursors stay as they are.
      if (!unchanged) {
        files.push(f);
        reading = f;
      }
      opts.onProgress?.({ agent: adapter.id, files: accepted, events: result.events });
      return true;
    };
    const adapterOpts = opts.since !== undefined ? { since: opts.since, changed, whole } : { changed };
    try {
      let stop = false;
      for await (const e of adapter.backfill(ctx, adapterOpts)) {
        if (aborted()) {
          stop = true;
          break;
        }
        const ev = backfillEvent(e, profileFor, metadata, env);
        if (typeof ev === "string") {
          if (ev === "excluded") result.excluded++;
          else error({ message: `${adapter.id}: ${ev}` });
          continue;
        }
        if (paused.has(ev.sessionId)) {
          result.excluded++;
          continue;
        }
        if (await copies.isCopy(ev)) {
          result.duplicates++;
          continue;
        }
        // Read from no file (an adapter that reports none): the adapter is the source.
        if (!src && sinkStates.size) src = await openSource(adapter.id, undefined, { current: SINK_CURRENT, had: SINK_CURRENT, at: await sinkCursors(adapter.id), reading: true });
        pending.push(ev);
        if (firstRead !== false) touched.add(ev.sessionId);
        if (pending.length >= PUT_BATCH) await flush();
      }
      if (stop) {
        // Stopped part way through a file: what it yielded is stored (ids make a re-read idempotent), its
        // cursors are not, so the next run reads it again. Its source stays open: the sinks stay behind on it.
        if (reading) {
          files = files.filter((f) => f !== reading);
          result.pendingFiles++;
        }
        await flush();
        src = undefined;
      } else {
        await flush();
        await endSource();
        // The walk read every changed file it asked about: the store's fingerprint now stands for them. Its
        // cursors follow theirs, so a run killed before they are all in finds the store changed again.
        if (cover && !left) files.push(cover);
      }
      fileCursors.push(...cursorsOf(files));
    } catch (err) {
      if (err instanceof BackfillStop) {
        // Not a failure: what was read is stored and its cursors are set, as at the end of a whole walk.
        await flush();
        await endSource();
        fileCursors.push(...cursorsOf(files));
        continue;
      }
      await flush().catch(() => {});
      // Cut short: its sinks stay behind on it.
      src = undefined;
      report.error = (err as Error).message;
      result.errors.push({ message: `${adapter.id}.backfill failed: ${report.error}` });
    }
  }
  // Blobs whose events were all dropped: renamed into place (unreferenced, gc removes them) rather than left as temp files.
  await blobBatch?.flush();
  await recompute();
  for (const id of await linker.apply()) updated.add(id);
  await deferRepos();
  // A few thousand files to a transaction: a commit per cursor took over a minute for a 90,000-file projects dir.
  for (let i = 0; i < fileCursors.length; i += CURSOR_BATCH) {
    await inTransaction(index, () => setFileCursors(fileCursors.slice(i, i + CURSOR_BATCH)));
  }
  // After the rows are linked and the index's cursors are in: a sink's cursor never runs ahead of them.
  // Stopped (Ctrl-C): nothing is sent; the sinks stay behind on what this run read, for the next.
  if (!aborted()) await deliver();
  if (deferred) result.deferred = deferred;
  result.sessions = updated.size;
  if (sinkStates.size) result.sinks = sinkReports(sinkStates);
  if (result.events > BULK_WRITE_EVENTS) await Promise.all([index.checkpoint?.(), blobs.checkpoint?.()]);
  return result;
}

/**
 * A backfilled event in stored form (source "transcript" unless the adapter
 * set one, redacted, metadata-stripped, priced), the form a live copy was
 * stored in; "excluded" for a capture.exclude cwd, or why it is invalid.
 */
export function backfillEvent(e: AgentEvent, profileFor: (cwd: string | undefined) => CaptureProfile, metadata: boolean, env: NodeJS.ProcessEnv): AgentEvent | string {
  const problem = validEvent(e);
  if (problem) return problem;
  const profile = profileFor(e.cwd);
  if (e.cwd && isExcluded(e.cwd, profile.config.capture.exclude, env)) return "excluded";
  return finishEvent(e.source === undefined ? { ...e, source: "transcript" } : e, profile, metadata);
}

async function sessionsFor(index: IndexStore, batch: AgentEvent[]): Promise<Session[]> {
  const out: Session[] = [];
  for (const id of new Set(batch.map((e) => e.sessionId))) {
    const s = await index.getSession(id);
    if (s) out.push(s);
  }
  return out;
}

/** Redacts text blobs (utf-8); binary data is stored as-is. */
function redactBlob(data: string | Uint8Array, redactor: Redactor, tally?: RedactionTally): string | Uint8Array {
  if (typeof data === "string") return redactor.string(data, tally);
  let text: string;
  try {
    text = utf8.decode(data);
  } catch {
    return data;
  }
  const clean = redactor.string(text, tally);
  return clean === text ? data : clean;
}
