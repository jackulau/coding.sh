// Mock chat provider (grader spec `provider: "mock"`): deterministic verdicts
// with no network call, no API key and no cache writes. For dry runs of an
// experiment wiring (dataset → task → graders → report) before paying for, or
// configuring, a real judge model. It answers whichever reply shape is asked
// for, from the request's JSON schema:
//
//  - llm judge verdict        → {"score", "pass", "reason", "citations"}
//  - llm-checklist item       → {"answer", "explanation", "citations"}
//  - llm-checklist batched    → {"answers": [{"id", …}]} for every `- [id]` question line
//  - pairwise judge           → {"winner": "tie"} (it never picks a side)
//  - judge panel member       → {"score": 10 or 1, "reason"} (a 1-10 score)
//  - verifier cross-check     → {"valid", "reason"} (eval crosscheck)
//  - label                    → {"category", "reason"}: the first category offered (judge label)
//  - label with a confidence  → {"category", "reason", "confidence"}: confidence 0.5 when the prompt's
//                               End state line counts a tool error or a failed call, or lists a flag, else 0.9
//  - discover note            → {"note"}: the prompt's End state line, each count as "no" or "some" (judge discover)
//  - discover grouping        → {"categories"}: mock-1, mock-2, … one per distinct note, largest first, up to the cap the prompt states
//  - extract field            → {"value", "abstain": false, "reason"} (judge extract): yes/no is true (false with answer "no"), a number is
//                               the low end of the range the prompt states (else 1, or the high end when that is under 1), text is "mock value"
//
// Its name and model are "mock", so its judge versions never collide with (or
// inherit calibration from) a real model's.
import type { ChatProvider, ChatRequest, ChatResponse } from "../judge/providers.ts";

export type MockAnswer = "yes" | "no";

export interface MockProviderOpts {
  /** Every verdict / checklist answer. Default "yes" (pass). */
  answer?: MockAnswer;
}

const REASON = 'mock verdict (provider "mock": no model was called)';

function wants(schema: Record<string, unknown> | undefined, prop: string): boolean {
  const props = schema?.properties;
  return !!props && typeof props === "object" && prop in props;
}

/** The first value of the schema's category enum, or "" when it lists none. */
function firstCategory(schema: Record<string, unknown> | undefined): string {
  const props = schema?.properties;
  const cat = props && typeof props === "object" ? (props as Record<string, unknown>).category : undefined;
  const values = cat && typeof cat === "object" ? (cat as Record<string, unknown>).enum : undefined;
  return Array.isArray(values) && typeof values[0] === "string" ? values[0] : "";
}

/** A label's confidence: 0.5 when the item's End state counts a tool error or a failed call, or lists a flag, else 0.9. */
function mockConfidence(user: string): number {
  const end = [...user.matchAll(/^End state: (.*)$/gm)].at(-1)?.[1] ?? "";
  return /\b[1-9]\d* (tool errors?|failed)\b|\bflags /.test(end) ? 0.5 : 0.9;
}

/** Question ids from a batched checklist prompt (`- [id] question`). Unknown extras are ignored by the parser. */
function batchIds(user: string): string[] {
  const ids: string[] = [];
  for (const m of user.matchAll(/^- \[([^\]\n]+)\] /gm)) if (!ids.includes(m[1] as string)) ids.push(m[1] as string);
  return ids;
}

/** A judge discover note: how the item ended, each count as "no" or "some", so items that ended alike get the same note. */
function mockNote(user: string): string {
  const end = [...user.matchAll(/^End state: (.*)$/gm)].at(-1)?.[1];
  return end ? `mock note: ${end.replace(/\b\d+\b/g, (d) => (d === "0" ? "no" : "some"))}` : "mock note";
}

/** A judge discover grouping of the prompt's `[n] note` lines: one category per distinct note, largest first, up to the stated cap. */
function mockGroups(user: string): { name: string; definition: string; notes: number[] }[] {
  const groups = new Map<string, number[]>();
  for (const m of user.matchAll(/^\[(\d+)\] (.*)$/gm)) groups.set(m[2] as string, [...(groups.get(m[2] as string) ?? []), Number(m[1])]);
  const max = Number(/at most (\d+) categories/.exec(user)?.[1] ?? 8);
  return [...groups]
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, max)
    .map(([note, notes], i) => ({ name: `mock-${i + 1}`, definition: `The items whose mock note reads: ${note.replace(/^mock note: /, "")}`, notes }));
}

/** A judge extract value of the schema's value type: yes/no, a number in the prompt's range, or text. */
function mockField(schema: Record<string, unknown> | undefined, user: string, yes: boolean): unknown {
  const props = schema?.properties as Record<string, { type?: unknown }> | undefined;
  const type = props?.value?.type;
  if (type === "boolean") return yes;
  if (type !== "number") return "mock value";
  const range = /^Answer type: a number(.*)$/m.exec(user)?.[1] ?? "";
  const lo = /(?:from|at least) (\S+?)[.,]?(?:\s|$)/.exec(range)?.[1];
  if (lo !== undefined && Number.isFinite(Number(lo))) return Number(lo);
  const hi = /at most (\S+?)[.,]?(?:\s|$)/.exec(range)?.[1];
  return hi !== undefined && Number.isFinite(Number(hi)) ? Math.min(1, Number(hi)) : 1;
}

export function mockProvider(opts: MockProviderOpts = {}): ChatProvider {
  const answer: MockAnswer = opts.answer ?? "yes";
  if (answer !== "yes" && answer !== "no") throw new TypeError(`mock provider: answer must be "yes" or "no"`);
  const yes = answer === "yes";
  return {
    name: "mock",
    model: "mock",
    params: { answer },
    async complete(req: ChatRequest): Promise<ChatResponse> {
      let body: unknown;
      if (wants(req.jsonSchema, "answers")) body = { answers: batchIds(req.user).map((id) => ({ id, answer, explanation: REASON, citations: [] })) };
      else if (wants(req.jsonSchema, "winner")) body = { winner: "tie", reason: REASON };
      else if (wants(req.jsonSchema, "answer")) body = { answer, explanation: REASON, citations: [] };
      else if (wants(req.jsonSchema, "valid")) body = { valid: yes, reason: REASON };
      else if (wants(req.jsonSchema, "category")) body = wants(req.jsonSchema, "confidence") ? { category: firstCategory(req.jsonSchema), reason: REASON, confidence: mockConfidence(req.user) } : { category: firstCategory(req.jsonSchema), reason: REASON };
      else if (wants(req.jsonSchema, "note")) body = { note: mockNote(req.user) };
      else if (wants(req.jsonSchema, "categories")) body = { categories: mockGroups(req.user) };
      else if (wants(req.jsonSchema, "value") && wants(req.jsonSchema, "abstain")) body = { value: mockField(req.jsonSchema, req.user, yes), abstain: false, reason: REASON };
      else if (wants(req.jsonSchema, "score") && !wants(req.jsonSchema, "pass")) body = { score: yes ? 10 : 1, reason: REASON };
      else body = { score: yes ? 1 : 0, pass: yes, reason: REASON, citations: [] };
      return { text: JSON.stringify(body), model: "mock", stopReason: "end_turn" };
    },
  };
}
