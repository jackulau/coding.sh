// A whole multi-agent run as one tree: a parent session, the subagents it
// spawned, their subagents, and (when a fan-out of separate agent processes
// shares a run id) every top-level agent of the run. Relationships are derived,
// not stored: a child session already carries its parent (Session.parent, set
// by ingest from the transcript's sidechain/subagent links or the proxy's
// per-call parent), and children are the sessions that name it as their parent.
// So no field is added to Session and no fold changes; buildTree walks the
// links the store already indexes (parent_session_id, run_id).
import type { IndexStore } from "./types.ts";
import type { Session, Usage } from "../schema/index.ts";
import { failureFlags } from "./sessions.ts";

/** How deep the subagent walk goes (a guard against a cycle the parent links should never form). */
const MAX_DEPTH = 64;

export interface TreeNode {
  session: Session;
  /** Subagent sessions, oldest first. */
  children: TreeNode[];
  /** 0 for a root, 1 for its subagents, and so on. */
  depth: number;
  /**
   * Set on a run tree's root that is not in the run: the session that started some of the run's
   * agents (an orchestrator that set CODING_SH_RUN_ID for its fan-out), shown so they nest under it.
   * Only those agents are its children, and it is left out of the totals and the worst node.
   */
  outside?: true;
  /** Set on a run's top-level agent that nests under an `outside` root: a root of the run, at depth 1. */
  top?: true;
}

/** True for a top-level agent: a root, or a run's agent under the orchestrator outside the run. */
export const isTop = (n: TreeNode): boolean => n.depth === 0 || n.top === true;

/** Rolled-up totals over a whole tree (or subtree): every node counted once. */
export interface TreeTotals {
  /** Sessions in the tree, the root(s) included. */
  sessions: number;
  usage: Usage;
  toolCalls: number;
  toolErrors: number;
  filesChanged: number;
  /** First start to last end across the tree, when both are known. */
  wallMs?: number;
  /** Every failure flag seen anywhere in the tree, worst first. */
  flags: string[];
}

export interface Tree {
  /**
   * Roots of the run. A session tree has one (the top-level agent the session
   * belongs to). A run tree (grouped by run id) has one per top-level process.
   */
  roots: TreeNode[];
  /** Set when the tree was gathered by run id rather than from one session. */
  runId?: string;
  /** Set on a run tree: the run's top-level agents, its sessions whose parent is not in the run. */
  agents?: number;
  /** Set on a tree built from a subagent (buildSubtree): the sessions above its root, the top-level agent first. */
  ancestors?: Session[];
  totals: TreeTotals;
  /** Nodes in tree order (depth-first, roots first), for a flat render. */
  flat: TreeNode[];
}

/** Failure flags worst first, so a tree reports the most serious one it holds. */
const FLAG_SEVERITY = [
  "test-tamper",
  "secret:exposed",
  "unapproved-action",
  "premature-completion",
  "repeated-tool-failure",
  "looping",
  "failure-streak",
  "no-progress",
  "churn",
  "context-thrash",
  "stalled",
  "no-verification",
  "text-tool-call",
  "model:switch",
  "model:fallback",
  "refusal",
  "duplicate-fetch",
  "skill-copy-conflict",
  "compaction",
] as const;

const severity = (flag: string): number => {
  const i = (FLAG_SEVERITY as readonly string[]).indexOf(flag);
  return i === -1 ? FLAG_SEVERITY.length : i;
};

/** Failure flags of a session (tags like `gateway:vercel` left out), worst first. */
export function worstFirst(flags: readonly string[]): string[] {
  return [...failureFlags(flags)].sort((a, b) => severity(a) - severity(b));
}

/**
 * The top-level session `id` belongs to: walk Session.parent up to the session
 * with no parent (or whose parent was never captured). Returns `id` itself when
 * it is already top-level, and stops on a missing or repeated link.
 */
export async function rootOf(index: IndexStore, id: string): Promise<string> {
  const s = await index.getSession(id);
  return s ? ((await ancestorsOf(index, s))[0]?.id ?? s.id) : id;
}

/**
 * The sessions above `session`, the top-level agent first: the walk rootOf does.
 * Empty when the session is top-level or its parent was never captured.
 */
async function ancestorsOf(index: IndexStore, session: Session): Promise<Session[]> {
  const seen = new Set<string>([session.id]);
  const up: Session[] = [];
  let cur = session;
  for (let hop = 0; cur.parent?.sessionId && hop < MAX_DEPTH; hop++) {
    const parentId = cur.parent.sessionId;
    if (seen.has(parentId)) break;
    const parent = await index.getSession(parentId);
    if (!parent) break; // parent process never captured: treat this session as the root
    seen.add(parentId);
    up.push(parent);
    cur = parent;
  }
  return up.reverse();
}

