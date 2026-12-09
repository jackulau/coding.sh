// `coding.sh refine run|test --suite`: the climb edits the file the suite's agent loads. Before,
// it took AGENTS.md first whatever the agent, so a Claude Code climb in a repo with AGENTS.md
// and no `@AGENTS.md` import in CLAUDE.md compared two arms the agent saw as the same, and
// reported the noise as an effect. No agent runs here: every command is a dry run or a refusal.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { which } from "../../src/adapters/_shared/detect.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { posixShell } from "../../src/core/spawn.ts";
import { pathOf } from "../_bin.ts";
import { CLI } from "../_cli.ts";

const gitBin = which("git") ?? "";

let root = "";
let env: Record<string, string> = {};

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "csh-refine-target-")));
  const home = join(root, "home");
  mkdirSync(home);
  env = {
    HOME: home,
    USERPROFILE: home,
    CODING_SH_HOME: join(home, ".coding.sh"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    // Node, git (task import) and a shell only: no agent CLI is found, so none is started.
    PATH: pathOf(dirname(process.execPath), gitBin ? dirname(gitBin) : undefined, process.platform === "win32" ? dirname(posixShell() ?? "") : undefined, "/usr/bin", "/bin"),
    NO_COLOR: "1",
    CODING_SH_NO_UPDATE_CHECK: "1",
  };
});
after(() => rmSync(root, { recursive: true, force: true }));

/** A repo with these instruction files and a suite (`chores`, 6 tasks unless given) run by `agent`. */
function repo(name: string, agent: string, files: Record<string, string>, suiteName = "chores", tasks = 6): string {
  const dir = join(root, name);
  mkdirSync(dir);
  for (const [p, text] of Object.entries(files)) writeFileSync(join(dir, p), text);
  const suite = join(dir, "evals", suiteName);
  mkdirSync(suite, { recursive: true });
  writeFileSync(join(suite, "suite.json"), JSON.stringify({ name: suiteName, purpose: "regression", trials: 2, tasks: "tasks", agent }));
  for (let i = 0; i < tasks; i++) {
    const t = join(suite, "tasks", `chore-${i}`);
    mkdirSync(t, { recursive: true });
    writeFileSync(join(t, "task.json"), JSON.stringify({ name: `chore-${i}`, verifier: { command: "true" } }));
    writeFileSync(join(t, "instruction.md"), `Do chore ${i}.\n`);
  }
  return dir;
}

function cli(cwd: string, args: string[]) {
  return spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env, cwd, encoding: "utf8", timeout: 120_000 });
}

function plan(cwd: string, extra: string[] = []) {
  const r = cli(cwd, ["refine", "run", "--suite", "chores", "--dry-run", "--json", ...extra]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout) as { target: string; agent: string; targetLoad: string | null; newFile?: boolean };
}

const RULES = "# Rules\nRun npm test.\n";

