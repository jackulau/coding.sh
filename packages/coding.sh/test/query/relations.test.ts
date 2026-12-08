// The derived views every `coding.sh sql` query can read (src/query/relations.ts): their rows on
// real captures and on hand-written edge cases, that neither the CLI nor the connection lets a
// query write through them, `--schema` in text and JSON, and the worked queries in the docs.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { INTERRUPT_PROMPT } from "../../src/adapters/_shared/claude-transcript.ts";
import { aiderAdapter } from "../../src/adapters/more/aider.ts";
import { devinAdapter } from "../../src/adapters/more/devin.ts";
import { buildSession, DELEGATED_NOTICE, isSyntheticPrompt } from "../../src/core/sessions.ts";
import type { Case, CaseRun, ExperimentResult } from "../../src/datasets/types.ts";
import { toAtif, type AtifTrajectory } from "../../src/eval/atif.ts";
import { generationEvent } from "../../src/integrations/gateway/enrich.ts";
import { decodeLogsJson } from "../../src/otel/json.ts";
import { mapLogs, TraceSessionMap } from "../../src/otel/map.ts";
import { BASE_RELATIONS, DERIVED, NOT_PERSON_GLOBS } from "../../src/query/relations.ts";
import { refusedWrite, runSql, runUnchecked, SqlFailed } from "../../src/query/sql.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { FIXTURES, loadSpool, local, PKG_ROOT, testCtx, tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { fixture as otelFixture } from "../otel/_encode.ts";
import { MemBlobs } from "../otel/_memstore.ts";
import { cli, event, ok, seed, session, T0 } from "./_seed.ts";

type Row = Record<string, unknown>;
const OPTS = { limit: 100_000, timeoutMs: 60_000 };

/** The rows of a query as objects keyed by column. */
async function rows(db: string, sql: string): Promise<Row[]> {
  const r = await runSql(db, sql, OPTS);
  return r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i] ?? null])));
}

/** The SQLite types each column type of DERIVED allows: any can be NULL, and a REAL can be a whole number. */
const ALLOWED_TYPES: Record<string, string[]> = { INTEGER: ["integer", "null"], REAL: ["integer", "real", "null"], TEXT: ["text", "null"] };

const near = (a: unknown, b: unknown, what: string) => assert.ok(Math.abs(Number(a) - Number(b)) < 1e-9, `${what}: ${a} vs ${b}`);

describe("derived views over real captures", () => {
  // Claude Code and Codex hook spools, a Codex code-mode rollout and Claude Code nested subagent
  // transcripts: 8 sessions, ingested by the CLI into a throwaway store.
  let env: TmpEnv;
  let db = "";
  const AAAA = "0193aaaa-1111-7222-8333-444455556666";
  const BBBB = "0193bbbb-1111-7222-8333-444455556666";
  const DDDD = "0193dddd-1111-7222-8333-444455556666";
  const CC = "11111111-2222-4333-8444-555555555555";
  const NEST = "36d2966a-1c53-47f1-891d-aae1827d0e95";
  const MID = `${NEST}:sub:a33e97aae0b87e2b4`;
  const LEAF = `${NEST}:sub:afa77c104e92d121e`;

  before(() => {
    env = tmpEnv();
    const codex = join(env.root, "codex");
    const claude = join(env.root, "claude");
    const rollout = "rollout-2026-11-01T10-00-00-0193dddd-1111-7222-8333-444455556666.jsonl";
    mkdirSync(join(codex, "sessions", "2026", "11", "01"), { recursive: true });
    cpSync(join(FIXTURES, "codex", "code-mode", rollout), join(codex, "sessions", "2026", "11", "01", rollout));
    cpSync(join(FIXTURES, "claude-code", "subagents", "config"), claude, { recursive: true });
    for (const agent of ["claude-code", "codex"]) {
      const dir = join(env.dataHome, "spool", agent);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "2026-11-01.jsonl"), local(readFileSync(join(FIXTURES, agent, "hooks.spool.jsonl"), "utf8")));
    }
    ok(["ingest", "--backfill", "--since", "3650d"], { CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude });
    db = join(env.dataHome, "index.db");
  });
  after(() => env.restore());

  test("tool_calls has one row per call the session stats count, and the same failures", async () => {
    const got = await rows(db, `SELECT s.id, json_extract(s.stats, '$.toolCalls') AS calls, json_extract(s.stats, '$.toolErrors') AS errors,
        (SELECT count(*) FROM tool_calls t WHERE t.session_id = s.id) AS view_calls,
        (SELECT count(*) FROM tool_calls t WHERE t.session_id = s.id AND t.ok = 0) AS view_errors
      FROM sessions s ORDER BY s.id`);
    assert.deepEqual(got.map((r) => r.id), [AAAA, BBBB, DDDD, CC, `${CC}:sub:abc123`, NEST, MID, LEAF]);
    for (const r of got) {
      assert.equal(r.view_calls, r.calls, `${r.id} calls`);
      assert.equal(r.view_errors, r.errors ?? 0, `${r.id} errors`);
    }
  });

  test("a tool.start with no end: ok, ended_at, duration_ms and end_event_id are NULL", async () => {
    const [r] = await rows(db, `SELECT * FROM tool_calls WHERE session_id = '${BBBB}'`);
    assert.ok(r);
    assert.equal(r.tool_use_id, "call_s1");
    assert.equal(r.tool, "Bash");
    assert.equal(r.ok, null);
    assert.equal(r.ended_at, null);
    assert.equal(r.duration_ms, null);
    assert.equal(r.end_event_id, null);
    assert.equal(typeof r.started_at, "number");
    assert.equal(typeof r.start_event_id, "string");
    assert.equal(r.subagent_id, BBBB);
  });

  test("Codex code-mode: the calls a cell ran, with the cell as parent_id, and not the cell itself", async () => {
    const [wrappers] = await rows(db, `SELECT count(*) AS n FROM events WHERE session_id = '${DDDD}' AND tool = 'exec'`);
    assert.ok(Number(wrappers!.n) > 0, "the fixture has cell events");
    const got = await rows(db, `SELECT tool_use_id, tool, mcp, ok, parent_id IS NOT NULL AS in_cell FROM tool_calls WHERE session_id = '${DDDD}' ORDER BY started_at`);
    assert.deepEqual(got, [
      { tool_use_id: "exec-0a0a0a0a-0000-4000-8000-000000000001", tool: "Bash", mcp: null, ok: 1, in_cell: 1 },
      { tool_use_id: "exec-0b0b0b0b-0000-4000-8000-000000000002", tool: "Bash", mcp: null, ok: 0, in_cell: 1 },
      { tool_use_id: "exec-0c0c0c0c-0000-4000-8000-000000000003", tool: "Bash", mcp: null, ok: 1, in_cell: 1 },
      { tool_use_id: "call_w1", tool: "wait", mcp: null, ok: 1, in_cell: 0 },
      { tool_use_id: "exec-0d0d0d0d-0000-4000-8000-000000000004", tool: "mcp__docs__search", mcp: "docs", ok: 0, in_cell: 1 },
    ]);
  });

  test("file_changes and tests, joined to the tool call that made them", async () => {
    assert.deepEqual(
      await rows(db, `SELECT f.session_id, f.turn, f.path, f.op, f.additions, f.deletions, f.tool, t.tool AS call_tool, t.ok
        FROM file_changes f JOIN tool_calls t USING (session_id, tool_use_id) ORDER BY f.session_id, f.ts`),
      [
        { session_id: AAAA, turn: 1, path: "src/math.ts", op: "modify", additions: 1, deletions: 1, tool: "apply_patch", call_tool: "apply_patch", ok: 1 },
        { session_id: CC, turn: 1, path: "sum.js", op: "add", additions: 3, deletions: 0, tool: "Write", call_tool: "Write", ok: 1 },
        { session_id: CC, turn: 1, path: "sum.js", op: "modify", additions: 1, deletions: 1, tool: "Edit", call_tool: "Edit", ok: 1 },
      ],
    );
    assert.deepEqual(
      await rows(db, `SELECT x.session_id, x.turn, x.runner, x.passed, x.failed, x.skipped, x.tool_use_id, t.tool AS call_tool
        FROM tests x JOIN tool_calls t USING (session_id, tool_use_id) ORDER BY x.session_id`),
      [
        { session_id: AAAA, turn: 1, runner: "vitest", passed: 5, failed: 1, skipped: null, tool_use_id: "call_1", call_tool: "Bash" },
        { session_id: CC, turn: 1, runner: "vitest", passed: 3, failed: 1, skipped: null, tool_use_id: "toolu_02", call_tool: "Bash" },
      ],
    );
  });

  test("subagents pair start and end and find the child's own session, nested ones too", async () => {
    const got = await rows(db, `SELECT a.session_id, a.turn, a.subagent_id, a.type, a.description, a.tool_use_id, a.child_session_id,
        a.duration_ms, a.ok, c.parent_session_id AS child_parent
      FROM subagents a LEFT JOIN sessions c ON c.id = a.child_session_id ORDER BY a.session_id`);
    assert.deepEqual(got, [
      { session_id: AAAA, turn: 1, subagent_id: BBBB, type: "explorer", description: null, tool_use_id: null, child_session_id: BBBB, duration_ms: 1060, ok: 1, child_parent: AAAA },
      { session_id: CC, turn: 1, subagent_id: "abc123", type: "Explore", description: "Find callers", tool_use_id: null, child_session_id: `${CC}:sub:abc123`, duration_ms: 2850, ok: 1, child_parent: CC },
      { session_id: NEST, turn: 1, subagent_id: "a33e97aae0b87e2b4", type: "general-purpose", description: "Delegate c.txt", tool_use_id: "toolu_mw8qww854", child_session_id: MID, duration_ms: 180, ok: 1, child_parent: NEST },
      { session_id: MID, turn: 1, subagent_id: "afa77c104e92d121e", type: "general-purpose", description: "Read c.txt", tool_use_id: "toolu_mw8qww966", child_session_id: LEAF, duration_ms: 72, ok: 1, child_parent: MID },
    ]);
  });

  test("turns: the person's prompt, and the calls, tokens and cost of the turn's rows", async () => {
    const got = await rows(db, `SELECT t.session_id, t.turn, t.prompt, t.llm_calls, t.tool_calls, t.tool_errors,
        t.input_tokens, json_extract(s.stats, '$.usage.inputTokens') AS stats_input,
        t.output_tokens, json_extract(s.stats, '$.usage.outputTokens') AS stats_output,
        t.cost_usd, json_extract(s.stats, '$.usage.costUsd') AS stats_cost,
        (SELECT count(*) FROM llm_calls l WHERE l.session_id = t.session_id) AS llm_rows
      FROM turns t JOIN sessions s ON s.id = t.session_id ORDER BY t.session_id, t.turn`);
    assert.deepEqual(
      got.map((r) => [r.session_id, r.turn, r.prompt, r.llm_calls, r.tool_calls, r.tool_errors]),
      [
        [AAAA, 1, "Fix the failing test", 3, 2, 0],
        [BBBB, 1, null, 2, 1, 0],
        [DDDD, 1, "Run lint and tests", 3, 5, 2],
        [CC, 1, "Add a sum function in sum.js and run the tests", 5, 4, 1],
        [`${CC}:sub:abc123`, 1, "List files that import sum.js", 2, 1, 0],
        [NEST, 1, "Read a.txt and b.txt, then have a helper read c.txt.", 4, 3, 0],
        [MID, 1, "MID-AGENT: ask a nested helper to read c.txt and report back.", 2, 1, 0],
        [LEAF, 1, "LEAF-AGENT: read c.txt and say what it holds.", 2, 1, 0],
      ],
    );
    for (const r of got) {
      assert.equal(r.llm_calls, r.llm_rows, `${r.session_id} llm_calls`);
      assert.equal(r.input_tokens, r.stats_input, `${r.session_id} input tokens`);
      assert.equal(r.output_tokens, r.stats_output, `${r.session_id} output tokens`);
      near(r.cost_usd, r.stats_cost, `${r.session_id} cost`);
    }
  });

  test("the worked queries in docs/reference/query.md run", async () => {
    const doc = readFileSync(join(PKG_ROOT, "..", "..", "docs", "reference", "query.md"), "utf8").replace(/\r\n/g, "\n");
    const start = doc.indexOf("\n### Worked queries\n");
    assert.ok(start > 0, "query.md has a Worked queries heading");
    const end = doc.indexOf("\n## ", start + 1);
    const section = doc.slice(start, end < 0 ? undefined : end);
    const blocks = [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!);
    assert.ok(blocks.length >= 3 && blocks.length <= 5, `3 to 5 worked queries, found ${blocks.length}`);
    const results = [];
    for (const q of blocks) results.push(await rows(db, q));
    // The real captures have failing tool calls and failing tests, so those two queries find rows.
    // They have no experiments: the exp_runs query's rows are checked on a store that has some.
    assert.ok(results[0]!.length > 0, "tool error rate");
    assert.ok(results[1]!.length > 0, "turns that ended with failing tests");
  });
});

