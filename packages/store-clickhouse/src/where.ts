// `--where` (coding.sh's filter language) compiled to ClickHouse SQL, so
// querySessions and queryFacets run in the database instead of the core's
// in-memory scan. It follows coding.sh's SQLite compiler (src/query/compile.ts)
// clause for clause, with the semantics of its scan (src/query/match.ts): a
// NULL never matches, even under negation; `*` globs and `contains` keys fold
// ASCII case; positive event clauses in one AND group hold for the same event.
//
// ClickHouse has no correlated subqueries, so "the session has an event that…"
// is `id IN (SELECT session_id FROM events FINAL WHERE …)`. Key names map to
// fixed SQL below; every user value is a typed {pN:Type} parameter, so no input
// changes the statement's text. A key this plugin does not know (a newer
// coding.sh) throws QueryUnsupported instead of guessing.
import { CONTEXT_FLAGS, HAS, IS, KEYS, levelOf, QueryError, QueryUnsupported, searchTerms, type Cmp, type KeyDef, type Node, type Value } from "coding.sh/store";
import type { ParamValue } from "./client.ts";

/** Binds a value as a typed parameter and returns its placeholder ({pN:Type}). */
export type Bind = (type: string, v: ParamValue) => string;

/**
 * Query terms: folded letters and digits only, so a term can hold no LIKE
 * wildcard (% _ \). Each still travels as a bound parameter.
 */
export function likeTerms(text: string): string[] {
  return searchTerms(text).flatMap((t) => t.match(/[\p{L}\p{N}]+/gu) ?? []);
}

/**
 * SQL over `search_text` (folded words after a space each) for the core store's
 * ftsQuery rule: every term is a whole word and the last one a word prefix.
 */
export function termsSql(terms: readonly string[], bind: (value: string) => string): string {
  return terms
    .map((t, i) => (i === terms.length - 1 ? `search_text LIKE ${bind(`% ${t}%`)}` : `(search_text LIKE ${bind(`% ${t} %`)} OR endsWith(search_text, ${bind(` ${t}`)}))`))
    .join(" AND ");
}

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

const esc = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
/** LIKE pattern from a value: its wildcards → %, and %, _ and \ escaped with \. A literal star (`\*` in quotes) stays a star. */
function likePattern(v: Value): string {
  return v.kind === "glob" ? (v.parts ?? v.raw.split("*")).map(esc).join("%") : esc(v.raw);
}

const path = (keys: string) => keys.split(".").map((k) => `'${k}'`).join(", ");
/** A JSON number at `keys` (dotted) of a JSON String column, else NULL. */
const jnum = (col: string, keys: string) => `if(JSONType(${col}, ${path(keys)}) IN ('Int64', 'UInt64', 'Double'), JSONExtractFloat(${col}, ${path(keys)}), NULL)`;
/** A JSON string at `keys` of a JSON String column, else NULL. */
const jstr = (col: string, keys: string) => `if(JSONType(${col}, ${path(keys)}) = 'String', JSONExtractString(${col}, ${path(keys)}), NULL)`;
const stat = (keys: string) => jnum("stats", keys);
/** A repo's name as coding.sh's repoName: the text after the last / or \ (empty after a trailing slash), "tmp" for the macOS temp dir. */
const base = (x: string) => `if(match(replaceAll(${x}, '\\\\', '/'), '(?s)/var/folders/.*/T$'), 'tmp', replaceRegexpOne(replaceAll(${x}, '\\\\', '/'), '(?s)^.*/', ''))`;
/**
 * The repo a session's worktree belongs to, as coding.sh's repoGroup: RepoState.main (`main` of
 * the stored repo JSON), else a worktree path an agent makes (Claude Code `<repo>/.claude/worktrees/<name>`,
 * T3 Code `.t3/worktrees/<repo>/<name>`, Codex `.codex/worktrees/<id>/<repo>`), else the repo root or cwd.
 */
