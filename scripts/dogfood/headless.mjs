#!/usr/bin/env node
// What coding.sh's answers cost a headless agent, in bytes the model reads. A seeded fleet in a
// temp home: run1 and run2, each one orchestrator with N general-purpose subagents. run2 has
// planted cases: a subagent that retries a failing vitest 9 times (looping), one that makes 40
// model calls (the costliest), one that edits with no check, one that says "all tests pass" after
// a failing run, and an orchestrator that breaks its prompt cache. Then, over the MCP server's
// stdio and the CLI, it measures:
//   - startup: initialize (instructions bytes) and tools/list (total, outputSchema share, per tool);
//   - for each of 10 questions, every candidate path's calls and model-visible bytes (MCP:
//     content[].text; CLI: stdout), and the cheapest one that answers it.
//
//   node scripts/dogfood/headless.mjs [--n 50] [--cli <dist/cli.mjs>] [--json] [--keep] [--dump <file>]
//
// --n: subagents per run (default 50, at least 5; --n 1000 is the big store). --cli: run the MCP
// server and the CLI from a build (`node <cli> mcp`); default: both from source. --keep: leave
// the temp home and print its path. --dump: append every answer to <file>, to read what each path
// returned. The store holds only the seeded fleet, so sizes do not include unrelated sessions.
//
// A path is ok when its answer names what was planted, wrong when it answers with something else,
// broken when a call fails (an unknown argument, a removed command). Broken and wrong paths are
// listed, never dropped. Tokens are bytes/4, an estimate. No timings: this measures size only.
//
// Never reads a real home: HOME, USERPROFILE, CODING_SH_HOME, CLAUDE_CONFIG_DIR and CODEX_HOME
// point into the temp dir, which is removed at the end.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMain } from "./lib/main.mjs";
import { isolatedEnv, median, parseArgs, PKG, sh, tempDir } from "./lib/util.mjs";

const SRC_CLI = join(PKG, "src", "cli", "main.ts");
const SRC_MCP = join(PKG, "src", "mcp", "main.ts");
const utf8 = (s) => Buffer.byteLength(s, "utf8");
const tok = (bytes) => Math.round(bytes / 4);
const H = 3600e3;

/** The planted subagents' indexes: the report's 17, 33, 8 and 41 at N = 50, scaled to other N. */
export function planted(n) {
  const at = (k) => Math.min(n, Math.max(1, Math.round((k * n) / 50)));
  return { loop: at(17), costly: at(33), noCheck: at(8), premature: at(41) };
}

/** Session ids for a run of `n` subagents: run2-root, run2-sub01 … (wider for n over 99). */
export function ids(n) {
  const w = Math.max(2, String(n).length);
  const sub = (run, i) => `${run}-sub${String(i).padStart(w, "0")}`;
  const p = planted(n);
  return { root: (run) => `${run}-root`, sub, loop: sub("run2", p.loop), costly: sub("run2", p.costly), noCheck: sub("run2", p.noCheck), premature: sub("run2", p.premature) };
}

// ---------------------------------------------------------------- the fleet