/**
 * The subtree rooted at `session`, reading child sessions (Session.parent) breadth by node.
 * Every child is read: a limit keeps the newest and drops the first subagents, and the
 * totals would then count the limit.
 */
async function nodeOf(index: IndexStore, session: Session, depth: number, seen: Set<string>): Promise<TreeNode> {
  if (depth >= MAX_DEPTH) return { session, children: [], depth };
  const kids = await index.listSessions({ parentSessionId: session.id });
  kids.sort((a, b) => a.startedAt - b.startedAt);
  const children: TreeNode[] = [];
  for (const k of kids) {
    if (seen.has(k.id)) continue; // a link cycle, or a child reachable two ways
    seen.add(k.id);
    children.push(await nodeOf(index, k, depth + 1, seen));
  }
  return { session, children, depth };
}

/** Depth-first flatten, roots first. */
function flatten(nodes: TreeNode[], out: TreeNode[] = []): TreeNode[] {
  for (const n of nodes) {
    out.push(n);
    flatten(n.children, out);
  }
  return out;
}

const addToken = (into: Usage, u: Usage | undefined, k: keyof Usage): void => {
  const v = u?.[k];
  if (typeof v === "number" && Number.isFinite(v)) (into[k] as number) = ((into[k] as number) ?? 0) + v;
};

/** Sum the stats of every node in the trees into one rollup. */
export function treeTotals(roots: TreeNode[]): TreeTotals {
  const nodes = flatten(roots).filter((n) => !n.outside);
  const usage: Usage = {};
  let toolCalls = 0;
  let toolErrors = 0;
  let filesChanged = 0;
  let minStart = Infinity;
  let maxEnd = -Infinity;
  const flags = new Set<string>();
  for (const { session: s } of nodes) {
    const u = s.stats.usage;
    for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd"] as const) addToken(usage, u, k);
    toolCalls += s.stats.toolCalls;
    toolErrors += s.stats.toolErrors;
    filesChanged += s.stats.filesChanged;
    minStart = Math.min(minStart, s.startedAt);
    if (s.endedAt !== undefined) maxEnd = Math.max(maxEnd, s.endedAt);
    for (const f of failureFlags(s.flags)) flags.add(f);
  }
  const totals: TreeTotals = {
    sessions: nodes.length,
    usage,
    toolCalls,
    toolErrors,
    filesChanged,
    flags: [...flags].sort((a, b) => severity(a) - severity(b)),
  };
  if (minStart !== Infinity && maxEnd !== -Infinity && maxEnd >= minStart) totals.wallMs = maxEnd - minStart;
  return totals;
}

/**
 * The node that most wants attention: the one with the worst failure flag,
 * ties broken by cost, then by tool errors. Subagents are preferred over the
 * root when they tie, since the loop-level question is which subagent to fix.
 * Returns undefined when nothing in the tree is flagged.
 */
export function worstNode(roots: TreeNode[]): TreeNode | undefined {
  let best: TreeNode | undefined;
  let bestKey: [number, number, number, number] | undefined;
  for (const n of flatten(roots)) {
    if (n.outside) continue;
    const flags = worstFirst(n.session.flags);
    if (!flags.length) continue;
    const key: [number, number, number, number] = [
      severity(flags[0]!),
      -(n.session.stats.usage?.costUsd ?? 0),
      -n.session.stats.toolErrors,
      isTop(n) ? 1 : 0, // prefer a subagent over the root on a tie
    ];
    if (!bestKey || lessKey(key, bestKey)) {
      best = n;
      bestKey = key;
    }
  }
  return best;
}

/** What session_tree's sort and tree --sort rank nodes by. */
export const TREE_SORTS = ["cost", "duration", "tokens", "toolErrors"] as const;
export type TreeSort = (typeof TREE_SORTS)[number];