const DIR = "coalesce(repo_root, cwd)";
const MAIN = jstr("ifNull(repo, '{}')", "main");
const slashed = (x: string) => `replaceAll(${x}, '\\\\', '/')`;
const claudeRepo = (x: string) => `if(match(${slashed(x)}, '(?s).+/[.]claude/worktrees/.'), substring(${x}, 1, position(${slashed(x)}, '/.claude/worktrees/') - 1), NULL)`;
const groupPath = `coalesce(${MAIN}, ${claudeRepo(DIR)})`;
const groupName = `multiIf(isNotNull(${MAIN}), ${base(MAIN)}, isNotNull(${claudeRepo(DIR)}), ${base(claudeRepo(DIR))}, match(${slashed(DIR)}, '(?s)/[.]t3/worktrees/.+/.'), extract(${slashed(DIR)}, '/[.]t3/worktrees/([^/]*)/'), match(${slashed(DIR)}, '(?s)/[.]codex/worktrees/.+/.'), extract(${slashed(DIR)}, '/[.]codex/worktrees/[^/]*/([^/]*)'), ${base(DIR)})`;
/** coding.sh's pathSpelling: / for every \, and an upper-case drive letter (c:/w is C:/w). */
const spelled = (x: string) => `if(match(${slashed(x)}, '^[a-z]:(/|$)'), concat(upper(substring(${slashed(x)}, 1, 1)), substring(${slashed(x)}, 2)), ${slashed(x)})`;
/**
 * coding.sh's fullFilePath of `path` and the event's cwd: an absolute path as it is, a relative one
 * (less a leading ./) after the cwd. ClickHouse works out a repeated expression once.
 */
const fullPath = (path: string): string => {
  const p = spelled(path);
  const rel = `if(startsWith(${p}, './'), substring(${p}, 3), ${p})`;
  return `multiIf(ifNull(${path}, '') = '', NULL, match(${p}, '^(/|[A-Za-z]:(/|$))'), ${p}, ifNull(cwd, '') = '', ${rel}, concat(replaceRegexpOne(${spelled("cwd")}, '/+$', ''), '/', ${rel}))`;
};
/** Tools that read the one file their input names, and the input fields that name it (coding.sh's FILE_READ_TOOLS, FILE_READ_FIELDS). */
const READ_TOOLS = ["read", "view", "read_file", "readfile", "view_file", "notebookread"];
const READ_FIELDS = ["file_path", "filePath", "path", "absolute_path", "absolutePath", "AbsolutePath", "target_file", "targetFile", "notebook_path"];
const tokens = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"].map((k) => `ifNull(${stat(`usage.${k}`)}, 0)`).join(" + ");

/**
 * SQL over the sessions row, or (event keys) over an events row; a clause
 * matches when any expression does. List-valued keys (flags, weights.checkpoint) use the lambda argument `f`, an item of MULTI_FROM.
 */