/** A step as the comparison reads it: the call that opened it (null for none), its model calls and its tool call ids, sorted. */
interface StepShape {
  call: string | null;
  calls: number;
  tools: string[];
}

/**
 * toAtif()'s agent steps that called a model or ran a tool. A tool call id counts in the first step
 * it appears in: a hook and a transcript can each record the start of one call.
 */
function atifSteps(t: AtifTrajectory): StepShape[] {
  const seen = new Set<string>();
  const out: StepShape[] = [];
  for (const s of t.steps) {
    if (s.source !== "agent") continue;
    const tools = (s.tool_calls ?? []).map((c) => c.tool_call_id).filter((id) => !seen.has(id) && Boolean(seen.add(id)));
    const meta = s.extra?.coding_sh;
    const id = typeof meta === "object" && meta !== null && "event_id" in meta && typeof meta.event_id === "string" ? meta.event_id : null;
    const call = s.llm_call_count ? id : null;
    if (call === null && !tools.length) continue;
    out.push({ call, calls: s.llm_call_count ?? 0, tools: tools.sort() });
  }
  return out;
}

/**
 * The events in time order, with the steps view's order at one millisecond: a prompt or compaction,
 * then a model call, then an advisor call, then a tool start, then by id. toAtif() keeps the stored
 * order there; other kinds keep their places.
 */
function stepOrder(events: readonly AgentEvent[]): AgentEvent[] {
  const rank = (e: AgentEvent): number | undefined =>
    e.kind === "user.message" || e.kind === "context.compact" ? 0 : e.kind === "llm.call" ? (e.payload.advisor === true ? 2 : 1) : e.kind === "tool.start" ? 3 : undefined;
  const out = [...events].sort((a, b) => a.ts - b.ts);
  for (let i = 0, j = 0; i < out.length; i = j) {
    while (j < out.length && out[j]!.ts === out[i]!.ts) j++;
    const slots = [...Array(j - i).keys()].map((k) => i + k).filter((k) => rank(out[k]!) !== undefined);
    const ranked = slots.map((k) => out[k]!).sort((a, b) => rank(a)! - rank(b)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    slots.forEach((k, n) => (out[k] = ranked[n]!));
  }
  return out;
}

/** The steps view's steps of a session, with the tool calls that have a start (toAtif() reads starts). */
async function viewSteps(db: string, sid: string): Promise<StepShape[]> {
  const steps = await rows(db, `SELECT step, llm_event_id, llm_calls FROM steps WHERE session_id = '${sid}' ORDER BY step`);
  const tools = await rows(db, `SELECT step, coalesce(tool_use_id, start_event_id) AS id FROM tool_calls
    WHERE session_id = '${sid}' AND start_event_id IS NOT NULL`);
  return steps.map((s) => ({
    call: s.llm_event_id === null ? null : String(s.llm_event_id),
    calls: Number(s.llm_calls),
    tools: tools.filter((t) => t.step === s.step).map((t) => String(t.id)).sort(),
  })).filter((s) => s.call !== null || s.tools.length);
}

describe("steps over every Claude Code and Codex adapter fixture", () => {
  // Every Claude Code transcript fixture in one config dir, every Codex rollout in one sessions
  // tree and both hook spools, ingested by the CLI into a throwaway store.
  let env: TmpEnv;
  let db = "";
  let store: SqliteIndexStore;

  before(async () => {
    env = tmpEnv();
    const claude = join(env.root, "claude");
    const codex = join(env.root, "codex");
    const cc = join(FIXTURES, "claude-code");
    for (const dir of readdirSync(cc)) {
      const projects = dir === "config" ? join(cc, dir, "projects") : join(cc, dir, "config", "projects");
      if (existsSync(projects)) cpSync(projects, join(claude, "projects"), { recursive: true });
    }
    const cx = join(FIXTURES, "codex");
    for (const dir of readdirSync(cx)) if (existsSync(join(cx, dir, "sessions"))) cpSync(join(cx, dir, "sessions"), join(codex, "sessions"), { recursive: true });
    const rollout = "rollout-2026-11-01T10-00-00-0193dddd-1111-7222-8333-444455556666.jsonl";
    cpSync(join(cx, "code-mode", rollout), join(codex, "sessions", "2026", "11", "01", rollout));
    for (const agent of ["claude-code", "codex"]) {
      const dir = join(env.dataHome, "spool", agent);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "2026-11-01.jsonl"), local(readFileSync(join(FIXTURES, agent, "hooks.spool.jsonl"), "utf8")));
    }
    ok(["ingest", "--backfill", "--since", "3650d"], { CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude });
    db = join(env.dataHome, "index.db");
    store = await SqliteIndexStore.open(db);
  });
  after(async () => {
    await store?.close();
    env.restore();
  });

  test("each session's steps group its tool calls as toAtif()'s agent steps do", async () => {
    const ids = (await rows(db, "SELECT id, agent FROM sessions ORDER BY agent, id")).map((r) => ({ id: String(r.id), agent: String(r.agent) }));
    assert.ok(ids.filter((s) => s.agent === "claude-code").length >= 10, "the Claude Code fixtures");
    assert.ok(ids.filter((s) => s.agent === "codex").length >= 6, "the Codex fixtures");
    let tools = 0;
    let advisors = 0;
    for (const { id } of ids) {
      const session = (await store.getSession(id))!;
      const want = atifSteps(toAtif(session, stepOrder(await store.listEvents(id))));
      assert.deepEqual(await viewSteps(db, id), want, id);
      tools += want.reduce((n, s) => n + s.tools.length, 0);
      advisors += want.filter((s) => s.calls > 1).length;
    }
    assert.ok(tools > 30, `the fixtures have tool calls (${tools})`);
    assert.ok(advisors > 0, "a step folds an advisor call");
  });

  test("every tool call is in a step of its session, and each step's counts are its rows", async () => {
    assert.deepEqual(await rows(db, "SELECT count(*) AS n FROM tool_calls WHERE step IS NULL"), [{ n: 0 }]);
    assert.deepEqual(
      await rows(db, `SELECT s.session_id, s.step FROM steps s
        WHERE s.tool_calls <> (SELECT count(*) FROM tool_calls t WHERE t.session_id = s.session_id AND t.step = s.step)
          OR s.failed_tools <> (SELECT count(*) FROM tool_calls t WHERE t.session_id = s.session_id AND t.step = s.step AND t.ok = 0)
          OR s.llm_event_id IS NOT (SELECT max(t.llm_event_id) FROM tool_calls t WHERE t.session_id = s.session_id AND t.step = s.step)
            AND s.tool_calls > 0`),
      [],
    );
    // The steps' calls are llm_calls' rows, each once, and their tokens add up to the session's.
    assert.deepEqual(
      await rows(db, `SELECT l.session_id, l.event_id FROM llm_calls l
        WHERE (SELECT count(*) FROM steps s WHERE s.llm_event_id = l.event_id) <> 1
          AND l.event_id NOT IN (SELECT e.id FROM events e WHERE e.kind = 'llm.call' AND json_extract(e.payload, '$.advisor') IS 1)`),
      [],
    );
    const [sums] = await rows(db, `SELECT (SELECT sum(input_tokens) FROM steps) AS steps, (SELECT sum(input_tokens) FROM llm_calls) AS calls,
      (SELECT sum(llm_calls) FROM steps) AS step_calls, (SELECT count(*) FROM llm_calls) AS call_rows`);
    assert.equal(sums!.steps, sums!.calls);
    assert.equal(sums!.step_calls, sums!.call_rows);
  });
});

