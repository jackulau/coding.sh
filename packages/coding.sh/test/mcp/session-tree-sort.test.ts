// "Which subagent cost the most?" in one call. session_tree's worst names only a flagged node, so a
// costly node with no flag never surfaced: an agent read every page of the tree to find it. costliest
// names it beside worst, and sort ranks every node flat (cost, duration, tokens or toolErrors).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { openContext } from "../../src/core/context.ts";
import { buildSession } from "../../src/core/sessions.ts";
import { createCodingShMcp, type CodingShMcp } from "../../src/mcp/server.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { schemaViolations } from "../../src/toolevals/jsonschema.ts";
import { cleanup, makeWorld, type World } from "./helpers.ts";
import { CLI } from "../_cli.ts";

const ROOT = "fleet-rt";
const sub = (name: string) => `${ROOT}:sub:${name}`;
/** The flagged subagent: worst names it. */
const LOOP = sub("loop");
/** The costliest node, with no flag: only costliest and sort name it. */
const BIG = sub("big");
/** The longest subagent, still cheap. */
const SLOW = sub("slow");
/** The subagent with the most failed tool calls. */
const ERRS = sub("errs");
const RUN = "fleet-run";

let n = 0;
interface Opts {
  start?: Record<string, unknown>;
  dur?: number;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
  runId?: string;
}
function session(id: string, at: number, o: Opts = {}): Session {
  const extra = o.runId ? { runId: o.runId } : {};
  const ev = (ts: number, kind: AgentEvent["kind"], payload: Record<string, unknown>, more: Partial<AgentEvent> = {}): AgentEvent => ({ id: `sort-${n++}`, v: 0, sessionId: id, agent: "claude-code", ts, kind, payload, cwd: "/work/demo", ...extra, ...more });
  return buildSession([
    ev(at, "session.start", o.start ?? {}),
    ev(at + 100, "user.message", { text: `Task for ${id}` }),
    ev(at + 200, "llm.call", { ok: true }, { model: "claude-sonnet-5", durationMs: 900, usage: o.usage ?? { inputTokens: 1200, outputTokens: 300, costUsd: 0.01 } }),
    ev(at + (o.dur ?? 5000), "session.end", {}),
  ]);
}
const child = (id: string, at: number, o: Opts = {}): Session => session(id, at, { ...o, start: { source: "subagent", parentSessionId: ROOT, subagentId: id.split(":").at(-1), subagentType: "worker" } });

let w: World;
let mcp: CodingShMcp;
let outputSchema: Record<string, unknown>;

interface Node {
  sessionId: string;
  parentSessionId?: string;
  role: string;
  inRun?: boolean;
  costUsd?: number;
  children: Node[];
}
interface Page {
  totals: { sessions: number };
  worst?: { sessionId: string; flags: string[] };
  costliest?: { sessionId: string; role: string; costUsd: number };
  tree: Node[];
  nextCursor?: string;
  truncated?: boolean;
}

async function tree(args: Record<string, unknown>): Promise<Page> {
  const r = await mcp.server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_tree", arguments: args } });
  const res = r!.result as { structuredContent: Page; isError?: boolean; content: { text: string }[] };
  assert.notEqual(res.isError, true, res.content?.[0]?.text);
  const page = JSON.parse(JSON.stringify(res.structuredContent)) as Page;
  assert.deepEqual(schemaViolations(page, outputSchema), [], "session_tree output matches its outputSchema");
  return page;
}

before(async () => {
  w = makeWorld();
  Object.assign(process.env, { HOME: w.env.HOME, USERPROFILE: w.env.HOME });
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.T3CODE_HOME;
  delete process.env.CODEX_HOME;
  const t0 = w.now - 3600e3;
  const loop = child(LOOP, t0 + 1000, { usage: { inputTokens: 9000, outputTokens: 900, costUsd: 0.4 } });
  loop.flags = ["looping"];
  const errs = child(ERRS, t0 + 1300);
  errs.stats.toolErrors = 7;
  const sessions: Session[] = [
    session(ROOT, t0, { dur: 60_000, usage: { inputTokens: 5000, outputTokens: 500, costUsd: 0.2 } }),
    loop,
    child(sub("a"), t0 + 1100),
    child(BIG, t0 + 1200, { usage: { inputTokens: 80_000, outputTokens: 12_000, costUsd: 3.6 } }),
    errs,
    child(SLOW, t0 + 1400, { dur: 50_000 }),
    child(sub("b"), t0 + 1500),
    // A fan-out of two agents in a run, started by an orchestrator outside the run that cost more than both.
    session("orch", t0, { dur: 60_000, usage: { inputTokens: 90_000, outputTokens: 9000, costUsd: 9 } }),
    session("w1", t0 + 100, { runId: RUN, start: { parentSessionId: "orch" }, usage: { inputTokens: 2000, outputTokens: 200, costUsd: 0.2 } }),
    session("w2", t0 + 200, { runId: RUN, start: { parentSessionId: "orch" }, usage: { inputTokens: 4000, outputTokens: 400, costUsd: 0.5 } }),
  ];
  const ctx = await openContext({ env: w.env, cwd: w.root });
  try {
    for (const s of sessions) await ctx.index.upsertSession(s);
  } finally {
    await ctx.close();
  }
  mcp = createCodingShMcp({ env: w.env, cwd: w.root, log: () => {}, now: () => w.now });
  const r = await mcp.server.handle({ jsonrpc: "2.0", id: 0, method: "tools/list" });
  outputSchema = (r!.result as { tools: { name: string; outputSchema: Record<string, unknown> }[] }).tools.find((t) => t.name === "session_tree")!.outputSchema;
});

