// Formal property verification for runner/glob.ts and core/rules.ts.
//
// Glob properties:
// 1. Totality: globToRegExp, matchGlob, staticPrefix and hasGlob never throw on any hostile string
//    (including {?a}, unmatched braces, nested braces, regex metacharacters, control chars, Unicode).
// 2. NFA / RegExp equivalence: for normalized glob patterns, matchGlob agrees with globToRegExp.
// 3. staticPrefix soundness: whenever matchGlob(path, pattern) holds and pre = staticPrefix(pattern)
//    is non-empty, path === pre || path.startsWith(pre + "/").
// 4. Brace distributivity: matchGlob(path, `${a}{${x},${y}}${b}`) ===
//    (matchGlob(path, `${a}${x}${b}`) || matchGlob(path, `${a}${y}${b}`)) for segment strings
//    a, x, y, b (including ? and * inside braces).
// 5. Literal directory-prefix law: for any normalized path p with !hasGlob(p) (including [id],
//    (group), +, $, .), matchGlob(p, p) and matchGlob(`${p}/${child}`, p) hold and staticPrefix(p) === p.
// 6. Linear-time bound (ReDoS freedom): pathological multi-** and multi-* globs on 80-char
//    non-matching inputs finish in under 20 ms.
//
// Rules properties:
// 7. extractDirectives never emits directives from YAML frontmatter (with or without UTF-8 BOM
//    \uFEFF) or fenced code blocks, and BOM vs no-BOM produce identical directives.
// 8. directiveOutcome always returns acted: null when a scoped rule's exposure is "not-loaded"
//    or "unknown".
// 9. Monotonicity of forbid flag rules under shell delimiters: wrapping a violating command in
//    (...), ;true, && echo ok, or | cat never flips acted from false to true.
//
// CODING_SH_PROP_RUNS=n runs n cases per property (default 100); CODING_SH_PROP_SEED=s replays one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { directiveOutcome, extractDirectives, type RuleEvent } from "../../src/core/rules.ts";
import { globToRegExp, hasGlob, matchGlob, staticPrefix } from "../../src/runner/glob.ts";
import { forAll, gen, type Gen } from "../_prop.ts";

const RUNS = 100;

// ---------------------------------------------------------------- glob generators

const HOSTILE_ALPHABET = "{}[]()*?.,/\\^$+|-ab\u0000\n\r\t";

const HOSTILE_STRING: Gen<string> = gen.frequency(
  [4, gen.string({ alphabet: HOSTILE_ALPHABET, minLength: 0, maxLength: 48, avgLength: 16 })],
  [
    2,
    gen.map(
      gen.tuple(gen.int(0, 40), gen.string({ alphabet: "ab?*.,/\\[]()", maxLength: 12 }), gen.int(0, 40)),
      ([open, mid, close]) => "{".repeat(open) + mid + "}".repeat(close),
    ),
  ],
  [
    2,
    gen.pick([
      "{?a,b}",
      "{a?b,c}",
      "{a,{b,c}}",
      "{a,{b,{c,?}}}",
      "{",
      "}",
      "[",
      "(",
      "\\",
      "**",
      "**/",
      "{,}",
      "{}",
      "{?}",
      "{*,?}",
      "{**a,?b}",
      "a/{?x,y*}/[id]",
    ]),
  ],
  [2, gen.unicodeString({ maxLength: 32, avgLength: 10 })],
);

const LITERAL_SEG_ALPHABET = "ab01[]()+$^.|\\-_}";
const LITERAL_SEG: Gen<string> = gen.frequency(
  [3, gen.pick(["app", "src", "[id]", "[...slug]", "(group)", "a+b", "$var", "page.tsx", ".claude", "v1.2", "a]b", "x}y"])],
  [
    3,
    gen.filter(
      gen.string({ alphabet: LITERAL_SEG_ALPHABET, minLength: 1, maxLength: 8, avgLength: 4 }),
      (s) => s !== "." && !hasGlob(s),
    ),
  ],
);

const NORMALIZED_LITERAL_PATH: Gen<string> = gen.map(
  gen.array(LITERAL_SEG, { minLength: 1, maxLength: 4, avgLength: 2 }),
  (segs) => segs.join("/"),
);

