// A list an MCP answer cuts short says how many it left out, so an agent never reads the first
// part as the whole: the usage note's unpriced models, the benchmarks tool's content changes and
// harness_changes' added and removed lines. Under the cap there is no count.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { putRun } from "../../src/bench/store.ts";
import type { BenchRun } from "../../src/bench/types.ts";
import { openContext } from "../../src/core/context.ts";
import { buildSession } from "../../src/core/sessions.ts";
import type { ChangeEffect } from "../../src/improve/changes.ts";
import { changeSummary } from "../../src/mcp/improve.ts";
import { createCodingShMcp, type CodingShMcp } from "../../src/mcp/server.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { schemaViolations } from "../../src/toolevals/jsonschema.ts";
import { cleanup, makeWorld, type World } from "./helpers.ts";

const AGENT_HOMES = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "T3CODE_HOME"];
const saved: Record<string, string | undefined> = {};
let w: World;
let mcp: CodingShMcp;
let tools: { name: string; outputSchema: Record<string, unknown> }[];

let n = 0;
function ev(sessionId: string, agent: string, ts: number, kind: AgentEvent["kind"], extra: Partial<AgentEvent> = {}): AgentEvent {
  return { id: `${sessionId}-${n++}`, v: 0, sessionId, agent, ts, kind, payload: {}, source: "transcript", ...extra };
}

/** One session on a model with no price: tokens and no cost. */
function unpriced(id: string, agent: string, t0: number, model: string): AgentEvent[] {
  return [ev(id, agent, t0, "session.start"), ev(id, agent, t0 + 10, "llm.call", { model, usage: { inputTokens: 100, outputTokens: 20 } }), ev(id, agent, t0 + 100, "session.end")];
}

/** A scheduled run of benchmark `bench` whose cases have the given keys and contents. */
function benchRun(bench: string, id: string, date: string, cases: { key: string; sha: string }[]): BenchRun {
  const at = Date.parse(`${date}T12:00:00Z`);
  return {
    v: 1,
    id,
    bench,
    date,
    startedAt: at,
    finishedAt: at + 1000,
    definition: { file: `bench/${bench}.toml`, hash: "def" },
    seed: "fixed",
    sampling: { requested: cases.length, candidates: cases.length, excludedSeen: 0, duplicates: 0, fresh: false },
    source: { kind: "urls", ref: "https://docs.example.test/sitemap.xml" },
    dataset: { id: bench, version: date, sha256: `set-${date}` },
    cases: cases.map((c) => ({ id: c.key, key: c.key, input: c.key, contentSha256: c.sha })),
    contenders: [],
    order: "interleaved-random",
    trials: 1,
    graders: [],
    cells: [],
    summaries: [],
    comparisons: [],
    warnings: [],
  };
}

/** Benchmark `bench` over two days: `changed` of its cases come back with new content on the second. */
async function twoDays(bench: string, cases: number, changed: number): Promise<void> {
  const keys = Array.from({ length: cases }, (_, i) => `https://docs.example.test/p${i}`);
  await putRun(benchRun(bench, `bench_${bench.replace(/\W/g, "")}day1aaaaaa`, "2026-11-04", keys.map((key) => ({ key, sha: `v1:${key}` }))), w.env);
  await putRun(benchRun(bench, `bench_${bench.replace(/\W/g, "")}day2bbbbbb`, "2026-11-05", keys.map((key, i) => ({ key, sha: i < changed ? `v2:${key}` : `v1:${key}` }))), w.env);
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const r = await mcp.server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const res = r!.result as { structuredContent: Record<string, unknown>; isError?: boolean; content: { text: string }[] };
  assert.notEqual(res.isError, true, `${name}: ${res.content?.[0]?.text}`);
  const sc = JSON.parse(JSON.stringify(res.structuredContent)) as Record<string, unknown>;
  assert.deepEqual(schemaViolations(sc, tools.find((t) => t.name === name)!.outputSchema), [], `${name} output matches its outputSchema`);
  return sc;
}

