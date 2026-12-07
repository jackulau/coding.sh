// Request bodies stored as content-addressed message blocks: a long session
// costs about its own size in blobs, the exact redacted body reads back, old
// whole-body documents still read, and gc and purge follow the blocks.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { defaultConfig } from "../../src/core/config.ts";
import { gc } from "../../src/core/gc.ts";
import { pricesFor } from "../../src/core/pricing.ts";
import { createRedactor } from "../../src/core/redact.ts";
import { BIG_BYTES, BLOB_DELETES_KEY, blobDeletesOf, FANOUT, getMessages, HOLD_BACK, MARK_LASTS_MS, markDeletes, putMessages, RecentBlobs, requestBlobRefs, Skips } from "../../src/proxy/blocks.ts";
import { loadCall } from "../../src/proxy/calls.ts";
import { type CapturedCall, createRecorder, storeWriter } from "../../src/proxy/record.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { FsBlobStore } from "../../src/store/fs-blobs.ts";
import { ageBlob, closeBlobs, fsBlobs } from "../store/_blobs.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";
import { purgeLiterals } from "../../src/store/purge.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";

const roots: string[] = [];
after(async () => {
  await closeBlobs();
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "csh-blocks-"));
  roots.push(d);
  return d;
};

const SESSION = "5b0c1f2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const SECRET = "sk-ant-api03-BLOCKSBLOCKSBLOCKSBLOCKSBLOCKS-abcdefAA";

