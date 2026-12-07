import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { claudeCode } from "../../src/adapters/claude-code.ts";
import { applyPricing, pricesFor } from "../../src/core/pricing.ts";
import { createRedactor } from "../../src/core/redact.ts";
import { buildSession } from "../../src/core/sessions.ts";
import { parseToml } from "../../src/core/toml.ts";
import type { AgentEvent, EvalTask, Session } from "../../src/core/types.ts";
import { ATIF_VERSION, atifFromStore, toAtif, type AtifTrajectory } from "../../src/eval/atif.ts";
import { exportHarbor, harborTaskName } from "../../src/eval/task.ts";
import { assertGolden, collect, FIXTURES, testCtx } from "../adapters/_helpers.ts";
import { BUGGY, FakeSnapshots, MemBlobs, MemIndex, tempDir } from "../helpers-eval.ts";
import { validateAtif } from "./_atif.ts";

const SID = "11111111-2222-4333-8444-555555555555";
const CHILD = `${SID}:sub:abc123`;

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** The claude-code backfill golden (a real transcript capture) as stored events. */
function golden(): AgentEvent[] {
  const raw = JSON.parse(readFileSync(join(FIXTURES, "claude-code/golden/backfill.golden.json"), "utf8")) as Omit<AgentEvent, "v" | "agent">[];
  return raw.map((e) => ({ v: 0, agent: "claude-code", ...e }) as AgentEvent);
}

function sessions(events: readonly AgentEvent[]): { root: Session; child: Session } {
  const stats = { events: 0, turns: 2, toolCalls: 4, toolErrors: 1, filesChanged: 1, testsPassed: 3, testsFailed: 1 };
  const root: Session = { id: SID, agent: "claude-code", agentVersion: "2.1.300", model: "claude-opus-4-5", cwd: "/work/demo", startedAt: Math.min(...events.filter((e) => e.sessionId === SID).map((e) => e.ts)), stats, flags: ["compaction"] };
  const child: Session = { id: CHILD, agent: "claude-code", agentVersion: "2.1.300", startedAt: events.find((e) => e.sessionId === CHILD)!.ts, stats: { ...stats, turns: 1 }, flags: [], parent: { sessionId: SID, subagentId: "abc123", type: "Explore" } };
  return { root, child };
}