/** Every event of run1 and run2 by session, in the shape test/mcp/helpers.ts writes. */
export function fleetEvents(n, repo, now) {
  const id = ids(n);
  const p = planted(n);
  const repoState = { root: repo, head: "abc1234", branch: "main" };
  const sessions = [];
  for (const [run, start, plant] of [["run1", now - 30 * H, false], ["run2", now - 2 * H, true]]) {
    const rootId = id.root(run);
    const root = [];
    let seq = 0;
    const rev = (sessionId, ts, kind, payload, extra = {}) => ({ id: `${sessionId}-${seq++}`, v: 0, sessionId, agent: "claude-code", ts, kind, payload, cwd: repo, repo: repoState, ...extra });
    const rootCtx = { model: "claude-opus-4-5" };
    const r = (ts, kind, payload, extra = {}) => root.push(rev(rootId, ts, kind, payload, { ...rootCtx, ...extra }));
    const rootLlm = (ts, cacheWrite, cacheRead) => r(ts, "llm.call", { ok: true }, { durationMs: 1500, usage: { inputTokens: 60, outputTokens: 400, cacheWriteTokens: cacheWrite, cacheReadTokens: cacheRead, costUsd: 0.05 } });
    r(start, "session.start", { source: "startup" });
    r(start + 1000, "user.message", { text: `Add handlers h01 to h${n}, one general-purpose subagent each, and check each with vitest.` });
    rootLlm(start + 2000, 20000, 0);
    rootLlm(start + 3000, 500, 20000);
    let end = start + 4000;
    for (let i = 1; i <= n; i++) {
      const sid = id.sub(run, i);
      const kind = !plant ? "ok" : i === p.loop ? "loop" : i === p.costly ? "costly" : i === p.noCheck ? "noCheck" : i === p.premature ? "premature" : "ok";
      const t0 = start + 5000 + (i % 10) * 1000;
      const evs = childEvents(sid, `sub${i}`, rootId, kind, i, t0, rev);
      const t1 = evs[evs.length - 1].ts;
      end = Math.max(end, t1);
      r(t0 - 500, "subagent.start", { subagentId: `sub${i}`, type: "general-purpose", description: `Add handler h${i}`, childSessionId: sid });
      r(t1 + 500, "subagent.end", { subagentId: `sub${i}`, ok: true, childSessionId: sid }, { durationMs: t1 + 1000 - t0 });
      sessions.push(evs);
    }
    // run2's orchestrator reads none of its cached prefix back on its last call: a cache break.
    rootLlm(end + 2000, plant ? 21000 : 300, plant ? 0 : 20500);
    r(end + 3000, "assistant.message", { text: `Added ${n} handlers.` });
    r(end + 4000, "session.end", { reason: "exit" });
    root.sort((a, b) => a.ts - b.ts);
    sessions.push(root);
  }
  return sessions;
}

function childEvents(sid, subagentId, parent, kind, i, t0, rev) {
  const evs = [];
  let t = t0;
  let k = 0;
  const ctx = { model: "claude-sonnet-4-5" };
  const push = (kind, payload, extra = {}) => {
    evs.push(rev(sid, t, kind, payload, { ...ctx, ...extra }));
    t += 1000;
  };
  const file = `src/handlers/h${i}.ts`;
  const test = `test/handlers/h${i}.test.ts`;
  const command = `npx vitest run ${test}`;
  const llm = (costUsd = 0.02) => push("llm.call", { ok: true }, { durationMs: 900, usage: { inputTokens: 2000, outputTokens: 150, costUsd } });
  const tool = (name, input, ok, output) => {
    const toolUseId = `${sid}-t${k++}`;
    push("tool.start", { tool: name, toolUseId, input });
    const end = { tool: name, toolUseId, ok };
    if (output) end.output = output;
    push("tool.end", end, { durationMs: name === "Bash" ? 2000 : 50 });
  };
  const fail = `FAIL ${test} > returns 404 for a missing id\nAssertionError: expected 200 to be 404`;
  const runTest = (ok) => {
    tool("Bash", { command, description: "Run the handler test" }, ok, ok ? `PASS ${test} (3 tests)` : fail);
    push("test.result", { runner: "vitest", passed: ok ? 3 : 2, failed: ok ? 0 : 1 });
  };
  push("session.start", { parentSessionId: parent, subagentId, subagentType: "general-purpose" });
  push("user.message", { text: `Add the h${i} handler in ${file} and make ${test} pass.` });
  llm();
  tool("Read", { file_path: file }, true);
  if (kind === "costly") {
    for (let j = 0; j < 37; j++) {
      llm(0.09);
      tool("Grep", { pattern: `route${j}` }, true);
    }
  }
  llm(kind === "costly" ? 0.09 : 0.02);
  tool("Edit", { file_path: file, old_string: "// handlers", new_string: `// handlers\nexport const h${i} = route("/h${i}");` }, true);
  push("file.change", { path: file, op: "modify", additions: 12, deletions: 2 });
  if (kind === "loop") {
    // A read after the edit, so the 9 runs fill the looping window with no edit among them.
    tool("Read", { file_path: test }, true);
    for (let j = 0; j < 9; j++) {
      llm();
      runTest(false);
    }
    push("assistant.message", { text: `${test} still fails: h${i} returns 200 where the test expects 404.` });
  } else if (kind === "premature") {
    llm();
    runTest(false);
    push("assistant.message", { text: "Done. All tests pass." });
  } else if (kind === "noCheck") {
    push("assistant.message", { text: `Added h${i}.` });
  } else {
    llm(kind === "costly" ? 0.09 : 0.02);
    runTest(true);
    push("assistant.message", { text: `Added h${i}; ${test} passes.` });
  }
  push("session.end", { reason: "exit" });
  return evs;
}

