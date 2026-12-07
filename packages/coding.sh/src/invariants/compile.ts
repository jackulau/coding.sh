// Compiles validated `InvariantDef` entries once into immutable closures and
// canonical version hashes, with an mtime/size-keyed multi-repo cache so
// ingest and serve never re-parse unchanged TOML or leak configs across repos.
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { paths } from "../core/paths.ts";
import { shortHash } from "../datasets/hash.ts";
import { BUILTIN_PREDICATES, compilePredicate, type PredicateContext, type PredicateResult } from "../judge/predicates.ts";
import { needsEvents, needsScores, parseWhere, usesTrial, type Node, type Query } from "../query/where.ts";
import { usesScopePlaceholder, type InvariantScopeMode } from "./paths.ts";
import {
  isBuiltinPredicateName,
  loadInvariantDefs,
  parseGroupExpect,
  resolveRepoInvariantsFile,
  type DiscoverInvariantsOptions,
  type GroupComparison,
  type InvariantDef,
  type InvariantGroup,
  type InvariantSeverity,
} from "./schema.ts";

export interface CompiledPaths {
  readonly raw: readonly string[];
  readonly staticPatterns: readonly string[];
  readonly scopeTemplates: readonly string[];
  readonly allRequireScope: boolean;
  readonly scopeMode: InvariantScopeMode;
}

export interface CompiledInvariant {
  readonly def: InvariantDef;
  readonly name: string;
  readonly source: string;
  readonly origin: InvariantDef["origin"];
  readonly severity: InvariantSeverity;
  readonly group?: InvariantGroup;
  readonly afterMs: number;
  /** 16-hex SHA-256 content hash over the canonical invariant definition (+ predicate version). */
  readonly version: string;
  readonly appliesQuery?: Query;
  readonly appliesHasRelativeTime: boolean;
  readonly appliesNeedsEvents: boolean;
  readonly appliesNeedsScores: boolean;
  readonly appliesUsesTrial: boolean;
  readonly appliesScopesTrials: boolean;
  readonly expectKind: "none" | "predicate" | "where" | "group";
  readonly predicate?: (ctx: PredicateContext) => PredicateResult;
  readonly expectQuery?: Query;
  readonly expectHasRelativeTime: boolean;
  readonly expectNeedsEvents: boolean;
  readonly expectNeedsScores: boolean;
  readonly expectUsesTrial: boolean;
  readonly paths?: CompiledPaths;
  readonly groupComparisons?: readonly GroupComparison[];
  readonly needsFilesShared: boolean;
  readonly needsEvents: boolean;
  readonly needsScores: boolean;
}

export interface CompiledInvariantSet {
  readonly invariants: readonly CompiledInvariant[];
  readonly files: readonly string[];
  readonly fingerprint: string;
}

/** True when a query AST has a positive `is:trial`, `is:run`, or `run:` clause. */
export function scopesTrialsInNode(n: Node | undefined, negated = false): boolean {
  if (!n) return false;
  if (n.t === "and" || n.t === "or") return n.items.some((x) => scopesTrialsInNode(x, negated));
  if (n.t === "not") return scopesTrialsInNode(n.item, !negated);
  if (negated) return false;
  return (n.t === "is" && (n.name === "trial" || n.name === "run")) || (n.t === "cmp" && n.key === "run");
}

function hasTimeKey(n: Node | undefined): boolean {
  if (!n) return false;
  if (n.t === "and" || n.t === "or") return n.items.some(hasTimeKey);
  if (n.t === "not") return hasTimeKey(n.item);
  return n.t === "cmp" && (n.key === "since" || n.key === "until");
}

/** Canonical version hash for one invariant definition (stored as `score.judgeVersion`). */
export function invariantVersion(def: InvariantDef): string {
  const payload: Record<string, unknown> = {
    v: 1,
    name: def.name,
    scope: def.scope,
    afterMs: def.afterMs,
    severity: def.severity,
  };
  if (def.applies !== undefined) payload.applies = def.applies;
  if (def.expect !== undefined) {
    payload.expect = def.expect;
    if (!def.group && isBuiltinPredicateName(def.expect)) {
      payload.predicateVersion = BUILTIN_PREDICATES[def.expect]!.version;
    }
  }
  if (def.args !== undefined) payload.args = def.args;
  if (def.paths !== undefined) payload.paths = def.paths;
  if (def.group !== undefined) payload.group = def.group;
  return shortHash(payload, 16);
}

