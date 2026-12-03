// What an answer costs: the bytes the target sent back. computeMetrics sums
// them per trial (`targetResponseBytes`), the arm summary averages them per
// arm and per task, and validate reports them for the reference path and fails
// a task whose reference goes over `expect.maxResponseBytes`.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { AgentRunOutput } from "../../src/core/types.ts";
import { parseToml } from "../../src/core/toml.ts";
import { summarizeArms } from "../../src/toolevals/compare.ts";
import { parseTask, ToolEvalsConfigError } from "../../src/toolevals/config.ts";
import { computeMetrics, targetResponseBytes } from "../../src/toolevals/metrics.ts";
import { formatArms, formatTrial } from "../../src/toolevals/report.ts";
import type { TapRecord, TrialResult } from "../../src/toolevals/types.ts";
import { validateToolTask } from "../../src/toolevals/validate.ts";
import { cleanup, cliTarget, task, tmp, trial } from "./helpers.ts";

after(cleanup);

const D = "model:anthropic/fake";
const run: AgentRunOutput = { exitCode: 0, timedOut: false, durationMs: 1000, stdoutTail: "", stderrTail: "" };
const rec = (cls: TapRecord["class"], extra: Partial<TapRecord>): TapRecord => ({ ts: 1, durationMs: 1, target: "mcp", class: cls, ...extra });

describe("targetResponseBytes per trial", () => {
  it("sums CLI stdout and MCP or HTTP responses over the calls targetCalls counts", () => {
    const tap: TapRecord[] = [
      rec("ok", { target: "cli", stdoutBytes: 100, stderrBytes: 7 }),
      rec("help", { target: "cli", stdoutBytes: 50 }),
      rec("ok", { tool: "sessions_list", responseBytes: 2000 }),
      rec("failed", { tool: "session_get", responseBytes: 30 }),
      rec("ok", { target: "http", responseBytes: 400 }),
      // tools/list and initialize are meta: the agent's setup, not an answer.
      rec("meta", { method: "tools/list", responseBytes: 45_000 }),
    ];
    const m = computeMetrics({ task: task(), target: cliTarget(), tap, events: [], sessions: [], run, checksPass: true });
    assert.equal(m.targetCalls, 5);
    assert.equal(m.targetResponseBytes, 2580);
    assert.equal(targetResponseBytes(tap), 2580);
  });

  it("is 0 with no target call, as targetCalls is", () => {
    const m = computeMetrics({ task: task(), target: cliTarget(), tap: [rec("meta", { method: "initialize", responseBytes: 900 })], events: [], sessions: [], run, checksPass: false });
    assert.equal(m.targetCalls, 0);
    assert.equal(m.targetResponseBytes, 0);
  });

  it("shows on the trial's text", () => {
    const t = trial("a", "base", D, 1, true, { targetCalls: 2, targetResponseBytes: 20_480 });
    assert.match(formatTrial(t), /target calls 2 \(20\.0 KB returned\)/);
  });
});

