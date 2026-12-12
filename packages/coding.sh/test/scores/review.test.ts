// Review queues: review create|list|status|next|done|skip on a SQLite store under a throwaway
// CODING_SH_HOME, the /api/review routes on the local ui and through the viewer handler as
// serve mounts it (the assignee filter, a project-scoped key), and the store methods on
// SQLite and memory.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { IndexStore, ReviewItem, Score } from "../../src/core/types.ts";
import { reviewCliError } from "../../src/cli/commands/review.ts";
import { CliError } from "../../src/cli/output.ts";
import { agreement, readLabels } from "../../src/judge/agreement.ts";
import type { Session } from "../../src/schema/index.ts";
import { allocate, completeItem, completeItemMulti, createQueue, getItem, listQueues, NO_REVIEW, nextItem, PROMPT_CHARS, type QueueTurn, queueStatus, ReviewError, reviewStore, sample, skipItem } from "../../src/scores/review.ts";
import { addScore, addScoreConfig, listScores } from "../../src/scores/scores.ts";
import { mulberry32 } from "../../src/stats/prng.ts";
import { FsBlobStore } from "../../src/store/fs-blobs.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { createViewerHandler, startViewer, type Viewer } from "../../src/viewer/server.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { shellWords } from "../cli/_cmd.ts";
import { cli, event, ok, seed, session, T0 } from "../query/_seed.ts";

/** Three codex sessions (one flagged), one gemini session, and one codex subagent. */
const SESSIONS = [
  session("c1", { agent: "codex", startedAt: T0 + 1000, title: "fix the parser", flags: ["looping"] }),
  session("c2", { agent: "codex", startedAt: T0 + 2000, title: "add a flag" }),
  session("c3", { agent: "codex", startedAt: T0 + 3000, title: "write docs" }),
  session("g1", { agent: "gemini-cli", startedAt: T0 + 4000 }),
  session("c1-sub", { agent: "codex", startedAt: T0 + 1500, parent: { sessionId: "c1", type: "subagent" } as never }),
];

async function seeded(index: IndexStore): Promise<IndexStore> {
  for (const s of SESSIONS) await index.upsertSession(s);
  await addScoreConfig(index, { name: "correct", dataType: "boolean" }, T0);
  await addScoreConfig(index, { name: "stars", dataType: "numeric", min: 1, max: 5 }, T0);
  return index;
}

const humanWrite = (index: IndexStore, by = "tester") => async (body: Record<string, unknown>) => (await addScore(index, body, { by, source: "human", now: T0 })).score;

describe("store methods", () => {
  for (const [kind, open] of [
    ["memory", async () => new MemoryIndexStore()],
    ["sqlite", async () => SqliteIndexStore.open(":memory:")],
  ] as [string, () => Promise<IndexStore>][]) {
    test(`${kind}: a queue and its items, written together, by name and id; a taken name writes nothing`, async () => {
      const s = await open();
      try {
        const items: ReviewItem[] = [
          { queue: "b", id: 2, target: "session", targetId: "x2", sessionId: "x2", status: "pending" },
          { queue: "b", id: 1, target: "session", targetId: "x1", sessionId: "x1", status: "pending", assignee: "alice" },
        ];
        assert.equal(await s.createReviewQueue!({ name: "b", where: "agent:codex", config: "correct", createdAt: 5 }, items), true);
        assert.equal(await s.createReviewQueue!({ name: "a", where: "tool:Bash", config: "stars", createdAt: 6 }, []), true);
        assert.equal(await s.createReviewQueue!({ name: "b", where: "other", config: "x", createdAt: 7 }, [{ ...items[0]!, id: 9 }]), false);
        assert.deepEqual(await s.listReviewQueues!(), [
          { name: "a", where: "tool:Bash", config: "stars", createdAt: 6 },
          { name: "b", where: "agent:codex", config: "correct", createdAt: 5 },
        ]);
        assert.deepEqual(await s.listReviewItems!("b"), [items[1], items[0]]);
        await s.putReviewItem!({ ...items[0]!, status: "done", completedAt: 10, scoreId: "sc1" });
        await s.putReviewItem!({ queue: "b", id: 99, target: "session", targetId: "nope", status: "done" });
        assert.deepEqual(await s.listReviewItems!("b"), [items[1], { ...items[0], status: "done", completedAt: 10, scoreId: "sc1" }]);
        assert.deepEqual(await s.listReviewItems!("missing"), []);
        // Purging a session drops its items.
        await s.upsertSession(session("x1"));
        await s.deleteSessions!(["x1"]);
        assert.deepEqual((await s.listReviewItems!("b")).map((i) => i.id), [2]);
      } finally {
        await s.close();
      }
    });
  }

  test("a store without review queues says so, and the CLI exits 1", () => {
    const bare: IndexStore = { kind: "postgres" } as never;
    assert.throws(() => reviewStore(bare), (e: unknown) => e instanceof ReviewError && e.message === NO_REVIEW && e.status === 501);
    const err = reviewCliError(new ReviewError("no_review", NO_REVIEW));
    assert.ok(err instanceof CliError);
    assert.equal(err.exitCode, 1);
    assert.match(err.message, /review queues need the local index/);
  });
});

describe("createQueue, nextItem, completeItem, skipItem", () => {
  test("the matching root sessions, newest first, empty ones left out", async () => {
    const index = await seeded(new MemoryIndexStore());
    await index.upsertSession(session("c0", { agent: "codex", startedAt: T0 + 500, stats: { events: 1, turns: 0, toolCalls: 0, toolErrors: 0, filesChanged: 0 } }));
    const r = await createQueue(index, { name: "q", where: "agent:codex", config: "correct", now: T0 });
    assert.deepEqual(r.items.map((i) => [i.id, i.targetId, i.status]), [[1, "c3", "pending"], [2, "c2", "pending"], [3, "c1", "pending"]]);
    assert.equal(r.matched, 3);
    assert.deepEqual(await queueStatus(index, "q"), { queue: "q", config: "correct", done: 0, skipped: 0, total: 3 });
  });

  test("--sample picks n at random; more than match takes them all", async () => {
    const index = await seeded(new MemoryIndexStore());
    const r = await createQueue(index, { name: "two", where: "agent:codex", config: "correct", sample: 2, random: () => 0.99 });
    assert.equal(r.items.length, 2);
    assert.equal(r.matched, 3);
    assert.deepEqual(r.items.map((i) => i.id), [1, 2]);
    assert.equal(new Set(r.items.map((i) => i.targetId)).size, 2);
    const all = await createQueue(index, { name: "ten", where: "agent:codex", config: "correct", sample: 10 });
    assert.equal(all.items.length, 3);
    // sample() itself: n distinct, drawn by `random`.
    const xs = Array.from({ length: 50 }, (_, i) => i);
    for (const n of [0, 1, 7, 50]) {
      const got = sample(xs, n, Math.random);
      assert.equal(got.length, n);
      assert.equal(new Set(got).size, n);
    }
    assert.deepEqual(sample([1, 2, 3, 4], 2, () => 0), [1, 2]);
  });

  test("the query is checked first, then the config, then the name", async () => {
    const index = await seeded(new MemoryIndexStore());
    await assert.rejects(createQueue(index, { name: "q", where: "agent:(", config: "nope" }), { name: "QueryError" });
    await assert.rejects(createQueue(index, { name: "q", where: "agent:codex", config: "nope" }), (e: unknown) => e instanceof ReviewError && e.reason === "unknown_config" && /Score configs: correct, stars\./.test(e.message));
    await createQueue(index, { name: "q", where: "agent:codex", config: "correct" });
    await assert.rejects(createQueue(index, { name: "q", where: "agent:codex", config: "correct" }), (e: unknown) => e instanceof ReviewError && e.reason === "queue_exists");
    await assert.rejects(createQueue(index, { name: "no match", where: "agent:codex", config: "correct" }), (e: unknown) => e instanceof ReviewError && e.reason === "bad_name");
    await assert.rejects(createQueue(index, { name: "none", where: "agent:nobody", config: "correct" }), (e: unknown) => e instanceof ReviewError && e.reason === "no_match");
  });

  test("with no score configs, the message says so and the CLI gives the fix once, as its next step", async () => {
    const index = new MemoryIndexStore();
    for (const s of SESSIONS) await index.upsertSession(s);
    const e = await createQueue(index, { name: "q", where: "agent:codex", config: "correct" }).then(() => undefined, (x: unknown) => x);
    assert.ok(e instanceof ReviewError && e.reason === "unknown_config");
    assert.equal(e.message, 'No score config named "correct". No score configs yet.');
    const err = reviewCliError(e, "agent:codex", "correct");
    assert.ok(err instanceof CliError);
    assert.deepEqual(err.next, ["Add a config, e.g.:", "coding.sh score config correct --type boolean"]);
    assert.equal([err.message, ...err.next].join(" ").split("coding.sh score config").length - 1, 1);
  });

  test("next skips items assigned to someone else and sessions the caller cannot see", async () => {
    const index = await seeded(new MemoryIndexStore());
    await createQueue(index, { name: "bobs", where: "agent:codex", config: "correct", assign: "bob" });
    assert.equal(await nextItem(index, "bobs", { assignee: "alice" }), undefined);
    const forBob = await nextItem(index, "bobs", { assignee: "bob" });
    assert.equal(forBob?.item, 1);
    assert.equal(forBob?.assignee, "bob");
    assert.equal((await nextItem(index, "bobs"))?.item, 1);
    const hidden = await nextItem(index, "bobs", { visible: async (sid) => sid !== "c3" });
    assert.equal(hidden?.targetId, "c2");
    assert.equal(hidden?.pending, 2, "pending counts only visible items");
    assert.deepEqual(await queueStatus(index, "bobs", { visible: async (sid) => sid === "c1" }), { queue: "bobs", config: "correct", done: 0, skipped: 0, total: 1, assignees: ["bob"] });
    assert.deepEqual((await listQueues(index, { visible: async (sid) => sid === "c1" })).map(({ createdAt: _c, ...q }) => q), [
      { queue: "bobs", config: "correct", done: 0, skipped: 0, total: 1, assignees: ["bob"], where: "agent:codex" },
    ]);
    // Assignees come from the items the caller may see: none seen, none named.
    const [unseen] = await listQueues(index, { visible: async () => false });
    assert.equal(unseen?.total, 0);
    assert.equal(unseen && "assignees" in unseen, false);
    await assert.rejects(completeItem(index, "bobs", 1, true, humanWrite(index), { assignee: "alice" }), (e: unknown) => e instanceof ReviewError && e.status === 403);
  });

  test("done writes a human score with the queue's config and marks the item; a value that does not fit is refused", async () => {
    const index = await seeded(new MemoryIndexStore());
    await createQueue(index, { name: "q", where: "agent:codex", config: "stars" });
    const first = await nextItem(index, "q");
    assert.deepEqual(
      { item: first?.item, sessionId: first?.sessionId, title: first?.title, agent: first?.agent, values: first?.values, command: first?.command, pending: first?.pending },
      { item: 1, sessionId: "c3", title: "write docs", agent: "codex", values: "1..5", command: "coding.sh review done q 1 '<1..5>'", pending: 3 },
    );
    await assert.rejects(completeItem(index, "q", 1, 9, humanWrite(index)), { name: "ScoreError", message: "value 9 is above stars's maximum 5" });
    assert.equal((await queueStatus(index, "q")).done, 0);
    const r = await completeItem(index, "q", 1, 4, humanWrite(index), { comment: "good", now: T0 + 5 });
    assert.deepEqual([r.score.name, r.score.value, r.score.source, r.score.by, r.score.target, r.score.targetId, r.score.configId, r.score.comment], ["stars", 4, "human", "tester", "session", "c3", "stars", "good"]);
    assert.deepEqual(r.item, { queue: "q", id: 1, target: "session", targetId: "c3", sessionId: "c3", status: "done", completedAt: T0 + 5, scoreId: r.score.id });
    await skipItem(index, "q", "c2");
    await assert.rejects(skipItem(index, "q", 1), /is done already/);
    await assert.rejects(skipItem(index, "q", 7), (e: unknown) => e instanceof ReviewError && e.reason === "unknown_item");
    assert.deepEqual(await queueStatus(index, "q"), { queue: "q", config: "stars", done: 1, skipped: 1, total: 3 });
    assert.equal((await nextItem(index, "q"))?.targetId, "c1");
    await completeItem(index, "q", 3, 2, humanWrite(index));
    assert.equal(await nextItem(index, "q"), undefined);
  });
});

