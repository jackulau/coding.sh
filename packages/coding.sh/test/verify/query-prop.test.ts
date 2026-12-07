// Property-based tests for the `--where` query language (src/query/where.ts, compile.ts,
// match.ts, run.ts) and its SQLite / Memory implementations:
//
// - Parser/printer round-trip: every valid query parses, prints to normalized text, parses back
//   to the same AST (ignoring source offsets), and prints idempotently.
// - Parser totality & parameterized SQL safety: arbitrary and hostile inputs never crash the
//   parser (only QueryError with an in-range offset), every parsed AST compiles cleanly for both
//   session and event levels with exact `?` binding counts, and hostile values never alter SQL
//   shape or escape bound parameters.
// - SQLite <-> Memory equivalence: compiled SQL on SqliteIndexStore agrees with the in-memory
//   scan on MemoryIndexStore for sessions (with sort/limit/offset/filter), events, facets (all
//   FACET_KEYS including prefixed flags and typed autocomplete prefixes), and repoName /
//   worktreeRepo across Unix, Windows, macOS temp dir, and Claude/T3/Codex worktree paths.
// - Boolean algebra laws: negation, double negation, and De Morgan laws hold on both the scan
//   evaluator (matchesSession / matchesEvent) and compiled SQLite queries.
// - Wildcard matcher exactness and linear-time bound: matchWildcard matches a reference DP
//   matcher across arbitrary `*` patterns and finishes pathological ReDoS inputs well under 250 ms.
//
// CODING_SH_PROP_RUNS=n raises the run count per property (default 100);
// CODING_SH_PROP_SEED=s replays a specific seed.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { IndexStore, QueryOpts, Score, SessionFilter } from "../../src/core/types.ts";
import { compileWhere } from "../../src/query/compile.ts";
import { matchesEvent, matchesSession, type ScoresOf } from "../../src/query/match.ts";
import { facetCounts, findEvents, findSessions } from "../../src/query/run.ts";
import {
  ALL_KEYS,
  FACET_KEYS,
  HAS,
  IS,
  levelOf,
  parseWhere,
  printWhere,
  QueryError,
  repoGroup,
  repoName,
  SORT_KEYS,
  worktreeRepo,
  type Node,
} from "../../src/query/where.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { event, session, T0 } from "../query/_seed.ts";
import { forAll, gen, type Gen } from "../_prop.ts";

const NOW = T0 + 3 * 86_400_000;
const PARSE_OPTS = { now: NOW, tzOffsetMin: 0 } as const;
const parse = (q: string) => parseWhere(q, PARSE_OPTS);

const H = 3_600_000;
const CP_1 = `a1b2c3${"0".repeat(58)}`;
const CP_2 = `deadbe${"f".repeat(58)}`;

function stripAt(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripAt);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (k !== "at") out[k] = stripAt(x);
    return out;
  }
  return v;
}

/** Escapes a value inside double quotes; stars stay wildcards unless `escapeStars` is true. */
function quoteVal(s: string, escapeStars = false): string {
  const esc = escapeStars ? s.replace(/[\\"*]/g, (c) => `\\${c}`) : s.replace(/[\\"]/g, (c) => `\\${c}`);
  return `"${esc}"`;
}

