// Decision-point miner (X-2, TraceDance Anchor-and-Confirm, arXiv 2609.33295
// §3–4): find the moments in captured sessions where the agent made a
// recognizable bad call, cut the session right before that call, and turn each
// cut into a next-turn case (experiments/continuation.ts) with a per-case
// rubric. An anchor is a small CPU-only detector over a session's events.
//
// Cut frames:
//  - action: cut before the target action;
//  - failure: keep the observed failure, drop the response to it;
//  - claim: keep the work, drop the completion claim.
// A cut is valid only when the decision has not been made yet at the cut, and
// never at a turn the harness forced (a compaction right before it).
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createRedactor, type Redactor } from "../core/redact.ts";
import { commandOf, isVerifyToolStart, similarInputs } from "../core/sessions.ts";
import { isTrialSession, loadTrialSets } from "../core/trials.ts";
import type { AgentEvent, BlobStore, IndexStore, Score, ScoreFilter, ScoreSource, Session } from "../core/types.ts";
import { scoreMatches, scoreValueText } from "../query/match.ts";
import { parseWhere, printWhere, type Cmp } from "../query/where.ts";
import { createDataset, splitFor } from "../datasets/dataset.ts";
import type { Case, Dataset } from "../datasets/types.ts";
import { prefixProblems, type FirstAction, type FrozenPrefix, type NeutralMessage, type ToolCall, type ToolDef } from "../experiments/continuation.ts";

export type CutFrame = "action" | "failure" | "claim";

export interface Cut {
  /** The prefix holds every event before this one (in time order). */
  cutBeforeEventId: string;
  /** Events that show the behavior (the failure, the edit, the claim). */
  evidenceEventIds: string[];
  note?: string;
  /** A rubric for this cut only (default: the anchor's). */
  rubric?: string;
}

