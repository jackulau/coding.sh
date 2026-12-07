// A score name typed wrong (`--where score.kindd:bug`, `--facets score.kindd`). After a query finds
// nothing, each score it names that no stored score has (with that source, when it names one) gets
// a line that says so and lists the score names that exist, so the typo is plain. A score that
// exists makes no line: the empty result is about its values, not its name.
import { suggest } from "../cli/args.ts";
import type { IndexStore, ScoreFilter, ScoreNameCount } from "../core/types.ts";
import { printScoreRef, sameScoreRef, type Node, type ScoreRef } from "./where.ts";

/** Score names a line lists, the most scored first. */
const SHOWN = 5;

/** The scores a query's `score.<name>` and `has:score.<name>` clauses read outside a negation, each once. */
export function scoreRefs(n: Node | undefined): ScoreRef[] {
  const out: ScoreRef[] = [];
  const walk = (x: Node): void => {
    if (x.t === "and" || x.t === "or") x.items.forEach(walk);
    else if (x.t === "cmp" && x.score) {
      const ref = x.score;
      if (!out.some((r) => sameScoreRef(r, ref))) out.push(ref);
    }
  };
  if (n) walk(n);
  return out;
}

/**
 * After an empty result: one line per score in `refs` that no stored score has, naming the score
 * names that exist. Each ref costs one indexed lookup; the names are read once, on the first miss.
 * None on a store that keeps no scores.
 */
export async function missingScoreLines(index: IndexStore, refs: readonly ScoreRef[]): Promise<string[]> {
  if (!refs.length || !index.listScores || !index.scoreNames) return [];
  const lines: string[] = [];
  let stored: ScoreNameCount[] | undefined;
  for (const ref of refs) {
    const f: ScoreFilter = { name: ref.name, limit: 1 };
    if (ref.source) f.source = ref.source;
    if ((await index.listScores(f)).length) continue;
    stored ??= await index.scoreNames();
    const sources = stored.filter((s) => s.name === ref.name).map((s) => s.source);
    if (sources.length) {
      // Without a source the lookup above would have found it.
      if (ref.source) lines.push(`No ${JSON.stringify(ref.name)} score comes from ${ref.source}; its scores come from ${sources.join(", ")}, e.g. ${printScoreRef({ name: ref.name, source: sources[0]! })}`);
      continue;
    }
    if (!stored.length) {
      lines.push(`No score is named ${JSON.stringify(ref.name)}: no session or turn has a score yet`);
      continue;
    }
    // Each name once, the most scored first.
    const byName = new Map<string, number>();
    for (const s of stored) byName.set(s.name, (byName.get(s.name) ?? 0) + s.count);
    const names = [...byName].sort((a, b) => b[1] - a[1]).map(([name]) => name);
    const near = suggest(ref.name, names);
    const shown = names.slice(0, SHOWN).map((name) => printScoreRef({ name })).join(", ");
    const more = names.length > SHOWN ? `, and ${names.length - SHOWN} more` : "";
    lines.push(`No score is named ${JSON.stringify(ref.name)}${near !== undefined ? `; did you mean ${printScoreRef({ name: near })}?` : "."} Scores here: ${shown}${more}`);
  }
  return lines;
}
