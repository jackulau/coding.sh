// The step eval candidates prints drafts the sessions it listed. eval init --sessions drafts only
// failed or flagged sessions, so a list with an unflagged session names each one with --session,
// and a --flagged list keeps --sessions with the --since and --limit it was given.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { parseArgs } from "../../src/cli/args.ts";
import * as evalCmd from "../../src/cli/commands/eval.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { findCommand } from "../../src/cli/registry.ts";
import type { AgentEvent } from "../../src/core/types.ts";
import { mkSession, runCmd, sandbox, shellWords, type Ran, type Sandbox } from "./_cmd.ts";

let seq = 0;

/** A session that asked once, ran pytest (failed, then passed) and edited src/app.py, in `root` at `head`. */
function events(id: string, root: string, head: string): AgentEvent[] {
  const ev = (kind: AgentEvent["kind"], payload: Record<string, unknown>, extra: Partial<AgentEvent> = {}): AgentEvent => ({ id: `${id}-${++seq}`, v: 0, sessionId: id, ts: Date.now() - 60_000 + seq, agent: "claude-code", kind, payload, ...extra });
  return [
    ev("session.start", {}, { repo: { root, head } }),
    ev("user.message", { text: "make the parser accept empty lines" }),
    ev("tool.start", { tool: "Bash", toolUseId: `${id}-t1`, input: { command: "pytest -q 2>&1 | tail -5" } }),
    ev("tool.end", { tool: "Bash", toolUseId: `${id}-t1`, ok: false }),
    ev("tool.start", { tool: "Edit", toolUseId: `${id}-t2`, input: { file_path: join(root, "src", "app.py") } }),
    ev("tool.start", { tool: "Bash", toolUseId: `${id}-t3`, input: { command: "pytest -q" } }),
    ev("tool.end", { tool: "Bash", toolUseId: `${id}-t3`, ok: true }),
  ];
}

/** The command under the step's label. */
function step(r: Ran, label: RegExp): string {
  const m = new RegExp(`${label.source}:\\n\\s+(.+)`).exec(r.stderr);
  assert.ok(m, r.stderr);
  return m[1]!.trim();
}

const INIT_FLAGS = findCommand("eval")!.actions!.find((a) => a.name === "init")!.flags!;

describe("the eval init step after eval candidates drafts the sessions it listed", () => {
  let sb: Sandbox;
  let root: string;
  before(async () => {
    // A POSIX shell, so shellWords reads the printed step as the shell would on every platform.
    sb = sandbox({ SHELL: "/bin/sh" });
    // A repo with one commit: eval init drafts a task from the start state it records.
    root = join(sb.root, "project");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "app.py"), "print(1)\n");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "start");
    const head = git("rev-parse", "HEAD");
    const now = Date.now();
    const at = { repo: { root, head }, stats: { filesChanged: 1 } };
    await sb.seed(
      [mkSession("flagged", now - 2000, { ...at, flags: ["premature-completion"] }), mkSession("plain", now - 1000, { ...at, flags: [] })],
      [...events("flagged", root, head), ...events("plain", root, head)],
    );
  });
  after(() => sb.cleanup());

  /** Runs a printed `coding.sh eval init ...` step as the CLI parses it; the ids of the sessions it drafted. */
  async function drafted(line: string, name: string): Promise<string[]> {
    const [bin, ...words] = shellWords(line);
    assert.equal(bin, "coding.sh", line);
    assert.deepEqual(words.slice(0, 2), ["eval", "init"], line);
    const parsed = parseArgs([...words.slice(2), name], INIT_FLAGS, { maxPositionals: 1 });
    const r = await runCmd(evalCmd, sb, { action: "init", flags: parsed.flags, positionals: parsed.positionals, json: true, cwd: root });
    assert.equal(r.error, undefined, `${line}: ${r.error?.message}`);
    return r.json.tasks.map((t: { sessionId: string }) => t.sessionId);
  }

  test("an unflagged list names each listed session, in the order the rows print", async () => {
    const r = await runCmd(evalCmd, sb, { action: "candidates", cwd: root });
    assert.equal(r.error, undefined, String(r.error?.message));
    const rows = [...r.stdout.matchAll(/^ ?\d+\. +-?\d+ {2}(\S+)/gm)].map((m) => m[1]!);
    assert.deepEqual(rows, ["flagged", "plain"], r.stdout);
    const line = step(r, /Turn these 2 sessions into a suite/);
    assert.equal(line, cliCommand(sb.env, ["eval", "init", "--session", "flagged", "--session", "plain"]));
    assert.deepEqual(await drafted(line, "listed"), rows, "the step drafts the sessions the rows list");
  });

  test("a --flagged list keeps --sessions with the window and limit it was given", async () => {
    const r = await runCmd(evalCmd, sb, { action: "candidates", flags: { flagged: true, since: "30d", limit: 1 }, cwd: root });
    assert.equal(r.error, undefined, String(r.error?.message));
    const rows = [...r.stdout.matchAll(/^ ?\d+\. +-?\d+ {2}(\S+)/gm)].map((m) => m[1]!);
    assert.deepEqual(rows, ["flagged"], r.stdout);
    const line = step(r, /Turn this session into a suite/);
    assert.equal(line, cliCommand(sb.env, ["eval", "init", "--sessions", "--since", "30d", "--limit", "1"]));
    assert.deepEqual(await drafted(line, "flagged-only"), rows, "eval init --sessions picks the same rows");
  });
});
