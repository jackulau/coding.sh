// `--where` (coding.sh's filter language) compiled to Postgres SQL, so
// querySessions and queryFacets run in the database instead of the core's
// in-memory scan. It follows coding.sh's SQLite compiler (src/query/compile.ts)
// clause for clause, with the semantics of its scan (src/query/match.ts): a
// NULL never matches, even under negation; `*` globs and `contains` keys fold
// ASCII case; positive event clauses in one AND group hold for the same event.
//
// Key names map to fixed SQL below. Every user value is a bound $n parameter,
// so no input changes the statement's shape. A key this plugin does not know
// (a newer coding.sh) throws QueryUnsupported instead of guessing.
import { CONTEXT_FLAGS, HAS, IS, KEYS, levelOf, QueryError, QueryUnsupported, searchTerms, type Cmp, type KeyDef, type Node, type Value } from "coding.sh/store";

/** Binds a value and returns its placeholder ($n). */
export type Bind = (v: unknown) => string;

/**
 * to_tsquery input: every term is a word and the last one a word prefix, ANDed
 * (the core store's ftsQuery rule). Terms are letters and digits only (anything
 * else splits them), so user input can never form tsquery operators; the string
 * is still bound as a parameter.
 */
export function tsQuery(text: string): { query: string; terms: string[] } | undefined {
  const terms = searchTerms(text).flatMap((t) => t.match(/[\p{L}\p{N}]+/gu) ?? []);
  if (!terms.length) return undefined;
  return { query: terms.map((t, i) => (i === terms.length - 1 ? `${t}:*` : t)).join(" & "), terms };
}

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** ASCII-only lower case in SQL, as SQLite's LIKE folds (lower() would fold by locale). */
export const lowerSql = (x: string): string => `translate(${x}, '${UPPER}', '${UPPER.toLowerCase()}')`;
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

const esc = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
/** LIKE pattern from a value: its wildcards → %, and %, _ and \ escaped (\ is Postgres's default LIKE escape). A literal star (`\*` in quotes) stays a star. */
function likePattern(v: Value): string {
  return v.kind === "glob" ? (v.parts ?? v.raw.split("*")).map(esc).join("%") : esc(v.raw);
}

/** A JSON number at `path` of a JSON text column, else NULL. */
const jnum = (col: string, path: string) => `(CASE WHEN json_typeof(${col}::json #> '{${path}}') = 'number' THEN (${col}::json #>> '{${path}}')::float8 END)`;
/** A JSON string at `path` of a JSON text column, else NULL. */
const jstr = (col: string, path: string) => `(CASE WHEN json_typeof(${col}::json #> '{${path}}') = 'string' THEN ${col}::json #>> '{${path}}' END)`;
const stat = (path: string) => jnum("s.stats", path);
/** A JSON array at `path` of a JSON text column, else an empty one. */
const jarr = (col: string, path: string) => `(CASE WHEN json_typeof(${col}::json #> '{${path}}') = 'array' THEN ${col}::json #> '{${path}}' ELSE '[]'::json END)`;
/** A repo's name as coding.sh's repoName: the text after the last / or \ (empty after a trailing slash), "tmp" for the macOS temp dir. */
const base = (x: string) => `(CASE WHEN replace(${x}, chr(92), '/') ~ '/var/folders/.*/T$' THEN 'tmp' ELSE regexp_replace(replace(${x}, chr(92), '/'), '^.*/', '') END)`;
/**
 * The repo a session's worktree belongs to, as coding.sh's repoGroup: RepoState.main (`main` of
 * the stored repo JSON), else a worktree path an agent makes (Claude Code `<repo>/.claude/worktrees/<name>`,
 * T3 Code `.t3/worktrees/<repo>/<name>`, Codex `.codex/worktrees/<id>/<repo>`), else the repo root or cwd.
 */