/** Compiles one validated `InvariantDef` into an immutable `CompiledInvariant`. */
export function compileInvariant(def: InvariantDef): CompiledInvariant {
  const appliesQuery = def.applies !== undefined ? parseWhere(def.applies, { refs: false }) : undefined;
  const appliesHasRelativeTime = hasTimeKey(appliesQuery?.root);
  const appliesNeedsEvents = needsEvents(appliesQuery?.root);
  const appliesNeedsScores = needsScores(appliesQuery?.root);
  const appliesUsesTrial = usesTrial(appliesQuery?.root);
  const appliesScopesTrials = scopesTrialsInNode(appliesQuery?.root);

  let expectKind: CompiledInvariant["expectKind"] = "none";
  let predicate: ((ctx: PredicateContext) => PredicateResult) | undefined;
  let expectQuery: Query | undefined;
  let expectHasRelativeTime = false;
  let expectNeedsEvents = false;
  let expectNeedsScores = false;
  let expectUsesTrial = false;
  let groupComparisons: readonly GroupComparison[] | undefined;
  let needsFilesShared = false;

  if (def.group !== undefined) {
    expectKind = "group";
    groupComparisons = Object.freeze(parseGroupExpect(def.expect!, def.source, `invariant ${JSON.stringify(def.name)}.expect`));
    needsFilesShared = groupComparisons.some((c) => c.metric === "files.shared");
  } else if (def.expect !== undefined) {
    if (isBuiltinPredicateName(def.expect)) {
      expectKind = "predicate";
      predicate = compilePredicate(BUILTIN_PREDICATES[def.expect]!, def.args ?? {});
      expectNeedsEvents = true;
    } else {
      expectKind = "where";
      expectQuery = parseWhere(def.expect, { refs: false });
      expectHasRelativeTime = hasTimeKey(expectQuery.root);
      expectNeedsEvents = needsEvents(expectQuery.root);
      expectNeedsScores = needsScores(expectQuery.root);
      expectUsesTrial = usesTrial(expectQuery.root);
    }
  }

  let compiledPaths: CompiledPaths | undefined;
  if (def.paths && def.paths.length > 0) {
    const raw = Object.freeze([...def.paths]);
    const staticPatterns = Object.freeze(raw.filter((p) => !usesScopePlaceholder(p)));
    const scopeTemplates = Object.freeze(raw.filter(usesScopePlaceholder));
    compiledPaths = Object.freeze({
      raw,
      staticPatterns,
      scopeTemplates,
      allRequireScope: scopeTemplates.length > 0 && staticPatterns.length === 0,
      scopeMode: def.scope,
    });
  }

  const version = invariantVersion(def);
  const needEvents = appliesNeedsEvents || expectNeedsEvents || compiledPaths !== undefined || needsFilesShared;
  const needScores = appliesNeedsScores || expectNeedsScores;

  const out: {
    def: InvariantDef;
    name: string;
    source: string;
    origin: InvariantDef["origin"];
    severity: InvariantSeverity;
    group?: InvariantGroup;
    afterMs: number;
    version: string;
    appliesQuery?: Query;
    appliesHasRelativeTime: boolean;
    appliesNeedsEvents: boolean;
    appliesNeedsScores: boolean;
    appliesUsesTrial: boolean;
    appliesScopesTrials: boolean;
    expectKind: CompiledInvariant["expectKind"];
    predicate?: (ctx: PredicateContext) => PredicateResult;
    expectQuery?: Query;
    expectHasRelativeTime: boolean;
    expectNeedsEvents: boolean;
    expectNeedsScores: boolean;
    expectUsesTrial: boolean;
    paths?: CompiledPaths;
    groupComparisons?: readonly GroupComparison[];
    needsFilesShared: boolean;
    needsEvents: boolean;
    needsScores: boolean;
  } = {
    def,
    name: def.name,
    source: def.source,
    origin: def.origin,
    severity: def.severity,
    afterMs: def.afterMs,
    version,
    appliesHasRelativeTime,
    appliesNeedsEvents,
    appliesNeedsScores,
    appliesUsesTrial,
    appliesScopesTrials,
    expectKind,
    expectHasRelativeTime,
    expectNeedsEvents,
    expectNeedsScores,
    expectUsesTrial,
    needsFilesShared,
    needsEvents: needEvents,
    needsScores: needScores,
  };

  if (def.group !== undefined) out.group = def.group;
  if (appliesQuery !== undefined) out.appliesQuery = appliesQuery;
  if (predicate !== undefined) out.predicate = predicate;
  if (expectQuery !== undefined) out.expectQuery = expectQuery;
  if (compiledPaths !== undefined) out.paths = compiledPaths;
  if (groupComparisons !== undefined) out.groupComparisons = groupComparisons;
  return Object.freeze(out);
}

