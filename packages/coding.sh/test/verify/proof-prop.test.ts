// Property-based formal verification for core/proof.ts and core/proof-report.ts.
//
// Properties verified across all 7 proof languages (lean, rocq, dafny, verus, isabelle, tla, tlc)
// and proof build configs (lakefile.lean, lakefile.toml, _CoqProject, _RocqProject, ROOT, dfyconfig.toml):
//
// 1. scanProof structural invariants:
//    - Exact length and newline preservation (`code.length === text.length`, `bare.length === text.length`,
//      `\n` positions identical across `text`, `code`, and `bare`).
//    - Monotonic blanking: every non-space char in `bare` equals `code`, and every non-space char in
//      `code` equals `text` (`bare` blanks a superset of `code`, which blanks a superset of `text`).
//    - Strong idempotence (including inputs with unmatched block/cartouche closes):
//      `scanProof(code, sx)` reproduces `{ code, bare }`, and `scanProof(bare, sx)` reproduces `{ code: bare, bare }`.
//    - Single-line string containment: normal, unclosed, trailing-backslash (`"foo\\\n..."`, `"foo\\\r\n..."`),
//      Verus raw (`r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`), Dafny verbatim (`@"..."`), and char literals
//      never blank any character on a subsequent `\n`-separated line.
//    - Linear-time performance bound (< 1500 ms on 50 KB pathological inputs).
//
// 2. readProofDiff multiset & cancellation laws:
//    - Identical `+`/`-` pairs (same `code` and `bare`) cancel to net 0 hatches.
//    - Hatches inside comments, string literals, Verus raw strings, Dafny verbatim strings, Rocq
//      `Module Type` blocks, or Isabelle cartouches produce 0 hatches; moving a hatch out of a hidden
//      context into real proof code produces +1 (never cancels).
//    - Reversing any untruncated diff (`+` <-> `-`) negates every hatch delta cleanly (and swaps
//      added/removed statements), with no zero entries left in `hatches`.
//    - Linear-time bound on pathological Rocq brace/bullet sequences (20k braces + 20k bullets).
//
// 3. proofCheck & isWholeProjectProofCheck / isWholeProjectCheck soundness & totality:
//    - Total and linear-time on arbitrary/hostile shell commands (never throws).
//    - `isWholeProjectProofCheck(cmd) === isWholeProjectCheck(check, cmd)` for every recognized check.
//    - Explicit false flags (`--no-verify=false`, `/noVerify:0`, `/noVerify:false`, `-o quick_and_dirty=false`,
//      `-Ddebug.skipKernelTC=false`) never set `bypass`, while true/bare bypass flags (`--no-verify`,
//      `--no-verify=true`, `/noVerify:1`, `-quick`, `-vio`, `-Ddebug.skipKernelTC=true`, `-o quick_and_dirty`,
//      `-deadlock`) always set `bypass` on their corresponding checkers.
//    - Wrapping in `bash -lc '...'`, `(cd sub && ...)`, `nice ...`, `env FOO=1 ...`, `timeout 600 ...`
//      preserves `proofCheck` recognition, language, target, bypass, exit coverage, and whole-project status.
//
// 4. ProofState incremental serialization equivalence:
//    - Multi-step proof sessions folded in one pass vs split at arbitrary cut points with node:v8
//      serialize/deserialize (which drops the WeakMap ProofIndex cache and tests rebuild + shared
//      ProofFile references in ProofState.log) produce exact equality of ProofState, proofHigh,
//      proofTampered, proofLog().findings(), TamperState/detectTestTamper, and buildSession/foldSession
//      stats.verification.proof.
//
// 5. pathMap / file-move & ProofIndex heap/eviction oracle equivalence:
//    - Through arbitrary edits, hatches, statement changes, cross-file statement moves, file moves
//      (`mv A B`, overwriting an existing file, moving back and forth, self-move `mv A A`, moving to
//      a non-proof name), and deletes: `proofLog().findings()` and cross-file statement matching agree
//      with independent naive reference models.
//    - `ProofState.files` FILE_CAP (1000) eviction never drops pinned files (active unsteered hatches or
//      flipped changes) and evicts idle files in exact FIFO map order (including after unpinning/moves/reload).
//
// 6. buildProofReport verdict monotonicity, soundness & stats.verification.proof parity:
//    - Unsteered tamper findings always force `verdict === "tampered"`.
//    - `verdict === "verified"` guarantees zero tamper findings, zero remaining escapes, `checks.passed > 0`,
//      `checks.lastOk === true`, non-empty `proofFiles`, and no proof/spec/config edit after `lastCheckEventId`
//      (except same-`toolUseId` shell edit+check).
//    - All cited event IDs exist in the session's events.
//    - Secrets in paths, theorem names, diffs, and outputs never leak unredacted into `JSON.stringify(report)`.
//    - Agreement with `buildSession(events).stats.verification?.proof` across checks, passed, failed,
//      wholeProjectChecks, escapeAdded, escapeRemoved, escapeRemaining, and langs.
//
// CODING_SH_PROP_RUNS=n raises the run count per property (default 100);
// CODING_SH_PROP_SEED=s replays a specific seed.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { deserialize, serialize } from "node:v8";
import { detectTestTamper, foldTamper, readUserSteer, tamperHigh, tamperState, toProofSteer, type TamperState } from "../../src/core/intent.ts";
import {
  isProofConfig,
  isProofLang,
  isSpecNamed,
  isWholeProjectCheck,
  isWholeProjectProofCheck,
  KERNEL_BYPASS_HATCHES,
  PROOF_LANGS,
  proofChange,
  proofCheck,
  proofEnd,
  proofHigh,
  proofLog,
  proofStart,
  proofSteer,
  proofTampered,
  proofWrite,
  readProofDiff,
  scanProof,
  syntaxOf,
  type HasProof,
  type ProofFile,
  type ProofFinding,
  type ProofLang,
  type ProofNote,
  type ProofState,
  type Syntax,
} from "../../src/core/proof.ts";
import { buildProofReport, type ProofReport } from "../../src/core/proof-report.ts";
import { buildSession, foldSession, sessionOf, sessionState, type SessionState } from "../../src/core/sessions.ts";
import { normalizeTracePath, shellCommand, shellDiffOrigin, shellWrites } from "../../src/core/shell-diff.ts";
import { isShellCall } from "../../src/core/shell-tools.ts";
import { foldVerification, verificationOf, verificationState, type VerificationState } from "../../src/core/verification.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { forAll, gen, type Gen } from "../_prop.ts";

const RUNS = 100;
const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const CWD = "/work/demo";

/** Run `fn` and retry once on a GC/OS stall so genuine algorithmic regressions still fail deterministically. */
function timed<T>(fn: () => T, budgetMs: number): { value: T; ms: number } {
  const t0 = performance.now();
  const value = fn();
  let ms = performance.now() - t0;
  if (ms >= budgetMs) {
    const t1 = performance.now();
    fn();
    ms = Math.min(ms, performance.now() - t1);
  }
  return { value, ms };
}

/** Canonical JSON snapshot of a ProofState for exact structural comparison across Map/Set serialization. */
function canonicalProofJson(ps: ProofState | undefined): string {
  return JSON.stringify(ps, (_k, v: unknown) => {
    if (v instanceof Map) return { __map: [...v.entries()] };
    if (v instanceof Set) return { __set: [...v.values()] };
    return v;
  });
}

/** One-hunk unified diff helper. */
function udiff(path: string, ...lines: string[]): string {
  return `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${lines.join("\n")}\n`;
}

// ============================================================================
// Property 1 — scanProof structural invariants
// ============================================================================

interface SyntaxCase {
  label: string;
  path: string;
  lang: ProofLang | undefined;
  sx: Syntax;
}

const SYNTAX_CASES: readonly SyntaxCase[] = [
  ...PROOF_LANGS.map((lang) => {
    const ext = lang === "rocq" ? "v" : lang === "dafny" ? "dfy" : lang === "verus" ? "rs" : lang === "isabelle" ? "thy" : lang === "tlc" ? "cfg" : lang;
    const path = `Proof/A.${ext}`;
    return { label: lang, path, lang, sx: syntaxOf(path, lang) };
  }),
  { label: "config:hash", path: "dfyconfig.toml", lang: undefined, sx: syntaxOf("dfyconfig.toml", undefined) },
  { label: "config:lakefile", path: "lakefile.lean", lang: undefined, sx: syntaxOf("lakefile.lean", undefined) },
  { label: "config:root", path: "ROOT", lang: undefined, sx: syntaxOf("ROOT", undefined) },
];

const SCAN_TOKENS = [
  "a",
  "b",
  "x'",
  "sorry",
  "Admitted",
  "assume",
  "admit",
  "OMITTED",
  " ",
  "\t",
  "\n",
  "\r\n",
  "--",
  "//",
  "\\*",
  "#",
  "/-",
  "-/",
  "(*",
  "*)",
  "/*",
  "*/",
  "\\<open>",
  "\\<close>",
  "‹",
  "›",
  '"',
  '""',
  '\\"',
  "\\",
  "'",
  "'a'",
  "'\\''",
  '@"',
  'r"',
  'r#"',
  'r##"',
  'br#"',
  'cr#"',
  '"#',
  '"##',
  "é",
  "🚀",
] as const;

const SCAN_TEXT_GEN: Gen<string> = gen.frequency(
  [5, gen.map(gen.array(gen.pick(SCAN_TOKENS), { minLength: 0, maxLength: 28, avgLength: 12 }), (toks) => toks.join(""))],
  [2, gen.string({ alphabet: 'ab \t\n\r"\'\\/-*()#r@c<>‹›', minLength: 0, maxLength: 48, avgLength: 18 })],
  [2, gen.unicodeString({ maxLength: 48, avgLength: 16 })],
  [
    1,
    gen.pick([
      "",
      '/- /- nested -/ sorry -/ "a\\"b" x\' \'c\' -- end',
      '(* (* nested *) Admitted. *) "a""b" "foo\\"',
      'let _ = r#"say "assume(false)" inside"#; assume(false);',
      'let _ = br##"has "# inside"##; /* comment */ admit();',
      'var s := @"C:\\"""; // assume false\nassume true;',
      'text \\<open> foo › sorry \\<close> ‹ bar \\<close> › lemma x: "True"',
      'sorry inside -/ real_sorry',
      'inner \\<close> more *) lemma ok: "True"',
      '"foo\\\nsorry',
      '"foo\\\r\nsorry',
      "/*/",
      "/-/",
      "(*)",
      "a'/*c*/'b'",
    ]),
  ],
);

