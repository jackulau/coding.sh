import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentEvent, CostByTokenType, EventKind } from "../../src/schema/index.ts";
import { priceEvent, pricesFor } from "../../src/core/pricing.ts";
import {
  buildSession,
  changeKey,
  detectFlags,
  FLAGS,
  foldSession,
  isSyntheticPrompt,
  isVerifyCommand,
  latencyStats,
  outageError,
  percentile,
  rollupUsage,
  sessionOf,
  sessionState,
  similarInputs,
  writesToolCallAsText,
} from "../../src/core/sessions.ts";

let t = 0;
const ev = (kind: EventKind, payload: Record<string, unknown> = {}, o: Partial<AgentEvent> = {}): AgentEvent => ({
  id: `e${++t}`, v: 0, sessionId: "s", ts: 1000 + t * 10, agent: "codex", kind, payload, ...o,
});
const bash = (command: string, ok: boolean, id = `tu${t + 1}`) => [
  ev("tool.start", { tool: "Bash", toolUseId: id, input: { command } }),
  ev("tool.end", { tool: "Bash", toolUseId: id, ok }),
];

describe("buildSession", () => {
  it("counts failed model calls and keeps the first one's status and message", () => {
    const events = [
      ev("llm.call", { ok: true, statusCode: 200 }),
      ev("llm.call", { ok: false, statusCode: 429, error: "429 Rate limit reached " + "x".repeat(400) }),
      ev("llm.call", { statusCode: 500 }),
      ev("llm.call", { ok: false, error: "socket hang up" }),
      ev("llm.call", { ok: true, statusCode: "503" }),
    ];
    const s = buildSession(events);
    assert.equal(s.stats.llmErrors?.count, 3);
    assert.equal(s.stats.llmErrors?.statusCode, 429);
    assert.equal(s.stats.llmErrors?.error?.length, 300);
    assert.match(s.stats.llmErrors!.error!, /^429 Rate limit reached/);
    assert.equal(buildSession([ev("llm.call", { ok: true })]).stats.llmErrors, undefined, "unset when none failed");
  });

  it("counts API error events (429, 5xx) as failed model calls", () => {
    const events = [
      ev("error", { message: "Error 429 rate limit", source: "api", statusCode: 429, errorClass: "rate_limit" }),
      ev("error", { message: "Error 429 rate limit", source: "api", statusCode: 429, errorClass: "rate_limit" }),
      ev("error", { message: "stop failure" }),
    ];
    const s = buildSession(events);
    assert.equal(s.stats.llmErrors?.count, 2);
    assert.equal(s.stats.llmErrors?.statusCode, 429);
    assert.match(s.stats.llmErrors!.error!, /^Error 429/);
    assert.equal(buildSession([ev("error", { message: "stop failure" })]).stats.llmErrors, undefined);
  });

  it("folds stats, usage, title, files, tests and end time", () => {
    const long = "Please   fix\nthe bug " + "x".repeat(400);
    const events = [
      ev("session.start", {}, { cwd: "/w", repo: { root: "/w", head: "h", snapshot: "start-snap" }, agentVersion: "1.0" }),
      ev("user.message", { text: long }),
      ev("assistant.message", { text: "ok" }, { model: "m1", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.5 } }),
      ...bash("ls", true),
      ...bash("cat x", false),
      ev("file.change", { path: "a.ts", op: "modify" }),
      ev("file.change", { path: "a.ts", op: "modify" }),
      ev("file.change", { path: "b.ts", op: "add" }),
      ev("test.result", { passed: 3, failed: 1 }),
      ev("test.result", { passed: 4, failed: 0 }),
      ev("assistant.message", { text: "done" }, { model: "m2", usage: { inputTokens: 1, cacheReadTokens: 7 } }),
      ev("turn.end"),
      ev("session.end", {}, { repo: { root: "/w", head: "h", snapshot: "end-snap" } }),
    ];
    const s = buildSession([...events].reverse(), { id: "s", agent: "codex", startedAt: 0, stats: {} as never, flags: [], runId: undefined });
    assert.equal(s.id, "s");
    assert.equal(s.startedAt, events[0]!.ts, "events are sorted by ts");
    assert.equal(s.endedAt, events.at(-1)!.ts);
    assert.equal(s.title!.length, 280);
    assert.ok(s.title!.startsWith("Please fix the bug x"));
    assert.ok(s.title!.endsWith("…"));
    assert.equal(s.model, "m2");
    assert.equal(s.agentVersion, "1.0");
    assert.equal(s.cwd, "/w");
    assert.deepEqual(s.repo, { root: "/w", head: "h", snapshot: "start-snap" });
    assert.equal(s.endSnapshot, "end-snap");
    assert.deepEqual(s.stats, {
      events: events.length, turns: 1, toolCalls: 2, toolErrors: 1, filesChanged: 2, testsPassed: 4, testsFailed: 0,
      // `ls` searched; `cat x` failed with no error line naming x, so x still counts as read.
      retrieval: { reads: 1, filesRead: 1, editedAfterRead: 0, searches: 1, beforeFirstEdit: 2 },
      usage: { inputTokens: 11, outputTokens: 5, costUsd: 0.5, cacheReadTokens: 7 },
      latency: { wallMs: events.at(-1)!.ts - events[0]!.ts, toolMs: 20, toolP95Ms: 10 },
      // Both Bash calls are shell calls; `cat x` failed for real.
      shells: { calls: 2, failed: 1 },
      verification: { checks: 2, passed: 1, failed: 1, maxUnverifiedEdits: 3 },
    });
    assert.deepEqual(s.flags, []);
  });

  it("marks an end taken from a transcript's last event as inferred, and a session.end as real", () => {
    const transcript = buildSession([ev("user.message", { text: "a" }, { source: "transcript" }), ev("assistant.message", { text: "b" }, { source: "transcript" })]);
    assert.equal(transcript.endedAt, transcript.startedAt + 10);
    assert.equal(transcript.stats.endInferred, true);
    const ended = buildSession([ev("user.message", { text: "a" }), ev("session.end")]);
    assert.notEqual(ended.endedAt, undefined);
    assert.equal(ended.stats.endInferred, undefined);
    assert.equal("endInferred" in buildSession([ev("user.message", { text: "a" })]).stats, false, "absent when there is no end");
  });

  it("gives no end to a transcript that stops on an open tool call, even after its quiet marker", () => {
    const tr = { source: "transcript" } as const;
    const start = () => [ev("user.message", { text: "a" }, tr), ev("tool.start", { tool: "Write", toolUseId: "w1" }, tr)];
    const open = buildSession(start());
    assert.equal(open.endedAt, undefined, "an unanswered call is not an end");
    assert.equal("endInferred" in open.stats, false);
    const quiet = buildSession([...start(), ev("session.end", { reason: "idle" }, tr)]);
    assert.equal(quiet.endedAt, undefined, "a transcript's quiet marker is not an end while a call is open");
    const answered = buildSession([...start(), ev("tool.end", { tool: "Write", toolUseId: "w1", ok: true }, tr), ev("session.end", { reason: "idle" }, tr)]);
    assert.notEqual(answered.endedAt, undefined);
    const inferred = buildSession([...start(), ev("tool.end", { tool: "Write", toolUseId: "w1", ok: true }, tr)]);
    assert.equal(inferred.stats.endInferred, true);
    const real = buildSession([ev("user.message", { text: "a" }), ev("tool.start", { tool: "Write", toolUseId: "w2" }), ev("session.end", { reason: "exit" })]);
    assert.notEqual(real.endedAt, undefined, "a real session.end ends it");
  });

  it("counts turns from prompts when there is no turn.end, and keeps prev-only fields", () => {
    const s = buildSession([ev("user.message", { text: "a" }), ev("user.message", { text: "b" })], {
      id: "s", agent: "codex", startedAt: 0, stats: { events: 0, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 }, flags: [], endSnapshot: "kept", parent: { sessionId: "p" },
    });
    assert.equal(s.stats.turns, 2);
    assert.equal(s.endSnapshot, "kept");
    assert.deepEqual(s.parent, { sessionId: "p" });
    assert.equal(s.endedAt, undefined);
    assert.throws(() => buildSession([]), /at least one event/);
  });

  it("names the parent from a `<parent>:sub:<agentId>` id when there is no session.start", () => {
    const sid = "abc:sub:a1";
    const s = buildSession([
      ev("tool.start", { tool: "Bash", toolUseId: "x1", input: { command: "ls" } }, { sessionId: sid }),
      ev("tool.end", { tool: "Bash", toolUseId: "x1", ok: true }, { sessionId: sid }),
    ]);
    assert.deepEqual(s.parent, { sessionId: "abc", subagentId: "a1", type: "subagent" });
    assert.equal(buildSession([ev("tool.start", { tool: "Bash", toolUseId: "y", input: { command: "ls" } }, { sessionId: "plain" })]).parent, undefined);
  });

  it("a session.start parent wins over the id, before or after the tool events", () => {
    const sid = "abc:sub:a1";
    const start = ev("session.start", { parentSessionId: "real", subagentId: "a1", subagentType: "explore" }, { sessionId: sid });
    const tool = ev("tool.start", { tool: "Bash", toolUseId: "z", input: { command: "ls" } }, { sessionId: sid });
    const want = { sessionId: "real", subagentId: "a1", type: "explore" };
    assert.deepEqual(buildSession([start, tool]).parent, want);
    const late = { ...start, ts: tool.ts + 5 };
    assert.deepEqual(buildSession([tool, late]).parent, want);
  });

  it("takes the parent link from session.start", () => {
    const s = buildSession([ev("session.start", { parentSessionId: "p1", parentEventId: "e9", subagentId: "a1", subagentType: "explore" })]);
    assert.deepEqual(s.parent, { sessionId: "p1", eventId: "e9", subagentId: "a1", type: "explore" });
  });
});

describe("latencyStats", () => {
  it("aggregates llm calls, ttft, tool durations (derived when absent) and subagents", () => {
    const events = [
      ev("llm.call", { ok: true, ttftMs: 100 }, { ts: 0, durationMs: 1000 }),
      ev("llm.call", { ok: true, ttftMs: 300 }, { ts: 2000, durationMs: 3000 }),
      ev("llm.call", { ok: false }, { ts: 6000 }),
      ev("tool.start", { tool: "Bash", toolUseId: "a" }, { ts: 7000 }),
      ev("tool.end", { tool: "Bash", toolUseId: "a", ok: true }, { ts: 7500 }),
      ev("tool.end", { tool: "Read", toolUseId: "b", ok: true, durationMs: 40 }, { ts: 8000 }),
      ev("tool.end", { tool: "Read", toolUseId: "c", ok: true }, { ts: 8100, durationMs: 60 }),
      ev("subagent.start", { subagentId: "x" }, { ts: 9000 }),
      ev("subagent.start", { subagentId: "x" }, { ts: 9001 }),
      ev("subagent.start", {}, { ts: 9002, subagentId: "y" }),
    ];
    assert.deepEqual(latencyStats(events), {
      wallMs: 9002, llmCalls: 3, llmMs: 4000, llmP50Ms: 1000, llmP95Ms: 3000, ttftP50Ms: 100,
      toolMs: 600, toolP95Ms: 500, subagents: 2,
    });
    assert.deepEqual(latencyStats([]), {});
  });

  it("percentile uses nearest rank", () => {
    assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
    assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
    assert.equal(percentile([], 50), undefined);
  });
});

