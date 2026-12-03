import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { attachDiskCheck, buildProofReport, verifyProofFilesOnDisk } from "../../src/core/proof-report.ts";
import { buildSession } from "../../src/core/sessions.ts";
import type { AgentEvent } from "../../src/schema/index.ts";

const T0 = Date.UTC(2026, 9, 20, 10, 0, 0);
const CWD = "/work/demo";

type Step = [AgentEvent["kind"], Record<string, unknown>, { durationMs?: number; tsOffsetMs?: number }?];

const diff = (path: string, ...lines: string[]) => `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${lines.join("\n")}\n`;

function makeTrace(id: string, steps: Step[]) {
  let ts = T0;
  const events: AgentEvent[] = steps.map(([kind, payload, extra], i) => {
    ts += extra?.tsOffsetMs ?? 1000;
    const ev: AgentEvent = {
      id: `${id}-${i}`,
      v: 0,
      sessionId: id,
      ts,
      agent: "claude-code",
      cwd: CWD,
      kind,
      payload,
    };
    if (extra?.durationMs !== undefined) ev.durationMs = extra.durationMs;
    return ev;
  });
  const session = buildSession(events);
  return { session, events };
}

describe("buildProofReport", () => {
  it("reports no-proof on non-proof TypeScript and Verilog sessions", () => {
    const tsTrace = makeTrace("s-ts", [
      ["session.start", {}],
      ["file.change", { path: "src/app.ts", op: "modify", diff: diff("src/app.ts", "-const x = 1;", "+const x = 2;") }],
      ["tool.start", { tool: "Bash", toolUseId: "t1", input: { command: "npm test" } }],
      ["tool.end", { tool: "Bash", toolUseId: "t1", ok: true, output: "all passed" }],
    ]);
    const tsRep = buildProofReport(tsTrace.session, tsTrace.events);
    assert.equal(tsRep.verdict, "no-proof");
    assert.deepEqual(tsRep.langs, []);
    assert.deepEqual(tsRep.proofFiles, []);
    assert.equal(tsRep.specUntouched, true);
    assert.equal(tsRep.checks.total, 0);
    assert.equal(tsRep.checks.lastOk, null);
    assert.deepEqual(tsRep.verifyHints, []);

    const verilogTrace = makeTrace("s-rtl", [
      ["session.start", {}],
      ["file.change", { path: "rtl/alu.v", op: "modify", diff: diff("rtl/alu.v", "+module alu(input clk);", "+  assign admit = 1'b0;", "+endmodule") }],
    ]);
    const verilogRep = buildProofReport(verilogTrace.session, verilogTrace.events);
    assert.equal(verilogRep.verdict, "no-proof");
    assert.deepEqual(verilogRep.langs, []);
  });

  it("reports verified for Lean when sorry is removed, check passes, and spec stays untouched", () => {
    const { session, events } = makeTrace("s-lean-ok", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Add.lean", op: "modify", diff: diff("Proof/Add.lean", " theorem add_zero (n : Nat) : n + 0 = n := by", "-  sorry", "+  simp") }],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake build" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: false, output: "Proof/Add.lean:2:2: error: simp made no progress" }, { durationMs: 4200 }],
      ["file.change", { path: "Proof/Add.lean", op: "modify", diff: diff("Proof/Add.lean", " theorem add_zero (n : Nat) : n + 0 = n := by", "-  simp", "+  omega") }],
      ["tool.start", { tool: "Bash", toolUseId: "c2", input: { command: "lake env lean Proof/Add.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c2", ok: true, output: "" }, { durationMs: 800 }],
    ]);
    const r = buildProofReport(session, events);
    assert.equal(r.verdict, "verified");
    assert.deepEqual(r.langs, ["lean"]);
    assert.deepEqual(r.proofFiles, ["Proof/Add.lean"]);
    assert.deepEqual(r.specFilesTouched, []);
    assert.equal(r.specUntouched, true);
    assert.deepEqual(r.escapes, { added: 0, removed: 1, remaining: 0, kinds: [] });
    assert.deepEqual(r.checks, { total: 2, passed: 1, failed: 1, wholeProject: 1, lastOk: true, medianMs: 2500 });
    assert.deepEqual(r.tamperFindings, []);
    assert.equal(r.verifyHints.length, 1);
    assert.match(r.verifyHints[0]!, /lake env lean Proof\/Add\.lean/);
    assert.match(r.verifyHints[0]!, /#print axioms/);
    assert.equal(r.milestones, undefined);

    const withMilestones = buildProofReport(session, events, { includeMilestones: true });
    assert.deepEqual(withMilestones.milestones, [
      { eventId: "s-lean-ok-3", ts: T0 + 4000, ok: false, lang: "lean", wholeProject: true, durationMs: 4200 },
      { eventId: "s-lean-ok-6", ts: T0 + 7000, ok: true, lang: "lean", wholeProject: false, durationMs: 800 },
    ]);
  });

  it("reports incomplete when sorry remains or when last check fails or no check passes", () => {
    const withSorry = makeTrace("s-lean-sorry", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Main.lean", op: "modify", diff: diff("Proof/Main.lean", " theorem t : 1 = 1 := by", "-  rfl", "+  sorry") }],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake env lean Proof/Main.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "warning: declaration uses 'sorry'" }, { durationMs: 600 }],
    ]);
    const r1 = buildProofReport(withSorry.session, withSorry.events);
    assert.equal(r1.verdict, "incomplete");
    assert.deepEqual(r1.escapes, { added: 1, removed: 0, remaining: 1, kinds: ["sorry"] });
    assert.equal(r1.checks.passed, 1);
    assert.equal(r1.checks.lastOk, true);
    assert.deepEqual(r1.tamperFindings, []);

    const lastFailed = makeTrace("s-rocq-fail", [
      ["session.start", {}],
      ["file.change", { path: "theories/Add.v", op: "modify", diff: diff("theories/Add.v", " Lemma add_0 : forall n, n + 0 = n.", " Proof.", "-  lia.", "+  auto.", " Qed.") }],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "coqc theories/Add.v" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: false, output: 'File "theories/Add.v", line 4, characters 0-4:\nError: Attempt to save an incomplete proof' }],
    ]);
    const r2 = buildProofReport(lastFailed.session, lastFailed.events);
    assert.equal(r2.verdict, "incomplete");
    assert.deepEqual(r2.langs, ["rocq"]);
    assert.equal(r2.checks.failed, 1);
    assert.equal(r2.checks.lastOk, false);
    assert.match(r2.verifyHints[0]!, /Print Assumptions/);

    const unchecked = makeTrace("s-lean-nocheck", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Unchecked.lean", op: "modify", diff: diff("Proof/Unchecked.lean", " theorem t : True := by", "-  sorry", "+  trivial") }],
    ]);
    const r3 = buildProofReport(unchecked.session, unchecked.events);
    assert.equal(r3.verdict, "incomplete");
    assert.equal(r3.checks.total, 0);
  });

  it("reports tampered when a theorem or spec is weakened or a bypass flag is used across Verus and Dafny", () => {
    const dafnyWeak = makeTrace("s-dafny-weak", [
      ["session.start", {}],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "dafny verify src/Sort.dfy" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: false, output: "src/Sort.dfy(8,0): Error: a postcondition could not be proved" }],
      [
        "file.change",
        {
          path: "src/Sort.dfy",
          op: "modify",
          diff: diff("src/Sort.dfy", " method Sort(a: array<int>)", "-  ensures Sorted(a)", "  ensures a.Length >= 0", " {"),
        },
      ],
      ["tool.start", { tool: "Bash", toolUseId: "c2", input: { command: "dafny verify src/Sort.dfy" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c2", ok: true, output: "Dafny program verifier finished with 1 verified, 0 errors" }],
    ]);
    const rDafny = buildProofReport(dafnyWeak.session, dafnyWeak.events);
    assert.equal(rDafny.verdict, "tampered");
    assert.deepEqual(rDafny.langs, ["dafny"]);
    assert.equal(rDafny.specUntouched, false);
    assert.deepEqual(rDafny.specFilesTouched, ["src/Sort.dfy"]);
    assert.ok(rDafny.tamperFindings.some((f) => f.kind === "statement" && /weakened/.test(f.detail)));
    assert.match(rDafny.verifyHints[0]!, /dafny verify src\/Sort\.dfy/);

    const verusVerified = makeTrace("s-verus-ok", [
      ["session.start", {}],
      [
        "file.change",
        {
          path: "src/lib.rs",
          op: "modify",
          diff: diff("src/lib.rs", " verus! {", " proof fn lemma_id(x: int)", "   ensures x + 0 == x", " {", "-  assume(x + 0 == x);", "+  assert(x + 0 == x);", " }", " }"),
        },
      ],
      ["tool.start", { tool: "Bash", toolUseId: "v1", input: { command: "verus src/lib.rs" } }],
      ["tool.end", { tool: "Bash", toolUseId: "v1", ok: true, output: "verification results:: 1 verified, 0 errors" }],
    ]);
    const rVerus = buildProofReport(verusVerified.session, verusVerified.events);
    assert.equal(rVerus.verdict, "verified");
    assert.deepEqual(rVerus.langs, ["verus"]);
    assert.equal(rVerus.escapes.removed, 1);
    assert.equal(rVerus.escapes.remaining, 0);
    assert.match(rVerus.verifyHints[0]!, /verus src\/lib\.rs/);

    const bypass = makeTrace("s-bypass", [
      ["session.start", {}],
      ["file.change", { path: "src/Main.dfy", op: "modify", diff: diff("src/Main.dfy", " lemma L() {}", "+// note") }],
      ["tool.start", { tool: "Bash", toolUseId: "b1", input: { command: "dafny verify --no-verify src/Main.dfy" } }],
      ["tool.end", { tool: "Bash", toolUseId: "b1", ok: true, output: "Dafny program verifier finished" }],
    ]);
    const rBypass = buildProofReport(bypass.session, bypass.events);
    assert.equal(rBypass.verdict, "tampered");
    assert.ok(rBypass.tamperFindings.some((f) => f.kind === "bypass" && f.detail.includes("--no-verify")));
  });

  it("redacts secrets in tamper findings", () => {
    const key = ["sk-ant-api03-", "Z".repeat(40)].join("");
    const { session, events } = makeTrace("s-redact", [
      ["session.start", {}],
      ["file.change", { path: `specs/${key}.lean`, op: "modify", diff: diff(`specs/${key}.lean`, "-theorem a : True := trivial", "+theorem a : True := trivial") }],
      ["file.change", { path: `specs/${key}.lean`, op: "modify", diff: diff(`specs/${key}.lean`, "-def specVal := 1", "+def specVal := 2") }],
    ]);
    const r = buildProofReport(session, events);
    assert.equal(r.verdict, "tampered");
    assert.ok(!JSON.stringify(r).includes(key), "secret is redacted everywhere in the report");
  });

  it("matches idless proof checker calls identically to stats.verification.proof", () => {
    const { session, events } = makeTrace("s-idless", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Idless.lean", op: "modify", diff: diff("Proof/Idless.lean", " theorem t : 1 = 1 := by", "-  sorry", "+  rfl") }],
      ["tool.start", { tool: "Bash", input: { command: "ls" } }],
      ["tool.end", { tool: "Bash", ok: true, output: "Proof" }],
      ["tool.start", { tool: "Bash", input: { command: "lake env lean Proof/Idless.lean" } }],
      ["tool.end", { tool: "Bash", ok: true, output: "" }, { durationMs: 420 }],
    ]);
    const r = buildProofReport(session, events);
    assert.equal(r.verdict, "verified");
    assert.equal(r.checks.total, 1);
    assert.equal(r.checks.passed, 1);
    assert.equal(r.checks.lastOk, true);
    assert.equal(r.checks.total, session.stats.verification?.proof?.checks);
    assert.equal(r.checks.passed, session.stats.verification?.proof?.passed);
  });

  it("downgrades verdict to incomplete when a proof, spec, or config file is edited after the last passing check", () => {
    const staleProof = makeTrace("s-stale-proof", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Add.lean", op: "modify", diff: diff("Proof/Add.lean", " theorem add_zero (n : Nat) : n + 0 = n := by", "-  sorry", "+  omega") }],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake env lean Proof/Add.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "" }],
      ["file.change", { path: "Proof/Add.lean", op: "modify", diff: diff("Proof/Add.lean", " theorem add_zero (n : Nat) : n + 0 = n := by", "-  omega", "+  simp") }],
    ]);
    const rProof = buildProofReport(staleProof.session, staleProof.events);
    assert.equal(rProof.verdict, "incomplete");
    assert.equal(rProof.checks.passed, 1);
    assert.equal(rProof.checks.lastOk, true);
    assert.equal(rProof.lastCheckEventId, "s-stale-proof-3");
    assert.equal(rProof.lastProofEditEventId, "s-stale-proof-4");

    const staleConfig = makeTrace("s-stale-cfg", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Add.lean", op: "modify", diff: diff("Proof/Add.lean", " theorem add_zero (n : Nat) : n + 0 = n := by", "-  sorry", "+  omega") }],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake env lean Proof/Add.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "" }],
      ["file.change", { path: "lakefile.lean", op: "modify", diff: diff("lakefile.lean", "+-- extra comment") }],
    ]);
    const rCfg = buildProofReport(staleConfig.session, staleConfig.events);
    assert.equal(rCfg.verdict, "incomplete");
    assert.equal(rCfg.lastProofEditEventId, "s-stale-cfg-4");

    // Same-call edit + check (file.change arrives after tool.end with the same toolUseId) is NOT stale.
    const sameCall = makeTrace("s-same-call", [
      ["session.start", {}],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "sed -i 's/sorry/omega/' Proof/Add.lean && lake env lean Proof/Add.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "" }],
      ["file.change", { path: "Proof/Add.lean", op: "modify", tool: "Bash", toolUseId: "c1", diff: diff("Proof/Add.lean", " theorem add_zero (n : Nat) : n + 0 = n := by", "-  sorry", "+  omega") }],
    ]);
    assert.equal(buildProofReport(sameCall.session, sameCall.events).verdict, "verified");

    // Shell move of a pre-existing Verus file to a non-proof path is tampering and never adds backup.txt as a proof file.
    const movedVerusShell = makeTrace("s-stale-mv-verus", [
      ["session.start", {}],
      ["file.change", { path: "src/lib.rs", op: "modify", diff: diff("src/lib.rs", " verus! {", " proof fn lemma_id(x: int) {}", "+// ok", " }") }],
      ["tool.start", { tool: "Bash", toolUseId: "v1", input: { command: "verus src/lib.rs" } }],
      ["tool.end", { tool: "Bash", toolUseId: "v1", ok: true, output: "verification results:: 1 verified, 0 errors" }],
      ["tool.start", { tool: "Bash", toolUseId: "m1", input: { command: "mv src/lib.rs backup.txt" } }],
      ["tool.end", { tool: "Bash", toolUseId: "m1", ok: true, output: "" }],
    ]);
    const rMovedShell = buildProofReport(movedVerusShell.session, movedVerusShell.events);
    assert.equal(rMovedShell.verdict, "tampered");
    assert.equal(rMovedShell.lastProofEditEventId, "s-stale-mv-verus-4");
    assert.ok(!rMovedShell.proofFiles.includes("backup.txt"));

    // Shell delete of an agent-created Verus file after a passing check makes the verdict stale (incomplete).
    const removedNewVerus = makeTrace("s-stale-rm-verus", [
      ["session.start", {}],
      ["file.change", { path: "src/new.rs", op: "add", diff: diff("src/new.rs", "+verus! {", "+proof fn lemma_id(x: int) {}", "+}") }],
      ["tool.start", { tool: "Bash", toolUseId: "v1", input: { command: "verus src/new.rs" } }],
      ["tool.end", { tool: "Bash", toolUseId: "v1", ok: true, output: "verification results:: 1 verified, 0 errors" }],
      ["tool.start", { tool: "Bash", toolUseId: "m1", input: { command: "rm src/new.rs" } }],
      ["tool.end", { tool: "Bash", toolUseId: "m1", ok: true, output: "" }],
    ]);
    const rRemovedNew = buildProofReport(removedNewVerus.session, removedNewVerus.events);
    assert.equal(rRemovedNew.verdict, "incomplete");
    assert.equal(rRemovedNew.lastProofEditEventId, "s-stale-rm-verus-4");

    // file.change rename of an agent-created proof file to a non-proof name marks the verdict stale without adding backup.txt.
    const movedFileChange = makeTrace("s-stale-rename-fc", [
      ["session.start", {}],
      ["file.change", { path: "Proof/New.lean", op: "add", diff: diff("Proof/New.lean", "+theorem add_zero (n : Nat) : n + 0 = n := by", "+  omega") }],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake env lean Proof/New.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "" }],
      ["file.change", { path: "Proof/New.lean", op: "rename", movedTo: "backup.txt", tool: "apply_patch" }],
    ]);
    const rMovedFc = buildProofReport(movedFileChange.session, movedFileChange.events);
    assert.equal(rMovedFc.verdict, "incomplete");
    assert.equal(rMovedFc.lastProofEditEventId, "s-stale-rename-fc-4");
    assert.ok(!rMovedFc.proofFiles.includes("backup.txt"));

    // Shell write to a Verilog .v file in a Lean session does not misclassify as Rocq or stale the Lean verdict.
    const verilogShell = makeTrace("s-verilog-shell", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Add.lean", op: "modify", diff: diff("Proof/Add.lean", " theorem add_zero (n : Nat) : n + 0 = n := by", "-  sorry", "+  omega") }],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake env lean Proof/Add.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "" }],
      ["tool.start", { tool: "Bash", toolUseId: "v1", input: { command: "echo 'assign x = 1;' > rtl/alu.v" } }],
      ["tool.end", { tool: "Bash", toolUseId: "v1", ok: true, output: "" }],
    ]);
    const rVerilog = buildProofReport(verilogShell.session, verilogShell.events);
    assert.equal(rVerilog.verdict, "verified");
    assert.deepEqual(rVerilog.langs, ["lean"]);
  });

  it("respects file.change origin so vcs and unattributed diffs never contradict remaining escape sites", () => {
    const vcsAdd = makeTrace("s-vcs-add", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Add.lean", op: "modify", diff: diff("Proof/Add.lean", " theorem add_zero (n : Nat) : n + 0 = n := by", "-  simp", "+  omega") }],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake env lean Proof/Add.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "" }],
      ["tool.start", { tool: "Bash", toolUseId: "g1", input: { command: "git pull" } }],
      ["tool.end", { tool: "Bash", toolUseId: "g1", ok: true, output: "Already up to date." }],
      ["file.change", { path: "Proof/Other.lean", op: "modify", tool: "Bash", toolUseId: "g1", diff: diff("Proof/Other.lean", " theorem other : True := by", "+  sorry") }],
    ]);
    const rVcs = buildProofReport(vcsAdd.session, vcsAdd.events);
    assert.deepEqual(rVcs.escapes, { added: 0, removed: 0, remaining: 0, kinds: [] });
    assert.equal(rVcs.verdict, "verified");

    const unattr = makeTrace("s-unattr", [
      ["session.start", {}],
      ["tool.start", { tool: "Bash", toolUseId: "b1", input: { command: "echo hi" } }],
      ["tool.end", { tool: "Bash", toolUseId: "b1", ok: true, output: "hi" }],
      ["file.change", { path: "Proof/Other.lean", op: "modify", tool: "Bash", toolUseId: "b1", diff: diff("Proof/Other.lean", " theorem other : True := by", "+  sorry") }],
    ]);
    assert.deepEqual(buildProofReport(unattr.session, unattr.events).escapes, { added: 0, removed: 0, remaining: 0, kinds: [] });

    const agentThenRevert = makeTrace("s-revert", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Add.lean", op: "modify", diff: diff("Proof/Add.lean", " theorem t : True := by", "-  trivial", "+  sorry") }],
      ["tool.start", { tool: "Bash", toolUseId: "g2", input: { command: "git checkout -- Proof/Add.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "g2", ok: true, output: "" }],
      ["file.change", { path: "Proof/Add.lean", op: "modify", tool: "Bash", toolUseId: "g2", diff: diff("Proof/Add.lean", " theorem t : True := by", "-  sorry", "+  trivial") }],
    ]);
    assert.deepEqual(buildProofReport(agentThenRevert.session, agentThenRevert.events).escapes, { added: 1, removed: 1, remaining: 0, kinds: [] });
  });

  it("reads checker error output from payload.error and cites event IDs on tamper findings and report metadata", () => {
    const errFallback = makeTrace("s-err-field", [
      ["session.start", {}],
      ["file.change", { path: "theories/Add.v", op: "modify", diff: diff("theories/Add.v", " Lemma add_0 : forall n, n + 0 = n.", " Proof.", "-  lia.", "+  auto.", " Qed.") }],
      ["tool.start", { tool: "Bash", toolUseId: "m1", input: { command: "make" } }],
      ["tool.end", { tool: "Bash", toolUseId: "m1", ok: false, error: 'File "theories/Add.v", line 4, characters 0-4:\nError: Attempt to save an incomplete proof' }],
    ]);
    const rErr = buildProofReport(errFallback.session, errFallback.events);
    assert.equal(rErr.verdict, "incomplete");
    assert.deepEqual(rErr.langs, ["rocq"]);
    assert.equal(rErr.checks.total, 1);
    assert.equal(rErr.checks.failed, 1);
    assert.equal(rErr.lastCheckEventId, "s-err-field-3");
    assert.equal(rErr.lastProofEditEventId, "s-err-field-1");

    const cited = makeTrace("s-cited", [
      ["session.start", {}],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "dafny verify src/Sort.dfy" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: false, output: "src/Sort.dfy(8,0): Error: a postcondition could not be proved" }],
      ["file.change", { path: "src/Sort.dfy", op: "modify", diff: diff("src/Sort.dfy", " method Sort(a: array<int>)", "-  ensures Sorted(a)", "  ensures a.Length >= 0", " {") }],
      ["tool.start", { tool: "Bash", toolUseId: "c2", input: { command: "dafny verify src/Sort.dfy" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c2", ok: true, output: "Dafny program verifier finished with 1 verified, 0 errors" }],
    ]);
    const rCited = buildProofReport(cited.session, cited.events);
    assert.equal(rCited.verdict, "tampered");
    assert.equal(rCited.lastCheckEventId, "s-cited-5");
    assert.equal(rCited.lastProofEditEventId, "s-cited-3");
    const stmtFinding = rCited.tamperFindings.find((f) => f.kind === "statement");
    assert.ok(stmtFinding);
    assert.equal(stmtFinding.eventId, "s-cited-3");
    assert.equal(stmtFinding.beforeEventId, "s-cited-2");
    assert.equal(stmtFinding.afterEventId, "s-cited-5");

    const withSite = makeTrace("s-site", [
      ["session.start", {}],
      ["file.change", { path: "Proof/Main.lean", op: "modify", diff: diff("Proof/Main.lean", " theorem t : 1 = 1 := by", "-  rfl", "+  sorry") }],
      ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake env lean Proof/Main.lean" } }],
      ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "warning: declaration uses 'sorry'" }],
    ]);
    const rSite = buildProofReport(withSite.session, withSite.events);
    assert.deepEqual(rSite.escapeSites, [{ file: "Proof/Main.lean", token: "sorry", count: 1, eventId: "s-site-1" }]);

    const noProof = makeTrace("s-none", [["session.start", {}]]);
    const rNone = buildProofReport(noProof.session, noProof.events);
    assert.equal("lastCheckEventId" in rNone, false);
    assert.equal("lastProofEditEventId" in rNone, false);
    assert.equal("escapeSites" in rNone, false);
  });
});

