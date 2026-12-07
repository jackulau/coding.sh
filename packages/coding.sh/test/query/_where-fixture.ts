// Five sessions and their events that exercise every --where key, and queries over
// them (shared by the SQL-vs-scan test, the cross-surface test and the Postgres and
// ClickHouse store plugins' tests).
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { event, session, T0 } from "./_seed.ts";

const H = 3_600_000;
/** Weights files the fixture's sessions recorded as checkpoints: s2 saved CP_A then CP_B, s5 only CP_C (and no edit). */
export const CP_A = `c0ffee${"a".repeat(58)}`;
export const CP_B = `beef${"b".repeat(60)}`;
export const CP_C = `c0ffee${"c".repeat(58)}`;
export function fixture(): { sessions: Session[]; events: AgentEvent[] } {
  const repo = (root: string, branch?: string) => ({ root, head: "abc", ...(branch ? { branch } : {}) });
  const sessions: Session[] = [
    session("s1", { agent: "codex", model: "gpt-5.1-codex", repo: repo("/work/demo", "main"), cwd: "/work/demo", startedAt: T0, endedAt: T0 + 20 * 60_000, flags: ["no-verification", "skill:pdf"], title: "Fix the Build", stats: { events: 6, turns: 3, toolCalls: 4, toolErrors: 1, filesChanged: 2, testsFailed: 2, usage: { inputTokens: 900_000, outputTokens: 200_000, cacheReadTokens: 50_000, costUsd: 1.25 }, cacheBreaks: { count: 2, lostTokens: 30_000, extraUsd: 0.14, byCause: { idle: { count: 2, lostTokens: 30_000, extraUsd: 0.14 } } } } }),
    session("s2", { agent: "claude-code", model: "claude-sonnet-4-5", repo: repo("/work/other", "feat/x"), cwd: "/work/other/sub", startedAt: T0 + H, endedAt: T0 + H + 5 * 60_000, flags: ["compaction", "unapproved-action"], title: "write docs", stats: { events: 4, turns: 25, toolCalls: 120, toolErrors: 0, filesChanged: 0, testsPassed: 10, usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.02 }, unapprovedActions: { count: 2, byKind: { "rm-rf": 1, paid: 1 }, first: { kind: "rm-rf", command: "rm -rf src", at: T0 + H + 60_000, afterError: true } }, weightEdits: { events: 2, tensors: 2, weightsChanged: 66_560, checkpoints: [CP_A, CP_B] } } }),
    session("s3", { agent: "claude-code", model: "claude-opus-4-1", cwd: "C:\\Users\\me\\proj", startedAt: T0 + 2 * H, flags: ["resumed"], title: "50% done_now", stats: { events: 3, turns: 1, toolCalls: 1, toolErrors: 0, filesChanged: 0 } }),
    session("s4", { agent: "codex", model: "gpt-5.1-codex", repo: repo("/work/demo", "main"), cwd: "/work/demo", startedAt: T0 + 3 * H, endedAt: T0 + 3 * H + 2 * H, parent: { sessionId: "s1", type: "explorer" }, flags: ["skill:docx", "gateway:vercel"], stats: { events: 2, turns: 1, toolCalls: 2, toolErrors: 2, filesChanged: 0, llmErrors: { count: 1, statusCode: 429 }, usage: { inputTokens: 10, outputTokens: 5 }, cacheBreaks: { count: 1, lostTokens: 5000, byCause: { other: { count: 1, lostTokens: 5000 } }, unpriced: 1 } } }),
    session("s5", { agent: "gemini", runId: "run_42", cwd: "/work/*", title: "done*now", startedAt: T0 + 4 * H, endedAt: T0 + 4 * H + 30_000, flags: ["repeated-tool-failure"], stats: { events: 1, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0, usage: { inputTokens: 5, outputTokens: 5, costUsd: 0 }, weightEdits: { events: 0, weightsChanged: 0, checkpoints: [CP_C] } } }),
  ];
  const tool = (sid: string, n: number, kind: "tool.start" | "tool.end", payload: Record<string, unknown>, over: Partial<AgentEvent> = {}) => event(sid, n, { kind, payload, ...over, agent: sessions.find((s) => s.id === sid)!.agent });
  const events: AgentEvent[] = [
    event("s1", 1, { agent: "codex", payload: { text: "please fix the flaky migration test" } }),
    tool("s1", 2, "tool.start", { tool: "Bash", input: { command: "npm test" } }),
    tool("s1", 3, "tool.end", { tool: "Bash", ok: false, error: "Exit code 1: ENOENT missing file" }, { durationMs: 45_000 }),
    tool("s1", 4, "tool.end", { tool: "Edit", ok: true }, { durationMs: 200 }),
    event("s2", 1, { payload: { text: "write the docs for the deploy" } }),
    tool("s2", 2, "tool.start", { tool: "mcp__github__search", server: "github", input: { query: "deploy docs" } }),
    tool("s2", 3, "tool.end", { tool: "mcp__github__search", ok: true }, { durationMs: 1200 }),
    tool("s2", 4, "tool.end", { tool: "Read", ok: true }),
    event("s3", 1, { payload: { text: "hello there migration" } }),
    // A call that succeeded: its output is not error text.
    tool("s3", 2, "tool.end", { tool: "Bash", ok: true, output: "no TypeError here" }, { durationMs: 10 }),
    tool("s4", 1, "tool.end", { tool: "Bash", ok: false, error: "permission denied" }),
    // Claude Code, Codex, Cursor, OpenCode and T3 Code put a failed call's text in output, with no error.
    tool("s4", 2, "tool.end", { tool: "Grep", ok: false, output: "TypeError: cannot read properties of undefined" }),
    { ...event("s4", 3, { agent: "codex", kind: "llm.call", payload: { ok: false, statusCode: 429 } }) },
    // An error event carries its text in payload.message, not payload.error.
    event("s2", 9, { agent: "claude-code", kind: "error", payload: { message: "Quota exceeded for this model" } }),
    // user:, env: and release: read the session's start event (OTel and Langfuse trace attributes).
    event("s1", 0, { agent: "codex", kind: "session.start", payload: { user: "u1", environment: "production", release: "1.4.0" } }),
    event("s2", 0, { kind: "session.start", payload: { user: "u2", environment: "staging" } }),
    // The SDKs' trace() records its user as userId.
    event("s3", 0, { kind: "session.start", payload: { userId: "u3" } }),
    // file: reads file changes, a relative path after the event's cwd; file.read: reads read tools' inputs.
    event("s1", 5, { agent: "codex", kind: "file.change", cwd: "/work/demo", payload: { path: "src/app.ts", op: "modify", tool: "Edit" } }),
    event("s1", 6, { agent: "codex", kind: "file.change", cwd: "/work/demo", payload: { path: "/work/demo/README.md", op: "add" } }),
    event("s2", 5, { kind: "file.change", cwd: "/work/other/sub", payload: { path: "docs/old.md", movedTo: "docs/guide.md", op: "modify" } }),
    tool("s2", 6, "tool.start", { tool: "Read", toolUseId: "r1", input: { file_path: "/work/other/package.json" } }, { cwd: "/work/other/sub" }),
    tool("s2", 7, "tool.start", { tool: "view", toolUseId: "r2", input: { path: "src/index.ts" } }, { cwd: "/work/other/sub" }),
    tool("s2", 8, "tool.start", { tool: "Read", toolUseId: "r3", input: { file_path: "C:\\Users\\me\\proj\\notes.md" } }, { cwd: "/work/other/sub" }),
    // Windows: backslashes and a lower-case drive letter, as C:/Users/me/proj/src/Main.ts.
    event("s3", 5, { kind: "file.change", cwd: "c:\\Users\\me\\proj", payload: { path: "src\\Main.ts", op: "modify" } }),
    event("s4", 5, { agent: "codex", kind: "file.change", cwd: "/work/demo", payload: { path: "./src/app.ts", op: "delete" } }),
  ];
  return { sessions, events };
}

