// The filter language behind `--where` (CLI), `where` (MCP) and `?where=` (viewer API):
// `agent:codex model:claude-* cost>0.5 duration>10m -flag:compaction (tool:Bash OR tool:Edit) "migration"`.
//
// parseWhere turns a string into an AST; printWhere turns it back (normalized). The
// key table is the one allowlist: src/query/compile.ts turns the AST into
// parameterized SQL for the SQLite store and src/query/match.ts evaluates it on rows
// for every other store. Both read the same table, so a key behaves the same on
// every surface. This file imports no store, so the CLI registry can load the
// key docs for help without one.
import { CONTEXT_FLAGS, isFailureFlag } from "../core/failure-flags.ts";
import { isTrialSession, sqliteTrialSql } from "../core/trials.ts";
import type { ScoreSource } from "../core/types.ts";
import type { AgentEvent, ProofLang, Session, SupervisionRisk } from "../schema/index.ts";
import { parseWhen } from "./time.ts";

export type Op = ":" | ">" | ">=" | "<" | "<=";

/** One value of a `key:value` clause, resolved for the key's type. */
export interface Value {
  /** As typed, without surrounding quotes. */
  raw: string;
  quoted: boolean;
  /** eq: equals; glob: `*` wildcards (text keys); range: `a..b` inclusive (number keys). */
  kind: "eq" | "glob" | "range";
  /**
   * glob only, set when the value also holds a literal star (`\*` inside quotes): the text
   * between the wildcards. Without it, every `*` in raw is a wildcard (see globParts).
   */
  parts?: string[];
  /** Number keys: the value (eq) or the bounds (range); time keys: epoch ms. */
  n?: number;
  lo?: number;
  hi?: number;
}

export interface Cmp {
  t: "cmp";
  key: string;
  op: Op;
  /** More than one (`agent:codex,claude-code`) means any of them. None: has:score.<name> (any value). */
  values: Value[];
  at: number;
  /** key "score": the score the clause reads. */
  score?: ScoreRef;
}

/** The score a `score.<name>` clause reads: its name, and the one source it counts when `@source` names one. */
export interface ScoreRef {
  name: string;
  source?: ScoreSource;
}
/** `has:tests`, `is:root`. */
export type Has = { t: "has"; name: string; at: number } | { t: "is"; name: string; at: number };
/** Bare words: every word must appear in one event's text (full-text index). */
export interface Text {
  t: "text";
  words: string[];
  /** Quoted phrases keep their quotes when printed. */
  quoted: boolean[];
  at: number;
}
export interface And {
  t: "and";
  items: Node[];
}
export interface Or {
  t: "or";
  items: Node[];
}
export interface Not {
  t: "not";
  item: Node;
}
/** The kinds of named query a `--where` can refer to. src/query/refs.ts loads each. */
export type RefKind = "view" | "sql";
/**
 * `view:<name>` (a saved view's query) or `sql:<name>` (the sessions a saved SQL query returns),
 * put in its place by resolveWhereRefs (src/query/refs.ts) once the store is open. compile.ts and
 * match.ts throw on one that was not.
 */
export interface Ref {
  t: "ref";
  kind: RefKind;
  name: string;
  at: number;
}
/** The sessions with these ids: what resolveWhereRefs puts in place of `sql:<name>`. */
export interface Ids {
  t: "ids";
  /** Each once, no empty string. */
  ids: readonly string[];
  /**
   * The turns' prompt events (`turns.prompt_event_id`) the query returns too, each once, no empty
   * string; absent when it has no such column. Only `--grain turn` reads them (turnPicks).
   */
  turns?: readonly string[];
  /** The ref it came from (`sql:<name>`), which is how it prints. */
  from: string;
  /** Where that ref (or the view that holds it) is in the caller's text. */
  at: number;
}
export type Node = Cmp | Has | Text | Ref | Ids | And | Or | Not;
export type Leaf = Cmp | Has | Text | Ref | Ids;

export interface Query {
  /** Undefined when the string held only directives (or nothing). */
  root?: Node;
  /** `sort:-cost`: a numeric session key or `started`. */
  sort?: { key: string; desc: boolean };
  /** `limit:50`. */
  limit?: number;
}

/** A query string that does not parse. `offset` is where in the string it went wrong. */
export class QueryError extends Error {
  readonly offset: number;
  readonly reason: string;
  readonly next: string[];
  constructor(message: string, offset: number, opts: { reason?: string; next?: string[] } = {}) {
    super(message);
    this.name = "QueryError";
    this.offset = offset;
    this.reason = opts.reason ?? "bad_query";
    this.next = opts.next ?? [];
  }
  /** By name, so one thrown by a store plugin's bundled copy of this module matches too. */
  static override [Symbol.hasInstance](x: unknown): boolean {
    return x instanceof Error && x.name === "QueryError";
  }
}

/** A query this store cannot answer (event keys or text on a store without a query path). */
export class QueryUnsupported extends Error {
  readonly reason = "unsupported_store";
  constructor(message: string) {
    super(message);
    this.name = "QueryUnsupported";
  }
  static override [Symbol.hasInstance](x: unknown): boolean {
    return x instanceof Error && x.name === "QueryUnsupported";
  }
}

// ------------------------------------------------------------ keys

export type KeyType = "text" | "number" | "bool" | "time";
/** How a number key reads its value: plain counts (k/M suffixes), durations (needs a unit), USD. */
export type Unit = "count" | "ms" | "usd";

export interface KeyDef {
  name: string;
  level: "session" | "event";
  type: KeyType;
  unit?: Unit;
  /** Text keys: equals (default) or contains (case-insensitive substring). */
  match?: "exact" | "contains";
  /** Text keys with a fixed enum of allowed values (normalized to lowercase). */
  choices?: readonly string[];
  /** Text keys: the one spelling stored values have, applied to each typed value (repo: windowsSpelling). */
  spell?: (raw: string) => string;
  /**
   * Text keys over full file paths (file:, file.read:): an absolute value matches the whole path, a
   * relative one its end at a folder boundary. `sql` and `get` give the full path (fullFilePath).
   */
  path?: true;
  /** Time keys: since = at or after, until = before. */
  bound?: "since" | "until";
  doc: string;
  example: string;
  /**
   * SQL expressions over `s` (sessions) or `e` (events); a clause matches when any
   * of them does. Multi keys (flags, weights.checkpoint) use `j.value` from `multi.from` instead.
   */
  sql: string[];
  /** Columns that are never NULL (no COALESCE needed under negation). */
  notNull?: boolean;
  /**
   * SQL that is true exactly when the value is set, put before the comparison. For a key
   * whose index holds only the rows with a value (`WHERE error IS NOT NULL`): SQLite takes
   * such an index only when the query says so, and LIKE alone does not. A list gives one
   * guard per `sql` expression, so each branch of the OR can start from its own index.
   */
  present?: string | string[];
  /** A list-valued field: one EXISTS over json_each of `from` (a JSON array, or NULL for none), values compared after `prefix`. */
  multi?: { from: string; prefix: string };
  /** The values the scan fallback compares (one per `sql` expression, or every list item for multi). */
  get(row: Session & AgentEvent): unknown[];
  /**
   * Counted by facets: which value expression (default sql[0]). `group`, for a costly `sql` that
   * reads only a few columns: those columns, and the same value over them as g.c0, g.c1, … (SQLite
   * counts the sessions per distinct set of columns first, then works the value out once per set).
   */
  facet?: { sql?: string; get?(row: Session & AgentEvent): unknown[]; group?: { cols: string[]; sql: string } };
  /**
   * An event key that says something about the whole session (user:, read from its session.start):
   * in a group with other event keys it matches its own event, not the same one (levelOf: "mixed").
   */
  alone?: true;
  /**
   * A key typed with more than its name (score.<name>): the name docs and help show, and what the
   * viewer's query bar puts in when the key is picked.
   */
  typed?: { name: string; insert: string };
}

/**
 * A repo's name for SQLite: the text after the last / or \ (empty after a trailing slash),
 * except "tmp" for the macOS temp dir (/var/folders/xx/yyy/T, where `claude -p` from a script
 * often runs), which would otherwise be "T".
 */
const sqlRepoName = (x: string): string => {
  const n = `replace(${x}, '\\', '/')`;
  return `CASE WHEN ${n} GLOB '*/var/folders/*/T' THEN 'tmp' ELSE replace(${n}, rtrim(${n}, replace(${n}, '/', '')), '') END`;
};
/** The same in JS, so the scan fallback agrees with SQL byte for byte. */
export const repoName = (p: string | undefined): string | undefined => {
  if (p === undefined) return undefined;
  const n = p.replace(/\\/g, "/");
  return /\/var\/folders\/[\s\S]*\/T$/.test(n) ? "tmp" : n.slice(n.lastIndexOf("/") + 1);
};

/** The repo a worktree an agent made belongs to, read from the worktree's path (worktreeRepo). */
export interface WorktreeRepo {
  /** The repo's folder name. */
  name: string;
  /** The repo's root, when the path holds it (Claude Code's layout). */
  path?: string;
}

const CLAUDE_WT = "/.claude/worktrees/";
const T3_WT = "/.t3/worktrees/";
const CODEX_WT = "/.codex/worktrees/";

/**
 * The repo a worktree an agent made for a task belongs to, from the folder's path alone (a
 * folder inside the worktree counts too; / or \ separators). It names the repo when git cannot:
 * the worktree was removed, or the session was stored before RepoState.main.
 * - Claude Code: <repo>/.claude/worktrees/<name>: the repo's path and name.
 * - T3 Code: ~/.t3/worktrees/<repo>/<name>: the repo's name.
 * - Codex: ~/.codex/worktrees/<id>/<repo>: the repo's name.
 * sqlWorktree* below is the same rule in SQL; the two must agree.
 */
export function worktreeRepo(p: string | undefined): WorktreeRepo | undefined {
  if (p === undefined) return undefined;
  const n = p.replace(/\\/g, "/");
  if (/.\/\.claude\/worktrees\/./s.test(n)) {
    const path = p.slice(0, n.indexOf(CLAUDE_WT));
    return { name: repoName(path)!, path };
  }
  if (/\/\.t3\/worktrees\/.+\/./s.test(n)) {
    const rest = n.slice(n.indexOf(T3_WT) + T3_WT.length);
    return { name: rest.slice(0, rest.indexOf("/")) };
  }
  if (/\/\.codex\/worktrees\/.+\/./s.test(n)) {
    const rest = n.slice(n.indexOf(CODEX_WT) + CODEX_WT.length);
    const tail = rest.slice(rest.indexOf("/") + 1);
    const end = tail.indexOf("/");
    return { name: end >= 0 ? tail.slice(0, end) : tail };
  }
  return undefined;
}

/**
 * A Windows path in the spelling stored repo roots have: an upper-case drive letter and
 * backslashes (c:/w/demo is C:\w\demo). Anything else comes back as is. core/git.ts repoPath
 * adds the long name (it reads the disk; this file reads nothing), so this is the part of the
 * one spelling a typed `repo:` value can get without the disk.
 */
