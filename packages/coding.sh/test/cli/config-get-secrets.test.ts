// `config get` and `config set` print a URL's password, its secret query values and every header
// value as ***, as `status` and `doctor` print a store URL. Before, they printed them in clear,
// including the values ${NAME} and CODING_SH_STORE_URL filled in.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { UsageError } from "../../src/cli/args.ts";
import { run } from "../../src/cli/commands/config.ts";
import { Output } from "../../src/cli/output.ts";
import type { CommandContext } from "../../src/cli/types.ts";

/** `scheme://user:password@rest`, joined from parts so no whole secret URL sits in the source. */
const withPassword = (scheme: string, user: string, password: string, rest: string) => [scheme, "://", user, ":", password, "@", rest].join("");

const SECRETS = ["PGENVSECRET", "SINKENVSECRET", "FORWARDSECRET", "LITERALTOKEN", "PROXYPW"];

const SEEDED = [
  "[store]",
  'index = "postgres://app:${PGPW}@db.example.com/cs"',
  "",
  "[[sinks]]",
  'kind = "otlp"',
  'mode = "metadata"',
  'endpoint = "https://sink.example.com/v1?api_key=${SINK_KEY}"',
  'headers = { "x-api-key" = "${SINK_KEY}" }',
  "",
  "[serve.forward]",
  'endpoint = "https://fwd.example.com/v1?token=LITERALTOKEN"',
  'headers = { Authorization = "Bearer FORWARDSECRET" }',
  "",
  "[proxy]",
  `anthropic_upstream = "${withPassword("https", "u", "PROXYPW", "up.example.com")}"`,
  "",
].join("\n");

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A throwaway home whose config.toml is SEEDED, with the variables it references set. */
function home(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "csh-config-secrets-")));
  roots.push(root);
  const e: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root, CODING_SH_HOME: join(root, ".coding.sh"), PATH: process.env.PATH, PGPW: "PGENVSECRET", SINK_KEY: "SINKENVSECRET", ...extra };
  mkdirSync(e.CODING_SH_HOME!, { recursive: true });
  writeFileSync(join(e.CODING_SH_HOME!, "config.toml"), SEEDED);
  return e;
}

/** Runs `config`. With `fails`, an error it throws is printed as main prints it (Output.error) and returned. */
async function config(e: NodeJS.ProcessEnv, action: string, positionals: string[], opts: { json?: boolean; dryRun?: boolean; fails?: boolean } = {}): Promise<{ code: number | void; stdout: string; stderr: string; text: string; error?: UsageError }> {
  let stdout = "";
  let stderr = "";
  const out = new Output({
    json: opts.json === true,
    env: e,
    stdout: { write: (s: string) => ((stdout += s), true), isTTY: false },
    stderr: { write: (s: string) => ((stderr += s), true), isTTY: false },
    stdin: { isTTY: false },
  });
  const c: CommandContext = { action, flags: opts.dryRun ? { "dry-run": true } : {}, positionals, rest: [], out, env: e, cwd: e.HOME!, debug: false, signal: new AbortController().signal };
  if (!opts.fails) {
    const code = await run(c);
    return { code, stdout, stderr, text: stdout + stderr };
  }
  try {
    await run(c);
  } catch (err) {
    assert.ok(err instanceof UsageError, String(err));
    const code = out.error(err);
    return { code, stdout, stderr, text: stdout + stderr, error: err };
  }
  assert.fail(`config ${action} ${positionals.join(" ")} did not fail`);
}

function assertNoSecret(text: string, secrets: readonly string[] = SECRETS): void {
  for (const s of secrets) assert.ok(!text.includes(s), `${s} printed:\n${text}`);
}

describe("config get masks passwords, secret query values and header values", () => {
  test("the full listing", async () => {
    const r = await config(home(), "get", []);
    assert.equal(r.code, 0);
    assertNoSecret(r.text);
    for (const want of ["postgres://app:***@db.example.com/cs", "api_key=***", "token=***", "https://u:***@up.example.com", 'mode = "metadata"']) {
      assert.ok(r.stdout.includes(want), `${want} missing:\n${r.stdout}`);
    }
  });

  test("the full listing as JSON", async () => {
    const r = await config(home(), "get", [], { json: true });
    assert.equal(r.code, 0);
    assertNoSecret(r.text);
    const j = JSON.parse(r.stdout) as { config: Record<string, any> };
    assert.equal(j.config.store.index, "postgres://app:***@db.example.com/cs");
    assert.equal(j.config.sinks[0].headers["x-api-key"], "***");
    assert.equal(j.config.sinks[0].endpoint, "https://sink.example.com/v1?api_key=***");
    assert.equal(j.config.sinks[0].mode, "metadata");
    assert.equal(j.config.serve.forward.headers.Authorization, "***");
    assert.equal(j.config.serve.forward.endpoint, "https://fwd.example.com/v1?token=***");
  });

  test("one key", async () => {
    const e = home();
    for (const key of ["store.index", "sinks", "sinks.0", "sinks.0.endpoint", "serve.forward", "proxy", "proxy.anthropic_upstream"]) {
      const r = await config(e, "get", [key]);
      assert.equal(r.code, 0, key);
      assertNoSecret(r.text);
      const j = await config(e, "get", [key], { json: true });
      assertNoSecret(j.text);
    }
    assert.equal((await config(e, "get", ["store.index"])).stdout.trim(), "postgres://app:***@db.example.com/cs");
    assert.equal((await config(e, "get", ["serve.forward.headers"])).stdout.trim(), '{"Authorization":"***"}');
    assert.deepEqual(JSON.parse((await config(e, "get", ["sinks.0.headers"], { json: true })).stdout), { key: "sinks.0.headers", value: { "x-api-key": "***" } });
    // A key that names one header prints *** as well.
    assert.equal((await config(e, "get", ["sinks.0.headers.x-api-key"])).stdout.trim(), "***");
    assert.equal(JSON.parse((await config(e, "get", ["sinks.0.headers.x-api-key"], { json: true })).stdout).value, "***");
  });

  test("a store URL from CODING_SH_STORE_URL", async () => {
    const e = home({ CODING_SH_STORE_URL: withPassword("postgres", "u", "ENVURLSECRET", "h/db") });
    const r = await config(e, "get", ["store.index"]);
    assert.equal(r.stdout.trim(), "postgres://u:***@h/db");
    // A Postgres index with no blob store chosen keeps blobs in the same database, so the same URL.
    assertNoSecret((await config(e, "get", ["store.blobs"])).text, ["ENVURLSECRET"]);
    assertNoSecret((await config(e, "get", [], { json: true })).text, ["ENVURLSECRET", ...SECRETS]);
  });
});

