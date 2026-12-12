// view:<name> in a --where, on every surface that takes one: each gives the same answer as the
// view's query written out, on a SQLite store under a throwaway CODING_SH_HOME. A missing view is
// an error naming coding.sh views everywhere, and a stored config query refuses view: outright.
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
// A fixed end, so two runs of stats or usage report the same window.
const UNTIL = "2026-12-01";
// The view, and the same query written out.
const VIEW = "view:codex-red";
const SAME = "agent:codex tool.errors>0";

describe("view:<name> on CLI, MCP and HTTP", () => {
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
    ok(["views", "save", "codex", "--where", "agent:codex"]);
    // A view that uses another view.
    ok(["views", "save", "codex-red", "--where", "view:codex tool.errors>0"]);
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

  test("sessions: the view matches what its query matches, and joins other terms", () => {
    const ids = (where: string) => (json(["sessions", "--subagents", "--where", where]).sessions as { id: string }[]).map((s) => s.id);
    assert.deepEqual(ids(VIEW), ids(SAME));
    assert.ok(ids(VIEW).length > 0, "the view matches some sessions");
    assert.deepEqual(ids(`${VIEW} is:root`), ids(`${SAME} is:root`));
    assert.deepEqual(ids(`-${VIEW}`), ids(`-(${SAME})`));
  });

  test("stats, usage and export", () => {
    const window = ["--since", SINCE, "--until", UNTIL];
    assert.deepEqual(json(["stats", ...window, "--where", VIEW]), json(["stats", ...window, "--where", SAME]));
    assert.deepEqual(json(["usage", "--since", SINCE, "--where", VIEW]), json(["usage", "--since", SINCE, "--where", SAME]));
    const exported = (where: string) => ok(["export", "sessions", "--where", where]).stdout;
    assert.equal(exported(VIEW), exported(SAME));
    assert.notEqual(exported(VIEW).trim(), "");
  });

  test("judge label --dry-run, review create and dataset add", () => {
    const label = (where: string) => json(["judge", "label", "kind", "--where", where, "--categories", "bug,feature", "--provider", "mock", "--dry-run"]);
    const calls = label(`${VIEW} since:${SINCE}`).calls;
    assert.equal(calls, label(`${SAME} since:${SINCE}`).calls);
    assert.ok(typeof calls === "number" && calls > 0, `calls: ${calls}`);

    const viaView = json(["review", "create", "by-view", "--where", VIEW, "--config", "correct"]);
    const written = json(["review", "create", "by-query", "--where", SAME, "--config", "correct"]);
    assert.equal(viaView.total, written.total);
    assert.ok((viaView.total as number) > 0);

    const matched = (where: string) => /^Matched \d+ sessions?/m.exec(ok(["dataset", "add", "d", "--where", where, "--dry-run"]).stdout)?.[0];
    assert.equal(matched(VIEW), matched(SAME));
    assert.ok(matched(VIEW), "dataset add reports what it matched");
  });

  test("the MCP tools' where", async () => {
    const list = async (where: string) => ((await tool("sessions_list").run({ where, includeSubagents: true, limit: 100 }, ctx)) as { sessions: { id: string }[] }).sessions.map((s) => s.id).sort();
    assert.deepEqual(await list(VIEW), await list(SAME));
    const usage = async (where: string) => tool("usage").run({ where, groupBy: "agent" }, ctx);
    assert.deepEqual(await usage(VIEW), await usage(SAME));
    await assert.rejects(tool("sessions_list").run({ where: "view:nope" }, ctx), (e: unknown) => e instanceof ToolError && /no view named "nope"/.test(e.message) && /coding\.sh views list/.test(e.message));
  });

  test("the viewer's ?where=", async () => {
    const ids = async (where: string) => ((await http(`/api/sessions?limit=100&where=${encodeURIComponent(where)}`)).json.items as { id: string }[]).map((s) => s.id);
    assert.deepEqual(await ids(VIEW), await ids(SAME));
    assert.deepEqual((await http(`/api/stats?where=${encodeURIComponent(VIEW)}`)).json, (await http(`/api/stats?where=${encodeURIComponent(SAME)}`)).json);
    const missing = await http(`/api/sessions?where=${encodeURIComponent("agent:codex view:nope")}`);
    assert.equal(missing.status, 400);
    assert.equal(missing.json.reason, "unknown_view");
    assert.equal(missing.json.offset, 12);
  });

  test("a missing view or a loop exits 2 with a caret and names coding.sh views", () => {
    const missing = cli(["stats", "--where", "agent:codex view:nope"]);
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /no view named "nope"\. Saved views: codex, codex-red\./);
    assert.match(missing.stderr, /coding\.sh views list/);
    // The caret sits under view:nope.
    const lines = missing.stderr.split("\n");
    const q = lines.findIndex((l) => l.endsWith("agent:codex view:nope"));
    assert.ok(q >= 0, missing.stderr);
    assert.equal(lines[q + 1]!.indexOf("^"), lines[q]!.indexOf("view:nope"));
    ok(["views", "save", "loop", "--where", "view:loop2"]);
    ok(["views", "save", "loop2", "--where", "view:loop"]);
    const loop = cli(["sessions", "--where", "view:loop", "--json"]);
    assert.equal(loop.status, 2, loop.stderr);
    assert.match(loop.stderr, /views form a loop: view:loop -> view:loop2 -> view:loop/);
  });

  test("a stored config query refuses view: (budget, alert, monitor)", () => {
    const refused = (args: string[]) => {
      const r = cli([...args, "--where", "agent:codex view:codex"]);
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, /view:codex: a saved view can't be used here/, args.join(" "));
    };
    refused(["budget", "set", "day", "1"]);
    refused(["alert", "add", "a", "--measure", "failure-rate", "--over", "0.5", "--window", "1d", "--notify", "webhook:https://example.com/hook"]);
    refused(["monitor", "add", "m", "--run", "node -e 0"]);
    assert.deepEqual(json(["budget", "list"]).budgets ?? [], []);
  });
});
