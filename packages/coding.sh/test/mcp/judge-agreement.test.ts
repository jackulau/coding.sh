// judge_agreement and review_queues: a judge's labels and a person's, checked over MCP. Scores
// are stored the way judge label and review done store them; judge_agreement must answer what
// `coding.sh judge agreement --json` prints, and review_queues what `review list` counts.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import * as judgeCmd from "../../src/cli/commands/judge.ts";
import * as review from "../../src/cli/commands/review.ts";
import { openContext } from "../../src/core/context.ts";
import type { IndexStore } from "../../src/core/types.ts";
import { ToolError } from "../../src/mcp/protocol.ts";
import { buildTools, PAGE_LIMIT } from "../../src/mcp/tools.ts";
import * as score from "../../src/scores/cli.ts";
import { addScore } from "../../src/scores/scores.ts";
import { registerIndexStore } from "../../src/store/factory.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { schemaViolations } from "../../src/toolevals/jsonschema.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "../cli/_cmd.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");
const NOW = T0 + 3_600_000;
const tools = new Map(buildTools().map((t) => [t.name, t]));
const agreementTool = tools.get("judge_agreement")!;
const queuesTool = tools.get("review_queues")!;

/** 16 bug sessions (b01..b16) and 8 feature sessions (f01..f08). */
const IDS = [...Array.from({ length: 16 }, (_, i) => `b${String(i + 1).padStart(2, "0")}`), ...Array.from({ length: 8 }, (_, i) => `f${String(i + 1).padStart(2, "0")}`)];
/** The judge calls b01 and b02 a feature; a person calls every session what its prefix says. */
const judgeSays = (id: string) => (id.startsWith("f") || id === "b01" || id === "b02" ? "feature" : "bug");
const personSays = (id: string) => (id.startsWith("f") ? "feature" : "bug");

let sb: Sandbox;

before(async () => {
  sb = sandbox({ CODING_SH_USER: "ana" });
  assert.ok(sb.env.CODING_SH_HOME && sb.env.CODING_SH_HOME.startsWith(sb.root), "CODING_SH_HOME must be a temp dir");
  await sb.seed(IDS.map((id, i) => mkSession(id, T0 + i * 60_000)));
  const ctx = await openContext({ env: sb.env, cwd: sb.root });
  try {
    for (const id of IDS) await addScore(ctx.index, { target: "session", targetId: id, name: "kind", value: judgeSays(id) }, { source: "judge", by: "judge:fake", now: T0 });
  } finally {
    await ctx.close();
  }
});
after(() => sb.cleanup());

async function call(name: string, args: Record<string, unknown>, s: Sandbox = sb): Promise<any> {
  const tool = tools.get(name)!;
  assert.deepEqual(schemaViolations(args, tool.inputSchema), [], `${name} takes ${JSON.stringify(args)}`);
  const ctx = await openContext({ env: s.env, cwd: s.root });
  try {
    const out = await tool.run(args, { env: s.env, cwd: s.root, now: () => NOW, store: async () => ctx });
    assert.deepEqual(schemaViolations(out, tool.outputSchema), [], `${name} answers to its outputSchema`);
    return out;
  } finally {
    await ctx.close();
  }
}

/** What `coding.sh judge agreement <name> --json` prints with these flags. */
async function cli(flags: Record<string, string | number> = {}): Promise<any> {
  const r = await runCmd(judgeCmd, sb, { action: "agreement", positionals: ["kind"], flags, json: true });
  assert.equal(r.error, undefined, String(r.error));
  return r.json;
}

/** Label the queue's next `count` items by hand, as review next and review done do. */
async function labelByHand(queue: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const r = await runCmd(review, sb, { action: "next", positionals: [queue], json: true });
    const it = r.json.next;
    assert.ok(it, `item ${i} of ${count}`);
    const d = await runCmd(review, sb, { action: "done", positionals: [queue, String(it.item), personSays(it.targetId)], json: true });
    assert.equal(d.error, undefined, String(d.error));
  }
}

