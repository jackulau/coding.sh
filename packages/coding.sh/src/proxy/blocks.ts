// A proxied call's conversation stored as content-addressed blocks, so a long
// session costs about its own size in blobs instead of growing with the square
// of its length (each call re-sends every earlier message).
//
// The request document (format 2) keeps the messages field (`messages`, or a
// Responses `input` array) as `{ "$blocks": [ref…], "$tail": [entry…] }`.
// - An entry is one message: the message itself, or, when its JSON is over
//   BIG_BYTES or it is a bare string, the ref of a blob holding its JSON.
// - A block is a blob `{"l": level, "e": [...]}`. A level 0 block holds FANOUT
//   entries; a level k block holds the refs of FANOUT level k-1 blocks. Block
//   boundaries sit at fixed message positions (multiples of FANOUT^(k+1)), so
//   two calls that start with the same messages share the blocks covering them.
// - `$blocks` lists the fewest blocks, highest level first, that cover the
//   messages before the tail; the tail is the rest. The last HOLD_BACK messages
//   always stay in the tail: Claude Code moves its cache_control markers along
//   them every turn, and a block sealed with a marker in it would be stored
//   again without it on the next call.
// Reading puts the array back exactly as it was stored (redacted), key order
// and all. Format 1 documents (the whole body in one blob) still read as before.
//
// gc keeps the blocks and message blobs of every stored request (core/gc.ts,
// via requestBlobRefs); purge rewrites the blocks and documents that point at a
// message blob it rewrote (store/purge.ts).
//
// OTel model-call spans store their input history the same way (otel/raw.ts).
import { randomUUID } from "node:crypto";
import { sha256Hex } from "../core/ids.ts";
import type { BlobStore, IndexStore } from "../core/types.ts";

/** Entries (or child blocks) per block. */
export const FANOUT = 16;
/** Messages that always stay in the tail. */
export const HOLD_BACK = 4;
/** A message whose JSON is over this many bytes goes to a blob of its own. */
export const BIG_BYTES = 2048;
/** Blob reads or writes in flight per call. */
const PARALLEL = 16;

export interface StoredMessages {
  $blocks: string[];
  $tail: unknown[];
}

