// session_get on an orchestrator and on a looping subagent. The orchestrator's summary names its
// flagged children, worst first, its costliest child and its children's tool errors, in a size that
// does not grow with the fan-out. Runs of alike timeline rows fold into one row with `repeat` (and
// `then` for two rows that alternate), and the cursor still walks every entry once, both ways.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { openContext } from "../../src/core/context.ts";
import { buildSession } from "../../src/core/sessions.ts";
import { createCodingShMcp, type CodingShMcp } from "../../src/mcp/server.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { cleanup, makeWorld, type World } from "./helpers.ts";

const ORCH = "orch";
const CHILDREN = 1000;
const kid = (i: number) => `${ORCH}:sub:k${String(i).padStart(4, "0")}`;
/** Children with failure-streak (5 failed calls in a row); STUCK also repeats one failing command. */
const STREAK = [3, 140, 377, 512, 640, 777, 901, 950];
const STUCK = 600;
const COSTLY = 42;
/** The child whose subagent.end says it failed. */
const FAILED_END = 500;
const LOOP = "loop";

let n = 0;
type Ev = (ts: number, kind: AgentEvent["kind"], payload?: Record<string, unknown>, extra?: Partial<AgentEvent>) => AgentEvent;
const evs = (id: string): Ev => (ts, kind, payload = {}, extra = {}) => ({ id: `f-${n++}`, v: 0, sessionId: id, agent: "claude-code", ts, kind, payload, cwd: "/work/demo", model: "claude-sonnet-5", ...extra });

/** A tool call: start and end, `ms` apart. */
function call(ev: Ev, at: number, id: string, tool: string, input: Record<string, unknown>, ok: boolean, ms: number, output = ok ? "done" : "boom"): AgentEvent[] {
  return [ev(at, "tool.start", { tool, toolUseId: id, input }), ev(at + ms, "tool.end", { tool, toolUseId: id, ok, output }, { durationMs: ms })];
}

function child(i: number, t0: number): AgentEvent[] {
  const id = kid(i);
  const ev = evs(id);
  const out = [ev(t0, "session.start", { source: "subagent", parentSessionId: ORCH, subagentId: `k${i}`, subagentType: "general-purpose" }), ev(t0 + 10, "user.message", { text: `Fix module ${i}` })];
  const cost = i === COSTLY ? 2.5 : STREAK.includes(i) ? 0.01 * (1 + STREAK.indexOf(i)) : 0.001;
  out.push(ev(t0 + 20, "llm.call", { ok: true }, { durationMs: 500, usage: { inputTokens: 100, outputTokens: 10, costUsd: cost } }));
  if (STREAK.includes(i)) for (let k = 0; k < 5; k++) out.push(...call(ev, t0 + 100 + k * 100, `${id}-${k}`, "Bash", { command: `npm run check-${k}` }, false, 50));
  if (i === STUCK) for (let k = 0; k < 6; k++) out.push(...call(ev, t0 + 100 + k * 100, `${id}-${k}`, "Bash", { command: "npx vitest run" }, false, 50));
  out.push(ev(t0 + 2000, "session.end", {}));
  return out;
}

/**
 * A subagent stuck in a loop. Expected folded rows: the prompt; 4 pairs of a model call and the same
 * failed test run; 3 builds that differ in duration; a Read that fails between two that pass (not
 * folded); two lint runs with different errors (not folded); the reply.
 */
