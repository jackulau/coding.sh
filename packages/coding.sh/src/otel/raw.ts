// The source span of a model call (or its details log record), kept as blobs[0]
// of the events mapped from it, carries the call's whole input history. Every
// call of a conversation sends every message before it again, so one blob per
// span grows with the square of the conversation's length.
//
// Format v1 stores that history once: each history attribute becomes the
// content-addressed blocks of proxy/blocks.ts, which calls of one conversation
// share. The document keeps its keys in order, the attribute's value is null,
// and a trailing `history` lists where each one goes:
//   {"format":"otlp.span","v":1,...,"span":{..."gen_ai.input.messages":null...},
//    "history":[{"at":["span","attributes","gen_ai.input.messages"],"text":["[",",","]"],
//                "messages":{"$blocks":[...],"$tail":[...]}}]}
// - An array attribute's elements are the messages.
// - A string attribute holding a JSON array is split at its top-level elements,
//   so the text comes back byte for byte: `text` keeps what is before the first
//   element, the separator between elements (one for all of them) and what is
//   after the last. An element whose JSON.stringify differs from its text (other
//   spacing, `1.0`, escapes) is stored as {"$raw": text}.
// A document is written as v1 only when putting it back gives the v0 text
// exactly; any other document, and one with no history to share, stays v0.
//
// Reading: readableBlobs() (applied by store/factory.ts openBlobStore) gives v1
// documents back as the v0 text, so every reader sees the source span as it was.
// gc and purge read the stored bytes (storedBlobs()). The event that points at a
// v1 document carries payload.rawPaged: gc reads those documents to keep their
// blocks (rawBlobRefs), as it does for a proxied request (requestPaged).
import type { BlobRef } from "../schema/index.ts";
import type { BlobStore } from "../core/types.ts";
import { getMessages, isStoredMessages, messagesBlobRefs, putMessages, type Seen, type StoredMessages } from "../proxy/blocks.ts";

/** Attributes that hold a model call's input history as one value: a JSON string or an array. */
export const HISTORY_KEYS: readonly string[] = ["gen_ai.input.messages", "gen_ai.prompt", "ai.prompt.messages"];

const SPAN_V0 = '{"format":"otlp.span","v":0,';
const LOG_V0 = '{"format":"otlp.log","v":0,';
const SPAN_V1 = '{"format":"otlp.span","v":1,';
const LOG_V1 = '{"format":"otlp.log","v":1,';
const V1_BYTES = [Buffer.from(SPAN_V1), Buffer.from(LOG_V1)];

type Path = (string | number)[];

interface HistoryEntry {
  at: Path;
  /** A string attribute: [before the first element, between elements, after the last]. */
  text?: [string, string, string];
  messages: StoredMessages;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: object, k: string | number) => Object.prototype.hasOwnProperty.call(o, k);

/** Whether `text` is a stored v1 source document. */
export function isPagedRaw(text: string): boolean {
  return text.startsWith(SPAN_V1) || text.startsWith(LOG_V1);
}

function isPagedBytes(data: Uint8Array): boolean {
  return V1_BYTES.some((p) => data.byteLength >= p.byteLength && Buffer.from(data.buffer, data.byteOffset, p.byteLength).equals(p));
}

// ---------------------------------------------------------------- splitting a JSON array text

const isWs = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

/** The end of the JSON value starting at `i` (one past its last character), or -1. Checked by JSON.parse after. */
function valueEnd(s: string, i: number): number {
  const n = s.length;
  const c = s.charCodeAt(i);
  if (c === 0x22) {
    for (let j = i + 1; j < n; j++) {
      const d = s.charCodeAt(j);
      if (d === 0x5c) j++;
      else if (d === 0x22) return j + 1;
    }
    return -1;
  }
  if (c === 0x7b || c === 0x5b) {
    let depth = 0;
    for (let j = i; j < n; j++) {
      const d = s.charCodeAt(j);
      if (d === 0x22) {
        j = valueEnd(s, j) - 1;
        if (j < 0) return -1;
      } else if (d === 0x7b || d === 0x5b) depth++;
      else if (d === 0x7d || d === 0x5d) {
        if (--depth === 0) return j + 1;
      }
    }
    return -1;
  }
  let j = i;
  while (j < n) {
    const d = s.charCodeAt(j);
    if (d === 0x2c || d === 0x5d || d === 0x7d || isWs(d)) break;
    j++;
  }
  return j > i ? j : -1;
}

/**
 * A string holding a non-empty JSON array, split at its top-level elements: each
 * element's text, and the frame around them. Undefined when the string is no
 * JSON array, is empty, or its separators differ.
 */
