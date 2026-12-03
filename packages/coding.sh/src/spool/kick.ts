// Session-end background ingest, started from the hook so captured sessions
// show up (and reach configured sinks) without anyone running `coding.sh ingest`.
//
// Cheap by construction: only on end-of-turn/session events, one tiny marker
// write, a look at the ingest lock, one small file read, and a detached `node
// cli.mjs ingest --background` that the hook never waits for. The child takes
// the ingest lock without waiting (exits quietly when another ingest holds
// it), so concurrent sessions do not ingest the same spool range twice, short
// of the stalls core/lock.ts names.
//
// No lost wakeups: the marker (`spool/.ingest.pending`) is touched AFTER the
// spool line is appended and BEFORE the lock is checked. A live holder clears
// it before each pass and checks it again after releasing (core/ingest.ts), so
// a kick skipped because an ingest was running is picked up by that ingest: by
// another pass, or after its last pass by the background ingest it starts
// (core/context.ts). A lock left by a dead holder (crash, SIGKILL) is stale
// and does not block.
//
// Skipped for eval trials (CODING_SH_TRIAL: the runner ingests itself) and when
// CODING_SH_NO_AUTO_INGEST=1. User fan-outs that set CODING_SH_RUN_ID without
// CODING_SH_TRIAL trigger normal background ingest.
//
// On the hook's hot path: it takes node:fs, and node:child_process when it starts an ingest,
// from process.getBuiltinModule as ./hook.ts says.
import { isLocked, wakeMarker } from "../core/lock.ts";
import { paths } from "../core/paths.ts";
import { isTrialEnv } from "../core/trials.ts";

const fs = process.getBuiltinModule("node:fs");

/** Hook events that end a turn or a session, across agents. */
export const END_EVENT = /^(stop|session[._-]?end|session\.idle|afteragent)$/i;

export type KickSpawner = (command: string, args: string[], options: { detached: true; stdio: "ignore"; windowsHide: true; env: NodeJS.ProcessEnv }) => { unref(): void; on(event: "error", listener: (err: Error) => void): unknown };

/** Returns the CLI path a background ingest was started with, or undefined when skipped. */
export function kickIngest(event: string, env: NodeJS.ProcessEnv = process.env, spawn?: KickSpawner): string | undefined {
  if (!END_EVENT.test(event) || isTrialEnv(env) || env.CODING_SH_NO_AUTO_INGEST === "1") return undefined;
  const p = paths(env);
  try {
    fs.writeFileSync(wakeMarker(p.ingestLock), "", { mode: 0o600 });
  } catch {
    // no spool dir yet: nothing for an ingest to miss
  }
  if (isLocked(p.ingestLock)) return undefined; // the live holder re-runs for the marker
  let cli: string;
  try {
    cli = fs.readFileSync(p.cliPointer, "utf8").trim();
  } catch {
    return undefined; // init ran from source, or before this existed: reads ingest lazily
  }
  return spawnBackgroundIngest(cli, env, spawn);
}

/**
 * Starts `node <cli> ingest --background` detached (it outlives this process and
 * exits quietly when another ingest holds the lock). Returns `cli`, or undefined
 * when that file is missing. Also used by reads that ran out of their ingest budget,
 * and by init (`extra`: --backfill and its agents) when its import budget runs out.
 */
export function spawnBackgroundIngest(cli: string | undefined, env: NodeJS.ProcessEnv = process.env, spawn?: KickSpawner, extra: string[] = []): string | undefined {
  if (!cli || !fs.existsSync(cli)) return undefined;
  const run = spawn ?? (process.getBuiltinModule("node:child_process").spawn as unknown as KickSpawner);
  const child = run(process.execPath, [cli, "ingest", "--background", ...extra], { detached: true, stdio: "ignore", windowsHide: true, env: { ...env, NODE_OPTIONS: undefined } });
  // A spawn that fails (node gone after an upgrade, no process slots) reports it here, after this
  // returns: unheard, it would end the process that started it. The marker stays for the next kick.
  child.on("error", () => {});
  child.unref();
  return cli;
}

/** Hook events that start a session, across agents. */
export const START_EVENT = /^session[._-]?start$/i;

/**
 * Restarts the proxy agents were routed through (`init --proxy`) when it is
 * not running, so a reboot never leaves an agent pointed at a dead port: on a
 * session start, when ~/.coding.sh/proxy-installs.json exists and the pid in
 * proxy.json is gone, starts `node <cli> proxy --background` detached. The
 * agent retries its first request while the proxy comes up. Returns the CLI
 * path when it started one. CODING_SH_NO_PROXY_AUTOSTART=1 turns it off.
 */
export function kickProxy(event: string, env: NodeJS.ProcessEnv = process.env, spawn?: KickSpawner): string | undefined {
  if (!START_EVENT.test(event) || env.CODING_SH_NO_PROXY_AUTOSTART === "1") return undefined;
  const p = paths(env);
  if (!fs.existsSync(p.proxyInstalls)) return undefined;
  try {
    const pid = (JSON.parse(fs.readFileSync(p.proxyState, "utf8")) as { pid?: unknown }).pid;
    if (typeof pid === "number" && pid > 0) {
      process.kill(pid, 0);
      return undefined; // running
    }
  } catch (e) {
    // EPERM: alive under another user. Anything else: no state file, or the pid is gone.
    if ((e as NodeJS.ErrnoException).code === "EPERM") return undefined;
  }
  let cli: string;
  try {
    cli = fs.readFileSync(p.cliPointer, "utf8").trim();
  } catch {
    return undefined;
  }
  if (!cli || !fs.existsSync(cli)) return undefined;
  const run = spawn ?? (process.getBuiltinModule("node:child_process").spawn as unknown as KickSpawner);
  const child = run(process.execPath, [cli, "proxy", "--background"], { detached: true, stdio: "ignore", windowsHide: true, env: { ...env, NODE_OPTIONS: undefined } });
  child.on("error", () => {}); // as in spawnBackgroundIngest: a failed spawn must not end the hook
  child.unref();
  return cli;
}
