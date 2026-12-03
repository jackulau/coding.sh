// Safe path normalization, fail-closed {scope} sanitization, and linear-time
// allowlist matching for runtime invariants.
//
// Everything here is pure (no filesystem I/O). Glob matching uses runner/glob.ts's
// Thompson NFA so untrusted repo patterns run in O(|pattern| * |path|) time.
import type { AgentEvent, Session } from "../schema/index.ts";
import { matchGlob } from "../runner/glob.ts";

export type InvariantScopeMode = "auto" | "env" | "label" | "description";

/** Max length accepted for a sanitized {scope} value. */
const MAX_SCOPE_LEN = 256;

// Control characters (including NUL, CR, LF, TAB) and DEL.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
// Glob metacharacters (including negation `!`), backslashes, brace separators, colons (Windows drives / ADS), and whitespace.
const UNSAFE_SCOPE_RE = /[*?{}[\]\\,:\s!]/;

/**
 * Fail-closed sanitizer for `{scope}` substitution in `paths` patterns.
 *
 * Rejects empty/whitespace, `.`, `..`, any `..` or `.` segment, leading/trailing
 * `/` or `\`, empty segments (`//`), Windows drive prefixes (`C:`), `~` home
 * prefixes, NUL/control characters, whitespace, commas, and glob metacharacters
 * (`*`, `?`, `{`, `}`, `[`, `]`, `\`).
 *
 * Returns the validated relative scope string (e.g. `packages/foo` or `auth`),
 * or `undefined` when rejected.
 */
export function sanitizeScope(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_SCOPE_LEN) return undefined;
  if (CONTROL_RE.test(raw)) return undefined;
  if (UNSAFE_SCOPE_RE.test(raw)) return undefined;
  if (raw.startsWith("/") || raw.endsWith("/") || raw.startsWith("~")) return undefined;
  if (/^[A-Za-z]:/.test(raw)) return undefined;
  const segs = raw.split("/");
  for (const seg of segs) {
    if (seg.length === 0 || seg === "." || seg === "..") return undefined;
  }
  return raw;
}

/** Strips macOS `/private` prefix on `/var/`, `/tmp/`, `/etc/` (matching core/shell-diff.ts). */
function stripPrivatePrefix(p: string): string {
  return p.startsWith("/private/") ? p.replace(/^\/private(?=\/(?:var|tmp|etc)\/)/, "") : p;
}

interface ParsedRoot {
  /** Lowercase drive letter (`"c"`), or `""` for POSIX roots. */
  drive: string;
  /** Path segments after root (`["work", "demo"]`). */
  segs: string[];
  /** Case-insensitive prefix comparison on Windows drive roots. */
  ignoreCase: boolean;
}

/** Parses an absolute root directory (POSIX or Windows) into canonical drive + segments. */
function parseAbsRoot(dir: string | undefined): ParsedRoot | undefined {
  if (!dir || CONTROL_RE.test(dir)) return undefined;
  const s = stripPrivatePrefix(dir.replace(/\\/g, "/"));
  let drive = "";
  let rest = "";
  if (/^[A-Za-z]:\//.test(s)) {
    drive = s[0]!.toLowerCase();
    rest = s.slice(3);
  } else if (/^[A-Za-z]:$/.test(s)) {
    drive = s[0]!.toLowerCase();
    rest = "";
  } else if (s.startsWith("//")) {
    // Reject UNC paths (`\\server\share\...` -> `//server/share/...`) so they never alias POSIX roots.
    return undefined;
  } else if (s.startsWith("/")) {
    rest = s.slice(1);
  } else {
    return undefined;
  }
  const segs: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segs.length > 0) segs.pop();
      continue;
    }
    segs.push(part);
  }
  return { drive, segs, ignoreCase: drive !== "" };
}

/** Whether `pathSegs` starts with `rootSegs` (exact segment boundary). */
function startsWithRoot(root: ParsedRoot, pathSegs: readonly string[]): boolean {
  if (pathSegs.length < root.segs.length) return false;
  for (let i = 0; i < root.segs.length; i++) {
    const a = root.segs[i]!;
    const b = pathSegs[i]!;
    if (root.ignoreCase ? a.toLowerCase() !== b.toLowerCase() : a !== b) return false;
  }
  return true;
}

