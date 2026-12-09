// coding.sh purge --literal: a secret in a payload, a tool command, a title, a label,
// a blob, a saved fold and the spool ends with no copy anywhere on disk; the index
// stays intact, search still works and every blob still matches its hash.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseLiterals, purgeWait } from "../../src/cli/commands/purge.ts";
import { shadowRepoPath, snapshot } from "../../src/core/snapshot.ts";
import { entryBytes, markRecording, readRecording, recordingPath, unmarkRecording, writeRecording, type LlmEntry } from "../../src/llmcache/store.ts";
import type { AgentEvent } from "../../src/schema/index.ts";
import { searchableText } from "../../src/store/common.ts";
import { FsBlobStore } from "../../src/store/fs-blobs.ts";
import { closeBlobs, fsBlobs } from "./_blobs.ts";
import { PURGE_MARKER, purgeLiterals, removeIndexCopies, Scrubber } from "../../src/store/purge.ts";
import { MIGRATIONS, SQLITE_SCHEMA_VERSION, SqliteIndexStore } from "../../src/store/sqlite.ts";
import { backupPath, undonePath } from "../../src/store/upgrade.ts";
import { FIXTURES, tmpEnv, type TmpEnv } from "../adapters/_helpers.ts";
import { cli, event, ok, seed, session } from "../query/_seed.ts";

// Neither matches a redaction rule: the case purge exists for is a value the redactor missed.
const SECRET = "hunter2-correct-horse-battery-staple";
const QUOTED = 'pa"ss\\word-7781'; // JSON-escaped in stored text: pa\"ss\\\\word-7781

/** Every regular file under `dir`. */
function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

const forms = (s: string): string[] => [s, JSON.stringify(s).slice(1, -1)];
const holds = (buf: Buffer, s: string): boolean => forms(s).some((f) => buf.includes(Buffer.from(f)));

async function seedStore(env: TmpEnv): Promise<{ blobRef: string; cleanRef: string; spoolFile: string; spoolSize: number }> {
  const blobs = fsBlobs(join(env.dataHome, "blobs"));
  const blobRef = await blobs.put(`$ env\nAPI_TOKEN=${SECRET}\nPATH=/usr/bin\n`);
  const cleanRef = await blobs.put("nothing to see here");
  await seed(env.dataHome, {
    sessions: [session("s1", { title: `deploy with ${SECRET}` }), session("s2")],
    events: [
      event("s1", 1, { payload: { text: `my token is ${SECRET} keep it safe` } }),
      event("s1", 2, { kind: "tool.start", payload: { tool: "Bash", input: { command: `curl -H 'Authorization: ${SECRET}' https://x` } } }),
      event("s1", 3, { kind: "tool.end", payload: { tool: "Bash", ok: true, outputRef: blobRef }, blobs: [blobRef] } as never),
      event("s1", 4, { payload: { text: `the password is ${QUOTED}` } }),
      event("s2", 1, { payload: { text: "hello unrelated" } }),
      event("s2", 2, { kind: "tool.end", payload: { tool: "Read", ok: true, outputRef: cleanRef }, blobs: [cleanRef] } as never),
    ],
    labels: [{ id: "l1", sessionId: "s1", criterion: "safe", value: "fail", note: `leaked ${SECRET}`, by: "me", ts: 1 } as never],
  });
  const store = await SqliteIndexStore.open(join(env.dataHome, "index.db"));
  await store.close();
  const db = new DatabaseSync(join(env.dataHome, "index.db"));
  db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, 1)").run("fold:s1", "opaque fold bytes");
  db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, 1)").run("other:x", JSON.stringify({ seen: SECRET }));
  db.close();
  const spoolDir = join(env.dataHome, "spool", "claude-code");
  mkdirSync(spoolDir, { recursive: true });
  const spoolFile = join(spoolDir, "2026-11-01.jsonl");
  writeFileSync(spoolFile, JSON.stringify({ prompt: `use ${SECRET}`, q: QUOTED }) + "\n" + JSON.stringify({ prompt: "fine" }) + "\n");
  return { blobRef, cleanRef, spoolFile, spoolSize: statSync(spoolFile).size };
}

