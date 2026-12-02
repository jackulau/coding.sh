// Which subagent.start each Agent (Task) call started (subagentStartsByCall), run straight from the
// page's own script: a plain function with no DOM.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

const html = readFileSync(new URL("../../src/viewer/ui/index.html", import.meta.url), "utf8");
const from = html.indexOf("function subagentStartsByCall(");
const to = html.indexOf("\n}\n", from);
assert.ok(from >= 0 && to > from, "subagentStartsByCall in index.html");
const pair: (events: unknown[]) => Map<string, { id: string }> = runInNewContext(`${html.slice(from, to + 2)}\nsubagentStartsByCall`, { Map, String });

type Ev = { id: string; kind: string; ts: number; parentId?: string; payload: Record<string, unknown> };
const call = (id: string, ts: number, type?: string): Ev => ({ id, kind: "tool.start", ts, payload: { tool: "Agent", toolUseId: "u-" + id, input: { prompt: "p", subagent_type: type } } });
const end = (id: string, ts: number, ok = true): Ev => ({ id: id + "-end", kind: "tool.end", ts, payload: { tool: "Agent", toolUseId: "u-" + id, ok } });
const start = (id: string, ts: number, over: Partial<Ev> = {}, type?: string): Ev => ({ id, kind: "subagent.start", ts, payload: { subagentId: id, type }, ...over });
const pairs = (events: Ev[]) => Object.fromEntries([...pair(events)].map(([k, v]) => [k, v.id]));

test("a start that names its call, by parentId or toolUseId, goes with that call", () => {
  assert.deepEqual(pairs([call("a", 1), call("b", 2), start("sb", 3, { parentId: "b" }), start("sa", 4, { payload: { subagentId: "sa", toolUseId: "u-a" } })]), { b: "sb", a: "sa" });
});

test("hook starts that name no call go with open calls in order", () => {
  assert.deepEqual(pairs([call("a", 1), call("b", 2), start("sa", 3), start("sb", 4), end("a", 9), end("b", 9)]), { a: "sa", b: "sb" });
});

test("a call that failed before its subagent started does not take the next call's", () => {
  assert.deepEqual(pairs([call("a", 1), end("a", 2, false), call("b", 3), start("sb", 4), end("b", 9, false)]), { b: "sb" });
});

test("a start of another subagent type passes over a call that asked for a different one", () => {
  assert.deepEqual(pairs([call("a", 1, "Plan"), call("b", 2, "Explore"), start("sb", 3, {}, "Explore"), start("sa", 4, {}, "Plan")]), { a: "sa", b: "sb" });
});

test("a start before every call, or with no Agent call at all, goes with none", () => {
  assert.deepEqual(pairs([start("s", 1), call("a", 2)]), {});
  assert.deepEqual(pairs([start("s", 1)]), {});
});

test("a start that names a call is not reused for an unnamed one", () => {
  assert.deepEqual(pairs([call("a", 1), call("b", 2), start("sa", 3, { parentId: "a" }), start("sx", 4)]), { a: "sa", b: "sx" });
});