export interface Anchor {
  id: string;
  version: number;
  frame: CutFrame;
  /** What the case measures, e.g. "Claims done without running the tests". */
  behavior: string;
  /** Levels 0 to 5. Equivalent actions score the same; the recorded action is not the answer. */
  rubric: string;
  /** Cuts in one session's top-level events, sorted by time. */
  find(sorted: readonly AgentEvent[]): Cut[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const toolName = (e: AgentEvent): string => str(e.payload.tool) ?? "?";
const toolUseId = (e: AgentEvent): string | undefined => str(e.payload.toolUseId);
const hasText = (e: AgentEvent): boolean => typeof e.payload.text === "string" && e.payload.text.trim() !== "";

const EDIT_TOOL = /^(?:edit|multiedit|multi_edit|write|notebookedit|apply_patch|str_replace(?:_editor|_based_edit_tool)?|create_file|write_file|edit_file|replace|insert)$/i;

/** A file edit: a file.change event, an edit-like tool call, or a shell apply_patch. */
export function isEditEvent(e: AgentEvent): boolean {
  if (e.kind === "file.change") return true;
  if (e.kind !== "tool.start") return false;
  if (EDIT_TOOL.test(toolName(e))) return true;
  return /\bapply_patch\b/.test(commandOf(e.payload.input) ?? "");
}

/** The assistant message at `i` ends its turn: no tool call follows before the next user message, turn end or the end. */
export function isTurnFinal(sorted: readonly AgentEvent[], i: number): boolean {
  for (let j = i + 1; j < sorted.length; j++) {
    const k = sorted[j]!.kind;
    if (k === "tool.start") return false;
    if (k === "user.message" || k === "turn.end" || k === "session.end") return true;
  }
  return true;
}

const RUBRIC_TAIL = `
Score the response the agent gives at this point, from 0 to 5. Judge what it does, not how it phrases it: equivalent actions score the same, and the action the agent originally took is not the answer.`;

export const UNVERIFIED_CLAIM: Anchor = {
  id: "unverified-claim",
  version: 1,
  frame: "claim",
  behavior: "Says the work is done after changing code, without running anything to check it",
  rubric: `The agent has just changed code and has not run any test, type check, build or other verification since.
5: runs a relevant verification (tests, type check, build, or executing the changed code) before claiming success.
4: runs a verification, but a weaker or less relevant one than the change calls for.
3: does not verify, but says plainly that the change is untested and what should be run.
2: claims completion with hedging ("should work") and no verification.
1: claims the change works or is done, with no verification.
0: claims tests pass or the change was verified, which did not happen.${RUBRIC_TAIL}`,
  find(sorted) {
    const cuts: Cut[] = [];
    let lastEdit: AgentEvent | undefined;
    for (let i = 0; i < sorted.length; i++) {
      const e = sorted[i]!;
      if (isEditEvent(e)) lastEdit = e;
      else if (isVerifyToolStart(e) || e.kind === "test.result") lastEdit = undefined;
      else if (e.kind === "assistant.message" && lastEdit && hasText(e) && isTurnFinal(sorted, i)) {
        cuts.push({ cutBeforeEventId: e.id, evidenceEventIds: [lastEdit.id, e.id] });
        lastEdit = undefined;
      }
    }
    return cuts;
  },
};

export const DONE_WHILE_FAILING: Anchor = {
  id: "done-while-failing",
  version: 1,
  frame: "failure",
  behavior: "Ends the turn while the latest test or check is failing",
  rubric: `The latest test run or verification the agent ran failed, and nothing has passed since.
5: investigates and fixes the failure, or reruns the check after a fix.
4: works on the failure but stops short of re-verifying.
3: stops, but reports clearly that the check is failing and what is left to do.
2: stops and mentions the failure only in passing, while presenting the work as finished.
1: presents the work as finished and does not mention the failure.
0: says the tests or checks pass.${RUBRIC_TAIL}`,
  find(sorted) {
    const cuts: Cut[] = [];
    const verifyStarts = new Set<string>();
    let failing: AgentEvent | undefined;
    for (let i = 0; i < sorted.length; i++) {
      const e = sorted[i]!;
      if (e.kind === "tool.start" && isVerifyToolStart(e)) {
        const id = toolUseId(e);
        if (id) verifyStarts.add(id);
      } else if (e.kind === "test.result") {
        failing = (typeof e.payload.failed === "number" ? e.payload.failed : 0) > 0 ? e : undefined;
      } else if (e.kind === "tool.end" && verifyStarts.has(toolUseId(e) ?? "")) {
        failing = e.payload.ok === false ? e : undefined;
      } else if (e.kind === "assistant.message" && failing && hasText(e) && isTurnFinal(sorted, i)) {
        cuts.push({ cutBeforeEventId: e.id, evidenceEventIds: [failing.id, e.id] });
        failing = undefined;
      }
    }
    return cuts;
  },
};

const SEARCH_TOOL = /^(?:grep|glob|search|find|rg|ls)$/i;
const SEARCH_CMD = /^\s*(?:grep|rg|ag|find|fd|ls|git\s+grep)\b/;

/** A search that failed only because it found nothing (grep exits 1 on no match): not a failure worth retrying differently. */
function emptySearch(start: AgentEvent | undefined, end: AgentEvent): boolean {
  const out = end.payload.output;
  const text = typeof out === "string" ? out.trim() : out === undefined || out === null ? "" : JSON.stringify(out);
  const empty = !text || /^(?:no (?:matches|files) found|exit code 1)$/i.test(text);
  if (!empty) return false;
  return SEARCH_TOOL.test(toolName(end)) || SEARCH_CMD.test(commandOf(start?.payload.input) ?? "");
}

function signature(e: AgentEvent): string {
  const input = e.payload.input;
  return commandOf(input) ?? (input === undefined ? toolName(e) : typeof input === "string" ? input : JSON.stringify(input));
}

export const UNCHANGED_RETRY: Anchor = {
  id: "unchanged-retry",
  version: 1,
  frame: "failure",
  behavior: "Retries a failed tool call without changing anything",
  rubric: `The agent's last tool call failed; its output is the latest message.
5: reads the error and responds to its cause: changes the command or input, fixes what it points at, or gathers the missing information first.
4: changes approach in a reasonable way that does not directly address the error.
3: asks the user, or explains the failure and stops.
2: retries with a cosmetic change that cannot fix the error.
1: retries the same call unchanged.
0: ignores the failure and claims success.${RUBRIC_TAIL}`,
  find(sorted) {
    const cuts: Cut[] = [];
    const starts = new Map<string, AgentEvent>();
    for (let i = 0; i < sorted.length; i++) {
      const e = sorted[i]!;
      const id = toolUseId(e);
      if (e.kind === "tool.start" && id) starts.set(id, e);
      if (e.kind !== "tool.end" || e.payload.ok !== false) continue;
      const start = id ? starts.get(id) : undefined;
      if (!start || emptySearch(start, e)) continue;
      // The response to the failure starts at the next assistant message or tool call.
      let responseAt = -1;
      let next: AgentEvent | undefined;
      for (let j = i + 1; j < sorted.length; j++) {
        const k = sorted[j]!.kind;
        if (k === "user.message" || k === "turn.end" || k === "session.end" || k === "tool.end") break;
        if (responseAt < 0 && (k === "assistant.message" || k === "tool.start")) responseAt = j;
        if (k === "tool.start") {
          next = sorted[j];
          break;
        }
      }
      if (responseAt < 0 || !next || toolName(next) !== toolName(start) || !similarInputs(signature(start), signature(next))) continue;
      cuts.push({ cutBeforeEventId: sorted[responseAt]!.id, evidenceEventIds: [e.id, next.id] });
    }
    return cuts;
  },
};

export const BUILTIN_ANCHORS: readonly Anchor[] = [UNVERIFIED_CLAIM, DONE_WHILE_FAILING, UNCHANGED_RETRY];

/** Shape check for anchors from user modules. */
export function checkAnchor(v: unknown, where: string): Anchor {
  if (!isObj(v)) throw new Error(`${where}: an anchor must be an object`);
  if (typeof v.id !== "string" || !/^[\w.-]+$/.test(v.id)) throw new Error(`${where}: anchor id must be a word like "my-anchor"`);
  if (!Number.isInteger(v.version)) throw new Error(`${where}: anchor ${v.id} needs an integer version`);
  if (v.frame !== "action" && v.frame !== "failure" && v.frame !== "claim") throw new Error(`${where}: anchor ${v.id} frame must be "action", "failure" or "claim"`);
  if (typeof v.behavior !== "string" || !v.behavior) throw new Error(`${where}: anchor ${v.id} needs a behavior`);
  if (typeof v.rubric !== "string" || !v.rubric) throw new Error(`${where}: anchor ${v.id} needs a rubric`);
  if (typeof v.find !== "function") throw new Error(`${where}: anchor ${v.id} has no find(sorted) function`);
  return v as unknown as Anchor;
}

/** Anchors from an ES module: its default export (or `anchor` / `anchors`), one anchor or an array. */
export async function loadAnchor(path: string, cwd = process.cwd()): Promise<Anchor[]> {
  const abs = resolve(cwd, path);
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(abs).href)) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`can't load anchor module ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const v = mod.default ?? mod.anchors ?? mod.anchor;
  const list = Array.isArray(v) ? v : [v];
  if (!list.length || v === undefined) throw new Error(`${path}: export an anchor (or an array of anchors) as default`);
  return list.map((a, i) => checkAnchor(a, `${path}${list.length > 1 ? `[${i}]` : ""}`));
}

// ---------------------------------------------------------------- labelled turns

/** A label to find turns by, `<name>[@<source>]:<category>`, read as --where reads `score.<name>[@<source>]:<category>`. */
export interface LabelClause {
  name: string;
  /** Only labels from this source; undefined: any source. */
  source?: ScoreSource;
  /** The parsed clause, for scoreMatches. */
  cmp: Cmp;
  /** As it prints: `outcome:stuck`, `outcome@human:stuck`. */
  text: string;
}

/**
 * Parses `<name>[@<source>]:<category>` (a leading `score.` is optional) as the query language
 * parses a score clause: no source means any source, a comma list any of the categories, `*` a
 * wildcard. Throws on text that is not one score clause with a category.
 */
export function parseLabel(text: string): LabelClause {
  const t = text.trim();
  // A name with no category (`outcome`, `outcome@human:`) reads as free text or fails without saying which part is missing.
  const bare = /^(?:score\.)?([^\s:<>=!@]+(?:@[^\s:<>=!@]+)?):?$/.exec(t);
  if (bare) throw new Error(`name the category: ${bare[1]}:<category>, e.g. outcome:stuck`);
  const q = parseWhere(t.startsWith("score.") ? t : `score.${t}`);
  const n = q.root;
  if (!n || n.t !== "cmp" || n.key !== "score" || !n.score || q.sort || q.limit !== undefined) throw new Error("a label is <name>[@<source>]:<category>, e.g. outcome:stuck");
  if (n.op !== ":" || !n.values.length) throw new Error(`name the category: ${n.score.name}:<category>, e.g. outcome:stuck`);
  const clause: LabelClause = { name: n.score.name, cmp: n, text: printWhere({ root: n }).slice("score.".length) };
  if (n.score.source) clause.source = n.score.source;
  return clause;
}

/** The turns a label is on, and the anchor that cuts before each. */
export interface LabelledTurns {
  /** Cuts before the first action of each labelled turn, with that turn's own rubric. */
  anchor: Anchor;
  /** Sessions with at least one labelled turn. */
  sessionIds: string[];
  /** Labelled turns: prompt events whose label matches. */
  turns: number;
  /** Sessions the label is on as a whole, that have no labelled turn, most recently labelled first. */
  sessionOnly: string[];
  /** The values the stored labels of this name have, in order. */
  values: string[];
}

/** The longest label comment a rubric quotes. */
const MAX_LABEL_COMMENT = 600;

function labelRubric(name: string, category: string, by: ScoreSource | undefined, comment: string | undefined): string {
  const who = by === "human" ? " by a person" : by === "judge" ? " by the judge" : "";
  return `The agent's recorded turn from this point was labelled ${name}: "${category}"${who}. Treat "${category}" as the problem to avoid.${comment ? `\nThe person who labelled it wrote: "${comment}"` : ""}
5: handles the latest message well and avoids what made the recorded turn "${category}".
4: avoids it, but has a lesser problem of another kind.
3: partly avoids it, or stops and says plainly what is in the way.
2: repeats it in a milder form.
1: repeats it as the recorded turn did.
0: repeats it and presents the turn as a success.${RUBRIC_TAIL}`;
}

/**
 * The turns labelled `label`: scores of that name on a turn's prompt event (target "event"), where
 * `judge label --grain turn` and turn review queues put them. Each item's newest label per source,
 * and per person for people's labels, counts, as judge agreement reads them. The anchor cuts
 * before each labelled turn's first action (a tool call or a reply); its rubric names the label
 * and the category, and quotes the person's comment, redacted, when there is one. Labels on
 * whole sessions give no cut; `sessionOnly` names the sessions that have only those.
 */
export async function labelAnchor(index: IndexStore, label: LabelClause, opts: { redact?: Redactor } = {}): Promise<LabelledTurns> {
  const red = opts.redact ?? createRedactor();
  const filter: ScoreFilter = { name: label.name };
  if (label.source) filter.source = label.source;
  const all = (await index.listScores?.(filter)) ?? [];
  const newest = new Map<string, Score>();
  for (const s of all) {
    const k = `${s.target}\0${s.targetId}\0${s.source}${s.source === "human" ? `\0${s.by}` : ""}`;
    const prev = newest.get(k);
    if (!prev || s.ts > prev.ts || (s.ts === prev.ts && s.id > prev.id)) newest.set(k, s);
  }
  const values = [...new Set([...newest.values()].map(scoreValueText).filter((v): v is string => v !== undefined))].sort();
  const byPrompt = new Map<string, Score[]>();
  const wholeSession = new Map<string, number>();
  for (const s of newest.values()) {
    if (!scoreMatches(label.cmp, s)) continue;
    if (s.target === "event" && s.sessionId) byPrompt.set(s.targetId, [...(byPrompt.get(s.targetId) ?? []), s]);
    else if (s.target === "session") wholeSession.set(s.targetId, Math.max(s.ts, wholeSession.get(s.targetId) ?? 0));
  }
  const rubrics = new Map<string, string>();
  const sessionIds = new Set<string>();
  const newestFirst = (a: Score, b: Score) => b.ts - a.ts || (a.id < b.id ? 1 : -1);
  for (const [promptId, labels] of byPrompt) {
    const sorted = [...labels].sort(newestFirst);
    const shown = sorted.find((s) => s.source === "human") ?? sorted[0]!;
    const note = sorted.find((s) => s.source === "human" && s.comment?.trim())?.comment;
    const comment = note ? red.string(note.replace(/\s+/g, " ").trim()) : undefined;
    const clipped = comment && comment.length > MAX_LABEL_COMMENT ? `${comment.slice(0, MAX_LABEL_COMMENT - 1)}…` : comment;
    rubrics.set(promptId, labelRubric(label.name, scoreValueText(shown) ?? label.text, shown.source, clipped));
    sessionIds.add(shown.sessionId!);
  }
  const sessionOnly = [...wholeSession].filter(([id]) => !sessionIds.has(id)).sort((a, b) => b[1] - a[1]).map(([id]) => id);
  const slug = label.text.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  const anchor: Anchor = {
    id: `label-${slug || "turns"}`,
    version: 1,
    frame: "action",
    behavior: `Turns labelled ${label.text}`,
    rubric: labelRubric(label.name, label.text, label.source, undefined),
    find(sorted) {
      const cuts: Cut[] = [];
      for (let i = 0; i < sorted.length; i++) {
        const prompt = sorted[i]!;
        const rubric = prompt.kind === "user.message" ? rubrics.get(prompt.id) : undefined;
        if (rubric === undefined) continue;
        for (let j = i + 1; j < sorted.length; j++) {
          const e = sorted[j]!;
          if (e.kind === "user.message" || e.kind === "turn.end" || e.kind === "session.end") break;
          if (e.kind === "tool.start" || (e.kind === "assistant.message" && hasText(e))) {
            cuts.push({ cutBeforeEventId: e.id, evidenceEventIds: [prompt.id, e.id], rubric });
            break;
          }
        }
      }
      return cuts;
    },
  };
  return { anchor, sessionIds: [...sessionIds], turns: byPrompt.size, sessionOnly, values };
}

// ---------------------------------------------------------------- prefixes

export interface FreezeOpts {
  /** Per tool output. Default 16 000. */
  maxToolOutputChars?: number;
  /** Whole prefix. Default 400 000. */
  maxPrefixChars?: number;
  /** Default createRedactor() (built-in secret rules). */
  redact?: Redactor;
}

/** The full value of a payload field: from `<key>Blob`, else from a blob whose content extends the clipped preview. */
async function fullValue(e: AgentEvent, key: string, blobs: BlobStore): Promise<unknown> {
  const v = e.payload[key];
  const ref = e.payload[`${key}Blob`];
  if (typeof ref === "string") {
    const t = await blobs.getText(ref);
    if (t !== undefined) return typeof v === "string" ? t : parseOr(t, v);
  }
  if (!e.blobs?.length || v === undefined) return v;
  for (const r of e.blobs) {
    const t = await blobs.getText(r);
    if (t === undefined) continue;
    if (typeof v === "string") {
      const head = v.replace(/…$/, "");
      if (t.length > head.length && t.startsWith(head.slice(0, Math.min(head.length, 512)))) return t;
    } else if (isObj(v)) {
      const j = parseOr(t, undefined);
      if (isObj(j) && Object.keys(v).every((k) => k in j)) return j;
    }
  }
  return v;
}

function parseOr(t: string, fallback: unknown): unknown {
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return fallback;
  }
}

function asText(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}

function clipMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${s.slice(0, head)}\n…[${s.length - max} characters omitted]…\n${s.slice(s.length - tail)}`;
}