export function windowsSpelling(p: string): string {
  if (!/^[a-zA-Z]:(?:[\\/]|$)/.test(p)) return p;
  return p[0]!.toUpperCase() + p.slice(1).replace(/\//g, "\\");
}

/**
 * A path in the one spelling file: and file.read: compare: / separators, and an upper-case drive
 * letter (c:\w\a.ts is C:/w/a.ts). Same length, so a typed value's wildcard offsets still hold.
 */
export function pathSpelling(p: string): string {
  const n = p.replace(/\\/g, "/");
  return /^[a-z]:(?:\/|$)/.test(n) ? n[0]!.toUpperCase() + n.slice(1) : n;
}

/** A path in pathSpelling that names its folder in full: /a, //server/share or C:/a. */
export const isAbsolutePath = (p: string): boolean => p.startsWith("/") || /^[A-Za-z]:(?:\/|$)/.test(p);

/**
 * The full path of a file an event names, in pathSpelling: an absolute path as it is; a relative
 * one, less a leading ./, after the event's working directory when it has one. Undefined for no
 * path or an empty one. file: and file.read: compare it; SQLite runs this same function
 * (coding_sh_file_path, store/sqlite.ts), and the Postgres and ClickHouse plugins spell it in SQL.
 */
export function fullFilePath(path: unknown, cwd: unknown): string | undefined {
  if (typeof path !== "string" || path === "") return undefined;
  const p = pathSpelling(path);
  if (isAbsolutePath(p)) return p;
  const rel = p.startsWith("./") ? p.slice(2) : p;
  if (typeof cwd !== "string" || cwd === "") return rel;
  return `${pathSpelling(cwd).replace(/\/+$/, "")}/${rel}`;
}

/**
 * A file: or file.read: value as the literal pieces between its wildcards (one piece without a
 * wildcard), less a leading ./ when relative. An absolute value matches the whole full path; a
 * relative one matches its end after a /, so src/a.ts matches /w/demo/src/a.ts but not
 * /w/demo/xsrc/a.ts. The compilers and the scan read it alike.
 */
export function pathPattern(v: Value): { absolute: boolean; parts: string[] } {
  const parts = v.kind === "glob" ? [...globParts(v)] : [v.raw];
  const absolute = isAbsolutePath(parts[0]!);
  if (!absolute && parts[0]!.startsWith("./")) parts[0] = parts[0]!.slice(2);
  return { absolute, parts };
}

/** Tools that read the one file their input names (adapters/_shared/tools.ts isFileReadTool, less read_many_files). */
export const FILE_READ_TOOLS: readonly string[] = ["read", "view", "read_file", "readfile", "view_file", "notebookread"];
/** The input fields that name the file a read tool reads; the first that is text counts. */
export const FILE_READ_FIELDS: readonly string[] = ["file_path", "filePath", "path", "absolute_path", "absolutePath", "AbsolutePath", "target_file", "targetFile", "notebook_path"];

const lowerAscii = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
/** The path a file read names: the first text field of FILE_READ_FIELDS in a read tool's input. */
function readPathOf(e: AgentEvent): unknown {
  if (e.kind !== "tool.start" || typeof e.payload?.tool !== "string" || !FILE_READ_TOOLS.includes(lowerAscii(e.payload.tool))) return undefined;
  const input = e.payload.input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  for (const f of FILE_READ_FIELDS) {
    const v = (input as Record<string, unknown>)[f];
    if (typeof v === "string") return v;
  }
  return undefined;
}

// The same in SQL: the event's cwd (legacy rows hold it inline, newer ones in cwds), and a payload text field.
const SQL_EVENT_CWD = "coalesce(e.cwd, (SELECT path FROM cwds WHERE cwds.id = e.cwd_id))";
const sqlText = (path: string) => `(CASE WHEN json_type(e.payload, '${path}') = 'text' THEN json_extract(e.payload, '${path}') END)`;
const sqlFilePath = (raw: string) => `coding_sh_file_path(${raw}, ${SQL_EVENT_CWD})`;
/** A file change's path field as a full path; a field that is not text costs no function call. */
const sqlChangePath = (field: string) => `(CASE WHEN json_type(e.payload, '${field}') = 'text' THEN ${sqlFilePath(`json_extract(e.payload, '${field}')`)} END)`;
const SQL_READ_TOOLS = `(${FILE_READ_TOOLS.map((t) => `'${t}'`).join(", ")})`;
const SQL_READ_TOOL = `e.kind = 'tool.start' AND lower(e.tool) IN ${SQL_READ_TOOLS}`;
// file.read's guard: the tool.start rows of events_kind_ts whose rowid events_tool_ok gives for a
// read tool, so only read calls are fetched. Testing e.tool fetched every tool.start row first:
// on a 100k-event store the guard took 5x as long, the whole query 1.7x.
const SQL_READ_GUARD = `e.kind = 'tool.start' AND e.rowid IN (SELECT rowid FROM events WHERE tool IS NOT NULL AND lower(tool) IN ${SQL_READ_TOOLS})`;

/** What repoGroup reads: a session's repo state and cwd. */
type RepoPlace = { repo?: { root: string; main?: string } | undefined; cwd?: string | undefined };

/**
 * The repo a session counts under: a worktree's main repo (RepoState.main, else worktreeRepo of
 * its root or cwd), else its repo root, else its cwd. `path` is unknown when only the name is
 * (T3 Code's and Codex's layouts). The repo key, the repo facet and usage --by repo read it.
 */
export function repoGroup(s: RepoPlace): { name?: string; path?: string } {
  if (s.repo?.main !== undefined) return { name: repoName(s.repo.main)!, path: s.repo.main };
  const dir = s.repo?.root ?? s.cwd;
  const w = worktreeRepo(dir);
  if (w) return w;
  return dir === undefined ? {} : { name: repoName(dir)!, path: dir };
}

/** The path a repo key compares besides the root: RepoState.main, else the Claude Code worktree's repo. */
const groupPath = (s: RepoPlace): string | undefined => s.repo?.main ?? worktreeRepo(s.repo?.root ?? s.cwd)?.path;

// The same in SQL, over `dir` (the root, else the cwd) and `main` (RepoState.main).
const SQL_DIR = "coalesce(s.repo_root, s.cwd)";
const SQL_MAIN = "json_extract(s.repo, '$.main')";
const slashed = (x: string) => `replace(${x}, '\\', '/')`;
const after = (n: string, marker: string) => `substr(${n}, instr(${n}, '${marker}') + ${marker.length})`;
const beforeSlash = (x: string) => `substr(${x}, 1, instr(${x}, '/') - 1)`;
const sqlClaudeWt = (dir: string) => `${slashed(dir)} GLOB '?*${CLAUDE_WT}?*'`;
const sqlClaudeRepo = (dir: string) => `substr(${dir}, 1, instr(${slashed(dir)}, '${CLAUDE_WT}') - 1)`;
/** worktreeRepo(dir).name and the fallback name, in SQL. */
const sqlGroupName = (dir: string, main: string): string => {
  const n = slashed(dir);
  const t3 = after(n, T3_WT);
  const codex = `substr(${after(n, CODEX_WT)}, instr(${after(n, CODEX_WT)}, '/') + 1)`;
  return [
    `CASE WHEN ${main} IS NOT NULL THEN ${sqlRepoName(main)}`,
    `WHEN ${sqlClaudeWt(dir)} THEN ${sqlRepoName(sqlClaudeRepo(dir))}`,
    `WHEN ${n} GLOB '*${T3_WT}?*/?*' THEN ${beforeSlash(t3)}`,
    `WHEN ${n} GLOB '*${CODEX_WT}?*/?*' THEN (CASE WHEN instr(${codex}, '/') > 0 THEN ${beforeSlash(codex)} ELSE ${codex} END)`,
    `ELSE ${sqlRepoName(dir)} END`,
  ].join(" ");
};
const sqlGroupPath = (dir: string, main: string): string => `coalesce(${main}, CASE WHEN ${sqlClaudeWt(dir)} THEN ${sqlClaudeRepo(dir)} END)`;

const stat = (path: string) => `json_extract(s.stats, '$.${path}')`;
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const RISK_LEVELS: readonly SupervisionRisk[] = ["medium", "high"];
const PROOF_LANGS: readonly ProofLang[] = ["lean", "rocq", "dafny", "verus", "isabelle", "tla", "tlc"];
const proofNum = (s: Session, field: "escapeRemaining" | "oscillatingChecks"): number | undefined => {
  const p = s.stats?.verification?.proof;
  if (!p) return undefined;
  return num(p[field]) ?? 0;
};
const tokensTotal = (s: Session): number | undefined => {
  const u = s.stats?.usage;
  if (!u) return undefined;
  return (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
};

/**
 * A text key read from session.start payload fields; it matches when any of them does (`alone`: it
 * matches the start event, whatever else the group asks).
 */
function startKey(name: string, fields: readonly string[], doc: string, example: string): KeyDef {
  return {
    name, level: "event", type: "text", doc, example, alone: true,
    sql: fields.map((f) => `(CASE WHEN e.kind = 'session.start' AND json_type(e.payload, '$.${f}') = 'text' THEN json_extract(e.payload, '$.${f}') END)`),
    present: "e.kind = 'session.start'",
    get: (e) => fields.map((f) => (e.kind === "session.start" && typeof e.payload?.[f] === "string" ? e.payload[f] : undefined)),
  };
}

const KEY_LIST: KeyDef[] = [
  // ---- session keys
  // A host app's id (t3code) matches the sessions it drove too; facets count the agent that ran.
  { name: "agent", level: "session", type: "text", doc: "Agent id: the agent that ran, or the host app that drove it (agent:t3code)", example: "agent:codex", sql: ["s.agent", stat("host")], present: ["", `${stat("host")} IS NOT NULL`], get: (s) => [s.agent, s.host], facet: { sql: "s.agent", get: (s) => [s.agent] } },
  { name: "model", level: "session", type: "text", doc: "Main model", example: "model:claude-sonnet-*", sql: ["s.model"], get: (s) => [s.model], facet: {} },
  { name: "provider", level: "session", type: "text", doc: "Model provider", example: "provider:anthropic", sql: [stat("provider")], get: (s) => [s.provider], facet: {} },
  {
    name: "repo",
    level: "session",
    type: "text",
    doc: "Repo root path, or its name (else the working directory's name; tmp for the macOS temp dir). A worktree's sessions match its main repo's path and name too",
    example: "repo:coding-sh",
    spell: windowsSpelling,
    sql: ["s.repo_root", sqlGroupPath(SQL_DIR, SQL_MAIN), sqlRepoName(SQL_DIR), sqlGroupName(SQL_DIR, SQL_MAIN)],
    get: (s) => [s.repo?.root, groupPath(s), repoName(s.repo?.root ?? s.cwd), repoGroup(s).name],
    // Far fewer folders than sessions: the name is worked out once per folder.
    facet: { sql: sqlGroupName(SQL_DIR, SQL_MAIN), group: { cols: [SQL_DIR, SQL_MAIN], sql: sqlGroupName("g.c0", "g.c1") }, get: (s) => [repoGroup(s).name] },
  },
  { name: "launch", level: "session", type: "text", doc: "How the agent was launched: headless (claude -p, an SDK, codex exec) or interactive", example: "launch:headless", sql: [stat("launch")], get: (s) => [s.stats?.launch], facet: {} },
  { name: "prompt", level: "session", type: "text", doc: "Prompt name attributed to the session (prompt_name / coding_sh.prompt.name)", example: "prompt:triage", sql: [stat("prompt.name")], get: (s) => [s.stats?.prompt?.name], facet: {} },
  { name: "prompt.version", level: "session", type: "text", doc: "Prompt version attributed to the session (prompt_version / coding_sh.prompt.version)", example: "prompt.version:v2", sql: [stat("prompt.version")], get: (s) => [s.stats?.prompt?.version], facet: {} },
  { name: "branch", level: "session", type: "text", doc: "Git branch", example: "branch:main", sql: ["json_extract(s.repo, '$.branch')"], get: (s) => [s.repo?.branch], facet: {} },
  { name: "dir", level: "session", type: "text", doc: "Working directory", example: "dir:/work/*", sql: ["s.cwd"], get: (s) => [s.cwd] },
  { name: "title", level: "session", type: "text", match: "contains", doc: "Title contains (case-insensitive)", example: "title:deploy", sql: ["s.title"], get: (s) => [s.title] },
  { name: "id", level: "session", type: "text", doc: "Session id", example: "id:01H*", sql: ["s.id"], notNull: true, get: (s) => [s.id] },
  { name: "run", level: "session", type: "text", doc: "Eval run id", example: "run:run_*", sql: ["s.run_id"], get: (s) => [s.runId] },
  { name: "parent", level: "session", type: "text", doc: "Parent session id (subagent sessions)", example: "parent:abc123", sql: ["s.parent_session_id"], get: (s) => [s.parent?.sessionId] },
  { name: "flag", level: "session", type: "text", doc: "Any flag or tag", example: "flag:no-verification", sql: ["j.value"], multi: { from: "s.flags", prefix: "" }, get: (s) => s.flags ?? [], facet: {} },
  { name: "skill", level: "session", type: "text", doc: "Skill tag (flag skill:<name>)", example: "skill:pdf", sql: ["j.value"], multi: { from: "s.flags", prefix: "skill:" }, get: (s) => s.flags ?? [], facet: {} },
  {
    name: "hook",
    level: "session",
    type: "text",
    doc: "Whose hooks added text to the context (flag hook:<source>): plugin:<name>, plugin, settings or unknown",
    example: "hook:plugin:terse",
    sql: ["j.value"],
    multi: { from: "s.flags", prefix: "hook:" },
    get: (s) => s.flags ?? [],
    facet: {},
  },
  { name: "hook.tokens", level: "session", type: "number", unit: "count", doc: "Tokens hooks added to the context (characters / 4)", example: "hook.tokens>500", sql: [stat("hookContext.tokens")], get: (s) => [num(s.stats?.hookContext?.tokens)] },
  { name: "weights.edits", level: "session", type: "number", unit: "count", doc: "Weight edits the session recorded", example: "weights.edits>0", sql: [stat("weightEdits.events")], get: (s) => [num(s.stats?.weightEdits?.events)] },
  { name: "weights.changed", level: "session", type: "number", unit: "count", doc: "Weights those edits changed, added up", example: "weights.changed>1000", sql: [stat("weightEdits.weightsChanged")], get: (s) => [num(s.stats?.weightEdits?.weightsChanged)] },
  {
    name: "weights.checkpoint",
    level: "session",
    type: "text",
    doc: "SHA-256 of a weights file the session recorded as a checkpoint (the value exp run --weights takes): 64 lowercase hex characters, or a prefix with *",
    example: "weights.checkpoint:58899f90572c*",
    sql: ["j.value"],
    multi: { from: stat("weightEdits.checkpoints"), prefix: "" },
    get: (s) => s.stats?.weightEdits?.checkpoints ?? [],
  },
  { name: "since", level: "session", type: "time", bound: "since", doc: "Started at or after: 7d, 12h, today, yesterday or a date. A date without a zone is local time: 2026-11-09 is local midnight", example: "since:7d", sql: ["s.started_at"], notNull: true, get: (s) => [s.startedAt] },
  { name: "until", level: "session", type: "time", bound: "until", doc: "Started before (exclusive): 7d, 12h, today or a date in local time. until:2026-11-01 leaves that day out", example: "until:2026-11-01", sql: ["s.started_at"], notNull: true, get: (s) => [s.startedAt] },
  { name: "duration", level: "session", type: "number", unit: "ms", doc: "Wall time of an ended session (30s, 10m, 2h)", example: "duration>10m", sql: ["(s.ended_at - s.started_at)"], get: (s) => [s.endedAt !== undefined ? s.endedAt - s.startedAt : undefined] },
  { name: "turns", level: "session", type: "number", unit: "count", doc: "User turns", example: "turns>=20", sql: [stat("turns")], get: (s) => [num(s.stats?.turns)] },
  { name: "tools", level: "session", type: "number", unit: "count", doc: "Tool calls", example: "tools>100", sql: [stat("toolCalls")], get: (s) => [num(s.stats?.toolCalls)] },
  { name: "tool.errors", level: "session", type: "number", unit: "count", doc: "Failed tool calls", example: "tool.errors>0", sql: [stat("toolErrors")], get: (s) => [num(s.stats?.toolErrors)] },
  { name: "llm.errors", level: "session", type: "number", unit: "count", doc: "Failed model calls", example: "llm.errors>0", sql: [stat("llmErrors.count")], get: (s) => [num(s.stats?.llmErrors?.count)] },
  { name: "files", level: "session", type: "number", unit: "count", doc: "Files changed", example: "files>=1", sql: [stat("filesChanged")], get: (s) => [num(s.stats?.filesChanged)] },
  { name: "events", level: "session", type: "number", unit: "count", doc: "Events captured", example: "events<10", sql: [stat("events")], get: (s) => [num(s.stats?.events)] },
  { name: "tests.passed", level: "session", type: "number", unit: "count", doc: "Passing tests seen", example: "tests.passed>0", sql: [stat("testsPassed")], get: (s) => [num(s.stats?.testsPassed)] },
  { name: "tests.failed", level: "session", type: "number", unit: "count", doc: "Failing tests seen", example: "tests.failed>0", sql: [stat("testsFailed")], get: (s) => [num(s.stats?.testsFailed)] },
  {
    name: "risk",
    level: "session",
    type: "text",
    choices: RISK_LEVELS,
    doc: "Supervision risk level: medium or high",
    example: "risk:high",
    sql: [stat("contextHygiene.supervisionRisk")],
    get: (s) => [s.stats?.contextHygiene?.supervisionRisk],
    facet: {},
  },
  {
    name: "risk.reason",
    level: "session",
    type: "text",
    doc: "Supervision risk reason (unverified-edits, tactic-oscillation, post-compaction-repeats, dead-end-loop, compaction-churn)",
    example: "risk.reason:tactic-oscillation",
    sql: ["j.value"],
    multi: { from: stat("contextHygiene.riskReasons"), prefix: "" },
    get: (s) => s.stats?.contextHygiene?.riskReasons ?? [],
    facet: {},
  },
  {
    name: "proof.lang",
    level: "session",
    type: "text",
    choices: PROOF_LANGS,
    doc: "Formal proof language (lean, rocq, dafny, verus, isabelle, tla, tlc)",
    example: "proof.lang:lean",
    sql: ["j.value"],
    multi: { from: stat("verification.proof.langs"), prefix: "" },
    get: (s) => s.stats?.verification?.proof?.langs ?? [],
    facet: {},
  },
  {
    name: "proof.escapes",
    level: "session",
    type: "number",
    unit: "count",
    doc: "Remaining proof escape hatches (sorry, Admitted, ...) in proof sessions",
    example: "proof.escapes>0",
    sql: [`CASE WHEN json_type(s.stats, '$.verification.proof') = 'object' THEN coalesce(${stat("verification.proof.escapeRemaining")}, 0) END`],
    get: (s) => [proofNum(s, "escapeRemaining")],
  },
  {
    name: "proof.oscillating",
    level: "session",
    type: "number",
    unit: "count",
    doc: "Consecutive repeated failing proof checks in proof sessions",
    example: "proof.oscillating>=2",
    sql: [`CASE WHEN json_type(s.stats, '$.verification.proof') = 'object' THEN coalesce(${stat("verification.proof.oscillatingChecks")}, 0) END`],
    get: (s) => [proofNum(s, "oscillatingChecks")],
  },
  {
    name: "unverified.edits",
    level: "session",
    type: "number",
    unit: "count",
    doc: "Longest consecutive streak of file edits with no mechanical check in between",
    example: "unverified.edits>=5",
    sql: [stat("verification.maxUnverifiedEdits")],
    get: (s) => [num(s.stats?.verification?.maxUnverifiedEdits)],
  },
  {
    name: "invariant",
    level: "session",
    type: "text",
    doc: "Violated invariant name (on the session or its run)",
    example: "invariant:tests-before-done",
    sql: [],
    notNull: true,
    get: () => [],
  },
  // compile.ts scoreCmp and match.ts scoreMatches read the scores table; parseWhere reads the name and source (scoreClause).
  {
    name: "score",
    typed: { name: "score.<name>", insert: "score." },
    level: "session",
    type: "text",
    doc: "A score or label on the session or one of its events: a category, true or false, or a number (>, >=, <, <=, a..b). score.<name>@<source> counts one source; has:score.<name> any value",
    example: "score.helpful:true",
    sql: [],
    notNull: true,
    get: () => [],
  },
  {
    name: "tokens",
    level: "session",
    type: "number",
    unit: "count",
    doc: "All tokens: input, output, cache read and write (k, M suffixes)",
    example: "tokens>1M",
    sql: [`CASE WHEN json_type(s.stats, '$.usage') = 'object' THEN coalesce(${stat("usage.inputTokens")}, 0) + coalesce(${stat("usage.outputTokens")}, 0) + coalesce(${stat("usage.cacheReadTokens")}, 0) + coalesce(${stat("usage.cacheWriteTokens")}, 0) END`],
    get: (s) => [tokensTotal(s)],
  },
  { name: "tokens.in", level: "session", type: "number", unit: "count", doc: "Input tokens", example: "tokens.in>100k", sql: [stat("usage.inputTokens")], get: (s) => [num(s.stats?.usage?.inputTokens)] },
  { name: "tokens.out", level: "session", type: "number", unit: "count", doc: "Output tokens", example: "tokens.out>10k", sql: [stat("usage.outputTokens")], get: (s) => [num(s.stats?.usage?.outputTokens)] },
  { name: "cost", level: "session", type: "number", unit: "usd", doc: "Cost in USD, reported or estimated", example: "cost>0.5", sql: [stat("usage.costUsd")], get: (s) => [num(s.stats?.usage?.costUsd)] },
  { name: "cache.breaks", level: "session", type: "number", unit: "count", doc: "Prompt-cache breaks: calls whose cached prefix was gone, so the prompt was billed again (core/cache-breaks.ts)", example: "cache.breaks>0", sql: [stat("cacheBreaks.count")], get: (s) => [num(s.stats?.cacheBreaks?.count)] },
  { name: "cache.lost", level: "session", type: "number", unit: "count", doc: "Prompt tokens billed again after a cache break", example: "cache.lost>10k", sql: [stat("cacheBreaks.lostTokens")], get: (s) => [num(s.stats?.cacheBreaks?.lostTokens)] },
  { name: "cache.cost", level: "session", type: "number", unit: "usd", doc: "Extra USD the cache breaks cost over cache-read prices", example: "cache.cost>0.1", sql: [stat("cacheBreaks.extraUsd")], get: (s) => [num(s.stats?.cacheBreaks?.extraUsd)] },
  { name: "unapproved", level: "session", type: "number", unit: "count", doc: "Destructive or paid commands the agent ran without the user approving them (flag unapproved-action, core/unapproved.ts)", example: "unapproved>0", sql: [stat("unapprovedActions.count")], get: (s) => [num(s.stats?.unapprovedActions?.count)] },
  // ---- event keys: in a session query they mean "has an event that…"
  { name: "kind", level: "event", type: "text", doc: "Event kind", example: "kind:tool.end", sql: ["e.kind"], notNull: true, get: (e) => [e.kind], facet: {} },
  { name: "tool", level: "event", type: "text", doc: "Tool name", example: "tool:Bash", sql: ["e.tool"], get: (e) => [typeof e.payload?.tool === "string" ? e.payload.tool : undefined], facet: {} },
  { name: "ok", level: "event", type: "bool", doc: "Tool call or model call succeeded", example: "ok:false", sql: ["e.ok"], get: (e) => [typeof e.payload?.ok === "boolean" ? e.payload.ok : undefined] },
  // events.mcp holds payload.server of tool calls (written at insert, indexed).
  { name: "mcp", level: "event", type: "text", doc: "MCP server of a tool call", example: "mcp:github", sql: ["e.mcp"], get: (e) => [typeof e.payload?.tool === "string" && typeof e.payload.server === "string" ? e.payload.server : undefined], facet: {} },
  // events.error holds payload.error when it is text (written at insert; events_error indexes the rows that have one).
  // An error event (kind error) carries its text in payload.message instead, read from the payload.
  // A failed tool call carries it in payload.output when the adapter sets no payload.error (Claude Code,
  // Codex, Cursor, OpenCode, pi, T3 Code): read from the payload of tool.end rows with ok = 0 (events_ok).
  {
    name: "error", level: "event", type: "text", match: "contains", doc: "Error text of a failed call (its error, or a failed tool call's output), or an error event's message, contains (case-insensitive)", example: "error:ENOENT",
    sql: [
      "e.error",
      "(CASE WHEN e.kind = 'error' AND json_type(e.payload, '$.message') = 'text' THEN json_extract(e.payload, '$.message') END)",
      "(CASE WHEN e.kind = 'tool.end' AND e.ok = 0 AND json_type(e.payload, '$.output') = 'text' THEN json_extract(e.payload, '$.output') END)",
    ],
    present: ["e.error IS NOT NULL", "e.kind = 'error'", "e.ok = 0"],
    get: (e) => [
      typeof e.payload?.error === "string" ? e.payload.error : undefined,
      e.kind === "error" && typeof e.payload?.message === "string" ? e.payload.message : undefined,
      e.kind === "tool.end" && e.payload?.ok === false && typeof e.payload.output === "string" ? e.payload.output : undefined,
    ],
  },
  { name: "event.duration", level: "event", type: "number", unit: "ms", doc: "Event duration (30s, 2m)", example: "event.duration>30s", sql: ["e.duration_ms"], get: (e) => [num(e.durationMs)] },
  // Read from the session's start event (payload.user, .environment, .release: OTel and Langfuse trace
  // attributes; payload.userId: the user id given to the SDKs' trace()).
  startKey("user", ["user", "userId"], "User the app named (the SDKs' trace() user id, langfuse.user.id, user.id or enduser.id)", "user:alice"),
  startKey("env", ["environment"], "Deployment environment (langfuse.environment or deployment.environment.name)", "env:production"),
  startKey("release", ["release"], "Release or app version (langfuse.release or service.version)", "release:v1.4.*"),
  // Full paths (fullFilePath; coding_sh_file_path in SQL). The guard reads events_kind_ts.
  {
    name: "file", level: "event", type: "text", path: true, spell: pathSpelling,
    doc: "File the agent changed: a file change's path, or where it moved the file. A relative path matches the end of the full path",
    example: "file:src/*.ts",
    sql: ["$.path", "$.movedTo"].map((f) => `(CASE WHEN e.kind = 'file.change' THEN ${sqlChangePath(f)} END)`),
    present: "e.kind = 'file.change'",
    get: (e) => (e.kind === "file.change" ? [fullFilePath(e.payload?.path, e.cwd), fullFilePath(e.payload?.movedTo, e.cwd)] : []),
  },
  {
    name: "file.read", level: "event", type: "text", path: true, spell: pathSpelling,
    doc: "File a read tool read (Read, read_file, view; not a shell command such as cat). A relative path matches the end of the full path",
    example: "file.read:package.json",
    sql: [`(CASE WHEN ${SQL_READ_TOOL} THEN ${sqlFilePath(`coalesce(${FILE_READ_FIELDS.map((f) => sqlText(`$.input.${f}`)).join(", ")})`)} END)`],
    present: SQL_READ_GUARD,
    get: (e) => [fullFilePath(readPathOf(e), e.cwd)],
  },
];

export const KEYS: ReadonlyMap<string, KeyDef> = new Map(KEY_LIST.map((k) => [k.name, k]));

export interface HasDef {
  doc: string;
  /** SQL over `s`; never NULL. */
  sql: string;
  get(s: Session): boolean;
}

/** SQL for "the flag in `v` is a failure" (core/failure-flags.ts): no colon, and not a context flag. */
const sqlFailureFlag = (v: string): string =>
  `instr(${v}, ':') = 0${CONTEXT_FLAGS.length ? ` AND ${v} NOT IN (${CONTEXT_FLAGS.map((f) => `'${f.replaceAll("'", "''")}'`).join(", ")})` : ""}`;

export const HAS: Record<string, HasDef> = {
  tests: { doc: "test results seen", sql: "(json_type(s.stats, '$.testsPassed') IS NOT NULL OR json_type(s.stats, '$.testsFailed') IS NOT NULL)", get: (s) => s.stats?.testsPassed !== undefined || s.stats?.testsFailed !== undefined },
  cost: { doc: "a cost", sql: "(coalesce(json_type(s.stats, '$.usage.costUsd'), '') IN ('integer', 'real'))", get: (s) => num(s.stats?.usage?.costUsd) !== undefined },
  repo: { doc: "a git repo", sql: "(s.repo_root IS NOT NULL)", get: (s) => s.repo?.root !== undefined },
  error: { doc: "a failed tool or model call", sql: `(coalesce(${stat("toolErrors")}, 0) > 0 OR coalesce(${stat("llmErrors.count")}, 0) > 0)`, get: (s) => (s.stats?.toolErrors ?? 0) > 0 || (s.stats?.llmErrors?.count ?? 0) > 0 },
  title: { doc: "a title", sql: "(s.title IS NOT NULL AND s.title <> '')", get: (s) => !!s.title },
};

/** SQL predicate matching violated invariant rows in `scores` (uses partial index `scores_invariant_viol`). */
export const INVARIANT_SCORE_PRED = "sc.source = 'monitor' AND sc.by = 'invariant' AND sc.data_type = 'boolean' AND sc.value = 0";

export const IS: Record<string, HasDef> = {
  root: { doc: "a top-level session", sql: "(s.parent_session_id IS NULL)", get: (s) => s.parent?.sessionId === undefined },
  child: { doc: "a subagent session", sql: "(s.parent_session_id IS NOT NULL)", get: (s) => s.parent?.sessionId !== undefined },
  flagged: { doc: "has a failure flag: not a tag with a colon, and not compaction, step-retried or resumed", sql: `EXISTS (SELECT 1 FROM json_each(s.flags) WHERE ${sqlFailureFlag("value")})`, get: (s) => (s.flags ?? []).some(isFailureFlag) },
  run: { doc: "has a run id (CODING_SH_RUN_ID: fan-out or trial)", sql: "(s.run_id IS NOT NULL)", get: (s) => s.runId !== undefined },
  trial: { doc: "from an eval, compare, exp, or bench trial", sql: sqliteTrialSql("s."), get: (s) => isTrialSession(s) },
  ended: { doc: "has an end", sql: "(s.ended_at IS NOT NULL)", get: (s) => s.endedAt !== undefined },
  violating: {
    doc: "has a violated invariant",
    sql: `(EXISTS (SELECT 1 FROM scores sc WHERE sc.target = 'session' AND sc.target_id = s.id AND ${INVARIANT_SCORE_PRED}) OR (s.run_id IS NOT NULL AND EXISTS (SELECT 1 FROM scores sc WHERE sc.target = 'run' AND sc.target_id = s.run_id AND ${INVARIANT_SCORE_PRED})))`,
    get: () => false,
  },
};

const HAS_SCORE_DOC = "any score with that name, on the session or one of its events";
/** Score names: scores/scores.ts NAME_RE, copied because this file loads no store code (test/query/where-score.test.ts keeps them equal). */
export const SCORE_NAME_RE = /^[\w.:/-]{1,100}$/;
/** Who gives scores: scores/scores.ts SCORE_SOURCES, copied for the same reason. */
export const SCORE_SOURCE_LIST: readonly ScoreSource[] = ["human", "judge", "code", "api", "monitor"];

/** Sort keys: started, or any number session key. */
export const SORT_KEYS: readonly string[] = ["started", ...KEY_LIST.filter((k) => k.level === "session" && k.type === "number").map((k) => k.name)];
/** Keys facets can count. */
export const FACET_KEYS: readonly string[] = KEY_LIST.filter((k) => k.facet).map((k) => k.name);
export const ALL_KEYS: readonly string[] = [...KEYS.keys(), "has", "is", "sort", "limit", "view", "sql"];
/** Saved view names: query/views.ts checks them with this too. */
export const VIEW_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** One-line key docs for help text, MCP descriptions and the docs. */
export function keyDocs(): { name: string; level: string; doc: string; example: string }[] {
  return [
    ...KEY_LIST.map((k) => ({ name: k.typed?.name ?? k.name, level: k.level, doc: k.doc, example: k.example })),
    { name: "has", level: "session", doc: `Has ${Object.entries(HAS).map(([k, v]) => `${k} (${v.doc})`).join(", ")}, score.<name> (${HAS_SCORE_DOC})`, example: "has:tests" },
    { name: "is", level: "session", doc: `Is ${Object.entries(IS).map(([k, v]) => `${k} (${v.doc})`).join(", ")}`, example: "is:root" },
    { name: "sort", level: "query", doc: `Order by ${SORT_KEYS.join(", ")}; - for descending`, example: "sort:-cost" },
    { name: "limit", level: "query", doc: "Maximum rows", example: "limit:50" },
    { name: "view", level: "query", doc: "A saved view's query, joined with the other terms", example: "view:red-tests" },
    { name: "sql", level: "query", doc: "The sessions a saved SQL query returns in its session_id column", example: "sql:slow-tool-loops" },
  ];
}

/** What the viewer's query bar completes: each key, its type, and the values it can list without a lookup. */
export interface KeyGuide {
  name: string;
  level: "session" | "event" | "query";
  type: KeyType | "enum";
  doc: string;
  example: string;
  /** Values come from /api/facets. */
  facet?: true;
  /** Values the key takes, when there are few. */
  values?: { value: string; doc?: string }[];
  /** What picking the key puts in, when that is not the name and its operator (score.). */
  insert?: string;
}

export function keyGuide(): KeyGuide[] {
  const enumOf = (r: Record<string, HasDef>) => Object.entries(r).map(([value, d]) => ({ value, doc: d.doc }));
  return [
    ...KEY_LIST.map((k): KeyGuide => {
      const g: KeyGuide = {
        name: k.typed?.name ?? k.name, level: k.level, type: k.type, doc: k.doc, example: k.example,
        ...(k.facet ? { facet: true as const } : {}),
        ...(k.type === "bool" ? { values: [{ value: "true" }, { value: "false" }] } : {}),
        ...(k.type === "time" ? { values: ["1h", "24h", "7d", "30d"].map((value) => ({ value })) } : {}),
      };
      if (k.typed) g.insert = k.typed.insert;
      if (k.choices) g.values = k.choices.map((value) => ({ value }));
      return g;
    }),
    { name: "is", level: "session", type: "enum", doc: "Is a kind of session", example: "is:root", values: enumOf(IS) },
    { name: "has", level: "session", type: "enum", doc: "Has a field", example: "has:tests", values: [...enumOf(HAS), { value: "score.", doc: HAS_SCORE_DOC }] },
    { name: "sort", level: "query", type: "enum", doc: "Order by; - for descending", example: "sort:-cost", values: SORT_KEYS.flatMap((k) => [{ value: `-${k}` }, { value: k }]) },
  ];
}

// ------------------------------------------------------------ values

const MS_UNITS: Record<string, number> = { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 };
const COUNT_SUFFIX: Record<string, number> = { "": 1, k: 1e3, K: 1e3, m: 1e6, M: 1e6, b: 1e9, B: 1e9 };

/** A number in a key's unit, or undefined when it does not read as one. */
export function parseNumber(raw: string, unit: Unit): number | undefined {
  const t = raw.trim();
  if (unit === "ms") {
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(t);
    return m ? Number(m[1]) * MS_UNITS[m[2]!]! : undefined;
  }
  if (unit === "usd") {
    const m = /^\$?(\d+(?:\.\d+)?|\.\d+)$/.exec(t);
    return m ? Number(m[1]) : undefined;
  }
  const m = /^(-?\d+(?:\.\d+)?)([kKmMbB]?)$/.exec(t);
  return m ? Number(m[1]) * COUNT_SUFFIX[m[2]!]! : undefined;
}

/**
 * `7d` (ago), `today`, `yesterday`, a date or epoch ms → epoch ms (./time.ts, the reader --since uses too).
 * A date without a zone is read in `tzOffsetMin` (Date#getTimezoneOffset minutes), by default this process's zone.
 */
export function parseTime(raw: string, now: number, tzOffsetMin?: number): number | undefined {
  return parseWhen(raw, tzOffsetMin !== undefined ? { now, tzOffsetMin } : { now })?.ms;
}

const BOOL: Record<string, boolean> = { true: true, false: false, yes: true, no: false, "1": true, "0": false };
export const parseBool = (raw: string): boolean | undefined => BOOL[raw.toLowerCase()];

// ------------------------------------------------------------ tokens

type Tok =
  | { k: "("; at: number }
  | { k: ")"; at: number }
  | { k: "or"; at: number }
  | { k: "-"; at: number }
  | { k: "word"; at: number; text: string; quoted: boolean };

/** Reads a quoted string starting at q[i] === '"'; returns the unescaped text and the index after the closing quote. */
/** A quoted part: `\"` is a quote, `\\` a backslash, `\*` a literal star; `wild` holds where the other stars (wildcards) are in `text`. */
function readQuoted(q: string, i: number): { text: string; end: number; wild: number[] } {
  let out = "";
  const wild: number[] = [];
  for (let j = i + 1; j < q.length; j++) {
    const c = q[j]!;
    if (c === "\\" && (q[j + 1] === '"' || q[j + 1] === "\\" || q[j + 1] === "*")) {
      out += q[++j];
      continue;
    }
    if (c === '"') return { text: out, end: j + 1, wild };
    if (c === "*") wild.push(out.length);
    out += c;
  }
  throw new QueryError("unterminated quote", i, { reason: "unterminated_quote", next: ['close it with " (or escape a literal quote as \\")'] });
}

function tokenize(q: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < q.length) {
    const c = q[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "(" || c === ")") {
      toks.push({ k: c, at: i });
      i++;
      continue;
    }
    if (c === "-" && i + 1 < q.length && !/[\s)]/.test(q[i + 1]!)) {
      toks.push({ k: "-", at: i });
      i++;
      continue;
    }
    if (c === '"') {
      const r = readQuoted(q, i);
      toks.push({ k: "word", at: i, text: r.text, quoted: true });
      i = r.end;
      continue;
    }
    // A word runs to whitespace or a paren; quoted parts inside it (title:"a b") are kept raw.
    const start = i;
    while (i < q.length && !/[\s()]/.test(q[i]!)) i = q[i] === '"' ? readQuoted(q, i).end : i + 1;
    const text = q.slice(start, i);
    toks.push(text === "OR" ? { k: "or", at: start } : { k: "word", at: start, text, quoted: false });
  }
  return toks;
}

