// MCP invariant violation filters and triage enrichment:
// - `where: "is:violating"`, `"invariant:<name>"`, `"invariant:scope-*"`, `"-is:violating"` on SQLite and Memory
// - direct session and run-level violations attached to `sessions_list`, `session_get`, `session_current`, and `codingsh://session/<id>`
// - `hiddenChildren` counts matching subagent violations accurately; `includeSubagents: true` and `is:child` surface them
// - `--tools triage` workflow inspects violations end-to-end without `score_list`
// - `score_list` `by` filter narrows scores by author
// - stores without `listScores` skip enrichment cleanly and return a QueryUnsupported tool error for invariant `where` clauses
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { Context } from "../../src/core/context.ts";
import { openContext } from "../../src/core/context.ts";
import { REFOLD_CURSOR } from "../../src/core/ingest.ts";
import { buildSession, foldStamp } from "../../src/core/sessions.ts";
import type { IndexStore, Score } from "../../src/core/types.ts";
import { sessionMarkdown } from "../../src/mcp/digest.ts";
import { ToolError } from "../../src/mcp/protocol.ts";
import { createCodingShMcp, TOOL_PROFILES, type CodingShMcp } from "../../src/mcp/server.ts";
import { buildTools, type ToolCtx } from "../../src/mcp/tools.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { fixtureSession } from "../../src/store/conformance.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { schemaViolations } from "../../src/toolevals/jsonschema.ts";
import { cleanup, makeWorld } from "./helpers.ts";

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);

type Violation = { name: string; scope: "session" | "run"; comment?: string };
type Row = { id: string; violations?: Violation[]; violationsMore?: number };

function toolCtx(index: IndexStore, env: NodeJS.ProcessEnv = {}): ToolCtx {
  const fake: Pick<Context, "index" | "env"> = { index, env };
  return { env, cwd: "/work/demo", now: () => NOW, store: async () => fake as Context };
}

async function runTool(name: string, args: Record<string, unknown>, ctx: ToolCtx): Promise<Record<string, unknown>> {
  const tool = buildTools().find((t) => t.name === name)!;
  const raw = (await tool.run(args, ctx)) as Record<string, unknown>;
  // MCP strips `undefined` properties when serializing structuredContent over JSON-RPC.
  const out = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
  assert.deepEqual(schemaViolations(out, tool.outputSchema), [], `${name} output matches its outputSchema`);
  return out;
}

function makeEvent(sessionId: string, id: string, ts: number, kind: AgentEvent["kind"], payload: Record<string, unknown> = {}): AgentEvent {
  return { id, v: 0, sessionId, agent: "claude-code", ts, kind, payload };
}

