// perf.otelHistoryMB / perf.otelHistoryMs: what `coding.sh collector --keep-raw`
// stores for one long agent conversation sent over OTLP, and how long the
// receiver takes to store it. Each model call sends its whole input history in
// gen_ai.input.messages, as GenAI semantic-convention instrumentations do, so a
// source span kept whole costs the square of the conversation's length; with
// the history in shared message blocks (packages/coding.sh/src/otel/raw.ts) it
// costs about its length.
//
// The conversation: `calls` model calls (default 200) in one session, each a
// request of its own (the chat span and the tool span it led to), posted one at
// a time and answered once stored. Tool results run from 300 bytes to 9 KB, so
// some are past the blocks' BIG_BYTES; at `compactAt` (default 120) a summary
// replaces the history, which then grows again. The last request carries the
// root invoke_agent span. The content is seeded, so every run sends the same bytes.
//
// MB: the blob files under the temp home after the run (zstd, as stored), with
// blobs/pack.db's write-ahead log folded in first, as a clean close does. On
// Windows the kill stops the collector before it closes, which would leave the
// small blobs as page copies in pack.db-wal. payloadMB: the compressed blobs
// alone, without SQLite's pages.
// ms: from the first request to the last answer. With --baseline the two builds
// run in turns (A B, B A, ...) over --pairs pairs (default 5) and the time gets a
// paired bootstrap CI; the bytes do not vary between runs. Then both stores are
// read back through the source tree's stores, which read either layout, and
// every event and blob must match.
//
//   node scripts/dogfood/bench.mjs otel-history [--baseline <dist dir>] [--pairs 5] [--calls 200] [--dist <dir>]
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { bootstrapMedianDiff, DIST, isolatedEnv, median, nearestRank, PKG, prng, round, tempDir } from "./lib/util.mjs";

const s = (key, v) => ({ key, value: { stringValue: v } });
const n = (key, v) => ({ key, value: { intValue: String(v) } });
const TRACE = "7e1b0c3d5a6f48e29b0c1d2e3f405162";
const ROOT = "a0000000000000ff";
const CONVERSATION = "bench-otel-history";
const T0 = BigInt(Date.UTC(2026, 10, 2, 9)) * 1_000_000n;
const ns = (ms) => String(T0 + BigInt(Math.round(ms)) * 1_000_000n);
const text = (content) => ({ type: "text", content });

const TOOLS = ["read_file", "bash", "grep", "edit_file"];
const SYSTEM = [
  "You are a coding agent working in a TypeScript repository. Use the tools to read, search, edit and test code.",
  ...Array.from({ length: 24 }, (_, i) => `Rule ${i + 1}: keep changes small, run the tests that cover what you touched, and explain what changed and why in plain words.`),
].join("\n");

