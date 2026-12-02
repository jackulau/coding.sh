#!/usr/bin/env node
// A real Claude Code transcript where the API fails and Claude Code retries, the records the
// adapter reads for `api-stall` on an outage rather than a rate limit:
//   - the first main-loop call answers 500 (api_error) twice, then the model runs a Bash `ls`;
//   - the call after the tool result loses its connection twice (the stub closes the socket with
//     no answer), then the model answers.
// Claude Code writes a `system/api_error` record for each failed attempt it retries, with
// retryInMs, retryAttempt and maxRetries. Pinned Claude Code from npm under a throwaway HOME,
// against the local stub model. The transcript is copied out with temp paths scrubbed to
// /work/demo and /home/user, like the other adapter fixtures; request snapshots are dropped.
//
//   node scripts/e2e/claude-outage-capture.mjs --out <dir> [--tmp <dir>] [--keep]
//
// Claude Code reads CLAUDE.md files, rules, skills and agents from every folder above the project,
// so the script refuses to run when a folder above its temp folder holds a CLAUDE.md,
// CLAUDE.local.md, .claude or .git. Windows keeps the temp folder under your home, next to
// ~/.claude: pass --tmp with a folder outside it. The script also writes no transcript that names
// your home.
//
// Needs network for npm. Never touches the real HOME. Exit 0 when a transcript with both kinds of
// retried error was written.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { execFileSync, spawn } from "../../packages/coding.sh/src/core/spawn.ts";
import { startStub, toolNames } from "./stub-model.mjs";
import { tempBase } from "./temp-base.ts";

const PKG = "@anthropic-ai/claude-code@2.1.319";
const isWin = process.platform === "win32";
const MODEL = "claude-sonnet-4-5";
const debug = (line) => process.env.CAPTURE_DEBUG && console.error(line);

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? resolve(args[args.indexOf(name) + 1]) : undefined);
const outDir = flag("--out");
const keep = args.includes("--keep");
if (!outDir) throw new Error("--out <dir> is required");

// Real path: Claude Code records the resolved cwd (/private/var/… on macOS), which the scrub must match.
const base = tempBase(realpathSync(flag("--tmp") ?? tmpdir()), "pass --tmp <dir> with a folder that has none of them above it");
const root = realpathSync(mkdtempSync(join(base, "csh-cc-outage-")));
const home = join(root, "home");
const prefix = join(root, "npm-global");
// npm -g puts command shims in <prefix>/bin on POSIX and in <prefix> itself on Windows.
const binDir = isWin ? prefix : join(prefix, "bin");
const project = join(root, "demo");
mkdirSync(project, { recursive: true });
writeFileSync(join(project, "CLAUDE.md"), "Keep changes small.\n");

const serverError = { status: 500, headers: { "request-id": "req_stub_500" }, body: { type: "error", error: { type: "api_error", message: "Internal server error" } } };
// Main-loop calls in order, each served once; Claude Code's side calls get "ok".
const SCRIPT = [
  { error: serverError },
  { error: serverError },
  { tool: { name: "Bash", args: { command: "ls", description: "List files" } } },
  { drop: true },
  { drop: true },
  { text: "One file: CLAUDE.md." },
];
let step = 0;
const served = [];

function decide(body) {
  if (!Array.isArray(body.messages) || !toolNames(body).includes("Bash")) return { text: "ok" };
  const s = SCRIPT[Math.min(step++, SCRIPT.length - 1)];
  served.push(s.error ? String(s.error.status) : s.drop ? "drop" : s.tool ? "tool" : "text");
  debug(`stub: ${served.at(-1)}`);
  return s;
}