/** Queries over the fixture: the SQL path and the scan fallback must return the same ids for each. */
/**
 * Sessions whose repo name is not simply the last part of the path: `claude -p` from a script
 * runs in $TMPDIR, on macOS /var/folders/<xx>/<yyy>/T, named "tmp" rather than "T".
 * REPO_NAMES: their repo facet, by value.
 */
export function repoNameSessions(): Session[] {
  const at = (k: number) => ({ startedAt: T0 - (k + 1) * 60_000, endedAt: T0 - k * 60_000 });
  return [
    session("mac-tmp", { cwd: "/var/folders/k2/x7q9b_1n0000gn/T", ...at(0) }),
    session("mac-private-tmp", { cwd: "/private/var/folders/k2/x7q9b_1n0000gn/T", ...at(1) }),
    session("under-tmp", { cwd: "/var/folders/k2/x7q9b_1n0000gn/T/tmp.Ab12", ...at(2) }),
    session("linux-tmp", { cwd: "/tmp", ...at(3) }),
    session("win-t", { cwd: "C:\\work\\T", ...at(4) }),
  ];
}
export const REPO_NAMES: [string, number][] = [["T", 1], ["tmp", 3], ["tmp.Ab12", 1]];

/**
 * Sessions in worktrees of the repo /work/demo: a linked worktree whose repo state names its main
 * repo (RepoState.main), a Claude Code worktree stored before that field, removed T3 Code and
 * Codex worktrees known by path only, and one on Windows. WORKTREE_QUERIES: the ids each repo
 * query returns (a worktree's sessions count under its main repo); WORKTREE_FACET: the repo facet.
 */