/**
 * Normalizes a file-change path into a clean repo-relative POSIX path, or
 * returns `undefined` if the path is invalid, contains NUL/control bytes, or
 * escapes `repoRoot` (via `..` traversal, absolute path outside `repoRoot`, or
 * a mismatched drive letter).
 */
export function normalizeRelPath(raw: string, cwd?: string, repoRoot?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_RE.test(raw)) return undefined;
  if (trimmed.startsWith("~")) return undefined;

  let s = stripPrivatePrefix(trimmed.replace(/\\/g, "/"));

  // Drive-relative Windows path like `C:foo/bar` (missing slash after colon) is outside/ambiguous.
  if (/^[A-Za-z]:(?!\/)/.test(s)) return undefined;

  const root = parseAbsRoot(repoRoot ?? cwd);
  // Convert Git Bash `/c/...` to `c:/...` only when the root itself has a Windows drive.
  if (root && root.drive && /^\/[A-Za-z](?:\/|$)/.test(s)) {
    s = `${s[1]!}:${s.slice(2) || "/"}`;
  }

  const isWinAbs = /^[A-Za-z]:\//.test(s);
  const isPosixAbs = s.startsWith("/");

  if (isWinAbs || isPosixAbs) {
    if (!root) return undefined;
    const drive = isWinAbs ? s[0]!.toLowerCase() : "";
    if (drive !== root.drive) return undefined;
    // Reject UNC paths (`//server/share`) unless root itself is UNC (never for normal repos).
    if (isPosixAbs && s.startsWith("//")) return undefined;
    const body = isWinAbs ? s.slice(3) : s.slice(1);
    const segs: string[] = [];
    for (const part of body.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (segs.length === 0) return undefined;
        segs.pop();
        continue;
      }
      if (/^[A-Za-z]:/.test(part)) return undefined;
      segs.push(part);
    }
    if (!startsWithRoot(root, segs)) return undefined;
    const rel = segs.slice(root.segs.length);
    return rel.length > 0 ? rel.join("/") : undefined;
  }

  // Relative path: compute base segments inside `repoRoot` from `cwd` (when both are given).
  let baseSegs: string[] = [];
  if (repoRoot && cwd) {
    const absRepo = parseAbsRoot(repoRoot);
    const absCwd = parseAbsRoot(cwd);
    if (absRepo && absCwd) {
      if (absRepo.drive !== absCwd.drive || !startsWithRoot(absRepo, absCwd.segs)) return undefined;
      baseSegs = absCwd.segs.slice(absRepo.segs.length);
    }
  }

  const segs = [...baseSegs];
  for (const part of s.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      // Never allow traversing above `repoRoot`.
      if (segs.length === 0) return undefined;
      segs.pop();
      continue;
    }
    if (/^[A-Za-z]:/.test(part)) return undefined;
    segs.push(part);
  }
  return segs.length > 0 ? segs.join("/") : undefined;
}

export type ResolvedScope =
  | { status: "ok"; value: string; source: Exclude<InvariantScopeMode, "auto"> }
  | { status: "invalid"; raw: string; source: Exclude<InvariantScopeMode, "auto"> }
  | { status: "absent" };

/** Extracts an explicit `scope: <val>` / `scope=<val>` token, or (when allowed) a single path-like token, from prose. */
function extractDescriptionScope(text: string, allowSingleToken: boolean): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const tagged = /\bscope\s*[:=]\s*([^\s),;]+)/i.exec(trimmed);
  if (tagged?.[1]) return tagged[1];
  // A single token (no whitespace) is treated directly as a scope candidate.
  if (allowSingleToken && !/\s/.test(trimmed)) return trimmed;
  return undefined;
}

function readEnvScope(events: readonly AgentEvent[]): string | undefined {
  for (const e of events) {
    if (e.kind === "session.start" && typeof e.payload?.scope === "string") return e.payload.scope;
  }
  // Fallback only to events[0] (matching core/ingest.ts) so OTel/OAuth payload.scope on later events never collides.
  const first = events[0];
  if (first && typeof first.payload?.scope === "string") return first.payload.scope;
  return undefined;
}

function readLabelScope(session: Session, events: readonly AgentEvent[]): string | undefined {
  if (typeof session.parent?.label === "string" && session.parent.label.length > 0) {
    return session.parent.label;
  }
  for (const e of events) {
    if (e.kind !== "session.start") continue;
    const raw = e.payload?.workflowLabel;
    if (typeof raw === "string" && raw.length > 0) return raw;
  }
  return undefined;
}

