// `coding.sh search` says when --limit cut the matches, and prints the rerun that shows more:
// five sessions with two matching events each, so `-n 10` is exactly every match.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { putSession, sessionEvents } from "../helpers-decision.ts";
import { CLI } from "../_cli.ts";

let root = "";
let env: NodeJS.ProcessEnv = {};

function cli(...args: string[]) {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** The table's rows: every stdout line after the header. */
function rows(stdout: string): string[] {
  const lines = stdout.split("\n").filter((l) => l.trim());
  assert.match(lines[0] ?? "", /^SESSION\s+KIND\s+WHEN\s+MATCH/, stdout);
  return lines.slice(1);
}

interface Found {
  hits: { eventId: string }[];
  more?: boolean;
}

before(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "csh-search-limit-")));
  const home = join(root, "home");
  mkdirSync(home);
  env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODING_SH_HOME: join(home, ".coding.sh"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), NO_COLOR: "1", CODING_SH_NO_UPDATE_CHECK: "1" };
  const { openContext } = await import("../../src/core/context.ts");
  const ctx = await openContext({ env, cwd: root });
  try {
    for (let k = 1; k <= 5; k++) {
      const sid = `search-limit-${k}`;
      const steps: Parameters<typeof sessionEvents>[2] = [["session.start", {}], ["user.message", { text: `Run the build for package ${k}.` }], ["assistant.message", { text: `The build for package ${k} passed.` }]];
      await putSession(ctx.index, sessionEvents(sid, { cwd: "/work/demo", startedAt: Date.now() - k * 60_000 }, steps));
    }
  } finally {
    await ctx.close();
  }
});
after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("search --limit", () => {
  it("says the limit cut the matches and prints the rerun that shows more", () => {
    const r = cli("search", "build", "-n", "3");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(rows(r.stdout).length, 3, r.stdout);
    assert.match(r.stderr, /Showing the first 3 matches; more match/);
    assert.match(r.stderr, /(coding\.sh|codingsh) search build --limit 15\n/);
  });

  it("keeps the other flags in the rerun", () => {
    const r = cli("search", "build", "--where", "kind:user.message", "--limit", "2");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(rows(r.stdout).length, 2, r.stdout);
    assert.match(r.stderr, /Showing the first 2 matches; more match/);
    assert.match(r.stderr, /(coding\.sh|codingsh) search build --where kind:user\.message --limit 10\n/);
  });

  it("says nothing when the limit holds every match", () => {
    const r = cli("search", "build", "-n", "10");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(rows(r.stdout).length, 10, r.stdout);
    assert.doesNotMatch(r.stderr, /Showing the first|more match|--limit/);
  });

  it("has more: true in --json only when the limit cut the matches, and the first hits stay the same", () => {
    const cut = cli("search", "build", "--json", "-n", "3");
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    const few = JSON.parse(cut.stdout) as Found;
    assert.equal(few.hits.length, 3);
    assert.equal(few.more, true);

    const whole = cli("search", "build", "--json", "-n", "10");
    assert.equal(whole.status, 0, whole.stdout + whole.stderr);
    const all = JSON.parse(whole.stdout) as Found;
    assert.equal(all.hits.length, 10);
    assert.ok(!("more" in all), whole.stdout);
    assert.deepEqual(few.hits.map((h) => h.eventId), all.hits.slice(0, 3).map((h) => h.eventId));
  });
});
