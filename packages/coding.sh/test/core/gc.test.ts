import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { defaultConfig } from "../../src/core/config.ts";
import { gc } from "../../src/core/gc.ts";
import { ingest, sinkCursorKey, spoolInFlightKeys } from "../../src/core/ingest.ts";
import type { Adapter, BlobStore } from "../../src/core/types.ts";
import { BLOB_DELETES_KEY } from "../../src/proxy/blocks.ts";
import { FsBlobStore } from "../../src/store/fs-blobs.ts";
import { ageBlob, closeBlobs, fsBlobs, track } from "../store/_blobs.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";

const DAY = 86_400_000;
const roots: string[] = [];
after(async () => {
  await closeBlobs();
  roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "csh-gc-"));
  roots.push(root);
  const env = { CODING_SH_HOME: join(root, "home"), HOME: root };
  return { root, env, config: defaultConfig(env), spool: join(env.CODING_SH_HOME, "spool") };
}
/** raw = { session, kind, blob? } → one event (blob stored through ctx.blob). */
const fake: Adapter = {
  id: "fake",
  displayName: "Fake",
  tier: "A",
  detect: async () => ({ installed: true, hooked: true }),
  install: async () => [],
  uninstall: async () => [],
  async normalize(line, ctx) {
    const { session, kind, blob, ...payload } = line.raw as Record<string, string>;
    const e = { id: ctx.id(line.agent, session!, line.ts, line.event), v: 0 as const, sessionId: session!, ts: line.ts, agent: line.agent, kind: (kind ?? "notification") as "notification", payload };
    return [blob ? { ...e, blobs: [await ctx.blob(blob)] } : e];
  },
};
const spoolLine = (pid: number, ts: number, raw: Record<string, string>) => JSON.stringify({ v: 0, agent: "fake", event: `E${ts}`, ts, pid, cwd: "/w", raw }) + "\n";
const old = (p: string, days: number) => {
  const t = new Date(Date.now() - days * DAY);
  utimesSync(p, t, t);
};

