// `coding.sh refine distill` end to end through the CLI with a temp
// HOME: an experiment's runs seeded into the store, and a fake `claude` on PATH
// that writes out/SKILL.md (or not) in its working directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import * as refineCmd from "../../src/cli/commands/refine.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import type { EvalTask, RunResult } from "../../src/core/types.ts";
import { pathOf } from "../_bin.ts";
import { putSession, sessionEvents } from "../helpers-decision.ts";
import { CLI } from "../_cli.ts";
import { runCmd, sandbox } from "./_cmd.ts";

const posix = process.platform !== "win32";
let root = "";
let home = "";
let repo = "";
let bin = "";
let env: Record<string, string> = {};

const SKILL = "---\nname: verify-first\ndescription: Use before finishing a task.\n---\n- Run the tests before you finish: 12 of 30 failing runs never ran them.\n";

function cli(args: string[], extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...env, ...extra }, cwd: repo, encoding: "utf8", timeout: 120_000 });
}

before(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "csh-refine-distill-")));
  home = join(root, "home");
  repo = join(root, "repo");
  bin = join(root, "bin");
  for (const d of [home, repo, bin, join(root, "tmp")]) mkdirSync(d);
  env = {
    HOME: home,
    USERPROFILE: home,
    CODING_SH_HOME: join(home, ".coding.sh"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    PATH: pathOf(bin, dirname(process.execPath), "/usr/bin", "/bin"),
    TMPDIR: join(root, "tmp"),
    NO_COLOR: "1",
    CODING_SH_NO_UPDATE_CHECK: "1",
    CODING_SH_HOOK_SOURCE: join(root, "hook-source.mjs"),
  };
  writeFileSync(join(root, "hook-source.mjs"), "// test hook\n");
  // The fake distiller: SKILL_MODE=write writes the skill, anything else writes nothing.
  writeFileSync(
    join(bin, "claude"),
    `#!/usr/bin/env node
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
  fs.appendFileSync(${JSON.stringify(join(root, "seen.txt"))}, process.cwd() + "\\t" + fs.existsSync("corpus/episodes.jsonl") + "\\n");
  if (process.env.SKILL_MODE === "write") fs.writeFileSync("out/SKILL.md", ${JSON.stringify(SKILL)});
  console.log(JSON.stringify({ type: "result", result: "done", total_cost_usd: 0.25, usage: { input_tokens: 10, output_tokens: 5 } }));
});
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  writeFileSync(join(repo, "CLAUDE.md"), "# Project\nUse pnpm.\n");
  const { openContext } = await import("../../src/core/context.ts");
  const ctx = await openContext({ env, cwd: repo });
  try {
    const task = (id: string, tags: string[]): EvalTask => ({ id, name: id, status: "validated", start: { repoRoot: repo, snapshot: "s", head: "h" }, instruction: "Fix it.", setup: [], verifier: { command: "true", hiddenFiles: {}, timeoutMs: 1000 }, tags, createdAt: 0 });
    for (let t = 0; t < 6; t++) await ctx.index.putTask(task(`t${t}`, []));
    await ctx.index.putTask(task("tdev", ["split:dev"]));
    const t0 = Date.now() - 3600_000;
    let k = 0;
    const put = async (exp: string, taskId: string, pass: boolean) => {
      const sid = `${exp}-s${k}`;
      await putSession(ctx.index, sessionEvents(sid, { cwd: repo, startedAt: t0 + k * 1000, runId: exp }, [["session.start", {}], ["user.message", { text: "Fix it." }], ["assistant.message", { text: pass ? "Fixed." : "Done." }]]), { runId: exp });
      const r: RunResult = { id: `${exp}_run${k}`, experimentId: exp, taskId, bundleId: "b".repeat(64), attempt: k, sessionId: sid, pass, verifierExit: pass ? 0 : 1, agent: { exitCode: 0, timedOut: false, durationMs: 100, stdoutTail: "", stderrTail: "" }, startedAt: t0 + k * 1000, endedAt: t0 + k * 1000 + 100 };
      await ctx.index.putRun(r);
      k++;
    };
    for (let i = 0; i < 30; i++) await put("exp_big", `t${i % 6}`, i >= 12);
    for (let i = 0; i < 3; i++) await put("exp_big", "tdev", false);
    for (let i = 0; i < 8; i++) await put("exp_small", `t${i % 6}`, i >= 4);
  } finally {
    await ctx.close();
  }
});
after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

const seen = () => (existsSync(join(root, "seen.txt")) ? readFileSync(join(root, "seen.txt"), "utf8").split("\n").filter(Boolean) : []);

describe("refine distill", () => {
  it("--dry-run prints the corpus counts and starts no agent", (t) => {
    if (!posix) return t.skip("the fake claude is a shebang script");
    const r = cli(["refine", "distill", "--experiment", "exp_big", "--dry-run", "--json"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const doc = JSON.parse(r.stdout) as { corpus: { episodes: number; failures: number; passRate: number; leftOut: { tasks: string[]; runs: number } }; n: number };
    assert.deepEqual([doc.corpus.episodes, doc.corpus.failures, doc.corpus.passRate, doc.corpus.leftOut], [30, 12, 0.6, { tasks: ["tdev"], runs: 3 }]);
    assert.deepEqual(seen(), []);
  });

  it("--keep-corpus with --dry-run writes nothing into the directory, and never clears one that is not a corpus", (t) => {
    if (!posix) return t.skip("the fake claude is a shebang script");
    const snapshot = (dir: string): Record<string, string> => {
      const out: Record<string, string> = {};
      const walk = (d: string) => {
        for (const e of readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(join(d, e.name)) : (out[join(d, e.name).slice(dir.length + 1)] = readFileSync(join(d, e.name), "utf8"));
      };
      walk(dir);
      return out;
    };
    // The user's own directory, with a file that happens to be named SCHEMA.md.
    const d = join(root, "mine");
    mkdirSync(join(d, ".git"), { recursive: true });
    mkdirSync(join(d, "src"));
    writeFileSync(join(d, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(d, "NOTES.md"), "x\n");
    writeFileSync(join(d, "SCHEMA.md"), "x\n");
    writeFileSync(join(d, "src", "a.js"), "x\n");
    const before = snapshot(d);
    for (const flags of [["--dry-run"], ["--yes"]]) {
      const r = cli(["refine", "distill", "--experiment", "exp_big", "--keep-corpus", d, ...flags]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /is not empty and holds no corpus/);
      assert.deepEqual(snapshot(d), before, `${flags[0]} left the directory as it was`);
    }
    // A new directory is not made by a dry run; the counts are still printed.
    const fresh = join(root, "fresh-corpus");
    const dry = cli(["refine", "distill", "--experiment", "exp_small", "--keep-corpus", fresh, "--dry-run"]);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Corpus: 8 episodes from experiment exp_small/);
    assert.match(dry.stdout, /Would refuse: the corpus has 8 episodes/);
    assert.equal(existsSync(fresh), false);
    // A real run keeps the corpus there; a later dry run of another experiment leaves it byte for byte.
    assert.equal(cli(["refine", "distill", "--experiment", "exp_small", "--keep-corpus", fresh, "--yes"]).status, 1);
    const kept = snapshot(fresh);
    assert.equal(kept["episodes.jsonl"]!.split("\n").filter(Boolean).length, 8);
    const again = cli(["refine", "distill", "--experiment", "exp_big", "--keep-corpus", fresh, "--dry-run", "--json"]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    const plan = JSON.parse(again.stdout) as { corpus: { episodes: number; dir: string } };
    assert.deepEqual([plan.corpus.episodes, plan.corpus.dir], [30, fresh]);
    assert.deepEqual(snapshot(fresh), kept);
    assert.deepEqual(readdirSync(join(root, "tmp")).filter((n) => n.startsWith("csh-distill-")), [], "the work dir is removed");
    assert.deepEqual(seen(), []);
  });

  it("refuses a corpus under 20 episodes with a next step", (t) => {
    if (!posix) return t.skip("the fake claude is a shebang script");
    const r = cli(["refine", "distill", "--experiment", "exp_small", "--yes"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /Not enough to distill from: the corpus has 8 episodes; distilling needs at least 20/);
    assert.match(r.stderr, /--min-episodes 8/);
    assert.deepEqual(seen(), []);
  });

  it("stops for approval with the command as given and --yes added, so --max-cost and --model still apply", () => {
    const r = cli(["refine", "distill", "--experiment", "exp_big", "--max-cost", "1", "--model", "m1"]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /needs confirmation from the user/);
    assert.match(r.stderr, /(?:coding\.sh|codingsh) refine distill --experiment exp_big --max-cost 1 --model m1 --yes\n/);
    assert.deepEqual(seen(), [], "no distiller started");
  });

  it("a refused experiment names your command with the bar at this corpus, so --max-cost and --model still apply", () => {
    const plan = JSON.parse(cli(["refine", "distill", "--experiment", "exp_small", "--dry-run", "--json"]).stdout) as { corpus: { episodes: number; failures: number } };
    assert.deepEqual([plan.corpus.episodes, plan.corpus.failures], [8, 4]);
    const r = cli(["refine", "distill", "--experiment", "exp_small", "--max-cost", "1", "--model", "m1"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /Not enough to distill from: the corpus has 8 episodes/);
    assert.ok(r.stderr.includes(`Run more tasks, or lower the bar:\n    ${cliCommand(env, ["refine", "distill", "--experiment", "exp_small", "--max-cost", "1", "--model", "m1", "--min-episodes", "8", "--min-failures", "4"])}\n`), r.stderr);
    assert.deepEqual(seen(), [], "no distiller started");
  });

  it("refused sessions name your command further back and in every repo, so --agent, --distiller and --max-cost still apply", () => {
    // The seeded sessions are not codex sessions: 0 episodes.
    const r = cli(["refine", "distill", "--agent", "codex", "--since", "7d", "--distiller", "codex", "--max-cost", "1"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /Not enough to distill from: the corpus has 0 episodes/);
    assert.ok(r.stderr.includes(`Look further back, or in every repo:\n    ${cliCommand(env, ["refine", "distill", "--agent", "codex", "--distiller", "codex", "--max-cost", "1", "--since", "90d", "--repo", "all"])}\n`), r.stderr);
    assert.deepEqual(seen(), [], "no distiller started");
  });

  it("refused sessions over a window of 90 days or more look twice as far back, with --repo all once", () => {
    const r = cli(["refine", "distill", "--since", "120d", "--repo", "all", "--agent", "codex"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok(r.stderr.includes(`Look further back:\n    ${cliCommand(env, ["refine", "distill", "--agent", "codex", "--since", "240d", "--repo", "all"])}\n`), r.stderr);
    assert.doesNotMatch(r.stderr, /in every repo/);
    assert.deepEqual(seen(), [], "no distiller started");
  });

  it("run in-process, the refusal step is built from the flags", async () => {
    const sb = sandbox();
    try {
      const r = await runCmd(refineCmd, sb, { action: "distill", flags: { agent: "codex", since: "7d", "max-cost": "1" } });
      assert.equal(r.error?.reason, "insufficient_data", String(r.error));
      assert.equal(r.error.next[1], cliCommand(sb.env, ["refine", "distill", "--max-cost", "1", "--agent", "codex", "--since", "90d", "--repo", "all"]));
    } finally {
      sb.cleanup();
    }
  });

  it("ledgers the skill as a proposed candidate (exit 0); a draw that writes nothing exits 1 with no entry", (t) => {
    if (!posix) return t.skip("the fake claude is a shebang script");
    const r = cli(["refine", "distill", "--experiment", "exp_big", "--yes", "--json"], { SKILL_MODE: "write" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const doc = JSON.parse(r.stdout) as { draws: { id: string; path: string; verdict: string; costUsd: number }[]; spentUsd: number };
    assert.equal(doc.draws[0]!.verdict, "proposed");
    assert.equal(doc.draws[0]!.path, ".claude/skills/verify-first/SKILL.md");
    assert.equal(doc.draws[0]!.costUsd, 0.25);
    assert.equal(seen()[0]!.split("\t")[1], "true", "the distiller saw the corpus");
    const log = JSON.parse(cli(["refine", "log", "--json"]).stdout) as { entries: { op: string; id: string; proposer: string; provenance: { corpusEpisodes: number; failures: number } }[] };
    assert.equal(log.entries.length, 1);
    assert.deepEqual([log.entries[0]!.op, log.entries[0]!.id, log.entries[0]!.proposer, log.entries[0]!.provenance.corpusEpisodes, log.entries[0]!.provenance.failures], ["propose", doc.draws[0]!.id, "distill", 30, 12]);
    assert.deepEqual(readdirSync(join(root, "tmp")).filter((n) => n.startsWith("csh-distill-")), [], "the work dir is removed");
    // refine test resolves the stored candidate (this fixture then has no decision points to test it on).
    const test = cli(["refine", "test", doc.draws[0]!.id, "--dry-run", "--json"]);
    assert.match(test.stderr, /"reason":"no_cases"/, test.stdout + test.stderr);
    assert.match(cli(["refine", "test", "r_0000000000", "--dry-run", "--json"]).stderr, /No stored candidate r_0000000000/);

    const none = cli(["refine", "distill", "--experiment", "exp_big", "--yes", "--json"]);
    assert.equal(none.status, 1, none.stdout + none.stderr);
    assert.match((JSON.parse(none.stdout) as { draws: { error: string }[] }).draws[0]!.error, /wrote no out\/SKILL\.md/);
    assert.equal((JSON.parse(cli(["refine", "log", "--json"]).stdout) as { entries: unknown[] }).entries.length, 1);
    assert.equal(existsSync(join(home, ".claude", "settings.json")), false, "the user's agent config is untouched");
  });
});
