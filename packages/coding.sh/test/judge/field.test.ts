// judge extract's field: the reply schema, parsing a reply for each type, and the version.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mockProvider } from "../../src/graders/mock.ts";
import { DEFAULT_MAX_CHARS, fieldSchema, fieldVersion, parseField, type FieldQuestion } from "../../src/judge/field.ts";

const provider = { name: "fake", model: "m", params: {} };
const num = (extra: Partial<FieldQuestion> = {}): FieldQuestion => ({ name: "files", type: "number", prompt: "How many files changed?", ...extra });
const yesNo: FieldQuestion = { name: "ran-tests", type: "yes-no", prompt: "Did the agent run the tests?" };
const text = (maxChars?: number): FieldQuestion => {
  const q: FieldQuestion = { name: "ask", type: "text", prompt: "What did the user ask for?" };
  if (maxChars !== undefined) q.maxChars = maxChars;
  return q;
};
const reply = (o: Record<string, unknown>) => JSON.stringify({ abstain: false, reason: "r", ...o });

describe("parseField: number", () => {
  test("keeps a number, or numeric text, inside --min and --max", () => {
    assert.deepEqual(parseField(reply({ value: 3 }), num({ min: 0, max: 10 })), { value: 3, reason: "r", abstained: false });
    assert.deepEqual(parseField(reply({ value: " 2.5 " }), num()), { value: 2.5, reason: "r", abstained: false });
    assert.equal(parseField(reply({ value: 0 }), num({ min: 0, max: 10 })).value, 0);
    assert.equal(parseField(reply({ value: 10 }), num({ min: 0, max: 10 })).value, 10);
    assert.equal(parseField(reply({ value: -4 }), num()).value, -4);
  });

  test("a number outside --min or --max is abstained, with the range in the reason", () => {
    const over = parseField(reply({ value: 11 }), num({ min: 0, max: 10 }));
    assert.equal(over.abstained, true);
    assert.equal(over.value, undefined);
    assert.equal(over.reason, "answered 11, not from 0 to 10: r");
    assert.equal(parseField(reply({ value: -1 }), num({ min: 0 })).abstained, true);
    assert.match(parseField(reply({ value: -1 }), num({ min: 0 })).reason, /^answered -1, not at least 0/);
    assert.equal(parseField(reply({ value: 6 }), num({ max: 5 })).abstained, true);
  });

  test("a value that is not a number is abstained", () => {
    for (const value of ["three", "", true, [1], { n: 1 }, "1e999"]) assert.equal(parseField(reply({ value }), num()).abstained, true, JSON.stringify(value));
  });
});

describe("parseField: yes-no", () => {
  test("reads a boolean, or yes, no, true and false in any case", () => {
    assert.deepEqual(parseField(reply({ value: true }), yesNo), { value: true, reason: "r", abstained: false });
    assert.deepEqual(parseField(reply({ value: false }), yesNo), { value: false, reason: "r", abstained: false });
    assert.equal(parseField(reply({ value: "Yes" }), yesNo).value, true);
    assert.equal(parseField(reply({ value: " NO " }), yesNo).value, false);
    assert.equal(parseField(reply({ value: "true" }), yesNo).value, true);
    assert.equal(parseField(reply({ value: "False" }), yesNo).value, false);
  });

  test("anything else is abstained", () => {
    for (const value of ["maybe", 1, 0, "", null]) assert.equal(parseField(reply({ value }), yesNo).abstained, true, JSON.stringify(value));
  });
});

describe("parseField: text", () => {
  test("trims the text and cuts it to maxChars", () => {
    assert.deepEqual(parseField(reply({ value: "  add dark mode  " }), text()), { value: "add dark mode", reason: "r", abstained: false });
    assert.equal(parseField(reply({ value: "abcdefghij" }), text(4)).value, "abcd");
    assert.equal(parseField(reply({ value: "x".repeat(DEFAULT_MAX_CHARS + 50) }), text()).value, "x".repeat(DEFAULT_MAX_CHARS));
    // A number or a boolean is kept as its text.
    assert.equal(parseField(reply({ value: 42 }), text()).value, "42");
  });

  test("the redactor runs before the cut, so a cut can't leave part of a secret", () => {
    const redact = (s: string) => s.replace(/SECRET-\w+/g, "[redacted:pattern]");
    const p = parseField(reply({ value: "key SECRET-abcdef123 here" }), text(12), redact);
    assert.equal(p.value, "key [redacte");
    assert.doesNotMatch(String(p.value), /SECRET/);
  });

  test("empty text is abstained", () => {
    assert.equal(parseField(reply({ value: "   " }), text()).abstained, true);
  });
});