describe("toAtif", () => {
  const events = golden();
  const { root, child } = sessions(events);
  const children = new Map([[CHILD, { session: child, events: events.filter((e) => e.sessionId === CHILD) }]]);
  const t = toAtif(root, events.filter((e) => e.sessionId === SID), { children });

  it("matches the golden trajectory of the claude-code capture", () => {
    assertGolden("../eval/atif-claude-code.golden.json", t);
  });

  it("is ATIF-v1.8: sequential steps, one observation per tool call, prompt ≥ cached tokens, nothing outside the field lists", () => {
    assert.equal(t.schema_version, ATIF_VERSION);
    assert.equal(ATIF_VERSION, "ATIF-v1.8");
    assert.deepEqual(validateAtif(t), []);
    assert.deepEqual(t.steps.map((s) => s.step_id), t.steps.map((_, i) => i + 1));
    for (const s of t.steps) {
      const calls = (s.tool_calls ?? []).map((c) => c.tool_call_id);
      const results = (s.observation?.results ?? []).map((r) => r.source_call_id);
      assert.deepEqual(results, calls, `step ${s.step_id}: one observation result per tool call, in order`);
      if (s.metrics?.prompt_tokens !== undefined) assert.ok(s.metrics.prompt_tokens >= (s.metrics.cached_tokens ?? 0), `step ${s.step_id}`);
    }
    assert.deepEqual(t.steps.map((s) => s.source), ["user", "agent", "agent", "agent", "agent", "agent", "system", "user", "agent"]);
    assert.equal(t.steps[1]!.message, "I'll create sum.js.");
    assert.deepEqual(t.steps[1]!.metrics, { prompt_tokens: 9700, completion_tokens: 90, cached_tokens: 8000, extra: { coding_sh: { cache_write_tokens: 500 } } });
    assert.equal(t.steps[2]!.observation!.results[0]!.content!.startsWith("Error: Exit code 1"), true);
    assert.equal(t.final_metrics!.total_steps, t.steps.length);
  });

  it("embeds the subagent's trajectory under the Agent call's ref", () => {
    const agentCall = t.steps.find((s) => s.tool_calls?.some((c) => c.function_name === "Agent"))!;
    const ref = agentCall.observation!.results.find((r) => r.subagent_trajectory_ref)!.subagent_trajectory_ref![0]!;
    assert.equal(ref.trajectory_id, CHILD);
    assert.equal(t.subagent_trajectories?.length, 1);
    const sub = t.subagent_trajectories![0]!;
    assert.equal(sub.trajectory_id, ref.trajectory_id);
    assert.equal(sub.steps[0]!.message, "List files that import sum.js");
    assert.equal(sub.agent.model_name, "claude-haiku-4-5");
    // Without the child events: the ref stays, nothing is embedded.
    const flat = toAtif(root, events.filter((e) => e.sessionId === SID));
    assert.equal(flat.subagent_trajectories, undefined);
    assert.deepEqual(validateAtif(flat), []);
  });

  it("redacts secrets, and drops text in metadata mode", () => {
    const key = ["sk-ant-api03-", "A".repeat(90), "AA"].join("");
    const evs: AgentEvent[] = [
      { id: "u", v: 0, sessionId: "s", ts: 1, agent: "codex", kind: "user.message", payload: { text: `use ${key}` } },
      { id: "t", v: 0, sessionId: "s", ts: 2, agent: "codex", kind: "tool.start", payload: { tool: "shell", toolUseId: "c1", input: ["bash", "-lc", `curl -H ${key}`] } },
      { id: "e", v: 0, sessionId: "s", ts: 3, agent: "codex", kind: "tool.end", payload: { tool: "shell", toolUseId: "c1", ok: true, output: "ok" } },
    ];
    const s: Session = { id: "s", agent: "codex", startedAt: 1, stats: { events: 3, turns: 1, toolCalls: 1, toolErrors: 0, filesChanged: 0 }, flags: [] };
    const full = JSON.stringify(toAtif(s, evs));
    assert.ok(!full.includes(key));
    assert.match(full, /\[redacted:anthropic-key\]/);
    const meta = toAtif(s, evs, { mode: "metadata" });
    assert.equal(meta.steps[0]!.message, "");
    assert.deepEqual(meta.steps[1]!.tool_calls![0]!.arguments, {});
    assert.deepEqual(validateAtif(meta), []);
    // A session with no messages still has one step.
    assert.deepEqual(toAtif(s, []).steps.map((x) => x.source), ["system"]);
  });

  it("atifFromStore loads subagents from the index", async () => {
    const index = new MemIndex();
    await index.upsertSession(root);
    await index.upsertSession(child);
    await index.putEvents(events);
    const fromStore = await atifFromStore(index, SID);
    assert.deepEqual(fromStore, t);
  });

  it("puts the system prompt and tools on the root trajectory only", () => {
    const tools = [{ type: "function", function: { name: "Read", parameters: { type: "object" } } }];
    const withPrompt = toAtif(root, events.filter((e) => e.sessionId === SID), { children, systemPrompt: "You are Claude Code.", toolDefinitions: tools });
    assert.deepEqual(validateAtif(withPrompt), []);
    assert.deepEqual(withPrompt.steps.map((s) => s.source), ["system", ...t.steps.map((s) => s.source)]);
    assert.equal(withPrompt.steps[0]!.message, "You are Claude Code.");
    assert.deepEqual(withPrompt.agent.tool_definitions, tools);
    const sub = withPrompt.subagent_trajectories![0]!;
    assert.equal(sub.steps[0]!.source, "user");
    assert.equal(sub.agent.tool_definitions, undefined);
    // Without them, nothing changes.
    assert.equal(t.agent.tool_definitions, undefined);
  });

  it("cuts tool outputs at 16,000 characters unless obsMax says otherwise", () => {
    const long = `${"x".repeat(20_000)}END`;
    const evs: AgentEvent[] = [
      { id: "u", v: 0, sessionId: "s", ts: 1, agent: "codex", kind: "user.message", payload: { text: "Print it" } },
      { id: "t", v: 0, sessionId: "s", ts: 2, agent: "codex", kind: "tool.start", payload: { tool: "shell", toolUseId: "c1", input: { command: "cat big.txt" } } },
      { id: "e", v: 0, sessionId: "s", ts: 3, agent: "codex", kind: "tool.end", payload: { tool: "shell", toolUseId: "c1", ok: true, output: long } },
    ];
    const s: Session = { id: "s", agent: "codex", startedAt: 1, stats: { events: 3, turns: 1, toolCalls: 1, toolErrors: 0, filesChanged: 0 }, flags: [] };
    const output = (x: AtifTrajectory) => x.steps[1]!.observation!.results[0]!.content!;
    assert.ok(output(toAtif(s, evs)).length < 16_100);
    assert.ok(!output(toAtif(s, evs)).includes("END"));
    assert.equal(output(toAtif(s, evs, { obsMax: Infinity })), long);
  });
});

