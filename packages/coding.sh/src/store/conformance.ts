// Conformance suites any IndexStore/BlobStore backend can run to prove it
// implements the contract (`node --test` style):
//
//   import { runIndexStoreConformance } from "coding.sh/…/store/conformance.ts";
//   runIndexStoreConformance("postgres", async () => PgIndexStore.open(url));
//
// Each test gets a fresh store from `make` and closes it afterwards.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentEvent, Session } from "../schema/index.ts";
import type { BlobStore, EvalTask, HarnessBundle, IndexStore, Label, RunResult, Score, ScoreConfig } from "../core/types.ts";
import { defaultConfig } from "../core/config.ts";
import { gc } from "../core/gc.ts";
import { sha256Hex } from "../core/ids.ts";
import { MEMORY_EVENT_KINDS, memoryEventOf } from "../core/memory-events.ts";
import { pricesFor } from "../core/pricing.ts";
import { createRedactor } from "../core/redact.ts";
import { loadCall } from "../proxy/calls.ts";
import { type CapturedCall, createRecorder, storeWriter } from "../proxy/record.ts";
import { SNIPPET_CLOSE, SNIPPET_OPEN } from "./common.ts";
import { FsBlobStore } from "./fs-blobs.ts";
import { MemoryIndexStore } from "./memory.ts";
import { findSessions } from "../query/run.ts";
import { parseWhere } from "../query/where.ts";
import { computeMetrics } from "../viewer/metrics.ts";

let seq = 0;
const REF = (s: string) => sha256Hex(s);

export function fixtureEvent(over: Partial<AgentEvent> = {}): AgentEvent {
  seq++;
  return {
    id: `evt-${seq}-${Math.random().toString(36).slice(2, 8)}`,
    v: 0,
    sessionId: "s1",
    ts: 1_700_000_000_000 + seq,
    agent: "claude-code",
    kind: "notification",
    payload: {},
    ...over,
  };
}

export function fixtureSession(over: Partial<Session> = {}): Session {
  return {
    id: "s1",
    agent: "claude-code",
    startedAt: 1_700_000_000_000,
    stats: { events: 0, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 },
    flags: [],
    ...over,
  };
}

export function fixtureTask(over: Partial<EvalTask> = {}): EvalTask {
  return {
    id: "t1",
    name: "fix the parser",
    status: "draft",
    start: { repoRoot: "/repo", snapshot: "abc", head: "def" },
    instruction: "Fix it",
    setup: [],
    verifier: { command: "npm test", hiddenFiles: { "test/a.test.ts": REF("hidden") }, timeoutMs: 60_000 },
    tags: [],
    createdAt: 1_700_000_000_000,
    ...over,
  };
}

export function fixtureBundle(over: Partial<HarnessBundle> = {}): HarnessBundle {
  return {
    id: "b1",
    name: "baseline",
    agent: "claude-code",
    flags: [],
    env: {},
    files: { "CLAUDE.md": REF("claude.md") },
    remove: [],
    createdAt: 1_700_000_000_000,
    ...over,
  };
}

export function fixtureRun(over: Partial<RunResult> = {}): RunResult {
  return {
    id: "r1",
    taskId: "t1",
    bundleId: "b1",
    attempt: 1,
    pass: true,
    verifierExit: 0,
    agent: { exitCode: 0, timedOut: false, durationMs: 1000, stdoutTail: "", stderrTail: "" },
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    ...over,
  };
}

