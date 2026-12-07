// Wires the coding.sh MCP server: one lazily opened store per process, the
// spool ingested before reads (throttled) so answers include what was just
// captured, and the stdio loop. stdout carries protocol frames only.
//
// The ingest before a read has the CLI reads' budget (1.5 s, CODING_SH_READ_BUDGET_MS):
// past it the tool answers from what is indexed, a background `coding.sh ingest`
// finishes the rest, and the answer carries `pending: { files, indexing }`, so a
// big backlog never stalls the agent that called the tool. While the index is folded again after an
// upgrade (a background ingest does it), every answer carries `index: { refolding: true }`.
import { openContext, storeOpenNext, type Context } from "../core/context.ts";
import { autoIngest, pendingField, readBudgetMs, refolding, type IngestBacklog } from "../cli/common.ts";
import { version } from "../cli/meta.ts";
import { updateInfo } from "../cli/status-info.ts";
import { paths } from "../core/paths.ts";
import { maskUrlsIn } from "../core/store-url.ts";
import { schemaViolations } from "../toolevals/jsonschema.ts";
import { McpServer, serveStdio, ToolError, type StdioStreams } from "./protocol.ts";
import { buildPrompts } from "./prompts.ts";
import { buildResources } from "./resources.ts";
import { buildSkillProvider } from "./skills.ts";
import { buildTools, type ToolCtx } from "./tools.ts";

export const SERVER_NAME = "coding.sh";

export interface CodingShMcpOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Minimum gap between spool ingests (default 2000 ms). */
  ingestIntervalMs?: number;
  /** How long a tool call waits on ingest before answering from what is indexed (default: the CLI reads' budget). */
  ingestBudgetMs?: number;
  /** The ingest a tool call runs before reading (default: the CLI reads' autoIngest); tests pass a slow one. */
  autoIngest?: typeof autoIngest;
  /** How far past the budget a call waits for an ingest that is still running (default 250 ms). */
  ingestGraceMs?: number;
  /** Gap between progress notifications while a call with a progressToken runs (default 5000 ms). */
  progressIntervalMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
  /** The tools served (`coding.sh mcp --tools`): every tool (default), or the triage profile. */
  tools?: ToolProfile;
}

export interface CodingShMcp {
  server: McpServer<ToolCtx>;
  close(): Promise<void>;
}

/**
 * Tool profiles for `coding.sh mcp --tools`. triage: the read-only tools a fleet agent triages with.
 * status is in it so an agent can tell "nothing failed" from "nothing was captured".
 */
export const TOOL_PROFILES = {
  triage: ["work", "status", "sessions_list", "session_get", "session_tree", "search", "failures", "usage", "improve"],
} as const;
export type ToolProfile = "all" | keyof typeof TOOL_PROFILES;

const ABOUT = "coding.sh records every coding-agent session on this machine (prompts, tool calls, model calls, tokens, latency, subagents) in a local store.";

const TRIAGE_GUIDE = [
  "This server serves the read-only triage tools only.",
  "work: what needs attention now. sessions_list or search find sessions; session_get gives a digest; session_tree, a run's subagent tree.",
  "failures: tool errors and flags. usage: tokens and cost. improve: what goes wrong most and the AGENTS.md or CLAUDE.md line that fixes it.",
  "status: whether capture works, when data looks missing or stale.",
].join(" ");

const ANSWERS = [
  'A result with pending: {files, indexing} was answered before every capture was indexed: it covers what is indexed so far; call again shortly for the rest.',
  "A result with index.refolding: true was answered while coding.sh rebuilds its index after an upgrade: sessions it has not reached yet show the stats of the older version; call again in a minute for the rest.",
  "Answers stay under 25,000 characters. A page that would be longer has fewer rows and limitUsed; a tool with a cursor argument also returns nextCursor for the rest.",
].join(" ");