describe("review on the CLI and /api/review on the local ui", () => {
  let env: TmpEnv;
  let viewer: Viewer;
  let index: SqliteIndexStore;
  const http = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${viewer.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${viewer.token}`, connection: "close", ...(body === undefined ? undefined : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, json: (text ? JSON.parse(text) : undefined) as Record<string, unknown> };
  };

  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, { sessions: SESSIONS });
    index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    viewer = await startViewer({ index, blobs: new FsBlobStore(join(env.dataHome, "blobs")), port: 0 });
    ok(["score", "config", "correct", "--type", "boolean"]);
  });
  after(async () => {
    await viewer.close();
    await index.close();
    env.restore();
  });

  test("create, complete one through POST /api/review, status and score list", async () => {
    const made = JSON.parse(ok(["review", "create", "q", "--where", "agent:codex", "--config", "correct", "--json"]).stdout);
    assert.equal(made.total, 3);
    assert.match(ok(["review", "list"]).stdout, /q\s+correct\s+0\s+0\s+3/);

    const next = await http("GET", "/api/review/q/next");
    assert.equal(next.status, 200);
    assert.equal(next.json.item, 1);
    assert.equal(next.json.sessionId, "c3");
    const posted = await http("POST", "/api/review/q/1", { value: true, comment: "right" });
    assert.equal(posted.status, 200, JSON.stringify(posted.json));
    const score = posted.json.score as Record<string, unknown>;
    assert.deepEqual([score.name, score.value, score.source, score.targetId, score.comment], ["correct", true, "human", "c3", "right"]);
    assert.equal((posted.json.item as Record<string, unknown>).status, "done");
    assert.equal((posted.json.next as Record<string, unknown>).item, 2);

    assert.deepEqual(JSON.parse(ok(["review", "status", "q", "--json"]).stdout), { queue: "q", config: "correct", done: 1, skipped: 0, total: 3 });
    const scores = JSON.parse(ok(["score", "list", "--name", "correct", "--json"]).stdout).items as { id: string; targetId: string; value: unknown }[];
    assert.deepEqual(scores.map((s) => [s.id, s.targetId, s.value]), [[score.id, "c3", true]]);

    const queues = (await http("GET", "/api/review")).json.items as Record<string, unknown>[];
    assert.equal(typeof queues[0]!.createdAt, "number");
    assert.deepEqual(queues.map(({ createdAt: _c, ...q }) => q), [{ queue: "q", config: "correct", done: 1, skipped: 0, total: 3, where: "agent:codex" }]);
    assert.deepEqual((await http("GET", "/api/review/q")).json, { queue: "q", config: "correct", done: 1, skipped: 0, total: 3 });
  });

  test("POST: a value that does not fit is a 400 and changes nothing; skip; then 204", async () => {
    ok(["review", "create", "p", "--where", "agent:codex", "--config", "correct"]);
    const bad = await http("POST", "/api/review/p/1", { value: "maybe" });
    assert.equal(bad.status, 400);
    assert.match(String(bad.json.error), /true or false/);
    assert.equal((await http("POST", "/api/review/p/1", {})).status, 400);
    assert.equal((await http("POST", "/api/review/p/1", { value: true }, { origin: "https://evil.example" })).status, 403);
    assert.equal(JSON.parse(ok(["review", "status", "p", "--json"]).stdout).done, 0);
    const skipped = await http("POST", "/api/review/p/1", { skip: true });
    assert.equal(skipped.status, 200);
    assert.equal((skipped.json.item as Record<string, unknown>).status, "skipped");
    assert.equal((await http("POST", "/api/review/p/2", { value: false })).status, 200);
    assert.equal((await http("POST", "/api/review/p/c1", { value: 1 })).status, 200);
    const empty = await fetch(`http://127.0.0.1:${viewer.port}/api/review/p/next`, { headers: { authorization: `Bearer ${viewer.token}`, connection: "close" } });
    assert.equal(empty.status, 204);
    assert.equal(await empty.text(), "");
    assert.deepEqual(JSON.parse(ok(["review", "status", "p", "--json"], { SHELL: "/bin/sh", npm_command: undefined }).stdout), { queue: "p", config: "correct", done: 2, skipped: 1, total: 3, next: ["coding.sh review done p 1 '<true|false>'"] });
    assert.equal((await http("GET", "/api/review/nope")).status, 404);
    assert.equal((await http("GET", "/api/review/nope/next")).status, 404);
    assert.equal((await http("GET", "/api/review/p/9")).status, 405, "an item answers POST only");
    assert.equal((await http("POST", "/api/review/p/9", { value: true })).status, 404);
    assert.equal((await http("DELETE", "/api/review/p/1")).status, 405);
  });

  test("review next, done and skip on the CLI", () => {
    ok(["review", "create", "cli", "--where", "agent:codex", "--config", "correct", "--sample", "2"]);
    const next = ok(["review", "next", "cli"]);
    assert.match(next.stdout, /Item 1 of cli \(2 pending items\)/);
    assert.match(next.stderr + next.stdout, /(?:coding\.sh|codingsh) review done cli 1 (?:'<true\|false>'|"<true\|false>")/);
    const bad = cli(["review", "done", "cli", "1", "maybe"]);
    assert.equal(bad.status, 2, bad.stderr);
    assert.match(bad.stderr, /true or false/);
    const done = JSON.parse(ok(["review", "done", "cli", "1", "false", "--comment", "wrong file", "--json"]).stdout);
    assert.equal(done.score.value, false);
    assert.equal(done.score.source, "human");
    assert.equal(done.item.scoreId, done.score.id);
    assert.equal(done.next.item, 2);
    ok(["review", "skip", "cli", "2"]);
    assert.equal(JSON.parse(ok(["review", "next", "cli", "--json"]).stdout).next, null);
    assert.match(ok(["review", "next", "cli"]).stderr + ok(["review", "next", "cli"]).stdout, /is done: no pending items/);
    assert.deepEqual(JSON.parse(ok(["review", "status", "cli", "--json"], { SHELL: "/bin/sh", npm_command: undefined }).stdout), { queue: "cli", config: "correct", done: 1, skipped: 1, total: 2, next: ["coding.sh review done cli 2 '<true|false>'"] });
  });

  test("create refuses a bad query (2), an unknown config (1, naming the configs) and a taken name (1)", () => {
    const q = cli(["review", "create", "x", "--where", "agent:(", "--config", "nope"]);
    assert.equal(q.status, 2, q.stderr);
    assert.match(q.stderr, /--where: /);
    const c = cli(["review", "create", "x", "--where", "agent:codex", "--config", "nope"]);
    assert.equal(c.status, 1, c.stderr);
    assert.match(c.stderr, /No score config named "nope"\. Score configs: correct\./);
    ok(["review", "create", "taken", "--where", "agent:codex", "--config", "correct"]);
    const t = cli(["review", "create", "taken", "--where", "agent:gemini-cli", "--config", "correct"]);
    assert.equal(t.status, 1, t.stderr);
    assert.match(t.stderr, /exists already/);
    const u = cli(["review", "status", "missing"]);
    assert.equal(u.status, 1);
    assert.match(u.stderr, /No review queue named "missing"\. Review queues: /);
    const n = cli(["review", "create", "s", "--where", "agent:codex", "--config", "correct", "--sample", "0"]);
    assert.equal(n.status, 2, n.stderr);
  });

  test("--sample above the matches: a line says how many of those asked for could be picked, and --json adds the number asked for", () => {
    const short = ok(["review", "create", "short", "--where", "agent:codex", "--config", "correct", "--sample", "5"]);
    assert.match(short.stderr, /Made review queue short: 3 sessions, scored with correct\n {2}Only 3 sessions of the 5 --sample asked for could be picked\n/);
    const made = JSON.parse(ok(["review", "create", "short-json", "--where", "agent:codex", "--config", "correct", "--sample", "5", "--json"]).stdout);
    assert.deepEqual([made.total, made.matched, made.sample], [3, 3, 5]);
    // Enough matches, or no --sample: no line, and no sample in --json.
    assert.doesNotMatch(ok(["review", "create", "enough", "--where", "agent:codex", "--config", "correct", "--sample", "3"]).stderr, /could be picked/);
    const every = JSON.parse(ok(["review", "create", "every", "--where", "agent:codex", "--config", "correct", "--json"]).stdout);
    assert.deepEqual(Object.keys(every), ["queue", "total", "matched"]);
  });

  test("printed commands run in the user's shell: the item's command in --json, and the query that matched nothing", () => {
    // PowerShell and cmd set no MSYSTEM or SHELL; there the CLI is codingsh, and a query takes double quotes.
    const ps = { MSYSTEM: undefined, SHELL: undefined };
    const win = process.platform === "win32";
    const bin = win ? "codingsh" : "coding.sh";
    // The placeholder is quoted: a shell reads | < > in it. cmd keeps single quotes, so there it takes double ones.
    const placeholder = win ? '"<true|false>"' : "'<true|false>'";
    ok(["review", "create", "ps", "--where", "agent:codex", "--config", "correct"]);
    assert.equal(JSON.parse(ok(["review", "next", "ps", "--json"], ps).stdout).next.command, `${bin} review done ps 1 ${placeholder}`);
    assert.equal(JSON.parse(ok(["review", "skip", "ps", "1", "--json"], ps).stdout).next.command, `${bin} review done ps 2 ${placeholder}`);
    const none = cli(["review", "create", "none", "--where", "agent:nobody is:flagged", "--config", "correct"], ps);
    assert.equal(none.status, 1, none.stderr);
    assert.match(none.stderr, new RegExp(`^\\s*${bin.replace(".", "\\.")} sessions --where ${win ? '"agent:nobody is:flagged"' : "'agent:nobody is:flagged'"}$`, "m"));
  });
});

