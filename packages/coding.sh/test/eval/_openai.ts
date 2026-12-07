// The checks a line of `export trajectories --format openai` must pass to be an
// OpenAI chat fine-tuning example: the roles and keys each message may have,
// tool calls answered in order, arguments as JSON strings, names OpenAI accepts.
import type { OpenAIExample } from "../../src/eval/openai.ts";

const NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const KEYS: Record<string, string[]> = {
  system: ["role", "content"],
  user: ["role", "content"],
  assistant: ["role", "content", "tool_calls"],
  tool: ["role", "tool_call_id", "content"],
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Everything wrong with `x` as an OpenAI chat example; empty when it is one. */
export function validateOpenAI(x: OpenAIExample): string[] {
  const errs: string[] = [];
  for (const k of Object.keys(x)) if (!["messages", "tools", "metadata"].includes(k)) errs.push(`${k}: not a field`);
  if (!Array.isArray(x.messages) || !x.messages.length) return [...errs, "messages: at least one"];
  const ids = new Set<string>();
  let pending: string[] = [];
  let firstTurn = true;
  for (const [i, m] of x.messages.entries()) {
    const at = `messages[${i}] (${m.role})`;
    const allowed = KEYS[m.role];
    if (!allowed) {
      errs.push(`${at}: role`);
      continue;
    }
    for (const k of Object.keys(m)) if (!allowed.includes(k)) errs.push(`${at}.${k}: not allowed`);
    if (m.role !== "tool" && pending.length) errs.push(`${at}: tool calls ${pending.join(", ")} not answered before it`);
    if (m.role !== "tool") pending = [];
    if (m.role === "system") {
      if (i !== 0) errs.push(`${at}: a system message only comes first`);
      if (typeof m.content !== "string" || !m.content) errs.push(`${at}.content: a non-empty string`);
      continue;
    }
    if (firstTurn && m.role !== "user") errs.push(`${at}: the first message after the system message is the user's`);
    firstTurn = false;
    if (m.role === "user") {
      if (typeof m.content !== "string" || !m.content) errs.push(`${at}.content: a non-empty string`);
    } else if (m.role === "assistant") {
      const hasText = typeof m.content === "string" && m.content.length > 0;
      if (m.content !== undefined && typeof m.content !== "string") errs.push(`${at}.content: a string`);
      if (!hasText && !m.tool_calls?.length) errs.push(`${at}: empty (no content, no tool calls)`);
      for (const [j, c] of (m.tool_calls ?? []).entries()) {
        const w = `${at}.tool_calls[${j}]`;
        if (typeof c.id !== "string" || !c.id) errs.push(`${w}.id`);
        else if (ids.has(c.id)) errs.push(`${w}.id: ${c.id} used twice`);
        ids.add(c.id);
        if (c.type !== "function") errs.push(`${w}.type: "function"`);
        if (!NAME.test(c.function?.name ?? "")) errs.push(`${w}.function.name: ${c.function?.name}`);
        if (typeof c.function?.arguments !== "string") errs.push(`${w}.function.arguments: a JSON string`);
        else {
          try {
            if (!isObj(JSON.parse(c.function.arguments))) errs.push(`${w}.function.arguments: a JSON object`);
          } catch {
            errs.push(`${w}.function.arguments: not JSON`);
          }
        }
        pending.push(c.id);
      }
    } else {
      if (typeof m.content !== "string") errs.push(`${at}.content: a string`);
      if (!pending.includes(m.tool_call_id)) errs.push(`${at}.tool_call_id: ${m.tool_call_id} answers no open call of the assistant message before it`);
      pending = pending.filter((id) => id !== m.tool_call_id);
    }
  }
  if (pending.length) errs.push(`messages: tool calls ${pending.join(", ")} never answered`);
  const last = x.messages[x.messages.length - 1]!;
  if (last.role === "user" || last.role === "system") errs.push(`messages: ends with a ${last.role} message`);
  if (!x.messages.some((m) => m.role === "assistant")) errs.push("messages: no assistant message");
  if (x.tools !== undefined) {
    if (!Array.isArray(x.tools) || !x.tools.length) errs.push("tools: a non-empty array when present");
    for (const [i, t] of (x.tools ?? []).entries()) {
      if (t.type !== "function" || !NAME.test(t.function?.name ?? "") || !isObj(t.function?.parameters)) errs.push(`tools[${i}]: {type: "function", function: {name, parameters}}`);
      for (const k of Object.keys(t.function ?? {})) if (!["name", "description", "parameters"].includes(k)) errs.push(`tools[${i}].function.${k}: not allowed`);
    }
  }
  if (!isObj(x.metadata)) errs.push("metadata: an object");
  return errs;
}
