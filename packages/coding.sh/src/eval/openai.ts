// An ATIF trajectory (src/eval/atif.ts) as one example in OpenAI's chat
// fine-tuning shape: {"messages": [...], "tools": [...], "metadata": {...}}.
// `coding.sh export trajectories --format openai` writes one per line. The
// mapping reads the trajectory, so the session's events are mapped once (by
// toAtif) and both formats say the same thing.
//
//   system step (kind system_prompt) → {"role": "system"}
//   user step                        → {"role": "user"}; copied context (is_copied_context) is left out
//   agent step                       → {"role": "assistant", content?, tool_calls?}: arguments as a JSON
//                                      string; a step with neither text nor tool calls is left out
//   observation result               → {"role": "tool", tool_call_id} after its assistant message, one per
//                                      tool call in call order. A subagent call with no result recorded
//                                      gets the subagent's final reply; any other gets NO_RESULT.
//   context.compact step             → no message: metadata.compactions says where it happened
//   a prompt at the end with no reply after it → left out
// Function names keep the characters OpenAI accepts ([A-Za-z0-9_-], 64 at most); others become _.
// Everything else coding.sh knows about the session goes in `metadata`, which is not an OpenAI field.
import { compact, type AtifStep, type AtifTrajectory } from "./atif.ts";

export interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type OpenAIMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content?: string; tool_calls?: OpenAIToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** A type, not an interface, so it fits ATIF's `agent.tool_definitions` (Record<string, unknown>[]). */
export type OpenAITool = {
  type: "function";
  function: { name: string; description?: string; parameters: Record<string, unknown> };
};

export interface OpenAIExample {
  messages: OpenAIMessage[];
  tools?: OpenAITool[];
  metadata: Record<string, unknown>;
}

/** The tool message of a call whose result was not recorded (the session ended, or the capture missed it). */
export const NO_RESULT = "[no result recorded]";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** A function name OpenAI accepts: 1 to 64 of A-Z a-z 0-9 _ -. */
export function functionName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "tool";
}

/**
 * A tool definition in any API's shape (Anthropic `{name, description,
 * input_schema}`, Responses `{type: "function", name, parameters}`, Chat
 * `{type: "function", function: {...}}`) in OpenAI function form. A tool with
 * no name or no JSON schema (a server tool such as web_search_20250305) has
 * none: undefined.
 */
export function openAITool(t: unknown): OpenAITool | undefined {
  if (!isObj(t)) return undefined;
  const def = isObj(t.function) ? t.function : t;
  const name = str(def.name);
  const parameters = def.input_schema ?? def.parameters;
  if (!name || !isObj(parameters)) return undefined;
  return { type: "function", function: compact({ name, description: str(def.description) || undefined, parameters }) };
}

const codingSh = (o: { extra?: Record<string, unknown> } | undefined): Record<string, unknown> => (isObj(o?.extra?.coding_sh) ? o.extra.coding_sh : {});

/** The last thing a trajectory's agent said: its final reply. */
function finalReply(t: AtifTrajectory): string | undefined {
  for (let i = t.steps.length - 1; i >= 0; i--) {
    const s = t.steps[i]!;
    if (s.source === "agent" && s.message) return s.message;
  }
  return undefined;
}

/** The reply of the subagent a tool call started, from the embedded subagent trajectories. */
function subagentReply(t: AtifTrajectory, step: AtifStep, callId: string): string | undefined {
  const result = step.observation?.results.find((r) => r.source_call_id === callId);
  for (const ref of result?.subagent_trajectory_ref ?? []) {
    const sub = t.subagent_trajectories?.find((s) => s.trajectory_id === ref.trajectory_id);
    const reply = sub ? finalReply(sub) : undefined;
    if (reply) return reply;
  }
  return undefined;
}

/** One trajectory as one OpenAI chat example; see the top of this file for the mapping. */
export function toOpenAI(t: AtifTrajectory): OpenAIExample {
  const messages: OpenAIMessage[] = [];
  const compactions: Record<string, unknown>[] = [];
  const ids = new Set<string>();
  let copied = 0;
  let missing = 0;
  const uniqueId = (id: string): string => {
    let out = id;
    for (let n = 2; ids.has(out); n++) out = `${id}_${n}`;
    ids.add(out);
    return out;
  };
  for (const s of t.steps) {
    if (s.source === "system") {
      const x = codingSh(s);
      if (x.kind === "system_prompt" && s.message && !messages.length) messages.push({ role: "system", content: s.message });
      else if (x.kind === "context.compact") {
        compactions.push(Object.fromEntries(Object.entries({ message_index: messages.length, trigger: x.trigger, tokens_before: x.tokensBefore, tokens_after: x.tokensAfter }).filter(([, v]) => v !== undefined)));
      }
      continue;
    }
    if (s.source === "user") {
      if (s.is_copied_context) copied++;
      else if (s.message) messages.push({ role: "user", content: s.message });
      continue;
    }
    const calls = (s.tool_calls ?? []).map((c) => ({ c, id: uniqueId(c.tool_call_id) }));
    if (!s.message && !calls.length) continue;
    const msg: OpenAIMessage = { role: "assistant" };
    if (s.message) msg.content = s.message;
    if (calls.length) msg.tool_calls = calls.map(({ c, id }) => ({ id, type: "function", function: { name: functionName(c.function_name), arguments: JSON.stringify(c.arguments ?? {}) } }));
    messages.push(msg);
    for (const { c, id } of calls) {
      const result = s.observation?.results.find((r) => r.source_call_id === c.tool_call_id);
      let content = result?.content ?? subagentReply(t, s, c.tool_call_id);
      if (content === undefined) {
        missing++;
        content = NO_RESULT;
      }
      messages.push({ role: "tool", tool_call_id: id, content });
    }
  }
  while (messages.length && messages[messages.length - 1]!.role === "user") messages.pop();

  const tools = (t.agent.tool_definitions ?? []).map(openAITool).filter((x): x is OpenAITool => x !== undefined);
  for (const x of tools) x.function.name = functionName(x.function.name);
  const info = codingSh(t);
  const stats = isObj(info.stats) ? info.stats : {};
  const metadata = Object.fromEntries(
    Object.entries({
      session_id: t.session_id,
      agent: t.agent.name,
      model: t.agent.model_name,
      started_at: info.started_at,
      ended_at: info.ended_at,
      parent_session_id: info.parent_session_id,
      turns: stats.turns,
      tool_calls: stats.tool_calls,
      tool_errors: stats.tool_errors,
      tests_passed: stats.tests_passed,
      tests_failed: stats.tests_failed,
      files_changed: stats.files_changed,
      flags: info.flags,
      cost_usd: t.final_metrics?.total_cost_usd,
      compactions: compactions.length ? compactions : undefined,
      copied_context_messages: copied || undefined,
      tool_calls_without_result: missing || undefined,
    }).filter(([, v]) => v !== undefined),
  );
  return compact({ messages, tools: tools.length ? tools : undefined, metadata });
}