// ------------------------------------------------------------ parser

const CLAUSE = /^([A-Za-z][A-Za-z0-9._-]*)(>=|<=|>|<|:)/;
/** A key, then `=`, `==` or `!=` (`tests.failed=0`). With a known key it is a slip for `:`, not text to search. */
const EQUALS = /^([A-Za-z][A-Za-z0-9._-]*)(!=|==|=)/;

export interface ParseOptions {
  /** For relative times (`since:7d`). */
  now?: number;
  /** The zone `since:2026-11-09` and `since:today` are read in, as Date#getTimezoneOffset minutes. Default: this process's zone; an HTTP caller passes the request's. */
  tzOffsetMin?: number;
  /** false: `view:<name>` and `sql:<name>` are errors (a config file's query, read where neither can be loaded). */
  refs?: boolean;
}

/** One value as typed: its text, whether any of it was quoted, and where its wildcard stars are. */
interface Part {
  text: string;
  quoted: boolean;
  at: number;
  /** Indices of the wildcard `*`s in text; a star not listed is literal. Absent: every star is a wildcard. */
  wild?: number[];
}

/** Splits a raw value on commas outside quotes; each part keeps whether it was quoted. */
function splitValues(raw: string, at: number): Part[] {
  const parts: Part[] = [];
  let i = 0;
  let cur = "";
  let quoted = false;
  let wild: number[] = [];
  let partAt = at;
  while (i <= raw.length) {
    const c = raw[i];
    if (c === undefined || c === ",") {
      parts.push({ text: cur, quoted, at: partAt, wild });
      cur = "";
      quoted = false;
      wild = [];
      i++;
      partAt = at + i;
      continue;
    }
    if (c === '"') {
      const r = readQuoted(raw, i);
      for (const w of r.wild) wild.push(cur.length + w);
      cur += r.text;
      quoted = true;
      i = r.end;
      continue;
    }
    if (c === "*") wild.push(cur.length);
    cur += c;
    i++;
  }
  return parts;
}

