// The viewer's Run tree pages a fan-out's nodes. /api/sessions/<id>/tree sent every node of the
// tree in one reply: 1.54 MB for an orchestrator with 4,000 subagents. It now sends 500 nodes in
// tree order, with nextCursor and truncated, and the totals and worst node of the whole tree. The
// page's "Load more" appends the next page, so every node can still be reached. Opened from a
// subagent past the first page, the reply pins that subagent's row, and the page shows it at once.
// A running run can shift the offsets between pages; the page never draws a row twice.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { startViewer, type Viewer } from "../../src/viewer/server.ts";
import { findChrome, launchBrowser, type Browser, type Page } from "./browser.ts";
import { FakeBlobs, session } from "./fakes.ts";

const chrome = findChrome();
if (!chrome && process.env.GITHUB_ACTIONS) throw new Error("no Chrome found on CI; set CODING_SH_TEST_CHROME");

const ROOT = "rtp-root";
const WORKERS = 700;
/** Every third worker has two subagents of its own. */
const nested = (i: number): boolean => i % 3 === 0;
const WORST = `rtp-w${WORKERS - 1}`;
const WORST_TITLE = "The last worker, which tampered with a test";
/** A subagent of the last worker: far past the first page, as is its parent. */
const DEEP_PARENT = `rtp-w${WORKERS - 1}`;
const DEEP = `${DEEP_PARENT}:b`;

/** Node ids in tree order (depth-first, oldest child first), with their depths. */
const ORDER: [string, number][] = [[ROOT, 0]];
for (let i = 0; i < WORKERS; i++) {
  ORDER.push([`rtp-w${i}`, 1]);
  if (nested(i)) ORDER.push([`rtp-w${i}:a`, 2], [`rtp-w${i}:b`, 2]);
}

type Node = { id: string; depth: number; children: Node[] };
const flat = (nodes: Node[], out: [string, number][] = []): [string, number][] => {
  for (const n of nodes) {
    out.push([n.id, n.depth]);
    flat(n.children, out);
  }
  return out;
};

