import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { claudeCode } from "../../src/adapters/claude-code.ts";
import { defaultConfig } from "../../src/core/config.ts";
import { ingest, spoolScrubKey } from "../../src/core/ingest.ts";
import { createRedactor } from "../../src/core/redact.ts";
import { reparse } from "../../src/core/reparse.ts";
import { readSpoolFile } from "../../src/core/spool-read.ts";
import { scrubRawFile, scrubSpoolFile } from "../../src/core/spool-scrub.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";

const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

// Built from parts so no secret-looking literal sits in the source.
const SECRET = ["wJalrXUtnFEMI", "/K7MDENG/bPxRfiCYEXAMPLEKEY"].join("");
const BOM = String.fromCharCode(0xfeff);

function setup() {
  const root = mkdtempSync(join(tmpdir(), "csh-scrub-"));
  roots.push(root);
  const env = { CODING_SH_HOME: join(root, "home"), HOME: join(root, "user") };
  const config = defaultConfig(env);
  const raw = join(env.CODING_SH_HOME, "spool", "claude-code", "raw");
  mkdirSync(raw, { recursive: true });
  const spool = join(env.CODING_SH_HOME, "spool", "claude-code", "2026-11-06.1.jsonl");
  const payload = (stdout: string, pretty = false) => {
    const doc = { hook_event_name: "PostToolUse", session_id: "s1", cwd: join(root, "work"), tool_name: "Bash", tool_input: { command: "env" }, tool_response: { stdout } };
    return pretty ? JSON.stringify(doc, null, 2) : JSON.stringify(doc);
  };
  const hook = (name: string, text: string, n: number) => {
    const rawFile = join(raw, name);
    writeFileSync(rawFile, text, { mode: 0o600 });
    return JSON.stringify({ v: 0, agent: "claude-code", event: "PostToolUse", ts: 1_700_000_000_000 + n, pid: n, cwd: join(root, "work"), rawFile }) + "\n";
  };
  const run = () => ingest({ config, index: new MemoryIndexStore(), blobs: new MemoryBlobStore(), adapters: new Map([[claudeCode.id, claudeCode]]), env, lock: false });
  return { root, env, raw, spool, payload, hook, run };
}