async function seedStore(index: IndexStore): Promise<{ longComment: string }> {
  const longComment = `run budget exceeded: ${"x".repeat(240)}`;
  const sessions: Session[] = [
    fixtureSession({ id: "root-clean", agent: "claude-code", startedAt: NOW - 10_000, endedAt: NOW - 9_000, title: "Clean root" }),
    fixtureSession({ id: "root-sess", agent: "claude-code", startedAt: NOW - 20_000, endedAt: NOW - 19_000, title: "Direct violation root" }),
    fixtureSession({ id: "root-run", agent: "codex", startedAt: NOW - 30_000, endedAt: NOW - 29_000, title: "Run violation root", runId: "fanout-1" }),
    fixtureSession({
      id: "child-viol",
      agent: "claude-code",
      startedAt: NOW - 15_000,
      endedAt: NOW - 14_000,
      title: "Violating child",
      parent: { sessionId: "root-clean", type: "Explore" },
    }),
    fixtureSession({
      id: "child-clean",
      agent: "claude-code",
      startedAt: NOW - 16_000,
      endedAt: NOW - 15_500,
      title: "Clean child",
      parent: { sessionId: "root-clean", type: "Explore" },
    }),
  ];
  for (const s of sessions) {
    await index.upsertSession(s);
    await index.putEvents([
      makeEvent(s.id, `${s.id}-e0`, s.startedAt, "session.start", {}),
      makeEvent(s.id, `${s.id}-e1`, s.startedAt + 100, "user.message", { text: s.title ?? s.id }),
    ]);
  }

  const scores: Score[] = [
    // Direct violations on root-sess (newest first: scope-files at 200, tests-before-done at 100).
    {
      id: "v-sess-1",
      target: "session",
      targetId: "root-sess",
      sessionId: "root-sess",
      name: "tests-before-done",
      dataType: "boolean",
      value: false,
      source: "monitor",
      by: "invariant",
      comment: "  edited src/a.ts\nwithout running tests  ",
      ts: 100,
    },
    {
      id: "v-sess-2",
      target: "session",
      targetId: "root-sess",
      sessionId: "root-sess",
      name: "scope-files",
      dataType: "boolean",
      value: false,
      source: "monitor",
      by: "invariant",
      ts: 200,
    },
    // Passing invariant score on root-sess: must be ignored.
    {
      id: "pass-sess",
      target: "session",
      targetId: "root-sess",
      sessionId: "root-sess",
      name: "no-secrets",
      dataType: "boolean",
      value: true,
      source: "monitor",
      by: "invariant",
      comment: "all good",
      ts: 250,
    },
    // Run-level violation on fanout-1 -> applies to root-run.
    {
      id: "v-run-1",
      target: "run",
      targetId: "fanout-1",
      name: "scope-budget",
      dataType: "boolean",
      value: false,
      source: "monitor",
      by: "invariant",
      comment: longComment,
      ts: 300,
    },
    // Subagent violation on child-viol.
    {
      id: "v-child-1",
      target: "session",
      targetId: "child-viol",
      sessionId: "child-viol",
      name: "scope-subagent",
      dataType: "boolean",
      value: false,
      source: "monitor",
      by: "invariant",
      comment: "touched outside allowed dir",
      ts: 150,
    },
    // Noise on root-clean and child-clean that must NOT count as invariant violations.
    {
      id: "noise-pass",
      target: "session",
      targetId: "root-clean",
      sessionId: "root-clean",
      name: "tests-before-done",
      dataType: "boolean",
      value: true,
      source: "monitor",
      by: "invariant",
      ts: 400,
    },
    {
      id: "noise-other-by",
      target: "session",
      targetId: "root-clean",
      sessionId: "root-clean",
      name: "tests-before-done",
      dataType: "boolean",
      value: false,
      source: "monitor",
      by: "other-monitor",
      comment: "not an invariant monitor",
      ts: 410,
    },
    {
      id: "noise-human",
      target: "session",
      targetId: "root-clean",
      sessionId: "root-clean",
      name: "tests-before-done",
      dataType: "boolean",
      value: false,
      source: "human",
      by: "invariant",
      comment: "human score",
      ts: 420,
    },
    {
      id: "noise-numeric",
      target: "session",
      targetId: "root-clean",
      sessionId: "root-clean",
      name: "tests-before-done",
      dataType: "numeric",
      value: 0,
      source: "monitor",
      by: "invariant",
      ts: 430,
    },
    {
      id: "noise-child-pass",
      target: "session",
      targetId: "child-clean",
      sessionId: "child-clean",
      name: "scope-subagent",
      dataType: "boolean",
      value: true,
      source: "monitor",
      by: "invariant",
      ts: 440,
    },
  ];
  for (const sc of scores) await index.putScore!(sc);
  return { longComment };
}

