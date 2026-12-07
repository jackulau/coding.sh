// The checks a trajectory must pass to be ATIF-v1.8: test/eval/atif.test.ts and the
// trajectories export tests run every trajectory they make through validateAtif.
import type { AtifTrajectory } from "../../src/eval/atif.ts";

// Field lists of the ATIF-v1.8 models (harbor-framework/harbor src/harbor/models/trajectories, all extra="forbid").
export const FIELDS = {
  trajectory: ["schema_version", "session_id", "trajectory_id", "agent", "steps", "notes", "final_metrics", "continued_trajectory_ref", "extra", "subagent_trajectories"],
  agent: ["name", "version", "model_name", "tool_definitions", "extra"],
  step: ["step_id", "timestamp", "source", "model_name", "reasoning_effort", "message", "reasoning_content", "tool_calls", "observation", "metrics", "is_copied_context", "llm_call_count", "extra"],
  toolCall: ["tool_call_id", "function_name", "arguments", "extra"],
  observation: ["results"],
  result: ["source_call_id", "content", "subagent_trajectory_ref", "extra"],
  ref: ["trajectory_id", "session_id", "trajectory_path", "extra"],
  metrics: ["prompt_tokens", "completion_tokens", "cached_tokens", "cost_usd", "prompt_token_ids", "completion_token_ids", "logprobs", "extra"],
  final: ["total_prompt_tokens", "total_completion_tokens", "total_cached_tokens", "total_cost_usd", "total_steps", "extra"],
};

/** A TypeScript port of the pydantic models' checks: allowed keys, required fields, types and the model validators. */
export function validateAtif(t: AtifTrajectory, at = "trajectory"): string[] {
  const errs: string[] = [];
  const keys = (o: object, allowed: string[], where: string) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) errs.push(`${where}.${k}: not an ATIF field`);
    for (const [k, v] of Object.entries(o)) if (v === null) errs.push(`${where}.${k}: null (omit it)`);
  };
  keys(t, FIELDS.trajectory, at);
  if (!/^ATIF-v1\.[0-8]$/.test(t.schema_version)) errs.push(`${at}.schema_version`);
  keys(t.agent, FIELDS.agent, `${at}.agent`);
  if (typeof t.agent.name !== "string" || typeof t.agent.version !== "string") errs.push(`${at}.agent: name and version are required`);
  if (!Array.isArray(t.steps) || !t.steps.length) errs.push(`${at}.steps: at least one`);
  for (const [i, s] of t.steps.entries()) {
    const w = `${at}.steps[${i}]`;
    keys(s, FIELDS.step, w);
    if (s.step_id !== i + 1) errs.push(`${w}.step_id: expected ${i + 1}`);
    if (!["system", "user", "agent"].includes(s.source)) errs.push(`${w}.source`);
    if (typeof s.message !== "string") errs.push(`${w}.message: required`);
    if (s.timestamp !== undefined && Number.isNaN(Date.parse(s.timestamp))) errs.push(`${w}.timestamp`);
    if (s.source !== "agent") for (const [f, v] of Object.entries(s)) if (["model_name", "reasoning_effort", "reasoning_content", "tool_calls", "metrics"].includes(f) && v !== undefined) errs.push(`${w}.${f}: agent steps only`);
    if (s.llm_call_count === 0 && s.metrics) errs.push(`${w}: metrics with llm_call_count 0`);
    const ids = new Set<string>();
    for (const [j, c] of (s.tool_calls ?? []).entries()) {
      keys(c, FIELDS.toolCall, `${w}.tool_calls[${j}]`);
      if (typeof c.tool_call_id !== "string" || typeof c.function_name !== "string" || !c.arguments || typeof c.arguments !== "object" || Array.isArray(c.arguments)) errs.push(`${w}.tool_calls[${j}]: shape`);
      ids.add(c.tool_call_id);
    }
    if (s.observation) {
      keys(s.observation, FIELDS.observation, `${w}.observation`);
      for (const [j, r] of s.observation.results.entries()) {
        keys(r, FIELDS.result, `${w}.observation.results[${j}]`);
        if (r.source_call_id !== undefined && !ids.has(r.source_call_id)) errs.push(`${w}.observation.results[${j}].source_call_id: not a tool_call_id of this step`);
        for (const ref of r.subagent_trajectory_ref ?? []) {
          keys(ref, FIELDS.ref, `${w}.observation.results[${j}].subagent_trajectory_ref`);
          if (!ref.trajectory_id && !ref.trajectory_path) errs.push(`${w}: unresolvable subagent ref`);
        }
      }
    }
    if (s.metrics) {
      keys(s.metrics, FIELDS.metrics, `${w}.metrics`);
      for (const [k, v] of Object.entries(s.metrics)) if (k !== "extra" && k !== "cost_usd" && !Number.isInteger(v)) errs.push(`${w}.metrics.${k}: int`);
    }
  }
  if (t.final_metrics) keys(t.final_metrics, FIELDS.final, `${at}.final_metrics`);
  const subIds = new Set<string>();
  for (const [i, sub] of (t.subagent_trajectories ?? []).entries()) {
    if (!sub.trajectory_id) errs.push(`${at}.subagent_trajectories[${i}].trajectory_id: required`);
    else if (subIds.has(sub.trajectory_id)) errs.push(`${at}.subagent_trajectories[${i}].trajectory_id: not unique`);
    else subIds.add(sub.trajectory_id);
    errs.push(...validateAtif(sub, `${at}.subagent_trajectories[${i}]`));
  }
  return errs;
}