interface Block {
  l: number;
  e: unknown[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isStoredMessages(v: unknown): v is StoredMessages {
  return isObj(v) && Array.isArray(v.$blocks) && Array.isArray(v.$tail) && Object.keys(v).length === 2 && v.$blocks.every((p) => typeof p === "string");
}

const isBlock = (v: unknown): v is Block => isObj(v) && typeof v.l === "number" && Number.isInteger(v.l) && v.l >= 0 && Array.isArray(v.e);

/** The body field holding the conversation, when it is an array: `messages`, or a Responses `input`. */
export function messagesKey(api: string, body: Record<string, unknown>): "messages" | "input" | undefined {
  if ((api === "messages" || api === "count_tokens" || api === "chat") && Array.isArray(body.messages)) return "messages";
  if (api === "responses" && Array.isArray(body.input)) return "input";
  return undefined;
}

/** The index kv key gc and purge set while they delete blobs (markDeletes); its value is a random id. */
export const BLOB_DELETES_KEY = "blobs:deleting";
/** A deleter sets a new mark at least this often while it deletes. */
const MARK_EVERY_MS = 30_000;
/** How long after a process first reads a mark it takes a deleter to be still deleting. */
export const MARK_LASTS_MS = 5 * 60_000;

/**
 * For a blob deleter (gc, purge): call the function it returns before each delete. It sets a
 * new mark (BLOB_DELETES_KEY) when the last one is 30 s old, so a process that skips puts of
 * refs it remembers (RecentBlobs) checks them against the store again. Does nothing without
 * `kvSet` (an index with no kv).
 */
export function markDeletes(kvSet: ((key: string, value: string) => unknown) | undefined): () => Promise<void> {
  let at = -Infinity;
  return async () => {
    const now = Date.now();
    if (!kvSet || now - at < MARK_EVERY_MS) return;
    at = now;
    await kvSet(BLOB_DELETES_KEY, randomUUID());
  };
}

/** Reads the delete mark from an index; undefined when it has no kv (Skips then checks every skipped put). */
export function blobDeletesOf(index: Pick<IndexStore, "kvGet">): (() => Promise<string | undefined>) | undefined {
  const kvGet = index.kvGet;
  return kvGet ? () => kvGet.call(index, BLOB_DELETES_KEY) : undefined;
}

/**
 * Refs this process put recently, so a call does not re-put (and re-read, to
 * verify) the blocks it shares with the call before it. An entry lasts `ttlMs`,
 * well under gc's minimum blob age, so a blob gc could have swept since is put again.
 * Another process may delete a ref it remembers (gc, purge): Skips reads the delete
 * mark, and sync() forgets every ref when the mark changed.
 */
export class RecentBlobs {
  private readonly at = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly max: number;
  private epoch = 0;
  /** The delete mark last read ("" for none), when this process first read it, and whether it was quiet then. */
  private mark: { key: string; since: number; quiet: boolean } | undefined;
  constructor(ttlMs = 10 * 60_000, max = 100_000) {
    this.ttlMs = ttlMs;
    this.max = max;
  }
  /** Goes up each time every ref is forgotten. */
  get era(): number {
    return this.epoch;
  }
  /** Whether sync() has read a delete mark yet. */
  get synced(): boolean {
    return this.mark !== undefined;
  }
  has(ref: string, now = Date.now()): boolean {
    const t = this.at.get(ref);
    return t !== undefined && now - t < this.ttlMs;
  }
  /** Remembers a ref as stored. A call that began before the refs were last forgotten passes its `era` and adds nothing. */
  add(ref: string, era = this.epoch, now = Date.now()): void {
    if (era !== this.epoch) return;
    this.at.delete(ref);
    this.at.set(ref, now);
    if (this.at.size > this.max) this.at.delete(this.at.keys().next().value!);
  }
  /**
   * Takes the delete mark just read from the index (undefined: never set). Returns false while a
   * deleter may still be deleting: for MARK_LASTS_MS after this process first read the mark. When
   * the mark differs from the last one read, or it turns quiet, every ref is forgotten: one may
   * have been deleted since it was put.
   */
  sync(value: string | undefined, now = Date.now()): boolean {
    const key = value ?? "";
    const since = this.mark?.key === key ? this.mark.since : now;
    const quiet = value === undefined || now - since >= MARK_LASTS_MS;
    if (this.mark?.key !== key || this.mark.quiet !== quiet) {
      this.at.clear();
      this.epoch++;
      this.mark = { key, since, quiet };
    }
    return quiet;
  }
}

/**
 * Reads the delete mark; undefined when the read failed (a store error). The call then checks the
 * puts it skipped, as with no mark to read, instead of failing.
 */
async function readMark(deletes: () => Promise<string | undefined>): Promise<{ value: string | undefined } | undefined> {
  try {
    return { value: await deletes() };
  } catch {
    return undefined;
  }
}

/** What putMessages asks of a call's Skips: whether a ref is known stored, that one now is, and a put it skipped. */
export interface Seen {
  has(ref: string): boolean;
  add(ref: string): void;
  skip?(ref: string, text: string): void;
}

/**
 * One call's puts skipped because RecentBlobs remembers their refs, checked once at the end of the
 * call (confirm). `pending` holds refs put through a batch not yet flushed: a put of one of those is
 * skipped without a check, and the call's puts go there until flushed() (or the caller's own
 * commit) adds them to RecentBlobs.
 */
export class Skips implements Seen {
  private readonly recent: RecentBlobs;
  private readonly deletes: (() => Promise<string | undefined>) | undefined;
  private readonly pending: Set<string> | undefined;
  private readonly skipped = new Map<string, string>();
  /** The RecentBlobs era the call's refs belong to. */
  era: number;
  private constructor(recent: RecentBlobs, deletes: (() => Promise<string | undefined>) | undefined, pending: Set<string> | undefined) {
    this.recent = recent;
    this.deletes = deletes;
    this.pending = pending;
    this.era = recent.era;
  }
  /**
   * Starts a call. `deletes` reads the index's delete mark (blobDeletesOf); without it every
   * skipped put is checked. The first call of a process reads the mark before it puts anything.
   */
  static async begin(recent: RecentBlobs, deletes?: () => Promise<string | undefined>, pending?: Set<string>): Promise<Skips> {
    if (deletes && !recent.synced) {
      const mark = await readMark(deletes);
      if (mark) recent.sync(mark.value);
    }
    return new Skips(recent, deletes, pending);
  }
  has(ref: string): boolean {
    return this.recent.has(ref) || !!this.pending?.has(ref);
  }
  add(ref: string): void {
    if (this.pending) this.pending.add(ref);
    else this.recent.add(ref, this.era);
  }
  skip(ref: string, text: string): void {
    if (!this.pending?.has(ref)) this.skipped.set(ref, text);
  }
  /**
   * Call once the call has put everything, before its batch is flushed. With the delete mark
   * unchanged and quiet since the call began, the skipped puts stand. Otherwise, with no mark to
   * read, or when reading it failed, one has() covers every skipped ref and each one the store no
   * longer has is put again.
   */
  async confirm(blobs: Pick<BlobStore, "put" | "has">): Promise<void> {
    if (!this.skipped.size) return;
    const mark = this.deletes && (await readMark(this.deletes));
    if (mark) {
      const quiet = this.recent.sync(mark.value);
      const trusted = quiet && this.era === this.recent.era;
      // What the call puts from here on is put after the mark was read.
      this.era = this.recent.era;
      if (trusted) return;
    }
    const refs = [...this.skipped.keys()];
    const there = await blobs.has(refs);
    await pool(refs.filter((_, i) => !there[i]), async (ref) => {
      await blobs.put(this.skipped.get(ref)!);
      this.add(ref);
    });
  }
  /** Adds the refs put through the batch to RecentBlobs, once it is flushed. */
  flushed(): void {
    if (this.pending) for (const ref of this.pending) this.recent.add(ref, this.era);
  }
}

/** Runs `fn` over `xs` with at most PARALLEL in flight, results in order. */
async function pool<T, R>(xs: readonly T[], fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let next = 0;
  const worker = async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await fn(xs[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, xs.length) }, worker));
  return out;
}