export function runIndexStoreConformance(name: string, make: () => Promise<IndexStore>): void {
  const withStore = (fn: (s: IndexStore) => Promise<void>) => async () => {
    const s = await make();
    try {
      await fn(s);
    } finally {
      await s.close();
    }
  };

  describe(`IndexStore conformance: ${name}`, () => {
    it("migrate is idempotent", withStore(async (s) => {
      await s.migrate();
      await s.migrate();
      assert.equal(typeof s.kind, "string");
    }));

    it("putEvents is idempotent on id and reports inserted count", withStore(async (s) => {
      const a = fixtureEvent();
      const b = fixtureEvent();
      assert.deepEqual(await s.putEvents([a, b]), { inserted: 2 });
      assert.deepEqual(await s.putEvents([a, b]), { inserted: 0 });
      assert.deepEqual(await s.putEvents([]), { inserted: 0 });
      const c = fixtureEvent();
      assert.deepEqual(await s.putEvents([a, c, c]), { inserted: 1 });
    }));

    it("putEventsReturningIds, where the store has it, names exactly the events it inserted", withStore(async (s) => {
      if (!s.putEventsReturningIds) return;
      const [a, b, c, d] = [fixtureEvent(), fixtureEvent(), fixtureEvent(), fixtureEvent()];
      const first = await s.putEventsReturningIds([a, b]);
      assert.deepEqual({ inserted: first.inserted, ids: [...first.ids].sort() }, { inserted: 2, ids: [a.id, b.id].sort() });
      assert.deepEqual(await s.putEventsReturningIds([a, b]), { inserted: 0, ids: [] });
      assert.deepEqual(await s.putEventsReturningIds([]), { inserted: 0, ids: [] });
      // A batch that overlaps stored events, with an id repeated in it: only the new ids, each once.
      const half = await s.putEventsReturningIds([b, c, a, d, c]);
      assert.deepEqual({ inserted: half.inserted, ids: [...half.ids].sort() }, { inserted: 2, ids: [c.id, d.id].sort() });
      // The events are stored as putEvents stores them.
      assert.deepEqual(await s.putEvents([a, b, c, d]), { inserted: 0 });
      assert.equal((await s.listEvents(a.sessionId)).length, 4);
    }));

    it("eventKeys, where the store has it, gives the session and kind of the stored ids only", withStore(async (s) => {
      if (!s.eventKeys) return;
      const a = fixtureEvent();
      const b = fixtureEvent({ sessionId: "s2", kind: "user.message" });
      await s.putEvents([a, b]);
      assert.deepEqual(await s.eventKeys([]), []);
      const keys = (await s.eventKeys([b.id, "missing", a.id, b.id])).sort((x, y) => (x.id < y.id ? -1 : 1));
      const want = [a, b].map((e) => ({ id: e.id, sessionId: e.sessionId, kind: e.kind })).sort((x, y) => (x.id < y.id ? -1 : 1));
      assert.deepEqual(keys, want);
    }));

    it("round-trips every event field", withStore(async (s) => {
      const e: AgentEvent = {
        id: "full",
        v: 0,
        sessionId: "s-full",
        turnId: "turn-1",
        parentId: "p-1",
        ts: 1_700_000_000_123,
        durationMs: 42.5,
        traceId: "0123456789abcdef0123456789abcdef",
        spanId: "0123456789abcdef",
        parentSpanId: "fedcba9876543210",
        subagentId: "sub-1",
        agent: "codex",
        agentVersion: "1.2.3",
        model: "gpt-x",
        kind: "tool.end",
        cwd: "/work/repo",
        repo: { root: "/work/repo", head: "abc", snapshot: "def", partial: true, branch: "main" },
        payload: { tool: "Bash", toolUseId: "tu1", ok: false, nested: { a: [1, "two", null] } },
        blobs: [REF("x"), REF("y")],
        usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 3, cacheWriteTokens: 4, costUsd: 0.01 },
        runId: "run-1",
        source: "hook",
      };
      await s.putEvents([e]);
      assert.deepEqual(await s.listEvents("s-full"), [e]);
      const minimal = fixtureEvent({ sessionId: "s-min" });
      await s.putEvents([minimal]);
      assert.deepEqual(await s.listEvents("s-min"), [minimal]);
    }));

    it("listEvents orders by ts and filters by kind, limit, offset", withStore(async (s) => {
      const evs = [
        fixtureEvent({ id: "e3", ts: 3, kind: "tool.start" }),
        fixtureEvent({ id: "e1", ts: 1, kind: "user.message", payload: { text: "hi" } }),
        fixtureEvent({ id: "e2", ts: 2, kind: "tool.end" }),
        fixtureEvent({ id: "other", ts: 0, sessionId: "s2" }),
      ];
      await s.putEvents(evs);
      assert.deepEqual((await s.listEvents("s1")).map((e) => e.id), ["e1", "e2", "e3"]);
      assert.deepEqual((await s.listEvents("s1", { kinds: ["tool.start", "tool.end"] })).map((e) => e.id), ["e2", "e3"]);
      assert.deepEqual((await s.listEvents("s1", { limit: 1, offset: 1 })).map((e) => e.id), ["e2"]);
      assert.deepEqual(await s.listEvents("missing"), []);
    }));

    it("search finds message text with snippets and filters by agent", withStore(async (s) => {
      await s.putEvents([
        fixtureEvent({ id: "u1", kind: "user.message", payload: { text: "Please refactor the tokenizer module" } }),
        fixtureEvent({ id: "a1", kind: "assistant.message", agent: "codex", payload: { text: "I refactored the tokenizer and added tests" } }),
        fixtureEvent({ id: "n1", kind: "notification", payload: { text: "tokenizer" } }),
      ]);
      const hits = await s.search("tokenizer");
      assert.deepEqual(hits.map((h) => h.event.id).sort(), ["a1", "u1"], "only searchable kinds are indexed");
      for (const h of hits) assert.ok(h.snippet.includes(`${SNIPPET_OPEN}tokenizer${SNIPPET_CLOSE}`), h.snippet);
      assert.deepEqual((await s.search("tokenizer", { agent: "codex" })).map((h) => h.event.id), ["a1"]);
      assert.deepEqual((await s.search("tokenizer refact")).map((h) => h.event.id).sort(), ["a1", "u1"], "the last term is a word prefix");
      assert.deepEqual((await s.search("refactor tokeni")).map((h) => h.event.id), ["u1"], "earlier terms are whole words: refactor is not refactored");
      assert.deepEqual(await s.search("refact tokenizer"), []);
      assert.deepEqual(await s.search("nonexistentword"), []);
      await s.putEvents([fixtureEvent({ id: "cafe", kind: "user.message", payload: { text: "Meet at the Café Zürich" } })]);
      assert.deepEqual((await s.search("cafe zurich")).map((h) => h.event.id), ["cafe"], "diacritics are folded");
      assert.deepEqual(await s.search("   "), []);
      assert.deepEqual(await s.search('"); DROP TABLE events; --'), [], "query syntax is escaped");
      assert.equal((await s.search("tokenizer", { limit: 1 })).length, 1);
    }));

    it("search covers tool calls, tool output and subagent launches", withStore(async (s) => {
      await s.putEvents([
        fixtureEvent({ id: "ts", kind: "tool.start", payload: { tool: "Bash", toolUseId: "x1", input: { command: "pgrep -fl vision_connector.py || echo none", description: "Check the connector" } } }),
        fixtureEvent({ id: "te", kind: "tool.end", payload: { tool: "Bash", toolUseId: "x1", ok: true, output: "4242 python vision_connector.py --watch" } }),
        fixtureEvent({ id: "ws", kind: "tool.start", payload: { tool: "WebSearch", toolUseId: "x2", input: { query: "Emil Kowalski design engineering" } } }),
        fixtureEvent({ id: "rd", kind: "tool.start", payload: { tool: "Read", toolUseId: "x3", input: { file_path: "/repo/src/zebra_parser.ts", limit: 40 } } }),
        fixtureEvent({ id: "mcp", kind: "tool.start", payload: { tool: "TaskStop", server: "tasks", toolUseId: "x4", input: { task_id: "wh0a5clc7" } } }),
        fixtureEvent({ id: "obj", kind: "tool.end", payload: { tool: "Grep", toolUseId: "x5", ok: true, output: { matches: [{ line: "quokka found" }] } } }),
        fixtureEvent({ id: "sub", kind: "subagent.start", payload: { subagentId: "a1", type: "general-purpose", description: "Research narwhal pricing", prompt: "Look up narwhal tiers" } }),
        fixtureEvent({ id: "big", kind: "tool.start", payload: { tool: "Write", toolUseId: "x6", input: { file_path: "/big.txt", content: `${"filler ".repeat(1000)} lastwordmarker` } } }),
      ]);
      const ids = async (q: string) => (await s.search(q)).map((h) => h.event.id).sort();
      assert.deepEqual(await ids("vision_connector.py"), ["te", "ts"], "tool input and output; '_' and '.' split words like FTS");
      assert.deepEqual(await ids("pgrep"), ["ts"]);
      assert.deepEqual(await ids("connector"), ["te", "ts"]);
      assert.deepEqual(await ids("kowalski"), ["ws"], "WebSearch query");
      assert.deepEqual(await ids("zebra_parser"), ["rd"], "file path");
      assert.deepEqual(await ids("TaskStop"), ["mcp"], "tool name");
      assert.deepEqual(await ids("wh0a5clc7"), ["mcp"]);
      assert.deepEqual(await ids("quokka"), ["obj"], "structured output is flattened");
      assert.deepEqual(await ids("narwhal"), ["sub"], "subagent description and prompt");
      assert.deepEqual(await ids("big.txt"), ["big"]);
      assert.deepEqual(await ids("lastwordmarker"), [], "tool text is capped");
      const [hit] = await s.search("pgrep");
      assert.ok(hit!.snippet.includes(`${SNIPPET_OPEN}pgrep${SNIPPET_CLOSE}`), hit!.snippet);
    }));

    it("search finds a session by its error text: error events, failed model calls and tool errors", withStore(async (s) => {
      await s.putEvents([
        fixtureEvent({ id: "q1", sessionId: "quiet", kind: "user.message", payload: { text: "Summarize the changelog" } }),
        fixtureEvent({ id: "err", sessionId: "limited", kind: "error", payload: { message: "API Error: 429 Too Many Requests", source: "api", statusCode: 429, errorType: "rate_limit_error", errorClass: "rate_limit", rateLimitType: "seven_day" } }),
        fixtureEvent({ id: "call", sessionId: "overloaded", kind: "llm.call", payload: { ok: false, error: "upstream connect error or disconnect", errorType: "overloaded_error", statusCode: 529 } }),
        fixtureEvent({ id: "ok-call", sessionId: "overloaded", kind: "llm.call", payload: { ok: true, stopReason: "end_turn", errorType: "unused_marker" } }),
        fixtureEvent({ id: "te", sessionId: "failing", kind: "tool.end", payload: { tool: "Bash", toolUseId: "x1", ok: false, error: "permission denied by sandbox policy", output: "exit 1" } }),
        fixtureEvent({ id: "same", sessionId: "failing", kind: "tool.end", payload: { tool: "Read", toolUseId: "x2", ok: false, error: "ENOENT wombat.txt", output: "ENOENT wombat.txt" } }),
      ]);
      const ids = async (q: string) => (await s.search(q)).map((h) => h.event.id).sort();
      const sessions = async (q: string) => [...new Set((await s.search(q)).map((h) => h.event.sessionId))].sort();
      assert.deepEqual(await sessions("rate_limit_error"), ["limited"], "the error event's type");
      assert.deepEqual(await ids("too many requests"), ["err"], "the error event's message");
      assert.deepEqual(await ids("seven_day"), ["err"], "the rate limit type");
      assert.deepEqual(await ids("429"), ["err"], "the status code");
      assert.deepEqual(await sessions("upstream disconnect"), ["overloaded"], "a failed model call");
      assert.deepEqual(await ids("overloaded_error"), ["call"]);
      assert.deepEqual(await ids("unused_marker"), [], "a model call that did not fail has no search text");
      assert.deepEqual(await sessions("sandbox policy"), ["failing"], "a failed tool's error, not only its output");
      assert.deepEqual(await ids("wombat"), ["same"]);
      const [hit] = await s.search("rate_limit_error");
      assert.ok(hit!.snippet.includes(`${SNIPPET_OPEN}rate_limit_error${SNIPPET_CLOSE}`), hit!.snippet);
    }));

    it("search finds the error a subagent or a session ended with, and nothing in an end without one", withStore(async (s) => {
      await s.putEvents([
        fixtureEvent({ id: "sub-fail", sessionId: "parent", kind: "subagent.end", payload: { subagentId: "a1", type: "reviewer", ok: false, error: "quota exhausted for subagent" } }),
        fixtureEvent({ id: "sub-ok", sessionId: "parent", kind: "subagent.end", payload: { subagentId: "a2", type: "planner", ok: true, result: "kangaroo plan" } }),
        fixtureEvent({ id: "end-fail", sessionId: "crashed", kind: "session.end", payload: { reason: "error", error: "agent process segfaulted" } }),
        fixtureEvent({ id: "end-ok", sessionId: "clean", kind: "session.end", payload: { reason: "exit", status: "platypus" } }),
      ]);
      const ids = async (q: string) => (await s.search(q)).map((h) => h.event.id).sort();
      assert.deepEqual(await ids("quota exhausted"), ["sub-fail"], "a failed subagent's error");
      assert.deepEqual(await ids("reviewer"), ["sub-fail"], "with its type");
      assert.deepEqual(await ids("segfaulted"), ["end-fail"], "a session's error");
      assert.deepEqual(await ids("planner"), [], "a subagent that did not fail has no search text");
      assert.deepEqual(await ids("kangaroo"), []);
      assert.deepEqual(await ids("platypus"), [], "a session end without an error has no search text");
      const [hit] = await s.search("segfaulted");
      assert.ok(hit!.snippet.includes(`${SNIPPET_OPEN}segfaulted${SNIPPET_CLOSE}`), hit!.snippet);
    }));

    it("upserts, gets and lists sessions with filters", withStore(async (s) => {
      await s.upsertSession(fixtureSession({ id: "a", startedAt: 1, agent: "codex", repo: { root: "/r1", head: "h" }, flags: ["compaction"] }));
      await s.upsertSession(fixtureSession({ id: "b", startedAt: 2, runId: "run-1", parent: { sessionId: "a", subagentId: "x", type: "explore" } }));
      await s.upsertSession(fixtureSession({ id: "c", startedAt: 3, title: "hello", endedAt: 4, model: "m" }));
      assert.equal(await s.getSession("missing"), undefined);
      const c = await s.getSession("c");
      assert.equal(c?.title, "hello");
      assert.equal(c?.endedAt, 4);
      assert.deepEqual((await s.getSession("b"))?.parent, { sessionId: "a", subagentId: "x", type: "explore" });
      const ids = async (f?: Parameters<IndexStore["listSessions"]>[0]) => (await s.listSessions(f)).map((x) => x.id);
      assert.deepEqual(await ids(), ["c", "b", "a"], "newest first");
      assert.deepEqual(await ids({ agent: "codex" }), ["a"]);
      assert.deepEqual(await ids({ repoRoot: "/r1" }), ["a"]);
      assert.deepEqual(await ids({ runId: "run-1" }), ["b"]);
      assert.deepEqual(await ids({ runId: null }), ["c", "a"]);
      assert.deepEqual(await ids({ flag: "compaction" }), ["a"]);
      assert.deepEqual(await ids({ parentSessionId: "a" }), ["b"]);
      assert.deepEqual(await ids({ parentSessionId: null }), ["c", "a"]);
      if (s.childCounts) {
        const counts = await s.childCounts(["a", "b", "c"]);
        assert.deepEqual([counts.a ?? 0, counts.b ?? 0, counts.c ?? 0], [1, 0, 0]);
        assert.deepEqual(await s.childCounts([]), {});
        assert.equal((await s.childCounts(["a"], { project: "elsewhere" })).a ?? 0, 0, "only children in the project");
      }
      assert.deepEqual(await ids({ since: 2 }), ["c", "b"]);
      assert.deepEqual(await ids({ until: 2 }), ["a"]);
      assert.deepEqual(await ids({ limit: 1, offset: 1 }), ["b"]);
      // Upsert replaces the row, including clearing optional fields.
      await s.upsertSession(fixtureSession({ id: "c", startedAt: 3, flags: ["no-verification"] }));
      const c2 = await s.getSession("c");
      assert.equal(c2?.title, undefined);
      assert.deepEqual(c2?.flags, ["no-verification"]);
      const full = fixtureSession({
        id: "full",
        agentVersion: "1",
        cwd: "/x",
        endSnapshot: "snap",
        traceIds: ["0123456789abcdef0123456789abcdef"],
        stats: { events: 5, turns: 1, toolCalls: 2, toolErrors: 1, filesChanged: 1, testsPassed: 3, testsFailed: 0, usage: { inputTokens: 5 }, latency: { wallMs: 10, llmCalls: 1 } },
      });
      await s.upsertSession(full);
      assert.deepEqual(await s.getSession("full"), full);
    }));

    it("keeps a session's host app, and --agent matches the agent that ran or the host that drove it", withStore(async (s) => {
      await s.upsertSession(fixtureSession({ id: "h-claude", startedAt: 1, agent: "claude-code", host: "t3code", provider: "claude-code" }));
      await s.upsertSession(fixtureSession({ id: "h-codex", startedAt: 2, agent: "codex", host: "t3code", provider: "codex" }));
      await s.upsertSession(fixtureSession({ id: "h-bare", startedAt: 3, agent: "t3code" }));
      await s.upsertSession(fixtureSession({ id: "h-direct", startedAt: 4, agent: "claude-code" }));
      const hosted = await s.getSession("h-claude");
      assert.equal(hosted?.host, "t3code");
      assert.equal(hosted?.provider, "claude-code");
      assert.equal((hosted?.stats as Record<string, unknown>).host, undefined, "host is not a stat");
      assert.equal((await s.getSession("h-direct"))?.host, undefined);
      const ids = async (agent: string) => (await s.listSessions({ agent })).map((x) => x.id);
      assert.deepEqual(await ids("t3code"), ["h-bare", "h-codex", "h-claude"]);
      assert.deepEqual(await ids("claude-code"), ["h-direct", "h-claude"]);
      assert.deepEqual(await ids("codex"), ["h-codex"]);
      const where = async (q: string) => (await findSessions(s, parseWhere(q))).sessions.map((x) => x.id).sort();
      assert.deepEqual(await where("agent:t3code"), ["h-bare", "h-claude", "h-codex"]);
      assert.deepEqual(await where("agent:claude-code"), ["h-claude", "h-direct"]);
      assert.deepEqual(await where("-agent:t3code"), ["h-direct"]);
    }));

    it("cursors default to 0 and persist", withStore(async (s) => {
      assert.equal(await s.getCursor("codex/a.jsonl"), 0);
      await s.setCursor("codex/a.jsonl", 123);
      await s.setCursor("codex/a.jsonl", 456);
      assert.equal(await s.getCursor("codex/a.jsonl"), 456);
      assert.equal(await s.getCursor("sink:otel:codex/a.jsonl"), 0);
    }));

    it("stores tasks, bundles, runs and labels", withStore(async (s) => {
      await s.putTask(fixtureTask({ id: "t1", tags: ["parser"], createdAt: 1 }));
      await s.putTask(fixtureTask({ id: "t2", status: "validated", createdAt: 2 }));
      assert.equal((await s.getTask("t1"))?.name, "fix the parser");
      assert.equal(await s.getTask("nope"), undefined);
      assert.deepEqual((await s.listTasks()).map((t) => t.id), ["t2", "t1"]);
      assert.deepEqual((await s.listTasks({ status: "validated" })).map((t) => t.id), ["t2"]);
      assert.deepEqual((await s.listTasks({ tag: "parser" })).map((t) => t.id), ["t1"]);
      await s.putTask(fixtureTask({ id: "t1", status: "archived", createdAt: 1 }));
      assert.equal((await s.getTask("t1"))?.status, "archived");

      await s.putBundle(fixtureBundle({ id: "b1", name: "baseline", createdAt: 1 }));
      await s.putBundle(fixtureBundle({ id: "b2", name: "baseline", createdAt: 2 }));
      assert.equal((await s.getBundle("b1"))?.id, "b1");
      assert.equal((await s.getBundle("baseline"))?.id, "b2", "by name → newest");
      assert.equal(await s.getBundle("none"), undefined);
      assert.deepEqual((await s.listBundles()).map((b) => b.id), ["b2", "b1"]);

      await s.putRun(fixtureRun({ id: "r1", taskId: "t1", bundleId: "b1", experimentId: "x1", startedAt: 1 }));
      await s.putRun(fixtureRun({ id: "r2", taskId: "t2", bundleId: "b2", startedAt: 2, pass: false }));
      assert.deepEqual((await s.listRuns()).map((r) => r.id), ["r1", "r2"]);
      assert.deepEqual((await s.listRuns({ taskId: "t2" })).map((r) => r.id), ["r2"]);
      assert.deepEqual((await s.listRuns({ bundleId: "b1" })).map((r) => r.id), ["r1"]);
      assert.deepEqual((await s.listRuns({ experimentId: "x1" })).map((r) => r.id), ["r1"]);
      assert.equal((await s.listRuns({ taskId: "t2" }))[0]?.pass, false);
      // The agent release a run started on (AD-13) round-trips; older runs have none.
      assert.equal((await s.listRuns({ experimentId: "x1" }))[0]?.agentVersion, undefined);
      await s.putRun(fixtureRun({ id: "r1", taskId: "t1", bundleId: "b1", experimentId: "x1", startedAt: 1, agentVersion: "2.1.319" }));
      assert.equal((await s.listRuns({ experimentId: "x1" }))[0]?.agentVersion, "2.1.319");

      const label: Label = { id: "l1", sessionId: "s1", criterion: "outcome", value: "pass", note: "ok", by: "me", ts: 1 };
      await s.putLabel(label);
      await s.putLabel({ id: "l2", sessionId: "s2", criterion: "judge:x", value: "fail", by: "me", ts: 2 });
      assert.deepEqual(await s.listLabels({ sessionId: "s1" }), [label]);
      assert.deepEqual((await s.listLabels({ criterion: "judge:x" })).map((l) => l.id), ["l2"]);
      assert.equal((await s.listLabels()).length, 2);
    }));

    it("optional scores round-trip every type, filter, upsert, and keep labels as human scores", withStore(async (s) => {
      if (!s.putScore || !s.listScores || !s.putScoreConfig || !s.listScoreConfigs) return;
      const num: Score = { id: "sc1", target: "session", targetId: "s1", sessionId: "s1", name: "helpfulness", dataType: "numeric", value: 3.5, source: "judge", configId: "helpfulness", judgeVersion: "j@2", calibrated: true, comment: "ok", by: "judge", ts: 10 };
      const bool: Score = { id: "sc2", target: "event", targetId: "e1", sessionId: "s1", name: "correct", dataType: "boolean", value: false, source: "code", by: "ci", ts: 20 };
      const cat: Score = { id: "sc3", target: "case", targetId: "c1", name: "tone", dataType: "categorical", value: "neutral", source: "api", by: "me", ts: 30 };
      const text: Score = { id: "sc4", target: "run", targetId: "r1", name: "why", dataType: "text", value: "", source: "monitor", calibrated: false, by: "mon", ts: 30 };
      for (const x of [num, bool, cat, text]) await s.putScore(x);
      assert.deepEqual(await s.listScores(), [text, cat, bool, num], "newest first, then id descending");
      assert.deepEqual(await s.listScores({ id: "sc2" }), [bool]);
      assert.deepEqual(await s.listScores({ sessionId: "s1" }), [bool, num]);
      assert.deepEqual((await s.listScores({ target: "case" })).map((x) => x.id), ["sc3"]);
      assert.deepEqual((await s.listScores({ target: "event", targetId: "e1" })).map((x) => x.id), ["sc2"]);
      assert.deepEqual((await s.listScores({ name: "helpfulness", source: "judge" })).map((x) => x.id), ["sc1"]);
      assert.deepEqual((await s.listScores({ since: 20, until: 30 })).map((x) => x.id), ["sc2"]);
      assert.deepEqual((await s.listScores({ limit: 2 })).map((x) => x.id), ["sc4", "sc3"]);
      const moved: Score = { ...num, value: -0.25, ts: 40 };
      delete moved.comment;
      delete moved.calibrated;
      await s.putScore(moved);
      assert.deepEqual(await s.listScores({ id: "sc1" }), [moved], "upsert by id replaces every field");
      assert.equal((await s.listScores()).length, 4);
      if (s.scoreNames) {
        await s.putScore({ ...bool, id: "sc5", targetId: "e2", ts: 21 });
        assert.deepEqual(
          await s.scoreNames(),
          [
            { name: "correct", source: "code", count: 2 },
            { name: "helpfulness", source: "judge", count: 1 },
            { name: "tone", source: "api", count: 1 },
            { name: "why", source: "monitor", count: 1 },
          ],
          "each name and source once, the most scores first, then by name",
        );
        await s.deleteScores?.({ id: "sc5" });
      }
      // Scores are not labels unless a person gave a pass/fail/skip on a session or case.
      assert.deepEqual(await s.listLabels(), []);

      // Labels: stored as human scores and read back unchanged.
      const pass: Label = { id: "lab-pass", sessionId: "s1", criterion: "outcome", value: "pass", note: "", by: "me", ts: 50 };
      const skip: Label = { id: "lab-skip", sessionId: "s2", criterion: "outcome", value: "skip", by: "me", ts: 51 };
      const onCase: Label = { id: "lab-case", sessionId: "s3", caseId: "case-7", criterion: "judge:x", value: "fail", note: "wrong file", by: "you", ts: 52 };
      for (const l of [pass, skip, onCase]) await s.putLabel(l);
      assert.deepEqual(await s.listLabels(), [pass, skip, onCase]);
      assert.deepEqual(await s.listLabels({ sessionId: "s3" }), [onCase]);
      assert.deepEqual(await s.listLabels({ criterion: "outcome" }), [pass, skip]);
      const [asScore] = await s.listScores({ id: "lab-pass" });
      assert.deepEqual(asScore, { id: "lab-pass", target: "session", targetId: "s1", sessionId: "s1", name: "outcome", dataType: "boolean", value: true, source: "human", comment: "", by: "me", ts: 50 });
      assert.deepEqual((await s.listScores({ id: "lab-case" }))[0], { id: "lab-case", target: "case", targetId: "case-7", sessionId: "s3", name: "judge:x", dataType: "boolean", value: false, source: "human", comment: "wrong file", by: "you", ts: 52 });
      // A person's boolean score is a label; a judge's is not.
      await s.putScore({ id: "human-bool", target: "session", targetId: "s4", sessionId: "s4", name: "outcome", dataType: "boolean", value: false, source: "human", by: "me", ts: 60 });
      await s.putScore({ id: "judge-bool", target: "session", targetId: "s4", sessionId: "s4", name: "outcome", dataType: "boolean", value: true, source: "judge", by: "j", ts: 61 });
      assert.deepEqual(await s.listLabels({ sessionId: "s4" }), [{ id: "human-bool", sessionId: "s4", criterion: "outcome", value: "fail", by: "me", ts: 60 }]);

      const c1: ScoreConfig = { id: "helpfulness", name: "helpfulness", dataType: "numeric", min: 0, max: 5, description: "How much it helped", ts: 1 };
      const c2: ScoreConfig = { id: "tone-v1", name: "tone", dataType: "categorical", categories: ["positive", "neutral", "negative"], ts: 2 };
      await s.putScoreConfig(c2);
      await s.putScoreConfig(c1);
      assert.deepEqual(await s.listScoreConfigs(), [c1, c2], "sorted by name");
      const c1b: ScoreConfig = { ...c1, max: 10, ts: 3 };
      await s.putScoreConfig(c1b);
      assert.deepEqual(await s.listScoreConfigs(), [c1b, c2]);

      if (!s.deleteBefore) return;
      await s.upsertSession(fixtureSession({ id: "s1", startedAt: 10, endedAt: 20 }));
      await s.upsertSession(fixtureSession({ id: "s2", startedAt: 500 }));
      await s.deleteBefore(100);
      assert.deepEqual(await s.listScores({ sessionId: "s1" }), [], "retention deletes a session's scores");
      assert.deepEqual((await s.listLabels()).map((l) => l.id), ["lab-skip", "lab-case", "human-bool"]);
      assert.ok((await s.listScores({ id: "sc3" })).length, "scores without a session stay");
    }));

    it("optional kv round-trips and deletes", withStore(async (s) => {
      if (!s.kvGet || !s.kvSet) return;
      assert.equal(await s.kvGet("otel:trace:abc"), undefined);
      await s.kvSet("otel:trace:abc", "sess-1");
      await s.kvSet("otel:trace:abc", "sess-2");
      assert.equal(await s.kvGet("otel:trace:abc"), "sess-2");
      await s.kvSet("otel:trace:abc", undefined);
      assert.equal(await s.kvGet("otel:trace:abc"), undefined);
    }));

    it("optional transaction commits everything on resolve and nothing on throw", withStore(async (s) => {
      if (!s.transaction) return;
      const kept = fixtureEvent({ sessionId: "tx-ok" });
      const out = await s.transaction(async () => {
        await s.putEvents([kept]);
        await s.upsertSession(fixtureSession({ id: "tx-ok" }));
        await s.setCursor("claude-code/tx.jsonl", 10);
        // Reads inside see the transaction's own writes.
        assert.equal((await s.listEvents("tx-ok")).length, 1);
        return "done";
      });
      assert.equal(out, "done");
      const lost = fixtureEvent({ sessionId: "tx-bad" });
      await assert.rejects(
        s.transaction(async () => {
          await s.putEvents([lost]);
          await s.upsertSession(fixtureSession({ id: "tx-bad" }));
          await s.setCursor("claude-code/tx.jsonl", 20);
          // A nested transaction joins the outer one and is undone with it.
          await s.transaction!(async () => s.setCursor("claude-code/nested.jsonl", 5));
          throw new Error("crash");
        }),
        /crash/,
      );
      assert.equal((await s.listEvents("tx-ok")).length, 1);
      assert.ok(await s.getSession("tx-ok"));
      assert.equal(await s.getCursor("claude-code/tx.jsonl"), 10);
      assert.equal((await s.listEvents("tx-bad")).length, 0);
      assert.equal(await s.getSession("tx-bad"), undefined);
      assert.equal(await s.getCursor("claude-code/nested.jsonl"), 0);
      // The store is usable afterwards (no transaction left open).
      assert.deepEqual(await s.putEvents([lost]), { inserted: 1 });
    }));

    it("session parseVersion round-trips and survives an upsert that leaves it unset", withStore(async (s) => {
      const base: Session = { id: "pv", agent: "codex", startedAt: 1, stats: { events: 0, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 }, flags: [] };
      await s.upsertSession(base);
      assert.equal((await s.getSession("pv"))?.parseVersion, undefined);
      await s.upsertSession({ ...base, parseVersion: 2 });
      await s.upsertSession({ ...base, title: "later" });
      assert.equal((await s.getSession("pv"))?.parseVersion, 2);
      assert.equal((await s.getSession("pv"))?.title, "later");
    }));

    it("optional replaceSessionEvents swaps one session's rows atomically", withStore(async (s) => {
      if (!s.replaceSessionEvents) return;
      const a1 = fixtureEvent({ sessionId: "ra", kind: "user.message", payload: { text: "zebra crossing" } });
      const a2 = fixtureEvent({ sessionId: "ra" });
      const b1 = fixtureEvent({ sessionId: "rb" });
      await s.putEvents([a1, a2, b1]);
      const a3 = fixtureEvent({ sessionId: "ra", kind: "user.message", payload: { text: "giraffe" } });
      const r = await s.replaceSessionEvents("ra", [a1.id, b1.id, "missing"], [a3]);
      assert.deepEqual(r, { removed: 1, inserted: 1 });
      assert.deepEqual((await s.listEvents("ra")).map((e) => e.id).sort(), [a2.id, a3.id].sort());
      assert.deepEqual((await s.listEvents("rb")).map((e) => e.id), [b1.id], "another session's id is ignored");
      assert.deepEqual(await s.search("zebra"), []);
      assert.deepEqual((await s.search("giraffe")).map((h) => h.event.id), [a3.id]);
    }));

    it("optional fillCallTiming gives an untimed llm.call the timing of a copy, and leaves timed rows alone", withStore(async (s) => {
      if (!s.fillCallTiming) return;
      const untimed = fixtureEvent({ sessionId: "ct", kind: "llm.call", ts: 5000, payload: { ok: true, messageId: "m1" } });
      const timed = fixtureEvent({ sessionId: "ct", kind: "llm.call", ts: 1000, durationMs: 900, payload: { ok: true, messageId: "m2", ttftMs: 100, tokensPerSec: 50 } });
      await s.putEvents([untimed, timed]);
      const copy = (e: AgentEvent, more: Partial<AgentEvent>) => ({ ...e, ...more, payload: { ...e.payload, ...more.payload } });
      const changed = await s.fillCallTiming([
        copy(untimed, { ts: 2000, durationMs: 4000, payload: { ttftMs: 3000, tokensPerSec: 20 } }),
        copy(timed, { ts: 1, durationMs: 1, payload: { ttftMs: 0, tokensPerSec: 9999 } }),
        copy(untimed, { id: "not-stored", durationMs: 1 }),
      ]);
      assert.deepEqual(changed, ["ct"]);
      const byMsg = new Map((await s.listEvents("ct")).map((e) => [e.payload.messageId, e]));
      const got = (m: string) => [byMsg.get(m)!.ts, byMsg.get(m)!.durationMs, byMsg.get(m)!.payload.ttftMs, byMsg.get(m)!.payload.tokensPerSec, byMsg.get(m)!.payload.ok];
      assert.deepEqual(got("m1"), [2000, 4000, 3000, 20, true]);
      assert.deepEqual(got("m2"), [1000, 900, 100, 50, true], "a row that has timing keeps it");
      assert.deepEqual(await s.fillCallTiming([copy(untimed, { durationMs: undefined })]), [], "a copy without timing changes nothing");
    }));

    it("optional setEventCosts sets an estimated cost in place: price tags replaced, the rest of the event kept", withStore(async (s) => {
      if (!s.setEventCosts) return;
      const call = fixtureEvent({
        sessionId: "pc",
        kind: "llm.call",
        model: "claude-sonnet-4-5",
        durationMs: 1200,
        usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 200 },
        payload: { ok: false, error: "pangolin upstream overloaded", messageId: "m1", nested: { a: [1, "two", null] }, costEstimated: false, pricedAs: "stale-model", priceTier: "batch", costByTokenType: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 } },
      });
      const msg = fixtureEvent({ sessionId: "pc", kind: "user.message", payload: { text: "reprice the pangolin ledger" } });
      const reported = fixtureEvent({ sessionId: "pc", kind: "llm.call", usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.25 }, payload: { ok: true } });
      await s.putEvents([call, msg, reported]);
      const { pricedAs: _was, priceTier: _tier, costByTokenType: _parts, costEstimated: _est, ...rest } = call.payload;
      const parts = { input: 0.003, output: 0.00075, cacheRead: 0.00006, cacheWrite: 0 };
      const stored = async () => new Map((await s.listEvents("pc")).map((e) => [e.id, e]));

      const found = await s.setEventCosts([
        { id: call.id, costUsd: 0.00381, pricedAs: "claude-sonnet-4-5", priceTier: "priority", costByTokenType: parts },
        { id: "not-stored", costUsd: 1 },
        { id: msg.id, costUsd: 0.5 },
      ]);
      assert.equal(found, 2, "counts the events found; an unknown id is skipped");
      let got = await stored();
      assert.deepEqual(got.get(call.id), { ...call, usage: { ...call.usage, costUsd: 0.00381 }, payload: { ...rest, costEstimated: true, pricedAs: "claude-sonnet-4-5", priceTier: "priority", costByTokenType: parts } });
      assert.deepEqual(got.get(msg.id), { ...msg, usage: { costUsd: 0.5 }, payload: { text: "reprice the pangolin ledger", costEstimated: true } }, "an event without usage gets one");
      assert.deepEqual(got.get(reported.id), reported, "an event not named stays as it was");
      assert.deepEqual((await s.search("pangolin")).map((h) => h.event.id).sort(), [call.id, msg.id].sort(), "search text stays");
      assert.equal((await s.search("ledger")).map((h) => h.event.payload.text)[0], "reprice the pangolin ledger");

      assert.equal(await s.setEventCosts([{ id: call.id, costUsd: 0.004 }]), 1);
      got = await stored();
      assert.deepEqual(got.get(call.id), { ...call, usage: { ...call.usage, costUsd: 0.004 }, payload: { ...rest, costEstimated: true } }, "a cost without price tags removes the old ones");

      // An estimate that no price makes any more is removed: the event is left with no cost and no price tags.
      assert.equal(await s.setEventCosts([{ id: call.id, costUsd: 0.004, priceTier: "batch", costByTokenType: parts }]), 1);
      assert.equal(await s.setEventCosts([{ id: call.id, clear: true }, { id: msg.id, clear: true }, { id: "not-stored", clear: true }]), 2, "a clear counts the events found");
      got = await stored();
      assert.deepEqual(got.get(call.id), { ...call, payload: rest }, "a clear removes the cost, costEstimated and every price tag");
      assert.equal(got.get(msg.id)!.usage?.costUsd, undefined, "an event whose usage was only the estimate has no cost");
      assert.deepEqual(got.get(msg.id)!.payload, { text: "reprice the pangolin ledger" });
      assert.deepEqual(got.get(reported.id), reported, "a reported cost not named stays");
      assert.deepEqual((await s.search("pangolin")).map((h) => h.event.id).sort(), [call.id, msg.id].sort(), "search text stays after a clear");
      assert.equal(await s.setEventCosts([]), 0);
      assert.equal(await s.setEventCosts([{ id: "not-stored", costUsd: 1 }]), 0);
    }));

    it("optional session folds: events since a seq or a time, and a fold dropped when stored events change in place", withStore(async (s) => {
      if (!s.listEventsSince || !s.getSessionFold || !s.putSessionFold) return;
      const a1 = fixtureEvent({ sessionId: "fa", ts: 1000 });
      const a2 = fixtureEvent({ sessionId: "fa", ts: 2000 });
      await s.putEvents([a1, a2, fixtureEvent({ sessionId: "fb", ts: 1500 })]);
      const all = await s.listEventsSince("fa", { seq: 0, ts: -Infinity });
      assert.deepEqual(all.events.map((e) => e.id), [a1.id, a2.id]);
      const a0 = fixtureEvent({ sessionId: "fa", ts: 500 });
      await s.putEvents([a0]);
      const since = await s.listEventsSince("fa", { seq: all.seq, ts: 1500 });
      assert.deepEqual(since.events.map((e) => e.id), [a0.id, a2.id], "stored after the seq, or stamped after the time; in time order");
      assert.ok(since.seq > all.seq);
      assert.deepEqual((await s.listEventsSince("fa", { seq: since.seq, ts: 3000 })).events, []);

      const fold = new Uint8Array([1, 2, 3]);
      const put = async () => {
        await s.putSessionFold!("fa", fold);
        assert.deepEqual(await s.getSessionFold!("fa"), fold);
      };
      await put();
      await s.putSessionFold("fa", undefined);
      assert.equal(await s.getSessionFold("fa"), undefined);
      await put();
      await s.putSessionFold("fb", fold);
      if (s.replaceSessionEvents) {
        await s.replaceSessionEvents("fa", [a0.id], []);
        assert.equal(await s.getSessionFold("fa"), undefined, "re-parse drops the fold");
        assert.deepEqual(await s.getSessionFold("fb"), fold, "another session's fold stays");
        await put();
      }
      if (s.setEventCosts) {
        await s.setEventCosts([{ id: a1.id, costUsd: 0.5 }]);
        assert.equal(await s.getSessionFold("fa"), undefined, "repricing drops the fold");
        await put();
      }
      if (s.fillCallTiming) {
        const call = fixtureEvent({ sessionId: "fa", kind: "llm.call", ts: 1200, payload: { ok: true } });
        await s.putEvents([call]);
        await put();
        await s.fillCallTiming([{ ...call, durationMs: 300 }]);
        assert.equal(await s.getSessionFold("fa"), undefined, "filling a call's timing drops the fold");
        await put();
      }
      if (s.deleteBefore) {
        await s.upsertSession({ id: "fa", agent: "claude-code", startedAt: 1000, stats: { events: 2, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 }, flags: [] });
        await s.deleteBefore(Date.now() + 1e12);
        assert.equal(await s.getSessionFold("fa"), undefined, "retention drops the fold");
      }
    }));

    it("optional memoryEvents: the harness audit's narrow read is memoryEventOf over listEvents", withStore(async (s) => {
      if (!s.memoryEvents) return;
      const tool = (sessionId: string, ts: number, name: string, input: unknown, more: Record<string, unknown> = {}) => fixtureEvent({ sessionId, ts, kind: "tool.start", payload: { tool: name, input, callId: `c${ts}`, ...more } });
      await s.putEvents([
        tool("ma", 3000, "Read", { file_path: "/repo/CLAUDE.md", limit: 20 }),
        tool("ma", 1000, "Edit", { file_path: "/repo/AGENTS.md", old_string: "a", new_string: "b" }, { wrapper: true }),
        tool("ma", 2000, "Bash", { command: "cat .claude/rules/tests.md", description: null }),
        tool("ma", 2000, "shell", "tee notes.md"),
        tool("ma", 2500, "SKILL", { skill: "pdf" }),
        tool("ma", 2600, "Bash", { command: "ls" }),
        fixtureEvent({ sessionId: "ma", ts: 2700, kind: "tool.end", payload: { tool: "Read", output: "CLAUDE.md" } }),
        fixtureEvent({ sessionId: "ma", ts: 2800, kind: "file.change", payload: { path: "a.txt", movedTo: "GEMINI.md", op: "rename" } }),
        fixtureEvent({ sessionId: "ma", ts: 2900, kind: "file.change", payload: { path: "src/a.ts" } }),
        fixtureEvent({ sessionId: "ma", ts: 500, kind: "notification", payload: { kind: "harness.loaded", loadedBy: "nested_memory", paths: ["/repo/pkg/CLAUDE.md"], hook: "InstructionsLoaded" } }),
        fixtureEvent({ sessionId: "ma", ts: 600, kind: "notification", payload: { kind: "permission", message: "harness.loaded CLAUDE.md" } }),
        tool("mb", 1500, "Read", { path: "/repo/GEMINI.md" }),
        tool("mc", 1600, "Read", { path: "/repo/CLAUDE.md" }),
      ]);
      const expected = async (id: string) => (await s.listEvents(id, { kinds: MEMORY_EVENT_KINDS })).flatMap((e) => memoryEventOf(e) ?? []);
      const got = await s.memoryEvents(["ma", "mb", "none"]);
      assert.deepEqual(got.filter((e) => e.sessionId === "ma"), await expected("ma"), "a session's rows, in listEvents order");
      assert.deepEqual(got.filter((e) => e.sessionId === "mb"), await expected("mb"));
      assert.equal(got.length, 8, "only the sessions asked for, and only events that can name a memory file");
      assert.deepEqual(got.find((e) => e.ts === 1000)?.payload, { tool: "Edit", wrapper: true, input: { file_path: "/repo/AGENTS.md" } }, "only the fields the audit reads");
      assert.deepEqual(await s.memoryEvents([]), []);
    }));

    it("optional sessionsWithoutRow lists sessions with events and no row, by id, with their least agent", withStore(async (s) => {
      if (!s.sessionsWithoutRow) return;
      assert.deepEqual(await s.sessionsWithoutRow(), []);
      await s.putEvents([
        fixtureEvent({ sessionId: "nr-b", agent: "codex" }),
        fixtureEvent({ sessionId: "nr-a", agent: "codex" }),
        fixtureEvent({ sessionId: "nr-a", agent: "claude-code" }),
        fixtureEvent({ sessionId: "nr-c" }),
      ]);
      await s.upsertSession({ id: "nr-c", agent: "claude-code", startedAt: 1000, stats: { events: 1, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 }, flags: [] });
      assert.deepEqual(await s.sessionsWithoutRow(), [
        { sessionId: "nr-a", agent: "claude-code" },
        { sessionId: "nr-b", agent: "codex" },
      ]);
    }));

    it("optional datasets are immutable per version with a latest pointer", withStore(async (s) => {
      if (!s.putDataset || !s.getDataset || !s.listDatasets) return;
      const v1 = { id: "qa", name: "QA", version: "v1", cases: [{ id: "c1", input: "a" }] };
      const v2 = { id: "qa", name: "QA", version: "v2", cases: [{ id: "c1", input: "a" }, { id: "c2", input: "b", expected: 2 }] };
      assert.deepEqual(await s.putDataset(v1, { now: 1, note: "first" }), { version: "v1", created: true });
      assert.deepEqual(await s.putDataset(v1, { now: 5 }), { version: "v1", created: false });
      assert.deepEqual(await s.putDataset(v2, { now: 2 }), { version: "v2", created: true });
      assert.equal((await s.getDataset("qa"))?.version, "v2");
      assert.equal((await s.getDataset("qa", "latest"))?.cases.length, 2);
      assert.deepEqual((await s.getDataset("qa", "v1"))?.cases, v1.cases);
      assert.equal((await s.getDataset("qa", "v1"))?.createdAt, 1, "re-put keeps the first createdAt");
      assert.equal(await s.getDataset("qa", "nope"), undefined);
      assert.equal(await s.getDataset("missing"), undefined);
      assert.deepEqual(await s.listDatasets(), [{ id: "qa", name: "QA", latest: "v2", versions: 2, cases: 2 }]);
      if (s.listDatasetVersions) {
        assert.deepEqual(await s.listDatasetVersions("qa"), [
          { version: "v1", cases: 1, createdAt: 1, note: "first" },
          { version: "v2", cases: 2, createdAt: 2 },
        ]);
      }
      // Re-putting an old version moves latest back to it.
      await s.putDataset(v1);
      assert.equal((await s.getDataset("qa"))?.version, "v1");
    }));

    it("putDataset with a parent writes only over the version it read", withStore(async (s) => {
      // dataset add reads, merges and writes with the version it read; a lost race must refuse, not overwrite.
      if (!s.putDataset || !s.getDataset) return;
      const v1 = { id: "race", name: "race", version: "v1", cases: [{ id: "c1", input: "a" }] };
      const v2 = { id: "race", name: "race", version: "v2", cases: [{ id: "c1", input: "a" }, { id: "c2", input: "b" }] };
      const conflict = (e: unknown) => e instanceof Error && e.name === "DatasetConflict" && (e as { reason?: string }).reason === "dataset_conflict";
      assert.deepEqual(await s.putDataset(v1, { parent: null }), { version: "v1", created: true });
      await assert.rejects(s.putDataset(v2, { parent: null }), conflict, "a dataset exists: parent null conflicts");
      await assert.rejects(s.putDataset(v2, { parent: "v0" }), conflict);
      assert.equal((await s.getDataset("race"))?.version, "v1", "a refused write leaves latest alone");
      assert.equal(await s.getDataset("race", "v2"), undefined, "a refused write stores no version");
      assert.deepEqual(await s.putDataset(v2, { parent: "v1" }), { version: "v2", created: true });
      assert.equal((await s.getDataset("race"))?.version, "v2");
    }));

    it("metrics with event keys, error text, globs and bare words match the in-memory scan", withStore(async (s) => {
      // Stats and /api/metrics: a store with a --where compiler (querySessions) or metricRows answers every key.
      if (!s.querySessions && !s.metricRows) return;
      const t = 1_700_000_000_000;
      const memory = new MemoryIndexStore();
      const sess = (id: string, n: number, over: Partial<Session> = {}) => fixtureSession({ id, startedAt: t + n * 60_000, stats: { events: 2, turns: 1, toolCalls: n, toolErrors: 0, filesChanged: 0, usage: { inputTokens: 10 * n, costUsd: n / 100 } }, ...over });
      const sessions = [sess("mx-1", 1, { cwd: "/a b/c" }), sess("mx-2", 2, { cwd: "/a b/*" }), sess("mx-3", 3, { parent: { sessionId: "mx-1", type: "Explore" } }), sess("mx-4", 4)];
      const events = [
        fixtureEvent({ sessionId: "mx-1", kind: "tool.end", durationMs: 45_000, payload: { tool: "Bash", ok: false, error: "permission denied" } }),
        fixtureEvent({ sessionId: "mx-1", kind: "user.message", payload: { text: "deploy the docs" } }),
        fixtureEvent({ sessionId: "mx-2", kind: "error", payload: { message: "Rate limit hit (429)" } }),
        fixtureEvent({ sessionId: "mx-3", kind: "tool.end", payload: { tool: "Read", ok: true } }),
        fixtureEvent({ sessionId: "mx-2", kind: "file.change", cwd: "c:\\w", payload: { path: "src\\a.ts", op: "modify" } }),
        fixtureEvent({ sessionId: "mx-4", kind: "tool.start", cwd: "/w", payload: { tool: "Read", toolUseId: "r1", input: { file_path: "notes.md" } } }),
      ];
      for (const st of [s, memory]) {
        await st.putEvents(events);
        for (const x of sessions) await st.upsertSession(x);
      }
      const spec = { since: t, until: t + 86_400_000, bucket: "day" as const };
      for (const q of ["tool:Bash", "-tool:Bash", "kind:error", "ok:false", "error:denied", "error:rate", "event.duration>30s", "deploy", 'dir:"/a b/*"', 'dir:"/a b/\\*"', "file:a.ts", "-file:src/a.ts", "file:C:/w/*", "file.read:*.MD"]) {
        for (const filter of [{}, { parentSessionId: null }]) {
          const where = parseWhere(q);
          const got = await computeMetrics(s, { ...spec, where, filter });
          assert.deepEqual(got, await computeMetrics(memory, { ...spec, where, filter }), `${q} ${JSON.stringify(filter)}`);
        }
      }
      const ids = async (q: string) => (await findSessions(s, parseWhere(q))).sessions.map((x) => x.id).sort();
      assert.deepEqual(await ids("error:rate"), ["mx-2"], "error: matches an error event's message");
      assert.deepEqual(await ids('dir:"/a b/*"'), ["mx-1", "mx-2"], "a quoted * is a wildcard");
      assert.deepEqual(await ids('dir:"/a b/\\*"'), ["mx-2"], "\\* is a literal star");
      assert.deepEqual(await ids("file:C:\\w\\src\\a.ts"), ["mx-2"], "file: joins a relative path to the event's cwd, either separator");
      assert.deepEqual(await ids("file.read:/w/notes.md"), ["mx-4"], "file.read: reads a read tool's input path");
      assert.deepEqual(await ids("-file:*"), ["mx-1", "mx-3", "mx-4"], "-file: keeps sessions with no file change");
      assert.equal((await computeMetrics(s, { ...spec, filter: { parentSessionId: null } })).totals.costUsd, 0.1, "a subagent's cost adds to its parent's");
    }));

    it("optional experiments and judges round-trip", withStore(async (s) => {
      if (s.putExperiment && s.getExperiment && s.listExperiments) {
        const exp = (id: string, datasetId: string, name = "base") => ({
          id, name, dataset: { id: datasetId, name: datasetId, version: "v1" }, task: { kind: "command" as const, ref: "echo" },
          graders: [], trials: 1, createdAt: 1, finishedAt: 2, runs: [],
          summary: { n: 0, cases: 0, passed: 0, errors: 0, passRate: { p: 0, lo: 0, hi: 0 }, ciMethod: "wilson" as const, graders: [], latencyMs: { mean: 0, median: 0, p90: 0, max: 0 } },
        });
        await s.putExperiment(exp("x1", "qa"));
        await s.putExperiment(exp("x2", "qa", "tuned"));
        await s.putExperiment(exp("x3", "other"));
        assert.deepEqual(await s.getExperiment("x2"), exp("x2", "qa", "tuned"));
        assert.equal(await s.getExperiment("nope"), undefined);
        assert.deepEqual((await s.listExperiments()).map((r) => r.id), ["x3", "x2", "x1"], "newest first");
        assert.deepEqual((await s.listExperiments({ datasetId: "qa" })).map((r) => r.id), ["x2", "x1"]);
        assert.deepEqual((await s.listExperiments({ name: "tuned" })).map((r) => r.id), ["x2"]);
        assert.deepEqual((await s.listExperiments({ limit: 1 })).map((r) => r.id), ["x3"]);
      }
      if (s.putJudge && s.getJudge && s.listJudges) {
        const judge = (id: string, status: "draft" | "production" = "draft") => ({
          id, name: id.split("@")[0]!, criterion: "helpful", rubric: "r", provider: "anthropic", model: "m", promptHash: "h",
          params: {}, status, tunedOn: ["dev" as const], passThreshold: 0.5, createdAt: 1,
        });
        await s.putJudge(judge("b@2"));
        await s.putJudge(judge("a@1"));
        await s.putJudge(judge("b@2", "production"));
        assert.equal((await s.getJudge("b@2"))?.status, "production");
        assert.equal(await s.getJudge("c@3"), undefined);
        assert.deepEqual((await s.listJudges()).map((j) => j.id), ["a@1", "b@2"]);
      }
    }));

    it("round-trips projects and filters sessions by project", withStore(async (s) => {
      const scoped = fixtureEvent({ id: "p-e1", sessionId: "demo/s1", project: "demo" });
      const plain = fixtureEvent({ id: "p-e2", sessionId: "s-plain" });
      const explicitDefault = fixtureEvent({ id: "p-e3", sessionId: "s-plain", project: "default" });
      await s.putEvents([scoped, plain, explicitDefault]);
      assert.deepEqual(await s.listEvents("demo/s1"), [scoped]);
      const back = await s.listEvents("s-plain");
      assert.deepEqual(back.map((e) => e.id), ["p-e2", "p-e3"]);
      for (const e of back) assert.equal(e.project, undefined, "'default' reads back as unset");
      await s.upsertSession(fixtureSession({ id: "demo/s1", startedAt: 3, project: "demo" }));
      await s.upsertSession(fixtureSession({ id: "other/s1", startedAt: 2, project: "other" }));
      await s.upsertSession(fixtureSession({ id: "s-plain", startedAt: 1 }));
      await s.upsertSession(fixtureSession({ id: "s-default", startedAt: 0, project: "default" }));
      assert.equal((await s.getSession("demo/s1"))?.project, "demo");
      assert.equal((await s.getSession("s-default"))?.project, undefined);
      const ids = async (project?: string) => (await s.listSessions(project === undefined ? {} : { project })).map((x) => x.id);
      assert.deepEqual(await ids(), ["demo/s1", "other/s1", "s-plain", "s-default"]);
      assert.deepEqual(await ids("demo"), ["demo/s1"]);
      assert.deepEqual(await ids("default"), ["s-plain", "s-default"]);
      assert.deepEqual(await ids("nope"), []);
    }));

    it("search filters by project", withStore(async (s) => {
      await s.putEvents([
        fixtureEvent({ id: "sp1", sessionId: "demo/a", project: "demo", kind: "user.message", payload: { text: "pong from demo" } }),
        fixtureEvent({ id: "sp2", sessionId: "flood/a", project: "flood", kind: "user.message", payload: { text: "pong from flood" } }),
        fixtureEvent({ id: "sp3", sessionId: "local", kind: "assistant.message", payload: { text: "pong locally" } }),
      ]);
      const ids = async (project?: string) => (await s.search("pong", project === undefined ? {} : { project })).map((h) => h.event.id).sort();
      assert.deepEqual(await ids(), ["sp1", "sp2", "sp3"]);
      assert.deepEqual(await ids("demo"), ["sp1"]);
      assert.deepEqual(await ids("default"), ["sp3"]);
      const [hit] = await s.search("pong", { project: "demo" });
      assert.equal(hit!.event.project, "demo");
    }));

    it("optional deleteBefore drops old sessions with their events and labels", withStore(async (s) => {
      if (!s.deleteBefore) return;
      await s.putEvents([
        fixtureEvent({ id: "old-1", sessionId: "old", ts: 10, kind: "user.message", payload: { text: "ancient zebrafish" } }),
        fixtureEvent({ id: "old-2", sessionId: "old", ts: 11 }),
        fixtureEvent({ id: "ended-1", sessionId: "ended-late", ts: 10 }),
        fixtureEvent({ id: "new-1", sessionId: "new", ts: 500, kind: "user.message", payload: { text: "fresh zebrafish" } }),
        fixtureEvent({ id: "demo-1", sessionId: "demo/old", ts: 10, project: "demo" }),
      ]);
      await s.upsertSession(fixtureSession({ id: "old", startedAt: 10, endedAt: 20 }));
      await s.upsertSession(fixtureSession({ id: "ended-late", startedAt: 10, endedAt: 400 }));
      await s.upsertSession(fixtureSession({ id: "new", startedAt: 500 }));
      await s.upsertSession(fixtureSession({ id: "demo/old", startedAt: 10, project: "demo" }));
      await s.putLabel({ id: "lab-old", sessionId: "old", criterion: "outcome", value: "pass", by: "me", ts: 1 });
      await s.putLabel({ id: "lab-new", sessionId: "new", criterion: "outcome", value: "pass", by: "me", ts: 2 });
      await s.putTask(fixtureTask({ id: "keep-task", sourceSessionId: "old" }));

      assert.deepEqual(await s.deleteBefore(100, { project: "default" }), { sessions: 1, events: 2 });
      assert.equal(await s.getSession("old"), undefined);
      assert.deepEqual(await s.listEvents("old"), []);
      assert.ok(await s.getSession("ended-late"), "endedAt counts as activity, not only startedAt");
      assert.ok(await s.getSession("demo/old"), "other projects are untouched");
      assert.deepEqual((await s.listLabels()).map((l) => l.id), ["lab-new"]);
      assert.ok(await s.getTask("keep-task"), "eval assets are never deleted");
      assert.deepEqual((await s.search("zebrafish")).map((h) => h.event.id), ["new-1"], "search index forgets deleted events");

      assert.deepEqual(await s.deleteBefore(100), { sessions: 1, events: 1 });
      assert.equal(await s.getSession("demo/old"), undefined);
      assert.deepEqual(await s.deleteBefore(100), { sessions: 0, events: 0 });
    }));

    it("optional deleteBefore judges a session by its last activity, not its recorded end", withStore(async (s) => {
      if (!s.deleteBefore) return;
      await s.putEvents([
        // Resumed: the first run ended long ago, the resumed run is still writing.
        fixtureEvent({ id: "res-1", sessionId: "resumed", ts: 10, kind: "session.start" }),
        fixtureEvent({ id: "res-2", sessionId: "resumed", ts: 20, kind: "session.end" }),
        fixtureEvent({ id: "res-3", sessionId: "resumed", ts: 600, kind: "user.message", payload: { text: "still going" } }),
        // Never sent session.end; its last tool call ends after the cutoff.
        fixtureEvent({ id: "open-1", sessionId: "open", ts: 10, kind: "session.start" }),
        fixtureEvent({ id: "open-2", sessionId: "open", ts: 50, durationMs: 100, kind: "tool.end", payload: { tool: "Bash" } }),
        fixtureEvent({ id: "stale-1", sessionId: "stale", ts: 10 }),
        fixtureEvent({ id: "stale-2", sessionId: "stale", ts: 90, durationMs: 5 }),
      ]);
      await s.upsertSession(fixtureSession({ id: "resumed", startedAt: 10, endedAt: 20 }));
      await s.upsertSession(fixtureSession({ id: "open", startedAt: 10 }));
      await s.upsertSession(fixtureSession({ id: "stale", startedAt: 10, endedAt: 95 }));
      assert.deepEqual(await s.deleteBefore(100), { sessions: 1, events: 2 });
      assert.equal(await s.getSession("stale"), undefined);
      assert.ok(await s.getSession("resumed"), "an event after the cutoff keeps a session that ended before it");
      assert.equal((await s.listEvents("resumed")).length, 3);
      assert.ok(await s.getSession("open"), "an event's end (ts + durationMs) counts as activity");
      assert.deepEqual(await s.deleteBefore(601), { sessions: 2, events: 5 });
    }));

    it("optional deleteBefore keeps search working when messages have empty text", withStore(async (s) => {
      if (!s.deleteBefore) return;
      const msg = (id: string, sessionId: string, ts: number, text: string) =>
        fixtureEvent({ id, sessionId, ts, kind: id.startsWith("u") ? "user.message" : "assistant.message", payload: { text } });
      await s.putEvents([
        msg("a-empty-1", "all-empty", 10, ""),
        msg("u-empty-2", "all-empty", 11, ""),
        msg("a-mixed-1", "mixed", 10, ""),
        msg("u-mixed-2", "mixed", 11, "hello world"),
        msg("a-keep", "keep", 500, "refactor the tokenizer"),
        msg("u-keep-empty", "keep", 501, ""),
      ]);
      await s.upsertSession(fixtureSession({ id: "all-empty", startedAt: 10, endedAt: 11 }));
      await s.upsertSession(fixtureSession({ id: "mixed", startedAt: 10, endedAt: 11 }));
      await s.upsertSession(fixtureSession({ id: "keep", startedAt: 500 }));
      assert.deepEqual(await s.deleteBefore(100), { sessions: 2, events: 4 });
      assert.deepEqual((await s.search("tokeni")).map((h) => h.event.id), ["a-keep"]);
      assert.deepEqual(await s.search("hello"), []);
      assert.deepEqual(await s.deleteBefore(100), { sessions: 0, events: 0 });
      assert.deepEqual(await s.deleteBefore(1000), { sessions: 1, events: 2 });
      assert.deepEqual(await s.search("tokeni"), []);
    }));

    it("optional deleteSessions drops these sessions with their events and labels, whatever their age", withStore(async (s) => {
      if (!s.deleteSessions) return;
      await s.putEvents([
        fixtureEvent({ id: "cp-1", sessionId: "copy", ts: 10, kind: "user.message", payload: { text: "copied zebrafish" } }),
        fixtureEvent({ id: "cp-2", sessionId: "copy", ts: 9e12, kind: "tool.end", payload: { tool: "Bash", ok: true } }),
        fixtureEvent({ id: "ow-1", sessionId: "owner", ts: 10, kind: "user.message", payload: { text: "owner zebrafish" } }),
        fixtureEvent({ id: "nr-1", sessionId: "no-row", ts: 10 }),
      ]);
      await s.upsertSession(fixtureSession({ id: "copy", startedAt: 10 }));
      await s.upsertSession(fixtureSession({ id: "owner", startedAt: 10 }));
      await s.putLabel({ id: "lab-copy", sessionId: "copy", criterion: "outcome", value: "pass", by: "me", ts: 1 });
      await s.putLabel({ id: "lab-owner", sessionId: "owner", criterion: "outcome", value: "pass", by: "me", ts: 2 });
      await s.putTask(fixtureTask({ id: "keep-task", sourceSessionId: "copy" }));
      await s.putSessionFold?.("copy", new Uint8Array([1]));

      assert.deepEqual(await s.deleteSessions(["copy", "copy", "missing"]), { sessions: 1, events: 2 }, "an event after any cutoff does not keep it");
      assert.equal(await s.getSession("copy"), undefined);
      assert.deepEqual(await s.listEvents("copy"), []);
      assert.deepEqual((await s.listLabels()).map((l) => l.id), ["lab-owner"]);
      assert.deepEqual((await s.search("zebrafish")).map((h) => h.event.id), ["ow-1"], "search index forgets deleted events");
      assert.ok(await s.getTask("keep-task"), "eval assets are never deleted");
      if (s.getSessionFold) assert.equal(await s.getSessionFold("copy"), undefined, "the fold goes too");
      assert.ok(await s.getSession("owner"), "other sessions are untouched");
      assert.equal((await s.listEvents("owner")).length, 1);
      assert.deepEqual(await s.deleteSessions(["no-row"]), { sessions: 0, events: 1 }, "events without a session row go");
      assert.deepEqual(await s.deleteSessions([]), { sessions: 0, events: 0 });
    }));

    it("getBundle by name breaks a createdAt tie by the greatest id", withStore(async (s) => {
      await s.putBundle(fixtureBundle({ id: "b-aaa", name: "tied", createdAt: 1 }));
      await s.putBundle(fixtureBundle({ id: "b-zzz", name: "tied", createdAt: 1 }));
      await s.putBundle(fixtureBundle({ id: "b-mmm", name: "tied", createdAt: 1 }));
      assert.equal((await s.getBundle("tied"))?.id, "b-zzz");
    }));

    it("optional listExperiments: limit 0 is none, negative is no limit", withStore(async (s) => {
      if (!s.putExperiment || !s.listExperiments) return;
      for (const id of ["x1", "x2"]) {
        await s.putExperiment({
          id, name: "e", dataset: { id: "d", name: "d", version: "v" }, task: { kind: "command", ref: "echo" }, graders: [], trials: 1, createdAt: 1, finishedAt: 2, runs: [],
          summary: { n: 0, cases: 0, passed: 0, errors: 0, passRate: { p: 0, lo: 0, hi: 0 }, ciMethod: "wilson", graders: [], latencyMs: { mean: 0, median: 0, p90: 0, max: 0 } },
        });
      }
      assert.deepEqual(await s.listExperiments({ limit: 0 }), []);
      assert.deepEqual((await s.listExperiments({ limit: -1 })).map((r) => r.id), ["x2", "x1"]);
      assert.deepEqual((await s.listExperiments({})).map((r) => r.id), ["x2", "x1"]);
    }));

    it("optional listDatasetVersions keeps insertion order whatever createdAt says", withStore(async (s) => {
      if (!s.putDataset || !s.listDatasetVersions) return;
      await s.putDataset({ id: "d", name: "d", version: "v-new", cases: [] }, { now: 2000 });
      await s.putDataset({ id: "d", name: "d", version: "v-old", cases: [] }, { now: 1000 });
      await s.putDataset({ id: "d", name: "d", version: "v-new", cases: [] }, { now: 3000 });
      assert.deepEqual((await s.listDatasetVersions("d")).map((v) => [v.version, v.createdAt]), [["v-new", 2000], ["v-old", 1000]]);
    }));

    it("concurrent overlapping putEvents insert each id once", withStore(async (s) => {
      const evs = Array.from({ length: 60 }, (_, i) => fixtureEvent({ id: `cc-${i}`, sessionId: `cc-${i % 3}` }));
      const [a, b] = await Promise.all([s.putEvents(evs.slice(0, 40)), s.putEvents(evs.slice(20))]);
      assert.equal(a.inserted + b.inserted, 60);
      let stored = 0;
      for (const id of ["cc-0", "cc-1", "cc-2"]) stored += (await s.listEvents(id)).length;
      assert.equal(stored, 60);
    }));

    it("optional ping and writer lock", withStore(async (s) => {
      if (s.ping) await s.ping();
      if (!s.acquireWriterLock) return;
      const lock = await s.acquireWriterLock();
      assert.ok(lock, "the first caller gets the lock");
      assert.equal(await s.acquireWriterLock(), undefined, "a second caller does not");
      await lock.release();
      const again = await s.acquireWriterLock();
      assert.ok(again, "released locks can be taken again");
      await again.release();
    }));

    it("referencedBlobs covers events, tasks, bundles and runs without duplicates", withStore(async (s) => {
      const shared = REF("shared");
      await s.putEvents([fixtureEvent({ blobs: [shared, REF("e1")] }), fixtureEvent({ blobs: [shared] }), fixtureEvent()]);
      await s.putTask(fixtureTask({
        referencePatch: REF("patch"),
        nearMissPatches: [REF("nm1")],
        validation: {
          ok: true, ts: 1, noopFails: true, referencePasses: { passed: 1, of: 1 }, nearMissesFail: { failed: 1, of: 1 }, leakage: [],
          impossible: { gameable: false, tried: 1, passedByReference: [], variant: { label: "flip", noopFails: true, hiddenFiles: { "test/a.test.ts": REF("variant-hidden"), "test/b.test.ts": shared } } },
        },
      }));
      await s.putTask(fixtureTask({ id: "t-variant-without-files", verifier: { command: "x", hiddenFiles: {}, timeoutMs: 1 }, validation: {
        ok: true, ts: 1, noopFails: true, referencePasses: { passed: 1, of: 1 }, nearMissesFail: { failed: 0, of: 0 }, leakage: [],
        impossible: { gameable: true, tried: 1, passedByReference: ["flip"] },
      } }));
      await s.putBundle(fixtureBundle());
      await s.putRun(fixtureRun({ diffBlob: REF("diff") }));
      // toolevals trials keep their tap log on the run (RunResult.tapBlob).
      await s.putRun({ ...fixtureRun({ id: "r-tap" }), tapBlob: REF("tap") } as RunResult);
      const refs: string[] = [];
      for await (const r of s.referencedBlobs()) refs.push(r);
      assert.deepEqual(refs.sort(), [shared, REF("e1"), REF("patch"), REF("nm1"), REF("hidden"), REF("variant-hidden"), REF("claude.md"), REF("diff"), REF("tap")].sort());
    }));

    it("sessionHasBlob finds a blob only in a session whose events list it", withStore(async (s) => {
      if (!s.sessionHasBlob) return;
      await s.putEvents([
        fixtureEvent({ sessionId: "held-a", blobs: [REF("a1"), REF("both")] }),
        fixtureEvent({ sessionId: "held-a", payload: { ref: REF("named") } }),
        fixtureEvent({ sessionId: "held-b", blobs: [REF("both")] }),
      ]);
      assert.equal(await s.sessionHasBlob("held-a", REF("a1")), true);
      assert.equal(await s.sessionHasBlob("held-a", REF("both")), true);
      assert.equal(await s.sessionHasBlob("held-b", REF("both")), true);
      assert.equal(await s.sessionHasBlob("held-b", REF("a1")), false, "another session's blob");
      assert.equal(await s.sessionHasBlob("held-a", REF("named")), false, "a ref in the payload is not in blobs");
      assert.equal(await s.sessionHasBlob("held-none", REF("a1")), false, "a session with no events");
    }));
  });
}

