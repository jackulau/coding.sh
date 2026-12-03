// The file a refine climb edits (src/refine/target.ts defaultTarget): the one the suite's agent
// loads, chosen as `improve` chooses where a fix line goes, with Claude Code's `@AGENTS.md` import
// counted. Before, the climb took AGENTS.md first whatever the agent, so a Claude Code climb in a
// repo without the import tested edits the agent never saw.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { harnessFilesIn } from "../../src/cli/commands/exp-ab.ts";
import { defaultTarget, targetLoad, targetLoadText, withMemoryRoots } from "../../src/refine/target.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A repo with these instruction files, and the harness files refine reads from it. */
function repo(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "csh-refine-target-"));
  dirs.push(root);
  for (const [p, text] of Object.entries(files)) writeFileSync(join(root, p), text);
  return { root, files: harnessFilesIn(root) };
}

const LAYOUTS: Record<string, Record<string, string>> = {
  "AGENTS.md only": { "AGENTS.md": "# Rules\nRun npm test.\n" },
  "CLAUDE.md only": { "CLAUDE.md": "# Rules\nRun npm test.\n" },
  both: { "AGENTS.md": "# Rules\nRun npm test.\n", "CLAUDE.md": "# Claude\nBe brief.\n" },
  "CLAUDE.md imports AGENTS.md": { "AGENTS.md": "# Rules\nRun npm test.\n", "CLAUDE.md": "@AGENTS.md\n" },
  "GEMINI.md and AGENTS.md": { "AGENTS.md": "# Rules\nRun npm test.\n", "GEMINI.md": "# Gemini\nBe brief.\n" },
};

// Expected target per layout, for a suite of each agent.
const EXPECTED: Record<string, Record<string, string>> = {
  "AGENTS.md only": { "claude-code": "CLAUDE.md", codex: "AGENTS.md", "gemini-cli": "AGENTS.md" },
  "CLAUDE.md only": { "claude-code": "CLAUDE.md", codex: "AGENTS.md", "gemini-cli": "AGENTS.md" },
  both: { "claude-code": "CLAUDE.md", codex: "AGENTS.md", "gemini-cli": "AGENTS.md" },
  "CLAUDE.md imports AGENTS.md": { "claude-code": "AGENTS.md", codex: "AGENTS.md", "gemini-cli": "AGENTS.md" },
  "GEMINI.md and AGENTS.md": { "claude-code": "CLAUDE.md", codex: "AGENTS.md", "gemini-cli": "GEMINI.md" },
};

describe("defaultTarget", () => {
  for (const [layout, files] of Object.entries(LAYOUTS)) {
    it(`picks the file the suite's agent loads: ${layout}`, () => {
      const r = repo(files);
      for (const agent of ["claude-code", "codex", "gemini-cli"]) {
        const target = defaultTarget(r.root, r.files, [agent]);
        assert.equal(target, EXPECTED[layout]![agent], `${agent} in a repo with ${layout}`);
        // Claude Code and Codex: the pick is a file the agent reads, directly or through an import.
        if (agent !== "gemini-cli") assert.notEqual(targetLoad(agent, target, r.files), "no", `${agent} loads ${target}`);
      }
    });
  }

  it("follows the majority of the sessions' agents, and the repo's file for an agent with no known files", () => {
    const r = repo(LAYOUTS.both!);
    assert.equal(defaultTarget(r.root, r.files, ["codex", "codex", "claude-code"]), "AGENTS.md");
    assert.equal(defaultTarget(r.root, r.files, ["codex", "claude-code", "claude-code"]), "CLAUDE.md");
    // A `coding.sh run` wrapper's files are not known: the repo's own file, as with no agent.
    const claude = repo(LAYOUTS["CLAUDE.md only"]!);
    const agents = repo(LAYOUTS["AGENTS.md only"]!);
    assert.equal(defaultTarget(claude.root, claude.files, ["wrapper"]), "CLAUDE.md");
    assert.equal(defaultTarget(agents.root, agents.files, ["wrapper"]), "AGENTS.md");
  });

  it("counts an @AGENTS.md import in CLAUDE.local.md or .claude/CLAUDE.md, which Claude Code also loads", () => {
    // An import resolves against the importing file's folder, so .claude/CLAUDE.md names ../AGENTS.md.
    for (const [memory, line] of [["CLAUDE.local.md", "@AGENTS.md"], [".claude/CLAUDE.md", "@../AGENTS.md"]] as const) {
      const r = repo({ "AGENTS.md": "# Rules\nRun npm test.\n" });
      mkdirSync(join(r.root, ".claude"), { recursive: true });
      writeFileSync(join(r.root, memory), `${line}\n`);
      assert.ok(!r.files.some((f) => f.path === memory), `${memory} is not in refine's harness file list`);
      assert.equal(defaultTarget(r.root, r.files, ["claude-code"]), "AGENTS.md", memory);
      assert.equal(targetLoad("claude-code", "AGENTS.md", r.files), "no", "without the memory file the import is not seen");
      assert.equal(targetLoad("claude-code", "AGENTS.md", withMemoryRoots(r.root, r.files)), "import", memory);
    }
  });
});

describe("targetLoad", () => {
  it("tells a file the agent loads, one it imports and one it never reads", () => {
    const imports = repo(LAYOUTS["CLAUDE.md imports AGENTS.md"]!);
    assert.equal(targetLoad("claude-code", "AGENTS.md", imports.files), "import");
    assert.equal(targetLoadText("claude-code", "AGENTS.md", imports.files), " (Claude Code loads it through an @AGENTS.md import)");
    const both = repo(LAYOUTS.both!);
    assert.equal(targetLoad("claude-code", "AGENTS.md", both.files), "no");
    assert.equal(targetLoad("claude-code", "CLAUDE.md", both.files), "direct");
    assert.equal(targetLoadText("claude-code", "CLAUDE.md", both.files), " (Claude Code loads it)");
    assert.equal(targetLoad("codex", "CLAUDE.md", both.files), "no");
    assert.equal(targetLoad("gemini-cli", "AGENTS.md", both.files), undefined, "the table does not cover Gemini CLI");
    assert.equal(targetLoadText("gemini-cli", "GEMINI.md", both.files), "");
  });
});