describe("coding.sh purge --literal", () => {
  let env: TmpEnv;
  let seeded: Awaited<ReturnType<typeof seedStore>>;
  let secrets = "";

  before(async () => {
    env = tmpEnv();
    seeded = await seedStore(env);
    secrets = join(env.root, "leaked.txt");
    writeFileSync(secrets, `${SECRET}\r\n\n${QUOTED}\n`);
  });
  after(async () => {
    await closeBlobs();
    env.restore();
  });

  test("--dry-run counts every copy and changes nothing", () => {
    const before = readFileSync(join(env.dataHome, "index.db"));
    const r = ok(["purge", "--literal", secrets, "--dry-run", "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.outcome, "planned");
    assert.equal(j.values, 2);
    assert.equal(j.events, 3);
    assert.equal(j.sessions, 1);
    assert.equal(j.otherRows, 2); // the label and the other:x kv row
    assert.equal(j.blobs, 1);
    assert.equal(j.files, 1);
    assert.equal(j.foldsDropped, 1);
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
    assert.ok(holds(readFileSync(join(env.dataHome, "index.db")), SECRET) || holds(before, SECRET));
    assert.ok(holds(readFileSync(seeded.spoolFile), SECRET));
  });

  test("--dry-run finds the same copies when Windows PowerShell wrote the file", () => {
    // `>` and Out-File write UTF-16LE with a byte order mark, Out-File -Encoding utf8 writes UTF-8
    // with one, and a pipe to a program can start with one too.
    const text = `${SECRET}\r\n\r\n${QUOTED}\r\n`;
    const bom = join(env.root, "leaked-utf8-bom.txt");
    const utf16 = join(env.root, "leaked-utf16.txt");
    writeFileSync(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]));
    writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
    const plan = (source: string, input?: string): number[] => {
      const j = JSON.parse(ok(["purge", "--literal", source, "--dry-run", "--json"], {}, input).stdout);
      return [j.values, j.events, j.sessions, j.otherRows, j.blobs, j.files, j.foldsDropped];
    };
    const want = plan(secrets);
    assert.deepEqual(want, [2, 3, 1, 2, 1, 1, 1]);
    assert.deepEqual(plan(bom), want, "UTF-8 with a byte order mark");
    assert.deepEqual(plan(utf16), want, "UTF-16LE with a byte order mark");
    assert.deepEqual(plan("-", `﻿${text}`), want, "stdin that starts with a byte order mark");
  });

  test("the purge leaves no copy in the index, its WAL, the blobs or the spool", async () => {
    const r = ok(["purge", "--literal", secrets]);
    assert.match(r.stderr, /Integrity\s+index and search ok/);
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
    assert.match(r.stderr, /Rotate the secret/);

    for (const f of files(env.dataHome).filter((f) => !f.includes(`${join("", "blobs")}`))) {
      const buf = readFileSync(f);
      assert.ok(!holds(buf, SECRET), `${f} still holds the secret`);
      assert.ok(!holds(buf, QUOTED), `${f} still holds the quoted secret`);
    }
    const blobs = fsBlobs(join(env.dataHome, "blobs"));
    let n = 0;
    for await (const ref of blobs.list()) {
      const data = Buffer.from((await blobs.get(ref))!);
      assert.equal(createHash("sha256").update(data).digest("hex"), ref, "blob matches its hash");
      assert.ok(!holds(data, SECRET));
      n++;
    }
    assert.equal(n, 2);
    assert.equal(await blobs.get(seeded.blobRef), undefined, "the old blob is gone");
    assert.ok(await blobs.get(seeded.cleanRef), "an untouched blob stays");
  });

  test("rows read back scrubbed, refs follow the rewritten blob, the spool keeps its length", async () => {
    const db = new DatabaseSync(join(env.dataHome, "index.db"), { readOnly: true });
    try {
      assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
      const title = (db.prepare("SELECT title FROM sessions WHERE id = 's1'").get() as { title: string }).title;
      assert.equal(title, `deploy with ${PURGE_MARKER}`);
      const msg = JSON.parse((db.prepare("SELECT payload FROM events WHERE id = 's1-e1'").get() as { payload: string }).payload);
      assert.equal(msg.text, `my token is ${PURGE_MARKER} keep it safe`);
      const quoted = JSON.parse((db.prepare("SELECT payload FROM events WHERE id = 's1-e4'").get() as { payload: string }).payload);
      assert.equal(quoted.text, `the password is ${PURGE_MARKER}`);
      const end = db.prepare("SELECT payload, blobs FROM events WHERE id = 's1-e3'").get() as { payload: string; blobs: string };
      const ref = JSON.parse(end.payload).outputRef as string;
      assert.notEqual(ref, seeded.blobRef);
      assert.deepEqual(JSON.parse(end.blobs), [ref]);
      const text = await fsBlobs(join(env.dataHome, "blobs")).getText(ref);
      assert.equal(text, `$ env\nAPI_TOKEN=${PURGE_MARKER}\nPATH=/usr/bin\n`);
      assert.equal(db.prepare("SELECT 1 FROM kv WHERE key = 'fold:s1'").get(), undefined, "the saved fold is dropped");
      assert.equal((db.prepare("SELECT note FROM labels WHERE id = 'l1'").get() as { note: string }).note, `leaked ${PURGE_MARKER}`);
    } finally {
      db.close();
    }
    const spool = readFileSync(seeded.spoolFile, "utf8");
    assert.equal(Buffer.byteLength(spool), seeded.spoolSize);
    const [first, second] = spool.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(first.prompt, `use ${"*".repeat(SECRET.length)}`);
    assert.equal(second.prompt, "fine");
  });

  test("search still works, and finds nothing for the purged value", () => {
    const hits = (q: string) => JSON.parse(ok(["search", q, "--json"]).stdout) as unknown[] | { results?: unknown[]; hits?: unknown[] };
    const count = (v: ReturnType<typeof hits>) => (Array.isArray(v) ? v.length : (v.results ?? v.hits ?? []).length);
    assert.equal(count(hits("hunter2")), 0);
    assert.ok(count(hits("unrelated")) >= 1);
    assert.ok(count(hits("keep it safe")) >= 1, "the scrubbed message is still indexed");
  });

  test("a second purge finds nothing", () => {
    const j = JSON.parse(ok(["purge", "--literal", secrets, "--dry-run", "--json"]).stdout);
    assert.deepEqual([j.events, j.sessions, j.otherRows, j.blobs, j.files], [0, 0, 0, 0, 0]);
  });
});

describe("purge of rows from before index schema v10", () => {
  let env: TmpEnv;
  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, {
      sessions: [session("s1")],
      events: [event("s1", 1, { kind: "tool.end", payload: { tool: "Read", ok: true, output: "nothing here" } }), event("s1", 2, { payload: { text: "fine" } })],
    });
    // What a v9 row keeps until gc --compact empties it: a search_extra copy of its tool
    // text (here holding the secret raw, where the payload would hold it JSON-escaped) and an inline cwd.
    const db = new DatabaseSync(join(env.dataHome, "index.db"));
    db.prepare("UPDATE events SET search_extra = ?, cwd = ? WHERE id = 's1-e1'").run(`Read\n${QUOTED}`, `/home/user/${SECRET}`);
    db.close();
  });
  after(async () => {
    await closeBlobs();
    env.restore();
  });

  test("scrubs search_extra and an inline cwd", () => {
    const secrets = join(env.root, "leaked.txt");
    writeFileSync(secrets, `${SECRET}\n${QUOTED}\n`);
    const j = JSON.parse(ok(["purge", "--literal", secrets, "--json"]).stdout);
    assert.equal(j.events, 1);
    const db = new DatabaseSync(join(env.dataHome, "index.db"), { readOnly: true });
    try {
      const row = db.prepare("SELECT search_extra, cwd FROM events WHERE id = 's1-e1'").get() as { search_extra: string | null; cwd: string };
      assert.equal(row.search_extra, null);
      assert.equal(row.cwd, `/home/user/${PURGE_MARKER}`);
    } finally {
      db.close();
    }
    for (const f of files(env.dataHome)) {
      const buf = readFileSync(f);
      assert.ok(!holds(buf, SECRET) && !holds(buf, QUOTED), `${f} still holds a secret`);
    }
  });
});

