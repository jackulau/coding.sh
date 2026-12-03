// Session digests: the structured one session_get returns and the markdown
// one the codingsh://session/<id> resource serves.
import { costNote } from "../core/pricing.ts";
import { SKILL_EVENT_KINDS, SKILL_TAG_PREFIX, skillUse } from "../core/skills-use.ts";
import { worstFirst, worstSessions } from "../core/tree.ts";
import type { IndexStore, Session } from "../core/types.ts";
import { weightsSummaryText } from "../core/weights.ts";
import { clip, countNodes, fmtMs, isRunning, iso, lastActivity, lastTurnOpen, sessionSummary, sessionViolations, splitTurns, subagentTree, timeline, turnIndex, type SubagentNode, type TimelineEntry, type TurnInfo, type ViolationSummary } from "./data.ts";

type Obj = Record<string, unknown>;

/** Flagged child sessions a digest names; `flaggedMore` counts the rest. */
export const DIGEST_FLAGGED_CHILDREN = 5;

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * A session's subagents at a glance: how many, the flagged child sessions worst first (at most
 * DIGEST_FLAGGED_CHILDREN, with the first derail's detail), the costliest child and the children's
 * tool errors. Each part is absent when there is nothing to report. Only direct children are read.
 */
function subagentRollup(kids: Session[], spawned: number): Obj | undefined {
  if (!kids.length && !spawned) return undefined;
  const roll: Obj = { childSessions: kids.length, spawned };
  const flagged = worstSessions(kids);
  if (flagged.length) {
    roll.flagged = flagged.slice(0, DIGEST_FLAGGED_CHILDREN).map((k) => {
      const row: Obj = { sessionId: k.id, title: clip(k.title, 80), flags: worstFirst(k.flags) };
      const cost = k.stats.usage?.costUsd;
      const detail = k.stats.derails?.[0]?.detail;
      if (detail) row.detail = clip(detail, 160);
      if (k.stats.toolErrors) row.toolErrors = k.stats.toolErrors;
      if (cost !== undefined) row.costUsd = round4(cost);
      return row;
    });
    if (flagged.length > DIGEST_FLAGGED_CHILDREN) roll.flaggedMore = flagged.length - DIGEST_FLAGGED_CHILDREN;
  }
  let top: Session | undefined;
  for (const k of kids) if ((k.stats.usage?.costUsd ?? 0) > (top?.stats.usage?.costUsd ?? 0)) top = k;
  if (top) roll.costliest = { sessionId: top.id, title: clip(top.title, 80), costUsd: round4(top.stats.usage!.costUsd!) };
  const toolErrors = kids.reduce((n, k) => n + k.stats.toolErrors, 0);
  if (toolErrors) roll.toolErrors = toolErrors;
  return roll;
}

/** Events read per session for a digest. Longer sessions say `eventsTruncated`. */
export const DIGEST_EVENT_CAP = 20_000;

export interface DigestOpts {
  /** 1-based turn; negative counts from the end (-1 = last). */
  turn?: number;
  /** Timeline entries per page. */
  limit: number;
  offset: number;
  /** "head" pages from the start; "tail" shows the last `limit` entries (offset ignored). */
  from?: "head" | "tail";
  /** Clock for the running/idle call (default Date.now()). */
  now?: number;
  /**
   * The first event to read, from a tail cursor: the window an earlier page read, so paging back
   * neither repeats nor skips entries while the session grows. 0 is the session's start.
   */
  windowStart?: number;
  /** With windowStart: the turns before the window, to number its turns as in the whole session. */
  turnShift?: number;
  /** Filled in with the window read: its first event and turnShift, for the next tail cursor. */
  window?: { start: number; turnShift: number };
}

export interface Digest extends Obj {
  session: Obj;
  turns: TurnInfo[];
  timeline: TimelineEntry[];
}