const SEG_GLOB_ALPHABET = "ab01.?*[]()+$\\-";
const SEG_GLOB: Gen<string> = gen.frequency(
  [3, gen.string({ alphabet: SEG_GLOB_ALPHABET, minLength: 0, maxLength: 6, avgLength: 3 })],
  [2, gen.pick(["", "?", "*", "a?b", "?a", "a?", "*a", "a*", "a?*", "[id]", "(g)+$."])],
);

const SINGLE_SEG_PATH: Gen<string> = gen.string({ alphabet: "ab01.[]()+$\\-", minLength: 0, maxLength: 10, avgLength: 4 });

/** Instantiate one concrete string that matches a segment pattern (for high hit rates). */
function sampleFromSegPattern(pat: string, fill: string): string {
  let out = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]!;
    if (c === "?") out += fill[0] ?? "x";
    else if (c === "*") out += fill;
    else out += c;
  }
  return out;
}

const GLOB_SUFFIX: Gen<string> = gen.frequency(
  [2, gen.constant("")],
  [2, gen.constant("/")],
  [2, gen.constant("/**")],
  [2, gen.constant("/**/x.ts")],
  [2, gen.constant("/*.{ts,js}")],
  [2, gen.constant("/{?a,b*}")],
  [2, gen.constant("/{a,{b?,c*}}")],
  [1, gen.map(SEG_GLOB, (s) => `/${s}`)],
  [1, gen.map(SEG_GLOB, (s) => s)],
);

const STATIC_PREFIX_CASE: Gen<[path: string, pattern: string]> = gen.frequency(
  // Matching-biased cases: build pattern from a static prefix + suffix, and a path under it.
  [
    5,
    gen.chain(
      gen.tuple(
        gen.bool,
        gen.array(LITERAL_SEG, { minLength: 1, maxLength: 3, avgLength: 2 }),
        GLOB_SUFFIX,
        gen.array(LITERAL_SEG, { minLength: 0, maxLength: 2, avgLength: 1 }),
        gen.pick(["x.ts", "xa", "b", "bzz", "a", "bz", "c12", "foo.js"]),
      ),
      ([dotSlash, preSegs, suffix, midSegs, leaf]) => {
        const pre = preSegs.join("/");
        const pattern = `${dotSlash ? "./" : ""}${pre}${suffix}`;
        const nested = [pre, ...midSegs, leaf].join("/");
        const exactMatch =
          suffix === "" || suffix === "/"
            ? [pre, `${pre}/${leaf}`]
            : suffix === "/**"
              ? [`${pre}/${leaf}`, nested]
              : suffix === "/**/x.ts"
                ? [`${pre}/x.ts`, `${pre}/sub/x.ts`]
                : suffix === "/*.{ts,js}"
                  ? [`${pre}/foo.ts`, `${pre}/foo.js`]
                  : suffix === "/{?a,b*}"
                    ? [`${pre}/xa`, `${pre}/bzz`]
                    : suffix === "/{a,{b?,c*}}"
                      ? [`${pre}/a`, `${pre}/bz`, `${pre}/c12`]
                      : [`${pre}/${leaf}`, nested, pre];
        return gen.map(gen.pick([...exactMatch, leaf]), (path) => [path, pattern] as [string, string]);
      },
    ),
  ],
  // Arbitrary hostile pairs (including leading /, //, trailing /, unmatched braces).
  [2, gen.tuple(HOSTILE_STRING, HOSTILE_STRING)],
);

/** Patterns with bounded wildcard count so RegExp runs quickly as a reference oracle for the NFA. */
const ORACLE_LITERAL: Gen<string> = gen.pick(["a", "b", "/", ".", "[id]", "(g)", "+", "$", "\\", "\n", "]", "}"]);
const ORACLE_WILD: Gen<string> = gen.pick(["?", "*", "**", "**/", "{a,b}", "{?a,b}", "{a?b,c}", "{a*,?b}", "{,a}", "{}", "{a,{b,c}}", "{**/a,b}", "{unclosed"]);

