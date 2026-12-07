// Named queries inside a --where. where.ts parses `view:<name>` as a ref; resolveWhereRefs puts
// the saved view's own query in its place once the store is open. The CLI (resolveWhere in
// src/cli/common.ts), the MCP tools and the viewer call it between parsing and reading, so
// compile.ts and match.ts only see plain clauses (they throw on a ref). A ref kind is one loader
// in LOADERS: a later `sql:<name>` adds its own, and nesting, loops and directives stay shared.
import type { IndexStore } from "../core/types.ts";
import { viewsText } from "./views.ts";
import { hasRefs, parseWhere, QueryError, QueryUnsupported, type Node, type ParseOptions, type Query, type Ref, type RefKind } from "./where.ts";

/** A view may use views, this many deep. */
export const MAX_REF_DEPTH = 8;

/** What the loaders read from the store: a ref kind that needs more adds it here. */
export type RefSource = Pick<IndexStore, "listViews">;

/** The query text a ref names. `at`: where errors point in the caller's text. */
type Loader = (index: RefSource, ref: Ref, at: number) => Promise<string>;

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
};

/**
 * `q` with each `view:<name>` replaced by the view's parsed query; `q` itself when it has none,
 * with no store read. A view at the top level (alone, or a term of the top-level AND) joins its
 * clauses to that AND, so its since: bounds the window, and its sort: and limit: apply unless
 * `q` sets its own (a later view's win over an earlier one's). A view inside parentheses, an OR
 * or a negation must hold no sort: or limit:. Errors are QueryErrors at the outermost ref's
 * offset: an unknown view (reason unknown_view), a loop (ref_cycle, naming the chain), nesting
 * past MAX_REF_DEPTH (ref_too_deep). A store with no saved views throws QueryUnsupported.
 * `opts.now` reads the views' relative times (since:7d) as `q` read its own.
 */
export async function resolveWhereRefs(index: RefSource, q: Query, opts: ParseOptions = {}): Promise<Query> {
  if (!hasRefs(q.root)) return q;
  const parseOpts: ParseOptions = { ...opts, now: opts.now ?? Date.now() };
  const texts = new Map<string, Promise<string>>();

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
