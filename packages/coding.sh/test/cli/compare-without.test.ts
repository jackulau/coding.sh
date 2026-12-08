// `coding.sh compare <bundle> --without <path>` (Z-9): one-command ablation.
// A fake `wrapper` agent fixes the bug only when the pdf skill is in its work
// dir and counts its runs, so both arms run on every task and the skill's
// effect is +100 pp. Runs the CLI with a temp HOME.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { which } from "../../src/adapters/_shared/detect.ts";
import * as compare from "../../src/cli/commands/compare.ts";
import { cliCommand, nextStepBin } from "../../src/cli/next-steps.ts";
import { pathOf } from "../_bin.ts";
import { posixShell } from "../../src/core/spawn.ts";
import { CLI } from "../_cli.ts";
import { runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const gitBin = which("git") ?? "";
let root = "";
let home = "";
let repo = "";
let env: Record<string, string> = {};

function cli(args: string[], cwd = home) {
  return spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env, cwd, encoding: "utf8", timeout: 60_000 });
}

before(() => {
  if (!gitBin) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), "csh-without-")));
  home = join(root, "home");
  repo = join(root, "repo");
  for (const d of [home, repo, join(root, "tmp")]) mkdirSync(d);
  env = {
    HOME: home,
    USERPROFILE: home,
    CODING_SH_HOME: join(home, ".coding.sh"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    // The verifier runs in sh; on Windows that is Git's bash, which may not sit next to the git on PATH.
    PATH: pathOf(dirname(process.execPath), dirname(gitBin), process.platform === "win32" ? dirname(posixShell() ?? "") : undefined, "/usr/bin", "/bin"),
    TMPDIR: join(root, "tmp"),
    NO_COLOR: "1",
    CODING_SH_NO_UPDATE_CHECK: "1",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  writeFileSync(join(repo, "sum.js"), "module.exports = (a, b) => a - b;\n");
  writeFileSync(join(repo, "test.js"), 'if (require("./sum.js")(2, 3) !== 5) process.exit(1);\n');
  const git = (...a: string[]) => assert.equal(spawnSync(gitBin, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, env }).status, 0, a.join(" "));
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  // Source session → task (start = the buggy repo), then put the repo back.
  const fix = 'require("fs").writeFileSync("sum.js","module.exports=(a,b)=>a+b;\\n")';
  assert.equal(cli(["run", "--", process.execPath, "-e", fix], repo).status, 0);
  const t = cli(["eval", "new", "latest", "--name", "sum", "--verifier", "node test.js", "--instruction", "make sum add", "--tag", "suite:sum", "--json"], repo);
  assert.equal(t.status, 0, t.stdout + t.stderr);
  git("checkout", "-q", "sum.js");

  // The fake agent: fixes sum.js only when the skill was applied, logs every run.
  writeFileSync(
    join(root, "agent.mjs"),
    `import {appendFileSync, existsSync, writeFileSync} from "node:fs";
const skill = existsSync(".claude/skills/pdf/SKILL.md");
appendFileSync(${JSON.stringify(join(root, "runs.log"))}, (skill ? "with" : "without") + (existsSync("AGENTS.md") ? "+agents" : "") + "\\n");
if (skill) writeFileSync("sum.js", "module.exports = (a, b) => a + b;\\n");
`,
  );
  const h = join(root, "harness");
  mkdirSync(join(h, ".claude/skills/pdf"), { recursive: true });
  writeFileSync(join(h, ".claude/skills/pdf/SKILL.md"), "fix the sum\n");
  writeFileSync(join(h, ".claude/skills/pdf/forms.md"), "forms\n");
  writeFileSync(join(h, "AGENTS.md"), "be brief\n");
  writeFileSync(join(h, "harness.toml"), `name = "base"\nagent = "wrapper"\nflags = ${JSON.stringify([process.execPath, join(root, "agent.mjs")])}\ninclude = [".claude/**", "AGENTS.md"]\n`);
  const snap = cli(["harness", "snapshot", "--file", join(h, "harness.toml"), "--json"]);
  assert.equal(snap.status, 0, snap.stdout + snap.stderr);
});
after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("compare --without", () => {
  it("runs A and A-without-the-skill on every task and reports the skill's effect", (t) => {
    if (!gitBin) return t.skip("needs git");
    const r = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--k", "2", "--yes", "--json"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { report } = JSON.parse(r.stdout) as { report: { baseline: { passes: number; runs: number }; candidate: { passes: number; runs: number; name: string }; ablation: { paths: string[]; dropped: string[]; unmatched: string[]; effect: { mean: number } }; anatomy?: unknown } };
    assert.deepEqual(report.ablation.paths, [".claude/skills/pdf"]);
    assert.deepEqual(report.ablation.dropped, [".claude/skills/pdf/SKILL.md", ".claude/skills/pdf/forms.md"]);
    assert.deepEqual(report.ablation.unmatched, []);
    assert.equal(report.ablation.effect.mean, 1);
    assert.deepEqual([report.baseline.passes, report.baseline.runs, report.candidate.passes, report.candidate.runs], [2, 2, 0, 2]);
    assert.equal(report.candidate.name, "base-without-claude-skills-pdf");
    assert.ok(report.anatomy, "k=2 carries the failure anatomy");
    const log = readFileSync(join(root, "runs.log"), "utf8").trim().split("\n").sort();
    assert.deepEqual(log, ["with+agents", "with+agents", "without+agents", "without+agents"], "both arms ran on every attempt; AGENTS.md kept");

    // A second run finds the stored ablation instead of adding another bundle.
    const text = cli(["compare", "base", "--without", ".claude/skills/pdf/", "-t", "sum", "--yes"]);
    assert.equal(text.status, 0, text.stdout + text.stderr);
    assert.match(text.stdout, /^A = base · B = base without \.claude\/skills\/pdf \(2 files dropped\)$/m);
    assert.match(text.stdout, /^effect of \.claude\/skills\/pdf = A − B: \+100\.0 pp/m);
    const list = JSON.parse(cli(["harness", "list", "--json"]).stdout) as { bundles: { name: string }[] };
    assert.deepEqual(list.bundles.map((b) => b.name).sort(), ["base", "base-without-claude-skills-pdf"]);
  });

  it("--gate: one loss holds (exit 1), the --experiment path gives the same gate, a lenient gate accepts (exit 0)", (t) => {
    if (!gitBin) return t.skip("needs git");
    const live = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--yes", "--gate", "--json"]);
    assert.equal(live.status, 1, live.stdout + live.stderr);
    const { experimentId, report } = JSON.parse(live.stdout) as { experimentId: string; report: { gate: { decision: string; verdict: string; lost: string[]; losses: number; solved: number } } };
    assert.deepEqual([report.gate.decision, report.gate.verdict, report.gate.losses, report.gate.solved], ["abstain", "hold", 1, 1]);
    assert.equal(report.gate.lost.length, 1);

    const again = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--gate", "--json"]);
    assert.equal(again.status, 1, again.stdout + again.stderr);
    assert.deepEqual((JSON.parse(again.stdout) as { report: { gate: unknown } }).report.gate, report.gate);

    const text = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--gate"]);
    assert.equal(text.status, 1);
    // One loss is within chance: no evidence that dropping the skill helps.
    assert.match(text.stdout, /^drop-it gate: Keep it: not enough evidence that dropping \.claude\/skills\/pdf helps \(B wins 0, loses 1\)$/m);

    // Arms swapped (B = base, which keeps the skill) with a lenient gate: one win is enough.
    const swapped = cli(["compare", "base-without-claude-skills-pdf", "base", "--experiment", experimentId, "--gate", "--lambda", "1", "--gate-alpha", "1", "--tau", "1"]);
    assert.equal(swapped.status, 0, swapped.stdout + swapped.stderr);
    assert.match(swapped.stdout, /^gate: Ship it: B wins 1 task, loses 0$/m);

    // No --gate: no gate key, exit 0.
    const plain = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--json"]);
    assert.equal(plain.status, 0);
    assert.equal("gate" in (JSON.parse(plain.stdout) as { report: object }).report, false);
  });

  it("--gate --by <tag-prefix>: per-suite gate on --experiment re-analysis; bad --by is a usage error before any run (AB-2)", (t) => {
    if (!gitBin) return t.skip("needs git");
    const live = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--yes", "--gate", "--json"]);
    assert.equal(live.status, 1, live.stdout + live.stderr);
    const { experimentId } = JSON.parse(live.stdout) as { experimentId: string };

    const by = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--gate", "--by", "suite:", "--json"]);
    assert.equal(by.status, 1, by.stdout + by.stderr);
    const gate = (JSON.parse(by.stdout) as { report: { gate: { verdict: string; reasons: string[]; blockedBy: string[]; strata: { group: string; tasks: number; lost: string[]; gate: { verdict: string } }[] } } }).report.gate;
    assert.deepEqual(gate.blockedBy, ["suite:sum"]);
    assert.ok(gate.reasons.includes("stratum-regression"));
    assert.deepEqual(
      gate.strata.map((s) => [s.group, s.tasks, s.lost.length, s.gate.verdict]),
      [["suite:sum", 1, 1, "dont-ship"]],
    );
    const text = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--gate", "--by", "suite:"]);
    assert.match(text.stdout, /^drop-it gate: Keep it: dropping \.claude\/skills\/pdf breaks 1 of 1 suite:sum task A solved$/m);
    assert.match(text.stdout, /^ {14}suite:sum {2}Don't ship: B breaks 1 task A solved$/m);

    // Swapped arms with a lenient gate: the suite ships too, exit 0.
    const swapped = cli(["compare", "base-without-claude-skills-pdf", "base", "--experiment", experimentId, "--gate", "--lambda", "1", "--gate-alpha", "1", "--tau", "1", "--by", "suite:"]);
    assert.equal(swapped.status, 0, swapped.stdout + swapped.stderr);
    assert.match(swapped.stdout, /^ {6}suite:sum {2}Ship it: B wins 1 task, loses 0$/m);

    const runs = () => readFileSync(join(root, "runs.log"), "utf8").split("\n").length;
    const before = runs();
    const noGate = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--yes", "--by", "suite:"]);
    assert.equal(noGate.status, 2, noGate.stdout + noGate.stderr);
    assert.match(noGate.stderr, /--by needs --gate/);
    const unknown = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--yes", "--gate", "--by", "lang:"]);
    assert.equal(unknown.status, 2, unknown.stdout + unknown.stderr);
    assert.match(unknown.stderr, /--by lang:: no task has a tag starting with it; prefixes seen: agent:, from-session, suite:/);
    const reanalysis = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--gate", "--by", "lang:"]);
    assert.equal(reanalysis.status, 2);
    assert.equal(runs(), before, "no agent ran");
  });

  it("--promote without cost or tokens: exit 1, a warning, no report.pareto, the reason in notes (AA-18)", (t) => {
    if (!gitBin) return t.skip("needs git");
    const live = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--yes", "--promote", "--eps-c", "inf", "--json"]);
    assert.equal(live.status, 1, live.stdout + live.stderr);
    const { experimentId, report } = JSON.parse(live.stdout) as { experimentId: string; report: { pareto?: unknown; notes: string[] } };
    assert.equal(report.pareto, undefined);
    assert.ok(report.notes.includes("pareto gate needs cost or tokens on >=80% of runs per arm"));
    const text = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--promote"]);
    assert.equal(text.status, 1);
    assert.match(text.stderr, /--promote: pareto gate needs cost or tokens on >=80% of runs per arm, so nothing is promoted/);
    // Without --promote the same runs exit 0 and carry no note.
    const plain = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--json"]);
    assert.equal(plain.status, 0);
    assert.ok(!(JSON.parse(plain.stdout) as { report: { notes: string[] } }).report.notes.some((n) => n.startsWith("pareto")));
  });

  it("one-item gate: shown for a dropped skill, RERUN without traces, --item-gate exits 1, --no-item-gate hides it (AA-2)", (t) => {
    if (!gitBin) return t.skip("needs git");
    const live = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--yes", "--json"]);
    assert.equal(live.status, 0, live.stdout + live.stderr);
    const { experimentId, report } = JSON.parse(live.stdout) as {
      experimentId: string;
      report: { itemGate: { verdict: string; mode: string; item: { path: string; kind: string }; reasons: string[]; f: { rollouts: number } } };
    };
    const g = report.itemGate;
    assert.deepEqual([g.verdict, g.mode, g.item.path, g.item.kind], ["RERUN", "remove", ".claude/skills/pdf/SKILL.md", "skill"]);
    assert.ok(g.reasons.some((r) => r.startsWith("exposure unknown on 1 of 1 baseline rollouts")), g.reasons.join("; "));

    const text = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId]);
    assert.equal(text.status, 0, text.stdout + text.stderr);
    assert.match(text.stdout, /^item gate k=1 τ=\.34 m=2: RERUN · G=0 net 0 runs D=0 fired 0\/1 · S=0 tasks$/m);
    assert.match(text.stdout, /^ {10}B removes skill \.claude\/skills\/pdf\/SKILL\.md$/m);

    const forced = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--item-gate"]);
    assert.equal(forced.status, 1, forced.stdout + forced.stderr);

    const hidden = cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--no-item-gate", "--json"]);
    assert.equal(hidden.status, 0);
    assert.equal("itemGate" in (JSON.parse(hidden.stdout) as { report: object }).report, false);
    assert.doesNotMatch(cli(["compare", "base", "--without", ".claude/skills/pdf", "--experiment", experimentId, "--no-item-gate"]).stdout, /item gate/);

    // Not an instruction item: no gate, and --item-gate is a usage error before any run.
    const notItem = cli(["compare", "base", "--without", "test.js", "-t", "sum", "--yes", "--item-gate"]);
    assert.equal(notItem.status, 2, notItem.stdout + notItem.stderr);
    assert.match(notItem.stderr, /--item-gate needs B to add or remove exactly one rule, skill or context file/);
  });

  it("--gamma, --eps-q, --eps-c and --draws need --promote; bad values are usage errors before any run", (t) => {
    if (!gitBin) return t.skip("needs git");
    for (const args of [["--gamma", "0.8"], ["--eps-q", "0"], ["--eps-c", "inf"], ["--draws", "500"], ["--promote", "--gamma", "0"], ["--promote", "--eps-c", "x"], ["--promote", "--draws", "5"]]) {
      const r = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--yes", ...args]);
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    }
  });

  it("--lambda, --gate-alpha and --tau need --gate; bad values are usage errors before any run", (t) => {
    if (!gitBin) return t.skip("needs git");
    for (const args of [["--lambda", "1"], ["--gate-alpha", "0.1"], ["--tau", "0"], ["--gate", "--lambda", "0.5"], ["--gate", "--gate-alpha", "0"], ["--gate", "--tau", "2"]]) {
      const r = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--yes", ...args]);
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    }
  });

  it("warns on a path only in the task repo; refuses one that is nowhere, and a second bundle", (t) => {
    if (!gitBin) return t.skip("needs git");
    const repoOnly = cli(["compare", "base", "--without", "test.js", "-t", "sum", "--yes"]);
    assert.equal(repoOnly.status, 0, repoOnly.stdout + repoOnly.stderr);
    assert.match(repoOnly.stderr, /--without test\.js: not in bundle base; it is only removed from each task's repo/);

    const nowhere = cli(["compare", "base", "--without", "nope.md", "-t", "sum", "--yes", "--json"]);
    assert.equal(nowhere.status, 2, nowhere.stdout + nowhere.stderr);
    assert.match(nowhere.stderr, /nothing to ablate/);

    const two = cli(["compare", "base", "base", "--without", "AGENTS.md", "--json"]);
    assert.equal(two.status, 2, two.stdout + two.stderr);
    const one = cli(["compare", "base", "--json"]);
    assert.equal(one.status, 2, one.stdout + one.stderr);
  });
});

