// The hook's session-end background ingest: when it starts, and when it stays out of the way.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { END_EVENT, kickIngest, type KickSpawner } from "../../src/spool/kick.ts";

let root = "";
let env: NodeJS.ProcessEnv = {};
let calls: { command: string; args: string[]; detached: boolean; stdio: string }[] = [];
const spawn: KickSpawner = (command, args, o) => {
  calls.push({ command, args, detached: o.detached, stdio: o.stdio });
  return { unref() {}, on() {} };
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "csh-kick-")));
  env = { HOME: root, CODING_SH_HOME: join(root, "data") };
  calls = [];
  mkdirSync(join(root, "data", "bin"), { recursive: true });
  mkdirSync(join(root, "data", "spool"), { recursive: true });
  writeFileSync(join(root, "cli.mjs"), "");
  writeFileSync(join(root, "data", "bin", "cli-path"), join(root, "cli.mjs") + "\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("kickIngest", () => {
  it("matches end-of-turn and end-of-session events across agents", () => {
    for (const e of ["Stop", "stop", "SessionEnd", "sessionEnd", "session.idle", "AfterAgent", "session_end"]) assert.ok(END_EVENT.test(e), e);
    for (const e of ["UserPromptSubmit", "PreToolUse", "SubagentStop", "sessionStart", "postToolUse"]) assert.ok(!END_EVENT.test(e), e);
  });

  it("starts a detached `cli.mjs ingest --background` on a session end", () => {
    assert.equal(kickIngest("Stop", env, spawn), join(root, "cli.mjs"));
    assert.deepEqual(calls, [{ command: process.execPath, args: [join(root, "cli.mjs"), "ingest", "--background"], detached: true, stdio: "ignore" }]);
  });

  it("does nothing for other events, eval trials, the opt-out, a held lock, or a missing CLI", () => {
    assert.equal(kickIngest("UserPromptSubmit", env, spawn), undefined);
    assert.equal(kickIngest("Stop", { ...env, CODING_SH_TRIAL: "1" }, spawn), undefined);
    assert.equal(kickIngest("Stop", { ...env, CODING_SH_RUN_ID: "run_1", CODING_SH_TRIAL: "1" }, spawn), undefined);
    assert.equal(kickIngest("Stop", { ...env, CODING_SH_NO_AUTO_INGEST: "1" }, spawn), undefined);
    writeFileSync(join(root, "data", "spool", ".ingest.lock"), "{}");
    assert.equal(kickIngest("Stop", env, spawn), undefined, "an ingest is already running");
    rmSync(join(root, "data", "spool", ".ingest.lock"));
    rmSync(join(root, "cli.mjs"));
    assert.equal(kickIngest("Stop", env, spawn), undefined, "pointer to a removed install");
    rmSync(join(root, "data", "bin", "cli-path"));
    assert.equal(kickIngest("Stop", env, spawn), undefined, "no pointer (init ran from source)");
    assert.deepEqual(calls, []);
  });

  it("fires for user fan-outs with CODING_SH_RUN_ID when CODING_SH_TRIAL is unset or falsy", () => {
    assert.equal(kickIngest("Stop", { ...env, CODING_SH_RUN_ID: "fleet-1" }, spawn), join(root, "cli.mjs"));
    assert.equal(kickIngest("Stop", { ...env, CODING_SH_RUN_ID: "fleet-1", CODING_SH_TRIAL: "0" }, spawn), join(root, "cli.mjs"));
    assert.equal(kickIngest("Stop", { ...env, CODING_SH_RUN_ID: "fleet-1", CODING_SH_TRIAL: "false" }, spawn), join(root, "cli.mjs"));
    assert.equal(kickIngest("Stop", { ...env, CODING_SH_RUN_ID: "fleet-1", CODING_SH_TRIAL: "  FALSE  " }, spawn), join(root, "cli.mjs"));
    assert.equal(calls.length, 4);
  });

  it("a lock left by a dead holder does not block the kick; a live holder's does", () => {
    const lock = join(root, "data", "spool", ".ingest.lock");
    // Crashed or SIGKILLed ingest, a day ago: provably stale.
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 999, host: hostname(), ts: Date.now() - 86_400_000 }));
    assert.equal(kickIngest("Stop", env, spawn), join(root, "cli.mjs"), "stale lock: spawned");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), ts: Date.now() }));
    assert.equal(kickIngest("Stop", env, spawn), undefined, "live holder: skipped");
    assert.equal(calls.length, 1);
  });

  it("leaves a wake-up marker for a running ingest whenever it would kick", () => {
    const marker = join(root, "data", "spool", ".ingest.pending");
    writeFileSync(join(root, "data", "spool", ".ingest.lock"), JSON.stringify({ pid: process.pid, host: hostname(), ts: Date.now() }));
    assert.equal(kickIngest("Stop", env, spawn), undefined);
    assert.ok(existsSync(marker), "marker set even though the kick was skipped");
    rmSync(marker);
    assert.equal(kickIngest("PreToolUse", env, spawn), undefined);
    assert.equal(existsSync(marker), false, "only end events wake an ingest");
  });

  it("a spawn that fails after it returns does not end the hook", () => {
    // spawn returns the child first and reports a failure (node gone after an upgrade) as an 'error' event.
    const children: EventEmitter[] = [];
    const failing: KickSpawner = () => {
      const child = Object.assign(new EventEmitter(), { unref() {} });
      children.push(child);
      return child;
    };
    assert.equal(kickIngest("Stop", env, failing), join(root, "cli.mjs"));
    assert.equal(children.length, 1);
    assert.doesNotThrow(() => children[0]!.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
  });
});