describe("refine --suite: the target file", { skip: !gitBin && "needs git" }, () => {
  it("a Claude Code suite in a repo with AGENTS.md only edits CLAUDE.md, and refuses AGENTS.md", () => {
    const dir = repo("agents-only", "claude-code", { "AGENTS.md": RULES });
    const p = plan(dir);
    assert.deepEqual([p.target, p.agent, p.targetLoad, p.newFile], ["CLAUDE.md", "claude-code", "direct", true]);
    const text = cli(dir, ["refine", "run", "--suite", "chores", "--dry-run"]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /add to CLAUDE\.md \(new file\) \(Claude Code loads it\)/, "the proposer starts from an empty file, and the plan says so");

    // A cut has no CLAUDE.md to cut: refused in the dry run already, with a way forward that runs.
    const cut = cli(dir, ["refine", "run", "--suite", "chores", "--objective", "cost", "--dry-run", "--json"]);
    assert.equal(cut.status, 2, cut.stdout + cut.stderr);
    const cutErr = JSON.parse(cut.stderr.trim().split("\n").pop()!) as { reason: string; message: string; next: string[] };
    assert.equal(cutErr.reason, "not_found");
    assert.match(cutErr.message, /loads CLAUDE\.md, and this repo has none, so a cut has nothing to cut/);
    assert.match(cutErr.message, /add a CLAUDE\.md with the line `@AGENTS\.md`; or climb with --objective pass/);
    assert.match(cutErr.next.join("\n"), /refine run --suite chores --objective pass/);
    assert.doesNotMatch(cutErr.next.join("\n"), /--target AGENTS\.md/, "no suggestion the climb then refuses");

    const given = cli(dir, ["refine", "run", "--suite", "chores", "--target", "AGENTS.md", "--dry-run", "--json"]);
    assert.equal(given.status, 2, given.stdout + given.stderr);
    const err = JSON.parse(given.stderr.trim().split("\n").pop()!) as { reason: string; message: string };
    assert.equal(err.reason, "no_arm_difference");
    assert.match(err.message, /Claude Code \(the agent of suite chores\) does not load AGENTS\.md/);
    assert.match(err.message, /add a line `@AGENTS\.md` to CLAUDE\.md/);

    // A drafted AGENTS.md is the same A/A test: refused before any run.
    mkdirSync(join(dir, "drafts"));
    writeFileSync(join(dir, "drafts", "AGENTS.md"), `${RULES}Read the README first.\n`);
    const test = cli(dir, ["refine", "test", "drafts/AGENTS.md", "--suite", "chores", "--dry-run", "--json"]);
    assert.equal(test.status, 2, test.stdout + test.stderr);
    assert.match(test.stderr, /does not load AGENTS\.md, so the candidate would run with the same files as the base/);
  });

  it("a Claude Code suite edits AGENTS.md when CLAUDE.md imports it", () => {
    const dir = repo("imports", "claude-code", { "AGENTS.md": RULES, "CLAUDE.md": "@AGENTS.md\n" });
    const p = plan(dir);
    assert.deepEqual([p.target, p.targetLoad, p.newFile], ["AGENTS.md", "import", false]);
    assert.deepEqual([plan(dir, ["--target", "AGENTS.md"]).target], ["AGENTS.md"], "an imported --target is allowed");
  });

  it("counts an @AGENTS.md import in CLAUDE.local.md, which the arm run loads too", () => {
    const dir = repo("local-import", "claude-code", { "AGENTS.md": RULES, "CLAUDE.local.md": "@AGENTS.md\n" });
    const p = plan(dir, ["--target", "AGENTS.md"]);
    assert.deepEqual([p.target, p.targetLoad], ["AGENTS.md", "import"]);
    assert.equal(plan(dir).target, "AGENTS.md");
  });

  it("a Codex suite edits AGENTS.md and refuses CLAUDE.md", () => {
    const dir = repo("codex", "codex", { "CLAUDE.md": RULES });
    const p = plan(dir);
    assert.deepEqual([p.target, p.agent, p.targetLoad], ["AGENTS.md", "codex", "direct"]);
    const given = cli(dir, ["refine", "run", "--suite", "chores", "--target", "CLAUDE.md", "--dry-run"]);
    assert.equal(given.status, 2, given.stdout + given.stderr);
    assert.match(given.stderr, /Codex \(the agent of suite chores\) does not load CLAUDE\.md/);
  });

  it("a refusal's command quotes a suite name the shell would split", () => {
    const dir = repo("spaced", "claude-code", { "AGENTS.md": RULES }, "my chores", 3);
    const lastErr = (r: ReturnType<typeof cli>) => JSON.parse(r.stderr.trim().split("\n").pop()!) as { next: string[] };
    // 3 tasks can keep nothing, so --until-plateau is refused with a dry run to try instead.
    const plateau = cli(dir, ["refine", "run", "--suite", "my chores", "--until-plateau", "--dry-run", "--json"]);
    assert.equal(plateau.status, 2, plateau.stdout + plateau.stderr);
    assert.ok(lastErr(plateau).next.includes(cliCommand(env, ["refine", "run", "--suite", "my chores", "--dry-run"])), plateau.stderr);
    const cut = cli(dir, ["refine", "run", "--suite", "my chores", "--objective", "cost", "--dry-run", "--json"]);
    assert.equal(cut.status, 2, cut.stdout + cut.stderr);
    assert.ok(lastErr(cut).next.includes(cliCommand(env, ["refine", "run", "--suite", "my chores", "--objective", "pass"])), cut.stderr);
  });
});