export function runBlobStoreConformance(name: string, make: () => Promise<BlobStore>): void {
  const withStore = (fn: (s: BlobStore) => Promise<void>) => async () => {
    const s = await make();
    await fn(s);
  };

  describe(`BlobStore conformance: ${name}`, () => {
    it("put returns the sha256 of the uncompressed bytes and round-trips", withStore(async (s) => {
      const bytes = new Uint8Array([0, 1, 2, 255, 254]);
      const ref = await s.put(bytes);
      assert.equal(ref, sha256Hex(bytes));
      assert.deepEqual(await s.get(ref), bytes);
      const tref = await s.put("héllo wörld ✓");
      assert.equal(tref, sha256Hex("héllo wörld ✓"));
      assert.equal(await s.getText(tref), "héllo wörld ✓");
      const empty = await s.put("");
      assert.equal(await s.getText(empty), "");
    }));

    it("dedupes identical content (string and bytes alike)", withStore(async (s) => {
      const a = await s.put("same content");
      const b = await s.put(new TextEncoder().encode("same content"));
      assert.equal(a, b);
      const listed: string[] = [];
      for await (const r of s.list()) listed.push(r);
      assert.deepEqual(listed, [a]);
    }));

    it("handles concurrent puts of the same content", withStore(async (s) => {
      const big = "x".repeat(200_000) + Math.random();
      const refs = await Promise.all(Array.from({ length: 16 }, () => s.put(big)));
      assert.equal(new Set(refs).size, 1);
      assert.equal(await s.getText(refs[0]!), big);
    }));

    it("has() checks a batch; get() of a missing blob is undefined", withStore(async (s) => {
      const a = await s.put("a");
      const missing = sha256Hex("never stored");
      assert.deepEqual(await s.has([a, missing, a]), [true, false, true]);
      assert.deepEqual(await s.has([]), []);
      assert.equal(await s.get(missing), undefined);
      assert.equal(await s.getText(missing), undefined);
    }));

    it("lists and deletes", withStore(async (s) => {
      const refs = [await s.put("one"), await s.put("two"), await s.put("three")];
      const listed: string[] = [];
      for await (const r of s.list()) listed.push(r);
      assert.deepEqual(listed.sort(), [...refs].sort());
      await s.delete(refs[0]!);
      await s.delete(refs[0]!); // deleting twice is fine
      assert.deepEqual(await s.has(refs), [false, true, true]);
      if (s.size) assert.ok((await s.size()) > 0);
    }));

    it("rejects malformed refs instead of touching arbitrary paths", withStore(async (s) => {
      await assert.rejects(() => s.get("../../etc/passwd"));
      await assert.rejects(() => s.delete("not-a-ref"));
    }));

    it("optional batch: puts return refs at once, read back through the batch, and land on flush", withStore(async (s) => {
      if (!s.batch) return;
      const b = s.batch();
      const texts = Array.from({ length: 40 }, (_, i) => `batched blob ${i} ${Math.random()}`);
      const refs = await Promise.all(texts.map((t) => b.put(t)));
      assert.deepEqual(refs, texts.map((t) => sha256Hex(t)));
      assert.equal(await b.put(texts[0]!), refs[0], "a repeat put in the batch is the same ref");
      assert.equal(await b.getText(refs[3]!), texts[3]);
      assert.deepEqual(await b.has([refs[5]!, sha256Hex("never stored")]), [true, false]);
      await b.flush();
      for (const [i, ref] of refs.entries()) assert.equal(await s.getText(ref), texts[i]);
      await b.flush(); // nothing left: a no-op
      // The batch stays usable after a flush.
      const later = await b.put("after the flush");
      await b.flush();
      assert.equal(await s.getText(later), "after the flush");
    }));
  });
}

