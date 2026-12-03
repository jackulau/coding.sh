// coding.sh doctor: per agent, installed / hooked / last event age; then the
// hook bin (current with this CLI?), each registered MCP server (does its
// command exist?), the spool (writable), the store (opens, migrates; sessions
// with events but no row, rows whose fold failed), and the OTLP receiver port.
import { accessSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { ADAPTERS, detectAll } from "../../adapters/index.ts";
import { mcpTargetOf, readMcpEntry } from "../../adapters/_shared/mcp.ts";
import type { Adapter, IndexStore } from "../../core/types.ts";
import type { AgentEvent } from "../../schema/index.ts";
import { MCP_CONFIG_NAME, runningCli } from "../../mcp/launch.ts";
import { proxyRoutes } from "../../proxy/install.ts";
import { pidAlive, probeProxy, readProxyState } from "../../proxy/state.ts";
import { hookBinHealth } from "../hookbin.ts";
import { openContext } from "../../core/context.ts";
import { dateMs, isoMs } from "../../core/dates.ts";
import { shortener } from "../../core/session-ref.ts";
import { FLAGS } from "../../core/sessions.ts";
import { paths, userHome } from "../../core/paths.ts";
import { spoolFile } from "../../spool/write.ts";
import { maskStoreUrl, maskUrlsIn } from "../../core/store-url.ts";
import { storeOwner } from "../../core/store-guard.ts";
import { allGatewayConfigs, detectGatewaySetups, gatewaySettings } from "../../integrations/gateway/config.ts";
import { gatewayFlag, GATEWAYS, type GatewayId } from "../../integrations/gateway/providers.ts";
import { UsageError } from "../args.ts";
import { list, port as portFlag } from "../common.ts";
import { cliCommand, envRef, nextStepBin, runCommand } from "../next-steps.ts";
import { version } from "../meta.ts";
import { ago, LABEL_WIDTH, plural } from "../output.ts";
import type { CommandContext } from "../types.ts";
import { ingestStoppedField, readIngestStopped } from "../../core/ingest-health.ts";
import { blockingNotes, everyFolderSteps, hookTarget, joinNames, otherScopeHooks, pickAdapters, removeProjectHooks, runningStaleNotes, staleNotes, type ProjectOnly } from "./init.ts";
import { ingestStoppedText } from "./status.ts";
import { staleStatusLine } from "./statusline.ts";
import { median } from "../../stats/summary.ts";

/** Newest of the agent's spool files, and its mtime. */
function lastSpoolWrite(spool: string, agent: string): { file: string; mtimeMs: number } | undefined {
  const dir = join(spool, agent);
  if (!existsSync(dir)) return undefined;
  let newest: { file: string; mtimeMs: number } | undefined;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    const m = statSync(join(dir, f)).mtimeMs;
    if (newest === undefined || m > newest.mtimeMs) newest = { file: join(dir, f), mtimeMs: m };
  }
  return newest;
}

/** Events this recent mean capture works, whatever the user config says. */
export const RECENT_EVENT_MS = 5 * 60_000;

/** Working directories named by the last lines of a spool file (the hook's cwd and the payload's). */
function spoolCwds(file: string, maxBytes = 64 * 1024): string[] {
  const out: string[] = [];
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, maxBytes));
      readSync(fd, buf, 0, buf.length, size - buf.length);
      for (const line of buf.toString("utf8").split("\n").reverse()) {
        try {
          const l = JSON.parse(line) as { cwd?: unknown; raw?: { cwd?: unknown } };
          for (const c of [l.raw?.cwd, l.cwd]) if (typeof c === "string" && c) out.push(c);
        } catch {
          // a torn first or last line
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // unreadable spool: no hints
  }
  return out;
}

/**
 * `dir` and its parents up to the git root, stopping before the home directory,
 * the OS account's home (on Windows the temp dir sits under it, and its settings
 * are user settings, not a project's) and the filesystem root.
 */
function upward(dir: string, home: string): string[] {
  const homes = new Set([home, resolve(homedir())]);
  const out: string[] = [];
  for (let d = resolve(dir); !homes.has(d) && dirname(d) !== d; d = dirname(d)) {
    out.push(d);
    if (existsSync(join(d, ".git"))) break; // a project's settings live at or below its repo root
  }
  return out;
}

/**
 * Project-level config files that hold this agent's coding.sh hooks
 * (`init --scope project`, or a hand-written `.claude/settings.local.json`),
 * looked for in `dirs` (deduped, at most 12). Found with the same dry-run
 * uninstall `init` uses, so every adapter with project scope is covered.
 */
export async function projectHookFiles(a: Adapter, dirs: readonly string[]): Promise<{ file: string; dir: string }[]> {
  const found = new Map<string, string>();
  for (const dir of [...new Set(dirs.map((d) => resolve(d)))].slice(0, 12)) {
    if (!existsSync(dir)) continue;
    const r = await otherScopeHooks(a, "user", dir, []);
    for (const f of r?.files ?? []) if (!found.has(f)) found.set(f, dir);
  }
  return [...found].map(([file, dir]) => ({ file, dir }));
}

/** A config file holding coding.sh hooks, as doctor read it. */
export interface HookFile {
  file: string;
  scope: "user" | "project";
  /** The hook.mjs its commands run, or null when no path could be read from the file. */
  hook: string | null;
  /** False only when the file runs a different hook.mjs than this coding.sh home's (another CODING_SH_HOME or HOME). */
  current: boolean;
}

