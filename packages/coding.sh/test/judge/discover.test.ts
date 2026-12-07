import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createRedactor } from "../../src/core/redact.ts";
import type { AgentEvent } from "../../src/core/types.ts";
import { mockProvider } from "../../src/graders/mock.ts";
import { discoverVersion, GROUP_SCHEMA, groupPrompt, MAX_NOTE, NOTE_SCHEMA, notePrompt, parseGroups, parseNote } from "../../src/judge/discover.ts";
import type { LabelItem } from "../../src/judge/label.ts";

const provider = { name: "fake", model: "m", params: {} };
const redactor = createRedactor({ patterns: ["SECRET-\\w+"] });

function ev(n: number, kind: AgentEvent["kind"], payload: Record<string, unknown>): AgentEvent {
  return { id: `e${n}`, v: 0, sessionId: "s1", ts: n * 1000, agent: "claude-code", kind, payload };
}

function item(endState: string, text = "fix the crash"): LabelItem {
  return { target: "session", targetId: "s1", sessionId: "s1", events: [ev(1, "user.message", { text }), ev(2, "assistant.message", { text: "done" })], endState };
}

const groups = (categories: unknown[]) => JSON.stringify({ categories });

describe("parseNote", () => {
  test("keeps the note on one line, cut to the longest kept", () => {
    assert.equal(parseNote('{"note": "  edited the\\n wrong   file "}'), "edited the wrong file");
    assert.equal(parseNote('Sure:\n```json\n{"note":"ran no tests"}\n```'), "ran no tests");
    assert.equal(parseNote(JSON.stringify({ note: "x".repeat(MAX_NOTE + 50) }))!.length, MAX_NOTE);
  });

  test("a reply with no note, an empty one, or one that is not text has none", () => {
    assert.equal(parseNote("no idea"), undefined);
    assert.equal(parseNote('{"note": "   "}'), undefined);
    assert.equal(parseNote('{"note": 3}'), undefined);
  });
});

describe("parseGroups", () => {
  test("names become kebab-case, a repeated name merges, and a note stays in its first category", () => {
    const g = parseGroups(
      groups([
        { name: "Wrong File Edited!", definition: "The agent edited\n another file.", notes: [1, 3] },
        { name: "tests-skipped", definition: "No tests ran.", notes: [3, "2"] },
        { name: "wrong file edited", definition: "a second definition", notes: [4] },
      ]),
      5,
      8,
    );
    assert.deepEqual(g, {
      categories: [
        { name: "wrong-file-edited", definition: "The agent edited another file.", notes: [0, 2, 3] },
        { name: "tests-skipped", definition: "No tests ran.", notes: [1] },
      ],
      other: [4],
      overCap: 0,
    });
  });

  test("numbers that name no note are dropped, and other, abstained and nameless categories leave their notes in other", () => {
    const g = parseGroups(
      groups([
        { name: "other", definition: "", notes: [1] },
        { name: "Abstained", definition: "", notes: [2] },
        { name: "!!!", definition: "", notes: [3] },
        { name: "real", definition: "d", notes: [0, 4, 9, 1.5, -1] },
        { name: "empty", definition: "d", notes: [] },
      ]),
      4,
      8,
    );
    assert.deepEqual(g, { categories: [{ name: "real", definition: "d", notes: [3] }], other: [0, 1, 2], overCap: 0 });
  });

  test("keeps the largest categories up to the cap; the rest count as other", () => {
    // Ten categories: c0 has one note, c1 two, … c9 ten.
    let n = 0;
    const cats = Array.from({ length: 10 }, (_, i) => ({ name: `c${i}`, definition: `d${i}`, notes: Array.from({ length: i + 1 }, () => ++n) }));
    const g = parseGroups(groups(cats), n, 3)!;
    assert.deepEqual(
      g.categories.map((c) => [c.name, c.notes.length]),
      [
        ["c9", 10],
        ["c8", 9],
        ["c7", 8],
      ],
    );
    assert.equal(g.overCap, 7);
    assert.equal(g.other.length, n - 27);
    // Categories of one size keep the model's order.
    const tie = parseGroups(groups([{ name: "b", definition: "", notes: [1] }, { name: "a", definition: "", notes: [2] }]), 2, 1)!;
    assert.deepEqual(tie.categories.map((c) => c.name), ["b"]);
  });

  test("a reply with no list of categories can't be read", () => {
    assert.equal(parseGroups("no idea", 3, 8), undefined);
    assert.equal(parseGroups('{"categories": "a, b"}', 3, 8), undefined);
  });
});