describe("a finished review queue names what to do with its labels, and each step runs as printed", () => {
  let env: TmpEnv;
  // sh quoting, whatever the platform, so shellWords reads the printed line back.
  const SH = { SHELL: "/bin/sh", MSYSTEM: undefined, npm_command: undefined };
  /** The printed commands that start with `coding.sh <what>`. */
  const printed = (stderr: string, what: string) => stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith(`coding.sh ${what} `));
  const runs = (cmd: string) => ok(shellWords(cmd).slice(1), SH);
  // 22 sessions a person and the judge both labelled, besides c1..c3, for judge agreement's 20 pairs.
  const MORE = Array.from({ length: 22 }, (_, i) => session(`k${String(i + 1).padStart(2, "0")}`, { startedAt: T0 + 10_000 + i * 1000 }));
  const kindOf = (id: string) => (["c1", "c3"].includes(id) || Number(id.slice(1)) % 2 ? "bug" : "feature");
  // Two sessions of two turns each, for a queue of turns.
  const TURNS = ["t1", "t2"].map((id, i) => session(id, { agent: "opencode", startedAt: T0 + 50_000 + i * 1000, stats: { events: 4, turns: 2, toolCalls: 0, toolErrors: 0, filesChanged: 0, usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 } } }));
  const TURN_EVENTS = ["t1", "t2"].flatMap((id) => [1, 2, 3, 4].map((n) => event(id, n, n % 2 ? { agent: "opencode", payload: { text: `${id} asks ${n}` } } : { agent: "opencode", kind: "assistant.message", payload: { text: "done" } })));

  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, { sessions: [...SESSIONS, ...MORE, ...TURNS], events: TURN_EVENTS });
  });
  after(() => env.restore());

  /** Scores every item of a queue by hand with `value`, the last one with SH; that last run. */
  const finish = (queue: string, value: (targetId: string) => string) => {
    for (;;) {
      const it = JSON.parse(ok(["review", "next", queue, "--json"]).stdout).next;
      assert.ok(it, `${queue} has a pending item`);
      const r = ok(["review", "done", queue, String(it.item), value(it.targetId)], SH);
      if (it.pending === 1) return r;
    }
  };

  test("text: judge discover --notes groups the notes, from the last done, next and status", () => {
    ok(["score", "config", "note", "--type", "text"]);
    ok(["review", "create", "notes", "--where", "agent:codex", "--config", "note"]);
    const last = finish("notes", (id) => `went wrong on ${id}`);
    const cmd = "coding.sh judge discover note-category --notes note --where agent:codex --dry-run";
    assert.deepEqual(printed(last.stderr, "judge"), [cmd]);
    assert.match(last.stderr, /Review queue notes is done\n\n {2}Group the notes in note into categories for judge label/);
    const dry = runs(cmd);
    assert.match(dry.stdout + dry.stderr, /3 notes|3 sessions/);
    const next = ok(["review", "next", "notes"], SH);
    assert.deepEqual(printed(next.stderr, "judge"), [cmd]);
    assert.doesNotMatch(next.stderr, /See its counts/);
    assert.deepEqual(printed(ok(["review", "status", "notes"], SH).stderr, "judge"), [cmd]);
    assert.deepEqual(JSON.parse(ok(["review", "status", "notes", "--json"], SH).stdout).next, [cmd]);
  });

  test("categorical with the judge's labels on its items: judge agreement, which exits 0 on these", async () => {
    ok(["score", "config", "kind", "--type", "categorical", "--categories", "bug,feature,abstained"]);
    const index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    try {
      for (const s of [...SESSIONS.slice(0, 3), ...MORE]) {
        const body = { target: "session", targetId: s.id, name: "kind", dataType: "categorical", value: kindOf(s.id) };
        await addScore(index, { ...body, source: "judge" }, { by: "judge", source: "judge", now: T0 });
        if (s.id.startsWith("k")) await addScore(index, body, { by: "alice", source: "human", now: T0 });
      }
    } finally {
      await index.close();
    }
    ok(["review", "create", "kinds", "--where", "agent:codex", "--config", "kind"]);
    const last = finish("kinds", kindOf);
    assert.deepEqual(printed(last.stderr, "judge"), ["coding.sh judge agreement kind"]);
    assert.match(runs("coding.sh judge agreement kind").stdout, /Trusted: kappa 1\.00/);
  });

  test("categorical without the judge's labels: add abstained, then judge label with people's labels as --examples, a dry run", () => {
    ok(["score", "config", "area", "--type", "categorical", "--categories", "parser,flags,docs"]);
    ok(["review", "create", "areas", "--where", "agent:codex", "--config", "area"]);
    const area: Record<string, string> = { c1: "parser", c2: "flags", c3: "docs" };
    const last = finish("areas", (id) => area[id]!);
    const steps = [...printed(last.stderr, "score config"), ...printed(last.stderr, "judge")];
    assert.deepEqual(steps, [
      "coding.sh score config area --type categorical --categories parser,flags,docs,abstained",
      "coding.sh judge label area --where agent:codex --categories parser,flags,docs --examples 2 --dry-run",
    ]);
    assert.match(last.stderr, /First add abstained/);
    for (const cmd of steps) runs(cmd);
    // With abstained in the config, the step is judge label alone.
    assert.deepEqual(JSON.parse(ok(["review", "status", "areas", "--json"], SH).stdout).next, [steps[1]]);
  });

  test("a queue of turns: judge label --grain turn, which runs", () => {
    ok(["score", "config", "step", "--type", "categorical", "--categories", "ask,fix,abstained"]);
    ok(["review", "create", "steps", "--grain", "turn", "--where", "agent:opencode", "--config", "step"]);
    const last = finish("steps", (id) => (id.endsWith("-e1") ? "ask" : "fix"));
    const cmd = "coding.sh judge label step --where agent:opencode --grain turn --categories ask,fix --examples 3 --dry-run";
    assert.deepEqual(printed(last.stderr, "judge"), [cmd]);
    runs(cmd);
  });

  /** The session reference `review next` prints for its item. */
  const refOf = (stdout: string) => {
    const ref = /^ {2}session {2}(\S+)$/m.exec(stdout)?.[1];
    assert.ok(ref, stdout);
    return ref;
  };
  /** The prompts of a TURNS session other than `prompt`. */
  const otherPrompts = (sessionId: string, prompt: string) => [1, 3].map((n) => `${sessionId} asks ${n}`).filter((p) => p !== prompt);

  test("a queue of turns: review next reads the turn with show --turn, --json names it in read, and it lists that turn alone", () => {
    ok(["score", "config", "readable", "--type", "boolean"]);
    ok(["review", "create", "reads", "--grain", "turn", "--where", "agent:opencode", "--config", "readable"]);
    const text = ok(["review", "next", "reads"], SH);
    const it = JSON.parse(ok(["review", "next", "reads", "--json"], SH).stdout).next;
    assert.equal(typeof it.turn, "number", JSON.stringify(it));
    const cmd = `coding.sh show ${refOf(text.stdout)} --turn ${it.turn}`;
    assert.deepEqual(printed(text.stderr, "show"), [cmd]);
    assert.match(text.stderr, /Read the turn:\n/);
    assert.equal(it.read, cmd);
    const shownTurn = runs(cmd).stdout;
    assert.ok(shownTurn.includes(it.prompt), shownTurn);
    for (const other of otherPrompts(it.sessionId, it.prompt)) assert.ok(!shownTurn.includes(other), `${other} in\n${shownTurn}`);
  });

  test("a queue of sessions: read is show <session>, with no --turn", () => {
    ok(["review", "create", "read-sessions", "--where", "agent:codex", "--config", "readable"]);
    const text = ok(["review", "next", "read-sessions"], SH);
    const cmd = `coding.sh show ${refOf(text.stdout)}`;
    assert.deepEqual(printed(text.stderr, "show"), [cmd]);
    assert.equal(JSON.parse(ok(["review", "next", "read-sessions", "--json"], SH).stdout).next.read, cmd);
  });

  test("review skip --json names the read of the next turn", () => {
    ok(["review", "create", "read-skips", "--grain", "turn", "--where", "agent:opencode", "--config", "readable"]);
    const after = JSON.parse(ok(["review", "skip", "read-skips", "1", "--json"], SH).stdout).next;
    assert.equal(after.item, 2);
    assert.equal(typeof after.turn, "number", JSON.stringify(after));
    const text = ok(["review", "next", "read-skips"], SH);
    assert.equal(after.read, `coding.sh show ${refOf(text.stdout)} --turn ${after.turn}`);
    assert.deepEqual(printed(text.stderr, "show"), [after.read]);
    const shownTurn = runs(after.read).stdout;
    assert.ok(shownTurn.includes(after.prompt), shownTurn);
    for (const other of otherPrompts(after.sessionId, after.prompt)) assert.ok(!shownTurn.includes(other), `${other} in\n${shownTurn}`);
  });

  test("boolean with a description and no judge labels: judge extract asks it, a dry run; without one, no step", () => {
    ok(["score", "config", "passed", "--type", "boolean", "--description", "Did the tests pass?"]);
    ok(["review", "create", "passes", "--where", "agent:codex", "--config", "passed"]);
    const last = finish("passes", () => "true");
    const cmd = "coding.sh judge extract passed --where agent:codex --type yes-no --prompt 'Did the tests pass?' --dry-run";
    assert.deepEqual(printed(last.stderr, "judge"), [cmd]);
    runs(cmd);
    ok(["score", "config", "plain", "--type", "boolean"]);
    ok(["review", "create", "plains", "--where", "agent:codex", "--config", "plain", "--sample", "1"]);
    const bare = finish("plains", () => "false");
    assert.deepEqual(printed(bare.stderr, "judge"), []);
    assert.match(ok(["review", "next", "plains"]).stderr, /See its counts/);
    assert.deepEqual(Object.keys(JSON.parse(ok(["review", "status", "plains", "--json"]).stdout)), ["queue", "config", "done", "skipped", "total"]);
  });

  test("skipped items: how many, and the review done that scores the first, which runs once its value is filled in", () => {
    ok(["review", "create", "skips", "--where", "agent:codex", "--config", "plain"]);
    ok(["review", "skip", "skips", "1"]);
    ok(["review", "done", "skips", "2", "true"]);
    const last = ok(["review", "skip", "skips", "3"], SH);
    assert.match(last.stderr, /Review queue skips is done\n\n {2}2 skipped\. Score item 1:\n {4}coding\.sh review done skips 1 '<true\|false>'\n/);
    assert.deepEqual(shellWords(printed(last.stderr, "review done")[0]!), ["coding.sh", "review", "done", "skips", "1", "<true|false>"]);
    ok(["review", "done", "skips", "1", "false"]);
    assert.deepEqual(JSON.parse(ok(["review", "status", "skips", "--json"], SH).stdout).next, ["coding.sh review done skips 3 '<true|false>'"]);
    assert.match(ok(["review", "status", "skips"], SH).stderr, /1 skipped\. Score item 3:/);
  });

  test("a queue of two configs: a step for each config that has one, from the last done", () => {
    ok(["review", "create", "both", "--where", "agent:codex", "--config", "note,area", "--sample", "1"]);
    const it = JSON.parse(ok(["review", "next", "both", "--json"]).stdout).next;
    const last = ok(["review", "done", "both", String(it.item), "note=slow", "area=docs"], SH);
    assert.deepEqual(printed(last.stderr, "judge"), [
      "coding.sh judge discover note-category --notes note --where agent:codex --dry-run",
      "coding.sh judge label area --where agent:codex --categories parser,flags,docs --dry-run",
    ]);
  });

  /** Writes the judge's numbers for `name`, and with `person` a person's too, through addScore. */
  const judgeNumbers = async (name: string, rows: { target: "session" | "event"; targetId: string; value: number; person?: boolean }[]) => {
    const index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    try {
      for (const r of rows) {
        const body = { target: r.target, targetId: r.targetId, name, dataType: "numeric", value: r.value };
        await addScore(index, { ...body, source: "judge" }, { by: "judge", source: "judge", now: T0 });
        if (r.person) await addScore(index, body, { by: "alice", source: "human", now: T0 });
      }
    } finally {
      await index.close();
    }
  };

  test("numeric with the judge's numbers on its items: judge agreement, which exits 0 with a number report", async () => {
    ok(["score", "config", "effort", "--type", "numeric", "--min", "1", "--max", "5"]);
    const effortOf = (id: string) => (kindOf(id) === "bug" ? 2 : 4);
    await judgeNumbers("effort", [...SESSIONS.slice(0, 3), ...MORE].map((s) => ({ target: "session", targetId: s.id, value: effortOf(s.id), person: s.id.startsWith("k") })));
    ok(["review", "create", "efforts", "--where", "agent:codex", "--config", "effort"]);
    const last = finish("efforts", (id) => String(effortOf(id)));
    const cmd = "coding.sh judge agreement effort";
    assert.deepEqual(printed(last.stderr, "judge"), [cmd]);
    assert.match(last.stderr, /Check the judge's effort numbers against yours/);
    assert.deepEqual(printed(ok(["review", "next", "efforts"], SH).stderr, "judge"), [cmd]);
    assert.deepEqual(JSON.parse(ok(["review", "status", "efforts", "--json"], SH).stdout).next, [cmd]);
    assert.match(runs(cmd).stdout, /Close: /);
    const report = JSON.parse(runs(`${cmd} --json`).stdout);
    assert.deepEqual([report.kind, report.grain, report.n, report.verdict], ["number", "session", 25, "close"]);
  });

  test("numeric without the judge's numbers on its items: no step, though the judge scored other sessions", async () => {
    ok(["score", "config", "size", "--type", "numeric", "--min", "1", "--max", "5"]);
    await judgeNumbers("size", [{ target: "session", targetId: "k01", value: 3, person: true }]);
    ok(["review", "create", "sizes", "--where", "agent:codex", "--config", "size"]);
    const last = finish("sizes", () => "3");
    assert.deepEqual(printed(last.stderr, "judge"), []);
    assert.doesNotMatch(last.stderr, /judge agreement/);
    assert.deepEqual(Object.keys(JSON.parse(ok(["review", "status", "sizes", "--json"]).stdout)), ["queue", "config", "done", "skipped", "total"]);
  });

  test("a numeric queue of turns the judge scored: judge agreement --grain turn, which reads the turns' numbers", async () => {
    ok(["score", "config", "turn-size", "--type", "numeric", "--min", "0", "--max", "10"]);
    await judgeNumbers("turn-size", ["t1-e1", "t1-e3", "t2-e1", "t2-e3"].map((id) => ({ target: "event", targetId: id, value: 5 })));
    ok(["review", "create", "turn-sizes", "--grain", "turn", "--where", "agent:opencode", "--config", "turn-size"]);
    const last = finish("turn-sizes", () => "5");
    const cmd = "coding.sh judge agreement turn-size --grain turn";
    assert.deepEqual(printed(last.stderr, "judge"), [cmd]);
    assert.deepEqual(JSON.parse(ok(["review", "status", "turn-sizes", "--json"], SH).stdout).next, [cmd]);
    // Four turns are fewer than a verdict needs, so it exits 1, with a report on all four.
    const r = cli(shellWords(`${cmd} --json`).slice(1), SH);
    assert.equal(r.status, 1, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.deepEqual([report.kind, report.grain, report.judged, report.n, report.verdict], ["number", "turn", 4, 4, "too-few"]);
  });
});