describe("config set masks the value it was, the value it is now and the value it already is", () => {
  test("the value it was", async () => {
    const e = home();
    const sqlite = `sqlite://${join(e.HOME!, "x.db").replaceAll("\\", "/")}`;
    const r = await config(e, "set", ["store.index", sqlite]);
    assert.equal(r.code, 0);
    assert.ok(r.stderr.includes("(was postgres://app:***@db.example.com/cs)"), r.stderr);
    assertNoSecret(r.text);

    const j = await config(home(), "set", ["store.index", sqlite], { json: true });
    assertNoSecret(j.text);
    assert.equal(JSON.parse(j.stdout).previous, "postgres://app:***@db.example.com/cs");
  });

  test("the value it is now and the value it already is; the file keeps the password", async () => {
    const e = home();
    const file = join(e.CODING_SH_HOME!, "config.toml");
    const url = withPassword("postgres", "u", "NEWPW", "h/db");
    const r = await config(e, "set", ["store.index", url]);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), "postgres://u:***@h/db");
    assertNoSecret(r.text, ["NEWPW", ...SECRETS]);
    assert.ok(readFileSync(file, "utf8").includes(url));

    const again = await config(e, "set", ["store.index", url]);
    assert.ok(again.stderr.includes("store.index is already postgres://u:***@h/db"), again.stderr);
    assertNoSecret(again.text, ["NEWPW"]);
    const dry = await config(e, "set", ["store.index", url], { dryRun: true });
    assert.ok(dry.stderr.includes("store.index is already postgres://u:***@h/db"), dry.stderr);
    assertNoSecret(dry.text, ["NEWPW"]);

    const j = await config(e, "set", ["store.index", url], { json: true });
    const doc = JSON.parse(j.stdout) as { value: string; previous: string };
    assert.equal(doc.value, "postgres://u:***@h/db");
    assert.equal(doc.previous, "postgres://u:***@h/db");
    assertNoSecret(j.text, ["NEWPW"]);
  });
});

describe("config set with a misspelled key never repeats a secret value", () => {
  test("a URL password, a secret query value or a URL password in an array: the suggestion names the key and <VALUE>", async () => {
    // SHELL set: sh, so the printed command names coding.sh on every platform.
    const e = home({ SHELL: "/bin/sh" });
    const url = withPassword("postgres", "u", "made-up-pw", "h/db");
    const cases: [string, string, string][] = [
      ["store.indx", url, "store.index"],
      ["serve.forward.endpont", "https://fwd.example.com/v1?token=made-up-pw", "serve.forward.endpoint"],
      ["capture.exclud", JSON.stringify([url]), "capture.exclude"],
    ];
    for (const [key, value, meant] of cases) {
      const want = `coding.sh config set ${meant} <VALUE>`;
      const r = await config(e, "set", [key, value], { fails: true });
      assert.equal(r.code, 2);
      assertNoSecret(r.text, ["made-up-pw"]);
      assert.equal(r.error?.suggestion, want);
      assert.ok(r.stderr.includes(`Did you mean ${want}?`), r.stderr);
      const j = await config(e, "set", [key, value], { json: true, fails: true });
      assertNoSecret(j.text, ["made-up-pw"]);
      assert.deepEqual(JSON.parse(j.stderr).next, ["Did you mean:", want]);
    }
  });

  test("a URL with no secret in it is printed, quoted for the shell", async () => {
    const e = home({ SHELL: "/bin/sh" });
    const r = await config(e, "set", ["store.indx", "postgres://db.example.com/cs?sslmode=require&application_name=cs"], { fails: true });
    assert.equal(r.error?.suggestion, "coding.sh config set store.index 'postgres://db.example.com/cs?sslmode=require&application_name=cs'");
  });
});