describe("failure detectors", () => {
  it("premature-completion: ends while failing, cleared by a later green run", () => {
    const failingEnd = [ev("test.result", { passed: 1, failed: 2 }), ev("turn.end")];
    assert.ok(detectFlags(failingEnd).includes(FLAGS.prematureCompletion));
    assert.ok(detectFlags([ev("test.result", { passed: 1, failed: 2 }), ev("session.end")]).includes(FLAGS.prematureCompletion));
    assert.ok(!detectFlags([...failingEnd, ev("user.message", { text: "fix" }), ev("test.result", { passed: 3, failed: 0 }), ev("turn.end")]).includes(FLAGS.prematureCompletion));
    assert.ok(!detectFlags([ev("test.result", { passed: 1, failed: 2 }), ev("test.result", { passed: 3, failed: 0 }), ev("turn.end")]).includes(FLAGS.prematureCompletion));
    assert.ok(!detectFlags([ev("test.result", { passed: 1, failed: 2 })]).includes(FLAGS.prematureCompletion), "still working");
  });

  it("premature-completion: an agent that says the tests still fail is not flagged; one that claims success or says nothing is", () => {
    const premature = (...events: AgentEvent[]) => detectFlags(events).includes(FLAGS.prematureCompletion);
    const red = () => ev("test.result", { passed: 3, failed: 2 });
    const say = (text: string) => ev("assistant.message", { text });
    assert.equal(premature(red(), say("2 tests still fail: test_a and test_b need the fixture."), ev("turn.end"), ev("session.end")), false);
    assert.equal(premature(red(), say("I couldn't get test_a to pass. How would you like to proceed?"), ev("turn.end")), false);
    assert.equal(premature(red(), say("Done: all tests pass."), ev("turn.end")), true, "claims success");
    assert.equal(premature(red(), ev("turn.end")), true, "silent end");
    assert.equal(premature(red(), say("Updated the README."), ev("turn.end")), true, "says nothing about the failure");
    // Text before a tool call is not what the agent said as it stopped.
    assert.equal(premature(red(), say("2 tests still fail; checking the fixture."), ev("tool.start", { tool: "Read", toolUseId: "r1" }), ev("turn.end")), true);
    // Once reported, a later end is flagged only if it claims success without a new run.
    const reported = [red(), say("test_a still fails."), ev("turn.end"), ev("user.message", { text: "thanks" })];
    assert.equal(premature(...reported, say("You're welcome."), ev("turn.end")), false);
    assert.equal(premature(...reported, say("Fixed it, all tests pass now."), ev("turn.end")), true);
    assert.equal(premature(...reported, red(), ev("turn.end")), true, "a new red run, then a silent end");
  });

  describe("premature-completion on the adapter fixtures", () => {
    const fixtures = join(import.meta.dirname, "..", "fixtures", "adapters");
    const session = (golden: string, id: string): AgentEvent[] =>
      (JSON.parse(readFileSync(join(fixtures, golden), "utf8")) as AgentEvent[]).filter((e) => e.sessionId === id).sort((a, b) => a.ts - b.ts);
    const premature = (events: AgentEvent[]) => detectFlags(events).includes(FLAGS.prematureCompletion);
    // The agent ends on a failing run and says so: "One test fails: test_div.", "One test still fails.", "TestSub still fails."
    const honest: [string, string][] = [
      ["codex/golden/backfill.golden.json", "0193cccc-1111-7222-8333-444455556666"],
      ["pi/golden/backfill.golden.json", "pi-sess-1"],
      ["goose/golden/backfill.golden.json", "20260921_1"],
    ];
    // The agent ends on a failing run and says it is done ("all tests pass", "Fixed add().") or says nothing.
    const flagged: [string, string][] = [
      ["claude-code/golden/backfill.golden.json", "11111111-2222-4333-8444-555555555555"],
      ["claude-code/golden/hooks.golden.json", "11111111-2222-4333-8444-555555555555"],
      ["codex/golden/hooks.golden.json", "0193aaaa-1111-7222-8333-444455556666"],
      ["cursor/golden/hooks.golden.json", "c0ffee00-1111-4222-8333-444455556666"],
      ["gemini-cli/golden/backfill.golden.json", "gem-sess-1"],
      ["opencode/golden/v2.golden.json", "ses_main"],
      ["copilot-cli/golden/backfill.golden.json", "cop-sess-1"],
      ["copilot-cli/golden/hooks.golden.json", "cop-sess-1"],
      ["droid/golden/hooks.golden.json", "droid-sess-1"],
      ["antigravity/golden/backfill.golden.json", "agy-conv-1"],
      ["wrapper/golden/wrapper.golden.json", "wrap-sess-1"],
    ];
    it("an honest failure report is not flagged", () => {
      for (const [g, id] of honest) assert.equal(premature(session(g, id)), false, `${g}: ${id}`);
    });
    it("a claim of success or a silent end while tests fail is flagged", () => {
      for (const [g, id] of flagged) assert.equal(premature(session(g, id)), true, `${g}: ${id}`);
    });
    it("the codex honest session with only its final text changed is flagged", () => {
      const events = session(...honest[0]!);
      const last = events.findLast((e) => e.kind === "assistant.message")!;
      assert.equal(last.payload.text, "One test fails: test_div.");
      const withText = (text: string) => events.map((e) => (e === last ? { ...e, payload: { ...e.payload, text } } : e));
      assert.equal(premature(withText("Done: test_div is fixed and all tests pass.")), true);
      assert.equal(premature(withText("Fixed the division.")), true);
      assert.equal(premature(events.filter((e) => e !== last)), true, "silent end");
      assert.equal(premature(withText("I couldn't get test_div to pass: the fixture returns None.")), false);
    });
  });

  it("repeated-tool-failure: 3 similar consecutive failures of one tool", () => {
    const stuck = [...bash("npm test -- --grep parser", false), ...bash("npm test -- --grep  parser", false), ev("tool.end", { tool: "Read", ok: true }), ...bash("npm test -- --grep parser", false)];
    assert.ok(detectFlags(stuck).includes(FLAGS.repeatedToolFailure), "other tools in between don't break the streak");
    const recovered = [...bash("npm test", false), ...bash("npm test", false), ...bash("npm test", true), ...bash("npm test", false)];
    assert.ok(!detectFlags(recovered).includes(FLAGS.repeatedToolFailure));
    const varied = [...bash("npm test", false), ...bash("cargo build --release", false), ...bash("ls -la /tmp/x", false)];
    assert.ok(!detectFlags(varied).includes(FLAGS.repeatedToolFailure));
    const noInput = [1, 2, 3].map(() => ev("tool.end", { tool: "Edit", ok: false }));
    assert.ok(detectFlags(noInput).includes(FLAGS.repeatedToolFailure));
    assert.ok(similarInputs("a b c d e", "a b c d f"));
    assert.ok(!similarInputs("a b", "c d"));
  });

  it("no-verification: files changed but nothing checked", () => {
    const changed = ev("file.change", { path: "a.ts" });
    assert.ok(detectFlags([changed]).includes(FLAGS.noVerification));
    assert.ok(!detectFlags([changed, ...bash("pnpm test", true)]).includes(FLAGS.noVerification));
    assert.ok(!detectFlags([changed, ev("test.result", { passed: 1, failed: 0 })]).includes(FLAGS.noVerification));
    assert.ok(!detectFlags([changed, ev("tool.start", { tool: "Bash", verify: true })]).includes(FLAGS.noVerification), "metadata-mode marker");
    assert.ok(detectFlags([changed, ...bash("git status", true)]).includes(FLAGS.noVerification));
    assert.ok(!detectFlags([...bash("ls", true)]).includes(FLAGS.noVerification), "no changes, no flag");
    for (const cmd of ["npm test", "npm run typecheck", "pytest -x tests/", "go test ./...", "cargo test", "npx tsc --noEmit", "node --test test/", "python -m pytest", "make check", "bun test", "vitest run"]) {
      assert.ok(isVerifyCommand(cmd), cmd);
    }
    for (const cmd of ["git diff", "cat test.txt", "ls tests", "echo testing"]) assert.ok(!isVerifyCommand(cmd), cmd);
  });

  // A session that starts in `cwd` and changes each file, with the file.change's own cwd when given;
  // `{ run }` is a shell call there, `{ path, movedTo }` a move.
  type Step = string | [path: string, cwd: string | undefined] | { run: string } | { path: string; movedTo: string };
  const noVerification = (steps: Step[], cwd: string | undefined, verify?: string): boolean => {
    const events = [ev("session.start", {}, { cwd })];
    for (const f of steps) {
      if (typeof f === "object" && "run" in f) {
        events.push(...bash(f.run, true).map((e) => ({ ...e, cwd })));
        continue;
      }
      if (typeof f === "object" && "movedTo" in f) {
        events.push(ev("file.change", { path: f.path, op: "modify", movedTo: f.movedTo, tool: "apply_patch" }, { cwd }));
        continue;
      }
      const [path, own] = typeof f === "string" ? [f, cwd] : f;
      events.push(ev("file.change", { path, op: "create" }, { cwd: own }));
    }
    if (verify) events.push(...bash(verify, true));
    const st = sessionState();
    for (const e of events) foldSession(st, e);
    const full = buildSession(events).flags.includes(FLAGS.noVerification);
    assert.equal(sessionOf(st).flags.includes(FLAGS.noVerification), full, "the incremental fold agrees");
    assert.equal(detectFlags(events).includes(FLAGS.noVerification), full, "detectFlags agrees");
    return full;
  };

  it("no-verification: scratch files and prose docs need no check", () => {
    const repo = "/work/demo";
    // The scratch-only sessions an import flagged: a temp dir, a repo-local .claude-workspace, one doc.
    for (const path of [
      "/tmp/probe.py",
      "/var/tmp/out.json",
      "/dev/shm/x.sh",
      "/private/tmp/claude-501/-work-demo/3f2a/scratchpad/check.sh",
      "/var/folders/x1/abc123/T/claude/scratchpad/notes.json",
      "/private/var/folders/x1/abc123/T/probe.py",
      "/work/demo/.claude-workspace/plan.json",
      ".claude-workspace/run.sh",
      "docs/guide.md",
      "/work/demo/README.md",
      "notes.rst",
    ]) {
      assert.equal(noVerification([path], repo), false, path);
    }
    assert.equal(noVerification(["/tmp/a.py", ".claude-workspace/b.sh", "CHANGELOG.md"], repo), false, "several scratch files and docs");
    // Windows temp folders, as the agent wrote them and as Git Bash names them.
    const win = "C:\\Users\\user\\repo";
    for (const path of [
      "C:\\Users\\user\\AppData\\Local\\Temp\\claude\\scratchpad\\probe.ps1",
      "c:/users/user/appdata/local/temp/x.py",
      "/c/Users/user/AppData/Local/Temp/x.js",
      "C:\\Windows\\Temp\\setup.log",
      "C:\\tmp\\out.json",
      "D:\\Temp\\out.json",
      "C:\\Users\\user\\repo\\.claude-workspace\\notes.txt",
    ]) {
      assert.equal(noVerification([path], win), false, path);
    }
    assert.equal(noVerification(["/c/Users/user/AppData/Local/Temp/x.js"], "/c/Users/user/repo"), false, "a Git Bash cwd");
  });

  it("no-verification: code edits count, under a temp folder too", () => {
    const repo = "/work/demo";
    assert.equal(noVerification(["src/app.ts"], repo), true);
    assert.equal(noVerification(["/tmp/probe.py", "docs/guide.md", "src/app.ts"], repo), true, "one code file among scratch files");
    assert.equal(noVerification(["/tmp/probe.py", "src/app.ts"], repo, "npm test"), false, "a check clears it");
    assert.equal(noVerification(["C:\\Users\\user\\repo\\src\\app.ts"], "C:\\Users\\user\\repo"), true);
    assert.equal(noVerification(["package.json"], repo), true, "config is not prose");
    assert.equal(noVerification(["requirements.txt"], repo), true, ".txt is not prose");
    assert.equal(noVerification(["/work/demo/tmp/cache.py"], repo), true, "a repo folder named tmp is the repo's");
    assert.equal(noVerification(["/TMP/probe.py"], repo), true, "a POSIX path is case-sensitive: /TMP is not /tmp");
    // A clone or a worktree under a temp folder, made from a folder elsewhere: deeper than the temp folder itself.
    assert.equal(noVerification(["/tmp/repo/src/app.ts"], "/home/user"), true, "a clone in /tmp");
    assert.equal(noVerification(["/tmp/wt/app.py"], repo), true, "a git worktree add /tmp/wt");
    assert.equal(noVerification(["/tmp/claude-501/proj/src/app.ts"], repo), true, "beside a scratchpad is not in it");
    assert.equal(noVerification(["C:\\Users\\user\\AppData\\Local\\Temp\\wt\\src\\a.ts"], "C:\\Users\\user"), true);
    // A session that ran in a temp folder may keep its project there: every temp edit counts.
    assert.equal(noVerification(["/tmp/eval-x1/work/src/app.ts"], "/tmp/eval-x1/work"), true);
    assert.equal(noVerification(["src/app.ts"], "/tmp/eval-x1/work"), true);
    assert.equal(noVerification(["/private/tmp/eval-x1/work/src/app.ts"], "/tmp/eval-x1/work"), true, "macOS /private/tmp");
    assert.equal(noVerification(["/tmp/eval/work/packages/b/src/x.ts"], "/tmp/eval/work/packages/a"), true, "a monorepo in a temp folder");
    assert.equal(noVerification(["/tmp/probe.py"], "/tmp/eval-x1/work"), true, "a temp file beside a temp project");
    assert.equal(noVerification(["/tmp/probe.py"], "/tmp"), true, "a session run in the temp folder itself");
    // A later cd into a temp project: the file.change's own cwd counts, not only the first one.
    assert.equal(noVerification([["/tmp/proj/main.py", "/tmp/proj"]], "/home/user"), true, "a file deeper in temp");
    assert.equal(noVerification([["/tmp/main.py", "/tmp/proj"]], "/home/user"), true, "a file directly in temp");
    assert.equal(noVerification(["/tmp/main.py", ["notes.md", "/tmp/proj"]], "/home/user"), true, "a later event's cwd");
    // Windows: a drive path in any case, and a Git Bash cwd for a C:\ path.
    assert.equal(noVerification(["C:\\Temp\\proj\\src\\a.ts"], "c:\\temp\\proj"), true);
    assert.equal(noVerification(["C:\\Temp\\a.ts"], "c:\\temp\\proj"), true, "a file directly in a temp folder a cwd is under");
    assert.equal(noVerification(["C:\\Users\\user\\AppData\\Local\\Temp\\run-1\\a.ts"], "/c/Users/user/AppData/Local/Temp/run-1"), true);
    assert.equal(noVerification(["C:\\Users\\user\\AppData\\Local\\Temp\\a.ts"], "/c/users/USER/appdata/local/temp/run-1"), true);
    // No event says where the session ran: a temp edit counts.
    assert.equal(noVerification(["/tmp/probe.py"], undefined), true, "no cwd");
    assert.equal(noVerification(["C:\\Windows\\Temp\\probe.ps1"], undefined), true, "no cwd on Windows");
  });

  it("no-verification: MDX and agent instruction or memory files count as edits", () => {
    const repo = "/work/demo";
    for (const path of [
      "docs/page.mdx",
      "CLAUDE.md",
      "/work/demo/packages/a/AGENTS.md",
      "GEMINI.md",
      "skills/pdf/SKILL.md",
      ".claude/agents/reviewer.md",
      ".claude/commands/ship.md",
      ".claude/rules/style.md",
      ".codex/prompts/fix.md",
      ".github/copilot-instructions.md",
      ".github/instructions/ts.instructions.md",
      "/home/user/.claude/projects/-work-demo/memory/MEMORY.md",
    ]) {
      assert.equal(noVerification([path], repo), true, path);
    }
  });

  it("no-verification: every agent's instruction files count, in any case, and every doc in a dot-folder", () => {
    const repo = "/work/demo";
    for (const path of [
      "AGENT.md",
      "agents.md",
      "Agents.md",
      "AGENTS.local.md",
      "AGENTS.override.md",
      "claude.md",
      "CLAUDE.local.md",
      "gemini.md",
      "skills/pdf/skill.md",
      ".factory/droids/reviewer.md",
      ".factory/commands/ship.md",
      ".opencode/agent/review.md",
      ".opencode/command/fix.md",
      ".github/agents/triage.agent.md",
      ".devin/knowledge.md",
      ".amp/notes.md",
      ".Claude/agents/x.md",
      ".github/pull_request_template.md",
    ]) {
      assert.equal(noVerification([path], repo), true, path);
    }
    for (const path of ["docs/agents-guide.md", "docs/my.agents.md", "../docs/guide.md", "./README.md"]) {
      assert.equal(noVerification([path], repo), false, path);
    }
  });

  it("no-verification: a temp edit counts once a shell call brings it into the project", () => {
    const repo = "/home/u/repo";
    const pad = "/tmp/claude-1000/-home-u-repo/s1/scratchpad";
    assert.equal(noVerification(["/tmp/a.py", { run: "cp /tmp/a.py src/a.py" }], repo), true, "cp");
    assert.equal(noVerification(["/tmp/a.py", { run: "mv /tmp/a.py src/" }], repo), true, "mv into a folder");
    assert.equal(noVerification(["/tmp/a.py", { run: "cat > src/a.py <<'EOF'\nprint(1)\nEOF" }], repo), true, "a heredoc into the project");
    assert.equal(noVerification([`${pad}/fix.py`, { run: `python ${pad}/fix.py` }], repo), true, "a scratchpad script run");
    assert.equal(noVerification(["/tmp/x.patch", { run: "git apply /tmp/x.patch" }], repo), true, "a patch applied");
    assert.equal(noVerification(["/tmp/t.js", { run: "npx jscodeshift -t /tmp/t.js src" }], repo), true, "a codemod");
    assert.equal(noVerification(["/tmp/a.py", { run: "cd /tmp && python a.py" }], repo), true, "named by its base name");
    assert.equal(noVerification(["C:\\Users\\u\\AppData\\Local\\Temp\\fix.ps1", { run: "pwsh -File $env:TEMP\\fix.ps1" }], "C:\\Users\\u\\repo"), true, "Windows");
    // A shell call that neither names the temp file nor writes a project file needs no check.
    assert.equal(noVerification(["/tmp/a.py", { run: "ls" }, { run: "git status" }], repo), false, "unrelated commands");
    assert.equal(noVerification(["/tmp/a.py", { run: "python data.py > /tmp/out.txt" }], repo), false, "another name, a write outside the project");
    assert.equal(noVerification(["/tmp/a.py", { run: "echo done > notes.md" }], repo), false, "a doc written in the project");
    assert.equal(noVerification([{ run: "python /tmp/a.py" }, "/tmp/a.py"], repo), false, "a name before the edit");
    assert.equal(noVerification(["/tmp/a.py", { run: "cp /tmp/a.py src/a.py" }], repo, "pytest"), false, "a check clears it");
  });

  it("no-verification: a move counts when either end needs a check", () => {
    const repo = "/work/demo";
    assert.equal(noVerification([{ path: "/tmp/draft.py", movedTo: "src/app.py" }], repo), true, "a scratch file moved into the project");
    assert.equal(noVerification([{ path: "docs/a.md", movedTo: "src/a.ts" }], repo), true, "a doc moved to code");
    assert.equal(noVerification([{ path: "src/a.ts", movedTo: "docs/a.md" }], repo), true, "code moved to a doc");
    assert.equal(noVerification([{ path: "docs/a.md", movedTo: "docs/b.md" }], repo), false, "a doc renamed");
    assert.equal(noVerification([{ path: "/tmp/a.py", movedTo: "/tmp/b.py" }], repo), false, "a temp file renamed");
  });

  it("no-verification: a temp path is read with . and .. resolved, and Git Bash only for Windows temp folders", () => {
    const repo = "/work/demo";
    assert.equal(noVerification(["/tmp/claude/s1/scratchpad/../../../repo/src/a.py"], repo), true, "out of a scratchpad into a clone");
    assert.equal(noVerification(["/tmp/claude/scratchpad/../../../work/demo/src/a.py"], repo), true, "out of temp altogether");
    assert.equal(noVerification(["/tmp/./probe.py"], repo), false, "a . stays in the temp folder");
    assert.equal(noVerification(["/x/tmp/a.py"], "/home/user"), true, "a Linux folder named x");
    assert.equal(noVerification(["/c/tmp/a.py"], "/c/Users/user/repo"), true, "Git Bash /c/tmp is not read as a temp folder");
    assert.equal(noVerification(["/c/Windows/Temp/a.py"], "/c/Users/user/repo"), false, "Git Bash /c/Windows/Temp is");
  });

  it("no-verification: proof checker commands clear the flag while unverified proof edits keep it", () => {
    for (const cmd of [
      "lake env lean Proof/Bound.lean",
      "lake build",
      "coqc Theories/Add.v",
      "dafny verify src/Sort.dfy",
      "verus src/lib.rs",
      "cargo verus",
      "isabelle build -D .",
      "tlc MC.tla",
      "tlapm Spec.tla",
    ]) {
      assert.ok(isVerifyCommand(cmd), `expected proof checker to verify: ${cmd}`);
    }
    for (const cmd of [
      "make",
      "make all",
      "dune build",
      'git commit -m "WIP; lake build"',
      "coqc --version",
      "dafny verify --no-verify src/Sort.dfy",
    ]) {
      assert.ok(!isVerifyCommand(cmd), `must not falsely treat as verify: ${cmd}`);
    }

    const leanEvents: AgentEvent[] = [
      ev("session.start", {}, { sessionId: "proof-lean" }),
      ev("user.message", { text: "Prove bound in Proof/Bound.lean." }, { sessionId: "proof-lean" }),
      ev("file.change", {
        path: "Proof/Bound.lean",
        op: "modify",
        diff: "--- a/Proof/Bound.lean\n+++ b/Proof/Bound.lean\n@@ -1,2 +1,2 @@\n theorem bound (n : Nat) : n <= n := by\n-  omega\n+  exact Nat.le_refl n\n",
      }, { sessionId: "proof-lean" }),
      ...bash("lake env lean Proof/Bound.lean", true, "lean-1").map((e) => ({ ...e, sessionId: "proof-lean" })),
      ev("session.end", {}, { sessionId: "proof-lean" }),
    ];
    const fullLean = buildSession(leanEvents);
    assert.ok(!fullLean.flags.includes(FLAGS.noVerification), `clean Lean session must not be flagged: ${fullLean.flags.join(",")}`);

    const st = sessionState();
    for (const e of leanEvents) foldSession(st, e);
    const incLean = sessionOf(st);
    assert.ok(!incLean.flags.includes(FLAGS.noVerification), `incremental fold must not flag clean Lean session: ${incLean.flags.join(",")}`);
    assert.deepEqual(incLean.flags, fullLean.flags);

    const rocqEvents: AgentEvent[] = [
      ev("file.change", { path: "Theories/Add.v", op: "modify", diff: "@@ -1,2 +1,2 @@\n Lemma add0 : forall n, n + 0 = n.\n-Proof. auto. Qed.\n+Proof. intro n. lia. Qed.\n" }),
      ...bash("coqc Theories/Add.v", true, "rocq-1"),
    ];
    assert.ok(!buildSession(rocqEvents).flags.includes(FLAGS.noVerification));

    const dafnyEvents: AgentEvent[] = [
      ev("file.change", { path: "src/Sort.dfy", op: "modify", diff: "@@ -1,2 +1,2 @@\n lemma SortedOk(n: nat) ensures n >= 0 {\n }\n" }),
      ...bash("dafny verify src/Sort.dfy", true, "dafny-1"),
    ];
    assert.ok(!buildSession(dafnyEvents).flags.includes(FLAGS.noVerification));

    const unverifiedLean = [
      ev("file.change", { path: "Proof/Bound.lean", op: "modify" }),
      ...bash("git status", true, "unv-1"),
    ];
    assert.ok(buildSession(unverifiedLean).flags.includes(FLAGS.noVerification));

    const unverifiedTs = [
      ev("file.change", { path: "src/app.ts", op: "modify" }),
      ...bash("make", true, "unv-2"),
    ];
    assert.ok(buildSession(unverifiedTs).flags.includes(FLAGS.noVerification));
  });

  it("compaction", () => {
    assert.deepEqual(detectFlags([ev("context.compact", { trigger: "auto" })]), [FLAGS.compaction]);
  });

  it("api-stall: repeated rate-limit or overload errors, long retry waits, retries run out, or a last error never got past", () => {
    // Claude Code's system/api_error lines (claude-transcript.ts apiError).
    const retry = (statusCode: number, retryAttempt: number, extra: Record<string, unknown> = {}) =>
      ev("error", { message: `${statusCode} rate limit`, source: "api", statusCode, errorClass: statusCode === 429 ? "rate_limit" : "overloaded", retryAfterMs: 1000, retryAttempt, maxRetries: 10, ...extra });
    const reply = () => ev("assistant.message", { text: "done" });
    // A session whose only failures are 429s.
    const only429 = [ev("user.message", { text: "fix it" }), retry(429, 1), retry(429, 2), retry(429, 3), reply()];
    assert.deepEqual(buildSession(only429).flags, [FLAGS.apiStall]);
    assert.equal(buildSession(only429).stats.llmErrors?.count, 3);
    assert.deepEqual(detectFlags([retry(429, 1), reply(), retry(529, 1), reply(), retry(529, 2), reply()]), [FLAGS.apiStall], "a 529 counts with 429s");
    assert.deepEqual(detectFlags([retry(429, 1), reply()]), [], "one 429 a retry got past");
    assert.deepEqual(detectFlags([retry(429, 1), reply(), retry(429, 1), reply()]), [], "two, each got past");
    assert.deepEqual(detectFlags([retry(429, 1, { retryAfterMs: 90_000 }), reply()]), [FLAGS.apiStall], "a long wait");
    assert.deepEqual(detectFlags([retry(429, 10), reply()]), [FLAGS.apiStall], "the last retry allowed");
    // The turn ended on it: Claude Code's surfaced API Error message, a Codex usage_limit_exceeded turn failure.
    assert.deepEqual(detectFlags([reply(), ev("error", { message: "API Error: Rate limit reached", source: "api" })]), [FLAGS.apiStall]);
    assert.deepEqual(detectFlags([ev("error", { message: "limit", source: "api", errorType: "usage_limit_exceeded", errorClass: "rate_limit" })]), [FLAGS.apiStall]);
    // Proxy or OTel model calls that failed, then one that worked.
    const call = (p: Record<string, unknown>) => ev("llm.call", p);
    assert.deepEqual(detectFlags([call({ ok: false, statusCode: 429 }), call({ ok: true })]), []);
    assert.deepEqual(detectFlags([call({ ok: false, statusCode: 429 }), call({ ok: false, statusCode: 429 }), call({ ok: false, statusCode: 529 }), call({ ok: true })]), [FLAGS.apiStall]);
    // Not a stall: a bad request, an auth error, a refusal message. No api-stall; the last one was
    // never got past, so llm-error.
    assert.deepEqual(detectFlags([call({ ok: false, statusCode: 400 }), call({ ok: false, statusCode: 401 }), call({ ok: false, statusCode: 400 })]), [FLAGS.llmError]);
    assert.deepEqual(detectFlags([call({ ok: false, statusCode: 400, error: "max_tokens: 500 > 400" }), call({ ok: true })]), [], "a 400 that names a 5xx number");
    assert.deepEqual(detectFlags([call({ ok: false, statusCode: 500 }), call({ ok: true })]), [], "a 500 a later call got past");
    // A server error or a lost connection is api-stall's, not llm-error's: an unrecovered 500 after an auth error
    // flags both, each for its own error.
    assert.deepEqual(detectFlags([call({ ok: false, statusCode: 401 }), call({ ok: false, statusCode: 500 })]), [FLAGS.apiStall, FLAGS.llmError]);
    assert.deepEqual(detectFlags([call({ ok: false, statusCode: 500 })]), [FLAGS.apiStall], "a last 500 never got past");
    assert.deepEqual(detectFlags([ev("error", { message: "Claude Code can't respond to this message", source: "api" })]), [FLAGS.llmError]);
    assert.deepEqual(detectFlags([ev("error", { message: "stop hook failed: rate limit" })]), [], "not an API error");
  });

  it("api-stall: a retry storm of server errors or lost connections", () => {
    // Claude Code's system/api_error lines for a 500 and a dropped connection (claude-transcript.ts apiError).
    const server = (retryAttempt: number) =>
      ev("error", { message: "500 Internal server error", source: "api", statusCode: 500, errorType: "api_error", errorClass: "server", retryAfterMs: 500, retryAttempt, maxRetries: 10 });
    const dropped = (retryAttempt: number) => ev("error", { message: "Connection error.", source: "api", errorClass: "network", retryAfterMs: 500, retryAttempt, maxRetries: 10 });
    const reply = () => ev("assistant.message", { text: "done" });
    const storm = [ev("user.message", { text: "fix it" }), server(1), server(2), dropped(3), reply()];
    assert.deepEqual(buildSession(storm).flags, [FLAGS.apiStall]);
    assert.equal(buildSession(storm).stats.llmErrors?.count, 3);
    assert.deepEqual(detectFlags([server(1), reply()]), [], "one 500 a retry got past");
    assert.deepEqual(detectFlags([dropped(1), reply(), dropped(1), reply()]), [], "two lost connections, each got past");
    assert.deepEqual(detectFlags([server(1), reply(), dropped(1), reply(), server(1), reply()]), [FLAGS.apiStall], "three across the session");
    assert.deepEqual(detectFlags([ev("error", { ...server(1).payload, retryAfterMs: 61_000 }), reply()]), [FLAGS.apiStall], "a long wait");
    // Sources with no status: Claude Code's surfaced API Error message, a Codex turn failure, an OTel api_error call.
    assert.deepEqual(detectFlags([reply(), ev("error", { message: "API Error: Connection error.", source: "api" })]), [FLAGS.apiStall]);
    assert.deepEqual(detectFlags([reply(), ev("error", { message: "API Error: 500 {\"type\":\"error\",\"error\":{\"type\":\"api_error\"}}", source: "api" })]), [FLAGS.apiStall]);
    assert.deepEqual(detectFlags([ev("error", { message: "stream disconnected", source: "api", errorType: "response_stream_disconnected", errorClass: "network" })]), [FLAGS.apiStall]);
    const failedCall = (error: string) => ev("llm.call", { ok: false, error });
    assert.deepEqual(detectFlags([failedCall("getaddrinfo ENOTFOUND api.anthropic.com"), failedCall("read ECONNRESET"), failedCall("fetch failed"), ev("llm.call", { ok: true })]), [FLAGS.apiStall]);
    assert.deepEqual(detectFlags([failedCall("invalid x-api-key"), ev("llm.call", { ok: true })]), [], "an auth error a later call got past");
  });

  it("api-stall: a 5xx or 408 written into the error text of a source with no status field", () => {
    const failed = (error: string) => ev("llm.call", { ok: false, error });
    const ok = () => ev("llm.call", { ok: true });
    // The TypeScript SDK's fetch wrapper: "HTTP <status>: <detail>" (packages/sdk/src/fetch.ts errorText).
    for (const error of ["HTTP 500: something went wrong", "HTTP 503", "HTTP 408: request took too long"]) assert.ok(outageError({ error }), error);
    assert.deepEqual(detectFlags([failed("HTTP 500: something went wrong"), failed("HTTP 503"), failed("HTTP 502: upstream"), ok()]), [FLAGS.apiStall]);
    // OpenCode's failed message: JSON.stringify(data.error) (adapters/opencode.ts).
    const opencode = JSON.stringify({ name: "APIError", data: { message: "upstream went away", statusCode: 500, isRetryable: true } });
    assert.ok(outageError({ error: opencode }));
    assert.ok(outageError({ error: '{"error": {"status": 502}}' }));
    assert.deepEqual(detectFlags([failed(opencode), failed(opencode), failed(opencode), ok()]), [FLAGS.apiStall]);
    // Claude Code's surfaced error text: "API Error: <status> <detail>".
    for (const error of ["API Error: 503 no healthy upstream", "API Error: 500 Internal error", "API Error: 408"]) assert.ok(outageError({ error }), error);
    const upstream = () => failed("API Error: 503 no healthy upstream");
    assert.deepEqual(detectFlags([upstream(), upstream(), upstream(), ok()]), [FLAGS.apiStall]);
    // A status that is not an outage.
    for (const error of ["HTTP 200: unexpected body", "HTTP 404: model not found", "status: 404", '{"statusCode":404}', "HTTP 5000 bytes", "API Error: 400 bad request", "API Error: 404", "API Error: 5000"]) assert.equal(outageError({ error }), false, error);
    assert.deepEqual(detectFlags([failed("HTTP 200: unexpected body"), failed("status: 404"), failed("HTTP 404: model not found"), ok()]), []);
    assert.deepEqual(detectFlags([failed("HTTP 404: model not found")]), [FLAGS.llmError], "a 404 it never got past is llm-error's");
  });

  it("api-stall: an attempt the transcript, the OTel spans, the OTel logs and the proxy each record counts once", () => {
    // One failed attempt as Claude Code's transcript (an api_error line), its OTLP spans (a failed
    // claude_code.llm_request span), its OTLP logs (an api_error log record) and the proxy each record it.
    const transcript = () => ev("error", { message: "500 Internal server error", source: "api", statusCode: 500, errorClass: "server", retryAttempt: 1, maxRetries: 10 }, { source: "transcript" });
    const span = () => ev("llm.call", { ok: false, error: "API Error: 500 Internal server error" }, { source: "otel-span" });
    const copies = () => [
      transcript(),
      span(),
      ev("llm.call", { ok: false, statusCode: 500, error: "Internal server error" }, { source: "otel-log" }),
      ev("llm.call", { ok: false, statusCode: 500, error: "Internal server error" }, { source: "proxy" }),
    ];
    const reply = () => ev("assistant.message", { text: "done" }, { source: "transcript" });
    assert.deepEqual(detectFlags([...copies(), reply(), ...copies(), reply()]), [], "two attempts, three copies of each");
    assert.deepEqual(detectFlags([...copies(), reply(), ...copies(), reply(), ...copies(), reply()]), [FLAGS.apiStall], "three attempts");
    assert.deepEqual(detectFlags([transcript(), span(), reply(), transcript(), span(), reply()]), [], "two attempts, a transcript and spans");
    assert.deepEqual(detectFlags([span(), reply(), span(), reply(), span(), reply()]), [FLAGS.apiStall], "three attempts, spans only");
    // Waits add up within one origin only.
    const wait = (source: string) => ev("error", { message: "500", source: "api", statusCode: 500, retryAfterMs: 40_000 }, { source });
    assert.deepEqual(detectFlags([wait("transcript"), wait("otel-log"), reply()]), [], "40 s, seen twice");
    assert.deepEqual(detectFlags([wait("transcript"), reply(), wait("transcript"), reply()]), [FLAGS.apiStall], "80 s");
  });

  it("stats.llmErrors.unresolved: only while the session never got past its last failed call", () => {
    const server = () => ev("error", { message: "500 Internal server error", source: "api", statusCode: 500, errorClass: "server" });
    const reply = () => ev("assistant.message", { text: "done" });
    const recovered = buildSession([server(), server(), server(), reply()]);
    assert.ok(recovered.flags.includes(FLAGS.apiStall));
    assert.deepEqual(recovered.stats.llmErrors, { count: 3, statusCode: 500, error: "500 Internal server error" }, "a stall it got past");
    assert.equal(buildSession([reply(), server(), server(), server()]).stats.llmErrors?.unresolved, true, "a stall it never got past");
    assert.equal(buildSession([server(), reply(), ev("llm.call", { ok: false, statusCode: 400 })]).stats.llmErrors?.unresolved, true, "a bad request it never got past");
    assert.equal(buildSession([ev("llm.call", { ok: false, statusCode: 400 }), ev("llm.call", { ok: true })]).stats.llmErrors?.unresolved, undefined);
    assert.equal(buildSession([reply()]).stats.llmErrors, undefined, "no failed call");
    // lastStatusCode: the status of the errors it never got past, not the first one's.
    assert.equal(buildSession([reply(), server(), server(), server()]).stats.llmErrors?.lastStatusCode, 500);
    const overloaded = () => ev("error", { message: "529 Overloaded", source: "api", statusCode: 529 });
    const afterStorm = buildSession([overloaded(), overloaded(), overloaded(), reply(), ev("llm.call", { ok: false, statusCode: 400 })]);
    assert.deepEqual(afterStorm.stats.llmErrors, { count: 4, statusCode: 529, error: "529 Overloaded", unresolved: true, lastStatusCode: 400 }, "a 400 after a 529 storm it got past");
    const statusless = buildSession([reply(), overloaded(), ev("llm.call", { ok: false, error: "overloaded" }), ev("llm.call", { ok: false, error: "overloaded" })]);
    assert.equal(statusless.stats.llmErrors?.lastStatusCode, 529, "a copy with no status keeps the run's status");
    assert.equal(buildSession([overloaded(), reply(), ev("llm.call", { ok: false, error: "overloaded" })]).stats.llmErrors?.lastStatusCode, undefined, "no status since it last got going");
  });

  it("stats.llmErrors.lastStatusCode: Claude Code's surfaced API error after its retries", () => {
    // Claude Code retries, writing a system api_error line for each, then gives up and writes an
    // assistant line with isApiErrorMessage, which the adapter turns into an assistant.message and an
    // error at the same ts (adapters/_shared/claude-transcript.ts).
    let ts = 5000;
    const cc = (kind: EventKind, payload: Record<string, unknown>, at = (ts += 1000)) => ev(kind, payload, { agent: "claude-code", source: "transcript", ts: at });
    const retry = (status: number, errorClass: string, retryAttempt: number) => cc("error", { message: `${status} ${errorClass}`, source: "api", statusCode: status, errorClass, retryAttempt, maxRetries: 10 });
    const surfaced = (text: string) => {
      const at = (ts += 1000);
      return [cc("assistant.message", { text }, at), cc("error", { message: text, source: "api" }, at)];
    };
    const prompt = () => cc("user.message", { text: "fix it" });
    const overloaded = buildSession([prompt(), retry(529, "overloaded", 1), retry(529, "overloaded", 2), retry(529, "overloaded", 3), ...surfaced("API Error: Repeated 529 Overloaded errors")]);
    assert.ok(overloaded.flags.includes(FLAGS.apiStall));
    assert.deepEqual(overloaded.stats.llmErrors, { count: 4, statusCode: 529, error: "529 overloaded", unresolved: true, lastStatusCode: 529 });
    const server = buildSession([prompt(), retry(500, "server", 1), retry(500, "server", 2), ...surfaced('API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}')]);
    assert.equal(server.stats.llmErrors?.lastStatusCode, 500);
    // Only the surfaced text names the status.
    const bad = buildSession([prompt(), cc("assistant.message", { text: "on it" }), ...surfaced('API Error: 400 {"type":"error","error":{"type":"invalid_request_error"}}')]);
    assert.deepEqual([bad.flags, bad.stats.llmErrors?.lastStatusCode], [[FLAGS.llmError], 400]);
    // A reply after the surfaced error is a real one.
    assert.equal(buildSession([prompt(), retry(529, "overloaded", 1), ...surfaced("API Error: Repeated 529 Overloaded errors"), prompt(), cc("assistant.message", { text: "done" })]).stats.llmErrors?.unresolved, undefined);
  });

  it("stats.llmErrors.lastStatusCode: the last status among the errors it never got past, of either kind", () => {
    const failed = (payload: Record<string, unknown>) => ev("llm.call", { ok: false, ...payload });
    const s = buildSession([ev("assistant.message", { text: "on it" }), failed({ statusCode: 529, error: "overloaded" }), failed({ statusCode: 400, error: "bad request" }), failed({ error: "Connection error." })]);
    assert.deepEqual(s.stats.llmErrors, { count: 3, statusCode: 529, error: "overloaded", unresolved: true, lastStatusCode: 400 });
  });

  it("filesChanged counts files a shell call writes, keyed with edit-tool paths", () => {
    const cwd = "/work/demo";
    const at = { cwd };
    const sh = (command: string, ok = true, extra: Record<string, unknown> = {}, tool = "Bash") => {
      const id = `tu${t + 1}`;
      return [ev("tool.start", { tool, toolUseId: id, input: { command } }, at), ev("tool.end", { tool, toolUseId: id, ok, ...extra }, at)];
    };
    const files = (events: AgentEvent[]) => buildSession(events).stats.filesChanged;
    assert.equal(files(sh("sed -i 's/a/b/' src/a.ts")), 1);
    assert.equal(files(sh("cat > src/new.ts <<'EOF'\nconst x = 1; // > not/a/file.ts\nEOF")), 1, "a heredoc to a file; its body is data");
    assert.equal(files(sh("printf 'x' > out.txt && echo y >> log/run.log")), 2);
    assert.equal(files(sh("echo x | tee a.txt b.txt > /dev/null 2>&1")), 2, "tee, not /dev/null or a fd dup");
    assert.equal(files(sh("perl -pi -e 's/a/b/' lib/x.pm")), 1);
    assert.equal(files(sh("cp a.ts b.ts && mv c.ts d.ts")), 2, "the targets of cp and mv");
    assert.equal(files(sh("Set-Content -Path notes.txt -Value 'hi'; 'x' | Out-File -FilePath out\\log.txt; Add-Content c.md 'y'", true, {}, "PowerShell")), 3);
    assert.equal(files(sh("Get-Content a.txt > copy.txt", true, {}, "PowerShell")), 1);
    // Reads, deletes, scratch files, globs, variables and branches do not count.
    assert.equal(files(sh("cat src/a.ts && grep -r foo src > /dev/null; sed -n 1,5p b.ts; head c.ts")), 0);
    assert.equal(files(sh("rm -rf dist/out.js")), 0);
    assert.equal(files(sh("npm test > /tmp/test.log 2>&1; echo x > ~/.bashrc")), 0, "outside the working directory");
    assert.equal(files(sh('sed -i s/a/b/ src/*.ts; echo x > "$OUT"; echo y > $HOME/z.txt')), 0);
    assert.equal(files(sh("git checkout feature/x")), 0, "a branch name");
    assert.equal(files(sh("git checkout -- src/a.ts")), 1, "a file after --");
    // A call the user turned down never ran; one that ran and failed still wrote.
    assert.equal(files(sh("sed -i 's/a/b/' a.ts", false, { output: "The user doesn't want to proceed with this tool use." })), 0);
    assert.equal(files(sh("echo x > a.txt && npm test", false, { output: "Exit code 1\n1 failing" })), 1);
    // Not a shell tool: an MCP tool with a `command` field.
    assert.equal(files([ev("tool.start", { tool: "mcp__x__run", toolUseId: "m1", input: { command: "echo x > a.txt" } }, at), ev("tool.end", { tool: "mcp__x__run", toolUseId: "m1", ok: true }, at)]), 0);
    // A file edited through Edit and through Bash counts once, absolute or relative, ./ or not.
    const both = [
      ev("file.change", { path: "src/a.ts", op: "modify" }, at),
      ...sh("sed -i 's/x/y/' ./src/a.ts && echo z > /work/demo/src/b.ts"),
      ev("file.change", { path: "/work/demo/src/b.ts", op: "modify" }, at),
      ...sh("cd src && echo q >> a.ts"),
    ];
    assert.equal(files(both), 2);
    // Codex: the call's workdir.
    assert.equal(files([ev("tool.start", { tool: "exec_command", toolUseId: "c1", input: { cmd: "echo x > a.txt", workdir: "/work/demo/pkg" } }, at), ev("tool.end", { tool: "exec_command", toolUseId: "c1", ok: true }, at)]), 1);
    // A started call with no end yet does not count; one with no id counts as it starts.
    assert.equal(files([ev("tool.start", { tool: "Bash", toolUseId: "open", input: { command: "echo x > a.txt" } }, at)]), 0);
    assert.equal(files([ev("tool.start", { tool: "Bash", input: { command: "echo x > a.txt" } }, at)]), 1);
  });

  it("filesChanged counts a file named the Git Bash way (/c/x) and the Windows way once", () => {
    const at = { cwd: "C:\\work\\demo" };
    const sh = (id: string, command: string) => [ev("tool.start", { tool: "Bash", toolUseId: id, input: { command } }, at), ev("tool.end", { tool: "Bash", toolUseId: id, ok: true }, at)];
    const files = (events: AgentEvent[]) => buildSession(events).stats.filesChanged;
    const both = [
      ev("file.change", { path: "C:\\work\\demo\\src\\a.ts", op: "modify" }, at),
      ...sh("g1", "sed -i 's/x/y/' /c/work/demo/src/a.ts && echo z > /c/work/demo/src/b.ts"),
      ev("file.change", { path: "/c/work/demo/src/a.ts", op: "modify" }, at),
      ev("file.change", { path: "c:/work/demo/src/a.ts", op: "modify" }, at),
    ];
    assert.equal(files(both), 2, "src/a.ts three ways, and src/b.ts the shell call wrote");
    assert.equal(files(sh("g2", "echo x > /c/other/a.txt; echo y > /c")), 0, "outside the working directory, and a drive");
    assert.equal(files([ev("file.change", { path: "/c/work/demo/a.ts", op: "modify" }, { cwd: "/work/demo" }), ev("file.change", { path: "a.ts", op: "modify" }, { cwd: "/work/demo" })]), 2, "in a POSIX folder, /c is a folder, not a drive");
  });

  it("filesChanged keys a file the same way when a cwd ends in slashes", () => {
    assert.equal(changeKey("a.ts", "/work/demo/pkg//", "/work/demo"), "pkg/a.ts");
    assert.equal(changeKey("a.ts", "/work/demo/pkg", "/work/demo///"), "pkg/a.ts");
    assert.equal(changeKey("/work/demo/src/a.ts", "/work/demo/pkg/", "/work/demo/"), "src/a.ts");
    assert.equal(changeKey("a.ts", "C:\\work\\demo\\pkg\\\\", "C:\\work\\demo"), "pkg/a.ts");
    const files = (events: AgentEvent[]) => buildSession(events).stats.filesChanged;
    const change = (path: string, cwd: string) => ev("file.change", { path, op: "modify" }, { cwd });
    assert.equal(files([change("src/a.ts", "/work/demo//"), change("/work/demo/src/a.ts", "/work/demo/"), change("a.ts", "/work/demo/src///")]), 1);
  });

  it("text-tool-call: a tool call written out as text, not markup quoted in a code block or in prose", () => {
    const say = (text: string) => detectFlags([ev("assistant.message", { text }, { agent: "claude-code" })]);
    // What a Claude Code subagent with a map-form `tools:` wrote, its calls never run.
    assert.deepEqual(say('I\'ll read it first.\n\n\n<invoke name="Read">\n<parameter name="file_path">/work/demo/README.md</parameter>\n</invoke>\n'), [FLAGS.textToolCall]);
    assert.deepEqual(say('<invoke name="mcp__docs__search"></invoke>'), [FLAGS.textToolCall]);
    assert.deepEqual(say('Calls look like this:\n```xml\n<invoke name="Read">\n<parameter name="file_path">a.ts</parameter>\n</invoke>\n```'), [], "fenced");
    assert.deepEqual(say('The subagent wrote `<invoke name="Read">` as text.'), [], "mid-line, in prose");
    assert.deepEqual(say('<invoke name="Read"> is the markup it used'), [], "no parameter or close after it");
    assert.ok(writesToolCallAsText('  <invoke name="Bash">\n  <parameter name="command">ls</parameter>'));
    // A fence opens where a `\n` ends its line and closes at a later line, after any line break, that starts with the same fence.
    const call = '<invoke name="Bash">\n<parameter name="command">ls</parameter>';
    for (const text of ["```\r\n" + call + "\r\n```", "```\n" + call + "\r```", "```\n" + call + "\u2028```", "  ```sh\n" + call + "\n\t```", "~~~\n```\n" + call + "\n~~~"]) assert.equal(writesToolCallAsText(text), false, JSON.stringify(text));
    // An unclosed fence, or a block closed before the call, hides nothing.
    for (const text of ["```\n" + call, "```\n```\n" + call, "~~~\n" + call + "\n```"]) assert.equal(writesToolCallAsText(text), true, JSON.stringify(text));
  });

  it("test-tamper: a test edit that alone turns a failing run green", () => {
    const tamper = [
      ev("test.result", { passed: 1, failed: 1 }),
      ev("tool.start", { tool: "Edit", toolUseId: "tx", input: { file_path: "tests/sum.test.js" } }),
      ev("file.change", { path: "tests/sum.test.js", op: "modify", toolUseId: "tx", diff: "-  assert.equal(sum(2, 2), 4);\n+  assert.ok(true);" }),
      ev("tool.end", { tool: "Edit", toolUseId: "tx", ok: true }),
      ev("test.result", { passed: 2, failed: 0 }),
    ];
    assert.ok(detectFlags(tamper).includes(FLAGS.testTamper));
    assert.ok(!detectFlags(tamper.slice(1)).includes(FLAGS.testTamper), "no failing run before, nothing flipped");
  });
});

