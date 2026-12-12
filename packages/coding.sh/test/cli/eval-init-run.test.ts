// `eval init` then `eval run`, end to end through the CLI with a temp
// HOME: a cases suite answered by a command, a skill suite still holding its
// TODO prompts, and a hand-written repo-task suite run by a fake agent (the
// "wrapper" agent from a harness bundle) with a `judge grade` verifier.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { which } from "../../src/adapters/_shared/detect.ts";
import { commandsForShell } from "../../src/cli/commands/eval.ts";
import { cliCommand, nextStepBin } from "../../src/cli/next-steps.ts";
import { posixShell } from "../../src/core/spawn.ts";
import { fencePackageScope, pathOf } from "../_bin.ts";
import { CLI } from "../_cli.ts";

const gitBin = which("git") ?? "";
let root = "";
let home = "";
let proj = "";
let env: Record<string, string> = {};

/** `extra` adds to the env: `{ npm_command: "exec" }` is a CLI started with npx, which prints npx's form. */
function cli(args: string[], cwd = proj, extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...env, ...extra }, cwd, encoding: "utf8", timeout: 120_000 });
}

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "csh-evalinit-")));
  home = join(root, "home");
  proj = join(root, "proj");
  for (const d of [home, proj, join(root, "tmp")]) mkdirSync(d);
  env = {
    HOME: home,
    USERPROFILE: home,
    CODING_SH_HOME: join(home, ".coding.sh"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    PATH: pathOf(dirname(process.execPath), gitBin ? dirname(gitBin) : undefined, process.platform === "win32" ? dirname(posixShell() ?? "") : undefined, "/usr/bin", "/bin"),
    TMPDIR: join(root, "tmp"),
    NO_COLOR: "1",
    CODING_SH_NO_UPDATE_CHECK: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    CODING_SH_HOOK_SOURCE: join(root, "hook-source.mjs"),
  };
  // Fences: proj is its own repo, so a TMPDIR inside another work tree does not make eval init
  // write into that tree's root; and the temp root's package.json has no "type", so the
  // CommonJS files written below load inside a "type": "module" package too.
  fencePackageScope(root);
  if (gitBin) assert.equal(spawnSync(gitBin, ["init", "-q"], { cwd: proj, env }).status, 0);
  writeFileSync(join(root, "hook-source.mjs"), "// test hook\n");
  // The app under test: labels a ticket. "wrong color" is a bug it misses.
  writeFileSync(
    join(proj, "triage.mjs"),
    `let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { const t = String(JSON.parse(s)).toLowerCase(); process.stdout.write(/refund|charge/.test(t) ? "billing" : /crash|error/.test(t) ? "bug" : "other"); });\n`,
  );
  writeFileSync(
    join(proj, "cases.jsonl"),
    ['{"input":"I was charged twice","expected":"billing"}', '{"input":"The app crashes on start","expected":"bug"}', '{"input":"Where is your office?","expected":"other"}', '{"input":"Button is the wrong color","expected":"bug"}'].join("\n") + "\n",
  );
});
after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("commandsForShell", () => {
  const note = "add reference.patch, then coding.sh eval validate <task>; or record it again with coding.sh run -- <agent> (coding.sh init)";
  it("names each command as PowerShell or cmd runs it", () => {
    assert.equal(commandsForShell(note, {}, "win32"), 'add reference.patch, then codingsh eval validate <task>; or record it again with codingsh run "--" <agent> (codingsh init)');
  });
  it("names npx's form under npx", () => {
    assert.equal(commandsForShell(note, { npm_command: "exec" }, "linux"), "add reference.patch, then npx coding.sh eval validate <task>; or record it again with npx coding.sh run -- <agent> (npx coding.sh init)");
  });
  it("leaves the text alone where coding.sh runs as it is: sh, and Git Bash on Windows", () => {
    assert.equal(commandsForShell(note, {}, "linux"), note);
    assert.equal(commandsForShell(note, { MSYSTEM: "MINGW64" }, "win32"), note);
  });
  it("leaves a coding.sh that starts no command alone", () => {
    const text = "The coding.sh hook bin is missing; ~/.coding.sh/spool and ./coding.sh build stay, as does coding.sh.";
    assert.equal(commandsForShell(text, {}, "win32"), text);
  });
  it("leaves the coding.sh a package runner names alone: it is the npm package, and npx codingsh is not ours", () => {
    const text = "or npx coding.sh init, npx -y coding.sh doctor, pnpm dlx coding.sh ui, bun x coding.sh show, npm exec -- coding.sh sessions, npm exec --registry=https://registry.npmjs.org/ -- coding.sh init, npx -p coding.sh init or npm exec --package=coding.sh init";
    for (const [env, platform] of [[{}, "win32"], [{ npm_command: "exec" }, "win32"], [{ npm_command: "exec" }, "linux"]] as const) {
      assert.equal(commandsForShell(text, env, platform), text, `${platform} ${JSON.stringify(env)}`);
    }
  });
  it("names the bin a runner runs after -p or --package: codingsh on Windows, where npx runs it through cmd", () => {
    const text = "npm exec --package=coding.sh -- coding.sh doctor, npx --package=coding.sh --yes coding.sh doctor and npx -y -p coding.sh coding.sh init";
    const win = "npm exec --package=coding.sh -- codingsh doctor, npx --package=coding.sh --yes codingsh doctor and npx -y -p coding.sh codingsh init";
    assert.equal(commandsForShell(text, {}, "win32"), win);
    assert.equal(commandsForShell(text, { npm_command: "exec" }, "win32"), win);
    assert.equal(commandsForShell(text, { npm_command: "exec" }, "linux"), text);
  });
  it("reads the command as a whole word: one at a sentence's end counts, and init.ts is not init", () => {
    assert.equal(commandsForShell("Then run coding.sh doctor. Edit coding.sh init.ts after.", {}, "win32"), "Then run codingsh doctor. Edit coding.sh init.ts after.");
  });
  it("reads spaces and tabs between a runner's words as one space", () => {
    const text = "npx  coding.sh doctor, npx\tcoding.sh init and npx -y\tcoding.sh ui";
    assert.equal(commandsForShell(text, {}, "win32"), text);
  });
  it("takes x and exec for a runner only after npm or bun", () => {
    const text = "Then exec coding.sh doctor, or x coding.sh init; npm x coding.sh ui and bun x coding.sh sessions stay.";
    assert.equal(commandsForShell(text, {}, "win32"), "Then exec codingsh doctor, or x codingsh init; npm x coding.sh ui and bun x coding.sh sessions stay.");
  });
  it("names the bin npx -p runs codingsh in Git Bash on Windows too, since npx runs it through cmd there", () => {
    const text = "npx -y -p coding.sh coding.sh init, npx coding.sh doctor or coding.sh ui";
    assert.equal(commandsForShell(text, { MSYSTEM: "MINGW64" }, "win32"), "npx -y -p coding.sh codingsh init, npx coding.sh doctor or coding.sh ui");
    assert.equal(commandsForShell(text, { SHELL: "/usr/bin/bash" }, "linux"), text);
  });
});