describe("judge_agreement and review_queues", () => {
  test("are read-only, idempotent and local", () => {
    for (const t of [agreementTool, queuesTool]) {
      assert.deepEqual(t.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, t.name);
    }
    assert.deepEqual((agreementTool.inputSchema as { required: string[] }).required, ["name"]);
  });

  test("before anyone labels: too few, the CLI's steps, and no queues", async () => {
    assert.deepEqual(await call("review_queues", {}), { items: [] });
    const r = await call("judge_agreement", { name: "kind" });
    assert.deepEqual([r.judged, r.n, r.people, r.verdict], [24, 0, 0, "too-few"]);
    assert.match(r.next[0], /score config kind --type categorical --categories .?bug,feature,abstained.?$/);
    assert.match(r.next[1], /review create kind-check --where (['\"]?)has:score\.kind@judge -has:score\.kind@human\1 --config kind --sample 30 --stratify kind$/);
    assert.deepEqual(r, await cli());
  });

  test("a queue part done: review_queues counts what is left, and judge_agreement reads the labels so far", async () => {
    for (const [mod, action, positionals, flags] of [
      [score, "config", ["kind"], { type: "categorical", categories: ["bug,feature,abstained"] }],
      [review, "create", ["kind-check"], { where: "has:score.kind@judge", config: "kind" }],
    ] as const) {
      const r = await runCmd(mod, sb, { action, positionals: [...positionals], flags: { ...flags } as Record<string, string | string[]> });
      assert.equal(r.error, undefined, String(r.error));
    }
    await labelByHand("kind-check", 20);

    const q = await call("review_queues", {});
    assert.equal(q.items.length, 1);
    const [row] = q.items;
    assert.deepEqual({ ...row, createdAt: undefined, next: undefined }, { queue: "kind-check", config: "kind", where: "has:score.kind@judge", createdAt: undefined, total: 24, done: 20, skipped: 0, left: 4, next: undefined });
    assert.match(row.createdAt, /^\d{4}-\d\d-\d\dT/);
    assert.match(row.next, /review next kind-check$/);
    const list = await runCmd(review, sb, { action: "list", json: true });
    assert.deepEqual([list.json.queues[0].total, list.json.queues[0].done, list.json.queues[0].skipped], [row.total, row.done, row.skipped]);

    const r = await call("judge_agreement", { name: "kind" });
    assert.deepEqual([r.judged, r.n, r.people], [24, 20, 1]);
    assert.deepEqual(r, await cli());
    // The flags change the verdict the same way on both.
    assert.deepEqual(await call("judge_agreement", { name: "kind", threshold: 0.95, minN: 30 }), await cli({ threshold: 0.95, "min-n": 30 }));
  });

  test("every item labelled: the hand-computed agreement and kappa, and a queue with nothing left", async () => {
    await labelByHand("kind-check", 4);
    const [row] = (await call("review_queues", {})).items;
    assert.deepEqual([row.done, row.left, row.next], [24, 0, undefined]);

    // Judge bug 14, feature 10; person bug 16, feature 8; they agree on 22 of 24.
    // po = 22/24, pe = (14*16 + 10*8)/24^2 = 304/576, kappa = (po - pe)/(1 - pe) = 0.8235.
    const r = await call("judge_agreement", { name: "kind" });
    assert.equal(r.n, 24);
    assert.ok(Math.abs(r.agreement - 22 / 24) < 0.001, `agreement ${r.agreement}`);
    assert.ok(Math.abs(r.kappa - (22 / 24 - 304 / 576) / (1 - 304 / 576)) < 0.001, `kappa ${r.kappa}`);
    const bug = r.categories.find((c: { category: string }) => c.category === "bug");
    assert.ok(bug, JSON.stringify(r.categories));
    // Trusted: the CLI's next steps, from counting each category to a dataset of the largest.
    assert.equal(r.verdict, "trusted");
    assert.match(r.next[0], /sessions --facets .?score\.kind@judge.?$/);
    assert.match(r.next[1], /sessions --where .?score\.kind@judge:bug.?$/);
    assert.match(r.next[2], /dataset add kind-bug --where .?score\.kind@judge:bug.? --sample 50 --dry-run$/);
    assert.deepEqual(r, await cli());
    // In a scope: only the sessions the query matches. b01 and b02 are the two the judge got wrong.
    assert.deepEqual(await call("judge_agreement", { name: "kind", where: "id:b0*" }), await cli({ where: "id:b0*" }));
  });

  test("labels outside the score config: offConfig and a reason, as the CLI prints them, and the output still validates", async () => {
    const config = async (categories: string) => {
      const r = await runCmd(score, sb, { action: "config", positionals: ["kind"], flags: { type: "categorical", categories: [categories] } });
      assert.equal(r.error, undefined, String(r.error));
    };
    await config("bug,abstained");
    try {
      const r = await call("judge_agreement", { name: "kind" });
      assert.deepEqual(r.offConfig, [{ value: "feature", human: 8, judge: 10 }]);
      assert.equal(r.reasons.at(-1), "10 compared sessions have labels outside the categories of the score config kind: feature (8 from people, 10 from the judge); relabel them, or add the category back to the config");
      assert.deepEqual(r, await cli());
    } finally {
      await config("bug,feature,abstained");
    }
    assert.equal((await call("judge_agreement", { name: "kind" })).offConfig, undefined);
  });

  test("errors the model can act on: no such label, no turn labels, an empty scope, a bad where", async () => {
    await assert.rejects(call("judge_agreement", { name: "nope" }), (e) => e instanceof ToolError && /No sessions have a judge label named "nope"/.test(e.message) && e.error?.reason === "not_found");
    await assert.rejects(call("judge_agreement", { name: "kind", grain: "turn" }), (e) => e instanceof ToolError && /No turns have a judge label named "kind"/.test(e.message) && e.error?.reason === "not_found");
    await assert.rejects(call("judge_agreement", { name: "kind", where: "agent:codex" }), (e) => e instanceof ToolError && /in the sessions "agent:codex" matches/.test(e.message));
    await assert.rejects(call("judge_agreement", { name: "kind", where: "since:" }), (e) => e instanceof ToolError && /^Invalid where/.test(e.message));
    await assert.rejects(call("judge_agreement", { name: "kind", where: "since:" }), (e) => !/--where/.test((e as Error).message));
    // The server refuses these before the tool runs.
    assert.notDeepEqual(schemaViolations({ name: "bad name!" }, agreementTool.inputSchema), []);
    assert.notDeepEqual(schemaViolations({ name: "kind", threshold: 2 }, agreementTool.inputSchema), []);
    assert.notDeepEqual(schemaViolations({ name: "kind", minN: 0 }, agreementTool.inputSchema), []);
    assert.notDeepEqual(schemaViolations({ limit: 0 }, queuesTool.inputSchema), []);
  });

  test("a report over the size limit keeps the most frequent confusions that fit and counts the rest", async () => {
    // 20 categories and 400 sessions: the person gives the judge's category shifted by 1 to 20 places, so
    // the last 20 agree and the other 380 are each a different (judge, person) pair with an example.
    const big = sandbox();
    try {
      const cat = (i: number) => `topic-${String(i % 20).padStart(2, "0")}`;
      const ids = Array.from({ length: 400 }, (_, i) => `session-${String(i).padStart(4, "0")}-${"x".repeat(32)}`);
      await big.seed(ids.map((id, i) => mkSession(id, T0 + i * 1000)));
      const ctx = await openContext({ env: big.env, cwd: big.root });
      try {
        for (const [i, id] of ids.entries()) {
          await addScore(ctx.index, { target: "session", targetId: id, name: "topic", value: cat(i) }, { source: "judge", by: "judge:fake", now: T0 });
          await addScore(ctx.index, { target: "session", targetId: id, name: "topic", value: cat(i + 1 + Math.floor(i / 20)) }, { source: "human", by: "ana", now: T0 });
        }
      } finally {
        await ctx.close();
      }
      const r = await call("judge_agreement", { name: "topic" }, big);
      assert.equal(r.n, 400);
      assert.ok(r.confusions.length > 1 && r.confusions.length < 380, `${r.confusions.length} pairs kept`);
      assert.equal(r.moreConfusions, 380 - r.confusions.length);
      assert.equal(r.limitUsed, r.confusions.length);
      assert.ok(JSON.stringify(r).length <= PAGE_LIMIT, `${JSON.stringify(r).length} characters`);
      assert.equal(r.categories.length, 20, "every category's precision and recall is kept");
    } finally {
      big.cleanup();
    }
  });

  test("a number field: kind number, the differences and the share within tolerance, as the CLI prints them", async () => {
    // 24 sessions; the judge gives 1 + (i % 5), the person the same on the first 12 and one more on the rest.
    const nums = sandbox({ CODING_SH_USER: "ana" });
    try {
      const ids = Array.from({ length: 24 }, (_, i) => `n${String(i + 1).padStart(2, "0")}`);
      await nums.seed(ids.map((id, i) => mkSession(id, T0 + i * 60_000)));
      const ctx = await openContext({ env: nums.env, cwd: nums.root });
      try {
        for (const [i, id] of ids.entries()) {
          await addScore(ctx.index, { target: "session", targetId: id, name: "files", value: 1 + (i % 5) }, { source: "judge", by: "judge:fake", now: T0 });
          await addScore(ctx.index, { target: "session", targetId: id, name: "files", value: 1 + (i % 5) + (i < 12 ? 0 : 1) }, { source: "human", by: "ana", now: T0 });
        }
      } finally {
        await ctx.close();
      }
      const numsCli = async (flags: Record<string, string | number> = {}) => {
        const r = await runCmd(judgeCmd, nums, { action: "agreement", positionals: ["files"], flags, json: true });
        assert.equal(r.error, undefined, String(r.error));
        return r.json;
      };

      // No score config and no tolerance: the differences, no verdict, the sessions 1 apart (the same
      // numbers are not listed), and a step to read the first of them.
      const r = await call("judge_agreement", { name: "files" }, nums);
      assert.deepEqual([r.kind, r.judged, r.n, r.meanAbsDiff, r.meanDiff, r.verdict, r.kappa], ["number", 24, 24, 0.5, -0.5, undefined, undefined]);
      assert.deepEqual(r.furthest.map((x: { targetId: string; diff: number }) => [x.targetId, x.diff]), ids.slice(12).map((id) => [id, -1]));
      assert.match(r.next[0], / show n13$/);
      assert.deepEqual(r, await numsCli());

      // A tolerance gives the verdict; half the sessions are 1 apart, so 0.5 is not close and 1 is.
      const wide = await call("judge_agreement", { name: "files", tolerance: 1 }, nums);
      assert.deepEqual([wide.verdict, wide.tolerance, wide.within, wide.next, wide.furthest], ["close", 1, 1, undefined, undefined]);
      assert.deepEqual(wide, await numsCli({ tolerance: 1 }));
      const narrow = await call("judge_agreement", { name: "files", tolerance: 0.5 }, nums);
      assert.deepEqual([narrow.verdict, narrow.within], ["not-close", 0.5]);
      assert.deepEqual(narrow, await numsCli({ tolerance: 0.5 }));

      // The label-only inputs are refused on a number field, and tolerance on a label.
      await assert.rejects(call("judge_agreement", { name: "files", threshold: 0.8 }, nums), (e) => e instanceof ToolError && /holds numbers/.test(e.message) && e.error?.reason === "invalid_argument");
      await assert.rejects(call("judge_agreement", { name: "kind", tolerance: 1 }), (e) => e instanceof ToolError && /holds labels/.test(e.message) && e.error?.reason === "invalid_argument");
    } finally {
      nums.cleanup();
    }
  });

  test("a store without scores or review queues: unsupported_store, as the CLI exits with", async () => {
    registerIndexStore("noscores-mcp", () => {
      const index: IndexStore = new MemoryIndexStore();
      Object.assign(index, { putScore: undefined, listScores: undefined, putScoreConfig: undefined, listScoreConfigs: undefined, createReviewQueue: undefined, listReviewQueues: undefined, listReviewItems: undefined, putReviewItem: undefined });
      return index;
    });
    const store = sandbox({ CODING_SH_STORE_URL: "noscores-mcp://x" });
    try {
      await assert.rejects(call("judge_agreement", { name: "kind" }, store), (e) => e instanceof ToolError && /does not keep scores/.test(e.message) && e.error?.reason === "unsupported_store");
      await assert.rejects(call("review_queues", {}, store), (e) => e instanceof ToolError && /no review queues/.test(e.message) && e.error?.reason === "unsupported_store");
    } finally {
      store.cleanup();
    }
  });
});
