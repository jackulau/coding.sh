// CLI & live-wiring tests for `coding.sh invariants check|list|test|validate|prune`,
// H5 multi-repo prune preservation & repo-less isolation, M4 deleted-worktree
// repo.main fallback, L5 deduplicated ingest error rows, `invariantsAfterIngest`,
// `coding.sh ingest` live hook, and `startMonitorTimer` firing independently of `monitors.json`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as ingestCmd from "../../src/cli/commands/ingest.ts";
import * as invariantsCmd from "../../src/cli/commands/invariants.ts";
import * as sessionsCmd from "../../src/cli/commands/sessions.ts";
import { openContext } from "../../src/core/context.ts";
import { paths } from "../../src/core/paths.ts";
import { clearInvariantCache } from "../../src/invariants/compile.ts";
import { invariantsAfterIngest } from "../../src/invariants/eval.ts";
import { startMonitorTimer } from "../../src/monitor/timer.ts";
import { CLI } from "../_cli.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "../cli/_cmd.ts";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "spool", "hook.ts");
const boxes: Sandbox[] = [];

after(() => {
  clearInvariantCache();
  for (const b of boxes) b.cleanup();
});

function box(): Sandbox {
  const sb = sandbox({
    T3CODE_HOME: undefined,
    ANTHROPIC_API_KEY: undefined,
    OPENAI_API_KEY: undefined,
    AI_GATEWAY_API_KEY: undefined,
    GEMINI_API_KEY: undefined,
  });
  sb.env.T3CODE_HOME = join(sb.root, "t3");
  boxes.push(sb);
  return sb;
}