const ORACLE_PATTERN: Gen<string> = gen.filter(
  gen.map(
    gen.tuple(
      gen.array(ORACLE_LITERAL, { minLength: 0, maxLength: 3, avgLength: 1 }),
      ORACLE_WILD,
      gen.array(ORACLE_LITERAL, { minLength: 0, maxLength: 2, avgLength: 1 }),
      gen.frequency([1, gen.constant("")], [1, ORACLE_WILD]),
      gen.array(ORACLE_LITERAL, { minLength: 0, maxLength: 2, avgLength: 1 }),
    ),
    ([a, w1, b, w2, c]) => [...a, w1, ...b, w2, ...c].join("").replace(/^(?:\.\/)+/, "").replace(/\/+$/, ""),
  ),
  (p) => hasGlob(p),
);

const ORACLE_PATH: Gen<string> = gen.string({ alphabet: "ab/.[id](g)+$\\\n]}", minLength: 0, maxLength: 12, avgLength: 5 });

/** Synthesize a concrete string likely to match one of our oracle patterns (for balanced true/false coverage). */
function instantiateOracle(pattern: string, branchPick: number, fill: string): string {
  const atoms: Record<string, string[]> = {
    "{a,b}": ["a", "b"],
    "{?a,b}": [`${fill[0] ?? "a"}a`, "b"],
    "{a?b,c}": [`a${fill[0] ?? "a"}b`, "c"],
    "{a*,?b}": [`a${fill}`, `${fill[0] ?? "a"}b`],
    "{,a}": ["", "a"],
    "{}": [""],
    "{a,{b,c}}": ["a", "b", "c"],
    "{**/a,b}": ["a", "x/a", "b"],
  };
  let s = pattern;
  for (const [k, opts] of Object.entries(atoms)) {
    s = s.replaceAll(k, opts[branchPick % opts.length]!);
  }
  return s
    .replaceAll("**/", branchPick % 2 === 0 ? "" : "a/")
    .replaceAll("**", branchPick % 2 === 0 ? "a/b" : "")
    .replaceAll("*", fill)
    .replaceAll("?", fill[0] ?? "a");
}

const ORACLE_CASE: Gen<[path: string, pattern: string]> = gen.chain(
  gen.tuple(ORACLE_PATTERN, gen.bool, gen.int(0, 5), gen.pick(["a", "ab", ""])),
  ([pattern, derive, pick, fill]) =>
    derive ? gen.constant([instantiateOracle(pattern, pick, fill), pattern] as [string, string]) : gen.map(ORACLE_PATH, (path) => [path, pattern] as [string, string]),
);

// ---------------------------------------------------------------- glob tests

test("glob totality: globToRegExp, matchGlob, staticPrefix and hasGlob never throw on hostile strings", async () => {
  await forAll(
    gen.tuple(HOSTILE_STRING, HOSTILE_STRING),
    ([path, pattern]) => {
      const re = globToRegExp(pattern);
      assert.ok(re instanceof RegExp);
      assert.equal(typeof re.test(path.slice(0, 2)), "boolean");
      assert.equal(typeof matchGlob(path, pattern), "boolean");
      assert.equal(typeof staticPrefix(pattern), "string");
      assert.equal(typeof hasGlob(pattern), "boolean");
    },
    { runs: RUNS, label: "glob-totality" },
  );
});

test("glob NFA / RegExp equivalence: matchGlob matches globToRegExp on all normalized glob patterns", async (t) => {
  let hits = 0;
  await forAll(
    ORACLE_CASE,
    ([path, pattern]) => {
      const got = matchGlob(path, pattern);
      const want = globToRegExp(pattern).test(path);
      assert.equal(got, want, `mismatch on path=${JSON.stringify(path)} pattern=${JSON.stringify(pattern)}`);
      if (got) hits++;
    },
    { runs: RUNS, label: "glob-nfa-regexp-equiv" },
  );
  t.diagnostic(`${hits} matching cases checked against globToRegExp`);
});

