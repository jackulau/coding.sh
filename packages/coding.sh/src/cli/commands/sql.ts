// coding.sh sql "<SELECT …>" [--csv] [--limit N] [--timeout S]
// coding.sh sql --schema [--json]
// coding.sh sql --save <name> "<SELECT …>" | --run <name> [--param K=V …] | --saved | --rm <name>
//
// One read-only query against the SQLite index (src/query/sql.ts has the guards), or with
// --schema the tables and views a query can read. --save keeps a query under a name in the
// index (src/query/saved-sql.ts) and --run runs it again, its :name placeholders bound from
// --param. Other stores get a clear error: query them with their own client.
import { loadConfig } from "../../core/config.ts";
import { csvRow } from "../../query/csv.ts";
import { SCHEMA_SQL } from "../../query/relations.ts";
import { bindParams, getSavedQuery, parseParams, removeSavedQuery, savedQueryStore, saveQuery, SavedQueryError } from "../../query/saved-sql.ts";
import { SCHEMA_FOOTER, schemaLines, schemaOf, type Relation } from "../../query/schema.ts";
import { checkReadOnlySql, refusedWrite, runSql, SqlFailed, SqlRejected, SqlTimeout, type SqlResult } from "../../query/sql.ts";
import { fileUrlPath, parseStoreUrl } from "../../store/factory.ts";
import { positiveInt, UsageError } from "../args.ts";
import { autoIngest, list, oneLine, readIngest, withContext } from "../common.ts";
import { cliCommand } from "../next-steps.ts";
import { ago, CliError, clean, forTerminal } from "../output.ts";
import type { CommandContext } from "../types.ts";

/** Redacts the user:password part of a store URL for messages. */
const safeUrl = (url: string): string => url.replace(/\/\/[^@/]*@/, "//…@");

/** A SavedQueryError as the CLI reports it: an unknown name exits 1, a bad name, query or parameter exits 2. */
export function savedQueryCliError(e: unknown): unknown {
  if (!(e instanceof SavedQueryError)) return e;
  if (e.reason === "unknown_query") return new CliError(e.message, { reason: "not_found", next: ["List the saved queries:", "coding.sh sql --saved"] });
  if (e.reason === "no_saved_queries") return new CliError(e.message, { reason: "unsupported_store", next: ["coding.sh config get store.index shows which store is in use"] });
  const reason = e.reason === "read_only" ? "read_only" : e.reason === "empty_query" || e.reason === "missing_param" ? "missing_value" : "invalid_value";
  return new UsageError(e.message, { reason });
}

/** The modes that replace an inline query; at most one per run. */
const MODES = ["schema", "save", "run", "saved", "rm"] as const;

export async function run(c: CommandContext): Promise<number> {
  const { out } = c;
  const modes = MODES.filter((m) => c.flags[m] !== undefined && c.flags[m] !== false);
  if (modes.length > 1) throw new UsageError(`--${modes[0]} and --${modes[1]} don't go together: pick one`);
  const mode = modes[0];
  const schema = mode === "schema";
  const typed = c.positionals.join(" ").trim();
  if (mode && mode !== "save" && typed) throw new UsageError(mode === "run" ? "--run takes a saved query's name, not a query: coding.sh sql --run <name>" : `--${mode} takes no query`);
  if (mode && mode !== "run" && c.flags.csv === true) throw new UsageError(`--${mode} prints text, or JSON with --json, not CSV`);
  const params = list(c.flags.param);
  if (params.length && mode !== "run") throw new UsageError("--param binds a saved query's :name placeholders: coding.sh sql --run <name> --param <KEY=VALUE>");
  const sql = schema ? SCHEMA_SQL : typed;
  if (mode === "save" && !sql) throw new UsageError("give the query to save, e.g. coding.sh sql --save by-agent \"select agent, count(*) from sessions group by agent\"", { reason: "missing_value" });
  if (!mode && !sql) throw new UsageError("give a query, e.g. coding.sh sql \"select count(*) from sessions\", or list the tables with coding.sh sql --schema");
  // A query typed here (inline, or one to save) is refused before the store opens.
  if (sql) {
    try {
      checkReadOnlySql(sql);
    } catch (e) {
      if (e instanceof SqlRejected) throw new UsageError(e.message, { reason: "read_only" });
      throw e;
    }
  }
  let given: Record<string, string>;
  try {
    given = parseParams(params);
  } catch (e) {
    throw savedQueryCliError(e);
  }
  const limit = positiveInt(c.flags.limit, "limit") ?? 1000;
  const timeout = c.flags.timeout === undefined ? 10 : (c.flags.timeout as number);
  if (typeof timeout !== "number" || !(timeout > 0)) throw new UsageError(`--timeout must be a number of seconds above 0, got ${JSON.stringify(c.flags.timeout)}`);

  const url = loadConfig({ env: c.env }).store.index;
  const { scheme, rest } = parseStoreUrl(url);
  if (scheme !== "sqlite" || rest === ":memory:") {
    throw new CliError(`coding.sh sql reads the SQLite index; this store is ${safeUrl(url)}`, {
      reason: "unsupported_store",
      next: [
        "Export rows from any store instead:",
        "coding.sh export sessions --format csv",
        `Or query the ${scheme} database with its own client and a read-only role.`,
      ],
    });
  }
  const path = fileUrlPath(rest);
  if (mode === "save") return save(c, c.flags.save as string, sql);
  if (mode === "saved") return listSaved(c);
  if (mode === "rm") return rm(c, c.flags.rm as string);
  const name = mode === "run" ? (c.flags.run as string) : undefined;

  let r: SqlResult;
  try {
    r = await withContext(c, async (ctx) => {
      let text = sql;
      let bound: Record<string, string | number> | undefined;
      if (name !== undefined) {
        text = (await getSavedQuery(ctx.index, name)).sql;
        bound = bindParams(text, given);
      }
      if (!schema) await autoIngest(ctx, readIngest(c));
      return runSql(path, text, { limit: schema ? Number.MAX_SAFE_INTEGER : limit, timeoutMs: timeout * 1000, params: bound });
    }, { create: false });
  } catch (e) {
    if (e instanceof SavedQueryError) throw savedQueryCliError(e);
    if (e instanceof SqlTimeout) {
      // The same query and flags with a longer timeout, quoted for the user's shell.
      const again = name === undefined ? ["sql", sql] : ["sql", "--run", name, ...params.flatMap((p) => ["--param", p])];
      if (c.flags.csv === true) again.push("--csv");
      if (c.flags.limit !== undefined) again.push("--limit", String(limit));
      again.push("--timeout", String(Math.max(60, timeout * 2)));
      throw new CliError(e.message, { reason: "timeout", next: ["Narrow the query, or allow longer:", cliCommand(c.env, again)] });
    }
    if (e instanceof SqlFailed) {
      throw refusedWrite(e) ? new UsageError(`${e.message}: coding.sh sql is read-only`, { reason: "read_only" }) : new CliError(`SQLite: ${e.message}`, { reason: "sql_error", next: ["List the tables, views and columns:", "coding.sh sql --schema"] });
    }
    throw e;
  }

  if (schema) {
    printSchema(c, schemaOf(r));
    return 0;
  }
  if (out.json) {
    out.data({ columns: r.columns, rows: r.rows.map((row) => Object.fromEntries(uniqueNames(r.columns).map((k, i) => [k, row[i] ?? null]))), rowCount: r.rows.length, truncated: r.truncated });
    return 0;
  }
  if (c.flags.csv === true) {
    const csv = csvRow(r.columns) + r.rows.map(csvRow).join("");
    process.stdout.write(out.stdoutTTY ? forTerminal(csv) : csv);
  } else if (!r.rows.length) {
    out.note("No rows");
  } else {
    const text = cellText(out.stdoutTTY);
    out.table(r.columns, r.rows.map((row) => row.map(text)));
  }
  if (r.truncated) out.note(`Showing the first ${r.rows.length} rows (--limit raises the cap)`);
  return 0;
}