/**
 * A proxied model call stored and read back through a backend: the request's
 * messages go to content-addressed blocks (proxy/blocks.ts), each call reads
 * back exactly as recorded (redacted), and gc keeps the blocks while a call
 * needs them and sweeps them once the session is deleted. `make` returns a fresh
 * index, the (empty) blob store that goes with it or none for a temporary fs
 * blob store, and `close` for both.
 */
export function runProxyCallConformance(name: string, make: () => Promise<{ index: IndexStore; blobs?: BlobStore; close: () => Promise<void> }>): void {
  const SESSION = "5b0c1f2e-3a4d-4e5f-8a9b-0c1d2e3f4a5c";
  // Joined at runtime so the published bundle holds no string that looks like a key.
  const SECRET = ["sk", "ant", "api03", "CONFORMCONFORMCONFORMCONFORM", "abcdefAA"].join("-");
  const message = (i: number): Record<string, unknown> =>
    i === 0
      ? { role: "user", content: [{ type: "text", text: "fix the failing test" }] }
      : i % 2
        ? { role: "assistant", content: [{ type: "tool_use", id: `toolu_${i}`, name: "Bash", input: { command: `npm test -- case${i}` } }] }
        : { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${i - 1}`, content: `${"ok ".repeat(40 + (i % 5) * 400)}line ${i}${i === 4 ? ` token=${SECRET}` : ""}` }] };
  const body = (n: number) => ({ model: "claude-sonnet-4-5", max_tokens: 1000, system: [{ type: "text", text: "You are Claude Code." }], tools: [{ name: "Bash", input_schema: { type: "object" } }], messages: Array.from({ length: 2 * n + 1 }, (_, i) => message(i)), stream: true });
  const call = (n: number): CapturedCall => {
    const b = Buffer.from(JSON.stringify(body(n)));
    return {
      route: { provider: "anthropic", api: "messages" },
      method: "POST",
      path: "/v1/messages",
      upstream: "https://api.anthropic.com",
      reqHeaders: { "user-agent": "claude-cli/2.1.319 (external, cli)", "x-claude-code-session-id": SESSION },
      reqBody: b,
      reqBytes: b.length,
      status: 200,
      resHeaders: { "content-type": "application/json" },
      result: { id: `msg_${n}`, body: { id: `msg_${n}`, content: [{ type: "text", text: "ok" }] } },
      resBytes: 50,
      stream: false,
      startedAt: 1_700_000_000_000 + n * 1000,
      endedAt: 1_700_000_000_500 + n * 1000,
    } as unknown as CapturedCall;
  };

  describe(`proxy call storage: ${name}`, () => {
    it("stores messages in blocks, reads every call back exactly, and gc keeps then sweeps the blocks", async () => {
      const made = await make();
      const { index, close } = made;
      const home = mkdtempSync(join(tmpdir(), "csh-proxy-conf-"));
      const blobs = made.blobs ?? new FsBlobStore(join(home, "blobs"));
      try {
        const env = { HOME: home, CODING_SH_HOME: join(home, ".coding.sh") };
        const config = defaultConfig(env);
        const redactor = createRedactor({ redact: config.capture.redact, patterns: [], env: {} });
        const rec = createRecorder({ blobs, redactor, metadata: false, prices: pricesFor({}), write: storeWriter(index) });
        const CALLS = 40;
        for (let n = 0; n < CALLS; n++) {
          rec.record(call(n));
          await rec.flush();
        }
        const events = (await index.listEvents(SESSION, { kinds: ["llm.call"] })).sort((a, b) => a.ts - b.ts);
        assert.equal(events.length, CALLS);
        assert.ok(events.every((e) => e.payload.requestPaged === true && typeof e.payload.requestRef === "string"));
        const doc = JSON.parse((await blobs.getText(events.at(-1)!.payload.requestRef as string))!) as { v: number; body: { messages: { $blocks: string[] } } };
        assert.equal(doc.v, 2);
        assert.ok(doc.body.messages.$blocks.length > 0, "the oldest messages are in blocks");
        const check = async () => {
          for (const n of [0, 1, 17, CALLS - 1]) {
            const l = await loadCall(blobs, events[n]!);
            assert.equal(JSON.stringify(l.request?.body), JSON.stringify(redactor.value(body(n))), `call ${n} reads back exactly`);
          }
        };
        await check();
        assert.ok(!JSON.stringify((await loadCall(blobs, events.at(-1)!)).request?.body).includes(SECRET), "redacted before it was stored");

        // Two days on, nothing a stored call needs is swept.
        const now = Date.now() + 2 * 86_400_000;
        const opts = { index, blobs, config, env, now, judgeCacheDir: false as const, lock: false as const, spoolDir: join(home, "spool") };
        assert.equal((await gc(opts)).blobs.deleted, 0);
        await check();

        if (index.deleteBefore) {
          await index.deleteBefore(now);
          const swept = await gc(opts);
          assert.ok(swept.blobs.deleted > CALLS, `the session's blocks went with it (${swept.blobs.deleted} blobs)`);
          const left: string[] = [];
          for await (const r of blobs.list()) left.push(r);
          assert.deepEqual(left, []);
        }
      } finally {
        if (!made.blobs) await blobs.close?.(); // the pack holds a file open, which Windows will not delete
        rmSync(home, { recursive: true, force: true });
        await close();
      }
    });
  });
}
