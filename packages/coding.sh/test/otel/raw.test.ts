// A model call's source span keeps its input history once, as the message blocks
// of proxy/blocks.ts (otel/raw.ts): every reader gets the span back byte for
// byte, documents written before (v0) still read, a long conversation costs
// about its own size, and gc and purge follow the blocks.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { defaultConfig } from "../../src/core/config.ts";
import { gc } from "../../src/core/gc.ts";
import { createRedactor } from "../../src/core/redact.ts";
import { buildSession } from "../../src/core/sessions.ts";
import type { BlobMeta, BlobStore, IndexStore } from "../../src/core/types.ts";
import { decodeLogsJson, decodeTraceJson } from "../../src/otel/json.ts";
import { type MapContext, mapLogs, mapTraces, mergeCallCopies, TraceSessionMap } from "../../src/otel/map.ts";
import { isPagedRaw, pageRaw, rawBlobRefs, readableBlobs, restoreRaw, splitJsonArray, storedBlobs } from "../../src/otel/raw.ts";
import { createOtlpPipeline, defaultEnricher } from "../../src/otel/receiver.ts";
import { BIG_BYTES, BLOB_DELETES_KEY, RecentBlobs } from "../../src/proxy/blocks.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { openBlobStore } from "../../src/store/factory.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";
import { purgeLiterals } from "../../src/store/purge.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { drainExport } from "../integrations/gateway/_fixtures.ts";
import { ageBlob, closeBlobs, fsBlobs } from "../store/_blobs.ts";
import { fixture, otlpLogs, sAttr } from "./_encode.ts";

const roots: string[] = [];
after(async () => {
  await closeBlobs();
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "csh-otel-raw-"));
  roots.push(d);
  return d;
};

const DAY = 86_400_000;
const BS = String.fromCharCode(92);
const E_ACUTE = String.fromCharCode(0xe9);
/** In a tool result of every conversation; no redaction rule knows it (purge's case). */
const LITERAL = "deploy-key-7f3a9c2b11";

type Msg = Record<string, unknown>;
interface Shape {
  tag?: string;
  /** The call whose history a summary rewrites (default 30). */
  compactAt?: number;
}

/** Message i of an agent conversation in GenAI semconv parts: a system prompt, a question, tool calls and long tool results. */
function message(i: number, tag = ""): Msg {
  if (i === 0) return { role: "system", parts: [{ type: "text", content: "You are a coding agent. Use the tools." }] };
  if (i === 1) return { role: "user", parts: [{ type: "text", content: `Fix the failing test in caf${E_ACUTE}.ts${tag}.` }] };
  if (i % 2 === 0) return { role: "assistant", parts: [{ type: "text", content: `step ${i}${tag}` }, { type: "tool_call", id: `call_${i}`, name: "bash", arguments: { command: `npm test -- --grep case${i}` } }] };
  const extra = i === 7 ? ` ${LITERAL}` : "";
  return { role: "tool", parts: [{ type: "tool_call_response", id: `call_${i - 1}`, response: `${"ok ".repeat(40 + (i % 7) * 30)}line ${i}${extra}${tag}` }] };
}

/** The input history of model call n: a tool call and its result more each call; from compactAt a summary stands for all but the system prompt. */
function history(n: number, shape: Shape = {}): Msg[] {
  const { tag = "", compactAt = 30 } = shape;
  if (n < compactAt) return Array.from({ length: 2 * n + 2 }, (_, i) => message(i, tag));
  const summary = { role: "user", parts: [{ type: "text", content: `Summary of the first ${compactAt} steps${tag}.` }] };
  return [message(0, tag), summary, ...Array.from({ length: 2 * (n - compactAt) + 2 }, (_, i) => message(2 * compactAt + i, tag))];
}

/** JSON as Python's json.dumps writes it: ", " and ": " between items, anything past ASCII escaped. */
function pyDumps(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(", ")}]`;
  if (v !== null && typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${pyDumps(k)}: ${pyDumps(x)}`).join(", ")}}`;
  return JSON.stringify(v).replace(/[^ -~]/g, (c) => `${BS}u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

type Encode = (h: Msg[]) => unknown;
const FIXTURE = fixture("genai-semconv.json");

/**
 * The fixture's trace with its first model call repeated as calls `from`..`to`-1
 * of one conversation, each sending its whole history as gen_ai.input.messages
 * (`encode`: a string attribute's text, or an array of OTLP values).
 */
function conversation(to: number, opts: Shape & { from?: number; encode?: Encode } = {}): unknown {
  const { from = 0, encode = JSON.stringify, tag = "" } = opts;
  const req = structuredClone(FIXTURE);
  const ss = req.resourceSpans[0].scopeSpans[0];
  const root = ss.spans.find((s: { parentSpanId?: string }) => !s.parentSpanId);
  const chat = ss.spans.find((s: { name: string }) => s.name.startsWith("chat"));
  const t0 = BigInt(chat.startTimeUnixNano);
  const calls = Array.from({ length: to - from }, (_, k) => {
    const n = from + k;
    const s = structuredClone(chat);
    s.spanId = (0xc0000000 + n).toString(16).padStart(16, "0");
    s.startTimeUnixNano = String(t0 + BigInt(n) * 10_000_000n);
    s.endTimeUnixNano = String(t0 + BigInt(n) * 10_000_000n + 5_000_000n);
    const v = encode(history(n, opts));
    const value = typeof v === "string" ? { stringValue: v } : { arrayValue: { values: v } };
    s.attributes = s.attributes.map((a: { key: string }) => (a.key === "gen_ai.input.messages" ? { key: a.key, value } : a));
    return s;
  });
  ss.spans = from === 0 ? [root, ...calls] : calls;
  if (tag) for (const s of ss.spans) s.traceId = createHash("sha256").update(tag).digest("hex").slice(0, 32);
  return req;
}