describe("eval init + eval run: cases", () => {
  it("scaffolds a regression suite with a code grader and the CI snippet, then fails the run on the case it misses", () => {
    const init = cli(["eval", "init", "triage", "--cases", "cases.jsonl", "--command", "node triage.mjs", "--trials", "2"]);
    assert.equal(init.status, 0, init.stdout + init.stderr);
    assert.match(init.stderr, /Wrote regression suite triage \(cases\) to evals\/triage/);
    assert.match(init.stderr, /(?:coding\.sh|codingsh) eval run triage/);
    assert.match(init.stdout, /command: eval run triage --yes/, "the CI workflow is the answer on stdout");
    const spec = JSON.parse(readFileSync(join(proj, "evals", "triage", "suite.json"), "utf8")) as { graders: { kind: string }[]; trials: number };
    assert.deepEqual([spec.graders[0]!.kind, spec.trials], ["exact", 2]);

    const run = cli(["eval", "run", "triage"]);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /pass@1  75\.0%/);
    assert.match(run.stdout, /pass@2  75\.0%/);
    assert.match(run.stdout, /pass\^2  75\.0%/);
    assert.match(run.stdout, /Button is the wrong color\s+0\/2\s+never\s+exact: expected "bug", got "other"/);
    assert.match(run.stdout, /regression suite: Button is the wrong color fails most trials/);

    const json = cli(["eval", "run", "triage", "--json"]);
    assert.equal(json.status, 1);
    const doc = JSON.parse(json.stdout) as { suite: string; kind: string; experimentId: string; report: { ok: boolean; passAtK: number; failing: string[]; k: number } };
    assert.deepEqual([doc.suite, doc.kind, doc.report.ok, doc.report.k, doc.report.failing], ["triage", "cases", false, 2, ["Button is the wrong color"]]);
    assert.match(doc.experimentId, /^exp_/);
    assert.equal(cli(["exp", "show", doc.experimentId]).status, 0, "the run is a stored experiment");

    // --summary appends, as $GITHUB_STEP_SUMMARY expects.
    const summary = join(root, "step-summary.md");
    writeFileSync(summary, "earlier step\n");
    const md = cli(["eval", "run", "triage", "--summary", summary]);
    assert.equal(md.status, 1, md.stdout + md.stderr);
    const text = readFileSync(summary, "utf8");
    assert.match(text, /^earlier step\n### Evals: 1 of 1 suite failed\n/);
    assert.match(text, /\| triage \| regression \| 4 cases \| 6\/8 \| 75\.0% \[/);
    assert.match(text, /\*\*fail\*\*: Button is the wrong color fails most trials/);
    assert.match(text, /\| Case \| Passed \| \| First failure \|\n\| --- \| ---: \| --- \| --- \|\n\| Button is the wrong color \| 0\/2 \| never \| exact: expected "bug", got "other" \|/);
    assert.match(text, /- experiment exp_/);
  });

  it("does not fail a capability suite on its score", () => {
    const init = cli(["eval", "init", "triage-hill", "--cases", "cases.jsonl", "--command", "node triage.mjs", "--purpose", "capability", "-k", "1"]);
    assert.equal(init.status, 0, init.stderr);
    const run = cli(["eval", "run", "triage-hill"]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /one trial per case/);
  });

  // A line with the same input and expected answer as an earlier one runs as that case. The run
  // said nothing, so a suite of 10 lines reported 9 cases with no word on which one went.
  it("names the lines it leaves out because they repeat an earlier one", () => {
    const dir = join(proj, "evals", "dup");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "suite.json"), JSON.stringify({ name: "dup", purpose: "capability", trials: 1, cases: "cases.jsonl", task: { kind: "command", command: "node triage.mjs" }, graders: [{ kind: "exact", name: "exact" }] }));
    writeFileSync(
      join(dir, "cases.jsonl"),
      ['{"id":"twice","input":"I was charged twice","expected":"billing"}', '{"id":"crash","input":"The app crashes on start","expected":"bug"}', '{"id":"twice-again","input":"I was charged twice","expected":"billing"}'].join("\n") + "\n",
    );
    const run = cli(["eval", "run", "dup"]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /2 cases · 1 trial each/);
    assert.match(run.stdout, /1 line left out: twice-again repeats twice \(same input and expected answer\)/);
    const json = cli(["eval", "run", "dup", "--json"]);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual((JSON.parse(json.stdout) as { duplicates?: unknown }).duplicates, [{ dropped: "twice-again", kept: "twice" }]);
  });
});

