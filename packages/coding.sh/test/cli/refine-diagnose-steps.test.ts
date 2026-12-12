// The steps `coding.sh refine diagnose` prints rerun the command as typed: after a stop at the
// token budget, under a $0 plan, after --dry-run, when no session matches, and when
// --max-sessions leaves sessions out. Sessions about 40 days old sit outside the default 7d
// window, so a step that drops --since misses them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { cliCommand, widerSince } from "../../src/cli/next-steps.ts";
import { parseSince } from "../../src/cli/args.ts";
import type { Session } from "../../src/schema/index.ts";
import { CLI } from "../_cli.ts";

const DAY_MS = 86_400_000;
const root = realpathSync(mkdtempSync(join(tmpdir(), "csh-refine-diagnose-steps-")));
const home = join(root, "home");
const repo = join(root, "repo");
// Built from nothing, so no provider key or base URL comes in from the shell that runs the tests.
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: home,
  USERPROFILE: home,
  LOCALAPPDATA: join(home, "AppData", "Local"),
  CODING_SH_HOME: join(home, ".coding.sh"),
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  NO_COLOR: "1",
  CODING_SH_NO_UPDATE_CHECK: "1",
  CODING_SH_NO_AUTO_INGEST: "1",
};
// A key, and a base URL where nothing listens: a call that slipped through fails instead of reaching a model.
const keyed: NodeJS.ProcessEnv = { ...env, ANTHROPIC_API_KEY: "test", ANTHROPIC_BASE_URL: "http://127.0.0.1:9" };

const session = (id: string, agent: string, daysAgo: number): Session => ({
  id,
  agent,
  startedAt: Date.now() - daysAgo * DAY_MS,
  endedAt: Date.now() - daysAgo * DAY_MS + 60_000,
  cwd: repo,
  repo: { root: repo, head: "abc123" },
  title: `Task ${id}`,
  flags: [],
  stats: { events: 4, turns: 1, toolCalls: 2, toolErrors: 0, filesChanged: 1 },
});

before(async () => {
  mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo, env }).status, 0);
  const { openContext } = await import("../../src/core/context.ts");
  const ctx = await openContext({ env, cwd: repo });
  try {
    await ctx.index.upsertSession(session("sess-codex-1", "codex", 40));
    await ctx.index.upsertSession(session("sess-codex-2", "codex", 41));
    await ctx.index.upsertSession(session("sess-claude-1", "claude-code", 42));
  } finally {
    await ctx.close();
  }
});
after(() => rmSync(root, { recursive: true, force: true }));

