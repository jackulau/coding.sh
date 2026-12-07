import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mockProvider } from "../../src/graders/mock.ts";
import { shortHash } from "../../src/datasets/hash.ts";
import { ABSTAINED, LABEL_SYSTEM, labelSchema, labelVersion, parseLabel, sampleItems } from "../../src/judge/label.ts";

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