const DIR = "coalesce(s.repo_root, s.cwd)";
const MAIN = jstr("s.repo", "main");
const slashed = (x: string) => `replace(${x}, chr(92), '/')`;
const claudeRepo = (x: string) => `(CASE WHEN ${slashed(x)} ~ '.+/[.]claude/worktrees/.' THEN substr(${x}, 1, strpos(${slashed(x)}, '/.claude/worktrees/') - 1) END)`;
const groupPath = `coalesce(${MAIN}, ${claudeRepo(DIR)})`;
const groupName = `(CASE WHEN ${MAIN} IS NOT NULL THEN ${base(MAIN)} WHEN ${claudeRepo(DIR)} IS NOT NULL THEN ${base(claudeRepo(DIR))} WHEN ${slashed(DIR)} ~ '/[.]t3/worktrees/.+/.' THEN substring(${slashed(DIR)} from '/[.]t3/worktrees/([^/]*)/') WHEN ${slashed(DIR)} ~ '/[.]codex/worktrees/.+/.' THEN substring(${slashed(DIR)} from '/[.]codex/worktrees/[^/]*/([^/]*)') ELSE ${base(DIR)} END)`;
/** A drive letter at the start of path `n`, in the ASCII range from `lo`: C: alone, or before a /. */
const driveAt = (n: string, lo: number) => `(ascii(${n}) BETWEEN ${lo} AND ${lo + 25} AND substr(${n}, 2, 1) = ':' AND (length(${n}) = 2 OR substr(${n}, 3, 1) = '/'))`;
/** coding.sh's pathSpelling: / for every \, and an upper-case drive letter (c:/w is C:/w). */
const spelled = (x: string) => `(CASE WHEN ${driveAt(slashed(x), 97)} THEN chr(ascii(${slashed(x)}) - 32) || substr(${slashed(x)}, 2) ELSE ${slashed(x)} END)`;
/**
 * coding.sh's fullFilePath of `path` and the event's cwd: an absolute path as it is, a relative one
 * (less a leading ./) after the cwd. The subquery spells the path once per row (OFFSET 0 keeps
 * Postgres from inlining it back into every use).
 */
const fullPath = (path: string): string => {
  const rel = "(CASE WHEN left(q.p, 2) = './' THEN substr(q.p, 3) ELSE q.p END)";
  const absolute = `(left(q.p, 1) = '/' OR ${driveAt("q.p", 65)} OR ${driveAt("q.p", 97)})`;
  return `(SELECT CASE WHEN q.p IS NULL OR q.p = '' THEN NULL WHEN ${absolute} THEN q.p WHEN q.c IS NULL OR q.c = '' THEN ${rel} ELSE rtrim(${spelled("q.c")}, '/') || '/' || ${rel} END FROM (SELECT ${spelled("r.p")} AS p, r.c FROM (VALUES (${path}, e.cwd)) AS r(p, c) OFFSET 0) AS q)`;
};
/** Tools that read the one file their input names, and the input fields that name it (coding.sh's FILE_READ_TOOLS, FILE_READ_FIELDS). */
const READ_TOOLS = ["read", "view", "read_file", "readfile", "view_file", "notebookread"];
const READ_FIELDS = ["file_path", "filePath", "path", "absolute_path", "absolutePath", "AbsolutePath", "target_file", "targetFile", "notebook_path"];
const tokens = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"].map((k) => `coalesce(${stat(`usage,${k}`)}, 0)`).join(" + ");