describe("toAtif redaction", () => {
  const key = ["sk-ant-api03-", "A".repeat(90), "AA"].join("");
  const ev = (id: string, kind: AgentEvent["kind"], payload: Record<string, unknown>, ts: number): AgentEvent => ({ id, v: 0, sessionId: "s", ts, agent: "codex", kind, payload });
  const s: Session = {
    id: "s",
    agent: "codex",
    provider: `gateway ${key}`,
    startedAt: 1,
    stats: { events: 5, turns: 1, toolCalls: 1, toolErrors: 0, filesChanged: 0 },
    flags: [],
    repo: { root: `/work/${key}`, head: `head ${key}`, branch: `deploy/${key}` },
  };
  const evs = [
    ev("u", "user.message", { text: "Deploy it" }, 1),
    ev("c", "llm.call", { model: "gpt-5", messageId: "m1", provider: `proxy ${key}`, stopReason: `stop ${key}`, error: `401 for ${key}` }, 2),
    ev("a", "assistant.message", { text: "Deploying.", messageId: "m1" }, 3),
    ev("t", "tool.start", { tool: "deploy", toolUseId: "c1", server: `vault ${key}`, input: {} }, 4),
    ev("e", "tool.end", { tool: "deploy", toolUseId: "c1", ok: true, output: "done" }, 5),
  ];

  it("redacts every string it writes: the model call's provider, stop reason and error, a tool's server, the repo, the tool definitions", () => {
    const tools = [{ type: "function", function: { name: "deploy", description: `Deploys with ${key}`, parameters: { type: "object" } } }];
    const t = toAtif(s, evs, { toolDefinitions: tools });
    assert.deepEqual(validateAtif(t), []);
    const all = JSON.stringify(t);
    assert.ok(!all.includes(key), all);
    const step = t.steps.find((x) => x.tool_calls)!;
    assert.deepEqual(step.extra!.coding_sh, { event_id: "c", provider: "proxy [redacted:anthropic-key]", stopReason: "stop [redacted:anthropic-key]", error: "401 for [redacted:anthropic-key]" });
    assert.equal((step.tool_calls![0]!.extra!.coding_sh as { server: string }).server, "vault [redacted:anthropic-key]");
    assert.deepEqual((t.extra!.coding_sh as { repo: unknown }).repo, { root: "/work/[redacted:anthropic-key]", head: "head [redacted:anthropic-key]", branch: "deploy/[redacted:anthropic-key]" });
    assert.equal((t.agent.tool_definitions![0]!.function as { description: string }).description, "Deploys with [redacted:anthropic-key]");
    // The caller's tool definitions are not changed.
    assert.equal(tools[0]!.function.description, `Deploys with ${key}`);
  });

  it("redacts with the caller's rules, in the subagent trajectories too", () => {
    const child: Session = { id: "kid", agent: "codex", startedAt: 1, stats: { events: 2, turns: 1, toolCalls: 0, toolErrors: 0, filesChanged: 0 }, flags: [], parent: { sessionId: "s" } };
    const spawn = [
      ev("u", "user.message", { text: "Ask the helper" }, 1),
      ev("t", "tool.start", { tool: "spawn_agent", toolUseId: "c1", input: { prompt: "Find callers" } }, 2),
      ev("sp", "subagent.start", { toolUseId: "c1", childSessionId: "kid" }, 3),
      ev("e", "tool.end", { tool: "spawn_agent", toolUseId: "c1", ok: true, output: "started" }, 4),
    ];
    const kid = [
      { ...ev("k1", "user.message", { text: "Find callers" }, 5), sessionId: "kid" },
      { ...ev("k2", "assistant.message", { text: "ticket-4821 is open" }, 6), sessionId: "kid" },
    ];
    const t = toAtif(s, spawn, { children: new Map([["kid", { session: child, events: kid }]]), redactor: createRedactor({ redact: ["secrets"], patterns: ["ticket-\\d+"] }) });
    assert.equal(t.subagent_trajectories?.[0]?.steps[1]?.message, "[redacted:pattern] is open");
  });

  it("marks a text that is still a preview and counts it in cut_fields", () => {
    const cut = new Map([
      ["u", ["text"]],
      ["a", ["text"]],
      ["t", ["input"]],
      ["e", ["output"]],
    ]);
    const t = toAtif(s, evs, { cut });
    assert.deepEqual(validateAtif(t), []);
    const marks = (o: { extra?: Record<string, unknown> } | undefined) => (o?.extra?.coding_sh as { cut?: boolean } | undefined)?.cut;
    const step = t.steps.find((x) => x.tool_calls)!;
    assert.deepEqual([marks(t.steps[0]), marks(step), marks(step.tool_calls![0]), marks(step.observation!.results[0])], [true, true, true, true]);
    assert.equal((t.extra!.coding_sh as { cut_fields?: number }).cut_fields, 4);
    // Nothing cut: no marks, no count.
    const whole = toAtif(s, evs);
    assert.equal((whole.extra!.coding_sh as { cut_fields?: number }).cut_fields, undefined);
    assert.ok(!JSON.stringify(whole).includes('"cut"'));
  });
});

