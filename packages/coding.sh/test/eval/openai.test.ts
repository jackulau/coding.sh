import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentEvent, Session } from "../../src/core/types.ts";
import { toAtif, type AtifTrajectory } from "../../src/eval/atif.ts";
import { functionName, functionNames, NO_RESULT, openAITool, toOpenAI } from "../../src/eval/openai.ts";
import { validateAtif } from "./_atif.ts";
import { validateOpenAI } from "./_openai.ts";

const KEY = ["sk-ant-api03-", "A".repeat(90), "AA"].join("");
const SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nThe user asked for a fix.";

let n = 0;
const ev = (kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent => ({ id: `e${++n}`, v: 0, sessionId: "s", ts: 1000 + n, agent: "codex", kind, payload }) as AgentEvent;
const session: Session = { id: "s", agent: "codex", agentVersion: "0.80.0", model: "gpt-5", startedAt: 1000, endedAt: 2000, stats: { events: 9, turns: 2, toolCalls: 1, toolErrors: 0, filesChanged: 1, testsPassed: 2, testsFailed: 0 }, flags: ["compaction"] };

/** A Codex-shaped session: a prompt, a tool call, a compaction, the summary it leaves, a second prompt. */
function compacted(): AgentEvent[] {
  return [
    ev("user.message", { text: "Fix the failing test" }),
    ev("assistant.message", { text: "Running the tests." }),
    ev("tool.start", { tool: "shell", toolUseId: "c1", input: { command: "npm test" } }),
    ev("tool.end", { tool: "shell", toolUseId: "c1", ok: true, output: "2 passed" }),
    ev("context.compact", { trigger: "auto", tokensBefore: 180000, tokensAfter: 12000 }),
    ev("user.message", { text: SUMMARY }),
    ev("user.message", { text: "Now add a test for the empty case" }),
    ev("assistant.message", { text: "Added it." }),
  ];
}

describe("toOpenAI", () => {
  it("leaves out context copied in after a compaction and says where the compaction was", () => {
    const t = toAtif(session, compacted());
    assert.deepEqual(validateAtif(t), []);
    const copied = t.steps.filter((s) => s.is_copied_context);
    assert.deepEqual(copied.map((s) => s.message), [SUMMARY]);
    assert.equal(copied[0]!.source, "user");

    const x = toOpenAI(t);
    assert.deepEqual(validateOpenAI(x), []);
    assert.deepEqual(x.messages, [
      { role: "user", content: "Fix the failing test" },
      { role: "assistant", content: "Running the tests.", tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: JSON.stringify({ command: "npm test" }) } }] },
      { role: "tool", tool_call_id: "c1", content: "2 passed" },
      { role: "user", content: "Now add a test for the empty case" },
      { role: "assistant", content: "Added it." },
    ]);
    assert.deepEqual(x.metadata.compactions, [{ message_index: 3, trigger: "auto", tokens_before: 180000, tokens_after: 12000 }]);
    assert.equal(x.metadata.copied_context_messages, 1);
    assert.equal(x.metadata.tool_calls_without_result, undefined);
    assert.deepEqual(
      { ...x.metadata, compactions: undefined, copied_context_messages: undefined },
      { session_id: "s", agent: "codex", model: "gpt-5", started_at: "1970-01-01T00:00:01.000Z", ended_at: "1970-01-01T00:00:02.000Z", turns: 2, tool_calls: 1, tool_errors: 0, tests_passed: 2, tests_failed: 0, files_changed: 1, flags: ["compaction"], compactions: undefined, copied_context_messages: undefined },
    );
  });

  it("puts the system prompt first and the tools beside the messages, names OpenAI accepts, secrets redacted", () => {
    const tools = [{ type: "function", function: { name: "mcp__github.create_issue", description: "Open an issue", parameters: { type: "object", properties: { title: { type: "string" } } } } }];
    const t = toAtif(session, compacted(), { systemPrompt: `You are a coding agent. Deploy key: ${KEY}`, toolDefinitions: tools });
    assert.deepEqual(validateAtif(t), []);
    assert.equal(t.steps[0]!.source, "system");
    assert.deepEqual(t.steps[0]!.extra, { coding_sh: { kind: "system_prompt" } });
    assert.deepEqual(t.agent.tool_definitions, tools);

    const x = toOpenAI(t);
    assert.deepEqual(validateOpenAI(x), []);
    assert.deepEqual(x.messages[0], { role: "system", content: "You are a coding agent. Deploy key: [redacted:anthropic-key]" });
    assert.equal(x.messages[1]!.role, "user");
    assert.deepEqual(x.tools, [{ type: "function", function: { name: "mcp__github_create_issue", description: "Open an issue", parameters: { type: "object", properties: { title: { type: "string" } } } } }]);
    // The compaction comes after the system message: its index counts it.
    assert.deepEqual((x.metadata.compactions as { message_index: number }[])[0]!.message_index, 4);

    // Metadata mode keeps neither.
    const meta = toAtif(session, compacted(), { mode: "metadata", systemPrompt: "S", toolDefinitions: tools });
    assert.notEqual(meta.steps[0]!.source, "system");
    assert.equal(meta.agent.tool_definitions, undefined);
  });

  it("gives a call with no result a placeholder, repeated call ids a suffix, and drops empty steps and a last unanswered prompt", () => {
    const t: AtifTrajectory = {
      schema_version: "ATIF-v1.8",
      session_id: "t",
      agent: { name: "codex", version: "1" },
      steps: [
        { step_id: 1, source: "user", message: "List the files" },
        { step_id: 2, source: "agent", message: "", tool_calls: [{ tool_call_id: "c1", function_name: "shell", arguments: { command: "ls" } }], observation: { results: [{ source_call_id: "c1", content: "a.txt" }] } },
        { step_id: 3, source: "agent", message: "", tool_calls: [{ tool_call_id: "c1", function_name: "web.run", arguments: {} }] },
        { step_id: 4, source: "agent", message: " \n" },
        { step_id: 5, source: "user", message: " \t" },
        { step_id: 6, source: "agent", message: "One file: a.txt." },
        { step_id: 7, source: "user", message: "Thanks" },
      ],
    };
    const x = toOpenAI(t);
    assert.deepEqual(validateOpenAI(x), []);
    assert.deepEqual(x.messages, [
      { role: "user", content: "List the files" },
      { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: '{"command":"ls"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "a.txt" },
      { role: "assistant", tool_calls: [{ id: "c1_2", type: "function", function: { name: "web_run", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1_2", content: NO_RESULT },
      { role: "assistant", content: "One file: a.txt." },
    ]);
    assert.equal(x.metadata.tool_calls_without_result, 1);
    assert.equal(x.tools, undefined);
  });

  it("gives a subagent call with no result the subagent's last reply", () => {
    const sub: AtifTrajectory = {
      schema_version: "ATIF-v1.8",
      session_id: "kid",
      trajectory_id: "kid",
      agent: { name: "codex", version: "1" },
      steps: [
        { step_id: 1, source: "user", message: "Find the callers of f" },
        { step_id: 2, source: "agent", message: "Only b.ts calls f." },
        { step_id: 3, source: "agent", message: "  " },
      ],
    };
    const t: AtifTrajectory = {
      schema_version: "ATIF-v1.8",
      session_id: "t",
      agent: { name: "codex", version: "1" },
      steps: [
        { step_id: 1, source: "user", message: "Who calls f?" },
        { step_id: 2, source: "agent", message: "", tool_calls: [{ tool_call_id: "c1", function_name: "spawn_agent", arguments: {} }], observation: { results: [{ source_call_id: "c1", subagent_trajectory_ref: [{ trajectory_id: "kid", session_id: "kid" }] }] } },
        { step_id: 3, source: "agent", message: "b.ts." },
      ],
      subagent_trajectories: [sub],
    };
    const x = toOpenAI(t);
    assert.deepEqual(validateOpenAI(x), []);
    assert.deepEqual(x.messages[2], { role: "tool", tool_call_id: "c1", content: "Only b.ts calls f." });
    assert.equal(x.metadata.tool_calls_without_result, undefined);
  });

  it("leaves out what the agent said before the first prompt, counts it, and keeps the rest", () => {
    const t = toAtif(session, [
      ev("assistant.message", { text: "Picking up where we left off." }),
      ev("tool.start", { tool: "shell", toolUseId: "c0", input: { command: "git status" } }),
      ev("tool.end", { tool: "shell", toolUseId: "c0", ok: true, output: "clean" }),
      ev("user.message", { text: "Go on" }),
      ev("assistant.message", { text: "Done." }),
    ]);
    const x = toOpenAI(t);
    assert.deepEqual(validateOpenAI(x), []);
    assert.deepEqual(x.messages, [
      { role: "user", content: "Go on" },
      { role: "assistant", content: "Done." },
    ]);
    assert.equal(x.metadata.replies_before_prompt, 1);
    assert.equal(toOpenAI(toAtif(session, compacted())).metadata.replies_before_prompt, undefined);
  });

  it("counts the texts in its messages that are still previews", () => {
    const evs = compacted();
    const at = (kind: AgentEvent["kind"], i = 0) => evs.filter((e) => e.kind === kind)[i]!.id;
    const cut = new Map([
      [at("user.message"), ["text"]],
      [at("assistant.message"), ["text"]],
      [at("tool.start"), ["input"]],
      [at("tool.end"), ["output"]],
      // The copied summary is cut too, but it has no message: ATIF counts it, the chat example does not.
      [at("user.message", 1), ["text"]],
    ]);
    const t = toAtif(session, evs, { cut });
    assert.equal((t.extra!.coding_sh as { cut_fields?: number }).cut_fields, 5);
    const x = toOpenAI(t);
    assert.deepEqual(validateOpenAI(x), []);
    assert.equal(x.metadata.cut_fields, 4);
    assert.equal(toOpenAI(toAtif(session, evs)).metadata.cut_fields, undefined);
  });
});

describe("functionName", () => {
  it("keeps A-Z a-z 0-9 _ - and at most 64 characters; a longer name ends in a hash of the whole name", () => {
    assert.equal(functionName("Bash"), "Bash");
    assert.equal(functionName("mcp__fs.read file"), "mcp__fs_read_file");
    assert.equal(functionName("x".repeat(64)), "x".repeat(64));
    const long = functionName("x".repeat(80));
    assert.match(long, /^x{55}_[0-9a-f]{8}$/);
    assert.equal(functionName("x".repeat(80)), long);
    assert.notEqual(functionName(`${"x".repeat(79)}y`), long);
    assert.equal(functionName(""), "tool");
  });
});

describe("functionNames", () => {
  // Two MCP tool names that share their first 64 characters, and two that differ only in a character OpenAI does not accept.
  const a = `mcp__docs__${"search_".repeat(10)}pages`;
  const b = `mcp__docs__${"search_".repeat(10)}sites`;
  const names = [a, b, "web.run", "web_run"];

  it("gives names that would come out the same a hash each; one that nothing shares keeps its plain form", () => {
    const m = functionNames([...names, "Bash"]);
    const out = names.map((n) => m.get(n)!);
    assert.equal(new Set(out).size, 4);
    for (const n of out) assert.match(n, /^[A-Za-z0-9_-]{1,64}$/);
    assert.equal(m.get("Bash"), "Bash");
    assert.deepEqual(functionNames(["web.run", "Bash"]), new Map([["web.run", "web_run"], ["Bash", "Bash"]]));
  });

  it("names each tool call as its tool in the tools list", () => {
    const t: AtifTrajectory = {
      schema_version: "ATIF-v1.8",
      session_id: "t",
      agent: { name: "codex", version: "1", tool_definitions: names.map((name) => ({ type: "function", function: { name, parameters: { type: "object" } } })) },
      steps: [
        { step_id: 1, source: "user", message: "Search the docs" },
        { step_id: 2, source: "agent", message: "", tool_calls: names.map((n, i) => ({ tool_call_id: `c${i}`, function_name: n, arguments: {} })), observation: { results: names.map((_, i) => ({ source_call_id: `c${i}`, content: "ok" })) } },
        { step_id: 3, source: "agent", message: "Found it." },
      ],
    };
    const x = toOpenAI(t);
    assert.deepEqual(validateOpenAI(x), []);
    const tools = x.tools!.map((d) => d.function.name);
    assert.equal(new Set(tools).size, 4);
    const call = x.messages[1]!;
    assert.equal(call.role, "assistant");
    assert.deepEqual(call.role === "assistant" ? call.tool_calls!.map((c) => c.function.name) : [], tools);
  });
});

describe("openAITool", () => {
  const parameters = { type: "object", properties: { path: { type: "string" } } };
  const want = { type: "function", function: { name: "Read", description: "Read a file", parameters } };
  it("reads the Anthropic, Responses and Chat Completions shapes", () => {
    assert.deepEqual(openAITool({ name: "Read", description: "Read a file", input_schema: parameters }), want);
    assert.deepEqual(openAITool({ type: "function", name: "Read", description: "Read a file", parameters }), want);
    assert.deepEqual(openAITool(want), want);
    assert.deepEqual(openAITool({ name: "Read", input_schema: parameters }), { type: "function", function: { name: "Read", parameters } });
  });
  it("has none for a tool with no name or no JSON schema (a server tool)", () => {
    assert.equal(openAITool({ type: "web_search_20250305", name: "web_search" }), undefined);
    assert.equal(openAITool({ input_schema: parameters }), undefined);
    assert.equal(openAITool("Read"), undefined);
  });
});