function cli(e: NodeJS.ProcessEnv, args: readonly string[]) {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { cwd: repo, env: e, encoding: "utf8", timeout: 120_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** The command under the step whose label starts with `label` (Output.next prints it on the next line). */
function step(stderr: string, label: string): string | undefined {
  const lines = stderr.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim().startsWith(label));
  return at === -1 ? undefined : lines[at + 1]?.trim();
}

describe("refine diagnose next steps", () => {
  it("after a stop at the token budget, run again is the command as typed and the rerun finds the same sessions", () => {
    const args = ["refine", "diagnose", "--repo", "all", "--since", "60d", "--budget-tokens", "1", "--provider", "anthropic"];
    const r = cli(keyed, args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /3 sessions left over the token budget; run again to continue/);
    assert.equal(step(r.stderr, "3 sessions left over the token budget"), cliCommand(keyed, args));

    // The step, run again (with --json to read it): the same window and scope, so the same sessions are left.
    const again = cli(keyed, [...args, "--json"]);
    assert.equal(again.status, 0, again.stderr);
    const doc = JSON.parse(again.stdout) as { pending: string[]; calls: { calls: number } };
    assert.deepEqual([...doc.pending].sort(), ["sess-claude-1", "sess-codex-1", "sess-codex-2"]);
    assert.equal(doc.calls.calls, 0);
  });

  it("the $0 plan step keeps the window and scope and adds --provider claude-code", () => {
    const r = cli(env, ["refine", "diagnose", "--repo", "all", "--since", "60d", "--agent", "codex"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /sess-codex-1/);
    assert.doesNotMatch(r.stdout, /sess-claude-1/);
    assert.equal(step(r.stderr, "Set ANTHROPIC_API_KEY or OPENAI_API_KEY"), cliCommand(env, ["refine", "diagnose", "--repo", "all", "--since", "60d", "--agent", "codex", "--provider", "claude-code"]));
  });

  it("after --dry-run with a key set, the step runs the same command without --dry-run", () => {
    const r = cli(keyed, ["refine", "diagnose", "--repo", "all", "--since", "60d", "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(step(r.stderr, "Run it"), cliCommand(keyed, ["refine", "diagnose", "--repo", "all", "--since", "60d"]));
    assert.doesNotMatch(r.stderr, /ANTHROPIC_API_KEY/);
  });

  it("after --dry-run with no key, the step drops --dry-run and adds --provider claude-code", () => {
    const r = cli(env, ["refine", "diagnose", "--repo", "all", "--since", "60d", "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(step(r.stderr, "Set ANTHROPIC_API_KEY or OPENAI_API_KEY"), cliCommand(env, ["refine", "diagnose", "--repo", "all", "--since", "60d", "--provider", "claude-code"]));
  });

  it("with no session, Look further back goes further back than --since and keeps --agent; --repo all gets no every-repo step", () => {
    const r = cli(env, ["refine", "diagnose", "--since", "120d", "--agent", "gemini", "--repo", "all"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /No session to diagnose/);
    const wider = widerSince(parseSince("120d"));
    assert.equal(wider, "240d");
    assert.equal(step(r.stderr, "Look further back"), cliCommand(env, ["refine", "diagnose", "--agent", "gemini", "--repo", "all", "--since", wider]));
    assert.equal(step(r.stderr, "Or look in every repo"), undefined);
  });

  it("with no session in this repo, the every-repo step keeps --since and --agent", () => {
    const r = cli(env, ["refine", "diagnose", "--since", "120d", "--agent", "gemini"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(step(r.stderr, "Look further back"), cliCommand(env, ["refine", "diagnose", "--agent", "gemini", "--since", "240d"]));
    assert.equal(step(r.stderr, "Or look in every repo"), cliCommand(env, ["refine", "diagnose", "--since", "120d", "--agent", "gemini", "--repo", "all"]));
  });

  it("when --max-sessions leaves sessions out, the plan and the run say how many matched and the step covers them all", () => {
    const args = ["refine", "diagnose", "--repo", "all", "--since", "60d", "--max-sessions", "2"];
    const r = cli(env, args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /2 of 3 sessions \(newest first, --max-sessions 2\)/);
    assert.equal(step(r.stderr, "Diagnose all 3"), cliCommand(env, ["refine", "diagnose", "--repo", "all", "--since", "60d", "--max-sessions", "3"]));

    const plan = cli(env, [...args, "--json"]);
    assert.equal(plan.status, 0, plan.stderr);
    const p = JSON.parse(plan.stdout) as { plan: boolean; sessions: unknown[]; matched?: number };
    assert.equal(p.sessions.length, 2);
    assert.equal(p.matched, 3);

    // A run that stops at the token budget makes no call, and still counts what the cut left out.
    const run = cli(keyed, [...args, "--budget-tokens", "1", "--provider", "anthropic", "--json"]);
    assert.equal(run.status, 0, run.stderr);
    const d = JSON.parse(run.stdout) as { pending: string[]; matched?: number; calls: { calls: number } };
    assert.equal(d.pending.length, 2);
    assert.equal(d.matched, 3);
    assert.equal(d.calls.calls, 0);

    // Room for every session: no count and no step.
    const all = cli(env, ["refine", "diagnose", "--repo", "all", "--since", "60d", "--max-sessions", "3"]);
    assert.equal(all.status, 0, all.stderr);
    assert.doesNotMatch(all.stderr, / of 3 sessions/);
    assert.equal(step(all.stderr, "Diagnose all"), undefined);
    const allJson = JSON.parse(cli(env, ["refine", "diagnose", "--repo", "all", "--since", "60d", "--max-sessions", "3", "--json"]).stdout) as Record<string, unknown>;
    assert.equal("matched" in allJson, false);
  });

  it("run in-process with no command line, the step is the command built from its flags", async () => {
    const { refineDiagnose } = await import("../../src/cli/commands/refine-diagnose.ts");
    const { Output } = await import("../../src/cli/output.ts");
    let err = "";
    const out = new Output({ env, noColor: true, stdout: { write: () => true }, stderr: { write: (s: string) => ((err += s), true) } });
    const code = await refineDiagnose({ action: "diagnose", flags: { since: "60d", repo: "all", agent: ["codex"] }, positionals: [], rest: [], out, env, cwd: repo, debug: false, signal: new AbortController().signal });
    assert.equal(code, 0, err);
    assert.equal(step(err, "Set ANTHROPIC_API_KEY or OPENAI_API_KEY"), cliCommand(env, ["refine", "diagnose", "--since", "60d", "--repo", "all", "--agent", "codex", "--provider", "claude-code"]));
  });
});