function loop(t0: number): AgentEvent[] {
  const ev = evs(LOOP);
  const out = [ev(t0, "session.start", {}), ev(t0 + 10, "user.message", { text: "Make the tests pass" })];
  let t = t0 + 100;
  for (let k = 0; k < 4; k++) {
    out.push(ev((t += 1000), "llm.call", { ok: true }, { durationMs: 900 + k * 150, usage: { inputTokens: 1000, outputTokens: 40 + k, costUsd: 0.01 } }));
    out.push(...call(ev, (t += 100), `v${k}`, "Bash", { command: "npx vitest run" }, false, 1200 + k * 200, "FAIL parse.test.ts: expected 3 to equal 4"));
    t += 2000;
  }
  for (let k = 0; k < 3; k++) out.push(...call(ev, (t += 3000), `b${k}`, "Bash", { command: "npm run build" }, true, 1000 + k * 100));
  out.push(...call(ev, (t += 3000), "r0", "Read", { file_path: "a.ts" }, true, 20));
  out.push(...call(ev, (t += 3000), "r1", "Read", { file_path: "a.ts" }, false, 20, "ENOENT"));
  out.push(...call(ev, (t += 3000), "r2", "Read", { file_path: "a.ts" }, true, 20));
  out.push(...call(ev, (t += 3000), "l0", "Bash", { command: "npm run lint" }, false, 300, "error one"));
  out.push(...call(ev, (t += 3000), "l1", "Bash", { command: "npm run lint" }, false, 300, "error two"));
  out.push(ev((t += 1000), "assistant.message", { text: "Still failing." }), ev((t += 1000), "session.end", {}));
  return out;
}

interface Row {
  at: number;
  kind: string;
  text: string;
  repeat?: number;
  then?: { kind: string; text: string };
}
interface Digest {
  subagents?: Record<string, unknown>;
  timeline: Row[];
  timelineTotal: number;
  nextCursor?: string;
}

let w: World;
let mcp: CodingShMcp;

async function get(args: Record<string, unknown>): Promise<{ d: Digest; bytes: number }> {
  const r = await mcp.server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_get", arguments: args } });
  const res = r!.result as { structuredContent: Digest; isError?: boolean; content: { text: string }[] };
  assert.notEqual(res.isError, true, res.content?.[0]?.text);
  return { d: JSON.parse(JSON.stringify(res.structuredContent)) as Digest, bytes: Buffer.byteLength(res.content[0]!.text) };
}

/** Every page of a session's timeline, with `limit` rows a page, forward or (tail) backward. */
async function walk(sessionId: string, limit: number, tail = false): Promise<Row[]> {
  const pages: Row[][] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const args: Record<string, unknown> = { sessionId, limit };
    if (tail) args.tail = true;
    if (cursor) args.cursor = cursor;
    const { d } = await get(args);
    pages.push(d.timeline);
    cursor = d.nextCursor;
    if (!cursor) break;
  }
  return (tail ? pages.reverse() : pages).flat();
}

/** The timeline entries a folded row stands for. */
const entries = (r: Row) => (r.repeat ?? 1) * (r.then ? 2 : 1);

before(async () => {
  w = makeWorld();
  Object.assign(process.env, { HOME: w.env.HOME, USERPROFILE: w.env.HOME });
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.T3CODE_HOME;
  delete process.env.CODEX_HOME;
  const t0 = w.now - 3600e3;
  const ev = evs(ORCH);
  const orch = [ev(t0, "session.start", {}), ev(t0 + 10, "user.message", { text: "Fix every module" })];
  const kids: AgentEvent[][] = [];
  for (let i = 0; i < CHILDREN; i++) {
    orch.push(ev(t0 + 100 + i, "subagent.start", { subagentId: `k${i}`, type: "general-purpose", description: `Fix module ${i}` }));
    kids.push(child(i, t0 + 100 + i));
  }
  for (let i = 0; i < CHILDREN; i++) orch.push(ev(t0 + 5000 + i, "subagent.end", { subagentId: `k${i}`, ok: i !== FAILED_END }, { durationMs: 4000 + i }));
  orch.push(ev(t0 + 9000, "assistant.message", { text: "Done." }), ev(t0 + 9100, "session.end", {}));
  const ctx = await openContext({ env: w.env, cwd: w.root });
  try {
    for (const e of [orch, loop(t0), ...kids]) {
      await ctx.index.putEvents(e);
      await ctx.index.upsertSession(buildSession(e));
    }
  } finally {
    await ctx.close();
  }
  mcp = createCodingShMcp({ env: w.env, cwd: w.root, log: () => {}, now: () => w.now });
});

after(async () => {
  await mcp?.close();
  cleanup();
});