/** Puts a text unless `recent` knows its ref stored; a skipped put is noted (Seen.skip). */
async function putText(blobs: Pick<BlobStore, "put">, text: string, recent: Seen | undefined): Promise<string> {
  if (recent) {
    const ref = sha256Hex(text);
    if (recent.has(ref)) {
      recent.skip?.(ref, text);
      return ref;
    }
  }
  const ref = await blobs.put(text);
  recent?.add(ref);
  return ref;
}

/**
 * Stores a conversation (already redacted) as blocks and a tail. Only `put` is called. A put
 * `recent` knows stored is skipped and noted, for the call to confirm (Skips.confirm).
 */
export async function putMessages(blobs: Pick<BlobStore, "put">, items: readonly unknown[], recent?: Seen): Promise<StoredMessages> {
  const sealed = Math.max(0, items.length - HOLD_BACK);
  const full = sealed - (sealed % FANOUT);
  const entry = async (m: unknown): Promise<unknown> => {
    const text = JSON.stringify(m) ?? "null";
    return typeof m === "string" || Buffer.byteLength(text) > BIG_BYTES ? putText(blobs, text, recent) : m;
  };
  // Level 0 blocks over [0, full), then each level over the one below, while it fills a block.
  let level: string[] = await pool(Array.from({ length: full / FANOUT }, (_, k) => k), async (k) => {
    const e = await Promise.all(items.slice(k * FANOUT, (k + 1) * FANOUT).map(entry));
    return putText(blobs, JSON.stringify({ l: 0, e }), recent);
  });
  // levels[k]: the level k blocks not covered by a level k+1 block.
  const loose: string[][] = [];
  for (let l = 1; level.length; l++) {
    const whole = level.length - (level.length % FANOUT);
    loose.push(level.slice(whole));
    const kids = level;
    level = await pool(Array.from({ length: whole / FANOUT }, (_, k) => k), (k) => putText(blobs, JSON.stringify({ l, e: kids.slice(k * FANOUT, (k + 1) * FANOUT) }), recent));
  }
  const tail = await pool(items.slice(full), entry);
  return { $blocks: loose.reverse().flat(), $tail: tail };
}

