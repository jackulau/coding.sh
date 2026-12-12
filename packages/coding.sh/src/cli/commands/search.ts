// coding.sh search <text> [--where <query>]
import { isoMs } from "../../core/dates.ts";
import { rejectFlagTypos } from "../../query/flag-typos.ts";
import { searchWhere } from "../../query/run.ts";
import { positiveInt, UsageError } from "../args.ts";
import { printedRefs } from "../../core/session-ref.ts";
import { rerunWith } from "../next-steps.ts";
import { agentQuery, agentsFlag, autoIngest, emptyStateNext, pendingField, queryCliError, readIngest, oneLine, rejectAgentTypos, resolveWhere, str, whereFlag, withContext } from "../common.ts";
import { ago, clean } from "../output.ts";
import type { CommandContext } from "../types.ts";

export async function run(c: CommandContext): Promise<number> {
  const { out } = c;
  const text = c.positionals.join(" ").trim();
  // `search ""` or `search "  "` is the missing argument it looks like, not a search that matches nothing.
  if (!text) throw new UsageError("Missing argument <TEXT>: the search text is blank. Usage: coding.sh search <TEXT>...", { reason: "missing_argument" });
  const typedWhere = whereFlag(c);
  const limitFlag = positiveInt(c.flags.limit, "limit");
  const agents = agentsFlag(c);
  return withContext(c, async (ctx) => {
    const userWhere = await resolveWhere(ctx, typedWhere, str(c.flags.where));
    const limit = limitFlag ?? userWhere?.limit ?? 20;
    // --agent picks sessions by the session's agent, as `sessions --agent` does: a Claude Code session hosted
    // by T3 Code is t3code, though its events carry claude-code.
    const where = agents.length ? agentQuery(agents, userWhere) : userWhere;
    const backlog = await autoIngest(ctx, readIngest(c));
    const project = str(c.flags.project);
    // One hit past the limit says whether the limit cut the list; the matches are not counted (a
    // common word matches most events). A longer limit only appends hits, so the first `limit` stay.
    const opts = { limit: limit + 1, ...(project ? { project } : {}) };
    const found = where ? await searchWhere(ctx.index, text, where, opts).catch((e) => Promise.reject(queryCliError(e))) : await ctx.index.search(text, opts);
    const more = found.length > limit;
    const hits = found.slice(0, limit);
    // Nothing matched: an --agent or flag: value typed wrong is named, as `sessions` does.
    if (!hits.length) {
      await rejectAgentTypos(ctx.index, agents);
      await rejectFlagTypos(ctx.index, undefined, userWhere);
    }
    if (out.json) {
      // The session's agent, not the event's: the same one `sessions` reports.
      const agentOf = new Map<string, string>();
      for (const id of new Set(hits.map((h) => h.event.sessionId))) {
        const s = await ctx.index.getSession(id);
        if (s) agentOf.set(id, s.agent);
      }
      const doc: Record<string, unknown> = { query: text, hits: hits.map((h) => ({ sessionId: h.event.sessionId, eventId: h.event.id, agent: agentOf.get(h.event.sessionId) ?? h.event.agent, kind: h.event.kind, ts: isoMs(h.event.ts) ?? null, snippet: h.snippet })) };
      if (more) doc.more = true;
      out.data({ ...doc, ...pendingField(backlog) });
      return 0;
    }
    if (!hits.length) {
      out.note(`No matches for ${JSON.stringify(text)}`);
      await emptyStateNext(out, c.env, ctx.index);
      return 0;
    }
    const tty = out.stdoutTTY;
    // Every stored id is read only when a hit's session id prints shorter: one that is long, needs
    // quoting, or is `latest` or `last` (the word opens the newest session).
    const refs = await printedRefs(ctx.index, { whole: hits.map((h) => h.event.sessionId) });
    out.table(
      ["SESSION", "KIND", "WHEN", "MATCH"],
      hits.map((h) => [refs.whole(h.event.sessionId), h.event.kind, ago(h.event.ts), oneLine(clean(h.snippet), tty ? 80 : 10_000)]),
    );
    if (more) {
      out.note(`Showing ${limit === 1 ? "the first match" : `the first ${limit} matches`}; more match`);
      out.next("See more", rerunWith(c, ["search", ...c.positionals], "limit", String(limit * 5), { short: "n" }));
    }
    return 0;
  }, { create: false });
}
