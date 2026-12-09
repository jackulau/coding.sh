// coding.sh's own tool evals pointed at its MCP server: the surface stays
// small, and every task in test/mcp/toolevals validates (the no-op fails,
// the reference passes through the MCP tap, nothing leaks), and each
// reference answer stays within its task's expect.maxResponseBytes.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { loadToolEvals, type ToolEvalsConfig } from "../../src/toolevals/config.ts";
import { resetEraCache } from "../../src/toolevals/mcp/client.ts";
import { measureSurface } from "../../src/toolevals/surface.ts";
import type { McpTarget } from "../../src/toolevals/types.ts";
import { validateToolTask } from "../../src/toolevals/validate.ts";
import { MAIN, PKG } from "./helpers.ts";

const TARGET = "codingsh-mcp";
let root: string;
let cfg: ToolEvalsConfig;

before(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "csh-mcp-te-")));
  // The suite lives in test/mcp/toolevals; the repo layout loadToolEvals wants is a symlink to it.
  mkdirSync(join(root, "evals", "toolevals"), { recursive: true });
  symlinkSync(join(PKG, "test", "mcp", "toolevals"), join(root, "evals", "toolevals", TARGET), "dir");
  writeFileSync(
    join(root, "coding.sh.toml"),
    [
      `[toolevals.targets.${TARGET}]`,
      'kind = "mcp"',
      `command = [${JSON.stringify(process.execPath)}, "--no-warnings", ${JSON.stringify(MAIN)}]`,
      'env = { HOME = "${home}", CODING_SH_HOME = "${sandbox}/data", TZ = "UTC" }',
      "",
    ].join("\n"),
  );
  cfg = await loadToolEvals(root);
  resetEraCache();
});

after(() => rmSync(root, { recursive: true, force: true }));