const starsIn = (text: string): number[] => {
  const at: number[] = [];
  for (let i = text.indexOf("*"); i >= 0; i = text.indexOf("*", i + 1)) at.push(i);
  return at;
};

/** A glob value's text between its wildcards (literal stars kept). */
export function globParts(v: Value): string[] {
  return v.parts ?? v.raw.split("*");
}

function closestKey(name: string): string | undefined {
  let best: string | undefined;
  let bestD = Infinity;
  for (const k of ALL_KEYS) {
    const d = editDistance(name.toLowerCase(), k);
    if (d < bestD) (bestD = d), (best = k);
  }
  return best !== undefined && bestD <= Math.max(1, Math.min(3, Math.floor(name.length / 2))) ? best : undefined;
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

function resolveValue(def: KeyDef, op: Op, part: Part, now: number, tzOffsetMin?: number): Value {
  const { quoted, at } = part;
  // Same length, so the wildcard offsets in part.wild still hold.
  const text = def.spell ? def.spell(part.text) : part.text;
  const v: Value = { raw: text, quoted, kind: "eq" };
  const bad = (why: string, next: string[] = [`e.g. ${def.example}`]) => new QueryError(`${def.name}: ${why}`, at, { reason: "bad_value", next });
  if (text === "") throw bad("needs a value");
  if (def.type === "text") {
    if (op !== ":") throw bad(`compares text with ':' only, not '${op}'`);
    if (def.choices) {
      const lower = text.toLowerCase();
      if (part.wild?.length || !def.choices.includes(lower)) {
        throw bad(`must be one of ${def.choices.join(", ")}, got ${JSON.stringify(text)}`);
      }
      v.raw = lower;
      return v;
    }
    // `*` is a wildcard, quoted or not; `\*` inside quotes is a literal star.
    const wild = part.wild ?? starsIn(text);
    if (wild.length) {
      v.kind = "glob";
      if (wild.length < text.split("*").length - 1) {
        let from = 0;
        v.parts = [];
        for (const w of wild) v.parts.push(text.slice(from, w)), (from = w + 1);
        v.parts.push(text.slice(from));
      }
    }
    return v;
  }
  if (def.type === "bool") {
    if (op !== ":") throw bad(`takes ':' only, not '${op}'`);
    const b = parseBool(text);
    if (b === undefined) throw bad(`must be true or false, got ${JSON.stringify(text)}`);
    v.n = b ? 1 : 0;
    return v;
  }
  if (def.type === "time") {
    if (op !== ":") throw bad(`takes ':' only, not '${op}'`);
    const t = parseTime(text, now, tzOffsetMin);
    if (t === undefined) throw bad(`must be a duration ago (7d, 12h, 30m), today, yesterday or a date (2026-11-01), got ${JSON.stringify(text)}`);
    v.n = t;
    return v;
  }
  const unit = def.unit ?? "count";
  const unitHint = unit === "ms" ? "needs a unit: 30s, 10m, 2h" : unit === "usd" ? "must be a USD amount like 0.5" : "must be a number (k and M suffixes work)";
  const range = !quoted && op === ":" ? /^(.*?)\.\.(.*)$/.exec(text) : null;
  if (range) {
    const lo = parseNumber(range[1]!, unit);
    const hi = parseNumber(range[2]!, unit);
    if (lo === undefined || hi === undefined) throw bad(`range ${JSON.stringify(text)}: each end ${unitHint}`);
    if (lo > hi) throw bad(`range ${JSON.stringify(text)} runs backwards`);
    return { ...v, kind: "range", lo, hi };
  }
  const n = parseNumber(text, unit);
  if (n === undefined) throw bad(`${unitHint}, got ${JSON.stringify(text)}`);
  v.n = n;
  return v;
}

// ------------------------------------------------------------ score.<name>

/** A plain decimal number, with no unit or suffix: what a score.<name> number takes. */
const PLAIN_NUMBER = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;
/** The characters a bare score name runs over: a name's characters (SCORE_NAME_RE) less ':'. */
const BARE_SCORE_NAME = /^[\w./-]*/;

/** The true or false a score.<name> value reads as, for boolean scores: unquoted true or false, in any case. */
export function scoreBool(v: Value): boolean | undefined {
  if (v.quoted || v.kind !== "eq") return undefined;
  const lower = v.raw.toLowerCase();
  return lower === "true" ? true : lower === "false" ? false : undefined;
}

/** score.<name>, with the name quoted when it holds ':', then @<source> when the clause names one. */
export function printScoreRef(ref: ScoreRef): string {
  return `score.${/^[\w./-]+$/.test(ref.name) ? ref.name : quote(ref.name)}${ref.source ? `@${ref.source}` : ""}`;
}

/**
 * The clause for sessions with a score of this name and text value: `score.task-type@judge:bug`.
 * Quoted where it must be, and where unquoted it would also match a number or true or false.
 */
export function scoreClauseText(name: string, value: string, source?: ScoreSource): string {
  const quoted = !/^[\w-]+(?:\.[\w-]+)*$/.test(value) || PLAIN_NUMBER.test(value) || /^(?:true|false)$/i.test(value);
  return printNode({ t: "cmp", key: "score", op: ":", values: [{ raw: value, quoted, kind: "eq" }], at: 0, score: source ? { name, source } : { name } });
}

/** Where a value holds a ':', '<' or '>' outside quotes, or -1. */
function bareOperatorAt(raw: string): number {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '"') i = readQuoted(raw, i).end - 1;
    else if (raw[i] === ":" || raw[i] === "<" || raw[i] === ">") return i;
  }
  return -1;
}

