// The steps `coding.sh refine mine` prints when it finds no pattern rerun the command as typed,
// with one flag changed: a lower bar only when patterns sit below the user's, else a --since
// further back than theirs, and the agent seen in place of a missing one. Sessions about 40 days
// old sit outside the default 30d window, so a step that drops --since misses them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseSince } from "../../src/cli/args.ts";
import { lowerBar } from "../../src/cli/commands/refine-mine.ts";
import { cliCommand, widerSince } from "../../src/cli/next-steps.ts";
import { putSession, sessionEvents } from "../helpers-decision.ts";
import { CLI } from "../_cli.ts";

const DAY_MS = 86_400_000;
const root = realpathSync(mkdtempSync(join(tmpdir(), "csh-refine-mine-steps-")));
const home = join(root, "home");
const bare = join(root, "bare-home");
// Sessions with no pattern in them, and sessions that fail the same way on one day (a pattern below the default 3,2 bar).
const clean = join(root, "clean");
const noisy = join(root, "noisy");
const envFor = (h: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: h,
  USERPROFILE: h,
  LOCALAPPDATA: join(h, "AppData", "Local"),
  CODING_SH_HOME: join(h, ".coding.sh"),
  XDG_CONFIG_HOME: join(h, ".config"),
  XDG_DATA_HOME: join(h, ".local", "share"),
  CLAUDE_CONFIG_DIR: join(h, ".claude"),
  CODEX_HOME: join(h, ".codex"),
  NO_COLOR: "1",
  CODING_SH_NO_UPDATE_CHECK: "1",
  CODING_SH_NO_AUTO_INGEST: "1",
});
const env = envFor(home);
// A store with no session in it.
const emptyEnv = envFor(bare);

before(async () => {
  for (const h of [home, bare]) mkdirSync(join(h, "AppData", "Local"), { recursive: true });
  for (const d of [clean, noisy]) {
    mkdirSync(d);
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: d, env }).status, 0);
  }
  const { openContext } = await import("../../src/core/context.ts");
  const ctx = await openContext({ env, cwd: clean });
  try {
    for (const [i, agent] of ["claude-code", "codex", "codex"].entries()) {
      const startedAt = Date.now() - (40 + i) * DAY_MS;
      await putSession(ctx.index, sessionEvents(`clean-${i}`, { cwd: clean, startedAt, agent }, [["session.start", {}], ["user.message", { text: `Rename widget ${i}.` }], ["assistant.message", { text: "Done." }]]));
    }
    for (const k of [0, 1]) {
      const sid = `noisy-${k}`;
      await putSession(
        ctx.index,
        sessionEvents(sid, { cwd: noisy, startedAt: Date.now() - 40 * DAY_MS + k * 60_000 }, [
          ["session.start", {}],
          ["user.message", { text: `Build part ${k}.` }],
          ["tool.start", { tool: "Bash", toolUseId: `${sid}-a`, input: { command: "npm run build" } }],
          ["tool.end", { tool: "Bash", toolUseId: `${sid}-a`, ok: false, output: `src/b.ts(${k + 9},1): error TS2304: Cannot find name 'widget'.` }],
        ]),
      );
    }
  } finally {
    await ctx.close();
  }
});
after(() => rmSync(root, { recursive: true, force: true }));