describe("/api/review through the viewer handler (as serve mounts it)", () => {
  const servers: Server[] = [];
  after(async () => {
    for (const s of servers) await new Promise((r) => s.close(r));
  });
  /** x-key names the caller like a read key's name; x-project scopes it like a project key. */
  const mount = async (index: IndexStore) => {
    let port = 0;
    const handler = await createViewerHandler({
      index,
      blobs: new MemoryBlobStore(),
      authorize: (req) => ({ ...projectOf(req.headers["x-project"]), by: String(req.headers["x-key"] ?? "alice") }),
      checkHost: (h) => h === `127.0.0.1:${port}`,
      updateStatus: async () => ({ current: "0.0.0" }) as never,
    });
    const server = createServer((req, res) => void handler(req, res));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
    return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { connection: "close", ...(body === undefined ? undefined : { "content-type": "application/json" }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await r.text();
      return { status: r.status, json: (text ? JSON.parse(text) : undefined) as Record<string, unknown> };
    };
  };

  test("next returns only items assigned to the key or to no one, and the score is by the key's name", async () => {
    const index = await seeded(new MemoryIndexStore());
    await createQueue(index, { name: "bobs", where: "agent:codex", config: "correct", assign: "bob" });
    await createQueue(index, { name: "open", where: "agent:codex", config: "correct" });
    const http = await mount(index);
    const listed = (await http("GET", "/api/review", undefined, { "x-key": "alice" })).json.items as Record<string, unknown>[];
    assert.deepEqual(listed.map((q) => [q.queue, q.assignees]), [["bobs", ["bob"]], ["open", undefined]]);
    assert.equal((await http("GET", "/api/review/bobs/next", undefined, { "x-key": "alice" })).status, 204);
    const bob = await http("GET", "/api/review/bobs/next", undefined, { "x-key": "bob" });
    assert.equal(bob.status, 200);
    assert.equal(bob.json.assignee, "bob");
    assert.equal((await http("POST", "/api/review/bobs/1", { value: true }, { "x-key": "alice" })).status, 403);
    assert.equal((await http("POST", "/api/review/bobs/1", { skip: true }, { "x-key": "alice" })).status, 403);
    const done = await http("POST", "/api/review/bobs/1", { value: true }, { "x-key": "bob" });
    assert.equal(done.status, 200);
    assert.equal((done.json.score as Record<string, unknown>).by, "bob");
    assert.equal((await http("GET", "/api/review/open/next", undefined, { "x-key": "alice" })).json.item, 1);
    const alice = await http("POST", "/api/review/open/1", { value: false }, { "x-key": "alice" });
    assert.equal((alice.json.score as Record<string, unknown>).by, "alice");
  });

  test("a project-scoped key sees none of another project's items or counts", async () => {
    const index = new MemoryIndexStore();
    await index.upsertSession(session("a1", { agent: "codex", project: "alpha", startedAt: T0 + 1000 }));
    await index.upsertSession(session("a2", { agent: "codex", project: "alpha", startedAt: T0 + 2000 }));
    await index.upsertSession(session("a3", { agent: "codex", project: "alpha", startedAt: T0 + 3000 }));
    await index.upsertSession(session("b1", { agent: "codex", project: "beta", startedAt: T0 + 4000 }));
    await index.upsertSession(session("b2", { agent: "codex", project: "beta", startedAt: T0 + 5000 }));
    await addScoreConfig(index, { name: "correct", dataType: "boolean" }, T0);
    await createQueue(index, { name: "q", where: "agent:codex", config: "correct" });
    // Order (newest first): 1=b2, 2=b1, 3=a3, 4=a2, 5=a1. Complete b2 (done) and skip a3 (skipped).
    await completeItem(index, "q", 1, true, humanWrite(index));
    await skipItem(index, "q", 3);
    const http = await mount(index);

    const elsewhere = { "x-project": "elsewhere" };
    assert.equal((await http("GET", "/api/review/q/next", undefined, elsewhere)).status, 204);
    const elsewhereList = (await http("GET", "/api/review", undefined, elsewhere)).json.items as Record<string, unknown>[];
    assert.deepEqual(elsewhereList.map(({ createdAt: _c, ...q }) => q), [{ queue: "q", config: "correct", done: 0, skipped: 0, total: 0, where: "agent:codex" }]);
    assert.deepEqual((await http("GET", "/api/review/q", undefined, elsewhere)).json, { queue: "q", config: "correct", done: 0, skipped: 0, total: 0 });
    const missing = await http("POST", "/api/review/q/999", { value: true }, elsewhere);
    assert.equal(missing.status, 404);
    assert.doesNotMatch(String(missing.json.error), /its items are 1 to/);
    assert.equal((await http("POST", "/api/review/q/1", { value: true }, elsewhere)).status, 404);
    assert.equal((await http("POST", "/api/review/q/1", { skip: true }, elsewhere)).status, 404);

    const alpha = { "x-project": "alpha" };
    assert.deepEqual((await http("GET", "/api/review/q", undefined, alpha)).json, { queue: "q", config: "correct", done: 0, skipped: 1, total: 3 });
    const alphaList = (await http("GET", "/api/review", undefined, alpha)).json.items as Record<string, unknown>[];
    assert.deepEqual(alphaList.map(({ createdAt: _c, ...q }) => q), [{ queue: "q", config: "correct", done: 0, skipped: 1, total: 3, where: "agent:codex" }]);
    const alphaNext = await http("GET", "/api/review/q/next", undefined, alpha);
    assert.equal(alphaNext.status, 200);
    assert.equal(alphaNext.json.targetId, "a2");
    assert.equal(alphaNext.json.pending, 2, "alpha sees only alpha's 2 pending items, not beta's");

    const beta = { "x-project": "beta" };
    assert.deepEqual((await http("GET", "/api/review/q", undefined, beta)).json, { queue: "q", config: "correct", done: 1, skipped: 0, total: 2 });
    const betaNext = await http("GET", "/api/review/q/next", undefined, beta);
    assert.equal(betaNext.status, 200);
    assert.equal(betaNext.json.targetId, "b1");
    assert.equal(betaNext.json.pending, 1);

    // Unscoped caller still sees every project's totals.
    assert.deepEqual((await http("GET", "/api/review/q")).json, { queue: "q", config: "correct", done: 1, skipped: 1, total: 5 });
    assert.equal((await queueStatus(index, "q")).done, 1);
  });

  test("a store without review queues answers 501", async () => {
    const bare = new MemoryIndexStore();
    (bare as { listReviewQueues?: unknown }).listReviewQueues = undefined;
    const http = await mount(bare);
    const r = await http("GET", "/api/review");
    assert.equal(r.status, 501);
    assert.equal(r.json.error, NO_REVIEW);
  });
});

describe("multi-score review queues (store, core, CLI, and /api/review)", () => {
  for (const [kind, open] of [
    ["memory", async () => new MemoryIndexStore()],
    ["sqlite", async () => SqliteIndexStore.open(":memory:")],
  ] as [string, () => Promise<IndexStore>][]) {
    test(`${kind}: persists multi-config queues and multi-score items and validates atomically`, async () => {
      const index = await seeded(await open());
      try {
        await addScoreConfig(index, { name: "tone", dataType: "categorical", categories: ["good", "ok", "bad"] }, T0);
        const created = await createQueue(index, { name: "audit", where: "agent:codex", configs: ["correct", "stars", "correct"], now: T0 });
        assert.deepEqual(created.queue, { name: "audit", where: "agent:codex", config: "correct", configs: ["correct", "stars"], createdAt: T0 });
        assert.deepEqual(await queueStatus(index, "audit"), { queue: "audit", config: "correct", configs: ["correct", "stars"], done: 0, skipped: 0, total: 3 });

        const first = await nextItem(index, "audit");
        assert.deepEqual(first?.configs, [{ name: "correct", values: "true|false" }, { name: "stars", values: "1..5" }]);
        assert.equal(first?.command, "coding.sh review done audit 1 'correct=<true|false>' 'stars=<1..5>'");

        // Scalar completeItem refuses a multi-config queue.
        await assert.rejects(completeItem(index, "audit", 1, true, humanWrite(index)), (e: unknown) => e instanceof ReviewError && e.reason === "bad_value");
        // Missing or unknown rubric keys are rejected.
        await assert.rejects(completeItemMulti(index, "audit", 1, { correct: true }, humanWrite(index)), /Missing score for stars/);
        await assert.rejects(completeItemMulti(index, "audit", 1, { correct: true, stars: 4, tone: "good" }, humanWrite(index)), /does not include score config "tone"/);
        // Invalid second rubric fails before writing the first rubric (zero partial writes).
        await assert.rejects(completeItemMulti(index, "audit", 1, { correct: true, stars: 9 }, humanWrite(index)), { name: "ScoreError" });
        assert.deepEqual(await listScores(index, { targetId: "c3" }), []);
        assert.equal((await queueStatus(index, "audit")).done, 0);

        const done = await completeItemMulti(index, "audit", 1, { correct: true, stars: 5 }, humanWrite(index), { comment: "great", now: T0 + 10 });
        assert.equal(done.scores.length, 2);
        assert.equal(done.score.name, "correct");
        assert.equal(done.item.scoreId, done.scores[0]!.id);
        assert.deepEqual(done.item.scoreIds, { correct: done.scores[0]!.id, stars: done.scores[1]!.id });

        const reloaded = await index.listReviewItems!("audit");
        assert.deepEqual(reloaded[0]!.scoreIds, { correct: done.scores[0]!.id, stars: done.scores[1]!.id });
        const written = await listScores(index, { targetId: "c3" });
        assert.deepEqual(written.map((s) => [s.name, s.value, s.comment]).sort(), [["correct", true, "great"], ["stars", 5, "great"]]);
      } finally {
        await index.close();
      }
    });
  }

  test("CLI and HTTP /api/review create, list, inspect and complete multi-score queues", async () => {
    const env = tmpEnv();
    let index: SqliteIndexStore | undefined;
    let viewer: Viewer | undefined;
    try {
      await seed(env.dataHome, { sessions: SESSIONS });
      index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
      viewer = await startViewer({ index, blobs: new FsBlobStore(join(env.dataHome, "blobs")), port: 0 });
      ok(["score", "config", "correct", "--type", "boolean"]);
      ok(["score", "config", "stars", "--type", "numeric", "--min", "1", "--max", "5"]);

      const made = JSON.parse(ok(["review", "create", "multi", "--where", "agent:codex", "--config", "correct,stars", "--json"]).stdout);
      assert.deepEqual(made.queue.configs, ["correct", "stars"]);
      assert.match(ok(["review", "list"]).stdout, /multi\s+correct, stars\s+0\s+0\s+3/);
      assert.match(ok(["review", "status", "multi"]).stdout, /\(configs correct, stars\)/);

      const nextOut = ok(["review", "next", "multi"]);
      assert.match(nextOut.stderr + nextOut.stdout, /(?:coding\.sh|codingsh) review done multi 1 (?:'correct=<true\|false>' 'stars=<1\.\.5>'|"correct=<true\|false>" "stars=<1\.\.5>")/);

      // Invalid second score exits 2 and writes neither score.
      const badCli = cli(["review", "done", "multi", "1", "correct=true", "stars=99"]);
      assert.equal(badCli.status, 2, badCli.stderr);
      assert.deepEqual(JSON.parse(ok(["score", "list", "--session", "c3", "--json"]).stdout).items, []);

      // Valid CLI completion writes both scores.
      const doneCli = JSON.parse(ok(["review", "done", "multi", "1", "correct=true", "stars=4", "--comment", "solid", "--json"]).stdout);
      assert.equal(doneCli.scores.length, 2);
      assert.deepEqual(doneCli.scores.map((s: { name: string; value: unknown }) => [s.name, s.value]), [["correct", true], ["stars", 4]]);
      assert.deepEqual(Object.keys(doneCli.item.scoreIds).sort(), ["correct", "stars"]);

      // HTTP API: bad score in {scores} is 400 and leaves c2 unscored; valid {scores} writes both.
      const http = async (method: string, path: string, body?: unknown) => {
        const r = await fetch(`http://127.0.0.1:${viewer!.port}${path}`, {
          method,
          headers: { authorization: `Bearer ${viewer!.token}`, connection: "close", ...(body === undefined ? undefined : { "content-type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await r.text();
        return { status: r.status, json: (text ? JSON.parse(text) : undefined) as Record<string, unknown> };
      };
      const badHttp = await http("POST", "/api/review/multi/2", { scores: { correct: false, stars: 99 } });
      assert.equal(badHttp.status, 400);
      assert.deepEqual(JSON.parse(ok(["score", "list", "--session", "c2", "--json"]).stdout).items, []);

      const scalarHttp = await http("POST", "/api/review/multi/2", { value: true });
      assert.equal(scalarHttp.status, 400);

      const goodHttp = await http("POST", "/api/review/multi/2", { scores: { correct: false, stars: 2 }, comment: "needs tests" });
      assert.equal(goodHttp.status, 200, JSON.stringify(goodHttp.json));
      assert.equal((goodHttp.json.scores as unknown[]).length, 2);
      assert.deepEqual(
        (goodHttp.json.scores as { name: string; value: unknown; comment?: string }[]).map((s) => [s.name, s.value, s.comment]),
        [["correct", false, "needs tests"], ["stars", 2, "needs tests"]],
      );
      const statusHttp = await http("GET", "/api/review/multi");
      assert.deepEqual(statusHttp.json, { queue: "multi", config: "correct", configs: ["correct", "stars"], done: 2, skipped: 0, total: 3 });

      // Repeatable --config flag creates a multi-config queue too.
      const rep = JSON.parse(ok(["review", "create", "rep", "--where", "agent:codex", "--config", "stars", "--config", "correct", "--json"]).stdout);
      assert.deepEqual(rep.queue.configs, ["stars", "correct"]);
    } finally {
      await viewer?.close();
      await index?.close();
      env.restore();
    }
  });
});

/** `{ project }` for a scoped caller, `{}` for one with no project header. */
function projectOf(h: string | string[] | undefined): { project?: string } {
  const out: { project?: string } = {};
  if (h) out.project = String(h);
  return out;
}

describe("review create --stratify: the sample split across the judge's categories", () => {
  const sizes = (o: Record<string, number>) => new Map(Object.entries(o));
  const split = (o: Record<string, number>, n: number) => Object.fromEntries(allocate(sizes(o), n));

  test("allocate: an even split; a small group's rest goes to the others; a remainder to the most room", () => {
    assert.deepEqual(split({ a: 100, b: 100, c: 100 }, 30), { a: 10, b: 10, c: 10 });
    // 10 each, c can take 3; the 7 left split 3 and 3; the last 1 goes to a, which has the most room.
    assert.deepEqual(split({ a: 100, b: 40, c: 3 }, 30), { a: 14, b: 13, c: 3 });
    assert.deepEqual(split({ a: 5, b: 5, c: 5 }, 4), { a: 2, b: 1, c: 1 });
    assert.deepEqual(split({ a: 2, b: 1 }, 10), { a: 2, b: 1 });
    assert.deepEqual(split({ a: 2, b: 1 }, 0), { a: 0, b: 0 });
    // Always min(n, total), never more than a group holds.
    const rand = mulberry32(7);
    for (let t = 0; t < 200; t++) {
      const o = Object.fromEntries(Array.from({ length: 1 + Math.floor(rand() * 6) }, (_, i) => [`g${i}`, Math.floor(rand() * 20)]));
      const n = Math.floor(rand() * 60);
      const got = allocate(sizes(o), n);
      const total = Object.values(o).reduce((a, b) => a + b, 0);
      assert.equal([...got.values()].reduce((a, b) => a + b, 0), Math.min(n, total), JSON.stringify({ o, n }));
      for (const [k, v] of got) assert.ok(v >= 0 && v <= o[k]!);
    }
  });

  for (const [kind, open] of [["sqlite", () => SqliteIndexStore.open(":memory:")], ["memory", async () => new MemoryIndexStore()]] as const) {
    test(`${kind}: picks evenly from each category, leaves out unlabelled and abstained sessions, and hides the order`, async () => {
      const index: IndexStore = await open();
      try {
        const ids = Array.from({ length: 12 }, (_, i) => `x${String(i + 1).padStart(2, "0")}`);
        for (const [i, id] of ids.entries()) await index.upsertSession(session(id, { startedAt: T0 + i }));
        await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "feature", "abstained"] }, T0);
        const judge = (id: string, value: string) => addScore(index, { target: "session", targetId: id, name: "kind", dataType: "categorical", value, source: "judge" }, { by: "judge", source: "judge", now: T0 });
        // x01-x08 bug, x09-x10 feature, x11 abstained, x12 no label. A person's label never counts.
        for (const id of ids.slice(0, 8)) await judge(id, "bug");
        for (const id of ids.slice(8, 10)) await judge(id, "feature");
        await judge("x11", "abstained");
        await addScore(index, { target: "session", targetId: "x12", name: "kind", dataType: "categorical", value: "feature" }, { by: "alice", source: "human", now: T0 });

        const r = await createQueue(index, { name: "q", where: "agent:claude-code", config: "kind", sample: 4, stratify: "kind", random: mulberry32(1) });
        assert.equal(r.matched, 12);
        assert.deepEqual(r.strata, { label: "kind", categories: { bug: { matched: 8, picked: 2 }, feature: { matched: 2, picked: 2 } }, abstained: 1, unlabelled: 1 });
        const picked = r.items.map((i) => i.targetId);
        assert.equal(picked.length, 4);
        assert.deepEqual(picked.filter((id) => id === "x09" || id === "x10").sort(), ["x09", "x10"]);
        assert.equal(picked.filter((id) => ids.slice(0, 8).includes(id)).length, 2);

        // An odd n: one each, then the rest to the category with more left.
        const odd = await createQueue(index, { name: "odd", where: "agent:claude-code", config: "kind", sample: 3, stratify: "kind" });
        assert.deepEqual(odd.strata?.categories, { bug: { matched: 8, picked: 2 }, feature: { matched: 2, picked: 1 } });
        // More than there are: every labelled session, none of the others.
        const all = await createQueue(index, { name: "all", where: "agent:claude-code", config: "kind", sample: 100, stratify: "kind" });
        assert.deepEqual(all.items.map((i) => i.targetId).sort(), ids.slice(0, 10));

        // The queue's order does not give the label away: the rare category is not always first or last.
        const firsts = new Set<string>();
        for (let seed = 0; seed < 12; seed++) {
          const q = await createQueue(index, { name: `s${seed}`, where: "agent:claude-code", config: "kind", sample: 4, stratify: "kind", random: mulberry32(seed) });
          firsts.add(["x09", "x10"].includes(q.items[0]!.targetId) ? "feature" : "bug");
        }
        assert.deepEqual([...firsts].sort(), ["bug", "feature"]);
      } finally {
        await index.close();
      }
    });
  }

  test("stratify needs sample, and a judge label on some of the matched sessions", async () => {
    const index = new MemoryIndexStore();
    await index.upsertSession(session("s1"));
    await index.putEvents([{ id: "s1-e1", v: 0, sessionId: "s1", ts: T0, agent: "claude-code", kind: "user.message", payload: { text: "hi" } }]);
    await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "abstained"] }, T0);
    const is = (reason: string, re: RegExp) => (e: unknown) => e instanceof ReviewError && e.reason === reason && re.test(e.message);
    await assert.rejects(createQueue(index, { name: "q", where: "agent:claude-code", config: "kind", stratify: "kind" }), is("bad_value", /stratify needs sample/));
    await assert.rejects(createQueue(index, { name: "q", where: "agent:claude-code", config: "kind", sample: 5, stratify: "kind" }), is("no_match", /None of the 1 sessions "agent:claude-code" matches has a judge label "kind" other than "abstained"/));
    await addScore(index, { target: "event", targetId: "s1-e1", name: "kind", dataType: "categorical", value: "bug", source: "judge" }, { by: "judge", source: "judge", now: T0 });
    await assert.rejects(createQueue(index, { name: "q", where: "agent:claude-code", config: "kind", sample: 5, stratify: "kind" }), is("no_match", /"kind" labels turns, and this queue holds sessions: make a queue of turns with --grain turn/));
    assert.deepEqual(await reviewStore(index).listReviewQueues(), [], "a refused queue is not made");
  });
});

