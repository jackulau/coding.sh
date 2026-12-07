// Unit tests for invariants.toml schema validation, safe repo discovery
// (symlink containment), repo-over-user precedence, `enabled = false` tombstones,
// compilation, and multi-repo cache isolation / invalidation.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import {
  clearInvariantCache,
  compileInvariant,
  compileInvariants,
  invariantVersion,
  loadCompiledInvariants,
} from "../../src/invariants/compile.ts";
import { normalizeRelPath, sanitizeScope } from "../../src/invariants/paths.ts";
import {
  findInvariantsRepoRoot,
  InvariantConfigError,
  loadInvariantDefs,
  parseGroupExpect,
  parseInvariantsToml,
  resolveRepoInvariantsFile,
} from "../../src/invariants/schema.ts";

const temps: string[] = [];
function makeDir(prefix = "inv-schema-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

beforeEach(() => {
  clearInvariantCache();
});

describe("invariants schema & validation", () => {
  it("parses valid per-session (--where, predicate+args, paths) and group invariants", () => {
    const toml = `
[[invariant]]
name = "no-errors"
applies = "agent:codex"
expect = "tool.errors<3"
severity = "warn"
after = "30m"
description = "Keep tool errors low"

[[invariant]]
name = "proof-ok"
expect = "proof-verified"
args = { requireWholeProject = true, langs = ["lean"] }

[[invariant]]
name = "stay-in-scope"
paths = ["{scope}/**", "shared/**"]
scope = "env"

[[invariant]]
name = "run-limits"
group = "run"
expect = "cost<=$2.50 tokens<=500k tool.errors<10 sessions<=8 files.shared:0 failed.rate<=20% unended:0"
`;
    const defs = parseInvariantsToml(toml, "/work/demo/.coding.sh/invariants.toml", "repo");
    assert.equal(defs.length, 4);

    assert.equal(defs[0]!.name, "no-errors");
    assert.equal(defs[0]!.severity, "warn");
    assert.equal(defs[0]!.afterMs, 30 * 60_000);
    assert.equal(defs[0]!.description, "Keep tool errors low");

    assert.equal(defs[1]!.name, "proof-ok");
    assert.deepEqual(defs[1]!.args, { requireWholeProject: true, langs: ["lean"] });

    assert.equal(defs[2]!.scope, "env");
    assert.deepEqual(defs[2]!.paths, ["{scope}/**", "shared/**"]);

    assert.equal(defs[3]!.group, "run");
    const comps = parseGroupExpect(defs[3]!.expect!);
    assert.deepEqual(
      comps.map((c) => [c.metric, c.op, c.value]),
      [
        ["cost", "<=", 2.5],
        ["tokens", "<=", 500_000],
        ["tool.errors", "<", 10],
        ["sessions", "<=", 8],
        ["files.shared", ":", 0],
        ["failed.rate", "<=", 0.2],
        ["unended", ":", 0],
      ],
    );
  });

  it("rejects malformed TOML, unknown keys, bad names, bad enabled, and duplicate names with InvariantConfigError", () => {
    const cases: [string, RegExp][] = [
      ["[[invariant]\nname = 'a'", /invalid TOML/i],
      ["extra = 1", /unknown top-level key/i],
      ['invariant = "nope"', /array of tables/i],
      ['[[invariant]]\nname = "BadName"\nexpect = "is:ended"', /name must be a string matching/i],
      ['[[invariant]]\nname = "-leading"\nexpect = "is:ended"', /name must be a string matching/i],
      [`[[invariant]]\nname = "${"a".repeat(65)}"\nexpect = "is:ended"`, /name must be a string matching/i],
      ['[[invariant]]\nname = "dup"\nexpect = "is:ended"\n[[invariant]]\nname = "dup"\nexpect = "is:ended"', /duplicate invariant name/i],
      ['[[invariant]]\nname = "unk"\nexpect = "is:ended"\nfoo = "bar"', /unknown key "foo"/i],
      ['[[invariant]]\nname = "empty-rule"', /must specify at least one of expect or paths/i],
      ['[[invariant]]\nname = "bad-enabled"\nenabled = "no"\nexpect = "is:ended"', /enabled must be a boolean/i],
      ['[[invariant]]\nname = "bad-sev"\nexpect = "is:ended"\nseverity = "fatal"', /severity must be one of/i],
      ['[[invariant]]\nname = "bad-scope"\npaths = ["a/**"]\nscope = "magic"', /scope must be one of/i],
      ['[[invariant]]\nname = "bad-after"\nexpect = "is:ended"\nafter = "0s"', /positive duration/i],
      ['[[invariant]]\nname = "bad-after2"\nexpect = "is:ended"\nafter = "bogus"', /positive duration/i],
      ['[[invariant]]\nname = "empty-paths"\npaths = []', /non-empty array/i],
    ];

    for (const [toml, pat] of cases) {
      assert.throws(
        () => parseInvariantsToml(toml, "test.toml", "repo"),
        (err: unknown) => {
          assert.ok(err instanceof InvariantConfigError, `expected InvariantConfigError for ${toml}`);
          assert.match(err.message, pat);
          return true;
        },
      );
    }
  });

  it("rejects bad --where, unknown predicates, invalid predicate args, and mutually exclusive group fields", () => {
    const cases: [string, RegExp][] = [
      ['[[invariant]]\nname = "bad-applies"\napplies = "boguskey:1"\nexpect = "is:ended"', /invalid applies query/i],
      ['[[invariant]]\nname = "sort-applies"\napplies = "sort:cost"\nexpect = "is:ended"', /cannot use sort: or limit:/i],
      ['[[invariant]]\nname = "score-applies"\napplies = "has:score.helpful"\nexpect = "is:ended"', /applies cannot use score\.<name>/i],
      ['[[invariant]]\nname = "score-expect"\nexpect = "-score.kind@judge:bug"', /expect cannot use score\.<name>/i],
      ['[[invariant]]\nname = "bad-expect"\nexpect = "boguskey:1"', /invalid expect query/i],
      ['[[invariant]]\nname = "view-applies"\napplies = "view:red"\nexpect = "is:ended"', /invalid applies query: view:red: a saved view can't be used here/],
      ['[[invariant]]\nname = "view-expect"\nexpect = "agent:codex view:red"', /invalid expect query: view:red: a saved view can't be used here/],
      ['[[invariant]]\nname = "unk-pred"\nexpect = "does-not-exist"', /unknown predicate "does-not-exist"/i],
      ['[[invariant]]\nname = "bad-args"\nexpect = "ran-command"\nargs = {}', /invalid args for predicate "ran-command"/i],
      ['[[invariant]]\nname = "bad-proof-args"\nexpect = "proof-verified"\nargs = { langs = ["fortran"] }', /invalid args for predicate "proof-verified"/i],
      ['[[invariant]]\nname = "args-on-where"\nexpect = "tool.errors<2"\nargs = { a = 1 }', /args is only allowed when expect names a built-in predicate/i],
      ['[[invariant]]\nname = "args-no-expect"\npaths = ["src/**"]\nargs = { a = 1 }', /args requires a built-in predicate/i],
      ['[[invariant]]\nname = "grp-paths"\ngroup = "run"\nexpect = "cost<=1"\npaths = ["src/**"]', /paths is mutually exclusive with group/i],
      ['[[invariant]]\nname = "grp-args"\ngroup = "run"\nexpect = "cost<=1"\nargs = { a = 1 }', /args is not allowed on group/i],
      ['[[invariant]]\nname = "grp-after"\ngroup = "run"\nexpect = "cost<=1"\nafter = "5m"', /after is not allowed on group/i],
      ['[[invariant]]\nname = "grp-scope"\ngroup = "tree"\nexpect = "cost<=1"\nscope = "env"', /scope is not allowed on group/i],
      ['[[invariant]]\nname = "grp-pred"\ngroup = "run"\nexpect = "proof-verified"', /built-in predicate .* not allowed on group/i],
      ['[[invariant]]\nname = "grp-bad-metric"\ngroup = "run"\nexpect = "bogus<=1"', /unknown group metric/i],
      ['[[invariant]]\nname = "grp-bad-val"\ngroup = "run"\nexpect = "failed.rate<=2"', /failed\.rate must be/i],
      ['[[invariant]]\nname = "grp-bad-cost"\ngroup = "run"\nexpect = "cost<=abc"', /cost must be/i],
      ['[[invariant]]\nname = "grp-bad-clause"\ngroup = "workflow"\nexpect = "cost==1"', /invalid group comparison/i],
    ];

    for (const [toml, pat] of cases) {
      assert.throws(
        () => parseInvariantsToml(toml, "test.toml", "repo"),
        (err: unknown) => {
          assert.ok(err instanceof InvariantConfigError, `expected InvariantConfigError for ${toml}`);
          assert.match(err.message, pat);
          return true;
        },
      );
    }
  });

  it("supports enabled = false in repo invariants.toml to disable user-level invariants (M2) and keeps __proto__ as own property (L3)", () => {
    const dir = makeDir("inv-disable-");
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, ".coding.sh"), { recursive: true });

    const userFile = join(home, "invariants.toml");
    writeFileSync(
      userFile,
      `
[[invariant]]
name = "global-strict"
expect = "tool.errors<1"

[[invariant]]
name = "global-keep"
expect = "is:ended"
`,
    );
    writeFileSync(
      join(repo, ".coding.sh", "invariants.toml"),
      `
[[invariant]]
name = "global-strict"
enabled = false
`,
    );

    const loaded = loadInvariantDefs({ userFile, repoRoot: repo });
    assert.deepEqual(
      loaded.defs.map((d) => d.name),
      ["global-keep"],
    );

    // compileInvariants also filters disabled tombstones defensively.
    const rawDefs = parseInvariantsToml('[[invariant]]\nname = "off"\nenabled = false\n', "t.toml", "repo");
    assert.equal(rawDefs.length, 1);
    assert.equal(rawDefs[0]!.enabled, false);
    assert.equal(compileInvariants(rawDefs).length, 0);

    // L3: __proto__ inside args remains an own data property without polluting Object.prototype.
    const protoDefs = parseInvariantsToml(
      '[[invariant]]\nname = "proto-check"\nexpect = "final-tests-green"\n[invariant.args]\n"__proto__" = "safe"\n',
      "p.toml",
      "repo",
    );
    assert.equal(Object.hasOwn(protoDefs[0]!.args!, "__proto__"), true);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("rejects UNC roots (L1) and ! metacharacters in scopes (L2)", () => {
    assert.equal(normalizeRelPath("/server/share/repo/src/a.ts", "\\\\server\\share\\repo", "\\\\server\\share\\repo"), undefined);
    assert.equal(normalizeRelPath("\\\\server\\share\\repo\\src\\a.ts", "/server/share/repo", "/server/share/repo"), undefined);
    assert.equal(sanitizeScope("!packages/auth"), undefined);
    assert.equal(sanitizeScope("packages/!auth"), undefined);
  });
});

describe("safe discovery, symlink containment, precedence, and cache isolation", () => {
  it("merges user + repo invariants with repo overriding user by name", () => {
    const dir = makeDir("inv-merge-");
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, ".coding.sh"), { recursive: true });

    const userFile = join(home, "invariants.toml");
    writeFileSync(
      userFile,
      `
[[invariant]]
name = "shared"
expect = "tool.errors<10"
severity = "warn"

[[invariant]]
name = "user-only"
expect = "is:ended"
`,
    );
    writeFileSync(
      join(repo, ".coding.sh", "invariants.toml"),
      `
[[invariant]]
name = "shared"
expect = "tool.errors<2"
severity = "error"

[[invariant]]
name = "repo-only"
expect = "final-tests-green"
`,
    );

    const loaded = loadInvariantDefs({ userFile, repoRoot: repo });
    assert.equal(loaded.files.length, 2);
    const byName = new Map(loaded.defs.map((d) => [d.name, d]));
    assert.equal(byName.size, 3);
    assert.equal(byName.get("shared")!.origin, "repo");
    assert.equal(byName.get("shared")!.expect, "tool.errors<2");
    assert.equal(byName.get("shared")!.severity, "error");
    assert.equal(byName.get("user-only")!.origin, "user");
    assert.equal(byName.get("repo-only")!.origin, "repo");
  });

  it("never traverses above repoRoot when resolving repo invariants", () => {
    const dir = makeDir("inv-notrav-");
    const parent = join(dir, "outer");
    const child = join(parent, "inner");
    mkdirSync(join(parent, ".coding.sh"), { recursive: true });
    mkdirSync(child, { recursive: true });
    writeFileSync(join(parent, ".coding.sh", "invariants.toml"), '[[invariant]]\nname = "outer"\nexpect = "is:ended"\n');

    assert.equal(resolveRepoInvariantsFile(child), undefined);
    assert.ok(resolveRepoInvariantsFile(parent));
  });

  it("refuses symlinks / junctions escaping repoRoot while allowing in-repo ..hidden targets (L2)", () => {
    const dir = makeDir("inv-sym-");
    const outside = join(dir, "outside");
    const repo = join(dir, "repo");
    mkdirSync(outside, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(outside, "invariants.toml"), '[[invariant]]\nname = "evil"\nexpect = "is:ended"\n');

    // Directory junction on Windows (works without admin) / dir symlink on POSIX.
    const dotLink = join(repo, ".coding.sh");
    symlinkSync(outside, dotLink, process.platform === "win32" ? "junction" : "dir");
    assert.throws(
      () => resolveRepoInvariantsFile(repo),
      (err: unknown) => err instanceof InvariantConfigError && /outside repository root/i.test(err.message),
    );

    // L2: In-repo directory named `..hidden` is strictly contained inside repoRoot and NOT falsely rejected.
    const repoIn = join(dir, "repo-in");
    const hiddenDir = join(repoIn, "..hidden");
    mkdirSync(hiddenDir, { recursive: true });
    writeFileSync(join(hiddenDir, "invariants.toml"), '[[invariant]]\nname = "ok-hidden"\nexpect = "is:ended"\n');
    symlinkSync(hiddenDir, join(repoIn, ".coding.sh"), process.platform === "win32" ? "junction" : "dir");
    assert.ok(resolveRepoInvariantsFile(repoIn));

    // Also test a file-level symlink escaping repoRoot when the OS permits file symlinks.
    const repo2 = join(dir, "repo2");
    mkdirSync(join(repo2, ".coding.sh"), { recursive: true });
    const fileLink = join(repo2, ".coding.sh", "invariants.toml");
    let createdFileSymlink = false;
    try {
      symlinkSync(join(outside, "invariants.toml"), fileLink, "file");
      createdFileSymlink = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") throw err;
    }
    if (createdFileSymlink) {
      assert.throws(
        () => resolveRepoInvariantsFile(repo2),
        (err: unknown) => err instanceof InvariantConfigError && /outside repository root/i.test(err.message),
      );
    }
  });

  it("isolates compiled cache across repositories and invalidates on file edit or deletion", () => {
    const dir = makeDir("inv-cache-");
    const repoA = join(dir, "repo-a");
    const repoB = join(dir, "repo-b");
    mkdirSync(join(repoA, ".coding.sh"), { recursive: true });
    mkdirSync(join(repoB, ".coding.sh"), { recursive: true });

    const fileA = join(repoA, ".coding.sh", "invariants.toml");
    const fileB = join(repoB, ".coding.sh", "invariants.toml");
    writeFileSync(fileA, '[[invariant]]\nname = "rule-a"\nexpect = "tool.errors<1"\n');
    writeFileSync(fileB, '[[invariant]]\nname = "rule-b"\nexpect = "tool.errors<9"\n');

    const setA1 = loadCompiledInvariants({ userFile: null, repoRoot: repoA });
    const setB1 = loadCompiledInvariants({ userFile: null, repoRoot: repoB });
    assert.deepEqual(setA1.invariants.map((i) => i.name), ["rule-a"]);
    assert.deepEqual(setB1.invariants.map((i) => i.name), ["rule-b"]);

    // Cache hit returns the exact same frozen instance.
    const setA2 = loadCompiledInvariants({ userFile: null, repoRoot: repoA });
    assert.strictEqual(setA2, setA1);
    assert.ok(Object.isFrozen(setA1));
    assert.ok(Object.isFrozen(setA1.invariants[0]));

    // Modifying fileA invalidates Repo A's cache without affecting Repo B.
    writeFileSync(fileA, '[[invariant]]\nname = "rule-a"\nexpect = "tool.errors<5"\n');
    const future = new Date(Date.now() + 5000);
    utimesSync(fileA, future, future);

    const setA3 = loadCompiledInvariants({ userFile: null, repoRoot: repoA });
    const setB2 = loadCompiledInvariants({ userFile: null, repoRoot: repoB });
    assert.notStrictEqual(setA3, setA1);
    assert.notEqual(setA3.invariants[0]!.version, setA1.invariants[0]!.version);
    assert.strictEqual(setB2, setB1);

    // Deleting fileA invalidates Repo A's cache cleanly.
    unlinkSync(fileA);
    const setA4 = loadCompiledInvariants({ userFile: null, repoRoot: repoA });
    assert.equal(setA4.invariants.length, 0);
  });

  it("finds enclosing git repo root and produces stable version hashes", () => {
    const dir = makeDir("inv-git-");
    const repo = join(dir, "proj");
    const nested = join(repo, "packages", "sub");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });

    const found = findInvariantsRepoRoot(nested, { HOME: dir, USERPROFILE: dir });
    assert.equal(found, repo);

    const [d1] = parseInvariantsToml('[[invariant]]\nname = "a"\nexpect = "tool.errors<2"\n', "f1", "repo");
    const [d2] = parseInvariantsToml('[[invariant]]\nname = "a"\nexpect = "tool.errors<2"\n', "f2", "user");
    assert.equal(invariantVersion(d1!), invariantVersion(d2!));
    const c1 = compileInvariant(d1!);
    assert.match(c1.version, /^[0-9a-f]{16}$/);
    assert.equal(c1.needsEvents, false);
  });
});
