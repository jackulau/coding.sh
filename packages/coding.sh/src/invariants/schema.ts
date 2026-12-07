// Schema, strict validation, and safe discovery for `invariants.toml`.
//
// Files:
//   - User-level: `<codingShHome>/invariants.toml`
//   - Repo-level: `<repoRoot>/.coding.sh/invariants.toml` (symlink-contained inside repoRoot)
//
// Repo-level invariants override user-level invariants with the same `name`.
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { searchStops } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { parseToml, TomlError, type TomlTable, type TomlValue } from "../core/toml.ts";
import { BUILTIN_PREDICATES, compilePredicate } from "../judge/predicates.ts";
import { parseNumber, parseWhere, QueryError, scoreNames } from "../query/where.ts";
import type { InvariantScopeMode } from "./paths.ts";

export type InvariantSeverity = "error" | "warn";
export type InvariantGroup = "run" | "tree" | "workflow";
export type GroupMetric = "cost" | "tokens" | "tool.errors" | "sessions" | "files.shared" | "failed.rate" | "unended";
export type GroupOp = ":" | "<" | "<=" | ">" | ">=";

export interface GroupComparison {
  metric: GroupMetric;
  op: GroupOp;
  value: number;
  raw: string;
}

export interface InvariantDef {
  name: string;
  source: string;
  origin: "user" | "repo" | "file";
  /** Optional disable flag (`enabled = false` in a repo file disables a user-level invariant of the same name). */
  enabled?: boolean;
  applies?: string;
  expect?: string;
  args?: Record<string, unknown>;
  paths?: string[];
  scope: InvariantScopeMode;
  group?: InvariantGroup;
  after?: string;
  afterMs: number;
  severity: InvariantSeverity;
  description?: string;
}

export const INVARIANT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const DEFAULT_AFTER_MS = 15 * 60_000;
export const INVARIANT_GROUPS: readonly InvariantGroup[] = ["run", "tree", "workflow"];
export const INVARIANT_SCOPES: readonly InvariantScopeMode[] = ["auto", "env", "label", "description"];
export const INVARIANT_SEVERITIES: readonly InvariantSeverity[] = ["error", "warn"];
export const GROUP_METRICS: readonly GroupMetric[] = [
  "cost",
  "tokens",
  "tool.errors",
  "sessions",
  "files.shared",
  "failed.rate",
  "unended",
];

const ALLOWED_INVARIANT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "enabled",
  "applies",
  "expect",
  "args",
  "paths",
  "scope",
  "group",
  "after",
  "severity",
  "description",
]);

/** A bare kebab/identifier token (no query operators, whitespace, or quotes) names a predicate. */
const BARE_PREDICATE_RE = /^[a-z0-9][a-z0-9_-]*$/i;
const GROUP_CLAUSE_RE = /^([a-z][a-z0-9._-]*)(<=|>=|<|>|:)(.+)$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Invalid `invariants.toml` syntax, schema, predicate, or symlink escape (CLI exit 2). */
export class InvariantConfigError extends Error {
  readonly file?: string;
  readonly reason = "invalid_invariants";
  constructor(message: string, file?: string) {
    super(file ? `${file}: ${message}` : message);
    this.name = "InvariantConfigError";
    if (file !== undefined) this.file = file;
  }
}

function isPlainTable(v: unknown): v is TomlTable {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** True when `name` is a built-in deterministic trace predicate in `BUILTIN_PREDICATES`. */
export function isBuiltinPredicateName(name: string): boolean {
  return Object.hasOwn(BUILTIN_PREDICATES, name);
}

/** Parses one or more space-separated group comparisons (e.g. `cost<=2 files.shared:0`). */
export function parseGroupExpect(raw: string, file?: string, context = "expect"): GroupComparison[] {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) throw new InvariantConfigError(`${context} must not be empty`, file);
  const out: GroupComparison[] = [];
  for (const tok of tokens) {
    const m = GROUP_CLAUSE_RE.exec(tok);
    if (!m) {
      throw new InvariantConfigError(
        `${context}: invalid group comparison ${JSON.stringify(tok)} (expected <metric><op><value>, e.g. cost<=2 or files.shared:0)`,
        file,
      );
    }
    const metric = m[1]!;
    const op = m[2] as GroupOp;
    const rhs = m[3]!;
    if (!(GROUP_METRICS as readonly string[]).includes(metric)) {
      throw new InvariantConfigError(
        `${context}: unknown group metric ${JSON.stringify(metric)} (one of ${GROUP_METRICS.join(", ")})`,
        file,
      );
    }
    const gm = metric as GroupMetric;
    const value = parseGroupValue(gm, rhs, tok, file, context);
    out.push({ metric: gm, op, value, raw: tok });
  }
  return out;
}