describe("review create --grain turn: a queue of single turns, each scored on its prompt", () => {
  // u1..u6, newest last, each with two turns: u<i>-e1 and u<i>-e3 are prompts, e2 and e4 replies.
  // The judge says the first turn of each is a bug, the second a feature in u1-u3 and a question in u4-u6.
  const ids = ["u1", "u2", "u3", "u4", "u5", "u6"];
  const LONG = "why does it ".repeat(60);
  const judgeOf = (prompt: string) => (prompt.endsWith("-e1") ? "bug" : ["u1", "u2", "u3"].includes(prompt.split("-")[0]!) ? "feature" : "question");
  /** The turns view, as review create reads it on a SQLite file: here, each user.message opens the next turn. */
  const turnsOf = (index: IndexStore) => async (sessions: readonly Session[]): Promise<QueueTurn[]> => {
    const out: QueueTurn[] = [];
    for (const s of sessions) {
      let n = 0;
      for (const e of await index.listEvents(s.id, {})) if (e.kind === "user.message") out.push({ sessionId: s.id, turn: ++n, promptId: e.id });
    }
    return out;
  };
  async function seedTurns(index: IndexStore): Promise<IndexStore> {
    for (const [i, id] of ids.entries()) {
      await index.upsertSession(session(id, { startedAt: T0 + i * 1000 }));
      await index.putEvents([1, 2, 3, 4].map((n) => event(id, n, n % 2 ? { payload: { text: id === "u6" && n === 1 ? LONG : `${id} asks ${n}` } } : { kind: "assistant.message", payload: { text: "done" } })));
    }
    await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "feature", "question", "abstained"] }, T0);
    for (const id of ids) {
      for (const n of [1, 3]) {
        const prompt = `${id}-e${n}`;
        await addScore(index, { target: "event", targetId: prompt, name: "kind", dataType: "categorical", value: judgeOf(prompt), source: "judge" }, { by: "judge", source: "judge", now: T0 });
      }
    }
    return index;
  }
  const is = (reason: string, re: RegExp) => (e: unknown) => e instanceof ReviewError && e.reason === reason && re.test(e.message);

  for (const [kind, open] of [["sqlite", () => SqliteIndexStore.open(":memory:")], ["memory", async () => new MemoryIndexStore()]] as const) {
    test(`${kind}: the items are the turns' prompt events; a score term checks each turn's own label; a session names no item`, async () => {
      const index = await seedTurns(await open());
      try {
        const turns = turnsOf(index);
        const all = await createQueue(index, { name: "all", where: "agent:claude-code", config: "kind", grain: "turn", turns });
        assert.equal(all.matched, 12);
        const newestFirst = [...ids].reverse();
        assert.deepEqual(all.items.map((i) => [i.id, i.target, i.targetId, i.sessionId]), newestFirst.flatMap((id, k) => [[2 * k + 1, "event", `${id}-e1`, id], [2 * k + 2, "event", `${id}-e3`, id]]));

        // score.kind:feature keeps the second turn of u1-u3, not the whole session.
        const feat = await createQueue(index, { name: "feat", where: "agent:claude-code score.kind:feature", config: "kind", grain: "turn", turns });
        assert.deepEqual(feat.items.map((i) => i.targetId), ["u3-e3", "u2-e3", "u1-e3"]);
        assert.equal(feat.matched, 3);
        await assert.rejects(createQueue(index, { name: "none", where: "score.kind:nope", config: "kind", grain: "turn", turns }), is("no_match", /nothing to review/));
        await assert.rejects(createQueue(index, { name: "bare", where: "agent:claude-code", config: "kind", grain: "turn" }), is("bad_value", /a queue of turns reads the turns view/));

        // An item by its number or its prompt's event id; a session holds two turns, so it names neither.
        assert.equal((await getItem(index, all.queue, 3)).targetId, "u5-e1");
        assert.equal((await getItem(index, all.queue, "u5-e3")).id, 4);
        await assert.rejects(getItem(index, all.queue, "u5"), is("bad_value", /Review queue all holds turns, and a session can have several: name the item by its number or by its prompt's event id; this session's turns are items 3, 4$/));
        assert.equal((await getItem(index, (await createQueue(index, { name: "ses", where: "agent:claude-code", config: "kind" })).queue, "u5")).targetId, "u5", "a queue of sessions still takes one");

        // next: the turn's number (from the turns view), its prompt clipped, and where its event is.
        const first = await nextItem(index, "all", { turnOf: async (sid, pid) => (await turns([(await index.getSession(sid))!])).find((t) => t.promptId === pid)?.turn });
        assert.equal(first?.sessionId, "u6");
        assert.equal(first?.turn, 1);
        assert.equal(first?.prompt, `${LONG.slice(0, PROMPT_CHARS - 1)}…`);
        assert.equal(first?.eventOffset, 0);
        await skipItem(index, "all", 1);
        const second = await nextItem(index, "all");
        assert.deepEqual([second?.turn, second?.prompt, second?.eventOffset], [undefined, "u6 asks 3", 2], "without turnOf there is no number");
      } finally {
        await index.close();
      }
    });
  }

  test("--stratify spreads the sample over the turns' labels; done writes a score on the prompt that judge agreement pairs", async () => {
    const index = await seedTurns(await SqliteIndexStore.open(":memory:"));
    try {
      const turns = turnsOf(index);
      const r = await createQueue(index, { name: "check", where: "has:score.kind@judge", config: "kind", grain: "turn", turns, sample: 6, stratify: "kind", random: mulberry32(3) });
      assert.equal(r.matched, 12);
      assert.deepEqual(r.strata, { label: "kind", categories: { bug: { matched: 6, picked: 2 }, feature: { matched: 3, picked: 2 }, question: { matched: 3, picked: 2 } } });
      const counts: Record<string, number> = {};
      for (const it of r.items) counts[judgeOf(it.targetId)] = (counts[judgeOf(it.targetId)] ?? 0) + 1;
      assert.deepEqual(counts, { bug: 2, feature: 2, question: 2 });

      // A person agrees on every turn but the questions, which they call features.
      for (let it = await nextItem(index, "check"); it; it = await nextItem(index, "check")) {
        const prompt = r.items.find((x) => x.id === it!.item)!.targetId;
        const judge = judgeOf(prompt);
        const { score } = await completeItem(index, "check", it.item, judge === "question" ? "feature" : judge, humanWrite(index));
        assert.deepEqual([score.target, score.targetId, score.sessionId, score.source], ["event", prompt, prompt.split("-")[0], "human"]);
      }
      const { judge, human } = await readLabels(index, { name: "kind", grain: "turn" });
      const rep = agreement(judge, human, { name: "kind", grain: "turn", minN: 1 });
      assert.deepEqual([rep.judged, rep.n, rep.people], [12, 6, 1]);
      assert.deepEqual(rep.confusions.map((c) => [c.judge, c.human, c.count]), [["question", "feature", 2]]);
      assert.deepEqual((await readLabels(index, { name: "kind", grain: "session" })).human, [], "the labels are on the turns, not their sessions");

      // A label on sessions stratifies a queue of sessions, not of turns.
      await addScoreConfig(index, { name: "topic", dataType: "categorical", categories: ["ui", "db"] }, T0);
      await addScore(index, { target: "session", targetId: "u1", name: "topic", dataType: "categorical", value: "ui", source: "judge" }, { by: "judge", source: "judge", now: T0 });
      await assert.rejects(createQueue(index, { name: "topic", where: "agent:claude-code", config: "kind", grain: "turn", turns, sample: 2, stratify: "topic" }), is("no_match", /"topic" labels sessions, and this queue holds turns: leave out --grain turn/));
      await assert.rejects(createQueue(index, { name: "topic", where: "agent:claude-code", config: "kind", grain: "turn", turns, stratify: "topic" }), is("bad_value", /how many turns to pick/));
    } finally {
      await index.close();
    }
  });
});