/** A tool result of `bytes` bytes or so: source lines, test output or matches, seeded. */
function toolResult(tool, k, bytes, rnd) {
  const lines = [];
  let size = 0;
  for (let l = 0; size < bytes; l++) {
    const w = Math.floor(rnd() * 1e6).toString(36);
    const line =
      tool === "bash" ? `  ok ${l} - case ${w} (${Math.floor(rnd() * 90) + 1} ms)`
      : tool === "grep" ? `src/mod${k % 41}/file${l}.ts:${l * 7 + 3}:  const ${w} = load${w}(input);`
      : `${String(l + 1).padStart(4)}  export function f${w}(x: number): number { return x * ${l} + ${k}; }`;
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join("\n");
}

/** The request bodies of one conversation: request k holds model call k and its tool call. */
export function historyConversation({ calls = 200, compactAt = 120, seed = 7 } = {}) {
  const rnd = prng(seed);
  const system = { role: "system", parts: [text(SYSTEM)] };
  let history = [system, { role: "user", parts: [text("The checkout test fails on the second run. Find out why and fix it, then run the whole suite.")] }];
  const bodies = [];
  let spanNo = 0;
  let maxMessages = 0;
  for (let k = 0; k < calls; k++) {
    if (k === compactAt) {
      const summary = `Summary of the work so far: ${"read the checkout module, found the cache that outlives a run, changed the tests to reset it, ran the suite. ".repeat(12)}`;
      history = [system, { role: "user", parts: [text(summary)] }, ...history.slice(-2)];
    }
    maxMessages = Math.max(maxMessages, history.length);
    const at = k * 5000;
    const last = k === calls - 1;
    const tool = TOOLS[Math.floor(rnd() * TOOLS.length)];
    const callId = `call_${k}`;
    const args = tool === "bash" ? { command: `npm test -- --grep checkout-${k}` } : tool === "grep" ? { pattern: `cache${k % 13}` } : { path: `src/mod${k % 41}/index.ts` };
    const reply = last
      ? { role: "assistant", parts: [text("The cache outlived the run; the tests now reset it and the suite passes.")], finish_reason: "stop" }
      : { role: "assistant", parts: [text(`Step ${k}: ${tool === "bash" ? "running the tests" : "looking at the code"} to narrow it down.`), { type: "tool_call", id: callId, name: tool, arguments: args }], finish_reason: "tool_call" };
    const inBytes = Buffer.byteLength(JSON.stringify(history));
    const spans = [
      {
        traceId: TRACE, spanId: `c${(++spanNo).toString(16).padStart(15, "0")}`, parentSpanId: ROOT, name: "chat claude-sonnet-4-5", kind: 3,
        startTimeUnixNano: ns(at), endTimeUnixNano: ns(at + 3000),
        attributes: [
          s("gen_ai.operation.name", "chat"), s("gen_ai.provider.name", "anthropic"), s("gen_ai.request.model", "claude-sonnet-4-5"),
          s("gen_ai.response.model", "claude-sonnet-4-5"), s("gen_ai.conversation.id", CONVERSATION),
          n("gen_ai.usage.input_tokens", Math.round(inBytes / 4)), n("gen_ai.usage.output_tokens", 60 + (k % 40)),
          s("gen_ai.input.messages", JSON.stringify(history)), s("gen_ai.output.messages", JSON.stringify([reply])),
        ],
        status: {},
      },
    ];
    history = [...history, { role: reply.role, parts: reply.parts }];
    if (!last) {
      const bytes = 300 + Math.floor(rnd() * rnd() * 9000);
      const result = toolResult(tool, k, bytes, rnd);
      spans.push({
        traceId: TRACE, spanId: `d${(++spanNo).toString(16).padStart(15, "0")}`, parentSpanId: ROOT, name: `execute_tool ${tool}`, kind: 1,
        startTimeUnixNano: ns(at + 3100), endTimeUnixNano: ns(at + 4500),
        attributes: [s("gen_ai.operation.name", "execute_tool"), s("gen_ai.tool.name", tool), s("gen_ai.tool.call.id", callId), s("gen_ai.conversation.id", CONVERSATION), s("gen_ai.tool.call.arguments", JSON.stringify(args)), s("gen_ai.tool.call.result", result)],
        status: {},
      });
      history = [...history, { role: "tool", parts: [{ type: "tool_call_response", id: callId, response: result }] }];
    } else {
      spans.push({
        traceId: TRACE, spanId: ROOT, name: "invoke_agent coder", kind: 1, startTimeUnixNano: ns(-100), endTimeUnixNano: ns(at + 3100),
        attributes: [s("gen_ai.operation.name", "invoke_agent"), s("gen_ai.agent.name", "coder"), s("gen_ai.conversation.id", CONVERSATION)],
        status: {},
      });
    }
    bodies.push(JSON.stringify({ resourceSpans: [{ resource: { attributes: [s("service.name", "bench-agent"), s("service.version", "1.0.0")] }, scopeSpans: [{ scope: { name: "bench" }, spans }] }] }));
  }
  return { bodies, maxMessages };
}

const keepAlive = new http.Agent({ keepAlive: true });

function post(port, body) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/traces", method: "POST", agent: keepAlive, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      res.resume();
      res.on("end", () => (res.statusCode === 200 ? resolve(performance.now() - t0) : reject(new Error(`collector answered ${res.statusCode}`))));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** The sizes of the files under `dir`, leaving out those whose name starts with `skip`. */
function files(dir, skip) {
  const out = [];
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p, skip));
    else if (e.isFile() && !(skip && e.name.startsWith(skip))) out.push(statSync(p).size);
  }
  return out;
}