/** SQL over `s` (sessions) or `e` (events) per key; a clause matches when any expression does. List-valued keys (flags, weights.checkpoint) use `f.v`, an item of MULTI_FROM. */
export const KEY_SQL: Record<string, string[]> = {
  // An agent, or the host app that drove the session (Session.host), as in the SQLite store.
  agent: ["s.agent", jstr("s.stats", "host")],
  model: ["s.model"],
  provider: [jstr("s.stats", "provider")],
  launch: [jstr("s.stats", "launch")],
  prompt: [jstr("s.stats", "prompt,name")],
  "prompt.version": [jstr("s.stats", "prompt,version")],
  // A worktree's sessions match its main repo's path and name too.
  repo: ["s.repo_root", groupPath, base(DIR), groupName],
  branch: [jstr("s.repo", "branch")],
  dir: ["s.cwd"],
  title: ["s.title"],
  id: ["s.id"],
  run: ["s.run_id"],
  parent: ["s.parent_session_id"],
  flag: ["f.v"],
  skill: ["f.v"],
  hook: ["f.v"],
  "hook.tokens": [stat("hookContext,tokens")],
  "weights.edits": [stat("weightEdits,events")],
  "weights.changed": [stat("weightEdits,weightsChanged")],
  "weights.checkpoint": ["f.v"],
  since: ["s.started_at"],
  until: ["s.started_at"],
  duration: ["(s.ended_at - s.started_at)"],
  turns: [stat("turns")],
  tools: [stat("toolCalls")],
  "tool.errors": [stat("toolErrors")],
  "llm.errors": [stat("llmErrors,count")],
  files: [stat("filesChanged")],
  events: [stat("events")],
  "tests.passed": [stat("testsPassed")],
  "tests.failed": [stat("testsFailed")],
  risk: [jstr("s.stats", "contextHygiene,supervisionRisk")],
  "risk.reason": ["f.v"],
  "proof.lang": ["f.v"],
  "proof.escapes": [`(CASE WHEN json_typeof(s.stats::json #> '{verification,proof}') = 'object' THEN coalesce(${stat("verification,proof,escapeRemaining")}, 0) END)`],
  "proof.oscillating": [`(CASE WHEN json_typeof(s.stats::json #> '{verification,proof}') = 'object' THEN coalesce(${stat("verification,proof,oscillatingChecks")}, 0) END)`],
  "unverified.edits": [stat("verification,maxUnverifiedEdits")],
  tokens: [`(CASE WHEN json_typeof(s.stats::json -> 'usage') = 'object' THEN ${tokens} END)`],
  "tokens.in": [stat("usage,inputTokens")],
  "tokens.out": [stat("usage,outputTokens")],
  cost: [stat("usage,costUsd")],
  "cache.breaks": [stat("cacheBreaks,count")],
  "cache.lost": [stat("cacheBreaks,lostTokens")],
  "cache.cost": [stat("cacheBreaks,extraUsd")],
  unapproved: [stat("unapprovedActions,count")],
  kind: ["e.kind"],
  tool: ["e.tool"],
  ok: ["e.ok"],
  mcp: [jstr("e.payload", "server")],
  // payload.error of a failed call, the message of an error event, or the output of a failed tool call.
  error: [jstr("e.payload", "error"), `(CASE WHEN e.kind = 'error' THEN ${jstr("e.payload", "message")} END)`, `(CASE WHEN e.kind = 'tool.end' AND e.ok = false THEN ${jstr("e.payload", "output")} END)`],
  "event.duration": ["e.duration_ms"],
  // Read from the session's start event; the SDKs' trace() records its user as userId.
  user: ["user", "userId"].map((f) => `(CASE WHEN e.kind = 'session.start' THEN ${jstr("e.payload", f)} END)`),
  env: [`(CASE WHEN e.kind = 'session.start' THEN ${jstr("e.payload", "environment")} END)`],
  release: [`(CASE WHEN e.kind = 'session.start' THEN ${jstr("e.payload", "release")} END)`],
  // Full paths, compared by pathSql: a file change's path or where it moved the file, and the file a read tool read.
  file: ["path", "movedTo"].map((f) => `(CASE WHEN e.kind = 'file.change' THEN ${fullPath(jstr("e.payload", f))} END)`),
  "file.read": [`(CASE WHEN e.kind = 'tool.start' AND ${lowerSql("e.tool")} IN (${READ_TOOLS.map((t) => `'${t}'`).join(", ")}) THEN ${fullPath(`coalesce(${READ_FIELDS.map((f) => jstr("e.payload", `input,${f}`)).join(", ")})`)} END)`],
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

/** has:/is: over `s`; never NULL. */
export const HAS_SQL: Record<string, string> = {
  tests: "((s.stats::json -> 'testsPassed') IS NOT NULL OR (s.stats::json -> 'testsFailed') IS NOT NULL)",
  cost: "(coalesce(json_typeof(s.stats::json #> '{usage,costUsd}'), '') = 'number')",
  repo: "(s.repo_root IS NOT NULL)",
  error: `(coalesce(${stat("toolErrors")}, 0) > 0 OR coalesce(${stat("llmErrors,count")}, 0) > 0)`,
  title: "(s.title IS NOT NULL AND s.title <> '')",
};
/** Postgres boolean expression for whether a session row (`p` = `"s."` or `""`) is an eval/exp/bench trial. Never NULL. */
export function pgTrialSql(t: (table: string) => string, p = ""): string {
  return `(EXISTS (SELECT 1 FROM json_array_elements_text(${p}flags::json) AS f(v) WHERE f.v = 'run:trial') OR (${p}run_id IS NOT NULL AND (${p}run_id IN (SELECT id FROM ${t("runs")}) OR ${p}run_id IN (SELECT id FROM ${t("experiments")}) OR ${p}run_id LIKE 'bench\\_%' ESCAPE '\\')))`;
}

/** The context flags as an SQL list: like tags, they are not failures, so `is:flagged` skips them. */
const CONTEXT_SQL = CONTEXT_FLAGS.map((f) => `'${f.replaceAll("'", "''")}'`).join(", ");
export const IS_SQL: Record<string, string> = {
  root: "(s.parent_session_id IS NULL)",
  child: "(s.parent_session_id IS NOT NULL)",
  flagged: `EXISTS (SELECT 1 FROM json_array_elements_text(s.flags::json) AS f(v) WHERE strpos(f.v, ':') = 0${CONTEXT_SQL ? ` AND f.v NOT IN (${CONTEXT_SQL})` : ""})`,
  run: "(s.run_id IS NOT NULL)",
  trial: pgTrialSql((table) => table, "s."),
  ended: "(s.ended_at IS NOT NULL)",
};

/** Keys whose SQL expression in KEY_SQL is guaranteed non-NULL (derived locally so plugin SQL cannot drift from coding.sh/store). */
const NOT_NULL = new Set(["id", "since", "until", "kind"]);

const OPS: Record<string, string> = { ">": ">", ">=": ">=", "<": "<", "<=": "<=", ":": "=" };

const unknown = (what: string) =>
  new QueryUnsupported(`this coding.sh-store-postgres can't filter on ${what}: upgrade coding.sh-store-postgres to match coding.sh, or drop that clause`);

/** Score filters read the scores table, which this plugin does not keep. */
const noScores = (what: string) =>
  new QueryUnsupported(`this coding.sh-store-postgres does not keep scores, so it can't filter on ${what}: drop that clause or use the SQLite store`);

/** A score facet (`--facets score.<name>`) counts the scores table too. */
const noScoreFacet = (key: string) =>
  new QueryUnsupported(`this coding.sh-store-postgres does not keep scores, so it can't count sessions per ${key}: use the SQLite store`);

/**
 * A `view:<name>` or `sql:<name>` coding.sh did not resolve, or the ids a `sql:<name>` resolved to:
 * saved views and saved SQL queries need the local index, so this plugin keeps neither.
 */
const noRefs = (ref: string) =>
  new QueryUnsupported(
    ref.startsWith("sql:")
      ? `this coding.sh-store-postgres keeps no saved SQL queries, so it can't read ${ref}: use the SQLite store`
      : `this coding.sh-store-postgres keeps no saved views, so it can't read ${ref}: write the view's query instead`,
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

/** The JSON array a list-valued key reads, one row per item: the session's flags, unless the key is named here. */
const MULTI_FROM: Record<string, string> = {
  "weights.checkpoint": jarr("s.stats", "weightEdits,checkpoints"),
  "risk.reason": jarr("s.stats", "contextHygiene,riskReasons"),
  "proof.lang": jarr("s.stats", "verification,proof,langs"),
};
const multiFrom = (key: string): string => MULTI_FROM[key] ?? "s.flags::json";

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
    return name === "trial" ? pgTrialSql((t) => this.table(t), "s.") : IS_SQL[name]!;
  }

  /** A path value against a full path, as coding.sh's compiler: exact text is case-sensitive, `*` folds ASCII case. */
  private pathSql(v: Value, expr: string): string {
    const { absolute, parts } = pathPattern(v);
    if (v.kind === "glob") {
      const pattern = parts.map(esc).join("%");
      return absolute ? `${lowerSql(expr)} LIKE ${this.bind(asciiLower(pattern))}` : `${lowerSql(`('/' || ${expr})`)} LIKE ${this.bind(asciiLower(`%/${pattern}`))}`;
    }
    if (absolute) return `${expr} = ${this.bind(parts[0]!)}`;
    return `('/' || ${expr}) LIKE ${this.bind(`%${esc(`/${parts[0]!}`)}`)}`;
  }

  private valueSql(def: KeyDef, c: Cmp, v: Value, expr: string): string {
    if (def.type === "text") {
      if (PATH_KEYS.has(c.key)) return this.pathSql(v, expr);
      const p = def.multi?.prefix ?? "";
      if (def.match === "contains") return `${lowerSql(expr)} LIKE ${this.bind(asciiLower(`%${likePattern(v)}%`))}`;
      if (v.kind === "glob") return `${lowerSql(expr)} LIKE ${this.bind(asciiLower(esc(p) + likePattern(v)))}`;
      return `${expr} = ${this.bind(p + v.raw)}`;
    }
    if (def.type === "bool") return `${expr} = ${this.bind(v.n === 1)}`;
    if (def.type === "time") return `${expr} ${def.bound === "since" ? ">=" : "<"} ${this.bind(v.n!)}`;
    if (v.kind === "range") return `${expr} BETWEEN ${this.bind(v.lo!)} AND ${this.bind(v.hi!)}`;
    return `${expr} ${OPS[c.op]} ${this.bind(v.n!)}`;
  }

  /** A key clause; `negated` wraps nullable columns so NOT(NULL) reads as true, as in the scan. */
  cmp(c: Cmp, negated: boolean): string {
    const def = KEYS.get(c.key)!;
    if (def.multi) {
      const any = c.values.map((v) => this.valueSql(def, c, v, "f.v")).join(" OR ");
      return `EXISTS (SELECT 1 FROM json_array_elements_text(${multiFrom(c.key)}) AS f(v) WHERE ${any})`;
    }
    const parts = KEY_SQL[c.key]!.flatMap((expr) => c.values.map((v) => this.valueSql(def, c, v, expr)));
    const sql = parts.length === 1 ? parts[0]! : `(${parts.join(" OR ")})`;
    return negated && !NOT_NULL.has(c.key) ? `coalesce(${sql}, false)` : sql;
  }

  text(words: string[], at: number): string {
    const tq = tsQuery(words.join(" "));
    if (!tq) throw new QueryError("search text has no letters or digits", at, { reason: "bad_value", next: ['quote it as a key value instead, e.g. title:"#42"'] });
    return `s.id IN (SELECT e.session_id FROM ${this.events} e WHERE e.tsv @@ to_tsquery('simple', ${this.bind(tq.query)}))`;
  }

  /** Condition over `e` (and `s`), inside an EXISTS over the session's events. */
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
      case "has":
        return HAS_SQL[n.name]!;
      case "is":
        return this.isSql(n.name);
      case "ref":
        throw noRefs(`${n.kind}:${n.name}`);
      case "ids":
        throw noRefs(n.from);
      case "text":
        // levelOf() keeps text out of event groups; it is matched per session.
        throw new Error("text inside an event clause");
    }
  }

  private exists(n: Node): string {
    return `EXISTS (SELECT 1 FROM ${this.events} e WHERE e.session_id = s.id AND ${this.event(n)})`;
  }

  /** Condition over `s`. */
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
        return levelOf(n.item) === "event" ? `NOT ${this.exists(n.item)}` : `NOT (${this.session(n.item, !negated)})`;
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