before(async () => {
  w = makeWorld();
  // Nothing here reads an agent's home: the server's ingest is a no-op, and HOME points at the world.
  for (const k of AGENT_HOMES) saved[k] = process.env[k];
  for (const k of AGENT_HOMES) delete process.env[k];
  Object.assign(process.env, { HOME: w.env.HOME, USERPROFILE: w.env.HOME });
  const t0 = w.now - 3600e3;
  // Ten made-up models under one agent, two under another.
  const sessions = [
    ...Array.from({ length: 10 }, (_, i) => unpriced(`many-${i}`, "codex", t0 + i * 1000, `house-model-${i}`)),
    unpriced("few-0", "opencode", t0 + 20_000, "house-small-a"),
    unpriced("few-1", "opencode", t0 + 21_000, "house-small-b"),
  ];
  const ctx = await openContext({ env: w.env, cwd: w.root });
  try {
    for (const evs of sessions) {
      await ctx.index.putEvents(evs);
      await ctx.index.upsertSession(buildSession(evs));
    }
  } finally {
    await ctx.close();
  }
  await twoDays("pages", 25, 23);
  await twoDays("docs", 5, 3);
  mcp = createCodingShMcp({ env: w.env, cwd: w.root, log: () => {}, now: () => w.now, autoIngest: async () => ({ pendingFiles: 0, indexing: false }) });
  const r = await mcp.server.handle({ jsonrpc: "2.0", id: 0, method: "tools/list" });
  tools = (r!.result as { tools: typeof tools }).tools;
});

after(async () => {
  await mcp?.close();
  cleanup();
  for (const k of AGENT_HOMES) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("usage: the models with no price", () => {
  it("names eight, says how many more and that unpricedModels lists them all", async () => {
    const d = await call("usage", { agent: "codex" });
    const note = (d.notes as string[]).find((x) => x.startsWith("No price for:"));
    assert.ok(note, (d.notes as string[]).join("\n"));
    assert.equal(note.match(/house-model-\d \(1\)/g)?.length, 8, note);
    assert.match(note, /\) and 2 more \(unpricedModels lists them all\)\. Add \[prices\."<model>"\]/);
    assert.equal(Object.keys(d.unpricedModels as object).length, 10);
  });

  it("names them all and says nothing more when they fit", async () => {
    const d = await call("usage", { agent: "opencode" });
    const note = (d.notes as string[]).find((x) => x.startsWith("No price for:"));
    // Tied counts keep the order the sessions were read in: newest first.
    assert.match(note ?? "", /^No price for: house-small-[ab] \(1\), house-small-[ab] \(1\)\. Add \[prices\."<model>"\] to config\.toml to price them\.$/);
  });
});

describe("benchmarks: the cases whose content changed", () => {
  it("lists twenty and counts the rest in moreContentChanges", async () => {
    const d = await call("benchmarks", { name: "pages", metric: "pass" });
    assert.equal((d.contentChanges as unknown[]).length, 20);
    assert.equal(d.moreContentChanges, 3);
  });

  it("has no moreContentChanges when every change fits", async () => {
    const d = await call("benchmarks", { name: "docs", metric: "pass" });
    assert.equal((d.contentChanges as unknown[]).length, 3);
    assert.equal("moreContentChanges" in d, false);
  });
});

describe("harness_changes: a change's lines", () => {
  const stats = { sessions: 4, flagged: 1, byFlag: {}, examples: [], flaggedSessions: [] };
  const effect = (added: number, removed: number): ChangeEffect => ({
    change: {
      commit: "a".repeat(40),
      short: "aaaaaaa",
      at: Date.parse("2026-11-04T12:00:00Z"),
      subject: "Name the check in AGENTS.md",
      files: [{ path: "AGENTS.md", added, removed }],
      added: Array.from({ length: added }, (_, i) => `- added line ${i}`),
      removed: Array.from({ length: removed }, (_, i) => `- removed line ${i}`),
    },
    before: stats,
    after: stats,
    rules: [],
    verdict: "too-early",
    reason: "Too few sessions after the change.",
  });
  const schema = () => tools.find((t) => t.name === "harness_changes")!.outputSchema;

  it("lists the first eight added and five removed lines and counts the rest", () => {
    const s = changeSummary(effect(11, 9), { full: true });
    assert.equal((s.added as string[]).length, 8);
    assert.equal(s.moreAdded, 3);
    assert.equal((s.removed as string[]).length, 5);
    assert.equal(s.moreRemoved, 4);
    assert.deepEqual(schemaViolations({ repo: "/work/demo", changes: [s] }, schema()), []);
  });

  it("has no moreAdded or moreRemoved when every line fits", () => {
    const s = changeSummary(effect(8, 5), { full: true });
    assert.equal((s.added as string[]).length, 8);
    assert.equal((s.removed as string[]).length, 5);
    assert.equal("moreAdded" in s, false);
    assert.equal("moreRemoved" in s, false);
  });
});