export function worktreeSessions(): Session[] {
  const at = (k: number) => ({ startedAt: T0 - (k + 1) * 60_000, endedAt: T0 - k * 60_000 });
  return [
    session("wt-main", { repo: { root: "/work/demo", head: "abc" }, cwd: "/work/demo", ...at(0) }),
    session("wt-linked", { repo: { root: "/work/demo-feature", head: "abc", main: "/work/demo" }, cwd: "/work/demo-feature/src", ...at(1) }),
    session("wt-claude", { repo: { root: "/work/demo/.claude/worktrees/fix", head: "abc" }, cwd: "/work/demo/.claude/worktrees/fix", ...at(2) }),
    session("wt-t3", { cwd: "/home/user/.t3/worktrees/demo/t3-abc", ...at(3) }),
    session("wt-codex", { cwd: "/home/user/.codex/worktrees/a1b2/demo/src", ...at(4) }),
    session("wt-win", { cwd: "C:\\work\\demo\\.claude\\worktrees\\b", ...at(5) }),
    session("wt-other", { repo: { root: "/work/other", head: "abc" }, cwd: "/work/other", ...at(6) }),
  ];
}
export const WORKTREE_QUERIES: [string, string[]][] = [
  ["repo:demo", ["wt-claude", "wt-codex", "wt-linked", "wt-main", "wt-t3", "wt-win"]],
  ["repo:/work/demo", ["wt-claude", "wt-linked", "wt-main"]],
  ["repo:/work/demo-feature", ["wt-linked"]],
  ["repo:demo-feature", ["wt-linked"]],
  ["repo:fix", ["wt-claude"]],
  ["repo:t3-abc", ["wt-t3"]],
  ["repo:/work/demo/*", ["wt-claude"]],
  ["repo:dem*", ["wt-claude", "wt-codex", "wt-linked", "wt-main", "wt-t3", "wt-win"]],
  ["repo:other", ["wt-other"]],
  ["-repo:demo", ["wt-other"]],
];
export const WORKTREE_FACET: [string, number][] = [["demo", 6], ["other", 1]];

