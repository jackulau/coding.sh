// The hook contract (exit 0, silent, one SpoolLine per call, side files, the
// shared day file, no git work) runs against both implementations: hook.ts
// (bundled to hook.mjs) and the POSIX sh fast path hook.sh, which hands the
// cases it does not cover to a hook.mjs beside it.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildHookCommand } from "../../src/adapters/_shared/hooks.ts";
import type { SpoolLine } from "../../src/core/types.ts";
import { spoolLineRedactor } from "../../src/spool/redact.ts";
import { MAX_INLINE_LINE_BYTES, SPOOL_FILE_CAP, appendSpool, resolveRaw, safeAgentId, spoolFile } from "../../src/spool/write.ts";
import { CALLER_ENV, PKG_ROOT, bundleHook, gitc, isolate, makeRepo, removeTmp, tmp, tsNodeArgs, withoutCallerEnv } from "./_helpers.ts";
import { median, pairedRatio, timeMs } from "../helpers-timing.ts";

const HOOK_TS = join(PKG_ROOT, "src", "spool", "hook.ts");
const HOOK_SH_SRC = join(PKG_ROOT, "src", "spool", "hook.sh");
let home = "";

/** appendSpool's options with the redaction rules of the env's config. */
const R = (env: NodeJS.ProcessEnv) => ({ redact: spoolLineRedactor(env) });

type Impl = "node" | "sh";
/** The sh fast path is what agents run outside Windows. */
const IMPLS: Impl[] = process.platform === "win32" ? ["node"] : ["node", "sh"];
/** hook.sh next to a bundled hook.mjs, as ~/.coding.sh/bin holds them. */
let HOOK_SH = "";
/** PATH for sh runs: a `node` that logs each start (to NODE_LOG) before running the real one. */
let SH_PATH = "";
let NODE_LOG = "";