/** The files in `scope` that hold this agent's coding.sh hooks: the same dry-run uninstall init uses. */
async function hookFilesIn(a: Adapter, scope: "user" | "project", projectDir: string, hook: string): Promise<HookFile[]> {
  let files: string[];
  try {
    files = [...new Set((await a.uninstall({ scope, projectDir, dryRun: true })).map((c) => resolve(c.path)))];
  } catch {
    return [];
  }
  const all = files.map((file) => ({ file, scope, ...hookTarget(file, hook) }));
  // The uninstall also names files without hooks (the MCP entry's): keep the ones that run a hook when any do.
  const withHook = all.filter((f) => f.hook !== null);
  return withHook.length ? withHook : all;
}

/**
 * Physical limits for a stored model call: a value past one is a parse or unit
 * bug (milliseconds read as seconds, tokens summed twice), not a real call.
 */
export const PLAUSIBLE_LIMITS = {
  /** Output tokens per second over the call's duration, for a model whose calls usually stream slower. */
  maxTokensPerSec: 500,
  /**
   * Output tokens per second for a model whose median call streams past maxTokensPerSec:
   * fast hosts such as Cerebras and Groq serve some models at 1,000 to 3,000.
   */
  maxFastTokensPerSec: 10_000,
  /** Timed calls a model needs before its median speed can mark it fast. */
  minFastCalls: 3,
  /** Calls shorter than this are not timed well enough to judge speed. */
  minTimedMs: 200,
  /** One call's cost in USD. */
  maxCallCostUsd: 50,
} as const;

/** A stored llm.call's output tokens per second: the speed it reports, else its output tokens over a timed duration. */
export function callSpeed(e: AgentEvent): number | undefined {
  const ms = e.durationMs;
  const outTok = e.usage?.outputTokens;
  const reported = typeof e.payload.tokensPerSec === "number" ? e.payload.tokensPerSec : undefined;
  const speed = reported ?? (outTok !== undefined && ms !== undefined && ms >= PLAUSIBLE_LIMITS.minTimedMs ? outTok / (ms / 1000) : undefined);
  return speed !== undefined && Number.isFinite(speed) ? speed : undefined;
}

/** Whether a speed is past the limit for a model whose calls' median speed is `typical`. */
function tooFast(speed: number | undefined, typical: number | undefined): boolean {
  const L = PLAUSIBLE_LIMITS;
  return speed !== undefined && speed > (typical !== undefined && typical > L.maxTokensPerSec ? L.maxFastTokensPerSec : L.maxTokensPerSec);
}

/** Why a stored llm.call is past a physical limit other than speed. */
function pastLimits(e: AgentEvent): string[] {
  const out: string[] = [];
  const ttft = e.payload.ttftMs;
  const ms = e.durationMs;
  if (typeof ttft === "number" && (ttft < 0 || (ms !== undefined && ttft > ms))) out.push("ttft");
  const cost = e.usage?.costUsd;
  if (cost !== undefined && (!Number.isFinite(cost) || cost < 0 || cost > PLAUSIBLE_LIMITS.maxCallCostUsd)) out.push("cost");
  return out;
}

/**
 * Why a stored llm.call is past a physical limit (empty when it is not). `typical` is the
 * median speed of its model's calls: past maxTokensPerSec, the call is held to maxFastTokensPerSec.
 */
export function implausible(e: AgentEvent, typical?: number): string[] {
  const rest = pastLimits(e);
  return tooFast(callSpeed(e), typical) ? ["speed", ...rest] : rest;
}

/** Model calls past a physical limit in recent sessions: counts by check and the session with the most. */
async function implausibleCalls(index: { listSessions: IndexStore["listSessions"]; listEvents: IndexStore["listEvents"] }, sessions = 50): Promise<{ count: number; by: Record<string, number>; worst: string } | undefined> {
  // A call's speed limit depends on how fast its model's calls usually are, so every call is
  // read before any is judged. Only calls that can be past a limit are kept: none is held to
  // less than maxTokensPerSec.
  const speeds = new Map<string, number[]>();
  const kept: { session: string; model: string; speed?: number; rest: string[] }[] = [];
  for (const s of await index.listSessions({ limit: sessions })) {
    for (const e of await index.listEvents(s.id, { kinds: ["llm.call"], limit: 5000 })) {
      const model = `${e.agent} ${e.model ?? (typeof e.payload.responseModel === "string" ? e.payload.responseModel : "")}`;
      const speed = callSpeed(e);
      if (speed !== undefined) {
        const list = speeds.get(model);
        if (list) list.push(speed);
        else speeds.set(model, [speed]);
      }
      const rest = pastLimits(e);
      if (rest.length || tooFast(speed, undefined)) kept.push({ session: s.id, model, speed, rest });
    }
  }
  const typical = new Map<string, number | undefined>();
  const typicalOf = (model: string): number | undefined => {
    if (!typical.has(model)) {
      const list = speeds.get(model) ?? [];
      typical.set(model, list.length >= PLAUSIBLE_LIMITS.minFastCalls ? median(list) : undefined);
    }
    return typical.get(model);
  };
  const by: Record<string, number> = {};
  const perSession = new Map<string, number>();
  for (const c of kept) {
    const why = tooFast(c.speed, typicalOf(c.model)) ? ["speed", ...c.rest] : c.rest;
    if (!why.length) continue;
    perSession.set(c.session, (perSession.get(c.session) ?? 0) + 1);
    for (const w of why) by[w] = (by[w] ?? 0) + 1;
  }
  let count = 0;
  let worst: { id: string; n: number } | undefined;
  for (const [id, n] of perSession) {
    count += n;
    if (!worst || n > worst.n) worst = { id, n };
  }
  return worst ? { count, by, worst: worst.id } : undefined;
}

