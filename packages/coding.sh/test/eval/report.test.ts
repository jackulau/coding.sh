import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderSuiteReport, renderSuitesMarkdown, suiteReport, type TaskTrials } from "../../src/eval/report.ts";

const P = { pass: true };
const F = { pass: false };
const U = { pass: false, unknown: true };
const task = (id: string, trials: TaskTrials["trials"]): TaskTrials => ({ id, name: id, trials });

describe("suiteReport", () => {
  it("gives pass@1, pass@k and pass^k from every trial", () => {
    const r = suiteReport("s", "capability", [task("a", [P, P, P]), task("b", [P, F, F]), task("c", [F, F, F])]);
    assert.equal(r.k, 3);
    assert.equal(r.passed, 4);
    assert.equal(r.trials, 9);
    assert.ok(Math.abs(r.passRate.p - 4 / 9) < 1e-12);
    // pass@3: a and b pass at least once; pass^3: only a passes every time.
    assert.ok(Math.abs(r.passAtK! - 2 / 3) < 1e-12);
    assert.ok(Math.abs(r.passHatK! - 1 / 3) < 1e-12);
    assert.deepEqual(r.flaky, ["b"]);
    assert.deepEqual(r.neverPassed, ["c"]);
    assert.deepEqual(r.failing, ["b", "c"]);
    assert.equal(r.ok, true, "a capability suite never fails on its score");
    assert.equal(r.saturated, false);
    assert.equal(r.trialsPerTask, 3);
    assert.match(renderSuiteReport(r, { color: false }), /flaky: b\. These pass some trials and fail others; pass\^3 counts them as failures\./);
  });

  it("leaves pass@k and pass^k out with one trial per task, and says why", () => {
    const r = suiteReport("s", "capability", [task("a", [P]), task("b", [F])]);
    assert.equal(r.k, 1);
    assert.equal(r.passAtK, undefined);
    assert.equal(r.passHatK, undefined);
    assert.ok(r.notes.some((n) => /one trial per task/.test(n)));
    assert.ok(r.notes.some((n) => /2 tasks: a suite this small/.test(n)));
  });

  // Seen: --trials 3, where rate limits left task-0 one graded trial. The report said "1 trial
  // each", asked for the --trials 3 already passed, and said pass^1 counts flaky tasks as failures.
  it("counts the trials the user ran, and names the task errors left one graded trial", () => {
    const tasks = [task("task-0", [P, U, U]), task("task-1", [P, P, F]), task("task-2", [P, P, F]), ...[3, 4, 5].map((i) => task(`task-${i}`, [P, P, P]))];
    const r = suiteReport("s", "capability", tasks);
    assert.equal(r.k, 1, "k stays the fewest graded trials");
    assert.equal(r.trialsPerTask, 3);
    assert.equal(r.passAtK, undefined);
    assert.equal(r.passHatK, undefined);
    assert.ok(r.notes.some((n) => /^pass@k and pass\^k are left out: task-0 has one graded trial; its other trials had an unknown outcome \(infrastructure or grader errors\)$/.test(n)), r.notes.join("\n"));
    assert.ok(!r.notes.some((n) => /one trial per task/.test(n)));
    const text = renderSuiteReport(r, { color: false });
    assert.match(text, /capability suite · 6 tasks · 3 trials each/);
    assert.match(text, /flaky: task-1, task-2\. These pass some trials and fail others\.$/m);
    assert.doesNotMatch(text, /--trials 3/);
    assert.doesNotMatch(text, /pass\^1 counts/);
    const md = renderSuitesMarkdown([{ suite: "s", report: r }]);
    assert.match(md, /^- Pass@k and pass\^k are left out: task-0 has one graded trial;/m);
    assert.doesNotMatch(md, /--trials 3/);

    // A cancelled run that left a task one trial says so, and the header gives the range.
    const cut = suiteReport("s", "capability", [task("a", [P, U]), task("b", [F]), task("c", [P, P, F])]);
    assert.equal(cut.trialsPerTask, 3);
    assert.ok(cut.notes.includes("pass@k and pass^k are left out: a has one graded trial; its other trials had an unknown outcome (infrastructure or grader errors); b ran one trial"), cut.notes.join("\n"));
    assert.match(renderSuiteReport(cut, { color: false }), /3 tasks · 1-3 trials each/);
    assert.equal(suiteReport("s", "capability", [task("a", [U])]).trialsPerTask, 1);
    assert.equal("trialsPerTask" in suiteReport("s", "capability", [task("a", [])]), false, "absent when no task ran a trial");
  });

  it("fails a regression suite when a task fails most of its trials, not when it is only flaky", () => {
    assert.equal(suiteReport("s", "regression", [task("a", [P, P, F]), task("b", [P, P, P])]).ok, true);
    const bad = suiteReport("s", "regression", [task("a", [P, F, F]), task("b", [P, P, P])]);
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.failing, ["a"]);
  });

  it("keeps unknown outcomes out of every rate, and fails a regression suite with an ungraded task", () => {
    const r = suiteReport("s", "regression", [task("a", [P, U, P]), task("b", [U, U])]);
    assert.equal(r.trials, 2);
    assert.equal(r.unknown, 3);
    assert.equal(r.k, 2, "k is the fewest known trials of a graded task");
    assert.equal(r.ok, false);
    assert.ok(r.notes.some((n) => /3 trials with an unknown outcome/.test(n)));
    assert.match(renderSuiteReport(r, { color: false }), /1 of 2 tasks have no graded trial/);
    const none = suiteReport("s", "regression", [task("a", [U])]);
    assert.equal(none.ok, false);
    assert.match(renderSuiteReport(none, { color: false }), /nothing was graded, so it can't pass/);
  });

  it("says cases or prompts for dataset and trigger suites", () => {
    const cases = suiteReport("s", "regression", [task("a", [P]), task("b", [U])], "case");
    assert.equal(cases.unit, "case");
    assert.ok(cases.notes.some((n) => /^one trial per case/.test(n)));
    assert.ok(cases.notes.some((n) => /^2 cases: a suite this small .* 20 to 50 cases/.test(n)));
    const text = renderSuiteReport(cases, { color: false });
    assert.match(text, /regression suite · 2 cases · 1 trial each/);
    assert.match(text, /^case\s+passed/m);
    assert.match(text, /1 of 2 cases have no graded trial/);
    assert.doesNotMatch(text, /\btasks?\b/);
    const prompts = renderSuiteReport(suiteReport("s", "capability", [task("p1", [P, F, F]), task("p2", [F, F, F])], "prompt"), { color: false });
    assert.match(prompts, /2 prompts · 3 trials each/);
    assert.match(prompts, /a prompt counts when any of 3 trials passes/);
    assert.match(prompts, /a prompt no trial passes is most often a broken prompt or grader/);
    assert.doesNotMatch(prompts, /\btasks?\b/);
  });

  it("warns when a capability suite saturates", () => {
    const tasks = Array.from({ length: 10 }, (_, i) => task(`t${i}`, i === 0 ? [P, F] : [P, P]));
    assert.equal(suiteReport("s", "capability", tasks).saturated, true);
    assert.equal(suiteReport("s", "regression", tasks).saturated, false, "a regression suite is meant to pass");
    assert.match(renderSuiteReport(suiteReport("s", "capability", tasks), { color: false }), /saturated: 90% of tasks pass every trial/);
  });

  it("renders the transcript of a failed trial, else its reason", () => {
    const r = suiteReport("s", "capability", [
      task("agent-task", [P, { pass: false, sessionId: "0123456789abcdefXYZ" }]),
      task("case", [{ pass: false, reason: 'exact: expected "bug", got "other"' }]),
    ]);
    const text = renderSuiteReport(r, { color: false, transcript: (id) => `coding.sh show ${id.slice(0, 12)}` });
    assert.match(text, /pass@1  33\.3%/);
    assert.match(text, /agent-task\s+1\/2\s+flaky\s+coding\.sh show 0123456789ab/);
    assert.match(text, /case\s+0\/1\s+never\s+exact: expected "bug", got "other"/);
    assert.match(text, /never passed: case\. Read its transcript or output first/);
  });

  it("names the error of a trial with no outcome when no graded trial failed, and lists the tasks when nothing was graded", () => {
    const setup = { pass: false, unknown: true, reason: "setup `npm ci` exited 1: npm ERR! missing lockfile" };
    const r = suiteReport("s", "regression", [
      task("logged-out", [{ pass: false, unknown: true, sessionId: "0123456789abcdefXYZ", reason: "agent login failed: Invalid API key" }]),
      task("retried", [setup, P]),
      task("failing", [setup, { pass: false, reason: "verifier exit 1" }]),
    ]);
    assert.equal(r.rows[0]!.unknownReason, "agent login failed: Invalid API key");
    const text = renderSuiteReport(r, { color: false, transcript: (id) => `coding.sh show ${id.slice(0, 12)}` });
    assert.match(text, /logged-out\s+—\s+unknown\s+agent login failed: Invalid API key$/m);
    assert.match(text, /retried\s+1\/1\s+ok\s+setup `npm ci` exited 1: npm ERR! missing lockfile$/m);
    assert.match(text, /failing\s+0\/1\s+never\s+verifier exit 1$/m, "a graded failure comes first");
    const md = renderSuitesMarkdown([{ suite: "s", report: r }]);
    assert.match(md, /^\| logged-out \| — \| unknown \| agent login failed: Invalid API key \|$/m);
    assert.match(md, /^\| retried \| 1\/1 \| ok \| setup `npm ci` exited 1: npm ERR! missing lockfile \|$/m);

    const none = renderSuiteReport(suiteReport("s", "regression", [task("setup-only", [setup])]), { color: false });
    assert.match(none, /no trial finished with a known outcome/);
    assert.match(none, /setup-only\s+—\s+unknown\s+setup `npm ci` exited 1: npm ERR! missing lockfile$/m);
    assert.match(none, /nothing was graded, so it can't pass/);
    assert.doesNotMatch(none, /pass@1/);
  });
});

describe("renderSuitesMarkdown", () => {
  it("renders one row per suite and each suite's tasks, open when the suite failed", () => {
    const reg = suiteReport("triage", "regression", [
      task("billing", [P, P]),
      task("wrong | color <b>", [{ pass: false, reason: 'exact: expected "bug", got "other"' }, F]),
      task("crash", [P, { pass: false, sessionId: "0123456789abcdefXYZ" }]),
    ]);
    const hill = suiteReport("hill", "capability", [task("a", [P]), task("b", [P])]);
    const md = renderSuitesMarkdown(
      [
        { suite: "triage", report: reg, extra: ["experiment exp_1"] },
        { suite: "hill", report: hill },
        { suite: "pdf", exitCode: 130 },
      ],
      { transcript: (id) => `coding.sh show ${id.slice(0, 12)}` },
    );
    assert.equal(
      md,
      [
        "### Evals: 2 of 3 suites failed",
        "",
        "| Suite | Purpose | Size | Trials passed | pass@1 (95% CI) | pass@k | pass^k | Result |",
        "| --- | --- | ---: | ---: | --- | ---: | ---: | --- |",
        "| triage | regression | 3 tasks | 3/6 | 50.0% [18.8%, 81.2%] | 66.7% (k=2) | 33.3% (k=2) | **fail**: wrong \\| color &lt;b&gt; fails most trials |",
        "| hill | capability | 2 tasks | 2/2 | 100.0% [34.2%, 100.0%] | — | — | not gated (saturated) |",
        "| pdf | | | | | | | **fail**: no report (exit 130) |",
        "",
        "<details open><summary>triage: 3 tasks, 2 with a failed or ungraded trial</summary>",
        "",
        "| Task | Passed | | First failure |",
        "| --- | ---: | --- | --- |",
        "| wrong \\| color &lt;b&gt; | 0/2 | never | exact: expected \"bug\", got \"other\" |",
        "| crash | 1/2 | flaky | `coding.sh show 0123456789ab` |",
        "| billing | 2/2 | ok |  |",
        "",
        "- Never passed: wrong | color &lt;b&gt;. A task no trial passes is most often a broken task or grader; read its transcript or output first.",
        "- Flaky: crash. These pass some trials and fail others.",
        "- 3 tasks: a suite this small only shows large changes; grow it toward 20 to 50 tasks from real failures.",
        "- experiment exp_1",
        "",
        "</details>",
        "",
        "<details><summary>hill: 2 tasks, every trial passed</summary>",
        "",
        "| Task | Passed | | First failure |",
        "| --- | ---: | --- | --- |",
        "| a | 1/1 | ok |  |",
        "| b | 1/1 | ok |  |",
        "",
        "- Saturated: this capability suite can no longer show improvement. Add harder tasks, or make it a regression suite.",
        "- One trial per task: agents vary from run to run, so pass@k and pass^k need --trials 3 or more.",
        "- 2 tasks: a suite this small only shows large changes; grow it toward 20 to 50 tasks from real failures.",
        "",
        "</details>",
        "",
      ].join("\n"),
    );
  });

  it("names the CLI as the user's shell runs it in the line under a long table", () => {
    const r = suiteReport("s", "regression", [task("a", [P]), task("b", [P]), task("c", [P])]);
    assert.match(renderSuitesMarkdown([{ suite: "s", report: r }], { limit: 1 }), /\n2 more tasks: `coding\.sh eval run s --json` lists them all\.\n/);
    assert.match(renderSuitesMarkdown([{ suite: "s", report: r }], { limit: 1, bin: "codingsh" }), /\n2 more tasks: `codingsh eval run s --json` lists them all\.\n/);
  });

  it("says when every suite passed", () => {
    const ok = suiteReport("s", "regression", [task("a", [P, P])]);
    assert.match(renderSuitesMarkdown([{ suite: "s", report: ok }]), /^### Evals: the suite passed\n[\s\S]*\| pass \|/);
    assert.match(renderSuitesMarkdown([{ suite: "s", report: ok }, { suite: "t", report: ok }]), /^### Evals: all 2 suites passed/);
  });
});
