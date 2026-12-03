#!/usr/bin/env node
// What the coding.sh MCP server adds to a real client's model request. Installs the pinned Claude
// Code CLI from npm under a throwaway HOME, points it at the local stub model and plays one
// `claude -p` turn three times: with no MCP server, with the coding.sh MCP server (from source, on
// an empty store in the temp folder), and with that server and ENABLE_TOOL_SEARCH=true. For the
// first main-loop request of each it prints the body size, how many tools it carries, how many of
// them are coding.sh tools and how many of those are deferred (`defer_loading`) behind tool search.
// The stub answers every request with "ok", so each run is one model call plus Claude Code's side
// calls. Body bytes are the request JSON as the stub parsed it, serialized again.
//
//   node scripts/e2e/claude-mcp-cost.mjs [--tmp <dir>] [--json] [--keep]
//
// --keep leaves the temp folder, with each run's first main-loop request in request-<run>.json.
//
// Claude Code reads CLAUDE.md files, rules, skills and agents from every folder above the project,
// so the script refuses to run below a CLAUDE.md, CLAUDE.local.md, .claude or .git. Windows keeps
// the temp folder under your home, next to ~/.claude: pass --tmp with a folder outside it.
//
// Needs network for npm. Never touches the real HOME, never calls a real model. Exit 0 when every
// run made a main-loop request and the coding.sh server connected in the runs that configure it.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { execFileSync, spawn } from "../../packages/coding.sh/src/core/spawn.ts";
import { startStub, toolNames } from "./stub-model.mjs";
import { tempBase } from "./temp-base.ts";

const PKG = "@anthropic-ai/claude-code@2.1.319";
const isWin = process.platform === "win32";
const MODEL = "claude-sonnet-4-5";
const SERVER = "coding-sh";
const PREFIX = `mcp__${SERVER}__`;
const MCP_MAIN = resolve(import.meta.dirname, "../../packages/coding.sh/src/mcp/main.ts");

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? resolve(args[args.indexOf(name) + 1]) : undefined);
const keep = args.includes("--keep");
const asJson = args.includes("--json");

const base = tempBase(realpathSync(flag("--tmp") ?? tmpdir()), "pass --tmp <dir> with a folder that has none of them above it");
const root = realpathSync(mkdtempSync(join(base, "csh-cc-mcp-cost-")));
const prefix = join(root, "npm-global");
const binDir = isWin ? prefix : join(prefix, "bin");

/** The first main-loop request of the current run: the one that offers Read. */
let first;
function decide(body) {
  if (!first && Array.isArray(body.messages) && toolNames(body).includes("Read")) first = body;
  return { text: "ok" };
}
const stub = await startStub({ decide });

function baseEnv(home) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(XDG_|CLAUDE|ANTHROPIC|OPENAI|CODEX|CODING_SH|ENABLE_TOOL_SEARCH|MCP_|npm_config_|NPM_CONFIG_)/i.test(k)) env[k] = v;
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    [pathKey]: [binDir, env[pathKey]].filter(Boolean).join(delimiter),
    npm_config_prefix: prefix,
    npm_config_fund: "false",
    npm_config_audit: "false",
    npm_config_update_notifier: "false",
    ANTHROPIC_BASE_URL: stub.url,
    ANTHROPIC_API_KEY: "sk-stub",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
  });
  if (process.getuid?.() === 0) env.IS_SANDBOX = "1";
  if (isWin) {
    env.APPDATA = join(home, "AppData", "Roaming");
    env.LOCALAPPDATA = join(home, "AppData", "Local");
    mkdirSync(env.APPDATA, { recursive: true });
    mkdirSync(env.LOCALAPPDATA, { recursive: true });
  }
  if (process.env.npm_config_cache) env.npm_config_cache = process.env.npm_config_cache;
  return env;
}

const bytes = (x) => Buffer.byteLength(JSON.stringify(x));

