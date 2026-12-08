// `show <session> --turn N` lists one turn of a session: the header, then that turn's events, numbered
// as the turns view and `review next` number turns. --json adds turn and turnEventCount. A turn the
// session lacks is not_found and names its turn count; a bad N or --turn with --follow exits 2.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { after, before, test } from "node:test";
import * as show from "../../src/cli/commands/show.ts";
import type { AgentEvent, Score } from "../../src/core/types.ts";
import { registerIndexStore } from "../../src/store/factory.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { CLI } from "../_cli.ts";
import { mkSession, runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const ID = "7a3c9e10-aaaa-4bbb-8ccc-123456789012";
const T0 = Date.parse("2026-11-01T10:00:00Z");
let sb: Sandbox;

const ev = (n: number, kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent => ({ id: `e${n}`, v: 0, sessionId: ID, ts: T0 + n * 1000, agent: "claude-code", kind, payload });

const EVENTS = [
  ev(1, "user.message", { text: "first prompt: read the config" }),
  ev(2, "assistant.message", { text: "first reply" }),
  ev(3, "user.message", { text: "second prompt: fix the loader" }),
  ev(4, "tool.start", { tool: "Edit", toolUseId: "t1", input: { file_path: "src/load.ts" } }),
  ev(5, "tool.end", { tool: "Edit", toolUseId: "t1", ok: true }),
  ev(6, "assistant.message", { text: "second reply" }),
  ev(7, "user.message", { text: "third prompt: run the tests" }),
  ev(8, "assistant.message", { text: "third reply" }),
];

const comment = (id: string, targetId: string, value: string): Score => ({ id, target: "event", targetId, sessionId: ID, name: "comment", dataType: "text", value, source: "human", by: "ana", ts: T0 + 60_000 });

before(async () => {
  sb = sandbox();
  await sb.seed([mkSession(ID, T0, { stats: { events: EVENTS.length, turns: 3, toolCalls: 1 } })], EVENTS);
  const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
  await index.migrate();
  await index.putScore(comment("c-turn1", "e2", "note on the first reply"));
  await index.putScore(comment("c-turn2", "e4", "note on the edit"));
  await index.close();
});
after(() => sb.cleanup());

const cli = (args: string[]) => {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { cwd: sb.root, env: sb.env, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

test("--turn 2 prints the header, then turn 2's events and none of turn 1's or 3's", async () => {
  const r = await runCmd(show, sb, { positionals: [ID], flags: { turn: 2 } });
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.code, 0);
  assert.match(r.stdout, new RegExp(`Session\\s+${ID}`));
  assert.match(r.stdout, /^Turn 2 of 3$/m);
  assert.match(r.stdout, /user\s+second prompt: fix the loader/);
  assert.match(r.stdout, /tool\s+Edit src\/load\.ts\s+ok/);
  assert.match(r.stdout, /assistant\s+second reply/);
  assert.doesNotMatch(r.stdout, /first prompt|first reply|third prompt|third reply/);
  // A comment on a step of the turn prints under its line; one on another turn's step is not about this turn.
  const lines = r.stdout.split("\n");
  const edit = lines.findIndex((l) => /tool\s+Edit/.test(l));
  assert.match(lines[edit + 1]!, /^ {10}ana, .*: note on the edit$/);
  assert.doesNotMatch(r.stdout + r.stderr, /note on the first reply|Comments on steps/);
});

test("--turn 3 runs to the end of the session; --turn 1 stops before the second prompt", async () => {
  const last = await runCmd(show, sb, { positionals: [ID], flags: { turn: 3 } });
  assert.match(last.stdout, /third prompt[\s\S]*third reply/);
  assert.doesNotMatch(last.stdout, /second/);
  const first = await runCmd(show, sb, { positionals: [ID], flags: { turn: 1 } });
  assert.match(first.stdout, /first prompt[\s\S]*first reply/);
  assert.doesNotMatch(first.stdout, /second|third/);
});

test("--json --turn 2 adds turn: 2, and events holds only that turn's events", async () => {
  const r = await runCmd(show, sb, { positionals: [ID], flags: { turn: 2 }, json: true });
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.json.turn, 2);
  assert.equal(r.json.turnEventCount, 4);
  assert.equal(r.json.eventCount, EVENTS.length);
  assert.deepEqual(r.json.events.map((e: { id: string }) => e.id), ["e3", "e4", "e5", "e6"]);
  const picked = await runCmd(show, sb, { positionals: [ID], flags: { turn: 2, fields: ["turn", "events"] }, json: true });
  assert.deepEqual(Object.keys(picked.json), ["turn", "events"]);
});

test("--limit cuts a turn's events and says how many the turn has", async () => {
  const r = await runCmd(show, sb, { positionals: [ID], flags: { turn: 2, limit: 1 } });
  assert.match(r.stdout, /second prompt/);
  assert.doesNotMatch(r.stdout, /second reply/);
  assert.match(r.stderr, /Showing the first 1 of the turn's 4 events/);
  const json = await runCmd(show, sb, { positionals: [ID], flags: { turn: 2, limit: 1 }, json: true });
  assert.deepEqual(json.json.events.map((e: { id: string }) => e.id), ["e3"]);
  assert.equal(json.json.turnEventCount, 4);
});

test("a turn past the end is not_found, names the turn count and the command that shows the session", async () => {
  const r = await runCmd(show, sb, { positionals: [ID], flags: { turn: 4 } });
  assert.equal(r.error?.reason, "not_found", String(r.error));
  assert.match(r.error.message, new RegExp(`Session ${ID} has 3 turns; there is no turn 4`));
  assert.deepEqual(r.error.data, { turns: 3 });
  assert.match(r.error.next.at(-1), / show 7a3c9e10$/);
  assert.doesNotMatch(r.error.next.at(-1), /--turn/);
});

test("a store without the turns view refuses --turn with unsupported_store, and still shows the session", async () => {
  registerIndexStore("turnless", async () => {
    const index = new MemoryIndexStore();
    await index.upsertSession(mkSession(ID, T0, { stats: { events: EVENTS.length, turns: 3, toolCalls: 1 } }));
    await index.putEvents(EVENTS);
    return index;
  });
  const store = sandbox({ CODING_SH_STORE_URL: "turnless://x" });
  try {
    const r = await runCmd(show, store, { positionals: [ID], flags: { turn: 2 } });
    assert.equal(r.error?.reason, "unsupported_store", String(r.error));
    assert.match(r.error.message, /--turn reads the turns view of the SQLite index; this store is turnless/);
    assert.match(r.error.next.at(-1), / show 7a3c9e10$/);
    const plain = await runCmd(show, store, { positionals: [ID] });
    assert.equal(plain.error, undefined, String(plain.error));
    assert.match(plain.stdout, /second prompt/);
  } finally {
    store.cleanup();
  }
});

test("--turn 0, --turn x and --turn 1 --follow exit 2", () => {
  const zero = cli(["show", ID, "--turn", "0"]);
  assert.equal(zero.status, 2, zero.stdout + zero.stderr);
  assert.match(zero.stderr, /--turn must be a whole number from 1/);
  const word = cli(["show", ID, "--turn", "x"]);
  assert.equal(word.status, 2, word.stdout + word.stderr);
  assert.match(word.stderr, /--turn must be a number, got "x"/);
  const follow = cli(["show", ID, "--turn", "1", "--follow"]);
  assert.equal(follow.status, 2, follow.stdout + follow.stderr);
  assert.match(follow.stderr, /--turn shows one stored turn and --follow tails a running session/);
});

test("show without --turn lists every turn and prints no turn fields", async () => {
  const r = await runCmd(show, sb, { positionals: [ID] });
  assert.equal(r.error, undefined, String(r.error));
  assert.match(r.stdout, /first prompt[\s\S]*second prompt[\s\S]*third reply/);
  assert.doesNotMatch(r.stdout, /^Turn \d/m);
  const json = await runCmd(show, sb, { positionals: [ID], json: true });
  assert.equal(json.json.events.length, EVENTS.length);
  assert.equal("turn" in json.json, false);
  assert.equal("turnEventCount" in json.json, false);
});
