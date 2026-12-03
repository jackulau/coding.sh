// The headless answer-cost measurement at a small fleet: every question gets an answer on both
// surfaces, and the output keeps its shape.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { after, test } from "node:test";
import { ids, planted, scrubPaths } from "../headless.mjs";
import { REPO, sh } from "../lib/util.mjs";

const root = mkdtempSync(join(tmpdir(), "dogfood-headless-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("the planted subagents are distinct at every fleet size", () => {
  for (let n = 5; n <= 1000; n++) {
    const p = planted(n);
    assert.equal(new Set(Object.values(p)).size, 4, `n=${n}: ${JSON.stringify(p)}`);
    for (const i of Object.values(p)) assert.ok(i >= 1 && i <= n);
  }
  assert.equal(ids(1000).sub("run2", 7), "run2-sub0007");
});

/** Runs the script at N=5 with its temp folder under `tmp`; returns the parsed JSON. */
function run(tmp) {
  mkdirSync(tmp, { recursive: true });
  const env = { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp };
  const r = sh(process.execPath, ["scripts/dogfood/headless.mjs", "--n", "5", "--json"], { cwd: REPO, env, timeout: 280_000 });
  assert.equal(r.code, 0, r.stderr || r.stdout);
  // The script removed its temp home.
  assert.deepEqual(readdirSync(tmp), []);
  return JSON.parse(r.stdout);
}

const sizes = (out) => out.questions.map((q) => [q.id, q.mcp.bytes, q.cli.bytes]);

test("measures every question on both surfaces at N=5, the same bytes wherever the temp folder is", { timeout: 600_000 }, () => {
  const out = run(join(root, "a"));
  assert.equal(out.n, 5);
  assert.equal(out.sessions, 12);
  const tl = out.startup.toolsList;
  assert.ok(tl.tools > 0 && tl.surfaceBytes > 0 && tl.outputSchemaBytes > 0 && tl.outputSchemaBytes < tl.surfaceBytes);
  assert.equal(tl.perTool.length, tl.tools);
  assert.ok(out.startup.initialize.instructionsBytes > 0);
  assert.equal(out.questions.length, 10);
  for (const q of out.questions) {
    for (const side of ["mcp", "cli"]) {
      const a = q[side];
      assert.equal(a.status, "ok", `Q${q.id} ${side} ${a.path}: ${a.error ?? ""}`);
      assert.ok(a.calls >= 1 && a.bytes > 0, `Q${q.id} ${side}`);
      assert.equal(a.tokens, Math.round(a.bytes / 4));
      assert.ok(a.candidates.length >= 1);
    }
  }
  for (const side of ["mcp", "cli"]) {
    assert.equal(out.medians[side].questions, 10);
    assert.ok(out.medians[side].bytes > 0);
  }
  // The read-only profile (`mcp --tools triage`) is measured, and serves less than the default.
  const tri = out.startup.triage;
  assert.ok(tri.toolsList.tools > 0 && tri.toolsList.tools < tl.tools && tri.toolsList.bytes < tl.bytes);
  assert.ok(tri.initialize.instructionsBytes > 0 && tri.initialize.instructionsBytes < out.startup.initialize.instructionsBytes);
  // The fleet paths answer: session_tree names the costliest subagent, and session_get has a steer view.
  const answered = (id) => out.questions[id - 1].mcp.candidates.filter((c) => c.status === "ok").map((c) => c.path);
  assert.ok(answered(2).some((p) => p.includes(".costliest")), answered(2).join("; "));
  assert.ok(answered(3).some((p) => p.includes("view:steer")), answered(3).join("; "));
  assert.ok(answered(10).some((p) => p.includes("view:steer")), answered(10).join("; "));
  // Answers name the seeded repo and the store; a temp folder 40 characters deeper changes no size.
  const deeper = run(join(root, "b".repeat(40)));
  assert.deepEqual(sizes(deeper), sizes(out));
});

test("scrubPaths puts fixed paths in place of the temp folder's", () => {
  const root = win32.join("C:/Users/x/AppData/Local/Temp", "csh-headless-Ab12");
  const dirs = { root, home: win32.join(root, "home"), repo: win32.join(root, "repos", "api") };
  const scrub = scrubPaths(dirs, "win32");
  const store = win32.join(dirs.home, ".coding.sh", "index.db");
  assert.equal(scrub(JSON.stringify({ cwd: dirs.repo, store })), '{"cwd":"/work/demo","store":"/home/user/.coding.sh/index.db"}');
  // Twice escaped: a JSON answer quoted inside another.
  assert.equal(scrub(JSON.stringify({ text: JSON.stringify({ store }) })), JSON.stringify({ text: JSON.stringify({ store: "/home/user/.coding.sh/index.db" }) }));
  // Plain text, in another case.
  assert.equal(scrub(`repo ${win32.join(dirs.repo, "src").toLowerCase()} next`), "repo /work/demo/src next");
  // With forward slashes.
  assert.equal(scrub(`at ${root.split(win32.sep).join("/")}/x`), "at /tmp/headless/x");
  const posix = scrubPaths({ root: "/tmp/csh-headless-Ab12", home: "/tmp/csh-headless-Ab12/home", repo: "/tmp/csh-headless-Ab12/repos/api" }, "linux");
  assert.equal(posix("in /tmp/csh-headless-Ab12/repos/api/src"), "in /work/demo/src");
});