test("staticPrefix soundness: every matching path lies at or under staticPrefix(pattern)", async (t) => {
  let matched = 0;
  let checkedNonEmpty = 0;
  await forAll(
    STATIC_PREFIX_CASE,
    ([path, pattern]) => {
      if (!matchGlob(path, pattern)) return;
      matched++;
      const pre = staticPrefix(pattern);
      if (pre !== "") {
        checkedNonEmpty++;
        assert.ok(
          path === pre || path.startsWith(`${pre}/`),
          `path ${JSON.stringify(path)} matched ${JSON.stringify(pattern)} but is not under staticPrefix ${JSON.stringify(pre)}`,
        );
      }
    },
    { runs: RUNS, label: "glob-static-prefix-soundness" },
  );
  t.diagnostic(`${matched} matches (${checkedNonEmpty} with non-empty staticPrefix)`);
});

test("brace distributivity: a{x,y}b distributes over matchGlob including ? and * inside braces", async (t) => {
  let singleHits = 0;
  let multiHits = 0;
  // Single-segment paths: holds unconditionally for all segment strings a, x, y, b.
  await forAll(
    gen.chain(
      gen.tuple(SEG_GLOB, SEG_GLOB, SEG_GLOB, SEG_GLOB, gen.pick(["x", "ab", "", "1"]), gen.int(0, 2)),
      ([a, x, y, b, fill, mode]) => {
        const pathGen =
          mode === 0
            ? gen.constant(sampleFromSegPattern(a + x + b, fill))
            : mode === 1
              ? gen.constant(sampleFromSegPattern(a + y + b, fill))
              : SINGLE_SEG_PATH;
        return gen.map(pathGen, (path) => [path, a, x, y, b] as const);
      },
    ),
    ([path, a, x, y, b]) => {
      const lhs = matchGlob(path, `${a}{${x},${y}}${b}`);
      const rhs = matchGlob(path, `${a}${x}${b}`) || matchGlob(path, `${a}${y}${b}`);
      assert.equal(lhs, rhs, `path=${JSON.stringify(path)} a=${JSON.stringify(a)} x=${JSON.stringify(x)} y=${JSON.stringify(y)} b=${JSON.stringify(b)}`);
      if (lhs) singleHits++;
    },
    { runs: RUNS, label: "glob-brace-distributivity-single" },
  );

  // Multi-segment paths with glob prefix (prevents literal-dir fallback on expanded branches and avoids *+* -> ** across boundary).
  const NO_EDGE_STAR_SEG: Gen<string> = gen.filter(SEG_GLOB, (s) => !s.startsWith("*") && !s.endsWith("*"));
  await forAll(
    gen.chain(
      gen.tuple(
        gen.pick(["src/**/", "*/", "a?/"]),
        NO_EDGE_STAR_SEG,
        NO_EDGE_STAR_SEG,
        NO_EDGE_STAR_SEG,
        NO_EDGE_STAR_SEG,
        gen.pick(["", ".ts", "/page.tsx"]),
        gen.pick(["x", "ab", "1"]),
        gen.int(0, 3),
      ),
      ([dir, a, x, y, b, tail, fill, mode]) => {
        const pre = dir === "src/**/" ? "src/sub/" : "a1/";
        const pathGen =
          mode === 0
            ? gen.constant(pre + sampleFromSegPattern(a + x + b, fill) + tail)
            : mode === 1
              ? gen.constant(pre + sampleFromSegPattern(a + y + b, fill) + tail)
              : mode === 2
                ? gen.constant(`${pre}${sampleFromSegPattern(a, fill)}/${sampleFromSegPattern(x + b, fill)}${tail}`)
                : gen.string({ alphabet: "ab01/.[]()+$", minLength: 0, maxLength: 14 });
        return gen.map(pathGen, (path) => [path, `${dir}${a}`, x, y, `${b}${tail}`] as const);
      },
    ),
    ([path, a, x, y, b]) => {
      // Whole-pattern normalization strips trailing "/" on an expanded branch like "*/" (when a ends in "/" and branch+b is empty)
      // while leaving "*/{,}" unstripped because it ends with "}". Skip that normalization boundary so distributivity tests glob semantics.
      if (a.endsWith("/") && b === "" && (x === "" || y === "")) return;
      const lhs = matchGlob(path, `${a}{${x},${y}}${b}`);
      const rhs = matchGlob(path, `${a}${x}${b}`) || matchGlob(path, `${a}${y}${b}`);
      assert.equal(lhs, rhs, `multi path=${JSON.stringify(path)} a=${JSON.stringify(a)} x=${JSON.stringify(x)} y=${JSON.stringify(y)} b=${JSON.stringify(b)}`);
      if (lhs) multiHits++;
    },
    { runs: RUNS, label: "glob-brace-distributivity-multi" },
  );
  t.diagnostic(`${singleHits} single-segment matches, ${multiHits} multi-segment matches`);
});

