// Temporary copies of agents' SQLite stores (more/_util.ts openSqliteCopy).
//
// Each copy is a <tmpdir>/csh-sqlite-XXXXXX dir holding the database, its WAL and SHM,
// and an owner file with the pid of the process that made it. A copy can be large
// (T3 Code's store is 1.7 GB), and the process that made it can be killed before it
// removes it: a read's tail import runs in a child that the read kills at its deadline,
// and on Windows a kill runs no cleanup at all. So whoever opens the next copy, and the
// read that killed the child, removes the copies whose owner is no longer running.
//
// One process at a time copies a given database, and one at a time imports T3 Code's store: a lock
// file per source database in tmpdir() (sourceLockPath, core/lock.ts). Several agents ending
// sessions together each start a background ingest; without the locks each made its own copy of a
// store of several GB, and they slowed each other down for half an hour. A lock whose holder died
// is broken by the next process that wants it.
// Only node: built-ins, core/lock.ts and core/remove.ts here: the read's process imports this without the adapters.
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { acquireLock, type Lock } from "../../core/lock.ts";
import { removeSync } from "../../core/remove.ts";

export const SQLITE_COPY_PREFIX = "csh-sqlite-";
/** The file in a copy's dir that names its owner's pid. */
export const SQLITE_COPY_OWNER = "owner.pid";
/** A copy dir without an owner file (made before owner files, or being made right now) is removed once it is this old. */
export const UNOWNED_COPY_AGE_MS = 60 * 60 * 1000;
/**
 * A copy dir made longer ago than this is removed even when a process with its owner's pid runs: no read
 * holds a copy that long, and Windows soon gives a killed owner's pid to another process. On Windows a
 * copy still open can't be removed, so a live owner keeps it either way.
 */
export const OWNED_COPY_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** Copies this process made and has not removed yet: removed at exit, and never reaped while open. */
const live = new Map<string, () => void>();
let exitHook = false;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function remove(dir: string, retries = 3): boolean {
  // Retries, with a linear backoff (6 wait 1 s in all): on Windows a just-killed owner's handles outlive it a moment.
  const opts = { maxRetries: retries, retryDelay: 50 };
  try {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw e;
    }
    // The database, WAL and SHM first and the owner file last. A removal cut short keeps the owner file, so the
    // next reap knows the copy is a dead process's and removes the rest. Cut short: a read's tail child stops by
    // itself just before its deadline and is still removing its copy (a 1.7 GB file) when the read kills it, or a
    // file is still held open. Without the owner file the rest looked like a copy being made and stayed an hour.
    for (const n of names) if (n !== SQLITE_COPY_OWNER) removeSync(join(dir, n), opts);
    removeSync(dir, opts);
    return true;
  } catch {
    return false; // still in use: the next reap tries again
  }
}

function newestMtime(dir: string): number {
  let t = statSync(dir).mtimeMs;
  for (const n of readdirSync(dir)) {
    try {
      t = Math.max(t, statSync(join(dir, n)).mtimeMs);
    } catch {
      // removed meanwhile
    }
  }
  return t;
}

/**
 * Removes the copy dirs in tmpdir() whose owner process is no longer running, those
 * without an owner file older than UNOWNED_COPY_AGE_MS, and those made longer ago than
 * OWNED_COPY_MAX_AGE_MS. Never touches this process's open copies, or another live
 * process's younger ones. `killed`: a child this process has just killed, whose
 * copies go even if it is still exiting. Returns how many it removed. Never throws.
 */
export function reapSqliteCopies(o: { now?: number; killed?: number } = {}): number {
  const root = tmpdir();
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  const now = o.now ?? Date.now();
  let n = 0;
  for (const name of names) {
    if (!name.startsWith(SQLITE_COPY_PREFIX)) continue;
    const dir = join(root, name);
    if (live.has(dir)) continue;
    try {
      const st = statSync(dir);
      if (!st.isDirectory()) continue;
      let owner: number | undefined;
      try {
        const pid = Number(readFileSync(join(dir, SQLITE_COPY_OWNER), "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) owner = pid;
      } catch {
        // no owner file
      }
      const killed = owner !== undefined && owner === o.killed;
      const stale = owner !== undefined ? killed || owner === process.pid || now - st.mtimeMs > OWNED_COPY_MAX_AGE_MS || !pidAlive(owner) : now - newestMtime(dir) > UNOWNED_COPY_AGE_MS;
      if (!stale) continue;
      // A child killed a moment ago can hold its files open until it is gone: wait up to a second for that.
      if (remove(dir, killed ? 6 : 3)) n++;
    } catch {
      // removed meanwhile, or unreadable: not ours to judge
    }
  }
  return n;
}

/** A new, empty copy dir in tmpdir(), owned by this process. Throws when it can't be made. */
export function makeSqliteCopyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), SQLITE_COPY_PREFIX));
  live.set(dir, () => {});
  try {
    writeFileSync(join(dir, SQLITE_COPY_OWNER), String(process.pid));
  } catch (e) {
    releaseSqliteCopyDir(dir);
    throw e;
  }
  if (!exitHook) {
    exitHook = true;
    // A process that exits with a copy still open (process.exit mid-import) removes it on the way out.
    process.once("exit", () => {
      for (const dir of [...live.keys()]) releaseSqliteCopyDir(dir);
    });
  }
  return dir;
}

/** Sets what closes the database opened in a copy dir, so exit can close it before removing the files. */
export function onSqliteCopyRelease(dir: string, close: () => void): void {
  if (live.has(dir)) live.set(dir, close);
}

/** Closes what is open in a copy dir and removes it. */
export function releaseSqliteCopyDir(dir: string): void {
  const close = live.get(dir);
  live.delete(dir);
  try {
    close?.();
  } finally {
    remove(dir);
  }
}

/** Lock files in tmpdir(), one per source database and use: <prefix><hash>.<kind>.lock. Not copies: the reap leaves them. */
export const SOURCE_LOCK_PREFIX = "csh-source-";
/**
 * A source lock whose holder's file is older than this is stale even if its pid runs (a pid reused
 * after its holder was killed). The holder refreshes it every 15 s while its event loop runs; a copy
 * of several GB, or a long synchronous read, can hold that back for minutes.
 */
export const SOURCE_LOCK_STALE_MS = 30 * 60 * 1000;

/**
 * The lock file for one source database: `copy` is held while a copy of it exists, `read` while an
 * import reads it. Keyed by the database's absolute path (case-folded on Windows).
 */
export function sourceLockPath(dbPath: string, kind: "copy" | "read"): string {
  const abs = resolve(dbPath);
  const key = process.platform === "win32" ? abs.toLowerCase() : abs;
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return join(tmpdir(), `${SOURCE_LOCK_PREFIX}${hash}.${kind}.lock`);
}

/**
 * Takes the `kind` lock of a source database, waiting up to `waitMs` while another live process holds
 * it. Undefined when it is still held then. When the lock can't be written at all (no temp directory),
 * the caller goes on without it: a lock that can't be taken is not a reason to stop reading.
 */
export async function lockSource(dbPath: string, kind: "copy" | "read", waitMs: number): Promise<Lock | undefined> {
  const path = sourceLockPath(dbPath, kind);
  try {
    return await acquireLock(path, { waitMs, staleMs: SOURCE_LOCK_STALE_MS });
  } catch (e) {
    if ((e as Error).name === "LockBusyError") return undefined;
    return { path, assertHeld() {}, release() {} };
  }
}