/** One run: a fresh temp home, the collector of `cli`, every request in order. The caller removes `root`. */
async function ingestOnce(cli, bodies) {
  const root = tempDir("cs-bench-otel-history-");
  const env = isolatedEnv(root);
  const proc = spawn(process.execPath, [cli, "collector", "--keep-raw", "--port", "0"], { env, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  proc.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
  try {
    const deadline = Date.now() + 30_000;
    let port;
    while (!(port = /Ready on http:\/\/[^:]+:(\d+)/.exec(err)?.[1])) {
      if (proc.exitCode !== null) throw new Error(`collector exited ${proc.exitCode}: ${err.slice(0, 300)}`);
      if (Date.now() > deadline) throw new Error(`collector did not start: ${err.slice(0, 300)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    const lat = [];
    const t0 = performance.now();
    for (const body of bodies) lat.push(await post(Number(port), body));
    const ms = performance.now() - t0;
    return { root, home: env.CODING_SH_HOME, ms, lat };
  } finally {
    proc.kill("SIGINT");
    await new Promise((r) => (proc.exitCode !== null ? r() : proc.once("exit", r)));
  }
}

/** The blob folder's size once pack.db's log is folded in, and the bytes of the compressed blobs alone. */
function sizes(run) {
  const dir = join(run.home, "blobs");
  const pack = join(dir, "pack.db");
  let packed = 0;
  if (existsSync(pack)) {
    // Loaded here, not at the top: node:sqlite warns on load on Node 22.
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    const db = new DatabaseSync(pack);
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      packed = Number(db.prepare("SELECT coalesce(sum(length(data)), 0) AS n FROM blobs").get().n);
    } finally {
      db.close();
    }
  }
  const f = files(dir);
  const loose = files(dir, "pack.db").reduce((a, x) => a + x, 0);
  return { bytes: f.reduce((a, x) => a + x, 0), payload: packed + loose, files: f.length, onDisk: f.reduce((a, x) => a + Math.ceil(x / 4096) * 4096, 0) };
}

/** Every event of a store and every blob it points at, as the source tree's stores read them back. */
async function readBack(home) {
  const { defaultConfig } = await import(pathToFileURL(join(PKG, "src", "core", "config.ts")).href);
  const { openStores } = await import(pathToFileURL(join(PKG, "src", "store", "factory.ts")).href);
  const env = { CODING_SH_HOME: home, HOME: dirname(home) };
  const { index, blobs } = await openStores(defaultConfig(env), { env });
  try {
    const out = new Map();
    for (const session of await index.listSessions({ limit: 100 })) {
      for (const e of await index.listEvents(session.id)) {
        const { rawPaged, ...payload } = e.payload ?? {};
        const read = await Promise.all((e.blobs ?? []).map((ref) => blobs.getText(ref)));
        out.set(e.id, JSON.stringify({ kind: e.kind, ts: e.ts, sessionId: e.sessionId, payload, read }));
      }
    }
    return out;
  } finally {
    await index.close();
    await blobs.close?.();
  }
}

async function sameStores(a, b) {
  const [x, y] = [await readBack(a), await readBack(b)];
  return x.size > 0 && x.size === y.size && [...x].every(([id, v]) => y.get(id) === v);
}

export async function benchOtelHistory({ dist = DIST, baseline, pairs, calls } = {}) {
  const { bodies, maxMessages } = historyConversation({ calls: calls ?? 200 });
  const cand = join(dist, "cli.mjs");
  const base = baseline ? join(baseline, "cli.mjs") : undefined;
  const runs = { cand: [], base: [] };
  const kept = {};
  try {
    for (let p = 0; p < (pairs ?? 5); p++) {
      const order = !base ? [["cand", cand]] : p % 2 ? [["base", base], ["cand", cand]] : [["cand", cand], ["base", base]];
      for (const [name, cli] of order) {
        const r = await ingestOnce(cli, bodies);
        r.size = sizes(r);
        runs[name].push(r);
        // The last run of each build is read back below; the others go now.
        if (kept[name]) await rm(kept[name].root, { recursive: true, force: true, maxRetries: 3 });
        kept[name] = r;
      }
    }
    const summary = (rs) => {
      const lat = rs.flatMap((r) => r.lat).sort((a, b) => a - b);
      return { "perf.otelHistoryMB": round(rs.at(-1).size.bytes / 1e6, 2), "perf.otelHistoryMs": round(median(rs.map((r) => r.ms)), 0), payloadMB: round(rs.at(-1).size.payload / 1e6, 2), blobFiles: rs.at(-1).size.files, onDiskMB: round(rs.at(-1).size.onDisk / 1e6, 2), bytesPerRun: [...new Set(rs.map((r) => r.size.bytes))], msPerRun: rs.map((r) => round(r.ms, 0)), requestP50Ms: round(nearestRank(lat, 50), 1), requestP95Ms: round(nearestRank(lat, 95), 1) };
    };
    const c = summary(runs.cand);
    const sent = bodies.reduce((a, b) => a + Buffer.byteLength(b), 0);
    const out = { "perf.otelHistoryMB": c["perf.otelHistoryMB"], "perf.otelHistoryMs": c["perf.otelHistoryMs"], detail: { calls: bodies.length, maxHistoryMessages: maxMessages, sentMB: round(sent / 1e6, 1), largestRequestKB: round(Math.max(...bodies.map((b) => Buffer.byteLength(b))) / 1024, 0), pairs: pairs ?? 5, ...c } };
    if (base) {
      const b = summary(runs.base);
      const d = bootstrapMedianDiff(runs.base.map((r) => r.ms), runs.cand.map((r) => r.ms));
      out.baseline = b;
      out.paired = { "perf.otelHistoryMs": { diff: round(d.diff, 0), ci: d.ci.map((x) => round(x, 0)), unit: "ms (candidate - baseline)" } };
      out.ratio = { bytes: round(runs.base.at(-1).size.bytes / runs.cand.at(-1).size.bytes, 1), payload: round(runs.base.at(-1).size.payload / runs.cand.at(-1).size.payload, 1), onDisk: round(runs.base.at(-1).size.onDisk / runs.cand.at(-1).size.onDisk, 1) };
      out.sameEvents = await sameStores(kept.base.home, kept.cand.home);
      if (!out.sameEvents) throw new Error("the two builds' stores read back different events or blobs");
    }
    return out;
  } finally {
    for (const r of Object.values(kept)) await rm(r.root, { recursive: true, force: true, maxRetries: 3 });
  }
}