/** errors.log codes that mean a hook could not write its line. */
const WRITE_FAILURES = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT", "EIO"]);

/**
 * What stops hooks from appending although the spool dir is writable: each
 * agent's current day file opened for append as the hook opens it, and the
 * write failures hooks logged to spool/errors.log in the last day.
 */
export function spoolAppendProblems(spool: string, env: NodeJS.ProcessEnv, now = Date.now()): string[] {
  const out: string[] = [];
  let agents: string[] = [];
  try {
    agents = readdirSync(spool, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return out;
  }
  for (const agent of agents.sort()) {
    let file: string;
    try {
      file = spoolFile(agent, now, env);
    } catch {
      continue;
    }
    const rel = `spool/${agent}/${file.slice(file.lastIndexOf(sep) + 1)}`;
    try {
      if (existsSync(file)) closeSync(openSync(file, constants.O_WRONLY | constants.O_APPEND));
      else accessSync(dirname(file), constants.W_OK);
    } catch (e) {
      out.push(`${rel} not writable: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  }
  const failed = new Map<string, number>();
  let last: { code: string; error: string } | undefined;
  for (const line of tailText(join(spool, "errors.log"), 256 * 1024).split("\n")) {
    let entry: { ts?: unknown; code?: unknown; error?: unknown };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue;
    }
    if (typeof entry.ts !== "number" || now - entry.ts > 86_400_000 || typeof entry.code !== "string" || !WRITE_FAILURES.has(entry.code)) continue;
    failed.set(entry.code, (failed.get(entry.code) ?? 0) + 1);
    last = { code: entry.code, error: typeof entry.error === "string" ? entry.error : entry.code };
  }
  if (last) {
    const n = [...failed.values()].reduce((a, b) => a + b, 0);
    out.push(`${plural(n, "hook write")} failed in the last day (${[...failed].map(([k, v]) => `${k} ${v}`).join(", ")}; last: ${last.error}); see spool/errors.log`);
  }
  return out;
}

/** The last `max` bytes of a file as text ("" when it can't be read). */
function tailText(path: string, max: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, max));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function spoolWritable(spool: string): { ok: boolean; error?: string } {
  try {
    mkdirSync(spool, { recursive: true });
    accessSync(spool, constants.W_OK);
    const probe = join(spool, `.doctor-${process.pid}`);
    writeFileSync(probe, "");
    rmSync(probe, { force: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** True when `cmd` names an existing file (absolute) or an executable on PATH. */
function commandExists(cmd: string, env: NodeJS.ProcessEnv): boolean {
  if (isAbsolute(cmd)) return existsSync(cmd);
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").concat("") : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        accessSync(join(dir, cmd + ext), constants.X_OK);
        return true;
      } catch {
        // keep looking
      }
    }
  }
  return false;
}

export interface McpCheck {
  agent: string;
  file: string;
  command: string;
  args: string[];
  ok: boolean;
  problem?: string;
}

/** The coding.sh MCP entry each agent has registered, and whether what it launches exists. */
export function checkMcpEntries(adapters: readonly Adapter[], env: NodeJS.ProcessEnv): McpCheck[] {
  const p = paths(env);
  const out: McpCheck[] = [];
  for (const a of adapters) {
    const t = mcpTargetOf(a, env);
    const entry = t && readMcpEntry(t, MCP_CONFIG_NAME);
    if (!t || !entry) continue;
    let problem: string | undefined;
    if (!commandExists(entry.command, env)) problem = `${entry.command} not found`;
    else {
      // Scripts it runs by absolute path (cli.mjs, the launcher) must still be there.
      const gone = entry.args.find((x) => isAbsolute(x) && /\.[cm]?js$/.test(x) && !existsSync(x));
      if (gone) problem = `${gone} not found`;
      else if (entry.args[0] === p.mcpLauncher) {
        const h = hookBinHealth(env);
        if (!h.cliPathExists) problem = h.cliPath ? `the launcher's CLI ${h.cliPath} is gone` : "the launcher has no cli-path";
      }
    }
    out.push({ agent: a.id, file: t.file, command: entry.command, args: entry.args, ok: !problem, ...(problem ? { problem } : {}) });
  }
  return out;
}

/** True when something accepts TCP connections on host:port. */
function listening(port: number, host = "127.0.0.1", timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ port, host });
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** Hooks that feed this coding.sh home: in the user config or a project file, running this home's hook.mjs. */
function hooksHere(a: { hooked: boolean; hookFiles: HookFile[] }): HookFile | true | undefined {
  const user = a.hookFiles.filter((f) => f.scope === "user");
  const here = a.hookFiles.find((f) => f.current);
  // Hooked in the user config with no file to read (an adapter whose dry-run uninstall names none): trust detect.
  return here ?? (a.hooked && !user.length ? true : undefined);
}