describe("a spool side file after ingest", () => {
  it("holds the payload with the secret redacted, in the same mode, and its line still names it", async () => {
    const t = setup();
    const text = t.payload(`A=1\nAWS_SECRET_ACCESS_KEY=${SECRET}\nB=2`, true);
    writeFileSync(t.spool, t.hook("1-1-sh.json", text, 1));
    const file = join(t.raw, "1-1-sh.json");
    assert.ok(readFileSync(file, "utf8").includes(SECRET));
    const r = await t.run();
    assert.equal(r.lines, 1);
    const after = readFileSync(file, "utf8");
    assert.ok(!after.includes(SECRET), after);
    assert.equal(JSON.parse(after).hook_event_name, "PostToolUse");
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(t.spool, "utf8")).rawFile, file);
  });

  it("a re-parse of the scrubbed file keeps the session's redaction counts", async () => {
    const t = setup();
    // One payload in a side file, one inline (a day that has passed: ingest rewrites its line).
    writeFileSync(t.spool, t.hook("1-1-rp.json", t.payload(`AWS_SECRET_ACCESS_KEY=${SECRET}`), 1));
    const inline = JSON.parse(t.payload(`AWS_SECRET_ACCESS_KEY=${SECRET}`));
    appendFileSync(t.spool, JSON.stringify({ v: 0, agent: "claude-code", event: "PostToolUse", ts: 1_700_000_000_002, pid: 2, cwd: join(t.root, "work"), raw: { ...inline, tool_use_id: "t2" } }) + "\n");
    const token = ["gh", "p_", "R7kq2Zx9", "Lm4Tv8Wn", "3Hs6Jd1F", "p0Yc5Bg2", "Qe7u"].join("");
    appendFileSync(t.spool, JSON.stringify({ v: 0, agent: "claude-code", event: "UserPromptSubmit", ts: 1_700_000_000_003, pid: 3, cwd: join(t.root, "work"), raw: { hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: join(t.root, "work"), prompt: `use ${token} to push` } }) + "\n");
    const index = new MemoryIndexStore();
    const base = { config: defaultConfig(t.env), index, blobs: new MemoryBlobStore(), env: t.env, adapters: new Map([[claudeCode.id, claudeCode]]) };
    await ingest({ ...base, lock: false });
    const first = (await index.getSession("s1"))?.stats.redactions;
    assert.ok(first && Object.keys(first).length, `counted at ingest: ${JSON.stringify(first)}`);
    assert.ok(!readFileSync(join(t.raw, "1-1-rp.json"), "utf8").includes(SECRET), "the side file is scrubbed");
    assert.ok(!readFileSync(t.spool, "utf8").includes(SECRET), "the inline line is scrubbed");
    assert.ok(!readFileSync(t.spool, "utf8").includes(token), "the prompt line is scrubbed");
    assert.ok(first["github-token"], "the prompt's token is counted");
    // The re-parse reads markers, not the secret: the counts the first pass made stay.
    await reparse({ ...base, all: true });
    assert.deepEqual((await index.getSession("s1"))?.stats.redactions, first);
  });

  it("is left byte for byte when it holds nothing to redact", async () => {
    const t = setup();
    const text = t.payload("hello", true);
    writeFileSync(t.spool, t.hook("2-2-sh.json", text, 2));
    await t.run();
    assert.equal(readFileSync(join(t.raw, "2-2-sh.json"), "utf8"), text);
  });

  it("is not touched while its line is not ingested", async () => {
    const t = setup();
    const text = t.payload(`X=1\nAWS_SECRET_ACCESS_KEY=${SECRET}`);
    writeFileSync(join(t.raw, "3-3-sh.json"), text); // no spool line names it
    await t.run();
    assert.equal(readFileSync(join(t.raw, "3-3-sh.json"), "utf8"), text);
  });

  it("scrubRawFile redacts a payload that is not JSON as text and reports whether it wrote", async () => {
    const t = setup();
    const f = join(t.raw, "4.txt");
    writeFileSync(f, `A=1\nAWS_SECRET_ACCESS_KEY=${SECRET}\n`);
    const r = createRedactor({ redact: ["secrets"] });
    assert.equal(await scrubRawFile(f, r), true);
    assert.ok(!readFileSync(f, "utf8").includes(SECRET));
    assert.equal(await scrubRawFile(f, r), false);
    assert.equal(await scrubRawFile(join(t.raw, "missing.json"), r), false);
  });

  it("scrubRawFile keeps a payload that came as text as text when the rules leave it parsing as JSON", async () => {
    // A hook payload behind two BOMs is text; the hook wrote it as a JSON string. The rules rewrite the
    // document behind the BOM as plain JSON, which must not read back as an object.
    const t = setup();
    const f = join(t.raw, "5.json");
    const text = BOM + JSON.stringify({ hook_event_name: "PostToolUse", env: `AWS_SECRET_ACCESS_KEY=${SECRET}` });
    writeFileSync(f, JSON.stringify(text));
    const r = createRedactor({ redact: ["secrets"] });
    assert.equal(await scrubRawFile(f, r), true);
    const after: unknown = JSON.parse(readFileSync(f, "utf8"));
    assert.equal(typeof after, "string");
    assert.ok(!(after as string).includes(SECRET), after as string);
    assert.equal(await scrubRawFile(f, r), false);
  });
});