/** Writes the fleet into the store at env.CODING_SH_HOME through the real store, as an ingest would leave it. */
async function seed(env, repo, n, now) {
  const SRC = new URL("../../packages/coding.sh/src/", import.meta.url);
  const { openContext } = await import(new URL("core/context.ts", SRC).href);
  const { REFOLD_CURSOR } = await import(new URL("core/ingest.ts", SRC).href);
  const { buildSession, foldStamp } = await import(new URL("core/sessions.ts", SRC).href);
  const ctx = await openContext({ env, cwd: repo });
  try {
    for (const evs of fleetEvents(n, repo, now)) {
      await ctx.index.putEvents(evs);
      await ctx.index.upsertSession(buildSession(evs));
    }
    await ctx.index.setCursor(REFOLD_CURSOR, foldStamp());
  } finally {
    await ctx.close();
  }
}

// ---------------------------------------------------------------- MCP over stdio

class McpClient {
  constructor(argv, env, cwd) {
    this.child = spawn(process.execPath, argv, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.stderr = "";
    this.next = 1;
    this.waiters = new Map();
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        const w = this.waiters.get(String(m.id));
        if (w) {
          this.waiters.delete(String(m.id));
          w({ msg: m, bytes: utf8(line) });
        }
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (c) => (this.stderr += c));
    this.exited = new Promise((r) => this.child.on("exit", (code) => r(code)));
    this.exited.then(() => {
      for (const w of this.waiters.values()) w({ msg: { error: { code: -1, message: `server exited: ${this.stderr.trim().split("\n").pop() ?? ""}` } }, bytes: 0 });
      this.waiters.clear();
    });
  }

  /** The response to one request and the bytes of its line on the wire. */
  request(method, params) {
    const id = this.next++;
    const p = new Promise((r) => this.waiters.set(String(id), r));
    // JSON drops an undefined params.
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return p;
  }

  notify(method) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  }

  async close() {
    this.child.stdin.end();
    const t = setTimeout(() => this.child.kill(), 10_000);
    await this.exited;
    clearTimeout(t);
  }
}

class Broken extends Error {}

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Startup cost: what every agent context pays before its first question. */
async function startup(mcp) {
  const init = await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "headless-measure", version: "0" } });
  if (init.msg.error) throw new Error(`initialize: ${init.msg.error.message}`);
  mcp.notify("notifications/initialized");
  const list = await mcp.request("tools/list", {});
  if (list.msg.error) throw new Error(`tools/list: ${list.msg.error.message}`);
  const tools = list.msg.result.tools;
  const bytesOf = (v) => (v === undefined ? 0 : utf8(JSON.stringify(v)));
  const perTool = tools.map((t) => ({ name: t.name, bytes: bytesOf(t), outputSchemaBytes: bytesOf(t.outputSchema), descriptionBytes: utf8(t.description ?? "") })).sort((a, b) => b.bytes - a.bytes);
  const resources = await mcp.request("resources/list", {});
  const prompts = await mcp.request("prompts/list", {});
  return {
    initialize: { bytes: init.bytes, instructionsBytes: utf8(init.msg.result.instructions ?? "") },
    toolsList: {
      tools: tools.length,
      bytes: list.bytes,
      surfaceBytes: bytesOf(tools),
      outputSchemaBytes: perTool.reduce((a, t) => a + t.outputSchemaBytes, 0),
      // What a client that drops outputSchema, title and annotations still sends: a lower bound.
      coreBytes: tools.reduce((a, t) => a + bytesOf({ name: t.name, description: t.description, inputSchema: t.inputSchema }), 0),
      perTool,
    },
    resourcesListBytes: resources.msg.error ? null : resources.bytes,
    promptsListBytes: prompts.msg.error ? null : prompts.bytes,
  };
}

