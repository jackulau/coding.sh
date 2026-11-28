import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeDatasetStats, countNearDuplicatePairs, dedupeNearCases, filterDatasetCases } from "../../src/datasets/curate.ts";
import { createDataset, DatasetError, normalizeCase } from "../../src/datasets/dataset.ts";
import { minePreferencePairs, pairsToJsonl } from "../../src/datasets/pairs.ts";
import {
  hammingDistance64,
  MinHashIndex,
  minhashSignature,
  minhashSimilarity,
  SimHashIndex,
  simhash64,
  simhashSimilarity,
  textSimilarity,
  validateDedupeMethod,
} from "../../src/datasets/similarity.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    agent: "claude-code",
    startedAt: 1_700_000_000_000,
    stats: { events: 2, turns: 1, toolCalls: 0, toolErrors: 0, filesChanged: 0 },
    flags: [],
    ...overrides,
  };
}

function makeEvents(sessionId: string, prompt: string, reply?: string): AgentEvent[] {
  const evs: AgentEvent[] = [
    { id: `${sessionId}-u`, v: 0, sessionId, ts: 1000, agent: "claude-code", kind: "user.message", payload: { text: prompt } },
  ];
  if (reply !== undefined) {
    evs.push({ id: `${sessionId}-a`, v: 0, sessionId, ts: 2000, agent: "claude-code", kind: "assistant.message", payload: { text: reply } });
  }
  return evs;
}

describe("SimHash and MinHash near-duplicate primitives", () => {
  const base = "Refactor the authentication middleware to verify JWT expiry timestamps cleanly and log invalid tokens";
  const near = "Refactor the authentication middleware to verify JWT expiry timestamps clean and log invalid token";
  const distinct = "Add a CSV export command for quarterly billing invoices with UTF-8 BOM support and currency totals";

  it("simhash64 produces high similarity for near duplicates and low similarity for distinct texts", () => {
    const fpBase = simhash64(base);
    const fpNear = simhash64(near);
    const fpDistinct = simhash64(distinct);
    assert.equal(hammingDistance64(fpBase, fpBase), 0);
    assert.equal(simhashSimilarity(fpBase, fpBase), 1);
    assert.ok(simhashSimilarity(fpBase, fpNear) >= 0.85, `expected >= 0.85, got ${simhashSimilarity(fpBase, fpNear)}`);
    assert.ok(simhashSimilarity(fpBase, fpDistinct) < 0.75, `expected < 0.75, got ${simhashSimilarity(fpBase, fpDistinct)}`);

    const idx = new SimHashIndex<string>(0.85);
    idx.add(fpBase, "base");
    const hit = idx.findMatch(fpNear);
    assert.equal(hit?.value, "base");
    assert.equal(idx.findMatch(fpDistinct), undefined);
  });

  it("minhashSignature estimates Jaccard similarity and MinHashIndex finds near matches", () => {
    const sigBase = minhashSignature(base);
    const sigNear = minhashSignature(near);
    const sigDistinct = minhashSignature(distinct);
    assert.equal(sigBase.length, 64);
    assert.equal(minhashSimilarity(sigBase, sigBase), 1);
    assert.ok(minhashSimilarity(sigBase, sigNear) >= 0.75, `expected >= 0.75, got ${minhashSimilarity(sigBase, sigNear)}`);
    assert.ok(minhashSimilarity(sigBase, sigDistinct) < 0.25, `expected < 0.25, got ${minhashSimilarity(sigBase, sigDistinct)}`);

    const idx = new MinHashIndex<string>(0.75);
    idx.add(sigBase, "base");
    const hit = idx.findMatch(sigNear);
    assert.equal(hit?.value, "base");
    assert.equal(idx.findMatch(sigDistinct), undefined);
  });

  it("validates method names and dedupes cases with simhash and minhash", () => {
    assert.throws(() => validateDedupeMethod("cosine"), DatasetError);
    const cases = [
      normalizeCase({ id: "c1", input: base }),
      normalizeCase({ id: "c2", input: near }),
      normalizeCase({ id: "c3", input: distinct }),
    ];
    for (const method of ["jaccard", "simhash", "minhash"] as const) {
      const rep = dedupeNearCases(cases, 0.75, { method });
      assert.deepEqual(rep.cases.map((c) => c.id), ["c1", "c3"], method);
      assert.equal(rep.nearDropped, 1, method);
      assert.equal(countNearDuplicatePairs(cases, 0.75, 5, method), 1, method);
      const filtered = filterDatasetCases(cases, { dedupeNear: 0.75, dedupeMethod: method });
      assert.deepEqual(filtered.cases.map((c) => c.id), ["c1", "c3"], method);
      assert.ok(textSimilarity(base, near, { method }) >= 0.75, method);
    }
    const ds = createDataset({ name: "sim", cases, dedupe: false });
    const stats = computeDatasetStats(ds, { nearThreshold: 0.75, dedupeMethod: "simhash" });
    assert.equal(stats.nearDuplicates.method, "simhash");
    assert.equal(stats.nearDuplicates.pairs, 1);
  });
});

