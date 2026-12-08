// Commands that exp prints in a warning or a usage error, under npx: npx's form of the CLI.
// An exp run stopped before its first case (Ctrl-C at the start) stores the experiment as
// cancelled, and its warning names the command to see it.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as exp from "../../src/cli/commands/exp.ts";
import { cliCommand, nextStepBin } from "../../src/cli/next-steps.ts";
import { openContext } from "../../src/core/context.ts";
import { createDataset } from "../../src/datasets/dataset.ts";
import { FileEvalStore } from "../../src/datasets/store.ts";
import { runCmd, sandbox, type Sandbox } from "./_cmd.ts";

describe("exp under npx", () => {
  let sb: Sandbox;

  before(async () => {
    // Started with npx: npm sets npm_command=exec.
    sb = sandbox({ npm_command: "exec" });
    const ctx = await openContext({ env: sb.env, cwd: sb.root });
    try {
      await new FileEvalStore({ env: sb.env, index: ctx.index }).putDataset(createDataset({ name: "sums", createdAt: 1, cases: [{ id: "c1", input: "1", expected: "1" }] }));
    } finally {
      await ctx.close();
    }
  });
  after(() => sb.cleanup());

  it("a run cancelled before a case ran: the warning names the command to see it as npx runs it", async () => {
    const ac = new AbortController();
    ac.abort();
    const task = JSON.stringify({ kind: "command", command: process.execPath, args: ["-e", "process.stdin.pipe(process.stdout)"] });
    const r = await runCmd(exp, sb, { action: "run", flags: { dataset: "sums", task, grader: '{"kind":"exact"}', name: "stopped" }, signal: ac.signal });
    assert.equal(r.error, undefined, r.error?.message);
    assert.equal(r.code, 1, r.stderr);
    const id = /stored (exp_\w+) as cancelled/.exec(r.stderr)?.[1];
    assert.ok(id, r.stderr);
    assert.ok(r.stderr.includes(`See it with: ${cliCommand(sb.env, ["exp", "show", id])}\n`), r.stderr);
  });

  it("exp run --arm with --watch: the usage error names exp ab as npx runs it", async () => {
    const r = await runCmd(exp, sb, { action: "run", flags: { arm: ["a=a.json", "b=b.json"], watch: true } });
    assert.equal(r.error?.message, `--watch reruns one task; for an A/B of harness edits on save use ${nextStepBin(sb.env)} exp ab --watch`);
  });
});