describe("session_get on an orchestrator", () => {
  it("names its flagged children worst first, the costliest child and the children's tool errors", async () => {
    const { d } = await get({ sessionId: ORCH, limit: 5 });
    const sub = d.subagents as { childSessions: number; spawned: number; flagged: { sessionId: string; flags: string[]; detail?: string; toolErrors?: number }[]; flaggedMore?: number; costliest: { sessionId: string; costUsd: number }; toolErrors: number };
    assert.equal(sub.childSessions, CHILDREN, "every child is counted");
    assert.equal(sub.spawned, CHILDREN);
    // The worst flag first (repeated-tool-failure), then failure-streak by cost, highest first.
    const byCost = [...STREAK].reverse();
    assert.deepEqual(sub.flagged.map((f) => f.sessionId), [kid(STUCK), ...byCost.slice(0, 4).map(kid)]);
    assert.deepEqual(sub.flagged[0]!.flags, ["repeated-tool-failure", "looping", "failure-streak"]);
    assert.equal(sub.flagged[0]!.toolErrors, 6);
    assert.match(sub.flagged[0]!.detail!, /npx vitest run ×6/);
    assert.equal(sub.flaggedMore, STREAK.length + 1 - 5);
    assert.deepEqual(sub.costliest, { sessionId: kid(COSTLY), title: `Fix module ${COSTLY}`, costUsd: 2.5 });
    assert.equal(sub.toolErrors, STREAK.length * 5 + 6);
    // Bounded: a few hundred bytes for 1,000 children.
    assert.ok(JSON.stringify(sub).length < 1500, `the rollup is ${JSON.stringify(sub).length} chars`);
  });

  it("folds the subagent ends but keeps the failed one apart", async () => {
    const { d } = await get({ sessionId: ORCH, tail: true, limit: 4 });
    assert.deepEqual(
      d.timeline.map((r) => [r.kind, r.text, r.repeat]),
      [
        ["subagent", "end", FAILED_END],
        ["subagent", "end 4.5s FAILED", undefined],
        ["subagent", "end", CHILDREN - FAILED_END - 1],
        ["assistant", "Done.", undefined],
      ],
    );
    assert.equal(d.timelineTotal, 2 + 2 * CHILDREN);
  });
});

describe("session_get folds repeated rows", () => {
  it("folds alike rows and alternating pairs, never a failure into a success", async () => {
    const { d } = await get({ sessionId: LOOP });
    assert.deepEqual(
      d.timeline.map(({ at: _at, ...r }) => r),
      [
        { kind: "user", text: "Make the tests pass" },
        { kind: "llm", text: "claude-sonnet-5", repeat: 4, then: { kind: "tool", text: "Bash npx vitest run → FAILED: FAIL parse.test.ts: expected 3 to equal 4" } },
        { kind: "tool", text: "Bash npm run build → ok", repeat: 3 },
        { kind: "tool", text: "Read a.ts → ok 20ms" },
        { kind: "tool", text: "Read a.ts → FAILED 20ms: ENOENT" },
        { kind: "tool", text: "Read a.ts → ok 20ms" },
        { kind: "tool", text: "Bash npm run lint → FAILED 300ms: error one" },
        { kind: "tool", text: "Bash npm run lint → FAILED 300ms: error two" },
        { kind: "assistant", text: "Still failing." },
      ],
    );
    assert.equal(d.timeline.reduce((k, r) => k + entries(r), 0), d.timelineTotal, "the folded rows hold every entry");
  });

  it("pages over folded rows: every page size, forward and back, gives the same rows", async () => {
    const { d: whole } = await get({ sessionId: LOOP, limit: 200 });
    for (const limit of [1, 2, 3]) {
      assert.deepEqual(await walk(LOOP, limit), whole.timeline, `forward, ${limit} a page`);
      assert.deepEqual(await walk(LOOP, limit, true), whole.timeline, `back, ${limit} a page`);
    }
    // A cursor counts entries, not folded rows: after the prompt and the 4 pairs, the builds start at entry 9.
    const { d: first } = await get({ sessionId: LOOP, limit: 2 });
    assert.equal(first.nextCursor, "9");
    const { d: back } = await get({ sessionId: LOOP, limit: 7, tail: true });
    assert.equal(back.nextCursor, "9", "the tail page's first row starts at entry 9");
  });
});