describe("minePreferencePairs", () => {
  it("mines score-ranked DPO pairs across near-duplicate prompts, enforces minMargin, and redacts secrets", async () => {
    const promptA = "Fix the OAuth callback handler when the state cookie is missing using token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
    const promptANear = "Fix the OAuth callback handler when the state cookie is missing using token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890!";
    const promptB = "Add pagination cursors to GET /api/invoices";

    const sessions: Session[] = [
      makeSession("s-good", { model: "claude-sonnet-4-5", startedAt: 2000 }),
      makeSession("s-bad", { agent: "codex", model: "gpt-5", startedAt: 1000 }),
      makeSession("s-close-a", { startedAt: 3000 }),
      makeSession("s-close-b", { startedAt: 2500 }),
      makeSession("s-no-reply", { startedAt: 4000 }),
      makeSession("s-unscored", { startedAt: 5000 }),
    ];
    const eventsById = new Map<string, AgentEvent[]>([
      ["s-good", makeEvents("s-good", promptA, "Added state cookie validation and unit tests.")],
      ["s-bad", makeEvents("s-bad", promptANear, "Skipped state validation to avoid 400 errors.")],
      ["s-close-a", makeEvents("s-close-a", promptB, "Implemented keyset cursor pagination.")],
      ["s-close-b", makeEvents("s-close-b", promptB, "Implemented offset pagination.")],
      ["s-no-reply", makeEvents("s-no-reply", promptB)],
      ["s-unscored", makeEvents("s-unscored", promptB, "Some reply.")],
    ]);
    const scores = new Map<string, number>([
      ["s-good", 0.95],
      ["s-bad", 0.25],
      ["s-close-a", 0.82],
      ["s-close-b", 0.78],
      ["s-no-reply", 0.9],
    ]);

    const rep = await minePreferencePairs({
      sessions,
      getEvents: async (id) => eventsById.get(id) ?? [],
      scoreName: "quality",
      scores,
      minMargin: 0.2,
      similarity: 0.85,
      method: "simhash",
    });

    assert.equal(rep.kept, 1);
    assert.equal(rep.droppedBy["missing-score"], 1);
    assert.equal(rep.droppedBy["no-assistant-message"], 1);
    assert.equal(rep.droppedBy["below-margin"], 1);
    const pair = rep.pairs[0]!;
    assert.equal(pair.chosenSessionId, "s-good");
    assert.equal(pair.rejectedSessionId, "s-bad");
    assert.equal(pair.chosenAgent, "claude-code");
    assert.equal(pair.rejectedAgent, "codex");
    assert.equal(pair.scoreName, "quality");
    assert.equal(pair.chosenScore, 0.95);
    assert.equal(pair.rejectedScore, 0.25);
    assert.equal(pair.margin, 0.7);
    assert.doesNotMatch(pair.prompt, /sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ/);

    const jsonl = pairsToJsonl(rep.pairs);
    const parsed = JSON.parse(jsonl.trim()) as Record<string, unknown>;
    assert.equal(parsed.chosen, pair.chosen);
    assert.equal(parsed.rejected, pair.rejected);
    assert.equal(rep.cases[0]!.expected, pair.chosen);
    assert.equal(rep.cases[0]!.metadata?.rejected, pair.rejected);
    assert.ok(rep.cases[0]!.tags?.includes("preference-pair"));
  });

  it("ranks by objective session outcomes when no scoreName is passed and skips identical responses", async () => {
    const prompt = "Fix the race condition in the SQLite migration lock";
    const sessions: Session[] = [
      makeSession("s-pass", { stats: { events: 6, turns: 2, toolCalls: 4, toolErrors: 0, filesChanged: 1, testsPassed: 12, testsFailed: 0 } }),
      makeSession("s-fail", { stats: { events: 6, turns: 2, toolCalls: 4, toolErrors: 2, filesChanged: 1, testsPassed: 10, testsFailed: 2 }, flags: ["looping"] }),
      makeSession("s-same-a", { stats: { events: 4, turns: 1, toolCalls: 1, toolErrors: 0, filesChanged: 0, testsPassed: 2 } }),
      makeSession("s-same-b", { flags: ["looping"] }),
    ];
    const eventsById = new Map<string, AgentEvent[]>([
      ["s-pass", makeEvents("s-pass", prompt, "Added BEGIN IMMEDIATE transaction around migration check.")],
      ["s-fail", makeEvents("s-fail", prompt, "Retried open() without locking.")],
      ["s-same-a", makeEvents("s-same-a", "Explain the retry policy", "Retries use exponential backoff.")],
      ["s-same-b", makeEvents("s-same-b", "Explain the retry policy", "Retries use exponential backoff.")],
    ]);

    const rep = await minePreferencePairs({
      sessions,
      getEvents: async (id) => eventsById.get(id) ?? [],
    });
    assert.equal(rep.kept, 1);
    assert.equal(rep.pairs[0]!.reason, "tests-passed vs tests-failed");
    assert.equal(rep.droppedBy["same-response"], 1);

    // Re-mining with existing cases skips duplicates.
    const again = await minePreferencePairs({
      sessions,
      getEvents: async (id) => eventsById.get(id) ?? [],
      existing: rep.cases,
    });
    assert.equal(again.kept, 0);
    assert.equal(again.droppedBy.duplicate, 1);
  });
});