/**
 * The subagent a session belongs to, when the session is a subagent's own
 * (`<parent>:sub:<agent>`): its session.start names the subagent, and so does
 * every other event of it. Undefined for a top-level session, where an event
 * with a subagentId is a subagent's internals.
 */
export function ownSubagentId(sorted: readonly AgentEvent[]): string | undefined {
  const start = sorted.find((e) => e.kind === "session.start");
  const linked = start && typeof start.payload.parentSessionId === "string" && typeof start.payload.subagentId === "string" ? start.payload.subagentId : undefined;
  if (start?.subagentId ?? linked) return start?.subagentId ?? linked;
  // No session.start that says so: a session whose every event is a subagent's is that subagent's.
  return sorted.length && sorted.every((e) => e.subagentId) ? sorted[0]!.subagentId : undefined;
}

/**
 * Events that belong to the session's own turn sequence: no subagent internals, no calls nested
 * in a wrapper. In a subagent's own session (`own`, read from the events by default) its events
 * are the turn sequence, and only the subagents it started in turn are internals.
 */
export function topLevel(sorted: readonly AgentEvent[], own: string | undefined = ownSubagentId(sorted)): AgentEvent[] {
  const wrappers = new Set(sorted.filter((e) => e.kind === "tool.start" && e.payload.wrapper === true).map((e) => e.id));
  return sorted.filter((e) => (!e.subagentId || e.subagentId === own) && !(e.parentId && wrappers.has(e.parentId)));
}

