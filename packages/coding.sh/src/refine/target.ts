// `refine --target`: a harness file, or a skill directory that stands for its
// SKILL.md. A skill's own eval suite (evals/<skill name>) is the fitness a
// climb on it uses when --suite is not given.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAdapter } from "../adapters/index.ts";
import { AGENT_NAMES, importedBy, loadedBy } from "../core/harness-paths.ts";
import { targetFile } from "../improve/report.ts";

const SKILL_DIR = /(?:^|\/)\.(?:claude|agents)\/skills\/([^/]+)$/;

/** The repo path `--target` names: a skill directory becomes its SKILL.md. */
export function targetPath(target: string | undefined, root: string): string | undefined {
  if (!target) return undefined;
  const t = target.replace(/\\/g, "/").replace(/\/+$/, "").replace(/^\.\//, "");
  if (SKILL_DIR.test(t)) return `${t}/SKILL.md`;
  try {
    if (statSync(resolve(root, t)).isDirectory() && existsSync(join(resolve(root, t), "SKILL.md"))) return `${t}/SKILL.md`;
  } catch {
    // not on disk: a harness path taken as given
  }
  return t;
}

/** The skill a target path belongs to (`.claude/skills/pdf/SKILL.md` → pdf). */
export function skillOf(path: string | undefined): string | undefined {
  return /(?:^|\/)\.(?:claude|agents)\/skills\/([^/]+)\/SKILL\.md$/.exec(path ?? "")?.[1];
}

/** Claude Code memory files outside the harness file list. The agent loads them, so an `@AGENTS.md` in one counts. */
const MEMORY_ROOTS = ["CLAUDE.local.md", ".claude/CLAUDE.md"];

/**
 * The harness files plus the repo's CLAUDE.local.md and .claude/CLAUDE.md when they exist. Use it for
 * the import check: refine's harness file list leaves them out, but an arm run loads them.
 */
export function withMemoryRoots(root: string, files: readonly { path: string; text: string }[]): { path: string; text: string }[] {
  const out = [...files];
  for (const p of MEMORY_ROOTS) {
    if (out.some((f) => f.path === p)) continue;
    try {
      out.push({ path: p, text: readFileSync(join(root, p), "utf8") });
    } catch {
      // not in this repo
    }
  }
  return out;
}

/**
 * The file a refine round edits when --target is not given: the one the agents load, chosen as
 * `improve` chooses where a fix line goes (targetFile: Claude Code reads CLAUDE.md and never
 * AGENTS.md, Codex and most others read AGENTS.md, Gemini CLI reads GEMINI.md). When CLAUDE.md
 * pulls AGENTS.md in with an `@AGENTS.md` import (also from CLAUDE.local.md or .claude/CLAUDE.md),
 * AGENTS.md: Claude Code sees the edit and the shared file is the one that changes. Ties go to
 * Claude Code; with no agents, AGENTS.md when it is the repo's only file, else CLAUDE.md. An agent with no known harness files (a `coding.sh run`
 * wrapper) counts as none, so the repo's own file is used.
 */
export function defaultTarget(root: string, files: readonly { path: string; text: string }[], agents: readonly string[]): string {
  const file = targetFile(root, agents.filter((a) => getAdapter(a)?.harnessFiles));
  return file === "CLAUDE.md" && importedBy("claude-code", withMemoryRoots(root, files)).has("AGENTS.md") ? "AGENTS.md" : file;
}

/**
 * How `agent` reads a repo file: "direct" when it loads it, "import" when a file it loads pulls it
 * in with an `@path` import, "no" when it never does. Undefined when that is not known (an
 * agent or a file the harness table does not cover).
 */
export function targetLoad(agent: string, path: string, files: readonly { path: string; text: string }[]): "direct" | "import" | "no" | undefined {
  const loaded = loadedBy(agent, path);
  if (loaded === true) return "direct";
  if (importedBy(agent, files).has(path)) return "import";
  return loaded === false ? "no" : undefined;
}

/** "(Claude Code loads it)", for a plan line; empty when the agent's files are not known. */
export function targetLoadText(agent: string, path: string, files: readonly { path: string; text: string }[]): string {
  const how = targetLoad(agent, path, files);
  const who = AGENT_NAMES[agent] ?? agent;
  if (how === "direct") return ` (${who} loads it)`;
  if (how === "import") return ` (${who} loads it through an @${path} import)`;
  return "";
}
