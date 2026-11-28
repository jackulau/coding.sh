// Preference-pair mining (DPO / RLHF) from captured sessions.
// Groups sessions addressing the same or similar prompt, ranks responses by an
// explicit score (`--score`) or objective session outcome (tests passed / clean vs
// failed / flagged), and emits redacted (prompt, chosen, rejected) pairs.
import { isFailureFlag } from "../core/failure-flags.ts";
import { createRedactor, type Redactor } from "../core/redact.ts";
import type { AgentEvent, Session } from "../schema/index.ts";
import { DEFAULT_SHINGLE_SIZE, validateThreshold } from "./curate.ts";
import { DatasetError, normalizeCase } from "./dataset.ts";
import { shortHash } from "./hash.ts";
import {
  DEFAULT_DEDUPE_METHOD,
  DEFAULT_MINHASH_PERMS,
  normalizeText,
  textSimilarity,
  validateDedupeMethod,
  type DedupeMethod,
} from "./similarity.ts";
import type { Case, Split } from "./types.ts";

export const DEFAULT_PAIR_SIMILARITY = 0.85;

export type PairDropReason =
  | "no-user-message"
  | "no-assistant-message"
  | "missing-score"
  | "unpaired-prompt"
  | "below-margin"
  | "same-response"
  | "duplicate"
  | "limit";

export interface PreferencePair {
  id: string;
  prompt: string;
  chosen: string;
  rejected: string;
  chosenSessionId: string;
  rejectedSessionId: string;
  similarity: number;
  reason: string;
  scoreName?: string;
  chosenScore?: number;
  rejectedScore?: number;
  margin?: number;
  chosenAgent: string;
  rejectedAgent: string;
  chosenModel?: string;
  rejectedModel?: string;
}

export interface MinePairsOpts {
  sessions: readonly Session[];
  getEvents: (sessionId: string) => Promise<readonly AgentEvent[]>;
  /** Explicit score name to rank sessions by (e.g. "quality"). Omit for objective outcome ranking. */
  scoreName?: string;
  /** Session id -> numeric mean score for `scoreName` (required when `scoreName` is set). */
  scores?: ReadonlyMap<string, number>;
  /** Minimum difference between chosen and rejected score (default: strictly > 0). */
  minMargin?: number;
  /** Prompt similarity threshold in (0, 1] for clustering sessions onto one prompt (default 0.85). */
  similarity?: number;
  /** Similarity algorithm for prompt clustering (default "jaccard"). */
  method?: DedupeMethod;
  shingleSize?: number;
  split?: Split;
  tags?: string[];
  limit?: number;
  existing?: readonly Case[];
  redact?: Redactor;
}

export interface MinePairsReport {
  pairs: PreferencePair[];
  cases: Case[];
  sessions: number;
  clusters: number;
  kept: number;
  dropped: number;
  droppedBy: Partial<Record<PairDropReason, number>>;
}

interface Candidate {
  session: Session;
  prompt: string;
  normPrompt: string;
  response: string;
  normResponse: string;
  rank: number;
  label: string;
  score?: number;
}

