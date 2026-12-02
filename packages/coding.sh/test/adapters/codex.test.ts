import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { zstdCompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { CODEX_HOOK_EVENTS, codex, codexExecArgs, codexTrustHash, codexUsage, convertRollout, parseAgentMail, untrustedHooks } from "../../src/adapters/codex.ts";
import { defaultConfig } from "../../src/core/config.ts";
import { backfill, ingest as ingestSpool } from "../../src/core/ingest.ts";
import { spoolFile } from "../../src/spool/write.ts";
import { buildSession } from "../../src/core/sessions.ts";
import type { Adapter } from "../../src/core/types.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";
import { claudeCode } from "../../src/adapters/claude-code.ts";
import { buildHookCommand, hookPathForCommand } from "../../src/adapters/_shared/hooks.ts";
import { assertGolden, assertWellFormed, collect, FIXTURES, loadSpool, summarize, testCtx, tmpEnv, writeFile, type TmpEnv } from "./_helpers.ts";
import { fakeBinary, readArgv, runSpec } from "./more/_helpers.ts";

const rolloutDirs: string[] = [];
/** A new folder for a rollout file a test writes. Removed when the file's tests are done. */
function rolloutDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  rolloutDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of rolloutDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const T0 = 1793527200000;
const SID = "0193aaaa-1111-7222-8333-444455556666";
const SUB = "0193bbbb-1111-7222-8333-444455556666";
const OLD = "0193cccc-1111-7222-8333-444455556666";

async function normalizeAll() {
  const { ctx } = testCtx();
  const events = [];
  for (const line of loadSpool("codex/hooks.spool.jsonl")) events.push(...(await codex.normalize(line, ctx)));
  return events;
}

describe("codex normalize (hooks)", () => {
  it("maps hook payloads to golden events", async () => {
    const events = await normalizeAll();
    assertWellFormed(events);
    assertGolden("codex/golden/hooks.golden.json", summarize(events));

    const end = events.find((e) => e.kind === "tool.end" && e.payload.toolUseId === "call_1")!;
    assert.equal(end.durationMs, 3001 - 900, "tool duration from the rollout's function_call timestamp");
    const test = events.find((e) => e.kind === "test.result" && e.payload.toolUseId === "call_1")!;
    assert.deepEqual([test.payload.runner, test.payload.passed, test.payload.failed], ["vitest", 5, 1]);
    const fc = events.find((e) => e.kind === "file.change" && e.payload.toolUseId === "call_2")!;
    assert.deepEqual([fc.payload.path, fc.payload.op, fc.payload.additions, fc.payload.deletions], ["src/math.ts", "modify", 1, 1]);

    // Stop reads the turn's llm calls from the rollout.
    const calls = events.filter((e) => e.kind === "llm.call" && e.sessionId === SID);
    assert.deepEqual(calls.map((c) => c.payload.responseId), ["resp_1", "resp_2", "resp_3"]);
    assert.deepEqual([calls[0]!.ts, calls[0]!.durationMs, calls[0]!.payload.ttftMs], [T0 + 10, 940, 790]);
    assert.deepEqual(calls[0]!.usage, { inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 120 });
    assert.equal(calls[1]!.ts, T0 + 3000, "next call starts at the tool result");

    // Subagent: tool events route to the child thread; parent gets subagent.start/end.
    assert.ok(events.some((e) => e.kind === "tool.start" && e.sessionId === SUB && e.subagentId === SUB && e.payload.toolUseId === "call_s1"));
    const childStart = events.find((e) => e.kind === "session.start" && e.sessionId === SUB)!;
    assert.deepEqual([childStart.payload.parentSessionId, childStart.payload.subagentType], [SID, "explorer"]);
    assert.equal(childStart.payload.parentEventId, events.find((e) => e.kind === "subagent.start")!.id);
    const subEnd = events.find((e) => e.kind === "subagent.end")!;
    assert.deepEqual([subEnd.sessionId, subEnd.payload.childSessionId, subEnd.payload.result], [SID, SUB, "One caller: src/math.ts."]);
    assert.ok(events.some((e) => e.kind === "llm.call" && e.sessionId === SUB && e.model === "gpt-5.5-mini"), "SubagentStop imports the child rollout");
    assert.ok(!events.some((e) => e.sessionId === SUB && e.kind === "user.message" && e.payload.text === "Fix the failing test"), "forked parent history skipped");
  });

  it("Codex-fired Claude-format hooks are dropped by claude-code (turn_id)", async () => {
    const line = loadSpool("codex/hooks.spool.jsonl")[2]!;
    assert.deepEqual(await claudeCode.normalize({ ...line, agent: "claude-code" }, testCtx().ctx), []);
  });
});

describe("codex backfill (rollouts)", () => {
  let env: TmpEnv;
  before(() => {
    env = tmpEnv();
    process.env.CODEX_HOME = join(FIXTURES, "codex", "home");
  });
  after(() => env.restore());

  it("converts both rollout generations and subagent threads", async () => {
    const events = await collect(codex.backfill!(testCtx().ctx));
    assertWellFormed(events);
    assertGolden("codex/golden/backfill.golden.json", summarize(events));

    // Current generation
    const main = events.filter((e) => e.sessionId === SID);
    assert.equal(main.filter((e) => e.kind === "llm.call").length, 3, "token_usage_record wins over token_count");
    assert.equal(main.filter((e) => e.kind === "file.change").length, 1, "apply_patch + FileChange item dedupe");
    const exec = main.find((e) => e.kind === "tool.end" && e.payload.toolUseId === "exec-1")!;
    assert.deepEqual([exec.durationMs, exec.payload.ok], [2000, true]);
    assert.ok(main.some((e) => e.kind === "test.result" && e.payload.toolUseId === "exec-1" && e.payload.passed === 6));
    const mcp = main.find((e) => e.kind === "tool.start" && e.payload.toolUseId === "mcp-1")!;
    assert.deepEqual([mcp.payload.tool, mcp.payload.server], ["mcp__docs__search", "docs"]);
    const turn = main.find((e) => e.kind === "turn.end")!;
    assert.deepEqual([turn.durationMs, turn.payload.ttftMs, turn.turnId], [9200, 790, "turn-0001"]);
    assert.ok(main.some((e) => e.kind === "context.compact"));
    const sub = events.filter((e) => e.kind === "subagent.start" || e.kind === "subagent.end");
    assert.deepEqual(sub.map((e) => [e.kind, e.sessionId, e.payload.childSessionId]), [["subagent.start", SID, SUB], ["subagent.end", SID, SUB]]);

    // Old generation: user_message/agent_message + deduped token_count
    const old = events.filter((e) => e.sessionId === OLD);
    const oldCalls = old.filter((e) => e.kind === "llm.call");
    assert.deepEqual(oldCalls.map((c) => c.usage), [{ inputTokens: 800, cacheReadTokens: 0, outputTokens: 20 }, { inputTokens: 400, cacheReadTokens: 600, outputTokens: 30 }]);
    const pytest = old.find((e) => e.kind === "test.result")!;
    assert.deepEqual([pytest.payload.runner, pytest.payload.passed, pytest.payload.failed], ["pytest", 3, 1]);
    assert.equal(old.find((e) => e.kind === "tool.end")!.payload.ok, false, "exit_code 1 in JSON output");
    assert.deepEqual(old.filter((e) => e.kind === "user.message").map((e) => e.payload.text), ["Run the tests"]);
  });

  it("a subagent thread's task (agent mail addressed to it) is its prompt; mail it sends or gets back from its own children is not", async () => {
    const events = await collect(codex.backfill!(testCtx().ctx));
    const child = events.filter((e) => e.sessionId === SUB && e.kind === "user.message");
    assert.deepEqual(
      child.map((e) => e.payload),
      [{ text: "New task for /root/audit from /root (content encrypted)", from: "/root", messageType: "NEW_TASK", taskName: "/root/audit", encrypted: true }],
    );
    assert.equal(child[0]!.turnId, "turn-sub-01");
    assert.ok(buildSession(events.filter((e) => e.sessionId === SUB)).title);
    // eval: a task drafted from the child gets past the instruction (it fails later, on the fixture's missing repo state).
    const { draftTaskFromSession } = await import("../../src/eval/task.ts");
    const index = new MemoryIndexStore();
    const mine = events.filter((e) => e.sessionId === SUB);
    await index.putEvents(mine);
    await index.upsertSession(buildSession(mine));
    await assert.rejects(draftTaskFromSession({ index, blobs: new MemoryBlobStore(), sessionId: SUB }), /has no repo state/);
    // The root thread gets the child's FINAL_ANSWER as mail: input for timing, not a user prompt.
    assert.deepEqual(events.filter((e) => e.sessionId === SID && e.kind === "user.message").map((e) => e.payload.text), ["Fix the failing test"]);
  });

  it("agent mail: header fields and a plaintext payload", () => {
    assert.deepEqual(parseAgentMail("Message Type: NEW_TASK\nTask name: /root/audit\nSender: /root\nPayload:\nAudit callers of add()\nand report back.\n"), {
      messageType: "NEW_TASK",
      taskName: "/root/audit",
      body: "Audit callers of add()\nand report back.",
    });
    assert.deepEqual(parseAgentMail("Message Type: NEW_TASK\nTask name: /root/audit\nSender: /root\nPayload:\n"), { messageType: "NEW_TASK", taskName: "/root/audit", body: "" });
    assert.deepEqual(parseAgentMail("  just text  "), { body: "just text" });
  });

  it("a plaintext task from the parent titles the child; mail to another agent is skipped", async () => {
    const meta = { timestamp: "2026-11-01T10:00:00.000Z", type: "session_meta", payload: { id: SUB, parent_thread_id: SID, agent_path: "/root/audit", cwd: "/work/demo", cli_version: "0.166.0" } };
    const mail = (id: string, author: string, recipient: string, text: string) => ({ timestamp: "2026-11-01T10:00:01.000Z", type: "response_item", payload: { type: "agent_message", id, author, recipient, content: [{ type: "input_text", text }] } });
    const lines = [
      meta,
      mail("amsg_1", "/root", "/root/audit", "Message Type: NEW_TASK\nTask name: /root/audit\nSender: /root\nPayload:\nAudit callers of add()"),
      mail("amsg_2", "/root", "/root/other", "Message Type: NEW_TASK\nTask name: /root/other\nSender: /root\nPayload:\nNot for this thread"),
      mail("amsg_3", "/root/audit/deeper", "/root/audit", "Message Type: FINAL_ANSWER\nPayload:\nfrom my own child"),
      mail("amsg_4", "/root/audit", "/root", "Message Type: FINAL_ANSWER\nPayload:\nmy answer"),
    ];
    const dir = mkdtempSync(join(tmpdir(), "csh-codex-mail-"));
    try {
      const file = join(dir, `rollout-2026-11-01T10-00-00-${SUB}.jsonl`);
      writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      const events = await convertRollout(testCtx().ctx, file, { mode: "full" });
      assert.deepEqual(events.filter((e) => e.kind === "user.message").map((e) => [e.payload.text, e.payload.encrypted]), [["Audit callers of add()", undefined]]);
      assert.equal(buildSession(events).title, "Audit callers of add()");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a subagent thread whose session record has no id keeps the thread id from its file name", async () => {
    const name = `rollout-2026-11-01T10-00-07-${SUB}.jsonl`;
    const fixture = join(FIXTURES, "codex", "home", "sessions", "2026", "11", "01", name);
    const text = readFileSync(fixture, "utf8");
    const key = `"id": "${SUB}", `;
    assert.equal(text.split(key).length, 2, "one record names the thread");
    assert.ok(text.includes(`"session_id": "${SID}"`), "its session_id is the root thread's id");
    const file = join(rolloutDir("csh-codex-noid-"), name);
    writeFileSync(file, text.split(key).join(""));
    const events = await convertRollout(testCtx().ctx, file, { mode: "full" });
    const start = events.find((e) => e.kind === "session.start")!;
    assert.deepEqual([start.sessionId, start.payload.parentSessionId], [SUB, SID]);
    const whole = await convertRollout(testCtx().ctx, fixture, { mode: "full" });
    assert.deepEqual(events.map((e) => [e.id, e.sessionId]), whole.map((e) => [e.id, e.sessionId]), "the same events as with the id");
  });

  it("shares natural keys with live hook events (dedupe)", async () => {
    const backfilled = new Set((await collect(codex.backfill!(testCtx().ctx))).map((e) => e.id));
    const live = await normalizeAll();
    for (const [kind, pred] of [
      ["tool.start", (p: Record<string, unknown>) => p.toolUseId === "call_1"],
      ["tool.end", (p: Record<string, unknown>) => p.toolUseId === "call_2"],
      ["llm.call", (p: Record<string, unknown>) => p.responseId === "resp_2"],
      ["user.message", () => true],
      ["assistant.message", () => true],
      ["turn.end", () => true],
      ["subagent.start", () => true],
      ["subagent.end", () => true],
      ["file.change", () => true],
    ] as const) {
      const e = live.find((x) => x.kind === kind && x.sessionId === SID && pred(x.payload))!;
      assert.ok(e, `live ${kind}`);
      assert.ok(backfilled.has(e.id), `${kind} id matches the backfilled copy`);
    }
  });

  // With no user-scope hooks, every read imports the rollouts (tailWhenUnhooked), so a session that a
  // project's hooks captured live is read from its rollout too. It must be stored and counted once.
  it("a session its hooks captured and a read then imported is counted once", async () => {
    assert.deepEqual(codex.tailWhenUnhooked!(), {}, "this CODEX_HOME has no hooks.json: reads import its rollouts");
    const store = () => {
      const index = new MemoryIndexStore();
      return { index, opts: { config: defaultConfig(), index, blobs: new MemoryBlobStore(), env: process.env } };
    };
    const only = store();
    assert.deepEqual((await backfill({ ...only.opts, adapters: [codex] })).errors, []);

    const both = store();
    const spool = spoolFile("codex", T0);
    writeFile(spool, loadSpool("codex/hooks.spool.jsonl").map((l) => `${JSON.stringify(l)}\n`).join(""));
    try {
      await ingestSpool({ ...both.opts, adapters: new Map([[codex.id, codex]]) });
      const hooked = await both.index.getSession(SID);
      assert.ok(hooked && hooked.stats.turns > 0, "the hooks stored the session");
      assert.deepEqual((await backfill({ ...both.opts, adapters: [codex] })).errors, []);
    } finally {
      rmSync(spool, { force: true });
    }
    const count = async (index: MemoryIndexStore) => {
      const s = (await index.getSession(SID))!;
      const kinds: Record<string, number> = {};
      for (const e of await index.listEvents(SID)) if (["user.message", "assistant.message", "llm.call", "tool.start", "tool.end", "turn.end", "session.start"].includes(e.kind)) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
      return { kinds, turns: s.stats.turns, toolCalls: s.stats.toolCalls, filesChanged: s.stats.filesChanged, usage: s.stats.usage };
    };
    assert.deepEqual(await count(both.index), await count(only.index));
  });

  // A read can import a rollout before the spool ingest stores the hooks' lines of it (a read mid-turn,
  // or while another process holds the spool). What only the hooks know (the gateway, the host app that
  // launched Codex, the run, the start commit) must reach the session in either order.
  it("a session imported before its hook lines keeps what only the hooks saw", async () => {
    const marked = loadSpool("codex/hooks.spool.jsonl").map((l) => ({ ...l, runId: "run-1", gateway: "vercel", host: { id: "t3code", thread: "thread-1" }, git: { root: "/work/demo", head: "a".repeat(40), branch: "main" } }));
    const session = async (hooksFirst: boolean) => {
      const index = new MemoryIndexStore();
      const opts = { config: defaultConfig(), index, blobs: new MemoryBlobStore(), env: process.env };
      const spool = spoolFile("codex", T0);
      const hooks = async () => {
        writeFile(spool, marked.map((l) => `${JSON.stringify(l)}
`).join(""));
        try {
          await ingestSpool({ ...opts, adapters: new Map([[codex.id, codex]]) });
        } finally {
          rmSync(spool, { force: true });
        }
      };
      const rollouts = async () => assert.deepEqual((await backfill({ ...opts, adapters: [codex] })).errors, []);
      if (hooksFirst) await hooks();
      await rollouts();
      if (!hooksFirst) await hooks();
      const s = (await index.getSession(SID))!;
      const start = (await index.listEvents(SID, { kinds: ["session.start"] }))[0]!;
      return { host: s.host, runId: s.runId, flags: s.flags.filter((f) => f.startsWith("gateway")), git: start.payload.git, turns: s.stats.turns, toolCalls: s.stats.toolCalls };
    };
    const hooksFirst = await session(true);
    assert.equal(hooksFirst.host, "t3code");
    assert.equal(hooksFirst.runId, "run-1");
    assert.deepEqual(await session(false), hooksFirst);
  });

  // QA: --since cut a long rollout at the cutoff (no session.start, a mid-session prompt as title, one turn of many)
  // while Claude Code kept a transcript whole. A rollout written inside the window is now imported whole too.
  it("honors since by file, and imports a rollout written inside the window whole", async () => {
    const all = await collect(codex.backfill!(testCtx().ctx));
    const some = await collect(codex.backfill!(testCtx().ctx, { since: T0 + 5000 }));
    assert.ok(all.some((e) => e.ts < T0 + 5000));
    assert.deepEqual(some.map((e) => e.id).sort(), all.map((e) => e.id).sort());
    assert.ok(some.some((e) => e.kind === "session.start" && e.sessionId === SID));
    assert.equal(buildSession(some.filter((e) => e.sessionId === SID)).title, buildSession(all.filter((e) => e.sessionId === SID)).title);
    // A window that opens after the file was last written leaves the file out.
    assert.equal((await collect(codex.backfill!(testCtx().ctx, { since: Date.now() + 86_400_000 }))).length, 0);
  });

  // Dogfood: after `ingest --backfill --since`, each read's tail import (no window) read every rollout the
  // window had imported whole again.
  it("a rollout imported whole under a window is not read again without one", async () => {
    const reads: string[] = [];
    const spy: Adapter = {
      ...codex,
      backfill: (ctx, o = {}) =>
        codex.backfill!(ctx, {
          ...o,
          changed: async (f) => {
            const r = await o.changed!(f);
            if (r) reads.push(f.path);
            return r;
          },
        }),
    };
    const base = { config: defaultConfig(), index: new MemoryIndexStore(), blobs: new MemoryBlobStore(), adapters: [spy], env: process.env };
    const first = await backfill({ ...base, since: T0 + 5000 });
    assert.deepEqual(first.errors, []);
    assert.ok(first.events > 0 && reads.length > 0);
    reads.splice(0);
    const again = await backfill(base);
    assert.deepEqual([again.events, reads], [0, []]);
  });
});

describe("codex tool-output cuts", () => {
  // Real captures (scripts/e2e/codex-cut-capture.mjs): a 40 KB JSON line from exec_command, then from a code-mode cell.
  const dir = join(FIXTURES, "codex", "cut", "sessions", "2026", "11", "08");
  const ends = (events: AgentEvent[]) => events.filter((e) => e.kind === "tool.end");

  it("an exec_command output Codex cut: the cut goes on the item's tool.end, from the output the model got", async () => {
    const events = await convertRollout(testCtx().ctx, join(dir, "rollout-2026-11-08T01-10-10-01a1b9fe-432d-7523-b54c-549334a74440.jsonl"), { mode: "full" });
    assertWellFormed(events);
    const [end] = ends(events);
    assert.equal(ends(events).length, 1);
    assert.equal(end!.payload.tool, "Bash");
    // The elision happened to join two halves of a key, so the JSON still parses: no jsonBroken.
    assert.deepEqual(end!.payload.cut, { by: "codex-head", originalTokens: 10696, cutChars: 32782, deliveredBytes: 10212 });
  });

  it("a code-mode cell's cut output: on the exec cell, not the command it ran", async () => {
    const events = await convertRollout(testCtx().ctx, join(dir, "rollout-2026-11-08T01-10-11-01a1b9fe-4653-7bd1-9e72-32a873a1bdfc.jsonl"), { mode: "full" });
    const cell = ends(events).find((e) => e.payload.wrapper === true)!;
    assert.deepEqual(cell.payload.cut, { by: "codex-head", originalTokens: 12973, cutTokens: 2973, deliveredBytes: 40154 });
    const nested = ends(events).find((e) => e.payload.tool === "Bash")!;
    assert.equal(nested.payload.cut, undefined, "the command produced its whole output; the cell's result was cut");
  });

  it("an output Codex delivered whole has no cut", async () => {
    const events = await convertRollout(testCtx().ctx, join(FIXTURES, "codex", "code-mode", "rollout-2026-11-01T10-00-00-0193dddd-1111-7222-8333-444455556666.jsonl"), { mode: "full" });
    assert.ok(ends(events).length > 0 && ends(events).every((e) => e.payload.cut === undefined));
  });
});

describe("codex code mode (exec cells)", () => {
  const CM = "0193dddd-1111-7222-8333-444455556666";
  const EA = "exec-0a0a0a0a-0000-4000-8000-000000000001";
  const EB = "exec-0b0b0b0b-0000-4000-8000-000000000002";
  const EC = "exec-0c0c0c0c-0000-4000-8000-000000000003";
  const ED = "exec-0d0d0d0d-0000-4000-8000-000000000004";
  const rollout = join(FIXTURES, "codex", "code-mode", `rollout-2026-11-01T10-00-00-${CM}.jsonl`);
  const end = (events: AgentEvent[], id: string) => events.find((e) => e.kind === "tool.end" && e.payload.toolUseId === id)!;
  const start = (events: AgentEvent[], id: string) => events.find((e) => e.kind === "tool.start" && e.payload.toolUseId === id)!;

  it("backfill: nested calls point at their cell, the cell fails with them, stats count each call once", async () => {
    const events = await convertRollout(testCtx().ctx, rollout, { mode: "full" });
    assertWellFormed(events);
    const c1 = start(events, "call_c1");
    const c2 = start(events, "call_c2");
    assert.equal(c1.payload.wrapper, true);
    assert.deepEqual([end(events, "call_c1").payload.ok, end(events, "call_c1").payload.wrapper], [false, true], "npm test exited 2 inside the cell");
    assert.equal(end(events, "call_c2").payload.ok, true);
    for (const id of [EA, EB]) {
      assert.equal(start(events, id).parentId, c1.id, `${id} start`);
      assert.equal(end(events, id).parentId, c1.id, `${id} end`);
    }
    assert.equal(end(events, EB).payload.ok, false);
    assert.equal(end(events, EC).parentId, c2.id, "a yielded cell's command finishing during wait");
    assert.equal(start(events, "call_w1").parentId, undefined);
    assert.equal(end(events, ED).parentId, start(events, "call_c3").id);
    assert.equal(end(events, "call_c3").payload.ok, false, "a failed MCP call fails its cell though the script caught it");

    const s = buildSession(events);
    // Three commands, one MCP call and the wait call; the three cells are not counted again.
    assert.deepEqual([s.stats.toolCalls, s.stats.toolErrors], [5, 2]);
  });

  it("a cell whose printed result has a nonzero exit fails, with no nested record seen", async () => {
    const path = join(rolloutDir("codex-cm-"), `rollout-${CM}.jsonl`);
    const rec = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: "2026-11-01T10:00:00.000Z", type, payload });
    const out = (chunk: Record<string, unknown>) => [{ type: "input_text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }, { type: "input_text", text: JSON.stringify(chunk) }];
    writeFileSync(
      path,
      [
        rec("session_meta", { id: CM, cwd: "/work/demo" }),
        rec("response_item", { type: "custom_tool_call", call_id: "call_x", name: "exec", input: "text(await tools.exec_command({cmd:\"false\"}));" }),
        rec("response_item", { type: "custom_tool_call_output", call_id: "call_x", output: out({ exit_code: 1, output: "" }) }),
        rec("response_item", { type: "custom_tool_call", call_id: "call_y", name: "exec", input: "text(await tools.exec_command({cmd:\"cat log.json\"}));" }),
        rec("response_item", { type: "custom_tool_call_output", call_id: "call_y", output: out({ exit_code: 0, output: '{"exit_code": 1}' }) }),
      ].join("\n") + "\n",
    );
    const events = await convertRollout(testCtx().ctx, path, { mode: "full" });
    assert.deepEqual([end(events, "call_x").payload.ok, end(events, "call_y").payload.ok], [false, true], "only the printed result's own exit_code counts");
  });

  it("a plain exec_command rollout has no wrappers or parents", async () => {
    const events = await convertRollout(testCtx().ctx, join(FIXTURES, "codex", "home", "sessions", "2026", "11", "01", `rollout-2026-11-01T10-00-00-${SID}.jsonl`), { mode: "full" });
    const tools = events.filter((e) => e.kind === "tool.start" || e.kind === "tool.end");
    assert.ok(tools.length > 0 && tools.every((e) => e.parentId === undefined && e.payload.wrapper === undefined));
  });

  it("hooks: nested calls get the same parent as the backfill, from the rollout as it stood", async () => {
    const { ctx } = testCtx();
    const live: AgentEvent[] = [];
    for (const line of loadSpool("codex/code-mode/hooks.spool.jsonl")) live.push(...(await codex.normalize(line, ctx)));
    const backfilled = new Map((await convertRollout(ctx, rollout, { mode: "full" })).map((e) => [e.id, e]));
    for (const e of live.filter((x) => x.kind === "tool.start" || x.kind === "tool.end")) {
      assert.ok(e.parentId, `${e.kind} ${e.payload.toolUseId} has a parent`);
      assert.equal(e.parentId, backfilled.get(e.id)?.parentId, `${e.kind} ${e.payload.toolUseId} matches the backfilled copy`);
    }

    // At PreToolUse time the rollout ends mid-cell: the open cell is the parent.
    const lines = readFileSync(rollout, "utf8").split("\n");
    const cut = lines.findIndex((l) => l.includes('"custom_tool_call_output"') && l.includes('"call_c1"'));
    const partial = join(rolloutDir("codex-cm-"), "rollout.jsonl");
    writeFileSync(partial, lines.slice(0, cut).join("\n") + "\n");
    const pre = loadSpool("codex/code-mode/hooks.spool.jsonl")[2]!;
    const [e] = await codex.normalize({ ...pre, raw: { ...(pre.raw as object), transcript_path: partial } }, ctx);
    assert.equal(e!.parentId, backfilled.get(e!.id)?.parentId);
  });
});

describe("codex install", () => {
  let env: TmpEnv;
  before(() => (env = tmpEnv()));
  after(() => env.restore());
  const hookCommand = () => join(env.dataHome, "bin", "hook.mjs");
  const file = () => join(env.home, ".codex", "hooks.json");

  it("dry run, merge after user hooks, idempotency, trust notes, uninstall round-trip", async () => {
    const dry = await codex.install({ hookCommand: hookCommand(), scope: "user", dryRun: true });
    assert.equal(dry.length, 1);
    assert.ok(!existsSync(file()));
    assert.match(dry[0]!.summary, /\/hooks/, "tells the user to approve via /hooks");

    const original = JSON.stringify({ description: "mine", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./guard.sh" }] }] } }, null, 2) + "\n";
    writeFile(file(), original);
    writeFile(join(env.home, ".codex", "config.toml"), `model = "gpt-5.5"\n\n[hooks.state.${JSON.stringify(`${file()}:pre_tool_use:0:0`)}]\ntrusted_hash = "sha256:abc"\n`);
    const configBefore = readFileSync(join(env.home, ".codex", "config.toml"), "utf8");

    const c = await codex.install({ hookCommand: hookCommand(), scope: "user", dryRun: false });
    assert.equal(c[0]!.action, "modify");
    const cfg = JSON.parse(readFileSync(file(), "utf8"));
    assert.deepEqual(Object.keys(cfg), ["description", "hooks"], "no unknown top-level keys (Codex denies them)");
    assert.equal(cfg.hooks.PreToolUse[0].hooks[0].command, "./guard.sh", "user hook keeps index 0 (trust state is positional)");
    const ours = cfg.hooks.PreToolUse[1];
    assert.equal(ours.matcher, undefined, "no matcher = all tools");
    assert.deepEqual(ours.hooks[0], { type: "command", command: buildHookCommand(hookCommand(), "codex", "PreToolUse"), timeout: 10, _codingsh: true });
    assert.equal(cfg.hooks.SessionEnd[0].hooks[0].timeout, 3, "SessionEnd is capped at 3s");
    assert.equal(readFileSync(join(env.home, ".codex", "config.toml"), "utf8"), configBefore, "never writes trust state");

    const d = await codex.detect();
    assert.equal(d.hooked, true);
    assert.ok(d.notes?.some((n) => /not trusted yet/.test(n) && n.includes(String(CODEX_HOOK_EVENTS.length))));
    assert.deepEqual(await codex.install({ hookCommand: hookCommand(), scope: "user", dryRun: false }), []);

    await codex.uninstall({ scope: "user", dryRun: false });
    assert.deepEqual(JSON.parse(readFileSync(file(), "utf8")), JSON.parse(original));
  });

  it("recognizes hooks the user trusted (hash matches Codex's formula)", async () => {
    const f = join(env.root, "t", "hooks.json");
    const handler = { type: "command", command: "node x/.coding.sh/bin/hook.mjs codex Stop", timeout: 10, _codingsh: true };
    writeFile(f, JSON.stringify({ hooks: { Stop: [{ hooks: [handler] }] } }));
    writeFile(join(env.home, ".codex", "config.toml"), `[hooks.state.${JSON.stringify(`${f}:stop:0:0`)}]\ntrusted_hash = "${codexTrustHash("Stop", undefined, handler)}"\n`);
    assert.deepEqual(untrustedHooks(f), []);
    writeFile(join(env.home, ".codex", "config.toml"), "");
    assert.deepEqual(untrustedHooks(f), ["Stop"]);
  });

  // Regression: after `init`, a fresh Codex user's sessions were lost until
  // they approved /hooks; reads now import rollouts while hooks can't fire.
  it("tails rollouts only while installed hooks are untrusted or disabled", async () => {
    const cfgPath = join(env.home, ".codex", "config.toml");
    writeFile(cfgPath, "");
    rmSync(file(), { force: true });
    assert.equal(codex.tailWhenUnhooked!(), false, "not set up: nothing to tail");
    const before = Date.now();
    await codex.install({ hookCommand: hookCommand(), scope: "user", dryRun: false });
    const t = codex.tailWhenUnhooked!();
    assert.ok(t && typeof t.since === "number" && t.since >= before - 1000, "imports from the install time, not all history");

    // Trust every handler the way Codex's /hooks would.
    const cfg = JSON.parse(readFileSync(file(), "utf8")) as { hooks: Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> };
    const snake = (e: string) => e.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    const state = Object.entries(cfg.hooks).flatMap(([event, groups]) =>
      groups.flatMap((g, gi) => g.hooks.map((h, hi) => `[hooks.state.${JSON.stringify(`${file()}:${snake(event)}:${gi}:${hi}`)}]\ntrusted_hash = "${codexTrustHash(event, g.matcher, h)}"\n`)),
    );
    writeFile(cfgPath, state.join("\n"));
    assert.deepEqual(untrustedHooks(file()), []);
    assert.equal(codex.tailWhenUnhooked!(), false, "live hooks capture once trusted");

    writeFile(cfgPath, `${state.join("\n")}\n[features]\nhooks = false\n`);
    assert.ok(codex.tailWhenUnhooked!(), "hooks disabled: tail again");
    await codex.uninstall({ scope: "user", dryRun: false });
  });

  // Regression: with no user-scope hooks (never inited, or hooks in one project only), reads never
  // imported rollouts, so every Codex run outside a hooked project was missing. Claude Code imports
  // its transcripts in that case; Codex now does too.
  it("tails every rollout while no user-scope hooks are installed, project hooks or not", async () => {
    writeFile(join(env.home, ".codex", "config.toml"), "");
    rmSync(file(), { force: true });
    const sessions = join(env.home, ".codex", "sessions");
    rmSync(sessions, { recursive: true, force: true });
    assert.equal(codex.tailWhenUnhooked!(), false, "no sessions folder: nothing to read");
    mkdirSync(sessions, { recursive: true });
    try {
      assert.deepEqual(codex.tailWhenUnhooked!(), {}, "not inited: a read imports all rollouts");
      const proj = join(env.root, "proj-only");
      await codex.install({ hookCommand: hookCommand(), scope: "project", projectDir: proj, dryRun: false });
      assert.deepEqual(codex.tailWhenUnhooked!(), {}, "project hooks only: rollouts from other folders are imported too");
      await codex.uninstall({ scope: "project", projectDir: proj, dryRun: false });
      await codex.install({ hookCommand: hookCommand(), scope: "user", dryRun: false });
      assert.ok(typeof (codex.tailWhenUnhooked!() || {}).since === "number", "user hooks, untrusted: from the install time");
      await codex.uninstall({ scope: "user", dryRun: false });
      assert.deepEqual(codex.tailWhenUnhooked!(), {}, "uninstalled: import all rollouts again");
    } finally {
      rmSync(sessions, { recursive: true, force: true });
    }
  });

  it("project scope writes .codex/hooks.json and deletes it when only ours", async () => {
    const proj = join(env.root, "proj");
    const c = await codex.install({ hookCommand: hookCommand(), scope: "project", projectDir: proj, dryRun: false });
    assert.equal(c[0]!.path, join(proj, ".codex", "hooks.json"));
    assert.match(c[0]!.summary, /project's \.codex\/ layer is trusted/);
    const u = await codex.uninstall({ scope: "project", projectDir: proj, dryRun: false });
    assert.equal(u[0]!.action, "delete");
  });

  it("refuses to modify invalid JSON", async () => {
    writeFile(file(), "{ not json");
    await assert.rejects(codex.install({ hookCommand: hookCommand(), scope: "user", dryRun: false }), /refusing to modify/);
  });
});

describe("codex run/overlay helpers", () => {
  it("exec argv: json, hook-trust bypass, sandbox, stdin instruction, no shell", () => {
    const args = codexExecArgs({ cwd: "/w", model: "gpt-5.5", flags: [] }, "--dangerously-bypass-hook-trust");
    assert.deepEqual(args, ["exec", "--json", "--dangerously-bypass-hook-trust", "-s", "workspace-write", "-m", "gpt-5.5", "-C", "/w", "--skip-git-repo-check", "-"]);
    const custom = codexExecArgs({ cwd: "/w", flags: ["--dangerously-bypass-approvals-and-sandbox", "-m", "o3"] }, "");
    assert.deepEqual(custom, ["exec", "--json", "-C", "/w", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-m", "o3", "-"]);
  });

  it("exec argv: --trust only with an isolated CODEX_HOME and a Codex that has it (0.169+)", () => {
    const help = "Options:\n      --dangerously-bypass-hook-trust\n      --trust\n          Trust the project\n      --ignore-user-config";
    const spec = { cwd: "/w", flags: [] as string[] };
    const trusted = codexExecArgs(spec, help, { isolatedHome: true });
    assert.deepEqual(trusted, ["exec", "--json", "--dangerously-bypass-hook-trust", "--trust", "-s", "workspace-write", "-C", "/w", "--skip-git-repo-check", "-"]);
    // An older Codex (no --trust in its help), the user's own CODEX_HOME, or no option: never.
    assert.equal(codexExecArgs(spec, "", { isolatedHome: true }).includes("--trust"), false);
    assert.equal(codexExecArgs(spec, "--dangerously-bypass-hook-trust --trusted-thing", { isolatedHome: true }).includes("--trust"), false);
    assert.equal(codexExecArgs(spec, help, { isolatedHome: false }).includes("--trust"), false);
    assert.equal(codexExecArgs(spec, help).includes("--trust"), false);
    // A run that ignores user config gets no saved trust.
    assert.equal(codexExecArgs({ cwd: "/w", flags: ["--ignore-user-config"] }, help, { isolatedHome: true }).includes("--trust"), false);
    // Already in the flags: once.
    const own = codexExecArgs({ cwd: "/w", flags: ["--trust"] }, help, { isolatedHome: true });
    assert.equal(own.filter((a) => a === "--trust").length, 1);
  });

  it("run passes --trust in the overlay's CODEX_HOME, not in the user's", async () => {
    const env = tmpEnv();
    try {
      const bin = join(env.root, "bin");
      mkdirSync(bin, { recursive: true });
      fakeBinary(bin, "codex", `if (process.argv.includes("--help")) { console.log("Options:\\n  --dangerously-bypass-hook-trust\\n  --trust  Trust the project"); process.exit(0); }
console.log(JSON.stringify({ type: "thread.started", thread_id: "th_1" }));`);
      const cwd = join(env.root, "work");
      mkdirSync(cwd, { recursive: true });
      const base = runSpec(cwd, bin);
      const overlay = await codex.run!({ ...base, env: { ...base.env, CODEX_HOME: join(env.root, "runs", "r1", "home", ".codex") } });
      assert.equal(overlay.exitCode, 0, overlay.stderrTail);
      assert.equal(readArgv(bin, "codex").argv.filter((a) => a === "--trust").length, 1);
      const user = await codex.run!({ ...base, env: { ...base.env, CODEX_HOME: join(env.home, ".codex") } });
      assert.equal(user.exitCode, 0, user.stderrTail);
      assert.equal(readArgv(bin, "codex").argv.includes("--trust"), false);
      process.env.CODEX_HOME = join(env.root, "mine");
      await codex.run!({ ...base, env: { ...base.env, CODEX_HOME: join(env.root, "mine") } });
      assert.equal(readArgv(bin, "codex").argv.includes("--trust"), false, "a CODEX_HOME the user set is theirs");
      await codex.run!(base);
      assert.equal(readArgv(bin, "codex").argv.includes("--trust"), false, "no CODEX_HOME: the user's ~/.codex");
      assert.equal(existsSync(join(env.home, ".codex")), false, "nothing written to the user's CODEX_HOME");
    } finally {
      env.restore();
    }
  });

  it("usage: input excludes cached reads and cache writes", () => {
    assert.deepEqual(codexUsage({ input_tokens: 6000, cached_input_tokens: 5000, cache_write_input_tokens: 200, output_tokens: 80 }), { inputTokens: 800, cacheReadTokens: 5000, cacheWriteTokens: 200, outputTokens: 80 });
  });

  it("usage: a cached count that is not a whole number from 0 to 2^53 - 1 reads as missing, so the whole input is uncached", async () => {
    const name = `rollout-2026-11-01T10-00-00-${SID}.jsonl`;
    const text = readFileSync(join(FIXTURES, "codex", "home", "sessions", "2026", "11", "01", name), "utf8");
    const key = `"input_tokens": 6000, "cached_input_tokens": 5000,`;
    assert.equal(text.split(key).length, 2, "one usage record has these counts");
    for (const cached of ["900.5", "-500", "9007199254740993"]) {
      const file = join(rolloutDir("csh-codex-cached-"), name);
      writeFileSync(file, text.split(key).join(`"input_tokens": 6000, "cached_input_tokens": ${cached},`));
      const events = await convertRollout(testCtx().ctx, file, { mode: "full" });
      const call = events.find((e) => e.kind === "llm.call" && e.payload.responseId === "resp_2")!;
      assert.deepEqual(call.usage, { inputTokens: 5800, cacheWriteTokens: 200, outputTokens: 80 }, `cached ${cached}`);
    }
  });

  it("overlay isolates CODEX_HOME with our hooks", async () => {
    const env = tmpEnv();
    try {
      writeFile(join(env.home, ".codex", "auth.json"), "{}");
      const runDir = join(env.root, "runs", "r1", "work");
      const o = await codex.overlay!({ files: [] } as never, runDir);
      assert.equal(o.env.CODEX_HOME, join(env.root, "runs", "r1", "home", ".codex"));
      assert.ok(existsSync(join(o.env.CODEX_HOME!, "auth.json")));
      const cfg = JSON.parse(readFileSync(join(o.env.CODEX_HOME!, "hooks.json"), "utf8"));
      assert.equal(Object.keys(cfg.hooks).length, CODEX_HOOK_EVENTS.length);
    } finally {
      env.restore();
    }
  });
});

describe("codex skill loads (real capture, Codex 0.167.0)", () => {
  // scripts/e2e/codex-skill-capture.mjs: `sed -n` of a skill's SKILL.md, then `cat README.md`.
  const dir = join(FIXTURES, "codex", "skill", "sessions", "2026", "11", "08");
  const file = join(dir, "rollout-2026-11-08T22-33-01-01a1be94-bd43-7302-aa30-9fe348846093.jsonl");

  it("the skill read is tagged on its tool.start and the session; the plain read is not", async () => {
    const events = await convertRollout(testCtx().ctx, file, { mode: "full" });
    assertWellFormed(events);
    assertGolden("codex/golden/skill.golden.json", summarize(events));
    const starts = events.filter((e) => e.kind === "tool.start");
    const cmd = (e: AgentEvent) => JSON.stringify(e.payload.input);
    const skillReads = starts.filter((e) => cmd(e).includes("SKILL.md"));
    const plainReads = starts.filter((e) => cmd(e).includes("README.md"));
    assert.ok(skillReads.length >= 1 && plainReads.length >= 1);
    assert.ok(skillReads.every((e) => e.payload.skill === "release-notes" && e.payload.skills === undefined));
    assert.ok(plainReads.every((e) => e.payload.skill === undefined));
    const s = buildSession(events);
    assert.deepEqual(s.flags.filter((f) => f.startsWith("skill:")), ["skill:release-notes"]);
  });
});

describe("codex failed shell commands keep their exit code", () => {
  const FID = "01a1c3af-11f0-7373-9e9e-b435226b24a9";
  const HEAD = (code: number) => `Chunk ID: 5a1c3f\nWall time: 0.0940 seconds\nProcess exited with code ${code}\nOriginal token count: 12\nOutput:\n`;
  const FAILED = `${HEAD(127)}/bin/bash: line 1: shopctl: command not found\n`;
  const rec = (type: string, payload: Record<string, unknown>, ms = 0) => JSON.stringify({ timestamp: new Date(1793527200000 + ms).toISOString(), type, payload });
  const call = (id: string, command: string, ms: number) => rec("response_item", { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: command }), call_id: id }, ms);
  const output = (id: string, text: string, ms: number) => rec("response_item", { type: "function_call_output", call_id: id, output: text }, ms);
  const rolloutPath = (lines: string[]) => {
    const path = join(rolloutDir("codex-exit-"), `rollout-2026-11-01T10-00-00-${FID}.jsonl`);
    writeFileSync(path, lines.join("\n") + "\n");
    return path;
  };
  const meta = rec("session_meta", { id: FID, cwd: "/work/demo" });
  const endOf = (events: AgentEvent[], id: string) => events.find((e) => e.kind === "tool.end" && e.payload.toolUseId === id)!;

  it("rollout: the exit code in the output header makes the call fail, and the session counts it", async () => {
    const path = rolloutPath([meta, call("call_f", "shopctl migrate --check", 100), output("call_f", FAILED, 200), call("call_g", "ls", 300), output("call_g", `${HEAD(0)}a\n`, 400)]);
    const events = await convertRollout(testCtx().ctx, path, { mode: "full" });
    assert.deepEqual([endOf(events, "call_f").payload.ok, endOf(events, "call_f").payload.exitCode], [false, 127]);
    assert.deepEqual([endOf(events, "call_g").payload.ok, endOf(events, "call_g").payload.exitCode], [true, 0]);
    assert.equal(buildSession(events).stats.toolErrors, 1);
  });

  it("rollout: output text that only prints the phrase does not set an exit code", async () => {
    const text = `${HEAD(0)}Process exited with code 3\n`;
    const events = await convertRollout(testCtx().ctx, rolloutPath([meta, call("call_p", "echo", 100), output("call_p", text, 200)]), { mode: "full" });
    assert.deepEqual([endOf(events, "call_p").payload.ok, endOf(events, "call_p").payload.exitCode], [true, 0]);
  });

  const hookLine = (response: unknown, transcript: string) => ({
    v: 0,
    agent: "codex",
    event: "PostToolUse",
    ts: 1793527200300,
    pid: 1,
    ppid: 1,
    cwd: "/work/demo",
    raw: { session_id: FID, cwd: "/work/demo", hook_event_name: "PostToolUse", model: "gpt-5.5", transcript_path: transcript, turn_id: "t1", tool_name: "Bash", tool_use_id: "call_f", tool_input: { command: "shopctl migrate --check" }, tool_response: response },
  });

  it("hook: a Bash response whose header says the command exited nonzero fails", async () => {
    const out = await codex.normalize(hookLine(FAILED, "") as never, testCtx().ctx);
    const e = endOf(out, "call_f");
    assert.deepEqual([e.payload.ok, e.payload.exitCode], [false, 127]);
  });

  it("hook: a plain-text response takes the exit code from the rollout tail", async () => {
    const path = rolloutPath([meta, call("call_f", "shopctl migrate --check", 100), output("call_f", FAILED, 250)]);
    const out = await codex.normalize(hookLine("/bin/bash: line 1: shopctl: command not found\n", path) as never, testCtx().ctx);
    const e = endOf(out, "call_f");
    assert.deepEqual([e.payload.ok, e.payload.exitCode], [false, 127]);
    assert.equal(buildSession(out).stats.toolErrors, 1);
  });

  it("hook: a plain-text response with no exit anywhere stays ok", async () => {
    const out = await codex.normalize(hookLine("fine\n", "") as never, testCtx().ctx);
    assert.equal(endOf(out, "call_f").payload.ok, true);
  });
});

// Codex stamps a rollout line when it writes it, and at times writes a stretch of records at once: a tool
// output that came back 18 s earlier lands a few ms before the usage record of the call it started.
describe("codex model calls with records written late", () => {
  const rid = "01a1a555-b594-7121-9ed2-cd46a64fd2a1";
  const iso = (dt: number) => new Date(T0 + dt).toISOString();
  const rec = (dt: number, type: string, payload: Record<string, unknown>) => ({ timestamp: iso(dt), type, payload });
  /** A record that says it happened at `own` (ms from T0), apart from when its line was written. */
  const made = (own: number) => ({ internal_chat_message_metadata_passthrough: { create_time: (T0 + own) / 1000 } });
  const usage = (dt: number, response: string, output: number) => rec(dt, "token_usage_record", { turn_id: "t1", response_id: response, usage: { input_tokens: 100, output_tokens: output } });
  let env: TmpEnv;
  before(() => {
    env = tmpEnv();
  });
  after(() => env.restore());

  it("a call whose input was written late has no duration, ttft or speed; on-time calls keep theirs", async () => {
    const file = join(env.root, `rollout-2026-11-04T00-00-00-${rid}.jsonl`);
    const rows = [
      rec(0, "session_meta", { id: rid, cwd: "/w", cli_version: "0.167.0" }),
      rec(1, "turn_context", { turn_id: "t1", model: "gpt-5.5" }),
      rec(2, "event_msg", { type: "task_started", turn_id: "t1" }),
      rec(500, "response_item", { type: "reasoning", summary: [] }),
      rec(1_000, "response_item", { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" }),
      usage(1_010, "r1", 50),
      // Written at 20 s, all at once: c1's output (done at 2 s), then the next call's output and usage.
      rec(20_000, "response_item", { type: "function_call_output", call_id: "c1", output: "ok", ...made(2_000) }),
      rec(20_002, "response_item", { type: "reasoning", summary: [] }),
      rec(20_003, "response_item", { type: "function_call", call_id: "c2", name: "shell", arguments: "{}" }),
      usage(20_005, "r2", 300),
      // On time again.
      rec(21_000, "response_item", { type: "function_call_output", call_id: "c2", output: "ok", ...made(20_990) }),
      rec(22_000, "response_item", { type: "reasoning", summary: [] }),
      usage(24_000, "r3", 100),
      // Mail from another agent, written 4 s after it was sent.
      rec(30_000, "response_item", { type: "agent_message", author: "/root/scope", recipient: "/root", content: [{ type: "input_text", text: "done" }], ...made(25_981) }),
      rec(30_010, "response_item", { type: "reasoning", summary: [] }),
      usage(30_060, "r4", 30),
    ];
    writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const events = await convertRollout(testCtx().ctx, file, { mode: "full" });
    const timing = (response: string) => {
      const e = events.find((x) => x.kind === "llm.call" && x.payload.responseId === response)!;
      return [e.ts - T0, e.durationMs, e.payload.ttftMs, e.payload.tokensPerSec];
    };
    assert.deepEqual(timing("r1"), [2, 1_008, 498, 49.6]);
    assert.deepEqual(timing("r2"), [20_005, undefined, undefined, undefined], "not 300 tokens in 5 ms");
    assert.deepEqual(timing("r3"), [21_000, 3_000, 1_000, 33.3]);
    assert.deepEqual(timing("r4"), [30_060, undefined, undefined, undefined], "late mail");
  });

  it("a real rollout written on time keeps every call's timing", async () => {
    const file = join(FIXTURES, "codex", "skill", "sessions", "2026", "11", "08", "rollout-2026-11-08T22-33-01-01a1be94-bd43-7302-aa30-9fe348846093.jsonl");
    const calls = (await convertRollout(testCtx().ctx, file, { mode: "full" })).filter((e) => e.kind === "llm.call");
    assert.equal(calls.length, 3);
    for (const c of calls) assert.ok(c.durationMs! > 0 && c.payload.tokensPerSec !== undefined, `${c.payload.responseId} is timed`);
  });
});

describe("codex compressed rollouts (.jsonl.zst)", () => {
  const ROLL = `rollout-2026-11-01T10-00-00-${SID}.jsonl`;
  const plain = join(FIXTURES, "codex", "home", "sessions", "2026", "11", "01", ROLL);
  let env: TmpEnv;
  let dir: string;
  before(() => {
    env = tmpEnv();
    dir = mkdtempSync(join(tmpdir(), "csh-codex-zst-"));
  });
  after(() => {
    env.restore();
    rmSync(dir, { recursive: true, force: true });
  });

  function home(name: string, files: Record<string, Buffer | string>): string {
    const h = join(dir, name);
    const day = join(h, "sessions", "2026", "11", "01");
    mkdirSync(day, { recursive: true });
    for (const [n, c] of Object.entries(files)) writeFileSync(join(day, n), c);
    return h;
  }
  const strip = (events: AgentEvent[]) => JSON.parse(JSON.stringify(events));

  it("backfill of only the .zst file equals the plain file's events, ids included", async () => {
    const text = readFileSync(plain);
    process.env.CODEX_HOME = home("plain", { [ROLL]: text });
    const a = await collect(codex.backfill!(testCtx().ctx));
    process.env.CODEX_HOME = home("zst", { [`${ROLL}.zst`]: zstdCompressSync(text) });
    const b = await collect(codex.backfill!(testCtx().ctx));
    assert.ok(a.length > 5);
    assert.deepEqual(strip(b), strip(a));
  });

  it("with both files present, backfill gives one session copy", async () => {
    const text = readFileSync(plain);
    process.env.CODEX_HOME = home("both", { [ROLL]: text, [`${ROLL}.zst`]: zstdCompressSync(text) });
    const events = await collect(codex.backfill!(testCtx().ctx));
    const ids = events.map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(events.filter((e) => e.kind === "session.start").length, 1);
  });

  it("a truncated .zst gives the events decoded before the cut and does not throw", async () => {
    const text = Buffer.from(readFileSync(plain, "utf8").repeat(1));
    const lines = text.toString("utf8").split("\n").filter(Boolean);
    // Many frames' worth of data so the cut leaves decodable output behind.
    const big = Buffer.from(lines.join("\n") + "\n" + Array.from({ length: 4000 }, (_, i) => JSON.stringify({ timestamp: "2026-11-01T10:00:00Z", type: "noise", payload: { i, pad: "x".repeat(200) } })).join("\n") + "\n");
    const z = zstdCompressSync(big);
    process.env.CODEX_HOME = home("cut", { [`${ROLL}.zst`]: z.subarray(0, Math.floor(z.length * 0.9)) });
    const events = await collect(codex.backfill!(testCtx().ctx));
    assert.ok(events.some((e) => e.kind === "session.start"), "the head of the file was decoded");
  });

  it("a Stop hook pointing at a plain path where only the .zst exists still emits llm.call", async () => {
    const h = home("hook", { [`${ROLL}.zst`]: zstdCompressSync(readFileSync(plain)) });
    const missing = join(h, "sessions", "2026", "11", "01", ROLL);
    const { ctx } = testCtx();
    const stop = loadSpool("codex/hooks.spool.jsonl").find((l) => JSON.stringify(l).includes('"Stop"') && JSON.stringify(l).includes(SID))!;
    assert.ok(stop);
    const raw = JSON.parse(JSON.stringify(stop));
    const hit = (o: Record<string, unknown>): boolean => {
      for (const k of Object.keys(o)) {
        const v = o[k];
        if (k === "transcript_path" && typeof v === "string") {
          o[k] = missing;
          return true;
        }
        if (v && typeof v === "object" && hit(v as Record<string, unknown>)) return true;
      }
      return false;
    };
    assert.ok(hit(raw), "the Stop line carries a transcript_path");
    const events = await codex.normalize(raw, ctx);
    assert.ok(events.some((e) => e.kind === "llm.call"));
  });

  it("readJsonlTail on a .zst keeps the last whole lines", async () => {
    const { readJsonlTail } = await import("../../src/adapters/_shared/jsonl.ts");
    const f = join(dir, "tail.jsonl.zst");
    writeFileSync(f, zstdCompressSync(Array.from({ length: 100 }, (_, i) => JSON.stringify({ i })).join("\n") + "\n"));
    const tail = (await readJsonlTail(f, 60)) as { i: number }[];
    assert.ok(tail.length > 0 && tail.length < 100);
    assert.equal(tail.at(-1)!.i, 99);
  });
});

describe("codex turns that fail with an error", () => {
  const EID = "01a1dccc-4185-7411-91d5-cbde47611d33";
  const rec = (type: string, payload: Record<string, unknown>, ms = 0) => JSON.stringify({ timestamp: new Date(1793527200000 + ms).toISOString(), type, payload });
  const LIMIT = "You\u2019ve hit your usage limit. Upgrade to Pro or try again at Nov 17th, 2026 4:35 PM.";
  const rollout = (lines: string[]) => {
    const path = join(rolloutDir("codex-err-"), `rollout-2026-11-01T10-00-00-${EID}.jsonl`);
    writeFileSync(path, lines.join("\n") + "\n");
    return path;
  };
  const head = [rec("session_meta", { id: EID, cwd: "/work/demo" }), rec("event_msg", { type: "task_started", turn_id: "t1" }, 10), rec("event_msg", { type: "user_message", message: "hi" }, 20)];

  it("task_complete.error is an error event (source api, rate_limit) as well as turn.end ok:false", async () => {
    const error = { message: LIMIT, codex_error_info: "usage_limit_exceeded" };
    const events = await convertRollout(testCtx().ctx, rollout([...head, rec("event_msg", { type: "task_complete", turn_id: "t1", last_agent_message: null, error, duration_ms: 3000 }, 3000)]), { mode: "full" });
    const errs = events.filter((e) => e.kind === "error");
    assert.equal(errs.length, 1);
    assert.deepEqual([errs[0]!.payload.message, errs[0]!.payload.source, errs[0]!.payload.errorType, errs[0]!.payload.errorClass], [LIMIT, "api", "usage_limit_exceeded", "rate_limit"]);
    assert.equal(events.find((e) => e.kind === "turn.end")!.payload.ok, false);
    assert.ok(buildSession(events).stats.llmErrors, "the session counts it as a failed model call");
  });

  it("a bare string error and an error event_msg of the same failure count once", async () => {
    const lines = [...head, rec("event_msg", { type: "error", message: "stream closed" }, 100), rec("event_msg", { type: "task_complete", turn_id: "t1", error: { message: "stream closed", codex_error_info: { http_connection_failed: { http_status_code: null } } } }, 200)];
    const events = await convertRollout(testCtx().ctx, rollout(lines), { mode: "full" });
    assert.equal(events.filter((e) => e.kind === "error").length, 1);
    const bare = await convertRollout(testCtx().ctx, rollout([...head, rec("event_msg", { type: "task_complete", turn_id: "t1", error: "boom" }, 200)]), { mode: "full" });
    assert.equal(bare.find((e) => e.kind === "error")!.payload.message, "boom");
  });

  it("a clean task_complete has no error event", async () => {
    const events = await convertRollout(testCtx().ctx, rollout([...head, rec("event_msg", { type: "task_complete", turn_id: "t1", error: null }, 200)]), { mode: "full" });
    assert.equal(events.filter((e) => e.kind === "error").length, 0);
  });
});
