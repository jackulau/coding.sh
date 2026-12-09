// `coding.sh gateway status` counts every tagged session, past the 1000 one read returns,
// and its next step keeps --gateway, so `--gateway cliproxyapi` leads to the usage queue read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { cliCommand } from "../../src/cli/next-steps.ts";
import type { Session } from "../../src/core/types.ts";
import { GATEWAY_AGENT } from "../../src/integrations/gateway/ids.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { CLI } from "../_cli.ts";

const TAGGED = 1002;
const FLAG = "gateway:cliproxyapi";

let root = "";
let home = "";
let env: NodeJS.ProcessEnv = {};

function session(id: string, agent: string, startedAt: number): Session {
  return { id, agent, startedAt, stats: { events: 1, turns: 1, toolCalls: 0, toolErrors: 0, filesChanged: 0 }, flags: [FLAG] };
}

before(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "csh-gw-status-")));
  home = join(root, "home");
  const data = join(home, ".coding.sh");
  mkdirSync(data, { recursive: true });
  // Only these variables: a shell's ANTHROPIC_BASE_URL or gateway key would show in the status.
  env = {
    HOME: home,
    USERPROFILE: home,
    CODING_SH_HOME: data,
    XDG_CONFIG_HOME: join(home, ".config"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    CODEX_HOME: join(root, "codex"),
    PATH: dirname(process.execPath),
    NO_COLOR: "1",
    SHELL: "/bin/sh",
    CODING_SH_NO_AUTO_INGEST: "1",
    CODING_SH_NO_UPDATE_CHECK: "1",
  };
  const index = await SqliteIndexStore.open(join(data, "index.db"));
  try {
    await index.migrate();
    const now = Date.now();
    for (let i = 0; i < TAGGED; i++) await index.upsertSession(session(`cx-${String(i).padStart(4, "0")}`, "codex", now - (i + 1) * 60_000));
    // A drained gateway trace with the same tag is not an agent session: status leaves it out.
    await index.upsertSession(session("gw-0", GATEWAY_AGENT, now));
  } finally {
    await index.close();
  }
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function cli(args: string[]): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env, cwd: home, encoding: "utf8", timeout: 60_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("coding.sh gateway status", () => {
  it("counts every tagged session and names --gateway in the next step", () => {
    const r = cli(["gateway", "status", "--gateway", "cliproxyapi"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, new RegExp(`${TAGGED} sessions tagged ${FLAG}`));
    const lines = r.stderr.split(/\r?\n/).map((l) => l.trim());
    assert.ok(lines.includes(cliCommand(env, ["gateway", "enrich", "--gateway", "cliproxyapi"])), r.stderr);
  });

  it("--json gives the full count", () => {
    const r = cli(["gateway", "status", "--gateway", "cliproxyapi", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const doc = JSON.parse(r.stdout) as { sessions: { tagged: number }; gateways: { id: string; sessions: number }[] };
    assert.equal(doc.sessions.tagged, TAGGED);
    assert.equal(doc.gateways.find((g) => g.id === "cliproxyapi")?.sessions, TAGGED);
  });

  it("without --gateway, the next step is plain gateway enrich", () => {
    const r = cli(["gateway", "status"]);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stderr.split(/\r?\n/).map((l) => l.trim());
    assert.ok(lines.includes(cliCommand(env, ["gateway", "enrich"])), r.stderr);
    assert.ok(!r.stderr.includes("enrich --gateway"), r.stderr);
  });
});
