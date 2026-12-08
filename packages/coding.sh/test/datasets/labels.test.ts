// Case labels: a session's categorical and boolean scores, kept on its case as metadata.labels,
// and an experiment's pass rate split by each label's values.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Score } from "../../src/core/types.ts";
import { createDataset, datasetToCsv, casesFromCsv } from "../../src/datasets/dataset.ts";
import type { Case, ExperimentResult } from "../../src/datasets/types.ts";
import { caseLabels, countLabels, labelsOf, stampLabels, summarizeLabels } from "../../src/datasets/labels.ts";
import { exactGrader } from "../../src/graders/builtin.ts";
import { compareExperiments } from "../../src/experiments/compare.ts";
import { renderComparison, renderExperiment } from "../../src/experiments/render.ts";
import { runExperiment } from "../../src/experiments/run.ts";
import { signedPct } from "../../src/experiments/text.ts";
import { clusteredBootstrap } from "../../src/stats/cluster.ts";
import { pairedBootstrap, wilson } from "../../src/stats/interval.ts";

const score = (over: Partial<Score>): Score => ({ id: "s", target: "session", targetId: "x", name: "failure", dataType: "categorical", value: "tool-error", source: "judge", by: "t", ts: 1, ...over });

describe("caseLabels", () => {
  it("keeps the newest categorical or boolean score per name and source, sorted, and drops numeric and text scores", () => {
    const labels = caseLabels([
      score({ id: "1", value: "wrong-file", ts: 1 }),
      score({ id: "2", value: "tool-error", ts: 2 }),
      score({ id: "3", source: "human", value: "outage", ts: 1 }),
      score({ id: "4", name: "resolved", dataType: "boolean", value: false, source: "human" }),
      score({ id: "5", name: "quality", dataType: "numeric", value: 0.4 }),
      score({ id: "6", name: "note", dataType: "text", value: "long prose" }),
    ]);
    assert.deepEqual(labels, [
      { name: "failure", source: "human", value: "outage" },
      { name: "failure", source: "judge", value: "tool-error" },
      { name: "resolved", source: "human", value: false },
    ]);
  });
});

describe("labelsOf", () => {
  it("reads metadata.labels as name@source → value and skips malformed entries", () => {
    assert.equal(labelsOf({}), undefined);
    assert.equal(labelsOf({ metadata: { labels: "x" } }), undefined);
    assert.equal(labelsOf({ metadata: { labels: [{ name: "a" }, null, 3] } }), undefined);
    const got = labelsOf({ metadata: { labels: [{ name: "failure", source: "judge", value: "__proto__" }, { name: "ok", source: "human", value: true }, { name: "", source: "x", value: "y" }] } })!;
    assert.deepEqual(Object.entries(got), [
      ["failure@judge", "__proto__"],
      ["ok@human", "true"],
    ]);
  });

  it("survives a CSV round trip, and a dataset without labels reads as before", () => {
    const labels = [{ name: "failure", source: "judge", value: "tool-error" }];
    const ds = createDataset({ name: "l", cases: [{ id: "a", input: "1", metadata: { labels } }, { id: "b", input: "2" }] });
    const back = casesFromCsv(datasetToCsv(ds)) as Case[];
    assert.deepEqual(labelsOf(back.find((c) => c.id === "a")!), { "failure@judge": "tool-error" });
    assert.equal(labelsOf(back.find((c) => c.id === "b")!), undefined);
  });
});

describe("summarizeLabels", () => {
  it("is undefined with no labelled run, splits by each value, and leaves ungraded runs and unlabelled cases out", () => {
    assert.equal(summarizeLabels([{ caseId: "a", pass: true }], 1), undefined);
    const s = summarizeLabels(
      [
        { caseId: "a", labels: { "failure@judge": "tool-error", "ok@human": "false" }, pass: true },
        { caseId: "b", labels: { "failure@judge": "tool-error" }, pass: false },
        { caseId: "c", labels: { "failure@judge": "wrong-file" }, pass: false, ungraded: true },
        { caseId: "d", pass: true },
      ],
      1,
    )!;
    assert.deepEqual(Object.keys(s), ["failure@judge", "ok@human"]);
    assert.deepEqual(s["failure@judge"]!["tool-error"], { cases: 2, n: 2, passed: 1, passRate: wilson(1, 2) });
    assert.deepEqual(s["failure@judge"]!["wrong-file"], { cases: 1, n: 1, passed: 0, ungraded: 1, passRate: wilson(0, 0) });
    assert.deepEqual(s["ok@human"]!["false"], { cases: 1, n: 1, passed: 1, passRate: wilson(1, 1) });
  });

  it("counts cases per value, the most first", () => {
    const l = (value: string) => ({ metadata: { labels: [{ name: "failure", source: "judge", value }] } });
    assert.deepEqual(Object.entries(countLabels([l("b"), l("a"), l("a"), {}])["failure@judge"]!), [
      ["a", 2],
      ["b", 1],
    ]);
  });

  it("stamps labels onto runs of labelled cases only", () => {
    const runs = stampLabels([{ caseId: "a" }, { caseId: "b" }], [{ id: "a", metadata: { labels: [{ name: "f", source: "judge", value: "x" }] } }, { id: "b" }]);
    assert.deepEqual(runs, [{ caseId: "a", labels: { "f@judge": "x" } }, { caseId: "b" }]);
  });
});

