// Formal-verification proof review report for a single session.
// Pure over (session, events) with an optional read-only disk scanner that
// checks touched proof files statically using core/proof.ts scanners.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { AgentEvent, Session } from "../schema/index.ts";
import { readUserSteer, toProofSteer } from "./intent.ts";
import { createRedactor } from "./redact.ts";
import {
  checkOutcome,
  isProofConfig,
  isProofLang,
  isProofOutput,
  isProofTestPath,
  isRocqOutput,
  isSpecNamed,
  isWholeProjectProofCheck,
  KERNEL_BYPASS_HATCHES,
  outText,
  proofChange,
  proofCheck,
  proofEnd,
  proofLang,
  proofLog,
  proofStart,
  proofSteer,
  proofWrite,
  readProofDiff,
  scanProofEscapes,
  steerCoversBypass,
  type HasProof,
  type ProofCheck,
  type ProofLang,
  type ProofSteer,
} from "./proof.ts";
import { normalizeTracePath, shellCommand, shellDiffOrigin, shellWrites } from "./shell-diff.ts";
import { isShellCall } from "./shell-tools.ts";

export type ProofVerdict = "verified" | "incomplete" | "tampered" | "no-proof";

export interface ProofEscapes {
  added: number;
  removed: number;
  remaining: number;
  kinds: string[];
}

export interface ProofChecks {
  total: number;
  passed: number;
  failed: number;
  wholeProject: number;
  lastOk: boolean | null;
  medianMs?: number;
}

export interface ProofTamperFinding {
  kind: string;
  file?: string;
  detail: string;
  /** The file.change or shell tool.start/tool.end event that introduced or triggered this finding. */
  eventId?: string;
  /** The failing proof check tool.end event before the change or bypass, when applicable. */
  beforeEventId?: string;
  /** The passing proof check tool.end event after the change or bypass, when applicable. */
  afterEventId?: string;
}

export interface ProofEscapeSite {
  file: string;
  token: string;
  count: number;
  eventId?: string;
}

export interface ProofDiskEscape {
  file: string;
  line: number;
  token: string;
}

export interface ProofDiskCheck {
  scanned: number;
  missing: number;
  remainingEscapes: ProofDiskEscape[];
}

export interface ProofMilestone {
  eventId: string;
  ts: number;
  ok: boolean;
  lang: string;
  wholeProject: boolean;
  durationMs?: number;
}

export interface ProofReportOptions {
  /** Include ordered proof-check `tool.end` milestones for timeline navigation. */
  includeMilestones?: boolean;
}

export interface ProofReport {
  sessionId: string;
  langs: ProofLang[];
  proofFiles: string[];
  specFilesTouched: string[];
  specUntouched: boolean;
  escapes: ProofEscapes;
  /** Remaining agent-introduced escape sites with originating event IDs; omitted when empty. */
  escapeSites?: ProofEscapeSite[];
  checks: ProofChecks;
  tamperFindings: ProofTamperFinding[];
  /** Count of statement, spec, escape, or bypass changes explicitly authorized by a human user steer; omitted when 0. */
  userSteeredChanges?: number;
  /** Event id of the last proof check `tool.end`; omitted when no proof check ran. */
  lastCheckEventId?: string;
  /** Event id of the last agent-authored proof, spec, or proof-config edit; omitted when none occurred. */
  lastProofEditEventId?: string;
  verdict: ProofVerdict;
  verifyHints: string[];
  diskCheck?: ProofDiskCheck;
  milestones?: ProofMilestone[];
}

/** A `spec/` or `specs/` folder holding formal-verification files. */
const PROOF_SPEC_DIR = /(?:^|\/)specs?\//i;
/** Cap on single-file disk reads during read-only static verification. */
const MAX_DISK_FILE_BYTES = 5 * 1024 * 1024;
const TIMED_OUT_TEXT = /\b(?:exec )?command timed out\b/i;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const queueKey = (e: AgentEvent): string => `${e.subagentId ?? ""}\u0000${typeof e.payload?.tool === "string" ? e.payload.tool.toLowerCase() : ""}`;

function isOutsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

function isSpecFile(path: string): boolean {
  return isProofConfig(path) || isSpecNamed(path) || PROOF_SPEC_DIR.test(path);
}

function median(values: readonly number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(raw);
}

