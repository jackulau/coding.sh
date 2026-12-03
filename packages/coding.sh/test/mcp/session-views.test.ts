// session_get's views: view "steer" and view "handoff" return what `coding.sh steer <id> --json`
// and `coding.sh handoff <id> --json` print, in place of the digest. Before them an agent that asked
// "should I stop or steer this subagent?" read the timeline's tail and worked the steer out itself.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { openContext } from "../../src/core/context.ts";
import { REFOLD_CURSOR } from "../../src/core/ingest.ts";
import { buildSession, foldStamp } from "../../src/core/sessions.ts";
import { createCodingShMcp, type CodingShMcp } from "../../src/mcp/server.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { schemaViolations } from "../../src/toolevals/jsonschema.ts";
import { CLI } from "../_cli.ts";
import { cleanup, makeWorld, type World } from "./helpers.ts";

const ROOT = "run2-root";
const SUB = `${ROOT}:sub:s17`;
const TEST = "npx vitest run test/handlers/h17.test.ts";
const RETRIES = 9;

let w: World;
let mcp: CodingShMcp;
let outputSchema: Record<string, unknown>;

/** An orchestrator and one subagent that edits a handler, then runs the same failing test 9 times. */
function events(w: World): AgentEvent[][] {
  let n = 0;
  const t0 = w.now - 3600e3;
  const ctx = { cwd: w.repo, repo: { root: w.repo, head: "abc1234", branch: "main" }, model: "claude-sonnet-5" };
  const ev = (id: string, ts: number, kind: AgentEvent["kind"], payload: Record<string, unknown>, extra: Partial<AgentEvent> = {}): AgentEvent => ({ id: `v-${n++}`, v: 0, sessionId: id, agent: "claude-code", ts, kind, payload, ...ctx, ...extra });
  const llm = (id: string, ts: number) => ev(id, ts, "llm.call", { ok: true }, { durationMs: 900, usage: { inputTokens: 4000, outputTokens: 200, costUsd: 0.01 } });
  const root = [
    ev(ROOT, t0, "session.start", {}),
    ev(ROOT, t0 + 100, "user.message", { text: "Fix the 50 handlers, one subagent each" }),
    llm(ROOT, t0 + 200),
    ev(ROOT, t0 + 300, "subagent.start", { subagentId: "s17", type: "general-purpose", description: "Fix handler 17" }),
    ev(ROOT, t0 + 90_000, "subagent.end", { subagentId: "s17", ok: true }, { durationMs: 89_700 }),
    ev(ROOT, t0 + 91_000, "session.end", {}),
  ];
  const s0 = t0 + 400;
  const sub = [
    ev(SUB, s0, "session.start", { source: "subagent", parentSessionId: ROOT, subagentId: "s17", subagentType: "general-purpose" }),
    ev(SUB, s0 + 100, "user.message", { text: "Fix handler 17 so its test passes" }),
    llm(SUB, s0 + 200),
    ev(SUB, s0 + 300, "tool.start", { tool: "Edit", toolUseId: "e1", input: { file_path: "src/handlers/h17.ts" } }),
    ev(SUB, s0 + 350, "tool.end", { tool: "Edit", toolUseId: "e1", ok: true }, { durationMs: 50 }),
    ev(SUB, s0 + 400, "file.change", { path: "src/handlers/h17.ts", op: "modify" }),
  ];
  for (let i = 1; i <= RETRIES; i++) {
    const at = s0 + 1000 + i * 8000;
    sub.push(
      llm(SUB, at),
      ev(SUB, at + 1000, "tool.start", { tool: "Bash", toolUseId: `b${i}`, input: { command: TEST } }),
      ev(SUB, at + 4000, "tool.end", { tool: "Bash", toolUseId: `b${i}`, ok: false, output: "FAIL test/handlers/h17.test.ts > returns 200\nAssertionError: expected 500 to be 200" }, { durationMs: 3000 }),
    );
  }
  sub.push(ev(SUB, s0 + 85_000, "session.end", {}));
  return [root, sub];
}

