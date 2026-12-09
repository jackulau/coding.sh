// `eval new` prints the first 5 draft notes, then says how many it left out and the command that
// shows them all; --json has every note. No model drafts these: a session with a follow-up prompt,
// a HEAD-only start, no end snapshot, a guessed verifier and setup, and a --hidden-test that matches
// nothing gets one note for each. Drafting it again adds a note that it updated the task.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { which } from "../../src/adapters/_shared/detect.ts";
import * as evalCmd from "../../src/cli/commands/eval.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import type { AgentEvent } from "../../src/core/types.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const gitBin = which("git");
const FIVE = "notes-five-0001";
const MANY = "notes-many-0002";

let seq = 0;
function ev(sessionId: string, kind: AgentEvent["kind"], payload: Record<string, unknown>, extra: Partial<AgentEvent> = {}): AgentEvent {
  return { id: `${sessionId}-${++seq}`, v: 0, sessionId, ts: 1_000 + seq, agent: "claude-code", kind, payload, ...extra };
}

/** The `!` lines a command printed on stderr, without the mark. */
const warnings = (stderr: string): string[] => stderr.split("\n").filter((l) => l.startsWith("! ")).map((l) => l.slice(2));

describe("eval new says how many draft notes it left out", { skip: !gitBin && "needs git" }, () => {
  let sb: Sandbox;
  before(async () => {
    sb = sandbox();
    const root = join(sb.root, "repo");
    mkdirSync(root, { recursive: true });
    // A test script and a lockfile: the verifier (npm test) and the setup (npm ci) are guessed.
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node test.js" } }));
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    writeFileSync(join(root, "test.js"), "process.exit(0);\n");
    const git = (...args: string[]) => execFileSync(gitBin!, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "start");
    // HEAD only, no end snapshot: the start is partial and there is no reference patch.
    const at = { repo: { root, head: git("rev-parse", "HEAD") } };
    const now = Date.now();
    const events: AgentEvent[] = [];
    for (const id of [FIVE, MANY]) {
      events.push(ev(id, "session.start", {}, at), ev(id, "user.message", { text: "make the report command print json" }), ev(id, "user.message", { text: "and keep the text output" }));
    }
    await sb.seed([mkSession(FIVE, now - 2000, at), mkSession(MANY, now - 1000, at)], events);
  });
  after(() => sb?.cleanup());

  test("5 notes: each printed, and no line about more", async () => {
    const r = await runCmd(evalCmd, sb, { action: "new", positionals: [FIVE] });
    assert.equal(r.code, 0, String(r.error?.message ?? r.stderr));
    const shown = warnings(r.stderr);
    assert.equal(shown.length, 5, r.stderr);
    assert.ok(shown.some((w) => w.startsWith("verifier guessed from manifest")), r.stderr);
    assert.ok(!/more note/.test(r.stderr), r.stderr);
  });

  test("6 or 7 notes: the first 5, then how many more and the command that writes them all", async () => {
    const draft = (json = false) => runCmd(evalCmd, sb, { action: "new", positionals: [MANY], flags: { "hidden-test": ["nope/**"] }, json });
    const first = await draft();
    assert.equal(first.code, 0, String(first.error?.message ?? first.stderr));
    const id = first.stdout.trim();
    const exportCmd = `${cliCommand(sb.env, ["eval", "export", id, "--out"])} <DIR>`;
    assert.equal(warnings(first.stderr).length, 6, first.stderr);
    assert.equal(warnings(first.stderr).at(-1), `… and 1 more note; ${exportCmd} writes all 6 to <DIR>/task.json (meta.notes)`);

    // Drafted again: one more note, that it updated the existing task.
    const again = await draft();
    assert.equal(again.code, 0, String(again.error?.message ?? again.stderr));
    const json = await draft(true);
    const notes = json.json.notes as string[];
    assert.equal(notes.length, 7, json.stdout);
    assert.match(notes[6]!, /^updated the existing task /);
    assert.deepEqual(warnings(again.stderr), [...notes.slice(0, 5), `… and 2 more notes; ${exportCmd} writes all 7 to <DIR>/task.json (meta.notes)`]);

    // The command it names writes every note.
    const dir = join(sb.root, "export");
    const exported = await runCmd(evalCmd, sb, { action: "export", positionals: [id], flags: { out: dir } });
    assert.equal(exported.code, 0, String(exported.error?.message ?? exported.stderr));
    assert.equal((JSON.parse(readFileSync(join(dir, "task.json"), "utf8")) as { meta: { notes: string[] } }).meta.notes.length, 7);
  });
});
