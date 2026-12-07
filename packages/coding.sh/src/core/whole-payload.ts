// Stored events keep previews: an adapter cuts a long prompt, reply, tool input
// or tool output and puts the whole value in a blob listed in event.blobs. The
// shared clip (clipText / clipValue in src/adapters/_shared/normalize.ts) ends a
// preview in "…"; the clip of the other adapters (src/adapters/more/_util.ts)
// ends it in "…[truncated N bytes]". Serve and the OTLP mapper move a long field
// to a blob named by `<key>Blob`. These read the whole value back. An event's
// blobs can hold other things (the raw line or hook payload), so a blob counts
// only when it fits the preview: it starts with the preview (without its mark),
// or, for a cut tool input, it is JSON with the same keys. `show --json`,
// `export --evidence` and `export trajectories` use them.
import type { AgentEvent } from "../schema/index.ts";
import type { BlobStore } from "./types.ts";

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** The end of a cut preview: "…" (normalize.ts) or "…[truncated N bytes]" (more/_util.ts). */
const CUT_MARK = /…(?:\[truncated \d+ bytes\])?$/;
/** The mark only a clip leaves. Text can end in "…" whole; text that ends in this was cut. */
const BYTES_MARK = /…\[truncated \d+ bytes\]$/;
/** The same mark at the end of a string inside an object's JSON. */
const BYTES_MARK_IN_JSON = /…\[truncated \d+ bytes\]"/;

/** What a cut preview keeps of the text, without its mark; undefined when `s` ends in no mark. */
export function keptOf(s: string): string | undefined {
  const m = CUT_MARK.exec(s);
  return m ? s.slice(0, m.index) : undefined;
}

async function blobText(blobs: BlobStore | undefined, ref: string): Promise<string | undefined> {
  if (!blobs) return undefined;
  try {
    return await blobs.getText(ref);
  } catch {
    return undefined;
  }
}

/** A text read back: the whole text when a blob fits, and whether a listed blob could not be read (gc removed it). */
interface ReadBack {
  full?: string;
  missing: boolean;
}

async function readText(cut: string, refs: readonly string[], blobs: BlobStore | undefined): Promise<ReadBack> {
  const preview = keptOf(cut) ?? cut;
  let missing = false;
  for (const ref of refs) {
    const full = await blobText(blobs, ref);
    if (full === undefined) missing = true;
    else if (full.length > preview.length && full.startsWith(preview)) return { full, missing };
  }
  return { missing };
}

/**
 * The whole text behind a cut preview: the first of `refs` whose blob starts
 * with the preview (without its mark) and is longer. A blob that does not start
 * with it, such as a raw hook payload, is never taken for the text.
 */
export async function wholeText(cut: string, refs: readonly string[], blobs: BlobStore): Promise<string | undefined> {
  return (await readText(cut, refs, blobs)).full;
}

/** An event read back whole, and the payload fields that stay cut because the blob with their whole text is gone. */
export interface WholeRead {
  event: AgentEvent;
  cut: string[];
}

async function payloadRead(e: AgentEvent, blobs: BlobStore, skip: readonly string[]): Promise<WholeRead> {
  const p = e.payload;
  const own = Object.keys(p).filter((k) => k.endsWith("Blob") && k.length > 4 && typeof p[k] === "string" && typeof p[k.slice(0, -4)] === "string").map((k) => k.slice(0, -4));
  const clipped = Object.keys(p).filter((k) => {
    const v = p[k];
    if (own.includes(k) || skip.includes(k) || typeof v !== "string") return false;
    return BYTES_MARK.test(v) || (p.truncated === true && v.endsWith("…"));
  });
  if (!own.length && !clipped.length) return { event: e, cut: [] };
  const shared = [...(e.blobs ?? [])].reverse();
  const next: Record<string, unknown> = { ...p };
  const cut: string[] = [];
  for (const k of own) {
    const { full } = await readText(p[k] as string, [p[`${k}Blob`] as string, ...shared], blobs);
    if (full === undefined) cut.push(k);
    else {
      next[k] = full;
      delete next[`${k}Blob`];
    }
  }
  for (const k of clipped) {
    const { full } = await readText(p[k] as string, shared, blobs);
    if (full === undefined) cut.push(k);
    else next[k] = full;
  }
  if (cut.length === own.length + clipped.length) return { event: e, cut };
  if (!cut.length) delete next.truncated;
  return { event: { ...e, payload: next }, cut };
}

/**
 * One event with every cut text read back whole: a `<key>Blob` ref back into
 * `<key>` (serve and the OTLP mapper offload that way), and a cut string from
 * the event's blobs (an adapter's clip: one that ends in "…[truncated N
 * bytes]", or in "…" on a `truncated` event). `truncated` goes when nothing
 * stays cut.
 */
export async function withWholePayload(e: AgentEvent, blobs: BlobStore): Promise<AgentEvent> {
  return (await payloadRead(e, blobs, [])).event;
}

