// export trajectories: real Claude Code and Codex transcripts imported into a throwaway store,
// then written as ATIF trajectories and OpenAI chat examples. One prompt and one test output in
// the demo session are made longer than the previews the store keeps, with a secret past the
// preview, so the export has to read them back whole and redact them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import * as exportCmd from "../../src/cli/commands/export.ts";
import * as ingestCmd from "../../src/cli/commands/ingest.ts";
import { version } from "../../src/cli/meta.ts";
import type { CliError } from "../../src/cli/output.ts";
import type { AtifTrajectory } from "../../src/eval/atif.ts";
import type { OpenAIExample } from "../../src/eval/openai.ts";
import { SKIP } from "../../src/query/trajectories.ts";
import { FsBlobStore } from "../../src/store/fs-blobs.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { CLI } from "../_cli.ts";
import { FIXTURES } from "../adapters/_helpers.ts";
import { validateAtif } from "../eval/_atif.ts";
import { validateOpenAI } from "../eval/_openai.ts";
import { runCmd, sandbox, type Sandbox } from "./_cmd.ts";

const SID = "11111111-2222-4333-8444-555555555555";
const CHILD = `${SID}:sub:abc123`;
const REAL = "cd0185b0-305a-4df2-92fa-6fc6caffdb55";
const CODEX = ["0193aaaa-1111-7222-8333-444455556666", "0193cccc-1111-7222-8333-444455556666"];
const CODEX_CHILD = "0193bbbb-1111-7222-8333-444455556666";
const ROOTS = [REAL, SID, ...CODEX].sort();
const KEY = ["sk-ant-api03-", "A".repeat(90), "AA"].join("");
const PROMPT_END = "END-OF-PROMPT-7f3a";
const OUTPUT_END = "END-OF-OUTPUT-9c1e";

/** Copy the fixture transcripts into the sandbox's agent homes; the demo session gets its long prompt and output. */
function seedTranscripts(sb: Sandbox): void {
  const projects = join(sb.env.CLAUDE_CONFIG_DIR!, "projects");
  cpSync(join(FIXTURES, "claude-code", "real", "config", "projects"), projects, { recursive: true });
  cpSync(join(FIXTURES, "claude-code", "config", "projects"), projects, { recursive: true });
  mkdirSync(sb.env.CODEX_HOME!, { recursive: true });
  cpSync(join(FIXTURES, "codex", "home", "sessions"), join(sb.env.CODEX_HOME!, "sessions"), { recursive: true });
  const file = join(projects, "-work-demo", `${SID}.jsonl`);
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  for (const l of lines) {
    if (l.message?.content === "Add a sum function in sum.js and run the tests") {
      l.message.content = `Add a sum function in sum.js and run the tests\n${"Some context the prompt carries.\n".repeat(200)}Deploy with ${KEY}\n${PROMPT_END}`;
    }
    const result = Array.isArray(l.message?.content) ? l.message.content.find((b: any) => b.tool_use_id === "toolu_02") : undefined;
    if (result) {
      const long = `${result.content}${" PASS sum.test.js > adds numbers\n".repeat(300)}${OUTPUT_END}\n`;
      result.content = long;
      l.toolUseResult = long;
    }
  }
  writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}

async function ingest(sb: Sandbox): Promise<void> {
  const r = await runCmd(ingestCmd, sb, { flags: { backfill: true, agent: ["claude-code", "codex"] }, json: true });
  assert.equal(r.error, undefined, String(r.error));
}

const lines = <T>(file: string): T[] => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);

interface Manifest {
  format: string;
  coding_sh_version: string;
  created_at: string;
  where: string | null;
  filters: Record<string, unknown>;
  sample?: { n: number; seed: string; matched: number };
  time_range?: { since?: string; until?: string };
  counts: { selected: number; exported: number; skipped: number; cut_fields: number };
  file: string;
  exported: { session_id: string; agent: string }[];
  skipped: { session_id: string; agent: string; reason: string }[];
}
const manifestOf = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;

let sb: Sandbox;
let n = 0;
/** A path in the sandbox no earlier test wrote. */
const fresh = (name: string) => join(sb.root, `${n++}-${name}`);

before(async () => {
  sb = sandbox();
  seedTranscripts(sb);
  await ingest(sb);
});
after(() => sb.cleanup());