const BASE_INSTRUCTIONS = [
  ABOUT,
  "Start with session_current for the session you are in, sessions_list or search to find others, then session_get for a digest.",
  "To improve the user's setup, start with improve: what goes wrong most in this repo's sessions and the AGENTS.md or CLAUDE.md line that fixes it. For \"did my AGENTS.md change help?\" call harness_changes, not git.",
  "To audit the setup and trim what goes unused (memory files, skills, AGENTS.md, CLAUDE.md, rules), call harness_audit; ask the user before deleting anything, then call it with check: true. Its next is the refine run command: give it to the user, it runs for minutes.",
  "For trends use failures (raw tool errors and flags), latency, usage (tokens/cost) and subagents. experiments_list and experiment_compare read eval results.",
  "For a question no tool answers (per turn, per edit, a join), sql runs one read-only query; schema: true lists its tables and views.",
  "In an experiment session, call exp_session_note with the hypothesis before each run and the reading after it; exp_session_summary returns the timeline.",
  "To build evals for the user, call eval_init (a suite in evals/<name>/ from failed sessions, a skill's trigger prompts, or cases you write), then tell them its run command.",
  "To check whether a judge label agrees with the user's own labels, call judge_agreement; review_queues shows how many items each hand-labelling queue has left.",
  "eval_from_session, eval_init, score_add and exp_session_note write; ask the user before calling eval_from_session or eval_init with confirm: true.",
  ANSWERS,
].join(" ");

/**
 * An answer with `refolding: true` merged into its `index` object; unchanged when `index` is not an
 * object. 27 characters at most, within what a page leaves of CHARACTER_LIMIT (mcp/tools.ts PAGE_LIMIT)
 * with `pending`: the instructions say what it means.
 */
export function withRefolding(r: Record<string, unknown>): Record<string, unknown> {
  const idx = r.index;
  if (idx !== undefined && (idx === null || typeof idx !== "object" || Array.isArray(idx))) return r;
  return { ...r, index: { ...(idx as Record<string, unknown> | undefined), refolding: true } };
}

/** Server instructions for the profile, with a one-line notice when the update checker found a newer release. */
export function instructions(env: NodeJS.ProcessEnv = process.env, profile: ToolProfile = "all"): string {
  let note = "";
  try {
    const u = updateInfo(paths(env).root);
    if (u.available) note = ` Update available: coding.sh ${String(u.latest)} (running ${String(u.current)}). Mention it to the user once; the status tool has details.`;
  } catch {
    // no cache yet
  }
  return (profile === "all" ? BASE_INSTRUCTIONS : [ABOUT, TRIAGE_GUIDE, ANSWERS].join(" ")) + note;
}

