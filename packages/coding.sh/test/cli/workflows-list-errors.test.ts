// `workflows list` when Claude Code workflow runs fail to import: the text prints the first 3 errors,
// says how many more failed and points at `workflows import`; --json returns every error. A broken run
// is a run dir whose journal.jsonl is a directory, so reading it fails with EISDIR. A good run
// (test/fixtures/workflows/claude-code-running) is listed next to the errors.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { CLI } from "../_cli.ts";

const PROJECTS = fileURLToPath(new URL("../fixtures/workflows/claude-code-running/projects", import.meta.url));
const GOOD_RUN = "wf_7d3c2a10-5be";

let root = "";
let cases = 0;
before(() => {
  root = mkdtempSync(join(tmpdir(), "csh-wf-list-errors-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

/** A fresh Claude Code config dir and store: the good run, plus `broken` run dirs that fail to import. */
function setup(broken: number): NodeJS.ProcessEnv {
  const dir = join(root, `case-${cases++}`);
  const home = join(dir, "home");
  const claude = join(dir, "claude");
  mkdirSync(home, { recursive: true });
  cpSync(PROJECTS, join(claude, "projects"), { recursive: true });
  for (let i = 0; i < broken; i++) {
    mkdirSync(join(claude, "projects", "-work-demo", `sess-${i}`, "subagents", "workflows", `wf-run-${i}`, "journal.jsonl"), { recursive: true });
  }
  return {
    HOME: home,
    USERPROFILE: home,
    CODING_SH_HOME: join(dir, "data"),
    XDG_CONFIG_HOME: join(home, ".config"),
    CLAUDE_CONFIG_DIR: claude,
    PATH: process.env.PATH,
    NO_COLOR: "1",
    SHELL: "/bin/sh",
    CODING_SH_NO_AUTO_INGEST: "1",
  };
}

function list(env: NodeJS.ProcessEnv, ...args: string[]): { stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, "workflows", "list", ...args], { cwd: root, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return { stdout: r.stdout, stderr: r.stderr };
}

const importErrorLines = (stderr: string) => stderr.split("\n").filter((l) => l.includes("Couldn't import "));

describe("workflows list, when runs fail to import", () => {
  it("prints the first 3 errors, says how many more failed, and points at workflows import", () => {
    const env = setup(5);
    const { stdout, stderr } = list(env);
    const lines = importErrorLines(stderr);
    assert.equal(lines.length, 3, stderr);
    for (const l of lines) assert.match(l, /EISDIR/);
    assert.ok(stderr.split("\n").includes("! 2 more workflow runs couldn't be imported"), stderr);
    assert.ok(stderr.includes("See every import error:"), stderr);
    assert.ok(stderr.split("\n").map((l) => l.trim()).includes(cliCommand(env, ["workflows", "import"])), stderr);
    assert.match(stdout, new RegExp(GOOD_RUN));
  });

  it("--json returns every error as errors", () => {
    const env = setup(5);
    const doc = JSON.parse(list(env, "--json").stdout) as { runs: { id: string }[]; errors: { path: string; error: string }[] };
    assert.deepEqual(doc.runs.map((r) => r.id), [GOOD_RUN]);
    assert.equal(doc.errors.length, 5);
    assert.deepEqual(doc.errors.map((e) => basename(e.path)).sort(), ["wf-run-0", "wf-run-1", "wf-run-2", "wf-run-3", "wf-run-4"]);
    for (const e of doc.errors) assert.match(e.error, /EISDIR/);
  });

  it("with 3 or fewer errors, prints each and no count of more", () => {
    const env = setup(2);
    const { stderr } = list(env);
    assert.equal(importErrorLines(stderr).length, 2, stderr);
    assert.doesNotMatch(stderr, /more workflow run/);
    assert.doesNotMatch(stderr, /See every import error/);
    const doc = JSON.parse(list(setup(2), "--json").stdout) as { errors: unknown[] };
    assert.equal(doc.errors.length, 2);
  });

  it("with no errors, --json has no errors key", () => {
    const doc = JSON.parse(list(setup(0), "--json").stdout) as Record<string, unknown>;
    assert.deepEqual((doc.runs as { id: string }[]).map((r) => r.id), [GOOD_RUN]);
    assert.equal("errors" in doc, false);
  });
});