interface Mapped {
  blobs: BlobStore;
  events: AgentEvent[];
}

async function mapRaw(req: unknown, opts: Partial<MapContext> = {}, blobs: BlobStore = new MemoryBlobStore()): Promise<Mapped> {
  const ctx: MapContext = { maxInlineBytes: 4096, blob: (d) => blobs.put(d), traceSessions: new TraceSessionMap(), ...opts };
  return { blobs, events: (await mapTraces(decodeTraceJson(req), ctx)).events };
}

/**
 * Paged events are the unpaged ones but for blobs[0] of a model call's (the v1
 * document, which reads back as the v0 one) and payload.rawPaged on the event
 * that marks it. Returns how many are marked.
 */
async function sameAsUnpaged(paged: Mapped, flat: Mapped, kind: AgentEvent["kind"] = "llm.call"): Promise<number> {
  assert.equal(paged.events.length, flat.events.length);
  const view = readableBlobs(paged.blobs);
  let marked = 0;
  for (const [i, e] of paged.events.entries()) {
    const f = flat.events[i]!;
    const { rawPaged, ...payload } = e.payload;
    if (rawPaged !== undefined) {
      assert.equal(rawPaged, true);
      assert.equal(e.kind, kind);
      assert.ok(isPagedRaw((await paged.blobs.getText(e.blobs![0]!))!), "a marked event points at a v1 document");
      marked++;
    }
    assert.deepEqual({ ...e, payload, blobs: undefined }, { ...f, blobs: undefined }, `event ${i} (${e.kind})`);
    assert.equal(e.blobs?.length, f.blobs?.length);
    for (const [k, ref] of (e.blobs ?? []).entries()) {
      const want = f.blobs![k]!;
      if (k > 0 || rawPaged === undefined) assert.ok(ref === want || isPagedRaw((await paged.blobs.getText(ref))!), `event ${i} blob ${k}`);
      assert.equal(await view.getText(ref), await flat.blobs.getText(want), `event ${i} blob ${k} reads back the same`);
      assert.ok(Buffer.from((await view.get(ref))!).equals(Buffer.from((await flat.blobs.get(want))!)));
    }
  }
  return marked;
}

async function storedBytes(blobs: BlobStore): Promise<number> {
  let n = 0;
  for await (const ref of blobs.list()) n += (await blobs.get(ref))!.byteLength;
  return n;
}

async function listed(blobs: BlobStore): Promise<string[]> {
  const out: string[] = [];
  for await (const ref of blobs.list()) out.push(ref);
  return out.sort();
}

/** A memory store counting its puts. */
class CountingBlobs extends MemoryBlobStore {
  puts = 0;
  override async put(data: Uint8Array | string, meta?: BlobMeta): Promise<string> {
    this.puts++;
    return super.put(data, meta);
  }
}

/** A memory store counting its has() calls and the refs they ask about. */
class HasCounting extends MemoryBlobStore {
  calls = 0;
  refs = 0;
  override async has(refs: string[]): Promise<boolean[]> {
    this.calls++;
    this.refs += refs.length;
    return super.has(refs);
  }
}

/** A write-behind batch of `store`, as BlobStore.batch gives one: puts land here (counted) until flush() copies them over; has() sees both. */
class CountingBatch extends CountingBlobs {
  readonly store: BlobStore;
  constructor(store: BlobStore) {
    super();
    this.store = store;
  }
  override async has(refs: string[]): Promise<boolean[]> {
    const [mine, stored] = [await super.has(refs), await this.store.has(refs)];
    return refs.map((_, i) => mine[i]! || stored[i]!);
  }
  async flush(): Promise<void> {
    for (const ref of await listed(this)) await this.store.put((await this.get(ref))!);
  }
}

/** The attributes of a gen_ai.client.inference.operation.details log record whose input is `history(n)`. */
const detailsAttrs = (n: number) => [
  sAttr("event.name", "gen_ai.client.inference.operation.details"),
  sAttr("gen_ai.request.model", "gpt-4o"),
  sAttr("gen_ai.input.messages", JSON.stringify(history(n))),
  sAttr("gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Done." }] }])),
];

const doc = (attributes: Record<string, unknown>, more: Record<string, unknown> = {}) =>
  JSON.stringify({ format: "otlp.span", v: 0, resource: { "service.name": "agent" }, scope: { name: "test" }, span: { traceId: "t1", spanId: "s1", name: "chat gpt-4o", attributes, ...more } });

interface V1 {
  v: number;
  history: { at: unknown[]; text?: string[]; messages: { $blocks: string[]; $tail: unknown[] } }[];
  span: { attributes: Record<string, unknown>; events?: { attributes: Record<string, unknown> }[] };
}

async function roundTrip(text: string, blobs: BlobStore = new MemoryBlobStore()): Promise<V1> {
  const paged = await pageRaw(text, blobs);
  assert.ok(paged !== undefined && isPagedRaw(paged), "stored as v1");
  assert.equal(await restoreRaw(blobs, paged), text, "read back byte for byte");
  return JSON.parse(paged);
}

