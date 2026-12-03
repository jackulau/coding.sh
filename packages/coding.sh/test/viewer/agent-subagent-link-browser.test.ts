// An Agent (Task) step links to the subagent session it started, whether the call passed or
// failed. A child session names its parent's subagent.start event (parent.eventId), not the
// Agent call, so the step finds that subagent.start first. Two real Claude Code shapes:
// - a live capture from hooks (test/fixtures/adapters/claude-code/hooks.spool.jsonl), stored in
//   SQLite as ingest stores it: the SubagentStart hook's subagent.start names no call, and the
//   linked copy PostToolUse writes later has the same id, so the index keeps the first;
// - a backfill from transcripts (claude-code/golden/subagents.golden.json), whose subagent.start
//   names its call by parentId.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { claudeCode } from "../../src/adapters/claude-code.ts";
import { buildSession } from "../../src/core/sessions.ts";
import type { AgentEvent, SpoolLine } from "../../src/core/types.ts";
import { SqliteIndexStore } from "../../src/store/sqlite.ts";
import { MemoryBlobStore } from "../../src/store/memory.ts";
import { startViewer, type Viewer } from "../../src/viewer/server.ts";
import { loadSpool, testCtx } from "../adapters/_helpers.ts";
import { findChrome, launchBrowser, type Browser, type Page } from "./browser.ts";

const chrome = findChrome();
if (!chrome && process.env.GITHUB_ACTIONS) throw new Error("no Chrome found on CI; set CODING_SH_TEST_CHROME");

const HOOKED = "11111111-2222-4333-8444-555555555555";
// The same capture under a second session id, with the Agent call failing.
const HOOKED_FAIL = "22222222-2222-4333-8444-555555555555";
const BACKFILL = "36d2966a-1c53-47f1-891d-aae1827d0e95";
const GOLDEN = new URL("../fixtures/adapters/claude-code/golden/subagents.golden.json", import.meta.url);

/** The hook spool as Claude Code writes it. A passing Agent call's tool_response has the agentId
 *  (the fixture's has none); a failed one is a PostToolUseFailure, which has no agentId. */
function spool(sessionId: string, failed: boolean): SpoolLine[] {
  return loadSpool("claude-code/hooks.spool.jsonl").map((line) => {
    const l = JSON.parse(JSON.stringify(line).split(HOOKED).join(sessionId)) as SpoolLine;
    const raw = l.raw as Record<string, any>;
    if (raw.tool_name === "Agent" && l.event === "PostToolUse") {
      if (failed) {
        l.event = "PostToolUseFailure";
        raw.hook_event_name = "PostToolUseFailure";
        raw.error = "Agent failed: the subagent stopped before it reported back";
        delete raw.tool_response;
      } else raw.tool_response = { ...raw.tool_response, agentId: "abc123", agentType: "Explore" };
    }
    return l;
  });
}

describe("Agent step links to its subagent", { skip: chrome ? false : "no Chrome/Chromium found (set CODING_SH_TEST_CHROME)" }, () => {
  let dir: string;
  let store: SqliteIndexStore;
  let v: Viewer;
  let browser: Browser;
  let page: Page;
  const kept = new Map<string, AgentEvent>();

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "agent-link-"));
    store = await SqliteIndexStore.open(join(dir, "index.db"));
    const { ctx } = testCtx();
    // One write per hook firing, in order, as ingest does: an event id already stored keeps its first row.
    const put = async (events: AgentEvent[]) => {
      await store.putEvents(events);
      for (const e of events) if (!kept.has(e.id)) kept.set(e.id, e);
    };
    for (const [sid, failed] of [[HOOKED, false], [HOOKED_FAIL, true]] as const) {
      for (const line of spool(sid, failed)) await put(await claudeCode.normalize(line, ctx));
    }
    // The golden is the adapter's output without the fields every event shares (summarize in
    // test/adapters/_helpers.ts): put back the agent and the schema version.
    await put((JSON.parse(readFileSync(GOLDEN, "utf8")) as AgentEvent[]).map((e) => ({ ...e, agent: "claude-code", v: 0 }) as AgentEvent));
    const bySession = new Map<string, AgentEvent[]>();
    for (const e of kept.values()) bySession.set(e.sessionId, [...(bySession.get(e.sessionId) ?? []), e]);
    for (const evs of bySession.values()) await store.upsertSession(buildSession(evs));
    v = await startViewer({ index: store, blobs: new MemoryBlobStore(), port: 0, updateStatus: async () => ({ disabled: "test" }) as any });
    browser = await launchBrowser(chrome!);
    page = await browser.newPage();
    await page.viewport(1280, 900);
  });
  after(async () => {
    await browser?.close();
    await v?.close();
    await store?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const sessionHash = (id: string) => "#/s/" + encodeURIComponent(id);
  async function agentLink(sessionId: string): Promise<{ href: string; tone: string }> {
    await page.goto(v.url + sessionHash(sessionId));
    await page.waitFor("document.querySelector('#steps .st')", "steps");
    const i: number = await page.eval("[...document.querySelectorAll('#steps .st')].findIndex((t) => t.querySelector('.lbl').textContent.startsWith('Agent'))");
    assert.ok(i >= 0, `an Agent step in ${sessionId}`);
    await page.eval(`document.querySelectorAll('#steps .st')[${i}].click()`);
    return page.waitFor(
      "(() => { const a = document.querySelector('#event-pane a.child-link'); const st = document.querySelector('#steps .st[aria-selected=true]'); return a && { href: a.getAttribute('href'), tone: st ? st.className : '' }; })()",
      "subagent link on the Agent step",
    );
  }
  const storedStart = (sessionId: string) => [...kept.values()].find((e) => e.sessionId === sessionId && e.kind === "subagent.start")!;

  test("live capture, passing call: the stored subagent.start names no call, and the step still links", async () => {
    const start = storedStart(HOOKED);
    assert.equal(start.parentId, undefined, "the SubagentStart hook's copy is the one kept");
    assert.equal(start.payload.toolUseId, undefined);
    const got = await agentLink(HOOKED);
    assert.equal(got.href, sessionHash(`${HOOKED}:sub:abc123`));
    assert.doesNotMatch(got.tone, /fail/);
  });

  test("live capture, failed call: the step links to the subagent it started", async () => {
    assert.equal(storedStart(HOOKED_FAIL).parentId, undefined);
    const got = await agentLink(HOOKED_FAIL);
    assert.equal(got.href, sessionHash(`${HOOKED_FAIL}:sub:abc123`));
    assert.match(got.tone, /fail/, `the step shows as failed: ${got.tone}`);
  });

  test("backfill: the subagent.start names its call by parentId", async () => {
    const got = await agentLink(BACKFILL);
    assert.equal(got.href, sessionHash(`${BACKFILL}:sub:a33e97aae0b87e2b4`));
  });
});
