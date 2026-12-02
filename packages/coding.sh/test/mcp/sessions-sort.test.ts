// sessions_list orders by a where's sort:, as `coding.sh sessions --where` does, and says
// when a limit: there does not set its rows; search and usage say they apply neither, and
// aggregates read the newest sessions whatever the sort.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Context } from "../../src/core/context.ts";
import { buildSession } from "../../src/core/sessions.ts";
import type { IndexStore } from "../../src/core/types.ts";
import { pageSessions, usage } from "../../src/mcp/data.ts";
import { buildTools, type ToolCtx } from "../../src/mcp/tools.ts";
import { parseWhere } from "../../src/query/where.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { RawClient, SEED, cleanup, makeWorld, seed, type World } from "./helpers.ts";

type Sc = Record<string, unknown>;
const ids = (sc: Sc) => (sc.sessions as { id: string }[]).map((s) => s.id);

describe("sessions_list sort: over the MCP server (SQLite store)", () => {
  let w: World;
  let c: RawClient;
  before(async () => {
    w = makeWorld();
    await seed(w);
    c = new RawClient(w.env, w.repo);
    await c.initialize();
  });
  after(async () => {
    await c?.close();
    cleanup();
  });

  async function call(name: string, args: Sc): Promise<Sc> {
    const r = await c.call(name, args);
    assert.notEqual(r.isError, true, `${name} failed: ${r.content?.[0]?.text}`);
    return r.structuredContent!;
  }

  it("orders by the sort key, most expensive first with -, missing values last", async () => {
    // Newest first is d, a, b. By cost: a $0.03, b $0.005, d none.
    assert.deepEqual(ids(await call("sessions_list", {})), [SEED.d, SEED.a, SEED.b]);
    assert.deepEqual(ids(await call("sessions_list", { where: "sort:-cost" })), [SEED.a, SEED.b, SEED.d]);
    assert.deepEqual(ids(await call("sessions_list", { where: "sort:cost" })), [SEED.b, SEED.a, SEED.d]);
    assert.deepEqual(ids(await call("sessions_list", { where: "agent:claude-code sort:-cost", limit: 1 })), [SEED.a]);
    assert.deepEqual(ids(await call("sessions_list", { where: "sort:-cost", includeSubagents: true })), [SEED.a, SEED.b, SEED.c, SEED.d]);
  });

  it("pages in sort order", async () => {
    const p1 = await call("sessions_list", { where: "sort:-cost", limit: 2 });
    assert.deepEqual(ids(p1), [SEED.a, SEED.b]);
    assert.deepEqual(ids(await call("sessions_list", { where: "sort:-cost", limit: 2, cursor: p1.nextCursor })), [SEED.d]);
  });

  it("says that a limit: in where does not set the rows, unless the limit argument matches it", async () => {
    const r = await call("sessions_list", { where: "sort:-cost limit:1" });
    assert.deepEqual(ids(r), [SEED.a, SEED.b, SEED.d]);
    assert.match(String(r.note), /^limit:1 in where does not set the rows here: pass the limit argument\./);
    const one = await call("sessions_list", { where: "sort:-cost limit:1", limit: 1 });
    assert.deepEqual(ids(one), [SEED.a]);
    assert.doesNotMatch(String(one.note), /limit:/);
  });

  it("search and usage say that sort: and limit: do not apply to them", async () => {
    const s = await call("search", { query: "parser", where: "sort:-cost" });
    assert.match(String(s.note), /^sort: in where does not apply here: search ranks hits/);
    assert.equal((await call("search", { query: "parser" })).note, undefined);
    const u = await call("usage", { where: "sort:-cost limit:1" });
    assert.ok((u.notes as string[]).some((n) => /^sort: and limit: in where do not apply here: usage/.test(n)), JSON.stringify(u.notes));
  });
});

const now = Date.UTC(2026, 10, 20, 12);

/** Session run-<i>, started i minutes after run-0: a higher i is newer. */
async function addRun(index: IndexStore, i: number, cost: number | undefined): Promise<void> {
  const id = `run-${i}`;
  const at = now - 30 * 86_400_000 + i * 60_000;
  const tokens: NonNullable<AgentEvent["usage"]> = { inputTokens: 100, outputTokens: 10 };
  if (cost !== undefined) tokens.costUsd = cost;
  const events: AgentEvent[] = [
    { id: `${id}-0`, v: 0, sessionId: id, ts: at, agent: "claude-code", kind: "session.start", payload: {} },
    { id: `${id}-1`, v: 0, sessionId: id, ts: at + 1000, agent: "claude-code", kind: "user.message", payload: { text: `Task ${i}.` } },
    { id: `${id}-2`, v: 0, sessionId: id, ts: at + 2000, agent: "claude-code", kind: "llm.call", payload: { ok: true }, usage: tokens },
  ];
  await index.putEvents(events);
  await index.upsertSession(buildSession(events));
}