export const KEY_SQL: Record<string, string[]> = {
  // An agent, or the host app that drove the session (Session.host), as in the SQLite store.
  agent: ["agent", jstr("stats", "host")],
  model: ["model"],
  provider: [jstr("stats", "provider")],
  launch: [jstr("stats", "launch")],
  prompt: [jstr("stats", "prompt.name")],
  "prompt.version": [jstr("stats", "prompt.version")],
  // A worktree's sessions match its main repo's path and name too.
  repo: ["repo_root", groupPath, base(DIR), groupName],
  branch: [jstr("ifNull(repo, '{}')", "branch")],
  dir: ["cwd"],
  title: ["title"],
  id: ["id"],
  run: ["run_id"],
  parent: ["parent_session_id"],
  flag: ["f"],
  skill: ["f"],
  hook: ["f"],
  "hook.tokens": [stat("hookContext.tokens")],
  "weights.edits": [stat("weightEdits.events")],
  "weights.changed": [stat("weightEdits.weightsChanged")],
  "weights.checkpoint": ["f"],
  since: ["started_at"],
  until: ["started_at"],
  duration: ["(ended_at - started_at)"],
  turns: [stat("turns")],
  tools: [stat("toolCalls")],
  "tool.errors": [stat("toolErrors")],
  "llm.errors": [stat("llmErrors.count")],
  files: [stat("filesChanged")],
  events: [stat("events")],
  "tests.passed": [stat("testsPassed")],
  "tests.failed": [stat("testsFailed")],
  risk: [jstr("stats", "contextHygiene.supervisionRisk")],
  "risk.reason": ["f"],
  "proof.lang": ["f"],
  "proof.escapes": [`if(JSONType(stats, 'verification', 'proof') = 'Object', ifNull(${stat("verification.proof.escapeRemaining")}, 0), NULL)`],
  "proof.oscillating": [`if(JSONType(stats, 'verification', 'proof') = 'Object', ifNull(${stat("verification.proof.oscillatingChecks")}, 0), NULL)`],
  "unverified.edits": [stat("verification.maxUnverifiedEdits")],
  tokens: [`if(JSONType(stats, 'usage') = 'Object', ${tokens}, NULL)`],
  "tokens.in": [stat("usage.inputTokens")],
  "tokens.out": [stat("usage.outputTokens")],
  cost: [stat("usage.costUsd")],
  "cache.breaks": [stat("cacheBreaks.count")],
  "cache.lost": [stat("cacheBreaks.lostTokens")],
  "cache.cost": [stat("cacheBreaks.extraUsd")],
  unapproved: [stat("unapprovedActions.count")],
  kind: ["kind"],
  tool: ["tool"],
  ok: ["ok"],
  mcp: [jstr("payload", "server")],
  // payload.error of a failed call, the message of an error event, or the output of a failed tool call.
  error: [jstr("payload", "error"), `if(kind = 'error', ${jstr("payload", "message")}, NULL)`, `if(kind = 'tool.end' AND ifNull(ok, true) = false, ${jstr("payload", "output")}, NULL)`],
  "event.duration": ["duration_ms"],
  // Read from the session's start event; the SDKs' trace() records its user as userId.
  user: ["user", "userId"].map((f) => `if(kind = 'session.start', ${jstr("payload", f)}, NULL)`),
  env: [`if(kind = 'session.start', ${jstr("payload", "environment")}, NULL)`],
  release: [`if(kind = 'session.start', ${jstr("payload", "release")}, NULL)`],
  // Full paths, compared by pathSql: a file change's path or where it moved the file, and the file a read tool read.
  file: ["path", "movedTo"].map((f) => `if(kind = 'file.change', ${fullPath(jstr("payload", f))}, NULL)`),
  "file.read": [`if(kind = 'tool.start' AND lower(ifNull(tool, '')) IN (${READ_TOOLS.map((t) => `'${t}'`).join(", ")}), ${fullPath(`coalesce(${READ_FIELDS.map((f) => jstr("payload", `input.${f}`)).join(", ")})`)}, NULL)`],
};
/** Keys over full file paths: an absolute value matches the whole path, a relative one its end after a / (pathSql). */
const PATH_KEYS = new Set(["file", "file.read"]);
const isAbsolutePath = (p: string): boolean => p.startsWith("/") || /^[A-Za-z]:(?:\/|$)/.test(p);
/** coding.sh's pathPattern: the value's pieces between wildcards, less a leading ./ when relative. */
function pathPattern(v: Value): { absolute: boolean; parts: string[] } {
  const parts = v.kind === "glob" ? [...(v.parts ?? v.raw.split("*"))] : [v.raw];
  const absolute = isAbsolutePath(parts[0]!);
  if (!absolute && parts[0]!.startsWith("./")) parts[0] = parts[0]!.slice(2);
  return { absolute, parts };
}
/** Facet value when it differs from the key's first expression. */
const FACET_SQL: Record<string, string> = { repo: groupName };