describe("splitJsonArray", () => {
  it("splits a JSON array text at its top-level elements and keeps the frame", () => {
    assert.deepEqual(splitJsonArray('[1,"a",{"b":[2,3]},null]'), { frame: ["[", ",", "]"], elements: ["1", '"a"', '{"b":[2,3]}', "null"] });
    assert.deepEqual(splitJsonArray(" [ 1 ,  2 ] \n"), { frame: [" [ ", " ,  ", " ] \n"], elements: ["1", "2"] });
    assert.deepEqual(splitJsonArray('[{"a":1}]'), { frame: ["[", "", "]"], elements: ['{"a":1}'] });
    // Brackets, braces and commas inside strings, and escaped quotes, are not structure.
    const tricky = `["a,]${BS}"b", {"c":"}]${BS}${BS}"}, [[]]]`;
    assert.deepEqual(splitJsonArray(tricky)?.elements, [`"a,]${BS}"b"`, `{"c":"}]${BS}${BS}"}`, "[[]]"]);
  });

  it("gives nothing for an empty array, a non-array, mixed separators or trailing text", () => {
    for (const s of ["", "[]", " [ ] ", "{}", '"[1]"', "[1,2", "[1] x", "[1, 2,3]", "[1,,2]", "[1 2]", '["open]']) assert.equal(splitJsonArray(s), undefined, s);
  });
});