function runCliSubprocess(sb: Sandbox, args: string[], cwd: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...sb.env };
  for (const k of ["CODING_SH_STORE_URL", "CODING_SH_BLOB_URL", "CODING_SH_DEV_REAL_STORE", "CODING_SH_DISABLE"]) {
    delete env[k];
  }
  return spawnSync(process.execPath, ["--no-warnings", CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
}

function captureHookSession(sb: Sandbox, sessionId: string, cwd: string, extraEnv: Record<string, string> = {}): void {
  const env: NodeJS.ProcessEnv = { ...process.env, ...sb.env, ...extraEnv };
  for (const k of ["CODING_SH_STORE_URL", "CODING_SH_BLOB_URL", "CODING_SH_DEV_REAL_STORE", "CODING_SH_DISABLE", "T3CODE_THREAD_ID", "CLAUDE_CODE_SESSION_ID"]) {
    delete env[k];
  }
  const base = { session_id: sessionId, cwd };
  const lines: [string, Record<string, unknown>][] = [
    ["SessionStart", { source: "startup" }],
    ["UserPromptSubmit", { prompt: "check invariants" }],
    ["Stop", { last_assistant_message: "done" }],
    ["SessionEnd", { reason: "exit" }],
  ];
  for (const [event, extra] of lines) {
    const input = JSON.stringify({ ...base, hook_event_name: event, ...extra });
    const r = spawnSync(process.execPath, ["--no-warnings", HOOK, "claude-code", event], {
      env,
      input,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
  }
}

describe("coding.sh invariants CLI", () => {
  it("validate exits 0 on valid TOML and 2 on invalid TOML (including subprocess exit code)", async () => {
    const sb = box();
    const repo = join(sb.root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".coding.sh"), { recursive: true });

    const invPath = join(repo, ".coding.sh", "invariants.toml");
    writeFileSync(
      invPath,
      `
[[invariant]]
name = "low-errors"
expect = "tool.errors<2"

[[invariant]]
name = "run-budget"
group = "run"
expect = "cost<=1"
`,
    );

    const okRes = await runCmd(invariantsCmd, sb, { action: "validate", cwd: repo, json: true });
    assert.equal(okRes.error, undefined);
    assert.equal(okRes.code, 0);
    assert.equal(okRes.json.ok, true);
    assert.equal(okRes.json.count, 2);

    const badPath = join(sb.root, "bad.toml");
    writeFileSync(badPath, '[[invariant]]\nname = "oops"\nexpect = "no-such-pred"\n');
    const badRes = await runCmd(invariantsCmd, sb, { action: "validate", cwd: repo, flags: { file: badPath } });
    assert.ok(badRes.error);
    assert.equal(badRes.error.exitCode, 2);
    assert.match(badRes.error.message, /unknown predicate/i);

    const sub = runCliSubprocess(sb, ["invariants", "validate", "--file", badPath], repo);
    assert.equal(sub.status, 2);
    assert.match(sub.stderr + sub.stdout, /unknown predicate/i);
  });

  it("check exits 1 on error violations, 0 on warn-only, writes scores, and integrates with sessions --where", async () => {
    const sb = box();
    const repo = join(sb.root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".coding.sh"), { recursive: true });

    const now = Date.now();
    await sb.seed([
      mkSession("s-pass", now - 120_000, {
        endedAt: now - 60_000,
        repo: { root: repo, head: "abc" },
        cwd: repo,
        runId: "run-good",
        stats: { events: 2, turns: 1, toolCalls: 2, toolErrors: 0, filesChanged: 0, usage: { costUsd: 0.2 } },
      }),
      mkSession("s-fail", now - 100_000, {
        endedAt: now - 50_000,
        repo: { root: repo, head: "abc" },
        cwd: repo,
        runId: "run-over",
        stats: { events: 2, turns: 1, toolCalls: 4, toolErrors: 5, filesChanged: 0, usage: { costUsd: 3.5 } },
      }),
    ]);

    const invPath = join(repo, ".coding.sh", "invariants.toml");
    writeFileSync(
      invPath,
      `
[[invariant]]
name = "err-cap"
expect = "tool.errors<2"
severity = "error"

[[invariant]]
name = "run-cost"
group = "run"
expect = "cost<=1"
severity = "warn"
`,
    );

    const chk = await runCmd(invariantsCmd, sb, { action: "check", cwd: repo, json: true });
    assert.equal(chk.error, undefined);
    assert.equal(chk.code, 1);
    assert.equal(chk.json.ok, false);
    assert.equal(chk.json.errors, 1);
    assert.equal(chk.json.warnings, 1);
    assert.equal(chk.json.written, 4);

    // Second check is idempotent (written === 0).
    const chk2 = await runCmd(invariantsCmd, sb, { action: "check", cwd: repo, json: true });
    assert.equal(chk2.code, 1);
    assert.equal(chk2.json.written, 0);

    // Filter with --run run-good -> exits 0!
    const chkGood = await runCmd(invariantsCmd, sb, { action: "check", cwd: repo, flags: { run: "run-good" }, json: true });
    assert.equal(chkGood.code, 0);
    assert.equal(chkGood.json.errors, 0);

    // End-to-end query parity via `coding.sh sessions --where`:
    const violSessions = await runCmd(sessionsCmd, sb, { cwd: repo, flags: { where: "is:violating" }, json: true });
    assert.equal(violSessions.code, 0);
    assert.deepEqual(
      (violSessions.json.sessions as { id: string }[]).map((s) => s.id),
      ["s-fail"],
    );
    const byInv = await runCmd(sessionsCmd, sb, { cwd: repo, flags: { where: "invariant:run-cost" }, json: true });
    assert.equal(byInv.code, 0);
    assert.deepEqual(
      (byInv.json.sessions as { id: string }[]).map((s) => s.id),
      ["s-fail"],
    );

    const listed = await runCmd(invariantsCmd, sb, { action: "list", cwd: repo, json: true });
    assert.equal(listed.code, 0);
    const errRow = (listed.json.invariants as { name: string; passed: number; failed: number }[]).find((i) => i.name === "err-cap")!;
    assert.equal(errRow.passed, 1);
    assert.equal(errRow.failed, 1);

    const warnFile = join(sb.root, "warn-only.toml");
    writeFileSync(warnFile, '[[invariant]]\nname = "soft-cap"\nexpect = "tool.errors<2"\nseverity = "warn"\n');
    const warnRes = await runCmd(invariantsCmd, sb, { action: "check", cwd: repo, flags: { file: warnFile } });
    assert.equal(warnRes.code, 0);
    assert.match(warnRes.stdout + warnRes.stderr, /soft-cap/);

    writeFileSync(invPath, '[[invariant]]\nname = "err-cap"\nexpect = "tool.errors<2"\n');
    const pruned = await runCmd(invariantsCmd, sb, { action: "prune", cwd: repo, json: true });
    assert.equal(pruned.code, 0);
    assert.deepEqual(pruned.json.pruned, ["run-cost", "soft-cap"]);
    assert.equal(pruned.json.deleted, 4);
  });

  it("H5 + M4: check/test never leak cwdRepo onto repo-less sessions, check tolerates broken other repos, prune keeps other repos' active scores, and test resolves deleted-worktree repo.main", async () => {
    const sb = box();
    const repoA = join(sb.root, "repo-a");
    const repoB = join(sb.root, "repo-b");
    const wtA = join(sb.root, "wt-a");
    const outsideCwd = join(sb.root, "outside");
    mkdirSync(join(repoA, ".git"), { recursive: true });
    mkdirSync(join(repoA, ".coding.sh"), { recursive: true });
    mkdirSync(join(repoB, ".git"), { recursive: true });
    mkdirSync(join(repoB, ".coding.sh"), { recursive: true });
    mkdirSync(wtA, { recursive: true });
    mkdirSync(outsideCwd, { recursive: true });

    const invA = join(repoA, ".coding.sh", "invariants.toml");
    const invB = join(repoB, ".coding.sh", "invariants.toml");
    writeFileSync(invA, '[[invariant]]\nname = "rule-a"\nexpect = "tool.errors<1"\n[[invariant]]\nname = "stale-a"\nexpect = "tool.errors<1"\n');
    writeFileSync(invB, '[[invariant]]\nname = "rule-b"\nexpect = "tool.errors<1"\n');

    const now = Date.now();
    await sb.seed([
      mkSession("sa-1", now - 60_000, {
        endedAt: now - 30_000,
        repo: { root: repoA, head: "1" },
        cwd: repoA,
        stats: { events: 1, turns: 1, toolCalls: 1, toolErrors: 3, filesChanged: 0 },
      }),
      mkSession("sb-1", now - 50_000, {
        endedAt: now - 25_000,
        repo: { root: repoB, head: "2" },
        cwd: repoB,
        stats: { events: 1, turns: 1, toolCalls: 1, toolErrors: 3, filesChanged: 0 },
      }),
      mkSession("s-norepo", now - 40_000, {
        endedAt: now - 20_000,
        repo: undefined,
        cwd: outsideCwd,
        stats: { events: 1, turns: 1, toolCalls: 1, toolErrors: 9, filesChanged: 0 },
      }),
      mkSession("s-wt-gone", now - 30_000, {
        endedAt: now - 10_000,
        repo: { root: wtA, main: repoA, head: "1" },
        cwd: wtA,
        stats: { events: 1, turns: 1, toolCalls: 1, toolErrors: 4, filesChanged: 0 },
      }),
    ]);

    // Delete wtA so M4 must fall back to repo.main (repoA).
    rmSync(wtA, { recursive: true, force: true });

    // `check` from repoA must NOT evaluate s-norepo with rule-a!
    const chk = await runCmd(invariantsCmd, sb, { action: "check", cwd: repoA, json: true });
    assert.equal(chk.code, 1);
    const ruleA = (chk.json.invariants as { name: string; violations: { targetId: string }[] }[]).find((i) => i.name === "rule-a")!;
    assert.deepEqual(
      ruleA.violations.map((v) => v.targetId).sort(),
      ["s-wt-gone", "sa-1"],
    );

    // M4: `test` on s-norepo from cwd=repoA sees 0 invariants (no leak); `test` on s-wt-gone resolves repoA via repo.main!
    const testNoRepo = await runCmd(invariantsCmd, sb, { action: "test", cwd: repoA, positionals: ["s-norepo"], json: true });
    assert.equal(testNoRepo.code, 0);
    assert.equal(testNoRepo.json.results.length, 0);

    const testWt = await runCmd(invariantsCmd, sb, { action: "test", cwd: outsideCwd, positionals: ["s-wt-gone"], json: true });
    assert.equal(testWt.code, 0);
    assert.deepEqual(
      (testWt.json.results as { name: string; status: string }[]).map((r) => [r.name, r.status]),
      [
        ["rule-a", "fail"],
        ["stale-a", "fail"],
      ],
    );

    // H5: Remove `stale-a` from repoA and run `prune` from repoA (and from outsideCwd):
    // MUST prune `stale-a` while preserving active `rule-b` from repoB!
    writeFileSync(invA, '[[invariant]]\nname = "rule-a"\nexpect = "tool.errors<1"\n');
    const pruned = await runCmd(invariantsCmd, sb, { action: "prune", cwd: repoA, json: true });
    assert.equal(pruned.code, 0);
    assert.deepEqual(pruned.json.pruned, ["stale-a"]);

    const prunedOutside = await runCmd(invariantsCmd, sb, { action: "prune", cwd: outsideCwd, json: true });
    assert.equal(prunedOutside.code, 0);
    assert.equal(prunedOutside.json.deleted, 0, "pruning outside any repo must keep active scores from repoA and repoB");

    // H5: Breaking repoB's TOML does not crash `check` in repoA (reports warning in configErrors) and `prune` keeps repoB's scores safe!
    writeFileSync(invB, '[[invariant]]\nname = "bad-b"\nexpect = "unknown-pred"\n');
    const chkBrokenOther = await runCmd(invariantsCmd, sb, { action: "check", cwd: repoA, json: true });
    assert.equal(chkBrokenOther.error, undefined);
    assert.equal(chkBrokenOther.code, 1);
    assert.ok(chkBrokenOther.json.configErrors?.length === 1);

    const pruneBrokenOther = await runCmd(invariantsCmd, sb, { action: "prune", cwd: repoA, json: true });
    assert.equal(pruneBrokenOther.code, 0);
    assert.equal(pruneBrokenOther.json.deleted, 0, "unreadable repoB must protect its stored scores during prune");
    assert.ok(pruneBrokenOther.json.warnings?.length === 1);
  });

  it("test <session> is a pure dry-run that writes 0 scores and cites failing eventIds", async () => {
    const sb = box();
    const repo = join(sb.root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".coding.sh"), { recursive: true });

    const now = Date.now();
    await sb.seed(
      [
        mkSession("dry-sess-1", now - 10_000, {
          endedAt: now - 5_000,
          repo: { root: repo, head: "abc" },
          cwd: repo,
        }),
      ],
      [
        {
          v: 0,
          id: "ev-start",
          sessionId: "dry-sess-1",
          agent: "claude-code",
          ts: now - 10_000,
          kind: "session.start",
          cwd: repo,
          payload: { scope: "packages/a" },
        },
        {
          v: 0,
          id: "ev-bad-edit",
          sessionId: "dry-sess-1",
          agent: "claude-code",
          ts: now - 8_000,
          kind: "file.change",
          cwd: repo,
          payload: { path: "packages/b/leak.ts", op: "modify" },
        },
      ],
    );

    writeFileSync(
      join(repo, ".coding.sh", "invariants.toml"),
      `
[[invariant]]
name = "scoped"
paths = ["{scope}/**"]

[[invariant]]
name = "codex-only"
applies = "agent:codex"
expect = "tool.errors<1"
`,
    );

    const res = await runCmd(invariantsCmd, sb, { action: "test", cwd: repo, positionals: ["latest"], json: true });
    assert.equal(res.error, undefined);
    assert.equal(res.code, 0);
    assert.equal(res.json.sessionId, "dry-sess-1");
    assert.equal(res.json.ok, false);
    const scoped = (res.json.results as { name: string; status: string; eventIds?: string[] }[]).find((r) => r.name === "scoped")!;
    assert.equal(scoped.status, "fail");
    assert.deepEqual(scoped.eventIds, ["ev-bad-edit"]);
    const codexOnly = (res.json.results as { name: string; status: string }[]).find((r) => r.name === "codex-only")!;
    assert.equal(codexOnly.status, "n/a");

    const ctx = await openContext({ env: sb.env, create: false });
    try {
      const scores = await ctx.index.listScores!({ source: "monitor", by: "invariant" });
      assert.equal(scores.length, 0, "invariants test must never write scores");
    } finally {
      await ctx.close();
    }
  });
});

