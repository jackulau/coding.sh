// eval_init's notes and errors over MCP name its own arguments and the MCP tools that do the same,
// never a CLI flag the tool does not take: the note on flagged sessions left out, the note on
// sessions past the pool, the error when there are no sessions, and each rewrite of eval init's
// CLI text, with prose left as it is.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { openContext } from "../../src/core/context.ts";
import { REFOLD_CURSOR } from "../../src/core/ingest.ts";
import { buildSession, foldStamp } from "../../src/core/sessions.ts";
import type { Session } from "../../src/core/types.ts";
import { CANDIDATE_POOL } from "../../src/eval/candidates.ts";
import { NOT_READ_HINT } from "../../src/eval/init.ts";
import { createCodingShMcp } from "../../src/mcp/server.ts";
import { initTextForMcp } from "../../src/mcp/tools.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { cleanup, makeWorld, type World } from "./helpers.ts";

const H = 3600e3;
let n = 0;
function ev(sessionId: string, ts: number, kind: AgentEvent["kind"], payload: Record<string, unknown> = {}, extra: Partial<AgentEvent> = {}): AgentEvent {
  return { id: `${sessionId}-t${n++}`, v: 0, sessionId, agent: "claude-code", ts, kind, payload, ...extra };
}

/** A git repository with one commit, under the world. */
function gitRepo(w: World): { root: string; head: string } {
  const root = join(w.root, "repos", "app");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "test.mjs"), "process.exit(0);\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "start");
  return { root, head: git("rev-parse", "HEAD") };
}