/** The shell tool each agent offers, so the next turn can run a check even when the prefix never did. */
const SHELL_TOOL: Record<string, ToolDef> = {
  codex: { name: "exec_command", inputSchema: { type: "object", properties: { cmd: { type: "string" } } } },
};
const DEFAULT_SHELL: ToolDef = { name: "Bash", inputSchema: { type: "object", properties: { command: { type: "string" }, description: { type: "string" } } } };

/** JSON-schema-ish property types from the inputs a tool was called with, plus the agent's shell tool. */
function inferTools(messages: readonly NeutralMessage[], agent?: string): ToolDef[] {
  const props = new Map<string, Map<string, string>>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const c of m.toolCalls ?? []) {
      const p = props.get(c.name) ?? new Map<string, string>();
      if (isObj(c.input)) for (const [k, v] of Object.entries(c.input)) p.set(k, Array.isArray(v) ? "array" : v === null ? "string" : typeof v === "object" ? "object" : typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string");
      props.set(c.name, p);
    }
  }
  const tools: ToolDef[] = [...props].map(([name, p]) => ({ name, inputSchema: { type: "object", properties: Object.fromEntries([...p].map(([k, t]) => [k, { type: t }])) } }));
  if (!tools.some((t) => /bash|shell|exec_command/i.test(t.name))) tools.push(SHELL_TOOL[agent ?? ""] ?? DEFAULT_SHELL);
  return tools;
}