after(async () => {
  await mcp?.close();
  cleanup();
});

describe("session_tree costliest and sort", () => {
  it("costliest names the costliest node, which has no flag; worst still names the flagged one", async () => {
    const page = await tree({ sessionId: ROOT, limit: 1 });
    assert.equal(page.worst?.sessionId, LOOP);
    assert.deepEqual(page.costliest, { sessionId: BIG, role: "worker", costUsd: 3.6 });
  });

  it("sort: cost gives the costliest node first, flat, naming its parent, with a cursor for the rest", async () => {
    const page = await tree({ sessionId: ROOT, sort: "cost", limit: 1 });
    assert.equal(page.tree.length, 1);
    assert.deepEqual({ id: page.tree[0]!.sessionId, parent: page.tree[0]!.parentSessionId, cost: page.tree[0]!.costUsd, children: page.tree[0]!.children }, { id: BIG, parent: ROOT, cost: 3.6, children: [] });
    assert.deepEqual({ next: page.nextCursor, truncated: page.truncated }, { next: "1", truncated: true });
    assert.equal(page.totals.sessions, 7, "totals still cover the whole tree");

    const all = await tree({ sessionId: ROOT, sort: "cost" });
    assert.deepEqual(all.tree.map((x) => x.sessionId).slice(0, 3), [BIG, LOOP, ROOT]);
    assert.equal(all.tree.length, 7);
    assert.ok(all.tree.every((x) => x.children.length === 0));
    assert.equal(all.nextCursor, undefined);
    const rest = await tree({ sessionId: ROOT, sort: "cost", limit: 3, cursor: "3" });
    assert.deepEqual(rest.tree.map((x) => x.sessionId), all.tree.slice(3, 6).map((x) => x.sessionId));
  });

  it("sort ranks by duration, tokens and toolErrors too", async () => {
    const first = async (sort: string) => (await tree({ sessionId: ROOT, sort, limit: 2 })).tree.map((x) => x.sessionId);
    assert.deepEqual(await first("duration"), [ROOT, SLOW]);
    assert.deepEqual(await first("tokens"), [BIG, LOOP]);
    assert.equal((await first("toolErrors"))[0], ERRS);
  });

  it("refuses a sort it does not know", async () => {
    const r = await mcp.server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "session_tree", arguments: { sessionId: ROOT, sort: "price" } } });
    assert.equal((r!.result as { isError?: boolean }).isError, true);
  });

  it("a run's orchestrator outside the run is neither costliest nor in the ranking", async () => {
    const page = await tree({ sessionId: RUN, run: true });
    assert.equal(page.tree[0]!.inRun, false, "the orchestrator is in the tree");
    assert.deepEqual(page.costliest, { sessionId: "w2", role: "root", costUsd: 0.5 });
    const ranked = await tree({ sessionId: RUN, run: true, sort: "cost" });
    assert.deepEqual(ranked.tree.map((x) => [x.sessionId, x.parentSessionId]), [["w2", "orch"], ["w1", "orch"]]);
  });
});

describe("tree --sort", () => {
  const cli = (...args: string[]) => spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...w.env, CODING_SH_NO_UPDATE_CHECK: "1" }, encoding: "utf8" });

  it("--json carries costliest and, with --sort, the ranked nodes", () => {
    const r = cli("tree", ROOT, "--json", "--sort", "cost", "--limit", "2");
    assert.equal(r.status, 0, r.stderr);
    const doc = JSON.parse(r.stdout) as { costliest: { id: string; costUsd: number }; worst: { id: string }; tree: { id: string; children: unknown[] }[]; nextCursor?: string };
    assert.deepEqual({ costliest: doc.costliest.id, worst: doc.worst.id }, { costliest: BIG, worst: LOOP });
    assert.deepEqual(doc.tree.map((x) => [x.id, x.children.length]), [[BIG, 0], [LOOP, 0]]);
    assert.equal(doc.nextCursor, "2");
  });

  it("the text lists every node highest first; a bad key is a usage error", () => {
    const r = cli("tree", ROOT, "--sort", "cost");
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.split("\n").filter((l) => l.startsWith(ROOT));
    assert.deepEqual(lines.map((l) => l.split(/\s+/)[0]), [BIG, LOOP, ROOT, sub("a"), ERRS, SLOW, sub("b")]);
    assert.equal(cli("tree", ROOT, "--sort", "price").status, 2);
  });
});