export function createCodingShMcp(o: CodingShMcpOptions = {}): CodingShMcp {
  const env = o.env ?? process.env;
  const cwd = o.cwd ?? process.cwd();
  const log = o.log ?? ((m: string) => process.stderr.write(`coding.sh mcp: ${m}\n`));
  const now = o.now ?? Date.now;
  const interval = o.ingestIntervalMs ?? 2000;
  let opened: Promise<Context> | undefined;
  let lastIngest = -Infinity;
  let ingesting: Promise<void> | undefined;
  // What the last ingest left for the background; reported on every answer until an ingest finds none.
  let backlog: IngestBacklog = { pendingFiles: 0, indexing: false };
  // Whether the last call that read the store found the index being folded again (cli/common.ts refolding).
  let refold = false;

  const open = (): Promise<Context> => {
    opened ??= openContext({ env, cwd }).catch((e: unknown) => {
      opened = undefined;
      // The next step follows what named the store (core/context.ts storeOpenNext).
      const next = (e as { reason?: unknown }).reason === "no_fts5" ? "Install Node 22.16 or newer" : storeOpenNext(env, e).join(" ");
      // A store's error can name its URL, password included: masked, as `coding.sh doctor` does.
      throw new ToolError(`Couldn't open the coding.sh store: ${maskUrlsIn(e instanceof Error ? e.message : String(e))}. ${next}.`);
    });
    return opened;
  };

  // The spool, then store-based agents (T3 Code) and agents whose hooks are not firing
  // yet (untrusted Codex hooks): the same budgeted import CLI reads do. Another ingest
  // holding the lock is ingesting for us; an unreadable spool still serves what is indexed.
  const ingest = async (ctx: Context): Promise<void> => {
    try {
      backlog = await (o.autoIngest ?? autoIngest)(ctx, {
        budgetMs: o.ingestBudgetMs ?? readBudgetMs(env),
        env,
        onErrors: (errors) => log(`ingest: ${errors.length} error(s), first: ${JSON.stringify(errors[0]).slice(0, 300)}`),
      });
    } catch (e) {
      log(`ingest failed: ${(e as Error).message}`);
    }
  };

  const store = async (): Promise<Context> => {
    const ctx = await open();
    if (now() - lastIngest >= interval) {
      ingesting ??= ingest(ctx).finally(() => {
        lastIngest = now();
        ingesting = undefined;
      });
    }
    // The budget covers the whole ingest, the scan for new files included: past it the call answers
    // from what is indexed and the ingest finishes in this process while the next calls reuse it.
    if (ingesting) {
      const ms = o.ingestBudgetMs ?? readBudgetMs(env);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((r) => {
        timer = setTimeout(() => r("late"), ms + (o.ingestGraceMs ?? 250)); // a little over: an ingest that honors its deadline ends just after it
      });
      const r = await Promise.race([ingesting.then(() => "done" as const), late]).finally(() => clearTimeout(timer));
      if (r === "late") backlog = { pendingFiles: Math.max(1, backlog.pendingFiles), indexing: true };
    }
    refold = await refolding(ctx, env);
    return ctx;
  };

  const ctx: ToolCtx = { env, cwd, now, store };
  const profile = o.tools ?? "all";
  if (profile !== "all" && !Object.hasOwn(TOOL_PROFILES, profile)) throw new Error(`Unknown tool profile: ${String(profile)} (all, ${Object.keys(TOOL_PROFILES).join(", ")})`);
  const served: readonly string[] | undefined = profile === "all" ? undefined : TOOL_PROFILES[profile];
  const all = buildTools();
  // Not in each outputSchema (every tool definition costs context on every turn): the instructions say it once.
  const tools = all.filter((t) => !served || served.includes(t.name)).map((t) => ({
    ...t,
    run: async (args: Record<string, unknown>, c: ToolCtx) => {
      const r = { ...(await t.run(args, c)), ...pendingField(backlog) };
      return refold ? withRefolding(r) : r;
    },
  }));
  const server = new McpServer<ToolCtx>({
    serverInfo: { name: SERVER_NAME, title: "coding.sh", version: version() },
    instructions: () => instructions(env, profile),
    tools,
    unserved: (name) =>
      served && all.some((t) => t.name === name)
        ? `${name} is not served: this server runs coding.sh mcp --tools ${profile}, which serves ${served.join(", ")}. Without --tools it serves every tool.`
        : undefined,
    resources: buildResources(store),
    // Every built-in prompt and skill names a tool a profile leaves out: a profile serves none.
    skills: served ? undefined : buildSkillProvider(log),
    prompts: served ? undefined : buildPrompts(),
    context: () => ctx,
    progressIntervalMs: o.progressIntervalMs, // undefined: the protocol's default
    validate: (args, schema) => schemaViolations(args, schema, 10),
    log,
  });
  return {
    server,
    async close() {
      const p = opened;
      opened = undefined;
      if (!p) return;
      try {
        await (await p).close();
      } catch (e) {
        log(`close: ${(e as Error).message}`);
      }
    },
  };
}

/**
 * Runs the server on stdio until stdin closes or `signal` aborts (Ctrl-C). console.log/info/debug are sent
 * to stderr for the duration so no library output can corrupt the protocol stream.
 */
export async function runStdioServer(o: CodingShMcpOptions & { io?: StdioStreams; signal?: AbortSignal } = {}): Promise<void> {
  const log = o.log ?? ((m: string) => process.stderr.write(`coding.sh mcp: ${m}\n`));
  const restore = { log: console.log, info: console.info, debug: console.debug };
  console.log = console.info = console.debug = (...a: unknown[]) => console.error(...a);
  const mcp = createCodingShMcp({ ...o, log });
  try {
    await serveStdio(mcp.server, o.io ?? { input: process.stdin, output: process.stdout }, log, o.signal);
  } finally {
    await mcp.close();
    Object.assign(console, restore);
  }
}