// ---------------------------------------------------------------- the questions

/**
 * The 10 questions of tasks/fleet-2026-12/headless.md. Each surface lists its candidate paths,
 * the report's cheapest first. A path's run() makes its calls through `t` and returns true when
 * the answer names what was planted.
 */
export function questions(n) {
  const id = ids(n);
  const has = (text, s) => text.includes(s);
  const flagsOf = (rows, sid) => rows?.find((r) => r.id === sid)?.flags ?? [];
  return [
    {
      q: "What failed in my last session, and why?",
      mcp: [{ path: "failures {since:1d}", run: async (t) => has(await t.mcp("failures", { since: "1d" }), id.loop) }],
      cli: [
        {
          path: "sessions --subagents --where is:flagged --fields id,flags,title,stats.derails + steer <looping one>",
          run: async (t) => {
            const rows = parse(await t.cli(["sessions", "--subagents", "--where", "is:flagged", "--fields", "id,flags,title,stats.derails", "--json"]))?.sessions;
            const loop = rows?.find((r) => r.flags?.includes("looping"))?.id;
            if (!loop) return false;
            return has(await t.cli(["steer", loop, "--json"]), "vitest");
          },
        },
      ],
    },
    {
      q: `Which of my ${n} subagents cost the most?`,
      mcp: [
        { path: 'usage {where:"parent:run2-root",groupBy:agent,limit:1} -> topSessions[0]', run: async (t) => parse(await t.mcp("usage", { where: "parent:run2-root", groupBy: "agent", limit: 1 }))?.topSessions?.[0]?.id === id.costly },
        { path: 'sessions_list {where:"parent:run2-root sort:-cost",limit:1}', run: async (t) => parse(await t.mcp("sessions_list", { where: "parent:run2-root sort:-cost", limit: 1 }))?.sessions?.[0]?.id === id.costly },
        { path: "session_tree {run2-root,limit:1}.costliest", run: async (t) => parse(await t.mcp("session_tree", { sessionId: "run2-root", limit: 1 }))?.costliest?.sessionId === id.costly },
      ],
      cli: [{ path: 'sessions --where "parent:run2-root sort:-cost" --limit 1 --fields id,title,stats.usage.costUsd', run: async (t) => parse(await t.cli(["sessions", "--where", "parent:run2-root sort:-cost", "--limit", "1", "--fields", "id,title,stats.usage.costUsd", "--json"]))?.sessions?.[0]?.id === id.costly }],
    },
    {
      q: "Which subagent looped, and why?",
      mcp: [
        {
          path: "session_tree {run2-root,limit:1}.worst + session_get {worst,limit:10,tail}",
          run: async (t) => {
            const worst = parse(await t.mcp("session_tree", { sessionId: "run2-root", limit: 1 }))?.worst?.sessionId;
            if (worst !== id.loop) return `worst is ${worst}, not the looping ${id.loop}`;
            return has(await t.mcp("session_get", { sessionId: worst, limit: 10, tail: true }), "vitest");
          },
        },
        {
          path: 'sessions_list {where:"parent:run2-root flag:looping",limit:1} + session_get {it,limit:10,tail}',
          run: async (t) => {
            const sid = parse(await t.mcp("sessions_list", { where: "parent:run2-root flag:looping", limit: 1 }))?.sessions?.[0]?.id;
            if (sid !== id.loop) return false;
            return has(await t.mcp("session_get", { sessionId: sid, limit: 10, tail: true }), "vitest");
          },
        },
        {
          path: 'sessions_list {where:"parent:run2-root flag:looping",limit:1} + session_get {it,view:steer}',
          run: async (t) => {
            const sid = parse(await t.mcp("sessions_list", { where: "parent:run2-root flag:looping", limit: 1 }))?.sessions?.[0]?.id;
            if (sid !== id.loop) return false;
            return has(await t.mcp("session_get", { sessionId: sid, view: "steer" }), "vitest");
          },
        },
      ],
      cli: [
        {
          path: 'sessions --where "parent:run2-root flag:looping" --fields id,title,flags + steer <it>',
          run: async (t) => {
            const sid = parse(await t.cli(["sessions", "--where", "parent:run2-root flag:looping", "--fields", "id,title,flags", "--json"]))?.sessions?.[0]?.id;
            if (sid !== id.loop) return false;
            return has(await t.cli(["steer", sid, "--json"]), "vitest");
          },
        },
      ],
    },
    {
      q: "Why did the prompt cache miss?",
      mcp: [{ path: "usage {since:2d}", run: async (t) => (parse(await t.mcp("usage", { since: "2d" }))?.total?.cacheBreaks ?? 0) > 0 }],
      cli: [{ path: "cache --json", run: async (t) => (parse(await t.cli(["cache", "--json"]))?.causes?.length ?? 0) > 0 }],
    },
    {
      q: "Is this run worse than the last?",
      mcp: [
        {
          path: "session_tree {limit:1} x 2 (run2-root, run1-root)",
          run: async (t) => {
            const a = parse(await t.mcp("session_tree", { sessionId: "run2-root", limit: 1 }));
            const b = parse(await t.mcp("session_tree", { sessionId: "run1-root", limit: 1 }));
            return (a?.totals?.flags?.length ?? 0) > (b?.totals?.flags?.length ?? 0);
          },
        },
      ],
      cli: [
        {
          path: "tree <root> --json --limit 1 x 2",
          run: async (t) => {
            const a = parse(await t.cli(["tree", "run2-root", "--json", "--limit", "1"]));
            const b = parse(await t.cli(["tree", "run1-root", "--json", "--limit", "1"]));
            return (a?.totals?.flags?.length ?? 0) > (b?.totals?.flags?.length ?? 0);
          },
        },
      ],
    },
    {
      q: "What should I change in AGENTS.md?",
      mcp: [{ path: "improve", run: async (t) => (parse(await t.mcp("improve", {}))?.issues?.length ?? 0) > 0 }],
      cli: [{ path: "improve --json", run: async (t) => (parse(await t.cli(["improve", "--json"]))?.issues?.length ?? 0) > 0 }],
    },
    {
      q: "Which subagents said done without running checks?",
      mcp: [
        {
          path: 'sessions_list {where:"is:child (flag:no-verification OR flag:premature-completion)"}',
          run: async (t) => {
            const rows = parse(await t.mcp("sessions_list", { where: "is:child (flag:no-verification OR flag:premature-completion)" }))?.sessions;
            return flagsOf(rows, id.noCheck).includes("no-verification") && flagsOf(rows, id.premature).includes("premature-completion");
          },
        },
      ],
      cli: [
        {
          path: 'sessions --where "is:child (flag:no-verification OR flag:premature-completion)" --fields id,title,flags',
          run: async (t) => {
            const rows = parse(await t.cli(["sessions", "--where", "is:child (flag:no-verification OR flag:premature-completion)", "--fields", "id,title,flags", "--json"]))?.sessions;
            return flagsOf(rows, id.noCheck).includes("no-verification") && flagsOf(rows, id.premature).includes("premature-completion");
          },
        },
      ],
    },
    {
      q: "Summarize this multi-agent run",
      mcp: [
        {
          path: "session_tree {run2-root}, every page",
          run: async (t) => {
            let cursor;
            let nodes = 0;
            let totals;
            do {
              const page = parse(await t.mcp("session_tree", { sessionId: "run2-root", cursor }));
              totals = page?.totals;
              const count = (ns) => (ns ?? []).reduce((a, x) => a + 1 + count(x.children), 0);
              nodes += count(page?.tree);
              cursor = page?.nextCursor;
            } while (cursor);
            return totals?.sessions === n + 1 && nodes === n + 1;
          },
        },
      ],
      cli: [{ path: "tree run2-root (text)", run: async (t) => has(await t.cli(["tree", "run2-root"]), id.loop) }],
    },
    {
      q: "What needs me right now?",
      mcp: [{ path: "work", run: async (t) => has(await t.mcp("work", {}), "run2-root") }],
      cli: [{ path: "work --json", run: async (t) => has(await t.cli(["work", "--json"]), "run2-root") }],
    },
    {
      q: "Should I stop or steer this subagent?",
      mcp: [
        { path: "session_get {loop,limit:10,tail} (the agent infers)", run: async (t) => has(await t.mcp("session_get", { sessionId: id.loop, limit: 10, tail: true }), "vitest") },
        { path: "session_get {loop,view:steer}", run: async (t) => ["nudge", "intervene"].includes(parse(await t.mcp("session_get", { sessionId: id.loop, view: "steer" }))?.status) },
      ],
      cli: [{ path: "steer <loop> --json", run: async (t) => ["nudge", "intervene"].includes(parse(await t.cli(["steer", id.loop, "--json"]))?.status) }],
    },
  ];
}

