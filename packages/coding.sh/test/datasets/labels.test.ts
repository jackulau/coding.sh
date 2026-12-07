// Case labels: a session's categorical and boolean scores, kept on its case as metadata.labels,
// and an experiment's pass rate split by each label's values.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Score } from "../../src/core/types.ts";
import { createDataset, datasetToCsv, casesFromCsv } from "../../src/datasets/dataset.ts";
import type { Case } from "../../src/datasets/types.ts";
import { caseLabels, countLabels, labelsOf, stampLabels, summarizeLabels } from "../../src/datasets/labels.ts";
import { exactGrader } from "../../src/graders/builtin.ts";
import { renderExperiment } from "../../src/experiments/render.ts";
import { runExperiment } from "../../src/experiments/run.ts";
import { wilson } from "../../src/stats/interval.ts";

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
