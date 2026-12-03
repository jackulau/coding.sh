import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PAYLOAD_SESSIONS, runAlertChecks } from "../../src/alerts/check.ts";
import { readMeasure } from "../../src/alerts/measure.ts";
import { type AlertPayload } from "../../src/alerts/notify.ts";
import { type AlertDef, loadAlerts, MAX_NOTIFIED_IDS, saveAlerts } from "../../src/alerts/store.ts";
import type { Score } from "../../src/core/types.ts";
import type { Session } from "../../src/schema/index.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { removeTestDir } from "../_rm.ts";
import { mkSession } from "../cli/_cmd.ts";

function listener(): Promise<{ server: Server; url: string; payloads: AlertPayload[] }> {
  const payloads: AlertPayload[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      payloads.push(JSON.parse(body) as AlertPayload);
      res.writeHead(200).end();
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, payloads })),
  );
}

const close = (s: Server) => new Promise<void>((resolve) => s.close(() => resolve()));

function mkScore(sessionId: string, name: string, dataType: Score["dataType"], value: Score["value"], ts: number): Score {
  return { id: `${sessionId}-${name}-${ts}`, target: "session", targetId: sessionId, sessionId, name, dataType, value, source: "judge", by: "test", ts };
}

function mkDef(url: string, over: Partial<AlertDef>): AlertDef {
  return {
    name: "a",
    measure: "sessions",
    over: 0,
    window: "1h",
    notify: { kind: "webhook", url },
    createdAt: 0,
    states: {},
    delivery: { failures: 0 },
    ...over,
  };
}