describe("tool evals against the coding.sh MCP server", () => {
  it("loads the suite without problems", () => {
    assert.deepEqual(cfg.problems, []);
    assert.equal(cfg.targets.get(TARGET)?.kind, "mcp");
    assert.ok(cfg.tasks.length >= 6);
  });

  it("keeps the tool surface small", async () => {
    const target = cfg.targets.get(TARGET) as McpTarget;
    const env = { HOME: join(root, "home"), CODING_SH_HOME: join(root, "surface-data") };
    const s = await measureSurface({ ...target, env }, { name: "base" }, { cwd: root });
    assert.equal(s.items.length, 30);
    // Every tool definition (name, description, input + output schema) costs context in every turn.
    // 24 KB for 13 tools; harness_compare (the 14th) adds about 1.3 KB, exp_session_summary and
    // exp_session_note about 1.9 KB together. The where query on sessions_list, search and usage
    // plus sessions_list facets add about 0.8 KB (instead of new query and facets tools). eval_init
    // (the 17th, the one tool that writes a suite) adds about 2.4 KB.
    // session_replay (the 18th) adds about 1.6 KB. improve and harness_changes (the improve loop,
    // which an agent otherwise pieced together from failures, session_get and git it can't run)
    // add about 3 KB together. session_replay's fork (step N's model call sent again with changed
    // context files) adds about 0.2 KB, in place of a session_fork tool. harness_audit (the 21st:
    // harness audit, and refine check with check: true) adds about 1.35 KB; shorter shared argument
    // descriptions (agent, repo, until, limit, cursor, sessionId) paid for it within the same budget.
    // session_tree (the 22nd, a whole multi-agent run as one tree with rolled-up totals and the
    // worst node) adds about 2.4 KB. improve's headless argument (headless runs are left out by
    // default) adds about 50 bytes, less the default its description repeated from since.
    // score_list and score_add (typed scores: the one way an agent records a judgement it can
    // read back) add about 2.85 KB, 0.65 KB of it descriptions. eval_candidates (the 25th: which
    // sessions would make good repo-replay eval tasks, before eval_init) adds about 1.6 KB, and
    // usage's baseline argument (published cache-hit baselines per agent) about 0.3 KB.
    // session_tree's paging (limit, cursor, nextCursor, truncated and a page-top node's
    // parentSessionId) adds about 0.2 KB within the same budget; without it an 800-subagent
    // tree was one 679 KB reply.
    // limitUsed in the output schema of the 21 tools that can return it, and session_replay's paging
    // fields (treeTotal, changesTotal, filesTotal, unchanged, truncated, note), add about 0.95 KB, 0.1 KB of it descriptions.
    // weights (the checkpoint a run recorded with exp run --weights) on experiments_list rows and on
    // both sides of experiment_compare adds about 0.2 KB of output schema and 23 bytes of description.
    // score_add_batch (the 26th: up to 100 scores in one call, all or none, instead of 100 calls)
    // adds about 0.61 KB, 0.15 KB of it descriptions. status's quota (plan usage) names three window
    // fields; shorter agent, repo and sessionId descriptions paid for it.
    // status carries the work queue (counts, needYou and the top 5 items) in place of a work tool,
    // about 0.3 KB; shorter cursor and project descriptions paid for part of it. session_get's tail
    // paging and status's `rest` fit in what the error properties of the exp_session tools and a
    // shorter status description gave back.
    // work (the 27th: the queue status shows the top of, paged, with the index's age) adds about
    // 0.9 KB; shorter shared argument descriptions (agent, repo, since, until, limit, cursor,
    // sessionId) and status's work and index fields as open objects paid for it.
    // status's update command (the bin the user's shell runs) and work's PRs fit in a shorter search
    // description and session_tree's run argument.
    // work's id (one item, found as work show finds it) adds about 0.1 KB; shorter status and work
    // descriptions and status's lastError as an open object paid for it.
    // eval_candidates' rejected and rejectedBy (counts over every considered session, not just the
    // page) fit in shorter eval_candidates text.
    // harness_changes' headless argument (as improve's: a change only headless runs used says so,
    // and the argument counts them) adds about 80 bytes, less the default its description repeated from since.
    // session_tree's inRun (false on a run's orchestrator, shown but not counted) fits in a shorter session_tree description.
    // session_tree's sort and costliest (about 0.2 KB) fit in its shorter description and title, no default on run, and
    // descriptions that repeated a since default, a verdict enum or session_get tail's default, and latency's example tool names.
    // session_get's view (steer and handoff, as coding.sh steer and handoff --json give them) adds about 0.15 KB; its
    // output schema's required list and shorter session_current, replay, failures, latency, subagents, eval and
    // experiment text paid for it.
    // sessions_list's where (`invariant`, `is:violating`) and score_list's `by` add 84 bytes; shorter usage baseline, benchmarks metric/anchor and eval_from_session verifier text paid for them.
    // sessions_list's where event keys file and file.read add 14 bytes; score.<name> and has:score.<name> add 26.
    // sql (the 28th: one read-only query on the index and its derived views, for the questions no
    // other tool answers, in place of a tool per question) adds about 1.1 KB, 0.37 KB of it descriptions.
    // sessions_list's facets taking score.<name>[@source] (an anyOf with a pattern) adds 64 bytes, 28 of it description.
    // judge_agreement and review_queues (the 29th and 30th: judge agreement --json, and review list with what is left, so an
    // agent can say whether a judge label holds up and how far the hand-labelling got) add about 2.3 KB, 0.55 KB of it descriptions.
    // experiment_compare's kinds and labels (exp compare's split by case kind and by label, so an agent sees which failure
    // category a change fixed) add about 0.42 KB, 31 bytes of it description.
    // sql naming the exp_runs view (so an agent joins experiment runs to sessions and labels) fits in a shorter last sentence of its description.
    // judge_agreement's tolerance and kind (a number field compared by how far apart the numbers are, not by kappa)
    // add about 0.22 KB, 0.15 KB of it descriptions.
    // eval_candidates' matched (every session in the window, past the newest 200 it ranks) adds 28 bytes, 17 of them
    // paid for by a shorter eval_candidates description.
    // benchmarks' moreContentChanges and harness_changes' moreAdded and moreRemoved (how many items a list it cut short
    // left out) add 104 bytes.
    assert.ok(s.surfaceBytes < 49_200, `surface is ${s.surfaceBytes} bytes`);
    assert.ok(s.descriptionBytes < 11_850, `descriptions are ${s.descriptionBytes} bytes`);
    for (const it of s.items) assert.ok(it.bytes < 4_000, `${it.name} is ${it.bytes} bytes`);
  });

  for (const id of ["failing-tool", "llm-p95", "latest-prompt", "subagent-count", "codex-cost", "session-to-eval"]) {
    it(`validates ${id}`, async () => {
      const task = cfg.tasks.find((t) => t.id === id);
      assert.ok(task, `task ${id} exists`);
      const v = await validateToolTask(task, cfg.targets.get(TARGET)!, { root: join(root, "trials") });
      assert.deepEqual(v.problems, [], JSON.stringify(v, null, 2));
      assert.equal(v.ok, true);
      assert.ok((v.reference?.targetCalls ?? 0) >= (task.expect?.minTargetCalls ?? 1), "the reference went through the MCP tap");
      // validate fails a reference over the budget; every task here sets one.
      assert.equal(typeof task.expect?.maxResponseBytes, "number", "the task caps its answer size");
    });
  }
});