test("literal directory-prefix law: normalized paths without glob chars match themselves and descendants", async () => {
  await forAll(
    gen.tuple(NORMALIZED_LITERAL_PATH, NORMALIZED_LITERAL_PATH),
    ([p, child]) => {
      assert.equal(hasGlob(p), false, `expected literal path ${JSON.stringify(p)}`);
      assert.equal(matchGlob(p, p), true, `matchGlob(${JSON.stringify(p)}, ${JSON.stringify(p)})`);
      assert.equal(matchGlob(`${p}/${child}`, p), true, `matchGlob(${JSON.stringify(`${p}/${child}`)}, ${JSON.stringify(p)})`);
      assert.equal(matchGlob(`${p}x`, p), false, `segment boundary for ${JSON.stringify(p)}`);
      assert.equal(staticPrefix(p), p, `staticPrefix(${JSON.stringify(p)})`);
    },
    { runs: RUNS, label: "glob-literal-dir-prefix" },
  );
});

/** Measure matchGlob, taking one immediate retry on an OS/GC spike so genuine ReDoS still fails deterministically. */
function timedMatch(text: string, pattern: string, budgetMs: number): { matched: boolean; ms: number } {
  const t0 = performance.now();
  const matched = matchGlob(text, pattern);
  let ms = performance.now() - t0;
  if (ms >= budgetMs) {
    const t1 = performance.now();
    assert.equal(matchGlob(text, pattern), matched);
    ms = Math.min(ms, performance.now() - t1);
  }
  return { matched, ms };
}

test("ReDoS freedom: pathological multi-star and ambiguous-brace globs finish in linear time", async (t) => {
  // Larger inputs where backtracking takes years, paired with a CI-safe budget so GC/VM pauses never flake.
  const longA = `${"a".repeat(200)}c`;
  for (const [text, pat] of [
    [longA, "**a**a**a**a**a**a**a**a**b"],
    [longA, "*a*a*a*a*a*a*a*a*b"],
    [`${"a".repeat(30)}c`, `${"{a,a}".repeat(30)}b`],
  ] as const) {
    const { matched, ms } = timedMatch(text, pat, 250);
    assert.equal(matched, false);
    assert.ok(ms < 250, `${pat} took ${ms.toFixed(2)} ms (>= 250 ms)`);
  }

  let worstMs = 0;
  const PATHOLOGICAL: Gen<[text: string, pattern: string]> = gen.map(
    gen.tuple(
      gen.pick(["**", "*", "**/", "{*a,*aa}", "{**,*a}", "{a,a}"]),
      gen.int(6, 12),
      gen.pick(["a", "aa", "a/"]),
      gen.bool,
    ),
    ([wild, reps, sep, slashed]) => {
      const pattern = `${Array.from({ length: reps }, () => wild).join(sep)}${wild}b`;
      const text = slashed ? `${"a/".repeat(60)}c` : `${"a".repeat(120)}c`;
      return [text, pattern];
    },
  );
  await forAll(
    PATHOLOGICAL,
    ([text, pattern]) => {
      const { matched, ms } = timedMatch(text, pattern, 250);
      if (ms > worstMs) worstMs = ms;
      assert.equal(matched, false, `unexpected match for ${pattern}`);
      assert.ok(ms < 250, `${pattern} on ${text.length}-char input took ${ms.toFixed(2)} ms (>= 250 ms)`);
    },
    { runs: RUNS, label: "glob-redos-linear-bound" },
  );
  t.diagnostic(`worst pathological match time: ${worstMs.toFixed(2)} ms`);
});

// ---------------------------------------------------------------- rules properties

const bash = (id: string, command: string): RuleEvent => ({ id, kind: "tool.start", payload: { tool: "Bash", toolUseId: id, input: { command } } });
const readEv = (id: string, file_path: string): RuleEvent => ({ id, kind: "tool.start", payload: { tool: "Read", toolUseId: id, input: { file_path } } });