/** The query as a condition over `sessions s`. `events` is the schema-qualified events table. */
export function compileWhere(root: Node, bind: Bind, events: string): string {
  assertSupported(root);
  return new Compiler(bind, events).session(root);
}

/** ORDER BY for `sort:` (missing values last), then newest first, then id. */
export function orderBy(sort: { key: string; desc: boolean } | undefined): string {
  if (!sort || sort.key === "started") return `s.started_at ${sort && !sort.desc ? "ASC" : "DESC"}, s.id`;
  const expr = KEY_SQL[sort.key]?.[0];
  if (!expr) throw unknown(`sort:${sort.key}`);
  return `(${expr}) IS NULL, (${expr}) ${sort.desc ? "DESC" : "ASC"}, s.started_at DESC, s.id`;
}

/**
 * Facet value and FROM clause for a key: one row per value per session (`s.id`
 * names the session). `where` is an extra condition for prefixed flags (skill:).
 */
export function facetSource(key: string, bind: Bind, sessions: string, events: string): { value: string; from: string; where?: string } {
  if (key.startsWith("score.")) throw noScoreFacet(key);
  const def = KEYS.get(key);
  if (!def || !KEY_SQL[key]) throw unknown(key);
  if (def.multi) {
    const from = `${sessions} s CROSS JOIN LATERAL json_array_elements_text(${multiFrom(key)}) AS ff(v)`;
    const p = def.multi.prefix;
    if (!p) return { value: "ff.v", from };
    return { value: `substr(ff.v, ${p.length + 1})`, from, where: `ff.v LIKE ${bind(`${esc(p)}%`)}` };
  }
  const value = FACET_SQL[key] ?? KEY_SQL[key]![0]!;
  return def.level === "event" ? { value, from: `${events} e JOIN ${sessions} s ON s.id = e.session_id` } : { value, from: `${sessions} s` };
}