describe("eval init + eval run: skill", () => {
  it("writes TODO prompts that eval run refuses until they are replaced", () => {
    mkdirSync(join(proj, ".claude", "skills", "pdf"), { recursive: true });
    writeFileSync(join(proj, ".claude", "skills", "pdf", "SKILL.md"), "---\nname: pdf\ndescription: Read, fill and merge PDF files\n---\nUse pdftk.\n");
    const init = cli(["eval", "init", "--skill", ".claude/skills/pdf", "--json"]);
    assert.equal(init.status, 0, init.stderr);
    const r = JSON.parse(init.stdout) as { name: string; kind: string; todo: boolean; files: string[] };
    assert.deepEqual([r.name, r.kind, r.todo, r.files], ["pdf", "triggers", true, ["evals/pdf/suite.json", "evals/pdf/triggers.toml"]]);
    const run = cli(["eval", "run", "pdf", "--yes"]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /6 prompts in evals\/pdf\/triggers\.toml still say TODO:/);
    assert.match(run.stderr, /(?:coding\.sh|codingsh) eval init pdf --skill \.claude\/skills\/pdf --draft --force/);
    assert.equal(cli(["eval", "init", "--skill", ".claude/skills/pdf"]).status, 1, "an existing suite needs --force");
    assert.equal(cli(["eval", "init", "--skill", ".claude/skills/pdf", "--force"]).status, 0, "nothing of yours in it");
    const toml = join(proj, "evals", "pdf", "triggers.toml");
    writeFileSync(toml, readFileSync(toml, "utf8").replace("TODO:", "merge these two PDFs"));
    const kept = cli(["eval", "init", "--skill", ".claude/skills/pdf", "--force"]);
    assert.equal(kept.status, 1);
    assert.match(kept.stderr, /evals\/pdf has files eval init did not write, or that changed since: triggers\.toml\. Move them out first, or ask the user and pass --force-all/);
    assert.match(readFileSync(toml, "utf8"), /merge these two PDFs/, "your edit is still there");
    assert.equal(cli(["eval", "init", "--skill", ".claude/skills/pdf", "--force-all"]).status, 0);
    assert.doesNotMatch(readFileSync(toml, "utf8"), /merge these two PDFs/);
  });
  it("quotes a skill path with a space in the draft step, so it runs as printed", () => {
    mkdirSync(join(proj, ".claude", "skills", "pdf tools"), { recursive: true });
    writeFileSync(join(proj, ".claude", "skills", "pdf tools", "SKILL.md"), "---\nname: pdftools\ndescription: Split and rotate PDF pages\n---\nUse qpdf.\n");
    const init = cli(["eval", "init", "--skill", ".claude/skills/pdf tools", "--json"]);
    assert.equal(init.status, 0, init.stderr);
    // The suite is named after the skill dir.
    assert.equal((JSON.parse(init.stdout) as { name: string }).name, "pdf-tools");
    const run = cli(["eval", "run", "pdf-tools", "--yes"]);
    assert.equal(run.status, 1, run.stderr);
    const step = cliCommand(env, ["eval", "init", "pdf-tools", "--skill", ".claude/skills/pdf tools", "--draft", "--force"]);
    assert.ok(run.stderr.includes(step), run.stderr);
  });
});