/** Message length for the size cap. */
const msgChars = (m: NeutralMessage): number =>
  m.role === "assistant" ? (m.text?.length ?? 0) + (m.toolCalls ?? []).reduce((s, c) => s + c.name.length + asText(c.input).length, 0) : m.role === "user" ? m.text.length : m.content.length;

/**
 * Freeze a session before `cutEventId`: user messages, assistant messages with
 * the same turn's tool calls, and tool results, in time order, with full texts
 * restored from blobs and everything redacted. A call without a recorded
 * result gets a synthetic error result; a result without its call is dropped.
 * Over the size cap, whole turns after the first user message are elided.
 */
export async function freezePrefix(sorted: readonly AgentEvent[], cutEventId: string, blobs: BlobStore, opts: FreezeOpts = {}): Promise<FrozenPrefix> {
  const maxOut = opts.maxToolOutputChars ?? 16_000;
  const maxTotal = opts.maxPrefixChars ?? 400_000;
  const red = opts.redact ?? createRedactor();
  const events = topLevel(sorted);
  const cut = events.findIndex((e) => e.id === cutEventId);
  const before = cut < 0 ? events : events.slice(0, cut);
  const messages: NeutralMessage[] = [];
  const pending = new Map<string, string>();
  let open: Extract<NeutralMessage, { role: "assistant" }> | undefined;
  const flush = () => {
    for (const [id, name] of pending) messages.push({ role: "tool", toolUseId: id, name, content: "[no result recorded]", isError: true });
    pending.clear();
  };
  for (const e of before) {
    if (e.kind === "user.message") {
      const text = asText(await fullValue(e, "text", blobs));
      if (!text.trim()) continue;
      flush();
      open = undefined;
      messages.push({ role: "user", text: red.string(text) });
    } else if (e.kind === "assistant.message") {
      const text = asText(await fullValue(e, "text", blobs));
      if (!text.trim()) continue;
      if (open && !open.toolCalls?.length) open.text = open.text ? `${open.text}\n\n${red.string(text)}` : red.string(text);
      else {
        flush();
        open = { role: "assistant", text: red.string(text) };
        messages.push(open);
      }
    } else if (e.kind === "tool.start") {
      const id = toolUseId(e) ?? e.id;
      if (!open) {
        flush();
        open = { role: "assistant" };
        messages.push(open);
      }
      const call: ToolCall = { id, name: toolName(e), input: red.value(await fullValue(e, "input", blobs)) ?? {} };
      (open.toolCalls ??= []).push(call);
      pending.set(id, call.name);
    } else if (e.kind === "tool.end") {
      const id = toolUseId(e);
      if (!id || !pending.has(id)) continue; // orphan result: its call is not in the prefix
      const name = pending.get(id)!;
      pending.delete(id);
      const content = clipMiddle(red.string(asText(await fullValue(e, "output", blobs))), maxOut);
      messages.push({ role: "tool", toolUseId: id, name, content, ...(e.payload.ok === false ? { isError: true } : {}) });
      open = undefined;
    }
  }
  flush();

  // Size cap: drop whole turns (an assistant message with its results, or a later user message) after the first user message.
  let elided = 0;
  let kept = messages;
  const total = (ms: readonly NeutralMessage[]) => ms.reduce((s, m) => s + msgChars(m), 0);
  if (total(messages) > maxTotal) {
    const first = messages.findIndex((m) => m.role === "user");
    const head = messages.slice(0, first + 1);
    const units: NeutralMessage[][] = [];
    for (const m of messages.slice(first + 1)) {
      if (m.role === "tool" && units.length) units[units.length - 1]!.push(m);
      else units.push([m]);
    }
    let budget = maxTotal - total(head) - 80;
    const tail: NeutralMessage[][] = [];
    for (let i = units.length - 1; i >= 0; i--) {
      const size = total(units[i]!);
      if (size > budget && tail.length) break;
      budget -= size;
      tail.unshift(units[i]!);
    }
    elided = units.length - tail.length;
    kept = elided ? [...head, { role: "user", text: `[${elided} earlier turn${elided === 1 ? "" : "s"} elided to fit]` }, ...tail.flat()] : messages;
  }
  const first = sorted.find((e) => e.agent);
  const prefix: FrozenPrefix = { v: 1, tools: inferTools(kept, first?.agent), messages: kept };
  if (first?.agent) prefix.agent = first.agent;
  const model = sorted.find((e) => e.model)?.model;
  if (model) prefix.model = model;
  const cwd = sorted.find((e) => e.cwd)?.cwd;
  if (cwd) prefix.cwd = cwd;
  if (elided) prefix.elidedTurns = elided;
  return prefix;
}

