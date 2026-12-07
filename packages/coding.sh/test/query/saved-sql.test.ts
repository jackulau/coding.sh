// Saved SQL queries: the placeholders a query takes, --param parsing and the values SQLite binds.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CliError } from "../../src/cli/output.ts";
import { savedQueryCliError } from "../../src/cli/commands/sql.ts";
import type { IndexStore } from "../../src/core/types.ts";
import { bindParams, NO_SAVED_QUERIES, parseParams, queryParams, SavedQueryError, savedQueryStore } from "../../src/query/saved-sql.ts";
import { checkReadOnlySql, sqlParams } from "../../src/query/sql.ts";

const reason = (r: SavedQueryError["reason"]) => (e: unknown) => e instanceof SavedQueryError && e.reason === r;

describe("sqlParams", () => {
  test("finds each placeholder once, in order, outside strings, quoted names and comments", () => {
    assert.deepEqual(sqlParams("select * from sessions where id = :session and agent = :agent or id = :session"), [":session", ":agent"]);
    assert.deepEqual(sqlParams("select ':no', \":nor\", [:neither] -- :comment\n/* :block */ from t where a = :yes"), [":yes"]);
    assert.deepEqual(sqlParams("select ?, ?1, @a, $b"), ["?", "?1", "@a", "$b"]);
    assert.deepEqual(sqlParams("select 1"), []);
  });

  test("a placeholder named like a keyword is a value, not a write", () => {
    assert.doesNotThrow(() => checkReadOnlySql("select * from sessions where title = :update or title = :delete"));
    assert.deepEqual(sqlParams("select :update, :delete"), [":update", ":delete"]);
    assert.throws(() => checkReadOnlySql("select :a; delete from sessions"));
  });
});

describe("queryParams", () => {
  test("names the :placeholders without the colon", () => {
    assert.deepEqual(queryParams("select * from sessions where id = :session and started_at > :since"), ["session", "since"]);
  });
  test("refuses a write and a placeholder --param can't name", () => {
    assert.throws(() => queryParams("delete from sessions where id = :id"), reason("read_only"));
    assert.throws(() => queryParams("select * from sessions where id = ?"), reason("bad_param"));
  });
});

describe("parseParams", () => {
  test("reads KEY=VALUE, with an optional colon, '=' in the value and an empty value", () => {
    assert.deepEqual(parseParams(["session=abc", ":where=a=b", "empty="]), { session: "abc", where: "a=b", empty: "" });
  });
  for (const bad of ["session", "=x", "two words=x", "a-b=x"]) {
    test(`refuses ${JSON.stringify(bad)}`, () => assert.throws(() => parseParams([bad]), reason("bad_param")));
  }
  test("refuses a key given twice", () => assert.throws(() => parseParams(["a=1", ":a=2"]), reason("bad_param")));
});

describe("bindParams", () => {
  const SQL = "select * from sessions where id = :session and turns >= :min";
  test("keys each value as SQLite binds it; a plain decimal number binds as a number", () => {
    assert.deepEqual(bindParams(SQL, { session: "s1", min: "3" }), { ":session": "s1", ":min": 3 });
    for (const [v, want] of [["-2", -2], ["0.5", 0.5], ["0", 0], ["007", "007"], ["1e3", "1e3"], ["0x10", "0x10"], [" 3", " 3"], ["", ""], ["99999999999999999999", "99999999999999999999"]] as const) {
      assert.equal(bindParams("select :v", { v })[":v"], want, JSON.stringify(v));
    }
  });
  test("names what is missing and what the query does not take", () => {
    assert.throws(() => bindParams(SQL, { session: "s1" }), { name: "SavedQueryError", reason: "missing_param", message: "missing --param min=<VALUE>: it takes :session, :min" });
    assert.throws(() => bindParams(SQL, { session: "s1", min: "1", extra: "x" }), { name: "SavedQueryError", reason: "unknown_param", message: "the query has no parameter :extra: it takes :session, :min" });
    assert.throws(() => bindParams("select 1", { a: "1" }), /it takes none/);
  });
});

test("a store without saved queries says so, and the CLI exits 1", () => {
  const bare: IndexStore = { kind: "postgres" } as never;
  assert.throws(() => savedQueryStore(bare), { name: "SavedQueryError", reason: "no_saved_queries", message: NO_SAVED_QUERIES });
  const err = savedQueryCliError(new SavedQueryError("no_saved_queries", NO_SAVED_QUERIES));
  assert.ok(err instanceof CliError);
  assert.equal(err.exitCode, 1);
});
