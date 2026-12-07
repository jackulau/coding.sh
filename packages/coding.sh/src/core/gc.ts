// Garbage collection: mark-and-sweep of unreferenced blobs, plus removal of
// spool files every consumer (local index and each sink) has fully read.
//
// Retention: blobs held only by tool.end events older than
// retention.toolOutputDays (full tool output, file reads) count as
// unreferenced; the event and its truncated inline output stay. Diffs, eval
// tasks, bundles and run artifacts are never expired. The judge verdict cache
// is size-capped (oldest-used entries first).
//
// A proxied model call's request document points at its message pages and
// message blobs (proxy/blocks.ts) rather than its event: those are marked by
// reading the documents of the calls marked `requestPaged`. An OTel model
// call's source span stores its input history the same way (otel/raw.ts): the
// event marked `rawPaged` points at it, and its blocks are marked likewise.
// gc reads the stored bytes, not the read view's (storedBlobs). The proxy and
// serve skip putting a block they put a few minutes ago; before gc deletes a
// blob it sets the index's delete mark (proxy/blocks.ts markDeletes), so they
// check those blocks against the store again.
//
// Safety: blobs younger than `minBlobAgeMs` are never swept, so an ingest that
// has stored a blob but not yet committed the event referencing it is safe.
// Dedupe hits refresh a blob's mtime (FsBlobStore), extending the same guard.
// That guard alone has a gap: an ingest that dedupes onto an OLD unreferenced
// blob between the sweep's stat and its delete would commit an event pointing
// at a deleted blob. So a real (non-dry) run holds the ingest lock
// (core/lock.ts) across the blob mark+sweep and the spool phase; a spool file
// is then never deleted mid-read either, nor while hooks still append to it
// (the current UTC day). Deleting a spool file also resets its cursors, so a
// file recreated at the same path is read from the start.
import { existsSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { BlobRef } from "../schema/index.ts";
import type { BlobStore, Config, IndexStore } from "./types.ts";
import { paths } from "./paths.ts";
import { bundleBlobs, runBlobs, taskBlobs } from "../store/common.ts";
import { markDeletes, requestBlobRefs } from "../proxy/blocks.ts";
import { rawBlobRefs, storedBlobs } from "../otel/raw.ts";
import { gcJudgeCache, type JudgeCacheGcResult } from "../judge/cache.ts";
import { gcLlmCache, type LlmCacheGcResult } from "../llmcache/store.ts";
import { sinkCursorKey, spoolInFlightKeys } from "./ingest.ts";
import { acquireLock, type Lock, type LockOptions } from "./lock.ts";
import { listSpoolFiles, rawFilesOf, spoolFileDay, type SpoolFile } from "./spool-read.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** An unreferenced raw side file younger than this may belong to a hook between its two writes. */
const MIN_ORPHAN_RAW_AGE_MS = 3_600_000;

export interface GcOptions {
  index: IndexStore;
  blobs: BlobStore;
  config: Config;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  spoolDir?: string;
  now?: number;
  /** Unreferenced blobs younger than this are kept (default 1 day). */
  minBlobAgeMs?: number;
  /** Judge cache dir (default paths(env).judgeCache); false skips it. */
  judgeCacheDir?: string | false;
  /** Judge cache size cap in bytes (default 256 MB). */
  judgeCacheMaxBytes?: number;
  /** Recorded model calls (default paths(env).llmCache, see src/llmcache); false skips it. */
  llmCacheDir?: string | false;
  /** LLM cache size cap in bytes (default 1 GB). */
  llmCacheMaxBytes?: number;
  /** Also reclaim index space (IndexStore.compact) when not a dry run. */
  compact?: boolean;
  /**
   * The ingest lock held across the blob and spool phases of a real run
   * (default: `<spoolDir>/.ingest.lock`, wait 30 s, taken only when the spool
   * dir exists). false = no lock (the caller serializes ingest and gc itself).
   */
  lock?: false | (LockOptions & { path?: string });
}

export interface GcResult {
  dryRun: boolean;
  blobs: {
    scanned: number;
    referenced: number;
    /** Unreferenced and old enough: deleted (or would be, in a dry run). */
    deleted: number;
    /** Compressed bytes freed (or that would be). */
    bytes: number;
    /** Unreferenced but younger than minBlobAgeMs. */
    skippedYoung: number;
    /** Unreferenced, but the store can't report age, so kept to be safe. */
    skippedNoAge: number;
    /** Referenced only by tool output older than retention.toolOutputDays (counted in deleted when swept). */
    expired: number;
    /** Orphan temp files of interrupted blob writes older than minBlobAgeMs, removed (or that would be). */
    tmpFiles: number;
    /** Their bytes (not counted in `bytes`). */
    tmpBytes: number;
  };
  judgeCache?: JudgeCacheGcResult;
  /** Absent when the llm cache holds nothing. */
  llmCache?: LlmCacheGcResult;
  /** True when the index was compacted. */
  compacted?: boolean;
  /** Small blob files moved into the blob store's pack by --compact (file store only). */
  blobsPacked?: number;
  /** --compact could not finish rewriting the blob pack: another process held a read on it. Absent otherwise. */
  blobPackHeld?: boolean;
  spool: {
    scanned: number;
    deleted: number;
    bytes: number;
    /** Side files (large raw payloads) removed: with their spool file, or unreferenced and older than keepSpoolDays. */
    rawFiles: number;
    /** The unreferenced side files among them, relative to the spool dir. Absent when there are none. */
    orphans?: string[];
  };
}

type Stat = { size: number; mtimeMs: number };
type DeleteIfOlder = (ref: BlobRef, opts: { olderThanMs: number; now?: number }) => Promise<number | "kept" | undefined>;
type SweepTmp = (opts: { olderThanMs: number; now?: number; dryRun?: boolean; files?: string[] }) => Promise<{ files: number; bytes: number }>;
/** FsBlobStore.list: sets seen.tmp to the temp files its walk passed (other stores ignore the argument). */
type ListSeeing = (opts: { seen: { tmp?: string[] } }) => AsyncIterable<BlobRef>;
type StatFn = (ref: BlobRef) => Promise<Stat | undefined>;
type CompactBlobs = () => Promise<{ packed: number; readerHeld: boolean }>;

/** Optional capability: stores that can report blob age implement stat(ref). */
function statOf(blobs: BlobStore): StatFn | undefined {
  const s = (blobs as BlobStore & { stat?: StatFn }).stat;
  return typeof s === "function" ? s.bind(blobs) : undefined;
}

export async function gc(opts: GcOptions): Promise<GcResult> {
  opts = { ...opts, blobs: storedBlobs(opts.blobs) };
  const { index } = opts;
  const dryRun = opts.dryRun ?? false;
  const now = opts.now ?? Date.now();
  const minAge = opts.minBlobAgeMs ?? DAY;
  const result: GcResult = {
    dryRun,
    blobs: { scanned: 0, referenced: 0, deleted: 0, bytes: 0, skippedYoung: 0, skippedNoAge: 0, expired: 0, tmpFiles: 0, tmpBytes: 0 },
    spool: { scanned: 0, deleted: 0, bytes: 0, rawFiles: 0 },
  };

  const spoolDir = opts.spoolDir ?? paths(opts.env ?? process.env).spool;
  let lock: Lock | undefined;
  if (!dryRun && opts.lock !== false && existsSync(spoolDir)) {
    const lo = opts.lock ?? {};
    lock = await acquireLock(lo.path ?? join(spoolDir, ".ingest.lock"), lo);
  }
  try {
    await sweepBlobs(opts, result, now, minAge, lock);
    await sweepSpool(opts, result, now, spoolDir, lock);
  } finally {
    lock?.release();
  }

  // ---- judge cache
  const jdir = opts.judgeCacheDir ?? paths(opts.env ?? process.env).judgeCache;
  if (jdir !== false) {
    const jopts: { dryRun: boolean; maxBytes?: number } = { dryRun };
    if (opts.judgeCacheMaxBytes !== undefined) jopts.maxBytes = opts.judgeCacheMaxBytes;
    result.judgeCache = await gcJudgeCache(jdir, jopts);
  }
  const ldir = opts.llmCacheDir ?? paths(opts.env ?? process.env).llmCache;
  if (ldir !== false) {
    const l = await gcLlmCache(ldir, { dryRun, ...(opts.llmCacheMaxBytes !== undefined ? { maxBytes: opts.llmCacheMaxBytes } : {}) });
    if (l.scanned) result.llmCache = l;
  }

  if (opts.compact && !dryRun && index.compact) {
    await index.compact();
    result.compacted = true;
  }
  const compactBlobs = (opts.blobs as BlobStore & { compact?: CompactBlobs }).compact;
  if (opts.compact && !dryRun && typeof compactBlobs === "function") {
    const c = await compactBlobs.call(opts.blobs);
    result.blobsPacked = c.packed;
    if (c.readerHeld) result.blobPackHeld = true;
  }
  return result;
}

async function sweepBlobs(opts: GcOptions, result: GcResult, now: number, minAge: number, lock: Lock | undefined): Promise<void> {
  const { index, blobs, config, dryRun } = opts;
  // ---- blobs: mark
  const referenced = new Set<BlobRef>();
  for await (const ref of index.referencedBlobs()) referenced.add(ref);
  const days = config.retention.toolOutputDays;
  const scan = await scanEvents(index, days > 0 ? now - days * DAY : undefined);
  for (const ref of scan.expired) {
    if (referenced.delete(ref)) result.blobs.expired++;
  }
  const seenPages = new Set<BlobRef>();
  for (const doc of scan.pagedRequests) for (const ref of await requestBlobRefs(blobs, doc, seenPages)) referenced.add(ref);
  for (const doc of scan.pagedRaw) for (const ref of await rawBlobRefs(blobs, doc, seenPages)) referenced.add(ref);
  result.blobs.referenced = referenced.size;

  // ---- blobs: sweep
  const statFn = statOf(blobs);
  const deleteIfOlder = (blobs as BlobStore & { deleteIfOlder?: DeleteIfOlder }).deleteIfOlder;
  const seen: { tmp?: string[] } = {};
  const kvSet = index.kvSet;
  const mark = markDeletes(kvSet && ((key: string, value: string) => kvSet.call(index, key, value)));
  for await (const ref of (blobs.list as ListSeeing).call(blobs, { seen })) {
    result.blobs.scanned++;
    if (referenced.has(ref)) continue;
    if (!statFn) {
      result.blobs.skippedNoAge++;
      continue;
    }
    const s = await statFn(ref);
    if (!s) continue; // removed concurrently
    if (now - s.mtimeMs < minAge) {
      result.blobs.skippedYoung++;
      continue;
    }
    let size = s.size;
    if (!dryRun) {
      lock?.assertHeld();
      await mark();
      if (typeof deleteIfOlder === "function") {
        // Writers outside the ingest lock (backfill, otel, eval) may re-capture it right now.
        const removed = await deleteIfOlder.call(blobs, ref, { olderThanMs: minAge, now });
        if (removed === "kept") result.blobs.skippedYoung++;
        if (typeof removed !== "number") continue;
        size = removed;
      } else await blobs.delete(ref);
    }
    result.blobs.deleted++;
    result.blobs.bytes += size;
  }

  // ---- blobs: temp files of writes that never reached their rename (FsBlobStore)
  const sweepTmp = (blobs as BlobStore & { sweepTmp?: SweepTmp }).sweepTmp;
  if (typeof sweepTmp === "function") {
    if (!dryRun) lock?.assertHeld();
    // The temp files the listing passed, when it says: the blob folders are walked once.
    const sweep: Parameters<SweepTmp>[0] = { olderThanMs: minAge, now, dryRun: !!dryRun };
    if (seen.tmp) sweep.files = seen.tmp;
    const t = await sweepTmp.call(blobs, sweep);
    result.blobs.tmpFiles += t.files;
    result.blobs.tmpBytes += t.bytes;
  }
}

async function sweepSpool(opts: GcOptions, result: GcResult, now: number, spoolDir: string, lock: Lock | undefined): Promise<void> {
  const { index, config, dryRun } = opts;
  const keepMs = config.retention.keepSpoolDays * DAY;
  const sinkNames = config.sinks.map((s) => s.name ?? s.kind);
  const kept: SpoolFile[] = [];
  // Hooks append to the current UTC day's file without the lock, so it is never deleted (an
  // append between the check below and the unlink would be lost); nor is yesterday's for the
  // first hour, for a hook that took its timestamp just before midnight.
  const writable = new Date(now - HOUR).toISOString().slice(0, 10);
  for (const file of await listSpoolFiles(spoolDir)) {
    result.spool.scanned++;
    const day = spoolFileDay(file.source.slice(file.source.lastIndexOf("/") + 1));
    if (now - file.mtimeMs < keepMs || (day && day >= writable)) {
      kept.push(file);
      continue;
    }
    const cursors = [await index.getCursor(file.source)];
    for (const name of sinkNames) cursors.push(await index.getCursor(sinkCursorKey(name, file.source)));
    if (cursors.some((c) => c < file.size)) {
      kept.push(file);
      continue;
    }
    const raws = await rawFilesOf(spoolDir, file.path);
    let bytes = file.size;
    for (const raw of raws) bytes += await stat(raw).then((s) => s.size, () => 0);
    if (!dryRun) {
      // Appended since it was listed (the `coding.sh run` wrapper writes without the lock): keep it.
      const s = await stat(file.path).catch(() => undefined);
      if (s && (s.size !== file.size || s.mtimeMs !== file.mtimeMs)) {
        kept.push(file);
        continue;
      }
      lock?.assertHeld();
      for (const raw of raws) await unlink(raw).catch(() => {});
      await unlink(file.path).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
      // A later file at this path is new content: every consumer starts it from 0, and none of its lines is suspect.
      await index.setCursor(file.source, 0);
      for (const name of sinkNames) await index.setCursor(sinkCursorKey(name, file.source), 0);
      if (!index.transaction) for (const key of spoolInFlightKeys(file.source)) await index.setCursor(key, 0);
    }
    result.spool.deleted++;
    result.spool.rawFiles += raws.length;
    result.spool.bytes += bytes;
  }
  await sweepOrphanRaw(opts, result, now, spoolDir, keepMs, kept, lock);
}

/**
 * Raw side files no remaining spool line references (the hook died, or its
 * append failed, between writing the side file and the line). They can hold
 * whole prompts or tool output, so they follow keepSpoolDays too.
 */
async function sweepOrphanRaw(opts: GcOptions, result: GcResult, now: number, spoolDir: string, keepMs: number, kept: SpoolFile[], lock: Lock | undefined): Promise<void> {
  const minAge = Math.max(keepMs, MIN_ORPHAN_RAW_AGE_MS);
  const candidates: { path: string; size: number }[] = [];
  for (const agent of await readdir(spoolDir).catch(() => [] as string[])) {
    const rawDir = join(spoolDir, agent, "raw");
    for (const name of await readdir(rawDir).catch(() => [] as string[])) {
      const path = join(rawDir, name);
      const s = await stat(path).catch(() => undefined);
      if (s?.isFile() && now - s.mtimeMs >= minAge) candidates.push({ path, size: s.size });
    }
  }
  if (!candidates.length) return;
  const referenced = new Set<string>();
  for (const file of kept) {
    for (const raw of await rawFilesOf(spoolDir, file.path).catch(() => [] as string[])) referenced.add(raw);
  }
  for (const c of candidates) {
    if (referenced.has(c.path)) continue;
    if (!opts.dryRun) {
      lock?.assertHeld();
      await unlink(c.path).catch(() => {});
    }
    result.spool.rawFiles++;
    result.spool.bytes += c.size;
    (result.spool.orphans ??= []).push(relative(spoolDir, c.path).split(sep).join("/"));
  }
}

/**
 * One pass over the stored events. `expired`: blob refs held only by tool.end
 * events older than `cutoff` (none without a cutoff); a ref also held by a newer
 * event, any other kind of event, a task, bundle or run is kept.
 * `pagedRequests`: request documents whose messages are in blocks. `pagedRaw`: source
 * documents whose input history is in blocks.
 */
async function scanEvents(index: IndexStore, cutoff: number | undefined): Promise<{ expired: Set<BlobRef>; pagedRequests: Set<BlobRef>; pagedRaw: Set<BlobRef> }> {
  const candidates = new Set<BlobRef>();
  const keep = new Set<BlobRef>();
  const pagedRequests = new Set<BlobRef>();
  const pagedRaw = new Set<BlobRef>();
  // The store answers from its rows (SQLite: one query each), without reading every event of every
  // session. An answer without pagedRaw (a store written before it) is not used: its paged source
  // documents would lose their blocks.
  const r = await index.gcEventBlobs?.(cutoff);
  if (r && Array.isArray(r.pagedRaw)) {
    for (const ref of r.expired) candidates.add(ref);
    for (const ref of r.pagedRequests) pagedRequests.add(ref);
    for (const ref of r.pagedRaw) pagedRaw.add(ref);
  } else {
    const PAGE = 500;
    // Without a cutoff only model calls and their replies matter (rawPaged: a details log record's assistant.message).
    const opts = cutoff === undefined ? { kinds: ["llm.call", "assistant.message"] } : undefined;
    for (let offset = 0; ; offset += PAGE) {
      const sessions = await index.listSessions({ limit: PAGE, offset });
      for (const s of sessions) {
        for (const e of await index.listEvents(s.id, opts)) {
          if (e.payload?.requestPaged === true && typeof e.payload.requestRef === "string") pagedRequests.add(e.payload.requestRef);
          // Every blob, not only the first: a call merged from a log copy lists the log record's first (mergeCallCopies).
          if (e.payload?.rawPaged === true && (e.kind === "llm.call" || e.kind === "assistant.message")) for (const ref of e.blobs ?? []) pagedRaw.add(ref);
          if (cutoff === undefined || !e.blobs?.length) continue;
          const target = e.kind === "tool.end" && e.ts < cutoff ? candidates : keep;
          for (const ref of e.blobs) target.add(ref);
        }
      }
      if (sessions.length < PAGE) break;
    }
  }
  if (!candidates.size) return { expired: candidates, pagedRequests, pagedRaw };
  for (const t of await index.listTasks()) for (const r of taskBlobs(t)) keep.add(r);
  for (const b of await index.listBundles()) for (const r of bundleBlobs(b)) keep.add(r);
  for (const r of await index.listRuns()) for (const ref of runBlobs(r)) keep.add(ref);
  for (const ref of keep) candidates.delete(ref);
  return { expired: candidates, pagedRequests, pagedRaw };
}
