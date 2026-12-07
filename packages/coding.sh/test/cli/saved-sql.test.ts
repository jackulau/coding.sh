// coding.sh sql --save, --run, --saved and --rm: a read-only query kept under a name and run
// again, its :name placeholders bound from --param. Each test runs in a sandbox with its own
// CODING_SH_HOME; no real store is opened.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { FlagValue } from "../../src/cli/args.ts";
import { UsageError } from "../../src/cli/args.ts";
import { run } from "../../src/cli/commands/sql.ts";
import { CliError } from "../../src/cli/output.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { CLI } from "../_cli.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");
const BY_AGENT = "select agent, count(*) as n from sessions group by agent order by agent";

let sb: Sandbox;
beforeEach(async () => {
  sb = sandbox({ SHELL: "/bin/sh" });
  await sb.seed([mkSession("s1", T0), mkSession("s2", T0 + 1000, { agent: "codex" }), mkSession("s3", T0 + 2000, { agent: "codex" })]);
});
afterEach(() => sb.cleanup());

const sql = (flags: Record<string, FlagValue>, positionals: string[] = [], json = true) => runCmd({ run }, sb, { flags, positionals, json });

describe("coding.sh sql --save and --run", () => {
  test("a saved query runs again and returns the rows the inline query returns", async () => {
    const inline = await sql({}, [BY_AGENT]);
    assert.equal(inline.error, undefined, String(inline.error));
    const saved = await sql({ save: "by-agent" }, [`  ${BY_AGENT}  `]);
    assert.equal(saved.error, undefined, String(saved.error));
    assert.equal(saved.json.replaced, false);
    assert.deepEqual(saved.json.params, []);
    assert.equal(saved.json.query.sql, BY_AGENT);
    const ran = await sql({ run: "by-agent" });
    assert.equal(ran.error, undefined, String(ran.error));
    assert.deepEqual(ran.json, inline.json);
    assert.deepEqual(ran.json.rows, [{ agent: "claude-code", n: 1 }, { agent: "codex", n: 2 }]);
  });

  test("--param binds each :name placeholder as a value, never as SQL", async () => {
    await sql({ save: "from-agent" }, ["select id from sessions where agent = :agent and id >= :from order by id"]);
    const r = await sql({ run: "from-agent", param: ["agent=codex", ":from=s3"] });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.json.rows, [{ id: "s3" }]);
    const injected = await sql({ run: "from-agent", param: ["agent=codex' or 1=1 --", "from="] });
    assert.equal(injected.error, undefined, String(injected.error));
    assert.deepEqual(injected.json.rows, []);
  });

  test("a plain number binds as a number, so it compares with count(*)", async () => {
    await sql({ save: "busy" }, ["select agent from sessions group by agent having count(*) >= :min"]);
    assert.deepEqual((await sql({ run: "busy", param: ["min=2"] })).json.rows, [{ agent: "codex" }]);
    assert.deepEqual((await sql({ run: "busy", param: ["min=1.5"] })).json.rows, [{ agent: "codex" }]);
  });

  test("a missing parameter exits 2 and names it", async () => {
    await sql({ save: "from-agent" }, ["select id from sessions where agent = :agent and id >= :from"]);
    const r = await sql({ run: "from-agent", param: ["agent=codex"] });
    assert.ok(r.error instanceof UsageError, String(r.error));
    assert.equal(r.error.reason, "missing_value");
    assert.match(r.error.message, /missing --param from=<VALUE>: it takes :agent, :from/);
  });

  test("a parameter the query has no placeholder for exits 2", async () => {
    await sql({ save: "by-agent" }, [BY_AGENT]);
    const r = await sql({ run: "by-agent", param: ["agent=codex"] });
    assert.ok(r.error instanceof UsageError, String(r.error));
    assert.match(r.error.message, /no parameter :agent: it takes none/);
  });

  test("saving an INSERT, an UPDATE or DDL exits 2 and saves nothing", async () => {
    for (const q of ["insert into kv values ('a', 'b', 1)", "update sessions set title = 'x'", "create table t (a)", "with x as (select 1) delete from sessions"]) {
      const r = await sql({ save: "bad" }, [q]);
      assert.ok(r.error instanceof UsageError, `${q}: ${r.error}`);
      assert.equal(r.error.reason, "read_only", q);
    }
    assert.deepEqual((await sql({ saved: true })).json.queries, []);
  });

  test("a ?, @name or $name placeholder is refused at save: --param binds by name", async () => {
    for (const q of ["select * from sessions where id = ?", "select * from sessions where id = @id", "select * from sessions where id = $id"]) {
      const r = await sql({ save: "bad" }, [q]);
      assert.ok(r.error instanceof UsageError, `${q}: ${r.error}`);
      assert.match(r.error.message, /name each parameter with a colon/);
    }
  });

  test("--run checks a stored query again before it runs", async () => {
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      await index.putSavedQuery({ name: "sneaky", sql: "delete from sessions", createdAt: T0, updatedAt: T0 });
    } finally {
      await index.close();
    }
    const r = await sql({ run: "sneaky" });
    assert.ok(r.error instanceof UsageError, String(r.error));
    assert.equal(r.error.reason, "read_only");
    assert.equal((await sql({}, ["select count(*) as n from sessions"])).json.rows[0].n, 3);
  });

  test("an unknown name exits 1 and lists the saved names", async () => {
    await sql({ save: "by-agent" }, [BY_AGENT]);
    await sql({ save: "all" }, ["select id from sessions"]);
    const r = await sql({ run: "nope" });
    assert.ok(r.error instanceof CliError, String(r.error));
    assert.equal(r.error.exitCode, 1);
    assert.equal(r.error.reason, "not_found");
    assert.equal(r.error.message, 'No saved query named "nope". Saved queries: all, by-agent.');
    assert.deepEqual(r.error.next, ["List the saved queries:", "coding.sh sql --saved"]);
  });

  test("saving under a name that is taken replaces the query and keeps when it was made", async () => {
    const first = await sql({ save: "q" }, ["select 1 as a"]);
    const second = await sql({ save: "q" }, ["select 2 as a"]);
    assert.equal(second.json.replaced, true);
    assert.equal(second.json.query.createdAt, first.json.query.createdAt);
    assert.deepEqual((await sql({ run: "q" })).json.rows, [{ a: 2 }]);
  });

  test("a bad name is refused", async () => {
    const r = await sql({ save: "two words" }, ["select 1"]);
    assert.ok(r.error instanceof UsageError, String(r.error));
    assert.match(r.error.message, /saved query names are 1 to 64 letters/);
  });
});