export async function sessionDigest(index: IndexStore, s: Session, o: DigestOpts): Promise<Digest> {
  // A session past the cap read from its end (tail, or turn -1) reads its last DIGEST_EVENT_CAP
  // events: the latest activity of a days-long run, not the middle of it.
  const pinned = o.windowStart !== undefined;
  const fromEnd = pinned ? o.windowStart! > 0 : s.stats.events > DIGEST_EVENT_CAP && (o.turn !== undefined && o.turn !== 0 ? o.turn < 0 : o.from === "tail");
  const windowStart = pinned ? o.windowStart! : fromEnd ? s.stats.events - DIGEST_EVENT_CAP : 0;
  const events = await index.listEvents(s.id, { limit: DIGEST_EVENT_CAP, ...(windowStart > 0 ? { offset: windowStart } : {}) });
  const turns = splitTurns(events);
  const idx = turnIndex(turns, s.startedAt);
  // A turn still under way is listed and opens, but is not counted, as stats.turns does not count it.
  const open = lastTurnOpen(turns);
  if (open) idx[idx.length - 1]!.open = true;
  const closed = turns.length - (open ? 1 : 0);
  // Number the window's turns as in the whole session.
  const shift = pinned ? (o.turnShift ?? 0) : fromEnd ? Math.max(0, s.stats.turns - closed) : 0;
  for (const t of idx) t.turn += shift;
  if (o.window) [o.window.start, o.window.turnShift] = [windowStart, shift];
  let scope = events;
  let turnNo: number | undefined;
  if (o.turn !== undefined && o.turn !== 0) {
    turnNo = o.turn < 0 ? turns.length + 1 + o.turn : o.turn;
    const t = turns[turnNo - 1];
    if (!t) throw new RangeError(`session ${s.id} has ${closed + shift} turn(s)${open ? ` and turn ${closed + shift + 1} under way` : ""}; turn ${o.turn} does not exist`);
    scope = t;
  }
  const all = timeline(scope, s.startedAt);
  const start = o.from === "tail" ? Math.max(0, all.length - o.limit) : o.offset;
  const page = all.slice(start, start + o.limit);
  // Every child is read, so the rollup's worst and costliest hold for a fan-out of any size.
  const [kids, { violations, more: violationsMore }] = await Promise.all([
    index.listSessions({ parentSessionId: s.id }),
    sessionViolations(index, s, { commentMax: 200 }),
  ]);
  const subagentEvents = events.filter((e) => e.kind === "subagent.start").length;
  // Only the skill: tags are stored; the rollup is recomputed from the events that feed it.
  const skills = s.flags.some((f) => f.startsWith(SKILL_TAG_PREFIX)) ? skillUse(await index.listEvents(s.id, { kinds: SKILL_EVENT_KINDS }), { cwd: s.cwd }).used : [];
  // The turn index is capped so a 300-turn session still fits in a reply.
  const TURN_CAP = 40;
  const head: { session: Obj; violations?: ViolationSummary[]; violationsMore?: number } = {
    session: sessionSummary(s, o.now ?? Date.now()),
  };
  if (violations.length) head.violations = violations;
  if (violationsMore) head.violationsMore = violationsMore;
  return {
    ...head,
    // Before the timeline, so an orchestrator's answer leads with its children.
    subagents: subagentRollup(kids, subagentEvents),
    ...(turnNo !== undefined ? { turn: turnNo + shift } : {}),
    turnCount: closed + shift,
    turns: turnNo !== undefined ? idx.slice(turnNo - 1, turnNo) : idx.length > TURN_CAP ? [...idx.slice(0, 10), ...idx.slice(-(TURN_CAP - 10))] : idx,
    ...(turnNo === undefined && idx.length > TURN_CAP ? { turnsOmitted: idx.length - TURN_CAP } : {}),
    timeline: page,
    timelineTotal: all.length,
    ...(o.from !== "tail" && start + o.limit < all.length ? { nextCursor: String(start + o.limit) } : {}),
    ...(events.length >= DIGEST_EVENT_CAP || windowStart > 0 ? { eventsTruncated: true } : {}),
    ...(skills.length ? { skills } : {}),
  };
}

// ------------------------------------------------------------ markdown

const esc = (s: string) => s.replace(/[\r\n]+/g, " ");

