// file: and file.read: in --where: the full path each event names (POSIX and Windows), relative and
// absolute values, wildcards, negation and grouping, and the same ids from SQLite and the scan, on
// the shared fixture, on hand-made reads and on the adapters' recorded goldens.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { isFileReadTool } from "../../src/adapters/_shared/tools.ts";
import type { IndexStore } from "../../src/core/types.ts";
import { compileWhere } from "../../src/query/compile.ts";
import { matchesEvent } from "../../src/query/match.ts";
import { findEvents, findSessions } from "../../src/query/run.ts";
import { FILE_READ_FIELDS, FILE_READ_TOOLS, fullFilePath, parseWhere, pathSpelling, printWhere, type Query } from "../../src/query/where.ts";
import type { AgentEvent, Session } from "../../src/schema/index.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { event, session, T0 } from "./_seed.ts";
import { FILE_EDGE_QUERIES, fileEdges, fixture } from "./_where-fixture.ts";

const NOW = T0 + 3 * 86_400_000;
const p = (q: string) => parseWhere(q, { now: NOW });
const strip = (q: Query): unknown => JSON.parse(JSON.stringify(q, (k, v) => (k === "at" ? undefined : v)));

/** A SQLite store and the scan, each holding the same sessions and events. */
async function stores(sessions: Session[], events: AgentEvent[]): Promise<[SqliteIndexStore, MemoryIndexStore]> {
  const sqlite = await SqliteIndexStore.open(":memory:");
  const memory = new MemoryIndexStore();
  for (const st of [sqlite, memory] as IndexStore[]) {
    await st.putEvents(events);
    for (const s of sessions) await st.upsertSession(s);
  }
  return [sqlite, memory];
}

const sessionIds = async (st: IndexStore, q: string) => (await findSessions(st, p(q), { limit: 1000 })).sessions.map((s) => s.id).sort();
const eventIds = async (st: IndexStore, q: string) => (await findEvents(st, p(q), { limit: 1000 })).items.map((e) => e.id).sort();

