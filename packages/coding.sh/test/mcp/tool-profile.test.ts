// `coding.sh mcp --tools triage`: the server lists only the read-only triage tools, a call to any
// other tool fails with an error that names the profile, and without the flag nothing changes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { createCodingShMcp, TOOL_PROFILES, type CodingShMcp } from "../../src/mcp/server.ts";
import { buildTools } from "../../src/mcp/tools.ts";
import { CLI } from "../_cli.ts";
import { RawClient, cleanup, makeWorld, seed, type World } from "./helpers.ts";

const TRIAGE: string[] = [...TOOL_PROFILES.triage].sort();
const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } };

let w: World;
const open: CodingShMcp[] = [];
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

function server(tools?: "all" | "triage"): CodingShMcp {
  const m = createCodingShMcp({ env: w.env, cwd: w.repo, log: () => {}, tools });
  open.push(m);
  return m;
}

async function rpc(m: CodingShMcp, method: string, params: Record<string, unknown> = {}) {
  const r = await m.server.handle({ jsonrpc: "2.0", id: 1, method, params });
  return r!;
}

async function list(m: CodingShMcp): Promise<{ names: string[]; bytes: number; instructions: string }> {
  const init = await rpc(m, "initialize", INIT);
  const r = await rpc(m, "tools/list");
  const tools = (r.result as { tools: { name: string }[] }).tools;
  return { names: tools.map((t) => t.name).sort(), bytes: Buffer.byteLength(JSON.stringify(r.result)), instructions: String((init.result as { instructions: string }).instructions) };
}

before(async () => {
  w = makeWorld();
  // In-process MCP reads resolve agent homes through process.env: point them at the world.
  Object.assign(process.env, { HOME: w.env.HOME, USERPROFILE: w.env.HOME });
  await seed(w);
});

after(async () => {
  for (const m of open) await m.close();
  Object.assign(process.env, saved);
  cleanup();
});

describe("tool profiles", () => {
  it("every tool of the triage profile exists and is read-only", () => {
    const all = new Map(buildTools().map((t) => [t.name, t]));
    for (const name of TRIAGE) {
      assert.ok(all.has(name), `${name} is a tool`);
      assert.equal(all.get(name)!.annotations?.readOnlyHint, true, `${name} is read-only`);
    }
  });

  it("without --tools the server lists every tool and its full instructions", async () => {
    const all = buildTools().map((t) => t.name).sort();
    assert.deepEqual((await list(server())).names, all);
    assert.deepEqual((await list(server("all"))).names, all);
    assert.match((await list(server())).instructions, /session_current/);
  });

  it("--tools triage lists only the triage tools, in under half the bytes", async () => {
    const full = await list(server());
    const triage = await list(server("triage"));
    assert.deepEqual(triage.names, TRIAGE);
    assert.ok(triage.bytes < full.bytes / 2, `triage ${triage.bytes} B, all ${full.bytes} B`);
    // Past the first sentence (what coding.sh records: latency, subagents), the instructions name no tool the profile leaves out.
    const guide = triage.instructions.slice(triage.instructions.indexOf(". ") + 2);
    for (const name of full.names.filter((n) => !TRIAGE.includes(n))) assert.doesNotMatch(guide,new RegExp(`\\b${name}\\b`), name);
  });

  it("a tool outside the profile fails with an error that names the profile; an unknown tool still reads as unknown", async () => {
    const m = server("triage");
    await rpc(m, "initialize", INIT);
    const out = await rpc(m, "tools/call", { name: "harness_audit", arguments: {} });
    assert.equal(out.result, undefined);
    assert.equal(out.error!.code, -32602);
    assert.match(out.error!.message, /^harness_audit is not served: this server runs coding\.sh mcp --tools triage, which serves work, status, .*\. Without --tools it serves every tool\.$/);
    const unknown = await rpc(m, "tools/call", { name: "no_such_tool", arguments: {} });
    assert.match(unknown.error!.message, /^Unknown tool: no_such_tool\./);
    const served = await rpc(m, "tools/call", { name: "failures", arguments: { since: "30d" } });
    assert.notEqual((served.result as { isError?: boolean }).isError, true, JSON.stringify(served.result));
  });

  it("--tools triage offers no prompt or skill that names a tool it leaves out", async () => {
    const left = buildTools().map((t) => t.name).filter((n) => !TRIAGE.includes(n));
    const leaves = new RegExp(`\\b(${left.join("|")})\\b`);
    const offered = async (m: CodingShMcp) => {
      await rpc(m, "initialize", INIT);
      const texts: string[] = [];
      for (const p of ((await rpc(m, "prompts/list")).result as { prompts: { name: string; arguments?: { name: string }[] }[] }).prompts) {
        const args = Object.fromEntries((p.arguments ?? []).map((a) => [a.name, "x"]));
        texts.push(JSON.stringify((await rpc(m, "prompts/get", { name: p.name, arguments: args })).result));
      }
      const skills = (await rpc(m, "skills/list")).result as { skills: { uri: string; resources: { uri: string }[] }[] } | undefined;
      for (const s of skills?.skills ?? []) {
        for (const uri of new Set([s.uri, ...s.resources.map((f) => f.uri)])) texts.push(JSON.stringify((await rpc(m, "resources/read", { uri })).result));
      }
      return texts;
    };
    // The full server offers some, each naming a tool triage leaves out; triage offers none of those.
    const full = await offered(server());
    assert.ok(full.length > 0 && full.some((t) => leaves.test(t)));
    const triage = await offered(server("triage"));
    for (const t of triage) assert.doesNotMatch(t, leaves);
    const caps = (await rpc(server("triage"), "initialize", INIT)).result as { capabilities: Record<string, unknown> };
    assert.equal(caps.capabilities.prompts, undefined);
    assert.equal(caps.capabilities.extensions, undefined);
  });

  it("an unknown profile is refused", () => {
    assert.throws(() => createCodingShMcp({ env: w.env, cwd: w.repo, tools: "everything" as never }), /Unknown tool profile: everything/);
  });
});

describe("coding.sh mcp --tools", () => {
  it("serves the triage profile over stdio", async () => {
    const c = new RawClient(w.env, w.repo, ["--no-warnings", CLI, "mcp", "--tools", "triage"]);
    try {
      await c.initialize("2025-06-18");
      const r = await c.request("tools/list");
      assert.deepEqual((r.result!.tools as { name: string }[]).map((t) => t.name).sort(), TRIAGE);
    } finally {
      await c.close();
    }
  });

  it("mcp config --tools triage prints a register command that carries the flag; without it, none", () => {
    const run = (...args: string[]) => {
      const r = spawnSync(process.execPath, ["--no-warnings", CLI, "mcp", "config", "--json", ...args], { env: w.env, cwd: w.repo, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout) as { server: { name: string; args: string[] }; commands: { claudeCode: string } };
    };
    const triage = run("--tools", "triage");
    assert.deepEqual(triage.server.args.slice(-2), ["--tools", "triage"]);
    // Its own name: init has already registered coding-sh, and a second add under that name is refused.
    assert.match(triage.commands.claudeCode, /^claude mcp add -s user coding-sh-triage -- .* --tools triage$/);
    const all = run();
    assert.ok(!all.server.args.includes("--tools"));
    assert.match(all.commands.claudeCode, /^claude mcp add -s user coding-sh -- /);
  });

  it("an unknown --tools value is a usage error", () => {
    const r = spawnSync(process.execPath, ["--no-warnings", CLI, "mcp", "config", "--tools", "everything"], { env: w.env, cwd: w.repo, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--tools must be one of all, triage/);
  });
});
