// error: matches the output of a failed tool call. Claude Code, Codex, Cursor, OpenCode and T3 Code
// put a failed call's text in tool.end's output with ok: false and no payload.error, so
// error:<text> found none of their failures. The real Claude Code capture under
// test/fixtures/adapters/claude-code/unapproved (scripts/e2e/claude-unapproved-capture.mjs)
// has a Bash call that failed with "error: the catalog is corrupt" in each of its two
// sessions, and a later call whose output is "repaired".
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { openContext, type Context } from "../../src/core/context.ts";
import type { IndexStore } from "../../src/core/types.ts";
import { buildTools, type ToolCtx } from "../../src/mcp/tools.ts";
import { compileWhere } from "../../src/query/compile.ts";
import { findEvents, findSessions } from "../../src/query/run.ts";
import { parseWhere } from "../../src/query/where.ts";
import { FsBlobStore } from "../../src/store/fs-blobs.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { startViewer, type Viewer } from "../../src/viewer/server.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { ok } from "./_seed.ts";

const CONFIG = fileURLToPath(new URL("../fixtures/adapters/claude-code/unapproved/config", import.meta.url));
const SIDS = ["0e2d914e-f383-4ebe-9296-48220ed3ed73", "557dbd37-5f0f-4dfc-8ddb-a90b5013856a"];

describe("error: on a real Claude Code capture with failed tool calls", () => {
  let env: TmpEnv;
  let index: SqliteIndexStore;
  let viewer: Viewer;
  let opened: Context;
  let ctx: ToolCtx;
  const memory = new MemoryIndexStore();
  const tools = buildTools();

  before(async () => {
    env = tmpEnv();
    ok(["ingest", "--backfill", "--agent", "claude-code"], { CLAUDE_CONFIG_DIR: CONFIG });
    index = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
    // The scan fallback over the same rows.
    for (const s of await index.listSessions({})) {
      await memory.upsertSession(s);
      await memory.putEvents(await index.listEvents(s.id));
    }
    viewer = await startViewer({ index, blobs: new FsBlobStore(join(env.dataHome, "blobs")), port: 0 });
    opened = await openContext({ env: process.env });
    ctx = { env: process.env, cwd: env.root, now: () => Date.parse("2026-11-09T06:00:00Z"), store: async () => opened };
  });
  after(async () => {
    await viewer?.close();
    await index?.close();
    await opened?.close();
    env.restore();
  });

  const ids = async (st: IndexStore, q: string) => (await findSessions(st, parseWhere(q))).sessions.map((s) => s.id).sort();
  const http = async (q: string) => {
    const r = await fetch(`http://127.0.0.1:${viewer.port}/api/sessions?limit=100&where=${encodeURIComponent(q)}`, { headers: { authorization: `Bearer ${viewer.token}`, connection: "close" } });
    return ((await r.json()) as { items: { id: string }[] }).items.map((s) => s.id).sort();
  };
  const everywhere = async (q: string, want: string[]) => {
    assert.deepEqual(await ids(index, q), want, `sqlite ${q}`);
    assert.deepEqual(await ids(memory, q), want, `scan ${q}`);
    const viaCli = (JSON.parse(ok(["sessions", "--subagents", "--include-runs", "--limit", "100", "--where", q, "--json"]).stdout) as { sessions: { id: string }[] }).sessions.map((s) => s.id).sort();
    assert.deepEqual(viaCli, want, `CLI ${q}`);
    assert.deepEqual(await http(q), want, `viewer ${q}`);
    const mcp = (await tools.find((t) => t.name === "sessions_list")!.run({ where: q, includeSubagents: true, limit: 100 }, ctx)) as { sessions: { id: string }[] };
    assert.deepEqual(mcp.sessions.map((s) => s.id).sort(), want, `MCP ${q}`);
  };

  test("the capture has the failed calls, with their text in output", async () => {
    for (const sid of SIDS) {
      const failed = (await index.listEvents(sid)).filter((e) => e.kind === "tool.end" && e.payload.ok === false);
      assert.equal(failed.length, 1, sid);
      assert.equal(failed[0]!.payload.error, undefined);
      assert.match(String(failed[0]!.payload.output), /the catalog is corrupt/);
    }
  });

  test("error:<text> matches a failed call's output on every surface", async () => {
    await everywhere("error:corrupt", SIDS);
    await everywhere('error:"*catalog is*"', SIDS);
    await everywhere("error:CORRUPT tool:Bash", SIDS);
    await everywhere("-error:corrupt", []);
  });

  test("the output of a call that succeeded is not error text", async () => {
    await everywhere("error:repaired", []);
    await everywhere("error:CLAUDE.md", []);
  });

  test("events: the failed tool.end is the match", async () => {
    for (const st of [index, memory] as IndexStore[]) {
      const page = await findEvents(st, parseWhere("error:corrupt"));
      assert.deepEqual(page.items.map((e) => [e.kind, e.payload.ok]), [["tool.end", false], ["tool.end", false]]);
    }
  });

  test("on SQLite each branch starts from an index, not a scan of every event", () => {
    const db = Reflect.get(index, "db") as import("node:sqlite").DatabaseSync;
    const c = compileWhere(parseWhere("error:corrupt").root!, "session");
    const plan = (db.prepare(`EXPLAIN QUERY PLAN SELECT s.id FROM sessions s WHERE ${c.sql}`).all(...c.params) as { detail: string }[]).map((r) => r.detail).join("\n");
    assert.doesNotMatch(plan, /SCAN e\b(?! USING)/, plan);
    assert.match(plan, /events_error/, plan);
    assert.match(plan, /events_ok/, plan);
  });
});