describe("file paths", () => {
  test("pathSpelling: / separators and an upper-case drive letter, same length", () => {
    const cases: [string, string][] = [
      ["c:\\w\\demo\\a.ts", "C:/w/demo/a.ts"],
      ["C:/w/a.ts", "C:/w/a.ts"],
      ["c:", "C:"],
      ["d:/", "D:/"],
      ["src\\a.ts", "src/a.ts"],
      ["\\\\server\\share\\a.ts", "//server/share/a.ts"],
      ["/home/user/a.ts", "/home/user/a.ts"],
      // Not a drive: two letters, or no separator after the colon.
      ["cd:/x", "cd:/x"],
      ["c:x", "c:x"],
    ];
    for (const [raw, want] of cases) {
      assert.equal(pathSpelling(raw), want, raw);
      assert.equal(pathSpelling(raw).length, raw.length);
    }
  });

  test("fullFilePath: absolute as is, relative after the event's cwd", () => {
    const cases: [unknown, unknown, string | undefined][] = [
      ["src/a.ts", "/work/demo", "/work/demo/src/a.ts"],
      ["./src/a.ts", "/work/demo/", "/work/demo/src/a.ts"],
      ["a.ts", "/", "/a.ts"],
      ["/etc/hosts", "/work/demo", "/etc/hosts"],
      ["src\\a.ts", "c:\\w\\demo", "C:/w/demo/src/a.ts"],
      ["c:\\w\\demo\\a.ts", "/work/demo", "C:/w/demo/a.ts"],
      ["D:/x/a.ts", undefined, "D:/x/a.ts"],
      // No cwd: the relative path alone, which only a relative value can match.
      ["src/a.ts", undefined, "src/a.ts"],
      ["src/a.ts", "", "src/a.ts"],
      ["", "/work/demo", undefined],
      [42, "/work/demo", undefined],
      [undefined, "/work/demo", undefined],
    ];
    for (const [path, cwd, want] of cases) assert.equal(fullFilePath(path, cwd), want, `${String(path)} in ${String(cwd)}`);
  });

  test("parses, prints and round-trips, negated and grouped", () => {
    for (const q of ["file:src/*.ts", "-file:a.ts", "file.read:package.json", "(file:a.ts OR file.read:b.ts) tool:Edit", 'file:"my docs/a b.md"', "file:C:\\w\\a.ts", "file:a.ts,b.ts"]) {
      const ast = p(q);
      assert.deepEqual(strip(p(printWhere(ast))), strip(ast), q);
    }
    // A typed value takes the one spelling stored paths have.
    const v = (q: string) => (p(q).root as { values: { raw: string }[] }).values[0]!.raw;
    assert.equal(v("file:c:\\w\\a.ts"), "C:/w/a.ts");
    assert.equal(v("file.read:src\\*.ts"), "src/*.ts");
  });

  test("values are bound, never part of the SQL", () => {
    for (const x of [`x' OR 1=1 --`, `%_\\`, `/a'); DROP TABLE events; --`]) {
      const qt = `"${x.replace(/[\\"*]/g, (ch) => `\\${ch}`)}"`;
      const c = compileWhere(p(`file:${qt} file.read:${qt}`).root!, "session");
      for (const piece of ["DROP", "1=1", "%_"]) assert.ok(!c.sql.includes(piece), c.sql);
      assert.ok(c.params.some((v) => String(v).endsWith(pathSpelling(x))), `${x} is bound`);
    }
    assert.ok(compileWhere(p("file:a.ts").root!, "session").sql.includes("coding_sh_file_path("));
  });

  test("every read tool counts, in any case, with each input field; other events do not", () => {
    for (const t of FILE_READ_TOOLS) assert.ok(isFileReadTool(t), `${t} is a file read tool in adapters/_shared/tools.ts`);
    const q = p("file.read:src/a.ts").root;
    const read = (tool: string, input: unknown, kind: AgentEvent["kind"] = "tool.start") => event("r", 1, { kind, cwd: "/work/demo", payload: { tool, toolUseId: "t1", input } });
    for (const t of FILE_READ_TOOLS) {
      for (const name of [t, t.toUpperCase(), t[0]!.toUpperCase() + t.slice(1)]) {
        for (const f of FILE_READ_FIELDS) assert.ok(matchesEvent(q, read(name, { [f]: "src/a.ts" }), undefined), `${name} ${f}`);
      }
    }
    assert.ok(!matchesEvent(q, read("Grep", { path: "src/a.ts" }), undefined), "not a read tool");
    assert.ok(!matchesEvent(q, read("Bash", { command: "cat src/a.ts" }), undefined), "a shell read is not counted");
    assert.ok(!matchesEvent(q, read("Read", { file_path: "src/a.ts" }, "tool.end"), undefined), "the start event only");
    assert.ok(!matchesEvent(q, read("Read", "src/a.ts"), undefined), "input that is not an object");
    assert.ok(!matchesEvent(q, read("read_many_files", { paths: ["src/a.ts"] }), undefined), "a list of paths is not read");
    assert.ok(matchesEvent(q, read("Read", { file_path: 7, path: "src/a.ts" }), undefined), "the first field that is text");
    assert.ok(!matchesEvent(p("file:src/a.ts").root, read("Read", { file_path: "src/a.ts" }), undefined), "file: is changes only");
  });
});