/** A session's own number for `by`: undefined when it has none (no cost or tokens reported, or still running). */
export function nodeMetric(s: Session, by: TreeSort): number | undefined {
  const u = s.stats.usage;
  if (by === "cost") return u?.costUsd;
  if (by === "duration") return s.endedAt !== undefined ? s.endedAt - s.startedAt : undefined;
  if (by === "tokens") return u?.inputTokens === undefined && u?.outputTokens === undefined ? undefined : (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
  return s.stats.toolErrors;
}

/**
 * Every node of the tree, highest `by` first, ties in tree order and nodes without the number last.
 * A run's orchestrator (outside) is left out, as it is from the totals and the worst node.
 */
export function rankNodes(roots: TreeNode[], by: TreeSort): TreeNode[] {
  const value = (n: TreeNode): number => nodeMetric(n.session, by) ?? -Infinity;
  return flatten(roots)
    .filter((n) => !n.outside)
    .sort((a, b) => value(b) - value(a) || 0);
}

/** One page of ranked nodes (`limit` from `offset`), each without its children. */
export function pageRanked(ranked: readonly TreeNode[], offset: number, limit: number): TreePage {
  const end = offset + limit;
  const roots = ranked.slice(offset, end).map((n): TreeNode => ({ ...n, children: [] }));
  return ranked.length > end ? { roots, next: end } : { roots };
}
/** The node that cost the most, a run's orchestrator left out. Undefined when no node cost anything. */
export function costliestNode(roots: TreeNode[]): TreeNode | undefined {
  const top = rankNodes(roots, "cost")[0];
  return top && (top.session.stats.usage?.costUsd ?? 0) > 0 ? top : undefined;
}

/** The sessions with a failure flag, worst first as worstNode ranks them: worst flag, then cost, then tool errors. */
export function worstSessions(sessions: Session[]): Session[] {
  const ranked = sessions.flatMap((s) => {
    const flags = worstFirst(s.flags);
    return flags.length ? [{ s, key: [severity(flags[0]!), -(s.stats.usage?.costUsd ?? 0), -s.stats.toolErrors, 0] as [number, number, number, number] }] : [];
  });
  return ranked.sort((a, b) => (lessKey(a.key, b.key) ? -1 : lessKey(b.key, a.key) ? 1 : 0)).map((r) => r.s);
}

const lessKey = (a: [number, number, number, number], b: [number, number, number, number]): boolean => {
  for (let i = 0; i < a.length; i++) {
    if (a[i]! < b[i]!) return true;
    if (a[i]! > b[i]!) return false;
  }
  return false;
};

/** Nodes a tree reply (`tree --json`, MCP session_tree) carries unless the caller asks for another count. */
export const TREE_PAGE_NODES = 50;

/** One page of a tree: its nodes, and where the next page starts when nodes are left. */
export interface TreePage {
  /** The page's nodes, each under its parent when the parent is on the page too, else at the top. */
  roots: TreeNode[];
  /** Offset of the next page. */
  next?: number;
}

/**
 * `limit` nodes of a tree from `offset`, counted in tree order (depth-first, as Tree.flat).
 * A parent always comes before its children, so a node whose parent was on an earlier page
 * comes back at the top of this one; its depth and its session's parent say where it hangs.
 */
export function pageTree(roots: readonly TreeNode[], offset: number, limit: number): TreePage {
  const end = offset + limit;
  const page: TreeNode[] = [];
  let seen = 0;
  const walk = (nodes: readonly TreeNode[], into: TreeNode[]): void => {
    for (const n of nodes) {
      if (seen >= end) {
        seen++; // one past the page is enough to know more are left
        return;
      }
      let kids = into;
      if (seen++ >= offset) {
        const copy: TreeNode = { session: n.session, children: [], depth: n.depth };
        if (n.outside) copy.outside = true;
        if (n.top) copy.top = true;
        into.push(copy);
        kids = copy.children;
      }
      walk(n.children, kids);
    }
  };
  walk(roots, page);
  return seen > end ? { roots: page, next: end } : { roots: page };
}

/** The whole tree the session `id` belongs to (its top-level agent down through every subagent). */
export async function buildSessionTree(index: IndexStore, id: string): Promise<Tree | undefined> {
  const rootId = await rootOf(index, id);
  const root = await index.getSession(rootId);
  if (!root) return undefined;
  const seen = new Set<string>([root.id]);
  const node = await nodeOf(index, root, 0, seen);
  return { roots: [node], totals: treeTotals([node]), flat: flatten([node]) };
}

/**
 * The tree under the session `id`: the session and every subagent below it, with the
 * sessions above it in `ancestors`. Depths count from the top-level agent, as in
 * buildSessionTree, so the root's depth is the number of ancestors. From a top-level
 * session it is the tree buildSessionTree builds.
 */
export async function buildSubtree(index: IndexStore, id: string): Promise<Tree | undefined> {
  const session = await index.getSession(id);
  if (!session) return undefined;
  const ancestors = await ancestorsOf(index, session);
  const seen = new Set<string>([...ancestors.map((a) => a.id), session.id]);
  const node = await nodeOf(index, session, ancestors.length, seen);
  const tree: Tree = { roots: [node], totals: treeTotals([node]), flat: flatten([node]) };
  if (ancestors.length) tree.ancestors = ancestors;
  return tree;
}

/**
 * The subagent sessions under `session`, oldest first, each with its own subagents: the walk
 * buildSessionTree does, from this session down (depth 1 for its direct subagents).
 */
export async function subagentsOf(index: IndexStore, session: Session): Promise<TreeNode[]> {
  return (await nodeOf(index, session, 0, new Set<string>([session.id]))).children;
}

/**
 * The whole run grouped by run id: every session stamped with `runId` (a fan-out of separate agent
 * processes whose orchestrator set CODING_SH_RUN_ID) and the subagents under each. The run's
 * top-level agents are its sessions whose parent is not in the run. One whose parent was captured
 * (the orchestrator, linked by the hook's spawnedBy marker) nests under that parent, which is shown
 * as an `outside` root holding only the run's agents. Every session of the run is read: no cap.
 * Undefined when no session carries the run id.
 */
export async function buildRunTree(index: IndexStore, runId: string, opts: { project?: string } = {}): Promise<Tree | undefined> {
  const members = await index.listSessions({ runId, ...(opts.project !== undefined ? { project: opts.project } : {}) });
  if (!members.length) return undefined;
  const inRun = new Set(members.map((s) => s.id));
  const byStart = (a: Session, b: Session): number => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  // The run's part of the tree comes from the members already read. The store is asked for a
  // member's children only when it holds more of them than the run does (a subagent without the
  // run id), counted for every member in one query where the store can.
  const kidsInRun = new Map<string, Session[]>();
  for (const s of members) {
    const pid = s.parent?.sessionId;
    if (pid === undefined || !inRun.has(pid)) continue;
    const kids = kidsInRun.get(pid);
    if (kids) kids.push(s);
    else kidsInRun.set(pid, [s]);
  }
  const counts = index.childCounts ? await index.childCounts([...inRun]) : undefined;
  const seen = new Set<string>();
  const walk = async (session: Session, depth: number): Promise<TreeNode> => {
    if (depth >= MAX_DEPTH) return { session, children: [], depth };
    let kids = kidsInRun.get(session.id) ?? [];
    if (!counts || (counts[session.id] ?? 0) > kids.length) kids = await index.listSessions({ parentSessionId: session.id });
    const children: TreeNode[] = [];
    for (const k of [...kids].sort(byStart)) {
      if (seen.has(k.id)) continue; // a link cycle, or a child reachable two ways
      seen.add(k.id);
      children.push(inRun.has(k.id) ? await walk(k, depth + 1) : await nodeOf(index, k, depth + 1, seen));
    }
    return { session, children, depth };
  };

  const tops = members.filter((s) => !s.parent?.sessionId || !inRun.has(s.parent.sessionId)).sort(byStart);
  for (const s of tops) seen.add(s.id);
  // Each top-level agent under the parent outside the run that started it, when that parent was
  // captured (null: looked up and not found). A project-scoped read shows no parent from outside the run.
  const outside = new Map<string, TreeNode | null>();
  const roots: TreeNode[] = [];
  for (const s of tops) {
    const pid = s.parent?.sessionId;
    if (pid !== undefined && opts.project === undefined && !outside.has(pid) && !seen.has(pid)) {
      const parent = await index.getSession(pid);
      const holder: TreeNode | null = parent ? { session: parent, children: [], depth: 0, outside: true } : null;
      outside.set(pid, holder);
      if (holder) {
        seen.add(pid);
        roots.push(holder);
      }
    }
    const holder = pid !== undefined ? outside.get(pid) : undefined;
    if (holder) holder.children.push({ ...(await walk(s, 1)), top: true });
    else roots.push(await walk(s, 0));
  }
  // A member the walk did not reach (a parent link cycle inside the run, or deeper than MAX_DEPTH)
  // is a root of its own; one reached from an earlier such root is not.
  let agents = tops.length;
  for (const s of members.sort(byStart)) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    roots.push(await walk(s, 0));
    agents++;
  }
  roots.sort((a, b) => byStart(a.session, b.session));
  return { roots, runId, agents, totals: treeTotals(roots), flat: flatten(roots) };
}
