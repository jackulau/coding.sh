// Saved SQL queries: one read-only query kept under a name in the index (IndexStore.putSavedQuery,
// listSavedQueries, deleteSavedQuery), run again with `sql --run <name>`. Its :name placeholders
// get values from --param at run time, bound by SQLite (src/query/sql.ts), never spliced into the text.
import type { IndexStore, SavedQuery } from "../core/types.ts";
import { checkReadOnlySql, SqlRejected, sqlParams } from "./sql.ts";
import { VIEW_NAME_RE } from "./views.ts";

export const NO_SAVED_QUERIES = "saved queries need the local index (this store has none)";

/** A parameter's name after the colon, as --param takes it. */
const PARAM_NAME_RE = /^[A-Za-z0-9_]+$/;

/** Why a query could not be saved, run or removed. */
export class SavedQueryError extends Error {
  readonly reason: "bad_name" | "empty_query" | "read_only" | "bad_param" | "missing_param" | "unknown_param" | "unknown_query" | "no_saved_queries";
  constructor(reason: SavedQueryError["reason"], message: string) {
    super(message);
    this.name = "SavedQueryError";
    this.reason = reason;
  }
}

type QueryStore = Required<Pick<IndexStore, "putSavedQuery" | "listSavedQueries" | "deleteSavedQuery">>;

/** The store's saved query methods, or a SavedQueryError when it has none (the postgres and clickhouse plugins). */
export function savedQueryStore(index: IndexStore): QueryStore {
  if (!index.putSavedQuery || !index.listSavedQueries || !index.deleteSavedQuery) throw new SavedQueryError("no_saved_queries", NO_SAVED_QUERIES);
  return { putSavedQuery: index.putSavedQuery.bind(index), listSavedQueries: index.listSavedQueries.bind(index), deleteSavedQuery: index.deleteSavedQuery.bind(index) };
}

export function checkQueryName(name: unknown): string {
  if (typeof name !== "string" || !VIEW_NAME_RE.test(name)) {
    throw new SavedQueryError("bad_name", `saved query names are 1 to 64 letters, digits, '-', '_' and '.', got ${JSON.stringify(name)}`);
  }
  return name;
}

/** "Saved queries: a, b." or "No queries are saved." */
export function savedQueriesText(queries: readonly SavedQuery[]): string {
  return queries.length ? `Saved queries: ${queries.map((q) => q.name).join(", ")}.` : "No queries are saved.";
}

/**
 * The names of the query's :name parameters, without the colon, each once. Throws a SavedQueryError
 * when the query is not one read-only statement, or when it has a ?, @name or $name parameter:
 * --param binds by name, so those would run as NULL.
 */
export function queryParams(sql: string): string[] {
  let params: string[];
  try {
    checkReadOnlySql(sql);
    params = sqlParams(sql);
  } catch (e) {
    if (e instanceof SqlRejected) throw new SavedQueryError("read_only", e.message);
    throw e;
  }
  const other = params.filter((p) => !p.startsWith(":"));
  if (other.length) throw new SavedQueryError("bad_param", `name each parameter with a colon, e.g. :session; found ${other.join(", ")}`);
  return params.map((p) => p.slice(1));
}

/**
 * Saves `sql` as `name`, replacing a query of that name (it keeps its createdAt). The query must
 * pass the read-only check `sql` applies to an inline query; nothing is written when it does not.
 */
export async function saveQuery(index: IndexStore, name: string, sql: string, now = Date.now()): Promise<{ query: SavedQuery; replaced: boolean; params: string[] }> {
  const store = savedQueryStore(index);
  checkQueryName(name);
  const text = sql.trim();
  if (!text) throw new SavedQueryError("empty_query", "a saved query needs a SELECT or WITH statement");
  const params = queryParams(text);
  const old = (await store.listSavedQueries()).find((q) => q.name === name);
  const query: SavedQuery = { name, sql: text, createdAt: old?.createdAt ?? now, updatedAt: now };
  await store.putSavedQuery(query);
  return { query, replaced: old !== undefined, params };
}

/** The query named `name`; a SavedQueryError naming the saved queries when there is none. */
export async function getSavedQuery(index: IndexStore, name: string): Promise<SavedQuery> {
  const queries = await savedQueryStore(index).listSavedQueries();
  const q = queries.find((x) => x.name === name);
  if (!q) throw new SavedQueryError("unknown_query", `No saved query named ${JSON.stringify(name)}. ${savedQueriesText(queries)}`);
  return q;
}

/** Removes the query; a SavedQueryError naming the saved queries when there is none. */
export async function removeSavedQuery(index: IndexStore, name: string): Promise<void> {
  const store = savedQueryStore(index);
  if (await store.deleteSavedQuery(name)) return;
  throw new SavedQueryError("unknown_query", `No saved query named ${JSON.stringify(name)}. ${savedQueriesText(await store.listSavedQueries())}`);
}

/** --param values, `KEY=VALUE` each, by key. The value may hold '=' and may be empty. */
export function parseParams(raw: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of raw) {
    const eq = p.indexOf("=");
    const key = eq < 0 ? p : p.slice(0, eq);
    const k = key.startsWith(":") ? key.slice(1) : key;
    if (eq < 0 || !PARAM_NAME_RE.test(k)) throw new SavedQueryError("bad_param", `--param takes KEY=VALUE, e.g. --param session=abc; got ${JSON.stringify(p)}`);
    if (Object.hasOwn(out, k)) throw new SavedQueryError("bad_param", `--param ${k} is given twice`);
    out[k] = p.slice(eq + 1);
  }
  return out;
}

/** A plain decimal number binds as a number, so count(*) > :n compares numbers; anything else binds as text. */
function bindValue(v: string): string | number {
  if (!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(v)) return v;
  const n = Number(v);
  return Number.isInteger(n) && !Number.isSafeInteger(n) ? v : n;
}

/**
 * The values for `sql`'s parameters, keyed as SQLite binds them (`:session`). Every parameter
 * needs a value and every value a parameter: a SavedQueryError names what is missing or unknown.
 */
export function bindParams(sql: string, given: Readonly<Record<string, string>>): Record<string, string | number> {
  const names = queryParams(sql);
  const missing = names.filter((n) => !Object.hasOwn(given, n));
  const takes = names.length ? `it takes ${names.map((n) => `:${n}`).join(", ")}` : "it takes none";
  if (missing.length) throw new SavedQueryError("missing_param", `missing ${missing.map((n) => `--param ${n}=<VALUE>`).join(", ")}: ${takes}`);
  const unknown = Object.keys(given).filter((k) => !names.includes(k));
  if (unknown.length) throw new SavedQueryError("unknown_param", `the query has no parameter ${unknown.map((k) => `:${k}`).join(", ")}: ${takes}`);
  return Object.fromEntries(names.map((n) => [`:${n}`, bindValue(given[n]!)]));
}