before(async () => {
  home = isolate();
  if (!IMPLS.includes("sh")) return;
  const bin = tmp("csh-hookbin-");
  await bundleHook(bin);
  HOOK_SH = join(bin, "hook.sh");
  copyFileSync(HOOK_SH_SRC, HOOK_SH);
  const shim = tmp("csh-nodeshim-");
  NODE_LOG = join(shim, "node.log");
  writeFileSync(join(shim, "node"), `#!/bin/sh\necho "$*" >> "$NODE_LOG"\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
  chmodSync(join(shim, "node"), 0o755);
  SH_PATH = [shim, dirname(process.execPath), "/usr/bin", "/bin"].join(":");
});
after(() => removeTmp());

function freshHome(): string {
  return join(tmp("csh-hookhome-"), "home");
}

function runHook(args: string[], input: string | undefined, env: Record<string, string> = {}, script: string | Impl = HOOK_TS, cwd?: string) {
  const sh = script === "sh";
  const file = script === "node" ? HOOK_TS : sh ? HOOK_SH : script;
  const nodeArgs = file.endsWith(".ts") ? tsNodeArgs() : [];
  const childEnv: Record<string, string | undefined> = { ...process.env, ...(sh ? { PATH: SH_PATH, NODE_LOG } : {}), ...env };
  // Parent agents' session markers from the test runner's own env (an agent running the tests) stay out.
  // sh takes $PWD from the env when it names the cwd (maybe through a symlink); node reports the real path.
  if (sh && !("PWD" in env)) delete childEnv.PWD;
  for (const k of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID", "CLAUDE_CODE_ENTRYPOINT", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", "OPENAI_API_BASE", "T3CODE_THREAD_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"]) if (!(k in env)) delete childEnv[k];
  const r = spawnSync(sh ? "/bin/sh" : process.execPath, sh ? [file, ...args] : [...nodeArgs, file, ...args], {
    input,
    cwd,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    env: childEnv,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const runHook_sh = (args: string[], input: string | undefined, env: Record<string, string> = {}, cwd?: string) => runHook(args, input, env, "sh", cwd);

/** Node starts the sh hook made since the last call (its fallback to hook.mjs). */
function nodeStarts(): number {
  if (!existsSync(NODE_LOG)) return 0;
  const n = readFileSync(NODE_LOG, "utf8").split("\n").filter(Boolean).length;
  writeFileSync(NODE_LOG, "");
  return n;
}

function readLines(h: string, agent: string): SpoolLine[] {
  const dir = join(h, "spool", agent);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean))
    .map((l) => JSON.parse(l) as SpoolLine);
}

for (const impl of IMPLS) describe(`hook contract (${impl === "node" ? "hook.mjs" : "hook.sh"})`, () => {
  const runHook_ = (args: string[], input: string | undefined, env: Record<string, string> = {}, cwd?: string) => runHook(args, input, env, impl, cwd);

  test("appends a SpoolLine with parsed JSON, payload cwd and runId; silent; exit 0", () => {
    const h = freshHome();
    const payload = { session_id: "s1", cwd: "/work/repo", hook_event_name: "PostToolUse", tool_input: { a: 1 } };
    const r = runHook_(["claude-code", "PostToolUse"], JSON.stringify(payload), { CODING_SH_HOME: h, CODING_SH_RUN_ID: "run-7" });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    const [line, ...rest] = readLines(h, "claude-code");
    assert.equal(rest.length, 0);
    assert.equal(line?.runId, "run-7");
    assert.deepEqual(line?.raw, payload);
  });

  test("writes a SpoolLine: inline JSON, payload cwd, pid and ppid, the UTC day file; silent; exit 0", () => {
    const h = freshHome();
    const payload = { session_id: "s1", cwd: "/work/repo", hook_event_name: "PostToolUse", tool_input: { a: 1, s: "é \"q\" \\" } };
    nodeStarts();
    const r = runHook_(["claude-code", "PostToolUse"], JSON.stringify(payload) + "\n", { CODING_SH_HOME: h });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, "");
    if (impl === "sh") assert.equal(nodeStarts(), 0, "the sh fast path starts no node");
    const files = readdirSync(join(h, "spool", "claude-code"));
    assert.equal(files.length, 1);
    const [line, ...rest] = readLines(h, "claude-code");
    assert.equal(rest.length, 0);
    assert.ok(line);
    assert.equal(line.v, 0);
    assert.equal(line.agent, "claude-code");
    assert.equal(line.event, "PostToolUse");
    assert.equal(line.cwd, "/work/repo");
    assert.equal(line.runId, undefined);
    assert.equal(line.rawFile, undefined);
    assert.deepEqual(line.raw, payload);
    assert.equal(typeof line.pid, "number");
    assert.equal(line.ppid, process.pid);
    assert.ok(Math.abs(line.ts - Date.now()) < 60_000);
    assert.ok(Number.isInteger(line.ts));
    assert.equal(files[0], `${new Date(line.ts).toISOString().slice(0, 10)}.jsonl`);
  });
  test("a Claude Code hook records CLAUDE_CODE_ENTRYPOINT (how Claude Code was launched); other agents' do not", () => {
    const h = freshHome();
    const payload = JSON.stringify({ session_id: "s1", hook_event_name: "SessionStart" });
    assert.equal(runHook_(["claude-code", "SessionStart"], payload, { CODING_SH_HOME: h, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }).code, 0);
    assert.equal(runHook_(["codex", "SessionStart"], payload, { CODING_SH_HOME: h, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }).code, 0);
    assert.deepEqual(readLines(h, "claude-code").map((l) => l.entrypoint), ["sdk-cli"]);
    assert.deepEqual(readLines(h, "codex").map((l) => l.entrypoint), [undefined]);
    const h2 = freshHome();
    assert.equal(runHook_(["claude-code", "SessionStart"], payload, { CODING_SH_HOME: h2, CLAUDE_CODE_ENTRYPOINT: "" }).code, 0);
    assert.equal(readLines(h2, "claude-code")[0]!.entrypoint, undefined);
  });

  test("Devin CLI runs Claude Code's hooks: its calls are recorded as devin, or not at all when a coding.sh hook for Devin writes the event", () => {
    const h = freshHome();
    // A Devin session in project/sub. Devin sets DEVIN_PROJECT_DIR, the project root, for every hook it runs,
    // sends no cwd, and runs a hook from the user's settings in the session's folder. Claude Code's own calls
    // name their transcript.
    const project = tmp("csh-devinproj-");
    const sub = join(project, "sub");
    mkdirSync(sub);
    const env = { CODING_SH_HOME: h, DEVIN_PROJECT_DIR: project, DEVIN_CONFIG_HOME: tmp("csh-devincfg-"), CLAUDE_CODE_ENTRYPOINT: "cli" };
    const payload = (event: string, extra: Record<string, unknown> = {}) => JSON.stringify({ session_id: "brave-otter", hook_event_name: event, ...extra });
    const run = (event: string, extra?: Record<string, unknown>) => {
      const r = runHook_(["claude-code", event], payload(event, extra), env, sub);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, "");
    };
    run("UserPromptSubmit", { prompt: "hi" });
    run("Stop", { cwd: sub, transcript_path: join(project, "claude", "projects", "-work-demo", "0c3f5e1a-2b4d-4c6e-8f00-112233445566.jsonl") });
    // `coding.sh init devin --scope project` in the project root installed a hook for Stop: Devin's Stop is that hook's line.
    const bin = tmp("csh-devinbin-");
    for (const f of ["hook.mjs", "hook.sh"]) writeFileSync(join(bin, f), "");
    mkdirSync(join(project, ".devin"));
    writeFileSync(join(project, ".devin", "config.local.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: buildHookCommand(join(bin, "hook.mjs"), "devin", "Stop") }] }] } }));
    run("Stop");
    run("PostToolUse", { tool_name: "exec", tool_input: { command: "ls" } });
    assert.deepEqual(readLines(h, "devin").map((l) => [l.agent, l.event, l.cwd, l.entrypoint]), [["devin", "UserPromptSubmit", sub, undefined], ["devin", "PostToolUse", sub, undefined]]);
    assert.deepEqual(readLines(h, "claude-code").map((l) => [l.event, l.entrypoint]), [["Stop", "cli"]]);
  });

  test("non-JSON stdin is kept as a string; no stdin is an empty string; cwd falls back to process cwd", () => {
    const h = freshHome();
    assert.equal(runHook_(["codex", "notify"], "not json {", { CODING_SH_HOME: h }).code, 0);
    assert.equal(runHook_(["codex", "notify"], undefined, { CODING_SH_HOME: h }).code, 0);
    const lines = readLines(h, "codex").sort((a, b) => a.ts - b.ts);
    assert.deepEqual(lines.map((l) => resolveRaw(l)).sort(), ["", "not json {"]);
    assert.equal(lines[0]?.cwd, process.cwd());
    assert.equal(lines[0]?.runId, undefined);
  });

  test("payloads whose line would pass 1024 bytes go to a side file referenced by rawFile", () => {
    const h = freshHome();
    const big = { cwd: "/big/repo", blob: "x".repeat(MAX_INLINE_LINE_BYTES + 10) };
    const text = JSON.stringify(big);
    assert.equal(runHook_(["claude-code", "PreCompact"], text, { CODING_SH_HOME: h }).code, 0);
    const [line] = readLines(h, "claude-code");
    assert.ok(line?.rawFile);
    assert.equal("raw" in line, false);
    assert.equal(line.cwd, "/big/repo"); // sniffed without a full parse
    assert.ok(line.rawFile.startsWith(join(h, "spool", "claude-code", "raw")));
    assert.equal(readFileSync(line.rawFile, "utf8"), text);
    assert.deepEqual(resolveRaw(line), big);
  });

  test("CODING_SH_DISABLE=1 is a no-op", () => {
    const h = freshHome();
    const r = runHook_(["claude-code", "Stop"], "{}", { CODING_SH_HOME: h, CODING_SH_DISABLE: "1" });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.equal(existsSync(h), false);
  });

  test("--echo-continue prints exactly {\"continue\":true}", () => {
    const h = freshHome();
    const r = runHook_(["cursor", "beforeSubmitPrompt", "--echo-continue"], "{}", { CODING_SH_HOME: h });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '{"continue":true}\n');
    assert.equal(readLines(h, "cursor").length, 1);
    const r2 = runHook_(["cursor", "stop"], "{}", { CODING_SH_HOME: h, CODING_SH_ECHO_CONTINUE: "1", CODING_SH_DISABLE: "1" });
    assert.equal(r2.stdout, '{"continue":true}\n');
  });

  test("--reply prints the given JSON document compacted, even when disabled; records ppid", () => {
    const h = freshHome();
    const r = runHook_(["cursor", "beforeSubmitPrompt", "--reply", '{ "continue": true }'], "{}", { CODING_SH_HOME: h });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '{"continue":true}\n');
    const [line] = readLines(h, "cursor");
    assert.equal(line?.event, "beforeSubmitPrompt", "the reply value is not taken as a positional");
    assert.equal(line?.ppid, process.pid);
    const r2 = runHook_(["x", "y", '--reply={"decision":"ask"}'], "{}", { CODING_SH_HOME: h, CODING_SH_DISABLE: "1" });
    assert.equal(r2.stdout, '{"decision":"ask"}\n');
    const r3 = runHook_(["x", "y", "--reply", "{not json"], "{}", { CODING_SH_HOME: h });
    assert.equal(r3.code, 0);
    assert.equal(r3.stdout, "", "invalid reply prints nothing");
    assert.match(readFileSync(join(h, "spool", "errors.log"), "utf8"), /--reply is not valid JSON/);
  });

  test("I/O failure is logged to errors.log and still exits 0 silently", () => {
    const h = freshHome();
    mkdirSync(join(h, "spool"), { recursive: true });
    writeFileSync(join(h, "spool", "claude-code"), "I am a file, not a dir");
    const r = runHook_(["claude-code", "Stop"], "{}", { CODING_SH_HOME: h });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    const log = readFileSync(join(h, "spool", "errors.log"), "utf8").trim().split("\n");
    assert.equal(log.length, 1);
    const entry = JSON.parse(log[0]!);
    assert.equal(entry.agent, "claude-code");
    assert.equal(entry.event, "Stop");
    assert.match(entry.code, /ENOTDIR|EEXIST/);
  });

  test("hostile agent ids cannot escape the spool dir", () => {
    const h = freshHome();
    assert.equal(runHook_(["../../etc", "x"], "{}", { CODING_SH_HOME: h }).code, 0);
    assert.deepEqual(readdirSync(join(h, "spool")), ["unknown"]);
    assert.equal(safeAgentId("Claude-Code"), "claude-code");
    assert.equal(safeAgentId("a/b"), "unknown");
    assert.equal(safeAgentId(""), "unknown");
  });

  test("concurrent hooks never interleave lines", async () => {
    const h = freshHome();
    const n = 24;
    const payload = JSON.stringify({ cwd: "/c", data: "y".repeat(100_000) });
    await Promise.all(
      Array.from({ length: n }, (_, i) =>
        new Promise<void>((resolve, reject) => {
          const argv = impl === "sh" ? ["/bin/sh", HOOK_SH] : [process.execPath, ...tsNodeArgs(), HOOK_TS];
          const c = spawn(argv[0]!, [...argv.slice(1), "opencode", `e${i}`], { env: { ...process.env, CODING_SH_HOME: h, ...(impl === "sh" ? { PATH: SH_PATH, NODE_LOG } : {}) }, stdio: ["pipe", "ignore", "ignore"] });
          c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
          c.stdin.end(payload);
        }),
      ),
    );
    const lines = readLines(h, "opencode");
    assert.equal(lines.length, n);
    assert.equal(new Set(lines.map((l) => l.event)).size, n);
    assert.equal(readdirSync(join(h, "spool", "opencode")).filter((f) => f.endsWith(".jsonl")).length, 1, "one shared day file");
  });

  test("records parent agents' session ids from the env as spawnedBy; keeps them for fan-outs, drops them in eval trials or for unsafe ids", () => {
    const h = freshHome();
    const payload = JSON.stringify({ session_id: "child", hook_event_name: "SessionStart" });
    const env = { CODING_SH_HOME: h, CLAUDE_CODE_SESSION_ID: "c1a2-b3", CODEX_THREAD_ID: "019a-thread", CODEX_TOOL_CALL_ID: "call_7" };
    assert.equal(runHook_(["codex", "SessionStart"], payload, env).code, 0);
    assert.equal(runHook_(["gemini-cli", "SessionStart"], payload, { CODING_SH_HOME: h, CLAUDE_CODE_SESSION_ID: "c1a2-b3" }).code, 0);
    const hFanout = freshHome();
    assert.equal(runHook_(["codex", "SessionStart"], payload, { ...env, CODING_SH_HOME: hFanout, CODING_SH_RUN_ID: "fleet-1" }).code, 0);
    assert.deepEqual(readLines(hFanout, "codex").map((l) => l.spawnedBy), [
      [
        { agent: "claude-code", session: "c1a2-b3" },
        { agent: "codex", session: "019a-thread", toolCallId: "call_7" },
      ],
    ]);
    const hTrial = freshHome();
    assert.equal(runHook_(["codex", "SessionStart"], payload, { ...env, CODING_SH_HOME: hTrial, CODING_SH_RUN_ID: "run-1", CODING_SH_TRIAL: "1" }).code, 0);
    assert.equal(readLines(hTrial, "codex")[0]!.spawnedBy, undefined);
    assert.deepEqual(readLines(h, "codex").map((l) => l.spawnedBy), [
      [
        { agent: "claude-code", session: "c1a2-b3" },
        { agent: "codex", session: "019a-thread", toolCallId: "call_7" },
      ],
    ]);
    assert.deepEqual(readLines(h, "gemini-cli").map((l) => l.spawnedBy), [[{ agent: "claude-code", session: "c1a2-b3" }]]);
    const h2 = freshHome();
    assert.equal(runHook_(["codex", "SessionStart"], payload, { CODING_SH_HOME: h2, CLAUDE_CODE_SESSION_ID: 'x"y' }).code, 0);
    assert.equal(readLines(h2, "codex")[0]!.spawnedBy, undefined);
    assert.deepEqual(readLines(h2, "codex")[0]!.raw, JSON.parse(payload));
  });
});

const describeSh = IMPLS.includes("sh") ? describe : describe.skip;
describeSh("hook.sh", () => {
  test("inlines one-line JSON objects whose line fits in 1024 bytes; anything else goes to a side file; never starts node", () => {
    const h = freshHome();
    const env = { CODING_SH_HOME: h };
    const small = { cwd: "/w", s: "a".repeat(800) };
    const big = { cwd: "/w", s: "b".repeat(1000) };
    const multi = '{\n  "cwd": "/w",\n  "n": 1\n}';
    nodeStarts();
    for (const [event, text] of [["e1", JSON.stringify(small)], ["e2", JSON.stringify(big)], ["e3", multi], ["e4", "[1,2]"], ["e5", "{}"]] as const) assert.equal(runHook_sh([`claude-code`, event], text + "\n", env).code, 0);
    assert.equal(nodeStarts(), 0);
    const byEvent = new Map(readLines(h, "claude-code").map((l) => [l.event, l]));
    assert.deepEqual(byEvent.get("e1")!.raw, small);
    assert.equal(byEvent.get("e1")!.rawFile, undefined);
    for (const e of ["e2", "e3", "e4"]) {
      const l = byEvent.get(e)!;
      assert.ok(l.rawFile?.startsWith(join(h, "spool", "claude-code", "raw") + "/"), e);
      assert.equal("raw" in l, false);
      assert.equal(statSync(l.rawFile!).mode & 0o777, 0o600);
    }
    assert.deepEqual(resolveRaw(byEvent.get("e2")!), big);
    assert.deepEqual(resolveRaw(byEvent.get("e3")!), { cwd: "/w", n: 1 });
    assert.deepEqual(resolveRaw(byEvent.get("e4")!), [1, 2]);
    assert.deepEqual(byEvent.get("e5")!.raw, {});
    assert.equal(byEvent.get("e2")!.cwd, "/w", "the payload cwd, read without a parse");
    assert.equal(statSync(join(h, "spool", "claude-code")).mode & 0o777, 0o700);
    for (const f of readdirSync(join(h, "spool", "claude-code"))) if (f.endsWith(".jsonl")) assert.equal(statSync(join(h, "spool", "claude-code", f)).mode & 0o777, 0o600);
  });

  test("hands a Claude Code hook call to hook.mjs when Devin CLI may have run it; Devin's own hook stays on the fast path", () => {
    const h = freshHome();
    const project = tmp("csh-devinproj-");
    const env = { CODING_SH_HOME: h, DEVIN_PROJECT_DIR: project, DEVIN_CONFIG_HOME: tmp("csh-devincfg-") };
    nodeStarts();
    assert.equal(runHook_sh(["claude-code", "Stop"], "{}", env, project).code, 0);
    assert.equal(nodeStarts(), 1);
    assert.equal(runHook_sh(["devin", "Stop"], "{}", env, project).code, 0);
    assert.equal(runHook_sh(["claude-code", "Stop"], "{}", { CODING_SH_HOME: h }, project).code, 0);
    assert.equal(nodeStarts(), 0);
    assert.equal(readLines(h, "devin").length, 2, "the call handed to hook.mjs and Devin's own");
    assert.equal(readLines(h, "claude-code").length, 1);
  });

  test("a cwd it cannot copy into JSON as is falls back to the process cwd", () => {
    const h = freshHome();
    const cwd = tmp("csh-shcwd-");
    assert.equal(runHook_sh(["codex", "e"], JSON.stringify({ cwd: "C:\\work\\x" }), { CODING_SH_HOME: h }, cwd).code, 0);
    const [line] = readLines(h, "codex");
    assert.equal(line!.cwd, realpathSync(cwd));
    assert.deepEqual(line!.raw, { cwd: "C:\\work\\x" });
  });

  test("appends to the day's latest numbered continuation", () => {
    const h = freshHome();
    const dir = join(h, "spool", "codex");
    mkdirSync(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    writeFileSync(join(dir, `${day}.1.jsonl`), "");
    writeFileSync(join(dir, `${day}.2.jsonl`), "");
    assert.equal(runHook_sh(["codex", "e"], "{}", { CODING_SH_HOME: h }).code, 0);
    const files = readdirSync(dir).filter((f) => readFileSync(join(dir, f), "utf8"));
    if (new Date().toISOString().slice(0, 10) === day) assert.deepEqual(files, [`${day}.2.jsonl`]);
  });

  test("names the UTC day file as hook.mjs does, across leap days, century years and day ends", () => {
    // A date(1) on PATH that prints a fixed time (dash and bash 3.2 read the clock through it).
    const bin = tmp("csh-fakedate-");
    writeFileSync(join(bin, "date"), '#!/bin/sh\ncase "$1" in +%s) echo "${FAKE_NOW%?????????}" ;; *) echo "$FAKE_NOW" ;; esac\n');
    chmodSync(join(bin, "date"), 0o755);
    const h = freshHome();
    const times = [0, Date.UTC(2000, 1, 29, 12), Date.UTC(2024, 11, 31, 23, 59, 59, 999), Date.UTC(2025, 0, 1), Date.UTC(2100, 1, 28, 23, 59, 59), Date.UTC(2100, 2, 1), Date.UTC(2026, 10, 8, 4, 5, 6, 7)];
    for (const [i, t] of times.entries()) {
      const ns = String(t * 1_000_000 + 123_456).padStart(10, "0");
      // CODING_SH_HOOK_REEXEC: dash stays dash (no move to bash 5, which has its own clock).
      assert.equal(runHook_sh(["codex", `t${i}`], "{}", { CODING_SH_HOME: h, PATH: `${bin}:${SH_PATH}`, FAKE_NOW: ns, CODING_SH_HOOK_REEXEC: "1" }).code, 0);
    }
    const dir = join(h, "spool", "codex");
    const got = new Map<string, string>();
    for (const f of readdirSync(dir)) for (const l of readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean)) got.set((JSON.parse(l) as SpoolLine).event, f);
    const lines = readLines(h, "codex");
    // bash 5 reads EPOCHREALTIME instead of date(1): nothing to check there.
    if (lines.some((l) => l.ts > 1e12 && l.ts !== times[Number(l.event.slice(1))])) return;
    for (const [i, t] of times.entries()) assert.equal(got.get(`t${i}`), `${new Date(t).toISOString().slice(0, 10)}.jsonl`, new Date(t).toISOString());
    for (const l of lines) assert.equal(l.ts, times[Number(l.event.slice(1))]);
  });

  test("concurrent hooks writing lines just under 1024 bytes never interleave them", async () => {
    const h = freshHome();
    const n = 96;
    await Promise.all(
      Array.from({ length: n }, (_, i) =>
        new Promise<void>((resolve, reject) => {
          const c = spawn("/bin/sh", [HOOK_SH, "opencode", `e${i}`], { env: { ...process.env, CODING_SH_HOME: h, PATH: SH_PATH, NODE_LOG }, stdio: ["pipe", "ignore", "ignore"] });
          c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
          c.stdin.end(JSON.stringify({ cwd: "/c", i, data: String(i % 10).repeat(800) }));
        }),
      ),
    );
    const lines = readLines(h, "opencode"); // JSON.parse throws on an interleaved line
    assert.equal(lines.length, n);
    for (const l of lines) {
      assert.equal(l.rawFile, undefined, "inline");
      assert.equal((l.raw as { data: string }).data[0], String((l.raw as { i: number }).i % 10));
    }
  });

  test("a session end touches .ingest.pending and starts `ingest --background` from cli-path in its own process group, without waiting", () => {
    const h = freshHome();
    const dir = tmp("csh-fakecli-");
    const out = join(dir, "ran.json");
    const cli = join(dir, "cli.mjs");
    writeFileSync(cli, `import { writeFileSync } from "node:fs";\nimport { execFileSync } from "node:child_process";\nconst pgid = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim();\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), pgid, umask: process.umask() }));\nsetTimeout(() => {}, 3000);\n`);
    mkdirSync(join(h, "bin"), { recursive: true });
    writeFileSync(join(h, "bin", "cli-path"), cli + "\n");
    const t0 = Date.now();
    const r = runHook_sh(["claude-code", "Stop"], JSON.stringify({ session_id: "s" }), { CODING_SH_HOME: h });
    const took = Date.now() - t0;
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "");
    assert.ok(took < 2500, `the hook waited for the ingest (${took} ms)`);
    assert.ok(existsSync(join(h, "spool", ".ingest.pending")));
    const deadline = Date.now() + 10_000;
    while (!existsSync(out) && Date.now() < deadline) spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 50)"]);
    const ran = JSON.parse(readFileSync(out, "utf8")) as { argv: string[]; pgid: string; umask: number };
    assert.deepEqual(ran.argv, ["ingest", "--background"]);
    const ours = spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim();
    assert.notEqual(ran.pgid, ours, "the ingest runs in its own process group");
    assert.equal(ran.umask, process.umask(), "the ingest gets the agent's umask, not the hook's 077");
  });

  test("CODING_SH_NO_AUTO_INGEST=1 and non-end events start no ingest", () => {
    const h = freshHome();
    const dir = tmp("csh-fakecli-");
    const out = join(dir, "ran");
    const cli = join(dir, "cli.mjs");
    writeFileSync(cli, `require("node:fs").writeFileSync(${JSON.stringify(out)}, "x");\n`);
    mkdirSync(join(h, "bin"), { recursive: true });
    writeFileSync(join(h, "bin", "cli-path"), cli + "\n");
    nodeStarts();
    assert.equal(runHook_sh(["claude-code", "Stop"], "{}", { CODING_SH_HOME: h, CODING_SH_NO_AUTO_INGEST: "1" }).code, 0);
    assert.equal(runHook_sh(["claude-code", "PostToolUse"], "{}", { CODING_SH_HOME: h }).code, 0);
    assert.equal(nodeStarts(), 0);
    assert.equal(existsSync(join(h, "spool", ".ingest.pending")), false);
    assert.equal(readLines(h, "claude-code").length, 2);
  });

  test("hands --reply, eval runs, host apps, model base URLs, proxy session starts and odd values to hook.mjs", () => {
    const h = freshHome();
    const cases: [string[], Record<string, string>][] = [
      [["cursor", "stop", "--reply", "{}"], {}],
      [["codex", "e"], { CODING_SH_RUN_ID: "r" }],
      [["codex", "e"], { T3CODE_THREAD_ID: "t" }],
      [["codex", "e"], { ANTHROPIC_BASE_URL: "https://ai-gateway.vercel.sh" }],
      [["codex", "e"], { OPENAI_BASE_URL: "https://api.openai.com/v1" }],
      [["codex", "e"], { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" }],
      [["codex", "e"], { ANTHROPIC_BASE_URL: "http://127.0.0.1:4000", LITELLM_BASE_URL: "http://127.0.0.1:4000" }],
      [["codex", "e"], { CLAUDE_CODE_SESSION_ID: "a b" }],
      [["Codex", "e"], {}],
      [["codex", "e v"], {}],
      [["codex"], {}],
    ];
    for (const [args, env] of cases) {
      nodeStarts();
      assert.equal(runHook_sh(args, "{}", { CODING_SH_HOME: h, ...env }).code, 0, args.join(" "));
      assert.equal(nodeStarts(), 1, `${args.join(" ")} ${JSON.stringify(env)}`);
    }
    nodeStarts();
    assert.equal(runHook_sh(["codex", "e"], "{}", { CODING_SH_HOME: h, ANTHROPIC_BASE_URL: "http://127.0.0.1:4319/anthropic", OPENAI_BASE_URL: "http://localhost:4319/openai/v1" }).code, 0);
    assert.equal(nodeStarts(), 0, "the coding.sh proxy's loopback URL stays on the fast path");
    writeFileSync(join(h, "proxy-installs.json"), "{}");
    nodeStarts();
    assert.equal(runHook_sh(["claude-code", "SessionStart"], "{}", { CODING_SH_HOME: h, CODING_SH_NO_PROXY_AUTOSTART: "1" }).code, 0);
    assert.equal(nodeStarts(), 0, "proxy autostart off");
    assert.equal(runHook_sh(["claude-code", "SessionStart"], "{}", { CODING_SH_HOME: h }).code, 0);
    assert.equal(nodeStarts(), 1);
    assert.equal(readLines(h, "codex").length + readLines(h, "unknown").length + readLines(h, "cursor").length, cases.length + 1);
  });

  test("names every gateway's URL variable and default port, so a gateway base URL goes to hook.mjs", async () => {
    const { GATEWAYS } = await import("../../src/integrations/gateway/providers.ts");
    const { BASE_URL_VARS } = await import("../../src/integrations/gateway/ids.ts");
    const src = readFileSync(HOOK_SH_SRC, "utf8");
    for (const g of Object.values(GATEWAYS) as { urlEnv: readonly string[]; ports?: readonly number[] }[]) {
      for (const k of g.urlEnv) assert.ok(src.includes(`\${${k}-}`), k);
      for (const port of g.ports ?? []) assert.match(src, new RegExp(`\\| ${port}\\)`), String(port));
    }
    for (const k of BASE_URL_VARS) assert.ok(src.includes(`"\${${k}-}"`), k);
  });

  test("the tests drop every variable of the calling agent that hook.sh reads", () => {
    // A suite run inside an agent or a host app inherits its variables. Each one hook.sh reads is
    // either the test's own to set (OWN) or dropped by isolate() (CALLER_ENV), so a new one cannot slip in.
    const OWN = ["HOME", "CODING_SH_HOME", "CODING_SH_DISABLE", "CODING_SH_ECHO_CONTINUE", "CODING_SH_HOOK_REEXEC", "CODING_SH_NO_AUTO_INGEST", "CODING_SH_NO_PROXY_AUTOSTART", "BASH_VERSION", "ZSH_VERSION", "SHELLOPTS", "EPOCHREALTIME"];
    const read = [...new Set([...readFileSync(HOOK_SH_SRC, "utf8").matchAll(/\$\{([A-Z][A-Z0-9_]*)-\}/g)].map((m) => m[1]!))];
    assert.ok(read.length > 20, "the test's premise: hook.sh reads its variables as ${NAME-}");
    assert.deepEqual(read.filter((k) => !OWN.includes(k) && !CALLER_ENV.includes(k)), []);
    for (const k of CALLER_ENV) assert.equal(process.env[k], undefined, k);
  });

  test("runs no git and no network tool; the fast path needs only cat, date, mkdir and wc", () => {
    const src = readFileSync(HOOK_SH_SRC, "utf8").replace(/^\s*#.*$/gm, "");
    assert.doesNotMatch(src, /\bgit\b|\.git\b|packed-refs|\bcurl\b|\bwget\b|\bnc\b|\/dev\/tcp/);
    // A PATH with nothing else on it (no /bin, no /usr/bin): every line still gets written without node.
    const bin = tmp("csh-shpath-");
    for (const tool of ["cat", "date", "mkdir", "wc"]) {
      const at = spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      symlinkSync(at, join(bin, tool));
    }
    copyFileSync(join(dirname(NODE_LOG), "node"), join(bin, "node"));
    chmodSync(join(bin, "node"), 0o755);
    const h = freshHome();
    nodeStarts();
    for (const [event, text] of [["PostToolUse", '{"cwd":"/w","a":1}'], ["PreToolUse", JSON.stringify({ cwd: "/w", s: "x".repeat(2000) })], ["Stop", "{}"]]) assert.equal(runHook_sh(["claude-code", event!], text, { CODING_SH_HOME: h, PATH: bin }).code, 0);
    assert.equal(nodeStarts(), 0);
    assert.deepEqual(readLines(h, "claude-code").map((l) => l.event).sort(), ["PostToolUse", "PreToolUse", "Stop"]);
  });

  test("reads payloads byte for byte on both sides of bash's 256 KB read-builtin bound, and through dash's cat", () => {
    const h = freshHome();
    const want: string[] = [];
    let i = 0;
    for (const env of [{}, { CODING_SH_HOOK_REEXEC: "1" }] as Record<string, string>[])
      for (const size of [600, 2046, 2047, 2048, 2049, 4096, 9000, 262143, 262144, 262145])
        for (const tail of ["", "\n", "\n\n"])
          for (const multi of [false, true]) {
            const head = multi ? '{"cwd":"/w",\n"i":' : '{"cwd":"/w","i":';
            const body = `${head}${i},"s":"`;
            const payload = `${body}${"é".repeat(Math.max(0, Math.floor((size - body.length - 2) / 2)))}"}`;
            want.push(payload);
            assert.equal(runHook_sh(["codex", `e${i++}`], payload + tail, { CODING_SH_HOME: h, ...env }).code, 0);
          }
    const lines = readLines(h, "codex").sort((a, b) => Number(a.event.slice(1)) - Number(b.event.slice(1)));
    assert.equal(lines.length, want.length);
    for (const [k, l] of lines.entries()) {
      const got = l.rawFile ? readFileSync(l.rawFile, "utf8") : JSON.stringify(l.raw);
      assert.equal(l.rawFile ? got : JSON.stringify(JSON.parse(want[k]!)), l.rawFile ? want[k] : got, l.event);
    }
    assert.ok(!existsSync(join(h, "spool", "errors.log")));
  });

  const bash5 = Number(spawnSync("/bin/bash", ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).stdout?.trim() || 0) >= 5;
  test("with bash 5 at /bin/bash, a payload under 256 KB starts no process at all (no cat, date or mkdir)", { skip: !bash5 && "no bash 5 at /bin/bash" }, () => {
    const h = freshHome();
    // An agent dir as it is after its first side file (making raw/ takes one mkdir(1), once).
    mkdirSync(join(h, "spool", "claude-code", "raw"), { recursive: true, mode: 0o700 });
    // PATH holds only the node shim: any other command the hook ran would fail and show.
    const before = Date.now();
    nodeStarts();
    for (const n of [10, 600, 2000, 100_000]) {
      const r = runHook_sh(["claude-code", `PreToolUse${n}`], JSON.stringify({ cwd: "/w", s: "x".repeat(n) }), { CODING_SH_HOME: h, PATH: dirname(NODE_LOG) });
      assert.equal(r.code, 0);
    }
    assert.equal(nodeStarts(), 0);
    const lines = readLines(h, "claude-code");
    assert.equal(lines.length, 4);
    for (const l of lines) {
      const n = Number(l.event.slice("PreToolUse".length));
      const raw = l.rawFile ? JSON.parse(readFileSync(l.rawFile, "utf8")) : l.raw;
      assert.deepEqual(raw, { cwd: "/w", s: "x".repeat(n) });
      assert.ok(l.ts >= before - 1 && l.ts <= Date.now() + 1, `ts ${l.ts}`);
    }
    assert.ok(!existsSync(join(h, "spool", "errors.log")));
  });

  test("a closed stdin is an empty payload under sh, bash, dash and zsh: exit 0 at once, silent, no process left reading", () => {
    const h = freshHome();
    // A shell started with fd 0 closed (node cannot start one: `<&-` in a wrapper does).
    const closed = (shell: string, event: string, env: Record<string, string> = {}) => {
      const r = spawnSync("/bin/sh", ["-c", 'exec "$0" "$@" <&-', shell, HOOK_SH, "claude-code", event], { env: { PATH: SH_PATH, NODE_LOG, CODING_SH_HOME: h, ...env }, encoding: "utf8", timeout: 5000 });
      // A hook that hung leaves a child the timeout's kill does not reach: find it by its command line, and end it.
      const ps = spawnSync("ps", ["-A", "-ww", "-o", "pid=", "-o", "command="], { encoding: "utf8" }).stdout;
      const left = ps.split("\n").filter((l) => l.includes(`${HOOK_SH} claude-code ${event}`));
      for (const l of left) spawnSync("kill", ["-9", l.trim().split(/\s+/)[0]!]);
      assert.deepEqual({ code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, left }, { code: 0, signal: null, stdout: "", stderr: "", left: [] }, `${shell} ${event}`);
    };
    const shells = ["sh", "bash", "dash", "zsh"].flatMap((name) => ["/bin", "/usr/bin"].map((d) => join(d, name)).filter((p) => existsSync(p)).slice(0, 1));
    assert.ok(shells.includes("/bin/sh"));
    const events: string[] = [];
    nodeStarts();
    for (const shell of shells) {
      const name = shell.slice(shell.lastIndexOf("/") + 1);
      // CODING_SH_HOOK_REEXEC: sh and dash stay themselves (no move to /bin/bash).
      for (const [tag, env] of [["", {}], ["-self", { CODING_SH_HOOK_REEXEC: "1" }]] as [string, Record<string, string>][]) {
        events.push(`closed-${name}${tag}`);
        closed(shell, events.at(-1)!, env);
        closed(shell, `disabled-${name}${tag}`, { ...env, CODING_SH_DISABLE: "1" });
      }
    }
    assert.equal(nodeStarts(), 0);
    // What hook.mjs writes with stdin closed: one line, an empty payload, no error.
    const lines = readLines(h, "claude-code");
    assert.deepEqual(lines.map((l) => l.event).sort(), events.sort());
    for (const l of lines) assert.equal(l.raw, "", l.event);
    assert.ok(!existsSync(join(h, "spool", "errors.log")));
  });

  test("a call handed to hook.mjs exits 0 and answers --echo-continue when node is missing, fails or has no hook.mjs", () => {
    const h = freshHome();
    const notDir = join(tmp("csh-notdir-"), "file");
    writeFileSync(notDir, "");
    // Each reason hook.sh hands a call on, before and after it has read the payload.
    const cases: [string, string[], Record<string, string>][] = [
      ["eval run", ["claude-code", "Stop"], { CODING_SH_RUN_ID: "r1" }],
      ["eval trial", ["claude-code", "Stop"], { CODING_SH_TRIAL: "1" }],
      ["scope tag", ["claude-code", "Stop"], { CODING_SH_SCOPE: "pr-review" }],
      ["host app", ["claude-code", "Stop"], { T3CODE_THREAD_ID: "t" }],
      ["gateway port", ["claude-code", "Stop"], { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" }],
      ["remote base URL", ["claude-code", "Stop"], { ANTHROPIC_BASE_URL: "https://ai-gateway.vercel.sh" }],
      ["loopback base URL and a gateway's variable", ["claude-code", "Stop"], { ANTHROPIC_BASE_URL: "http://127.0.0.1:4000", LITELLM_PROXY_URL: "http://127.0.0.1:4000" }],
      ["one argument", ["claude-code"], {}],
      ["no arguments", [], {}],
      ["--reply", ["claude-code", "Stop", "--reply", "{}"], {}],
      ["odd agent id", ["Claude", "Stop"], {}],
      ["odd parent session id", ["claude-code", "Stop"], { CLAUDE_CODE_SESSION_ID: "a b" }],
      ["relative home", ["claude-code", "Stop"], { CODING_SH_HOME: "rel/home" }],
      ["backslash in home", ["claude-code", "Stop"], { CODING_SH_HOME: `${h}\\x` }],
      ["a write that fails", ["claude-code", "Stop"], { CODING_SH_HOME: join(notDir, "home") }],
    ];
    // PATH with the tools the fast path needs and: no node; a node that fails (a version manager's shim); a node that cannot start.
    const tools = (name: string, node?: { text: string; mode: number }) => {
      const bin = tmp(`csh-${name}-`);
      for (const tool of ["cat", "date", "mkdir", "wc"]) symlinkSync(spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim(), join(bin, tool));
      if (node) writeFileSync(join(bin, "node"), node.text, { mode: node.mode });
      return bin;
    };
    const paths: [string, string, string][] = [
      ["no node", tools("nonode"), HOOK_SH],
      ["node exits 1", tools("badnode", { text: "#!/bin/sh\nexit 1\n", mode: 0o755 }), HOOK_SH],
      ["node is not executable", tools("noexec", { text: "", mode: 0o644 }), HOOK_SH],
    ];
    // A working node, and no hook.mjs beside hook.sh.
    const alone = join(tmp("csh-shalone-"), "hook.sh");
    copyFileSync(HOOK_SH_SRC, alone);
    paths.push(["no hook.mjs", SH_PATH, alone]);
    for (const [how, PATH, script] of paths)
      for (const [why, args, env] of cases)
        // CODING_SH_HOOK_REEXEC: sh and dash stay themselves (no move to /bin/bash).
        for (const self of [{}, { CODING_SH_HOOK_REEXEC: "1" }] as Record<string, string>[])
          for (const echo of ["", "flag", "env"]) {
            // Two arguments make --echo-continue the third; a --reply is hook.mjs's to check and print.
            if (echo && args.includes("--reply")) continue;
            if (echo === "flag" && args.length < 2) continue;
            const argv = [script, ...args];
            const childEnv: Record<string, string> = { PATH, NODE_LOG, CODING_SH_HOME: h, ...env, ...self };
            if (echo === "flag") argv.push("--echo-continue");
            if (echo === "env") childEnv.CODING_SH_ECHO_CONTINUE = "1";
            const r = spawnSync("/bin/sh", argv, { input: '{"session_id":"s1","cwd":"/work/demo"}', cwd: dirname(notDir), env: childEnv, encoding: "utf8", timeout: 10_000 });
            assert.deepEqual({ code: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr }, { code: 0, signal: null, stdout: echo ? '{"continue":true}\n' : "", stderr: "" }, `${how}; ${why}; echo: ${echo || "none"}; ${JSON.stringify(self)}`);
          }
    // Nothing ran hook.mjs, so nothing was captured or logged.
    assert.equal(existsSync(join(h, "spool")), false);
  });

  test("a call handed to hook.mjs records the pid and ppid of the hook process, and replies once", () => {
    const h = freshHome();
    nodeStarts();
    const r = spawnSync("/bin/sh", [HOOK_SH, "claude-code", "Stop", "--echo-continue"], { input: '{"session_id":"s1"}', env: { PATH: SH_PATH, NODE_LOG, CODING_SH_HOME: h, CODING_SH_RUN_ID: "r1", CODING_SH_TRIAL: "2", CODING_SH_SCOPE: "eval-suite" }, encoding: "utf8" });
    assert.deepEqual({ code: r.status, stdout: r.stdout, stderr: r.stderr }, { code: 0, stdout: '{"continue":true}\n', stderr: "" });
    assert.equal(nodeStarts(), 1);
    const [line, ...rest] = readLines(h, "claude-code");
    assert.equal(rest.length, 0);
    assert.deepEqual({ runId: line?.runId, trial: line?.trial, scope: line?.scope, pid: line?.pid, ppid: line?.ppid }, { runId: "r1", trial: true, scope: "eval-suite", pid: r.pid, ppid: process.pid });
  });

  test("CODING_SH_TRIAL and CODING_SH_SCOPE alone hand off to hook.mjs so the shell fast path never drops them", () => {
    const h = freshHome();
    nodeStarts();
    const r1 = spawnSync("/bin/sh", [HOOK_SH, "claude-code", "PostToolUse"], { input: '{"session_id":"s-t"}', env: { PATH: SH_PATH, NODE_LOG, CODING_SH_HOME: h, CODING_SH_TRIAL: "1" }, encoding: "utf8" });
    const r2 = spawnSync("/bin/sh", [HOOK_SH, "claude-code", "PostToolUse"], { input: '{"session_id":"s-s"}', env: { PATH: SH_PATH, NODE_LOG, CODING_SH_HOME: h, CODING_SH_SCOPE: "fleet-a" }, encoding: "utf8" });
    assert.equal(r1.status, 0);
    assert.equal(r2.status, 0);
    assert.equal(nodeStarts(), 2);
    const lines = readLines(h, "claude-code");
    assert.equal(lines.length, 2);
    assert.equal(lines[0]!.trial, true);
    assert.equal(lines[0]!.scope, undefined);
    assert.equal(lines[1]!.trial, undefined);
    assert.equal(lines[1]!.scope, "fleet-a");
  });

  test("--reply={} (Antigravity's hooks) writes the line and prints {} itself, with no node on PATH", () => {
    const h = freshHome();
    const bin = tmp("csh-nonode-");
    for (const tool of ["cat", "date", "mkdir", "wc"]) symlinkSync(spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim(), join(bin, tool));
    const r = spawnSync("/bin/sh", [HOOK_SH, "antigravity", "PostToolUse", "--reply={}"], { input: '{"cwd":"/w","conversation_id":"c1"}', env: { PATH: bin, CODING_SH_HOME: h }, encoding: "utf8" });
    assert.deepEqual({ code: r.status, stdout: r.stdout, stderr: r.stderr }, { code: 0, stdout: "{}\n", stderr: "" });
    assert.deepEqual(readLines(h, "antigravity").map((l) => [l.event, l.raw]), [["PostToolUse", { cwd: "/w", conversation_id: "c1" }]]);
    // Paused and with node gone: still the reply.
    const r2 = spawnSync("/bin/sh", [HOOK_SH, "antigravity", "Stop", "--reply={}"], { input: "{}", env: { PATH: bin, CODING_SH_HOME: h, CODING_SH_DISABLE: "1" }, encoding: "utf8" });
    assert.deepEqual({ code: r2.status, stdout: r2.stdout }, { code: 0, stdout: "{}\n" });
  });

  /** CODING_SH_HOOK_REEXEC=v when v is set: the hook then stays in the shell it was started in. */
  const reexecEnv = (v: string): Record<string, string> => (v ? { CODING_SH_HOOK_REEXEC: v } : {});

  test("a paused call (CODING_SH_DISABLE) starts no node, and no cat where the shell reads stdin itself", () => {
    const h = freshHome();
    // PATH holds only a cat, a node and a mkdir that log their starts; the cat then runs the real one.
    const bin = tmp("csh-nocat-");
    const log = join(bin, "starts.log");
    const realCat = spawnSync("/bin/sh", ["-c", "command -v cat"], { encoding: "utf8" }).stdout.trim();
    for (const tool of ["cat", "node", "mkdir"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\necho ${tool} >> ${JSON.stringify(log)}\n${tool === "cat" ? `exec ${JSON.stringify(realCat)} "$@"` : "exit 1"}\n`);
      chmodSync(join(bin, tool), 0o755);
    }
    // Where /bin/sh is dash, the re-exec into bash is what reads stdin without cat;
    // with CODING_SH_HOOK_REEXEC set the hook stays in dash, which needs cat(1).
    const shReads = spawnSync("/bin/sh", ["-c", 'printf %s "${BASH_VERSION-}${ZSH_VERSION-}"'], { encoding: "utf8" }).stdout !== "";
    mkdirSync(join(h, "spool"), { recursive: true, mode: 0o700 });
    for (const reexec of ["", "1"]) {
      const r = spawnSync("/bin/sh", [HOOK_SH, "claude-code", "UserPromptSubmit", "--echo-continue"], { input: JSON.stringify({ session_id: "s-paused", prompt: "x".repeat(500) }), env: { PATH: bin, CODING_SH_HOME: h, CODING_SH_DISABLE: "1", ...reexecEnv(reexec) }, encoding: "utf8" });
      assert.deepEqual({ code: r.status, stdout: r.stdout }, { code: 0, stdout: '{"continue":true}\n' });
    }
    assert.equal(existsSync(log) ? readFileSync(log, "utf8") : "", shReads ? "" : "cat\n");
    assert.equal(readFileSync(join(h, "spool", "disabled-sessions"), "utf8"), "s-paused\ns-paused\n");
    assert.deepEqual(readLines(h, "claude-code"), []);
  });

  test("--echo-continue to a reader that is gone (SIGPIPE) still exits 0", async () => {
    const h = freshHome();
    for (const reexec of ["", "1"]) {
      const child = spawn("/bin/sh", [HOOK_SH, "claude-code", "Stop", "--echo-continue"], { env: { PATH: SH_PATH, NODE_LOG, CODING_SH_HOME: h, ...reexecEnv(reexec) }, stdio: ["pipe", "pipe", "ignore"] });
      // The reader goes before the hook has its payload, so its reply meets a pipe with no reader.
      child.stdout!.destroy();
      child.stdin!.end('{"session_id":"s"}');
      const [code, signal] = await new Promise<[number | null, string | null]>((res) => child.on("close", (c, s) => res([c, s])));
      assert.deepEqual({ code, signal }, { code: 0, signal: null }, `reexec=${reexec}`);
    }
    assert.equal(readLines(h, "claude-code").length, 2);
  });

  test("a stale exported EPOCHREALTIME (a shell without its own) is not taken for the time", () => {
    const h = freshHome();
    const before = Date.now();
    for (const reexec of ["", "1"]) assert.equal(runHook_sh(["claude-code", `Stop${reexec}`], "{}", { CODING_SH_HOME: h, EPOCHREALTIME: "123.456", ...reexecEnv(reexec) }).code, 0);
    const lines = readLines(h, "claude-code");
    assert.equal(lines.length, 2);
    for (const l of lines) assert.ok(l.ts >= before - 1 && l.ts <= Date.now() + 1, `${l.event} ts ${l.ts}`);
  });

  test("a cwd inside a nested object (tool_input.cwd) is not taken for the session's", () => {
    const h = freshHome();
    const cwd = tmp("csh-nestcwd-");
    assert.equal(runHook_sh(["claude-code", "PreToolUse"], JSON.stringify({ session_id: "s", tool_input: { cwd: "/nested" } }), { CODING_SH_HOME: h }, cwd).code, 0);
    const [line] = readLines(h, "claude-code");
    assert.equal(line!.cwd, realpathSync(cwd));
    assert.deepEqual(line!.raw, { session_id: "s", tool_input: { cwd: "/nested" } });
  });

  test("a payload whose braces do not pair up ({\"a\":1}}) goes to a side file, so the day file stays valid JSON lines", () => {
    const h = freshHome();
    for (const [event, text] of [["e1", '{"a":1}}'], ["e2", '{"a":[1}'], ["e3", '{"a":"}"}']]) assert.equal(runHook_sh(["claude-code", event!], text, { CODING_SH_HOME: h }).code, 0);
    const dir = join(h, "spool", "claude-code");
    const text = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(dir, f), "utf8")).join("");
    const lines = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as SpoolLine);
    const byEvent = new Map(lines.map((l) => [l.event, l]));
    assert.deepEqual(resolveRaw(byEvent.get("e1")!), '{"a":1}}');
    assert.deepEqual(resolveRaw(byEvent.get("e2")!), '{"a":[1}');
    // A brace inside a string is counted too: it moves to a side file, and still reads back as the payload.
    assert.deepEqual(resolveRaw(byEvent.get("e3")!), { a: "}" });
  });
});

describe("hook.mjs", () => {
  test("does no git work: in a repo, no event touches .git or records a git field (ingest reads HEAD from the reflog)", () => {
    const h = freshHome();
    const repo = makeRepo({ "a.txt": "a\n" });
    mkdirSync(join(repo, "sub"));
    // Preloaded into the hook: logs every fs call on a path inside a .git dir, then the hook runs as usual.
    const dir = tmp("csh-fstrace-");
    const tracer = join(dir, "trace.mjs");
    const log = join(dir, "touched.log");
    writeFileSync(
      tracer,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const touched = [];
const inGit = (p) => /(^|[\\\\/])\\.git([\\\\/]|$)/.test(p instanceof URL ? p.pathname : String(p));
const wrap = (name, f) => function (p, ...rest) { if (typeof p === "string" || p instanceof URL) { if (inGit(p)) touched.push(name + " " + p); } return f.call(this, p, ...rest); };
for (const name of ["openSync", "statSync", "lstatSync", "readFileSync", "existsSync", "accessSync", "readdirSync", "readlinkSync", "opendirSync"]) fs[name] = wrap(name, fs[name]);
const realpath = fs.realpathSync;
fs.realpathSync = wrap("realpathSync", realpath);
fs.realpathSync.native = wrap("realpathSync.native", realpath.native);
syncBuiltinESMExports();
const write = fs.appendFileSync;
process.on("exit", () => write(${JSON.stringify(log)}, touched.map((t) => t + "\\n").join("")));
`,
    );
    // Devin CLI runs these hooks too: the hook then reads Devin's hook files up to DEVIN_PROJECT_DIR.
    const devin = { DEVIN_PROJECT_DIR: repo, DEVIN_CONFIG_HOME: join(dir, "devin-config") };
    for (const extra of [{}, devin]) {
      for (const event of ["SessionStart", "UserPromptSubmit", "beforeSubmitPrompt", "PostToolUse"]) {
        const r = spawnSync(process.execPath, [...tsNodeArgs(), "--import", pathToFileURL(tracer).href, HOOK_TS, "claude-code", event], {
          input: JSON.stringify({ session_id: "s1", hook_event_name: event, cwd: join(repo, "sub") }),
          env: { ...process.env, CODING_SH_HOME: h, CODING_SH_NO_AUTO_INGEST: "1", CODING_SH_NO_PROXY_AUTOSTART: "1", ...extra },
          encoding: "utf8",
        });
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, "");
      }
    }
    assert.ok(existsSync(log), "the fs tracer ran");
    assert.equal(readFileSync(log, "utf8"), "", "the hook touched .git");
    const lines = [...readLines(h, "claude-code"), ...readLines(h, "devin")];
    assert.deepEqual(lines.map((l) => l.agent), [...Array(4).fill("claude-code"), ...Array(4).fill("devin")]);
    assert.deepEqual(lines.filter((l) => "git" in l), []);
  });

  test("no module the hook loads names .git, packed-refs or the git binary", () => {
    // The hook's static import graph (type-only imports are erased and skipped).
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/^import\s+(?!type\s)[^;]*?from\s+"(\.{1,2}\/[^"]+)"/gm)) walk(join(file, "..", m[1]!));
    };
    walk(HOOK_TS);
    assert.ok(seen.size > 3, [...seen].join(", "));
    for (const file of seen) {
      const src = readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, ""); // comments may say "no git work"
      assert.doesNotMatch(src, /["'`/\\]\.git\b|packed-refs|githead|["'`]git["'`]/, file);
    }
    // The redaction rules and the TOML parser load only for a payload that may hold a secret
    // (spool/gate.ts), so most hook runs skip them.
    const loaded = [...seen].map((f) => f.slice(PKG_ROOT.length + 1).replace(/\\/g, "/"));
    for (const lazy of ["src/core/redact.ts", "src/core/toml.ts", "src/spool/redact.ts"]) assert.ok(!loaded.includes(lazy), `${lazy} is loaded by every hook run: ${loaded.join(", ")}`);
    assert.ok(loaded.includes("src/spool/gate.ts"), loaded.join(", "));
  });

  test("processes appending to the shared day file at the same time never interleave lines", async () => {
    const h = freshHome();
    const writers = 8;
    const each = 100;
    const start = Date.now() + 1500; // every writer starts its loop at the same moment
    const script = `
      const { appendSpool } = await import(${JSON.stringify(pathToFileURL(join(PKG_ROOT, "src", "spool", "write.ts")).href)});
      const { spoolLineRedactor } = await import(${JSON.stringify(pathToFileURL(join(PKG_ROOT, "src", "spool", "redact.ts")).href)});
      const redact = spoolLineRedactor(process.env);
      while (Date.now() < ${start});
      const w = Number(process.argv[1]);
      for (let i = 0; i < ${each}; i++)
        appendSpool({ v: 0, agent: "fake", event: "w" + w + "-" + i, ts: ${Date.UTC(2026, 0, 2)}, pid: process.pid, cwd: "/c", raw: { data: String(w).repeat(i % 2 ? 200 + ((i * 37) % 700) : 5_000 + ((i * 7919) % 120_000)) } }, process.env, { redact });
    `;
    await Promise.all(
      Array.from({ length: writers }, (_, w) =>
        new Promise<void>((resolve, reject) => {
          const c = spawn(process.execPath, [...tsNodeArgs(), "--input-type=module", "-e", script, String(w)], { env: { ...process.env, CODING_SH_HOME: h }, stdio: ["ignore", "ignore", "pipe"] });
          let err = "";
          c.stderr.on("data", (d) => (err += d));
          c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}: ${err}`))));
        }),
      ),
    );
    // Odd lines are inline, even ones (over 1024 bytes) name a side file in raw/.
    for (const f of readdirSync(join(h, "spool", "fake"))) assert.match(f, /^(2026-01-02(\.\d+)?\.jsonl|raw)$/);
    const lines = readLines(h, "fake"); // JSON.parse throws on an interleaved line
    assert.equal(lines.length, writers * each);
    assert.equal(new Set(lines.map((l) => l.event)).size, writers * each);
    for (const l of lines) assert.equal((resolveRaw(l) as { data: string }).data[0], l.event.slice(1, l.event.indexOf("-")));
  });
});

