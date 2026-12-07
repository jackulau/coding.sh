// Saved SQL queries in the index: the memory and SQLite stores keep them alike, and an index made
// before the saved_queries table gains it on open with its views and sessions kept.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { IndexStore } from "../../src/core/types.ts";
import { saveQuery } from "../../src/query/saved-sql.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { loadSqlite, MIGRATIONS, SQLITE_SCHEMA_VERSION, SqliteIndexStore } from "../../src/store/sqlite.ts";
import { removeTestDir } from "../_rm.ts";

const root = mkdtempSync(join(tmpdir(), "csh-saved-queries-"));
after(() => removeTestDir(root));

for (const [kind, open] of [
  ["memory", async () => new MemoryIndexStore()],
  ["sqlite", async () => SqliteIndexStore.open(":memory:")],
] as [string, () => Promise<IndexStore>][]) {
  test(`${kind} store keeps saved queries by name`, async () => {
    const s = await open();
    try {
      assert.deepEqual(await s.listSavedQueries!(), []);
      await s.putSavedQuery!({ name: "b", sql: "select 1", createdAt: 1, updatedAt: 1 });
      await s.putSavedQuery!({ name: "a", sql: "select id from sessions where id = :session", createdAt: 2, updatedAt: 2 });
      await s.putSavedQuery!({ name: "b", sql: "select 2", createdAt: 1, updatedAt: 3 });
      assert.deepEqual(await s.listSavedQueries!(), [
        { name: "a", sql: "select id from sessions where id = :session", createdAt: 2, updatedAt: 2 },
        { name: "b", sql: "select 2", createdAt: 1, updatedAt: 3 },
      ]);
      assert.equal(await s.deleteSavedQuery!("a"), true);
      assert.equal(await s.deleteSavedQuery!("a"), false);
      assert.deepEqual((await s.listSavedQueries!()).map((q) => q.name), ["b"]);
      const r = await saveQuery(s, "b", "  select :n as n  ", 10);
      assert.deepEqual(r, { query: { name: "b", sql: "select :n as n", createdAt: 1, updatedAt: 10 }, replaced: true, params: ["n"] });
      // A saved query and a view may share a name: they live apart.
      await s.putView!({ name: "b", where: "agent:codex", createdAt: 1, updatedAt: 1 });
      assert.equal(await s.deleteSavedQuery!("b"), true);
      assert.deepEqual((await s.listViews!()).map((v) => v.name), ["b"]);
    } finally {
      await s.close();
    }
  });
}

test("an index made before saved queries gains the table on open and keeps its views", async () => {
  assert.equal(SQLITE_SCHEMA_VERSION, 18);
  const { DatabaseSync } = await loadSqlite();
  const path = join(root, "v17.db");
  const old = new DatabaseSync(path);
  try {
    old.exec("CREATE TABLE migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
    for (const m of MIGRATIONS.filter((m) => m.version <= 17)) {
      old.exec(m.sql);
      m.after?.(old);
      old.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, 0)").run(m.version);
    }
    old.prepare("INSERT INTO views (name, where_q, created_at, updated_at) VALUES ('mine', 'agent:codex', 1, 1)").run();
    assert.equal(old.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'saved_queries'").get()!.n, 0);
  } finally {
    old.close();
  }

  const s = await SqliteIndexStore.open(path);
  try {
    assert.deepEqual(await s.listSavedQueries(), []);
    await s.putSavedQuery({ name: "q", sql: "select 1", createdAt: 5, updatedAt: 5 });
    assert.deepEqual(await s.listSavedQueries(), [{ name: "q", sql: "select 1", createdAt: 5, updatedAt: 5 }]);
    assert.deepEqual(await s.listViews(), [{ name: "mine", where: "agent:codex", createdAt: 1, updatedAt: 1 }]);
  } finally {
    await s.close();
  }
  const check = new DatabaseSync(path);
  try {
    assert.equal(check.prepare("SELECT max(version) AS v FROM migrations").get()!.v, 18);
  } finally {
    check.close();
  }
});
