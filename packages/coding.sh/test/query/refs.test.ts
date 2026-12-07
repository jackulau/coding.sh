// resolveWhereRefs: view:<name> in a --where becomes the saved view's query, on the memory store.
// Views inside views, loops, a missing view, directives, and a query with no ref left alone.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_REF_DEPTH, resolveWhereRefs, type RefSource } from "../../src/query/refs.ts";
import { parseWhere, printWhere, QueryError, QueryUnsupported, timeBounds, type Query } from "../../src/query/where.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { T0 } from "./_seed.ts";

const NOW = T0 + 3 * 86_400_000;

async function store(views: Record<string, string>): Promise<MemoryIndexStore> {
  const s = new MemoryIndexStore();
  for (const [name, where] of Object.entries(views)) await s.putView({ name, where, createdAt: 1, updatedAt: 1 });
  return s;
}

const resolve = (s: RefSource, q: string): Promise<Query> => resolveWhereRefs(s, parseWhere(q, { now: NOW }), { now: NOW });
const printed = async (s: RefSource, q: string): Promise<string> => printWhere(await resolve(s, q));

describe("resolveWhereRefs", () => {
  test("a view becomes its query, joined with the other terms", async () => {
    const s = await store({ "red-tests": "tool:Bash ok:false", wide: "agent:codex OR agent:gemini" });
    assert.equal(await printed(s, "view:red-tests"), "tool:Bash ok:false");
    assert.equal(await printed(s, "view:red-tests since:7d"), "tool:Bash ok:false since:7d");
    assert.equal(await printed(s, "agent:codex view:red-tests"), "agent:codex tool:Bash ok:false");
    // A view with an OR keeps it as one group beside the other terms.
    assert.equal(await printed(s, "view:wide -flag:x"), "(agent:codex OR agent:gemini) -flag:x");
    // Inside an OR or a negation, the view is one group (AND binds tighter than OR, so it prints bare).
    const or = await resolve(s, "view:red-tests OR agent:gemini");
    assert.equal(printWhere(or), "tool:Bash ok:false OR agent:gemini");
    assert.deepEqual(or.root?.t === "or" && or.root.items.map((n) => n.t), ["and", "cmp"]);
    assert.equal(await printed(s, "-view:red-tests"), "-(tool:Bash ok:false)");
  });

  test("a view's since: and until: reach the time window, as the query's own do", async () => {
    const s = await store({ week: "since:7d agent:codex" });
    const q = await resolve(s, "view:week tool:Bash");
    assert.equal(q.root?.t, "and");
    assert.equal(printWhere(q), "since:7d agent:codex tool:Bash");
    assert.deepEqual(timeBounds(q), timeBounds(parseWhere("since:7d", { now: NOW })));
    assert.equal(timeBounds(q).since, NOW - 7 * 86_400_000);
  });

  test("a view inside a view", async () => {
    const s = await store({ codex: "agent:codex", "red-codex": "view:codex ok:false", top: "view:red-codex sort:-cost" });
    assert.equal(await printed(s, "view:red-codex since:2d"), "agent:codex ok:false since:2d");
    assert.equal(await printed(s, "view:top"), "agent:codex ok:false sort:-cost");
    // The same view twice is not a loop.
    assert.equal(await printed(s, "view:codex OR view:red-codex"), "agent:codex OR agent:codex ok:false");
  });

  test("a loop is refused, and the error names the chain", async () => {
    const s = await store({ a: "view:b agent:codex", b: "tool:Bash view:c", c: "view:a", self: "view:self" });
    await assert.rejects(resolve(s, "agent:x view:a"), (e: unknown) => {
      assert.ok(e instanceof QueryError);
      assert.equal(e.reason, "ref_cycle");
      assert.equal(e.message, "views form a loop: view:a -> view:b -> view:c -> view:a");
      // The error points at the view the query names, not into another view's text.
      assert.equal(e.offset, 8);
      return true;
    });
    await assert.rejects(resolve(s, "view:self"), (e: unknown) => e instanceof QueryError && e.message === "views form a loop: view:self -> view:self");
  });

  test(`views nest at most ${MAX_REF_DEPTH} deep`, async () => {
    const chain: Record<string, string> = {};
    for (let i = 0; i < MAX_REF_DEPTH + 1; i++) chain[`v${i}`] = i === MAX_REF_DEPTH ? "agent:codex" : `view:v${i + 1}`;
    const s = await store(chain);
    assert.equal(await printed(s, `view:v1`), "agent:codex");
    await assert.rejects(resolve(s, "view:v0"), (e: unknown) => e instanceof QueryError && e.reason === "ref_too_deep");
  });

  test("a missing view is an error that names coding.sh views and the views that exist", async () => {
    const s = await store({ keep: "agent:codex" });
    await assert.rejects(resolve(s, "agent:codex view:nope"), (e: unknown) => {
      assert.ok(e instanceof QueryError);
      assert.equal(e.reason, "unknown_view");
      assert.equal(e.offset, 12);
      assert.equal(e.message, 'no view named "nope". Saved views: keep.');
      assert.ok(e.next.some((n) => n.startsWith("coding.sh views list")), e.next.join("; "));
      return true;
    });
    // A missing view deeper down points at the view the query names.
    await store({}).then((empty) => assert.rejects(resolve(empty, "view:x"), (e: unknown) => e instanceof QueryError && /No views are saved\./.test(e.message)));
    await s.putView({ name: "outer", where: "view:gone", createdAt: 1, updatedAt: 1 });
    await assert.rejects(resolve(s, "tool:Bash view:outer"), (e: unknown) => e instanceof QueryError && e.reason === "unknown_view" && e.offset === 10 && /"gone"/.test(e.message));
  });

  test("a view that holds sort: or limit: is refused inside an OR, a negation or parentheses", async () => {
    const s = await store({ top: "agent:codex sort:-cost limit:5", plain: "agent:codex" });
    for (const [q, at] of [["view:top OR agent:gemini", 0], ["agent:gemini OR view:top", 16], ["-view:top", 1], ["tool:Bash (view:top OR agent:x)", 11], ["(view:top tool:Bash) agent:x", 1]] as const) {
      await assert.rejects(resolve(s, q), (e: unknown) => e instanceof QueryError && e.reason === "bad_directive" && e.offset === at && /can't sit inside parentheses, OR or a negation/.test(e.message), q);
    }
    // At the top level its sort: and limit: apply, and the query's own win.
    const top = await resolve(s, "view:top tool:Bash");
    assert.deepEqual([top.sort, top.limit], [{ key: "cost", desc: true }, 5]);
    const own = await resolve(s, "view:top limit:2 sort:turns");
    assert.deepEqual([own.sort, own.limit], [{ key: "turns", desc: false }, 2]);
    // A view without directives is fine anywhere.
    assert.equal(await printed(s, "-view:plain OR tool:Bash"), "-agent:codex OR tool:Bash");
  });

  test("a saved view that no longer parses names the view", async () => {
    const s = await store({ old: "agent:(" });
    await assert.rejects(resolve(s, "view:old"), (e: unknown) => e instanceof QueryError && /^view:old does not parse: /.test(e.message) && e.offset === 0);
  });

  test("a query with no ref is returned as it is, without reading the store", async () => {
    const untouched: RefSource = { listViews: async () => assert.fail("read the store") };
    const q = parseWhere("agent:codex since:7d", { now: NOW });
    assert.equal(await resolveWhereRefs(untouched, q), q);
    const empty: Query = {};
    assert.equal(await resolveWhereRefs(untouched, empty), empty);
  });

  test("a store that keeps no views refuses view: as unsupported_store", async () => {
    // A plugin store: no listViews.
    const plugin: RefSource = {};
    await assert.rejects(resolve(plugin, "view:x"), (e: unknown) => e instanceof QueryUnsupported && e.reason === "unsupported_store" && /saved views need the local index/.test(e.message));
  });
});
