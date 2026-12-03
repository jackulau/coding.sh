// Trial vs user fan-out separation (F4), CODING_SH_TRIAL / CODING_SH_SCOPE propagation,
// fan-out grouping in `work` with WorkRun rollups, and linear supersede() (F9).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ADAPTERS, claudeCode } from "../../src/adapters/index.ts";
import * as workCmd from "../../src/cli/commands/work.ts";
import { defaultConfig } from "../../src/core/config.ts";
import { isFailureFlag } from "../../src/core/failure-flags.ts";
import { computeImpact } from "../../src/core/impact.ts";
import { ingest } from "../../src/core/ingest.ts";
import { createRedactor } from "../../src/core/redact.ts";
import { latestSession } from "../../src/core/session-ref.ts";
import { buildSession, failureFlags, FLAGS } from "../../src/core/sessions.ts";
import { scrubSpoolFile } from "../../src/core/spool-scrub.ts";
import { isTrialEnv, isTrialSession, MAX_SCOPE_LEN, normalizeScopeEnv, RUN_TRIAL_FLAG } from "../../src/core/trials.ts";
import type { AgentEvent, IndexStore, RunResult, Session, SpoolLine } from "../../src/core/types.ts";
import { buildWorkQueue, fanoutRunKey, groupWorkItems, loadWorkSessions, STALL_MS, workItemId, workJson } from "../../src/core/work.ts";
import type { ExperimentResult } from "../../src/datasets/types.ts";
import { readScope } from "../../src/improve/report.ts";
import { findSessions } from "../../src/query/run.ts";
import { parseWhere } from "../../src/query/where.ts";
import { distill } from "../../src/refine/distill.ts";
import { matchSpawnedParent } from "../../src/spool/spawned-match.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { runAgentTrial } from "../../src/toolevals/drivers/agent.ts";
import { runModelLoop } from "../../src/toolevals/model/loop.ts";
import type { Sandbox as ToolSandbox } from "../../src/toolevals/sandbox.ts";
import type { ToolTask } from "../../src/toolevals/types.ts";
import { workShow } from "../../src/viewer/work.ts";
import { runWorkflowExperiment } from "../../src/workflows/experiment.ts";
import { replayWorkflow } from "../../src/workflows/replay.ts";
import { WorkflowStore } from "../../src/workflows/store.ts";
import type { WorkflowDriver } from "../../src/workflows/types.ts";
import { runCmd, sandbox } from "../cli/_cmd.ts";

const NOW = Date.now();
const MIN = 60_000;

function mkSession(id: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    agent: "claude-code",
    cwd: "/work/demo",
    repo: { root: "/work/demo", head: "abc", branch: "main" },
    title: `task ${id}`,
    startedAt: NOW - 10 * MIN,
    endedAt: NOW - 5 * MIN,
    stats: { events: 4, turns: 1, toolCalls: 2, toolErrors: 0, filesChanged: 0 },
    flags: [],
    ...extra,
  };
}

function mkRun(id: string): RunResult {
  return {
    id,
    taskId: "t1",
    bundleId: "b1",
    attempt: 1,
    pass: true,
    verifierExit: 0,
    agent: { exitCode: 0, durationMs: 100, stdoutTail: "", stderrTail: "", timedOut: false },
    startedAt: NOW - 10 * MIN,
    endedAt: NOW - 9 * MIN,
  };
}

function mkExp(id: string): ExperimentResult {
  return {
    id,
    name: "exp",
    dataset: { id: "ds1", name: "ds", version: "1" },
    task: { kind: "command", ref: "echo ok" },
    graders: [],
    trials: 1,
    createdAt: NOW - 10 * MIN,
    finishedAt: NOW - 9 * MIN,
    runs: [],
    summary: { n: 0, cases: 0, passed: 0, errors: 0, passRate: { p: 0, lo: 0, hi: 0 }, ciMethod: "wilson", graders: [], latencyMs: { mean: 0, median: 0, p90: 0, max: 0 } },
  };
}