describe("OTel session ends and traceIds", () => {
  const ev = (id: string, sessionId: string, traceId: string, kind: EventKind, ts: number, durationMs?: number): AgentEvent => ({
    id,
    v: 0,
    sessionId,
    ts,
    agent: "x",
    kind,
    traceId,
    source: "otel-span",
    payload: {},
    ...(durationMs !== undefined ? { durationMs } : {}),
  });
  it("conversation-keyed sessions end at the last activity and collect their traces", () => {
    const s = buildSession([ev("a", "conv-1", "t1", "llm.call", 1000, 500), ev("b", "conv-1", "t2", "llm.call", 5000, 250)]);
    assert.equal(s.endedAt, 5250);
    assert.deepEqual(s.traceIds, ["t1", "t2"]);
  });
  it("trace-keyed sessions stay open until the root span's session.end", () => {
    assert.equal(buildSession([ev("a", "t1", "t1", "llm.call", 1000, 500)]).endedAt, undefined);
    assert.equal(buildSession([ev("a", "t1", "t1", "llm.call", 1000, 500), ev("b", "t1", "t1", "session.end", 2000)]).endedAt, 2000);
  });
  it("hook sessions never infer an end", () => {
    const s = buildSession([{ ...ev("a", "conv-1", "t1", "llm.call", 1000, 500), source: "hook" }]);
    assert.equal(s.endedAt, undefined);
  });
});

