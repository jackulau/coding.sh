// End-to-end tests for prompt-to-trace attribution:
// OTel span/resource mapping -> session fold (stats.prompt) -> --where prompt:/prompt.version:
// -> metrics by prompt & GET /api/metrics?by=prompt -> computePromptMetrics with FilePromptStore labels.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildSession } from "../../src/core/sessions.ts";
import { decodeTraceJson } from "../../src/otel/json.ts";
import { mapTraces, type MapContext } from "../../src/otel/map.ts";
import { computePromptMetrics, UNVERSIONED } from "../../src/prompts/metrics.ts";
import { FilePromptStore } from "../../src/prompts/store.ts";
import { facetCounts, findSessions } from "../../src/query/run.ts";
import { parseWhere } from "../../src/query/where.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { computeMetrics, DAY_MS } from "../../src/viewer/metrics.ts";
import { startViewer, type Viewer } from "../../src/viewer/server.ts";
import { FakeBlobs } from "../viewer/fakes.ts";
import { iAttr, otlpSpan, otlpTraces, sAttr } from "../otel/_encode.ts";
import { MemBlobs } from "../otel/_memstore.ts";

function mapCtx(): MapContext {
  const blobs = new MemBlobs();
  return {
    maxInlineBytes: 64 * 1024,
    keepRaw: false,
    blob: (d) => blobs.put(d),
  };
}

function makeEvent(sessionId: string, id: string, kind: AgentEvent["kind"], ts: number, payload: Record<string, unknown>, extra: Partial<AgentEvent> = {}): AgentEvent {
  return { v: 0, id, sessionId, ts, agent: "sdk", kind, payload, ...extra };
}

describe("OTel prompt attribution mapping", () => {
  const T = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const ROOT = "1111111111111111";
  const CHILD = "2222222222222222";

  it("extracts coding_sh.prompt.* and langfuse.observation.prompt.* on root spans, resources, and llm.call spans", async () => {
    const rootSpan = otlpSpan(T, ROOT, undefined, "triage-root", [
      sAttr("coding_sh.prompt.name", "triage"),
      sAttr("coding_sh.prompt.version", "v2"),
    ], 1000, 3000);
    const llmSpan = otlpSpan(T, CHILD, ROOT, "chat gpt-4o", [
      sAttr("gen_ai.operation.name", "chat"),
      sAttr("gen_ai.request.model", "gpt-4o"),
      sAttr("langfuse.observation.prompt.name", "triage"),
      iAttr("langfuse.observation.prompt.version", 2),
      iAttr("gen_ai.usage.input_tokens", 100),
      iAttr("gen_ai.usage.output_tokens", 40),
    ], 1200, 2200);
    const { events } = await mapTraces(decodeTraceJson(otlpTraces("support-app", [rootSpan, llmSpan])), mapCtx());
    const start = events.find((e) => e.kind === "session.start")!;
    const call = events.find((e) => e.kind === "llm.call")!;
    assert.equal(start.payload.promptName, "triage");
    assert.equal(start.payload.promptVersion, "v2");
    assert.equal(call.payload.promptName, "triage");
    assert.equal(call.payload.promptVersion, "2");
  });

  it("inherits prompt attributes from child llm.call when absent on root span and omits keys when absent", async () => {
    const rootSpan = otlpSpan(T, ROOT, undefined, "agent-turn", [], 1000, 3000);
    const llmSpan = otlpSpan(T, CHILD, ROOT, "chat claude", [
      sAttr("gen_ai.operation.name", "chat"),
      sAttr("gen_ai.request.model", "claude-sonnet-4-5"),
      sAttr("langfuse.observation.prompt.name", "classifier"),
      iAttr("langfuse.observation.prompt.version", 3),
    ], 1200, 2200);
    const { events } = await mapTraces(decodeTraceJson(otlpTraces("support-app", [rootSpan, llmSpan])), mapCtx());
    const start = events.find((e) => e.kind === "session.start")!;
    assert.equal("promptName" in start.payload, false);
    assert.equal("promptVersion" in start.payload, false);
    const session = buildSession(events);
    assert.deepEqual(session.stats.prompt, { name: "classifier", version: "3" });
  });

  it("falls back to resource attributes and leaves stats.prompt absent when no prompt attributes exist", async () => {
    const resDoc = otlpTraces("app", [otlpSpan(T, ROOT, undefined, "root", [], 1000, 2000)]);
    resDoc.resourceSpans[0].resource.attributes.push(
      sAttr("gen_ai.prompt.name", "summarizer"),
      sAttr("gen_ai.prompt.version", "v1"),
    );
    const withRes = await mapTraces(decodeTraceJson(resDoc), mapCtx());
    assert.deepEqual(buildSession(withRes.events).stats.prompt, { name: "summarizer", version: "v1" });

    const bare = await mapTraces(
      decodeTraceJson(otlpTraces("app", [otlpSpan(T, ROOT, undefined, "root", [], 1000, 2000)])),
      mapCtx(),
    );
    const s = buildSession(bare.events);
    assert.equal(s.stats.prompt, undefined);
    assert.equal("prompt" in s.stats, false);
  });
});