describe("targetResponseBytes per arm and task", () => {
  it("averages per arm and per task over the trials with a known outcome", () => {
    const inf = trial("b", "base", D, 3, false, { targetResponseBytes: 1_000_000 });
    inf.infra = "network";
    const ts = [
      trial("a", "base", D, 1, true, { targetResponseBytes: 100 }),
      trial("a", "base", D, 2, false, { targetResponseBytes: 300 }),
      trial("b", "base", D, 1, true, { targetResponseBytes: 2000 }),
      trial("b", "base", D, 2, true, { targetResponseBytes: 0 }),
      inf,
      trial("a", "terse", D, 1, true, { targetResponseBytes: 50 }),
    ];
    const [base, terse] = summarizeArms(ts);
    assert.deepEqual(base!.targetResponseBytes, { mean: 600, tasks: { a: 200, b: 1000 } });
    assert.deepEqual(terse!.targetResponseBytes, { mean: 50, tasks: { a: 50 } });
    const text = formatArms([base!, terse!]);
    assert.match(text, /base@model:anthropic\/fake: target response bytes per trial 600 B · by task: b 1000 B, a 200 B/);
    assert.match(text, /terse@model:anthropic\/fake: target response bytes per trial 50 B · by task: a 50 B/);
    // --json carries every task; the text lists the largest few.
    const many = Array.from({ length: 7 }, (_, i) => trial(`t${i}`, "base", D, 1, true, { targetResponseBytes: i }));
    assert.match(formatArms(summarizeArms(many)), /by task: t6 6 B, t5 5 B, t4 4 B, t3 3 B, t2 2 B \+2 more/);
  });

  it("is 0 when the trials got nothing back, and absent when no trial has it", () => {
    const [zero] = summarizeArms([trial("a", "base", D, 1, true, { targetResponseBytes: 0 })]);
    assert.deepEqual(zero!.targetResponseBytes, { mean: 0, tasks: { a: 0 } });
    const bare = (taskId: string): TrialResult => ({ taskId, variant: "base", driver: "d", pass: true }) as TrialResult;
    const [none] = summarizeArms([bare("a")]);
    assert.equal("targetResponseBytes" in none!, false);
    assert.doesNotMatch(formatArms([none!]), /response bytes/);
    // A trial recorded before the field existed is left out, not counted as 0.
    const old = trial("a", "base", D, 1, true);
    delete (old.metrics as Partial<typeof old.metrics>).targetResponseBytes;
    const [mixed] = summarizeArms([old, trial("a", "base", D, 2, true, { targetResponseBytes: 80 })]);
    assert.deepEqual(mixed!.targetResponseBytes, { mean: 80, tasks: { a: 80 } });
    const [onlyOld] = summarizeArms([old]);
    assert.equal("targetResponseBytes" in onlyOld!, false);
  });
});

describe("validate: the reference path's response bytes", () => {
  // fake-cli prints "hello bob\n": 10 bytes.
  const greet = (maxResponseBytes: number) => task({ reference: ["fake-cli greet --name bob"], expect: { maxResponseBytes } });

  it("reports the bytes and passes within expect.maxResponseBytes", async () => {
    const v = await validateToolTask(greet(10), cliTarget(), { root: tmp() });
    assert.equal(v.reference?.error, undefined);
    assert.equal(v.reference?.targetCalls, 1);
    assert.equal(v.reference?.targetResponseBytes, 10);
    assert.deepEqual(v.problems, []);
    assert.equal(v.ok, true);
  });

  it("fails a reference path over expect.maxResponseBytes", async () => {
    const v = await validateToolTask(greet(9), cliTarget(), { root: tmp() });
    assert.equal(v.reference?.pass, true);
    assert.equal(v.ok, false);
    assert.deepEqual(v.problems, ["the reference's target responses are 10 bytes, over expect.maxResponseBytes 9"]);
  });

  it("parseTask reads expect.maxResponseBytes and refuses one that is not a whole number of bytes", () => {
    const parse = (expect: string) => parseTask(parseToml(`id = "t"\ntarget = "x"\ninstruction = "do it"\n[expect]\n${expect}\n`), "t.toml");
    assert.deepEqual(parse("minTargetCalls = 1\nmaxResponseBytes = 4_000").expect, { minTargetCalls: 1, maxResponseBytes: 4000 });
    assert.deepEqual(parse("maxResponseBytes = 0").expect, { maxResponseBytes: 0 });
    assert.deepEqual(parse("minTargetCalls = 2").expect, { minTargetCalls: 2 });
    for (const bad of ['"4 KB"', "-1", "1.5"]) assert.throws(() => parse(`maxResponseBytes = ${bad}`), (e: unknown) => e instanceof ToolEvalsConfigError && /task t expect\.maxResponseBytes must be a whole number of bytes/.test(e.message), bad);
  });
});