/** One `claude -p` turn in a fresh home; returns what its first main-loop request carried. */
async function run(name, slot, { mcp = false, extraEnv = {} } = {}) {
  // Folder names of one length, so the paths in the prompt add the same bytes to every run.
  const home = join(root, `home-${slot}`);
  const project = join(root, `demo-${slot}`);
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const env = { ...baseEnv(home), ...extraEnv };
  const argv = ["-p", "Say ok.", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--model", MODEL];
  if (mcp) {
    const config = join(root, `mcp-${name}.json`);
    const server = { command: process.execPath, args: ["--no-warnings", MCP_MAIN], env: { CODING_SH_HOME: join(home, ".coding.sh") } };
    writeFileSync(config, JSON.stringify({ mcpServers: { [SERVER]: server } }));
    argv.push("--mcp-config", config, "--strict-mcp-config");
  }
  first = undefined;
  const before = stub.requests.length;
  const stdout = await new Promise((done, fail) => {
    // Async: the stub answers from this process, so a sync spawn would deadlock it.
    const child = spawn("claude", argv, { env, cwd: project, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 180_000);
    child.on("error", fail);
    child.on("exit", (c) => (clearTimeout(timer), c === 0 ? done(out) : fail(new Error(`claude (${name}) exited ${c}`))));
  });
  const init = stdout
    .split("\n")
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return undefined;
      }
    })
    .find((m) => m?.type === "system" && m.subtype === "init");
  const status = init?.mcp_servers?.find((s) => s.name === SERVER)?.status ?? (mcp ? "missing" : null);
  if (!first) return { name, ok: false, error: "no main-loop request reached the stub", requests: stub.requests.length - before, mcpStatus: status };
  if (keep) writeFileSync(join(root, `request-${name}.json`), JSON.stringify(first, null, 2));
  const ours = (first.tools ?? []).filter((t) => String(t.name).startsWith(PREFIX));
  const deferred = ours.filter((t) => t.defer_loading === true);
  // A deferred tool can still be named in the prompt (a list of tools to search for).
  const mentions = (JSON.stringify([first.system ?? "", first.messages]).match(new RegExp(PREFIX, "g")) ?? []).length;
  return {
    name,
    ok: !mcp || status === "connected",
    requests: stub.requests.length - before,
    mcpStatus: status,
    bodyBytes: bytes(first),
    tools: (first.tools ?? []).length,
    toolsBytes: bytes(first.tools ?? []),
    codingShTools: ours.length,
    codingShToolsBytes: ours.length ? bytes(ours) : 0,
    codingShDeferred: deferred.length,
    codingShNamesInPrompt: mentions,
    toolSearch: toolNames(first).filter((n) => /tool.?search/i.test(n)),
  };
}

let results;
try {
  const env = baseEnv(join(root, "home-install"));
  mkdirSync(join(root, "home-install"), { recursive: true });
  // npm 12 runs no install script it is not told to; Claude Code's fetches its native binary.
  execFileSync("npm", ["install", "-g", "--no-fund", "--no-audit", "--allow-scripts=@anthropic-ai/claude-code", PKG], { env, cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  const version = execFileSync("claude", ["--version"], { env, cwd: root }).trim();
  results = {
    claude: version,
    model: MODEL,
    runs: [await run("none", 0), await run("mcp", 1, { mcp: true }), await run("mcp-tool-search", 2, { mcp: true, extraEnv: { ENABLE_TOOL_SEARCH: "true" } })],
  };
  const none = results.runs[0];
  for (const r of results.runs) if (r.bodyBytes !== undefined && none.bodyBytes !== undefined) r.addedBytes = r.bodyBytes - none.bodyBytes;
} finally {
  await stub.close();
  if (!keep) rmSync(root, { recursive: true, force: true });
}

const n = (x) => (x === undefined || x === null ? "-" : typeof x === "number" ? x.toLocaleString("en-US") : String(x));
if (keep) results.home = root;
if (asJson) console.log(JSON.stringify(results, null, 2));
else {
  console.log(`${results.claude} (${results.model}) against the stub model: the first main-loop request. Tokens are bytes/4.\n`);
  console.log("| Run | MCP server | body bytes | ~tok | added vs none | tools | coding.sh tools | deferred | coding.sh tools bytes | coding.sh names in prompt |");
  console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of results.runs) {
    const tok = r.bodyBytes === undefined ? undefined : Math.round(r.bodyBytes / 4);
    console.log(`| ${r.name} | ${n(r.mcpStatus)} | ${n(r.bodyBytes)} | ${n(tok)} | ${n(r.addedBytes)} | ${n(r.tools)} | ${n(r.codingShTools)} | ${n(r.codingShDeferred)} | ${n(r.codingShToolsBytes)} | ${n(r.codingShNamesInPrompt)} |`);
  }
  for (const r of results.runs) if (r.error) console.log(`\n${r.name}: ${r.error}`);
  if (keep) console.log(`\nKept ${root}`);
}
process.exitCode = results.runs.every((r) => r.ok) ? 0 : 1;
