// The MCP sql tool: `coding.sh sql` for an agent. It answers rows from the index and the derived
// views, sets truncated at the row cap and when a page is cut to fit, refuses writes, stops a
// runaway query at timeoutMs, returns the `coding.sh sql --schema` text, names a store it can't read,
// and keeps no lock that holds up ingest. Every worked query in the query-agent-sessions skill runs
// against captures from the fixtures and finds rows.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { DERIVED } from "../../src/query/relations.ts";
import { createCodingShMcp } from "../../src/mcp/server.ts";
import { CHARACTER_LIMIT, SQL_CELL_MAX } from "../../src/mcp/tools.ts";
import { SCHEMA_FOOTER } from "../../src/query/schema.ts";
import { CLI } from "../_cli.ts";
import { FIXTURES, local } from "../adapters/_helpers.ts";
import { event as indexEvent, seed as seedIndex, session as indexSession } from "../query/_seed.ts";
import { cleanup, makeWorld, PKG, seed, type World } from "./helpers.ts";

type Result = { isError?: boolean; text: string; structured?: Record<string, unknown>; error?: Record<string, unknown> };

let w: World;
before(async () => {
  w = makeWorld();
  await seed(w);
});
after(() => cleanup());

async function sql(args: Record<string, unknown>, env: Record<string, string> = {}, world: World = w): Promise<Result> {
  const mcp = createCodingShMcp({ env: { ...world.env, ...env }, cwd: world.root, log: () => {}, now: () => world.now, autoIngest: async () => ({ pendingFiles: 0, indexing: false }) });
  try {
    const r = await mcp.server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sql", arguments: args } });
    const res = r!.result as { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown>; _meta?: Record<string, Record<string, unknown>> };
    return { isError: res.isError, text: res.content[0]?.text ?? "", structured: res.structuredContent, error: res._meta?.["sh.coding/error"] };
  } finally {
    await mcp.close();
  }
}

async function rows(query: string, extra: Record<string, unknown> = {}): Promise<{ columns: string[]; rows: unknown[][]; truncated: boolean; limitUsed?: number; note?: string }> {
  const r = await sql({ query, ...extra });
  assert.notEqual(r.isError, true, r.text);
  return r.structured as { columns: string[]; rows: unknown[][]; truncated: boolean };
}

