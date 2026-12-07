// docs/reference/query.md names only columns the SQLite index has, and lists the export's CSV columns as the code writes them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CSV_COLUMNS } from "../../src/query/export.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";

const DOC = readFileSync(new URL("../../../../docs/reference/query.md", import.meta.url), "utf8");

test("every table column in query.md exists in the index", async () => {
  const store = await SqliteIndexStore.open(":memory:");
  const db = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db;
  let checked = 0;
  // Only the stored tables: test/query/relations.test.ts checks the derived views' sections.
  const tables = DOC.split(/^## Tables$/m)[1]?.split(/^## /m)[0] ?? "";
  for (const section of tables.split(/^### /m).slice(1)) {
    const table = /^`([a-z_]+)`/.exec(section)?.[1];
    if (!table) continue;
    const have = new Set((db.prepare("SELECT name FROM pragma_table_xinfo(?)").all(table) as { name: string }[]).map((r) => r.name));
    assert.ok(have.size, `table ${table} is missing`);
    for (const m of section.matchAll(/^\| `([a-z_]+)` \|/gm)) {
      assert.ok(have.has(m[1]!), `${table}.${m[1]} is in query.md but not in the index`);
      checked++;
    }
  }
  await store.close();
  assert.ok(checked > 40, `checked ${checked} columns`);
});

test("the CSV columns in query.md match the export", () => {
  const exportSection = DOC.split("## `coding.sh export`")[1]?.split(/^## /m)[0] ?? "";
  for (const kind of ["sessions", "events", "labels"] as const) {
    const row = new RegExp(`^\\| \`${kind}\` \\| (.+) \\|$`, "m").exec(exportSection)?.[1];
    assert.ok(row, `no CSV row for ${kind}`);
    assert.deepEqual(row.split(", ").map((c) => c.replace(/ \(.*\)$/, "")), [...CSV_COLUMNS[kind]]);
  }
});

test("the --where key table in query.md lists every key the parser knows", async () => {
  const { keyDocs } = await import("../../src/query/where.ts");
  const section = DOC.split("## Filter with `--where`")[1]?.split(/^## /m)[0] ?? "";
  const listed = [...section.matchAll(/^\| `([a-z.<>]+)` \| (?:session|event|query) \|/gm)].map((m) => m[1]);
  assert.deepEqual(listed, keyDocs().map((k) => k.name));
});

test("the repo column row in query.md names only RepoState keys, and says a bare repo's worktree has no main", () => {
  const schema = JSON.parse(readFileSync(new URL("../../src/schema/trace.schema.json", import.meta.url), "utf8")) as {
    $defs: { RepoState: { properties: Record<string, unknown>; required: string[] } };
  };
  const keys = Object.keys(schema.$defs.RepoState.properties);
  const sessions = DOC.split(/^### `sessions`/m)[1]?.split(/^### /m)[0] ?? "";
  const row = /^\| `repo` \| (.+) \|$/m.exec(sessions)?.[1];
  assert.ok(row, "no repo row in the sessions table");
  const named = [...row.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!);
  for (const k of named) assert.ok(keys.includes(k), `query.md names repo key ${k}, which RepoState does not have`);
  for (const k of [...schema.$defs.RepoState.required, "branch", "main"]) assert.ok(named.includes(k), `query.md omits repo key ${k}`);
  assert.match(row, /bare repo has no `main`/);
});
