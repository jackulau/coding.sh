// Named queries inside a --where. where.ts parses `view:<name>` and `sql:<name>` as refs;
// resolveWhereRefs puts a saved view's own query in place of the first, and the ids of the sessions
// a saved SQL query returns in place of the second, once the store is open. The CLI (resolveWhere
// in src/cli/common.ts), the MCP tools and the viewer call it between parsing and reading, so
// compile.ts and match.ts only see plain clauses (they throw on a ref). A ref kind is one loader
// in LOADERS; nesting, loops and directives stay shared.
import type { IndexStore } from "../core/types.ts";
import { queryParams, SavedQueryError, savedQueriesText } from "./saved-sql.ts";
import { runSql, SqlFailed, SqlTimeout } from "./sql.ts";
import { viewsText } from "./views.ts";
import { hasRefs, parseWhere, QueryError, QueryUnsupported, type Ids, type Node, type ParseOptions, type Query, type Ref, type RefKind } from "./where.ts";

/** A view may use views, this many deep. */
export const MAX_REF_DEPTH = 8;
/** The most rows a `sql:<name>` query may return. */
export const MAX_SQL_REF_ROWS = 50_000;
/** How long a `sql:<name>` query may run: `coding.sh sql`'s default --timeout. */
export const SQL_REF_TIMEOUT_MS = 10_000;

/**
 * What the loaders read from the store: a ref kind that needs more adds it here. `sql:` runs the
 * saved query on the SQLite index file, so it needs the store's `kind` and `path` (SqliteIndexStore).
 */
export type RefSource = Pick<IndexStore, "listViews" | "listSavedQueries"> & { readonly kind?: string; readonly path?: string };

/** A view's query text, or the ids clause a saved SQL query resolves to. `at`: where errors point in the caller's text. */
type Loader = (index: RefSource, ref: Ref, at: number) => Promise<string | Ids>;

const LOADERS: Record<RefKind, Loader> = {
  view: async (index, ref, at) => {
    if (!index.listViews) throw new QueryUnsupported(`view:${ref.name} reads a saved view, and this store keeps none (saved views need the local index).`);
    const views = await index.listViews();
    const view = views.find((v) => v.name === ref.name);
    if (!view) {
      throw new QueryError(`no view named ${JSON.stringify(ref.name)}. ${viewsText(views)}`, at, {
        reason: "unknown_view",
        next: ["coding.sh views list shows the saved views", "coding.sh views save <name> --where '<query>' saves one"],
      });
    }
    return view.where;
  },
  sql: async (index, ref, at) => {
    const self = `sql:${ref.name}`;
    if (!index.listSavedQueries) throw new QueryUnsupported(`${self} runs a saved SQL query, and this store keeps none (saved queries need the local index).`);
    if (index.kind !== "sqlite" || !index.path || index.path === ":memory:") throw new QueryUnsupported(`${self} runs a saved SQL query, which needs the SQLite index file; this store is ${index.kind ?? "another kind"}.`);
    const queries = await index.listSavedQueries();
    const saved = queries.find((q) => q.name === ref.name);
    if (!saved) {
      throw new QueryError(`no saved query named ${JSON.stringify(ref.name)}. ${savedQueriesText(queries)}`, at, {
        reason: "unknown_query",
        next: ["coding.sh sql --saved lists the saved queries", 'coding.sh sql --save <name> "<SELECT ...>" saves one'],
      });
    }
    let params: string[];
    try {
      params = queryParams(saved.sql);
    } catch (e) {
      if (!(e instanceof SavedQueryError)) throw e;
      if (e.reason === "read_only") throw new QueryError(`${self} is not one read-only query: ${e.message}`, at, { reason: "read_only", next: [`save it again as a SELECT: coding.sh sql --save ${ref.name} "<SELECT ...>"`] });
      params = ["?"];
    }
    if (params.length) {
      throw new QueryError(`${self} takes parameters (${params.map((p) => (p === "?" ? p : `:${p}`)).join(", ")}), and a --where can't give them values`, at, {
        reason: "query_params",
        next: ['save a copy with the values written in: coding.sh sql --save <name> "<SELECT ...>"'],
      });
    }
    let r: Awaited<ReturnType<typeof runSql>>;
    try {
      r = await runSql(index.path, saved.sql, { limit: MAX_SQL_REF_ROWS, timeoutMs: SQL_REF_TIMEOUT_MS });
    } catch (e) {
      if (e instanceof SqlTimeout) throw new QueryError(`${self}: ${e.message}`, at, { reason: "timeout", next: [`narrow the query; coding.sh sql --run ${ref.name} --timeout 60 shows how long it takes`] });
      if (e instanceof SqlFailed) throw new QueryError(`${self}: SQLite: ${e.message}`, at, { reason: "sql_error", next: [`coding.sh sql --run ${ref.name} runs it on its own`, "coding.sh sql --schema lists the tables and columns"] });
      throw e;
    }
    if (r.truncated) {
      throw new QueryError(`${self} returns more than ${MAX_SQL_REF_ROWS.toLocaleString("en-US")} rows, the most a --where reads`, at, {
        reason: "too_many_rows",
        next: ["narrow the query with WHERE, or put the rest of the filter in --where"],
      });
    }
    const column = (name: string): number => r.columns.findIndex((c) => c.toLowerCase() === name);
    const col = column("session_id");
    // A prompt_event_id column picks turns for --grain turn too (turnPicks in where.ts).
    const turnCol = column("prompt_event_id");
    if (col < 0) {
      const next = ["name the column of session ids: SELECT s.id AS session_id ..."];
      if (turnCol >= 0) next.push("to pick turns, return session_id beside prompt_event_id: SELECT session_id, prompt_event_id FROM turns ...");
      throw new QueryError(`${self} returns no session_id column; its columns are ${r.columns.join(", ") || "none"}`, at, { reason: "no_session_id", next });
    }
    // Duplicates and NULLs are fine: each id once, no NULL.
    const ids = new Set<string>();
    const turns = new Set<string>();
    for (const row of r.rows) {
      const v = row[col];
      if (v !== null && v !== undefined && v !== "") ids.add(String(v));
      const p = turnCol >= 0 ? row[turnCol] : null;
      if (p !== null && p !== undefined && p !== "") turns.add(String(p));
    }
    const out: Ids = { t: "ids", ids: [...ids], from: self, at };
    if (turnCol >= 0) out.turns = [...turns];
    return out;
  },
};

