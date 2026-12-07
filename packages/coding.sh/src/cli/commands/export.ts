// coding.sh export sessions|events|labels|scores [--format jsonl|csv] [--out FILE] [--agent --repo --since --until --flag --subagents --project --name --source --limit]
// coding.sh export trajectories [--format atif|openai] [--out FILE|DIR] [--sample N --seed S] [same filters]
// coding.sh export --evidence <dir> [--force] [same filters]
//
// Streams stored rows to stdout (or --out) with the same filters as `coding.sh sessions`
// (src/query/export.ts). Works on every store. `trajectories` writes one session per
// line for training or evals (src/query/trajectories.ts). --evidence writes the matching
// sessions' raw traces as a directory instead (src/core/evidence.ts).
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeEvidence } from "../../core/evidence.ts";
import { createRedactor } from "../../core/redact.ts";
import type { ScoreSource } from "../../core/types.ts";
import type { Session } from "../../schema/index.ts";
import { EXPORT_FORMATS, EXPORT_KINDS, exportRows, sessionsOf, type ExportFormat, type ExportKind, type ExportOptions } from "../../query/export.ts";
import { rejectFlagTypos } from "../../query/flag-typos.ts";
import { exportTrajectories, newSeed, sample, TRAJECTORY_FORMATS, type TrajectoryFormat, type TrajectorySkip } from "../../query/trajectories.ts";
import { scopesSubagents } from "../../query/where.ts";
import { cliError as scoreCliError } from "../../scores/cli.ts";
import { NAME_RE, SCORE_SOURCES, ScoreError } from "../../scores/scores.ts";
import { parseSince, parseSinceWhen, positiveInt, suggest, UsageError } from "../args.ts";
import { agentScope, agentsFlag, autoIngest, queryCliError, readIngest, rejectAgentTypos, resolveWhere, shellQuote, str, whereFlag, withContext } from "../common.ts";
import { version } from "../meta.ts";
import { CliError, forTerminal, plural } from "../output.ts";
import type { CommandContext } from "../types.ts";
import { withRepo } from "./sessions.ts";

/** What export takes: the row kinds, and trajectories. */
const KINDS = [...EXPORT_KINDS, "trajectories"] as const;
type Kind = (typeof KINDS)[number];

/** The files `export trajectories --out DIR` writes. */
const TRAJECTORIES_FILE = "trajectories.jsonl";
const MANIFEST_FILE = "manifest.json";

/** Writes to stdout, waiting for 'drain' when the pipe is full. A terminal gets no escape sequence. */
function stdoutWriter(): (chunk: string) => void | Promise<void> {
  const tty = process.stdout.isTTY === true;
  return (chunk) => {
    if (process.stdout.write(tty ? forTerminal(chunk) : chunk)) return;
    return new Promise<void>((r) => process.stdout.once("drain", () => r()));
  };
}

/** Streams chunks into a file with backpressure; finishes on close and destroys on error. */
function fileWriter(path: string): { write: (chunk: string) => void | Promise<void>; finish: () => Promise<void>; abort: () => void } {
  mkdirSync(dirname(path), { recursive: true });
  const stream = createWriteStream(path, { encoding: "utf8" });
  let err: unknown;
  stream.on("error", (e) => {
    err = e;
  });
  return {
    write(chunk) {
      if (err) return Promise.reject(err);
      if (stream.write(chunk)) return;
      return new Promise<void>((res, rej) => {
        const onDrain = () => {
          stream.off("error", onErr);
          res();
        };
        const onErr = (e: Error) => {
          stream.off("drain", onDrain);
          rej(e);
        };
        stream.once("drain", onDrain);
        stream.once("error", onErr);
      });
    },
    finish() {
      if (err) return Promise.reject(err);
      return new Promise<void>((res, rej) => {
        stream.once("finish", () => res());
        stream.once("error", (e) => rej(e));
        stream.end();
      });
    },
    abort() {
      stream.destroy();
    },
  };
}

function kindNoun(kind: Kind): string {
  if (kind === "sessions") return "session";
  if (kind === "events") return "event";
  if (kind === "labels") return "label";
  if (kind === "trajectories") return "trajectory";
  return "score";
}

