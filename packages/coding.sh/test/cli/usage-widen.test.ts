// usage on a window with no session: "Widen the window" reruns the command as typed, further back
// than its --since (90 days, or twice a window of 90 days or more), and keeps --by, --agent,
// --repo, --where and --cache. Run as printed, the step finds the older session.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import * as usage from "../../src/cli/commands/usage.ts";
import { cliCommand } from "../../src/cli/next-steps.ts";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { ok, seed, session } from "../query/_seed.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const DAY = 86_400_000;
const OLD = Date.now() - 200 * DAY;

/** The command printed under "Widen the window:" (Output.next); undefined when there is none. */
const widen = (stderr: string) => /\n {2}Widen the window:\r?\n {4}(.+?)\r?\n/.exec(stderr)?.[1];

describe("usage: the step after an empty window (CLI)", () => {
  let env: TmpEnv;
  before(async () => {
    env = tmpEnv();
    // One claude-code session 200 days back, tagged with a skill so --by skill has a row.
    await seed(env.dataHome, { sessions: [session("old-1", { startedAt: OLD, endedAt: OLD + 60_000, flags: ["skill:pdf"] })] });
  });
  after(() => env.restore());

  test("--by and --agent stay, and a short window widens to 90 days", () => {
    const r = ok(["usage", "--by", "model", "--agent", "claude-code", "--since", "7d"]);
    assert.match(r.stderr, /No sessions in this window/);
    assert.equal(widen(r.stderr), cliCommand(process.env, ["usage", "--by", "model", "--agent", "claude-code", "--since", "90d"]));
  });

  test("a window of 90 days or more doubles, and the step finds the older session", () => {
    const r = ok(["usage", "--since", "120d"]);
    assert.match(r.stderr, /No sessions in this window/);
    // --by was not typed: the step adds none.
    assert.equal(widen(r.stderr), cliCommand(process.env, ["usage", "--since", "240d"]));
    const doc = JSON.parse(ok(["usage", "--since", "240d", "--json"]).stdout) as { total: { sessions: number } };
    assert.equal(doc.total.sessions, 1);
  });

  test("--by skill: the attributed table keeps --by and --agent too", () => {
    const r = ok(["usage", "--by", "skill", "--agent", "claude-code", "--since", "7d"]);
    assert.match(r.stderr, /No sessions tagged skill:<name> in this window/);
    assert.equal(widen(r.stderr), cliCommand(process.env, ["usage", "--by", "skill", "--agent", "claude-code", "--since", "90d"]));
    const wider = ok(["usage", "--by", "skill", "--since", "120d", "--agent", "claude-code"]);
    assert.equal(widen(wider.stderr), cliCommand(process.env, ["usage", "--by", "skill", "--agent", "claude-code", "--since", "240d"]));
    const doc = JSON.parse(ok(["usage", "--by", "skill", "--agent", "claude-code", "--since", "240d", "--json"]).stdout) as { groups: { key: string }[] };
    assert.deepEqual(doc.groups.map((g) => g.key), ["pdf"]);
  });

  test("--since=7d is replaced, not repeated, and --repo and --where stay", () => {
    const r = ok(["usage", "--since=7d", "--by", "model", "--repo", "demo", "--where", "tool:Bash"]);
    assert.match(r.stderr, /No sessions in this window/);
    const step = widen(r.stderr);
    assert.equal(step, cliCommand(process.env, ["usage", "--by", "model", "--repo", "demo", "--where", "tool:Bash", "--since", "90d"]));
    assert.doesNotMatch(step ?? "", /--since=/);
  });
});

describe("usage: the step after an empty window (in-process, no command line)", () => {
  let sb: Sandbox;
  before(async () => {
    sb = sandbox();
    await sb.seed([mkSession("old-1", OLD)]);
  });
  after(() => sb.cleanup());

  test("the step is the command built from its flags", async () => {
    const r = await runCmd(usage, sb, { flags: { by: "model", agent: ["claude-code"], since: "7d", cache: true, where: "tool:Bash", limit: 5 } });
    assert.equal(r.error, undefined, String(r.error?.message));
    assert.match(r.stderr, /No sessions in this window/);
    assert.equal(widen(r.stderr), cliCommand(sb.env, ["usage", "--by", "model", "--agent", "claude-code", "--where", "tool:Bash", "--limit", "5", "--cache", "--since", "90d"]));
  });

  test("--baseline stays, and a window of 100 days widens to 200", async () => {
    const r = await runCmd(usage, sb, { flags: { baseline: true, since: "100d" } });
    assert.equal(r.error, undefined, String(r.error?.message));
    assert.equal(widen(r.stderr), cliCommand(sb.env, ["usage", "--baseline", "--since", "200d"]));
  });
});