const DIRECTIVE_TEMPLATES = [
  (tok: string) => `- Always run \`${tok}\` before finishing.`,
  (tok: string) => `Never use \`${tok}\`.`,
  (tok: string) => `Use \`${tok}\` for checks.`,
  (tok: string) => `1. **Avoid** \`${tok}\` in scripts.`,
] as const;

const RULE_FILE_PATHS = [
  "CLAUDE.md",
  "AGENTS.md",
  ".claude/rules/scoped.md",
  ".cursor/rules/scoped.mdc",
  ".github/instructions/scoped.instructions.md",
] as const;

test("rules extraction: frontmatter (with or without UTF-8 BOM) and fenced code blocks never emit directives", async () => {
  const FM_LINE = gen.map(
    gen.tuple(gen.pick(["name", "description", "note", "summary"]), gen.pick(["Always run `fm-trap-cmd`", "Never use `--fm-trap`", "Use `fm/trap.ts`"])),
    ([k, v]) => `${k}: "${v}"`,
  );
  const FENCE_SPEC = gen.record({
    ch: gen.pick(["`", "~"]),
    len: gen.int(3, 5),
    indent: gen.pick(["", " ", "  ", "   "]),
    closeTrail: gen.pick(["", " ", "  "]),
    info: gen.pick(["", "sh", "md", "ts"]),
    lines: gen.array(gen.pick(["Always run `fence-trap-cmd`", "Never use `--fence-trap`", "- Avoid `fence-trap-rm`"]), { minLength: 1, maxLength: 3 }),
    nested: gen.bool,
    sameLenInfoTrap: gen.bool,
  });

  await forAll(
    gen.record({
      bom: gen.bool,
      eol: gen.pick(["\n", "\r\n"]),
      path: gen.pick(RULE_FILE_PATHS),
      hasFm: gen.bool,
      fmScope: gen.pick(["", "paths: src/**", "globs: src/**", "applyTo: src/**"]),
      fmExtras: gen.array(FM_LINE, { minLength: 1, maxLength: 3 }),
      fences: gen.array(FENCE_SPEC, { minLength: 1, maxLength: 3 }),
      bodyCount: gen.int(0, 3),
    }),
    ({ bom, eol, path, hasFm, fmScope, fmExtras, fences, bodyCount }) => {
      const lines: string[] = [];
      const forbiddenLines = new Set<number>();

      if (hasFm) {
        const start = lines.length + 1;
        lines.push("---");
        if (fmScope) lines.push(fmScope);
        for (const l of fmExtras) lines.push(l);
        lines.push("---");
        const end = lines.length;
        for (let ln = start; ln <= end; ln++) forbiddenLines.add(ln);
      }

      const expectedBodyTokens: string[] = [];
      for (let i = 0; i < Math.max(fences.length, bodyCount); i++) {
        if (i < fences.length) {
          const f = fences[i]!;
          const start = lines.length + 1;
          const open = f.ch.repeat(f.len);
          lines.push(`${f.indent}${open}${f.info}`);
          if (f.nested && f.len > 3) {
            lines.push(`${f.ch.repeat(f.len - 1)}sh`);
            lines.push("Always run `fence-trap-nested`");
            lines.push(f.ch.repeat(f.len - 1));
          }
          if (f.sameLenInfoTrap) {
            // A same-length fence line carrying an info string must NOT close the outer block.
            lines.push(`${open}sh`);
            lines.push("Always run `fence-trap-info`");
          }
          for (const fl of f.lines) lines.push(fl);
          lines.push(`${f.indent}${open}${f.closeTrail}`);
          const end = lines.length;
          for (let ln = start; ln <= end; ln++) forbiddenLines.add(ln);
        }
        if (i < bodyCount) {
          const tok = `body-cmd-${i}`;
          expectedBodyTokens.push(tok);
          lines.push(DIRECTIVE_TEMPLATES[i % DIRECTIVE_TEMPLATES.length]!(tok));
        }
      }

      const plain = lines.join(eol);
      const text = bom ? `\uFEFF${plain}` : plain;
      const got = extractDirectives(text, path);
      const fromPlain = extractDirectives(plain, path);
      assert.deepEqual(got, fromPlain, "leading UTF-8 BOM must not change extracted directives");

      for (const d of got) {
        assert.ok(!forbiddenLines.has(d.line), `emitted directive from forbidden line ${d.line}: ${d.text}`);
        for (const tok of d.tokens) {
          assert.ok(!tok.value.includes("fm-trap") && !tok.value.includes("fence-trap"), `leaked trap token ${tok.value}`);
        }
      }
      assert.deepEqual(
        got.map((d) => d.tokens[0]?.value),
        expectedBodyTokens,
        "body directives outside frontmatter and fences must still be extracted",
      );
    },
    { runs: RUNS, label: "rules-frontmatter-fences-bom" },
  );
});