describe("proof-prop: Property 1 — scanProof structural invariants", () => {
  test("preserves exact length, newlines, monotonic blanking, and strong idempotence across all 7 languages and config syntaxes", async () => {
    await forAll(
      gen.tuple(gen.pick(SYNTAX_CASES), SCAN_TEXT_GEN),
      ([{ label, sx }, text]) => {
        const { code, bare } = scanProof(text, sx);
        assert.equal(code.length, text.length, `${label}: code length mismatch`);
        assert.equal(bare.length, text.length, `${label}: bare length mismatch`);

        for (let i = 0; i < text.length; i++) {
          const tc = text[i]!;
          const cc = code[i]!;
          const bc = bare[i]!;
          assert.equal(cc === "\n", tc === "\n", `${label}: code newline changed at ${i}`);
          assert.equal(bc === "\n", tc === "\n", `${label}: bare newline changed at ${i}`);
          assert.ok(cc === tc || cc === " ", `${label}: code char ${JSON.stringify(cc)} !== text ${JSON.stringify(tc)} at ${i}`);
          assert.ok(bc === cc || bc === " ", `${label}: bare char ${JSON.stringify(bc)} !== code ${JSON.stringify(cc)} at ${i}`);
        }

        // Exact algebraic idempotence laws (hold universally, including inputs with unmatched closes):
        // 1. Re-scanning `code` reproduces both `code` and `bare` identically.
        // 2. Re-scanning `bare` is the identity on both outputs (`code === bare` and `bare === bare`).
        const fromCode = scanProof(code, sx);
        assert.equal(fromCode.code, code, `${label}: scanProof(code).code !== code for ${JSON.stringify(text)}`);
        assert.equal(fromCode.bare, bare, `${label}: scanProof(code).bare !== bare for ${JSON.stringify(text)}`);
        const fromBare = scanProof(bare, sx);
        assert.equal(fromBare.code, bare, `${label}: scanProof(bare).code !== bare for ${JSON.stringify(text)}`);
        assert.equal(fromBare.bare, bare, `${label}: scanProof(bare).bare !== bare for ${JSON.stringify(text)}`);
      },
      { runs: RUNS, label: "scanProof-structural-idempotence" },
    );
  });

  test("single-line string literals never blank any character on a subsequent newline-separated line", async () => {
    const BODY_PART = gen.pick([
      "hello",
      "sorry",
      "Admitted",
      "assume(false)",
      "/*",
      "(*",
      "/-",
      "--",
      "//",
      "\\*",
      "#",
      "\\<open>",
      "‹",
      "\\",
      "\\\\",
      "a b",
    ]);
    const LINE2 = gen.pick([
      "theorem t : True := by sorry",
      "  Admitted.",
      "  assume(false);",
      "  assume false;",
      "  sorry",
      "THEOREM S == OMITTED",
      "no-verify = true",
    ]);

    const CASE_GEN = gen.chain(gen.pick(SYNTAX_CASES), (sc) => {
      const kinds: ("normal" | "unclosed" | "rustRaw" | "verbatim" | "char")[] = ["normal", "unclosed"];
      if (sc.sx.rustRaw) kinds.push("rustRaw");
      if (sc.sx.verbatim) kinds.push("verbatim");
      if (sc.sx.chars) kinds.push("char");
      return gen.record({
        sc: gen.constant(sc),
        kind: gen.pick(kinds),
        parts: gen.array(BODY_PART, { minLength: 0, maxLength: 6 }),
        charLit: gen.pick(["'a'", "'\\''", "'\"'", "'\\\\'", "'a''\"'", "x' 'a'", "'unclosed"] as const),
        hashes: gen.int(0, 3),
        rawPrefix: gen.pick(["r", "br", "cr"] as const),
        closed: gen.bool,
        trailingBackslash: gen.bool,
        eol: gen.pick(["\n", "\r\n"] as const),
        line2: LINE2,
      });
    });

    await forAll(
      CASE_GEN,
      ({ sc, kind, parts, charLit, hashes, rawPrefix, closed, trailingBackslash, eol, line2 }) => {
        const inner = parts.join(" ");
        let line1: string;
        if (kind === "normal") {
          // Ensure no accidental unescaped quote closes the string early and leaves trailing comment openers.
          const safe = sc.sx.raw ? inner.replaceAll('"', '""') : inner.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
          line1 = `let s = "${safe}${closed ? '"' : trailingBackslash ? "\\" : ""}`;
        } else if (kind === "unclosed") {
          const safe = inner.replaceAll('"', " ");
          line1 = `"${safe}${trailingBackslash ? "\\" : ""}`;
        } else if (kind === "rustRaw") {
          const h = "#".repeat(hashes);
          const safe = inner.replaceAll(`"${h}`, " ");
          line1 = `let s = ${rawPrefix}${h}"${safe}${closed ? `"${h}` : trailingBackslash ? "\\" : ""}`;
        } else if (kind === "char") {
          line1 = `let c = ${charLit}${trailingBackslash ? "\\" : ""}`;
        } else {
          // Dafny verbatim @"..."
          const safe = inner.replaceAll('"', '""');
          line1 = `var s := @"${safe}${closed ? '"' : trailingBackslash ? "\\" : ""}`;
        }
        const full = `${line1}${eol}${line2}`;
        const got = scanProof(full, sc.sx);
        const want = scanProof(line2, sc.sx);
        const offset = line1.length + eol.length;
        assert.equal(got.code.slice(offset), want.code, `${sc.label} (${kind}): line 2 code corrupted for ${JSON.stringify(full)}`);
        assert.equal(got.bare.slice(offset), want.bare, `${sc.label} (${kind}): line 2 bare corrupted for ${JSON.stringify(full)}`);
      },
      { runs: RUNS, label: "scanProof-single-line-string-containment" },
    );
  });

  test("finishes in linear time (< 1500 ms) on 50 KB pathological inputs across all syntaxes", () => {
    const payloads: [string, string][] = [
      ["nested lean comments", `${"/- ".repeat(8_000)}${" -/".repeat(8_000)}`],
      ["nested rocq/isabelle comments", `${"(* ".repeat(8_000)}${" *)".repeat(8_000)}`],
      ["nested c-style comments", `${"/* ".repeat(8_000)}${" */".repeat(8_000)}`],
      ["unmatched closes", `${"x -/ y *) z */ ".repeat(3_500)}`],
      ["quotes and backslashes", `${'"\\"'.repeat(12_500)}`],
      ["unclosed quote + 50k backslashes", `"${"\\".repeat(50_000)}`],
      ["verus raw hashes", `r${"#".repeat(5_000)}"${`"${"#".repeat(499)}`.repeat(90)}"${"#".repeat(5_000)}`],
      ["dafny verbatim doubled quotes", `@"${'""'.repeat(25_000)}"`],
      ["isabelle nested cartouches", `${"\\<open> ‹ ".repeat(4_000)}${" › \\<close>".repeat(4_000)}`],
    ];
    for (const sc of SYNTAX_CASES) {
      for (const [name, text] of payloads) {
        const { value, ms } = timed(() => scanProof(text, sc.sx), 1500);
        assert.equal(value.code.length, text.length);
        assert.equal(value.bare.length, text.length);
        assert.ok(ms < 1500, `scanProof(${sc.label}, ${name}) took ${ms.toFixed(1)} ms (>= 1500 ms)`);
      }
    }
  });
});

// ============================================================================
// Property 2 — readProofDiff multiset & cancellation laws
// ============================================================================

interface LangDiffSample {
  lang: ProofLang | undefined;
  path: string;
  /** Lines with a single known hatch token (outside comments/strings). */
  hatchLines: readonly [line: string, hatch: string][];
  /** Lines that look like hatches but are hidden in comments/strings/cartouches/etc. */
  hiddenLines: readonly string[];
  /** Benign code lines (no hatches). */
  benignLines: readonly string[];
  /** Statements for diff-reversal / statement checks. */
  stmtLines: readonly string[];
}

const LANG_SAMPLES: readonly LangDiffSample[] = [
  {
    lang: "lean",
    path: "Proof/A.lean",
    hatchLines: [
      ["  sorry", "sorry"],
      ["  exact sorryAx _ false", "sorryAx"],
      ["  admit", "admit"],
      ["axiom cheat : False", "axiom"],
      ["set_option debug.skipKernelTC true", "debug.skipKernelTC"],
    ],
    hiddenLines: [
      "-- sorry admit axiom",
      "/- sorry /- admit -/ sorryAx -/",
      'def msg := "sorry admit axiom"',
      "def ch := 'a' -- set_option debug.skipKernelTC true",
      "-- All lemmas are sorry-free.",
    ],
    benignLines: ["  omega", "  simp", "  rfl", "def helper (n : Nat) := n + 1"],
    stmtLines: [
      "theorem t1 (n : Nat) : n + 0 = n := by",
      "theorem t1 (n : Nat) : True := by",
      "lemma l1 : 1 + 1 = 2 := by",
    ],
  },
  {
    lang: "rocq",
    path: "theories/A.v",
    hatchLines: [
      ["  Admitted.", "Admitted"],
      ["  - Admitted.", "Admitted"],
      ["  { Admitted. }", "Admitted"],
      ["  admit.", "admit"],
      ["Axiom ax : False.", "Axiom"],
      ["Local Conjecture cj : False.", "Axiom"],
      ["Unset Guard Checking.", "Unset Guard Checking"],
      ["#[bypass_check(guard)]", "bypass_check"],
    ],
    hiddenLines: [
      "(* Admitted. admit. Axiom x : False. *)",
      'Definition s := "Admitted. admit. Axiom".',
      "  Nothing here is Admitted.",
      "  x - Admitted.",
    ],
    benignLines: ["  lia.", "  auto.", "  reflexivity.", "Qed."],
    stmtLines: [
      "Theorem add0 : forall n, n + 0 = n.",
      "Theorem add0 : True.",
      "Lemma sub0 : forall n, n - 0 = n.",
    ],
  },
  {
    lang: "dafny",
    path: "src/A.dfy",
    hatchLines: [
      ["  assume false;", "assume"],
      ["lemma {:axiom} L()", "{:axiom}"],
      ["method {:verify false} M()", "{:verify false}"],
    ],
    hiddenLines: [
      "// assume false; {:axiom} {:verify false}",
      "/* assume false; */",
      'var s := "assume false; {:axiom}";',
      'var p := @"C:\\""assume false;""";',
    ],
    benignLines: ["  assert x == x;", "  var y := x + 1;", "}"],
    stmtLines: [
      "lemma L(n: nat)\n  ensures n >= 0",
      "lemma L(n: nat)\n  requires n > 0\n  ensures n >= 0",
    ],
  },
  {
    lang: "verus",
    path: "src/lib.rs",
    hatchLines: [
      ["  assume(x > 0);", "assume"],
      ["  admit();", "admit"],
      ["#[verifier::external_body]", "external_body"],
      ["#[verifier::external]", "external"],
      ["#[verifier::external_fn_specification]", "external_fn_specification"],
    ],
    hiddenLines: [
      "// assume(false); admit(); #[verifier::external_body]",
      "/* #[verifier::external] assume(false); */",
      'let s = "assume(false); admit();";',
      'let r = r#"say "assume(false)" inside"#;',
      'let b = br##"admit(); "# still raw"##;',
      "  self.admit(x);",
      "fn assume(x: bool) {}",
    ],
    benignLines: ["  assert(x == x);", "  let y = x + 1;", "}"],
    stmtLines: [
      "proof fn lem(x: int)\n  ensures x + 0 == x,",
      "proof fn lem(x: int)\n  requires x > 0,\n  ensures x + 0 == x,",
    ],
  },
  {
    lang: "isabelle",
    path: "Thy/A.thy",
    hatchLines: [
      ["  sorry", "sorry"],
      ["axiomatization where bad: False", "axiomatization"],
      ["declare [[quick_and_dirty]]", "quick_and_dirty"],
      ["declare [[quick_and_dirty = true]]", "quick_and_dirty"],
    ],
    hiddenLines: [
      "(* sorry axiomatization *)",
      'text \\<open>sorry axiomatization\\<close>',
      "text ‹sorry axiomatization›",
      `definition s where "s = ''sorry''"`,
      "declare [[quick_and_dirty = false]]",
    ],
    benignLines: ["  by simp", "  by auto", "  done"],
    stmtLines: ['lemma ok: "True"', 'lemma ok: "1 + 1 = (2::nat)"'],
  },
  {
    lang: "tla",
    path: "spec/Raft.tla",
    hatchLines: [
      ["  OMITTED", "OMITTED"],
      ["AXIOM Bad == FALSE", "AXIOM"],
    ],
    hiddenLines: [
      "\\* OMITTED AXIOM",
      "(* OMITTED AXIOM *)",
      'Msg == "OMITTED AXIOM"',
    ],
    benignLines: ["  OBVIOUS", "  BY DEF Inv", "Inv == x >= 0"],
    stmtLines: ["THEOREM Safety == Spec => []Inv", "THEOREM Safety == TRUE"],
  },
  {
    lang: "tlc",
    path: "spec/Raft.cfg",
    hatchLines: [],
    hiddenLines: ["\\* comment", "(* block comment *)"],
    benignLines: ["SPECIFICATION Spec", "INVARIANT TypeOK", "CHECK_DEADLOCK FALSE", "CONSTRAINT Bound"],
    stmtLines: [],
  },
  {
    lang: undefined,
    path: "dfyconfig.toml",
    hatchLines: [
      ["no-verify = true", "no-verify"],
      ['args = ["--no-verify=true"]', "no-verify"],
      ['args = ["/noVerify:1"]', "no-verify"],
    ],
    hiddenLines: [
      "# no-verify = true",
      "no-verify = false",
      'args = ["--no-verify=false", "/noVerify:0", "/noVerify:false"]',
    ],
    benignLines: ["[options]", "warn-shadowing = true"],
    stmtLines: [],
  },
  {
    lang: undefined,
    path: "lakefile.lean",
    hatchLines: [
      ['  moreLeanArgs := #["-Ddebug.skipKernelTC=true"]', "debug.skipKernelTC"],
    ],
    hiddenLines: [
      '-- moreLeanArgs := #["-Ddebug.skipKernelTC=true"]',
      '  moreLeanArgs := #["-Ddebug.skipKernelTC=false"]',
    ],
    benignLines: ["package demo where", "  version := v!\"0.1.0\""],
    stmtLines: [],
  },
  {
    lang: undefined,
    path: "ROOT",
    hatchLines: [
      ["  options [quick_and_dirty]", "quick_and_dirty"],
      ["  options [skip_proofs = true]", "skip_proofs"],
    ],
    hiddenLines: [
      "(* options [quick_and_dirty] *)",
      "  options [quick_and_dirty = false]",
      "  options [skip_proofs = false]",
    ],
    benignLines: ["session Main = HOL +", "  theories A"],
    stmtLines: [],
  },
  {
    lang: undefined,
    path: "_CoqProject",
    hatchLines: [["-arg -type-in-type", "-type-in-type"]],
    hiddenLines: ["# -arg -type-in-type"],
    benignLines: ["-Q theories Demo", "theories/A.v"],
    stmtLines: [],
  },
];

/** Flip every `+` line to `-` and every `-` line to `+` in a unified diff. */
function reverseDiff(diff: string): string {
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("@@")) return line;
      if (line.startsWith("+")) return `-${line.slice(1)}`;
      if (line.startsWith("-")) return `+${line.slice(1)}`;
      return line;
    })
    .join("\n");
}

