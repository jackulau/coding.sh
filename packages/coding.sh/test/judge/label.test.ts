import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mockProvider } from "../../src/graders/mock.ts";
import { shortHash } from "../../src/datasets/hash.ts";
import { ABSTAINED, isUnsure, LABEL_CONFIDENCE_SYSTEM, LABEL_SYSTEM, labelSchema, labelVersion, parseConfidence, parseLabel, sampleItems } from "../../src/judge/label.ts";

const CATS = ["bug", "feature", "question"];
const provider = { name: "fake", model: "m", params: {} };

describe("parseLabel", () => {
  test("keeps a category on the list and its reason", () => {
    assert.deepEqual(parseLabel('{"category": "feature", "reason": "adds a page"}', CATS), { value: "feature", reason: "adds a page", abstained: false });
    assert.deepEqual(parseLabel('Here:\n```json\n{"category":" bug ","reason":"x"}\n```', CATS), { value: "bug", reason: "x", abstained: false });
  });

  test("an answer off the list, or none, is abstained with what the model said", () => {
    const off = parseLabel('{"category": "Bug", "reason": "case differs"}', CATS);
    assert.equal(off.value, ABSTAINED);
    assert.equal(off.abstained, true);
    assert.equal(off.reason, 'answered "Bug", not one of bug, feature, question: case differs');
    assert.deepEqual(parseLabel("no idea", CATS), { value: ABSTAINED, reason: "the reply had no category", abstained: true });
    assert.equal(parseLabel('{"category": 3}', CATS).value, ABSTAINED);
  });
});

describe("sampleItems", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ targetId: `id${i}` }));

  test("the same seed picks the same items in any input order, kept in input order", () => {
    const a = sampleItems(items, 5, 1);
    const b = sampleItems([...items].reverse(), 5, 1);
    assert.equal(a.length, 5);
    assert.deepEqual(new Set(a.map((x) => x.targetId)), new Set(b.map((x) => x.targetId)));
    assert.deepEqual(
      a.map((x) => items.indexOf(x)),
      a.map((x) => items.indexOf(x)).sort((p, q) => p - q),
    );
  });

  test("another seed picks others, and it is not the first N", () => {
    const ids = (seed: number) => sampleItems(items, 5, seed).map((x) => x.targetId).join(",");
    assert.notEqual(ids(1), ids(2));
    const firstN = items.slice(0, 5).map((x) => x.targetId).join(",");
    assert.ok([1, 2, 3].some((s) => ids(s) !== firstN));
  });

  test("N at or past the count keeps everything", () => {
    assert.equal(sampleItems(items, 20, 0).length, 20);
    assert.equal(sampleItems(items, 99, 0).length, 20);
  });
});

describe("labelVersion", () => {
  test("category order does not change it; the prompt, the categories and the model do", () => {
    const v = labelVersion({ name: "kind", categories: CATS }, provider);
    assert.match(v, /^label:kind@[0-9a-f]{12}$/);
    assert.equal(labelVersion({ name: "kind", categories: [...CATS].reverse() }, provider), v);
    assert.notEqual(labelVersion({ name: "kind", categories: CATS, prompt: "Which?" }, provider), v);
    assert.notEqual(labelVersion({ name: "kind", categories: [...CATS, "chore"] }, provider), v);
    assert.notEqual(labelVersion({ name: "kind", categories: CATS }, { ...provider, model: "n" }), v);
  });

  test("definitions change it; none, or an empty set, keeps the version labels had before definitions existed", () => {
    const before = `label:kind@${shortHash({ kind: "label", name: "kind", categories: [...CATS].sort(), prompt: "", system: LABEL_SYSTEM, provider: provider.name, model: provider.model, params: provider.params }, 12)}`;
    assert.equal(labelVersion({ name: "kind", categories: CATS }, provider), before);
    assert.equal(labelVersion({ name: "kind", categories: CATS, definitions: {} }, provider), before);
    const defined = labelVersion({ name: "kind", categories: CATS, definitions: { bug: "Something broke." } }, provider);
    assert.notEqual(defined, before);
    assert.notEqual(labelVersion({ name: "kind", categories: CATS, definitions: { bug: "Something failed." } }, provider), defined);
  });
});

test("the mock provider answers the first category offered", async () => {
  const res = await mockProvider().complete({ system: "s", user: "u", jsonSchema: labelSchema(CATS) });
  assert.equal(parseLabel(res.text, CATS).value, "bug");
});

