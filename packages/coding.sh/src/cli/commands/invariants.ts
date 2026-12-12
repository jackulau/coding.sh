// coding.sh invariants check|list|test|validate|prune: compiled in-process
// runtime invariants defined in `<repo>/.coding.sh/invariants.toml` and
// `<CODING_SH_HOME>/invariants.toml`.
//
//   coding.sh invariants check [--where Q] [--run ID] [--since 1d] [--file PATH] [--json]
//   coding.sh invariants list [--file PATH] [--json]
//   coding.sh invariants test <session> [--file PATH] [--json]
//   coding.sh invariants validate [--file PATH] [--json]
//   coding.sh invariants prune [--file PATH] [--json]
import { resolve } from "node:path";
import { parseSince, UsageError } from "../args.ts";
import { resolveSession, resolveWhere, str, whereFlag, withContext } from "../common.ts";
import { CliError, plural } from "../output.ts";
import type { CommandContext } from "../types.ts";
import { scopesRuns } from "./sessions.ts";
import { loadCompiledInvariants, type CompiledInvariantSet } from "../../invariants/compile.ts";
import {
  pruneInvariantScores,
  runInvariants,
  sessionRepoRoot,
  testSessionInvariants,
  type RunInvariantsOptions,
} from "../../invariants/eval.ts";
import { findInvariantsRepoRoot, InvariantConfigError } from "../../invariants/schema.ts";

export async function run(c: CommandContext): Promise<number> {
  switch (c.action) {
    case "check":
      return check(c);
    case "list":
      return list(c);
    case "test":
      return testOne(c);
    case "validate":
      return validate(c);
    case "prune":
      return prune(c);
    default:
      throw new UsageError("invariants needs an action: check, list, test, validate or prune", { reason: "bad_arg" });
  }
}

function configCliError(err: unknown): unknown {
  if (err instanceof InvariantConfigError) {
    const next = err.file ? ["Fix the file at:", err.file] : ["Check your invariants.toml syntax and fields:", "coding.sh invariants validate"];
    return new CliError(err.message, { reason: err.reason, exitCode: 2, next });
  }
  return err;
}

function resolveFileFlag(c: CommandContext): string | undefined {
  const raw = str(c.flags.file);
  return raw !== undefined ? resolve(c.cwd, raw) : undefined;
}

function loadActiveSet(c: CommandContext, repoRoot?: string | null): CompiledInvariantSet {
  const file = resolveFileFlag(c);
  try {
    if (file !== undefined) return loadCompiledInvariants({ env: c.env, file });
    const root = repoRoot === null ? undefined : (repoRoot ?? findInvariantsRepoRoot(c.cwd, c.env));
    return loadCompiledInvariants({ env: c.env, repoRoot: root });
  } catch (err) {
    throw configCliError(err);
  }
}