describe("alert payload violating sessions and new-violation count", () => {
  it("populates payload.sessions (newest first) and payload.newSessions for sessions, flag:<f>, failure-rate and score:<name>", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alerts-sessions-"));
    const hook = await listener();
    const index = new MemoryIndexStore();
    const now = 1_800_000_000_000;
    try {
      await index.upsertSession(mkSession("s-old-ok", now - 50_000, { flags: ["compaction", "gateway:vercel"] }));
      await index.upsertSession(mkSession("s-mid-fail", now - 30_000, { flags: ["tests-failed", "gateway:vercel"] }));
      await index.upsertSession(mkSession("s-new-fail", now - 10_000, { flags: ["repeated-tool-failure"] }));
      await index.upsertSession(mkSession("s-cost", now - 20_000, { stats: { events: 2, turns: 1, toolCalls: 0, toolErrors: 0, filesChanged: 0, usage: { inputTokens: 10, outputTokens: 10, costUsd: 5 } } }));

      await index.putScore(mkScore("s-old-ok", "tests-before-done", "boolean", true, now - 49_000));
      await index.putScore(mkScore("s-mid-fail", "tests-before-done", "boolean", false, now - 29_000));
      await index.putScore(mkScore("s-new-fail", "tests-before-done", "boolean", false, now - 9_000));
      // Unscored session s-cost must not show up in score violations.

      const file = join(dir, "alerts.json");
      await saveAlerts(file, {
        v: 1,
        alerts: [
          mkDef(hook.url, { name: "all-sessions", measure: "sessions", over: 2 }),
          mkDef(hook.url, { name: "flag-loops", measure: "flag:repeated-tool-failure", over: 0 }),
          mkDef(hook.url, { name: "fail-rate", measure: "failure-rate", over: 0.25 }),
          mkDef(hook.url, { name: "tests-score", measure: "score:tests-before-done", over: 1, direction: "under" }),
          mkDef(hook.url, { name: "spend", measure: "cost", over: 1 }),
        ],
      });

      const results = await runAlertChecks({ file, index, now, backoffMs: 1 });
      assert.equal(results.every((r) => r.notified === 1), true);
      const byAlert = new Map(hook.payloads.map((p) => [p.alert, p]));

      const allSessions = byAlert.get("all-sessions")!;
      assert.deepEqual(allSessions.sessions, ["s-new-fail", "s-cost", "s-mid-fail", "s-old-ok"]);
      assert.equal(allSessions.newSessions, 4);
      assert.equal(allSessions.totalSessions, undefined);

      const flagLoops = byAlert.get("flag-loops")!;
      assert.deepEqual(flagLoops.sessions, ["s-new-fail"]);
      assert.equal(flagLoops.newSessions, 1);

      const failRate = byAlert.get("fail-rate")!;
      // Context flag "compaction" and tag "gateway:vercel" are not failure flags.
      assert.deepEqual(failRate.sessions, ["s-new-fail", "s-mid-fail"]);
      assert.equal(failRate.newSessions, 2);

      const testsScore = byAlert.get("tests-score")!;
      assert.deepEqual(testsScore.sessions, ["s-new-fail", "s-mid-fail"]);
      assert.equal(testsScore.newSessions, 2);

      const spend = byAlert.get("spend")!;
      assert.equal("sessions" in spend, false);
      assert.equal("totalSessions" in spend, false);
      assert.equal("newSessions" in spend, false);
    } finally {
      await close(hook.server);
      removeTestDir(dir);
    }
  });

  it("readMeasure filters score:<name> sessionIds by explicit over/under threshold and omits when empty", async () => {
    const index = new MemoryIndexStore();
    const now = 1_800_000_000_000;
    await index.upsertSession(mkSession("a", now - 30_000));
    await index.upsertSession(mkSession("b", now - 20_000));
    await index.upsertSession(mkSession("c", now - 10_000));
    await index.putScore(mkScore("a", "latency-score", "numeric", 0.2, now - 25_000));
    await index.putScore(mkScore("b", "latency-score", "numeric", 0.5, now - 15_000));
    await index.putScore(mkScore("c", "latency-score", "numeric", 0.9, now - 5_000));

    const def = mkDef("http://127.0.0.1:9/hook", { measure: "score:latency-score", over: 0.5 });
    const over = await readMeasure(index, def, now, { op: "over", threshold: 0.5 });
    assert.deepEqual(over.sessionIds, ["c"]);

    const under = await readMeasure(index, def, now, { op: "under", threshold: 0.5 });
    assert.deepEqual(under.sessionIds, ["a"]);

    const none = await readMeasure(index, def, now, { op: "over", threshold: 0.95 });
    assert.equal(none.sessionIds, undefined);
    assert.equal(none.groupSessionIds, undefined);
  });

  it("caps payload.sessions at 20, sets totalSessions when truncated, and caps stored notifiedIds at 200", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alerts-cap-"));
    const hook = await listener();
    const index = new MemoryIndexStore();
    const now = 1_800_000_000_000;
    try {
      const total = 215;
      for (let i = 1; i <= total; i++) {
        const id = `sess-${String(i).padStart(3, "0")}`;
        await index.upsertSession(mkSession(id, now - (total - i + 1) * 1000, { flags: ["error-exit"] }));
      }
      const file = join(dir, "alerts.json");
      await saveAlerts(file, {
        v: 1,
        alerts: [mkDef(hook.url, { name: "many-fails", measure: "failure-rate", over: 0.5 })],
      });

      const res = (await runAlertChecks({ file, index, now, backoffMs: 1 }))[0]!;
      assert.equal(res.notified, 1);
      const body = hook.payloads[0]!;
      assert.equal(body.sessions?.length, MAX_PAYLOAD_SESSIONS);
      assert.equal(body.sessions?.[0], "sess-215");
      assert.equal(body.sessions?.[19], "sess-196");
      assert.equal(body.totalSessions, total);
      assert.equal(body.newSessions, total);

      const saved = loadAlerts(file).alerts[0]!.states[""]!;
      assert.equal(saved.notifiedIds?.length, MAX_NOTIFIED_IDS);
      assert.equal(saved.notifiedIds?.[0], "sess-215");
      assert.equal(saved.notifiedIds?.[199], "sess-016");
    } finally {
      await close(hook.server);
      removeTestDir(dir);
    }
  });

  it("tracks newSessions across WARNING -> ALERT escalation, clears notifiedIds and omits sessions on OK recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alerts-lifecycle-"));
    const hook = await listener();
    const index = new MemoryIndexStore();
    const t0 = 1_800_000_000_000;
    try {
      await index.upsertSession(mkSession("s1", t0 - 20_000, { flags: ["error-exit"] }));
      await index.upsertSession(mkSession("s2", t0 - 10_000, { flags: ["error-exit"] }));
      const file = join(dir, "alerts.json");
      await saveAlerts(file, {
        v: 1,
        alerts: [mkDef(hook.url, { name: "errors", measure: "flag:error-exit", warn: 1, over: 3, noData: "ok" })],
      });

      // OK -> WARNING: 2 violating sessions, both new.
      await runAlertChecks({ file, index, now: t0, backoffMs: 1 });
      assert.equal(hook.payloads.length, 1);
      assert.equal(hook.payloads[0]!.state, "WARNING");
      assert.deepEqual(hook.payloads[0]!.sessions, ["s2", "s1"]);
      assert.equal(hook.payloads[0]!.newSessions, 2);

      // Still WARNING with a 3rd session: transition-only delivery sends nothing and preserves notifiedIds.
      await index.upsertSession(mkSession("s3", t0 - 5_000, { flags: ["error-exit"] }));
      await runAlertChecks({ file, index, now: t0 + 1_000, backoffMs: 1 });
      assert.equal(hook.payloads.length, 1);
      assert.deepEqual(loadAlerts(file).alerts[0]!.states[""]!.notifiedIds, ["s2", "s1"]);

      // WARNING -> ALERT with a 4th session: s3 and s4 are new (s1 and s2 were already notified).
      await index.upsertSession(mkSession("s4", t0 - 1_000, { flags: ["error-exit"] }));
      await runAlertChecks({ file, index, now: t0 + 2_000, backoffMs: 1 });
      assert.equal(hook.payloads.length, 2);
      assert.equal(hook.payloads[1]!.state, "ALERT");
      assert.deepEqual(hook.payloads[1]!.sessions, ["s4", "s3", "s2", "s1"]);
      assert.equal(hook.payloads[1]!.newSessions, 2);
      assert.deepEqual(loadAlerts(file).alerts[0]!.states[""]!.notifiedIds, ["s4", "s3", "s2", "s1"]);

      // Two hours later: window rolls past s1..s4, one fresh session keeps value <= warn -> recovery to OK.
      const later = t0 + 2 * 3_600_000;
      await index.upsertSession(mkSession("s5", later - 10_000, { flags: ["error-exit"] }));
      await runAlertChecks({ file, index, now: later, backoffMs: 1 });
      assert.equal(hook.payloads.length, 3);
      const recovery = hook.payloads[2]!;
      assert.equal(recovery.state, "OK");
      assert.equal(recovery.previous, "ALERT");
      assert.equal("sessions" in recovery, false);
      assert.equal("totalSessions" in recovery, false);
      assert.equal("newSessions" in recovery, false);
      assert.equal(loadAlerts(file).alerts[0]!.states[""]!.notifiedIds, undefined);

      // New alert after recovery: every violating session counts as new again.
      await index.upsertSession(mkSession("s6", later - 5_000, { flags: ["error-exit"] }));
      await runAlertChecks({ file, index, now: later + 1_000, backoffMs: 1 });
      assert.equal(hook.payloads.length, 4);
      assert.equal(hook.payloads[3]!.state, "WARNING");
      assert.deepEqual(hook.payloads[3]!.sessions, ["s6", "s5"]);
      assert.equal(hook.payloads[3]!.newSessions, 2);
    } finally {
      await close(hook.server);
      removeTestDir(dir);
    }
  });

  it("isolates violating sessionIds per agent when --by agent is set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alerts-by-agent-"));
    const hook = await listener();
    const index = new MemoryIndexStore();
    const now = 1_800_000_000_000;
    try {
      await index.upsertSession(mkSession("cc-fail", now - 10_000, { agent: "claude-code", flags: ["error-exit"] }));
      await index.upsertSession(mkSession("cx-fail", now - 20_000, { agent: "codex", flags: ["tests-failed"] }));
      await index.upsertSession(mkSession("cx-ok", now - 5_000, { agent: "codex" }));
      const file = join(dir, "alerts.json");
      await saveAlerts(file, {
        v: 1,
        alerts: [mkDef(hook.url, { name: "per-agent-fail", measure: "failure-rate", by: "agent", over: 0.4 })],
      });

      await runAlertChecks({ file, index, now, backoffMs: 1 });
      assert.equal(hook.payloads.length, 2);
      const byAgent = new Map(hook.payloads.map((p) => [p.by?.agent, p]));
      assert.deepEqual(byAgent.get("claude-code")!.sessions, ["cc-fail"]);
      assert.equal(byAgent.get("claude-code")!.newSessions, 1);
      assert.deepEqual(byAgent.get("codex")!.sessions, ["cx-fail"]);
      assert.equal(byAgent.get("codex")!.newSessions, 1);
    } finally {
      await close(hook.server);
      removeTestDir(dir);
    }
  });

  it("includes subagent sessions when where scopes children (is:child, parent:, run:fleet-1) in SQLite and Memory stores", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alerts-subagents-"));
    const hook = await listener();
    const now = 1_800_000_000_000;
    const parent: Session = { ...mkSession("orch-1", now - 40_000), runId: "fleet-1" };
    const child1: Session = {
      ...mkSession("sub-1", now - 20_000, { flags: ["error-exit"] }),
      runId: "fleet-1",
      parent: { sessionId: "orch-1", subagentId: "a1" },
    };
    const child2: Session = {
      ...mkSession("sub-2", now - 10_000, { flags: ["tests-failed"] }),
      runId: "fleet-1",
      parent: { sessionId: "sub-1", subagentId: "a2" },
    };
    const sqlite = await SqliteIndexStore.open(join(dir, "index.db"));
    const memory = new MemoryIndexStore();
    try {
      for (const store of [sqlite, memory]) {
        for (const s of [parent, child1, child2]) await store.upsertSession(s);
        await store.putScore!(mkScore("orch-1", "tests-before-done", "boolean", true, now - 35_000));
        await store.putScore!(mkScore("sub-1", "tests-before-done", "boolean", false, now - 15_000));
        await store.putScore!(mkScore("sub-2", "tests-before-done", "boolean", false, now - 5_000));
      }

      for (const [label, store] of [["sqlite", sqlite], ["memory", memory]] as const) {
        // Default (no subagent/run scoping): children roll up into parent, so only orch-1 counts.
        const defaultRead = await readMeasure(store, mkDef(hook.url, { measure: "sessions", over: 0 }), now);
        assert.equal(defaultRead.values.get(""), 1, `${label}: default rolls up children`);
        assert.deepEqual(defaultRead.sessionIds, ["orch-1"], `${label}: default sessionIds`);

        // is:child keeps both sub-1 and nested grandchild sub-2 (does not roll sub-2 into sub-1).
        const childRead = await readMeasure(store, mkDef(hook.url, { measure: "sessions", where: "is:child", over: 0 }), now);
        assert.equal(childRead.values.get(""), 2, `${label}: is:child count`);
        assert.deepEqual(childRead.sessionIds, ["sub-2", "sub-1"], `${label}: is:child sessionIds`);

        // parent:orch-1 keeps child1.
        const parentRead = await readMeasure(store, mkDef(hook.url, { measure: "flag:error-exit", where: "parent:orch-1", over: 0 }), now);
        assert.equal(parentRead.values.get(""), 1, `${label}: parent: count`);
        assert.deepEqual(parentRead.sessionIds, ["sub-1"], `${label}: parent: sessionIds`);

        // run:fleet-1 keeps parent AND both subagent children (does not drop children into parent).
        const runFailRead = await readMeasure(store, mkDef(hook.url, { measure: "failure-rate", where: "run:fleet-1", over: 0.5 }), now);
        assert.equal(runFailRead.values.get(""), Math.round((2 / 3) * 1e6) / 1e6, `${label}: run:fleet-1 failure-rate`);
        assert.deepEqual(runFailRead.sessionIds, ["sub-2", "sub-1"], `${label}: run:fleet-1 failure sessionIds`);

        const runScoreRead = await readMeasure(
          store,
          mkDef(hook.url, { measure: "score:tests-before-done", where: "run:fleet-1", over: 1, direction: "under" }),
          now,
        );
        assert.deepEqual(runScoreRead.sessionIds, ["sub-2", "sub-1"], `${label}: run:fleet-1 failing score children`);
      }

      // End-to-end check delivering alert payloads for both is:child and run:fleet-1 on SQLite.
      const file = join(dir, "alerts.json");
      await saveAlerts(file, {
        v: 1,
        alerts: [
          mkDef(hook.url, { name: "child-fails", measure: "failure-rate", where: "is:child", over: 0.5 }),
          mkDef(hook.url, { name: "fleet-score", measure: "score:tests-before-done", where: "run:fleet-1", over: 1, direction: "under" }),
        ],
      });
      await runAlertChecks({ file, index: sqlite, now, backoffMs: 1 });
      const byAlert = new Map(hook.payloads.map((p) => [p.alert, p]));
      assert.deepEqual(byAlert.get("child-fails")!.sessions, ["sub-2", "sub-1"]);
      assert.equal(byAlert.get("child-fails")!.newSessions, 2);
      assert.deepEqual(byAlert.get("fleet-score")!.sessions, ["sub-2", "sub-1"]);
      assert.equal(byAlert.get("fleet-score")!.newSessions, 2);
    } finally {
      await sqlite.close();
      await close(hook.server);
      removeTestDir(dir);
    }
  });

  it("preserves notifiedIds when ALERT -> OK recovery delivery fails and bounces back to WARNING", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alerts-ok-fail-"));
    let status = 200;
    const payloads: AlertPayload[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        if (status === 200) payloads.push(JSON.parse(body) as AlertPayload);
        res.writeHead(status).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    const index = new MemoryIndexStore();
    const t0 = 1_800_000_000_000;
    try {
      await index.upsertSession(mkSession("s1", t0 - 20_000, { flags: ["error-exit"] }));
      await index.upsertSession(mkSession("s2", t0 - 10_000, { flags: ["error-exit"] }));
      await index.upsertSession(mkSession("s3", t0 - 5_000, { flags: ["error-exit"] }));
      const file = join(dir, "alerts.json");
      await saveAlerts(file, {
        v: 1,
        alerts: [mkDef(url, { name: "bounce", measure: "flag:error-exit", warn: 1, over: 2, noData: "ok" })],
      });

      // OK -> ALERT delivered: s1, s2, s3 recorded as notified.
      await runAlertChecks({ file, index, now: t0, backoffMs: 1 });
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0]!.state, "ALERT");
      assert.deepEqual(loadAlerts(file).alerts[0]!.states[""]!.notifiedIds, ["s3", "s2", "s1"]);

      // Window rolls past s1..s3 -> OK, but webhook fails (500): notifiedIds MUST remain intact.
      status = 500;
      const tOk = t0 + 2 * 3_600_000;
      const failOk = (await runAlertChecks({ file, index, now: tOk, backoffMs: 1 }))[0]!;
      assert.equal(failOk.state, "OK");
      assert.equal(failOk.failed, 1);
      assert.deepEqual(loadAlerts(file).alerts[0]!.states[""]!.notifiedIds, ["s3", "s2", "s1"]);
      assert.equal(loadAlerts(file).alerts[0]!.states[""]!.lastDelivered, "ALERT");

      // Webhook comes back; bounce to WARNING with previously notified s2 still matching (re-dated inside window) + new s4.
      status = 200;
      await index.upsertSession(mkSession("s2", tOk - 10_000, { flags: ["error-exit"] }));
      await index.upsertSession(mkSession("s4", tOk - 5_000, { flags: ["error-exit"] }));
      const bounce = (await runAlertChecks({ file, index, now: tOk + 1_000, backoffMs: 1 }))[0]!;
      assert.equal(bounce.notified, 1);
      assert.equal(payloads.length, 2);
      assert.equal(payloads[1]!.state, "WARNING");
      assert.equal(payloads[1]!.previous, "ALERT");
      assert.deepEqual(payloads[1]!.sessions, ["s4", "s2"]);
      // s2 was already notified before the failed OK delivery, so only s4 is new.
      assert.equal(payloads[1]!.newSessions, 1);
    } finally {
      await close(server);
      removeTestDir(dir);
    }
  });

  it("evicts oldest notifiedIds past 200 across WARNING -> ALERT deliveries and handles id:<subagent> vs negated -run:/-parent:", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alerts-evict-scope-"));
    const hook = await listener();
    const index = new MemoryIndexStore();
    const t0 = 1_800_000_000_000;
    try {
      // Seed 150 failing sessions for WARNING, then add 80 more for ALERT (total 230 -> cap 200).
      for (let i = 1; i <= 150; i++) {
        await index.upsertSession(mkSession(`w-${String(i).padStart(3, "0")}`, t0 - (300 - i) * 1000, { flags: ["error-exit"] }));
      }
      const file = join(dir, "alerts.json");
      await saveAlerts(file, {
        v: 1,
        alerts: [mkDef(hook.url, { name: "evict", measure: "flag:error-exit", warn: 100, over: 200 })],
      });

      await runAlertChecks({ file, index, now: t0, backoffMs: 1 });
      assert.equal(hook.payloads.length, 1);
      assert.equal(hook.payloads[0]!.state, "WARNING");
      assert.equal(hook.payloads[0]!.newSessions, 150);

      for (let i = 151; i <= 230; i++) {
        await index.upsertSession(mkSession(`w-${String(i).padStart(3, "0")}`, t0 - (300 - i) * 1000, { flags: ["error-exit"] }));
      }
      await runAlertChecks({ file, index, now: t0 + 1_000, backoffMs: 1 });
      assert.equal(hook.payloads.length, 2);
      assert.equal(hook.payloads[1]!.state, "ALERT");
      assert.equal(hook.payloads[1]!.newSessions, 80);
      assert.equal(hook.payloads[1]!.totalSessions, 230);
      const savedIds = loadAlerts(file).alerts[0]!.states[""]!.notifiedIds!;
      assert.equal(savedIds.length, MAX_NOTIFIED_IDS);
      assert.equal(savedIds[0], "w-230");
      assert.equal(savedIds[199], "w-031");

      // Subagent scoping: id:<subagent> includes the child; negated -run:/-parent: stays rolled up to roots.
      const subStore = new MemoryIndexStore();
      const root: Session = { ...mkSession("root-1", t0 - 20_000), runId: "r-other" };
      const sub: Session = { ...mkSession("sub-target", t0 - 10_000, { flags: ["error-exit"] }), parent: { sessionId: "root-1", subagentId: "a1" } };
      await subStore.upsertSession(root);
      await subStore.upsertSession(sub);

      const byId = await readMeasure(subStore, mkDef(hook.url, { measure: "sessions", where: "id:sub-target", over: 0 }), t0);
      assert.deepEqual(byId.sessionIds, ["sub-target"]);

      const negRun = await readMeasure(subStore, mkDef(hook.url, { measure: "sessions", where: "-run:r-none", over: 0 }), t0);
      assert.deepEqual(negRun.sessionIds, ["root-1"]);

      const negParent = await readMeasure(subStore, mkDef(hook.url, { measure: "sessions", where: "-parent:other", over: 0 }), t0);
      assert.deepEqual(negParent.sessionIds, ["root-1"]);
    } finally {
      await close(hook.server);
      removeTestDir(dir);
    }
  });

  it("keeps notifiedIds unchanged on failed delivery and matches warn threshold for score WARNING band", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alerts-retry-warn-"));
    let status = 500;
    const payloads: AlertPayload[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        if (status === 200) payloads.push(JSON.parse(body) as AlertPayload);
        res.writeHead(status).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    const index = new MemoryIndexStore();
    const now = 1_800_000_000_000;
    try {
      await index.upsertSession(mkSession("w1", now - 20_000));
      await index.upsertSession(mkSession("w2", now - 10_000));
      await index.putScore(mkScore("w1", "quality", "numeric", 0.6, now - 15_000));
      await index.putScore(mkScore("w2", "quality", "numeric", 0.6, now - 5_000));

      const file = join(dir, "alerts.json");
      await saveAlerts(file, {
        v: 1,
        alerts: [mkDef(url, { name: "quality", measure: "score:quality", over: 0.5, warn: 0.7, direction: "under" })],
      });

      // Failed delivery on OK -> WARNING does not record notifiedIds.
      const first = (await runAlertChecks({ file, index, now, backoffMs: 1 }))[0]!;
      assert.equal(first.state, "WARNING");
      assert.equal(first.failed, 1);
      assert.equal(loadAlerts(file).alerts[0]!.states[""]!.notifiedIds, undefined);

      // Retry succeeds: delivers WARNING with both sessions below --warn-under (0.7) counted as new.
      status = 200;
      const second = (await runAlertChecks({ file, index, now: now + 1_000, backoffMs: 1 }))[0]!;
      assert.equal(second.notified, 1);
      assert.equal(payloads.length, 1);
      assert.equal(payloads[0]!.state, "WARNING");
      assert.deepEqual(payloads[0]!.sessions, ["w2", "w1"]);
      assert.equal(payloads[0]!.newSessions, 2);
      assert.deepEqual(loadAlerts(file).alerts[0]!.states[""]!.notifiedIds, ["w2", "w1"]);
    } finally {
      await close(server);
      removeTestDir(dir);
    }
  });
});