/** has:/is: over the sessions row; never NULL. */
export const HAS_SQL: Record<string, string> = {
  tests: "(JSONHas(stats, 'testsPassed') OR JSONHas(stats, 'testsFailed'))",
  cost: "(JSONType(stats, 'usage', 'costUsd') IN ('Int64', 'UInt64', 'Double'))",
  repo: "isNotNull(repo_root)",
  error: `(ifNull(${stat("toolErrors")}, 0) > 0 OR ifNull(${stat("llmErrors.count")}, 0) > 0)`,
  title: "(ifNull(title, '') != '')",
};
/** ClickHouse boolean expression for whether a session row is an eval/exp/bench trial. Never NULL. */
export function chTrialSql(t: (table: string) => string): string {
  return `(has(flags, 'run:trial') OR (isNotNull(run_id) AND (ifNull(run_id, '') IN (SELECT id FROM ${t("runs")} FINAL) OR ifNull(run_id, '') IN (SELECT id FROM ${t("experiments")} FINAL) OR startsWith(ifNull(run_id, ''), 'bench_'))))`;
}

/** The context flags as an SQL array: like tags, they are not failures, so `is:flagged` skips them. */
const CONTEXT_SQL = CONTEXT_FLAGS.map((f) => `'${f.replace(/[\\']/g, (c) => `\\${c}`)}'`).join(", ");
export const IS_SQL: Record<string, string> = {
  root: "isNull(parent_session_id)",
  child: "isNotNull(parent_session_id)",
  flagged: `arrayExists(f -> position(f, ':') = 0${CONTEXT_SQL ? ` AND NOT has([${CONTEXT_SQL}], f)` : ""}, flags)`,
  run: "isNotNull(run_id)",
  trial: chTrialSql((table) => table),
  ended: "isNotNull(ended_at)",
};

/** Keys whose SQL expression in KEY_SQL is guaranteed non-NULL (derived locally so plugin SQL cannot drift from coding.sh/store). */
const NOT_NULL = new Set(["id", "since", "until", "kind"]);

const OPS: Record<string, string> = { ">": ">", ">=": ">=", "<": "<", "<=": "<=", ":": "=" };

const unknown = (what: string) =>
  new QueryUnsupported(`this coding.sh-store-clickhouse can't filter on ${what}: upgrade coding.sh-store-clickhouse to match coding.sh, or drop that clause`);

/** Score filters read the scores table, which this plugin does not keep. */
const noScores = (what: string) =>
  new QueryUnsupported(`this coding.sh-store-clickhouse does not keep scores, so it can't filter on ${what}: drop that clause or use the SQLite store`);

/** A score facet (`--facets score.<name>`) counts the scores table too. */
const noScoreFacet = (key: string) =>
  new QueryUnsupported(`this coding.sh-store-clickhouse does not keep scores, so it can't count sessions per ${key}: use the SQLite store`);

/**
 * A `view:<name>` or `sql:<name>` coding.sh did not resolve, or the ids a `sql:<name>` resolved to:
 * saved views and saved SQL queries need the local index, so this plugin keeps neither.
 */
const noRefs = (ref: string) =>
  new QueryUnsupported(
    ref.startsWith("sql:")
      ? `this coding.sh-store-clickhouse keeps no saved SQL queries, so it can't read ${ref}: use the SQLite store`
      : `this coding.sh-store-clickhouse keeps no saved views, so it can't read ${ref}: write the view's query instead`,
  );

/** Throws QueryUnsupported when the query names a key or has:/is: value this plugin has no SQL for. */
export function assertSupported(n: Node): void {
  switch (n.t) {
    case "and":
    case "or":
      return n.items.forEach(assertSupported);
    case "not":
      return assertSupported(n.item);
    case "cmp":
      if (n.key === "score") throw noScores(n.values.length ? "score.<name>" : "has:score.<name>");
      if (n.key === "invariant") throw noScores("invariant:");
      if (!KEYS.has(n.key) || !KEY_SQL[n.key]) throw unknown(n.key);
      return;
    case "has":
    case "is":
      if (n.t === "is" && n.name === "violating") throw noScores("is:violating");
      if (!(n.t === "has" ? HAS : IS)[n.name] || !(n.t === "has" ? HAS_SQL : IS_SQL)[n.name]) throw unknown(`${n.t}:${n.name}`);
      return;
    case "ref":
      throw noRefs(`${n.kind}:${n.name}`);
    case "ids":
      throw noRefs(n.from);
  }
}