describe("the cascade's confidence", () => {
  test("parseConfidence reads a number or numeric text from 0 to 1, or a percent", () => {
    assert.equal(parseConfidence(0.85), 0.85);
    assert.equal(parseConfidence(0), 0);
    assert.equal(parseConfidence(1), 1);
    assert.equal(parseConfidence("0.7"), 0.7);
    assert.equal(parseConfidence(" .5 "), 0.5);
    assert.equal(parseConfidence("85%"), 0.85);
    assert.equal(parseConfidence("0.5%"), 0.005);
    assert.equal(parseConfidence(85), 0.85);
    assert.equal(parseConfidence(100), 1);
    for (const bad of [-0.1, 101, Number.NaN, Number.POSITIVE_INFINITY, "high", "", "0.9 or so", "-5%", null, undefined, true, [0.9], { p: 0.9 }]) assert.equal(parseConfidence(bad), undefined, JSON.stringify(bad));
  });

  test("parseLabel keeps the confidence of an answer on the list, never of an abstained one", () => {
    assert.deepEqual(parseLabel('{"category": "bug", "reason": "a crash", "confidence": 0.9}', CATS), { value: "bug", reason: "a crash", abstained: false, confidence: 0.9 });
    assert.equal(parseLabel('{"category": "bug", "reason": "x", "confidence": "60%"}', CATS).confidence, 0.6);
    assert.equal("confidence" in parseLabel('{"category": "bug", "reason": "x", "confidence": "sure"}', CATS), false);
    assert.equal("confidence" in parseLabel('{"category": "bug", "reason": "x"}', CATS), false);
    assert.equal("confidence" in parseLabel('{"category": "spam", "reason": "x", "confidence": 0.99}', CATS), false);
  });

  test("isUnsure: abstained always; a confidence under the threshold, or none, unless the threshold is 0", () => {
    assert.equal(isUnsure({ abstained: true }, 0), true);
    assert.equal(isUnsure({ abstained: true, confidence: 0.99 }, 0.8), true);
    assert.equal(isUnsure({ abstained: false }, 0), false);
    assert.equal(isUnsure({ abstained: false, confidence: 0.1 }, 0), false);
    assert.equal(isUnsure({ abstained: false }, 0.8), true);
    assert.equal(isUnsure({ abstained: false, confidence: 0.79 }, 0.8), true);
    assert.equal(isUnsure({ abstained: false, confidence: 0.8 }, 0.8), false);
    assert.equal(isUnsure({ abstained: false, confidence: 1 }, 1), false);
  });

  test("labelSchema asks for a confidence only when told to, and requires it then", () => {
    const plain = labelSchema(CATS) as { properties: Record<string, unknown>; required: string[] };
    assert.deepEqual(Object.keys(plain.properties), ["category", "reason"]);
    assert.deepEqual(plain.required, ["category", "reason"]);
    const withConf = labelSchema(CATS, true) as { properties: Record<string, unknown>; required: string[] };
    assert.deepEqual(withConf.properties.confidence, { type: "number" });
    assert.deepEqual(withConf.required, ["category", "reason", "confidence"]);
  });

  test("the confidence system text is its own label version; the default is the plain one", () => {
    const q = { name: "kind", categories: CATS };
    assert.equal(labelVersion(q, provider, LABEL_SYSTEM), labelVersion(q, provider));
    assert.notEqual(labelVersion(q, provider, LABEL_CONFIDENCE_SYSTEM), labelVersion(q, provider));
    assert.match(LABEL_CONFIDENCE_SYSTEM, /"confidence": <a number from 0 to 1>/);
    assert.ok(LABEL_CONFIDENCE_SYSTEM.startsWith(LABEL_SYSTEM.split("\n").slice(0, 3).join("\n")));
  });

  test("the mock gives a confidence when the schema asks: lower when the item ended with an error", async () => {
    const ask = async (user: string) => parseLabel((await mockProvider().complete({ system: "s", user, jsonSchema: labelSchema(CATS, true) })).text, CATS);
    assert.deepEqual(await ask("End state: ended; 3 tool calls; 0 tool errors"), { value: "bug", reason: 'mock verdict (provider "mock": no model was called)', abstained: false, confidence: 0.9 });
    assert.equal((await ask("End state: ended; 3 tool calls; 1 tool errors")).confidence, 0.5);
    assert.equal((await ask("End state: 4 tool calls; 2 failed; the agent replied")).confidence, 0.5);
    assert.equal((await ask("End state: ended; 0 tool calls; 0 tool errors; flags loop")).confidence, 0.5);
    assert.equal((await ask("End state: ended; 0 tool calls; 0 tool errors; tests 3 passed, 0 failed")).confidence, 0.9);
  });
});