/** A value as one table cell: one line, cut to 80 characters on a terminal. */
function cellText(tty: boolean): (v: unknown) => string {
  return (v) => {
    const s = v === null || v === undefined ? "" : typeof v === "string" ? v : String(v);
    return tty ? oneLine(clean(s), 80) : clean(s).replace(/[\t\n\r]+/g, " ");
  };
}

async function save(c: CommandContext, name: string, sql: string): Promise<number> {
  const { out } = c;
  return withContext(c, async (ctx) => {
    const r = await saveQuery(ctx.index, name, sql).catch((e) => Promise.reject(savedQueryCliError(e)));
    if (out.json) {
      out.data({ query: r.query, replaced: r.replaced, params: r.params });
      return 0;
    }
    out.ok(r.replaced ? `Replaced saved query ${name}` : `Saved query ${name}`);
    out.next("Run it", ["coding.sh sql --run", name, ...r.params.map((p) => `--param ${p}=<VALUE>`)].join(" "));
    return 0;
  });
}

async function listSaved(c: CommandContext): Promise<number> {
  const { out } = c;
  return withContext(c, async (ctx) => {
    let queries;
    try {
      queries = await savedQueryStore(ctx.index).listSavedQueries();
    } catch (e) {
      throw savedQueryCliError(e);
    }
    if (out.json) {
      out.data({ queries });
      return 0;
    }
    if (!queries.length) {
      out.note("No queries are saved");
      out.next("Save a query you run often", 'coding.sh sql --save <name> "<query>"');
      return 0;
    }
    const text = cellText(out.stdoutTTY);
    out.table(["NAME", "UPDATED", "SQL"], queries.map((q) => [q.name, ago(q.updatedAt), text(q.sql)]));
    return 0;
  }, { create: false });
}

async function rm(c: CommandContext, name: string): Promise<number> {
  const { out } = c;
  return withContext(c, async (ctx) => {
    await removeSavedQuery(ctx.index, name).catch((e) => Promise.reject(savedQueryCliError(e)));
    if (out.json) out.data({ removed: name });
    else out.ok(`Removed saved query ${name}`);
    return 0;
  });
}

function printSchema(c: CommandContext, relations: Relation[]): void {
  const { out } = c;
  if (out.json) {
    out.data({ relations });
    return;
  }
  for (const line of schemaLines(relations, (name) => out.style(name, "bold"))) out.print(line);
  out.dim(SCHEMA_FOOTER);
}

/** Column names as JSON keys: a repeated name gets `:2`, `:3`, … */
function uniqueNames(cols: string[]): string[] {
  const seen = new Map<string, number>();
  return cols.map((c) => {
    const n = (seen.get(c) ?? 0) + 1;
    seen.set(c, n);
    return n === 1 ? c : `${c}:${n}`;
  });
}