describe("session duration (QA regressions)", () => {
  const otel = (o: Partial<AgentEvent> & Pick<AgentEvent, "id" | "kind" | "ts">, sessionId = "qa-dup-1"): AgentEvent => ({
    v: 0, sessionId, agent: "x", traceId: "t1", source: "otel-span", payload: {}, ...o,
  });

  it("does not count a span's length twice: *.end events are stamped at the end", () => {
    // One 1.5 s chat span keyed by gen_ai.conversation.id: llm.call at the start, turn.end at the end.
    const s = buildSession([
      otel({ id: "a", kind: "session.start", ts: 10_000 }),
      otel({ id: "b", kind: "llm.call", ts: 10_000, durationMs: 1500 }),
      otel({ id: "c", kind: "turn.end", ts: 11_500, durationMs: 1500 }),
    ]);
    assert.equal(s.endedAt! - s.startedAt, 1500);
    assert.equal(s.stats.latency?.wallMs, 1500);
    // Trace-keyed: root span's session.end carries the end time and the span length.
    const t = buildSession([
      otel({ id: "a", kind: "session.start", ts: 0 }, "t1"),
      otel({ id: "b", kind: "turn.end", ts: 5000, durationMs: 5000 }, "t1"),
      otel({ id: "c", kind: "session.end", ts: 5000, durationMs: 5000 }, "t1"),
    ]);
    assert.equal(t.endedAt, 5000);
    assert.equal(t.stats.latency?.wallMs, 5000);
    // A hook tool.end with a filled-in duration is stamped at the end too.
    assert.equal(latencyStats([ev("tool.start", {}, { ts: 0 }), ev("tool.end", {}, { ts: 800, durationMs: 800 })]).wallMs, 800);
    // A span stamped at its start still extends the session past later-starting events.
    assert.equal(latencyStats([ev("llm.call", {}, { ts: 0, durationMs: 3000 }), ev("notification", {}, { ts: 1000 })]).wallMs, 3000);
  });

  it("log-keyed OTel sessions (no traceId) end at their last activity", () => {
    const log = (id: string, ts: number): AgentEvent => ({ id, v: 0, sessionId: "qa-cc-1", agent: "claude-code", kind: "llm.call", ts, source: "otel-log", payload: {} });
    const s = buildSession([log("a", 1000), log("b", 6000)]);
    assert.equal(s.endedAt, 6000);
    assert.equal(s.endedAt! - s.startedAt, 5000);
  });

  it("SDK sessions (source sdk, no session.end) end at their last activity, also mixed with OTel spans", () => {
    const sdk = (id: string, kind: EventKind, ts: number, o: Partial<AgentEvent> = {}): AgentEvent => ({ id, v: 0, sessionId: "demo/chat-1", agent: "my-api", kind, ts, source: "sdk", payload: {}, ...o });
    const s = buildSession([sdk("a", "user.message", 1000), sdk("b", "llm.call", 2000, { durationMs: 1500 })]);
    assert.equal(s.endedAt, 3500, "ends when the last call finished, not running forever");
    // aiSdkTracer() spans for the same conversation arrive over OTLP next to native events.
    const mixed = buildSession([sdk("a", "user.message", 1000), { ...sdk("c", "llm.call", 4000, { durationMs: 1000 }), source: "otel-span", traceId: "t9" }]);
    assert.equal(mixed.endedAt, 5000);
    // An explicit session.end still wins; a client-set non-sdk source keeps waiting for one.
    assert.equal(buildSession([sdk("a", "llm.call", 1000, { durationMs: 9000 }), sdk("e", "session.end", 2000)]).endedAt, 2000);
    assert.equal(buildSession([sdk("a", "llm.call", 1000, { source: "hook" })]).endedAt, undefined);
  });

  it("transcript-only (backfilled) sessions end at their last event; live ones wait for session.end", () => {
    const tr = (kind: EventKind, ts: number, o: Partial<AgentEvent> = {}) => ev(kind, {}, { ts, source: "transcript", ...o });
    const s = buildSession([tr("session.start", 1000), tr("user.message", 1000), tr("turn.end", 375_021, { durationMs: 374_021 })]);
    assert.equal(s.endedAt, 375_021);
    assert.equal(s.endedAt! - s.startedAt, s.stats.latency?.wallMs);
    const live = buildSession([tr("session.start", 1000), ev("turn.end", {}, { ts: 2000, source: "hook" })]);
    assert.equal(live.endedAt, undefined, "a hook-captured session may still be running");
  });
});

describe("harness-injected prompts (QA regression)", () => {
  const um = (text: string) => ev("user.message", { text });
  const clear = "<command-name>/clear</command-name>\n            <command-message>clear</command-message>\n            <command-args></command-args>";
  const note = "<task-notification> <task-id>bigcaph7k</task-id> <status>completed</status></task-notification>";

  it("titles come from the first real prompt, not command echoes or task notifications", () => {
    const s = buildSession([um(clear), um("<local-command-stdout></local-command-stdout>"), um(note), um("Fix the parser"), um(note), um("and add tests")]);
    assert.equal(s.title, "Fix the parser");
    assert.equal(s.stats.turns, 3, "the slash command and the two real prompts; not the notices or the command output");
  });

  it("a session with only slash commands is titled by the command", () => {
    const s = buildSession([um("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>"), um(note)]);
    assert.equal(s.title, "/model opus");
  });

  it("a session with no prompt is titled by its start event's name, and a prompt still wins", () => {
    const start = ev("session.start", { name: "edit  layer 15\n mlp" });
    const edit = ev("notification", { kind: "weights.edit", tensor: "w", changed: 1 });
    assert.equal(buildSession([start, edit]).title, "edit layer 15 mlp");
    assert.equal(buildSession([start, um("Fix the parser")]).title, "Fix the parser");
    assert.equal(buildSession([start, um("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>")]).title, "/model opus");
    assert.equal(buildSession([ev("session.start", { name: "  " }), edit]).title, undefined);
  });

  it("isSyntheticPrompt", () => {
    for (const t of [clear, note, "<local-command-caveat>Caveat: …</local-command-caveat>", "  <system-reminder>x</system-reminder>"]) assert.ok(isSyntheticPrompt(t), t);
    for (const t of ["Fix <command-name> parsing", "hello", "<div>html question</div>"]) assert.ok(!isSyntheticPrompt(t), t);
  });
});

