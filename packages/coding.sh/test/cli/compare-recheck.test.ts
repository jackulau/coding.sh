// The command an item gate RECHECK prints (recheckArgs): the same arms on the regressed tasks,
// with the run flags of the command line kept and task picking, resume and report flags dropped.
// Pure: flags come from the real parser, and the printed command is parsed again.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseArgs } from "../../src/cli/args.ts";
import { recheckArgs } from "../../src/cli/commands/compare.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { findCommand } from "../../src/cli/registry.ts";

const spec = findCommand("compare")!;
const parse = (argv: string[]) => parseArgs(argv, spec.flags ?? []);
const arms = ["base", "--without", "my dir/x.md"];

describe("compare item gate recheck command", () => {
  it("keeps the run flags, names the tasks and k, and drops --task, --yes and the old k", () => {
    const flags = { gateway: "openrouter", "trial-timeout": 600, retries: 2, isolation: false, "item-gate": true, task: ["t9"], yes: true, k: 5 };
    assert.deepEqual(recheckArgs(flags, arms, ["t1", "t2"], 3), [
      "compare",
      "base",
      "--without",
      "my dir/x.md",
      "--gateway",
      "openrouter",
      "--trial-timeout",
      "600",
      "--retries",
      "2",
      "--no-isolation",
      "--item-gate",
      "--task",
      "t1",
      "--task",
      "t2",
      "--k",
      "3",
    ]);
  });

  it("parses back to the same run flags as the command line it came from", () => {
    const typed = parse([
      ...arms,
      "--gateway",
      "openrouter",
      "--trial-timeout",
      "600",
      "--retries",
      "0",
      "--stop-after-infra",
      "2",
      "-c",
      "2",
      "--max-cost",
      "1.5",
      "--otel",
      "--no-isolation",
      "--repair",
      "2",
      "--repair-signal",
      "names",
      "--false-alarm",
      "0.2",
      "--seed",
      "7",
      "--repair-verdict",
      "--item-gate",
      "--tag",
      "suite:a",
      "--k",
      "5",
      "--gate",
      "--by",
      "suite:",
      "--audited",
      "--signals",
      "--reuse",
      "baseline",
      "--yes",
    ]);
    const argv = recheckArgs(typed.flags, arms, ["t1"], 3);
    assert.equal(argv[0], "compare");
    const again = parse(argv.slice(1));
    assert.deepEqual(again.positionals, ["base"]);
    assert.deepEqual(again.flags, {
      without: ["my dir/x.md"],
      gateway: "openrouter",
      "trial-timeout": 600,
      retries: 0,
      "stop-after-infra": 2,
      concurrency: 2,
      "max-cost": 1.5,
      otel: true,
      isolation: false,
      repair: 2,
      "repair-signal": "names",
      "false-alarm": 0.2,
      seed: 7,
      "repair-verdict": true,
      "item-gate": true,
      task: ["t1"],
      k: 3,
    });
  });

  it("drops task picking, resume, reuse and the report-only flags", () => {
    const typed = parse(["base", "candidate", "--sample", "4", "--seed", "9", "--sequential", "--carry", "~/.claude/projects", "--dry-run", "--resume", "--failing", "exp_01", "--failing-mode", "majority", "--promote", "--gamma", "0.8"]);
    assert.deepEqual(recheckArgs(typed.flags, ["base", "candidate"], ["t1"], 2), ["compare", "base", "candidate", "--task", "t1", "--k", "2"]);
    const picked = parse(["base", "candidate", "--pick", "3", "--pick-by", "irt", "--cost-per-run", "0.5"]);
    assert.deepEqual(recheckArgs(picked.flags, ["base", "candidate"], ["t1"], 2), ["compare", "base", "candidate", "--task", "t1", "--k", "2"]);
    const stored = parse(["--experiment", "exp_01ABCDEFGHJK", "--retry-errors"]);
    assert.deepEqual(recheckArgs(stored.flags, ["base", "candidate"], ["t1"], 2), ["compare", "base", "candidate", "--task", "t1", "--k", "2"]);
  });

  it("keeps the spend cap --budget set as --max-cost, and an explicit --max-cost over it", () => {
    const budget = parse(["base", "candidate", "--budget", "20", "--cost-per-run", "0.5"]);
    const argv = recheckArgs(budget.flags, ["base", "candidate"], ["t1"], 2);
    assert.deepEqual(argv, ["compare", "base", "candidate", "--max-cost", "20", "--task", "t1", "--k", "2"]);
    assert.equal(parse(argv.slice(1)).flags["max-cost"], 20);
    const both = parse(["base", "candidate", "--budget", "20", "--max-cost", "5"]);
    assert.deepEqual(recheckArgs(both.flags, ["base", "candidate"], ["t1"], 2), ["compare", "base", "candidate", "--max-cost", "5", "--task", "t1", "--k", "2"]);
  });

  it("prints a bare --gateway when no gateway was named", () => {
    const typed = parse(["base", "candidate", "--gateway"]);
    assert.equal(typed.flags.gateway, true);
    const argv = recheckArgs(typed.flags, ["base", "candidate"], ["t1"], 3);
    assert.deepEqual(argv, ["compare", "base", "candidate", "--gateway", "--task", "t1", "--k", "3"]);
    assert.equal(parse(argv.slice(1)).flags.gateway, true);
  });

  it("drops --seed without --false-alarm, since --seed alone needs --sample", () => {
    assert.deepEqual(recheckArgs({ seed: 7, repair: 1 }, ["a", "b"], ["t1"], 3), ["compare", "a", "b", "--repair", "1", "--task", "t1", "--k", "3"]);
    assert.deepEqual(recheckArgs({ seed: 7, repair: 1, "false-alarm": 0.1 }, ["a", "b"], ["t1"], 3), ["compare", "a", "b", "--repair", "1", "--false-alarm", "0.1", "--seed", "7", "--task", "t1", "--k", "3"]);
  });

  it("quotes each argument for the user's shell and names its bin", () => {
    const argv = recheckArgs({ gateway: "openrouter" }, arms, ["t1"], 3);
    const sh = cliCommand({ SHELL: "/bin/sh" }, argv, "linux");
    assert.equal(sh, "coding.sh compare base --without 'my dir/x.md' --gateway openrouter --task t1 --k 3");
    const ps = cliCommand({}, argv, "win32");
    assert.equal(ps, 'codingsh compare base --without "my dir/x.md" --gateway openrouter --task t1 --k 3');
    const npx = cliCommand({ SHELL: "/bin/sh", npm_command: "exec" }, argv, "linux");
    assert.match(npx, /^npx coding\.sh compare base /);
  });
});