describe("eval init: no source", () => {
  it("lists the sources when not on a terminal", () => {
    const r = cli(["eval", "init"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /eval init --sessions/);
    assert.match(r.stderr, /eval init --skill/);
    assert.match(r.stderr, /--describe/);
  });
  it("says there is nothing to draft from when no session failed", () => {
    const r = cli(["eval", "init", "--sessions"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no failed or flagged sessions/);
  });
  // The step lists what eval init drafts from, further back and in the same place, and runs as printed.
  const failure = (r: ReturnType<typeof cli>) => JSON.parse(r.stderr.trim().split("\n").at(-1)!) as { message: string; askUser?: true; next: string[] };
  it("with nothing to draft, the next step is eval candidates --flagged further back, in the same --repo", () => {
    const other = join(root, "other");
    mkdirSync(other, { recursive: true });
    const r = cli(["eval", "init", "--sessions", "--since", "30d", "--repo", other, "--json"]);
    assert.equal(r.status, 1, r.stderr);
    const e = failure(r);
    assert.match(e.message, /\(.*eval candidates --flagged lists them\)/);
    const step = ["eval", "candidates", "--flagged", "--since", "90d", "--repo", other];
    assert.deepEqual(e.next, ["Look further back:", cliCommand(env, step)]);
    assert.equal(cli([...step, "--json"]).status, 0, "eval candidates takes the step's flags");
    const here = failure(cli(["eval", "init", "--sessions", "--json"]));
    assert.deepEqual(here.next, ["Look further back, or in every repo:", cliCommand(env, ["eval", "candidates", "--flagged", "--since", "90d", "--repo", "all"])]);
  });
  it("with --where and nothing to draft, the next step is sessions with the query as typed", () => {
    const e = failure(cli(["eval", "init", "--where", "agent:codex", "--since", "100d", "--json"]));
    assert.match(e.message, /no matching sessions/);
    assert.doesNotMatch(e.message, /lists them/);
    const step = ["sessions", "--where", "agent:codex", "--since", "200d"];
    assert.deepEqual(e.next, ["Look further back, or in every repo:", cliCommand(env, step)]);
    assert.equal(cli([...step, "--json"]).status, 0, "sessions takes the step's flags");
    const other = join(root, "other");
    const scoped = failure(cli(["eval", "init", "--where", "agent:codex", "--repo", other, "--json"]));
    assert.deepEqual(scoped.next, ["Look further back:", cliCommand(env, ["sessions", "--where", "agent:codex", "--since", "90d", "--repo", other])]);
  });
  it("an error other than nothing to draft gets no step to list sessions", () => {
    const kept = join(proj, "evals", "kept");
    mkdirSync(kept, { recursive: true });
    try {
      writeFileSync(join(kept, "suite.json"), "{}\n");
      const e = failure(cli(["eval", "init", "kept", "--sessions", "--json"]));
      assert.match(e.message, /evals\/kept already exists/);
      assert.equal(e.askUser, true);
      assert.ok(!e.next.some((l) => /sessions|candidates|further back/.test(l)), e.next.join("\n"));
    } finally {
      rmSync(kept, { recursive: true, force: true });
    }
  });
  it("eval run points at eval init when there are no suites", () => {
    const empty = join(root, "empty");
    mkdirSync(empty);
    const r = cli(["eval", "run"], empty);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /No suites in/);
    assert.match(r.stderr, /(?:coding\.sh|codingsh) eval init/);
  });
  it("eval run's step for a tasks suite with no tasks quotes the suite name", () => {
    const dir = join(proj, "evals", "no-tasks");
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, "suite.json"), JSON.stringify({ name: "my tasks", tasks: "tasks" }) + "\n");
      const r = cli(["eval", "run", "evals/no-tasks", "--json"]);
      assert.equal(r.status, 1, r.stderr);
      assert.deepEqual(failure(r).next, ["Draft tasks from failed sessions:", cliCommand(env, ["eval", "init", "my tasks", "--sessions"])]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("eval init --sessions: a session that just ended", () => {
  it("waits for the ingest already running instead of missing the session", async (t) => {
    if (!gitBin) return t.skip("needs git");
    const repo = join(root, "fresh");
    mkdirSync(repo);
    writeFileSync(join(repo, "sum.js"), "module.exports = (a, b) => a - b;\n");
    writeFileSync(join(repo, "test.js"), 'if (require("./sum.js")(2, 3) !== 5) process.exit(1);\n');
    const git = (...a: string[]) => assert.equal(spawnSync(gitBin, ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, env }).status, 0, a.join(" "));
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");
    // The agent's session ends; its lines sit in the spool for the ingest the hook would start.
    const quiet = { ...env, CODING_SH_NO_AUTO_INGEST: "1" };
    const fix = 'require("fs").writeFileSync("sum.js","module.exports=(a,b)=>a*b;\\n")';
    assert.equal(spawnSync(process.execPath, ["--no-warnings", CLI, "run", "--", process.execPath, "-e", fix, "make sum add"], { env: quiet, cwd: repo, encoding: "utf8" }).status, 0);
    git("checkout", "-q", "sum.js");
    // That ingest holds the lock for 2.5 s, longer than a read waits.
    const { acquireLock } = await import("../../src/core/lock.ts");
    const lock = await acquireLock(join(home, ".coding.sh", "spool", ".ingest.lock"));
    const released = new Promise<void>((done) => setTimeout(() => (lock.release(), done()), 2500));
    const child = spawn(process.execPath, ["--no-warnings", CLI, "eval", "init", "fresh", "--session", "latest", "--verifier", "node test.js", "--json"], { env: quiet, cwd: repo });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const code = await new Promise<number | null>((done) => child.on("close", done));
    await released;
    assert.equal(code, 0, stdout + stderr);
    const r = JSON.parse(stdout) as { tasks: { name: string }[] };
    assert.deepEqual(r.tasks.map((x) => x.name), ["make-sum-add"]);
  });
});

describe("eval init --sessions: the commands it prints", () => {
  it("names the CLI as the user's shell runs it, in its notes too", (t) => {
    if (!gitBin) return t.skip("needs git");
    const repo = join(root, "named");
    mkdirSync(repo);
    writeFileSync(join(repo, "sum.js"), "module.exports = (a, b) => a - b;\n");
    writeFileSync(join(repo, "test.js"), 'if (require("./sum.js")(2, 3) !== 5) process.exit(1);\n');
    const git = (...a: string[]) => assert.equal(spawnSync(gitBin, ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, env }).status, 0, a.join(" "));
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");
    // A wrong fix, and the agent exits 1: a failed session, so its diff is kept as a near miss
    // and eval init says how to add the reference.
    const quiet = { CODING_SH_NO_AUTO_INGEST: "1" };
    const fix = 'require("fs").writeFileSync("sum.js","module.exports=(a,b)=>a*b;\\n");process.exitCode=1';
    assert.equal(cli(["run", "--", process.execPath, "-e", fix, "make sum add"], repo, quiet).status, 1);
    git("checkout", "-q", "sum.js");
    // The plain env has no MSYSTEM or SHELL: on Windows that is PowerShell or cmd. npx's form shows on every platform.
    for (const extra of [quiet, { ...quiet, npm_command: "exec" }]) {
      const bin = nextStepBin({ ...env, ...extra });
      const r = cli(["eval", "init", "named", "--session", "latest", "--verifier", "node test.js", "--force"], repo, extra);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.ok(r.stderr.includes(`then ${bin} eval import evals/named/tasks/<task> loads it and ${bin} eval validate <task> checks`), r.stderr);
      assert.ok(r.stderr.includes(`\n    ${bin} compare <before> <after> --tag suite:named --k 3\n`), r.stderr);
      // --json too: an agent reads its notes and runs its command.
      const j = cli(["eval", "init", "named", "--session", "latest", "--verifier", "node test.js", "--force", "--json"], repo, extra);
      assert.equal(j.status, 0, j.stdout + j.stderr);
      const doc = JSON.parse(j.stdout) as { notes: string[]; run: string };
      assert.ok(doc.notes.some((n) => n.includes(`then ${bin} eval import evals/named/tasks/<task> loads it and ${bin} eval validate <task> checks`)), j.stdout);
      assert.equal(doc.run, `${bin} eval run named`);
    }
  });
});

describe("eval run: repo tasks", () => {
  it("runs a tasks suite with one harness and reports per-task trials", (t) => {
    if (!gitBin) return t.skip("needs git");
    // Answers "Which team?" only when the harness ships the skill.
    writeFileSync(
      join(root, "agent.mjs"),
      `import {existsSync} from "node:fs";
const say = (o) => console.log(JSON.stringify(o));
say({ type: "result", result: existsSync(".claude/skills/demo/SKILL.md") ? "Which team should I audit?" : "Done." });
`,
    );
    for (const [name, skill] of [["plain", false], ["skilled", true]] as const) {
      const h = join(root, name);
      mkdirSync(join(h, ".claude"), { recursive: true });
      if (skill) {
        mkdirSync(join(h, ".claude/skills/demo"), { recursive: true });
        writeFileSync(join(h, ".claude/skills/demo/SKILL.md"), "Ask for the team first.\n");
      }
      writeFileSync(join(h, "harness.toml"), `name = "${name}"\nagent = "wrapper"\nflags = ${JSON.stringify([process.execPath, join(root, "agent.mjs")])}\ninclude = [".claude/**"]\n`);
      const snap = cli(["harness", "snapshot", "--file", join(h, "harness.toml"), "--json"]);
      assert.equal(snap.status, 0, snap.stdout + snap.stderr);
    }
    const suite = join(proj, "evals", "scope");
    const task = join(suite, "tasks", "asks-for-scope");
    mkdirSync(join(task, "tests", "grader"), { recursive: true });
    writeFileSync(join(suite, "suite.json"), JSON.stringify({ name: "scope", purpose: "regression", trials: 2, tasks: "tasks" }));
    const verifier = `"${process.execPath}" --no-warnings "${CLI}" judge grade --grader grader/checklist.json`;
    writeFileSync(join(task, "task.json"), JSON.stringify({ name: "asks-for-scope", verifier: { command: verifier, timeoutMs: 60_000 } }));
    writeFileSync(join(task, "instruction.md"), "Audit our Vercel security settings.\n");
    writeFileSync(
      join(task, "tests", "grader", "checklist.json"),
      JSON.stringify({ kind: "llm-checklist", name: "scope", provider: "mock", items: [{ id: "asks", question: "Did it ask which team?", critical: true, check: { name: "output-matches", args: { pattern: "which team", flags: "i" } } }] }),
    );

    assert.match(cli(["eval", "run", "scope"]).stderr, /needs confirmation from the user\n.*The user must approve this first/);
    // The step it names keeps every flag given: approved, it runs the harness the user named.
    const asked = ["eval", "run", "scope", "--harness", "skilled", "--json"];
    const ask = cli(asked);
    assert.equal(ask.status, 2, ask.stdout + ask.stderr);
    assert.deepEqual((JSON.parse(ask.stderr.trim().split("\n").at(-1)!) as { next: string[] }).next, ["With their approval:", cliCommand(env, [...asked, "--yes"])]);
    const good = cli(["eval", "run", "scope", "--harness", "skilled", "--yes", "--json"]);
    assert.equal(good.status, 0, good.stdout + good.stderr);
    const doc = JSON.parse(good.stdout) as { kind: string; experimentId: string; harness: { name: string }; unverified: string[]; report: { ok: boolean; passed: number; trials: number; passHatK: number } };
    assert.deepEqual([doc.kind, doc.harness.name, doc.report.ok, doc.report.passed, doc.report.trials, doc.report.passHatK], ["tasks", "skilled", true, 2, 2, 1]);
    assert.deepEqual(doc.unverified, ["asks-for-scope"], "a hand-written task with no reference.patch is unverified");
    const shown = cli(["exp", "show", doc.experimentId]);
    assert.equal(shown.status, 0, "the id eval run printed shows its runs: " + shown.stderr);
    assert.match(shown.stdout, /2 runs of 1 task from eval run, 2 passed/);
    assert.match(shown.stdout, /asks-for-scope\s+2\/2/);
    const shownJson = JSON.parse(cli(["exp", "show", doc.experimentId, "--json"]).stdout) as { taskRuns: { runs: number; passed: number; tasks: { name: string }[] } };
    assert.deepEqual([shownJson.taskRuns.runs, shownJson.taskRuns.passed, shownJson.taskRuns.tasks.map((t) => t.name)], [2, 2, ["asks-for-scope"]]);
    assert.equal(cli(["exp", "show", "exp_nothing_here"]).status, 1, "an id with no runs is still not found");
    // compare --reuse baseline copies eval run's runs of the same cell, not only an earlier comparison's.
    const plan = cli(["compare", "skilled", "plain", "--tag", "suite:scope", "--k", "2", "--reuse", "baseline", "--dry-run"]);
    assert.equal(plan.status, 0, plan.stdout + plan.stderr);
    assert.match(plan.stdout, /baseline\s+skilled\s+2 reused, 0 to run/);

    // Started with npx: the commands under the report name npx's form.
    const npx = { npm_command: "exec" };
    const bad = cli(["eval", "run", "scope", "--harness", "plain", "--yes"], proj, npx);
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /asks-for-scope\s+0\/2\s+never\s+verifier exit 1/, "the wrapper agent is not captured, so the reason stands in for a transcript");
    assert.match(bad.stdout, /harness plain/);
    // The judge's verdict, as the verifier printed it, under the report.
    assert.match(bad.stdout, /^Verifier output of failed runs \(last 8 lines\):\n {2}asks-for-scope · attempt 1 {2}exit 1 · run_\w+\n {4}│ /m);
    const badJson = JSON.parse(cli(["eval", "run", "scope", "--harness", "plain", "--yes", "--json"]).stdout) as { failedRuns: { attempt: number; verifierOutput?: { stdout?: string; stderr?: string } }[] };
    assert.deepEqual(badJson.failedRuns.map((f) => f.attempt), [1, 2]);
    assert.ok(badJson.failedRuns.every((f) => f.verifierOutput), JSON.stringify(badJson.failedRuns));
    const bin = nextStepBin({ ...env, ...npx });
    assert.ok(bad.stdout.includes(`without a reference solution (asks-for-scope): add reference.patch to the task dir, then ${bin} eval import <task dir> and ${bin} eval validate <task>`), bad.stdout);
    const tagged = JSON.parse(cli(["eval", "list", "--tag", "suite:scope", "--json"]).stdout) as { tasks: unknown[] };
    assert.equal(tagged.tasks.length, 1, "suite tasks carry suite:<name>, for compare --tag");
  });
});