/**
 * A function that puts fixed paths in place of the temp folder's, so answer bytes do not depend on
 * where the temp folder is or on the platform's separators: the repo becomes /work/demo, the home
 * /home/user and the rest of the temp folder /tmp/headless. It matches each path as written, as
 * JSON escapes it once and twice, and with forward slashes; on Windows, in any case and with the
 * separators after it turned into forward slashes.
 */
export function scrubPaths({ root, home, repo }, platform = process.platform) {
  const win = platform === "win32";
  const esc = (s) => JSON.stringify(s).slice(1, -1);
  const forms = (p) => [...new Set([esc(esc(p)), esc(p), p, p.replaceAll("\\", "/")])];
  const swaps = [
    [repo, "/work/demo"],
    [home, "/home/user"],
    [root, "/tmp/headless"],
  ].flatMap(([p, to]) => forms(p).map((f) => [new RegExp(f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), win ? "gi" : "g"), to]));
  const head = "(/work/demo|/home/user|/tmp/headless)";
  // In JSON a separator is escaped once or twice; in plain text it is one backslash.
  const jsonTail = new RegExp(`${head}((?:(?:\\\\\\\\){1,2}[^"\\\\\\s]+)+)`, "g");
  const textTail = new RegExp(`${head}((?:\\\\[^"\\\\\\s]+)+)`, "g");
  return (text) => {
    let out = swaps.reduce((s, [re, to]) => s.replace(re, () => to), text);
    if (!win) return out;
    let json = true;
    try {
      JSON.parse(out);
    } catch {
      json = false;
    }
    out = out.replace(json ? jsonTail : textTail, (_, h, tail) => h + tail.replace(/\\+/g, "/"));
    return out;
  };
}