describe("MCP invariant violations across SQLite and Memory stores", () => {
  for (const [kind, open] of [
    ["sqlite", () => SqliteIndexStore.open(":memory:")],
    ["memory", async () => new MemoryIndexStore()],
  ] as const) {
    it(`filters sessions_list, counts hiddenChildren, and enriches rows and digests (${kind})`, async () => {
      const index: IndexStore = await open();
      try {
        const { longComment } = await seedStore(index);
        const ctx = toolCtx(index);

        // Unfiltered list: clean root omits violations; violating roots carry compact violations.
        const allTop = await runTool("sessions_list", {}, ctx);
        const topRows = allTop.sessions as Row[];
        assert.deepEqual(topRows.map((r) => r.id), ["root-clean", "root-sess", "root-run"]);
        const cleanRow = topRows.find((r) => r.id === "root-clean")!;
        assert.equal(Object.hasOwn(cleanRow, "violations"), false, "clean session omits violations");
        const sessRow = topRows.find((r) => r.id === "root-sess")!;
        assert.deepEqual(sessRow.violations, [
          { name: "scope-files", scope: "session" },
          { name: "tests-before-done", scope: "session", comment: "edited src/a.ts without running tests" },
        ]);
        const runRow = topRows.find((r) => r.id === "root-run")!;
        assert.equal(runRow.violations?.length, 1);
        assert.equal(runRow.violations![0]!.name, "scope-budget");
        assert.equal(runRow.violations![0]!.scope, "run");
        assert.equal(runRow.violations![0]!.comment?.length, 160);
        assert.ok(runRow.violations![0]!.comment!.endsWith("…"));

        // is:violating returns violating top-level sessions (direct + run) and counts violating subagents in hiddenChildren.
        const violTop = await runTool("sessions_list", { where: "is:violating" }, ctx);
        assert.deepEqual((violTop.sessions as Row[]).map((r) => r.id), ["root-sess", "root-run"]);
        assert.equal(violTop.hiddenChildren, 1);
        assert.match(String(violTop.note), /1 child session not shown/);

        // includeSubagents: true returns the violating subagent too and clears hiddenChildren.
        const violAll = await runTool("sessions_list", { where: "is:violating", includeSubagents: true }, ctx);
        assert.deepEqual((violAll.sessions as Row[]).map((r) => r.id), ["child-viol", "root-sess", "root-run"]);
        assert.equal(violAll.hiddenChildren, undefined);

        // is:child is:violating scopes subagents directly without includeSubagents.
        const violChild = await runTool("sessions_list", { where: "is:child is:violating" }, ctx);
        const childRows = violChild.sessions as Row[];
        assert.deepEqual(childRows.map((r) => r.id), ["child-viol"]);
        assert.deepEqual(childRows[0]!.violations, [{ name: "scope-subagent", scope: "session", comment: "touched outside allowed dir" }]);
        assert.equal(violChild.hiddenChildren, undefined);

        // Exact invariant:<name> matches direct session violation and counts matching subagents accurately.
        const exact = await runTool("sessions_list", { where: "invariant:tests-before-done" }, ctx);
        assert.deepEqual((exact.sessions as Row[]).map((r) => r.id), ["root-sess"]);
        assert.equal(exact.hiddenChildren, undefined);

        const subOnly = await runTool("sessions_list", { where: "invariant:scope-subagent" }, ctx);
        assert.deepEqual((subOnly.sessions as Row[]).map((r) => r.id), []);
        assert.equal(subOnly.hiddenChildren, 1);
        const subOnlyAll = await runTool("sessions_list", { where: "invariant:scope-subagent", includeSubagents: true }, ctx);
        assert.deepEqual((subOnlyAll.sessions as Row[]).map((r) => r.id), ["child-viol"]);

        // Wildcard invariant:scope-* matches session, run, and hidden child violations.
        const wild = await runTool("sessions_list", { where: "invariant:scope-*" }, ctx);
        assert.deepEqual((wild.sessions as Row[]).map((r) => r.id), ["root-sess", "root-run"]);
        assert.equal(wild.hiddenChildren, 1);
        const wildAll = await runTool("sessions_list", { where: "invariant:scope-*", includeSubagents: true }, ctx);
        assert.deepEqual((wildAll.sessions as Row[]).map((r) => r.id), ["child-viol", "root-sess", "root-run"]);

        // Negated -is:violating returns only clean sessions (and counts clean child).
        const neg = await runTool("sessions_list", { where: "-is:violating" }, ctx);
        assert.deepEqual((neg.sessions as Row[]).map((r) => r.id), ["root-clean"]);
        assert.equal(neg.hiddenChildren, 1);

        // session_get omits violations when clean, attaches direct and run violations with 200-char comment clipping.
        const cleanDigest = await runTool("session_get", { sessionId: "root-clean" }, ctx);
        assert.equal(Object.hasOwn(cleanDigest, "violations"), false);

        const sessDigest = await runTool("session_get", { sessionId: "root-sess" }, ctx);
        assert.deepEqual(sessDigest.violations, [
          { name: "scope-files", scope: "session" },
          { name: "tests-before-done", scope: "session", comment: "edited src/a.ts without running tests" },
        ]);

        const runDigest = await runTool("session_get", { sessionId: "root-run" }, ctx);
        const runViols = runDigest.violations as Violation[];
        assert.equal(runViols.length, 1);
        assert.equal(runViols[0]!.name, "scope-budget");
        assert.equal(runViols[0]!.scope, "run");
        assert.equal(runViols[0]!.comment?.length, 200);
        assert.ok(runViols[0]!.comment!.startsWith(longComment.slice(0, 199)));

        // session_current surfaces violations via sessionDigest and omits them when clean.
        const curViol = await runTool("session_current", {}, toolCtx(index, { CODING_SH_SESSION_ID: "root-sess" }));
        assert.deepEqual(curViol.violations, sessDigest.violations);
        const curClean = await runTool("session_current", {}, toolCtx(index, { CODING_SH_SESSION_ID: "root-clean" }));
        assert.equal(Object.hasOwn(curClean, "violations"), false);

        // sessionMarkdown (codingsh://session/<id>) omits Violations when clean and lists both session and run violations.
        const mdClean = await sessionMarkdown(index, (await index.getSession("root-clean"))!, 20, NOW);
        assert.doesNotMatch(mdClean, /\*\*Violations:\*\*/);
        const mdSess = await sessionMarkdown(index, (await index.getSession("root-sess"))!, 20, NOW);
        assert.match(mdSess, /- \*\*Violations:\*\* scope-files \(session\); tests-before-done \(session\): edited src\/a\.ts without running tests/);
        const mdRun = await sessionMarkdown(index, (await index.getSession("root-run"))!, 20, NOW);
        assert.match(mdRun, /- \*\*Violations:\*\* scope-budget \(run\): run budget exceeded:/);

        // score_list exposes `by` filter cleanly.
        const monInv = await runTool("score_list", { source: "monitor", by: "invariant" }, ctx);
        const monInvIds = (monInv.items as Score[]).map((sc) => sc.id).sort();
        assert.deepEqual(monInvIds, ["noise-child-pass", "noise-numeric", "noise-pass", "pass-sess", "v-child-1", "v-run-1", "v-sess-1", "v-sess-2"]);
        const otherMon = await runTool("score_list", { source: "monitor", by: "other-monitor" }, ctx);
        assert.deepEqual((otherMon.items as Score[]).map((sc) => sc.id), ["noise-other-by"]);
        const nobody = await runTool("score_list", { by: "nobody" }, ctx);
        assert.deepEqual(nobody.items, []);
      } finally {
        await index.close();
      }
    });

    it(`tolerates >200 passing invariant scores without hiding violations and caps at 20 with violationsMore (${kind})`, async () => {
      const index: IndexStore = await open();
      try {
        await index.upsertSession(fixtureSession({ id: "s-target", startedAt: NOW - 5_000, endedAt: NOW - 4_000, title: "Target", runId: "run-many" }));
        await index.upsertSession(fixtureSession({ id: "s-other", startedAt: NOW - 10_000, endedAt: NOW - 9_000, title: "Other" }));
        await index.putEvents([makeEvent("s-target", "e-target", NOW - 5_000, "session.start", {})]);

        // 23 violations on s-target (21 direct + 2 run), at older timestamps.
        for (let i = 0; i < 21; i++) {
          await index.putScore!({
            id: `viol-s-${i}`,
            target: "session",
            targetId: "s-target",
            sessionId: "s-target",
            name: `inv-${String(i).padStart(2, "0")}`,
            dataType: "boolean",
            value: false,
            source: "monitor",
            by: "invariant",
            comment: `failed ${i}`,
            ts: 1_000 + i,
          });
        }
        for (let i = 0; i < 2; i++) {
          await index.putScore!({
            id: `viol-r-${i}`,
            target: "run",
            targetId: "run-many",
            name: `run-inv-${i}`,
            dataType: "boolean",
            value: false,
            source: "monitor",
            by: "invariant",
            comment: `run failed ${i}`,
            ts: 2_000 + i,
          });
        }
        // >200 newer passing invariant scores on another session AND on s-target itself.
        for (let i = 0; i < 250; i++) {
          await index.putScore!({
            id: `pass-other-${i}`,
            target: "session",
            targetId: "s-other",
            sessionId: "s-other",
            name: `pass-rule-${i}`,
            dataType: "boolean",
            value: true,
            source: "monitor",
            by: "invariant",
            ts: 10_000 + i,
          });
        }
        for (let i = 0; i < 210; i++) {
          await index.putScore!({
            id: `pass-self-${i}`,
            target: "session",
            targetId: "s-target",
            sessionId: "s-target",
            name: `self-pass-${i}`,
            dataType: "boolean",
            value: true,
            source: "monitor",
            by: "invariant",
            ts: 20_000 + i,
          });
        }

        const ctx = toolCtx(index);
        const list = await runTool("sessions_list", { where: "is:violating" }, ctx);
        const rows = list.sessions as Row[];
        assert.deepEqual(rows.map((r) => r.id), ["s-target"]);
        assert.equal(rows[0]!.violations?.length, 20);
        assert.equal(rows[0]!.violationsMore, 3);
        assert.equal(rows[0]!.violations![0]!.name, "run-inv-1");
        assert.equal(rows[0]!.violations![0]!.scope, "run");

        const digest = await runTool("session_get", { sessionId: "s-target" }, ctx);
        assert.equal((digest.violations as Violation[]).length, 20);
        assert.equal(digest.violationsMore, 3);

        const md = await sessionMarkdown(index, (await index.getSession("s-target"))!, 20, NOW);
        assert.match(md, /- \*\*Violations:\*\* run-inv-1 \(run\): run failed 1; .*; \+3 more/);
      } finally {
        await index.close();
      }
    });
  }
});

