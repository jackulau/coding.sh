// Home paths in what a full-mode sink sends: `/Users/<name>/…`, `/home/<name>/…` and
// `C:\Users\<name>\…` name the person, so the home folder becomes `~` before the payload leaves
// the machine. The rest of the path stays, so a path and the cwd it is under still match.
import { homedir } from "node:os";
import type { AgentEvent, Session } from "../schema/index.ts";
import type { Redactor } from "../core/redact.ts";

/** A character of a user name: letters, digits and the punctuation names use, not `,;()'"` or a separator. */
const CH = String.raw`[\p{L}\p{M}\p{N}_.$@+#%~\-]`;
/** A user name: an apostrophe only inside it (`O'Brien`), so a quote around a path is not taken. */
const NAME = String.raw`${CH}+(?:'${CH}+)*`;
/** A Windows separator: `\`, `/`, or either escaped as in JSON text (`\\`, `\/`). */
const WSEP = String.raw`(?:\\+|\\*\/)`;
/** A POSIX separator, or `\/` as in JSON text. */
const PSEP = String.raw`\\*\/`;
/** Not a person's folder: the shared ones Windows keeps under Users. */
const SHARED_WIN = String.raw`(?!(?:Public|Default|Default User|All Users)(?!${CH}))`;
/** The start of a Windows home: `C:\Users\`, Git Bash `/c/Users/`, WSL `/mnt/c/Users/`, Cygwin `/cygdrive/c/Users/`. */
const WIN_PREFIX = String.raw`[A-Za-z]:${WSEP}[Uu]sers${WSEP}|(?:${PSEP}(?:mnt|cygdrive))?${PSEP}[A-Za-z]${PSEP}Users${PSEP}`;
/**
 * A Windows name can have spaces (`C:\Users\Ann Lee\…`). It is taken with them only when a separator
 * follows; otherwise it ends at the first space, so `cd C:\Users\ann && npm test` keeps `&& npm test`.
 */
const WIN_NAME = String.raw`${SHARED_WIN}(?:${NAME}(?: ${NAME})+(?=${WSEP})|${NAME})`;
/**
 * A home folder: Windows as above; macOS `/Users/<name>` but not `/Users/Shared`; Linux
 * `/home/<name>` and `/var/home/<name>` but not Homebrew's `/home/linuxbrew`. Case-sensitive, so an
 * API route such as `/users/42` stays. A bare `/home/<word>` is scrubbed: it has the shape of a home
 * folder, and leaving a name is worse than turning a route such as `/home/settings` into `~`.
 */
const GENERIC = String.raw`(?:${WIN_PREFIX})${WIN_NAME}|(?<![A-Za-z]:\\*)${PSEP}Users${PSEP}(?!Shared(?!${CH}))${NAME}|(?:${PSEP}var)?${PSEP}home${PSEP}(?!(?:linuxbrew|lost\+found)(?!${CH}))${NAME}`;
/** A string that is only a Windows home folder whose name has a space, such as a session's cwd. */
const WHOLE_WIN = new RegExp(String.raw`^(?:${WIN_PREFIX})${SHARED_WIN}${NAME}(?: ${NAME})+${WSEP}?$`, "u");

/** A character a path does not start right after, unless what precedes it is a flag (`-v`, `-I`, `--dir`). */
const GLUED = /[\p{L}\p{N}_.~-]/u;
const FLAG = /--?[A-Za-z][\w-]{0,30}$/;

/** Whether a match at `off` starts a path: after the start, a space or punctuation, or a flag such as `-v/home/…`. */
function startsPath(s: string, off: number): boolean {
  if (off === 0 || !GLUED.test(s.charAt(off - 1))) return true;
  const m = FLAG.exec(s.slice(Math.max(0, off - 32), off));
  if (!m) return false;
  const start = off - m[0].length;
  return start === 0 || !GLUED.test(s.charAt(start - 1));
}

/**
 * This machine's home folder, matched exactly and first, so a home outside the shapes above
 * (`/export/home/<name>`, `/usr/home/<name>`, HOME set to `/data/<name>`) is scrubbed too, with
 * either separator, escaped as in JSON, and as Git Bash, WSL or Cygwin write a Windows drive.
 */
function homeSource(home: string): string | undefined {
  const parts = home.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 2) return undefined;
  const esc = (p: string) => p.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const drive = /^([A-Za-z]):$/.exec(parts[0] ?? "");
  if (!drive) return String.raw`${WSEP}` + parts.map(esc).join(WSEP) + `(?!${CH})`;
  // Windows paths ignore case.
  const ci = (p: string) => esc(p).replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
  const d = ci(drive[1] ?? "");
  return String.raw`(?:${d}:|(?:${PSEP}(?:mnt|cygdrive))?${PSEP}${d})${WSEP}` + parts.slice(1).map(ci).join(WSEP) + `(?!${CH})`;
}

let cache: { home: string; re: RegExp; name: RegExp | undefined } | undefined;
function pattern(): { re: RegExp; name: RegExp | undefined } {
  let home = "";
  try {
    home = homedir();
  } catch {
    // No home folder: the shapes above still apply.
  }
  if (cache?.home !== home) {
    const own = homeSource(home);
    const last = own ? home.split(/[\\/]+/).filter(Boolean).pop() : undefined;
    const name = last ? new RegExp(last.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"), "iu") : undefined;
    cache = { home, re: new RegExp(own ? `${own}|${GENERIC}` : GENERIC, "gu"), name };
  }
  return cache;
}

/** `s` with every home folder in it replaced by `~`. */
export function scrubHomePath(s: string): string {
  const { re, name } = pattern();
  if (!/Users|users|home/.test(s) && !name?.test(s)) return s;
  if (WHOLE_WIN.test(s)) return "~";
  return s.replace(re, (m: string, off: number) => (startsPath(s, off) ? "~" : m));
}

/** A copy of `v` with the home folders scrubbed from every string, object keys too; `v` itself when none had one. */
function scrub(v: unknown): unknown {
  if (typeof v === "string") return scrubHomePath(v);
  if (Array.isArray(v)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < v.length; i++) {
      const x = scrub(v[i]);
      if (x !== v[i]) (out ??= v.slice())[i] = x;
    }
    return out ?? v;
  }
  if (v && typeof v === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const k2 = scrubHomePath(k);
      const x2 = scrub(x);
      if (k2 !== k || x2 !== x) changed = true;
      out[k2] = x2;
    }
    return changed ? out : v;
  }
  return v;
}

/** An event or session as a full-mode sink sends it: home folders in its strings become `~`. */
export function withoutHomePaths<T extends AgentEvent | Session>(v: T): T {
  return scrub(v) as T;
}

/** `r`, then home folders become `~`: what serve's full-mode forward runs over every string. */
export function scrubbingHomePaths(r: Redactor): Redactor {
  return {
    rules: r.rules,
    string: (s, tally) => scrubHomePath(r.string(s, tally)),
    value: (v, tally) => scrub(r.value(v, tally)) as typeof v,
    event: (e, tally) => withoutHomePaths(r.event(e, tally)),
  };
}
