// Score checks that the API and CLI tests don't reach: bounds, coercions, ids, and stores without scores.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { IndexStore, Score, ScoreConfig } from "../../src/core/types.ts";
import { findSessions } from "../../src/query/run.ts";
import { parseWhere } from "../../src/query/where.ts";
import { addScore, addScoreConfig, checkValue, defaultScoreId, parseScore, parseScoreConfig, ScoreError, scoreFilter, whoami } from "../../src/scores/scores.ts";
import { fixtureSession } from "../../src/store/conformance.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { startViewer } from "../../src/viewer/server.ts";

const d = { by: "me", source: "api" as const, now: 1000 };
const range: ScoreConfig = { id: "r", name: "r", dataType: "numeric", min: 0, max: 1, ts: 0 };
const status = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ScoreError ? e.status : -1;
  }
  return 0;
};

describe("scores", () => {
  it("bounds are inclusive; NaN and Infinity are not numbers", () => {
    assert.equal(checkValue("numeric", 0, range), 0);
    assert.equal(checkValue("numeric", 1, range), 1);
    assert.equal(status(() => checkValue("numeric", 1.0001, range)), 400);
    assert.equal(status(() => checkValue("numeric", Number.NaN)), 400);
    assert.equal(status(() => checkValue("numeric", Number.POSITIVE_INFINITY)), 400);
  });

  it("booleans take 0 and 1; text may be empty; a category may not", () => {
    assert.equal(checkValue("boolean", 1), true);
    assert.equal(checkValue("boolean", 0), false);
    assert.equal(status(() => checkValue("boolean", 2)), 400);
    assert.equal(checkValue("text", ""), "");
    assert.equal(status(() => checkValue("categorical", " ")), 400);
    assert.equal(status(() => checkValue("text", "x".repeat(4001))), 400);
  });

  it("a person's session score has the viewer label's id; other scores get their own", () => {
    const label = createHash("sha256").update("label\0s1\0outcome\0me").digest("hex");
    assert.equal(defaultScoreId({ target: "session", targetId: "s1", name: "outcome", source: "human", by: "me" }), label);
    assert.notEqual(defaultScoreId({ target: "session", targetId: "s1", name: "outcome", source: "judge", by: "me" }), label);
    assert.notEqual(defaultScoreId({ target: "case", targetId: "s1", name: "outcome", source: "human", by: "me" }), label);
  });

  it("parseScore fills defaults and finds the config by name", () => {
    const s = parseScore({ sessionId: "s1", name: "r", value: 0.5 }, d, [range]);
    assert.deepEqual(s, { id: defaultScoreId(s), target: "session", targetId: "s1", sessionId: "s1", name: "r", dataType: "numeric", value: 0.5, source: "api", configId: "r", by: "me", ts: 1000 });
    assert.equal(parseScore({ targetId: "s1", configId: "r", value: 1 }, d, [range]).name, "r", "the name comes from the config");
    assert.equal(status(() => parseScore({ sessionId: "s1", name: "r", value: 0.5, by: "mallory" }, d, [range])), 0);
    assert.equal(parseScore({ sessionId: "s1", name: "r", value: 0.5, by: "mallory" }, d, [range]).by, "me", "by never comes from the body");
    assert.equal(status(() => parseScore({ sessionId: "s1", name: "r", value: 0.5, calibrated: "yes" }, d, [])), 400);
    assert.equal(status(() => parseScore({ sessionId: "s1", name: "r", value: 0.5, id: "" }, d, [])), 400);
    assert.equal(status(() => parseScore({ sessionId: "s1", name: "r", value: 0.5, comment: 5 }, d, [])), 400);
  });

  it("configs: id defaults to the name; numeric bounds are optional", () => {
    assert.deepEqual(parseScoreConfig({ name: "q", dataType: "numeric", max: 10 }, 5), { id: "q", name: "q", dataType: "numeric", max: 10, ts: 5 });
    assert.deepEqual(parseScoreConfig({ name: "ok", dataType: "boolean" }, 5), { id: "ok", name: "ok", dataType: "boolean", ts: 5 });
  });

  it("filters from query parameters are checked", () => {
    assert.deepEqual(scoreFilter((k) => ({ target: "event", since: "5", name: "x" })[k]), { target: "event", name: "x", since: 5 });
    assert.equal(status(() => scoreFilter((k) => ({ since: "yesterday" })[k])), 400);
    assert.equal(status(() => scoreFilter((k) => ({ source: "robot" })[k])), 400);
  });

  it("an event score needs a stored event, and its session is the event's own", async () => {
    const index = new MemoryIndexStore();
    await index.upsertSession(fixtureSession({ id: "s1" }));
    await index.upsertSession(fixtureSession({ id: "s2" }));
    await index.putEvents([{ id: "e1", v: 0, sessionId: "s1", ts: 1, agent: "claude-code", kind: "notification", payload: {} }]);
    const ev = (targetId: string, sessionId?: string) => addScore(index, { target: "event", targetId, name: "correct", value: false, sessionId }, d);
    await assert.rejects(ev("nope", "s1"), (e) => e instanceof ScoreError && e.status === 404 && /event not found: nope/.test(e.message));
    await assert.rejects(ev("e1", "s2"), (e) => e instanceof ScoreError && e.status === 400 && /session s1, not s2/.test(e.message));
    assert.deepEqual(await index.listScores({}), [], "nothing was stored");
    assert.equal((await ev("e1", "s1")).score.sessionId, "s1");
    assert.equal((await ev("e1")).changed, false, "the same score without a sessionId");
  });

  it("a stored score keeps its type unless the type is given or the name has a config", async () => {
    const index = new MemoryIndexStore();
    await index.upsertSession(fixtureSession({ id: "s1" }));
    const add = (value: unknown, more: Record<string, unknown> = {}) => addScore(index, { sessionId: "s1", name: "n1", value, ...more }, d);
    const first = (await add(-5)).score;
    await assert.rejects(add("1,5"), (e) => e instanceof ScoreError && e.status === 400 && /n1 is a numeric score on session s1/.test(e.message) && /--type/.test(e.message) && /score config n1/.test(e.message));
    assert.deepEqual(await index.listScores({ name: "n1" }), [first], "the stored row is unchanged");
    assert.equal((await add(2)).score.value, 2, "another value of the same type replaces");
    const typed = await add("1,5", { dataType: "categorical" });
    assert.deepEqual([typed.created, typed.score.id, typed.score.dataType, typed.score.value], [false, first.id, "categorical", "1,5"]);
    // A config says what the name's type is, so it may retype the stored score.
    await addScoreConfig(index, { name: "n1", dataType: "numeric" }, 0);
    assert.equal((await add(3)).score.dataType, "numeric");
  });

  it("a config that drops categories counts the stored labels left in them", async () => {
    const index = new MemoryIndexStore();
    for (const id of ["s1", "s2", "s3", "s4"]) await index.upsertSession(fixtureSession({ id }));
    await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "flaky", "slow", "other"] }, 0);
    const label = (sessionId: string, value: string, o: { by: string; source: "human" | "judge" } = { by: "ann", source: "human" }) => addScore(index, { sessionId, name: "kind", value }, { ...o, now: 1000 });
    await label("s1", "flaky");
    await label("s2", "flaky");
    await label("s3", "flaky", { by: "judge-x", source: "judge" });
    await label("s1", "slow", { by: "bob", source: "human" });
    await label("s4", "bug");
    await addScore(index, { sessionId: "s1", name: "tone", value: "flaky", dataType: "categorical" }, d);

    // Unchanged or widened: nothing is stranded.
    const same = await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "flaky", "slow", "other"] }, 1);
    assert.equal(same.stranded, undefined);
    const wider = await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "flaky", "slow", "other", "docs"] }, 2);
    assert.equal(wider.stranded, undefined);
    assert.equal("stranded" in wider, false, "absent, not empty");

    // Dropping flaky, slow and other: each used category with its count, most first; other has no labels.
    const r = await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "docs"] }, 3);
    assert.equal(r.created, false);
    assert.deepEqual(r.stranded, [
      { category: "flaky", count: 3, sources: { human: 2, judge: 1 } },
      { category: "slow", count: 1, sources: { human: 1 } },
    ]);
  });

  it("a config with no labels in the categories it drops reports nothing", async () => {
    const index = new MemoryIndexStore();
    await index.upsertSession(fixtureSession({ id: "s1" }));
    const fresh = await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "flaky"] }, 0);
    assert.deepEqual([fresh.created, "stranded" in fresh], [true, false]);
    const dropped = await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug"] }, 1);
    assert.deepEqual([dropped.created, "stranded" in dropped], [false, false], "no prior labels");
    await addScore(index, { sessionId: "s1", name: "kind", value: "bug" }, d);
    const kept = await addScoreConfig(index, { name: "kind", dataType: "categorical", categories: ["bug", "other"] }, 2);
    assert.equal("stranded" in kept, false, "the labels are in a kept category");
    // A config of another type has no categories to drop.
    const numeric = await addScoreConfig(index, { name: "kind", dataType: "numeric" }, 3);
    assert.equal("stranded" in numeric, false);
  });

  it("a store without scores answers 501", async () => {
    const index = new MemoryIndexStore() as unknown as Record<string, unknown>;
    const bare = Object.assign(Object.create(Object.getPrototypeOf(index)), index, { putScore: undefined, listScores: undefined });
    await assert.rejects(addScore(bare, { target: "run", targetId: "r", name: "x", value: 1 }, d), (e) => e instanceof ScoreError && e.status === 501);
  });

  describe("scorer identity (whoami & viewer)", () => {
    const dirs: string[] = [];
    after(() => {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    });
    const mkHome = (toml?: string): NodeJS.ProcessEnv => {
      const dir = mkdtempSync(join(tmpdir(), "csh-whoami-"));
      dirs.push(dir);
      const home = join(dir, "data");
      mkdirSync(home, { recursive: true });
      if (toml !== undefined) writeFileSync(join(home, "config.toml"), toml);
      return { CODING_SH_HOME: home, HOME: join(dir, "u"), USERPROFILE: join(dir, "u") };
    };

    it("resolves CODING_SH_USER > [user] name > OS username fallback", () => {
      const envCfg = mkHome('[user]\nname = "cfg-reviewer"\n');
      assert.equal(whoami({ ...envCfg, CODING_SH_USER: "  env-reviewer  " }), "env-reviewer");
      assert.equal(whoami({ ...envCfg, CODING_SH_USER: "   " }), "cfg-reviewer");
      assert.equal(whoami({ ...envCfg, CODING_SH_USER: "bad\nname" }), "cfg-reviewer");
      assert.equal(whoami(envCfg), "cfg-reviewer");

      const envEmpty = mkHome("");
      const expectedOs = (() => {
        try {
          return userInfo().username || "local";
        } catch {
          return "local";
        }
      })();
      assert.equal(whoami(envEmpty), expectedOs);
      assert.equal(whoami(mkHome('[user]\nname = "   "\n')), expectedOs);
    });

    it("viewer uses CODING_SH_USER and [user] name for scores and labels", async () => {
      const index = new MemoryIndexStore();
      await index.upsertSession(fixtureSession({ id: "s1" }));
      const envCfg = mkHome('[user]\nname = "alice-cfg"\n');
      const v1 = await startViewer({ index, blobs: new MemoryBlobStore(), port: 0, env: envCfg });
      try {
        const res = await fetch(`http://127.0.0.1:${v1.port}/api/scores`, {
          method: "POST",
          headers: { authorization: `Bearer ${v1.token}`, "content-type": "application/json", connection: "close" },
          body: JSON.stringify({ sessionId: "s1", name: "quality", value: 4 }),
        });
        assert.equal(res.status, 201);
        assert.equal(((await res.json()) as { by: string }).by, "alice-cfg");
      } finally {
        await v1.close();
      }

      const v2 = await startViewer({ index, blobs: new MemoryBlobStore(), port: 0, env: { ...envCfg, CODING_SH_USER: "bob-env" } });
      try {
        const res = await fetch(`http://127.0.0.1:${v2.port}/api/labels`, {
          method: "POST",
          headers: { authorization: `Bearer ${v2.token}`, "content-type": "application/json", connection: "close" },
          body: JSON.stringify({ sessionId: "s1", value: "pass" }),
        });
        assert.equal(res.status, 201);
        assert.equal(((await res.json()) as { by: string }).by, "bob-env");
      } finally {
        await v2.close();
      }
    });
  });

  describe("ScoreFilter.by and IndexStore.deleteScores", () => {
    for (const [kind, open] of [
      ["sqlite", () => SqliteIndexStore.open(":memory:")],
      ["memory", async () => new MemoryIndexStore()],
    ] as const) {
      it(`filters by author and deletes matching scores cleanly (${kind})`, async () => {
        const store: IndexStore = await open();
        try {
          await store.upsertSession(fixtureSession({ id: "s1" }));
          await store.upsertSession(fixtureSession({ id: "s2", runId: "r-fanout" }));
          const rows: Score[] = [
            { id: "a1", target: "session", targetId: "s1", sessionId: "s1", name: "tests-before-done", dataType: "boolean", value: false, source: "monitor", by: "invariant", ts: 10 },
            { id: "a2", target: "session", targetId: "s1", sessionId: "s1", name: "no-sorry", dataType: "boolean", value: false, source: "monitor", by: "invariant", ts: 20 },
            { id: "a3", target: "session", targetId: "s1", sessionId: "s1", name: "tests-before-done", dataType: "boolean", value: false, source: "monitor", by: "other-mon", ts: 30 },
            { id: "a4", target: "run", targetId: "r-fanout", name: "run-budget", dataType: "boolean", value: false, source: "monitor", by: "invariant", ts: 40 },
            { id: "a5", target: "session", targetId: "s1", sessionId: "s1", name: "tests-before-done", dataType: "boolean", value: false, source: "human", by: "alice", ts: 50 },
          ];
          for (const r of rows) await store.putScore!(r);

          // ScoreFilter.by narrows listScores.
          assert.deepEqual((await store.listScores!({ by: "invariant" })).map((r) => r.id), ["a4", "a2", "a1"]);
          assert.deepEqual((await store.listScores!({ source: "monitor", by: "invariant", target: "session", targetId: "s1" })).map((r) => r.id), ["a2", "a1"]);
          assert.deepEqual((await store.listScores!({ by: "other-mon" })).map((r) => r.id), ["a3"]);
          assert.deepEqual((await store.listScores!({ by: "nobody" })).map((r) => r.id), []);

          // Empty filter is refused so deleteScores can never wipe the table.
          await assert.rejects(() => store.deleteScores!({}), /at least one filter/);
          assert.equal((await store.listScores!()).length, 5);

          // Delete by id.
          assert.equal(await store.deleteScores!({ id: "a2" }), 1);
          assert.equal(await store.deleteScores!({ id: "a2" }), 0);
          assert.deepEqual((await store.listScores!({ by: "invariant" })).map((r) => r.id), ["a4", "a1"]);

          // Delete by target + targetId + source + by removes only matching invariant score on s1, updating --where immediately.
          assert.deepEqual((await findSessions(store, parseWhere("is:violating"))).sessions.map((s) => s.id).sort(), ["s1", "s2"]);
          assert.equal(await store.deleteScores!({ target: "session", targetId: "s1", source: "monitor", by: "invariant" }), 1);
          assert.deepEqual((await findSessions(store, parseWhere("is:violating"))).sessions.map((s) => s.id), ["s2"]);
          assert.deepEqual((await store.listScores!()).map((r) => r.id), ["a5", "a4", "a3"]);

          // Delete by name removes matching scores across sources/authors.
          assert.equal(await store.deleteScores!({ name: "tests-before-done" }), 2);
          assert.deepEqual((await store.listScores!()).map((r) => r.id), ["a4"]);

          // Delete remaining run invariant score.
          assert.equal(await store.deleteScores!({ target: "run", targetId: "r-fanout", by: "invariant" }), 1);
          assert.deepEqual(await store.listScores!(), []);
          assert.deepEqual((await findSessions(store, parseWhere("is:violating"))).sessions, []);
        } finally {
          await store.close();
        }
      });
    }
  });
});
