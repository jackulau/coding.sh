// sql:<name> in a --where, on every surface that takes one: each matches the sessions the saved
// SQL query returns in its session_id column, the same as the query written as --where clauses,
// on a SQLite store under a throwaway CODING_SH_HOME. NOT and OR work around it, a view may hold
// it, and a name with no saved query is an error naming coding.sh sql --saved everywhere.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { openContext, type Context } from "../../src/core/context.ts";
import { buildTools, type ToolCtx } from "../../src/mcp/tools.ts";
import { ToolError } from "../../src/mcp/protocol.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { FsBlobStore } from "../../src/store/fs-blobs.ts";
import { startViewer, type Viewer } from "../../src/viewer/server.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { cli, ok, seed, T0 } from "./_seed.ts";
import { fixture } from "./_where-fixture.ts";

// Every fixture session started before NOW; the MCP tools need a window that covers them.
const NOW = T0 + 86_400_000;
const SINCE = "2026-10-01";
// A fixed end, so two runs of stats report the same window.
const UNTIL = "2026-12-01";
// The Codex sessions with a failed tool call: one row per failed call, so s4 comes back twice.
const SQL = "SELECT t.session_id FROM tool_calls t JOIN sessions s ON s.id = t.session_id WHERE s.agent = 'codex' AND t.ok = 0";
const REF = "sql:codex-red";
// The same sessions as --where clauses.
const SAME = "agent:codex tool.errors>0";

