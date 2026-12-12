// coding.sh refine mine: failure patterns across this repo's recent sessions
// (src/refine/mine.ts): repeated error signatures, repeated user instructions,
// session flags and failed eval runs, ranked, each with an evidence count and
// example sessions. $0: no model call. `--json` is the input `refine propose`
// and agents read.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadSuite, suiteDirs, taskDirs } from "../../eval/suite-spec.ts";
import { taskJsonId } from "../../eval/task.ts";
import { formatFindings, mineFindings, type MinSupport } from "../../refine/mine.ts";
import { parseSince, positiveInt, suggest, UsageError } from "../args.ts";
import { list, str, withContext } from "../common.ts";
import { rerunWith, widerSince } from "../next-steps.ts";
import { plural } from "../output.ts";
import type { CommandContext } from "../types.ts";
import { gitRoot } from "./exp-ab.ts";

/** "3" (sessions; days stay 2) or "3,2" (sessions, days). */
export function parseMinSupport(v: string | undefined): Partial<MinSupport> {
  if (v === undefined) return {};
  const m = /^\s*(\d+)\s*(?:,\s*(\d+)\s*)?$/.exec(v);
  if (!m || Number(m[1]) < 1 || (m[2] !== undefined && Number(m[2]) < 1)) throw new UsageError(`--min-support takes SESSIONS or SESSIONS,DAYS (whole numbers of at least 1), got ${JSON.stringify(v)}`, { reason: "invalid_argument", suggestion: "coding.sh refine mine --min-support 3,2" });
  return { sessions: Number(m[1]), ...(m[2] !== undefined ? { days: Number(m[2]) } : {}) };
}

/**
 * Ids of the tasks in the suites under `<repo>/evals`, as `eval run` and
 * `refine test` store them. An eval run works in a scratch directory, and a
 * suite task with no start of its own starts from an empty tree, so this is
 * what ties those runs to the repo. A suite or task that can't be read is skipped.
 */
export async function suiteTaskIds(repo: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const dir of suiteDirs(repo)) {
    const tasks = await loadSuite(dir).then(taskDirs, () => []);
    for (const t of tasks) {
      try {
        const id = taskJsonId(JSON.parse(readFileSync(join(t, "task.json"), "utf8")) as { id?: unknown; name?: unknown });
        if (id) ids.add(id);
      } catch {
        // not a task `eval run` could have run
      }
    }
  }
  return ids;
}

/**
 * This command from its flags: what the printed steps rerun when it runs in-process, with no
 * command line (c.argv). From main() the steps rerun the command line as given.
 */
function mineArgs(c: CommandContext): string[] {
  const args = ["refine", "mine"];
  for (const flag of ["since", "repo", "min-support"]) {
    const v = str(c.flags[flag]);
    if (v !== undefined) args.push(`--${flag}`, v);
  }
  const limit = c.flags.limit;
  if (typeof limit === "number" || typeof limit === "string") args.push("--limit", String(limit));
  for (const v of list(c.flags.agent)) args.push("--agent", v);
  return args;
}

/** A --min-support under `min`: at most 2 sessions on 1 day, or 1,1 when `min` is 2,1 or lower already. */
export function lowerBar(min: MinSupport): string {
  return min.sessions > 2 || min.days > 1 ? `${Math.min(min.sessions, 2)},1` : "1,1";
}

export async function refineMine(c: CommandContext): Promise<number> {
  const { out } = c;
  // The steps rerun this command as typed: the next run then keeps the window, the repo, the agents, the bar and the limit.
  const fallback = mineArgs(c);
  const since = parseSince(str(c.flags.since) ?? "30d");
  const repoFlag = str(c.flags.repo);
  const repo = repoFlag === "all" ? undefined : repoFlag ? resolve(c.cwd, repoFlag) : (gitRoot(c.cwd) ?? c.cwd);
  const minSupport = parseMinSupport(str(c.flags["min-support"]));
  const limit = positiveInt(c.flags.limit, "limit") ?? 20;
  const agents = list(c.flags.agent);
  return withContext(c, async (ctx) => {
    const r = await mineFindings({ index: ctx.index, since, ...(repo ? { repo, repoTaskIds: await suiteTaskIds(repo) } : {}), ...(agents.length ? { agents } : {}), minSupport, limit });
    if (out.json) {
      out.data({ since: new Date(since).toISOString(), repo: repo ?? "all", analyzed: r.analyzed, evalRuns: r.evalRuns, minSupport: r.minSupport, belowSupport: r.belowSupport, supported: r.supported, findings: r.findings, agentsSeen: r.agentsSeen });
      return 0;
    }
    const read = `${plural(r.analyzed, "session")}${r.evalRuns ? ` and ${plural(r.evalRuns, "eval run")}` : ""}`;
    if (r.agentsSeen) {
      const seen = r.agentsSeen.map((a) => `${a.agent} (${a.sessions})`).join(", ");
      const total = r.agentsSeen.reduce((n, a) => n + a.sessions, 0);
      out.note(`No session of ${agents.join(", ")} since ${new Date(since).toISOString().slice(0, 10)}${repo ? ` under ${repo}` : ""}: the ${plural(total, "session")} ${total === 1 ? "is" : "are"} ${seen}`);
      const names = r.agentsSeen.map((a) => a.agent);
      out.next("Mine the sessions of an agent seen here", rerunWith(c, fallback, "agent", suggest(agents[0]!, names) ?? names[0]!));
      return 0;
    }
    if (!r.findings.length) {
      out.note(`No pattern seen in ${r.minSupport.sessions}+ sessions over ${r.minSupport.days}+ days (${read} since ${new Date(since).toISOString().slice(0, 10)}${repo ? ` under ${repo}` : ""}; ${plural(r.belowSupport, "pattern")} below that)`);
      // A 1,1 bar has nothing below it, so a step to lower the bar always names a lower one.
      if (r.belowSupport > 0) out.next(`Lower the bar to see rarer patterns (${r.belowSupport} below yours)`, rerunWith(c, fallback, "min-support", lowerBar(r.minSupport)));
      else {
        out.next("Look further back", rerunWith(c, fallback, "since", widerSince(since)));
        if (repo) out.next("Or look in every repo", rerunWith(c, fallback, "repo", "all"));
      }
      return 0;
    }
    for (const l of formatFindings(r.findings)) out.print(l);
    const cut = r.findings.length < r.supported;
    out.note(`${cut ? `${r.findings.length} of ${plural(r.supported, "pattern")}` : plural(r.findings.length, "pattern")} in ${read} since ${new Date(since).toISOString().slice(0, 10)}${r.belowSupport ? `; ${plural(r.belowSupport, "pattern")} below ${r.minSupport.sessions} sessions over ${r.minSupport.days} days` : ""}`);
    out.next("Write an edit for the top patterns", "coding.sh refine propose");
    if (cut) out.next(`See all ${r.supported}`, rerunWith(c, fallback, "limit", String(r.supported), { short: "n" }));
    return 0;
  });
}
