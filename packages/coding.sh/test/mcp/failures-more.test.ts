// The MCP failures tool cuts flaggedSessions, topToolErrors and pushback at `limit`, and says how
// many each list left out (moreFlaggedSessions, moreToolErrors, morePushback), only when it left some out.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import type { Context } from "../../src/core/context.ts";
import { buildSession } from "../../src/core/sessions.ts";
import { buildTools, type ToolCtx } from "../../src/mcp/tools.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { schemaViolations } from "../../src/toolevals/jsonschema.ts";

const now = Date.UTC(2026, 10, 20, 12);
const N = 5;

describe("failures says how many flagged sessions, tool errors and pushback prompts it left out", () => {
  let ctx: ToolCtx;
  before(async () => {
    const index = new MemoryIndexStore();
    // Each session is flagged, has one failed call of its own tool, and one pushback prompt.
    for (let i = 0; i < N; i++) {
      const id = `more-${i}`;
      const at = now - 3_600_000 + i * 60_000;
      const ev = (n: number, kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent => ({ id: `${id}-${n}`, v: 0, sessionId: id, ts: at + n * 1000, agent: "claude-code", kind, payload });
      const events: AgentEvent[] = [
        ev(0, "session.start", {}),
        ev(1, "user.message", { text: `Fix bug ${i} in the parser.` }),
        ev(2, "tool.start", { tool: `Tool${i}`, toolUseId: `${id}-t`, input: { command: `run ${i}` } }),
        ev(3, "tool.end", { tool: `Tool${i}`, toolUseId: `${id}-t`, ok: false, error: `Error: step ${i} failed` }),
        ev(4, "user.message", { text: "No, that's wrong. Use the other helper." }),
      ];
      await index.putEvents(events);
      await index.upsertSession({ ...buildSession(events), flags: ["no-verification"] });
    }
    const fake: Pick<Context, "index"> = { index };
    ctx = { env: {}, cwd: "/work/demo", now: () => now, store: async () => fake as Context };
  });

  const run = async (args: Record<string, unknown>) => {
    const tool = buildTools().find((t) => t.name === "failures")!;
    const r = (await tool.run(args, ctx)) as Record<string, unknown>;
    assert.deepEqual(schemaViolations(r, tool.outputSchema as Record<string, unknown>), [], "output matches its outputSchema");
    return r;
  };
  const len = (v: unknown) => (v as unknown[]).length;

  it("counts the rest of each list when limit cuts it", async () => {
    const r = await run({ limit: 2 });
    assert.equal(len(r.flaggedSessions), 2);
    assert.equal(r.moreFlaggedSessions, N - 2);
    assert.equal(len(r.topToolErrors), 2);
    assert.equal(r.moreToolErrors, N - 2);
    assert.equal(len(r.pushback), 2);
    assert.equal(r.morePushback, N - 2);
  });

  it("leaves the counts out when every row fits", async () => {
    for (const limit of [N, 10]) {
      const r = await run({ limit });
      assert.equal(len(r.flaggedSessions), N);
      assert.equal(len(r.topToolErrors), N);
      assert.equal(len(r.pushback), N);
      for (const k of ["moreFlaggedSessions", "moreToolErrors", "morePushback"]) assert.equal(Object.hasOwn(r, k), false, `${k} with limit ${limit}`);
    }
  });
});