describe("export trajectories --format openai", () => {
  let examples: OpenAIExample[];
  before(async () => {
    const out = fresh("openai.jsonl");
    const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { format: "openai", out } });
    assert.equal(r.error, undefined, String(r.error));
    examples = lines<OpenAIExample>(out);
  });

  test("one valid chat fine-tuning example per root session", () => {
    assert.deepEqual(examples.map((x) => x.metadata.session_id).sort(), ROOTS);
    for (const x of examples) assert.deepEqual(validateOpenAI(x), [], String(x.metadata.session_id));
  });

  test("the metadata says who, when and how it went", () => {
    const x = examples.find((e) => e.metadata.session_id === SID)!;
    assert.equal(x.metadata.agent, "claude-code");
    assert.equal(x.metadata.model, "claude-opus-4-5");
    assert.equal(x.metadata.started_at, "2026-11-01T10:00:00.000Z");
    assert.equal(x.metadata.tests_passed, 3);
    assert.equal(x.metadata.tests_failed, 1);
    assert.equal(x.metadata.tool_errors, 1);
    assert.ok((x.metadata.flags as string[]).includes("compaction"));
    assert.equal(typeof x.metadata.cost_usd, "number");
    // The compaction: where it happened, no message for it.
    assert.deepEqual(x.metadata.compactions, [{ message_index: 10, trigger: "manual", tokens_before: 120000, tokens_after: 9000 }]);
    assert.equal(x.messages[10]!.role, "user");
    assert.equal(x.messages[10]!.content, "Thanks!");
    // Transcripts carry no tools list: no tools key.
    assert.equal(x.tools, undefined);
  });

  test("a subagent call's tool message is the subagent's reply", () => {
    const x = examples.find((e) => e.metadata.session_id === SID)!;
    const call = x.messages.flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []) : [])).find((c) => c.function.name === "Agent")!;
    assert.deepEqual(JSON.parse(call.function.arguments), { description: "Find callers", prompt: "List files that import sum.js", subagent_type: "Explore" });
    const answer = x.messages.find((m) => m.role === "tool" && m.tool_call_id === call.id);
    assert.equal(answer?.content, "Only sum.test.js imports sum.js.");
  });

  test("a prompt and a tool output longer than their stored previews come out whole, the secret redacted", async () => {
    const index = await SqliteIndexStore.open(join(sb.env.CODING_SH_HOME!, "index.db"));
    try {
      const stored = JSON.stringify(await index.listEvents(SID));
      assert.ok(!stored.includes(PROMPT_END) && !stored.includes(OUTPUT_END), "the store keeps previews");
    } finally {
      await index.close();
    }
    const x = examples.find((e) => e.metadata.session_id === SID)!;
    const prompt = x.messages.find((m) => m.role === "user")!.content as string;
    assert.ok(prompt.endsWith(PROMPT_END), "whole prompt");
    assert.match(prompt, /Deploy with \[redacted:anthropic-key\]/);
    const output = x.messages.find((m) => m.role === "tool" && m.content.includes("Exit code 1"))!.content as string;
    assert.ok(output.trimEnd().endsWith(OUTPUT_END), "whole tool output");
    assert.ok(!JSON.stringify(examples).includes(KEY));
  });
});

describe("export trajectories --format atif", () => {
  let trajectories: AtifTrajectory[];
  before(async () => {
    const out = fresh("atif.jsonl");
    const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out } });
    assert.equal(r.error, undefined, String(r.error));
    trajectories = lines<AtifTrajectory>(out);
  });

  test("atif is the default; each trajectory passes the ATIF-v1.8 checks the eval export uses", () => {
    assert.deepEqual(trajectories.map((t) => t.session_id).sort(), ROOTS);
    for (const t of trajectories) assert.deepEqual(validateAtif(t), [], t.session_id);
  });

  test("subagents are embedded, the text is whole and redacted", () => {
    const t = trajectories.find((x) => x.session_id === SID)!;
    assert.deepEqual(t.subagent_trajectories?.map((s) => s.session_id), [CHILD]);
    assert.ok(t.steps[0]!.message.endsWith(PROMPT_END));
    assert.ok(t.steps.some((s) => s.observation?.results.some((r) => r.content?.trimEnd().endsWith(OUTPUT_END))));
    const all = JSON.stringify(trajectories);
    assert.ok(!all.includes(KEY));
    assert.match(all, /\[redacted:anthropic-key\]/);
  });
});