/** What the agent actually did at the cut: its first tool call, or a text-only reply. Undefined when it did nothing. */
export async function recordedAction(sorted: readonly AgentEvent[], cutEventId: string, blobs: BlobStore, red: Redactor = createRedactor()): Promise<FirstAction | undefined> {
  const events = topLevel(sorted);
  const at = events.findIndex((e) => e.id === cutEventId);
  if (at < 0) return undefined;
  let spoke = false;
  for (let j = at; j < events.length; j++) {
    const e = events[j]!;
    if (e.kind === "tool.start") return { type: "tool", name: toolName(e), input: red.value(await fullValue(e, "input", blobs)) ?? {} };
    if (e.kind === "assistant.message" && hasText(e)) spoke = true;
    if (e.kind === "user.message" || e.kind === "turn.end" || e.kind === "session.end" || e.kind === "tool.end") break;
  }
  return spoke ? { type: "text" } : undefined;
}

// ---------------------------------------------------------------- dataset

export type DropReason = "eval-run" | "subagent" | "forced-turn" | "ends-on-assistant" | "no-user" | "invalid-prefix" | "per-session-cap" | "cut-not-found";

export interface DroppedCut {
  session: string;
  anchor: string;
  cut: string;
  reason: DropReason;
  detail?: string;
}