describe("session fold prompt attribution", () => {
  it("folds snake_case, camelCase, and metadata prompt fields and fills missing version from llm.call", () => {
    const s1 = buildSession([
      makeEvent("s1", "e1", "session.start", 1000, { prompt_name: "triage", prompt_version: "v1" }),
      makeEvent("s1", "e2", "session.end", 2000, { reason: "completed" }),
    ]);
    assert.deepEqual(s1.stats.prompt, { name: "triage", version: "v1" });

    // session.start has only prompt_name; llm.call supplies matching prompt_version
    const s2 = buildSession([
      makeEvent("s2", "e1", "session.start", 1000, { metadata: { prompt_name: "triage" } }),
      makeEvent("s2", "e2", "llm.call", 1500, { prompt_name: "triage", prompt_version: 2, ok: true }),
    ]);
    assert.deepEqual(s2.stats.prompt, { name: "triage", version: "2" });

    // No prompt attributes -> strictly absent
    const s3 = buildSession([
      makeEvent("s3", "e1", "session.start", 1000, { name: "plain" }),
    ]);
    assert.equal("prompt" in s3.stats, false);
  });
});

describe("prompt query, metrics by=prompt, and computePromptMetrics", () => {
  const T0 = Date.UTC(2026, 10, 1);
  let dir = "";
  let sqlite: SqliteIndexStore;
  let memory: MemoryIndexStore;
  let promptStore: FilePromptStore;
  let viewer: Viewer;

  function makeSession(
    id: string,
    dayOffset: number,
    opts: {
      prompt?: { name: string; version?: string };
      flags?: string[];
      costUsd?: number;
      inputTokens?: number;
      outputTokens?: number;
      llmP95Ms?: number;
      parent?: Session["parent"];
    } = {},
  ): Session {
    const s: Session = {
      id,
      agent: "support-bot",
      startedAt: T0 + dayOffset * DAY_MS + 3_600_000,
      endedAt: T0 + dayOffset * DAY_MS + 3_660_000,
      model: "claude-sonnet-4-5",
      stats: {
        events: 4,
        turns: 1,
        toolCalls: 2,
        toolErrors: opts.flags?.length ? 1 : 0,
        filesChanged: 0,
        usage: {
          inputTokens: opts.inputTokens ?? 1000,
          outputTokens: opts.outputTokens ?? 200,
          costUsd: opts.costUsd ?? 0.05,
        },
        latency: { llmCalls: 1, llmP95Ms: opts.llmP95Ms ?? 1200, ttftP50Ms: 300 },
      },
      flags: opts.flags ?? [],
    };
    if (opts.prompt) s.stats.prompt = opts.prompt;
    if (opts.parent) s.parent = opts.parent;
    return s;
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "csh-prompt-attr-"));
    sqlite = await SqliteIndexStore.open(join(dir, "index.db"));
    memory = new MemoryIndexStore();
    promptStore = new FilePromptStore({ root: dir });

    await promptStore.putPrompt({ name: "triage", type: "text", template: "v1 {{ticket}}", labels: ["production"], now: T0 });
    await promptStore.putPrompt({ name: "triage", type: "text", template: "v2 {{ticket}}", labels: ["staging"], now: T0 + 1000 });
    await promptStore.putPrompt({ name: "triage", type: "text", template: "v3 {{ticket}}", now: T0 + 2000 });

    const sessions: Session[] = [
      makeSession("p1", 1, { prompt: { name: "triage", version: "v1" }, costUsd: 0.1, flags: ["no-verification"], llmP95Ms: 2000 }),
      makeSession("p2", 1, { prompt: { name: "triage", version: "v1" }, costUsd: 0.1, llmP95Ms: 1000 }),
      // Langfuse numeric version "2" should normalize to registered "v2" in computePromptMetrics
      makeSession("p3", 2, { prompt: { name: "triage", version: "2" }, costUsd: 0.05, llmP95Ms: 800 }),
      makeSession("p4", 2, { prompt: { name: "triage", version: "v2" }, costUsd: 0.05, llmP95Ms: 900 }),
      // Subagent under p4 rolls its cost up when top-level only
      makeSession("p4-sub", 2, { prompt: { name: "triage", version: "v2" }, costUsd: 0.02, parent: { sessionId: "p4", type: "subagent" } }),
      // Unversioned triage session
      makeSession("p5", 3, { prompt: { name: "triage" }, costUsd: 0.04 }),
      // Different prompt
      makeSession("p6", 3, { prompt: { name: "reply", version: "v1" }, costUsd: 0.08 }),
      // No prompt
      makeSession("p7", 4, { costUsd: 0.03 }),
    ];

    for (const s of sessions) {
      await sqlite.upsertSession(s);
      await memory.upsertSession(s);
    }
    const scores = [
      { id: "sc1", target: "session" as const, targetId: "p1", name: "accuracy", dataType: "numeric" as const, value: 0.5, source: "code" as const, by: "eval", ts: T0 + DAY_MS },
      { id: "sc2", target: "session" as const, targetId: "p2", name: "accuracy", dataType: "numeric" as const, value: 0.7, source: "code" as const, by: "eval", ts: T0 + DAY_MS },
      { id: "sc3", target: "session" as const, targetId: "p3", name: "accuracy", dataType: "numeric" as const, value: 0.9, source: "code" as const, by: "eval", ts: T0 + 2 * DAY_MS },
      { id: "sc4", target: "session" as const, targetId: "p4", name: "accuracy", dataType: "numeric" as const, value: 1.0, source: "code" as const, by: "eval", ts: T0 + 2 * DAY_MS },
    ];
    for (const sc of scores) {
      await sqlite.putScore(sc);
      await memory.putScore(sc);
    }

    viewer = await startViewer({ index: sqlite, blobs: new FakeBlobs(), port: 0, updateStatus: async () => ({ disabled: "test" }) as any });
  });

  after(async () => {
    await viewer?.close();
    await sqlite?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("queries prompt: and prompt.version: identically on SQLite and Memory stores, including facets", async () => {
    for (const q of ["prompt:triage", "prompt:triage prompt.version:v1", "prompt:triage -prompt.version:v1", "prompt:*", "-prompt:*"]) {
      const a = (await findSessions(sqlite, parseWhere(q))).sessions.map((s) => s.id).sort();
      const b = (await findSessions(memory, parseWhere(q))).sessions.map((s) => s.id).sort();
      assert.deepEqual(a, b, q);
    }
    assert.deepEqual((await findSessions(sqlite, parseWhere("prompt:reply"))).sessions.map((s) => s.id), ["p6"]);
    assert.deepEqual((await findSessions(sqlite, parseWhere("-prompt:*"))).sessions.map((s) => s.id), ["p7"]);

    const fSql = await facetCounts(sqlite, parseWhere(""), ["prompt", "prompt.version"]);
    const fMem = await facetCounts(memory, parseWhere(""), ["prompt", "prompt.version"]);
    assert.deepEqual(fSql, fMem);
    assert.deepEqual(fSql.prompt, [{ value: "triage", count: 6 }, { value: "reply", count: 1 }]);
  });

  it("computes metrics split by prompt identically across SQLite, scan fallback, Memory, and GET /api/metrics", async () => {
    const spec = { since: T0, until: T0 + 6 * DAY_MS, bucket: "day" as const, by: "prompt" as const, filter: { parentSessionId: null } };
    const viaSql = await computeMetrics(sqlite, spec);
    const viaScan = await computeMetrics(sqlite, spec, { scan: true });
    const viaMem = await computeMetrics(memory, spec);
    assert.deepEqual(viaScan, viaSql);
    assert.deepEqual(viaMem, viaSql);

    const byKey = Object.fromEntries(viaSql.series.map((line) => [line.key, line.totals.sessions]));
    assert.equal(byKey["triage@v1"], 2);
    assert.equal(byKey["triage@v2"], 1);
    assert.equal(byKey["triage@2"], 1);
    assert.equal(byKey["triage"], 1);
    assert.equal(byKey["reply@v1"], 1);
    assert.equal(byKey["(none)"], 1);

    const res = await fetch(`http://127.0.0.1:${viewer.port}/api/metrics?since=${T0}&until=${T0 + 6 * DAY_MS}&by=prompt&scope=top`, {
      headers: { authorization: `Bearer ${viewer.token}` },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.by, "prompt");
    assert.deepEqual(body.series.map((s: any) => [s.key, s.totals.sessions]), viaSql.series.map((s) => [s.key, s.totals.sessions]));
  });

  it("joins registry versions, labels, rolled-up spend, and score:<name> in computePromptMetrics", async () => {
    const report = await computePromptMetrics(sqlite, promptStore, "triage", {
      since: T0,
      until: T0 + 6 * DAY_MS,
      filter: { parentSessionId: null },
      measure: "score:accuracy",
    });
    assert.equal(report.prompt, "triage");
    assert.equal(report.registered, true);
    assert.equal(report.totals.sessions, 5);
    assert.equal(report.totals.scoreCount, 4);

    // Order: v3 (0 sessions, latest), v2 (2 sessions merged from "2" + "v2", staging), v1 (2 sessions, production), (unversioned) (1 session)
    assert.deepEqual(report.versions.map((v) => v.version), ["v3", "v2", "v1", UNVERSIONED]);

    const v3 = report.versions[0]!;
    assert.deepEqual(v3.labels, ["latest"]);
    assert.equal(v3.registered, true);
    assert.equal(v3.totals.sessions, 0);

    const v2 = report.versions[1]!;
    assert.deepEqual(v2.labels, ["staging"]);
    assert.equal(v2.registered, true);
    assert.equal(v2.totals.sessions, 2);
    // p3 (0.05) + p4 (0.05) + rolled-up p4-sub (0.02) = 0.12
    assert.ok(Math.abs(v2.totals.costUsd - 0.12) < 1e-9);
    assert.equal(v2.totals.failures, 0);
    assert.equal(v2.totals.scoreMean, 0.95);
    assert.equal(v2.totals.scoreCount, 2);

    const v1 = report.versions[2]!;
    assert.deepEqual(v1.labels, ["production"]);
    assert.equal(v1.totals.sessions, 2);
    assert.equal(v1.totals.failures, 1);
    assert.equal(v1.totals.failureRate, 0.5);
    assert.equal(v1.totals.scoreMean, 0.6);

    const unv = report.versions[3]!;
    assert.equal(unv.registered, false);
    assert.equal(unv.totals.sessions, 1);

    // Unregistered prompt still reports attributed sessions
    const reply = await computePromptMetrics(sqlite, promptStore, "reply", {
      since: T0,
      until: T0 + 6 * DAY_MS,
      filter: { parentSessionId: null },
    });
    assert.equal(reply.registered, false);
    assert.equal(reply.totals.sessions, 1);
    assert.deepEqual(reply.versions.map((v) => v.version), ["v1"]);
  });
});