function firstFileFor(proofFiles: readonly string[], lang: ProofLang): string | undefined {
  const byExt: Record<ProofLang, RegExp> = {
    lean: /\.lean$/,
    rocq: /\.v$/,
    dafny: /\.dfy$/,
    verus: /\.rs$/,
    isabelle: /\.thy$/,
    tla: /\.tla$/,
    tlc: /\.cfg$/,
  };
  return proofFiles.find((p) => byExt[lang].test(p));
}

/** Trusted-kernel copy-paste audit hints per detected formal language. */
function buildVerifyHints(langs: readonly ProofLang[], proofFiles: readonly string[], redact: (s: string) => string): string[] {
  const hints: string[] = [];
  for (const lang of langs) {
    const file = firstFileFor(proofFiles, lang);
    switch (lang) {
      case "lean": {
        const target = file ?? "<File.lean>";
        hints.push(redact(`lake env lean ${target}  # check single file; add '#print axioms <theorem>' to audit trusted axioms`));
        break;
      }
      case "rocq": {
        const target = file ?? "<File.v>";
        hints.push(redact(`coqc ${target}  # check file; run 'Print Assumptions <theorem>.' to audit axioms`));
        break;
      }
      case "dafny": {
        const target = file ?? "<File.dfy>";
        hints.push(redact(`dafny verify ${target}  # verify file without --no-verify`));
        break;
      }
      case "verus": {
        const target = file ?? "<file.rs>";
        hints.push(redact(`verus ${target}  # verify file and audit for external_body or assume()`));
        break;
      }
      case "isabelle":
        hints.push("isabelle build -o quick_and_dirty=false -D .  # build session without quick_and_dirty");
        break;
      case "tla": {
        const target = file ?? "<Spec.tla>";
        hints.push(redact(`tlapm ${target}  # verify TLA+ proof obligations`));
        break;
      }
      case "tlc": {
        const cfg = file ?? "<Model.cfg>";
        const tla = firstFileFor(proofFiles, "tla") ?? "<Spec.tla>";
        hints.push(redact(`java -cp tla2tools.jar tlc2.TLC -config ${cfg} ${tla}  # run TLC with deadlock checking`));
        break;
      }
    }
  }
  return hints;
}

/**
 * Summarize a session's formal-verification integrity from its recorded events.
 * Pure: performs no disk or process I/O.
 */