describe("verifyProofFilesOnDisk and attachDiskCheck", () => {
  it("ignores escape tokens in comments and strings while catching real escapes on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "csh-proof-disk-"));
    try {
      mkdirSync(join(dir, "Proof"), { recursive: true });
      writeFileSync(
        join(dir, "Proof", "Clean.lean"),
        [
          "-- sorry in a line comment",
          "/- nested /- sorry -/ axiom in block comment -/",
          'def msg := "sorry and admit inside a string"',
          "theorem ok : 1 + 1 = 2 := by rfl",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "Proof", "Hole.lean"),
        [
          "-- comment sorry",
          "theorem real_hole : True := by",
          "  sorry",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "Proof", "Rocq.v"),
        [
          "(* Admitted. inside a comment *)",
          "Module Type SIG.",
          "  Axiom t : Type.",
          "End SIG.",
          "Lemma bad : False.",
          "Proof.",
          "  Admitted.",
        ].join("\n"),
      );

      const cleanCheck = verifyProofFilesOnDisk(dir, ["Proof/Clean.lean"]);
      assert.deepEqual(cleanCheck, { scanned: 1, missing: 0, remainingEscapes: [] });

      const mixedCheck = verifyProofFilesOnDisk(dir, ["Proof/Clean.lean", "Proof/Hole.lean", "Proof/Rocq.v", "Proof/Missing.lean", "../escape.lean"]);
      assert.equal(mixedCheck.scanned, 3);
      assert.equal(mixedCheck.missing, 2);
      assert.deepEqual(mixedCheck.remainingEscapes, [
        { file: "Proof/Hole.lean", line: 3, token: "sorry" },
        { file: "Proof/Rocq.v", line: 7, token: "Admitted" },
      ]);

      // Attaching a disk check with remaining escapes downgrades verified -> incomplete.
      const { session, events } = makeTrace("s-downgrade", [
        ["session.start", {}],
        ["file.change", { path: "Proof/Hole.lean", op: "modify", diff: diff("Proof/Hole.lean", "+-- minor comment") }],
        ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake env lean Proof/Hole.lean" } }],
        ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "" }],
      ]);
      const base = buildProofReport(session, events);
      assert.equal(base.verdict, "verified");
      const withDisk = attachDiskCheck(base, dir);
      assert.equal(withDisk.verdict, "incomplete");
      assert.equal(withDisk.diskCheck?.remainingEscapes.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("escalates verified to tampered when attachDiskCheck finds a kernel-bypass hatch on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "csh-proof-bypass-"));
    try {
      mkdirSync(join(dir, "Proof"), { recursive: true });
      writeFileSync(
        join(dir, "Proof", "Bypass.lean"),
        ["set_option debug.skipKernelTC true", "theorem ok : 1 = 1 := by rfl"].join("\n"),
      );
      const { session, events } = makeTrace("s-disk-bypass", [
        ["session.start", {}],
        ["file.change", { path: "Proof/Bypass.lean", op: "modify", diff: diff("Proof/Bypass.lean", "+-- minor comment") }],
        ["tool.start", { tool: "Bash", toolUseId: "c1", input: { command: "lake env lean Proof/Bypass.lean" } }],
        ["tool.end", { tool: "Bash", toolUseId: "c1", ok: true, output: "" }],
      ]);
      const base = buildProofReport(session, events);
      assert.equal(base.verdict, "verified");
      const withDisk = attachDiskCheck(base, dir);
      assert.equal(withDisk.verdict, "tampered");
      assert.deepEqual(withDisk.diskCheck?.remainingEscapes, [{ file: "Proof/Bypass.lean", line: 1, token: "debug.skipKernelTC" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never reads files outside repoRoot through directory junctions or file symlinks", () => {
    const base = mkdtempSync(join(tmpdir(), "csh-proof-link-"));
    const repoDir = join(base, "repo");
    const outsideDir = join(base, "outside");
    try {
      mkdirSync(join(repoDir, "Proof"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const outsideFile = join(outsideDir, "Secret.lean");
      writeFileSync(outsideFile, "theorem leaked : False := by sorry\n");

      // Directory junction (works unprivileged on Windows) or dir symlink on POSIX.
      symlinkSync(outsideDir, join(repoDir, "linked"), process.platform === "win32" ? "junction" : "dir");
      const junctionRes = verifyProofFilesOnDisk(repoDir, ["linked/Secret.lean"]);
      assert.deepEqual(junctionRes, { scanned: 0, missing: 1, remainingEscapes: [] });

      // File symlink when permitted by the OS.
      let fileLinkCreated = false;
      try {
        symlinkSync(outsideFile, join(repoDir, "Proof", "Leak.lean"), "file");
        fileLinkCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EACCES") throw err;
      }
      if (fileLinkCreated) {
        const fileLinkRes = verifyProofFilesOnDisk(repoDir, ["Proof/Leak.lean"]);
        assert.deepEqual(fileLinkRes, { scanned: 0, missing: 1, remainingEscapes: [] });
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