/** One eval_init or other tool call over MCP from `cwd`: its text and structured result. */
async function mcpCall(w: World, cwd: string, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string; data: Record<string, unknown> }> {
  // In-process MCP reads resolve agent homes through process.env: point them at the world.
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { HOME: w.env.HOME, USERPROFILE: w.env.HOME });
  const mcp = createCodingShMcp({ env: w.env, cwd, log: () => {}, now: () => w.now, autoIngest: async () => ({ pendingFiles: 0, indexing: false }) });
  try {
    const r = await mcp.server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const res = r!.result as { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, unknown> };
    return { isError: res.isError, text: res.content[0]!.text, data: res.structuredContent };
  } finally {
    await mcp.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function seedStore(w: World, sessions: Session[], events: AgentEvent[]): Promise<void> {
  const ctx = await openContext({ env: w.env, cwd: w.root });
  try {
    if (events.length) await ctx.index.putEvents(events);
    for (const s of sessions) await ctx.index.upsertSession(s);
    // Folded by this build, as an ingest leaves a store: no refold puts the flags back.
    await ctx.index.setCursor(REFOLD_CURSOR, foldStamp());
  } finally {
    await ctx.close();
  }
}

/** A CLI flag (`--repo`) or a coding.sh command in `text`. */
const CLI = /(^|[\s(])--[a-z]|coding\.sh /;

describe("eval_init's notes over MCP", () => {
  let w: World;
  let repo: { root: string; head: string };
  let notes: string[] = [];
  before(async () => {
    w = makeWorld();
    repo = gitRepo(w);
    const at = { cwd: repo.root, repo: { root: repo.root, head: repo.head, branch: "main" } };
    const G = "good";
    const g0 = w.now - H;
    const good = [
      ev(G, g0, "session.start", {}, at),
      ev(G, g0 + 1000, "user.message", { text: "Fix the failing test in test.mjs" }, at),
      ev(G, g0 + 2000, "tool.start", { tool: "Bash", toolUseId: "b1", input: { command: "node test.mjs" } }, at),
      ev(G, g0 + 3000, "tool.end", { tool: "Bash", toolUseId: "b1", ok: false, output: "Error: expected 3 to equal 4" }, { ...at, durationMs: 1000 }),
      ev(G, g0 + 4000, "tool.start", { tool: "Edit", toolUseId: "e1", input: { file_path: "test.mjs" } }, at),
      ev(G, g0 + 4050, "tool.end", { tool: "Edit", toolUseId: "e1", ok: true }, { ...at, durationMs: 50 }),
      ev(G, g0 + 4100, "file.change", { path: "test.mjs", op: "modify" }, at),
      ev(G, g0 + 60_000, "session.end", { reason: "exit" }, at),
    ];
    const built = buildSession(good);
    const sessions: Session[] = [{ ...built, flags: [...built.flags, "test-failures"] }];
    const events = [...good];
    // Flagged and older than "good", with no prompt, so none can become a task: 203 flagged sessions
    // in the window, and the newest 200 ("good" and 199 of these) are ranked.
    for (let i = 0; i < CANDIDATE_POOL + 2; i++) {
      const id = `extra-${String(i).padStart(3, "0")}`;
      const start = ev(id, w.now - 2 * H - i * 1000, "session.start", {}, at);
      events.push(start);
      sessions.push({ ...buildSession([start]), flags: ["test-failures"] });
    }
    await seedStore(w, sessions, events);
    const r = await mcpCall(w, repo.root, "eval_init", { name: "from-mcp", confirm: true, source: "sessions", verifier: "node test.mjs" });
    assert.notEqual(r.isError, true, r.text);
    assert.deepEqual((r.data.files as string[]).filter((f) => f.includes("/tasks/")).length, 1, r.text);
    notes = r.data.notes as string[];
  });
  after(() => cleanup());

  it("the note on flagged sessions that can't become a task names eval_candidates and its arguments", () => {
    const left = notes.find((x) => x.startsWith("left out "));
    assert.ok(left, notes.join("\n"));
    assert.match(left, /^left out 199 flagged session\(s\) that can't become a task: 199 with no user prompt \(eval_candidates with `flagged: true` and `includeRejected: true` lists them\)$/);
    assert.doesNotMatch(left, CLI);
  });

  it("the note on sessions past the pool names sessionIds, not --session", () => {
    const notRead = notes.find((x) => x.includes("not read"));
    assert.ok(notRead, notes.join("\n"));
    assert.equal(notRead, `Read the newest ${CANDIDATE_POOL} sessions in scope; 3 older sessions not read. \`sessionIds\` drafts from one of them.`);
    assert.doesNotMatch(notRead, CLI);
  });

  it("no note names a CLI flag or command", () => {
    assert.ok(notes.length >= 2, notes.join("\n"));
    for (const note of notes) assert.doesNotMatch(note, CLI, note);
  });
});

describe("eval_init errors and skill notes over MCP", () => {
  let w: World;
  before(() => {
    w = makeWorld();
  });
  after(() => cleanup());

  it("with no failed sessions, names sessionIds and eval_candidates' repo and since, not --repo", async () => {
    const docs = join(w.root, "repos", "docs");
    const r = await mcpCall(w, docs, "eval_init", { name: "none", confirm: true, source: "sessions" });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /^no failed or flagged sessions in .+ in the last 14 days \(eval_candidates with `flagged: true` lists them\); name sessions with `sessionIds`, such as those eval_candidates lists with `repo` \(another checkout, or all\) or a longer `since`$/);
    assert.doesNotMatch(r.text, CLI);
  });

  it("a skill suite with no prompts says to pass should and shouldNot, not --draft", async () => {
    const skill = join(w.root, "skills", "pdf");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "---\nname: pdf\ndescription: Read and fill PDF forms\n---\n\nUse pdftk.\n");
    const r = await mcpCall(w, w.root, "eval_init", { name: "pdf-routing", confirm: true, source: "skill", skill });
    assert.notEqual(r.isError, true, r.text);
    const todo = (r.data.notes as string[]).find((x) => x.startsWith("replace the "));
    assert.equal(todo, "replace the TODO: prompts in triggers.toml (aim for 10 or more per side), or write them and call eval_init again with `should`, `shouldNot` and `force: true`");
  });
});

describe("initTextForMcp", () => {
  it("rewrites each CLI hint eval init writes to what an MCP caller passes", () => {
    assert.equal(
      initTextForMcp("left out 2 flagged session(s) that can't become a task: 1 subagent, 1 with a run id (CODING_SH_RUN_ID) (coding.sh eval candidates --all lists them)"),
      "left out 2 flagged session(s) that can't become a task: 1 subagent, 1 with a run id (CODING_SH_RUN_ID) (eval_candidates with `flagged: true` and `includeRejected: true` lists them)",
    );
    assert.equal(initTextForMcp(NOT_READ_HINT), "`sessionIds` drafts from one of them.");
    assert.equal(
      initTextForMcp("in the last 14 days (coding.sh eval candidates --flagged lists them); name sessions with --session <id>, or look in another checkout with --repo <DIR|all>"),
      "in the last 14 days (eval_candidates with `flagged: true` lists them); name sessions with `sessionIds`, such as those eval_candidates lists with `repo` (another checkout, or all) or a longer `since`",
    );
    assert.equal(
      initTextForMcp('skipped session x_ab12: session x_ab12 has no user prompt to use as the instruction; draft it with coding.sh eval new x_ab12 --instruction "<what the agent was asked to do>"'),
      "skipped session x_ab12: session x_ab12 has no user prompt to use as the instruction; draft it with eval_from_session, passing `sessionId` x_ab12 and an `instruction` (what the agent was asked to do)",
    );
    // The verifier is one sh word, quoted or not; a note after it (the error joins them with "; ") stays.
    for (const v of ["npm", "'npm test'", "'node -e '\\''x'\\'''"]) {
      assert.equal(
        initTextForMcp(`draft it with coding.sh eval new s1 --instruction "<what the agent was asked to do>" --verifier ${v}; t: verifier guessed (npm test)`),
        "draft it with eval_from_session, passing `sessionId` s1 and an `instruction` (what the agent was asked to do), and the same `verifier`; t: verifier guessed (npm test)",
        v,
      );
    }
    assert.equal(
      initTextForMcp("evals/x has files eval init did not write, or that changed since: notes.md. Move them out first, or ask the user and pass --force-all (it deletes them) only once they approve"),
      "evals/x has files eval init did not write, or that changed since: notes.md. Move them out first, once the user approves: eval_init does not delete files it did not write",
    );
    assert.equal(
      initTextForMcp("replace the TODO: prompts in triggers.toml (aim for 10 or more per side), or rerun with --draft to have a model write them"),
      "replace the TODO: prompts in triggers.toml (aim for 10 or more per side), or write them and call eval_init again with `should`, `shouldNot` and `force: true`",
    );
  });

  it("leaves prose, and commands only the user runs, as they are", () => {
    for (const prose of [
      "t: the session's end state passes the verifier, so its diff is kept as reference.patch, not a near miss; check that it is a correct fix, then coding.sh eval validate",
      "look in another checkout, or rerun the session with a model",
      "3 cases: grow toward 20 to 50 from real failures; a small suite only shows large changes",
    ]) {
      assert.equal(initTextForMcp(prose), prose);
    }
  });
});