describe("gc", () => {
  it("sweeps only unreferenced blobs older than a day; dry run deletes nothing", async () => {
    const t = setup();
    const index = new MemoryIndexStore();
    const blobs = fsBlobs(join(t.root, "blobs"));
    const kept = await blobs.put("referenced");
    const stale = await blobs.put("stale garbage");
    const young = await blobs.put("just written");
    await index.putEvents([{ id: "e", v: 0, sessionId: "s", ts: 1, agent: "a", kind: "notification", payload: {}, blobs: [kept] }]);
    await ageBlob(blobs, kept, 30);
    await ageBlob(blobs, stale, 2);
    const staleSize = (await blobs.stat(stale))!.size;

    const dry = await gc({ index, blobs, config: t.config, env: t.env, dryRun: true });
    assert.deepEqual(dry.blobs, { scanned: 3, referenced: 1, deleted: 1, bytes: staleSize, skippedYoung: 1, skippedNoAge: 0, expired: 0, tmpFiles: 0, tmpBytes: 0 });
    assert.deepEqual(await blobs.has([kept, stale, young]), [true, true, true]);

    const real = await gc({ index, blobs, config: t.config, env: t.env });
    assert.equal(real.blobs.deleted, 1);
    assert.deepEqual(await blobs.has([kept, stale, young]), [true, false, true]);
  });

  it("expires blobs held only by tool output older than retention.toolOutputDays, and size-caps the judge cache", async () => {
    const t = setup();
    t.config.retention.toolOutputDays = 30;
    const index = new MemoryIndexStore();
    const blobs = new MemoryBlobStore();
    const oldOut = await blobs.put("old tool output");
    const shared = await blobs.put("old output also used by a diff");
    const newOut = await blobs.put("fresh tool output");
    const patch = await blobs.put("reference patch");
    for (const r of [oldOut, shared, newOut, patch]) blobs.touch(r, Date.now() - 400 * DAY);
    const ev = (id: string, kind: "tool.end" | "file.change", ts: number, refs: string[]) =>
      ({ id, v: 0 as const, sessionId: "s", ts, agent: "a", kind, payload: {}, blobs: refs });
    await index.putEvents([
      ev("old", "tool.end", Date.now() - 60 * DAY, [oldOut, shared, patch]),
      ev("diff", "file.change", Date.now() - 60 * DAY, [shared]),
      ev("new", "tool.end", Date.now() - DAY, [newOut]),
    ]);
    await index.upsertSession({ id: "s", agent: "a", startedAt: 0, stats: { events: 3, turns: 0, toolCalls: 2, toolErrors: 0, filesChanged: 1 }, flags: [] });
    await index.putTask({ id: "t", name: "t", status: "draft", start: { repoRoot: "/r", snapshot: "s", head: "h" }, instruction: "i", setup: [], verifier: { command: "true", hiddenFiles: {}, timeoutMs: 1 }, referencePatch: patch, tags: [], createdAt: 0 });
    const jdir = join(t.env.CODING_SH_HOME, "judge-cache", "abcd", "aa");
    mkdirSync(jdir, { recursive: true });
    for (const n of ["a", "b"]) writeFileSync(join(jdir, `${n.repeat(64)}.json`), "x".repeat(100));
    old(join(jdir, `${"a".repeat(64)}.json`), 3);
    const r = await gc({ index, blobs, config: t.config, env: t.env, judgeCacheMaxBytes: 150 });
    assert.equal(r.blobs.expired, 1);
    assert.deepEqual(await blobs.has([oldOut, shared, newOut, patch]), [false, true, true, true]);
    assert.deepEqual([r.judgeCache?.scanned, r.judgeCache?.deleted], [2, 1]);
    assert.equal(existsSync(join(jdir, `${"a".repeat(64)}.json`)), false, "oldest entry evicted");
    t.config.retention.toolOutputDays = 0;
    assert.equal((await gc({ index, blobs, config: t.config, env: t.env, dryRun: true })).blobs.expired, 0, "0 disables expiry");
  });

  it("expires and keeps the same blobs from SQLite's query as from reading every event", async () => {
    const t = setup();
    const sqlite = await SqliteIndexStore.open(join(t.root, "index.db"));
    const memory = new MemoryIndexStore();
    const cutoff = Date.now() - 30 * DAY;
    const ev = (id: string, sessionId: string, kind: "tool.end" | "file.change" | "llm.call" | "assistant.message", ts: number, refs: string[], payload: Record<string, unknown> = {}) =>
      ({ id, v: 0 as const, sessionId, ts, agent: "a", kind, payload, blobs: refs });
    const events = [
      ev("old", "s", "tool.end", cutoff - DAY, ["sha256:old", "sha256:shared", "sha256:twice"]),
      ev("old2", "s", "tool.end", cutoff - 2 * DAY, ["sha256:twice"]),
      ev("diff", "s", "file.change", cutoff - DAY, ["sha256:shared"]),
      ev("new", "s", "tool.end", cutoff + DAY, ["sha256:new"]),
      ev("edge", "s", "tool.end", cutoff, ["sha256:edge"]),
      ev("paged", "s", "llm.call", cutoff + DAY, [], { requestPaged: true, requestRef: "sha256:doc" }),
      ev("unpaged", "s", "llm.call", cutoff + DAY, [], { requestPaged: false, requestRef: "sha256:flat" }),
      ev("text", "s", "llm.call", cutoff + DAY, [], { requestPaged: "true", requestRef: "sha256:str" }),
      // A source span document whose input history is in blocks: a blob of a marked model call or reply.
      ev("raw", "s", "llm.call", cutoff + DAY, ["sha256:raw-doc", "sha256:other"], { rawPaged: true }),
      ev("raw-reply", "s", "assistant.message", cutoff + DAY, ["sha256:raw-log"], { rawPaged: true }),
      ev("raw-text", "s", "llm.call", cutoff + DAY, ["sha256:raw-str"], { rawPaged: "true" }),
      ev("raw-tool", "s", "tool.end", cutoff + DAY, ["sha256:raw-tool"], { rawPaged: true }),
      // Events of a session with no row (not folded yet) count for neither path.
      ev("orphan", "gone", "tool.end", cutoff - DAY, ["sha256:orphan"]),
      ev("orphan-call", "gone", "llm.call", cutoff + DAY, [], { requestPaged: true, requestRef: "sha256:orphan-doc" }),
      ev("orphan-raw", "gone", "llm.call", cutoff + DAY, ["sha256:orphan-raw"], { rawPaged: true }),
    ];
    const session = { id: "s", agent: "a", startedAt: 0, stats: { events: 8, turns: 0, toolCalls: 4, toolErrors: 0, filesChanged: 1 }, flags: [] };
    for (const index of [sqlite, memory]) {
      await index.putEvents(events);
      await index.upsertSession(session);
    }
    try {
      assert.ok(!("gcEventBlobs" in memory), "the memory store reads every event; SQLite queries");
      const sorted = (r: { expired: string[]; pagedRequests: string[]; pagedRaw: string[] }) => ({ expired: [...r.expired].sort(), pagedRequests: [...r.pagedRequests].sort(), pagedRaw: [...r.pagedRaw].sort() });
      const pagedRaw = ["sha256:other", "sha256:raw-doc", "sha256:raw-log"];
      assert.deepEqual(sorted(await sqlite.gcEventBlobs(cutoff)), { expired: ["sha256:old", "sha256:twice"], pagedRequests: ["sha256:doc"], pagedRaw });
      assert.deepEqual(sorted(await sqlite.gcEventBlobs(undefined)), { expired: [], pagedRequests: ["sha256:doc"], pagedRaw });
      t.config.retention.toolOutputDays = 30;
      const blobs = new MemoryBlobStore();
      // gc's own cutoff is a few ms later than this test's, so "edge" expires too.
      const expired = async (index: SqliteIndexStore | MemoryIndexStore) => (await gc({ index, blobs, config: t.config, env: t.env, dryRun: true })).blobs.expired;
      assert.deepEqual([await expired(sqlite), await expired(memory)], [3, 3]);
    } finally {
      await sqlite.close();
    }
  });

  it("keeps unreferenced blobs when the store cannot report their age", async () => {
    const t = setup();
    const inner = new MemoryBlobStore();
    const ageless: BlobStore = {
      kind: "ageless",
      put: (d) => inner.put(d),
      get: (r) => inner.get(r),
      getText: (r) => inner.getText(r),
      has: (r) => inner.has(r),
      list: () => inner.list(),
      delete: (r) => inner.delete(r),
    };
    await ageless.put("x");
    const r = await gc({ index: new MemoryIndexStore(), blobs: ageless, config: t.config, env: t.env });
    assert.equal(r.blobs.skippedNoAge, 1);
    assert.equal(r.blobs.deleted, 0);
  });

  it("deletes old spool files only once every cursor (local + sinks) has consumed them", async () => {
    const t = setup();
    t.config.sinks = [{ kind: "otlp", name: "otel", endpoint: "http://x", mode: "metadata" }];
    const dir = join(t.spool, "fake");
    mkdirSync(join(dir, "raw"), { recursive: true });
    const write = (name: string, content: string, days: number) => {
      const p = join(dir, name);
      writeFileSync(p, content);
      old(p, days);
      return p;
    };
    const rawPath = join(dir, "raw", "big.json");
    writeFileSync(rawPath, "{}");
    const lineWithRaw = JSON.stringify({ v: 0, agent: "fake", event: "x", ts: 1, pid: 1, cwd: "/", rawFile: "raw/big.json" }) + "\n";
    const done = write("done.jsonl", lineWithRaw, 10);
    const sinkBehind = write("sink-behind.jsonl", "{}\n", 10);
    const recent = write("recent.jsonl", "{}\n", 1);
    const index = new MemoryIndexStore();
    for (const [p, src] of [[done, "fake/done.jsonl"], [sinkBehind, "fake/sink-behind.jsonl"], [recent, "fake/recent.jsonl"]] as const) {
      await index.setCursor(src, statSync(p).size);
    }
    await index.setCursor(sinkCursorKey("otel", "fake/done.jsonl"), statSync(done).size);
    await index.setCursor(sinkCursorKey("otel", "fake/recent.jsonl"), statSync(recent).size);

    const dry = await gc({ index, blobs: new MemoryBlobStore(), config: t.config, env: t.env, dryRun: true });
    assert.deepEqual(dry.spool, { scanned: 3, deleted: 1, bytes: statSync(done).size + 2, rawFiles: 1 });
    assert.ok(existsSync(done));

    await gc({ index, blobs: new MemoryBlobStore(), config: t.config, env: t.env });
    assert.ok(!existsSync(done));
    assert.ok(!existsSync(rawPath), "side file removed with its spool file");
    assert.ok(existsSync(sinkBehind), "a lagging sink keeps the file");
    assert.ok(existsSync(recent), "younger than keepSpoolDays");
  });

  it("never deletes the spool file hooks still append to: the current UTC day's, or yesterday's in the first hour", async () => {
    const t = setup();
    t.config.retention.keepSpoolDays = 0;
    const dir = join(t.spool, "fake");
    mkdirSync(dir, { recursive: true });
    const index = new MemoryIndexStore();
    const blobs = new MemoryBlobStore();
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const run = async (now: number) => {
      const files = [day(now), day(now - DAY), day(now - 2 * DAY)].map((d) => join(dir, `${d}.jsonl`));
      for (const f of files) {
        appendFileSync(f, spoolLine(1, now - DAY, { session: "s", kind: "notification" }));
        old(f, 3650); // long past keepSpoolDays on any clock
      }
      await ingest({ config: t.config, index, blobs, env: t.env, adapters: new Map([["fake", fake]]) });
      await gc({ index, blobs, config: t.config, env: t.env, judgeCacheDir: false, now });
      return files.map((f) => existsSync(f));
    };
    const noon = Date.UTC(2026, 10, 8, 12);
    assert.deepEqual(await run(noon), [true, false, false], "today kept; earlier days deleted once read");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const halfPastMidnight = Date.UTC(2026, 10, 8, 0, 30);
    assert.deepEqual(await run(halfPastMidnight), [true, true, false], "yesterday kept for the first hour of the new day");
  });

  it("resets the cursors and in-flight keys of the spool files it deletes, so a file recreated at the same path is read from the start", async () => {
    const t = setup();
    t.config.retention.keepSpoolDays = 0;
    t.config.sinks = [{ kind: "otlp", name: "otel", endpoint: "http://x", mode: "metadata" }];
    const dir = join(t.spool, "fake");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "2026-11-06.4242.jsonl");
    const index = new MemoryIndexStore();
    const blobs = new MemoryBlobStore();
    const opts = { config: t.config, index, blobs, env: t.env, adapters: new Map([["fake", fake]]) };
    appendFileSync(file, spoolLine(4242, Date.now(), { session: "old", kind: "turn.end" }));
    await ingest(opts);
    await index.setCursor(sinkCursorKey("otel", "fake/2026-11-06.4242.jsonl"), statSync(file).size);
    // The memory store has no transactions: the ingest left the file's in-flight keys at its end.
    const keys = spoolInFlightKeys("fake/2026-11-06.4242.jsonl");
    for (const key of keys) assert.equal(await index.getCursor(key), statSync(file).size);
    const g = await gc({ index, blobs, config: t.config, env: t.env, judgeCacheDir: false });
    assert.equal(g.spool.deleted, 1);
    assert.equal(await index.getCursor("fake/2026-11-06.4242.jsonl"), 0);
    assert.equal(await index.getCursor(sinkCursorKey("otel", "fake/2026-11-06.4242.jsonl")), 0);
    for (const key of keys) assert.equal(await index.getCursor(key), 0);
    // pid 4242 reused later the same UTC day, with a longer line.
    appendFileSync(file, spoolLine(4242, Date.now() + 5000, { session: "new", kind: "user.message", text: "x".repeat(400) }));
    const r = await ingest(opts);
    assert.deepEqual([r.lines, r.errors], [1, []]);
    assert.ok(await index.getSession("new"));
  });

  it("deletes raw side files no spool line references once older than keepSpoolDays, and keeps referenced ones", async () => {
    const t = setup();
    const raw = join(t.spool, "fake", "raw");
    mkdirSync(raw, { recursive: true });
    const orphan = join(raw, "1-1-orphan.json");
    const referenced = join(raw, "2-2-ref.json");
    const young = join(raw, "3-3-young.json");
    for (const p of [orphan, referenced, young]) writeFileSync(p, "{}");
    writeFileSync(join(t.spool, "fake", "2026-11-06.2.jsonl"), JSON.stringify({ v: 0, agent: "fake", event: "x", ts: 1, pid: 2, cwd: "/", rawFile: referenced }) + "\n");
    old(orphan, 30);
    old(referenced, 30);
    old(young, 3); // younger than keepSpoolDays (7)
    const dry = await gc({ index: new MemoryIndexStore(), blobs: new MemoryBlobStore(), config: t.config, env: t.env, judgeCacheDir: false, dryRun: true });
    assert.equal(dry.spool.rawFiles, 1);
    assert.deepEqual(dry.spool.orphans, ["fake/raw/1-1-orphan.json"], "the dry run lists the orphan");
    assert.ok(existsSync(orphan));
    await gc({ index: new MemoryIndexStore(), blobs: new MemoryBlobStore(), config: t.config, env: t.env, judgeCacheDir: false });
    assert.deepEqual([existsSync(orphan), existsSync(referenced), existsSync(young)], [false, true, true]);
  });

  it("holds the ingest lock across the blob sweep, so an ingest deduping onto an old unreferenced blob never loses it", async () => {
    const t = setup();
    const dir = join(t.spool, "fake");
    mkdirSync(dir, { recursive: true });
    const index = new MemoryIndexStore();
    const payload = "big tool output ".repeat(100);
    let racing: Promise<unknown> | undefined;
    class RacingBlobs extends FsBlobStore {
      override async stat(ref: string) {
        const s = await super.stat(ref);
        if (!racing) {
          // A hook-kicked ingest re-captures the same content right between gc's stat and delete.
          appendFileSync(join(dir, "2026-11-06.7.jsonl"), spoolLine(7, Date.now(), { session: "s", kind: "tool.end", blob: payload }));
          racing = ingest({ config: t.config, index, blobs: this, env: t.env, adapters: new Map([["fake", fake]]) });
          await new Promise((r) => setTimeout(r, 300));
        }
        return s;
      }
    }
    const blobs = track(new RacingBlobs(join(t.root, "blobs")));
    const ref = await blobs.put(payload); // its old event was deleted by retention
    await ageBlob(blobs, ref, 3);
    await gc({ index, blobs, config: t.config, env: t.env, judgeCacheDir: false });
    await racing;
    const [e] = await index.listEvents("s");
    assert.deepEqual(e?.blobs, [ref]);
    assert.deepEqual(await blobs.has([ref]), [true], "the committed event's blob exists");
  });

  it("never loses a blob that a writer outside the ingest lock (backfill, otel, eval) re-captures between gc's stat and delete", async () => {
    const t = setup();
    const index = new MemoryIndexStore();
    const payload = "transcript tool output ".repeat(100);
    let raced = false;
    class RacingBlobs extends FsBlobStore {
      override async stat(ref: string) {
        const s = await super.stat(ref);
        if (!raced) {
          raced = true;
          // backfill/tailIngest: dedupe-hit put (refreshes mtime) and commit, with no lock, after gc read the old mtime.
          const again = await this.put(payload);
          await index.putEvents([{ id: "e1", v: 0, sessionId: "s", ts: Date.now(), agent: "fake", kind: "tool.end", payload: {}, blobs: [again] }]);
        }
        return s;
      }
    }
    const blobs = track(new RacingBlobs(join(t.root, "blobs")));
    const ref = await blobs.put(payload);
    const gone = await blobs.put("nobody wants this");
    await ageBlob(blobs, ref, 3);
    await ageBlob(blobs, gone, 3);
    const r = await gc({ index, blobs, config: t.config, env: t.env, judgeCacheDir: false });
    assert.equal(r.blobs.skippedYoung, 1);
    assert.equal(r.blobs.deleted, 1);
    assert.deepEqual(await blobs.has([gone]), [false]);
    assert.deepEqual((await index.listEvents("s"))[0]?.blobs, [ref]);
    assert.equal(await blobs.getText(ref), payload, "the committed event's blob exists and reads back");
    assert.deepEqual(await blobs.sweepTmp({ olderThanMs: 0 }), { files: 0, bytes: 0 }, "no trash left behind");
  });

  it("removes orphan temp files of interrupted blob writes older than minBlobAgeMs, and keeps fresh ones", async () => {
    const t = setup();
    const blobs = fsBlobs(join(t.root, "blobs"), { packMaxBytes: 0 }); // temp files belong to file blobs
    const ref = await blobs.put("anything");
    const shard = join(blobs.pathFor(ref), "..");
    const oldTmp = join(shard, `${"a".repeat(64)}.zst.123.abcd.tmp`);
    const freshTmp = join(shard, `${"b".repeat(64)}.zst.456.ef01.tmp`); // a put in flight
    writeFileSync(oldTmp, "x".repeat(10));
    writeFileSync(freshTmp, "y");
    old(oldTmp, 2);
    const dry = await gc({ index: new MemoryIndexStore(), blobs, config: t.config, env: t.env, judgeCacheDir: false, dryRun: true });
    assert.deepEqual([dry.blobs.tmpFiles, dry.blobs.tmpBytes], [1, 10]);
    assert.ok(existsSync(oldTmp));
    const r = await gc({ index: new MemoryIndexStore(), blobs, config: t.config, env: t.env, judgeCacheDir: false });
    assert.equal(r.blobs.tmpFiles, 1);
    assert.deepEqual([existsSync(oldTmp), existsSync(freshTmp)], [false, true]);
  });

  it("walks the blob folders once: sweepTmp gets the temp files the listing passed, and removes the same ones as its own walk", async () => {
    const run = async (passSeen: boolean) => {
      const t = setup();
      const given: (string[] | undefined)[] = [];
      class Store extends FsBlobStore {
        override list(opts: { seen?: { tmp?: string[] } } = {}) {
          return super.list(passSeen ? opts : {});
        }
        override async sweepTmp(opts: Parameters<FsBlobStore["sweepTmp"]>[0]) {
          given.push(opts.files);
          return super.sweepTmp(opts);
        }
      }
      const blobs = track(new Store(join(t.root, "blobs"), { packMaxBytes: 0 }));
      const refs = [await blobs.put("kept"), await blobs.put("stale garbage"), await blobs.put("other")];
      const index = new MemoryIndexStore();
      await index.putEvents([{ id: "e", v: 0, sessionId: "s", ts: 1, agent: "a", kind: "notification", payload: {}, blobs: [refs[0]!] }]);
      for (const ref of refs) await ageBlob(blobs, ref, 2);
      const tmps = refs.map((ref, i) => join(blobs.pathFor(ref), "..", `${"c".repeat(63)}${i}.zst.77.ab.tmp`));
      tmps.forEach((f, i) => writeFileSync(f, "z".repeat(i + 1)));
      old(tmps[0]!, 2);
      old(tmps[2]!, 2);
      const dry = await gc({ index, blobs, config: t.config, env: t.env, judgeCacheDir: false, dryRun: true });
      const real = await gc({ index, blobs, config: t.config, env: t.env, judgeCacheDir: false });
      return { dry: dry.blobs, real: real.blobs, left: tmps.map((f) => existsSync(f)), given: given.map((g) => g?.length) };
    };
    const once = await run(true);
    const walked = await run(false);
    assert.deepEqual(once.given, [3, 3], "the listing's temp files, in place of a second walk");
    assert.deepEqual(walked.given, [undefined, undefined], "a listing that says nothing: sweepTmp walks");
    assert.deepEqual([once.dry, once.real, once.left], [walked.dry, walked.real, walked.left]);
    assert.deepEqual([once.dry.tmpFiles, once.dry.tmpBytes, once.real.deleted], [2, 4, 2]);
    assert.deepEqual(once.left, [false, true, false]);
  });

  it("sets the blob delete mark before its first delete, and a new one before a delete once its last is over 30 s old", async (c) => {
    let clock = 1_800_000_000_000;
    c.mock.method(Date, "now", () => clock);
    /** The delete marks gc writes when each delete takes `gapMs`. */
    const marks = async (gapMs: number) => {
      const t = setup();
      const written: string[] = [];
      class Marks extends MemoryIndexStore {
        override async kvSet(key: string, value: string | undefined): Promise<void> {
          if (key === BLOB_DELETES_KEY && value !== undefined) written.push(value);
          return super.kvSet(key, value);
        }
      }
      class Slow extends MemoryBlobStore {
        override async delete(ref: string): Promise<void> {
          await super.delete(ref);
          clock += gapMs;
        }
      }
      const blobs = new Slow();
      await blobs.put("stale one");
      await blobs.put("stale two");
      clock += 2 * DAY;
      const r = await gc({ index: new Marks(), blobs, config: t.config, env: t.env, judgeCacheDir: false, llmCacheDir: false, lock: false });
      assert.equal(r.blobs.deleted, 2);
      return written;
    };
    const apart = await marks(31_000);
    assert.equal(apart.length, 2, "two deletes 31 s apart: a mark before each");
    assert.notEqual(apart[0], apart[1]);
    assert.equal((await marks(10_000)).length, 1, "two deletes 10 s apart: one mark");
  });
});