async function call(args: Record<string, unknown>): Promise<{ doc: Record<string, unknown>; bytes: number; isError: boolean; text: string }> {
  const r = await mcp.server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_get", arguments: args } });
  const res = r!.result as { structuredContent?: Record<string, unknown>; isError?: boolean; content: { text: string }[] };
  const text = res.content[0]!.text;
  if (!res.isError) assert.deepEqual(schemaViolations(res.structuredContent, outputSchema), [], "session_get output matches its outputSchema");
  // What the agent reads: the text block, the JSON of the answer.
  return { doc: res.structuredContent ?? {}, bytes: Buffer.byteLength(text), isError: res.isError === true, text };
}

const cli = (...args: string[]) => spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...w.env, CODING_SH_NO_UPDATE_CHECK: "1" }, encoding: "utf8" });

before(async () => {
  w = makeWorld();
  // In-process reads resolve agent homes through process.env: an empty HOME, never this machine's sessions.
  Object.assign(process.env, { HOME: w.env.HOME, USERPROFILE: w.env.HOME });
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.T3CODE_HOME;
  delete process.env.CODEX_HOME;
  const ctx = await openContext({ env: w.env, cwd: w.root });
  try {
    for (const evs of events(w)) {
      await ctx.index.putEvents(evs);
      await ctx.index.upsertSession(buildSession(evs));
    }
    // Folded by this build, as an ingest leaves a store: no refold due.
    await ctx.index.setCursor(REFOLD_CURSOR, foldStamp());
  } finally {
    await ctx.close();
  }
  mcp = createCodingShMcp({ env: w.env, cwd: w.root, log: () => {}, now: () => w.now });
  const r = await mcp.server.handle({ jsonrpc: "2.0", id: 0, method: "tools/list" });
  outputSchema = (r!.result as { tools: { name: string; outputSchema: Record<string, unknown> }[] }).tools.find((t) => t.name === "session_get")!.outputSchema;
});

after(async () => {
  await mcp?.close();
  cleanup();
});

describe("session_get views", () => {
  it("view steer is coding.sh steer --json: intervene, naming the repeated command", async () => {
    const { doc, bytes, isError, text } = await call({ sessionId: SUB, view: "steer" });
    assert.equal(isError, false, text);
    const r = cli("steer", SUB, "--json");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(doc, JSON.parse(r.stdout));
    assert.equal(doc.status, "intervene");
    const directives = doc.directives as { kind: string; steerText: string }[];
    assert.ok(directives.some((d) => d.kind === "break-dead-end" && d.steerText.includes(TEST)), JSON.stringify(directives));
    assert.match(String(doc.suggestedSteer), /h17\.test\.ts/);
    // Q10 ("should I stop or steer this subagent?") on the timeline's tail took more and gave no steer.
    const tail = await call({ sessionId: SUB, tail: true, limit: 10 });
    assert.equal(tail.isError, false, tail.text);
    assert.equal("suggestedSteer" in tail.doc, false);
    assert.ok(bytes < tail.bytes, `view steer ${bytes} B, tail ${tail.bytes} B`);
  });

  it("view handoff is coding.sh handoff --json: the brief with its dead end", async () => {
    const { doc, isError, text } = await call({ sessionId: SUB, view: "handoff" });
    assert.equal(isError, false, text);
    const r = cli("handoff", SUB, "--json");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(doc, JSON.parse(r.stdout));
    assert.deepEqual((doc.progress as { filesChanged: string[] }).filesChanged, ["src/handlers/h17.ts"]);
    assert.deepEqual((doc.deadEnds as { command: string; count: number }[]).map((d) => [d.command, d.count]), [[TEST, RETRIES]]);
    assert.match(String(doc.markdown), /Do Not Repeat/);
  });

  it("refuses a view with turn, cursor or tail, and a view it does not have", async () => {
    for (const extra of [{ tail: true }, { turn: 1 }, { cursor: "10" }]) {
      const r = await call({ sessionId: SUB, view: "steer", ...extra });
      assert.equal(r.isError, true, JSON.stringify(extra));
      assert.match(r.text, new RegExp(`drop ${Object.keys(extra)[0]}`));
    }
    assert.equal((await call({ sessionId: SUB, view: "summary" })).isError, true);
  });
});