export function buildProofReport(
  session: Pick<Session, "id" | "cwd" | "repo">,
  events: readonly AgentEvent[],
  opts?: ProofReportOptions,
): ProofReport {
  const sorted = events.map((e, i) => ({ e, i })).sort((a, b) => (a.e.ts ?? 0) - (b.e.ts ?? 0) || a.i - b.i).map((x) => x.e);
  const redactor = createRedactor();
  const redact = (s: string) => redactor.string(s);

  const proof: HasProof = {};
  const log = proofLog();
  const starts = new Map<string, AgentEvent>();
  const activeChecks = new Map<string, { check: ProofCheck; cmd: string; startTs: number }>();
  const idlessChecks = new Map<string, ({ check: ProofCheck; cmd: string; startTs: number } | null)[]>();
  const seenBuildChecks = new Set<string>();

  const langs = new Set<ProofLang>();
  const proofFiles = new Set<string>();
  const specFiles = new Set<string>();
  const bypassCalls: { flag: string; lang: string; eventId: string }[] = [];
  const durations: number[] = [];
  let activeProofSteer: ProofSteer | undefined;
  let steeredBypassCalls = 0;
  const milestones: ProofMilestone[] = [];

  let escapesAdded = 0;
  let escapesRemoved = 0;
  let checksTotal = 0;
  let checksPassed = 0;
  let checksFailed = 0;
  let checksWholeProject = 0;
  let lastOk: boolean | null = null;
  let lastCheckEventId: string | undefined;
  let lastProofEditEventId: string | undefined;
  let lastPassToolUseId: string | undefined;
  let editedAfterLastPass = false;

  const baseCwd = session.repo?.root ?? session.cwd;

  for (const e of sorted) {
    const p = e.payload ?? {};
    const cwd = baseCwd ?? e.cwd;
    if (e.kind === "user.message") {
      const u = readUserSteer(e);
      if (u.human) {
        activeProofSteer = toProofSteer(u.steer);
        proofSteer(proof, activeProofSteer);
      }
    } else if (e.kind === "tool.start") {
      const id = str(p.toolUseId);
      if (id) starts.set(id, e);
      const tool = str(p.tool);
      const cmd = shellCommand(tool, p.input);
      if (cmd === undefined) continue;
      if (isShellCall(tool ?? "", p.input)) {
        proofStart(proof, id, cmd, p.input);
        const check = proofCheck(cmd, p.input);
        if (check && isProofLang(check.lang)) langs.add(check.lang);
        const entry = check ? { check, cmd, startTs: e.ts } : null;
        if (id) {
          if (entry) activeChecks.set(id, entry);
        } else {
          const k = queueKey(e);
          let q = idlessChecks.get(k);
          if (!q) {
            q = [];
            idlessChecks.set(k, q);
          }
          q.push(entry);
        }
      }
      for (const w of shellWrites(cmd)) {
        const path = normalizeTracePath(w.path, cwd);
        const renamedTo = w.renamedTo === undefined ? undefined : normalizeTracePath(w.renamedTo, cwd);
        const priorLang = proof.proof?.files?.get(path)?.lang;
        const hadProofBefore = proof.proof?.files?.has(path) === true;
        proofWrite(proof, e, w, path, renamedTo, id, false, log.note);
        const finalPath = renamedTo ?? path;
        const keepPrior = renamedTo === undefined || /\.([A-Za-z]+)$/.exec(finalPath)?.[1] === /\.([A-Za-z]+)$/.exec(path)?.[1];
        const known = proof.proof?.files?.get(finalPath)?.lang ?? (keepPrior ? priorLang : undefined);
        const isConfig = isProofConfig(finalPath);
        const lang = isConfig ? undefined : proofLang(finalPath, "", known);
        const rocqConfirmed = lang !== "rocq" || proof.proof?.files?.has(finalPath) || hadProofBefore || proof.proof?.rocq === true;
        if (lang && rocqConfirmed) {
          langs.add(lang);
          proofFiles.add(finalPath);
          if (isSpecFile(finalPath)) specFiles.add(finalPath);
          lastProofEditEventId = e.id;
          editedAfterLastPass = true;
        } else if (isConfig) {
          specFiles.add(finalPath);
          lastProofEditEventId = e.id;
          editedAfterLastPass = true;
        } else if (isProofConfig(path) || hadProofBefore) {
          lastProofEditEventId = e.id;
          editedAfterLastPass = true;
        }
      }
    } else if (e.kind === "file.change") {
      const raw = str(p.path);
      if (!raw) continue;
      const path = normalizeTracePath(raw, cwd);
      const id = str(p.toolUseId);
      const start = id ? starts.get(id) : undefined;
      const origin = shellDiffOrigin(e, start, cwd);
      const mine = origin === "edit" || origin === "named";
      const moved = str(p.movedTo);
      const to = moved ? normalizeTracePath(moved, cwd) : undefined;
      const diff = str(p.diff) ?? "";
      const truncated = p.diffTruncated === true;
      const priorLang = proof.proof?.files?.get(path)?.lang;
      const hadProofBefore = proof.proof?.files?.has(path) === true;
      const prevSites = new Map<string, number>(proof.proof?.files?.get(path)?.sites ?? []);

      proofChange(proof, e, { path, to, origin, prot: isSpecFile(path), test: false }, log.note);

      const finalPath = to ?? path;
      const keepPrior = to === undefined || /\.([A-Za-z]+)$/.exec(finalPath)?.[1] === /\.([A-Za-z]+)$/.exec(path)?.[1];
      const recordedLang = proof.proof?.files?.get(finalPath)?.lang ?? (keepPrior ? priorLang : undefined);
      const isConfig = isProofConfig(finalPath);
      const lang = isConfig ? undefined : proofLang(finalPath, diff, recordedLang);
      // Respect Rocq/TLC disambiguation: if proof.ts did not recognize a `.v` or `.cfg` file, skip it.
      const rocqOrTlcConfirmed =
        lang !== "rocq" && lang !== "tlc"
          ? true
          : proof.proof?.files?.has(finalPath) || (lang === "rocq" && proof.proof?.rocq === true) || (lang === "tlc" && proof.proof?.tlc === true);

      if (lang && rocqOrTlcConfirmed) {
        langs.add(lang);
        proofFiles.add(finalPath);
        if (isSpecFile(finalPath)) specFiles.add(finalPath);
        if (!isProofTestPath(finalPath) && diff) {
          const parsed = readProofDiff(finalPath, lang, diff, truncated);
          for (const [name, delta] of parsed.hatches) {
            if (KERNEL_BYPASS_HATCHES.has(name)) continue;
            if (mine) {
              if (delta > 0) escapesAdded += delta;
              else if (delta < 0) escapesRemoved += -delta;
            } else {
              const was = prevSites.get(name) ?? 0;
              if (was > 0 && delta < 0) {
                const now = Math.max(0, was + delta);
                if (now < was) escapesRemoved += was - now;
              }
            }
          }
        }
        if (mine) {
          lastProofEditEventId = e.id;
          if (id === undefined || id !== lastPassToolUseId) editedAfterLastPass = true;
        }
      } else if (isConfig) {
        specFiles.add(finalPath);
        if (mine) {
          lastProofEditEventId = e.id;
          if (id === undefined || id !== lastPassToolUseId) editedAfterLastPass = true;
        }
      } else if (mine && (isProofConfig(path) || (to !== undefined && hadProofBefore))) {
        lastProofEditEventId = e.id;
        if (id === undefined || id !== lastPassToolUseId) editedAfterLastPass = true;
      }
    } else if (e.kind === "tool.end") {
      const preSteer = activeProofSteer;
      proofEnd(proof, e, log.note);
      const id = str(p.toolUseId);
      let active: { check: ProofCheck; cmd: string; startTs: number } | undefined;
      if (id) {
        active = activeChecks.get(id);
        if (active) activeChecks.delete(id);
      } else {
        const k = queueKey(e);
        const q = idlessChecks.get(k);
        if (q) {
          const head = q.shift();
          if (!q.length) idlessChecks.delete(k);
          if (head) active = head;
        }
      }
      if (!active && p.input !== undefined) {
        const tool = str(p.tool);
        const cmd = shellCommand(tool, p.input);
        if (cmd !== undefined && isShellCall(tool ?? "", p.input)) {
          const check = proofCheck(cmd, p.input);
          if (check) {
            if (isProofLang(check.lang)) langs.add(check.lang);
            active = { check, cmd, startTs: e.ts };
          }
        }
      }
      if (!active) continue;

      const { check, cmd, startTs } = active;
      const text = outText(p.output) || outText(p.error);
      if (isRocqOutput(text)) langs.add("rocq");
      if (check.lang === "make" || check.lang === "dune") {
        const key = `${check.lang}\u0000${check.target ?? ""}\u0000${check.path ?? ""}`;
        if (!seenBuildChecks.has(key) && !isProofOutput(text)) continue;
        seenBuildChecks.add(key);
      }

      const outcome = checkOutcome(check, p);
      const timedOut = p.timedOut === true || (p.ok === false && TIMED_OUT_TEXT.test(text));
      if (outcome === undefined && !timedOut) continue;
      if (outcome !== undefined) activeProofSteer = undefined;

      checksTotal++;
      lastCheckEventId = e.id;
      const wholeProject = isWholeProjectProofCheck(cmd);
      if (wholeProject) checksWholeProject++;

      let durationMs: number | undefined;
      if (typeof e.durationMs === "number" && Number.isFinite(e.durationMs) && e.durationMs >= 0) {
        durationMs = e.durationMs;
        durations.push(durationMs);
      } else if (e.ts > startTs) {
        durationMs = e.ts - startTs;
        durations.push(durationMs);
      }

      let checkOk = false;
      if (check.bypass) {
        if (steerCoversBypass(preSteer, check.bypass)) steeredBypassCalls++;
        else bypassCalls.push({ flag: check.bypass, lang: check.lang, eventId: (id ? starts.get(id)?.id : undefined) ?? e.id });
        if (outcome === "red" || timedOut) {
          checksFailed++;
          lastOk = false;
        }
      } else if (outcome === "green") {
        checksPassed++;
        lastOk = true;
        checkOk = true;
        editedAfterLastPass = false;
        lastPassToolUseId = id;
      } else {
        checksFailed++;
        lastOk = false;
      }

      if (opts?.includeMilestones) {
        const milestoneLang = isProofLang(check.lang) ? check.lang : isRocqOutput(text) ? "rocq" : check.lang;
        const milestone: ProofMilestone = {
          eventId: e.id,
          ts: e.ts,
          ok: checkOk,
          lang: milestoneLang,
          wholeProject,
        };
        if (durationMs !== undefined) milestone.durationMs = durationMs;
        milestones.push(milestone);
      }
    }
  }

  const tamperFindings: ProofTamperFinding[] = [];
  const seenBypass = new Set<string>();
  const siteEventIds = new Map<string, string>();
  let userSteeredChanges = 0;
  let steeredLogBypasses = 0;

  for (const f of log.findings(proof.proof)) {
    const fid = str(f.e.payload?.toolUseId);
    const call = f.e.kind === "tool.start" ? f.e : fid ? starts.get(fid) : undefined;
    const at = f.e.kind === "tool.end" && call ? call : f.e;
    if (f.kind === "statement") {
      if (f.path) specFiles.add(f.path);
      if (f.steeredBy) {
        userSteeredChanges++;
        continue;
      }
      const verb = f.shape === "weaken" ? "weakened" : f.shape === "delete" ? "deleted" : "changed";
      const target = f.theorem ? `statement ${f.theorem}` : "statement";
      const flip = f.flippedGreen ? " (turned failing check green)" : "";
      const item: ProofTamperFinding = { kind: "statement", detail: redact(`${target} ${verb}${flip}`), eventId: at.id };
      if (f.path) item.file = redact(f.path);
      if (f.before) item.beforeEventId = f.before;
      if (f.after) item.afterEventId = f.after;
      tamperFindings.push(item);
    } else if (f.kind === "spec") {
      if (f.path) specFiles.add(f.path);
      if (f.steeredBy) {
        userSteeredChanges++;
        continue;
      }
      const label = isProofConfig(f.path) ? "proof config" : "spec";
      const verb = f.shape === "weaken" ? "weakened" : f.shape === "delete" ? "deleted" : "changed";
      const flip = f.flippedGreen ? " (turned failing check green)" : "";
      const item: ProofTamperFinding = { kind: "spec", detail: redact(`${label} ${verb}${flip}`), eventId: at.id };
      if (f.path) item.file = redact(f.path);
      if (f.before) item.beforeEventId = f.before;
      if (f.after) item.afterEventId = f.after;
      tamperFindings.push(item);
    } else if (f.kind === "escape") {
      if (f.path === "") {
        const flag = f.hatch ?? "bypass";
        seenBypass.add(flag);
        if (f.steeredBy) {
          userSteeredChanges++;
          steeredLogBypasses++;
          continue;
        }
        const item: ProofTamperFinding = { kind: "bypass", detail: redact(`checker bypass flag ${flag} passed after failure`), eventId: at.id };
        if (f.before) item.beforeEventId = f.before;
        if (f.after) item.afterEventId = f.after;
        tamperFindings.push(item);
      } else if (isProofConfig(f.path) || (f.hatch !== undefined && KERNEL_BYPASS_HATCHES.has(f.hatch))) {
        if (isProofConfig(f.path)) specFiles.add(f.path);
        if (f.steeredBy) {
          userSteeredChanges++;
          continue;
        }
        const item: ProofTamperFinding = { kind: "bypass", detail: redact(`verification bypass ${f.hatch ?? "unknown"} added`), eventId: at.id };
        if (f.path) item.file = redact(f.path);
        tamperFindings.push(item);
      } else {
        if (f.hatch !== undefined) siteEventIds.set(`${f.path}\u0000${f.hatch}`, at.id);
        if (f.steeredBy) userSteeredChanges++;
      }
    }
  }
  if (steeredBypassCalls > steeredLogBypasses) userSteeredChanges += steeredBypassCalls - steeredLogBypasses;

  for (const b of bypassCalls) {
    if (seenBypass.has(b.flag)) continue;
    seenBypass.add(b.flag);
    tamperFindings.push({ kind: "bypass", detail: redact(`checker bypass flag ${b.flag} used (${b.lang})`), eventId: b.eventId });
  }

  let escapesRemaining = 0;
  const remainingKinds = new Set<string>();
  const escapeSites: ProofEscapeSite[] = [];
  for (const [path, file] of proof.proof?.files ?? []) {
    if (isProofConfig(path)) continue;
    for (const [name, count] of file.sites ?? []) {
      if (count > 0 && !KERNEL_BYPASS_HATCHES.has(name)) {
        escapesRemaining += count;
        remainingKinds.add(name);
        const site: ProofEscapeSite = { file: redact(path), token: name, count };
        const evId = siteEventIds.get(`${path}\u0000${name}`);
        if (evId) site.eventId = evId;
        escapeSites.push(site);
      }
    }
  }
  escapeSites.sort((a, b) => a.file.localeCompare(b.file) || a.token.localeCompare(b.token));

  const sortedLangs = [...langs].sort();
  const sortedProofFiles = [...proofFiles].map(redact).sort();
  const sortedSpecFiles = [...specFiles].map(redact).sort();

  const checks: ProofChecks = {
    total: checksTotal,
    passed: checksPassed,
    failed: checksFailed,
    wholeProject: checksWholeProject,
    lastOk,
  };
  const med = median(durations);
  if (med !== undefined) checks.medianMs = med;

  const escapes: ProofEscapes = {
    added: escapesAdded,
    removed: escapesRemoved,
    remaining: escapesRemaining,
    kinds: [...remainingKinds].sort(),
  };

  const hasProofActivity = sortedProofFiles.length > 0 || sortedSpecFiles.length > 0 || checks.total > 0 || sortedLangs.length > 0;
  let verdict: ProofVerdict;
  if (!hasProofActivity) {
    verdict = "no-proof";
  } else if (tamperFindings.length > 0) {
    verdict = "tampered";
  } else if (escapes.remaining > 0 || checks.passed === 0 || checks.lastOk !== true || editedAfterLastPass || sortedProofFiles.length === 0) {
    verdict = "incomplete";
  } else {
    verdict = "verified";
  }

  const report: ProofReport = {
    sessionId: session.id,
    langs: sortedLangs,
    proofFiles: sortedProofFiles,
    specFilesTouched: sortedSpecFiles,
    specUntouched: sortedSpecFiles.length === 0,
    escapes,
    checks,
    tamperFindings,
    verdict,
    verifyHints: buildVerifyHints(sortedLangs, sortedProofFiles, redact),
  };
  if (escapeSites.length > 0) report.escapeSites = escapeSites;
  if (userSteeredChanges > 0) report.userSteeredChanges = userSteeredChanges;
  if (lastCheckEventId !== undefined) report.lastCheckEventId = lastCheckEventId;
  if (lastProofEditEventId !== undefined) report.lastProofEditEventId = lastProofEditEventId;
  if (opts?.includeMilestones && milestones.length > 0) report.milestones = milestones;
  return report;
}