describe("an experiment over labelled cases", () => {
  it("reports and prints the pass rate per label value", async () => {
    const lab = (value: string) => ({ labels: [{ name: "failure", source: "judge", value }] });
    const ds = createDataset({
      name: "failures",
      cases: [
        { id: "t1", input: "a", expected: "A", metadata: lab("tool-error") },
        { id: "t2", input: "b", expected: "B", metadata: lab("tool-error") },
        { id: "w1", input: "c", expected: "C", metadata: lab("wrong-file") },
        { id: "plain", input: "d", expected: "D" },
      ],
    });
    // Upper-cases every input but "b", so one tool-error case fails.
    const task = async (input: unknown) => (input === "b" ? "?" : String(input).toUpperCase());
    const r = await runExperiment({ name: "fix", dataset: ds, task, graders: [exactGrader()] });
    assert.deepEqual(r.runs.find((x) => x.caseId === "t1")!.labels, { "failure@judge": "tool-error" });
    assert.equal("labels" in r.runs.find((x) => x.caseId === "plain")!, false);
    assert.equal(r.summary.labels!["failure@judge"]!["tool-error"]!.passed, 1);
    assert.equal(r.summary.labels!["failure@judge"]!["wrong-file"]!.passed, 1);
    assert.match(renderExperiment(r, { color: false }), /^label {3}failure@judge: tool-error 50\.0% \(1\/2\) {2}wrong-file 100\.0% \(1\/1\)$/m);

    const plain = createDataset({ name: "plain", cases: [{ input: "a", expected: "A" }] });
    const p = await runExperiment({ name: "p", dataset: plain, task, graders: [exactGrader()] });
    assert.equal("labels" in p.summary, false);
    assert.doesNotMatch(renderExperiment(p, { color: false }), /^label /m);
  });
});

