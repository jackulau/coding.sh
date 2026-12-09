// doctor and status on what stops capture or hides it: the hook file the agents
// run, a day file hooks can't append to, stored values past physical limits, a
// store password, and spool files ingest has yet to read.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fakeBin, tmpEnv, writeFile, type TmpEnv } from "../adapters/_helpers.ts";
import { CLI, event, seed, session, T0 } from "../query/_seed.ts";
import { spawnSync } from "node:child_process";
import { implausible, PLAUSIBLE_LIMITS } from "../../src/cli/commands/doctor.ts";
import { nextStepBin } from "../../src/cli/next-steps.ts";
import { maskStoreUrl, maskUrlsIn } from "../../src/core/store-url.ts";
import { acquireLock } from "../../src/core/lock.ts";
import { spoolFile } from "../../src/spool/write.ts";

interface Warning {
  check: string;
  agent?: string;
  message: string;
  next?: string;
}
interface Doc {
  ok: boolean;
  warnings: Warning[];
  agents: { id: string }[];
  store: { url?: string };
}

const posix = process.platform !== "win32";
const root = typeof process.getuid === "function" && process.getuid() === 0;
const PASSWORD = ["hun", "ter", "2-not-real"].join("");

describe("doctor and status: capture problems", () => {
  let env: TmpEnv;
  let cwd: string;
  let hook: string;
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { cwd, env: { ...process.env, CODING_SH_HOOK_SOURCE: hook, CODING_SH_NO_UPDATE_CHECK: "1", CODING_SH_NO_AUTO_INGEST: "1", NO_COLOR: "1", ...extra }, encoding: "utf8", timeout: 120_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  before(() => {
    env = tmpEnv();
    cwd = join(env.home, "elsewhere");
    mkdirSync(cwd, { recursive: true });
    hook = join(env.root, "dist", "hook.mjs");
    writeFile(hook, "// hook\n");
    fakeBin(env, "claude", "2.1.319 (Claude Code)");
    const init = run(["init", "--yes", "--agent", "claude-code"]);
    assert.equal(init.status, 0, init.stderr);
  });
  after(() => env.restore());

  test("a missing hook.sh (what agents run outside Windows) is a Hook warning, and the agent row is not ok", { skip: !posix && "agents run hook.mjs on Windows" }, () => {
    const sh = join(env.dataHome, "bin", "hook.sh");
    rmSync(sh);
    try {
      const r = run(["doctor", "--agent", "claude-code"]);
      assert.ok(r.stdout.includes(`! Hook`) && r.stdout.includes(`missing at ${sh}`), r.stdout);
      assert.match(r.stdout, /^! Claude Code\s+v2\.1\.319, hooked.*, but the hook it runs is missing/m);
      const doc = JSON.parse(run(["doctor", "--agent", "claude-code", "--json"]).stdout) as Doc;
      assert.ok(doc.warnings.some((w) => w.check === "hook" && w.message === `The hook is missing at ${sh}`), JSON.stringify(doc.warnings));
      assert.ok(doc.warnings.some((w) => w.check === "agent" && w.agent === "claude-code"));
    } finally {
      assert.equal(run(["init", "--yes", "--agent", "claude-code"]).status, 0);
    }
    assert.match(run(["doctor", "--agent", "claude-code"]).stdout, /^✓ Claude Code/m);
  });

  test("a day file hooks can't append to, and write failures in errors.log, are Spool warnings", { skip: (!posix || root) && "needs file modes" }, () => {
    const file = spoolFile("claude-code", Date.now(), { ...process.env, CODING_SH_HOME: env.dataHome });
    const day = file.slice(file.lastIndexOf("/") + 1, -".jsonl".length);
    writeFile(file, "");
    chmodSync(file, 0o400);
    try {
      const r = run(["doctor", "--agent", "claude-code"]);
      assert.ok(r.stdout.includes(`spool/claude-code/${day}.jsonl not writable: EACCES`), r.stdout);
      assert.doesNotMatch(r.stdout, /✓ Spool/);
    } finally {
      chmodSync(file, 0o600);
    }
    writeFileSync(join(env.dataHome, "spool", "errors.log"), [
      JSON.stringify({ ts: Date.now() - 60_000, pid: 1, agent: "claude-code", error: "ENOSPC: no space left on device, write", code: "ENOSPC" }),
      JSON.stringify({ ts: Date.now() - 3 * 86_400_000, pid: 1, error: "old", code: "EACCES" }),
      "",
    ].join("\n"));
    try {
      const doc = JSON.parse(run(["doctor", "--agent", "claude-code", "--json"]).stdout) as Doc;
      const w = doc.warnings.filter((x) => x.check === "spool");
      assert.deepEqual(w.map((x) => x.message), ["1 hook write failed in the last day (ENOSPC 1; last: ENOSPC: no space left on device, write); see spool/errors.log"]);
    } finally {
      rmSync(join(env.dataHome, "spool", "errors.log"));
    }
    assert.match(run(["doctor", "--agent", "claude-code"]).stdout, /^✓ Spool/m);
  });

  test("a stored model call at 9,000 tok/s is a Stats warning naming its session; one at 120 tok/s is not, nor a fast model's at 2,200", async () => {
    const call = (sid: string, n: number, outputTokens: number, durationMs: number, model?: string) => {
      const e = event(sid, n, { kind: "llm.call", durationMs, usage: { inputTokens: 10, outputTokens }, payload: { ok: true } });
      if (model) e.model = model;
      return e;
    };
    await seed(env.dataHome, {
      events: [
        call("fast", 1, 9000, 1000), call("fast", 2, 120, 1000), call("sane", 1, 120, 1000),
        // A model whose calls usually top 500 tok/s, as on a fast host, is held to 10,000 tok/s.
        call("host", 1, 1800, 1000, "fast-model"), call("host", 2, 2200, 1000, "fast-model"), call("host", 3, 2600, 1000, "fast-model"),
        // A slower model's call far past its usual speed is still past the limit.
        call("odd", 1, 60, 1000, "slow-model"), call("odd", 2, 70, 1000, "slow-model"), call("odd", 3, 3750, 1000, "slow-model"),
      ],
      sessions: [session("fast", { startedAt: T0 + 1000 }), session("sane"), session("host"), session("odd", { startedAt: T0 - 1000 })],
    });
    const doc = JSON.parse(run(["doctor", "--agent", "claude-code", "--json"]).stdout) as Doc;
    const w = doc.warnings.filter((x) => x.check === "stats");
    assert.deepEqual(w.map((x) => [x.message, x.next]), [[`2 model calls past physical limits (over ${PLAUSIBLE_LIMITS.maxTokensPerSec} tok/s 2); most in fast`, `${nextStepBin(process.env)} show fast`]]);
    assert.match(run(["doctor", "--agent", "claude-code"]).stdout, /^! Stats\s+2 model calls past physical limits/m);
  });

  test("status and doctor print the store URL with its password masked", () => {
    const url = `sqlite://coding:${PASSWORD}@/${join(env.dataHome, "pw-index.db")}`;
    const extra = { CODING_SH_STORE_URL: url };
    const status = run(["status", "--json"], extra);
    assert.equal(status.status, 0, status.stderr);
    assert.ok(!status.stdout.includes(PASSWORD), status.stdout);
    assert.ok((JSON.parse(status.stdout) as { store: string }).store.includes("coding:***@"));
    const text = run(["status"], extra);
    assert.ok(!(text.stdout + text.stderr).includes(PASSWORD));
    const doctor = run(["doctor", "--agent", "claude-code", "--json"], extra);
    assert.ok(!doctor.stdout.includes(PASSWORD), doctor.stdout);
    const report = run(["doctor", "--agent", "claude-code"], extra);
    assert.ok(report.stdout.includes("coding:***@"), report.stdout);
    assert.ok(!(report.stdout + report.stderr).includes(PASSWORD));
  });

  test("status and doctor mask a store URL password that holds a /", () => {
    for (const password of ["pa/ss", "12/ss"]) {
      const extra = { CODING_SH_STORE_URL: ["memory://demo:", password, "@db.example.invalid/x"].join("") };
      const status = run(["status", "--json"], extra);
      assert.equal(status.status, 0, status.stderr);
      assert.equal((JSON.parse(status.stdout) as { store: string }).store, "memory://demo:***@db.example.invalid/x");
      const report = run(["doctor", "--agent", "claude-code"], extra);
      assert.ok(report.stdout.includes("demo:***@"), report.stdout);
      assert.ok(!(report.stdout + report.stderr).includes(password), report.stdout);
    }
  });

  test("status says how many spool files ingest has yet to read, as --json does", async () => {
    const dir = join(env.dataHome, "spool", "claude-code");
    writeFile(join(dir, "2026-01-03.jsonl"), `${JSON.stringify({ v: 0, agent: "claude-code", event: "Stop", ts: Date.UTC(2026, 0, 3), pid: 1, cwd: "/w", raw: { session_id: "pending-1" } })}\n`);
    // Another ingest holds the lock: status reads what is indexed and counts the rest as waiting.
    const lock = await acquireLock(join(env.dataHome, "spool", ".ingest.lock"), { waitMs: 0 });
    try {
      const doc = JSON.parse(run(["status", "--json"]).stdout) as { pending?: { files: number; indexing: boolean } };
      assert.deepEqual(doc.pending, { files: 1, indexing: true });
      const r = run(["status"]);
      assert.match(r.stderr + r.stdout, /Spool\s+\d+ files?, .*, 1 file not yet ingested \(ingest running\)/);
    } finally {
      lock.release();
    }
    const r = run(["status"]);
    assert.doesNotMatch(r.stderr + r.stdout, /not yet ingested/);
    rmSync(join(dir, "2026-01-03.jsonl"));
  });
});

describe("plausibility limits", () => {
  const call = (over: object) => ({ id: "e", v: 0, sessionId: "s", ts: 0, agent: "claude-code", kind: "llm.call", payload: { ok: true }, ...over }) as Parameters<typeof implausible>[0];
  test("speed, time to first token and cost", () => {
    assert.deepEqual(implausible(call({ durationMs: 1000, usage: { outputTokens: 9000 } })), ["speed"]);
    assert.deepEqual(implausible(call({ durationMs: 1000, usage: { outputTokens: 120 } })), []);
    assert.deepEqual(implausible(call({ durationMs: 10, usage: { outputTokens: 900 } })), [], "too short to time");
    assert.deepEqual(implausible(call({ payload: { tokensPerSec: 12_000 } })), ["speed"]);
    assert.deepEqual(implausible(call({ durationMs: 1000, payload: { ttftMs: 5000 } })), ["ttft"]);
    assert.deepEqual(implausible(call({ payload: { ttftMs: -1 } })), ["ttft"]);
    assert.deepEqual(implausible(call({ usage: { costUsd: -0.5 } })), ["cost"]);
    assert.deepEqual(implausible(call({ usage: { costUsd: 900 } })), ["cost"]);
    assert.deepEqual(implausible(call({ usage: { costUsd: 0.4 } })), []);
  });

  test("a model whose calls usually top 500 tok/s is held to 10,000", () => {
    const quick = call({ durationMs: 1000, usage: { outputTokens: 2000 } });
    assert.deepEqual(implausible(quick), ["speed"], "no usual speed given");
    assert.deepEqual(implausible(quick, 60), ["speed"], "a model that usually streams 60 tok/s");
    assert.deepEqual(implausible(quick, 1800), [], "a model that usually streams 1,800 tok/s");
    assert.deepEqual(implausible(call({ payload: { tokensPerSec: PLAUSIBLE_LIMITS.maxFastTokensPerSec } }), 1800), []);
    assert.deepEqual(implausible(call({ payload: { tokensPerSec: 12_000 } }), 1800), ["speed"], "past the limit for any model");
  });
});

describe("maskStoreUrl", () => {
  test("hides a URL's password and secret query values; leaves paths and plain URLs as they are", () => {
    assert.equal(maskStoreUrl(`postgres://coding:${PASSWORD}@db.local:5432/cs`), "postgres://coding:***@db.local:5432/cs");
    assert.equal(maskStoreUrl(`clickhouse://db.local:8123/cs?user=u&password=${PASSWORD}`), "clickhouse://db.local:8123/cs?user=u&password=***");
    assert.equal(maskStoreUrl("postgres://db.local/cs"), "postgres://db.local/cs");
    assert.equal(maskStoreUrl("/home/user/.coding.sh/index.db"), "/home/user/.coding.sh/index.db");
    assert.equal(maskUrlsIn(`cannot open postgres://coding:${PASSWORD}@db.local/cs: refused`), "cannot open postgres://coding:***@db.local/cs: refused");
  });

  test("hides a password that holds an unencoded / ? # or @, which ends the URL's authority early", () => {
    const pg = (password: string, rest: string) => ["postgres://u:", password, rest].join("");
    assert.equal(maskStoreUrl(pg("pa/ss", "@h:5432/db?sslmode=require")), "postgres://u:***@h:5432/db?sslmode=require");
    assert.equal(maskStoreUrl(pg("pa?ss", "@h:5432/db")), "postgres://u:***@h:5432/db");
    assert.equal(maskStoreUrl(pg("pa#ss", "@h:5432/db")), "postgres://u:***@h:5432/db");
    assert.equal(maskStoreUrl(pg("p@ss", "@h:5432/db")), "postgres://u:***@h:5432/db");
    // Digits then / or ?: the parser reads "12" as a port and finds no password.
    assert.equal(maskStoreUrl(pg("12/ss", "@h/db")), "postgres://u:***@h/db");
    assert.equal(maskStoreUrl(pg("12?ss", "@h/db")), "postgres://u:***@h/db");
    assert.equal(maskStoreUrl(pg("pa/ss=", "@h/db")), "postgres://u:***@h/db");
    assert.equal(maskStoreUrl(pg("pa/ss", "@h/db?password=zz")), "postgres://u:***@h/db?password=***");
    assert.equal(maskStoreUrl(pg("p%40w", "@h/db?application_name=me@x")), "postgres://u:***@h/db?application_name=me@x");
    assert.equal(maskUrlsIn(`cannot open ${pg("pa/ss", "@h/db")}: boom`), "cannot open postgres://u:***@h/db: boom");
  });

  test("hides a password that holds an @ and then a / ? or #, which the parser reads as host and path", () => {
    const pg = (password: string, rest: string) => ["postgres://u:", password, rest].join("");
    assert.equal(maskStoreUrl(pg("p@ss/word", "@db.example.com/app")), "postgres://u:***@db.example.com/app");
    assert.equal(maskStoreUrl(pg("p@ss?word", "@db.example.com:5432/app?sslmode=require")), "postgres://u:***@db.example.com:5432/app?sslmode=require");
    assert.equal(maskStoreUrl(pg("p@ss#word", "@db.example.com/app")), "postgres://u:***@db.example.com/app");
    assert.equal(maskStoreUrl(pg("p@ss/word", "@db.example.com/app?application_name=me@x")), "postgres://u:***@db.example.com/app?application_name=me@x");
    assert.equal(maskStoreUrl(["clickhouses://u:", "p@ss/word", "@ch.example.com/db"].join("")), "clickhouses://u:***@ch.example.com/db");
    // A store plugin's own scheme, or a mistyped one, gets the same rule.
    assert.equal(maskStoreUrl(["mysql://u:", "p@ss/word", "@db.example.com/app"].join("")), "mysql://u:***@db.example.com/app");
    // The parser reads "12" as a port; an @ in a query value after the host still leaves the password hidden.
    assert.equal(maskStoreUrl(pg("12/ss", "@h/db?application_name=me@x")), "postgres://u:***@h/db?application_name=me@x");
    assert.equal(maskStoreUrl(pg("pw", "@h/db?application_name=me@x")), "postgres://u:***@h/db?application_name=me@x");
    assert.equal(maskUrlsIn(`cannot open ${pg("p@ss/word", "@db.example.com/app")}: refused`), "cannot open postgres://u:***@db.example.com/app: refused");
  });

  test("leaves an @ that is not the end of a password as it is", () => {
    assert.equal(maskStoreUrl("postgres://h:5432/db?application_name=me@x"), "postgres://h:5432/db?application_name=me@x");
    assert.equal(maskStoreUrl("postgres://u@h/db?application_name=me@x"), "postgres://u@h/db?application_name=me@x");
    assert.equal(maskStoreUrl("postgres://me@h/db"), "postgres://me@h/db");
    assert.equal(maskStoreUrl("sqlite:///home/me@corp/.coding.sh/index.db"), "sqlite:///home/me@corp/.coding.sh/index.db");
    assert.equal(maskStoreUrl("sqlite:///home/me@corp/index.db"), "sqlite:///home/me@corp/index.db");
  });

  test("hides query values whose name is or ends in a secret word, and keeps libpq file paths and settings", () => {
    for (const name of ["sessionToken", "session_token", "X-Amz-Security-Token", "X-Amz-Signature", "access_token", "auth_token", "sig", "signature", "client_secret", "private_key", "privateKey", "auth", "api_key", "apikey", "sslpassword"]) {
      assert.equal(maskStoreUrl(`postgres://h/db?${name}=zz9`), `postgres://h/db?${name}=***`, name);
    }
    const kept = "postgres://h/db?sslkey=/path/client.key&sslrootcert=/path/ca.pem&sslcert=/path/client.crt&sslcrl=/path/root.crl&passfile=/path/pgpass&require_auth=scram-sha-256&schema=public&pool_max=4&database=x";
    assert.equal(maskStoreUrl(kept), kept);
    // A masked value leaves the rest of the URL as written: no percent-encoded paths.
    assert.equal(maskStoreUrl("postgres://h/db?sslkey=/path/client.key&sessionToken=zz9#f"), "postgres://h/db?sslkey=/path/client.key&sessionToken=***#f");
  });
});