describe("toAtif with an advisor call", () => {
  it("adds the advisor's tokens and cost to the executor's step, which keeps its tool calls", async () => {
    // scripts/e2e/claude-advisor-capture.mjs: the response that calls Read consulted the advisor
    // (claude-fable-5-2, 75,646 input and 7,014 output tokens); the next one ends the turn.
    const prev = process.env.CLAUDE_CONFIG_DIR;
    try {
      process.env.CLAUDE_CONFIG_DIR = join(FIXTURES, "claude-code", "advisor", "config");
      const events = applyPricing(await collect(claudeCode.backfill!(testCtx().ctx)), pricesFor());
      const s = buildSession(events);
      const t = toAtif(s, events);
      assert.deepEqual(validateAtif(t), []);
      const shape = t.steps.map((x) => [x.source, x.model_name, (x.tool_calls ?? []).map((c) => c.function_name)]);
      assert.deepEqual(shape, [["user", undefined, []], ["agent", "claude-sonnet-4-5", ["Read"]], ["agent", "claude-sonnet-4-5", []]]);
      const step = t.steps[1]!;
      assert.equal(step.llm_call_count, 2);
      assert.equal(step.metrics!.prompt_tokens, 120 + 75_646);
      assert.equal(step.metrics!.completion_tokens, 30 + 7_014);
      const advisorUsd = (75_646 * 8 + 7_014 * 40) / 1e6;
      assert.ok(Math.abs(step.metrics!.cost_usd! - 0.00081 - advisorUsd) < 1e-9);
      assert.equal(t.steps[2]!.llm_call_count, 1);
      // The trajectory's totals are the session's.
      assert.equal(t.final_metrics!.total_prompt_tokens, s.stats.usage!.inputTokens);
      assert.ok(Math.abs(t.final_metrics!.total_cost_usd! - s.stats.usage!.costUsd!) < 1e-9);
      const calls = (step.extra!.coding_sh as { advisor_calls?: { model_name?: string }[] }).advisor_calls;
      assert.deepEqual(calls?.map((c) => c.model_name), ["claude-fable-5-2"]);
    } finally {
      process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });
});

describe("exportHarbor 1.4", () => {
  it("writes task.toml schema 1.4 with an explicit shared verifier, and the trajectory under solution/", async () => {
    const blobs = new MemBlobs();
    const git = new FakeSnapshots().add("start", BUGGY);
    const task: EvalTask = {
      id: "task_0123456789abcdef",
      name: "Fix add & mul!",
      status: "validated",
      sourceSessionId: SID,
      start: { repoRoot: "/work/demo", snapshot: "start", head: "h" },
      instruction: "fix add and mul\nboth are wrong",
      setup: ["npm ci"],
      verifier: { command: "node test/add.test.js", hiddenFiles: {}, timeoutMs: 120_000 },
      referencePatch: await blobs.put("diff --git a/x b/x\n"),
      tags: ["from-session"],
      createdAt: 0,
    };
    const dir = await tempDir();
    dirs.push(dir);
    const events = golden();
    const trajectory = toAtif(sessions(events).root, events);
    await exportHarbor(task, dir, blobs, { git, trajectory });
    const toml = parseToml(await readFile(join(dir, "task.toml"), "utf8"));
    assert.equal(toml.schema_version, "1.4");
    assert.equal(toml.version, undefined);
    assert.deepEqual(toml.task, { name: "coding-sh/fix-add-mul", description: "fix add and mul", keywords: ["from-session"] });
    assert.match(String((toml.task as Record<string, unknown>).name), /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
    assert.deepEqual(toml.verifier, { timeout_sec: 120, environment_mode: "shared" });
    assert.deepEqual(JSON.parse(await readFile(join(dir, "solution/trajectory.json"), "utf8")), JSON.parse(JSON.stringify(trajectory)));
    assert.equal(harborTaskName({ id: "task_x", name: "..." }), "coding-sh/task_x");
    assert.equal(harborTaskName({ id: "task_x", name: "a..b" }), "coding-sh/a.b");

    // Harbor's own loader (TaskConfig) and trajectory validator, when harbor is installed (CODING_SH_HARBOR_PYTHON=<python with harbor>).
    const py = process.env.CODING_SH_HARBOR_PYTHON;
    if (py && spawnSync(py, ["-c", "import harbor"]).status === 0) {
      const script = join(dir, "check.py");
      await writeFile(
        script,
        [
          "import json, sys",
          "from harbor.models.task.config import TaskConfig",
          "from harbor.models.trajectories import Trajectory",
          "cfg = TaskConfig.model_validate_toml(open(sys.argv[1]).read())",
          "assert cfg.schema_version == '1.4' and cfg.verifier.environment_mode.value == 'shared', cfg",
          "Trajectory.model_validate(json.load(open(sys.argv[2])))",
          "print('ok')",
        ].join("\n"),
      );
      assert.equal(execFileSync(py, [script, join(dir, "task.toml"), join(dir, "solution/trajectory.json")], { encoding: "utf8" }).trim(), "ok");
    }
  });

  it("leaves out timestamps that fall outside the Date range and keeps the other steps intact", () => {
    const s: Session = {
      id: "s-far",
      agent: "claude-code",
      startedAt: 8.64e15 + 1,
      endedAt: 1e300,
      flags: [],
      stats: { events: 4, turns: 1, toolCalls: 0, toolErrors: 0, filesChanged: 0 },
    };
    const evs: AgentEvent[] = [
      { id: "e1", v: 0, sessionId: "s-far", ts: -8.64e15 - 1, agent: "claude-code", kind: "user.message", payload: { text: "hi" } },
      { id: "e2", v: 0, sessionId: "s-far", ts: 1e300, agent: "claude-code", kind: "llm.call", model: "claude-opus-4-5", payload: { messageId: "m1" } },
      { id: "e3", v: 0, sessionId: "s-far", ts: 1e300, agent: "claude-code", kind: "context.compact", payload: { trigger: "auto" } },
      { id: "e4", v: 0, sessionId: "s-far", ts: Date.parse("2026-11-01T10:00:00Z"), agent: "claude-code", kind: "user.message", payload: { text: "next" } },
    ];
    const out = toAtif(s, evs);
    assert.deepEqual(validateAtif(out), []);
    assert.equal(out.steps.length, 4);
    assert.equal("timestamp" in out.steps[0]!, false);
    assert.equal(out.steps[1]!.timestamp, "2026-11-01T10:00:00.000Z");
    assert.equal("timestamp" in out.steps[2]!, false);
    assert.equal("timestamp" in out.steps[3]!, false);
    const meta = (out.extra as { coding_sh: Record<string, unknown> }).coding_sh;
    assert.equal("started_at" in meta, false);
    assert.equal("ended_at" in meta, false);
  });
});