describe("exp compare split by label", () => {
  // Three wrong-file cases, one tool-error case and an unlabelled one. The old version passes w1
  // and "plain"; the new one also fixes w2 and w3, and still fails the tool-error case.
  const labels = (failure: string, resolved?: boolean) => {
    const list: { name: string; source: string; value: string | boolean }[] = [{ name: "failure", source: "judge", value: failure }];
    if (resolved !== undefined) list.push({ name: "resolved", source: "human", value: resolved });
    return { labels: list };
  };
  const ds = createDataset({
    name: "failures",
    cases: [
      { id: "w1", input: "W1|W1", expected: "W1", metadata: labels("wrong-file") },
      { id: "w2", input: "?|W2", expected: "W2", metadata: labels("wrong-file", false) },
      { id: "w3", input: "?|W3", expected: "W3", metadata: labels("wrong-file") },
      { id: "t1", input: "?|?", expected: "T1", metadata: labels("tool-error") },
      { id: "plain", input: "P|P", expected: "P" },
    ],
  });
  // Each input is "<old version's output>|<new version's output>".
  const oldTask = async (input: unknown) => String(input).split("|")[0]!;
  const newTask = async (input: unknown) => String(input).split("|")[1]!;
  const boot = { iters: 200, seed: 0x5eed, alpha: 0.05 };
  // A result as a version before case labels stored it: no labels on its runs.
  const unlabelled = (r: ExperimentResult): ExperimentResult => ({ ...r, runs: r.runs.map(({ labels: _, ...run }) => run) });

  it("gives A, B, B − A and its paired interval per value, and prints one block per label", async () => {
    const A = await runExperiment({ name: "old", dataset: ds, task: oldTask, graders: [exactGrader()] });
    const B = await runExperiment({ name: "new", dataset: ds, task: newTask, graders: [exactGrader()] });
    const c = compareExperiments(A, B, { iters: boot.iters });
    // Per-case B − A in case id order: w1 0, w2 +1, w3 +1.
    const wrong = pairedBootstrap([0, 1, 1], boot);
    assert.deepEqual(c.labels, {
      "failure@judge": {
        "tool-error": { paired: 1, a: 0, b: 0, diff: { mean: 0, lo: 0, hi: 0 } },
        "wrong-file": { paired: 3, a: 1 / 3, b: 1, diff: { mean: wrong.mean, lo: wrong.lo, hi: wrong.hi } },
      },
      "resolved@human": { false: { paired: 1, a: 0, b: 1, diff: { mean: 1, lo: 1, hi: 1 } } },
    });
    assert.equal(c.labels!["failure@judge"]!["wrong-file"]!.diff.mean, 2 / 3);
    const text = renderComparison(c, { color: false, a: A, b: B });
    // The values with the most cases first: wrong-file (3) before tool-error (1).
    const ci = `[${signedPct(wrong.lo)}, ${signedPct(wrong.hi)}]`;
    const block = [
      "label   failure@judge (paired cases per value, 95% paired bootstrap)",
      "value       cases      A       B    B − A  95% CI",
      `----------  -----  -----  ------  -------  ${"-".repeat(ci.length)}`,
      `wrong-file      3  33.3%  100.0%  +66.7pp  ${ci}`,
      "tool-error      1   0.0%    0.0%    0.0pp  [0.0pp, 0.0pp]",
    ];
    assert.ok(text.includes(`\n\n${block.join("\n")}\n`), text);
    assert.match(text, /^label {3}resolved@human \(paired cases per value, 95% paired bootstrap\)$/m);
    assert.match(text, /^false {6}1 {2}0\.0% {2}100\.0% {2}\+100\.0pp {2}\[\+100\.0pp, \+100\.0pp\]$/m);
  });

  it("resamples clusters within each value when the comparison is clustered, and says so", async () => {
    const A = await runExperiment({ name: "old", dataset: ds, task: oldTask, graders: [exactGrader()] });
    const B = await runExperiment({ name: "new", dataset: ds, task: newTask, graders: [exactGrader()] });
    const of = new Map([
      ["w1", "r1"],
      ["w2", "r1"],
      ["w3", "r2"],
      ["t1", "r2"],
      ["plain", "r3"],
    ]);
    const c = compareExperiments(A, B, { iters: boot.iters, cluster: { key: "repo", of } });
    const wrong = clusteredBootstrap([0, 1, 1], ["r1", "r1", "r2"], boot);
    assert.deepEqual(c.labels!["failure@judge"]!["wrong-file"]!.diff, { mean: wrong.mean, lo: wrong.lo, hi: wrong.hi });
    assert.match(renderComparison(c, { color: false, a: A, b: B }), /^label {3}failure@judge \(paired cases per value, 95% cluster bootstrap over repo\)$/m);
  });

  it("takes labels from either side, and splits a case its sides disagree on by B's label", async () => {
    const A = await runExperiment({ name: "old", dataset: ds, task: oldTask, graders: [exactGrader()] });
    const B = await runExperiment({ name: "new", dataset: ds, task: newTask, graders: [exactGrader()] });
    const same = compareExperiments(A, B, { iters: boot.iters });
    const both = same.labels;
    assert.equal("labelsChanged" in same, false);
    assert.deepEqual(compareExperiments(unlabelled(A), B, { iters: boot.iters }).labels, both);
    assert.deepEqual(compareExperiments(A, unlabelled(B), { iters: boot.iters }).labels, both);
    const relabel = (r: ExperimentResult): ExperimentResult => ({ ...r, runs: r.runs.map((x) => (x.caseId === "w2" ? { ...x, labels: { "failure@judge": "tool-error" } } : x)) });
    const paired = (labels: NonNullable<typeof both>) => Object.fromEntries(Object.entries(labels["failure@judge"]!).map(([v, x]) => [v, x.paired]));
    // B's dataset relabelled w2 as a tool error: w2 stays in, under tool-error, and is counted.
    const c = compareExperiments(A, relabel(B), { iters: boot.iters });
    assert.equal(c.labelsChanged, 1);
    assert.deepEqual(paired(c.labels!), { "tool-error": 2, "wrong-file": 2 });
    // t1 fails on both sides; w2 fails on A and passes on B.
    assert.deepEqual([c.labels!["failure@judge"]!["tool-error"]!.a, c.labels!["failure@judge"]!["tool-error"]!.b], [0, 0.5]);
    // resolved@human is on A's run of w2 only: a label one side lacks is no change.
    assert.equal(c.labels!["resolved@human"]!["false"]!.paired, 1);
    assert.match(renderComparison(c, { color: false, a: A, b: relabel(B) }), /^1 case has other labels in B than in A: split by B's$/m);
    // A relabelled instead: w2 goes by B's wrong-file.
    const back = compareExperiments(relabel(A), B, { iters: boot.iters });
    assert.equal(back.labelsChanged, 1);
    assert.deepEqual(paired(back.labels!), { "tool-error": 1, "wrong-file": 3 });
    assert.doesNotMatch(renderComparison(same, { color: false, a: A, b: B }), /other labels in B/);
  });

  it("says nothing about labels when neither side's runs have one", async () => {
    const A = await runExperiment({ name: "old", dataset: ds, task: oldTask, graders: [exactGrader()] });
    const B = await runExperiment({ name: "new", dataset: ds, task: newTask, graders: [exactGrader()] });
    const c = compareExperiments(unlabelled(A), unlabelled(B), { iters: boot.iters });
    assert.equal("labels" in c, false);
    assert.equal(c.paired, 5);
    assert.doesNotMatch(renderComparison(c, { color: false, a: A, b: B }), /^label /m);

    const plain = createDataset({ name: "plain", cases: [{ id: "p", input: "x|x", expected: "x" }] });
    const P = await runExperiment({ name: "p", dataset: plain, task: oldTask, graders: [exactGrader()] });
    const cp = compareExperiments(P, P, { iters: 50 });
    assert.equal("labels" in cp, false);
    assert.doesNotMatch(renderComparison(cp, { color: false, a: P, b: P }), /^label /m);
  });
});