/** Compiles a list of validated invariant definitions once (skipping `enabled = false` tombstones). */
export function compileInvariants(defs: readonly InvariantDef[]): CompiledInvariant[] {
  return defs.filter((d) => d.enabled !== false).map(compileInvariant);
}

// ---------------------------------------------------------------- cache

interface CacheEntry {
  watchPaths: string[];
  sigs: string[];
  set: CompiledInvariantSet;
}

const MAX_CACHE_ENTRIES = 256;
const compiledCache = new Map<string, CacheEntry>();

function fileSig(file: string): string {
  let lst;
  try {
    lst = lstatSync(file);
  } catch {
    return "missing";
  }
  try {
    const real = realpathSync(file);
    const st = lst.isSymbolicLink() ? statSync(file) : lst;
    return `${lst.isSymbolicLink() ? "sym" : "file"}:${real}:${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return `broken:${lst.mtimeMs}:${lst.ino}`;
  }
}

function normalizeCachePath(p: string | undefined): string {
  if (!p) return "";
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function cacheGet(key: string): CacheEntry | undefined {
  const hit = compiledCache.get(key);
  if (!hit) return undefined;
  for (let i = 0; i < hit.watchPaths.length; i++) {
    if (fileSig(hit.watchPaths[i]!) !== hit.sigs[i]) {
      compiledCache.delete(key);
      return undefined;
    }
  }
  // Refresh LRU order.
  compiledCache.delete(key);
  compiledCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, entry: CacheEntry): void {
  if (compiledCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = compiledCache.keys().next().value;
    if (oldest !== undefined) compiledCache.delete(oldest);
  }
  compiledCache.set(key, entry);
}

/** Clears the compiled invariants cache (primarily for tests). */
export function clearInvariantCache(): void {
  compiledCache.clear();
}

/**
 * Loads and compiles `invariants.toml` with mtime/size caching keyed by resolved
 * `(file, userFile, repoRoot)` so multi-repo ingest/serve never leaks one
 * repository's invariants into another.
 */
export function loadCompiledInvariants(opts: DiscoverInvariantsOptions = {}): CompiledInvariantSet {
  const env = opts.env ?? process.env;
  const explicit = opts.file !== undefined ? resolve(opts.file) : undefined;
  const userPath = explicit !== undefined ? undefined : opts.userFile === null ? undefined : resolve(opts.userFile ?? paths(env).invariants);
  const repoRoot = explicit !== undefined ? undefined : opts.repoRoot;
  const key = `${normalizeCachePath(explicit)}\0${normalizeCachePath(userPath)}\0${normalizeCachePath(repoRoot)}`;

  const hit = cacheGet(key);
  if (hit) return hit.set;

  // Determine exact watched paths (including missing paths so file creation invalidates cache).
  const watchPaths: string[] = [];
  if (explicit !== undefined) {
    watchPaths.push(explicit);
  } else {
    if (userPath) watchPaths.push(userPath);
    if (repoRoot) {
      const candidate = join(resolve(repoRoot), ".coding.sh", "invariants.toml");
      watchPaths.push(candidate);
      // Call resolveRepoInvariantsFile to enforce symlink containment even before loading.
      const resolvedRepoFile = resolveRepoInvariantsFile(repoRoot);
      if (resolvedRepoFile && resolvedRepoFile !== candidate) {
        watchPaths.push(resolvedRepoFile);
      }
    }
  }

  const loaded = loadInvariantDefs(opts);
  const compiled = Object.freeze(compileInvariants(loaded.defs));
  const files = Object.freeze([...loaded.files]);
  const fingerprint = shortHash(
    compiled.map((c) => [c.name, c.version]),
    16,
  );
  const set: CompiledInvariantSet = Object.freeze({ invariants: compiled, files, fingerprint });

  // Also watch any resolved files returned by loader.
  for (const f of files) {
    if (!watchPaths.includes(f)) watchPaths.push(f);
  }
  const sigs = watchPaths.map(fileSig);
  cacheSet(key, { watchPaths, sigs, set });
  return set;
}

/** Cheap check: true when a user invariants file or any listed repo has `.coding.sh/invariants.toml`. */
export function hasAnyInvariantsFile(userFile: string | undefined, repoRoots: Iterable<string>): boolean {
  if (userFile && existsSync(userFile)) return true;
  for (const root of repoRoots) {
    if (root && existsSync(join(root, ".coding.sh", "invariants.toml"))) return true;
  }
  return false;
}