describe("review next shows the reviewer's own earlier notes on the item, and no one else's", () => {
  let env: TmpEnv;
  // sh quoting, whatever the platform; ana runs the commands.
  const ANA = { CODING_SH_USER: "ana", SHELL: "/bin/sh", MSYSTEM: undefined, npm_command: undefined };
  // Split so a secret scanner does not read it as a real token.
  const TOKEN = ["ghp_", "0123456789abcdefghijABCDEFGHIJ012345"].join("");
  const MIN = 60_000;
  /** A score `min` minutes after T0: by ana, from a person, unless `o` says otherwise. */
  const score = (id: string, targetId: string, name: string, min: number, o: Partial<Score> = {}): Score => ({
    id,
    target: "session",
    targetId,
    sessionId: targetId,
    name,
    dataType: "text",
    value: "",
    source: "human",
    by: "ana",
    ts: T0 + min * MIN,
    ...o,
  });
  // Two sessions of two turns each, for a queue of turns: t<i>-e1 and t<i>-e3 open the turns.
  const TURNS = ["t1", "t2"].map((id, i) => session(id, { agent: "opencode", startedAt: T0 + 50_000 + i * 1000, stats: { events: 4, turns: 2, toolCalls: 0, toolErrors: 0, filesChanged: 0 } }));
  const TURN_EVENTS = ["t1", "t2"].flatMap((id) => [1, 2, 3, 4].map((n) => event(id, n, n % 2 ? { agent: "opencode", payload: { text: `${id} asks ${n}` } } : { agent: "opencode", kind: "assistant.message", payload: { text: "done" } })));
  const SCORES: Score[] = [
    // c3, item 1 of the queue of sessions: ana's two notes, a text score and a comment on a number.
    score("a1", "c3", "why", 1, { value: "ran no tests" }),
    score("a2", "c3", "stars", 3, { dataType: "numeric", value: 2, comment: "forgot the flag" }),
    // Not shown: another person's note, a judge's (even under ana's name), the queue's own label,
    // a score with no note, and a note on one of the session's events.
    score("b1", "c3", "why", 5, { value: "bo saw this", by: "bo" }),
    score("j1", "c3", "why", 6, { value: "the judge says", source: "judge" }),
    score("l1", "c3", "correct", 7, { dataType: "boolean", value: false, comment: "the label being collected" }),
    score("s1", "c3", "speed", 8, { dataType: "numeric", value: 4 }),
    score("e1", "c3-e1", "why", 9, { target: "event", value: "a note on an event" }),
    // c2, item 2: five notes by ana, the newest with a token in it.
    ...[1, 2, 3, 4].map((n) => score(`c2-${n}`, "c2", "why", n, { value: `note ${n}` })),
    score("c2-5", "c2", "why", 5, { value: `pasted ${TOKEN} by mistake` }),
    // c1, item 3: none by ana.
    score("c1-b", "c1", "why", 1, { value: "only bo", by: "bo" }),
    // The turn t2-e1: ana's note on it shows; hers on its session and on the next turn do not.
    score("t1", "t2-e1", "why", 1, { target: "event", sessionId: "t2", value: "the first turn" }),
    score("t2", "t2", "why", 2, { value: "the whole session" }),
    score("t3", "t2-e3", "why", 3, { target: "event", sessionId: "t2", value: "the second turn" }),
  ];

  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, { sessions: [...SESSIONS, ...TURNS], events: TURN_EVENTS, scores: SCORES });
    ok(["score", "config", "correct", "--type", "boolean"]);
  });
  after(() => env.restore());

  test("a queue of sessions: newest first in text and --json, at most three and how many more, redacted; none, no block", () => {
    ok(["review", "create", "q", "--where", "agent:codex", "--config", "correct"]);
    const first = ok(["review", "next", "q"], ANA);
    assert.match(first.stdout, /^Item 1 of q .*\n(?: {2}\S.*\n)* {2}Your earlier notes\n {4}stars \([^)]+\): forgot the flag\n {4}why \([^)]+\): ran no tests\n$/);
    assert.doesNotMatch(first.stdout, /bo saw this|the judge says|the label being collected|a note on an event|more:/);
    const json = JSON.parse(ok(["review", "next", "q", "--json"], ANA).stdout).next;
    assert.deepEqual(json.notes, [
      { score: "stars", note: "forgot the flag", ts: T0 + 3 * MIN },
      { score: "why", note: "ran no tests", ts: T0 + MIN },
    ]);
    assert.equal("moreNotes" in json, false);
    // bo sees their own note on it, and not ana's.
    assert.deepEqual(JSON.parse(ok(["review", "next", "q", "--json"], { CODING_SH_USER: "bo" }).stdout).next.notes, [{ score: "why", note: "bo saw this", ts: T0 + 5 * MIN }]);

    // skip and done print the next item with its notes too: five on c2, three shown, the token redacted.
    const skipped = JSON.parse(ok(["review", "skip", "q", "1", "--json"], ANA).stdout).next;
    assert.equal(skipped.item, 2);
    assert.deepEqual(skipped.notes.map((n: { note: string }) => n.note), [`pasted [redacted:github-token] by mistake`, "note 4", "note 3"]);
    assert.equal(skipped.moreNotes, 2);
    const second = ok(["review", "next", "q"], ANA);
    assert.match(second.stdout, / {2}Your earlier notes\n {4}why \([^)]+\): pasted \[redacted:github-token\] by mistake\n {4}why \([^)]+\): note 4\n {4}why \([^)]+\): note 3\n {4}2 more: coding\.sh score list --target c2 --source human --json\n$/);
    assert.equal(second.stdout.includes(TOKEN), false);
    assert.equal(JSON.stringify(skipped).includes(TOKEN), false);

    // c1 has no note by ana: no block, and no notes in --json.
    const done = JSON.parse(ok(["review", "done", "q", "2", "true", "--json"], ANA).stdout).next;
    assert.equal(done.item, 3);
    assert.equal("notes" in done, false);
    assert.equal("moreNotes" in done, false);
    assert.doesNotMatch(ok(["review", "next", "q"], ANA).stdout, /earlier notes/);
    assert.deepEqual(Object.keys(JSON.parse(ok(["review", "next", "q", "--json"], ANA).stdout).next).filter((k) => /notes/i.test(k)), []);
  });

  test("a queue of turns: the notes on the turn's prompt event, not on its session or another turn", () => {
    ok(["review", "create", "turns", "--grain", "turn", "--where", "agent:opencode", "--config", "correct"]);
    const json = JSON.parse(ok(["review", "next", "turns", "--json"], ANA).stdout).next;
    assert.deepEqual([json.target, json.targetId], ["event", "t2-e1"]);
    assert.deepEqual(json.notes, [{ score: "why", note: "the first turn", ts: T0 + MIN }]);
    const text = ok(["review", "next", "turns"], ANA).stdout;
    assert.match(text, / {2}Your earlier notes\n {4}why \([^)]+\): the first turn\n$/);
    assert.doesNotMatch(text, /the whole session|the second turn/);
  });
});