/**
 * `q` with each `view:<name>` replaced by the view's parsed query, and each `sql:<name>` by the
 * ids of the sessions the saved query returns (and of the turns, when it returns prompt_event_id
 * too); `q` itself when it has neither, with no store read. A view at the top level (alone, or a term of the top-level AND) joins its clauses to
 * that AND, so its since: bounds the window, and its sort: and limit: apply unless
 * `q` sets its own (a later view's win over an earlier one's). A view inside parentheses, an OR
 * or a negation must hold no sort: or limit:. Errors are QueryErrors at the outermost ref's
 * offset: an unknown view (reason unknown_view), a loop (ref_cycle, naming the chain), nesting
 * past MAX_REF_DEPTH (ref_too_deep). A `sql:` query that is unknown, takes parameters, returns no
 * session_id column or more than MAX_SQL_REF_ROWS rows, fails or runs past SQL_REF_TIMEOUT_MS
 * throws one too. A store with no saved views or queries throws QueryUnsupported.
 * `opts.now` reads the views' relative times (since:7d) as `q` read its own.
 */
export async function resolveWhereRefs(index: RefSource, q: Query, opts: ParseOptions = {}): Promise<Query> {
  if (!hasRefs(q.root)) return q;
  const parseOpts: ParseOptions = { ...opts, now: opts.now ?? Date.now() };
  const texts = new Map<string, Promise<string | Ids>>();

  /** `chain`: the refs being expanded, outermost first. `at`: the outermost one's offset in the caller's text. */
  const query = async (x: Query, chain: readonly string[], at: number | undefined): Promise<Query> => {
    if (!x.root || !hasRefs(x.root)) return x;
    const items: Node[] = [];
    let sort: Query["sort"];
    let limit: number | undefined;
    for (const n of x.root.t === "and" ? x.root.items : [x.root]) {
      if (n.t !== "ref") {
        items.push(await node(n, chain, at));
        continue;
      }
      const v = await load(n, chain, at ?? n.at);
      if (v.root) items.push(...(v.root.t === "and" ? v.root.items : [v.root]));
      if (v.sort) sort = v.sort;
      if (v.limit !== undefined) limit = v.limit;
    }
    const out: Query = {};
    if (items.length) out.root = items.length === 1 ? items[0] : { t: "and", items };
    const s = x.sort ?? sort;
    const l = x.limit ?? limit;
    if (s) out.sort = s;
    if (l !== undefined) out.limit = l;
    return out;
  };

  const node = async (n: Node, chain: readonly string[], at: number | undefined): Promise<Node> => {
    if (!hasRefs(n)) return n;
    if (n.t === "not") return { t: "not", item: await node(n.item, chain, at) };
    if (n.t === "and" || n.t === "or") {
      const items: Node[] = [];
      for (const x of n.items) items.push(await node(x, chain, at));
      return { t: n.t, items };
    }
    if (n.t !== "ref") return n;
    const where = at ?? n.at;
    const v = await load(n, chain, where);
    const self = `${n.kind}:${n.name}`;
    if (v.sort || v.limit !== undefined) {
      throw new QueryError(`${self} holds sort: or limit:, which apply to the whole query, so it can't sit inside parentheses, OR or a negation`, where, { reason: "bad_directive", next: [`put ${self} at the top level`] });
    }
    if (!v.root) throw new QueryError(`${self} has no clauses to match`, where, { reason: "empty_query" });
    return v.root;
  };

  const load = async (ref: Ref, chain: readonly string[], at: number): Promise<Query> => {
    const key = `${ref.kind}:${ref.name}`;
    const path = [...chain, key];
    if (chain.includes(key)) throw new QueryError(`views form a loop: ${path.join(" -> ")}`, at, { reason: "ref_cycle", next: ["edit one of them so the loop ends: coding.sh views save <name> --where '<query>'"] });
    if (chain.length >= MAX_REF_DEPTH) throw new QueryError(`views nest more than ${MAX_REF_DEPTH} deep: ${path.join(" -> ")}`, at, { reason: "ref_too_deep" });
    let text = texts.get(key);
    if (!text) texts.set(key, (text = LOADERS[ref.kind](index, ref, at)));
    const raw = await text;
    // A saved SQL query's ids: they run once, and each place that names them points at its own ref.
    if (typeof raw !== "string") return { root: raw.at === at ? raw : { ...raw, at } };
    let parsed: Query;
    try {
      parsed = parseWhere(raw, parseOpts);
    } catch (e) {
      if (e instanceof QueryError) throw new QueryError(`${key} does not parse: ${e.message}`, at, { reason: e.reason, next: e.next });
      throw e;
    }
    return query(parsed, path, at);
  };

  return query(q, [], undefined);
}