async function check(c: CommandContext): Promise<number> {
  const file = resolveFileFlag(c);
  const typedWhere = whereFlag(c);
  const runId = str(c.flags.run);
  const sinceRaw = str(c.flags.since);
  let since: number | undefined;
  if (sinceRaw !== undefined) {
    try {
      since = parseSince(sinceRaw);
    } catch (err) {
      throw new UsageError((err as Error).message, { reason: "bad_arg" });
    }
  }

  // Validate active config up front so bad TOML always exits 2 before touching the store.
  const cwdRepo = file === undefined ? findInvariantsRepoRoot(c.cwd, c.env) : undefined;
  const baseSet = loadActiveSet(c, cwdRepo);

  return withContext(c, async (ctx) => {
    const where = await resolveWhere(ctx, typedWhere, str(c.flags.where));
    const runOpts: RunInvariantsOptions = {
      signal: c.signal,
    };
    if (file !== undefined) {
      runOpts.file = file;
    } else {
      if (cwdRepo !== undefined) runOpts.repoRoot = cwdRepo;
      // Validate user + cwdRepo strictly above (exit 2), while tolerating broken configs in unrelated repos on disk.
      runOpts.tolerantOtherRepos = true;
    }
    if (where !== undefined) runOpts.where = where;
    if (runId !== undefined) runOpts.runId = runId;
    if (since !== undefined) runOpts.since = since;
    if (scopesRuns(where?.root)) runOpts.includeTrials = true;

    let result;
    try {
      result = await runInvariants(ctx, runOpts);
    } catch (err) {
      throw configCliError(err);
    }

    // Ensure invariants from baseSet with 0 matched sessions are still visible when running with no matching sessions.
    if (!result.ran && baseSet.invariants.length === 0) {
      if (c.out.json) {
        const emptyPayload: Record<string, unknown> = {
          ok: true,
          checked: 0,
          passed: 0,
          violations: 0,
          errors: 0,
          warnings: 0,
          written: 0,
          skipped: 0,
          invariants: [],
        };
        if (result.configErrors?.length) emptyPayload.configErrors = result.configErrors;
        c.out.data(emptyPayload);
        return 0;
      }
      if (result.configErrors?.length) {
        for (const e of result.configErrors) c.out.warn(e);
      }
      c.out.note("No invariants configured (.coding.sh/invariants.toml or ~/.coding.sh/invariants.toml)");
      return 0;
    }

    const ok = result.errors === 0;
    if (c.out.json) {
      const payload: Record<string, unknown> = {
        ok,
        checked: result.checked,
        passed: result.passed,
        violations: result.violations,
        errors: result.errors,
        warnings: result.warnings,
        written: result.written,
        skipped: result.skipped,
        invariants: result.invariants.map((inv) => {
          const item: Record<string, unknown> = {
            name: inv.name,
            source: inv.source,
            origin: inv.origin,
            kind: inv.kind,
            severity: inv.severity,
            version: inv.version,
            checked: inv.checked,
            passed: inv.passed,
            failed: inv.failed,
            violations: inv.violations.map((v) => {
              const row: Record<string, unknown> = {
                target: v.target,
                targetId: v.targetId,
                comment: v.comment,
              };
              if (v.group) row.group = v.group;
              if (v.eventIds?.length) row.eventIds = v.eventIds;
              return row;
            }),
          };
          if (inv.group) item.group = inv.group;
          return item;
        }),
      };
      if (result.configErrors?.length) payload.configErrors = result.configErrors;
      c.out.data(payload);
      return ok ? 0 : 1;
    }

    if (result.configErrors?.length) {
      for (const e of result.configErrors) c.out.warn(e);
    }

    const withViolations = result.invariants.filter((inv) => inv.violations.length > 0);
    if (withViolations.length === 0) {
      c.out.ok(`All ${plural(result.checked, "check")} passed across ${plural(result.invariants.length, "invariant")}`);
      return 0;
    }

    for (const inv of withViolations) {
      const glyph = inv.severity === "error" ? "fail" : "warn";
      const scopeLabel = inv.group ? `group:${inv.group}` : "session";
      c.out.row(inv.name, `${plural(inv.violations.length, "violation")} (${inv.severity}, ${scopeLabel})`, glyph, true);
      for (const v of inv.violations) {
        c.out.print(`    ${v.target} ${v.targetId}: ${v.comment}`);
      }
    }
    const summary = `${plural(result.errors, "error")}, ${plural(result.warnings, "warning")} across ${plural(result.checked, "check")}`;
    if (ok) c.out.warn(summary);
    else c.out.fail(summary);
    return ok ? 0 : 1;
  });
}

async function list(c: CommandContext): Promise<number> {
  const set = loadActiveSet(c);
  return withContext(
    c,
    async (ctx) => {
      const counts = new Map<string, { passed: number; failed: number }>();
      if (ctx.index.listScores) {
        const scores = await ctx.index.listScores({ source: "monitor", by: "invariant" });
        for (const sc of scores) {
          if (sc.dataType !== "boolean" || typeof sc.value !== "boolean") continue;
          let entry = counts.get(sc.name);
          if (!entry) {
            entry = { passed: 0, failed: 0 };
            counts.set(sc.name, entry);
          }
          if (sc.value) entry.passed++;
          else entry.failed++;
        }
      }

      const items = set.invariants.map((inv) => {
        const cnt = counts.get(inv.name) ?? { passed: 0, failed: 0 };
        const row: Record<string, unknown> = {
          name: inv.name,
          source: inv.source,
          origin: inv.origin,
          kind: inv.group ? "group" : "session",
          severity: inv.severity,
          version: inv.version,
          passed: cnt.passed,
          failed: cnt.failed,
        };
        if (inv.group) row.group = inv.group;
        if (inv.def.description) row.description = inv.def.description;
        if (inv.def.applies) row.applies = inv.def.applies;
        if (inv.def.expect) row.expect = inv.def.expect;
        if (inv.def.paths) row.paths = inv.def.paths;
        return row;
      });

      if (c.out.json) {
        c.out.data({ files: set.files, invariants: items });
        return 0;
      }

      if (!items.length) {
        c.out.note("No invariants configured");
        c.out.next("Add a repo .coding.sh/invariants.toml and validate it", "coding.sh invariants validate");
        return 0;
      }

      c.out.table(
        ["NAME", "KIND", "SEVERITY", "PASS", "FAIL", "SOURCE"],
        set.invariants.map((inv) => {
          const cnt = counts.get(inv.name) ?? { passed: 0, failed: 0 };
          return [
            inv.name,
            inv.group ? `group:${inv.group}` : "session",
            inv.severity,
            String(cnt.passed),
            String(cnt.failed),
            inv.source,
          ];
        }),
      );
      return 0;
    },
    { create: false },
  );
}