describe("the Run tree pages a big fan-out", () => {
  let index: MemoryIndexStore;
  let v: Viewer;
  let browser: Browser | undefined;
  let page: Page | undefined;

  before(async () => {
    index = new MemoryIndexStore();
    const t0 = Date.UTC(2026, 11, 1, 9);
    const stats = { events: 4, turns: 1, toolCalls: 2, toolErrors: 0, filesChanged: 1, usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.01 } };
    await index.upsertSession(session(ROOT, { startedAt: t0, endedAt: t0 + 3_600_000, title: "Orchestrate the fleet", stats }));
    for (let i = 0; i < WORKERS; i++) {
      const w = `rtp-w${i}`;
      const at = t0 + 1000 + i * 1000;
      const worst = w === WORST;
      await index.upsertSession(session(w, { startedAt: at, endedAt: at + 500, title: worst ? WORST_TITLE : `Worker ${i}`, parent: { sessionId: ROOT, type: "general-purpose" } as any, stats, flags: worst ? ["test-tamper"] : [] }));
      if (!nested(i)) continue;
      for (const [k, s] of ["a", "b"].entries()) {
        await index.upsertSession(session(`${w}:${s}`, { startedAt: at + 10 + k, endedAt: at + 100, title: `Worker ${i} part ${s}`, parent: { sessionId: w, type: "Explore" } as any, stats }));
      }
    }
    v = await startViewer({ index, blobs: new FakeBlobs(), port: 0, updateStatus: async () => ({ disabled: "test" }) as any });
    if (chrome) browser = await launchBrowser(chrome);
  });
  after(async () => {
    await page?.close();
    await browser?.close();
    await v?.close();
  });

  const tree = async (query = "", id = ROOT): Promise<{ status: number; body: any }> => {
    const res = await fetch(new URL(`/api/sessions/${encodeURIComponent(id)}/tree${query}`, v.url), { headers: { Authorization: "Bearer " + v.token } });
    return { status: res.status, body: await res.json() };
  };

  test("a reply holds 500 nodes, says it was cut, and the cursors reach every node once, in tree order", async () => {
    const first = await tree();
    assert.equal(first.status, 200);
    assert.equal(flat(first.body.tree).length, 500);
    assert.equal(first.body.truncated, true);
    assert.equal(first.body.nextCursor, "500");
    // The totals and the worst node are the whole tree's, on every page; the worst node is not on page 1.
    assert.equal(first.body.totals.sessions, ORDER.length);
    assert.equal(first.body.totals.toolCalls, 2 * ORDER.length);
    assert.deepEqual(first.body.worst, { sessionId: WORST, role: "general-purpose", title: WORST_TITLE, flags: ["test-tamper"] });
    assert.equal(first.body.root, ROOT);

    const seen = flat(first.body.tree);
    let cursor: string | undefined = first.body.nextCursor;
    let pages = 1;
    while (cursor !== undefined) {
      const next = await tree(`?cursor=${cursor}`);
      assert.equal(next.status, 200);
      assert.equal(next.body.totals.sessions, ORDER.length);
      seen.push(...flat(next.body.tree));
      assert.equal(next.body.truncated, next.body.nextCursor !== undefined ? true : undefined);
      cursor = next.body.nextCursor;
      pages++;
    }
    assert.equal(pages, Math.ceil(ORDER.length / 500));
    assert.deepEqual(seen, ORDER);
  });

  test("limit sets the page size; the last page has no cursor; a bad limit or cursor is a 400", async () => {
    const all = await tree(`?limit=${ORDER.length}`);
    assert.deepEqual(flat(all.body.tree), ORDER);
    assert.equal("nextCursor" in all.body, false);
    assert.equal("truncated" in all.body, false);
    // A page that starts under a parent from an earlier page holds the child at its own depth.
    const mid = await tree("?limit=2&cursor=2");
    assert.deepEqual(flat(mid.body.tree), ORDER.slice(2, 4));
    assert.equal(mid.body.nextCursor, "4");
    for (const q of ["?limit=0", "?limit=5001", "?cursor=-1", "?cursor=abc"]) assert.equal((await tree(q)).status, 400, q);
  });

  test("the first page of a subagent past it pins that subagent's row and its ancestors past the page", async () => {
    const deep = await tree("", DEEP);
    assert.equal(flat(deep.body.tree).length, 500);
    // The root is on the page; the worker over the subagent is not.
    assert.deepEqual(deep.body.pinned.map((n: Node) => [n.id, n.depth, n.children.length]), [[DEEP_PARENT, 1, 0], [DEEP, 2, 0]]);
    assert.equal("pinned" in (await tree("?cursor=500", DEEP)).body, false, "only the first page pins");
    assert.equal("pinned" in (await tree("", "rtp-w1")).body, false, "a session on the first page is not pinned");
    assert.equal("pinned" in (await tree("")).body, false);
  });

  test("the page shows 500 rows, then Load more appends the rest until every node is shown", { skip: chrome ? false : "no Chrome/Chromium found (set CODING_SH_TEST_CHROME)" }, async () => {
    page = await browser!.newPage();
    await page.viewport(1280, 900);
    await page.goto(v.url + "#/s/" + encodeURIComponent(ROOT));
    const summary = "document.querySelector('.detail-head details.run-tree > summary')";
    await page.waitFor(summary, "the Run tree");
    await page.eval(`${summary}.click()`);
    const rows = "document.querySelectorAll('.run-tree-body .rt-node').length";
    const button = "document.querySelector('.run-tree-body .more button')";
    await page.waitFor(`${rows} === 500 && !!${button}`, "the first page");
    assert.equal(await page.eval(`${button}.textContent`), `Load more (${ORDER.length - 500} left)`);
    // The worst node is on a later page; the Fix first link still names it by its title.
    assert.equal(await page.eval("document.querySelector('.rt-worst').textContent"), `Fix first: ${WORST_TITLE} (general-purpose) — test-tamper`);
    for (let shown = 500; shown < ORDER.length; shown = Math.min(ORDER.length, shown + 500)) {
      await page.eval(`${button}.click()`);
      const want = Math.min(ORDER.length, shown + 500);
      await page.waitFor(`${rows} === ${want}`, `${want} rows`);
    }
    assert.equal(await page.eval(`!!${button}`), false, "no Load more once every node is shown");
    const shown = await page.eval("[...document.querySelectorAll('.run-tree-body .rt-node .rt-name')].map((a) => a.getAttribute('title'))");
    assert.deepEqual(shown, ORDER.map(([id]) => id));
    assert.deepEqual(page.errors, []);
  });

  const summary = "document.querySelector('.detail-head details.run-tree > summary')";
  const rows = "document.querySelectorAll('.run-tree-body .rt-node').length";
  const button = "document.querySelector('.run-tree-body .more button')";
  const ids = "[...document.querySelectorAll('.run-tree-body .rt-node .rt-name')].map((a) => a.getAttribute('title'))";
  /** Open the Run tree of `id` in a fresh page and wait for its first page of `want` rows. */
  const openTree = async (id: string, want: number): Promise<Page> => {
    await page?.close();
    page = await browser!.newPage();
    await page.viewport(1280, 900);
    await page.goto(v.url + "#/s/" + encodeURIComponent(id));
    await page.waitFor(summary, "the Run tree");
    await page.eval(`${summary}.click()`);
    await page.waitFor(`${rows} === ${want} && !!${button}`, "the first page");
    return page;
  };
  /** Click Load more until it is gone, waiting for each page. */
  const loadAll = async (p: Page): Promise<void> => {
    for (let clicks = 0; await p.eval(`!!${button}`); clicks++) {
      assert.ok(clicks < 10, "Load more ends");
      await p.eval(`${button}.click()`);
      await p.waitFor(`!${button} || !${button}.disabled`, `page ${clicks + 2}`);
    }
  };

  test("opened from a subagent past the first page, its own row shows at once, then moves to its place", { skip: chrome ? false : "no Chrome/Chromium found (set CODING_SH_TEST_CHROME)" }, async () => {
    const p = await openTree(DEEP, 502);
    // The pinned rows come first, above the tree: the worker, then this subagent, marked current.
    assert.deepEqual((await p.eval(ids)).slice(0, 2), [DEEP_PARENT, DEEP]);
    assert.deepEqual(await p.eval("[...document.querySelectorAll('.run-tree-body .rt-node.current .rt-name')].map((a) => a.getAttribute('title'))"), [DEEP]);
    assert.equal(await p.eval(`${button}.textContent`), `Load more (${ORDER.length - 502} left)`);
    await loadAll(p);
    // Each pinned row moved to its place when its page came: every node once, in tree order.
    assert.deepEqual(await p.eval(ids), ORDER.map(([id]) => id));
    assert.equal(await p.eval("document.querySelectorAll('.run-tree-body .rt-node.current').length"), 1);
    assert.equal(await p.eval("document.querySelector('.run-tree-body').textContent.includes('further down')"), false);
    assert.deepEqual(p.errors, []);
  });

  // Last: it adds a session to the run.
  test("a subagent that joins a running run after the first page shifts the cursor: no row is drawn twice", { skip: chrome ? false : "no Chrome/Chromium found (set CODING_SH_TEST_CHROME)" }, async () => {
    const before = await tree("?limit=3");
    assert.deepEqual(flat(before.body.tree).map(([id]) => id), [ROOT, "rtp-w0", "rtp-w0:a"]);
    const p = await openTree(ROOT, 500);
    // A new first subagent of the first worker: on the first page, so every later node moves down one.
    const at = Date.UTC(2026, 11, 1, 9) + 1000 + 5;
    await index.upsertSession(session("rtp-w0:new", { startedAt: at, endedAt: at + 50, title: "A late subagent", parent: { sessionId: "rtp-w0", type: "Explore" } as any }));
    // The offset cursor repeats the node before it: the API documents that a running run shifts pages.
    const after = await tree("?limit=3&cursor=3");
    assert.deepEqual(flat(after.body.tree).map(([id]) => id), ["rtp-w0:a", "rtp-w0:b", "rtp-w1"]);
    await loadAll(p);
    assert.deepEqual(await p.eval(ids), ORDER.map(([id]) => id), "every node once; the late one is left for a reload");
    assert.equal(await p.eval("document.querySelector('.run-tree-body .more').textContent"), "1 agent joined the run since the tree loaded. Reload to see it.");
    assert.deepEqual(p.errors, []);
  });
});