describe("sql tool", () => {
  it("answers columns and rows from the index tables", async () => {
    const r = await rows("select id, agent from sessions where id in ('sess-a', 'sess-b') order by id");
    assert.deepEqual(r.columns, ["id", "agent"]);
    assert.deepEqual(r.rows.map((x) => x[0]), ["sess-a", "sess-b"]);
    assert.equal(r.truncated, false);
  });

  it("reads the derived views", async () => {
    const r = await rows("select tool, ok from tool_calls where session_id = 'sess-a' and ok = 0");
    assert.deepEqual(r.columns, ["tool", "ok"]);
    assert.ok(r.rows.length > 0, "sess-a has a failed tool call");
    assert.ok(r.rows.every((x) => x[1] === 0));
  });

  it("sets truncated when more rows match than limit", async () => {
    const all = await rows("select id from sessions order by id");
    assert.ok(all.rows.length >= 3, `seeded sessions: ${all.rows.length}`);
    assert.equal(all.truncated, false);
    const two = await rows("select id from sessions order by id", { limit: 2 });
    assert.deepEqual(two.rows, all.rows.slice(0, 2));
    assert.equal(two.truncated, true);
  });

  it("sets truncated when a page is cut to fit the answer limit", async () => {
    const wide = "with recursive n(i) as (select 1 union all select i + 1 from n where i < 100) select i, replace(hex(zeroblob(900)), '0', 'x') as pad from n";
    const r = await rows(wide);
    assert.ok(r.rows.length < 100 && r.rows.length > 0, `rows: ${r.rows.length}`);
    assert.equal(r.limitUsed, r.rows.length);
    assert.equal(r.truncated, true);
    assert.ok(JSON.stringify(r).length < CHARACTER_LIMIT);
  });

  it("cuts a long text cell and says how to read the rest", async () => {
    const r = await rows("select replace(hex(zeroblob(3000)), '0', 'x') as big, 'short' as small");
    const [big, small] = r.rows[0] as [string, string];
    assert.equal(big, `${"x".repeat(SQL_CELL_MAX)}…`);
    assert.equal(small, "short");
    assert.match(r.note ?? "", /substr\(column, 2001, 2000\)/);
  });

  it("refuses a write with reason read_only, and the rows stay", async () => {
    for (const query of ["delete from sessions", "select 1; delete from sessions", "insert into labels values (1)"]) {
      const r = await sql({ query });
      assert.equal(r.isError, true, query);
      assert.equal(r.error?.reason, "read_only", `${query}: ${r.text}`);
    }
    const left = await rows("select count(*) from sessions");
    assert.ok((left.rows[0]![0] as number) >= 3);
  });

  it("refuses a write inside a WITH query without naming the CLI", async () => {
    const r = await sql({ query: "with x as (select 1) delete from sessions" });
    assert.equal(r.isError, true);
    assert.equal(r.error?.reason, "read_only", r.text);
    assert.match(r.text, /DELETE is not allowed: sql is read-only/);
    assert.doesNotMatch(r.text, /coding\.sh/);
  });

  it("names a SQLite error with reason sql_error and points at schema: true", async () => {
    const r = await sql({ query: "select nope from sessions" });
    assert.equal(r.isError, true);
    assert.equal(r.error?.reason, "sql_error");
    assert.match(r.text, /^SQLite: no such column: nope\. .*schema: true/);
  });

  it("stops a runaway query at timeoutMs with reason timeout", async () => {
    const started = Date.now();
    const r = await sql({ query: "with recursive r(n) as (select 1 union all select n + 1 from r) select count(*) from r", timeoutMs: 500 });
    assert.equal(r.isError, true);
    assert.equal(r.error?.reason, "timeout", r.text);
    assert.match(r.text, /ran past 0\.5s/);
    assert.ok(Date.now() - started < 8000, `took ${Date.now() - started} ms`);
  });

  it("refuses a timeoutMs over the bound before running", async () => {
    const r = await sql({ query: "select 1", timeoutMs: 600_000 });
    assert.equal(r.isError, true);
    assert.match(r.text, /Invalid arguments for sql: .*timeoutMs/);
  });

  it("schema: true returns the coding.sh sql --schema text", async () => {
    const r = await sql({ schema: true });
    assert.notEqual(r.isError, true, r.text);
    const text = r.structured?.schema as string;
    for (const d of DERIVED) {
      assert.match(text, new RegExp(`^${d.name}  derived view$`, "m"));
      for (const col of d.columns) assert.match(text, new RegExp(`^    ${col.name} `, "m"), `${d.name}.${col.name}`);
    }
    assert.match(text, /^sessions  table$/m);
    assert.ok(text.endsWith(SCHEMA_FOOTER));
  });

  it("asks for query or schema, not both or neither", async () => {
    for (const args of [{}, { schema: true, query: "select 1" }]) {
      const r = await sql(args);
      assert.equal(r.isError, true);
      assert.equal(r.error?.reason, "invalid_argument", r.text);
    }
  });

  it("names a store it can't read with reason unsupported_store", async () => {
    const r = await sql({ query: "select 1" }, { CODING_SH_STORE_URL: "memory://" });
    assert.equal(r.isError, true);
    assert.equal(r.error?.reason, "unsupported_store");
    assert.match(r.text, /reads the SQLite index; this store is memory:\/\//);
  });

  it("keeps no lock that holds up a write to the index while a query runs", async () => {
    // Reads sessions, then counts until timeoutMs stops it: the read lasts the whole statement.
    const slow = sql({ query: "with recursive r(n) as (select 1 union all select n + 1 from r) select (select count(*) from sessions) as s, count(*) from r", timeoutMs: 5000 });
    let finished = false;
    void slow.then(() => (finished = true));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const started = Date.now();
    await seedIndex(w.env.CODING_SH_HOME!, { sessions: [indexSession("written-mid-query")] });
    const took = Date.now() - started;
    assert.equal(finished, false, "the write landed while the query still ran");
    assert.ok(took < 2000, `the write waited ${took} ms`);
    assert.equal((await slow).error?.reason, "timeout");
    const r = await rows("select count(*) from sessions where id = 'written-mid-query'");
    assert.equal(r.rows[0]![0], 1);
  });
});

describe("the query-agent-sessions skill's worked queries", () => {
  // Claude Code and Codex hook spools, a Codex code-mode rollout and Claude Code nested subagent
  // transcripts, ingested by the CLI as in test/query/relations.test.ts. No captured fixture has a
  // prompt that pushes back, so one two-turn session adds one.
  let fx: World;
  before(async () => {
    fx = makeWorld();
    const codex = join(fx.root, "codex");
    const claude = join(fx.root, "claude");
    const data = fx.env.CODING_SH_HOME!;
    const rollout = "rollout-2026-11-01T10-00-00-0193dddd-1111-7222-8333-444455556666.jsonl";
    mkdirSync(join(codex, "sessions", "2026", "11", "01"), { recursive: true });
    cpSync(join(FIXTURES, "codex", "code-mode", rollout), join(codex, "sessions", "2026", "11", "01", rollout));
    cpSync(join(FIXTURES, "claude-code", "subagents", "config"), claude, { recursive: true });
    for (const agent of ["claude-code", "codex"]) {
      const dir = join(data, "spool", agent);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "2026-11-01.jsonl"), local(readFileSync(join(FIXTURES, agent, "hooks.spool.jsonl"), "utf8")));
    }
    const env = { ...fx.env, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, CODING_SH_NO_UPDATE_CHECK: "1", CODING_SH_NO_AUTO_INGEST: "1" };
    const r = spawnSync(process.execPath, ["--no-warnings", CLI, "ingest", "--backfill", "--since", "3650d"], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const id = "pushback";
    await seedIndex(data, {
      sessions: [indexSession(id, { stats: { events: 3, turns: 2, toolCalls: 0, toolErrors: 0, filesChanged: 0 } })],
      events: [
        indexEvent(id, 1, { payload: { text: "Rename parse to parseLine in src/parser.ts" } }),
        indexEvent(id, 2, { kind: "assistant.message", payload: { text: "Renamed parse to parseLine and updated the callers." } }),
        indexEvent(id, 3, { payload: { text: "No, that's not what I asked: keep parse and add parseLine beside it." } }),
      ],
    });
  });

  it("runs each one through the sql tool, and each finds rows", async () => {
    const md = readFileSync(join(PKG, "skills", "query-agent-sessions", "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
    const blocks = [...md.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!);
    assert.ok(blocks.length >= 6 && blocks.length <= 8, `6 to 8 worked queries, found ${blocks.length}`);
    for (const query of blocks) {
      const r = await sql({ query, timeoutMs: 60_000 }, {}, fx);
      assert.notEqual(r.isError, true, `${r.text}\n${query}`);
      assert.ok((r.structured!.rows as unknown[]).length > 0, `no rows:\n${query}`);
    }
  });
});