/** Message i of a Claude Code–like conversation: prompts, tool calls and long tool results. */
function message(i: number): Record<string, unknown> {
  if (i === 0) return { role: "user", content: [{ type: "text", text: "fix the failing test" }] };
  if (i % 2 === 1) return { role: "assistant", content: [{ type: "text", text: `step ${i}` }, { type: "tool_use", id: `toolu_${i}`, name: "Bash", input: { command: `npm test -- --grep case${i}` } }] };
  return { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${i - 1}`, content: `${"ok ".repeat(40 + (i % 7) * 30)}line ${i}${i === 6 ? ` token=${SECRET}` : ""}` }] };
}

/** The body Claude Code would send at call n (2n+1 messages, the newest one marked for the cache). */
function body(n: number): Record<string, unknown> {
  const messages = Array.from({ length: 2 * n + 1 }, (_, i) => message(i));
  const last = messages.at(-1) as { content: Record<string, unknown>[] };
  messages[messages.length - 1] = { ...last, content: last.content.map((c) => ({ ...c, cache_control: { type: "ephemeral" } })) };
  return { model: "claude-sonnet-4-5", max_tokens: 32000, system: [{ type: "text", text: "You are Claude Code." }], tools: [{ name: "Bash", input_schema: { type: "object" } }], messages, stream: true, metadata: { user_id: JSON.stringify({ session_id: SESSION }) } };
}

function captured(n: number): CapturedCall {
  const b = Buffer.from(JSON.stringify(body(n)));
  return {
    route: { provider: "anthropic", api: "messages" },
    method: "POST",
    path: "/v1/messages",
    upstream: "https://api.anthropic.com",
    reqHeaders: { "user-agent": "claude-cli/2.1.319 (external, cli)", "x-claude-code-session-id": SESSION, "x-api-key": SECRET },
    reqBody: b,
    reqBytes: b.length,
    status: 200,
    resHeaders: { "content-type": "application/json" },
    result: { id: `msg_${n}`, model: "claude-sonnet-4-5", body: { id: `msg_${n}`, content: [{ type: "text", text: "ok" }] }, usage: { inputTokens: 10, outputTokens: 5 }, stopReason: "end_turn" },
    resBytes: 100,
    stream: false,
    startedAt: 1_700_000_000_000 + n * 1000,
    endedAt: 1_700_000_000_500 + n * 1000,
  } as unknown as CapturedCall;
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

const redactor = createRedactor({ redact: defaultConfig({}).capture.redact, patterns: [], env: {} });

async function record(blobs: MemoryBlobStore | FsBlobStore, index: MemoryIndexStore | SqliteIndexStore, calls: number): Promise<AgentEvent[]> {
  const rec = createRecorder({ blobs, redactor, metadata: false, prices: pricesFor({}), write: storeWriter(index) });
  for (let n = 0; n < calls; n++) {
    rec.record(captured(n));
    await rec.flush();
  }
  return index.listEvents(SESSION, { kinds: ["llm.call"] });
}

describe("proxy request blocks", () => {
  it("round-trips any conversation exactly: blocks of blocks, tail, inline and blob entries, strings", async () => {
    const blobs = new MemoryBlobStore();
    const items: unknown[] = [...Array.from({ length: FANOUT * FANOUT + 3 * FANOUT }, (_, i) => message(i)), "a bare string item", null, 42, { k: "x".repeat(BIG_BYTES * 2) }];
    const stored = await putMessages(blobs, items);
    const full = Math.floor((items.length - HOLD_BACK) / FANOUT) * FANOUT;
    assert.equal(stored.$tail.length, items.length - full);
    assert.ok(stored.$tail.length >= HOLD_BACK);
    const levels = await Promise.all(stored.$blocks.map(async (r) => JSON.parse((await blobs.getText(r))!).l));
    assert.deepEqual(levels, [1, ...Array.from({ length: full / FANOUT - FANOUT }, () => 0)], "one level 1 block, then the level 0 blocks after it");
    assert.ok(stored.$tail.includes(42), "small items stay inline");
    assert.equal(stored.$tail.filter((e) => typeof e === "string").length, 2, "a bare string and a large item are blob refs");
    const back = await getMessages(blobs, stored);
    assert.equal(JSON.stringify(back), JSON.stringify(items));
    for (const n of [0, 1, HOLD_BACK, HOLD_BACK + 1, FANOUT + HOLD_BACK, FANOUT + HOLD_BACK + 1, 75, 600]) {
      const xs = Array.from({ length: n }, (_, i) => message(i));
      assert.equal(JSON.stringify(await getMessages(blobs, await putMessages(blobs, xs))), JSON.stringify(xs), `${n} items`);
    }
  });

  it("calls that start alike share blocks; the newest messages (cache markers) never land in one", async () => {
    const blobs = new MemoryBlobStore();
    const a = await putMessages(blobs, (body(40).messages as unknown[]));
    const b = await putMessages(blobs, (body(41).messages as unknown[]));
    assert.equal(a.$blocks[0], b.$blocks[0], "the first 64 messages are one shared block");
    assert.ok(JSON.stringify(a.$tail).includes("cache_control"));
    for await (const ref of blobs.list()) {
      const v = JSON.parse((await blobs.getText(ref))!);
      if (typeof v?.l === "number") assert.ok(!JSON.stringify(v).includes("cache_control"), "no block holds a marker");
    }
  });

  it("writes calls in the order they were recorded, when one builds slower than the next", async () => {
    // Two calls in the same millisecond; the first one's response is still decoding when the second is recorded.
    const index = new MemoryIndexStore();
    const rec = createRecorder({ blobs: new MemoryBlobStore(), redactor, metadata: false, prices: pricesFor({}), write: storeWriter(index) });
    const first = { ...captured(1), startedAt: 1_700_000_000_000 };
    rec.record(new Promise<CapturedCall>((r) => setTimeout(() => r(first), 30)));
    rec.record({ ...captured(2), startedAt: 1_700_000_000_000 });
    await rec.flush();
    const events = await index.listEvents(SESSION, { kinds: ["llm.call"] });
    assert.deepEqual(events.map((e) => e.payload.messageCount), [3, 5]);
  });

  it("a growing session's blob bytes grow with its length, not its square", async () => {
    const bytes = async (calls: number) => {
      const blobs = new MemoryBlobStore();
      await record(blobs, new MemoryIndexStore(), calls);
      let n = 0;
      for await (const ref of blobs.list()) n += (await blobs.get(ref))!.byteLength;
      return n;
    };
    // What format 1 stored: every call's whole redacted body.
    const whole = (calls: number) => Array.from({ length: calls }, (_, n) => Buffer.byteLength(JSON.stringify(redactor.value(body(n))))).reduce((s, x) => s + x, 0);
    const [b60, b120] = [await bytes(60), await bytes(120)];
    assert.ok(whole(120) / whole(60) > 3.5, "whole bodies grow about 4× when the session doubles");
    assert.ok(b120 / b60 < 2.3, `blocks grow about 2× (${b60} → ${b120} bytes)`);
    assert.ok(b120 < whole(120) / 5, `${b120} bytes against ${whole(120)} as whole bodies`);
  });

  it("reads back the exact redacted body of every call, through loadCall", async () => {
    const blobs = new MemoryBlobStore();
    const index = new MemoryIndexStore();
    const events = await record(blobs, index, 40);
    for (const n of [0, 1, 15, 16, 31, 39]) {
      const l = await loadCall(blobs, events[n]!);
      assert.ok(l.request, `call ${n} has its request`);
      assert.equal(JSON.stringify(l.request.body), JSON.stringify({ ...(redactor.value(body(n)) as object) }), `call ${n} byte for byte`);
      assert.equal(l.info?.messages.length, 2 * n + 1);
      assert.equal(events[n]!.payload.requestPaged, true);
    }
    let all = "";
    for await (const ref of blobs.list()) all += await blobs.getText(ref);
    assert.ok(!all.includes(SECRET.slice(14, 40)), "the secret in a tool result is redacted before it is stored");
  });

  it("still reads format 1 documents (the whole body in one blob)", async () => {
    const blobs = new MemoryBlobStore();
    const sys = await blobs.put(JSON.stringify([{ type: "text", text: "You are Claude Code." }]));
    const b = { ...body(2), system: { $blob: sys } };
    const ref = await blobs.put(JSON.stringify({ v: 1, provider: "anthropic", api: "messages", method: "POST", path: "/v1/messages", headers: {}, body: b }));
    const e = { id: "e1", v: 1, sessionId: "s", ts: 1, agent: "proxy", kind: "llm.call", payload: { requestRef: ref } } as unknown as AgentEvent;
    const l = await loadCall(blobs, e);
    assert.deepEqual(l.request?.body.messages, body(2).messages);
    assert.deepEqual(l.request?.body.system, [{ type: "text", text: "You are Claude Code." }]);
  });

  it("a missing block makes the request unreadable, not wrong", async () => {
    const blobs = new MemoryBlobStore();
    const index = new MemoryIndexStore();
    const events = await record(blobs, index, FANOUT);
    const doc = JSON.parse((await blobs.getText(events.at(-1)!.payload.requestRef as string))!);
    await blobs.delete(doc.body.messages.$blocks[0]);
    const l = await loadCall(blobs, events.at(-1)!);
    assert.equal(l.request, undefined);
    assert.ok(l.response, "the response still reads");
  });

  it("gc keeps every page and message blob of a stored request and sweeps them with the session", async () => {
    const root = tmp();
    const env = { CODING_SH_HOME: join(root, "home"), HOME: root };
    const blobs = fsBlobs(join(root, "blobs"));
    const index = new MemoryIndexStore();
    const events = await record(blobs, index, 40);
    const all: string[] = [];
    for await (const ref of blobs.list()) all.push(ref);
    for (const ref of all) await ageBlob(blobs, ref, 3);
    const nested = await requestBlobRefs(blobs, events.at(-1)!.payload.requestRef as string, new Set());
    assert.ok(nested.length >= 4 && nested.every((r) => !events.at(-1)!.blobs?.includes(r)), "blocks are reachable only through the document");

    const kept = await gc({ index, blobs, config: defaultConfig(env), env, judgeCacheDir: false, lock: false });
    assert.equal(kept.blobs.deleted, 0, "nothing a stored request needs is swept");
    for (const n of [0, 20, 39]) assert.equal(JSON.stringify((await loadCall(blobs, events[n]!)).request?.body), JSON.stringify(redactor.value(body(n))));

    await index.deleteBefore(Date.now() + 86_400_000);
    const swept = await gc({ index, blobs, config: defaultConfig(env), env, judgeCacheDir: false, lock: false });
    assert.equal(swept.blobs.deleted, all.length, "with the session gone, its blocks go too");
  });

  it("purge rewrites a literal inside a message block, and the request still reads back", async () => {
    const root = tmp();
    const blobs = fsBlobs(join(root, "blobs"));
    const dbPath = join(root, "index.db");
    const index = await SqliteIndexStore.open(dbPath);
    const events = await record(blobs, index, 30);
    await index.close();
    // Message 6 holds a value no redaction rule knows (the redacted secret aside): purge it by literal.
    const LITERAL = "line 6 token=";
    const before = (await loadCall(blobs, events.at(-1)!)).request!;
    assert.ok(JSON.stringify(before.body).includes(LITERAL));
    const r = await purgeLiterals({ dbPath, blobs, literals: [LITERAL] });
    assert.ok(r.blobs >= 2, "the message block, and the blocks and documents above it");
    const after = await SqliteIndexStore.open(dbPath);
    const fresh = await after.listEvents(SESSION, { kinds: ["llm.call"] });
    await after.close();
    for (const n of [5, 20, 29]) {
      const l = await loadCall(blobs, fresh[n]!);
      assert.ok(l.request, `call ${n} still reads`);
      const text = JSON.stringify(l.request.body);
      assert.ok(!text.includes(LITERAL), `call ${n}: the literal is gone`);
      assert.equal(l.request.body.messages instanceof Array && (l.request.body.messages as unknown[]).length, 2 * n + 1);
    }
    let all = "";
    for await (const ref of blobs.list()) all += await blobs.getText(ref);
    assert.ok(!all.includes(LITERAL), "no blob keeps it");
  });

  it("a running recorder checks no remembered blob while no gc or purge has marked the index, and without a kv one has() a call", async () => {
    const CALLS = 100;
    const run = async (index: MemoryIndexStore, marked: boolean) => {
      const blobs = new HasCounting();
      const blobDeletes = marked ? blobDeletesOf(index) : undefined;
      const rec = createRecorder({ blobs, redactor, metadata: false, prices: pricesFor({}), write: storeWriter(index), blobDeletes });
      for (let n = 0; n < CALLS; n++) {
        rec.record(captured(n));
        await rec.flush();
      }
      const events = await index.listEvents(SESSION, { kinds: ["llm.call"] });
      const l = await loadCall(blobs, events.at(-1)!);
      assert.equal(JSON.stringify(l.request?.body), JSON.stringify(redactor.value(body(CALLS - 1))), "the last call reads back whole");
      return blobs;
    };
    const marked = await run(new MemoryIndexStore(), true);
    assert.equal(marked.refs, 0, `${marked.refs} refs checked in ${marked.calls} has() calls`);
    const plain = await run(new MemoryIndexStore(), false);
    assert.ok(plain.calls > 0 && plain.calls <= CALLS, `${plain.calls} has() calls for ${CALLS} calls`);
  });

  it("RecentBlobs forgets every ref when the delete mark changes, and trusts a mark once it has been quiet for MARK_LASTS_MS", () => {
    const r = new RecentBlobs();
    const t = 1_000_000;
    assert.equal(r.synced, false);
    assert.equal(r.sync(undefined, t), true, "no mark: nothing is deleting");
    r.add("a", r.era, t);
    assert.equal(r.sync(undefined, t + 1), true);
    assert.ok(r.has("a", t + 1), "an unchanged mark keeps what it remembers");
    const before = r.era;
    assert.equal(r.sync("k1", t + 2), false, "a new mark: a deleter may still be deleting");
    assert.notEqual(r.era, before);
    assert.ok(!r.has("a", t + 2), "a new mark forgets every ref");
    r.add("stale", before, t + 2);
    assert.ok(!r.has("stale", t + 2), "a call from before the mark changed adds nothing");
    r.add("b", r.era, t + 2);
    assert.equal(r.sync("k1", t + 2 + MARK_LASTS_MS - 1), false);
    assert.ok(r.has("b", t + 3), "the same mark keeps what it remembers while active");
    assert.equal(r.sync("k1", t + 2 + MARK_LASTS_MS), true, "quiet once seen unchanged for MARK_LASTS_MS");
    assert.ok(!r.has("b", t + 3), "turning quiet forgets refs put while a deleter may have run");
    r.add("c", r.era, t + 3);
    assert.equal(r.sync("k1", t + 3 * MARK_LASTS_MS), true);
    assert.ok(r.has("c", t + 4));
    assert.equal(r.sync("k2", t + 3 * MARK_LASTS_MS), false, "another deletion");
    assert.ok(!r.has("c", t + 4));
  });

  for (const marked of [true, false]) it(`a running recorder puts a block and the system prompt again when a purge in another process deleted them (${marked ? "delete mark" : "no mark: has() each call"})`, async () => {
    const root = tmp();
    const blobs = fsBlobs(join(root, "blobs"));
    const dbPath = join(root, "index.db");
    const index = await SqliteIndexStore.open(dbPath);
    try {
      // One recorder throughout, as in a running proxy: it remembers the blobs it put (RecentBlobs).
      const blobDeletes = marked ? blobDeletesOf(index) : undefined;
      const rec = createRecorder({ blobs, redactor, metadata: false, prices: pricesFor({}), write: storeWriter(index), blobDeletes });
      const run = async (from: number, to: number) => {
        for (let n = from; n < to; n++) {
          rec.record(captured(n));
          await rec.flush();
        }
      };
      await run(0, 20);
      // Message 6 (in the first block) and the system prompt hold values no redaction rule knows.
      const r = await purgeLiterals({ dbPath, blobs, literals: ["line 6 token=", "You are Claude Code."] });
      assert.ok(r.blobs >= 3, "the block, the system prompt, and the documents above them");
      // The next calls send the same block and system prompt, which hash to the deleted refs.
      await run(20, 23);
      const events = await index.listEvents(SESSION, { kinds: ["llm.call"] });
      assert.equal(events.length, 23);
      for (const n of [20, 21, 22]) {
        const l = await loadCall(blobs, events[n]!);
        assert.equal(JSON.stringify(l.request?.body), JSON.stringify(redactor.value(body(n))), `call ${n} reads back whole`);
      }
    } finally {
      await index.close();
    }
  });

  it("a call that began while the delete mark was not yet quiet checks the blocks it skipped, though the mark is quiet when it confirms", async (t) => {
    const T0 = 1_800_000_000_000;
    let clock = T0;
    t.mock.method(Date, "now", () => clock);
    const index = new MemoryIndexStore();
    const blobs = new MemoryBlobStore();
    const deletes = blobDeletesOf(index);
    const recent = new RecentBlobs();
    const items = Array.from({ length: FANOUT + HOLD_BACK }, (_, i) => message(i));
    // A purge marks the index at T0, before its first delete.
    const purge = markDeletes((key, value) => index.kvSet(key, value));
    await purge();
    // The process first reads that mark at T0+1s; call 1 puts block R.
    clock = T0 + 1000;
    const one = await Skips.begin(recent, deletes);
    const stored = await putMessages(blobs, items, one);
    await one.confirm(blobs);
    const R = stored.$blocks[0]!;
    assert.equal(stored.$blocks.length, 1);
    // The purge deletes R at T0+2s, and writes no new mark: its last one is under 30 s old.
    clock = T0 + 2000;
    const mark = await index.kvGet(BLOB_DELETES_KEY);
    await purge();
    assert.equal(await index.kvGet(BLOB_DELETES_KEY), mark);
    await blobs.delete(R);
    // Call 2 starts at T0+4m59s and skips R, which the process remembers putting.
    clock = T0 + MARK_LASTS_MS - 1000;
    const two = await Skips.begin(recent, deletes);
    const again = await putMessages(blobs, items, two);
    assert.deepEqual(again, stored);
    assert.deepEqual(await blobs.has([R]), [false], "R was skipped, not put");
    // Its confirm runs at T0+5m01s. The mark is quiet now, but it was not when the call began.
    clock = T0 + MARK_LASTS_MS + 1000;
    await two.confirm(blobs);
    assert.deepEqual(await blobs.has([R]), [true], "R is put again");
    assert.deepEqual(await getMessages(blobs, again), items);
  });

  it("a call is recorded, and puts back a deleted block, system prompt and tools list, when reading the delete mark fails", async () => {
    class FlakyKv extends MemoryIndexStore {
      down = true;
      override async kvGet(key: string): Promise<string | undefined> {
        if (this.down) throw new Error("index unreachable");
        return super.kvGet(key);
      }
    }
    const index = new FlakyKv();
    const blobs = new MemoryBlobStore();
    const errors: Error[] = [];
    const rec = createRecorder({ blobs, redactor, metadata: false, prices: pricesFor({}), write: storeWriter(index), blobDeletes: blobDeletesOf(index), onError: (e) => errors.push(e) });
    const run = async (from: number, to: number) => {
      for (let n = from; n < to; n++) {
        rec.record(captured(n));
        await rec.flush();
      }
      return index.listEvents(SESSION, { kinds: ["llm.call"] });
    };
    // Another process deletes the first block, the system prompt and the tools list, which the recorder remembers putting.
    const drop = async (e: AgentEvent) => {
      const doc = JSON.parse((await blobs.getText(e.payload.requestRef as string))!);
      const refs = [doc.body.messages.$blocks[0], e.payload.systemRef, e.payload.toolsRef];
      assert.ok(refs.every((r) => typeof r === "string"));
      for (const r of refs) await blobs.delete(r);
    };
    // The mark cannot be read from the process's first call: Skips.begin reads it.
    let events = await run(0, 11);
    assert.equal(events.length, 11);
    await drop(events[10]!);
    events = await run(11, 12);
    // The mark reads again, then fails once more: only Skips.confirm reads it now.
    index.down = false;
    events = await run(12, 14);
    index.down = true;
    await drop(events[13]!);
    events = await run(14, 15);
    assert.deepEqual(errors, []);
    assert.equal(events.length, 15, "every call is recorded");
    for (const [n, e] of events.entries()) {
      const l = await loadCall(blobs, e);
      assert.equal(JSON.stringify(l.request?.body), JSON.stringify(redactor.value(body(n))), `call ${n} reads back whole`);
    }
  });
});