describe("selecting sessions", () => {
  test("--where picks the sessions; --out DIR writes the trajectories and a manifest", async () => {
    const dir = fresh("codex");
    const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { format: "openai", where: "agent:codex", out: `${dir}/` }, json: true });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.exported, 2);
    assert.equal(r.json.path, join(dir, "trajectories.jsonl"));
    assert.equal(r.json.manifest, join(dir, "manifest.json"));
    const written = lines<OpenAIExample>(join(dir, "trajectories.jsonl"));
    const m = manifestOf(dir);
    assert.equal(m.format, "openai");
    assert.equal(m.coding_sh_version, version());
    assert.ok(!Number.isNaN(Date.parse(m.created_at)));
    assert.equal(m.where, "agent:codex");
    assert.deepEqual(m.filters, {});
    assert.equal(m.sample, undefined);
    assert.equal(m.file, "trajectories.jsonl");
    assert.deepEqual(m.counts, { selected: 2, exported: 2, skipped: 0, cut_fields: 0 });
    assert.deepEqual(m.skipped, []);
    // Line i of the file is exported[i].
    assert.deepEqual(m.exported, written.map((x) => ({ session_id: x.metadata.session_id, agent: "codex" })));
    assert.deepEqual(m.exported.map((e) => e.session_id).sort(), CODEX);
  });

  test("is:child exports subagent sessions as rows of their own", async () => {
    const out = fresh("children.jsonl");
    const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { format: "openai", where: "is:child", out } });
    assert.equal(r.error, undefined, String(r.error));
    const xs = lines<OpenAIExample>(out);
    assert.deepEqual(xs.map((x) => x.metadata.session_id).sort(), [CODEX_CHILD, CHILD].sort());
    const sub = xs.find((x) => x.metadata.session_id === CHILD)!;
    assert.deepEqual(validateOpenAI(sub), []);
    assert.equal(sub.metadata.parent_session_id, SID);
    assert.equal(sub.messages[0]!.role, "user");
    assert.equal(sub.messages[0]!.content, "List files that import sum.js");
  });

  test("--sample with --seed picks the same sessions every time and the manifest keeps the seed", async () => {
    const picks: string[][] = [];
    for (let i = 0; i < 2; i++) {
      const dir = fresh("sample");
      const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { sample: 2, seed: "42", out: `${dir}/` } });
      assert.equal(r.error, undefined, String(r.error));
      const m = manifestOf(dir);
      assert.deepEqual(m.sample, { n: 2, seed: "42", matched: 4 });
      assert.equal(m.counts.selected, 2);
      picks.push(m.exported.map((e) => e.session_id));
    }
    assert.equal(picks[0]!.length, 2);
    assert.deepEqual(picks[0], picks[1]);
  });
});