/**
 * The start of a score clause, `score.<name>[@<source>]`, and what follows it. A bare name runs
 * over letters, digits and _ . / -, so a ':' ends it; a name that holds ':' is quoted
 * (score."judge:x"). An @ after the name starts the source.
 */
function readScoreHead(text: string, at: number): { ref: ScoreRef; quotedName: boolean; source?: string; rest: string; restAt: number } {
  let i = "score.".length;
  let name: string;
  const quotedName = text[i] === '"';
  if (quotedName) {
    const r = readQuoted(text, i);
    name = r.text;
    i = r.end;
  } else {
    name = BARE_SCORE_NAME.exec(text.slice(i))![0];
    i += name.length;
  }
  let source: string | undefined;
  if (text[i] === "@") {
    source = /^[A-Za-z]*/.exec(text.slice(i + 1))![0];
    i += 1 + source.length;
  }
  const head: { ref: ScoreRef; quotedName: boolean; source?: string; rest: string; restAt: number } = { ref: { name }, quotedName, rest: text.slice(i), restAt: at + i };
  if (source !== undefined) head.source = source;
  return head;
}

/** The name and source checked: a name scores can have, a source they come from. */
function checkScoreHead(head: ReturnType<typeof readScoreHead>, at: number): ScoreRef {
  const { name } = head.ref;
  const nameAt = at + "score.".length;
  if (name === "") throw new QueryError("score.: needs the score's name", nameAt, { reason: "bad_value", next: ["e.g. score.helpful:true"] });
  if (!SCORE_NAME_RE.test(name)) throw new QueryError(`score.${JSON.stringify(name)}: a score name is 1 to 100 letters, digits and _ . : / -`, nameAt, { reason: "bad_value" });
  if (head.source === undefined) return head.ref;
  const source = SCORE_SOURCE_LIST.find((s) => s === head.source!.toLowerCase());
  if (!source) {
    throw new QueryError(`${printScoreRef(head.ref)}@${head.source}: the source must be one of ${SCORE_SOURCE_LIST.join(", ")}`, head.restAt - head.source.length, { reason: "bad_value" });
  }
  return { name, source };
}