/** True when `--out` names a directory: a path ending in a separator, or one that exists as a directory. */
function isDirTarget(raw: string, path: string): boolean {
  if (/[\\/]$/.test(raw)) return true;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The skip reasons, most common first: "no reply stored (2), ...". */
function skipReasons(skipped: readonly TrajectorySkip[]): string {
  const n = new Map<string, number>();
  for (const s of skipped) n.set(s.reason, (n.get(s.reason) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).map(([r, k]) => `${r} (${k})`).join("; ");
}

/** True when `dir` exists and holds anything. */
function nonEmpty(dir: string): boolean {
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * What an earlier `--evidence` run left in `dir`: its top-level index.md and each session directory
 * (the ones holding a session.json). Anything else the directory holds is not ours and stays.
 */
function clearEvidence(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isFile() && e.name === "index.md") rmSync(p);
    else if (e.isDirectory() && existsSync(join(p, "session.json"))) rmSync(p, { recursive: true });
  }
}

/** A file another program holds open (Windows refuses to replace it) as an error that says so. */
function inUse(e: unknown, dir: string, again: string): unknown {
  const code = e instanceof Error && "code" in e ? e.code : undefined;
  if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") return e;
  return new CliError(`Can't replace the export in ${dir}: another program has one of its files open`, { reason: "file_in_use", next: ["Close it, then run again:", again] });
}

/** The command as the user ran it with --force added, each word quoted for the shell. `fallback`: the words when the argv is not known. */
function forceCommand(c: CommandContext, fallback: string[]): string {
  const words = (c.argv ?? ["export", ...fallback]).filter((w) => w !== "--force");
  return ["coding.sh", ...words.map(shellQuote), "--force"].join(" ");
}

export async function run(c: CommandContext): Promise<number> {
  const evidence = str(c.flags.evidence);
  if (c.flags.evidence !== undefined && !evidence) throw new UsageError("--evidence needs a directory, e.g. --evidence traces/", { reason: "missing_argument" });
  const kind = (c.positionals[0] ?? (evidence ? "sessions" : undefined)) as Kind;
  if (kind === undefined) throw new UsageError(`export what? one of ${KINDS.join(", ")}, or --evidence <dir>`, { reason: "missing_argument" });
  if (!(KINDS as readonly string[]).includes(kind)) {
    const s = suggest(kind, KINDS);
    throw new UsageError(`export what? one of ${KINDS.join(", ")}`, { reason: "bad_arg", suggestion: s ? `coding.sh export ${s}` : undefined });
  }
  const trajectories = kind === "trajectories";
  if (!trajectories) {
    for (const f of ["sample", "seed"]) if (c.flags[f] !== undefined) throw new UsageError(`--${f} only applies to export trajectories`, { reason: "bad_flag" });
    const f = str(c.flags.format);
    if (f && (TRAJECTORY_FORMATS as readonly string[]).includes(f)) throw new UsageError(`--format ${f} writes trajectories, not ${kindNoun(kind)} rows`, { reason: "bad_flag", suggestion: `coding.sh export trajectories --format ${f}` });
  }
  if (evidence && kind !== "sessions") throw new UsageError(`--evidence writes whole sessions; drop "${kind}"`, { reason: "bad_arg" });
  const outFile = str(c.flags.out);
  if (c.flags.out !== undefined && !outFile) throw new UsageError("--out needs a file path, e.g. --out scores.jsonl", { reason: "missing_argument" });
  if (outFile && evidence) throw new UsageError("--out writes rows to one file; --evidence writes a directory", { reason: "bad_flag" });
  const scoreName = str(c.flags.name);
  const scoreSourceRaw = str(c.flags.source);
  if (scoreName !== undefined && kind !== "scores") throw new UsageError("--name only applies to export scores", { reason: "bad_flag" });
  if (scoreSourceRaw !== undefined && kind !== "scores") throw new UsageError("--source only applies to export scores", { reason: "bad_flag" });
  if (scoreName !== undefined && !NAME_RE.test(scoreName)) throw new UsageError("--name must be 1-100 chars of [A-Za-z0-9_.:/-]", { reason: "invalid_argument" });
  if (scoreSourceRaw !== undefined && !(SCORE_SOURCES as readonly string[]).includes(scoreSourceRaw)) {
    throw new UsageError(`--source must be one of ${SCORE_SOURCES.join(", ")}`, { reason: "bad_flag" });
  }
  const scoreSource = scoreSourceRaw as ScoreSource | undefined;
  const format = (str(c.flags.format) ?? (trajectories ? "atif" : "jsonl")) as ExportFormat | TrajectoryFormat;
  const formats: readonly string[] = trajectories ? TRAJECTORY_FORMATS : EXPORT_FORMATS;
  if (!formats.includes(format)) throw new UsageError(`--format must be one of ${formats.join(", ")}${trajectories ? " for trajectories" : ""}`, { reason: "bad_flag" });
  if (c.out.json && !evidence && !outFile) {
    throw new UsageError(`export already prints one ${kindNoun(kind)} per line (JSONL); drop --json, or ${trajectories ? "add --out" : "use --format csv"}`, { reason: "bad_flag" });
  }
  const maxSessions = positiveInt(c.flags.limit, "limit");
  const sampleN = trajectories ? positiveInt(c.flags.sample, "sample") : undefined;
  if (c.flags.seed !== undefined && sampleN === undefined) throw new UsageError("--seed needs --sample <n>", { reason: "bad_flag" });
  if (c.flags.seed !== undefined && !str(c.flags.seed)) throw new UsageError("--seed needs a value, e.g. --seed 1", { reason: "missing_argument" });
  const now = Date.now();
  const since = str(c.flags.since) !== undefined ? parseSince(str(c.flags.since)!, now) : undefined;
  const until = str(c.flags.until) !== undefined ? parseSinceWhen(str(c.flags.until)!, now, "until").ms : undefined;
  if (since !== undefined && until !== undefined && !(since < until)) throw new UsageError("--since must be before --until", { reason: "invalid_argument" });
  const repo = str(c.flags.repo);
  const typedWhere = whereFlag(c);
  const agents = agentsFlag(c);
  const dir = evidence ? resolve(c.cwd, evidence) : undefined;
  const outPath = outFile ? resolve(c.cwd, outFile) : undefined;
  if (dir && nonEmpty(dir) && c.flags.force !== true) {
    throw new CliError(`${dir} is not empty`, { reason: "target_exists", askUser: true, next: ["Replace what is there (sessions from an earlier export are removed):", forceCommand(c, ["--evidence", evidence!])] });
  }
  // export trajectories --out DIR: the trajectories and a manifest, never over an earlier export without --force.
  const outDir = trajectories && outFile && outPath && isDirTarget(outFile, outPath) ? outPath : undefined;
  if (outDir && c.flags.force !== true) {
    const there = [TRAJECTORIES_FILE, MANIFEST_FILE].filter((f) => existsSync(join(outDir, f)));
    if (there.length) throw new CliError(`${outDir} already holds ${there.join(" and ")}`, { reason: "target_exists", askUser: true, next: ["Replace them:", forceCommand(c, ["trajectories", "--out", outFile!])] });
  }
  return withContext(c, async (ctx) => {
    const userWhere = await resolveWhere(ctx, typedWhere, str(c.flags.where));
    const scope = agentScope(agents, userWhere);
    const agent = scope.agent;
    // Nothing matched: an --agent, --flag or flag: value typed wrong is named, as `sessions` does.
    const rejectTypos = async (index: Parameters<typeof rejectAgentTypos>[0]) => {
      await rejectAgentTypos(index, agents);
      await rejectFlagTypos(index, str(c.flags.flag), userWhere);
    };
    // --repo as `sessions` reads it: a path or a repo name, worktrees included.
    const where = withRepo(scope.where, repo, c);
    await autoIngest(ctx, readIngest(c));
    const filter: ExportOptions["filter"] = {
      ...(agent ? { agent } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(c.flags.subagents === true || scopesSubagents(userWhere?.root) ? {} : { parentSessionId: null }),
      ...(str(c.flags.project) ? { project: str(c.flags.project)! } : {}),
      ...(str(c.flags.flag) ? { flag: str(c.flags.flag)! } : {}),
    };
    if (until !== undefined) filter.until = until;
    const pick = {
      filter,
      ...(maxSessions !== undefined || userWhere?.limit !== undefined ? { maxSessions: maxSessions ?? userWhere!.limit! } : {}),
      ...(where ? { query: where } : {}),
    };
    // The capture rules, and always the secret rules: an export is made to be passed on.
    const redactor = createRedactor({ redact: [...new Set(["secrets", ...ctx.config.capture.redact])], patterns: ctx.config.capture.redactPatterns });
    if (trajectories) {
      const seed = sampleN !== undefined ? (str(c.flags.seed) ?? newSeed()) : undefined;
      let sessions: Session[] = [];
      let matched = 0;
      try {
        if (sampleN !== undefined) ({ picked: sessions, seen: matched } = await sample(sessionsOf(ctx.index, pick), sampleN, seed!));
        else for await (const s of sessionsOf(ctx.index, pick)) sessions.push(s);
      } catch (e) {
        throw queryCliError(e);
      }
      if (!sessions.length) await rejectTypos(ctx.index);
      const file = outDir ? join(outDir, TRAJECTORIES_FILE) : outPath;
      const manifest = outDir ? join(outDir, MANIFEST_FILE) : undefined;
      // --out DIR: both files are written under temporary names and renamed into place at the end,
      // so a failed run (or one with --force over an earlier export) never leaves a manifest that
      // describes other lines.
      const temp = (name: string) => join(outDir!, `.${name}.${process.pid}.tmp`);
      const linesAt = outDir ? temp(TRAJECTORIES_FILE) : file;
      const manifestAt = outDir ? temp(MANIFEST_FILE) : undefined;
      // On a failed run: what this run wrote under a temporary name goes; the error that stopped it is the one reported.
      const dropTemps = () => {
        if (!outDir) return;
        for (const t of [linesAt!, manifestAt!]) {
          try {
            rmSync(t, { force: true });
          } catch {
            // Not ours to remove (a directory by that name): left as it is.
          }
        }
      };
      const fw = linesAt ? fileWriter(linesAt) : undefined;
      let r: Awaited<ReturnType<typeof exportTrajectories>>;
      try {
        r = await exportTrajectories(sessions, { index: ctx.index, blobs: ctx.blobs, format: format as TrajectoryFormat, redactor, metadata: ctx.config.capture.mode === "metadata", write: fw?.write ?? stdoutWriter() });
        await fw?.finish();
      } catch (e) {
        fw?.abort();
        dropTemps();
        throw e;
      }
      const sampled = seed !== undefined ? `Sampled ${sessions.length} of ${plural(matched, "matching session")} (--seed ${seed}). ` : "";
      const cut = r.cut_fields ? `; ${plural(r.cut_fields, "text")} still cut (gc removed the blobs with the whole text)` : "";
      const summary = `${sampled}Exported ${plural(r.exported.length, "trajectory", "trajectories")} (${format})${cut}${r.skipped.length ? `; skipped ${r.skipped.length}: ${skipReasons(r.skipped)}` : ""}`;
      if (outDir) {
        const given = (k: string) => (c.flags[k] === undefined || c.flags[k] === false ? undefined : c.flags[k]);
        const filters = Object.fromEntries(["agent", "repo", "since", "until", "flag", "project", "subagents", "limit"].map((k) => [k, given(k)]).filter(([, v]) => v !== undefined));
        const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
        const body = {
          format,
          coding_sh_version: version(),
          created_at: new Date().toISOString(),
          where: str(c.flags.where) ?? null,
          filters,
          time_range: since !== undefined || until !== undefined ? { since: iso(since), until: iso(until) } : undefined,
          sample: seed !== undefined ? { n: sampleN, seed, matched } : undefined,
          counts: { selected: sessions.length, exported: r.exported.length, skipped: r.skipped.length, cut_fields: r.cut_fields },
          file: TRAJECTORIES_FILE,
          exported: r.exported,
          skipped: r.skipped,
        };
        // The old manifest moves aside first and comes back if the lines can't be replaced (on Windows,
        // a program holding trajectories.jsonl open stops the rename): there is never a manifest that
        // describes other lines, and a failed run leaves the earlier export as it was.
        const aside = temp(`${MANIFEST_FILE}.old`);
        let moved = false;
        let replaced = false;
        try {
          writeFileSync(manifestAt!, `${JSON.stringify(body, null, 2)}\n`);
          if (existsSync(manifest!)) {
            renameSync(manifest!, aside);
            moved = true;
          }
          try {
            renameSync(linesAt!, file!);
            replaced = true;
          } catch (e) {
            if (moved) {
              renameSync(aside, manifest!);
              moved = false;
            }
            throw e;
          }
          renameSync(manifestAt!, manifest!);
        } catch (e) {
          dropTemps();
          // Once the lines are new, the old manifest would describe other lines.
          if (moved && replaced) rmSync(aside, { force: true });
          throw inUse(e, outDir, forceCommand(c, ["trajectories", "--out", outFile!]));
        }
        rmSync(aside, { force: true });
      }
      // JSON.stringify drops the undefined fields: no manifest without a directory, no seed without --sample.
      if (c.out.json) c.out.data({ outcome: "written", path: file, manifest, format, exported: r.exported.length, cut_fields: r.cut_fields, skipped: r.skipped, seed, matched: seed !== undefined ? matched : undefined });
      else {
        if (file) c.out.print(outDir ?? file);
        c.out.note(summary);
      }
      return 0;
    }
    if (dir) {
      const sessions: Session[] = [];
      try {
        for await (const s of sessionsOf(ctx.index, pick)) sessions.push(s);
      } catch (e) {
        throw queryCliError(e);
      }
      if (!sessions.length) await rejectTypos(ctx.index);
      // The directory is rewritten whole: sessions an earlier run left there are not part of this one.
      if (c.flags.force === true && nonEmpty(dir)) clearEvidence(dir);
      const r = await writeEvidence({ index: ctx.index, blobs: ctx.blobs, sessions, dir, redactor });
      if (c.out.json) c.out.data({ outcome: "written", ...r });
      else {
        c.out.print(r.dir);
        c.out.note(`Wrote ${plural(r.sessions, "session")}, ${plural(r.files, "file")}${r.cut ? ` (${plural(r.cut, "file")} cut at the size cap)` : ""}`);
      }
      return 0;
    }
    const mapErr = (e: unknown) => (e instanceof ScoreError ? scoreCliError(e) : queryCliError(e));
    const exportOpts: ExportOptions = {
      ...pick,
      format: format as ExportFormat,
      write: stdoutWriter(),
    };
    if (scoreName !== undefined) exportOpts.scoreName = scoreName;
    if (scoreSource !== undefined) exportOpts.scoreSource = scoreSource;
    if (kind === "scores") exportOpts.redactor = redactor;
    if (outPath) {
      const fw = fileWriter(outPath);
      exportOpts.write = fw.write;
      let r: { rows: number };
      try {
        r = await exportRows(ctx.index, kind as ExportKind, exportOpts);
        await fw.finish();
      } catch (e) {
        fw.abort();
        throw mapErr(e);
      }
      if (!r.rows) await rejectTypos(ctx.index);
      if (c.out.json) c.out.data({ outcome: "written", path: outPath, kind, format, rows: r.rows });
      else {
        c.out.print(outPath);
        c.out.note(`Exported ${plural(r.rows, kindNoun(kind))}`);
      }
      return 0;
    }
    const r = await exportRows(ctx.index, kind as ExportKind, exportOpts).catch((e) => Promise.reject(mapErr(e)));
    if (!r.rows) await rejectTypos(ctx.index);
    c.out.note(`Exported ${plural(r.rows, kindNoun(kind))}`);
    return 0;
  }, { create: false });
}