describe("CODING_SH_TRIAL & CODING_SH_SCOPE propagation", () => {
  it("ingest carries line.trial and line.scope to event payload and folds run:trial as a non-failure tag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "csh-trial-ingest-"));
    try {
      const spool = join(dir, "spool", "claude-code");
      mkdirSync(spool, { recursive: true });
      const lines: SpoolLine[] = [
        {
          v: 0,
          agent: "claude-code",
          event: "SessionStart",
          ts: NOW - 60_000,
          pid: 10,
          cwd: "/work/demo",
          runId: "exp_42",
          trial: true,
          scope: "suite/smoke",
          raw: { session_id: "s-trial", cwd: "/work/demo", source: "startup" },
        },
        {
          v: 0,
          agent: "claude-code",
          event: "UserPromptSubmit",
          ts: NOW - 59_000,
          pid: 10,
          cwd: "/work/demo",
          runId: "exp_42",
          trial: true,
          scope: "suite/smoke",
          raw: { session_id: "s-trial", cwd: "/work/demo", prompt: "Fix bug" },
        },
        {
          v: 0,
          agent: "claude-code",
          event: "SessionStart",
          ts: NOW - 50_000,
          pid: 11,
          cwd: "/work/demo",
          runId: "fleet-7",
          scope: "pr-batch",
          raw: { session_id: "s-fanout", cwd: "/work/demo", source: "startup" },
        },
        {
          v: 0,
          agent: "claude-code",
          event: "UserPromptSubmit",
          ts: NOW - 49_000,
          pid: 11,
          cwd: "/work/demo",
          runId: "fleet-7",
          scope: "pr-batch",
          raw: { session_id: "s-fanout", cwd: "/work/demo", prompt: "Audit file" },
        },
      ];
      writeFileSync(join(spool, "2026-12-03.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      const index = new MemoryIndexStore();
      const blobs = new MemoryBlobStore();
      const cfg = defaultConfig({ HOME: dir, CODING_SH_HOME: dir });
      cfg.snapshot.enabled = false;
      await ingest({ config: cfg, index, blobs, adapters: new Map(ADAPTERS.map((a) => [a.id, a])), spoolDir: join(dir, "spool"), lock: false, env: { HOME: dir, CODING_SH_HOME: dir } });

      const trialSession = await index.getSession("s-trial");
      const fanoutSession = await index.getSession("s-fanout");
      assert.ok(trialSession, "trial session stored");
      assert.ok(fanoutSession, "fanout session stored");
      assert.equal(trialSession.runId, "exp_42");
      assert.ok(trialSession.flags.includes(FLAGS.runTrial), `expected ${RUN_TRIAL_FLAG} in ${JSON.stringify(trialSession.flags)}`);
      assert.equal(isFailureFlag(FLAGS.runTrial), false);
      assert.deepEqual(failureFlags(trialSession.flags), []);
      const trialStart = (await index.listEvents("s-trial")).find((e) => e.kind === "session.start")!;
      assert.equal(trialStart.payload.trial, true);
      assert.equal(trialStart.payload.scope, "suite/smoke");

      assert.equal(fanoutSession.runId, "fleet-7");
      assert.equal(fanoutSession.flags.includes(FLAGS.runTrial), false);
      const fanoutStart = (await index.listEvents("s-fanout")).find((e) => e.kind === "session.start")!;
      assert.equal(fanoutStart.payload.trial, undefined);
      assert.equal(fanoutStart.payload.scope, "pr-batch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("buildSession folds run:trial from any event with payload.trial === true", () => {
    const ev: AgentEvent = { id: "e1", v: 0, sessionId: "s1", ts: NOW, agent: "claude-code", kind: "user.message", payload: { text: "hi", trial: true } };
    const s = buildSession([ev]);
    assert.ok(s.flags.includes("run:trial"));
    assert.equal(isTrialSession(s), true);
  });

  it("toolevals agent driver exports CODING_SH_TRIAL alongside CODING_SH_RUN_ID", async () => {
    let seenEnv: Record<string, string> | undefined;
    const sb: ToolSandbox = {
      root: "/tmp/sb",
      work: "/tmp/sb/work",
      home: "/tmp/sb/home",
      bin: "/tmp/sb/bin",
      hidden: "/tmp/sb/hidden",
      tapLog: "/tmp/sb/tap.jsonl",
      env: { PATH: "/tmp/sb/bin" },
      checkBin: "/tmp/sb/checkbin",
      vars: {},
      toolEnv: {},
    };
    const task: ToolTask = {
      id: "t1",
      target: "cli",
      split: "dev",
      tags: [],
      instruction: "run it",
      setup: { commands: [], files: {}, env: {} },
      checks: [],
      budget: {},
      status: "validated",
      source: "test.yaml",
    };
    await runAgentTrial({
      adapter: {
        ...claudeCode,
        overlay: undefined,
        run: async (spec) => {
          seenEnv = spec.env;
          return { exitCode: 0, durationMs: 1, stdoutTail: "", stderrTail: "", timedOut: false };
        },
      },
      driver: { kind: "agent", agent: "claude-code" },
      task,
      sandbox: sb,
      blobs: new MemoryBlobStore(),
      trialId: "exp_99:t1:3",
      trial: 3,
    });
    assert.equal(seenEnv?.CODING_SH_RUN_ID, "exp_99:t1:3");
    assert.equal(seenEnv?.CODING_SH_TRIAL, "3");
  });
});

describe("trial predicate parity across SQLite and Memory", () => {
  async function seedAll(index: IndexStore): Promise<void> {
    await index.putRun(mkRun("legacy_run_1"));
    await index.putExperiment!(mkExp("legacy_exp_1"));
    const rows: Session[] = [
      mkSession("organic", { startedAt: NOW - 1 * MIN }),
      mkSession("fanout", { startedAt: NOW - 2 * MIN, runId: "fleet-1" }),
      mkSession("upper_bench", { startedAt: NOW - 2.5 * MIN, runId: "BENCH_audit" }),
      mkSession("tagged_trial", { startedAt: NOW - 3 * MIN, runId: "custom_1", flags: [FLAGS.runTrial] }),
      mkSession("legacy_run", { startedAt: NOW - 4 * MIN, runId: "legacy_run_1" }),
      mkSession("legacy_exp", { startedAt: NOW - 5 * MIN, runId: "legacy_exp_1" }),
      mkSession("bench_trial", { startedAt: NOW - 6 * MIN, runId: "bench_abc:c1:1" }),
    ];
    for (const s of rows) await index.upsertSession(s);
  }

  it("excludeTrials, is:trial, -is:trial, is:run, loadWorkSessions, and improve readScope match across SQLite and Memory (case-sensitive bench_)", async () => {
    const sqlite = await SqliteIndexStore.open(":memory:");
    const memory = new MemoryIndexStore();
    try {
      await seedAll(sqlite);
      await seedAll(memory);

      for (const [name, store] of [["sqlite", sqlite], ["memory", memory]] as const) {
        const nonTrials = (await store.listSessions({ excludeTrials: true })).map((s) => s.id);
        assert.deepEqual(nonTrials, ["organic", "fanout", "upper_bench"], `${name} excludeTrials`);

        const trials = (await findSessions(store, parseWhere("is:trial"))).sessions.map((s) => s.id);
        assert.deepEqual(trials, ["tagged_trial", "legacy_run", "legacy_exp", "bench_trial"], `${name} is:trial`);

        const negated = (await findSessions(store, parseWhere("-is:trial"))).sessions.map((s) => s.id);
        assert.deepEqual(negated, ["organic", "fanout", "upper_bench"], `${name} -is:trial`);

        const runs = (await findSessions(store, parseWhere("is:run"))).sessions.map((s) => s.id);
        assert.deepEqual(runs, ["fanout", "upper_bench", "tagged_trial", "legacy_run", "legacy_exp", "bench_trial"], `${name} is:run`);

        const workLoaded = (await loadWorkSessions(store, { since: 0 })).sessions.map((s) => s.id);
        assert.deepEqual(workLoaded, ["organic", "fanout", "upper_bench"], `${name} loadWorkSessions`);

        const improved = (await readScope(store, { since: 0 })).sessions.map((s) => s.id);
        assert.deepEqual(improved, ["organic", "fanout", "upper_bench"], `${name} improve readScope`);
      }
    } finally {
      await sqlite.close();
      await memory.close();
    }
  });
});

describe("fan-out grouping in work and F9 linear supersede()", () => {
  it("groups a 200-member fan-out into 1 compact WorkItem with stable id, subagent rollup, external orchestrator, and work show lookup", async () => {
    const orch = mkSession("orch", { startedAt: NOW - 120 * MIN, endedAt: NOW - 2 * MIN, title: "Coordinate fleet" });
    const members: Session[] = [];
    for (let i = 0; i < 200; i++) {
      const id = `agent-${String(i).padStart(3, "0")}`;
      const base: Partial<Session> = {
        runId: "fleet-200",
        title: `worker ${i}`,
        parent: { sessionId: "orch", type: "harness" },
        startedAt: NOW - (100 - (i % 50)) * MIN,
      };
      if (i < 3) {
        // 3 blocked on permission
        members.push(mkSession(id, { ...base, endedAt: undefined, stats: { events: 4, turns: 1, toolCalls: 2, toolErrors: 0, filesChanged: 0, waiting: { kind: "permission", at: NOW - 5 * MIN, toolUseId: `t-${i}` } } }));
      } else if (i < 7) {
        // 4 failed on API stall
        members.push(mkSession(id, { ...base, flags: [FLAGS.apiStall], stats: { events: 4, turns: 1, toolCalls: 2, toolErrors: 0, filesChanged: 0, llmErrors: { count: 3, unresolved: true, lastStatusCode: 529 } } }));
      } else if (i < 10) {
        // 3 stalled mid-turn (past STALL_MS)
        members.push(mkSession(id, { ...base, startedAt: NOW - STALL_MS - 5 * MIN, endedAt: undefined }));
      } else if (i < 15) {
        // 5 actively running
        members.push(mkSession(id, { ...base, startedAt: NOW - 2 * MIN, endedAt: undefined }));
      } else {
        // 185 done
        members.push(mkSession(id, { ...base, stats: { events: 4, turns: 1, toolCalls: 2, toolErrors: 0, filesChanged: i === 15 ? 2 : 0 } }));
      }
    }
    // Add 5 subagents under fan-out members (some inheriting runId, some without): they must roll up, not inflate run.agents.
    const subs: Session[] = [
      mkSession("agent-015:sub:1", { runId: "fleet-200", parent: { sessionId: "agent-015" }, title: "sub 1" }),
      mkSession("agent-016:sub:1", { parent: { sessionId: "agent-016" }, title: "sub 2" }),
      mkSession("agent-017:sub:1", { runId: "fleet-200", parent: { sessionId: "agent-017" }, title: "sub 3" }),
    ];

    // Stable item id from member #1 onward
    const single = buildWorkQueue([members[0]!], { all: true, now: NOW });
    assert.equal(single.items.length, 1);
    assert.equal(single.items[0]!.id, workItemId(fanoutRunKey("fleet-200")));

    // Full 200-agent fan-out + 3 subagents + external orchestrator = 2 items (orch + fan-out)
    const q = buildWorkQueue([orch, ...members, ...subs], { all: true, now: NOW });
    assert.equal(q.items.length, 2);
    const fanItem = q.items.find((i) => i.run?.id === "fleet-200")!;
    const orchItem = q.items.find((i) => i.primaryId === "orch")!;
    assert.ok(fanItem, "fan-out grouped into 1 item");
    assert.ok(orchItem, "orchestrator stays its own WorkItem");
    assert.equal(fanItem.id, workItemId(fanoutRunKey("fleet-200")));
    assert.equal(fanItem.id, single.items[0]!.id, "item id stays stable as more members arrive");
    assert.equal(fanItem.startedBy, orchItem.id);
    assert.equal(fanItem.mode, "autonomous");
    assert.equal(fanItem.bucket, "blocked");
    assert.equal(fanItem.sessionIds.length, 203);
    assert.deepEqual(fanItem.run, { id: "fleet-200", agents: 200, blocked: 3, failed: 4, stalled: 3, running: 5, done: 185 });

    // work --json stays compact (sessions is a count, not a 203-element array)
    const jsonDoc = workJson(q, { since: 0, limit: 20 });
    const serialized = JSON.stringify(jsonDoc);
    assert.ok(serialized.length < 4096, `work --json should stay compact, got ${serialized.length} bytes`);
    const jsonFan = (jsonDoc.items as Record<string, unknown>[]).find((x) => x.id === fanItem.id)!;
    assert.equal(jsonFan.sessions, 203);
    assert.deepEqual(jsonFan.run, fanItem.run);

    // Query matching on run id
    const matched = buildWorkQueue([orch, ...members, ...subs], { all: true, q: "fleet-200", now: NOW });
    assert.deepEqual(matched.items.map((i) => i.id), [fanItem.id]);

    // CLI `work show fleet-200` resolves by run id, renders rollup, and caps sessions array at 200 in --json
    const sb = sandbox();
    try {
      await sb.seed([orch, ...members, ...subs]);
      const showJson = await runCmd(workCmd, sb, { action: "show", positionals: ["fleet-200"], json: true });
      assert.equal(showJson.code, 0);
      assert.equal(showJson.json.id, fanItem.id);
      assert.deepEqual(showJson.json.run, fanItem.run);
      assert.equal(showJson.json.sessions.length, 200);
      assert.equal(showJson.json.sessionsTruncated, true);

      const showText = await runCmd(workCmd, sb, { action: "show", positionals: ["fleet-200"] });
      assert.equal(showText.code, 0);
      assert.match(showText.stdout, /Run\s+fleet-200: 200 agents/);
      assert.match(showText.stdout, /203 sessions in run fleet-200/);

      const listText = await runCmd(workCmd, sb, {});
      assert.equal(listText.code, 0);
      assert.match(listText.stdout, /run: fleet-200: 200 agents/);

      // Viewer /api/work/<id> applies the same 200-session cap + sessionsTruncated marker.
      const mem = new MemoryIndexStore();
      for (const s of [orch, ...members, ...subs]) await mem.upsertSession(s);
      const viewerShow = await workShow(
        mem,
        { overlay: join(sb.root, "work.json"), now: () => NOW },
        fanItem.id,
        new URLSearchParams({ since: "7d" }),
      );
      assert.equal(viewerShow.id, fanItem.id);
      assert.deepEqual(viewerShow.run, fanItem.run);
      assert.equal((viewerShow.sessions as unknown[]).length, 200);
      assert.equal(viewerShow.sessionsTruncated, true);
    } finally {
      sb.cleanup();
    }
  });

  it("a non-primary fan-out member waiting on kind=turn does not suppress a failed sibling into hidden:done", () => {
    const failed = mkSession("fan-fail", {
      runId: "fleet-wait",
      startedAt: NOW - 10 * MIN,
      endedAt: NOW - 5 * MIN,
      stats: { events: 4, turns: 1, toolCalls: 2, toolErrors: 1, filesChanged: 0, testsFailed: 2 },
    });
    const nonPrimaryTurn = mkSession("fan-turn", {
      runId: "fleet-wait",
      startedAt: NOW - 9 * MIN,
      endedAt: NOW - 4 * MIN,
      stats: { events: 4, turns: 1, toolCalls: 2, toolErrors: 0, filesChanged: 0, waiting: { kind: "turn", at: NOW - 4 * MIN } },
    });
    const q = buildWorkQueue([failed, nonPrimaryTurn], { all: true, now: NOW });
    assert.equal(q.items.length, 1);
    assert.equal(q.items[0]!.bucket, "failed");
    assert.equal(q.items[0]!.hidden, undefined);
    assert.equal(q.items[0]!.run?.failed, 1);
  });

  it("fanoutTitle checks only top-level fan-out agents so subagent titles do not erase a shared title", () => {
    const a1 = mkSession("a1", { runId: "fleet-title", title: "Audit repo", startedAt: NOW - 10 * MIN });
    const a2 = mkSession("a2", { runId: "fleet-title", title: "Audit repo", startedAt: NOW - 9 * MIN });
    const sub = mkSession("a1:sub:1", { runId: "fleet-title", parent: { sessionId: "a1" }, title: "Explore src/index.ts", startedAt: NOW - 8 * MIN });
    const q = buildWorkQueue([a1, a2, sub], { all: true, now: NOW });
    assert.equal(q.items.length, 1);
    assert.equal(q.items[0]!.title, "Audit repo");
  });

  it("workflow parent link takes precedence over runId", () => {
    const lead = mkSession("lead", { startedAt: NOW - 20 * MIN });
    const wfAgent = mkSession("wf-a1", {
      startedAt: NOW - 15 * MIN,
      runId: "wf-run-1",
      parent: { sessionId: "lead", workflowId: "wf-run-1", workflowName: "Release", phase: "build" },
    });
    const raws = groupWorkItems([lead, wfAgent]);
    assert.equal(raws.length, 2);
    const q = buildWorkQueue([lead, wfAgent], { all: true, now: NOW });
    const wfItem = q.items.find((i) => i.workflow?.id === "wf-run-1");
    assert.ok(wfItem);
    assert.equal(wfItem.run, undefined);
  });

  it("F9: supersede() handles 2,000 items on one shared branch linearly without quadratic copying", () => {
    const sessions: Session[] = [];
    // 1,000 failed items followed by 1,000 passing items on the same repo + branch
    for (let i = 0; i < 1000; i++) {
      sessions.push(
        mkSession(`fail-${i}`, {
          startedAt: NOW - (3000 - i) * 1000,
          endedAt: NOW - (2999 - i) * 1000,
          flags: [FLAGS.apiStall],
          stats: { events: 2, turns: 1, toolCalls: 1, toolErrors: 0, filesChanged: 0, llmErrors: { count: 2, unresolved: true, lastStatusCode: 529 } },
        }),
      );
    }
    for (let i = 0; i < 1000; i++) {
      sessions.push(
        mkSession(`pass-${i}`, {
          startedAt: NOW - (1500 - i) * 1000,
          endedAt: NOW - (1499 - i) * 1000,
        }),
      );
    }
    const t0 = performance.now();
    const q = buildWorkQueue(sessions, { all: true, now: NOW });
    const elapsedMs = performance.now() - t0;
    const expectedSuperseder = workItemId("pass-0");
    const failed = q.items.filter((i) => i.bucket === "failed");
    assert.equal(failed.length, 1000);
    for (const item of failed) assert.equal(item.supersededBy, expectedSuperseder);
    assert.equal(q.needYou, 0);
    assert.ok(elapsedMs < 2000, `expected linear supersede on 2,000 items, took ${elapsedMs.toFixed(1)} ms`);
  });
});

describe("env helpers, spool scope scrubbing, internal runners, and organic callers", () => {
  it("isTrialEnv rejects unset, blank, 0, and false (case-insensitive); normalizeScopeEnv trims and caps at 128 without splitting surrogates", () => {
    for (const v of [undefined, "", "   ", "0", " 0 ", "false", "FALSE", " False "]) {
      assert.equal(isTrialEnv(v === undefined ? {} : { CODING_SH_TRIAL: v }), false, `expected false for ${JSON.stringify(v)}`);
    }
    for (const v of ["1", "2", "true", " 1 ", "yes"]) {
      assert.equal(isTrialEnv({ CODING_SH_TRIAL: v }), true, `expected true for ${JSON.stringify(v)}`);
    }
    assert.equal(normalizeScopeEnv({}), undefined);
    assert.equal(normalizeScopeEnv({ CODING_SH_SCOPE: "   " }), undefined);
    assert.equal(normalizeScopeEnv({ CODING_SH_SCOPE: "  batch/a  " }), "batch/a");
    assert.equal(normalizeScopeEnv({ CODING_SH_SCOPE: "x".repeat(200) })?.length, MAX_SCOPE_LEN);
    // Surrogate pair straddling index 127..128 is dropped cleanly instead of leaving a lone high surrogate.
    const emojiCap = normalizeScopeEnv({ CODING_SH_SCOPE: "a".repeat(MAX_SCOPE_LEN - 1) + "\u{1F680}" })!;
    assert.equal(emojiCap.length, MAX_SCOPE_LEN - 1);
  });

  it("scrubSpoolFile redacts secrets in line.scope for both inline and rawFile lines and preserves file byte length", async () => {
    const dir = mkdtempSync(join(tmpdir(), "csh-scrub-scope-"));
    try {
      const spoolDir = join(dir, "spool");
      const agentDir = join(spoolDir, "claude-code");
      mkdirSync(agentDir, { recursive: true });
      const file = join(agentDir, "2026-12-01.jsonl");
      const gh = ["ghp_", "C".repeat(36)].join("");
      const shortSecret = "secret_token=abc1234567890";
      const lines = [
        JSON.stringify({ v: 0, agent: "claude-code", event: "SessionStart", ts: NOW, pid: 1, cwd: "/work/demo", scope: `run/${gh}`, raw: { ok: true } }),
        JSON.stringify({ v: 0, agent: "claude-code", event: "SessionStart", ts: NOW + 1, pid: 1, cwd: "/work/demo", scope: `run/${gh}`, rawFile: "raw/1.json" }),
        JSON.stringify({ v: 0, agent: "claude-code", event: "SessionStart", ts: NOW + 2, pid: 1, cwd: "/work/demo", scope: shortSecret, rawFile: "raw/2.json" }),
      ];
      const before = lines.join("\n") + "\n";
      writeFileSync(file, before);
      const redactor = createRedactor();
      const rewritten = await scrubSpoolFile(spoolDir, file, () => redactor);
      assert.equal(rewritten, 3);
      const after = readFileSync(file, "utf8");
      assert.equal(Buffer.byteLength(after), Buffer.byteLength(before), "file size and line offsets stay identical");
      assert.equal(after.includes(gh), false, "GitHub token scrubbed from both inline and rawFile lines");
      assert.equal(after.includes("abc1234567890"), false, "short-slot secret scrubbed even when marker is longer than original");
      const parsed = after.trim().split("\n").map((l) => JSON.parse(l) as SpoolLine);
      assert.equal(parsed.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("internal runners (workflow experiment, workflow replay, distill) export CODING_SH_TRIAL and model loop emits trial:true", async () => {
    const dir = mkdtempSync(join(tmpdir(), "csh-runners-trial-"));
    try {
      const wfStore = new WorkflowStore(join(dir, "wf"));
      const seenWfEnvs: Record<string, string>[] = [];
      const wfDriver: WorkflowDriver = {
        id: "command",
        async run(_v, _c, env) {
          seenWfEnvs.push({ ...env });
          return { runId: env.CODING_SH_WORKFLOW_RUN_ID!, output: { findings: [] }, exitCode: 0, startedAt: NOW, endedAt: NOW + 1 };
        },
      };
      await runWorkflowExperiment({
        workflow: "review",
        variants: [{ name: "v1" }],
        cases: [{ id: "c1", workflow: "review", split: "dev", args: {}, truth: { kind: "seeded-bugs", bugs: [] } }],
        k: 2,
        driver: wfDriver,
        store: wfStore,
      });
      assert.deepEqual(seenWfEnvs.map((e) => e.CODING_SH_TRIAL), ["1", "2"]);
      assert.ok(seenWfEnvs.every((e) => !!e.CODING_SH_RUN_ID));

      const seenReplayEnvs: Record<string, string>[] = [];
      await replayWorkflow({
        base: {
          run: {
            id: "wfr_base",
            name: "review",
            framework: "command",
            status: "ok",
            startedAt: NOW,
            endedAt: NOW + 1,
            tags: [],
            stats: { agentMs: 0, peakConcurrency: 0, criticalPathExact: true, barrierIdleMs: 0, agents: 0, nullAgents: 0, failedAgents: 0, apiRetries: 0, schemaFailures: 0, schemaFinalInvalid: 0, cacheHits: 0, tokens: {} },
          },
          nodes: [],
        },
        baseScript: "console.log(1);",
        script: join(dir, "s.js"),
        editedScript: "console.log(2);",
        driver: {
          id: "command",
          async run(_v, _c, env) {
            seenReplayEnvs.push({ ...env });
            return { runId: env.CODING_SH_WORKFLOW_RUN_ID!, output: null, exitCode: 0, startedAt: NOW, endedAt: NOW + 1 };
          },
        },
        store: wfStore,
      });
      assert.equal(seenReplayEnvs[0]?.CODING_SH_TRIAL, "1");
      assert.ok(seenReplayEnvs[0]?.CODING_SH_RUN_ID);

      const corpusDir = join(dir, "corpus");
      mkdirSync(corpusDir, { recursive: true });
      const seenDistillEnvs: Record<string, string>[] = [];
      await distill({
        corpusDir,
        workRoot: join(dir, "distill-work"),
        n: 2,
        base: [],
        skillsDir: ".claude/skills",
        adapter: {
          ...claudeCode,
          overlay: undefined,
          run: async (spec) => {
            seenDistillEnvs.push({ ...(spec.env ?? {}) });
            return { exitCode: 0, durationMs: 1, stdoutTail: "", stderrTail: "", timedOut: false };
          },
        },
      });
      assert.deepEqual(seenDistillEnvs.map((e) => e.CODING_SH_TRIAL), ["1", "2"]);

      const emitted: AgentEvent[] = [];
      await runModelLoop({
        driver: { kind: "model", provider: "openai", model: "gpt-4o", apiKeyEnv: "OPENAI_API_KEY" },
        instruction: "hi",
        tools: { defs: [], run: async () => ({ content: "", isError: false }) } as never,
        apiKey: "test-key",
        fetch: (async () =>
          new Response(
            JSON.stringify({ id: "resp_1", model: "gpt-4o", output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }], usage: { input_tokens: 1, output_tokens: 1 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as typeof fetch,
        budget: { turns: 1 },
        trialId: "trial_loop_1",
        emit: (e) => emitted.push(e),
      });
      const startEv = emitted.find((e) => e.kind === "session.start");
      assert.equal(startEv?.payload.trial, true);
      assert.ok(buildSession(emitted).flags.includes(FLAGS.runTrial));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("latestSession, computeImpact, and matchSpawnedParent keep fan-outs and exclude trials (tagged and legacy)", async () => {
    const index = new MemoryIndexStore();
    await index.putRun(mkRun("legacy_r1"));
    const orch = mkSession("orch", { startedAt: NOW - 20 * MIN, endedAt: NOW - 1 * MIN });
    const fan = mkSession("fan-latest", { agent: "codex", runId: "fleet-42", startedAt: NOW - 5 * MIN, endedAt: NOW - 2 * MIN });
    const taggedTrial = mkSession("trial-newest", { agent: "codex", runId: "exp_99", flags: [FLAGS.runTrial], startedAt: NOW - 1 * MIN, endedAt: NOW - 30_000 });
    const legacyTrial = mkSession("legacy-trial", { agent: "codex", runId: "legacy_r1", startedAt: NOW - 4 * MIN, endedAt: NOW - 3 * MIN });
    for (const s of [orch, fan, taggedTrial, legacyTrial]) await index.upsertSession(s);
    await index.putEvents([
      { id: "orch-sh", v: 0, sessionId: "orch", ts: NOW - 6 * MIN, agent: "claude-code", kind: "tool.start", cwd: "/work/demo", payload: { tool: "Bash", toolUseId: "tu1", input: { command: "codex exec 'audit'" } } },
    ]);

    // latestSession picks the newest non-trial (fan-latest), skipping taggedTrial
    const latest = await latestSession(index);
    assert.equal(latest?.id, "fan-latest");

    // matchSpawnedParent links fan-out worker to orch, while skipping both tagged and legacy trials
    assert.equal((await matchSpawnedParent(index, fan))?.sessionId, "orch");
    assert.equal(await matchSpawnedParent(index, taggedTrial), undefined);
    assert.equal(await matchSpawnedParent(index, legacyTrial), undefined);

    // computeImpact counts fan-out as organic and excludes tagged + legacy trials
    const report = computeImpact({
      since: NOW - 60 * MIN,
      until: NOW,
      sessions: [orch, fan, taggedTrial, legacyTrial],
      trialSets: { runIds: new Set(["legacy_r1"]), expIds: new Set() },
      overhead: { indexBytes: 0, blobsBytes: 0, spoolBytes: 0, totalBytes: 0, spoolErrors: 0 },
    });
    assert.equal(report.window.sessions, 4);
    assert.equal(report.window.organicSessions, 2);
  });
});