describe("pageRaw and restoreRaw", () => {
  it("a string history is split at its messages, stored as blocks, and read back byte for byte", async () => {
    const blobs = new MemoryBlobStore();
    const v1 = await roundTrip(doc({ "gen_ai.operation.name": "chat", "gen_ai.input.messages": JSON.stringify(history(25)) }), blobs);
    assert.equal(v1.v, 1);
    assert.equal(v1.span.attributes["gen_ai.input.messages"], null);
    assert.deepEqual(
      v1.history.map((e) => [e.at, e.text]),
      [[["span", "attributes", "gen_ai.input.messages"], ["[", ",", "]"]]],
    );
    assert.ok(v1.history[0]!.messages.$blocks.length > 0);
    assert.ok(!JSON.stringify(v1).includes("line 9"), "the early messages are in the blocks, not the document");
  });

  it("non-canonical JSON comes back as written: spacing, number forms, escapes, duplicate keys, $raw lookalikes", async () => {
    const odd = [
      pyDumps(message(1)),
      '{"role":"user","n":1.0}',
      `{"role":"user","text":"caf${BS}u00e9 ${BS}/ done"}`,
      '{"a":1,"a":2}',
      '{"$raw":"not mine"}',
      '{"$raw":1}',
      `"caf${E_ACUTE}, a bare string"`,
      "42",
      "-0",
      "12345678901234567890",
      "null",
      "[1,[2]]",
    ];
    const elements = [...history(12).map((m) => JSON.stringify(m)), ...odd];
    for (const [open, sep, close] of [["[", ", ", "]"], ["  [\n", ",\n", "\n]  "], ["[", ",", "]"]]) {
      const value = open + elements.join(sep) + close;
      const v1 = await roundTrip(doc({ "gen_ai.input.messages": value }));
      assert.deepEqual(v1.history[0]!.text, [open, sep, close]);
    }
    // Python's json.dumps, as a Python SDK writes the attribute: every message spaced, escapes for non-ASCII.
    await roundTrip(doc({ "gen_ai.input.messages": pyDumps(history(25)) }));
    await roundTrip(doc({ "gen_ai.input.messages": JSON.stringify(history(25), null, 2) }));
  });

  it("an array history: its elements are the messages", async () => {
    const strings = await roundTrip(doc({ "gen_ai.input.messages": history(25).map((m) => JSON.stringify(m)) }));
    assert.equal(strings.history[0]!.text, undefined);
    assert.ok(strings.history[0]!.messages.$tail.every((e) => typeof e === "string"), "a string message is a blob of its own");
    const objects = await roundTrip(doc({ "gen_ai.input.messages": history(25) }));
    assert.ok(objects.history[0]!.messages.$blocks.length > 0);
  });

  it("a message over BIG_BYTES gets a blob of its own, which the next call shares", async () => {
    const big = { role: "tool", parts: [{ type: "tool_call_response", id: "call_2", response: "x".repeat(BIG_BYTES + 100) }] };
    const h = [message(0), message(1), message(2), big];
    const blobs = new MemoryBlobStore();
    const v1 = await roundTrip(doc({ "gen_ai.input.messages": JSON.stringify(h) }), blobs);
    assert.equal(v1.history[0]!.messages.$blocks.length, 0);
    assert.equal(v1.history[0]!.messages.$tail.filter((e) => typeof e === "string").length, 1);
    const before = (await listed(blobs)).length;
    await roundTrip(doc({ "gen_ai.input.messages": JSON.stringify([...h, message(4)]) }), blobs);
    assert.equal((await listed(blobs)).length, before, "no new blob for the big message");
  });

  it("history in a span event, in a log record, and under two keys of one span", async () => {
    const event = await roundTrip(doc({ "gen_ai.operation.name": "chat" }, { events: [{ timeUnixNano: "1", name: "gen_ai.client.inference.operation.details", attributes: { "gen_ai.input.messages": JSON.stringify(history(25)) } }] }));
    assert.deepEqual(event.history[0]!.at, ["span", "events", 0, "attributes", "gen_ai.input.messages"]);
    assert.equal(event.span.events![0]!.attributes["gen_ai.input.messages"], null);
    const log = JSON.stringify({ format: "otlp.log", v: 0, resource: {}, scope: { name: "x" }, log: { eventName: "gen_ai.client.inference.operation.details", attributes: { "gen_ai.input.messages": JSON.stringify(history(25)) } } });
    const logV1 = await roundTrip(log);
    assert.deepEqual(logV1.history[0]!.at, ["log", "attributes", "gen_ai.input.messages"]);
    const two = await roundTrip(doc({ "ai.prompt.messages": pyDumps(history(20)), "gen_ai.input.messages": history(25) }));
    assert.deepEqual(two.history.map((e) => e.at.at(-1)), ["ai.prompt.messages", "gen_ai.input.messages"]);
  });

  it("a short, empty, absent or unsplittable history stays v0 and stores nothing", async () => {
    const blobs = new MemoryBlobStore();
    const long = JSON.stringify(history(25));
    const cases: Record<string, unknown>[] = [
      {},
      { "gen_ai.input.messages": "[]" },
      { "gen_ai.input.messages": " [ ] " },
      { "gen_ai.input.messages": [] },
      { "gen_ai.input.messages": JSON.stringify(history(1)) },
      { "gen_ai.input.messages": history(1) },
      { "gen_ai.prompt": "What's the weather in Paris?" },
      { "gen_ai.input.messages": 42 },
      { "gen_ai.input.messages": long.slice(0, -1) },
      { "gen_ai.input.messages": `${long} and more` },
      { "gen_ai.input.messages": `[${history(25).map((m, i) => JSON.stringify(m) + (i % 2 ? ", " : ",")).join("").slice(0, -1)}]` },
      { "llm.input_messages": long },
    ];
    for (const attrs of cases) assert.equal(await pageRaw(doc(attrs), blobs), undefined, JSON.stringify(attrs).slice(0, 80));
    const paged = doc({ "gen_ai.input.messages": long });
    // Not v0, a document already holding `history`, and a text JSON.stringify would not give.
    assert.equal(await pageRaw(paged.replace('"v":0', '"v":2'), blobs), undefined);
    assert.equal(await pageRaw(`${paged.slice(0, -1)},"history":[]}`, blobs), undefined);
    assert.equal(await pageRaw(paged.replace('"scope":', '"scope" :'), blobs), undefined);
    assert.equal(await pageRaw("not json", blobs), undefined);
    assert.deepEqual(await listed(blobs), []);
  });

  it("a v0 document and any other text read as they are; a v1 document missing a block reads as stored, not wrong", async () => {
    const blobs = new MemoryBlobStore();
    const text = doc({ "gen_ai.input.messages": JSON.stringify(history(25)) });
    assert.equal(await restoreRaw(blobs, text), text);
    for (const other of ["not json", '{"format":"otlp.span","v":1,', "{}", ""]) assert.equal(await restoreRaw(blobs, other), other);
    const paged = (await pageRaw(text, blobs))!;
    const v1 = JSON.parse(paged);
    // An entry naming no history attribute, or one that holds a value, is not followed.
    for (const at of [["span", "attributes", "gen_ai.operation.name"], ["span", "attributes"], ["span", "events", 0, "attributes", "gen_ai.input.messages"]]) {
      const wrong = JSON.stringify({ ...v1, history: [{ ...v1.history[0], at }] });
      assert.equal(await restoreRaw(blobs, wrong), wrong, JSON.stringify(at));
    }
    const filled = JSON.stringify({ ...v1, span: { ...v1.span, attributes: { ...v1.span.attributes, "gen_ai.input.messages": "x" } } });
    assert.equal(await restoreRaw(blobs, filled), filled);
    await blobs.delete(v1.history[0].messages.$blocks[0]);
    assert.equal(await restoreRaw(blobs, paged), paged);
  });

  it("a growing conversation's blob bytes grow with its length, not its square", async () => {
    const bytes = async (calls: number) => {
      const blobs = new MemoryBlobStore();
      let whole = 0;
      for (let n = 0; n < calls; n++) {
        const text = doc({ "gen_ai.input.messages": JSON.stringify(history(n, { compactAt: Infinity })) });
        whole += Buffer.byteLength(text);
        await blobs.put((await pageRaw(text, blobs)) ?? text);
      }
      return { stored: await storedBytes(blobs), whole };
    };
    const [b60, b120] = [await bytes(60), await bytes(120)];
    assert.ok(b120.whole / b60.whole > 3.5, "whole documents grow about 4x when the conversation doubles");
    assert.ok(b120.stored / b60.stored < 2.3, `paged ones about 2x (${b60.stored} -> ${b120.stored} bytes)`);
    assert.ok(b120.stored < b120.whole / 5, `${b120.stored} bytes against ${b120.whole} whole`);
  });

  it("puts known stored (RecentBlobs) are skipped, and the document still reads", async () => {
    const blobs = new CountingBlobs();
    const seen = new RecentBlobs();
    const text = (n: number) => doc({ "gen_ai.input.messages": JSON.stringify(history(n)) });
    await pageRaw(text(24), blobs, seen);
    const fresh = new CountingBlobs();
    await pageRaw(text(25), fresh);
    blobs.puts = 0;
    const paged = (await pageRaw(text(25), blobs, seen))!;
    assert.ok(blobs.puts < fresh.puts, `${blobs.puts} puts against ${fresh.puts} without RecentBlobs`);
    assert.equal(await restoreRaw(blobs, paged), text(25));
  });
});

