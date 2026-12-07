// Labelling a review queue in headless Chrome against a real store: queues made with createQueue,
// sessions with events, score configs and scores. The list's pending counts and assignees; an
// item's conversation beside the form; the blind rule (a judge's score named like the item's
// config is hidden while labelling, other scores are shown);
// labelling with the keyboard, the comment key, skipping and finishing; keys for each config of a
// queue with two; and, through the viewer handler as coding.sh serve mounts it, a queue whose
// pending items are for someone else.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { AgentEvent } from "../../src/schema/index.ts";
import { createQueue } from "../../src/scores/review.ts";
import { addScore, addScoreConfig, listScores } from "../../src/scores/scores.ts";
import { MemoryBlobStore, MemoryIndexStore } from "../../src/store/memory.ts";
import { createViewerHandler, startViewer, type Viewer } from "../../src/viewer/server.ts";
import { findChrome, launchBrowser, type Browser, type Page } from "./browser.ts";
import { FakeBlobs, session } from "./fakes.ts";

const chrome = findChrome();
if (!chrome && process.env.GITHUB_ACTIONS) throw new Error("no Chrome found on CI; set CODING_SH_TEST_CHROME");

const t0 = Date.UTC(2026, 10, 30, 9);
/** The newer session: the first item of every queue (a query lists the newest first). */
const A = "rl-parser";
const B = "rl-docs";

function maker(sessionId: string, start: number) {
  let n = 0;
  return (kind: AgentEvent["kind"], payload: Record<string, unknown>, dt: number): AgentEvent => ({ v: 0, sessionId, agent: "codex", cwd: "/work/demo", id: `${sessionId}-${n++}`, ts: start + dt, kind, payload });
}

function eventsA(): AgentEvent[] {
  const ev = maker(A, t0 + 60_000);
  return [
    ev("session.start", {}, 0),
    ev("user.message", { text: "Fix the failing parser test" }, 1000),
    ev("tool.start", { tool: "Read", toolUseId: "r1", input: { file_path: "/work/demo/src/parser.ts" } }, 2000),
    ev("tool.end", { tool: "Read", toolUseId: "r1", ok: true }, 2100),
    ev("tool.start", { tool: "Bash", toolUseId: "b1", input: { command: "npm test" } }, 3000),
    ev("tool.end", { tool: "Bash", toolUseId: "b1", ok: false, error: "exit code 1" }, 6000),
    ev("assistant.message", { text: "The parser now accepts an empty file." }, 7000),
  ];
}

function eventsB(): AgentEvent[] {
  const ev = maker(B, t0);
  return [
    ev("user.message", { text: "Write the install docs" }, 1000),
    ev("assistant.message", { text: "The install page is written." }, 5000),
  ];
}