/** One value of a score clause. ':' reads text, a number, true or false, a..b or a wildcard; the other operators a number. */
function resolveScoreValue(clause: string, op: Op, part: Part): Value {
  const { text, quoted, at } = part;
  const v: Value = { raw: text, quoted, kind: "eq" };
  const bad = (why: string, next: string[]) => new QueryError(`${clause}: ${why}`, at, { reason: "bad_value", next });
  if (text === "") throw bad("needs a value", [`e.g. ${clause}:true`, `has:${clause} matches any value`]);
  if (op !== ":") {
    if (!PLAIN_NUMBER.test(text)) throw bad(`'${op}' compares numbers, got ${JSON.stringify(text)}`, [`e.g. ${clause}${op}0.5`]);
    v.n = Number(text);
    return v;
  }
  const range = quoted ? null : /^(.*?)\.\.(.*)$/.exec(text);
  if (range) {
    if (!PLAIN_NUMBER.test(range[1]!) || !PLAIN_NUMBER.test(range[2]!)) throw bad(`range ${JSON.stringify(text)}: each end must be a number`, [`e.g. ${clause}:0.5..1`, `quote it to match the text: ${clause}:${quote(text)}`]);
    const lo = Number(range[1]);
    const hi = Number(range[2]);
    if (lo > hi) throw bad(`range ${JSON.stringify(text)} runs backwards`, [`e.g. ${clause}:${range[2]}..${range[1]}`]);
    return { ...v, kind: "range", lo, hi };
  }
  // `*` is a wildcard, quoted or not; `\*` inside quotes is a literal star (as for text keys).
  const wild = part.wild ?? starsIn(text);
  if (wild.length) {
    v.kind = "glob";
    if (wild.length < text.split("*").length - 1) {
      let from = 0;
      v.parts = [];
      for (const w of wild) v.parts.push(text.slice(from, w)), (from = w + 1);
      v.parts.push(text.slice(from));
    }
    return v;
  }
  if (!quoted && PLAIN_NUMBER.test(text)) v.n = Number(text);
  return v;
}

/**
 * `score.<name>[@<source>]<op><value>`, or undefined for a word that is not one (score.ts with
 * nothing after the name is text to search). A value that holds ':', '<' or '>' is quoted: in
 * score.judge:x:true the first ':' could end the name or belong to it, so the error gives both.
 */
function scoreClause(text: string, at: number): Cmp | undefined {
  const head = readScoreHead(text, at);
  const opMatch = /^(>=|<=|!=|==|>|<|:|=)/.exec(head.rest);
  if (!opMatch && !head.quotedName && head.source === undefined) return undefined;
  const ref = checkScoreHead(head, at);
  const clause = printScoreRef(ref);
  if (!opMatch) {
    throw new QueryError(`${text}: needs an operator and a value`, head.restAt, { reason: "bad_value", next: [`e.g. ${clause}:true or ${clause}>0.5`, `has:${clause} matches any value`] });
  }
  const sign = opMatch[1]!;
  const value = head.rest.slice(sign.length);
  const valueAt = head.restAt + sign.length;
  if (sign === "=" || sign === "==" || sign === "!=") {
    const fix = `${sign === "!=" ? "-" : ""}${clause}:${value}`;
    throw new QueryError(`${text}: a key takes ':' to match a value, not '${sign}'`, head.restAt, { reason: "bad_operator", next: [`write ${fix}`, `to search for the text itself, quote it: "${text.replace(/"/g, '\\"')}"`] });
  }
  const op = sign as Op;
  if (op === ":") {
    const k = bareOperatorAt(value);
    if (k >= 0) {
      const quoted = splitValues(value, valueAt).map((p) => (p.quoted || /[:<>]/.test(p.text) ? quote(p.text) : p.text)).join(",");
      const asValue = `write ${clause}:${quoted} for the value ${JSON.stringify(splitValues(value, valueAt).map((p) => p.text).join(","))}`;
      const longer = `${ref.name}:${value.slice(0, k)}`;
      // The longer name is a reading only when what follows it is a clause's operator and value: `:v`, or `>0.5`.
      const tail = value.slice(k);
      const cmp = /^(?:>=|<=|>|<)/.exec(tail);
      const tailReads = cmp ? PLAIN_NUMBER.test(tail.slice(cmp[0].length)) : tail.length > 1;
      if (!head.quotedName && !ref.source && tailReads && SCORE_NAME_RE.test(longer)) {
        const asName = `write ${printScoreRef({ name: longer })}${tail} for the score named ${longer}`;
        throw new QueryError(`${text}: a score name can hold ':', so this reads two ways`, valueAt + k, { reason: "bad_value", next: [asName, asValue] });
      }
      throw new QueryError(`${text}: quote a value that holds ':', '<' or '>'`, valueAt + k, { reason: "bad_value", next: [asValue] });
    }
  }
  const parts: Part[] = op === ":" ? splitValues(value, valueAt) : [{ text: value, quoted: false, at: valueAt }];
  return { t: "cmp", key: "score", op, values: parts.map((p) => resolveScoreValue(clause, op, p)), at, score: ref };
}

/**
 * A facet key on a score, `score.<name>[@<source>]` (score."judge:x" for a name that holds ':'),
 * as a where clause names it; undefined for a key that does not start with `score.`.
 */
export function parseScoreKey(key: string): ScoreRef | undefined {
  if (!key.startsWith("score.")) return undefined;
  const head = readScoreHead(key, 0);
  const ref = checkScoreHead(head, 0);
  if (head.rest !== "") {
    const longer = `${ref.name}${head.rest}`;
    const asName = !head.quotedName && !ref.source && SCORE_NAME_RE.test(longer) ? [`write ${printScoreRef({ name: longer })} for the score named ${longer}`] : [];
    throw new QueryError(`${key}: takes a score's name and an optional @source, not a value`, head.restAt, { reason: "bad_value", next: asName });
  }
  return ref;
}

/** Whether two score references name the same score and source (no source: any source). */
export function sameScoreRef(a: ScoreRef, b: ScoreRef): boolean {
  return a.name === b.name && a.source === b.source;
}

/** `has:score.<name>[@<source>]`: a score with that name, whatever its value. */
function hasScoreClause(raw: string, rawAt: number, at: number): Cmp {
  const head = readScoreHead(raw, rawAt);
  const ref = checkScoreHead(head, rawAt);
  if (head.rest !== "") {
    const longer = `${ref.name}${head.rest}`;
    const asName = !head.quotedName && !ref.source && SCORE_NAME_RE.test(longer) ? [`or has:${printScoreRef({ name: longer })} for the score named ${longer}`] : [];
    throw new QueryError(`has:${raw}: takes a score's name, not a value`, head.restAt, { reason: "bad_value", next: [`write ${printScoreRef(ref)}${head.rest} to match a value`, `or has:${printScoreRef(ref)} for any value`, ...asName] });
  }
  return { t: "cmp", key: "score", op: ":", values: [], at, score: ref };
}