describe("the read view", () => {
  it("readableBlobs gives a v1 document back as written; storedBlobs, puts and listing see the stored bytes", async () => {
    const inner = new MemoryBlobStore();
    const view = readableBlobs(inner);
    assert.equal(readableBlobs(view), view, "wrapping twice gives the first view");
    assert.equal(storedBlobs(view), inner);
    assert.equal(storedBlobs(inner), inner);
    assert.equal(view.kind, "memory");
    const text = doc({ "gen_ai.input.messages": JSON.stringify(history(25)) });
    const ref = await view.put((await pageRaw(text, view))!);
    assert.equal(await view.getText(ref), text);
    assert.equal(Buffer.from((await view.get(ref))!).toString("utf8"), text);
    assert.ok(isPagedRaw((await inner.getText(ref))!), "stored as v1");
    const plain = await view.put(text);
    assert.equal(await view.getText(plain), text, "a v0 document reads as it is");
    assert.deepEqual(await view.has([ref, plain]), [true, true]);
    assert.deepEqual(await listed(view), await listed(inner));
    assert.equal(await view.get("0".repeat(64)), undefined);
    assert.equal(await view.getText("0".repeat(64)), undefined);
  });

  it("a store opened by the factory reads through the view", async () => {
    const root = tmp();
    const blobs = await openBlobStore("memory://", defaultConfig({ CODING_SH_HOME: join(root, "home"), HOME: root }));
    assert.notEqual(storedBlobs(blobs), blobs);
    const text = doc({ "gen_ai.input.messages": JSON.stringify(history(25)) });
    const ref = await blobs.put((await pageRaw(text, blobs))!);
    assert.equal(await blobs.getText(ref), text);
  });
});