function treeLines(t: SubagentNode[], depth: number, out: string[]): void {
  for (const n of t) {
    const bits = [n.type ?? "subagent", n.description ? `"${esc(clip(n.description, 120)!)}"` : "", n.durationMs !== undefined ? fmtMs(n.durationMs) : "", n.toolCalls !== undefined ? `${n.toolCalls} tools${n.toolErrors ? ` (${n.toolErrors} failed)` : ""}` : "", n.sessionId ? `session ${n.sessionId}` : "", n.ok === false ? "FAILED" : ""].filter(Boolean);
    out.push(`${"  ".repeat(depth)}- ${bits.join(" · ")}`);
    treeLines(n.children, depth + 1, out);
  }
}

/** Lines of the subagent tree a markdown digest lists; the subagents and session_tree tools page the rest. */
const SUBAGENT_LINES = 40;
/** A markdown digest stays under the server's 25,000-character answer limit; the timeline gives way first. */
const MARKDOWN_TEXT_LIMIT = 24_000;

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Markdown digest of a session: header, turns, the first `maxEntries` timeline lines, subagents. */
export async function sessionMarkdown(index: IndexStore, s: Session, maxEntries = 120, now = Date.now()): Promise<string> {
  const [events, { violations, more: violationsMore }] = await Promise.all([
    index.listEvents(s.id, { limit: DIGEST_EVENT_CAP }),
    sessionViolations(index, s, { commentMax: 200 }),
  ]);
  const split = splitTurns(events);
  const turns = turnIndex(split, s.startedAt);
  if (lastTurnOpen(split)) turns[turns.length - 1]!.open = true;
  const tl = timeline(events, s.startedAt);
  const u = s.stats.usage;
  const lat = s.stats.latency;
  const lines: string[] = [];
  lines.push(`# ${esc(clip(s.title, 120) ?? s.id)}`, "");
  const row = (k: string, v: string | undefined) => {
    if (v) lines.push(`- **${k}:** ${v}`);
  };
  row("Session", `\`${s.id}\``);
  row("Agent", [s.agent, s.agentVersion, s.model].filter(Boolean).join(" · "));
  row("Repo", s.repo ? `${s.repo.root}${s.repo.branch ? ` (${s.repo.branch})` : ""}${s.repo.main ? `, a worktree of ${s.repo.main}` : ""}` : s.cwd);
  row("Started", iso(s.startedAt));
  const last = lastActivity(s);
  row("Duration", s.endedAt !== undefined ? fmtMs(s.endedAt - s.startedAt) : isRunning(s, now) ? `running (no end seen; last activity ${iso(last)})` : `${fmtMs(last - s.startedAt)} (no end seen; idle since ${iso(last)})`);
  row("Activity", `${plural(s.stats.turns, "turn")}, ${plural(s.stats.toolCalls, "tool call")}${s.stats.toolErrors ? ` (${s.stats.toolErrors} failed)` : ""}, ${plural(s.stats.filesChanged, "file")} changed`);
  if (s.stats.testsPassed !== undefined || s.stats.testsFailed !== undefined) row("Tests", `${s.stats.testsPassed ?? 0} passed, ${s.stats.testsFailed ?? 0} failed`);
  if (u) row("Tokens", `in ${u.inputTokens ?? 0}, out ${u.outputTokens ?? 0}, cache read ${u.cacheReadTokens ?? 0}, cache write ${u.cacheWriteTokens ?? 0}${u.costUsd !== undefined ? `, $${u.costUsd.toFixed(4)}${costNote(u)}` : ""}`);
  const le = s.stats.llmErrors;
  if (le?.count) row("Model errors", `${le.count} failed model ${le.count === 1 ? "call" : "calls"}${le.statusCode !== undefined ? `, first HTTP ${le.statusCode}` : ""}${le.error ? `: "${esc(clip(le.error, 200)!)}"` : ""}`);
  if (lat?.llmCalls) row("Latency", `${lat.llmCalls} model calls, p50 ${fmtMs(lat.llmP50Ms)}, p95 ${fmtMs(lat.llmP95Ms)}${lat.ttftP50Ms !== undefined ? `, TTFT p50 ${fmtMs(lat.ttftP50Ms)}` : ""}`);
  if (s.flags.length) row("Flags", s.flags.join(", "));
  if (violations.length) {
    const items = violations.map((v) => `${esc(clip(v.name, 100) ?? v.name)} (${v.scope})${v.comment ? `: ${esc(v.comment)}` : ""}`);
    if (violationsMore) items.push(`+${violationsMore} more`);
    row("Violations", items.join("; "));
  }
  const sw = s.stats.modelSwitch;
  const why = sw && [sw.trigger, sw.reason].filter(Boolean).join(": ");
  row("Models", [s.stats.models && Object.entries(s.stats.models).map(([k, n]) => `${k} ${n}`).join(", "), sw && `switched from ${sw.from} to ${sw.to}${sw.subagent ? " in a subagent" : ""} at +${fmtMs(sw.at - s.startedAt)}${why ? ` (${why})` : ""}${sw.count ? `, ${sw.count} switches` : ""}`, sw?.switchedCalls && `${sw.switchedCalls} calls on the other model${sw.extraUsd !== undefined ? `, $${sw.extraUsd.toFixed(4)} over ${sw.from}'s prices` : ""}`].filter(Boolean).join("; "));
  if (s.stats.redactions) row("Redacted", `${Object.entries(s.stats.redactions).map(([k, n]) => `${k} ${n}`).join(", ")}${s.flags.includes("secret:exposed") ? " (vendor tokens: rotate them)" : ""}`);
  if (s.stats.waste) row("Re-fetches", `${s.stats.waste.duplicateFetches} of ${s.stats.waste.readOnlyCalls} read-only calls repeated with the same result (~${s.stats.waste.duplicateFetchTokens} tokens)`);
  const cb = s.stats.cacheBreaks;
  if (cb) row("Cache breaks", `${cb.count}, ${cb.lostTokens} prompt tokens billed again${cb.extraUsd !== undefined ? `, $${cb.extraUsd.toFixed(4)} extra` : ""} (${Object.entries(cb.byCause).map(([k, c]) => `${k} ${c!.count}${k === "idle" && cb.byIdle ? ` (${Object.entries(cb.byIdle).map(([w, i]) => `${w} ${i!.count}`).join(", ")})` : ""}`).join(", ")})`);
  if (s.stats.weightEdits) row("Weight edits", weightsSummaryText(s.stats.weightEdits));
  for (const d of s.stats.derails ?? []) row("Derail", `${d.flag} at +${fmtMs(d.ts - s.startedAt)} (event ${d.index + 1}): ${d.detail}`);
  if (s.parent) row("Parent", `\`${s.parent.sessionId}\``);
  if (turns.length > 1) {
    lines.push("", "## Turns", "");
    for (const t of turns.slice(0, 50)) lines.push(`${t.turn}. +${fmtMs(t.at)} ${t.prompt ? `"${esc(t.prompt)}"` : "(no prompt)"} · ${t.toolCalls} tools${t.toolErrors ? ` (${t.toolErrors} failed)` : ""}${t.open ? " · under way" : ""}`);
    if (turns.length > 50) lines.push(`… ${turns.length - 50} more turns`);
  }
  // The subagent list is built first, so the timeline takes what the answer limit leaves.
  const tree = await subagentTree(index, s.id);
  const sub: string[] = [];
  if (tree.length) {
    const all: string[] = [];
    treeLines(tree, 0, all);
    sub.push("", `## Subagents (${countNodes(tree)})`, "", ...all.slice(0, SUBAGENT_LINES));
    if (all.length > SUBAGENT_LINES) sub.push(`- … ${all.length - SUBAGENT_LINES} more (use the subagents or session_tree tool with sessionId ${s.id})`);
  }
  const size = (a: string[]) => a.reduce((n, l) => n + l.length + 1, 0);
  // 200: the timeline heading and its "more entries" line.
  let room = MARKDOWN_TEXT_LIMIT - size(lines) - size(sub) - 200;
  lines.push("", "## Timeline", "");
  let shown = 0;
  for (const e of tl.slice(0, maxEntries)) {
    const l = `- \`+${fmtMs(e.at)}\` **${e.kind}** ${esc(e.text)}`;
    room -= l.length + 1;
    if (room < 0) break;
    lines.push(l);
    shown++;
  }
  if (tl.length > shown) lines.push(`- … ${tl.length - shown} more entries (use the session_get tool with a cursor)`);
  if (!tl.length) lines.push("_No events._");
  lines.push(...sub);
  return lines.join("\n") + "\n";
}
