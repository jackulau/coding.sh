// Score facets in headless Chrome: the Sessions sidebar lists the most scored categorical and
// boolean scores after Flag, a click writes score.<name>@<source>:<value> into the bar and the URL
// and a second click takes it back out, and Explore splits by a score with rows that link to the
// sessions.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Score } from "../../src/core/types.ts";
import { MemoryIndexStore } from "../../src/store/memory.ts";
import { startViewer, type Viewer } from "../../src/viewer/server.ts";
import { findChrome, launchBrowser, type Browser, type Page } from "./browser.ts";
import { FakeBlobs, session } from "./fakes.ts";

const chrome = findChrome();
if (!chrome && process.env.GITHUB_ACTIONS) throw new Error("no Chrome found on CI; set CODING_SH_TEST_CHROME");
const DAY = 86_400_000;
const H = 3_600_000;

describe("score facets in a browser", { skip: chrome ? false : "no Chrome/Chromium found (set CODING_SH_TEST_CHROME)" }, () => {
  const index = new MemoryIndexStore();
  let v: Viewer;
  let browser: Browser;
  let page: Page | undefined;

  before(async () => {
    // Three days ago, so Explore's default 30-day range holds them all.
    const t0 = Math.floor(Date.now() / DAY) * DAY - 3 * DAY;
    for (const [i, id] of ["s1", "s2", "s3", "s4"].entries()) {
      await index.upsertSession(session(id, { title: `T-${id}`, startedAt: t0 + i * H, endedAt: t0 + i * H + 60_000, flags: id === "s1" ? ["no-verification"] : [] }));
    }
    let n = 0;
    const score = (sessionId: string, name: string, dataType: Score["dataType"], value: Score["value"], source: Score["source"] = "judge"): Score =>
      ({ id: `sc${++n}`, target: "session", targetId: sessionId, sessionId, name, dataType, value, source, by: source, ts: t0 + n });
    for (const s of [
      score("s1", "failure", "categorical", "timeout"),
      score("s2", "failure", "categorical", "two words"),
      score("s3", "failure", "categorical", "timeout"),
      score("s1", "helpful", "boolean", true, "human"),
      score("s2", "helpful", "boolean", false, "human"),
      // Numeric: no facet, no split.
      score("s1", "rubric", "numeric", 0.5),
    ]) await index.putScore(s);
    v = await startViewer({ index, blobs: new FakeBlobs(), port: 0, updateStatus: async () => ({ disabled: "test" }) as any });
    browser = await launchBrowser(chrome!);
  });
  after(async () => {
    await page?.close();
    await browser?.close();
    await v?.close();
  });

  async function open(hash: string, ready: string): Promise<Page> {
    await page?.close();
    page = await browser.newPage();
    await page.viewport(1280, 900);
    await page.goto(v.url + hash);
    await page.waitFor(ready, "page loaded");
    return page;
  }

  const titles = "[...document.querySelectorAll('[role=listbox] .row-title')].map((e) => e.textContent).sort()";
  const where = "new URLSearchParams(location.hash.slice(location.hash.indexOf('?') + 1)).get('where')";
  const chip = (key: string, value: string) => `[...document.querySelectorAll('[data-filter=${JSON.stringify(key)}] .chip')].find((b) => b.dataset.value === ${JSON.stringify(value)})`;

  test("the sidebar lists the most scored scores after Flag; a click writes the clause, a second takes it out", async () => {
    const p = await open("#/", "document.querySelector('[data-filter=\"score.failure@judge\"] .chip')");
    const groups: string[] = await p.eval("[...document.querySelectorAll('.facet[data-filter]')].map((f) => f.dataset.filter)");
    const flag = groups.indexOf("flag");
    assert.ok(flag >= 0, JSON.stringify(groups));
    assert.deepEqual(groups.slice(flag + 1, flag + 3), ["score.failure@judge", "score.helpful@human"]);
    assert.ok(!groups.some((g) => g.startsWith("score.rubric")), "a numeric score has no group");
    assert.match(await p.eval("document.querySelector('[data-filter=\"score.failure@judge\"] .facet-head').textContent"), /failure · judge$/);
    const chips: [string, string][] = await p.eval("[...document.querySelectorAll('[data-filter=\"score.failure@judge\"] .chip')].map((b) => [b.dataset.value, b.querySelector('.count').textContent])");
    assert.deepEqual(chips, [["timeout", "2"], ["two words", "1"]]);

    await p.eval(`${chip("score.failure@judge", "two words")}.click()`);
    await p.waitFor(`document.getElementById('q').value === 'score.failure@judge:"two words"' && JSON.stringify(${titles}) === '["T-s2"]'`, "picked two words");
    assert.equal(await p.eval(where), 'score.failure@judge:"two words"');
    assert.equal(await p.eval(`${chip("score.failure@judge", "two words")}.getAttribute('aria-pressed')`), "true");
    // The same click again takes it out.
    await p.eval(`${chip("score.failure@judge", "two words")}.click()`);
    await p.waitFor(`document.getElementById('q').value === '' && ${titles}.length === 4`, "unpicked");
    assert.equal(await p.eval("location.hash"), "#/");

    // A boolean score's values are written bare, as the clause needs them.
    await p.eval(`${chip("score.helpful@human", "true")}.click()`);
    await p.waitFor(`document.getElementById('q').value === 'score.helpful@human:true' && JSON.stringify(${titles}) === '["T-s1"]'`, "picked true");
    assert.deepEqual(p.errors, []);
  });

  test("a score the query picks with no source is one group, with the picked value pressed", async () => {
    const q = encodeURIComponent("score.failure:timeout");
    const p = await open(`#/?where=${q}`, "document.querySelector('[data-filter=\"score.failure\"] .chip')");
    const groups: string[] = await p.eval("[...document.querySelectorAll('.facet[data-filter]')].map((f) => f.dataset.filter)");
    assert.ok(groups.includes("score.failure") && !groups.includes("score.failure@judge"), JSON.stringify(groups));
    assert.equal(await p.eval(`${chip("score.failure", "timeout")}.getAttribute('aria-pressed')`), "true");
    assert.deepEqual(await p.eval(titles), ["T-s1", "T-s3"]);
    assert.deepEqual(p.errors, []);
  });

  test("Explore splits by a score: its options, the heading, and rows that link to the sessions", async () => {
    const p = await open("#/explore", "document.querySelector('.mx-body > *') && document.querySelector('.mx-by optgroup')");
    const opts: [string, string][] = await p.eval("[...document.querySelectorAll('.mx-by optgroup[label=Score] option')].map((o) => [o.value, o.textContent])");
    assert.deepEqual(opts, [["score:failure", "failure"], ["score:helpful", "helpful"]]);
    await p.eval("(() => { const s = document.querySelector('.mx-by select'); s.value = 'score:failure'; s.dispatchEvent(new Event('change')); })()");
    await p.waitFor("location.hash === '#/explore?by=score%3Afailure' && document.querySelector('.mx-table thead th')?.textContent === 'Score: failure'", "split by failure");
    assert.equal(await p.eval("document.querySelector('.mx-by select').value"), "score:failure");
    const rows: [string, string | null][] = await p.eval("[...document.querySelectorAll('.mx-table tbody tr')].map((r) => [r.querySelector('th').textContent, r.querySelector('a') ? r.querySelector('a').getAttribute('href') : null])");
    const byKey = Object.fromEntries(rows);
    assert.deepEqual(Object.keys(byKey).sort(), ["(none)", "timeout", "total", "two words"]);
    assert.equal(byKey["(none)"], null);
    const link = byKey["two words"]!;
    assert.equal(new URLSearchParams(link.slice(link.indexOf("?") + 1)).get("where"), 'score.failure:"two words"');
    await p.eval("[...document.querySelectorAll('.mx-table tbody a')].find((a) => a.textContent === 'two words').click()");
    await p.waitFor(`JSON.stringify(${titles}) === '["T-s2"]'`, "the row's sessions");
    assert.deepEqual(p.errors, []);
  });
});