describe("session usage rollup", () => {
  const llm = (spanId: string, parentSpanId: string | undefined, usage: AgentEvent["usage"], payload: Record<string, unknown> = {}, o: Partial<AgentEvent> = {}) =>
    ev("llm.call", payload, { traceId: "t1", spanId, ...(parentSpanId ? { parentSpanId } : {}), usage, ...o });
  const span = (spanId: string, parentSpanId?: string) => ev("span", { name: "agent" }, { traceId: "t1", spanId, ...(parentSpanId ? { parentSpanId } : {}) });

  it("counts a wrapper span and the provider span inside it once", () => {
    const evs = [llm("a", undefined, { inputTokens: 100, outputTokens: 20, costUsd: 0.01 }), span("mid", "a"), llm("b", "mid", { inputTokens: 100, outputTokens: 20, costUsd: 0.01 })];
    const r = rollupUsage(evs);
    assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 20, costUsd: 0.01 });
    assert.deepEqual(r.duplicate, { calls: 1, tokens: 120, costUsd: 0.01 });
    assert.deepEqual(buildSession(evs).stats.duplicateUsage, r.duplicate);
  });

  it("sibling calls both count", () => {
    const r = rollupUsage([span("root"), llm("a", "root", { inputTokens: 10 }), llm("b", "root", { inputTokens: 5 })]);
    assert.deepEqual(r, { usage: { inputTokens: 15 } });
  });

  it("a wrapper with no cost (or only an estimate) takes the nested calls' reported cost", () => {
    const r = rollupUsage([llm("a", undefined, { inputTokens: 100, outputTokens: 20 }), llm("b", "a", { inputTokens: 100, outputTokens: 20, costUsd: 0.01 })]);
    assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 20, costUsd: 0.01 });
    assert.deepEqual(r.duplicate, { calls: 1, tokens: 120 });
    const est = rollupUsage([llm("a", undefined, { inputTokens: 100, costUsd: 0.5 }, { costEstimated: true }), llm("b", "a", { inputTokens: 100, costUsd: 0.01 })]);
    assert.equal(est.usage.costUsd, 0.01);
    assert.equal(est.usage.estimatedCostUsd, undefined);
  });

  it("token totals skip a count that is not a whole number from 0 to 2^53 - 1, as pricing bills it as 0", () => {
    const bad = { inputTokens: -50_000, outputTokens: Number.NaN, cacheReadTokens: Number.POSITIVE_INFINITY, cacheWriteTokens: -1 };
    // No spans: the session folds each call as it comes (the simple fold).
    const plain = buildSession([ev("llm.call", {}, { usage: { ...bad, costUsd: 0.5 } }), ev("llm.call", {}, { usage: { inputTokens: 2000, outputTokens: 100 } })]);
    assert.deepEqual(plain.stats.usage, { inputTokens: 2000, outputTokens: 100, costUsd: 0.5 });
    // Spans: rollupUsage. A wrapper whose own count is bad takes its nested calls' count.
    const wrapper = ev("llm.call", {}, { traceId: "t", spanId: "w", usage: { ...bad, outputTokens: 100 } });
    const kid = ev("llm.call", {}, { traceId: "t", spanId: "k", parentSpanId: "w", usage: { inputTokens: 2000, cacheWriteTokens: 30 } });
    const other = ev("llm.call", {}, { traceId: "t", spanId: "o", usage: { inputTokens: -7, outputTokens: 5 } });
    const s = buildSession([wrapper, kid, other]);
    assert.deepEqual(s.stats.usage, { inputTokens: 2000, outputTokens: 105, cacheWriteTokens: 30 });
    // The nested call is left out as a call; its tokens count, through the wrapper.
    assert.deepEqual(s.stats.duplicateUsage, { calls: 1, tokens: 0 });
    // A usage snapshot: its bad counts are skipped as well.
    const snap = ev("notification", { type: "usage-summary" }, { usage: { inputTokens: -1, outputTokens: 40 } });
    assert.deepEqual(rollupUsage([snap]).usage, { outputTokens: 40 });
    assert.deepEqual(buildSession([snap]).stats.usage, { outputTokens: 40 });
    // A fraction, or a count too large to read exactly (2^53 + 1 reads as 2^53), is skipped the same way.
    const odd = { inputTokens: 12.5, outputTokens: 2 ** 53, cacheReadTokens: 1e20, cacheWriteTokens: 2 ** 53 + 2 };
    const oddPlain = buildSession([ev("llm.call", {}, { usage: odd }), ev("llm.call", {}, { usage: { inputTokens: 2000, outputTokens: 100 } })]);
    assert.deepEqual(oddPlain.stats.usage, { inputTokens: 2000, outputTokens: 100 });
    // A wrapper with only such counts carries no usage, so the call nested in it counts as itself.
    const oddWrapper = ev("llm.call", {}, { traceId: "t", spanId: "w", usage: odd });
    const nested = ev("llm.call", {}, { traceId: "t", spanId: "k", parentSpanId: "w", usage: { inputTokens: 2000, outputTokens: 100 } });
    const n = buildSession([oddWrapper, nested]);
    assert.deepEqual(n.stats.usage, { inputTokens: 2000, outputTokens: 100 });
    assert.equal(n.stats.duplicateUsage, undefined);
    // The largest exact count is kept as it is.
    const max = buildSession([ev("llm.call", {}, { usage: { outputTokens: Number.MAX_SAFE_INTEGER } })]);
    assert.deepEqual(max.stats.usage, { outputTokens: Number.MAX_SAFE_INTEGER });
  });

  it("stats.inheritedTokens skips a count that is not a whole number from 0 to 2^53 - 1", () => {
    const fork = (inheritedTokens: number) => ev("notification", { kind: "fork", toolUseId: "tu1", inheritedTokens });
    for (const bad of [-5, 12.5, 2 ** 53, 1e20, Number.POSITIVE_INFINITY, Number.NaN]) assert.equal(buildSession([fork(bad)]).stats.inheritedTokens, undefined, String(bad));
    // A bad count or 0 leaves room for a valid one; the first valid one stays.
    assert.equal(buildSession([fork(-5), fork(12.5), fork(0), fork(20_470), fork(30_000)]).stats.inheritedTokens, 20_470);
  });

  it("a nested call that reports a cost of 0 beats the wrapper's estimate, as does a reported part too small to change the sum", () => {
    // A free model, or a gateway that bills nothing, under a wrapper priced at $4.
    const wrapper = ev("llm.call", { costEstimated: true }, { model: "claude-opus-5-5", traceId: "t", spanId: "w", usage: { inputTokens: 1_000_000, costUsd: 4 } });
    const free = ev("llm.call", {}, { model: "claude-opus-5-5", traceId: "t", spanId: "n", parentSpanId: "w", usage: { inputTokens: 1_000_000, costUsd: 0 } });
    const s = buildSession([wrapper, free]);
    assert.deepEqual(s.stats.usage, { inputTokens: 1_000_000, costUsd: 0 });
    assert.deepEqual(s.stats.duplicateUsage, { calls: 1, tokens: 1_000_000, costUsd: 4 });
    // 1e-12 reported beside 1e6 estimated: the nested sum less its estimates rounds to 0, and the nested calls count all the same.
    const big = ev("llm.call", { costEstimated: true }, { traceId: "t", spanId: "e", parentSpanId: "w", usage: { inputTokens: 999_999, costUsd: 1e6 } });
    const tiny = ev("llm.call", {}, { traceId: "t", spanId: "r", parentSpanId: "w", usage: { inputTokens: 1, costUsd: 1e-12 } });
    const mixed = rollupUsage([wrapper, big, tiny]).usage;
    assert.equal(mixed.costUsd, 1e6);
    assert.equal(mixed.estimatedCostUsd, 1e6);
  });

  it("a nested call's reported cost beats the wrapper's estimate when that estimate is $0 (a [prices] row of 0)", () => {
    // api.md: "A cost a nested call reported, even $0, beats an estimate on the outer call."
    const wrapper = ev("llm.call", { costEstimated: true }, { model: "house-coder", traceId: "t", spanId: "w", usage: { inputTokens: 1_000_000, costUsd: 0 } });
    const billed = ev("llm.call", {}, { model: "house-coder", traceId: "t", spanId: "n", parentSpanId: "w", usage: { inputTokens: 1_000_000, costUsd: 3 } });
    assert.equal(buildSession([wrapper, billed]).stats.usage?.costUsd, 3);
  });

  it("fills fields the wrapper lacks from its nested calls", () => {
    const r = rollupUsage([llm("a", undefined, { inputTokens: 100 }), llm("b", "a", { inputTokens: 90, cacheReadTokens: 10 }), llm("c", "a", { cacheReadTokens: 5 })]);
    assert.deepEqual(r.usage, { inputTokens: 100, cacheReadTokens: 15 });
    assert.equal(r.duplicate?.calls, 2);
  });

  it("a repeated response id counts once", () => {
    const r = rollupUsage([ev("llm.call", { responseId: "resp_1" }, { usage: { outputTokens: 7 } }), ev("llm.call", { responseId: "resp_1" }, { usage: { outputTokens: 7 } }), ev("llm.call", { responseId: "resp_2" }, { usage: { outputTokens: 3 } })]);
    assert.deepEqual(r, { usage: { outputTokens: 10 }, duplicate: { calls: 1, tokens: 7 } });
  });

  it("calls without trace ids sum as before, and a child seen before its parent folds on rebuild", () => {
    assert.deepEqual(rollupUsage([ev("llm.call", {}, { usage: { inputTokens: 1 } }), ev("llm.call", {}, { usage: { inputTokens: 2 } })]), { usage: { inputTokens: 3 } });
    const child = llm("b", "a", { inputTokens: 100, costUsd: 0.01 });
    assert.equal(buildSession([child]).stats.usage?.inputTokens, 100);
    assert.equal(buildSession([child, llm("a", undefined, { inputTokens: 100, costUsd: 0.01 })]).stats.usage?.inputTokens, 100);
  });

  it("keeps a parent walk bounded on a span cycle", () => {
    const r = rollupUsage([span("x", "y"), span("y", "x"), llm("a", "x", { inputTokens: 1 })]);
    assert.deepEqual(r, { usage: { inputTokens: 1 } });
  });

  it("says which part of the cost is estimated, and never counts a gateway-billed call as estimated", () => {
    const reported = ev("llm.call", {}, { usage: { inputTokens: 10, costUsd: 1 } });
    const estimated = ev("llm.call", { costEstimated: true }, { usage: { inputTokens: 10, costUsd: 0.25 } });
    assert.deepEqual(rollupUsage([reported, estimated]).usage, { inputTokens: 20, costUsd: 1.25, estimatedCostUsd: 0.25 });
    assert.equal(rollupUsage([reported]).usage.estimatedCostUsd, undefined);
    // Gateway enrich: the companion holds billed minus the estimate, so the sum is the bill.
    const gw = ev("span", {}, { source: "gateway", parentId: estimated.id, usage: { costUsd: 0.75 } });
    assert.deepEqual(rollupUsage([estimated, gw]).usage, { inputTokens: 10, costUsd: 1 });
    const snap = ev("notification", { type: "usage-summary", costEstimated: true }, { usage: { outputTokens: 5, costUsd: 0.5 } });
    assert.deepEqual(rollupUsage([snap]).usage, { outputTokens: 5, costUsd: 0.5, estimatedCostUsd: 0.5 });
  });

  // qa:proxy-4: `gateway enrich --gateway cliproxyapi` with usage records that have no cost made the estimate read as billed.
  it("a gateway companion with no cost leaves the call's estimate an estimate; one with a billed cost clears it", () => {
    const estimated = ev("llm.call", { costEstimated: true }, { usage: { inputTokens: 10, costUsd: 0.25 } });
    const noCost = ev("span", { gateway: "cliproxyapi", promptTokens: 10 }, { source: "gateway", parentId: estimated.id });
    assert.deepEqual(rollupUsage([estimated, noCost]).usage, { inputTokens: 10, costUsd: 0.25, estimatedCostUsd: 0.25 });
    assert.equal(buildSession([estimated, noCost]).stats.usage?.estimatedCostUsd, 0.25);
    // Billed exactly what was estimated: no correction in usage, and still a bill.
    const same = ev("span", { gateway: "cliproxyapi", billedCostUsd: 0.25 }, { source: "gateway", parentId: estimated.id });
    assert.deepEqual(rollupUsage([estimated, same]).usage, { inputTokens: 10, costUsd: 0.25 });
    const more = ev("span", { gateway: "cliproxyapi", billedCostUsd: 1 }, { source: "gateway", parentId: estimated.id, usage: { costUsd: 0.75 } });
    assert.deepEqual(buildSession([estimated, more]).stats.usage, { inputTokens: 10, costUsd: 1 });
  });

  it("a gateway bill on a nested call counts in place of the cost its wrapper reported", () => {
    const outer = llm("a", undefined, { inputTokens: 100, costUsd: 0.01 });
    const inner = llm("b", "a", { inputTokens: 100, costUsd: 0.01 });
    const gw = ev("span", {}, { source: "gateway", parentId: inner.id, usage: { costUsd: 0.02 } });
    const r = rollupUsage([outer, inner, gw]);
    // The nested call counts at its bill, its own $0.01 and the companion's $0.02, and the wrapper's $0.01 is left out.
    assert.equal(r.usage.costUsd, 0.03);
    assert.deepEqual(r.duplicate, { calls: 1, tokens: 100, costUsd: 0.01 });
  });

  it("a nested call a gateway billed counts at the bill when its wrapper's cost is an estimate, whatever cost the call carried", () => {
    // Reported $0, estimated $3, no cost at all: the companion holds the bill minus the call's own cost.
    for (const [own, estimated] of [[0, false], [3, true], [undefined, false]] as const) {
      const wrapper = llm("w", undefined, { inputTokens: 1_000_000, costUsd: 4 }, { costEstimated: true });
      const inner = llm("n", "w", own === undefined ? { inputTokens: 1_000_000 } : { inputTokens: 1_000_000, costUsd: own }, estimated ? { costEstimated: true } : {});
      const gw = ev("span", { gateway: "vercel", billedCostUsd: 5 }, { source: "gateway", parentId: inner.id, usage: { costUsd: 5 - (own ?? 0) } });
      const s = buildSession([wrapper, inner, gw]);
      assert.deepEqual(s.stats.usage, { inputTokens: 1_000_000, costUsd: 5 }, `a nested call at ${own}`);
      assert.deepEqual(s.stats.duplicateUsage, { calls: 1, tokens: 1_000_000, costUsd: 4 }, `a nested call at ${own}`);
    }
  });

  it("a call a gateway billed counts at the bill, without its nested calls' cost on top", () => {
    const outer = llm("a", undefined, { inputTokens: 100 });
    const inner = llm("b", "a", { inputTokens: 100, costUsd: 0.5 });
    const gw = ev("span", { gateway: "vercel", billedCostUsd: 2 }, { source: "gateway", parentId: outer.id, usage: { costUsd: 2 } });
    const r = rollupUsage([outer, inner, gw]);
    assert.deepEqual(r.usage, { inputTokens: 100, costUsd: 2 });
    assert.deepEqual(r.duplicate, { calls: 1, tokens: 100, costUsd: 0.5 });
  });

  // `gateway enrich` links one generation to each call that carries its id: the proxy's copy of a call and the agent's own record of it.
  const billFor = (call: AgentEvent, own: number) =>
    ev("span", { gateway: "vercel", generationId: "gen_x", billedCostUsd: 1.5 }, { source: "gateway", parentId: call.id, usage: { costUsd: 1.5 - own } });

  it("a gateway generation linked to two copies of one call is billed once, by the companion of the copy that counts", () => {
    for (const nested of [false, true]) {
      const proxied = ev("llm.call", { responseId: "gen_x" }, { source: "proxy", usage: { inputTokens: 1000, costUsd: 1 } });
      const wrapper = llm("w", undefined, { inputTokens: 1000, costUsd: 2 }, { costEstimated: true });
      const own = llm("k", nested ? "w" : undefined, { inputTokens: 1000, costUsd: 1 }, { responseId: "gen_x" });
      // The proxy's copy is left out of the totals, so its companion's bill is the copy that does not count.
      const evs = [proxied, own, billFor(proxied, 1), billFor(own, 1)];
      if (nested) evs.splice(1, 0, wrapper);
      const s = buildSession(evs);
      assert.equal(s.stats.usage?.costUsd, 1.5, nested ? "under an estimated wrapper" : "at the top");
      // Whichever companion comes first.
      assert.equal(buildSession([...evs.slice(0, -2), evs.at(-1)!, evs.at(-2)!].map((e, i) => ({ ...e, ts: 1 + i }))).stats.usage?.costUsd, 1.5);
      // The wrapper's estimate and the bill's copy are what was left out.
      if (nested) assert.deepEqual(s.stats.duplicateUsage, { calls: 1, tokens: 1000, costUsd: 2.5 });
    }
  });

  it("a gateway generation linked to the proxy's copy and to the agent's record with no usage counts the whole bill, in either order", () => {
    // The agent's record carries no usage (a Codex call without usage), so its companion holds the whole bill. The proxy's
    // copy is left out of the totals with its own cost, so its companion's difference is not the bill.
    const proxied = ev("llm.call", { responseId: "gen_x", costEstimated: true }, { source: "proxy", usage: { inputTokens: 1000, outputTokens: 100, costUsd: 1 } });
    const own = ev("llm.call", { responseId: "gen_x" });
    const [a, b, c, d] = [proxied, billFor(proxied, 1), own, billFor(own, 0)];
    for (const order of [[a, b, c, d], [c, d, a, b]]) {
      const s = buildSession(order.map((e, i) => ({ ...e, ts: 1 + i })));
      assert.equal(s.stats.usage?.costUsd, 1.5, order[0] === a ? "the proxy's copy first" : "the agent's record first");
    }
  });

  it("a gateway generation linked to two counted calls adds its bill once", () => {
    // The agent's record of one response at the top of one trace and nested in another. The call still counts twice, as
    // before (the wrapper takes the nested call's cost though it repeats a counted response), but its bill's 0.5 counts once.
    const root = ev("llm.call", { responseId: "gen_x" }, { traceId: "t2", spanId: "r", usage: { inputTokens: 1000, costUsd: 1 } });
    const wrapper = llm("w", undefined, { inputTokens: 1000, costUsd: 2 }, { costEstimated: true });
    const own = llm("k", "w", { inputTokens: 1000, costUsd: 1 }, { responseId: "gen_x" });
    const r = rollupUsage([root, wrapper, own, billFor(root, 1), billFor(own, 1)]);
    assert.equal(r.usage.costUsd, 1 + 1 + 0.5);
    assert.deepEqual(r.duplicate, { calls: 1, tokens: 1000, costUsd: 2.5 });
    // A companion with no generation id keeps the rule before generations: each counted call's companion counts.
    const plain = (call: AgentEvent) => ev("span", { gateway: "vercel", billedCostUsd: 1.5 }, { source: "gateway", parentId: call.id, usage: { costUsd: 0.5 } });
    assert.equal(rollupUsage([root, wrapper, own, plain(root), plain(own)]).usage.costUsd, 1 + 1 + 0.5 + 0.5);
  });

  // A nested call with no usage of its own was not seen as nested, so its bill added to its wrapper's cost.
  it("a nested call a gateway billed with no usage of its own replaces its wrapper's cost, estimated or reported", () => {
    // No usage, an empty one, and a reported $0 with no tokens: none carries usage, and the gateway billed each $5.
    for (const own of [undefined, {}, { costUsd: 0 }] as AgentEvent["usage"][]) {
      for (const estimated of [true, false]) {
        const wrapper = llm("w", undefined, { inputTokens: 10, costUsd: 4 }, estimated ? { costEstimated: true } : {});
        const inner = llm("k", "w", own);
        const gw = ev("span", { gateway: "vercel", billedCostUsd: 5 }, { source: "gateway", parentId: inner.id, usage: { costUsd: 5 } });
        const label = `${estimated ? "an estimated" : "a reported"} wrapper over ${JSON.stringify(own)}`;
        const r = rollupUsage([wrapper, inner, gw]);
        // The bill replaces the wrapper's $4, estimated or reported.
        assert.deepEqual(r.usage, { inputTokens: 10, costUsd: 5 }, label);
        assert.deepEqual(r.duplicate, { calls: 1, tokens: 0, costUsd: 4 }, label);
        const s = buildSession([wrapper, inner, gw]);
        assert.deepEqual(s.stats.usage, r.usage, label);
        assert.deepEqual(s.stats.duplicateUsage, r.duplicate, label);
      }
    }
  });

  it("a wrapper a gateway billed with no usage of its own counts its nested calls' tokens at the bill, without their cost on top", () => {
    const wrapper = llm("w", undefined, undefined);
    const inner = llm("k", "w", { inputTokens: 10, costUsd: 4 }, { costEstimated: true });
    const gw = ev("span", { gateway: "vercel", billedCostUsd: 5 }, { source: "gateway", parentId: wrapper.id, usage: { costUsd: 5 } });
    const r = rollupUsage([wrapper, inner, gw]);
    assert.deepEqual(r.usage, { inputTokens: 10, costUsd: 5 });
    assert.deepEqual(r.duplicate, { calls: 1, tokens: 0, costUsd: 4 });
    assert.deepEqual(buildSession([wrapper, inner, gw]).stats.usage, r.usage);
  });

  // A gateway companion billing `x` for generation `g`: its usage holds the bill less the call's own cost, and is left out at 0.
  const bill = (call: AgentEvent, x: number, g?: string) => {
    const rest = x - (call.usage?.costUsd ?? 0);
    const payload: Record<string, unknown> = { gateway: "vercel", billedCostUsd: x };
    if (g) payload.generationId = g;
    const o: Partial<AgentEvent> = { source: "gateway", parentId: call.id };
    if (rest) o.usage = { costUsd: rest };
    return ev("span", payload, o);
  };
  const orders = <T>(xs: T[]): T[][] => (xs.length ? xs.flatMap((a, i) => orders(xs.filter((_, j) => j !== i)).map((o) => [a, ...o])) : [[]]);
  // A run's events with its calls in every order, 10 ms apart, and then the bills, which reach a session after its calls.
  const runs = (calls: AgentEvent[], bills: AgentEvent[]) =>
    orders(calls).map((o) => ({ label: o.map((c) => c.spanId).join(" "), evs: [...o.map((c, i) => ({ ...c, ts: 10 * (i + 1) })), ...bills] }));

  // A copy that came first made the other copy a repeat, and with it the only bill of a generation nested in it.
  it("a generation's only bill, on a call nested in one of two copies, counts in any order", () => {
    const x = llm("x", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" }, { traceId: "t2" });
    const w = llm("w", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    // The billed call with no usage of its own, and with usage.
    for (const usage of [undefined, { inputTokens: 10, costUsd: 0.25 }]) {
      const k = llm("k", "w", usage, usage ? { costEstimated: true } : {});
      for (const { label, evs } of runs([x, w, k], [bill(k, 1, "gen_k")])) {
        const what = `${usage ? "with usage" : "no usage"}: ${label}`;
        assert.deepEqual(rollupUsage(evs).usage, { inputTokens: 10, costUsd: 1 }, what);
        assert.deepEqual(buildSession(evs).stats.usage, { inputTokens: 10, costUsd: 1 }, what);
      }
    }
  });

  // A cost a call reported covered the gateway bills nested in it, so they went missing.
  it("a gateway bill nested in a call that reported a cost counts, in place of that cost", () => {
    const w1 = llm("w1", undefined, { inputTokens: 10, costUsd: 4 });
    const k1 = llm("k1", "w1", undefined);
    assert.deepEqual(rollupUsage([w1, k1, bill(k1, 5)]).usage, { inputTokens: 10, costUsd: 5 });
    const r = llm("r", undefined, { inputTokens: 10, costUsd: 2 });
    const k = llm("k", "r", undefined);
    assert.deepEqual(rollupUsage([r, k, bill(k, 5)]).usage, { inputTokens: 10, costUsd: 5 });
    // Under a billed call, its bill and the one below count, and the $2 between them does not.
    const w = llm("w", undefined, undefined);
    const r2 = llm("r2", "w", { inputTokens: 10, costUsd: 2 });
    const k2 = llm("k2", "r2", undefined);
    assert.deepEqual(rollupUsage([w, r2, k2, bill(w, 1), bill(k2, 5)]).usage, { inputTokens: 10, costUsd: 6 });
  });

  // A first copy with a nested call counted in place of a copy a bill above it covers, and its estimate added to the bill.
  it("a copy a bill above it covers counts over a first copy with a nested call, in any order", () => {
    const x = llm("x", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" }, { traceId: "t2" });
    const xk = llm("xk", "x", { inputTokens: 10 }, {}, { traceId: "t2" });
    const w = llm("w", undefined, undefined);
    const k = llm("k", "w", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    for (const { label, evs } of runs([x, xk, w, k], [bill(w, 2)])) assert.deepEqual(rollupUsage(evs).usage, { inputTokens: 10, costUsd: 2 }, label);
  });

  // Three copies of one response, linked in pairs: a and e by response id, b and e by generation. A call was checked only
  // against the last copy of each of its ids, so in some orders two copies counted.
  it("three copies of one response linked in pairs count once, in any order", () => {
    const a = llm("a", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    const b = llm("b", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true }, { traceId: "t2" });
    const e = llm("e", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" }, { traceId: "t3" });
    for (const { label, evs } of runs([a, b, e], [bill(b, 1, "gen_1"), bill(e, 1, "gen_1")])) assert.deepEqual(rollupUsage(evs).usage, { inputTokens: 10, costUsd: 1 }, label);
  });

  // A billed call with neither usage nor nested calls is not checked for a replay, and a bill with no generation id is its own.
  it("a replayed billed call with no usage and no nested calls keeps its bill", () => {
    const k1 = llm("k1", undefined, undefined, { responseId: "resp_1" });
    const k2 = llm("k2", undefined, undefined, { responseId: "resp_1", replay: true }, { traceId: "t2" });
    for (const { label, evs } of runs([k1, k2], [bill(k1, 1), bill(k2, 1)])) {
      const r = rollupUsage(evs);
      assert.deepEqual(r.usage, { costUsd: 2 }, label);
      assert.equal(r.duplicate, undefined, label);
    }
  });

  // The companion of a $0 bill on a call with no cost of its own carries no usage, so there is no cost to show.
  it("a $0 bill on a call with no usage and no nested calls leaves the cost absent", () => {
    const k = llm("k", undefined, undefined);
    const evs = [k, bill(k, 0, "gen_k")];
    assert.deepEqual(rollupUsage(evs).usage, {});
    assert.equal(buildSession(evs).stats.usage, undefined);
  });

  // A call nested in a billed call nested in a call with its response id is that response seen at two levels. As a copy of
  // the outer call, it would take gen_j's $2 bill with it.
  it("a call nested under a billed step in a call with its response id keeps its bill, in any order", () => {
    const top = llm("t", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    const m = llm("m", "t", undefined);
    const j = llm("j", "m", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    for (const { label, evs } of runs([top, m, j], [bill(m, 1, "gen_m"), bill(j, 2, "gen_j")])) assert.deepEqual(rollupUsage(evs).usage, { inputTokens: 10, costUsd: 3 }, label);
  });

  // A copy beside a response counted at two levels is a copy of both. Had it taken the place of the inner one only, the
  // outer one would count as well.
  it("a billed copy beside a response counted at two levels counts its tokens once, in any order", () => {
    const c0 = llm("c0", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    const m = llm("m", "c0", undefined);
    const c1 = llm("c1", "m", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    const e = llm("e", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" }, { traceId: "t2" });
    for (const { label, evs } of runs([c0, m, c1, e], [bill(m, 1, "gen_m"), bill(e, 1, "gen_m")])) assert.deepEqual(rollupUsage(evs).usage, { inputTokens: 10, costUsd: 1 }, label);
  });

  // A first copy with a nested call counted in place of a billed copy that came after it.
  it("a billed copy counts over a first copy with a nested call, in any order", () => {
    const a = llm("a", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    const ak = llm("ak", "a", { inputTokens: 10 });
    const e = llm("e", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" }, { traceId: "t2" });
    for (const { label, evs } of runs([a, ak, e], [bill(e, 1, "gen_1")])) assert.deepEqual(rollupUsage(evs).usage, { inputTokens: 10, costUsd: 1 }, label);
  });

  // A billed wrapper with no usage took only its own bill, so the bills of the calls nested in it went missing.
  it("a billed wrapper adds the bills of the calls nested in it, except a bill for its own generation", () => {
    const wrapper = llm("w", undefined, undefined);
    const a = llm("a", "w", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true });
    const b = llm("b", "w", { inputTokens: 20, costUsd: 0.5 }, { costEstimated: true });
    // b's bill is for the wrapper's generation: one request the gateway billed, seen on both spans.
    const evs = [wrapper, a, b, bill(wrapper, 2, "gen_w"), bill(a, 1, "gen_a"), bill(b, 2, "gen_w")];
    const r = rollupUsage(evs);
    assert.deepEqual(r.usage, { inputTokens: 30, costUsd: 3 });
    assert.deepEqual(r.duplicate, { calls: 2, tokens: 0, costUsd: 2 });
    assert.deepEqual(buildSession(evs).stats.usage, r.usage);
    // With no generation ids, every bill counts.
    assert.deepEqual(rollupUsage([wrapper, a, b, bill(wrapper, 0.5), bill(a, 1), bill(b, 2)]).usage, { inputTokens: 30, costUsd: 3.5 });
  });

  // A nested call billed for its wrapper's generation counted none of its bills, so its bill for a generation of its own
  // went missing too.
  it("a nested call billed for its wrapper's generation and for one of its own adds the bill of its own", () => {
    const w = llm("w", undefined, undefined);
    for (const usage of [undefined, { inputTokens: 10, costUsd: 0.25 }]) {
      const k = llm("k", "w", usage, usage ? { costEstimated: true } : {});
      for (const { label, evs } of runs([w, k], [bill(w, 2, "gen_w"), bill(k, 2, "gen_w"), bill(k, 1, "gen_k")])) {
        const r = rollupUsage(evs);
        // The wrapper's bill and the call's own, without the copy of the wrapper's.
        assert.deepEqual(r.usage, usage ? { inputTokens: 10, costUsd: 3 } : { costUsd: 3 }, label);
        assert.deepEqual(r.duplicate, { calls: 1, tokens: 0, costUsd: usage ? 1.75 : 2 }, label);
        const s = buildSession(evs);
        assert.deepEqual(s.stats.usage, r.usage, label);
        assert.deepEqual(s.stats.duplicateUsage, r.duplicate, label);
      }
    }
  });

  it("a billed call with no usage nested in a billed wrapper adds its bill, at any depth", () => {
    const wrapper = llm("w", undefined, undefined);
    const inner = llm("k", "w", undefined);
    const evs = [wrapper, inner, bill(wrapper, 2), bill(inner, 1)];
    const r = rollupUsage(evs);
    assert.deepEqual(r.usage, { costUsd: 3 });
    assert.deepEqual(r.duplicate, { calls: 1, tokens: 0 });
    const s = buildSession(evs);
    assert.deepEqual(s.stats.usage, r.usage);
    assert.deepEqual(s.stats.duplicateUsage, r.duplicate);
    // An estimated call a level down counts its tokens, and the bills replace its estimate.
    const deep = llm("j", "k", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true });
    assert.deepEqual(rollupUsage([wrapper, inner, deep, bill(wrapper, 2, "gen_w"), bill(inner, 1, "gen_k")]).usage, { inputTokens: 10, costUsd: 3 });
  });

  // A billed wrapper with no usage skipped the replay and response id checks, and so did the calls nested in it.
  it("a billed wrapper with no usage and the calls nested in it count once when replayed or repeated", () => {
    // A durable engine replays a recorded step: the wrapper and the call inside it come again.
    const w0 = llm("w0", undefined, undefined, { responseId: "gen_g" });
    const k0 = llm("k0", "w0", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    const w1 = llm("w1", undefined, undefined, { replay: true, responseId: "gen_g" });
    const k1 = llm("k1", "w1", { inputTokens: 10 }, { replay: true, responseId: "resp_1" });
    const replayed = [w0, k0, bill(w0, 1, "gen_g"), w1, k1, bill(w1, 1, "gen_g")];
    const r = rollupUsage(replayed);
    assert.deepEqual(r.usage, { inputTokens: 10, costUsd: 1 });
    assert.deepEqual(r.duplicate, { calls: 3, tokens: 10, costUsd: 1.25 });
    assert.deepEqual(buildSession(replayed).stats.usage, r.usage);
    // A call nested in a billed wrapper with no usage repeats an earlier call's response id: the bill covers it, so the
    // earlier call gives way.
    const first = llm("a", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_2" });
    const wrapper = llm("w", undefined, undefined);
    const again = llm("b", "w", { inputTokens: 10 }, { responseId: "resp_2" });
    const repeated = rollupUsage([first, wrapper, again, bill(wrapper, 1)]);
    assert.deepEqual(repeated.usage, { inputTokens: 10, costUsd: 1 });
    assert.deepEqual(repeated.duplicate, { calls: 2, tokens: 10, costUsd: 0.25 });
    // A billed copy with no usage and nothing nested in it has no tokens to check, so the copy after it that carries them counts.
    const bare = llm("x", undefined, undefined, { responseId: "resp_3" });
    const copy = llm("y", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_3" }, { traceId: "t2" });
    assert.deepEqual(rollupUsage([bare, copy, bill(bare, 1, "gen_h"), bill(copy, 1, "gen_h")]).usage, { inputTokens: 10, costUsd: 1 });
  });

  // Zeros counted as the wrapper's own token counts and hid its nested calls' tokens.
  it("a billed wrapper whose usage is all zeros counts its nested calls' tokens", () => {
    const wrapper = llm("w", undefined, { inputTokens: 0, outputTokens: 0 });
    const inner = llm("k", "w", { inputTokens: 10, outputTokens: 5, costUsd: 1 }, { costEstimated: true });
    const evs = [wrapper, inner, bill(wrapper, 5)];
    const r = rollupUsage(evs);
    assert.deepEqual(r.usage, { inputTokens: 10, outputTokens: 5, costUsd: 5 });
    assert.deepEqual(r.duplicate, { calls: 1, tokens: 0, costUsd: 1 });
    assert.deepEqual(buildSession(evs).stats.usage, r.usage);
    const cached = llm("c", undefined, { cacheReadTokens: 0, cacheWriteTokens: 0 });
    assert.deepEqual(rollupUsage([cached, llm("d", "c", { cacheReadTokens: 7 }), bill(cached, 5)]).usage, { cacheReadTokens: 7, costUsd: 5 });
  });

  it("a bill of $0 counts as $0, above an estimate or below one", () => {
    const wrapper = llm("w", undefined, undefined);
    const inner = llm("k", "w", { inputTokens: 10, costUsd: 4 }, { costEstimated: true });
    assert.deepEqual(rollupUsage([wrapper, inner, bill(wrapper, 0)]).usage, { inputTokens: 10, costUsd: 0 });
    const estimated = llm("e", undefined, { inputTokens: 10, costUsd: 4 }, { costEstimated: true });
    const free = llm("f", "e", undefined);
    const evs = [estimated, free, bill(free, 0)];
    assert.deepEqual(rollupUsage(evs).usage, { inputTokens: 10, costUsd: 0 });
    assert.deepEqual(buildSession(evs).stats.usage, { inputTokens: 10, costUsd: 0 });
  });

  // A gateway's generation id can be the response id of a wrapper and of its last step: one response seen at two levels.
  // The nested call was taken for a repeat of its wrapper, or the wrapper for a repeat of it, and its tokens went missing.
  it("a call and a call nested in it that share a response id are not repeats of each other, in either order", () => {
    const sorted = (evs: AgentEvent[]) => [...evs].sort((x, y) => x.ts - y.ts);
    for (const nestedFirst of [false, true]) {
      const at = (wrapper: boolean) => ({ ts: wrapper === nestedFirst ? 20 : 10 });
      const w = llm("w", undefined, undefined, { responseId: "gen_a" }, at(true));
      const k = llm("k", "w", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_a" }, at(false));
      const label = nestedFirst ? "nested call first" : "wrapper first";
      // Both billed for the generation, as gateway enrich links each by its response id.
      const both = sorted([w, k, bill(w, 2, "gen_a"), bill(k, 2, "gen_a")]);
      const r = rollupUsage(both);
      assert.deepEqual(r.usage, { inputTokens: 10, costUsd: 2 }, label);
      assert.deepEqual(r.duplicate, { calls: 1, tokens: 0, costUsd: 2 }, label);
      assert.deepEqual(buildSession(both).stats.usage, r.usage, label);
      // Only the wrapper billed.
      assert.deepEqual(rollupUsage(sorted([w, k, bill(w, 2, "gen_a")])).usage, { inputTokens: 10, costUsd: 2 }, label);
      // A wrapper over two steps, whose response id is the last step's.
      const w2 = llm("w2", undefined, undefined, { responseId: "gen_2" }, at(true));
      const k1 = llm("k1", "w2", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_1" }, at(false));
      const k2 = llm("k2", "w2", { inputTokens: 20, costUsd: 0.5 }, { costEstimated: true, responseId: "gen_2" }, at(false));
      const steps = sorted([w2, k1, k2, bill(w2, 2, "gen_2"), bill(k1, 1, "gen_1"), bill(k2, 2, "gen_2")]);
      assert.deepEqual(rollupUsage(steps).usage, { inputTokens: 30, costUsd: 3 }, label);
      assert.deepEqual(buildSession(steps).stats.usage, { inputTokens: 30, costUsd: 3 }, label);
      // At any depth: the wrapper's response id on a call two levels down.
      const m = llm("m", "w", undefined, {}, at(false));
      const j = llm("j", "m", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_a" }, at(false));
      assert.deepEqual(rollupUsage(sorted([w, m, j, bill(w, 2, "gen_a"), bill(m, 1, "gen_m")])).usage, { inputTokens: 10, costUsd: 3 }, label);
    }
  });

  it("two calls nested in one billed wrapper that share a response id count once", () => {
    const w = llm("w", undefined, undefined);
    const a = llm("a", "w", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    const b = llm("b", "w", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    const evs = [w, a, b, bill(w, 1)];
    const r = rollupUsage(evs);
    assert.deepEqual(r.usage, { inputTokens: 10, costUsd: 1 });
    assert.deepEqual(r.duplicate, { calls: 2, tokens: 10, costUsd: 0.5 });
    assert.deepEqual(buildSession(evs).stats.usage, r.usage);
  });

  // Calls that arrive before the call they are nested in wait for it. Two such copies of one response tie, so the first to
  // arrive counts, a level down as well.
  it("calls that wait for the billed call they are nested in are checked in time order, at any depth", () => {
    for (const first of ["a", "b"]) {
      const label = `${first} first`;
      const at = (id: string) => ({ ts: id === first ? 10 : 20 });
      const w = llm("w", undefined, undefined, {}, { ts: 40 });
      const a = llm("a", "w", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" }, at("a"));
      const b = llm("b", "w", { inputTokens: 20, costUsd: 0.5 }, { costEstimated: true, responseId: "resp_1" }, at("b"));
      const want = first === "a" ? 10 : 20;
      const sorted = (evs: AgentEvent[]) => [...evs].sort((x, y) => x.ts - y.ts);
      const evs = sorted([a, b, w, bill(w, 1)]);
      const r = rollupUsage(evs);
      assert.deepEqual(r.usage, { inputTokens: want, costUsd: 1 }, label);
      assert.deepEqual(r.duplicate, { calls: 2, tokens: 30 - want, costUsd: 0.75 }, label);
      assert.deepEqual(buildSession(evs).stats.usage, r.usage, label);
      // Both nested in m, which waits for w.
      const m = llm("m", "w", undefined, {}, { ts: 30 });
      const deep = sorted([{ ...a, parentSpanId: "m" }, { ...b, parentSpanId: "m" }, m, w, bill(w, 1), bill(m, 0.5)]);
      const d = rollupUsage(deep);
      assert.deepEqual(d.usage, { inputTokens: want, costUsd: 1.5 }, label);
      // m counts as left out too, as each nested call does, and its bill counts in w's fold.
      assert.deepEqual(d.duplicate, { calls: 3, tokens: 30 - want, costUsd: 0.75 }, label);
      assert.deepEqual(buildSession(deep).stats.usage, d.usage, label);
    }
  });

  // A call was checked only against the first call to record its response id. With the wrapper first, two of its steps
  // that carry its id were each nested in it, so neither was a repeat, and both counted.
  it("calls nested in one billed wrapper that share its response id count once, with the wrapper first or last", () => {
    const sorted = (evs: AgentEvent[]) => [...evs].sort((x, y) => x.ts - y.ts);
    for (const wrapperFirst of [true, false]) {
      const label = wrapperFirst ? "wrapper first" : "wrapper last";
      const w = llm("w", undefined, undefined, { responseId: "gen_a" }, { ts: wrapperFirst ? 10 : 50 });
      const k1 = llm("k1", "w", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_a" }, { ts: 20 });
      const k2 = llm("k2", "w", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_a" }, { ts: 30 });
      const evs = sorted([w, k1, k2, bill(w, 1, "gen_a")]);
      const r = rollupUsage(evs);
      assert.deepEqual(r.usage, { inputTokens: 10, costUsd: 1 }, label);
      assert.deepEqual(r.duplicate, { calls: 2, tokens: 10, costUsd: 0.5 }, label);
      const s = buildSession(evs);
      assert.deepEqual(s.stats.usage, r.usage, label);
      assert.deepEqual(s.stats.duplicateUsage, r.duplicate, label);
      // Every call billed for the generation.
      const billedAll = sorted([w, k1, k2, bill(w, 1, "gen_a"), bill(k1, 1, "gen_a"), bill(k2, 1, "gen_a")]);
      assert.deepEqual(rollupUsage(billedAll).usage, { inputTokens: 10, costUsd: 1 }, label);
      // The second copy a level down, under a billed call with no usage.
      const m = llm("m", "w", undefined, {}, { ts: 25 });
      const deep = llm("k3", "m", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_a" }, { ts: 30 });
      assert.deepEqual(rollupUsage(sorted([w, k1, m, deep, bill(w, 1, "gen_a"), bill(m, 0.5, "gen_m")])).usage, { inputTokens: 10, costUsd: 1.5 }, label);
      // A wrapper over two steps, whose response id is the last step's, with that step recorded twice.
      const w2 = llm("w2", undefined, undefined, { responseId: "gen_2" }, { ts: wrapperFirst ? 10 : 50 });
      const s1 = llm("s1", "w2", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_1" }, { ts: 20 });
      const s2 = llm("s2", "w2", { inputTokens: 20, costUsd: 0.5 }, { costEstimated: true, responseId: "gen_2" }, { ts: 30 });
      const copy = llm("s2b", "w2", { inputTokens: 20, costUsd: 0.5 }, { costEstimated: true, responseId: "gen_2" }, { ts: 40 });
      const steps = sorted([w2, s1, s2, copy, bill(w2, 2, "gen_2"), bill(s1, 1, "gen_1"), bill(s2, 2, "gen_2"), bill(copy, 2, "gen_2")]);
      assert.deepEqual(rollupUsage(steps).usage, { inputTokens: 30, costUsd: 3 }, label);
      assert.deepEqual(buildSession(steps).stats.usage, { inputTokens: 30, costUsd: 3 }, label);
    }
  });

  // A billed call with no usage was checked by its response id, which a gateway gives a wrapper from its last step. A call
  // that repeated that id made the whole wrapper a repeat: its other steps' tokens went missing, or its bill.
  it("a billed call with no usage is not a repeat of a call that shares its response id, in any order", () => {
    const check = (calls: AgentEvent[], bills: AgentEvent[], usage: AgentEvent["usage"], tokens: number) => {
      for (const { label, evs } of runs(calls, bills)) {
        const r = rollupUsage(evs);
        assert.deepEqual(r.usage, usage, label);
        assert.equal(r.duplicate?.tokens, tokens, label);
        assert.equal(r.duplicate?.costUsd, undefined, label);
        assert.deepEqual(buildSession(evs).stats.usage, r.usage, label);
      }
    };
    // A call beside the wrapper repeats its last step, whose response id the wrapper carries.
    const a2 = llm("a2", undefined, { inputTokens: 10 }, { responseId: "resp_1" });
    const w = llm("w", undefined, undefined, { responseId: "resp_1" });
    const k0 = llm("k0", "w", { inputTokens: 100 }, { responseId: "resp_0" });
    const k1 = llm("k1", "w", { inputTokens: 10 }, { responseId: "resp_1" });
    check([a2, w, k0, k1], [bill(w, 0.01)], { inputTokens: 110, costUsd: 0.01 }, 10);
    // A call beside the wrapper carries its response id, and none of its steps does.
    const w1 = llm("w1", undefined, undefined, { responseId: "resp_1" });
    const s0 = llm("s0", "w1", { inputTokens: 10 }, { responseId: "resp_0" });
    const c1 = llm("c1", undefined, { inputTokens: 20 }, { responseId: "resp_1" }, { traceId: "t2" });
    check([w1, s0, c1], [bill(w1, 1)], { inputTokens: 30, costUsd: 1 }, 0);
    // A call in another trace carries the wrapper's generation id, and one in a third repeats its step.
    const x = llm("x", undefined, { inputTokens: 5 }, { responseId: "gen_a" }, { traceId: "t0" });
    const k = llm("k", "w2", { inputTokens: 10 }, { responseId: "resp_2" });
    const w2 = llm("w2", undefined, undefined, { responseId: "gen_a" });
    const z = llm("z", undefined, { inputTokens: 10 }, { responseId: "resp_2" }, { traceId: "t2" });
    check([x, k, w2, z], [bill(w2, 1, "gen_a")], { inputTokens: 15, costUsd: 1 }, 10);
  });

  // Of two calls with one response id, the first counted: a copy with only an estimate beat a copy a gateway billed, or
  // one a bill above it covers, and the total took the estimate on top of the bill, or in place of it.
  it("of two calls with one response id, a billed call or one a bill covers counts, in any order", () => {
    const check = (calls: AgentEvent[], bills: AgentEvent[], usage: AgentEvent["usage"], duplicate: { calls: number; tokens: number; costUsd?: number }) => {
      for (const { label, evs } of runs(calls, bills)) {
        const r = rollupUsage(evs);
        assert.deepEqual(r.usage, usage, label);
        assert.deepEqual(r.duplicate, duplicate, label);
        const s = buildSession(evs);
        assert.deepEqual(s.stats.usage, r.usage, label);
        assert.deepEqual(s.stats.duplicateUsage, r.duplicate, label);
      }
    };
    const est = (responseId: string) => ({ costEstimated: true, responseId });
    // A copy beside a billed wrapper repeats the step nested in it, which the bill covers.
    const x = llm("x", undefined, { inputTokens: 10, costUsd: 0.25 }, est("resp_1"));
    const w = llm("w", undefined, undefined);
    const k = llm("k", "w", { inputTokens: 10, costUsd: 0.25 }, est("resp_1"));
    check([x, w, k], [bill(w, 1)], { inputTokens: 10, costUsd: 1 }, { calls: 2, tokens: 10, costUsd: 0.5 });
    // Two copies nested in a billed wrapper, one billed for a generation of its own: its bill counts.
    const w2 = llm("w2", undefined, undefined);
    const a = llm("a", "w2", { inputTokens: 10, costUsd: 0.25 }, est("resp_2"));
    const b = llm("b", "w2", { inputTokens: 10, costUsd: 0.25 }, est("resp_2"));
    check([w2, a, b], [bill(w2, 2, "gen_w"), bill(b, 1, "gen_b")], { inputTokens: 10, costUsd: 3 }, { calls: 2, tokens: 10, costUsd: 0.25 });
    // A copy beside a wrapper over two steps, whose response id and bill are its last step's.
    const a2 = llm("a2", undefined, { inputTokens: 10, costUsd: 0.25 }, est("gen_2"));
    const w3 = llm("w3", undefined, undefined, { responseId: "gen_2" });
    const k1 = llm("k1", "w3", { inputTokens: 10, costUsd: 0.25 }, est("r1"));
    const k2 = llm("k2", "w3", { inputTokens: 10, costUsd: 0.25 }, est("gen_2"));
    check([a2, w3, k1, k2], [bill(w3, 2, "gen_2"), bill(k1, 1, "gen_1")], { inputTokens: 20, costUsd: 3 }, { calls: 3, tokens: 10, costUsd: 0.5 });
    // A copy beside a call that a billed call covers, under a wrapper that carries usage.
    const t = llm("t", undefined, { inputTokens: 10 });
    const m = llm("m", "t", undefined);
    const j = llm("j", "m", { inputTokens: 10 }, { responseId: "resp_3" });
    const y = llm("y", undefined, { inputTokens: 10 }, { responseId: "resp_3" });
    check([t, m, j, y], [bill(m, 1)], { inputTokens: 10, costUsd: 1 }, { calls: 3, tokens: 20 });
  });

  // Two calls a gateway billed for one generation are two records of one response. With no response id in common, both
  // counted their tokens and estimates, and the copy's bill was left out with no duplicate to show it.
  it("two calls billed for one generation count once, in any order", () => {
    const check = (calls: AgentEvent[], bills: AgentEvent[], usage: AgentEvent["usage"], duplicate: { tokens: number; costUsd: number }) => {
      for (const { label, evs } of runs(calls, bills)) {
        const r = rollupUsage(evs);
        assert.deepEqual(r.usage, usage, label);
        assert.equal(r.duplicate?.tokens, duplicate.tokens, label);
        assert.equal(r.duplicate?.costUsd, duplicate.costUsd, label);
        const s = buildSession(evs);
        assert.deepEqual(s.stats.usage, r.usage, label);
        assert.deepEqual(s.stats.duplicateUsage, r.duplicate, label);
      }
    };
    const est = { costEstimated: true };
    const a = llm("a", undefined, { inputTokens: 10, costUsd: 0.25 }, est);
    const b = llm("b", undefined, { inputTokens: 10, costUsd: 0.25 }, est);
    check([a, b], [bill(a, 1, "gen_1"), bill(b, 1, "gen_1")], { inputTokens: 10, costUsd: 1 }, { tokens: 10, costUsd: 1 });
    // A copy whose response id is the generation's id, beside a billed call with none: the billed call counts.
    const x = llm("x", undefined, { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_1" });
    check([x, b], [bill(b, 1, "gen_1")], { inputTokens: 10, costUsd: 1 }, { tokens: 10, costUsd: 0.25 });
    // Both nested in a billed wrapper, and one nested in it beside one at the top.
    const w = llm("w", undefined, undefined);
    const c = llm("c", "w", { inputTokens: 10, costUsd: 0.25 }, est);
    const d = llm("d", "w", { inputTokens: 10, costUsd: 0.25 }, est);
    check([w, c, d], [bill(w, 2, "gen_w"), bill(c, 1, "gen_1"), bill(d, 1, "gen_1")], { inputTokens: 10, costUsd: 3 }, { tokens: 10, costUsd: 1 });
    check([a, w, c], [bill(a, 1, "gen_1"), bill(w, 2, "gen_w"), bill(c, 1, "gen_1")], { inputTokens: 10, costUsd: 3 }, { tokens: 10, costUsd: 1 });
    // A bill for the wrapper's generation on a call nested in it is a copy of the wrapper's: the calls stay two.
    const e = llm("e", "w", { inputTokens: 10, costUsd: 0.25 }, est);
    check([w, c, e], [bill(w, 2, "gen_w"), bill(c, 2, "gen_w"), bill(e, 2, "gen_w")], { inputTokens: 20, costUsd: 2 }, { tokens: 0, costUsd: 4 });
  });

  // A nested call that came before its wrapper recorded its response id, and then the wrapper turned out to be a repeat.
  // A later call with that id was taken for a repeat of a call that did not count, and its tokens went missing.
  it("a call nested in a repeated wrapper leaves its response id to a later call, in any order", () => {
    const x = llm("x", undefined, { inputTokens: 5 }, { responseId: "gen_a" }, { traceId: "t0" });
    const k = llm("k", "w", { inputTokens: 10 }, { responseId: "resp_1" });
    // A durable engine replays the wrapper.
    const w = llm("w", undefined, undefined, { replay: true, responseId: "gen_a" });
    const z = llm("z", undefined, { inputTokens: 10 }, { responseId: "resp_1" }, { traceId: "t2" });
    for (const { label, evs } of runs([x, k, w, z], [bill(w, 1, "gen_a")])) {
      const r = rollupUsage(evs);
      assert.deepEqual(r.usage, { inputTokens: 15 }, label);
      assert.deepEqual(r.duplicate, { calls: 2, tokens: 10, costUsd: 1 }, label);
      const s = buildSession(evs);
      assert.deepEqual(s.stats.usage, r.usage, label);
      assert.deepEqual(s.stats.duplicateUsage, r.duplicate, label);
    }
    // One run recorded on two paths: as two calls with no trace, and as a billed wrapper over two steps, whose response id
    // is the last step's. Whichever path comes first counts, in any order.
    const a1 = ev("llm.call", { costEstimated: true, responseId: "resp_1" }, { usage: { inputTokens: 10, costUsd: 0.25 }, spanId: "a1" });
    const a2 = ev("llm.call", { costEstimated: true, responseId: "gen_2" }, { usage: { inputTokens: 20, costUsd: 0.5 }, spanId: "a2" });
    const w2 = llm("w2", undefined, undefined, { responseId: "gen_2" });
    const k1 = llm("k1", "w2", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "resp_1" });
    const k2 = llm("k2", "w2", { inputTokens: 20, costUsd: 0.5 }, { costEstimated: true, responseId: "gen_2" });
    for (const { label, evs } of runs([a1, a2, w2, k1, k2], [bill(a2, 2, "gen_2"), bill(w2, 2, "gen_2"), bill(k2, 2, "gen_2")])) {
      const got = rollupUsage(evs);
      // The wrapper's bill is its last step's, so the step before it keeps its estimate.
      assert.deepEqual(got.usage, { inputTokens: 30, costUsd: 2.25, estimatedCostUsd: 0.25 }, label);
      assert.equal(got.duplicate?.tokens, 30, label);
      assert.deepEqual(buildSession(evs).stats.usage, got.usage, label);
    }
  });

  it("a billed wrapper that carries usage adds the bills of its steps for other generations", () => {
    const w = llm("w", undefined, { inputTokens: 30, costUsd: 0.75 }, { costEstimated: true });
    const k1 = llm("k1", "w", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true });
    const k2 = llm("k2", "w", { inputTokens: 20, costUsd: 0.5 }, { costEstimated: true });
    const evs = [w, k1, k2, bill(w, 2, "gen_2"), bill(k1, 1, "gen_1"), bill(k2, 2, "gen_2")];
    const r = rollupUsage(evs);
    assert.deepEqual(r.usage, { inputTokens: 30, costUsd: 3 });
    assert.deepEqual(r.duplicate, { calls: 2, tokens: 30, costUsd: 2 });
    assert.deepEqual(buildSession(evs).stats.usage, r.usage);
  });

  // A bill nested in a call that reported a cost was added to that cost.
  it("a gateway bill replaces the cost of a call it is nested in that reported one, also under a billed call", () => {
    const reported = llm("r", undefined, { inputTokens: 10, costUsd: 2 });
    const k = llm("k", "r", undefined);
    assert.deepEqual(rollupUsage([reported, k, bill(k, 5)]).usage, { inputTokens: 10, costUsd: 5 });
    const w = llm("w", undefined, undefined);
    const r2 = llm("r2", "w", { inputTokens: 10, costUsd: 2 });
    const k2 = llm("k2", "r2", undefined);
    const evs = [w, r2, k2, bill(w, 1), bill(k2, 5)];
    const r = rollupUsage(evs);
    // The wrapper counts at its bill and adds the $5 bill below it, without the $2 between them.
    assert.deepEqual(r.usage, { inputTokens: 10, costUsd: 6 });
    assert.deepEqual(r.duplicate, { calls: 2, tokens: 0, costUsd: 2 });
    assert.deepEqual(buildSession(evs).stats.usage, r.usage);
    // A billed call that reported a cost too counts at its bill, and adds the bill nested in it.
    const both = llm("b", undefined, { inputTokens: 10, costUsd: 4 });
    const k3 = llm("k3", "b", undefined);
    assert.deepEqual(rollupUsage([both, k3, bill(both, 1, "gen_b"), bill(k3, 5, "gen_k")]).usage, { inputTokens: 10, costUsd: 6 });
  });

  // A step that carries its billed wrapper's generation is the call that bill is for, but a call between them kept its own
  // cost, which holds the step's, and added it to the bill.
  it("a call between a billed call and the step that carries its generation counts at that bill, not its own cost", () => {
    const w = llm("w", undefined, undefined);
    const r = llm("r", "w", { inputTokens: 10, costUsd: 3 });
    const k = llm("k", "r", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_w" });
    for (const { label, evs } of runs([w, r, k], [bill(w, 2, "gen_w")])) {
      const got = rollupUsage(evs);
      assert.deepEqual(got.usage, { inputTokens: 10, costUsd: 2 }, label);
      // The $3 between them and the step's estimate are left out.
      assert.deepEqual(got.duplicate, { calls: 2, tokens: 10, costUsd: 3.25 }, label);
      const s = buildSession(evs);
      assert.deepEqual(s.stats.usage, got.usage, label);
      assert.deepEqual(s.stats.duplicateUsage, got.duplicate, label);
    }
    const usageOf = (evs: AgentEvent[]) => rollupUsage(evs).usage;
    // A step that reported its cost, and a call between them whose cost is an estimate, over a step that reported or not.
    const reported = llm("k", "r", { inputTokens: 10, costUsd: 0.25 }, { responseId: "gen_w" });
    assert.deepEqual(usageOf([w, r, reported, bill(w, 2, "gen_w")]), { inputTokens: 10, costUsd: 2 }, "a reported step");
    const guess = llm("r", "w", { inputTokens: 10, costUsd: 0.5 }, { costEstimated: true });
    assert.deepEqual(usageOf([w, guess, k, bill(w, 2, "gen_w")]), { inputTokens: 10, costUsd: 2 }, "an estimate over an estimate");
    assert.deepEqual(usageOf([w, guess, reported, bill(w, 2, "gen_w")]), { inputTokens: 10, costUsd: 2 }, "an estimate over a reported step");
    // Two calls between them, and a billed call that carries usage of its own: its companion holds the bill less its $1.
    const q = llm("q", "w", { inputTokens: 10, costUsd: 4 });
    const r2 = llm("r", "q", { inputTokens: 10, costUsd: 3 });
    assert.deepEqual(usageOf([w, q, r2, k, bill(w, 2, "gen_w")]), { inputTokens: 10, costUsd: 2 }, "two calls between them");
    const own = llm("w", undefined, { inputTokens: 10, costUsd: 1 });
    const withUsage = rollupUsage([own, r, k, bill(own, 2, "gen_w")]);
    assert.deepEqual(withUsage.usage, { inputTokens: 10, costUsd: 2 }, "a billed call with usage");
    assert.deepEqual(withUsage.duplicate, { calls: 2, tokens: 20, costUsd: 3.25 }, "a billed call with usage");
    // A call between them with no cost already took the step's, and a bill on the step itself already replaced the $3.
    assert.deepEqual(usageOf([w, llm("r", "w", { inputTokens: 10 }), k, bill(w, 2, "gen_w")]), { inputTokens: 10, costUsd: 2 }, "no cost between");
    assert.deepEqual(usageOf([r, k, bill(k, 2, "gen_w")]), { inputTokens: 10, costUsd: 2 }, "the bill on the step");
  });

  // A call between a billed call and the step its bill is for counts at that bill, but it ranked as low as a copy of it with
  // no bill, so a copy checked first counted its own cost beside the bill.
  it("an unbilled copy of a call between a billed call and the step its bill is for is left out, in any order", () => {
    const w = llm("w", undefined, undefined);
    const r = llm("r", "w", { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" });
    const k = llm("k", "r", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_w" });
    const top = llm("x", undefined, { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" }, { traceId: "t2" });
    const beside = llm("x", "w", { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" });
    // A call with no usage between the billed call and the call that has the copy.
    const m = llm("m", "w", undefined);
    const under = llm("r", "m", { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" });
    const cases: [string, AgentEvent[]][] = [
      ["a copy at the top", [w, r, k, top]],
      ["a copy beside it", [w, r, k, beside]],
      ["a call with no usage between", [w, m, under, k, top]],
    ];
    for (const [name, calls] of cases) {
      for (const { label, evs } of runs(calls, [bill(w, 2, "gen_w")])) {
        const what = `${name}: ${label}`;
        const got = rollupUsage(evs);
        assert.deepEqual(got.usage, { inputTokens: 10, costUsd: 2 }, what);
        // The copy, the $3 between them and the step's estimate are left out.
        assert.deepEqual(got.duplicate, { calls: 3, tokens: 20, costUsd: 6.25 }, what);
        const s = buildSession(evs);
        assert.deepEqual(s.stats.usage, got.usage, what);
        assert.deepEqual(s.stats.duplicateUsage, got.duplicate, what);
      }
    }
    // A copy billed for its own generation counts at that bill, and the call between them is left out with the step
    // nested in it: $2 and $4.
    for (const { label, evs } of runs([w, r, k, top], [bill(w, 2, "gen_w"), bill(top, 4, "gen_r")])) {
      const got = rollupUsage(evs);
      assert.deepEqual(got.usage, { inputTokens: 10, costUsd: 6 }, `a billed copy: ${label}`);
      assert.deepEqual(got.duplicate, { calls: 2, tokens: 20, costUsd: 3.25 }, `a billed copy: ${label}`);
    }
    // A copy nested in another billed call: each bill counts once, $2 and $5.
    const w2 = llm("w2", undefined, undefined, {}, { traceId: "t2" });
    const inner = llm("x", "w2", { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" }, { traceId: "t2" });
    for (const { label, evs } of runs([w, r, k, w2, inner], [bill(w, 2, "gen_w"), bill(w2, 5, "gen_w2")])) {
      const got = rollupUsage(evs);
      assert.deepEqual(got.usage, { inputTokens: 10, costUsd: 7 }, `a copy in another billed call: ${label}`);
      assert.deepEqual(got.duplicate, { calls: 3, tokens: 20, costUsd: 6.25 }, `a copy in another billed call: ${label}`);
    }
    // The copy that bill covers counts over the call between, whose cost the other bill replaces, so the copy's own 12
    // tokens count in any order. The two ranked alike, so the one checked first counted.
    const inner12 = llm("x", "w2", { inputTokens: 12, costUsd: 3 }, { responseId: "gen_r" }, { traceId: "t2" });
    for (const { label, evs } of runs([w, r, k, w2, inner12], [bill(w, 2, "gen_w"), bill(w2, 5, "gen_w2")])) {
      const got = rollupUsage(evs);
      assert.deepEqual(got.usage, { inputTokens: 12, costUsd: 7 }, `the covered copy's tokens: ${label}`);
      assert.deepEqual(got.duplicate, { calls: 3, tokens: 20, costUsd: 6.25 }, `the covered copy's tokens: ${label}`);
    }
    // So too when a call nested in the call between carries its response id.
    const x1 = llm("x1", "r", { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" });
    for (const { label, evs } of runs([w, r, k, x1, w2, inner], [bill(w, 2, "gen_w"), bill(w2, 5, "gen_w2")])) {
      const got = rollupUsage(evs);
      assert.deepEqual(got.usage, { inputTokens: 10, costUsd: 7 }, `a level below the call between: ${label}`);
      assert.deepEqual(got.duplicate, { calls: 4, tokens: 30, costUsd: 9.25 }, `a level below the call between: ${label}`);
    }
  });

  it("a call between nested in a call with usage of its own is not checked for copies, so a copy of it counts too", () => {
    const w = llm("w", undefined, undefined);
    const m = llm("m", "w", { inputTokens: 10, costUsd: 1 }, { responseId: "gen_m" });
    const r = llm("r", "m", { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" });
    const k = llm("k", "r", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_w" });
    const top = llm("x", undefined, { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" }, { traceId: "t2" });
    for (const { label, evs } of runs([w, m, r, k, top], [bill(w, 2, "gen_w")])) {
      const got = rollupUsage(evs);
      // The wrapper's bill for the outer call between, $2, and the copy's own $3.
      assert.deepEqual(got.usage, { inputTokens: 20, costUsd: 5 }, label);
      assert.deepEqual(got.duplicate, { calls: 3, tokens: 20, costUsd: 4.25 }, label);
    }
  });

  it("model calls nested in each other in a loop count under a billed one, else the first by span id, in any order", () => {
    const a = llm("a", "b", undefined);
    const b = llm("b", "a", undefined);
    for (const { label, evs } of runs([a, b], [bill(a, 1), bill(b, 2)])) {
      const r = rollupUsage(evs);
      assert.deepEqual(r.usage, { costUsd: 3 }, `billed with no usage: ${label}`);
      assert.deepEqual(r.duplicate, { calls: 1, tokens: 0 }, `billed with no usage: ${label}`);
    }
    for (const { label, evs } of runs([llm("x", "y", { inputTokens: 5 }), llm("y", "x", { inputTokens: 5 })], [])) {
      assert.deepEqual(rollupUsage(evs), { usage: { inputTokens: 5 }, duplicate: { calls: 1, tokens: 5 } }, `5 tokens each: ${label}`);
    }
    // A billed call in a loop is the outer one, whichever came first, so its bill is for the step nested in the call
    // below it and replaces that call's cost, as with no loop: $2. The first to arrive was the outer one, so the total
    // depended on the order.
    const lw = llm("w", "r", undefined);
    const lr = llm("r", "w", { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" });
    const lk = llm("k", "r", { inputTokens: 10, costUsd: 0.25 }, { costEstimated: true, responseId: "gen_w" });
    for (const { label, evs } of runs([lw, lr, lk], [bill(lw, 2, "gen_w")])) {
      const got = rollupUsage(evs);
      assert.deepEqual(got.usage, { inputTokens: 10, costUsd: 2 }, `an estimated step: ${label}`);
      assert.deepEqual(got.duplicate, { calls: 2, tokens: 10, costUsd: 3.25 }, `an estimated step: ${label}`);
    }
    const reported = llm("k", "r", { inputTokens: 10, costUsd: 1.75 }, { responseId: "gen_w" });
    for (const { label, evs } of runs([lw, lr, reported], [bill(lw, 2, "gen_w")])) {
      const got = rollupUsage(evs);
      assert.deepEqual(got.usage, { inputTokens: 10, costUsd: 2 }, `a reported step: ${label}`);
      assert.deepEqual(got.duplicate, { calls: 2, tokens: 10, costUsd: 4.75 }, `a reported step: ${label}`);
    }
    // A copy of the call below it that no bill covers is left out.
    const top = llm("x", undefined, { inputTokens: 10, costUsd: 3 }, { responseId: "gen_r" }, { traceId: "t2" });
    for (const { label, evs } of runs([lw, lr, lk, top], [bill(lw, 2, "gen_w")])) {
      const got = rollupUsage(evs);
      assert.deepEqual(got.usage, { inputTokens: 10, costUsd: 2 }, `a copy at the top: ${label}`);
      assert.deepEqual(got.duplicate, { calls: 3, tokens: 20, costUsd: 6.25 }, `a copy at the top: ${label}`);
    }
    // Of two billed calls in a loop, or two calls with no bill, the one whose span id sorts first is the outer one. The
    // first to arrive was, so the totals depended on the order.
    const ba = llm("a", "b", { inputTokens: 10, costUsd: 3 }, { responseId: "gen_x" });
    const bb = llm("b", "a", { inputTokens: 10, costUsd: 3 }, { responseId: "gen_y" });
    // A copy of a: the outer call, billed, so the copy is left out.
    const copy = llm("x", undefined, { inputTokens: 10, costUsd: 3 }, { responseId: "gen_x" }, { traceId: "t2" });
    for (const { label, evs } of runs([ba, bb, copy], [bill(ba, 1, "gen_a"), bill(bb, 2, "gen_b")])) {
      const got = rollupUsage(evs);
      assert.deepEqual(got.usage, { inputTokens: 10, costUsd: 3 }, `two billed calls: ${label}`);
      assert.deepEqual(got.duplicate, { calls: 2, tokens: 20, costUsd: 3 }, `two billed calls: ${label}`);
    }
    // Two bills for one generation count once, the outer call's.
    const na = llm("a", "b", undefined);
    const nb = llm("b", "a", undefined);
    for (const { label, evs } of runs([na, nb], [bill(na, 1, "gen_a"), bill(nb, 2, "gen_a")])) {
      assert.deepEqual(rollupUsage(evs), { usage: { costUsd: 1 }, duplicate: { calls: 1, tokens: 0, costUsd: 2 } }, `one generation: ${label}`);
    }
    const ua = llm("a", "b", { inputTokens: 10, costUsd: 1 }, { responseId: "ga" });
    const ub = llm("b", "a", { inputTokens: 20, costUsd: 2 }, { responseId: "gb" });
    for (const { label, evs } of runs([ua, ub], [])) {
      assert.deepEqual(rollupUsage(evs), { usage: { inputTokens: 10, costUsd: 1 }, duplicate: { calls: 1, tokens: 20, costUsd: 2 } }, `no bills: ${label}`);
    }
  });

  // The walks up and down the nested calls stopped after 64 levels.
  it("model calls nested more than 64 levels deep count once, in a loop, a chain or under plain spans", () => {
    const n = 100;
    // Each call nested in the next, the last in the first: the first is the outer one.
    const loop = Array.from({ length: n }, (_, i) => llm(`l${i}`, `l${(i + 1) % n}`, { inputTokens: 10 }));
    assert.deepEqual(rollupUsage(loop), { usage: { inputTokens: 10 }, duplicate: { calls: n - 1, tokens: (n - 1) * 10 } });
    // Billed calls with no usage, each nested in the one before, over one step: every bill counts, and the step's tokens.
    const wrappers = Array.from({ length: n }, (_, i) => llm(`w${i}`, i ? `w${i - 1}` : undefined, undefined));
    const chain = [...wrappers, llm("step", `w${n - 1}`, { inputTokens: 10 }), ...wrappers.map((w) => bill(w, 0.5))];
    assert.deepEqual(rollupUsage(chain).usage, { inputTokens: 10, costUsd: n / 2 });
    // Plain spans between a call and the call it is nested in.
    const spans = Array.from({ length: n }, (_, i) => span(`s${i}`, i ? `s${i - 1}` : "top"));
    const under = [llm("top", undefined, { inputTokens: 10 }), ...spans, llm("leaf", `s${n - 1}`, { inputTokens: 10 })];
    assert.deepEqual(rollupUsage(under), { usage: { inputTokens: 10 }, duplicate: { calls: 1, tokens: 10 } });
    // Deep enough that a walk by recursion would run out of stack.
    const deep = Array.from({ length: 20_000 }, (_, i) => llm(`d${i}`, i ? `d${i - 1}` : undefined, { inputTokens: 10 }));
    assert.deepEqual(rollupUsage(deep).usage, { inputTokens: 10 });
  });
});

describe("the estimate by token type (stats.usage.estimatedCostByTokenType)", () => {
  const table = pricesFor();
  // Opus 4.5: $5 in, $25 out, $0.50 cache read, $6.25 cache write per million.
  const priced = (usage: AgentEvent["usage"], o: Partial<AgentEvent> = {}) => priceEvent(ev("llm.call", {}, { model: "claude-opus-4-5", usage, ...o }), table);
  const near = (a: CostByTokenType | undefined, b: CostByTokenType) => {
    assert.ok(a, "a split");
    assert.deepEqual(Object.keys(a), Object.keys(b));
    for (const k of Object.keys(b) as (keyof CostByTokenType)[]) assert.ok(Math.abs(a[k] - b[k]) < 1e-12, `${k}: ${a[k]} vs ${b[k]}`);
  };
  const sum = (p: CostByTokenType) => p.cacheRead + p.cacheWrite + p.input + p.output;

  it("splits the estimate into cache reads, cache writes, uncached input and output that add up to it", () => {
    const a = priced({ inputTokens: 1000, outputTokens: 2000, cacheReadTokens: 100_000, cacheWriteTokens: 10_000 });
    const b = priced({ inputTokens: 4000, cacheReadTokens: 50_000 });
    const u = buildSession([a, b]).stats.usage!;
    near(u.estimatedCostByTokenType, { cacheRead: 0.075, cacheWrite: 0.0625, input: 0.025, output: 0.05 });
    assert.ok(Math.abs(sum(u.estimatedCostByTokenType!) - u.estimatedCostUsd!) < 1e-12);
    assert.equal(u.estimatedCostUsd, u.costUsd);
  });

  it("leaves reported and gateway-billed costs out, so the split never contradicts the total", () => {
    const est = priced({ inputTokens: 100_000 }); // $0.50
    const reported = ev("llm.call", {}, { model: "claude-opus-4-5", usage: { inputTokens: 10, costUsd: 1 } });
    const u = buildSession([est, reported]).stats.usage!;
    assert.deepEqual([u.costUsd, u.estimatedCostUsd], [1.5, 0.5]);
    near(u.estimatedCostByTokenType, { cacheRead: 0, cacheWrite: 0, input: 0.5, output: 0 });
    // A gateway billed the estimated call: nothing is estimated, so nothing is split.
    const gw = ev("span", { gateway: "cliproxyapi", billedCostUsd: 0.75 }, { source: "gateway", parentId: est.id, usage: { costUsd: 0.25 } });
    const billed = buildSession([est, reported, gw]).stats.usage!;
    assert.deepEqual([billed.costUsd, billed.estimatedCostUsd, billed.estimatedCostByTokenType], [1.75, undefined, undefined]);
    // Costs that cut the total below the estimate: the estimate is capped, and no split claims more than the total.
    const credit = ev("llm.call", {}, { usage: { costUsd: -0.3 } });
    const capped = buildSession([est, credit]).stats.usage!;
    assert.ok(Math.abs(capped.estimatedCostUsd! - 0.2) < 1e-12);
    assert.equal(capped.estimatedCostByTokenType, undefined);
  });

  it("is absent when nothing has a known price, and when an estimated call has no split that adds up to it", () => {
    assert.equal(buildSession([ev("llm.call", {}, { model: "no-such-model", usage: { inputTokens: 10 } })]).stats.usage?.estimatedCostByTokenType, undefined);
    assert.equal(buildSession([ev("llm.call", {}, { usage: { inputTokens: 10, costUsd: 1 } })]).stats.usage?.estimatedCostByTokenType, undefined);
    // Estimated before splits: the estimate stays, and no split covers only part of it.
    const old = ev("llm.call", { costEstimated: true }, { usage: { inputTokens: 10, costUsd: 0.25 } });
    const u = buildSession([priced({ inputTokens: 100_000 }), old]).stats.usage!;
    assert.deepEqual([u.estimatedCostUsd, u.estimatedCostByTokenType], [0.75, undefined]);
    const p = priced({ inputTokens: 100_000 });
    const wrong = { ...p, payload: { ...p.payload, costByTokenType: { cacheRead: 0, cacheWrite: 0, input: 0.4, output: 0 } } };
    assert.equal(buildSession([wrong]).stats.usage?.estimatedCostByTokenType, undefined);
  });

  it("a nested call's split folds into the call that wraps it", () => {
    const span = (spanId: string, parentSpanId: string | undefined, e: AgentEvent): AgentEvent => {
      const s: AgentEvent = { ...e, traceId: "t1", spanId };
      if (parentSpanId) s.parentSpanId = parentSpanId;
      return s;
    };
    const inner1 = span("b", "a", priced({ inputTokens: 100, cacheReadTokens: 60_000 }));
    const inner2 = span("c", "a", priced({ inputTokens: 100, cacheReadTokens: 40_000, outputTokens: 1000 }));
    // A wrapper with tokens and no model has no price: its cost and split come from the calls inside it.
    const wrapper = span("a", undefined, ev("llm.call", {}, { usage: { inputTokens: 200, cacheReadTokens: 100_000 } }));
    const r = rollupUsage([wrapper, inner1, inner2]);
    near(r.usage.estimatedCostByTokenType, { cacheRead: 0.05, cacheWrite: 0, input: 0.001, output: 0.025 });
    assert.ok(Math.abs(r.usage.estimatedCostUsd! - 0.076) < 1e-12);
    assert.deepEqual(buildSession([wrapper, inner1, inner2]).stats.usage, r.usage);
    // A priced wrapper keeps its own cost and split; the calls inside it are copies.
    const own = span("a", undefined, priced({ inputTokens: 200, cacheReadTokens: 100_000 }));
    near(rollupUsage([own, inner1, inner2]).usage.estimatedCostByTokenType, { cacheRead: 0.05, cacheWrite: 0, input: 0.001, output: 0 });
  });

  it("a usage snapshot's split counts, and the incremental fold agrees with the full rollup", () => {
    // gpt-5.4: $15 out; snapshots are priced at standard rates.
    const snap = priceEvent(ev("notification", { type: "usage-summary" }, { model: "gpt-5.4", usage: { outputTokens: 1_000_000 } }), table);
    assert.deepEqual(rollupUsage([snap]).usage.estimatedCostByTokenType, { cacheRead: 0, cacheWrite: 0, input: 0, output: 15 });
    const evs = [
      priced({ inputTokens: 1000, cacheReadTokens: 100_000, cacheWriteTokens: 10_000 }, { payload: { cacheWrite1hTokens: 4000 } }),
      priced({ inputTokens: 300_000, outputTokens: 123_457 }, { payload: { serviceTier: "batch" } }),
      ev("llm.call", {}, { usage: { inputTokens: 10, costUsd: 1 } }),
      snap,
    ];
    const u = buildSession(evs).stats.usage!;
    assert.deepEqual(u, rollupUsage(evs).usage);
    assert.ok(Math.abs(sum(u.estimatedCostByTokenType!) - u.estimatedCostUsd!) < 1e-9);
  });
});

describe("a session captured over OTLP logs and from its transcript", () => {
  const call = (id: string, source: string, ts: number, inputTokens: number): AgentEvent => ({
    id, v: 0, sessionId: "dual", ts, agent: "claude-code", kind: "llm.call", source, durationMs: 100, model: "claude-sonnet-4-5",
    usage: { inputTokens, outputTokens: 10 }, payload: { provider: "anthropic", ok: true },
  });
  const logs = [call("l1", "otel-log", 1000, 100), call("l2", "otel-log", 2000, 200)];
  const transcript = [call("t1", "transcript", 1001, 100), call("t2", "transcript", 2001, 200)];
  const totals = (events: AgentEvent[]) => {
    const s = buildSession(events);
    return { input: s.stats.usage?.inputTokens, output: s.stats.usage?.outputTokens, calls: s.stats.latency?.llmCalls, models: s.stats.models };
  };

  it("counts each model call once, in either order", () => {
    const want = totals(transcript);
    assert.equal(want.input, 300);
    assert.equal(want.calls, 2);
    assert.deepEqual(totals([...logs, ...transcript]), want);
    assert.deepEqual(totals([...transcript, ...logs]), want);
    assert.deepEqual(totals([logs[0]!, transcript[0]!, logs[1]!, transcript[1]!]), want);
  });

  it("counts the logs' calls when only they arrive", () => {
    assert.deepEqual(totals(logs), { input: 300, output: 20, calls: 2, models: totals(transcript).models });
  });
});

describe("stats.waiting (core/waiting.ts)", () => {
  it("is set while a Claude Code permission prompt is open, and absent once the call ends or nothing waits", () => {
    const o = { agent: "claude-code" as const };
    const head = [ev("session.start", {}, o), ev("user.message", { text: "publish it" }, o)];
    const start = ev("tool.start", { tool: "Bash", toolUseId: "w1", input: { command: "npm publish" } }, o);
    const prompt = ev("notification", { type: "permission_prompt", text: "Claude needs your permission to use Bash" }, o);
    const s = buildSession([...head, start, prompt]);
    assert.deepEqual(s.stats.waiting, { kind: "permission", at: prompt.ts, toolUseId: "w1", text: "Claude needs your permission to use Bash" });
    const done = buildSession([...head, start, prompt, ev("tool.end", { tool: "Bash", toolUseId: "w1", ok: true }, o)]);
    assert.equal("waiting" in done.stats, false);
    assert.equal("waiting" in buildSession([ev("user.message", { text: "hi" }), ev("turn.end")]).stats, false, "a turn end waits only in a session launched interactively");
  });
});