describe("appendSpool", () => {
  test("writes one file per UTC day for every writer, honors disable, offloads big raw objects", () => {
    const env = { ...process.env, CODING_SH_HOME: freshHome() };
    const base: SpoolLine = { v: 0, agent: "wrapper", event: "session.start", ts: Date.UTC(2026, 0, 2, 3), pid: 4242, cwd: "/r", raw: { a: 1 } };
    const f = appendSpool(base, env, R(env));
    assert.equal(f, spoolFile("wrapper", base.ts, env));
    assert.ok(f?.endsWith("2026-01-02.jsonl"));
    assert.equal(appendSpool({ ...base, event: "session.end", pid: 4343 }, env, R(env)), f, "another process, same file");
    const lines = readFileSync(f!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.event), ["session.start", "session.end"]);
    assert.equal(appendSpool(base, { ...env, CODING_SH_DISABLE: "1" }, R(env)), undefined);
    const bigRaw = { patch: "+".repeat(MAX_INLINE_LINE_BYTES) };
    appendSpool({ ...base, event: "big", raw: bigRaw }, env, R(env));
    const last = JSON.parse(readFileSync(f!, "utf8").trim().split("\n").pop()!) as SpoolLine;
    assert.ok(last.rawFile);
    assert.deepEqual(resolveRaw(last), bigRaw);
  });

  test("a failed append leaves no raw side file behind", () => {
    const env = { ...process.env, CODING_SH_HOME: freshHome() };
    const line: SpoolLine = { v: 0, agent: "fake", event: "PostToolUse", ts: Date.now(), pid: 777, cwd: "/r", raw: null };
    mkdirSync(spoolFile("fake", line.ts, env), { recursive: true }); // the append fails (EISDIR, like ENOSPC)
    const big = JSON.stringify({ secret: "sk-live-" + "A".repeat(MAX_INLINE_LINE_BYTES) });
    assert.throws(() => appendSpool({ ...line, raw: JSON.parse(big) }, env, { rawText: big, ...R(env) }), { code: "EISDIR" });
    const rawDir = join(env.CODING_SH_HOME, "spool", "fake", "raw");
    assert.deepEqual(existsSync(rawDir) ? readdirSync(rawDir) : [], [], "payload not orphaned");
  });

  test("a payload too long to inline goes to a side file even when redaction makes it short enough", () => {
    const env = { ...process.env, CODING_SH_HOME: freshHome() };
    // The hook leaves a payload over MAX_INLINE_LINE_BYTES unparsed: no raw, and the text in rawText.
    const key = ["gh", "p_", "R4nd0mT0k3nV4lu3xQ9zLm2Wp8Ks5Yt7Hc1D"].join("");
    const head = `{"prompt":"${key} `;
    const text = head + "x".repeat(MAX_INLINE_LINE_BYTES + 1 - head.length - 2) + '"}';
    assert.equal(Buffer.byteLength(text), MAX_INLINE_LINE_BYTES + 1);
    const line: SpoolLine = { v: 0, agent: "fake", event: "UserPromptSubmit", ts: Date.now(), pid: 778, cwd: "/r", raw: undefined };
    const f = appendSpool(line, env, { rawText: text, ...R(env) })!;
    const last = JSON.parse(readFileSync(f, "utf8").trim().split("\n").pop()!) as SpoolLine;
    assert.deepEqual(last.redactions, { "github-token": 1 });
    assert.ok(last.rawFile, "the payload is not dropped");
    assert.deepEqual(resolveRaw(last), JSON.parse(text.replace(key, "[redacted:github-token]")));
  });

  test("starts on a fresh line after a torn fragment, so the fragment cannot swallow the new line", () => {
    const env = { ...process.env, CODING_SH_HOME: freshHome() };
    const base: SpoolLine = { v: 0, agent: "fake", event: "Stop", ts: Date.now(), pid: 555, cwd: "/r", raw: { a: 1 } };
    const f = spoolFile("fake", base.ts, env);
    mkdirSync(join(f, ".."), { recursive: true });
    appendFileSync(f, JSON.stringify(base) + "\n" + JSON.stringify(base).slice(0, 30)); // partial write (ENOSPC)
    appendSpool({ ...base, event: "UserPromptSubmit" }, env, R(env));
    const lines = readFileSync(f, "utf8").split("\n");
    assert.equal(lines.length, 4);
    assert.equal(lines[1], JSON.stringify(base).slice(0, 30), "fragment isolated on its own line");
    assert.equal((JSON.parse(lines[2]!) as SpoolLine).event, "UserPromptSubmit");
    assert.equal(lines[3], "");
  });

  test("a day file at the size cap is left alone: the day continues in <day>.1.jsonl, then <day>.2.jsonl", () => {
    const env = { ...process.env, CODING_SH_HOME: freshHome() };
    const base: SpoolLine = { v: 0, agent: "fake", event: "PostToolUse", ts: Date.UTC(2026, 0, 2, 3), pid: 1, cwd: "/r", raw: { a: 1 } };
    const first = appendSpool(base, env, R(env))!;
    assert.ok(first.endsWith("2026-01-02.jsonl"));
    truncateSync(first, SPOOL_FILE_CAP); // sparse: no 64 MB written
    const second = appendSpool({ ...base, event: "Stop" }, env, R(env))!;
    assert.ok(second.endsWith("2026-01-02.1.jsonl"), second);
    assert.equal(statSync(first).size, SPOOL_FILE_CAP, "the full file is not appended to");
    assert.equal(appendSpool({ ...base, event: "Stop2" }, env, R(env)), second);
    truncateSync(second, SPOOL_FILE_CAP + 10);
    assert.ok(appendSpool(base, env, R(env))!.endsWith("2026-01-02.2.jsonl"));
    assert.ok(appendSpool({ ...base, ts: Date.UTC(2026, 0, 3) }, env, R(env))!.endsWith("2026-01-03.jsonl"), "a new day starts a new file");
  });
});