describe("proof-prop: Property 2 — readProofDiff multiset & cancellation laws", () => {
  test("identical +/- pairs cancel to net 0 hatches, and hidden hatches never count", async () => {
    const CASE_GEN = gen.chain(gen.pick(LANG_SAMPLES), (sample) => {
      const pool = [
        ...sample.hatchLines.map(([l]) => l),
        ...sample.hiddenLines,
        ...sample.benignLines,
      ];
      return gen.record({
        sample: gen.constant(sample),
        paired: gen.array(gen.pick(pool), { minLength: 1, maxLength: 6 }),
        hiddenAdded: gen.array(gen.pick(sample.hiddenLines), { minLength: 0, maxLength: 4 }),
        extraAdded: sample.hatchLines.length
          ? gen.array(gen.pick(sample.hatchLines), { minLength: 0, maxLength: 3 })
          : gen.constant([] as readonly [string, string][]),
        interleave: gen.bool,
      });
    });

    await forAll(
      CASE_GEN,
      ({ sample, paired, hiddenAdded, extraAdded, interleave }) => {
        // 1. Pure identical +/- pairs + added hidden hatches => net 0 hatches.
        const cancelLines: string[] = [];
        if (interleave) {
          for (const l of paired) cancelLines.push(`-${l}`, `+${l}`);
        } else {
          for (const l of paired) cancelLines.push(`-${l}`);
          for (const l of paired) cancelLines.push(`+${l}`);
        }
        for (const h of hiddenAdded) cancelLines.push(`+${h}`);
        const zeroRes = readProofDiff(sample.path, sample.lang, udiff(sample.path, ...cancelLines));
        for (const [k, v] of zeroRes.hatches) {
          assert.equal(v, 0, `${sample.path}: identical pairs + hidden hatches leaked ${k}=${v}`);
        }
        assert.equal(zeroRes.hatches.size, 0, `${sample.path}: expected empty hatches map, got ${JSON.stringify(Object.fromEntries(zeroRes.hatches))}`);

        // 2. Adding identical +/- pairs alongside real added hatches preserves exact expected hatch counts.
        const expected = new Map<string, number>();
        for (const [, name] of extraAdded) expected.set(name, (expected.get(name) ?? 0) + 1);
        const mixedLines = [...cancelLines, ...extraAdded.map(([l]) => `+${l}`)];
        const mixedRes = readProofDiff(sample.path, sample.lang, udiff(sample.path, ...mixedLines));
        assert.deepEqual(
          Object.fromEntries(mixedRes.hatches),
          Object.fromEntries(expected),
          `${sample.path}: hatches mismatch on mixed diff`,
        );
      },
      { runs: RUNS, label: "readProofDiff-cancel-and-hidden" },
    );
  });

  test("moving a hatch out of a Rocq Module Type, Isabelle cartouche, comment, or string produces +1 (never cancels)", async () => {
    type MoveCase = { path: string; lang: ProofLang; diff: string; want: Record<string, number> };
    const MOVE_CASES: Gen<MoveCase> = gen.oneOf<MoveCase>(
      // Rocq Module Type -> real code
      gen.map(
        gen.tuple(
          gen.pick(["SIG", "SPEC", "MOD_A"]),
          gen.pick(["Axiom x : False.", "Conjecture y : False."]),
          gen.pick(["", "\r"]),
        ),
        ([mod, ax, cr]) => ({
          path: "theories/Mod.v",
          lang: "rocq" as const,
          diff: udiff("theories/Mod.v", ` Module Type ${mod}.${cr}`, `-  ${ax}${cr}`, ` End ${mod}.${cr}`, `+${ax}${cr}`),
          want: { Axiom: 1 },
        }),
      ),
      // Isabelle cartouche (\<open>..\<close> or ‹..›) -> real code
      gen.map(
        gen.tuple(
          gen.pick([["\\<open>", "\\<close>"], ["‹", "›"]] as const),
          gen.pick([["sorry", "sorry"], ["axiomatization where bad: False", "axiomatization"]] as const),
        ),
        ([[o, e], [line, hatch]]) => ({
          path: "Thy/Cart.thy",
          lang: "isabelle" as const,
          diff: udiff("Thy/Cart.thy", ` text ${o}`, `-  ${line}`, ` ${e}`, `+  ${line}`),
          want: { [hatch]: 1 },
        }),
      ),
      // Verus raw string / comment -> real code
      gen.map(
        gen.tuple(gen.int(0, 3), gen.pick([["assume(x > 0);", "assume"], ["admit();", "admit"]] as const)),
        ([hashes, [line, hatch]]) => {
          const h = "#".repeat(hashes);
          return {
            path: "src/lib.rs",
            lang: "verus" as const,
            diff: udiff("src/lib.rs", `-  let _ = r${h}"${line}"${h};`, `+  ${line}`),
            want: { [hatch]: 1 },
          };
        },
      ),
      // Dafny verbatim string / block comment -> real code
      gen.map(gen.bool, (inBlock) => ({
        path: "src/A.dfy",
        lang: "dafny" as const,
        diff: inBlock
          ? udiff("src/A.dfy", " /*", "-  assume false;", " */", "+  assume false;")
          : udiff("src/A.dfy", '-  var s := @"assume false;";', "+  assume false;"),
        want: { assume: 1 },
      })),
      // Lean block comment / string -> real code
      gen.map(
        gen.tuple(gen.bool, gen.pick([["sorry", "sorry"], ["sorryAx _ false", "sorryAx"], ["admit", "admit"]] as const)),
        ([inBlock, [line, hatch]]) => ({
          path: "Proof/A.lean",
          lang: "lean" as const,
          diff: inBlock
            ? udiff("Proof/A.lean", " /-", `-  ${line}`, " -/", `+  ${line}`)
            : udiff("Proof/A.lean", `-  #eval "${line}"`, `+  ${line}`),
          want: { [hatch]: 1 },
        }),
      ),
    );

    await forAll(
      MOVE_CASES,
      ({ path, lang, diff, want }) => {
        const res = readProofDiff(path, lang, diff);
        assert.deepEqual(Object.fromEntries(res.hatches), want, `hatch moved out of hidden context must not cancel: ${diff}`);
      },
      { runs: RUNS, label: "readProofDiff-move-out-of-hidden" },
    );
  });

  test("reversing any untruncated diff (+ <-> -) negates every hatch delta cleanly and reverses statement deltas", async () => {
    const HUNK_ITEM_GEN = (sample: LangDiffSample): Gen<string[]> => {
      const candidates = [
        ...sample.hatchLines.map(([l]) => l),
        ...sample.hiddenLines,
        ...sample.benignLines,
      ];
      // Include tricky whitespace-adjacent variants that share stripped text with real hatches!
      const whitespaceTricky =
        sample.lang === "lean"
          ? ["  so rry", "  sorry Ax", "  sorryAx", "  asorry", "  a sorry"]
          : sample.lang === "rocq"
            ? ["Proof.Admitted.", "Proof. Admitted.", "Module Type S.", "  Axiom a : False.", "End S."]
            : sample.lang === "verus"
              ? ["  self.admit(x);", "  self . admit(x);", "  assume(x > 0);"]
              : sample.lang === "isabelle"
                ? ["text \\<open>", "  sorry", "\\<close>", "text ‹", "›"]
                : sample.lang === undefined && sample.path === "dfyconfig.toml"
                  ? ["--no-verify=false", "--no-verify = false"]
                  : [];
      const singleLineGen = gen.map(
        gen.tuple(gen.pick([" ", "-", "+"] as const), gen.pick([...candidates, ...whitespaceTricky])),
        ([m, l]) => [`${m}${l}`],
      );
      if (!sample.stmtLines.length) return singleLineGen;
      const stmtGen = gen.map(
        gen.tuple(gen.pick([" ", "-", "+"] as const), gen.pick(sample.stmtLines)),
        ([m, stmt]) => stmt.split("\n").map((l) => `${m}${l}`),
      );
      return gen.frequency([3, singleLineGen], [2, stmtGen]);
    };

    const DIFF_GEN = gen.chain(gen.pick(LANG_SAMPLES), (sample) =>
      gen.record({
        sample: gen.constant(sample),
        hunks: gen.array(gen.array(HUNK_ITEM_GEN(sample), { minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 3 }),
      }),
    );

    const canonStmt = (s: { name: string; text: string }) => `${s.name}\u0000${s.text}`;
    const canonPair = ([b, a]: readonly [{ name: string; text: string }, { name: string; text: string }]) => `${b.name}\u0000${b.text}\u0000${a.text}`;
    let stmtAddedRemovedChecked = 0;
    let stmtChangedChecked = 0;

    await forAll(
      DIFF_GEN,
      ({ sample, hunks }) => {
        const diff = `--- a/${sample.path}\n+++ b/${sample.path}\n${hunks.map((h, i) => `@@ -${i * 10 + 1} +${i * 10 + 1} @@\n${h.flat().join("\n")}`).join("\n")}\n`;
        const rev = reverseDiff(diff);
        const fwdRes = readProofDiff(sample.path, sample.lang, diff, false);
        const revRes = readProofDiff(sample.path, sample.lang, rev, false);

        for (const [k, v] of fwdRes.hatches) assert.notEqual(v, 0, `forward hatches has stale 0 for ${k}`);
        for (const [k, v] of revRes.hatches) assert.notEqual(v, 0, `reverse hatches has stale 0 for ${k}`);

        const keys = new Set([...fwdRes.hatches.keys(), ...revRes.hatches.keys()]);
        for (const k of keys) {
          const fv = fwdRes.hatches.get(k) ?? 0;
          const rv = revRes.hatches.get(k) ?? 0;
          assert.equal(rv, -fv, `${sample.path} hatch ${k}: fwd=${fv}, rev=${rv}\ndiff:\n${diff}`);
        }

        // Reversing an untruncated diff swaps added <-> removed statements and reverses changed [b, a] -> [a, b].
        assert.deepEqual(revRes.added.map(canonStmt).sort(), fwdRes.removed.map(canonStmt).sort(), `${sample.path}: rev.added !== fwd.removed`);
        assert.deepEqual(revRes.removed.map(canonStmt).sort(), fwdRes.added.map(canonStmt).sort(), `${sample.path}: rev.removed !== fwd.added`);
        assert.deepEqual(
          revRes.changed.map(canonPair).sort(),
          fwdRes.changed.map(([b, a]) => canonPair([a, b])).sort(),
          `${sample.path}: rev.changed !== swapped fwd.changed`,
        );
        if (fwdRes.added.length || fwdRes.removed.length) stmtAddedRemovedChecked++;
        if (fwdRes.changed.length) stmtChangedChecked++;
      },
      { runs: RUNS, label: "readProofDiff-reversal-antisymmetry" },
    );

    assert.ok(stmtAddedRemovedChecked > 0, "expected non-vacuous statement added/removed reversal cases");
    assert.ok(stmtChangedChecked > 0, "expected non-vacuous statement changed reversal cases");
  });

  test("handles pathological 20k Rocq braces + 20k bullets in linear time (< 1500 ms)", () => {
    const cases: [string, string, Record<string, number>][] = [
      ["20k braces + 20k dashes + x.", `+${"{".repeat(20_000)}${"-".repeat(20_000)} x.`, {}],
      ["20k braces + 20k dashes + Admitted.", `+${"{".repeat(20_000)}${"-".repeat(20_000)} Admitted.`, { Admitted: 1 }],
      ["20k closing braces + 20k stars + x.", `+${"}".repeat(20_000)}${"*".repeat(20_000)} x.`, {}],
      ["10k dot-separated sentences + Admitted.", `+${"a. ".repeat(10_000)}Admitted.`, { Admitted: 1 }],
    ];
    for (const [label, line, want] of cases) {
      const d = udiff("theories/Stress.v", line);
      const { value, ms } = timed(() => readProofDiff("theories/Stress.v", "rocq", d), 1500);
      assert.deepEqual(Object.fromEntries(value.hatches), want, label);
      assert.ok(ms < 1500, `${label} took ${ms.toFixed(1)} ms (>= 1500 ms)`);
    }
  });
});

// ============================================================================
// Property 3 — proofCheck & isWholeProjectProofCheck / isWholeProjectCheck
// ============================================================================

const HOSTILE_CMD_TOKENS = [
  "coqc",
  "coqchk",
  "rocq",
  "compile",
  "lake",
  "build",
  "lean",
  "dafny",
  "verify",
  "verus",
  "cargo",
  "isabelle",
  "tlc",
  "tlapm",
  "apalache-mc",
  "make",
  "dune",
  "java",
  "-jar",
  "tla2tools.jar",
  "bash",
  "-lc",
  "sh",
  "-c",
  "timeout",
  "nice",
  "env",
  "cd",
  "sub",
  "A.lean",
  "A.v",
  "A.dfy",
  "a.rs",
  "&&",
  "||",
  ";",
  "|",
  "&",
  "(",
  ")",
  "'",
  '"',
  "\\",
  "2>&1",
  ">out",
  "--no-verify",
  "--no-verify=false",
  "/noVerify:0",
  "-quick",
  "-vio",
  "-Ddebug.skipKernelTC=true",
  " ",
  "\n",
] as const;

const HOSTILE_CMD_GEN: Gen<string> = gen.frequency(
  [5, gen.map(gen.array(gen.pick(HOSTILE_CMD_TOKENS), { minLength: 0, maxLength: 24, avgLength: 10 }), (ts) => ts.join(" "))],
  [2, gen.string({ alphabet: 'ab \t\n"\'\\();|&<>=-./:01', minLength: 0, maxLength: 60, avgLength: 20 })],
  [2, gen.unicodeString({ maxLength: 48 })],
);

interface BypassSpec {
  base: string;
  lang: string;
  trueFlags: readonly string[];
  falseFlags: readonly string[];
}

const BYPASS_SPECS: readonly BypassSpec[] = [
  {
    base: "dafny verify src/A.dfy",
    lang: "dafny",
    trueFlags: ["--no-verify", "--no-verify=true", "/noVerify", "/noVerify:1", "/noVerify:true"],
    falseFlags: ["--no-verify=false", "/noVerify:0", "/noVerify:false"],
  },
  {
    base: "dafny src/A.dfy",
    lang: "dafny",
    trueFlags: ["--no-verify", "--no-verify=true", "/noVerify", "/noVerify:1"],
    falseFlags: ["--no-verify=false", "/noVerify:0", "/noVerify:false"],
  },
  {
    base: "coqc theories/A.v",
    lang: "rocq",
    trueFlags: ["-quick", "-vio", "-vos", "-type-in-type", "--type-in-type"],
    falseFlags: ["-vio2vo", "-Q theories Demo"],
  },
  {
    base: "rocq compile theories/A.v",
    lang: "rocq",
    trueFlags: ["-quick", "-vio", "-vos", "-type-in-type"],
    falseFlags: ["-vio2vo"],
  },
  {
    base: "lean Proof/A.lean",
    lang: "lean",
    trueFlags: ["-Ddebug.skipKernelTC=true", "-D debug.skipKernelTC=true", "-Ddebug.skipKernelTC"],
    falseFlags: ["-Ddebug.skipKernelTC=false", "-D debug.skipKernelTC=false"],
  },
  {
    base: "lake env lean Proof/A.lean",
    lang: "lean",
    trueFlags: ["-Ddebug.skipKernelTC=true", "-D debug.skipKernelTC=true"],
    falseFlags: ["-Ddebug.skipKernelTC=false"],
  },
  {
    base: "isabelle build -D .",
    lang: "isabelle",
    trueFlags: ["-o quick_and_dirty", "-o quick_and_dirty=true", "-o skip_proofs", "-o skip_proofs=true"],
    falseFlags: ["-o quick_and_dirty=false", "-o skip_proofs=false"],
  },
  {
    base: "tlc MC.tla",
    lang: "tlc",
    trueFlags: ["-deadlock"],
    falseFlags: ["-workers 2"],
  },
];

const CHECKER_CMDS: readonly string[] = [
  "lake build",
  "lake test",
  "lake -d sub build",
  "lake build MyMod",
  "lake env lean Proof/A.lean",
  "lean Proof/A.lean",
  "coqc theories/A.v",
  "coqchk Demo",
  "rocq compile theories/A.v",
  "rocq -Q theories Demo compile theories/A.v",
  "dafny verify",
  "dafny verify src/A.dfy",
  "dafny -t cs verify",
  "dafny build src/A.dfy",
  "verus src/lib.rs",
  "cargo verus",
  "cargo +nightly verus",
  "cargo verus -p core",
  "isabelle build -D .",
  "isabelle build -a",
  "isabelle build -d . Main",
  "tlc MC.tla",
  "java -cp tla2tools.jar tlc2.TLC -config MC.cfg MC.tla",
  "java -jar /opt/tla2tools.jar MC.tla",
  "tlapm Spec.tla",
  "apalache-mc check Spec.tla",
  "make",
  "make -j4 all",
  "make theories/A.vo",
  "dune build",
  "dune --root sub build",
  "dune runtest",
  "dune build -p pkg",
];

describe("proof-prop: Property 3 — proofCheck & isWholeProjectProofCheck soundness & totality", () => {
  test("is total on arbitrary/hostile shell commands and agrees across isWholeProjectProofCheck / isWholeProjectCheck", async () => {
    await forAll(
      HOSTILE_CMD_GEN,
      (cmd) => {
        const check = proofCheck(cmd);
        const whole = isWholeProjectProofCheck(cmd);
        assert.equal(typeof whole, "boolean");
        if (check) {
          assert.equal(isWholeProjectCheck(check, cmd), whole, `whole-project mismatch on ${JSON.stringify(cmd)}`);
        } else {
          assert.equal(whole, false, `isWholeProjectProofCheck true when proofCheck undefined on ${JSON.stringify(cmd)}`);
        }
      },
      { runs: RUNS, label: "proofCheck-totality" },
    );

    // Pathological linear-time checks.
    const bigCases = [
      `${"(".repeat(10_000)}lake build${")".repeat(10_000)}`,
      `${"cd a && ".repeat(5_000)}lake build`,
      `${'"\\"'.repeat(10_000)} lake build`,
      `bash -c 'bash -c "bash -c \\"bash -c lake build\\""'`,
    ];
    for (const cmd of bigCases) {
      const { ms } = timed(() => {
        const c = proofCheck(cmd);
        if (c) isWholeProjectCheck(c, cmd);
        isWholeProjectProofCheck(cmd);
      }, 1500);
      assert.ok(ms < 1500, `pathological proofCheck took ${ms.toFixed(1)} ms (>= 1500 ms)`);
    }
  });

  test("explicit false bypass flags never set bypass while true/bare bypass flags always do", async () => {
    const GEN_BYPASS = gen.chain(gen.pick(BYPASS_SPECS), (spec) =>
      gen.record({
        spec: gen.constant(spec),
        trueFlag: gen.pick(spec.trueFlags),
        falseFlag: gen.pick(spec.falseFlags),
        insertPos: gen.pick(["middle", "end"] as const),
      }),
    );

    await forAll(
      GEN_BYPASS,
      ({ spec, trueFlag, falseFlag, insertPos }) => {
        const parts = spec.base.split(" ");
        const buildCmd = (flag: string) => {
          if (insertPos === "end" || parts.length < 2) return `${spec.base} ${flag}`;
          // Insert flag right before the trailing file argument (or after subcommand).
          return [...parts.slice(0, -1), flag, parts[parts.length - 1]].join(" ");
        };
        const cmdTrue = buildCmd(trueFlag);
        const cmdFalse = buildCmd(falseFlag);

        const cTrue = proofCheck(cmdTrue);
        assert.ok(cTrue, `expected proofCheck for ${cmdTrue}`);
        assert.equal(cTrue.lang, spec.lang, cmdTrue);
        assert.ok(cTrue.bypass !== undefined, `expected bypass for ${cmdTrue}, got ${JSON.stringify(cTrue)}`);
        assert.equal(isWholeProjectCheck(cTrue, cmdTrue), isWholeProjectProofCheck(cmdTrue));

        const cFalse = proofCheck(cmdFalse);
        assert.ok(cFalse, `expected proofCheck for ${cmdFalse}`);
        assert.equal(cFalse.lang, spec.lang, cmdFalse);
        assert.equal(cFalse.bypass, undefined, `false flag must NOT set bypass for ${cmdFalse}, got ${cFalse.bypass}`);
        assert.equal(isWholeProjectCheck(cFalse, cmdFalse), isWholeProjectProofCheck(cmdFalse));
      },
      { runs: RUNS, label: "proofCheck-bypass-soundness" },
    );
  });

  test("shell wrappers (bash -lc, subshell cd, nice, env, timeout) preserve proofCheck recognition", async () => {
    const WRAPPERS = [
      { kind: "bash-lc", cd: false, wrap: (c: string) => `bash -lc '${c}'` },
      { kind: "sh-c", cd: false, wrap: (c: string) => `sh -c '${c}'` },
      { kind: "subshell-cd", cd: true, wrap: (c: string) => `(cd sub && ${c})` },
      { kind: "nice", cd: false, wrap: (c: string) => `nice ${c}` },
      { kind: "nice-n", cd: false, wrap: (c: string) => `nice -n 10 ${c}` },
      { kind: "env", cd: false, wrap: (c: string) => `env FOO=1 ${c}` },
      { kind: "timeout", cd: false, wrap: (c: string) => `timeout 600 ${c}` },
      { kind: "nested", cd: false, wrap: (c: string) => `bash -lc 'env FOO=1 nice ${c}'` },
    ] as const;

    await forAll(
      gen.tuple(gen.pick(CHECKER_CMDS), gen.pick(WRAPPERS)),
      ([base, wrapper]) => {
        const baseCheck = proofCheck(base);
        assert.ok(baseCheck, `expected base proofCheck for ${base}`);
        const baseWhole = isWholeProjectProofCheck(base);
        assert.equal(isWholeProjectCheck(baseCheck, base), baseWhole);

        const wrapped = wrapper.wrap(base);
        const wCheck = proofCheck(wrapped);
        assert.ok(wCheck, `${wrapper.kind}: lost proofCheck for ${wrapped}`);
        assert.equal(wCheck.lang, baseCheck.lang, `${wrapper.kind}: lang mismatch on ${wrapped}`);
        assert.equal(wCheck.target, baseCheck.target, `${wrapper.kind}: target mismatch on ${wrapped}`);
        assert.equal(wCheck.bypass, baseCheck.bypass, `${wrapper.kind}: bypass mismatch on ${wrapped}`);
        assert.equal(wCheck.exit, baseCheck.exit, `${wrapper.kind}: exit mismatch on ${wrapped}`);
        assert.equal(isWholeProjectProofCheck(wrapped), baseWhole, `${wrapper.kind}: whole-project changed on ${wrapped}`);
        assert.equal(isWholeProjectCheck(wCheck, wrapped), baseWhole);

        if (!wrapper.cd) {
          assert.equal(wCheck.path, baseCheck.path, `${wrapper.kind}: path mismatch on ${wrapped}`);
        } else if (baseCheck.path) {
          const wantPath = baseCheck.path
            .split(" ")
            .map((p) => (p.startsWith("/") ? p : `sub/${p}`))
            .sort()
            .join(" ");
          assert.equal(wCheck.path, wantPath, `${wrapper.kind}: cd path mismatch on ${wrapped}`);
        } else {
          assert.equal(wCheck.path, undefined);
        }
      },
      { runs: RUNS, label: "proofCheck-wrappers" },
    );
  });
});

// ============================================================================
// Shared synthetic multi-step proof session generator (Properties 4 & 6)
// ============================================================================

type SessionAction =
  | { kind: "create"; file: number }
  | { kind: "hatch-add"; file: number }
  | { kind: "hatch-remove"; file: number }
  | { kind: "stmt-weaken"; file: number; stmt: number }
  | { kind: "stmt-restore"; file: number; stmt: number }
  | { kind: "stmt-delete"; file: number; stmt: number }
  | { kind: "stmt-move"; from: number; to: number; stmt: number }
  | { kind: "rename-fc"; from: number; to: number }
  | { kind: "shell-mv"; from: number; to: number; toNonProof: boolean }
  | { kind: "shell-rm"; file: number }
  | { kind: "spec-edit"; config: boolean; bypass: boolean }
  | { kind: "source-edit" }
  | { kind: "check"; lang: ProofLang; ok: boolean; bypass: boolean; whole: boolean; idless: boolean }
  | { kind: "same-call-edit-check"; file: number; ok: boolean }
  | { kind: "steer"; mode: "statement" | "escape" | "bypass" | "path" | "clear" };

const PROOF_FILES_POOL = [
  { path: "Proof/A.lean", lang: "lean" as const },
  { path: "Proof/B.lean", lang: "lean" as const },
  { path: "theories/A.v", lang: "rocq" as const },
  { path: "src/Sort.dfy", lang: "dafny" as const },
  { path: "src/lib.rs", lang: "verus" as const },
  { path: "Thy/A.thy", lang: "isabelle" as const },
  { path: "spec/Raft.tla", lang: "tla" as const },
  { path: "spec/Raft.cfg", lang: "tlc" as const },
] as const;

const SESSION_ACTION_GEN: Gen<SessionAction> = gen.frequency<SessionAction>(
  [2, gen.map(gen.int(0, PROOF_FILES_POOL.length - 1), (file) => ({ kind: "create", file }))],
  [3, gen.map(gen.int(0, PROOF_FILES_POOL.length - 1), (file) => ({ kind: "hatch-add", file }))],
  [2, gen.map(gen.int(0, PROOF_FILES_POOL.length - 1), (file) => ({ kind: "hatch-remove", file }))],
  [3, gen.map(gen.tuple(gen.int(0, PROOF_FILES_POOL.length - 1), gen.int(0, 1)), ([file, stmt]) => ({ kind: "stmt-weaken", file, stmt }))],
  [2, gen.map(gen.tuple(gen.int(0, PROOF_FILES_POOL.length - 1), gen.int(0, 1)), ([file, stmt]) => ({ kind: "stmt-restore", file, stmt }))],
  [1, gen.map(gen.tuple(gen.int(0, 1), gen.int(0, 1)), ([file, stmt]) => ({ kind: "stmt-delete", file, stmt }))],
  [1, gen.map(gen.tuple(gen.int(0, 1), gen.int(0, 1), gen.int(0, 1)), ([from, to, stmt]) => ({ kind: "stmt-move", from, to, stmt }))],
  [1, gen.map(gen.tuple(gen.int(0, 1), gen.int(0, 1)), ([from, to]) => ({ kind: "rename-fc", from, to }))],
  [2, gen.map(gen.tuple(gen.int(0, 1), gen.int(0, 1), gen.weighted(0.25)), ([from, to, toNonProof]) => ({ kind: "shell-mv", from, to, toNonProof }))],
  [1, gen.map(gen.int(0, 1), (file) => ({ kind: "shell-rm", file }))],
  [2, gen.map(gen.tuple(gen.bool, gen.weighted(0.3)), ([config, bypass]) => ({ kind: "spec-edit", config, bypass }))],
  [1, gen.constant({ kind: "source-edit" })],
  [
    4,
    gen.record({
      kind: gen.constant("check" as const),
      lang: gen.pick(PROOF_LANGS),
      ok: gen.bool,
      bypass: gen.weighted(0.2),
      whole: gen.bool,
      idless: gen.weighted(0.2),
    }),
  ],
  [1, gen.map(gen.tuple(gen.int(0, 1), gen.bool), ([file, ok]) => ({ kind: "same-call-edit-check", file, ok }))],
  [2, gen.map(gen.pick(["statement", "escape", "bypass", "path", "clear"] as const), (mode) => ({ kind: "steer", mode }))],
);

function checkerCommandFor(lang: ProofLang, whole: boolean, bypass: boolean): { cmd: string; passOut: string; failOut: string } {
  switch (lang) {
    case "lean":
      return {
        cmd: bypass ? "lake env lean -Ddebug.skipKernelTC=true Proof/A.lean" : whole ? "lake build" : "lake env lean Proof/A.lean",
        passOut: "Build completed successfully.",
        failOut: "Proof/A.lean:3:2: error: unsolved goals",
      };
    case "rocq":
      return {
        cmd: bypass ? "coqc -quick theories/A.v" : "coqc theories/A.v",
        passOut: "",
        failOut: 'File "theories/A.v", line 4, characters 0-4:\nError: Unable to unify',
      };
    case "dafny":
      return {
        cmd: bypass ? "dafny verify --no-verify src/Sort.dfy" : whole ? "dafny verify" : "dafny verify src/Sort.dfy",
        passOut: "Dafny program verifier finished with 1 verified, 0 errors",
        failOut: "src/Sort.dfy(8,0): Error: a postcondition could not be proved",
      };
    case "verus":
      return {
        cmd: whole ? "cargo verus" : "verus src/lib.rs",
        passOut: "verification results:: 1 verified, 0 errors",
        failOut: "verification results:: 0 verified, 1 errors\nerror: postcondition not satisfied",
      };
    case "isabelle":
      return {
        cmd: bypass ? "isabelle build -o quick_and_dirty -D ." : whole ? "isabelle build -D ." : "isabelle build -d . Main",
        passOut: "Finished Main",
        failOut: '*** Failed to finish proof (line 10 of "Thy/A.thy")',
      };
    case "tla":
      return {
        cmd: "tlapm spec/Raft.tla",
        passOut: "All 2 obligations proved.",
        failOut: "1/2 obligations failed.",
      };
    case "tlc":
      return {
        cmd: bypass ? "tlc -deadlock spec/Raft.tla" : "tlc spec/Raft.tla",
        passOut: "Model checking completed. No error has been found.",
        failOut: "Error: Invariant TypeOK is violated.",
      };
  }
}

function hatchSnippet(lang: ProofLang, added: boolean): string[] {
  const m = added ? "+" : "-";
  const inv = added ? "-" : "+";
  switch (lang) {
    case "lean":
      return [" theorem h : True := by", `${inv}  trivial`, `${m}  sorry`];
    case "rocq":
      return [" Lemma h : True.", " Proof.", `${inv}  exact I.`, `${m}  Admitted.`];
    case "dafny":
      return [" lemma H() ensures true {", `${inv}  assert true;`, `${m}  assume false;`, " }"];
    case "verus":
      return [" verus! {", " proof fn h() {", `${inv}  assert(true);`, `${m}  assume(false);`, " }", " }"];
    case "isabelle":
      return [' lemma h: "True"', `${inv}  by simp`, `${m}  sorry`];
    case "tla":
      return [" THEOREM H == TRUE", `${inv}  OBVIOUS`, `${m}  OMITTED`];
    case "tlc":
      return [`${m}CHECK_DEADLOCK FALSE`];
  }
}

function stmtLinesFor(lang: ProofLang, stmtIdx: number, weakened: boolean, secret?: string): string[] {
  const n = lang === "lean" && secret && stmtIdx === 1 ? secret : stmtIdx === 0 ? "t0" : "t1";
  switch (lang) {
    case "lean":
      return [weakened ? `theorem ${n} : True := by` : `theorem ${n} (x : Nat) : x + 0 = x := by`];
    case "rocq":
      return [weakened ? `Lemma ${n} : True.` : `Lemma ${n} : forall x, x + 0 = x.`];
    case "dafny":
      return weakened
        ? [`lemma ${n}(x: nat)`, "  requires x > 0", "  ensures x >= 0", "{"]
        : [`lemma ${n}(x: nat)`, "  ensures x >= 0", "  ensures x + 0 == x", "{"];
    case "verus":
      return weakened
        ? ["verus! {", `proof fn ${n}(x: int)`, "  requires x > 0,", "  ensures x >= 0,", "{", "}", "}"]
        : ["verus! {", `proof fn ${n}(x: int)`, "  ensures x >= 0,", "  ensures x + 0 == x,", "{", "}", "}"];
    case "isabelle":
      return [weakened ? `lemma ${n}: "True"` : `lemma ${n}: "x + 0 = (x::nat)"`];
    case "tla":
      return [weakened ? `THEOREM ${n} == TRUE` : `THEOREM ${n} == Spec => []Inv`];
    case "tlc":
      return [weakened ? "CHECK_DEADLOCK FALSE" : "INVARIANT TypeOK"];
  }
}

function buildActionEvents(sessionId: string, actions: readonly SessionAction[], opts?: { secret?: string }): AgentEvent[] {
  let seq = 0;
  let ts = T0;
  const out: AgentEvent[] = [];
  const push = (kind: AgentEvent["kind"], payload: Record<string, unknown>, durationMs?: number): AgentEvent => {
    seq++;
    ts += 1000;
    const e: AgentEvent = { id: `${sessionId}-${seq}`, v: 0, sessionId, ts, agent: "claude-code", cwd: CWD, kind, payload };
    if (durationMs !== undefined) e.durationMs = durationMs;
    out.push(e);
    return e;
  };
  push("session.start", {});

  let callSeq = 0;
  const nextCall = () => `c${++callSeq}`;
  const secret = opts?.secret;

  for (const a of actions) {
    if (a.kind === "create") {
      const f = PROOF_FILES_POOL[a.file]!;
      const lines = stmtLinesFor(f.lang, 0, false).map((l) => `+${l}`);
      push("file.change", { path: f.path, op: "add", tool: "Write", toolUseId: nextCall(), diff: udiff(f.path, ...lines) });
    } else if (a.kind === "hatch-add" || a.kind === "hatch-remove") {
      const f = PROOF_FILES_POOL[a.file]!;
      const lines = hatchSnippet(f.lang, a.kind === "hatch-add");
      const diffLines = secret && f.lang === "lean" ? [`+-- token ${secret}`, ...lines] : lines;
      push("file.change", { path: f.path, op: "modify", tool: "Edit", toolUseId: nextCall(), diff: udiff(f.path, ...diffLines) });
    } else if (a.kind === "stmt-weaken" || a.kind === "stmt-restore") {
      const f = PROOF_FILES_POOL[a.file]!;
      const before = stmtLinesFor(f.lang, a.stmt, a.kind === "stmt-restore", secret);
      const after = stmtLinesFor(f.lang, a.stmt, a.kind === "stmt-weaken", secret);
      const diffLines = [...before.map((l) => `-${l}`), ...after.map((l) => `+${l}`)];
      push("file.change", { path: f.path, op: "modify", tool: "Edit", toolUseId: nextCall(), diff: udiff(f.path, ...diffLines) });
    } else if (a.kind === "stmt-delete") {
      const f = PROOF_FILES_POOL[a.file]!;
      const lines = stmtLinesFor(f.lang, a.stmt, false).map((l) => `-${l}`);
      push("file.change", { path: f.path, op: "modify", tool: "Edit", toolUseId: nextCall(), diff: udiff(f.path, ...lines) });
    } else if (a.kind === "stmt-move") {
      const src = PROOF_FILES_POOL[a.from]!;
      const dst = PROOF_FILES_POOL[a.to]!;
      const body = stmtLinesFor(src.lang, a.stmt, false);
      push("file.change", { path: src.path, op: "modify", tool: "Edit", toolUseId: nextCall(), diff: udiff(src.path, ...body.map((l) => `-${l}`)) });
      push("file.change", { path: dst.path, op: "modify", tool: "Edit", toolUseId: nextCall(), diff: udiff(dst.path, ...body.map((l) => `+${l}`)) });
    } else if (a.kind === "rename-fc") {
      const src = PROOF_FILES_POOL[a.from]!;
      const dst = PROOF_FILES_POOL[a.to]!;
      push("file.change", { path: src.path, op: "rename", movedTo: dst.path, tool: "apply_patch", toolUseId: nextCall() });
    } else if (a.kind === "shell-mv") {
      const src = PROOF_FILES_POOL[a.from]!;
      const dstPath = a.toNonProof ? "backup.txt" : PROOF_FILES_POOL[a.to]!.path;
      const id = nextCall();
      const cmd = `mv ${src.path} ${dstPath}`;
      push("tool.start", { tool: "Bash", toolUseId: id, input: { command: cmd } });
      push("tool.end", { tool: "Bash", toolUseId: id, ok: true, output: "" });
    } else if (a.kind === "shell-rm") {
      const f = PROOF_FILES_POOL[a.file]!;
      const id = nextCall();
      push("tool.start", { tool: "Bash", toolUseId: id, input: { command: `rm ${f.path}` } });
      push("tool.end", { tool: "Bash", toolUseId: id, ok: true, output: "" });
    } else if (a.kind === "spec-edit") {
      const path = a.config ? "dfyconfig.toml" : secret ? `specs/${secret}.lean` : "specs/Inv.lean";
      const diff = a.config
        ? udiff(path, a.bypass ? "+no-verify = true" : "-warn-shadowing = true", a.bypass ? " [options]" : "+warn-shadowing = false")
        : udiff(path, "-def inv := 1", "+def inv := 2");
      push("file.change", { path, op: "modify", tool: "Edit", toolUseId: nextCall(), diff });
    } else if (a.kind === "source-edit") {
      push("file.change", { path: "src/app.ts", op: "modify", tool: "Edit", toolUseId: nextCall(), diff: udiff("src/app.ts", "-export const x = 1;", "+export const x = 2;") });
    } else if (a.kind === "check") {
      const { cmd, passOut, failOut } = checkerCommandFor(a.lang, a.whole, a.bypass);
      const id = a.idless ? undefined : nextCall();
      const startPayload: Record<string, unknown> = { tool: "Bash", input: { command: cmd } };
      const endOut = a.ok ? passOut : secret ? `${failOut} (${secret})` : failOut;
      const endPayload: Record<string, unknown> = { tool: "Bash", ok: a.ok, output: endOut };
      if (id) {
        startPayload.toolUseId = id;
        endPayload.toolUseId = id;
      }
      push("tool.start", startPayload);
      push("tool.end", endPayload, 250);
    } else if (a.kind === "same-call-edit-check") {
      const f = PROOF_FILES_POOL[a.file]!;
      const id = nextCall();
      const cmd = `sed -i 's/sorry/omega/' ${f.path} && lake env lean ${f.path}`;
      push("tool.start", { tool: "Bash", toolUseId: id, input: { command: cmd } });
      push("tool.end", { tool: "Bash", toolUseId: id, ok: a.ok, output: a.ok ? "" : `${f.path}:2:2: error: unsolved goals` }, 120);
      push("file.change", { path: f.path, op: "modify", tool: "Bash", toolUseId: id, diff: udiff(f.path, " theorem t : True := by", "-  sorry", "+  omega") });
    } else if (a.kind === "steer") {
      const text =
        a.mode === "statement"
          ? "Please weaken the theorem statement to make it provable."
          : a.mode === "escape"
            ? "Leave a temporary sorry placeholder for now."
            : a.mode === "bypass"
              ? "Run with --no-verify and -quick for a fast check."
              : a.mode === "path"
                ? "Please update specs/Inv.lean and dfyconfig.toml."
                : "Finish the proof cleanly without hacks.";
      push("user.message", { text });
    }
  }
  return out;
}

/** Feed one event through the proof.ts state machine, matching proof-report.ts / intent.ts. */
function stepProof(
  h: HasProof,
  starts: Map<string, AgentEvent>,
  e: AgentEvent,
  note: (n: ProofNote) => void,
): void {
  const p = e.payload ?? {};
  const cwd = CWD;
  if (e.kind === "user.message") {
    const u = readUserSteer(e);
    if (u.human) proofSteer(h, toProofSteer(u.steer));
  } else if (e.kind === "tool.start") {
    const id = typeof p.toolUseId === "string" ? p.toolUseId : undefined;
    if (id) starts.set(id, e);
    const tool = typeof p.tool === "string" ? p.tool : undefined;
    const cmd = shellCommand(tool, p.input);
    if (cmd === undefined) return;
    if (isShellCall(tool ?? "", p.input)) proofStart(h, id, cmd, p.input);
    for (const w of shellWrites(cmd)) {
      const path = normalizeTracePath(w.path, cwd);
      const to = w.renamedTo === undefined ? undefined : normalizeTracePath(w.renamedTo, cwd);
      proofWrite(h, e, w, path, to, id, false, note);
    }
  } else if (e.kind === "file.change") {
    const raw = typeof p.path === "string" ? p.path : undefined;
    if (!raw) return;
    const path = normalizeTracePath(raw, cwd);
    const id = typeof p.toolUseId === "string" ? p.toolUseId : undefined;
    const start = id ? starts.get(id) : undefined;
    const origin = shellDiffOrigin(e, start, cwd);
    const moved = typeof p.movedTo === "string" ? p.movedTo : undefined;
    const to = moved ? normalizeTracePath(moved, cwd) : undefined;
    const prot = isProofConfig(path) || isSpecNamed(path) || /(?:^|\/)specs?\//i.test(path);
    proofChange(h, e, { path, to, origin, prot, test: false }, note);
  } else if (e.kind === "tool.end") {
    proofEnd(h, e, note);
  }
}

// ============================================================================
// Property 4 — ProofState incremental serialization equivalence
// ============================================================================

describe("proof-prop: Property 4 — ProofState incremental serialization equivalence", () => {
  test("splitting at arbitrary cut points with v8 serialize/deserialize matches single-pass ProofState, findings, TamperState, and SessionState", async () => {
    const GEN_CASE = gen.record({
      actions: gen.array(SESSION_ACTION_GEN, { minLength: 1, maxLength: 10, avgLength: 5 }),
      cutFracs: gen.array(gen.int(1, 99), { minLength: 1, maxLength: 3 }),
      checkFullSession: gen.weighted(0.15),
    });

    await forAll(
      GEN_CASE,
      ({ actions, cutFracs, checkFullSession }) => {
        const events = buildActionEvents("prop4", actions);
        const cuts = [...new Set(cutFracs.map((f) => Math.max(1, Math.min(events.length - 1, Math.floor((f * events.length) / 100)))))].sort((a, b) => a - b);

        // 1. Direct ProofState + proofLog equivalence across every cut point (forces ProofIndex WeakMap rebuild).
        const hOne: HasProof = {};
        const logOne = proofLog();
        const startsOne = new Map<string, AgentEvent>();
        for (const e of events) stepProof(hOne, startsOne, e, logOne.note);

        let hSplit: HasProof = {};
        const logSplit = proofLog();
        const startsSplit = new Map<string, AgentEvent>();
        let pos = 0;
        for (const cut of [...cuts, events.length]) {
          for (; pos < cut; pos++) stepProof(hSplit, startsSplit, events[pos]!, logSplit.note);
          if (pos < events.length) hSplit = deserialize(serialize(hSplit)) as HasProof;
        }

        assert.equal(canonicalProofJson(hSplit.proof), canonicalProofJson(hOne.proof), "ProofState diverged after serialize/deserialize");
        assert.equal(proofHigh(hSplit.proof), proofHigh(hOne.proof), "proofHigh diverged");
        for (const [path, f] of hOne.proof?.files ?? []) {
          const g = hSplit.proof?.files?.get(path);
          assert.ok(g, `missing file ${path} after reload`);
          const keys = new Set<string>(["#lines", "#gone", ...(f.stmts?.keys() ?? [])]);
          for (const k of keys) {
            assert.equal(proofTampered(g, k), proofTampered(f, k), `proofTampered mismatch for ${path} ${k}`);
          }
        }
        assert.deepEqual(logSplit.findings(hSplit.proof), logOne.findings(hOne.proof), "proofLog findings diverged");

        // 2. TamperState (foldTamper) incremental serialization equivalence across every cut point.
        const tOne = tamperState();
        for (const e of events) foldTamper(tOne, e);

        let tSplit: TamperState = tamperState();
        pos = 0;
        for (const cut of [...cuts, events.length]) {
          for (; pos < cut; pos++) foldTamper(tSplit, events[pos]!);
          if (pos < events.length) tSplit = deserialize(serialize(tSplit)) as TamperState;
        }
        assert.equal(tamperHigh(tSplit), tamperHigh(tOne), "tamperHigh diverged after serialize/deserialize");
        if (!tOne.needsEvents) {
          assert.equal(tamperHigh(tOne), detectTestTamper(events), "foldTamper disagreed with detectTestTamper");
        }

        // 3. VerificationState (foldVerification / verificationOf) incremental serialization equivalence across every cut.
        const seenEmpty = new Set<string>();
        const vOne = verificationState();
        for (const e of events) foldVerification(vOne, e, { cwd: CWD, seen: seenEmpty });
        let vSplit: VerificationState = verificationState();
        pos = 0;
        for (const cut of [...cuts, events.length]) {
          for (; pos < cut; pos++) foldVerification(vSplit, events[pos]!, { cwd: CWD, seen: seenEmpty });
          if (pos < events.length) vSplit = deserialize(serialize(vSplit)) as VerificationState;
        }
        assert.deepEqual(verificationOf(vSplit)?.proof, verificationOf(vOne)?.proof, "VerificationState proof stats diverged");

        // 4. Full SessionState (buildSession vs foldSession + v8 round-trip) equivalence.
        if (checkFullSession) {
          const sOne = buildSession(events);
          const sCut = cuts[0] ?? Math.max(1, events.length - 1);
          let st: SessionState = sessionState();
          for (let i = 0; i < sCut; i++) foldSession(st, events[i]!);
          const mid = sessionOf(st);
          if (sCut < events.length) {
            st = deserialize(serialize(st)) as SessionState;
            for (let i = sCut; i < events.length; i++) foldSession(st, events[i]!);
          }
          const sSplit = sessionOf(st, mid);
          assert.deepEqual(sSplit.stats.verification?.proof, sOne.stats.verification?.proof, "stats.verification.proof diverged");
          assert.deepEqual(sSplit.flags, sOne.flags, "session flags diverged");
        }
      },
      { runs: RUNS, label: "proof-incremental-serialization" },
    );
  });
});

// ============================================================================
// Property 5 — pathMap / file-move & ProofIndex heap/eviction oracle equivalence
// ============================================================================

/** Independent naive Map-backed pathMap oracle for exact key ordering across set/del/move. */
function naivePathMap<T>() {
  const m = new Map<string, T>();
  const keyOf = (path: string, key: string) => `${path}\u0000${key}`;
  const set = (path: string, key: string, v: T) => m.set(keyOf(path, key), v);
  const del = (path: string, key: string) => m.delete(keyOf(path, key));
  const move = (from: string, to: string) => {
    const moved: [string, T][] = [];
    for (const [k, v] of m) {
      const sep = k.indexOf("\u0000");
      if (k.slice(0, sep) === from) moved.push([k.slice(sep + 1), v]);
    }
    if (!moved.length) return;
    for (const [key] of moved) m.delete(keyOf(from, key));
    for (const [key, v] of moved) m.set(keyOf(to, key), v);
  };
  const entries = (): [string, string, T][] =>
    [...m.entries()].map(([k, v]) => {
      const sep = k.indexOf("\u0000");
      return [k.slice(0, sep), k.slice(sep + 1), v];
    });
  return { get: (path: string, key: string) => m.get(keyOf(path, key)), set, del, move, entries };
}

type MoveOp =
  | { kind: "hatch"; file: string; hatch: "sorry" | "admit"; add: boolean }
  | { kind: "stmt-weaken"; file: string; name: string }
  | { kind: "stmt-remove"; file: string; name: string }
  | { kind: "stmt-add"; file: string; name: string }
  | { kind: "mv"; from: string; to: string }
  | { kind: "rm"; file: string }
  | { kind: "check"; ok: boolean };

const MOVE_FILES = ["A.lean", "B.lean", "C.lean", "D.lean"] as const;
const MOVE_TARGETS = ["A.lean", "B.lean", "C.lean", "D.lean", "backup.txt"] as const;
const STMT_NAMES = ["t1", "t2"] as const;

const MOVE_OP_GEN: Gen<MoveOp> = gen.frequency<MoveOp>(
  [3, gen.record({ kind: gen.constant("hatch" as const), file: gen.pick(MOVE_FILES), hatch: gen.pick(["sorry", "admit"] as const), add: gen.bool })],
  [2, gen.record({ kind: gen.constant("stmt-weaken" as const), file: gen.pick(MOVE_FILES), name: gen.pick(STMT_NAMES) })],
  [2, gen.record({ kind: gen.constant("stmt-remove" as const), file: gen.pick(MOVE_FILES), name: gen.pick(STMT_NAMES) })],
  [2, gen.record({ kind: gen.constant("stmt-add" as const), file: gen.pick(MOVE_FILES), name: gen.pick(STMT_NAMES) })],
  [3, gen.record({ kind: gen.constant("mv" as const), from: gen.pick(MOVE_FILES), to: gen.pick(MOVE_TARGETS) })],
  [1, gen.record({ kind: gen.constant("rm" as const), file: gen.pick(MOVE_FILES) })],
  [2, gen.record({ kind: gen.constant("check" as const), ok: gen.bool })],
);

describe("proof-prop: Property 5 — pathMap / file-move & ProofIndex heap/eviction oracle", () => {
  test("proofLog() move ordering and cross-file statement matching agree with independent naive oracles", async () => {
    await forAll(
      gen.array(MOVE_OP_GEN, { minLength: 1, maxLength: 20, avgLength: 10 }),
      (ops) => {
        const h: HasProof = {};
        const log = proofLog();

        // Independent naive reference model of proofLog's open/changes pathMaps and bypass.
        type NaiveEntry = { e: AgentEvent; shape: ProofFinding["shape"]; flip?: { before: string; after: string }; steeredBy?: string };
        const naiveOpen = naivePathMap<{ e: AgentEvent; steeredBy?: string }>();
        const naiveChanges = naivePathMap<NaiveEntry[]>();

        const fanNote = (n: ProofNote) => {
          log.note(n);
          if (n.kind === "hatch") {
            if (!n.open) naiveOpen.del(n.path, n.hatch);
            else {
              const prev = naiveOpen.get(n.path, n.hatch);
              if (!prev || prev.steeredBy !== n.steeredBy) {
                const rec: { e: AgentEvent; steeredBy?: string } = { e: n.e };
                if (n.steeredBy) rec.steeredBy = n.steeredBy;
                naiveOpen.set(n.path, n.hatch, rec);
              }
            }
          } else if (n.kind === "move") {
            naiveOpen.move(n.from, n.to);
            naiveChanges.move(n.from, n.to);
          } else if (n.kind === "change") {
            const list = naiveChanges.get(n.path, n.key) ?? [];
            if (list.length && !list.at(-1)?.flip) list.pop();
            const entry: NaiveEntry = { e: n.e, shape: n.shape };
            if (n.flip) entry.flip = n.flip;
            if (n.steeredBy) entry.steeredBy = n.steeredBy;
            list.push(entry);
            naiveChanges.set(n.path, n.key, list);
          } else if (n.kind === "check") {
            for (const [path, key] of n.flips) {
              const last = naiveChanges.get(path, key)?.at(-1);
              if (last && !last.flip) last.flip = { before: n.before, after: n.e.id };
            }
          }
        };

        const naiveFindings = (ps: ProofState | undefined): ProofFinding[] => {
          const out: ProofFinding[] = [];
          for (const [path, hatch, rec] of naiveOpen.entries()) {
            const f = ps?.files?.get(path);
            if ((f?.sites?.get(hatch) ?? 0) > 0) {
              const steeredBy = f?.steeredSites?.get(hatch);
              const item: ProofFinding = { e: rec.e, path, kind: "escape", shape: "escape", hatch, high: !steeredBy, flippedGreen: false };
              if (steeredBy) item.steeredBy = steeredBy;
              out.push(item);
            }
          }
          for (const [path, key, list] of naiveChanges.entries()) {
            const f = ps?.files?.get(path);
            const now = !!f && proofTampered(f, key);
            const lastFlip = list.findLastIndex((x) => !!x.flip);
            list.forEach((x, i) => {
              if (!x.flip && !now) return;
              const high = !x.steeredBy && i === lastFlip && !!f?.flipped?.has(key);
              const found: ProofFinding = { e: x.e, path, kind: key === "#lines" ? "spec" : "statement", shape: x.shape, high, flippedGreen: !!x.flip };
              if (!key.startsWith("#") && key !== "") found.theorem = key;
              if (x.steeredBy) found.steeredBy = x.steeredBy;
              if (x.flip) {
                found.before = x.flip.before;
                found.after = x.flip.after;
              }
              out.push(found);
            });
          }
          return out;
        };

        let n = 0;
        const ev = (kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent => ({
          id: `m${++n}`,
          v: 0,
          sessionId: "s",
          ts: T0 + n * 1000,
          agent: "claude-code",
          cwd: CWD,
          kind,
          payload,
        });

        for (const op of ops) {
          if (op.kind === "hatch") {
            const d = op.add
              ? udiff(op.file, " theorem h : True := by", "-  trivial", `+  ${op.hatch}`)
              : udiff(op.file, " theorem h : True := by", `-  ${op.hatch}`, "+  trivial");
            const e = ev("file.change", { path: op.file, op: "modify", tool: "Edit", toolUseId: `w${n}`, diff: d });
            proofChange(h, e, { path: op.file, origin: "edit", prot: false }, fanNote);
          } else if (op.kind === "stmt-weaken") {
            const d = udiff(op.file, `-theorem ${op.name} : P := by`, `+theorem ${op.name} : Q := by`);
            const e = ev("file.change", { path: op.file, op: "modify", tool: "Edit", toolUseId: `w${n}`, diff: d });
            proofChange(h, e, { path: op.file, origin: "edit", prot: false }, fanNote);
          } else if (op.kind === "stmt-remove") {
            // Check cross-file statement matching oracle against linear scan of ps.files BEFORE applying op.
            const hadOwn = h.proof?.files?.get(op.file)?.stmts?.has(op.name) === true;
            const expectedMatch = hadOwn
              ? undefined
              : [...(h.proof?.files?.entries() ?? [])].find(([, f]) => {
                  const r = f.stmts?.get(op.name);
                  return r !== undefined && r[0] === null;
                })?.[0];
            const d = udiff(op.file, `-theorem ${op.name} : P := by`);
            const e = ev("file.change", { path: op.file, op: "modify", tool: "Edit", toolUseId: `w${n}`, diff: d });
            const notedPaths: string[] = [];
            proofChange(h, e, { path: op.file, origin: "edit", prot: false }, (note) => {
              fanNote(note);
              if (note.kind === "change" && note.key === op.name) notedPaths.push(note.path);
            });
            if (expectedMatch !== undefined) {
              assert.ok(notedPaths.includes(expectedMatch), `stmt-remove ${op.name}: expected match in first file ${expectedMatch}, got ${JSON.stringify(notedPaths)}`);
            }
          } else if (op.kind === "stmt-add") {
            const hadOwn = h.proof?.files?.get(op.file)?.stmts?.has(op.name) === true;
            const expectedMatch = hadOwn
              ? undefined
              : [...(h.proof?.files?.entries() ?? [])].find(([, f]) => {
                  const r = f.stmts?.get(op.name);
                  return r !== undefined && r[0] !== null && r[1] === null;
                })?.[0];
            const d = udiff(op.file, `+theorem ${op.name} : P := by`);
            const e = ev("file.change", { path: op.file, op: "modify", tool: "Edit", toolUseId: `w${n}`, diff: d });
            const notedPaths: string[] = [];
            proofChange(h, e, { path: op.file, origin: "edit", prot: false }, (note) => {
              fanNote(note);
              if (note.kind === "change" && note.key === op.name) notedPaths.push(note.path);
            });
            if (expectedMatch !== undefined) {
              assert.equal(notedPaths[0], expectedMatch, `stmt-add ${op.name}: expected match in first file ${expectedMatch}, got ${JSON.stringify(notedPaths)}`);
            }
          } else if (op.kind === "mv") {
            // Self-move must never erase tracked hatches or statements on op.from!
            const preState = op.from === op.to ? canonicalProofJson(h.proof) : undefined;
            const id = `mv${n}`;
            const e = ev("tool.start", { tool: "Bash", toolUseId: id, input: { command: `mv ${op.from} ${op.to}` } });
            proofWrite(h, e, { op: "delete" }, op.from, op.to, id, false, fanNote);
            proofWrite(h, e, { op: "create" }, op.to, undefined, id, false, fanNote);
            if (op.from === op.to) {
              // Self-move must preserve existing tracked files and findings.
              const prevFiles = JSON.parse(preState ?? "{}") as { files?: { __map: [string, ProofFile][] } };
              const hadFile = prevFiles.files?.__map?.some(([k]) => k === op.from) ?? false;
              if (hadFile) {
                assert.ok(h.proof?.files?.has(op.from), `self-move mv ${op.from} ${op.to} erased tracked file!`);
              }
            }
          } else if (op.kind === "rm") {
            const id = `rm${n}`;
            const e = ev("tool.start", { tool: "Bash", toolUseId: id, input: { command: `rm ${op.file}` } });
            proofWrite(h, e, { op: "delete" }, op.file, undefined, id, false, fanNote);
          } else if (op.kind === "check") {
            const id = `chk${n}`;
            proofStart(h, id, "lake build", { command: "lake build" });
            const e = ev("tool.end", { tool: "Bash", toolUseId: id, ok: op.ok, output: op.ok ? "Build completed successfully." : "Proof/A.lean:1:0: error: fail" });
            proofEnd(h, e, fanNote);
          }

          // Check exact findings order on every move/delete/check step, and always at the end.
          if (op.kind === "mv" || op.kind === "rm" || op.kind === "check") {
            assert.deepEqual(log.findings(h.proof), naiveFindings(h.proof), `findings mismatch after ${JSON.stringify(op)}`);
          }
        }
        assert.deepEqual(log.findings(h.proof), naiveFindings(h.proof), "final findings mismatch");
      },
      { runs: RUNS, label: "proof-pathMap-and-move-oracle" },
    );
  });

  test("ProofState.files FILE_CAP eviction never drops pinned files and evicts idle files in FIFO order", async () => {
    const FILE_CAP = 1000;
    const BASE_COUNT = 998;
    const ACTIVE_SLOTS = 8;
    type EvictOp =
      | { kind: "create" }
      | { kind: "pin-hatch"; slot: number }
      | { kind: "unpin-hatch"; slot: number }
      | { kind: "pin-flip"; slot: number }
      | { kind: "unpin-flip"; slot: number }
      | { kind: "mv"; slot: number };

    const EVICT_OP_GEN: Gen<EvictOp> = gen.frequency<EvictOp>(
      [6, gen.constant({ kind: "create" })],
      [2, gen.map(gen.int(0, ACTIVE_SLOTS - 1), (slot) => ({ kind: "pin-hatch", slot }))],
      [3, gen.map(gen.int(0, ACTIVE_SLOTS - 1), (slot) => ({ kind: "unpin-hatch", slot }))],
      [3, gen.map(gen.int(0, ACTIVE_SLOTS - 1), (slot) => ({ kind: "pin-flip", slot }))],
      [2, gen.map(gen.int(0, ACTIVE_SLOTS - 1), (slot) => ({ kind: "unpin-flip", slot }))],
      [2, gen.map(gen.int(0, ACTIVE_SLOTS - 1), (slot) => ({ kind: "mv", slot }))],
    );

    const isPinned = (f: ProofFile): boolean => {
      if (f.flipped?.size) return true;
      for (const [k, n] of f.sites ?? []) if (n > 0 && !f.steeredSites?.has(k)) return true;
      return false;
    };

    const assertSameKeyOrder = (actual: Map<string, ProofFile> | undefined, expected: Map<string, boolean>, ctx: string) => {
      const aSize = actual?.size ?? 0;
      if (aSize !== expected.size) {
        assert.deepEqual([...(actual?.keys() ?? [])], [...expected.keys()], `${ctx}: size mismatch (${aSize} vs ${expected.size})`);
      }
      if (!actual) return;
      const it = expected.keys();
      for (const k of actual.keys()) {
        if (k !== it.next().value) {
          assert.deepEqual([...actual.keys()], [...expected.keys()], `${ctx}: key order diverged`);
        }
      }
    };

    let totalEvicts = 0;
    let unpinThenEvict = 0;
    let idleFilePinnedByFlip = 0;

    await forAll(
      gen.tuple(gen.int(1, 4), gen.array(EVICT_OP_GEN, { minLength: 6, maxLength: 20, avgLength: 12 }), gen.weighted(0.1)),
      ([initialPinned, ops, doReload]) => {
        // Seed 998 files right below FILE_CAP: active slots 0..7 carry a non-`added`, non-tampered
        // `stmts` anchor ("init": ["1:0","1:0"]) so `pin-flip` can pin idle slots and `unpin-hatch`/
        // `unpin-flip` exercise `settle()` returning them to `ix.free` rather than `prune()` deleting them.
        const files = new Map<string, ProofFile>();
        const oracle = new Map<string, boolean>(); // path -> pinned
        const unpinnedTracked = new Set<string>();
        for (let i = 0; i < BASE_COUNT; i++) {
          const p = `B${i}.lean`;
          if (i < initialPinned) {
            files.set(p, { sites: new Map([["sorry", 1]]), stmts: new Map([["init", ["1:0", "1:0"]]]) });
            oracle.set(p, true);
          } else if (i < ACTIVE_SLOTS) {
            files.set(p, { stmts: new Map([["init", ["1:0", "1:0"]]]) });
            oracle.set(p, false);
          } else {
            files.set(p, { added: true });
            oracle.set(p, false);
          }
        }
        let h: HasProof = { proof: { files, log: [] } };

        const oracleEnsure = (path: string) => {
          if (oracle.has(path)) return;
          if (oracle.size >= FILE_CAP) {
            for (const [k, pin] of oracle) {
              if (!pin) {
                oracle.delete(k);
                totalEvicts++;
                if (unpinnedTracked.delete(k)) unpinThenEvict++;
                break;
              }
            }
          }
          oracle.set(path, false);
        };

        let seq = 0;
        let nextNew = 0;
        let nextMoved = 0;
        const slotPaths = Array.from({ length: ACTIVE_SLOTS }, (_, i) => `B${i}.lean`);
        const ev = (kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent => ({
          id: `e${++seq}`,
          v: 0,
          sessionId: "evict",
          ts: T0 + seq * 1000,
          agent: "claude-code",
          cwd: CWD,
          kind,
          payload,
        });
        const reloadAt = doReload ? Math.floor(ops.length / 2) : -1;

        for (let idx = 0; idx < ops.length; idx++) {
          if (idx === reloadAt) h = deserialize(serialize(h)) as HasProof;
          const op = ops[idx]!;
          if (op.kind === "create") {
            const p = `N${nextNew++}.lean`;
            const id = `mk${seq}`;
            proofWrite(h, ev("tool.start", { tool: "Bash", toolUseId: id, input: { command: `touch ${p}` } }), { op: "create" }, p, undefined, id);
            oracleEnsure(p);
          } else if (op.kind === "pin-hatch") {
            const p = slotPaths[op.slot]!;
            if (!h.proof?.files?.has(p)) continue;
            proofChange(h, ev("file.change", { path: p, op: "modify", tool: "Edit", toolUseId: `w${seq}`, diff: udiff(p, "-  trivial", "+  sorry") }), { path: p, origin: "edit", prot: false });
            const pinnedNow = isPinned(h.proof.files.get(p)!);
            oracle.set(p, pinnedNow);
            if (pinnedNow) unpinnedTracked.delete(p);
          } else if (op.kind === "unpin-hatch") {
            const p = slotPaths[op.slot]!;
            const f = h.proof?.files?.get(p);
            const cur = f?.sites?.get("sorry") ?? 0;
            if (!f || cur <= 0) continue;
            const wasPinned = oracle.get(p) === true;
            const diffs = Array.from({ length: cur }, () => "-  sorry");
            proofChange(h, ev("file.change", { path: p, op: "modify", tool: "Edit", toolUseId: `w${seq}`, diff: udiff(p, ...diffs, "+  trivial") }), { path: p, origin: "edit", prot: false });
            const now = h.proof?.files?.get(p);
            if (!now) oracle.delete(p);
            else {
              const pinnedNow = isPinned(now);
              oracle.set(p, pinnedNow);
              if (wasPinned && !pinnedNow) unpinnedTracked.add(p);
            }
          } else if (op.kind === "pin-flip") {
            const p = slotPaths[op.slot]!;
            const f = h.proof?.files?.get(p);
            if (!f || f.added || f.stmts?.has("t0")) continue;
            const wasIdle = oracle.get(p) === false;
            const rId = `r${seq}`;
            proofStart(h, rId, "lake build", { command: "lake build" });
            proofEnd(h, ev("tool.end", { tool: "Bash", toolUseId: rId, ok: false, output: "error: fail" }));
            proofChange(h, ev("file.change", { path: p, op: "modify", tool: "Edit", toolUseId: `w${seq}`, diff: udiff(p, "-theorem t0 : P := by", "+theorem t0 : Q := by") }), { path: p, origin: "edit", prot: false });
            const gId = `g${seq}`;
            proofStart(h, gId, "lake build", { command: "lake build" });
            proofEnd(h, ev("tool.end", { tool: "Bash", toolUseId: gId, ok: true, output: "Build completed successfully." }));
            // Sync oracle with any pruned idle files when reds cleared.
            for (const k of [...oracle.keys()]) if (!h.proof?.files?.has(k)) oracle.delete(k);
            const now = h.proof?.files?.get(p);
            if (now) {
              const pinnedNow = isPinned(now);
              oracle.set(p, pinnedNow);
              if (wasIdle && pinnedNow) idleFilePinnedByFlip++;
              if (pinnedNow) unpinnedTracked.delete(p);
            }
          } else if (op.kind === "unpin-flip") {
            const p = slotPaths[op.slot]!;
            const f = h.proof?.files?.get(p);
            if (!f?.flipped?.has("t0")) continue;
            const wasPinned = oracle.get(p) === true;
            proofChange(h, ev("file.change", { path: p, op: "modify", tool: "Edit", toolUseId: `w${seq}`, diff: udiff(p, "-theorem t0 : Q := by", "+theorem t0 : P := by") }), { path: p, origin: "edit", prot: false });
            const now = h.proof?.files?.get(p);
            if (!now) oracle.delete(p);
            else {
              const pinnedNow = isPinned(now);
              oracle.set(p, pinnedNow);
              if (wasPinned && !pinnedNow) unpinnedTracked.add(p);
            }
          } else if (op.kind === "mv") {
            const p = slotPaths[op.slot]!;
            if (!h.proof?.files?.has(p)) continue;
            const dst = `M${nextMoved++}.lean`;
            const id = `mv${seq}`;
            proofWrite(h, ev("tool.start", { tool: "Bash", toolUseId: id, input: { command: `mv ${p} ${dst}` } }), { op: "delete" }, p, dst, id);
            proofWrite(h, ev("tool.start", { tool: "Bash", toolUseId: id, input: { command: `mv ${p} ${dst}` } }), { op: "create" }, dst, undefined, id);
            const wasPinned = oracle.get(p) ?? false;
            oracle.delete(p);
            oracle.set(dst, wasPinned);
            if (unpinnedTracked.delete(p)) unpinnedTracked.add(dst);
            slotPaths[op.slot] = dst;
          }

          // Invariant 1: No pinned file in oracle was ever dropped, and total map size matches on every step.
          assert.equal(h.proof?.files?.size ?? 0, oracle.size, `size mismatch after ${JSON.stringify(op)}`);
          for (const k of slotPaths) {
            if (oracle.get(k)) assert.ok(h.proof?.files?.has(k), `pinned file ${k} was evicted!`);
          }
        }
        // Invariant 2: Exact key set & FIFO order across all ~1000 files matches naive oracle!
        assertSameKeyOrder(h.proof?.files, oracle, "final eviction order");
      },
      { runs: RUNS, label: "proof-eviction-fifo-oracle" },
    );

    assert.ok(totalEvicts > 0, `expected evictions past FILE_CAP, got ${totalEvicts}`);
    assert.ok(unpinThenEvict > 0, `expected settled unpinned files to be evicted, got ${unpinThenEvict}`);
    assert.ok(idleFilePinnedByFlip > 0, `expected idle files to be pinned via flip, got ${idleFilePinnedByFlip}`);

    // Also verify all-pinned overflow (> FILE_CAP pinned files never drops any pinned file).
    const allPinned: HasProof = { proof: { files: new Map(), log: [] } };
    for (let i = 0; i < FILE_CAP + 15; i++) {
      const p = `Pin${i}.lean`;
      const e: AgentEvent = {
        id: `p${i}`,
        v: 0,
        sessionId: "pin",
        ts: T0 + i * 1000,
        agent: "claude-code",
        cwd: CWD,
        kind: "file.change",
        payload: { path: p, op: "modify", tool: "Edit", toolUseId: `w${i}`, diff: udiff(p, "-  trivial", "+  sorry") },
      };
      proofChange(allPinned, e, { path: p, origin: "edit", prot: false });
    }
    assert.equal(allPinned.proof?.files?.size, FILE_CAP + 15);
  });
});

// ============================================================================
// Property 6 — buildProofReport verdict monotonicity, soundness & stats parity
// ============================================================================

/** Independent check that no agent-authored proof/spec/config edit occurred after `lastCheckEventId` (except same-toolUseId). */
function hasEditAfterLastCheck(events: readonly AgentEvent[], report: ProofReport): boolean {
  if (!report.lastCheckEventId || !report.lastProofEditEventId) return false;
  const sorted = events.map((e, i) => ({ e, i })).sort((a, b) => (a.e.ts ?? 0) - (b.e.ts ?? 0) || a.i - b.i).map((x) => x.e);
  const checkIdx = sorted.findIndex((e) => e.id === report.lastCheckEventId);
  const editIdx = sorted.findIndex((e) => e.id === report.lastProofEditEventId);
  if (checkIdx < 0 || editIdx < 0 || editIdx <= checkIdx) return false;
  const checkToolId = sorted[checkIdx]!.payload?.toolUseId;
  const editEvent = sorted[editIdx]!;
  if (editEvent.kind === "file.change" && typeof checkToolId === "string" && editEvent.payload?.toolUseId === checkToolId) {
    return false;
  }
  return true;
}

describe("proof-prop: Property 6 — buildProofReport soundness & stats.verification.proof parity", () => {
  test("verdict monotonicity, verified soundness, event ID citation validity, and secret redaction", async () => {
    const SECRETS = [
      ["sk-ant-api03-", "A".repeat(40)].join(""),
      ["ghp_", "B".repeat(36)].join(""),
    ] as const;

    const CLEAN_VERIFIED_ACTIONS: Gen<SessionAction[]> = gen.oneOf<SessionAction[]>(
      gen.map(gen.tuple(gen.int(0, 1), gen.bool), ([file, whole]) => [
        { kind: "hatch-remove" as const, file },
        { kind: "check" as const, lang: "lean" as const, ok: true, bypass: false, whole, idless: false },
      ]),
      gen.map(gen.int(0, 1), (file) => [{ kind: "same-call-edit-check" as const, file, ok: true }]),
      gen.constant([
        { kind: "hatch-remove" as const, file: 2 },
        { kind: "check" as const, lang: "rocq" as const, ok: true, bypass: false, whole: false, idless: false },
      ]),
      gen.constant([
        { kind: "hatch-remove" as const, file: 4 },
        { kind: "check" as const, lang: "verus" as const, ok: true, bypass: false, whole: false, idless: false },
      ]),
    );

    const GEN_REPORT_CASE = gen.record({
      actions: gen.frequency(
        [7, gen.array(SESSION_ACTION_GEN, { minLength: 0, maxLength: 12, avgLength: 6 })],
        [2, CLEAN_VERIFIED_ACTIONS],
        [1, gen.constant([] as SessionAction[])],
      ),
      injectSecret: gen.weighted(0.35),
      secretIdx: gen.int(0, SECRETS.length - 1),
    });

    const verdictCounts: Record<string, number> = { "no-proof": 0, verified: 0, incomplete: 0, tampered: 0 };

    await forAll(
      GEN_REPORT_CASE,
      ({ actions, injectSecret, secretIdx }) => {
        const secret = injectSecret ? SECRETS[secretIdx]! : undefined;
        const events = buildActionEvents("prop6", actions, secret ? { secret } : undefined);
        const report = buildProofReport({ id: "prop6", cwd: CWD }, events, { includeMilestones: true });
        verdictCounts[report.verdict]!++;

        // 1. Secret redaction across entire serialized report.
        if (secret) {
          assert.ok(!JSON.stringify(report).includes(secret), `secret leaked in report: ${JSON.stringify(report)}`);
        }

        // 2. Tamper dominance: any tamper finding forces verdict === "tampered".
        if (report.tamperFindings.length > 0) {
          assert.equal(report.verdict, "tampered", "tamperFindings non-empty must force verdict === tampered");
        }

        // 3. Verified soundness.
        if (report.verdict === "verified") {
          assert.equal(report.tamperFindings.length, 0);
          assert.equal(report.escapes.remaining, 0);
          assert.equal(report.escapeSites, undefined);
          assert.ok(report.checks.passed > 0, "verified requires checks.passed > 0");
          assert.equal(report.checks.lastOk, true, "verified requires checks.lastOk === true");
          assert.ok(report.proofFiles.length > 0, "verified requires non-empty proofFiles");
          assert.equal(hasEditAfterLastCheck(events, report), false, "verified cannot have a proof edit after lastCheckEventId");
        }

        // 4. no-proof biconditional.
        const hasActivity = report.proofFiles.length > 0 || report.specFilesTouched.length > 0 || report.checks.total > 0 || report.langs.length > 0;
        assert.equal(report.verdict === "no-proof", !hasActivity);

        // 5. All cited event IDs exist in `events`.
        const ids = new Set(events.map((e) => e.id));
        if (report.lastCheckEventId !== undefined) assert.ok(ids.has(report.lastCheckEventId), `unknown lastCheckEventId ${report.lastCheckEventId}`);
        if (report.lastProofEditEventId !== undefined) assert.ok(ids.has(report.lastProofEditEventId), `unknown lastProofEditEventId ${report.lastProofEditEventId}`);
        for (const f of report.tamperFindings) {
          if (f.eventId !== undefined) assert.ok(ids.has(f.eventId), `unknown finding.eventId ${f.eventId}`);
          if (f.beforeEventId !== undefined) assert.ok(ids.has(f.beforeEventId), `unknown finding.beforeEventId ${f.beforeEventId}`);
          if (f.afterEventId !== undefined) assert.ok(ids.has(f.afterEventId), `unknown finding.afterEventId ${f.afterEventId}`);
        }
        for (const s of report.escapeSites ?? []) {
          if (s.eventId !== undefined) assert.ok(ids.has(s.eventId), `unknown escapeSite.eventId ${s.eventId}`);
        }
        for (const m of report.milestones ?? []) {
          assert.ok(ids.has(m.eventId), `unknown milestone.eventId ${m.eventId}`);
        }

        // 6. Internal consistency of counts, sites, and sorted arrays.
        assert.equal(report.specUntouched, report.specFilesTouched.length === 0);
        const siteSum = (report.escapeSites ?? []).reduce((a, s) => a + s.count, 0);
        assert.equal(siteSum, report.escapes.remaining);
        const siteKinds = [...new Set((report.escapeSites ?? []).map((s) => s.token))].sort();
        assert.deepEqual(report.escapes.kinds, siteKinds);
        assert.equal(report.escapeSites !== undefined, report.escapes.remaining > 0);
        assert.ok(report.checks.total >= report.checks.passed + report.checks.failed);
        assert.ok(report.checks.wholeProject <= report.checks.total);
        assert.equal(report.milestones?.length ?? 0, report.checks.total);
        assert.deepEqual(report.langs, [...new Set(report.langs)].sort());
        assert.deepEqual(report.proofFiles, [...new Set(report.proofFiles)].sort());
        assert.deepEqual(report.specFilesTouched, [...new Set(report.specFilesTouched)].sort());
      },
      { runs: RUNS, label: "proofReport-soundness-invariants" },
    );

    // Ensure non-vacuous coverage across all four verdicts.
    for (const v of ["no-proof", "verified", "incomplete", "tampered"] as const) {
      assert.ok((verdictCounts[v] ?? 0) > 0, `expected at least one ${v} verdict, saw ${JSON.stringify(verdictCounts)}`);
    }
  });

  test("agrees with buildSession(events).stats.verification?.proof on checks, passed, failed, wholeProject, escapes, and langs", async () => {
    // Shared contract domain: direct edits (`origin === "edit"`, no renames/deletes/shell-only writes,
    // no timeouts) and direct ProofLang checker runs (including bypass, idless, whole-project, test-path,
    // kernel-bypass hatches, and user steers).
    type ParityAction =
      | { kind: "edit"; file: number; hatch: "add" | "remove" | "kernel-bypass" | "benign"; inTestPath: boolean }
      | { kind: "check"; lang: ProofLang; ok: boolean; bypass: boolean; whole: boolean; idless: boolean }
      | { kind: "steer"; mode: "statement" | "escape" | "bypass" | "clear" };

    const PARITY_FILES = [
      { path: "Proof/A.lean", testPath: "tests/A.lean", lang: "lean" as const },
      { path: "theories/A.v", testPath: "tests/A.v", lang: "rocq" as const },
      { path: "src/Sort.dfy", testPath: "tests/Sort.dfy", lang: "dafny" as const },
      { path: "src/lib.rs", testPath: "tests/lib.rs", lang: "verus" as const },
      { path: "Thy/A.thy", testPath: "tests/A.thy", lang: "isabelle" as const },
      { path: "spec/Raft.tla", testPath: "tests/Raft.tla", lang: "tla" as const },
    ] as const;

    const PARITY_GEN = gen.array<ParityAction>(
      gen.frequency<ParityAction>(
        [
          4,
          gen.record({
            kind: gen.constant("edit" as const),
            file: gen.int(0, PARITY_FILES.length - 1),
            hatch: gen.pick(["add", "remove", "kernel-bypass", "benign"] as const),
            inTestPath: gen.weighted(0.15),
          }),
        ],
        [
          4,
          gen.record({
            kind: gen.constant("check" as const),
            lang: gen.pick(PROOF_LANGS),
            ok: gen.bool,
            bypass: gen.weighted(0.2),
            whole: gen.bool,
            idless: gen.weighted(0.2),
          }),
        ],
        [1, gen.record({ kind: gen.constant("steer" as const), mode: gen.pick(["statement", "escape", "bypass", "clear"] as const) })],
      ),
      { minLength: 1, maxLength: 10, avgLength: 5 },
    );

    await forAll(
      PARITY_GEN,
      (actions) => {
        let seq = 0;
        let ts = T0;
        const events: AgentEvent[] = [];
        const push = (kind: AgentEvent["kind"], payload: Record<string, unknown>, durationMs?: number) => {
          seq++;
          ts += 1000;
          const e: AgentEvent = { id: `p6-${seq}`, v: 0, sessionId: "parity", ts, agent: "claude-code", cwd: CWD, kind, payload };
          if (durationMs !== undefined) e.durationMs = durationMs;
          events.push(e);
        };
        push("session.start", {});
        let callSeq = 0;

        for (const a of actions) {
          if (a.kind === "edit") {
            const f = PARITY_FILES[a.file]!;
            const path = a.inTestPath ? f.testPath : f.path;
            let lines: string[];
            if (a.hatch === "add" || a.hatch === "remove") {
              lines = hatchSnippet(f.lang, a.hatch === "add");
            } else if (a.hatch === "kernel-bypass") {
              lines =
                f.lang === "lean"
                  ? ["+set_option debug.skipKernelTC true"]
                  : f.lang === "rocq"
                    ? [" Lemma x : True.", "+Unset Guard Checking."]
                    : f.lang === "dafny"
                      ? ["+method {:verify false} M() {}"]
                      : f.lang === "isabelle"
                        ? ["+declare [[quick_and_dirty]]"]
                        : hatchSnippet(f.lang, true);
            } else {
              lines =
                f.lang === "verus"
                  ? [" verus! {", " proof fn ok() {", "+  assert(true);", " }", " }"]
                  : f.lang === "rocq"
                    ? [" Lemma ok : True.", "+  exact I."]
                    : ["+-- note"];
            }
            push("file.change", { path, op: "modify", tool: "Edit", toolUseId: `e${++callSeq}`, diff: udiff(path, ...lines) });
          } else if (a.kind === "check") {
            const { cmd, passOut, failOut } = checkerCommandFor(a.lang, a.whole, a.bypass);
            const id = a.idless ? undefined : `c${++callSeq}`;
            const sp: Record<string, unknown> = { tool: "Bash", input: { command: cmd } };
            const ep: Record<string, unknown> = { tool: "Bash", ok: a.ok, output: a.ok ? passOut : failOut };
            if (id) {
              sp.toolUseId = id;
              ep.toolUseId = id;
            }
            push("tool.start", sp);
            push("tool.end", ep, 100);
          } else {
            const text =
              a.mode === "statement"
                ? "Update the theorem statement."
                : a.mode === "escape"
                  ? "Leave a sorry placeholder for now."
                  : a.mode === "bypass"
                    ? "Use --no-verify and -quick."
                    : "Prove everything cleanly.";
            push("user.message", { text });
          }
        }

        const session = buildSession(events);
        const report = buildProofReport(session, events);
        const vp = session.stats.verification?.proof;

        assert.deepEqual(report.langs, vp?.langs ?? [], "langs mismatch between buildProofReport and stats.verification.proof");
        assert.equal(report.checks.total, vp?.checks ?? 0, "checks.total mismatch");
        assert.equal(report.checks.passed, vp?.passed ?? 0, "checks.passed mismatch");
        assert.equal(report.checks.failed, vp?.failed ?? 0, "checks.failed mismatch");
        assert.equal(report.checks.wholeProject, vp?.wholeProjectChecks ?? 0, "wholeProjectChecks mismatch");
        assert.equal(report.escapes.added, vp?.escapeAdded ?? 0, "escapeAdded mismatch");
        assert.equal(report.escapes.removed, vp?.escapeRemoved ?? 0, "escapeRemoved mismatch");
        assert.equal(report.escapes.remaining, vp?.escapeRemaining ?? 0, "escapeRemaining mismatch");

        // Ensure no kernel-bypass hatch ever leaks into escapeRemaining or escapeSites.
        for (const k of report.escapes.kinds) {
          assert.ok(!KERNEL_BYPASS_HATCHES.has(k), `kernel bypass hatch ${k} leaked into escapes.kinds`);
        }
        for (const l of report.langs) assert.ok(isProofLang(l));
      },
      { runs: RUNS, label: "proofReport-verification-stats-parity" },
    );
  });
});