describe("a past day's spool file after ingest", () => {
  /** Runs fn while counting opens of path for writing (the in-place scrub opens it "r+"). */
  async function writeOpens(path: string, fn: () => Promise<unknown>): Promise<number> {
    const real = fsp.open;
    let n = 0;
    fsp.open = function (file: Parameters<typeof real>[0], flags?: Parameters<typeof real>[1], ...rest: unknown[]) {
      if (String(file) === path && flags === "r+") n++;
      return (real as (...a: unknown[]) => ReturnType<typeof real>)(file, flags, ...rest);
    } as typeof real;
    syncBuiltinESMExports();
    try {
      await fn();
    } finally {
      fsp.open = real;
      syncBuiltinESMExports();
    }
    return n;
  }
  const line = (t: ReturnType<typeof setup>, n: number, stdout: string) => JSON.stringify({ v: 0, agent: "claude-code", event: "PostToolUse", ts: 1_700_000_000_000 + n, pid: n, cwd: join(t.root, "work"), raw: { ...JSON.parse(t.payload(stdout)), tool_use_id: `t${n}` } }) + "\n";

  it("is not opened for the scrub when ingest found nothing to redact in its lines, and its scrub cursor still moves", async () => {
    const t = setup();
    writeFileSync(t.spool, line(t, 1, "hello") + line(t, 2, "world"));
    const before = readFileSync(t.spool, "utf8");
    const index = new MemoryIndexStore();
    const opens = await writeOpens(t.spool, () => ingest({ config: defaultConfig(t.env), index, blobs: new MemoryBlobStore(), adapters: new Map([[claudeCode.id, claudeCode]]), env: t.env, lock: false }));
    assert.equal(opens, 0);
    assert.equal(readFileSync(t.spool, "utf8"), before);
    assert.equal(await index.getCursor(spoolScrubKey("claude-code/2026-11-06.1.jsonl")), Buffer.byteLength(before));
  });

  it("is still scrubbed when one of its lines holds a secret", async () => {
    const t = setup();
    writeFileSync(t.spool, line(t, 1, "hello") + line(t, 2, `AWS_SECRET_ACCESS_KEY=${SECRET}`));
    const opens = await writeOpens(t.spool, t.run);
    assert.equal(opens, 1);
    assert.ok(!readFileSync(t.spool, "utf8").includes(SECRET));
  });

  it("is scrubbed when it ends in a blank line", async () => {
    const t = setup();
    writeFileSync(t.spool, line(t, 1, `AWS_SECRET_ACCESS_KEY=${SECRET}`) + "\n");
    const index = new MemoryIndexStore();
    await ingest({ config: defaultConfig(t.env), index, blobs: new MemoryBlobStore(), adapters: new Map([[claudeCode.id, claudeCode]]), env: t.env, lock: false });
    assert.ok(!readFileSync(t.spool, "utf8").includes(SECRET));
    assert.equal(await index.getCursor(spoolScrubKey("claude-code/2026-11-06.1.jsonl")), statSync(t.spool).size);
  });

  /** [offset, pid] of each line a reader keeps in the day's spool file. */
  async function kept(t: ReturnType<typeof setup>): Promise<number[][]> {
    const out: number[][] = [];
    for await (const r of readSpoolFile(join(t.env.CODING_SH_HOME, "spool"), t.spool)) out.push([r.offset, r.line.pid]);
    return out;
  }
  // hook.sh appends without looking at the file's end: after a write cut short, its line lands on the fragment.
  it("keeps a whole line glued onto a torn fragment, redacted where it starts, when only that line holds a secret", async () => {
    const t = setup();
    const head = line(t, 1, "hello") + line(t, 2, "world").slice(0, 80);
    writeFileSync(t.spool, head + line(t, 3, `AWS_SECRET_ACCESS_KEY=${SECRET}`));
    const size = statSync(t.spool).size;
    await t.run();
    const after = readFileSync(t.spool, "utf8");
    assert.ok(!after.includes(SECRET));
    assert.equal(statSync(t.spool).size, size);
    assert.ok(after.startsWith(head), "the fragment is left as it was");
    assert.deepEqual(await kept(t), [[0, 1], [Buffer.byteLength(head), 3]]);
  });
  it("blanks a torn fragment that holds a secret up to the whole line glued onto it, which still reads from where it starts", async () => {
    const t = setup();
    const first = line(t, 1, "hello");
    const torn = line(t, 2, `AWS_SECRET_ACCESS_KEY=${SECRET} and more`);
    const fragment = torn.slice(0, torn.indexOf(" and more") + 4);
    const glued = line(t, 3, "world");
    writeFileSync(t.spool, first + fragment + glued);
    await t.run();
    assert.equal(readFileSync(t.spool, "utf8"), `${first}${" ".repeat(fragment.length - 1)}\n${glued}`);
    assert.deepEqual(await kept(t), [[0, 1], [Buffer.byteLength(first + fragment), 3]]);
  });
  it("moves a text payload that grows past its line to a side file that reads back as text", async () => {
    // Text behind a BOM: the email rule rewrites the document behind it as plain JSON, longer than the line.
    const t = setup();
    const doc: Record<string, string> = {};
    for (let i = 0; i < 20; i++) doc[`e${i}`] = "u@example.test";
    const raw = BOM + JSON.stringify(doc);
    writeFileSync(t.spool, `${JSON.stringify({ v: 0, agent: "claude-code", event: "PostToolUse", ts: 1_700_000_000_001, pid: 1, raw })}\n`);
    const spoolDir = join(t.env.CODING_SH_HOME, "spool");
    assert.equal(await scrubSpoolFile(spoolDir, t.spool, () => createRedactor({ redact: ["secrets", "email"] })), 1);
    const lines = [];
    for await (const r of readSpoolFile(spoolDir, t.spool)) lines.push(r.line);
    assert.equal(lines.length, 1);
    assert.match(String(lines[0]!.rawFile), /^raw\//);
    assert.equal(typeof lines[0]!.raw, "string", JSON.stringify(lines[0]!.raw));
    assert.ok(!(lines[0]!.raw as string).includes("u@example.test"));
  });
});
