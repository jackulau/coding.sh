// experiment_compare splits a comparison by case kind and by case label, as exp compare does: rounded,
// a label's values with the most paired cases first, at most `limit` of each list with a count of the
// rest, and neither field when no paired case has a kind or a label.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { openContext } from "../../src/core/context.ts";
import { createDataset } from "../../src/datasets/dataset.ts";
import { FileEvalStore } from "../../src/datasets/store.ts";
import type { CaseKind } from "../../src/datasets/types.ts";
import { runExperiment } from "../../src/experiments/run.ts";
import { exactGrader } from "../../src/graders/builtin.ts";
import { buildTools } from "../../src/mcp/tools.ts";
import { schemaViolations } from "../../src/toolevals/jsonschema.ts";
import { sandbox, type Sandbox } from "../cli/_cmd.ts";

const tool = buildTools().find((t) => t.name === "experiment_compare")!;
const ids: Record<string, string> = {};
let sb: Sandbox;

// Each input is "<old version's output>|<new version's output>".
const oldTask = async (input: unknown) => String(input).split("|")[0]!;
const newTask = async (input: unknown) => String(input).split("|")[1]!;
const labels = (failure: string, resolved?: boolean) => {
  const list: { name: string; source: string; value: string | boolean }[] = [{ name: "failure", source: "judge", value: failure }];
  if (resolved !== undefined) list.push({ name: "resolved", source: "human", value: resolved });
  return { labels: list };
};
const kase = (id: string, input: string, kind?: CaseKind, metadata?: Record<string, unknown>) => {
  const c: Record<string, unknown> = { id, input, expected: id.toUpperCase() };
  if (kind) c.kind = kind;
  if (metadata) c.metadata = metadata;
  return c;
};

before(async () => {
  sb = sandbox();
  assert.ok(sb.env.CODING_SH_HOME?.startsWith(sb.root), "CODING_SH_HOME must be a temp dir");
  await sb.seed([]);
  // The new version fixes b1 and b2, still fails b3 and breaks the guard g2; c1 and plain pass on both.
  const split = createDataset({
    name: "split",
    cases: [
      kase("b1", "?|B1", "bad", labels("wrong-file")),
      kase("b2", "?|B2", "bad", labels("wrong-file")),
      kase("b3", "?|?", "bad", labels("tool-error", false)),
      kase("g1", "G1|G1", "guard"),
      kase("g2", "G2|?", "guard", labels("timeout")),
      kase("c1", "C1|C1", "control"),
      kase("plain", "PLAIN|PLAIN"),
    ],
  });
  const plain = createDataset({ name: "plain", cases: [kase("p1", "P1|P1"), kase("p2", "?|P2")] });
  const ctx = await openContext({ env: sb.env, cwd: sb.root });
  try {
    const evals = new FileEvalStore({ env: sb.env, index: ctx.index });
    for (const [name, dataset, task] of [["old", split, oldTask], ["new", split, newTask], ["plain-old", plain, oldTask], ["plain-new", plain, newTask]] as const) {
      const r = await runExperiment({ name, dataset, task, graders: [exactGrader()] });
      await evals.putExperiment(r);
      ids[name] = r.id;
    }
  } finally {
    await ctx.close();
  }
});
after(() => sb?.cleanup());

async function compare(args: Record<string, unknown>): Promise<any> {
  const ctx = await openContext({ env: sb.env, cwd: sb.root });
  try {
    const out = await tool.run(args, { env: sb.env, cwd: sb.root, now: () => Date.now(), store: async () => ctx });
    assert.deepEqual(schemaViolations(out, tool.outputSchema), [], "experiment_compare answers to its outputSchema");
    return out;
  } finally {
    await ctx.close();
  }
}

describe("experiment_compare by case kind and label", () => {
  it("returns exp compare's split by kind and by label, rounded, with the kind notes in warnings", async () => {
    const r = await compare({ baseline: ids.old, candidate: ids.new });
    assert.deepEqual(r.kinds, [
      { kind: "bad", paired: 3, baseline: 0, candidate: 0.6667, fixed: 2, fixedCases: ["b1", "b2"], stillFailing: 1, stillFailingCases: ["b3"], passedBefore: 0 },
      { kind: "guard", paired: 2, baseline: 1, candidate: 0.5, broken: 1, brokenCases: ["g2"] },
      { kind: "control", paired: 1, baseline: 1, candidate: 1, broken: 0 },
    ]);
    // wrong-file has the most cases, so it comes first, then timeout and tool-error by name.
    assert.deepEqual(r.labels, [
      {
        key: "failure@judge",
        values: [
          { value: "wrong-file", paired: 2, baseline: 0, candidate: 1, diff: 1, lo: 1, hi: 1 },
          { value: "timeout", paired: 1, baseline: 1, candidate: 0, diff: -1, lo: -1, hi: -1 },
          { value: "tool-error", paired: 1, baseline: 0, candidate: 0, diff: 0, lo: 0, hi: 0 },
        ],
      },
      { key: "resolved@human", values: [{ value: "false", paired: 1, baseline: 0, candidate: 0, diff: 0, lo: 0, hi: 0 }] },
    ]);
    assert.ok(r.warnings.includes("1 of 3 bad case(s) still fail on B: b3"), r.warnings.join("\n"));
    assert.ok(r.warnings.includes("regression: 1 guard case(s) passed on A and fail on B: g2"), r.warnings.join("\n"));
  });

  it("keeps at most limit values per label and ids per kind list, and counts the values left out", async () => {
    const two = await compare({ baseline: ids.old, candidate: ids.new, limit: 2 });
    assert.deepEqual(two.labels[0].values.map((v: { value: string }) => v.value), ["wrong-file", "timeout"]);
    assert.equal(two.labels[0].moreValues, 1);
    assert.equal(Object.hasOwn(two.labels[1], "moreValues"), false, "resolved@human has one value");
    const one = await compare({ baseline: ids.old, candidate: ids.new, limit: 1 });
    assert.deepEqual(one.labels[0].values.map((v: { value: string }) => v.value), ["wrong-file"]);
    assert.equal(one.labels[0].moreValues, 2);
    assert.deepEqual([one.kinds[0].fixed, one.kinds[0].fixedCases], [2, ["b1"]]);
  });

  it("has neither field when no case has a kind or a label", async () => {
    const r = await compare({ baseline: ids["plain-old"], candidate: ids["plain-new"] });
    assert.equal(r.paired, 2);
    assert.equal(Object.hasOwn(r, "kinds"), false);
    assert.equal(Object.hasOwn(r, "labels"), false);
  });
});