const stub = await startStub({ decide });
const env = {};
for (const [k, v] of Object.entries(process.env)) if (!/^(XDG_|CLAUDE|ANTHROPIC|OPENAI|CODEX|CODING_SH|npm_config_|NPM_CONFIG_)/i.test(k)) env[k] = v;
// Windows spells it Path; a second PATH key would leave which one wins to chance.
const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
Object.assign(env, {
  HOME: home,
  // Node (and so Claude Code) takes the home directory from USERPROFILE on Windows.
  USERPROFILE: home,
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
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

try {
  // npm 12 runs no install script it is not told to; Claude Code's fetches its native binary. npm 11 and older accept the flag too.
  execFileSync("npm", ["install", "-g", "--no-fund", "--no-audit", "--allow-scripts=@anthropic-ai/claude-code", PKG], { env, cwd: root, stdio: "inherit" });
  console.error(`claude ${execFileSync("claude", ["--version"], { env, cwd: project }).trim()}`);
  // Async: the stub answers from this process, so a sync spawn would deadlock it.
  await new Promise((done, fail) => {
    const argv = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--model", MODEL, "What files are here?"];
    const child = spawn("claude", argv, { env, cwd: project, stdio: ["ignore", "ignore", "inherit"] });
    const timer = setTimeout(() => child.kill(), 300_000);
    child.on("error", fail);
    child.on("exit", () => (clearTimeout(timer), done()));
  });
  console.error(`main-loop calls: ${served.join(" ")}`);
  const projects = join(home, ".claude", "projects");
  mkdirSync(outDir, { recursive: true });
  const dropped = (line) => /^\{"type":"api-request/.test(line) || line.includes('"type":"prompt_snapshot"');
  // Each temp path as written, as JSON escapes it once and twice and with forward slashes; then on
  // Windows the separators left inside a scrubbed path become forward slashes.
  const esc = (s) => JSON.stringify(s).slice(1, -1);
  const forms = (path) => [...new Set([esc(esc(path)), esc(path), path, path.replaceAll("\\", "/")])];
  const swaps = [
    ...forms(project).map((f) => [f, "/work/demo"]),
    [project.replace(/[^A-Za-z0-9]/g, "-"), "-work-demo"],
    ...forms(home).map((f) => [f, "/home/user"]),
    ...forms(root).map((f) => [f, "/tmp/capture"]),
  ];
  const posixTail = (s) => s.replace(/(\/work\/demo|\/home\/user|\/tmp\/capture)((?:(?:\\\\){1,2}[^"\\\s]+)+)/g, (_, head, tail) => head + tail.replace(/(?:\\\\){1,2}/g, "/"));
  const scrub = (s) => {
    const kept = s
      .split("\n")
      .filter((l) => !dropped(l))
      .join("\n");
    const out = swaps.reduce((text, [from, to]) => text.split(from).join(to), kept);
    return isWin ? posixTail(out) : out;
  };
  const files = [];
  for (const slug of readdirSync(projects)) {
    for (const f of readdirSync(join(projects, slug), { recursive: true })) {
      if (String(f).endsWith(".jsonl")) files.push([join(outDir, String(f)), scrub(readFileSync(join(projects, slug, String(f)), "utf8"))]);
    }
  }
  const written = files.map(([, text]) => text).join("\n");
  const fold = (s) => (isWin ? s.toLowerCase() : s);
  const yours = forms(userInfo().homedir).filter((f) => fold(written).includes(fold(f)));
  if (yours.length) throw new Error(`a transcript names your home (${yours[0]}); nothing was written`);
  for (const [dest, text] of files) {
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, text);
  }
  const both = written.includes('"status":500') && /"subtype":"api_error"[^\n]*"connection":\{/.test(written);
  console.error(`${files.length} transcript(s) in ${outDir}; ${stub.requests.length} model requests; ${both ? "both errors recorded" : "an error is missing"}`);
  if (keep) cpSync(home, join(outDir, "_home"), { recursive: true });
  process.exitCode = files.length && both ? 0 : 1;
} finally {
  await stub.close();
  if (!keep) rmSync(root, { recursive: true, force: true });
}