describe("MCP --tools triage invariant violation workflow", () => {
  const servers: CodingShMcp[] = [];
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  after(async () => {
    for (const m of servers) await m.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    cleanup();
  });

  it("lets a triage agent list violating sessions and inspect details without score_list", async () => {
    const w = makeWorld();
    Object.assign(process.env, { HOME: w.env.HOME, USERPROFILE: w.env.HOME });
    const ctx = await openContext({ env: w.env, cwd: w.repo });
    try {
      const t0 = NOW - 60_000;
      const evsBad = [
        makeEvent("triage-bad", "tb-0", t0, "session.start", { runId: "fanout-triage" }),
        makeEvent("triage-bad", "tb-1", t0 + 100, "user.message", { text: "Ship the migration" }),
        makeEvent("triage-bad", "tb-2", t0 + 500, "session.end", {}),
      ];
      const evsOk = [
        makeEvent("triage-ok", "to-0", t0 + 1000, "session.start", {}),
        makeEvent("triage-ok", "to-1", t0 + 1100, "user.message", { text: "Update docs" }),
        makeEvent("triage-ok", "to-2", t0 + 1500, "session.end", {}),
      ];
      await ctx.index.putEvents([...evsBad, ...evsOk]);
      await ctx.index.upsertSession({ ...buildSession(evsBad), runId: "fanout-triage" });
      await ctx.index.upsertSession(buildSession(evsOk));
      await ctx.index.setCursor(REFOLD_CURSOR, foldStamp());
      await ctx.index.putScore!({
        id: "triage-v1",
        target: "session",
        targetId: "triage-bad",
        sessionId: "triage-bad",
        name: "tests-before-done",
        dataType: "boolean",
        value: false,
        source: "monitor",
        by: "invariant",
        comment: "edited migration without running tests",
        ts: t0 + 600,
      });
      await ctx.index.putScore!({
        id: "triage-v2",
        target: "run",
        targetId: "fanout-triage",
        name: "fanout-budget",
        dataType: "boolean",
        value: false,
        source: "monitor",
        by: "invariant",
        comment: "fan-out exceeded $5 limit",
        ts: t0 + 700,
      });
    } finally {
      await ctx.close();
    }

    const m = createCodingShMcp({ env: w.env, cwd: w.repo, log: () => {}, tools: "triage", now: () => NOW });
    servers.push(m);
    const rpc = async (method: string, params: Record<string, unknown> = {}) => (await m.server.handle({ jsonrpc: "2.0", id: 1, method, params }))!;

    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });

    // Confirm triage serves only the 9 read-only tools and surfaces invariant/violating in sessions_list's where.
    const listed = await rpc("tools/list");
    const tools = (listed.result as { tools: { name: string; inputSchema: { properties?: Record<string, { description?: string }> } }[] }).tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), [...TOOL_PROFILES.triage].sort());
    const whereDesc = tools.find((t) => t.name === "sessions_list")!.inputSchema.properties!.where!.description!;
    assert.match(whereDesc, /\binvariant\b/);
    assert.match(whereDesc, /\bviolating\b/);

    // score_list is unavailable in triage profile.
    const denied = await rpc("tools/call", { name: "score_list", arguments: {} });
    assert.equal(denied.error?.code, -32602);
    assert.match(denied.error!.message, /score_list is not served.*--tools triage/);

    // Triage agent finds violating sessions directly via sessions_list.
    const found = await rpc("tools/call", { name: "sessions_list", arguments: { where: "is:violating" } });
    const listSc = (found.result as { structuredContent: { sessions: Row[] } }).structuredContent;
    assert.deepEqual(listSc.sessions.map((s) => s.id), ["triage-bad"]);
    assert.deepEqual(listSc.sessions[0]!.violations, [
      { name: "fanout-budget", scope: "run", comment: "fan-out exceeded $5 limit" },
      { name: "tests-before-done", scope: "session", comment: "edited migration without running tests" },
    ]);

    // Triage agent inspects full details in session_get without needing score_list.
    const got = await rpc("tools/call", { name: "session_get", arguments: { sessionId: "triage-bad" } });
    const digestSc = (got.result as { structuredContent: { violations?: Violation[] } }).structuredContent;
    assert.deepEqual(digestSc.violations, [
      { name: "fanout-budget", scope: "run", comment: "fan-out exceeded $5 limit" },
      { name: "tests-before-done", scope: "session", comment: "edited migration without running tests" },
    ]);

    // Clean session omits violations in triage session_get too.
    const gotOk = await rpc("tools/call", { name: "session_get", arguments: { sessionId: "triage-ok" } });
    const okSc = (gotOk.result as { structuredContent: Record<string, unknown> }).structuredContent;
    assert.equal(Object.hasOwn(okSc, "violations"), false);

    // codingsh://session/<id> Markdown resource includes the Violations line.
    const res = await rpc("resources/read", { uri: "codingsh://session/triage-bad" });
    const text = ((res.result as { contents: { text: string }[] }).contents[0]!).text;
    assert.match(text, /- \*\*Violations:\*\* fanout-budget \(run\): fan-out exceeded \$5 limit; tests-before-done \(session\): edited migration without running tests/);
  });
});