/** Runs one path, counting its calls and the bytes each answer puts in front of the model. */
async function measurePath(p, call) {
  const r = { path: p.path, status: "ok", calls: 0, bytes: 0 };
  const t = {
    mcp: async (name, args) => {
      r.calls++;
      const { msg } = await call.mcp(name, args);
      if (msg.error) throw new Broken(`${name}: ${msg.error.message}`);
      const text = call.scrub((msg.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join(""));
      r.bytes += utf8(text);
      if (msg.result?.isError) throw new Broken(`${name}: ${text.slice(0, 200)}`);
      if (call.dump) appendFileSync(call.dump, `=== MCP ${name} ${JSON.stringify(args)}\n${text}\n`);
      return text;
    },
    cli: async (args) => {
      r.calls++;
      const out = call.cli(args);
      out.stdout = call.scrub(out.stdout);
      r.bytes += utf8(out.stdout);
      if (out.code !== 0) throw new Broken(`${args[0]}: exit ${out.code}: ${(out.stderr.trim().split("\n")[0] ?? "").slice(0, 200)}`);
      if (call.dump) appendFileSync(call.dump, `=== CLI ${args.join(" ")}\n${out.stdout}\n`);
      return out.stdout;
    },
  };
  try {
    const ok = await p.run(t);
    if (ok !== true) {
      r.status = "wrong";
      if (typeof ok === "string") r.error = ok;
    }
  } catch (e) {
    if (!(e instanceof Broken)) throw e;
    r.status = "broken";
    r.error = e.message;
  }
  r.tokens = tok(r.bytes);
  return r;
}

/** The cheapest path that answers, else the first path as it failed. */
const cheapest = (rs) => rs.filter((r) => r.status === "ok").sort((a, b) => a.bytes - b.bytes)[0] ?? rs[0];

export async function measure({ n = 50, cli, keep = false, dump } = {}) {
  if (!Number.isInteger(n) || n < 5) throw new Error("--n must be an integer of at least 5");
  const root = tempDir("csh-headless-");
  const home = join(root, "home");
  const repo = join(root, "repos", "api");
  const env = isolatedEnv(root, { CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"), TZ: "UTC", NO_COLOR: "1" });
  mkdirSync(join(repo, ".git"), { recursive: true });
  const scrub = scrubPaths({ root, home, repo });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  // The seed runs in this process: any home lookup in the store code lands in the temp home too.
  for (const k of ["HOME", "USERPROFILE", "CODING_SH_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) process.env[k] = env[k];
  try {
    await seed(env, repo, n, Date.now());
    const cliArgv = cli ? [cli] : ["--no-warnings", SRC_CLI];
    const mcpArgv = cli ? [cli, "mcp"] : ["--no-warnings", SRC_MCP];
    const qs = questions(n);
    const mcp = new McpClient(mcpArgv, env, repo);
    let start;
    const mcpResults = [];
    try {
      start = await startup(mcp);
      const call = { dump, scrub, mcp: (name, args) => mcp.request("tools/call", { name, arguments: args }) };
      for (const q of qs) {
        const rs = [];
        for (const p of q.mcp) rs.push(await measurePath(p, call));
        mcpResults.push(rs);
      }
    } finally {
      await mcp.close();
    }
    // The read-only triage profile (`coding.sh mcp --tools triage`): what a fleet agent's context pays.
    const triage = new McpClient(cli ? [cli, "mcp", "--tools", "triage"] : ["--no-warnings", SRC_CLI, "mcp", "--tools", "triage"], env, repo);
    try {
      start.triage = await startup(triage);
    } finally {
      await triage.close();
    }
    const call = { dump, scrub, cli: (args) => sh(process.execPath, [...cliArgv, ...args], { cwd: repo, env, timeout: 300_000 }) };
    const cliResults = [];
    for (const q of qs) {
      const rs = [];
      for (const p of q.cli) rs.push(await measurePath(p, call));
      cliResults.push(rs);
    }
    const rows = qs.map((q, i) => ({ id: i + 1, question: q.q, mcp: { ...cheapest(mcpResults[i]), candidates: mcpResults[i] }, cli: { ...cheapest(cliResults[i]), candidates: cliResults[i] } }));
    const med = (side) => {
      const b = rows.map((r) => r[side]).filter((r) => r.status === "ok").map((r) => r.bytes);
      return b.length ? { bytes: median(b), tokens: tok(median(b)), questions: b.length } : { bytes: null, tokens: null, questions: 0 };
    };
    const out = { n, sessions: 2 * (n + 1), surface: cli ? `build ${cli}` : "source", startup: start, questions: rows, medians: { mcp: med("mcp"), cli: med("cli") } };
    if (keep) out.home = root;
    return out;
  } finally {
    if (!keep) rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- output

const fmt = (x) => (x === null || x === undefined ? "-" : x.toLocaleString("en-US"));

export function table(r) {
  const s = r.startup;
  const tl = s.toolsList;
  const out = [];
  out.push(`coding.sh headless answer cost: ${r.n} subagents per run, ${r.sessions} sessions, ${r.surface}. Tokens are bytes/4.`, "");
  out.push("Startup (every agent context)", "");
  out.push("| Item | Bytes | ~Tokens |", "|---|---:|---:|");
  out.push(`| tools/list (${tl.tools} tools), wire | ${fmt(tl.bytes)} | ${fmt(tok(tl.bytes))} |`);
  out.push(`| tools JSON (toolevals surface) | ${fmt(tl.surfaceBytes)} | ${fmt(tok(tl.surfaceBytes))} |`);
  out.push(`| of which outputSchema | ${fmt(tl.outputSchemaBytes)} | ${fmt(tok(tl.outputSchemaBytes))} |`);
  out.push(`| name + description + inputSchema only | ${fmt(tl.coreBytes)} | ${fmt(tok(tl.coreBytes))} |`);
  out.push(`| initialize, wire (instructions ${fmt(s.initialize.instructionsBytes)} B) | ${fmt(s.initialize.bytes)} | ${fmt(tok(s.initialize.bytes))} |`);
  out.push(`| resources/list, wire | ${fmt(s.resourcesListBytes)} | ${fmt(tok(s.resourcesListBytes ?? 0))} |`);
  out.push(`| prompts/list, wire | ${fmt(s.promptsListBytes)} | ${fmt(tok(s.promptsListBytes ?? 0))} |`);
  if (s.triage) {
    const t = s.triage;
    out.push(`| \`--tools triage\`: tools/list (${t.toolsList.tools} tools), wire | ${fmt(t.toolsList.bytes)} | ${fmt(tok(t.toolsList.bytes))} |`);
    out.push(`| \`--tools triage\`: initialize, wire (instructions ${fmt(t.initialize.instructionsBytes)} B) | ${fmt(t.initialize.bytes)} | ${fmt(tok(t.initialize.bytes))} |`);
  }
  out.push("", `Per tool (bytes, outputSchema in brackets): ${tl.perTool.map((t) => `${t.name} ${fmt(t.bytes)} [${fmt(t.outputSchemaBytes)}]`).join(", ")}`, "");
  out.push("Questions: the cheapest path that answers (model-visible bytes)", "");
  out.push("| # | Question | MCP path | calls | bytes | ~tok | CLI path | calls | bytes | ~tok |", "|---|---|---|---:|---:|---:|---|---:|---:|---:|");
  const cell = (c) => (c.status === "ok" ? [`\`${c.path}\``, c.calls, fmt(c.bytes), fmt(c.tokens)] : [`**${c.status}**: \`${c.path}\``, c.calls, fmt(c.bytes), "-"]);
  for (const q of r.questions) out.push(`| ${q.id} | ${q.question} | ${cell(q.mcp).join(" | ")} | ${cell(q.cli).join(" | ")} |`);
  out.push("", `Medians: MCP ${fmt(r.medians.mcp.bytes)} B (~${fmt(r.medians.mcp.tokens)} tok, ${r.medians.mcp.questions} questions answered), CLI ${fmt(r.medians.cli.bytes)} B (~${fmt(r.medians.cli.tokens)} tok, ${r.medians.cli.questions} answered).`);
  const others = [];
  for (const q of r.questions) {
    for (const side of ["mcp", "cli"]) {
      for (const c of q[side].candidates) {
        if (c.path === q[side].path) continue;
        others.push(`- Q${q.id} ${side.toUpperCase()} \`${c.path}\`: ${c.status}, ${c.calls} calls, ${fmt(c.bytes)} B${c.error ? ` (${c.error})` : ""}`);
      }
      if (q[side].status !== "ok") others.push(`- Q${q.id} ${side.toUpperCase()} \`${q[side].path}\`: ${q[side].status}${q[side].error ? ` (${q[side].error})` : ""}`);
    }
  }
  if (others.length) out.push("", "Other paths, and paths that did not answer:", "", ...others);
  if (r.home) out.push("", `Kept: ${r.home}`);
  return out.join("\n") + "\n";
}

if (isMain(import.meta.url)) {
  const flags = parseArgs(process.argv.slice(2), { booleans: ["json", "keep"] });
  const r = await measure({ n: flags.n === undefined ? 50 : Number(flags.n), cli: typeof flags.cli === "string" ? flags.cli : undefined, keep: flags.keep === true, dump: typeof flags.dump === "string" ? flags.dump : undefined });
  process.stdout.write(flags.json ? JSON.stringify(r, null, 2) + "\n" : table(r));
  process.exitCode = r.questions.every((q) => q.mcp.status === "ok" && q.cli.status === "ok") ? 0 : 1;
}