/** A string inside `v` that starts with `prefix` (a blob holding the JSON an output was cut from). */
function findString(v: unknown, prefix: string, depth = 0): string | undefined {
  if (typeof v === "string") return v.startsWith(prefix) ? v : undefined;
  if (depth > 16 || typeof v !== "object" || v === null) return undefined;
  for (const x of Object.values(v)) {
    const hit = findString(x, prefix, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * A tool output string read back: the blob (or string inside a JSON blob) it
 * was cut from. `cut` when it stays a preview for sure: it ends in the clip's
 * own mark, or a listed blob is gone. Text that ends in "…" with every blob
 * there and none fitting is whole text that ends that way.
 */
async function outputRead(blobs: BlobStore | undefined, refs: readonly string[] | undefined, text: string): Promise<{ full?: string; cut: boolean }> {
  const prefix = keptOf(text);
  if (prefix === undefined) return { cut: false };
  const sure = BYTES_MARK.test(text);
  if (!prefix || !refs?.length) return { cut: sure };
  let missing = false;
  for (const ref of refs) {
    const b = await blobText(blobs, ref);
    if (b === undefined) {
      missing = true;
      continue;
    }
    if (b.startsWith(prefix)) return { full: b, cut: false };
    try {
      const hit = findString(JSON.parse(b), prefix);
      if (hit !== undefined) return { full: hit, cut: false };
    } catch {
      // not JSON
    }
  }
  return { cut: sure || missing };
}

/** A tool output whole: the stored text, or the blob it was cut from. */
export async function fullOutput(blobs: BlobStore | undefined, end: AgentEvent): Promise<string | undefined> {
  const o = end.payload.output ?? end.payload.error;
  const text = typeof o === "string" ? o : o === undefined || o === null ? undefined : JSON.stringify(o, null, 2);
  return text === undefined ? undefined : ((await outputRead(blobs, end.blobs, text)).full ?? text);
}

/**
 * A tool input read back. An event's blobs can hold other things (a hook line
 * too long to keep inline), so a blob counts only when it fits: the stored
 * preview string is its start, or the stored object (strings cut, shape kept)
 * has the same keys and was cut. `cut` as in outputRead.
 */
async function inputRead(blobs: BlobStore | undefined, start: AgentEvent | undefined): Promise<{ value: unknown; cut: boolean }> {
  const input = start?.payload.input;
  if (input === undefined || input === null) return { value: input, cut: false };
  const json = typeof input === "object" ? JSON.stringify(input) : undefined;
  const kept = typeof input === "string" ? keptOf(input) : undefined;
  if (kept === undefined && !json?.includes("…")) return { value: input, cut: false };
  const sure = typeof input === "string" ? BYTES_MARK.test(input) : BYTES_MARK_IN_JSON.test(json!);
  if (!start?.blobs?.length) return { value: input, cut: sure };
  const keys = (v: object) => Object.keys(v).sort().join("\u0000");
  let missing = false;
  for (const ref of start.blobs) {
    const b = await blobText(blobs, ref);
    if (b === undefined) {
      missing = true;
      continue;
    }
    if (typeof input === "string") {
      if (!kept || !b.startsWith(kept)) continue;
      try {
        return { value: JSON.parse(b) as unknown, cut: false };
      } catch {
        return { value: b, cut: false };
      }
    }
    try {
      const v = JSON.parse(b) as unknown;
      if (typeof v === "object" && v !== null && Array.isArray(v) === Array.isArray(input) && keys(v) === keys(input as object)) return { value: v, cut: false };
    } catch {
      // not JSON
    }
  }
  return { value: input, cut: sure || missing };
}

/** A tool input whole: the stored value, or the blob it was cut from (inputRead). */
export async function fullInput(blobs: BlobStore | undefined, start: AgentEvent | undefined): Promise<unknown> {
  return (await inputRead(blobs, start)).value;
}

/**
 * `e` with everything cut read back whole (withWholePayload, then a tool
 * call's input and a tool result's output and error, which adapters cut
 * without marking the event `truncated`), and the fields that stay cut.
 */
export async function wholeEventRead(e: AgentEvent, blobs: BlobStore): Promise<WholeRead> {
  const skip = e.kind === "tool.start" ? ["input"] : e.kind === "tool.end" ? ["output", "error"] : [];
  const { event: w, cut } = await payloadRead(e, blobs, skip);
  if (w.kind === "tool.start") {
    const r = await inputRead(blobs, w);
    if (r.cut && !cut.includes("input")) cut.push("input");
    return { event: r.value === w.payload.input ? w : { ...w, payload: { ...w.payload, input: r.value } }, cut };
  }
  if (w.kind !== "tool.end") return { event: w, cut };
  let payload = w.payload;
  for (const k of ["output", "error"] as const) {
    const v = str(payload[k]);
    if (v === undefined) continue;
    const r = await outputRead(blobs, w.blobs, v);
    if (r.full !== undefined) payload = { ...payload, [k]: r.full };
    else if (r.cut && !cut.includes(k)) cut.push(k);
  }
  return { event: payload === w.payload ? w : { ...w, payload }, cut };
}

/** `e` with everything cut read back whole (wholeEventRead). */
export async function wholeEvent(e: AgentEvent, blobs: BlobStore): Promise<AgentEvent> {
  return (await wholeEventRead(e, blobs)).event;
}

/** How many events read their blobs at once. */
const BLOB_READS = 8;

/** `events` through `each`, BLOB_READS at a time, in order. */
export async function mapWhole(events: readonly AgentEvent[], blobs: BlobStore, each: (e: AgentEvent, blobs: BlobStore) => Promise<AgentEvent> = wholeEvent): Promise<AgentEvent[]> {
  const out: AgentEvent[] = new Array(events.length);
  let i = 0;
  const worker = async () => {
    while (i < events.length) {
      const n = i++;
      out[n] = await each(events[n]!, blobs);
    }
  };
  await Promise.all(Array.from({ length: Math.min(BLOB_READS, events.length) }, worker));
  return out;
}