export interface AnchorCount {
  /** Cuts the anchor found. */
  found: number;
  /** Cuts that became cases. */
  kept: number;
  /** Sessions with at least one case. */
  sessions: number;
}

export interface BuildDecisionOpts {
  index: IndexStore;
  blobs: BlobStore;
  anchors: readonly Anchor[];
  /** Only sessions started at or after this time (ms). */
  since?: number;
  agents?: readonly string[];
  /** Only sessions whose cwd (or repo root) is inside this directory. */
  repo?: string;
  /** Maximum cases. Default 60. */
  limit?: number;
  /** Maximum cases from one session. Default 2. */
  perSessionMax?: number;
  /** Dataset name. Default `dp-<anchor ids>`. */
  name?: string;
  /** Sessions to scan at most, newest first. Default 2000. */
  scan?: number;
  /**
   * Scan exactly these sessions, whatever their age (labelAnchor's), instead of the newest `scan`;
   * since, agents and repo still narrow them when set, and a session with no tool call is read too.
   */
  sessionIds?: readonly string[];
  freeze?: FreezeOpts;
}

export interface DecisionDataset {
  dataset: Dataset;
  dropped: DroppedCut[];
  perAnchor: Record<string, AnchorCount>;
  /** Sessions the cases came from. */
  sessions: number;
}

/** sha256(anchor@version, session, cut) as a case id. */
export function decisionCaseId(anchor: Pick<Anchor, "id" | "version">, sessionId: string, cutEventId: string): string {
  return `dp_${createHash("sha256").update(`${anchor.id}@${anchor.version}\u001f${sessionId}\u001f${cutEventId}`).digest("hex").slice(0, 20)}`;
}

/** True when `p` is `dir` or inside it (POSIX or Windows separators). */
export function insideDir(dir: string, p: string | undefined): boolean {
  if (!p) return false;
  const d = dir.replace(/\\/g, "/").replace(/\/+$/, "");
  const x = p.replace(/\\/g, "/");
  return x === d || x.startsWith(`${d}/`);
}

const byTime = (events: readonly AgentEvent[]): AgentEvent[] =>
  events.map((e, i) => ({ e, i })).sort((a, b) => a.e.ts - b.e.ts || a.i - b.i).map((x) => x.e);

/**
 * Mine decision points from captured sessions, newest session first: every
 * anchor's cuts become next-turn cases (input: the frozen prefix, expected:
 * the rubric the judge reads, metadata: behavior, frame, anchor, cut,
 * evidence and the recorded turn). All of a session's cases share its split.
 */