/** Parses a query string. Throws QueryError with the offset and a hint when it does not parse. */
export function parseWhere(q: string, opts: ParseOptions = {}): Query {
  if (q.length > 2000) throw new QueryError("query is too long (2000 characters at most)", 2000, { reason: "too_long" });
  const now = opts.now ?? Date.now();
  const toks = tokenize(q);
  let i = 0;
  const out: Query = {};
  const peek = () => toks[i];
  const end = q.length;

  const leaf = (t: Extract<Tok, { k: "word" }>, top: boolean): Node | undefined => {
    // Before CLAUSE: a score name may hold '.' and ':', which CLAUSE would read as the key and its operator.
    if (!t.quoted && t.text.startsWith("score.")) {
      const sc = scoreClause(t.text, t.at);
      if (sc) return sc;
    }
    const m = t.quoted ? null : CLAUSE.exec(t.text);
    const eq = t.quoted || m ? null : EQUALS.exec(t.text);
    if (eq && (KEYS.has(eq[1]!) || ["sort", "limit", "has", "is", "view"].includes(eq[1]!))) {
      // Searched as text, `tests.failed=0` would match nothing and say nothing.
      const [, key, sign] = eq;
      const value = t.text.slice(eq[0].length);
      const target = key === "score" ? "score.<name>" : key;
      const fix = sign === "!=" ? `-${target}:${value}` : `${target}:${value}`;
      throw new QueryError(`${t.text}: a key takes ':' to match a value, not '${sign}'`, t.at + key!.length, { reason: "bad_operator", next: [`write ${fix}`, `to search for the text itself, quote it: "${t.text.replace(/"/g, '\\"')}"`] });
    }
    // `quoted` records how the word prints: a word that would not read back as text is quoted.
    if (!m) return { t: "text", words: [t.text], quoted: [t.quoted || needsQuotes(t.text) || CLAUSE.test(t.text)], at: t.at };
    const name = m[1]!;
    const op = m[2] as Op;
    const rawValue = t.text.slice(m[0].length);
    const valueAt = t.at + m[0].length;
    if (name === "sort" || name === "limit") {
      if (!top) throw new QueryError(`${name}: applies to the whole query, so it can't sit inside parentheses, OR or a negation`, t.at, { reason: "bad_directive" });
      if (op !== ":") throw new QueryError(`${name}: takes ':'`, t.at, { reason: "bad_directive" });
      if (name === "limit") {
        // Decimal digits only, as --limit takes: Number() reads 1e3, 0x10 and 5.0 as whole numbers.
        const n = Number(rawValue);
        if (!/^\d+$/.test(rawValue) || !Number.isSafeInteger(n) || n < 1) throw new QueryError(`limit: must be a whole number from 1 to ${Number.MAX_SAFE_INTEGER}, got ${JSON.stringify(rawValue)}`, valueAt, { reason: "bad_value" });
        out.limit = n;
      } else {
        const desc = rawValue.startsWith("-");
        const key = desc ? rawValue.slice(1) : rawValue;
        if (!SORT_KEYS.includes(key)) throw new QueryError(`sort: can't sort by ${JSON.stringify(key)}`, valueAt, { reason: "bad_value", next: [`one of ${SORT_KEYS.join(", ")}`] });
        out.sort = { key, desc };
      }
      return undefined;
    }
    if (name === "view") {
      if (opts.refs === false) throw new QueryError(`${t.text}: a saved view can't be used here`, t.at, { reason: "ref_not_allowed", next: ["write the view's query instead; coding.sh views list shows it"] });
      if (op !== ":") throw new QueryError(`view: takes ':'`, t.at, { reason: "bad_operator" });
      if (!VIEW_NAME_RE.test(rawValue)) throw new QueryError(`view: takes one view name of 1 to 64 letters, digits, '-', '_' and '.', got ${JSON.stringify(rawValue)}`, valueAt, { reason: "bad_value", next: ["coding.sh views list shows the saved views"] });
      return { t: "ref", kind: "view", name: rawValue, at: t.at };
    }
    if (name === "sql") {
      if (opts.refs === false) throw new QueryError(`${t.text}: a saved SQL query can't be used here`, t.at, { reason: "ref_not_allowed", next: ["write the query's clauses instead, or name the sessions with id:<id>,<id>"] });
      if (op !== ":") throw new QueryError(`sql: takes ':'`, t.at, { reason: "bad_operator" });
      if (!VIEW_NAME_RE.test(rawValue)) throw new QueryError(`sql: takes one saved query name of 1 to 64 letters, digits, '-', '_' and '.', got ${JSON.stringify(rawValue)}`, valueAt, { reason: "bad_value", next: ["coding.sh sql --saved lists the saved queries"] });
      return { t: "ref", kind: "sql", name: rawValue, at: t.at };
    }
    if (name === "has" || name === "is") {
      if (name === "has" && op === ":" && rawValue.startsWith("score.")) return hasScoreClause(rawValue, valueAt, t.at);
      const table = name === "has" ? HAS : IS;
      const choices = name === "has" ? [...Object.keys(table), "score.<name>"] : Object.keys(table);
      if (op !== ":" || !table[rawValue]) throw new QueryError(`${name}: must be one of ${choices.join(", ")}, got ${JSON.stringify(rawValue)}`, valueAt, { reason: "bad_value" });
      return { t: name, name: rawValue, at: t.at };
    }
    if (name === "score") {
      // The key is score.<name>: a bare score: has no score to read.
      throw new QueryError(`${name}${op}${rawValue}: name the score, as score.<name>${op}<value>`, t.at + name.length, { reason: "unknown_key", next: [`score.<name>:<value> matches a score's value, e.g. score.helpful:true`, "has:score.<name> matches any score with that name"] });
    }
    const def = KEYS.get(name);
    if (!def) {
      const near = closestKey(name);
      const shown = near === "score" ? "score.<name>" : near;
      const keys = ALL_KEYS.map((k) => (k === "score" ? "score.<name>" : k));
      throw new QueryError(`unknown key ${JSON.stringify(name)}`, t.at, { reason: "unknown_key", next: near ? [`did you mean ${shown}:?`] : ["quote it to search the text: \"" + t.text.replace(/"/g, '\\"') + "\"", `keys: ${keys.join(" ")}`] });
    }
    let parts: Part[];
    if (op === ":") {
      parts = splitValues(rawValue, valueAt);
    } else if (rawValue.startsWith('"')) {
      const r = readQuoted(rawValue, 0);
      if (r.end < rawValue.length) {
        throw new QueryError(`${def.name}: unexpected characters after closing quote: ${JSON.stringify(rawValue.slice(r.end))}`, valueAt + r.end, { reason: "bad_value", next: [`e.g. ${def.example}`] });
      }
      parts = [{ text: r.text, quoted: true, at: valueAt }];
    } else {
      parts = [{ text: rawValue, quoted: false, at: valueAt }];
    }
    return { t: "cmp", key: def.name, op, values: parts.map((p) => resolveValue(def, op, p, now, opts.tzOffsetMin)), at: t.at };
  };

  const parseOr = (top: boolean): Node | undefined => {
    const items: Node[] = [];
    const first = parseAnd(top);
    if (first) items.push(first);
    while (peek()?.k === "or") {
      const at = peek()!.at;
      i++;
      const next = parseAnd(false);
      if (!next || !items.length) throw new QueryError("OR needs a clause on each side", at, { reason: "dangling_or" });
      items.push(next);
    }
    return items.length === 0 ? undefined : items.length === 1 ? items[0] : { t: "or", items };
  };

  const parseAnd = (top: boolean): Node | undefined => {
    const items: Node[] = [];
    for (;;) {
      const t = peek();
      if (!t || t.k === ")" || t.k === "or") break;
      const n = parseUnary(top);
      if (n) items.push(n);
    }
    if (top && peek()?.k === "or" && (out.sort || out.limit)) {
      throw new QueryError("sort: and limit: apply to the whole query; put them outside an OR", peek()!.at, { reason: "bad_directive" });
    }
    return mergeText(items);
  };

  const parseUnary = (top: boolean): Node | undefined => {
    const t = toks[i++]!;
    if (t.k === "-") {
      const nt = peek();
      if (!nt || nt.k === ")" || nt.k === "or") throw new QueryError("'-' needs a clause after it", t.at, { reason: "dangling_not" });
      const item = parseUnary(false);
      return item ? { t: "not", item } : undefined;
    }
    if (t.k === "(") {
      const inner = parseOr(false);
      const close = toks[i++];
      if (!close || close.k !== ")") throw new QueryError("missing ')'", close?.at ?? end, { reason: "unbalanced_parens", next: [`close the '(' at ${t.at}`] });
      if (!inner) throw new QueryError("empty parentheses", t.at, { reason: "empty_group" });
      return inner;
    }
    if (t.k === ")") throw new QueryError("unexpected ')'", t.at, { reason: "unbalanced_parens" });
    if (t.k === "or") throw new QueryError("OR needs a clause on each side", t.at, { reason: "dangling_or" });
    return leaf(t, top);
  };

  const root = parseOr(true);
  if (i < toks.length) {
    const t = toks[i]!;
    throw new QueryError(t.k === ")" ? "unexpected ')'" : "unexpected input", t.at, { reason: t.k === ")" ? "unbalanced_parens" : "bad_query" });
  }
  if (root) {
    assertTextHasTerms(root);
    out.root = root;
  }
  return out;
}

/** Rejects any bare-text clause that holds no letters or digits (the full-text index has no term for it). */
export function assertTextHasTerms(n: Node): void {
  if (n.t === "text") {
    const has = (n.words.join(" ").match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).some((w) => /[\p{L}\p{N}]/u.test(w.normalize("NFKD").replace(/\p{M}/gu, "")));
    if (!has) {
      throw new QueryError("search text has no letters or digits", n.at, { reason: "bad_value", next: ['quote it as a key value instead, e.g. title:"#42"'] });
    }
    return;
  }
  if (n.t === "not") return assertTextHasTerms(n.item);
  if (n.t === "and" || n.t === "or") for (const x of n.items) assertTextHasTerms(x);
}

/** Adjacent bare words in one AND group become one text clause: every word must appear in one event. */
function mergeText(items: Node[]): Node | undefined {
  const merged: Node[] = [];
  for (const n of items) {
    const prev = merged[merged.length - 1];
    if (n.t === "text" && prev?.t === "text") merged[merged.length - 1] = { t: "text", words: [...prev.words, ...n.words], quoted: [...prev.quoted, ...n.quoted], at: prev.at };
    else merged.push(n);
  }
  return merged.length === 0 ? undefined : merged.length === 1 ? merged[0] : { t: "and", items: merged };
}

// ------------------------------------------------------------ printer

const needsQuotes = (s: string): boolean => s === "" || /[\s()",]/.test(s) || s === "OR" || s.startsWith("-");
const quote = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * An unquoted value never holds a space, paren, quote or comma (they end or split it), so it
 * prints as typed. A quoted one escapes its literal stars as `\*`.
 */
function printValue(v: Value): string {
  if (!v.quoted) return v.raw;
  const esc = (s: string) => s.replace(/[\\"*]/g, (c) => `\\${c}`);
  return `"${v.kind === "glob" ? globParts(v).map(esc).join("*") : esc(v.raw)}"`;
}

function printNode(n: Node, parent?: Node["t"]): string {
  switch (n.t) {
    case "cmp":
      if (n.score && !n.values.length) return `has:${printScoreRef(n.score)}`;
      return `${n.score ? printScoreRef(n.score) : n.key}${n.op}${n.values.map(printValue).join(",")}`;
    case "has":
    case "is":
      return `${n.t}:${n.name}`;
    case "ref":
      return `${n.kind}:${n.name}`;
    case "ids":
      return n.from;
    case "text":
      return n.words.map((w, i) => (n.quoted[i] ? quote(w) : w)).join(" ");
    case "not":
      return `-${n.item.t === "and" || n.item.t === "or" || (n.item.t === "text" && n.item.words.length > 1) ? `(${printNode(n.item)})` : printNode(n.item, "not")}`;
    case "and": {
      const s = n.items.map((x) => printNode(x, "and")).join(" ");
      return parent === "not" || parent === "and" ? `(${s})` : s;
    }
    case "or": {
      const s = n.items.map((x) => printNode(x, "or")).join(" OR ");
      return parent === "and" || parent === "not" || parent === "or" ? `(${s})` : s;
    }
  }
}

/** The query in normalized form: parseWhere(printWhere(q)) equals q. */
export function printWhere(q: Query): string {
  const parts: string[] = [];
  if (q.root) parts.push(q.root.t === "or" && (q.sort || q.limit) ? `(${printNode(q.root)})` : printNode(q.root));
  if (q.sort) parts.push(`sort:${q.sort.desc ? "-" : ""}${q.sort.key}`);
  if (q.limit !== undefined) parts.push(`limit:${q.limit}`);
  return parts.join(" ");
}

// ------------------------------------------------------------ shape

/**
 * Which level a node needs: session columns, positive event clauses (combinable into one EXISTS
 * over a single event at session level), the full-text index, or a mix. A negated event node is
 * "mixed" so negation at session level always negates the session-level predicate rather than
 * pushing NOT inside an event EXISTS.
 */
export function levelOf(n: Node): "session" | "event" | "text" | "mixed" {
  switch (n.t) {
    case "cmp": {
      const def = KEYS.get(n.key)!;
      return def.alone ? "mixed" : def.level;
    }
    case "has":
    case "is":
    case "ids":
      return "session";
    case "ref":
      throw unresolvedRef(n);
    case "text":
      return "text";
    case "not": {
      const inner = levelOf(n.item);
      return inner === "event" ? "mixed" : inner;
    }
    case "and":
    case "or": {
      const levels = new Set(n.items.map(levelOf));
      return levels.size === 1 ? [...levels][0]! : "mixed";
    }
  }
}

/** A `view:` or `sql:` clause that reached a compiler or matcher without resolveWhereRefs (src/query/refs.ts). */
export function unresolvedRef(n: Ref): QueryUnsupported {
  return new QueryUnsupported(`${n.kind}:${n.name} was not resolved to its query before the store read it.`);
}

/** True when the query holds a `view:` or `sql:` clause, which src/query/refs.ts resolves against the store. */
export function hasRefs(n: Node | undefined): boolean {
  if (!n) return false;
  if (n.t === "and" || n.t === "or") return n.items.some(hasRefs);
  if (n.t === "not") return hasRefs(n.item);
  return n.t === "ref";
}

/** True when any clause needs events or the full-text index. */
export function needsEvents(n: Node | undefined): boolean {
  if (!n) return false;
  if (n.t === "and" || n.t === "or") return n.items.some(needsEvents);
  if (n.t === "not") return needsEvents(n.item);
  return n.t === "text" || (n.t === "cmp" && KEYS.get(n.key)!.level === "event");
}

/** True when any clause tests `is:trial` (needs stored run/experiment ids for legacy trials in memory). */
export function usesTrial(n: Node | undefined): boolean {
  if (!n) return false;
  if (n.t === "and" || n.t === "or") return n.items.some(usesTrial);
  if (n.t === "not") return usesTrial(n.item);
  return n.t === "is" && n.name === "trial";
}

/** True when any clause reads stored scores (`score.<name>`, `invariant:` or `is:violating`). */
export function needsScores(n: Node | undefined): boolean {
  if (!n) return false;
  if (n.t === "and" || n.t === "or") return n.items.some(needsScores);
  if (n.t === "not") return needsScores(n.item);
  return (n.t === "cmp" && (n.key === "invariant" || n.key === "score")) || (n.t === "is" && n.name === "violating");
}

/** The score names the query's score.<name> clauses read, each once. */
export function scoreNames(n: Node | undefined): string[] {
  const out = new Set<string>();
  const walk = (x: Node): void => {
    if (x.t === "and" || x.t === "or") x.items.forEach(walk);
    else if (x.t === "not") walk(x.item);
    else if (x.t === "cmp" && x.score) out.add(x.score.name);
  };
  if (n) walk(n);
  return [...out];
}

/**
 * A query split for a command that keeps single turns (`dataset add --grain turn`). `turn` holds
 * the top-level terms made only of score.<name> clauses (alone, or joined by `OR` and `-`), which
 * the command checks against each turn's own labels. `session` holds the other terms, and the turn
 * terms with no `-` in them too: a session has every label its turns have, so those narrow the
 * sessions to scan without dropping a turn that matches. A term that joins a score.<name> clause
 * to another key under `OR` or `-` is a QueryError: it has no meaning for one turn.
 */
export function splitTurnTerms(root: Node | undefined): { session?: Node; turn?: Node } {
  if (!root) return {};
  const isScore = (n: Node): boolean => n.t === "cmp" && n.key === "score";
  const some = (n: Node, f: (x: Node) => boolean): boolean => f(n) || (n.t === "not" ? some(n.item, f) : n.t === "and" || n.t === "or" ? n.items.some((x) => some(x, f)) : false);
  const only = (n: Node): boolean => (n.t === "not" ? only(n.item) : n.t === "and" || n.t === "or" ? n.items.every(only) : isScore(n));
  const session: Node[] = [];
  const turn: Node[] = [];
  for (const term of root.t === "and" ? root.items : [root]) {
    if (!some(term, isScore)) session.push(term);
    else if (!only(term)) {
      const at = (n: Node): number => (n.t === "not" ? at(n.item) : n.t === "and" || n.t === "or" ? at(n.items[0]!) : n.at);
      throw new QueryError("with --grain turn a score.<name> clause is checked against each turn's labels, so it cannot share an `OR` or `-` group with other keys", at(term));
    } else {
      turn.push(term);
      if (!some(term, (n) => n.t === "not")) session.push(term);
    }
  }
  const all = (xs: Node[]): Node | undefined => (xs.length > 1 ? { t: "and", items: xs } : xs[0]);
  const out: { session?: Node; turn?: Node } = {};
  const s = all(session);
  const t = all(turn);
  if (s) out.session = s;
  if (t) out.turn = t;
  return out;
}

/**
 * The turns a command that keeps single turns (`--grain turn`) narrows to: the prompt event ids
 * from the top-level `sql:<name>` terms (alone, or terms of the top-level AND, through any AND
 * group in it: `a (sql:x b)` is `a sql:x b`) whose saved query returns a prompt_event_id column,
 * intersected when there are several. `from` names those terms, each once. Undefined when there is
 * none; a `sql:` term under `-` or `OR` stays a session filter.
 */
export function turnPicks(root: Node | undefined): { ids: ReadonlySet<string>; from: readonly string[] } | undefined {
  let ids: Set<string> | undefined;
  const from: string[] = [];
  const terms = (n: Node): Node[] => (n.t === "and" ? n.items.flatMap(terms) : [n]);
  for (const term of root ? terms(root) : []) {
    if (term.t !== "ids" || !term.turns) continue;
    const prev = ids;
    ids = new Set(prev ? term.turns.filter((x) => prev.has(x)) : term.turns);
    if (!from.includes(term.from)) from.push(term.from);
  }
  return ids && { ids, from };
}

/**
 * The query itself says whether subagent sessions are in: it names sessions by `id:` or
 * `parent:` (not negated), or says `is:root` / `is:child`. A list that shows top-level
 * sessions by default drops that default then, so `id:<a subagent's id>` finds it.
 */
export function scopesSubagents(n: Node | undefined, negated = false): boolean {
  if (!n) return false;
  if (n.t === "and" || n.t === "or") return n.items.some((x) => scopesSubagents(x, negated));
  if (n.t === "not") return scopesSubagents(n.item, !negated);
  if (n.t === "is") return n.name === "root" || n.name === "child";
  return n.t === "cmp" && !negated && (n.key === "id" || n.key === "parent");
}

/**
 * The query without the top-level clauses on `key` (facets count a key over
 * everything else that is selected, so picking one value never hides the others).
 */
export function withoutKey(q: Query, key: string): Query {
  return withoutClauses(q, (c) => c.key === key);
}

/**
 * The query without its top-level clauses on this score and source (score.<name>@<source>:…
 * and has:score.<name>@<source>), as withoutKey for a score facet. Clauses on another source stay.
 */
export function withoutScore(q: Query, ref: ScoreRef): Query {
  return withoutClauses(q, (c) => c.key === "score" && c.score !== undefined && sameScoreRef(c.score, ref));
}

function withoutClauses(q: Query, drop: (c: Cmp) => boolean): Query {
  const keep = (n: Node): boolean => !(n.t === "cmp" && drop(n));
  const root = q.root;
  let next: Node | undefined;
  if (!root || !keep(root)) next = undefined;
  else if (root.t === "and") {
    const items = root.items.filter(keep);
    next = items.length === 0 ? undefined : items.length === 1 ? items[0] : { t: "and", items };
  } else next = root;
  const out: Query = { ...q };
  if (next) out.root = next;
  else delete out.root;
  return out;
}

/** And-joins two queries (the caller's clauses plus a surface's own, e.g. a CLI flag). */
export function andQuery(a: Query, b: Node | undefined): Query {
  if (!b) return a;
  if (!a.root) return { ...a, root: b };
  const items = [...(a.root.t === "and" ? a.root.items : [a.root]), ...(b.t === "and" ? b.items : [b])];
  return { ...a, root: { t: "and", items } };
}

/**
 * The since/until bounds every match must meet (the root, or a clause of the root's AND), for
 * echoing the window a query resolved to. `zoned`: one was written as a day or a clock time
 * without a zone, so the zone decided the instant.
 */
export function timeBounds(q: Query | undefined): { since?: number; until?: number; zoned: boolean } {
  const out: { since?: number; until?: number; zoned: boolean } = { zoned: false };
  const items = !q?.root ? [] : q.root.t === "and" ? q.root.items : [q.root];
  for (const n of items) {
    if (n.t !== "cmp" || (n.key !== "since" && n.key !== "until") || n.values.length !== 1) continue;
    const v = n.values[0]!;
    if (v.n === undefined) continue;
    if (n.key === "since") out.since = Math.max(out.since ?? -Infinity, v.n);
    else out.until = Math.min(out.until ?? Infinity, v.n);
    if (parseWhen(v.raw)?.zoned) out.zoned = true;
  }
  return out;
}

/** For JSON error replies: `{ reason, message, offset, next }`. */
export function queryErrorJson(e: QueryError): { reason: string; message: string; offset: number; next: string[] } {
  return { reason: e.reason, message: e.message, offset: e.offset, next: e.next };
}