function parseGroupValue(metric: GroupMetric, rhs: string, clause: string, file: string | undefined, context: string): number {
  if (metric === "cost") {
    const n = parseNumber(rhs, "usd");
    if (n === undefined || !Number.isFinite(n) || n < 0) {
      throw new InvariantConfigError(`${context}: ${clause}: cost must be a non-negative USD amount (e.g. 2 or $0.5)`, file);
    }
    return n;
  }
  if (metric === "failed.rate") {
    const pct = /^(\d+(?:\.\d+)?|\.\d+)%$/.exec(rhs);
    const n = pct ? Number(pct[1]) / 100 : /^(\d+(?:\.\d+)?|\.\d+)$/.test(rhs) ? Number(rhs) : undefined;
    if (n === undefined || !Number.isFinite(n) || n < 0 || n > 1) {
      throw new InvariantConfigError(`${context}: ${clause}: failed.rate must be a fraction in [0, 1] or percentage 0%..100%`, file);
    }
    return n;
  }
  const n = parseNumber(rhs, "count");
  if (n === undefined || !Number.isFinite(n) || n < 0) {
    throw new InvariantConfigError(`${context}: ${clause}: ${metric} must be a non-negative number (k/M suffixes work)`, file);
  }
  return n;
}

function toPlainObject(v: TomlValue): unknown {
  if (Array.isArray(v)) return v.map(toPlainObject);
  if (isPlainTable(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      Object.defineProperty(out, k, {
        value: toPlainObject(x),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return v;
}

/** Parses and validates one `invariants.toml` document. */
export function parseInvariantsToml(text: string, source: string, origin: InvariantDef["origin"]): InvariantDef[] {
  let root: TomlTable;
  try {
    root = parseToml(text, source);
  } catch (err) {
    if (err instanceof TomlError) throw new InvariantConfigError(`invalid TOML: ${err.message}`);
    throw err;
  }

  for (const key of Object.keys(root)) {
    if (key !== "invariant") {
      throw new InvariantConfigError(`unknown top-level key ${JSON.stringify(key)} (expected [[invariant]] tables)`, source);
    }
  }

  const rawList = root.invariant;
  if (rawList === undefined) return [];
  if (!Array.isArray(rawList) || !rawList.every(isPlainTable)) {
    throw new InvariantConfigError("invariant must be an array of tables ([[invariant]])", source);
  }

  const seenNames = new Set<string>();
  const defs: InvariantDef[] = [];

  for (let i = 0; i < rawList.length; i++) {
    const t = rawList[i]!;
    const label = `invariant[${i}]`;

    for (const key of Object.keys(t)) {
      if (!ALLOWED_INVARIANT_KEYS.has(key)) {
        throw new InvariantConfigError(`${label}: unknown key ${JSON.stringify(key)}`, source);
      }
    }

    const name = t.name;
    if (typeof name !== "string" || !INVARIANT_NAME_RE.test(name)) {
      throw new InvariantConfigError(
        `${label}.name must be a string matching /^[a-z0-9][a-z0-9._-]{0,63}$/, got ${JSON.stringify(name)}`,
        source,
      );
    }
    if (seenNames.has(name)) {
      throw new InvariantConfigError(`duplicate invariant name ${JSON.stringify(name)}`, source);
    }
    seenNames.add(name);
    const ctx = `invariant ${JSON.stringify(name)}`;

    let enabled = true;
    if (t.enabled !== undefined) {
      if (typeof t.enabled !== "boolean") {
        throw new InvariantConfigError(`${ctx}: enabled must be a boolean`, source);
      }
      enabled = t.enabled;
    }

    let description: string | undefined;
    if (t.description !== undefined) {
      if (typeof t.description !== "string") {
        throw new InvariantConfigError(`${ctx}: description must be a string`, source);
      }
      description = t.description;
    }

    let severity: InvariantSeverity = "error";
    if (t.severity !== undefined) {
      if (typeof t.severity !== "string" || !(INVARIANT_SEVERITIES as readonly string[]).includes(t.severity)) {
        throw new InvariantConfigError(`${ctx}: severity must be one of ${INVARIANT_SEVERITIES.join(", ")}, got ${JSON.stringify(t.severity)}`, source);
      }
      severity = t.severity as InvariantSeverity;
    }

    let group: InvariantGroup | undefined;
    if (t.group !== undefined) {
      if (typeof t.group !== "string" || !(INVARIANT_GROUPS as readonly string[]).includes(t.group)) {
        throw new InvariantConfigError(`${ctx}: group must be one of ${INVARIANT_GROUPS.join(", ")}, got ${JSON.stringify(t.group)}`, source);
      }
      group = t.group as InvariantGroup;
    }

    let scope: InvariantScopeMode = "auto";
    if (t.scope !== undefined) {
      if (group !== undefined) {
        throw new InvariantConfigError(`${ctx}: scope is not allowed on group invariants`, source);
      }
      if (typeof t.scope !== "string" || !(INVARIANT_SCOPES as readonly string[]).includes(t.scope)) {
        throw new InvariantConfigError(`${ctx}: scope must be one of ${INVARIANT_SCOPES.join(", ")}, got ${JSON.stringify(t.scope)}`, source);
      }
      scope = t.scope as InvariantScopeMode;
    }

    let after: string | undefined;
    let afterMs = DEFAULT_AFTER_MS;
    if (t.after !== undefined) {
      if (group !== undefined) {
        throw new InvariantConfigError(`${ctx}: after is not allowed on group invariants`, source);
      }
      if (typeof t.after !== "string") {
        throw new InvariantConfigError(`${ctx}: after must be a duration string (e.g. "30m"), got ${JSON.stringify(t.after)}`, source);
      }
      const parsed = parseNumber(t.after, "ms");
      if (parsed === undefined || !Number.isFinite(parsed) || parsed <= 0) {
        throw new InvariantConfigError(`${ctx}: after must be a positive duration (e.g. "15m", "30m", "2h"), got ${JSON.stringify(t.after)}`, source);
      }
      after = t.after.trim();
      afterMs = parsed;
    }

    let applies: string | undefined;
    if (t.applies !== undefined) {
      if (typeof t.applies !== "string") {
        throw new InvariantConfigError(`${ctx}: applies must be a --where query string`, source);
      }
      const trimmed = t.applies.trim();
      if (trimmed) {
        try {
          const parsed = parseWhere(trimmed, { refs: false });
          if (parsed.sort || parsed.limit !== undefined) {
            throw new InvariantConfigError(`${ctx}: applies cannot use sort: or limit: directives`, source);
          }
          if (scoreNames(parsed.root).length) throw new InvariantConfigError(`${ctx}: applies cannot use score.<name> clauses: invariants do not read labels`, source);
        } catch (err) {
          if (err instanceof InvariantConfigError) throw err;
          if (err instanceof QueryError) {
            throw new InvariantConfigError(`${ctx}: invalid applies query: ${err.message}`, source);
          }
          throw err;
        }
        applies = trimmed;
      }
    }

    let pathsList: string[] | undefined;
    if (t.paths !== undefined) {
      if (group !== undefined) {
        throw new InvariantConfigError(`${ctx}: paths is mutually exclusive with group`, source);
      }
      if (!Array.isArray(t.paths) || t.paths.length === 0) {
        throw new InvariantConfigError(`${ctx}: paths must be a non-empty array of glob strings`, source);
      }
      pathsList = [];
      for (let pi = 0; pi < t.paths.length; pi++) {
        const p = t.paths[pi];
        if (typeof p !== "string" || !p.trim() || CONTROL_RE.test(p)) {
          throw new InvariantConfigError(`${ctx}: paths[${pi}] must be a non-empty string with no control characters`, source);
        }
        pathsList.push(p.trim());
      }
    }

    let expect: string | undefined;
    if (t.expect !== undefined) {
      if (typeof t.expect !== "string" || !t.expect.trim()) {
        throw new InvariantConfigError(`${ctx}: expect must be a non-empty string`, source);
      }
      expect = t.expect.trim();
    }

    let args: Record<string, unknown> | undefined;
    if (t.args !== undefined) {
      if (group !== undefined) {
        throw new InvariantConfigError(`${ctx}: args is not allowed on group invariants`, source);
      }
      if (!isPlainTable(t.args)) {
        throw new InvariantConfigError(`${ctx}: args must be a TOML table`, source);
      }
      args = toPlainObject(t.args) as Record<string, unknown>;
    }

    if (enabled && expect === undefined && pathsList === undefined) {
      throw new InvariantConfigError(`${ctx}: must specify at least one of expect or paths`, source);
    }

    if (group !== undefined) {
      if (expect === undefined) {
        if (enabled) throw new InvariantConfigError(`${ctx}: group invariants require expect`, source);
      } else {
        if (isBuiltinPredicateName(expect)) {
          throw new InvariantConfigError(`${ctx}: built-in predicate ${JSON.stringify(expect)} is not allowed on group invariants`, source);
        }
        parseGroupExpect(expect, source, `${ctx}.expect`);
      }
    } else if (expect !== undefined) {
      if (isBuiltinPredicateName(expect)) {
        try {
          compilePredicate(BUILTIN_PREDICATES[expect]!, args ?? {});
        } catch (err) {
          throw new InvariantConfigError(
            `${ctx}: invalid args for predicate ${JSON.stringify(expect)}: ${(err as Error).message}`,
            source,
          );
        }
      } else {
        if (args !== undefined) {
          throw new InvariantConfigError(
            `${ctx}: args is only allowed when expect names a built-in predicate (got ${JSON.stringify(expect)})`,
            source,
          );
        }
        if (BARE_PREDICATE_RE.test(expect)) {
          const names = Object.keys(BUILTIN_PREDICATES).sort().join(", ");
          throw new InvariantConfigError(
            `${ctx}: unknown predicate ${JSON.stringify(expect)} (built-ins: ${names}; or use a --where expression like "tool.errors<5")`,
            source,
          );
        }
        try {
          const parsed = parseWhere(expect, { refs: false });
          if (parsed.sort || parsed.limit !== undefined) {
            throw new InvariantConfigError(`${ctx}: expect cannot use sort: or limit: directives`, source);
          }
          if (!parsed.root) {
            throw new InvariantConfigError(`${ctx}: expect must not be empty`, source);
          }
          if (scoreNames(parsed.root).length) throw new InvariantConfigError(`${ctx}: expect cannot use score.<name> clauses: invariants do not read labels`, source);
        } catch (err) {
          if (err instanceof InvariantConfigError) throw err;
          if (err instanceof QueryError) {
            throw new InvariantConfigError(`${ctx}: invalid expect query: ${err.message}`, source);
          }
          throw err;
        }
      }
    } else if (args !== undefined) {
      throw new InvariantConfigError(`${ctx}: args requires a built-in predicate in expect`, source);
    }

    const def: InvariantDef = {
      name,
      source,
      origin,
      scope,
      afterMs,
      severity,
    };
    if (!enabled) def.enabled = false;
    if (applies !== undefined) def.applies = applies;
    if (expect !== undefined) def.expect = expect;
    if (args !== undefined) def.args = args;
    if (pathsList !== undefined) def.paths = pathsList;
    if (group !== undefined) def.group = group;
    if (after !== undefined) def.after = after;
    if (description !== undefined) def.description = description;
    defs.push(def);
  }

  return defs;
}

/** True when `child` resolves strictly inside `root` (after realpath resolution). */
function isContainedIn(rootReal: string, childReal: string): boolean {
  const rel = relative(rootReal, childReal);
  return rel !== "" && rel !== "." && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

/**
 * Safely resolves `<repoRoot>/.coding.sh/invariants.toml`.
 * Never traverses above `repoRoot`; refuses symlinks escaping `repoRoot` with
 * `InvariantConfigError`. Returns `undefined` when no repo invariants file exists.
 */
export function resolveRepoInvariantsFile(repoRoot: string): string | undefined {
  let rootReal: string;
  try {
    rootReal = realpathSync(repoRoot);
  } catch {
    return undefined;
  }
  const dotDir = join(rootReal, ".coding.sh");
  const candidate = join(dotDir, "invariants.toml");
  try {
    lstatSync(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") {
      return undefined;
    }
    throw new InvariantConfigError(`cannot inspect invariants file: ${(err as Error).message}`, candidate);
  }

  let dirReal: string;
  let fileReal: string;
  try {
    dirReal = realpathSync(dotDir);
    fileReal = realpathSync(candidate);
  } catch {
    // Broken symlink or unreadable target.
    throw new InvariantConfigError("invariants.toml symlink cannot be resolved", candidate);
  }

  if (!isContainedIn(rootReal, dirReal)) {
    throw new InvariantConfigError(`.coding.sh symlink resolves outside repository root ${rootReal}`, candidate);
  }
  if (!isContainedIn(rootReal, fileReal)) {
    throw new InvariantConfigError(`invariants.toml symlink resolves outside repository root ${rootReal}`, candidate);
  }
  let st;
  try {
    st = statSync(fileReal);
  } catch (err) {
    throw new InvariantConfigError(`cannot stat invariants file: ${(err as Error).message}`, candidate);
  }
  if (!st.isFile()) {
    throw new InvariantConfigError("invariants.toml must be a regular file", candidate);
  }
  return fileReal;
}

/**
 * Finds the enclosing git repository root above `cwd` (stopping at home
 * directories via `searchStops`). Falls back to `cwd` itself when `cwd` holds
 * `.coding.sh/invariants.toml` directly (and is not a home directory).
 */
export function findInvariantsRepoRoot(cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const homes = searchStops(env);
  const start = resolve(cwd);
  let dir = start;
  for (;;) {
    if (homes.has(dir)) break;
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!homes.has(start) && existsSync(join(start, ".coding.sh", "invariants.toml"))) {
    return start;
  }
  return undefined;
}

/** Reads and parses one `invariants.toml` file from disk. */
export function readInvariantsFile(file: string, origin: InvariantDef["origin"]): InvariantDef[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new InvariantConfigError(`cannot read invariants file: ${(err as Error).message}`, file);
  }
  return parseInvariantsToml(text, file, origin);
}

export interface DiscoverInvariantsOptions {
  env?: NodeJS.ProcessEnv;
  /** Explicit user-level invariants.toml path, or `null` to skip user-level file. Defaults to `paths(env).invariants`. */
  userFile?: string | null;
  /** Repository root to inspect for `<repoRoot>/.coding.sh/invariants.toml` (never walks above it). */
  repoRoot?: string;
  /** Explicit single file override (`--file PATH`). Ignores user/repo discovery. */
  file?: string;
}

export interface LoadedInvariantDefs {
  defs: InvariantDef[];
  files: string[];
}

/**
 * Discovers, parses, validates, and merges `invariants.toml` files.
 * Repo-level invariants override user-level invariants of the same `name`.
 */
export function loadInvariantDefs(opts: DiscoverInvariantsOptions = {}): LoadedInvariantDefs {
  if (opts.file !== undefined) {
    const resolved = resolve(opts.file);
    if (!existsSync(resolved)) {
      throw new InvariantConfigError("file not found", resolved);
    }
    const defs = readInvariantsFile(resolved, "file").filter((d) => d.enabled !== false);
    return { defs, files: [resolved] };
  }

  const userPath = opts.userFile === null ? undefined : resolve(opts.userFile ?? paths(opts.env ?? process.env).invariants);
  const files: string[] = [];
  const merged = new Map<string, InvariantDef>();
  let userReal: string | undefined;

  if (userPath && existsSync(userPath)) {
    try {
      userReal = realpathSync(userPath);
    } catch {
      userReal = userPath;
    }
    files.push(userPath);
    for (const d of readInvariantsFile(userPath, "user")) {
      if (d.enabled === false) merged.delete(d.name);
      else merged.set(d.name, d);
    }
  }

  if (opts.repoRoot) {
    const repoFile = resolveRepoInvariantsFile(opts.repoRoot);
    if (repoFile && repoFile !== userReal && repoFile !== userPath) {
      files.push(repoFile);
      for (const d of readInvariantsFile(repoFile, "repo")) {
        if (d.enabled === false) merged.delete(d.name);
        else merged.set(d.name, d);
      }
    }
  }

  return { defs: [...merged.values()], files };
}
