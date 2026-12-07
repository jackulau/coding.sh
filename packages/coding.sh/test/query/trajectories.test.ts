import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRedactor } from "../../src/core/redact.ts";
import type { AgentEvent, Session } from "../../src/core/types.ts";
import type { AtifTrajectory } from "../../src/eval/atif.ts";
import type { OpenAIExample } from "../../src/eval/openai.ts";
import { exportTrajectories, newSeed, promptAndTools, sample, SKIP, type TrajectoryFormat } from "../../src/query/trajectories.ts";
import { validateAtif } from "../eval/_atif.ts";
import { validateOpenAI } from "../eval/_openai.ts";
import { MemBlobs, MemIndex } from "../helpers-eval.ts";

const SUMMARY = "This session is being continued from a previous conversation that ran out of context. Summary: the tests pass.";

let n = 0;
const ev = (sessionId: string, kind: AgentEvent["kind"], payload: Record<string, unknown>, extra: Partial<AgentEvent> = {}): AgentEvent => ({ id: `e${++n}`, v: 0, sessionId, ts: 1000 + n, agent: "claude-code", kind, payload, ...extra }) as AgentEvent;
const sessionOf = (id: string): Session => ({ id, agent: "claude-code", startedAt: 1000, stats: { events: 0, turns: 1, toolCalls: 0, toolErrors: 0, filesChanged: 0 }, flags: [] });