describe("purge of an error message", () => {
  let env: TmpEnv;
  before(async () => {
    env = tmpEnv();
    // events.error is a copy of payload.error, and events_error indexes it (index schema v11).
    await seed(env.dataHome, {
      sessions: [session("s1"), session("s2")],
      events: [
        event("s1", 1, { kind: "tool.end", payload: { tool: "Bash", ok: false, error: `auth failed for token ${SECRET}` } }),
        event("s1", 2, { kind: "tool.end", payload: { tool: "Bash", ok: false, error: `bad password ${QUOTED}` } }),
        event("s2", 1, { kind: "tool.end", payload: { tool: "Bash", ok: false, error: "exit code 1" } }),
      ],
    });
  });
  after(async () => {
    await closeBlobs();
    env.restore();
  });

  test("scrubs the error column and its index with the payload, and error: still finds the row", () => {
    const secrets = join(env.root, "leaked.txt");
    writeFileSync(secrets, `${SECRET}\n${QUOTED}\n`);
    const found = (q: string) => (JSON.parse(ok(["sessions", "--where", q, "--json"]).stdout) as { sessions: { id: string }[] }).sessions.map((x) => x.id);
    assert.deepEqual(found("error:hunter2-correct"), ["s1"]);
    const j = JSON.parse(ok(["purge", "--literal", secrets, "--json"]).stdout);
    assert.equal(j.events, 2);
    assert.equal(j.integrity, true);
    const db = new DatabaseSync(join(env.dataHome, "index.db"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT id, error, json_extract(payload, '$.error') AS p FROM events ORDER BY id").all() as { id: string; error: string; p: string }[];
      assert.deepEqual(rows.map((r) => [r.id, r.error]), [["s1-e1", `auth failed for token ${PURGE_MARKER}`], ["s1-e2", `bad password ${PURGE_MARKER}`], ["s2-e1", "exit code 1"]]);
      for (const r of rows) assert.equal(r.error, r.p, "the column is the payload's error");
    } finally {
      db.close();
    }
    for (const f of files(env.dataHome)) {
      const buf = readFileSync(f);
      assert.ok(!holds(buf, SECRET) && !holds(buf, QUOTED), `${f} still holds a secret`);
    }
    assert.deepEqual(found("error:hunter2-correct"), []);
    assert.deepEqual(found('error:"auth failed"'), ["s1"]);
  });
});

// A migration keeps the index as it was next to the new one (index.db.v<N>.bak), and
// upgrade-store --restore keeps the one it replaces (index.db.v<N>.undone). Purge rewrote
// index.db, reported the store clean and left the value in full in the copy beside it.
describe("purge of the copies of the index kept by an upgrade", () => {
  const OLD = SQLITE_SCHEMA_VERSION - 1;
  // Matches no redaction rule; in the store only inside a kept copy by the time --rule runs.
  const TOKEN = "zz-keep-Q7d9KfL2mN4pR8sT";
  let env: TmpEnv;
  let index = "";
  let secrets = "";
  let bak = "";
  let undone = "";
  let killed = "";
  let mine = "";

  /** An index at the schema before this one, as the coding.sh that knew only up to it left it. */
  function storeBefore(file: string, events: AgentEvent[]): void {
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
    for (const m of MIGRATIONS.filter((m) => m.version <= OLD)) {
      db.exec(m.sql);
      m.after?.(db);
      db.prepare("INSERT INTO migrations (version, applied_at) VALUES (?, 0)").run(m.version);
    }
    for (const e of events) {
      const { lastInsertRowid } = db.prepare("INSERT INTO events (id, session_id, ts, agent, kind, payload) VALUES (?, ?, ?, ?, ?, ?)").run(e.id, e.sessionId, e.ts, e.agent, e.kind, JSON.stringify(e.payload));
      const text = searchableText(e);
      if (text !== undefined) db.prepare("INSERT INTO events_fts (rowid, text) VALUES (?, ?)").run(lastInsertRowid, text);
    }
    db.close();
  }

  const copies = (): string[] => readdirSync(env.dataHome).filter((f) => f.startsWith("index.db.v")).sort();

  before(async () => {
    env = tmpEnv();
    index = join(env.dataHome, "index.db");
    mkdirSync(env.dataHome, { recursive: true });
    storeBefore(index, [event("s1", 1, { kind: "tool.end", payload: { tool: "Bash", ok: false, error: `auth failed for token ${SECRET}` } }), event("s1", 2, { payload: { text: "fine" } })]);
    // The first open by this coding.sh migrates the index and keeps the copy.
    await (await SqliteIndexStore.open(index)).close();
    bak = backupPath(index, OLD);
    assert.ok(holds(readFileSync(bak), SECRET), "the migration kept a copy of the index, with the secret in it");
    // What `upgrade-store --restore` keeps, and what a backup killed half-way leaves.
    undone = undonePath(index, SQLITE_SCHEMA_VERSION);
    killed = `${bak}.tmp-4242`;
    copyFileSync(bak, undone);
    copyFileSync(bak, killed);
    // Not a name coding.sh gives a copy: the user's own file, left alone.
    mine = join(env.dataHome, "index.db.vnext.bak");
    writeFileSync(mine, "my notes");
    secrets = join(env.root, "leaked.txt");
    writeFileSync(secrets, `${SECRET}\n`);
  });
  after(async () => {
    await closeBlobs();
    env.restore();
  });

  test("--dry-run names the copies it would delete and deletes none", () => {
    const names = [bak, killed, undone].map((f) => basename(f)).sort();
    const r = ok(["purge", "--literal", secrets, "--dry-run"]);
    assert.match(r.stderr, /Index copies\s+would delete index\.db\.v\d+\.bak, /);
    const j = JSON.parse(ok(["purge", "--literal", secrets, "--dry-run", "--json"]).stdout);
    assert.equal(j.events, 1);
    assert.deepEqual((j.copiesRemoved as string[]).map((f) => basename(f)), names);
    assert.deepEqual(copies(), [...names, basename(mine)].sort());
    assert.ok(holds(readFileSync(bak), SECRET));
  });

  test("the purge leaves the secret in no file of the store, and nothing left to restore it from", () => {
    const r = ok(["purge", "--literal", secrets]);
    assert.match(r.stderr, /Index copies\s+deleted index\.db\.v\d+\.bak, /);
    assert.match(r.stderr, /Integrity\s+index and search ok/);
    for (const f of files(env.dataHome)) assert.ok(!holds(readFileSync(f), SECRET), `${f} still holds the secret`);
    assert.deepEqual(copies(), [basename(mine)], "only a file coding.sh did not name stays");
    const back = cli(["upgrade-store", "--restore", "--yes", "--json"]);
    assert.equal(back.status, 1);
    assert.equal(JSON.parse(back.stderr.trim().split("\n").pop()!).reason, "no_backup");
    const again = JSON.parse(ok(["purge", "--literal", secrets, "--json"]).stdout);
    assert.equal(again.copiesRemoved, undefined, "absent when there is no copy");
  });

  test("--rule deletes a kept copy too, though it can't look inside one", () => {
    // The index no longer holds the token (an earlier purge, a gc); the copy from before still does.
    writeFileSync(bak, `token ${TOKEN}`);
    const dry = JSON.parse(ok(["purge", "--rule", "zz-keep-[A-Za-z0-9]{16}", "--dry-run", "--json"]).stdout);
    assert.equal(dry.ruleMatches, 0);
    assert.deepEqual(dry.copiesRemoved, [bak]);
    assert.ok(existsSync(bak), "a dry run deletes nothing");
    const r = ok(["purge", "--rule", "zz-keep-[A-Za-z0-9]{16}"]);
    assert.match(r.stderr, /Index copies\s+deleted index\.db\.v\d+\.bak:/);
    assert.match(r.stderr, /Nothing else to purge/);
    assert.equal(existsSync(bak), false);
    assert.match(ok(["purge", "--rule", "zz-keep-[A-Za-z0-9]{16}"]).stderr, /Nothing to purge/);
  });

  test("a copy that can't be deleted is named, and purge exits 1 until it is gone", () => {
    // A folder under a copy's name stands in for a file another process keeps open on Windows.
    mkdirSync(undone);
    writeFileSync(join(undone, "held"), SECRET);
    assert.deepEqual(removeIndexCopies(index, true), { copiesRemoved: [undone] });
    const r = cli(["purge", "--literal", secrets]);
    assert.equal(r.status, 1, r.stderr);
    assert.ok(r.stderr.includes(`couldn't delete ${undone}`), r.stderr);
    assert.doesNotMatch(r.stderr, /Rotate the secret|No copies/);
    const j = cli(["purge", "--literal", secrets, "--json"]);
    assert.equal(j.status, 1);
    assert.deepEqual(JSON.parse(j.stdout).copiesKept, [undone]);
    const rule = cli(["purge", "--rule", "zz-keep-[A-Za-z0-9]{16}"]);
    assert.equal(rule.status, 1, rule.stderr);
    assert.doesNotMatch(rule.stderr, /Nothing/);
  });
});

describe("purge input and store checks", () => {
  let env: TmpEnv;
  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, { sessions: [session("s1")] });
  });
  after(async () => {
    await closeBlobs();
    env.restore();
  });

  test("reads stdin with --literal -", () => {
    const j = JSON.parse(ok(["purge", "--literal", "-", "--dry-run", "--json"], {}, `${SECRET}\n`).stdout);
    assert.equal(j.values, 1);
    assert.equal(j.events, 0);
  });

  test("never echoes a value typed on the command line", () => {
    // A secret pasted as an argument, as a flag value, as an unknown option or into --literal by mistake.
    const tries = [["purge", SECRET], ["purge", "--dry-run", SECRET], ["purge", `--${SECRET}`], ["purge", `--dry-run=${SECRET}`], ["purge", "--literal", SECRET], ["purge", "--literal", `./${SECRET}`]];
    for (const args of tries) {
      for (const json of [false, true]) {
        const r = cli(json ? [...args, "--json"] : args);
        assert.equal(r.status, 2, args.join(" "));
        assert.ok(!r.stderr.includes(SECRET) && !r.stdout.includes(SECRET), `${args.join(" ")} echoed the value: ${r.stderr}`);
        assert.ok(!r.stderr.includes(SECRET.slice(0, 12)), args.join(" "));
      }
    }
    assert.match(cli(["purge", SECRET]).stderr, /Unexpected argument \(value not shown\)/);
    assert.match(cli(["purge", "--literal", SECRET]).stderr, /no such file/);
    // Other commands still name the stray argument, which is what a typo needs.
    assert.match(cli(["status", "extra-arg"]).stderr, /"extra-arg"/);
  });

  test("refuses values on the command line, short values and a missing file", () => {
    assert.equal(cli(["purge", SECRET]).status, 2);
    assert.equal(cli(["purge"]).status, 2);
    const short = cli(["purge", "--literal", "-"], {}, "abc123\n");
    assert.equal(short.status, 2);
    assert.match(short.stderr, /shorter than 8/);
    assert.equal(cli(["purge", "--literal", join(env.root, "nope.txt")]).status, 2);
    assert.equal(cli(["purge", "--literal", "-"], {}, "\n\n").status, 2);
  });

  test("a non-SQLite store gets a clear error without its credentials", () => {
    const r = cli(["purge", "--literal", "-"], { CODING_SH_STORE_URL: "postgres://admin:s3cretpw@db.example/csh" }, `${SECRET}\n`);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /rewrites the SQLite index/);
    assert.ok(!r.stderr.includes("s3cretpw"));
    const slash = cli(["purge", "--literal", "-"], { CODING_SH_STORE_URL: "postgres://admin:s3cr/etpw@db.example/csh" }, `${SECRET}\n`);
    assert.equal(slash.status, 1);
    assert.match(slash.stderr, /this store is postgres:\/\/admin:\*\*\*@db\.example\/csh/);
    assert.ok(!slash.stderr.includes("etpw"), slash.stderr);
  });
});