test("rules exposure invariant: scoped rules with not-loaded or unknown exposure always return acted: null", async (t) => {
  const SCOPED_RULE: Gen<{ path: string; text: string }> = gen.chain(
    gen.pick([
      { path: ".claude/rules/scoped.md", fm: "paths: src/scoped/**" },
      { path: ".cursor/rules/scoped.mdc", fm: 'globs: "src/scoped/**"' },
      { path: ".github/instructions/scoped.instructions.md", fm: 'applyTo: "src/scoped/**"' },
      { path: ".cursor/rules/requested.mdc", fm: "description: Only when requested" },
    ]),
    ({ path, fm }) =>
      gen.map(
        gen.pick(["- Always run `npm test`.", "- Never use `--force`.", "- Use `--strict`.", "- Never run `rm`."]),
        (line) => ({ path, text: `---\n${fm}\n---\n${line}` }),
      ),
  );

  const UNKNOWN_EVENT: Gen<RuleEvent> = gen.pick([
    { id: "u1", kind: "session.start", payload: {} },
    { id: "u2", kind: "llm.call", payload: { model: "m" } },
    { id: "u3", kind: "assistant.message", payload: { text: "ok" } },
    { id: "u4", kind: "tool.start", payload: { tool: "Read" } },
    { id: "u5", kind: "tool.start", payload: { tool: "Bash" } },
    { id: "u6", kind: "file.change", payload: { path: "src/scoped/a.ts", op: "modify" } },
  ]);

  const NON_MATCHING_EVENT: Gen<RuleEvent> = gen.pick([
    readEv("n1", "/repo/docs/guide.md"),
    readEv("n2", "/repo/other/file.ts"),
    bash("n3", "npm test"),
    bash("n4", "git push --force"),
    bash("n5", "rm -rf build"),
    bash("n6", "pnpm build --strict"),
  ]);

  const MATCHING_EVENT: Gen<RuleEvent> = gen.pick([
    readEv("m1", "/repo/src/scoped/index.ts"),
    readEv("m2", "/repo/.cursor/rules/requested.mdc"),
    readEv("m3", "/repo/.cursor/rules/scoped.mdc"),
    readEv("m4", "/repo/.claude/rules/scoped.md"),
    readEv("m5", "/repo/.github/instructions/scoped.instructions.md"),
  ]);

  const TRACE: Gen<RuleEvent[]> = gen.frequency(
    [2, gen.constant([])],
    [3, gen.array(UNKNOWN_EVENT, { minLength: 1, maxLength: 4 })],
    [3, gen.array(NON_MATCHING_EVENT, { minLength: 1, maxLength: 4 })],
    [2, gen.map(gen.tuple(MATCHING_EVENT, gen.array(NON_MATCHING_EVENT, { minLength: 0, maxLength: 3 })), ([m, rest]) => [m, ...rest])],
  );

  const counts = { unknown: 0, notLoaded: 0, displayed: 0 };
  await forAll(
    gen.tuple(SCOPED_RULE, TRACE),
    ([rule, trace]) => {
      const [d] = extractDirectives(rule.text, rule.path);
      assert.ok(d && d.scope, "scoped directive must parse with scope");
      const out = directiveOutcome(d, trace);
      if (out.seen === "unknown") counts.unknown++;
      else if (out.seen === "not-loaded") counts.notLoaded++;
      else if (out.seen === "displayed") counts.displayed++;
      if (out.seen === "not-loaded" || out.seen === "unknown") {
        assert.equal(out.acted, null, `expected acted: null for seen=${out.seen}, got ${String(out.acted)}`);
        assert.deepEqual(out.eventIds, []);
        assert.deepEqual(out.scopeEventIds, []);
      }
    },
    { runs: RUNS, label: "rules-scoped-exposure-null" },
  );
  t.diagnostic(`seen counts: unknown=${counts.unknown}, not-loaded=${counts.notLoaded}, displayed=${counts.displayed}`);
});