describe("prompts", () => {
  test("a note prompt carries the item's redacted material, the question and the end state", () => {
    const user = notePrompt({ name: "failure", maxCategories: 8 }, item("ended; 2 tool errors", "deploy with SECRET-abc123"), redactor);
    assert.doesNotMatch(user, /SECRET-/);
    assert.match(user, /\[redacted:pattern\]/);
    assert.match(user, /^Label: failure\nQuestion: what went wrong in this session, if anything\?\nWrite one note on this session\./);
    assert.match(user, /End state: ended; 2 tool errors$/);
    assert.match(notePrompt({ name: "failure", prompt: "Why did it stop?", maxCategories: 8 }, item("ended"), redactor), /\nQuestion: Why did it stop\?\n/);
  });

  test("the grouping prompt numbers the notes from 1, states the cap and is redacted", () => {
    const user = groupPrompt({ name: "failure", maxCategories: 5 }, ["ran no\ntests", "leaked SECRET-def456"], redactor);
    assert.match(user, /Make at most 5 categories\./);
    assert.match(user, /<notes>\n\[1\] ran no tests\n\[2\] leaked \[redacted:pattern\]\n<\/notes>$/);
    assert.doesNotMatch(user, /SECRET-/);
  });
});

describe("discoverVersion", () => {
  test("each step has its own; the cap changes the grouping's only, the prompt and the model both", () => {
    const q = { name: "failure", maxCategories: 8 };
    const note = discoverVersion("note", q, provider);
    const group = discoverVersion("group", q, provider);
    assert.match(note, /^discover-note:failure@[0-9a-f]{12}$/);
    assert.match(group, /^discover-group:failure@[0-9a-f]{12}$/);
    assert.equal(discoverVersion("note", { ...q, maxCategories: 3 }, provider), note);
    assert.notEqual(discoverVersion("group", { ...q, maxCategories: 3 }, provider), group);
    assert.notEqual(discoverVersion("note", { ...q, prompt: "Why?" }, provider), note);
    assert.notEqual(discoverVersion("group", { ...q, prompt: "Why?" }, provider), group);
    assert.notEqual(discoverVersion("note", q, { ...provider, model: "n" }), note);
  });
});

describe("the mock provider", () => {
  test("notes how the item ended, each count as no or some, so items that ended alike share a note", async () => {
    const mock = mockProvider();
    const note = async (end: string) => parseNote((await mock.complete({ system: "s", user: notePrompt({ name: "f", maxCategories: 8 }, item(end), redactor), jsonSchema: NOTE_SCHEMA })).text);
    assert.equal(await note("ended; 3 tool calls; 0 tool errors"), "mock note: ended; some tool calls; no tool errors");
    assert.equal(await note("ended; 7 tool calls; 0 tool errors"), "mock note: ended; some tool calls; no tool errors");
  });

  test("groups identical notes, largest first, up to the stated cap", async () => {
    const notes = ["a", "b", "a", "c", "b", "a"].map((x) => `mock note: ${x}`);
    const res = await mockProvider().complete({ system: "s", user: groupPrompt({ name: "f", maxCategories: 2 }, notes, redactor), jsonSchema: GROUP_SCHEMA });
    const g = parseGroups(res.text, notes.length, 2)!;
    assert.deepEqual(
      g.categories.map((c) => [c.name, c.notes]),
      [
        ["mock-1", [0, 2, 5]],
        ["mock-2", [1, 4]],
      ],
    );
    assert.equal(g.categories[0]!.definition, "The items whose mock note reads: a");
    assert.deepEqual(g.other, [3]);
  });
});