function cli(e: NodeJS.ProcessEnv, cwd: string, args: readonly string[]) {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { cwd, env: e, encoding: "utf8", timeout: 120_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** The command under the step whose label starts with `label` (Output.next prints it on the next line). */
function step(stderr: string, label: string): string | undefined {
  const lines = stderr.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim().startsWith(label));
  return at === -1 ? undefined : lines[at + 1]?.trim();
}

interface Mined {
  analyzed: number;
  belowSupport: number;
  findings: unknown[];
}

describe("refine mine next steps with no pattern", () => {
  it("with nothing below the bar, offers no lower bar: it looks further back and keeps --min-support", () => {
    const args = ["refine", "mine", "--since", "60d", "--min-support", "2,1"];
    const doc = JSON.parse(cli(env, clean, [...args, "--json"]).stdout) as Mined;
    assert.deepEqual([doc.analyzed, doc.belowSupport, doc.findings.length], [3, 0, 0]);
    const r = cli(env, clean, args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /No pattern seen in 2\+ sessions over 1\+ days \(3 sessions since/);
    assert.doesNotMatch(r.stderr, /Lower the bar/);
    const wider = widerSince(parseSince("60d"));
    assert.equal(wider, "90d");
    assert.equal(step(r.stderr, "Look further back"), cliCommand(env, ["refine", "mine", "--min-support", "2,1", "--since", wider]));
    assert.equal(step(r.stderr, "Or look in every repo"), cliCommand(env, [...args, "--repo", "all"]));
  });

  it("with patterns below the default bar, lowers it to 2,1 and keeps --since, and the step finds them", () => {
    const r = cli(env, noisy, ["refine", "mine", "--since", "60d"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /No pattern seen in 3\+ sessions over 2\+ days \(2 sessions since/);
    const lower = step(r.stderr, "Lower the bar to see rarer patterns (1 below yours)");
    assert.equal(lower, cliCommand(env, ["refine", "mine", "--since", "60d", "--min-support", "2,1"]));
    assert.equal(step(r.stderr, "Look further back"), undefined);

    const again = JSON.parse(cli(env, noisy, ["refine", "mine", "--since", "60d", "--min-support", "2,1", "--json"]).stdout) as Mined;
    assert.equal(again.findings.length, 1);
  });

  it("with no session of the agent given, the step names the agent seen and keeps --since", () => {
    const r = cli(env, clean, ["refine", "mine", "--since", "60d", "--agent", "codx"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /No session of codx since .*: the 3 sessions are codex \(2\), claude-code \(1\)/);
    assert.equal(step(r.stderr, "Mine the sessions of an agent seen here"), cliCommand(env, ["refine", "mine", "--since", "60d", "--agent", "codex"]));

    const again = JSON.parse(cli(env, clean, ["refine", "mine", "--since", "60d", "--agent", "codex", "--json"]).stdout) as Mined;
    assert.equal(again.analyzed, 2);
  });

  it("on an empty store with --repo all, looks further back than a long --since and names --repo all once", () => {
    const r = cli(emptyEnv, clean, ["refine", "mine", "--repo", "all", "--since", "365d"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /No pattern seen in 3\+ sessions over 2\+ days \(0 sessions since/);
    const back = step(r.stderr, "Look further back");
    assert.equal(back, cliCommand(emptyEnv, ["refine", "mine", "--repo", "all", "--since", "730d"]));
    assert.equal(back!.split("--repo").length, 2, back);
    assert.equal(step(r.stderr, "Or look in every repo"), undefined);
    assert.doesNotMatch(r.stderr, /Lower the bar/);
  });

  it("run in-process with no command line, the step is the command built from its flags", async () => {
    const { refineMine } = await import("../../src/cli/commands/refine-mine.ts");
    const { Output } = await import("../../src/cli/output.ts");
    let err = "";
    const out = new Output({ env, noColor: true, stdout: { write: () => true }, stderr: { write: (s: string) => ((err += s), true) } });
    const code = await refineMine({ action: "mine", flags: { since: "60d", "min-support": "2,1", limit: 5, agent: ["codx"] }, positionals: [], rest: [], out, env, cwd: clean, debug: false, signal: new AbortController().signal });
    assert.equal(code, 0, err);
    assert.equal(step(err, "Mine the sessions of an agent seen here"), cliCommand(env, ["refine", "mine", "--since", "60d", "--min-support", "2,1", "--limit", "5", "--agent", "codex"]));
  });

  it("a lower bar asks for 2 sessions on 1 day, then 1 session", () => {
    assert.equal(lowerBar({ sessions: 3, days: 2 }), "2,1");
    assert.equal(lowerBar({ sessions: 5, days: 1 }), "2,1");
    assert.equal(lowerBar({ sessions: 2, days: 3 }), "2,1");
    assert.equal(lowerBar({ sessions: 1, days: 3 }), "1,1");
    assert.equal(lowerBar({ sessions: 2, days: 1 }), "1,1");
  });
});
