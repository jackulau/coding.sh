// Formal property verification for the compiled runtime invariants engine
// (src/invariants/{paths,schema,compile,eval}.ts) and its end-to-end integration
// with SqliteIndexStore, MemoryIndexStore, and `--where` (`invariant:`, `is:violating`).
//
// Properties proved:
// 1. Path traversal & `{scope}` injection impossibility (fail-closed sanitizer,
//    repo-root containment including `cwd !== repoRoot` and UNC roots, and non-vacuous matching).
// 2. Linear-time / ReDoS freedom for pathological multi-star and brace-alternation globs.
// 3. Idempotency, secret redaction, and comment clearing on both SqliteIndexStore and MemoryIndexStore.
// 4. Group rollup oracle equivalence across `run`, `tree`, and `workflow` groups
//    for all 7 metrics (`cost`, `tokens`, `tool.errors`, `sessions`, `files.shared`,
//    `failed.rate`, `unended`) and all 5 comparison operators (`:`, `<`, `<=`, `>`, `>=`).
// 5. End-to-end query parity (`is:violating`, `invariant:<name>`, `-invariant:<name>`,
//    and default top-level `parentSessionId: null` visibility for session/run/tree/workflow rules)
//    between evaluation outcomes, SqliteIndexStore, and MemoryIndexStore.
//
// CODING_SH_PROP_RUNS=n raises the run count per property (default 100);
// CODING_SH_PROP_SEED=s replays a specific seed.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isFailureFlag } from "../../src/core/failure-flags.ts";
import type { IndexStore, Score } from "../../src/core/types.ts";
import { compileInvariants } from "../../src/invariants/compile.ts";
import { buildGroups, computeGroupMetrics, invariantScoreId, runInvariants } from "../../src/invariants/eval.ts";
import { expandPathPattern, matchAllowedPaths, normalizeRelPath, sanitizeScope } from "../../src/invariants/paths.ts";
import {
  GROUP_METRICS,
  parseInvariantsToml,
  type GroupMetric,
  type GroupOp,
  type InvariantGroup,
} from "../../src/invariants/schema.ts";
import { findSessions } from "../../src/query/run.ts";
import { parseWhere } from "../../src/query/where.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { forAll, gen, type Gen } from "../_prop.ts";

const RUNS = 100;
const BASE_TS = 1_750_000_000_000;
const REPO_POSIX = "/work/demo";
const REPO_WIN = "C:\\work\\demo";

// ---------------------------------------------------------------- helpers

function mkSession(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    agent: "codex",
    startedAt: BASE_TS,
    endedAt: BASE_TS + 60_000,
    repo: { root: REPO_POSIX, head: "abc123" },
    cwd: REPO_POSIX,
    flags: [],
    stats: {
      events: 2,
      turns: 1,
      toolCalls: 1,
      toolErrors: 0,
      filesChanged: 0,
      usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.1 },
    },
    ...over,
  };
}

function mkEvent(id: string, sessionId: string, kind: AgentEvent["kind"], payload: Record<string, unknown>, ts = BASE_TS + 1000): AgentEvent {
  return {
    v: 0,
    id,
    sessionId,
    agent: "codex",
    ts,
    kind,
    cwd: REPO_POSIX,
    payload,
  };
}

function round9(x: number): number {
  return Math.round(x * 1e9) / 1e9;
}

function cmpOp(actual: number, op: GroupOp, expected: number): boolean {
  if (op === ":") return actual === expected;
  if (op === "<") return actual < expected;
  if (op === "<=") return actual <= expected;
  if (op === ">") return actual > expected;
  return actual >= expected;
}

function normalizeScore(sc: Score): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: sc.id,
    target: sc.target,
    targetId: sc.targetId,
    name: sc.name,
    dataType: sc.dataType,
    value: sc.value,
    source: sc.source,
    by: sc.by,
    judgeVersion: sc.judgeVersion,
    ts: sc.ts,
  };
  if (sc.sessionId !== undefined) out.sessionId = sc.sessionId;
  if (sc.comment !== undefined) out.comment = sc.comment;
  return out;
}