function eventText(e: Pick<AgentEvent, "payload">): string | undefined {
  const p = e.payload ?? {};
  if (typeof p.text === "string" && p.text.trim()) return p.text;
  if (typeof p.content === "string" && p.content.trim()) return p.content;
  return undefined;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function bump(counts: Partial<Record<PairDropReason, number>>, reason: PairDropReason, delta = 1): void {
  counts[reason] = (counts[reason] ?? 0) + delta;
}

/** Objective session outcome rank when no explicit `--score` is given. */
function outcomeRank(s: Session): { rank: number; label: string } {
  const failedTests = (s.stats.testsFailed ?? 0) > 0;
  const passedTests = (s.stats.testsPassed ?? 0) > 0;
  const flagged = (s.flags ?? []).some(isFailureFlag);
  if (failedTests) return { rank: 1, label: "tests-failed" };
  if (flagged) return { rank: 1, label: "flagged" };
  if (passedTests) return { rank: 3, label: "tests-passed" };
  return { rank: 2, label: "clean" };
}

function pairFingerprint(normPrompt: string, normChosen: string, normRejected: string): string {
  return `${normPrompt}\u0000${normChosen}\u0000${normRejected}`;
}

/** Converts a PreferencePair into a versioned dataset Case. */
export function preferencePairToCase(pair: PreferencePair, opts: { split?: Split; tags?: readonly string[] } = {}): Case {
  const metadata: Record<string, unknown> = {
    chosen: pair.chosen,
    rejected: pair.rejected,
    chosenSessionId: pair.chosenSessionId,
    rejectedSessionId: pair.rejectedSessionId,
    similarity: pair.similarity,
    reason: pair.reason,
    chosenAgent: pair.chosenAgent,
    rejectedAgent: pair.rejectedAgent,
  };
  if (pair.scoreName !== undefined) metadata.scoreName = pair.scoreName;
  if (pair.chosenScore !== undefined) metadata.chosenScore = pair.chosenScore;
  if (pair.rejectedScore !== undefined) metadata.rejectedScore = pair.rejectedScore;
  if (pair.margin !== undefined) metadata.margin = pair.margin;
  if (pair.chosenModel !== undefined) metadata.chosenModel = pair.chosenModel;
  if (pair.rejectedModel !== undefined) metadata.rejectedModel = pair.rejectedModel;

  const tags = [
    ...new Set(["preference-pair", `agent:${pair.chosenAgent}`, `agent:${pair.rejectedAgent}`, ...(opts.tags ?? [])]),
  ];
  const raw: Record<string, unknown> = {
    id: pair.id,
    input: pair.prompt,
    expected: pair.chosen,
    sourceSessionId: pair.chosenSessionId,
    tags,
    metadata,
  };
  if (opts.split) raw.split = opts.split;
  return normalizeCase(raw, `pair ${pair.id}`);
}

/** Serializes preference pairs as standard DPO JSONL (`prompt`, `chosen`, `rejected`, plus metadata). */
export function pairsToJsonl(pairs: readonly PreferencePair[]): string {
  return pairs.map((p) => JSON.stringify(p)).join("\n") + (pairs.length ? "\n" : "");
}

/**
 * Mines preference pairs `(prompt, chosen, rejected)` from captured sessions.
 * All extracted prompt and response text passes through `createRedactor()` before leaving.
 */
export async function minePreferencePairs(opts: MinePairsOpts): Promise<MinePairsReport> {
  const similarity = opts.similarity ?? DEFAULT_PAIR_SIMILARITY;
  validateThreshold(similarity, "--similarity");
  const method = validateDedupeMethod(opts.method ?? DEFAULT_DEDUPE_METHOD, "--dedupe-method");
  const shingleSize = opts.shingleSize ?? DEFAULT_SHINGLE_SIZE;
  const minMargin = opts.minMargin ?? 0;
  if (typeof minMargin !== "number" || !Number.isFinite(minMargin) || minMargin < 0) {
    throw new DatasetError(`--min-margin must be a non-negative finite number, got ${minMargin}`);
  }
  if (opts.limit !== undefined && (!Number.isSafeInteger(opts.limit) || opts.limit < 1)) {
    throw new DatasetError(`--limit must be a whole number of at least 1, got ${opts.limit}`);
  }

  const redact = opts.redact ?? createRedactor();
  const droppedBy: Partial<Record<PairDropReason, number>> = {};
  const candidates: Candidate[] = [];

  for (const s of opts.sessions) {
    if (opts.scoreName !== undefined && !opts.scores?.has(s.id)) {
      bump(droppedBy, "missing-score");
      continue;
    }
    const events = await opts.getEvents(s.id);
    const sorted = events.map((e, i) => [e, i] as const).sort((a, b) => a[0].ts - b[0].ts || a[1] - b[1]).map(([e]) => e);
    const firstUser = sorted.find((e) => e.kind === "user.message" && eventText(e) !== undefined);
    if (!firstUser) {
      bump(droppedBy, "no-user-message");
      continue;
    }
    let lastAssistant: AgentEvent | undefined;
    for (let i = sorted.length - 1; i >= 0; i--) {
      const e = sorted[i]!;
      if (e.kind === "assistant.message" && eventText(e) !== undefined) {
        lastAssistant = e;
        break;
      }
    }
    if (!lastAssistant) {
      bump(droppedBy, "no-assistant-message");
      continue;
    }
    const prompt = redact.string(eventText(firstUser)!);
    const response = redact.string(eventText(lastAssistant)!);
    const normPrompt = normalizeText(prompt);
    const normResponse = normalizeText(response);
    if (!normPrompt) {
      bump(droppedBy, "no-user-message");
      continue;
    }
    if (!normResponse) {
      bump(droppedBy, "no-assistant-message");
      continue;
    }
    if (opts.scoreName !== undefined) {
      const score = opts.scores!.get(s.id)!;
      candidates.push({ session: s, prompt, normPrompt, response, normResponse, rank: score, label: opts.scoreName, score });
    } else {
      const { rank, label } = outcomeRank(s);
      candidates.push({ session: s, prompt, normPrompt, response, normResponse, rank, label });
    }
  }

  // Cluster candidates by normalized prompt similarity.
  interface Cluster {
    anchor: Candidate;
    members: { cand: Candidate; sim: number }[];
  }
  const clusters: Cluster[] = [];
  const exactMap = new Map<string, Cluster>();
  const simOpts = { method, shingleSize, numPerm: DEFAULT_MINHASH_PERMS };

  for (const cand of candidates) {
    const exact = exactMap.get(cand.normPrompt);
    if (exact) {
      exact.members.push({ cand, sim: 1 });
      continue;
    }
    let bestCluster: Cluster | undefined;
    let bestSim = 0;
    for (const cl of clusters) {
      const sim = textSimilarity(cand.normPrompt, cl.anchor.normPrompt, simOpts);
      if (sim >= similarity && sim > bestSim) {
        bestSim = sim;
        bestCluster = cl;
      }
    }
    if (bestCluster) {
      bestCluster.members.push({ cand, sim: bestSim });
    } else {
      const cl: Cluster = { anchor: cand, members: [{ cand, sim: 1 }] };
      clusters.push(cl);
      exactMap.set(cand.normPrompt, cl);
    }
  }

  // Seed seen fingerprints from existing dataset cases so repeated runs don't duplicate pairs.
  const seen = new Set<string>();
  for (const c of opts.existing ?? []) {
    const p = typeof c.input === "string" ? normalizeText(c.input) : "";
    const ch = typeof c.metadata?.chosen === "string" ? normalizeText(c.metadata.chosen) : typeof c.expected === "string" ? normalizeText(c.expected) : "";
    const rej = typeof c.metadata?.rejected === "string" ? normalizeText(c.metadata.rejected) : "";
    if (p && ch && rej) seen.add(pairFingerprint(p, ch, rej));
  }

  const pairs: PreferencePair[] = [];
  const cases: Case[] = [];
  let droppedPairs = 0;

  for (const cl of clusters) {
    if (cl.members.length < 2) {
      bump(droppedBy, "unpaired-prompt");
      droppedPairs++;
      continue;
    }
    // Sort best-first (highest rank, then newest session, then session id).
    const ordered = [...cl.members].sort(
      (a, b) =>
        b.cand.rank - a.cand.rank ||
        b.cand.session.startedAt - a.cand.session.startedAt ||
        (a.cand.session.id < b.cand.session.id ? -1 : a.cand.session.id > b.cand.session.id ? 1 : 0),
    );
    // Greedy disjoint pairing: pair highest-ranked with lowest-ranked candidates.
    let lo = 0;
    let hi = ordered.length - 1;
    while (lo < hi) {
      const best = ordered[lo]!.cand;
      const worst = ordered[hi]!.cand;
      lo++;
      hi--;
      const diff = best.rank - worst.rank;
      const passesMargin = minMargin > 0 ? diff >= minMargin : diff > 0;
      if (!passesMargin) {
        bump(droppedBy, "below-margin");
        droppedPairs++;
        continue;
      }
      if (best.normResponse === worst.normResponse) {
        bump(droppedBy, "same-response");
        droppedPairs++;
        continue;
      }
      const fp = pairFingerprint(best.normPrompt, best.normResponse, worst.normResponse);
      if (seen.has(fp)) {
        bump(droppedBy, "duplicate");
        droppedPairs++;
        continue;
      }
      if (opts.limit !== undefined && pairs.length >= opts.limit) {
        bump(droppedBy, "limit");
        droppedPairs++;
        continue;
      }
      seen.add(fp);
      const pairSim = best.normPrompt === worst.normPrompt ? 1 : round4(textSimilarity(best.normPrompt, worst.normPrompt, simOpts));
      const margin = round4(diff);
      const reason =
        opts.scoreName !== undefined
          ? `score:${opts.scoreName} (+${margin})`
          : `${best.label} vs ${worst.label}`;
      const id = `p_${shortHash({ prompt: best.prompt, chosen: best.response, rejected: worst.response })}`;
      const pair: PreferencePair = {
        id,
        prompt: best.prompt,
        chosen: best.response,
        rejected: worst.response,
        chosenSessionId: best.session.id,
        rejectedSessionId: worst.session.id,
        similarity: pairSim,
        reason,
        chosenAgent: best.session.agent,
        rejectedAgent: worst.session.agent,
      };
      if (opts.scoreName !== undefined) {
        pair.scoreName = opts.scoreName;
        pair.chosenScore = round4(best.score!);
        pair.rejectedScore = round4(worst.score!);
        pair.margin = margin;
      }
      if (best.session.model) pair.chosenModel = best.session.model;
      if (worst.session.model) pair.rejectedModel = worst.session.model;
      pairs.push(pair);
      cases.push(preferencePairToCase(pair, { split: opts.split, tags: opts.tags }));
    }
  }

  const candidateDrops =
    (droppedBy["no-user-message"] ?? 0) +
    (droppedBy["no-assistant-message"] ?? 0) +
    (droppedBy["missing-score"] ?? 0);

  return {
    pairs,
    cases,
    sessions: opts.sessions.length,
    clusters: clusters.length,
    kept: pairs.length,
    dropped: candidateDrops + droppedPairs,
    droppedBy,
  };
}
