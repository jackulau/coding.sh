// coding.sh sql "<SELECT …>" [--csv] [--limit N] [--timeout S]
// coding.sh sql --schema [--json]
//
// One read-only query against the SQLite index (src/query/sql.ts has the guards), or with
// --schema the tables and views a query can read. Other stores get a clear error: query
// them with their own client.
import { loadConfig } from "../../core/config.ts";
import { csvRow } from "../../query/csv.ts";
import { BASE_RELATIONS, DERIVED, SCHEMA_SQL } from "../../query/relations.ts";
import { checkReadOnlySql, runSql, SqlFailed, SqlRejected, SqlTimeout, type SqlResult } from "../../query/sql.ts";
import { fileUrlPath, parseStoreUrl } from "../../store/factory.ts";
import { positiveInt, UsageError } from "../args.ts";
import { autoIngest, oneLine, readIngest, withContext } from "../common.ts";
import { CliError, clean, forTerminal } from "../output.ts";
import type { CommandContext } from "../types.ts";

/** Redacts the user:password part of a store URL for messages. */
const safeUrl = (url: string): string => url.replace(/\/\/[^@/]*@/, "//…@");

export async function run(c: CommandContext): Promise<number> {
  const { out } = c;
  const schema = c.flags.schema === true;
  const sql = schema ? SCHEMA_SQL : c.positionals.join(" ").trim();
  if (schema && c.positionals.join("").trim()) throw new UsageError("--schema takes no query");
  if (schema && c.flags.csv === true) throw new UsageError("--schema prints text, or JSON with --json, not CSV");
  if (!sql) throw new UsageError("give a query, e.g. coding.sh sql \"select count(*) from sessions\", or list the tables with coding.sh sql --schema");
  try {
    checkReadOnlySql(sql);
  } catch (e) {
    if (e instanceof SqlRejected) throw new UsageError(e.message, { reason: "read_only" });
    throw e;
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

  let r: SqlResult;
  try {
    r = await withContext(c, async (ctx) => {
      if (!schema) await autoIngest(ctx, readIngest(c));
      return runSql(path, sql, { limit: schema ? Number.MAX_SAFE_INTEGER : limit, timeoutMs: timeout * 1000 });
    }, { create: false });
  } catch (e) {
    if (e instanceof SqlTimeout) throw new CliError(e.message, { reason: "timeout", next: ["Narrow the query, or allow longer:", "coding.sh sql --timeout 60 \"…\""] });
    if (e instanceof SqlFailed) {
      const write = /readonly|read-only|query_only|not authorized|because it is a view/i.test(e.message);
      throw write ? new UsageError(`${e.message}: coding.sh sql is read-only`, { reason: "read_only" }) : new CliError(`SQLite: ${e.message}`, { reason: "sql_error", next: ["List the tables, views and columns:", "coding.sh sql --schema"] });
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
    const tty = out.stdoutTTY;
    const text = (v: unknown): string => {
      const s = v === null || v === undefined ? "" : typeof v === "string" ? v : String(v);
      return tty ? oneLine(clean(s), 80) : clean(s).replace(/[\t\n\r]+/g, " ");
    };
    out.table(r.columns, r.rows.map((row) => row.map(text)));
  }
  if (r.truncated) out.note(`Showing the first ${r.rows.length} rows (--limit raises the cap)`);
  return 0;
}

/** One table or view a query can read, as `--schema` prints it. */
interface Relation {
  name: string;
  type: "table" | "view";
  /** Built from events for each query (relations.ts), not kept in the index. */
  derived: boolean;
  grain?: string;
  keys?: string[];
  joins?: string[];
  columns: { name: string; type: string; desc?: string }[];
}

/** Where a relation is listed: the join chain first (session, turn, step, call, change), then the rest by name. */
const FIRST = ["sessions", "session_state", "turns", "steps", "llm_calls", "tool_calls", "file_changes", "tests", "subagents", "events"];

/** The relations: the index's tables and views from SCHEMA_SQL's rows, and the derived views. */
function schemaOf(r: SqlResult): Relation[] {
  const byName = new Map<string, Relation>();
  for (const [name, type, column, columnType] of r.rows as [string, string, string, string][]) {
    let rel = byName.get(name);
    if (!rel) {
      // A table with no entry in BASE_RELATIONS (one a newer index added) has no grain or keys; JSON leaves them out.
      const meta = BASE_RELATIONS[name];
      rel = { name, type: type === "view" ? "view" : "table", derived: false, grain: meta?.grain, keys: meta?.keys.slice(), columns: [] };
      byName.set(name, rel);
    }
    rel.columns.push({ name: column, type: columnType ?? "" });
  }
  for (const d of DERIVED) {
    byName.set(d.name, { name: d.name, type: "view", derived: true, grain: d.grain, keys: [...d.keys], joins: [...d.joins], columns: d.columns.map((x) => ({ ...x })) });
  }
  const rank = (name: string): number => (FIRST.includes(name) ? FIRST.indexOf(name) : FIRST.length);
  return [...byName.values()].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

function printSchema(c: CommandContext, relations: Relation[]): void {
  const { out } = c;
  if (out.json) {
    out.data({ relations });
    return;
  }
  for (const rel of relations) {
    out.print(`${out.style(rel.name, "bold")}  ${rel.derived ? "derived view" : rel.type}`);
    if (rel.grain) out.print(`  ${rel.grain}. Keys: ${rel.keys!.join(", ")}.`);
    if (rel.joins?.length) out.print(`  Joins: ${rel.joins.join("; ")}.`);
    const nameWidth = Math.max(...rel.columns.map((x) => x.name.length));
    const typeWidth = Math.max(...rel.columns.map((x) => x.type.length));
    for (const x of rel.columns) out.print(`    ${x.name.padEnd(nameWidth)}  ${x.type.padEnd(typeWidth)}  ${x.desc ?? ""}`.trimEnd());
    out.print();
  }
  out.dim("Derived views are built from events for each query; docs/reference/query.md has their joins and worked queries.");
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