describe("derived views on hand-written edge cases", () => {
  let env: TmpEnv;
  let db = "";
  const S = "seq";
  const SUB = "seq:sub:sa";
  let n = 0;
  /** An event of `sid` at T0 + ms. */
  const ev = (sid: string, ms: number, kind: AgentEvent["kind"], payload: Record<string, unknown> = {}, over: Partial<AgentEvent> = {}): AgentEvent =>
    event(sid, ++n, { ts: T0 + ms, kind, payload, ...over });

  before(async () => {
    env = tmpEnv();
    const usage = (inputTokens: number, costUsd: number) => ({ inputTokens, costUsd });
    const events: AgentEvent[] = [
      // Before the first prompt: turn 1.
      ev(S, 0, "tool.start", { tool: "Read", toolUseId: "u0" }),
      ev(S, 10, "tool.end", { tool: "Read", toolUseId: "u0", ok: true }),
      ev(S, 1000, "user.message", { text: "first prompt" }, { turnId: "T1" }),
      ev(S, 2000, "tool.start", { tool: "Bash", toolUseId: "u1", command: "npm test" }, { turnId: "T1" }),
      ev(S, 3000, "tool.end", { tool: "Bash", toolUseId: "u1", ok: false, error: "exit 1" }, { turnId: "T1", durationMs: 1000 }),
      ev(S, 3000, "test.result", { runner: "vitest", passed: 3, failed: 2, toolUseId: "u1" }),
      ev(S, 3400, "tool.start", { tool: "Edit", toolUseId: "u2" }),
      ev(S, 3500, "tool.end", { tool: "Edit", toolUseId: "u2", ok: true }),
      ev(S, 3500, "file.change", { path: "a.ts", op: "modify", additions: 2, deletions: 1, tool: "Edit", toolUseId: "u2" }),
      // Not the person's prompts: a task notice, an agent's message, an interrupt, a subagent's prompt.
      ev(S, 4000, "user.message", { text: "<task-notification>done</task-notification>" }),
      ev(S, 4100, "user.message", { text: "carry on", from: "agent" }),
      ev(S, 4200, "user.message", { text: "  [Request interrupted by user]" }),
      ev(S, 4300, "user.message", { text: "look around" }, { subagentId: "sa", turnId: "SUB" }),
      // A model call in the prompt's millisecond belongs to the new turn.
      ev(S, 5000, "user.message", { text: "second prompt" }),
      ev(S, 5000, "llm.call", { responseId: "r1", provider: "anthropic" }, { model: "m", usage: usage(100, 0.01) }),
      ev(S, 5500, "llm.call", { responseId: "r1" }, { model: "m", usage: usage(100, 0.01) }),
      ev(S, 5600, "llm.call", { responseId: "r0", replay: true }, { model: "m", usage: usage(999, 9) }),
      ev(S, 5700, "llm.call", {}, { model: "m", usage: usage(50, 0.005) }),
      // Calls with no tool use id pair in order; one seen only by its end.
      ev(S, 6000, "tool.start", { tool: "Grep" }),
      ev(S, 6100, "tool.start", { tool: "Grep" }),
      ev(S, 6200, "tool.end", { tool: "Grep", ok: true }),
      ev(S, 6300, "tool.end", { tool: "Grep", ok: false, error: "bad pattern" }),
      ev(S, 6400, "tool.end", { tool: "Glob", ok: true }, { durationMs: 50 }),
      // A wrapper cell and the call it ran, which never ends.
      ev(S, 7000, "tool.start", { tool: "exec", toolUseId: "w1", wrapper: true }),
      ev(S, 7100, "tool.start", { tool: "Bash", toolUseId: "c1" }, { parentId: `${S}-e${n}` }),
      ev(S, 7200, "tool.end", { tool: "exec", toolUseId: "w1", wrapper: true, ok: true }),
      ev(S, 7300, "tool.start", { tool: "Agent", toolUseId: "u3" }),
      ev(S, 7310, "subagent.start", { subagentId: "sa", type: "Explore", description: "look", toolUseId: "u3" }),
      ev(S, 7900, "subagent.end", { subagentId: "sa", ok: true, status: "completed" }),
      ev(S, 7950, "tool.end", { tool: "Agent", toolUseId: "u3", ok: true }),
      ev(S, 9000, "user.message", { text: "third prompt" }),
      ev(S, 9500, "turn.end", {}),
      // The subagent's own session: its prompt carries its subagent id.
      ev(SUB, 7400, "user.message", { text: "look around" }, { subagentId: "sa" }),
      ev(SUB, 7500, "tool.start", { tool: "Grep", toolUseId: "g1" }, { subagentId: "sa" }),
      ev(SUB, 7600, "tool.end", { tool: "Grep", toolUseId: "g1", ok: true }, { subagentId: "sa" }),
    ];
    db = await seed(env.dataHome, {
      sessions: [session(S), session(SUB, { parent: { sessionId: S, subagentId: "sa", type: "Explore" } })],
      events,
    });
  });
  after(() => env.restore());

  test("turns: numbered by the person's prompts, with events before the first in turn 1", async () => {
    const got = await rows(db, `SELECT * FROM turns ORDER BY session_id, turn`);
    const at = (ms: number) => T0 + ms;
    assert.deepEqual(
      got.map((r) => [r.session_id, r.turn, r.turn_id, r.started_at, r.ended_at, r.prompt, r.prompt_event_id, r.llm_calls, r.tool_calls, r.tool_errors, r.input_tokens]),
      [
        [S, 1, "T1", at(0), at(4300), "first prompt", `${S}-e3`, 0, 3, 1, null],
        [S, 2, null, at(5000), at(7950), "second prompt", `${S}-e14`, 2, 5, 1, 150],
        [S, 3, null, at(9000), at(9500), "third prompt", `${S}-e31`, 0, 0, 0, null],
        [SUB, 1, null, at(7400), at(7600), "look around", `${SUB}-e33`, 0, 1, 0, null],
      ],
    );
    near(got[1]!.cost_usd, 0.015, "turn 2 cost");
  });

  test("llm_calls: a replay and a repeated response id are left out", async () => {
    const got = await rows(db, `SELECT event_id, turn, provider, input_tokens, cost_usd FROM llm_calls ORDER BY ts`);
    assert.deepEqual(got, [
      { event_id: `${S}-e15`, turn: 2, provider: "anthropic", input_tokens: 100, cost_usd: 0.01 },
      { event_id: `${S}-e18`, turn: 2, provider: null, input_tokens: 50, cost_usd: 0.005 },
    ]);
  });

  test("tool_calls: pairs by id, pairs idless calls in order, keeps an end-only call, drops the wrapper", async () => {
    const got = await rows(db, `SELECT turn, tool_use_id, tool, started_at, ended_at, duration_ms, ok, error, parent_id, start_event_id, end_event_id
      FROM tool_calls WHERE session_id = '${S}' ORDER BY coalesce(started_at, ended_at), tool`);
    const at = (ms: number) => T0 + ms;
    assert.deepEqual(got, [
      { turn: 1, tool_use_id: "u0", tool: "Read", started_at: at(0), ended_at: at(10), duration_ms: 10, ok: 1, error: null, parent_id: null, start_event_id: `${S}-e1`, end_event_id: `${S}-e2` },
      { turn: 1, tool_use_id: "u1", tool: "Bash", started_at: at(2000), ended_at: at(3000), duration_ms: 1000, ok: 0, error: "exit 1", parent_id: null, start_event_id: `${S}-e4`, end_event_id: `${S}-e5` },
      { turn: 1, tool_use_id: "u2", tool: "Edit", started_at: at(3400), ended_at: at(3500), duration_ms: 100, ok: 1, error: null, parent_id: null, start_event_id: `${S}-e7`, end_event_id: `${S}-e8` },
      { turn: 2, tool_use_id: null, tool: "Grep", started_at: at(6000), ended_at: at(6200), duration_ms: 200, ok: 1, error: null, parent_id: null, start_event_id: `${S}-e19`, end_event_id: `${S}-e21` },
      { turn: 2, tool_use_id: null, tool: "Grep", started_at: at(6100), ended_at: at(6300), duration_ms: 200, ok: 0, error: "bad pattern", parent_id: null, start_event_id: `${S}-e20`, end_event_id: `${S}-e22` },
      { turn: 2, tool_use_id: null, tool: "Glob", started_at: at(6350), ended_at: at(6400), duration_ms: 50, ok: 1, error: null, parent_id: null, start_event_id: null, end_event_id: `${S}-e23` },
      { turn: 2, tool_use_id: "c1", tool: "Bash", started_at: at(7100), ended_at: null, duration_ms: null, ok: null, error: null, parent_id: `${S}-e24`, start_event_id: `${S}-e25`, end_event_id: null },
      { turn: 2, tool_use_id: "u3", tool: "Agent", started_at: at(7300), ended_at: at(7950), duration_ms: 650, ok: 1, error: null, parent_id: null, start_event_id: `${S}-e27`, end_event_id: `${S}-e30` },
    ]);
  });

  test("file_changes, tests and subagents take the turn of their event", async () => {
    assert.deepEqual(await rows(db, `SELECT turn, event_id, path, op, additions, deletions, tool, tool_use_id FROM file_changes`), [
      { turn: 1, event_id: `${S}-e9`, path: "a.ts", op: "modify", additions: 2, deletions: 1, tool: "Edit", tool_use_id: "u2" },
    ]);
    assert.deepEqual(await rows(db, `SELECT turn, event_id, runner, passed, failed, skipped, tool_use_id FROM tests`), [
      { turn: 1, event_id: `${S}-e6`, runner: "vitest", passed: 3, failed: 2, skipped: null, tool_use_id: "u1" },
    ]);
    assert.deepEqual(await rows(db, `SELECT session_id, turn, subagent_id, type, description, tool_use_id, child_session_id, started_at, duration_ms, ok, status, start_event_id, end_event_id FROM subagents`), [
      { session_id: S, turn: 2, subagent_id: "sa", type: "Explore", description: "look", tool_use_id: "u3", child_session_id: SUB, started_at: T0 + 7310, duration_ms: 590, ok: 1, status: "completed", start_event_id: `${S}-e28`, end_event_id: `${S}-e29` },
    ]);
  });

  test("each view's columns are the ones DERIVED lists, and no view shadows a table", async () => {
    for (const d of DERIVED) {
      const r = await runSql(db, `SELECT * FROM ${d.name} WHERE 0`, OPTS);
      assert.deepEqual(r.columns, d.columns.map((c) => c.name), d.name);
    }
    const tables = (await rows(db, `SELECT name FROM sqlite_schema`)).map((r) => r.name);
    for (const d of DERIVED) assert.ok(!tables.includes(d.name), `${d.name} is a table or index of the store`);
  });

  test("the CLI refuses writes to the views and leaves the index as it was", () => {
    const before = readFileSync(db);
    const mtime = statSync(db).mtimeMs;
    for (const q of [
      "create view v as select 1",
      "drop view tool_calls",
      "insert into tool_calls (session_id) values ('x')",
      "update turns set prompt = 'x'",
      "delete from llm_calls",
      "with x as (select 1) delete from file_changes",
    ]) {
      const r = cli(["sql", q]);
      assert.equal(r.status, 2, `${q}: ${r.stderr}`);
      assert.match(r.stderr, /only SELECT and WITH|not allowed: sql is read-only/, q);
    }
    assert.equal(statSync(db).mtimeMs, mtime);
    assert.ok(readFileSync(db).equals(before));
  });

  test("past the lexical check, the connection refuses writes through the views, and the CLI and MCP tool call them writes", async () => {
    for (const q of ["insert into tool_calls (session_id) values ('x')", "update turns set prompt = 'x'", "delete from llm_calls"]) {
      await assert.rejects(runUnchecked(db, q, OPTS), (e: unknown) => e instanceof SqlFailed && /because it is a view/.test(e.message) && refusedWrite(e), q);
    }
    for (const q of [
      "drop view tool_calls",
      "create temp view v as select 1",
      "create temp trigger t instead of insert on tool_calls begin select 1; end",
      "create temp table t (a)",
    ]) {
      await assert.rejects(runUnchecked(db, q, OPTS), (e: unknown) => e instanceof SqlFailed && /readonly/.test(e.message) && refusedWrite(e), q);
    }
    await assert.rejects(runUnchecked(db, "select nope from tool_calls", OPTS), (e: unknown) => e instanceof SqlFailed && !refusedWrite(e), "a bad column is not a write");
    const [r] = await rows(db, `SELECT count(*) AS n FROM tool_calls`);
    assert.equal(r!.n, 9, "the views are as they were");
  });

  test("--schema --json lists every table and view, with grain and keys, and the derived views' columns", () => {
    const { relations } = JSON.parse(ok(["sql", "--schema", "--json"]).stdout) as {
      relations: { name: string; type: string; derived: boolean; grain?: string; keys?: string[]; joins?: string[]; columns: { name: string; type: string; desc?: string }[] }[];
    };
    const names = relations.map((r) => r.name);
    assert.deepEqual(names.slice(0, 10), ["sessions", "session_state", "turns", "steps", "llm_calls", "tool_calls", "file_changes", "tests", "subagents", "events"]);
    for (const r of relations) {
      assert.ok(r.grain, `${r.name} has a grain`);
      assert.ok(r.keys?.length, `${r.name} has keys`);
      assert.ok(r.columns.length, `${r.name} has columns`);
    }
    for (const name of Object.keys(BASE_RELATIONS)) assert.ok(names.includes(name), `${name} is listed`);
    for (const d of DERIVED) {
      const r = relations.find((x) => x.name === d.name)!;
      assert.equal(r.type, "view");
      assert.equal(r.derived, true);
      assert.deepEqual(r.keys, d.keys);
      assert.deepEqual(r.columns, d.columns);
    }
    const events = relations.find((r) => r.name === "events")!;
    assert.equal(events.derived, false);
    for (const c of ["parent_id", "trace_id", "span_id", "parent_span_id", "run_id", "source", "cwd_id", "error"]) assert.ok(events.columns.some((x) => x.name === c), c);
  });

  test("--schema prints each relation, its grain and keys, and its columns", () => {
    const out = ok(["sql", "--schema"]).stdout;
    assert.match(out, /^tool_calls {2}derived view$/m);
    assert.match(out, /^ {2}One row per tool call: .*Keys: session_id, tool_use_id\.$/m);
    assert.match(out, /^ {2}Joins: turns on \(session_id, turn\); /m);
    assert.match(out, /^ {4}ok +INTEGER +1 or 0 from the end; NULL when the call has no end/m);
    assert.match(out, /^sessions {2}table$/m);
    assert.match(out, /^ {2}One row per session.*Keys: id\.$/m);
  });

  test("--schema usage errors", () => {
    for (const args of [["sql", "--schema", "select 1"], ["sql", "--schema", "--csv"]]) {
      const r = cli(args);
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    }
    const r = cli(["sql"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /coding\.sh sql --schema/);
  });
});

describe("derived views: one session per counting rule", () => {
  // Each session tests one rule, and each test reads only its sessions. Event ids are
  // `<session>-<name>`, so the order of events in one millisecond is set by their names.
  let env: TmpEnv;
  let db = "";
  const PROXIED = "4a09172e-bc9c-4f31-8277-dea1b1dc4ea0";
  const OTEL = "otel-and-transcript";
  const PROXY = "proxy-and-transcript";
  const ONLY = "proxy-and-gateway";
  const USAGE = "usage-copy";
  const MS = "same-ms";
  const IDLESS = "idless";
  const ENDS = "end-kinds";
  const BOUNDS = "start-end";
  const BARE = "bare";
  const TIDS = "turn-ids";
  const FRAC = "fractions";
  const OTLP = "otlp-only";
  const COPY = "prompt-copy";
  const TWO = "two-copies";
  const EDGE = "copy-5s-before";
  const LATE = "copy-late";
  const STEPS = "steps";
  const built: Session[] = [];
  const at = (ms: number) => T0 + ms;
  const ev = (sid: string, name: string, ms: number, kind: AgentEvent["kind"], payload: Record<string, unknown> = {}, over: Partial<AgentEvent> = {}): AgentEvent =>
    event(sid, 0, { id: `${sid}-${name}`, ts: at(ms), kind, payload, ...over });
  const use = (inputTokens: number, outputTokens: number, costUsd: number) => ({ inputTokens, outputTokens, costUsd });
  // An interactive launch, so the session's stats count its turns (stats.turnsByModel).
  const start = (sid: string) => ev(sid, "0", 0, "session.start", { entrypoint: "cli" });
  const otlp = { source: "otel-log" } as const;
  const gatewayCall = ev(ONLY, "x1", 100, "llm.call", {}, { source: "proxy", model: "m", usage: use(50, 5, 0.005) });
  /** A tool call's start and end; the start's event name is `prefix` + the use id. */
  const tool = (sid: string, id: string, name: string, s: number, e: number, ok: boolean, prefix = "s") => [
    ev(sid, `${prefix}${id}`, s, "tool.start", { tool: name, toolUseId: id }, { source: "transcript" }),
    ev(sid, `e${id}`, e, "tool.end", { tool: name, toolUseId: id, ok }, { source: "transcript" }),
  ];

  before(async () => {
    env = tmpEnv();
    const proxied = readFileSync(new URL("../fixtures/proxy/claude-code-proxied.jsonl", import.meta.url), "utf8")
      .trim().split("\n").map((l) => JSON.parse(l) as AgentEvent);
    const counted = {
      [PROXIED]: proxied,
      // An agent's OTLP logs repeat the calls its transcript records.
      [OTEL]: [
        ev(OTEL, "p", 0, "user.message", { text: "go" }, { source: "transcript" }),
        ev(OTEL, "t1", 100, "llm.call", { messageId: "m1" }, { source: "transcript", model: "m", usage: use(100, 10, 0.01), durationMs: 40 }),
        ev(OTEL, "o1", 120, "llm.call", {}, { source: "otel-log", model: "m", usage: use(100, 10, 0.01), durationMs: 40 }),
        ev(OTEL, "t2", 200, "llm.call", { messageId: "m2" }, { source: "transcript", model: "m", usage: use(200, 20, 0.02) }),
        ev(OTEL, "o2", 220, "llm.call", {}, { source: "otel-log", model: "m", usage: use(200, 20, 0.02) }),
      ],
      // The proxy records the calls the transcript records.
      [PROXY]: [
        ev(PROXY, "p", 0, "user.message", { text: "go" }, { source: "transcript" }),
        ev(PROXY, "t1", 100, "llm.call", { messageId: "m1" }, { source: "transcript", model: "m", usage: use(100, 10, 0.01) }),
        ev(PROXY, "x1", 110, "llm.call", { messageId: "m1" }, { source: "proxy", model: "m", usage: use(100, 10, 0.01) }),
        ev(PROXY, "t2", 200, "llm.call", { messageId: "m2" }, { source: "transcript", model: "m", usage: use(200, 20, 0.02) }),
        ev(PROXY, "x2", 210, "llm.call", { messageId: "m2" }, { source: "proxy", model: "m", usage: use(200, 20, 0.02) }),
      ],
      // A gateway's bill (`coding.sh gateway enrich`) is a span, not another capture of the call: the proxy's call counts.
      [ONLY]: [
        ev(ONLY, "p", 0, "user.message", { text: "go" }),
        gatewayCall,
        generationEvent(gatewayCall, { id: "gen_1", totalCostUsd: 0.006 }, "generation-id"),
      ],
      // The agent's OTLP logs are the session's only capture: their prompts open turns and their calls count.
      [OTLP]: [
        start(OTLP),
        ev(OTLP, "p1", 10, "user.message", { text: "one" }, otlp),
        ev(OTLP, "c1", 100, "llm.call", {}, { ...otlp, model: "m", usage: use(10, 1, 0.001) }),
        ev(OTLP, "p2", 1000, "user.message", { text: "two" }, otlp),
        ev(OTLP, "c2", 1100, "llm.call", {}, { ...otlp, model: "m", usage: use(20, 2, 0.002) }),
      ],
      // A hook's prompts, each copied by the agent's OTLP logs a few milliseconds later, then work in each view.
      [COPY]: [
        start(COPY),
        ev(COPY, "p1", 10, "user.message", { text: "one" }, { source: "hook" }),
        ev(COPY, "q1", 13, "user.message", { text: "one" }, otlp),
        ev(COPY, "c1", 100, "llm.call", {}, { source: "hook", model: "m", usage: use(10, 1, 0.001) }),
        ev(COPY, "p2", 1000, "user.message", { text: "two" }, { source: "hook" }),
        ev(COPY, "q2", 1004, "user.message", { text: "two" }, otlp),
        ev(COPY, "c2", 1100, "llm.call", {}, { source: "hook", model: "m", usage: use(20, 2, 0.002) }),
        ev(COPY, "t1", 1200, "tool.start", { tool: "Bash", toolUseId: "u" }),
        ev(COPY, "f", 1250, "file.change", { path: "a.ts", op: "modify", toolUseId: "u" }),
        ev(COPY, "t2", 1300, "tool.end", { tool: "Bash", toolUseId: "u", ok: true }),
        ev(COPY, "r", 1300, "test.result", { runner: "vitest", passed: 1, failed: 0, toolUseId: "u" }),
        ev(COPY, "s1", 1400, "subagent.start", { subagentId: "s" }),
        ev(COPY, "s2", 1500, "subagent.end", { subagentId: "s", ok: true }),
      ],
      // Two copies before the hook's first prompt: the second is the prompt's copy, the first opens a turn.
      [TWO]: [
        start(TWO),
        ev(TWO, "q1", 10, "user.message", { text: "one" }, otlp),
        ev(TWO, "q2", 1000, "user.message", { text: "two" }, otlp),
        ev(TWO, "p2", 1500, "user.message", { text: "two" }, { source: "hook" }),
        ev(TWO, "c2", 1600, "llm.call", {}, { model: "m" }),
      ],
      // A copy 5 s before the hook's prompt is its copy; 5 s and 1 ms before, it opens a turn of its own.
      [EDGE]: [
        start(EDGE),
        ev(EDGE, "q1", 10, "user.message", { text: "one" }, otlp),
        ev(EDGE, "p1", 5010, "user.message", { text: "one" }, { source: "hook" }),
        ev(EDGE, "c1", 5100, "llm.call", {}, { model: "m" }),
      ],
      [LATE]: [
        start(LATE),
        ev(LATE, "q1", 10, "user.message", { text: "one" }, otlp),
        ev(LATE, "p1", 5011, "user.message", { text: "one" }, { source: "hook" }),
        ev(LATE, "c1", 5100, "llm.call", {}, { model: "m" }),
      ],
      // Of the calls that share a response id, the first with usage counts.
      [USAGE]: [
        ev(USAGE, "p", 0, "user.message", { text: "go" }),
        ev(USAGE, "a", 100, "llm.call", { responseId: "r1" }, { model: "m" }),
        ev(USAGE, "b", 200, "llm.call", { responseId: "r1" }, { model: "m", usage: use(70, 7, 0.007) }),
        ev(USAGE, "c", 300, "llm.call", { responseId: "r2" }, { model: "m", usage: { inputTokens: 0 } }),
        ev(USAGE, "d", 400, "llm.call", { responseId: "r2" }, { model: "m" }),
      ],
    };
    for (const events of Object.values(counted)) built.push(buildSession(events));
    const events: AgentEvent[] = [
      ...Object.values(counted).flat(),
      // A file change and a tool call in the millisecond of a prompt, stored before it.
      ev(MS, "a", 0, "user.message", { text: "one" }),
      ev(MS, "b1", 1000, "file.change", { path: "x.ts", op: "add" }),
      ev(MS, "b2", 1000, "tool.start", { tool: "Read", toolUseId: "u" }),
      ev(MS, "c", 1000, "user.message", { text: "two" }),
      ev(MS, "d", 1100, "tool.end", { tool: "Read", toolUseId: "u", ok: true }),
      ev(MS, "e", 1100, "test.result", { runner: "vitest", passed: 2, failed: 0, toolUseId: "u" }),
      // Calls with no tool use id, more starts than ends and more ends than starts; an empty id is no id.
      ev(IDLESS, "p", 0, "user.message", { text: "go" }),
      ev(IDLESS, "s1", 100, "tool.start", { tool: "Grep" }),
      ev(IDLESS, "s2", 200, "tool.start", { tool: "Grep" }),
      ev(IDLESS, "e1", 300, "tool.end", { tool: "Grep", ok: true }),
      ev(IDLESS, "s3", 400, "tool.start", { tool: "Glob" }),
      ev(IDLESS, "e2", 500, "tool.end", { tool: "Glob", ok: true }),
      ev(IDLESS, "e3", 600, "tool.end", { tool: "Glob", ok: false, error: "bad" }, { durationMs: 50 }),
      ev(IDLESS, "s4", 700, "tool.start", { tool: "Read", toolUseId: "" }),
      ev(IDLESS, "s5", 710, "tool.start", { tool: "Read", toolUseId: "" }),
      ev(IDLESS, "e4", 720, "tool.end", { tool: "Read", toolUseId: "", ok: true }),
      ev(IDLESS, "f", 720, "file.change", { path: "a.ts", op: "modify", toolUseId: "" }),
      ev(IDLESS, "e5", 730, "tool.end", { tool: "Read", toolUseId: "", ok: true }),
      // A turn.end is stamped at its end: its duration does not move the turn's end.
      ev(ENDS, "p", 0, "user.message", { text: "go" }),
      ev(ENDS, "l", 1500, "llm.call", {}, { model: "m", durationMs: 300 }),
      ev(ENDS, "t", 1700, "turn.end", {}, { durationMs: 1700 }),
      // session.start and session.end are not part of a turn.
      ev(BOUNDS, "a", 0, "session.start"),
      ev(BOUNDS, "p", 100, "user.message", { text: "go" }),
      ev(BOUNDS, "b", 200, "tool.start", { tool: "Read", toolUseId: "r" }),
      ev(BOUNDS, "c", 300, "tool.end", { tool: "Read", toolUseId: "r", ok: true }),
      ev(BOUNDS, "z", 5000, "session.end"),
      ev(BARE, "a", 0, "session.start"),
      ev(BARE, "z", 1000, "session.end"),
      // Two turn ids on the session's own thread (the later sorts first) and one on a subagent's event.
      ev(TIDS, "p", 0, "user.message", { text: "go" }),
      ev(TIDS, "s", 50, "llm.call", {}, { model: "m", turnId: "AA", subagentId: "sub" }),
      ev(TIDS, "a", 100, "tool.start", { tool: "Read", toolUseId: "r" }, { turnId: "Z" }),
      ev(TIDS, "b", 200, "tool.end", { tool: "Read", toolUseId: "r", ok: true }, { turnId: "A" }),
      // Durations with a fraction.
      ev(FRAC, "p", 0, "user.message", { text: "go" }),
      ev(FRAC, "e", 1000, "tool.end", { tool: "Glob", ok: true }, { durationMs: 10.6 }),
      ev(FRAC, "se", 2000, "subagent.end", { subagentId: "q", ok: true }, { durationMs: 20.4 }),
      ev(FRAC, "l", 2500, "llm.call", { ttftMs: 12.5 }, { model: "m", durationMs: 100.4 }),
      // Steps: a tool call before the turn's first model call; a call with a proxy copy, an OTLP logs
      // copy and an advisor call; an agent's notice; a tool start in the millisecond of a call, stored
      // before it; a compaction; a second copy of a call under its response id, and a replay; a call
      // stamped after the tool call before it, as Codex stamps a late-written call; a second turn that
      // starts with a tool call.
      ev(STEPS, "p1", 0, "user.message", { text: "go" }, { source: "transcript" }),
      ...tool(STEPS, "u0", "Read", 50, 60, true),
      ev(STEPS, "c1", 100, "llm.call", { messageId: "m1" }, { source: "transcript", model: "m", usage: use(100, 10, 0.01), durationMs: 40 }),
      ev(STEPS, "x1", 110, "llm.call", { messageId: "m1" }, { source: "proxy", model: "m", usage: use(100, 10, 0.01) }),
      ev(STEPS, "o1", 120, "llm.call", {}, { source: "otel-log", model: "m", usage: use(100, 10, 0.01) }),
      ev(STEPS, "v1", 130, "llm.call", { advisor: true, executorMessageId: "m1" }, { source: "transcript", model: "adv", usage: use(30, 3, 0.003) }),
      ...tool(STEPS, "u1", "Bash", 200, 300, false),
      ev(STEPS, "n", 350, "user.message", { text: "<task-notification>done</task-notification>" }, { source: "transcript" }),
      ...tool(STEPS, "u2", "Grep", 400, 450, true),
      ev(STEPS, "c2", 500, "llm.call", { messageId: "m2" }, { source: "transcript", model: "m", usage: use(200, 20, 0.02), durationMs: 50 }),
      ...tool(STEPS, "u3", "Read", 500, 520, true, "a"),
      ev(STEPS, "k", 600, "context.compact", { trigger: "auto" }),
      ...tool(STEPS, "u4", "Edit", 700, 750, true),
      ev(STEPS, "c3", 800, "llm.call", { messageId: "m3", responseId: "r3" }, { source: "transcript", model: "m", usage: use(50, 5, 0.005), durationMs: 20 }),
      ev(STEPS, "d3", 850, "llm.call", { responseId: "r3" }, { source: "otel", model: "m", usage: use(50, 5, 0.005) }),
      ...tool(STEPS, "u5", "Bash", 900, 950, true),
      ev(STEPS, "r", 960, "llm.call", { replay: true }, { source: "transcript", model: "m", usage: use(999, 9, 0.9) }),
      ...tool(STEPS, "u6", "Bash", 1000, 1050, true),
      ev(STEPS, "c4", 1100, "llm.call", { messageId: "m4" }, { source: "transcript", model: "m", usage: use(60, 6, 0.006) }),
      ev(STEPS, "p2", 2000, "user.message", { text: "next" }, { source: "transcript" }),
      ...tool(STEPS, "u7", "Read", 2100, 2150, true),
      ev(STEPS, "c5", 2200, "llm.call", { messageId: "m5" }, { source: "transcript", model: "m2" }),
    ];
    const plain = [MS, IDLESS, ENDS, BOUNDS, BARE, TIDS, FRAC, STEPS].map((id) => session(id));
    db = await seed(env.dataHome, { sessions: [...built, ...plain], events });
  });
  after(() => env.restore());

  test("llm_calls and turns count each call once, with the session's call count, tokens and cost", async () => {
    const [proxy] = await rows(db, `SELECT count(*) AS n FROM events WHERE session_id = '${PROXIED}' AND kind = 'llm.call' AND source = 'proxy'`);
    assert.equal(proxy!.n, 2, "the fixture's proxy recorded both calls the hook recorded");
    for (const s of built) {
      const sums = `sum(input_tokens) AS input, sum(output_tokens) AS output, sum(cache_read_tokens) AS cache_read,
        sum(cache_write_tokens) AS cache_write, sum(cost_usd) AS cost`;
      const [calls] = await rows(db, `SELECT count(*) AS n, ${sums} FROM llm_calls WHERE session_id = '${s.id}'`);
      const [turns] = await rows(db, `SELECT sum(llm_calls) AS n, ${sums} FROM turns WHERE session_id = '${s.id}'`);
      const u = s.stats.usage ?? {};
      // The stats add the gateway's bill (its span's cost: what it billed less what the call reported); the views give each call's own cost.
      const bill = s.id === ONLY ? 0.001 : 0;
      for (const [what, r] of [["llm_calls", calls!], ["turns", turns!]] as const) {
        // The stats count each call of a repeated response id; the view keeps one.
        if (s.id !== USAGE) assert.equal(r.n, s.stats.latency?.llmCalls, `${s.id} ${what} calls`);
        assert.equal(r.input ?? 0, u.inputTokens ?? 0, `${s.id} ${what} input`);
        assert.equal(r.output ?? 0, u.outputTokens ?? 0, `${s.id} ${what} output`);
        assert.equal(r.cache_read ?? 0, u.cacheReadTokens ?? 0, `${s.id} ${what} cache read`);
        assert.equal(r.cache_write ?? 0, u.cacheWriteTokens ?? 0, `${s.id} ${what} cache write`);
        near(r.cost ?? 0, (u.costUsd ?? 0) - bill, `${s.id} ${what} cost`);
      }
    }
  });

  test("llm_calls drops the proxy's and the OTLP logs' copies, and keeps the copy that carries usage", async () => {
    const got = await rows(db, `SELECT session_id, event_id, source, input_tokens FROM llm_calls
      WHERE session_id IN ('${PROXIED}', '${OTEL}', '${PROXY}', '${ONLY}', '${USAGE}') ORDER BY session_id, ts`);
    assert.deepEqual(got.map((r) => [r.session_id === PROXIED ? "proxied" : r.session_id, r.source, r.input_tokens]), [
      ["proxied", "hook", 120],
      ["proxied", "hook", 120],
      [OTEL, "transcript", 100],
      [OTEL, "transcript", 200],
      [ONLY, "proxy", 50],
      [PROXY, "transcript", 100],
      [PROXY, "transcript", 200],
      [USAGE, null, 70],
      [USAGE, null, 0],
    ]);
    assert.deepEqual(got.filter((r) => r.session_id === USAGE).map((r) => r.event_id), [`${USAGE}-b`, `${USAGE}-c`]);
  });

  test("llm_calls keeps the OTLP logs' calls of a session they alone captured", async () => {
    assert.deepEqual(await rows(db, `SELECT turn, event_id, source FROM llm_calls WHERE session_id = '${OTLP}' ORDER BY ts`), [
      { turn: 1, event_id: `${OTLP}-c1`, source: "otel-log" },
      { turn: 2, event_id: `${OTLP}-c2`, source: "otel-log" },
    ]);
  });

  test("turns counts a person's prompt once when the agent's OTLP logs copy it, as the session's turn stats do", async () => {
    let compared = 0;
    for (const s of built) {
      if (!s.stats.turnsByModel) continue;
      const fold = Object.values(s.stats.turnsByModel).reduce((n, t) => n + t.turns, 0);
      const [r] = await rows(db, `SELECT count(*) AS n FROM turns WHERE session_id = '${s.id}'`);
      assert.equal(r!.n, fold, `${s.id} turns`);
      compared++;
    }
    assert.equal(compared, 5, "the sessions with an interactive launch");
    const got = await rows(db, `SELECT session_id, turn, started_at, prompt_event_id FROM turns
      WHERE session_id IN ('${OTLP}', '${COPY}', '${TWO}', '${EDGE}', '${LATE}') ORDER BY session_id, turn`);
    // A copy that opens no turn moves no turn's start: the turn its prompt took over starts at the prompt.
    assert.deepEqual(got.map((r) => [r.session_id, r.turn, Number(r.started_at) - T0, r.prompt_event_id]), [
      [EDGE, 1, 5010, `${EDGE}-p1`],
      [LATE, 1, 10, `${LATE}-q1`],
      [LATE, 2, 5011, `${LATE}-p1`],
      [OTLP, 1, 10, `${OTLP}-p1`],
      [OTLP, 2, 1000, `${OTLP}-p2`],
      [COPY, 1, 10, `${COPY}-p1`],
      [COPY, 2, 1000, `${COPY}-p2`],
      [TWO, 1, 10, `${TWO}-q1`],
      [TWO, 2, 1500, `${TWO}-p2`],
    ]);
    for (const view of ["llm_calls", "tool_calls", "file_changes", "tests", "subagents"]) {
      const [r] = await rows(db, `SELECT max(turn) AS turn FROM ${view} WHERE session_id = '${COPY}'`);
      assert.equal(r!.turn, 2, `${view}: the work after the second prompt`);
    }
  });

  test("under a filter on session_id, every read of events in every view goes through events_session_ts", async () => {
    // SQLite pushes the filter into a subquery only when all its windows share one PARTITION BY.
    for (const filter of [`= '${COPY}'`, `IN ('${COPY}', '${TWO}')`]) {
      for (const d of DERIVED.filter((x) => x.columns.some((c) => c.name === "session_id"))) {
        const plan = await runUnchecked(db, `EXPLAIN QUERY PLAN SELECT * FROM ${d.name} WHERE session_id ${filter}`, OPTS);
        const reads = plan.rows.map((r) => String(r[plan.columns.indexOf("detail")])).filter((s) => /\b(SCAN|SEARCH) e\b/.test(s));
        assert.ok(reads.length > 0, `${d.name} reads events`);
        for (const s of reads) assert.match(s, /^SEARCH e USING (COVERING )?INDEX events_session_ts \(session_id=\?/, `${d.name} ${filter}: ${s}`);
      }
    }
  });

  test("an event in the millisecond of a prompt belongs to the prompt's turn, even when stored before it", async () => {
    assert.deepEqual(await rows(db, `SELECT turn, event_id FROM file_changes WHERE session_id = '${MS}'`), [{ turn: 2, event_id: `${MS}-b1` }]);
    assert.deepEqual(await rows(db, `SELECT turn, start_event_id FROM tool_calls WHERE session_id = '${MS}'`), [{ turn: 2, start_event_id: `${MS}-b2` }]);
    assert.deepEqual(await rows(db, `SELECT turn, started_at, ended_at, tool_calls FROM turns WHERE session_id = '${MS}' ORDER BY turn`), [
      { turn: 1, started_at: at(0), ended_at: at(0), tool_calls: 0 },
      { turn: 2, started_at: at(1000), ended_at: at(1100), tool_calls: 1 },
    ]);
  });

  test("tool_calls pairs calls with no tool use id when starts and ends do not balance, and an empty id is no id", async () => {
    const got = await rows(db, `SELECT tool_use_id, tool, started_at, ended_at, duration_ms, ok, start_event_id, end_event_id
      FROM tool_calls WHERE session_id = '${IDLESS}' ORDER BY coalesce(started_at, ended_at)`);
    const id = (name: string | null) => (name ? `${IDLESS}-${name}` : null);
    const call = (tool: string, s: string | null, e: string | null, started: number, ended: number | null, duration: number | null, ok: number | null) =>
      ({ tool_use_id: null, tool, started_at: at(started), ended_at: ended === null ? null : at(ended), duration_ms: duration, ok, start_event_id: id(s), end_event_id: id(e) });
    assert.deepEqual(got, [
      call("Grep", "s1", "e1", 100, 300, 200, 1),
      call("Grep", "s2", null, 200, null, null, null),
      call("Glob", "s3", "e2", 400, 500, 100, 1),
      call("Glob", null, "e3", 550, 600, 50, 0),
      call("Read", "s4", "e4", 700, 720, 20, 1),
      call("Read", "s5", "e5", 710, 730, 20, 1),
    ]);
    assert.deepEqual(await rows(db, `SELECT tool_use_id FROM file_changes WHERE session_id = '${IDLESS}'`), [{ tool_use_id: null }]);
  });

  test("turns: an end-stamped event ends at its time, and session.start and session.end are left out", async () => {
    assert.deepEqual(await rows(db, `SELECT turn, started_at, ended_at FROM turns WHERE session_id = '${ENDS}'`), [{ turn: 1, started_at: at(0), ended_at: at(1800) }]);
    assert.deepEqual(await rows(db, `SELECT turn, started_at, ended_at, prompt FROM turns WHERE session_id = '${BOUNDS}'`), [{ turn: 1, started_at: at(100), ended_at: at(300), prompt: "go" }]);
    assert.deepEqual(await rows(db, `SELECT * FROM turns WHERE session_id = '${BARE}'`), []);
  });

  test("turns.turn_id is the first turn id by time on the session's own thread", async () => {
    assert.deepEqual(await rows(db, `SELECT turn, turn_id FROM turns WHERE session_id = '${TIDS}'`), [{ turn: 1, turn_id: "Z" }]);
  });

  test("durations keep their fraction, and times worked out from them are whole milliseconds", async () => {
    assert.deepEqual(await rows(db, `SELECT started_at, duration_ms FROM tool_calls WHERE session_id = '${FRAC}'`), [{ started_at: at(989), duration_ms: 10.6 }]);
    assert.deepEqual(await rows(db, `SELECT started_at, duration_ms FROM subagents WHERE session_id = '${FRAC}'`), [{ started_at: at(1980), duration_ms: 20.4 }]);
    assert.deepEqual(await rows(db, `SELECT duration_ms, ttft_ms FROM llm_calls WHERE session_id = '${FRAC}'`), [{ duration_ms: 100.4, ttft_ms: 12.5 }]);
    assert.deepEqual(await rows(db, `SELECT ended_at FROM turns WHERE session_id = '${FRAC}'`), [{ ended_at: at(2600) }]);
  });

  test("steps: a call and the tool calls after it, up to the next call, turn or compaction", async () => {
    const id = (name: string | null) => (name ? `${STEPS}-${name}` : null);
    const got = await rows(db, `SELECT turn, step, llm_event_id, model, llm_calls, tool_calls, failed_tools,
        input_tokens, output_tokens, cost_usd, first_ts, last_ts FROM steps WHERE session_id = '${STEPS}' ORDER BY step`);
    const step = (turn: number, n: number, call: string | null, model: string | null, calls: number, tools: number, failed: number,
      input: number | null, output: number | null, cost: number | null, first: number, last: number) =>
      ({ turn, step: n, llm_event_id: id(call), model, llm_calls: calls, tool_calls: tools, failed_tools: failed,
        input_tokens: input, output_tokens: output, cost_usd: cost, first_ts: at(first), last_ts: at(last) });
    assert.deepEqual(got.map((r) => ({ ...r, cost_usd: r.cost_usd === null ? null : Math.round(Number(r.cost_usd) * 1e6) / 1e6 })), [
      // The turn's tool call before its first model call: a step with no call.
      step(1, 1, null, null, 0, 1, 0, null, null, null, 50, 60),
      // The proxy's and the OTLP logs' copies open no step; the advisor call adds its tokens.
      step(1, 2, "c1", "m", 2, 2, 1, 130, 13, 0.013, 100, 450),
      step(1, 3, "c2", "m", 1, 1, 0, 200, 20, 0.02, 500, 550),
      step(1, 4, null, null, 0, 1, 0, null, null, null, 700, 750),
      step(1, 5, "c3", "m", 1, 2, 0, 50, 5, 0.005, 800, 1050),
      step(1, 6, "c4", "m", 1, 0, 0, 60, 6, 0.006, 1100, 1100),
      step(2, 7, null, null, 0, 1, 0, null, null, null, 2100, 2150),
      step(2, 8, "c5", "m2", 1, 0, 0, null, null, null, 2200, 2200),
    ]);
    assert.deepEqual(await rows(db, `SELECT tool_use_id, turn, step, llm_event_id FROM tool_calls WHERE session_id = '${STEPS}' ORDER BY started_at`), [
      { tool_use_id: "u0", turn: 1, step: 1, llm_event_id: null },
      // After the call and its proxy and OTLP logs copies, and after an agent's notice, which opens no turn.
      { tool_use_id: "u1", turn: 1, step: 2, llm_event_id: id("c1") },
      { tool_use_id: "u2", turn: 1, step: 2, llm_event_id: id("c1") },
      // In the call's millisecond: the call sorts first.
      { tool_use_id: "u3", turn: 1, step: 3, llm_event_id: id("c2") },
      // After a compaction, before the next call.
      { tool_use_id: "u4", turn: 1, step: 4, llm_event_id: null },
      // After a second copy of the call and after a replay.
      { tool_use_id: "u5", turn: 1, step: 5, llm_event_id: id("c3") },
      // Before a call stamped late, at its usage record: the step before it.
      { tool_use_id: "u6", turn: 1, step: 5, llm_event_id: id("c3") },
      { tool_use_id: "u7", turn: 2, step: 7, llm_event_id: null },
    ]);
    // Every model call llm_calls keeps is in a step, and the steps add up to the turns.
    assert.deepEqual(
      await rows(db, `SELECT t.turn, t.llm_calls, t.tool_calls, t.input_tokens, (SELECT sum(s.llm_calls) FROM steps s WHERE s.session_id = t.session_id AND s.turn = t.turn) AS step_calls,
          (SELECT sum(s.tool_calls) FROM steps s WHERE s.session_id = t.session_id AND s.turn = t.turn) AS step_tools,
          (SELECT sum(s.input_tokens) FROM steps s WHERE s.session_id = t.session_id AND s.turn = t.turn) AS step_input
        FROM turns t WHERE t.session_id = '${STEPS}' ORDER BY t.turn`),
      [
        { turn: 1, llm_calls: 5, tool_calls: 7, input_tokens: 440, step_calls: 5, step_tools: 7, step_input: 440 },
        { turn: 2, llm_calls: 1, tool_calls: 1, input_tokens: null, step_calls: 1, step_tools: 1, step_input: null },
      ],
    );
  });

  test("every value has the type DERIVED gives its column", async () => {
    // exp_runs reads experiments, which this store has none of; its own tests check its types.
    for (const d of DERIVED.filter((x) => x.name !== "exp_runs")) {
      const cols = d.columns.map((c) => `typeof(${c.name}) AS ${c.name}`).join(", ");
      const types = await rows(db, `SELECT DISTINCT ${cols} FROM ${d.name}`);
      assert.ok(types.length > 0, `${d.name} has rows`);
      for (const r of types) for (const c of d.columns) assert.ok(ALLOWED_TYPES[c.type]!.includes(r[c.name] as string), `${d.name}.${c.name} is ${r[c.name]}, not ${c.type}`);
    }
  });
});

describe("steps and tool_calls on a generated store, against the step rule worked out in JS", () => {
  // 60 sessions of random events, many in one millisecond: prompts, notices, compactions, model calls
  // with copies, replays and advisor calls, tool calls with and without a use id. The expected steps
  // and turns are worked out from llm_calls' and tool_calls' rows, the prompts and the compactions.
  let env: TmpEnv;
  let db = "";
  const events: AgentEvent[] = [];
  /** The prompts that open a turn, the compactions and the advisor calls, by event id. */
  const prompts = new Set<string>();
  const compacts = new Set<string>();
  const advisors = new Set<string>();

  before(async () => {
    env = tmpEnv();
    let state = 7;
    const rnd = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), state | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!;
    /** `o` without its undefined fields; an empty string or false stays. */
    const given = <T extends object>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
      Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
    const sessions: Session[] = [];
    for (let i = 0; i < 60; i++) {
      const sid = `gen${i}`;
      sessions.push(session(sid));
      for (let k = 0, n = 10 + Math.floor(rnd() * 30); k < n; k++) {
        // Ids in random order, so a millisecond's rows are not in the order they were made.
        const id = `${sid}-${Math.floor(rnd() * 1e6).toString(36)}-${k}`;
        const ts = T0 + Math.floor(rnd() * 20) * 100;
        const r = rnd();
        const e = (kind: AgentEvent["kind"], payload: Record<string, unknown>, over: Partial<AgentEvent> = {}): void => {
          events.push({ id, v: 0, sessionId: sid, ts, agent: "claude-code", kind, payload, ...over });
        };
        if (r < 0.15) {
          const text = pick(["go", "next", "<task-notification>done</task-notification>", "  [Request interrupted by user]", "<system-reminder>x</system-reminder>"]);
          const agent = rnd() < 0.1;
          const sub = rnd() < 0.1;
          if (!agent && !sub && (text === "go" || text === "next")) prompts.add(id);
          e("user.message", given({ text, from: agent ? "agent" : undefined }), given({ subagentId: sub ? "sa" : undefined }));
        } else if (r < 0.2) {
          compacts.add(id);
          e("context.compact", { trigger: "auto" });
        } else if (r < 0.5) {
          const advisor = rnd() < 0.15;
          if (advisor) advisors.add(id);
          const responseId = pick([undefined, "a", "b", "c"]);
          const input = pick([undefined, 0, 10, 100]);
          const duration = pick([undefined, 40, 12.6]);
          const source = pick([undefined, "transcript", "proxy", "otel-log"]);
          e(
            "llm.call",
            given({ responseId, replay: rnd() < 0.1 || undefined, advisor: advisor || undefined }),
            given({ model: "m", usage: input === undefined ? undefined : { inputTokens: input }, durationMs: duration, source }),
          );
        } else {
          const toolUseId = pick([undefined, "u1", "u2", "u3", ""]);
          const payload = given({ tool: pick(["Read", "Bash"]), toolUseId });
          if (rnd() < 0.5) e("tool.start", payload);
          else {
            const done = pick([undefined, true, false]);
            const duration = pick([undefined, 30, 20.5]);
            e("tool.end", { ...payload, ...given({ ok: done }) }, given({ durationMs: duration }));
          }
        }
      }
    }
    db = await seed(env.dataHome, { sessions, events });
  });
  after(() => env.restore());

  test("each tool call's turn, step and call, and each step's rows, follow the step rule", async () => {
    const calls = await rows(db, "SELECT session_id, event_id, turn, ts, duration_ms, input_tokens FROM llm_calls");
    const tools = await rows(db, "SELECT session_id, turn, started_at, ended_at, ok, start_event_id, end_event_id, step, llm_event_id FROM tool_calls");
    const steps = await rows(db, "SELECT session_id, turn, step, llm_event_id, llm_calls, tool_calls, failed_tools, input_tokens, first_ts, last_ts FROM steps");
    interface Mark { sid: string; ts: number; rank: number; id: string; row?: Row; last?: number }
    const marks: Mark[] = [
      ...events.filter((e) => prompts.has(e.id) || compacts.has(e.id)).map((e) => ({ sid: e.sessionId, ts: e.ts, rank: 0, id: e.id })),
      ...calls.map((r) => ({ sid: String(r.session_id), ts: Number(r.ts), rank: advisors.has(String(r.event_id)) ? 2 : 1, id: String(r.event_id), row: r,
        last: Math.round(Number(r.ts) + Number(r.duration_ms ?? 0)) })),
      // A call seen only by its end takes its place at the end, not at the start its duration gives.
      ...tools.map((r) => ({ sid: String(r.session_id), ts: Number(r.start_event_id === null ? r.ended_at : r.started_at), rank: 3,
        id: String(r.start_event_id ?? r.end_event_id), row: r, last: Number(r.ended_at ?? r.started_at) })),
    ].sort((a, b) => (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : a.ts - b.ts || a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
    // In step order: a prompt or a compaction ends the step; a model call opens one; an advisor or a
    // tool call joins the open step, or opens one with no call when none is open.
    const wantTools: Row[] = [];
    const wantSteps: Row[] = [];
    let sid = "";
    let step = 0;
    let open = false;
    let call: string | null = null;
    let turn = 0;
    for (const m of marks) {
      if (m.sid !== sid) [sid, step, open, call, turn] = [m.sid, 0, false, null, 0];
      if (m.rank === 0) {
        [open, call] = [false, null];
        if (prompts.has(m.id)) turn++;
        continue;
      }
      if (m.rank === 1 || !open) {
        [step, open, call] = [step + 1, true, m.rank === 1 ? m.id : null];
        wantSteps.push({ session_id: sid, turn: Math.max(1, turn), step, llm_event_id: call, llm_calls: 0, tool_calls: 0, failed_tools: 0, input_tokens: null, first_ts: m.ts, last_ts: m.last });
      }
      const s = wantSteps.at(-1)!;
      s.last_ts = Math.max(Number(s.last_ts), m.last!);
      if (m.rank === 3) {
        s.tool_calls = Number(s.tool_calls) + 1;
        if (m.row!.ok === 0) s.failed_tools = Number(s.failed_tools) + 1;
        wantTools.push({ ...m.row, turn: Math.max(1, turn), step, llm_event_id: call });
      } else {
        // llm_calls takes its turn by its own windows: the rule's turn has to agree with it.
        assert.equal(m.row!.turn, Math.max(1, turn), `${m.id} turn`);
        s.llm_calls = Number(s.llm_calls) + 1;
        if (m.row!.input_tokens !== null) s.input_tokens = Number(s.input_tokens ?? 0) + Number(m.row!.input_tokens);
      }
    }
    const key = (r: Row): string => `${r.session_id}|${r.step}|${r.start_event_id}|${r.end_event_id}`;
    const byKey = (a: Row, b: Row): number => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
    assert.deepEqual([...tools].sort(byKey), wantTools.sort(byKey));
    assert.deepEqual([...steps].sort(byKey), wantSteps.sort(byKey));
    // The cases the rule turns on are there.
    assert.ok(wantTools.filter((t) => t.llm_event_id === null).length > 50, "tool calls with no call before them since a prompt or compaction");
    assert.ok(wantSteps.filter((s) => Number(s.llm_calls) > 1).length > 10, "steps that fold an advisor call");
    assert.ok(new Set(wantTools.map((t) => t.session_id)).size > 50 && wantSteps.some((s) => Number(s.turn) > 3), "sessions with several turns");
    // turns counts its tool calls on its own pairing of the starts and ends.
    assert.deepEqual(await rows(db, `SELECT t.session_id, t.turn FROM turns t
      WHERE t.tool_calls <> (SELECT count(*) FROM tool_calls c WHERE c.session_id = t.session_id AND c.turn = t.turn)`), []);
    const [n] = await rows(db, "SELECT (SELECT sum(tool_calls) FROM turns) AS turns, (SELECT count(*) FROM tool_calls) AS calls");
    assert.equal(n!.turns, n!.calls);
  });
});

describe("derived views over Devin's hooks and OTLP logs", () => {
  // The real Devin capture: each prompt arrives from the hook and, a few milliseconds later, from the
  // agent's OTLP logs.
  let env: TmpEnv;
  let db = "";
  const folds = new Map<string, number>();

  before(async () => {
    env = tmpEnv();
    const { ctx } = testCtx();
    const events: AgentEvent[] = [];
    for (const line of loadSpool("devin/real/hooks.spool.jsonl")) events.push(...(await devinAdapter.normalize(line, ctx)));
    const blobs = new MemBlobs();
    const logs = await mapLogs(decodeLogsJson(otelFixture("devin-logs.json")), { maxInlineBytes: 4096, blob: (d) => blobs.put(d), traceSessions: new TraceSessionMap() });
    events.push(...logs.events);
    const sessions: Session[] = [];
    for (const sid of new Set(events.map((e) => e.sessionId))) {
      const own = events.filter((e) => e.sessionId === sid).sort((a, b) => a.ts - b.ts);
      sessions.push(buildSession(own));
      // Devin's start names no launch: marked interactive here, the session's stats count its turns.
      const marked = own.map((e) => (e.kind === "session.start" ? { ...e, payload: { ...e.payload, launch: "cli" } } : e));
      const turns = buildSession(marked).stats.turnsByModel;
      if (turns) folds.set(sid, Object.values(turns).reduce((n, t) => n + t.turns, 0));
    }
    db = await seed(env.dataHome, { sessions, events });
  });
  after(() => env.restore());

  test("turns has one row per prompt, the hook's, as the session's turn stats count", async () => {
    assert.deepEqual([...folds.keys()].sort(), ["free-sole", "succinct-keeper"]);
    for (const [sid, fold] of folds) {
      const got = await rows(db, `SELECT t.turn, e.source FROM turns t JOIN events e ON e.id = t.prompt_event_id WHERE t.session_id = '${sid}'`);
      const copies = await rows(db, `SELECT count(*) AS n FROM events WHERE session_id = '${sid}' AND kind = 'user.message' AND source = 'otel-log'`);
      assert.equal(copies[0]!.n, 1, `${sid}: the OTLP logs copied the prompt`);
      assert.equal(fold, 1, sid);
      assert.deepEqual(got, [{ turn: 1, source: null }], sid);
    }
  });
});

describe("session_state", () => {
  // The real `coding.sh run` capture of aider (an end record, no start record), and hand-written
  // sessions for the other shapes. Sessions built from events take their repo, repo root and end
  // snapshot from the fold, as ingest stores them.
  let env: TmpEnv;
  let db = "";
  const AIDER = "dc414b34-35cb-4b6a-bda2-7f5c5fa79a9f";
  const RUN = "run";
  const BARE = "bare";
  const HOOK = "hook";
  const FAILED = "end-snapshot-failed";
  const ENDS = "two-ends";
  const TESTS = "tests";
  const COUNTLESS = "countless";
  const START = { root: "/work/demo", head: "aaa", branch: "main", snapshot: "s1" };
  const nulls = { start_head: null, start_snapshot: null, start_partial: null, end_head: null, end_snapshot: null, end_partial: null, last_test_status: null, last_test_ts: null, files_changed: null };
  const at = (ms: number) => T0 + ms;
  /** An event of `sid` named `<sid>-<name>`, at T0 + ms: in one millisecond, ids order by name. */
  const ev = (sid: string, name: string, ms: number, kind: AgentEvent["kind"], payload: Record<string, unknown> = {}, over: Partial<AgentEvent> = {}): AgentEvent =>
    event(sid, 0, { id: `${sid}-${name}`, ts: at(ms), kind, payload, ...over });
  const state = async (sid: string) => (await rows(db, `SELECT * FROM session_state WHERE session_id = '${sid}'`))[0];

  before(async () => {
    env = tmpEnv();
    const { ctx } = testCtx();
    const aider: AgentEvent[] = [];
    for (const line of loadSpool("wrapper/real/aider.spool.jsonl")) aider.push(...(await aiderAdapter.normalize({ ...line, agent: "aider" }, ctx)));
    const built: Record<string, AgentEvent[]> = {
      [RUN]: [
        ev(RUN, "a", 0, "session.start", {}, { repo: START }),
        ev(RUN, "b", 100, "user.message", { text: "fix it" }),
        ev(RUN, "c", 200, "test.result", { runner: "vitest", passed: 3, failed: 1 }),
        ev(RUN, "d", 300, "file.change", { path: "a.ts", op: "modify" }),
        ev(RUN, "e", 400, "file.change", { path: "a.ts", op: "modify" }),
        ev(RUN, "f", 500, "file.change", { path: "b.ts", op: "add" }),
        ev(RUN, "g", 600, "test.result", { runner: "vitest", passed: 4, failed: 0 }),
        ev(RUN, "h", 700, "session.end", {}, { repo: { root: "/work/demo", head: "bbb", branch: "main", snapshot: "s2", partial: true } }),
      ],
      // The wrapper's end snapshot failed: its end record has a HEAD and no snapshot.
      [FAILED]: [
        ev(FAILED, "a", 0, "session.start", {}, { repo: START }),
        ev(FAILED, "b", 900, "session.end", {}, { repo: { root: "/work/demo", head: "ccc", branch: "main" } }),
      ],
      // A resumed run: the last session.end that carries a repo state is the end record.
      [ENDS]: [
        ev(ENDS, "a", 0, "session.start", {}, { repo: START }),
        ev(ENDS, "b", 100, "session.end", {}, { repo: { root: "/work/demo", head: "c1", branch: "main", snapshot: "x1", partial: true } }),
        ev(ENDS, "c", 200, "session.end", {}, { repo: { root: "/work/demo", head: "c2", branch: "main", snapshot: "x2" } }),
        ev(ENDS, "d", 300, "session.end"),
      ],
      [TESTS]: [
        ev(TESTS, "a", 0, "user.message", { text: "go" }),
        ev(TESTS, "b", 100, "test.result", { passed: 5, failed: 0 }),
        // Two runs in one millisecond, stored out of order: the later id is the last run.
        ev(TESTS, "d", 200, "test.result", { passed: 2, failed: 3 }),
        ev(TESTS, "c", 200, "test.result", { passed: 5, failed: 0 }),
      ],
      [COUNTLESS]: [ev(COUNTLESS, "a", 0, "test.result", { runner: "pytest" }), ev(COUNTLESS, "b", 50, "file.change", { path: "", op: "modify" })],
    };
    const events = [...aider, ...Object.values(built).flat()];
    const sessions = [buildSession(aider), ...Object.values(built).map((own) => buildSession(own))];
    // A hook session: ingest gave it a HEAD-only start on an unborn branch, and took its end snapshot, a commit id alone.
    sessions.push(session(HOOK, { repo: { root: "/work/demo", head: "", branch: "dev" }, endSnapshot: "s9" }), session(BARE));
    events.push(ev(BARE, "a", 0, "user.message", { text: "hi" }));
    db = await seed(env.dataHome, { sessions, events });
  });
  after(() => env.restore());

  test("the real coding.sh run capture: its end record, and NULL for the start record it does not have", async () => {
    assert.deepEqual(await state(AIDER), {
      ...nulls,
      session_id: AIDER,
      agent: "aider",
      repo_root: "/work/demo",
      branch: "master",
      end_head: "5113bbc8de2dac676485637a400dd6742b330e76",
      end_snapshot: "13b326532d580ce739a965f70d476d037543984c",
      end_partial: 0,
    });
  });

  test("a session with a start record and an end record", async () => {
    assert.deepEqual(await state(RUN), {
      session_id: RUN,
      agent: "claude-code",
      repo_root: "/work/demo",
      branch: "main",
      start_head: "aaa",
      start_snapshot: "s1",
      start_partial: 0,
      end_head: "bbb",
      end_snapshot: "s2",
      end_partial: 1,
      last_test_status: "passed",
      last_test_ts: at(600),
      files_changed: 2,
    });
  });

  test("a session with no repo state, no tests and no file changes is NULL after its agent", async () => {
    assert.deepEqual(await state(BARE), { ...nulls, session_id: BARE, agent: "claude-code", repo_root: null, branch: null });
  });

  test("a hook session: a HEAD-only start is partial, and an end snapshot ingest took has no head or partial flag", async () => {
    assert.deepEqual(await state(HOOK), { ...nulls, session_id: HOOK, agent: "claude-code", repo_root: "/work/demo", branch: "dev", start_partial: 1, end_snapshot: "s9" });
  });

  test("a repo with no end snapshot is partial at the end, and the end record still gives its head", async () => {
    const r = await state(FAILED);
    assert.deepEqual([r!.end_head, r!.end_snapshot, r!.end_partial, r!.start_partial], ["ccc", null, 1, 0]);
  });

  test("the end record is the last session.end that carries a repo state", async () => {
    const r = await state(ENDS);
    assert.deepEqual([r!.end_head, r!.end_snapshot, r!.end_partial], ["c2", "x2", 0]);
  });

  test("the last test status follows the last test run, by time and then by id", async () => {
    assert.deepEqual(await rows(db, `SELECT last_test_status, last_test_ts FROM session_state WHERE session_id = '${TESTS}'`), [{ last_test_status: "failed", last_test_ts: at(200) }]);
    assert.deepEqual(await rows(db, `SELECT last_test_status, last_test_ts, files_changed FROM session_state WHERE session_id = '${COUNTLESS}'`), [{ last_test_status: null, last_test_ts: at(0), files_changed: null }]);
  });

  test("files_changed and the last test agree with file_changes and tests, session by session", async () => {
    const got = await rows(db, "SELECT session_id, files_changed, last_test_status, last_test_ts FROM session_state ORDER BY session_id");
    const want = await rows(db, `SELECT s.id AS session_id,
        (SELECT nullif(count(DISTINCT nullif(f.path, '')), 0) FROM file_changes f WHERE f.session_id = s.id) AS files_changed,
        (SELECT CASE WHEN t.failed > 0 THEN 'failed' WHEN t.passed > 0 THEN 'passed' END FROM tests t WHERE t.session_id = s.id ORDER BY t.ts DESC, t.event_id DESC LIMIT 1) AS last_test_status,
        (SELECT t.ts FROM tests t WHERE t.session_id = s.id ORDER BY t.ts DESC, t.event_id DESC LIMIT 1) AS last_test_ts
      FROM sessions s ORDER BY s.id`);
    assert.equal(got.length, 8);
    assert.deepEqual(got, want);
  });

  test("a filter on session_id looks up one sessions row", async () => {
    const plan = await runUnchecked(db, `EXPLAIN QUERY PLAN SELECT * FROM session_state WHERE session_id = '${RUN}'`, OPTS);
    const reads = plan.rows.map((r) => String(r[plan.columns.indexOf("detail")])).filter((s) => /\b(SCAN|SEARCH) s\b/.test(s));
    assert.equal(reads.length, 1);
    assert.match(reads[0]!, /^SEARCH s USING (COVERING )?INDEX \S+ \(id=\?\)$/);
  });
});

describe("exp_runs", () => {
  // Two versions of one dataset: case a came from a different session in each, b from the same
  // one, c from none, and d, new in v2, from a session with no prompt event recorded. A baseline
  // ran v1 (a graded run, a grader outage, an infrastructure error and a task error), a candidate
  // ran v2 (a fail, a run reused from the baseline and a pass), and a third experiment ran a
  // dataset whose row is gone from the index.
  let env: TmpEnv;
  let db = "";
  const AT = T0 + 3_600_000;
  const WRONG = { "failure@human": "wrong-file" };
  const MISUSE = { "failure@human": "tool-misuse" };
  const graded = (pass: boolean) => [{ graderId: "exact", result: { score: pass ? 1 : 0, pass } }];
  const OUTAGE = [{ graderId: "judge", error: "judge timed out" }];
  const sourced = (id: string, sid: string, eid?: string): Case => ({ id, input: `fix ${id}`, sourceSessionId: sid, metadata: eid ? { inputEventId: eid } : {} });

  function experiment(id: string, name: string, dataset: string, version: string, at: number, runs: CaseRun[]): ExperimentResult {
    return {
      id,
      name,
      dataset: { id: dataset, name: dataset, version },
      task: { kind: "command", ref: "./agent" },
      graders: [{ id: "exact", version: "1", kind: "exact" }],
      trials: 2,
      createdAt: at,
      finishedAt: at + 1000,
      runs,
      summary: { n: runs.length, cases: runs.length, passed: 0, errors: 0, passRate: { p: 0, lo: 0, hi: 1 }, ciMethod: "wilson", graders: [], latencyMs: { mean: 0, median: 0, p90: 0, max: 0 } },
    };
  }

  const BASELINE: CaseRun[] = [
    { caseId: "a", labels: WRONG, trial: 0, latencyMs: 1200.5, grades: graded(true), pass: true, startedAt: AT + 1, costUsd: 0.02 },
    { caseId: "a", labels: WRONG, trial: 1, latencyMs: 900, grades: OUTAGE, pass: false, ungraded: true, startedAt: AT + 2 },
    { caseId: "b", labels: MISUSE, trial: 0, error: "429 Too Many Requests", latencyMs: 50, grades: [], pass: false, ungraded: true, startedAt: AT + 3, attempts: 3, infra: "rate-limit" },
    { caseId: "c", kind: "guard", trial: 0, error: "timed out after 60000 ms (trial timeout)", latencyMs: 60000, grades: [], pass: false, startedAt: AT + 4 },
  ];
  const CANDIDATE: CaseRun[] = [
    { caseId: "a", labels: WRONG, trial: 0, latencyMs: 800, grades: graded(false), pass: false, startedAt: AT + 11, costUsd: 0.01 },
    { caseId: "b", labels: MISUSE, trial: 0, latencyMs: 40, grades: graded(true), pass: true, startedAt: AT + 3, reusedFrom: "e1" },
    { caseId: "d", trial: 0, latencyMs: 30, grades: graded(true), pass: true, startedAt: AT + 12 },
  ];

  before(async () => {
    env = tmpEnv();
    const tools = (sid: string, ok: boolean) => {
      const end: Record<string, unknown> = { tool: "Bash", toolUseId: "t1", ok };
      if (!ok) end.error = "exit 1";
      return [
        event(sid, 1, { kind: "user.message", payload: { text: `fix it in ${sid}` } }),
        event(sid, 2, { kind: "tool.start", payload: { tool: "Bash", toolUseId: "t1" } }),
        event(sid, 3, { kind: "tool.end", payload: end }),
      ];
    };
    db = await seed(env.dataHome, {
      sessions: ["s-a1", "s-a2", "s-b"].map((id) => session(id)),
      events: [...tools("s-a1", true), ...tools("s-a2", false), ...tools("s-b", false)],
    });
    const store = await SqliteIndexStore.open(db);
    try {
      const v1 = [sourced("a", "s-a1", "s-a1-e1"), sourced("b", "s-b", "s-b-e1"), { id: "c", input: "fix c" }];
      const v2 = [sourced("a", "s-a2", "s-a2-e1"), sourced("b", "s-b", "s-b-e1"), { id: "c", input: "fix c" }, sourced("d", "s-a2")];
      await store.putDataset({ id: "ds", name: "ds", version: "v1", cases: v1 }, { now: 1 });
      await store.putDataset({ id: "ds", name: "ds", version: "v2", cases: v2 }, { now: 2 });
      await store.putDataset({ id: "gone", name: "gone", version: "g1", cases: [sourced("g", "s-b", "s-b-e1")] }, { now: 3 });
      await store.putExperiment(experiment("e1", "baseline", "ds", "v1", AT, BASELINE));
      await store.putExperiment(experiment("e2", "candidate", "ds", "v2", AT + 10, CANDIDATE));
      await store.putExperiment(experiment("e3", "orphan", "gone", "g1", AT + 20, [{ caseId: "g", trial: 0, latencyMs: 5, grades: graded(true), pass: true, startedAt: AT + 21 }]));
    } finally {
      await store.close();
    }
    const raw = new DatabaseSync(db);
    raw.exec("DELETE FROM datasets WHERE id = 'gone'");
    raw.close();
  });

  after(() => env.restore());

  test("one row per run, with pass NULL for a run that was not graded", async () => {
    const row = (experiment: string, name: string, version: string, r: CaseRun, sid: string | null, eid: string | null) => ({
      experiment_id: experiment,
      experiment_name: name,
      dataset_id: "ds",
      dataset_version: version,
      case_id: r.caseId,
      kind: r.kind ?? null,
      trial: r.trial,
      pass: r.ungraded ? null : Number(r.pass),
      error: r.error ?? null,
      infra: r.infra ?? null,
      latency_ms: r.latencyMs,
      cost_usd: r.costUsd ?? null,
      attempts: r.attempts ?? 1,
      started_at: r.startedAt,
      reused_from: r.reusedFrom ?? null,
      labels: r.labels ? JSON.stringify(r.labels) : null,
      grades: JSON.stringify(r.grades),
      source_session_id: sid,
      source_event_id: eid,
    });
    const [a0, a1, b0, c0] = BASELINE as [CaseRun, CaseRun, CaseRun, CaseRun];
    const [ca, cb, cd] = CANDIDATE as [CaseRun, CaseRun, CaseRun];
    assert.deepEqual(await rows(db, `SELECT * FROM exp_runs WHERE dataset_id = 'ds' ORDER BY experiment_id, case_id, trial`), [
      row("e1", "baseline", "v1", a0, "s-a1", "s-a1-e1"),
      row("e1", "baseline", "v1", a1, "s-a1", "s-a1-e1"),
      row("e1", "baseline", "v1", b0, "s-b", "s-b-e1"),
      row("e1", "baseline", "v1", c0, null, null),
      row("e2", "candidate", "v2", ca, "s-a2", "s-a2-e1"),
      row("e2", "candidate", "v2", cb, "s-b", "s-b-e1"),
      row("e2", "candidate", "v2", cd, "s-a2", null),
    ]);
  });

  test("a run whose dataset is gone from the index keeps its row, with no source", async () => {
    assert.deepEqual(await rows(db, `SELECT experiment_id, dataset_id, dataset_version, case_id, pass, source_session_id, source_event_id FROM exp_runs WHERE experiment_id = 'e3'`), [
      { experiment_id: "e3", dataset_id: "gone", dataset_version: "g1", case_id: "g", pass: 1, source_session_id: null, source_event_id: null },
    ]);
  });

  test("every value has the type DERIVED gives its column", async () => {
    const d = DERIVED.find((x) => x.name === "exp_runs")!;
    const types = await rows(db, `SELECT DISTINCT ${d.columns.map((c) => `typeof(${c.name}) AS ${c.name}`).join(", ")} FROM exp_runs`);
    assert.ok(types.length > 0);
    for (const r of types) for (const c of d.columns) assert.ok(ALLOWED_TYPES[c.type]!.includes(r[c.name] as string), `${c.name} is ${r[c.name]}, not ${c.type}`);
  });

  test("the worked query in docs/reference/query.md gives each failure category's pass rate in each experiment", async () => {
    const doc = readFileSync(join(PKG_ROOT, "..", "..", "docs", "reference", "query.md"), "utf8").replace(/\r\n/g, "\n");
    const queries = [...doc.slice(doc.indexOf("\n### Worked queries\n")).matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((q) => /\bexp_runs\b/.test(q));
    assert.equal(queries.length, 1);
    assert.deepEqual(await rows(db, queries[0]!), [
      { failure: null, experiment_name: "baseline", graded: 1, pass_rate: 0 },
      { failure: null, experiment_name: "candidate", graded: 1, pass_rate: 1 },
      { failure: "tool-misuse", experiment_name: "baseline", graded: 0, pass_rate: null },
      { failure: "tool-misuse", experiment_name: "candidate", graded: 1, pass_rate: 1 },
      { failure: "wrong-file", experiment_name: "baseline", graded: 1, pass_rate: 1 },
      { failure: "wrong-file", experiment_name: "candidate", graded: 1, pass_rate: 0 },
    ]);
  });

  test("a failed run joins the failed tool calls of the session its own dataset version names", async () => {
    // Case a came from s-a1 in v1 and s-a2 in v2; only s-a2 has a failed call, and only the candidate failed a.
    assert.deepEqual(
      await rows(db, `SELECT r.experiment_id, r.case_id, r.trial, t.session_id, t.tool, t.error
        FROM exp_runs r JOIN tool_calls t ON t.session_id = r.source_session_id
        WHERE r.pass = 0 AND t.ok = 0 ORDER BY r.experiment_id, r.case_id`),
      [{ experiment_id: "e2", case_id: "a", trial: 0, session_id: "s-a2", tool: "Bash", error: "exit 1" }],
    );
  });

  type PlanLine = { id: number; parent: number; detail: string };
  const plan = async (sql: string): Promise<PlanLine[]> => {
    const r = await runUnchecked(db, `EXPLAIN QUERY PLAN ${sql}`, OPTS);
    const col = (x: unknown[], name: string) => x[r.columns.indexOf(name)];
    return r.rows.map((x) => ({ id: Number(col(x, "id")), parent: Number(col(x, "parent")), detail: String(col(x, "detail")) }));
  };

  test("the plan reads each experiment's runs once and probes the cases through an automatic index", async () => {
    // A json_extract on experiments.doc evaluated per run, or a join from each run into its
    // dataset's cases, takes tens of seconds on a few thousand runs: neither may appear.
    for (const sql of ["SELECT * FROM exp_runs", "SELECT * FROM exp_runs WHERE experiment_id = 'e1'"]) {
      const lines = (await plan(sql)).map((l) => l.detail);
      const at = (re: RegExp): number => lines.findIndex((s) => re.test(s));
      assert.ok(at(/^MATERIALIZE src_case$/) >= 0, `${sql}: the cases are materialized once\n${lines.join("\n")}`);
      assert.ok(at(/^SEARCH d USING (COVERING )?INDEX \S+ \(id=\? AND version=\?\)$/) >= 0, `${sql}: only the dataset versions experiments use\n${lines.join("\n")}`);
      const x = at(/^(SCAN|SEARCH) x\b/);
      const v = at(/^SCAN v VIRTUAL TABLE/);
      const r = at(/^SCAN r VIRTUAL TABLE/);
      const k = at(/^SEARCH k USING AUTOMATIC (COVERING )?INDEX \(dataset_id=\? AND version=\? AND case_id=\?\)/);
      assert.ok(x >= 0 && x < v && v < r && r < k, `${sql}: experiments, then the version, then the runs, then a lookup of the case\n${lines.join("\n")}`);
      if (sql.includes("WHERE")) assert.match(lines[x]!, /^SEARCH x USING (COVERING )?INDEX \S+ \(id=\?\)$/, `${sql}: one experiment's runs\n${lines.join("\n")}`);
    }
  });

  test("a join or a filter on the source runs the view on its own, not inside a loop over another table", async () => {
    // SQLite takes a json_each to return a few rows. With the view flattened into the query, it put
    // tool_calls or sessions inside the loop over runs and read every run again for each of their
    // rows, which ran past a minute on a few thousand runs. And an automatic index on the view's
    // rows leaves out source_session_id unless the column has TEXT affinity: failed runs joined to
    // sessions then took seconds, not milliseconds.
    for (const sql of [
      "SELECT * FROM exp_runs r JOIN tool_calls t ON t.session_id = r.source_session_id WHERE r.pass = 0 AND t.ok = 0",
      "SELECT * FROM tool_calls t JOIN exp_runs r ON t.session_id = r.source_session_id WHERE r.pass = 0 AND t.ok = 0",
      "SELECT * FROM sessions s JOIN exp_runs r ON s.id = r.source_session_id WHERE s.agent = 'claude-code'",
      "SELECT * FROM exp_runs r JOIN sessions s ON s.id = r.source_session_id WHERE r.pass = 0",
      "SELECT * FROM exp_runs WHERE source_session_id = 's-a2'",
    ]) {
      const lines = await plan(sql);
      const shown = lines.map((l) => `${l.id} ${l.parent} ${l.detail}`).join("\n");
      const runs = lines.find((l) => /^SCAN r VIRTUAL TABLE/.test(l.detail));
      const chain: string[] = [];
      for (let l = runs; l; l = lines.find((p) => p.id === l!.parent)) chain.push(l.detail);
      assert.ok(chain.some((d) => /^(CO-ROUTINE|MATERIALIZE) (exp_runs|r)$/.test(d)), `${sql}: the runs are read under the view's own node\n${shown}`);
      const probe = lines.find((l) => /^SEARCH r USING AUTOMATIC/.test(l.detail));
      if (probe && sql.includes("source_session_id")) assert.match(probe.detail, /source_session_id=\?/, `${sql}: rows of the view are looked up by their source\n${shown}`);
    }
  });
});

describe("NOT_PERSON_GLOBS", () => {
  // The globs mirror isSyntheticPrompt, the task notice, the delegated-task notice and the
  // interrupt marker (wait-stats.ts promptBy): each sample is tested both ways, in SQLite.
  const notPerson = [
    "<task-notification>\n<task-id>1</task-id>",
    "<local-command-stdout>ok</local-command-stdout>",
    "<local-command-stderr>x",
    "<local-command-caveat>Caveat",
    "<system-reminder>hi",
    "<bash-input>ls</bash-input>",
    "<bash-stdout>a</bash-stdout>",
    "<bash-stderr>b",
    "<user-prompt-submit-hook>x",
    "<command-name>/clear</command-name>",
    "<command-message>review</command-message>",
    "<command-args>1</command-args>",
    "Delegated task node:abc [done]: result",
    "[Request interrupted by user]",
    "[Request interrupted by user for tool use]",
    "  \n<system-reminder>indented",
  ];
  const person = ["fix the test", "  please <system-reminder> later", "Request interrupted by user", "<task>do it</task>", "[Request] something", ""];

  test("the JS patterns agree with the samples", () => {
    const js = (t: string) => isSyntheticPrompt(t) || /^\s*<task-notification>/.test(t) || DELEGATED_NOTICE.test(t) || INTERRUPT_PROMPT.test(t);
    for (const t of notPerson) assert.ok(js(t), JSON.stringify(t));
    for (const t of person) assert.ok(!js(t), JSON.stringify(t));
  });

  test("the globs agree with the samples", async () => {
    const env = tmpEnv();
    try {
      const db = await seed(env.dataHome, {});
      const ws = "' ' || char(9, 10, 11, 12, 13)";
      const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
      const sql = [...notPerson, ...person]
        .map((t) => `SELECT ${lit(t)} AS t, (${NOT_PERSON_GLOBS.map((g) => `ltrim(${lit(t)}, ${ws}) GLOB '${g}'`).join(" OR ")}) AS hit`)
        .join(" UNION ALL ");
      const got = await rows(db, sql);
      for (const r of got) assert.equal(r.hit, notPerson.includes(r.t as string) ? 1 : 0, JSON.stringify(r.t));
    } finally {
      env.restore();
    }
  });
});

describe("docs/reference/query.md", () => {
  const doc = readFileSync(join(PKG_ROOT, "..", "..", "docs", "reference", "query.md"), "utf8").replace(/\r\n/g, "\n");

  test("each derived view has a section listing its columns, types and keys", () => {
    for (const d of DERIVED) {
      const start = doc.indexOf(`\n### \`${d.name}\`\n`);
      assert.ok(start > 0, `a section for ${d.name}`);
      const next = doc.indexOf("\n#", start + 1);
      const section = doc.slice(start, next < 0 ? undefined : next);
      const listed = [...section.matchAll(/^\| `([a-z_]+)` \| (TEXT|INTEGER|REAL) \|/gm)].map((m) => `${m[1]} ${m[2]}`);
      assert.deepEqual(listed, d.columns.map((c) => `${c.name} ${c.type}`), d.name);
      assert.ok(section.includes(`Keys: ${d.keys.map((k) => `\`${k}\``).join(", ")}.`), `${d.name} keys`);
      assert.ok(doc.includes(`| \`${d.name}\` |`), `${d.name} in the grain table`);
    }
  });
});