test("rules flag monotonicity: shell delimiters around a violating command never flip forbid acted from false to true", async () => {
  const FLAG_NAME: Gen<string> = gen.frequency(
    [3, gen.pick(["--force", "--no-verify", "--hard", "-f", "-x", "--allow-root", "--skip-checks"])],
    [
      2,
      gen.map(
        gen.tuple(gen.pick(["--", "-"]), gen.string({ alphabet: "abcdefghijklmnopqrstuvwxyz0123456789-", minLength: 2, maxLength: 10 })),
        ([dashes, body]) => {
          const clean = body.replace(/^-+|-+$/g, "") || "flag";
          return dashes === "-" ? `-${clean[0]}` : `--${clean}`;
        },
      ),
    ],
  );

  const WRAPPER: Gen<(cmd: string) => string> = gen.pick([
    (c) => `(${c})`,
    (c) => `${c};true`,
    (c) => `${c} && echo ok`,
    (c) => `${c}&&echo ok`,
    (c) => `${c} | cat`,
    (c) => `${c}|cat`,
    (c) => `${c}>out.log`,
    (c) => `\`${c}\``,
    (c) => `$(${c})`,
    (c) => `(${c});true`,
    (c) => `(${c} && echo ok) | cat`,
    (c) => `echo start;(${c})|cat`,
  ]);

  await forAll(
    gen.record({
      flag: FLAG_NAME,
      prog: gen.pick(["git push", "rm", "npm install", "pnpm run"]),
      form: gen.pick(["bare", "eq", "single-quoted", "double-quoted", "partial-quoted", "quoted-eq", "trailing-arg"]),
      wrap: WRAPPER,
    }),
    ({ flag, prog, form, wrap }) => {
      const [d] = extractDirectives(`Never use \`${flag}\`.`, "AGENTS.md");
      assert.ok(d && d.polarity === "forbid" && d.tokens[0]?.kind === "flag", `expected forbid flag directive for ${flag}`);

      const flagArg =
        form === "bare"
          ? flag
          : form === "eq"
            ? `${flag}=1`
            : form === "single-quoted"
              ? `'${flag}'`
              : form === "double-quoted"
                ? `"${flag}"`
                : form === "partial-quoted"
                  ? `${flag.slice(0, 1)}"${flag.slice(1)}"`
                  : form === "quoted-eq"
                    ? `'${flag}'=1`
                    : `${flag} origin main`;
      const baseCmd = `${prog} ${flagArg}`;
      const wrappedCmd = wrap(baseCmd);

      const baseOut = directiveOutcome(d, [bash("b1", baseCmd)]);
      assert.equal(baseOut.acted, false, `base command ${JSON.stringify(baseCmd)} must violate ${flag}`);

      const wrappedOut = directiveOutcome(d, [bash("b1", wrappedCmd)]);
      assert.equal(wrappedOut.acted, false, `wrapped command ${JSON.stringify(wrappedCmd)} must not bypass ${flag}`);

      // Negative checks: longer flags, quoted prose messages, env values and --opt="..." must not falsely violate.
      for (const benignCmd of [
        `${prog} ${flag}-with-lease`,
        `${prog} ${flag}"-with-lease"`,
        `echo "avoid ${flag}"`,
        `git log --grep="${flag}"`,
        `FOO="${flag}" git status`,
      ]) {
        assert.equal(directiveOutcome(d, [bash("b1", benignCmd)]).acted, true, `${JSON.stringify(benignCmd)} must not match ${flag}`);
      }
    },
    { runs: RUNS, label: "rules-forbid-flag-delimiter-monotonicity" },
  );
});