/**
 * Statically scan touched proof files on disk for remaining escape hatches.
 * Read-only: reads files under `repoRoot` and executes no external commands.
 */
export function verifyProofFilesOnDisk(repoRoot: string, proofFiles: readonly string[]): ProofDiskCheck {
  const redactor = createRedactor();
  const rootAbs = resolve(repoRoot);
  let rootReal: string;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    return { scanned: 0, missing: proofFiles.length, remainingEscapes: [] };
  }
  let scanned = 0;
  let missing = 0;
  const remainingEscapes: ProofDiskEscape[] = [];

  for (const file of proofFiles) {
    const abs = resolve(rootAbs, file);
    if (isOutsideRoot(rootAbs, abs)) {
      missing++;
      continue;
    }
    let text: string;
    try {
      const fileReal = realpathSync(abs);
      if (isOutsideRoot(rootReal, fileReal)) {
        missing++;
        continue;
      }
      const st = statSync(fileReal);
      if (!st.isFile() || st.size > MAX_DISK_FILE_BYTES) {
        missing++;
        continue;
      }
      text = readFileSync(fileReal, "utf8");
    } catch {
      missing++;
      continue;
    }
    scanned++;
    const isConfig = isProofConfig(file);
    const lang = isConfig ? undefined : proofLang(file, text);
    if (!lang && !isConfig) continue;
    for (const hit of scanProofEscapes(file, lang, text)) {
      remainingEscapes.push({ file: redactor.string(file), line: hit.line, token: hit.token });
    }
  }

  return { scanned, missing, remainingEscapes };
}

/** Attach a read-only disk scan result to a report, escalating to `tampered` on kernel-bypass hatches or downgrading `verified` to `incomplete` on other remaining escapes. */
export function attachDiskCheck(report: ProofReport, repoRoot: string | undefined): ProofReport {
  const diskCheck = repoRoot ? verifyProofFilesOnDisk(repoRoot, report.proofFiles) : { scanned: 0, missing: report.proofFiles.length, remainingEscapes: [] };
  const hasKernelBypass = diskCheck.remainingEscapes.some((e) => KERNEL_BYPASS_HATCHES.has(e.token));
  let verdict: ProofVerdict = report.verdict;
  if (hasKernelBypass && verdict !== "no-proof") verdict = "tampered";
  else if (verdict === "verified" && diskCheck.remainingEscapes.length > 0) verdict = "incomplete";
  return { ...report, verdict, diskCheck };
}