describe("hook performance", () => {
  // Absolute times swing 10x under parallel test load, so the hook is measured against a
  // bare node start that reads the same stdin, in pairs run back to back, two ways:
  // - CPU time, as each process reports it at exit: waiting for a core doesn't count, so
  //   it holds on a loaded runner. Hook/bare ≈ 1.2 on a laptop, idle or with every core
  //   busy. Windows counts it in 15.6 ms ticks, so it is summed over the pairs.
  // - Wall time, the median of the pairs' ratios: load at the moment of a pair stretches
  //   both its sides. Hook/bare ≈ 1.05 idle; under load it swings (0.8 to 1.9 on the desk).
  // A hook made 2x slower is about 2x on both, so passing either one is enough. One
  // re-measure absorbs a burst; a real regression fails both.
  test("bundled hook: 10 KB payload costs under 1.5x a bare node start", { timeout: 120_000 }, async () => {
    let script = HOOK_TS;
    try {
      script = await bundleHook(tmp("csh-bundle-"));
    } catch {
      // esbuild unavailable: measure the .ts source (slower: type stripping at startup)
    }
    const bundled = script.endsWith(".mjs");
    const h = freshHome();
    const payload = JSON.stringify({ cwd: "/p", session_id: "s", tool_response: "z".repeat(10_000) });
    // Preloaded into both: at exit, the process's own CPU time (user + system, since it started) on stderr.
    const reporter = join(tmp("csh-cpu-"), "cpu.cjs");
    writeFileSync(reporter, `process.on("exit", () => { const u = process.resourceUsage(); require("node:fs").writeSync(2, "\\ncpu-us:" + (u.userCPUTime + u.systemCPUTime) + "\\n"); });\n`);
    const env = { ...process.env, CODING_SH_HOME: h };
    const nodeArgs = bundled ? [] : tsNodeArgs();
    // Wall ms of one run; its CPU ms goes on `cpu`.
    const run = (args: string[], cpu: number[]) => {
      let r: ReturnType<typeof spawnSync> | undefined;
      const ms = timeMs(() => (r = spawnSync(process.execPath, ["-r", reporter, ...args], { input: payload, env, encoding: "utf8" })));
      assert.equal(r!.status, 0, String(r!.stderr));
      const used = /cpu-us:(\d+)/.exec(String(r!.stderr));
      assert.ok(used, `no CPU time reported: ${String(r!.stderr)}`);
      cpu.push(Number(used[1]) / 1000);
      return ms;
    };
    const hookArgs = [...nodeArgs, script, "claude-code", "PostToolUse"];
    const bareArgs = ["-e", "process.stdin.resume()"];
    run([...nodeArgs, script, "claude-code", "warmup"], []); // warms the OS file cache only
    run(bareArgs, []);
    const PAIRS = 15;
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const measure = () => {
      const hookCpu: number[] = [];
      const bareCpu: number[] = [];
      const wall = pairedRatio(() => run(hookArgs, hookCpu), () => run(bareArgs, bareCpu), PAIRS);
      const cpu = sum(hookCpu) / sum(bareCpu);
      const text = `CPU ${cpu.toFixed(2)}x (medians ${median(hookCpu).toFixed(1)} and ${median(bareCpu).toFixed(1)} ms), wall ${wall.ratio.toFixed(2)}x (medians ${median(wall.a).toFixed(1)} and ${median(wall.b).toFixed(1)} ms)`;
      return { ratio: Math.min(cpu, wall.ratio), text };
    };
    const limit = bundled ? 1.5 : 3; // .ts source pays for type stripping
    let m = measure();
    const first = m;
    if (m.ratio >= limit) m = measure();
    console.log(`# hook (${bundled ? "bundled" : "ts source"}) against a bare node start over ${PAIRS} pairs: ${m.text}${m === first ? "" : ` (first try: ${first.text})`}`);
    assert.ok(m.ratio < limit, `hook against a bare node start over ${PAIRS} pairs: ${m.text}; limit ${limit}x on either`);
    assert.equal(readLines(h, "claude-code").length, 1 + (m === first ? 1 : 2) * PAIRS);
  });

  test("bundled hook loads no built-in module that a bare node start does not, whatever the payload", async () => {
    // Which modules a call loads, not how long it takes, so it holds on a loaded machine. An
    // import of node:fs loaded Node's stream modules (stream, stream/promises, string_decoder) on
    // every call, and an import of node:os came with ../core/paths.ts (src/spool/hook.ts says why).
    const script = await bundleHook(tmp("csh-bundle-"));
    const dir = tmp("csh-loaded-");
    // Preloaded into each run: at exit, the modules Node loaded, on stderr.
    const reporter = join(dir, "loaded.cjs");
    writeFileSync(reporter, `process.on("exit", () => require("node:fs").writeSync(2, "\\nloaded:" + JSON.stringify(process.moduleLoadList) + "\\n"));\n`);
    const bare = join(dir, "bare.mjs");
    writeFileSync(bare, "");
    const h = freshHome();
    /** The public built-in modules (fs, stream, os, ...) a run loaded. */
    const loaded = (args: string[], input?: string, extra: Record<string, string> = {}): string[] => {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, CODING_SH_HOME: h, ...extra };
      // A session end looks at the ingest lock and for cli-path, a session start for proxy-installs.json.
      delete env.CODING_SH_NO_AUTO_INGEST;
      delete env.CODING_SH_NO_PROXY_AUTOSTART;
      delete env.NODE_OPTIONS;
      const r = spawnSync(process.execPath, ["-r", reporter, ...args], { input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const m = /\nloaded:(\[.*\])\n/.exec(r.stderr);
      assert.ok(m, `no module list reported: ${r.stderr}`);
      const names = (JSON.parse(m[1]!) as string[]).flatMap((e) => (e.startsWith("NativeModule ") ? [e.slice("NativeModule ".length)] : []));
      return names.filter((n) => builtinModules.includes(n));
    };
    const base = loaded([bare]);
    assert.ok(base.includes("fs"), base.join(", "));
    const project = tmp("csh-devinproj-");
    mkdirSync(join(project, ".devin"));
    writeFileSync(join(project, ".devin", "config.json"), '{"hooks":{}}');
    const cases: [event: string, payload: object, extra?: Record<string, string>][] = [
      ["PostToolUse", { session_id: "s", cwd: "/w", tool_name: "Read" }],
      ["PostToolUse", { session_id: "s", cwd: "/w", tool_response: "z".repeat(10_000) }], // a side file
      ["PostToolUse", { session_id: "s", cwd: "/w", tool_input: { command: `curl -H 'x-api-key: ${["sk", "ant", "api03", "Q7x".repeat(30)].join("-")}' https://example.invalid` } }], // the redaction rules
      ["SessionStart", { session_id: "s", cwd: "/w", source: "startup" }],
      ["Stop", { session_id: "s", cwd: "/w" }],
      ["PostToolUse", { session_id: "s", hook_event_name: "PostToolUse", cwd: project }, { DEVIN_PROJECT_DIR: project, DEVIN_CONFIG_HOME: join(dir, "devin") }],
    ];
    for (const [event, payload, extra] of cases) {
      const more = loaded([script, "claude-code", event], JSON.stringify(payload), extra).filter((n) => !base.includes(n));
      assert.deepEqual(more, [], `${event} ${JSON.stringify(payload).slice(0, 80)}`);
    }
    // Each case took its path: a side file, the redaction rules, the ingest lock, Devin's hook files.
    const lines = [...readLines(h, "claude-code"), ...readLines(h, "devin")];
    assert.deepEqual(lines.map((l) => l.agent), [...Array(cases.length - 1).fill("claude-code"), "devin"]);
    assert.ok(lines.some((l) => l.rawFile), "a payload went to a side file");
    assert.ok(lines.some((l) => JSON.stringify(l).includes("[redacted:")), "the redaction rules ran");
    assert.ok(existsSync(join(h, "spool", ".ingest.pending")), "the session end touched the ingest marker");
  });
});

describe("hook on a node older than the package needs", () => {
  // Agents run hook.mjs with the first node on their PATH. A node before 22.3 (or 20.16) has no
  // process.getBuiltinModule, which the hook's modules call as they load; the preload takes it
  // away to stand in for one, and hook.mjs's banner (scripts/bundle.mjs) puts a require there.
  test("bundled hook still records each call, prints nothing and exits 0", async () => {
    const script = await bundleHook(tmp("csh-bundle-"));
    const preload = join(tmp("csh-oldnode-"), "no-getbuiltin.cjs");
    writeFileSync(preload, "delete process.getBuiltinModule;\n");
    const gone = spawnSync(process.execPath, ["-r", preload, "-p", "typeof process.getBuiltinModule"], { encoding: "utf8" });
    assert.equal(gone.stdout.trim(), "undefined", "the preload removes process.getBuiltinModule");
    const h = freshHome();
    const key = ["sk", "ant", "api03", "Q7x".repeat(30)].join("-");
    const payloads = [
      { session_id: "s", cwd: "/w", tool_name: "Read" },
      { session_id: "s", cwd: "/w", tool_response: "z".repeat(10_000) }, // a side file
      { session_id: "s", cwd: "/w", tool_input: { command: `curl -H 'x-api-key: ${key}' https://example.invalid` } }, // hook-redact.mjs
    ];
    for (const payload of payloads) {
      const r = spawnSync(process.execPath, ["-r", preload, script, "claude-code", "PostToolUse"], { input: JSON.stringify(payload), env: { ...withoutCallerEnv(process.env), CODING_SH_HOME: h }, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "");
      assert.equal(r.stderr, "");
    }
    const lines = readLines(h, "claude-code");
    assert.equal(lines.length, payloads.length);
    assert.ok(lines.some((l) => l.rawFile), "a payload went to a side file");
    assert.ok(lines.some((l) => JSON.stringify(l).includes("[redacted:")), "the redaction rules ran");
    assert.ok(!JSON.stringify(lines).includes(key), "the key is not in the spool");
    assert.equal(existsSync(join(h, "spool", "errors.log")), false, "nothing went to errors.log");
  });
});

void home;
