// The command a stopped durable run prints to continue it (resumeCommand in src/cli/jobs.ts): the
// command line the run started with, then `--resume <id>`, quoted for the user's shell and naming
// the CLI the way they run it, as cliCommand prints any command.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as exp from "../../src/cli/commands/exp.ts";
import { resumeCommand } from "../../src/cli/jobs.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { jobConfig } from "../../src/jobs/config.ts";
import { JobStore } from "../../src/jobs/store.ts";
import { runCmd, sandbox } from "./_cmd.ts";

// A stored command line with a word that holds a space and a single quote.
const CMD = ["exp", "run", "spec.json", "--label", "it's a b"];
const job = { id: "exp_1", kind: "exp run" as const, name: "demo", command: CMD };

describe("resumeCommand", () => {
  it("in sh: the stored command line quoted as sh reads it", () => {
    for (const platform of ["linux", "darwin"] as const) {
      const line = resumeCommand({}, job, platform);
      assert.equal(line, cliCommand({}, [...CMD, "--resume", "exp_1"], platform));
      assert.equal(line, "coding.sh exp run spec.json --label 'it'\\''s a b' --resume exp_1");
    }
    // Git Bash on Windows is sh too.
    assert.equal(resumeCommand({ MSYSTEM: "MINGW64" }, job, "win32"), "coding.sh exp run spec.json --label 'it'\\''s a b' --resume exp_1");
  });

  it("in PowerShell or cmd: names codingsh and quotes each word as both pass it on", () => {
    assert.equal(resumeCommand({}, job, "win32"), cliCommand({}, [...CMD, "--resume", "exp_1"], "win32"));
    assert.equal(resumeCommand({}, job, "win32"), `codingsh exp run spec.json --label "it's a b" --resume exp_1`);
    // A $ has no form both keep: PowerShell's single quotes, with the quote inside doubled.
    const dollar = { ...job, command: ["exp", "run", "spec.json", "--label", "it's $5"] };
    assert.equal(resumeCommand({}, dollar, "win32"), "codingsh exp run spec.json --label 'it''s $5' --resume exp_1");
  });

  it("under npx: names the CLI the way npx runs it", () => {
    const npx = { npm_command: "exec" };
    assert.equal(resumeCommand(npx, job, "linux"), "npx coding.sh exp run spec.json --label 'it'\\''s a b' --resume exp_1");
    assert.equal(resumeCommand(npx, job, "win32"), `npx -p coding.sh codingsh exp run spec.json --label "it's a b" --resume exp_1`);
  });

  it("a bench run: names its benchmark as one quoted word", () => {
    const bench = { id: "2026-12-08", kind: "bench run" as const, name: "my bench" };
    assert.equal(resumeCommand({}, bench, "linux"), "coding.sh bench run 'my bench' --resume 2026-12-08");
    assert.equal(resumeCommand({}, bench, "win32"), `codingsh bench run "my bench" --resume 2026-12-08`);
  });

  it("with no stored command line: the words of its kind", () => {
    assert.equal(resumeCommand({}, { id: "pair_1", kind: "exp aa", name: "x" }, "linux"), "coding.sh exp aa --resume pair_1");
    assert.equal(resumeCommand({}, { id: "pair_1", kind: "exp aa", name: "x", command: [] }, "win32"), "codingsh exp aa --resume pair_1");
  });
});

describe("exp status: the line that continues a stopped run", () => {
  for (const [label, extra] of [
    ["the sandbox's shell", {}],
    ["npx", { npm_command: "exec" }],
  ] as const) {
    it(`is cliCommand of its stored command line and --resume <id> (${label})`, async () => {
      const sb = sandbox(extra);
      try {
        const stopped = await JobStore.forEnv(sb.env).create({ id: "exp_stopped", kind: "exp run", name: "demo", config: jobConfig({ k: 1 }), total: 2, concurrency: 1, command: CMD });
        await stopped.finish("interrupted");
        const want = cliCommand(sb.env, [...CMD, "--resume", "exp_stopped"]);
        const one = await runCmd(exp, sb, { action: "status", positionals: ["exp_stopped"], json: true });
        assert.equal(one.error, undefined, one.error?.message);
        assert.equal(one.json.run.resume, want);
        const all = await runCmd(exp, sb, { action: "status", json: true });
        assert.deepEqual(
          all.json.runs.map((r: { resume: string | null }) => r.resume),
          [want],
        );
        const text = await runCmd(exp, sb, { action: "status" });
        assert.equal(text.error, undefined, text.error?.message);
        assert.ok(text.stderr.includes(`resume exp_stopped: ${want}`), text.stderr);
      } finally {
        sb.cleanup();
      }
    });
  }
});