function listOn(index: IndexStore): (args: Sc) => Promise<Sc> {
  const fake: Pick<Context, "index"> = { index };
  const ctx: ToolCtx = { env: {}, cwd: "/work/demo", now: () => now, store: async () => fake as Context };
  const tool = buildTools().find((t) => t.name === "sessions_list")!;
  return async (args) => (await tool.run(args, ctx)) as Sc;
}

describe("sessions_list sort: on a store without a query path (scan fallback)", () => {
  // Oldest first; the costliest is in the middle, so newest first is not cost order.
  const costs = [0.5, 3.6, 0.06, undefined, 1.2];
  let run: (args: Sc) => Promise<Sc>;
  before(async () => {
    const index = new MemoryIndexStore();
    for (const [i, cost] of costs.entries()) await addRun(index, i, cost);
    run = listOn(index);
  });

  it("collects every match, then sorts", async () => {
    assert.deepEqual(ids(await run({})), ["run-4", "run-3", "run-2", "run-1", "run-0"]);
    assert.deepEqual(ids(await run({ where: "sort:-cost" })), ["run-1", "run-4", "run-0", "run-2", "run-3"]);
    assert.deepEqual(ids(await run({ where: "cost>0.1 sort:-cost", limit: 1 })), ["run-1"]);
    assert.deepEqual(ids(await run({ where: "sort:started" })), ["run-0", "run-1", "run-2", "run-3", "run-4"]);
  });
});

describe("sessions_list sort: on the scan fallback, past one 2,000-row scan", () => {
  // 2,500 sessions, the older the costlier: run-0 costs $2,500, run-2499 $1.
  const n = 2500;
  let index: MemoryIndexStore;
  let run: (args: Sc) => Promise<Sc>;
  before(async () => {
    index = new MemoryIndexStore();
    for (let i = 0; i < n; i++) await addRun(index, i, n - i);
    run = listOn(index);
  });

  it("every page sorts the same sessions: none repeated, none missed", async () => {
    const top = await run({ where: "sort:-cost", limit: 3 });
    assert.deepEqual(ids(top), ["run-0", "run-1", "run-2"]);
    assert.equal(top.truncated, undefined);
    assert.equal(top.note, undefined);
    // The memory store copies every row on each read, so page through it 1,000 at a time.
    const q = { topLevel: true, query: parseWhere("sort:-cost") };
    const seen: string[] = [];
    for (const offset of [0, 1000, 2000]) {
      const p = await pageSessions(index, q, offset, 1000);
      assert.equal(p.truncated, false);
      assert.equal(p.hasMore, offset < 2000);
      seen.push(...p.sessions.map((s) => s.id));
    }
    assert.deepEqual(seen, Array.from({ length: n }, (_, i) => `run-${i}`));
  });

  it("sorts a fixed window of the newest sessions, and says when there were more", async () => {
    const q = { topLevel: true, query: parseWhere("sort:-cost") };
    const first = await pageSessions(index, q, 0, 10, 1000);
    assert.equal(first.sessions[0]!.id, "run-1500");
    assert.equal(first.truncated, true);
    assert.equal(first.sortedNewest, 1000);
    const last = await pageSessions(index, q, 990, 10, 1000);
    assert.equal(last.sessions.at(-1)!.id, "run-2499");
    assert.equal(last.hasMore, false);
    assert.equal((await pageSessions(index, { topLevel: true }, 0, 10, 1000)).sortedNewest, undefined);
  });
});

describe("aggregates ignore sort: and read the newest sessions (SQLite store)", () => {
  let dir: string;
  let index: SqliteIndexStore;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "csh-mcp-sort-"));
    index = await SqliteIndexStore.open(join(dir, "index.db"));
    // The older, the costlier: the newest, run-2, costs $1.
    for (const i of [0, 1, 2]) await addRun(index, i, 3 - i);
  });
  after(async () => {
    await index?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("usage reads the same sessions with or without sort:", async () => {
    const plain = await usage(index, { topLevel: false, query: parseWhere("agent:claude-code") }, "agent", 10, { cap: 1 });
    const sorted = await usage(index, { topLevel: false, query: parseWhere("agent:claude-code sort:-cost") }, "agent", 10, { cap: 1 });
    assert.deepEqual(sorted, plain);
    assert.deepEqual((plain.topSessions as { id: string }[]).map((s) => s.id), ["run-2"]);
  });
});