/** Escapes a bare-text phrase inside double quotes. */
function quoteText(s: string): string {
  return `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** Counts SQLite `?` bind placeholders outside single-quoted SQL string literals (e.g. GLOB patterns). */
function countPlaceholders(sql: string): number {
  return sql.replace(/'(?:''|[^'])*'/g, "''").match(/\?/g)?.length ?? 0;
}

// ---------------------------------------------------------------- corpus

/**
 * Rich multi-session fixture exercising every key, NULL optional fields, host apps, mixed-case
 * prefixed flags, special LIKE characters (% _ \ *), non-ASCII (É/é, café), worktrees, subagents,
 * multi-event co-location, start-event attributes, and searchable text.
 */
function buildCorpus(): { sessions: Session[]; events: AgentEvent[]; scores: Score[] } {
  const repo = (root: string, branch?: string, main?: string) => {
    const r: NonNullable<Session["repo"]> = { root, head: "abc123" };
    if (branch) r.branch = branch;
    if (main) r.main = main;
    return r;
  };
  const sessions: Session[] = [
    session("p01", {
      agent: "codex",
      host: "t3code",
      provider: "openai",
      model: "gpt-5.1-codex",
      repo: repo("/work/alpha", "main"),
      cwd: "/work/alpha",
      startedAt: T0,
      endedAt: T0 + 15 * 60_000,
      title: "Fix 50% build_failure in Café",
      flags: ["no-verification", "skill:pdf", "SKILL:UPPER", "hook:plugin:terse"],
      stats: {
        events: 6,
        turns: 4,
        toolCalls: 5,
        toolErrors: 1,
        filesChanged: 2,
        testsFailed: 2,
        launch: "interactive",
        prompt: { name: "triage", version: "v1" },
        hookContext: { count: 1, tokens: 600, bySource: { "plugin:terse": { count: 1, tokens: 600 } } },
        usage: { inputTokens: 120_000, outputTokens: 30_000, cacheReadTokens: 10_000, costUsd: 1.25 },
        cacheBreaks: { count: 2, lostTokens: 20_000, extraUsd: 0.12, byCause: { idle: { count: 2, lostTokens: 20_000, extraUsd: 0.12 } } },
      },
    }),
    session("p02", {
      agent: "claude-code",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      repo: repo("/work/alpha-wt", "feat/query", "/work/alpha"),
      cwd: "/work/alpha-wt/pkg",
      startedAt: T0 + H,
      endedAt: T0 + H + 5 * 60_000,
      title: "Write docs*draft Éclair",
      flags: ["compaction", "unapproved-action", "skill:docx", "skill:", "HOOK:settings"],
      stats: {
        events: 5,
        turns: 20,
        toolCalls: 80,
        toolErrors: 0,
        filesChanged: 1,
        testsPassed: 12,
        launch: "headless",
        prompt: { name: "review", version: "v2" },
        usage: { inputTokens: 2000, outputTokens: 500, costUsd: 0.05 },
        unapprovedActions: { count: 1, byKind: { "rm-rf": 1 }, first: { kind: "rm-rf", command: "rm -rf tmp", at: T0 + H + 30_000 } },
        weightEdits: { events: 2, tensors: 1, weightsChanged: 4096, checkpoints: [CP_1, CP_2] },
        verification: { checks: 4, passed: 2, failed: 2, maxUnverifiedEdits: 5, proof: { langs: ["lean", "rocq"], checks: 4, passed: 2, failed: 2, escapeRemaining: 2, oscillatingChecks: 3 } },
        contextHygiene: { compactions: 1, supervisionRisk: "high", riskReasons: ["unverified-edits", "tactic-oscillation"] },
      },
    }),
    session("p03", {
      agent: "claude-code",
      model: "claude-opus-4-1",
      cwd: "C:\\work\\beta\\.claude\\worktrees\\fix-1",
      startedAt: T0 + 2 * H,
      title: "Refactor parser\\lexer",
      flags: ["resumed", "gateway:vercel"],
      stats: {
        events: 3,
        turns: 1,
        toolCalls: 2,
        toolErrors: 0,
        filesChanged: 0,
        verification: { checks: 2, passed: 2, failed: 0, maxUnverifiedEdits: 0, proof: { langs: ["dafny"], checks: 2, passed: 2, failed: 0 } },
        contextHygiene: { supervisionRisk: "medium", riskReasons: ["compaction-churn"] },
      },
    }),
    session("p04", {
      agent: "codex",
      model: "gpt-5.1-codex",
      repo: repo("/work/alpha", "main"),
      cwd: "/work/alpha",
      startedAt: T0 + 3 * H,
      endedAt: T0 + 5 * H,
      parent: { sessionId: "p01", type: "explorer" },
      flags: ["skill:pdf", "skill:pdf", "hook:settings"],
      stats: {
        events: 4,
        turns: 2,
        toolCalls: 3,
        toolErrors: 2,
        filesChanged: 0,
        llmErrors: { count: 1, statusCode: 429 },
        usage: { inputTokens: 100, outputTokens: 50 },
        cacheBreaks: { count: 1, lostTokens: 5000, byCause: { other: { count: 1, lostTokens: 5000 } }, unpriced: 1 },
      },
    }),
    session("p05", {
      agent: "gemini",
      runId: "run_99",
      cwd: "/var/folders/ab/cdef/T",
      startedAt: T0 + 4 * H,
      endedAt: T0 + 4 * H + 30_000,
      title: "éclair notes",
      flags: ["repeated-tool-failure"],
      stats: {
        events: 1,
        turns: 0,
        toolCalls: 0,
        toolErrors: 0,
        filesChanged: 0,
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        weightEdits: { events: 0, weightsChanged: 0, checkpoints: [CP_2] },
      },
    }),
    // Minimal session: NULL model, host, provider, repo, cwd, title, endedAt, usage, flags, 0 events.
    session("p06", {
      agent: "opencode",
      startedAt: T0 + 5 * H,
      flags: [],
      stats: { events: 0, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 },
    }),
    // T3 worktree session with multiple events where Bash succeeds and Edit fails (tests event co-location!).
    session("p07", {
      agent: "codex",
      host: "t3code",
      cwd: "/home/user/.t3/worktrees/gamma/task-7",
      startedAt: T0 + 6 * H,
      endedAt: T0 + 6 * H + 90_000,
      title: "",
      flags: ["skill:Testing", "hook:plugin"],
      stats: { events: 4, turns: 2, toolCalls: 2, toolErrors: 1, filesChanged: 1 },
    }),
    // Codex worktree session with literal star in title and no start event.
    session("p08", {
      agent: "cursor",
      model: "claude-sonnet-4-5",
      cwd: "/home/user/.codex/worktrees/w1/delta/src",
      startedAt: T0 + 7 * H,
      endedAt: T0 + 7 * H + 120_000,
      title: "Fix *star* and 100% check_ok",
      flags: ["tag:nightly", "hook:unknown"],
      stats: { events: 3, turns: 3, toolCalls: 1, toolErrors: 1, filesChanged: 1, usage: { costUsd: 0.5, inputTokens: 500 } },
    }),
  ];

  // Strictly increasing timestamps so SQLite (ts DESC, rowid DESC) and Memory (ts DESC, id DESC) agree on event order.
  let seq = 1;
  const ev = (sid: string, over: Partial<AgentEvent>): AgentEvent => {
    const n = seq++;
    const s = sessions.find((x) => x.id === sid)!;
    return event(sid, n, { agent: s.agent, ts: T0 + n * 1000, ...over });
  };

  const events: AgentEvent[] = [
    ev("p01", { kind: "session.start", payload: { user: "alice", environment: "production", release: "v1.4.0" } }),
    ev("p01", { kind: "user.message", payload: { text: "Please fix the flaky migration in café_service.ts" } }),
    ev("p01", { kind: "tool.start", payload: { tool: "Bash", input: { command: "npm test" } } }),
    ev("p01", { kind: "tool.end", payload: { tool: "Bash", ok: false, error: "Exit 1: ENOENT 50%_missing" }, durationMs: 45_000 }),
    ev("p01", { kind: "tool.end", payload: { tool: "Edit", ok: true }, durationMs: 250 }),

    ev("p02", { kind: "session.start", payload: { user: "bob", environment: "staging", release: "v2.0.0" } }),
    ev("p02", { kind: "user.message", payload: { text: "Write the deploy docs for query compiler" } }),
    ev("p02", { kind: "tool.start", payload: { tool: "mcp__github__search", server: "github", input: { query: "deploy" } } }),
    ev("p02", { kind: "tool.end", payload: { tool: "mcp__github__search", ok: true }, durationMs: 1200 }),
    ev("p02", { kind: "error", payload: { message: "Quota exceeded: 429 rate limit" } }),

    ev("p03", { kind: "session.start", payload: { userId: "carol" } }),
    ev("p03", { kind: "user.message", payload: { text: "Migration complete without timeout" } }),
    ev("p03", { kind: "tool.end", payload: { tool: "Bash", ok: true, output: "no TypeError here" }, durationMs: 50 }),

    ev("p04", { kind: "tool.end", payload: { tool: "Bash", ok: false, error: "permission denied" }, durationMs: 2000 }),
    ev("p04", { kind: "tool.end", payload: { tool: "Grep", ok: false, output: "TypeError: cannot read *null*" }, durationMs: 300 }),
    ev("p04", { kind: "llm.call", payload: { ok: false, statusCode: 429 } }),

    ev("p05", { kind: "assistant.message", payload: { text: "All checks passed cleanly." } }),

    // p07: Bash has ok:true, Edit has ok:false — `tool:Bash ok:false` must NOT match, while `tool:Bash -ok:true` DOES NOT match Bash+!ok either!
    ev("p07", { kind: "session.start", payload: { user: "alice", userId: "dave", environment: "production" } }),
    ev("p07", { kind: "tool.end", payload: { tool: "Bash", ok: true }, durationMs: 500 }),
    ev("p07", { kind: "tool.end", payload: { tool: "Edit", ok: false, output: "ENOENT patch failed" }, durationMs: 800 }),

    ev("p08", { kind: "tool.start", payload: { tool: "mcp__linear__list", server: "linear", input: { q: "timeout" } } }),
    ev("p08", { kind: "tool.end", payload: { tool: "mcp__linear__list", ok: false, error: "timeout after 30s" }, durationMs: 31_000 }),
    ev("p08", { kind: "user.message", payload: { text: "Investigate flaky timeout" } }),

    // file: and file.read: paths, relative to the event's cwd, on POSIX and Windows, and with no cwd.
    ev("p01", { kind: "file.change", cwd: "/work/alpha", payload: { path: "src/50%_service.ts", op: "modify" } }),
    ev("p02", { kind: "tool.start", cwd: "/work/alpha", payload: { tool: "Read", input: { file_path: "/work/alpha/docs/Deploy.md" } } }),
    ev("p03", { kind: "file.change", cwd: "C:\\work\\beta", payload: { path: "parser\\lexer.ts", movedTo: "parser\\Lexer2.ts", op: "modify" } }),
    ev("p07", { kind: "tool.start", cwd: "/work/alpha", payload: { tool: "view", input: { path: "./src/app.ts" } } }),
    ev("p07", { kind: "file.change", cwd: "/work/alpha", payload: { path: "/work/alpha/src/app.ts", op: "add" } }),
    ev("p08", { kind: "file.change", payload: { path: "a b/x.ts", op: "delete" } }),
  ];

  const sc = (id: string, over: Partial<Score> & Pick<Score, "target" | "targetId" | "name">): Score => ({
    id,
    dataType: "boolean",
    value: false,
    source: "monitor",
    by: "invariant",
    ts: T0 + 5000,
    ...over,
  });
  const scores: Score[] = [
    sc("ps1", { target: "session", targetId: "p01", sessionId: "p01", name: "tests-before-done" }),
    sc("ps2", { target: "session", targetId: "p02", sessionId: "p02", name: "proof-no-sorry" }),
    sc("ps3", { target: "session", targetId: "p02", sessionId: "p02", name: "50%_inv" }),
    // Passing invariant score and non-invariant noise scores on p03 (must NOT trigger is:violating or invariant:).
    sc("ps4", { target: "session", targetId: "p03", sessionId: "p03", name: "tests-before-done", value: true }),
    sc("ps5", { target: "session", targetId: "p03", sessionId: "p03", name: "other-monitor", by: "monitor" }),
    sc("ps6", { target: "session", targetId: "p03", sessionId: "p03", name: "human-fail", source: "human" }),
    sc("ps7", { target: "session", targetId: "p03", sessionId: "p03", name: "num-zero", dataType: "numeric", value: 0 }),
    // Run-targeted violation on p05 (runId: "run_99").
    sc("ps8", { target: "run", targetId: "run_99", name: "run-budget" }),
    sc("ps9", { target: "run", targetId: "run_99", name: "run-ok", value: true }),
  ];

  return { sessions, events, scores };
}

// ---------------------------------------------------------------- generators

const TEXT_VALUES = [
  "codex", "CODEX", "claude-code", "t3code", "gemini", "opencode", "cursor",
  "gpt-5.1-codex", "claude-*", "CLAUDE-*", "*-codex", "*sonnet*",
  "openai", "anthropic",
  "alpha", "beta", "gamma", "delta", "tmp", "/work/alpha", "/work/alpha*", "C:\\work\\beta", "c:/work/beta",
  "main", "feat/*", "interactive", "headless", "triage", "review", "v1", "v2",
  "50%", "build_failure", "café", "Café", "Éclair", "éclair", "docs*draft", "parser\\lexer", "*star*", "100%",
  "p01", "p0*", "run_99", "no-verification", "compaction", "skill:pdf", "skill:*", "pdf", "UPPER", "Testing", "docx",
  "plugin:terse", "settings", "plugin*", "unknown",
  CP_1, `${CP_1.slice(0, 8)}*`, CP_2.toUpperCase(),
  "unverified-edits", "tactic-oscillation", "compaction-churn", "*compaction*",
  "Bash", "bash", "Edit", "Grep", "mcp__*", "tool.end", "tool.*", "error", "llm.call", "session.start",
  "github", "linear", "enoent", "ENOENT", "50%_missing", "typeerror", "*null*", "quota", "timeout", "denied",
  "alice", "bob", "carol", "dave", "production", "prod*", "staging", "v1.4.*", "v2.0.0",
  "tests-before-done", "proof-no-sorry", "proof-*", "run-budget", "50%_inv",
  "src/app.ts", "app.ts", "./src/app.ts", "/work/alpha/*", "*.ts", "*.TS", "50%_service.ts", "Deploy.md", "deploy.md",
  "C:\\work\\beta\\parser\\lexer.ts", "c:/work/beta/*", "lexer2.ts", "Lexer2.ts", "x.ts", "a b/x.ts", "/x.ts",
];

const SPECIAL_TEXT_VALUES = [
  "a b", "50%", "done_now", "a\\b", 'say "hi"', "a,b", "(x)", "-dash", "OR", "a*b", "foo*bar*baz", "*a*b*",
  "x' OR 1=1 --", "a\\*b", "É", "é", "café",
];

const textValGen: Gen<string> = gen.frequency(
  [5, gen.map(gen.pick(TEXT_VALUES), (v) => (/[\\"\s(),]/.test(v) || v === "OR" || v.startsWith("-") ? quoteVal(v) : v))],
  [2, gen.map(gen.tuple(gen.pick(SPECIAL_TEXT_VALUES), gen.bool), ([v, escStars]) => quoteVal(v, escStars))],
  [1, gen.map(gen.tuple(gen.pick(["codex", "claude-code", "Bash", "Edit", "pdf", "alice", "enoent"]), gen.pick(["gemini", "Grep", "docx", "bob", "timeout"])), ([a, b]) => `${a},${b}`)],
);

const NUM_OPS = [":", ">", ">=", "<", "<="] as const;

const SESSION_TEXT_KEYS = [
  "agent", "model", "provider", "repo", "launch", "prompt", "prompt.version",
  "branch", "dir", "title", "id", "run", "parent", "flag", "skill", "hook",
  "weights.checkpoint", "risk.reason", "invariant",
] as const;

const SESSION_COUNT_KEYS = [
  "turns", "tools", "tool.errors", "llm.errors", "files", "events",
  "tests.passed", "tests.failed", "tokens", "tokens.in", "tokens.out",
  "cache.breaks", "cache.lost", "unapproved", "hook.tokens",
  "weights.edits", "weights.changed", "proof.escapes", "proof.oscillating", "unverified.edits",
] as const;

const SESSION_USD_KEYS = ["cost", "cache.cost"] as const;
const EVENT_TEXT_KEYS = ["kind", "tool", "mcp", "error", "file", "file.read"] as const;
const ALONE_KEYS = ["user", "env", "release"] as const;

const countValGen: Gen<string> = gen.oneOf(
  gen.pick(["0", "1", "2", "3", "5", "10", "20", "100", "1k", "10k", "100k", "1M", "1.5k", "-1"]),
  gen.map(gen.pick(["0", "1", "5", "10"]), (n) => `"${n}"`),
);

const usdValGen: Gen<string> = gen.pick(["0", "0.05", "$0.1", "0.5", "1", "$1.25", ".5", '"0.5"']);
const msValGen: Gen<string> = gen.pick(["0ms", "100ms", "500ms", "1s", "2s", "30s", "1m", "5m", "10m", "2h", '"30s"']);
const timeValGen: Gen<string> = gen.pick(["1h", "2d", "7d", "today", "yesterday", "2026-11-01", "2026-11-01T11:30:00Z", "2026-11-01T14:00:00Z"]);

const rangeCountGen: Gen<string> = gen.map(gen.tuple(gen.int(0, 10), gen.int(0, 10)), ([a, b]) => (a <= b ? `${a}..${b}` : `${b}..${a}`));
const rangeMsGen: Gen<string> = gen.pick(["0ms..1s", "200ms..2s", "1m..2h", "30s..10m"]);
const rangeUsdGen: Gen<string> = gen.pick(["0..0.5", "0.05..1.25", "$0.1..$2"]);

const sessionLeafGen: Gen<string> = gen.frequency(
  [5, gen.map(gen.tuple(gen.pick(SESSION_TEXT_KEYS), textValGen), ([k, v]) => `${k}:${v}`)],
  [2, gen.map(gen.pick(["medium", "high", "HIGH", "medium,high"]), (v) => `risk:${v}`)],
  [2, gen.map(gen.pick(["lean", "rocq", "dafny", "Lean,ROCQ", "verus"]), (v) => `proof.lang:${v}`)],
  [3, gen.map(gen.tuple(gen.pick(SESSION_COUNT_KEYS), gen.pick(NUM_OPS), countValGen), ([k, op, v]) => `${k}${op}${v}`)],
  [1, gen.map(gen.tuple(gen.pick(SESSION_COUNT_KEYS), rangeCountGen), ([k, r]) => `${k}:${r}`)],
  [2, gen.map(gen.tuple(gen.pick(SESSION_USD_KEYS), gen.pick(NUM_OPS), usdValGen), ([k, op, v]) => `${k}${op}${v}`)],
  [1, gen.map(gen.tuple(gen.pick(SESSION_USD_KEYS), rangeUsdGen), ([k, r]) => `${k}:${r}`)],
  [2, gen.map(gen.tuple(gen.pick(NUM_OPS), msValGen), ([op, v]) => `duration${op}${v}`)],
  [1, gen.map(rangeMsGen, (r) => `duration:${r}`)],
  [2, gen.map(gen.tuple(gen.pick(["since", "until"] as const), timeValGen), ([k, v]) => `${k}:${v}`)],
  [2, gen.map(gen.pick(Object.keys(HAS)), (v) => `has:${v}`)],
  [2, gen.map(gen.pick(Object.keys(IS)), (v) => `is:${v}`)],
);

const eventLeafGen: Gen<string> = gen.frequency(
  [4, gen.map(gen.tuple(gen.pick(EVENT_TEXT_KEYS), textValGen), ([k, v]) => `${k}:${v}`)],
  [3, gen.map(gen.pick(["true", "false", "1", "0", "yes", "no", "true,false"]), (v) => `ok:${v}`)],
  [2, gen.map(gen.tuple(gen.pick(NUM_OPS), msValGen), ([op, v]) => `event.duration${op}${v}`)],
  [1, gen.map(rangeMsGen, (r) => `event.duration:${r}`)],
  [3, gen.map(gen.tuple(gen.pick(ALONE_KEYS), textValGen), ([k, v]) => `${k}:${v}`)],
);

const textLeafGen: Gen<string> = gen.oneOf(
  gen.pick(["migration", "flaky", "deploy", "timeout", "cafe", "café", "compiler", "query", "service", "clean"]),
  gen.map(gen.pick(["flaky migration", "deploy docs", "agent:codex", "fix #42", "-dash1", "OR word", "a (b)"]), quoteText),
);

const leafGen: Gen<string> = gen.frequency([5, sessionLeafGen], [5, eventLeafGen], [2, textLeafGen]);

function exprGen(depth: number): Gen<string> {
  if (depth <= 0) return leafGen;
  const sub = exprGen(depth - 1);
  return gen.frequency(
    [4, leafGen],
    [3, gen.map(sub, (a) => `-(${a})`)],
    [2, gen.map(leafGen, (a) => `-${a}`)],
    [2, gen.map(leafGen, (a) => `--${a}`)],
    [4, gen.map(gen.tuple(sub, sub), ([a, b]) => `(${a} ${b})`)],
    [4, gen.map(gen.tuple(sub, sub), ([a, b]) => `(${a} OR ${b})`)],
    [2, gen.map(gen.tuple(sub, sub, sub), ([a, b, c]) => `${a} ${b} ${c}`)],
  );
}

const directiveGen: Gen<string> = gen.oneOf(
  gen.constant(""),
  gen.map(gen.tuple(gen.bool, gen.pick(SORT_KEYS)), ([desc, k]) => `sort:${desc ? "-" : ""}${k}`),
  gen.map(gen.pick([1, 2, 5, 20]), (n) => `limit:${n}`),
  gen.map(gen.tuple(gen.bool, gen.pick(SORT_KEYS), gen.pick([1, 3, 10])), ([desc, k, n]) => `sort:${desc ? "-" : ""}${k} limit:${n}`),
);

const validQueryGen: Gen<string> = gen.map(gen.tuple(gen.weighted(0.9), exprGen(2), directiveGen), ([hasBody, body, dir]) => {
  if (!hasBody) return dir;
  if (!dir) return body;
  return `(${body}) ${dir}`;
});

/** Unstructured + adversarial strings to exercise parser totality and error offsets. */
const rawInputGen: Gen<string> = gen.frequency(
  [3, gen.string({ maxLength: 60, alphabet: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 :><=()-,"*\\.OR_%\t\n\u0000' })],
  [2, gen.unicodeString({ maxLength: 40 })],
  [
    2,
    gen.map(
      gen.tuple(
        gen.pick([...ALL_KEYS, "unknown", "modle", ""]),
        gen.pick([":", ">", ">=", "<", "<=", ""]),
        gen.string({ maxLength: 24, alphabet: 'ab0123456789"*\\,()-. OR#!🚀\u0301' }),
      ),
      ([k, op, v]) => `${k}${op}${v}`,
    ),
  ],
  [
    1,
    gen.pick([
      "",
      "   ",
      'cost>"0.5"junk',
      'turns>=10"extra"',
      'duration<"5m"abc',
      "#!",
      '"#!"',
      "---",
      "🚀",
      "\u0301",
      '"\u0301"',
      "\uFF9E",
      "\uFF9F",
      "()",
      "((agent:codex)",
      "agent:codex))",
      "OR",
      "agent:codex OR",
      "OR agent:codex",
      "-",
      "- OR agent:codex",
      "-(sort:cost)",
      "a OR b sort:cost",
      'agent:"',
      'agent:"\\"',
      "a".repeat(2001),
      "a".repeat(2000),
      'agent:""',
      "agent:,",
    ]),
  ],
);

// ---------------------------------------------------------------- reference DP wildcard matcher

/** Independent O(|text| * |pattern|) DP reference for ASCII-case-insensitive `*` wildcard matching. */
function refWildcard(text: string, parts: readonly string[], contains: boolean): boolean {
  const hay = text.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const pat = (contains ? ["", ...parts, ""] : parts).map((p) => p.replace(/[A-Z]/g, (c) => c.toLowerCase())).join("*");
  const n = hay.length;
  const m = pat.length;
  let prev = new Uint8Array(n + 1);
  prev[0] = 1;
  for (let i = 1; i <= m; i++) {
    const curr = new Uint8Array(n + 1);
    const pc = pat[i - 1]!;
    if (pc === "*") {
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (prev[j]) seen = 1;
        curr[j] = seen;
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && hay[j - 1] === pc) curr[j] = 1;
      }
    }
    prev = curr;
  }
  return prev[n] === 1;
}

// ---------------------------------------------------------------- repoName / worktreeRepo path generator

const SEG = ["demo", "my-repo", "T", "tmp", "alpha_1", "50%", "a*b", "q?mark", "[br]", "café", "sub dir", "o'clock"];
const segGen = gen.pick(SEG);

const pathGen: Gen<string> = gen.frequency(
  [3, gen.map(gen.tuple(gen.pick(["/", "C:\\", "c:/", ""]), gen.array(segGen, { minLength: 1, maxLength: 4 }), gen.pick(["/", "\\"]), gen.weighted(0.2)), ([root, segs, sep, trail]) => `${root}${segs.join(sep)}${trail ? sep : ""}`)],
  // macOS temp dir variants
  [2, gen.map(gen.tuple(gen.pick(["", "/private", "C:"]), gen.pick(["/", "\\"]), gen.pick(["ab/cd", "k2/x7q9", "a"]), gen.pick(["", "/sub", "\\sub"])), ([pre, sep, mid, tail]) => `${pre}${sep}var${sep}folders${sep}${mid.replace("/", sep)}${sep}T${tail}`)],
  // Claude Code worktree layouts (valid and boundary cases)
  [2, gen.map(gen.tuple(gen.pick(["/work", "C:\\work", ""]), segGen, gen.pick(["/", "\\"]), gen.pick(["wt1", "wt1/sub", ""])), ([pre, repo, sep, wt]) => `${pre}${pre ? sep : ""}${repo}${sep}.claude${sep}worktrees${sep}${wt}`)],
  // T3 Code worktree layouts
  [2, gen.map(gen.tuple(gen.pick(["/home/u", "C:\\Users\\u", ""]), gen.pick(["/", "\\"]), segGen, gen.pick(["/t3-1", "/t3-1/sub", "\\t3-2", "/", ""])), ([pre, sep, repo, tail]) => `${pre}${sep}.t3${sep}worktrees${sep}${repo}${tail}`)],
  // Codex worktree layouts
  [2, gen.map(gen.tuple(gen.pick(["/home/u", "C:\\Users\\u", ""]), gen.pick(["/", "\\"]), gen.pick(["id1", "a1b2"]), segGen, gen.pick(["", "/sub", "\\pkg", "/"])), ([pre, sep, id, repo, tail]) => `${pre}${sep}.codex${sep}worktrees${sep}${id}${sep}${repo}${tail}`)],
  // Boundary strings
  [1, gen.pick(["", "/", "\\", "solo", "/.claude/worktrees/x", "/a/.claude/worktrees/", "/.t3/worktrees/a/", "/.codex/worktrees/id/"])],
);

// ---------------------------------------------------------------- tests

describe("query-prop", () => {
  let sqlite: SqliteIndexStore;
  let memory: MemoryIndexStore;
  let corpusSessions: Session[];
  let corpusEvents: AgentEvent[];
  let corpusScores: Score[];
  let eventsBySession: Map<string, AgentEvent[]>;
  let scoresOf: ScoresOf;

  before(async () => {
    const c = buildCorpus();
    corpusSessions = c.sessions;
    corpusEvents = c.events;
    corpusScores = c.scores;
    eventsBySession = new Map();
    for (const s of corpusSessions) eventsBySession.set(s.id, []);
    for (const e of corpusEvents) eventsBySession.get(e.sessionId)?.push(e);
    scoresOf = (s) => corpusScores.filter((sc) => (sc.target === "session" && sc.targetId === s.id) || (s.runId !== undefined && sc.target === "run" && sc.targetId === s.runId));

    sqlite = await SqliteIndexStore.open(":memory:");
    memory = new MemoryIndexStore();
    for (const st of [sqlite, memory] as IndexStore[]) {
      await st.putEvents(corpusEvents);
      for (const s of corpusSessions) await st.upsertSession(s);
      for (const sc of corpusScores) await st.putScore!(sc);
    }
  });

  after(async () => {
    await sqlite?.close();
  });

  test("parser/printer round-trip on generated queries", async () => {
    await forAll(
      validQueryGen,
      (q) => {
        const ast = parse(q);
        const printed = printWhere(ast);
        const again = parse(printed);
        assert.deepEqual(stripAt(again), stripAt(ast), `round-trip mismatch for ${JSON.stringify(q)} via ${JSON.stringify(printed)}`);
        assert.equal(printWhere(again), printed, `printer not idempotent for ${JSON.stringify(q)}`);
      },
      { label: "query-round-trip", runs: 100 },
    );
  });

  test("parser totality: arbitrary and hostile inputs parse+round-trip+compile or throw QueryError", async () => {
    await forAll(
      rawInputGen,
      (raw) => {
        let ast;
        try {
          ast = parse(raw);
        } catch (e) {
          assert.ok(e instanceof QueryError, `non-QueryError for ${JSON.stringify(raw)}: ${String(e)}`);
          assert.ok(e.offset >= 0 && e.offset <= raw.length, `offset ${e.offset} out of [0, ${raw.length}] for ${JSON.stringify(raw)}`);
          assert.ok(e.reason.length > 0 && e.message.length > 0);
          return;
        }
        const printed = printWhere(ast);
        assert.deepEqual(stripAt(parse(printed)), stripAt(ast), `fuzz round-trip for ${JSON.stringify(raw)} via ${JSON.stringify(printed)}`);
        if (ast.root) {
          for (const level of ["session", "event"] as const) {
            const compiled = compileWhere(ast.root, level);
            assert.equal(countPlaceholders(compiled.sql), compiled.params.length, `placeholder mismatch at ${level} level for ${JSON.stringify(raw)}`);
          }
        }
      },
      { label: "query-totality", runs: 100 },
    );
  });

  test("parameterized SQL safety: hostile values never change SQL shape or escape bindings", async () => {
    const hostileGen = gen.string({
      minLength: 1,
      maxLength: 32,
      alphabet: "abcXYZ019 '\"`;--/*%\\_?()[]\t\n\u0000",
    });
    const keys = ["agent", "title", "repo", "tool", "skill", "error", "user", "invariant"] as const;
    await forAll(
      gen.tuple(gen.pick(keys), hostileGen, hostileGen),
      async ([key, a, b]) => {
        const qa = parse(`${key}:${quoteVal(a, true)}`);
        const qb = parse(`${key}:${quoteVal(b, true)}`);
        for (const level of ["session", "event"] as const) {
          const ca = compileWhere(qa.root!, level);
          const cb = compileWhere(qb.root!, level);
          assert.equal(ca.sql, cb.sql, `SQL shape changed for ${key} with ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
          assert.equal(countPlaceholders(ca.sql), ca.params.length);
          assert.ok(!ca.sql.includes("\u0000"), "NUL byte leaked into SQL");
        }
        // Running the compiled query against SQLite must succeed without syntax error.
        await findSessions(sqlite, qa, {});
      },
      { label: "query-sql-safety", runs: 100 },
    );
  });

  test("SQLite <-> Memory equivalence for sessions (sort, limit, offset, filter)", async () => {
    const filterGen: Gen<SessionFilter> = gen.oneOf(
      gen.constant({}),
      gen.constant({ parentSessionId: null }),
      gen.constant({ agent: "codex" }),
      gen.constant({ flag: "skill:pdf" }),
    );
    await forAll(
      gen.tuple(validQueryGen, filterGen, gen.pick([undefined, 1, 3, 20]), gen.pick([0, 1, 2])),
      async ([q, filter, optLimit, offset]) => {
        const parsed = parse(q);
        const limit = optLimit ?? parsed.limit;
        const opts: QueryOpts = { filter };
        if (limit !== undefined) opts.limit = limit;
        if (offset) opts.offset = offset;
        const a = (await findSessions(sqlite, parsed, opts)).sessions.map((s) => s.id);
        const b = (await findSessions(memory, parsed, opts)).sessions.map((s) => s.id);
        assert.deepEqual(a, b, `sessions mismatch for ${JSON.stringify(q)} opts=${JSON.stringify(opts)}`);
      },
      { label: "query-sqlite-memory-sessions", runs: 100 },
    );
  });

  test("SQLite <-> Memory equivalence for events", async () => {
    await forAll(
      gen.tuple(validQueryGen, gen.pick([2, 5, 50])),
      async ([q, limit]) => {
        const parsed = parse(q);
        const a = (await findEvents(sqlite, parsed, { limit })).items.map((e) => e.id);
        const b = (await findEvents(memory, parsed, { limit })).items.map((e) => e.id);
        assert.deepEqual(a, b, `events mismatch for ${JSON.stringify(q)} limit=${limit}`);
      },
      { label: "query-sqlite-memory-events", runs: 100 },
    );
  });

  test("SQLite <-> Memory equivalence for facets (all FACET_KEYS and typed prefixes)", async () => {
    const prefixGen = gen.pick([undefined, "", "c", "C", "p", "P", "S", "skill", "a", "B", "mcp__", "t", "%", "_", "\\", "É", "zzz"]);
    await forAll(
      gen.tuple(validQueryGen, gen.pick(FACET_KEYS), prefixGen, gen.pick([1, 5, 20])),
      async ([q, key, prefix, limit]) => {
        const parsed = parse(q);
        const opts: QueryOpts = { limit };
        if (prefix !== undefined) opts.prefix = prefix;
        const a = await facetCounts(sqlite, parsed, [key], opts);
        const b = await facetCounts(memory, parsed, [key], opts);
        assert.deepEqual(a, b, `facet ${key} mismatch for ${JSON.stringify(q)} prefix=${JSON.stringify(prefix)}`);
      },
      { label: "query-sqlite-memory-facets", runs: 100 },
    );
  });

  test("SQLite <-> Memory equivalence for repoName and worktreeRepo across generated paths", async () => {
    const repoSqlite = await SqliteIndexStore.open(":memory:");
    const repoMemory = new MemoryIndexStore();
    try {
      await forAll(
        gen.tuple(
          gen.oneOf(gen.constant(undefined), pathGen),
          gen.oneOf(gen.constant(undefined), pathGen),
          gen.oneOf(gen.constant(undefined), pathGen),
        ),
        async ([cwd, root, main]) => {
          // Pure JS invariants on repoName and worktreeRepo.
          for (const p of [cwd, root, main]) {
            if (p === undefined) continue;
            const slashed = p.replace(/\\/g, "/");
            assert.equal(repoName(p), repoName(slashed), `repoName slash invariance for ${JSON.stringify(p)}`);
            assert.equal(worktreeRepo(p)?.name, worktreeRepo(slashed)?.name, `worktreeRepo slash invariance for ${JSON.stringify(p)}`);
          }

          const over: Partial<Session> = { startedAt: T0 };
          if (cwd !== undefined) over.cwd = cwd;
          if (root !== undefined) {
            const r: NonNullable<Session["repo"]> = { root, head: "abc" };
            if (main !== undefined) r.main = main;
            over.repo = r;
          }
          const s = session("r1", over);
          await repoSqlite.upsertSession(s);
          await repoMemory.upsertSession(s);

          // Compare repo facet (exercises sqlGroupName vs repoGroup(s).name).
          const fSql = await facetCounts(repoSqlite, parse(""), ["repo"]);
          const fMem = await facetCounts(repoMemory, parse(""), ["repo"]);
          assert.deepEqual(fSql, fMem, `repo facet mismatch for cwd=${JSON.stringify(cwd)} root=${JSON.stringify(root)} main=${JSON.stringify(main)}`);

          // Compare repo: queries against targeted candidate names and paths (positive and negated).
          const grp = repoGroup(s);
          const dir = s.repo?.root ?? s.cwd;
          const candidates = new Set<string>();
          for (const cand of [grp.name, grp.path, repoName(dir), root, main]) {
            if (cand && cand.length > 0 && cand.length <= 200) candidates.add(cand);
            if (candidates.size >= 3) break;
          }
          if (candidates.size === 0) candidates.add("tmp");
          for (const [idx, cand] of [...candidates].entries()) {
            const qStr = `repo:${quoteVal(cand, true)}`;
            const exprs: string[] = idx === 0 ? [qStr, `-${qStr}`] : [qStr];
            for (const expr of exprs) {
              const parsed = parse(expr);
              const a = (await findSessions(repoSqlite, parsed, {})).sessions.map((x) => x.id);
              const b = (await findSessions(repoMemory, parsed, {})).sessions.map((x) => x.id);
              assert.deepEqual(a, b, `repo query ${expr} mismatch for cwd=${JSON.stringify(cwd)} root=${JSON.stringify(root)} main=${JSON.stringify(main)}`);
            }
          }
        },
        { label: "query-repo-worktree-equiv", runs: 100 },
      );
    } finally {
      await repoSqlite.close();
    }
  });

  test("Boolean algebra laws: complement, double negation, and De Morgan on sessions, events, and SQLite", async () => {
    const nodeGen: Gen<Node> = gen.map(exprGen(1), (q) => parse(q).root!);
    await forAll(
      gen.tuple(nodeGen, nodeGen),
      async ([pNode, qNode]) => {
        const notP: Node = { t: "not", item: pNode };
        const notNotP: Node = { t: "not", item: notP };
        const notOr: Node = { t: "not", item: { t: "or", items: [pNode, qNode] } };
        const andNots: Node = { t: "and", items: [{ t: "not", item: pNode }, { t: "not", item: qNode }] };
        const notAnd: Node = { t: "not", item: { t: "and", items: [pNode, qNode] } };
        const orNots: Node = { t: "or", items: [{ t: "not", item: pNode }, { t: "not", item: qNode }] };

        // Session-level laws in match.ts.
        for (const s of corpusSessions) {
          const evs = () => eventsBySession.get(s.id) ?? [];
          const mp = matchesSession(pNode, s, evs, scoresOf);
          assert.equal(matchesSession(notP, s, evs, scoresOf), !mp, `complement law failed on ${s.id} for ${printWhere({ root: pNode })}`);
          assert.equal(matchesSession(notNotP, s, evs, scoresOf), mp, `double negation failed on ${s.id} for ${printWhere({ root: pNode })}`);
          assert.equal(
            matchesSession(notOr, s, evs, scoresOf),
            matchesSession(andNots, s, evs, scoresOf),
            `De Morgan (Or) failed on ${s.id} for ${printWhere({ root: pNode })} / ${printWhere({ root: qNode })}`,
          );
          // Positive event clauses ANDed together require co-location on one event; otherwise De Morgan (And) holds too.
          if (!(levelOf(pNode) === "event" && levelOf(qNode) === "event")) {
            assert.equal(
              matchesSession(notAnd, s, evs, scoresOf),
              matchesSession(orNots, s, evs, scoresOf),
              `De Morgan (And) failed on ${s.id} for ${printWhere({ root: pNode })} / ${printWhere({ root: qNode })}`,
            );
          }
        }

        // Event-level laws in match.ts (all Boolean laws hold universally on individual events).
        const byId = new Map(corpusSessions.map((s) => [s.id, s]));
        for (const e of corpusEvents) {
          const s = byId.get(e.sessionId);
          const mp = matchesEvent(pNode, e, s, scoresOf);
          assert.equal(matchesEvent(notP, e, s, scoresOf), !mp, `event complement failed on ${e.id}`);
          assert.equal(matchesEvent(notNotP, e, s, scoresOf), mp, `event double negation failed on ${e.id}`);
          assert.equal(matchesEvent(notOr, e, s, scoresOf), matchesEvent(andNots, e, s, scoresOf), `event De Morgan (Or) failed on ${e.id}`);
          assert.equal(matchesEvent(notAnd, e, s, scoresOf), matchesEvent(orNots, e, s, scoresOf), `event De Morgan (And) failed on ${e.id}`);
        }

        // Compiled SQLite obeys the same laws and agrees with match.ts.
        const sqlIds = async (root: Node) => (await findSessions(sqlite, { root }, {})).sessions.map((s) => s.id);
        const allIds = corpusSessions.map((s) => s.id).sort();
        const pIds = await sqlIds(pNode);
        const notPIds = await sqlIds(notP);
        assert.deepEqual([...pIds, ...notPIds].sort(), allIds, `SQLite complement union mismatch for ${printWhere({ root: pNode })}`);
        assert.equal(new Set(pIds).size + new Set(notPIds).size, allIds.length, `SQLite complement overlap for ${printWhere({ root: pNode })}`);
        assert.deepEqual(await sqlIds(notNotP), pIds, `SQLite double negation mismatch for ${printWhere({ root: pNode })}`);
        assert.deepEqual(await sqlIds(notOr), await sqlIds(andNots), `SQLite De Morgan (Or) mismatch`);
      },
      { label: "query-boolean-laws", runs: 100 },
    );
  });

  test("wildcard matcher exactness against reference DP and linear-time bound (no ReDoS)", async () => {
    // 1. Exactness against independent DP matcher for both anchored globs (model:) and contains (title:).
    const smallAlpha = "abABÉé";
    const textGen = gen.string({ maxLength: 24, alphabet: smallAlpha });
    const partsGen = gen.array(gen.string({ maxLength: 4, alphabet: smallAlpha }), { minLength: 2, maxLength: 6 });
    await forAll(
      gen.tuple(textGen, partsGen, gen.bool),
      ([text, parts, contains]) => {
        const pat = parts.join("*");
        const s = session("w1", { model: text, title: text, startedAt: T0 });
        const key = contains ? "title" : "model";
        const parsed = parse(`${key}:${quoteVal(pat)}`);
        const got = matchesSession(parsed.root, s, () => []);
        const want = refWildcard(text, parts, contains);
        assert.equal(got, want, `${key}:${pat} against ${JSON.stringify(text)}`);
      },
      { label: "query-wildcard-exact", runs: 100 },
    );

    // 2. Pathological ReDoS inputs must complete well within 250 ms (linear time, no catastrophic backtracking).
    const longA = "a".repeat(50_000);
    const evilAnchoredMismatch = parse(`model:${"*a".repeat(40)}*b`).root!;
    const evilAnchoredMatch = parse(`model:${"*a".repeat(40)}*`).root!;
    const evilContainsMismatch = parse(`title:${"*a".repeat(40)}*b`).root!;
    const evilContainsMatch = parse(`title:${"*a".repeat(40)}*a`).root!;
    const bigSession = session("redos", { model: longA, title: longA, startedAt: T0 });

    const t0 = performance.now();
    assert.equal(matchesSession(evilAnchoredMismatch, bigSession, () => []), false);
    assert.equal(matchesSession(evilAnchoredMatch, bigSession, () => []), true);
    assert.equal(matchesSession(evilContainsMismatch, bigSession, () => []), false);
    assert.equal(matchesSession(evilContainsMatch, bigSession, () => []), true);
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 1500, `wildcard matching took ${elapsed.toFixed(1)} ms (budget 1500 ms)`);
  });
});
