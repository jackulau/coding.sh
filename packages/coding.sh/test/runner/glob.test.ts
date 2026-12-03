import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { globToRegExp, hasGlob, matchAny, matchGlob, staticPrefix } from "../../src/runner/glob.ts";

describe("runner/glob", () => {
  it("translates ? and * and ** cleanly inside braces without throwing SyntaxError", () => {
    assert.doesNotThrow(() => globToRegExp("{?a,b}"));
    assert.equal(matchGlob("xa", "{?a,b}"), true);
    assert.equal(matchGlob("b", "{?a,b}"), true);
    assert.equal(matchGlob("a", "{?a,b}"), false);
    assert.equal(matchGlob("/a", "{?a,b}"), false);

    assert.equal(matchGlob("axb", "{a?b,c}"), true);
    assert.equal(matchGlob("ab", "{a?b,c}"), false);
    assert.equal(matchGlob("b", "{a?b,c}"), false);
    assert.equal(matchGlob("c", "{a?b,c}"), true);
    assert.equal(matchGlob("a/b", "{a?b,c}"), false);

    assert.equal(matchGlob("src/foo/bar.ts", "{src/**/*.ts,lib/*.js}"), true);
    assert.equal(matchGlob("lib/x.js", "{src/**/*.ts,lib/*.js}"), true);
    assert.equal(matchGlob("lib/a/x.js", "{src/**/*.ts,lib/*.js}"), false);
  });

  it("supports nested braces and escapes unmatched braces and regex metacharacters", () => {
    assert.equal(matchGlob("a", "{a,{b,c}}"), true);
    assert.equal(matchGlob("b", "{a,{b,c}}"), true);
    assert.equal(matchGlob("c", "{a,{b,c}}"), true);
    assert.equal(matchGlob("d", "{a,{b,c}}"), false);

    assert.doesNotThrow(() => globToRegExp("{unclosed"));
    assert.equal(matchGlob("{unclosed", "{unclosed"), true);
    assert.equal(matchGlob("a}b", "a}b"), true);
    assert.equal(matchGlob("a+b(c)$1.ts", "a+b(c)$1.ts"), true);
    assert.equal(matchGlob("a\\b", "a\\b"), true);
  });

  it("treats [ as literal so Next.js-style bracket paths work as directory prefixes and static prefixes", () => {
    assert.equal(hasGlob("app/[id]"), false);
    assert.equal(hasGlob("app/[id]/page.tsx"), false);
    assert.equal(hasGlob("app/(marketing)/[...slug]/page.tsx"), false);
    assert.equal(matchGlob("app/[id]", "app/[id]"), true);
    assert.equal(matchGlob("app/[id]/page.tsx", "app/[id]"), true);
    assert.equal(matchGlob("app/[id]x/page.tsx", "app/[id]"), false);
    assert.equal(matchGlob("app/i/page.tsx", "app/[id]/*.tsx"), false);
    assert.equal(matchGlob("app/[id]/page.tsx", "app/[id]/*.tsx"), true);
    assert.equal(staticPrefix("app/[id]/page.tsx"), "app/[id]/page.tsx");
    assert.equal(staticPrefix("app/[id]/*.tsx"), "app/[id]");
    assert.equal(staticPrefix("app/[id]/"), "app/[id]");
    assert.equal(staticPrefix("/"), "");
    assert.equal(matchAny("app/[id]/page.tsx", ["docs/**", "app/[id]"]), true);
  });

  it("runs pathological multi-star and ambiguous-brace globs in linear time without exponential backtracking", () => {
    const input = `${"a".repeat(200)}c`;
    const bracePat = `${"{a,a}".repeat(30)}b`;
    const braceInput = `${"a".repeat(30)}c`;
    const t0 = performance.now();
    assert.equal(matchGlob(input, "**a**a**a**a**a**a**a**a**b"), false);
    assert.equal(matchGlob(input, "*a*a*a*a*a*a*a*a*b"), false);
    assert.equal(matchGlob(braceInput, bracePat), false);
    const elapsed = performance.now() - t0;
    // Exponential backtracking on 8 stars over 200 chars or 2^30 braces would hang for years; linear NFA takes a few ms.
    assert.ok(elapsed < 250, `pathological globs took ${elapsed.toFixed(2)} ms (expected < 250 ms)`);
  });

  it("keeps compiled caches bounded across many distinct patterns", () => {
    for (let i = 0; i < 1500; i++) {
      const pat = `dir-${i}/*.ts`;
      assert.equal(matchGlob(`dir-${i}/a.ts`, pat), true);
      assert.equal(globToRegExp(pat).test(`dir-${i}/a.ts`), true);
    }
    // Re-querying an evicted early pattern still compiles cleanly and matches.
    assert.equal(matchGlob("dir-0/a.ts", "dir-0/*.ts"), true);
    assert.equal(globToRegExp("dir-0/*.ts").test("dir-0/a.ts"), true);
  });
});