describe("promptAndTools", () => {
  const read = { name: "Read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } };

  it("reads the system prompt and tools of the agent's own model call, not an advisor's or a side call's", async () => {
    const blobs = new MemBlobs();
    const title = await blobs.put(JSON.stringify("Write a five-word title."));
    const system = await blobs.put(JSON.stringify([{ type: "text", text: "You are Claude Code." }, { type: "text", text: "Be brief." }]));
    const tools = await blobs.put(JSON.stringify([read, { type: "web_search_20250305", name: "web_search" }]));
    const advisorTools = await blobs.put(JSON.stringify([{ name: "Advise", input_schema: { type: "object" } }]));
    const events = [
      ev("s", "llm.call", { advisor: true, systemRef: title, toolsRef: advisorTools }),
      ev("s", "llm.call", { systemRef: title }),
      ev("s", "llm.call", { systemRef: system, toolsRef: tools }),
    ];
    assert.deepEqual(await promptAndTools(events, blobs), {
      systemPrompt: "You are Claude Code.\n\nBe brief.",
      toolDefinitions: [{ type: "function", function: { name: "Read", description: "Read a file", parameters: read.input_schema } }],
    });
    // No call with tools: the first call with a system prompt.
    assert.deepEqual(await promptAndTools(events.slice(0, 2), blobs), { systemPrompt: "Write a five-word title." });
  });

  it("has nothing when the proxy logged no call, or its blobs are gone or not JSON", async () => {
    const blobs = new MemBlobs();
    const notJson = await blobs.put("You are Claude Code.");
    assert.deepEqual(await promptAndTools([ev("s", "user.message", { text: "hi" })], blobs), {});
    assert.deepEqual(await promptAndTools([ev("s", "llm.call", { systemRef: notJson, toolsRef: "0".repeat(64) })], blobs), {});
  });
});

describe("exportTrajectories", () => {
  async function run(format: TrajectoryFormat, sessions: { id: string; events: AgentEvent[] }[], o: { metadata?: boolean; blobs?: MemBlobs } = {}) {
    const index = new MemIndex();
    for (const s of sessions) await index.upsertSession(sessionOf(s.id));
    await index.putEvents(sessions.flatMap((s) => s.events));
    const lines: string[] = [];
    const res = await exportTrajectories(sessions.map((s) => sessionOf(s.id)), { index, blobs: o.blobs ?? new MemBlobs(), format, redactor: createRedactor({ redact: ["secrets"] }), metadata: o.metadata, write: (l) => void lines.push(l) });
    return { ...res, lines };
  }

  it("writes the whole prompt behind a cut preview, with the proxy's system prompt and tools", async () => {
    const blobs = new MemBlobs();
    const whole = `Refactor the parser. ${"Keep the public API. ".repeat(200)}Done when tests pass.`;
    const ref = await blobs.put(whole);
    const system = await blobs.put(JSON.stringify("You are Claude Code."));
    const tools = await blobs.put(JSON.stringify([{ name: "Edit", input_schema: { type: "object" } }]));
    const events = [
      ev("ok", "user.message", { text: `${whole.slice(0, 1536)}…`, truncated: true }, { blobs: [ref] }),
      ev("ok", "llm.call", { model: "claude-opus-4-5", messageId: "m1", systemRef: system, toolsRef: tools }),
      ev("ok", "assistant.message", { text: "Refactored.", messageId: "m1" }),
    ];
    const atif = await run("atif", [{ id: "ok", events }], { blobs });
    assert.deepEqual(atif.skipped, []);
    const t = JSON.parse(atif.lines[0]!) as AtifTrajectory;
    assert.deepEqual(validateAtif(t), []);
    assert.equal(t.steps.find((s) => s.source === "user")!.message, whole);
    assert.equal(t.steps[0]!.message, "You are Claude Code.");
    assert.equal(t.agent.tool_definitions?.length, 1);

    const openai = await run("openai", [{ id: "ok", events }], { blobs });
    const x = JSON.parse(openai.lines[0]!) as OpenAIExample;
    assert.deepEqual(validateOpenAI(x), []);
    assert.deepEqual(x.messages.map((m) => m.role), ["system", "user", "assistant"]);
    assert.equal(x.messages[1]!.content, whole);
    assert.deepEqual(x.tools, [{ type: "function", function: { name: "Edit", parameters: { type: "object" } } }]);
  });

  it("skips a session with no prompt or no reply and says why; one that opens with a reply is written", async () => {
    const sessions = [
      { id: "no-prompt", events: [ev("no-prompt", "user.message", { text: SUMMARY }), ev("no-prompt", "assistant.message", { text: "Continuing." })] },
      { id: "no-reply", events: [ev("no-reply", "user.message", { text: "Fix it" })] },
      { id: "reply-first", events: [ev("reply-first", "assistant.message", { text: "Picking up where we left off." }), ev("reply-first", "user.message", { text: "Go on" }), ev("reply-first", "assistant.message", { text: "Done." })] },
    ];
    for (const format of ["atif", "openai"] as const) {
      const r = await run(format, sessions);
      assert.deepEqual(r.skipped.map((s) => [s.session_id, s.reason]), [["no-prompt", SKIP.noPrompt], ["no-reply", SKIP.noReply]], format);
      assert.deepEqual(r.exported, [{ session_id: "reply-first", agent: "claude-code" }], format);
    }
    // A chat example opens with the user's turn: the reply before it is left out and counted.
    const x = JSON.parse((await run("openai", sessions)).lines[0]!) as OpenAIExample;
    assert.deepEqual(validateOpenAI(x), []);
    assert.deepEqual(x.messages, [{ role: "user", content: "Go on" }, { role: "assistant", content: "Done." }]);
    assert.equal(x.metadata.replies_before_prompt, 1);
  });

  it("writes a tool output longer than the 16,000 characters an eval trajectory keeps", async () => {
    const blobs = new MemBlobs();
    const long = `${"PASS sum.test.js\n".repeat(1500)}END-OF-OUTPUT`;
    const ref = await blobs.put(long);
    const events = [
      ev("big", "user.message", { text: "Run the tests" }),
      ev("big", "tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "npm test" } }),
      ev("big", "tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: `${long.slice(0, 2048)}…` }, { blobs: [ref] }),
      ev("big", "assistant.message", { text: "They pass." }),
    ];
    assert.ok(long.length > 16_000);
    const atif = JSON.parse((await run("atif", [{ id: "big", events }], { blobs })).lines[0]!) as AtifTrajectory;
    assert.equal(atif.steps.flatMap((s) => s.observation?.results ?? [])[0]!.content, long);
    const x = JSON.parse((await run("openai", [{ id: "big", events }], { blobs })).lines[0]!) as OpenAIExample;
    assert.equal(x.messages.find((m) => m.role === "tool")!.content, long);
  });

  it("marks and counts the texts still cut because gc removed their blobs, the subagents' included", async () => {
    const blobs = new MemBlobs();
    const gone = "0".repeat(64);
    const child = { ...sessionOf("kid"), parent: { sessionId: "cut" } };
    const sessions = [
      {
        id: "cut",
        events: [
          ev("cut", "user.message", { text: "Fix the parser…[truncated 4021 bytes]" }, { blobs: [gone] }),
          ev("cut", "tool.start", { tool: "Agent", toolUseId: "c1", input: { prompt: "Find callers" } }),
          ev("cut", "subagent.start", { toolUseId: "c1", childSessionId: "kid" }),
          ev("cut", "tool.end", { tool: "Agent", toolUseId: "c1", ok: true, output: "ok 1 - parses…[truncated 9000 bytes]" }, { blobs: [gone] }),
          ev("cut", "assistant.message", { text: "Fixed." }),
        ],
      },
      { id: "whole", events: [ev("whole", "user.message", { text: "hi" }), ev("whole", "assistant.message", { text: "hello" })] },
    ];
    const kid = [ev("kid", "user.message", { text: "Find callers" }), ev("kid", "assistant.message", { text: "b.ts calls it…[truncated 512 bytes]" }, { blobs: [gone] })];
    const index = new MemIndex();
    for (const s of [sessionOf("cut"), sessionOf("whole"), child]) await index.upsertSession(s);
    await index.putEvents([...sessions.flatMap((s) => s.events), ...kid]);
    const exportAs = async (format: TrajectoryFormat) => {
      const lines: string[] = [];
      const r = await exportTrajectories([sessionOf("cut"), sessionOf("whole")], { index, blobs, format, redactor: createRedactor({ redact: ["secrets"] }), write: (l) => void lines.push(l) });
      return { ...r, lines };
    };

    const atif = await exportAs("atif");
    // The root's prompt and tool output, and the subagent's reply.
    assert.deepEqual(atif.exported, [{ session_id: "cut", agent: "claude-code", cut_fields: 3 }, { session_id: "whole", agent: "claude-code" }]);
    assert.equal(atif.cut_fields, 3);
    const t = JSON.parse(atif.lines[0]!) as AtifTrajectory;
    assert.equal((t.extra!.coding_sh as { cut_fields: number }).cut_fields, 2);
    assert.equal((t.subagent_trajectories![0]!.extra!.coding_sh as { cut_fields: number }).cut_fields, 1);
    assert.deepEqual(t.steps[0]!.extra, { coding_sh: { event_id: sessions[0]!.events[0]!.id, cut: true } });

    // The chat example has the prompt and the tool output; the subagent is not in it.
    const openai = await exportAs("openai");
    assert.deepEqual(openai.exported, [{ session_id: "cut", agent: "claude-code", cut_fields: 2 }, { session_id: "whole", agent: "claude-code" }]);
    assert.equal(openai.cut_fields, 2);
    assert.equal((JSON.parse(openai.lines[0]!) as OpenAIExample).metadata.cut_fields, 2);
  });

  it("writes nothing in metadata mode", async () => {
    const r = await run("openai", [{ id: "a", events: [ev("a", "user.message", { text: "hi" }), ev("a", "assistant.message", { text: "hello" })] }], { metadata: true });
    assert.deepEqual(r.lines, []);
    assert.deepEqual(r.skipped, [{ session_id: "a", agent: "claude-code", reason: SKIP.metadata }]);
  });
});

describe("sample", () => {
  async function* upTo(count: number) {
    for (let i = 0; i < count; i++) yield i;
  }

  it("picks the same items for the same seed, in the order they came", async () => {
    const a = await sample(upTo(100), 10, "42");
    assert.equal(a.seen, 100);
    assert.equal(a.picked.length, 10);
    assert.deepEqual(a.picked, [...a.picked].sort((x, y) => x - y));
    assert.deepEqual((await sample(upTo(100), 10, "42")).picked, a.picked);
    assert.notDeepEqual((await sample(upTo(100), 10, "43")).picked, a.picked);
  });

  it("keeps everything when there are no more than n", async () => {
    assert.deepEqual(await sample(upTo(3), 5, "x"), { picked: [0, 1, 2], seen: 3 });
  });

  it("makes an 8-character hex seed when none is given", () => {
    assert.match(newSeed(), /^[0-9a-f]{8}$/);
  });
});
