// coding.sh tree <run> --run over a SQLite store: every session with the run id is in the tree
// (it once stopped at 1,000 top-level agents, without a word), and an agent of the run that the
// orchestrator started nests under the orchestrator, which is shown but not counted.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { ok, seed, session, T0 } from "../query/_seed.ts";

const RUN = "fleet-1";
const WORKERS = 1001;
const wid = (i: number) => `w${String(i).padStart(4, "0")}`;

interface Node {
  id: string;
  depth: number;
  inRun?: boolean;
  role: string;
  children: Node[];
}

describe("coding.sh tree --run", () => {
  let env: TmpEnv;
  before(async () => {
    env = tmpEnv();
    const at = (id: string, sec: number, over = {}) => session(id, { startedAt: T0 + sec * 1000, endedAt: T0 + sec * 1000 + 30_000, ...over });
    await seed(env.dataHome, {
      sessions: [
        // The orchestrator set the run id for its fan-out but does not carry it.
        at("orch", 0),
        at("orch-sub", 1, { parent: { sessionId: "orch", type: "Explore" } }),
        // One agent the orchestrator started (the hook's spawnedBy link), with a subagent of its own.
        at("linked", 2, { runId: RUN, parent: { sessionId: "orch", type: "harness" }, flags: ["looping"] }),
        at("linked-sub", 3, { runId: RUN, parent: { sessionId: "linked", type: "tester" } }),
        ...Array.from({ length: WORKERS }, (_, i) => at(wid(i), 10 + i, { runId: RUN })),
      ],
    });
  });
  after(() => env.restore());

  test("text: every agent, the linked one under the orchestrator", () => {
    const r = ok(["tree", RUN, "--run"]);
    assert.match(r.stdout, /^run fleet-1$/m);
    assert.match(r.stdout, /1002 agents, 1 subagent .*1003 tool calls/);
    const lines = r.stdout.split("\n");
    for (let i = 0; i < WORKERS; i++) assert.ok(lines.some((l) => l.startsWith(`${wid(i)} `)), `${wid(i)} is in the tree`);
    const o = lines.findIndex((l) => l.startsWith("orch "));
    assert.ok(o >= 0, r.stdout.slice(0, 2000));
    assert.match(lines[o]!, /not in the run/);
    assert.match(lines[o + 1]!, /^  └ linked /);
    assert.match(lines[o + 2]!, /^    └ linked-sub /);
    assert.ok(!r.stdout.includes("orch-sub"), "the orchestrator's own subagent is not part of the run");
    assert.match(r.stdout, /Fix first\n  the top-level agent linked: looping/, "the linked agent is a top-level agent, not a subagent");
  });

  test("--json: totals over the run, every node on its pages, the orchestrator marked inRun: false", () => {
    const seen: Node[] = [];
    let cursor: string | undefined;
    let totals: { sessions: number; toolCalls: number } | undefined;
    for (let page = 0; page < 10; page++) {
      const args = ["tree", RUN, "--run", "--json", "--limit", "500"];
      if (cursor) args.push("--cursor", cursor);
      const doc = JSON.parse(ok(args).stdout) as { totals: { sessions: number; toolCalls: number }; tree: Node[]; nextCursor?: string };
      totals = doc.totals;
      const walk = (ns: Node[]) => ns.forEach((n) => (seen.push(n), walk(n.children)));
      walk(doc.tree);
      cursor = doc.nextCursor;
      if (!cursor) break;
    }
    assert.equal(cursor, undefined);
    assert.equal(totals?.sessions, WORKERS + 2, "the 1,001 workers, the linked agent and its subagent");
    assert.equal(totals?.toolCalls, WORKERS + 2);
    assert.equal(seen.length, WORKERS + 3, "every node once, the orchestrator included");
    const orch = seen.find((n) => n.id === "orch");
    assert.equal(orch?.inRun, false);
    assert.deepEqual(orch?.children.map((c) => [c.id, c.depth, c.role]), [["linked", 1, "root"]]);
    assert.equal(seen.filter((n) => n.inRun === false).length, 1, "only the orchestrator is outside the run");
  });
});