function sortedScores(list: readonly Score[]): Record<string, unknown>[] {
  return [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(normalizeScore);
}

// ---------------------------------------------------------------- generators

const SAFE_SEG_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789._-";

const safeSegGen: Gen<string> = gen.filter(
  gen.string({ alphabet: SAFE_SEG_CHARS, minLength: 1, maxLength: 10, avgLength: 5 }),
  (s) => s !== "." && s !== "..",
);

const validScopeGen: Gen<string> = gen.map(
  gen.array(safeSegGen, { minLength: 1, maxLength: 3, avgLength: 2 }),
  (segs) => segs.join("/"),
);

const ADVERSARIAL_SCOPES = [
  "",
  " ",
  "\t",
  ".",
  "..",
  "../secret",
  "a/../../secret",
  "a/./b",
  "a//b",
  "/etc",
  "/work/demo",
  "packages/",
  "C:\\Windows",
  "C:/Windows",
  "C:foo",
  "~root",
  "~",
  "*",
  "**",
  "packages/*",
  "packages/**",
  "pkg/?",
  "{a,b}",
  "pkg/{a,b}",
  "pkg/[a-z]",
  "pkg\\sub",
  "!packages/auth",
  "pkg/!sub",
  "a\u0000b",
  "a\nb",
  "a\rb",
  "a b",
  "a,b",
  "a:b",
];

const adversarialScopeGen: Gen<string> = gen.frequency(
  [5, gen.pick(ADVERSARIAL_SCOPES)],
  [
    3,
    gen.map(
      gen.tuple(
        gen.pick(["", "a/", "../", "/", "C:\\", "C:", "~", "*", "!"]),
        gen.pick(["..", "*", "**", "?", "{a,b}", "[0]", "\\", "!", "\u0000", "\n", " ", ":", "//", "/.", ""]),
        gen.pick(["", "/secret", "/b", "x", "/"]),
      ),
      ([a, b, c]) => {
        const s = `${a}${b}${c}`;
        return sanitizeScope(s) === undefined ? s : `../${s}`;
      },
    ),
  ],
  [
    2,
    gen.map(
      gen.tuple(validScopeGen, gen.pick(["/..", "/*", "/**", "/{a,b}", "/!x", "\\x", "\u0000", " ", "/"])),
      ([base, bad]) => `${base}${bad}`,
    ),
  ],
);

const ADVERSARIAL_PATHS_POSIX = [
  "../outside.ts",
  "../../etc/passwd",
  "pkg/../../etc/passwd",
  "a/b/../../../secret.ts",
  "/outside/file.ts",
  "/etc/passwd",
  "/work/demo-other/file.ts",
  "/work/demo/../../etc/passwd",
  "//server/share/file.ts",
  "~/secret.ts",
  "C:\\outside\\file.ts",
  "C:rel.ts",
  "src/a\u0000b.ts",
  "src/a\nb.ts",
  "..",
  ".",
  "",
  "   ",
  "/work/demo",
];

const ADVERSARIAL_PATHS_WIN = [
  "..\\outside.ts",
  "pkg\\..\\..\\Windows\\win.ini",
  "D:\\work\\demo\\file.ts",
  "C:\\work\\demo2\\file.ts",
  "C:relative\\file.ts",
  "\\\\server\\share\\file.ts",
  "/d/work/demo/file.ts",
  "/etc/passwd",
  "src\\bad\u0000file.ts",
];

const escapingPathGen: Gen<{ raw: string; cwd: string; repoRoot: string }> = gen.frequency(
  [3, gen.map(gen.pick(ADVERSARIAL_PATHS_POSIX), (raw) => ({ raw, cwd: REPO_POSIX, repoRoot: REPO_POSIX }))],
  // Nested cwd !== repoRoot escaping past repoRoot.
  [
    2,
    gen.map(
      gen.tuple(
        gen.array(safeSegGen, { minLength: 1, maxLength: 3, avgLength: 2 }),
        gen.int(1, 4),
        safeSegGen,
      ),
      ([cwdSegs, extraUps, tail]) => {
        const ups = Array.from({ length: cwdSegs.length + extraUps }, () => "..");
        return {
          raw: [...ups, tail].join("/"),
          cwd: `${REPO_POSIX}/${cwdSegs.join("/")}`,
          repoRoot: REPO_POSIX,
        };
      },
    ),
  ],
  [
    2,
    gen.map(
      gen.tuple(
        gen.array(safeSegGen, { minLength: 0, maxLength: 3, avgLength: 1 }),
        gen.int(1, 5),
        safeSegGen,
      ),
      ([prefix, extraUps, tail]) => {
        const ups = Array.from({ length: prefix.length + extraUps }, () => "..");
        return {
          raw: [...prefix, ...ups, tail].join("/"),
          cwd: REPO_POSIX,
          repoRoot: REPO_POSIX,
        };
      },
    ),
  ],
  [2, gen.map(gen.pick(ADVERSARIAL_PATHS_WIN), (raw) => ({ raw, cwd: REPO_WIN, repoRoot: REPO_WIN }))],
  // UNC root must never alias POSIX paths.
  [
    1,
    gen.map(safeSegGen, (f) => ({
      raw: `/server/share/repo/${f}.ts`,
      cwd: "\\\\server\\share\\repo",
      repoRoot: "\\\\server\\share\\repo",
    })),
  ],
);

// ---------------------------------------------------------------- Property 1

describe("invariants formal properties", () => {
  test("property 1: path traversal & {scope} injection impossibility (non-vacuous, including cwd !== repoRoot)", async () => {
    let validMatches = 0;
    let nestedCwdMatches = 0;
    let outsideRejects = 0;
    let scopeRejects = 0;

    await forAll(
      gen.record({
        validScope: validScopeGen,
        badScope: adversarialScopeGen,
        subFile: gen.map(gen.array(safeSegGen, { minLength: 1, maxLength: 3 }), (s) => `${s.join("/")}.ts`),
        otherDir: safeSegGen,
        escapeCase: escapingPathGen,
      }),
      async ({ validScope, badScope, subFile, otherDir, escapeCase }) => {
        // 1a. Adversarial scope is always rejected by sanitizeScope and fail-closed on {scope}/**.
        assert.equal(sanitizeScope(badScope), undefined, `sanitizeScope must reject ${JSON.stringify(badScope)}`);
        assert.equal(expandPathPattern("{scope}/**", badScope), undefined);
        assert.equal(matchAllowedPaths(`${validScope}/${subFile}`, ["{scope}/**"], badScope), false);
        assert.equal(matchAllowedPaths(subFile, ["{scope}/**"], badScope), false);
        scopeRejects++;

        // 1b. Escaping / outside-repo path never normalizes to a repo-relative path and never matches any allowlist.
        const normEsc = normalizeRelPath(escapeCase.raw, escapeCase.cwd, escapeCase.repoRoot);
        assert.equal(normEsc, undefined, `normalizeRelPath must reject escaping path ${JSON.stringify(escapeCase.raw)}`);
        assert.equal(matchAllowedPaths(normEsc, ["**", "{scope}/**"], validScope), false);
        outsideRejects++;

        // 1c. Valid scope passes sanitizeScope and satisfies structural invariants.
        const clean = sanitizeScope(validScope);
        assert.equal(clean, validScope);
        assert.ok(
          clean.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== ".."),
          `accepted scope must have no empty, ".", or ".." segments: ${JSON.stringify(clean)}`,
        );
        assert.equal(clean.startsWith("/"), false);
        assert.equal(clean.endsWith("/"), false);
        assert.equal(/[*?{}[\]\\,:\s!]/.test(clean), false);

        // 1d. Non-vacuous positive checks: absolute inside repoRoot AND relative from nested cwd !== repoRoot.
        const insideRaw = `${REPO_POSIX}/${validScope}/${subFile}`;
        const insideRel = normalizeRelPath(insideRaw, REPO_POSIX, REPO_POSIX);
        assert.equal(insideRel, `${validScope}/${subFile}`);
        assert.equal(matchAllowedPaths(insideRel, ["{scope}/**"], clean), true);
        validMatches++;

        const nestedCwd = `${REPO_POSIX}/${validScope}`;
        const relFromNested = normalizeRelPath(`./${subFile}`, nestedCwd, REPO_POSIX);
        assert.equal(relFromNested, `${validScope}/${subFile}`);
        assert.equal(matchAllowedPaths(relFromNested, ["{scope}/**"], clean), true);
        nestedCwdMatches++;

        if (otherDir !== validScope.split("/")[0]) {
          assert.equal(matchAllowedPaths(`${otherDir}/${subFile}`, ["{scope}/**"], clean), false);
        }
      },
      { label: "invariants-path-scope-safety", runs: RUNS },
    );

    assert.ok(validMatches >= RUNS, "expected non-vacuous valid scope matches");
    assert.ok(nestedCwdMatches >= RUNS, "expected non-vacuous nested-cwd matches");
    assert.ok(outsideRejects >= RUNS, "expected non-vacuous outside-repo rejections");
    assert.ok(scopeRejects >= RUNS, "expected non-vacuous adversarial scope rejections");
  });

  // ---------------------------------------------------------------- Property 2

  test("property 2: linear-time / ReDoS freedom for multi-star and brace-alternation globs", async () => {
    let matchedCount = 0;
    let unmatchedCount = 0;
    let braceCases = 0;

    const pathologicalGen = gen.record({
      kind: gen.pick(["stars", "braces"] as const),
      stars: gen.int(6, 18),
      doubleStars: gen.int(2, 6),
      braceGroups: gen.int(6, 14),
      pathLen: gen.int(40, 120),
      shouldMatch: gen.bool,
    });

    const envRuns = Number(process.env.CODING_SH_PROP_RUNS);
    const effectiveRuns = Math.max(RUNS, Number.isInteger(envRuns) && envRuns > 0 ? envRuns : 0);

    const totalStart = performance.now();
    await forAll(
      pathologicalGen,
      ({ kind, stars, doubleStars, braceGroups, pathLen, shouldMatch }) => {
        let pattern: string;
        let path: string;
        if (kind === "stars") {
          const prefix = Array.from({ length: doubleStars }, () => "**").join("/");
          const seg = `${"*a".repeat(stars)}*b`;
          pattern = `${prefix}/${seg}`;
          path = `dir/sub/${"a".repeat(pathLen)}${shouldMatch ? "b" : "c"}`;
        } else {
          braceCases++;
          pattern = `**/${"{a,aa}".repeat(braceGroups)}*b`;
          path = `dir/sub/${"a".repeat(Math.max(pathLen, braceGroups * 2))}${shouldMatch ? "b" : "c"}`;
        }

        const t0 = performance.now();
        const hit = matchAllowedPaths(path, [pattern], undefined);
        const elapsed = performance.now() - t0;

        assert.equal(hit, shouldMatch, `unexpected match result for ${pattern}`);
        assert.ok(elapsed < 1500, `glob evaluation took ${elapsed.toFixed(1)}ms (>= 1500ms)`);
        if (hit) matchedCount++;
        else unmatchedCount++;
      },
      { label: "invariants-redos-freedom", runs: RUNS },
    );

    const totalMs = performance.now() - totalStart;
    const scaledLimitMs = Math.max(15_000, effectiveRuns * 50);
    assert.ok(totalMs < scaledLimitMs, `total ReDoS sweep took ${totalMs.toFixed(1)}ms (budget ${scaledLimitMs}ms)`);
    assert.ok(matchedCount > 0, "expected non-vacuous matching cases");
    assert.ok(unmatchedCount > 0, "expected non-vacuous non-matching cases");
    assert.ok(braceCases > 0, "expected non-vacuous brace-alternation cases");
  });

  // ---------------------------------------------------------------- Property 3

  test("property 3: idempotency, secret redaction, and comment clearing on SQLite and Memory stores", async () => {
    const toml = `
[[invariant]]
name = "low-errors"
expect = "tool.errors<2"

[[invariant]]
name = "scoped-files"
paths = ["{scope}/**"]
`;
    const compiled = compileInvariants(parseInvariantsToml(toml, "/work/demo/.coding.sh/invariants.toml", "repo"));

    const SECRET = "sk-ant-api03-propsecret1234567890abcdef123456";
    let idempotentRuns = 0;
    let fixedFlips = 0;
    let redactedViolations = 0;
    let sqlite: SqliteIndexStore | undefined;

    try {
      sqlite = await SqliteIndexStore.open(":memory:");
      let seq = 0;

      await forAll(
        gen.record({
          toolErrors: gen.int(0, 5),
          scope: validScopeGen,
          badFile: gen.bool,
          secretToken: gen.pick([SECRET, "plain-note"]),
        }),
        async ({ toolErrors, scope, badFile, secretToken }) => {
          seq++;
          const sid = `prop3_${seq}`;
          const memory = new MemoryIndexStore();
          const s = mkSession(sid, {
            startedAt: BASE_TS + seq * 1000,
            endedAt: BASE_TS + seq * 1000 + 5000,
            stats: {
              events: 3,
              turns: 1,
              toolCalls: 2,
              toolErrors,
              filesChanged: 1,
              usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.05 },
            },
          });
          const badPath = `outside_${seq}/${secretToken}/file.ts`;
          const events: AgentEvent[] = [
            mkEvent(`${sid}_e1`, sid, "session.start", { scope }, BASE_TS + seq * 1000),
            mkEvent(
              `${sid}_e2`,
              sid,
              "file.change",
              { path: badFile ? badPath : `${scope}/ok.ts` },
              BASE_TS + seq * 1000 + 1000,
            ),
          ];

          for (const store of [sqlite!, memory] as IndexStore[]) {
            await store.upsertSession(s);
            await store.putEvents(events);
          }

          const env: NodeJS.ProcessEnv = {};
          const now = () => BASE_TS + seq * 1000 + 10_000;

          // Pass 1 on both stores.
          const r1Sql = await runInvariants({ index: sqlite!, env }, { invariants: compiled, sessions: [s], now });
          const r1Mem = await runInvariants({ index: memory, env }, { invariants: compiled, sessions: [s], now });
          assert.equal(r1Sql.checked, 2);
          assert.equal(r1Mem.checked, 2);
          assert.equal(r1Sql.written, 2);
          assert.equal(r1Mem.written, 2);

          const scoresSql1 = await sqlite!.listScores({ source: "monitor", by: "invariant", sessionId: sid });
          const scoresMem1 = await memory.listScores({ source: "monitor", by: "invariant", sessionId: sid });
          assert.deepEqual(sortedScores(scoresSql1), sortedScores(scoresMem1));
          assert.equal(scoresSql1.length, 2);

          // Secret redaction check: raw secret token must NEVER appear in persisted violation comments.
          if (badFile && secretToken === SECRET) {
            const scPath = scoresSql1.find((sc) => sc.name === "scoped-files")!;
            assert.equal(scPath.value, false);
            assert.ok(typeof scPath.comment === "string" && !scPath.comment.includes(SECRET), "secret token must be redacted in score comment");
            redactedViolations++;
          }

          // Pass 2: strictly idempotent (zero writes, zero duplicates, identical rows).
          const r2Sql = await runInvariants({ index: sqlite!, env }, { invariants: compiled, sessions: [s], now: () => now() + 5000 });
          const r2Mem = await runInvariants({ index: memory, env }, { invariants: compiled, sessions: [s], now: () => now() + 5000 });
          assert.equal(r2Sql.written, 0);
          assert.equal(r2Mem.written, 0);
          assert.equal(r2Sql.skipped, 2);
          assert.equal(r2Mem.skipped, 2);

          const scoresSql2 = await sqlite!.listScores({ source: "monitor", by: "invariant", sessionId: sid });
          const scoresMem2 = await memory.listScores({ source: "monitor", by: "invariant", sessionId: sid });
          assert.deepEqual(sortedScores(scoresSql2), sortedScores(scoresSql1));
          assert.deepEqual(sortedScores(scoresMem2), sortedScores(scoresMem1));
          idempotentRuns++;

          // Fix any violation and verify false -> true + comment cleared in place.
          if (toolErrors >= 2 || badFile) {
            const fixedSession = mkSession(sid, {
              ...s,
              stats: { ...s.stats, toolErrors: 0 },
            });
            const fixedMemory = new MemoryIndexStore();
            await fixedMemory.upsertSession(fixedSession);
            for (const sc of scoresMem2) await fixedMemory.putScore(sc);
            await fixedMemory.putEvents([
              mkEvent(`${sid}_e1`, sid, "session.start", { scope }, BASE_TS + seq * 1000),
              mkEvent(`${sid}_e2`, sid, "file.change", { path: `${scope}/ok.ts` }, BASE_TS + seq * 1000 + 1000),
            ]);

            await sqlite!.upsertSession(fixedSession);
            const r3Sql = await runInvariants({ index: sqlite!, env }, { invariants: [compiled[0]!], sessions: [fixedSession], now: () => now() + 9000 });
            const r3Mem = await runInvariants({ index: fixedMemory, env }, { invariants: compiled, sessions: [fixedSession], now: () => now() + 9000 });

            if (toolErrors >= 2) {
              assert.equal(r3Sql.written, 1);
              const lowId = invariantScoreId("session", sid, "low-errors");
              const sqlLow = (await sqlite!.listScores({ source: "monitor", by: "invariant", sessionId: sid })).find((x) => x.id === lowId);
              assert.ok(sqlLow);
              assert.equal(sqlLow.value, true);
              assert.equal(sqlLow.comment, undefined, "SQLite fixed violation must clear old comment");
            }

            assert.equal(r3Mem.violations, 0);
            const memAfter = await fixedMemory.listScores({ source: "monitor", by: "invariant", sessionId: sid });
            assert.equal(memAfter.length, 2, "must update in place with zero duplicate rows");
            for (const sc of memAfter) {
              assert.equal(sc.value, true);
              assert.equal(sc.comment, undefined, "Memory fixed violation must clear old comment");
            }
            fixedFlips++;
          }

          await sqlite!.deleteSessions([sid]);
          await sqlite!.deleteScores({ source: "monitor", by: "invariant" });
        },
        { label: "invariants-idempotency-comment-clearing", runs: RUNS },
      );
    } finally {
      await sqlite?.close();
    }

    assert.ok(idempotentRuns >= RUNS, "expected non-vacuous idempotency checks");
    assert.ok(fixedFlips > 0, "expected non-vacuous violation -> fix transitions");
    assert.ok(redactedViolations > 0, "expected non-vacuous secret redaction checks");
  });

  // ---------------------------------------------------------------- Property 4

  test("property 4: group rollup oracle equivalence (run, tree, workflow × all 7 metrics)", async () => {
    const ops: readonly GroupOp[] = [":", "<", "<=", ">", ">="];
    const groupKinds: readonly InvariantGroup[] = ["run", "tree", "workflow"];
    const flagsPool = ["no-verification", "repeated-tool-failure", "compaction", "step-retried", "resumed", "skill:pdf", "gateway:vercel"];
    const filesPool = [
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
      `${REPO_POSIX}/src/a.ts`,
      "./src/b.ts",
      "../escape.ts",
    ];

    interface GenSessionSpec {
      runSlot: number;
      parentIdx: number;
      workflowSlot: number;
      costCents: number;
      inTok: number;
      outTok: number;
      cacheRead: number;
      cacheWrite: number;
      toolErrors: number;
      ended: boolean;
      flags: string[];
      files: string[];
    }

    const sessionSpecGen: Gen<GenSessionSpec> = gen.record({
      runSlot: gen.int(0, 2),
      parentIdx: gen.int(-2, 4),
      workflowSlot: gen.int(0, 2),
      costCents: gen.int(0, 250),
      inTok: gen.int(0, 5000),
      outTok: gen.int(0, 2000),
      cacheRead: gen.int(0, 1000),
      cacheWrite: gen.int(0, 500),
      toolErrors: gen.int(0, 6),
      ended: gen.bool,
      flags: gen.array(gen.pick(flagsPool), { maxLength: 3 }),
      files: gen.array(gen.pick(filesPool), { maxLength: 3 }),
    });

    const metricHits = new Set<GroupMetric>();
    const groupHits = new Set<InvariantGroup>();
    let passCount = 0;
    let failCount = 0;

    await forAll(
      gen.record({
        kind: gen.pick(groupKinds),
        metric: gen.pick(GROUP_METRICS),
        op: gen.pick(ops),
        specs: gen.array(sessionSpecGen, { minLength: 2, maxLength: 6, avgLength: 4 }),
      }),
      async ({ kind, metric, op, specs }) => {
        const memory = new MemoryIndexStore();
        const sessions: Session[] = [];
        const eventsById = new Map<string, AgentEvent[]>();

        for (let i = 0; i < specs.length; i++) {
          const sp = specs[i]!;
          const id = `g_${i}`;
          const s = mkSession(id, {
            startedAt: BASE_TS + i * 1000,
            endedAt: sp.ended ? BASE_TS + i * 1000 + 500 : undefined,
            flags: sp.flags,
            stats: {
              events: sp.files.length + 1,
              turns: 1,
              toolCalls: 1,
              toolErrors: sp.toolErrors,
              filesChanged: sp.files.length,
              usage: {
                inputTokens: sp.inTok,
                outputTokens: sp.outTok,
                cacheReadTokens: sp.cacheRead,
                cacheWriteTokens: sp.cacheWrite,
                costUsd: sp.costCents / 100,
              },
            },
          });
          if (sp.runSlot > 0) s.runId = `run_${sp.runSlot}`;
          if (sp.parentIdx === -2) {
            s.parent = { sessionId: "missing_parent" };
            if (sp.workflowSlot > 0) s.parent.workflowId = `wf_${sp.workflowSlot}`;
          } else if (i > 0 && sp.parentIdx >= 0) {
            const pIdx = sp.parentIdx % i;
            s.parent = { sessionId: `g_${pIdx}` };
            if (sp.workflowSlot > 0) s.parent.workflowId = `wf_${sp.workflowSlot}`;
          } else if (sp.workflowSlot > 0) {
            s.parent = { sessionId: "host_wf", workflowId: `wf_${sp.workflowSlot}` };
          }

          const evs: AgentEvent[] = sp.files.map((fp, fi) =>
            mkEvent(`${id}_f${fi}`, id, "file.change", { path: fp }, BASE_TS + i * 1000 + fi + 1),
          );
          sessions.push(s);
          eventsById.set(id, evs);
          await memory.upsertSession(s);
          if (evs.length) await memory.putEvents(evs);
        }

        // Independent naive oracle for group partitioning, H3 top-level host targeting, & metrics.
        const byId = new Map(sessions.map((s) => [s.id, s]));
        const oracleRootOf = (start: Session): string => {
          let cur = start;
          const seen = new Set([cur.id]);
          let rootKey = cur.id;
          while (cur.parent?.sessionId && !seen.has(cur.parent.sessionId)) {
            const p = byId.get(cur.parent.sessionId);
            if (!p) {
              rootKey = cur.parent.sessionId;
              break;
            }
            seen.add(p.id);
            cur = p;
            rootKey = cur.id;
          }
          return rootKey;
        };

        const oracleBuckets = new Map<string, { target: "session" | "run"; targetId: string; members: Session[] }>();
        for (const s of sessions) {
          if (kind === "run") {
            if (!s.runId) continue;
            const b = oracleBuckets.get(s.runId) ?? { target: "run" as const, targetId: s.runId, members: [] };
            b.members.push(s);
            oracleBuckets.set(s.runId, b);
          } else if (kind === "tree") {
            const rootKey = oracleRootOf(s);
            const b = oracleBuckets.get(rootKey) ?? {
              target: "session" as const,
              targetId: byId.has(rootKey) ? rootKey : "",
              members: [],
            };
            b.members.push(s);
            oracleBuckets.set(rootKey, b);
          } else {
            let cur: Session | undefined = s;
            const seen = new Set([s.id]);
            let wfKey: string | undefined;
            let hostId: string | undefined;
            while (cur) {
              if (cur.parent?.workflowId) {
                hostId = cur.parent.sessionId;
                wfKey = `${hostId}/workflow/${cur.parent.workflowId}`;
                break;
              }
              const pid = cur.parent?.sessionId;
              if (!pid || seen.has(pid)) break;
              seen.add(pid);
              cur = byId.get(pid);
            }
            if (!wfKey || !hostId) continue;
            let targetHost = "";
            const hostSess = byId.get(hostId);
            if (hostSess) {
              const top = oracleRootOf(hostSess);
              targetHost = byId.has(top) ? top : hostSess.id;
            }
            const b = oracleBuckets.get(wfKey) ?? {
              target: "session" as const,
              targetId: targetHost,
              members: [],
            };
            b.members.push(s);
            oracleBuckets.set(wfKey, b);
          }
        }

        for (const b of oracleBuckets.values()) {
          b.members.sort((a, b2) => a.startedAt - b2.startedAt || (a.id < b2.id ? -1 : a.id > b2.id ? 1 : 0));
          if (!b.targetId) b.targetId = b.members[0]!.id;
        }

        const actualGroups = buildGroups(kind, sessions, byId);
        assert.equal(actualGroups.length, oracleBuckets.size);

        let thresholdStr = "1";
        let thresholdNum = 1;
        if (metric === "cost") {
          thresholdStr = "1.5";
          thresholdNum = 1.5;
        } else if (metric === "tokens") {
          thresholdStr = "5000";
          thresholdNum = 5000;
        } else if (metric === "tool.errors") {
          thresholdStr = "3";
          thresholdNum = 3;
        } else if (metric === "sessions") {
          thresholdStr = "2";
          thresholdNum = 2;
        } else if (metric === "files.shared") {
          thresholdStr = "0";
          thresholdNum = 0;
        } else if (metric === "failed.rate") {
          thresholdStr = "0.5";
          thresholdNum = 0.5;
        } else if (metric === "unended") {
          thresholdStr = "1";
          thresholdNum = 1;
        }

        const toml = `
[[invariant]]
name = "grp-check"
group = "${kind}"
expect = "${metric}${op}${thresholdStr}"
`;
        const compiled = compileInvariants(parseInvariantsToml(toml, "/work/demo/.coding.sh/invariants.toml", "repo"));
        const res = await runInvariants(
          { index: memory, env: {} },
          { invariants: compiled, sessions, includeActive: true, now: () => BASE_TS + 100_000 },
        );

        const scores = await memory.listScores({ source: "monitor", by: "invariant" });
        assert.equal(scores.length, oracleBuckets.size);

        for (const g of actualGroups) {
          const ob = oracleBuckets.get(g.key);
          assert.ok(ob, `missing oracle bucket ${g.key}`);
          assert.equal(g.target, ob.target);
          assert.equal(g.targetId, ob.targetId);
          assert.deepEqual(
            g.members.map((m) => m.id),
            ob.members.map((m) => m.id),
          );

          const oCost = round9(ob.members.reduce((sum, m) => sum + (m.stats?.usage?.costUsd ?? 0), 0));
          const oTokens = ob.members.reduce((sum, m) => {
            const u = m.stats?.usage;
            return sum + (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0) + (u?.cacheReadTokens ?? 0) + (u?.cacheWriteTokens ?? 0);
          }, 0);
          const oToolErrors = ob.members.reduce((sum, m) => sum + (m.stats?.toolErrors ?? 0), 0);
          const oSessions = ob.members.length;
          const oFailedRate = ob.members.filter((m) => (m.flags ?? []).some(isFailureFlag)).length / ob.members.length;
          const oUnended = ob.members.filter((m) => m.endedAt === undefined).length;
          const fileTouchers = new Map<string, Set<string>>();
          for (const m of ob.members) {
            const repoScope = m.repo?.main ?? m.repo?.root ?? "";
            for (const ev of eventsById.get(m.id) ?? []) {
              const rel = normalizeRelPath(String(ev.payload.path ?? ""), m.cwd, m.repo?.root);
              if (!rel) continue;
              const fk = `${repoScope}\0${rel}`;
              const set = fileTouchers.get(fk) ?? new Set<string>();
              set.add(m.id);
              fileTouchers.set(fk, set);
            }
          }
          const oFilesShared = [...fileTouchers.values()].filter((s) => s.size > 1).length;

          const snap = await computeGroupMetrics(g.members, true, async (s) => eventsById.get(s.id) ?? []);
          assert.equal(snap.cost, oCost);
          assert.equal(snap.tokens, oTokens);
          assert.equal(snap["tool.errors"], oToolErrors);
          assert.equal(snap.sessions, oSessions);
          assert.equal(snap["files.shared"], oFilesShared);
          assert.equal(snap["failed.rate"], oFailedRate);
          assert.equal(snap.unended, oUnended);

          const oracleVal: Record<GroupMetric, number> = {
            cost: oCost,
            tokens: oTokens,
            "tool.errors": oToolErrors,
            sessions: oSessions,
            "files.shared": oFilesShared,
            "failed.rate": oFailedRate,
            unended: oUnended,
          };
          const expectedPass = cmpOp(oracleVal[metric], op, thresholdNum);
          const scoreId = invariantScoreId(kind, g.key, "grp-check");
          const stored = scores.find((sc) => sc.id === scoreId);
          assert.ok(stored, `missing score ${scoreId}`);
          assert.equal(stored.value, expectedPass);
          if (expectedPass) {
            assert.equal(stored.comment, undefined);
            passCount++;
          } else {
            assert.ok(typeof stored.comment === "string" && stored.comment.length > 0);
            failCount++;
          }
        }

        assert.equal(res.checked, oracleBuckets.size);
        metricHits.add(metric);
        groupHits.add(kind);
      },
      { label: "invariants-group-oracle-equivalence", runs: RUNS },
    );

    assert.equal(metricHits.size, GROUP_METRICS.length, "all 7 group metrics must be exercised");
    assert.equal(groupHits.size, 3, "all 3 group kinds must be exercised");
    assert.ok(passCount > 0 && failCount > 0, "both passing and failing group outcomes must occur");
  });

  // ---------------------------------------------------------------- Property 5

  test("property 5: end-to-end query parity (session, run, tree, workflow & default top-level visibility) across SQLite and Memory", async () => {
    const toml = `
[[invariant]]
name = "err-cap"
expect = "tool.errors<2"

[[invariant]]
name = "scope-fence"
paths = ["{scope}/**"]

[[invariant]]
name = "run-budget"
group = "run"
expect = "cost<=1"

[[invariant]]
name = "tree-size"
group = "tree"
expect = "sessions<=2"

[[invariant]]
name = "wf-budget"
group = "workflow"
expect = "cost<=0.8"
`;
    const compiled = compileInvariants(parseInvariantsToml(toml, "/work/demo/.coding.sh/invariants.toml", "repo"));

    let sessionViolHits = 0;
    let runViolHits = 0;
    let treeViolHits = 0;
    let workflowViolHits = 0;
    let cleanHits = 0;

    const specGen = gen.record({
      runSlot: gen.int(0, 2),
      isChildOfFirst: gen.bool,
      workflowSlot: gen.int(0, 2),
      toolErrors: gen.int(0, 3),
      costCents: gen.int(10, 90),
      hasScope: gen.bool,
      outsideScope: gen.bool,
    });

    // Lift SqliteIndexStore out of forAll (M5) and clean rows per iteration with deleteSessions + deleteScores.
    const sqlite = await SqliteIndexStore.open(":memory:");
    try {
      await forAll(
        gen.array(specGen, { minLength: 2, maxLength: 6, avgLength: 4 }),
        async (specs) => {
          const memory = new MemoryIndexStore();
          const sessions: Session[] = [];
          const sessionIds: string[] = [];

          for (let i = 0; i < specs.length; i++) {
            const sp = specs[i]!;
            const id = `q_${i}`;
            sessionIds.push(id);
            const s = mkSession(id, {
              startedAt: BASE_TS + i * 1000,
              endedAt: BASE_TS + i * 1000 + 500,
              stats: {
                events: 2,
                turns: 1,
                toolCalls: 1,
                toolErrors: sp.toolErrors,
                filesChanged: 1,
                usage: { inputTokens: 100, outputTokens: 50, costUsd: sp.costCents / 100 },
              },
            });
            if (sp.runSlot > 0) s.runId = `run_${sp.runSlot}`;
            if (i > 0 && sp.isChildOfFirst) {
              s.parent = { sessionId: "q_0" };
              if (sp.workflowSlot > 0) s.parent.workflowId = `wf_${sp.workflowSlot}`;
            }

            const evs: AgentEvent[] = [];
            if (sp.hasScope) {
              evs.push(mkEvent(`${id}_s`, id, "session.start", { scope: "pkg/a" }, BASE_TS + i * 1000));
            }
            evs.push(
              mkEvent(
                `${id}_f`,
                id,
                "file.change",
                { path: sp.outsideScope ? "pkg/b/x.ts" : "pkg/a/x.ts" },
                BASE_TS + i * 1000 + 100,
              ),
            );
            sessions.push(s);
            for (const store of [sqlite, memory] as IndexStore[]) {
              await store.upsertSession(s);
              await store.putEvents(evs);
            }
          }

          try {
            const env: NodeJS.ProcessEnv = {};
            const now = () => BASE_TS + 100_000;
            const rSql = await runInvariants({ index: sqlite, env }, { invariants: compiled, now });
            const rMem = await runInvariants({ index: memory, env }, { invariants: compiled, now });

            assert.equal(rSql.violations, rMem.violations);
            const sqlScores = await sqlite.listScores({ source: "monitor", by: "invariant" });
            const memScores = await memory.listScores({ source: "monitor", by: "invariant" });
            assert.deepEqual(sortedScores(sqlScores), sortedScores(memScores));

            const violByName = new Map<string, Set<string>>();
            const anyViol = new Set<string>();
            for (const inv of rSql.invariants) {
              const set = new Set<string>();
              for (const v of inv.violations) {
                if (v.target === "session") {
                  set.add(v.targetId);
                  anyViol.add(v.targetId);
                  if (v.group === "tree") treeViolHits++;
                  else if (v.group === "workflow") workflowViolHits++;
                  else sessionViolHits++;
                } else if (v.target === "run") {
                  for (const s of sessions) {
                    if (s.runId === v.targetId) {
                      set.add(s.id);
                      anyViol.add(s.id);
                      runViolHits++;
                    }
                  }
                }
              }
              violByName.set(inv.name, set);
            }

            const allIds = sessions.map((s) => s.id).sort();
            const topLevelIds = new Set(sessions.filter((s) => s.parent === undefined).map((s) => s.id));
            const idsOf = (list: readonly Session[]) => list.map((s) => s.id).sort();

            const expectedViol = [...anyViol].sort();
            const expectedClean = allIds.filter((id) => !anyViol.has(id));
            if (expectedClean.length > 0) cleanHits++;

            // Verify both full sessions AND default top-level (parentSessionId: null) visibility!
            for (const qText of ["is:violating", "-is:violating"]) {
              const q = parseWhere(qText);
              const expected = qText === "is:violating" ? expectedViol : expectedClean;
              const gotSql = idsOf((await findSessions(sqlite, q)).sessions);
              const gotMem = idsOf((await findSessions(memory, q)).sessions);
              assert.deepEqual(gotSql, expected, `SQLite mismatch for ${qText}`);
              assert.deepEqual(gotMem, expected, `Memory mismatch for ${qText}`);

              const expectedTop = expected.filter((id) => topLevelIds.has(id));
              const gotSqlTop = idsOf((await findSessions(sqlite, q, { filter: { parentSessionId: null } })).sessions);
              const gotMemTop = idsOf((await findSessions(memory, q, { filter: { parentSessionId: null } })).sessions);
              assert.deepEqual(gotSqlTop, expectedTop, `SQLite top-level mismatch for ${qText}`);
              assert.deepEqual(gotMemTop, expectedTop, `Memory top-level mismatch for ${qText}`);
            }

            for (const name of ["err-cap", "scope-fence", "run-budget", "tree-size", "wf-budget"]) {
              const expSet = violByName.get(name) ?? new Set<string>();
              const expPos = [...expSet].sort();
              const expNeg = allIds.filter((id) => !expSet.has(id));
              const expCompound = expectedViol.filter((id) => !expSet.has(id));

              for (const [qText, exp] of [
                [`invariant:${name}`, expPos],
                [`-invariant:${name}`, expNeg],
                [`is:violating -invariant:${name}`, expCompound],
              ] as const) {
                const q = parseWhere(qText);
                const gotSql = idsOf((await findSessions(sqlite, q)).sessions);
                const gotMem = idsOf((await findSessions(memory, q)).sessions);
                assert.deepEqual(gotSql, exp, `SQLite mismatch for ${qText}`);
                assert.deepEqual(gotMem, exp, `Memory mismatch for ${qText}`);
              }
            }
          } finally {
            await sqlite.deleteSessions(sessionIds);
            await sqlite.deleteScores({ source: "monitor", by: "invariant" });
          }
        },
        { label: "invariants-query-parity", runs: RUNS },
      );
    } finally {
      await sqlite.close();
    }

    assert.ok(sessionViolHits > 0, "expected non-vacuous session-targeted violations");
    assert.ok(runViolHits > 0, "expected non-vacuous run-targeted violations");
    assert.ok(treeViolHits > 0, "expected non-vacuous tree-targeted violations");
    assert.ok(workflowViolHits > 0, "expected non-vacuous workflow-targeted violations");
    assert.ok(cleanHits > 0, "expected non-vacuous non-violating sessions");
  });
});