describe("--out DIR over an earlier export", () => {
  test("refuses without --force, names the files, and the hint is the command with --force", async () => {
    const dir = fresh("again");
    await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/` } });
    const argv = ["export", "trajectories", "--out", `${dir}/`, "--where", "agent:codex"];
    const again = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/`, where: "agent:codex" }, argv });
    const err = again.error as CliError;
    assert.equal(err.reason, "target_exists");
    assert.match(err.message, /already holds trajectories\.jsonl and manifest\.json/);
    assert.match(err.next[1]!, /^coding\.sh export trajectories --out .* --where agent:codex --force$/);
    const forced = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/`, where: "agent:codex", force: true } });
    assert.equal(forced.error, undefined, String(forced.error));
    assert.equal(manifestOf(dir).counts.exported, 2);
  });

  test("an existing directory counts as DIR without a trailing slash", async () => {
    const dir = fresh("existing");
    mkdirSync(dir);
    const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: dir, where: "agent:codex" } });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(manifestOf(dir).counts.exported, 2);
  });

  test("a path ending in a backslash counts as DIR", async () => {
    const out = `${fresh("backslash")}\\`;
    const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out, where: "agent:codex" }, json: true });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.manifest, join(resolve(out), "manifest.json"));
    assert.equal(manifestOf(resolve(out)).counts.exported, 2);
  });

  test("--force replaces both files by renaming them into place, and leaves no temporary file", async () => {
    const dir = fresh("renamed");
    await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/` } });
    const forced = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/`, where: "agent:codex", force: true } });
    assert.equal(forced.error, undefined, String(forced.error));
    assert.deepEqual(readdirSync(dir).sort(), ["manifest.json", "trajectories.jsonl"]);
    assert.equal(lines(join(dir, "trajectories.jsonl")).length, manifestOf(dir).counts.exported);
  });

  test("a forced run that fails leaves the earlier export as it was", async () => {
    const dir = fresh("failed");
    await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/` } });
    const before = ["manifest.json", "trajectories.jsonl"].map((f) => readFileSync(join(dir, f)));
    // The name this run writes its lines to is taken by a directory: the write fails.
    const squat = join(dir, `.trajectories.jsonl.${process.pid}.tmp`);
    mkdirSync(squat);
    const forced = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/`, where: "agent:codex", force: true } });
    assert.ok(forced.error, "the run fails");
    assert.deepEqual(["manifest.json", "trajectories.jsonl"].map((f) => readFileSync(join(dir, f))), before);
    assert.deepEqual(readdirSync(dir).sort(), [`.trajectories.jsonl.${process.pid}.tmp`, "manifest.json", "trajectories.jsonl"]);
  });

  test("a forced run that can't put its lines in place keeps the earlier manifest and leaves no temporary file", async () => {
    const dir = fresh("rename-fails");
    await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/` } });
    const manifest = readFileSync(join(dir, "manifest.json"));
    // A non-empty directory where the lines go: the rename fails on every OS, as an open file does on Windows.
    rmSync(join(dir, "trajectories.jsonl"));
    mkdirSync(join(dir, "trajectories.jsonl"));
    writeFileSync(join(dir, "trajectories.jsonl", "keep"), "x");
    const forced = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/`, where: "agent:codex", force: true } });
    assert.ok(forced.error, "the run fails");
    assert.deepEqual(readFileSync(join(dir, "manifest.json")), manifest);
    assert.deepEqual(readdirSync(dir).sort(), ["manifest.json", "trajectories.jsonl"]);
  });
});

describe("the manifest's time range", () => {
  test("keeps --since and --until as given, and the times they resolved to", async () => {
    const dir = fresh("range");
    const start = Date.now();
    const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/`, since: "36500d", until: "2100-01-01T00:00:00Z" } });
    const end = Date.now();
    assert.equal(r.error, undefined, String(r.error));
    const m = manifestOf(dir);
    assert.deepEqual(m.filters, { since: "36500d", until: "2100-01-01T00:00:00Z" });
    assert.equal(m.time_range!.until, "2100-01-01T00:00:00.000Z");
    const since = Date.parse(m.time_range!.since!);
    assert.ok(since >= start - 36500 * 86_400_000 && since <= end - 36500 * 86_400_000, m.time_range!.since);
    assert.equal(m.counts.exported, ROOTS.length);
    // No --since or --until: no time range.
    const all = fresh("no-range");
    await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${all}/` } });
    assert.equal(manifestOf(all).time_range, undefined);
  });
});

describe("redaction rules", () => {
  test("a rule added to the config after capture still applies to the export", async () => {
    const config = join(sb.env.CODING_SH_HOME!, "config.toml");
    writeFileSync(config, "[capture]\nredactPatterns = ['END-OF-PROMPT-\\w+']\n");
    try {
      const out = fresh("rule.jsonl");
      const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { format: "openai", out } });
      assert.equal(r.error, undefined, String(r.error));
      const text = readFileSync(out, "utf8");
      assert.ok(!text.includes(PROMPT_END));
      assert.match(text, /\[redacted:pattern\]/);
      assert.ok(text.includes(OUTPUT_END), "only what the rule matches is redacted");
    } finally {
      rmSync(config);
    }
  });
});

describe("sessions without their text", () => {
  test("capture.mode metadata: every session is skipped with the reason, nothing written", async () => {
    const config = join(sb.env.CODING_SH_HOME!, "config.toml");
    writeFileSync(config, '[capture]\nmode = "metadata"\n');
    try {
      const dir = fresh("metadata");
      const r = await runCmd(exportCmd, sb, { positionals: ["trajectories"], flags: { out: `${dir}/` } });
      assert.equal(r.error, undefined, String(r.error));
      assert.equal(readFileSync(join(dir, "trajectories.jsonl"), "utf8"), "");
      const m = manifestOf(dir);
      assert.deepEqual(m.counts, { selected: 4, exported: 0, skipped: 4, cut_fields: 0 });
      assert.deepEqual(m.skipped.map((s) => s.session_id).sort(), ROOTS);
      for (const s of m.skipped) assert.equal(s.reason, SKIP.metadata);
      assert.match(r.stderr, /Exported 0 trajectories \(atif\); skipped 4: capture\.mode is metadata: text is not exported \(4\)/);
    } finally {
      rmSync(config);
    }
  });

  test("a session captured in metadata mode is skipped with the reason, in both formats", async () => {
    const meta = sandbox();
    try {
      seedTranscripts(meta);
      const config = join(meta.env.CODING_SH_HOME!, "config.toml");
      mkdirSync(meta.env.CODING_SH_HOME!, { recursive: true });
      writeFileSync(config, '[capture]\nmode = "metadata"\n');
      await ingest(meta);
      rmSync(config); // full mode again: the sessions stored before still have no text
      for (const format of ["atif", "openai"]) {
        const dir = join(meta.root, format);
        const r = await runCmd(exportCmd, meta, { positionals: ["trajectories"], flags: { format, out: `${dir}/` } });
        assert.equal(r.error, undefined, String(r.error));
        assert.equal(readFileSync(join(dir, "trajectories.jsonl"), "utf8"), "", format);
        const m = manifestOf(dir);
        assert.equal(m.counts.skipped, 4);
        for (const s of m.skipped) assert.equal(s.reason, SKIP.noPrompt);
      }
    } finally {
      meta.cleanup();
    }
  });
});

describe("a text whose blob gc removed", () => {
  // A store of its own: the demo session's whole tool output goes, as gc removes old tool outputs.
  let own: Sandbox;
  before(async () => {
    own = sandbox();
    seedTranscripts(own);
    await ingest(own);
    const index = await SqliteIndexStore.open(join(own.env.CODING_SH_HOME!, "index.db"));
    const blobs = new FsBlobStore(join(own.env.CODING_SH_HOME!, "blobs"));
    try {
      let gone = 0;
      for (const e of await index.listEvents(SID)) {
        for (const ref of e.blobs ?? []) {
          if (e.kind === "tool.end" && (await blobs.getText(ref))?.includes(OUTPUT_END)) {
            await blobs.delete(ref);
            gone++;
          }
        }
      }
      assert.ok(gone > 0, "the tool output had a blob");
    } finally {
      await blobs.close?.();
      await index.close();
    }
  });
  after(() => own.cleanup());

  test("is counted in --json and named in the summary", async () => {
    const dir = join(own.root, "cut");
    const r = await runCmd(exportCmd, own, { positionals: ["trajectories"], flags: { out: `${dir}/`, where: "agent:claude-code" }, json: true });
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.json.cut_fields, 1);
    assert.equal(manifestOf(dir).counts.cut_fields, 1);
    const p = spawnSync(process.execPath, ["--no-warnings", CLI, "export", "trajectories", "--where", "agent:claude-code"], { cwd: own.root, env: own.env, encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stderr, /; 1 text still cut \(gc removed the blobs with the whole text\)/);
  });
});

describe("usage", () => {
  test("stdout gets one line per session, stderr a one-line summary", () => {
    const r = spawnSync(process.execPath, ["--no-warnings", CLI, "export", "trajectories", "--format", "openai", "--where", "agent:codex"], { cwd: sb.root, env: sb.env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const xs = r.stdout.trim().split("\n").map((l) => JSON.parse(l) as OpenAIExample);
    assert.deepEqual(xs.map((x) => x.metadata.session_id).sort(), CODEX);
    const note = r.stderr.trim().split("\n");
    assert.equal(note.length, 1, r.stderr);
    assert.match(note[0]!, /Exported 2 trajectories \(openai\)$/);
  });

  test("formats belong to their kind; --json needs --out; --seed needs --sample", async () => {
    const err = async (positionals: string[], flags: Record<string, string | number | boolean>, json = false) => (await runCmd(exportCmd, sb, { positionals, flags, json })).error as CliError;
    assert.match((await err(["trajectories"], { format: "csv" })).message, /--format must be one of atif, openai for trajectories/);
    const wrongKind = await err(["sessions"], { format: "openai" });
    assert.match(wrongKind.message, /--format openai writes trajectories, not session rows/);
    assert.match((await err(["trajectories"], {}, true)).message, /drop --json, or add --out/);
    assert.match((await err(["trajectories"], { seed: "1" })).message, /--seed needs --sample/);
    assert.match((await err(["sessions"], { sample: 2 })).message, /--sample only applies to export trajectories/);
  });
});
