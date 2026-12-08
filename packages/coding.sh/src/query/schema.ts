// The tables and views a `coding.sh sql` query can read, as `coding.sh sql --schema` prints them
// and the MCP sql tool returns them with `schema: true`.
import { BASE_RELATIONS, DERIVED } from "./relations.ts";
import type { SqlResult } from "./sql.ts";

/** One table or view a query can read. */
export interface Relation {
  name: string;
  type: "table" | "view";
  /** Built from the stored tables for each query (relations.ts), not kept in the index. */
  derived: boolean;
  grain?: string;
  keys?: string[];
  joins?: string[];
  columns: { name: string; type: string; desc?: string }[];
}

/** Where a relation is listed: the join chain first (session, turn, step, call, change), then the rest by name. */
const FIRST = ["sessions", "session_state", "turns", "steps", "llm_calls", "tool_calls", "file_changes", "tests", "subagents", "events"];

/** The line under the schema text. */
export const SCHEMA_FOOTER = "Derived views are built from the stored tables for each query; docs/reference/query.md has their joins and worked queries.";

/** The relations: the index's tables and views from SCHEMA_SQL's rows, and the derived views. */
export function schemaOf(r: SqlResult): Relation[] {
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

/** The schema as text, one relation per block; `name` styles each relation's name. The footer is not included. */
export function schemaLines(relations: Relation[], name: (s: string) => string = (s) => s): string[] {
  const lines: string[] = [];
  for (const rel of relations) {
    lines.push(`${name(rel.name)}  ${rel.derived ? "derived view" : rel.type}`);
    if (rel.grain) lines.push(`  ${rel.grain}. Keys: ${rel.keys!.join(", ")}.`);
    if (rel.joins?.length) lines.push(`  Joins: ${rel.joins.join("; ")}.`);
    const nameWidth = Math.max(...rel.columns.map((x) => x.name.length));
    const typeWidth = Math.max(...rel.columns.map((x) => x.type.length));
    for (const x of rel.columns) lines.push(`    ${x.name.padEnd(nameWidth)}  ${x.type.padEnd(typeWidth)}  ${x.desc ?? ""}`.trimEnd());
    lines.push("");
  }
  return lines;
}