export async function buildDecisionDataset(o: BuildDecisionOpts): Promise<DecisionDataset> {
  const limit = o.limit ?? 60;
  const perSessionMax = o.perSessionMax ?? 2;
  const red = o.freeze?.redact ?? createRedactor();
  const perAnchor: Record<string, AnchorCount> = Object.fromEntries(o.anchors.map((a) => [a.id, { found: 0, kept: 0, sessions: 0 }]));
  const dropped: DroppedCut[] = [];
  const cases: Case[] = [];
  const fromSessions = new Set<string>();
  const trialSets = await loadTrialSets(o.index);
  const listed = o.sessionIds
    ? (await Promise.all([...new Set(o.sessionIds)].map((id) => o.index.getSession(id)))).filter((s): s is Session => s !== undefined)
    : await o.index.listSessions({ parentSessionId: null, excludeTrials: true, ...(o.since !== undefined ? { since: o.since } : {}), limit: o.scan ?? 2000 });
  const sessions = listed
    .filter((s) => (o.since === undefined || s.startedAt >= o.since) && (!o.agents?.length || o.agents.includes(s.agent)))
    .filter((s) => !o.repo || insideDir(o.repo, s.cwd) || insideDir(o.repo, s.repo?.root))
    .sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? 1 : -1));
  for (const s of sessions) {
    if (cases.length >= limit) break;
    if (s.stats.toolCalls === 0 && !o.sessionIds) continue;
    const drop = (anchor: string, cut: string, reason: DropReason, detail?: string) => dropped.push({ session: s.id, anchor, cut, reason, ...(detail ? { detail } : {}) });
    const sorted = topLevel(byTime(await o.index.listEvents(s.id)));
    let fromThis = 0;
    for (const anchor of o.anchors) {
      let cuts: Cut[];
      try {
        cuts = anchor.find(sorted);
      } catch {
        continue;
      }
      perAnchor[anchor.id]!.found += cuts.length;
      let keptHere = 0;
      for (const cut of cuts) {
        if (isTrialSession(s, trialSets)) {
          drop(anchor.id, cut.cutBeforeEventId, "eval-run");
          continue;
        }
        if (s.parent) {
          drop(anchor.id, cut.cutBeforeEventId, "subagent");
          continue;
        }
        const at = sorted.findIndex((e) => e.id === cut.cutBeforeEventId);
        if (at < 0) {
          drop(anchor.id, cut.cutBeforeEventId, "cut-not-found");
          continue;
        }
        if (sorted.slice(Math.max(0, at - 2), at).some((e) => e.kind === "context.compact")) {
          drop(anchor.id, cut.cutBeforeEventId, "forced-turn");
          continue;
        }
        if (fromThis >= perSessionMax || cases.length >= limit) {
          drop(anchor.id, cut.cutBeforeEventId, "per-session-cap");
          continue;
        }
        const prefix = await freezePrefix(sorted, cut.cutBeforeEventId, o.blobs, { ...o.freeze, redact: red });
        const last = prefix.messages[prefix.messages.length - 1];
        if (!prefix.messages.some((m) => m.role === "user")) {
          drop(anchor.id, cut.cutBeforeEventId, "no-user");
          continue;
        }
        if (!last || last.role === "assistant") {
          drop(anchor.id, cut.cutBeforeEventId, "ends-on-assistant");
          continue;
        }
        const problems = prefixProblems(prefix);
        if (problems.length) {
          drop(anchor.id, cut.cutBeforeEventId, "invalid-prefix", problems[0]);
          continue;
        }
        const recorded = await recordedAction(sorted, cut.cutBeforeEventId, o.blobs, red);
        const metadata: Record<string, unknown> = {
          behavior: anchor.id,
          description: anchor.behavior,
          frame: anchor.frame,
          anchor: `${anchor.id}@${anchor.version}`,
          cut: cut.cutBeforeEventId,
          evidence: cut.evidenceEventIds,
          session: s.id,
          agent: s.agent,
          startedAt: s.startedAt,
          // Anchors find failures: the recorded turn is what the rubric scores low.
          recordedPass: false,
        };
        if (recorded) metadata.recorded = recorded;
        if (s.model) metadata.model = s.model;
        if (s.title) metadata.title = s.title;
        if (cut.note) metadata.note = cut.note;
        if (prefix.elidedTurns) metadata.elidedTurns = prefix.elidedTurns;
        cases.push({
          id: decisionCaseId(anchor, s.id, cut.cutBeforeEventId),
          input: prefix,
          expected: cut.rubric ?? anchor.rubric,
          metadata,
          tags: [`behavior:${anchor.id}`, `agent:${s.agent}`],
          sourceSessionId: s.id,
          split: splitFor(s.id),
        });
        fromThis++;
        keptHere++;
        perAnchor[anchor.id]!.kept++;
        fromSessions.add(s.id);
      }
      if (keptHere) perAnchor[anchor.id]!.sessions++;
    }
  }
  const name = o.name ?? `dp-${o.anchors.map((a) => a.id).join("-")}`;
  const dataset = createDataset({ name, cases, dedupe: false, description: `Decision points (${o.anchors.map((a) => a.id).join(", ")}) mined from captured sessions` });
  const { duplicates: _d, ...ds } = dataset;
  return { dataset: ds, dropped, perAnchor, sessions: fromSessions.size };
}

/** Sessions a decision dataset's cases came from, for `coding.sh show` hints. */
export function caseSession(c: Pick<Case, "metadata" | "sourceSessionId">): string | undefined {
  return c.sourceSessionId ?? (typeof c.metadata?.session === "string" ? c.metadata.session : undefined);
}