describe("file: and file.read: on the shared fixture", () => {
  let sqlite: SqliteIndexStore;
  let memory: MemoryIndexStore;
  before(async () => {
    const { sessions, events } = fixture();
    [sqlite, memory] = await stores(sessions, events);
  });

  const want: [string, string[]][] = [
    ["file:src/app.ts", ["s1", "s4"]],
    ["file:app.ts", ["s1", "s4"]],
    // A relative value matches at a folder boundary, and exact text is case-sensitive.
    ["file:pp.ts", []],
    ["file:rc/app.ts", []],
    // A relative wildcard starts at a folder boundary too.
    ["file:pp*", []],
    ["file:rc/*.ts", []],
    ["file:app*", ["s1", "s4"]],
    // A folder takes /*: the bare name is a file of that name.
    ["file:src", []],
    ["file:src/*", ["s1", "s3", "s4"]],
    ["file:demo/src/app.ts", ["s1", "s4"]],
    ["file:SRC/app.ts", []],
    ["file:SRC/*.ts", ["s1", "s3", "s4"]],
    ["file:./src/app.ts", ["s1", "s4"]],
    ["file:/work/demo/src/app.ts", ["s1", "s4"]],
    ["file:/work/demo", []],
    ["file:/work/demo/*", ["s1", "s4"]],
    ["file:/work/*.md", ["s1", "s2"]],
    // movedTo counts as well as path.
    ["file:docs/guide.md", ["s2"]],
    ["file:docs/old.md", ["s2"]],
    // Windows: the stored c:\Users\me\proj + src\Main.ts and the typed value meet as C:/Users/me/proj/src/Main.ts.
    ["file:C:/Users/me/proj/src/Main.ts", ["s3"]],
    ["file:c:\\Users\\me\\proj\\src\\Main.ts", ["s3"]],
    ["file:proj\\src\\Main.ts", ["s3"]],
    ["file:c:/users/*", ["s3"]],
    ["file:*", ["s1", "s2", "s3", "s4"]],
    ["-file:*", ["s5"]],
    ["-file:app.ts", ["s2", "s3", "s5"]],
    ["-(-file:app.ts)", ["s1", "s4"]],
    // Event keys in one group match the same event: s4's change has no tool.
    ["file:src/app.ts tool:Edit", ["s1"]],
    // A negated event key is a clause of its own: s1 has another Edit event.
    ["file:app.ts -tool:Edit", ["s4"]],
    ["(file:app.ts OR file:Main.ts) -is:child", ["s1", "s3"]],
    ["file:app.ts,Main.ts agent:claude-code", ["s3"]],
    ["file.read:package.json", ["s2"]],
    ["file.read:/work/other/package.json", ["s2"]],
    ["file.read:sub/src/index.ts", ["s2"]],
    ["file.read:C:/Users/me/proj/notes.md", ["s2"]],
    ["file.read:*.ts", ["s2"]],
    ["file.read:app.ts", []],
    ["-file.read:*", ["s1", "s3", "s4", "s5"]],
    ["file:README.md OR file.read:package.json", ["s1", "s2"]],
    ["file:*.md file.read:*", []],
    // As query.md says: two file keys in one group match one event, and a double negation asks for
    // a session with both; a quoted path takes /; ok: is on the call's end, never beside file.read.
    ["file:app.ts file:README.md", []],
    ["-(-file:app.ts) -(-file:README.md)", ["s1"]],
    ['file:"C:/Users/me/proj/src/*.ts"', ["s3"]],
    ["file.read:package.json ok:true", []],
  ];
  for (const [q, ids] of want) {
    test(q, async () => {
      assert.deepEqual(await sessionIds(sqlite, q), ids, "sqlite");
      assert.deepEqual(await sessionIds(memory, q), ids, "scan");
    });
  }

  test("event results: the events that name the file", async () => {
    const cases: [string, string[]][] = [
      ["file:app.ts", ["s1-e5", "s4-e5"]],
      ["file:app.ts tool:Edit", ["s1-e5"]],
      ["file.read:*", ["s2-e6", "s2-e7", "s2-e8"]],
      ["file:*.md OR file.read:*.json", ["s1-e6", "s2-e5", "s2-e6"]],
    ];
    for (const [q, ids] of cases) {
      assert.deepEqual(await eventIds(sqlite, q), ids, `sqlite ${q}`);
      assert.deepEqual(await eventIds(memory, q), ids, `scan ${q}`);
    }
    for (const q of ["-file:*", "-file.read:*.ts", "-(file:app.ts kind:file.change)"]) assert.deepEqual(await eventIds(sqlite, q), await eventIds(memory, q), q);
  });
});

describe("file: and file.read: with LIKE's own characters and odd inputs", () => {
  let sqlite: SqliteIndexStore;
  let memory: MemoryIndexStore;
  before(async () => {
    const { sessions, events } = fileEdges();
    [sqlite, memory] = await stores(sessions, events);
  });

  for (const [q, ids] of FILE_EDGE_QUERIES) {
    test(q, async () => {
      assert.deepEqual(await sessionIds(sqlite, q), ids, "sqlite");
      assert.deepEqual(await sessionIds(memory, q), ids, "scan");
    });
  }
});