describe("OTel model-call spans with their history in blocks", () => {
  it("map the same events, and every blob reads back the same, as before (real fixture span; string, Python, pretty and array histories)", async () => {
    const encodings: [string, Encode][] = [
      ["JSON", JSON.stringify],
      ["Python", pyDumps],
      ["pretty", (h) => JSON.stringify(h, null, 2)],
      ["array", (h) => h.map((m) => ({ stringValue: JSON.stringify(m) }))],
    ];
    for (const [name, encode] of encodings) {
      const req = conversation(40, { encode });
      const marked = await sameAsUnpaged(await mapRaw(req), await mapRaw(req, { pageHistory: false }));
      assert.ok(marked >= 20, `${name}: ${marked} of 40 calls paged`);
    }
  });

  it("history is redacted before it is stored", async () => {
    const redactor = createRedactor();
    const secret = ["sk-proj-", "Rz8Lw2Xc4Vb6Nm1KsJq7", "T3BlbkFJ", "a9Zp0Qe5Yh2Ut8Gi4Do6"].join("");
    const req = conversation(30, { encode: (h) => JSON.stringify(h.map((m, i) => (i === 5 ? { ...m, parts: [{ type: "text", content: `key ${secret}` }] } : m))) });
    const paged = await mapRaw(req, { redactor });
    assert.ok((await sameAsUnpaged(paged, await mapRaw(req, { redactor, pageHistory: false }))) > 0);
    for (const ref of await listed(paged.blobs)) assert.ok(!(await paged.blobs.getText(ref))!.includes(secret.slice(8, 28)), "no block holds the secret");
  });

  it("a details log record's history is paged too, marked on its assistant.message", async () => {
    const attrs = detailsAttrs(25);
    const run = async (opts: Partial<MapContext>) => {
      const blobs = new MemoryBlobStore();
      const ctx: MapContext = { maxInlineBytes: 4096, blob: (d) => blobs.put(d), traceSessions: new TraceSessionMap(), ...opts };
      return { blobs, events: (await mapLogs(decodeLogsJson(otlpLogs("weather_bot", "", attrs)), ctx)).events };
    };
    assert.equal(await sameAsUnpaged(await run({}), await run({ pageHistory: false }), "assistant.message"), 1);
  });

  it("the pipeline puts the blocks consecutive calls share once, and a batch's only once it is flushed", async () => {
    const first = decodeTraceJson(conversation(25));
    const second = decodeTraceJson(conversation(30, { from: 25 }));
    const puts = async (warm: "none" | "direct" | "batch" | "committed") => {
      const blobs = new CountingBlobs();
      const p = createOtlpPipeline({ store: new MemoryIndexStore(), blobs });
      if (warm === "direct") await p.map("traces", first);
      if (warm === "batch" || warm === "committed") {
        const batch = new CountingBatch(blobs);
        await p.map("traces", first, batch);
        if (warm === "committed") {
          await batch.flush();
          p.committed(batch);
        }
      }
      const into = new CountingBatch(blobs);
      const { events } = await p.map("traces", second, into);
      await into.flush();
      // The second request's documents read back whole from the store.
      const raw = events.filter((e) => e.payload.rawPaged === true);
      assert.equal(raw.length, 5);
      for (const e of raw) assert.equal(JSON.parse((await readableBlobs(blobs).getText(e.blobs![0]!))!).v, 0);
      return into.puts;
    };
    const cold = await puts("none");
    assert.equal(await puts("batch"), cold, "an unflushed batch's blocks are put again");
    assert.ok((await puts("committed")) < cold, "a committed batch's are not");
    assert.ok((await puts("direct")) < cold, "nor are the store's own puts");
  });

  it("metadata mode stores no blob, history or not", async () => {
    const blobs = new CountingBlobs();
    const hash = async (d: Uint8Array | string) => createHash("sha256").update(d).digest("hex");
    const p = createOtlpPipeline({ store: new MemoryIndexStore(), blobs, keepRaw: false, blob: hash });
    const { events } = await p.map("traces", decodeTraceJson(conversation(40)));
    assert.ok(events.length > 40);
    assert.equal(blobs.puts, 0);
    assert.ok(events.every((e) => e.payload.rawPaged === undefined));
  });

  it("serve puts a block again when a purge in another process deleted it, though it remembers putting it", async () => {
    const root = tmp();
    const blobs = fsBlobs(join(root, "blobs"));
    const view = readableBlobs(blobs);
    const dbPath = join(root, "index.db");
    const index = await SqliteIndexStore.open(dbPath);
    try {
      // serve's pipeline: no batch, so it writes to the store and remembers what it put (RecentBlobs).
      const p = createOtlpPipeline({ store: index, blobs: view });
      const all: AgentEvent[] = [];
      const ingest = async (req: unknown) => {
        const { events } = await p.map("traces", decodeTraceJson(req));
        await index.putEvents(events);
        all.push(...events);
        await index.upsertSession(buildSession(all));
        return events.filter((e) => e.payload.rawPaged === true);
      };
      const first = await ingest(conversation(25));
      assert.ok(first.length >= 10, `${first.length} calls paged`);
      // The literal sits in the first block of every call: purge rewrites that block and deletes the old one.
      const r = await purgeLiterals({ dbPath, blobs: view, literals: [LITERAL] });
      assert.ok(r.blobs >= 2, "the block, and the documents above it");
      // The next calls send the same first messages, so their first block hashes to the deleted ref.
      const later = await ingest(conversation(28, { from: 25 }));
      assert.equal(later.length, 3);
      for (const [k, e] of later.entries()) {
        const span = JSON.parse((await view.getText(e.blobs![0]!))!);
        assert.equal(span.v, 0, `call ${25 + k} reads back whole`);
        assert.equal(JSON.parse(span.span.attributes["gen_ai.input.messages"]).length, 2 * (25 + k) + 2);
      }
    } finally {
      await index.close();
    }
  });

  it("serve checks no remembered block while no gc or purge has marked the index, and without a kv one has() a request", async () => {
    const CALLS = 100;
    const run = async (store: IndexStore) => {
      const blobs = new HasCounting();
      const p = createOtlpPipeline({ store, blobs });
      let last: AgentEvent | undefined;
      // A request a call, as an agent exports them: each sends the whole history so far.
      for (let n = 0; n < CALLS; n++) {
        const { events } = await p.map("traces", decodeTraceJson(conversation(n + 1, { from: n, compactAt: CALLS })));
        last = events.find((e) => e.payload.rawPaged === true) ?? last;
      }
      const span = JSON.parse((await readableBlobs(blobs).getText(last!.blobs![0]!))!);
      assert.equal(JSON.parse(span.span.attributes["gen_ai.input.messages"]).length, 2 * (CALLS - 1) + 2, "the last call reads back whole");
      return blobs;
    };
    const marked = await run(new MemoryIndexStore());
    assert.equal(marked.refs, 0, `${marked.refs} refs checked in ${marked.calls} has() calls`);
    const plain = await run(Object.assign(new MemoryIndexStore(), { kvGet: undefined, kvSet: undefined }));
    assert.ok(plain.calls > 0 && plain.calls <= CALLS, `${plain.calls} has() calls for ${CALLS} requests`);
  });

  it("serve maps a request, and puts back a deleted block, when reading the delete mark fails", async () => {
    // Only the mark's read fails: the trace map's kv reads go on working.
    class FlakyMark extends MemoryIndexStore {
      down = true;
      override async kvGet(key: string): Promise<string | undefined> {
        if (this.down && key === BLOB_DELETES_KEY) throw new Error("index unreachable");
        return super.kvGet(key);
      }
    }
    const store = new FlakyMark();
    const blobs = new MemoryBlobStore();
    const view = readableBlobs(blobs);
    const p = createOtlpPipeline({ store, blobs: view });
    const ingest = async (req: unknown) => (await p.map("traces", decodeTraceJson(req))).events.filter((e) => e.payload.rawPaged === true);
    // Another process deletes the blocks of a stored call, which serve remembers putting.
    const drop = async (e: AgentEvent) => {
      const refs = await rawBlobRefs(blobs, e.blobs![0]!, new Set());
      assert.ok(refs.length > 0);
      for (const r of refs) await blobs.delete(r);
    };
    const readsBack = async (calls: AgentEvent[], from: number) => {
      for (const [k, e] of calls.entries()) {
        const span = JSON.parse((await view.getText(e.blobs![0]!))!);
        assert.equal(JSON.parse(span.span.attributes["gen_ai.input.messages"]).length, 2 * (from + k) + 2, `call ${from + k} reads back whole`);
      }
    };
    // The mark cannot be read from the pipeline's first request: Skips.begin reads it.
    const first = await ingest(conversation(25));
    assert.ok(first.length >= 10, `${first.length} calls paged`);
    await readsBack(first, 25 - first.length);
    await drop(first.at(-1)!);
    await readsBack(await ingest(conversation(26, { from: 25 })), 25);
    // The mark reads again, then fails once more: only Skips.confirm reads it now.
    store.down = false;
    const up = await ingest(conversation(27, { from: 26 }));
    store.down = true;
    await drop(up[0]!);
    await readsBack(await ingest(conversation(28, { from: 27 })), 27);
  });

  it("serve puts a block again when gc deleted it, though it remembers putting it", async () => {
    const root = tmp();
    const env = { CODING_SH_HOME: join(root, "home"), HOME: root };
    const blobs = fsBlobs(join(root, "blobs"));
    const view = readableBlobs(blobs);
    const index = await SqliteIndexStore.open(join(root, "index.db"));
    try {
      const p = createOtlpPipeline({ store: index, blobs: view });
      const ingest = async (req: unknown) => {
        const { events } = await p.map("traces", decodeTraceJson(req));
        await index.putEvents(events);
        await index.upsertSession(buildSession(events));
        return events.filter((e) => e.payload.rawPaged === true);
      };
      assert.ok((await ingest(conversation(25))).length >= 10);
      // The session goes, and a gc two days on sweeps its blocks.
      await index.deleteBefore(Date.now() + DAY);
      const r = await gc({ index, blobs: view, config: defaultConfig(env), env, judgeCacheDir: false, lock: false, now: Date.now() + 2 * DAY });
      assert.ok(r.blobs.deleted >= 10, `${r.blobs.deleted} blobs deleted`);
      // The next calls send the same first messages, so their first blocks hash to deleted refs.
      const later = await ingest(conversation(28, { from: 25 }));
      assert.equal(later.length, 3);
      for (const [k, e] of later.entries()) {
        const span = JSON.parse((await view.getText(e.blobs![0]!))!);
        assert.equal(span.v, 0, `call ${25 + k} reads back whole`);
        assert.equal(JSON.parse(span.span.attributes["gen_ai.input.messages"]).length, 2 * (25 + k) + 2);
      }
    } finally {
      await index.close();
    }
  });

  it("a model call an enricher maps to no llm.call (a gateway drain's attempt span) keeps its whole document", async () => {
    const req = drainExport();
    // The request (the root span) and its final attempt (a child chat span) both carry the history.
    for (const s of req.resourceSpans[0]!.scopeSpans[0]!.spans) {
      if (s.spanId === "1000000000000001" || s.spanId === "1000000000000004") s.attributes.push(sAttr("gen_ai.input.messages", JSON.stringify(history(25))));
    }
    const { blobs, events } = await mapRaw(req, { enrichSpan: defaultEnricher });
    const request = events.find((e) => e.spanId === "1000000000000001" && e.kind === "llm.call");
    assert.equal(request?.payload.rawPaged, true, "the request's llm.call marks its paged document");
    const attempt = events.find((e) => e.spanId === "1000000000000004");
    assert.equal(attempt?.kind, "span", "the drain enricher maps an attempt to a span");
    assert.equal(attempt.payload.rawPaged, undefined);
    const text = (await blobs.getText(attempt.blobs![0]!))!;
    assert.ok(text.startsWith('{"format":"otlp.span","v":0,'), "the attempt's source span is stored whole");
    assert.ok(text.includes("line 49"), "with its history");
    // gc reads blocks only through a marked event: no other event may point at a paged document.
    for (const e of events) {
      if (e.payload.rawPaged === true) continue;
      for (const ref of e.blobs ?? []) assert.ok(!isPagedRaw((await blobs.getText(ref)) ?? ""), `${e.kind} ${e.spanId} points at no paged document`);
    }
  });

  it("gc without a tool output cutoff still reads a details log record's history through its assistant.message", async () => {
    const root = tmp();
    const env = { CODING_SH_HOME: join(root, "home"), HOME: root };
    const blobs = fsBlobs(join(root, "blobs"));
    // The memory store answers no gcEventBlobs: gc lists the events itself.
    const index = new MemoryIndexStore();
    const ctx: MapContext = { maxInlineBytes: 4096, blob: (d) => blobs.put(d), traceSessions: new TraceSessionMap() };
    const { events } = await mapLogs(decodeLogsJson(otlpLogs("weather_bot", "", detailsAttrs(29))), ctx);
    const anchor = events.find((e) => e.payload.rawPaged === true);
    assert.equal(anchor?.kind, "assistant.message");
    await index.putEvents(events);
    await index.upsertSession(buildSession(events));
    const wanted = await listed(blobs);
    assert.ok(wanted.length >= 4, `${wanted.length} blobs: the document and its blocks`);
    for (const ref of wanted) await ageBlob(blobs, ref, 3);
    const view = readableBlobs(blobs);
    const before = await view.getText(anchor.blobs![0]!);
    // No cutoff: gc lists only the kinds of event that can mark a paged document.
    const config = defaultConfig(env);
    config.retention.toolOutputDays = 0;
    await gc({ index, blobs: view, config, env, judgeCacheDir: false, lock: false });
    assert.deepEqual(await listed(blobs), wanted, "every block is kept");
    assert.equal(await view.getText(anchor.blobs![0]!), before);
    assert.equal(JSON.parse(before!).v, 0);
  });

  it("gc keeps every block of a stored conversation, drops an orphaned one's, and sweeps them with the session", async () => {
    for (const kind of ["sqlite", "memory"] as const) {
      const root = tmp();
      const env = { CODING_SH_HOME: join(root, "home"), HOME: root };
      const blobs = fsBlobs(join(root, "blobs"));
      const index = kind === "sqlite" ? await SqliteIndexStore.open(join(root, "index.db")) : new MemoryIndexStore();
      try {
        const own = await mapRaw(conversation(40), {}, blobs);
        await index.putEvents(own.events);
        await index.upsertSession(buildSession(own.events));
        const wanted = await listed(blobs);
        // An ingest that put its blobs and died before its events: nothing points at them.
        await mapRaw(conversation(40, { tag: "orphan" }), {}, blobs);
        const all = await listed(blobs);
        assert.ok(all.length > wanted.length);
        for (const ref of all) await ageBlob(blobs, ref, 3);
        const paged = own.events.filter((e) => e.payload.rawPaged === true);
        const nested = new Set<string>();
        for (const e of paged) for (const r of await rawBlobRefs(blobs, e.blobs![0]!, nested)) nested.add(r);
        assert.ok(nested.size >= 2, `${nested.size} blocks`);
        assert.ok([...nested].every((r) => !own.events.some((e) => e.blobs?.includes(r))), "blocks are reachable only through the documents");

        const view = readableBlobs(blobs);
        const before = await Promise.all(paged.map((e) => view.getText(e.blobs![0]!)));
        await gc({ index, blobs: view, config: defaultConfig(env), env, judgeCacheDir: false, lock: false });
        assert.deepEqual(await listed(blobs), wanted, `${kind}: exactly the stored conversation's blobs are kept`);
        for (const [i, e] of paged.entries()) assert.equal(await view.getText(e.blobs![0]!), before[i]);

        await index.deleteBefore(Date.now() + DAY);
        await gc({ index, blobs: view, config: defaultConfig(env), env, judgeCacheDir: false, lock: false });
        assert.deepEqual(await listed(blobs), [], `${kind}: with the session gone, its blocks go too`);
      } finally {
        if (index instanceof SqliteIndexStore) await index.close();
      }
    }
  });

  it("gc keeps the blocks of a model call merged with a log copy, whose source span is not its first blob", async () => {
    for (const kind of ["sqlite", "memory"] as const) {
      const root = tmp();
      const env = { CODING_SH_HOME: join(root, "home"), HOME: root };
      const blobs = fsBlobs(join(root, "blobs"));
      const index = kind === "sqlite" ? await SqliteIndexStore.open(join(root, "index.db")) : new MemoryIndexStore();
      try {
        const own = await mapRaw(conversation(40), {}, blobs);
        // Claude Code sends a call as a log record too; the stored log copy's blobs come first (mergeCallCopies).
        const logDoc = await blobs.put('{"format":"otlp.log","v":0,"resource":{},"scope":{"name":"log"},"log":{}}');
        const events = own.events.map((e) => (e.payload.rawPaged === true ? mergeCallCopies({ ...e, payload: { requestId: e.id }, blobs: [logDoc] }, e) : e));
        const merged = events.filter((e) => e.payload.rawPaged === true);
        assert.ok(merged.length >= 2 && merged.every((e) => e.blobs![0] === logDoc));
        for (const e of merged) assert.ok(isPagedRaw((await blobs.getText(e.blobs![1]!)) ?? ""), "the paged span is the second blob");
        await index.putEvents(events);
        await index.upsertSession(buildSession(events));
        const wanted = await listed(blobs);
        for (const ref of wanted) await ageBlob(blobs, ref, 3);
        const view = readableBlobs(blobs);
        const before = await Promise.all(merged.map((e) => view.getText(e.blobs![1]!)));
        await gc({ index, blobs: view, config: defaultConfig(env), env, judgeCacheDir: false, lock: false });
        assert.deepEqual(await listed(blobs), wanted, `${kind}: every block is kept`);
        for (const [i, e] of merged.entries()) {
          const text = await view.getText(e.blobs![1]!);
          assert.equal(text, before[i]);
          assert.ok(text?.startsWith('{"format":"otlp.span","v":0,'), "the span reads back whole");
        }
      } finally {
        if (index instanceof SqliteIndexStore) await index.close();
      }
    }
  });

  it("purge rewrites a literal inside a block, and every source span still reads back", async () => {
    const root = tmp();
    const blobs = fsBlobs(join(root, "blobs"));
    const dbPath = join(root, "index.db");
    const index = await SqliteIndexStore.open(dbPath);
    const { events } = await mapRaw(conversation(40), {}, blobs);
    await index.putEvents(events);
    await index.upsertSession(buildSession(events));
    await index.close();
    const view = readableBlobs(blobs);
    const paged = events.filter((e) => e.payload.rawPaged === true);
    const holding = [];
    for (const e of paged) if ((await view.getText(e.blobs![0]!))!.includes(LITERAL)) holding.push(e);
    // The calls before the compaction send the message with the literal; it sits in their first block.
    assert.ok(holding.length >= 10, `${holding.length} calls hold the literal`);
    for (const e of holding) assert.ok(!(await blobs.getText(e.blobs![0]!))!.includes(LITERAL), "the literal is in a block, not the document");
    // The CLI hands purge the factory's store, the read view: purge rewrites the stored bytes.
    const r = await purgeLiterals({ dbPath, blobs: view, literals: [LITERAL] });
    assert.ok(r.blobs >= 2, "the block, and the documents above it");
    const after = await SqliteIndexStore.open(dbPath);
    const fresh = (await after.listEvents(buildSession(events).id)).filter((e) => e.payload.rawPaged === true);
    await after.close();
    assert.equal(fresh.length, paged.length);
    for (const e of fresh) {
      const text = (await view.getText(e.blobs![0]!))!;
      const span = JSON.parse(text);
      assert.equal(span.v, 0, "reads back whole");
      assert.ok(!text.includes(LITERAL));
      assert.ok(JSON.parse(span.span.attributes["gen_ai.input.messages"]).length >= 20);
    }
    for (const ref of await listed(blobs)) assert.ok(!(await blobs.getText(ref))!.includes(LITERAL), "no blob keeps it");
  });
});