describe("sql:<name> on CLI, MCP and HTTP", () => {
  let env: TmpEnv;
  let viewer: Viewer;
  let index: SqliteIndexStore;
  const tools = buildTools();
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  let ctx: ToolCtx;
  let opened: Context;

  before(async () => {
    env = tmpEnv();
    const { sessions, events } = fixture();
    await seed(env.dataHome, { sessions, events });
    ok(["sql", "--save", "codex-red", SQL]);
    ok(["sql", "--save", "no-id", "SELECT id, agent FROM sessions"]);
    // A view that holds the saved query.
    ok(["views", "save", "red-root", "--where", `${REF} is:root`]);
    ok(["score", "config", "correct", "--type", "boolean"]);
    index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    viewer = await startViewer({ index, blobs: new FsBlobStore(join(env.dataHome, "blobs")), port: 0 });
    opened = await openContext({ env: process.env });
    ctx = { env: process.env, cwd: env.root, now: () => NOW, store: async () => opened };
  });
  after(async () => {
    await viewer.close();
    await index.close();
    // The MCP tools' store: left open, Windows cannot remove index.db (EBUSY).
    await opened.close();
    env.restore();
  });

  // A fresh connection per request: the CLI runs block this event loop (see where-surfaces.test.ts).
  const http = async (path: string) => {
    const r = await fetch(`http://127.0.0.1:${viewer.port}${path}`, { headers: { authorization: `Bearer ${viewer.token}`, connection: "close" } });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };
  const json = (args: string[]) => JSON.parse(ok([...args, "--json"]).stdout) as Record<string, unknown>;
  const ids = (where: string) => (json(["sessions", "--subagents", "--where", where]).sessions as { id: string }[]).map((s) => s.id).sort();

  test("sessions: sql:<name> matches the sessions its query returns, with NOT, OR and other terms around it", () => {
    assert.deepEqual(ids(REF), ["s1", "s4"]);
    assert.deepEqual(ids(REF), ids(SAME));
    assert.deepEqual(ids(`${REF} is:root`), ids(`${SAME} is:root`));
    assert.deepEqual(ids(`-${REF}`), ids(`-(${SAME})`));
    assert.deepEqual(ids(`-${REF}`), ["s2", "s3", "s5"]);
    assert.deepEqual(ids(`${REF} OR agent:gemini`), ["s1", "s4", "s5"]);
    assert.deepEqual(ids(`-(${REF} OR agent:gemini)`), ["s2", "s3"]);
    assert.deepEqual(ids(`(${REF} OR agent:gemini) -id:s4`), ["s1", "s5"]);
    // A view that holds it.
    assert.deepEqual(ids("view:red-root"), ["s1"]);
  });

  test("stats, judge label --dry-run, review create and dataset add", () => {
    const window = ["--since", SINCE, "--until", UNTIL];
    assert.deepEqual(json(["stats", ...window, "--where", REF]), json(["stats", ...window, "--where", SAME]));

    const label = (where: string) => json(["judge", "label", "kind", "--where", where, "--categories", "bug,feature", "--provider", "mock", "--dry-run"]);
    const calls = label(`${REF} since:${SINCE}`).calls;
    assert.equal(calls, label(`${SAME} since:${SINCE}`).calls);
    assert.ok(typeof calls === "number" && calls > 0, `calls: ${calls}`);

    const viaSql = json(["review", "create", "by-sql", "--where", REF, "--config", "correct"]);
    const written = json(["review", "create", "by-query", "--where", SAME, "--config", "correct"]);
    assert.equal(viaSql.total, written.total);
    assert.ok((viaSql.total as number) > 0);

    const matched = (where: string) => /^Matched \d+ sessions?/m.exec(ok(["dataset", "add", "d", "--where", where, "--dry-run"]).stdout)?.[0];
    assert.equal(matched(REF), matched(SAME));
    assert.ok(matched(REF), "dataset add reports what it matched");
  });

  test("the MCP tools' where", async () => {
    const list = async (where: string) => ((await tool("sessions_list").run({ where, includeSubagents: true, limit: 100 }, ctx)) as { sessions: { id: string }[] }).sessions.map((s) => s.id).sort();
    assert.deepEqual(await list(REF), await list(SAME));
    assert.deepEqual(await list(`-${REF}`), await list(`-(${SAME})`));
    await assert.rejects(tool("sessions_list").run({ where: "sql:nope" }, ctx), (e: unknown) => e instanceof ToolError && /no saved query named "nope"/.test(e.message) && /coding\.sh sql --saved/.test(e.message));
  });

  test("the viewer's ?where=", async () => {
    const viewerIds = async (where: string) => ((await http(`/api/sessions?limit=100&where=${encodeURIComponent(where)}`)).json.items as { id: string }[]).map((s) => s.id).sort();
    assert.deepEqual(await viewerIds(REF), await viewerIds(SAME));
    assert.deepEqual(await viewerIds(`${REF} OR agent:gemini`), await viewerIds(`(${SAME}) OR agent:gemini`));
    assert.deepEqual((await http(`/api/stats?where=${encodeURIComponent(REF)}`)).json, (await http(`/api/stats?where=${encodeURIComponent(SAME)}`)).json);
    const missing = await http(`/api/sessions?where=${encodeURIComponent("agent:codex sql:nope")}`);
    assert.equal(missing.status, 400);
    assert.equal(missing.json.reason, "unknown_query");
    assert.equal(missing.json.offset, 12);
    const noId = await http(`/api/sessions?where=${encodeURIComponent("sql:no-id")}`);
    assert.equal(noId.status, 400);
    assert.equal(noId.json.reason, "no_session_id");
  });

  test("an unknown name or a query with no session_id exits 2 with a caret", () => {
    const missing = cli(["stats", "--where", "agent:codex sql:nope"]);
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /no saved query named "nope"\. Saved queries: codex-red, no-id\./);
    assert.match(missing.stderr, /coding\.sh sql --saved/);
    // The caret sits under sql:nope.
    const lines = missing.stderr.split("\n");
    const q = lines.findIndex((l) => l.endsWith("agent:codex sql:nope"));
    assert.ok(q >= 0, missing.stderr);
    assert.equal(lines[q + 1]!.indexOf("^"), lines[q]!.indexOf("sql:nope"));
    const noId = cli(["sessions", "--where", "sql:no-id", "--json"]);
    assert.equal(noId.status, 2, noId.stderr);
    assert.match(noId.stderr, /sql:no-id returns no session_id column; its columns are id, agent/);
  });

  test("a stored config query refuses sql:", () => {
    const r = cli(["budget", "set", "day", "1", "--where", `agent:codex ${REF}`]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /sql:codex-red: a saved SQL query can't be used here/);
    assert.deepEqual(json(["budget", "list"]).budgets ?? [], []);
  });
});