describe("Scrubber", () => {
  test("replaces raw and JSON-escaped forms, longest value first", () => {
    const s = new Scrubber(["abcdefgh", "abcdefgh-longer"]);
    assert.equal(s.text("x abcdefgh-longer y abcdefgh"), `x ${PURGE_MARKER} y ${PURGE_MARKER}`);
    assert.deepEqual(s.value({ k: ["abcdefgh"], abcdefgh: 1 }), { k: [PURGE_MARKER], [PURGE_MARKER]: 1 });
    const q = new Scrubber([QUOTED]);
    assert.equal(q.json(JSON.stringify({ a: `x${QUOTED}` })), JSON.stringify({ a: `x${PURGE_MARKER}` }));
    assert.ok(q.hit(JSON.stringify(QUOTED)));
  });

  test("masks the same number of bytes, skipping an escaped look-alike", () => {
    const s = new Scrubber(["nabcdefgh"]);
    const line = Buffer.from(JSON.stringify({ a: "\nabcdefgh", b: "nabcdefgh" }));
    const ranges = s.maskRanges(line);
    assert.equal(ranges.length, 1, "the \\n-prefixed text is a newline plus abcdefgh, not the value");
    assert.equal(line.toString("latin1").slice(ranges[0]!.start, ranges[0]!.start + ranges[0]!.length), "nabcdefgh");
  });

  test("blob bytes are rewritten only when they hold a value", () => {
    const s = new Scrubber([SECRET]);
    assert.equal(s.bytes(Buffer.from("clean")), undefined);
    assert.equal(Buffer.from(s.bytes(Buffer.from(`a ${SECRET} é`))!).toString("utf8"), `a ${PURGE_MARKER} é`);
  });

  test("CODING_SH_PURGE_WAIT_MS sets the wait in whole milliseconds; anything else keeps the defaults", () => {
    assert.deepEqual(purgeWait({ CODING_SH_PURGE_WAIT_MS: "200" }), { waitMs: 200 });
    assert.deepEqual(purgeWait({ CODING_SH_PURGE_WAIT_MS: " 0 " }), { waitMs: 0 });
    for (const v of [undefined, "", "  ", "-1", "1.5", "5s", "abc"]) assert.deepEqual(purgeWait({ CODING_SH_PURGE_WAIT_MS: v }), {}, String(v));
  });

  test("parseLiterals keeps inner spaces, drops blank lines and CR", () => {
    assert.deepEqual(parseLiterals("a b c d e\r\n\n  \nxyz12345\na b c d e\n"), ["a b c d e", "xyz12345"]);
  });

  test("purgeLiterals refuses a short value", async () => {
    await assert.rejects(purgeLiterals({ dbPath: ":memory:", blobs: new FsBlobStore(join(process.cwd(), "no-such-dir")), literals: ["short"] }), /shorter than 8/);
  });
});