describe("file: and file.read: on the adapters' recorded goldens", () => {
  let sqlite: SqliteIndexStore;
  let memory: MemoryIndexStore;
  const root = join(import.meta.dirname, "..", "fixtures", "adapters");
  // Each golden's sessions and events, renamed `<agent>/<golden>:<id>` so goldens of one run do not collide.
  const golden = (id: string) => id.slice(0, id.indexOf(":"));
  before(async () => {
    const sessions = new Map<string, Session>();
    const events: AgentEvent[] = [];
    for (const agent of readdirSync(root)) {
      const dir = join(root, agent, "golden");
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".golden.json"))) {
        const list = JSON.parse(readFileSync(join(dir, f), "utf8")) as unknown;
        if (!Array.isArray(list)) continue;
        const name = `${agent}/${f.slice(0, -".golden.json".length)}`;
        for (const e of list as AgentEvent[]) {
          const sid = `${name}:${e.sessionId}`;
          // Goldens leave out v and agent, which the adapter tests add.
          events.push({ ...e, v: 0, agent: agent as AgentEvent["agent"], id: `${name}:${e.id}`, sessionId: sid });
          if (!sessions.has(sid)) sessions.set(sid, session(sid, { agent: agent as Session["agent"], startedAt: T0 + sessions.size * 1000 }));
        }
      }
    }
    [sqlite, memory] = await stores([...sessions.values()], events);
  });

  const goldens = async (st: IndexStore, q: string) => [...new Set((await sessionIds(st, q)).map(golden))].sort();
  const want: [string, string[]][] = [
    ["file:sum.js", ["claude-code/backfill", "claude-code/hooks"]],
    ["file:/work/demo/src/math.ts", ["codex/backfill", "codex/hooks", "gemini-cli/backfill", "gemini-cli/hooks"]],
    // Antigravity's backfill stores an absolute path with no cwd; its database backfill a relative one under /work/agy.
    ["file:src/parse.ts", ["antigravity/backfill", "antigravity/backfill-db", "antigravity/hooks"]],
    ["file:/work/agy/*", ["antigravity/backfill-db"]],
    ["file:src/*.rs tool:edit", ["pi/backfill", "pi/extension"]],
    // droid/hooks changes a .py file too, but a negated key is its own clause: its session has a Create.
    ["file:*.py -tool:Create", ["devin/hooks", "opencode/v2", "wrapper/wrapper"]],
    [
      "file.read:*",
      ["antigravity/backfill-db", "claude-code/fork", "claude-code/subagents", "copilot-cli/hooks", "cursor/hooks", "devin/hooks", "gemini-cli/backfill", "gemini-cli/skills"],
    ],
  ];
  for (const [q, names] of want) {
    test(q, async () => {
      assert.deepEqual(await goldens(sqlite, q), names, "sqlite");
      assert.deepEqual(await sessionIds(sqlite, q), await sessionIds(memory, q), "sqlite and the scan");
    });
  }

  test("SQLite and the scan agree on every file and read in the goldens", async () => {
    const all = await findEvents(memory, p("file:* OR file.read:*"), { limit: 1000 });
    assert.ok(all.items.length >= 30, `${all.items.length} file events`);
    const paths = new Set<string>();
    for (const e of all.items) {
      const input = e.payload.input as Record<string, unknown> | undefined;
      for (const x of [e.payload.path, e.payload.movedTo, ...FILE_READ_FIELDS.map((f) => input?.[f])]) if (typeof x === "string" && x) paths.add(x);
    }
    for (const x of paths) {
      const base = x.replace(/\\/g, "/").split("/").pop()!;
      for (const q of [`file:${JSON.stringify(x)}`, `file.read:${JSON.stringify(x)}`, `-file:${JSON.stringify(base)}`]) {
        assert.deepEqual(await eventIds(sqlite, q), await eventIds(memory, q), q);
      }
    }
  });
});