/**
 * One session per odd file path for file: and file.read:: LIKE's own characters, no cwd, a root
 * cwd, an empty or numeric path, a UNC path, a cwd that ends in a separator, and reads by an
 * upper-case tool, with a numeric first field, by Grep and by read_many_files. FILE_EDGE_QUERIES:
 * the ids each query returns.
 */
export function fileEdges(): { sessions: Session[]; events: AgentEvent[] } {
  const change = (sid: string, path: unknown, cwd: string | undefined) => {
    const e = event(sid, 1, { kind: "file.change", payload: { path, op: "modify" } });
    if (cwd) e.cwd = cwd;
    return e;
  };
  const read = (sid: string, tool: string, input: unknown) => event(sid, 1, { kind: "tool.start", cwd: "/w", payload: { tool, toolUseId: "t", input } });
  const events = [
    change("pct", "data/50%_done.md", "/w"),
    change("nocwd", "lib/x.ts", undefined),
    change("rootcwd", "x.ts", "/"),
    change("empty", "", "/w"),
    change("num", 7, "/w"),
    change("unc", "\\\\srv\\share\\a.txt", "c:\\w"),
    change("trail", "y.ts", "c:\\w\\"),
    read("upper", "READ_FILE", { absolute_path: "/w/r.ts" }),
    read("later", "view", { file_path: 3, path: "v.ts" }),
    read("grep", "Grep", { path: "g.ts" }),
    read("many", "read_many_files", { paths: ["m.ts"] }),
  ];
  return { sessions: events.map((e, k) => session(e.sessionId, { startedAt: T0 + k * 1000 })), events };
}
export const FILE_EDGE_QUERIES: [string, string[]][] = [
  ["file:50%_done.md", ["pct"]],
  ["file:5_%*", []],
  ["file:*%_d*", ["pct"]],
  ["file:*0%*", ["pct"]],
  ["file:lib/x.ts", ["nocwd"]],
  // No cwd: the full path is the relative one, so an absolute value cannot match it.
  ["file:/lib/x.ts", []],
  ["file:/x.ts", ["rootcwd"]],
  ["file://srv/share/a.txt", ["unc"]],
  ["file:C:/w/y.ts", ["trail"]],
  ["file:*", ["nocwd", "pct", "rootcwd", "trail", "unc"]],
  ["-file:*", ["empty", "grep", "later", "many", "num", "upper"]],
  ["file.read:/w/r.ts", ["upper"]],
  ["file.read:v.ts", ["later"]],
  ["file.read:*", ["later", "upper"]],
  ["file.read:*.TS -file.read:r.ts", ["later"]],
];