describe("coding.sh purge --rule and eval run dirs", () => {
  // Two tokens of one shape, a short value the rule also matches, and an eval run dir holding them.
  const TOKEN_A = "zz-live-Q7d9KfL2mN4pR8sT";
  const TOKEN_B = "zz-live-W3xY6zA1bC5dE9fG";
  const RULE = "zz-live-[A-Za-z0-9]{16}|k-[0-9]{3}";
  let env: TmpEnv;
  let runFile = "";
  let gitFile = "";

  before(async () => {
    env = tmpEnv();
    const blobs = fsBlobs(join(env.dataHome, "blobs"));
    const blobRef = await blobs.put(`export TOKEN=${TOKEN_B}\n`);
    await seed(env.dataHome, {
      sessions: [session("s1", { title: `rotate ${TOKEN_A}` }), session("s2")],
      events: [
        event("s1", 1, { payload: { text: `token ${TOKEN_A} and a short k-123 one` } }),
        event("s1", 2, { kind: "tool.end", payload: { tool: "Bash", ok: true, outputRef: blobRef }, blobs: [blobRef] } as never),
        event("s2", 1, { payload: { text: "nothing here" } }),
      ],
    });
    // An eval run kept on disk: the agent's transcript under its HOME, and a git object in its work tree.
    const projects = join(env.dataHome, "runs", "run_01", "home", ".claude", "projects", "work");
    mkdirSync(projects, { recursive: true });
    runFile = join(projects, "t.jsonl");
    writeFileSync(runFile, JSON.stringify({ type: "user", text: `use ${TOKEN_B} and ${SECRET}` }) + "\n");
    const objects = join(env.dataHome, "runs", "run_01", "work", ".git", "objects");
    mkdirSync(objects, { recursive: true });
    gitFile = join(objects, "ab");
    writeFileSync(gitFile, `raw ${TOKEN_A}`);
  });
  after(async () => {
    await closeBlobs();
    env.restore();
  });

  test("--literal also masks eval run files, same length, and leaves .git alone", () => {
    const secrets = join(env.root, "one.txt");
    writeFileSync(secrets, `${SECRET}\n`);
    const size = statSync(runFile).size;
    const j = JSON.parse(ok(["purge", "--literal", secrets, "--json"]).stdout);
    assert.equal(j.files, 1);
    assert.equal(statSync(runFile).size, size);
    assert.ok(!readFileSync(runFile, "utf8").includes(SECRET));
    assert.ok(readFileSync(runFile, "utf8").includes(TOKEN_B), "only the given value goes");
  });

  test("--rule --dry-run counts the distinct matches and never prints them", () => {
    const r = ok(["purge", "--rule", RULE, "--dry-run", "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.outcome, "planned");
    assert.equal(j.ruleMatches, 2);
    assert.equal(j.shortMatches, 1, "k-123 is under 8 characters and left alone");
    assert.equal(j.events, 1);
    assert.equal(j.sessions, 1);
    assert.equal(j.blobs, 1);
    assert.equal(j.files, 1);
    for (const t of [TOKEN_A, TOKEN_B]) assert.ok(!r.stdout.includes(t) && !r.stderr.includes(t));
    const text = ok(["purge", "--rule", RULE, "--dry-run"]);
    assert.match(text.stderr, /Rules\s+matched 2 distinct values/);
    assert.ok(!text.stderr.includes(TOKEN_A) && !text.stderr.includes(TOKEN_B));
  });

  test("--rule removes every match from rows, blobs and run files", () => {
    ok(["purge", "--rule", RULE]);
    for (const f of files(env.dataHome).filter((f) => f !== gitFile)) {
      const buf = readFileSync(f);
      assert.ok(!holds(buf, TOKEN_A) && !holds(buf, TOKEN_B), `${f} still holds a token`);
    }
    assert.ok(readFileSync(gitFile, "utf8").includes(TOKEN_A), "a .git object is not rewritten");
    const db = new DatabaseSync(join(env.dataHome, "index.db"), { readOnly: true });
    try {
      const msg = JSON.parse((db.prepare("SELECT payload FROM events WHERE id = 's1-e1'").get() as { payload: string }).payload);
      assert.equal(msg.text, `token ${PURGE_MARKER} and a short k-123 one`);
    } finally {
      db.close();
    }
    const again = JSON.parse(ok(["purge", "--rule", RULE, "--dry-run", "--json"]).stdout);
    assert.equal(again.ruleMatches, 0);
    assert.equal(again.values, 0);
  });

  test("a bad or empty-matching rule is refused without echoing it", () => {
    const bad = cli(["purge", "--rule", `(${TOKEN_A}`]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /not a valid regular expression/);
    assert.ok(!bad.stderr.includes(TOKEN_A));
    const empty = cli(["purge", "--rule", `(${TOKEN_A})?`]);
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /matches empty text/);
    assert.ok(!empty.stderr.includes(TOKEN_A));
    assert.match(cli(["purge", "--rule", "zz-[a-z]{8}", "--rule", "-("]).stderr, /--rule 2 is not a valid/);
  });

  test("a rule matching over 10,000 distinct values is refused", () => {
    const db = new DatabaseSync(join(env.dataHome, "index.db"));
    const put = db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, 1)");
    db.exec("BEGIN");
    for (let i = 0; i < 10_001; i++) put.run(`many:${i}`, JSON.stringify({ v: `word-${String(i).padStart(6, "0")}` }));
    db.exec("COMMIT");
    db.close();
    const r = cli(["purge", "--rule", "word-[0-9]{6}", "--dry-run", "--json"]);
    assert.equal(r.status, 1);
    assert.equal(JSON.parse(r.stderr.trim().split("\n").pop()!).reason, "too_broad");
  });
});

// Every real store holds events with no text (session starts, model calls), which
// the external-content search index never indexes. FTS5's own check against the
// content table counts them as missing, so purge reported every store damaged.
describe("coding.sh purge on a store ingested from a real capture", () => {
  let env: TmpEnv;
  let literal = "";

  before(() => {
    env = tmpEnv();
    const spool = join(env.dataHome, "spool", "claude-code");
    mkdirSync(spool, { recursive: true });
    const lines = readFileSync(join(FIXTURES, "claude-code", "hooks.spool.jsonl"), "utf8").split("${FIXTURES}").join(JSON.stringify(FIXTURES).slice(1, -1));
    writeFileSync(join(spool, "2026-11-01.jsonl"), lines);
    ok(["ingest"]);
    literal = join(env.root, "leaked.txt");
    writeFileSync(literal, "coerces inputs\n");
  });
  after(() => env.restore());

  const kinds = (q: string): string[] => JSON.parse(ok(["search", q, "--json"]).stdout).hits.map((h: { kind: string }) => h.kind);

  test("reports the index intact, and search finds the rewritten text", () => {
    const db = new DatabaseSync(join(env.dataHome, "index.db"), { readOnly: true });
    const n = db.prepare("SELECT (SELECT count(*) FROM events) AS events, (SELECT count(*) FROM events_fts_docsize) AS indexed").get() as { events: number; indexed: number };
    db.close();
    assert.ok(n.indexed > 0 && n.indexed < n.events, "the capture has events without text");
    assert.deepEqual(kinds("coerces"), ["assistant.message"]);

    const r = cli(["purge", "--literal", literal]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /Integrity\s+index and search ok/);
    assert.equal(JSON.parse(ok(["purge", "--literal", literal, "--json"]).stdout).integrity, true);
    assert.deepEqual(kinds("coerces"), []);
    assert.deepEqual(kinds("purged"), ["assistant.message"]);
    assert.deepEqual(kinds("vitest"), ["tool.start"]);
  });

  test("still fails when an event with text is missing from the index", () => {
    const db = new DatabaseSync(join(env.dataHome, "index.db"));
    db.exec("DELETE FROM events_fts WHERE rowid = (SELECT e.rowid FROM events e JOIN events_fts_docsize d ON d.id = e.rowid WHERE e.kind = 'user.message' LIMIT 1)");
    db.close();
    const r = cli(["purge", "--literal", literal]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Integrity\s+check failed/);
  });
});