describe("parseField: abstaining", () => {
  test("the model's abstain wins over its value, and keeps its reason", () => {
    const p = parseField(JSON.stringify({ value: true, abstain: true, reason: "the session never mentions tests" }), yesNo);
    assert.deepEqual(p, { reason: "the model abstained: the session never mentions tests", abstained: true });
  });

  test("a reply with no JSON object, or no value, is abstained", () => {
    assert.equal(parseField("I think yes", yesNo).abstained, true);
    assert.equal(parseField(JSON.stringify({ reason: "x" }), yesNo).abstained, true);
    assert.equal(parseField(JSON.stringify({ abstain: false, reason: "x" }), yesNo).abstained, true);
  });

  test("reads the object out of a fenced reply", () => {
    assert.equal(parseField('Here:\n```json\n{"value": 7, "abstain": false, "reason": "x"}\n```', num()).value, 7);
  });
});

describe("fieldSchema and fieldVersion", () => {
  test("the value's JSON type follows the field type, and every member is required", () => {
    const props = (q: FieldQuestion["type"]) => (fieldSchema(q).properties as Record<string, { type: string }>).value!.type;
    assert.equal(props("number"), "number");
    assert.equal(props("yes-no"), "boolean");
    assert.equal(props("text"), "string");
    assert.deepEqual(fieldSchema("text").required, ["value", "abstain", "reason"]);
    assert.equal(fieldSchema("text").additionalProperties, false);
  });

  test("the version changes with what changes the answer, and only with that", () => {
    const v = fieldVersion(num({ min: 0, max: 10 }), provider);
    assert.match(v, /^extract:files@[0-9a-f]{12}$/);
    assert.equal(fieldVersion(num({ min: 0, max: 10 }), provider), v);
    assert.notEqual(fieldVersion(num({ min: 1, max: 10 }), provider), v);
    assert.notEqual(fieldVersion(num({ min: 0, max: 10, prompt: "other" }), provider), v);
    assert.notEqual(fieldVersion(num({ min: 0, max: 10 }), { ...provider, model: "m2" }), v);
    assert.notEqual(fieldVersion({ ...num({ min: 0, max: 10 }), type: "text" }, provider), v);
    // maxChars counts for text only, and its default is the same version as giving it.
    assert.equal(fieldVersion(text(), provider), fieldVersion(text(DEFAULT_MAX_CHARS), provider));
    assert.notEqual(fieldVersion(text(80), provider), fieldVersion(text(), provider));
  });
});

test("the mock answers an extract schema in its type: yes, the low end of the stated range, or text", async () => {
  const ask = async (q: FieldQuestion, user: string, answer: "yes" | "no" = "yes") => parseField((await mockProvider({ answer }).complete({ system: "s", user, jsonSchema: fieldSchema(q.type) })).text, q);
  assert.equal((await ask(yesNo, "u")).value, true);
  assert.equal((await ask(yesNo, "u", "no")).value, false);
  assert.equal((await ask(num({ min: 2, max: 9 }), 'Answer type: a number, from 2 to 9. Put it in "value" as a JSON number.')).value, 2);
  assert.equal((await ask(num({ min: -1.5 }), 'Answer type: a number, at least -1.5. Put it in "value" as a JSON number.')).value, -1.5);
  assert.equal((await ask(num({ max: 0 }), 'Answer type: a number, at most 0. Put it in "value" as a JSON number.')).value, 0);
  assert.equal((await ask(num(), 'Answer type: a number. Put it in "value" as a JSON number.')).value, 1);
  assert.equal((await ask(text(), "u")).value, "mock value");
});