async function json(blobs: Pick<BlobStore, "getText">, ref: string): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const text = await blobs.getText(ref).catch(() => undefined);
  if (text === undefined) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** The entries under some blocks, in order; undefined when one is gone. */
async function entriesOf(blobs: Pick<BlobStore, "getText">, refs: readonly string[]): Promise<unknown[] | undefined> {
  const blocks = await pool(refs, (r) => json(blobs, r));
  const out: unknown[] = [];
  for (const b of blocks) {
    if (!b.ok || !isBlock(b.value)) return undefined;
    if (b.value.l === 0) out.push(...b.value.e);
    else {
      const kids = b.value.e.filter((x): x is string => typeof x === "string");
      const sub = kids.length === b.value.e.length ? await entriesOf(blobs, kids) : undefined;
      if (!sub) return undefined;
      out.push(...sub);
    }
  }
  return out;
}

/** The conversation back, exactly as stored; undefined when a block or message blob is gone. */
export async function getMessages(blobs: Pick<BlobStore, "getText">, stored: StoredMessages): Promise<unknown[] | undefined> {
  const head = await entriesOf(blobs, stored.$blocks);
  if (!head) return undefined;
  let missing = false;
  const out = await pool([...head, ...stored.$tail], async (e) => {
    if (typeof e !== "string") return e;
    const m = await json(blobs, e);
    if (!m.ok) missing = true;
    return m.ok ? m.value : undefined;
  });
  return missing ? undefined : out;
}

/**
 * Every blob a stored request document points at through its messages (blocks
 * and message blobs), for gc. `seen` is shared across documents: a block read
 * once is not read again (its refs were collected then). A missing document or
 * block adds nothing below it.
 */
export async function requestBlobRefs(blobs: BlobStore, docRef: string, seen: Set<string>): Promise<string[]> {
  const doc = await json(blobs, docRef);
  if (!doc.ok || !isObj(doc.value) || doc.value.v !== 2 || !isObj(doc.value.body)) return [];
  return messagesBlobRefs(blobs, Object.values(doc.value.body).filter(isStoredMessages), seen);
}

/**
 * Every blob some stored conversations point at (their blocks and message
 * blobs), for gc: requestBlobRefs for a proxied request, otel/raw.ts for a
 * source span. `seen` works as there.
 */
export async function messagesBlobRefs(blobs: BlobStore, stored: readonly StoredMessages[], seen: Set<string>): Promise<string[]> {
  const out: string[] = [];
  const walk = async (refs: readonly string[]): Promise<void> => {
    const fresh = refs.filter((r) => !seen.has(r));
    for (const r of fresh) seen.add(r);
    const blocks = await pool(fresh, (r) => json(blobs, r));
    for (const b of blocks) {
      if (!b.ok || !isBlock(b.value)) continue;
      const strings = b.value.e.filter((x): x is string => typeof x === "string");
      if (b.value.l === 0) out.push(...strings);
      else {
        out.push(...strings);
        await walk(strings);
      }
    }
  };
  for (const v of stored) {
    out.push(...v.$blocks);
    for (const e of v.$tail) if (typeof e === "string") out.push(e);
    await walk(v.$blocks);
  }
  return out;
}