describe("live wiring (invariantsAfterIngest, ingest command, and serve monitor timer)", () => {
  it("invariantsAfterIngest skips cheaply with no invariants.toml, runs on ingest without monitors.json, and deduplicates config error output (L5)", async () => {
    const sb = box();
    const repo = join(sb.root, "repo");
    mkdirSync(repo, { recursive: true });
    captureHookSession(sb, "live-ing-1", repo);

    const ing1 = await runCmd(ingestCmd, sb, { cwd: repo, json: true });
    assert.equal(ing1.code, 0);
    assert.equal(ing1.json.invariants, undefined);

    const ctx1 = await openContext({ env: sb.env, create: false });
    try {
      const skipped = await invariantsAfterIngest(ctx1);
      assert.equal(skipped, undefined, "fast-path skips when no invariants.toml exists");
    } finally {
      await ctx1.close();
    }

    writeFileSync(
      paths(sb.env).invariants,
      `
[[invariant]]
name = "ended-ok"
expect = "is:ended"
`,
    );
    captureHookSession(sb, "live-ing-2", repo);
    const ing2 = await runCmd(ingestCmd, sb, { cwd: repo, json: true });
    assert.equal(ing2.code, 0);
    assert.ok(ing2.json.invariants, "ingest should evaluate invariants even with no monitors.json");
    assert.equal(ing2.json.invariants.checked, 2);
    assert.equal(ing2.json.invariants.violations, 0);

    // L5: Bad invariants.toml prints config error ONCE (not duplicated across note + row) and never crashes ingest.
    writeFileSync(paths(sb.env).invariants, '[[invariant]]\nname = "bad"\nexpect = "nonexistent-pred"\n');
    const ingBad = await runCmd(ingestCmd, sb, { cwd: repo });
    assert.equal(ingBad.code, 0);
    const hits = (ingBad.stdout + ingBad.stderr).match(/nonexistent-pred/g) ?? [];
    assert.equal(hits.length, 1, "human ingest output must not duplicate the same config error");

    const logs: string[] = [];
    const ctx2 = await openContext({ env: sb.env, create: false });
    try {
      const badRes = await invariantsAfterIngest(ctx2, { log: (m) => logs.push(m) });
      assert.ok(badRes);
      assert.ok(badRes.configErrors?.length);
      assert.ok(logs.some((l) => /nonexistent-pred/i.test(l)));
    } finally {
      await ctx2.close();
      unlinkSync(paths(sb.env).invariants);
    }
  });

  it("startMonitorTimer evaluates invariants.toml with zero monitors.json monitors", async () => {
    const sb = box();
    const now = Date.now();
    await sb.seed([
      mkSession("timer-sess-1", now - 10_000, {
        endedAt: now - 5_000,
        stats: { events: 2, turns: 1, toolCalls: 3, toolErrors: 4, filesChanged: 0 },
      }),
    ]);

    writeFileSync(
      paths(sb.env).invariants,
      `
[[invariant]]
name = "timer-err-cap"
expect = "tool.errors<2"
`,
    );

    const ctx = await openContext({ env: sb.env, create: false });
    let stopTimer: (() => Promise<void>) | undefined;
    try {
      const p = paths(sb.env);
      stopTimer = startMonitorTimer({
        index: ctx.index,
        config: ctx.config,
        paths: { monitors: p.monitors, judgeCache: p.judgeCache, invariants: p.invariants },
        env: sb.env,
        intervalMs: 25,
      });

      const deadline = Date.now() + 2000;
      let scores = await ctx.index.listScores!({ source: "monitor", by: "invariant" });
      while (scores.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        scores = await ctx.index.listScores!({ source: "monitor", by: "invariant" });
      }

      assert.equal(scores.length, 1, "serve timer must evaluate invariants.toml even with no monitors.json");
      assert.equal(scores[0]!.name, "timer-err-cap");
      assert.equal(scores[0]!.targetId, "timer-sess-1");
      assert.equal(scores[0]!.value, false);
    } finally {
      await stopTimer?.();
      await ctx.close();
    }
  });
});