export function splitJsonArray(s: string): { frame: [string, string, string]; elements: string[] } | undefined {
  const n = s.length;
  let i = 0;
  while (i < n && isWs(s.charCodeAt(i))) i++;
  if (s.charCodeAt(i) !== 0x5b) return undefined;
  i++;
  while (i < n && isWs(s.charCodeAt(i))) i++;
  if (i >= n || s.charCodeAt(i) === 0x5d) return undefined;
  const open = s.slice(0, i);
  const elements: string[] = [];
  let sep: string | undefined;
  for (;;) {
    const end = valueEnd(s, i);
    if (end < 0) return undefined;
    elements.push(s.slice(i, end));
    let k = end;
    while (k < n && isWs(s.charCodeAt(k))) k++;
    if (s.charCodeAt(k) === 0x2c) {
      k++;
      while (k < n && isWs(s.charCodeAt(k))) k++;
      const between = s.slice(end, k);
      if (sep === undefined) sep = between;
      else if (sep !== between) return undefined;
      i = k;
      continue;
    }
    if (s.charCodeAt(k) !== 0x5d) return undefined;
    for (let j = k + 1; j < n; j++) if (!isWs(s.charCodeAt(j))) return undefined;
    return { frame: [open, sep ?? "", s.slice(end)], elements };
  }
}

/** One element's text as a message: the value when it serializes back to the same text, else {"$raw": text}. Undefined: not JSON. */
function encodeElement(text: string): unknown {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  const lookalike = isObj(v) && Object.keys(v).length === 1 && own(v, "$raw");
  return !lookalike && JSON.stringify(v) === text ? v : { $raw: text };
}

function decodeElement(m: unknown): string {
  if (isObj(m) && Object.keys(m).length === 1 && typeof m.$raw === "string") return m.$raw;
  return JSON.stringify(m) ?? "null";
}

// ---------------------------------------------------------------- write

interface Found {
  at: Path;
  holder: Record<string, unknown>;
  key: string;
}

/** The history attributes of a parsed v0 document, in document order. */
function historyAt(doc: Record<string, unknown>, kind: "span" | "log"): Found[] {
  const out: Found[] = [];
  const scan = (holder: unknown, at: Path) => {
    if (!isObj(holder)) return;
    for (const key of Object.keys(holder)) if (HISTORY_KEYS.includes(key)) out.push({ at: [...at, key], holder, key });
  };
  const body = doc[kind];
  if (!isObj(body)) return out;
  scan(body.attributes, [kind, "attributes"]);
  if (kind === "span" && Array.isArray(body.events)) {
    body.events.forEach((e, i) => {
      if (isObj(e)) scan(e.attributes, ["span", "events", i, "attributes"]);
    });
  }
  return out;
}

/** Messages and frame for one history value; undefined when it is nothing to share (no array, or empty). */
function messagesOf(v: unknown): { items: unknown[]; text?: [string, string, string] } | undefined {
  if (Array.isArray(v)) return v.length ? { items: v } : undefined;
  if (typeof v !== "string") return undefined;
  const split = splitJsonArray(v);
  if (!split) return undefined;
  const items: unknown[] = [];
  for (const e of split.elements) {
    const m = encodeElement(e);
    if (m === undefined) return undefined;
    items.push(m);
  }
  return { items, text: split.frame };
}

function rebuild(e: Pick<HistoryEntry, "text">, items: readonly unknown[]): unknown {
  if (!e.text) return items;
  const [open, sep, close] = e.text;
  return open + items.map(decodeElement).join(sep) + close;
}

/**
 * The v1 text of a source document (`text`: the v0 text as it would be stored,
 * already redacted), its history put as blocks through `blobs`. Undefined: keep
 * the v0 text (nothing to share, or putting it back would not give it exactly).
 * `seen` skips puts of blocks known stored and notes them for the caller to confirm (Skips).
 */
export async function pageRaw(text: string, blobs: Pick<BlobStore, "put">, seen?: Seen): Promise<string | undefined> {
  const kind = text.startsWith(SPAN_V0) ? "span" : text.startsWith(LOG_V0) ? "log" : undefined;
  if (!kind) return undefined;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObj(doc) || own(doc, "history")) return undefined;
  const found = historyAt(doc, kind);
  if (!found.length) return undefined;
  const plans: { f: Found; value: unknown; items: unknown[]; text?: [string, string, string] }[] = [];
  for (const f of found) {
    const value = f.holder[f.key];
    const m = messagesOf(value);
    if (m) plans.push({ f, value, ...m });
  }
  if (!plans.length) return undefined;
  // Exact or nothing: the document put back from the messages must be the text we were given.
  for (const p of plans) p.f.holder[p.f.key] = rebuild(p, p.items);
  if (JSON.stringify(doc) !== text) return undefined;
  const history: HistoryEntry[] = [];
  for (const p of plans) {
    const messages = await putMessages(blobs, p.items, seen);
    // All inline (a short history of small messages): the v0 text says the same.
    if (!messages.$blocks.length && !messages.$tail.some((e) => typeof e === "string")) {
      p.f.holder[p.f.key] = p.value;
      continue;
    }
    p.f.holder[p.f.key] = null;
    history.push(p.text ? { at: p.f.at, text: p.text, messages } : { at: p.f.at, messages });
  }
  if (!history.length) return undefined;
  doc.v = 1;
  doc.history = history;
  return JSON.stringify(doc);
}