async function testOne(c: CommandContext): Promise<number> {
  const ref = c.positionals[0];
  if (!ref) throw new UsageError("invariants test needs a session id, prefix or 'latest'", { reason: "bad_arg" });
  const explicitFile = resolveFileFlag(c);
  if (explicitFile !== undefined) loadActiveSet(c);

  return withContext(
    c,
    async (ctx) => {
      const session = await resolveSession(ctx, ref);
      const repoRoot = explicitFile === undefined ? (sessionRepoRoot(session) ?? null) : undefined;
      const set = loadActiveSet(c, repoRoot);
      const results = await testSessionInvariants(ctx, session, set.invariants);
      const errors = results.filter((r) => r.status === "fail" && r.severity === "error").length;

      if (c.out.json) {
        c.out.data({
          sessionId: session.id,
          ok: errors === 0,
          results: results.map((r) => {
            const row: Record<string, unknown> = {
              name: r.name,
              source: r.source,
              kind: r.kind,
              severity: r.severity,
              status: r.status,
            };
            if (r.group) row.group = r.group;
            if (r.explanation) row.explanation = r.explanation;
            if (r.eventIds?.length) row.eventIds = r.eventIds;
            return row;
          }),
        });
        return 0;
      }

      if (!results.length) {
        c.out.note("No invariants configured");
        return 0;
      }

      c.out.table(
        ["INVARIANT", "STATUS", "SEVERITY", "DETAIL", "EVENTS"],
        results.map((r) => [
          r.name,
          r.status,
          r.severity,
          r.explanation ?? "",
          r.eventIds?.join(", ") ?? "",
        ]),
      );
      return 0;
    },
    { create: false },
  );
}

async function validate(c: CommandContext): Promise<number> {
  const set = loadActiveSet(c);
  if (c.out.json) {
    c.out.data({
      ok: true,
      files: set.files,
      count: set.invariants.length,
      invariants: set.invariants.map((inv) => {
        const row: Record<string, unknown> = {
          name: inv.name,
          source: inv.source,
          origin: inv.origin,
          kind: inv.group ? "group" : "session",
          severity: inv.severity,
          version: inv.version,
        };
        if (inv.group) row.group = inv.group;
        return row;
      }),
    });
    return 0;
  }
  if (!set.files.length) {
    c.out.note("No invariants.toml found");
    return 0;
  }
  c.out.ok(`Valid: ${plural(set.invariants.length, "invariant")} from ${plural(set.files.length, "file")}`);
  for (const f of set.files) c.out.note(f);
  return 0;
}

async function prune(c: CommandContext): Promise<number> {
  const file = resolveFileFlag(c);
  const set = loadActiveSet(c);
  const active = new Set(set.invariants.map((i) => i.name));
  return withContext(c, async (ctx) => {
    const warnings: string[] = [];

    // Unless `--file` explicitly scopes prune to one file, keep active invariants
    // from every repository represented in the store so pruning from repo A (or
    // outside any repo) never wipes active scores belonging to repo B.
    if (file === undefined) {
      const repoRoots = new Set<string>();
      const sessionRepoById = new Map<string, string>();
      const runRepos = new Map<string, Set<string>>();
      const page = 5000;
      for (let offset = 0; ; offset += page) {
        const rows = await ctx.index.listSessions({ limit: page, offset });
        for (const s of rows) {
          const r = sessionRepoRoot(s);
          if (!r) continue;
          repoRoots.add(r);
          sessionRepoById.set(s.id, r);
          if (s.runId) {
            let setForRun = runRepos.get(s.runId);
            if (!setForRun) {
              setForRun = new Set<string>();
              runRepos.set(s.runId, setForRun);
            }
            setForRun.add(r);
          }
        }
        if (rows.length < page) break;
      }

      const brokenRepos = new Set<string>();
      for (const r of repoRoots) {
        try {
          const repoSet = loadCompiledInvariants({ env: c.env, userFile: null, repoRoot: r });
          for (const inv of repoSet.invariants) active.add(inv.name);
        } catch (err) {
          if (err instanceof InvariantConfigError) {
            brokenRepos.add(r);
            warnings.push(`kept scores for unreadable invariants in ${r}: ${err.message}`);
          } else {
            throw err;
          }
        }
      }

      // Protect stored invariant names belonging to any unreadable repo so broken TOML
      // in another checkout never causes accidental score loss during prune.
      if (brokenRepos.size > 0 && ctx.index.listScores) {
        const existing = await ctx.index.listScores({ source: "monitor", by: "invariant" });
        for (const sc of existing) {
          if (sc.target === "session") {
            const r = sessionRepoById.get(sc.targetId);
            if (r && brokenRepos.has(r)) active.add(sc.name);
          } else if (sc.target === "run") {
            const rs = runRepos.get(sc.targetId);
            if (rs && [...rs].some((r) => brokenRepos.has(r))) active.add(sc.name);
          }
        }
      }
    }

    const res = await pruneInvariantScores(ctx.index, active);
    if (c.out.json) {
      const payload: Record<string, unknown> = { deleted: res.deleted, pruned: res.pruned };
      if (warnings.length) payload.warnings = warnings;
      c.out.data(payload);
      return 0;
    }
    for (const w of warnings) c.out.warn(w);
    if (res.deleted === 0) {
      c.out.note("No stale invariant scores to prune");
      return 0;
    }
    c.out.ok(`Pruned ${plural(res.deleted, "score")} from ${plural(res.pruned.length, "removed invariant")}: ${res.pruned.join(", ")}`);
    return 0;
  });
}