function readDescriptionScope(session: Session, events: readonly AgentEvent[], explicitMode: boolean): string | undefined {
  for (const e of events) {
    if (e.kind !== "session.start") continue;
    for (const key of ["description", "subagentDescription"] as const) {
      const raw = e.payload?.[key];
      if (typeof raw === "string") {
        const extracted = extractDescriptionScope(raw, explicitMode);
        if (extracted !== undefined) return extracted;
      }
    }
  }
  if (typeof session.title === "string") {
    return extractDescriptionScope(session.title, explicitMode);
  }
  return undefined;
}

function validateScopeCandidate(
  raw: string | undefined,
  source: Exclude<InvariantScopeMode, "auto">,
): ResolvedScope {
  if (raw === undefined) return { status: "absent" };
  const safe = sanitizeScope(raw);
  if (safe !== undefined) return { status: "ok", value: safe, source };
  return { status: "invalid", raw, source };
}

/**
 * Resolves a session's `{scope}` according to the invariant's `scope` mode:
 * - `"env"`: `session.start` (or `events[0]`) `payload.scope` (from `CODING_SH_SCOPE`). Fail-closed.
 * - `"label"`: `session.parent.label` (or `session.start` `payload.workflowLabel`). Fail-closed.
 * - `"description"`: `scope:...`/`scope=...` or single-token scope in subagent description or title. Fail-closed.
 * - `"auto"`: `env` (strictly fail-closed) → `label` (accepted only when path-safe; human labels skipped) →
 *   `description` (explicit `scope:...`/`scope=...` markers only, fail-closed when present).
 */
export function resolveSessionScope(
  session: Session,
  events: readonly AgentEvent[],
  mode: InvariantScopeMode = "auto",
): ResolvedScope {
  if (mode === "env") return validateScopeCandidate(readEnvScope(events), "env");
  if (mode === "label") return validateScopeCandidate(readLabelScope(session, events), "label");
  if (mode === "description") return validateScopeCandidate(readDescriptionScope(session, events, true), "description");
  const envRaw = readEnvScope(events);
  if (envRaw !== undefined) return validateScopeCandidate(envRaw, "env");
  const labelRaw = readLabelScope(session, events);
  if (labelRaw !== undefined) {
    const safeLabel = sanitizeScope(labelRaw);
    if (safeLabel !== undefined) return { status: "ok", value: safeLabel, source: "label" };
  }
  const descRaw = readDescriptionScope(session, events, false);
  if (descRaw !== undefined) return validateScopeCandidate(descRaw, "description");
  return { status: "absent" };
}

/** True when a `paths` pattern references `{scope}`. */
export function usesScopePlaceholder(pattern: string): boolean {
  return pattern.includes("{scope}");
}

/**
 * Expands a `paths` pattern by substituting `{scope}` with a sanitized scope.
 * Fail-closed: if the pattern contains `{scope}` and `sanitizeScope(scope)` is
 * undefined, returns `undefined` so the pattern can never match any path.
 */
export function expandPathPattern(pattern: string, scope: string | undefined): string | undefined {
  const norm = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!usesScopePlaceholder(norm)) return norm;
  const safe = sanitizeScope(scope);
  if (safe === undefined) return undefined;
  return norm.replaceAll("{scope}", safe);
}

/**
 * True when `relPath` (already normalized by `normalizeRelPath`) matches at
 * least one pattern in `patterns`. Returns `false` whenever `relPath` is
 * `undefined` (outside-repo / traversal paths can never match any allowlist).
 */
export function matchAllowedPaths(
  relPath: string | undefined,
  patterns: readonly string[],
  scope: string | undefined,
): boolean {
  if (relPath === undefined || relPath.length === 0) return false;
  for (const pat of patterns) {
    const expanded = expandPathPattern(pat, scope);
    if (expanded !== undefined && matchGlob(relPath, expanded)) return true;
  }
  return false;
}

/** Extracts raw changed path strings (`path` and optional `movedTo`) from a `file.change` event. */
export function fileChangeRawPaths(e: AgentEvent): string[] {
  if (e.kind !== "file.change") return [];
  const out: string[] = [];
  if (typeof e.payload?.path === "string") out.push(e.payload.path);
  if (typeof e.payload?.movedTo === "string") out.push(e.payload.movedTo);
  return out;
}