describe("compare --reuse (X-16)", () => {
  it("--reuse baseline copies A's finished runs, runs only B, and says the arms were not interleaved; --dry-run counts first", (t) => {
    if (!gitBin) return t.skip("needs git");
    const log = () => readFileSync(join(root, "runs.log"), "utf8").trim().split("\n");
    // A fresh A run (k=2) that later comparisons can reuse.
    const first = cli(["compare", "base", "--without", ".claude/skills/pdf", "-t", "sum", "--k", "2", "--yes", "--json"]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const before = log().length;

    const dry = cli(["compare", "base", "--without", "AGENTS.md", "-t", "sum", "--k", "2", "--reuse", "baseline", "--dry-run", "--json"]);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    const plan = JSON.parse(dry.stdout) as { dryRun: boolean; runs: number; toRun: number; baseline: { reused: number; toRun: number }; candidate: { reused: number; toRun: number }; unknownVersion?: string[] };
    assert.deepEqual([plan.runs, plan.toRun, plan.baseline.reused, plan.baseline.toRun, plan.candidate.reused, plan.candidate.toRun], [4, 2, 2, 0, 0, 2]);
    assert.deepEqual(plan.unknownVersion, ["wrapper"], "the wrapper agent reports no version");
    const dryText = cli(["compare", "base", "--without", "AGENTS.md", "-t", "sum", "--k", "2", "--reuse", "baseline", "--dry-run"]);
    assert.match(dryText.stdout, /^dry run: 4 runs \(1 task x 2 arms x 2\), 2 reused, 2 to run$/m);
    assert.match(dryText.stderr, /agent version unknown for wrapper/);
    assert.equal(log().length, before, "--dry-run runs nothing");

    const r = cli(["compare", "base", "--without", "AGENTS.md", "-t", "sum", "--k", "2", "--reuse", "baseline", "--yes", "--json"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(log().slice(before), ["with", "with"], "only B (no AGENTS.md) ran");
    const { experimentId, report } = JSON.parse(r.stdout) as { experimentId: string; report: { reused: { baseline: number; candidate: number }; baseline: { runs: number; passes: number }; notes: string[] } };
    assert.deepEqual(report.reused, { baseline: 2, candidate: 0 });
    assert.deepEqual([report.baseline.runs, report.baseline.passes], [2, 2]);
    assert.ok(report.notes.some((n) => /^reused runs from earlier comparisons \(baseline 2\/2\).*not balanced/.test(n)), report.notes.join("\n"));
    assert.ok(report.notes.includes("agent version unknown for wrapper: a reused run may come from another version of the agent"));
    const again = cli(["compare", "base", "--without", "AGENTS.md", "--experiment", experimentId, "--json"]);
    assert.deepEqual((JSON.parse(again.stdout) as { report: { reused: unknown; baseline: { runs: number } } }).report.reused, { baseline: 2, candidate: 0 }, "--experiment sees the copies");

    const plain = cli(["compare", "base", "--without", "AGENTS.md", "-t", "sum", "--k", "2", "--yes", "--json"]);
    assert.equal(plain.status, 0, plain.stdout + plain.stderr);
    assert.equal(log().length, before + 6, "--reuse none (the default) runs both arms");
    assert.equal((JSON.parse(plain.stdout) as { report: { reused?: unknown } }).report.reused, undefined);

    for (const bad of [["--reuse", "all"], ["--reuse-max-age", "7d"], ["--reuse", "baseline", "--reuse-max-age", "soon"], ["--experiment", experimentId, "--reuse", "baseline"]]) {
      const u = cli(["compare", "base", "--without", "AGENTS.md", "-t", "sum", ...bad]);
      assert.equal(u.status, 2, `${bad.join(" ")}: ${u.stderr}`);
    }
    assert.equal(log().length, before + 6);
  });
});

describe("compare under npx", () => {
  it("a missing arm: the usage error names the CLI as npx runs it", async () => {
    // Started with npx: npm sets npm_command=exec.
    const sb = sandbox({ npm_command: "exec" });
    try {
      const bin = nextStepBin(sb.env);
      const none = await runCmd(compare, sb, {});
      assert.equal(none.error?.message, `Missing argument <A>. Usage: ${bin} compare <A> <B>, or ${bin} compare --experiment <ID> to re-analyse a stored comparison`);
      const one = await runCmd(compare, sb, { positionals: ["base"] });
      assert.ok(one.error?.message.startsWith(`Missing argument <B>. Usage: ${bin} compare <A> <B> (or `), one.error?.message);
    } finally {
      sb.cleanup();
    }
  });

  it("stopped before a run: the warnings name the CLI as npx runs it and quote a --without path with a space", async (t) => {
    if (!gitBin) return t.skip("needs git");
    const h = join(root, "spaced-harness");
    mkdirSync(join(h, ".claude/skills/two words"), { recursive: true });
    writeFileSync(join(h, ".claude/skills/two words/SKILL.md"), "fix the sum\n");
    writeFileSync(join(h, "harness.toml"), `name = "spaced"\nagent = "wrapper"\nflags = ${JSON.stringify([process.execPath, join(root, "agent.mjs")])}\ninclude = [".claude/**"]\n`);
    const snap = cli(["harness", "snapshot", "--file", join(h, "harness.toml"), "--json"]);
    assert.equal(snap.status, 0, snap.stdout + snap.stderr);
    // Started with npx (npm sets npm_command=exec). A file where the hook bin folder goes: the bin can't be written.
    const e: Record<string, string> = { ...env, npm_command: "exec", CODING_SH_NO_AUTO_INGEST: "1", CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex") };
    const sb: Sandbox = { root, env: e, seed: async () => {}, cleanup: () => {} };
    const bin = join(e.CODING_SH_HOME!, "bin");
    const aside = `${bin}.aside`;
    if (existsSync(bin)) renameSync(bin, aside);
    writeFileSync(bin, "");
    // Ctrl-C before the first run: the comparison stops with no run started.
    const ac = new AbortController();
    ac.abort();
    try {
      const r = await runCmd(compare, sb, { positionals: ["spaced"], flags: { without: ".claude/skills/two words", task: "sum", yes: true }, signal: ac.signal });
      assert.equal(r.error, undefined, r.error?.message);
      assert.equal(r.code, 1, r.stderr);
      assert.ok(r.stderr.includes(`Run \`${nextStepBin(e)} init\` first.`), r.stderr);
      const id = /--experiment (\S+)/.exec(r.stderr)?.[1];
      assert.ok(id, r.stderr);
      assert.ok(r.stderr.includes(`Cancelled after 0/2 runs; no comparison yet. Analyse the stored runs: ${cliCommand(e, ["compare", "spaced", "--without", ".claude/skills/two words", "--experiment", id])}\n`), r.stderr);
    } finally {
      rmSync(bin, { force: true });
      if (existsSync(aside)) renameSync(aside, bin);
    }
  });
});
