// sql:<name> whose saved query returns prompt_event_id beside session_id picks turns: judge label,
// judge extract, review create and dataset add with --grain turn keep only the turns it returns.
// Under NOT or OR it filters sessions, and at session grain it matches the sessions as before. A
// SQLite store under a throwaway CODING_SH_HOME, the CLI in a child process.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentEvent } from "../../src/schema/index.ts";
import { turnCaseId } from "../../src/datasets/dataset.ts";
import { FileEvalStore } from "../../src/datasets/store.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { cli, event, ok, seed, session } from "./_seed.ts";

// Three sessions of two turns each. A tool call fails in turn 2 of s1 and turn 1 of s3.
const IDS = ["s1", "s2", "s3"];
const FAILS: Record<string, number> = { s1: 2, s3: 1 };
// The turns with a failed tool call: 2 of the 6.
const FAILING = "SELECT session_id, prompt_event_id FROM turns WHERE tool_errors >= 1";
const PICKED = ["s1-e5", "s3-e1"];

describe("sql:<name> that returns prompt_event_id, with --grain turn", () => {
  let env: TmpEnv;

  before(async () => {
    env = tmpEnv();
    const events: AgentEvent[] = [];
    for (const id of IDS) {
      for (const turn of [1, 2]) {
        const n = (turn - 1) * 4;
        events.push(
          event(id, n + 1, { payload: { text: `${id} prompt ${turn}` } }),
          event(id, n + 2, { kind: "tool.start", payload: { tool: "Bash", input: { command: "npm test" } } }),
          event(id, n + 3, { kind: "tool.end", payload: { tool: "Bash", ok: FAILS[id] !== turn } }),
          event(id, n + 4, { kind: "assistant.message", payload: { text: `${id} reply ${turn}` } }),
        );
      }
    }
    const stats = { events: 8, turns: 2, toolCalls: 2, toolErrors: 0, filesChanged: 0 };
    await seed(env.dataHome, { sessions: IDS.map((id) => session(id, { stats })), events });
    ok(["sql", "--save", "failing", FAILING]);
    // Sessions and no turn: the column is there, so it picks turns, and none of them.
    ok(["sql", "--save", "no-turn", "SELECT id AS session_id, NULL AS prompt_event_id FROM sessions"]);
    ok(["score", "config", "correct", "--type", "boolean"]);
  });
  after(() => env.restore());

  const json = (args: string[]) => JSON.parse(ok([...args, "--json"]).stdout) as Record<string, any>;
  const label = (where: string, grain = "turn") => json(["judge", "label", "kind", "--where", where, "--grain", grain, "--categories", "bug,feature", "--provider", "mock", "--dry-run"]);
  const extract = (where: string) => json(["judge", "extract", "ran", "--where", where, "--grain", "turn", "--type", "yes-no", "--prompt", "Did the tests pass?", "--provider", "mock", "--dry-run"]);
  const withIndex = async <T>(f: (index: SqliteIndexStore) => Promise<T>): Promise<T> => {
    const index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    try {
      return await f(index);
    } finally {
      await index.close();
    }
  };
  const queueTargets = (queue: string) => withIndex(async (index) => (await index.listReviewItems!(queue)).map((it) => it.targetId).sort());
  const caseIds = (id: string) => withIndex(async (index) => ((await new FileEvalStore({ env: process.env, index }).getDataset(id))?.cases ?? []).map((c) => c.id).sort());

  test("the saved query finds the turns it should", () => {
    const rows = json(["sql", FAILING]).rows as { prompt_event_id: string }[];
    assert.deepEqual(rows.map((r) => r.prompt_event_id).sort(), PICKED);
  });

  test("judge label, extract and discover plan only the turns the query returns", () => {
    // Every turn of the matched sessions, without a saved query.
    assert.equal(label("agent:claude-code").items, 6);
    const picked = label("sql:failing");
    assert.deepEqual([picked.matched, picked.items], [2, 2]);
    // A top-level term beside others, and since: as part of the window, still narrows.
    assert.equal(label("agent:claude-code sql:failing since:2026-10-01").items, 2);
    assert.deepEqual([extract("sql:failing").matched, extract("sql:failing").items], [2, 2]);
    assert.equal(extract("agent:claude-code").items, 6);
    // judge discover reads its sample the same way.
    const discover = json(["judge", "discover", "failure", "--where", "sql:failing", "--grain", "turn", "--provider", "mock", "--dry-run"]);
    assert.deepEqual([discover.matched, discover.items], [2, 2]);
  });

  test("review create makes an item for each turn the query returns", async () => {
    const r = json(["review", "create", "picked", "--grain", "turn", "--where", "sql:failing", "--config", "correct"]);
    assert.deepEqual([r.total, r.matched], [2, 2]);
    assert.deepEqual(await queueTargets("picked"), PICKED);
    // --sample draws from the turns it picked.
    const one = json(["review", "create", "picked-one", "--grain", "turn", "--where", "sql:failing", "--config", "correct", "--sample", "1"]);
    assert.deepEqual([one.total, one.matched], [1, 2]);
    assert.ok(PICKED.includes((await queueTargets("picked-one"))[0]!));
  });

  test("dataset add adds a case for each turn the query returns, and counts the rest", async () => {
    const r = json(["dataset", "add", "picked", "--grain", "turn", "--where", "sql:failing"]);
    assert.deepEqual([r.where.matched, r.where.turns, r.where.labelMismatch, r.where.unpicked, r.where.cases], [2, 4, 0, 2, 2]);
    assert.deepEqual(await caseIds("picked"), [turnCaseId("s1", "s1-e5"), turnCaseId("s3", "s3-e1")].sort());
    const text = ok(["dataset", "add", "picked-text", "--grain", "turn", "--where", "sql:failing", "--dry-run"]);
    assert.match(text.stdout, /^Matched 2 sessions, 4 turns: 2 the saved query does not pick; 2 new cases$/m);
    // Without the saved query there is no such count.
    assert.equal(json(["dataset", "add", "all", "--grain", "turn", "--where", "agent:claude-code", "--dry-run"]).where.unpicked, undefined);
  });

  test("under NOT or OR, or at session grain, it matches sessions as before", async () => {
    // -sql: keeps both turns of s2; OR keeps every turn of the three sessions.
    assert.equal(label("-sql:failing").items, 2);
    assert.equal(label("sql:failing OR id:s2").items, 6);
    // An AND group inside the AND is the same AND: the one turn of s1 it picks, as without the parentheses.
    assert.equal(label("agent:claude-code (sql:failing id:s1)").items, 1);
    assert.equal(label("agent:claude-code sql:failing id:s1").items, 1);
    // Under OR inside the AND, it filters sessions: both turns of s1.
    assert.equal(label("id:s1 (sql:failing OR id:s2)").items, 2);
    assert.equal(extract("sql:failing OR id:s2").items, 6);
    const not = json(["review", "create", "not-picked", "--grain", "turn", "--where", "-sql:failing", "--config", "correct"]);
    assert.equal(not.total, 2);
    assert.deepEqual(await queueTargets("not-picked"), ["s2-e1", "s2-e5"]);
    assert.equal(json(["dataset", "add", "or", "--grain", "turn", "--where", "sql:failing OR id:s2", "--dry-run"]).where.cases, 6);
    // Session grain: the sessions in its session_id column.
    assert.deepEqual([label("sql:failing", "session").items, label("sql:failing", "session").matched], [2, 2]);
    const sessions = json(["review", "create", "sessions", "--where", "sql:failing", "--config", "correct"]);
    assert.equal(sessions.total, 2);
    assert.deepEqual(await queueTargets("sessions"), ["s1", "s3"]);
    const ds = json(["dataset", "add", "sessions", "--where", "sql:failing", "--dry-run"]);
    assert.deepEqual([ds.where.matched, ds.where.cases, ds.where.unpicked], [2, 2, undefined]);
  });

  test("a query whose turns match none of the sessions' turns says so", () => {
    const r = cli(["judge", "label", "kind", "--where", "sql:no-turn", "--grain", "turn", "--categories", "bug,feature", "--provider", "mock", "--dry-run"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /None of the 6 turns of the sessions "sql:no-turn" matches is in the prompt_event_id column of sql:no-turn/);
    assert.match(r.stderr, /sql --run no-turn/);
    const q = cli(["review", "create", "none", "--grain", "turn", "--where", "sql:no-turn", "--config", "correct"]);
    assert.notEqual(q.status, 0);
    assert.match(q.stderr, /None of the 6 turns of the sessions "sql:no-turn" matches is in the prompt_event_id column of sql:no-turn: there is nothing to review/);
    const ds = json(["dataset", "add", "none", "--grain", "turn", "--where", "sql:no-turn"]);
    assert.deepEqual([ds.where.unpicked, ds.where.cases], [6, 0]);
  });
});