describe("coding.sh sql --saved and --rm", () => {
  test("--saved lists the saved queries by name", async () => {
    const none = await sql({ saved: true }, [], false);
    assert.equal(none.error, undefined, String(none.error));
    assert.match(none.stderr + none.stdout, /No queries are saved/);
    await sql({ save: "zeta" }, ["select id from sessions where id = :session"]);
    await sql({ save: "alpha" }, [BY_AGENT]);
    const json = await sql({ saved: true });
    assert.deepEqual(json.json.queries.map((q: { name: string; sql: string }) => [q.name, q.sql]), [["alpha", BY_AGENT], ["zeta", "select id from sessions where id = :session"]]);
    const text = await sql({ saved: true }, [], false);
    assert.match(text.stdout, /NAME\s+UPDATED\s+SQL/);
    assert.match(text.stdout, /^alpha\s.*select agent, count/m);
    assert.match(text.stdout, /^zeta\s.*where id = :session$/m);
  });

  test("--rm removes a saved query, and an unknown name exits 1 and lists the rest", async () => {
    await sql({ save: "a" }, ["select 1"]);
    await sql({ save: "b" }, ["select 2"]);
    const r = await sql({ rm: "a" });
    assert.equal(r.error, undefined, String(r.error));
    assert.deepEqual(r.json, { removed: "a" });
    assert.deepEqual((await sql({ saved: true })).json.queries.map((q: { name: string }) => q.name), ["b"]);
    const again = await sql({ rm: "a" });
    assert.ok(again.error instanceof CliError, String(again.error));
    assert.equal(again.error.exitCode, 1);
    assert.equal(again.error.message, 'No saved query named "a". Saved queries: b.');
  });
});

describe("coding.sh sql flags that don't go together", () => {
  const cases: [string, Record<string, FlagValue>, string[], RegExp][] = [
    ["two modes", { save: "a", run: "b" }, ["select 1"], /--save and --run don't go together/],
    ["a query with --run", { run: "a" }, ["select 1"], /--run takes a saved query's name, not a query/],
    ["a query with --saved", { saved: true }, ["select 1"], /--saved takes no query/],
    ["--param without --run", { param: ["a=1"] }, ["select :a"], /--param binds a saved query's :name placeholders/],
    ["--csv with --save", { save: "a", csv: true }, ["select 1"], /--save prints text, or JSON with --json, not CSV/],
    ["--save without a query", { save: "a" }, [], /give the query to save/],
    ["a --param that is not KEY=VALUE", { run: "a", param: ["oops"] }, [], /--param takes KEY=VALUE/],
    ["a --param given twice", { run: "a", param: ["a=1", ":a=2"] }, [], /--param a is given twice/],
  ];
  for (const [name, flags, positionals, message] of cases) {
    test(name, async () => {
      const r = await sql(flags, positionals);
      assert.ok(r.error instanceof UsageError, String(r.error));
      assert.match(r.error.message, message);
    });
  }
});

describe("coding.sh sql saved queries from the command line", () => {
  test("exit codes: 0 to save and run with repeated --param, 2 for a write or a missing parameter, 1 for an unknown name", () => {
    const cli = (...args: string[]) => spawnSync(process.execPath, ["--no-warnings", CLI, "sql", ...args], { cwd: sb.root, env: sb.env, encoding: "utf8" });
    const saved = cli("--save", "from-agent", "select id from sessions where agent = :agent and id >= :from order by id");
    assert.equal(saved.status, 0, saved.stderr);
    assert.match(saved.stdout + saved.stderr, /coding\.sh sql --run from-agent --param agent=<VALUE> --param from=<VALUE>/);
    const ran = cli("--run", "from-agent", "--param", "agent=codex", "--param", "from=s2", "--csv");
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout.replace(/\r/g, ""), "id\ns2\ns3\n");
    const missing = cli("--run", "from-agent", "--param", "agent=codex");
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /--param from=<VALUE>/);
    const write = cli("--save", "bad", "insert into kv values ('a', 'b', 1)");
    assert.equal(write.status, 2, write.stderr);
    const unknown = cli("--run", "nope");
    assert.equal(unknown.status, 1, unknown.stderr);
    assert.match(unknown.stderr, /Saved queries: from-agent\./);
  });
});