/** Hooked, and every blocker is a stale hook file: init writes the hooks again and clears them. */
function staleHooks(a: DoctorAgent): boolean {
  return a.capture === "hooks" && hooksHere(a) !== undefined && a.blockers.length > 0 && staleNotes(a.blockers).length === a.blockers.length;
}

/** Up to three project folders, then how many more. */
function projectList(dirs: readonly string[]): string {
  return dirs.length > 3 ? `${dirs.slice(0, 3).join(", ")} and ${dirs.length - 3} more` : joinNames([...dirs]);
}

/** Stale hooks, and the agent still runs one of them (it differs from what this CLI writes): it may be capturing. */
function mayCapture(a: DoctorAgent): boolean {
  return staleHooks(a) && runningStaleNotes(a.blockers).length > 0;
}

/** One agent as doctor reports it (the `agents` rows of --json). */
interface DoctorAgent {
  id: string;
  name: string;
  tier: Adapter["tier"];
  installed: boolean;
  version: string | null;
  /** coding.sh hooks in the agent's user config. */
  hooked: boolean;
  /** Project-level config files holding coding.sh hooks, looked for only when the user config has none. */
  projectHooks: string[];
  /**
   * The project folders whose hooks for this home are the only ones the agent has (none in the user config):
   * sessions in other folders are not captured live. Absent when the user config holds the hooks.
   */
  onlyInProjects?: string[];
  /** Every settings file doctor read holding its hooks (user config and projects), with the hook.mjs each runs and whether that is this home's (current). */
  hookFiles: HookFile[];
  /** Captured by reading the agent's own store (T3 Code), not by hooks. */
  store: boolean;
  /** How this agent is captured: its hooks, its own store, or the `coding.sh run --` wrapper (tier C: nothing to install). */
  capture: "hooks" | "store" | "wrapper";
  lastEventAt: string | null;
  lastEventAgeMs: number | null;
  notes: string[];
  /** What keeps its hooks from firing (agent too old, hooks disabled, not trusted yet, a stale hook file), hooked or not. */
  blockers: string[];
}

/** A row doctor marks with "!": what is wrong, and the command that fixes it when one does. */
export interface DoctorWarning {
  check: "agent" | "agents" | "hook" | "mcp" | "spool" | "stats" | "sessions" | "ingest" | "proxy" | "statusline";
  agent?: string;
  message: string;
  /** For an agent: why its hooks will not fire, with the file and line to change when there is one. */
  blockers?: string[];
  next?: string;
}

/**
 * One agent's row: what it says, whether capture works, and the lines under it.
 * A hook-captured agent is ok only when hooks that run this home's hook.mjs are in a config
 * doctor read, that file exists, and nothing blocks them. Recent events alone are not capture:
 * they also come from an import, the proxy or a project doctor did not look in.
 * Hooks in projects only (none in the user config) capture those projects: `projectOnly`, a warning, not ok.
 */
function agentRow(a: DoctorAgent, hookInstalled: boolean, env: NodeJS.ProcessEnv): { state: string; ok: boolean; projectOnly: boolean; notes: string[] } {
  if (a.capture === "wrapper") return { state: `no hooks needed; capture with ${runCommand(env, a.id === "wrapper" ? "<cmd>" : a.id)}`, ok: true, projectOnly: false, notes: [] };
  const recent = a.lastEventAgeMs !== null && a.lastEventAgeMs < RECENT_EVENT_MS;
  if (a.store) return { state: a.hooked ? "reads its store" : "no store yet", ok: a.hooked || recent, projectOnly: false, notes: a.notes };
  const here = hooksHere(a);
  const elsewhere = a.hookFiles.find((f) => !f.current);
  const where = (f: HookFile) => `${f.file}${f.scope === "project" ? " (project)" : ""}`;
  const more = (n: number) => (n > 1 ? ` and ${n - 1} more` : "");
  // Hooked for this home in projects only: those projects are captured live, other folders are not.
  const only = a.onlyInProjects;
  const state =
    here !== undefined && a.blockers.length ? (staleHooks(a) ? "hooked but stale" : "hooked but not firing")
    : here !== undefined ? `hooked${only ? " only" : ""}${here === true ? "" : ` in ${where(here)}${more(a.hookFiles.filter((f) => f.current).length)}`}${hookInstalled ? "" : ", but the hook it runs is missing"}`
    : elsewhere ? `hooks in ${where(elsewhere)} run ${elsewhere.hook}, not this home's hook`
    : recent ? "events arriving, hook not in user config" : "not hooked";
  const working = here !== undefined && hookInstalled && a.blockers.length === 0;
  if (working && only) return { state, ok: false, projectOnly: true, notes: [`Only sessions in ${projectList(only)} are captured live; sessions in other folders are not.${only.length > 3 ? " The steps below name every project." : ""}`] };
  return { state, ok: working, projectOnly: false, notes: a.blockers };
}