/** The array a list-valued key reads: the session's flags, unless the key is named here. */
const MULTI_FROM: Record<string, string> = {
  // An empty array when the session recorded no checkpoint.
  "weights.checkpoint": "JSONExtract(stats, 'weightEdits', 'checkpoints', 'Array(String)')",
  "risk.reason": "JSONExtract(stats, 'contextHygiene', 'riskReasons', 'Array(String)')",
  "proof.lang": "JSONExtract(stats, 'verification', 'proof', 'langs', 'Array(String)')",
};
const multiFrom = (key: string): string => MULTI_FROM[key] ?? "flags";

class Compiler {
  private readonly bind: Bind;
  private readonly events: string;
  constructor(bind: Bind, events: string) {
    this.bind = bind;
    this.events = events;
  }

  private table(name: string): string {
    return this.events.endsWith(".events") ? `${this.events.slice(0, -".events".length)}.${name}` : name;
  }

  private isSql(name: string): string {
    return name === "trial" ? chTrialSql((t) => this.table(t)) : IS_SQL[name]!;
  }

  /** A path value against a full path, as coding.sh's compiler: exact text is case-sensitive, `*` folds ASCII case. */
  private pathSql(v: Value, expr: string): string {
    const { absolute, parts } = pathPattern(v);
    if (v.kind === "glob") {
      const pattern = parts.map(esc).join("%");
      return absolute ? `lower(${expr}) LIKE ${this.bind("String", asciiLower(pattern))}` : `lower(concat('/', ${expr})) LIKE ${this.bind("String", asciiLower(`%/${pattern}`))}`;
    }
    if (absolute) return `${expr} = ${this.bind("String", parts[0]!)}`;
    return `endsWith(concat('/', ${expr}), ${this.bind("String", `/${parts[0]!}`)})`;
  }

  private valueSql(def: KeyDef, c: Cmp, v: Value, expr: string): string {
    if (def.type === "text") {
      if (PATH_KEYS.has(c.key)) return this.pathSql(v, expr);
      const p = def.multi?.prefix ?? "";
      // lower() folds ASCII only, as SQLite's LIKE does.
      if (def.match === "contains") return `lower(${expr}) LIKE ${this.bind("String", asciiLower(`%${likePattern(v)}%`))}`;
      if (v.kind === "glob") return `lower(${expr}) LIKE ${this.bind("String", asciiLower(esc(p) + likePattern(v)))}`;
      return `${expr} = ${this.bind("String", p + v.raw)}`;
    }
    if (def.type === "bool") return `${expr} = ${this.bind("Bool", v.n === 1)}`;
    if (def.type === "time") return `${expr} ${def.bound === "since" ? ">=" : "<"} ${this.bind("Float64", v.n!)}`;
    if (v.kind === "range") return `${expr} BETWEEN ${this.bind("Float64", v.lo!)} AND ${this.bind("Float64", v.hi!)}`;
    return `${expr} ${OPS[c.op]} ${this.bind("Float64", v.n!)}`;
  }

  /** A key clause; `negated` wraps nullable columns so NOT(NULL) reads as true, as in the scan. */
  cmp(c: Cmp, negated: boolean): string {
    const def = KEYS.get(c.key)!;
    if (def.multi) return `arrayExists(f -> ${c.values.map((v) => this.valueSql(def, c, v, "f")).join(" OR ")}, ${multiFrom(c.key)})`;
    const parts = KEY_SQL[c.key]!.flatMap((expr) => c.values.map((v) => this.valueSql(def, c, v, expr)));
    const sql = parts.length === 1 ? parts[0]! : `(${parts.join(" OR ")})`;
    return negated && !NOT_NULL.has(c.key) ? `ifNull(${sql}, 0)` : sql;
  }

  /** Every word is a word, and the last a word prefix, in one event's search text (the store's search()). */
  text(words: string[], at: number): string {
    const terms = likeTerms(words.join(" "));
    if (!terms.length) throw new QueryError("search text has no letters or digits", at, { reason: "bad_value", next: ['quote it as a key value instead, e.g. title:"#42"'] });
    return `id IN (SELECT session_id FROM ${this.events} FINAL WHERE ${termsSql(terms, (v) => this.bind("String", v))})`;
  }