describe("coding.sh purge with another process reading the blob pack or the index", () => {
  const INDEX_ONLY = "index-only-value-4471-correct-horse";
  let env: TmpEnv;
  let secrets = "";
  let pack = "";
  let index = "";
  before(async () => {
    env = tmpEnv();
    const blobs = fsBlobs(join(env.dataHome, "blobs"));
    const ref = await blobs.put(`$ cat .env\nAPI_TOKEN=${SECRET}\n`);
    await blobs.close();
    await seed(env.dataHome, {
      sessions: [session("s1")],
      events: [
        event("s1", 1, { kind: "tool.end", payload: { tool: "Bash", ok: true, outputRef: ref }, blobs: [ref] } as never),
        event("s1", 2, { payload: { text: `note ${INDEX_ONLY}` } }),
      ],
    });
    pack = join(env.dataHome, "blobs", "pack.db");
    index = join(env.dataHome, "index.db");
    secrets = join(env.root, "leaked.txt");
    writeFileSync(secrets, `${SECRET}\n`);
  });
  after(async () => {
    await closeBlobs();
    env.restore();
  });

  /** Another process (a sqlite3 shell, a backup) holding a read on `file` until it is killed. */
  async function holdRead(file: string, table: string): Promise<ChildProcess> {
    const src = `import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN"); db.prepare("SELECT count(*) FROM ${table}").get(); console.log("holding"); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", src, file], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((res, rej) => {
      child.stdout!.on("data", (d: Buffer) => d.toString().includes("holding") && res());
      child.once("exit", (code) => rej(new Error(`the reader exited ${code}`)));
    });
    return child;
  }
  /** The value is in `name` or its WAL. */
  const fileHolds = (dir: string, name: string, value: string) =>
    readdirSync(dir)
      .filter((f) => f.startsWith(name))
      .some((f) => holds(readFileSync(join(dir, f)), value));
  const packHolds = () => fileHolds(join(env.dataHome, "blobs"), "pack.db", SECRET);
  const stop = async (reader: ChildProcess) => {
    reader.kill();
    await new Promise((res) => reader.once("exit", res));
  };

  test("says the old bytes stay in the index while a reader holds it; a purge after it closes removes them", async () => {
    const run = async () => {
      const blobs = new FsBlobStore(join(env.dataHome, "blobs"));
      try {
        return await purgeLiterals({ dbPath: index, blobs, literals: [INDEX_ONLY], waitMs: 200 });
      } finally {
        await blobs.close();
      }
    };
    const reader = await holdRead(index, "events");
    let r;
    const t0 = Date.now();
    try {
      r = await run();
    } finally {
      await stop(reader);
    }
    // waitMs bounds the checkpoint before VACUUM too, which used to wait the 10 s busy timeout regardless.
    assert.ok(Date.now() - t0 < 6000, `purge waited ${Date.now() - t0} ms for a reader with waitMs 200`);
    assert.deepEqual(r.oldBytesKept, ["index"]);
    assert.ok(fileHolds(env.dataHome, "index.db", INDEX_ONLY), "SQLite kept the old pages while the reader held them");

    assert.equal((await run()).oldBytesKept, undefined);
    assert.ok(!fileHolds(env.dataHome, "index.db", INDEX_ONLY), "no copy left in index.db or its WAL");
  });

  test("says the old bytes stay in the pack and exits 1; a purge after the reader closes removes them", async () => {
    const reader = await holdRead(pack, "blobs");
    let r;
    try {
      // A short wait for the reader: the default 5 s would only make the test slower.
      r = cli(["purge", "--literal", secrets], { CODING_SH_PURGE_WAIT_MS: "200" });
    } finally {
      await stop(reader);
    }
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /Old bytes\s+still in blobs\/pack\.db: another process is reading it/);
    assert.doesNotMatch(r.stderr, /Rotate the secret/);
    assert.ok(packHolds(), "SQLite kept the old pages while the reader held them");

    const again = JSON.parse(ok(["purge", "--literal", secrets, "--json"]).stdout);
    assert.equal(again.oldBytesKept, undefined);
    assert.ok(!packHolds(), "no copy left in pack.db or its WAL");
  });
});

// exp run --record / --replay keep model replies in llm-cache/, and snapshots keep
// the work tree's files in repos/. Purge used to read neither, then print "No copies".
describe("coding.sh purge in llm-cache recordings and snapshot repos", () => {
  // A value only a snapshot holds: a file the agent left untracked.
  const SNAP = "snapshot-only-4471-correct-horse";
  const OLD = new Date("2026-01-02T03:04:05Z");
  const RULE = "(hunter2|snapshot-only)-[a-z0-9-]{10,}";
  let env: TmpEnv;
  let saved: Record<string, string | undefined> = {};
  let secrets = "";
  let llm = "";
  let rec1 = "";
  let rec2 = "";
  let rec3 = "";
  let torn = "";
  let leftover = "";
  let rec2Bytes = Buffer.alloc(0);
  let shadowA = "";
  let shadowB = "";
  let shadowC = "";

  const entry = (ordinal: number, body: string, extra: Partial<LlmEntry> = {}): LlmEntry => ({
    v: 1,
    ordinal,
    provider: "anthropic",
    path: "/v1/messages",
    key: String(ordinal).repeat(64),
    model: "claude-test",
    status: 200,
    contentType: "application/json",
    body,
    startedAt: 1,
    latencyMs: 5,
    ...extra,
  });
  const lines = (file: string): LlmEntry[] =>
    gunzipSync(readFileSync(file))
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LlmEntry);
  const printsNoValue = (text: string) => {
    for (const v of [SECRET, QUOTED, SNAP]) for (const f of forms(v)) assert.ok(!text.includes(f), "a value was printed");
  };

  /**
   * The suite's git calls write under the temp folder, and with GIT_CONFIG_NOSYSTEM nothing sets
   * core.longpaths: Git for Windows then fails on a path of 260 characters or more ("Filename too
   * long"), which a deep temp folder reaches (the repack's pack temp file is 180 characters below
   * it). src/core/snapshot.ts gives its own git calls the same flag. Other platforms ignore it.
   */
  const LONG_PATHS = ["-c", "core.longpaths=true"];

  /** A repo with one untracked file, snapshotted: the file's blob lands in the repo's shadow under repos/. */
  async function repo(name: string, notes: string): Promise<string> {
    const dir = join(env.root, name);
    mkdirSync(dir);
    const init = spawnSync("git", [...LONG_PATHS, "init", "-q"], { cwd: dir, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    writeFileSync(join(dir, "notes.txt"), notes);
    const s = await snapshot(dir, { timeoutMs: 120_000 });
    assert.ok(s?.snapshot && !s.partial, "the snapshot holds the untracked file");
    const shadow = shadowRepoPath(dir);
    assert.ok(existsSync(join(shadow, "HEAD")), "the shadow repo is under repos/");
    return shadow;
  }

  before(async () => {
    env = tmpEnv();
    saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
    const gitconfig = join(env.root, "gitconfig");
    writeFileSync(gitconfig, "[init]\n\tdefaultBranch = main\n");
    process.env.GIT_CONFIG_GLOBAL = gitconfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    await seed(env.dataHome, { sessions: [session("s1")], events: [event("s1", 1, { payload: { text: "nothing to see" } })] });
    secrets = join(env.root, "leaked.txt");
    writeFileSync(secrets, `${SECRET}\n${QUOTED}\n${SNAP}\n`);

    llm = join(env.dataHome, "llm-cache");
    rec1 = recordingPath(llm, "exp_01", "case-1", 0);
    await writeRecording(rec1, [
      entry(1, JSON.stringify({ content: [{ type: "text", text: `use ${SECRET}` }] })),
      entry(2, `event: content_block_delta\ndata: ${JSON.stringify({ delta: { text: `the password is ${QUOTED}` } })}\n\n`, { contentType: "text/event-stream" }),
      entry(3, JSON.stringify({ content: [{ type: "text", text: "all clear" }] })),
      // A tool call's arguments are JSON inside a JSON string: the value is escaped twice in the reply.
      entry(4, JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: "login", arguments: JSON.stringify({ password: QUOTED }) } }] } }] }), {
        provider: "openai",
        path: "/v1/chat/completions",
      }),
    ]);
    utimesSync(rec1, OLD, OLD);
    rec2 = recordingPath(llm, "exp_01", "case-2", 0);
    await writeRecording(rec2, [entry(1, "nothing to see")]);
    rec2Bytes = readFileSync(rec2);
    // A body that is not UTF-8 is stored as base64, so the value is not in its text.
    rec3 = recordingPath(llm, "exp_01", "case-3", 0);
    const binary = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(SECRET)]).toString("base64");
    await writeRecording(rec3, [entry(1, binary, { bodyEncoding: "base64", contentType: "application/octet-stream" })]);
    // A recording cut short, and the temp file of a run that crashed before its rename: no replay reads either.
    const whole = gzipSync(JSON.stringify(entry(1, `use ${SECRET}`)) + "\n");
    torn = recordingPath(llm, "exp_01", "case-4", 0);
    writeFileSync(torn, whole.subarray(0, whole.length - 4));
    leftover = `${rec1}.4242.abc123.tmp`;
    writeFileSync(leftover, whole);

    shadowA = await repo("repo-a", `token ${SNAP}\n`);
    shadowB = await repo("repo-b", `{"password": ${JSON.stringify(QUOTED)}}\n`);
    // Packed objects are read through git: a pack stores deltas.
    const pack = spawnSync("git", [...LONG_PATHS, "--git-dir", shadowB, "repack", "-a", "-d", "-l", "-q"], { encoding: "utf8" });
    assert.equal(pack.status, 0, pack.stderr);
    assert.ok(readdirSync(join(shadowB, "objects", "pack")).some((f) => f.endsWith(".pack")), "repo-b's snapshot is packed");
    shadowC = await repo("repo-c", "nothing to see\n");
  });
  after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    env.restore();
  });

  test("--rule finds values that only a recording or a snapshot holds", () => {
    const r = ok(["purge", "--rule", RULE, "--dry-run", "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ruleMatches, 2);
    assert.equal(j.recordings, 2);
    assert.equal(j.recordingsDeleted, 2);
    assert.deepEqual(j.snapshotRepos.map((s: { path: string }) => s.path), [shadowA]);
    printsNoValue(r.stdout + r.stderr);
  });

  test("--dry-run counts the recordings to scrub, the files to delete and the snapshot repos, and changes nothing", () => {
    const r = ok(["purge", "--literal", secrets, "--dry-run", "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.recordings, 2);
    assert.equal(j.recordingsDeleted, 2);
    const repos = j.snapshotRepos as { path: string; root?: string }[];
    assert.deepEqual(repos.map((s) => s.path), [shadowA, shadowB].sort());
    assert.deepEqual(repos.map((s) => basename(s.root ?? "")).sort(), ["repo-a", "repo-b"]);
    const text = ok(["purge", "--literal", secrets, "--dry-run"]);
    assert.match(text.stderr, /Recordings\s+would scrub 2 recordings of model calls \(llm-cache\)/);
    assert.match(text.stderr, /would delete 2 torn or leftover files/);
    assert.equal(text.stderr.match(/Snapshots\s+/g)?.length, 2);
    assert.match(text.stderr, /Dry run: nothing changed/);
    printsNoValue(r.stdout + r.stderr + text.stdout + text.stderr);
    assert.equal(statSync(rec1).mtimeMs, OLD.getTime());
    assert.ok(existsSync(torn) && existsSync(leftover));
    assert.ok(holds(gunzipSync(readFileSync(rec1)), SECRET));
  });

  test("rewrites the recordings with their keys and times kept, deletes the torn and leftover files, and names the snapshot repos", async () => {
    const r = cli(["purge", "--literal", secrets]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /Recordings\s+scrubbed 2 recordings of model calls \(llm-cache\)/);
    assert.match(r.stderr, /deleted 2 torn or leftover files/);
    assert.ok(r.stderr.includes(shadowA) && r.stderr.includes(shadowB), r.stderr);
    assert.match(r.stderr, /purge does not rewrite/);
    assert.doesNotMatch(r.stderr, /Rotate the secret|No copies/);
    printsNoValue(r.stdout + r.stderr);

    assert.deepEqual(files(llm).sort(), [rec1, rec2, rec3].sort(), "the torn and leftover files are gone, and no temp file is left");
    assert.deepEqual(readFileSync(rec2), rec2Bytes, "a recording without the values is left as it was");
    assert.equal(statSync(rec1).mtimeMs, OLD.getTime(), "gc's least-recently-used order holds");
    const one = lines(rec1);
    const [first, second, , fourth] = one;
    assert.ok(first && second && fourth);
    assert.equal(JSON.parse(first.body).content[0].text, `use ${PURGE_MARKER}`);
    assert.ok(second.body.includes(`the password is ${PURGE_MARKER}`));
    assert.deepEqual(JSON.parse(JSON.parse(fourth.body).choices[0].message.tool_calls[0].function.arguments), { password: PURGE_MARKER });
    assert.deepEqual(one.map((e) => e.redacted), [true, true, undefined, true]);
    assert.deepEqual(one.map((e) => e.key), ["1", "2", "3", "4"].map((d) => d.repeat(64)), "replay keys are kept");
    const three = lines(rec3)[0];
    assert.ok(three);
    assert.equal(three.body, "");
    assert.equal(three.bodyEncoding, undefined);
    assert.equal(three.redacted, true);
    for (const f of [rec1, rec2, rec3]) for (const e of lines(f)) for (const v of [SECRET, QUOTED]) assert.ok(!holds(entryBytes(e), v), `${f} still holds a value`);
    assert.equal((await readRecording(rec1))?.length, 4, "the scrubbed recording still replays");
    assert.ok(existsSync(shadowA) && existsSync(shadowB), "snapshot repos are reported, not changed");
  });

  test("once the named snapshot repos are deleted, purge finds no copies", () => {
    rmSync(shadowA, { recursive: true, force: true });
    rmSync(shadowB, { recursive: true, force: true });
    const r = ok(["purge", "--literal", secrets]);
    assert.match(r.stderr, /No copies of these values in the store/);
    assert.doesNotMatch(r.stderr, /Snapshots/);
    assert.ok(existsSync(shadowC), "a snapshot repo without the values stays");
  });
});

// Purge reads a packed snapshot through git. A pack sits 139 characters below the store's folder,
// and without core.longpaths Git for Windows can't open a path of 260 characters or more: it
// reported the pack's objects missing, and purge passed over them as holding nothing.
describe("coding.sh purge in packed snapshots git can't open as they are", () => {
  const SNAP = "packed-only-5203-correct-horse";
  const LONG_PATHS = ["-c", "core.longpaths=true"];
  let env: TmpEnv;
  let saved: Record<string, string | undefined> = {};
  let secrets = "";
  let holding = "";
  let gone = "";
  let clean = "";

  /** A repo with one untracked file, snapshotted, its snapshot packed: purge reads it through git. */
  async function packed(name: string, notes: string): Promise<string> {
    const dir = join(env.root, name);
    mkdirSync(dir);
    const init = spawnSync("git", [...LONG_PATHS, "init", "-q"], { cwd: dir, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    writeFileSync(join(dir, "notes.txt"), notes);
    const s = await snapshot(dir, { timeoutMs: 120_000 });
    assert.ok(s?.snapshot && !s.partial, "the snapshot holds the untracked file");
    const shadow = shadowRepoPath(dir);
    const pack = spawnSync("git", [...LONG_PATHS, "--git-dir", shadow, "repack", "-a", "-d", "-l", "-q"], { encoding: "utf8" });
    assert.equal(pack.status, 0, pack.stderr);
    assert.ok(readdirSync(join(shadow, "objects", "pack")).some((f) => f.endsWith(".pack")), `${name}'s snapshot is packed`);
    return shadow;
  }

  before(async () => {
    env = tmpEnv();
    saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
    const gitconfig = join(env.root, "gitconfig");
    writeFileSync(gitconfig, "[init]\n\tdefaultBranch = main\n");
    process.env.GIT_CONFIG_GLOBAL = gitconfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    // A store folder of 140 characters puts each pack at 279. env.restore() puts CODING_SH_HOME back.
    const home = join(env.root, "h".repeat(Math.max(1, 139 - env.root.length)));
    process.env.CODING_SH_HOME = home;
    await seed(home, { sessions: [session("s1")], events: [event("s1", 1, { payload: { text: "nothing to see" } })] });
    secrets = join(env.root, "leaked.txt");
    writeFileSync(secrets, `${SNAP}\n`);

    holding = await packed("repo-a", `token ${SNAP}\n`);
    gone = await packed("repo-b", `token ${SNAP}\n`);
    // Its index still lists the objects, but git can't read them: the pack is gone.
    const dir = join(gone, "objects", "pack");
    for (const f of readdirSync(dir)) if (f.endsWith(".pack")) rmSync(join(dir, f));
    clean = await packed("repo-c", "nothing to see\n");
  });
  after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    env.restore();
  });

  test("names a packed snapshot that holds the value, and one git can't read, under a long store path", () => {
    const j = JSON.parse(ok(["purge", "--literal", secrets, "--dry-run", "--json"]).stdout);
    const repos = (j.snapshotRepos ?? []) as { path: string; unreadable?: true }[];
    const want = [{ path: holding }, { path: gone, unreadable: true }].sort((a, b) => (a.path < b.path ? -1 : 1));
    assert.deepEqual(repos.map((s) => (s.unreadable ? { path: s.path, unreadable: s.unreadable } : { path: s.path })), want);
    assert.ok(!repos.some((s) => s.path === clean), "a packed snapshot without the value is not named");

    const text = ok(["purge", "--literal", secrets, "--dry-run"]);
    assert.ok(text.stderr.includes(`couldn't read ${gone}`), text.stderr);
    assert.match(text.stderr, /holds the value: purge does not rewrite snapshots/);
    for (const f of forms(SNAP)) assert.ok(!(text.stdout + text.stderr).includes(f), "the value was printed");
  });

  test("exits 1 while a snapshot repo git can't read is left", () => {
    rmSync(holding, { recursive: true, force: true });
    const r = cli(["purge", "--literal", secrets]);
    assert.equal(r.status, 1, r.stderr);
    assert.ok(r.stderr.includes(`couldn't read ${gone}`), r.stderr);
    rmSync(gone, { recursive: true, force: true });
    assert.match(ok(["purge", "--literal", secrets]).stderr, /No copies of the value in the store/);
    assert.ok(existsSync(clean), "a snapshot repo without the value stays");
  });
});

