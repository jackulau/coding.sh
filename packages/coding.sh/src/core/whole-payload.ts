// Stored events keep previews: an adapter cuts a long prompt, reply, tool input
// or tool output (clipText / clipValue in src/adapters/_shared/normalize.ts) and
// puts the whole value in a blob listed in event.blobs; serve and the OTLP
// mapper move a long field to a blob named by `<key>Blob`. These read the
// whole value back. An event's blobs can hold other things (the raw line or
// hook payload), so a blob counts only when it fits the preview: it starts with
// the preview (without its "…"), or, for a cut tool input, it is JSON with the
// same keys. `show --json`, `export --evidence` and `export trajectories` use them.
import type { AgentEvent } from "../schema/index.ts";
import type { BlobStore } from "./types.ts";

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

async function blobText(blobs: BlobStore | undefined, ref: string): Promise<string | undefined> {
  if (!blobs) return undefined;
  try {
    return await blobs.getText(ref);
  } catch {
    return undefined;
  }
}

/**
 * The whole text behind a cut preview: the first of `refs` whose blob starts
 * with the preview (without its "…") and is longer. A blob that does not start
 * with it, such as a raw hook payload, is never taken for the text.
 */
export async function wholeText(cut: string, refs: readonly string[], blobs: BlobStore): Promise<string | undefined> {
  const preview = cut.endsWith("…") ? cut.slice(0, -1) : cut;
  for (const ref of refs) {
    const full = await blobs.getText(ref).catch(() => undefined);
    if (full !== undefined && full.length > preview.length && full.startsWith(preview)) return full;
  }
  return undefined;
}

/**
 * One event with every cut text read back whole: a `<key>Blob` ref back into
 * `<key>` (serve and the OTLP mapper offload that way), and a cut string of a
 * `truncated` event from the event's blobs (an adapter's clip). `truncated`
 * goes when nothing stays cut.
 */
export async function withWholePayload(e: AgentEvent, blobs: BlobStore): Promise<AgentEvent> {
  const p = e.payload;
  const own = Object.keys(p).filter((k) => k.endsWith("Blob") && k.length > 4 && typeof p[k] === "string" && typeof p[k.slice(0, -4)] === "string").map((k) => k.slice(0, -4));
  const clipped = p.truncated === true ? Object.keys(p).filter((k) => !own.includes(k) && typeof p[k] === "string" && (p[k] as string).endsWith("…")) : [];
  if (!own.length && !clipped.length) return e;
  const shared = [...(e.blobs ?? [])].reverse();
  const next: Record<string, unknown> = { ...p };
  let cut = 0;
  for (const k of own) {
    const full = await wholeText(p[k] as string, [p[`${k}Blob`] as string, ...shared], blobs);
    if (full === undefined) cut++;
    else {
      next[k] = full;
      delete next[`${k}Blob`];
    }
  }
  for (const k of clipped) {
    const full = await wholeText(p[k] as string, shared, blobs);
    if (full === undefined) cut++;
    else next[k] = full;
  }
  if (cut === own.length + clipped.length) return e;
  if (!cut) delete next.truncated;
  return { ...e, payload: next };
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

/** A tool output string whole: itself, or the blob (or string inside a JSON blob) it was cut from. */
async function wholeOutput(blobs: BlobStore | undefined, refs: readonly string[] | undefined, text: string): Promise<string> {
  if (!text.endsWith("…") || !refs?.length) return text;
  const prefix = text.slice(0, -1);
  if (!prefix) return text;
  for (const ref of refs) {
    const b = await blobText(blobs, ref);
    if (b === undefined) continue;
    if (b.startsWith(prefix)) return b;
    try {
      const hit = findString(JSON.parse(b), prefix);
      if (hit !== undefined) return hit;
    } catch {
      // not JSON
    }
  }
  return text;
}

/** A tool output whole: the stored text, or the blob it was cut from. */
export async function fullOutput(blobs: BlobStore | undefined, end: AgentEvent): Promise<string | undefined> {
  const o = end.payload.output ?? end.payload.error;
  const text = typeof o === "string" ? o : o === undefined || o === null ? undefined : JSON.stringify(o, null, 2);
  return text === undefined ? undefined : wholeOutput(blobs, end.blobs, text);
}

/**
 * A tool input whole: the stored value, or the blob it was cut from. An event's
 * blobs can hold other things (a hook line too long to keep inline), so a blob
 * counts only when it fits: the stored preview string is its start, or the
 * stored object (strings cut, shape kept) has the same keys and was cut.
 */
export async function fullInput(blobs: BlobStore | undefined, start: AgentEvent | undefined): Promise<unknown> {
  const input = start?.payload.input;
  if (!start?.blobs?.length || input === undefined || input === null) return input;
  const keys = (v: object) => Object.keys(v).sort().join("\u0000");
  const cutObject = typeof input === "object" && JSON.stringify(input).includes("…");
  if (typeof input !== "string" && !cutObject) return input;
  for (const ref of start.blobs) {
    const b = await blobText(blobs, ref);
    if (b === undefined) continue;
    if (typeof input === "string") {
      if (!input.endsWith("…") || !b.startsWith(input.slice(0, -1))) continue;
      try {
        return JSON.parse(b) as unknown;
      } catch {
        return b;
      }
    }
    try {
      const v = JSON.parse(b) as unknown;
      if (typeof v === "object" && v !== null && Array.isArray(v) === Array.isArray(input) && keys(v) === keys(input as object)) return v;
    } catch {
      // not JSON
    }
  }
  return input;
}

/**
 * `e` with everything cut read back whole: withWholePayload, then a tool
 * call's input and a tool result's output and error, which adapters cut
 * without marking the event `truncated`.
 */
export async function wholeEvent(e: AgentEvent, blobs: BlobStore): Promise<AgentEvent> {
  const w = await withWholePayload(e, blobs);
  if (w.kind === "tool.start") {
    const input = await fullInput(blobs, w);
    return input === w.payload.input ? w : { ...w, payload: { ...w.payload, input } };
  }
  if (w.kind !== "tool.end") return w;
  let payload = w.payload;
  for (const k of ["output", "error"] as const) {
    const v = str(payload[k]);
    if (v === undefined) continue;
    const full = await wholeOutput(blobs, w.blobs, v);
    if (full !== v) payload = { ...payload, [k]: full };
  }
  return payload === w.payload ? w : { ...w, payload };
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
