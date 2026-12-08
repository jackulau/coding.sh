// Run a command module in this process against a throwaway store: seed sessions,
// call run(), read what it printed. No real agent home or store is opened.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlagValue } from "../../src/cli/args.ts";
import { Output } from "../../src/cli/output.ts";
import type { CommandContext, CommandModule } from "../../src/cli/types.ts";
import type { AgentEvent, Session } from "../../src/core/types.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { removeTestDir } from "../_rm.ts";

export interface Sandbox {
  root: string;
  env: NodeJS.ProcessEnv;
  /** Seed sessions into the store the commands open. */
  seed(sessions: Session[], events?: AgentEvent[]): Promise<void>;
  cleanup(): void;
}

export function sandbox(extra: NodeJS.ProcessEnv = {}): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "csh-cmd-")));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const data = join(home, ".coding.sh");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    CODING_SH_HOME: data,
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    CODEX_HOME: join(root, "codex"),
    CODING_SH_NO_AUTO_INGEST: "1",
    CODING_SH_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    PATH: process.env.PATH,
    ...extra,
  };
  return {
    root,
    env,
    async seed(sessions, events = []) {
      mkdirSync(data, { recursive: true });
      const index = await SqliteIndexStore.open(join(data, "index.db"));
      await index.migrate();
      for (const s of sessions) await index.upsertSession(s);
      if (events.length) await index.putEvents(events);
      await index.close();
    },
    cleanup: () => removeTestDir(root),
  };
}

/** The variables agents and the store resolve their homes from (the list tmpEnv() in test/adapters/_helpers.ts clears). */
const AGENT_HOME_KEYS = ["HOME", "USERPROFILE", "CODING_SH_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CURSOR_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "OPENCODE_DB", "CODING_SH_NO_AUTO_INGEST"];

/** The runCmd calls running now, the agent homes they point process.env at, and the values it had before. */
let running = 0;
let runningHomes: Record<string, string | undefined> = {};
let savedHomes: Record<string, string | undefined> = {};

function setHomes(values: Record<string, string | undefined>): void {
  for (const k of AGENT_HOME_KEYS) {
    if (values[k] === undefined) delete process.env[k];
    else process.env[k] = values[k];
  }
}

export interface Ran {
  code: number | void;
  stdout: string;
  stderr: string;
  json?: any;
  error?: any;
}

export async function runCmd(mod: CommandModule, sb: Sandbox, opts: { action?: string; flags?: Record<string, FlagValue>; positionals?: string[]; rest?: string[]; json?: boolean; cwd?: string; argv?: string[]; /** Ctrl-C: the signal main() aborts on the first SIGINT. */ signal?: AbortSignal; /** The platform printed commands are named for (Output platform). */ platform?: NodeJS.Platform; /** Gets the output as the command starts; its stdout and stderr grow as it runs (a command that runs until signal aborts it). */ live?: (ran: Ran) => void } = {}): Promise<Ran> {
  const res: Ran = { code: undefined, stdout: "", stderr: "" };
  const outOpts: ConstructorParameters<typeof Output>[0] = {
    json: opts.json === true,
    env: sb.env,
    stdout: { write: (s: string) => ((res.stdout += s), true), isTTY: false },
    stderr: { write: (s: string) => ((res.stderr += s), true), isTTY: false },
    stdin: { isTTY: false },
  };
  if (opts.platform) outOpts.platform = opts.platform;
  const out = new Output(outOpts);
  const c: CommandContext = { action: opts.action, flags: opts.flags ?? {}, positionals: opts.positionals ?? [], rest: opts.rest ?? [], out, env: sb.env, cwd: opts.cwd ?? sb.env.HOME!, debug: false, signal: opts.signal ?? new AbortController().signal, argv: opts.argv };
  // Some paths (the inline transcript ingest a read runs, os.homedir()) resolve agent homes from
  // process.env, not c.env. Point those at the sandbox while the command runs, or a read would
  // ingest the real ~/.claude and ~/.codex into the sandbox store. Commands that overlap
  // (Promise.all) share one sandbox: the first to start sets process.env, the last to end puts it back.
  const homes = Object.fromEntries(AGENT_HOME_KEYS.map((k) => [k, sb.env[k]]));
  if (running && AGENT_HOME_KEYS.some((k) => homes[k] !== runningHomes[k])) throw new Error("runCmd: commands that overlap must run in one sandbox");
  if (!running++) {
    runningHomes = homes;
    savedHomes = Object.fromEntries(AGENT_HOME_KEYS.map((k) => [k, process.env[k]]));
    setHomes(homes);
  }
  opts.live?.(res);
  try {
    res.code = await mod.run(c);
  } catch (e) {
    res.error = e;
  } finally {
    if (!--running) setHomes(savedHomes);
  }
  if (opts.json && res.stdout.trim()) {
    try {
      res.json = JSON.parse(res.stdout);
    } catch {
      // not a single JSON document
    }
  }
  return res;
}

/**
 * The words a POSIX shell passes for a printed command line: split on blanks, grouped by quotes, a
 * backslash keeping the next character, and an unquoted or double-quoted `$name` expanded to nothing.
 */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else word += ch;
      continue;
    }
    if (ch === quote) {
      quote = undefined;
      continue;
    }
    if (!quote && (ch === " " || ch === "\t")) {
      if (word !== undefined) words.push(word);
      word = undefined;
      continue;
    }
    word ??= "";
    const variable = ch === "$" ? /^\$(\{[^}]*\}|[A-Za-z_]\w*|[0-9?#@*!$-])/.exec(line.slice(i)) : null;
    if (variable) i += variable[0].length - 1;
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    else if (ch === "\\") word += line[++i] ?? "";
    else word += ch;
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** A session row with the stats most tests do not care about filled in. */
export function mkSession(id: string, startedAt: number, extra: Omit<Partial<Session>, "stats"> & { stats?: Partial<Session["stats"]> } = {}): Session {
  const { stats, ...rest } = extra;
  return { id, agent: "claude-code", title: id, startedAt, endedAt: startedAt + 1000, flags: [], stats: { events: 1, turns: 1, toolCalls: 0, toolErrors: 0, filesChanged: 0, subagents: 0, ...stats }, ...rest } as unknown as Session; // slop-allow chained-as: a session row with only the fields these tests read
}