// A recording job holds its calls in memory and writes them when it ends (llmcache/proxy.ts): its
// marker tells purge to wait, so the file it writes is scrubbed instead of landing after the purge.
describe("coding.sh purge and recording jobs in progress", () => {
  let env: TmpEnv;
  let secrets = "";
  let llm = "";
  const entry = (body: string): LlmEntry => ({ v: 1, ordinal: 1, provider: "anthropic", path: "/v1/messages", key: "a".repeat(64), status: 200, body, startedAt: 1, latencyMs: 5 });

  before(async () => {
    env = tmpEnv();
    await seed(env.dataHome, { sessions: [session("s1")], events: [event("s1", 1, { payload: { text: "nothing to see" } })] });
    secrets = join(env.root, "leaked.txt");
    writeFileSync(secrets, `${SECRET}\n`);
    llm = join(env.dataHome, "llm-cache");
  });
  after(async () => {
    await closeBlobs();
    env.restore();
  });

  test("--dry-run names a live job and changes nothing", () => {
    const marker = markRecording(recordingPath(llm, "exp_live", "case-1", 0));
    try {
      const r = ok(["purge", "--literal", secrets, "--dry-run"], { CODING_SH_PURGE_WAIT_MS: "50" });
      assert.match(r.stderr, new RegExp(`Recordings\\s+a job recording experiment exp_live \\(pid ${process.pid}\\) is running: a purge waits for it to end`));
      const j = JSON.parse(ok(["purge", "--literal", secrets, "--dry-run", "--json"]).stdout);
      assert.deepEqual(j.recordingsLive.map((l: { experiment: string; pid: number }) => [l.experiment, l.pid]), [["exp_live", process.pid]]);
      assert.ok(existsSync(marker), "a dry run leaves the marker");
    } finally {
      unmarkRecording(marker);
    }
  });

  test("waits for a live job, then exits 1 naming its experiment; passes once the job ends", () => {
    const marker = markRecording(recordingPath(llm, "exp_live", "case-1", 0));
    let r;
    const t0 = Date.now();
    try {
      r = cli(["purge", "--literal", secrets], { CODING_SH_PURGE_WAIT_MS: "400" });
    } finally {
      unmarkRecording(marker);
    }
    assert.equal(r.status, 1, r.stderr);
    assert.ok(Date.now() - t0 >= 400, "purge waited for the job");
    assert.match(r.stderr, new RegExp(`a job recording experiment exp_live \\(pid ${process.pid}\\) is still running`));
    assert.doesNotMatch(r.stderr, /Rotate the secret|No copies/);
    const again = ok(["purge", "--literal", secrets], { CODING_SH_PURGE_WAIT_MS: "400" });
    assert.doesNotMatch(again.stderr, /exp_live/);
  });

  test("deletes a marker whose process is gone, without waiting for it", () => {
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    assert.ok(gone);
    mkdirSync(join(llm, "exp_dead"), { recursive: true });
    const marker = join(llm, "exp_dead", `${"0".repeat(16)}-t0.${gone}-abc123.recording.lock`);
    writeFileSync(marker, JSON.stringify({ pid: gone, startedAt: 1 }));
    const t0 = Date.now();
    const r = ok(["purge", "--literal", secrets], { CODING_SH_PURGE_WAIT_MS: "60000" });
    assert.ok(Date.now() - t0 < 50_000, "a dead job's marker is not waited for");
    assert.doesNotMatch(r.stderr, /exp_dead/);
    assert.ok(!existsSync(marker), "the dead job's marker is deleted");
  });

  test("a recording written while purge waits is scrubbed by that purge", async () => {
    const rec = recordingPath(llm, "exp_wait", "case-1", 0);
    const marker = markRecording(rec);
    // The job ends 300 ms into the wait, writing a reply that holds the value.
    const ended = new Promise<void>((res) =>
      setTimeout(() => {
        void writeRecording(rec, [entry(`use ${SECRET}`)]).then(() => {
          unmarkRecording(marker);
          res();
        });
      }, 300),
    );
    const blobs = fsBlobs(join(env.dataHome, "blobs"));
    const r = await purgeLiterals({ dbPath: join(env.dataHome, "index.db"), blobs, llmCache: llm, literals: [SECRET], waitMs: 10_000 });
    await ended;
    assert.equal(r.recordingsLive, undefined);
    assert.equal(r.recordings, 1);
    assert.ok(!holds(gunzipSync(readFileSync(rec)), SECRET), "the recording the job wrote was scrubbed");
  });
});