export async function run(c: CommandContext): Promise<number> {
  if (c.flags.conformance) return (await import("../../conformance/doctor.ts")).runConformance(c);
  for (const f of ["since", "max-events"]) if (c.flags[f] !== undefined) throw new UsageError(`--${f} works only with --conformance`, { suggestion: cliCommand(c.env, ["doctor", "--conformance", `--${f}`, String(c.flags[f])]) });
  const { out, env } = c;
  const named = list(c.flags.agent);
  const port = portFlag(c.flags.port, 4318);
  const p = paths(env);

  const spin = out.spin("Checking agents…");
  const detected = await detectAll(named.length ? pickAdapters(named) : ADAPTERS);
  spin.stop();

  // Store: opens and answers a query.
  const store: {
    ok: boolean;
    kind?: string;
    url?: string;
    error?: string;
    lastEventAt?: Record<string, number>;
    /** Sessions with stored events and no row, by agent: invisible to sessions, the viewer and stats until `coding.sh ingest` folds them. Unset when the store can't tell. */
    missingRows?: { count: number; byAgent: Record<string, number> };
    /** Rows tagged fold:error (Session.stats.foldError). */
    foldErrors?: number;
    /** Recent model calls past a physical limit (PLAUSIBLE_LIMITS). Unset when there is none. */
    implausible?: { count: number; by: Record<string, number>; worst: string };
  } = { ok: false };
  const lastByAgent: Record<string, number> = {};
  // Where the agent's recent sessions ran: project-level hooks are looked for there.
  const cwdsByAgent: Record<string, string[]> = {};
  // LLM gateways: read-only config scan; keys are reported as set or not, never shown.
  const gatewaySetups = detectGatewaySetups(env, c.cwd, (n) => envRef(env, n));
  const gatewayConfigs = allGatewayConfigs(env);
  // Tagged sessions are counted for Vercel and every gateway an agent routes through or has a key,
  // so "routes claude-code via cliproxyapi" sits next to the sessions tagged gateway:cliproxyapi.
  const countedGateways = [...new Set<GatewayId>(["vercel", ...gatewaySetups.map((f) => f.gateway), ...gatewayConfigs.filter((g) => g.apiKey).map((g) => g.id)])];
  let gatewaySessions = 0;
  // The session with the most of those calls, by a reference that opens it when pasted (core/session-ref.ts).
  let worstRef: string | undefined;
  try {
    const ctx = await openContext({ env, cwd: c.cwd });
    try {
      store.kind = ctx.index.kind;
      store.url = maskStoreUrl(ctx.config.store.index);
      for (const { adapter } of detected) {
        const recent = await ctx.index.listSessions({ agent: adapter.id, limit: 5 });
        const s = recent[0];
        const at = s ? (dateMs(s.endedAt) ?? dateMs(s.startedAt)) : undefined;
        if (at !== undefined) lastByAgent[adapter.id] = at;
        cwdsByAgent[adapter.id] = recent.map((r) => r.cwd).filter((d): d is string => !!d);
      }
      const tagged = new Set<string>();
      for (const id of countedGateways) for (const s of await ctx.index.listSessions({ flag: gatewayFlag(id), limit: 1000 })) tagged.add(s.id);
      gatewaySessions = tagged.size;
      const missing = await ctx.index.sessionsWithoutRow?.();
      if (missing) {
        const byAgent: Record<string, number> = {};
        for (const m of missing) byAgent[m.agent] = (byAgent[m.agent] ?? 0) + 1;
        store.missingRows = { count: missing.length, byAgent };
      }
      store.foldErrors = (await ctx.index.listSessions({ flag: FLAGS.foldError })).length;
      const odd = await implausibleCalls(ctx.index);
      if (odd) {
        store.implausible = odd;
        worstRef = (await shortener(ctx.index))(odd.worst);
      }
      store.ok = true;
    } finally {
      await ctx.close();
    }
  } catch (e) {
    store.error = maskUrlsIn(e instanceof Error ? e.message : String(e));
  }

  // After an update the bin can lag the CLI (stale hook.mjs, cli-path naming an old install).
  const self = runningCli();
  const health = hookBinHealth(env, self);
  // The files the installed commands run: hook.sh outside Windows (it hands what it
  // does not handle to the hook.mjs beside it), hook.mjs on Windows.
  const hookGone = (process.platform === "win32" ? [p.hook] : [p.hookSh, p.hook]).find((f) => !existsSync(f));
  const hookBin: { path: string; installed: boolean; missing?: string; stale: boolean; owner?: string; ownerVersion?: string } & typeof health = { path: p.hook, installed: hookGone === undefined, ...health, stale: hookGone === undefined && (health.hookCurrent === false || health.cliPathCurrent === false || (health.cliPath !== null && !health.cliPathExists)) };
  if (hookGone !== undefined) hookBin.missing = hookGone;
  // bin/cli-path names another install that is still there: the hooks run it, and it owns the store.
  // Refreshing the bin would hand them to this one without asking; upgrade-store asks first.
  const owner = self !== undefined && hookGone === undefined ? storeOwner(p.root) : undefined;
  if (owner && owner.cli !== self) {
    hookBin.owner = owner.cli;
    if (owner.version) hookBin.ownerVersion = owner.version;
  }
  const home = resolve(userHome(env));
  const agents: DoctorAgent[] = [];
  for (const { adapter, result } of detected) {
    const newest = lastSpoolWrite(p.spool, adapter.id);
    const indexed = lastByAgent[adapter.id];
    const last = Math.max(newest?.mtimeMs ?? 0, indexed ?? 0) || undefined;
    const capture: DoctorAgent["capture"] = adapter.tail !== undefined ? "store" : adapter.tier === "C" ? "wrapper" : "hooks";
    // No hook in the user config: look for one in the projects the agent ran in
    // (Claude Code also reads <project>/.claude/settings.json and settings.local.json).
    const shown = result.installed || named.includes(adapter.id);
    const dirs = shown && capture === "hooks" && !result.hooked ? [...upward(c.cwd, home), ...(newest ? spoolCwds(newest.file) : []), ...(cwdsByAgent[adapter.id] ?? [])] : [];
    const found = dirs.length ? await projectHookFiles(adapter, dirs) : [];
    const projectHooks = found.map((f) => f.file);
    // Which settings file each hook lives in, and whether it runs this home's hook.mjs
    // (a project file written under another HOME or CODING_SH_HOME feeds that home, not this one).
    const hookFiles: HookFile[] =
      capture !== "hooks" || !shown ? []
      : [...(result.hooked ? await hookFilesIn(adapter, "user", c.cwd, p.hook) : []), ...projectHooks.map((file): HookFile => ({ file, scope: "project", ...hookTarget(file, p.hook) }))];
    // No hooks in the user config, some in projects for this home: only those projects are captured live.
    const onlyIn = result.hooked ? [] : [...new Set(found.filter((f) => hookFiles.some((h) => h.file === f.file && h.current)).map((f) => f.dir))];
    const agent: DoctorAgent = {
      id: adapter.id,
      name: adapter.displayName,
      tier: adapter.tier,
      installed: result.installed,
      version: result.version ?? null,
      // coding.sh hooks in the agent's user config.
      hooked: result.hooked,
      // Project-level config files holding coding.sh hooks, looked for only when the user config has none.
      projectHooks,
      // Every settings file doctor read holding its hooks (user config and projects), with the hook.mjs each runs and whether that is this home's (current).
      hookFiles,
      // Captured by reading the agent's own store (T3 Code), not by hooks.
      store: adapter.tail !== undefined,
      // How this agent is captured: its hooks, its own store, or the `coding.sh run --` wrapper (tier C: nothing to install).
      capture,
      lastEventAt: isoMs(last) ?? null,
      lastEventAgeMs: dateMs(last) !== undefined ? Date.now() - last! : null,
      notes: result.notes ?? [],
      // Hooks will not fire (agent too old, hooks disabled, not trusted yet):
      // "hooked" alone would read as working capture.
      blockers: blockingNotes(result.notes),
    };
    if (onlyIn.length) agent.onlyInProjects = onlyIn;
    agents.push(agent);
  }

  const spool = { path: p.spool, ...spoolWritable(p.spool) };
  const spoolProblems = spool.ok ? spoolAppendProblems(p.spool, env) : [];
  const mcp = checkMcpEntries(
    detected.filter((d) => d.result.installed || named.includes(d.adapter.id)).map((d) => d.adapter),
    env,
  );
  const receiver = { port, listening: await listening(port) };
  // The model API proxy: running or not, and the agents init --proxy routed through it.
  const ps = readProxyState(env);
  const proxyUp = !!ps && pidAlive(ps.pid) && (await probeProxy(ps.url)) !== undefined;
  const proxy = {
    running: proxyUp,
    ...(proxyUp ? { url: ps!.url, pid: ps!.pid } : {}),
    routes: proxyRoutes(env).map((r) => ({ agent: r.agent, file: r.file, url: r.url ?? null, ok: r.url === r.expected, chained: r.chained ?? null })),
  };
  const problems = (spool.ok ? 0 : 1) + (store.ok ? 0 : 1);
  // `key` is Vercel AI Gateway's; `sessions` counts the sessions tagged by Vercel or a gateway that is
  // configured or has a key (`counted` names them); `others` lists other gateways with a key set.
  const gs = gatewaySettings(env);
  const others = gatewayConfigs
    .filter((g) => g.id !== "vercel" && g.apiKey)
    .map((g) => ({ id: g.id, key: { set: true, source: g.keySource } }));
  const gateway = { configured: gatewaySetups, counted: countedGateways, key: gs.apiKey ? { set: true, source: gs.keySource } : { set: false, env: gs.apiKeyEnv }, sessions: gatewaySessions, others };

  // The rows below print nothing with --json (the document is the answer); every "!" row is also a warning in it.
  // Without --json the report is the answer, as in status: the rows and the notes under them go to
  // stdout, ending with the verdict, so `doctor | less` and `doctor > doctor.txt` keep all of it.
  // The next steps stay on stderr.
  const row = (label: string, value: string, glyph: "ok" | "warn" | "fail" | "none") => out.row(label, value, glyph, true);
  const note = (msg: string) => out.print(`  ${msg}`);
  const warnings: DoctorWarning[] = [];
  const warn = (label: string, value: string, w: DoctorWarning) => {
    warnings.push(w);
    row(label, value, "warn");
  };
  const shown = agents.filter((a) => a.installed || named.includes(a.id));
  // The CLI as the user's shell runs it (codingsh in PowerShell and cmd).
  const bin = nextStepBin(env);
  let notCapturing = 0;
  let withStaleHooks = 0;
  // Agents hooked in projects only, by project folder: the steps that capture every folder name each.
  const projectOnly: ProjectOnly[] = [];
  let onlyProjects = 0;
  for (const a of shown) {
    const r = agentRow(a, hookBin.installed, env);
    // The built-in wrapper is not something "installed": it is part of coding.sh.
    const parts = a.id === "wrapper" ? [r.state] : [a.version ? `v${a.version}` : "installed", r.state];
    if (a.lastEventAt) {
      parts.push(`last event ${ago(Date.parse(a.lastEventAt))}`);
    } else parts.push(a.capture === "wrapper" ? "no runs yet" : "no events yet");
    // "Any command (coding.sh run --)" reads better as "Any command" than cut off.
    const label = a.name.length >= LABEL_WIDTH ? a.name.replace(/\s*\(.*\)$/, "") : a.name;
    if (r.ok) row(label, parts.join(", "), "ok");
    else if (r.projectOnly) {
      const dirs = a.onlyInProjects ?? [];
      onlyProjects++;
      const init = cliCommand(env, ["init", "--agent", a.id]);
      // One warning per project, each with the command that removes its hooks from any folder.
      dirs.forEach((dir, i) => {
        const files = a.hookFiles.filter((h) => h.scope === "project" && h.current && resolve(h.file).startsWith(resolve(dir) + sep)).map((h) => h.file);
        const p = projectOnly.find((x) => x.dir === dir);
        if (p) {
          p.agents.push(a.id);
          p.files.push(...files);
        } else projectOnly.push({ dir, agents: [a.id], files });
        const where = dirs.length === 1 ? `only in the project ${dir}` : `only in ${dirs.length} projects, ${dir} among them`;
        const w: DoctorWarning = { check: "agent", agent: a.id, message: `${a.name} is hooked ${where}: sessions in other folders are not captured live. To capture every folder, remove the hooks from ${dirs.length === 1 ? "that project" : "each project"}, then run ${init}`, next: removeProjectHooks(env, dir, [a.id]) };
        if (i === 0) warn(label, parts.join(", "), w);
        else warnings.push(w);
      });
    } else {
      const maybe = mayCapture(a);
      if (maybe) withStaleHooks++;
      else notCapturing++;
      const hooks = a.capture === "hooks";
      const w: DoctorWarning = { check: "agent", agent: a.id, message: `${a.name} ${maybe ? "may not be capturing" : "is not capturing"}: ${r.state}` };
      if (hooks && a.blockers.length) w.blockers = a.blockers;
      if (hooks && (hooksHere(a) === undefined || staleHooks(a))) w.next = cliCommand(env, ["init", "--agent", a.id]);
      warn(label, parts.join(", "), w);
    }
    // Every blocker, hooked or not: each names what to change.
    for (const n of r.notes) note(n);
  }
  // The built-in wrapper's row is always shown: it is not an agent doctor found.
  if (!shown.some((a) => a.id !== "wrapper")) warn("Agents", `none detected; capture any agent with ${runCommand(env, "<cmd>")}`, { check: "agents", message: "No agent detected", next: runCommand(env, "<cmd>") });
  if (hookBin.missing !== undefined) warn("Hook", `missing at ${hookBin.missing}; run ${bin} init`, { check: "hook", message: `The hook is missing at ${hookBin.missing}`, next: `${bin} init` });
  else if (hookBin.owner !== undefined) {
    const named = `the coding.sh${hookBin.ownerVersion ? ` ${hookBin.ownerVersion}` : ""} at ${hookBin.owner}`;
    const upgrade = cliCommand(env, ["upgrade-store"]);
    warn("Hook", `hooks run ${named}, another install; run ${upgrade} to have them run this coding.sh ${version()} (it asks first)`, { check: "hook", message: `Hooks run ${named}, another install`, next: upgrade });
  } else if (hookBin.stale) {
    const why = hookBin.hookCurrent === false ? "differs from the hook this CLI ships" : hookBin.cliPath && !hookBin.cliPathExists ? `cli-path names a missing ${hookBin.cliPath}` : `cli-path names ${hookBin.cliPath ?? "nothing"}, not this CLI`;
    // Only the bin lags: refreshing it leaves the agent configs alone (init would rewrite them).
    warn("Hook", `${hookBin.path} is stale (${why}); run ${bin} update --refresh-bin`, { check: "hook", message: `${hookBin.path} is stale (${why})`, next: `${bin} update --refresh-bin` });
  } else row("Hook", hookBin.path, "ok");
  for (const m of mcp.filter((x) => !x.ok)) warn("MCP", `${m.agent}: ${m.problem} (${m.file}); run ${bin} init`, { check: "mcp", agent: m.agent, message: `${m.problem} (${m.file})`, next: `${bin} init` });
  // Windows: a status line installed by 0.1.7 or earlier runs `coding.sh statusline`, which PowerShell can't run.
  const line = staleStatusLine(env);
  if (line) {
    const message = `runs ${line.command}, which PowerShell and cmd can't run (${line.file})`;
    const reinstall = cliCommand(env, ["statusline", "install"]);
    warn("Status line", `${message}; run ${reinstall}`, { check: "statusline", message: `Claude Code's status line ${message}`, next: reinstall });
  }
  if (spool.ok && spoolProblems.length) for (const m of spoolProblems) warn("Spool", m, { check: "spool", message: m });
  else row("Spool", spool.ok ? `${spool.path} writable` : `${spool.path} not writable: ${spool.error}`, spool.ok ? "ok" : "fail");
  row("Store", store.ok ? `${store.kind} ${store.url}` : `can't open: ${store.error}`, store.ok ? "ok" : "fail");
  // The ingest the hook starts runs unseen: a failed one leaves a marker (core/ingest-health.ts).
  const stopped = readIngestStopped(p.ingestStopped);
  if (stopped) {
    const message = `Ingest ${ingestStoppedText(stopped)}`;
    warn("Ingest", ingestStoppedText(stopped), { check: "ingest", message, next: stopped.next });
  }
  const missing = store.missingRows;
  if (missing?.count) {
    const byAgent = Object.entries(missing.byAgent).sort((a, b) => b[1] - a[1]).map(([agent, n]) => `${agent} ${n}`);
    const message = `${plural(missing.count, "session")} ${missing.count === 1 ? "has" : "have"} events but no session row (${byAgent.join(", ")})`;
    warn("Sessions", `${message}; run ${bin} ingest`, { check: "sessions", message, next: `${bin} ingest` });
  }
  if (store.implausible) {
    const { count, by, worst } = store.implausible;
    const ref = worstRef ?? worst;
    const names: Record<string, string> = { speed: `over ${PLAUSIBLE_LIMITS.maxTokensPerSec} tok/s`, ttft: "first token outside the call", cost: "cost below 0 or over $" + PLAUSIBLE_LIMITS.maxCallCostUsd };
    const message = `${plural(count, "model call")} past physical limits (${Object.entries(by).map(([k, v]) => `${names[k] ?? k} ${v}`).join(", ")}); most in ${ref}`;
    warn("Stats", `${message}; see ${cliCommand(env, ["show", ref])}`, { check: "stats", message, next: cliCommand(env, ["show", ref]) });
  }
  if (store.foldErrors) {
    const message = `${plural(store.foldErrors, "session")} could not be folded (tagged ${FLAGS.foldError})`;
    warn("Sessions", `${message}; update coding.sh, then run ${bin} ingest`, { check: "sessions", message, next: `${bin} ingest` });
  }
  row("Receiver", receiver.listening ? `port ${port} in use (collector running?)` : `port ${port} free; start with ${bin} collector`, receiver.listening ? "ok" : "none");
  const routedNames = proxy.routes.filter((r) => r.ok).map((r) => `${ADAPTERS.find((a) => a.id === r.agent)?.displayName ?? r.agent}${r.chained ? ` (then ${r.chained})` : ""}`);
  if (proxy.running) row("Proxy", `${proxy.url} (pid ${proxy.pid})${routedNames.length ? `, routes ${routedNames.join(", ")}` : ""}`, "ok");
  else if (routedNames.length) {
    const message = `not running, but ${routedNames.join(" and ")} call it`;
    warn("Proxy", `${message}; it restarts on the next session start, or now with ${bin} proxy --background`, { check: "proxy", message: `The proxy is ${message}`, next: `${bin} proxy --background` });
  }
  else row("Proxy", `not running; route agents through it with ${bin} init --proxy`, "none");
  for (const r of proxy.routes.filter((x) => !x.ok)) {
    const message = `${r.agent} no longer points at the proxy (${r.file})`;
    warn("Proxy", `${message}; with the user's approval, ${bin} init --proxy or ${bin} uninstall --proxy`, { check: "proxy", agent: r.agent, message });
  }
  const routed = [...new Set(gateway.configured.filter((f) => f.active).map((f) => (f.gateway === "vercel" ? f.agent : `${f.agent} via ${f.gateway}`)))];
  const gwParts = [routed.length ? `routes ${routed.join(", ")}` : "not configured", gateway.key.set ? `key set (${gateway.key.source})` : "no key", `${gateway.sessions >= 1000 ? "1000+" : gateway.sessions} tagged sessions`];
  row("AI Gateway", gwParts.join(", "), routed.length || gateway.key.set || gateway.sessions ? "ok" : "none");
  if (others.length) row("Gateways", `keys set for ${others.map((g) => GATEWAYS[g.id].name).join(", ")}`, "ok");
  for (const f of gateway.configured) note(`${f.gateway === "vercel" ? "" : `${GATEWAYS[f.gateway].name}: `}${f.detail} (${f.where}${f.active ? "" : ", not selected"})`);
  const unhooked = shown.filter((a) => a.capture === "hooks" && hooksHere(a) === undefined);
  if (unhooked.length) out.next("Capture the agents without hooks", cliCommand(env, ["init", ...unhooked.flatMap((a) => ["--agent", a.id])]));
  const stale = shown.filter(staleHooks);
  if (stale.length) out.next("Rewrite the stale hooks", cliCommand(env, ["init", ...stale.flatMap((a) => ["--agent", a.id])]));
  for (const st of everyFolderSteps(env, projectOnly)) out.next(st.benefit, st.command);
  // `ok` and the exit code are about the spool and the store, so a script that checks them keeps
  // working; an agent that cannot capture is in `warnings` and on the last line.
  out.data({ ok: problems === 0, warnings, agents, hook: hookBin, mcp, spool, store, ...ingestStoppedField(stopped), receiver, proxy, gateway });
  const counts: string[] = [];
  if (notCapturing) counts.push(`${plural(notCapturing, "agent")} not capturing`);
  // Stale hooks the agent still runs may capture, so those agents are counted apart.
  if (withStaleHooks) counts.push(`${notCapturing ? withStaleHooks : plural(withStaleHooks, "agent")} with stale hooks`);
  if (onlyProjects) counts.push(`${counts.length ? onlyProjects : plural(onlyProjects, "agent")} hooked only in projects`);
  out.print(problems ? "problems found" : counts.join(", ") || "ok");
  return problems ? 1 : 0;
}