describe("labelling a review queue in a browser", { skip: chrome ? false : "no Chrome/Chromium found (set CODING_SH_TEST_CHROME)" }, () => {
  let index: MemoryIndexStore;
  let v: Viewer;
  let browser: Browser;
  let page: Page | undefined;
  let served: Server | undefined;

  before(async () => {
    index = new MemoryIndexStore();
    await index.upsertSession(session(A, { agent: "codex", startedAt: t0 + 60_000, endedAt: t0 + 70_000, title: "Fix the parser" }));
    await index.upsertSession(session(B, { agent: "codex", startedAt: t0, endedAt: t0 + 6_000, title: "Write the docs" }));
    await index.putEvents([...eventsA(), ...eventsB()]);
    await addScoreConfig(index, { name: "task-type", dataType: "categorical", categories: ["bugfix", "feature", "docs"] }, t0);
    await addScoreConfig(index, { name: "correct", dataType: "boolean" }, t0);
    // A judge's label of the same name as the queue's config, and a score of another name.
    await addScore(index, { target: "session", targetId: A, name: "task-type", value: "feature" }, { by: "judge:task-type", source: "judge", now: t0 });
    await addScore(index, { target: "session", targetId: A, name: "tests-pass", value: false }, { by: "ci", source: "code", now: t0 });
    await createQueue(index, { name: "triage", where: "agent:codex", config: "task-type", now: t0 });
    await createQueue(index, { name: "audit", where: "agent:codex", configs: ["correct", "task-type"], assign: "alice", now: t0 });
    v = await startViewer({ index, blobs: new FakeBlobs(), port: 0, updateStatus: async () => ({ disabled: "test" }) as any });
    browser = await launchBrowser(chrome!);
  });
  after(async () => {
    await page?.close();
    await browser?.close();
    await v?.close();
    if (served) await new Promise((r) => served!.close(r));
  });

  async function open(base: string, hash: string, wait: string, w = 1280, h = 900): Promise<Page> {
    await page?.close();
    page = await browser.newPage();
    await page.viewport(w, h);
    await page.goto(base + hash);
    await page.waitFor(wait, "the page");
    return page;
  }
  const item = "document.querySelector('.review-item')?.dataset.item";
  const metaOf = (q: string) => `document.querySelector('.review-row a[href="#/review/${q}"]').closest('.review-row').querySelector('.meta').textContent`;

  test("the list shows done, skipped and pending counts, and who a queue is for", async () => {
    const p = await open(v.url, "#/review", "document.querySelector('.review-list')");
    assert.equal(await p.eval(metaOf("triage")), "0 done · 0 skipped · 2 pending of 2");
    assert.equal(await p.eval(metaOf("audit")), "0 done · 0 skipped · 2 pending of 2 · for alice");
    assert.deepEqual(p.errors, []);
  });

  test("an item shows its conversation, and hides a judge's score of the config's name", async () => {
    const p = await open(v.url, "#/review/triage", "document.querySelector('.review-chat')");
    assert.equal(await p.eval("document.querySelector('#rv-title').textContent"), "Fix the parser");
    // The conversation: the prompt, one line for the steps between, then the reply.
    const chat = await p.eval("[...document.querySelectorAll('.review-chat .chat-turn')].map((t) => [...t.children].map((c) => c.textContent.replace(/\\s+/g, ' ').trim()))");
    assert.equal(chat.length, 1, JSON.stringify(chat));
    assert.match(chat[0][0], /^Prompt 1.*Fix the failing parser test$/);
    assert.match(chat[0][1], /^▸ ?2 steps · read 1 file, 1 command · 1 failed step$/);
    assert.match(chat[0][2], /^Assistant.*The parser now accepts an empty file\.$/);
    assert.equal(await p.eval("document.querySelector('.review-chat .chat-work').tagName"), "P", "the steps line is text, not one more tab stop");
    assert.equal(await p.eval("document.querySelector('.review-session-head .meta').textContent"), "1 prompt · 5 steps");
    // Blind: the judge's task-type label is not on the page, the other score is, and the page says why.
    const text: string = await p.eval("document.querySelector('.review-item').textContent");
    assert.ok(!text.includes("feature ") && !text.includes("judge:task-type"), "the judge's label is hidden");
    assert.deepEqual(await p.eval("[...document.querySelectorAll('.review-other li')].map((li) => li.dataset.scoreName)"), ["tests-pass"]);
    assert.match(await p.eval("document.querySelector('.review-other li').textContent"), /tests-pass\s*false\s*code · ci/);
    assert.equal(await p.eval("document.querySelector('.review-blind').textContent"), "1 score named task-type is hidden while you label, so it does not sway your answer.");
    assert.deepEqual(p.errors, []);
  });

  test("keys label, comment, skip and finish the queue, and the store gets the human scores", async () => {
    const p = await open(v.url, "#/review/triage", "document.querySelector('.review-item')");
    assert.equal(await p.eval(item), "1");
    await p.press("1");
    assert.equal(await p.eval("document.querySelector('.review-opts .chip[aria-pressed=true]').textContent"), "1bugfix");
    await p.press("c");
    assert.equal(await p.eval("document.activeElement.id"), "rv-comment");
    // Keys typed in the comment write there and do nothing else.
    for (const k of ["2", "s", "o"]) await p.press(k);
    assert.equal(await p.eval("document.querySelector('#rv-comment').value"), "2so");
    assert.equal(await p.eval("document.querySelector('.review-opts .chip[aria-pressed=true]').textContent"), "1bugfix");
    assert.equal(await p.eval("location.hash"), "#/review/triage");
    await p.eval("document.querySelector('#rv-comment').value = 'a fix, not a feature'; document.querySelector('#rv-comment').blur()");
    // The focus ring shows on the control the keys reach.
    await p.press("Tab");
    assert.notEqual(await p.eval("getComputedStyle(document.activeElement).outlineStyle"), "none");
    await p.eval("document.activeElement.blur()");
    await p.press("Enter");
    await p.waitFor(`${item} === "2"`, "the next item");
    assert.equal(await p.eval("document.querySelector('#rv-title').textContent"), "Write the docs");
    assert.equal(await p.eval("document.querySelector('.page-head .meta').textContent"), "1 done · 0 skipped · 1 pending of 2 · score config task-type");
    // No score of the config's name on this session: nothing hidden, nothing to say.
    assert.equal(await p.eval("document.querySelector('.review-blind')"), null);
    await p.press("s");
    await p.waitFor("document.querySelector('.review-body .empty')", "the finished state");
    assert.equal(await p.eval("document.querySelector('.review-body .empty h2').textContent"), "This queue is finished");
    assert.equal(await p.eval("document.querySelector('.page-head .meta').textContent"), "1 done · 1 skipped · 0 pending of 2 · score config task-type");
    const human = (await listScores(index, { sessionId: A })).filter((s) => s.source === "human");
    assert.deepEqual(human.map((s) => [s.name, s.value, s.comment]), [["task-type", "bugfix", "a fix, not a feature"]]);
    assert.deepEqual(p.errors, []);
  });

  test("with two configs, y and n reach the yes-or-no one and 1 to 9 the categories, and both hide their judges", async () => {
    const p = await open(v.url, "#/review/audit", "document.querySelector('.review-item')");
    assert.deepEqual(await p.eval("[...document.querySelectorAll('.review-score[data-config] .review-label')].map((l) => l.textContent)"), ["correct", "task-type"]);
    assert.deepEqual(await p.eval("[...document.querySelectorAll('.review-opts')].map((g) => [...g.querySelectorAll('button')].map((b) => b.getAttribute('aria-keyshortcuts')))"), [["y", "n"], ["1", "2", "3"]]);
    // Before a pick, the keys go to the first control of each kind, and both show it.
    assert.deepEqual(await p.eval("[...document.querySelectorAll('.review-score.is-keyed')].map((s) => s.dataset.config)"), ["correct", "task-type"]);
    await p.press("y");
    await p.press("3");
    assert.deepEqual(await p.eval("[...document.querySelectorAll('.review-opts [aria-pressed=true]')].map((b) => b.textContent)"), ["Yes", "3docs"]);
    // Both items' task-type and the earlier human label are hidden; the queue item's own facts say who it is for.
    assert.match(await p.eval("document.querySelector('.review-blind').textContent"), /^2 scores named task-type are hidden while you label/);
    assert.match(await p.eval("document.querySelector('.review-facts').textContent"), /for alice/);
    await p.press("Enter");
    await p.waitFor(`${item} === "2"`, "the next item");
    const human = (await listScores(index, { sessionId: A })).filter((s) => s.source === "human").map((s) => [s.name, s.value]).sort();
    assert.deepEqual(human, [["correct", true], ["task-type", "docs"]]);
    assert.deepEqual(p.errors, []);
  });

  test("on coding.sh serve, a queue for someone else says so instead of saying it is finished", async () => {
    const own = new MemoryIndexStore();
    await own.upsertSession(session(A, { agent: "codex", startedAt: t0, title: "Fix the parser" }));
    await own.putEvents(eventsA());
    await addScoreConfig(own, { name: "correct", dataType: "boolean" }, t0);
    await createQueue(own, { name: "bobs", where: "agent:codex", config: "correct", assign: "bob", now: t0 });
    let port = 0;
    const handler = await createViewerHandler({
      index: own,
      blobs: new MemoryBlobStore(),
      authorize: () => ({ by: "alice" }),
      checkHost: (h) => h === `127.0.0.1:${port}`,
      updateStatus: async () => ({ current: "0.0.0" }) as never,
    });
    served = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => served!.listen(0, "127.0.0.1", r));
    port = (served.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/`;
    let p = await open(base, "#/review", "document.querySelector('.review-list')");
    assert.equal(await p.eval(metaOf("bobs")), "0 done · 0 skipped · 1 pending of 1 · for bob");
    p = await open(base, "#/review/bobs", "document.querySelector('.review-body .empty')");
    assert.equal(await p.eval("document.querySelector('.review-body .empty h2').textContent"), "Nothing is left for you here");
    assert.equal(await p.eval("document.querySelector('.review-body .empty p').textContent"), "1 pending item is assigned to someone else: 0 done · 0 skipped · 1 pending of 1.");
    assert.deepEqual(p.errors, []);
  });
});