describe("MCP stores without listScores", () => {
  it("skips violation enrichment cleanly and returns QueryUnsupported for invariant where clauses", async () => {
    const mem = new MemoryIndexStore();
    await mem.upsertSession(fixtureSession({ id: "s1", startedAt: NOW - 5_000, endedAt: NOW - 4_000, title: "Plain session" }));
    await mem.putEvents([makeEvent("s1", "e1", NOW - 5_000, "session.start", {})]);
    // Strip score methods to mirror stores without score tables (Postgres/ClickHouse).
    const bare = Object.assign(Object.create(Object.getPrototypeOf(mem)), mem, {
      listScores: undefined,
      putScore: undefined,
      deleteScores: undefined,
    }) as IndexStore;

    const ctx = toolCtx(bare);
    const listed = await runTool("sessions_list", {}, ctx);
    const rows = listed.sessions as Row[];
    assert.deepEqual(rows.map((r) => r.id), ["s1"]);
    assert.equal(Object.hasOwn(rows[0]!, "violations"), false);

    const digest = await runTool("session_get", { sessionId: "s1" }, ctx);
    assert.equal(Object.hasOwn(digest, "violations"), false);

    const md = await sessionMarkdown(bare, (await bare.getSession("s1"))!, 20, NOW);
    assert.doesNotMatch(md, /\*\*Violations:\*\*/);

    await assert.rejects(
      runTool("sessions_list", { where: "is:violating" }, ctx),
      (e: unknown) => e instanceof ToolError && e.error?.reason === "unsupported_store" && /need scores/i.test(e.message),
    );
    await assert.rejects(
      runTool("sessions_list", { where: "invariant:tests-before-done" }, ctx),
      (e: unknown) => e instanceof ToolError && e.error?.reason === "unsupported_store" && /need scores/i.test(e.message),
    );
  });
});
