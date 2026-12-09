// eval candidates and the MCP eval_candidates tool rank the newest 200 sessions in the window
// (CANDIDATE_POOL). When the window held more, --json and the tool add matched (every session in the
// window) and the text says how many older sessions were not read; with 200 or fewer, matched is absent.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { evalCandidates } from "../../src/cli/commands/eval-candidates.ts";
import { buildSession } from "../../src/core/sessions.ts";
import { CANDIDATE_POOL } from "../../src/eval/candidates.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { createCodingShMcp, type CodingShMcp } from "../../src/mcp/server.ts";
import { runCmd, sandbox, type Sandbox } from "../cli/_cmd.ts";

const MINUTE = 60e3;
const now = Date.now();
const MANY = CANDIDATE_POOL + 5;
/** The sessions' repository, made in before(). */
let CWD = "";

let sb: Sandbox;
let mcp: CodingShMcp;
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

let n = 0;
function ev(sessionId: string, ts: number, kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent {
  return { id: `${sessionId}-${n++}`, v: 0, sessionId, agent: "claude-code", ts, kind, payload, cwd: CWD, repo: { root: CWD, head: "abc1234" } };
}

/** A session that started `ago` before now in CWD, with a prompt and an edit. */
function events(id: string, ago: number): AgentEvent[] {
  const t0 = now - ago;
  return [
    ev(id, t0, "session.start", {}),
    ev(id, t0 + 1000, "user.message", { text: `Fix the parser for ${id}` }),
    ev(id, t0 + 2000, "file.change", { path: "src/parser.ts", op: "modify" }),
    ev(id, t0 + 30_000, "session.end", { reason: "exit" }),
  ];
}

async function ok(args: Record<string, unknown>): Promise<any> {
  const r = await mcp.server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "eval_candidates", arguments: args } });
  const res = r!.result as { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
  assert.notEqual(res.isError, true, `eval_candidates ${JSON.stringify(args)}: ${res.content[0]?.text}`);
  return res.structuredContent;
}

before(async () => {
  sb = sandbox();
  CWD = join(sb.root, "demo");
  mkdirSync(CWD);
  // In-process MCP reads resolve agent homes through process.env: point them at the sandbox.
  Object.assign(process.env, { HOME: sb.env.HOME, USERPROFILE: sb.env.HOME });
  // One a minute, newest first: the 3 newest start within the last 10 minutes, all of them within 14 days.
  const all = Array.from({ length: MANY }, (_, i) => events(`s${String(i).padStart(3, "0")}`, (i + 1) * MINUTE * 3));
  await sb.seed(
    all.map((evs) => buildSession(evs)),
    all.flat(),
  );
  mcp = createCodingShMcp({ env: sb.env as Record<string, string>, cwd: sb.root, log: () => {}, now: () => now });
});

after(async () => {
  await mcp?.close();
  Object.assign(process.env, saved);
  sb?.cleanup();
});

describe("eval candidates past the pool of 200", () => {
  test("--json counts every session in the window as matched", async () => {
    const cli = await runCmd({ run: evalCandidates }, sb, { flags: { repo: "all", since: "14d" }, json: true });
    assert.equal(cli.error, undefined, cli.error?.stack);
    assert.equal(cli.json.considered, CANDIDATE_POOL);
    assert.equal(cli.json.matched, MANY);
  });

  test("the text says how many older sessions were not read", async () => {
    const cli = await runCmd({ run: evalCandidates }, sb, { flags: { repo: "all", since: "14d" } });
    assert.equal(cli.error, undefined, cli.error?.stack);
    assert.match(cli.stdout + cli.stderr, /Read the newest 200 sessions in scope; 5 older sessions not read\. A shorter --since reads them all\./);
  });

  test("eval_candidates counts every session in the window as matched", async () => {
    const r = await ok({ repo: "all", since: "14d" });
    assert.equal(r.considered, CANDIDATE_POOL);
    assert.equal(r.matched, MANY);
  });

  test("with 200 or fewer in the window, matched is absent and the text says nothing", async () => {
    const cli = await runCmd({ run: evalCandidates }, sb, { flags: { repo: "all", since: "10m" }, json: true });
    assert.equal(cli.error, undefined, cli.error?.stack);
    assert.equal(cli.json.considered, 3);
    assert.equal("matched" in cli.json, false);
    const text = await runCmd({ run: evalCandidates }, sb, { flags: { repo: "all", since: "10m" } });
    assert.doesNotMatch(text.stdout + text.stderr, /not read/);
    const r = await ok({ repo: "all", since: "10m" });
    assert.equal(r.considered, 3);
    assert.equal("matched" in r, false);
  });
});