  /** Condition over an events row. */
  event(n: Node, negated = false): string {
    switch (n.t) {
      case "and":
        return `(${n.items.map((x) => this.event(x, negated)).join(" AND ")})`;
      case "or":
        return `(${n.items.map((x) => this.event(x, negated)).join(" OR ")})`;
      case "not":
        return `NOT (${this.event(n.item, !negated)})`;
      case "cmp":
        return this.cmp(n, negated);
      default:
        // levelOf() keeps session clauses and text out of event groups.
        throw new Error(`${n.t} inside an event clause`);
    }
  }

  private exists(n: Node): string {
    return `id IN (SELECT session_id FROM ${this.events} FINAL WHERE ${this.event(n)})`;
  }

  /** Condition over the sessions row. */
  session(n: Node, negated = false): string {
    switch (n.t) {
      case "text":
        return this.text(n.words, n.at);
      case "cmp":
        return KEYS.get(n.key)!.level === "event" ? this.exists(n) : this.cmp(n, negated);
      case "has":
        return HAS_SQL[n.name]!;
      case "is":
        return this.isSql(n.name);
      case "ref":
        throw noRefs(`${n.kind}:${n.name}`);
      case "ids":
        throw noRefs(n.from);
      case "not":
        return levelOf(n.item) === "event" ? `NOT (${this.exists(n.item)})` : `NOT (${this.session(n.item, !negated)})`;
      case "or":
        return levelOf(n) === "event" ? this.exists(n) : `(${n.items.map((x) => this.session(x, negated)).join(" OR ")})`;
      case "and": {
        const together = n.items.filter((x) => x.t !== "not" && levelOf(x) === "event");
        const rest = n.items.filter((x) => !together.includes(x));
        const parts = together.length ? [this.exists(together.length === 1 ? together[0]! : { t: "and", items: together })] : [];
        for (const x of rest) parts.push(this.session(x, negated));
        return `(${parts.join(" AND ")})`;
      }
    }
  }
}

/** The query as a condition over `sessions FINAL`. `events` is the database-qualified events table. */
export function compileWhere(root: Node, bind: Bind, events: string): string {
  assertSupported(root);
  return new Compiler(bind, events).session(root);
}

/** ORDER BY for `sort:` (missing values last), then newest first, then id. */
export function orderBy(sort: { key: string; desc: boolean } | undefined): string {
  if (!sort || sort.key === "started") return `started_at ${sort && !sort.desc ? "ASC" : "DESC"}, id`;
  const expr = KEY_SQL[sort.key]?.[0];
  if (!expr) throw unknown(`sort:${sort.key}`);
  return `isNull(${expr}), ${expr} ${sort.desc ? "DESC" : "ASC"}, started_at DESC, id`;
}

/**
 * A SELECT of one row per value per session (`fv` the value, `sid` the session)
 * for a facet key, over the sessions that `where` ("WHERE …" or "") selects.
 */
export function facetRows(key: string, bind: Bind, sessions: string, events: string, where: string): string {
  if (key.startsWith("score.")) throw noScoreFacet(key);
  const def = KEYS.get(key);
  if (!def || !KEY_SQL[key]) throw unknown(key);
  if (def.multi) {
    const p = def.multi.prefix;
    const from = multiFrom(key);
    const value = p ? `arrayJoin(arrayMap(f -> substring(f, ${p.length + 1}), arrayFilter(f -> f LIKE ${bind("String", `${esc(p)}%`)}, ${from})))` : `arrayJoin(${from})`;
    return `SELECT ${value} AS fv, id AS sid FROM ${sessions} FINAL ${where}`;
  }
  const value = FACET_SQL[key] ?? KEY_SQL[key]![0]!;
  if (def.level === "session") return `SELECT ${value} AS fv, id AS sid FROM ${sessions} FINAL ${where}`;
  return `SELECT ${value} AS fv, session_id AS sid FROM ${events} FINAL WHERE session_id IN (SELECT id FROM ${sessions} FINAL ${where})`;
}
