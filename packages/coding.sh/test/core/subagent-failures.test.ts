// Subagents that failed (core/subagent-failures.ts, Session.stats.failedSubagents) and the Work
// queue that reads them (core/work.ts): a fan-out whose subagent crashed is failed and names the
// subagent, not "done". The end-to-end case copies the real nested-subagent capture
// (test/fixtures/adapters/claude-code/subagents) to a temp dir and turns one Agent result into an error.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { claudeCode } from "../../src/adapters/claude-code.ts";
import { codex } from "../../src/adapters/codex.ts";
import { ampAdapter } from "../../src/adapters/more/amp.ts";
import { buildSession } from "../../src/core/sessions.ts";
import { FAILED_SUBAGENTS_MAX } from "../../src/core/subagent-failures.ts";
import { buildWorkQueue, workJson } from "../../src/core/work.ts";
import { ackCause, addAck, emptyOverlay } from "../../src/core/work-overlay.ts";
import type { AgentEvent, FailedSubagent, Session } from "../../src/schema/index.ts";
import { collect, FIXTURES, testCtx, tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { mkSession } from "../cli/_cmd.ts";

const NOW = Date.parse("2026-11-20T12:00:00Z");
const MIN = 60e3;
const T0 = NOW - 30 * MIN;
const PARENT = "fan";

let n = 0;
const ev = (kind: AgentEvent["kind"], payload: Record<string, unknown>, o: Partial<AgentEvent> = {}): AgentEvent =>
  ({ id: `e${++n}`, v: 0, sessionId: PARENT, ts: T0 + n * 1000, agent: "claude-code", kind, payload, ...o }) as AgentEvent;

/** One Agent call that starts subagent `sub`; its result is `end` (ok by default). */
function agentCall(sub: string, end: Record<string, unknown> = { ok: true }, o: { tool?: string; link?: "toolUseId" | "parentId" } = {}): AgentEvent[] {
  const tool = o.tool ?? "Agent";
  const call = `toolu_${sub}`;
  const start = ev("tool.start", { tool, toolUseId: call, input: { description: `Audit ${sub}` } });
  const link = o.link === "parentId" ? {} : { toolUseId: call };
  return [
    start,
    ev("subagent.start", { subagentId: sub, description: `Audit ${sub}`, childSessionId: `${PARENT}:sub:${sub}`, ...link }, { parentId: start.id }),
    ev("tool.end", { tool, toolUseId: call, ...end }),
  ];
}
const fold = (events: AgentEvent[]) => buildSession([ev("session.start", {}), ...events, ev("session.end", {})]).stats.failedSubagents;

describe("stats.failedSubagents", () => {
  it("is absent when every subagent's call worked", () => {
    assert.equal(fold([...agentCall("a"), ...agentCall("b")]), undefined);
  });

  it("names a subagent whose Agent call failed, by the call's toolUseId or the tool.start it hangs off", () => {
    const crash = { ok: false, output: "TypeError: Cannot read properties of undefined (reading 'id')" };
    const got = fold([...agentCall("a"), ...agentCall("b", crash), ...agentCall("c", crash, { tool: "Task", link: "parentId" })]);
    assert.deepEqual(
      got?.map((f) => [f.subagentId, f.sessionId, f.description]),
      [
        ["b", `${PARENT}:sub:b`, "Audit b"],
        ["c", `${PARENT}:sub:c`, "Audit c"],
      ],
    );
    assert.ok(got!.every((f) => typeof f.at === "number"));
  });

  it("counts a subagent.end with ok false once, and not a call the user stopped or a Workflow call", () => {
    const stopped = { ok: false, output: "[Request interrupted by user for tool use]" };
    const got = fold([
      ...agentCall("a", stopped),
      ...agentCall("w", { ok: false, output: "workflow failed" }, { tool: "Workflow" }),
      ev("subagent.start", { subagentId: "x", childSessionId: "x-child" }),
      ev("subagent.end", { subagentId: "x", ok: false, childSessionId: "x-child" }),
      ev("subagent.end", { subagentId: "x", ok: false, childSessionId: "x-child" }),
    ]);
    assert.deepEqual(got?.map((f) => [f.subagentId, f.sessionId]), [["x", "x-child"]]);
  });

  it("does not count a subagent that was stopped: its end's status, interrupt mark or text says so", () => {
    const end = (p: Record<string, unknown>) => fold([ev("subagent.start", { subagentId: "s", childSessionId: "s-child" }), ev("subagent.end", { subagentId: "s", ok: false, childSessionId: "s-child", ...p })]);
    // opencode and Codex (interrupted), T3 Code (cancelled, declined), Cursor (aborted), Amp (cancelled, rejected-by-user), Copilot (stopReason).
    const stops = [{ status: "interrupted" }, { status: "cancelled" }, { status: "canceled" }, { status: "declined" }, { status: "aborted" }, { status: "rejected-by-user" }, { stopReason: "cancelled" }, { interrupted: true }, { result: "[Request interrupted by user for tool use]" }];
    for (const stop of stops) assert.equal(end(stop), undefined, JSON.stringify(stop));
    for (const real of [{}, { status: "failed" }, { status: "error", error: "Error: boom" }]) assert.equal(end(real)?.length, 1, JSON.stringify(real));
  });

  it(`keeps the ${FAILED_SUBAGENTS_MAX} latest`, () => {
    const crash = { ok: false, output: "Error: boom" };
    const got = fold(Array.from({ length: FAILED_SUBAGENTS_MAX + 5 }, (_, i) => agentCall(`s${i}`, crash)).flat());
    assert.equal(got?.length, FAILED_SUBAGENTS_MAX);
    assert.equal(got![0]!.subagentId, "s5");
  });
});

describe("work: a fan-out whose subagent failed", () => {
  const failed = (sub: string, at: number, sessionId?: string): FailedSubagent => {
    const f: FailedSubagent = { subagentId: sub, at, description: `Audit ${sub}` };
    if (sessionId) f.sessionId = sessionId;
    return f;
  };
  const child = (sub: string, extra: Parameters<typeof mkSession>[2] = {}) => mkSession(`${PARENT}:sub:${sub}`, T0 + MIN, { cwd: "/work/demo", title: `Audit fixture ${sub}`, parent: { sessionId: PARENT, subagentId: sub }, ...extra });
  const parent = (extra: Parameters<typeof mkSession>[2] = {}) => mkSession(PARENT, T0, { cwd: "/work/demo", title: "Audit every fixture", endedAt: T0 + 10 * MIN, ...extra });
  const queue = (sessions: Session[], opts: Parameters<typeof buildWorkQueue>[1] = {}) => buildWorkQueue(sessions, { now: NOW, shortId: (id) => id.slice(-8), ...opts });

  it("is failed and names the subagent; without the stat it is done", () => {
    const kids = ["063", "064", "065"].map((s) => child(s));
    assert.deepEqual(queue([parent(), ...kids]).items, []);
    const q = queue([parent({ stats: { failedSubagents: [failed("064", T0 + 5 * MIN, `${PARENT}:sub:064`)] } }), ...kids]);
    assert.equal(q.items.length, 1);
    const item = q.items[0]!;
    assert.equal(item.bucket, "failed");
    assert.equal(item.stage, "review");
    assert.equal(item.cause?.sessionId, `${PARENT}:sub:064`);
    assert.equal(item.cause?.failure, "failed subagent: Audit fixture 064");
    assert.equal(item.reason, "main session ended 20m ago on failed subagent: Audit fixture 064");
    assert.equal(item.causeShortId, ":sub:064");
    assert.match(item.next, /^`coding\.sh show :sub:064`, then `claude --resume fan`$/);
    assert.match(item.stageWhy, /^failed subagent: Audit fixture 064/);
    assert.equal(q.needYou, 1);
    // The JSON that the CLI's --json and MCP give carries the same cause.
    const json = (workJson(q, { since: 0, limit: 10 }) as { items: Record<string, unknown>[] }).items[0]!;
    assert.deepEqual([json.bucket, json.causeSessionId, json.failure], ["failed", `${PARENT}:sub:064`, "failed subagent: Audit fixture 064"]);
  });

  it("names a subagent with no stored session by its task, on the session that started it, and lists several newest first", () => {
    const q = queue([parent({ stats: { failedSubagents: [failed("a", T0 + MIN), failed("b", T0 + 2 * MIN), failed("c", T0 + 3 * MIN), failed("d", T0 + 4 * MIN)] } })]);
    const item = q.items[0]!;
    assert.equal(item.bucket, "failed");
    assert.equal(item.cause?.sessionId, PARENT);
    assert.equal(item.cause?.failure, "4 failed subagents: Audit d, Audit c, Audit b, 1 more");
  });

  it("keeps the main session's own failure first", () => {
    const q = queue([parent({ stats: { testsFailed: 2, failedSubagents: [failed("064", T0 + 5 * MIN, `${PARENT}:sub:064`)] } }), child("064")]);
    assert.equal(q.items[0]!.cause?.failure, "2 failing tests; failed subagent: Audit fixture 064");
  });

  it("waits while the main session runs, and an ack holds until another subagent fails", () => {
    const running = parent({ endedAt: undefined, stats: { latency: { wallMs: 29 * MIN }, failedSubagents: [failed("064", T0 + 5 * MIN)] } as never });
    assert.equal(queue([running], { all: true }).items[0]!.hidden, "running");
    const one = parent({ stats: { failedSubagents: [failed("064", T0 + 5 * MIN, `${PARENT}:sub:064`)] } });
    const first = queue([one, child("064")]).items[0]!;
    const overlay = emptyOverlay();
    addAck(overlay, first.cause!.sessionId, first.cause!.fingerprint);
    // The session resumed and ended again with nothing new failing: still acknowledged.
    const later = parent({ endedAt: T0 + 20 * MIN, stats: one.stats });
    assert.equal(queue([later, child("064")], { overlay, all: true }).items[0]!.hidden, "acked");
    const two = parent({ endedAt: T0 + 20 * MIN, stats: { failedSubagents: [...one.stats.failedSubagents!, failed("070", T0 + 15 * MIN, `${PARENT}:sub:070`)] } });
    const back = queue([two, child("064"), child("070")], { overlay }).items[0]!;
    assert.equal(back.bucket, "failed");
    assert.equal(back.cause?.failure, "2 failed subagents: Audit fixture 070, Audit fixture 064");
  });

  it("an ack of the subagent failure does not cover a later end of the main session on its own failure", () => {
    const sub = failed("064", T0 + 5 * MIN, `${PARENT}:sub:064`);
    const one = parent({ stats: { failedSubagents: [sub] } });
    const first = queue([one, child("064")]).items[0]!;
    const overlay = emptyOverlay();
    addAck(overlay, first.cause!.sessionId, first.cause!.fingerprint);
    // The main session resumed and ended on 3 failing tests: back, with both failures.
    const later = parent({ endedAt: T0 + 20 * MIN, stats: { testsFailed: 3, failedSubagents: [sub] } });
    const back = queue([later, child("064")], { overlay, all: true }).items[0]!;
    assert.equal(back.hidden, undefined);
    assert.equal(back.bucket, "failed");
    assert.equal(back.cause?.failure, "3 failing tests; failed subagent: Audit fixture 064");
    assert.notEqual(back.cause?.fingerprint, first.cause?.fingerprint);
  });

  it("an ack of the main session's failure joined with a subagent's holds when the main session ends clean, not when it fails again", () => {
    const sub = failed("064", T0 + 5 * MIN, `${PARENT}:sub:064`);
    const both = parent({ stats: { testsFailed: 2, failedSubagents: [sub] } });
    const first = queue([both, child("064")]).items[0]!;
    assert.equal(first.cause?.failure, "2 failing tests; failed subagent: Audit fixture 064");
    const overlay = emptyOverlay();
    ackCause(overlay, first.cause!);
    assert.equal(queue([both, child("064")], { overlay, all: true }).items[0]!.hidden, "acked");
    // The main session resumed and ended with its tests passing: the acked subagent failure stays acked.
    const clean = parent({ endedAt: T0 + 20 * MIN, stats: { failedSubagents: [sub] } });
    const after = queue([clean, child("064")], { overlay, all: true }).items[0]!;
    assert.equal(after.cause?.failure, "failed subagent: Audit fixture 064");
    assert.equal(after.hidden, "acked");
    // It resumed again and ended on 1 failing test: back.
    const again = parent({ endedAt: T0 + 25 * MIN, stats: { testsFailed: 1, failedSubagents: [sub] } });
    const back = queue([again, child("064")], { overlay, all: true }).items[0]!;
    assert.equal(back.hidden, undefined);
    assert.equal(back.cause?.failure, "1 failing test; failed subagent: Audit fixture 064");
  });

  it("a workflow run is failed on an agent whose subagent failed", () => {
    const lead = mkSession("lead", T0, { cwd: "/work/demo", title: "run the round", endedAt: T0 + 20 * MIN });
    const agent = (id: string, extra: Parameters<typeof mkSession>[2] = {}) =>
      mkSession(`lead:sub:${id}`, T0 + MIN, { cwd: "/work/demo", endedAt: T0 + 10 * MIN, parent: { sessionId: "lead", subagentId: id, workflowId: "run-a", workflowName: "round", phase: "build", label: `build:${id}` }, ...extra });
    const run = (ss: Session[]) => queue(ss, { all: true }).items.find((i) => i.workflow)!;
    assert.notEqual(run([lead, agent("b1"), agent("b2")]).bucket, "failed");
    const item = run([lead, agent("b1"), agent("b2", { stats: { failedSubagents: [failed("x", T0 + 5 * MIN)] } })]);
    assert.equal(item.bucket, "failed");
    assert.deepEqual(item.workflow!.phases.map((p) => [p.name, p.failed, p.done]), [["build", 1, 1]]);
    assert.equal(item.cause?.sessionId, "lead:sub:b2");
    assert.equal(item.cause?.failure, "failed subagent: Audit x");
  });

  it("a workflow run is failed on a subagent failure that a subagent of an agent saw", () => {
    // Workflow agent b1 started subagent k; k started a subagent that crashed, so the stat is on k's session.
    const lead = mkSession("lead", T0, { cwd: "/work/demo", title: "run the round", endedAt: T0 + 20 * MIN });
    const agent = mkSession("lead:sub:b1", T0 + MIN, { cwd: "/work/demo", endedAt: T0 + 10 * MIN, parent: { sessionId: "lead", subagentId: "b1", workflowId: "run-a", workflowName: "round", phase: "build", label: "build:b1" } });
    const mid = (extra: Parameters<typeof mkSession>[2] = {}) =>
      mkSession("lead:sub:b1:sub:k", T0 + 2 * MIN, { cwd: "/work/demo", title: "Check the fixtures", endedAt: T0 + 8 * MIN, parent: { sessionId: "lead:sub:b1", subagentId: "k" }, ...extra });
    const leaf = mkSession("lead:sub:b1:sub:k:sub:z", T0 + 3 * MIN, { cwd: "/work/demo", title: "Read z.txt", endedAt: T0 + 4 * MIN, parent: { sessionId: "lead:sub:b1:sub:k", subagentId: "z" } });
    const run = (ss: Session[]) => queue(ss, { all: true }).items.find((i) => i.workflow)!;
    assert.notEqual(run([lead, agent, mid(), leaf]).bucket, "failed");
    const item = run([lead, agent, mid({ stats: { failedSubagents: [failed("z", T0 + 4 * MIN, "lead:sub:b1:sub:k:sub:z")] } }), leaf]);
    assert.equal(item.bucket, "failed");
    assert.deepEqual(item.workflow!.phases.map((p) => [p.name, p.failed, p.done]), [["build", 1, 0]]);
    assert.equal(item.cause?.sessionId, "lead:sub:b1");
    assert.equal(item.cause?.failure, "failed subagent: Read z.txt");
  });
});

// Adapters that tell a stopped subagent from a failed one by the status on its end.
describe("adapters: a stopped subagent is no failed subagent", () => {
  const SID = "0193aaaa-1111-7222-8333-444455556666";
  const SUB = "0193bbbb-1111-7222-8333-444455556666";
  let env: TmpEnv;
  let root = "";
  let child = "";
  let original: string[] = [];
  before(() => {
    env = tmpEnv();
    root = mkdtempSync(join(tmpdir(), "csh-substop-"));
    cpSync(join(FIXTURES, "codex", "home"), join(root, "codex"), { recursive: true });
    process.env.CODEX_HOME = join(root, "codex");
    child = join(root, "codex", "sessions", "2026", "11", "01", `rollout-2026-11-01T10-00-07-${SUB}.jsonl`);
    original = readFileSync(child, "utf8").split("\n");
  });
  after(() => {
    env.restore();
    rmSync(root, { recursive: true, force: true });
  });

  it("Codex: a child thread whose last turn was aborted ended interrupted; one that ended on an error failed", async () => {
    const at = original.findIndex((l) => l.includes('"task_complete"') && l.includes('"turn-sub-01"'));
    assert.ok(at > 0);
    const endWith = async (payload: Record<string, unknown>) => {
      const lines = [...original];
      lines[at] = JSON.stringify({ timestamp: "2026-11-01T10:00:08.500Z", type: "event_msg", payload: { turn_id: "turn-sub-01", ...payload }, ordinal: 11 });
      writeFileSync(child, lines.join("\n"));
      const main = (await collect(codex.backfill!(testCtx().ctx))).filter((e) => e.sessionId === SID);
      const end = main.find((e) => e.kind === "subagent.end" && e.payload.subagentId === SUB)!;
      return [end.payload.ok, end.payload.status, buildSession(main).stats.failedSubagents?.map((f) => f.subagentId)];
    };
    assert.deepEqual(await endWith({ type: "task_complete", duration_ms: 939 }), [true, "completed", undefined]);
    assert.deepEqual(await endWith({ type: "turn_aborted", reason: "interrupted" }), [false, "interrupted", undefined]);
    assert.deepEqual(await endWith({ type: "task_complete", duration_ms: 939, error: { message: "stream disconnected" } }), [false, "failed", [SUB]]);
  });

  it("Amp: a subagent tool whose result was cancelled is an interrupted call and no failed subagent; an error is one", async () => {
    const line = JSON.parse(readFileSync(join(FIXTURES, "amp", "plugin.spool.jsonl"), "utf8").split("\n")[5]!);
    assert.equal(line.raw.toolUseID, "toolu_04");
    const run = async (status: string) => {
      const events = await ampAdapter.normalize({ ...line, raw: { ...line.raw, status, output: undefined } }, testCtx().ctx);
      const end = events.find((e) => e.kind === "tool.end")!;
      const sub = events.find((e) => e.kind === "subagent.end")!;
      return [end.payload.interrupted, sub.payload.status, buildSession([ev("session.start", {}, { sessionId: end.sessionId }), ...events]).stats.failedSubagents?.length];
    };
    assert.deepEqual(await run("cancelled"), [true, "cancelled", undefined]);
    assert.deepEqual(await run("rejected-by-user"), [true, "rejected-by-user", undefined]);
    assert.deepEqual(await run("error"), [undefined, "error", 1]);
  });
});

// The real capture: a main session, a background subagent (MID) and the foreground subagent it
// started (LEAF), whose Agent call returned a hand-back. Here that result is an error instead.
describe("work: the real nested-subagent capture with the leaf's Agent result turned into an error", () => {
  const MAIN = "36d2966a-1c53-47f1-891d-aae1827d0e95";
  const MID = "a33e97aae0b87e2b4";
  const LEAF = "afa77c104e92d121e";
  let env: TmpEnv;
  let root = "";
  let config = "";
  before(() => {
    env = tmpEnv();
    root = mkdtempSync(join(tmpdir(), "csh-subfail-"));
    config = join(root, "claude");
    cpSync(join(FIXTURES, "claude-code", "subagents", "config"), config, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = config;
  });
  after(() => {
    env.restore();
    rmSync(root, { recursive: true, force: true });
  });

  const sessions = async (): Promise<Session[]> => {
    const events = await collect(claudeCode.backfill!(testCtx().ctx));
    const by = new Map<string, AgentEvent[]>();
    for (const e of events) by.set(e.sessionId, [...(by.get(e.sessionId) ?? []), e]);
    return [...by.values()].map((es) => buildSession(es));
  };
  // After the capture's last event, so nothing in it counts as running.
  const queue = (ss: Session[]) => buildWorkQueue(ss, { now: Math.max(...ss.map((s) => s.endedAt ?? s.startedAt)) + 60 * MIN, all: true });

  it("as captured: no failed subagent and no failed item", async () => {
    const ss = await sessions();
    assert.ok(ss.every((s) => s.stats.failedSubagents === undefined));
    const items = queue(ss).items;
    assert.equal(items.length, 1);
    assert.notEqual(items[0]!.bucket, "failed");
  });

  it("with the error: the middle subagent's stat names the leaf, and the item is failed on it", async () => {
    const file = join(config, "projects", "-work-demo", MAIN, "subagents", `agent-${MID}.jsonl`);
    const lines = readFileSync(file, "utf8").split("\n");
    const at = lines.findIndex((l) => l.includes('"tool_use_id":"toolu_mw8qww966"'));
    assert.ok(at > 0);
    const row = JSON.parse(lines[at]!) as { message: { content: Record<string, unknown>[] } };
    row.message.content = [{ tool_use_id: "toolu_mw8qww966", type: "tool_result", is_error: true, content: "TypeError: Cannot read properties of undefined (reading 'id')\n    at normalize (src/adapters/codex.ts:812:31)" }];
    lines[at] = JSON.stringify(row);
    writeFileSync(file, lines.join("\n"));
    const ss = await sessions();
    const mid = ss.find((s) => s.id === `${MAIN}:sub:${MID}`)!;
    assert.deepEqual(mid.stats.failedSubagents?.map((f) => [f.subagentId, f.sessionId, f.description]), [[LEAF, `${MAIN}:sub:${LEAF}`, "Read c.txt"]]);
    const items = queue(ss).items;
    assert.equal(items.length, 1);
    assert.equal(items[0]!.bucket, "failed");
    assert.equal(items[0]!.cause?.sessionId, `${MAIN}:sub:${LEAF}`);
    assert.equal(items[0]!.cause?.failure, "failed subagent: Read c.txt");
  });
});