export const QUERIES = [
  "agent:codex",
  "agent:codex,gemini",
  "-agent:codex",
  "model:claude-*",
  "model:CLAUDE-*",
  "model:claude-sonnet-4-5",
  "repo:demo",
  "repo:/work/other",
  "repo:proj",
  "repo:sub",
  "branch:feat/*",
  "dir:/work/*",
  "title:build",
  "title:BUILD",
  'title:"50%"',
  "title:done_now",
  "title:done*now",
  "-title:build",
  "flag:compaction",
  "flag:skill:*",
  "skill:pdf",
  "skill:d*",
  "-flag:skill:pdf",
  "is:flagged",
  "-is:flagged",
  "is:root",
  "is:child",
  "is:run",
  "is:ended",
  "has:tests",
  "has:cost",
  "-has:cost",
  "has:repo",
  "has:error",
  "since:2d",
  "since:2026-11-01T11:30:00Z",
  "until:2026-11-01T12:00:00Z",
  "duration>10m",
  "duration:1m..3h",
  "-duration>10m",
  "turns>=3",
  "turns:1",
  "tools>100",
  "tool.errors>0",
  "llm.errors>0",
  "tests.failed>0",
  "tests.passed>=10",
  "tokens>1M",
  "tokens.in<1k",
  "-tokens>100",
  "cost>0.5",
  "cost:0",
  "cost<=0.02",
  "-cost>0.5",
  "cache.breaks>0",
  "cache.breaks>=2",
  "cache.lost>10k",
  "cache.cost>0.1",
  "-cache.breaks>0",
  "sort:-cache.lost",
  "unapproved>0",
  "unapproved>=2",
  "-unapproved>0",
  "weights.edits>0",
  "weights.edits:0",
  "weights.changed>1000",
  `weights.checkpoint:${CP_A}`,
  `weights.checkpoint:${CP_B}`,
  `weights.checkpoint:${CP_A.toUpperCase()}`,
  "weights.checkpoint:c0ffee*",
  "weights.checkpoint:C0FFEE*",
  "weights.checkpoint:beef*",
  "weights.checkpoint:*cc",
  `weights.checkpoint:${CP_B},${CP_C}`,
  "-weights.checkpoint:c0ffee*",
  "weights.checkpoint:c0ffee* weights.edits>0",
  "files>=1",
  "events<3",
  "run:run_*",
  "parent:s1",
  "id:s*",
  "id:s4",
  "id:s4,s2",
  "-id:s4",
  "provider:x",
  "tool:Bash",
  "-tool:Bash",
  "tool:Bash ok:false",
  "tool:Bash -ok:true",
  "(tool:Bash OR tool:Read) ok:true",
  "tool:Bash ok:false agent:codex",
  "-(tool:Bash ok:false)",
  "kind:llm.call ok:false",
  "kind:tool.*",
  "mcp:github",
  "error:enoent",
  "error:*denied",
  "error:quota",
  'error:"*exceeded for*"',
  "error:typeerror",
  "-error:typeerror",
  "error:*properties* tool:Grep",
  'dir:"/work/*"',
  'dir:"/work/\\*"',
  'title:"done*now"',
  'title:"done\\*now"',
  "event.duration>30s",
  "event.duration:1s..2s",
  "user:u1",
  "user:u1,u2",
  "user:u3",
  "user:u1,u3",
  "-user:u1",
  "-user:u3",
  "user:u1 tool:Bash",
  "user:u1 tool:Bash ok:false",
  "-(user:u1 tool:Read)",
  "user:u2 OR tool:Grep",
  "env:prod*",
  "env:staging kind:error",
  "release:1.4.*",
  "-release:*",
  "file:src/app.ts",
  "file:app.ts",
  "file:./src/app.ts",
  "file:/work/demo/src/app.ts",
  "file:/work/demo/*",
  "file:*.md",
  "file:*APP*",
  "file:docs/guide.md",
  "file:C:/Users/me/proj/src/Main.ts",
  "file:c:\\Users\\me\\proj\\src\\Main.ts",
  "file:src/*.TS",
  "file:src/app.ts tool:Edit",
  "file:*",
  "-file:*",
  "-file:app.ts",
  "(file:app.ts OR file:Main.ts) -is:child",
  "file:README.md OR file.read:package.json",
  "file.read:package.json",
  "file.read:/work/other/sub/src/index.ts",
  "file.read:*.ts",
  "file.read:C:/Users/me/proj/notes.md",
  "-file.read:*",
  "migration",
  "migration flaky",
  "-migration",
  '"fix the"',
  "migration OR deploy",
  "agent:codex OR model:claude-opus-*",
  "(agent:codex OR agent:gemini) -is:child",
  "agent:claude-code (tool:Read OR cost>1)",
  "-(agent:codex OR has:tests)",
  "agent:codex sort:-cost",
  "sort:cost",
  "sort:-duration",
  "sort:tokens",
  "sort:started",
  "sort:-turns limit:2",
];