// ---------------------------------------------------------------- read

const isPath = (v: unknown): v is Path =>
  Array.isArray(v) && v.length >= 3 && v.every((p) => typeof p === "string" || (typeof p === "number" && Number.isInteger(p) && p >= 0));

function isEntry(v: unknown): v is HistoryEntry {
  if (!isObj(v) || !isPath(v.at) || !isStoredMessages(v.messages)) return false;
  return v.text === undefined || (Array.isArray(v.text) && v.text.length === 3 && v.text.every((t) => typeof t === "string"));
}

/** The object holding the attribute `at` names, and its key; undefined when the path leads nowhere it could. */
function holderOf(doc: Record<string, unknown>, at: Path): { holder: Record<string, unknown>; key: string } | undefined {
  const key = at[at.length - 1];
  if (typeof key !== "string" || !HISTORY_KEYS.includes(key)) return undefined;
  let cur: unknown = doc;
  for (const p of at.slice(0, -1)) {
    if (Array.isArray(cur) && typeof p === "number" && p < cur.length) cur = cur[p];
    else if (isObj(cur) && typeof p === "string" && own(cur, p)) cur = cur[p];
    else return undefined;
  }
  return isObj(cur) && own(cur, key) && cur[key] === null ? { holder: cur, key } : undefined;
}

/**
 * A stored source document as it was written (the v0 text). Any other text, and
 * a v1 document whose blocks are gone or that does not parse, comes back unchanged.
 */
export async function restoreRaw(blobs: Pick<BlobStore, "getText">, text: string): Promise<string> {
  if (!isPagedRaw(text)) return text;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isObj(doc) || !Array.isArray(doc.history) || !doc.history.every(isEntry)) return text;
  const history = doc.history as HistoryEntry[];
  for (const e of history) {
    const at = holderOf(doc, e.at);
    const items = at && (await getMessages(blobs, e.messages));
    if (!at || !items) return text;
    at.holder[at.key] = rebuild(e, items);
  }
  doc.v = 0;
  delete doc.history;
  return JSON.stringify(doc);
}

/**
 * Every blob a stored v1 document points at through its history (blocks and
 * message blobs), for gc. `blobs`: the stored view (storedBlobs). `seen` as in
 * requestBlobRefs. Any other document adds nothing.
 */
export async function rawBlobRefs(blobs: BlobStore, docRef: BlobRef, seen: Set<string>): Promise<string[]> {
  const text = await blobs.getText(docRef).catch(() => undefined);
  if (text === undefined || !isPagedRaw(text)) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isObj(doc) || !Array.isArray(doc.history)) return [];
  return messagesBlobRefs(blobs, doc.history.filter(isEntry).map((e) => e.messages), seen);
}

// ---------------------------------------------------------------- the read view

const STORED = Symbol.for("coding.sh.storedBlobs");

/**
 * `store` with get and getText giving v1 source documents back as written
 * (restoreRaw). Everything else is the store's own: puts, listing, gc's hooks.
 * Wrapping twice returns the first view.
 */
export function readableBlobs<T extends BlobStore>(store: T): T {
  if (Reflect.get(store, STORED)) return store;
  const get = async (ref: BlobRef): Promise<Uint8Array | undefined> => {
    const data = await store.get(ref);
    if (!data || !isPagedBytes(data)) return data;
    const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
    const out = await restoreRaw(store, text);
    return out === text ? data : Buffer.from(out, "utf8");
  };
  const getText = async (ref: BlobRef): Promise<string | undefined> => {
    const text = await store.getText(ref);
    return text === undefined ? text : restoreRaw(store, text);
  };
  const bound = new Map<PropertyKey, { fn: unknown; to: unknown }>();
  return new Proxy(store, {
    get(target, prop) {
      if (prop === STORED) return target;
      if (prop === "get") return get;
      if (prop === "getText") return getText;
      const v: unknown = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      const hit = bound.get(prop);
      if (hit?.fn === v) return hit.to;
      const to = (v as (...a: unknown[]) => unknown).bind(target);
      bound.set(prop, { fn: v, to });
      return to;
    },
  });
}

/** The store under a readableBlobs view (the stored bytes), or `store` itself. For gc and purge. */
export function storedBlobs<T extends BlobStore>(store: T): T {
  const inner: unknown = Reflect.get(store, STORED);
  return inner ? (inner as T) : store;
}
